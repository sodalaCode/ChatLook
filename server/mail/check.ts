import { t } from '../../shared/i18n.ts';
import type { ComposePayload } from '../../shared/types.ts';
import { splitSignature } from '../../shared/signature.ts';
import { htmlToText } from './html.ts';
import type { MailService } from './service.ts';

const ATTACHED = /\b(attached|attachment|enclosed|anbei|angehängt|im Anhang|als Anlage|adjunt[oa]s?|ci-joints?|pi[èe]ces? jointes?|in allegato|allegat[oaie])\b/i;
const MANY = 15;

/** Edits needed to turn one word into the other; stops counting at `max`. */
export function distance(a: string, b: string, max: number): number {
  if (Math.abs(a.length - b.length) > max) return max + 1;
  let row = Array.from({ length: b.length + 1 }, (_, i) => i), before: number[] = [];
  for (let i = 1; i <= a.length; i++) {
    const next = [i];
    for (let j = 1; j <= b.length; j++) {
      next[j] = Math.min(row[j]! + 1, next[j - 1]! + 1, row[j - 1]! + Number(a[i - 1] !== b[j - 1]));
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) next[j] = Math.min(next[j]!, before[j - 2]! + 1); // swapped letters
    }
    if (Math.min(...next) > max) return max + 1;
    before = row; row = next;
  }
  return row[b.length]!;
}

/** What the user wrote, without the signature. */
export function ownText(p: ComposePayload, mail: MailService): string {
  return htmlToText(splitSignature(p.html, mail.account(p.accountId)).text);
}

/** Slips that can be found without an AI. */
export function localProblems(p: ComposePayload, mail: MailService): string[] {
  const out: string[] = [], text = ownText(p, mail);
  if (!p.subject.trim()) out.push(t('The subject is empty.'));
  if (ATTACHED.test(text) && !p.attachments.length && !p.forwardAttachmentIds.length) out.push(t('The text mentions an attachment, but nothing is attached.'));
  const gap = /\[[^\]\n]{2,120}\]/.exec(text);
  if (gap) out.push(t('The text still contains a placeholder: {gap}', { gap: gap[0] }));
  const people = [...p.to, ...p.cc], first = p.separately && p.to.length > 1 ? p.to.find((a) => a.name.trim().length > 2 && text.toLowerCase().includes(a.name.trim().toLowerCase())) : undefined;
  if (!p.separately && /\{name\}/.test(p.subject + text)) out.push(t('The text still contains a placeholder: {gap}', { gap: '{name}' }));
  if (first) out.push(t('Everyone gets a message of their own, but the text names {name}.', { name: first.name }));
  if (people.length > MANY && !p.separately) out.push(t('{n} recipients can see each other’s addresses. “Bcc” hides them.', { n: people.length }));
  let known: { name: string; address: string }[] | undefined;
  for (const { address } of [...people, ...p.bcc]) {
    const a = address.toLowerCase();
    if (mail.isOwn(p.accountId, a) || mail.store.knows(a)) continue;
    const near = (known ??= mail.store.known()).find((k) => k.address.length > 7 && distance(a, k.address.toLowerCase(), a.length > 14 ? 2 : 1) <= (a.length > 14 ? 2 : 1));
    if (near) out.push(t('You have never written to {address}. Did you mean {known}?', { address, known: near.address }));
  }
  const source = p.relatedMessageId && !p.encrypt ? mail.store.row(p.relatedMessageId) : undefined;
  if (source && p.includeQuote && mail.store.smime(source) === 'sealed') out.push(t('You are quoting an encrypted message without encrypting this one.'));
  return out;
}
