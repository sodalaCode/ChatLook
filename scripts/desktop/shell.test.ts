// node --test scripts/desktop/shell.test.ts
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { parseFlags, portableDataDir } from '../../electron/paths.ts';
import { assetName, programFile, removeOldProgram, replaceProgram, whyBlocked } from '../../electron/update.ts';
import { KEY_FILE, KeyUnreadableError, loadSecretKey, recordedBackend, replaceSecretKey, type KeyVault } from '../../electron/secret-key.ts';

const temp = () => mkdtempSync(join(tmpdir(), 'chatlook-shell-'));

/** Nachgebildeter Schlüsselbund: „verschlüsselt“ mit einem Byte je Benutzer. */
const vault = (user = 7, available = true, backend = 'gnome_libsecret'): KeyVault => ({
  isAsyncEncryptionAvailable: async () => available,
  encryptStringAsync: async (plain) => Buffer.from([user, ...Buffer.from(plain)]),
  decryptStringAsync: async (data) => {
    if (data[0] !== user) throw new Error('fremder Benutzer');
    return { result: data.subarray(1).toString(), shouldReEncrypt: false };
  },
  getSelectedStorageBackend: () => backend,
});

test('Schlüssel bleibt über Neustarts gleich und liegt nicht im Klartext', async () => {
  for (const platform of ['win32', 'darwin', 'linux'] as const) {
    const options = { dataDir: temp(), vault: vault(), platform, portable: false };
    const first = await loadSecretKey(options);
    const second = await loadSecretKey(options);
    assert.equal(first.key.length, 32);
    assert.deepEqual([first.created, second.created, second.storage], [true, false, 'safeStorage']);
    assert.ok(first.key.equals(second.key));
    assert.ok(!readFileSync(join(options.dataDir, KEY_FILE), 'utf8').includes(first.key.toString('base64')));
    assert.equal(recordedBackend(options.dataDir), platform === 'linux' ? 'gnome_libsecret' : undefined);
  }
});

test('Linux ohne echten Schlüsselbund und portabler Modus: Schlüsseldatei nur für den Benutzer', async () => {
  const cases = [
    { vault: vault(7, true, 'basic_text'), platform: 'linux' as const, portable: false },
    { vault: vault(7, false), platform: 'linux' as const, portable: false },
    { vault: vault(), platform: 'win32' as const, portable: true },
  ];
  for (const entry of cases) {
    const options = { dataDir: temp(), ...entry };
    const { key, storage } = await loadSecretKey(options);
    assert.equal(storage, 'file');
    if (process.platform !== 'win32') assert.equal(statSync(join(options.dataDir, KEY_FILE)).mode & 0o777, 0o600);
    // Später vorhandener Schlüsselbund ändert daran nichts.
    assert.ok((await loadSecretKey({ ...options, vault: vault(), portable: false })).key.equals(key));
  }
});

test('Unlesbarer Schlüssel wird gemeldet und nie überschrieben', async () => {
  const options = { dataDir: temp(), vault: vault(), platform: 'win32' as const, portable: false };
  await loadSecretKey(options);
  const file = join(options.dataDir, KEY_FILE);
  const before = readFileSync(file, 'utf8');
  await assert.rejects(loadSecretKey({ ...options, vault: vault(8) }), KeyUnreadableError);
  await assert.rejects(loadSecretKey({ ...options, vault: vault(7, false) }), KeyUnreadableError);
  assert.equal(readFileSync(file, 'utf8'), before);
  for (const broken of ['', '{}', before.replace(/"check": "../, '"check": "zz')]) {
    writeFileSync(file, broken);
    await assert.rejects(loadSecretKey(options), KeyUnreadableError);
    assert.equal(readFileSync(file, 'utf8'), broken);
  }
  const fresh = await replaceSecretKey(options);
  assert.ok(fresh.created);
  assert.ok(readdirSync(options.dataDir).some((name) => name.includes('unlesbar')));
});

test('Datenbank ohne Schlüsseldatei ist ein Fehler, kein erster Start', async () => {
  const dataDir = temp();
  writeFileSync(join(dataDir, 'chatlook.db'), '');
  await assert.rejects(loadSecretKey({ dataDir, vault: vault(), platform: 'linux', portable: false }), KeyUnreadableError);
  assert.ok(!existsSync(join(dataDir, KEY_FILE)));
});

test('Portabler Modus nur mit Ordner neben der angeklickten Datei', { skip: process.platform === 'win32' }, () => {
  const folder = temp();
  const cases = [
    { platform: 'win32' as const, env: { PORTABLE_EXECUTABLE_DIR: folder }, execPath: '/irgendwo/ChatLook.exe' },
    { platform: 'linux' as const, env: { APPIMAGE: join(folder, 'ChatLook.AppImage') }, execPath: '/tmp/.mount_x/chatlook' },
    { platform: 'darwin' as const, env: {}, execPath: join(folder, 'ChatLook.app/Contents/MacOS/ChatLook') },
  ];
  for (const input of cases) assert.equal(portableDataDir({ ...input, packaged: true }), undefined);
  mkdirSync(join(folder, 'ChatLook-Daten'));
  for (const input of cases) assert.equal(portableDataDir({ ...input, packaged: true }), join(folder, 'ChatLook-Daten'));
  assert.equal(portableDataDir({ platform: 'linux', env: {}, execPath: join(folder, 'electron'), packaged: false }), undefined);
});

test('Kommandozeile', () => {
  const flags = parseFlags(['--demo', '--smoke-test=bild.png', 'MAILTO:a@b.de?subject=x'], '/arbeit');
  assert.deepEqual([flags.demo, flags.mailto, flags.hidden], [true, 'MAILTO:a@b.de?subject=x', false]);
  assert.match(flags.smokeTest!, /arbeit.bild\.png$/);
  assert.equal(parseFlags(['https://example.com']).mailto, undefined);
  assert.equal(parseFlags(['--smoke-update=http://x']).smokeUpdate, undefined); // nur im Selbsttest
});

test('Update ersetzt die Programmdatei, behält die alte bis zum Start und lässt sie bei Fehlern in Ruhe', async () => {
  const folder = temp(), program = join(folder, 'Mein ChatLook.exe'), download = join(temp(), 'neu');
  writeFileSync(program, 'alt');
  await assert.rejects(replaceProgram(program, download, 'win32')); // Download fehlt
  assert.deepEqual([readFileSync(program, 'utf8'), readdirSync(folder).length], ['alt', 1]);
  writeFileSync(download, 'neu', { mode: 0o600 });
  const platform = process.platform === 'win32' ? 'win32' : 'linux';
  await replaceProgram(program, download, platform);
  assert.equal(readFileSync(program, 'utf8'), 'neu');
  if (platform === 'linux') assert.equal(statSync(program).mode & 0o777, 0o755);
  assert.equal(readFileSync(`${program}.chatlook-alt`, 'utf8'), 'alt');
  await replaceProgram(program, download, platform); // ein Rest vom letzten Mal stört nicht
  await removeOldProgram(program, platform);
  assert.deepEqual(readdirSync(folder), ['Mein ChatLook.exe']);
});

test('Welche Datei ein Update ersetzt und wann es nicht geht', () => {
  const packaged = true, execPath = '/a/ChatLook.app/Contents/MacOS/ChatLook';
  assert.equal(programFile({ platform: 'darwin', env: {}, execPath, packaged }), '/a/ChatLook.app');
  assert.equal(programFile({ platform: 'darwin', env: {}, execPath, packaged: false }), undefined);
  assert.equal(programFile({ platform: 'linux', env: { APPIMAGE: '/a/x' }, execPath: '/tmp/x', packaged }), '/a/x');
  assert.equal(programFile({ platform: 'win32', env: {}, execPath: 'C:\\x.exe', packaged }), undefined);
  assert.deepEqual([assetName('win32', 'x64'), assetName('darwin', 'arm64'), assetName('linux', 'x64'), assetName('linux', 'arm64')], ['windows-x64.exe', 'macos-arm64.zip', 'linux-x86_64.AppImage', 'linux-arm64.AppImage']);
  assert.match(whyBlocked(undefined, 'win32')!, /nicht über die heruntergeladene Datei/);
  const file = join(temp(), 'x');
  writeFileSync(file, '');
  assert.equal(whyBlocked(file, 'linux'), null);
});
