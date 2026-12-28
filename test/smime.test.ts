import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { X509Certificate } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { buildMime, parseMime } from '../server/mail/mime.ts';
import { certificateInfo, openMail, protectMail, readCertificates, readPkcs12, type Known } from '../server/mail/smime.ts';
import type { OutgoingMail } from '../server/providers/types.ts';
import { certificate } from './support/certs.ts';

const ca = certificate('Company CA', undefined, { ca: true }), anna = certificate('anna@company.test', ca), otto = certificate('otto@company.test', ca);
const x = (c: { pem: string }) => new X509Certificate(c.pem), roots = [x(ca)];
const me = readPkcs12(anna.p12('geheim'), 'geheim'), you = readPkcs12(otto.p12('pass', '3des'), 'pass');
const mail: OutgoingMail = {
  from: { name: 'Anna Müller', address: 'anna@company.test' }, to: [{ name: '', address: 'otto@company.test' }], cc: [], bcc: [], subject: 'Offer – confidential', html: '<p>Grüße,<br>Anna</p>', text: 'Grüße,\nAnna\n\n.\nFrom here',
  messageId: '<a@company.test>', inReplyTo: '', references: [], importance: 'normal', requestReadReceipt: false, attachments: [{ filename: 'Preise ä.csv', contentType: 'text/csv', content: Buffer.from('a;b\n1;2\n'.repeat(400)) }],
};
const dir = mkdtempSync(join(tmpdir(), 'chatlook-smime-'));
after(() => rmSync(dir, { recursive: true, force: true }));
const file = (name: string, content: string | Buffer) => { const p = join(dir, name); writeFileSync(p, content); return p; };

test('S/MIME: a signed mail stays readable for everyone and is checked', async () => {
  const signed = protectMail(await buildMime(mail), { sign: me });
  const plain = await parseMime(signed);
  assert.deepEqual([plain.subject, plain.text.trim().slice(0, 5), plain.attachments.map((a) => a.filename)], [mail.subject, 'Grüße', ['Preise ä.csv', 'smime.p7s']]);
  const r = openMail(signed, 'Anna@company.test', [], roots)!;
  assert.deepEqual([r.encrypted, r.signature!.state, r.signature!.emails, r.signature!.issuer], [false, 'valid', ['anna@company.test'], 'Test Trust']);
  assert.equal((await parseMime(r.content)).attachments.length, 1);

  assert.equal(openMail(Buffer.from(signed.toString('latin1').replace(/\r\n/g, '\n'), 'latin1'), 'anna@company.test', [], roots)!.signature!.state, 'valid', 'line ends do not matter');
  assert.equal(openMail(signed, 'boss@company.test', [], roots)!.signature!.state, 'other');
  assert.equal(openMail(signed, 'anna@company.test', [], [])!.signature!.state, 'unknown');
  assert.equal(openMail(signed, 'anna@company.test', [], [x(anna)])!.signature!.state, 'valid', 'trusted by itself');
  const forged = Buffer.from(signed.toString('latin1').replace('Offer', 'Offer').replace(/YTtiCjE7/, 'YTtiCjE8'), 'latin1');
  assert.equal(openMail(forged, 'anna@company.test', [], roots)!.signature!.state, 'changed');
  assert.equal(openMail(await buildMime(mail), 'anna@company.test', [], roots), null);
  // Something slipped in next to the signed part must not profit from the signature.
  const raw = signed.toString('latin1'), mark = /boundary="(chatlook-[^"]+)"/.exec(raw)![1]!;
  const more = raw.replace(`--${mark}--`, `--${mark}\r\nContent-Type: text/plain\r\n\r\nPay to another account.\r\n--${mark}--`);
  assert.notEqual(more, raw);
  assert.throws(() => openMail(Buffer.from(more, 'latin1'), 'anna@company.test', [], roots), /incomplete/);
});

test('S/MIME: only suitable certificates vouch for a sender', async () => {
  const mime = await buildMime(mail), state = (c: ReturnType<typeof certificate>) => openMail(protectMail(mime, { sign: readPkcs12(c.p12('x'), 'x') }), 'anna@company.test', [], roots)!.signature!.state;
  assert.equal(state(certificate('anna@company.test', ca, { use: 'serverAuth' })), 'unknown');
  assert.equal(state(certificate('anna@company.test', ca, { until: new Date(Date.now() - 1000) })), 'unknown');
  assert.equal(state(certificate('anna@company.test', otto)), 'unknown', 'a personal certificate cannot issue others');
  assert.equal(state(certificate('anna@company.test')), 'unknown');
});

test('S/MIME: trusting a person is not trusting an authority, and authorities keep to their limits', async () => {
  const mime = await buildMime(mail), sent = (by: ReturnType<typeof certificate>) => protectMail(mime, { sign: readPkcs12(certificate('anna@company.test', by).p12('x'), 'x') });
  const state = (raw: Buffer, own: X509Certificate[], people: Known[] = []) => openMail(raw, 'anna@company.test', [], own, people)!.signature!.state;
  // Tools like "openssl req -x509" make a personal certificate that may issue others.
  const eve = certificate('Eve', undefined, { ca: true, address: 'eve@company.test' });
  assert.equal(state(sent(eve), roots, [{ cert: x(eve), addresses: [] }]), 'unknown');
  const own = protectMail(mime, { sign: readPkcs12(eve.p12('x'), 'x') });
  assert.equal(openMail(own, 'eve@company.test', [], roots, [{ cert: x(eve), addresses: [] }])!.signature!.state, 'valid');

  const between = (more: object, by = ca) => certificate('Department', by, { ca: true, ...more });
  assert.equal(state(sent(between({})), roots), 'valid');
  assert.equal(state(sent(between({ use: 'serverAuth' })), roots), 'unknown', 'an authority for websites only');
  assert.equal(state(sent(between({ only: 'company.test' })), roots), 'valid');
  assert.equal(state(sent(between({ only: '.company.test' })), roots), 'unknown', 'only for hosts below');
  assert.equal(state(sent(between({ only: 'other.test' })), roots), 'unknown');
  const strict = certificate('Strict CA', undefined, { ca: true, most: 0 });
  assert.equal(state(sent(strict), [x(strict)]), 'valid');
  assert.equal(state(sent(between({}, strict)), [x(strict)]), 'unknown', 'no further authorities below');
});

test('S/MIME: signed and encrypted, readable for both sides only', async () => {
  const secret = protectMail(await buildMime(mail), { sign: me, encrypt: [me.cert, you.cert] });
  assert.doesNotMatch(secret.toString('latin1'), /Preise|text\/csv|multipart/);
  assert.match(secret.toString('latin1'), /^Subject: /m);
  for (const who of [me, you]) {
    const r = openMail(secret, 'anna@company.test', [who], roots)!;
    assert.deepEqual([r.encrypted, r.signature!.state], [true, 'valid']);
    const p = await parseMime(r.content);
    assert.deepEqual([p.html!.includes('Grüße'), p.attachments.map((a) => a.filename)], [true, ['Preise ä.csv']]);
  }
  const other = certificate('eve@company.test', ca);
  assert.throws(() => openMail(secret, 'anna@company.test', [readPkcs12(other.p12('x'), 'x')], roots), /not in ChatLook/);
});

test('S/MIME: certificate files', () => {
  assert.throws(() => readPkcs12(anna.p12('geheim'), 'falsch'), /password .* is wrong/);
  assert.throws(() => readPkcs12(Buffer.from('hello'), ''), /not a certificate file/);
  assert.equal(readCertificates(Buffer.from(anna.pem + ca.pem)).length, 2);
  assert.deepEqual(certificateInfo(readCertificates(x(anna).raw)[0]!).emails, ['anna@company.test']);
  assert.throws(() => readCertificates(Buffer.from('nothing')), /No certificate/);
});

const skip = spawnSync('openssl', ['version']).status === 0 ? false : 'openssl is not installed';
test('S/MIME: understands OpenSSL and is understood by it', { skip }, async () => {
  const run = (...args: string[]) => execFileSync('openssl', args, { stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 1e8 });
  const [caFile, cert, key, ottoCert, ottoKey] = [file('ca.pem', ca.pem), file('a.pem', anna.pem), file('a.key', anna.keyPem), file('o.pem', otto.pem), file('o.key', otto.keyPem)];
  const mime = await buildMime(mail), secret = file('secret.eml', protectMail(mime, { sign: me, encrypt: [you.cert] }));
  const inner = file('inner.eml', run('cms', '-decrypt', '-in', secret, '-recip', ottoCert, '-inkey', ottoKey));
  assert.match(run('cms', '-verify', '-in', inner, '-CAfile', caFile, '-purpose', 'smimesign').toString(), /Preise|csv/);

  const body = file('body.txt', Buffer.concat([Buffer.from('Content-Type: text/plain; charset=utf-8\r\n\r\n'), Buffer.from('Grüße\r\n')]));
  const head = ['-from', 'anna@company.test', '-to', 'otto@company.test', '-subject', 'x'];
  // On Windows, OpenSSL writes in text mode and turns the line ends of the signed text into \r\r\n. No mail server does that.
  const sent = (raw: Buffer) => Buffer.from(raw.toString('latin1').replaceAll('\r\r\n', '\r\n'), 'latin1');
  const reads = async (raw: Buffer, state: string) => { const r = openMail(sent(raw), 'anna@company.test', [you], roots)!; assert.equal(r.signature?.state ?? '', state); assert.equal((await parseMime(r.content)).text.trim(), 'Grüße'); };
  const signing = ['-sign', '-in', body, '-signer', cert, '-inkey', key, ...head];
  await reads(run('cms', ...signing), 'valid');
  await reads(run('cms', ...signing, '-nodetach', '-md', 'sha512'), 'valid');
  await reads(run('cms', ...signing, '-keyid', '-keyopt', 'rsa_padding_mode:pss'), 'valid');
  await reads(run('cms', ...signing, '-stream', '-indef'), 'valid');
  const signed = file('signed.eml', run('cms', ...signing));
  for (const o of [['-aes256'], ['-des3'], ['-aes-128-gcm'], ['-aes128', '-keyid'], ['-aes256', '-stream', '-indef']]) await reads(run('cms', '-encrypt', '-in', signed, ...head, ...o, ottoCert), 'valid');
  await reads(run('cms', '-encrypt', '-in', signed, '-aes256', '-recip', ottoCert, '-keyopt', 'rsa_padding_mode:oaep', '-keyopt', 'rsa_oaep_md:sha256', ...head), 'valid');
  run('req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes', '-keyout', join(dir, 'ec.key'), '-out', join(dir, 'ec.pem'), '-subj', '/CN=Anna', '-addext', 'subjectAltName=email:anna@company.test');
  const ec = readPkcs12(run('pkcs12', '-export', '-inkey', join(dir, 'ec.key'), '-in', join(dir, 'ec.pem'), '-passout', 'pass:x'), 'x');
  const mine = protectMail(mime, { sign: ec });
  assert.equal(openMail(mine, 'anna@company.test', [], [ec.cert])!.signature!.state, 'valid');
  run('cms', '-verify', '-in', file('ec.eml', mine), '-CAfile', join(dir, 'ec.pem'), '-purpose', 'any');
  assert.ok(readFileSync(secret).length);
});
