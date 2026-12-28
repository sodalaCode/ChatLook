import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { test } from 'node:test';
import pkg from '../package.json' with { type: 'json' };
import { VERSION } from '../server/app.ts';
import { isNewer, type UpdateInstaller } from '../server/update.ts';
import { app, until } from './support/app.ts';

const FILE = Buffer.alloc(300_000, 'new');
const sha = (b: Buffer) => `sha256:${createHash('sha256').update(b).digest('hex')}`;

/** Stand-in for api.github.com and, on another origin, the file storage it redirects to. */
async function fakeGitHub() {
  const g = { tag: 'v99.0.0', digest: sha(FILE) as string | null, key: '', body: FILE, status: 0, seen: [] as string[], base: '', close: () => {} };
  const listen = async (s: ReturnType<typeof createServer>) => { await new Promise<void>((ok) => s.listen(0, '127.0.0.1', ok)); return `http://127.0.0.1:${(s.address() as AddressInfo).port}`; };
  const storage = createServer((req, res) => { g.seen.push(`storage ${req.headers.authorization ?? '-'}`); res.end(g.body); });
  const files = await listen(storage);
  const api = createServer((req, res) => {
    g.seen.push(`${req.url} ${req.headers.authorization ?? '-'}`);
    if (g.status) return void res.writeHead(g.status, { 'x-ratelimit-remaining': '0' }).end('{}');
    if (g.key && req.headers.authorization !== `Bearer ${g.key}`) return void res.writeHead(404).end('{}');
    if (req.url !== '/repos/sodalaCode/ChatLook/releases/latest') return void res.writeHead(302, { location: `${files}/file` }).end();
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ tag_name: g.tag, assets: [{ name: `ChatLook-${g.tag.slice(1)}-test.bin`, size: FILE.length, digest: g.digest, url: `${g.base}/asset/1`, browser_download_url: `${g.base}/download/1` }] }));
  });
  g.base = await listen(api);
  g.close = () => { for (const s of [api, storage]) { s.closeAllConnections(); s.close(); } };
  return g;
}
async function setup(installer: Partial<UpdateInstaller> | null = {}) {
  const github = await fakeGitHub(), installed: Buffer[] = [];
  const a = await app({ updates: { api: github.base, ...(installer && { installer: { asset: 'test.bin', blocked: () => null, install: async (f) => { installed.push(readFileSync(f)); }, ...installer } }) } });
  const status = () => a.api('GET', '/update');
  return { ...a, github, installed, status, check: () => a.api('POST', '/update/check'), load: async () => { await a.api('POST', '/update/download'); return until('Download', async () => { const u = await status(); return u.state !== 'downloading' && u; }); }, stop: async () => { await a.stop(); github.close(); } };
}

test('Versions are compared as numbers', () => {
  assert.ok(isNewer('0.1.10', '0.1.9') && isNewer('1.0.0', '0.9.9'));
  assert.ok(!isNewer('0.1.2', '0.1.2') && !isNewer('0.1.2', '0.2.0'));
  assert.ok(isNewer('0.2.1.1', '0.2.1.0') && isNewer('0.2.1.1', '0.2.1') && isNewer('0.2.2', '0.2.1.9'));
  assert.ok(!isNewer('0.2.1', '0.2.1.0') && !isNewer('0.2.1.0', '0.2.1'));
  assert.ok(VERSION === pkg.version || VERSION.startsWith(`${pkg.version}.`));
});

test('Update: found, downloaded, checked and installed only on click', async () => {
  const t = await setup();
  try {
    assert.equal((await t.status()).state, 'unknown');
    assert.equal(t.github.seen.length, 0); // nothing happens unasked in a test
    const u = await t.check();
    assert.deepEqual([u.state, u.version, u.manual, u.url], ['available', '99.0.0', null, 'https://github.com/sodalaCode/ChatLook/releases/tag/v99.0.0']);
    await assert.rejects(t.api('POST', '/update/install'), /not been downloaded yet/);
    assert.equal((await t.load()).state, 'ready');
    assert.equal(t.installed.length, 0);
    await t.api('POST', '/update/install');
    assert.ok(t.installed[0]!.equals(FILE));
  } finally { await t.stop(); }
});

test('Update: same version, wrong checksum, missing checksum, block and failure while installing', async () => {
  let blocked: string | null = null;
  const t = await setup({ blocked: () => blocked, install: async () => { throw Object.assign(new Error('EPERM /s3cret'), { code: 'EPERM' }); } });
  try {
    t.github.tag = `v${VERSION}`;
    assert.equal((await t.check()).state, 'current');
    await assert.rejects(t.api('POST', '/update/download'), /no update/);
    t.github.tag = 'v99.0.0.1';
    const four = await t.check();
    assert.deepEqual([four.state, four.version, four.manual], ['available', '99.0.0.1', null]);
    t.github.tag = 'v99.0.0';
    await t.check();
    for (const body of [Buffer.alloc(FILE.length, 'old'), Buffer.concat([FILE, FILE]), FILE.subarray(1)]) {
      t.github.body = body;
      const u = await t.load();
      assert.equal(u.state, 'available');
      assert.match(u.error, /discarded/);
      assert.ok(!existsSync(join(t.dataDir, 'update')));
    }
    t.github.body = FILE;
    t.github.digest = null;
    assert.match((await t.check()).manual, /checksum/);
    t.github.digest = sha(FILE); blocked = 'Folder locked';
    assert.equal((await t.check()).manual, 'Folder locked');
    blocked = null;
    t.github.status = 403;
    const limited = await t.check();
    assert.match(limited.error, /try again later/);
    assert.equal(limited.state, 'available'); // what was found stays
    t.github.status = 0;
    await t.check(); await t.load();
    const failed = await t.api('POST', '/update/install');
    assert.equal(failed.state, 'ready');
    assert.match(failed.error, /could not replace.*EPERM\)$/);
    assert.ok(!failed.error.includes('s3cret'));
  } finally { await t.stop(); }
});

test('Update: a private repository only with a key, which never goes to the file storage', async () => {
  const t = await setup();
  try {
    t.github.key = 'github_pat_1';
    const u = await t.check();
    assert.deepEqual([u.state, u.needsKey], ['unknown', true]);
    const s = await t.api('PATCH', '/settings', { githubToken: 'github_pat_1' });
    assert.equal(s.hasGithubToken, true);
    assert.ok(!JSON.stringify(s).includes('github_pat_1'));
    assert.equal((await t.check()).state, 'available');
    t.github.seen.length = 0;
    assert.equal((await t.load()).state, 'ready');
    assert.deepEqual(t.github.seen, ['/asset/1 Bearer github_pat_1', 'storage -']);
  } finally { await t.stop(); }
});

test('Update: without the desktop program only the notice remains', async () => {
  const t = await setup(null);
  try {
    assert.match((await t.check()).manual, /by hand/);
    await assert.rejects(t.api('POST', '/update/download'), /no update/);
  } finally { await t.stop(); }
});
