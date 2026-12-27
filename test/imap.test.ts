// Runs against a real IMAP/SMTP server: GREENMAIL_JAR=/path/greenmail-standalone.jar npm test
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { connect } from 'node:net';
import { after, before, test } from 'node:test';
import nodemailer from 'nodemailer';
import type { ComposePayload, MessageSummary } from '../shared/types.ts';
import { app, until } from './support/app.ts';

const jar = process.env.GREENMAIL_JAR;
const skip = jar ? false : 'GREENMAIL_JAR is not set';
let java: ChildProcess, anna: Awaited<ReturnType<typeof app>>, otto: Awaited<ReturnType<typeof app>>;
const IMAP = 3143, SMTP = 3025;
const send = (subject: string, more: object = {}) => nodemailer.createTransport({ host: '127.0.0.1', port: SMTP, secure: false, ignoreTLS: true })
  .sendMail({ from: 'Otto <otto@company.test>', to: 'anna@company.test', subject, text: 'How long does the delivery take?', ...more });
const account = (user: string, password = 's3cret') => ({
  kind: 'imap', email: `${user}@company.test`, name: user, signature: '', password, username: user, ewsUrl: '',
  imapHost: '127.0.0.1', imapPort: IMAP, imapSecure: false, smtpHost: '127.0.0.1', smtpPort: SMTP, smtpSecure: false,
});
const list = (a: typeof anna, role: string) => async (): Promise<MessageSummary[]> => {
  const f = (await a.boot()).folders.find((x) => x.role === role || x.name === role);
  return f ? a.api('GET', `/messages?folderId=${f.id}`) : [];
};
const find = (a: typeof anna, role: string, subject: RegExp) => until(`${subject} in ${role}`, async () => (await list(a, role)()).find((m) => subject.test(m.subject)));
const mail = (accountId: number, more: Partial<ComposePayload>): ComposePayload => ({ accountId, mode: 'new', to: [], cc: [], bcc: [], subject: '', html: '', relatedMessageId: null, includeQuote: false, forwardAttachmentIds: [], attachments: [], importance: 'normal', requestReadReceipt: false, ...more });

before(async () => {
  if (skip) return;
  java = spawn('java', ['-Dgreenmail.setup.test.imap', '-Dgreenmail.setup.test.smtp', '-Dgreenmail.users=anna:s3cret@company.test,otto:s3cret@company.test', '-jar', jar!], { stdio: 'ignore' });
  const up = (port: number) => until(`Port ${port}`, () => new Promise<boolean>((ok) => { const s = connect(port, '127.0.0.1', () => { s.destroy(); ok(true); }).on('error', () => ok(false)); }), 30_000);
  await up(IMAP); await up(SMTP);
  await send('Already there before');
  [anna, otto] = await Promise.all([app(), app()]);
  await Promise.all([anna, otto].map((a) => a.api('PATCH', '/settings', { undoSeconds: 0 })));
  await anna.api('POST', '/accounts', account('anna'));
  await otto.api('POST', '/accounts', account('otto'));
});
after(async () => { await Promise.all([anna?.stop(), otto?.stop()]); java?.kill(); });

test('IMAP: a wrong password is not saved', { skip }, async () => {
  await assert.rejects(anna.api('POST', '/accounts', account('anna', 'wrong')), /Sign-in refused/);
  assert.equal((await anna.boot()).accounts.length, 1);
});

test('IMAP: new mail arrives at once (IDLE), flags and moves reach the server', { skip }, async () => {
  await find(anna, 'inbox', /Already there before/);
  const t0 = Date.now();
  await send('Question about the delivery', { attachments: [{ filename: 'Größe.txt', content: 'zwölf' }] });
  const m = await find(anna, 'inbox', /Question about the delivery/);
  assert.ok(Date.now() - t0 < 10_000);
  assert.equal(m.seen, false);
  const full = await anna.api('GET', `/messages/${m.id}`);
  assert.equal(full.attachments[0].filename, 'Größe.txt');
  assert.equal(await (await anna.raw('GET', `/api/attachments/${full.attachments[0].id}`)).text(), 'zwölf');
  await anna.api('POST', '/messages/actions', { ids: [m.id], action: { type: 'read' } });
  await anna.api('POST', '/messages/actions', { ids: [m.id], action: { type: 'flag' } });
  await anna.api('POST', '/messages/actions', { ids: [m.id], action: { type: 'archive' } });
  // A second, fresh installation sees the same state.
  const second = await app();
  try {
    await second.api('POST', '/accounts', account('anna'));
    const same = await find(second, 'Archive', /Question about the delivery/);
    assert.deepEqual([same.seen, same.flagged], [true, true]);
    assert.equal((await list(second, 'inbox')()).some((x) => /Question about the delivery/.test(x.subject)), false);
    // … and changes there come back here.
    await second.api('POST', '/messages/actions', { ids: [same.id], action: { type: 'unflag' } });
    await until('sync', async () => { await anna.api('POST', '/sync'); return (await find(anna, 'Archive', /Question about the delivery/)).flagged === false; });
  } finally { await second.stop(); }
});

test('Replying: conversation, quote, invisible Bcc, copy in Sent, marked as answered', { skip }, async () => {
  const b = await anna.boot();
  await anna.api('POST', '/folders', { type: 'create', accountId: b.accounts[0]!.id, parentId: null, name: 'Sent' });
  await send('Query about the quote');
  const m = await find(anna, 'inbox', /Query about the quote/);
  await anna.api('POST', '/send', { payload: mail(b.accounts[0]!.id, { mode: 'reply', relatedMessageId: m.id, includeQuote: true, to: [{ name: 'Otto', address: 'otto@company.test' }], bcc: [{ name: '', address: 'anna@company.test' }], subject: 'AW: Query about the quote', html: '<p>Two <b>weeks</b>.</p>' }), sendAt: null, draftId: null });
  const got = await find(otto, 'inbox', /AW: Query/);
  const full = await otto.api('GET', `/messages/${got.id}`);
  assert.match(full.text, /Two weeks/);
  assert.match(full.text, /How long does the delivery take/);
  assert.deepEqual(full.bcc, []);
  await until('answered', async () => (await anna.api('GET', `/messages/${m.id}`)).answered);
  const copy = await find(anna, 'sent', /AW: Query/);
  assert.equal((await anna.api('GET', `/messages/${copy.id}`)).bcc[0].address, 'anna@company.test');
  assert.ok((await anna.api('GET', `/messages/${m.id}/thread`)).some((x: MessageSummary) => x.subject === copy.subject));
  assert.deepEqual(await anna.api('GET', '/outbox'), []);
});

test('Outbox: take back a scheduled message', { skip }, async () => {
  const id = (await anna.boot()).accounts[0]!.id;
  const later = await anna.api('POST', '/send', { payload: mail(id, { to: [{ name: '', address: 'otto@company.test' }], subject: 'Later' }), sendAt: Date.now() + 3_600_000, draftId: null });
  assert.equal((await anna.api('GET', '/outbox'))[0].status, 'queued');
  assert.equal((await anna.api('POST', `/outbox/${later.id}/cancel`)).payload.subject, 'Later');
  assert.deepEqual(await anna.api('GET', '/outbox'), []);
});

test('Rules, automatic reply and meeting invitation', { skip }, async () => {
  const b = await anna.boot(), id = b.accounts[0]!.id;
  await anna.api('POST', '/folders', { type: 'create', accountId: id, parentId: null, name: 'Invoices' });
  await anna.api('PUT', '/rules', [{ name: 'Invoices', enabled: true, match: 'all', conditions: [{ field: 'subject', value: 'invoice' }], actions: [{ type: 'move', value: 'Invoices' }, { type: 'markRead', value: '' }], stop: false }]);
  await anna.api('PUT', `/accounts/${id}/autoreply`, { enabled: true, from: null, until: null, text: 'I am on holiday.' });
  await send('Invoice 7'); await send('Invoice 8');
  assert.equal((await find(anna, 'Invoices', /Invoice 7/)).seen, true);
  await find(anna, 'Invoices', /Invoice 8/);
  await find(otto, 'inbox', /Automatic reply/);
  await new Promise((ok) => setTimeout(ok, 1_000));
  assert.equal((await list(otto, 'inbox')()).filter((m) => /Automatic reply/.test(m.subject)).length, 1);

  await otto.api('POST', '/calendar', {
    event: { accountId: null, title: 'Meeting', location: 'Room 1', description: '', start: '2030-05-06T10:00', end: '2030-05-06T11:00', tz: 'Europe/Berlin', allDay: false, rrule: null, reminderMinutes: null, showAs: 'busy', attendees: [{ name: 'Anna', address: 'anna@company.test' }] },
    sendFrom: (await otto.boot()).accounts[0]!.id,
  });
  const invite = await find(anna, 'inbox', /Meeting/);
  await anna.api('POST', `/messages/${invite.id}/invite`, { status: 'accepted', comment: '' });
  const range = `from=${Date.UTC(2030, 4, 6)}&to=${Date.UTC(2030, 4, 7)}`;
  assert.equal((await anna.api('GET', `/calendar?${range}`))[0].myStatus, 'accepted');
  await until('acceptance at the organizer', async () => (await otto.api('GET', `/calendar?${range}`))[0].attendees[0].status === 'accepted');
});
