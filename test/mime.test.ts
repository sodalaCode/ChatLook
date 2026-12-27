import test from 'node:test';
import assert from 'node:assert/strict';
import { attachmentFromMime, buildMime, parseMime } from '../server/mail/mime.ts';
import { takePictures } from '../server/mail/html.ts';
import type { OutgoingMail } from '../server/providers/types.ts';

const mail: OutgoingMail = {
  from: { name: 'Müller, Jörg', address: 'joerg@example.com' }, to: [{ name: 'Ä', address: 'a@example.com' }], cc: [],
  bcc: [{ name: '', address: 'secret@example.com' }], subject: 'Greetings from Köln', html: '<p>Hello</p>', text: 'Hello',
  messageId: '<1@example.com>', inReplyTo: '<0@example.com>', references: ['<x@example.com>', '<0@example.com>'],
  importance: 'high', requestReadReceipt: false,
  attachments: [{ filename: 'Résumé Ü.txt', contentType: 'text/plain', content: Buffer.from('Content') }],
};

test('MIME round trip keeps umlauts, threading, importance and attachments', async () => {
  const raw = await buildMime(mail);
  const p = await parseMime(raw);
  assert.equal(p.subject, mail.subject);
  assert.deepEqual(p.from, mail.from);
  assert.equal(p.inReplyTo, '<0@example.com>');
  assert.deepEqual(p.references, mail.references);
  assert.equal(p.importance, 'high');
  assert.equal(p.attachments[0]!.filename, 'Résumé Ü.txt');
  assert.equal((await attachmentFromMime(raw, 0)).toString(), 'Content');
});

test('Bcc never leaks unless explicitly kept', async () => {
  assert.doesNotMatch((await buildMime(mail)).toString(), /secret@/);
  assert.match((await buildMime(mail, { keepBcc: true })).toString(), /secret@/);
});

test('invitation text/calendar part is exposed', async () => {
  const ics = 'BEGIN:VCALENDAR\r\nMETHOD:REQUEST\r\nBEGIN:VEVENT\r\nUID:1\r\nEND:VEVENT\r\nEND:VCALENDAR';
  const p = await parseMime(await buildMime({ ...mail, attachments: [], ics: { method: 'REQUEST', content: ics } }));
  assert.match(p.ics ?? '', /METHOD:REQUEST/);
});

test('Pictures in the text travel as parts of the mail', async () => {
  const dot = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
  const img = `<img class="x" src="data:image/png;base64,${dot}" alt="Dot">`;
  const { html, pictures } = takePictures(`<p>One ${img} two ${img}</p><p>src="data:image/png;base64,AAAA"</p><img src="https://example.com/a.png">`);
  assert.equal(pictures.length, 1, 'the same picture goes along once');
  assert.equal(html, `<p>One <img class="x" src="cid:${pictures[0]!.cid}" alt="Dot"> two <img class="x" src="cid:${pictures[0]!.cid}" alt="Dot"></p><p>src="data:image/png;base64,AAAA"</p><img src="https://example.com/a.png">`);
  const raw = await buildMime({ ...mail, html, attachments: pictures });
  assert.match(raw.toString(), /multipart\/related/);
  assert.match(raw.toString(), /Content-Disposition: inline/i);
  const back = await parseMime(raw);
  assert.ok(back.html!.includes(`src="data:image/png;base64,${dot}"`), 'and is seen again where it was');
});
