import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import OpenAI from 'openai';
import type { AiConnection, AiSource } from '../../shared/types.ts';
import type { SettingsStore } from '../settings.ts';
import { escapeHtml } from '../mail/html.ts';
import { AiError, parseAnswer, type AiEngine, type AiRequest, type AiResult } from './engine.ts';

// "Sign in with ChatGPT" for apps that run on the user's own machine: OAuth with PKCE and a
// loopback redirect. The user's ChatGPT plan pays for the usage; there is no API key.
const ISSUER = 'https://auth.openai.com';
const RESOURCE = 'https://api.openai.com/v1';
const SCOPES = 'openid profile email offline_access resource.invoke chatgpt.tokens.use.direct';
const PLAN_SCOPE = 'chatgpt.tokens.use.direct';
const LOGIN_TIMEOUT = 10 * 60_000;
const MAX_ROUNDS = 6;

interface Session {
  hostId: string; clientId?: string; sub?: string; email?: string; name?: string;
  accessToken?: string; refreshToken?: string; idToken?: string; expiresAt?: number; scopes?: string[];
  /** Plan use was declined before, so the next sign-in has to ask again. */
  askAgain?: boolean;
}
interface Tokens { access_token?: string; refresh_token?: string; expires_in?: number; id_token?: string; scope?: string }
export interface ChatGptOptions { openExternal: (url: string) => void; issuer?: string; apiBase?: string }

const b64 = (b: Buffer) => b.toString('base64url');
const same = (a: string, b: string) => { const x = Buffer.from(a), y = Buffer.from(b); return x.length === y.length && timingSafeEqual(x, y); };

/** What OpenAI answered instead of a sign-in, with the original code so that a report can be understood. */
function loginProblem(answer: URLSearchParams): string {
  const code = (answer.get('error') ?? '').slice(0, 80), detail = (answer.get('error_description') ?? '').replace(/\s+/g, ' ').trim().slice(0, 300);
  const text = code === 'access_denied' ? 'OpenAI hat die Freigabe nicht erteilt. Entweder wurde die Zustimmung abgebrochen, oder dein Konto oder Arbeitsbereich lässt sie nicht zu.'
    : ['temporarily_unavailable', 'server_error'].includes(code) ? 'Die Anmeldung bei OpenAI ist gerade gestört. Bitte später noch einmal versuchen.'
      : 'OpenAI hat die Anmeldung abgelehnt.';
  return `${text} (Meldung von OpenAI: ${code}${detail ? `, „${detail}“` : ''})`;
}

export class ChatGptEngine implements AiEngine {
  #settings: SettingsStore; #opts: ChatGptOptions;
  #refreshing: Promise<string> | null = null;
  #login: AbortController | null = null;
  #models: { at: number; list: { id: string; name: string }[] } | null = null;
  #lastError: string | null = null;
  /** Capabilities plan usage turned out not to support; learned at runtime. */
  #unsupported = new Set<'tools' | 'format'>();

  constructor(settings: SettingsStore, opts: ChatGptOptions) { this.#settings = settings; this.#opts = opts; }

  #session(): Session {
    const raw = this.#settings.secret('chatgptSession');
    return raw ? JSON.parse(raw) : { hostId: `urn:uuid:${randomUUID()}` };
  }
  #store(s: Session) { this.#settings.setSecret('chatgptSession', JSON.stringify(s)); }

  async #discover(): Promise<{ authorization_endpoint: string; token_endpoint: string; revocation_endpoint?: string }> {
    const issuer = this.#opts.issuer ?? ISSUER;
    const r = await fetch(`${issuer}/.well-known/openid-configuration`, { redirect: 'error', signal: AbortSignal.timeout(20_000) })
      .catch(() => { throw new AiError('retry', 'Die ChatGPT-Anmeldung ist nicht erreichbar.'); });
    const d = await r.json().catch(() => null) as Record<string, string> | null;
    const endpoints = d && [d['authorization_endpoint'], d['token_endpoint'], ...(d['revocation_endpoint'] ? [d['revocation_endpoint']] : [])];
    if (!r.ok || !d || d['issuer'] !== issuer || endpoints!.some((e) => !e || new URL(e).origin !== issuer)) {
      throw new AiError('retry', 'Die Konfiguration der ChatGPT-Anmeldung konnte nicht geprüft werden.');
    }
    return d as never;
  }

  async #token(body: Record<string, string>): Promise<Tokens> {
    const { token_endpoint } = await this.#discover();
    const r = await fetch(token_endpoint, {
      method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
      body: new URLSearchParams(body), redirect: 'error', signal: AbortSignal.timeout(30_000),
    }).catch(() => { throw new AiError('retry', 'ChatGPT ist nicht erreichbar.'); });
    const data = await r.json().catch(() => ({})) as Tokens;
    if (r.status >= 500 || r.status === 429) throw new AiError('retry', 'Die ChatGPT-Anmeldung ist vorübergehend nicht verfügbar.');
    if (!r.ok) throw new AiError('login', 'Die ChatGPT-Anmeldung ist abgelaufen. Bitte neu anmelden.');
    return data;
  }

  async login() {
    this.#login?.abort();
    const abort = this.#login = new AbortController();
    this.#lastError = null;
    try { await this.#authorize(AbortSignal.any([abort.signal, AbortSignal.timeout(LOGIN_TIMEOUT)])); }
    catch (e) { if (!abort.signal.aborted) this.#lastError = (e as Error).message; throw e; }
    finally { if (this.#login === abort) this.#login = null; }
  }

  async #authorize(signal: AbortSignal) {
    const before = this.#session();
    this.#store(before); // the id of this installation has to stay the same across attempts
    const { authorization_endpoint } = await this.#discover();
    const state = b64(randomBytes(32)), nonce = b64(randomBytes(32)), verifier = b64(randomBytes(32));
    const server = createServer();
    const callback = new Promise<URLSearchParams>((resolve, reject) => {
      signal.addEventListener('abort', () => reject(new AiError('login', 'Die Anmeldung wurde abgebrochen.')), { once: true });
      server.on('request', (req, res) => {
        const url = new URL(req.url ?? '/', 'http://127.0.0.1');
        res.setHeader('cache-control', 'no-store').setHeader('referrer-policy', 'no-referrer');
        if (req.method !== 'GET' || url.pathname !== '/auth/callback') return void res.writeHead(404).end();
        if (!same(url.searchParams.get('state') ?? '', state)) return void res.writeHead(400).end('Ungültige Anmeldung.');
        const [title, text] = url.searchParams.has('error')
          ? ['Anmeldung nicht abgeschlossen', `${loginProblem(url.searchParams)} Du kannst dieses Fenster schließen und es in ChatLook noch einmal versuchen.`]
          : ['Zurück zu ChatLook', 'ChatLook schließt die Anmeldung jetzt ab. Du kannst dieses Fenster schließen.'];
        res.setHeader('content-type', 'text/html; charset=utf-8')
          .end(`<!doctype html><meta charset="utf-8"><title>ChatLook</title><body style="font:17px system-ui;margin:18vh auto;max-width:30rem"><h1>${title}</h1><p>${escapeHtml(text)}</p>`);
        resolve(url.searchParams);
      });
    });
    callback.catch(() => {});
    try {
      await new Promise<void>((ok, fail) => server.once('error', fail).listen(0, '127.0.0.1', ok));
      const redirectUri = `http://127.0.0.1:${(server.address() as { port: number }).port}/auth/callback`;
      const url = new URL(authorization_endpoint);
      url.search = new URLSearchParams({
        // A first sign-in registers this installation; the issued client id is reused afterwards.
        client_id: before.clientId ?? 'dynamic_agent_client', response_type: 'code', redirect_uri: redirectUri, scope: SCOPES,
        resource: RESOURCE, state, nonce, code_challenge_method: 'S256', code_challenge: b64(createHash('sha256').update(verifier).digest()),
        ext_agent_host_id: before.hostId, ...(before.clientId ? {} : { agent_name_hint: 'ChatLook' }), ...(before.email ? { login_hint: before.email } : {}),
        ...(before.idToken ? { id_token_hint: before.idToken } : {}), ...(before.askAgain ? { prompt: 'consent' } : {}),
      }).toString();
      this.#opts.openExternal(url.href);
      const answer = await callback;
      if (answer.has('error')) {
        const code = answer.get('error')!;
        // After a refusal the next attempt has to ask again. A registration OpenAI no longer accepts is replaced; stale hints are dropped.
        if (code === 'access_denied') { if (before.clientId) this.#store({ ...before, askAgain: true }); }
        else if (['invalid_client', 'unauthorized_client'].includes(code)) this.#store({ hostId: before.hostId });
        else this.#store({ ...before, idToken: undefined, email: undefined });
        throw new AiError('login', loginProblem(answer));
      }
      const code = answer.get('code'), clientId = answer.get('client_id') ?? before.clientId;
      if (before.clientId && clientId !== before.clientId) throw new AiError('login', 'Die Anmeldung gehört zu einer anderen App-Registrierung. Bitte erneut versuchen.');
      if (!code || !clientId || clientId === 'dynamic_agent_client') throw new AiError('login', 'ChatGPT hat die Registrierung der App nicht abgeschlossen. Bitte erneut versuchen.');
      this.#store({ ...before, clientId }); // keep the registration even if the next step fails
      const t = await this.#token({ grant_type: 'authorization_code', client_id: clientId, code, code_verifier: verifier, redirect_uri: redirectUri, resource: RESOURCE });
      const id = this.#identity(t.id_token, clientId, nonce);
      const scopes = (t.scope ?? '').split(/\s+/);
      if (before.sub && id.sub !== before.sub) { this.#store({ hostId: before.hostId }); throw new AiError('login', 'Das ist ein anderes ChatGPT-Konto als bisher. Bitte noch einmal anmelden, um zu wechseln.'); }
      if (!t.access_token || !scopes.includes(PLAN_SCOPE)) this.#store({ hostId: before.hostId, clientId, ...id, askAgain: true });
      if (!t.access_token || !scopes.includes(PLAN_SCOPE)) throw new AiError('login', 'Die Nutzung deines ChatGPT-Plans wurde nicht freigegeben. Bitte bei der Anmeldung zustimmen (Go, Plus, Pro oder Business nötig).');
      this.#store({ hostId: before.hostId, clientId, ...id, accessToken: t.access_token, refreshToken: t.refresh_token, idToken: t.id_token, expiresAt: Date.now() + (t.expires_in ?? 3600) * 1000, scopes });
      this.#models = null;
    } finally { server.close(); server.closeAllConnections(); }
  }

  /** The token came straight from the issuer over TLS, so checking its claims is sufficient (OIDC Core 3.1.3.7). */
  #identity(idToken: string | undefined, clientId: string, nonce: string) {
    const claims = JSON.parse(Buffer.from(idToken?.split('.')[1] ?? 'e30', 'base64url').toString()) as Record<string, unknown>;
    const aud = Array.isArray(claims['aud']) ? claims['aud'] : [claims['aud']];
    if (claims['iss'] !== (this.#opts.issuer ?? ISSUER) || !aud.includes(clientId) || claims['nonce'] !== nonce || !(Number(claims['exp']) * 1000 > Date.now())) {
      throw new AiError('login', 'Die ChatGPT-Identität konnte nicht geprüft werden.');
    }
    return { sub: String(claims['sub']), email: claims['email'] as string | undefined, name: claims['name'] as string | undefined };
  }

  /** Refresh tokens are single-use, so concurrent requests share one refresh. */
  #accessToken(force = false): Promise<string> {
    const s = this.#session();
    if (!s.accessToken) return Promise.reject(new AiError('login', 'Nicht bei ChatGPT angemeldet.'));
    if (!force && (s.expiresAt ?? 0) > Date.now() + 5 * 60_000) return Promise.resolve(s.accessToken);
    this.#refreshing ??= (async () => {
      if (!s.refreshToken || !s.clientId) throw new AiError('login', 'Die ChatGPT-Anmeldung ist abgelaufen. Bitte neu anmelden.');
      try {
        const t = await this.#token({ grant_type: 'refresh_token', client_id: s.clientId, refresh_token: s.refreshToken, resource: RESOURCE });
        if (!t.access_token) throw new AiError('login', 'Die ChatGPT-Anmeldung ist abgelaufen. Bitte neu anmelden.');
        this.#store({ ...s, accessToken: t.access_token, refreshToken: t.refresh_token ?? s.refreshToken, expiresAt: Date.now() + (t.expires_in ?? 3600) * 1000 });
        return t.access_token;
      } catch (e) {
        if (e instanceof AiError && e.kind === 'login') { this.#store({ hostId: s.hostId, clientId: s.clientId, email: s.email, name: s.name, sub: s.sub, idToken: s.idToken }); this.#lastError = e.message; }
        throw e;
      }
    })().finally(() => { this.#refreshing = null; });
    return this.#refreshing;
  }

  async logout() {
    this.#login?.abort();
    const s = this.#session();
    this.#store({ hostId: s.hostId, clientId: s.clientId, email: s.email, sub: s.sub });
    this.#models = null; this.#lastError = null;
    if (!s.refreshToken || !s.clientId) return;
    const { revocation_endpoint } = await this.#discover().catch(() => ({ revocation_endpoint: undefined }));
    if (revocation_endpoint) await fetch(revocation_endpoint, {
      method: 'POST', body: new URLSearchParams({ token: s.refreshToken, token_type_hint: 'refresh_token', client_id: s.clientId }), signal: AbortSignal.timeout(10_000),
    }).catch(() => {});
  }

  async connection(): Promise<AiConnection> {
    const s = this.#session();
    const base = { provider: 'chatgpt' as const, account: s.email ?? s.name ?? null, plan: null, models: [] };
    if (this.#login) return { ...base, state: 'connecting', error: null };
    if (!s.accessToken) return { ...base, state: 'disconnected', error: this.#lastError };
    try { return { ...base, state: 'connected', error: null, models: await this.#listModels() }; }
    catch (e) { return { ...base, state: e instanceof AiError && e.kind === 'login' ? 'disconnected' : 'connected', error: (e as Error).message }; }
  }

  async #listModels() {
    if (this.#models && Date.now() - this.#models.at < 3_600_000) return this.#models.list;
    const r = await fetch(`${this.#opts.apiBase ?? RESOURCE}/models`, { headers: { authorization: `Bearer ${await this.#accessToken()}` }, redirect: 'error', signal: AbortSignal.timeout(20_000) })
      .catch((e: unknown) => { throw e instanceof AiError ? e : new AiError('retry', 'ChatGPT ist nicht erreichbar.'); });
    if (!r.ok) throw apiError(r.status, (await r.json().catch(() => null) as { error?: { code?: string } } | null)?.error?.code);
    const d = await r.json() as { models?: { slug: string; display_name: string; visibility?: string }[] };
    const list = (d.models ?? []).filter((m) => m.visibility === 'list').map((m) => ({ id: m.slug, name: m.display_name }));
    this.#models = { at: Date.now(), list };
    return list;
  }

  async run<T>(req: AiRequest<T>): Promise<AiResult<T>> {
    const chosen = this.#settings.get().chatgptModel;
    const model = chosen || (await this.#listModels())[0]?.id;
    if (!model) throw new AiError('fatal', 'Dein ChatGPT-Plan bietet dieser App derzeit kein Modell an.');
    for (;;) {
      const useTools = !!req.tools?.length && !this.#unsupported.has('tools');
      const useFormat = !this.#unsupported.has('format');
      try { return await this.#converse(req, model, useTools, useFormat); }
      catch (e) {
        // Plan usage supports fewer features than the full platform. Drop them one by one:
        // the prompt already contains the knowledge excerpts and describes the JSON format.
        if (!(e instanceof OpenAI.APIError) || !isCapabilityError(e)) throw e instanceof OpenAI.APIError ? apiError(e.status, e.code ?? undefined) : e;
        const aboutFormat = /^text/.test(e.param ?? '');
        if (useFormat && (aboutFormat || !useTools)) this.#unsupported.add('format');
        else if (useTools && !aboutFormat) this.#unsupported.add('tools');
        else throw apiError(e.status, e.code ?? undefined);
      }
    }
  }

  async #converse<T>(req: AiRequest<T>, model: string, useTools: boolean, useFormat: boolean): Promise<AiResult<T>> {
    const input: OpenAI.Responses.ResponseInput = [{ role: 'user', content: req.user }];
    const tools = useTools ? req.tools! : [];
    const sources: AiSource[] = [];
    let tokensIn = 0, tokensOut = 0, refreshed = false;
    for (let round = 0; ; round++) {
      let result;
      try { result = await this.#request({
        model, instructions: req.system, input, store: false, stream: true,
        ...(useFormat ? { text: { format: { type: 'json_schema' as const, name: 'antwort', schema: req.schema, strict: true } } } : {}),
        ...(tools.length ? {
          // Plan usage accepts functions only inside a namespace.
          tools: [{
            type: 'namespace' as const, name: 'wissen', description: 'Nachschlagen in den Wissensquellen der Person.',
            tools: tools.map((t) => ({ type: 'function' as const, name: t.name, description: t.description, parameters: t.schema, strict: false })),
          }],
          tool_choice: round >= MAX_ROUNDS ? 'none' as const : 'auto' as const,
          include: ['reasoning.encrypted_content' as const],
        } : {}),
      }, refreshed); }
      catch (e) {
        if (e instanceof OpenAI.AuthenticationError && !refreshed) { refreshed = true; await this.#accessToken(true); round--; continue; }
        throw e;
      }
      tokensIn += result.tokensIn; tokensOut += result.tokensOut;
      const calls = result.items.filter((i) => i.type === 'function_call');
      if (!calls.length) return { value: parseAnswer(result.text, req.validate), model, sources, tokensIn, tokensOut };
      if (round > MAX_ROUNDS) throw new AiError('retry', 'Die KI hat die Recherche nicht abgeschlossen.');
      input.push(...result.items as OpenAI.Responses.ResponseInput);
      for (const call of calls) {
        let output: string;
        try {
          const tool = tools.find((t) => t.name === call.name);
          if (!tool) throw new Error('Unbekanntes Werkzeug.');
          const r = await tool.run(JSON.parse(call.arguments || '{}'));
          sources.push(...r.sources);
          output = r.text;
        } catch (e) { output = `Fehler: ${(e as Error).message}`; }
        input.push({ type: 'function_call_output', call_id: call.call_id, output });
      }
    }
  }

  async #request(body: OpenAI.Responses.ResponseCreateParamsStreaming, afterRefresh: boolean) {
    const client = new OpenAI({
      apiKey: await this.#accessToken(), baseURL: this.#opts.apiBase ?? RESOURCE, organization: null, project: null,
      maxRetries: afterRefresh ? 0 : 1, logLevel: 'off', timeout: 120_000, fetchOptions: { redirect: 'error' },
    });
    const items: OpenAI.Responses.ResponseOutputItem[] = [];
    let text = '', done = false, tokensIn = 0, tokensOut = 0;
    const stream = await client.responses.create(body, { signal: AbortSignal.timeout(300_000) })
      .catch((e: unknown) => { throw e instanceof OpenAI.APIConnectionError || !(e instanceof OpenAI.APIError) ? new AiError('retry', 'ChatGPT ist nicht erreichbar.') : e; });
    for await (const ev of stream) {
      if (ev.type === 'response.output_text.delta') text += ev.delta;
      else if (ev.type === 'response.output_item.done') items.push(ev.item);
      else if (ev.type === 'response.completed') { done = true; tokensIn = ev.response.usage?.input_tokens ?? 0; tokensOut = ev.response.usage?.output_tokens ?? 0; }
      else if (ev.type === 'response.failed') throw apiError(undefined, ev.response.error?.code);
      else if (ev.type === 'error') throw apiError(undefined, ev.code ?? undefined);
      else if (ev.type === 'response.incomplete') throw new AiError('retry', 'ChatGPT hat die Antwort vorzeitig beendet.');
    }
    if (!done) throw new AiError('retry', 'Die Verbindung zu ChatGPT wurde unterbrochen.');
    return { items, text, tokensIn, tokensOut };
  }
}

function isCapabilityError(e: InstanceType<typeof OpenAI.APIError>) {
  return e.code === 'subscription_sharing_unsupported_capability' || (e.status === 400 && /^(tools|text|include|tool_choice)/.test(e.param ?? ''));
}

function apiError(status: number | undefined, code: string | undefined): AiError {
  if (/usage_limit|rate_limit/.test(code ?? '') && /subscription|usage/.test(code ?? '')) return new AiError('limit', 'Das ChatGPT-Nutzungslimit für diese App ist erreicht. Es lässt sich in den ChatGPT-Einstellungen unter „Usage“ anpassen.');
  if (/not_eligible/.test(code ?? '')) return new AiError('fatal', 'Dieses ChatGPT-Konto kann seinen Plan nicht mit Apps teilen.');
  if (/client_not_enabled/.test(code ?? '')) return new AiError('fatal', 'ChatLook ist bei OpenAI noch nicht für die Plan-Nutzung freigeschaltet.');
  if (code === 'model_not_found') return new AiError('fatal', 'Das gewählte ChatGPT-Modell ist nicht verfügbar. Bitte in den Einstellungen ein anderes wählen.');
  if (status === 401) return new AiError('login', 'Die ChatGPT-Anmeldung ist abgelaufen. Bitte neu anmelden.');
  if (status === 403) return new AiError('fatal', 'ChatGPT hat die Anfrage nicht erlaubt.');
  if (status === undefined || status === 429 || status >= 500 || /unavailable/.test(code ?? '')) return new AiError('retry', 'ChatGPT ist gerade überlastet.');
  return new AiError('fatal', `ChatGPT hat die Anfrage abgelehnt${code ? ` (${code})` : ''}.`);
}
