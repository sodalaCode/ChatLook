// Prüft das Update mit der fertig verpackten App dieser Plattform: Sie bekommt von einem nachgebauten GitHub dieselbe
// Datei als Version 99.0.0 angeboten, lädt sie, ersetzt sich selbst und startet neu.
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, createReadStream, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

if (process.platform === 'linux' && !process.env.DISPLAY) {
  // Der Bildschirm muss den Neustart überdauern, deshalb läuft die ganze Prüfung darin.
  process.exit(spawnSync('xvfb-run', ['-a', process.execPath, import.meta.filename], { stdio: 'inherit' }).status ?? 1);
}

const release = resolve(import.meta.dirname, '../../dist/release');
const { version } = JSON.parse(readFileSync(resolve(import.meta.dirname, '../../package.json'), 'utf8'));
const suffix = { win32: `windows-${process.arch}.exe`, darwin: `macos-${process.arch}.zip`, linux: `linux-${process.arch === 'x64' ? 'x86_64' : process.arch}.AppImage` }[process.platform];
const artefact = join(release, `ChatLook-${version}-${suffix}`);
const digest = `sha256:${createHash('sha256').update(readFileSync(artefact)).digest('hex')}`;

const folder = mkdtempSync(join(tmpdir(), 'chatlook update ')); // Leerzeichen im Pfad sind Absicht
const mac = process.platform === 'darwin';
let program = join(folder, `ChatLook${process.platform === 'win32' ? '.exe' : ''}`), start = program;
if (mac) {
  if (spawnSync('ditto', ['-x', '-k', artefact, folder], { stdio: 'inherit' }).status !== 0) throw new Error('Entpacken fehlgeschlagen');
  program = join(folder, 'ChatLook.app');
  start = join(program, 'Contents/MacOS/ChatLook');
} else copyFileSync(artefact, program);
const before = statSync(program).ino;

const requests = [];
const server = createServer((req, res) => {
  requests.push(req.url);
  if (req.url === '/datei') return void createReadStream(artefact).pipe(res);
  const base = `http://127.0.0.1:${server.address().port}`;
  res.end(JSON.stringify({ tag_name: 'v99.0.0', assets: [{ name: `ChatLook-99.0.0-${suffix}`, size: statSync(artefact).size, digest, url: `${base}/datei`, browser_download_url: `${base}/datei` }] }));
});
await new Promise((ok) => { server.listen(0, '127.0.0.1', ok); });

const png = join(folder, 'neu.png'), json = `${png}.json`, old = `${program}.chatlook-alt`;
const first = spawn(start, [`--smoke-test=${png}`, `--smoke-update=http://127.0.0.1:${server.address().port}`, '--demo'], { stdio: 'inherit' });
first.on('error', (error) => { throw error; });
// Die Ergebnisdatei schreibt erst die neu gestartete App; ihre Vorgängerin schreibt nur bei einem Fehler.
const end = Date.now() + 180_000;
while (!existsSync(json) || !readFileSync(json, 'utf8').endsWith('\n') || existsSync(old)) {
  if (Date.now() > end) throw new Error(`Zeit abgelaufen. Anfragen: ${requests.join(', ')}; Ordner: ${readdirSync(folder).join(', ')}; Ergebnis: ${existsSync(json) ? readFileSync(json, 'utf8') : 'keins'}`);
  await new Promise((ok) => { setTimeout(ok, 250); });
}
const facts = JSON.parse(readFileSync(json, 'utf8'));
console.log(JSON.stringify(facts, null, 2));
const rest = readdirSync(folder).filter((name) => name.startsWith('.chatlook-update-'));
if (!facts.ok || !facts.packaged || !requests.includes('/datei') || rest.length || (process.platform !== 'win32' && statSync(program).ino === before)) throw new Error(`Update fehlgeschlagen; Anfragen: ${requests.join(', ')}; Reste: ${rest.join(', ')}`);
server.closeAllConnections();
server.close();
await new Promise((ok) => { setTimeout(ok, 3_000); }); // die neue App beendet sich gerade
try { rmSync(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 1_000 }); } catch { /* bleibt im Temp-Ordner liegen */ }
console.log('Update bestanden: geladen, geprüft, ersetzt, neu gestartet, alte Fassung entfernt.');
process.exit(0);
