import { request as https } from 'node:https';
import { isIP, type LookupFunction } from 'node:net';
import { t } from '../../shared/i18n.ts';
import { publicOnly } from '../mail/unsubscribe.ts';

const MAX_BYTES = 10 * 1024 * 1024, MAX_MS = 30_000, REDIRECTS = 4;
export interface Feed { text: string; etag: string }
export interface FeedOptions { request?: typeof https; resolve?: LookupFunction }

/** Turns what someone pastes (webcal:, webcals:, https:) into the address that is loaded. */
export function feedUrl(input: string): string {
  let u: URL;
  try { u = new URL(input.trim().replace(/^webcals?:/i, 'https:')); } catch { throw new Error(t('This is not a valid address.')); }
  if (u.protocol !== 'https:' || u.username || u.password) throw new Error(t('The address has to begin with https:// or webcal://.'));
  u.hash = '';
  return u.href;
}

/**
 * Loads a published calendar. The address may have come from anyone, so neither it nor a redirect
 * may lead into the user's own network, and size and time are limited. Null: nothing new since `etag`.
 */
export async function loadFeed(url: string, etag: string, { request = https, resolve = publicOnly }: FeedOptions = {}): Promise<Feed | null> {
  const until = Date.now() + MAX_MS;
  for (let left = REDIRECTS, at = url; left >= 0; left--) {
    const r = await get(at, at === url ? etag : '', until, request, resolve);
    if (!('to' in r)) return r.text === null ? null : { text: r.text, etag: r.etag };
    at = feedUrl(new URL(r.to, at).href);
  }
  throw new Error(t('The calendar could not be loaded.'));
}

type Reply = { text: string | null; etag: string } | { to: string };
function get(url: string, etag: string, until: number, request: typeof https, resolve: LookupFunction): Promise<Reply> {
  const u = new URL(url), failed = () => new Error(t('The calendar at {host} could not be loaded.', { host: u.hostname }));
  if (resolve === publicOnly && isIP(u.hostname.replace(/^\[|\]$/g, ''))) return Promise.reject(failed());
  return new Promise((ok, no) => {
    const r = request(u, { lookup: resolve, headers: { accept: 'text/calendar, text/plain;q=0.5', 'user-agent': 'ChatLook', ...(etag ? { 'if-none-match': etag } : {}) } }, (res) => {
      const status = res.statusCode!, to = res.headers.location;
      if (status === 304) { ok({ text: null, etag }); return void res.destroy(); }
      if (status >= 300 && status < 400 && to) { ok({ to }); return void res.destroy(); }
      if (status !== 200) return void res.destroy(failed());
      const parts: Buffer[] = [];
      let size = 0;
      res.on('data', (b: Buffer) => { size += b.length; if (size > MAX_BYTES) res.destroy(new Error(t('This calendar is too large.'))); else parts.push(b); });
      res.on('end', () => {
        const text = Buffer.concat(parts).toString('utf8').replace(/^\uFEFF/, '').trimStart();
        if (/^BEGIN:VCALENDAR/i.test(text)) ok({ text, etag: String(res.headers.etag ?? '').slice(0, 300) }); else no(new Error(t('There is no calendar at this address.')));
      });
      res.on('error', (e) => no(e instanceof Error && !('code' in e) ? e : failed()));
    });
    // One limit for everything: a server that sends a byte now and then must not hold the connection.
    const timer = setTimeout(() => r.destroy(), Math.max(1, until - Date.now()));
    timer.unref();
    r.on('error', () => no(failed())).on('close', () => { clearTimeout(timer); no(failed()); }).end();
  });
}
