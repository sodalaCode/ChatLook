import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildIcs, parseIcs } from '../server/calendar/ics.ts';
import { CalendarService } from '../server/calendar/service.ts';
import { localToUtc, utcToLocal } from '../server/calendar/time.ts';
import { Db } from '../server/db.ts';
import { EventBus } from '../server/events.ts';
import { MailStore } from '../server/mail/store.ts';
import type { EventInput } from '../shared/types.ts';

const at = (s: string) => Date.parse(s);
const base: EventInput = { accountId: null, title: 'Status meeting', location: '', description: '', start: '2026-03-23T09:00', end: '2026-03-23T10:00', tz: 'Europe/Berlin', allDay: false, rrule: 'FREQ=WEEKLY;COUNT=4', reminderMinutes: 15, showAs: 'busy', attendees: [] };

function setup() {
  const db = new Db(':memory:');
  db.run("INSERT INTO accounts (id, kind, auth, email, name, signature, config) VALUES (1, 'imap', 'password', 'me@example.org', 'Me', '', '{}')");
  db.run("INSERT INTO folders (id, account_id, remote_id, name, path, role) VALUES (1, 1, 'INBOX', 'INBOX', 'INBOX', 'inbox')");
  const sent: { to: { address: string }[]; subject: string; extra: { ics: { method: string; content: string } } }[] = [];
  const mail = {
    account: () => ({ id: 1, name: 'Me', email: 'me@example.org', aliases: [] }), isOwn: (_: number, a: string) => a.toLowerCase() === 'me@example.org', provider: () => ({}),
    store: { row: (id: number) => db.get('SELECT * FROM messages WHERE id = ?', id) },
  };
  const outbox = { enqueue: (p: any, _at: number, extra: any) => { sent.push({ ...p, extra }); return 1; } };
  const cal = new CalendarService(db, mail as never, outbox as never, new EventBus());
  const store = new MailStore(db);
  const incoming = (from: string, ics: string) => store.upsert(1, 1, {
    remoteId: String(Math.random()), messageId: '', inReplyTo: '', references: [], from: { name: '', address: from }, to: [], cc: [], bcc: [], replyTo: [], subject: '', date: 0,
    text: '', html: null, seen: false, flagged: false, answered: false, isDraft: false, importance: 'normal', categories: [], attachments: [], ics, headers: {},
  })!;
  return { db, cal, sent, incoming };
}

test('Local time and UTC on the days the clocks change', () => {
  assert.equal(localToUtc('2026-03-29T03:30', 'Europe/Berlin'), at('2026-03-29T01:30Z'));
  assert.equal(localToUtc('2026-03-29T02:30', 'Europe/Berlin'), at('2026-03-29T01:30Z'));
  assert.equal(localToUtc('2026-10-25T02:30', 'Europe/Berlin'), at('2026-10-25T00:30Z'));
  assert.equal(localToUtc('2026-10-25T12:00', 'Europe/Berlin'), at('2026-10-25T11:00Z'));
  assert.equal(utcToLocal(at('2026-07-01T10:00Z'), 'America/New_York'), '2026-07-01T06:00');
});

test('A series stays at 9 o’clock across the clock change; a single occurrence can be taken out', async () => {
  const { cal } = setup();
  await cal.create(base, null);
  const all = () => cal.list(at('2026-03-01T00:00Z'), at('2026-05-01T00:00Z'));
  assert.deepEqual(all().map((e) => new Date(e.start).toISOString().slice(0, 16)), ['2026-03-23T08:00', '2026-03-30T07:00', '2026-04-06T07:00', '2026-04-13T07:00']);
  const second = all()[1]!;
  await cal.remove(second.eventId, 'occurrence', second.start);
  assert.equal(all().length, 3);
  const third = all()[1]!;
  await cal.update(third.eventId, { ...base, title: 'Moved', start: '2026-04-07T14:00', end: '2026-04-07T15:00' }, 'occurrence', third.start);
  assert.deepEqual(all().map((e) => e.title), ['Status meeting', 'Moved', 'Status meeting']);
  const last = all().at(-1)!;
  await cal.update(last.eventId, { ...base, start: '2026-04-13T11:00', end: '2026-04-13T11:30' }, 'series', last.start);
  assert.equal(new Date(all()[0]!.start).toISOString(), '2026-03-23T10:00:00.000Z');
  await cal.remove(second.eventId, 'series', null);
  assert.equal(all().length, 1);
});

test('UNTIL in UTC includes the last occurrence', async () => {
  const { cal } = setup();
  await cal.create({ ...base, rrule: 'FREQ=WEEKLY;UNTIL=20260330T070000Z' }, null);
  assert.equal(cal.list(0, at('2027-01-01T00:00Z')).length, 2);
});

test('all-day event', async () => {
  const { cal } = setup();
  await cal.create({ ...base, allDay: true, start: '2026-05-01', end: '2026-05-03', rrule: null }, null);
  const [e] = cal.list(at('2026-05-02T00:00Z'), at('2026-05-02T12:00Z'));
  assert.equal(e!.end - e!.start, 2 * 86_400_000);
  assert.equal(cal.list(at('2026-05-03T00:00Z'), at('2026-05-04T00:00Z')).length, 0);
});

test('Outlook invitation with a Windows time zone', () => {
  const ics = ['BEGIN:VCALENDAR', 'METHOD:REQUEST', 'VERSION:2.0', 'BEGIN:VEVENT', 'UID:x1', 'DTSTART;TZID=W. Europe Standard Time:20260701T100000', 'DTEND;TZID=W. Europe Standard Time:20260701T113000',
    'SUMMARY:Planning\\, part 2', 'ORGANIZER;CN="Meier, Eva":mailto:eva@example.com', 'ATTENDEE;PARTSTAT=NEEDS-ACTION:mailto:me@example.org', 'SEQUENCE:2', 'END:VEVENT', 'END:VCALENDAR'].join('\r\n');
  const { method, events: [e] } = parseIcs(ics);
  assert.equal(method, 'REQUEST');
  assert.deepEqual([e!.title, e!.tz, e!.start, e!.organizer, e!.sequence], ['Planning, part 2', 'Europe/Berlin', '2026-07-01T10:00', { name: 'Meier, Eva', address: 'eva@example.com' }, 2]);
  assert.equal(e!.startUtc, at('2026-07-01T08:00Z'));
});

test('own zone definition in the file', () => {
  const ics = `BEGIN:VCALENDAR\r\nVERSION:2.0\r\nBEGIN:VTIMEZONE\r\nTZID:Custom Zone\r\nBEGIN:STANDARD\r\nDTSTART:16010101T000000\r\nTZOFFSETFROM:+0300\r\nTZOFFSETTO:+0300\r\nEND:STANDARD\r\nEND:VTIMEZONE\r\nBEGIN:VEVENT\r\nUID:z\r\nDTSTART;TZID=Custom Zone:20260701T100000\r\nDTEND;TZID=Custom Zone:20260701T110000\r\nSUMMARY:A\r\nEND:VEVENT\r\nEND:VCALENDAR`;
  assert.equal(parseIcs(ics).events[0]!.startUtc, at('2026-07-01T07:00Z'));
});

test('generated ICS file: long lines with umlauts, time zone, round trip', () => {
  const src = parseIcs(buildIcs('REQUEST', [{ uid: 'u', title: 'Ångström '.repeat(20), location: 'Room; 1', description: 'a\nb', start: '2026-07-01T10:00', end: '2026-07-01T11:00', tz: 'Europe/Berlin', allDay: false, startUtc: at('2026-07-01T08:00Z'), endUtc: at('2026-07-01T09:00Z'), rrule: 'FREQ=DAILY;COUNT=3', exdates: ['2026-07-02T10:00'], reminderMinutes: 30, organizer: { name: 'Me', address: 'me@example.org' }, attendees: [{ name: 'You', address: 'you@example.org', status: 'accepted' }], sequence: 1, cancelled: false, recurrence: null }]));
  const e = src.events[0]!;
  assert.deepEqual([e.title.trim(), e.location, e.description, e.start, e.reminderMinutes, e.exdates, e.attendees[0]!.status], ['Ångström '.repeat(20).trim(), 'Room; 1', 'a\nb', '2026-07-01T10:00', 30, ['2026-07-02T10:00'], 'accepted']);
  const text = buildIcs('PUBLISH', [e]);
  assert.ok(text.split('\r\n').every((l) => Buffer.byteLength(l) <= 75));
  assert.match(text, /BEGIN:DAYLIGHT\r\nDTSTART:20260329T020000\r\nTZOFFSETFROM:\+0100\r\nTZOFFSETTO:\+0200/);
});

test('Invite, receive the acceptance, ignore a stranger’s reply', async () => {
  const { cal, sent, incoming } = setup();
  await cal.create({ ...base, rrule: null, attendees: [{ name: 'Eva', address: 'eva@example.com' }] }, 1);
  assert.equal(sent[0]!.extra.ics.method, 'REQUEST');
  const invite = parseIcs(sent[0]!.extra.ics.content).events[0]!;
  const reply = buildIcs('REPLY', [{ ...invite, attendees: [{ name: 'Eva', address: 'eva@example.com', status: 'accepted' }] }]);
  const status = () => cal.list(0, 9e12)[0]!.attendees[0]!.status;
  cal.processIncoming([incoming('stranger@example.net', reply)]);
  assert.equal(status(), 'needs-action');
  cal.processIncoming([incoming('eva@example.com', reply)]);
  assert.equal(status(), 'accepted');
  cal.processIncoming([incoming('eva@example.com', buildIcs('CANCEL', [invite]))]);
  assert.equal(cal.list(0, 9e12).length, 1);
});

test('Accept an invitation, the organizer’s cancellation removes the event', async () => {
  const { cal, sent, incoming } = setup();
  const e = { uid: 'abc', title: 'Get-together', location: '', description: '', start: '2026-07-01T10:00', end: '2026-07-01T11:00', tz: 'Europe/Berlin', allDay: false, startUtc: at('2026-07-01T08:00Z'), endUtc: at('2026-07-01T09:00Z'), rrule: null, exdates: [], reminderMinutes: null, organizer: { name: 'Eva', address: 'eva@example.com' }, attendees: [{ name: 'Me', address: 'me@example.org', status: 'needs-action' as const }], sequence: 0, cancelled: false, recurrence: null };
  await cal.respond(incoming('eva@example.com', buildIcs('REQUEST', [e])), 'accepted', 'See you');
  assert.equal(sent[0]!.to[0]!.address, 'eva@example.com');
  assert.equal(parseIcs(sent[0]!.extra.ics.content).events[0]!.attendees[0]!.status, 'accepted');
  assert.equal(cal.list(0, 9e12)[0]!.myStatus, 'accepted');
  cal.processIncoming([incoming('eva@example.com', buildIcs('REQUEST', [{ ...e, start: '2026-07-02T10:00', end: '2026-07-02T11:00', startUtc: e.startUtc + 86_400_000, endUtc: e.endUtc + 86_400_000, sequence: 1 }]))]);
  assert.equal(cal.list(0, 9e12)[0]!.myStatus, 'needs-action');
  cal.processIncoming([incoming('eva@example.com', buildIcs('CANCEL', [{ ...e, sequence: 2 }]))]);
  assert.equal(cal.list(0, 9e12).length, 0);
});

test('A single occurrence of an accepted series is moved and cancelled', async () => {
  const { cal, incoming } = setup();
  const e = { uid: 'series', title: 'Series', location: '', description: '', start: '2026-07-01T10:00', end: '2026-07-01T11:00', tz: 'Europe/Berlin', allDay: false, startUtc: at('2026-07-01T08:00Z'), endUtc: at('2026-07-01T09:00Z'), rrule: 'FREQ=DAILY;COUNT=3', exdates: [], reminderMinutes: null, organizer: { name: 'Eva', address: 'eva@example.com' }, attendees: [], sequence: 0, cancelled: false, recurrence: null };
  await cal.respond(incoming('eva@example.com', buildIcs('REQUEST', [e])), 'accepted', '');
  const one = { ...e, rrule: null, start: '2026-07-02T15:00', end: '2026-07-02T16:00', recurrence: { local: '2026-07-02T10:00', utc: at('2026-07-02T08:00Z') } };
  cal.processIncoming([incoming('eva@example.com', buildIcs('REQUEST', [one]))]);
  const starts = () => cal.list(0, 9e12).map((x) => new Date(x.start).toISOString().slice(5, 16));
  assert.deepEqual(starts(), ['07-01T08:00', '07-02T13:00', '07-03T08:00']);
  cal.processIncoming([incoming('eva@example.com', buildIcs('CANCEL', [one]))]);
  assert.deepEqual(starts(), ['07-01T08:00', '07-03T08:00']);
  cal.processIncoming([incoming('eva@example.com', buildIcs('CANCEL', [{ ...e, sequence: 1 }]))]);
  assert.deepEqual(starts(), []);
});
