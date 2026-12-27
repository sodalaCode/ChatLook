import test from 'node:test';
import assert from 'node:assert/strict';
import { attachmentFromMime, buildMime, parseMime } from '../server/mail/mime.ts';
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
