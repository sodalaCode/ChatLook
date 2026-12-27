import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ComposePayload, MessageFull, Today } from '../shared/types.ts';
import { app, until } from './support/app.ts';
import { demo } from './support/demo.ts';

const day = (n: number) => new Date(Date.now() + n * 86_400_000).toLocaleDateString('sv-SE');
const sorted = { needsReply: false, priority: 'high', topic: 'x', summary: 'Short', reason: 'x', searchQueries: [] };
const nobody = { phone: '', company: '', jobTitle: '', address: '' };
const payload = (accountId: number, to: string, more: Partial<ComposePayload> = {}): ComposePayload => ({
  accountId, mode: 'new', to: [{ name: '', address: to }], cc: [], bcc: [], subject: 'Samples', html: '<p>Could you send me the samples by Friday?</p>', relatedMessageId: null, includeQuote: false,
  forwardAttachmentIds: [], attachments: [], importance: 'normal', requestReadReceipt: false, ...more,
});

test('suggestions: checked, offered once, and only what makes sense', async () => {
  let more: object = {};
  const t = await demo(() => ({ json: { ...sorted, ...more } }));
  const run = async (id: number) => { await t.api('POST', `/messages/${id}/ai`, { instruction: null, sortOnly: true }); return until('sorted', async () => { const m = await t.api<MessageFull>('GET', `/messages/${id}`); return m.ai?.status === 'not-needed' && m.ai.summary === 'Short' ? m : null; }); };
  try {
    const m = await t.find(/School internship/);
    more = {
      events: [{ title: 'Interview', start: `${day(3)}T09:30`, end: `${day(3)}T08:00`, location: ' Office ' }, { title: 'Over', start: day(-3), end: '', location: '' }, { title: 'Nonsense', start: '2030-02-31', end: '', location: '' }],
      tasks: [{ title: 'Ask the workshop', due: 'soon' }], contact: { ...nobody, phone: '+49 30 23125 064' }, folder: 'Projects',
    };
    const { suggestions } = await run(m.id);
    assert.deepEqual(suggestions.map(({ id: _id, messageId: _m, ...s }) => s), [
      { kind: 'event', title: 'Interview', start: `${day(3)}T09:30`, end: null, location: 'Office' }, { kind: 'task', title: 'Ask the workshop', due: null },
      { kind: 'contact', name: 'Lea Hoffmann', email: 'lea.hoffmann@mail.example', phone: '+49 30 23125 064', company: '', jobTitle: '', address: '' },
      { kind: 'folder', folderId: (await t.boot()).folders.find((f) => f.name === 'Projects')!.id, path: 'Projects' },
    ]);
    assert.match(t.ai.requests[0].input[0].content, /Folders:\nProjects/);
    assert.deepEqual((await t.api('GET', '/calendar?from=0&to=9999999999999')).filter((e: any) => e.title === 'Interview'), [], 'nothing happens by itself');
    await t.api('POST', `/suggestions/${suggestions[1]!.id}`, { state: 'dismissed' });
    assert.deepEqual((await run(m.id)).suggestions.map((s) => s.kind), ['event', 'contact', 'folder']);
    // Missing extras do not spoil the sorting, and known people are not offered as contacts.
    more = { events: 'none' };
    assert.deepEqual((await run(m.id)).suggestions, []);
    const known = await t.find(/Question about quote/);
    more = { contact: { ...nobody, phone: '1' } };
    assert.deepEqual((await run(known.id)).suggestions, []);
  } finally { await t.stop(); }
});

test('open matters: from sent mail, reminder by choice, gone once answered', async () => {
  let answer: object = { waitingFor: 'the samples', replyBy: day(4), promise: 'send the plan', promiseBy: '' };
  const t = await demo((b) => ({ json: /has just sent/.test(b.instructions) ? answer : { reply: 'Hello', confidence: 'high', openQuestions: [], usedSources: [] } }), { aiAuto: true, undoSeconds: 0 });
  const list = async () => (await t.api<Today>('GET', '/today')).followUps;
  try {
    const id = (await t.boot()).accounts[0]!.id;
    const before = (await list()).length;
    assert.equal(before, 2);
    await t.api('POST', '/send', { payload: payload(id, 'new@partner.example'), sendAt: null, draftId: null });
    await until('noted', async () => (await list()).length === before + 2);
    const mine = (await list()).filter((f) => f.person === 'new@partner.example');
    assert.deepEqual(mine.map((f) => [f.kind, f.text, f.due && new Date(f.due).toLocaleDateString('sv-SE')]), [['waiting', 'the samples', day(4)], ['promise', 'send the plan', null]]);
    assert.equal((await t.api<MessageFull>('GET', `/messages/${mine[0]!.messageId}`)).subject, 'Samples');
    await t.api('POST', `/follow-ups/${mine[1]!.id}`, { state: 'done' });
    await t.api('POST', `/follow-ups/${mine[0]!.id}`, { days: 30 });
    assert.ok((await list()).find((f) => f.id === mine[0]!.id)!.due! > Date.now() + 25 * 86_400_000);

    // Chosen by the user: the AI is not asked. Excluded recipients are not read either.
    const asked = t.ai.requests.length;
    await t.api('POST', '/send', { payload: payload(id, 'chosen@partner.example', { remindDays: 3 }), sendAt: null, draftId: null });
    await until('by choice', async () => (await list()).some((f) => f.person === 'chosen@partner.example' && f.kind === 'waiting'));
    await t.api('PATCH', '/settings', { aiExcluded: ['secret.example'] });
    await t.api('POST', '/send', { payload: payload(id, 'x@secret.example'), sendAt: null, draftId: null });
    await until('sent', async () => (await t.api('GET', '/outbox')).length === 0);
    await new Promise((ok) => setTimeout(ok, 300));
    assert.equal(t.ai.requests.length, asked);
  } finally { await t.stop(); }
});

test('the day: what is due, and a summary only on request', async () => {
  let id = 0;
  const t = await demo(() => ({ json: { answer: `Answer the hotel first [M${id}]. [M99999]` } }));
  try {
    id = (await t.find(/Question about quote/)).id;
    const d = await t.api<Today>('GET', '/today');
    assert.equal(d.brief, null);
    assert.ok(d.important.some((m) => m.id === id));
    assert.deepEqual(d.suggestions.map((s) => s.kind).sort(), ['event', 'task', 'task']);
    assert.equal(t.ai.requests.length, 0);
    const b = await t.api('POST', '/today/brief');
    assert.deepEqual([b.text, b.refs.map((r: any) => r.id)], [`Answer the hotel first [M${id}]. `, [id]]);
    assert.deepEqual((await t.api<Today>('GET', '/today')).brief, b);
    await t.api('PATCH', '/settings', { aiExcluded: ['@lakeview-hotel.example', '@brandt-timber.example'] });
    await t.api('POST', '/today/brief');
    assert.doesNotMatch(t.ai.requests.at(-1).input[0].content, /@lakeview-hotel|@brandt-timber|Brandt Timber: /);
  } finally { await t.stop(); }
});

test('the overview in the morning: only with a time in the settings, and once a day', async () => {
  const t = await demo(() => ({ json: { answer: 'A quiet day.' } }));
  const again = () => app({ dataDir: t.dataDir, chatgpt: { issuer: t.ai.base, apiBase: `${t.ai.base}/v1` } });
  await t.close();
  let a = await again();
  try {
    assert.equal((await a.api<Today>('GET', '/today')).brief, null);
    for (const at of ['23:59:00', '8']) await assert.rejects(a.api('PATCH', '/settings', { aiBriefAt: at }));
    await a.api('PATCH', '/settings', { aiBriefAt: '00:00' });
    await a.close();
    a = await again();
    assert.equal((await until('overview', async () => (await a.api<Today>('GET', '/today')).brief)).text, 'A quiet day.');
    const count = t.ai.requests.length;
    await a.close();
    a = await again();
    await new Promise((ok) => setTimeout(ok, 300));
    assert.equal(t.ai.requests.length, count);
  } finally { await a.stop(); t.ai.close(); }
});
