// HTTP transport for EWS: Basic and NTLM authentication, timeouts, size limits and a small connection pool.
// NTLM authenticates a TCP connection rather than a request, so connections are managed here instead of by a shared Agent.
import http from 'node:http';
import https from 'node:https';
import type { Socket } from 'node:net';
import { TLSSocket } from 'node:tls';
import { promisify } from 'node:util';
import { gunzip } from 'node:zlib';
import { t } from '../../../shared/i18n.ts';
import { AuthError } from '../types.ts';
import { EwsError, TransportError } from './errors.ts';
import { authenticateMessage, channelBindingHash, negotiateMessage, parseChallenge } from './ntlm.ts';

export interface HttpOptions {
  url: string; username: string; password: string; insecureTls?: boolean;
  /** Longest silence before a request is given up. */
  timeoutMs: number;
  /** Do not try Basic after a failed NTLM login; saves an attempt against account lockout. */
  singleAttempt?: boolean;
}
export interface HttpRequest {
  body: string;
  headers?: Record<string, string>;
  /** Safe to repeat after a stale keep-alive connection turned out dead. Others always get a fresh connection. */
  idempotent: boolean;
  timeoutMs?: number;
  signal?: AbortSignal;
  /** Use this connection instead of one from the pool. */
  connection?: Connection;
  /** Receives the body of a 200 response as it arrives, instead of the result. */
  onData?: (chunk: Buffer) => void;
}
export interface HttpResponse {
  status: number; headers: http.IncomingHttpHeaders; body: Buffer;
  /** Whether the request body had been transmitted when the server answered. */
  sent: boolean;
}

const CONNECT_TIMEOUT = 20_000;
const MAX_RESPONSE = 250 * 1024 * 1024;
const MAX_IDLE = 50_000; // IIS drops idle connections after two minutes, load balancers often after one
const POOL_SIZE = 4;
const EMPTY = Buffer.alloc(0);
const inflate = promisify(gunzip);

const isLoopback = (host: string) => host === 'localhost' || host === '[::1]' || /^127(\.\d{1,3}){3}$/.test(host);

/** Accepts what people type: a bare host name is completed to the usual EWS address. */
export function normalizeUrl(input: string): URL {
  let url: URL;
  try {
    url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(input.trim()) ? input.trim() : `https://${input.trim()}`);
  } catch { throw new TransportError('URL', false, t('The EWS address is invalid.')); }
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && isLoopback(url.hostname))) {
    throw new TransportError('URL', false, t('The EWS address has to start with https://, otherwise the password would be sent unencrypted.'));
  }
  url.username = url.password = url.hash = '';
  if (url.pathname === '/') url.pathname = '/EWS/Exchange.asmx';
  return url;
}

/** Exactly one TCP connection at a time. */
export class Connection {
  readonly agent: http.Agent;
  readonly url: URL;
  socket: Socket | null = null;
  /** NTLM handshake completed on the current socket. */
  authenticated = false;
  lastUsed = 0;
  constructor(url: URL, insecureTls: boolean) {
    this.url = url;
    // No TLS session cache: resumed sessions may lack the certificate needed for channel binding.
    this.agent = url.protocol === 'https:'
      ? new https.Agent({ keepAlive: true, maxSockets: 1, maxCachedSessions: 0, rejectUnauthorized: !insecureTls })
      : new http.Agent({ keepAlive: true, maxSockets: 1 });
  }
  get reused(): boolean { return this.lastUsed > 0; }
  get stale(): boolean { return this.socket?.destroyed !== false || Date.now() - this.lastUsed > MAX_IDLE; }
  destroy(): void { this.agent.destroy(); this.socket?.destroy(); }

  channelBinding(): Buffer | null {
    const cert = this.socket instanceof TLSSocket ? this.socket.getPeerX509Certificate() : undefined;
    return cert ? channelBindingHash(cert.raw) : null;
  }

  /** One request and its response. */
  exchange(req: HttpRequest, timeoutMs: number, body: Buffer, auth?: string): Promise<HttpResponse> {
    return new Promise((resolve, reject) => {
      const headers: Record<string, string | number> = {
        'Content-Type': 'text/xml; charset=utf-8', 'Content-Length': body.length, Accept: 'text/xml', 'User-Agent': 'ChatLook', ...req.headers,
      };
      if (!req.onData) headers['Accept-Encoding'] = 'gzip';
      if (auth) headers.Authorization = auth;
      const secure = this.url.protocol === 'https:';
      const out = (secure ? https : http).request(this.url, { method: 'POST', agent: this.agent, headers, signal: req.signal });

      let connectTimer: NodeJS.Timeout | undefined;
      const fail = (e: unknown) => {
        clearTimeout(connectTimer);
        out.destroy();
        if (e instanceof TransportError) return reject(e);
        const code = (e as NodeJS.ErrnoException)?.code ?? 'ECONNRESET';
        // Without "finish" the body never left completely, so the server cannot have acted on it.
        reject(new TransportError(code, body.length > 0 && out.writableFinished));
      };
      out.on('error', fail);
      out.setTimeout(timeoutMs, () => fail(new TransportError('TIMEOUT', body.length > 0 && out.writableFinished)));
      out.on('socket', (socket) => {
        if (socket !== this.socket) {
          this.socket = socket;
          this.authenticated = false;
        }
        if (socket.connecting) {
          connectTimer = setTimeout(() => fail(new TransportError('TIMEOUT', false)), CONNECT_TIMEOUT);
          socket.once(secure ? 'secureConnect' : 'connect', () => clearTimeout(connectTimer));
        }
      });
      out.on('response', (res) => {
        const chunks: Buffer[] = [];
        let size = 0;
        const status = res.statusCode ?? 0;
        res.on('error', fail);
        res.on('close', () => { if (!res.complete) fail(null); });
        res.on('data', (chunk: Buffer) => {
          if (req.onData && status === 200) {
            try { req.onData(chunk); } catch (e) { fail(e instanceof Error ? Object.assign(new TransportError('STREAM', true), { cause: e }) : e); }
            return;
          }
          size += chunk.length;
          if (size > MAX_RESPONSE) fail(new TransportError('TOO_LARGE', true));
          else chunks.push(chunk);
        });
        res.on('end', () => {
          if (!res.complete) return;
          this.lastUsed = Date.now();
          const done = (data: Buffer) => resolve({ status, headers: res.headers, body: data, sent: body.length > 0 });
          const raw = Buffer.concat(chunks);
          if (res.headers['content-encoding'] !== 'gzip' || !raw.length) return done(raw);
          inflate(raw, { maxOutputLength: MAX_RESPONSE }).then(done, () => reject(new TransportError('TOO_LARGE', true)));
        });
      });
      out.end(body);
    });
  }
}

type Scheme = 'none' | 'basic' | 'ntlm' | 'negotiate';

function offeredSchemes(res: HttpResponse): Scheme[] {
  // Node joins repeated headers with ", ", which is why this is searched rather than split.
  const header = res.headers['www-authenticate'] ?? '';
  const offers = (name: string) => new RegExp(`(^|[,\\s])${name}(?=$|[,\\s])`, 'i').test(header);
  const all: Scheme[] = [];
  if (offers('NTLM')) all.push('ntlm');
  // IIS accepts bare NTLM tokens under Negotiate as well.
  else if (offers('Negotiate')) all.push('negotiate');
  if (offers('Basic')) all.push('basic');
  return all;
}

export class EwsHttp {
  readonly options: HttpOptions;
  #scheme: Scheme | null = null;
  #idle: Connection[] = [];
  #all = new Set<Connection>();
  #free = POOL_SIZE;
  #waiting: (() => void)[] = [];
  #closing = new AbortController();

  constructor(options: HttpOptions) { this.options = options; }

  get closed(): AbortSignal { return this.#closing.signal; }

  /** A connection outside the pool; the caller destroys it. */
  connection(): Connection {
    if (this.closed.aborted) throw new TransportError('CLOSED', false);
    // Validated here so that credentials can never leave through any other path.
    const connection = new Connection(normalizeUrl(this.options.url), !!this.options.insecureTls);
    this.#all.add(connection);
    return connection;
  }
  discard(connection: Connection): void {
    connection.destroy();
    this.#all.delete(connection);
  }

  close(): void {
    this.#closing.abort();
    for (const c of this.#all) this.discard(c);
    for (const wake of this.#waiting.splice(0)) wake();
  }

  async request(req: HttpRequest): Promise<HttpResponse> {
    if (req.connection) return this.#send(req.connection, req);
    if (this.#free === 0) await new Promise<void>((resolve) => this.#waiting.push(resolve));
    else this.#free--;
    try {
      for (let retried = false; ; retried = true) {
        const connection = this.#take(!req.idempotent || retried);
        const reused = connection.reused;
        try {
          const res = await this.#send(connection, req);
          this.#keep(connection);
          return res;
        } catch (e) {
          this.discard(connection);
          const dropped = e instanceof TransportError && /^(ECONNRESET|EPIPE)$/.test(e.code);
          if (!(req.idempotent && reused && dropped && !retried)) throw this.closed.aborted ? new TransportError('CLOSED', e instanceof TransportError && e.sent) : e;
        }
      }
    } finally {
      const next = this.#waiting.shift(); // hands the slot over
      if (next) next();
      else this.#free++;
    }
  }

  #take(fresh: boolean): Connection {
    while (!fresh) {
      const c = this.#idle.pop();
      if (!c) break;
      if (!c.stale) return c;
      this.discard(c);
    }
    return this.connection();
  }
  #keep(connection: Connection): void {
    if (this.closed.aborted || connection.stale) return this.discard(connection);
    this.#idle.push(connection);
    if (this.#idle.length > POOL_SIZE) this.discard(this.#idle.shift()!);
  }

  async #send(c: Connection, req: HttpRequest): Promise<HttpResponse> {
    const timeout = req.timeoutMs ?? this.options.timeoutMs;
    const body = Buffer.from(req.body, 'utf8');
    if (this.#scheme) {
      const res = await this.#attempt(this.#scheme, c, req, timeout, body);
      if (res) return res;
      throw loginFailed();
    }

    // The login method is asked for without a body: a mail must not travel twice, nor before the server is known to want it.
    const probe = await c.exchange(req, timeout, EMPTY);
    if (probe.status !== 401) {
      if (probe.status >= 300 && probe.status !== 500) return probe;
      this.#scheme = 'none';
      return (await this.#attempt('none', c, req, timeout, body)) ?? Promise.reject(loginFailed());
    }
    const offered = offeredSchemes(probe);
    if (!offered.length) throw new AuthError(t('The Exchange server offers neither NTLM nor Basic sign-in.'));
    // Servers may advertise NTLM although policy blocks it, hence the second try with Basic.
    for (const scheme of this.options.singleAttempt ? offered.slice(0, 1) : offered) {
      const res = await this.#attempt(scheme, c, req, timeout, body);
      if (!res) continue;
      this.#scheme = scheme;
      return res;
    }
    throw loginFailed();
  }

  /** Returns null if the server rejected the credentials. */
  async #attempt(scheme: Scheme, c: Connection, req: HttpRequest, timeout: number, body: Buffer): Promise<HttpResponse | null> {
    const { username, password } = this.options;
    const accepted = (res: HttpResponse) => (res.status === 401 ? null : res);
    if (scheme === 'none') return accepted(await c.exchange(req, timeout, body));
    if (scheme === 'basic') {
      return accepted(await c.exchange(req, timeout, body, `Basic ${Buffer.from(`${username}:${password}`).toString('base64')}`));
    }

    if (c.authenticated) {
      const res = await c.exchange(req, timeout, body);
      if (res.status !== 401) return res;
      c.authenticated = false;
    }
    const label = scheme === 'ntlm' ? 'NTLM' : 'Negotiate';
    for (let tries = 0; tries < 3; tries++) {
      const negotiate = negotiateMessage();
      const first = await c.exchange(req, timeout, EMPTY, `${label} ${negotiate.toString('base64')}`);
      if (first.status !== 401) return first;
      const token = new RegExp(`${label}\\s+([A-Za-z0-9+/=]+)`, 'i').exec(first.headers['www-authenticate'] ?? '')?.[1];
      const challenge = token ? parseChallenge(Buffer.from(token, 'base64')) : null;
      if (!challenge) return null;
      const socket = c.socket;
      const answer = authenticateMessage({
        username, password, host: c.url.hostname, negotiate, challenge, channelBinding: c.channelBinding(),
      });
      const res = await c.exchange(req, timeout, body, `${label} ${answer.toString('base64')}`);
      if (c.socket !== socket && res.status === 401) continue; // the connection was closed in between, so the answer was meaningless
      if (res.status === 401) return null;
      c.authenticated = c.socket === socket;
      return res;
    }
    throw new EwsError('NTLM_UNSTABLE');
  }
}

const loginFailed = () => new AuthError(t('Signing in to the Exchange server failed. Please check the user name and password.'));
