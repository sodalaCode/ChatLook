// Starts the packaged app of this platform like a user would and checks that the UI appears.
// Usage: node scripts/desktop/smoke.mjs [more switches for ChatLook, e.g. --demo]
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const release = resolve(import.meta.dirname, '../../dist/release');
const suffix = { win32: `-windows-${process.arch}.exe`, darwin: `-macos-${process.arch}.zip`, linux: `-linux-${process.arch === 'x64' ? 'x86_64' : process.arch}.AppImage` }[process.platform];
const artefact = readdirSync(release).find((name) => name.endsWith(suffix));
if (!artefact) throw new Error(`No file *${suffix} in ${release}`);

const outDir = join(release, 'smoke');
mkdirSync(outDir, { recursive: true });
const png = join(outDir, `${process.platform}-${process.arch}.png`);
const json = `${png}.json`;
for (const old of [png, json]) rmSync(old, { force: true });

let program = join(release, artefact);
if (process.platform === 'darwin') {
  const dir = mkdtempSync(join(tmpdir(), 'chatlook-app-'));
  run('ditto', ['-x', '-k', program, dir]);
  run('codesign', ['--verify', '--deep', '--strict', '--verbose=2', join(dir, 'ChatLook.app')]);
  program = join(dir, 'ChatLook.app/Contents/MacOS/ChatLook');
}

const args = [`--smoke-test=${png}`, ...process.argv.slice(2)];
const useXvfb = process.platform === 'linux' && !process.env.DISPLAY;
const result = useXvfb ? spawn('xvfb-run', ['-a', program, ...args]) : spawn(program, args);
if (!existsSync(json)) throw new Error(`No result file; exit code ${result.status}, signal ${result.signal}, ${result.error ?? ''}`);
const facts = JSON.parse(readFileSync(json, 'utf8'));
console.log(JSON.stringify(facts, null, 2));
if (result.status !== 0 || !facts.ok || !facts.packaged) throw new Error(`Smoke test failed (exit code ${result.status})`);
console.log(`Smoke test passed: ${artefact}, screenshot ${png}`);

function spawn(command, list) {
  return spawnSync(command, list, { stdio: 'inherit', timeout: 180_000 });
}
function run(command, list) {
  const { status, error } = spawn(command, list);
  if (status !== 0) throw new Error(`${command} failed: ${error ?? status}`);
}
