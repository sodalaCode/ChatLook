// S/MIME: signing, checking, encrypting and decrypting mail (RFC 8551, CMS RFC 5652).
// The desktop app runs on BoringSSL, which has no CMS and refuses PKCS#1 v1.5 decryption, so the structures are read and written here.
import { constants, createCipheriv, createDecipheriv, createHash, createPrivateKey, privateDecrypt, publicEncrypt, randomBytes, sign as signData, verify as verifyData, X509Certificate } from 'node:crypto';
import tls from 'node:tls';
import forge from 'node-forge';
import { t } from '../../shared/i18n.ts';

const { asn1 } = forge, { Class, Type } = asn1;
type Node = forge.asn1.Asn1;
const OID = {
  data: '1.2.840.113549.1.7.1', signed: '1.2.840.113549.1.7.2', enveloped: '1.2.840.113549.1.7.3', authEnveloped: '1.2.840.113549.1.9.16.1.23',
  contentType: '1.2.840.113549.1.9.3', messageDigest: '1.2.840.113549.1.9.4', signingTime: '1.2.840.113549.1.9.5', capabilities: '1.2.840.113549.1.9.15',
  sha256: '2.16.840.1.101.3.4.2.1', rsa: '1.2.840.113549.1.1.1', oaep: '1.2.840.113549.1.1.7', pss: '1.2.840.113549.1.1.10', ecdsa256: '1.2.840.10045.4.3.2', aes256: '2.16.840.1.101.3.4.1.42', aes128: '2.16.840.1.101.3.4.1.2',
};
/** SHA-1 and MD5 can be forged and therefore count as broken. */
const HASHES: Record<string, string> = { [OID.sha256]: 'sha256', '2.16.840.1.101.3.4.2.2': 'sha384', '2.16.840.1.101.3.4.2.3': 'sha512' };
const CIPHERS: Record<string, string> = {
  [OID.aes128]: 'aes-128-cbc', '2.16.840.1.101.3.4.1.22': 'aes-192-cbc', [OID.aes256]: 'aes-256-cbc', '1.2.840.113549.3.7': 'des-ede3-cbc',
  '2.16.840.1.101.3.4.1.6': 'aes-128-gcm', '2.16.840.1.101.3.4.1.26': 'aes-192-gcm', '2.16.840.1.101.3.4.1.46': 'aes-256-gcm',
};

export interface Identity { cert: X509Certificate; key: string; chain: X509Certificate[] }
/** Someone else's certificate, and the addresses it was trusted for; none means all it contains. */
export interface Known { cert: X509Certificate; addresses: string[] }
export const worksFor = (k: Known, address: string) => !k.addresses.length || k.addresses.includes(address.toLowerCase());
export interface Signature {
  /** changed: the content is not what was signed. unknown: intact, but nobody ChatLook trusts vouches for the certificate. other: signed by someone else than the sender. */
  state: 'valid' | 'unknown' | 'other' | 'changed'; name: string; emails: string[]; issuer: string; reason: string; cert: X509Certificate | null;
}

// ---- ASN.1 ----
const read = (b: Buffer): Node => asn1.fromDer(forge.util.createBuffer(b.toString('latin1')), { strict: false, parseAllBytes: false, decodeBitStrings: false } as never);
const der = (n: Node) => Buffer.from(asn1.toDer(n).getBytes(), 'latin1');
const kids = (n: Node | undefined): Node[] => { if (!n || typeof n.value === 'string') throw new Error('Unexpected structure'); return n.value; };
const oid = (n: Node | undefined) => asn1.derToOid(n!.value as string);
/** Long content may come in pieces. */
const bytes = (n: Node): Buffer => (typeof n.value === 'string' ? Buffer.from(n.value, 'latin1') : Buffer.concat(n.value.map(bytes)));
const tagged = (list: Node[], n: number) => list.find((x) => x.tagClass === Class.CONTEXT_SPECIFIC && Number(x.type) === n);
const make = (type: number, value: string | Node[], cls = Class.UNIVERSAL) => asn1.create(cls, type as never, typeof value !== 'string', value as never);
const seq = (...v: Node[]) => make(Type.SEQUENCE, v), set = (...v: Node[]) => make(Type.SET, v), context = (n: number, v: Node[]) => make(n, v, Class.CONTEXT_SPECIFIC);
const id = (o: string) => make(Type.OID, asn1.oidToDer(o).getBytes()), int = (n: number) => make(Type.INTEGER, String.fromCharCode(n));
const octets = (b: Buffer) => make(Type.OCTETSTRING, b.toString('latin1')), nil = () => make(Type.NULL, '');

// ---- certificates ----
const fields = (cert: X509Certificate) => kids(kids(read(cert.raw))[0]);
function extension(cert: X509Certificate, which: string): Node | null {
  const all = tagged(fields(cert).slice(6), 3), ext = all && kids(kids(all)[0]).find((e) => oid(kids(e)[0]) === which);
  return ext ? read(bytes(kids(ext).at(-1)!)) : null;
}
function names(cert: X509Certificate): { issuer: Node; serial: Node; keyId: Buffer | null } {
  const tbs = fields(cert), at = tbs[0]!.tagClass === Class.CONTEXT_SPECIFIC ? 1 : 0, keyId = extension(cert, '2.5.29.14');
  return { serial: tbs[at]!, issuer: tbs[at + 2]!, keyId: keyId && bytes(keyId) };
}
/** Whether an authority may vouch for these addresses, with so many others between it and the certificate. */
function allowed(by: X509Certificate, emails: string[], between: number): boolean {
  const basic = extension(by, '2.5.29.19'), most = basic && kids(basic).find((n) => Number(n.type) === Type.INTEGER);
  if (most && between > Number.parseInt(bytes(most).toString('hex'), 16)) return false;
  const limits = extension(by, '2.5.29.30');
  if (!limits) return true;
  const list = (n: number) => { const l = tagged(kids(limits), n); return l ? kids(l).map((s) => kids(s)[0]!).filter((s) => Number(s.type) === 1).map((s) => bytes(s).toString('latin1').toLowerCase()) : []; };
  const [only, never] = [list(0), list(1)], fits = (email: string) => (rule: string) => (rule.includes('@') ? email === rule : rule[0] === '.' ? email.endsWith(rule) : email.endsWith(`@${rule}`));
  return emails.every((e) => (!only.length || only.some(fits(e))) && !never.some(fits(e)));
}
const field = (text: string, key: string) => new RegExp(`^${key}=(.*)$`, 'm').exec(text)?.[1] ?? '';
export function certificateInfo(cert: X509Certificate) {
  const alt = [...(cert.subjectAltName ?? '').matchAll(/(?:^|, )email:([^\s,"]+)/g)].map((m) => m[1]!.toLowerCase()), subject = cert.subject ?? '', by = cert.issuer ?? '';
  const emails = alt.length ? alt : [field(subject, 'emailAddress').toLowerCase()].filter(Boolean);
  return { emails, name: field(subject, 'CN') || emails[0] || '', issuer: field(by, 'O') || field(by, 'CN'), from: Date.parse(cert.validFrom), until: Date.parse(cert.validTo), fingerprint: cert.fingerprint256.replaceAll(':', '').toLowerCase() };
}
const within = (cert: X509Certificate, at: number) => Date.parse(cert.validFrom) <= at && at <= Date.parse(cert.validTo);

let roots: X509Certificate[] | undefined;
function systemRoots(): X509Certificate[] {
  if (roots) return roots;
  let pem: readonly string[] = tls.rootCertificates;
  try { pem = [...pem, ...tls.getCACertificates('system')]; } catch { /* not offered here */ }
  return (roots = [...new Set(pem)].flatMap((p) => { try { return [new X509Certificate(p)]; } catch { return []; } }));
}
const forMail = (cert: X509Certificate) => { const use = cert.keyUsage as string[] | undefined; return !use?.length || use.includes('1.3.6.1.5.5.7.3.4') || use.includes('2.5.29.37.0'); };
/** Whether a chain leads from the certificate to one that is trusted. A certificate in `people` vouches for nobody but itself, and only under the addresses the user agreed to. */
function trusted(leaf: X509Certificate, pool: X509Certificate[], own: X509Certificate[], people: Known[], sender: string, at: number): boolean {
  const same = (x: X509Certificate) => x.fingerprint256 === leaf.fingerprint256;
  if (own.some(same) || people.some((p) => same(p.cert) && worksFor(p, sender))) return true;
  if (!forMail(leaf)) return false;
  const { emails } = certificateInfo(leaf);
  let cert = leaf, depth = 0;
  const issued = (by: X509Certificate) => { try { return by.ca && cert.checkIssued(by) && cert.verify(by.publicKey) && allowed(by, emails, depth); } catch { return false; } };
  for (; depth < 8; depth++) {
    if ([...own, ...systemRoots()].some((r) => within(r, at) && (r.fingerprint256 === cert.fingerprint256 || issued(r)))) return true;
    const next = pool.find((p) => p.fingerprint256 !== cert.fingerprint256 && within(p, at) && forMail(p) && issued(p));
    if (!next) return false;
    cert = next;
  }
  return false;
}

/** Reads a .p12/.pfx file with a certificate and its private key. */
export function readPkcs12(file: Buffer, password: string): Identity {
  let p12: forge.pkcs12.Pkcs12Pfx;
  let structure: Node;
  try { structure = read(file); } catch { throw new Error(t('This is not a certificate file (.p12 or .pfx).')); }
  try { p12 = forge.pkcs12.pkcs12FromAsn1(structure, false, password); }
  catch (e) { throw new Error(/password|mac|decrypt/i.test((e as Error).message) ? t('The password of the certificate file is wrong.') : t('This is not a certificate file (.p12 or .pfx).')); }
  const { certBag, keyBag, pkcs8ShroudedKeyBag } = forge.pki.oids, bags = (type: string) => p12.getBags({ bagType: type })[type] ?? [];
  const certs = bags(certBag!).map((b) => new X509Certificate(der(b.cert ? forge.pki.certificateToAsn1(b.cert) : (b as unknown as { asn1: Node }).asn1)));
  for (const b of [...bags(pkcs8ShroudedKeyBag!), ...bags(keyBag!)]) {
    const raw = der(b.key ? forge.pki.wrapRsaPrivateKey(forge.pki.privateKeyToAsn1(b.key)) : (b as unknown as { asn1: Node }).asn1);
    const key = createPrivateKey({ key: raw, format: 'der', type: 'pkcs8' }), cert = certs.find((x) => x.checkPrivateKey(key));
    if (cert) return { cert, key: key.export({ format: 'pem', type: 'pkcs8' }) as string, chain: certs.filter((x) => x !== cert) };
  }
  throw new Error(t('The file contains no private key with a matching certificate.'));
}
/** Reads .cer, .crt, .pem and the certificates in .p7b. */
export function readCertificates(file: Buffer): X509Certificate[] {
  const pem = file.toString('latin1').match(/-----BEGIN CERTIFICATE-----[^-]+-----END CERTIFICATE-----/g);
  try {
    if (pem) return pem.map((p) => new X509Certificate(p));
    try { return [new X509Certificate(file)]; } catch { return certificatesIn(kids(kids(kids(read(file))[1])[0])); }
  } catch { throw new Error(t('No certificate was found in this file.')); }
}
const certificatesIn = (signedData: Node[]) => { const list = tagged(signedData, 0); return list ? kids(list).flatMap((x) => { try { return [new X509Certificate(der(x))]; } catch { return []; } }) : []; };

// ---- signatures ----
function sign(content: Buffer, me: Identity): Buffer {
  const { issuer, serial } = names(me.cert), attr = (o: string, value: Node) => seq(id(o), set(value)), key = createPrivateKey(me.key);
  const attributes = [
    attr(OID.contentType, id(OID.data)), attr(OID.signingTime, make(Type.UTCTIME, asn1.dateToUtcTime(new Date()))),
    attr(OID.messageDigest, octets(createHash('sha256').update(content).digest())), attr(OID.capabilities, seq(seq(id(OID.aes256)), seq(id(OID.aes128)))),
  ].map((n) => ({ n, raw: der(n) })).sort((a, b) => Buffer.compare(a.raw, b.raw)).map((x) => x.n);
  const signature = signData('sha256', der(set(...attributes)), key);
  const signer = seq(int(1), seq(issuer, serial), seq(id(OID.sha256), nil()), context(0, attributes), key.asymmetricKeyType === 'ec' ? seq(id(OID.ecdsa256)) : seq(id(OID.rsa), nil()), octets(signature));
  return der(seq(id(OID.signed), context(0, [seq(int(1), set(seq(id(OID.sha256), nil())), seq(id(OID.data)), context(0, [me.cert, ...me.chain].map((x) => read(x.raw))), set(signer))])));
}

function check(signedData: Node[], content: Buffer, sender: string, own: X509Certificate[], people: Known[]): Signature {
  const none = { name: '', emails: [], issuer: '', cert: null };
  const pool = certificatesIn(signedData), signer = kids(signedData.at(-1))[0];
  if (!signer) return { ...none, state: 'changed', reason: t('The signature is incomplete.') };
  const parts = kids(signer), attributes = parts[3]!.tagClass === Class.CONTEXT_SPECIFIC ? parts[3] : undefined, [algorithm, value] = parts.slice(attributes ? 4 : 3), who = parts[1]!;
  const cert = [...pool, ...own, ...people.map((p) => p.cert)].find((x) => {
    const n = names(x);
    return who.tagClass === Class.CONTEXT_SPECIFIC ? !!n.keyId?.equals(bytes(who)) : der(n.issuer).equals(der(kids(who)[0]!)) && der(n.serial).equals(der(kids(who)[1]!));
  });
  if (!cert) return { ...none, state: 'unknown', reason: t('The certificate of the signature is missing.') };
  const info = certificateInfo(cert), result = { name: info.name, emails: info.emails, issuer: info.issuer, cert };
  const hash = HASHES[oid(kids(parts[2])[0])];
  if (!hash) return { ...result, state: 'unknown', reason: t('The signature uses an outdated method.') };
  let signed = content, at = Date.now();
  const digest = (b: Buffer) => createHash(hash).update(b).digest();
  if (attributes) {
    const attr = (o: string) => { const a = kids(attributes).find((x) => oid(kids(x)[0]) === o); return a && kids(kids(a)[1])[0]; };
    const expected = attr(OID.messageDigest), time = attr(OID.signingTime);
    if (!expected || !digest(content).equals(bytes(expected))) return { ...result, state: 'changed', reason: t('The message was changed after signing.') };
    if (time) at = Math.min(at, (Number(time.type) === Type.UTCTIME ? asn1.utcTimeToDate(time.value as string) : asn1.generalizedTimeToDate(time.value as string)).getTime());
    signed = der(set(...kids(attributes)));
  }
  const pss = oid(kids(algorithm)[0]) === OID.pss;
  let good = false;
  try { good = verifyData(hash, signed, pss ? { key: cert.publicKey, padding: constants.RSA_PKCS1_PSS_PADDING, saltLength: constants.RSA_PSS_SALTLEN_AUTO } : cert.publicKey, bytes(value!)); } catch { /* does not fit the key */ }
  if (!good) return { ...result, state: 'changed', reason: t('The message was changed after signing.') };
  if (!within(cert, at)) return { ...result, state: 'unknown', reason: t('The certificate was not valid at the time of signing.') };
  if (!trusted(cert, pool, own, people, sender, at)) return { ...result, state: 'unknown', reason: t('ChatLook does not know who issued the certificate.') };
  if (!info.emails.includes(sender.toLowerCase())) return { ...result, state: 'other', reason: t('The certificate belongs to {email}, not to the sender.', { email: info.emails.join(', ') || info.name }) };
  return { ...result, state: 'valid', reason: '' };
}

// ---- encryption ----
export const canEncryptFor = (cert: X509Certificate) => cert.publicKey.asymmetricKeyType === 'rsa';
function encrypt(content: Buffer, to: X509Certificate[]): Buffer {
  const key = randomBytes(32), iv = randomBytes(16), cipher = createCipheriv('aes-256-cbc', key, iv), body = Buffer.concat([cipher.update(content), cipher.final()]);
  const recipients = to.map((cert) => { const n = names(cert); return seq(int(0), seq(n.issuer, n.serial), seq(id(OID.rsa), nil()), octets(publicEncrypt({ key: cert.publicKey, padding: constants.RSA_PKCS1_PADDING }, key))); });
  return der(seq(id(OID.enveloped), context(0, [seq(int(0), set(...recipients), seq(id(OID.data), seq(id(OID.aes256), octets(iv)), make(0, body.toString('latin1'), Class.CONTEXT_SPECIFIC)))])));
}
function decrypt(enveloped: Node[], authenticated: boolean, mine: Identity[]): Buffer {
  const at = enveloped.findIndex((n) => n.tagClass === Class.UNIVERSAL && Number(n.type) === Type.SET), [, algorithm, body] = kids(enveloped[at + 1]);
  const cipher = CIPHERS[oid(kids(algorithm)[0])];
  if (!cipher || !body) throw new Error(t('The message is encrypted with a method ChatLook does not support.'));
  let known = false;
  for (const recipient of kids(enveloped[at])) {
    if (recipient.tagClass !== Class.UNIVERSAL) { known = true; continue; } // agreed instead of transported keys
    const [, who, method, wrapped] = kids(recipient) as [Node, Node, Node, Node];
    const me = mine.find(({ cert }) => { const n = names(cert); return who.tagClass === Class.CONTEXT_SPECIFIC ? !!n.keyId?.equals(bytes(who)) : der(n.issuer).equals(der(kids(who)[0]!)) && der(n.serial).equals(der(kids(who)[1]!)); });
    if (!me) continue;
    let key: Buffer;
    if (oid(kids(method)[0]) === OID.oaep) {
      const hash = kids(method)[1] && tagged(kids(kids(method)[1]), 0);
      key = privateDecrypt({ key: me.key, padding: constants.RSA_PKCS1_OAEP_PADDING, oaepHash: hash ? HASHES[oid(kids(kids(hash)[0])[0])] ?? 'sha1' : 'sha1' }, bytes(wrapped));
    } else key = Buffer.from(forge.pki.privateKeyFromPem(me.key).decrypt(bytes(wrapped).toString('latin1'), 'RSAES-PKCS1-V1_5'), 'latin1');
    const parameter = kids(algorithm)[1]!;
    if (!cipher.endsWith('gcm')) { const d = createDecipheriv(cipher, key, bytes(parameter)); return Buffer.concat([d.update(bytes(body)), d.final()]); }
    if (!authenticated) break;
    const d = createDecipheriv(cipher as 'aes-256-gcm', key, bytes(kids(parameter)[0]!)), attributes = tagged(enveloped.slice(at + 2), 1), mac = enveloped.slice(at + 2).find((n) => n.tagClass === Class.UNIVERSAL && Number(n.type) === Type.OCTETSTRING);
    if (attributes) d.setAAD(der(set(...kids(attributes))));
    d.setAuthTag(bytes(mac!));
    return Buffer.concat([d.update(bytes(body)), d.final()]);
  }
  throw new Error(known ? t('The message is encrypted with a method ChatLook does not support.') : t('This message is encrypted for a certificate that is not in ChatLook.'));
}

// ---- mail ----
function entity(raw: Buffer): { headers: string[]; body: Buffer; header: (name: string) => string } {
  const gap = /\r?\n\r?\n/.exec(raw.subarray(0, 256 * 1024).toString('latin1')), end = gap ? gap.index : raw.length;
  const headers = raw.subarray(0, end).toString('latin1').replace(/\r?\n(?=[ \t])/g, '\0').split(/\r?\n/).filter(Boolean).map((l) => l.replaceAll('\0', '\r\n'));
  return { headers, body: raw.subarray(gap ? end + gap[0].length : end), header: (name) => { const l = headers.find((h) => h.toLowerCase().startsWith(`${name}:`)); return l ? l.slice(name.length + 1).replace(/\r\n[ \t]+/g, ' ').trim() : ''; } };
}
const parameter = (value: string, name: string) => { const m = new RegExp(`;\\s*${name}\\s*=\\s*(?:"([^"]*)"|([^;\\s]+))`, 'i').exec(value); return m ? m[1] ?? m[2]! : ''; };
const decoded = (e: ReturnType<typeof entity>) => (/^(7bit|8bit|binary)$/i.test(e.header('content-transfer-encoding')) ? e.body : Buffer.from(e.body.toString('latin1'), 'base64'));
/** The signed part exactly as it was sent, and the signature. */
function signedParts(e: ReturnType<typeof entity>): [Buffer, Buffer] | null {
  const mark = `--${parameter(e.header('content-type'), 'boundary')}`, text = e.body.toString('latin1'), cuts: [number, number][] = [];
  let closed = false;
  for (let i = mark.length > 2 ? text.indexOf(mark) : -1; i >= 0 && !closed; i = text.indexOf(mark, i + mark.length)) {
    if (i && text[i - 1] !== '\n') continue;
    const eol = text.indexOf('\n', i), rest = text.slice(i + mark.length, eol < 0 ? text.length : eol).trimEnd();
    if (rest && rest !== '--') continue; // a longer boundary of a part inside
    closed = rest === '--';
    cuts.push([i, eol < 0 ? text.length : eol + 1]);
  }
  // Exactly the content and its signature: a further part would not be covered by it.
  if (cuts.length !== 3 || !closed) return null;
  const part = (n: number) => { let end = cuts[n + 1]![0] - 1; if (text[end - 1] === '\r') end--; return e.body.subarray(cuts[n]![1], end); };
  return [part(0), decoded(entity(part(1)))];
}

export interface Opened { encrypted: boolean; signature: Signature | null; /** What was inside, as MIME. */ content: Buffer }
/** Takes the wrapping off a mail. Returns null if it is not an S/MIME mail. Certificates in `own` are trusted with all they issued, those in `people` only for themselves. */
export function openMail(raw: Buffer, sender: string, mine: Identity[], own: X509Certificate[], people: Known[] = []): Opened | null {
  let content = raw, encrypted = false, signature: Signature | null = null, found = false;
  for (let depth = 0; depth < 4; depth++) {
    const e = entity(content), type = e.header('content-type');
    if (/^multipart\/signed/i.test(type) && /pkcs7-signature/i.test(type)) {
      const parts = signedParts(e);
      if (!parts) throw new Error(t('The signature is incomplete.'));
      const crlf = Buffer.from(parts[0].toString('latin1').replace(/\r?\n/g, '\r\n'), 'latin1');
      signature ??= check(kids(kids(kids(read(parts[1]))[1])[0]), crlf, sender, own, people);
      content = parts[0];
    } else if (/^application\/(x-)?pkcs7-mime/i.test(type) || /\.p7m$/i.test(parameter(type, 'name'))) {
      const [kind, wrapped] = kids(read(decoded(e))), what = oid(kind), data = kids(kids(wrapped)[0]);
      if (what === OID.signed) {
        const inner = kids(data[2])[1];
        if (!inner) throw new Error(t('The signature is incomplete.'));
        content = bytes(kids(inner)[0]!);
        signature ??= check(data, content, sender, own, people);
      } else if (what === OID.enveloped || what === OID.authEnveloped) { content = decrypt(data, what === OID.authEnveloped, mine); encrypted = true; } else throw new Error(t('The message is encrypted with a method ChatLook does not support.'));
    } else break;
    found = true;
  }
  return found ? { encrypted, signature, content } : null;
}

const lines = (b: Buffer) => b.toString('base64').replace(/.{76}/g, '$&\r\n');
/** Signs and encrypts a finished mail; sender, recipients and subject stay readable for the servers on the way. */
export function protectMail(mime: Buffer, how: { sign?: Identity; encrypt?: X509Certificate[] }): Buffer {
  const e = entity(mime), inside = (h: string) => /^content-/i.test(h);
  const outer = e.headers.filter((h) => !inside(h) && !/^mime-version:/i.test(h));
  let part = Buffer.concat([Buffer.from(`${e.headers.filter(inside).join('\r\n')}\r\n\r\n`, 'latin1'), e.body]);
  if (how.sign) {
    part = Buffer.from(part.toString('latin1').replace(/\r?\n/g, '\r\n'), 'latin1'); // signatures are made over the canonical form
    if (part.at(-1) === 10) part = part.subarray(0, part.at(-2) === 13 ? -2 : -1); // belongs to the boundary
    const mark = `chatlook-${randomBytes(12).toString('hex')}`;
    part = Buffer.concat([
      Buffer.from(`Content-Type: multipart/signed; protocol="application/pkcs7-signature";\r\n micalg=sha-256; boundary="${mark}"\r\n\r\nThis is a signed message in MIME format.\r\n--${mark}\r\n`), part,
      Buffer.from(`\r\n--${mark}\r\nContent-Type: application/pkcs7-signature; name="smime.p7s"\r\nContent-Transfer-Encoding: base64\r\nContent-Disposition: attachment; filename="smime.p7s"\r\n\r\n${lines(sign(part, how.sign))}\r\n--${mark}--\r\n`)]);
  }
  if (how.encrypt) part = Buffer.from(`Content-Type: application/pkcs7-mime; smime-type=enveloped-data; name="smime.p7m"\r\nContent-Transfer-Encoding: base64\r\nContent-Disposition: attachment; filename="smime.p7m"\r\n\r\n${lines(encrypt(part, how.encrypt))}\r\n`);
  return Buffer.concat([Buffer.from(`${outer.join('\r\n')}\r\nMIME-Version: 1.0\r\n`, 'latin1'), part]);
}
