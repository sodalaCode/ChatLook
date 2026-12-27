import { X509Certificate } from 'node:crypto';
import { t } from '../../shared/i18n.ts';
import type { CertificateInfo, ComposePayload, SmimeInfo } from '../../shared/types.ts';
import type { Db, Row } from '../db.ts';
import type { OutgoingMail } from '../providers/types.ts';
import type { SecretBox } from '../secrets.ts';
import { hasRemoteImages } from './html.ts';
import { parseMime, type ParsedContent } from './mime.ts';
import type { MailService } from './service.ts';
import { canEncryptFor, certificateInfo, openMail, readCertificates, readPkcs12, type Identity } from './smime.ts';

const KEEP = 20;
/** How far a certificate is trusted. A person's vouches for that person only, even if it calls itself an authority. */
const SEEN = 0, PERSON = 1, AUTHORITY = 2;
interface Result { info: SmimeInfo; mime: Buffer; inner: ParsedContent; signer: X509Certificate | null }

/** Own certificates, those of other people, and the mail that needs them. Decrypted content is only kept in memory. */
export class Certificates {
  #db: Db; #box: SecretBox; #mail: MailService;
  #opened = new Map<number, Promise<Result>>();
  constructor(db: Db, box: SecretBox, mail: MailService) { this.#db = db; this.#box = box; this.#mail = mail; }

  #own(): Identity[] { return this.#db.all('SELECT * FROM identities ORDER BY id DESC').map((r) => ({ cert: new X509Certificate(r.pem), key: this.#box.open<string>(r.secret), chain: (JSON.parse(r.chain) as string[]).map((p) => new X509Certificate(p)) })); }
  #others(least = SEEN): X509Certificate[] { return this.#db.all('SELECT pem FROM certificates WHERE trusted >= ? ORDER BY id DESC', least).map((r) => new X509Certificate(r.pem)); }

  list(): CertificateInfo[] {
    const info = (r: Row, own: boolean): CertificateInfo => { const cert = new X509Certificate(r.pem), i = certificateInfo(cert); return { id: r.id, own, name: i.name, emails: i.emails, issuer: i.issuer, until: i.until, trusted: own || !!r.trusted, encrypts: canEncryptFor(cert) }; };
    return [...this.#db.all('SELECT * FROM identities ORDER BY id').map((r) => info(r, true)), ...this.#db.all('SELECT * FROM certificates ORDER BY id').map((r) => info(r, false))];
  }
  /** The user's own certificate with its private key. */
  addOwn(file: Buffer, password: string) {
    const me = readPkcs12(file, password), i = certificateInfo(me.cert);
    if (!i.emails.length) throw new Error(t('The certificate contains no email address.'));
    this.#db.run('INSERT OR REPLACE INTO identities (pem, chain, secret, fingerprint) VALUES (?, ?, ?, ?)', me.cert.toString(), JSON.stringify(me.chain.map((x) => x.toString())), this.#box.seal(me.key), i.fingerprint);
    this.#opened.clear();
  }
  #store(cert: X509Certificate, trusted: number) {
    this.#db.run('INSERT INTO certificates (pem, trusted, fingerprint) VALUES (?, ?, ?) ON CONFLICT (fingerprint) DO UPDATE SET trusted = max(trusted, excluded.trusted)', cert.toString(), trusted, certificateInfo(cert).fingerprint);
  }
  /** Certificates the user got from someone, or the one of their company's own authority. */
  addOthers(file: Buffer): number {
    const list = readCertificates(file);
    if (!list.length) throw new Error(t('No certificate was found in this file.'));
    for (const c of list) this.#store(c, certificateInfo(c).emails.length ? PERSON : AUTHORITY);
    this.#opened.clear();
    return list.length;
  }
  remove(id: number, own: boolean) { this.#db.run(`DELETE FROM ${own ? 'identities' : 'certificates'} WHERE id = ?`, id); this.#opened.clear(); }

  /** Checks and unpacks a mail. */
  open(id: number): Promise<Result> {
    const known = this.#opened.get(id);
    if (known) return known;
    const job = this.#open(id);
    this.#opened.set(id, job);
    job.catch(() => this.#opened.delete(id));
    if (this.#opened.size > KEEP) this.#opened.delete(this.#opened.keys().next().value!);
    return job;
  }
  async #open(id: number): Promise<Result> {
    const m = this.#mail.store.row(id);
    if (!m) throw new Error(t('The message no longer exists.'));
    const opened = openMail(await this.#mail.source(m), m.from_addr, this.#own(), this.#others(AUTHORITY), this.#others(PERSON));
    if (!opened) throw new Error(t('The signature of this message cannot be checked.'));
    const s = opened.signature, inner = await parseMime(opened.content);
    if (s?.state === 'valid' && s.cert) this.#store(s.cert, SEEN); // so that the user can answer encrypted
    const files = inner.attachments.map((a, index) => ({ index, filename: a.filename, contentType: a.contentType, size: a.size, inline: a.inline })).filter((a) => !a.inline || !inner.html).map(({ inline: _, ...a }) => a);
    return {
      info: {
        encrypted: opened.encrypted, signature: s && { state: s.state, name: s.name, email: s.emails[0] ?? '', issuer: s.issuer, reason: s.reason },
        // Always shown from what was checked, so that nothing unsigned can hide next to a valid signature.
        content: { text: inner.text, html: !!inner.html, hasRemoteImages: !opened.encrypted && !!inner.html && hasRemoteImages(inner.html), attachments: files },
      },
      mime: opened.content, inner, signer: s?.cert ?? null,
    };
  }
  /** The user vouches for the certificate a mail was signed with. */
  async trust(messageId: number) {
    const { signer, info } = await this.open(messageId);
    if (!signer || info.signature?.state !== 'unknown') throw new Error(t('The certificate of the signature is missing.'));
    this.#store(signer, PERSON);
    this.#opened.clear();
  }

  #valid(cert: X509Certificate, address: string): boolean { const i = certificateInfo(cert), now = Date.now(); return i.emails.includes(address.toLowerCase()) && i.from <= now && now <= i.until; }
  /** What is possible for a mail before it is sent. */
  ready(sender: string, recipients: string[]): { own: boolean; missing: string[] } {
    const others = [...this.#others(), ...this.#own().map((i) => i.cert)].filter(canEncryptFor);
    return { own: this.#own().some((i) => this.#valid(i.cert, sender)), missing: recipients.filter((a) => !others.some((c) => this.#valid(c, a))) };
  }
  protection(p: ComposePayload, sender: string): OutgoingMail['smime'] {
    if (!p.sign && !p.encrypt) return undefined;
    const mine = this.#own(), me = mine.find((i) => this.#valid(i.cert, sender));
    if (!me) throw new Error(t('There is no valid certificate for {address}. You can add one in the settings.', { address: sender }));
    if (!p.encrypt) return { sign: me };
    if (p.bcc.length) throw new Error(t('Encrypted messages cannot have “Bcc” recipients, because the encryption would reveal them.'));
    if (!canEncryptFor(me.cert)) throw new Error(t('Your certificate can only sign, not encrypt.'));
    const all = [...this.#others(), ...mine.map((i) => i.cert)].filter(canEncryptFor);
    const certs = [...p.to, ...p.cc].map(({ address }) => {
      const c = all.find((x) => this.#valid(x, address));
      if (!c) throw new Error(t('There is no trusted certificate for {address}. To get one, open a signed message from this person.', { address }));
      return c;
    });
    return { ...(p.sign && { sign: me }), encrypt: [...new Map([me.cert, ...certs].map((c) => [c.fingerprint256, c])).values()] };
  }
}
