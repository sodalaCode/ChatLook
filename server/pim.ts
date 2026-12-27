import { t } from '../shared/i18n.ts';
import type { Contact, ContactInput, Task, TaskInput } from '../shared/types.ts';
import type { Db, Row } from './db.ts';
import type { EventBus } from './events.ts';
import type { MailService } from './mail/service.ts';
import { parseVcards, toVcard } from './vcard.ts';

const contact = (r: Row): Contact => ({ id: r.id, accountId: r.account_id, name: r.name, email: r.email, phone: r.phone, company: r.company, jobTitle: r.job_title, address: r.address, notes: r.notes, birthday: r.birthday });
const task = (r: Row): Task => ({ id: r.id, accountId: r.account_id, title: r.title, notes: r.notes, due: r.due, priority: r.priority, done: !!r.done, messageId: r.message_id, createdAt: r.created_at, steps: JSON.parse(r.steps), repeat: r.repeat, remindAt: r.remind_at });
const contactValues = (c: Omit<ContactInput, 'accountId'>) => [c.name, c.email, c.phone, c.company, c.jobTitle, c.address, c.notes];
const taskValues = (task: Omit<TaskInput, 'accountId' | 'messageId'>) => [task.title, task.notes, task.due, task.priority, Number(task.done)];

/** Contacts and tasks: local ones, plus a mirror of what the mail server keeps. */
export class Pim {
  #db: Db; #mail: MailService; #bus: EventBus;
  constructor(db: Db, mail: MailService, bus: EventBus) { this.#db = db; this.#mail = mail; this.#bus = bus; }

  contacts(): Contact[] { return this.#db.all('SELECT * FROM contacts ORDER BY name COLLATE NOCASE, email').map(contact); }
  tasks(): Task[] { return this.#db.all('SELECT * FROM tasks ORDER BY done, due IS NULL, due, created_at DESC').map(task); }

  async saveContact(id: number | null, c: ContactInput) {
    if (!c.name.trim() && !c.email.trim()) throw new Error(t('Please enter a name or an email address.'));
    const old = id ? this.#db.get('SELECT * FROM contacts WHERE id = ?', id) : undefined;
    const accountId = old ? old.account_id as number | null : c.accountId;
    const remote = accountId ? this.#mail.provider(accountId).contacts : undefined;
    if (old) {
      if (old.remote_id) await remote?.update(old.remote_id, c);
      this.#db.run('UPDATE contacts SET name=?, email=?, phone=?, company=?, job_title=?, address=?, notes=? WHERE id=?', ...contactValues(c), old.id);
    } else {
      const remoteId = await remote?.create(c) ?? null;
      this.#db.run('INSERT INTO contacts (name, email, phone, company, job_title, address, notes, account_id, remote_id) VALUES (?,?,?,?,?,?,?,?,?)', ...contactValues(c), remote ? accountId : null, remoteId);
    }
    this.#bus.emit({ type: 'contacts' });
  }
  async removeContact(id: number) {
    const r = this.#db.get('SELECT * FROM contacts WHERE id = ?', id);
    if (r?.remote_id) await this.#mail.provider(r.account_id).contacts?.remove(r.remote_id);
    this.#db.run('DELETE FROM contacts WHERE id = ?', id);
    this.#bus.emit({ type: 'contacts' });
  }

  importVcards(text: string): number {
    const cards = parseVcards(text);
    this.#db.tx(() => cards.forEach((c) => {
      const old = c.email && this.#db.get('SELECT id FROM contacts WHERE account_id IS NULL AND email = ? COLLATE NOCASE', c.email);
      if (old) this.#db.run('DELETE FROM contacts WHERE id = ?', old.id);
      this.#db.run('INSERT INTO contacts (name, email, phone, company, job_title, address, notes) VALUES (?,?,?,?,?,?,?)', ...contactValues(c));
    }));
    this.#bus.emit({ type: 'contacts' });
    return cards.length;
  }
  exportVcards(): string { return this.contacts().map((c) => toVcard(c)).join(''); }

  async saveTask(id: number | null, task: TaskInput) {
    if (!task.title.trim()) throw new Error(t('Please enter a title.'));
    const old = id ? this.#db.get('SELECT * FROM tasks WHERE id = ?', id) : undefined;
    const accountId = old ? old.account_id as number | null : task.accountId;
    const remote = accountId ? this.#mail.provider(accountId).tasks : undefined;
    if (old) {
      if (old.remote_id) await remote?.update(old.remote_id, task);
      this.#db.run('UPDATE tasks SET title=?, notes=?, due=?, priority=?, done=? WHERE id=?', ...taskValues(task), old.id);
    } else {
      const remoteId = await remote?.create(task) ?? null;
      this.#db.run('INSERT INTO tasks (title, notes, due, priority, done, message_id, account_id, remote_id, created_at) VALUES (?,?,?,?,?,?,?,?,?)', ...taskValues(task), task.messageId, remote ? accountId : null, remoteId, Date.now());
    }
    this.#bus.emit({ type: 'tasks' });
  }
  async removeTask(id: number) {
    const r = this.#db.get('SELECT * FROM tasks WHERE id = ?', id);
    if (r?.remote_id) await this.#mail.provider(r.account_id).tasks?.remove(r.remote_id);
    this.#db.run('DELETE FROM tasks WHERE id = ?', id);
    this.#bus.emit({ type: 'tasks' });
  }

  async syncRemote(accountId: number) {
    const p = this.#mail.provider(accountId);
    if (p.contacts) this.#mirror('contacts', accountId, (await p.contacts.list()).map((c) => ({ id: c.remoteId, values: contactValues(c) })), ['name', 'email', 'phone', 'company', 'job_title', 'address', 'notes'], []);
    if (p.tasks) this.#mirror('tasks', accountId, (await p.tasks.list()).map((t) => ({ id: t.remoteId, values: taskValues(t) })), ['title', 'notes', 'due', 'priority', 'done'], [['created_at', Date.now()]]);
  }
  #mirror(table: 'contacts' | 'tasks', accountId: number, items: { id: string; values: (string | number | null)[] }[], columns: string[], extra: [string, number][]) {
    const changed = this.#db.tx(() => {
      const old = new Map(this.#db.all(`SELECT * FROM ${table} WHERE account_id = ?`, accountId).map((r) => [r.remote_id as string, r]));
      let n = 0;
      for (const { id, values } of items) {
        const prev = old.get(id);
        old.delete(id);
        if (prev && columns.every((c, i) => prev[c] === values[i])) continue;
        n++;
        if (prev) this.#db.run(`UPDATE ${table} SET ${columns.map((c) => `${c} = ?`).join(', ')} WHERE id = ?`, ...values, prev.id);
        else this.#db.run(`INSERT INTO ${table} (${[...columns, 'account_id', 'remote_id', ...extra.map((e) => e[0])].join(', ')}) VALUES (${Array(columns.length + 2 + extra.length).fill('?').join(',')})`, ...values, accountId, id, ...extra.map((e) => e[1]));
      }
      for (const r of old.values()) { n++; this.#db.run(`DELETE FROM ${table} WHERE id = ?`, r.id); }
      return n;
    });
    if (changed) this.#bus.emit({ type: table });
  }
}
