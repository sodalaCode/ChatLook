import assert from 'node:assert/strict';
import { request } from 'node:http';
import { test } from 'node:test';
import { parseAutoconfig } from '../server/discovery.ts';
import { parseVcards, toVcard } from '../server/vcard.ts';
import { app } from './support/app.ts';

test('Zugriff nur mit Token, richtigem Host und eigener Herkunft', async () => {
  const a = await app({ demo: true });
  try {
    const plain = (path: string, headers: Record<string, string> = {}, method = 'GET') => new Promise<{ status: number; location?: string; cookie?: string }>((ok, fail) => {
      request({ port: a.port, host: '127.0.0.1', path, method, headers }, (r) => { r.resume(); ok({ status: r.statusCode!, location: r.headers.location, cookie: r.headers['set-cookie']?.[0] }); }).on('error', fail).end();
    });
    const cookie = `chatlook=${a.token}`;
    assert.equal((await plain('/api/bootstrap')).status, 401);
    assert.equal((await plain('/api/bootstrap', { cookie: 'chatlook=falsch' })).status, 401);
    assert.equal((await plain('/api/bootstrap', { cookie })).status, 200);
    assert.equal((await plain('/api/bootstrap', { cookie, host: `boese.example:${a.port}` })).status, 403);
    assert.equal((await plain('/api/sync', { cookie, origin: 'https://boese.example' }, 'POST')).status, 403);
    assert.equal((await plain('/api/sync', { cookie }, 'POST')).status, 403);
    const first = await plain(`//boese.example/?token=${a.token}`);
    assert.equal(first.status, 302);
    assert.ok(!first.location!.startsWith('//'));
    assert.match(first.cookie!, /HttpOnly; SameSite=Strict/);
    assert.equal((await plain('/api/oauth/callback?state=x&code=y')).status, 400);
  } finally { await a.stop(); }
});

test('Mailinhalt: keine Skripte, Bilder nur auf Wunsch, Suche, Wissen', async () => {
  const a = await app({ demo: true });
  try {
    const news = (await a.api('GET', '/messages?view=inbox')).find((m: any) => /Eiche/.test(m.subject));
    const csp = async (q = '') => (await a.raw('GET', `/api/messages/${news.id}/body${q}`)).headers.get('content-security-policy')!;
    assert.match(await csp(), /default-src 'none'/);
    assert.ok(!/https:/.test(await csp()));
    assert.match(await csp('?images=1'), /img-src [^;]*https:/);
    const hits = (await a.api('GET', `/messages?q=${encodeURIComponent('von:vogt lieferzeit')}`));
    assert.equal(hits.length, 1);
    await a.api('POST', '/knowledge', { name: 'Garantie.md', contentBase64: Buffer.from('Auf Massivholz gewähren wir zehn Jahre Garantie.').toString('base64') });
    assert.equal((await a.api('GET', `/knowledge/search?q=${encodeURIComponent('Garantiezeit Massivholz')}`))[0].title, 'Garantie.md');
    await assert.rejects(a.api('PUT', '/rules', [{ name: 'x' }]), /Ungültige Eingabe/);
  } finally { await a.stop(); }
});

test('vCard hin und zurück, auch alte Outlook-Exporte', () => {
  const c = { id: 1, accountId: null, name: 'Jörg Weiß', email: 'j@w.de', phone: '+49 30 1', company: 'Weiß; Söhne', jobTitle: 'Chef', address: 'Weg 1, Köln', notes: 'a\nb' };
  const { id: _i, accountId: _a, ...plain } = c;
  assert.deepEqual(parseVcards(toVcard(c)), [plain]);
  const old = 'BEGIN:VCARD\r\nVERSION:2.1\r\nN;CHARSET=UTF-8;ENCODING=QUOTED-PRINTABLE:Wei=C3=9F;J=C3=B6rg\r\nEMAIL;PREF;INTERNET:j@w.de\r\nEND:VCARD\r\n';
  assert.equal(parseVcards(old)[0]!.name, 'Jörg Weiß');
});

test('Autoconfig: nur verschlüsselte Server', () => {
  const xml = (ssl: string) => `<clientConfig><emailProvider id="f"><incomingServer type="imap"><hostname>imap.f.de</hostname><port>993</port><socketType>${ssl}</socketType><username>%EMAILADDRESS%</username></incomingServer>
    <outgoingServer type="smtp"><hostname>smtp.f.de</hostname><port>587</port><socketType>STARTTLS</socketType></outgoingServer></emailProvider></clientConfig>`;
  const d = parseAutoconfig(xml('SSL'), 'a@f.de')!;
  assert.deepEqual([d.imapHost, d.imapPort, d.imapSecure, d.smtpHost, d.smtpPort, d.smtpSecure], ['imap.f.de', 993, true, 'smtp.f.de', 587, false]);
  assert.equal(parseAutoconfig(xml('plain'), 'a@f.de'), null);
});
