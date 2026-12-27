import type { MailRef } from '../../shared/types.ts';
import type { CalendarService } from '../calendar/service.ts';
import type { Db, Row } from '../db.ts';
import type { MailService } from '../mail/service.ts';
import { searchClauses } from '../mail/store.ts';
import type { Pim } from '../pim.ts';
import type { SettingsStore } from '../settings.ts';
import { isExcluded, isHidden } from './access.ts';
import type { AttachmentReader } from './attachments.ts';
import type { AiTool } from './engine.ts';
import { anyWord, type Knowledge } from './knowledge.ts';
import { describe, limit, who } from './prompts.ts';

/** Restricts a search to the conversations with one person. */
export interface Scope { accountId?: number; person?: string; exceptThread?: string }
export type Mark = (label: string, body: string) => string;

const VISIBLE = `(f.role IS NULL OR f.role NOT IN ('trash', 'junk', 'drafts')) AND m.no_ai = 0`;
const MAX = 30_000;
const day = (t: number) => new Date(t).toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' });
const clock = (t: number) => new Date(t).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
const input = (properties: Record<string, object>, required: string[]) => ({ type: 'object', properties, required, additionalProperties: false });
const word = (description: string) => ({ type: 'string', description }), num = (description: string) => ({ type: 'integer', description });
export const mailRef = (m: Row): MailRef => ({ id: m.id, from: m.from_name || m.from_addr, subject: m.subject, date: m.date });
/** Numbers of deleted mail are given out again, so a stored reference counts only if it still means the same mail. */
export const current = <R extends MailRef>(r: R, row: (id: number) => Row | undefined): R => { const m = row(r.id); return m && m.date === r.date && m.subject === r.subject ? r : { ...r, gone: true }; };

/** What the AI can look up on this computer. Mail of excluded people never leaves this class. */
export class Mailbox {
  #db: Db; #mail: MailService; #calendar: CalendarService; #pim: Pim; #settings: SettingsStore; #files: AttachmentReader; #knowledge: Knowledge;
  constructor(db: Db, mail: MailService, calendar: CalendarService, pim: Pim, settings: SettingsStore, files: AttachmentReader, knowledge: Knowledge) {
    this.#db = db; this.#mail = mail; this.#calendar = calendar; this.#pim = pim; this.#settings = settings; this.#files = files; this.#knowledge = knowledge;
  }
  get #excluded() { return this.#settings.get().aiExcluded; }

  /** Best matches for loose questions: any of the words, the rarest count most. */
  find(queries: string[], scope: Scope, max: number): Row[] {
    const best = new Map<number, { score: number; row: Row }>();
    const where = [VISIBLE], args: (string | number)[] = [];
    if (scope.accountId) { where.push('m.account_id = ?'); args.push(scope.accountId); }
    if (scope.exceptThread) { where.push('m.thread_id <> ?'); args.push(scope.exceptThread); }
    if (scope.person) {
      where.push(`(m.from_addr = ? COLLATE NOCASE OR EXISTS (SELECT 1 FROM json_each(m.to_json) t WHERE json_extract(t.value, '$.address') = ? COLLATE NOCASE))`);
      args.push(scope.person, scope.person);
    }
    for (const q of queries) {
      const match = anyWord(q);
      if (!match) continue;
      this.#db.all(`SELECT m.*, f.path AS folder FROM messages_fts JOIN messages m ON m.id = messages_fts.rowid JOIN folders f ON f.id = m.folder_id
        WHERE messages_fts MATCH ? AND ${where.join(' AND ')} ORDER BY bm25(messages_fts, 4.0, 3.0, 2.0, 1.0) LIMIT ?`, match, ...args, max * 3).forEach((row, i) => {
        best.set(row.id, { score: (best.get(row.id)?.score ?? 0) + 1 / (10 + i), row });
      });
    }
    return this.#distinct([...best.values()].sort((a, b) => b.score - a.score).map((b) => b.row)).slice(0, max);
  }
  /** The latest messages from and to one person. */
  latest(person: string, max: number): Row[] {
    return this.#distinct(this.#db.all(`SELECT m.*, f.path AS folder FROM messages m JOIN folders f ON f.id = m.folder_id WHERE ${VISIBLE} AND m.id IN (
      SELECT id FROM messages WHERE from_addr = ?1 COLLATE NOCASE UNION SELECT s.id FROM messages s JOIN folders sf ON sf.id = s.folder_id AND sf.role = 'sent', json_each(s.to_json) t WHERE json_extract(t.value, '$.address') = ?1 COLLATE NOCASE)
      ORDER BY m.date DESC LIMIT ?2`, person, max * 2)).slice(0, max);
  }
  #distinct(rows: Row[]): Row[] {
    const seen = new Set<string>(), excluded = this.#excluded;
    return rows.filter((r) => !isHidden(r, excluded) && (!r.message_id || (!seen.has(r.message_id) && !!seen.add(r.message_id))));
  }

  /** The search field's language; if not all words apply together, any of them will do. */
  #search(q: string, from: string, after: string, before: string): Row[] {
    const extra = [from && `from:"${from.replace(/"/g, '')}"`, after && `after:${after}`, before && `before:${before}`].filter(Boolean).join(' ');
    const clauses = searchClauses(`${q} ${extra}`);
    const rows = clauses.length ? this.#db.all(`SELECT m.*, f.path AS folder FROM messages m JOIN folders f ON f.id = m.folder_id
      WHERE ${VISIBLE} AND ${clauses.map((c) => c.sql).join(' AND ')} ORDER BY m.date DESC LIMIT 60`, ...clauses.flatMap((c) => c.args)) : [];
    if (rows.length) return this.#distinct(rows).slice(0, 25);
    const from_ = Date.parse(after) || 0, to = Date.parse(before) || Infinity;
    return this.find([q], from.includes('@') ? { person: from } : {}, 25).filter((r) => r.date >= from_ && r.date < to);
  }

  #visible(id: number): Row {
    const m = this.#mail.store.row(id);
    if (!m || isHidden(m, this.#excluded)) throw new Error('This message does not exist.');
    return m;
  }
  line(m: Row, chars = 200): string {
    const to = (JSON.parse(m.to_json) as { name: string; address: string }[]).slice(0, 4).map(who).join('; ');
    return `[M${m.id}] ${day(m.date)}, ${clock(m.date)}${m.folder ? ` (folder ${m.folder})` : ''}\nFrom: ${who({ name: m.from_name, address: m.from_addr })}\nTo: ${to}\nSubject: ${m.subject}${m.has_attachments ? '\nHas attachments' : ''}\n${limit(String(m.text).replace(/\s+/g, ' ').trim(), chars)}`;
  }
  events(from: number, to: number): string {
    const hidden = new Set(this.#pim.contacts().filter((c) => isExcluded(c.email, this.#excluded)).map((c) => c.id));
    const list = this.#calendar.list(from, to).filter((e) => !(e.organizer && isExcluded(e.organizer.address, this.#excluded)) && !(e.contactId && hidden.has(e.contactId)));
    return list.slice(0, 150).map((e) => `${day(e.start)}${e.allDay ? ', all day' : `, ${clock(e.start)}–${clock(e.end)}`}: ${e.title || '(untitled)'}${e.location ? `, ${e.location}` : ''}${e.attendees.length ? `, with ${e.attendees.slice(0, 10).map((a) => a.name || a.address).join(', ')}` : ''}${e.myStatus === 'declined' ? ' (declined)' : ''}`).join('\n') || 'No appointments.';
  }

  /** Tools for questions the user asks. `seen` collects every mail that was shown, so that made-up references can be dropped. */
  tools(mark: Mark, seen: Map<number, MailRef>): AiTool[] {
    const show = (rows: Row[]) => { for (const r of rows) seen.set(r.id, mailRef(r)); return rows; };
    const tool = (name: string, description: string, schema: Record<string, unknown>, run: (i: Record<string, unknown>) => Promise<string> | string): AiTool =>
      ({ name, description, schema, run: async (i) => ({ text: mark('Result', (await run(i)).slice(0, MAX)), sources: [] }) });
    const s = (v: unknown) => String(v ?? '').trim().slice(0, 500), n = (v: unknown) => Number(String(v ?? '').replace(/\D/g, ''));
    const date = (v: unknown) => (/^\d{4}-\d{2}-\d{2}$/.test(s(v)) ? s(v) : '');
    const span = { from: word('name or address of the sender; otherwise leave it out'), since: word('earliest date YYYY-MM-DD; otherwise leave it out'), until: word('latest date YYYY-MM-DD; otherwise leave it out') };
    const dayAfter = (v: unknown) => { const d = date(v); return d ? new Date(Date.parse(d) + 86_400_000).toISOString().slice(0, 10) : ''; };
    const server = this.#mail.accounts().some((a) => a.kind !== 'demo');
    return [
      tool('search_mail', 'Searches the messages on this computer for keywords in subject, text and names. Latest first.',
        input({ query: word('one to four keywords'), ...span }, ['query']),
        (i) => show(this.#search(s(i['query']), s(i['from']), date(i['since']), dayAfter(i['until']))).map((r) => this.line(r)).join('\n\n') || 'No matches.'),
      ...(server ? [tool('search_server', 'Searches the mail server, including old messages that are not on this computer. Slow; only use it if search_mail is not enough.',
        input({ query: word('one to three keywords'), ...span }, ['query']), async (i) => {
          const q = [s(i['query']), s(i['from']) && `from:"${s(i['from']).replace(/"/g, '')}"`, date(i['since']) && `after:${date(i['since'])}`, dayAfter(i['until']) && `before:${dayAfter(i['until'])}`].filter(Boolean).join(' ');
          const { ids } = await this.#mail.searchServer(q);
          return show(this.#distinct(ids.map((id) => this.#mail.store.row(id)).filter((m): m is Row => !!m)).slice(0, 25)).map((r) => this.line(r)).join('\n\n') || 'No further matches on the server.';
        })] : []),
      tool('read_conversation', 'Reads a message with its whole conversation and names its attachments.', input({ message: num('number of the message, so 12 for [M12]') }, ['message']), (i) => {
        const m = this.#visible(n(i['message']));
        return show(this.#distinct(this.#mail.store.thread(m.id))).slice(-15).map((r) => {
          const files = this.#db.all('SELECT id, filename FROM attachments WHERE message_id = ? AND inline = 0', r.id).map((a) => `${a.filename} (attachment ${a.id})`);
          return `[M${r.id}]\n${describe(r, r.id === m.id ? 16_000 : 5_000, files, true)}`;
        }).join('\n\n———\n\n');
      }),
      ...(this.#settings.get().aiAttachments ? [tool('read_attachment', 'Reads the text of an attachment (PDF, Word, Excel, PowerPoint, text).', input({ attachment: num('number of the attachment from read_conversation') }, ['attachment']), async (i) => {
        const a = this.#db.get('SELECT message_id FROM attachments WHERE id = ?', n(i['attachment']));
        if (!a) throw new Error('This attachment does not exist.');
        show([this.#visible(a.message_id)]);
        const f = await this.#files.read(n(i['attachment']));
        return `${f.name}\n\n${f.error ?? limit(f.text, 25_000)}`;
      })] : []),
      tool('read_calendar', 'Reads the appointments of a period.', input({ since: word('first day YYYY-MM-DD'), until: word('last day YYYY-MM-DD') }, ['since', 'until']), (i) => {
        if (!date(i['since']) || !date(i['until'])) throw new Error('Both days have to be given as YYYY-MM-DD.');
        const from = new Date(`${date(i['since'])}T00:00:00`).getTime(), to = new Date(`${date(i['until'])}T00:00:00`).getTime() + 86_400_000;
        return this.events(from, Math.min(to, from + 800 * 86_400_000));
      }),
      tool('search_contacts', 'Searches the contacts by name, company or address.', input({ query: word('name, company or address') }, ['query']), (i) => {
        const q = s(i['query']).toLowerCase();
        return this.#pim.contacts().filter((c) => `${c.name} ${c.company} ${c.email}`.toLowerCase().includes(q) && !isExcluded(c.email, this.#excluded)).slice(0, 20)
          .map((c) => [c.name, c.company, c.jobTitle, c.email, c.phone, c.address, c.notes].filter(Boolean).join(', ')).join('\n') || 'No contact found.';
      }),
      tool('read_tasks', 'Reads the task list.', input({}, []), () => this.#pim.tasks().slice(0, 200)
        .map((x) => `${x.done ? 'done' : 'open'}: ${x.title}${x.due ? `, due ${x.due}` : ''}${x.priority === 'high' ? ', important' : ''}${x.notes ? ` (${limit(x.notes, 200)})` : ''}`).join('\n') || 'No tasks.'),
      ...(this.#knowledge.docs().length ? [tool('search_documents', 'Searches the person’s own documents, for example price lists and manuals.', input({ query: word('keywords') }, ['query']),
        (i) => this.#knowledge.search([s(i['query'])]).map((h) => `[${h.title}]\n${h.text}`).join('\n\n') || 'No matches.')] : []),
    ];
  }
}
