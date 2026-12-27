// Messages: synchronization, reading, flags, moving and sending.
import { t } from '../../../shared/i18n.ts';
import type { Address } from '../../../shared/types.ts';
import { attachmentFromMime, buildMime, parseMime, type ParsedContent } from '../../mail/mime.ts';
import {
  AuthError, NotSentError, type FlagUpdate, type OutgoingMail, type RemoteMessage, type SearchTerms, type SyncBatch, type SyncContext,
} from '../types.ts';
import { EwsError, isTransient, TransportError } from './errors.ts';
import { htmlToText } from './html.ts';
import { el, find, isTrue, textAt, type Xml, type XmlNode } from './xml.ts';
import {
  changeKeyOf, chunks, deleteField, field, folderId, formatDate, getItem, idOf, itemId, itemOf, itemShape, mapiField, parseDate, setField,
  wellKnown, type EwsClient,
} from './client.ts';

const LAST_VERB = mapiField('0x1081', 'Integer'); // PidTagLastVerbExecuted: 102 reply, 103 reply all, 104 forward
const ICON_INDEX = mapiField('0x1080', 'Integer'); // 261 shows the reply arrow in Outlook

/** What a list view needs; cheap for the server to deliver. */
const STATE_PROPS = [
  ...['item:ItemClass', 'item:DateTimeReceived', 'item:Size', 'item:Categories', 'item:IsDraft', 'item:Flag', 'message:IsRead'].map(field), LAST_VERB,
];
const MIME_PROPS = [
  ...STATE_PROPS, ...['item:Importance', 'item:DateTimeSent', 'message:BccRecipients', 'message:InternetMessageId'].map(field),
];
/** Everything needed to rebuild a message whose MIME form the server cannot produce. */
const FULL_PROPS = [
  ...MIME_PROPS,
  ...['item:Subject', 'item:Attachments', 'item:InReplyTo', 'item:InternetMessageHeaders', 'item:Body', 'message:Sender', 'message:From',
    'message:ToRecipients', 'message:CcRecipients', 'message:ReplyTo', 'message:References'].map(field),
];

const FETCH_COUNT = 20;
const FETCH_BYTES = 8 * 1024 * 1024;
/** Larger items are loaded without attachments; those are then fetched one by one when opened. */
const MAX_MIME = 60 * 1024 * 1024;
const FIND_PAGE = 200;
const SYNC_PAGE = 100;
const DRAIN_PAGE = 512; // maximum the schema allows
const WRITE_CHUNK = 100;

interface State {
  id: string; changeKey: string; size: number; received: number; seen: boolean; flagged: boolean; answered: boolean; isDraft: boolean; categories: string[];
  /** Calendar items, contacts and the like can lie in mail folders, too. */
  isMail: boolean;
}

function readState(item: XmlNode): State {
  const itemClass = textAt(item, 'ItemClass');
  const verb = item.children.find((c) => c.name === 'ExtendedProperty' && parseInt(find(c, 'ExtendedFieldURI')?.attrs.PropertyTag ?? '', 16) === 0x1081);
  return {
    id: idOf(item), changeKey: changeKeyOf(item),
    size: Number(textAt(item, 'Size')) || 0,
    received: parseDate(textAt(item, 'DateTimeReceived')),
    seen: isTrue(item, 'IsRead'),
    flagged: textAt(item, 'Flag', 'FlagStatus') === 'Flagged',
    answered: /^10[23]$/.test(textAt(verb, 'Value')),
    isDraft: isTrue(item, 'IsDraft'),
    categories: find(item, 'Categories')?.children.map((c) => c.text) ?? [],
    isMail: !/^(CalendarItem|Contact|DistributionList|Task)$/.test(item.name) && !/^IPM\.(Appointment|Contact|DistList|Task|StickyNote|Activity|Configuration)\b/i.test(itemClass),
  };
}
const toFlags = (s: State): FlagUpdate => ({ remoteId: s.id, seen: s.seen, flagged: s.flagged, answered: s.answered, categories: s.categories });

const mailboxes = (node: XmlNode | undefined): Address[] => (node?.children ?? []).filter((c) => c.name === 'Mailbox')
  .map((m) => ({ name: textAt(m, 'Name'), address: textAt(m, 'EmailAddress') })).filter((a) => a.address || a.name);

function toMessage(item: XmlNode, state: State, content: ParsedContent): RemoteMessage {
  const importance = textAt(item, 'Importance').toLowerCase();
  return {
    ...content,
    remoteId: state.id, seen: state.seen, flagged: state.flagged, answered: state.answered, isDraft: state.isDraft, categories: state.categories,
    date: state.received || parseDate(textAt(item, 'DateTimeSent')) || content.date,
    messageId: content.messageId || textAt(item, 'InternetMessageId'),
    bcc: content.bcc.length ? content.bcc : mailboxes(find(item, 'BccRecipients')),
    importance: importance === 'high' || importance === 'low' || importance === 'normal' ? importance : content.importance,
  };
}

const KEPT_HEADERS = new Set(['list-unsubscribe', 'list-id', 'precedence', 'auto-submitted', 'x-auto-response-suppress', 'return-path']);

/** Content assembled from properties instead of MIME. */
function contentFromProps(item: XmlNode): ParsedContent {
  const body = find(item, 'Body');
  const isHtml = body?.attrs.BodyType === 'HTML';
  const headers: Record<string, string> = {};
  for (const h of find(item, 'InternetMessageHeaders')?.children ?? []) {
    const name = (h.attrs.HeaderName ?? '').toLowerCase();
    if (KEPT_HEADERS.has(name)) headers[name] = h.text;
  }
  return {
    messageId: textAt(item, 'InternetMessageId'), inReplyTo: textAt(item, 'InReplyTo'),
    references: textAt(item, 'References').split(/\s+/).filter(Boolean),
    from: mailboxes(find(item, 'From'))[0] ?? mailboxes(find(item, 'Sender'))[0] ?? { name: '', address: '' },
    to: mailboxes(find(item, 'ToRecipients')), cc: mailboxes(find(item, 'CcRecipients')), bcc: mailboxes(find(item, 'BccRecipients')),
    replyTo: mailboxes(find(item, 'ReplyTo')),
    subject: textAt(item, 'Subject'), date: 0,
    html: isHtml ? body!.text : null, text: isHtml ? htmlToText(body!.text) : body?.text ?? '',
    importance: 'normal',
    attachments: (find(item, 'Attachments')?.children ?? []).map((a) => ({
      remoteId: ATTACHMENT_ID + (find(a, 'AttachmentId')?.attrs.Id ?? ''),
      filename: textAt(a, 'Name') || t('Attachment'), contentType: textAt(a, 'ContentType') || 'application/octet-stream',
      size: Number(textAt(a, 'Size')) || 0, inline: isTrue(a, 'IsInline'),
    })),
    ics: null, headers,
  };
}
/** Marks attachment handles that are EWS ids; all others are indexes into the MIME structure. */
const ATTACHMENT_ID = 'ews:';

const ambiguousSendErrors = new Set(['ErrorTimeoutExpired', 'ErrorInternalServerError', 'ErrorInternalServerTransientError', 'INVALID_RESPONSE']);
const permanentSendErrors = new Set([
  'ErrorAccessDenied', 'ErrorAccountDisabled', 'ErrorContentConversionFailed', 'ErrorInvalidRecipients', 'ErrorMessageSizeExceeded', 'ErrorMimeContentInvalid',
  'ErrorMimeContentInvalidBase64String', 'ErrorMissingRecipients', 'ErrorSchemaValidation', 'ErrorSendAsDenied', 'HTTP_413',
]);

function sendError(e: unknown): Error {
  if (e instanceof AuthError) return new NotSentError(e.message, true);
  if (e instanceof TransportError && !e.sent) return new NotSentError(e.message);
  if (e instanceof EwsError) {
    // A gateway may report 5xx although Exchange behind it has accepted the mail; 503 means nobody took the request.
    const unsure = ambiguousSendErrors.has(e.code) || (/^HTTP_5/.test(e.code) && e.code !== 'HTTP_503');
    if (!unsure) return new NotSentError(e.message, permanentSendErrors.has(e.code));
  }
  return e instanceof Error ? e : new Error(t('Unknown error while sending.'));
}

export class EwsMail {
  readonly #client: EwsClient;
  constructor(client: EwsClient) { this.#client = client; }

  // --- synchronization ---

  async *sync(folder: string, ctx: SyncContext): AsyncGenerator<SyncBatch> {
    if (!ctx.syncState) return yield* this.#initial(folder, ctx.since, ctx.known());
    try {
      yield* this.#incremental(folder, ctx, ctx.syncState);
    } catch (e) {
      if (!(e instanceof EwsError && e.code === 'ErrorInvalidSyncStateData')) throw e;
      yield { reset: true };
      yield* this.#initial(folder, ctx.since, new Set());
    }
  }

  /**
   * SyncFolderItems delivers in no useful order and cannot be limited by date. So the mail comes from FindItem, newest
   * first, and the sync state from a run through SyncFolderItems afterwards. Whatever changed between the two is
   * found by listing the folder a second time; only then is the state safe to resume from.
   */
  async *#initial(folder: string, since: number, known: Set<string>): AsyncGenerator<SyncBatch> {
    const stored = new Set(known);
    const listed = new Map<string, string>();
    const revision = (s: State) => `${s.changeKey} ${s.seen}`;
    for await (const page of this.#find(folder, since)) {
      for (const s of page) listed.set(s.id, revision(s));
      yield* this.#deliver(page, stored);
    }

    const existing = new Set<string>();
    let syncState = '';
    for (let done = false; !done;) {
      const page = await this.#changes(folder, syncState, DRAIN_PAGE);
      for (const c of page.changes) if (c.kind === 'Delete') existing.delete(c.id); else existing.add(c.id);
      done = page.done || page.syncState === syncState;
      syncState = page.syncState;
    }

    for await (const page of this.#find(folder, since)) {
      for (const s of page) existing.add(s.id);
      yield* this.#deliver(page.filter((s) => listed.get(s.id) !== revision(s)), stored);
    }
    yield { deletes: [...new Set([...known, ...listed.keys()])].filter((id) => !existing.has(id)), syncState };
  }

  async *#incremental(folder: string, ctx: SyncContext, syncState: string): AsyncGenerator<SyncBatch> {
    for (let done = false; !done;) {
      const page = await this.#changes(folder, syncState, SYNC_PAGE);
      const known = ctx.known();
      const deletes = page.changes.filter((c) => c.kind === 'Delete').map((c) => c.id);
      const created = new Set(page.changes.filter((c) => c.kind === 'Create').map((c) => c.id));
      const changed = [...new Set(page.changes.filter((c) => c.kind !== 'Delete').map((c) => c.id))];
      const states: State[] = [];
      for (const ids of chunks(changed, WRITE_CHUNK)) states.push(...await this.#states(ids));
      // Changes to mail from before the sync window must not bring single old messages into the app.
      yield* this.#deliver(states.filter((s) => known.has(s.id) || created.has(s.id) || s.received >= ctx.since), new Set(known));
      done = page.done || page.syncState === syncState;
      syncState = page.syncState;
      yield { deletes, syncState };
    }
  }

  /** Yields flags of messages already stored and the content of all others, and adds the latter to `stored`. */
  async *#deliver(states: State[], stored: Set<string>): AsyncGenerator<SyncBatch> {
    const mail = states.filter((s) => s.isMail);
    // The content of a received message does not change; that of a draft does.
    const isStored = (s: State) => stored.has(s.id) && !s.isDraft;
    const flags = mail.filter(isStored).map(toFlags);
    if (flags.length) yield { flags };
    let batch: State[] = [], bytes = 0;
    const missing = mail.filter((s) => !isStored(s));
    for (const [i, s] of missing.entries()) {
      batch.push(s);
      bytes += s.size;
      const next = missing[i + 1];
      if (next && batch.length < FETCH_COUNT && bytes + next.size <= FETCH_BYTES) continue;
      const upserts = await this.#fetch(batch);
      for (const m of upserts) stored.add(m.remoteId);
      if (upserts.length) yield { upserts };
      batch = [];
      bytes = 0;
    }
  }

  async *#find(folder: string, since: number): AsyncGenerator<State[]> {
    for (let offset = 0; ;) {
      const root = find(await this.#client.one(el('m:FindItem', { Traversal: 'Shallow' },
        itemShape({ props: STATE_PROPS }),
        el('m:IndexedPageItemView', { MaxEntriesReturned: FIND_PAGE, Offset: offset, BasePoint: 'Beginning' }),
        el('m:Restriction', null, el('t:IsGreaterThanOrEqualTo', null,
          field('item:DateTimeReceived'),
          el('t:FieldURIOrConstant', null, el('t:Constant', { Value: formatDate(since) })))),
        el('m:SortOrder', null, el('t:FieldOrder', { Order: 'Descending' }, field('item:DateTimeReceived'))),
        el('m:ParentFolderIds', null, folderId(folder))), { idempotent: true }), 'RootFolder');
      const items = find(root, 'Items')?.children ?? [];
      if (items.length) yield items.map(readState);
      if (!items.length || root?.attrs.IncludesLastItemInRange !== 'false') return;
      offset = Number(root.attrs.IndexedPagingOffset) || offset + items.length;
    }
  }

  /** The query language knows dates only in the format of the mailbox's own region, so those are checked here. */
  async search(folder: string, t: SearchTerms, known: Set<string>, limit: number): Promise<RemoteMessage[]> {
    const name = { from: 'from', to: 'to', subject: 'subject', body: 'body' } as const;
    const words = t.words.map((w) => `${w.field ? `${name[w.field]}:` : ''}"${w.text.replace(/["\\]/g, ' ').trim()}"`);
    if (t.attachments) words.push('hasattachment:true');
    const states: State[] = [];
    for (let offset = 0; states.length < limit && offset < 2_000;) {
      const root = find(await this.#client.one(el('m:FindItem', { Traversal: 'Shallow' },
        itemShape({ props: STATE_PROPS }),
        el('m:IndexedPageItemView', { MaxEntriesReturned: FIND_PAGE, Offset: offset, BasePoint: 'Beginning' }),
        // A filter and a query exclude each other.
        words.length ? null : el('m:Restriction', null, el('t:IsGreaterThanOrEqualTo', null, field('item:DateTimeReceived'),
          el('t:FieldURIOrConstant', null, el('t:Constant', { Value: formatDate(t.after ?? 0) })))),
        el('m:SortOrder', null, el('t:FieldOrder', { Order: 'Descending' }, field('item:DateTimeReceived'))),
        el('m:ParentFolderIds', null, folderId(folder)),
        words.length ? el('m:QueryString', null, words.join(' AND ')) : null), { idempotent: true }), 'RootFolder');
      const items = (find(root, 'Items')?.children ?? []).map(readState);
      states.push(...items.filter((s) => s.isMail && !known.has(s.id) && s.received < (t.before ?? Infinity) && s.received >= (t.after ?? 0)
        && (t.seen === undefined || s.seen === t.seen) && (!t.flagged || s.flagged)));
      if (!items.length || root?.attrs.IncludesLastItemInRange !== 'false' || items.at(-1)!.received < (t.after ?? 0)) break;
      offset = Number(root.attrs.IndexedPagingOffset) || offset + items.length;
    }
    const out: RemoteMessage[] = [];
    for await (const b of this.#deliver(states.slice(0, limit), new Set())) out.push(...b.upserts ?? []);
    return out;
  }

  async #changes(folder: string, syncState: string, max: number) {
    // Always the same minimal shape, because a sync state belongs to the shape it was created with.
    const node = await this.#client.one(el('m:SyncFolderItems', null,
      itemShape(),
      el('m:SyncFolderId', null, folderId(folder)),
      syncState && el('m:SyncState', null, syncState),
      el('m:MaxChangesReturned', null, max)), { idempotent: true });
    return {
      syncState: textAt(node, 'SyncState'),
      done: textAt(node, 'IncludesLastItemInRange') !== 'false',
      changes: (find(node, 'Changes')?.children ?? []).map((c) => (
        { kind: c.name, id: idOf(c) || idOf(c.children[0]) })).filter((c) => c.id),
    };
  }

  /** Current list properties; items that are gone or unreadable are left out. */
  async #states(ids: string[]): Promise<State[]> {
    const messages = await this.#client.call(getItem(ids.map((id) => itemId(id)), { props: STATE_PROPS }), { idempotent: true });
    return messages.flatMap((m) => {
      if (m.error && isTransient(m.error)) throw m.error;
      const item = itemOf(m.node);
      return !m.error && item ? [readState(item)] : [];
    });
  }

  /** Loads complete messages. One unreadable item neither loses the others nor stops the sync. */
  async #fetch(states: State[]): Promise<RemoteMessage[]> {
    const small = states.filter((s) => s.size <= MAX_MIME);
    if (states.length === 1 && !small.length) return this.#fetchWithoutMime(states[0]!);
    let responses;
    try {
      responses = await this.#client.call(getItem(small.map((s) => itemId(s.id)), { mime: true, props: MIME_PROPS }), { idempotent: true });
    } catch (e) {
      if (isTransient(e)) throw e;
      if (states.length === 1) return this.#fetchWithoutMime(states[0]!);
      const out: RemoteMessage[] = [];
      for (const s of states) out.push(...await this.#fetch([s]));
      return out;
    }
    const out: RemoteMessage[] = [];
    for (const [i, s] of small.entries()) {
      const r = responses[i];
      if (r?.error && isTransient(r.error)) throw r.error;
      if (r?.error?.code === 'ErrorItemNotFound') continue; // deleted or moved meanwhile, reported by the next sync
      const item = r && itemOf(r.node);
      const mime = item && textAt(item, 'MimeContent');
      let content: ParsedContent | null = null;
      if (mime) content = await parseMime(Buffer.from(mime, 'base64')).catch(() => null);
      if (item && content) out.push(toMessage(item, readState(item), content));
      else out.push(...await this.#fetchWithoutMime(s));
    }
    for (const s of states) if (s.size > MAX_MIME) out.push(...await this.#fetchWithoutMime(s));
    return out;
  }

  async #fetchWithoutMime(state: State): Promise<RemoteMessage[]> {
    try {
      const item = itemOf(await this.#client.one(getItem([itemId(state.id)], { body: 'Best', props: FULL_PROPS }), { idempotent: true }));
      if (item) return [toMessage(item, readState(item), contentFromProps(item))];
    } catch (e) {
      if (isTransient(e)) throw e;
      if (e instanceof EwsError && e.code === 'ErrorItemNotFound') return [];
    }
    // Better a visible placeholder than mail that silently never shows up.
    const empty: XmlNode = { name: 'Message', attrs: {}, children: [], text: '' };
    return [toMessage(empty, state, {
      ...contentFromProps(empty), subject: t('(Message not readable)'), text: t('The Exchange server could not deliver this message.'),
    })];
  }

  // --- changes ---

  async #each(ids: string[], request: (part: string[]) => Xml): Promise<void> {
    for (const part of chunks(ids, WRITE_CHUNK)) {
      for (const m of await this.#client.call(request(part), { idempotent: true })) {
        if (m.error && m.error.code !== 'ErrorItemNotFound') throw m.error;
      }
    }
  }

  #update(ids: string[], updates: Xml[]): Promise<void> {
    return this.#each(ids, (part) => el('m:UpdateItem', {
      ConflictResolution: 'AlwaysOverwrite', MessageDisposition: 'SaveOnly', SendMeetingInvitationsOrCancellations: 'SendToNone', SuppressReadReceipts: true,
    },
      el('m:ItemChanges', null, part.map((id) => el('t:ItemChange', null, itemId(id), el('t:Updates', null, updates))))));
  }

  async setFlags(ids: string[], flags: { seen?: boolean; flagged?: boolean; answered?: boolean }): Promise<void> {
    const updates: Xml[] = [];
    if (flags.flagged !== undefined) {
      updates.push(setField(field('item:Flag'), 'Message', el('t:Flag', null, el('t:FlagStatus', null, flags.flagged ? 'Flagged' : 'NotFlagged'))));
    }
    if (flags.answered !== undefined) {
      const property = (uri: Xml, value: number) => (flags.answered
        ? setField(uri, 'Message', el('t:ExtendedProperty', null, uri, el('t:Value', null, value))) : deleteField(uri));
      updates.push(property(LAST_VERB, 102), property(ICON_INDEX, 261));
    }
    if (flags.seen !== undefined) updates.push(setField(field('message:IsRead'), 'Message', el('t:IsRead', null, String(flags.seen))));
    if (updates.length) await this.#update(ids, updates);
  }

  async setCategories(id: string, categories: string[]): Promise<void> {
    const uri = field('item:Categories');
    await this.#update([id], [categories.length
      ? setField(uri, 'Message', el('t:Categories', null, categories.map((c) => el('t:String', null, c)))) : deleteField(uri)]);
  }

  async move(ids: string[], target: string): Promise<Map<string, string | null>> {
    const moved = new Map<string, string | null>();
    for (const part of chunks(ids, WRITE_CHUNK)) {
      const messages = await this.#client.call(el('m:MoveItem', null,
        el('m:ToFolderId', null, folderId(target)),
        el('m:ItemIds', null, part.map((id) => itemId(id))),
        el('m:ReturnNewItemIds', null, 'true')), { idempotent: false });
      for (const [i, id] of part.entries()) {
        const m = messages[i];
        if (m?.error && m.error.code !== 'ErrorItemNotFound') throw m.error;
        moved.set(id, (m && !m.error && idOf(itemOf(m.node))) || null);
      }
    }
    return moved;
  }

  remove(ids: string[]): Promise<void> {
    return this.#each(ids, (part) => el('m:DeleteItem', { DeleteType: 'HardDelete', SendMeetingCancellations: 'SendToNone', SuppressReadReceipts: true },
      el('m:ItemIds', null, part.map((id) => itemId(id)))));
  }

  async getAttachment(message: string, attachment: string): Promise<Buffer> {
    if (attachment.startsWith(ATTACHMENT_ID)) {
      const node = await this.#client.one(el('m:GetAttachment', null,
        el('m:AttachmentShape', null, el('t:IncludeMimeContent', null, 'true')),
        el('m:AttachmentIds', null, el('t:AttachmentId', { Id: attachment.slice(ATTACHMENT_ID.length) }))), { idempotent: true });
      const file = find(node, 'Attachments')?.children[0];
      // Attached mails carry their content one level deeper.
      const data = textAt(file, 'Content') || (file?.children.map((c) => textAt(c, 'MimeContent')).find(Boolean) ?? '');
      return Buffer.from(data, 'base64');
    }
    const item = itemOf(await this.#client.one(getItem([itemId(message)], { mime: true }), { idempotent: true }));
    return attachmentFromMime(Buffer.from(textAt(item, 'MimeContent'), 'base64'), Number(attachment));
  }

  // --- sending ---

  /**
   * Bcc recipients are handed over as a property and never appear in the MIME text: Exchange delivers to the
   * recipients of the item, so they get the mail while no copy of it can reveal them.
   */
  #create(mail: OutgoingMail, mime: Buffer, disposition: 'SaveOnly' | 'SendAndSaveCopy', folder: Xml): Promise<XmlNode> {
    return this.#client.one(el('m:CreateItem', { MessageDisposition: disposition },
      el('m:SavedItemFolderId', null, folder),
      el('m:Items', null, el('t:Message', null,
        el('t:MimeContent', { CharacterSet: 'UTF-8' }, mime.toString('base64')),
        mail.bcc.length ? el('t:BccRecipients', null, mail.bcc.map((a) => el('t:Mailbox', null,
          el('t:Name', null, a.name || a.address), el('t:EmailAddress', null, a.address)))) : null,
        el('t:IsRead', null, 'true')))), { idempotent: false });
  }

  async send(mail: OutgoingMail): Promise<void> {
    const mime = await buildMime(mail).catch(() => { throw new NotSentError(t('The message could not be created.'), true); });
    try {
      await this.#create(mail, mime, 'SendAndSaveCopy', wellKnown('sentitems'));
    } catch (e) { throw sendError(e); }
  }

  async saveDraft(folder: string, mail: OutgoingMail, previous: string | null): Promise<string | null> {
    const id = idOf(itemOf(await this.#create(mail, await buildMime(mail), 'SaveOnly', folderId(folder)))) || null;
    // The new version is safe by now; a leftover old one is no reason to report a failure.
    if (previous) await this.remove([previous]).catch(() => {});
    return id;
  }
}
