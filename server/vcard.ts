import type { Contact, ContactInput } from '../shared/types.ts';

const esc = (s: string) => s.replace(/\\/g, '\\\\').replace(/\r?\n/g, '\\n').replace(/([,;])/g, '\\$1');
const unesc = (s: string) => s.replace(/\\([nN,;\\:])/g, (_, c: string) => (c === 'n' || c === 'N' ? '\n' : c));
/** Splits at unescaped semicolons. */
const parts = (s: string) => (s.match(/(?:\\.|[^;\\])*(?:;|$)/g) ?? []).map((p) => unesc(p.replace(/;$/, '')).trim());

export function toVcard(c: Contact): string {
  const words = c.name.trim().split(/\s+/), last = words.length > 1 ? words.pop()! : '';
  return ['BEGIN:VCARD', 'VERSION:3.0', `FN:${esc(c.name || c.email)}`, `N:${esc(last)};${esc(words.join(' '))};;;`,
    c.email && `EMAIL;TYPE=INTERNET:${esc(c.email)}`, c.phone && `TEL:${esc(c.phone)}`, c.company && `ORG:${esc(c.company)}`, c.jobTitle && `TITLE:${esc(c.jobTitle)}`,
    c.address && `ADR:;;${esc(c.address)};;;;`, c.notes && `NOTE:${esc(c.notes)}`, 'END:VCARD', ''].filter((l, i, a) => l || i === a.length - 1).join('\r\n');
}

/** Reads vCard 2.1, 3.0 and 4.0 as exported by Outlook, Apple, Google and phones. */
export function parseVcards(text: string): Omit<ContactInput, 'accountId'>[] {
  const lines = text.replace(/=\r?\n(?=.)/g, (m, at: number, all: string) => (/QUOTED-PRINTABLE[^\n]*$/i.test(all.slice(Math.max(0, all.lastIndexOf('\n', at - 1)), at)) ? '' : m)).replace(/\r?\n[ \t]/g, '').split(/\r?\n/);
  const out: Omit<ContactInput, 'accountId'>[] = [];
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
