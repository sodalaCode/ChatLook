import { createHash, randomUUID } from 'node:crypto';
import { t } from '../../shared/i18n.ts';
import type { ComposePayload, LocalDraft } from '../../shared/types.ts';
import type { Db, Row } from '../db.ts';
import type { EventBus } from '../events.ts';
import { cleanHtml, textToHtml } from './html.ts';
import type { Outbox } from './outbox.ts';
import type { MailService } from './service.ts';
import { UNSEEN_DRAFT } from './store.ts';

/** Changes go to the server once nobody has typed for this long. */
const QUIET = 12_000, RETRY = 5 * 60_000;
const print = (m: Row) => createHash('sha256').update(JSON.stringify([m.subject, m.to_json, m.cc_json, String(m.text).replace(/\s+/g, ' ').trim()])).digest('base64url');
const local = (r: Row): LocalDraft => ({ id: r.id, updatedAt: r.updated_at, payload: JSON.parse(r.payload) as ComposePayload });

/** Mails being written: always stored here first, then copied to the drafts folder so that other devices see them. */
export class Drafts {
  #db: Db; #mail: MailService; #outbox: Outbox; #bus: EventBus;
  #timer: NodeJS.Timeout | undefined; #stopped = false;
  #running: Promise<void> = Promise.resolve();
  #notBefore = new Map<number, number>();
  constructor(db: Db, mail: MailService, outbox: Outbox, bus: EventBus) { this.#db = db; this.#mail = mail; this.#outbox = outbox; this.#bus = bus; }

  start() { this.#schedule(QUIET); }
  async stop() { this.#stopped = true; clearTimeout(this.#timer); await this.#running; }

  /** Only those the drafts folder does not show yet. */
  list(): LocalDraft[] { return this.#db.all(`SELECT * FROM drafts d WHERE ${UNSEEN_DRAFT} ORDER BY updated_at DESC`).map(local); }

  get(id: number): LocalDraft {
    const r = this.#db.get('SELECT * FROM drafts WHERE id = ?', id);
    if (!r) throw new Error(t('The draft no longer exists.'));
    return local(r);
  }

  /** `done`: the window was closed, so there is no need to wait for more changes. */
  save(id: number | null, payload: ComposePayload, done: boolean): number {
    const old = id ? this.#db.get('SELECT * FROM drafts WHERE id = ?', id) : undefined, now = Date.now();
    if (old && old.account_id !== payload.accountId) {
      this.#forget(old.account_id, old.remote_id);
      this.#db.run('UPDATE drafts SET remote_id = NULL, remote_hash = NULL WHERE id = ?', old.id);
    }
    const saved = old ? old.id as number : this.#db.run('INSERT INTO drafts (account_id, payload, updated_at, message_id) VALUES (?, ?, ?, ?)', payload.accountId, '{}', now, `<${randomUUID()}@${this.#mail.account(payload.accountId).email.split('@')[1] || 'localhost'}>`).id;
    if (!old || old.payload !== JSON.stringify(payload)) this.#db.run('UPDATE drafts SET payload = ?, account_id = ?, updated_at = ? WHERE id = ?', JSON.stringify(payload), payload.accountId, now, saved);
    if (!old) this.#bus.emit({ type: 'mail' });
    this.#schedule(done ? 0 : QUIET, done);
    return saved;
  }

  /** Sent or thrown away: the copy on the server goes as well. */
  remove(id: number) {
    const r = this.#db.get('SELECT * FROM drafts WHERE id = ?', id);
    if (!r) return;
    this.#db.run('DELETE FROM drafts WHERE id = ?', id);
    this.#forget(r.account_id, r.remote_id);
    this.#bus.emit({ type: 'mail' });
  }
  #forget(accountId: number, remoteId: string | null) {
    const folder = remoteId && this.#mail.store.folderByRole(accountId, 'drafts');
    if (!folder) return;
    this.#db.run('DELETE FROM messages WHERE folder_id = ? AND remote_id = ?', folder.id, remoteId);
    this.#running = this.#running.then(() => this.#mail.provider(accountId).remove(folder.remote_id, [remoteId])).catch(() => { /* deleted elsewhere, or offline: the next sync shows it again */ });
  }

  /** The version begun here, unless the draft was changed on another device since. */
  current(m: Row): number | null {
    const d = this.#db.get('SELECT * FROM drafts WHERE account_id = ? AND remote_id = ?', m.account_id, m.remote_id);
    return d && (!d.remote_hash || d.remote_hash === print(m)) ? d.id : null;
  }

  /** Opens a mail from the drafts folder for editing. */
  async open(messageId: number): Promise<LocalDraft> {
    const m = this.#mail.store.row(messageId);
    if (!m || this.#mail.store.folderRow(m.folder_id)?.role !== 'drafts') throw new Error(t('The draft no longer exists.'));
    const known = this.current(m);
    if (known) return local(this.#db.get('SELECT * FROM drafts WHERE id = ?', known)!);
    const attachments: ComposePayload['attachments'] = [];
    // Copied right away, because the next save replaces the mail on the server.
    for (const a of this.#db.all('SELECT id FROM attachments WHERE message_id = ? AND inline = 0', m.id)) {
      const f = await this.#mail.attachment(a.id);
      attachments.push({ filename: f.filename, contentType: f.contentType, contentBase64: f.content.toString('base64') });
    }
    const source = m.in_reply_to ? this.#db.get('SELECT id FROM messages WHERE account_id = ? AND message_id = ? LIMIT 1', m.account_id, m.in_reply_to) : undefined;
    const payload: ComposePayload = {
      accountId: m.account_id, from: this.#mail.account(m.account_id).aliases.find((a) => a.address.toLowerCase() === String(m.from_addr).toLowerCase())?.address ?? null, mode: source ? 'reply' : 'new', to: JSON.parse(m.to_json), cc: JSON.parse(m.cc_json), bcc: JSON.parse(m.bcc_json), subject: m.subject,
      html: m.html ? cleanHtml(m.html) : textToHtml(m.text), relatedMessageId: source?.id ?? null, includeQuote: false, forwardAttachmentIds: [], attachments, importance: m.importance, requestReadReceipt: false,
    };
    return this.#db.tx(() => {
      this.#db.run('DELETE FROM drafts WHERE account_id = ? AND remote_id = ?', m.account_id, m.remote_id);
      const now = Date.now();
      const { id } = this.#db.run('INSERT INTO drafts (account_id, payload, updated_at, pushed_at, message_id, remote_id, remote_hash) VALUES (?, ?, ?, ?, ?, ?, ?)',
        m.account_id, JSON.stringify(payload), now, now, m.message_id || `<${randomUUID()}@localhost>`, m.remote_id, print(m));
      return local(this.#db.get('SELECT * FROM drafts WHERE id = ?', id)!);
    });
  }

  #schedule(ms: number, sooner = false) {
    if (this.#stopped || (this.#timer && !sooner)) return;
    clearTimeout(this.#timer);
    this.#timer = setTimeout(() => {
      this.#timer = undefined;
      this.#running = this.#running.then(() => this.#push(ms === 0)).catch((e: unknown) => console.error('Drafts:', (e as Error).message));
    }, ms);
  }

  async #push(now: boolean) {
    const accounts = new Set<number>();
    for (const { id } of this.#db.all('SELECT id FROM drafts WHERE pushed_at IS NULL OR updated_at > pushed_at')) {
      const r = this.#db.get('SELECT * FROM drafts WHERE id = ?', id);
      if (this.#stopped) return;
      if (!r || (!now && r.updated_at > Date.now() - QUIET + 1000) || (this.#notBefore.get(id) ?? 0) > Date.now()) continue;
      const folder = this.#mail.store.folderByRole(r.account_id, 'drafts');
      if ((JSON.parse(r.payload) as ComposePayload).encrypt) {
        // What will be encrypted must not lie on the server in plain text.
        this.#forget(r.account_id, r.remote_id);
        this.#db.run('UPDATE drafts SET remote_id = NULL, remote_hash = NULL, pushed_at = ? WHERE id = ?', r.updated_at, id);
        continue;
      }
      if (!folder || this.#mail.account(r.account_id).kind === 'demo') continue;
      try {
        const provider = this.#mail.provider(r.account_id);
        // Without the server telling the new id, the mail is found again by its message id.
        const previous = r.remote_id ?? this.#db.get('SELECT remote_id FROM messages WHERE folder_id = ? AND message_id = ?', folder.id, r.message_id)?.remote_id ?? null;
        const remoteId = await provider.saveDraft(folder.remote_id, await this.#outbox.compose(JSON.parse(r.payload), { messageId: r.message_id }), previous);
        if (previous) this.#db.run('DELETE FROM messages WHERE folder_id = ? AND remote_id = ?', folder.id, previous);
        // Sent or discarded while it was on its way.
        if (!this.#db.run('UPDATE drafts SET remote_id = ?, remote_hash = NULL, pushed_at = ? WHERE id = ?', remoteId, r.updated_at, id).changes) { if (remoteId) await provider.remove(folder.remote_id, [remoteId]); }
        else accounts.add(r.account_id);
        this.#notBefore.delete(id);
      } catch (e) { this.#notBefore.set(id, Date.now() + RETRY); console.error('Saving a draft on the server:', (e as Error).message); }
    }
    for (const a of accounts) await this.#mail.sync(a, 'all');
    for (const d of this.#db.all('SELECT * FROM drafts WHERE remote_hash IS NULL AND pushed_at IS NOT NULL')) {
      if ((JSON.parse(d.payload) as ComposePayload).encrypt) continue;
      const folder = this.#mail.store.folderByRole(d.account_id, 'drafts');
      const m = folder && this.#db.get('SELECT * FROM messages WHERE folder_id = ? AND (remote_id = ? OR (? IS NULL AND message_id = ?))', folder.id, d.remote_id, d.remote_id, d.message_id);
      if (m) this.#db.run('UPDATE drafts SET remote_hash = ?, remote_id = ? WHERE id = ?', print(m), m.remote_id, d.id);
    }
    if (this.#db.get('SELECT 1 FROM drafts WHERE pushed_at IS NULL OR updated_at > pushed_at')) this.#schedule(QUIET * 2);
  }
}
