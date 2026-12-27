import { t } from '../shared/i18n.ts';
import type { Contact, ContactInput, Task, TaskInput, TaskRepeat } from '../shared/types.ts';
import type { Db, Row } from './db.ts';
import type { EventBus } from './events.ts';
import type { MailService } from './mail/service.ts';
import { parseVcards, toVcard } from './vcard.ts';

const contact = (r: Row): Contact => ({ id: r.id, accountId: r.account_id, name: r.name, email: r.email, phone: r.phone, company: r.company, jobTitle: r.job_title, address: r.address, notes: r.notes, birthday: r.birthday });
const task = (r: Row): Task => ({ id: r.id, accountId: r.account_id, title: r.title, notes: r.notes, due: r.due, priority: r.priority, done: !!r.done, messageId: r.message_id, createdAt: r.created_at, steps: JSON.parse(r.steps), repeat: r.repeat, remindAt: r.remind_at });
const contactValues = (c: Omit<ContactInput, 'accountId'>) => [c.name, c.email, c.phone, c.company, c.jobTitle, c.address, c.notes];
const CONTACT = ['name', 'email', 'phone', 'company', 'job_title', 'address', 'notes'], TASK = ['title', 'notes', 'due', 'priority', 'done'];
const marks = (list: unknown[]) => list.map(() => '?').join(', ');
const taskValues = (task: Omit<TaskInput, 'accountId' | 'messageId'>) => [task.title, task.notes, task.due, task.priority, Number(task.done)];

const pad = (n: number) => String(n).padStart(2, '0');
/** The next day a repeated task is due: at least one step on, and not in the past. */
export function nextDue(due: string | null, repeat: TaskRepeat, today = new Date().toLocaleDateString('sv-SE')): string {
  const [y = 0, m = 0, d = 0] = (due ?? today).split('-').map(Number);
  const iso = (x: Date) => x.toISOString().slice(0, 10);
  // A month without this day uses its last one.
  const months = (n: number) => { const first = new Date(Date.UTC(y, m - 1 + n, 1)), last = new Date(Date.UTC(first.getUTCFullYear(), first.getUTCMonth() + 1, 0)).getUTCDate(); return `${first.getUTCFullYear()}-${pad(first.getUTCMonth() + 1)}-${pad(Math.min(d, last))}`; };
  const at = (n: number) => (repeat === 'monthly' ? months(n) : repeat === 'yearly' ? months(12 * n) : iso(new Date(Date.UTC(y, m - 1, d + n * (repeat === 'weekly' ? 7 : 1)))));
  const works = (day: string) => repeat !== 'weekdays' || new Date(`${day}T00:00:00Z`).getUTCDay() % 6 !== 0;
  for (let n = 1; n < 40_000; n++) { const day = at(n); if (day >= today && works(day)) return day; }
  return today;
}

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
      this.#db.run(`UPDATE contacts SET ${CONTACT.map((x) => `${x} = ?`).join(', ')}, birthday = ? WHERE id = ?`, ...contactValues(c), c.birthday ?? old.birthday, old.id);
    } else {
      const remoteId = await remote?.create(c) ?? null;
      this.#db.run(`INSERT INTO contacts (${CONTACT.join(', ')}, birthday, account_id, remote_id) VALUES (${marks(CONTACT)}, ?, ?, ?)`, ...contactValues(c), c.birthday ?? '', remote ? accountId : null, remoteId);
    }
    // Birthdays are shown in the calendar.
    this.#bus.emit({ type: 'contacts' }); this.#bus.emit({ type: 'calendar' });
  }
  async removeContact(id: number) {
    const r = this.#db.get('SELECT * FROM contacts WHERE id = ?', id);
    if (r?.remote_id) await this.#mail.provider(r.account_id).contacts?.remove(r.remote_id);
    this.#db.run('DELETE FROM contacts WHERE id = ?', id);
    this.#bus.emit({ type: 'contacts' }); this.#bus.emit({ type: 'calendar' });
  }

  importVcards(text: string): number {
    const cards = parseVcards(text);
    this.#db.tx(() => cards.forEach((c) => {
      const old = c.email && this.#db.get('SELECT id FROM contacts WHERE account_id IS NULL AND email = ? COLLATE NOCASE', c.email);
      if (old) this.#db.run('DELETE FROM contacts WHERE id = ?', old.id);
      this.#db.run(`INSERT INTO contacts (${CONTACT.join(', ')}, birthday) VALUES (${marks(CONTACT)}, ?)`, ...contactValues(c), c.birthday ?? '');
    }));
    this.#bus.emit({ type: 'contacts' }); this.#bus.emit({ type: 'calendar' });
    return cards.length;
  }
  exportVcards(): string { return this.contacts().map((c) => toVcard(c)).join(''); }

  async saveTask(id: number | null, task: TaskInput) {
    if (!task.title.trim()) throw new Error(t('Please enter a title.'));
    const old = id ? this.#db.get('SELECT * FROM tasks WHERE id = ?', id) : undefined;
    const accountId = old ? old.account_id as number | null : task.accountId;
    const remote = accountId ? this.#mail.provider(accountId).tasks : undefined;
    // Servers do not know these, so they stay here.
    const { steps = old ? JSON.parse(old.steps) as TaskInput['steps'] & object : [], repeat = (old?.repeat ?? null) as TaskRepeat | null, remindAt = (old?.remind_at ?? null) as number | null } = task;
    if (old) {
      if (old.remote_id) await remote?.update(old.remote_id, task);
      // A repeated task that is done stays as it is, and the next one takes over the repetition.
      const next = task.done && !old.done && repeat;
      this.#db.run(`UPDATE tasks SET ${TASK.map((x) => `${x} = ?`).join(', ')}, steps = ?, repeat = ?, remind_at = ? WHERE id = ?`, ...taskValues(task), JSON.stringify(steps), next ? null : repeat, task.done ? null : remindAt, old.id);
      if (next) {
        const due = nextDue(task.due, repeat), days = Math.round((Date.parse(due) - Date.parse(task.due ?? due)) / 86_400_000), at = remindAt ? new Date(remindAt) : null;
        at?.setDate(at.getDate() + days);
        await this.saveTask(null, { ...task, accountId, messageId: old.message_id, done: false, due, steps: steps.map((s) => ({ ...s, done: false })), repeat, remindAt: at && at.getTime() > Date.now() ? at.getTime() : null });
      }
    } else {
      const remoteId = await remote?.create(task) ?? null;
      this.#db.run(`INSERT INTO tasks (${TASK.join(', ')}, steps, repeat, remind_at, message_id, account_id, remote_id, created_at) VALUES (${marks(TASK)}, ?, ?, ?, ?, ?, ?, ?)`, ...taskValues(task), JSON.stringify(steps), repeat, remindAt, task.messageId, remote ? accountId : null, remoteId, Date.now());
    }
    this.#bus.emit({ type: 'tasks' });
  }
  /** Each reminder once, also if ChatLook was closed at that time. */
  checkReminders() {
    for (const r of this.#db.all('SELECT * FROM tasks WHERE remind_at <= ? AND done = 0 LIMIT 20', Date.now())) {
      this.#db.run('UPDATE tasks SET remind_at = NULL WHERE id = ?', r.id);
      this.#bus.emit({ type: 'notify', kind: 'reminder', title: t('Task'), body: r.title });
      this.#bus.emit({ type: 'tasks' });
    }
  }
  async removeTask(id: number) {
    const r = this.#db.get('SELECT * FROM tasks WHERE id = ?', id);
    if (r?.remote_id) await this.#mail.provider(r.account_id).tasks?.remove(r.remote_id);
    this.#db.run('DELETE FROM tasks WHERE id = ?', id);
    this.#bus.emit({ type: 'tasks' });
  }

  async syncRemote(accountId: number) {
    const p = this.#mail.provider(accountId);
    if (p.contacts) {
      // Not every server tells birthdays; those entered here must not get lost then.
      const list = await p.contacts.list(), known = list.some((c) => c.birthday !== undefined);
      if (this.#mirror('contacts', accountId, list.map((c) => ({ id: c.remoteId, values: [...contactValues(c), ...(known ? [c.birthday ?? ''] : [])] })), [...CONTACT, ...(known ? ['birthday'] : [])], []) && known) this.#bus.emit({ type: 'calendar' });
    }
    if (p.tasks) this.#mirror('tasks', accountId, (await p.tasks.list()).map((t) => ({ id: t.remoteId, values: taskValues(t) })), TASK, [['created_at', Date.now()]]);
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
    return changed > 0;
  }
}
