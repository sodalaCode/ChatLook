// Sign-in with Microsoft and Google: authorization code flow with PKCE for a desktop app (RFC 8252).
import { createHash, randomBytes } from 'node:crypto';
import { AuthError } from './providers/types.ts';

export type OAuthVendor = 'microsoft' | 'google';
export interface OAuthClient {
  vendor: OAuthVendor; clientId: string; clientSecret?: string;
  /** Microsoft only; default "common" (work, school and personal accounts). */
  tenant?: string;
  /** For tests. */
  endpoints?: { authorize: string; token: string };
}
export interface OAuthTokens { accessToken: string; refreshToken: string; expiresAt: number }

const SCOPES: Record<OAuthVendor, string> = {
  microsoft: 'openid profile email offline_access User.Read Mail.ReadWrite Mail.Send MailboxSettings.ReadWrite Calendars.ReadWrite Contacts.ReadWrite Tasks.ReadWrite',
  google: 'openid email profile https://mail.google.com/',
};
const NAMES: Record<OAuthVendor, string> = { microsoft: 'Microsoft', google: 'Google' };
const EARLY = 5 * 60_000;

function endpoints(client: OAuthClient): { authorize: string; token: string } {
  if (client.endpoints) return client.endpoints;
  if (client.vendor === 'google') return { authorize: 'https://accounts.google.com/o/oauth2/v2/auth', token: 'https://oauth2.googleapis.com/token' };
  const base = `https://login.microsoftonline.com/${encodeURIComponent(client.tenant?.trim() || 'common')}/oauth2/v2.0`;
  return { authorize: `${base}/authorize`, token: `${base}/token` };
}

export function beginAuth(client: OAuthClient, redirectUri: string, loginHint?: string): { url: string; state: string; verifier: string } {
  const verifier = randomBytes(32).toString('base64url');
  const state = randomBytes(24).toString('base64url');
  const url = new URL(endpoints(client).authorize);
  const params: Record<string, string> = {
    client_id: client.clientId, response_type: 'code', redirect_uri: redirectUri, scope: SCOPES[client.vendor], state,
    code_challenge: createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256',
    ...(client.vendor === 'microsoft' ? { response_mode: 'query', prompt: 'select_account' } : { access_type: 'offline', prompt: 'consent' }),
    ...(loginHint && { login_hint: loginHint }),
  };
  for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
  return { url: url.href, state, verifier };
}

interface TokenResponse { access_token: string; refresh_token?: string; expires_in?: number; id_token?: string; scope?: string }

async function requestToken(client: OAuthClient, params: Record<string, string>): Promise<TokenResponse> {
  const body = new URLSearchParams({ client_id: client.clientId, ...(client.clientSecret && { client_secret: client.clientSecret }), ...params });
  const name = NAMES[client.vendor];
  let status: number; let json: any;
  try {
    const res = await fetch(endpoints(client).token, { method: 'POST', body, headers: { accept: 'application/json' }, signal: AbortSignal.timeout(30_000) });
    status = res.status;
    json = await res.json().catch(() => null);
  } catch {
    throw new Error(`Der Anmeldedienst von ${name} ist nicht erreichbar.`);
  }
  if (status === 200 && typeof json?.access_token === 'string') return json;

  // The description may name the account; only Microsoft's error number is safe and useful.
  const code = typeof json?.error === 'string' && /^\w{1,60}$/.test(json.error) ? json.error : '';
  const detail = [code, /AADSTS\d+/.exec(json?.error_description ?? '')?.[0]].filter(Boolean).join(', ') || `HTTP ${status}`;
  if (/^(invalid_grant|interaction_required|consent_required|login_required)$/.test(code)) {
    throw new AuthError(`Die Anmeldung bei ${name} ist abgelaufen oder wurde widerrufen. Bitte neu anmelden. (${detail})`);
  }
  if (/^(invalid_client|unauthorized_client|invalid_scope)$/.test(code)) {
    throw new AuthError(`${name} akzeptiert die App-Registrierung nicht. Bitte Client-ID${client.vendor === 'google' ? ', Client-Secret' : ''} und Berechtigungen prüfen. (${detail})`);
  }
  throw new Error(`Der Anmeldedienst von ${name} meldet einen Fehler (${detail}).`);
}

const expiry = (t: TokenResponse) => Date.now() + (Number(t.expires_in) || 3600) * 1000;

/** The id_token comes straight from the token endpoint over TLS, so its signature need not be checked (OpenID Connect Core 3.1.3.7). */
function identity(idToken: string | undefined): Record<string, unknown> {
  try { return JSON.parse(Buffer.from(idToken!.split('.')[1]!, 'base64url').toString('utf8')); } catch { return {}; }
}

export async function finishAuth(client: OAuthClient, redirectUri: string, code: string, verifier: string): Promise<{ tokens: OAuthTokens; email: string; name: string }> {
  const t = await requestToken(client, { grant_type: 'authorization_code', code, redirect_uri: redirectUri, code_verifier: verifier });
  const name = NAMES[client.vendor];
  if (!t.refresh_token) throw new Error(`${name} hat keinen dauerhaften Zugriff gewährt. Bitte die Anmeldung wiederholen und allen Berechtigungen zustimmen.`);
  // Google lets people untick single permissions.
  if (client.vendor === 'google' && t.scope && !t.scope.includes('https://mail.google.com/')) {
    throw new Error('Der Zugriff auf Gmail wurde nicht erlaubt. Bitte die Anmeldung wiederholen und das Häkchen bei Gmail setzen.');
  }
  const claims = identity(t.id_token);
  const email = [claims.email, client.vendor === 'microsoft' ? claims.preferred_username : undefined]
    .find((v): v is string => typeof v === 'string' && v.includes('@'));
  if (!email) throw new Error(`${name} hat keine E-Mail-Adresse zu diesem Konto übermittelt.`);
  return {
    tokens: { accessToken: t.access_token, refreshToken: t.refresh_token, expiresAt: expiry(t) },
    email, name: typeof claims.name === 'string' ? claims.name : '',
  };
}

/** Hands out valid access tokens and renews them ahead of time; parallel callers share one renewal. */
export function createTokenSource(client: OAuthClient, tokens: OAuthTokens, onUpdate: (t: OAuthTokens) => void): (forceRefresh?: boolean) => Promise<string> {
  let current = tokens;
  let running: Promise<string> | null = null;

  async function refresh(): Promise<string> {
    const params: Record<string, string> = { grant_type: 'refresh_token', refresh_token: current.refreshToken };
    if (client.vendor === 'microsoft') params.scope = SCOPES.microsoft;
    const t = await requestToken(client, params);
    current = { accessToken: t.access_token, refreshToken: t.refresh_token || current.refreshToken, expiresAt: expiry(t) };
    onUpdate(current);
    return current.accessToken;
  }

  return async (forceRefresh = false) => {
    const left = current.expiresAt - Date.now();
    if (!forceRefresh && left > EARLY) return current.accessToken;
    running ??= refresh().finally(() => { running = null; });
    try {
      return await running;
    } catch (error) {
      // A short outage of the sign-in service does not matter while the old token still works.
      if (!forceRefresh && left > 30_000 && !(error instanceof AuthError)) return current.accessToken;
      throw error;
    }
  };
}
