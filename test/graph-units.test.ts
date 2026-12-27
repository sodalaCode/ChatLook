import test from 'node:test';
import assert from 'node:assert/strict';
import { toGraphRecurrence, toRRule, type SeriesStart } from '../server/providers/graph/recurrence.ts';
import { htmlToText, textToHtml } from '../server/providers/graph/text.ts';
import { epochToWall, toIana, toWindows, wallToEpoch } from '../server/providers/graph/zones.ts';

const berlin: SeriesStart = { wall: '2027-01-12T10:00:00', tz: 'Europe/Berlin', allDay: false }; // a Tuesday

test('recurrence rules survive the way to Graph and back', () => {
  for (const rule of [
    'FREQ=DAILY', 'FREQ=DAILY;INTERVAL=3;COUNT=10', 'FREQ=WEEKLY;BYDAY=TU', 'FREQ=WEEKLY;INTERVAL=2;BYDAY=MO,WE,FR;UNTIL=20270630T080000Z',
    'FREQ=WEEKLY;INTERVAL=2;BYDAY=TU;WKST=SU', 'FREQ=MONTHLY;BYMONTHDAY=12', 'FREQ=MONTHLY;INTERVAL=2;BYDAY=2TU', 'FREQ=MONTHLY;BYDAY=-1FR',
    'FREQ=MONTHLY;BYDAY=MO,TU,WE,TH,FR;BYSETPOS=-1', 'FREQ=YEARLY;BYMONTH=1;BYMONTHDAY=12', 'FREQ=YEARLY;BYMONTH=3;BYDAY=-1SU;COUNT=5',
  ]) assert.equal(toRRule(toGraphRecurrence(rule, berlin), berlin), rule);
});

test('missing parts of a rule come from the start date', () => {
  assert.deepEqual(toGraphRecurrence('FREQ=WEEKLY', berlin), {
    pattern: { type: 'weekly', interval: 1, daysOfWeek: ['tuesday'], firstDayOfWeek: 'monday' }, range: { type: 'noEnd', startDate: '2027-01-12' },
  });
  assert.equal(toGraphRecurrence('FREQ=MONTHLY', berlin).pattern.dayOfMonth, 12);
  assert.equal(toGraphRecurrence('FREQ=YEARLY', berlin).pattern.month, 1);
  assert.deepEqual(toGraphRecurrence('FREQ=DAILY;BYDAY=MO,TU,WE,TH,FR', berlin).pattern.type, 'weekly');
  assert.equal(toGraphRecurrence('FREQ=MONTHLY;BYMONTHDAY=-1', berlin).pattern.dayOfMonth, 31);
});

test('UNTIL becomes the last local day on which an occurrence may start', () => {
  const end = (until: string, start = berlin) => toGraphRecurrence(`FREQ=DAILY;UNTIL=${until}`, start).range.endDate;
  assert.equal(end('20270131T235959Z'), '2027-01-31'); // already 1 February in Berlin, but before 10:00
  assert.equal(end('20270131T090000Z'), '2027-01-31');
  assert.equal(end('20270131T085959Z'), '2027-01-30');
  assert.equal(end('20270131'), '2027-01-31');
  const allDay = { wall: '2027-01-12', tz: 'Europe/Berlin', allDay: true };
  assert.equal(toRRule(toGraphRecurrence('FREQ=DAILY;UNTIL=20270131', allDay), allDay), 'FREQ=DAILY;UNTIL=20270131');
});

test('rules without a counterpart are refused instead of approximated', () => {
  for (const rule of ['FREQ=HOURLY', 'FREQ=MONTHLY;BYMONTHDAY=1,15', 'FREQ=MONTHLY;BYDAY=1MO,1TU', 'FREQ=MONTHLY;BYDAY=5MO', 'FREQ=MONTHLY;BYDAY=MO',
    'FREQ=WEEKLY;BYMONTH=3', 'FREQ=DAILY;INTERVAL=2;BYDAY=MO', 'FREQ=YEARLY;BYWEEKNO=3', '']) {
    assert.throws(() => toGraphRecurrence(rule, berlin), /does not support/, rule);
  }
});

test('time zone names map in both directions, including modern spellings', () => {
  assert.equal(toIana('W. Europe Standard Time'), 'Europe/Berlin');
  assert.equal(toIana('India Standard Time'), 'Asia/Kolkata');
  assert.equal(toIana('Europe/Vienna'), 'Europe/Vienna');
  assert.equal(toIana('tzone://Microsoft/Custom'), 'UTC');
  assert.equal(toWindows('Europe/Vienna'), 'W. Europe Standard Time');
  assert.equal(toWindows('Asia/Kolkata'), 'India Standard Time');
  assert.equal(toWindows('Europe/Kyiv'), 'FLE Standard Time');
  assert.equal(toWindows('Etc/UTC'), 'UTC');
  assert.equal(new Date(wallToEpoch('2026-07-01T10:00', 'Europe/Berlin')).toISOString(), '2026-07-01T08:00:00.000Z');
  assert.equal(epochToWall(Date.parse('2026-12-27T09:00:00Z'), 'Europe/Berlin'), '2026-12-27T10:00:00');
});

test('HTML to text keeps lines, links and entities, and drops scripts', () => {
  assert.equal(htmlToText('<head><style>p{}</style></head><p>Hello&nbsp;J&ouml;rg,</p><p>please <a href="https://a.de/?x=1&amp;y=2">here</a>\n to click<br>thanks</p><script>x()</script>'),
    'Hello Jörg,\n\nplease here <https://a.de/?x=1&y=2> to click\nthanks');
  assert.equal(htmlToText('<ul><li>one</li><li>two</li></ul><a href="mailto:x@y.de">x@y.de</a> 5 < 6 <img alt="a>b">'), '- one\n- two\nx@y.de 5 < 6');
  const text = 'Line 1\n\n  indented – naïve <x@y.de> & "quote"\n- item';
  assert.equal(htmlToText(textToHtml(text)), text);
});

test('HTML to text stays fast on hostile input', () => {
  const start = Date.now();
  for (const part of ['<a "', '<a ">"', '<div>x ', '<a x=\'">', '<!--', '<style>', '<a href="x">y ', '<br>', '&#']) htmlToText(part.repeat(100_000));
  assert.ok(Date.now() - start < 5000);
});
