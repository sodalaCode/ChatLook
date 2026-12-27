// Calendars and address books on CalDAV/CardDAV servers (RFC 4791, 6352, 6638), next to an IMAP mailbox.
import { randomUUID } from 'node:crypto';
import ICAL from 'ical.js';
import { t } from '../../shared/i18n.ts';
import { parseVcards, patchVcard, toVcard } from '../vcard.ts';
import { descendant, el, find, parseXml, textAt, type Xml, type XmlNode } from './ews/xml.ts';
import { AuthError, type Busy, type Provider, type RemoteCalendar, type RemoteContact } from './types.ts';

export interface DavOptions { url: string; username: string; password: string; email: string }
export interface DavCalendar extends RemoteCalendar { /** Changes whenever something in the calendar does. */ ctag: string }
/** Someone else changed the entry in the meantime. */
export class ConflictError extends Error { override name = 'ConflictError'; }

const NS = { 'xmlns:d': 'DAV:', 'xmlns:c': 'urn:ietf:params:xml:ns:caldav', 'xmlns:a': 'urn:ietf:params:xml:ns:carddav', 'xmlns:s': 'http://calendarserver.org/ns/', 'xmlns:i': 'http://apple.com/ns/ical/' };
const CHUNK = 50;
const isLoopback = (host: string) => /^(localhost|127\.\d+\.\d+\.\d+|\[::1\])$/.test(host);
/** "example.com" for "dav.example.com", "example.co.uk" for "dav.example.co.uk". */
const site = (host: string) => { const p = host.split('.'); return /^[\d.]+$/.test(host) ? host : p.slice(p.length > 2 && p.at(-2)!.length <= 3 ? -3 : -2).join('.'); };
const xmlOf = (x: Xml) => `<?xml version="1.0" encoding="utf-8"?>${x.xml}`;

interface Entry { href: string; props: Map<string, XmlNode> }
interface Answer { status: number; headers: Headers; body: string; url: string }

class DavClient {
  #o: DavOptions; #root: URL;
  constructor(o: DavOptions) {
    this.#o = o;
    try { this.#root = new URL(o.url); } catch { throw new Error(t('Please enter a complete address, e.g. https://dav.example.com/.')); }
    if (this.#root.protocol !== 'https:' && !isLoopback(this.#root.hostname)) throw new Error(t('The address of the calendar or contacts server has to start with https://.'));
  }
  get root() { return this.#root; }

  /** The password only goes to the server that was entered and to others of the same provider. */
  #check(url: string): URL {
    const u = new URL(url, this.#root);
    const same = u.origin === this.#root.origin || (u.protocol === 'https:' && site(u.hostname) === site(this.#root.hostname));
    if (!same) throw new Error(t('The server refers to an unknown address.'));
    return u;
  }

  async request(method: string, url: string, o: { body?: string; type?: string; headers?: Record<string, string> } = {}): Promise<Answer> {
    let at = this.#check(url);
    for (let hop = 0; ; hop++) {
      let res: Response, body: string;
      try {
        res = await fetch(at, {
          method, body: o.body, redirect: 'manual', signal: AbortSignal.timeout(60_000),
          headers: { authorization: `Basic ${Buffer.from(`${this.#o.username}:${this.#o.password}`).toString('base64')}`, ...(o.body !== undefined && { 'content-type': o.type ?? 'application/xml; charset=utf-8' }), ...o.headers },
        });
        body = await res.text();
      } catch { throw new Error(t('The server {host} cannot be reached.', { host: at.hostname })); }
      const target = res.headers.get('location');
      if (res.status >= 300 && res.status < 400 && target && hop < 5) { at = this.#check(new URL(target, at).href); continue; }
      if (res.status === 401) throw new AuthError(t('{host} does not accept the user name or password.', { host: at.hostname }));
      return { status: res.status, headers: res.headers, body, url: at.href };
    }
  }
  fail(a: Answer): never {
    if (a.status === 403) throw new Error(t('The server does not allow this.'));
    if (a.status === 507) throw new Error(t('The server has no space left.'));
    throw new Error(t('The server {host} rejected the request ({status}).', { host: new URL(a.url).hostname, status: a.status }));
  }

  /** Reads a multistatus answer; only properties that were found are included. */
  entries(a: Answer): Entry[] {
    if (a.status !== 207) this.fail(a);
    return parseXml(a.body).children.filter((r) => r.name === 'response').map((r) => {
      const props = new Map<string, XmlNode>();
      for (const s of r.children) if (s.name === 'propstat' && / 2\d\d( |$)/.test(textAt(s, 'status'))) for (const p of find(s, 'prop')?.children ?? []) props.set(p.name, p);
      return { href: new URL(textAt(r, 'href').trim(), a.url).href, props };
    });
  }
  async propfind(url: string, depth: 0 | 1, props: string[]): Promise<Entry[]> {
    return this.entries(await this.request('PROPFIND', url, { headers: { depth: String(depth) }, body: xmlOf(el('d:propfind', NS, el('d:prop', null, props.map((p) => el(p, null))))) }));
  }
  async report(url: string, body: Xml): Promise<Entry[]> { return this.entries(await this.request('REPORT', url, { headers: { depth: '1' }, body: xmlOf(body) })); }

  /** From whatever address was entered to the collections that hold the calendars or address books. */
  async home(kind: 'calendar' | 'addressbook'): Promise<{ homes: string[]; principal: Entry | null }> {
    const homeSet = `${kind}-home-set`, prefix = kind === 'calendar' ? 'c' : 'a';
    const props = ['d:current-user-principal', 'd:resourcetype', `${prefix}:${homeSet}`, 'c:schedule-outbox-URL', 'c:calendar-user-address-set'];
    const hrefs = (e: Entry | undefined, name: string) => (e?.props.get(name)?.children ?? []).filter((c) => c.name === 'href').map((c) => new URL(c.text.trim(), e!.href).href);
    let error: unknown = null;
    for (const url of new Set([this.#root.href, new URL(`/.well-known/${kind === 'calendar' ? 'caldav' : 'carddav'}`, this.#root).href, new URL('/', this.#root).href])) {
      try {
        const [e] = await this.propfind(url, 0, props);
        if (!e) continue;
        const principalUrl = hrefs(e, 'current-user-principal')[0];
        const principal = principalUrl ? (await this.propfind(principalUrl, 0, props))[0] ?? null : hrefs(e, homeSet).length ? e : null;
        if (find(e.props.get('resourcetype'), kind)) return { homes: [e.href], principal };
        const homes = hrefs(principal ?? e, homeSet);
        if (homes.length) return { homes, principal };
      } catch (x) {
        if (x instanceof AuthError) throw x; // the same password again would only count as another failed attempt
        error ??= x;
      }
    }
    throw error ?? new Error(kind === 'calendar' ? t('No calendar was found on this server.') : t('No address book was found on this server.'));
  }
  outbox(principal: Entry | null) {
    const at = (name: string) => find(principal?.props.get(name), 'href')?.text.trim();
    const box = at('schedule-outbox-URL');
    const me = (principal?.props.get('calendar-user-address-set')?.children ?? []).map((c) => c.text.trim()).find((x) => /^mailto:/i.test(x)) ?? `mailto:${this.#o.email}`;
    return box ? { url: new URL(box, principal!.href).href, me } : null;
  }

  async get(kind: 'calendar' | 'addressbook', collection: string, hrefs: string[]): Promise<{ href: string; etag: string; data: string }[]> {
    const p = kind === 'calendar' ? 'c' : 'a', data = kind === 'calendar' ? 'calendar-data' : 'address-data';
    const out: { href: string; etag: string; data: string }[] = [];
    for (let i = 0; i < hrefs.length; i += CHUNK) {
      const found = await this.report(collection, el(`${p}:${kind}-multiget`, NS, el('d:prop', null, el('d:getetag', null), el(`${p}:${data}`, null)), hrefs.slice(i, i + CHUNK).map((h) => el('d:href', null, new URL(h).pathname))));
      for (const e of found) if (e.props.has(data)) out.push({ href: e.href, etag: e.props.get('getetag')?.text ?? '', data: e.props.get(data)!.text });
    }
    return out;
  }
  /** Stores an entry unless it has changed since `etag`; without one it must not exist yet. Returns the new etag if the server tells it. */
  async put(href: string, body: string, type: string, etag: string | null): Promise<string> {
    const a = await this.request('PUT', href, { body, type: `${type}; charset=utf-8`, headers: etag ? { 'if-match': etag } : etag === null ? { 'if-none-match': '*' } : {} });
    if (a.status === 412) throw new ConflictError(t('The entry was changed on another device in the meantime. Please try again.'));
    if (a.status >= 300) this.fail(a);
    return a.headers.get('etag') ?? '';
  }
  async remove(href: string, etag: string) {
    const a = await this.request('DELETE', href, { headers: etag ? { 'if-match': etag } : {} });
    if (a.status === 412) throw new ConflictError(t('The entry was changed on another device in the meantime. Please try again.'));
    if (a.status >= 300 && a.status !== 404 && a.status !== 410) this.fail(a);
  }
}

const canWrite = (e: Entry) => { const p = e.props.get('current-user-privilege-set'); return !p || ['all', 'write', 'write-content', 'bind'].some((n) => descendant(p, n)); };

export class CalDav {
  #dav: DavClient; #home: ReturnType<DavClient['home']> | null = null;
  constructor(o: DavOptions) { this.#dav = new DavClient(o); }
  #where() { return this.#home ??= this.#dav.home('calendar').catch((e: unknown) => { this.#home = null; throw e; }); }

  async calendars(): Promise<DavCalendar[]> {
    const { homes } = await this.#where();
    const out: DavCalendar[] = [];
    for (const home of homes) {
      for (const e of await this.#dav.propfind(home, 1, ['d:displayname', 'd:resourcetype', 'd:current-user-privilege-set', 'd:sync-token', 's:getctag', 'c:supported-calendar-component-set', 'i:calendar-color'])) {
        const kinds = e.props.get('supported-calendar-component-set')?.children.map((c) => c.attrs.name) ?? [];
        if (!find(e.props.get('resourcetype'), 'calendar') || (kinds.length && !kinds.includes('VEVENT')) || out.some((c) => c.remoteId === e.href)) continue;
        const text = (n: string) => e.props.get(n)?.text.trim() ?? '';
        out.push({
          remoteId: e.href, name: text('displayname') || decodeURIComponent(new URL(e.href).pathname.split('/').filter(Boolean).at(-1) ?? ''), color: /^#[0-9a-f]{6}/i.exec(text('calendar-color'))?.[0] ?? '',
          writable: canWrite(e), primary: false, ctag: text('getctag') || text('sync-token'),
        });
      }
    }
    if (!out.length) throw new Error(t('No calendar was found on this server.'));
    (out.find((c) => c.writable) ?? out[0]!).primary = true;
    return out;
  }
  /** Which entries there are, and their versions. */
  async versions(calendar: string): Promise<Map<string, string>> {
    const found = await this.#dav.report(calendar, el('c:calendar-query', NS, el('d:prop', null, el('d:getetag', null)), el('c:filter', null, el('c:comp-filter', { name: 'VCALENDAR' }, el('c:comp-filter', { name: 'VEVENT' })))));
    return new Map(found.filter((e) => e.props.has('getetag')).map((e) => [e.href, e.props.get('getetag')!.text]));
  }
  load(calendar: string, hrefs: string[]) { return this.#dav.get('calendar', calendar, hrefs); }
  put(href: string, ics: string, etag: string | null) { return this.#dav.put(href, ics, 'text/calendar', etag); }
  remove(href: string, etag: string) { return this.#dav.remove(href, etag); }

  /** Asks the server's scheduling service, if it has one. */
  async freeBusy(addresses: string[], from: number, to: number): Promise<(Busy[] | null)[]> {
    const box = this.#dav.outbox((await this.#where()).principal);
    if (!box) return addresses.map(() => null);
    const stamp = (ms: number) => new Date(ms).toISOString().replace(/[-:]|\.\d{3}/g, '');
    const body = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//ChatLook//EN', 'METHOD:REQUEST', 'BEGIN:VFREEBUSY', `UID:${randomUUID()}`, `DTSTAMP:${stamp(Date.now())}`, `DTSTART:${stamp(from)}`, `DTEND:${stamp(to)}`,
      `ORGANIZER:${box.me}`, ...addresses.map((a) => `ATTENDEE:mailto:${a.replace(/[\r\n]/g, '')}`), 'END:VFREEBUSY', 'END:VCALENDAR', ''].join('\r\n');
    const a = await this.#dav.request('POST', box.url, { body, type: 'text/calendar; charset=utf-8' });
    if (a.status !== 200) return addresses.map(() => null);
    const found = new Map<string, Busy[]>();
    for (const r of parseXml(a.body).children) {
      const data = textAt(r, 'calendar-data');
      if (r.name !== 'response' || !data) continue;
      const v = new ICAL.Component(ICAL.parse(data)).getFirstSubcomponent('vfreebusy');
      const busy = (v?.getAllProperties('freebusy') ?? []).filter((p) => String(p.getParameter('fbtype') ?? 'BUSY').toUpperCase() !== 'FREE').flatMap((p) => p.getValues() as InstanceType<typeof ICAL.Period>[]);
      found.set((find(r, 'recipient', 'href')?.text ?? textAt(r, 'recipient')).trim().replace(/^mailto:/i, '').toLowerCase(), busy.map((p) => ({ start: p.start.toJSDate().getTime(), end: p.getEnd().toJSDate().getTime() })));
    }
    return addresses.map((x) => found.get(x.toLowerCase()) ?? null);
  }
}

/** Address books behind the same interface as the contacts of a mail server. */
export function createCardDav(o: DavOptions): NonNullable<Provider['contacts']> {
  const dav = new DavClient(o);
  let home: ReturnType<DavClient['home']> | null = null;
  const cards = new Map<string, { etag: string; source: string; contact: RemoteContact | null }>(), state = new Map<string, string>();
  const books = async () => {
    const { homes } = await (home ??= dav.home('addressbook').catch((e: unknown) => { home = null; throw e; }));
    const out: { href: string; ctag: string; writable: boolean }[] = [];
    for (const h of homes) for (const e of await dav.propfind(h, 1, ['d:resourcetype', 'd:current-user-privilege-set', 'd:sync-token', 's:getctag'])) {
      if (find(e.props.get('resourcetype'), 'addressbook')) out.push({ href: e.href, ctag: e.props.get('getctag')?.text || e.props.get('sync-token')?.text || '', writable: canWrite(e) });
    }
    if (!out.length) throw new Error(t('No address book was found on this server.'));
    return out;
  };
  const read = (href: string, etag: string, source: string) => {
    const c = /^(X-ADDRESSBOOKSERVER-)?KIND:group\s*$/im.test(source) ? undefined : parseVcards(source)[0];
    cards.set(href, { etag, source, contact: c ? { ...c, remoteId: href } : null });
  };
  /** The current version, so that a change does not undo what another device wrote. */
  const fresh = async (href: string) => { const a = await dav.request('GET', href); if (a.status !== 200) dav.fail(a); read(href, a.headers.get('etag') ?? '', a.body); return cards.get(href)!; };
  return {
    async list() {
      for (const b of await books()) {
        if (b.ctag && state.get(b.href) === b.ctag) continue;
        const now = new Map((await dav.propfind(b.href, 1, ['d:getetag', 'd:resourcetype'])).filter((e) => e.href !== b.href && e.props.has('getetag') && !find(e.props.get('resourcetype'), 'collection')).map((e) => [e.href, e.props.get('getetag')!.text]));
        for (const href of [...cards.keys()]) if (href.startsWith(b.href) && !now.has(href)) cards.delete(href);
        for (const c of await dav.get('addressbook', b.href, [...now].filter(([href, etag]) => cards.get(href)?.etag !== etag).map(([href]) => href))) read(c.href, c.etag, c.data);
        state.set(b.href, b.ctag);
      }
      return [...cards.values()].flatMap((c) => (c.contact ? [c.contact] : []));
    },
    async create(c) {
      const list = await books(), uid = randomUUID(), href = new URL(`${uid}.vcf`, (list.find((b) => b.writable) ?? list[0]!).href).href, source = toVcard(c, uid);
      read(href, await dav.put(href, source, 'text/vcard', null), source);
      return href;
    },
    async update(href, c) {
      const old = await fresh(href), source = patchVcard(old.source, c);
      read(href, await dav.put(href, source, 'text/vcard', old.etag || ''), source);
    },
    async remove(href) { await dav.remove(href, ''); cards.delete(href); },
  };
}
