import test, { after, before, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { EventInput } from '../shared/types.ts';
import { parseMime } from '../server/mail/mime.ts';
import { createGraphProvider } from '../server/providers/graph.ts';
import { AuthError, NotSentError, type OutgoingMail, type Provider, type RemoteMessage, type SyncBatch } from '../server/providers/types.ts';

// ---------- a small stateful Graph ----------

type Json = Record<string, any>;
interface Req { method: string; path: string; params: URLSearchParams; headers: Record<string, string>; body: any; raw: string; inBatch: boolean }
interface Res { status: number; body?: unknown; headers?: Record<string, string> }
interface Fault { match: (r: Req) => boolean; times: number; res?: Res; after?: boolean }

const EXTRAS = ['singleValueExtendedProperties'];
const time = (t: string, timeZone = 'UTC') => ({ dateTime: `${t}.0000000`, timeZone });

class MockGraph {
  server!: Server; base = '';
  token = 'T1'; pageSize = 2;
  folders: Json[] = []; messages = new Map<string, Json>(); changes: { folder: string; id: string; removed?: boolean; props?: string[] }[] = [];
  oldestToken = 0; noExpandInDelta = false; noContentId = false; headersInDelta = true;
  sent: { mime?: Buffer; message?: Json }[] = [];
  uploads = new Map<string, { messageId: string; item: Json; data: Buffer; total: number }>();
  events: Json[] = []; eventCalls: { id: string; action: string; body: any }[] = [];
  contacts: Json[] = []; tasks: Json[] = []; categories: Json[] = [];
  autoReply: Json = { status: 'disabled', externalAudience: 'all', internalReplyMessage: '', externalReplyMessage: '' };
  requests: Req[] = []; faults: Fault[] = []; running = 0; peak = 0; next = 1; delay = 0;

  async start() {
    this.server = createServer((req, res) => void this.handle(req, res));
    await new Promise<void>((r) => this.server.listen(0, '127.0.0.1', r));
    this.base = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}/v1.0`;
  }
  reset() {
    const { server, base } = this;
    Object.assign(this, new MockGraph(), { server, base });
    const folder = (id: string, displayName: string, known: string | null, extra: Json = {}) => ({ id, displayName, known, parentFolderId: 'root', isHidden: false, ...extra });
    this.folders = [
      folder('F-in', 'Inbox', 'inbox'), folder('F-sent', 'Sent Items', 'sentitems'), folder('F-drafts', 'Drafts', 'drafts'),
      folder('F-trash', 'Deleted Items', 'deleteditems'), folder('F-junk', 'Junk Email', 'junkemail'), folder('F-hidden', 'Secret', null, { isHidden: true }),
      folder('F-p', 'Projects', null, { parentFolderId: 'F-in' }), folder('F-q', 'Q1/Q2', null, { parentFolderId: 'F-p' }),
      folder('F-sync', 'Sync Issues', 'syncissues'), folder('F-search', 'Search', null, { '@odata.type': '#microsoft.graph.mailSearchFolder' }),
    ];
  }

  // state changes
  add(over: Json = {}): Json {
    const id = over.id ?? `M${this.next++}`;
    const m: Json = {
      id, parentFolderId: 'F-in', internetMessageId: `<${id}@example.com>`, subject: `Subject ${id}`,
      from: { emailAddress: { name: 'Anna', address: 'anna@example.com' } }, toRecipients: [{ emailAddress: { name: 'Me', address: 'me@company.example' } }],
      ccRecipients: [], bccRecipients: [], replyTo: [], receivedDateTime: new Date(Date.now() - 3_600_000 * (100 - this.next)).toISOString(),
      body: { contentType: 'html', content: `<p>Text ${id}</p>` }, isRead: false, isDraft: false, flag: { flagStatus: 'notFlagged' }, importance: 'normal',
      categories: [], hasAttachments: false, internetMessageHeaders: [], attachments: [], ...over,
    };
    this.messages.set(id, m);
    this.changes.push({ folder: m.parentFolderId, id });
    return m;
  }
  patch(id: string, props: Json) {
    const m = this.messages.get(id)!;
    Object.assign(m, props);
    this.changes.push({ folder: m.parentFolderId, id, props: Object.keys(props) });
  }
  drop(id: string) { const m = this.messages.get(id)!; this.messages.delete(id); this.changes.push({ folder: m.parentFolderId, id, removed: true }); }
  relocate(id: string, folder: string) {
    const m = this.messages.get(id)!;
    this.changes.push({ folder: m.parentFolderId, id, removed: true }, { folder, id });
    m.parentFolderId = folder;
  }

  // plumbing
  async handle(req: IncomingMessage, res: ServerResponse) {
    this.peak = Math.max(this.peak, ++this.running);
    try {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      const raw = Buffer.concat(chunks);
      if (this.delay) await new Promise((r) => setTimeout(r, this.delay));
      const out = await this.dispatch(req.method!, req.url!, req.headers as Record<string, string>, raw, false);
      if (out === 'drop') { res.destroy(); return; }
      const binary = Buffer.isBuffer(out.body);
      res.writeHead(out.status, { ...(!binary && { 'content-type': 'application/json' }), ...out.headers });
      res.end(out.body === undefined ? undefined : binary ? out.body : JSON.stringify(out.body));
    } catch (e) { console.error('mock failed', e); res.writeHead(500).end(); } finally { this.running--; }
  }
  async dispatch(method: string, url: string, headers: Record<string, string>, raw: Buffer, inBatch: boolean): Promise<Res | 'drop'> {
    const u = new URL(url, 'http://x');
    const text = raw.toString('utf8');
    const path = decodeURIComponent(u.pathname.replace(/^\/v1\.0/, ''));
    const lower = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
    const r: Req = { method, path, params: u.searchParams, headers: lower, raw: text, inBatch, body: /json/.test(lower['content-type'] ?? '') && text ? JSON.parse(text) : raw };
    this.requests.push(r);
    const fault = this.faults.find((f) => f.times > 0 && f.match(r));
    if (fault) {
      fault.times--;
      if (fault.after) await this.route(r);
      return fault.res ?? 'drop';
    }
    if (path.startsWith('/upload/')) return this.upload(r);
    if (!inBatch && lower.authorization !== `Bearer ${this.token}`) return fail(401, 'InvalidAuthenticationToken');
    if (!/IdType="ImmutableId"/.test(lower.prefer ?? '')) return fail(400, 'TestPreferMissing');
    return this.route(r);
  }

  view(m: Json, r: Req, partial?: string[]): Json {
    const select = r.params.get('$select')?.split(',');
    const out: Json = m['@odata.type'] ? { '@odata.type': m['@odata.type'] } : {};
    for (const key of Object.keys(m)) {
      if (EXTRAS.includes(key)) { if (r.params.get('$expand')?.includes(key) && !partial) out[key] = m[key]; continue; }
      if (key === 'attachments' || key === 'mime' || key === 'known') continue;
      if (key === 'id' || (!select || select.includes(key)) && (!partial || partial.includes(key))) out[key] = m[key];
    }
    if (!select) delete out.internetMessageHeaders;
    return out;
  }
  paged(items: Json[], r: Req): Res {
    const skip = Number(r.params.get('$skip') ?? 0);
    const q = new URLSearchParams(r.params); q.set('$skip', String(skip + this.pageSize));
    const more = skip + this.pageSize < items.length;
    return ok({ value: items.slice(skip, skip + this.pageSize), ...(more && { '@odata.nextLink': `${this.base}${encodeURI(r.path)}?${q}` }) });
  }

  delta(folder: string, r: Req): Res {
    if (this.noExpandInDelta && r.params.has('$expand')) return fail(400, 'ErrorInvalidRequest');
    const seen = r.params.get('$deltatoken');
    const link = (params: Record<string, string>) => {
      const q = new URLSearchParams(r.params); q.delete('$deltatoken'); q.delete('$skiptoken');
      for (const [k, v] of Object.entries(params)) q.set(k, v);
      return `${this.base}/me/mailFolders/${folder}/messages/delta?${q}`;
    };
    if (seen !== null) {
      if (Number(seen) < this.oldestToken) return fail(410, 'syncStateNotFound');
      const value = this.changes.slice(Number(seen)).filter((c) => c.folder === folder).map((c) => {
        const m = this.messages.get(c.id);
        return c.removed || !m ? { id: c.id, '@removed': { reason: 'deleted' } } : this.view(m, r, c.props);
      });
      return ok({ value, '@odata.deltaLink': link({ $deltatoken: String(this.changes.length) }) });
    }
    const [skip, at] = (r.params.get('$skiptoken') ?? `0.${this.changes.length}`).split('.').map(Number) as [number, number];
    if (at < this.oldestToken) return fail(410, 'syncStateNotFound');
    const since = Date.parse(/receivedDateTime ge (\S+)/.exec(r.params.get('$filter') ?? '')?.[1] ?? '1970-01-01');
    const list = [...this.messages.values()].filter((m) => m.parentFolderId === folder && Date.parse(m.receivedDateTime) >= since)
      .sort((a, b) => b.receivedDateTime.localeCompare(a.receivedDateTime));
    list.splice(5000); // documented limit of a filtered round
    const value = list.slice(skip, skip + this.pageSize).map((m) => {
      const v = this.view(m, r); if (!this.headersInDelta) delete v.internetMessageHeaders; return v;
    });
    const done = skip + this.pageSize >= list.length;
    return ok({ value, ...(done ? { '@odata.deltaLink': link({ $deltatoken: String(at) }) } : { '@odata.nextLink': link({ $skiptoken: `${skip + this.pageSize}.${at}` }) }) });
  }

  upload(r: Req): Res {
    const session = this.uploads.get(r.path.split('/')[2]!)!;
    if (r.headers.authorization) return fail(400, 'TokenLeakedToUploadHost');
    const [, start, end, total] = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(r.headers['content-range']!)!.map(Number) as [number, number, number, number];
    const chunk = r.body as Buffer;
    if (start !== session.data.length || end - start + 1 !== chunk.length || total !== session.total || (end + 1 !== total && chunk.length % (320 * 1024))) return fail(400, 'BadRange');
    session.data = Buffer.concat([session.data, chunk]);
    if (session.data.length < total) return ok({ nextExpectedRanges: [String(session.data.length)] });
    this.messages.get(session.messageId)!.attachments.push({ ...session.item, contentBytes: session.data.toString('base64') });
    return { status: 201 };
  }

  async route(r: Req): Promise<Res> {
    const { method, path, body } = r;
    const parts = path.split('/').slice(1); // me, …
    if (path === '/$batch') {
      assert.ok(body.requests.length <= 20);
      const responses = await Promise.all(body.requests.map(async (p: Json) => {
        const res = await this.dispatch(p.method, `/v1.0${p.url}`, p.headers ?? {}, Buffer.from(p.body ? JSON.stringify(p.body) : ''), true);
        return res === 'drop' ? null : { id: p.id, ...res };
      }));
      return ok({ responses: responses.filter(Boolean).reverse() });
    }
    if (parts[1] === 'mailFolders') {
      const f = this.folders.find((x) => x.id === parts[2] || x.known === parts[2]);
      if (!parts[2] || parts[3] === 'childFolders') {
        const parent = parts[2] ?? 'root';
        if (method === 'POST') { this.folders.push({ id: `F${this.next++}`, displayName: body.displayName, parentFolderId: parent }); return ok({}, 201); }
        const count = (id: string, key: string) => [...this.messages.values()].filter((m) => m.parentFolderId === id && (key === 'all' || !m.isRead)).length;
        return this.paged(this.folders.filter((x) => x.parentFolderId === parent).map((x) => ({
          ...x, known: undefined, childFolderCount: this.folders.filter((c) => c.parentFolderId === x.id).length, totalItemCount: count(x.id, 'all'), unreadItemCount: count(x.id, 'unread'),
        })), r);
      }
      if (!f) return fail(404, 'ErrorItemNotFound');
      if (parts[4] === 'delta') return this.delta(f.id, r);
      if (parts[3] === 'messages') {
        const search = r.params.get('$search');
        if (search) {
          if (r.params.has('$filter') || r.params.has('$orderby')) return fail(400, 'SearchWithFilter');
          const parts = /^"([^"]*)"$/.exec(search)![1]!.split(' AND ');
          return this.paged([...this.messages.values()].filter((m) => m.parentFolderId === f.id && parts.every((p) => {
            const day = /^received([<>])=(\S+)$/.exec(p);
            if (day) return day[1] === '>' ? m.receivedDateTime.slice(0, 10) >= day[2]! : m.receivedDateTime.slice(0, 10) <= day[2]!;
            const [, field, word] = /^(?:(\w+):)?\(?(.*?)\)?$/.exec(p)!;
            return (field === 'subject' ? m.subject : `${m.subject} ${m.body.content}`).toLowerCase().includes(word!.toLowerCase());
          })).sort((a, b) => b.receivedDateTime.localeCompare(a.receivedDateTime)).map((m) => this.view(m, r)), r);
        }
        const [, from, to] = /receivedDateTime ge (\S+) and receivedDateTime l[et] (\S+)/.exec(r.params.get('$filter')!)!;
        return this.paged([...this.messages.values()].filter((m) => m.parentFolderId === f.id && m.receivedDateTime >= from! && m.receivedDateTime <= to!)
          .sort((a, b) => b.receivedDateTime.localeCompare(a.receivedDateTime)).map((m) => this.view(m, r)), r);
      }
      if (method === 'PATCH') { f.displayName = body.displayName; return ok(f); }
      if (method === 'DELETE') { this.folders.splice(this.folders.indexOf(f), 1); return { status: 204 }; }
      return ok({ id: f.id });
    }
    if (parts[1] === 'messages') return this.message(r, parts);
    if (path === '/me/sendMail') { this.sent.push({ mime: Buffer.from(r.raw, 'base64') }); return { status: 202 }; }
    if (path === '/me/calendars') return this.paged([{ id: 'CAL', name: 'Calendar', hexColor: '', canEdit: true, isDefaultCalendar: true }, { id: 'TEAM', name: 'Team', hexColor: '#1f6a72', canEdit: false }], r);
    if (path === '/me/calendar/getSchedule') return ok({ value: body.schedules.map((s: string) => (s.startsWith('unknown') ? { scheduleId: s, error: { responseCode: 'ErrorMailRecipientNotFound' } }
      : { scheduleId: s, scheduleItems: [{ status: 'busy', start: { dateTime: '2027-01-12T09:00:00.0000000', timeZone: 'UTC' }, end: { dateTime: '2027-01-12T10:00:00.0000000', timeZone: 'UTC' } }, { status: 'free', start: { dateTime: '2027-01-12T12:00:00.0000000', timeZone: 'UTC' }, end: { dateTime: '2027-01-12T13:00:00.0000000', timeZone: 'UTC' } }] })) });
    if (parts[1] === 'calendars' && parts[3] === 'calendarView') return this.paged(this.events.filter((e) => e.calendar === parts[2]), r);
    if (parts[1] === 'calendars' && parts[3] === 'events') return this.event(r, ['me', 'events', ...parts.slice(4)]);
    if (path === '/me/calendarView') return this.paged(this.events.filter((e) => e.type !== 'seriesMaster'), r);
    if (parts[1] === 'events') return this.event(r, parts);
    if (parts[1] === 'contacts') return this.crud(this.contacts, 'C', r, parts[2]);
    if (path === '/me/todo/lists') return this.paged([{ id: 'L0', wellknownListName: 'none' }, { id: 'L1', wellknownListName: 'flaggedEmails' }, { id: 'L2', wellknownListName: 'defaultList' }], r);
    if (path.startsWith('/me/todo/lists/L2/tasks')) return this.crud(this.tasks, 'T', r, parts[5]);
    if (path === '/me/outlook/masterCategories') return method === 'POST' ? this.crud(this.categories, 'K', r, undefined) : this.paged(this.categories, r);
    if (path === '/me/mailboxSettings/automaticRepliesSetting') return ok(this.autoReply);
    if (path === '/me/mailboxSettings') { Object.assign(this.autoReply, body.automaticRepliesSetting); return ok({}); }
    return fail(404, 'TestUnknownPath');
  }

  crud(list: Json[], prefix: string, r: Req, id: string | undefined): Res {
    if (!id) {
      if (r.method === 'GET') return this.paged(list, r);
      const item = { id: `${prefix}${this.next++}`, ...r.body }; list.push(item); return ok(item, 201);
    }
    const item = list.find((x) => x.id === id);
    if (!item) return fail(404, 'ErrorItemNotFound');
    if (r.method === 'PATCH') Object.assign(item, r.body);
    if (r.method === 'DELETE') { list.splice(list.indexOf(item), 1); return { status: 204 }; }
    return ok(item);
  }

  async message(r: Req, parts: string[]): Promise<Res> {
    const { method, body } = r;
    const [, , id, sub, attachmentId] = parts;
    if (!id) {
      const mime = Buffer.from(r.raw, 'base64'); const p = await parseMime(mime);
      const m = this.add({
        parentFolderId: 'F-drafts', isDraft: true, subject: p.subject, mime, internetMessageId: p.messageId, body: { contentType: 'html', content: p.html },
        bccRecipients: p.bcc.map((a) => ({ emailAddress: a })), attachments: p.attachments.map((a) => ({ name: a.filename, size: a.size })),
      });
      return ok(this.view(m, r), 201);
    }
    const m = this.messages.get(id);
    if (!m) return fail(404, 'ErrorItemNotFound');
    if (sub === 'attachments') {
      if (attachmentId === 'createUploadSession') {
        const key = `U${this.next++}`;
        this.uploads.set(key, { messageId: id, item: body.AttachmentItem, data: Buffer.alloc(0), total: body.AttachmentItem.size });
        return ok({ uploadUrl: `${this.base.replace('/v1.0', '')}/upload/${key}?authtoken=s3cret` }, 201);
      }
      if (method === 'POST') { m.attachments.push(body); return ok({}, 201); }
      if (!attachmentId) {
        if (this.noContentId && r.params.get('$select')?.includes('contentId')) return fail(400, 'BadRequest');
        return this.paged(m.attachments.map(({ contentBytes: _, ...a }: Json) => ({ ...a, ...(!r.params.get('$select')?.includes('fileAttachment/contentId') && { contentId: undefined }) })), r);
      }
      const a = m.attachments.find((x: Json) => x.id === attachmentId);
      if (parts[5] === '$value') return a['@odata.type']?.includes('reference') ? fail(405, 'ErrorInvalid') : { status: 200, body: Buffer.from(a.contentBytes, 'base64') };
      return ok(a);
    }
    if (sub === '$value') return { status: 200, body: m.mime };
    if (sub === 'move') { this.relocate(id, body.destinationId); return ok({ id }, 201); }
    if (sub === 'permanentDelete') { this.drop(id); return { status: 204 }; }
    if (sub === 'send') { this.messages.delete(id); this.sent.push({ message: m }); return { status: 202 }; }
    if (method === 'DELETE') { this.drop(id); return { status: 204 }; }
    if (method === 'PATCH') { this.patch(id, body); return ok(this.view(m, r)); }
    return ok({ ...this.view(m, r), ...(r.params.get('$expand')?.includes('eventMessage/event') && { event: m.event }) });
  }

  event(r: Req, parts: string[]): Res {
    const [, , id, action] = parts;
    if (!id) { const e = { id: `E${this.next++}`, ...r.body }; this.events.push(e); return ok(e, 201); }
    const e = this.events.find((x) => x.id === id);
    if (!e) return fail(404, 'ErrorItemNotFound');
    if (r.method !== 'GET') this.eventCalls.push({ id, action: action ?? r.method, body: r.method === 'DELETE' ? null : r.body });
    if (action) return { status: 202 };
    if (r.method === 'DELETE') { this.events.splice(this.events.indexOf(e), 1); return { status: 204 }; }
    if (r.method === 'PATCH') Object.assign(e, r.body);
    return ok(e);
  }
}
const ok = (body: unknown, status = 200): Res => ({ status, body });
const fail = (status: number, code: string, headers?: Record<string, string>): Res => ({ status, body: { error: { code, message: 'anna@example.com: confidential' } }, headers });

// ---------- helpers ----------

const mock = new MockGraph();
let provider: Provider;
let forced = 0;
before(() => mock.start());
after(() => { mock.server.closeAllConnections(); mock.server.close(); });
beforeEach(async () => {
  await provider?.close();
  mock.reset(); forced = 0;
  provider = createGraphProvider({
    email: 'me@company.example', baseUrl: mock.base, pollMs: 15,
    getToken: async (force) => { if (force) forced++; return `T${1 + forced}`; },
  });
});

/** Applies batches the way the sync engine does. */
class Store {
  messages = new Map<string, RemoteMessage>(); state: string | null = null; batches: SyncBatch[] = [];
  since = Date.now() - 30 * 86_400_000;
  async sync(folder = 'F-in', maxBatches = Infinity) {
    this.batches = [];
    for await (const b of provider.sync(folder, { syncState: this.state, since: this.since, known: () => new Set(this.messages.keys()) })) {
      this.batches.push(b);
      if (b.reset) this.messages.clear();
      for (const m of b.upserts ?? []) this.messages.set(m.remoteId, m);
      for (const f of b.flags ?? []) Object.assign(this.messages.get(f.remoteId)!, f);
      for (const id of b.deletes ?? []) this.messages.delete(id);
      if (b.syncState) this.state = b.syncState;
      if (this.batches.length >= maxBatches) break;
    }
    return this;
  }
}
const count = (match: (r: Req) => boolean) => mock.requests.filter(match).length;
const fault = (match: Fault['match'], res?: Res, times = 1, after = false) => mock.faults.push({ match, res, times, after });
const until = async (done: () => boolean) => { for (let i = 0; i < 300 && !done(); i++) await new Promise((r) => setTimeout(r, 10)); assert.ok(done()); };
const mail = (over: Partial<OutgoingMail> = {}): OutgoingMail => ({
  from: { name: 'Me', address: 'me@company.example' }, to: [{ name: 'Anna', address: 'anna@example.com' }], cc: [], bcc: [], subject: 'Regards, Müller', html: '<p>Hello</p>', text: 'Hello',
  messageId: '<new@company.example>', inReplyTo: '', references: [], importance: 'normal', requestReadReceipt: false, attachments: [], ...over,
});

// ---------- tests ----------

test('folders: nested, with roles and pages, without hidden, technical and search folders', async () => {
  const folders = await provider.listFolders();
  const by = Object.fromEntries(folders.map((f) => [f.remoteId, f]));
  assert.equal(by['F-in']!.role, 'inbox');
  assert.equal(by['F-sent']!.role, 'sent');
  assert.equal(by['F-trash']!.role, 'trash'); // there is no archive in this mailbox
  assert.equal(by['F-q']!.path, 'Inbox/Projects/Q1/Q2');
  assert.equal(by['F-q']!.parentRemoteId, 'F-p');
  assert.equal(by['F-in']!.parentRemoteId, null);
  assert.deepEqual(['F-hidden', 'F-sync', 'F-search'].filter((id) => by[id]), []);
  await provider.createFolder('F-p', 'New');
  await provider.renameFolder('F-p', 'Renamed');
  assert.ok((await provider.listFolders()).some((f) => f.path === 'Inbox/Renamed/New'));
});

test('first sync: newest first in resumable pages, then only changes', async () => {
  for (let i = 0; i < 5; i++) mock.add();
  mock.add({ id: 'old', receivedDateTime: '2020-01-01T00:00:00Z' });
  const store = new Store();
  await store.sync('F-in', 1); // interrupted after the first page
  assert.deepEqual([...store.messages.keys()], ['M5', 'M4']);
  await store.sync();
  assert.deepEqual([...store.messages.keys()], ['M5', 'M4', 'M3', 'M2', 'M1']);
  const m = store.messages.get('M1')!;
  assert.deepEqual([m.subject, m.messageId, m.html, m.text, m.from.address], ['Subject M1', '<M1@example.com>', '<p>Text M1</p>', 'Text M1', 'anna@example.com']);

  await store.sync();
  assert.deepEqual(store.batches.map((b) => Object.keys(b)), [['syncState']]);

  mock.patch('M1', { isRead: true });                           // Graph names only what changed
  mock.patch('M2', { flag: { flagStatus: 'flagged' }, singleValueExtendedProperties: [{ id: 'Integer 0x1081', value: '103' }] });
  mock.drop('M3'); mock.add({ id: 'new' });
  mock.patch('old', { isRead: true });                          // outside the synchronized period
  await store.sync();
  assert.equal(store.messages.get('M1')!.seen, true);
  assert.equal(store.messages.get('M1')!.flagged, false);
  assert.deepEqual([store.messages.get('M2')!.flagged, store.messages.get('M2')!.answered], [true, true]);
  assert.deepEqual([...store.messages.keys()].sort(), ['M1', 'M2', 'M4', 'M5', 'new']);
  assert.deepEqual(store.batches[0]!.upserts!.map((u) => u.remoteId), ['new']); // flags did not cause full downloads
  assert.deepEqual(store.batches[0]!.deletes, ['M3']);
});

test('search on the server: query and dates, mail that is already here is left out', async () => {
  const at = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString();
  for (const [i, days] of [400, 300, 200].entries()) mock.add({ id: `old${i}`, subject: `Rent ${i}`, receivedDateTime: at(days), body: { contentType: 'html', content: `<p>harbour ${i}</p>` }, isRead: i === 2 });
  mock.add({ id: 'other', receivedDateTime: at(400) });
  const search = async (t: object, known: string[] = [], limit = 10) => (await provider.search!('F-in', { words: [], ...t }, new Set(known), limit)).map((m) => m.subject);
  const rent = { field: 'subject' as const, text: 'rent', exact: false }, harbour = { field: null, text: 'harbour', exact: false };
  assert.deepEqual((await search({ words: [rent, harbour] })).sort(), ['Rent 0', 'Rent 1', 'Rent 2']);
  assert.deepEqual(await search({ words: [rent] }, ['old2'], 1), ['Rent 1']);
  assert.deepEqual((await search({ words: [rent], before: Date.parse(at(250)) })).sort(), ['Rent 0', 'Rent 1']);
  assert.deepEqual(await search({ words: [rent], seen: false, after: Date.parse(at(350)) }), ['Rent 1']);
  assert.deepEqual((await search({ after: Date.parse(at(350)) })).sort(), ['Rent 1', 'Rent 2']);
  assert.deepEqual(await search({ words: [{ ...harbour, text: 'x" OR "harbour', exact: true }] }), []);
});

test('an expired delta token resets the folder', async () => {
  mock.add(); mock.add();
  const store = await new Store().sync();
  mock.drop('M1'); mock.add(); mock.oldestToken = mock.changes.length;
  await store.sync();
  assert.equal(store.batches[0]!.reset, true);
  assert.deepEqual([...store.messages.keys()].sort(), ['M2', 'M3']);
});

test('a folder larger than the limit of a filtered delta round is completed by listing the rest', async () => {
  const now = Date.now();
  for (let i = 0; i < 5300; i++) mock.add({ receivedDateTime: new Date(now - i * 60_000).toISOString() });
  mock.pageSize = 200;
  const store = await new Store().sync('F-in', 26); // interrupted within the second phase
  assert.equal(store.messages.size, 5199); // the boundary message comes twice
  await store.sync();
  assert.equal(store.messages.size, 5300);
  await store.sync();
  assert.equal(store.batches.length, 1);
});

test('missing headers and an unsupported $expand are made up for by single requests', async () => {
  mock.headersInDelta = false; mock.noExpandInDelta = true;
  mock.add({
    internetMessageHeaders: [{ name: 'References', value: '<a@x>\r\n <b@x>' }, { name: 'In-Reply-To', value: '<b@x>' }, { name: 'List-Id', value: 'List <l.x>' }, { name: 'Received', value: 'any' }],
    singleValueExtendedProperties: [{ id: 'Integer 0x1081', value: '102' }],
  });
  const m = (await new Store().sync()).messages.get('M1')!;
  assert.deepEqual([m.references, m.inReplyTo, m.answered], [['<a@x>', '<b@x>'], '<b@x>', true]);
  assert.deepEqual(m.headers, { 'list-id': 'List <l.x>' });
});

test('threading of own mail comes from MAPI properties, without extra requests', async () => {
  mock.headersInDelta = false;
  mock.add({
    parentFolderId: 'F-sent', from: { emailAddress: { address: 'Me@company.example' } },
    singleValueExtendedProperties: [{ id: 'String 0x1042', value: '<b@x>' }, { id: 'String 0x1039', value: '<a@x> <b@x>' }],
  });
  const m = (await new Store().sync('F-sent')).messages.get('M1')!;
  assert.deepEqual([m.references, m.inReplyTo], [['<a@x>', '<b@x>'], '<b@x>']);
  assert.equal(count((r) => r.path === '/$batch'), 0);
});

test('one unreadable message does not block the folder', async () => {
  mock.headersInDelta = false;
  mock.add(); mock.add();
  fault((r) => r.path === '/me/messages/M1', fail(500, 'ErrorMimeContentConversionFailed'), 9);
  assert.equal((await new Store().sync()).messages.size, 2);
});

test('inline images are embedded, attachments listed and downloadable, plain text recognized', async () => {
  const png = Buffer.from('PNG').toString('base64');
  mock.add({
    hasAttachments: true, body: { contentType: 'html', content: '<p>Logo <img src="cid:logo%40x"><img src="cid:missing"></p>' },
    attachments: [
      { id: 'A1', '@odata.type': '#microsoft.graph.fileAttachment', name: 'logo.png', contentType: 'image/png', size: 3, isInline: true, contentId: '<logo@x>', contentBytes: png },
      { id: 'A2', '@odata.type': '#microsoft.graph.fileAttachment', name: 'Quote.pdf', contentType: 'application/pdf', size: 4, isInline: false, contentBytes: Buffer.from('PDF!').toString('base64') },
      { id: 'A3', '@odata.type': '#microsoft.graph.itemAttachment', name: 'Forwarded', contentType: null, size: 9, isInline: false },
      { id: 'A4', '@odata.type': '#microsoft.graph.referenceAttachment', name: 'Cloud.docx', size: 0, isInline: false },
    ],
  });
  mock.add({ body: { contentType: 'html', content: '<html><head><meta><!-- converted from text --></head><body><div>Line 1<br>Line 2</div></body></html>' } });
  const { messages } = await new Store().sync();
  const m = messages.get('M1')!;
  assert.equal(m.html, `<p>Logo <img src="data:image/png;base64,${png}"><img src="cid:missing"></p>`);
  assert.deepEqual(m.attachments.map((a) => [a.filename, a.inline, a.contentType]), [
    ['logo.png', true, 'image/png'], ['Quote.pdf', false, 'application/pdf'], ['Forwarded.eml', false, 'message/rfc822'], ['Cloud.docx', false, 'application/octet-stream'],
  ]);
  mock.noContentId = true;
  assert.equal((await new Store().sync()).messages.get('M1')!.html, m.html);
  assert.equal((await provider.getAttachment('F-in', 'M1', 'A2')).toString(), 'PDF!');
  await assert.rejects(provider.getAttachment('F-in', 'M1', 'A4'), /OneDrive/);
  assert.deepEqual([messages.get('M2')!.html, messages.get('M2')!.text], [null, 'Line 1\nLine 2']);
});

test('invitations carry their iCalendar part and are answered through the event', async () => {
  const ics = 'BEGIN:VCALENDAR\r\nMETHOD:REQUEST\r\nBEGIN:VEVENT\r\nUID:u1\r\nEND:VEVENT\r\nEND:VCALENDAR';
  mock.add({
    '@odata.type': '#microsoft.graph.eventMessageRequest', event: { id: 'E1', responseRequested: true },
    mime: Buffer.from(`From: a@x.de\r\nSubject: Meeting\r\nMIME-Version: 1.0\r\nContent-Type: text/calendar; method=REQUEST; charset=utf-8\r\n\r\n${ics}\r\n`),
  });
  mock.events.push({ id: 'E1' });
  assert.match((await new Store().sync()).messages.get('M1')!.ics!, /UID:u1/);
  await provider.calendar!.respond('M1', 'tentative', 'Maybe');
  assert.deepEqual(mock.eventCalls, [{ id: 'E1', action: 'tentativelyAccept', body: { comment: 'Maybe', sendResponse: true } }]);
  mock.messages.get('M1')!.event = null;
  await assert.rejects(provider.calendar!.respond('M1', 'accepted', ''), /no event/);
});

test('an expired token is renewed once; a second refusal is an AuthError', async () => {
  mock.token = 'T2';
  await Promise.all([provider.test(), provider.test(), provider.test()]);
  assert.equal(forced, 1);
  mock.token = 'never';
  await assert.rejects(provider.test(), AuthError);
});

test('throttling is waited out, at most four requests run at once, and errors quote nothing from the server', async () => {
  fault((r) => r.path === '/me/mailFolders/inbox', fail(429, 'ApplicationThrottled', { 'retry-after': '0' }), 2);
  fault((r) => r.path === '/me/mailFolders/inbox', fail(503, 'Busy', { 'retry-after': '0' }), 1);
  await provider.test();
  mock.delay = 10;
  await Promise.all(Array.from({ length: 12 }, () => provider.test()));
  assert.equal(mock.peak, 4);
  fault((r) => r.path === '/me/mailFolders/inbox', fail(403, 'ErrorAccessDenied'));
  await assert.rejects(provider.test(), (e: Error) => /permission/.test(e.message) && !/anna|confidential|T1/.test(e.message));
  fault((r) => r.path === '/me/mailFolders/inbox', fail(429, 'x', { 'retry-after': '3600' }));
  await assert.rejects(provider.test(), /limiting requests/);
});

test('a link to another host never gets the token', async () => {
  fault((r) => r.path.endsWith('/delta'), ok({ value: [], '@odata.nextLink': 'https://evil.example/x' }));
  await assert.rejects(new Store().sync(), /Unexpected link/);
  await assert.rejects(new Store().sync.call(Object.assign(new Store(), { state: '{"link":"https://evil.example/x"}' })), /Unexpected link/);
});

test('bulk changes: batches of 20, single throttled parts repeated, vanished mail ignored, failures reported', async () => {
  for (let i = 0; i < 45; i++) mock.add();
  const ids = [...mock.messages.keys()];
  fault((r) => r.inBatch && r.path === '/me/messages/M7', fail(429, 'ApplicationThrottled', { 'Retry-After': '0' }), 2);
  await provider.setFlags('F-in', [...ids, 'gone'], { seen: true, flagged: true, answered: true });
  assert.ok([...mock.messages.values()].every((m) => m.isRead && m.flag.flagStatus === 'flagged' && m.singleValueExtendedProperties[0].value === '102'));
  assert.equal(count((r) => r.path === '/$batch'), 5); // 3, plus two rounds for M7

  const moved = await provider.move('F-in', ['M1', 'M2', 'gone'], 'F-p');
  assert.deepEqual([...moved], [['M1', 'M1'], ['M2', 'M2'], ['gone', null]]);
  assert.equal(mock.messages.get('M1')!.parentFolderId, 'F-p');

  fault((r) => r.path === '/me/messages/M3', fail(403, 'ErrorAccessDenied'));
  await assert.rejects(provider.setFlags('F-in', ['M3', 'M4'], { seen: false }), /1 of 2 .*permission/);
  assert.equal(mock.messages.get('M4')!.isRead, false);

  fault((r) => r.path === '/me/messages/M5/permanentDelete', fail(400, 'RequestBroker--ParseUri'));
  await provider.remove('F-in', ['M4', 'M5', 'gone']);
  assert.deepEqual(['M4', 'M5'].filter((id) => mock.messages.has(id)), []);
});

test('categories are set on the message and added to the master list once', async () => {
  mock.add(); mock.categories.push({ displayName: 'Client' });
  await provider.setCategories!('F-in', 'M1', ['client', 'Urgent']);
  await provider.setCategories!('F-in', 'M1', ['Urgent']);
  assert.deepEqual(mock.messages.get('M1')!.categories, ['Urgent']);
  assert.deepEqual(mock.categories.map((c) => c.displayName), ['Client', 'Urgent']);
  assert.match(mock.categories[1]!.color, /^preset\d+$/);
});

test('sending: small mail is submitted as MIME with extra headers', async () => {
  await provider.send(mail({ headers: { 'Auto-Submitted': 'auto-replied' }, inReplyTo: '<x@y>', references: ['<x@y>'], ics: { method: 'REPLY', content: 'BEGIN:VCALENDAR\r\nEND:VCALENDAR' } }));
  const p = await parseMime(mock.sent[0]!.mime!);
  assert.deepEqual([p.subject, p.messageId, p.inReplyTo, p.headers['auto-submitted']], ['Regards, Müller', '<new@company.example>', '<x@y>', 'auto-replied']);
  assert.match(mock.sent[0]!.mime!.toString(), /text\/calendar; charset=utf-8; method=REPLY/);
  assert.equal(mock.requests.at(-1)!.headers['content-type'], 'text/plain');
});

test('sending: Bcc recipients are set on the draft and never appear in the MIME', async () => {
  await provider.send(mail({ bcc: [{ name: '', address: 'secret@example.com' }] }));
  const { message } = mock.sent[0]!;
  assert.deepEqual(message!.bccRecipients, [{ emailAddress: { address: 'secret@example.com' } }]);
  assert.doesNotMatch(message!.mime.toString(), /secret|^bcc:/im);
  assert.equal(mock.sent.length, 1);
});

test('sending: large attachments go through an upload session, small and inline ones directly', async () => {
  const big = Buffer.alloc(7_000_000, 'abc');
  fault((r) => r.path.startsWith('/upload/') && r.headers['content-range']!.startsWith('bytes 3276800-'), fail(503, 'Busy', { 'retry-after': '0' }));
  await provider.send(mail({
    html: '<img src="cid:logo@x">',
    attachments: [{ filename: 'größer.bin', contentType: 'application/octet-stream', content: big }, { filename: 'logo.png', contentType: 'image/png', content: Buffer.from('PNG'), cid: 'logo@x' }],
  }));
  const { attachments } = mock.sent[0]!.message!;
  assert.deepEqual(attachments.map((a: Json) => [a.name, a.contentId]), [['größer.bin', undefined], ['logo.png', 'logo@x']]);
  assert.ok(Buffer.from(attachments[0].contentBytes, 'base64').equals(big));
  assert.ok(mock.requests.every((r) => r.raw.length <= 4 * 1024 * 1024));
});

test('sending: certain failures are NotSentError, unclear ones are not and are never repeated', async () => {
  const isSend = (r: Req) => r.path === '/me/sendMail';
  const verdict = async (over?: Partial<OutgoingMail>) => provider.send(mail(over)).then(() => 'sent', (e: Error) => (e instanceof NotSentError ? (e.permanent ? 'permanent' : 'retry') : 'unclear'));

  fault(isSend, fail(400, 'ErrorInvalidRecipients'));
  assert.equal(await verdict(), 'permanent');
  fault(isSend, fail(429, 'ApplicationThrottled', { 'retry-after': '0' }), 2); // not executed, so repeated
  assert.equal(await verdict(), 'sent');
  assert.equal(mock.sent.length, 1);
  for (const res of [undefined, fail(504, 'GatewayTimeout', { 'retry-after': '0' })]) {
    const before = count(isSend);
    fault(isSend, res, 1, true); // carried out, but the answer is lost
    assert.equal(await verdict(), 'unclear');
    assert.equal(count(isSend), before + 1);
  }
  assert.equal(mock.sent.length, 3);

  const bcc = { bcc: [{ name: '', address: 'b@x.de' }] };
  fault((r) => r.path === '/me/messages', fail(503, 'Busy', { 'retry-after': '0' }));
  assert.equal(await verdict(bcc), 'retry'); // failed before /send
  fault((r) => r.path.endsWith('/send'), undefined, 1, true);
  assert.equal(await verdict(bcc), 'unclear');
  fault((r) => r.path.endsWith('/send'), fail(403, 'ErrorSendAsDenied'));
  assert.equal(await verdict(bcc), 'permanent');
  assert.equal(mock.messages.size, 0); // no abandoned draft

  mock.token = 'never';
  assert.equal(await verdict(), 'retry');
  const closed = createServer().listen(0, '127.0.0.1');
  await new Promise((r) => closed.once('listening', r));
  const { port } = closed.address() as AddressInfo;
  await new Promise((r) => closed.close(r));
  const offline = createGraphProvider({ email: 'x', getToken: async () => 'T', baseUrl: `http://127.0.0.1:${port}/v1.0` });
  await assert.rejects(offline.send(mail()), (e: Error) => e instanceof NotSentError && !e.permanent && /No connection/.test(e.message));
});

test('drafts: the new version replaces the old one only when complete', async () => {
  const first = await provider.saveDraft('F-drafts', mail(), null);
  const second = await provider.saveDraft('F-drafts', mail({ subject: 'New', bcc: [{ name: '', address: 'b@x.de' }] }), first);
  assert.deepEqual([...mock.messages.keys()], [second]);
  assert.equal(mock.messages.get(second!)!.bccRecipients.length, 1);
  fault((r) => r.method === 'PATCH', fail(400, 'x'));
  await assert.rejects(provider.saveDraft('F-drafts', mail({ bcc: [{ name: '', address: 'b@x.de' }] }), second));
  assert.deepEqual([...mock.messages.keys()], [second]);
});

test('watch reports changes only, survives outages and stops on lost credentials', async () => {
  let changes = 0; const states: unknown[] = [];
  mock.add();
  const stop = provider.watch(() => changes++, (e) => states.push(e));
  await until(() => count((r) => r.path.endsWith('/delta')) >= 3);
  assert.equal(changes, 0);
  assert.deepEqual([...states], [null]);
  mock.add();
  await until(() => changes === 1);
  mock.add({ parentFolderId: 'F-junk' }); // filed away by a server rule
  await until(() => changes === 2);
  fault((r) => r.path.endsWith('/delta'), fail(500, 'x'));
  await until(() => states.length === 3);
  assert.ok(states[1] instanceof Error && states[2] === null);
  mock.oldestToken = mock.changes.length + 1; mock.changes.push({ folder: 'x', id: 'x' }, { folder: 'x', id: 'x' });
  await until(() => changes === 3); // expired delta token
  mock.token = 'never';
  await until(() => states.at(-1) instanceof AuthError);
  const polls = mock.requests.length;
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(mock.requests.length, polls);
  stop();
});

// ---------- calendar ----------

const input = (over: Partial<EventInput> = {}): EventInput => ({
  accountId: 1, title: 'Round', location: 'Room 1', description: 'Agenda', start: '2027-01-12T10:00', end: '2027-01-12T11:00', tz: 'Europe/Berlin', allDay: false,
  rrule: null, reminderMinutes: 15, showAs: 'busy', attendees: [], ...over,
});
const series = () => {
  const common = {
    subject: 'Round', location: { displayName: 'Room 1' }, body: { contentType: 'html', content: '<b>Agenda</b>' }, isAllDay: false, originalStartTimeZone: 'W. Europe Standard Time',
    isReminderOn: true, reminderMinutesBeforeStart: 15, showAs: 'workingElsewhere', isOrganizer: true, organizer: { emailAddress: { name: 'Me', address: 'me@company.example' } },
    attendees: [{ type: 'optional', status: { response: 'tentativelyAccepted' }, emailAddress: { name: 'Anna', address: 'Anna@example.com' } }],
  };
  mock.events.push(
    { ...common, id: 'S', type: 'seriesMaster', iCalUId: 'uid-series', start: time('2027-01-12T09:00:00'), end: time('2027-01-12T10:00:00'), recurrence: {
      pattern: { type: 'weekly', interval: 1, month: 0, dayOfMonth: 0, daysOfWeek: ['tuesday'], firstDayOfWeek: 'monday', index: 'first' },
      range: { type: 'endDate', startDate: '2027-01-12', endDate: '2027-06-29', recurrenceTimeZone: 'W. Europe Standard Time', numberOfOccurrences: 0 },
    } },
    { ...common, id: 'O1', type: 'occurrence', seriesMasterId: 'S', iCalUId: 'uid-1', start: time('2027-01-12T09:00:00'), end: time('2027-01-12T10:00:00'), recurrence: null },
    { ...common, id: 'O2', type: 'occurrence', seriesMasterId: 'S', iCalUId: 'uid-2', start: time('2027-01-19T09:00:00'), end: time('2027-01-19T10:00:00'), recurrence: null },
  );
};

test('calendar: occurrences get rule and uid of their series; all-day events are UTC days', async () => {
  series();
  mock.events.push({
    id: 'D', type: 'singleInstance', iCalUId: 'uid-d', subject: 'Holiday', body: { contentType: 'text', content: '' }, isAllDay: true, originalStartTimeZone: 'W. Europe Standard Time', isReminderOn: false,
    start: time('2027-01-20T00:00:00'), end: time('2027-01-22T00:00:00'), showAs: 'oof', isOrganizer: false, responseStatus: { response: 'notResponded' }, attendees: [],
  });
  const events = await provider.calendar!.list(Date.parse('2027-01-01'), Date.parse('2027-02-01'));
  assert.equal(events.length, 3);
  const e = events[1]!;
  assert.deepEqual([e.remoteId, e.seriesRemoteId, e.uid, e.rrule, e.tz], ['O2', 'S', 'uid-series', 'FREQ=WEEKLY;BYDAY=TU;UNTIL=20270629T080000Z', 'Europe/Berlin']);
  assert.deepEqual([new Date(e.start).toISOString(), e.description, e.reminderMinutes, e.showAs, e.isOrganizer, e.myStatus], ['2027-01-19T09:00:00.000Z', 'Agenda', 15, 'free', true, null]);
  assert.deepEqual(e.attendees, [{ name: 'Anna', address: 'Anna@example.com', status: 'tentative' }]);
  const d = events[2]!;
  assert.deepEqual([d.start, d.end, d.allDay, d.reminderMinutes, d.myStatus], [Date.UTC(2027, 0, 20), Date.UTC(2027, 0, 22), true, null, 'needs-action']);
  assert.equal(count((r) => r.path === '/me/events/S'), 1);
  assert.ok(mock.requests.filter((r) => /calendarView|events/.test(r.path)).every((r) => /outlook\.timezone="UTC"/.test(r.headers.prefer!)));
});

test('calendar: create sends Windows zones, recurrence and a transaction id, so repeating is safe', async () => {
  fault((r) => r.method === 'POST' && r.path === '/me/events', fail(503, 'Busy', { 'retry-after': '0' }));
  await provider.calendar!.create(input({ tz: 'Europe/Vienna', rrule: 'FREQ=MONTHLY;BYDAY=2TU;COUNT=3', attendees: [{ name: '', address: 'a@x.de' }] }));
  const e = mock.events[0]!;
  assert.deepEqual(e.start, { dateTime: '2027-01-12T10:00:00', timeZone: 'W. Europe Standard Time' });
  assert.deepEqual(e.recurrence, { pattern: { type: 'relativeMonthly', interval: 1, daysOfWeek: ['tuesday'], index: 'second' }, range: { type: 'numbered', startDate: '2027-01-12', numberOfOccurrences: 3 } });
  assert.deepEqual(e.attendees, [{ type: 'required', emailAddress: { address: 'a@x.de', name: 'a@x.de' } }]);
  const [first, second] = mock.requests.filter((r) => r.path === '/me/events').map((r) => r.body.transactionId);
  assert.ok(first && first === second);
  await provider.calendar!.create(input({ allDay: true, start: '2027-01-12', end: '2027-01-13', reminderMinutes: null }));
  assert.deepEqual([mock.events[1]!.start.dateTime, mock.events[1]!.isAllDay, mock.events[1]!.isReminderOn], ['2027-01-12T00:00:00', true, false]);
});

test('calendar: further calendars are addressed by their id; free and busy times', async () => {
  const cal = provider.calendar!;
  assert.deepEqual(await cal.calendars(), [{ remoteId: 'CAL', name: 'Calendar', color: '', writable: true, primary: true }, { remoteId: 'TEAM', name: 'Team', color: '#1f6a72', writable: false, primary: false }]);
  await cal.create(input({ title: 'Team day' }), 'TEAM');
  Object.assign(mock.events[0]!, { calendar: 'TEAM' });
  const [e] = await cal.list(Date.parse('2027-01-01'), Date.parse('2027-02-01'), 'TEAM');
  await cal.update(e!.remoteId, input({ title: 'Team week' }), 'occurrence', 'TEAM');
  await cal.remove(e!.remoteId, 'occurrence', 'TEAM');
  assert.deepEqual([mock.eventCalls[0]!.body.subject, mock.events.length], ['Team week', 0]);
  assert.ok(mock.requests.filter((r) => /events|calendarView/.test(r.path)).every((r) => r.path.startsWith('/me/calendars/TEAM/')));
  assert.deepEqual(await cal.freeBusy(['anna@example.com', 'unknown@example.com'], 0, 1), [[{ start: Date.parse('2027-01-12T09:00Z'), end: Date.parse('2027-01-12T10:00Z') }], null]);
});

test('shared mailbox: every path leads to it, also in batches', async () => {
  const shared = createGraphProvider({ email: 'info@company.example', shared: true, baseUrl: mock.base, getToken: async () => 'T1' });
  assert.deepEqual([shared.contacts, shared.tasks, shared.autoReply], [undefined, undefined, undefined]);
  await assert.rejects(shared.listFolders());
  await assert.rejects(shared.send(mail()));
  await shared.setFlags('F-in', ['M1'], { seen: true }).catch(() => {});
  const paths = mock.requests.map((r) => r.path).filter((p) => !p.endsWith('$batch'));
  assert.ok(paths.length >= 3 && paths.every((p) => p.startsWith('/users/info@company.example/')), paths.join());
  await shared.close();
});

test('calendar: updates send only what changed, to the occurrence or to the series', async () => {
  series();
  const same = { rrule: 'FREQ=WEEKLY;BYDAY=TU;UNTIL=20270629T080000Z', showAs: 'free' as const, attendees: [{ name: 'Anna', address: 'anna@example.com' }] };
  const o2 = { start: '2027-01-19T10:00', end: '2027-01-19T11:00' };
  await provider.calendar!.update('O2', input({ ...same, ...o2 }), 'occurrence');
  assert.equal(mock.eventCalls.length, 0);

  await provider.calendar!.update('O2', input({ ...same, ...o2, title: 'New', attendees: [...same.attendees, { name: 'B', address: 'b@x.de' }] }), 'occurrence');
  assert.deepEqual(mock.eventCalls.pop(), { id: 'O2', action: 'PATCH', body: {
    subject: 'New', attendees: [{ type: 'optional', emailAddress: { address: 'anna@example.com', name: 'Anna' } }, { type: 'required', emailAddress: { address: 'b@x.de', name: 'B' } }],
  } });

  // Later on the same day: the series keeps its first day and its end.
  await provider.calendar!.update('O2', input({ ...same, start: '2027-01-19T14:00', end: '2027-01-19T15:00' }), 'series');
  assert.deepEqual(mock.eventCalls.pop(), { id: 'S', action: 'PATCH', body: {
    isAllDay: false, start: { dateTime: '2027-01-12T14:00:00', timeZone: 'W. Europe Standard Time' }, end: { dateTime: '2027-01-12T15:00:00', timeZone: 'W. Europe Standard Time' },
  } });

  // One day later: every Tuesday becomes every Wednesday.
  mock.events.splice(0); series();
  await provider.calendar!.update('O2', input({ ...same, start: '2027-01-20T10:00', end: '2027-01-20T11:00' }), 'series');
  const moved = mock.eventCalls.pop()!.body;
  assert.equal(moved.start.dateTime, '2027-01-13T10:00:00');
  assert.deepEqual(moved.recurrence, {
    pattern: { type: 'weekly', interval: 1, daysOfWeek: ['wednesday'], firstDayOfWeek: 'monday' }, range: { type: 'endDate', startDate: '2027-01-13', endDate: '2027-06-29' },
  });

  mock.events.splice(0); series();
  await provider.calendar!.update('O2', input({ ...same, ...o2, rrule: null }), 'series');
  assert.deepEqual(mock.eventCalls.pop()!.body, { recurrence: null });
});

test('calendar: editing the description keeps the Teams block', async () => {
  const blob = '<div><span>________________________________________</span></div><div class="me-email-text">Microsoft Teams <a href="https://teams/x">Join</a></div>';
  mock.events.push({ ...{ id: 'T', subject: 'Round', location: { displayName: 'Room 1' }, start: time('2027-01-12T09:00:00'), end: time('2027-01-12T10:00:00') },
    originalStartTimeZone: 'W. Europe Standard Time', isReminderOn: true, reminderMinutesBeforeStart: 15, showAs: 'busy', isOnlineMeeting: true, attendees: [], body: { contentType: 'html', content: `<html><body>Old${blob}</body></html>` } });
  const [e] = await provider.calendar!.list(0, 1);
  await provider.calendar!.update('T', input({ description: e!.description.replace('Old', 'New & better') }), 'occurrence');
  const { body } = mock.eventCalls[0]!.body;
  assert.ok(body.content.includes(blob) && body.content.includes('New &amp; better') && !body.content.includes('Old'));
  assert.equal(body.content.match(/Join/g).length, 1);
});

test('calendar: a meeting I organize is cancelled, anything else deleted', async () => {
  series();
  mock.events.push({ id: 'X', start: time('2027-01-12T09:00:00'), end: time('2027-01-12T10:00:00'), attendees: [], isOrganizer: true });
  await provider.calendar!.remove('O2', 'occurrence');
  await provider.calendar!.remove('O2', 'series');
  await provider.calendar!.remove('X', 'occurrence');
  await provider.calendar!.remove('X', 'occurrence'); // already gone
  assert.deepEqual(mock.eventCalls.map((c) => [c.id, c.action]), [['O2', 'cancel'], ['S', 'cancel'], ['X', 'DELETE']]);
});

// ---------- contacts, tasks, out of office ----------

test('contacts: all pages, and edits touch only the field concerned', async () => {
  const empty = { name: '', email: '', phone: '', company: '', jobTitle: '', address: '', notes: '' };
  const id = await provider.contacts!.create({ ...empty, name: 'Anna Maria Beck', email: 'anna@example.com', phone: '+49 1', address: 'Way 1\n50667 Köln\nGermany' });
  assert.deepEqual([mock.contacts[0]!.givenName, mock.contacts[0]!.surname, mock.contacts[0]!.businessAddress.city], ['Anna Maria', 'Beck', 'Köln']);
  mock.contacts.push(
    { id: 'c1', displayName: 'B', emailAddresses: [{ address: 'b@x.de' }, { address: 'private@x.de' }], businessPhones: ['1', '2'], mobilePhone: '3', homeAddress: { street: 'Old St. 3', city: 'Bonn', state: 'NRW' } },
    { id: 'c2', displayName: 'C' });
  const list = await provider.contacts!.list();
  assert.equal(list.length, 3);
  assert.deepEqual(list[0], { remoteId: id, ...empty, name: 'Anna Maria Beck', email: 'anna@example.com', phone: '+49 1', address: 'Way 1\n50667 Köln\nGermany' });
  const { remoteId: _, ...b } = list[1]!;
  assert.deepEqual([b.phone, b.address], ['1', 'Old St. 3\nBonn\nNRW']);
  await provider.contacts!.update('c1', { ...b, email: 'new@x.de', phone: '9' });
  assert.deepEqual(mock.requests.at(-1)!.body, { emailAddresses: [{ address: 'new@x.de', name: 'B' }, { address: 'private@x.de' }], businessPhones: ['9', '2'] });
  await provider.contacts!.remove('c1'); await provider.contacts!.remove('c1');
  assert.equal(mock.contacts.length, 2);
});

test('tasks: default list, due day independent of the zone, status kept', async () => {
  const id = await provider.tasks!.create({ title: 'Quote', notes: 'Line 1\nLine 2', due: '2027-01-15', priority: 'high', done: false });
  mock.tasks.push({ id: 't1', title: 'Outlook', status: 'inProgress', importance: 'normal', body: { contentType: 'html', content: 'a<br>b' }, dueDateTime: time('2027-01-14T23:00:00') });
  const [a, b] = await provider.tasks!.list();
  assert.deepEqual(a, { remoteId: id, title: 'Quote', notes: 'Line 1\nLine 2', due: '2027-01-15', priority: 'high', done: false });
  assert.deepEqual([b!.due, b!.notes, b!.done], ['2027-01-15', 'a\nb', false]);
  const { remoteId, ...rest } = b!;
  await provider.tasks!.update(remoteId, { ...rest, title: 'New' });
  assert.deepEqual(mock.requests.at(-1)!.body, { title: 'New' });
  await provider.tasks!.update(remoteId, { ...rest, title: 'New', due: null, done: true });
  assert.deepEqual(mock.requests.at(-1)!.body, { dueDateTime: null, status: 'completed' });
  await provider.tasks!.remove(id);
  assert.equal(mock.tasks.length, 1);
});

test('out of office: off, on, scheduled; formatting survives while the text is unchanged', async () => {
  const auto = provider.autoReply!;
  assert.deepEqual(await auto.get(), { enabled: false, from: null, until: null, text: '' });
  await auto.set({ enabled: true, from: null, until: null, text: 'I am away.\nRegards – Zoë <Me>' });
  assert.equal(mock.autoReply.status, 'alwaysEnabled');
  assert.match(mock.autoReply.externalReplyMessage, /&lt;Me&gt;/);
  assert.equal((await auto.get()).text, 'I am away.\nRegards – Zoë <Me>');
  mock.autoReply.internalReplyMessage = '<b>I am</b> away.'; mock.autoReply.externalAudience = 'none';
  const from = Date.UTC(2027, 0, 4, 7); const until = Date.UTC(2027, 0, 8, 16);
  await auto.set({ enabled: true, from, until, text: 'I am away.' });
  assert.deepEqual([mock.autoReply.internalReplyMessage, mock.autoReply.externalAudience], ['<b>I am</b> away.', 'none']);
  assert.deepEqual(await auto.get(), { enabled: true, from, until, text: 'I am away.' });
  await auto.set({ enabled: false, from: null, until: null, text: 'I am away.' });
  assert.equal((await auto.get()).enabled, false);
});
