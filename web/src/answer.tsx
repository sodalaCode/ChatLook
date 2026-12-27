import { t } from '../../shared/i18n.ts';
import type { MailRef } from '../../shared/types.ts';
/** Text of an answer; [M12] becomes a link to the mail. */
export function Cited({ text, refs, onOpen }: { text: string; refs: MailRef[]; onOpen: (id: number) => void }) {
  const known = new Map(refs.map((r, i) => [r.id, { r, n: i + 1 }]));
  return <>{text.split(/(\[M\d+\][.,;:!?)]*)/).map((part, i) => {
    const hit = known.get(Number(/^\[M(\d+)\]/.exec(part)?.[1]));
    // Punctuation after a number stays on its line.
    return hit ? <span key={i} className="keep"><button type="button" className="cite" disabled={hit.r.gone} title={`${hit.r.from}: ${hit.r.subject}`} aria-label={t('Message {n}: {subject}', { n: hit.n, subject: hit.r.subject })} onClick={() => onOpen(hit.r.id)}>{hit.n}</button>{part.slice(part.indexOf(']') + 1)}</span> : part;
  })}</>;
}

/** A whole answer: paragraphs, and lines that start with a dash or a number as lists. */
export function Answer({ text, ...rest }: { text: string; refs: MailRef[]; onOpen: (id: number) => void }) {
  const parts: { kind: 'p' | 'ul' | 'ol'; lines: string[]; start: number }[] = [];
  for (const line of text.split('\n')) {
    const item = /^\s*(?:([-–•*])|(\d{1,2})[.)])\s+(.*)$/.exec(line), kind = !item ? 'p' : item[1] ? 'ul' : 'ol', last = parts.at(-1);
    if (!line.trim()) { if (last?.kind === 'p') parts.push({ kind: 'p', lines: [], start: 1 }); continue; }
    if (last?.kind === kind && (kind !== 'p' || last.lines.length)) last.lines.push(item ? item[3]! : line);
    else parts.push({ kind, lines: [item ? item[3]! : line], start: Number(item?.[2] ?? 1) });
  }
  return <div className="answer" dir="auto">{parts.filter((x) => x.lines.length).map(({ kind, lines, start }, i) => {
    if (kind === 'p') return <p key={i}><Cited text={lines.join('\n')} {...rest} /></p>;
    const items = lines.map((l, n) => <li key={n}><Cited text={l} {...rest} /></li>);
    return kind === 'ul' ? <ul key={i}>{items}</ul> : <ol key={i} start={start}>{items}</ol>;
  })}</div>;
}
