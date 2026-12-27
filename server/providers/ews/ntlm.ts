// NTLMv2 client messages (MS-NLMP). Session signing/sealing is not needed for HTTP.
import { createHash, createHmac, randomBytes } from 'node:crypto';

/** RFC 1320. OpenSSL 3 no longer ships MD4, but NTLM password hashes are defined by it. */
export function md4(input: Buffer): Buffer {
  const rol = (x: number, n: number) => (x << n) | (x >>> (32 - n));
  const padded = Buffer.alloc(((input.length + 8) >> 6 << 6) + 64);
  input.copy(padded);
  padded[input.length] = 0x80;
  padded.writeUInt32LE((input.length * 8) >>> 0, padded.length - 8);
  padded.writeUInt32LE(Math.floor(input.length / 0x20000000), padded.length - 4);

  const rounds = [
    { f: (x: number, y: number, z: number) => (x & y) | (~x & z), add: 0, shifts: [3, 7, 11, 19],
      order: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15] },
    { f: (x: number, y: number, z: number) => (x & y) | (x & z) | (y & z), add: 0x5a827999, shifts: [3, 5, 9, 13],
      order: [0, 4, 8, 12, 1, 5, 9, 13, 2, 6, 10, 14, 3, 7, 11, 15] },
    { f: (x: number, y: number, z: number) => x ^ y ^ z, add: 0x6ed9eba1, shifts: [3, 9, 11, 15],
      order: [0, 8, 4, 12, 2, 10, 6, 14, 1, 9, 5, 13, 3, 11, 7, 15] },
  ];
  let [a, b, c, d] = [0x67452301, 0xefcdab89 | 0, 0x98badcfe | 0, 0x10325476];
  for (let block = 0; block < padded.length; block += 64) {
    const [a0, b0, c0, d0] = [a, b, c, d];
    for (const r of rounds) {
      for (let i = 0; i < 16; i++) {
        const word = padded.readInt32LE(block + r.order[i]! * 4);
        const t = rol((a + r.f(b, c, d) + word + r.add) | 0, r.shifts[i % 4]!);
        [a, b, c, d] = [d, t, b, c];
      }
    }
    a = (a + a0) | 0; b = (b + b0) | 0; c = (c + c0) | 0; d = (d + d0) | 0;
  }
  const out = Buffer.alloc(16);
  [a, b, c, d].forEach((v, i) => out.writeInt32LE(v, i * 4));
  return out;
}

const hmacMd5 = (key: Buffer, ...data: Buffer[]) => {
  const h = createHmac('md5', key);
  for (const d of data) h.update(d);
  return h.digest();
};
const utf16 = (s: string) => Buffer.from(s, 'utf16le');

/** "DOMAIN\user" is split; a UPN stays in the user name with an empty domain, as Windows does. */
export function splitUser(username: string): { user: string; domain: string } {
  const at = username.indexOf('\\');
  return at < 0 ? { user: username, domain: '' } : { user: username.slice(at + 1), domain: username.slice(0, at) };
}

export function ntowfv2(user: string, password: string, domain: string): Buffer {
  return hmacMd5(md4(utf16(password)), utf16(user.toUpperCase() + domain));
}

/** MS-NLMP 3.3.2. `targetInfo` is the AV pair list including its terminating MsvAvEOL. */
export function ntlmv2Response(key: Buffer, serverChallenge: Buffer, clientChallenge: Buffer, time: Buffer, targetInfo: Buffer) {
  const temp = Buffer.concat([Buffer.from([1, 1, 0, 0, 0, 0, 0, 0]), time, clientChallenge, Buffer.alloc(4), targetInfo, Buffer.alloc(4)]);
  const proof = hmacMd5(key, serverChallenge, temp);
  return {
    proof,
    nt: Buffer.concat([proof, temp]),
    lm: Buffer.concat([hmacMd5(key, serverChallenge, clientChallenge), clientChallenge]),
    sessionBaseKey: hmacMd5(key, proof),
  };
}

const SIGNATURE = Buffer.from('NTLMSSP\0', 'latin1');
// Windows 10 1809, NTLM revision 15. Purely informational.
const VERSION = Buffer.from([10, 0, 0x63, 0x45, 0, 0, 0, 15]);
// 56 | 128 | VERSION | EXTENDED_SESSIONSECURITY | ALWAYS_SIGN | NTLM | REQUEST_TARGET | UNICODE
const FLAGS = 0xa2088205;
const NEGOTIATE_TARGET_INFO = 0x00800000;

export function negotiateMessage(): Buffer {
  const m = Buffer.alloc(40);
  SIGNATURE.copy(m);
  m.writeUInt32LE(1, 8);
  m.writeUInt32LE(FLAGS, 12);
  VERSION.copy(m, 32); // domain and workstation fields stay empty
  return m;
}

export interface Challenge { serverChallenge: Buffer; targetInfo: Buffer; flags: number; raw: Buffer }

export function parseChallenge(raw: Buffer): Challenge | null {
  if (raw.length < 32 || !raw.subarray(0, 8).equals(SIGNATURE) || raw.readUInt32LE(8) !== 2) return null;
  const length = raw.length >= 48 ? raw.readUInt16LE(40) : 0;
  const offset = length ? raw.readUInt32LE(44) : 0;
  if (offset + length > raw.length) return null;
  return {
    raw, flags: raw.readUInt32LE(20), serverChallenge: raw.subarray(24, 32), targetInfo: raw.subarray(offset, offset + length),
  };
}

const AV_EOL = 0, AV_FLAGS = 6, AV_TIMESTAMP = 7, AV_TARGET_NAME = 9, AV_CHANNEL_BINDINGS = 10;

function avPairs(info: Buffer): Map<number, Buffer> {
  const pairs = new Map<number, Buffer>();
  for (let at = 0; at + 4 <= info.length;) {
    const id = info.readUInt16LE(at), length = info.readUInt16LE(at + 2);
    if (id === AV_EOL) break;
    pairs.set(id, info.subarray(at + 4, at + 4 + length));
    at += 4 + length;
  }
  return pairs;
}
function encodeAvPairs(pairs: Map<number, Buffer>): Buffer {
  const parts: Buffer[] = [];
  for (const [id, value] of [...pairs, [AV_EOL, Buffer.alloc(0)] as const]) {
    const head = Buffer.alloc(4);
    head.writeUInt16LE(id, 0);
    head.writeUInt16LE(value.length, 2);
    parts.push(head, value);
  }
  return Buffer.concat(parts);
}

export interface AuthenticateOptions {
  username: string; password: string; host: string; negotiate: Buffer; challenge: Challenge;
  /** Hash of the server certificate, required by servers with Extended Protection (default since Exchange 2019 CU14). */
  channelBinding: Buffer | null;
}

export function authenticateMessage(o: AuthenticateOptions): Buffer {
  const { user, domain } = splitUser(o.username);
  const pairs = avPairs(o.challenge.targetInfo);
  const serverTime = pairs.get(AV_TIMESTAMP);
  let time = serverTime;
  if (!time) {
    time = Buffer.alloc(8);
    time.writeBigUInt64LE((BigInt(Date.now()) + 11644473600000n) * 10000n); // 100 ns ticks since 1601
  }
  if (serverTime) {
    const flags = Buffer.alloc(4);
    flags.writeUInt32LE((pairs.get(AV_FLAGS)?.readUInt32LE(0) ?? 0) | 2); // "a MIC is present"
    pairs.set(AV_FLAGS, flags);
  }
  pairs.set(AV_CHANNEL_BINDINGS, o.channelBinding ?? Buffer.alloc(16));
  pairs.set(AV_TARGET_NAME, utf16(`HTTP/${o.host}`));

  const key = ntowfv2(user, o.password, domain);
  const r = ntlmv2Response(key, o.challenge.serverChallenge, randomBytes(8), time, encodeAvPairs(pairs));
  const lm = serverTime ? Buffer.alloc(24) : r.lm;

  const head = Buffer.alloc(88);
  SIGNATURE.copy(head);
  head.writeUInt32LE(3, 8);
  let offset = head.length;
  // Order of the payload is free; the fields point to it. No session key is exchanged.
  const payload = [lm, r.nt, utf16(domain), utf16(user), Buffer.alloc(0), Buffer.alloc(0)];
  payload.forEach((part, i) => {
    head.writeUInt16LE(part.length, 12 + i * 8);
    head.writeUInt16LE(part.length, 14 + i * 8);
    head.writeUInt32LE(offset, 16 + i * 8);
    offset += part.length;
  });
  head.writeUInt32LE((FLAGS & o.challenge.flags | (o.challenge.flags & NEGOTIATE_TARGET_INFO)) >>> 0, 60);
  VERSION.copy(head, 64);
  const message = Buffer.concat([head, ...payload]);
  if (serverTime) hmacMd5(r.sessionBaseKey, o.negotiate, o.challenge.raw, message).copy(message, 72);
  return message;
}

/** RFC 5929 tls-server-end-point, wrapped in the gss_channel_bindings_struct that NTLM hashes. */
export function channelBindingHash(certificate: Buffer): Buffer {
  const data = Buffer.concat([Buffer.from('tls-server-end-point:'), createHash(signatureHash(certificate)).update(certificate).digest()]);
  const head = Buffer.alloc(20); // four empty initiator/acceptor fields, then the length of the application data
  head.writeUInt32LE(data.length, 16);
  return createHash('md5').update(head).update(data).digest();
}

/** Hash algorithm of the certificate signature; everything weaker than SHA-256 counts as SHA-256. */
export function signatureHash(der: Buffer): 'sha256' | 'sha384' | 'sha512' {
  const element = (at: number) => {
    let length = der[at + 1]!, start = at + 2;
    if (length & 0x80) {
      const n = length & 0x7f;
      length = der.readUIntBE(start, n);
      start += n;
    }
    return { start, end: start + length };
  };
  const tbs = element(element(0).start);
  const algorithm = element(tbs.end);
  const hex = der.subarray(algorithm.start, algorithm.end).toString('hex');
  const has = (...oids: string[]) => oids.some((oid) => hex.includes(oid));
  // RSA PKCS#1, ECDSA, and the plain hash OID as found in RSA-PSS parameters.
  if (has('2a864886f70d01010c', '2a8648ce3d040303', '608648016503040202')) return 'sha384';
  if (has('2a864886f70d01010d', '2a8648ce3d040304', '608648016503040203')) return 'sha512';
  return 'sha256';
}
