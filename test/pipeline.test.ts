import assert from 'node:assert/strict';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { join } from 'node:path';
import { test } from 'node:test';
import { dayOf } from '../server/ai/followups.ts';
import { until } from './support/app.ts';
import { demo } from './support/demo.ts';

const triage = { needsReply: true, priority: 'normal', topic: 'T', summary: 'S', reason: 'r', warning: '', searchQueries: [], topics: [], events: [], tasks: [], contact: { phone: '', company: '', jobTitle: '', address: '' }, folder: '' };
type Kind = 'triage' | 'draft';
const COPIED = 'account_id, folder_id, from_name, from_addr, to_json, cc_json, bcc_json, reply_to_json, snippet, text, html, seen, flagged, answered, importance, has_attachments, ics, headers, bulk, in_reply_to, refs';

/** The mailbox of the demo with a simulated AI. `hook` runs while the AI is at work and may answer in its place. */
async function setup() {
  const at: { hook: (kind: Kind) => object | void } = { hook: () => {} };
  let n = 0;
  const t = await demo((b) => {
    const kind: Kind = /You sort incoming/.test(b.instructions) ? 'triage' : 'draft';
    return (at.hook(kind) as { json: object } | undefined) ?? { json: kind === 'triage' ? triage : { reply: `Draft ${++n}`, confidence: 'high', openQuestions: [], usedSources: [] } };
  });
  const db = new DatabaseSync(join(t.dataDir, 'chatlook.db'), { timeout: 5_000 });
  const run = (sql: string, ...values: SQLInputValue[]) => Number(db.prepare(sql).run(...values).lastInsertRowid);
  const mail = await t.find(/2417/), url = `/messages/${mail.id}/ai`;
  const state = (id: number = mail.id) => db.prepare('SELECT status, draft, error, reason FROM ai WHERE message_id = ?').get(id) as { status: string; draft: string; error: string | null; reason: string | null } | undefined;
  const settled = (id: number = mail.id) => until('the AI', async () => { const s = state(id); return s && !['queued', 'triaging', 'drafting'].includes(s.status) ? s : null; });
  const copy = (key: string, thread: string, date: number, set: Record<string, SQLInputValue> = {}) => {
    const id = run(`INSERT INTO messages (${COPIED}, remote_id, message_id, subject, date, thread_id) SELECT ${COPIED}, ?, ?, subject, ?, ? FROM messages WHERE id = ?`, key, `<${key}@x>`, date, thread, mail.id);
    for (const [k, v] of Object.entries(set)) run(`UPDATE messages SET ${k} = ? WHERE id = ?`, v, id);
    return id;
  };
  return { ...t, at, run, mail, url, state, settled, copy, stop: async () => { db.close(); await t.stop(); } };
}

test('nobody who is excluded gets to the AI, on no way into the pipeline', async () => {
  const t = await setup(), { mail, url } = t;
  const compose = (more: object) => t.api('POST', '/ai/compose', { accountId: mail.accountId, prompt: 'Shorter', current: 'Confidential', relatedMessageId: null, recipients: [], ...more });
  const count = () => t.ai.requests.length, before = count();
  try {
    t.run('UPDATE messages SET no_ai = 1 WHERE id = ?', mail.id);
    await assert.rejects(t.api('POST', url, { instruction: null }), /rule/);
    await assert.rejects(t.api('POST', url, { instruction: null, sortOnly: true }), /rule/);
    await assert.rejects(compose({ relatedMessageId: mail.id }), /rule/);
    t.run('UPDATE messages SET no_ai = 0, cc_json = ? WHERE id = ?', JSON.stringify([{ name: '', address: 'secret@law.example' }]), mail.id);
    await t.api('PATCH', '/settings', { aiExcluded: ['@law.example'] });
    await assert.rejects(t.api('POST', url, { instruction: null }), /excluded/);
    await assert.rejects(compose({ relatedMessageId: mail.id }), /excluded/);
    await assert.rejects(compose({ recipients: ['a@b.example', 'Secret@law.example'] }), /excluded/);
    await assert.rejects(compose({ encrypt: true }), /Encrypted/);
    assert.equal(count(), before);
    await compose({ recipients: ['a@b.example'] });
    assert.equal(count(), before + 1);
    // Excluded while it was waiting.
    await t.api('PATCH', '/settings', { aiExcluded: [] });
    t.at.hook = () => ({ status: 429, code: 'subscription_sharing_usage_limit_exceeded' });
    await t.api('POST', url, { instruction: null });
    await until('pause', async () => t.state()?.status === 'queued' && t.state()?.error);
    t.at.hook = () => {};
    const paused = count();
    await t.api('PATCH', '/settings', { aiExcluded: [mail.from.address] });
    await t.api('PATCH', '/settings', { aiEnabled: true }); // tries again at once
    const s = await t.settled();
    assert.equal(s.status, 'skipped'); assert.match(s.reason!, /excluded/);
    assert.equal(count(), paused);
  } finally { await t.stop(); }
});

test('a draft sees only the part of the conversation that the other person knows', async () => {
  const t = await setup(), now = Date.now() - 86_400_000;
  try {
    t.copy('a', 'T1', now, { text: 'First question of the customer' });
    t.copy('b', 'T1', now + 1, { from_addr: 'colleague@inside.example', to_json: JSON.stringify([{ name: '', address: 'me@inside.example' }]), text: 'Our floor price is 40' });
    t.copy('c', 'T1', now + 2, { from_addr: 'colleague@inside.example', cc_json: JSON.stringify([{ name: '', address: t.mail.from.address.toUpperCase() }]), text: 'Copied to the customer' });
    const last = t.copy('d', 'T1', now + 3);
    await t.api('POST', `/messages/${last}/ai`, { instruction: null });
    assert.equal((await t.settled(last)).status, 'ready');
    const sent = JSON.stringify(t.ai.requests);
    assert.match(sent, /First question of the customer/); assert.match(sent, /Copied to the customer/);
    assert.doesNotMatch(sent, /floor price/);
  } finally { await t.stop(); }
});

test('a wish that fails leaves the draft as the user has written it', async () => {
  const t = await setup();
  try {
    await t.api('POST', t.url, { instruction: null });
    await t.settled();
    await t.api('PATCH', t.url, { draft: 'My own words' });
    t.at.hook = () => ({ status: 400, code: 'bad' });
    await t.api('POST', t.url, { instruction: 'Shorter' });
    const s = await t.settled();
    assert.deepEqual([s.status, s.draft], ['ready', 'My own words']); assert.ok(s.error);
    t.at.hook = () => {};
    await t.api('POST', t.url, { instruction: 'Shorter' });
    const better = await t.settled();
    assert.deepEqual([better.status, better.error], ['ready', null]); assert.match(better.draft, /^Draft/);
  } finally { await t.stop(); }
});

test('no draft for a message that was answered, discarded or deleted while the AI was at work', async () => {
  const t = await setup();
  try {
    for (const when of ['triage', 'draft'] as const) {
      t.at.hook = (kind) => { if (kind === when) t.run(`UPDATE ai SET status = 'discarded' WHERE message_id = ?`, t.mail.id); };
      const before = t.ai.requests.length;
      await t.api('POST', t.url, { instruction: null });
      await until('the AI', async () => t.state()!.status === 'discarded' && t.ai.requests.length > before);
      await new Promise((ok) => setTimeout(ok, 300));
      assert.equal(t.state()!.status, 'discarded', when);
      assert.equal(t.ai.requests.length - before, when === 'triage' ? 1 : 2);
    }
    // The number of the deleted message goes to the next one.
    const old = t.copy('old', 'T2', Date.now() - 5_000); let fresh = 0;
    t.at.hook = (kind) => { if (kind === 'triage' && !fresh) { t.run('DELETE FROM messages WHERE id = ?', old); fresh = t.copy('new', 'T3', Date.now(), { subject: 'Another' }); t.run(`INSERT INTO ai (message_id, status, updated_at) VALUES (?, 'triaging', 0)`, fresh); } };
    await t.api('POST', `/messages/${old}/ai`, { instruction: null });
    await until('new message', async () => fresh);
    await new Promise((ok) => setTimeout(ok, 300));
    assert.equal(fresh, old); assert.ok(!t.state(fresh)!.draft);
  } finally { await t.stop(); }
});

test('what is due today is not reminded of at once', () => {
  const at = (s: string) => new Date(s).getTime(), iso = (ms: number | null) => new Date(ms!).toLocaleString('sv-SE').slice(0, 16);
  assert.equal(iso(dayOf('2027-03-02', at('2027-03-02T06:00'))), '2027-03-02 09:00');
  assert.equal(iso(dayOf('2027-03-02', at('2027-03-02T14:00'))), '2027-03-02 17:00');
  assert.equal(iso(dayOf('2027-03-05', at('2027-03-05T18:00'))), '2027-03-08 09:00');
  assert.equal(iso(dayOf('2027-03-09', at('2027-03-02T14:00'))), '2027-03-09 09:00');
  assert.equal(dayOf('soon', 0), null);
});

test('the opinion on a suspicious message: real targets of the links, and quick for a crafted one', async () => {
  const t = await setup(), url = `/messages/${t.mail.id}/check`;
  try {
    t.at.hook = () => ({ json: { answer: 'Be careful.' } });
    t.run('UPDATE messages SET html = ? WHERE id = ?', '<p><a class="b" href="https://evil.example/login"><b>Your</b> bank</a></p>', t.mail.id);
    assert.equal((await t.api('POST', url)).text, 'Be careful.');
    assert.match(t.ai.requests.at(-1).input[0].content, /“Your bank” leads to https:\/\/evil\.example\/login/);
    for (const part of ['<a href="x', '<a href="x" ', '<a x href="']) {
      t.run('UPDATE messages SET html = ? WHERE id = ?', part.repeat(30_000), t.mail.id);
      const from = performance.now();
      await t.api('POST', url);
      assert.ok(performance.now() - from < 2_500, part);
    }
    await t.api('PATCH', '/settings', { aiExcluded: [t.mail.from.address] });
    await assert.rejects(t.api('POST', url), /excluded/);
  } finally { await t.stop(); }
});

test('what matters to the user stands outside the message and only when something is written there', async () => {
  const t = await setup();
  const sent = async () => { const n = t.ai.requests.length; await t.api('POST', t.url, { instruction: null, sortOnly: true }); await until('the AI', async () => t.ai.requests.length > n); await t.settled(); return JSON.stringify(t.ai.requests[n]); };
  try {
    assert.doesNotMatch(await sent(), /What matters to the mailbox owner, in/);
    await t.api('PATCH', '/settings', { aiImportant: 'Everything about the trade fair' });
    const s = await sent(); assert.match(s, /in their own words: Everything about the trade fair/); assert.ok(s.indexOf('trade fair') < s.indexOf('<<'+ s.split('<<')[2]!.slice(0, 5)));
    await assert.rejects(t.api('PATCH', '/settings', { aiImportant: 'x'.repeat(2_001) }));
  } finally { await t.stop(); }
});
