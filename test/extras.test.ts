import assert from 'node:assert/strict';
import { createServer, request } from 'node:http';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import { distance } from '../server/mail/check.ts';
import { isPrivate, unsubscribeByPost, unsubscribeMail } from '../server/mail/unsubscribe.ts';
import { site, unsubscribeWay } from '../server/mail/warnings.ts';
import type { ComposePayload, MessageFull } from '../shared/types.ts';
import { until } from './support/app.ts';
import { demo } from './support/demo.ts';

const payload = (accountId: number, more: Partial<ComposePayload> = {}): ComposePayload => ({
  accountId, mode: 'new', to: [{ name: '', address: 'm.vogt@lakeview-hotel.example' }], cc: [], bcc: [], subject: 'Quote', html: '<p>Hello, here is the quote.</p>', relatedMessageId: null, includeQuote: false,
  forwardAttachmentIds: [], attachments: [], importance: 'normal', requestReadReceipt: false, ...more,
});
const nothing = () => ({ json: {} });

test('undo: moved mail returns to where it was, permanent deletion stays', async () => {
  const t = await demo(nothing);
  try {
    const place = async (id: number) => { const m = await t.api<MessageFull>('GET', `/messages/${id}`); return m.folderName; };
    const act = (ids: number[], action: object) => t.api<{ undo: number | null }>('POST', '/messages/actions', { ids, action }), undo = (n: number | null) => t.api('POST', '/messages/undo', { undo: n });
    const { folders } = await t.boot(), named = (name: string) => folders.find((f: any) => f.name === name)!.id;
    const [a, b, c] = (await t.api('GET', `/messages?folderId=${named('Inbox')}`)).map((m: any) => m.id) as number[];
    await act([b!], { type: 'move', folderId: named('Projects') });
    const later = Date.now() + 3_600_000;
    await act([c!], { type: 'snooze', until: later });
    // From two folders at once, one of them snoozed.
    const gone = await act([a!, b!, c!], { type: 'delete' });
    assert.deepEqual(await Promise.all([a!, b!, c!].map(place)), ['Trash', 'Trash', 'Trash']);
    const other = await act([a!], { type: 'move', folderId: named('Archive') });
    await undo(gone.undo);
    assert.deepEqual(await Promise.all([a!, b!, c!].map(place)), ['Inbox', 'Projects', 'Inbox'], 'also what was moved once more since');
    assert.equal(t.sql('SELECT snoozed_until AS s FROM messages WHERE id = ?', c)[0]!.s, later);
    await assert.rejects(undo(gone.undo), /no longer exists/, 'only once');
    await undo(other.undo);
    assert.equal(await place(a!), 'Trash');

    assert.equal((await act([a!], { type: 'read' })).undo, null);
    assert.equal((await act([b!], { type: 'move', folderId: named('Projects') })).undo, null, 'it is there already');
    // From the trash only with an explicit wish.
    await act([a!], { type: 'delete' }); assert.equal(await place(a!), 'Trash');
    assert.equal((await act([a!], { type: 'delete', forever: true })).undo, null, 'deleted for good');
    await assert.rejects(place(a!));
  } finally { await t.stop(); }
});

test('warnings: pretended sender and disguised link, nothing for ordinary mail', async () => {
  const t = await demo(nothing);
  try {
    const list = await t.api('GET', '/messages?view=inbox'), full = await Promise.all(list.map((m: any) => t.api<MessageFull>('GET', `/messages/${m.id}`))) as MessageFull[];
    assert.deepEqual(full.filter((m) => m.warnings.length).map((m) => m.subject), ['Quick request, please keep it to yourself']);
    const { warnings } = full.find((m) => m.warnings.length)!;
    assert.equal(warnings.length, 2);
    assert.match(warnings[0]!, /sofia@lindner-furniture\.example.*sofia\.lindner@office-desk\.example/);
    assert.match(warnings[1]!, /www\.lindner-furniture\.example.*portal\.office-desk\.example/);

    const id = full.find((m) => /Catalog proofs/.test(m.subject))!.id, set = (sql: string, ...v: any[]) => t.sql(`UPDATE messages SET ${sql} WHERE id = ?`, ...v, id), get = async () => (await t.api<MessageFull>('GET', `/messages/${id}`)).warnings;
    set('headers = ?', JSON.stringify({ 'authentication-results': 'mx.test; spf=pass; dmarc=fail (p=none)' }));
    assert.match((await get()).join(), /could not confirm/);
    set('headers = ?, from_name = ?', '{}', 'service@bank.example');
    assert.match((await get()).join(), /shows service@bank\.example/);
    set('from_name = ?, html = ?', 'Sofia Lindner', '<a href="http://192.0.2.7/x">Open</a> <a href="https://lindner-furniture.example/a">www.lindner-furniture.example</a>');
    assert.equal((await get()).length, 1);
    t.sql('UPDATE attachments SET filename = ? WHERE message_id = ?', 'invoice.pdf.exe', id);
    assert.match((await get()).join(), /invoice\.pdf\.exe/);
  } finally { await t.stop(); }
});

test('a suspicion of the AI is shown as a warning', async () => {
  const t = await demo(() => ({ json: { needsReply: false, priority: 'high', topic: 'x', summary: 'Short', reason: 'x', searchQueries: [], warning: 'Asks for gift cards.' } }));
  try {
    const { id } = await t.find(/School internship/);
    await t.api('POST', `/messages/${id}/ai`, { instruction: null, sortOnly: true });
    await until('warned', async () => (await t.api<MessageFull>('GET', `/messages/${id}`)).warnings.includes('Asks for gift cards.'));
  } finally { await t.stop(); }
});

test('unsubscribing: which way, one request, never into the own network', async () => {
  const way = (list: string, post = '') => unsubscribeWay({ headers: JSON.stringify({ 'list-unsubscribe': list, 'list-unsubscribe-post': post }) });
  assert.deepEqual(way('<mailto:out@list.example?subject=bye>, <https://list.example/u?x=1>', 'List-Unsubscribe=One-Click'), { kind: 'click', target: 'https://list.example/u?x=1' });
  assert.equal(way('<mailto:out@list.example?subject=bye>, <https://list.example/u>')!.kind, 'mail');
  assert.equal(way('<https://list.example/u>')!.kind, 'web');
  assert.equal(way('<http://list.example/u>, <javascript:alert(1)>'), null);
  const m = unsubscribeMail('mailto:out@list.example?subject=bye%20now', 1, 'me@x.example');
  assert.deepEqual([m.to[0]!.address, m.subject, m.from], ['out@list.example', 'bye now', 'me@x.example']);
  for (const a of ['127.0.0.1', '10.1.2.3', '192.168.1.1', '169.254.169.254', '::1', 'fd00::1', '::ffff:10.0.0.1']) assert.equal(isPrivate(a), true, a);
  for (const a of ['93.184.216.34', '2606:4700::1111']) assert.equal(isPrivate(a), false, a);

  const got: string[] = [];
  const server = createServer(async (req, res) => { let b = ''; for await (const c of req) b += c; got.push(`${req.method} ${req.url} ${b} ${req.headers.cookie ?? '-'}`); res.writeHead(req.url === '/no' ? 500 : 302, { location: '/elsewhere' }).end(); });
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
  try {
    const { port } = server.address() as AddressInfo, here = ((_h: string, o: any, done: any) => (o.all ? done(null, [{ address: '127.0.0.1', family: 4 }]) : done(null, '127.0.0.1', 4))) as any;
    await unsubscribeByPost(`http://list.example:${port}/u`, request as any, here);
    await assert.rejects(unsubscribeByPost(`http://list.example:${port}/no`, request as any, here), /list\.example/);
    await assert.rejects(unsubscribeByPost(`http://localhost:${port}/u`, request as any), /localhost/); // the real lookup refuses this computer
    await assert.rejects(unsubscribeByPost(`http://127.0.0.1:${port}/u`, request as any), /127/);
    assert.deepEqual(got, ['POST /u List-Unsubscribe=One-Click -', 'POST /no List-Unsubscribe=One-Click -']);
  } finally { server.close(); }
  assert.deepEqual([site('mail.shop.co.uk'), site('a.b.example.com'), site('example.com')], ['shop.co.uk', 'example.com', 'example.com']);
  assert.deepEqual([distance('anna', 'hanne', 2), distance('anna', 'anan', 2), distance('anna', 'otto', 2)], [2, 1, 3]);
});

test('check before sending: slips without the AI, more with it, excluded people stay out', async () => {
  const t = await demo(() => ({ json: { problems: [' The salutation is for someone else. '] } }));
  const check = (p: ComposePayload, ai = false) => t.api<{ problems: string[]; error: string | null }>('POST', '/check', { payload: p, ai });
  try {
    const id = (await t.boot()).accounts[0]!.id;
    assert.deepEqual(await check(payload(id)), { problems: [], error: null });
    const bad = await check(payload(id, { subject: ' ', html: '<p>Please find attached the plan for [date].</p>', to: [{ name: '', address: 'm.vogt@lakeveiw-hotel.example' }] }));
    assert.equal(bad.problems.length, 4);
    assert.match(bad.problems.join(), /subject is empty.*attached.*\[date\].*m\.vogt@lakeview-hotel\.example/s);
    assert.equal(t.ai.requests.length, 0);
    const m = await t.find(/Question about quote/);
    assert.deepEqual((await check(payload(id, { relatedMessageId: m.id, mode: 'reply' }), true)).problems, ['The salutation is for someone else.']);
    assert.match(JSON.stringify(t.ai.requests[0].input), /here is the quote.*volume discount/is);
    await t.api('PATCH', '/settings', { aiExcluded: ['lakeview-hotel.example'] });
    const kept = await check(payload(id), true);
    assert.deepEqual([kept.problems, !!kept.error, t.ai.requests.length], [[], true, 1]);
    assert.ok((await check(payload(id, { to: [{ name: '', address: 'a@b.example' }], encrypt: true }), true)).error);
    assert.equal(t.ai.requests.length, 1);
  } finally { await t.stop(); }
});

test('own style: learned from sent mail without excluded people, used for drafts together with earlier mails to the same person', async () => {
  const t = await demo((b) => ({ json: /describe how the owner/.test(b.instructions) ? { style: '– Short sentences' } : { reply: 'Hello', confidence: 'high', openQuestions: [], usedSources: [] } }));
  try {
    const account = (await t.boot()).accounts[0]!.id, folder = (await t.boot()).folders.find((f) => f.role === 'sent')!.id;
    await assert.rejects(t.api('POST', '/ai/style'), /not enough/);
    const put = (n: number, to: string, text: string) => t.sql(`INSERT INTO messages (account_id, folder_id, remote_id, message_id, in_reply_to, refs, thread_id, from_name, from_addr, to_json, cc_json, bcc_json, reply_to_json, subject, date, snippet, text, seen, flagged, answered, importance, has_attachments, headers)
      VALUES (?,?,?,?,'','[]',?,?,?,?,'[]','[]','[]',?,?,'',?,1,0,0,'normal',0,'{}')`,
      account, folder, `s${n}`, `<s${n}@x>`, `s${n}`, 'Alex Berger', 'alex@lindner-furniture.example', JSON.stringify([{ name: '', address: to }]), 'Sent', Date.now() - n * 1000, text);
    for (let n = 0; n < 6; n++) put(n, `p${n}@partner.example`, `Dear partner ${n}, thank you very much for the quick delivery of the planks last week.`);
    put(7, 'boss@secret.example', 'CONFIDENTIAL: this is only between the two of us and must not reach any AI at all.');
    put(8, 'm.vogt@lakeview-hotel.example', 'Dear Miriam, it was a pleasure to show you around in the workshop yesterday. Cheers, Alex');
    await t.api('PATCH', '/settings', { aiExcluded: ['secret.example'] });
    assert.deepEqual(await t.api('POST', '/ai/style'), { style: '– Short sentences' });
    assert.equal((await t.boot()).settings.aiLearnedStyle, '– Short sentences');
    const learned = JSON.stringify(t.ai.requests.at(-1));
    assert.match(learned, /Dear partner 3/); assert.doesNotMatch(learned, /CONFIDENTIAL/);

    const m = await t.find(/Question about quote/);
    await t.api('POST', `/messages/${m.id}/ai`, { instruction: 'Answer kindly' });
    const ask = await until('draft', () => t.ai.requests.find((r: any) => /Short sentences/.test(JSON.stringify(r))));
    assert.match(JSON.stringify(ask), /Dear Miriam, it was a pleasure/); assert.doesNotMatch(JSON.stringify(ask), /Dear partner|CONFIDENTIAL/);
  } finally { await t.stop(); }
});

test('rule from a sentence: unknown folders stay open, the preview counts, nothing is stored', async () => {
  const t = await demo(() => ({ json: { name: 'Hotel', match: 'any', stop: false, problem: '', conditions: [{ field: 'from', value: ' lakeview-hotel.example ' }], actions: [{ type: 'move', value: 'projects' }, { type: 'category', value: 'Unknown' }, { type: 'markRead', value: 'yes' }] } }));
  try {
    const { rule } = await t.api('POST', '/rules/draft', { wish: 'Move the hotel to Projects' });
    assert.deepEqual(rule, { name: 'Hotel', match: 'any', stop: false, enabled: true, conditions: [{ field: 'from', value: 'lakeview-hotel.example' }], actions: [{ type: 'move', value: 'Projects' }, { type: 'category', value: '' }, { type: 'markRead', value: '' }] });
    const p = await t.api('POST', '/rules/preview', { ...rule, actions: [{ type: 'markRead', value: '' }] });
    assert.equal(p.found, 2); assert.ok(p.total > 5); assert.match(p.examples[0], /^Miriam Vogt: /);
    assert.deepEqual(await t.api('GET', '/rules'), []);
  } finally { await t.stop(); }
});

test('templates and further addresses', async () => {
  const t = await demo(nothing);
  try {
    const { id } = await t.api('POST', '/templates', { name: 'Thanks', html: '<p>Hello {name}</p>' });
    await t.api('PUT', `/templates/${id}`, { name: 'Many thanks', html: '<p>Hi {name}</p>' });
    assert.ok((await t.api('GET', '/templates')).some((x: any) => x.name === 'Many thanks' && x.html === '<p>Hi {name}</p>'));
    await t.api('DELETE', `/templates/${id}`);
    assert.ok(!(await t.api('GET', '/templates')).some((x: any) => x.id === id));

    // A window of its own loads just the one draft.
    const own = await t.api('POST', '/drafts', { id: null, payload: payload((await t.boot()).accounts[0]!.id, { subject: 'Own window' }) });
    assert.equal((await t.api('GET', `/drafts/${own.id}`)).payload.subject, 'Own window');
    await t.api('DELETE', `/drafts/${own.id}`);
    await assert.rejects(t.api('GET', `/drafts/${own.id}`), /no longer exists/);

    const a = (await t.boot()).accounts[0]!, m = await t.find(/School internship/);
    await assert.rejects(t.api('PATCH', `/accounts/${a.id}`, { name: a.name, signature: a.signature, aliases: [{ name: '', address: 'nonsense' }] }), /nonsense/);
    await t.api('PATCH', `/accounts/${a.id}`, { name: a.name, signature: a.signature, aliases: [{ name: 'Sales', address: 'sales@lindner-furniture.example' }] });
    assert.deepEqual((await t.boot()).accounts[0]!.aliases, [{ name: 'Sales', address: 'sales@lindner-furniture.example' }]);
    // An address that belongs to someone else is never used as the sender.
    await t.api('PATCH', '/settings', { undoSeconds: 0 });
    const sent = (await t.boot()).folders.find((f) => f.role === 'sent')!.id;
    const from = async (x: string) => {
      await t.api('POST', '/send', { payload: payload(a.id, { from: x, relatedMessageId: m.id, mode: 'reply', subject: `As ${x}` }), sendAt: null, draftId: null });
      return (await until('sent', async () => (await t.api('GET', `/messages?folderId=${sent}`)).find((y: any) => y.subject === `As ${x}`))).from;
    };
    assert.deepEqual(await from('SALES@lindner-furniture.example'), { name: 'Sales', address: 'sales@lindner-furniture.example' });
    assert.deepEqual(await from('boss@elsewhere.example'), { name: 'Alex Berger', address: 'alex@lindner-furniture.example' });
    // The chosen font goes with the message; nothing else gets into its style.
    await t.api('PATCH', '/settings', { mailFont: 'Times New Roman', mailSize: 12 });
    await from('styled@elsewhere.example');
    const styled = (await t.api('GET', `/messages?folderId=${sent}`)).find((y: any) => y.subject === 'As styled@elsewhere.example');
    assert.match(String(t.sql(`SELECT html FROM messages WHERE id = ${styled.id}`)[0]!.html), /style="font-family:Times New Roman,Times,serif;font-size:12pt"/);
    for (const wrong of [{ mailFont: 'Arial;color:red' }, { mailFont: 'toString' }, { mailSize: 13 }]) await assert.rejects(t.api('PATCH', '/settings', wrong));
  } finally { await t.stop(); }
});
