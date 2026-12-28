import assert from 'node:assert/strict';
import { after, before, beforeEach, test } from 'node:test';
import { CalendarService } from '../server/calendar/service.ts';
import { Db } from '../server/db.ts';
import { EventBus } from '../server/events.ts';
import { MailStore } from '../server/mail/store.ts';
import { CalDav, createCardDav } from '../server/providers/dav.ts';
import { parseVcards, patchVcard } from '../server/vcard.ts';
import type { EventInput } from '../shared/types.ts';
import { fakeDav, type FakeDav } from './support/dav.ts';

let dav: FakeDav;
before(async () => { dav = await fakeDav(); });
beforeEach(() => dav.items.clear());
after(() => dav.stop());
const options = (more = {}) => ({ url: dav.url, username: 'otto', password: 's3cret', email: 'otto@company.test', ...more });
const at = (s: string) => Date.parse(s);

function device() {
  const db = new Db(':memory:'), caldav = new CalDav(options());
  db.run("INSERT INTO accounts (id, kind, auth, email, name, signature, config) VALUES (1, 'imap', 'password', 'otto@company.test', 'Otto', '', '{}')");
  db.run("INSERT INTO folders (id, account_id, remote_id, name, path, role) VALUES (1, 1, 'INBOX', 'INBOX', 'INBOX', 'inbox')");
  const sent: { to: { address: string }[]; subject: string; extra: { ics: { method: string; content: string } } }[] = [];
  const store = new MailStore(db);
  const mail = { account: () => ({ id: 1, name: 'Otto', email: 'otto@company.test', username: '', dav: null, aliases: [] }), isOwn: (_: number, a: string) => a.toLowerCase() === 'otto@company.test', provider: () => ({ caldav }), store };
  const cal = new CalendarService(db, mail as never, { enqueue: (p: any, _at: number, extra: any) => { sent.push({ ...p, extra }); return 1; } } as never, new EventBus());
  const all = () => cal.list(at('2027-01-01T00:00Z'), at('2027-03-01T00:00Z'));
  const receive = (from: string, ics: string) => store.upsert(1, 1, {
    remoteId: String(Math.random()), messageId: '', inReplyTo: '', references: [], from: { name: '', address: from }, to: [], cc: [], bcc: [], replyTo: [], subject: '', date: 0,
    text: '', html: null, seen: false, flagged: false, answered: false, isDraft: false, importance: 'normal', categories: [], attachments: [], ics, headers: {},
  })!;
  return { db, cal, sent, all, receive, sync: () => cal.syncRemote(1, true), calendar: (name: string) => cal.calendars().find((c) => c.name === name)! };
}
const base: EventInput = { accountId: 1, title: 'Stand-up', location: '', description: '', start: '2027-01-04T09:00', end: '2027-01-04T09:30', tz: 'Europe/Berlin', allDay: false, rrule: 'FREQ=WEEKLY;COUNT=4', reminderMinutes: 10, showAs: 'busy', attendees: [] };
const starts = (d: ReturnType<typeof device>) => d.all().map((e) => `${new Date(e.start).toISOString().slice(0, 16)} ${e.title}`);
const work = () => [...dav.items].filter(([p]) => p.startsWith('/cal/work/'));

test('CalDAV: finds the calendars; two devices see the same series, its exceptions and deletions', async () => {
  const a = device(), b = device();
  await a.sync();
  assert.deepEqual(a.cal.calendars().map((c) => [c.name, c.writable, c.main, c.color]), [['My calendar', true, true, ''], ['Work', true, true, '#1F6A72'], ['Holidays', false, false, '']]);
  await a.cal.create(base, null);
  assert.equal(work().length, 1);
  assert.doesNotMatch(work()[0]![1].body, /METHOD/);
  await b.sync();
  assert.equal(b.all().length, 4);
  assert.equal(b.all()[0]!.reminderMinutes, 10);

  // A single date changed on b, another one deleted on a.
  const second = b.all()[1]!;
  await b.cal.update(second.eventId, { ...base, title: 'Later', start: '2027-01-11T14:00', end: '2027-01-11T14:30' }, 'occurrence', second.start);
  assert.match(work()[0]![1].body, /RECURRENCE-ID;TZID=Europe\/Berlin:20270111T090000/);
  assert.doesNotMatch(work()[0]![1].body, /EXDATE/);
  await a.sync();
  const last = a.all().at(-1)!;
  await a.cal.remove(last.eventId, 'occurrence', last.start);
  await b.sync();
  const expected = ['2027-01-04T08:00 Stand-up', '2027-01-11T13:00 Later', '2027-01-18T08:00 Stand-up'];
  assert.deepEqual([starts(a), starts(b)], [expected, expected]);

  const asked = dav.requests.length;
  await b.sync();
  assert.ok(!dav.requests.slice(asked).some((r) => /^REPORT/.test(r)), 'nothing changed, nothing read');
  await a.cal.remove(a.all()[0]!.eventId, 'series', a.all()[0]!.start);
  assert.equal(work().length, 0);
  await b.sync();
  assert.deepEqual(b.all(), []);
});

test('CalDAV: what ChatLook does not know stays; a conflict does not overwrite the other device', async () => {
  const a = device();
  const body = (title: string) => ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Other//EN', 'BEGIN:VEVENT', 'UID:foreign', 'DTSTAMP:20270101T000000Z', 'DTSTART:20270105T100000Z', 'DTEND:20270105T110000Z', `SUMMARY:${title}`, 'COLOR:teal', 'ATTACH:https://example.org/plan.pdf',
    'TRANSP:TRANSPARENT', 'BEGIN:VALARM', 'ACTION:AUDIO', 'TRIGGER:-PT20M', 'END:VALARM', 'BEGIN:VALARM', 'ACTION:DISPLAY', 'DESCRIPTION:x', 'TRIGGER:-PT1H', 'END:VALARM', 'END:VEVENT', 'END:VCALENDAR', ''].join('\r\n');
  dav.items.set('/cal/work/foreign%40x.ics', { body: body('Plan'), etag: '"x1"' });
  await a.sync();
  const e = a.all()[0]!;
  assert.deepEqual([e.title, e.showAs, e.reminderMinutes, e.isOrganizer], ['Plan', 'free', 20, true]);
  const input = { ...base, rrule: null, title: 'New plan', start: '2027-01-05T10:00', end: '2027-01-05T11:00', tz: 'UTC', reminderMinutes: 20, showAs: 'free' as const };
  await a.cal.update(e.eventId, input, 'series', e.start);
  const stored = work()[0]![1].body;
  for (const part of [/SUMMARY:New plan/, /COLOR:teal/, /ATTACH:https:\/\/example.org\/plan.pdf/, /ACTION:AUDIO/, /TRIGGER:-PT1H/, /TRANSP:TRANSPARENT/]) assert.match(stored, part);

  dav.items.set('/cal/work/foreign%40x.ics', { body: body('Changed on the phone'), etag: '"x2"' });
  await assert.rejects(a.cal.update(a.all()[0]!.eventId, { ...input, title: 'Mine' }, 'series', null), /changed on another device/);
  await a.sync();
  assert.deepEqual(a.all().map((x) => x.title), ['Changed on the phone']);
});

test('CalDAV: invitations go out by mail, answers and accepted invitations reach the server', async () => {
  const a = device();
  await a.sync();
  await a.cal.create({ ...base, rrule: null, title: 'Planning', attendees: [{ name: 'Anna', address: 'anna@company.test' }] }, null);
  assert.deepEqual(a.sent.map((m) => [m.to[0]!.address, m.extra.ics.method]), [['anna@company.test', 'REQUEST']]);
  assert.match(work()[0]![1].body.replace(/\r\n /g, ''), /ATTENDEE[^\r]*SCHEDULE-AGENT=CLIENT/);
  const reply = a.sent[0]!.extra.ics.content.replace('METHOD:REQUEST', 'METHOD:REPLY').replace('NEEDS-ACTION', 'ACCEPTED');
  a.cal.processIncoming([a.receive('anna@company.test', reply)]);
  await a.sync();
  assert.equal(a.all()[0]!.attendees[0]!.status, 'accepted');
  assert.match(work()[0]![1].body, /PARTSTAT=ACCEPTED/);

  const invite = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'METHOD:REQUEST', 'BEGIN:VEVENT', 'UID:from-anna', 'DTSTART:20270106T100000Z', 'DTEND:20270106T110000Z', 'SUMMARY:Review', 'ORGANIZER:mailto:anna@company.test', 'ATTENDEE;PARTSTAT=NEEDS-ACTION:mailto:otto@company.test', 'END:VEVENT', 'END:VCALENDAR', ''].join('\r\n');
  await a.cal.respond(a.receive('anna@company.test', invite), 'accepted', '');
  assert.equal(work().length, 2);
  const b = device();
  await b.sync();
  assert.deepEqual(b.all().map((e) => [e.title, e.isOrganizer, e.myStatus]), [['Planning', true, null], ['Review', false, 'accepted']]);
});

test('CalDAV: a change that cannot be stored is undone; read-only calendars stay untouched', async () => {
  const a = device();
  dav.items.set('/cal/holidays/h.ics', { body: 'BEGIN:VCALENDAR\r\nVERSION:2.0\r\nBEGIN:VEVENT\r\nUID:h\r\nDTSTART;VALUE=DATE:20270106\r\nDTEND;VALUE=DATE:20270107\r\nSUMMARY:Epiphany\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n', etag: '"h"' });
  await a.sync();
  await assert.rejects(a.cal.create({ ...base, calendarId: a.calendar('Holidays').id }, null), /only be read/);
  await assert.rejects(a.cal.remove(a.all()[0]!.eventId, 'series', null), /only be read/);
  assert.deepEqual(a.cal.busy(at('2027-01-06T00:00Z'), at('2027-01-07T00:00Z')), [], 'public holidays do not make anyone busy');
  await a.cal.saveCalendar(a.calendar('Holidays').id, { visible: false });
  assert.deepEqual(a.all(), []);
  dav.full = true;
  await assert.rejects(a.cal.create(base, null), /no space/);
  dav.full = false;
  assert.deepEqual(a.all(), []);
});

test('Finding a time: attendees from the server, own events, working hours', async () => {
  const a = device(), next = Math.ceil((Date.now() / 86_400_000 - 4) / 7) * 7 + 4 + 7, day = (n: number) => new Date((next + n) * 86_400_000).toISOString().slice(0, 10), MON = day(0), TUE = day(1); // a Monday to come: only times ahead are offered
  await a.sync();
  await a.cal.create({ ...base, rrule: null, start: `${MON}T10:00`, end: `${MON}T11:00`, tz: 'UTC' }, null);
  dav.busy.set('anna@company.test', 'DT080000Z/DT100000Z,DT120000Z/PT5H'.replaceAll('D', MON.replaceAll('-', '')));
  const q = { accountId: 1, addresses: ['anna@company.test', 'who@else.test'], start: at(`${MON}T08:00Z`), minutes: 60, tz: 'UTC', eventId: null };
  const r = await a.cal.availability(q);
  assert.deepEqual(r.people, [{ address: '', busy: false }, { address: 'anna@company.test', busy: true }, { address: 'who@else.test', busy: null }]);
  assert.deepEqual(r.slots.slice(0, 4).map((s) => new Date(s.start).toISOString().slice(0, 16)), [`${MON}T11:00`, `${MON}T17:00`, `${TUE}T08:00`, `${TUE}T11:00`]);
  assert.ok(r.slots.every((s) => ![0, 6].includes(new Date(s.start).getUTCDay())));
  assert.deepEqual((await a.cal.availability({ ...q, addresses: [], eventId: a.cal.list(at(`${MON}T00:00Z`), at(`${TUE}T00:00Z`))[0]!.eventId, start: at(`${MON}T10:00Z`) })).people, [{ address: '', busy: false }], 'the event itself does not count');
});

test('CardDAV: contacts in both directions, unknown fields stay', async () => {
  const card = 'BEGIN:VCARD\r\nVERSION:3.0\r\nUID:1\r\nFN:Lea Hoffmann\r\nN:Hoffmann;Lea;;;\r\nitem1.EMAIL;TYPE=WORK:lea@mail.example\r\nEMAIL;TYPE=HOME:lea@home.example\r\nBDAY:1990-04-01\r\nPHOTO;ENCODING=b:AAAA\r\nEND:VCARD\r\n';
  dav.items.set('/card/people/1.vcf', { body: card, etag: '"c1"' });
  dav.items.set('/card/people/g.vcf', { body: 'BEGIN:VCARD\r\nVERSION:3.0\r\nFN:Team\r\nX-ADDRESSBOOKSERVER-KIND:group\r\nEND:VCARD\r\n', etag: '"g1"' });
  const book = createCardDav(options());
  const [lea, ...rest] = await book.list();
  assert.deepEqual([lea!.name, lea!.email, rest.length], ['Lea Hoffmann', 'lea@mail.example', 0]);
  await book.update(lea!.remoteId, { ...lea!, email: 'lea@new.example', phone: '+49 30 1' });
  const stored = dav.items.get('/card/people/1.vcf')!.body;
  for (const part of [/item1.EMAIL;TYPE=WORK:lea@new.example/, /EMAIL;TYPE=HOME:lea@home.example/, /BDAY:1990-04-01/, /PHOTO/, /TEL:\+49 30 1/]) assert.match(stored, part);
  const id = await book.create({ name: 'Tarek Yılmaz', email: 't@x.example', phone: '', company: '', jobTitle: '', address: '', notes: 'a;b\nc' });
  assert.deepEqual((await book.list()).map((c) => [c.name, c.notes]), [['Lea Hoffmann', ''], ['Tarek Yılmaz', 'a;b\nc']]);
  await book.remove(id);
  assert.equal((await book.list()).length, 1);
  assert.equal(parseVcards(patchVcard(card, { ...parseVcards(card)[0]!, email: '' }))[0]!.email, 'lea@home.example');
});

test('DAV: the password goes nowhere else', async () => {
  await assert.rejects(async () => new CalDav(options({ url: 'http://example.org/' })).calendars(), /https/);
  await assert.rejects(new CalDav(options({ password: 'wrong' })).calendars(), /user name or password/);
  await assert.rejects(new CalDav(options()).put('https://elsewhere.example/x.ics', '', null), /unknown address/);
});
