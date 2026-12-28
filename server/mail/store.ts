import { randomUUID } from 'node:crypto';
import { t as tr } from '../../shared/i18n.ts';
import type {
  Address, AiInfo, Category, FileEntry, Folder, InviteInfo, MessageFull, MessageSummary, SenderList, Suggestion,
} from '../../shared/types.ts';
import { ANSWERS, marks, type Db, type Row } from '../db.ts';
import type { FlagUpdate, RemoteFolder, RemoteMessage, SearchTerms } from '../providers/types.ts';
import { isAutomated } from './automation.ts';
import { cleanHtml, hasRemoteImages } from './html.ts';
import { unsubscribeWay, warnings } from './warnings.ts';

const PALETTE = ['#c2410c', '#b45309', '#4d7c0f', '#0f766e', '#0369a1', '#4338ca', '#7e22ce', '#be185d'];
/** Codes of SQLite that are about the values, not about the database: error in the statement, too big, constraint, mismatch, range. */
const UNSTORABLE = new Set([1, 18, 19, 20, 25]);
const MESSAGE_ID = /<[^<>\s]+>/g;

export function aiFromRow(r: Row): AiInfo {
  return {
    status: r.status, priority: r.priority, topic: r.topic, summary: r.summary, reason: r.reason, draft: r.draft,
    confidence: r.confidence, openQuestions: JSON.parse(r.open_questions), sources: JSON.parse(r.sources),
    model: r.model, error: r.error, isExample: !!r.is_example, updatedAt: r.updated_at,
  };
}

const suggestion = (r: Row) => ({ id: r.id, messageId: r.message_id, kind: r.kind, ...JSON.parse(r.data) }) as Suggestion;

export type MessageQuery = {
  folderId?: number; view?: 'inbox' | 'flagged' | 'snoozed' | 'ai' | 'important'; categoryId?: number;
  filter?: 'unread' | 'flagged' | 'attachments' | 'ai'; q?: string; before?: number; limit?: number;
  /** One half of the inbox. */
  part?: 'focused' | 'other'; sort?: 'newest' | 'oldest' | 'important' | 'from' | 'subject';
  /** One line per message instead of one per conversation. */
  single?: boolean;
};

/**
 * Whether a message belongs to the less important half of the inbox. What the user decided about the sender counts first (the address before its domain),
 * then the judgement of the AI, then whether it was sent automatically. Everything it needs is on this computer.
 */
export const OTHER = `(CASE COALESCE((SELECT s.list FROM senders s WHERE s.address IN (m.from_addr, SUBSTR(m.from_addr, INSTR(m.from_addr, '@'))) AND s.list IN ('focused', 'other') ORDER BY s.address LIKE '@%' LIMIT 1), '') WHEN 'focused' THEN 0 WHEN 'other' THEN 1
  ELSE CASE WHEN m.flagged THEN 0 ELSE COALESCE((SELECT CASE WHEN ai.priority = 'high' OR ai.status = 'ready' THEN 0 WHEN ai.priority = 'low' THEN 1 END FROM ai WHERE ai.message_id = m.id), m.bulk, 0) END END)`;
/** What the AI found out while sorting the mail in, and what is marked anyway. What is answered can wait. The list says the same in `rankOf`. */
const RANK = `CASE WHEN m.flagged = 1 THEN 0 WHEN m.answered = 1 THEN 2 WHEN m.importance = 'high' THEN 0 ELSE COALESCE((SELECT CASE ai.priority WHEN 'high' THEN 0 WHEN 'low' THEN 2 END FROM ai WHERE ai.message_id = m.id AND ai.status <> 'skipped'), 1) END`;
const ORDER_BY = { newest: 'date DESC, id DESC', oldest: 'date, id', important: 'rank, date DESC, id DESC', from: `COALESCE(NULLIF(from_name, ''), from_addr) COLLATE NOCASE, date DESC`, subject: `LTRIM(REPLACE(REPLACE(REPLACE(REPLACE(subject, 'RE:', ''), 'AW:', ''), 'FW:', ''), 'WG:', '')) COLLATE NOCASE, date DESC` };
const TYPES: Record<string, string> = { pdf: '%.pdf', word: '%.doc%|%.odt|%.rtf', table: '%.xls%|%.csv|%.ods', slides: '%.ppt%|%.odp', image: '%.png|%.jp%g|%.gif|%.webp|%.heic|%.svg|%.tif%' };

/** Drafts that are not (yet) in the drafts folder; the others are found there. */
export const UNSEEN_DRAFT = `NOT EXISTS (SELECT 1 FROM folders f CROSS JOIN messages m ON m.folder_id = f.id AND m.remote_id = d.remote_id WHERE f.account_id = d.account_id AND f.role = 'drafts')`;
/** What a line in a list needs. Without the text, which would make long lists slow. */
const SUMMARY = 'id, account_id, folder_id, thread_id, from_name, from_addr, to_json, subject, date, snippet, seen, flagged, answered, has_attachments, importance, snoozed_until, flag_due';

/** The next number that no row ever had. */
const unused = (table: 'messages' | 'attachments') => `(SELECT MAX(IFNULL((SELECT MAX(id) FROM ${table}), 0), IFNULL((SELECT id FROM used_ids WHERE kind = '${table}'), 0)) + 1)`;

export class MailStore {
  #db: Db;
  constructor(db: Db) { this.#db = db; }

  // ---- folders ----
  folders(accountId?: number): Folder[] {
    const rows = this.#db.all(`
      SELECT f.*, p.id AS parent_id, COUNT(m.id) AS total, COALESCE(SUM(m.seen = 0), 0) AS unread
      FROM folders f LEFT JOIN folders p ON p.account_id = f.account_id AND p.remote_id = f.parent_remote_id
      LEFT JOIN messages m ON m.folder_id = f.id AND m.snoozed_until IS NULL
      ${accountId ? 'WHERE f.account_id = ?' : ''} GROUP BY f.id ORDER BY f.path COLLATE NOCASE`, ...(accountId ? [accountId] : []));
    return rows.map((r) => ({ id: r.id, accountId: r.account_id, name: r.name, path: r.path, role: r.role, parentId: r.parent_id, unread: r.unread, total: r.total, favorite: !!r.favorite }));
  }
  folderRow(id: number): Row | undefined { return this.#db.get('SELECT * FROM folders WHERE id = ?', id); }
  folderByRole(accountId: number, role: string): Row | undefined {
    return this.#db.get('SELECT * FROM folders WHERE account_id = ? AND role = ?', accountId, role);
  }
  /** Returns true if the folder tree changed. */
  updateFolders(accountId: number, remote: RemoteFolder[]): boolean {
    return this.#db.tx(() => {
      let changes = 0;
      for (const f of remote) {
        changes += this.#db.run(`INSERT INTO folders (account_id, remote_id, parent_remote_id, name, path, role) VALUES (?, ?, ?, ?, ?, ?)
          ON CONFLICT (account_id, remote_id) DO UPDATE SET parent_remote_id = excluded.parent_remote_id, name = excluded.name, path = excluded.path, role = excluded.role
          WHERE (name, path, role, parent_remote_id) IS NOT (excluded.name, excluded.path, excluded.role, excluded.parent_remote_id)`,
          accountId, f.remoteId, f.parentRemoteId, f.name, f.path, f.role).changes;
      }
      const ids = remote.map((f) => f.remoteId);
      changes += this.#db.run('DELETE FROM folders WHERE account_id = ? AND remote_id NOT IN (SELECT value FROM json_each(?))', accountId, JSON.stringify(ids)).changes;
      return changes > 0;
    });
  }

  // ---- writing messages ----
  knownRemoteIds(folderId: number): Set<string> {
    return new Set(this.#db.all('SELECT remote_id FROM messages WHERE folder_id = ?', folderId).map((r) => r.remote_id as string).filter((r) => !isMoving(r)));
  }
  clearFolder(folderId: number) { this.#db.run(`DELETE FROM messages WHERE folder_id = ? AND NOT ${IS_MOVING}`, folderId); }
  /** Mail that has been moved into this folder and whose number there is not known yet. */
  moving(folderId: number): number[] { return this.#db.all(`SELECT id FROM messages WHERE folder_id = ? AND ${IS_MOVING}`, folderId).map((r) => r.id as number); }
  forgetMoving(ids: number[]) { this.#db.tx(() => { for (const id of ids) this.#db.run(`DELETE FROM messages WHERE id = ? AND ${IS_MOVING}`, id); }); }
  removeRemote(folderId: number, remoteIds: string[]): number {
    return this.#db.tx(() => remoteIds.reduce((n, id) => n + this.#db.run('DELETE FROM messages WHERE folder_id = ? AND remote_id = ?', folderId, id).changes, 0));
  }
  applyFlags(folderId: number, flags: FlagUpdate[]): number {
    return this.#db.tx(() => flags.reduce((n, f) => {
      const answered = f.answered === undefined ? null : Number(f.answered);
      n += this.#db.run(`UPDATE messages SET seen = ?1, flagged = ?2, answered = COALESCE(?3, answered) WHERE folder_id = ?4 AND remote_id = ?5
        AND (seen, flagged, answered) IS NOT (?1, ?2, COALESCE(?3, answered))`, Number(f.seen), Number(f.flagged), answered, folderId, f.remoteId).changes;
      if (f.categories) {
        const row = this.#db.get('SELECT id FROM messages WHERE folder_id = ? AND remote_id = ?', folderId, f.remoteId);
        if (row) this.setCategoryNames(row.id, f.categories);
      }
      return n;
    }, 0));
  }

  #threadFor(accountId: number, m: RemoteMessage): string {
    // The list comes from the sender and can be of any length. Its end names the closest messages, its start the first one.
    const refs = [...new Set([m.messageId, m.inReplyTo, ...m.references.slice(0, 5), ...m.references.slice(-95)].flatMap((r) => r.slice(0, 2_000).match(MESSAGE_ID) ?? []))].slice(0, 200);
    // Neither DISTINCT nor UNION: for these SQLite would walk through all mail of the account in the order of the conversations.
    const threads = refs.length ? [...new Set(this.#db.all(`
      SELECT thread_id FROM messages WHERE account_id = ? AND message_id IN (${marks(refs)})
      UNION ALL SELECT thread_id FROM messages WHERE account_id = ? AND in_reply_to <> '' AND in_reply_to = ?`,
      accountId, ...refs, accountId, m.messageId).map((r) => r.thread_id as string))] : [];
    // Of an ignored conversation nothing may be left here but its identifiers.
    if (!threads.length && refs.length) threads.push(...this.#db.all(`SELECT thread_id FROM ignored_mails WHERE account_id = ? AND message_id IN (${marks(refs)}) LIMIT 1`, accountId, ...refs).map((r) => r.thread_id as string));
    const [first = randomUUID(), ...others] = threads;
    // A late arriving message can connect two so far separate conversations.
    for (const t of others) for (const table of ['messages', 'ignored_threads', 'ignored_mails']) this.#db.run(`UPDATE OR IGNORE ${table} SET thread_id = ? WHERE account_id = ? AND thread_id = ?`, first, accountId, t);
    return first;
  }

  /** Inserts or refreshes a message. Returns its id if it is new, otherwise null. */
  upsert(accountId: number, folderId: number, m: RemoteMessage): number | null {
    return this.#db.tx(() => {
      let existing = this.#db.get('SELECT id FROM messages WHERE folder_id = ? AND remote_id = ?', folderId, m.remoteId);
      if (!existing && m.messageId) {
        existing = this.#db.get(`SELECT id FROM messages WHERE folder_id = ? AND ${IS_MOVING} AND message_id = ? ORDER BY id LIMIT 1`, folderId, m.messageId);
        if (existing) this.#db.run('UPDATE messages SET remote_id = ? WHERE id = ?', m.remoteId, existing.id);
      }
      const snippet = m.text.replace(/\s+/g, ' ').trim().slice(0, 200);
      const visible = m.attachments.some((a) => !a.inline && a.contentType !== 'text/calendar');
      const values = [
        m.from.name, m.from.address, JSON.stringify(m.to), JSON.stringify(m.cc), JSON.stringify(m.bcc), JSON.stringify(m.replyTo),
        m.subject, m.date, snippet, m.text, m.html, Number(m.seen), Number(m.flagged), Number(m.answered), m.importance,
        Number(visible), m.ics, JSON.stringify(m.headers), Number(isAutomated({ headers: JSON.stringify(m.headers), from_addr: m.from.address })),
      ];
      let id: number;
      if (existing) {
        id = existing.id;
        this.#db.run(`UPDATE messages SET from_name=?, from_addr=?, to_json=?, cc_json=?, bcc_json=?, reply_to_json=?, subject=?, date=?,
          snippet=?, text=?, html=?, seen=?, flagged=?, answered=?, importance=?, has_attachments=?, ics=?, headers=?, bulk=? WHERE id=?`, ...values, id);
        this.#db.run('DELETE FROM messages_fts WHERE rowid = ?', id);
      } else {
        id = this.#db.run(`INSERT INTO messages (id, from_name, from_addr, to_json, cc_json, bcc_json, reply_to_json, subject, date, snippet, text, html,
          seen, flagged, answered, importance, has_attachments, ics, headers, bulk, account_id, folder_id, remote_id, message_id, in_reply_to, refs, thread_id)
          VALUES (${unused('messages')}, ${Array(26).fill('?').join(',')})`, ...values, accountId, folderId, m.remoteId, m.messageId, m.inReplyTo, m.references.join(' '), this.#threadFor(accountId, m)).id;
      }
      // Files keep their numbers as long as they are the same: a message that waits to be forwarded refers to them.
      const files = m.attachments.map((a) => [a.remoteId, a.filename, a.contentType, a.size, Number(a.inline)]);
      if (!existing || JSON.stringify(files) !== JSON.stringify(this.#db.all('SELECT remote_id, filename, content_type, size, inline FROM attachments WHERE message_id = ? ORDER BY id', id).map((a) => Object.values(a)))) {
        if (existing) this.#db.run('DELETE FROM attachments WHERE message_id = ?', id);
        for (const a of files) this.#db.run(`INSERT INTO attachments (id, message_id, remote_id, filename, content_type, size, inline) VALUES (${unused('attachments')}, ?, ?, ?, ?, ?, ?)`, id, ...a);
      }
      const people = [...m.to, ...m.cc].map((a) => `${a.name} ${a.address}`).join(' ');
      this.#db.run('INSERT INTO messages_fts (rowid, subject, sender, recipients, body) VALUES (?, ?, ?, ?, ?)', id, m.subject, `${m.from.name} ${m.from.address}`, people, m.text);
      if (m.categories) this.setCategoryNames(id, m.categories);
      return existing ? null : id;
    });
  }

  /** Like upsert, but a mail that cannot be stored is left out instead of holding up all others. Trouble with the database itself is passed on. */
  take(accountId: number, folderId: number, m: RemoteMessage): number | null {
    try { return this.upsert(accountId, folderId, m); }
    catch (e) {
      const code = (e as { errcode?: number }).errcode;
      if (code !== undefined && !UNSTORABLE.has(code & 255)) throw e;
      this.#db.run('DELETE FROM messages WHERE folder_id = ? AND remote_id = ?', folderId, m.remoteId);
      console.error('A message could not be stored:', (e as Error).message);
      return null;
    }
  }

  /** Mail from before the inbox was divided. */
  sortOld() {
    const rows = this.#db.all('SELECT id, headers, from_addr FROM messages WHERE bulk IS NULL');
    if (rows.length) this.#db.tx(() => { for (const m of rows) this.#db.run('UPDATE messages SET bulk = ? WHERE id = ?', Number(isAutomated(m)), m.id); });
  }

  // ---- categories ----
  categories(): Category[] { return this.#db.all('SELECT * FROM categories ORDER BY name COLLATE NOCASE') as Category[]; }
  categoryId(name: string): number {
    const row = this.#db.get('SELECT id FROM categories WHERE name = ?', name);
    if (row) return row.id;
    const n = this.#db.get('SELECT COUNT(*) AS n FROM categories')!.n;
    return this.#db.run('INSERT INTO categories (name, color) VALUES (?, ?)', name, PALETTE[n % PALETTE.length]!).id;
  }
  setCategoryNames(messageId: number, names: string[]) {
    this.#db.tx(() => {
      this.#db.run('DELETE FROM message_categories WHERE message_id = ?', messageId);
      for (const n of names) if (n.trim()) this.#db.run('INSERT OR IGNORE INTO message_categories VALUES (?, ?)', messageId, this.categoryId(n.trim()));
    });
  }
  categoryNames(messageId: number): string[] {
    return this.#db.all('SELECT c.name FROM message_categories mc JOIN categories c ON c.id = mc.category_id WHERE mc.message_id = ?', messageId).map((r) => r.name);
  }

  // ---- reading ----
  row(id: number): Row | undefined { return this.#db.get('SELECT * FROM messages WHERE id = ?', id); }
  ai(id: number): AiInfo | null { const r = this.#db.get('SELECT * FROM ai WHERE message_id = ?', id); return r ? aiFromRow(r) : null; }

  categoryIds(id: number): number[] {
    return this.#db.all('SELECT category_id FROM message_categories WHERE message_id = ?', id).map((r) => r.category_id);
  }
  #base(r: Row) {
    return {
      id: r.id as number, accountId: r.account_id as number, folderId: r.folder_id as number, threadId: r.thread_id as string,
      from: { name: r.from_name, address: r.from_addr } as Address, to: JSON.parse(r.to_json) as Address[],
      subject: r.subject as string, date: r.date as number, snippet: r.snippet as string,
      seen: !!r.seen, flagged: !!r.flagged, answered: !!r.answered, hasAttachments: !!r.has_attachments,
      importance: r.importance as 'high' | 'normal' | 'low', categoryIds: this.categoryIds(r.id), snoozedUntil: r.snoozed_until as number | null, pinned: !!(r.thread_pinned ?? r.pinned), flagDue: r.flagged ? r.flag_due as string | null : null,
    };
  }

  list(q: MessageQuery): MessageSummary[] {
    const where: string[] = [], args: (string | number)[] = [], sort = q.sort ?? 'newest';
    const add = (sql: string, ...a: (string | number)[]) => { where.push(sql); args.push(...a); };
    if (q.folderId) add('m.folder_id = ?', q.folderId);
    if (q.view === 'inbox') add(`f.role = 'inbox'`);
    if (q.view === 'flagged') add(`m.flagged = 1 AND f.role IS NOT 'trash'`);
    if (q.view === 'ai') add(`EXISTS (SELECT 1 FROM ai WHERE ai.message_id = m.id AND ai.status = 'ready') AND f.role IS NOT 'trash'`);
    if (q.view === 'important') add(`f.role = 'inbox' AND m.answered = 0 AND m.date > ? AND (m.flagged = 1 OR (m.importance = 'high' AND m.seen = 0)
      OR EXISTS (SELECT 1 FROM ai WHERE ai.message_id = m.id AND ai.priority = 'high' AND ai.status NOT IN ('discarded', 'skipped')))`, Date.now() - 14 * 86_400_000);
    if (q.view === 'snoozed') add('m.snoozed_until IS NOT NULL'); else if (!q.q) add('m.snoozed_until IS NULL');
    if (q.part) add(`${OTHER} = ?`, Number(q.part === 'other'));
    // Deleted mail is in the trash. Among others nobody could tell it apart, and deleting it once more would be for good.
    if (q.categoryId || (q.q && !parseSearch(q.q).folder)) add(`f.role IS NOT 'trash'`);
    if (q.categoryId) add('EXISTS (SELECT 1 FROM message_categories mc WHERE mc.message_id = m.id AND mc.category_id = ?)', q.categoryId);
    if (q.filter === 'unread') add('m.seen = 0');
    if (q.filter === 'flagged') add('m.flagged = 1');
    if (q.filter === 'attachments') add('m.has_attachments = 1');
    if (q.filter === 'ai') add(`EXISTS (SELECT 1 FROM ai WHERE ai.message_id = m.id AND ai.status = 'ready')`);
    if (q.q) for (const c of searchClauses(q.q)) add(c.sql, ...c.args);
    const group = q.single ? 'm.id' : 'm.account_id, m.thread_id', order = `${q.view === 'inbox' || q.folderId ? 'thread_pinned DESC, ' : ''}${ORDER_BY[sort]}`;
    // The numbers of a conversation are collected for the lines that are shown only: in the first step, a long one would be put together once for each of its messages.
    const rows = this.#db.all(`
      WITH hits AS MATERIALIZED (
        SELECT m.id, m.date, m.account_id, m.thread_id, m.folder_id${sort === 'from' ? ', m.from_name, m.from_addr' : sort === 'subject' ? ', m.subject' : sort === 'important' ? `, ${RANK} AS rank` : ''}, ROW_NUMBER() OVER (PARTITION BY ${group} ORDER BY m.date DESC, m.id DESC) AS rn,
          COUNT(*) OVER (PARTITION BY ${group}) AS thread_count,
          SUM(m.seen = 0) OVER (PARTITION BY ${group}) AS thread_unread, MAX(m.pinned) OVER (PARTITION BY ${group}) AS thread_pinned
        FROM messages m JOIN folders f ON f.id = m.folder_id WHERE ${where.join(' AND ') || '1'}
      ), lines AS MATERIALIZED (SELECT * FROM hits WHERE rn = 1 AND date < ? ORDER BY ${order} LIMIT ?)
      SELECT id, thread_count, thread_unread, thread_pinned, CASE thread_count WHEN 1 THEN id ELSE (SELECT GROUP_CONCAT(h.id) FROM hits h WHERE h.thread_id = l.thread_id AND h.account_id = l.account_id AND h.folder_id = l.folder_id) END AS thread_ids
      FROM lines l ORDER BY ${order}`,
      ...args, q.before ?? Number.MAX_SAFE_INTEGER, Math.min(q.limit ?? 60, 2000)).map(({ id, ...thread }) => ({ ...this.#db.get(`SELECT ${SUMMARY} FROM messages WHERE id = ?`, id)!, ...thread }) as Row);
    return rows.map((r) => {
      const ai = this.ai(r.id);
      return {
        ...this.#base(r), threadCount: r.thread_count, threadIds: String(r.thread_ids).split(',').map(Number), threadUnread: r.thread_unread,
        ai: ai && { status: ai.status, priority: ai.priority, summary: ai.summary, topic: ai.topic, confidence: ai.confidence },
      };
    });
  }

  /** Whether a mail carries an S/MIME signature, or its text only becomes readable by unpacking or decrypting it. */
  smime(r: Row): 'signed' | 'sealed' | null {
    if (!r.has_attachments && !this.#db.get('SELECT 1 FROM attachments WHERE message_id = ?', r.id)) return null;
    const files = this.#db.all(`SELECT lower(filename) AS name, lower(content_type) AS type FROM attachments WHERE message_id = ?`, r.id), is = (x: RegExp) => files.some((f) => x.test(`${f.name} ${f.type}`));
    return is(/\.p7m\b|pkcs7-mime/) ? (String(r.text).trim() ? 'signed' : 'sealed') : is(/\.p7s\b|pkcs7-signature/) ? 'signed' : null;
  }
  /** Whether the user knows an address: it is in the contacts, or they have written to it. */
  knows(address: string): boolean {
    return !!this.#db.get('SELECT 1 FROM contacts WHERE email = ? COLLATE NOCASE', address) || !!this.#db.get(`SELECT 1 FROM messages m JOIN folders f ON f.id = m.folder_id AND f.role = 'sent', json_each(m.to_json) x WHERE json_extract(x.value, '$.address') = ? COLLATE NOCASE LIMIT 1`, address);
  }
  /** Addresses the user has written to or keeps in the contacts. */
  known(): Address[] {
    return this.#db.all(`SELECT name, email AS address FROM contacts WHERE email <> '' UNION SELECT json_extract(x.value, '$.name'), lower(json_extract(x.value, '$.address')) FROM messages m JOIN folders f ON f.id = m.folder_id AND f.role = 'sent', json_each(m.to_json) x LIMIT 5000`)
      .map((r) => ({ name: r.name ?? '', address: String(r.address) }));
  }
  full(r: Row, invite: InviteInfo | null): MessageFull {
    const folder = this.folderRow(r.folder_id)!;
    return {
      ...this.#base(r), cc: JSON.parse(r.cc_json), bcc: JSON.parse(r.bcc_json), replyTo: JSON.parse(r.reply_to_json),
      folderRole: folder.role, folderName: folder.name, text: r.text,
      html: r.html ? cleanHtml(r.html) : null, hasRemoteImages: r.html ? hasRemoteImages(r.html) : false,
      attachments: this.#db.all('SELECT * FROM attachments WHERE message_id = ? ORDER BY id', r.id)
        .map((a) => ({ id: a.id, filename: a.filename, contentType: a.content_type, size: a.size, inline: !!a.inline })),
      invite, ai: this.ai(r.id), suggestions: this.#db.all(`SELECT * FROM suggestions WHERE message_id = ? AND state = 'open' ORDER BY id`, r.id).map(suggestion),
      warnings: warnings(r, folder.role, this, this.#db), unsubscribe: folder.role === 'junk' ? null : unsubscribeWay(r), smime: this.smime(r),
      answering: (this.#db.get(`SELECT id, send_at AS sendAt FROM outbox WHERE ${ANSWERS} = ? AND account_id = ? AND status IN ('queued', 'sending') ORDER BY send_at LIMIT 1`, r.id, r.account_id) as { id: number; sendAt: number } | undefined) ?? null,
      ignored: !!this.#db.get('SELECT 1 FROM ignored_threads WHERE account_id = ? AND thread_id = ?', r.account_id, r.thread_id), senderLists: this.lists(r.from_addr),
    };
  }
  isOther(id: number): boolean { return !!this.#db.get(`SELECT ${OTHER} AS n FROM messages m WHERE m.id = ?`, id)?.n; }
  /** Lists with this address or its whole domain. For the half of the inbox, the address counts before the domain. */
  lists(address: string): SenderList[] {
    const all = this.#db.all(`SELECT list FROM senders WHERE address IN (?, ?) ORDER BY address LIKE '@%'`, address, `@${address.split('@').at(-1)}`).map((r) => r.list as SenderList), half = all.find((l) => l === 'focused' || l === 'other');
    return [...new Set(all)].filter((l) => l === half || (l !== 'focused' && l !== 'other'));
  }
  /** Flagged messages with a day that has come. */
  dueFlags(until: string): MessageSummary[] {
    return this.#db.all(`SELECT m.* FROM messages m JOIN folders f ON f.id = m.folder_id WHERE m.flagged = 1 AND m.flag_due <= ? AND f.role IS NOT 'trash' ORDER BY m.flag_due, m.date LIMIT 200`, until)
      .map((r) => { const ai = this.ai(r.id); return { ...this.#base(r), threadCount: 1, threadUnread: Number(!r.seen), ai: ai && { status: ai.status, priority: ai.priority, summary: ai.summary, topic: ai.topic, confidence: ai.confidence } }; });
  }
  /** Attachments of the whole mailbox, newest first. */
  files(q: { q?: string; type?: string; limit?: number }): FileEntry[] {
    const where: string[] = [], args: string[] = [], like = `%${(q.q ?? '').trim().replace(/[\\%_]/g, '\\$&')}%`;
    if (like !== '%%') { where.push(`(a.filename LIKE ? ESCAPE '\\' OR m.subject LIKE ? ESCAPE '\\' OR m.from_name LIKE ? ESCAPE '\\' OR m.from_addr LIKE ? ESCAPE '\\')`); args.push(like, like, like, like); }
    const type = Object.hasOwn(TYPES, q.type ?? '') ? TYPES[q.type!]!.split('|') : [];
    if (type.length) { where.push(`(${type.map(() => 'a.filename LIKE ?').join(' OR ')})`); args.push(...type); }
    return this.#db.all(`SELECT a.*, m.id AS mid, m.from_name, m.from_addr, m.subject, m.date FROM attachments a JOIN messages m ON m.id = a.message_id JOIN folders f ON f.id = m.folder_id
      WHERE a.inline = 0 AND a.content_type NOT IN ('text/calendar', 'application/pkcs7-signature', 'application/x-pkcs7-signature', 'application/pkcs7-mime') AND (f.role IS NULL OR f.role NOT IN ('trash', 'junk', 'drafts')) ${where.map((w) => `AND ${w}`).join(' ')}
      ORDER BY m.date DESC, a.id LIMIT ?`, ...args, Math.min(q.limit ?? 100, 500))
      .map((r) => ({ id: r.id, filename: r.filename, contentType: r.content_type, size: r.size, messageId: r.mid, from: { name: r.from_name, address: r.from_addr }, subject: r.subject, date: r.date }));
  }
  openSuggestions(max: number): (Suggestion & { from: string; subject: string })[] {
    return this.#db.all(`SELECT s.*, m.from_name, m.from_addr, m.subject FROM suggestions s JOIN messages m ON m.id = s.message_id JOIN folders f ON f.id = m.folder_id
      WHERE s.state = 'open' AND s.kind IN ('event', 'task') AND f.role = 'inbox' ORDER BY m.date DESC, s.id LIMIT ?`, max).map((r) => ({ ...suggestion(r), from: r.from_name || r.from_addr, subject: r.subject }));
  }

  /** The conversation a message belongs to; trash and junk only show up if the message itself is in there. */
  thread(messageId: number): Row[] {
    const m = this.#db.get('SELECT m.*, f.role FROM messages m JOIN folders f ON f.id = m.folder_id WHERE m.id = ?', messageId);
    if (!m) return [];
    const hidden = ['trash', 'junk', 'drafts'].filter((r) => r !== m.role);
    const rows = this.#db.all(`SELECT m.* FROM messages m JOIN folders f ON f.id = m.folder_id
      WHERE m.account_id = ? AND m.thread_id = ? AND (f.role IS NULL OR f.role NOT IN (${marks(hidden)})) ORDER BY m.date, m.id`, m.account_id, m.thread_id, ...hidden);
    // The same mail can sit in several folders (Gmail labels, mails to oneself).
    const seen = new Set<string>();
    return rows.filter((r) => r.id === messageId || !r.message_id || r.message_id !== m.message_id)
      .filter((r) => !r.message_id || r.id === messageId || (!seen.has(r.message_id) && !!seen.add(r.message_id)));
  }

  counts() {
    const n = (sql: string) => this.#db.get(sql)!.n as number;
    return {
      flagged: n(`SELECT COUNT(*) n FROM messages m JOIN folders f ON f.id = m.folder_id WHERE flagged = 1 AND f.role IS NOT 'trash'`),
      snoozed: n('SELECT COUNT(*) n FROM messages WHERE snoozed_until IS NOT NULL'),
      aiReady: n(`SELECT COUNT(*) n FROM ai JOIN messages m ON m.id = ai.message_id JOIN folders f ON f.id = m.folder_id WHERE ai.status = 'ready' AND f.role IS NOT 'trash'`),
      other: n(`SELECT COUNT(*) n FROM messages m JOIN folders f ON f.id = m.folder_id WHERE f.role = 'inbox' AND m.seen = 0 AND m.snoozed_until IS NULL AND ${OTHER} = 1`),
      outbox: n('SELECT COUNT(*) n FROM outbox'), drafts: n(`SELECT COUNT(*) n FROM drafts d WHERE ${UNSEEN_DRAFT}`),
    };
  }

  /** Address suggestions: saved contacts first, then people from the mail history. */
  suggest(q: string): Address[] {
    const like = `%${q.replace(/[\\%_]/g, '\\$&')}%`;
    const rows = this.#db.all(`
      SELECT name, email AS address, 1000000 AS weight FROM contacts WHERE email <> '' AND (name LIKE ?1 ESCAPE '\\' OR email LIKE ?1 ESCAPE '\\')
      UNION ALL SELECT from_name, from_addr, COUNT(*) FROM messages WHERE from_name LIKE ?1 ESCAPE '\\' OR from_addr LIKE ?1 ESCAPE '\\' GROUP BY from_addr
      UNION ALL SELECT json_extract(t.value, '$.name'), json_extract(t.value, '$.address'), COUNT(*) * 3
        FROM messages m JOIN folders f ON f.id = m.folder_id AND f.role = 'sent', json_each(m.to_json) t WHERE t.value LIKE ?1 ESCAPE '\\' GROUP BY 2
      ORDER BY weight DESC LIMIT 40`, like);
    const out = new Map<string, Address>();
    for (const r of rows) {
      const key = String(r.address).toLowerCase();
      if (key && !out.has(key) && !/no-?reply|donotreply/.test(key)) out.set(key, { name: r.name ?? '', address: r.address });
    }
    return [...out.values()].slice(0, 8);
  }
}

/** Takes the place of the number on the server for as long as it is not known. */
export const MOVING = 'moving:', isMoving = (remoteId: string): boolean => remoteId.startsWith(MOVING);
const IS_MOVING = `(remote_id >= 'moving:' AND remote_id < 'moving;')`;

const likeQuote = (s: string) => s.replace(/[\\%_]/g, '\\$&');
const ftsQuote = (s: string) => `"${s.replace(/"/g, '""')}"`;
const COLUMN = { from: 'sender', to: 'recipients', subject: 'subject', body: 'body' } as const;
const FIELD: Record<string, keyof typeof COLUMN> = { von: 'from', from: 'from', an: 'to', to: 'to', betreff: 'subject', subject: 'subject', text: 'body' };

/** Supports from: to: subject: text: in:folder category: larger:5M has:attachment is:unread|read|flagged before:2026-01-31 after:2026-01-01 "exact phrase", and the German names of these. */
export function parseSearch(input: string): SearchTerms {
  const out: SearchTerms = { words: [] };
  for (const [, key = '', quoted, bare] of input.matchAll(/(?:(\p{L}+):)?(?:"([^"]*)"|(\S+))/gu)) {
    const k = key.toLowerCase(), value = quoted ?? bare ?? '';
    const day = /^\d{4}-\d{2}-\d{2}$/.test(value) ? new Date(`${value}T00:00:00`).getTime() : NaN;
    if (['hat', 'has'].includes(k) && /^(anlage|anhang|attachment)/i.test(value)) out.attachments = true;
    else if (['ist', 'is'].includes(k) && /^(un)?(gelesen|read)$/i.test(value)) out.seen = !/^un/i.test(value);
    else if (['ist', 'is'].includes(k) && /^(markiert|flagged)$/i.test(value)) out.flagged = true;
    else if (['in', 'folder', 'ordner'].includes(k) && value) out.folder = value;
    else if (['category', 'kategorie'].includes(k) && value) out.category = value;
    else if (['larger', 'größer', 'groesser'].includes(k) && /^\d+(k|m)?b?$/i.test(value)) out.larger = parseInt(value, 10) * (/k/i.test(value) ? 1024 : 1_048_576);
    else if (['vor', 'before'].includes(k) && !Number.isNaN(day)) out.before = day;
    else if (['nach', 'after'].includes(k) && !Number.isNaN(day)) out.after = day;
    else {
      const field = Object.hasOwn(FIELD, k) ? FIELD[k]! : null, text = field || !key ? value : `${key}:${value}`;
      if (/[\p{L}\p{N}]/u.test(text)) out.words.push({ field, text, exact: quoted !== undefined });
    }
  }
  return out;
}

export function searchClauses(input: string): { sql: string; args: (string | number)[] }[] {
  const t = parseSearch(input.replaceAll('\0', ' ')), out: { sql: string; args: (string | number)[] }[] = [];
  if (t.attachments) out.push({ sql: 'm.has_attachments = 1', args: [] });
  if (t.seen !== undefined) out.push({ sql: 'm.seen = ?', args: [Number(t.seen)] });
  if (t.flagged) out.push({ sql: 'm.flagged = 1', args: [] });
  // The inbox is shown in the language of the app, whatever the server calls it.
  if (t.folder) out.push({ sql: `(f.name LIKE ? ESCAPE '\\'${tr('Inbox').toLowerCase().startsWith(t.folder.toLowerCase()) ? ` OR f.role = 'inbox'` : ''})`, args: [`${likeQuote(t.folder)}%`] });
  if (t.category) out.push({ sql: `EXISTS (SELECT 1 FROM message_categories mc JOIN categories c ON c.id = mc.category_id WHERE mc.message_id = m.id AND c.name LIKE ? ESCAPE '\\')`, args: [`${likeQuote(t.category)}%`] });
  if (t.larger) out.push({ sql: '(SELECT COALESCE(SUM(size), 0) FROM attachments a WHERE a.message_id = m.id) > ?', args: [t.larger] });
  if (t.before !== undefined) out.push({ sql: 'm.date < ?', args: [t.before] });
  if (t.after !== undefined) out.push({ sql: 'm.date >= ?', args: [t.after] });
  const fts = t.words.map((w) => `${w.field ? `${COLUMN[w.field]} : ` : ''}${ftsQuote(w.text)}${w.exact ? '' : '*'}`);
  if (fts.length) out.push({ sql: 'm.id IN (SELECT rowid FROM messages_fts WHERE messages_fts MATCH ?)', args: [fts.join(' AND ')] });
  return out;
}
