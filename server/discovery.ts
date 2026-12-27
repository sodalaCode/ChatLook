import { resolveMx, resolveSrv } from 'node:dns/promises';
import { msg, t } from '../shared/i18n.ts';
import { site } from './mail/warnings.ts';
import type { AccountDefaults } from '../shared/types.ts';

type Found = Omit<AccountDefaults, 'email'>;
const NONE = { imapHost: '', imapPort: 993, imapSecure: true, smtpHost: '', smtpPort: 465, smtpSecure: true };
const imap = (imapHost: string, smtpHost: string, smtpPort = 465, hint = '', label = ''): Found =>
  ({ ...NONE, kind: 'imap', auth: 'password', imapHost, smtpHost, smtpPort, smtpSecure: smtpPort === 465, hint, label });
const MICROSOFT: Found = { ...NONE, kind: 'graph', auth: 'microsoft', hint: '', label: 'Microsoft 365 / Outlook.com' };
const GOOGLE: Found = { ...imap('imap.gmail.com', 'smtp.gmail.com', 465, msg('Without signing in with Google you need an app password (Google Account › Security).'), 'Gmail'), auth: 'google' };
const APP_PASSWORD = msg('This provider requires a separate app password for email programs.');

const DOMAINS: [string, Found][] = [
  ['gmail.com googlemail.com', GOOGLE],
  ['outlook.com outlook.de hotmail.com hotmail.de live.com live.de msn.com', MICROSOFT],
  ['gmx.de gmx.net gmx.at gmx.ch gmx.com', imap('imap.gmx.net', 'mail.gmx.net', 465, msg('POP3/IMAP has to be enabled in the GMX settings.'), 'GMX')],
  ['web.de', imap('imap.web.de', 'smtp.web.de', 587, msg('POP3/IMAP has to be enabled in the WEB.DE settings.'), 'WEB.DE')],
  ['t-online.de magenta.de', imap('secureimap.t-online.de', 'securesmtp.t-online.de', 465, msg('T-Online requires a separate “password for email programs”.'), 'Telekom')],
  ['freenet.de', imap('mx.freenet.de', 'mx.freenet.de', 587, '', 'freenet')],
  ['posteo.de posteo.net', imap('posteo.de', 'posteo.de', 465, '', 'Posteo')],
  ['mailbox.org', imap('imap.mailbox.org', 'smtp.mailbox.org', 465, '', 'mailbox.org')],
  ['icloud.com me.com mac.com', imap('imap.mail.me.com', 'smtp.mail.me.com', 587, APP_PASSWORD, 'iCloud')],
  ['yahoo.com yahoo.de ymail.com', imap('imap.mail.yahoo.com', 'smtp.mail.yahoo.com', 465, APP_PASSWORD, 'Yahoo')],
  ['aol.com aol.de', imap('imap.aol.com', 'smtp.aol.com', 465, APP_PASSWORD, 'AOL')],
  ['fastmail.com fastmail.fm', imap('imap.fastmail.com', 'smtp.fastmail.com', 465, APP_PASSWORD, 'Fastmail')],
];
/** Own domains: the mail exchanger tells who runs the mailbox. */
const EXCHANGERS: [RegExp, Found][] = [
  [/\.(protection\.outlook\.com|mx\.microsoft)$/i, MICROSOFT],
  [/\.(google|googlemail)\.com$/i, GOOGLE],
  [/\.(kundenserver\.de|ionos\.(de|com))$/i, imap('imap.ionos.de', 'smtp.ionos.de', 465, '', 'IONOS')],
  [/\.(rzone\.de|strato\.de)$/i, imap('imap.strato.de', 'smtp.strato.de', 465, '', 'STRATO')],
  [/mailbox\.org$/i, imap('imap.mailbox.org', 'smtp.mailbox.org', 465, '', 'mailbox.org')],
  [/posteo\.de$/i, imap('posteo.de', 'posteo.de', 465, '', 'Posteo')],
];

const GUESS = msg('The servers are a guess. Please check them against the details of your provider, or choose “Exchange” if the mailbox is on an Exchange server.');

const limit = <T>(p: Promise<T>, ms: number): Promise<T | null> => Promise.race([p.catch(() => null), new Promise<null>((r) => { setTimeout(r, ms, null).unref(); })]);

/** Reads the autoconfig format used by Thunderbird; only encrypted servers are accepted. */
export function parseAutoconfig(xml: string, email: string): Found | null {
  const server = (tag: string, type: string) => {
    for (const [, body = ''] of xml.matchAll(new RegExp(`<${tag}\\s+type="${type}"[^>]*>([\\s\\S]*?)</${tag}>`, 'gi'))) {
      const get = (n: string) => new RegExp(`<${n}>\\s*([^<]*?)\\s*</${n}>`, 'i').exec(body)?.[1] ?? '';
      const socket = get('socketType').toUpperCase(), host = get('hostname'), port = Number(get('port'));
      if (/^[a-z0-9.-]+$/i.test(host) && port && (socket === 'SSL' || socket === 'STARTTLS')) return { host, port, secure: socket === 'SSL', user: get('username') };
    }
    return null;
  };
  const inc = server('incomingServer', 'imap'), out = server('outgoingServer', 'smtp');
  if (!inc || !out) return null;
  const username = inc.user === '%EMAILLOCALPART%' ? email.split('@')[0]! : '';
  return { ...NONE, kind: 'imap', auth: 'password', imapHost: inc.host, imapPort: inc.port, imapSecure: inc.secure, smtpHost: out.host, smtpPort: out.port, smtpSecure: out.secure, username, hint: '', label: '' };
}

/** Such an answer is not protected: anyone in the same network could name a server of their own. Outside the domain the user has to confirm it (RFC 6186). */
export function fromSrv(domain: string, i: { name: string; port: number }, s: { name: string; port: number }): Found {
  const same = [i, s].every((x) => `.${x.name.toLowerCase().replace(/\.$/, '')}`.endsWith(`.${domain}`));
  return { ...NONE, kind: 'imap', auth: 'password', imapHost: i.name, imapPort: i.port, smtpHost: s.name, smtpPort: s.port, hint: same ? '' : GUESS, label: '', ...(same ? {} : { guessed: true }) };
}

export async function discover(email: string): Promise<AccountDefaults> {
  const domain = email.split('@')[1]?.trim().toLowerCase() ?? '';
  if (!/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(domain)) throw new Error(t('Please enter a complete email address.'));
  const preset = DOMAINS.find(([names]) => names.split(' ').includes(domain));
  if (preset) return { email, ...preset[1] };
  const mx = (await limit(resolveMx(domain), 5_000) ?? []).map((r) => r.exchange);
  for (const [pattern, found] of EXCHANGERS) if (mx.some((h) => pattern.test(h))) return { email, ...found };
  // Only the provider itself and the public directory (which gets just the domain) are asked.
  const xml = await Promise.all([`https://autoconfig.${domain}/mail/config-v1.1.xml`, `https://${domain}/.well-known/autoconfig/mail/config-v1.1.xml`, `https://autoconfig.thunderbird.net/v1.1/${domain}`]
    .map((url) => limit(fetch(url, { signal: AbortSignal.timeout(6_000) }).then((r) => (r.ok && r.url.startsWith('https:') ? r.text() : null)), 6_500)));
  for (const x of xml) { const found = x && parseAutoconfig(x, email); if (found) return { email, ...found }; }
  const [i, s] = await Promise.all([limit(resolveSrv(`_imaps._tcp.${domain}`), 4_000), limit(resolveSrv(`_submissions._tcp.${domain}`), 4_000)]);
  if (i?.[0]?.name && s?.[0]?.name) return { email, ...fromSrv(domain, i[0], s[0]) };
  return { email, ...imap(`imap.${domain}`, `smtp.${domain}`, 465, GUESS), guessed: true };
}

const DAV_HOSTS: [RegExp, string, string][] = [
  [/(^|\.)gmx\.(net|de|com)$/, 'https://caldav.gmx.net/', 'https://carddav.gmx.net/'],
  [/(^|\.)web\.de$/, 'https://caldav.web.de/', 'https://carddav.web.de/'],
  [/(^|\.)mail\.me\.com$/, 'https://caldav.icloud.com/', 'https://contacts.icloud.com/'],
  [/(^|\.)mailbox\.org$/, 'https://dav.mailbox.org/', 'https://dav.mailbox.org/'],
  [/(^|\.)posteo\.de$/, 'https://posteo.de:8443/', 'https://posteo.de:8443/'],
  [/(^|\.)fastmail\.com$/, 'https://caldav.fastmail.com/', 'https://carddav.fastmail.com/'],
  [/(^|\.)yahoo\.com$/, 'https://caldav.calendar.yahoo.com/', 'https://carddav.address.yahoo.com/'],
];
/** Whether a calendar server evidently belongs to the mailbox, so that it may get the same password without being asked. */
export function belongs(url: string, email: string, imapHost: string): boolean {
  if (!URL.canParse(url)) return false;
  const { host, hostname } = new URL(url), mail = imapHost.toLowerCase(), domain = email.split('@')[1]?.toLowerCase();
  return DAV_HOSTS.some(([re, ...urls]) => re.test(mail) && urls.some((u) => new URL(u).host === host)) || (!!domain && `.${hostname}`.endsWith(`.${domain}`)) || hostname === mail || (mail.split('.').length > 2 && site(hostname) === site(mail));
}
/** Where the calendar and address book of an IMAP account probably are. Only a suggestion: the user sees it before a password is sent. */
export async function discoverDav(email: string, imapHost: string): Promise<{ calendarUrl: string; contactsUrl: string }> {
  const known = DAV_HOSTS.find(([re]) => re.test(imapHost.toLowerCase()));
  if (known) return { calendarUrl: known[1], contactsUrl: known[2] };
  const domain = email.split('@')[1] ?? '';
  const at = async (service: string) => {
    const [r] = await limit(resolveSrv(`_${service}._tcp.${domain}`), 4_000) ?? [];
    const url = r && /^[a-z0-9.-]+$/i.test(r.name) ? `https://${r.name.replace(/\.$/, '')}${r.port === 443 ? '' : `:${r.port}`}/` : '';
    return belongs(url, email, imapHost) ? url : ''; // the answer is not protected, see above
  };
  const [calendarUrl, contactsUrl] = await Promise.all([at('caldavs'), at('carddavs')]);
  return { calendarUrl, contactsUrl };
}
