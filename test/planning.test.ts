import assert from 'node:assert/strict';
import { createServer, request, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import { feedUrl, loadFeed, type FeedOptions } from '../server/calendar/feed.ts';
import { parseIcs } from '../server/calendar/ics.ts';
import { Db } from '../server/db.ts';
import { nextDue, Pim } from '../server/pim.ts';
import { parseVcards, patchVcard, toVcard } from '../server/vcard.ts';
import type { CalendarOccurrence, ContactInput, DayPlan, EventInput, Task, TaskInput, Understood } from '../shared/types.ts';
import { demo } from './support/demo.ts';

const nothing = () => ({ json: {} });
const DAY = 86_400_000;
const iso = (ms: number) => new Date(ms).toLocaleDateString('sv-SE');
/** A web server on this computer that answers for every https address. */
async function web(answer: (req: IncomingMessage, res: ServerResponse) => void) {
  const server = createServer(answer);
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
  const { port } = server.address() as AddressInfo;
  const feeds: FeedOptions = { request: ((u: URL, o: object, done: (r: IncomingMessage) => void) => request({ host: '127.0.0.1', port, path: u.pathname, ...o, lookup: undefined, headers: { ...(o as { headers: object }).headers, host: u.host } }, done)) as never, resolve: (() => {}) as never };
  return { feeds, close: () => { server.closeAllConnections(); server.close(); } };
}
const ics = (...events: string[]) => ['BEGIN:VCALENDAR', 'VERSION:2.0', 'X-WR-CALNAME:School\\, north', ...events.flatMap((e) => ['BEGIN:VEVENT', ...e.split('|'), 'END:VEVENT']), 'END:VCALENDAR', ''].join('\r\n');
const event = (more: Partial<EventInput> = {}): EventInput => ({ accountId: null, title: 'Planning', location: '', description: '', start: '2027-03-01T10:00', end: '2027-03-01T11:00', tz: 'Europe/Berlin', allDay: false, rrule: null, reminderMinutes: null, showAs: 'busy', attendees: [], ...more });

test('subscribed calendars: address, limits, redirects', async () => {
  assert.equal(feedUrl(' webcal://school.example/all.ics#x '), 'https://school.example/all.ics');
  for (const bad of ['http://school.example/all.ics', 'file:///etc/passwd', 'school', 'https://a:b@school.example/']) assert.throws(() => feedUrl(bad), bad);
  const seen: string[] = [];
  const w = await web((req, res) => {
    seen.push(`${req.url} ${req.headers['if-none-match'] ?? '-'}`);
    if (req.url === '/moved') return void res.writeHead(302, { location: '/ok' }).end();
    if (req.url === '/down') return void res.writeHead(302, { location: 'http://school.example/ok' }).end();
    if (req.url === '/loop') return void res.writeHead(302, { location: '/loop' }).end();
    if (req.url === '/page') return void res.end('<html>');
    if (req.url === '/large') return void res.end(`BEGIN:VCALENDAR${'x'.repeat(6 * 1024 * 1024)}`);
    if (req.headers['if-none-match']) return void res.writeHead(304).end();
    res.writeHead(200, { etag: '"1"' }).end(ics());
  });
  const load = (path: string, etag = '') => loadFeed(`https://school.example${path}`, etag, w.feeds);
  try {
    assert.equal((await load('/moved'))!.etag, '"1"');
    assert.equal(await load('/ok', '"1"'), null);
    for (const path of ['/down', '/loop', '/page', '/large']) await assert.rejects(load(path), path);
    assert.ok(seen.filter((s) => s.startsWith('/loop')).length < 8);
    // The real lookup refuses the user's own network.
    for (const host of ['localhost', '127.0.0.1', '[::1]', '192.168.1.1']) await assert.rejects(loadFeed(`https://${host}/x`, ''), host);
  } finally { w.close(); }
});

test('subscribed calendars: shown, read-only, not counted as busy, read again', async () => {
  // Later than all events of the demo, which lie in this week and would make the time busy on some weekdays.
  const soon = new Date(Date.now() + 8 * DAY).toISOString().slice(0, 10).replaceAll('-', '');
  let body = ics(`UID:a|DTSTART:${soon}T080000Z|DTEND:${soon}T090000Z|SUMMARY:Trip|BEGIN:VALARM|TRIGGER:-PT5M|END:VALARM`, `UID:b|DTSTART:${soon}T100000Z|DTEND:${soon}T110000Z|RRULE:FREQ=DAILY;COUNT=5|SUMMARY:Break`), broken = false;
  const w = await web((_req, res) => void (broken ? res.writeHead(500).end() : res.end(body)));
  const t = await demo(nothing, {}, { feeds: w.feeds });
  const range = `/calendar?from=${Date.now()}&to=${Date.now() + 16 * DAY}`;
  const shown = async () => (await t.api<CalendarOccurrence[]>('GET', range)).filter((e) => e.calendarId === cal.id);
  let cal: any;
  try {
    await t.api('POST', '/calendars/subscribe', { url: 'webcal://school.example/all.ics' });
    cal = (await t.boot()).calendars.find((c) => c.url)!;
    assert.deepEqual([cal.name, cal.writable, cal.error], ['School, north', false, null]);
    await assert.rejects(t.api('POST', '/calendars/subscribe', { url: 'https://school.example/all.ics' }), /already/);
    const list = await shown();
    assert.deepEqual([list.filter((e) => e.title === 'Trip').length, list.filter((e) => e.title === 'Break').length, list[0]!.reminderMinutes], [1, 5, null]);
    await assert.rejects(t.api('PUT', `/calendar/${list[0]!.eventId}`, { event: event(), scope: 'series', occurrenceStart: null }), /only be read/);
    await assert.rejects(t.api('POST', `/calendar/${list[0]!.eventId}/delete`, { scope: 'series', occurrenceStart: null }), /only be read/);
    // On some days of the week an event of the demo is in the way.
    for (const e of (await t.api<CalendarOccurrence[]>('GET', range)).filter((x) => x.eventId && x.calendarId !== cal.id && !x.recurring)) await t.api('POST', `/calendar/${e.eventId}/delete`, { scope: 'series', occurrenceStart: null }).catch(() => {});
    const { people } = await t.api('POST', '/calendar/availability', { accountId: null, addresses: [], start: list[0]!.start, minutes: 30, tz: 'UTC', eventId: null });
    assert.equal(people[0].busy, false);
    assert.doesNotMatch(await (await t.raw('GET', '/api/calendar.ics')).text(), /SUMMARY:Trip/);
    body = ics(`UID:a|DTSTART:${soon}T080000Z|DTEND:${soon}T090000Z|SUMMARY:Longer trip`);
    await t.api('POST', `/calendars/${cal.id}/refresh`);
    assert.deepEqual((await shown()).map((e) => e.title), ['Longer trip']);
    // Dates of a series that were cancelled are left out, and moved ones are shown where they are now.
    const day = (n: number) => new Date(Date.now() + n * DAY).toISOString().slice(0, 10).replaceAll('-', '');
    body = ics(`UID:c|DTSTART:${day(2)}T080000Z|DTEND:${day(2)}T090000Z|RRULE:FREQ=DAILY;COUNT=4|SUMMARY:Class`, `UID:c|RECURRENCE-ID:${day(3)}T080000Z|DTSTART:${day(3)}T080000Z|DTEND:${day(3)}T090000Z|STATUS:CANCELLED|SUMMARY:Class`,
      `UID:c|RECURRENCE-ID:${day(4)}T080000Z|DTSTART:${day(4)}T120000Z|DTEND:${day(4)}T130000Z|SUMMARY:Class`, `UID:c|RECURRENCE-ID:${day(5)}T080000Z|DTSTART:20200101T080000Z|DTEND:20200101T090000Z|SUMMARY:Class`);
    await t.api('POST', `/calendars/${cal.id}/refresh`);
    assert.deepEqual((await shown()).map((e) => new Date(e.start).toISOString().replace(/[-:]|\.000/g, '')), [`${day(2)}T080000Z`, `${day(4)}T120000Z`]);
    body = ics(`UID:a|DTSTART:${soon}T080000Z|DTEND:${soon}T090000Z|SUMMARY:Longer trip`);
    await t.api('POST', `/calendars/${cal.id}/refresh`);
    // A failure is shown, and what was read before stays.
    broken = true;
    await t.api('POST', `/calendars/${cal.id}/refresh`);
    assert.match((await t.boot()).calendars.find((c) => c.id === cal.id)!.error!, /school\.example/);
    assert.equal((await shown()).length, 1);
    await t.api('DELETE', `/calendars/${cal.id}`);
    assert.equal((await shown()).length, 0);
  } finally { await t.stop(); w.close(); }
});

test('birthdays come from the contacts, with or without a year', async () => {
  const card = (b: string) => parseVcards(`BEGIN:VCARD\nVERSION:3.0\nFN:Lea\n${b}\nEND:VCARD`)[0]!.birthday;
  assert.deepEqual(['BDAY:1985-04-12', 'BDAY:19850412', 'BDAY;VALUE=date:1985-04-12T00:00:00Z', 'BDAY:--0412', 'BDAY;X-APPLE-OMIT-YEAR=1604:1604-04-12', 'BDAY:1985-13-12', 'BDAY:spring'].map(card), ['1985-04-12', '1985-04-12', '1985-04-12', '--04-12', '--04-12', '', '']);
  const lea: Omit<ContactInput, 'accountId'> = { name: 'Lea Hoffmann', email: 'lea@home.example', phone: '', company: '', jobTitle: '', address: '', notes: '', birthday: '--02-29' };
  assert.deepEqual(parseVcards(toVcard(lea)), [lea]);
  const patched = patchVcard(`BEGIN:VCARD\r\nVERSION:3.0\r\nFN:Lea Hoffmann\r\nEMAIL:lea@home.example\r\nBDAY;X-APPLE-OMIT-YEAR=1604:1604-05-01\r\nPHOTO:x\r\nEND:VCARD\r\n`, { ...lea, birthday: '1990-02-28' });
  assert.equal(parseVcards(patched)[0]!.birthday, '1990-02-28');
  assert.match(patched, /PHOTO:x/); assert.equal(patched.match(/BDAY/g)!.length, 1);

  const t = await demo(nothing);
  const on = async (day: string) => (await t.api<CalendarOccurrence[]>('GET', `/calendar?from=${Date.parse(day)}&to=${Date.parse(day) + DAY}`)).filter((e) => e.contactId).map((e) => e.title);
  try {
    await t.api('POST', '/contacts', { ...lea, accountId: null });
    await t.api('POST', '/contacts', { ...lea, name: 'Jonas', email: 'j@home.example', accountId: null, birthday: '1990-02-28' });
    assert.deepEqual((await on('2027-02-28')).sort(), ['Birthday: Jonas (37)', 'Birthday: Lea Hoffmann']);
    assert.deepEqual([await on('2028-02-29'), await on('1981-02-28')], [['Birthday: Lea Hoffmann'], ['Birthday: Lea Hoffmann']]);
    // A form that knows nothing of birthdays does not delete them.
    const { id, birthday: _b, ...old } = (await t.api('GET', '/contacts')).find((c: any) => c.name === 'Jonas');
    await t.api('PUT', `/contacts/${id}`, { ...old, phone: '1' });
    assert.equal((await t.api('GET', '/contacts')).find((c: any) => c.id === id).birthday, '1990-02-28');
    await t.api('PATCH', '/settings', { showBirthdays: false });
    assert.deepEqual(await on('2027-02-28'), []);
  } finally { await t.stop(); }
});

test('categories of events stay on this computer and belong to the whole series', async () => {
  const t = await demo(nothing);
  const list = async () => (await t.api<CalendarOccurrence[]>('GET', `/calendar?from=${Date.parse('2027-03-01')}&to=${Date.parse('2027-03-04')}`)).filter((e) => e.title === 'Planning');
  try {
    const [a, b] = (await t.boot()).categories;
    await t.api('POST', '/calendar', { event: event({ rrule: 'FREQ=DAILY;COUNT=3', categoryId: a!.id }), sendFrom: null });
    assert.deepEqual((await list()).map((e) => e.categoryId), [a!.id, a!.id, a!.id]);
    const one = (await list())[0]!;
    await t.api('PUT', `/calendar/${one.eventId}/category`, { categoryId: b!.id });
    await t.api('PUT', `/calendar/${one.eventId}`, { event: event({ rrule: 'FREQ=DAILY;COUNT=3', location: 'Room 2' }), scope: 'series', occurrenceStart: null });
    assert.deepEqual((await list()).map((e) => [e.categoryId, e.location]), Array(3).fill([b!.id, 'Room 2']));
    await t.api('PUT', `/calendar/${one.eventId}/category`, { categoryId: null });
    assert.equal((await list())[0]!.categoryId, null);
  } finally { await t.stop(); }
});

test('tasks: steps, repetition and reminder', async () => {
  assert.deepEqual([nextDue('2027-01-31', 'monthly', '2027-01-31'), nextDue('2027-01-01', 'daily', '2027-01-04'), nextDue('2027-01-08', 'weekdays', '2027-01-08'), nextDue('2027-01-05', 'weekly', '2027-01-04'), nextDue('2028-02-29', 'yearly', '2028-02-29'), nextDue(null, 'daily', '2027-01-04')],
    ['2027-02-28', '2027-01-04', '2027-01-11', '2027-01-12', '2029-02-28', '2027-01-05']);
  const t = await demo(nothing), today = iso(Date.now());
  const open = async () => (await t.api<Task[]>('GET', '/tasks')).filter((x) => x.title === 'Water the plants');
  try {
    const base = { accountId: null, title: 'Water the plants', notes: '', due: today, priority: 'normal', messageId: null };
    await t.api('POST', '/tasks', { ...base, done: false, steps: [{ text: 'Kitchen', done: true }, { text: 'Hall', done: false }], repeat: 'daily', remindAt: Date.now() + 3_600_000 });
    const [first] = await open();
    assert.deepEqual([first!.steps!.length, first!.repeat], [2, 'daily']);
    // A form without the new fields leaves them alone.
    await t.api('PUT', `/tasks/${first!.id}`, { ...base, done: false, notes: 'x' });
    assert.equal((await open())[0]!.steps!.length, 2);
    await t.api('PUT', `/tasks/${first!.id}`, { ...base, done: true });
    const [next, done] = (await open()).sort((a, b) => Number(a.done) - Number(b.done));
    assert.deepEqual([next!.done, next!.due, next!.repeat, next!.steps!.some((s) => s.done), Math.round((next!.remindAt! - first!.remindAt!) / 3_600_000)], [false, nextDue(today, 'daily'), 'daily', false, 24]);
    assert.deepEqual([done!.done, done!.repeat, done!.remindAt], [true, null, null]);
    // Done twice does not make two more.
    await t.api('PUT', `/tasks/${done!.id}`, { ...base, done: true });
    assert.equal((await open()).length, 2);
  } finally { await t.stop(); }
});

test('a series given in UTC stays in UTC', () => {
  const [series, single] = parseIcs(ics('UID:a|DTSTART:20270322T140000Z|DTEND:20270322T150000Z|RRULE:FREQ=WEEKLY|SUMMARY:x', 'UID:b|DTSTART:20270322T140000Z|DTEND:20270322T150000Z|SUMMARY:x')).events;
  assert.deepEqual([series!.tz, series!.start, single!.startUtc], ['UTC', '2027-03-22T14:00', Date.UTC(2027, 2, 22, 14)]);
});

test('repeated tasks on a server: two clicks, a server that fails, done elsewhere, day of the month, reminder', async () => {
  const db = new Db(':memory:'), server = new Map<string, TaskInput>(), today = iso(Date.now());
  let n = 0, fail = false, during = () => {};
  const needed = db.all('PRAGMA table_info(accounts)').filter((c) => c.notnull && c.dflt_value === null && !c.pk).map((c) => c.name as string);
  db.run(`INSERT INTO accounts (id, ${needed.join(', ')}) VALUES (1, ${needed.map(() => "'{}'").join(', ')})`);
  const pause = () => new Promise((ok) => setTimeout(ok, 5));
  const tasks = {
    list: async () => { const list = [...server].map(([remoteId, x]) => ({ ...x, remoteId })); during(); await pause(); return list; },
    create: async (x: TaskInput) => { await pause(); if (fail) throw new Error('offline'); server.set(`r${++n}`, { ...x }); return `r${n}`; },
    update: async (id: string, x: TaskInput) => { await pause(); server.set(id, { ...x }); }, remove: async () => {},
  };
  const pim = new Pim(db, { provider: () => ({ tasks }) } as never, { emit() {} } as never), open = () => pim.tasks().filter((x) => !x.done);
  const fresh = async (more: Partial<TaskInput> = {}) => { db.run('DELETE FROM tasks'); server.clear(); await pim.saveTask(null, { accountId: 1, title: 'Report', notes: '', due: today, priority: 'normal', done: false, messageId: null, repeat: 'daily', ...more }); return pim.tasks()[0]!; };
  let x = await fresh();
  await Promise.all([pim.saveTask(x.id, { ...x, done: true }), pim.saveTask(x.id, { ...x, done: true })]);
  assert.deepEqual([pim.tasks().length, server.size, open()[0]!.repeat], [2, 2, 'daily']);
  x = await fresh(); fail = true;
  await pim.saveTask(x.id, { ...x, done: true });
  assert.equal(open().length, 0);
  fail = false;
  await pim.syncRemote(1); await pim.syncRemote(1);
  assert.deepEqual([open().map((y) => y.repeat), pim.tasks().length], [['daily'], 2]);
  x = await fresh();
  server.set([...server.keys()][0]!, { ...x, done: true });
  await pim.syncRemote(1);
  assert.deepEqual(open().map((y) => [y.due, y.repeat]), [[nextDue(today, 'daily'), 'daily']]);
  // What is created while the list is on its way is not taken for deleted.
  x = await fresh(); let made: Promise<void> | undefined;
  during = () => { during = () => {}; made = pim.saveTask(null, { ...x, title: 'New one' }); };
  await pim.syncRemote(1); await made;
  assert.deepEqual(open().map((y) => [y.title, y.repeat]).sort(), [['New one', 'daily'], ['Report', 'daily']]);
  // The short month does not change the day for good.
  assert.equal(nextDue('2027-02-28', 'monthly', '2027-02-28', 31), '2027-03-31');
  assert.equal(nextDue('2027-02-10', 'monthly', '2027-02-10', 31), '2027-03-10');
  // Shown once, and again for the next one.
  x = await fresh({ remindAt: Date.now() - 1_000 });
  pim.checkReminders();
  await pim.saveTask(x.id, { ...x, done: true });
  assert.equal(Math.round((open()[0]!.remindAt! - x.remindAt!) / 3_600_000 / 24), 1);
  assert.equal(db.get('SELECT reminded FROM tasks WHERE done = 0')!.reminded, 0);
  db.close();
});

test('planning the day: only known items at free times, titles from here', async () => {
  let ids: string[] = [], text = '';
  const t = await demo((b) => {
    text = b.input[0].content;
    ids = [...text.matchAll(/^([TM]\d+): /gm)].map((m) => m[1]!);
    const free = /Free times:\n(\d\d:\d\d)–(\d\d:\d\d)/.exec(text)!;
    return { json: { blocks: [{ item: ids[0], start: free[1], minutes: 13, why: 'Due first' }, { item: ids[1], start: free[1], minutes: 30, why: 'overlaps' }, { item: 'T99999', start: free[1], minutes: 30, why: 'unknown' }, { item: ids[1], start: '03:00', minutes: 30, why: 'at night' }] } };
  });
  try {
    await t.api('POST', '/tasks', { accountId: null, title: 'File the report', notes: '', due: iso(Date.now()), priority: 'high', done: false, messageId: null });
    const before = (await t.api('GET', `/calendar?from=${Date.now() - 7 * DAY}&to=${Date.now() + 7 * DAY}`)).length;
    const plan = await t.api<DayPlan>('POST', '/ai/plan');
    assert.ok(ids.length > 1, 'items'); assert.match(text, /File the report/);
    assert.equal(plan.blocks.length, 1);
    const [b] = plan.blocks;
    assert.equal((Date.parse(b!.end) - Date.parse(b!.start)) / 60_000, 15);
    assert.ok(b!.taskId || b!.messageId);
    assert.equal((await t.api('GET', `/calendar?from=${Date.now() - 7 * DAY}&to=${Date.now() + 7 * DAY}`)).length, before, 'nothing is stored');
  } finally { await t.stop(); }
});

test('meetings and people: references that were shown, and nothing of excluded people', async () => {
  let id = 0;
  const t = await demo(() => ({ json: { answer: `They ask for a price [M${id}] [M99999].` } }));
  const meeting = (people: object[], description = '') => t.api('POST', '/ai/meeting', { eventId: null, title: 'Quote 2417', description, location: '', start: Date.now() + DAY, end: Date.now() + DAY + 3_600_000, people });
  try {
    const m = await t.find(/2417/), other = (await t.api('GET', '/messages?view=inbox')).find((x: any) => x.from.address !== m.from.address);
    id = m.id;
    const r = await meeting([m.from]);
    assert.deepEqual([r.text, r.refs.map((x: any) => x.id)], [`They ask for a price [M${id}] .`, [id]]);
    assert.deepEqual((await t.api('POST', '/ai/person', { address: m.from.address })).refs.map((x: any) => x.id), [id]);
    assert.ok(t.ai.requests.at(-1).input[0].content.includes(m.subject));
    const kept = (address: string) => t.api('GET', `/ai/person?address=${address}`).then((x) => x.note);
    assert.match((await kept(m.from.address.toUpperCase())).text, /ask for a price/); assert.equal(await kept('x@y.example'), null);
    // Online sources and tools play no part here.
    assert.ok(t.ai.requests.every((x: any) => !x.tools?.length));
    const count = t.ai.requests.length;
    await t.api('PATCH', '/settings', { aiExcluded: [m.from.address] });
    await assert.rejects(t.api('POST', '/ai/person', { address: m.from.address }), /excluded/);
    await assert.rejects(meeting([m.from]), /excluded/);
    assert.equal(t.ai.requests.length, count);
    await meeting([m.from, other.from], 'internal agenda');
    t.sql('INSERT INTO events (uid, title, location, description, start_local, end_local, tz, all_day, start_utc, end_utc, show_as, is_organizer, calendar_id, organizer) VALUES (?, ?, ?, ?, ?, ?, ?, 0, 1, 2, ?, 0, 1, ?)', 'theirs', 'Secret title', '', '', '2027-03-01T10:00', '2027-03-01T11:00', 'UTC', 'busy', JSON.stringify(m.from));
    await assert.rejects(t.api('POST', '/ai/meeting', { eventId: t.sql("SELECT id FROM events WHERE uid = 'theirs'")[0].id, title: 'Secret title', description: '', location: '', start: 1, end: 2, people: [other.from] }), /excluded/);
    await t.api('POST', '/ai/plan').catch(() => {});
    const sent = JSON.stringify(t.ai.requests.slice(count));
    assert.ok(!sent.includes(m.from.address), 'address'); assert.ok(!sent.includes(m.subject), 'subject'); assert.ok(!sent.includes('internal agenda'), 'text of the event');
  } finally { await t.stop(); }
});

test('a sentence becomes a filled-in form, a task falls into steps', async () => {
  const base = { kind: 'event', title: 'Lunch', start: '2027-03-05T12:00', end: '', location: 'Café', repeat: 'none', people: [], due: '', notes: '', important: false };
  let answer: object = {};
  const t = await demo(() => ({ json: answer }));
  const say = (more: object) => { answer = { ...base, ...more }; return t.api<Understood>('POST', '/ai/understand', { text: 'Lunch on Friday' }); };
  try {
    await t.api('POST', '/contacts', { accountId: null, name: 'Anna Becker', email: 'anna@home.example', phone: '', company: '', jobTitle: '', address: '', notes: '' });
    assert.deepEqual(await say({ people: ['anna', 'x@y.example', 'Nobody'], repeat: 'weekly' }), { kind: 'event', title: 'Lunch', start: '2027-03-05T12:00', end: '2027-03-05T13:00', allDay: false, location: 'Café', rrule: 'FREQ=WEEKLY', attendees: [{ name: 'Anna Becker', address: 'anna@home.example' }, { name: '', address: 'x@y.example' }] });
    // Two people of that name: nobody is invited by a guess.
    await t.api('POST', '/contacts', { accountId: null, name: 'Anna Wolf', email: 'wolf@home.example', phone: '', company: '', jobTitle: '', address: '', notes: '' });
    const two = await say({ people: ['Anna'], start: '2027-03-05', end: '2027-03-06' });
    assert.ok(two.kind === 'event' && two.allDay && two.end === '2027-03-07' && !two.attendees.length);
    assert.deepEqual(await say({ start: '2027-02-31T10:00', due: 'soon' }), { kind: 'task', title: 'Lunch', due: null, notes: '', priority: 'normal' });
    answer = { steps: ['1. Collect the figures', '– Write the text', 'Write the text', ' '] };
    assert.deepEqual(await t.api('POST', '/ai/steps', { title: 'Report', notes: '' }), { steps: ['Collect the figures', 'Write the text'] });
  } finally { await t.stop(); }
});
