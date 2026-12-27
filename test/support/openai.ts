import { createHash } from 'node:crypto';
import { createServer, type IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';

const read = async (req: IncomingMessage) => { let s = ''; for await (const c of req) s += c; return s; };
type Answer = { json: unknown } | { call: { name: string; args: unknown } } | { status: number; code: string; param?: string };

/** Stand-in for auth.openai.com and api.openai.com, following the published sign-in flow. */
export async function fakeOpenAi(answer: (body: any, round: number) => Answer) {
  const authorize: URLSearchParams[] = [];
  let planScope = true, refusal: Record<string, string> | null = null;
  const requests: any[] = [], tokens: URLSearchParams[] = [];
  const codes = new Map<string, { challenge: string; nonce: string; redirect: string }>();
  let access = 0, valid = '';
  const jwt = (claims: object) => `e30.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.x`;
  const server = createServer((req, res) => void (async () => {
    const url = new URL(req.url!, base);
    const json = (status: number, body: unknown) => { res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body)); };
    if (url.pathname === '/.well-known/openid-configuration') return json(200, { issuer: base, authorization_endpoint: `${base}/authorize`, token_endpoint: `${base}/token` });
    if (url.pathname === '/authorize') {
      const q = url.searchParams; authorize.push(q);
      codes.set('c1', { challenge: q.get('code_challenge')!, nonce: q.get('nonce')!, redirect: q.get('redirect_uri')! });
      const to = new URL(q.get('redirect_uri')!);
      if (refusal) { to.search = new URLSearchParams({ ...refusal, state: q.get('state')! }).toString(); return void res.writeHead(302, { location: to.href }).end(); }
      to.search = new URLSearchParams({ code: 'c1', state: q.get('state')!, client_id: 'app_issued' }).toString();
      return void res.writeHead(302, { location: to.href }).end();
    }
    if (url.pathname === '/token') {
      const b = new URLSearchParams(await read(req)); tokens.push(b);
      const c = codes.get(b.get('code') ?? '');
      if (b.get('grant_type') === 'authorization_code' && (!c || c.redirect !== b.get('redirect_uri') || createHash('sha256').update(b.get('code_verifier')!).digest('base64url') !== c.challenge)) return json(400, { error: 'invalid_grant' });
      if (b.get('grant_type') === 'refresh_token' && b.get('refresh_token') !== `r${access}`) return json(400, { error: 'invalid_grant' });
      valid = `a${++access}`;
      return json(200, {
        access_token: valid, refresh_token: `r${access}`, expires_in: 3600, scope: `openid email${planScope ? ' chatgpt.tokens.use.direct' : ''}`,
        id_token: jwt({ iss: base, aud: 'app_issued', nonce: c?.nonce, sub: 'u1', email: 'anna@chat.test', exp: Date.now() / 1000 + 600 }),
      });
    }
    if (req.headers.authorization !== `Bearer ${valid}`) return json(401, { error: { code: 'invalid_token', message: 'x' } });
    if (url.pathname === '/v1/models') return json(200, { models: [{ slug: 'gpt-test', display_name: 'GPT Test', visibility: 'list' }, { slug: 'internal', display_name: 'x', visibility: 'hide' }] });
    if (url.pathname !== '/v1/responses') return json(404, {});
    const body = JSON.parse(await read(req)); requests.push(body);
    if (body.store !== false || body.stream !== true || !Array.isArray(body.input) || (body.tools ?? []).some((t: any) => t.type !== 'namespace')) return json(400, { error: { code: 'subscription_sharing_unsupported_capability', message: 'x', param: 'tools' } });
    const a = answer(body, requests.length);
    if ('status' in a) return json(a.status, { error: { code: a.code, message: 'no', param: a.param } });
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const ev = (type: string, data: object) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
    if ('call' in a) ev('response.output_item.done', { item: { type: 'function_call', call_id: 'k1', namespace: 'knowledge', name: a.call.name, arguments: JSON.stringify(a.call.args) } });
    else ev('response.output_text.delta', { delta: JSON.stringify(a.json) });
    ev('response.completed', { response: { usage: { input_tokens: 10, output_tokens: 5 } } });
    res.end();
  })());
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { base, requests, tokens, authorize, decline: (v: boolean) => { planScope = !v; }, refuse: (r: Record<string, string> | null) => { refusal = r; }, invalidate: () => { valid = 'revoked'; }, close: () => { server.closeAllConnections(); server.close(); } };
}
