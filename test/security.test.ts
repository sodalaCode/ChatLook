import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { strToU8, zipSync } from 'fflate';
import { ClaudeEngine } from '../server/ai/claude.ts';
import { extractText } from '../server/ai/knowledge.ts';
import { buildIcs, parseIcs } from '../server/calendar/ics.ts';
import { usableRule } from '../server/calendar/recur.ts';
import { CalendarService } from '../server/calendar/service.ts';
import { EventBus } from '../server/events.ts';
import { Db } from '../server/db.ts';
import { belongs, fromSrv } from '../server/discovery.ts';
import { Certificates } from '../server/mail/certificates.ts';
import { hasRemoteImages, htmlToText } from '../server/mail/html.ts';
import { buildMime } from '../server/mail/mime.ts';
import { protectMail, readPkcs12 } from '../server/mail/smime.ts';
import { warnings } from '../server/mail/warnings.ts';
import { htmlToText as ewsText } from '../server/providers/ews/html.ts';
import { certificate } from './support/certs.ts';

// Everything here can arrive with a mail from a stranger, or concerns other users of the same computer.
const quick = <T>(what: string, run: () => T, ms = 3_000): T => {
  const start = performance.now(), r = run();
  assert.ok(performance.now() - start < ms, `${what} took ${Math.round(performance.now() - start)} ms`);
  return r;
};
const zone = (rule: string) => ['BEGIN:VTIMEZONE', 'TZID:Nowhere', 'BEGIN:STANDARD', 'DTSTART:19700101T000000', 'TZOFFSETFROM:+0200', 'TZOFFSETTO:+0100', rule, 'END:STANDARD', 'END:VTIMEZONE'].filter(Boolean);
const file = (event: string[], before: string[] = []) => ['BEGIN:VCALENDAR', 'VERSION:2.0', 'METHOD:REQUEST', ...before, 'BEGIN:VEVENT', 'UID:x1', 'SUMMARY:Meeting', ...event, 'END:VEVENT', 'END:VCALENDAR', ''].join('\r\n');
const service = () => {
  const db = new Db(':memory:');
  return { db, calendar: new CalendarService(db, null as never, null as never, new EventBus()) };
};
const IMPOSSIBLE = ['FREQ=DAILY;BYMONTH=2;BYMONTHDAY=30', 'FREQ=SECONDLY;BYMONTH=2;BYMONTHDAY=30', 'FREQ=DAILY;INTERVAL=7;BYDAY=MO', 'FREQ=DAILY;INTERVAL=99999999999', 'FREQ=MONTHLY;INTERVAL=4800;BYDAY=5MO', 'FREQ=YEARLY;BYMONTH=2;BYMONTHDAY=30'];

test('Invitation: definitions of time zones without end do not stop the program', () => {
  for (const rule of ['RRULE:FREQ=SECONDLY', 'RRULE:FREQ=DAILY;BYMONTH=2;BYMONTHDAY=30']) {
    assert.throws(() => quick(rule, () => parseIcs(file(['DTSTART;TZID=Nowhere:20270610T100000'], zone(rule)))));
  }
  const [e] = parseIcs(file(['DTSTART;TZID=Nowhere:20270610T100000', 'DURATION:PT1H'], zone('RRULE:FREQ=YEARLY;BYMONTH=10;BYDAY=-1SU'))).events;
  assert.deepEqual([e!.startUtc, e!.endUtc], [Date.UTC(2027, 5, 10, 9), Date.UTC(2027, 5, 10, 10)]);
});

test('Invitation: an endless duration is ignored', () => {
  for (const d of ['P99999999999999W', 'PT99999999999999999S', '-P99999999999999W']) assert.equal(quick(d, () => parseIcs(file(['DTSTART:20270610T100000Z', `DURATION:${d}`])).events.length), 0);
  assert.equal(parseIcs(file(['DTSTART:20270610T100000Z', 'DURATION:P2D'])).events[0]!.endUtc, Date.UTC(2027, 5, 12, 10));
});

test('Series: rules that never apply are refused, the usual ones are not', () => {
  for (const rule of [...IMPOSSIBLE.slice(0, 5), 'FREQ=SECONDLY', 'FREQ=MINUTELY;INTERVAL=5', 'FREQ=DAILY;BYHOUR=25']) assert.equal(quick(rule, () => usableRule(rule, '2027-01-01T10:00')), false, rule);
  for (const rule of ['FREQ=DAILY', 'FREQ=DAILY;INTERVAL=90', 'FREQ=WEEKLY;BYDAY=MO,WE,FR', 'FREQ=WEEKLY;INTERVAL=2;BYDAY=TU;UNTIL=20301231T225959Z', 'FREQ=MONTHLY;BYDAY=-1FR', 'FREQ=MONTHLY;BYDAY=MO,TU,WE,TH,FR;BYSETPOS=-1', 'FREQ=MONTHLY;BYMONTHDAY=31', 'FREQ=YEARLY;BYMONTH=2;BYMONTHDAY=29', 'FREQ=YEARLY']) {
    assert.equal(quick(rule, () => usableRule(rule, '2027-01-01T10:00')), true, rule);
    assert.equal(usableRule(rule, '2027-01-01'), true, rule);
  }
  for (const rule of ['FREQ=HOURLY', 'FREQ=SECONDLY;COUNT=5']) assert.equal(usableRule(rule, '2027-01-01T10:00'), true, rule);
});

test('Calendar: neither new nor stored impossible series stop it or hide other events', async () => {
  const { db, calendar } = service();
  calendar.importIcs(file(['DTSTART:20270610T100000Z', 'DTEND:20270610T110000Z', 'RRULE:FREQ=DAILY;BYMONTH=2;BYMONTHDAY=30']));
  assert.equal(db.get('SELECT rrule FROM events')!.rrule, null);
  // As an earlier version may have stored them.
  for (const rule of [...IMPOSSIBLE, 'FREQ=DAILY;BYHOUR=25', 'nonsense']) {
    db.run(`INSERT INTO events (uid, title, location, description, start_local, end_local, tz, all_day, start_utc, end_utc, rrule, show_as, is_organizer) VALUES (?, 'old', '', '', '2027-06-08T10:00', '2027-06-08T11:00', 'UTC', 0, ?, ?, ?, 'busy', 0)`, rule, Date.UTC(2027, 5, 8, 10), Date.UTC(2027, 5, 8, 11), rule);
  }
  const all = quick('list', () => calendar.list(Date.UTC(2027, 5, 1), Date.UTC(2027, 6, 1)), 10_000);
  assert.equal(all.filter((e) => e.title === 'Meeting').length, 1);
  assert.ok(all.some((e) => e.title === 'old'));
  const base = { accountId: null, title: 'x', location: '', description: '', start: '2027-06-08T10:00', end: '2027-06-08T11:00', tz: 'UTC', allDay: false, reminderMinutes: null, showAs: 'busy' as const, attendees: [] };
  await assert.rejects(calendar.create({ ...base, rrule: IMPOSSIBLE[0]! }, null), /recurrence/i);
  await calendar.create({ ...base, title: 'daily', rrule: 'FREQ=DAILY' }, null);
  assert.equal(calendar.list(Date.UTC(2027, 5, 1), Date.UTC(2027, 6, 1)).filter((e) => e.title === 'daily').length, 23);
});

test('Answer to an invitation: a line break in an identifier adds nothing to the file', () => {
  const [e] = parseIcs(file(['DTSTART:20270610T100000Z', 'DTEND:20270610T110000Z', 'ORGANIZER:mailto:a@b.example']).replace('UID:x1', 'UID:x1\\nATTENDEE:mailto:evil@c.example')).events;
  assert.match(e!.uid, /\n/);
  assert.doesNotMatch(buildIcs('REPLY', [e!]), /^ATTENDEE:mailto:evil/m);
});

test('HTML: crafted mail does not take quadratic time', () => {
  for (const part of ['<', '<!--', '<img ', '<img src', '<style>', '<head', '<br ', '<li ', '&nbsp;', '</p ', '<p', ' \n', '<a "']) {
    const html = part.repeat(200_000);
    for (const tail of ['', '<br>', '>']) for (const f of [htmlToText, ewsText, hasRemoteImages]) quick(`${f.name} ${part}${tail}`, () => f(html + tail), 2_000);
  }
});

test('HTML: text and images are still recognised', () => {
  assert.equal(htmlToText('<head><title>x</title></head><style>p{}</style><p>One &amp; two</p><ul><li>a</li><li class="x">b</li></ul>5 < 6'), 'One & two\n\n- a\n- b\n5 < 6');
  // The editor writes a direction into its line breaks.
  assert.equal(htmlToText('<p dir="auto">Alex<br dir="auto">Lindner<br/>Sales<br class="x" />Berlin<broken>!</p>'), 'Alex\nLindner\nSales\nBerlin!');
  assert.equal(ewsText('<!-- a --><style>x</style><div>One<br class="x">two</div>&nbsp;<b>three</b> 5 < 6'), 'One\ntwo\nthree 5 < 6');
  for (const html of ['<img alt="a>b" src="https://x.example/a.png">', '<IMG SRC=http://x.example/a>', '<td background="https://x.example/a">', '<p style="background:url( \'https://x.example\')">']) assert.equal(hasRemoteImages(html), true, html);
  for (const html of ['<img src="cid:a">', '<a href="https://x.example">x</a><img src="data:image/png;base64,AA">', 'text']) assert.equal(hasRemoteImages(html), false, html);
});

const office = (files: Record<string, string>) => Buffer.from(zipSync(Object.fromEntries(Object.entries(files).map(([name, xml]) => [name, strToU8(xml)]))));
test('Office files: a tiny crafted one does not block the program', async () => {
  for (const part of ['<row ', '<row>', '<row><c>', '<row><c><v>']) {
    const start = performance.now();
    await extractText('a.xlsx', office({ 'xl/worksheets/sheet1.xml': part.repeat(200_000) + '</c></row>', 'xl/sharedStrings.xml': '<si>'.repeat(200_000) }));
    await extractText('a.xlsx', office({ 'xl/sharedStrings.xml': `<si>${'<rPh'.repeat(200_000)}</si>` }));
    assert.ok(performance.now() - start < 3_000, part);
  }
  const long = office({ 'xl/sharedStrings.xml': `<si><t>${'x'.repeat(1_000_000)}</t></si>`, 'xl/worksheets/sheet1.xml': `<row>${'<c t="s"><v>0</v></c>'.repeat(1_000)}</row>` });
  assert.ok((await extractText('a.xlsx', long)).length < 21_000_000);
});

test('Office files: a table is still read cell by cell', async () => {
  const file = office({
    'xl/sharedStrings.xml': '<sst><si><t>Name</t></si><si/><si><r><t>Pri</t></r><r><t>ce</t></r><rPh sb="0"><t>no</t></rPh></si></sst>',
    'xl/worksheets/sheet1.xml': '<worksheet><cols><col min="1"/></cols><sheetData><row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" s="1"/><c r="C1" t="s"><v>2</v></c></row><row r="2"/><row r="3"><c r="A3" t="inlineStr"><is><t>Pen</t></is></c><c r="C3"><v>1.5</v></c></row></sheetData></worksheet>',
  });
  assert.equal(await extractText('a.xlsx', file), 'Name |  | Price\n\nPen | 1.5');
});

test('Database: only readable for its owner, also in an open folder', { skip: process.platform === 'win32' }, () => {
  const dir = mkdtempSync(join(tmpdir(), 'cl-db-')), path = join(dir, 'chatlook.db');
  chmodSync(dir, 0o755);
  writeFileSync(path, ''); chmodSync(path, 0o644);
  const db = new Db(path);
  db.run(`INSERT INTO settings (key, value) VALUES ('a', '1')`);
  const files = readdirSync(dir);
  assert.ok(files.includes('chatlook.db-wal'));
  for (const f of files) assert.equal(statSync(join(dir, f)).mode & 0o077, 0, f);
  db.raw.close();
});

test('Claude: keys of online sources do not appear on the command line', { skip: process.platform === 'win32' }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cl-mcp-')), log = join(dir, 'log'), before = process.env.CHATLOOK_CLAUDE_PATH;
  writeFileSync(join(dir, 'mcp-old.json'), '{}');
  writeFileSync(join(dir, 'claude-cli'), `#!/usr/bin/env node
const fs = require('fs'), args = process.argv.slice(2), file = args[args.indexOf('--mcp-config') + 1];
fs.writeFileSync(${JSON.stringify(log)}, JSON.stringify({ args, mode: fs.statSync(file).mode & 0o777, config: JSON.parse(fs.readFileSync(file, 'utf8')) }));
console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, structured_output: { ok: true } }));
`);
  chmodSync(join(dir, 'claude-cli'), 0o755);
  process.env.CHATLOOK_CLAUDE_PATH = join(dir, 'claude-cli');
  try {
    const settings = { get: () => ({ claudeModel: 'opus', claudeTriageModel: 'haiku', claudeTools: [], mcpServers: [{ id: 'm1', label: 'Shop', url: 'https://mcp.example/', enabled: true, allowedTools: ['search'] }] }), secret: () => 'top-secret' };
    const engine = new ClaudeEngine(settings as never, dir);
    assert.equal(existsSync(join(dir, 'mcp-old.json')), false);
    await engine.run({ purpose: 'draft', system: 's', user: 'u', schema: {}, validate: { safeParse: (x: unknown) => ({ success: true, data: x }), parse: (x: unknown) => x } as never });
    const run = JSON.parse(readFileSync(log, 'utf8'));
    assert.ok(!run.args.join(' ').includes('top-secret'));
    assert.equal(run.mode, 0o600);
    assert.equal(run.config.mcpServers.cl_m1.headers.Authorization, 'Bearer top-secret');
    assert.deepEqual(readdirSync(dir).filter((f) => f.startsWith('mcp-')), []);
  } finally { if (before === undefined) delete process.env.CHATLOOK_CLAUDE_PATH; else process.env.CHATLOOK_CLAUDE_PATH = before; }
});

test('Setting up an account: servers outside the domain have to be confirmed', () => {
  const srv = (i: string, s: string) => { const r = fromSrv('firm.example', { name: i, port: 993 }, { name: s, port: 465 }); return [!!r.guessed, !!r.hint]; };
  assert.deepEqual(srv('imap.firm.example', 'Smtp.Firm.Example.'), [false, false]);
  for (const other of ['mail.evil.example', 'evilfirm.example', 'firm.example.evil.example']) { assert.deepEqual(srv(other, 'smtp.firm.example'), [true, true]); assert.deepEqual(srv('imap.firm.example', other), [true, true]); }
});

test('looking for tricks in a mail does not take long either', () => {
  const store = { knows: () => true } as never, db = { all: () => [], get: () => undefined } as never;
  const look = (html: string, from_name = 'A') => warnings({ id: 1, from_addr: 'a@b.example', from_name, headers: '{}', reply_to_json: '[]', html }, null, store, db);
  for (const part of ['<a href=https:x', '<a href=', '<a ', '<a>', '<a href="https://x.example">', '</a>']) quick(part, () => look(part.repeat(40_000)));
  quick('name', () => look('', 'a'.repeat(200_000)));
  const link = (html: string) => look(html).filter((w) => /bank\.example.*evil\.example/.test(w)).length;
  for (const html of ['<a href="https://evil.example/x">www.bank.example</a>', '<A title="a > b" HREF=https://evil.example><b>https://bank.example/login</b></A>', '<a href="https://evil.example/?a=1&amp;b=2"><span>bank.</span>example </a>']) assert.equal(link(html), 1, html);
  for (const html of ['<a href="https://shop.bank.example/x">bank.example</a>', '<a href="https://evil.example">Read more</a>', '<a href="mailto:a@evil.example">bank.example</a>']) assert.deepEqual(look(html), [], html);
});

test('the mail password goes unasked only to a calendar server of the same provider', () => {
  const ok = (url: string, host = 'imap.provider.example', email = 'otto@company.example') => belongs(url, email, host);
  for (const u of ['https://dav.provider.example/', 'https://cloud.company.example/dav', 'https://company.example:8443/']) assert.ok(ok(u), u);
  assert.ok(ok('https://caldav.icloud.com/', 'imap.mail.me.com'));
  for (const u of ['https://evil.example/', 'https://company.example.evil.example/', 'https://notcompany.example/', 'https://caldav.icloud.com/', 'nonsense']) assert.ok(!ok(u), u);
});

test('S/MIME: trust only covers the address the user was asked about', async () => {
  const eve = certificate('eve@evil.example', undefined, { also: ['boss@company.example'] }), me = readPkcs12(eve.p12('x'), 'x'), db = new Db(':memory:');
  const from = ['eve@evil.example', 'boss@company.example'], raw = await Promise.all(from.map(async (address) => protectMail(await buildMime({
    from: { name: '', address }, to: [{ name: '', address: 'me@company.example' }], cc: [], bcc: [], subject: 'x', html: '<p>x</p>', text: 'x', messageId: '<1@x>', inReplyTo: '', references: [], importance: 'normal', requestReadReceipt: false, attachments: [],
  }), { sign: me })));
  const certs = new Certificates(db, {} as never, { store: { row: (id: number) => ({ id, from_addr: from[id] }) }, source: async (m: { id: number }) => raw[m.id] } as never);
  const seen = async () => Promise.all([0, 1].map(async (i) => { const { signature } = (await certs.open(i)).info; return `${signature!.state} ${signature!.email}`; }));
  assert.deepEqual(await seen(), ['unknown eve@evil.example', 'unknown boss@company.example']);
  await certs.trust(0);
  assert.deepEqual(await seen(), ['valid eve@evil.example', 'unknown boss@company.example']);
  assert.deepEqual(certs.ready('me@company.example', from).missing, ['boss@company.example'], 'not for encrypting either');
  assert.deepEqual(certs.list().map((c) => c.emails), [['eve@evil.example']]);
  await certs.trust(1);
  assert.deepEqual([await seen(), certs.ready('me@company.example', from).missing], [['valid eve@evil.example', 'valid boss@company.example'], []]);
  // Added as a file, where the settings list all addresses.
  db.run('DELETE FROM certificates');
  certs.addOthers(Buffer.from(eve.pem));
  assert.deepEqual([await seen(), certs.list()[0]!.emails], [['valid eve@evil.example', 'valid boss@company.example'], from]);
});
