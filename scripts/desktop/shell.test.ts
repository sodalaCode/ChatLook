// node --test scripts/desktop/shell.test.ts
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { parseFlags, portableDataDir } from '../../electron/paths.ts';
import { chromiumLocale, spellCheckerLanguages } from '../../electron/language.ts';
import { FRAME, frameOptions } from '../../electron/frame.ts';
import { assetName, programFile, removeOldProgram, replaceProgram, whyBlocked } from '../../electron/update.ts';
import { KEY_FILE, KeyUnreadableError, loadSecretKey, recordedBackend, replaceSecretKey, type KeyVault } from '../../electron/secret-key.ts';
import { setLanguage } from '../../shared/i18n.ts';

const temp = () => mkdtempSync(join(tmpdir(), 'chatlook-shell-'));

/** Mock keyring: “encrypts” with one byte per user. */
const vault = (user = 7, available = true, backend = 'gnome_libsecret'): KeyVault => ({
  isAsyncEncryptionAvailable: async () => available,
  encryptStringAsync: async (plain) => Buffer.from([user, ...Buffer.from(plain)]),
  decryptStringAsync: async (data) => {
    if (data[0] !== user) throw new Error('other user');
    return { result: data.subarray(1).toString(), shouldReEncrypt: false };
  },
  getSelectedStorageBackend: () => backend,
});

test('Window buttons stand on the color of the title bar', () => {
  const css = readFileSync(join(import.meta.dirname, '../../web/src/styles.css'), 'utf8');
  for (const [accent, frame] of Object.entries(FRAME)) {
    const rules = accent === 'plum' ? css : css.slice(css.indexOf(`:root[data-accent='${accent}']`));
    const color = (name: string) => new RegExp(`--${name}: light-dark\\((#\\w+), (#\\w+)\\)`).exec(rules)!.slice(1);
    assert.deepEqual([frame.light.color, frame.dark.color], color('desk'), accent);
    assert.deepEqual([frame.light.symbolColor, frame.dark.symbolColor], color('ink'), accent);
  }
  // The buttons are always those of the system.
  for (const platform of ['win32', 'darwin', 'linux'] as const) {
    const { titleBarStyle, titleBarOverlay, frame } = frameOptions(platform, true);
    assert.deepEqual([titleBarStyle, !!titleBarOverlay, frame], ['hidden', true, undefined], platform);
  }
});

test('Key stays the same across restarts and is not stored in plain text', async () => {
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

test('Linux without a real keyring and portable mode: key file only for the user', async () => {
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
    // A keyring that appears later changes nothing.
    assert.ok((await loadSecretKey({ ...options, vault: vault(), portable: false })).key.equals(key));
  }
});

test('Unreadable key is reported and never overwritten', async () => {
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
  assert.ok(readdirSync(options.dataDir).some((name) => name.includes('unreadable')));
});

test('Database without key file is an error, not a first start', async () => {
  const dataDir = temp();
  writeFileSync(join(dataDir, 'chatlook.db'), '');
  await assert.rejects(loadSecretKey({ dataDir, vault: vault(), platform: 'linux', portable: false }), KeyUnreadableError);
  assert.ok(!existsSync(join(dataDir, KEY_FILE)));
});

test('Portable mode only with a folder next to the clicked file', { skip: process.platform === 'win32' }, () => {
  const folder = temp();
  const cases = [
    { platform: 'win32' as const, env: { PORTABLE_EXECUTABLE_DIR: folder }, execPath: '/somewhere/ChatLook.exe' },
    { platform: 'linux' as const, env: { APPIMAGE: join(folder, 'ChatLook.AppImage') }, execPath: '/tmp/.mount_x/chatlook' },
    { platform: 'darwin' as const, env: {}, execPath: join(folder, 'ChatLook.app/Contents/MacOS/ChatLook') },
  ];
  for (const input of cases) assert.equal(portableDataDir({ ...input, packaged: true }), undefined);
  for (const name of ['ChatLook-Daten', 'ChatLook-Data']) { // the first is from versions up to 0.1.3; the new name wins
    mkdirSync(join(folder, name));
    for (const input of cases) assert.equal(portableDataDir({ ...input, packaged: true }), join(folder, name));
  }
  assert.equal(portableDataDir({ platform: 'linux', env: {}, execPath: join(folder, 'electron'), packaged: false }), undefined);
});

test('Command line', () => {
  const flags = parseFlags(['--demo', '--smoke-test=image.png', 'MAILTO:a@example.org?subject=x'], '/work');
  assert.deepEqual([flags.demo, flags.mailto, flags.hidden], [true, 'MAILTO:a@example.org?subject=x', false]);
  assert.match(flags.smokeTest!, /work.image\.png$/);
  assert.equal(parseFlags(['https://example.com']).mailto, undefined);
  assert.equal(parseFlags(['--smoke-update=http://x']).smokeUpdate, undefined); // only in the smoke test
});

test('Update replaces the program file, keeps the old one until the start and leaves it alone on errors', async () => {
  const folder = temp(), program = join(folder, 'My ChatLook.exe'), download = join(temp(), 'new');
  writeFileSync(program, 'old');
  await assert.rejects(replaceProgram(program, download, 'win32')); // download is missing
  assert.deepEqual([readFileSync(program, 'utf8'), readdirSync(folder).length], ['old', 1]);
  writeFileSync(download, 'new', { mode: 0o600 });
  const platform = process.platform === 'win32' ? 'win32' : 'linux';
  await replaceProgram(program, download, platform);
  assert.equal(readFileSync(program, 'utf8'), 'new');
  if (platform === 'linux') assert.equal(statSync(program).mode & 0o777, 0o755);
  assert.equal(readFileSync(`${program}.chatlook-old`, 'utf8'), 'old');
  await replaceProgram(program, download, platform); // leftovers from last time do no harm
  writeFileSync(`${program}.chatlook-alt`, ''); // left by version 0.1.3
  await removeOldProgram(program, platform);
  assert.deepEqual(readdirSync(folder), ['My ChatLook.exe']);
});

test('Which file an update replaces and when that is not possible', () => {
  const packaged = true, execPath = '/a/ChatLook.app/Contents/MacOS/ChatLook';
  assert.equal(programFile({ platform: 'darwin', env: {}, execPath, packaged }), '/a/ChatLook.app');
  assert.equal(programFile({ platform: 'darwin', env: {}, execPath, packaged: false }), undefined);
  assert.equal(programFile({ platform: 'linux', env: { APPIMAGE: '/a/x' }, execPath: '/tmp/x', packaged }), '/a/x');
  assert.equal(programFile({ platform: 'win32', env: {}, execPath: 'C:\\x.exe', packaged }), undefined);
  assert.deepEqual([assetName('win32', 'x64'), assetName('darwin', 'arm64'), assetName('linux', 'x64'), assetName('linux', 'arm64')], ['windows-x64.exe', 'macos-arm64.zip', 'linux-x86_64.AppImage', 'linux-arm64.AppImage']);
  assert.match(whyBlocked(undefined, 'win32')!, /not started from the downloaded file/);
  const file = join(temp(), 'x');
  writeFileSync(file, '');
  assert.equal(whyBlocked(file, 'linux'), null);
});

test('Languages for Chromium and the spell checker', async () => {
  const available = ['de', 'de-DE', 'en', 'en-AU', 'en-US', 'es', 'es-MX', 'fr', 'fr-FR'];
  assert.deepEqual(spellCheckerLanguages(['de-DE', 'de-DE', 'de', 'en-US'], available), ['de-DE', 'en-US']);
  assert.deepEqual(spellCheckerLanguages(['de-AT', 'ja-JP', 'en-AU', 'en', 'en-US'], available), ['de', 'en-AU', 'en-US']);
  const cases = [['system', ['en-GB', 'de-DE'], 'en-GB'], ['es', ['es-MX'], 'es'], ['fr', ['de-DE'], 'fr'], ['system', [], 'en-US'], ['system', ['zh-HK'], 'zh-TW'], ['system', ['pt-AO'], 'pt-PT'], ['jv', [], 'id']] as const;
  for (const [wanted, system, expected] of cases) {
    await setLanguage(wanted, system);
    assert.equal(chromiumLocale(), expected);
  }
});
