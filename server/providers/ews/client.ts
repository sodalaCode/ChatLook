// SOAP on top of EwsHttp: envelopes, faults, response messages and throttling.
import { setTimeout as sleep } from 'node:timers/promises';
import { EwsError, TransportError } from './errors.ts';
import { EwsHttp, type Connection, type HttpOptions, type HttpResponse } from './http.ts';
import { descendant, el, find, parseXml, textAt, type Xml, type XmlNode } from './xml.ts';

/** Timing knobs, changed only by tests. */
export interface Tuning { timeoutMs: number; streamIdleMs: number; backoffMs: number; maxBackoffMs: number }
export const DEFAULT_TUNING: Tuning = {
  timeoutMs: 120_000,
  streamIdleMs: 120_000, // the server sends a heartbeat about every 45 s
  backoffMs: 1000, maxBackoffMs: 300_000,
};

export interface CallOptions {
  /** May be repeated when the server is busy. */
  idempotent: boolean;
  /** Windows zone in which the server interprets dates without offset. */
  timeZone?: string;
  timeoutMs?: number;
  headers?: Record<string, string>;
  connection?: Connection;
  signal?: AbortSignal;
  /** Receives the "name=value" pairs of cookies the server sets. */
  onCookies?: (cookies: string[]) => void;
}
/** One m:*ResponseMessage. */
export interface ResponseMessage { error: EwsError | null; node: XmlNode }

const MAX_BUSY_WAIT = 30_000;

export function envelope(request: Xml, timeZone?: string): string {
  return '<?xml version="1.0" encoding="utf-8"?>' + el('soap:Envelope', {
    'xmlns:soap': 'http://schemas.xmlsoap.org/soap/envelope/',
    'xmlns:t': 'http://schemas.microsoft.com/exchange/services/2006/types',
    'xmlns:m': 'http://schemas.microsoft.com/exchange/services/2006/messages',
  },
    el('soap:Header', null,
      el('t:RequestServerVersion', { Version: 'Exchange2013_SP1' }),
      timeZone && el('t:TimeZoneContext', null, el('t:TimeZoneDefinition', { Id: timeZone }))),
    el('soap:Body', null, request)).xml;
}

function errorOf(code: string, node: XmlNode): EwsError {
  const wait = descendant(node, 'MessageXml')?.children.find((v) => v.attrs.Name === 'BackOffMilliseconds');
  return new EwsError(code, Math.max(0, Number(wait?.text) || 0));
}

function parseEnvelope(text: string): XmlNode {
  let root: XmlNode;
  try { root = parseXml(text); } catch { throw new EwsError('INVALID_RESPONSE'); }
  const body = find(root, 'Body');
  const content = body?.children[0];
  if (root.name !== 'Envelope' || !content) throw new EwsError('INVALID_RESPONSE');
  if (content.name === 'Fault') {
    const code = textAt(content, 'detail', 'ResponseCode') || textAt(content, 'faultcode').replace(/^.*:/, '');
    throw errorOf(code, content);
  }
  return content;
}

function toBody(res: HttpResponse): XmlNode {
  const { status } = res;
  if (status !== 200 && !(status === 500 && res.body.includes('Envelope'))) {
    if (status >= 300 && status < 400) throw new EwsError('REDIRECT');
    throw new EwsError(`HTTP_${status}`, Math.max(0, Number(res.headers['retry-after']) * 1000 || 0));
  }
  return parseEnvelope(res.body.toString('utf8'));
}

export function messagesOf(body: XmlNode): ResponseMessage[] {
  const container = find(body, 'ResponseMessages');
  if (!container) throw new EwsError('INVALID_RESPONSE');
  return container.children.map((node) => ({
    node, error: node.attrs.ResponseClass === 'Error' ? errorOf(textAt(node, 'ResponseCode'), node) : null,
  }));
}

export class EwsClient {
  readonly http: EwsHttp;
  readonly email: string;
  readonly #shared: boolean;
  readonly tuning: Tuning;

  constructor(options: Omit<HttpOptions, 'timeoutMs'> & { email: string; shared?: boolean }, tuning: Tuning = DEFAULT_TUNING) {
    this.http = new EwsHttp({ ...options, timeoutMs: tuning.timeoutMs });
    this.email = options.email;
    this.#shared = !!options.shared;
    this.tuning = tuning;
  }

  /** Names such as "inbox" mean the user's own mailbox unless another one is given. Text in a request is escaped, so this only meets elements. */
  #inMailbox(xml: string): string {
    if (!this.#shared) return xml;
    const mailbox = el('t:Mailbox', null, el('t:EmailAddress', null, this.email)).xml;
    return xml.replace(/<t:DistinguishedFolderId Id="([a-z]+)"\/>/g, (_, id: string) => `<t:DistinguishedFolderId Id="${id}">${mailbox}</t:DistinguishedFolderId>`);
  }

  /** Sends a request and returns the element inside soap:Body. */
  async request(xml: Xml, o: CallOptions): Promise<XmlNode> {
    return (await this.#exchange(xml, o, () => null)).body;
  }

  /** Sends a request and returns its response messages; errors of single items are not thrown. */
  async call(xml: Xml, o: CallOptions): Promise<ResponseMessage[]> {
    const { messages } = await this.#exchange(xml, o, messagesOf);
    if (!messages.length) throw new EwsError('INVALID_RESPONSE');
    return messages;
  }

  /** For requests with exactly one response message: throws its error, returns the message otherwise. */
  async one(xml: Xml, o: CallOptions): Promise<XmlNode> {
    const [m] = await this.call(xml, o);
    if (m!.error) throw m!.error;
    return m!.node;
  }

  async #exchange<T extends ResponseMessage[] | null>(xml: Xml, o: CallOptions, read: (body: XmlNode) => T) {
    const body = this.#inMailbox(envelope(xml, o.timeZone));
    for (let attempt = 0; ; attempt++) {
      let failure: EwsError;
      try {
        const res = await this.http.request({
          body, idempotent: o.idempotent, headers: o.headers, timeoutMs: o.timeoutMs, connection: o.connection, signal: o.signal,
        });
        const node = toBody(res);
        o.onCookies?.((res.headers['set-cookie'] ?? []).map((c) => c.split(';')[0]!));
        const messages = read(node);
        const busy = messages?.find((m) => m.error?.code === 'ErrorServerBusy')?.error;
        if (!busy || !o.idempotent) return { body: node, messages };
        failure = busy;
      } catch (e) {
        if (!(e instanceof EwsError && (e.code === 'ErrorServerBusy' || e.code === 'HTTP_503'))) throw e;
        failure = e;
      }
      const wait = failure.backOffMs || 1000 * 2 ** attempt;
      // Waiting longer would only block the pool of the caller; its next sync round tries again anyway.
      if (!o.idempotent || attempt >= 2 || wait > MAX_BUSY_WAIT) throw failure;
      await sleep(wait, undefined, { signal: this.http.closed }).catch(() => { throw new TransportError('CLOSED', false); });
    }
  }

  /**
   * GetStreamingEvents: the response stays open and consists of consecutive envelopes.
   * Resolves when the server ends it.
   */
  async stream(xml: Xml, o: { connection: Connection; headers: Record<string, string>; signal: AbortSignal }, onEnvelope: (body: XmlNode) => void) {
    const decoder = new TextDecoder();
    let buffer = '';
    const res = await this.http.request({
      ...o, body: this.#inMailbox(envelope(xml)), idempotent: true, timeoutMs: this.tuning.streamIdleMs,
      onData: (chunk) => {
        buffer += decoder.decode(chunk, { stream: true });
        for (;;) {
          const end = /<\/(?:[\w.-]+:)?Envelope\s*>/.exec(buffer);
          if (!end) break;
          const at = end.index + end[0].length;
          const text = buffer.slice(0, at);
          buffer = buffer.slice(at);
          onEnvelope(parseEnvelope(text));
        }
        if (buffer.length > 5_000_000) throw new EwsError('INVALID_RESPONSE');
      },
    }).catch((e: unknown) => { throw e instanceof TransportError && e.cause ? e.cause : e; });
    if (res.status !== 200) toBody(res);
  }
}

// Request fragments shared by the modules below.

export const folderId = (id: string): Xml => el('t:FolderId', { Id: id });
export const wellKnown = (name: string): Xml => el('t:DistinguishedFolderId', { Id: name });
export const itemId = (id: string, changeKey?: string): Xml => el('t:ItemId', { Id: id, ChangeKey: changeKey || undefined });
export const field = (uri: string): Xml => el('t:FieldURI', { FieldURI: uri });
export const mapiField = (tag: string, type: string): Xml => el('t:ExtendedFieldURI', { PropertyTag: tag, PropertyType: type });

export interface Shape { mime?: boolean; body?: 'Text' | 'HTML' | 'Best'; props?: Xml[] }
export const itemShape = (s: Shape = {}): Xml => el('m:ItemShape', null,
  el('t:BaseShape', null, 'IdOnly'),
  s.mime ? el('t:IncludeMimeContent', null, 'true') : null,
  s.body && el('t:BodyType', null, s.body),
  s.props?.length ? el('t:AdditionalProperties', null, s.props) : null);

export const getItem = (ids: Xml[], shape: Shape): Xml => el('m:GetItem', null, itemShape(shape), el('m:ItemIds', null, ids));

/** Sets one property. `element` is the item type the property belongs to in the schema. */
export const setField = (uri: Xml, element: string, value: Xml): Xml => el('t:SetItemField', null, uri, el(`t:${element}`, null, value));
export const deleteField = (uri: Xml): Xml => el('t:DeleteItemField', null, uri);

/** The single item inside an ItemInfoResponseMessage. */
export const itemOf = (node: XmlNode): XmlNode | undefined => find(node, 'Items')?.children[0];
export const idOf = (item: XmlNode | undefined): string => find(item, 'ItemId')?.attrs.Id ?? '';
export const changeKeyOf = (item: XmlNode | undefined): string => find(item, 'ItemId')?.attrs.ChangeKey ?? '';

/** xs:dateTime to epoch ms; values without offset are UTC because that is the zone of our requests. */
export function parseDate(text: string): number {
  const t = Date.parse(/(z|[+-]\d\d:\d\d)$/i.test(text) ? text : `${text}Z`);
  return Number.isNaN(t) ? 0 : t;
}
export const formatDate = (ms: number): string => new Date(ms).toISOString().replace(/\.\d+Z$/, 'Z');

export function* chunks<T>(list: readonly T[], size: number): Generator<T[]> {
  for (let i = 0; i < list.length; i += size) yield list.slice(i, i + size);
}
