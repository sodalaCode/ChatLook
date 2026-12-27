import { t } from '../../../shared/i18n.ts';
import type { Address, FolderRole } from '../../../shared/types.ts';
import { KEPT_HEADERS, parseMime } from '../../mail/mime.ts';
import type { FlagUpdate, RemoteAttachment, RemoteFolder, RemoteMessage, SearchTerms, SyncBatch, SyncContext } from '../types.ts';
import { failure, GraphError, query, seg, type BatchRequest, type GraphClient } from './client.ts';
import { htmlToText } from './text.ts';

export interface GraphRecipient { emailAddress?: { name?: string | null; address?: string | null } | null }
interface GraphMessage {
  '@odata.type'?: string; '@removed'?: { reason: string };
  id: string; internetMessageId?: string | null; subject?: string | null;
  from?: GraphRecipient | null; sender?: GraphRecipient | null;
  toRecipients?: GraphRecipient[]; ccRecipients?: GraphRecipient[]; bccRecipients?: GraphRecipient[]; replyTo?: GraphRecipient[];
  receivedDateTime?: string | null; sentDateTime?: string | null; createdDateTime?: string | null;
  body?: { contentType: string; content: string };
  isRead?: boolean; isDraft?: boolean; flag?: { flagStatus?: string }; importance?: string; categories?: string[]; hasAttachments?: boolean;
  internetMessageHeaders?: { name: string; value: string }[];
  singleValueExtendedProperties?: { id: string; value: string }[];
}
interface GraphAttachment {
  '@odata.type'?: string; id: string; name?: string | null; contentType?: string | null; size?: number; isInline?: boolean;
  contentId?: string | null; contentBytes?: string | null;
}

// MAPI properties without a Graph counterpart
const LAST_VERB = 'Integer 0x1081'; // PidTagLastVerbExecuted: 102 replied, 103 replied to all, 104 forwarded
const ICON_INDEX = 'Integer 0x1080'; // the reply arrow in Outlook's message list
const IN_REPLY_TO = 'String 0x1042';
const REFERENCES = 'String 0x1039';

const EXTRAS = `singleValueExtendedProperties($filter=${[LAST_VERB, IN_REPLY_TO, REFERENCES].map((id) => `id eq '${id}'`).join(' or ')})`;
const LIGHT = 'id,isRead,flag,categories';
const FULL = `${LIGHT},internetMessageId,subject,from,sender,toRecipients,ccRecipients,bccRecipients,replyTo,receivedDateTime,sentDateTime,createdDateTime,`
  + 'body,isDraft,importance,hasAttachments,internetMessageHeaders';
const HTML_BODY = 'outlook.body-content-type="html"';
const PAGE = { prefer: [HTML_BODY, 'odata.maxpagesize=50'] };

/** A filtered delta round ends after about 5,000 messages (documented); older ones are then listed the ordinary way. */
const DELTA_LIMIT = 4900;
const MAX_INLINE = 5 * 1024 * 1024;

const message = (id: string) => `/me/messages/${seg(id)}`;

// ---------- folders ----------

const ROLES: [string, FolderRole][] = [
  ['inbox', 'inbox'], ['sentitems', 'sent'], ['drafts', 'drafts'], ['deleteditems', 'trash'], ['junkemail', 'junk'], ['archive', 'archive'], ['outbox', 'outbox'],
];
/** Logs of desktop Outlook, of no use to anyone here. */
const TECHNICAL = ['syncissues', 'conflicts', 'localfailures', 'serverfailures'];

interface GraphFolder { '@odata.type'?: string; id: string; displayName: string; childFolderCount?: number; isHidden?: boolean }
const FOLDER_FIELDS = { $select: 'id,displayName,childFolderCount,isHidden', $top: 100 };

export async function listFolders(client: GraphClient): Promise<RemoteFolder[]> {
  const names = [...ROLES.map(([name]) => name), ...TECHNICAL];
  const known = await client.batch<{ id: string }>(names.map((name) => ({ method: 'GET', path: `/me/mailFolders/${name}?$select=id` })));
  const roles = new Map<string, FolderRole>();
  const skipped = new Set<string>();
  known.forEach((answer, i) => {
    if (answer.ok) { if (i < ROLES.length) roles.set(answer.body.id, ROLES[i]![1]); else skipped.add(answer.body.id); }
    // Some mailboxes have no archive, for example. Anything but "not there" would silently cost us the role.
    else if (i < ROLES.length && answer.status !== 404 && answer.status !== 400) throw failure(answer.status, answer.body);
  });

  const result: RemoteFolder[] = [];
  const visit = async (folders: GraphFolder[], parent: RemoteFolder | null): Promise<void> => {
    const withChildren: RemoteFolder[] = [];
    for (const f of folders) {
      // Search folders are saved queries, not places where mail is stored.
      if (f.isHidden || skipped.has(f.id) || f['@odata.type']?.endsWith('mailSearchFolder')) continue;
      const folder: RemoteFolder = {
        remoteId: f.id, parentRemoteId: parent?.remoteId ?? null, name: f.displayName,
        path: parent ? `${parent.path}/${f.displayName}` : f.displayName, role: roles.get(f.id) ?? null,
      };
      result.push(folder);
      if (f.childFolderCount) withChildren.push(folder);
    }
    await Promise.all(withChildren.map(async (folder) =>
      visit(await client.all<GraphFolder>(`/me/mailFolders/${seg(folder.remoteId)}/childFolders${query(FOLDER_FIELDS)}`), folder)));
  };
  await visit(await client.all<GraphFolder>(`/me/mailFolders${query(FOLDER_FIELDS)}`), null);
  return result;
}

// ---------- mapping ----------

export function address(r: GraphRecipient | null | undefined): Address {
  const a = r?.emailAddress;
  const name = a?.name ?? '';
  return { name: name === a?.address ? '' : name, address: a?.address ?? '' };
}
const addresses = (list: GraphRecipient[] | undefined) => (list ?? []).map(address).filter((a) => a.address || a.name);

function extra(m: GraphMessage, id: string): string {
  const key = (s: string) => s.toLowerCase().replace(/0x0*/, '0x');
  return m.singleValueExtendedProperties?.find((p) => key(p.id) === key(id))?.value ?? '';
}
const answered = (m: GraphMessage) => /^10[23]$/.test(extra(m, LAST_VERB));
const messageIds = (value: string) => value.match(/<[^<>\s]+>/g) ?? [];

const normalizeCid = (cid: string) => {
  let value = cid.trim().replace(/^<|>$/g, '');
  try { value = decodeURIComponent(value); } catch { /* a literal percent sign */ }
  return value.toLowerCase();
};
const CID = /cid:([^"'\s)>\\]+)/gi;
const referencedCids = (html: string) => new Set([...html.matchAll(CID)].map((m) => normalizeCid(m[1]!)));

const IMAGE_TYPES: Record<string, string> = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', bmp: 'image/bmp', svg: 'image/svg+xml' };
function imageType(a: GraphAttachment): string | null {
  if (a.contentType && /^image\/[\w.+-]+$/i.test(a.contentType)) return a.contentType.toLowerCase();
  return IMAGE_TYPES[/\.(\w+)$/.exec(a.name ?? '')?.[1]?.toLowerCase() ?? ''] ?? null;
}

function attachmentInfo(a: GraphAttachment, inline: boolean, index: number): RemoteAttachment {
  const item = a['@odata.type']?.endsWith('itemAttachment');
  const name = a.name || `${t('Attachment')}-${index + 1}`;
  return {
    remoteId: a.id, inline, size: a.size ?? 0,
    filename: item && !/\.\w{2,4}$/.test(name) ? `${name}.eml` : name,
    contentType: a.contentType || (item ? 'message/rfc822' : 'application/octet-stream'),
  };
}

function toRemote(m: GraphMessage, html: string | null, text: string, attachments: RemoteAttachment[], ics: string | null): RemoteMessage {
  const headers: Record<string, string> = {};
  let references = extra(m, REFERENCES); let inReplyTo = extra(m, IN_REPLY_TO);
  for (const { name, value } of m.internetMessageHeaders ?? []) {
    const key = name.toLowerCase();
    if (KEPT_HEADERS.includes(key)) headers[key] ??= value.replace(/\r?\n\s+/g, ' ').trim();
    else if (key === 'references') references = value;
    else if (key === 'in-reply-to') inReplyTo = value;
  }
  const from = address(m.from ?? m.sender);
  return {
    remoteId: m.id, messageId: m.internetMessageId ?? '', inReplyTo: messageIds(inReplyTo)[0] ?? '', references: messageIds(references),
    from, to: addresses(m.toRecipients), cc: addresses(m.ccRecipients), bcc: addresses(m.bccRecipients), replyTo: addresses(m.replyTo),
    subject: m.subject ?? '', date: Date.parse(m.receivedDateTime ?? m.sentDateTime ?? m.createdDateTime ?? '') || Date.now(),
    html, text, seen: !!m.isRead, flagged: m.flag?.flagStatus === 'flagged', answered: answered(m), isDraft: !!m.isDraft,
    importance: m.importance === 'high' || m.importance === 'low' ? m.importance : 'normal',
    categories: m.categories ?? [], attachments, ics, headers,
  };
}

// ---------- sync ----------

interface SyncState {
  /** nextLink of an unfinished round or deltaLink of a finished one */
  link: string;
  /** Only during the first round: how much has been seen, and the oldest date among it. */
  count?: number; oldest?: number;
  /** Next page of the ordinary listing that continues where the first round was cut off. */
  backfill?: string;
}
const decodeState = (value: string | null): SyncState | null => {
  try { const s = JSON.parse(value ?? ''); return typeof s?.link === 'string' ? s : null; } catch { return null; }
};
const isExpired = (e: unknown) => e instanceof GraphError
  && (e.status === 410 || /^(syncState(NotFound|Invalid)|resyncRequired|ErrorInvalidSyncStateData)$/i.test(e.code));

export function createMessageReader(client: GraphClient, email: string) {
  /** Reply state and threading properties come through $expand, which the docs allow for delta; if a server objects, we do without. */
  let deltaExpands = true;
  /** $select of a property of a derived type is common practice but undocumented for attachments. */
  let selectsContentId = true;

  const complete = (m: GraphMessage) => !!m.body && deltaExpands
    // Mail we wrote ourselves never travelled here, so it has no headers to wait for.
    && (!!m.internetMessageHeaders || !!m.isDraft || address(m.from).address.toLowerCase() === email.toLowerCase());

  /** Loads several versions of messages by id. null: gone or unreadable. */
  async function fetchMany(ids: string[], select: string): Promise<Map<string, GraphMessage | null>> {
    const path = (id: string) => `${message(id)}${query({ $select: select, $expand: EXTRAS })}`;
    const answers = await client.batch<GraphMessage>(ids.map((id) => ({ method: 'GET', path: path(id), prefer: [HTML_BODY] })));
    return new Map(ids.map((id, i) => {
      const answer = answers[i]!;
      if (answer.ok) return [id, answer.body];
      // One corrupt message must not block the folder for good, an outage must not lose messages.
      if (answer.status === 0 || answer.status === 401 || answer.status === 429 || answer.status > 500) throw failure(answer.status, answer.body);
      return [id, null];
    }));
  }

  async function attachmentsOf(ids: string[]): Promise<Map<string, GraphAttachment[]>> {
    const fields = 'id,name,contentType,size,isInline';
    const request = (id: string, select: string): BatchRequest => ({ method: 'GET', path: `${message(id)}/attachments${query({ $select: select, $top: 100 })}` });
    const answers = await client.batch(ids.map((id) => request(id, selectsContentId ? `${fields},microsoft.graph.fileAttachment/contentId` : fields)));
    // Without it, inline images are found by their isInline mark.
    const refused = selectsContentId ? ids.map((_, i) => i).filter((i) => answers[i]!.status === 400) : [];
    if (refused.length) selectsContentId = false;
    const second = await client.batch(refused.map((i) => request(ids[i]!, fields)));
    refused.forEach((i, n) => { answers[i] = second[n]!; });
    const result = new Map<string, GraphAttachment[]>();
    for (const [i, id] of ids.entries()) {
      const answer = answers[i]!;
      if (!answer.ok && answer.status !== 404 && answer.status !== 400) throw failure(answer.status, answer.body);
      const list: GraphAttachment[] = answer.ok ? answer.body.value ?? [] : [];
      if (answer.ok && answer.body['@odata.nextLink']) list.push(...await client.all<GraphAttachment>(answer.body['@odata.nextLink']));
      result.set(id, list);
    }
    return result;
  }

  /** Non-essential extras: missing data is tolerated, a broken connection is not. */
  async function optional<T>(work: Promise<T>): Promise<T | null> {
    try { return await work; } catch (error) {
      if (error instanceof GraphError && error.status >= 400 && error.status <= 500 && error.status !== 429) return null;
      throw error;
    }
  }

  async function withContent(m: GraphMessage, list: GraphAttachment[]): Promise<RemoteMessage> {
    const content = m.body?.content ?? '';
    // Exchange marks HTML it generated from a plain text mail.
    const isHtml = m.body?.contentType?.toLowerCase() === 'html' && !/<!--\s*converted from text\s*-->/i.test(content.slice(0, 2000));
    const text = m.body?.contentType?.toLowerCase() === 'html' ? htmlToText(content) : content.trim();
    let html = isHtml ? content : null;

    const cids = html ? referencedCids(html) : new Set<string>();
    const inline = new Set<string>();
    if (cids.size) {
      const images = new Map<string, string>();
      await Promise.all(list.map(async (a) => {
        const cid = a.contentId ? normalizeCid(a.contentId) : null;
        if (cid ? !cids.has(cid) : !a.isInline) return;
        const type = imageType(a);
        if (!type || (a.size ?? 0) > MAX_INLINE) return;
        const full = await optional(client.get<GraphAttachment>(`${message(m.id)}/attachments/${seg(a.id)}`));
        const fullCid = cid ?? (full?.contentId ? normalizeCid(full.contentId) : null);
        if (!full?.contentBytes || !fullCid || !cids.has(fullCid)) return;
        inline.add(a.id);
        images.set(fullCid, `data:${type};base64,${full.contentBytes}`);
      }));
      html = html!.replace(CID, (all, cid: string) => images.get(normalizeCid(cid)) ?? all);
    }

    let ics: string | null = null;
    const calendar = list.find((a) => /^text\/calendar\b/i.test(a.contentType ?? '') && (a.size ?? 0) < MAX_INLINE);
    if (/eventMessage/i.test(m['@odata.type'] ?? '')) {
      const mime = await optional(client.bytes(`${message(m.id)}/$value`));
      ics = mime && (await parseMime(mime)).ics;
    } else if (calendar) {
      ics = (await optional(client.bytes(`${message(m.id)}/attachments/${seg(calendar.id)}/$value`)))?.toString('utf8') ?? null;
    }
    return toRemote(m, html, text, list.map((a, i) => attachmentInfo(a, inline.has(a.id), i)), ics);
  }

  async function withContents(list: GraphMessage[]): Promise<RemoteMessage[]> {
    const files = await attachmentsOf(list.filter((m) => m.hasAttachments || /cid:/i.test(m.body?.content ?? '')).map((m) => m.id));
    return Promise.all(list.map((m) => withContent(m, files.get(m.id) ?? [])));
  }

  /** $search cannot be combined with $filter; it sorts by date itself. Dates are checked again here, because the index knows only days. */
  async function search(folderId: string, t: SearchTerms, known: Set<string>, limit: number): Promise<RemoteMessage[]> {
    const name = { from: 'from', to: 'to', subject: 'subject', body: 'body' } as const, day = (ms: number) => new Date(ms).toISOString().slice(0, 10);
    const words = t.words.map((w) => `${w.field ? `${name[w.field]}:` : ''}${w.text.replace(/["\\]/g, ' ').trim().replace(/^(.*\s.*)$/, '($1)')}`);
    const how = words.length || t.attachments ? {
      $search: `"${[...words, ...(t.attachments ? ['hasAttachments:true'] : []), ...(t.after !== undefined ? [`received>=${day(t.after)}`] : []),
        ...(t.before !== undefined ? [`received<=${day(t.before)}`] : [])].join(' AND ')}"`,
    } : { $filter: `receivedDateTime ge ${new Date(t.after ?? 0).toISOString()} and receivedDateTime lt ${new Date(t.before ?? Date.now() + 86_400_000).toISOString()}`, $orderby: 'receivedDateTime desc' };
    const found: string[] = [];
    let next: string | undefined = `/me/mailFolders/${seg(folderId)}/messages${query({ $select: `${LIGHT},receivedDateTime`, $top: 100, ...how })}`;
    for (let pages = 0; next && found.length < limit && pages < 10; pages++) {
      const page: { value?: GraphMessage[]; '@odata.nextLink'?: string } = await client.get(next);
      for (const m of page.value ?? []) {
        const at = Date.parse(m.receivedDateTime ?? '');
        if (!known.has(m.id) && at >= (t.after ?? 0) && at < (t.before ?? Infinity) && (t.seen === undefined || !!m.isRead === t.seen) && (!t.flagged || m.flag?.flagStatus === 'flagged')) found.push(m.id);
      }
      next = page['@odata.nextLink'];
    }
    const loaded = await fetchMany(found.slice(0, limit), FULL);
    return withContents([...loaded.values()].filter((m) => m !== null));
  }

  async function toBatch(page: GraphMessage[], known: Set<string>, since: number): Promise<SyncBatch> {
    const items = new Map<string, GraphMessage>();
    for (const m of page) {
      const before = items.get(m.id);
      items.set(m.id, m['@removed'] || !before || before['@removed'] ? m : { ...before, ...m });
    }
    const deletes: string[] = []; const flags: FlagUpdate[] = [];
    const light: string[] = []; const full: string[] = [];
    const ready = new Map<string, GraphMessage>();
    for (const [id, m] of items) {
      const lightOnly = Object.keys(m).every((k) => k.startsWith('@') || k === 'singleValueExtendedProperties' || LIGHT.split(',').includes(k));
      if (m['@removed']) deletes.push(id);
      else if (complete(m)) ready.set(id, m);
      else if (!known.has(id) || !lightOnly) full.push(id);
      else if (m.isRead !== undefined && m.flag) flags.push(toFlags(m));
      else light.push(id); // changes name only what changed, but we have to report the whole set
    }
    for (const [id, m] of await fetchMany(light, LIGHT)) if (m) flags.push(toFlags(m, true)); else deletes.push(id);
    for (const [id, m] of await fetchMany(full, FULL)) {
      const source = m ?? items.get(id)!;
      if (!m && !source.body) { if (known.has(id)) deletes.push(id); continue; }
      // Changes of messages outside the synchronized period are reported as well.
      if (!known.has(id) && !items.get(id)!.body && Date.parse(source.receivedDateTime ?? '') < since) continue;
      ready.set(id, source);
    }

    const upserts = await withContents([...items.keys()].filter((id) => ready.has(id)).map((id) => ready.get(id)!));
    return { ...(upserts.length && { upserts }), ...(flags.length && { flags }), ...(deletes.length && { deletes }) };
  }

  function toFlags(m: GraphMessage, extras = !!m.singleValueExtendedProperties): FlagUpdate {
    return {
      remoteId: m.id, seen: !!m.isRead, flagged: m.flag?.flagStatus === 'flagged',
      ...(extras && { answered: answered(m) }), ...(m.categories && { categories: m.categories }),
    };
  }

  async function* sync(folderId: string, ctx: SyncContext): AsyncGenerator<SyncBatch> {
    const messages = `/me/mailFolders/${seg(folderId)}/messages`;
    const since = new Date(ctx.since).toISOString();
    const start = (): SyncState => ({
      link: `${messages}/delta${query({
        $select: FULL, ...(deltaExpands && { $expand: EXTRAS }), $filter: `receivedDateTime ge ${since}`, $orderby: 'receivedDateTime desc',
      })}`,
      count: 0,
    });

    const saved = decodeState(ctx.syncState);
    let state = saved ?? start();
    let reset = false; let restarted = false;
    for (;;) {
      let page: { value?: GraphMessage[]; '@odata.nextLink'?: string; '@odata.deltaLink'?: string };
      try {
        page = await client.get(state.backfill ?? state.link, PAGE);
      } catch (error) {
        if (deltaExpands && state.count === 0 && error instanceof GraphError && error.status === 400) {
          deltaExpands = false;
          state = start();
          continue;
        }
        if (!isExpired(error) || restarted) throw error;
        restarted = reset = true;
        state = start();
        continue;
      }

      const items = page.value ?? [];
      const batch = await toBatch(items, reset ? new Set() : ctx.known(), ctx.since);
      const next = page['@odata.nextLink'];
      let done = false;
      if (state.backfill) {
        state = { link: state.link, ...(next && { backfill: next }) };
        done = !next;
      } else {
        const dates = items.map((m) => Date.parse(m.receivedDateTime ?? '')).filter((d) => !Number.isNaN(d));
        const oldest = Math.min(state.oldest ?? Infinity, ...dates);
        const count = state.count === undefined ? undefined : state.count + items.length;
        const link = next ?? page['@odata.deltaLink'];
        if (!link) throw new Error(t('Microsoft 365 ended the synchronization unexpectedly.'));
        if (next) state = { link, ...(count !== undefined && { count, ...(Number.isFinite(oldest) && { oldest }) }) };
        else {
          const cutOff = count !== undefined && count >= DELTA_LIMIT && Number.isFinite(oldest);
          state = { link, ...(cutOff && { backfill: `${messages}${query({
            $select: FULL, $expand: EXTRAS, $orderby: 'receivedDateTime desc',
            $filter: `receivedDateTime ge ${since} and receivedDateTime le ${new Date(oldest).toISOString()}`,
          })}` }) };
          done = !cutOff;
        }
      }
      yield { ...(reset && { reset: true }), ...batch, syncState: JSON.stringify(state) };
      reset = false;
      if (done) return;
    }
  }
  return { sync, search };
}

// ---------- changes ----------

/** Runs one request per message. Messages that no longer exist are not an error; the next sync removes them. */
async function forEach(client: GraphClient, ids: string[], request: (id: string) => BatchRequest) {
  const answers = await client.batch(ids.map(request));
  const failed = answers.filter((a) => !a.ok && a.status !== 404);
  if (failed.length) {
    const first = failure(failed[0]!.status, failed[0]!.body);
    if (ids.length > 1) first.message = t('{failed} of {total} messages could not be changed: {reason}', { failed: failed.length, total: ids.length, reason: first.message });
    throw first;
  }
  return answers;
}

export async function setFlags(client: GraphClient, ids: string[], flags: { seen?: boolean; flagged?: boolean; answered?: boolean }): Promise<void> {
  const json: Record<string, unknown> = {};
  if (flags.seen !== undefined) json.isRead = flags.seen;
  if (flags.flagged !== undefined) json.flag = { flagStatus: flags.flagged ? 'flagged' : 'notFlagged' };
  if (flags.answered !== undefined) {
    json.singleValueExtendedProperties = [
      { id: LAST_VERB, value: flags.answered ? '102' : '0' }, { id: ICON_INDEX, value: flags.answered ? '261' : '256' },
    ];
  }
  if (Object.keys(json).length) await forEach(client, ids, (id) => ({ method: 'PATCH', path: message(id), json }));
}

export async function move(client: GraphClient, ids: string[], targetId: string): Promise<Map<string, string | null>> {
  const answers = await forEach(client, ids, (id) => ({ method: 'POST', path: `${message(id)}/move`, json: { destinationId: targetId } }));
  return new Map(ids.map((id, i) => [id, answers[i]!.body?.id ?? null]));
}

export async function remove(client: GraphClient, ids: string[]): Promise<void> {
  const answers = await client.batch(ids.map((id) => ({ method: 'POST', path: `${message(id)}/permanentDelete` })));
  // 4xx other than "not found": e.g. the action is not offered for this kind of mailbox.
  const rest = ids.filter((_, i) => !answers[i]!.ok && answers[i]!.code !== 'ErrorItemNotFound');
  await forEach(client, rest, (id) => ({ method: 'DELETE', path: message(id) }));
}

export const getSource = (client: GraphClient, messageId: string): Promise<Buffer> => client.bytes(`${message(messageId)}/$value`);
export async function getAttachment(client: GraphClient, messageId: string, attachmentId: string): Promise<Buffer> {
  try {
    return await client.bytes(`${message(messageId)}/attachments/${seg(attachmentId)}/$value`);
  } catch (error) {
    if (error instanceof GraphError && error.status === 405) {
      throw new Error(t('This attachment is a link to OneDrive or SharePoint and can only be opened there.'));
    }
    throw error;
  }
}

/** Categories work without an entry in the master list, but Outlook then shows them without colour. */
export function createCategoryWriter(client: GraphClient) {
  let known: Set<string> | null = null;
  const ensure = async (names: string[]) => {
    known ??= new Set((await client.all('/me/outlook/masterCategories')).map((c) => String(c.displayName).toLowerCase()));
    for (const name of names.filter((n) => !known!.has(n.toLowerCase()))) {
      known.add(name.toLowerCase());
      const colour = [...name].reduce((sum, c) => sum + c.codePointAt(0)!, 0) % 25;
      await client.send('POST', '/me/outlook/masterCategories', { json: { displayName: name, color: `preset${colour}` } });
    }
  };
  return async (id: string, categories: string[]) => {
    await client.send('PATCH', message(id), { json: { categories } });
    if (categories.length) await ensure(categories).catch(() => {});
  };
}
