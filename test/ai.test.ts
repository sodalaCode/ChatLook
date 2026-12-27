import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { z } from 'zod';
import { app, until } from './support/app.ts';
import { fakeOpenAi } from './support/openai.ts';
import { findClaude } from '../server/ai/claude.ts';

const triage = { needsReply: true, priority: 'high', topic: 'Lieferung', summary: 'Fragt nach der Lieferzeit.', reason: 'Frage', searchQueries: ['Lieferzeiten Fjord'] };
const draft = { reply: 'Guten Tag,\n\n6 bis 8 Wochen.', confidence: 'high', openQuestions: [], usedSources: ['Q1'] };
const isTriage = (b: { instructions: string }) => /sortierst eingehende/.test(b.instructions);

async function demo(answer: Parameters<typeof fakeOpenAi>[0]) {
  const ai = await fakeOpenAi(answer);
  const pages: string[] = [];
  // The "browser": follows the sign-in to the app's own loopback address.
  // Signing in is off in the demo, so only its mailbox is used.
  const filled = await app({ demo: true });
  await filled.close();
  const a = await app({ dataDir: filled.dataDir, chatgpt: { issuer: ai.base, apiBase: `${ai.base}/v1` }, openExternal: (url) => void fetch(url).then(async (r) => { pages.push(await r.text()); }) });
  const login = async () => {
    await a.api('POST', '/ai/chatgpt/login');
    return until('Anmeldung', async () => (await a.api('GET', '/ai/status')).connections.find((c: any) => c.provider === 'chatgpt' && c.state === 'connected'));
  };
  const mail = (await a.api('GET', '/messages?view=inbox')).find((m: any) => /2417/.test(m.subject));
  const ready = (id = mail.id) => until('Entwurf', async () => { const m = await a.api('GET', `/messages/${id}`); return !m.ai?.isExample && ['ready', 'error'].includes(m.ai?.status) && m.ai; });
  return { ...a, ai, pages, login, mail, ready, stop: async () => { await a.stop(); ai.close(); } };
}

test('ChatGPT: Anmeldung, Entwurf mit Quelle, Nachbesserung, abgelaufenes Token', async () => {
  const t = await demo((b) => ({ json: isTriage(b) ? triage : draft }));
  try {
    const c = await t.login();
    assert.equal(c.account, 'anna@chat.test');
    assert.deepEqual(c.models, [{ id: 'gpt-test', name: 'GPT Test' }]);
    await t.api('PATCH', '/settings', { aiEnabled: true });
    await t.api('POST', `/messages/${t.mail.id}/ai`, { instruction: null });
    const r = await t.ready();
    assert.equal(r.draft, draft.reply);
    assert.equal(r.priority, 'high');
    assert.equal(r.sources.length, 1);
    const [first, second] = t.ai.requests;
    assert.equal(first.store, false);
    assert.match(first.input[0].content, /<<E-Mail [0-9a-f]{12}>>/);
    assert.match(second.input[0].content, /Auszüge aus der Wissensdatenbank/);
    // Refining keeps the previous draft and skips the triage.
    t.ai.invalidate(); // the token is refreshed once and the request repeated
    const before = t.ai.requests.length;
    await t.api('POST', `/messages/${t.mail.id}/ai`, { instruction: 'Kürzer bitte' });
    await until('Nachbesserung', async () => t.ai.requests.length > before && (await t.api('GET', `/messages/${t.mail.id}`)).ai.status === 'ready');
    assert.equal(t.ai.requests.length, before + 1);
    assert.match(t.ai.requests.at(-1).input[0].content, /Kürzer bitte/);
    assert.equal(t.ai.tokens.at(-1)!.get('grant_type'), 'refresh_token');
    // Nothing secret in readable form on disk.
    assert.ok(!readFileSync(join(t.dataDir, 'chatlook.db')).includes('chatgptSession"'));
  } finally { await t.stop(); }
});

test('ChatGPT: nicht unterstützte Funktionen werden weggelassen, Limit pausiert statt zu scheitern', async () => {
  let limit = false;
  const t = await demo((b) => {
    if (limit) return { status: 429, code: 'subscription_sharing_usage_limit_exceeded' };
    if (b.text) return { status: 400, code: 'subscription_sharing_unsupported_capability', param: 'text.format' };
    return { json: isTriage(b) ? triage : draft };
  });
  try {
    await t.login();
    await t.api('PATCH', '/settings', { aiEnabled: true });
    await t.api('POST', `/messages/${t.mail.id}/ai`, { instruction: null });
    assert.equal((await t.ready()).draft, draft.reply);
    limit = true;
    await t.api('POST', `/messages/${t.mail.id}/ai`, { instruction: 'Noch einmal' });
    const reason = await until('Pause', async () => (await t.api('GET', '/ai/status')).pauseReason);
    assert.match(reason, /Nutzungslimit/);
    assert.equal((await t.api('GET', `/messages/${t.mail.id}`)).ai.status, 'queued');
  } finally { await t.stop(); }
});

test('ChatGPT: abgelehnte Plan-Nutzung lässt sich später freigeben', async () => {
  const t = await demo(() => ({ json: triage }));
  try {
    t.ai.decline(true);
    await t.api('POST', '/ai/chatgpt/login');
    const c = await until('Hinweis', async () => (await t.api('GET', '/ai/status')).connections.find((x: any) => x.provider === 'chatgpt' && x.error));
    assert.equal(c.state, 'disconnected');
    assert.match(c.error, /nicht freigegeben/);
    t.ai.decline(false);
    await t.login();
    const [first, second] = t.ai.authorize;
    assert.deepEqual([first!.get('client_id'), first!.get('prompt')], ['dynamic_agent_client', null]);
    assert.deepEqual([second!.get('client_id'), second!.get('prompt'), second!.get('agent_name_hint')], ['app_issued', 'consent', null]);
  } finally { await t.stop(); }
});

test('ChatGPT: eine Ablehnung nennt den Grund, der nächste Versuch gelingt', async () => {
  const t = await demo(() => ({ json: triage }));
  const cli = join(mkdtempSync(join(tmpdir(), 'cl-cli-')), 'claude'), before = process.env.CHATLOOK_CLAUDE_PATH;
  writeFileSync(cli, '#!/bin/sh\necho \'{"loggedIn":false}\'\n'); chmodSync(cli, 0o755);
  process.env.CHATLOOK_CLAUDE_PATH = cli;
  const chatgpt = async () => (await t.api('GET', '/ai/status')).connections.find((x: any) => x.provider === 'chatgpt');
  try {
    await t.api('PATCH', '/settings', { aiProvider: 'claude' });
    t.ai.refuse({ error: 'access_denied', error_description: 'Workspace <b>policy</b>' });
    await t.api('POST', '/ai/chatgpt/login');
    const c = await until('Hinweis', async () => { const x = await chatgpt(); return x.error && x; });
    assert.match(c.error, /access_denied, „Workspace <b>policy<\/b>“/);
    await until('Seite', async () => t.pages.length);
    assert.match(t.pages[0]!, /Anmeldung nicht abgeschlossen/);
    assert.match(t.pages[0]!, /&lt;b&gt;policy/);
    t.ai.refuse(null);
    await t.login();
    const [first, second] = t.ai.authorize;
    assert.equal(first!.get('ext_agent_host_id'), second!.get('ext_agent_host_id'));
    // Claude is not signed in here, so the service that now works is used.
    await until('Auswahl', async () => (await t.api('GET', '/bootstrap')).settings.aiProvider === 'chatgpt');
  } finally {
    if (before === undefined) delete process.env.CHATLOOK_CLAUDE_PATH; else process.env.CHATLOOK_CLAUDE_PATH = before;
    await t.stop();
  }
});

test('Claude Code wird unter Windows auch bei npm und WinGet gefunden', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cl-win-'));
  const npm = join(dir, 'npm', 'node_modules', '@anthropic-ai', 'claude-code', 'bin'), winget = join(dir, 'Microsoft', 'WinGet', 'Links');
  for (const [folder, env] of [[npm, { APPDATA: dir }], [winget, { LOCALAPPDATA: dir }], [npm, { PATH: join(dir, 'npm') }]] as const) {
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, 'claude.exe'), '');
    assert.equal(findClaude(env, true), join(folder, 'claude.exe'));
  }
});

test('Ausgeschlossene Absender gehen nie an die KI', async () => {
  const t = await demo(() => ({ json: triage }));
  try {
    await t.login();
    await t.api('PATCH', '/settings', { aiEnabled: true, aiExcluded: ['@hotel-seeblick.example'] });
    await assert.rejects(t.api('POST', `/messages/${t.mail.id}/ai`, { instruction: null }), /ausgeschlossen/);
    assert.equal(t.ai.requests.length, 0);
  } finally { await t.stop(); }
});

test('MCP: nur freigegebene Werkzeuge, Token im Kopf, Ergebnis als Quelle', async () => {
  const seen: string[] = [];
  const http = createServer((req, res) => void (async () => {
    if (req.headers.authorization !== 'Bearer geheim') return void res.writeHead(401).end();
    const mcp = new McpServer({ name: 'wiki', version: '1' });
    mcp.registerTool('suche', { description: 'Sucht im Wiki', inputSchema: { q: z.string() }, annotations: { readOnlyHint: true } }, ({ q }) => { seen.push(q); return { content: [{ type: 'text', text: 'Fjord: 7 Wochen' }] }; });
    mcp.registerTool('loeschen', { description: 'Löscht', inputSchema: { q: z.string() } }, () => { seen.push('GELÖSCHT'); return { content: [] }; });
    const tr = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    await mcp.connect(tr as never); await tr.handleRequest(req, res);
  })());
  await new Promise<void>((ok) => http.listen(0, '127.0.0.1', ok));
  const t = await demo((b) => {
    if (isTriage(b)) return { json: triage };
    const done = b.input.some((i: any) => i.type === 'function_call_output');
    return done ? { json: { ...draft, usedSources: [] } } : { call: { name: 'wiki_suche', args: { q: 'Fjord' } } };
  });
  try {
    await t.login();
    const server = { id: 'wiki', label: 'Wiki', url: `http://127.0.0.1:${(http.address() as AddressInfo).port}/mcp`, enabled: true, allowedTools: ['suche'] };
    await t.api('PATCH', '/settings', { aiEnabled: true, mcpServers: [server], mcpTokens: { wiki: 'geheim' } });
    assert.deepEqual((await t.api('GET', '/ai/mcp/wiki/tools')).map((x: any) => [x.name, x.readOnly]), [['suche', true], ['loeschen', false]]);
    assert.ok(!JSON.stringify(await t.boot()).includes('geheim'));
    await t.api('POST', `/messages/${t.mail.id}/ai`, { instruction: null });
    const r = await t.ready();
    assert.deepEqual(r.sources.map((s: any) => [s.kind, s.title, s.snippet]), [['mcp', 'Wiki', 'Fjord: 7 Wochen']]);
    assert.deepEqual(seen, ['Fjord']);
    assert.ok(t.ai.requests.every((b) => !/loeschen/.test(JSON.stringify(b.tools ?? []))));
  } finally { await t.stop(); http.closeAllConnections(); http.close(); }
});

test('Claude: läuft über Claude Code, Mailtext nur über stdin, keine API-Schlüssel', { skip: process.platform === 'win32' }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'claude-')), log = join(dir, 'log');
  writeFileSync(join(dir, 'claude'), `#!/usr/bin/env node
const fs = require('fs'), args = process.argv.slice(2);
if (args[0] === 'auth') { console.log(JSON.stringify({ loggedIn: true, email: 'anna@claude.test', subscriptionType: 'pro' })); process.exit(0); }
const stdin = fs.readFileSync(0, 'utf8');
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ args, stdin, key: process.env.ANTHROPIC_API_KEY ?? null }) + '\\n');
const triage = args[args.indexOf('--effort') + 1] === 'low';
console.log(JSON.stringify({ type: 'system', subtype: 'init', tools: [] }));
console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, structured_output: triage ? ${JSON.stringify(triage)} : ${JSON.stringify(draft)}, usage: { input_tokens: 3, output_tokens: 2 } }));
`);
  chmodSync(join(dir, 'claude'), 0o755);
  process.env.CHATLOOK_CLAUDE_PATH = join(dir, 'claude');
  process.env.ANTHROPIC_API_KEY = 'darf-nicht-durch';
  const t = await demo(() => ({ json: {} }));
  try {
    await t.api('PATCH', '/settings', { aiEnabled: true, aiProvider: 'claude' });
    const c = (await t.api('GET', '/ai/status')).connections.find((x: any) => x.provider === 'claude');
    assert.deepEqual([c.state, c.account, c.plan], ['connected', 'anna@claude.test', 'pro']);
    await t.api('POST', `/messages/${t.mail.id}/ai`, { instruction: null });
    assert.equal((await t.ready()).draft, draft.reply);
    const runs = readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.equal(runs.length, 2);
    for (const r of runs) {
      assert.equal(r.key, null);
      assert.match(r.stdin, /2417/);
      assert.ok(!r.args.join(' ').includes('2417'));
      assert.equal(r.args[r.args.indexOf('--tools') + 1], '');
    }
  } finally { delete process.env.CHATLOOK_CLAUDE_PATH; delete process.env.ANTHROPIC_API_KEY; await t.stop(); }
});
