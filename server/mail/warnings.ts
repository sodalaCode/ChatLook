import { domainToUnicode } from 'node:url';
import { isIP } from 'node:net';
import sanitizeHtml from 'sanitize-html';
import { t } from '../../shared/i18n.ts';
import type { Address, MessageFull } from '../../shared/types.ts';
import type { Db, Row } from '../db.ts';
import type { MailStore } from './store.ts';

const FREE = /(^|\.)(gmail|googlemail|outlook|hotmail|live|yahoo|icloud|proton|protonmail|gmx|web|aol|mail|yandex|zoho)\.[a-z.]+$/i;
const RISKY = /\.(exe|scr|com|pif|bat|cmd|ps1|vbs?|vbe|jse?|wsf|wsh|hta|msi|msix|jar|lnk|url|iso|img|vhdx?|reg|chm|docm|xlsm|pptm|xlam|one|s?html?|svg)$/i;
const domainOf = (address: string) => address.split('@').at(-1)!.toLowerCase();
/** "mail.shop.co.uk" -> "shop.co.uk": who is responsible for a name, well enough for comparing two. */
export function site(host: string): string {
  const parts = host.toLowerCase().replace(/\.$/, '').split('.');
  return parts.slice(parts.length > 2 && parts.at(-1)!.length === 2 && parts.at(-2)!.length <= 3 ? -3 : -2).join('.');
}
/** Letters of different alphabets in one word pass for a well-known name. */
const mixed = (host: string) => domainToUnicode(host).split('.').some((l) => /\p{Script=Latin}/u.test(l) && /\p{Script=Cyrillic}|\p{Script=Greek}/u.test(l));

/** Every link with its address and the text it shows; return true to stop looking at them.
 *  A real parser instead of a pattern: it cannot be tricked by odd spelling and does not take longer for crafted mail. */
export function eachLink(html: string, look: (href: string, text: string) => boolean | void) {
  let done = false;
  if (/<a\b/i.test(html)) sanitizeHtml(html, { allowedTags: ['a'], allowedAttributes: { a: ['href'] }, exclusiveFilter: (f) => { if (f.tag === 'a' && !done) done = !!look(f.attribs.href ?? '', f.text.trim()); return false; } });
}

function links(html: string): string[] {
  const out: string[] = [];
  const look = (href: string, text: string) => {
    if (!/^\s*https?:/i.test(href) || !URL.canParse(href)) return;
    const host = new URL(href).hostname;
    if (isIP(host.replace(/^\[|\]$/g, '')) || mixed(host)) { out.push(t('A link leads to an address that hides its owner: {address}', { address: host })); return; }
    const shown = text.length < 2_000 ? /^(?:https?:\/\/)?((?:[\p{L}\d-]+\.)+[a-z]{2,})(?:[/?#:]\S*)?$/iu.exec(text)?.[1] : null;
    if (shown && site(shown) !== site(host)) out.push(t('A link shows {shown}, but leads to {address}.', { shown, address: host }));
  };
  eachLink(html, (href, text) => { look(href, text); return out.length >= 5; });
  return out;
}

/** Looks for the usual tricks, on this computer and without an AI. Few and certain hints are worth more than many. */
export function warnings(m: Row, role: string | null, store: MailStore, db: Db): string[] {
  if (['sent', 'drafts', 'outbox'].includes(role ?? '') || !m.from_addr) return [];
  const out: string[] = [], address = String(m.from_addr), domain = domainOf(address), headers = JSON.parse(m.headers) as Record<string, string>;
  const auth = headers['authentication-results'] ?? '', list = !!headers['list-unsubscribe'] && !/\bdmarc\s*=\s*fail/i.test(auth);
  if (/\bdmarc\s*=\s*fail/i.test(auth)) out.push(t('Your mail server could not confirm that this message really comes from {domain}.', { domain }));
  if (mixed(domain)) out.push(t('The address of the sender mixes letters of different alphabets: {address}', { address }));
  const inName = /[\w.+-]+@((?:[\w-]+\.)+[a-z]{2,})/i.exec(String(m.from_name).slice(0, 300));
  if (inName && site(inName[1]!) !== site(domain)) out.push(t('The name of the sender shows {shown}, but the message comes from {address}.', { shown: inName[0], address }));
  if (!list && !store.knows(address)) {
    const name = String(m.from_name).trim();
    const known = name.includes(' ') && [...db.all(`SELECT email AS address FROM contacts WHERE name = ? COLLATE NOCASE AND email <> ''`, name), ...db.all('SELECT email AS address FROM accounts WHERE name = ? COLLATE NOCASE', name)].map((r) => String(r.address));
    if (known && known.length && !known.some((k) => k.toLowerCase() === address.toLowerCase())) out.push(t('You know {name} under the address {known}, but this message comes from {address}.', { name, known: known[0]!, address }));
    const reply = (JSON.parse(m.reply_to_json) as Address[])[0]?.address;
    if (reply && site(domainOf(reply)) !== site(domain) && FREE.test(domainOf(reply)) && !FREE.test(domain)) out.push(t('Replies would go to {address}, not to the sender.', { address: reply }));
  }
  if (!list && m.html) out.push(...links(m.html));
  for (const a of db.all('SELECT filename FROM attachments WHERE message_id = ? AND inline = 0', m.id)) if (RISKY.test(a.filename)) out.push(t('The attachment {name} could run a program or open a deceptive page. Only open it if you were expecting it.', { name: a.filename }));
  const ai = db.get('SELECT warning FROM ai WHERE message_id = ?', m.id)?.warning as string | null | undefined;
  return [...new Set(ai ? [...out, ai] : out)].slice(0, 5);
}

/** How the sender of a newsletter wants to be told (RFC 2369 and 8058). */
export function unsubscribeWay(m: Row): MessageFull['unsubscribe'] {
  const headers = JSON.parse(m.headers) as Record<string, string>, ways = [...(headers['list-unsubscribe'] ?? '').matchAll(/<\s*([^<>\s]+)\s*>/g)].map((x) => x[1]!);
  const web = ways.find((w) => /^https:\/\//i.test(w) && URL.canParse(w)), mail = ways.find((w) => /^mailto:[^?]*@/i.test(w));
  if (web && /List-Unsubscribe=One-Click/i.test(headers['list-unsubscribe-post'] ?? '')) return { kind: 'click', target: web };
  if (mail) return { kind: 'mail', target: mail };
  return web ? { kind: 'web', target: web } : null;
}
