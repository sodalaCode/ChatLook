import test, { after, before, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { beginAuth, createTokenSource, finishAuth, type OAuthClient, type OAuthTokens } from '../server/oauth.ts';
import { AuthError } from '../server/providers/types.ts';

let server: Server; let base = '';
let calls: URLSearchParams[] = [];
let answer: (form: URLSearchParams) => { status: number; body: unknown } | 'drop';

before(async () => {
  server = createServer(async (req, res) => {
    let text = ''; for await (const chunk of req) text += chunk;
    const form = new URLSearchParams(text);
    calls.push(form);
    await new Promise((r) => setTimeout(r, 20));
    const a = answer(form);
    if (a === 'drop') { res.destroy(); return; }
    res.writeHead(a.status, { 'content-type': 'application/json' }).end(JSON.stringify(a.body));
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(() => { server.closeAllConnections(); server.close(); });
beforeEach(() => { calls = []; });

const client = (over: Partial<OAuthClient> = {}): OAuthClient =>
  ({ vendor: 'microsoft', clientId: 'app-1', endpoints: { authorize: `${base}/authorize`, token: `${base}/token` }, ...over });
const idToken = (claims: object) => `x.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.y`;
const redirect = 'http://localhost:4711/oauth';

test('default endpoints, scopes and prompts per vendor', () => {
  const ms = new URL(beginAuth({ vendor: 'microsoft', clientId: 'c' }, redirect, 'a@b.de').url);
  assert.equal(ms.origin + ms.pathname, 'https://login.microsoftonline.com/common/oauth2/v2.0/authorize');
  assert.equal(ms.searchParams.get('prompt'), 'select_account');
  assert.equal(ms.searchParams.get('login_hint'), 'a@b.de');
  for (const s of ['offline_access', 'Mail.ReadWrite', 'Mail.Send', 'MailboxSettings.ReadWrite', 'Calendars.ReadWrite', 'Contacts.ReadWrite', 'Tasks.ReadWrite']) {
    assert.ok(ms.searchParams.get('scope')!.split(' ').includes(s), s);
  }
  assert.match(beginAuth({ vendor: 'microsoft', clientId: 'c', tenant: 'contoso.de' }, redirect).url, /microsoftonline\.com\/contoso\.de\//);
  const google = new URL(beginAuth({ vendor: 'google', clientId: 'c' }, redirect).url).searchParams;
  assert.equal(google.get('access_type'), 'offline');
  assert.equal(google.get('prompt'), 'consent');
  assert.equal(google.get('scope'), 'openid email profile https://mail.google.com/');
});

test('the code is exchanged with a verifier that matches the PKCE challenge', async () => {
  const c = client();
  const auth = beginAuth(c, redirect);
  const params = new URL(auth.url).searchParams;
  assert.equal(params.get('state'), auth.state);
  assert.equal(params.get('code_challenge_method'), 'S256');
  answer = (form) => {
    const challenge = createHash('sha256').update(form.get('code_verifier')!).digest('base64url');
    if (challenge !== params.get('code_challenge') || form.get('redirect_uri') !== params.get('redirect_uri')) return { status: 400, body: { error: 'invalid_grant' } };
    return { status: 200, body: { access_token: 'A', refresh_token: 'R', expires_in: 3600, id_token: idToken({ preferred_username: 'upn@company.example', email: 'jörg@company.example', name: 'Jörg' }) } };
  };
  const result = await finishAuth(c, redirect, 'code', auth.verifier);
  assert.equal(result.email, 'jörg@company.example');
  assert.equal(result.name, 'Jörg');
  assert.equal(result.tokens.refreshToken, 'R');
  assert.ok(Math.abs(result.tokens.expiresAt - Date.now() - 3_600_000) < 5000);
  assert.equal(calls[0]!.has('client_secret'), false);
  await assert.rejects(finishAuth(c, redirect, 'code', 'wrong'), AuthError);
});

test('Microsoft falls back to preferred_username; Google sends its secret and must grant Gmail', async () => {
  answer = () => ({ status: 200, body: { access_token: 'A', refresh_token: 'R', id_token: idToken({ preferred_username: 'upn@company.example' }) } });
  assert.equal((await finishAuth(client(), redirect, 'c', 'v')).email, 'upn@company.example');
  const google = client({ vendor: 'google', clientSecret: 'S' });
  answer = () => ({ status: 200, body: { access_token: 'A', refresh_token: 'R', scope: 'openid https://mail.google.com/', id_token: idToken({ email: 'x@gmail.com' }) } });
  assert.equal((await finishAuth(google, redirect, 'c', 'v')).email, 'x@gmail.com');
  assert.equal(calls.at(-1)!.get('client_secret'), 'S');
  answer = () => ({ status: 200, body: { access_token: 'A', refresh_token: 'R', scope: 'openid', id_token: idToken({ email: 'x@gmail.com' }) } });
  await assert.rejects(finishAuth(google, redirect, 'c', 'v'), /Gmail/);
});

test('one refresh serves all callers, and the old refresh token survives if none comes back', async () => {
  const updates: OAuthTokens[] = [];
  let n = 0;
  answer = () => ({ status: 200, body: { access_token: `A${++n}`, expires_in: 3600 } });
  const get = createTokenSource(client(), { accessToken: 'old', refreshToken: 'R', expiresAt: Date.now() + 60_000 }, (t) => updates.push(t));
  assert.deepEqual(await Promise.all([get(), get(), get(true)]), ['A1', 'A1', 'A1']);
  assert.equal(calls.length, 1);
  assert.equal(updates[0]!.refreshToken, 'R');
  assert.equal(await get(), 'A1');
  assert.equal(calls.length, 1);
  assert.equal(await get(true), 'A2');
});

test('revoked access is an AuthError without details; outages are ordinary errors', async () => {
  const get = createTokenSource(client(), { accessToken: 'old', refreshToken: 's3cret', expiresAt: 0 }, () => {});
  answer = () => ({ status: 400, body: { error: 'invalid_grant', error_description: 'AADSTS700082: The refresh token of jörg@company.example has expired' } });
  await assert.rejects(get(), (e: Error) => e instanceof AuthError && /sign in again/.test(e.message) && /AADSTS700082/.test(e.message) && !/company|s3cret/.test(e.message));
  answer = () => ({ status: 400, body: { error: 'interaction_required' } });
  await assert.rejects(get(), AuthError);
  answer = () => ({ status: 503, body: {} });
  await assert.rejects(get(), (e: Error) => !(e instanceof AuthError) && /503/.test(e.message));
  answer = () => 'drop';
  await assert.rejects(get(), (e: Error) => !(e instanceof AuthError) && /cannot be reached/.test(e.message));
  // Still valid for a minute: the outage goes unnoticed.
  const soon = createTokenSource(client(), { accessToken: 'old', refreshToken: 'R', expiresAt: Date.now() + 60_000 }, () => {});
  assert.equal(await soon(), 'old');
});
