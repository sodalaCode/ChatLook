import assert from 'node:assert/strict';
import { globSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { after, test } from 'node:test';
import { dictionary, isRtl, language, LANGUAGES, languageFor, locale, onLanguageChange, pickLanguage, region, setLanguage, t, type Language } from '../shared/i18n.ts';

const root = resolve(import.meta.dirname, '..');
const files = globSync(['server/**/*.ts', 'electron/*.ts', 'web/src/*.{ts,tsx}'], { cwd: root });
/** Every text passed to t() or msg() in the source code. */
const used = new Map<string, string>();
for (const file of files) {
  const source = readFileSync(join(root, file), 'utf8');
  for (const [, text] of source.matchAll(/(?<![\w.])(?:t|msg)\('((?:[^'\\]|\\.)*)'/g)) used.set(text!.replace(/\\(.)/g, (_, c: string) => (c === 'n' ? '\n' : c)), file);
}
const placeholders = (s: string) => [...s.matchAll(/\{\w+\}/g)].map(([p]) => p).sort().join(' ');
after(() => setLanguage('en'));

for (const code of Object.keys(LANGUAGES) as Language[]) {
  if (code === 'en') continue;
  test(`${code} (${LANGUAGES[code]}) is complete`, async () => {
    const texts = await dictionary(code);
    assert.ok(used.size > 500, 'texts are found in the source code');
    assert.deepEqual([...used].filter(([text]) => !Object.hasOwn(texts, text)), [], 'missing translations');
    assert.deepEqual(Object.keys(texts).filter((text) => !used.has(text)), [], 'translations nobody uses');
    for (const [text, translated] of Object.entries(texts)) {
      assert.ok(translated.trim(), `empty: ${text}`);
      assert.equal(placeholders(translated), placeholders(text), `placeholders: ${text}`);
    }
  });
}

test('language and region follow the system or the setting', async () => {
  let changes = 0;
  const stop = onLanguageChange(() => { changes++; });
  await setLanguage('system', ['de-AT', 'en-US']);
  assert.deepEqual([language(), region(), t('Save')], ['de', 'de-AT', 'Speichern']);
  await setLanguage('system', ['de_AT.UTF-8']);
  assert.equal(changes, 1);
  await setLanguage('en', ['de-AT', 'en-GB']);
  assert.deepEqual([language(), region(), t('Save')], ['en', 'en-GB', 'Save']);
  await setLanguage('fr', ['de-DE']);
  assert.equal(region(), 'fr-FR');
  // The last choice wins, even if an earlier one takes longer to load.
  await Promise.all([setLanguage('ko'), setLanguage('fr')]);
  assert.equal(language(), 'fr');
  stop();
});

test('a system language that ChatLook does not have means English', async () => {
  assert.deepEqual(['sv-SE', 'nl', 'C', '', 'pa-IN'].map((tag) => pickLanguage([tag, 'de-DE'])), ['en', 'en', 'en', 'en', 'en']);
  await setLanguage('system', ['sv-SE', 'de-DE']);
  assert.deepEqual([language(), region()], ['en', 'en-US']);
});

test('language tags of all systems are understood', () => {
  const cases: Record<string, Language> = {
    'zh-CN': 'zh', 'zh-Hans-HK': 'zh', zh: 'zh', 'zh-TW': 'zh-Hant', zh_HK: 'zh-Hant', 'zh-Hant': 'zh-Hant', 'yue-Hant-HK': 'zh-Hant', 'wuu-CN': 'zh', 'arz-EG': 'ar', 'ar-SA': 'ar',
    'pt-PT': 'pt', 'tl-PH': 'fil', 'fil-PH': 'fil', in_ID: 'id', 'pa-Arab-PK': 'pnb', 'pa-PK': 'pnb', 'pnb-PK': 'pnb', 'jv-ID': 'jv', 'pcm-NG': 'pcm', 'fa-AF': 'fa', 'HI-in': 'hi',
  };
  for (const [tag, expected] of Object.entries(cases)) assert.equal(languageFor(tag), expected, tag);
});

test('dates use the calendar and the digits of the rest of the user interface in every language', async () => {
  for (const code of Object.keys(LANGUAGES) as Language[]) {
    await setLanguage(code);
    const date = new Date(2026, 11, 27, 9, 5).toLocaleString(locale(), { dateStyle: 'short', timeStyle: 'short' });
    assert.match(date, /27/, code);
    assert.match(date, /(20)?26/, code);
    assert.match(date, /9:05|09[:.]05/, code);
  }
  assert.deepEqual((Object.keys(LANGUAGES) as Language[]).filter((code) => isRtl(code)), ['ar', 'ur', 'pnb', 'fa']);
});

test('placeholders are filled in, unknown texts stay as they are', async () => {
  await setLanguage('en');
  assert.equal(t('Moved to “{folder}”', { folder: '{n} $& x' }), 'Moved to “{n} $& x”');
  assert.equal(t('constructor'), 'constructor');
});
