import { setTimeout as sleep } from 'node:timers/promises';
import { msg, t } from '../../../shared/i18n.ts';
import { AuthError } from '../types.ts';

export const GRAPH_URL = 'https://graph.microsoft.com/v1.0';

const MAX_ATTEMPTS = 5;
/** Asked to wait longer than this, we give up and let the caller come back later. */
const MAX_WAIT = 120_000;
/** Exchange Online allows four concurrent requests per app and mailbox. */
const SLOTS = 4;
const BATCH_SIZE = 20;

export class GraphError extends Error {
  override name = 'GraphError';
  /** HTTP status; 0 if there was no response. */
  status: number;
  code: string;
  /** The server certainly did not carry out the request. */
  notExecuted: boolean;
  constructor(message: string, status: number, code: string, notExecuted: boolean) {
    super(message);
    this.status = status; this.code = code; this.notExecuted = notExecuted;
  }
}

export interface RequestOptions {
  method?: string;
  json?: unknown;
  body?: { type: string; data: string | Uint8Array };
  prefer?: string[];
  /** May be repeated when the outcome of the first attempt is unknown. Default: everything but POST. */
  idempotent?: boolean;
  timeoutMs?: number;
}
interface RawResponse { status: number; headers: Headers; body: Buffer }

export interface BatchRequest { method: string; path: string; json?: unknown; prefer?: string[] }
export interface BatchResponse<T = any> { status: number; body: T; ok: boolean; code: string }

export interface GraphClient {
  readonly signal: AbortSignal;
  get<T = any>(path: string, opts?: RequestOptions): Promise<T>;
  send<T = any>(method: string, path: string, opts?: Omit<RequestOptions, 'method'>): Promise<T>;
  bytes(path: string): Promise<Buffer>;
  /** Follows @odata.nextLink. */
  pages<T = any>(path: string, opts?: RequestOptions): AsyncGenerator<T[]>;
  all<T = any>(path: string, opts?: RequestOptions): Promise<T[]>;
  /** Every request must be repeatable; throttled ones are repeated. The answers are in request order. */
  batch<T = any>(requests: BatchRequest[]): Promise<BatchResponse<T>[]>;
  /** PUT to a pre-authenticated upload URL; it must not see our token. */
  upload(url: string, chunk: Uint8Array, contentRange: string): Promise<any>;
  close(): void;
}

/** Builds "?a=…&b=…"; keys such as $select stay readable. */
export function query(params: Record<string, string | number | undefined>): string {
  const parts = Object.entries(params).filter(([, v]) => v !== undefined).map(([k, v]) => `${k}=${encodeURIComponent(v!)}`);
  return parts.length ? `?${parts.join('&')}` : '';
}
export const seg = encodeURIComponent;

const CODES: Record<string, string> = {
  mailboxnotenabledforrestapi: msg('This account has no Exchange Online mailbox that ChatLook can open.'),
  mailboxnotsupportedforrestapi: msg('This mailbox cannot be opened through Microsoft 365.'),
  erroraccessdenied: msg('Microsoft 365 denies access. The app lacks a permission; an administrator may have to agree.'),
  errorquotaexceeded: msg('The mailbox is full.'),
  errormessagesizeexceeded: msg('The message is larger than the server allows.'),
  errorinvalidrecipients: msg('At least one recipient address is invalid.'),
  errorexceededmessagelimit: msg('The daily limit for sent messages has been reached.'),
  erroritemnotfound: msg('The item no longer exists on the server.'),
  errorfolderexists: msg('There already is a folder with this name.'),
  erroroccurrencecrossingboundary: msg('The event must not pass or touch another event of the same series.'),
};

/** Deliberately uses only status and error code: the server's text may quote addresses or subjects. */
function describe(status: number, code: string): string {
  const known = CODES[code.toLowerCase()];
  if (known) return t(known);
  const text = status === 403 ? t('Microsoft 365 denies access')
    : status === 404 ? t('The item no longer exists on the server')
    : status === 413 ? t('The data is larger than the server allows')
    : status === 429 ? t('Microsoft 365 is limiting requests right now. Please try again later')
    : status >= 500 ? t('Microsoft 365 is disrupted right now')
    : t('Microsoft 365 rejected the request');
  return `${text} (${[status, code].filter(Boolean).join(', ')}).`;
}

function errorCode(body: any): string {
  const code = body?.error?.code;
  return typeof code === 'string' && /^[\w.:-]{1,80}$/.test(code) ? code : '';
}

export const failure = (status: number, body: any) =>
  new GraphError(describe(status, errorCode(body)), status, errorCode(body), status >= 400 && status < 500 && status !== 408);

/** Seconds or HTTP date -> ms, or null if absent. */
function retryAfter(value: string | null | undefined): number | null {
  if (!value) return null;
  const seconds = Number(value);
  const ms = Number.isFinite(seconds) ? seconds * 1000 : Date.parse(value) - Date.now();
  return Number.isNaN(ms) ? null : Math.max(0, ms);
}
const backoff = (attempt: number) => 1000 * 2 ** attempt * (0.8 + Math.random() * 0.4);
const transient = (status: number) => status === 429 || status === 502 || status === 503 || status === 504;

/** fetch() hides the reason in nested causes. */
function networkError(error: unknown, timedOut: boolean): GraphError {
  const causes: any[] = [];
  const collect = (e: any) => { if (e && !causes.includes(e)) { causes.push(e); collect(e.cause); e.errors?.forEach?.(collect); } };
  collect(error);
  const codes = causes.map((e) => e.code).filter((c): c is string => typeof c === 'string' && /^[A-Z_]+$/.test(c));
  const early = /^(ECONNREFUSED|ENOTFOUND|EAI_AGAIN|ENETUNREACH|EHOSTUNREACH|UND_ERR_CONNECT_TIMEOUT)$|CERT|_SIGNATURE$/;
  const notExecuted = codes.some((c) => early.test(c)) || causes.some((e) => e.syscall === 'connect');
  const text = timedOut ? t('Microsoft 365 does not respond (timeout).') : t('No connection to Microsoft 365');
  return new GraphError(timedOut ? text : `${text}${codes.length ? ` (${codes[0]})` : ''}.`, 0, codes[0] ?? '', notExecuted);
}

/** First come, first served; a request may take several slots at once. */
function createSlots(total: number) {
  let free = total;
  const queue: { weight: number; go: () => void }[] = [];
  const next = () => {
    while (queue.length && queue[0]!.weight <= free) { const item = queue.shift()!; free -= item.weight; item.go(); }
  };
  return async <T>(weight: number, work: () => Promise<T>): Promise<T> => {
    await new Promise<void>((go) => { queue.push({ weight, go }); next(); });
    try { return await work(); } finally { free += weight; next(); }
  };
}

export function createGraphClient(opts: { getToken: (forceRefresh?: boolean) => Promise<string>; baseUrl?: string; /** Someone else's mailbox instead of the own one. */ mailbox?: string }): GraphClient {
  const base = (opts.baseUrl ?? GRAPH_URL).replace(/\/$/, '');
  const closing = new AbortController();
  const withSlot = createSlots(SLOTS);
  let pausedUntil = 0; // throttling hits the whole mailbox, so everybody waits

  const pause = async (ms: number) => {
    if (ms > 0) await sleep(ms, undefined, { signal: closing.signal }).catch(() => {});
    closing.signal.throwIfAborted();
  };

  const token = async (force?: boolean) => {
    try { return await opts.getToken(force); } catch (error) {
      if (error instanceof AuthError) throw error;
      throw new GraphError(error instanceof Error ? error.message : t('The sign-in could not be renewed.'), 0, '', true);
    }
  };

  const own = (path: string) => (opts.mailbox ? path.replace(/^\/me\//, `/users/${seg(opts.mailbox)}/`) : path);
  function resolve(path: string): string {
    if (!/^https?:/i.test(path)) return base + own(path);
    // Links come from server responses and from our own database: the token must not go anywhere else.
    if (new URL(path).origin !== new URL(base).origin) throw new Error(t('Unexpected link in the answer from Microsoft 365.'));
    return path;
  }

  /** One HTTP exchange including the body, so that a slot is held for its whole duration. */
  async function exchange(url: string, init: RequestInit, timeoutMs: number, weight: number, abortable: boolean): Promise<RawResponse> {
    return withSlot(weight, async () => {
      const timeout = AbortSignal.timeout(timeoutMs);
      try {
        // A write that is under way is not cut off on close: its outcome would be unknown.
        const signal = abortable ? AbortSignal.any([timeout, closing.signal]) : timeout;
        const res = await fetch(url, { ...init, signal });
        return { status: res.status, headers: res.headers, body: Buffer.from(await res.arrayBuffer()) };
      } catch (error) {
        throw networkError(error, timeout.aborted);
      }
    });
  }

  async function request(path: string, o: RequestOptions = {}, weight = 1): Promise<RawResponse> {
    const url = resolve(path);
    const method = o.method ?? 'GET';
    const idempotent = o.idempotent ?? method !== 'POST';
    const headers: Record<string, string> = { accept: 'application/json', prefer: ['IdType="ImmutableId"', ...(o.prefer ?? [])].join(', ') };
    let body: string | Uint8Array | undefined;
    if (o.body) { headers['content-type'] = o.body.type; body = o.body.data; }
    else if (o.json !== undefined) { headers['content-type'] = 'application/json'; body = JSON.stringify(o.json); }

    let refreshed = false;
    for (let attempt = 0; ; attempt++) {
      const wait = pausedUntil - Date.now();
      if (wait > MAX_WAIT) throw new GraphError(describe(429, ''), 429, '', true);
      await pause(wait);

      const bearer = await token();
      headers.authorization = `Bearer ${bearer}`;
      let res: RawResponse;
      try {
        res = await exchange(url, { method, headers, body: body as BodyInit | undefined }, o.timeoutMs ?? 60_000, weight, method === 'GET');
      } catch (error) {
        // One immediate second chance, e.g. for a kept-alive connection the server has just dropped.
        if (!idempotent || attempt > 0 || closing.signal.aborted) throw error;
        await pause(300);
        continue;
      }
      if (res.status < 400) return res;

      if (res.status === 401) {
        if (refreshed) throw new AuthError(t('Microsoft 365 no longer accepts the sign-in. Please sign in again.'));
        refreshed = true;
        // A parallel request may already have renewed the token.
        if (await token() === bearer) await token(true);
        continue;
      }
      const error = failure(res.status, parse(res));
      const after = retryAfter(res.headers.get('retry-after'));
      if (res.status === 429) pausedUntil = Math.max(pausedUntil, Date.now() + (after ?? backoff(attempt)));
      // A throttled request was not executed, so repeating it is always safe.
      const repeat = res.status === 429 || (idempotent && transient(res.status));
      if (!repeat || attempt + 1 >= MAX_ATTEMPTS || (after ?? 0) > MAX_WAIT) throw error;
      if (res.status !== 429) await pause(after ?? backoff(attempt));
    }
  }

  function parse(res: RawResponse): any {
    if (!res.body.length) return undefined;
    try { return JSON.parse(res.body.toString('utf8')); } catch { return undefined; }
  }

  const client: GraphClient = {
    signal: closing.signal,
    get: async (path, o) => parse(await request(path, o)),
    send: async (method, path, o) => parse(await request(path, { ...o, method })),
    bytes: async (path) => (await request(path, { timeoutMs: 300_000 })).body,

    async *pages(path, o) {
      for (let next: string | undefined = path; next;) {
        const page: any = await client.get(next, o);
        yield page?.value ?? [];
        next = page?.['@odata.nextLink'];
      }
    },
    async all(path, o) {
      const items: any[] = [];
      for await (const page of client.pages(path, o)) items.push(...page);
      return items;
    },

    async batch(requests) {
      const results: BatchResponse[] = new Array(requests.length);
      let open = requests.map((_, i) => i);
      for (let attempt = 0; open.length; attempt++) {
        const again: number[] = [];
        let wait = 0;
        for (let start = 0; start < open.length; start += BATCH_SIZE) {
          const chunk = open.slice(start, start + BATCH_SIZE);
          const payload = chunk.map((index) => {
            const r = requests[index]!;
            // Preferences of the envelope do not apply to the parts.
            const headers: Record<string, string> = { Prefer: ['IdType="ImmutableId"', ...(r.prefer ?? [])].join(', ') };
            if (r.json !== undefined) headers['Content-Type'] = 'application/json';
            return { id: String(index), method: r.method, url: own(r.path), headers, ...(r.json !== undefined && { body: r.json }) };
          });
          // Graph runs up to four parts at once, hence all slots.
          const answer = parse(await request('/$batch', { method: 'POST', json: { requests: payload }, idempotent: true, timeoutMs: 120_000 }, SLOTS));
          const byId = new Map<string, any>((answer?.responses ?? []).map((r: any) => [String(r.id), r]));
          for (const index of chunk) {
            const r = byId.get(String(index)) ?? { status: 503 };
            results[index] = { status: r.status, body: r.body, ok: r.status < 400, code: errorCode(r.body) };
            if (!transient(r.status)) continue;
            again.push(index);
            const header = Object.entries(r.headers ?? {}).find(([k]) => k.toLowerCase() === 'retry-after')?.[1];
            wait = Math.max(wait, retryAfter(header as string) ?? backoff(attempt));
          }
        }
        if (!again.length || attempt + 1 >= MAX_ATTEMPTS || wait > MAX_WAIT) break;
        await pause(wait);
        open = again;
      }
      return results;
    },

    async upload(url, chunk, contentRange) {
      if (!/^https:/i.test(url) && new URL(url).origin !== new URL(base).origin) throw new Error(t('Unexpected upload address.'));
      const headers = { 'content-type': 'application/octet-stream', 'content-range': contentRange };
      for (let attempt = 0; ; attempt++) {
        try {
          const res = await exchange(url, { method: 'PUT', headers, body: chunk as BodyInit }, 180_000, 1, false);
          if (res.status < 400) return parse(res);
          if (!transient(res.status) || attempt >= 3) throw failure(res.status, parse(res));
          await pause(Math.min(retryAfter(res.headers.get('retry-after')) ?? backoff(attempt), MAX_WAIT));
        } catch (error) {
          if (!(error instanceof GraphError) || error.status || attempt >= 3) throw error;
          await pause(backoff(attempt));
        }
      }
    },
    close: () => closing.abort(new GraphError(t('The connection was closed.'), 0, '', true)),
  };
  return client;
}
