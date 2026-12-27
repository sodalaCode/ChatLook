// A small CalDAV/CardDAV server, just enough for the tests.
import { createServer, type IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
export interface FakeDav { url: string; items: Map<string, { body: string; etag: string }>; requests: string[]; busy: Map<string, string>; full: boolean; stop(): Promise<void> }

export async function fakeDav(password = 's3cret'): Promise<FakeDav> {
  const items: FakeDav['items'] = new Map(), requests: string[] = [], busy: FakeDav['busy'] = new Map();
  const state = { full: false };
  let n = 0;
  const read = async (req: IncomingMessage) => { const c: Buffer[] = []; for await (const x of req) c.push(x as Buffer); return Buffer.concat(c).toString('utf8'); };
  const collections: Record<string, string> = {
    '/cal/work/': '<d:displayname>Work</d:displayname><d:resourcetype><d:collection/><c:calendar/></d:resourcetype><i:calendar-color>#1F6A72FF</i:calendar-color>',
    '/cal/holidays/': '<d:displayname>Holidays</d:displayname><d:resourcetype><d:collection/><c:calendar/></d:resourcetype><d:current-user-privilege-set><d:privilege><d:read/></d:privilege></d:current-user-privilege-set>',
    '/cal/tasks/': '<d:displayname>Tasks</d:displayname><d:resourcetype><d:collection/><c:calendar/></d:resourcetype><c:supported-calendar-component-set><c:comp name="VTODO"/></c:supported-calendar-component-set>',
    '/card/people/': '<d:displayname>People</d:displayname><d:resourcetype><d:collection/><a:addressbook/></d:resourcetype>',
  };
  const inside = (c: string) => [...items].filter(([p]) => p.startsWith(c));
  const answer = (href: string, props: string) => `<d:response><d:href>${href}</d:href><d:propstat><d:prop>${props}</d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat><d:propstat><d:prop><d:owner/></d:prop><d:status>HTTP/1.1 404 Not Found</d:status></d:propstat></d:response>`;
  const server = createServer((req, res) => void (async () => {
    const path = new URL(req.url!, 'http://x').pathname, body = await read(req);
    requests.push(`${req.method} ${path}`);
    const multi = (inner: string) => { res.writeHead(207, { 'content-type': 'application/xml' }).end(`<?xml version="1.0"?><d:multistatus xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav" xmlns:a="urn:ietf:params:xml:ns:carddav" xmlns:i="http://apple.com/ns/ical/" xmlns:s="http://calendarserver.org/ns/">${inner}</d:multistatus>`); };
    if (req.headers.authorization !== `Basic ${Buffer.from(`otto:${password}`).toString('base64')}`) return res.writeHead(401).end();
    const etag = items.get(path)?.etag;
    switch (req.method) {
      case 'PROPFIND': {
        if (path.startsWith('/.well-known/')) return res.writeHead(301, { location: '/dav/' }).end();
        if (path === '/dav/') return multi(answer(path, '<d:current-user-principal><d:href>/me/</d:href></d:current-user-principal>'));
        if (path === '/me/') return multi(answer(path, '<c:calendar-home-set><d:href>/cal/</d:href></c:calendar-home-set><a:addressbook-home-set><d:href>/card/</d:href></a:addressbook-home-set><c:schedule-outbox-URL><d:href>/outbox/</d:href></c:schedule-outbox-URL><c:calendar-user-address-set><d:href>mailto:otto@company.test</d:href></c:calendar-user-address-set>'));
        const ctag = (c: string) => `<s:getctag>v${inside(c).map(([, i]) => i.etag).join()}</s:getctag>`;
        if (path === '/cal/' || path === '/card/') return multi(answer(path, '<d:resourcetype><d:collection/></d:resourcetype>') + Object.entries(collections).filter(([c]) => c.startsWith(path)).map(([c, p]) => answer(c, p + ctag(c))).join(''));
        if (collections[path]) return multi(answer(path, collections[path]) + inside(path).map(([p, i]) => answer(p, `<d:getetag>${esc(i.etag)}</d:getetag><d:resourcetype/>`)).join(''));
        return res.writeHead(404).end();
      }
      case 'REPORT': {
        const wanted = [...body.matchAll(/<d:href>([^<]+)</g)].map((m) => m[1]!), data = path.startsWith('/cal/') ? 'c:calendar-data' : 'a:address-data';
        return multi(inside(path).filter(([p]) => !wanted.length || wanted.includes(p)).map(([p, i]) => answer(p, `<d:getetag>${esc(i.etag)}</d:getetag>${wanted.length ? `<${data}>${esc(i.body)}</${data}>` : ''}`)).join(''));
      }
      case 'PUT':
        if (state.full) return res.writeHead(507).end();
        if ((req.headers['if-none-match'] === '*' && etag) || (req.headers['if-match'] && req.headers['if-match'] !== etag)) return res.writeHead(412).end();
        items.set(path, { body, etag: `"${++n}"` });
        return res.writeHead(etag ? 204 : 201, { etag: `"${n}"` }).end();
      case 'DELETE':
        if (req.headers['if-match'] && req.headers['if-match'] !== etag) return res.writeHead(412).end();
        return res.writeHead(items.delete(path) ? 204 : 404).end();
      case 'GET': return etag ? res.writeHead(200, { etag }).end(items.get(path)!.body) : res.writeHead(404).end();
      case 'POST': {
        const people = [...body.matchAll(/ATTENDEE:mailto:(.+?)\r/g)].map((m) => m[1]!);
        return res.writeHead(200, { 'content-type': 'application/xml' }).end(`<c:schedule-response xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav">${people.map((p) => `<c:response><c:recipient><d:href>mailto:${p}</d:href></c:recipient><c:request-status>${busy.has(p) ? '2.0;Success' : '3.7;Invalid'}</c:request-status>${busy.has(p) ? `<c:calendar-data>BEGIN:VCALENDAR\r\nVERSION:2.0\r\nBEGIN:VFREEBUSY\r\nFREEBUSY;FBTYPE=BUSY:${busy.get(p)}\r\nEND:VFREEBUSY\r\nEND:VCALENDAR\r\n</c:calendar-data>` : ''}</c:response>`).join('')}</c:schedule-response>`);
      }
      default: res.writeHead(405).end();
    }
  })());
  await new Promise<void>((ok) => { server.listen(0, '127.0.0.1', ok); });
  return Object.assign(state, { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/`, items, requests, busy, stop: () => new Promise<void>((ok) => { server.closeAllConnections(); server.close(() => ok()); }) });
}
