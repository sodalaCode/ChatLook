// The provider against a stateful imitation of Exchange. It checks requests the way the real schema does (names, order, required
// attributes) and answers only with the properties that were asked for.
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import { after, test } from 'node:test';
import type { EventInput } from '../shared/types.ts';
import { createEwsProvider, type EwsOptions } from '../server/providers/ews.ts';
import { askServer } from '../server/providers/ews/autodiscover.ts';
import type { Tuning } from '../server/providers/ews/client.ts';
import { ntlmv2Response, ntowfv2 } from '../server/providers/ews/ntlm.ts';
import { el, find, parseXml, textAt, type Xml, type XmlNode } from '../server/providers/ews/xml.ts';
import { AuthError, NotSentError, type OutgoingMail, type SyncBatch } from '../server/providers/types.ts';

// --- schema, taken from types.xsd and messages.xsd ---

const ITEM = ['MimeContent', 'ItemId', 'ParentFolderId', 'ItemClass', 'Subject', 'Sensitivity', 'Body', 'Attachments', 'DateTimeReceived', 'Size', 'Categories',
  'Importance', 'InReplyTo', 'IsSubmitted', 'IsDraft', 'IsFromMe', 'IsResend', 'IsUnmodified', 'InternetMessageHeaders', 'DateTimeSent', 'DateTimeCreated',
  'ResponseObjects', 'ReminderDueBy', 'ReminderIsSet', 'ReminderNextTime', 'ReminderMinutesBeforeStart', 'DisplayCc', 'DisplayTo', 'HasAttachments',
  'ExtendedProperty', 'Culture', 'EffectiveRights', 'LastModifiedName', 'LastModifiedTime', 'IsAssociated', 'WebClientReadFormQueryString',
  'WebClientEditFormQueryString', 'ConversationId', 'UniqueBody', 'Flag'];
const MESSAGE = [...ITEM, 'Sender', 'ToRecipients', 'CcRecipients', 'BccRecipients', 'IsReadReceiptRequested', 'IsDeliveryReceiptRequested', 'ConversationIndex',
  'ConversationTopic', 'From', 'InternetMessageId', 'IsRead', 'IsResponseRequested', 'References', 'ReplyTo'];
const CALENDAR = [...ITEM, 'UID', 'RecurrenceId', 'DateTimeStamp', 'Start', 'End', 'OriginalStart', 'IsAllDayEvent', 'LegacyFreeBusyStatus', 'Location', 'When',
  'IsMeeting', 'IsCancelled', 'IsRecurring', 'MeetingRequestWasSent', 'IsResponseRequested', 'CalendarItemType', 'MyResponseType', 'Organizer',
  'RequiredAttendees', 'OptionalAttendees', 'Resources', 'ConflictingMeetingCount', 'AdjacentMeetingCount', 'Duration', 'TimeZone', 'AppointmentReplyTime',
  'AppointmentSequenceNumber', 'AppointmentState', 'Recurrence', 'FirstOccurrence', 'LastOccurrence', 'ModifiedOccurrences', 'DeletedOccurrences',
  'MeetingTimeZone', 'StartTimeZone', 'EndTimeZone'];
const CONTACT = [...ITEM, 'FileAs', 'FileAsMapping', 'DisplayName', 'GivenName', 'Initials', 'MiddleName', 'Nickname', 'CompleteName', 'CompanyName',
  'EmailAddresses', 'PhysicalAddresses', 'PhoneNumbers', 'AssistantName', 'Birthday', 'BusinessHomePage', 'Children', 'Companies', 'ContactSource',
  'Department', 'Generation', 'ImAddresses', 'JobTitle', 'Manager', 'Mileage', 'OfficeLocation', 'PostalAddressIndex', 'Profession', 'SpouseName', 'Surname'];
const TASK = [...ITEM, 'ActualWork', 'AssignedTime', 'BillingInformation', 'ChangeCount', 'Companies', 'CompleteDate', 'Contacts', 'DelegationState', 'Delegator',
  'DueDate', 'IsAssignmentEditable', 'IsComplete', 'IsRecurring', 'IsTeamTask', 'Mileage', 'Owner', 'PercentComplete', 'Recurrence', 'StartDate', 'Status'];
/** Allowed children in their order; a trailing "*" allows repetition. Elements not listed must be known leaves. */
const ORDER: Record<string, string[]> = {
  Envelope: ['Header', 'Body'], Header: ['RequestServerVersion', 'TimeZoneContext'], TimeZoneContext: ['TimeZoneDefinition'],
  ItemShape: ['BaseShape', 'IncludeMimeContent', 'BodyType', 'AdditionalProperties'], FolderShape: ['BaseShape', 'AdditionalProperties'],
  GetFolder: ['FolderShape', 'FolderIds'], FindFolder: ['FolderShape', 'IndexedPageFolderView', 'Restriction', 'ParentFolderIds'],
  CreateFolder: ['ParentFolderId', 'Folders'], UpdateFolder: ['FolderChanges'], DeleteFolder: ['FolderIds'], FolderChange: ['FolderId', 'Updates'],
  Folder: ['FolderId', 'ParentFolderId', 'FolderClass', 'DisplayName'],
  FindItem: ['ItemShape', 'IndexedPageItemView', 'CalendarView', 'Restriction', 'SortOrder', 'ParentFolderIds', 'QueryString'], GetItem: ['ItemShape', 'ItemIds'],
  SyncFolderItems: ['ItemShape', 'SyncFolderId', 'SyncState', 'Ignore', 'MaxChangesReturned', 'SyncScope'],
  CreateItem: ['SavedItemFolderId', 'Items'], UpdateItem: ['SavedItemFolderId', 'ItemChanges'], DeleteItem: ['ItemIds'], ItemChange: ['ItemId', 'Updates'],
  MoveItem: ['ToFolderId', 'ItemIds', 'ReturnNewItemIds'], GetAttachment: ['AttachmentShape', 'AttachmentIds'],
  Subscribe: ['StreamingSubscriptionRequest'], StreamingSubscriptionRequest: ['FolderIds', 'EventTypes'], GetStreamingEvents: ['SubscriptionIds', 'ConnectionTimeout'],
  GetUserOofSettingsRequest: ['Mailbox'], SetUserOofSettingsRequest: ['Mailbox', 'UserOofSettings'], Duration: ['StartTime', 'EndTime'],
  UserOofSettings: ['OofState', 'ExternalAudience', 'Duration', 'InternalReply', 'ExternalReply'],
  Message: MESSAGE, CalendarItem: CALENDAR, Contact: CONTACT, Task: TASK,
  AcceptItem: ['ItemClass', 'Sensitivity', 'Body', 'ReferenceItemId'], TentativelyAcceptItem: ['Body', 'ReferenceItemId'], DeclineItem: ['Body', 'ReferenceItemId'],
  Mailbox: ['Name', 'Address', 'EmailAddress', 'RoutingType'], Attendee: ['Mailbox', 'ResponseType'], Flag: ['FlagStatus'],
  SetFolderField: ['FieldURI', 'Folder'], DeleteItemField: ['FieldURI', 'IndexedFieldURI', 'ExtendedFieldURI'], ExtendedProperty: ['ExtendedFieldURI', 'Value'],
  GetUserAvailabilityRequest: ['TimeZone', 'MailboxDataArray', 'FreeBusyViewOptions'], TimeZone: ['Bias', 'StandardTime', 'DaylightTime'], StandardTime: ['Bias', 'Time', 'DayOrder', 'Month', 'DayOfWeek'],
  DaylightTime: ['Bias', 'Time', 'DayOrder', 'Month', 'DayOfWeek'], MailboxData: ['Email', 'AttendeeType', 'ExcludeConflicts'], TimeWindow: ['StartTime', 'EndTime'],
  FreeBusyViewOptions: ['TimeWindow', 'MergedFreeBusyIntervalInMinutes', 'RequestedView'],
  Recurrence: ['DailyRecurrence', 'WeeklyRecurrence', 'AbsoluteMonthlyRecurrence', 'NoEndRecurrence', 'EndDateRecurrence', 'NumberedRecurrence'],
};
const REQUIRED: Record<string, string[]> = {
  FindItem: ['Traversal'], FindFolder: ['Traversal'], UpdateItem: ['ConflictResolution'], DeleteItem: ['DeleteType'], DeleteFolder: ['DeleteType'],
  IndexedPageItemView: ['Offset', 'BasePoint'], IndexedPageFolderView: ['Offset', 'BasePoint'], CalendarView: ['StartDate', 'EndDate'], MimeContent: ['CharacterSet'],
};
/** FindItem refuses these. */
const NOT_FINDABLE = /:(Body|MimeContent|InternetMessageHeaders|BccRecipients|ToRecipients|RequiredAttendees|OptionalAttendees|Resources|Recurrence|Attachments)$/;

const nameOf = (uri: XmlNode) => (uri.name === 'ExtendedFieldURI' ? 'ExtendedProperty'
  : uri.name === 'IndexedFieldURI' ? ({ PhysicalAddress: 'PhysicalAddresses', EmailAddress: 'EmailAddresses', PhoneNumber: 'PhoneNumbers' })[uri.attrs.FieldURI!.split(':')[1]!]!
    : uri.attrs.FieldURI!.split(':')[1]!);

function checkSchema(node: XmlNode, parent?: XmlNode): void {
  // The text of an automatic reply is called Message as well.
  const order = parent?.name.endsWith('Reply') ? undefined : ORDER[node.name];
  if (order) {
    assert.equal(node.text.trim(), '', `Schema: text in <${node.name}>`);
    let at = 0;
    for (const c of node.children) {
      const i = order.indexOf(c.name, at);
      assert.ok(i >= 0, `Schema: <${c.name}> in the wrong place in <${node.name}>`);
      at = i;
    }
  }
  for (const a of REQUIRED[node.name] ?? []) assert.ok(node.attrs[a], `Schema: ${node.name}@${a} is missing`);
  if (node.name === 'SetItemField') {
    const [uri, item, ...rest] = node.children;
    assert.ok(uri && item && !rest.length && item.children.length === 1, 'Schema: SetItemField sets exactly one property');
    assert.equal(item.children[0]!.name, nameOf(uri), 'Schema: FieldURI does not fit the property');
  }
  for (const c of node.children) checkSchema(c, node);
}

// --- the server ---

const toXml = (n: XmlNode): Xml => el(`t:${n.name}`, n.attrs, n.text && !n.children.length ? n.text : null, n.children.map(toXml));
const leaf = (name: string, text: string, attrs: Record<string, string> = {}): XmlNode => ({ name, attrs, children: [], text });
const branch = (name: string, ...children: XmlNode[]): XmlNode => ({ name, attrs: {}, children, text: '' });

interface Item { id: string; folder: string; type: string; props: XmlNode[]; version: number; master?: string; broken?: string }
interface Handled { op: string; request: XmlNode; timeZone?: string }
type Interceptor = (h: Handled, res: ServerResponse, req: IncomingMessage) => boolean | void;

const PASSWORD = 's3cret';
const NOW = Date.parse('2026-12-27T12:00:00Z');
const iso = (ms: number) => new Date(ms).toISOString().replace(/\.\d+Z/, 'Z');

class MockExchange {
  auth: 'basic' | 'ntlm' | 'both' = 'basic';
  folders = new Map<string, { parent: string; name: string; cls: string; wellKnown?: string; hidden?: boolean }>();
  items = new Map<string, Item>();
  changes: { folder: string; kind: string; id: string }[] = [];
  log: Handled[] = [];
  delivered: { to: string[]; mime: string }[] = [];
  streams = new Set<ServerResponse>();
  oof = branch('OofSettings', leaf('OofState', 'Disabled'), leaf('ExternalAudience', 'Known'),
    branch('Duration', leaf('StartTime', '2026-12-01T00:00:00'), leaf('EndTime', '2026-12-02T00:00:00')),
    branch('InternalReply', leaf('Message', '<p>Old</p>')), branch('ExternalReply', leaf('Message', '<p>Old external</p>')));
  intercept: Interceptor | null = null;
  /** First sync state this server still accepts. */
  oldestState = 0;
  authenticated = new WeakSet<Socket>();
  challenged = new WeakMap<Socket, Buffer>();
  handshakes = 0;
  loginFailures = 0;
  #next = 0;
  #dumps = 0;
  server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8');
      if (!this.#login(req, res, body)) return;
      try { this.#handle(body, req, res); } catch (e) {
        this.errors.push(e as Error);
        this.fault(res, 'ErrorSchemaValidation');
      }
    });
  });
  errors: Error[] = [];

  constructor() {
    this.folder('root', '', 'Top of Information Store', 'IPF', 'msgfolderroot');
    for (const [id, name, cls, known] of [
      ['inbox', 'Inbox', 'IPF.Note', 'inbox'], ['sent', 'Sent Items', 'IPF.Note', 'sentitems'], ['drafts', 'Drafts', 'IPF.Note', 'drafts'],
      ['trash', 'Deleted Items', 'IPF.Note', 'deleteditems'], ['junk', 'Junk Email', 'IPF.Note', 'junkemail'],
      ['calendar', 'Calendar', 'IPF.Appointment', 'calendar'], ['contacts', 'Contacts', 'IPF.Contact', 'contacts'], ['tasks', 'Tasks', 'IPF.Task', 'tasks'],
    ] as const) this.folder(id, 'root', name, cls, known);
  }
  folder(id: string, parent: string, name: string, cls = 'IPF.Note', wellKnown?: string, hidden = false) {
    this.folders.set(id, { parent, name, cls, wellKnown, hidden });
  }
  // Real ids differ only in upper and lower case, too.
  newId() { const n = this.#next++; return `AAMk${Math.floor(n / 2)}${n % 2 ? 'x' : 'X'}=`; }

  mail(folder: string, o: { subject?: string; received?: number; read?: boolean; type?: string; cls?: string; body?: string; extra?: XmlNode[]; broken?: string } = {}): string {
    const received = o.received ?? NOW;
    const mime = `From: Bob <bob@extern.example>\r\nTo: anna@company.example\r\nSubject: ${o.subject ?? 'Test'}\r\nMessage-ID: <${this.#next}@extern.example>\r\n`
      + `Date: ${new Date(received).toUTCString()}\r\nList-Id: <list>\r\nMIME-Version: 1.0\r\nContent-Type: multipart/mixed; boundary=b\r\n\r\n`
      + `--b\r\nContent-Type: text/plain; charset=utf-8\r\n\r\n${o.body ?? 'Hello'}\r\n--b\r\nContent-Type: application/pdf; name=a.pdf\r\n`
      + `Content-Disposition: attachment; filename=a.pdf\r\nContent-Transfer-Encoding: base64\r\n\r\nUERG\r\n--b--\r\n`;
    return this.add(folder, o.type ?? 'Message', [
      leaf('MimeContent', Buffer.from(mime).toString('base64'), { CharacterSet: 'UTF-8' }), leaf('ItemClass', o.cls ?? 'IPM.Note'), leaf('Subject', o.subject ?? 'Test'),
      leaf('DateTimeReceived', iso(received)), leaf('Size', String(mime.length)), leaf('Importance', 'Normal'), leaf('IsRead', String(o.read ?? false)),
      leaf('IsDraft', String(folder === 'drafts')), branch('Flag', leaf('FlagStatus', 'NotFlagged')), ...(o.extra ?? []),
    ], o.broken);
  }
  add(folder: string, type: string, props: XmlNode[], broken?: string, master?: string, id = this.newId()): string {
    this.items.set(id, { id, folder, type, props, version: 1, broken, master });
    this.changes.push({ folder, kind: 'Create', id });
    return id;
  }
  remove(id: string) {
    const item = this.items.get(id)!;
    this.items.delete(id);
    this.changes.push({ folder: item.folder, kind: 'Delete', id });
  }
  set(id: string, prop: XmlNode, kind = 'Update') {
    const item = this.items.get(id)!;
    item.props = [...item.props.filter((p) => p.name !== prop.name || (p.name === 'ExtendedProperty'
      && p.children[0]!.attrs.PropertyTag !== prop.children[0]!.attrs.PropertyTag)), prop];
    item.version++;
    this.changes.push({ folder: item.folder, kind, id });
  }
  prop(id: string, ...path: string[]): string { return textAt(branch('x', ...this.items.get(id)!.props), ...path); }
  ops(name: string) { return this.log.filter((h) => h.op === name); }

  // --- login ---

  #login(req: IncomingMessage, res: ServerResponse, body: string): boolean {
    const offer = this.auth === 'both' ? ['Negotiate', 'NTLM', 'Basic realm="x"'] : this.auth === 'ntlm' ? ['NTLM'] : ['Basic realm="x"'];
    const deny = (challenge: string | string[] = offer) => { res.writeHead(401, { 'WWW-Authenticate': challenge }).end('no'); return false; };
    const [scheme, token = ''] = (req.headers.authorization ?? '').split(' ');
    if (scheme === 'Basic' && this.auth !== 'ntlm') {
      if (Buffer.from(token, 'base64').toString() === `COMPANY\\anna:${PASSWORD}`) return true;
      this.loginFailures++;
      return deny();
    }
    if (this.auth === 'basic') return deny();
    if (!scheme) return this.authenticated.has(req.socket) || deny();
    const message = Buffer.from(token, 'base64');
    if (message.readUInt32LE(8) === 1) {
      assert.equal(body, '', 'The request body must not be sent with the first NTLM message');
      const av = (id: number, value: Buffer) => { const h = Buffer.alloc(4); h.writeUInt16LE(id); h.writeUInt16LE(value.length, 2); return Buffer.concat([h, value]); };
      const info = Buffer.concat([av(2, Buffer.from('COMPANY', 'utf16le')), av(7, Buffer.from('0090d336b734c301', 'hex')), av(0, Buffer.alloc(0))]);
      const challenge = Buffer.alloc(56);
      challenge.write('NTLMSSP\0', 'latin1');
      challenge.writeUInt32LE(2, 8);
      challenge.writeUInt32LE(0xa2888205, 20);
      Buffer.from('0123456789abcdef', 'hex').copy(challenge, 24);
      challenge.writeUInt16LE(info.length, 40);
      challenge.writeUInt32LE(56, 44);
      const raw = Buffer.concat([challenge, info]);
      this.challenged.set(req.socket, Buffer.concat([message, raw]));
      return deny(`NTLM ${raw.toString('base64')}`);
    }
    const sent = this.challenged.get(req.socket);
    if (!sent) return deny(); // finished on a different connection
    const field = (at: number) => message.subarray(message.readUInt32LE(at + 4), message.readUInt32LE(at + 4) + message.readUInt16LE(at));
    const nt = field(20), text = (at: number) => field(at).toString('utf16le');
    const key = ntowfv2(text(36), PASSWORD, text(28));
    const temp = nt.subarray(16);
    const expected = ntlmv2Response(key, Buffer.from('0123456789abcdef', 'hex'), temp.subarray(16, 24), temp.subarray(8, 16), temp.subarray(28, -4));
    const unsigned = Buffer.from(message);
    unsigned.fill(0, 72, 88);
    const mic = createHmac('md5', expected.sessionBaseKey).update(sent).update(unsigned).digest();
    if (!expected.nt.equals(nt) || !mic.equals(message.subarray(72, 88)) || text(36) !== 'anna') {
      this.loginFailures++;
      return deny();
    }
    this.handshakes++;
    this.authenticated.add(req.socket);
    return true;
  }

  // --- requests ---

  #handle(body: string, req: IncomingMessage, res: ServerResponse) {
    const root = parseXml(body);
    this.dump('request', body);
    checkSchema(root);
    assert.equal(find(root, 'Header', 'RequestServerVersion')?.attrs.Version, 'Exchange2013_SP1');
    const request = find(root, 'Body')!.children[0]!;
    const handled = { op: request.name, request, timeZone: find(root, 'Header', 'TimeZoneContext', 'TimeZoneDefinition')?.attrs.Id };
    this.log.push(handled);
    if (this.intercept?.(handled, res, req)) return;
    const handler = (this as unknown as Record<string, (r: XmlNode, res: ServerResponse) => Xml[] | null>)[`on${request.name}`];
    assert.ok(handler, `Not imitated: ${request.name}`);
    const messages = handler.call(this, request, res);
    if (messages) this.reply(res, request.name, messages);
  }
  dump(kind: string, xml: string) {
    // For validation against the original schema files, which must not be redistributed.
    const dir = process.env.EWS_DUMP_DIR;
    if (dir) { mkdirSync(dir, { recursive: true }); writeFileSync(`${dir}/${process.pid}-${port(this)}-${this.#dumps++}-${kind}.xml`, xml); }
  }
  envelope(content: Xml): string {
    const xml = '<?xml version="1.0" encoding="utf-8"?>' + el('s:Envelope', { 'xmlns:s': 'http://schemas.xmlsoap.org/soap/envelope/' },
      el('s:Header', null), el('s:Body', null, content)).xml;
    this.dump('response', xml);
    return xml;
  }
  reply(res: ServerResponse, op: string, messages: Xml[]) {
    res.writeHead(200, { 'Content-Type': 'text/xml; charset=utf-8', 'Set-Cookie': ['X-BackEndOverrideCookie=server7; path=/; HttpOnly'] });
    res.end(this.envelope(el(`m:${op}Response`, NS, el('m:ResponseMessages', null, messages))));
  }
  fault(res: ServerResponse, code: string, extra?: Xml) {
    res.writeHead(500, { 'Content-Type': 'text/xml; charset=utf-8' }).end(this.envelope(el('s:Fault', null,
      el('faultcode', null, `a:${code}`), el('faultstring', null, 'secret subject'),
      el('detail', null, el('e:ResponseCode', { 'xmlns:e': 'http://schemas.microsoft.com/exchange/services/2006/errors' }, code), extra))));
  }
  ok(op: string, ...content: (Xml | null)[]) { return el(`m:${op}ResponseMessage`, { ResponseClass: 'Success' }, el('m:ResponseCode', null, 'NoError'), content); }
  error(op: string, code: string, ...content: Xml[]) {
    return el(`m:${op}ResponseMessage`, { ResponseClass: 'Error' }, el('m:MessageText', null, 'secret subject'), el('m:ResponseCode', null, code), content);
  }

  #folderOf(node: XmlNode | undefined): string {
    const id = node?.children[0];
    if (id?.name === 'FolderId') return this.folders.has(id.attrs.Id!) ? id.attrs.Id! : '';
    return [...this.folders].find(([, f]) => f.wellKnown === id?.attrs.Id)?.[0] ?? '';
  }
  #render(item: Item, shape: XmlNode | undefined, finding = false): Xml {
    const wanted = find(shape, 'AdditionalProperties')?.children ?? [];
    for (const w of wanted) assert.ok(!finding || !NOT_FINDABLE.test(w.attrs.FieldURI ?? ''), `FindItem does not return ${w.attrs.FieldURI}`);
    const names = new Set(wanted.map(nameOf));
    if (textAt(shape, 'IncludeMimeContent') === 'true') names.add('MimeContent');
    const props = [...(this.items.get(item.master ?? '')?.props ?? []).filter((p) => !item.props.some((q) => q.name === p.name)), ...item.props]
      .filter((p) => names.has(p.name));
    const order = ORDER[item.type] ?? MESSAGE;
    props.push(leaf('ItemId', '', { Id: item.id, ChangeKey: `ck${item.version}` }));
    return el(`t:${item.type}`, null, props.sort((a, b) => order.indexOf(a.name) - order.indexOf(b.name)).map(toXml));
  }

  onGetFolder(r: XmlNode) {
    return find(r, 'FolderIds')!.children.map((c) => {
      const id = this.#folderOf(branch('x', c));
      return id ? this.ok('GetFolder', el('m:Folders', null, el('t:Folder', null, el('t:FolderId', { Id: id, ChangeKey: 'x' }))))
        : this.error('GetFolder', 'ErrorFolderNotFound', el('m:Folders', null));
    });
  }
  onFindFolder(r: XmlNode) {
    assert.equal(r.attrs.Traversal, 'Deep');
    const all = [...this.folders].filter(([id]) => id !== 'root');
    const offset = Number(find(r, 'IndexedPageFolderView')!.attrs.Offset);
    const page = all.slice(offset, offset + 5); // small pages, whatever was asked for
    const kinds: Record<string, string> = { 'IPF.Appointment': 'CalendarFolder', 'IPF.Contact': 'ContactsFolder', 'IPF.Task': 'TasksFolder' };
    return [this.ok('FindFolder', el('m:RootFolder', {
      IndexedPagingOffset: offset + page.length, TotalItemsInView: all.length, IncludesLastItemInRange: offset + page.length >= all.length,
    }, el('t:Folders', null, page.map(([id, f]) => el(`t:${kinds[f.cls] ?? 'Folder'}`, null,
      el('t:FolderId', { Id: id }), el('t:ParentFolderId', { Id: f.parent }), el('t:FolderClass', null, f.cls), el('t:DisplayName', null, f.name),
      f.hidden ? el('t:ExtendedProperty', null, el('t:ExtendedFieldURI', { PropertyTag: '0x10f4', PropertyType: 'Boolean' }), el('t:Value', null, 'true')) : null)))))];
  }
  onCreateFolder(r: XmlNode) {
    const f = find(r, 'Folders', 'Folder')!;
    const id = this.newId();
    this.folder(id, this.#folderOf(find(r, 'ParentFolderId')), textAt(f, 'DisplayName'), textAt(f, 'FolderClass'));
    return [this.ok('CreateFolder', el('m:Folders', null, el('t:Folder', null, el('t:FolderId', { Id: id }))))];
  }
  onUpdateFolder(r: XmlNode) {
    const change = find(r, 'FolderChanges', 'FolderChange')!;
    this.folders.get(find(change, 'FolderId')!.attrs.Id!)!.name = textAt(change, 'Updates', 'SetFolderField', 'Folder', 'DisplayName');
    return [this.ok('UpdateFolder', el('m:Folders', null))];
  }
  onDeleteFolder(r: XmlNode) {
    const id = this.#folderOf(find(r, 'FolderIds'));
    if (r.attrs.DeleteType === 'HardDelete') this.folders.delete(id); else this.folders.get(id)!.parent = 'trash';
    return [this.ok('DeleteFolder')];
  }

  onFindItem(r: XmlNode) {
    const folder = this.#folderOf(find(r, 'ParentFolderIds'));
    let items = [...this.items.values()].filter((i) => i.folder === folder);
    const root = (list: Item[], attrs: Record<string, string | number | boolean>) => [this.ok('FindItem',
      el('m:RootFolder', attrs, el('t:Items', null, list.map((i) => this.#render(i, find(r, 'ItemShape'), true)))))];
    const view = find(r, 'CalendarView');
    if (view) {
      const from = Date.parse(view.attrs.StartDate!), to = Date.parse(view.attrs.EndDate!), max = Number(view.attrs.MaxEntriesReturned);
      if (to - from > 731 * 86_400_000) return [this.error('FindItem', 'ErrorCalendarViewRangeTooBig')];
      items = items.filter((i) => this.prop(i.id, 'CalendarItemType') !== 'RecurringMaster')
        .filter((i) => Date.parse(this.prop(i.id, 'Start')) < to && Date.parse(this.prop(i.id, 'End')) > from);
      return root(items.slice(0, max), { TotalItemsInView: items.length, IncludesLastItemInRange: items.length <= max });
    }
    const query = find(r, 'QueryString')?.text;
    if (query !== undefined) {
      if (find(r, 'Restriction')) return [this.error('FindItem', 'ErrorInvalidOperation')];
      items = items.filter((i) => query.split(' AND ').every((q) => {
        const [, field, value] = /^(?:(\w+):)?"?(.*?)"?$/.exec(q)!, all = field === 'subject' ? this.prop(i.id, 'Subject') : Buffer.from(this.prop(i.id, 'MimeContent'), 'base64').toString();
        return field === 'hasattachment' ? /attachment;/.test(all) : all.toLowerCase().includes(value!.toLowerCase());
      }));
    }
    const since = Date.parse(find(r, 'Restriction', 'IsGreaterThanOrEqualTo', 'FieldURIOrConstant', 'Constant')?.attrs.Value ?? '1970-01-01T00:00:00Z');
    items = items.filter((i) => !(Date.parse(this.prop(i.id, 'DateTimeReceived')) < since))
      .sort((a, b) => Date.parse(this.prop(b.id, 'DateTimeReceived')) - Date.parse(this.prop(a.id, 'DateTimeReceived')));
    const offset = Number(find(r, 'IndexedPageItemView')!.attrs.Offset);
    const page = items.slice(offset, offset + 30);
    return root(page, { IndexedPagingOffset: offset + page.length, TotalItemsInView: items.length, IncludesLastItemInRange: offset + page.length >= items.length });
  }
  onGetItem(r: XmlNode) {
    const shape = find(r, 'ItemShape');
    return find(r, 'ItemIds')!.children.map((ref) => {
      let item = this.items.get(ref.attrs.Id ?? ref.attrs.OccurrenceId ?? '');
      if (ref.name === 'RecurringMasterItemId') item = this.items.get(item?.master ?? '');
      const mime = textAt(shape, 'IncludeMimeContent') === 'true';
      if (!item) return this.error('GetItem', 'ErrorItemNotFound', el('m:Items', null));
      if (item.broken === 'all' && find(shape, 'AdditionalProperties')?.children.some((c) => c.attrs.FieldURI === 'item:Body')) return this.error('GetItem', 'ErrorCorruptData', el('m:Items', null));
      if (item.broken && mime) return this.error('GetItem', 'ErrorContentConversionFailed', el('m:Items', null));
      return this.ok('GetItem', el('m:Items', null, this.#render(item, shape)));
    });
  }
  onSyncFolderItems(r: XmlNode) {
    assert.equal(find(r, 'ItemShape')!.children.length, 1);
    const folder = this.#folderOf(find(r, 'SyncFolderId'));
    const state = textAt(r, 'SyncState');
    const from = state ? Number(/^sync:(\d+)$/.exec(state)?.[1] ?? NaN) : 0;
    if (!(from >= (state ? this.oldestState : 0))) return [this.error('SyncFolderItems', 'ErrorInvalidSyncStateData', el('m:IncludesLastItemInRange', null, 'true'))];
    const max = Math.min(Number(textAt(r, 'MaxChangesReturned')), 7);
    const out = new Map<string, string>();
    let at = from;
    for (; at < this.changes.length && out.size < max; at++) {
      const c = this.changes[at]!;
      if (c.folder !== folder) continue;
      const exists = this.items.get(c.id)?.folder === folder;
      const before = out.get(c.id);
      if (c.kind === 'Delete') { if (before === 'Create' || !state) out.delete(c.id); else out.set(c.id, 'Delete'); }
      else if (exists) out.set(c.id, before === 'Create' ? 'Create' : before === 'Update' ? 'Update' : state ? c.kind : 'Create');
    }
    const rest = this.changes.slice(at).some((c) => c.folder === folder);
    return [this.ok('SyncFolderItems', el('m:SyncState', null, `sync:${at}`), el('m:IncludesLastItemInRange', null, String(!rest)),
      el('m:Changes', null, [...out].map(([id, kind]) => {
        const ref = el('t:ItemId', { Id: id, ChangeKey: 'x' });
        if (kind === 'Delete') return el('t:Delete', null, ref);
        if (kind === 'ReadFlagChange') return el('t:ReadFlagChange', null, ref, el('t:IsRead', null, this.prop(id, 'IsRead')));
        return el(`t:${kind}`, null, el(`t:${this.items.get(id)!.type}`, null, ref));
      })))];
  }
  onCreateItem(r: XmlNode) {
    const item = find(r, 'Items')!.children[0]!;
    const folder = this.#folderOf(find(r, 'SavedItemFolderId'));
    const props = [...item.children];
    if (/^(Accept|TentativelyAccept|Decline)Item$/.test(item.name)) {
      const invite = this.items.get(find(item, 'ReferenceItemId')!.attrs.Id!)!;
      assert.equal(find(item, 'ReferenceItemId')!.attrs.ChangeKey, `ck${invite.version}`);
      this.remove(invite.id);
      return [this.ok('CreateItem', el('m:Items', null))];
    }
    if (item.name === 'Message') {
      const mime = Buffer.from(textAt(item, 'MimeContent'), 'base64').toString();
      if (r.attrs.MessageDisposition === 'SendAndSaveCopy') {
        const visible = [...mime.matchAll(/^(?:To|Cc): (.*(?:\r\n .*)*)/gim)].flatMap((m) => [...m[1]!.matchAll(/[\w.+-]+@[\w.-]+/g)].map((a) => a[0]));
        this.delivered.push({ to: [...visible, ...(find(item, 'BccRecipients')?.children ?? []).map((m) => textAt(m, 'EmailAddress'))], mime });
      }
      props.push(leaf('ItemClass', 'IPM.Note'), leaf('DateTimeReceived', iso(NOW)), leaf('IsDraft', String(r.attrs.MessageDisposition === 'SaveOnly')));
    } else if (item.name === 'CalendarItem') {
      assert.ok(r.attrs.SendMeetingInvitations);
      assert.equal(new Set(['StartTimeZone', 'EndTimeZone'].map((z) => find(item, z)?.attrs.Id)).size, 1);
      const meeting = !!find(item, 'RequiredAttendees');
      const uid = `uid-${this.#next}`;
      props.push(leaf('UID', uid), leaf('IsMeeting', String(meeting)), leaf('MyResponseType', 'Organizer'), leaf('CalendarItemType', find(item, 'Recurrence') ? 'RecurringMaster' : 'Single'),
        branch('Organizer', branch('Mailbox', leaf('Name', 'Anna'), leaf('EmailAddress', 'anna@company.example'))));
    }
    const id = this.add(folder, item.name, props);
    if (find(item, 'Recurrence')) this.#expand(id);
    return [this.ok('CreateItem', el('m:Items', null, el(`t:${item.name}`, null, el('t:ItemId', { Id: id, ChangeKey: 'ck1' }))))];
  }
  /** Occurrences of numbered daily and weekly series. */
  #expand(master: string) {
    for (const i of [...this.items.values()]) if (i.master === master) this.items.delete(i.id);
    const count = Number(this.prop(master, 'Recurrence', 'NumberedRecurrence', 'NumberOfOccurrences')) || 3;
    const step = (this.prop(master, 'Recurrence', 'DailyRecurrence', 'Interval') ? 1 : 7) * 86_400_000;
    for (let n = 0; n < count; n++) {
      const shift = (name: string) => leaf(name, iso(Date.parse(this.prop(master, name)) + n * step));
      this.add('calendar', 'CalendarItem', [shift('Start'), shift('End'), leaf('CalendarItemType', 'Occurrence')], undefined, master);
    }
  }
  onUpdateItem(r: XmlNode) {
    return find(r, 'ItemChanges')!.children.map((change) => {
      const id = find(change, 'ItemId')!.attrs.Id!;
      const item = this.items.get(id);
      if (!item) return this.error('UpdateItem', 'ErrorItemNotFound', el('m:Items', null));
      if (item.type === 'CalendarItem') assert.ok(r.attrs.SendMeetingInvitationsOrCancellations);
      if (item.type === 'Message') assert.equal(r.attrs.MessageDisposition, 'SaveOnly');
      for (const u of find(change, 'Updates')!.children) {
        const [uri, value] = u.children;
        const name = nameOf(uri!);
        if (uri!.name === 'IndexedFieldURI') {
          // Replaces or removes one part of one entry.
          const key = uri!.attrs.FieldIndex!, part = uri!.attrs.FieldURI!.split(':')[2];
          const list = item.props.find((p) => p.name === name)?.children ?? [];
          const old = list.find((e) => e.attrs.Key === key);
          const fresh = value ? find(value, name, 'Entry')! : undefined;
          assert.ok(!fresh || fresh.attrs.Key === key);
          const merged = part ? { ...leaf('Entry', '', { Key: key }), children: [...(old?.children ?? []).filter((c) => c.name !== part), ...(fresh?.children ?? [])] } : fresh;
          this.set(id, branch(name, ...list.filter((e) => e !== old), ...(merged ? [merged] : [])));
        } else if (value) this.set(id, value.children[0]!, name === 'IsRead' ? 'ReadFlagChange' : 'Update');
        else {
          item.props = item.props.filter((p) => p.name !== name);
          this.changes.push({ folder: item.folder, kind: 'Update', id });
        }
        if (name === 'Recurrence' && !value) this.set(id, leaf('CalendarItemType', 'Single'));
      }
      if (item.type === 'CalendarItem') {
        if (item.master) this.set(id, leaf('CalendarItemType', 'Exception'));
        else if (find(branch('x', ...item.props), 'Recurrence')) { this.set(id, leaf('CalendarItemType', 'RecurringMaster')); this.#expand(id); }
        else for (const o of [...this.items.values()]) if (o.master === id) this.items.delete(o.id);
      }
      return this.ok('UpdateItem', el('m:Items', null, el(`t:${item.type}`, null, el('t:ItemId', { Id: id }))), el('m:ConflictResults', null, el('t:Count', null, 0)));
    });
  }
  onDeleteItem(r: XmlNode) {
    return find(r, 'ItemIds')!.children.map((ref) => {
      const item = this.items.get(ref.attrs.Id!);
      if (!item) return this.error('DeleteItem', 'ErrorItemNotFound');
      if (item.type === 'CalendarItem') assert.ok(r.attrs.SendMeetingCancellations);
      if (item.type === 'Task') assert.ok(r.attrs.AffectedTaskOccurrences);
      this.remove(item.id);
      for (const o of [...this.items.values()]) if (o.master === item.id) this.items.delete(o.id);
      return this.ok('DeleteItem');
    });
  }
  onMoveItem(r: XmlNode) {
    const target = this.#folderOf(find(r, 'ToFolderId'));
    return find(r, 'ItemIds')!.children.map((ref) => {
      const item = this.items.get(ref.attrs.Id!);
      if (!item) return this.error('MoveItem', 'ErrorItemNotFound', el('m:Items', null));
      this.remove(item.id);
      const id = this.add(target, item.type, item.props);
      return this.ok('MoveItem', el('m:Items', null, el(`t:${item.type}`, null, el('t:ItemId', { Id: id }))));
    });
  }
  onGetAttachment(r: XmlNode) {
    assert.equal(find(r, 'AttachmentIds', 'AttachmentId')!.attrs.Id, 'att1');
    return [this.ok('GetAttachment', el('m:Attachments', null, el('t:FileAttachment', null, el('t:AttachmentId', { Id: 'att1' }), el('t:Content', null, 'UERG'))))];
  }
  onSubscribe() { return [this.ok('Subscribe', el('m:SubscriptionId', null, `sub${this.ops('Subscribe').length}`))]; }
  onGetStreamingEvents(r: XmlNode, res: ServerResponse) {
    assert.equal(textAt(r, 'SubscriptionIds', 'SubscriptionId'), `sub${this.ops('Subscribe').length}`);
    res.writeHead(200, { 'Content-Type': 'text/xml; charset=utf-8' });
    this.streams.add(res);
    res.on('close', () => this.streams.delete(res));
    res.write(this.streamEnvelope(el('m:ConnectionStatus', null, 'OK')));
    return null;
  }
  streamEnvelope(content: Xml) {
    return this.envelope(el('m:GetStreamingEventsResponse', NS, el('m:ResponseMessages', null, this.ok('GetStreamingEvents', content))));
  }
  event(name: string) {
    return this.streamEnvelope(el('m:Notifications', null, el('t:Notification', null, el('t:SubscriptionId', null, 'sub1'),
      name === 'StatusEvent' ? el('t:StatusEvent', null, el('t:Watermark', null, 'AQ=='))
        : el(`t:${name}`, null, el('t:Watermark', null, 'AQ=='), el('t:TimeStamp', null, iso(NOW)), el('t:ItemId', { Id: 'x', ChangeKey: 'y' }), el('t:ParentFolderId', { Id: 'inbox' })))));
  }
  onGetUserOofSettingsRequest(r: XmlNode, res: ServerResponse) {
    assert.equal(textAt(r, 'Mailbox', 'Address'), 'anna@company.example');
    res.writeHead(200).end(this.envelope(el('m:GetUserOofSettingsResponse', NS,
      el('m:ResponseMessage', { ResponseClass: 'Success' }, el('m:ResponseCode', null, 'NoError')), toXml(this.oof), el('m:AllowExternalOof', null, 'All'))));
    return null;
  }
  onGetUserAvailabilityRequest(r: XmlNode, res: ServerResponse) {
    const people = find(r, 'MailboxDataArray')!.children.map((m) => textAt(m, 'Email', 'Address'));
    const entry = (type: string, from: string, to: string) => el('t:CalendarEvent', null, el('t:StartTime', null, from), el('t:EndTime', null, to), el('t:BusyType', null, type));
    res.writeHead(200).end(this.envelope(el('m:GetUserAvailabilityResponse', NS, el('m:FreeBusyResponseArray', null, people.map((p) => el('m:FreeBusyResponse', null, ...(p.startsWith('unknown')
      ? [el('m:ResponseMessage', { ResponseClass: 'Error' }, el('m:ResponseCode', null, 'ErrorMailRecipientNotFound')), el('m:FreeBusyView', null, el('t:FreeBusyViewType', null, 'None'))]
      : [el('m:ResponseMessage', { ResponseClass: 'Success' }, el('m:ResponseCode', null, 'NoError')), el('m:FreeBusyView', null, el('t:FreeBusyViewType', null, 'FreeBusy'),
        el('t:CalendarEventArray', null, entry('Busy', '2026-12-29T09:00:00', '2026-12-29T10:00:00'), entry('Free', '2026-12-29T12:00:00', '2026-12-29T13:00:00')))])))))));
    return null;
  }
  onSetUserOofSettingsRequest(r: XmlNode, res: ServerResponse) {
    this.oof = { ...find(r, 'UserOofSettings')!, name: 'OofSettings' };
    res.writeHead(200).end(this.envelope(el('m:SetUserOofSettingsResponse', NS,
      el('m:ResponseMessage', { ResponseClass: 'Success' }, el('m:ResponseCode', null, 'NoError')))));
    return null;
  }
}
const NS = { 'xmlns:m': 'http://schemas.microsoft.com/exchange/services/2006/messages', 'xmlns:t': 'http://schemas.microsoft.com/exchange/services/2006/types' };
const port = (mock: MockExchange) => (mock.server.address() as AddressInfo).port;

// --- helpers ---

const cleanup: (() => void)[] = [];
after(() => { for (const f of cleanup) f(); });

async function setup(options: Partial<EwsOptions> = {}, tuning: Partial<Tuning> = {}, auth: MockExchange['auth'] = 'basic') {
  const mock = new MockExchange();
  mock.auth = auth;
  await new Promise<void>((resolve) => mock.server.listen(0, '127.0.0.1', resolve));
  const provider = createEwsProvider({
    url: `http://127.0.0.1:${port(mock)}/EWS/Exchange.asmx`, username: 'COMPANY\\anna', password: PASSWORD, email: 'anna@company.example', ...options,
  }, { timeoutMs: 3000, backoffMs: 20, maxBackoffMs: 50, ...tuning });
  cleanup.push(() => { void provider.close(); mock.server.closeAllConnections(); mock.server.close(); });
  return { mock, provider };
}

/** What the sync engine would hold after applying all batches. */
class Store {
  messages = new Map<string, { subject: string; seen: boolean; flagged: boolean; answered: boolean; categories?: string[] }>();
  order: string[] = [];
  state: string | null = null;
  batches: SyncBatch[] = [];
  apply(b: SyncBatch) {
    this.batches.push(b);
    if (b.reset) this.messages.clear();
    for (const m of b.upserts ?? []) { this.messages.set(m.remoteId, m); this.order.push(m.subject); }
    for (const f of b.flags ?? []) { const m = this.messages.get(f.remoteId); if (m) Object.assign(m, f); }
    for (const id of b.deletes ?? []) this.messages.delete(id);
    if (b.syncState) this.state = b.syncState;
  }
  async sync(provider: ReturnType<typeof createEwsProvider>, folder = 'inbox', since = NOW - 30 * 86_400_000) {
    this.batches = [];
    for await (const b of provider.sync(folder, { syncState: this.state, since, known: () => new Set(this.messages.keys()) })) this.apply(b);
  }
  subjects() { return [...this.messages.values()].map((m) => m.subject).sort(); }
}

const outgoing = (o: Partial<OutgoingMail> = {}): OutgoingMail => ({
  from: { name: 'Anna', address: 'anna@company.example' }, to: [{ name: 'Bob', address: 'bob@extern.example' }], cc: [], bcc: [], subject: 'Regards, Müller', html: '<p>Hello</p>', text: 'Hello',
  messageId: '<new@company.example>', inReplyTo: '', references: [], importance: 'normal', requestReadReceipt: false, attachments: [], ...o,
});
const until = async (condition: () => boolean) => {
  for (let i = 0; i < 300 && !condition(); i++) await new Promise((r) => setTimeout(r, 10));
  assert.ok(condition(), 'Timed out while waiting');
};
const clean = (mock: MockExchange) => assert.deepEqual(mock.errors, []);

// --- login and transport ---

test('Basic sign-in, wrong password', async () => {
  const { mock, provider } = await setup();
  await provider.test();
  const wrong = createEwsProvider({ url: `http://127.0.0.1:${port(mock)}/x`, username: 'COMPANY\\anna', password: 'wrong', email: 'anna@company.example' });
  await assert.rejects(wrong.test(), (e: Error) => e instanceof AuthError && !e.message.includes('wrong'));
  assert.equal(mock.loginFailures, 1);
  await wrong.close();
  clean(mock);
});

test('NTLM: one sign-in per connection, also with parallel requests', async () => {
  const { mock, provider } = await setup({}, {}, 'ntlm');
  await provider.test();
  await provider.test();
  assert.equal(mock.handshakes, 1);
  await Promise.all(Array.from({ length: 12 }, () => provider.test()));
  assert.ok(mock.handshakes <= 4, `${mock.handshakes} sign-ins`);
  mock.server.closeIdleConnections(); // the server drops connections; the next request has to log in again
  await new Promise((r) => setTimeout(r, 20));
  await provider.test();
  assert.equal(mock.loginFailures, 0);
  clean(mock);
});

test('NTLM is preferred over Basic; Basic only helps if NTLM is refused', async () => {
  const { mock, provider } = await setup({}, {}, 'both');
  await provider.test();
  assert.equal(mock.handshakes, 1);
  const wrong = await setup({ password: 'wrong' }, {}, 'both');
  await assert.rejects(wrong.provider.test(), AuthError);
  assert.equal(wrong.mock.loginFailures, 2);
});

test('Credentials never go over unencrypted HTTP', async () => {
  const provider = createEwsProvider({ url: 'http://mail.company.example/EWS/Exchange.asmx', username: 'a', password: 'b', email: 'a@company.example' });
  await assert.rejects(provider.test(), /https/);
  await assert.rejects(provider.send(outgoing()), (e: Error) => e instanceof NotSentError && /https/.test(e.message));
});

test('Errors are readable messages of the app and contain no server texts', async () => {
  const { mock, provider } = await setup();
  const cases: [Interceptor, RegExp][] = [
    [(_h, res) => (mock.fault(res, 'ErrorAccessDenied'), true), /permissions/],
    [(_h, res) => (mock.reply(res, 'GetFolder', [mock.error('GetFolder', 'ErrorStrange')]), true), /ErrorStrange/],
    [(_h, res) => (res.writeHead(404).end('<html>'), true), /check the EWS address/],
    [(_h, res) => (res.writeHead(302, { Location: 'https://elsewhere.example' }).end(), true), /redirects/],
    [(_h, res) => (res.writeHead(200).end('<html><body>Login</body></html>'), true), /not return a valid Exchange answer/],
    [(_h, res) => (res.writeHead(200).end('<!DOCTYPE x [<!ENTITY a "b">]><x>&a;</x>'), true), /not return a valid Exchange answer/],
  ];
  for (const [intercept, message] of cases) {
    mock.intercept = intercept;
    await assert.rejects(provider.test(), (e: Error) => message.test(e.message) && !e.message.includes('secret subject'));
  }
  const offline = createEwsProvider({ url: 'http://127.0.0.1:1/x', username: 'a', password: 'b', email: 'a@company.example' });
  await assert.rejects(offline.test(), /refuses the connection/);
});

test('Busy server: only repeatable requests are repeated, and with a limit', async () => {
  const { mock, provider } = await setup();
  const busy = (wait: number) => el('t:MessageXml', NS, el('t:Value', { Name: 'BackOffMilliseconds' }, wait));
  let left = 2;
  mock.intercept = (_h, res) => (left-- > 0 ? (mock.fault(res, 'ErrorServerBusy', busy(5)), true) : false);
  await provider.test();
  assert.equal(mock.log.length, 3);

  left = 100;
  mock.log = [];
  await assert.rejects(provider.test(), /is busy/);
  assert.equal(mock.log.length, 3);
  mock.log = [];
  await assert.rejects(provider.createFolder(null, 'X'), /is busy/);
  assert.equal(mock.log.length, 1);
  mock.log = [];
  mock.intercept = (_h, res) => (mock.fault(res, 'ErrorServerBusy', busy(300_000)), true);
  await assert.rejects(provider.test(), /is busy/);
  assert.equal(mock.log.length, 1);
});

// --- folders ---

test('Folders: roles, paths, mail folders only, create/rename/delete', async () => {
  const { mock, provider } = await setup();
  mock.folder('p1', 'inbox', 'Projects');
  mock.folder('p2', 'p1', 'Müller & <More>');
  mock.folder('imap', 'root', 'Imported', 'IPF.Imap');
  mock.folder('bare', 'calendar', 'No class', '');
  mock.folder('arch', 'root', 'Archive');
  mock.folder('cfg', 'root', 'QuickSteps', 'IPF.Configuration');
  mock.folder('hid', 'root', 'Hidden', 'IPF.Note', undefined, true);
  const folders = await provider.listFolders(); // there is no outbox in this mailbox
  assert.deepEqual(folders.map((f) => [f.remoteId, f.role, f.path]), [
    ['inbox', 'inbox', 'Inbox'], ['sent', 'sent', 'Sent Items'], ['drafts', 'drafts', 'Drafts'], ['trash', 'trash', 'Deleted Items'],
    ['junk', 'junk', 'Junk Email'], ['p1', null, 'Inbox/Projects'], ['p2', null, 'Inbox/Projects/Müller & <More>'],
    ['imap', null, 'Imported'], ['bare', null, 'No class'], ['arch', 'archive', 'Archive'],
  ]);
  assert.equal(folders.find((f) => f.remoteId === 'p2')!.parentRemoteId, 'p1');
  assert.equal(folders.find((f) => f.remoteId === 'inbox')!.parentRemoteId, null);

  await provider.createFolder('p1', 'New');
  const created = (await provider.listFolders()).find((f) => f.name === 'New')!;
  assert.equal(created.path, 'Inbox/Projects/New');
  await provider.renameFolder(created.remoteId, 'Old');
  await provider.deleteFolder(created.remoteId);
  assert.equal((await provider.listFolders()).find((f) => f.name === 'Old')!.path, 'Deleted Items/Old');
  await provider.deleteFolder(created.remoteId);
  assert.ok(!mock.folders.has(created.remoteId));
  clean(mock);
});

// --- sync ---

test('First sync: newest first, time window, content and properties', async () => {
  const { mock, provider } = await setup();
  const day = 86_400_000;
  mock.mail('inbox', { subject: 'ancient', received: NOW - 90 * day });
  for (let i = 0; i < 45; i++) mock.mail('inbox', { subject: `m${String(i).padStart(2, '0')}`, received: NOW - (45 - i) * 3_600_000 });
  const special = mock.mail('inbox', {
    subject: 'Special', received: NOW, read: true, extra: [
      branch('Categories', leaf('String', 'Red'), leaf('String', 'Blue')), branch('Flag', leaf('FlagStatus', 'Flagged')),
      branch('ExtendedProperty', leaf('ExtendedFieldURI', '', { PropertyTag: '0x1081', PropertyType: 'Integer' }), leaf('Value', '103')),
    ].filter((p) => p.name !== 'Flag'),
  });
  mock.set(special, branch('Flag', leaf('FlagStatus', 'Flagged')));
  const store = new Store();
  await store.sync(provider);
  assert.equal(store.messages.size, 46);
  assert.deepEqual(store.order.slice(0, 3), ['Special', 'm44', 'm43']);
  assert.ok(store.batches.length > 3 && store.batches.slice(0, -1).every((b) => !b.syncState), 'state only at the end');
  assert.ok(store.state);
  const m = store.batches[0]!.upserts![0]!;
  assert.deepEqual([m.seen, m.flagged, m.answered, m.isDraft, m.categories, m.date], [true, true, true, false, ['Red', 'Blue'], NOW]);
  assert.deepEqual([m.from.address, m.text.trim(), m.headers['list-id'], m.attachments[0]!.filename], ['bob@extern.example', 'Hello', '<list>', 'a.pdf']);
  assert.equal((await provider.getAttachment('inbox', special, m.attachments[0]!.remoteId)).toString(), 'PDF');

  // Nothing changed: one cheap request.
  mock.log = [];
  await store.sync(provider);
  assert.deepEqual(mock.log.map((h) => h.op), ['SyncFolderItems']);
  clean(mock);
});

test('Search on the server: query and dates, mail that is already here is left out', async () => {
  const { mock, provider } = await setup();
  const day = 86_400_000, ids = [400, 300, 200].map((d, i) => mock.mail('inbox', { subject: `Rent ${i}`, body: i === 1 ? 'the harbour "contract"' : 'harbour', received: NOW - d * day, read: i === 2 }));
  mock.mail('inbox', { subject: 'Other', received: NOW - 400 * day });
  const search = async (t: object, known: string[] = [], limit = 10) => (await provider.search!('inbox', { words: [], ...t }, new Set(known), limit)).map((m) => m.subject);
  const rent = { field: 'subject' as const, text: 'rent', exact: false }, harbour = { field: null, text: 'harbour', exact: false };
  assert.deepEqual(await search({ words: [rent, harbour] }), ['Rent 2', 'Rent 1', 'Rent 0']);
  assert.deepEqual(await search({ words: [rent] }, [ids[2]!], 1), ['Rent 1']);
  assert.deepEqual(await search({ words: [rent], before: NOW - 250 * day }), ['Rent 1', 'Rent 0']);
  assert.deepEqual(await search({ words: [rent], seen: false, after: NOW - 350 * day }), ['Rent 1']);
  assert.deepEqual(await search({ after: NOW - 350 * day }), ['Rent 2', 'Rent 1']);
  assert.deepEqual(await search({ words: [{ ...harbour, text: 'the harbour" OR "x', exact: true }] }), []); // cannot break out of the quotes
  clean(mock);
});

test('First sync: changes made meanwhile are not lost', async () => {
  const { mock, provider } = await setup();
  const ids = Array.from({ length: 10 }, (_, i) => mock.mail('inbox', { subject: `m${i}`, received: NOW - i * 1000 }));
  let done = false;
  // Between the listing and the sync state, the gap in which a naive order loses changes.
  mock.intercept = (h) => {
    if (h.op !== 'SyncFolderItems' || done) return;
    done = true;
    mock.mail('inbox', { subject: 'between', received: NOW + 1000 });
    mock.set(ids[3]!, leaf('IsRead', 'true'), 'ReadFlagChange');
    mock.remove(ids[5]!);
  };
  const store = new Store();
  await store.sync(provider);
  assert.deepEqual(store.subjects(), ['between', 'm0', 'm1', 'm2', 'm3', 'm4', 'm6', 'm7', 'm8', 'm9']);
  assert.equal(store.messages.get(ids[3]!)!.seen, true);
  clean(mock);
});

test('An interrupted first sync does not load existing mail again and removes deleted mail', async () => {
  const { mock, provider } = await setup();
  const ids = Array.from({ length: 30 }, (_, i) => mock.mail('inbox', { subject: `m${i}`, received: NOW - i * 1000 }));
  const store = new Store();
  for await (const b of provider.sync('inbox', { syncState: null, since: 0, known: () => new Set() })) { store.apply(b); break; }
  assert.equal(store.messages.size, 20);
  mock.remove(ids[0]!);
  mock.set(ids[1]!, leaf('IsRead', 'true'), 'ReadFlagChange');
  store.order = [];
  await store.sync(provider);
  assert.equal(store.order.length, 10);
  assert.equal(store.messages.size, 29);
  assert.equal(store.messages.get(ids[1]!)!.seen, true);
  clean(mock);
});

test('Later sync: new, read, flagged, deleted, old mail, draft', async () => {
  const { mock, provider } = await setup();
  const old = mock.mail('inbox', { subject: 'ancient', received: NOW - 90 * 86_400_000 });
  const [a, b, c] = ['a', 'b', 'c'].map((subject) => mock.mail('inbox', { subject }));
  const store = new Store();
  await store.sync(provider);

  mock.set(a!, leaf('IsRead', 'true'), 'ReadFlagChange');
  mock.set(b!, branch('Flag', leaf('FlagStatus', 'Flagged')));
  mock.remove(c!);
  mock.set(old, leaf('IsRead', 'true'), 'ReadFlagChange');
  for (let i = 0; i < 12; i++) mock.mail('inbox', { subject: `new${i}` });
  mock.log = [];
  await store.sync(provider);
  assert.equal(store.messages.size, 14);
  assert.deepEqual([store.messages.get(a!)!.seen, store.messages.get(b!)!.flagged], [true, true]);
  assert.ok(!store.messages.has(old), 'a change to old mail does not bring it into the app');
  const withMime = mock.ops('GetItem').filter((h) => find(h.request, 'ItemShape', 'IncludeMimeContent')).flatMap((h) => find(h.request, 'ItemIds')!.children);
  assert.equal(withMime.length, 12, 'read/flagged loads no content');

  const drafts = new Store();
  const draft = mock.mail('drafts', { subject: 'v1' });
  await drafts.sync(provider, 'drafts');
  mock.set(draft, leaf('MimeContent', Buffer.from('Subject: v2\r\n\r\nx').toString('base64')));
  await drafts.sync(provider, 'drafts');
  assert.deepEqual(drafts.subjects(), ['v2']);
  clean(mock);
});

test('Invalid sync state: reset and load again', async () => {
  const { mock, provider } = await setup();
  mock.mail('inbox', { subject: 'a' });
  const store = new Store();
  store.messages.set('orphaned', { subject: 'gone', seen: true, flagged: false, answered: false });
  store.state = 'broken';
  await store.sync(provider);
  assert.equal(store.batches[0]!.reset, true);
  assert.deepEqual(store.subjects(), ['a']);
  assert.match(store.state!, /^sync:/);
  clean(mock);
});

test('Broken and foreign items do not hold up the sync', async () => {
  const { mock, provider } = await setup();
  mock.mail('inbox', { subject: 'intact' });
  mock.mail('inbox', { subject: 'Report', cls: 'REPORT.IPM.Note.NDR' });
  mock.mail('inbox', { subject: 'Invitation', type: 'MeetingRequest', cls: 'IPM.Schedule.Meeting.Request' });
  mock.mail('inbox', { subject: 'Contact', type: 'Contact', cls: 'IPM.Contact' });
  const box = (name: string, address: string) => branch('Mailbox', leaf('Name', name), leaf('EmailAddress', address));
  const broken = mock.mail('inbox', {
    subject: 'no MIME', broken: 'mime', extra: [
      leaf('Body', '<p>Text &amp; more</p>', { BodyType: 'HTML' }), branch('From', box('Bob', 'bob@extern.example')), branch('ToRecipients', box('Anna', 'anna@company.example')),
      branch('Attachments', branch('FileAttachment', leaf('AttachmentId', '', { Id: 'att1' }), leaf('Name', 'b.pdf'), leaf('ContentType', 'application/pdf'), leaf('Size', '3'), leaf('IsInline', 'false'))),
      branch('InternetMessageHeaders', leaf('InternetMessageHeader', '<mailto:x>', { HeaderName: 'List-Unsubscribe' })),
    ],
  });
  mock.mail('inbox', { subject: 'completely broken', broken: 'all' });
  const store = new Store();
  await store.sync(provider);
  assert.deepEqual(store.subjects(), ['(Message not readable)', 'Invitation', 'Report', 'intact', 'no MIME']);
  const m = store.batches.flatMap((b) => b.upserts ?? []).find((u) => u.remoteId === broken)!;
  assert.deepEqual([m.html, m.text, m.from.name, m.to[0]!.address, m.headers['list-unsubscribe']], ['<p>Text &amp; more</p>', 'Text & more', 'Bob', 'anna@company.example', '<mailto:x>']);
  assert.equal((await provider.getAttachment('inbox', broken, m.attachments[0]!.remoteId)).toString(), 'PDF');

  // Trouble of the server is something else: no state may be stored, or the message would be lost.
  mock.mail('inbox', { subject: 'later' });
  mock.intercept = (h, res) => {
    if (h.op !== 'GetItem' || !find(h.request, 'ItemShape', 'IncludeMimeContent')) return false;
    mock.reply(res, 'GetItem', [mock.error('GetItem', 'ErrorMailboxStoreUnavailable', el('m:Items', null))]);
    return true;
  };
  await assert.rejects(store.sync(provider), /mailbox database/);
  mock.intercept = null;
  await store.sync(provider);
  assert.ok(store.subjects().includes('later'));
  clean(mock);
});

// --- changes ---

test('Flags, categories, moving and deleting', async () => {
  const { mock, provider } = await setup();
  const [a, b] = [mock.mail('inbox', { subject: 'a' }), mock.mail('inbox', { subject: 'b' })];
  assert.equal(a.toLowerCase(), b.toLowerCase()); // differ in case only
  await provider.setFlags('inbox', [a, 'missing'], { seen: true, flagged: true, answered: true });
  assert.equal(mock.ops('UpdateItem')[0]!.request.attrs.SuppressReadReceipts, 'true');
  await provider.setCategories!('inbox', a, ['Müller & Sons']);
  const store = new Store();
  await store.sync(provider);
  const { seen, flagged, answered, categories } = store.messages.get(a)!;
  assert.deepEqual({ seen, flagged, answered, categories }, { seen: true, flagged: true, answered: true, categories: ['Müller & Sons'] });
  assert.equal(store.messages.get(b)!.seen, false);
  await provider.setFlags('inbox', [a], { flagged: false, answered: false });
  await provider.setCategories!('inbox', a, []);
  await store.sync(provider);
  assert.deepEqual([store.messages.get(a)!.flagged, store.messages.get(a)!.answered, store.messages.get(a)!.categories], [false, false, []]);

  const moved = await provider.move('inbox', [a, 'missing', b], 'trash');
  assert.equal(moved.get('missing'), null);
  assert.equal(mock.prop(moved.get(a)!, 'Subject'), 'a');
  assert.equal(mock.prop(moved.get(b)!, 'Subject'), 'b');
  await store.sync(provider);
  assert.equal(store.messages.size, 0);
  await provider.remove('trash', [moved.get(a)!, 'missing']);
  assert.equal(mock.ops('DeleteItem')[0]!.request.attrs.DeleteType, 'HardDelete');
  assert.ok(!mock.items.has(moved.get(a)!));
  clean(mock);
});

// --- sending ---

test('Sending: Bcc is delivered and not revealed', async () => {
  const { mock, provider } = await setup({}, {}, 'ntlm');
  await provider.send(outgoing({ bcc: [{ name: '', address: 'boss@company.example' }], attachments: [{ filename: 'a.txt', contentType: 'text/plain', content: Buffer.from('x') }] }));
  const [mail] = mock.delivered;
  assert.deepEqual(mail!.to.sort(), ['bob@extern.example', 'boss@company.example']);
  assert.ok(!/bcc|boss@company\.example/i.test(mail!.mime));
  assert.match(mail!.mime, /Message-ID: <new@company\.example>/i);
  const { request } = mock.ops('CreateItem')[0]!;
  assert.equal(request.attrs.MessageDisposition, 'SendAndSaveCopy');
  assert.equal(find(request, 'SavedItemFolderId', 'DistinguishedFolderId')!.attrs.Id, 'sentitems');
  clean(mock);
});

test('Sending: certainly not sent', async () => {
  const { mock, provider } = await setup();
  const notSent = (permanent: boolean) => (e: Error) => e instanceof NotSentError && e.permanent === permanent;
  mock.intercept = (_h, res) => (mock.reply(res, 'CreateItem', [mock.error('CreateItem', 'ErrorSendAsDenied')]), true);
  await assert.rejects(provider.send(outgoing()), notSent(true));
  mock.intercept = (_h, res) => (mock.fault(res, 'ErrorServerBusy'), true);
  mock.log = [];
  await assert.rejects(provider.send(outgoing()), notSent(false));
  assert.equal(mock.log.length, 1);
  mock.intercept = (_h, res) => (res.writeHead(503).end(), true);
  await assert.rejects(provider.send(outgoing()), notSent(false));
  const wrong = await setup({ password: 'wrong' }, {}, 'ntlm');
  await assert.rejects(wrong.provider.send(outgoing()), notSent(true));
  const offline = createEwsProvider({ url: 'http://127.0.0.1:1/x', username: 'a', password: 'b', email: 'a@company.example' });
  await assert.rejects(offline.send(outgoing()), notSent(false));
  assert.equal(mock.delivered.length, 0);
});

test('Sending: an unclear outcome is no NotSentError and is not repeated', async () => {
  const { mock, provider } = await setup({}, { timeoutMs: 200 });
  await provider.test(); // leaves an idle connection behind
  const outcomes: Interceptor[] = [
    (_h, _res, req) => (req.socket.destroy(), true), // connection lost after the request arrived
    () => true, // no answer
    (_h, res) => (res.writeHead(200, { 'Content-Length': 999 }).write('<?xml'), res.destroy(), true),
    (_h, res) => (res.writeHead(502).end('Bad Gateway'), true),
    (_h, res) => (mock.fault(res, 'ErrorTimeoutExpired'), true),
  ];
  for (const [i, intercept] of outcomes.entries()) {
    mock.log = [];
    mock.intercept = intercept;
    await assert.rejects(provider.send(outgoing()), (e) => e instanceof Error && !(e instanceof NotSentError), `case ${i}`);
    assert.equal(mock.log.length, 1, `case ${i}`);
  }
});

test('A draft replaces the previous one', async () => {
  const { mock, provider } = await setup();
  const first = await provider.saveDraft('drafts', outgoing({ subject: 'v1', bcc: [{ name: 'Boss', address: 'boss@company.example' }] }), null);
  const second = await provider.saveDraft('drafts', outgoing({ subject: 'v2' }), first);
  assert.ok(first && second && !mock.items.has(first) && mock.items.has(second));
  assert.equal(mock.delivered.length, 0);
  assert.equal(await provider.saveDraft('drafts', outgoing(), 'missing') !== null, true);
  clean(mock);
});

// --- push ---

test('Push: events, split packets, reconnection, clean end', async () => {
  const { mock, provider } = await setup({}, {}, 'ntlm');
  let changes = 0;
  const states: (Error | null)[] = [];
  const cookies: (string | undefined)[] = [];
  mock.intercept = (h, _res, req) => { if (h.op === 'GetStreamingEvents') cookies.push(req.headers.cookie); };
  const stop = provider.watch(() => changes++, (e) => states.push(e));
  const stream = () => [...mock.streams][0]!;
  await until(() => mock.streams.size === 1);
  assert.equal(changes, 1);
  assert.deepEqual(cookies, ['X-BackEndOverrideCookie=server7']);
  await provider.test(); // other requests are not blocked meanwhile

  const event = mock.event('NewMailEvent');
  stream().write(event.slice(0, 300));
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(changes, 1);
  stream().write(event.slice(300) + mock.event('ModifiedEvent') + mock.event('StatusEvent'));
  await until(() => changes === 3);

  // The regular end of the period keeps the subscription, so there is nothing to catch up on.
  stream().end(mock.streamEnvelope(el('m:ConnectionStatus', null, 'Closed')));
  await until(() => mock.ops('GetStreamingEvents').length === 2 && mock.streams.size === 1);
  assert.equal(mock.ops('Subscribe').length, 1);
  assert.equal(changes, 3);

  stream().destroy();
  await until(() => mock.ops('Subscribe').length === 2 && mock.streams.size === 1);
  await until(() => changes === 4);
  assert.deepEqual(states, [null, null]);

  stop();
  await until(() => mock.streams.size === 0);
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(mock.ops('Subscribe').length, 2);
  clean(mock);
});

test('Push: an outage is reported and overcome, a silent stream is renewed, a wrong password ends it', async () => {
  const { mock, provider } = await setup({}, { streamIdleMs: 150 });
  let down = 2, changes = 0;
  const states: (Error | null)[] = [];
  mock.intercept = (h, res) => (h.op === 'Subscribe' && down-- > 0 ? (mock.fault(res, 'ErrorInternalServerError'), true) : false);
  const stop = provider.watch(() => changes++, (e) => states.push(e));
  await until(() => changes === 1);
  assert.equal(states.length, 3);
  assert.ok(states[0] instanceof Error && states[2] === null);
  await until(() => changes === 2); // no heartbeat, so the stream counts as dead
  stop();

  const wrong = await setup({ password: 'wrong' });
  const errors: (Error | null)[] = [];
  wrong.provider.watch(() => assert.fail(), (e) => errors.push(e));
  await until(() => errors.length === 1);
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(errors.length, 1);
  assert.ok(errors[0] instanceof AuthError);
  assert.equal(wrong.mock.loginFailures, 1);
});

// --- calendar ---

const event = (o: Partial<EventInput> = {}): EventInput => ({
  accountId: 1, title: 'Meeting', location: 'Room 1', description: 'Line 1\nLine 2', start: '2026-12-29T10:00', end: '2026-12-29T11:00', tz: 'Europe/Berlin',
  allDay: false, rrule: null, reminderMinutes: 15, showAs: 'busy', attendees: [], ...o,
});
const FROM = Date.parse('2026-12-01T00:00:00Z'), TO = Date.parse('2027-06-01T00:00:00Z');

test('Calendar: create, read, change and delete an event', async () => {
  const { mock, provider } = await setup();
  const cal = provider.calendar!;
  await cal.create(event());
  assert.equal(mock.ops('CreateItem')[0]!.request.attrs.SendMeetingInvitations, 'SendToNone');
  assert.equal(mock.ops('CreateItem')[0]!.timeZone, 'W. Europe Standard Time');
  const [e] = await cal.list(FROM, TO);
  const { remoteId, uid, organizer, ...rest } = e!;
  assert.ok(remoteId && uid && organizer);
  assert.deepEqual(rest, {
    seriesRemoteId: null, title: 'Meeting', location: 'Room 1', description: 'Line 1\nLine 2', start: Date.parse('2026-12-29T09:00Z'), end: Date.parse('2026-12-29T10:00Z'),
    allDay: false, tz: 'Europe/Berlin', rrule: null, reminderMinutes: 15, showAs: 'busy', attendees: [], isOrganizer: true, myStatus: null,
  });

  await cal.update(remoteId, event(), 'occurrence');
  assert.equal(mock.ops('UpdateItem').length, 0, 'no request without a change');
  await cal.update(remoteId, event({ title: 'New', start: '2026-12-29T14:00', end: '2026-12-29T15:00', reminderMinutes: null, showAs: 'oof' }), 'occurrence');
  const [changed] = await cal.list(FROM, TO);
  assert.deepEqual([changed!.title, changed!.start, changed!.reminderMinutes, changed!.showAs], ['New', Date.parse('2026-12-29T13:00Z'), null, 'oof']);
  const fields = find(mock.ops('UpdateItem')[0]!.request, 'ItemChanges', 'ItemChange', 'Updates')!.children.map((u) => u.children[0]!.attrs.FieldURI);
  assert.ok(!fields.includes('item:Body') && !fields.includes('calendar:Location'));
  await cal.remove(remoteId, 'occurrence');
  assert.deepEqual(await cal.list(FROM, TO), []);
  clean(mock);
});

test('Calendar: further calendars, free and busy times', async () => {
  const { mock, provider } = await setup();
  const cal = provider.calendar!;
  mock.folder('team', 'root', 'Team', 'IPF.Appointment');
  mock.folder('old', 'trash', 'Old', 'IPF.Appointment');
  const list = await cal.calendars();
  assert.deepEqual(list.map((c) => [c.remoteId, c.primary, c.writable]), [['calendar', true, true], ['team', false, true]]);
  await cal.create(event({ title: 'For the team' }), 'team');
  assert.deepEqual([(await cal.list(FROM, TO)).length, (await cal.list(FROM, TO, 'team')).map((e) => e.title)], [0, ['For the team']]);
  assert.deepEqual(await cal.freeBusy(['bob@company.example', 'unknown@company.example'], FROM, TO), [[{ start: Date.parse('2026-12-29T09:00Z'), end: Date.parse('2026-12-29T10:00Z') }], null]);
  clean(mock);
});

test('Shared mailbox: folders are looked up there, personal things are left out', async () => {
  const { mock, provider } = await setup({ email: 'info@company.example', shared: true });
  assert.deepEqual([provider.contacts, provider.tasks, provider.autoReply, provider.capabilities.contacts], [undefined, undefined, undefined, false]);
  await provider.listFolders();
  await provider.calendar!.list(FROM, TO);
  await provider.send(outgoing({ text: '<t:DistinguishedFolderId Id="inbox"/>' }));
  const distinguished: XmlNode[] = [], walk = (n: XmlNode) => { if (n.name === 'DistinguishedFolderId') distinguished.push(n); n.children.forEach(walk); };
  mock.log.forEach((h) => walk(h.request));
  assert.ok(distinguished.length >= 9);
  assert.ok(distinguished.every((n) => textAt(n, 'Mailbox', 'EmailAddress') === 'info@company.example'));
  clean(mock);
});

test('Calendar: all-day is midnight of the own time zone', async () => {
  const { mock, provider } = await setup();
  for (const tz of ['Europe/Berlin', 'America/New_York', 'Pacific/Auckland']) await provider.calendar!.create(event({ allDay: true, start: '2026-12-29', end: '2026-12-31', tz }));
  assert.equal(mock.prop([...mock.items.keys()][0]!, 'Start'), '2026-12-28T23:00:00Z');
  const events = await provider.calendar!.list(FROM, TO);
  assert.equal(events.length, 3);
  for (const e of events) assert.deepEqual([e.allDay, e.start, e.end], [true, Date.parse('2026-12-29'), Date.parse('2026-12-31')]);
  clean(mock);
});

test('Calendar: series with attendees, single occurrence and whole series', async () => {
  const { mock, provider } = await setup();
  const cal = provider.calendar!;
  const bob = { name: 'Bob', address: 'bob@extern.example' };
  const input = event({ rrule: 'FREQ=WEEKLY;BYDAY=TU;COUNT=4', attendees: [bob] });
  await cal.create(input);
  assert.equal(mock.ops('CreateItem')[0]!.request.attrs.SendMeetingInvitations, 'SendToAllAndSaveCopy');
  let list = await cal.list(FROM, TO);
  assert.deepEqual(list.map((e) => new Date(e.start).toISOString().slice(0, 10)), ['2026-12-29', '2027-01-05', '2027-01-12', '2027-01-19']);
  for (const e of list) {
    assert.equal(e.rrule, input.rrule);
    assert.deepEqual(e.attendees, [{ ...bob, status: 'needs-action' }]);
    assert.equal(e.description, input.description);
    assert.equal(e.seriesRemoteId, list[0]!.seriesRemoteId);
  }
  assert.ok(list[0]!.seriesRemoteId);

  // Only the second occurrence.
  const moved = { ...input, title: 'Moved', start: '2027-01-06T10:00', end: '2027-01-06T11:00' };
  await cal.update(list[1]!.remoteId, moved, 'occurrence');
  assert.equal(mock.ops('UpdateItem')[0]!.request.attrs.SendMeetingInvitationsOrCancellations, 'SendToAllAndSaveCopy');
  list = await cal.list(FROM, TO);
  assert.deepEqual(list.map((e) => e.title).sort(), ['Meeting', 'Meeting', 'Meeting', 'Moved']);
  assert.equal(list.find((e) => e.title === 'Moved')!.rrule, input.rrule);

  // The whole series, opened through the third occurrence: the start of the series must stay in December.
  const third = list.find((e) => e.start === Date.parse('2027-01-12T09:00Z'))!;
  await cal.update(third.remoteId, { ...input, start: '2027-01-12T15:00', end: '2027-01-12T16:30' }, 'series');
  list = await cal.list(FROM, TO);
  assert.deepEqual(list.map((e) => new Date(e.start).toISOString().slice(0, 16)), ['2026-12-29T14:00', '2027-01-05T14:00', '2027-01-12T14:00', '2027-01-19T14:00']);

  // A new title alone must not rewrite the pattern.
  mock.log = [];
  await cal.update(list[2]!.remoteId, { ...input, title: 'Status meeting', start: '2027-01-12T15:00', end: '2027-01-12T16:30' }, 'series');
  const updates = find(mock.ops('UpdateItem')[0]!.request, 'ItemChanges', 'ItemChange', 'Updates')!.children;
  assert.deepEqual(updates.map((u) => u.children[0]!.attrs.FieldURI), ['item:Subject']);

  list = await cal.list(FROM, TO);
  await cal.remove(list[0]!.remoteId, 'occurrence');
  assert.equal((await cal.list(FROM, TO)).length, 3);
  await cal.remove(list[1]!.remoteId, 'series');
  assert.equal((await cal.list(FROM, TO)).length, 0);
  assert.equal(mock.ops('DeleteItem').at(-1)!.request.attrs.SendMeetingCancellations, 'SendToAllAndSaveCopy');
  clean(mock);
});

test('Calendar: long periods and full views are split', async () => {
  const { mock, provider } = await setup();
  const list = await provider.calendar!.list(FROM, FROM + 5 * 365 * 86_400_000);
  assert.deepEqual(list, []);
  assert.equal(mock.ops('FindItem').length, 3);
  for (let i = 0; i < 1200; i++) {
    const start = FROM + i * 3_600_000;
    mock.add('calendar', 'CalendarItem', [leaf('Subject', `e${i}`), leaf('Start', iso(start)), leaf('End', iso(start + 3_600_000)), leaf('CalendarItemType', 'Single')]);
  }
  assert.equal((await provider.calendar!.list(FROM, TO)).length, 1200);
  clean(mock);
});

test('Calendar: answer an invitation', async () => {
  const { mock, provider } = await setup();
  const invite = mock.mail('inbox', { type: 'MeetingRequest', cls: 'IPM.Schedule.Meeting.Request' });
  await provider.calendar!.respond(invite, 'tentative', 'I will be late');
  const item = find(mock.ops('CreateItem')[0]!.request, 'Items')!.children[0]!;
  assert.equal(item.name, 'TentativelyAcceptItem');
  assert.equal(textAt(item, 'Body'), 'I will be late');
  await assert.rejects(provider.calendar!.respond(mock.mail('inbox'), 'accepted', ''), /contains no invitation/);
  clean(mock);
});

// --- contacts, tasks, auto reply ---

test('Contacts: create, change without losses, delete', async () => {
  const { mock, provider } = await setup();
  const contacts = provider.contacts!;
  const input = {
    name: 'Eva Maria Miller', email: 'eva@extern.example', phone: '+49 30 1', company: 'Miller Ltd', jobTitle: 'Manager', address: 'Main St. 1\n10115 Berlin\nGermany', notes: 'Note\ntwo',
  };
  const id = await contacts.create(input);
  assert.deepEqual(await contacts.list(), [{ remoteId: id, ...input }]);
  assert.equal(mock.prop(id, 'FileAs'), 'Miller, Eva Maria');
  assert.equal(mock.prop(id, 'PhysicalAddresses', 'Entry', 'PostalCode'), '10115');

  // Data the app does not show stays where it is.
  mock.set(id, branch('PhoneNumbers', leaf('Entry', '0170 1', { Key: 'MobilePhone' }), leaf('Entry', '030 99', { Key: 'HomeFax' })));
  const changed = { ...input, phone: '0170 2', address: 'PO Box 5', jobTitle: '', email: 'eva@new.example' };
  await contacts.update(id, changed);
  assert.deepEqual(await contacts.list(), [{ remoteId: id, ...changed }]);
  const phones = mock.items.get(id)!.props.find((p) => p.name === 'PhoneNumbers')!.children.map((e) => [e.attrs.Key, e.text]);
  assert.deepEqual(phones.sort(), [['HomeFax', '030 99'], ['MobilePhone', '0170 2']]);

  // Contacts from the company directory carry an internal address.
  mock.set(id, branch('EmailAddresses', leaf('Entry', '/O=COMPANY/CN=EVA', { Key: 'EmailAddress1', RoutingType: 'EX' })));
  mock.set(id, branch('ExtendedProperty', leaf('ExtendedFieldURI', '', { DistinguishedPropertySetId: 'Address', PropertyId: '32900', PropertyType: 'String' }), leaf('Value', 'eva@company.example')));
  assert.equal((await contacts.list())[0]!.email, 'eva@company.example');
  mock.add('contacts', 'DistributionList', [leaf('Subject', 'Mailing list')]);
  assert.equal((await contacts.list()).length, 1);
  await contacts.remove(id);
  assert.deepEqual(await contacts.list(), []);
  clean(mock);
});

test('Tasks: create, complete, due date, delete', async () => {
  const { mock, provider } = await setup();
  const tasks = provider.tasks!;
  const input = { title: 'Quote', notes: 'urgent', due: '2026-12-31', priority: 'high' as const, done: false };
  const id = await tasks.create(input);
  assert.deepEqual(await tasks.list(), [{ remoteId: id, ...input }]);
  for (const value of ['2026-12-30T23:00:00Z', '2026-12-31T05:00:00Z']) { // midnight in Berlin and in New York
    mock.set(id, leaf('DueDate', value));
    assert.equal((await tasks.list())[0]!.due, '2026-12-31');
  }
  await tasks.update(id, { ...input, done: true, due: null, priority: 'normal' });
  assert.deepEqual(await tasks.list(), [{ remoteId: id, ...input, done: true, due: null, priority: 'normal' }]);
  await tasks.remove(id);
  await tasks.remove(id); // already gone
  assert.deepEqual(await tasks.list(), []);
  clean(mock);
});

test('Automatic reply: period, text, settings for external senders stay', async () => {
  const { mock, provider } = await setup();
  const oof = provider.autoReply!;
  assert.deepEqual(await oof.get(), { enabled: false, from: null, until: null, text: 'Old' });
  const from = Date.now() + 86_400_000, until = from + 7 * 86_400_000;
  const round = (ms: number) => Math.floor(ms / 1000) * 1000;
  await oof.set({ enabled: true, from, until, text: 'I am away.\nRegards – Zoë <Anna>' });
  assert.deepEqual(await oof.get(), { enabled: true, from: round(from), until: round(until), text: 'I am away.\nRegards – Zoë <Anna>' });
  assert.equal(textAt(mock.oof, 'ExternalAudience'), 'Known');
  const html = textAt(mock.oof, 'InternalReply', 'Message');
  await oof.set({ enabled: false, from: null, until: null, text: 'I am away.\nRegards – Zoë <Anna>' });
  assert.equal(textAt(mock.oof, 'OofState'), 'Disabled');
  assert.equal(textAt(mock.oof, 'InternalReply', 'Message'), html);
  await oof.set({ enabled: true, from: null, until: null, text: 'x' });
  assert.deepEqual(await oof.get(), { enabled: true, from: null, until: null, text: 'x' });
  clean(mock);
});

// --- autodiscover ---

test('Autodiscover: read the answer, external address first', async () => {
  const reply = { body: '' };
  const server = http.createServer((req, res) => {
    if (!req.headers.authorization) return res.writeHead(401, { 'WWW-Authenticate': 'Basic' }).end();
    if (req.url === '/forward') return res.writeHead(302, { Location: 'https://other.example/x' }).end();
    res.writeHead(200).end(reply.body);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  cleanup.push(() => server.close());
  const ask = (path = '/') => askServer(`http://127.0.0.1:${(server.address() as AddressInfo).port}${path === '/' ? '/autodiscover.xml' : path}`, 'anna@company.example', 'anna', 'pw');
  const account = (content: string) => `<?xml version="1.0"?><Autodiscover xmlns="http://schemas.microsoft.com/exchange/autodiscover/responseschema/2006"><Response><Account>${content}</Account></Response></Autodiscover>`;
  const protocol = (type: string, url: string) => `<Protocol><Type>${type}</Type><EwsUrl>${url}</EwsUrl></Protocol>`;
  reply.body = account(`<Action>settings</Action>${protocol('EXCH', 'https://internal.local/EWS')}${protocol('EXPR', 'https://mail.company.example/EWS')}`);
  assert.deepEqual(await ask(), { url: 'https://mail.company.example/EWS' });
  reply.body = account(`<Action>settings</Action>${protocol('EXCH', 'http://insecure.local/EWS')}`);
  assert.equal(await ask(), null);
  reply.body = account('<Action>redirectAddr</Action><RedirectAddr>anna@new.example</RedirectAddr>');
  assert.deepEqual(await ask(), { redirectEmail: 'anna@new.example' });
  assert.deepEqual(await ask('/forward'), { redirectUrl: 'https://other.example/x' });
});
