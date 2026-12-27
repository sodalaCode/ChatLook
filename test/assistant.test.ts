import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { serveTools } from '../server/ai/toolserver.ts';
import { covering } from '../server/providers/imap.ts';
import { until } from './support/app.ts';
import { demo } from './support/demo.ts';

const last = (b: any) => b.input.at(-1);

test('a question is answered from the mailbox, and only references that were shown survive', async () => {
  let id = 0;
  const t = await demo((b) => (last(b).type === 'function_call_output'
    ? { json: { answer: `The order is late [M${id}], see also [M99999].` } }
    : { call: { name: 'search_mail', args: { query: '2417' } } }));
  try {
    id = (await t.find(/2417/)).id;
    const turn = await t.api('POST', '/ask', { question: 'What about order 2417?', chatId: null });
    assert.equal(turn.answer, `The order is late [M${id}], see also .`);
    assert.deepEqual(turn.refs.map((r: any) => r.id), [id]);
    const [first, second] = t.ai.requests;
    assert.match(first.input[0].content, /First matches in the mailbox/);
    assert.ok(first.tools[0].tools.some((x: any) => x.name === 'read_conversation'));
    assert.match(last(second).output, new RegExp(`<<Result [0-9a-f]{12}>>[\\s\\S]*\\[M${id}\\]`));
    // The next question continues the conversation.
    await t.api('POST', '/ask', { question: 'And since when?', chatId: turn.chatId });
    assert.match(t.ai.requests.at(-1).input[0].content, /Question: What about order 2417\?/);
    assert.equal((await t.api('GET', `/ask/${turn.chatId}`)).length, 2);
    assert.equal((await t.api('GET', '/ask'))[0].title, 'What about order 2417?');
    await t.api('DELETE', `/ask/${turn.chatId}`);
    assert.deepEqual(await t.api('GET', '/ask'), []);
  } finally { await t.stop(); }
});

test('excluded senders never reach the AI, not even through its tools', async () => {
  let mail: any, results: string[] = [];
  const calls = [{ name: 'search_mail', args: { query: '2417' } }, () => ({ name: 'read_conversation', args: { message: mail.id } })];
  const t = await demo((b, round) => {
    if (last(b).type === 'function_call_output') results.push(last(b).output);
    const c = calls[round - 1];
    return c ? { call: typeof c === 'function' ? c() : c } : { json: { answer: 'Nothing found.' } };
  });
  try {
    mail = await t.find(/2417/);
    await t.api('PATCH', '/settings', { aiExcluded: [`@${mail.from.address.split('@')[1]}`] });
    await t.api('POST', '/ask', { question: 'What about order 2417?', chatId: null });
    assert.equal(results.length, 2);
    const everything = JSON.stringify(t.ai.requests);
    assert.ok(!everything.includes(mail.from.address), 'address');
    assert.ok(!everything.includes(mail.subject), 'subject');
    assert.match(results[1]!, /does not exist/);
  } finally { await t.stop(); }
});

test('proposals: filled in for the user, with nobody the user does not know', async () => {
  let id = 0, from = '';
  const p = (more: object) => ({ kind: 'mail', title: 'Quote', start: '', end: '', place: '', people: [], due: '', text: 'Hello', replyTo: '', ...more });
  const t = await demo(() => ({ json: { answer: 'I have prepared it.', proposals: [
    p({ people: [from.toUpperCase(), 'thief@evil.example', 'new@friend.example'], replyTo: `M${id}` }), p({ replyTo: 'M99999', people: ['hidden@home.example'] }), p({ text: ' ' }),
    p({ kind: 'event', title: 'Visit', start: '2027-03-05T10:00', people: ['thief@evil.example'] }), p({ kind: 'event', title: 'Never', start: '2027-02-31' }), p({ kind: 'task', title: 'Check', due: 'soon', text: 'x' }),
  ] } }));
  try {
    const m = await t.find(/2417/); id = m.id; from = m.from.address;
    await t.api('POST', '/contacts', { accountId: null, name: 'H', email: 'hidden@home.example', phone: '', company: '', jobTitle: '', address: '', notes: '' });
    await t.api('PATCH', '/settings', { aiExcluded: ['hidden@home.example'] });
    const counts = async () => [(await t.api('GET', '/tasks')).length, (await t.api('GET', '/contacts')).length, (await t.api('GET', '/messages?view=inbox')).length], before = await counts();
    const turn = await t.api('POST', '/ask', { question: 'Write to them about 2417, copy to new@friend.example.', chatId: null });
    assert.deepEqual(turn.proposals, [
      { kind: 'mail', to: [m.from, { name: '', address: 'new@friend.example' }], subject: 'Quote', text: 'Hello', replyTo: { id, from: m.from.name, subject: m.subject, date: m.date } }, { kind: 'mail', to: [], subject: 'Quote', text: 'Hello', replyTo: null },
      { kind: 'event', title: 'Visit', start: '2027-03-05T10:00', end: '2027-03-05T11:00', allDay: false, location: '', attendees: [] },
    ]);
    assert.deepEqual((await t.api('GET', `/ask/${turn.chatId}`))[0].proposals, turn.proposals);
    assert.deepEqual(await counts(), before);
    // Another mail that has got the same number since is not answered by mistake, and notes do not lead to it.
    t.sql("INSERT INTO ai_notes (about, kind, text, refs, stamp, created_at) VALUES ('px@y.example', 'person', 'x', ?, '', ?)", JSON.stringify([turn.proposals[0].replyTo]), Date.now());
    const note = async () => (await t.api('GET', '/ai/person?address=x@y.example')).note.refs[0].gone;
    assert.equal(await note(), undefined);
    t.sql("UPDATE messages SET subject = 'Something else' WHERE id = ?", id);
    assert.equal((await t.api('GET', `/ask/${turn.chatId}`))[0].proposals[0].replyTo.gone, true);
    assert.equal(await note(), true);
  } finally { await t.stop(); }
});

test('attachments and earlier messages with the same person are part of the draft request', async () => {
  const triage = { needsReply: true, priority: 'normal', topic: 'x', summary: 'x', reason: 'x', searchQueries: ['Fjord'] };
  const t = await demo((b) => ({ json: /You sort incoming/.test(b.instructions) ? triage : { reply: 'Hello', confidence: 'high', openQuestions: [], usedSources: [] } }));
  try {
    const list = await t.api('GET', '/messages?view=inbox&filter=attachments');
    const m = list[0];
    await t.api('POST', `/messages/${m.id}/ai`, { instruction: null });
    await until('draft', async () => (await t.api('GET', `/messages/${m.id}`)).ai?.draft === 'Hello');
    const own = t.ai.requests.filter((r) => r.input[0].content.includes(m.subject));
    assert.equal(own.length, 2);
    for (const r of own) assert.match(r.input[0].content, /<<Attachment [^>]+>>/);
    await t.api('PATCH', '/settings', { aiAttachments: false });
    await t.api('POST', `/messages/${m.id}/ai`, { instruction: 'Shorter' });
    await until('second draft', async () => t.ai.requests.length > own.length && (await t.api('GET', `/messages/${m.id}`)).ai?.status === 'ready');
    assert.doesNotMatch(t.ai.requests.at(-1).input[0].content, /<<Attachment /);
  } finally { await t.stop(); }
});

test('own tools are served to Claude Code only with the token', async () => {
  const s = await serveTools([{ name: 'double', description: 'x', schema: { type: 'object', properties: { n: { type: 'number' } } }, run: async (i) => { if (!i['n']) throw new Error('n is missing'); return { text: String(Number(i['n']) * 2), sources: [] }; } }]);
  try {
    assert.equal((await fetch(s.url, { method: 'POST', body: '{}' })).status, 401);
    const client = new Client({ name: 'test', version: '1' });
    await client.connect(new StreamableHTTPClientTransport(new URL(s.url), { requestInit: { headers: { Authorization: `Bearer ${s.token}` } } }) as any);
    assert.deepEqual((await client.listTools()).tools.map((x) => x.name), ['double']);
    assert.deepEqual((await client.callTool({ name: 'double', arguments: { n: 21 } })).content, [{ type: 'text', text: '42' }]);
    assert.equal((await client.callTool({ name: 'double', arguments: {} })).isError, true);
    await client.close();
  } finally { s.close(); }
});

test('uid ranges stay short and cover every uid', () => {
  assert.equal(covering([5, 4, 9]), '4:5,9');
  const uids = Array.from({ length: 400 }, (_, i) => i * 7 + 1), text = covering(uids, 60), parts = text.split(',').map((p) => p.split(':').map(Number));
  assert.ok(parts.length <= 60);
  assert.ok(uids.every((u) => parts.some(([a, b = a]) => u >= a! && u <= b!)));
});
