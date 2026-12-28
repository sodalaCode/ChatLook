import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Db } from '../server/db.ts';
import { matches } from '../server/mail/automation.ts';
import { isQuiet } from '../server/mail/quiet.ts';
import { MailStore } from '../server/mail/store.ts';
import { meetingLink } from '../shared/meeting.ts';
import type { AiNote, FileEntry, MessageFull, MessageSummary, Rule } from '../shared/types.ts';
import { replySignature, splitSignature } from '../shared/signature.ts';
import { demo } from './support/demo.ts';

const nothing = () => ({ json: {} });
const seen = (t: { ai: { requests: unknown[] } }) => JSON.stringify(t.ai.requests);

test('the inbox has two halves; the user decides about senders', async () => {
  const t = await demo(nothing);
  try {
    const part = (p: string) => t.api<MessageSummary[]>('GET', `/messages?view=inbox&part=${p}`), all = await t.api<MessageSummary[]>('GET', '/messages?view=inbox');
    const [focused, other] = [await part('focused'), await part('other')];
    assert.equal(focused.length + other.length, all.length);
    const m = focused[0]!;
    await t.api('PUT', '/senders', { address: m.from.address.toUpperCase(), list: 'other', on: true });
    assert.ok((await part('other')).some((x) => x.id === m.id));
    // The other list takes its place, a whole domain counts as well.
    await t.api('PUT', '/senders', { address: m.from.address, list: 'focused', on: true });
    assert.ok((await part('focused')).some((x) => x.id === m.id));
    await t.api('PUT', '/senders', { address: m.from.address, list: 'focused', on: false });
    await t.api('PUT', '/senders', { address: `@${m.from.address.split('@')[1]}`, list: 'other', on: true });
    assert.ok((await part('other')).some((x) => x.id === m.id));
    await assert.rejects(t.api('PUT', '/senders', { address: 'nonsense', list: 'other', on: true }));
  } finally { await t.stop(); }
});

test('blocking, sweeping and ignoring can be undone and spare flagged mail', async () => {
  const t = await demo(nothing);
  try {
    const m = await t.find(/Question about quote/), folder = async (id: number) => (await t.api<MessageFull>('GET', `/messages/${id}`)).folderRole;
    const undo = (n: number | null) => t.api('POST', '/messages/undo', { undo: n });
    const { undo: a } = await t.api('POST', `/messages/${m.id}/block`);
    assert.equal(await folder(m.id), 'junk');
    assert.deepEqual((await t.api<MessageFull>('GET', `/messages/${m.id}`)).senderLists, ['blocked']);
    await undo(a); assert.equal(await folder(m.id), 'inbox');
    assert.deepEqual((await t.api<MessageFull>('GET', `/messages/${m.id}`)).senderLists, []);

    const info = await t.api('GET', `/messages/${m.id}/sweep`);
    assert.ok(info.all >= 1);
    const r = await t.api('POST', `/messages/${m.id}/sweep`, { what: 'all', to: 'archive', always: true });
    assert.equal(r.moved, info.all); assert.equal(await folder(m.id), 'archive');
    assert.equal((await t.api<Rule[]>('GET', '/rules'))[0]!.actions[0]!.type, 'archive');
    await undo(r.undo); assert.equal(await folder(m.id), 'inbox'); assert.deepEqual(await t.api('GET', '/rules'), []);
    await t.api('POST', '/messages/actions', { ids: [m.id], action: { type: 'flag' } });
    await t.api('POST', `/messages/${m.id}/sweep`, { what: 'all', to: 'delete', always: false });
    assert.equal(await folder(m.id), 'inbox');

    const { undo: c } = await t.api('POST', `/messages/${m.id}/ignore`, { on: true });
    assert.equal(await folder(m.id), 'trash'); assert.equal((await t.api<MessageFull>('GET', `/messages/${m.id}`)).ignored, true);
    await undo(c);
    assert.equal(await folder(m.id), 'inbox'); assert.equal((await t.api<MessageFull>('GET', `/messages/${m.id}`)).ignored, false);
  } finally { await t.stop(); }
});

test('clean up only removes what a later message quotes in full', async () => {
  const t = await demo(nothing);
  try {
    const { id: folder, accountId } = (await t.boot()).folders.find((f) => f.role === 'inbox')!;
    const put = (n: number, text: string, files = 0) => t.sql(`INSERT INTO messages (account_id, folder_id, remote_id, message_id, in_reply_to, refs, thread_id, from_name, from_addr, to_json, cc_json, bcc_json, reply_to_json, subject, date, snippet, text, seen, flagged, answered, importance, has_attachments, headers)
      VALUES (?, ?, ?, ?, '', '', 'clean', 'Ann', 'ann@example.org', '[]', '[]', '[]', '[]', 'Plan', ?, '', ?, 1, 0, 0, 'normal', ?, '{}')`, accountId, folder, `c${n}`, `<c${n}@x>`, 1_700_000_000_000 + n * 1000, text, files);
    put(1, 'Shall we meet on Tuesday at ten?'); put(2, 'This one is not quoted anywhere.'); put(3, 'Here is the plan as a file.', 1);
    put(4, 'Yes, Tuesday suits me.\n\nOn Monday Ann wrote:\n> Shall we meet on\n> Tuesday at ten?\n> Here is the plan as a file.');
    const ids = t.sql(`SELECT id FROM messages WHERE thread_id = 'clean' ORDER BY date`).map((r: any) => r.id as number);
    assert.equal((await t.api('POST', `/messages/${ids[3]}/cleanup`)).moved, 1);
    const left = await Promise.all(ids.map(async (id) => (await t.api<MessageFull>('GET', `/messages/${id}`)).folderRole));
    assert.deepEqual(left, ['trash', 'inbox', 'inbox', 'inbox']);
    // Answers between the lines of a quote are text of their own, and nothing leaves the trash this way.
    put(5, 'My answers are below.\n\nOn Monday Ann wrote:\n> Which color?\nBlue, please.'); put(6, 'Thanks.\n\nOn Tuesday Bob wrote:\n> My answers are below.');
    assert.equal((await t.api('POST', `/messages/${ids[3]}/cleanup`)).moved, 0);
    t.sql(`UPDATE messages SET folder_id = (SELECT id FROM folders WHERE role = 'trash') WHERE thread_id = 'clean'`);
    assert.equal((await t.api('POST', `/messages/${ids[0]}/cleanup`)).moved, 0);
  } finally { await t.stop(); }
});

test('days for flags, files, sorting, quick steps and search folders', async () => {
  const t = await demo(nothing);
  try {
    const m = await t.find(/Question about quote/), get = () => t.api<MessageFull>('GET', `/messages/${m.id}`);
    await t.api('POST', '/messages/actions', { ids: [m.id], action: { type: 'due', day: '2020-01-02' } });
    assert.deepEqual([(await get()).flagged, (await get()).flagDue], [true, '2020-01-02']);
    assert.ok((await t.api('GET', '/today')).flagged.some((x: MessageSummary) => x.id === m.id));
    await t.api('POST', '/messages/actions', { ids: [m.id], action: { type: 'unflag' } });
    assert.equal((await get()).flagDue, null);

    const files = await t.api<FileEntry[]>('GET', '/files'), pdf = await t.api<FileEntry[]>('GET', '/files?type=pdf');
    assert.ok(files.length > pdf.length && pdf.length > 0 && pdf.every((f) => /\.pdf$/i.test(f.filename)));
    assert.deepEqual(await t.api('GET', '/files?q=%25'), []);
    const dates = (await t.api<MessageSummary[]>('GET', '/messages?view=inbox&sort=oldest')).map((x) => x.date);
    assert.deepEqual(dates, [...dates].sort((a, b) => a - b));

    await t.api('POST', '/quick-steps', { name: 'Done', actions: [{ type: 'read', value: '' }, { type: 'archive', value: '' }] });
    await t.api('POST', '/searches', { name: 'Big ones', query: 'has:attachment' });
    const boot = await t.boot();
    assert.equal(boot.quickSteps.at(-1)!.name, 'Done'); assert.ok(boot.searches.some((s) => s.query === 'has:attachment'));
    await t.api('DELETE', `/quick-steps/${boot.quickSteps.at(-1)!.id}`);
    assert.ok(!(await t.boot()).quickSteps.some((s) => s.name === 'Done'));
  } finally { await t.stop(); }
});

test('conditions: turned around, automatic mail, only in copy, topics', () => {
  const m = (more: object = {}) => ({ headers: '{}', from_addr: 'a@b.example', from_name: 'Ann', subject: 'Order', text: '', to_json: '[{"name":"","address":"x@y.example"}]', cc_json: '[{"name":"","address":"me@z.example"}]', importance: 'normal', has_attachments: 0, ...more });
  const rule = (field: string, value = '', not = false) => ({ id: 1, name: '', enabled: true, match: 'all', stop: false, actions: [], conditions: [{ field, value, not }] }) as unknown as Rule;
  assert.ok(matches(rule('subject', 'invoice', true), m())); assert.ok(!matches(rule('subject', 'order', true), m()));
  assert.ok(!matches(rule('subject', ' ', true), m()), 'an empty condition never applies');
  assert.ok(matches(rule('bulk'), m({ headers: '{"list-unsubscribe":"<https://x.example>"}' }))); assert.ok(!matches(rule('bulk'), m()));
  assert.ok(matches(rule('cc'), m(), undefined, (a) => a === 'me@z.example')); assert.ok(!matches(rule('cc'), m()));
  // Unless the AI has judged, neither the topic nor its opposite applies.
  assert.ok(!matches(rule('topic', 'orders'), m())); assert.ok(!matches(rule('topic', 'orders', true), m()));
  assert.ok(matches(rule('topic', 'orders'), m(), new Set(['orders']))); assert.ok(matches(rule('topic', 'orders', true), m(), new Set()));
});

test('rules about topics: only undecided mail goes to the AI, never excluded senders, never deleting', async () => {
  const t = await demo((r: any) => ({ json: { topics: /Question about quote/.test(JSON.stringify(r)) ? [1] : [] } }), { aiExcluded: ['@lakeview-hotel.example'] });
  try {
    const topic = { name: 'Quotes', enabled: true, match: 'all', stop: false, conditions: [{ field: 'topic', value: 'questions about quotes' }, { field: 'subject', value: 'quote' }], actions: [{ type: 'flag', value: '' }] };
    await assert.rejects(t.api('PUT', '/rules', [{ ...topic, actions: [{ type: 'delete', value: '' }] }]));
    await t.api('PUT', '/rules', [topic]);
    await t.api('POST', '/rules/run');
    assert.doesNotMatch(seen(t), /lakeview-hotel/); assert.doesNotMatch(seen(t), /School internship/);
    await t.api('PATCH', '/settings', { aiExcluded: [] });
    await t.api('POST', '/rules/run');
    const m = await t.find(/Question about quote/);
    assert.equal(m.flagged, true); assert.match(seen(t), /questions about quotes/);
    const n = t.ai.requests.length;
    await t.api('POST', '/rules/run');
    assert.equal(t.ai.requests.length, n, 'known answers are not asked for again');
  } finally { await t.stop(); }
});

test('summary and translation: sources are real, excluded senders never reach the AI', async () => {
  const t = await demo(() => ({ json: { answer: 'She wants a quote [M1] and an answer [M999999].' } }));
  try {
    const m = await t.find(/Question about quote/);
    await t.api('PATCH', '/settings', { aiExcluded: [m.from.address] });
    for (const path of ['summary', 'translate']) await assert.rejects(t.api('POST', `/messages/${m.id}/${path}`), /excluded/);
    assert.doesNotMatch(seen(t), /Question about quote/);
    await t.api('PATCH', '/settings', { aiExcluded: [] });
    const note = await t.api<AiNote>('POST', `/messages/${m.id}/summary`);
    assert.doesNotMatch(note.text, /999999/); assert.match(seen(t), /Question about quote/);
    await t.api('POST', `/messages/${m.id}/translate`);
    assert.deepEqual((await t.api<AiNote[]>('GET', `/messages/${m.id}/notes`)).map((n) => n.kind), ['conversation', 'translation']);
    t.sql(`UPDATE messages SET no_ai = 1`);
    await assert.rejects(t.api('POST', '/digest'));
  } finally { await t.stop(); }
});

test('advice on a text: only passages that are in it; excluded recipients stay out', async () => {
  const t = await demo(() => ({ json: { verdict: 'Friendly.', hints: [{ quote: 'here is the quote', better: 'here is our quote', why: 'warmer' }, { quote: 'not in the text', better: 'x', why: 'y' }] } }));
  try {
    const { accounts } = await t.boot(), p = { accountId: accounts[0]!.id, mode: 'new', to: [{ name: '', address: 'boss@secret.example' }], cc: [], bcc: [], subject: 'Quote', html: '<p>Hello, here is the quote.</p>', relatedMessageId: null, includeQuote: false, forwardAttachmentIds: [], attachments: [], importance: 'normal', requestReadReceipt: false };
    assert.deepEqual((await t.api('POST', '/advice', p)).hints.map((h: any) => h.better), ['here is our quote']);
    await t.api('PATCH', '/settings', { aiExcluded: ['@secret.example'] });
    const n = t.ai.requests.length;
    await assert.rejects(t.api('POST', '/advice', p)); await assert.rejects(t.api('POST', '/subjects', p));
    assert.equal(t.ai.requests.length, n);
  } finally { await t.stop(); }
});

test('quiet hours and links to online meetings', () => {
  const at = (h: number) => new Date(2026, 0, 5, h);
  assert.ok(isQuiet('22:00', '07:00', at(23))); assert.ok(isQuiet('22:00', '07:00', at(3))); assert.ok(!isQuiet('22:00', '07:00', at(12))); assert.ok(isQuiet('09:00', '17:00', at(9))); assert.ok(!isQuiet('', '', at(9)));
  assert.equal(meetingLink('', 'Join: <https://teams.microsoft.com/l/meetup-join/19%3a>.'), 'https://teams.microsoft.com/l/meetup-join/19%3a');
  assert.equal(meetingLink('https://zoom.us.evil.example/j/1', 'http://zoom.us/j/1'), null);
});

test('pinned mail leads its list; more words for the search; all files at once', async () => {
  const t = await demo(nothing);
  try {
    const list = (q: string) => t.api<MessageSummary[]>('GET', `/messages?${q}`), last = (await list('view=inbox')).at(-1)!;
    await t.api('POST', '/messages/actions', { ids: [last.id], action: { type: 'pin' } });
    assert.equal((await list('view=inbox'))[0]!.id, last.id); assert.equal((await list('view=inbox'))[0]!.pinned, true);
    await t.api('POST', '/messages/actions', { ids: [last.id], action: { type: 'unpin' } });
    assert.equal((await list('view=inbox')).at(-1)!.id, last.id);

    const q = (text: string) => list(`q=${encodeURIComponent(text)}`);
    assert.deepEqual((await q('in:projects')).map((m) => m.subject), ['Library floor plan, version 3']);
    const inside = (await q('in:inbox')).length; t.sql(`UPDATE folders SET name = 'Eingang' WHERE role = 'inbox'`);
    assert.ok(inside > 0); assert.equal((await q('in:inbox')).length, inside, 'found by the name the app shows, too');
    assert.ok((await q('category:invoices')).every((m) => /Invoice/.test(m.subject))); assert.equal((await q('category:%')).length, 0);
    assert.deepEqual((await q('larger:5M')).map((m) => m.subject), ['Catalog proofs']);

    const m = await t.find(/Question about quote/);
    t.sql(`INSERT INTO attachments (message_id, remote_id, filename, content_type, size, inline) SELECT message_id, '0', '../' || filename, content_type, size, 0 FROM attachments WHERE message_id = ?`, m.id);
    assert.ok((await t.api('GET', '/top-senders')).every((s: { count: number }) => s.count > 2));
  } finally { await t.stop(); }
});

test('short answers and rewriting respect what is kept from the AI', async () => {
  const t = await demo((r: any) => ({ json: /exactly three items/.test(JSON.stringify(r)) ? { replies: [{ label: 'Yes', text: 'Hello,\n\nyes.' }, { label: '', text: 'x' }] } : { text: 'Better.' } }));
  try {
    const m = await t.find(/Question about quote/), { accounts } = await t.boot();
    assert.deepEqual((await t.api('POST', `/messages/${m.id}/replies`)).replies.map((r: any) => r.label), ['Yes']);
    const payload = { accountId: accounts[0]!.id, mode: 'reply', to: [m.from], cc: [], bcc: [], subject: 'x', html: '', relatedMessageId: m.id, includeQuote: false, forwardAttachmentIds: [], attachments: [], importance: 'normal', requestReadReceipt: false };
    const rewrite = (more: object = {}) => t.api('POST', '/rewrite', { payload: { ...payload, ...more }, text: 'Good', how: 'shorter', language: '' });
    assert.equal((await rewrite()).text, 'Better.');
    await t.api('PATCH', '/settings', { aiExcluded: [m.from.address] });
    const n = t.ai.requests.length;
    await assert.rejects(t.api('POST', `/messages/${m.id}/replies`)); await assert.rejects(rewrite()); await assert.rejects(rewrite({ relatedMessageId: null })); await assert.rejects(rewrite({ to: [], relatedMessageId: null, encrypt: true }));
    assert.equal(t.ai.requests.length, n);
  } finally { await t.stop(); }
});

test('several signatures, one of them for answers; the text without them', async () => {
  const t = await demo((r: any) => ({ json: { subjects: [/Greeting from/.test(JSON.stringify(r)) ? 'signature seen' : 'ok'] } }));
  try {
    const a = (await t.boot()).accounts[0]!;
    assert.deepEqual([a.signatures, a.replySignature], [[], null]);
    await t.api('PATCH', `/accounts/${a.id}`, { name: a.name, signature: '<p>Long</p>', aliases: [], signatures: [{ name: 'Short', html: '<p>Greeting from Alex</p>' }], replySignature: 'Short' });
    const b = (await t.boot()).accounts[0]!;
    assert.equal(replySignature(b), '<p>Greeting from Alex</p>'); assert.equal(replySignature({ ...b, replySignature: '' }), ''); assert.equal(replySignature({ ...b, replySignature: null }), '<p>Long</p>');
    assert.deepEqual(splitSignature('<p dir="auto">Hi</p><p dir="auto">Greeting from Alex</p><p></p>', b), { text: '<p>Hi</p>', signature: '<p>Greeting from Alex</p>' }); assert.equal(splitSignature('<p>Hi</p>', b).signature, '');
    const payload = { accountId: a.id, mode: 'new', to: [], cc: [], bcc: [], subject: '', html: '<p>Here is the quote you asked for.</p><p>Greeting from Alex</p>', relatedMessageId: null, includeQuote: false, forwardAttachmentIds: [], attachments: [], importance: 'normal', requestReadReceipt: false };
    assert.deepEqual((await t.api('POST', '/subjects', payload)).subjects, ['ok']);
  } finally { await t.stop(); }
});

test('conversations can be shown message by message; a question stays within one conversation', async () => {
  const t = await demo((r: any) => ({ json: { answer: `Yes [M${[...JSON.stringify(r).matchAll(/\[M(\d+)\]/g)].at(-1)![1]}] and [M999999].` } }));
  try {
    const list = () => t.api<MessageSummary[]>('GET', '/messages?view=inbox'), before = await list(), m = await t.find(/Question about quote/);
    const answer = await t.api('POST', `/messages/${m.id}/question`, { question: 'Is it urgent?' });
    assert.equal(answer.refs.length, 1); assert.ok(!answer.text.includes('999999'));
    await t.api('PATCH', '/settings', { conversations: false });
    const after = await list();
    assert.ok(after.length >= before.length && after.every((x) => x.threadCount === 1)); assert.equal((await t.api('GET', `/messages/${m.id}/thread`)).length, 1);
    await t.api('PATCH', '/settings', { aiExcluded: [m.from.address] });
    const n = t.ai.requests.length; await assert.rejects(t.api('POST', `/messages/${m.id}/question`, { question: 'And now?' })); assert.equal(t.ai.requests.length, n);
  } finally { await t.stop(); }
});

test('the fraud check gets the facts, and nothing that is kept from the AI', async () => {
  const t = await demo(() => ({ json: { answer: 'Be careful.\n– odd address' } }));
  try {
    const junk = (await t.boot()).folders.find((f) => f.role === 'junk')!, m = (await t.api<MessageSummary[]>('GET', `/messages?folderId=${junk.id}`))[0]!;
    assert.match((await t.api('POST', `/messages/${m.id}/check`)).text, /^Be careful/);
    const sent = JSON.stringify(t.ai.requests.at(-1)); assert.match(sent, /Known to the owner: no/); assert.match(sent, /Warnings by the program/);
    t.sql('UPDATE messages SET no_ai = 1 WHERE id = ?', m.id);
    const n = t.ai.requests.length; await assert.rejects(t.api('POST', `/messages/${m.id}/check`)); assert.equal(t.ai.requests.length, n);
  } finally { await t.stop(); }
});

test('a rule is offered only once messages keep going to the same folder', async () => {
  const t = await demo(nothing);
  try {
    const own = (await t.boot()).folders.find((f) => f.name === 'Projects')!, m = await t.find(/Question about quote/), q = `/habit?address=${encodeURIComponent(m.from.address)}&folderId=${own.id}`;
    const often = async () => (await t.api('GET', q)).often;
    assert.equal(await often(), false);
    t.sql('UPDATE messages SET folder_id = ? WHERE from_addr = ?', own.id, m.from.address);
    t.sql(`UPDATE messages SET from_addr = ? WHERE id IN (SELECT id FROM messages WHERE folder_id <> ? LIMIT 3)`, m.from.address, own.id);
    assert.equal(await often(), false);
    t.sql('UPDATE messages SET folder_id = ? WHERE from_addr = ?', own.id, m.from.address);
    assert.equal(await often(), true);
    await t.api('POST', '/habit', { address: m.from.address, name: m.from.name, folderId: own.id });
    const rule = (await t.api('GET', '/rules')).at(-1);
    assert.deepEqual([rule.conditions, rule.actions], [[{ field: 'from', value: m.from.address }], [{ type: 'move', value: own.path }]]); assert.equal(await often(), false);
  } finally { await t.stop(); }
});

test('an answer in the outbox is known to its message, so that it is not sent twice', async () => {
  const t = await demo(nothing);
  try {
    const m = await t.find(/Question about quote/), read = async () => (await t.api<MessageFull[]>('GET', `/messages/${m.id}/thread`)).find((x) => x.id === m.id)!;
    assert.equal((await read()).answering, null);
    const payload = { accountId: m.accountId, mode: 'reply', to: [m.from], cc: [], bcc: [], subject: 'Re', html: '<p>x</p>', attachments: [], relatedMessageId: m.id, includeQuote: false, forwardAttachmentIds: [], importance: 'normal', requestReadReceipt: false }, sendAt = Date.now() + 3_600_000;
    await t.api('POST', '/send', { payload: { ...payload, mode: 'forward' }, sendAt, draftId: null });
    assert.equal((await read()).answering, null);
    const { id } = await t.api('POST', '/send', { payload, sendAt, draftId: null });
    assert.deepEqual((await read()).answering, { id, sendAt });
    await t.api('POST', `/outbox/${id}/cancel`);
    assert.equal((await read()).answering, null);
  } finally { await t.stop(); }
});

test('what the AI wrote belongs to the conversation, and never to another message with the same number', async () => {
  let during = () => {};
  const t = await demo(() => { during(); return { json: { answer: 'New text.' } }; });
  try {
    const m = await t.find(/Question about quote/), notes = () => t.api<AiNote[]>('GET', `/messages/${m.id}/notes`);
    // An older summary, kept under another message of the conversation, gives way.
    const row = t.sql('SELECT * FROM messages WHERE id = ?', m.id)[0]!, other = t.sql('SELECT MAX(id) AS n FROM messages')[0]!.n as number;
    t.sql('UPDATE messages SET thread_id = ?, account_id = ? WHERE id = ?', row.thread_id, row.account_id, other);
    t.sql(`INSERT OR REPLACE INTO ai_notes (about, kind, text, created_at) VALUES (?, 'conversation', 'Old text.', 1)`, `m${other}`);
    await t.api('POST', `/messages/${m.id}/summary`);
    assert.deepEqual((await notes()).filter((n) => n.kind === 'conversation').map((n) => [n.text, n.outdated]), [['New text.', false]]);
    // While the AI is at work, the number goes to another message.
    during = () => t.sql(`UPDATE messages SET message_id = '<other@x>', date = date - 1 WHERE id = ?`, m.id);
    await assert.rejects(t.api('POST', `/messages/${m.id}/translate`), /no longer exists/);
    assert.ok(!(await notes()).some((n) => n.kind === 'translation'));
    await assert.rejects(t.api('POST', '/rewrite', { payload: { accountId: m.accountId, mode: 'new', to: [], cc: [], bcc: [], subject: '', html: '', attachments: [], relatedMessageId: null }, text: 'x'.repeat(12_001), how: 'shorter', language: '' }));
  } finally { await t.stop(); }
});

test('several messages at once: overview and table, without what is kept from the AI', async () => {
  const t = await demo((r: any) => ({ json: /collect details/.test(JSON.stringify(r)) ? { columns: ['Number', 'Amount'], rows: [{ message: 'M999999', cells: ['x', 'y'] }, { message: `[M${/\[M(\d+)\]/.exec(JSON.stringify(r))![1]}]`, cells: ['10-3381'] }, { message: 'M1', cells: ['', ''] }] } : { answer: 'All about tables.' } }));
  try {
    const invoice = await t.find(/Invoice 10-3381/), quote = await t.find(/Question about quote/);
    await t.api('PATCH', '/settings', { aiExcluded: [quote.from.address] });
    const r = await t.api('POST', '/selection/table', { ids: [invoice.id, quote.id], columns: 'number, amount' });
    assert.deepEqual([r.columns, r.left, r.rows.map((x: any) => [x.ref.id, x.cells])], [['Number', 'Amount'], 1, [[invoice.id, ['10-3381', '']]]]);
    assert.doesNotMatch(seen(t), /Question about quote/);
    assert.equal((await t.api('POST', '/selection/summary', { ids: [invoice.id] })).text, 'All about tables.');
    await assert.rejects(t.api('POST', '/selection/summary', { ids: [quote.id] }), /may not read/);
  } finally { await t.stop(); }
});

test('to each person separately: own messages, own names, all or none', async () => {
  const t = await demo(nothing);
  try {
    const a = (await t.boot()).accounts[0]!, sendAt = Date.now() + 3_600_000, to = [{ name: 'Eva <b>', address: 'eva@x.test' }, { name: 'Udo $&', address: 'udo@x.test' }, { name: 'Eva', address: 'EVA@x.test' }];
    const payload = { accountId: a.id, mode: 'new', to, cc: [], bcc: [], subject: 'For {name}', html: '<p>Dear {name}</p>', attachments: [], relatedMessageId: null, includeQuote: false, forwardAttachmentIds: [], importance: 'normal', requestReadReceipt: false, separately: true };
    const count = async () => (await t.api('GET', '/outbox')).length, send = (p: object) => t.api('POST', '/send', { payload: { ...payload, ...p }, sendAt, draftId: null });
    await assert.rejects(send({ to: [...to, { name: '', address: 'no@x.test' }] }), /no@x\.test/); await assert.rejects(send({ cc: [to[0]] })); assert.equal(await count(), 0);
    const { ids } = await send({});
    assert.equal(ids.length, 2);
    const back = (await Promise.all(ids.map((id: number) => t.api('POST', `/outbox/${id}/cancel`)))).map((x: any) => x.payload);
    assert.deepEqual(back.map((p: any) => [p.to.length, p.subject, p.html]), [[1, 'For Eva', '<p>Dear Eva</p>'], [1, 'For Udo $&', '<p>Dear Udo $&amp;</p>']]);
    // Without the placeholder nobody needs a name.
    assert.equal((await send({ subject: 'x', html: '<p>x</p>', to: [...to, { name: '', address: 'no@x.test' }] })).ids.length, 3);
  } finally { await t.stop(); }
});

test('rules: a whole address is this address, flagged mail stays, the trash is the end', async () => {
  const mail = (from_addr: string, from_name = '') => ({ from_addr, from_name, headers: '{}' }) as any;
  const rule = (value: string) => ({ match: 'all', conditions: [{ field: 'from', value }] }) as Rule;
  for (const [value, address, hit] of [['info@shop.example', 'info@shop.example', true], ['info@shop.example', 'newsinfo@shop.example', false], ['info@shop.example', 'info@shop.example.org', false], ['shop.example', 'newsinfo@shop.example', true], ['Info@Shop', 'newsinfo@shop.example', true]] as const) assert.equal(matches(rule(value), mail(address)), hit, `${value} ${address}`);
  const t = await demo(nothing);
  try {
    const m = await t.find(/Question about quote/), invoice = await t.find(/Invoice 10-3381/), folder = async (id: number) => (await t.api<MessageFull>('GET', `/messages/${id}`)).folderRole;
    // The same clean-up twice makes one rule; two rules that delete still only reach the trash.
    for (let i = 0; i < 2; i++) await t.api('POST', `/messages/${invoice.id}/sweep`, { what: 'all', to: 'archive', always: true });
    assert.equal((await t.api('GET', '/rules')).length, 1);
    const kill = (value: string) => ({ name: value, enabled: true, match: 'all', conditions: [{ field: 'subject', value }], actions: [{ type: 'delete', value: '' }, { type: 'delete', value: '' }], stop: false });
    await t.api('PUT', '/rules', [kill('quote'), kill('Question')]);
    await t.api('POST', '/messages/actions', { ids: [m.id], action: { type: 'flag' } });
    await t.api('POST', '/rules/run'); assert.equal(await folder(m.id), 'inbox');
    await t.api('POST', '/messages/actions', { ids: [m.id], action: { type: 'unflag' } });
    await t.api('POST', '/rules/run'); assert.equal(await folder(m.id), 'trash');
  } finally { await t.stop(); }
});

test('a line of the list stands only for what it shows', async () => {
  const t = await demo(nothing);
  try {
    const list = (q: string) => t.api<MessageSummary[]>('GET', `/messages?${q}`), [a, b, c] = (await list('view=inbox')).slice(0, 3) as [MessageSummary, MessageSummary, MessageSummary];
    t.sql(`UPDATE messages SET thread_id = 'one', seen = 1 WHERE id IN (?, ?, ?)`, a.id, b.id, c.id);
    t.sql('UPDATE messages SET seen = 0 WHERE id IN (?, ?)', a.id, b.id);
    const line = (await list('view=inbox&filter=unread')).find((x) => x.threadId === 'one')!;
    assert.deepEqual([...line.threadIds!].sort(), [a.id, b.id].sort());
    // A search looks everywhere, but a line never reaches into another folder, least of all the trash.
    t.sql(`UPDATE messages SET folder_id = (SELECT id FROM folders WHERE role = 'trash'), date = 1 WHERE id = ?`, b.id);
    assert.deepEqual((await list('q=is:unread')).find((x) => x.threadId === 'one')!.threadIds, [a.id]);
    // The address counts before its domain.
    const domain = `@${a.from.address.split('@')[1]}`;
    await t.api('PUT', '/senders', { address: domain, list: 'focused', on: true });
    assert.deepEqual((await t.api('PUT', '/senders', { address: a.from.address, list: 'other', on: true })).lists, ['other']);
    assert.ok((await list('view=inbox&part=other')).some((x) => x.id === a.id));
    assert.deepEqual((await t.api('PUT', '/senders', { address: a.from.address, list: 'other', on: false })).lists, ['focused']);
  } finally { await t.stop(); }
});

test('an ignored conversation stays ignored after the trash is emptied', () => {
  const db = new Db(':memory:'), store = new MailStore(db);
  const account = db.run(`INSERT INTO accounts (kind, auth, email) VALUES ('imap', 'password', 'a@x.test')`).id;
  store.updateFolders(account, [{ remoteId: 'in', parentRemoteId: null, name: 'Inbox', path: 'Inbox', role: 'inbox' }]);
  const inbox = store.folderByRole(account, 'inbox')!.id as number;
  const put = (n: number, inReplyTo = '') => store.upsert(account, inbox, { remoteId: `r${n}`, messageId: `<i${n}@x>`, inReplyTo, references: [], from: { name: '', address: 'a@x.test' }, to: [], cc: [], bcc: [], replyTo: [], subject: 'S', date: n, text: 't', html: null, seen: false, flagged: false, answered: false, importance: 'normal', attachments: [], ics: null, headers: {} } as any)!;
  const thread = (id: number) => db.get('SELECT thread_id FROM messages WHERE id = ?', id)!.thread_id;
  const before = thread(put(1));
  db.run('INSERT INTO ignored_threads VALUES (?, ?)', account, before); db.run('INSERT INTO ignored_mails VALUES (?, ?, ?)', account, '<i1@x>', before); db.run('DELETE FROM messages');
  assert.equal(thread(put(2, '<i1@x>')), before);
  assert.notEqual(thread(put(3)), before);
  db.close();
});

test('sorting with the AI only suggests, and only what exists; writing on starts at the cursor', async () => {
  const t = await demo((r: any) => {
    const s = JSON.stringify(r), ids = [...s.matchAll(/\[M(\d+)\]/g)].map((m) => m[1]!);
    if (/could file emails/.test(s)) return { json: { messages: [{ message: `M${ids[0]}`, folder: 'projects', category: 'invoices', why: 'fits' }, { message: `M${ids[0]}`, folder: 'Archive', category: '', why: 'twice' }, { message: `M${ids[1]}`, folder: 'Trash', category: 'Secret', why: 'made up' }, { message: 'M999999', folder: 'Projects', category: '', why: '' }] } };
    return { json: { text: 'and more.' } };
  });
  try {
    const [a, b] = (await t.api<MessageSummary[]>('GET', '/messages?view=inbox')).filter((m) => !m.categoryIds.length || /Question/.test(m.subject)) as [MessageSummary, MessageSummary], boot = await t.boot();
    const r = await t.api('POST', '/selection/sort', { ids: [a.id, b.id], wish: '' }), first = r.items[0];
    assert.equal(r.items.length, 1); assert.equal(first.archive, false);
    assert.equal(first.folderId, boot.folders.find((f) => f.name === 'Projects')!.id); assert.equal(first.categoryId, boot.categories.find((c) => c.name === 'Invoices')!.id);
    assert.equal((await t.api<MessageFull>('GET', `/messages/${first.ref.id}`)).folderRole, 'inbox');
    // Only those without the category before lose it when it is taken back.
    const action = { type: 'category', categoryId: first.categoryId };
    assert.deepEqual((await t.api('POST', '/messages/actions', { ids: [a.id], action })).fresh, [a.id]);
    assert.deepEqual((await t.api('POST', '/messages/actions', { ids: [a.id, b.id], action })).fresh, [b.id]);
    const payload = { accountId: a.accountId, mode: 'new', to: [], cc: [], bcc: [], subject: '', html: '<p>We deliver on Monday</p>', attachments: [], relatedMessageId: null, includeQuote: false, forwardAttachmentIds: [], importance: 'normal', requestReadReceipt: false };
    assert.equal((await t.api('POST', '/continue', { payload, before: 'We deliver' })).text, 'and more.');
    const n = t.ai.requests.length; await assert.rejects(t.api('POST', '/continue', { payload: { ...payload, encrypt: true }, before: 'x' })); assert.equal(t.ai.requests.length, n);
  } finally { await t.stop(); }
});

test('slips with names, Bcc and the AI, replies from another address', async () => {
  const t = await demo(() => ({ json: { reply: 'Hello', openQuestions: [], sources: [], confidence: 'high', needsReply: true } }));
  try {
    const account = (await t.boot()).accounts[0]!, person = (name: string) => ({ name, address: `${name.split(' ')[0]!.toLowerCase()}@a.example` });
    const payload = { accountId: account.id, mode: 'new', to: [person('Anna Arndt'), person('Bert Berg')], cc: [], bcc: [], subject: 'Hi', html: '<p>Dear Anna Arndt,</p>', attachments: [], relatedMessageId: null, includeQuote: false, forwardAttachmentIds: [], importance: 'normal', requestReadReceipt: false };
    const found = async (more: object) => (await t.api('POST', '/check', { payload: { ...payload, ...more }, ai: false })).problems.join('\n') as string;
    assert.match(await found({ separately: true }), /names Anna Arndt/); assert.doesNotMatch(await found({}), /names Anna/);
    assert.match(await found({ html: '<p>Dear {name},</p>' }), /\{name\}/); assert.doesNotMatch(await found({ html: '<p>Dear {name},</p>', separately: true }), /placeholder/);
    const knows = (await t.api<MessageSummary[]>('GET', '/messages?view=inbox')).find((m) => /^Question/.test(m.subject))!, n = t.ai.requests.length;
    await t.api('POST', '/ai/compose', { accountId: account.id, prompt: 'Write a greeting', current: '', relatedMessageId: null, recipients: ['new@a.example'], hidden: [knows.from.address] }).catch(() => {});
    assert.ok(t.ai.requests.length > n); assert.doesNotMatch(JSON.stringify(t.ai.requests.slice(n)), new RegExp(knows.from.address));
  } finally { await t.stop(); }
});

test('people who are nearly always written to together', async () => {
  const t = await demo(() => ({ json: {} }));
  try {
    const account = (await t.boot()).accounts[0]!, sent = (await t.boot()).folders.find((f) => f.role === 'sent')!, a = (n: string) => ({ name: n, address: `${n}@t.example` });
    const put = (n: number, to: object[]) => t.sql(`INSERT INTO messages (account_id, folder_id, remote_id, message_id, in_reply_to, refs, thread_id, from_name, from_addr, to_json, cc_json, bcc_json, reply_to_json, subject, date, snippet, text, seen, flagged, answered, importance, has_attachments, headers) VALUES (?, ?, ?, ?, '', '', ?, '', ?, ?, '[]', '[]', '[]', 'x', ?, '', '', 1, 0, 0, 'normal', 0, '{}')`, account.id, sent.id, `tg${n}`, `<tg${n}@x>`, `tg${n}`, account.email, JSON.stringify(to), Date.now() - n * 1000);
    [[a('ann'), a('ben')], [a('ann'), a('ben'), a('cid')], [a('ann'), a('ben'), { name: '', address: account.email }], [a('ann')]].forEach((to, n) => put(n, to));
    const ask = async (...to: string[]) => (await t.api('POST', '/together', { accountId: account.id, to })).map((x: { name: string }) => x.name);
    assert.deepEqual(await ask('Ann@t.example'), ['ben']); assert.deepEqual(await ask('ann@t.example', 'ben@t.example'), []); assert.deepEqual(await ask('cid@t.example'), []);
  } finally { await t.stop(); }
});

test('the most important first', async () => {
  const t = await demo(() => ({ json: {} }));
  try {
    const rank = (m: MessageSummary) => (m.flagged ? 0 : m.answered ? 2 : m.importance === 'high' ? 0 : m.ai && m.ai.status !== 'skipped' ? { high: 0, normal: 1, low: 2 }[m.ai.priority ?? 'normal'] : 1);
    const list = await t.api<MessageSummary[]>('GET', '/messages?view=inbox&sort=important'), ranks = list.map(rank);
    assert.equal(list.length, (await t.api<MessageSummary[]>('GET', '/messages?view=inbox')).length);
    assert.deepEqual(ranks, [...ranks].sort()); assert.ok(new Set(ranks).size > 1);
  } finally { await t.stop(); }
});
