import { language, region, type Language } from '../shared/i18n.ts';

/** Languages for which Chromium has texts under another name, or only in a language that its readers know. */
const CHROMIUM: Partial<Record<Language, string>> = { zh: 'zh-CN', 'zh-Hant': 'zh-TW', pnb: 'ur', jv: 'id', ha: 'en-GB', pcm: 'en-GB' };

/** Value for Chromium's `lang` switch. It has regional texts only for few languages; "de-AT" for example would end up as English. */
export function chromiumLocale(): string {
  const code = language();
  if (code === 'en') return region();
  if (code === 'pt') return region() === 'pt-BR' ? 'pt-BR' : 'pt-PT';
  return CHROMIUM[code] ?? code;
}

/** Dictionaries for the languages in the order given: the exact region if there is one, otherwise the language as such. */
export function spellCheckerLanguages(wanted: readonly string[], available: readonly string[]): string[] {
  const found = new Set(wanted.flatMap((tag) => [tag, tag.split('-')[0]!].find((name) => available.includes(name)) ?? []));
  // "de" and "de-DE" are the same dictionary.
  return [...found].filter((name) => ![...found].some((other) => other.startsWith(`${name}-`)));
}
