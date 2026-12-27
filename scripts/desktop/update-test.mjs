// Tests the update with the packaged app of this platform: a mock GitHub offers it the same file as version 99.0.0,
// and it downloads the file, replaces itself and restarts.
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, createReadStream, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

if (process.platform === 'linux' && !process.env.DISPLAY) {
  // The screen must outlive the restart, so the whole test runs inside it.
  process.exit(spawnSync('xvfb-run', ['-a', process.execPath, import.meta.filename], { stdio: 'inherit' }).status ?? 1);
}

const release = resolve(import.meta.dirname, '../../dist/release');
const { version } = JSON.parse(readFileSync(resolve(import.meta.dirname, '../../package.json'), 'utf8'));
const suffix = { win32: `windows-${process.arch}.exe`, darwin: `macos-${process.arch}.zip`, linux: `linux-${process.arch === 'x64' ? 'x86_64' : process.arch}.AppImage` }[process.platform];
const artefact = join(release, `ChatLook-${version}-${suffix}`);
const digest = `sha256:${createHash('sha256').update(readFileSync(artefact)).digest('hex')}`;

const folder = mkdtempSync(join(tmpdir(), 'chatlook update ')); // the spaces in the path are intentional
const mac = process.platform === 'darwin';
let program = join(folder, `ChatLook${process.platform === 'win32' ? '.exe' : ''}`), start = program;
if (mac) {
  if (spawnSync('ditto', ['-x', '-k', artefact, folder], { stdio: 'inherit' }).status !== 0) throw new Error('Unpacking failed');
  program = join(folder, 'ChatLook.app');
  start = join(program, 'Contents/MacOS/ChatLook');
} else copyFileSync(artefact, program);
const before = statSync(program).ino;

const requests = [];
const server = createServer((req, res) => {
  requests.push(req.url);
  if (req.url === '/file') return void createReadStream(artefact).pipe(res);
  const base = `http://127.0.0.1:${server.address().port}`;
  res.end(JSON.stringify({ tag_name: 'v99.0.0', assets: [{ name: `ChatLook-99.0.0-${suffix}`, size: statSync(artefact).size, digest, url: `${base}/file`, browser_download_url: `${base}/file` }] }));
});
await new Promise((ok) => { server.listen(0, '127.0.0.1', ok); });

const png = join(folder, 'new.png'), json = `${png}.json`, old = `${program}.chatlook-old`;
const first = spawn(start, [`--smoke-test=${png}`, `--smoke-update=http://127.0.0.1:${server.address().port}`, '--demo'], { stdio: 'inherit' });
first.on('error', (error) => { throw error; });
// The restarted app writes the result file; its predecessor writes it only on an error.
const end = Date.now() + 180_000;
while (!existsSync(json) || !readFileSync(json, 'utf8').endsWith('\n') || existsSync(old)) {
  if (Date.now() > end) throw new Error(`Timed out. Requests: ${requests.join(', ')}; folder: ${readdirSync(folder).join(', ')}; result: ${existsSync(json) ? readFileSync(json, 'utf8') : 'none'}`);
  await new Promise((ok) => { setTimeout(ok, 250); });
}
const facts = JSON.parse(readFileSync(json, 'utf8'));
console.log(JSON.stringify(facts, null, 2));
const left = readdirSync(folder).filter((name) => name.startsWith('.chatlook-update-'));
if (!facts.ok || !facts.packaged || !requests.includes('/file') || left.length || (process.platform !== 'win32' && statSync(program).ino === before)) throw new Error(`Update failed; requests: ${requests.join(', ')}; left over: ${left.join(', ')}`);
server.closeAllConnections();
server.close();
await new Promise((ok) => { setTimeout(ok, 3_000); }); // the new app is just quitting
try { rmSync(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 1_000 }); } catch { /* stays in the temp folder */ }
console.log('Update passed: downloaded, verified, replaced, restarted, old version removed.');
process.exit(0);
