// The English text is the key. A language that lacks an entry shows the English text, so nothing ever ends up blank.

/**
 * The most spoken languages of the world, by the number of people who speak them. Spoken languages without a written standard
 * of their own share an entry: Egyptian Arabic uses Arabic, Wu uses Chinese; Cantonese speakers read Traditional Chinese.
 */
export const LANGUAGES = {
  en: 'English', zh: '简体中文', hi: 'हिन्दी', es: 'Español', ar: 'العربية', fr: 'Français', bn: 'বাংলা', pt: 'Português', ru: 'Русский', id: 'Bahasa Indonesia',
  ur: 'اردو', de: 'Deutsch', ja: '日本語', pcm: 'Naijá (Nigerian Pidgin)', mr: 'मराठी', vi: 'Tiếng Việt', te: 'తెలుగు', ha: 'Hausa', tr: 'Türkçe', pnb: 'پنجابی',
  sw: 'Kiswahili', fil: 'Filipino', ta: 'தமிழ்', 'zh-Hant': '繁體中文', fa: 'فارسی', ko: '한국어', th: 'ไทย', jv: 'Basa Jawa', it: 'Italiano', gu: 'ગુજરાતી',
} as const;
export type Language = keyof typeof LANGUAGES;
export type Dictionary = Record<string, string>;

/** Only the language in use is loaded. */
const LOADERS: Record<Exclude<Language, 'en'>, () => Promise<{ default: Dictionary }>> = {
  zh: () => import('./locales/zh.ts'), hi: () => import('./locales/hi.ts'), es: () => import('./locales/es.ts'), ar: () => import('./locales/ar.ts'),
  fr: () => import('./locales/fr.ts'), bn: () => import('./locales/bn.ts'), pt: () => import('./locales/pt.ts'), ru: () => import('./locales/ru.ts'),
  id: () => import('./locales/id.ts'), ur: () => import('./locales/ur.ts'), de: () => import('./locales/de.ts'), ja: () => import('./locales/ja.ts'),
  pcm: () => import('./locales/pcm.ts'), mr: () => import('./locales/mr.ts'), vi: () => import('./locales/vi.ts'), te: () => import('./locales/te.ts'),
  ha: () => import('./locales/ha.ts'), tr: () => import('./locales/tr.ts'), pnb: () => import('./locales/pnb.ts'), sw: () => import('./locales/sw.ts'),
  fil: () => import('./locales/fil.ts'), ta: () => import('./locales/ta.ts'), 'zh-Hant': () => import('./locales/zh-Hant.ts'), fa: () => import('./locales/fa.ts'),
  ko: () => import('./locales/ko.ts'), th: () => import('./locales/th.ts'), jv: () => import('./locales/jv.ts'), it: () => import('./locales/it.ts'),
  gu: () => import('./locales/gu.ts'),
};
const loaded = new Map<Language, Dictionary>([['en', {}]]);
export async function dictionary(code: Language): Promise<Dictionary> {
  let found = loaded.get(code);
  if (!found) loaded.set(code, (found = (await LOADERS[code as Exclude<Language, 'en'>]()).default));
  return found;
}

const DEFAULT_REGION: Record<Language, string> = {
  en: 'en-US', zh: 'zh-CN', hi: 'hi-IN', es: 'es-ES', ar: 'ar-EG', fr: 'fr-FR', bn: 'bn-BD', pt: 'pt-BR', ru: 'ru-RU', id: 'id-ID', ur: 'ur-PK', de: 'de-DE', ja: 'ja-JP', pcm: 'pcm-NG', mr: 'mr-IN',
  vi: 'vi-VN', te: 'te-IN', ha: 'ha-NG', tr: 'tr-TR', pnb: 'pa-Arab-PK', sw: 'sw-TZ', fil: 'fil-PH', ta: 'ta-IN', 'zh-Hant': 'zh-Hant-TW', fa: 'fa-IR', ko: 'ko-KR', th: 'th-TH', jv: 'jv-ID', it: 'it-IT', gu: 'gu-IN',
};
/** Dates where the browser does not know the language. */
const DATE_FALLBACK: Partial<Record<Language, string>> = { jv: 'id-ID', pnb: 'ur-PK' };
/** Other codes under which systems report these languages. */
const ALIASES: Record<string, Language> = {
  cmn: 'zh', wuu: 'zh', yue: 'zh-Hant', arz: 'ar', arb: 'ar', apc: 'ar', ajp: 'ar', apd: 'ar', arq: 'ar', ary: 'ar', acm: 'ar', in: 'id', tl: 'fil', jw: 'jv', prs: 'fa', pes: 'fa', lah: 'pnb', swh: 'sw',
};

let current: Language = 'en';
let system = DEFAULT_REGION.en;
let formats = system;
let texts: Dictionary = {};
let latest = 0;
const listeners = new Set<() => void>();

export const language = (): Language => current;
/** Language and region as the system names them, for example en-GB or de-AT. */
export const region = (): string => system;
/** Locale for dates and numbers: that of the region, but with the calendar and the digits that the rest of the user interface uses. */
export const locale = (): string => formats;
export const isLanguage = (v: string): v is Language => Object.hasOwn(LANGUAGES, v);
/** Languages written from right to left. */
export const isRtl = (code: Language = current): boolean => ['ar', 'ur', 'fa', 'pnb'].includes(code);

/** The language that ChatLook has for a language tag of the system, such as pt-BR, zh_TW or tl-PH. */
export function languageFor(tag: string): Language | null {
  const [base = '', ...parts] = tag.replace(/[.@].*$/, '').toLowerCase().split(/[-_]/);
  if (base === 'zh' || base === 'cmn') return !parts.includes('hans') && parts.some((p) => ['hant', 'tw', 'hk', 'mo'].includes(p)) ? 'zh-Hant' : 'zh';
  // In India, Punjabi is written in a different script.
  if (base === 'pa') return parts.includes('arab') || parts.includes('pk') ? 'pnb' : null;
  return isLanguage(base) ? base : ALIASES[base] ?? null;
}
/** `preferred` are the languages of the system, best first. Only the first one counts; if ChatLook does not have it, English is used. */
export const pickLanguage = (preferred: readonly string[]): Language => languageFor(preferred[0] ?? '') ?? 'en';

function formatLocale(code: Language, tag: string): string {
  const known = [tag, DATE_FALLBACK[code], 'en-GB'].find((l) => l && Intl.DateTimeFormat.supportedLocalesOf(l).length)!;
  return `${known}-u-ca-gregory-nu-latn`;
}

/** Switches the language. For 'system' the languages of the system decide; they also provide the region if it fits the language. */
export async function setLanguage(wanted: Language | 'system', preferred: readonly string[] = []): Promise<void> {
  const mine = ++latest;
  const next = wanted === 'system' ? pickLanguage(preferred) : wanted;
  const tag = preferred.map((p) => p.replace(/[.@].*$/, '').replaceAll('_', '-')).find((p) => languageFor(p) === next && /^[a-z]{2,3}(-[a-z]{4})?-([a-z]{2}|\d{3})$/i.test(p)) ?? DEFAULT_REGION[next];
  const found = await dictionary(next);
  // A later call wins, however long the languages take to load.
  if (mine !== latest || (next === current && tag === system)) return;
  current = next; system = tag; texts = found; formats = formatLocale(next, tag);
  for (const f of listeners) f();
}
export function onLanguageChange(f: () => void): () => void { listeners.add(f); return () => { listeners.delete(f); }; }

type Values = Record<string, string | number>;
const fill = (text: string, values?: Values) => (values ? text.replace(/\{(\w+)\}/g, (all, k: string) => (Object.hasOwn(values, k) ? String(values[k]) : all)) : text);
/** Translates an English text into the current language: t('Moved to “{folder}”', { folder: name }) */
export const t = (text: string, values?: Values): string => fill(Object.hasOwn(texts, text) ? texts[text]! : text, values);
/** Marks a text for translation without translating it yet. For constants that exist before the language is known; call t() where the text is used. */
export const msg = <T extends string>(text: T): T => text;
