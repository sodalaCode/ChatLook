// POX autodiscover: finds the EWS address for a mail address. HTTPS only; the plain HTTP redirect
// and DNS SRV steps of the protocol are left out because neither can be trusted without asking the user.
import { AuthError } from '../types.ts';
import { EwsHttp } from './http.ts';
import { el, find, parseXml, textAt, type XmlNode } from './xml.ts';

const TIMEOUT = 15_000;
const MAX_REDIRECTS = 5;
const RESPONSE_SCHEMA = 'http://schemas.microsoft.com/exchange/autodiscover/outlook/responseschema/2006a';

const isHttps = (url: string) => URL.canParse(url) && new URL(url).protocol === 'https:';

type Answer = { url: string } | { redirectUrl: string } | { redirectEmail: string } | null;

export async function askServer(url: string, email: string, username: string, password: string): Promise<Answer> {
  const http = new EwsHttp({ url, username, password, timeoutMs: TIMEOUT, singleAttempt: true });
  try {
    const body = '<?xml version="1.0" encoding="utf-8"?>' + el('Autodiscover',
      { xmlns: 'http://schemas.microsoft.com/exchange/autodiscover/outlook/requestschema/2006' },
      el('Request', null, el('EMailAddress', null, email), el('AcceptableResponseSchema', null, RESPONSE_SCHEMA))).xml;
    const res = await http.request({ body, idempotent: true });
    if (res.status >= 300 && res.status < 400) {
      const target = res.headers.location && URL.canParse(res.headers.location, url) ? new URL(res.headers.location, url).href : '';
      return target ? { redirectUrl: target } : null;
    }
    return res.status === 200 ? read(parseXml(res.body.toString('utf8'))) : null;
  } finally { http.close(); }
}

function read(root: XmlNode): Answer {
  const account = find(root, 'Response', 'Account');
  const action = textAt(account, 'Action').trim();
  if (action === 'redirectAddr') return { redirectEmail: textAt(account, 'RedirectAddr').trim() };
  if (action === 'redirectUrl') return { redirectUrl: textAt(account, 'RedirectUrl').trim() };
  const protocols = account?.children.filter((c) => c.name === 'Protocol') ?? [];
  // EXPR is the address for the outside world, EXCH the one inside the company network.
  for (const type of ['EXPR', 'EXCH', 'WEB']) {
    for (const p of protocols) {
      const url = textAt(p, 'Type') === type ? (textAt(p, 'EwsUrl') || textAt(p, 'ASUrl')).trim() : '';
      if (isHttps(url)) return { url };
    }
  }
  return null;
}

/** Returns null if nothing was found; throws AuthError if the only server that answered rejected the credentials. */
export async function discoverEwsUrl(email: string, username: string, password: string, ask = askServer): Promise<string | null> {
  let rejected: AuthError | null = null;
  const tried = new Set<string>();
  const queue: string[] = [];
  let address = email.trim();
  const enqueue = () => {
    const domain = address.slice(address.lastIndexOf('@') + 1);
    if (/^[a-z0-9.-]+$/i.test(domain)) queue.push(`https://autodiscover.${domain}/autodiscover/autodiscover.xml`, `https://${domain}/autodiscover/autodiscover.xml`);
  };
  enqueue();
  for (let redirects = 0; queue.length;) {
    const url = queue.shift()!;
    const key = `${url} ${address}`;
    if (tried.has(key) || !isHttps(url)) continue;
    tried.add(key);
    let answer: Answer = null;
    try {
      answer = await ask(url, address, username, password);
    } catch (e) {
      if (e instanceof AuthError) rejected = e;
    }
    if (!answer) continue;
    if ('url' in answer) return answer.url;
    if (++redirects > MAX_REDIRECTS) break;
    if ('redirectUrl' in answer) queue.unshift(answer.redirectUrl);
    else if (answer.redirectEmail.includes('@')) {
      address = answer.redirectEmail;
      queue.length = 0;
      enqueue();
    }
  }
  if (rejected) throw rejected;
  return null;
}
