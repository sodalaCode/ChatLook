import type { Account } from './types.ts';

type Signed = Pick<Account, 'signature' | 'signatures' | 'replySignature'>;
/** The signature for answers and forwarded mail; without a choice of its own it is that of new mail. */
export const replySignature = (a: Signed): string => (a.replySignature === null ? a.signature : a.signatures.find((s) => s.name === a.replySignature)?.html ?? '');
/** The signature at the end of a text, so that it can be exchanged or left out. */
export const signatureIn = (html: string, a: Signed): string => [a.signature, ...a.signatures.map((s) => s.html)].filter((s) => s && html.endsWith(s)).sort((x, y) => y.length - x.length)[0] ?? '';
