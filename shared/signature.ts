import type { Account } from './types.ts';

type Signed = Pick<Account, 'signature' | 'signatures' | 'replySignature'>;
/** The signature for answers and forwarded mail; without a choice of its own it is that of new mail. */
export const replySignature = (a: Signed): string => (a.replySignature === null ? a.signature : a.signatures.find((s) => s.name === a.replySignature)?.html ?? '');
/** Written the same way everywhere: the editor adds the direction and an empty line behind tables. */
const bare = (html: string) => { let s = html.replaceAll(' dir="auto"', ''); while (s.endsWith('<p></p>')) s = s.slice(0, -7); return s; };
/** Text and signature apart, so that the signature can be exchanged or left out; '' if none of the account stands at the end. */
export function splitSignature(html: string, a: Signed): { text: string; signature: string } {
  const whole = bare(html), found = [a.signature, ...a.signatures.map((s) => s.html)].filter((s) => bare(s) && whole.endsWith(bare(s))).sort((x, y) => y.length - x.length)[0];
  return found ? { text: whole.slice(0, -bare(found).length), signature: found } : { text: html, signature: '' };
}
