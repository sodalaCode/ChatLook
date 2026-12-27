import { lookup } from 'node:dns';
import { request as https } from 'node:https';
import { BlockList, isIP, type LookupFunction } from 'node:net';
import { t } from '../../shared/i18n.ts';
import type { ComposePayload } from '../../shared/types.ts';

// The address comes from a stranger's mail, so it must not reach devices in the user's own network.
const PRIVATE = new BlockList();
for (const [net, bits] of [['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['224.0.0.0', 3]] as const) PRIVATE.addSubnet(net, bits);
for (const [net, bits] of [['::', 127], ['64:ff9b::', 96], ['fc00::', 7], ['fe80::', 10], ['ff00::', 8]] as const) PRIVATE.addSubnet(net, bits, 'ipv6');
export const isPrivate = (address: string) => { const v4 = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address)?.[1] ?? address; return PRIVATE.check(v4, isIP(v4) === 6 ? 'ipv6' : 'ipv4'); };
export const publicOnly: LookupFunction = (host, options, done) => lookup(host, { ...options, all: true }, (e, found) => {
  if (e) return done(e, '', 0);
  if (!found.length || found.some((f) => isPrivate(f.address))) return done(new Error('Private address'), '', 0);
  if ((options as { all?: boolean }).all) (done as unknown as (e: null, list: typeof found) => void)(null, found); else done(null, found[0]!.address, found[0]!.family);
});

/** One-click unsubscribing as in RFC 8058: a single request without cookies, and no redirects are followed. */
export function unsubscribeByPost(url: string, request: typeof https = https, resolve: LookupFunction = publicOnly): Promise<void> {
  const u = new URL(url), failed = () => new Error(t('{host} did not accept the request. Please unsubscribe on the website of the sender.', { host: u.hostname }));
  if (isIP(u.hostname.replace(/^\[|\]$/g, ''))) return Promise.reject(failed());
  return new Promise((ok, no) => {
    const body = 'List-Unsubscribe=One-Click';
    const r = request(u, { method: 'POST', lookup: resolve, timeout: 20_000, headers: { 'content-type': 'application/x-www-form-urlencoded', 'content-length': body.length, 'user-agent': 'ChatLook' } }, (res) => { res.destroy(); if (res.statusCode! < 400) ok(); else no(failed()); });
    r.on('timeout', () => r.destroy()).on('error', () => no(failed())).on('close', () => no(failed())).end(body);
  });
}
export function unsubscribeMail(target: string, accountId: number, from: string): ComposePayload {
  const u = new URL(target);
  return {
    accountId, from, mode: 'new', to: [{ name: '', address: decodeURIComponent(u.pathname).split(',')[0]!.trim() }], cc: [], bcc: [], subject: (u.searchParams.get('subject') ?? 'unsubscribe').slice(0, 500), html: `<p>${(u.searchParams.get('body') ?? 'unsubscribe').slice(0, 1000).replace(/[&<>]/g, (c) => `&#${c.charCodeAt(0)};`)}</p>`,
    relatedMessageId: null, includeQuote: false, forwardAttachmentIds: [], attachments: [], importance: 'normal', requestReadReceipt: false,
  };
}
