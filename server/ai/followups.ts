import { t } from '../../shared/i18n.ts';
import type { FollowUp } from '../../shared/types.ts';
import type { Db, Row } from '../db.ts';
import type { EventBus } from '../events.ts';
import { isAutomated } from '../mail/automation.ts';
import type { MailService } from '../mail/service.ts';
import type { SettingsStore } from '../settings.ts';
import { isHidden } from './access.ts';
import type { AiPipeline } from './pipeline.ts';
import { describe, fence, sentSchema, sentShape, sentSystem } from './prompts.ts';

const DAY = 86_400_000, DEFAULT_DAYS = 5, RECENT = 2 * DAY, MAX_PER_RUN = 10;
const people = (m: Row) => (JSON.parse(m.to_json) as { name: string; address: string }[]).map((a) => a.name || a.address).join(', ');
/** Nine in the morning, and never on a weekend. */
function morning(at: number): number {
  const d = new Date(at);
  d.setHours(9, 0, 0, 0);
  while (d.getDay() % 6 === 0) d.setDate(d.getDate() + 1);
  return d.getTime();
}
export const remindAt = (days: number) => morning(Date.now() + days * DAY);
/** Nine in the morning of that day. If that is over when the message is sent, late in the afternoon, or else the next morning. */
export function dayOf(s: string, sent: number): number | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s) || Number.isNaN(Date.parse(`${s}T09:00:00`))) return null;
  return [`${s}T09:00:00`, `${s}T17:00:00`].map((x) => new Date(x).getTime()).find((x) => x > sent + 3_600_000) ?? morning(sent + DAY);
}

/** Keeps an eye on what is still open after sending: answers the user waits for, and things they promised. */
export class FollowUps {
  #db: Db; #mail: MailService; #settings: SettingsStore; #bus: EventBus; #ai: AiPipeline;
  #queue: Promise<void> = Promise.resolve();
  #stopped = false;
  constructor(db: Db, mail: MailService, settings: SettingsStore, bus: EventBus, ai: AiPipeline) { this.#db = db; this.#mail = mail; this.#settings = settings; this.#bus = bus; this.#ai = ai; }
  stop() { this.#stopped = true; }

  // A message gets a new number when it is moved on another device, so it is remembered by its Message-ID.
  #message(r: Row): Row | undefined { return this.#db.get(`SELECT m.* FROM messages m JOIN folders f ON f.id = m.folder_id WHERE m.account_id = ? AND m.message_id = ? ORDER BY f.role = 'sent' DESC LIMIT 1`, r.account_id, r.rfc_id); }
  #item(r: Row): FollowUp { return { id: r.id, kind: r.kind, text: r.text, person: r.person, subject: r.subject, sentAt: r.sent_at, due: r.due, messageId: this.#message(r)?.id ?? null }; }
  list(): FollowUp[] {
    this.#settle();
    return this.#db.all(`SELECT * FROM followups WHERE state = 'open' ORDER BY due IS NULL, due, sent_at`).map((r) => this.#item(r));
  }

  /** Someone answered: nothing to wait for any more. Automatic replies do not count. */
  #settle() {
    let changed = 0;
    for (const r of this.#db.all(`SELECT * FROM followups WHERE state = 'open' AND kind = 'waiting'`)) {
      const answers = this.#db.all(`SELECT * FROM messages WHERE account_id = ?1 AND (in_reply_to = ?3
        OR date > ?2 AND thread_id IN (SELECT thread_id FROM messages WHERE account_id = ?1 AND message_id = ?3))`, r.account_id, r.sent_at, r.rfc_id);
      if (answers.some((m) => !isAutomated(m) && !this.#mail.isOwn(r.account_id, m.from_addr))) changed += this.#db.run(`UPDATE followups SET state = 'done' WHERE id = ?`, r.id).changes;
    }
    if (changed) this.#bus.emit({ type: 'followups' });
  }
  arrived() { this.#settle(); }

  add(m: { accountId: number; rfcId: string; person: string; subject: string; sentAt: number }, kind: FollowUp['kind'], text: string, due: number | null) {
    this.#db.run(`DELETE FROM followups WHERE account_id = ? AND rfc_id = ? AND kind = ? AND state = 'open'`, m.accountId, m.rfcId, kind);
    this.#db.run('INSERT INTO followups (account_id, rfc_id, kind, text, person, subject, sent_at, due) VALUES (?, ?, ?, ?, ?, ?, ?, ?)', m.accountId, m.rfcId, kind, text.slice(0, 300), m.person, m.subject, m.sentAt, due);
    this.#bus.emit({ type: 'followups' });
  }
  /** The user wants to be reminded of a mail they sent. */
  remind(messageId: number, days: number) {
    const m = this.#mail.store.row(messageId);
    if (!m) throw new Error(t('The message no longer exists.'));
    this.add({ accountId: m.account_id, rfcId: m.message_id, person: people(m), subject: m.subject, sentAt: m.date }, 'waiting', '', remindAt(days));
  }
  close(id: number, state: 'done' | 'dismissed') { this.#db.run('UPDATE followups SET state = ? WHERE id = ?', state, id); this.#bus.emit({ type: 'followups' }); }
  postpone(id: number, days: number) { this.#db.run('UPDATE followups SET due = ?, reminded = 0 WHERE id = ?', remindAt(days), id); this.#bus.emit({ type: 'followups' }); }

  check() {
    this.#settle();
    for (const r of this.#db.all(`SELECT * FROM followups WHERE state = 'open' AND reminded = 0 AND due <= ?`, Date.now())) {
      this.#db.run('UPDATE followups SET reminded = 1 WHERE id = ?', r.id);
      this.#bus.emit({ type: 'notify', kind: 'reminder', title: r.kind === 'waiting' ? t('No reply yet') : t('You promised something'), body: `${r.person}: ${r.text || r.subject || t('(No subject)')}`, messageId: this.#message(r)?.id });
      this.#bus.emit({ type: 'followups' });
    }
  }

  /** New mail in a “Sent” folder, no matter which device it was written on. */
  sent(ids: number[]) {
    const s = this.#settings.get();
    if (!s.aiEnabled || !s.aiAuto || !s.aiFollowUps) return;
    for (const id of ids.slice(-MAX_PER_RUN)) this.#queue = this.#queue.then(() => this.#read(id)).catch((e: unknown) => console.error('Follow-ups:', (e as Error).message));
  }
  async #read(id: number) {
    const m = this.#mail.store.row(id);
    if (this.#stopped || !m || !m.message_id || m.date < Date.now() - RECENT || isHidden(m, this.#settings.get().aiExcluded) || isAutomated(m) || String(m.text).trim().length < 15) return;
    if (this.#db.get('SELECT 1 FROM followups WHERE account_id = ? AND rfc_id = ?', m.account_id, m.message_id)) return; // the user already decided
    const { value } = await this.#ai.run({ purpose: 'triage', system: sentSystem(), user: fence()('Message', describe(m, 8_000)), schema: sentSchema, validate: sentShape });
    if (this.#stopped || !this.#mail.store.row(id)) return;
    const about = { accountId: m.account_id as number, rfcId: m.message_id as string, person: people(m), subject: m.subject as string, sentAt: m.date as number };
    if (value.waitingFor.trim()) this.add(about, 'waiting', value.waitingFor.trim(), dayOf(value.replyBy, m.date) ?? morning(m.date + DEFAULT_DAYS * DAY));
    if (value.promise.trim()) this.add(about, 'promise', value.promise.trim(), dayOf(value.promiseBy, m.date));
  }
}
