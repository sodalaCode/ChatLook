import { randomUUID } from 'node:crypto';
import { locale, t } from '../../shared/i18n.ts';
import type { Address, ComposePayload, OutboxItem } from '../../shared/types.ts';
import { mailStyle } from '../../shared/mailfont.ts';
import type { Db, Row } from '../db.ts';
import type { EventBus } from '../events.ts';
import { NotSentError, type OutgoingMail } from '../providers/types.ts';
import { cleanHtml, escapeHtml, htmlToText, takePictures, textToHtml } from './html.ts';
import type { MailService } from './service.ts';
import type { SettingsStore } from '../settings.ts';

/** Messages of their own: how many at most, and how much they may take up together. */
const EACH = 200, EACH_BYTES = 400 * 1024 * 1024;

export interface SendExtra { ics?: OutgoingMail['ics']; headers?: Record<string, string>; messageId?: string }
const MAX_ATTEMPTS = 6;
const people = (list: Address[]) => list.map((a) => (a.name ? `${a.name} <${a.address}>` : a.address)).join('; ');

export class Outbox {
  #db: Db; #mail: MailService; #bus: EventBus; #settings: SettingsStore;
  #timer: NodeJS.Timeout | undefined;
  #busy: Promise<void> | null = null;
  #stopped = false;

  /** For what has to happen once a mail is really out. */
  onDelivered: (payload: ComposePayload, mail: OutgoingMail) => void = () => {};

  /** Certificates for a mail that is to be signed or encrypted. Throws if one is missing. */
  protection: (payload: ComposePayload, sender: string) => OutgoingMail['smime'] = () => undefined;
  /** Text of a mail that is only readable after decrypting. */
  unsealed: (m: Row) => Promise<{ html: string | null; text: string }> = async () => ({ html: null, text: '' });

  constructor(db: Db, mail: MailService, bus: EventBus, settings: SettingsStore) { this.#db = db; this.#mail = mail; this.#bus = bus; this.#settings = settings; }

  start() {
    // The app died while handing over a mail: whether it left is unknown, so never send it again by itself.
    this.#db.run(`UPDATE outbox SET status = 'uncertain', error = ? WHERE status = 'sending'`, t('ChatLook was closed while sending. Please check in the “Sent” folder whether the message went out.'));
    this.#schedule();
  }
  async stop() { this.#stopped = true; clearTimeout(this.#timer); await this.#busy; }

  items(): OutboxItem[] {
    // All of this is in an index: together with their attachments, waiting messages can be hundreds of megabytes large.
    return this.#db.all(`SELECT id, send_at, status, error, json_extract(payload, '$.subject') AS subject, json_extract(payload, '$.to') AS recipients FROM outbox ORDER BY send_at`)
      .map((r) => ({ id: r.id, sendAt: r.send_at, status: r.status, error: r.error, subject: r.subject, to: JSON.parse(r.recipients) }));
  }

  enqueue(payload: ComposePayload, sendAt: number, extra: SendExtra = {}): number {
    if (!payload.to.length && !payload.cc.length && !payload.bcc.length) throw new Error(t('Please enter at least one recipient.'));
    const domain = this.#mail.account(payload.accountId).email.split('@')[1] || 'localhost';
    const full: SendExtra = { messageId: `<${randomUUID()}@${domain}>`, ...extra };
    const { id } = this.#db.run(`INSERT INTO outbox (account_id, payload, extra, send_at, status) VALUES (?, ?, ?, ?, 'queued')`,
      payload.accountId, JSON.stringify(payload), JSON.stringify(full), sendAt);
    this.#bus.emit({ type: 'outbox' });
    this.#schedule();
    return id;
  }
  /** One message for each recipient, who does not see the others. All of them or none. */
  each(p: ComposePayload, sendAt: number): number[] {
    if (p.cc.length || p.bcc.length) throw new Error(t('Messages to each person separately cannot have a copy (Cc, Bcc).'));
    const to = [...new Map(p.to.map((a) => [a.address.toLowerCase(), a])).values()], personal = /\{name\}/.test(p.html + p.subject);
    if (to.length > EACH) throw new Error(t('You can send to at most {n} people separately.', { n: EACH }));
    if (JSON.stringify(p).length * to.length > EACH_BYTES) throw new Error(t('Together, these messages would be too large. Please attach less or choose fewer recipients.'));
    const nameless = personal && to.find((a) => !a.name.trim());
    if (nameless) throw new Error(t('The name of {address} is missing for “{name}”.', { address: nameless.address, name: '{name}' }));
    return this.#db.tx(() => to.map((a, i) => this.enqueue({ ...p, separately: false, to: [a], subject: p.subject.replaceAll('{name}', () => a.name), html: p.html.replaceAll('{name}', () => escapeHtml(a.name)) }, sendAt + i * 1000)));
  }
  /** Takes a mail back out. Returns its content, or null if it is already on its way. */
  cancel(id: number): ComposePayload | null {
    const r = this.#db.get(`SELECT * FROM outbox WHERE id = ? AND status <> 'sending'`, id);
    if (!r) return null;
    this.#db.run('DELETE FROM outbox WHERE id = ?', id);
    this.#bus.emit({ type: 'outbox' });
    return JSON.parse(r.payload);
  }
  retry(id: number) {
    this.#db.run(`UPDATE outbox SET status = 'queued', attempts = 0, error = NULL, send_at = ? WHERE id = ? AND status IN ('failed', 'uncertain', 'queued')`, Date.now(), id);
    this.#bus.emit({ type: 'outbox' });
    this.#schedule();
  }

  #schedule() {
    clearTimeout(this.#timer);
    if (this.#stopped || this.#busy) return;
    const next = this.#db.get(`SELECT MIN(send_at) AS at FROM outbox WHERE status = 'queued'`)?.at as number | null;
    if (next === null || next === undefined) return;
    this.#timer = setTimeout(() => {
      this.#busy = this.#flush().finally(() => { this.#busy = null; this.#schedule(); });
    }, Math.min(Math.max(next - Date.now(), 0), 60_000)); // capped: laptops sleep, clocks jump
  }

  async #flush() {
    for (;;) {
      const r = this.#stopped ? undefined : this.#db.get(`SELECT * FROM outbox WHERE status = 'queued' AND send_at <= ? ORDER BY send_at LIMIT 1`, Date.now());
      if (!r) return;
      await this.#deliver(r);
      this.#bus.emit({ type: 'outbox' });
    }
  }

  async #deliver(r: Row) {
    const payload = JSON.parse(r.payload) as ComposePayload;
    const extra = JSON.parse(r.extra) as SendExtra;
    const fail = (status: string, error: string, sendAt = r.send_at as number) => {
      if (!this.#db.run('UPDATE outbox SET status = ?, error = ?, attempts = attempts + 1, send_at = ? WHERE id = ?', status, error, sendAt, r.id).changes) return; // taken back
      if (status !== 'queued') this.#bus.emit({ type: 'notify', kind: 'error', title: status === 'failed' ? t('Message not sent') : t('Unclear whether sent'), body: `${payload.subject || t('(No subject)')}: ${error}` });
    };
    let mail: OutgoingMail;
    try { mail = await this.compose(payload, extra); mail.smime = this.protection(payload, mail.from.address); }
    catch (e) { return fail('failed', (e as Error).message); }
    // Getting the files can take a while, and until here the user may have taken the message back.
    if (!this.#db.run(`UPDATE outbox SET status = 'sending' WHERE id = ? AND status = 'queued'`, r.id).changes) return;
    this.#bus.emit({ type: 'outbox' });
    try { await this.#mail.provider(payload.accountId).send(mail); }
    catch (e) {
      const message = (e as Error).message;
      if (!(e instanceof NotSentError)) return fail('uncertain', message);
      if (e.permanent || r.attempts + 1 >= MAX_ATTEMPTS) return fail('failed', message);
      return fail('queued', message, Date.now() + 15_000 * 2 ** r.attempts);
    }
    this.#db.run('DELETE FROM outbox WHERE id = ?', r.id);
    this.#db.run('DELETE FROM auto_replied WHERE at < ?', Date.now() - 90 * 86_400_000);
    await this.#afterSend(payload, mail).catch((e: unknown) => console.error('After sending:', (e as Error).message));
  }

  async #afterSend(p: ComposePayload, mail: OutgoingMail) {
    const source = p.relatedMessageId && p.mode !== 'forward' && p.mode !== 'new' ? this.#mail.store.row(p.relatedMessageId) : undefined;
    if (source) {
      this.#db.run('UPDATE messages SET answered = 1 WHERE id = ?', source.id);
      this.#db.run(`UPDATE ai SET status = 'discarded' WHERE message_id = ? AND status IN ('ready', 'queued', 'triaging', 'drafting')`, source.id);
      await this.#mail.provider(source.account_id).setFlags(this.#mail.store.folderRow(source.folder_id)!.remote_id, [source.remote_id], { answered: true }).catch(() => {});
    }
    this.onDelivered(p, mail);
    if (this.#mail.account(p.accountId).kind === 'demo') this.#storeDemoCopy(p, mail);
    this.#bus.emit({ type: 'mail' });
    void this.#mail.sync(p.accountId, 'all');
  }
  #storeDemoCopy(p: ComposePayload, mail: OutgoingMail) {
    const sent = this.#mail.store.folderByRole(p.accountId, 'sent');
    if (!sent) return;
    const id = this.#mail.store.upsert(p.accountId, sent.id, {
      ...mail, html: mail.attachments.reduce((h, a) => (a.cid ? h.replaceAll(`cid:${a.cid}`, `data:${a.contentType};base64,${a.content.toString('base64')}`) : h), mail.html), remoteId: randomUUID(), replyTo: [], date: Date.now(), seen: true, flagged: false, answered: false, isDraft: false, ics: null, headers: {},
      attachments: mail.attachments.map((a, i) => ({ remoteId: String(i), filename: a.filename, contentType: a.contentType, size: a.content.length, inline: !!a.cid })),
    });
    if (id) this.#mail.onSent([id]);
  }

  /** Turns the compose form into a complete mail: quote, forwarded files, threading headers. */
  async compose(p: ComposePayload, extra: SendExtra = {}): Promise<OutgoingMail> {
    const account = this.#mail.account(p.accountId);
    const source = p.relatedMessageId ? this.#mail.store.row(p.relatedMessageId) : undefined;
    if (p.relatedMessageId && !source && p.includeQuote) throw new Error(t('The message you are quoting no longer exists.'));
    const attachments: OutgoingMail['attachments'] = p.attachments.map((a) => ({
      filename: a.filename, contentType: a.contentType, content: Buffer.from(a.contentBase64, 'base64'),
    }));
    for (const id of p.forwardAttachmentIds) attachments.push(await this.#mail.attachment(id));
    // An empty paragraph has no height in other programs; a blank line should stay one.
    let html = p.html.replace(/<p(\s[^<>]{0,300})?><\/p>/g, '<p$1><br></p>'), text = htmlToText(p.html);
    if (source && p.includeQuote) {
      const original = this.#mail.store.smime(source) === 'sealed' ? await this.unsealed(source) : { html: source.html as string | null, text: source.text as string };
      const from = people([{ name: source.from_name, address: source.from_addr }]);
      const to = people(JSON.parse(source.to_json)), cc = people(JSON.parse(source.cc_json));
      const date = new Date(source.date).toLocaleString(locale(), { dateStyle: 'full', timeStyle: 'short' });
      const head = [[t('From'), from], [t('Sent'), date], [t('To'), to], ...(cc ? [['Cc', cc]] : []), [t('Subject'), source.subject]] as [string, string][];
      html += `<br><hr style="border:0;border-top:1px solid #c8c8c8"><div style="font-size:13px">${head.map(([k, v]) => `<b>${k}:</b> ${escapeHtml(v)}`).join('<br>')}</div><br>`
        + `<blockquote style="margin:0">${original.html ? cleanHtml(original.html) : textToHtml(original.text)}</blockquote>`;
      text += `\n\n-----${t('Original message')}-----\n${head.map(([k, v]) => `${k}: ${v}`).join('\n')}\n\n${original.text}`;
    }
    const body = takePictures(html);
    attachments.push(...body.pictures);
    // An address that no longer belongs to the account must not be used, so the main one takes over.
    const alias = account.aliases.find((a) => a.address.toLowerCase() === p.from?.toLowerCase());
    const isReply = source && (p.mode === 'reply' || p.mode === 'replyAll');
    return {
      from: { name: alias?.name || account.name, address: alias?.address ?? account.email }, to: p.to, cc: p.cc, bcc: p.bcc, subject: p.subject,
      html: `<!doctype html><html>${html.includes('class="tbl"') ? '<head><style>.tbl p{margin:0}</style></head>' : ''}<body style="${mailStyle(this.#settings.get())}">${body.html}</body></html>`, text,
      messageId: extra.messageId ?? `<${randomUUID()}@localhost>`,
      inReplyTo: isReply ? source.message_id : '',
      references: isReply ? [...new Set([...String(source.refs).split(' '), source.message_id].filter(Boolean) as string[])] : [],
      importance: p.importance, requestReadReceipt: p.requestReadReceipt, attachments, ics: extra.ics, headers: extra.headers,
    };
  }
}
