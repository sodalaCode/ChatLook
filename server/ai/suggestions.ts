import type { Suggestion } from '../../shared/types.ts';
import type { Db, Row } from '../db.ts';
import type { EventBus } from '../events.ts';
import type { MailService } from '../mail/service.ts';
import type { z } from 'zod';
import type { triageShape } from './prompts.ts';

type Found = Pick<z.infer<typeof triageShape>, 'events' | 'tasks' | 'contact' | 'folder'>;
type Data = Suggestion extends infer S ? S extends Suggestion ? Omit<S, 'id' | 'messageId'> : never : never;

const WHEN = /^\d{4}-\d{2}-\d{2}(T([01]\d|2[0-3]):[0-5]\d)?$/;
const real = (s: string) => WHEN.test(s) && !Number.isNaN(Date.parse(s.length === 10 ? `${s}T00:00:00Z` : `${s}:00Z`)) && new Date(`${s.slice(0, 10)}T00:00:00Z`).toISOString().startsWith(s.slice(0, 10));
const short = (s: string, n = 200) => s.replace(/\s+/g, ' ').trim().slice(0, n);
const MAX_EACH = 3;

/** What could be done with a mail: nothing of it happens before the user confirms it. */
export class Suggestions {
  #db: Db; #mail: MailService; #bus: EventBus;
  constructor(db: Db, mail: MailService, bus: EventBus) { this.#db = db; this.#mail = mail; this.#bus = bus; }

  /** Folders the user made; the others are not places to file mail. */
  folders(accountId: number): { id: number; path: string }[] {
    return this.#db.all('SELECT id, path FROM folders WHERE account_id = ? AND role IS NULL ORDER BY path LIMIT 80', accountId) as { id: number; path: string }[];
  }
  /** Where mail of this sender was filed so far, if that is clear. Needs no AI. */
  #habit(m: Row): { id: number; path: string } | null {
    const rows = this.#db.all(`SELECT f.id, f.path, COUNT(*) AS n FROM messages m JOIN folders f ON f.id = m.folder_id
      WHERE m.account_id = ? AND m.from_addr = ? COLLATE NOCASE AND f.role IS NULL GROUP BY f.id ORDER BY n DESC`, m.account_id, m.from_addr);
    const all = rows.reduce((n, r) => n + r.n, 0);
    return rows[0] && rows[0].n >= 2 && rows[0].n / all > 0.66 ? { id: rows[0].id, path: rows[0].path } : null;
  }
  arrived(ids: number[]) {
    for (const id of ids) {
      const m = this.#mail.store.row(id), folder = m && this.#habit(m);
      if (folder) this.#put(id, [{ kind: 'folder', folderId: folder.id, path: folder.path }]);
    }
  }

  /** Takes over what the AI found. Everything is checked, because the text of the mail had a say in it. */
  found(m: Row, f: Found) {
    const out: Data[] = [], today = new Date().toLocaleDateString('sv-SE');
    if (!m.ics) for (const e of f.events.slice(0, MAX_EACH)) {
      if (!short(e.title) || !real(e.start) || e.start.slice(0, 10) < today) continue;
      const end = real(e.end) && e.end.length === e.start.length && e.end > e.start ? e.end : null;
      if (this.#db.get('SELECT 1 FROM events WHERE start_local = ? AND title = ? COLLATE NOCASE', e.start, short(e.title))) continue;
      out.push({ kind: 'event', title: short(e.title), start: e.start, end, location: short(e.location) });
    }
    if (!this.#db.get('SELECT 1 FROM tasks WHERE message_id = ?', m.id)) {
      for (const x of f.tasks.slice(0, MAX_EACH)) if (short(x.title)) out.push({ kind: 'task', title: short(x.title), due: real(x.due) ? x.due.slice(0, 10) : null });
    }
    const c = f.contact;
    if ((short(c.phone) || short(c.company)) && !this.#db.get('SELECT 1 FROM contacts WHERE email = ? COLLATE NOCASE', m.from_addr)) {
      // Name and address come from the mail itself, so that a signature cannot pass off someone else's.
      out.push({ kind: 'contact', name: m.from_name || m.from_addr, email: m.from_addr, phone: short(c.phone, 60), company: short(c.company), jobTitle: short(c.jobTitle), address: short(c.address) });
    }
    const current = this.#mail.store.folderRow(m.folder_id);
    const folder = current?.role === 'inbox' ? this.#habit(m) ?? this.folders(m.account_id).find((x) => x.path === f.folder) : null;
    if (folder) out.push({ kind: 'folder', folderId: folder.id, path: folder.path });
    this.#put(m.id, out);
  }
  #put(messageId: number, list: Data[]) {
    this.#db.tx(() => {
      // What was already added or turned down is not offered again.
      const known = new Set(this.#db.all(`SELECT kind, data FROM suggestions WHERE message_id = ? AND state <> 'open'`, messageId).map((r) => r.kind + r.data));
      this.#db.run(`DELETE FROM suggestions WHERE message_id = ? AND state = 'open'`, messageId);
      for (const { kind, ...data } of list) {
        const text = JSON.stringify(data);
        if (!known.has(kind + text)) this.#db.run('INSERT INTO suggestions (message_id, kind, data, created_at) VALUES (?, ?, ?, ?)', messageId, kind, text, Date.now());
      }
    });
    this.#bus.emit({ type: 'ai', messageId });
  }
  close(id: number, state: 'done' | 'dismissed') {
    const r = this.#db.get('SELECT message_id FROM suggestions WHERE id = ?', id);
    if (!r) return;
    this.#db.run('UPDATE suggestions SET state = ? WHERE id = ?', state, id);
    this.#bus.emit({ type: 'ai', messageId: r.message_id });
  }
}
