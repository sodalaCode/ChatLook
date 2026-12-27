import assert from 'node:assert/strict';
import { request } from 'node:http';
import { test } from 'node:test';
import { parseAutoconfig } from '../server/discovery.ts';
import { stripQuoted } from '../server/mail/html.ts';
import { parseVcards, toVcard } from '../server/vcard.ts';
import { app } from './support/app.ts';

test('Access only with a token, the right host and the own origin', async () => {
  const a = await app({ demo: true });
  try {
    const plain = (path: string, headers: Record<string, string> = {}, method = 'GET') => new Promise<{ status: number; location?: string; cookie?: string }>((ok, fail) => {
      request({ port: a.port, host: '127.0.0.1', path, method, headers }, (r) => { r.resume(); ok({ status: r.statusCode!, location: r.headers.location, cookie: r.headers['set-cookie']?.[0] }); }).on('error', fail).end();
    });
    const cookie = `chatlook=${a.token}`;
    assert.equal((await plain('/api/bootstrap')).status, 401);
    assert.equal((await plain('/api/bootstrap', { cookie: 'chatlook=wrong' })).status, 401);
    assert.equal((await plain('/api/bootstrap', { cookie })).status, 200);
    assert.equal((await plain('/api/bootstrap', { cookie, host: `evil.example:${a.port}` })).status, 403);
    assert.equal((await plain('/api/sync', { cookie, origin: 'https://evil.example' }, 'POST')).status, 403);
    assert.equal((await plain('/api/sync', { cookie }, 'POST')).status, 403);
    const first = await plain(`//evil.example/?token=${a.token}`);
    assert.equal(first.status, 302);
    assert.ok(!first.location!.startsWith('//'));
    assert.match(first.cookie!, /HttpOnly; SameSite=Strict/);
    assert.equal((await plain('/api/oauth/callback?state=x&code=y')).status, 400);
  } finally { await a.stop(); }
});

test('Mail content: no scripts, images only on request, search, knowledge', async () => {
  const a = await app({ demo: true });
  try {
    const news = (await a.api('GET', '/messages?view=inbox')).find((m: any) => /Oak/.test(m.subject));
    const csp = async (q = '') => (await a.raw('GET', `/api/messages/${news.id}/body${q}`)).headers.get('content-security-policy')!;
    assert.match(await csp(), /default-src 'none'/);
    assert.ok(!/https:/.test(await csp()));
    assert.match(await csp('?images=1'), /img-src [^;]*https:/);
    const search = async (q: string): Promise<number[]> => (await a.api('GET', `/messages?q=${encodeURIComponent(q)}`)).map((m: any) => m.id);
    assert.equal((await search('from:vogt delivery')).length, 1);
    assert.equal((await search('von:vogt delivery')).length, 1);
    // Every operator has an English and a German name with the same meaning.
    for (const [english, german] of [
      ['from:vogt', 'von:vogt'], ['to:alex', 'an:alex'], ['subject:quote', 'betreff:quote'], ['text:bedside', 'text:bedside'], ['has:attachment', 'hat:anlage'],
      ['is:unread', 'ist:ungelesen'], ['is:read', 'ist:gelesen'], ['is:flagged', 'ist:markiert'], ['before:2999-01-01', 'vor:2999-01-01'], ['after:2000-01-01', 'nach:2000-01-01'],
    ] as const) {
      const hits = await search(english);
      assert.ok(hits.length, english);
      assert.deepEqual(await search(german), hits, german);
    }
    assert.equal((await search('before:2000-01-01')).length, 0);
    assert.equal((await search('after:2999-01-01')).length, 0);
    await a.api('POST', '/knowledge', { name: 'Warranty.md', contentBase64: Buffer.from('We give ten years of warranty on solid wood – “Müller” quality.').toString('base64') });
    assert.equal((await a.api('GET', `/knowledge/search?q=${encodeURIComponent('warranty period solid wood')}`))[0].title, 'Warranty.md');
    await assert.rejects(a.api('PUT', '/rules', [{ name: 'x' }]), /Invalid input/);
  } finally { await a.stop(); }
});

test('the language setting changes what the server says', async () => {
  const a = await app({ demo: true });
  try {
    assert.equal((await a.boot()).language, 'en');
    await a.api('PATCH', '/settings', { language: 'de' });
    assert.equal((await a.boot()).language, 'de');
    await assert.rejects(a.api('PUT', '/rules', [{ name: 'x' }]), /Ungültige Eingabe/);
  } finally {
    // The language is shared by everything in this process.
    await a.api('PATCH', '/settings', { language: 'system' });
    await a.stop();
  }
});

test('vCard round trip, also old Outlook exports', () => {
  const c = { id: 1, accountId: null, name: 'Jörg Weiß', email: 'j@w.de', phone: '+49 30 1', company: 'Weiß; Sons', jobTitle: 'Boss', address: 'Way 1, Köln', notes: 'a\nb', birthday: '' };
  const { id: _i, accountId: _a, ...plain } = c;
  assert.deepEqual(parseVcards(toVcard(c)), [plain]);
  const old = 'BEGIN:VCARD\r\nVERSION:2.1\r\nN;CHARSET=UTF-8;ENCODING=QUOTED-PRINTABLE:Wei=C3=9F;J=C3=B6rg\r\nEMAIL;PREF;INTERNET:j@w.de\r\nEND:VCARD\r\n';
  assert.equal(parseVcards(old)[0]!.name, 'Jörg Weiß');
});

test('Autoconfig: encrypted servers only', () => {
  const xml = (ssl: string) => `<clientConfig><emailProvider id="f"><incomingServer type="imap"><hostname>imap.f.de</hostname><port>993</port><socketType>${ssl}</socketType><username>%EMAILADDRESS%</username></incomingServer>
    <outgoingServer type="smtp"><hostname>smtp.f.de</hostname><port>587</port><socketType>STARTTLS</socketType></outgoingServer></emailProvider></clientConfig>`;
  const d = parseAutoconfig(xml('SSL'), 'a@f.de')!;
  assert.deepEqual([d.imapHost, d.imapPort, d.imapSecure, d.smtpHost, d.smtpPort, d.smtpSecure], ['imap.f.de', 993, true, 'smtp.f.de', 587, false]);
  assert.equal(parseAutoconfig(xml('plain'), 'a@f.de'), null);
});

test('Quoted history is recognized in several languages', () => {
  const quotes = [
    '-----Original message-----\nFrom: x', '-----Ursprüngliche Nachricht-----\nVon: x', '-----原始邮件-----\n发件人: x', '-----الرسالة الأصلية-----\nمن: x', 'On Mon, 1 Jan 2026 at 10:00, Ann <a@b.de> wrote:', 'Le lun. 1 janv. 2026 à 10:00, Ann <a@b.de> a écrit :',
    'From: Ann\nSent: today\nTo: Bob\nSubject: x', 'От: Ann\nОтправлено: сегодня\nКому: Bob\nТема: x', '发件人：Ann\n发送时间：今天\n收件人：Bob',
  ];
  for (const quote of quotes) assert.equal(stripQuoted(`Yes, gladly.\n\n${quote}\n\nold text`), 'Yes, gladly.', quote);
  for (const text of ['Prices\n---- 2026 ----------- x\nFrom: Berlin we go on.', 'Hello,\n\nFrom: here to there\nand on.', 'A\n----------\nB']) assert.equal(stripQuoted(text), text);
});
