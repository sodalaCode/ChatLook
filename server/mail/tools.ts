import { t } from '../../shared/i18n.ts';
import type { Address, ContactGroup, QuickAction, QuickStep, SavedSearch, SenderCount, SenderEntry, SenderList } from '../../shared/types.ts';
import type { Db, Row } from '../db.ts';
import type { EventBus } from '../events.ts';
import type { MailService, Moved } from './service.ts';

const OLD = 10 * 86_400_000;
const flat = (s: string) => s.replace(/^[\s>]+/gm, '').replace(/\s+/g, ' ').trim();
export interface Done { undo: number | null; error?: string }
export interface Sweep { messageId: number; what: 'all' | 'latest' | 'old'; to: 'delete' | 'archive' | number; always: boolean }

/** Tidying up on request: whole senders, conversations and folders at once, and the lists behind it. */
export class MailTools {
  #db: Db; #mail: MailService; #bus: EventBus;
  constructor(db: Db, mail: MailService, bus: EventBus) { this.#db = db; this.#mail = mail; this.#bus = bus; }

  #row(id: number): Row { const m = this.#mail.store.row(id); if (!m) throw new Error(t('The message no longer exists.')); return m; }
  #changed() { this.#bus.emit({ type: 'mail' }); }
  /** What went wrong on the way is told together with the way back for the rest. */
  async #actAll(ids: number[], action: Parameters<MailService['act']>[1]): Promise<{ moved: Moved[]; error?: string }> {
    const trouble: string[] = [], moved = await this.#mail.act(ids, action, trouble);
    return { moved, ...(trouble[0] && { error: trouble[0] }) };
  }

  // ---- quick steps, search folders, groups ----
  quickSteps(): QuickStep[] { return this.#db.all('SELECT * FROM quick_steps ORDER BY id').map((r) => ({ id: r.id, name: r.name, actions: JSON.parse(r.actions) as QuickAction[] })); }
  saveQuickStep(id: number | null, name: string, actions: QuickAction[]) {
    if (id) this.#db.run('UPDATE quick_steps SET name = ?, actions = ? WHERE id = ?', name, JSON.stringify(actions), id);
    else this.#db.run('INSERT INTO quick_steps (name, actions) VALUES (?, ?)', name, JSON.stringify(actions));
    this.#changed();
  }
  searches(): SavedSearch[] { return this.#db.all('SELECT * FROM searches ORDER BY name COLLATE NOCASE') as SavedSearch[]; }
  saveSearch(id: number | null, name: string, query: string) {
    if (id) this.#db.run('UPDATE searches SET name = ?, query = ? WHERE id = ?', name, query, id);
    else this.#db.run('INSERT INTO searches (name, query) VALUES (?, ?)', name, query);
    this.#changed();
  }
  groups(): ContactGroup[] { return this.#db.all('SELECT * FROM contact_groups ORDER BY name COLLATE NOCASE').map((r) => ({ id: r.id, name: r.name, members: JSON.parse(r.members) as Address[] })); }
  saveGroup(id: number | null, name: string, members: Address[]) {
    if (id) this.#db.run('UPDATE contact_groups SET name = ?, members = ? WHERE id = ?', name, JSON.stringify(members), id);
    else this.#db.run('INSERT INTO contact_groups (name, members) VALUES (?, ?)', name, JSON.stringify(members));
    this.#bus.emit({ type: 'accounts' });
  }
  remove(table: 'quick_steps' | 'searches' | 'contact_groups', id: number) { this.#db.run(`DELETE FROM ${table} WHERE id = ?`, id); this.#bus.emit({ type: 'accounts' }); }

  // ---- senders ----
  senders(): SenderEntry[] { return this.#db.all('SELECT * FROM senders ORDER BY list, address').map((r) => ({ address: r.address, list: r.list })); }
  /** Returns the lists that apply to the address now, which can be those of its domain. */
  setSender(address: string, list: SenderList, on: boolean): SenderList[] {
    const a = address.trim().toLowerCase();
    if (!/^[^\s@<>,;]*@[^\s@<>,;]+$/.test(a)) throw new Error(t('“{address}” is not a valid address.', { address }));
    this.#db.tx(() => {
      this.#db.run('DELETE FROM senders WHERE address = ? AND (list = ? OR (? AND list IN (\'focused\', \'other\')))', a, list, Number(list === 'focused' || list === 'other'));
      if (on) this.#db.run('INSERT INTO senders (address, list) VALUES (?, ?)', a, list);
    });
    this.#changed();
    return this.#mail.store.lists(a);
  }
  /** Blocks a sender and puts what is in the inbox into junk. */
  async block(messageId: number): Promise<Done> {
    const m = this.#row(messageId);
    if (this.#mail.isOwn(m.account_id, m.from_addr)) throw new Error(t('This is your own address.'));
    const before = this.#mail.store.lists(m.from_addr).includes('blocked');
    this.setSender(m.from_addr, 'blocked', true);
    const { moved, error } = await this.#actAll(this.#fromSender(m, true).map((r) => r.id), { type: 'junk' });
    return { error, undo: this.#mail.remember(moved, before ? undefined : () => this.setSender(m.from_addr, 'blocked', false)) };
  }

  /** New mail of blocked senders and ignored conversations. Returns what is no longer in the inbox. */
  async arrived(ids: number[]): Promise<Set<number>> {
    const gone = new Set<number>();
    for (const id of ids) {
      const m = this.#mail.store.row(id);
      if (!m) continue;
      const ignored = this.#db.get('SELECT 1 FROM ignored_threads WHERE account_id = ? AND thread_id = ?', m.account_id, m.thread_id);
      const type = ignored ? 'delete' : this.#mail.store.lists(m.from_addr).includes('blocked') && !this.#mail.isOwn(m.account_id, m.from_addr) ? 'junk' : null;
      if (!type) continue;
      if (ignored && m.message_id) this.#db.run('INSERT OR IGNORE INTO ignored_mails VALUES (?, ?, ?)', m.account_id, m.message_id, m.thread_id);
      try { await this.#mail.act([id], { type }); gone.add(id); } catch (e) { console.error('Blocked sender:', (e as Error).message); }
    }
    return gone;
  }

  // ---- tidying up ----
  /** What the sender has in the inbox. Snoozed mail is not in view, so it is only touched on request. */
  #fromSender(m: Row, snoozed = false): Row[] {
    return this.#db.all(`SELECT m.* FROM messages m JOIN folders f ON f.id = m.folder_id WHERE f.role = 'inbox' AND m.account_id = ? AND m.from_addr = ? COLLATE NOCASE AND m.flagged = 0 AND (? OR m.snoozed_until IS NULL) ORDER BY m.date DESC`, m.account_id, m.from_addr, Number(snoozed));
  }
  /** How many messages of the same sender are in the inbox; flagged ones are left alone. */
  sweepInfo(messageId: number) { const m = this.#row(messageId), all = this.#fromSender(m); return { sender: { name: m.from_name as string, address: m.from_addr as string }, all: all.length, latest: Math.max(0, all.length - 1), old: all.filter((r) => r.date < Date.now() - OLD).length }; }
  /** Who fills the inbox: senders with several messages, those with the most first. */
  topSenders(): SenderCount[] {
    return this.#db.all(`SELECT m.from_name, m.from_addr, COUNT(*) AS n, SUM(m.seen = 0) AS unread, MAX(m.date) AS date, m.id, MAX(COALESCE(m.bulk, 0)) AS bulk FROM messages m JOIN folders f ON f.id = m.folder_id
      WHERE f.role = 'inbox' AND m.flagged = 0 AND m.snoozed_until IS NULL GROUP BY m.account_id, LOWER(m.from_addr) HAVING n > 2 ORDER BY bulk DESC, n DESC LIMIT 40`)
      .map((r) => ({ from: { name: r.from_name, address: r.from_addr }, count: r.n, unread: r.unread, latest: r.date, messageId: r.id }));
  }
  /** Returns how to take the rule back; null if there already is one like it. */
  #rule(address: string, name: string, action: { type: string; value: string }): (() => void) | null {
    const is = [JSON.stringify([{ field: 'from', value: address }]), JSON.stringify([action])] as const, same = () => this.#db.get('SELECT id FROM rules WHERE enabled = 1 AND conditions = ? AND actions = ? ORDER BY position DESC LIMIT 1', ...is)?.id as number | undefined;
    if (same()) return null;
    const at = this.#db.get('SELECT COALESCE(MAX(position), -1) + 1 AS n FROM rules')!.n as number;
    this.#db.run('INSERT INTO rules (position, name, enabled, match, conditions, actions, stop) VALUES (?, ?, 1, ?, ?, ?, 0)', at, t('Clean up {name}', { name: name || address }), 'all', ...is);
    // Saving the rules gives them new numbers, so it is found by what it does.
    return () => { const id = same(); if (id) this.#db.run('DELETE FROM rules WHERE id = ?', id); };
  }
  /** Three messages of a sender in a folder of the user's own, none left in the inbox and no rule about it yet. */
  habit(address: string, folderId: number): boolean {
    const f = this.#mail.store.folderRow(folderId);
    if (!f || f.role || !address) return false;
    const n = this.#db.get(`SELECT SUM(m.folder_id = ?1) AS there, SUM(f.role = 'inbox') AS waiting FROM messages m JOIN folders f ON f.id = m.folder_id WHERE m.account_id = ?2 AND m.from_addr = ?3 COLLATE NOCASE`, folderId, f.account_id, address)!;
    return n.there > 2 && !n.waiting && !this.#db.all('SELECT conditions FROM rules').some((r) => String(r.conditions).toLowerCase().includes(address.toLowerCase()));
  }
  /** The folders of the user's own that hold most mail of this sender. */
  usual(messageId: number): number[] {
    const m = this.#row(messageId);
    return this.#db.all(`SELECT m.folder_id AS id, COUNT(*) AS n FROM messages m JOIN folders f ON f.id = m.folder_id WHERE m.account_id = ? AND m.from_addr = ? COLLATE NOCASE AND f.role IS NULL AND f.id <> ? GROUP BY m.folder_id ORDER BY n DESC LIMIT 3`, m.account_id, m.from_addr, m.folder_id).map((r) => r.id as number);
  }
  /** Who has nearly always been a recipient, too, when the user wrote to these people. */
  together(accountId: number, to: string[]): Address[] {
    const asked = to.map((a) => a.toLowerCase()), sent = this.#mail.store.folderByRole(accountId, 'sent'), seen = new Map<string, { a: Address; n: number }>();
    let all = 0;
    if (!sent) return [];
    for (const r of this.#db.all('SELECT to_json, cc_json FROM messages WHERE folder_id = ? ORDER BY date DESC LIMIT 400', sent.id)) {
      const people = new Map(([...JSON.parse(r.to_json), ...JSON.parse(r.cc_json)] as Address[]).map((a) => [a.address.toLowerCase(), a]));
      if (people.size > 20 || !asked.every((a) => people.has(a))) continue;
      all++;
      for (const [key, a] of people) if (!asked.includes(key) && !this.#mail.isOwn(accountId, key)) { const x = seen.get(key) ?? { a, n: 0 }; x.n++; seen.set(key, x); }
    }
    return [...seen.values()].filter((x) => x.n >= 3 && x.n / all >= 0.6).sort((x, y) => y.n - x.n).slice(0, 3).map((x) => x.a);
  }
  always(address: string, name: string, folderId: number) {
    const f = this.#mail.store.folderRow(folderId);
    if (!f) throw new Error(t('The folder no longer exists on the server.'));
    this.#rule(address, name, { type: 'move', value: f.path });
  }
  async sweep(o: Sweep): Promise<Done & { moved: number }> {
    const m = this.#row(o.messageId), all = this.#fromSender(m);
    const folder = typeof o.to === 'number' ? this.#mail.store.folderRow(o.to) : null;
    if (typeof o.to === 'number' && !folder) throw new Error(t('The folder no longer exists on the server.'));
    const rows = o.what === 'latest' ? all.slice(1) : o.what === 'old' ? all.filter((r) => r.date < Date.now() - OLD) : all;
    const { moved, error } = await this.#actAll(rows.map((r) => r.id), typeof o.to === 'number' ? { type: 'move', folderId: o.to } : { type: o.to });
    if (error && !moved.length) throw new Error(error);
    const back = o.always && o.what === 'all' ? this.#rule(m.from_addr, m.from_name, folder ? { type: 'move', value: folder.path } : { type: String(o.to), value: '' }) : null;
    return { moved: error ? moved.length : rows.length, error, undo: this.#mail.remember(moved, back ?? undefined) };
  }

  /** The conversation goes to the trash, and so does everything that still comes. */
  async ignore(messageId: number, on: boolean): Promise<Done> {
    const m = this.#row(messageId);
    const listen = () => { for (const table of ['ignored_threads', 'ignored_mails']) this.#db.run(`DELETE FROM ${table} WHERE account_id = ? AND thread_id = ?`, m.account_id, m.thread_id); this.#changed(); };
    if (!on) { listen(); return { undo: null }; }
    this.#db.run('INSERT OR IGNORE INTO ignored_threads VALUES (?, ?)', m.account_id, m.thread_id);
    // Once the trash is empty, only these tell that a reply belongs to it.
    this.#db.run(`INSERT OR IGNORE INTO ignored_mails SELECT account_id, message_id, thread_id FROM messages WHERE account_id = ? AND thread_id = ? AND message_id <> ''`, m.account_id, m.thread_id);
    const ids = this.#db.all(`SELECT m.id FROM messages m JOIN folders f ON f.id = m.folder_id WHERE m.account_id = ? AND m.thread_id = ? AND (f.role = 'inbox' OR f.id = ?) AND f.role IS NOT 'trash'`, m.account_id, m.thread_id, m.folder_id).map((r) => r.id as number);
    const { moved, error } = await this.#actAll(ids, { type: 'delete' });
    return { error, undo: this.#mail.remember(moved, listen) };
  }

  /** Messages whose whole text, also what stands between quotes, is quoted in a later one. Flagged ones and those with attachments stay. */
  redundant(messageId: number): number[] {
    const m = this.#row(messageId);
    if (this.#mail.store.folderRow(m.folder_id)?.role === 'trash') return []; // from there it would be gone for good
    const rows = this.#mail.store.thread(m.id).map((r) => ({ r, all: flat(String(r.text).slice(0, 200_000)), own: flat(String(r.text).slice(0, 100_000).replace(/^[^\S\n]*>.*$/gm, '')) }));
    return rows.filter(({ r, own }, i) => r.folder_id === m.folder_id && !r.flagged && !r.has_attachments && own.length > 15 && rows.slice(i + 1).some((later) => later.all.length > own.length && later.all.includes(own))).map(({ r }) => r.id as number);
  }
  async cleanUp(messageId: number): Promise<Done & { moved: number }> {
    const { moved, error } = await this.#actAll(this.redundant(messageId), { type: 'delete' });
    return { moved: moved.length, error, undo: this.#mail.remember(moved) };
  }

  // ---- folders ----
  #inFolder(id: number, where = '1'): number[] { return this.#db.all(`SELECT id FROM messages WHERE folder_id = ? AND ${where}`, id).map((r) => r.id as number); }
  readFolder(id: number) { return this.#mail.act(this.#inFolder(id, 'seen = 0'), { type: 'read' }); }
  /** From the trash for good, from everywhere else into the trash. */
  async emptyFolder(id: number): Promise<Done> { const { moved, error } = await this.#actAll(this.#inFolder(id), { type: 'delete', forever: true }); return { error, undo: this.#mail.remember(moved) }; }
  favorite(id: number, on: boolean) { this.#db.run('UPDATE folders SET favorite = ? WHERE id = ?', Number(on), id); this.#changed(); }
}
