import type { ContactInput } from '../shared/types.ts';
import { fold } from './calendar/ics.ts';

type Card = Omit<ContactInput, 'accountId'>;

const esc = (s: string) => s.replace(/\\/g, '\\\\').replace(/\r?\n/g, '\\n').replace(/([,;])/g, '\\$1');
const unesc = (s: string) => s.replace(/\\([nN,;\\:])/g, (_, c: string) => (c === 'n' || c === 'N' ? '\n' : c));
/** Splits at unescaped semicolons. */
const parts = (s: string) => (s.match(/(?:\\.|[^;\\])*(?:;|$)/g) ?? []).map((p) => unesc(p.replace(/;$/, '')).trim());

const nameParts = (name: string) => { const words = name.trim().split(/\s+/), last = words.length > 1 ? words.pop()! : ''; return `${esc(last)};${esc(words.join(' '))};;;`; };

export function toVcard(c: Card, uid = ''): string {
  return ['BEGIN:VCARD', 'VERSION:3.0', uid && `UID:${uid}`, `FN:${esc(c.name || c.email)}`, `N:${nameParts(c.name)}`,
    c.email && `EMAIL;TYPE=INTERNET:${esc(c.email)}`, c.phone && `TEL:${esc(c.phone)}`, c.company && `ORG:${esc(c.company)}`, c.jobTitle && `TITLE:${esc(c.jobTitle)}`,
    c.address && `ADR:;;${esc(c.address)};;;;`, c.notes && `NOTE:${esc(c.notes)}`, 'END:VCARD', ''].filter((l, i, a) => l || i === a.length - 1).map((l) => fold(l as string)).join('\r\n');
}

/** Changes a card that may contain far more than ChatLook knows: photos, birthdays, further numbers. Only what differs is touched. */
export function patchVcard(source: string, c: Card): string {
  const before = parseVcards(source)[0];
  if (!before) return toVcard(c);
  const lines = source.replace(/\r?\n[ \t]/g, '').split(/\r?\n/).filter(Boolean);
  const set = (key: string, value: string) => {
    const at = lines.findIndex((l) => new RegExp(`^([\\w-]+\\.)?${key}[;:]`, 'i').test(l));
    if (at < 0) { if (value) lines.splice(lines.findIndex((l) => /^END:VCARD/i.test(l)), 0, `${key}:${value}`); return; }
    if (value) lines[at] = `${/^(?:[^":]|"[^"]*")*/.exec(lines[at]!)![0]}:${value}`; else lines.splice(at, 1);
  };
  if (c.name !== before.name) { set('FN', esc(c.name || c.email)); set('N', nameParts(c.name)); }
  if (c.email !== before.email) set('EMAIL', esc(c.email));
  if (c.phone !== before.phone) set('TEL', esc(c.phone));
  if (c.company !== before.company) set('ORG', esc(c.company));
  if (c.jobTitle !== before.jobTitle) set('TITLE', esc(c.jobTitle));
  if (c.address !== before.address) set('ADR', c.address && `;;${esc(c.address)};;;;`);
  if (c.notes !== before.notes) set('NOTE', esc(c.notes));
  return `${lines.map(fold).join('\r\n')}\r\n`;
}

/** Reads vCard 2.1, 3.0 and 4.0 as exported by Outlook, Apple, Google and phones. */
export function parseVcards(text: string): Card[] {
  const lines = text.replace(/=\r?\n(?=.)/g, (m, at: number, all: string) => (/QUOTED-PRINTABLE[^\n]*$/i.test(all.slice(Math.max(0, all.lastIndexOf('\n', at - 1)), at)) ? '' : m)).replace(/\r?\n[ \t]/g, '').split(/\r?\n/);
  const out: Card[] = [];
  let cur: Record<string, string> | null = null;
  for (const l of lines) {
    if (/^BEGIN:VCARD/i.test(l)) { cur = {}; continue; }
    if (/^END:VCARD/i.test(l) && cur) {
      const [family = '', given = ''] = parts(cur['N'] ?? '');
      const c = {
        name: unesc(cur['FN'] ?? '').trim() || `${given} ${family}`.trim(), email: unesc(cur['EMAIL'] ?? '').trim(), phone: unesc(cur['TEL'] ?? '').replace(/^tel:/i, '').trim(),
        company: parts(cur['ORG'] ?? '')[0] ?? '', jobTitle: unesc(cur['TITLE'] ?? '').trim(), address: parts(cur['ADR'] ?? '').filter(Boolean).join(', '), notes: unesc(cur['NOTE'] ?? '').trim(),
      };
      if (c.name || c.email) out.push(c);
      cur = null; continue;
    }
    const m = /^(?:[\w-]+\.)?([A-Za-z-]+)((?:;[^:]*)?):(.*)$/.exec(l);
    if (!cur || !m) continue;
    const key = m[1]!.toUpperCase();
    // The first entry is the main one.
    cur[key] ??= /QUOTED-PRINTABLE/i.test(m[2]!) ? Buffer.from(m[3]!.replace(/=([0-9A-F]{2})/gi, (_, h: string) => String.fromCharCode(parseInt(h, 16))), 'latin1').toString('utf8') : m[3]!;
  }
  return out;
}
