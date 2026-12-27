import assert from 'node:assert/strict';
import test from 'node:test';
import { CalendarService } from '../server/calendar/service.ts';
import { Db } from '../server/db.ts';
import { calm, EventBus } from '../server/events.ts';
import { MailService } from '../server/mail/service.ts';
import { MailStore } from '../server/mail/store.ts';
import { createDemoProvider } from '../server/providers/demo.ts';
import { AuthError, type RemoteMessage } from '../server/providers/types.ts';
import { SettingsStore } from '../server/settings.ts';

function box() {
  const db = new Db(':memory:'), store = new MailStore(db);
  db.run(`INSERT INTO accounts (kind, auth, email) VALUES ('imap', 'password', 'me@example.org')`);
  const folder = db.run(`INSERT INTO folders (account_id, remote_id, name, path, role) VALUES (1, 'INBOX', 'INBOX', 'INBOX', 'inbox')`).id;
  return { db, store, folder };
}
const mail = (id: string, more: Partial<RemoteMessage> = {}): RemoteMessage => ({
  remoteId: id, messageId: `<${id}@x>`, inReplyTo: '', references: [], from: { name: 'A', address: 'a@example.org' }, to: [], cc: [], bcc: [], replyTo: [], subject: id,
  date: 1_000_000 + Number(id), text: 'text', html: null, seen: false, flagged: false, answered: false, isDraft: false, importance: 'normal', attachments: [], ics: null, headers: {}, ...more,
});

test('Conversations, lists and counters do not read whole mails', () => {
  const { db, store, folder } = box(), plans: string[] = [];
  const all = db.all.bind(db), get = db.get.bind(db);
  const note = (sql: string, args: never[]) => { if (/\bFROM\b/.test(sql)) plans.push(...(db.raw.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...args) as { detail: string }[]).map((r) => r.detail)); };
  db.all = (sql, ...args) => { note(sql, args as never[]); return all(sql, ...args); };
  db.get = (sql, ...args) => { note(sql, args as never[]); return get(sql, ...args); };
  store.upsert(1, folder, mail('1'));
  store.upsert(1, folder, mail('2', { inReplyTo: '<1@x>', references: ['<1@x>'] }));
  store.folders(); store.counts(); store.list({ folderId: folder });
  const bad = plans.filter((p) => /^SCAN (messages|m)\b(?!.*USING)/.test(p) || /USING INDEX messages_\w+ \(account_id=\?\)$/.test(p) || /USING INDEX messages_list/.test(p));
  assert.deepEqual(bad, []);
});

test('Answers join their conversation in any order', () => {
  const { store, folder } = box();
  store.upsert(1, folder, mail('3', { inReplyTo: '<2@x>', references: [] }));
  store.upsert(1, folder, mail('1'));
  store.upsert(1, folder, mail('2', { inReplyTo: '<1@x>', references: ['<1@x>'] }));
  const list = store.list({ folderId: folder });
  assert.deepEqual(list.map((m) => [m.subject, m.threadCount, m.threadUnread]), [['3', 3, 3]]);
});

test('A mail with a huge list of references does not stop the folder', () => {
  const { store, folder } = box();
  store.upsert(1, folder, mail('1'));
  const id = store.upsert(1, folder, mail('2', { references: ['<1@x>', ...Array.from({ length: 50_000 }, (_, i) => `<r${i}@x>`)] }));
  assert.ok(id);
  assert.equal(store.thread(id).length, 2);
});

test('A refused password is not tried again and again', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const { db } = box(), bus = new EventBus();
  let logins = 0, watches = 0, wrong = true;
  const refuse = () => { logins++; if (wrong) throw new AuthError('refused'); };
  const provider = {
    ...createDemoProvider(), listFolders: async () => { refuse(); return []; },
    watch: (_: () => void, state: (e: Error | null) => void) => { watches++; void Promise.resolve().then(() => state(wrong ? new AuthError('refused') : null)); return () => {}; },
  };
  const service = new MailService(db, {} as never, new SettingsStore(db, {} as never), bus, new MailStore(db), () => provider as never);
  const pass = async (minutes: number) => { for (let i = 0; i < minutes; i++) { t.mock.timers.tick(60_000); for (let k = 0; k < 20; k++) await Promise.resolve(); } };
  service.start();
  await pass(24 * 60);
  assert.ok(logins <= 8, `${logins} attempts in a day`);
  assert.equal(service.account(1).state, 'auth-error');
  wrong = false;
  await pass(6 * 60);
  assert.equal(service.account(1).state, 'online');
  await pass(6 * 60);
  assert.equal(watches, 2);
  const before = logins;
  await pass(30);
  assert.equal(logins - before, 10);
  await service.stop();
});

test('One mail that cannot be stored does not hold up the others', () => {
  const { store, folder } = box();
  assert.equal(store.take(1, folder, mail('1', { subject: null as never })), null);
  assert.ok(store.take(1, folder, mail('2')));
  assert.deepEqual(store.list({ folderId: folder }).map((m) => m.subject), ['2']);
});

test('A flood of events reaches the window bundled, notifications at once', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const got: string[] = [], paced = calm((e) => got.push(e.type), 1_000);
  for (let i = 0; i < 50; i++) paced.push({ type: 'mail' });
  paced.push({ type: 'calendar' });
  paced.push({ type: 'notify', kind: 'mail', title: '', body: '' });
  assert.deepEqual(got, ['mail', 'calendar', 'notify']);
  t.mock.timers.tick(1_000);
  assert.deepEqual(got, ['mail', 'calendar', 'notify', 'mail']);
  paced.stop();
});

test('Old series cost little, and reminders are not worked out anew each time', () => {
  const { db } = box(), bus = new EventBus(), calendar = new CalendarService(db, null as never, null as never, bus), now = Date.now(), shown: string[] = [];
  bus.subscribe((e) => { if (e.type === 'notify') shown.push(e.title); });
  const add = (uid: string, start: number, rrule: string | null) => {
    const iso = (t: number) => new Date(t).toISOString().slice(0, 16);
    db.run(`INSERT INTO events (uid, title, location, description, start_local, end_local, tz, all_day, start_utc, end_utc, rrule, reminder_minutes, show_as, is_organizer, calendar_id)
      VALUES (?, ?, '', '', ?, ?, 'UTC', 0, ?, ?, ?, 15, 'busy', 1, 1)`, uid, uid, iso(start), iso(start + 3_600_000), start, start + 3_600_000, rrule);
  };
  const soon = Math.floor(now / 60_000) * 60_000 + 10 * 60_000;
  add('daily', soon - 3000 * 86_400_000, 'FREQ=DAILY');
  calendar.checkReminders();
  assert.deepEqual(shown, ['daily']);
  add('new', soon, null);
  bus.emit({ type: 'calendar' });
  calendar.checkReminders();
  assert.deepEqual(shown, ['daily', 'new']);
  // Every date of the asked period, none before or after it.
  assert.deepEqual(calendar.list(soon - 2 * 86_400_000, soon + 86_400_000).filter((e) => e.title === 'daily').map((e) => e.start), [2, 1, 0].map((d) => soon - d * 86_400_000));
});
