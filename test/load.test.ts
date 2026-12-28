import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import ICAL from 'ical.js';
import { strToU8, zipSync } from 'fflate';
import { extractText } from '../server/ai/knowledge.ts';
import { ahead, startTime } from '../server/calendar/recur.ts';
import { CalendarService } from '../server/calendar/service.ts';
import { ANSWERS, Db, MIGRATIONS } from '../server/db.ts';
import { calm, EventBus } from '../server/events.ts';
import { MailService } from '../server/mail/service.ts';
import { Outbox } from '../server/mail/outbox.ts';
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
  store.folders(); store.counts(); store.list({ folderId: folder }); store.list({ folderId: folder, sort: 'important' });
  const bad = plans.filter((p) => /^SCAN (messages|m)\b(?!.*USING)/.test(p) || /USING INDEX messages_\w+ \(account_id=\?\)$/.test(p) || /USING INDEX messages_lines/.test(p));
  assert.deepEqual(bad, []);
});

test('Answers join their conversation in any order', () => {
  const { store, folder } = box();
  store.upsert(1, folder, mail('3', { inReplyTo: '<2@x>', references: [] }));
  store.upsert(1, folder, mail('1'));
  store.upsert(1, folder, mail('2', { inReplyTo: '<1@x>', references: ['<1@x>'] }));
  const list = store.list({ folderId: folder }); store.list({ folderId: folder, sort: 'important' });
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

test('A series that began long ago gives the same dates without walking through all of them', () => {
  const dates = (rule: string, start: string, from: string) => {
    const it = ICAL.Recur.fromString(rule).iterator(startTime(start)), out: string[] = [];
    for (let d = it.next(); d && out.length < 5; d = it.next()) if (d.toString().slice(0, 16) >= from) out.push(d.toString());
    return out;
  };
  const early = '2026-12-01T09:00';
  for (const [rule, start] of [
    ['FREQ=DAILY;INTERVAL=3', '2001-02-03T09:00'], ['FREQ=DAILY;BYDAY=MO,FR', '2001-02-03T09:00'], ['FREQ=WEEKLY;INTERVAL=2;BYDAY=TU,SU;WKST=SU', '2001-02-07T09:00'],
    ['FREQ=MONTHLY', '2000-01-31T09:00'], ['FREQ=MONTHLY;INTERVAL=5;BYDAY=-1FR', '2000-01-31T09:00'], ['FREQ=YEARLY', '2000-02-29T09:00'], ['FREQ=DAILY;UNTIL=20261203T090000', '2001-02-03T09:00'],
  ] as const) {
    const later = ahead(ICAL.Recur.fromString(rule), start, early);
    assert.ok(later > start && later < early, rule);
    assert.deepEqual(dates(rule, later, early), dates(rule, start, early), rule);
  }
  // A count begins at the first date.
  assert.equal(ahead(ICAL.Recur.fromString('FREQ=DAILY;COUNT=9000'), '2001-02-03T09:00', early), '2001-02-03T09:00');
});

test('A subscribed calendar full of series is limited and leaves the own events alone', () => {
  const { db } = box(), calendar = new CalendarService(db, null as never, null as never, new EventBus()), from = Date.UTC(2026, 11, 1);
  db.run(`INSERT INTO calendars (id, name, color, writable, url) VALUES (9, 'f', '#000000', 0, 'https://calendar.example/a.ics')`);
  const add = (uid: string, id: number) => db.run(`INSERT INTO events (uid, title, location, description, start_local, end_local, tz, all_day, start_utc, end_utc, rrule, show_as, is_organizer, calendar_id)
    VALUES (?, ?, '', '', '2020-01-01T09:00', '2020-01-01T10:00', 'UTC', 0, ?, ?, 'FREQ=HOURLY', 'busy', 0, ?)`, uid, uid, Date.UTC(2020, 0, 1, 9), Date.UTC(2020, 0, 1, 10), id);
  for (let i = 0; i < 300; i++) add(`feed${i}`, 9);
  add('own', 1);
  const events = calendar.list(from, from + 10 * 86_400_000);
  assert.ok(events.length < 11_000, `${events.length} events`);
  assert.equal(events.filter((e) => e.title === 'own').length, 240);
});

test('Calendar and contacts wait as well after a refused password', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const { db } = box(), provider = { ...createDemoProvider(), listFolders: async () => [], watch: () => () => {} };
  const service = new MailService(db, {} as never, new SettingsStore(db, {} as never), new EventBus(), new MailStore(db), () => provider as never);
  service.start();
  service.setDavError(1, new Error('The server cannot be reached.'));
  assert.equal(service.davPaused(1), false);
  service.setDavError(1, new AuthError('refused'));
  t.mock.timers.tick(29 * 60_000);
  assert.equal(service.davPaused(1), true);
  t.mock.timers.tick(2 * 60_000);
  assert.equal(service.davPaused(1), false);
  service.setDavError(1, new AuthError('refused'));
  t.mock.timers.tick(31 * 60_000);
  assert.equal(service.davPaused(1), true);
  service.setDavError(1, null);
  assert.equal(service.davPaused(1), false);
  void service.stop();
});

test('Whether an answer is on its way is known without reading what is to be sent', () => {
  const { db, store, folder } = box(), id = store.upsert(1, folder, mail('1'))!, answering = () => store.full(store.row(id)!, null).answering;
  const add = (mode: string, relatedMessageId: number, sendAt: number, status = 'queued') => db.run('INSERT INTO outbox (account_id, payload, send_at, status) VALUES (1, ?, ?, ?)', JSON.stringify({ mode, relatedMessageId }), sendAt, status).id;
  add('forward', id, 1); add('new', id, 1); add('reply', id + 1, 1); add('reply', id, 1, 'error');
  assert.equal(answering(), null);
  const later = add('replyAll', id, 9_000), first = add('reply', id, 5_000);
  assert.deepEqual({ ...answering() }, { id: first, sendAt: 5_000 });
  db.run('DELETE FROM outbox WHERE id = ?', first);
  assert.deepEqual({ ...answering() }, { id: later, sendAt: 9_000 });
  const plan = db.all(`EXPLAIN QUERY PLAN SELECT id, send_at FROM outbox WHERE ${ANSWERS} = ? AND account_id = ? AND status IN ('queued', 'sending') ORDER BY send_at LIMIT 1`, id, 1).map((r) => r.detail).join();
  assert.match(plan, /COVERING INDEX outbox_answers/);
});

test('The outbox is shown without reading attachments', () => {
  const { db } = box(), plans: string[] = [], all = db.all.bind(db);
  db.all = ((sql: string, ...a: never[]) => { plans.push(...all(`EXPLAIN QUERY PLAN ${sql}`, ...a).map((r) => r.detail as string)); return all(sql, ...a); }) as typeof db.all;
  const outbox = new Outbox(db, {} as never, new EventBus(), {} as never), to = [{ name: 'Ä', address: 'a@example.org' }];
  for (const at of [2, 1]) db.run(`INSERT INTO outbox (account_id, payload, send_at, status) VALUES (1, ?, ?, 'queued')`, JSON.stringify({ subject: `“${at}”`, to, attachments: [] }), at);
  assert.deepEqual(outbox.items().map((x) => ({ ...x, id: 0 })), [1, 2].map((at) => ({ id: 0, sendAt: at, status: 'queued', error: null, subject: `“${at}”`, to })));
  assert.match(plans.join(), /COVERING INDEX outbox_items/);
});

test('A message taken back while its files are being fetched is not sent', async () => {
  const { db, store, folder } = box(), sent: unknown[] = [], id = store.upsert(1, folder, mail('1'))!;
  let release = () => {};
  const service = { store, account: () => ({ name: 'Me', email: 'me@example.org', aliases: [], kind: 'imap' }), attachment: () => new Promise((ok) => { release = () => ok({ filename: 'a', contentType: 'text/plain', content: Buffer.from('a') }); }),
    provider: () => ({ send: async (m: unknown) => { sent.push(m); }, setFlags: async () => {} }), sync: async () => {}, onSent() {} };
  const outbox = new Outbox(db, service as never, new EventBus(), { get: () => ({}) } as never);
  const payload = { accountId: 1, mode: 'forward', to: [{ name: '', address: 'a@example.org' }], cc: [], bcc: [], subject: 'x', html: '<p>x</p>', attachments: [], relatedMessageId: id, includeQuote: false, forwardAttachmentIds: [1], importance: 'normal', requestReadReceipt: false } as never;
  outbox.start?.();
  const one = outbox.enqueue(payload, Date.now());
  await new Promise((r) => setTimeout(r, 60));
  assert.ok(outbox.cancel(one)); release();
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(sent.length, 0); assert.deepEqual(outbox.items(), []);
  await outbox.stop();
});

test('The number of a deleted message is never used again, and files keep theirs', () => {
  const { db, store, folder } = box(), file = { remoteId: '2', filename: 'a.pdf', contentType: 'application/pdf', size: 9, inline: false };
  store.upsert(1, folder, mail('1')); const last = store.upsert(1, folder, mail('2', { attachments: [file] }))!, files = () => db.all('SELECT id FROM attachments').map((r) => r.id);
  const [first] = files();
  store.upsert(1, folder, mail('2', { attachments: [file], seen: true })); assert.deepEqual(files(), [first]);
  store.upsert(1, folder, mail('2', { attachments: [{ ...file, size: 10 }] })); assert.ok(files().length === 1 && files()[0]! > first!);
  db.run('DELETE FROM messages WHERE id = ?', last);
  assert.ok(store.upsert(1, folder, mail('3'))! > last);
});

test('Of files that others have sent, only as much is read as is needed', async () => {
  const zip = (files: Record<string, string>) => Buffer.from(zipSync(Object.fromEntries(Object.entries(files).map(([name, xml]) => [name, strToU8(xml)]))));
  const p = '<w:p><w:r><w:t>word</w:t></w:r></w:p>', doc = zip({ 'word/document.xml': p.repeat(5_000), 'word/other.xml': p });
  assert.equal((await extractText('a.docx', doc)).match(/word/g)!.length, 5_000);
  assert.equal((await extractText('a.docx', doc, p.length * 100)).match(/word/g)!.length, 100);
  const sheet = zip({ 'xl/sharedStrings.xml': '<si><t>Ann</t></si><si><t>Ben</t></si>', 'xl/worksheets/sheet1.xml': '<row><c t="s"><v>1</v></c><c t="s"><v>0</v></c><c><v>7</v></c></row><row><c t="s"><v>1</v></c><c t="s"><v>9</v></c></row>' });
  for (const most of [undefined, 10_000]) assert.equal(await extractText('a.xlsx', sheet, most), 'Ben | Ann | 7\nBen | ');
});

/** A server with two folders that does not say what a moved mail is called in its new place. */
function silentServer(names: string[]) {
  const boxes = new Map(['INBOX', 'Trash'].map((f) => [f, new Map<string, RemoteMessage>()])), state = { uid: 100, down: false, away: false };
  for (const n of names) boxes.get('INBOX')!.set(n, mail(n));
  const provider = {
    ...createDemoProvider(),
    listFolders: async () => state.away ? Promise.reject(new Error('away')) : ['INBOX', 'Trash'].map((f) => ({ remoteId: f, parentRemoteId: null, name: f, path: f, role: f === 'INBOX' ? 'inbox' : 'trash', total: 0, unread: 0 })),
    async *sync(f: string, ctx: { known: () => Set<string> }) {
      const known = ctx.known(), here = boxes.get(f)!;
      yield { upserts: [...here.values()].filter((m) => !known.has(m.remoteId) && m.subject !== 'old'), deletes: [...known].filter((k) => !here.has(k)) };
    },
    async move(from: string, ids: string[], to: string) {
      if (state.down) throw new Error('down');
      for (const id of ids) { const m = boxes.get(from)!.get(id)!, uid = String(++state.uid); boxes.get(from)!.delete(id); boxes.get(to)!.set(uid, { ...m, remoteId: uid, subject: id === '3' ? 'old' : m.subject }); }
      return new Map(ids.map((id) => [id, null]));
    },
  };
  return { boxes, state, provider };
}

test('What hangs on a mail survives a move whose new number the server does not tell', async () => {
  const db = new Db(':memory:'), store = new MailStore(db), one = silentServer(['1', '2', '3']), two = silentServer(['4']);
  for (const who of ['one', 'two']) db.run(`INSERT INTO accounts (kind, auth, email, config, secret) VALUES ('imap', 'password', ?, '{}', NULL)`, who);
  const service = new MailService(db, { open: () => ({}), seal: () => '' } as never, new SettingsStore(db, {} as never), new EventBus(), store, (a) => (a.email === 'one' ? one : two).provider as never);
  service.start(); await service.sync(1); await service.sync(2);
  const id = (subject: string) => db.get('SELECT id FROM messages WHERE message_id = ?', `<${subject}@x>`)?.id as number | undefined, at = (n: number) => store.folderRow(store.row(n)!.folder_id)!.name;
  const [a, b, c, d] = ['1', '2', '3', '4'].map((x) => id(x)!) as [number, number, number, number];
  db.run('UPDATE messages SET no_ai = 1, pinned = 1 WHERE id = ?', a); store.setCategoryNames(a, ['Customers']);
  const moved = await service.act([a, b, c], { type: 'delete' }), undo = service.remember(moved)!;
  assert.equal(at(a), 'Trash');
  await service.sync(1);
  assert.match(store.row(a)!.remote_id, /^\d+$/); assert.equal(store.row(a)!.no_ai, 1); assert.equal(store.row(a)!.pinned, 1); assert.deepEqual(store.categoryNames(a), ['Customers']);
  assert.equal(id('3'), undefined, 'too old for this computer');
  assert.equal(db.get('SELECT COUNT(*) AS n FROM messages WHERE account_id = 1')!.n, 2);
  await assert.rejects(service.undo(undo), /no longer exists/); // the old one; the others are back
  await service.sync(1);
  assert.equal(at(a), 'INBOX'); assert.equal(at(b), 'INBOX'); assert.equal(store.row(a)!.no_ai, 1);

  // Something is wanted before the new number is known.
  await service.act([a], { type: 'delete' }); await service.act([a], { type: 'delete' });
  assert.equal(at(a), 'Trash', 'not for good without the explicit wish');
  // Out of reach right after a move: nothing is done, and it is said.
  await service.sync(1); one.state.away = true;
  await service.act([b], { type: 'delete' }); await service.sync(1);
  await assert.rejects(service.act([b], { type: 'read' }), /interrupted/);
  one.state.away = false; await service.sync(1); await service.act([b], { type: 'read' });
  await service.undo(service.remember([{ id: b, accountId: 1, messageId: '<2@x>', from: store.folderByRole(1, 'inbox')!.id, to: store.folderByRole(1, 'trash')!.id, snoozed: null }])!); await service.sync(1);

  // One account is down: the other one's mail has gone and can be taken back.
  two.state.down = true;
  const trouble: string[] = [], part = await service.act([d, b], { type: 'delete' }, trouble);
  assert.deepEqual([part.map((x) => x.id), trouble, at(b), at(d)], [[b], ['down'], 'Trash', 'INBOX']);
  await assert.rejects(service.act([d], { type: 'delete' }), /down/);
  await service.stop();
});

test('Deleted mail is not among the hits of a search or in a category', () => {
  const { db, store, folder } = box(), trash = db.run(`INSERT INTO folders (account_id, remote_id, name, path, role) VALUES (1, 'T', 'Trash', 'T', 'trash')`).id;
  const here = store.upsert(1, folder, mail('1'))!, gone = store.upsert(1, trash, mail('2'))!, found = (q: object) => store.list(q).map((m) => m.id);
  for (const id of [here, gone]) store.setCategoryNames(id, ['Customers']);
  assert.deepEqual(found({ categoryId: store.categoryId('Customers') }), [here]);
  assert.deepEqual(found({ q: 'text' }), [here]); assert.deepEqual(found({ q: 'text in:trash' }), [gone]); assert.deepEqual(found({ folderId: trash }), [gone]);
});

test('A PDF is read page by page and only as far as is needed', async () => {
  const pages = ['one', 'two', 'three'], objects = ['<</Type/Catalog/Pages 2 0 R>>', `<</Type/Pages/Count 3/Kids[${pages.map((_, i) => `${4 + i * 2} 0 R`).join(' ')}]>>`, '<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>',
    ...pages.flatMap((text, i) => [`<</Type/Page/Parent 2 0 R/MediaBox[0 0 600 800]/Contents ${5 + i * 2} 0 R/Resources<</Font<</F 3 0 R>>>>>>`, `<</Length ${text.length + 33}>>stream\nBT /F 12 Tf 10 700 Td (${text}) Tj ET\nendstream`])];
  let file = '%PDF-1.4\n';
  const at = objects.map((o, i) => { const start = file.length; file += `${i + 1} 0 obj\n${o}\nendobj\n`; return start; }), xref = file.length;
  file += `xref\n0 ${at.length + 1}\n0000000000 65535 f \n${at.map((n) => `${String(n).padStart(10, '0')} 00000 n \n`).join('')}trailer<</Size ${at.length + 1}/Root 1 0 R>>\nstartxref\n${xref}\n%%EOF`;
  assert.deepEqual((await extractText('a.pdf', Buffer.from(file))).split(/\s+/), pages);
  assert.deepEqual((await extractText('a.pdf', Buffer.from(file), 16)).split(/\s+/), ['one']);
});

test('An update of the database that fails half way leaves it as it was', () => {
  const dir = mkdtempSync(join(tmpdir(), 'chatlook-update-')), file = join(dir, 'a.db');
  const look = () => { const d = new DatabaseSync(file), r = [d.prepare('PRAGMA user_version').get()!.user_version, JSON.stringify(d.prepare('SELECT name, sql FROM sqlite_master ORDER BY name').all())]; d.close(); return r; };
  const change = (sql: string) => { const d = new DatabaseSync(file); d.exec(sql); d.close(); };
  try {
    change(`${MIGRATIONS[0]!}; PRAGMA user_version = 1`);
    // In the way of the last step, then of the indexes that follow the steps.
    for (const name of ['contact_groups', 'outbox_items']) {
      change(`CREATE TABLE ${name} (x)`);
      const before = look();
      assert.throws(() => new Db(file), /already/);
      assert.deepEqual(look(), before); assert.equal(before[0], 1);
      change(`DROP TABLE ${name}`);
    }
    new Db(file).close();
    assert.equal(look()[0], MIGRATIONS.length);
    const now = look(); new Db(file).close(); assert.deepEqual(look(), now);
    change(`PRAGMA user_version = ${MIGRATIONS.length + 1}`);
    assert.throws(() => new Db(file), /newer version/);
  } finally { rmSync(dir, { recursive: true }); }
});
