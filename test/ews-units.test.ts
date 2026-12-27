import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { AuthError } from '../server/providers/types.ts';
import { discoverEwsUrl } from '../server/providers/ews/autodiscover.ts';
import { envelope } from '../server/providers/ews/client.ts';
import { htmlToText, textToHtml } from '../server/providers/ews/html.ts';
import { normalizeUrl } from '../server/providers/ews/http.ts';
import {
  authenticateMessage, channelBindingHash, md4, negotiateMessage, ntlmv2Response, ntowfv2, parseChallenge, signatureHash, splitUser,
} from '../server/providers/ews/ntlm.ts';
import { fromEwsRecurrence, toEwsRecurrence } from '../server/providers/ews/recurrence.ts';
import { ianaZone, utcToWall, wallToUtc, windowsZone } from '../server/providers/ews/timezones.ts';
import { el, parseXml, textAt } from '../server/providers/ews/xml.ts';

const hex = (b: Buffer) => b.toString('hex');
const utf16 = (s: string) => Buffer.from(s, 'utf16le');

test('MD4 matches RFC 1320', () => {
  const vectors: [string, string][] = [
    ['', '31d6cfe0d16ae931b73c59d7e0c089c0'],
    ['a', 'bde52cb31de33e46245e05fbdbd6fb24'],
    ['message digest', 'd9130a8164549fe818874806e1c7014b'],
    ['ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789', '043f8582f241db351ce627e153e7f0e4'],
    ['12345678901234567890123456789012345678901234567890123456789012345678901234567890', 'e33b4ddc9c38f2199c3e7b164fcc0536'],
  ];
  for (const [input, digest] of vectors) assert.equal(hex(md4(Buffer.from(input))), digest);
});

test('NTLMv2 matches the test vectors of MS-NLMP 4.2.4', () => {
  const key = ntowfv2('User', 'Password', 'Domain');
  assert.equal(hex(key), '0c868a403bfd7a93a3001ef22ef02e3f');
  const targetInfo = Buffer.concat([Buffer.from([2, 0, 12, 0]), utf16('Domain'), Buffer.from([1, 0, 12, 0]), utf16('Server'), Buffer.alloc(4)]);
  const r = ntlmv2Response(key, Buffer.from('0123456789abcdef', 'hex'), Buffer.alloc(8, 0xaa), Buffer.alloc(8), targetInfo);
  assert.equal(hex(r.lm), '86c35097ac9cec102554764a57cccc19aaaaaaaaaaaaaaaa');
  assert.equal(hex(r.proof), '68cd0ab851e51c96aabc927bebef6a1c');
  assert.equal(hex(r.sessionBaseKey), '8de40ccadbc14a82f15cb0ad0de95ca3');
});

test('NTLM messages: forms of user names and broken challenges', () => {
  assert.deepEqual(splitUser('COMPANY\\anna'), { user: 'anna', domain: 'COMPANY' });
  assert.deepEqual(splitUser('anna@company.example'), { user: 'anna@company.example', domain: '' });
  assert.equal(parseChallenge(Buffer.from('nonsense')), null);
  const raw = Buffer.alloc(48);
  raw.write('NTLMSSP\0', 'latin1');
  raw.writeUInt32LE(2, 8);
  raw.writeUInt16LE(500, 40); // target info beyond the end
  raw.writeUInt32LE(48, 44);
  assert.equal(parseChallenge(raw), null);
  raw.writeUInt16LE(0, 40);
  const message = authenticateMessage({
    username: 'COMPANY\\anna', password: 's3cret', host: 'mail.company.example', negotiate: negotiateMessage(), challenge: parseChallenge(raw)!, channelBinding: null,
  });
  assert.ok(message.includes(utf16('COMPANY')) && message.includes(utf16('anna')));
  assert.ok(!message.includes(utf16('s3cret')));
});

test('Channel binding: hash algorithm of the certificate and structure', () => {
  // SEQUENCE { tbs SEQUENCE {}, algorithm SEQUENCE { OID }, ... }
  const der = (oid: string) => {
    const id = Buffer.from(oid, 'hex');
    const inner = Buffer.concat([Buffer.from([0x30, 0, 0x30, id.length + 2, 6, id.length]), id]);
    return Buffer.concat([Buffer.from([0x30, inner.length]), inner]);
  };
  assert.equal(signatureHash(der('2a864886f70d01010b')), 'sha256');
  assert.equal(signatureHash(der('2a864886f70d010105')), 'sha256'); // SHA-1 is upgraded, RFC 5929
  assert.equal(signatureHash(der('2a8648ce3d040303')), 'sha384');
  assert.equal(signatureHash(der('2a864886f70d01010d')), 'sha512');
  const cert = der('2a864886f70d01010b');
  const data = Buffer.concat([Buffer.from('tls-server-end-point:'), createHash('sha256').update(cert).digest()]);
  const struct = Buffer.concat([Buffer.alloc(16), Buffer.from([data.length, 0, 0, 0]), data]);
  assert.equal(hex(channelBindingHash(cert)), createHash('md5').update(struct).digest('hex'));
});

test('XML: escaping and forbidden characters', () => {
  assert.equal(el('t:A', { x: 'a"<\n', y: null }, 'b&\u0001<\r\n\ud83d\ude00\ud83d').xml, '<t:A x="a&quot;&lt;&#xA;">b&amp;&lt;&#xD;\n\ud83d\ude00</t:A>');
  const evil = '</t:Subject><t:Evil/>]]>&amp;';
  assert.equal(textAt(parseXml(envelope(el('m:X', null, evil))), 'Body', 'X'), evil);
});

test('XML: Parser', () => {
  const doc = parseXml('\ufeff<?xml version="1.0"?>\n<s:a x:y="1>2" z=\'&quot;\'><b/>t&amp;&#x1F;&#65;&unknown;<![CDATA[<x>]]><!-- c --></s:a>');
  assert.deepEqual(doc, { name: 'a', attrs: { y: '1>2', z: '"' }, children: [{ name: 'b', attrs: {}, children: [], text: '' }], text: 't&A&unknown;<x>' });
  const bad = ['<!DOCTYPE a [<!ENTITY x "y">]><a>&x;</a>', '<a><b></a></b>', '<a/>x', '<a>', '<a/><b/>', '', '<a b=c/>', '<a'];
  for (const text of [...bad, '<a>'.repeat(300) + '</a>'.repeat(300)]) assert.throws(() => parseXml(text), /invalid XML/);
});

test('EWS address: HTTPS only, short forms are completed', () => {
  assert.equal(normalizeUrl('mail.company.example').href, 'https://mail.company.example/EWS/Exchange.asmx');
  assert.equal(normalizeUrl('https://mail.company.example/ews/exchange.asmx').href, 'https://mail.company.example/ews/exchange.asmx');
  assert.equal(normalizeUrl('http://127.0.0.1:8080/x').port, '8080');
  for (const url of ['http://mail.company.example/EWS/Exchange.asmx', 'http://127.0.0.1.company.example/', 'ftp://mail.company.example', 'http://localhost.company.example']) {
    assert.throws(() => normalizeUrl(url), /https/);
  }
});

test('Time zones: names and clock changes', () => {
  assert.equal(windowsZone('Europe/Berlin'), 'W. Europe Standard Time');
  assert.equal(windowsZone('Europe/Kyiv'), windowsZone('Europe/Kiev'));
  assert.equal(windowsZone('US/Pacific'), 'Pacific Standard Time');
  assert.equal(windowsZone('UTC'), 'UTC');
  assert.equal(ianaZone('India Standard Time'), 'Asia/Kolkata');
  assert.equal(ianaZone('Customized Time Zone'), null);
  assert.throws(() => windowsZone('Mars/Olympus'), /time zone/);
  const utc = (wall: string) => new Date(wallToUtc(wall, 'Europe/Berlin')).toISOString();
  assert.equal(utc('2026-07-01T10:00'), '2026-07-01T08:00:00.000Z');
  assert.equal(utc('2026-12-27'), '2026-12-26T23:00:00.000Z');
  assert.equal(utc('2026-03-29T02:30'), '2026-03-29T01:30:00.000Z'); // does not exist, moves to 03:30
  assert.equal(utc('2026-10-25T02:30'), '2026-10-25T00:30:00.000Z'); // happens twice, the first one
  assert.equal(utcToWall(Date.parse('2026-07-01T08:00:00Z'), 'Europe/Berlin'), '2026-07-01T10:00');
});

test('Recurrences: RRULE -> EWS -> RRULE', () => {
  const tz = 'Europe/Berlin', start = '2026-12-29T10:00'; // a Tuesday
  const cases: [string, string, string?][] = [
    ['FREQ=DAILY', '<t:DailyRecurrence><t:Interval>1</t:Interval></t:DailyRecurrence>'],
    ['FREQ=DAILY;INTERVAL=3;COUNT=5', '<t:NumberedRecurrence><t:StartDate>2026-12-29</t:StartDate><t:NumberOfOccurrences>5</t:NumberOfOccurrences></t:NumberedRecurrence>'],
    ['FREQ=DAILY;BYDAY=MO,TU,WE,TH,FR', '<t:DaysOfWeek>Monday Tuesday Wednesday Thursday Friday</t:DaysOfWeek>', 'FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR'],
    ['FREQ=WEEKLY', '<t:DaysOfWeek>Tuesday</t:DaysOfWeek><t:FirstDayOfWeek>Monday</t:FirstDayOfWeek>', 'FREQ=WEEKLY;BYDAY=TU'],
    ['FREQ=WEEKLY;INTERVAL=2;BYDAY=TU,TH', '<t:Interval>2</t:Interval><t:DaysOfWeek>Tuesday Thursday</t:DaysOfWeek>'],
    ['FREQ=WEEKLY;INTERVAL=2;BYDAY=TU;WKST=SU', '<t:FirstDayOfWeek>Sunday</t:FirstDayOfWeek>'],
    ['FREQ=MONTHLY;BYMONTHDAY=29', '<t:AbsoluteMonthlyRecurrence><t:Interval>1</t:Interval><t:DayOfMonth>29</t:DayOfMonth></t:AbsoluteMonthlyRecurrence>'],
    ['FREQ=MONTHLY', '<t:DayOfMonth>29</t:DayOfMonth>', 'FREQ=MONTHLY;BYMONTHDAY=29'],
    ['FREQ=MONTHLY;BYDAY=-1TU', '<t:RelativeMonthlyRecurrence><t:Interval>1</t:Interval><t:DaysOfWeek>Tuesday</t:DaysOfWeek><t:DayOfWeekIndex>Last</t:DayOfWeekIndex></t:RelativeMonthlyRecurrence>'],
    ['FREQ=MONTHLY;BYDAY=TU;BYSETPOS=2', '<t:DayOfWeekIndex>Second</t:DayOfWeekIndex>', 'FREQ=MONTHLY;BYDAY=2TU'],
    ['FREQ=MONTHLY;BYDAY=MO,TU,WE,TH,FR;BYSETPOS=-1', '<t:DaysOfWeek>Weekday</t:DaysOfWeek><t:DayOfWeekIndex>Last</t:DayOfWeekIndex>'],
    ['FREQ=MONTHLY;BYMONTHDAY=-1', '<t:DaysOfWeek>Day</t:DaysOfWeek><t:DayOfWeekIndex>Last</t:DayOfWeekIndex>', 'FREQ=MONTHLY;BYDAY=MO,TU,WE,TH,FR,SA,SU;BYSETPOS=-1'],
    ['FREQ=YEARLY;BYMONTH=12;BYMONTHDAY=29', '<t:AbsoluteYearlyRecurrence><t:DayOfMonth>29</t:DayOfMonth><t:Month>December</t:Month></t:AbsoluteYearlyRecurrence>'],
    ['FREQ=YEARLY;BYMONTH=3;BYDAY=-1SU', '<t:RelativeYearlyRecurrence><t:DaysOfWeek>Sunday</t:DaysOfWeek><t:DayOfWeekIndex>Last</t:DayOfWeekIndex><t:Month>March</t:Month></t:RelativeYearlyRecurrence>'],
    ['FREQ=YEARLY;INTERVAL=2;BYMONTH=12;BYMONTHDAY=29', '<t:AbsoluteMonthlyRecurrence><t:Interval>24</t:Interval>'],
    ['FREQ=DAILY;UNTIL=20270105T090000Z', '<t:EndDateRecurrence><t:StartDate>2026-12-29</t:StartDate><t:EndDate>2027-01-05</t:EndDate></t:EndDateRecurrence>'],
  ];
  for (const [rule, fragment, back] of cases) {
    const xml = toEwsRecurrence(rule, start, tz).xml;
    assert.ok(xml.includes(fragment), `${rule}: ${xml}`);
    assert.equal(fromEwsRecurrence(parseXml(xml), start, tz, false), back ?? rule);
  }
  // Late in the evening UTC and local date differ.
  assert.ok(toEwsRecurrence('FREQ=DAILY;UNTIL=20270104T233000Z', '2026-12-29T00:30', tz).xml.includes('<t:EndDate>2027-01-05<'));
  assert.equal(fromEwsRecurrence(parseXml(toEwsRecurrence('FREQ=DAILY;UNTIL=20270105', '2026-12-29', tz).xml), '2026-12-29T00:00', tz, true), 'FREQ=DAILY;UNTIL=20270105');
  for (const rule of ['FREQ=HOURLY', 'FREQ=MONTHLY;BYDAY=5MO', 'FREQ=MONTHLY;BYDAY=MO,WE;BYSETPOS=1', 'FREQ=WEEKLY;BYHOUR=9', 'FREQ=MONTHLY;BYMONTHDAY=1,15', 'FREQ=DAILY;INTERVAL=0']) {
    assert.throws(() => toEwsRecurrence(rule, start, tz), /does not support/, rule);
  }
});

test('HTML <-> Text', () => {
  const text = 'I am <away> & back\non Monday – Zoë';
  assert.equal(htmlToText(textToHtml(text)), text);
  assert.equal(htmlToText('<html><head><style>p{}</style></head><body><p>Hello&nbsp;world,</p>\r\n<p>Gr&uuml;&#223;e</p></body></html>'), 'Hello world,\nGrüße');
});

test('Autodiscover: order, redirects, HTTPS only', async () => {
  const asked: string[] = [];
  const run = (answers: Record<string, unknown>) => {
    asked.length = 0;
    return discoverEwsUrl('anna@company.example', 'anna', 'pw', async (url, email) => {
      asked.push(`${url} ${email}`);
      const a = answers[url] ?? null;
      if (a instanceof Error) throw a;
      return a as never;
    });
  };
  const root = 'https://company.example/autodiscover/autodiscover.xml', sub = 'https://autodiscover.company.example/autodiscover/autodiscover.xml';
  // The web server of the main domain is often run by a third party and is therefore asked last.
  assert.equal(await run({ [root]: { url: 'https://mail.company.example/EWS/Exchange.asmx' } }), 'https://mail.company.example/EWS/Exchange.asmx');
  assert.deepEqual(asked, [`${sub} anna@company.example`, `${root} anna@company.example`]);
  assert.equal(await run({ [sub]: { redirectUrl: 'http://evil.example/autodiscover.xml' } }), null);
  assert.ok(asked.every((a) => a.startsWith('https://')));
  assert.equal(await run({ [root]: { redirectUrl: root } }), null); // loop
  assert.equal(await run({
    [root]: { redirectEmail: 'anna@new.example' }, 'https://new.example/autodiscover/autodiscover.xml': { url: 'https://ex.new.example/ews' },
  }), 'https://ex.new.example/ews');
  assert.equal(asked.at(-1), 'https://new.example/autodiscover/autodiscover.xml anna@new.example');
  await assert.rejects(run({ [root]: new Error('ENOTFOUND'), [sub]: new AuthError('wrong') }), AuthError);
});
