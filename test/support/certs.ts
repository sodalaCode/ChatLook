// Certificates for the tests, made on the spot.
import forge from 'node-forge';
import { generateKeyPairSync } from 'node:crypto';

const { pki } = forge;
let serial = 1;
export interface TestCert { cert: forge.pki.Certificate; key: forge.pki.rsa.PrivateKey; pem: string; keyPem: string; p12(password: string, algorithm?: '3des' | 'aes256'): Buffer }
export function certificate(email: string, issuer?: TestCert, more: { ca?: boolean; from?: Date; until?: Date; use?: 'emailProtection' | 'serverAuth' } = {}): TestCert {
  const pair = generateKeyPairSync('rsa', { modulusLength: 2048, publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs1', format: 'pem' } });
  const key = pki.privateKeyFromPem(pair.privateKey), cert = pki.createCertificate();
  cert.publicKey = pki.publicKeyFromPem(pair.publicKey);
  cert.serialNumber = (0x1000 + serial++).toString(16);
  cert.validity.notBefore = more.from ?? new Date(Date.now() - 86_400_000);
  cert.validity.notAfter = more.until ?? new Date(Date.now() + 365 * 86_400_000);
  const name = [{ name: 'commonName', value: more.ca ? email : email.split('@')[0]! }, { name: 'organizationName', value: 'Test Trust' }];
  cert.setSubject(name);
  cert.setIssuer(issuer ? issuer.cert.subject.attributes : name);
  cert.setExtensions(more.ca ? [{ name: 'basicConstraints', cA: true, critical: true }, { name: 'keyUsage', keyCertSign: true, critical: true }, { name: 'subjectKeyIdentifier' }]
    : [{ name: 'basicConstraints', cA: false }, { name: 'extKeyUsage', [more.use ?? 'emailProtection']: true }, { name: 'subjectAltName', altNames: [{ type: 1, value: email }] }, { name: 'subjectKeyIdentifier' }]);
  cert.sign(issuer?.key ?? key, forge.md.sha256.create());
  return {
    cert, key, pem: pki.certificateToPem(cert), keyPem: pki.privateKeyToPem(key),
    p12: (password, algorithm = 'aes256') => Buffer.from(forge.asn1.toDer(forge.pkcs12.toPkcs12Asn1(key, [cert, ...(issuer ? [issuer.cert] : [])], password, { algorithm })).getBytes(), 'latin1'),
  };
}
