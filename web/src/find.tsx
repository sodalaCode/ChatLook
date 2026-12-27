import { ChevronDown, ChevronUp, X } from 'lucide-react';
import { useEffect, useRef, useState, type RefObject } from 'react';
import { t } from '../../shared/i18n.ts';
import { IconButton } from './ui.tsx';

type View = Window & typeof globalThis;
const MOST = 1000;
/** The accent color as everywhere; documents of their own do not know it by its name. */
const marks = (el: HTMLElement) => { const { color, backgroundColor } = getComputedStyle(el); return `::highlight(found) { background: color-mix(in srgb, ${backgroundColor} 28%, transparent); } ::highlight(found-now) { background: ${backgroundColor}; color: ${color}; }`; };
/** Mails written in HTML stand in documents of their own. */
const views = (root: HTMLElement): { view: View; body: HTMLElement; frame?: HTMLIFrameElement }[] => [{ view: window, body: root },
  ...[...root.querySelectorAll('iframe')].flatMap((frame) => { const doc = frame.contentDocument; return doc?.body && doc.defaultView ? [{ view: doc.defaultView as View, body: doc.body, frame }] : []; })];

/** Every place where the words stand, also across bold and colored parts. Hidden text does not count. */
function places(root: HTMLElement, words: string): { range: Range; frame?: HTMLIFrameElement }[] {
  const pattern = new RegExp(words.trim().split(/\s+/).map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('\\s+'), 'giu'), out: { range: Range; frame?: HTMLIFrameElement }[] = [];
  for (const { body, frame } of views(root)) {
    const doc = body.ownerDocument, walk = doc.createTreeWalker(body, 4 /* text */), nodes: { node: Text; at: number }[] = [];
    let text = '';
    for (let n = walk.nextNode() as Text | null; n; n = walk.nextNode() as Text | null) {
      if (!n.data || n.parentElement?.closest('style, script, button, .seek') || n.parentElement?.checkVisibility?.() === false) continue;
      nodes.push({ node: n, at: text.length }); text += n.data;
    }
    let i = 0;
    const point = (at: number, end: boolean) => { while (i + 1 < nodes.length && (end ? nodes[i + 1]!.at < at : nodes[i + 1]!.at <= at)) i++; return [nodes[i]!.node, at - nodes[i]!.at] as const; };
    for (const x of text.matchAll(pattern)) {
      if (out.length >= MOST) return out;
      const range = doc.createRange();
      range.setStart(...point(x.index, false)); range.setEnd(...point(x.index + x[0].length, true));
      out.push({ range, frame });
    }
  }
  return out;
}

/** Finds words in the open message. The text itself stays untouched: the marks lie on top of it. */
export function Find({ root, onClose }: { root: RefObject<HTMLElement | null>; onClose: () => void }) {
  const [words, setWords] = useState(''), [at, setAt] = useState(0), [count, setCount] = useState(0);
  const found = useRef<ReturnType<typeof places>>([]), styled = useRef(new WeakSet<Document>());
  const tone = useRef<HTMLElement>(null);
  const [before] = useState(() => document.activeElement as HTMLElement | null);
  // Whoever leaves the search goes on where they were.
  useEffect(() => () => { if (document.activeElement === document.body) before?.focus(); }, [before]);
  const clear = () => { if (root.current) for (const { view } of views(root.current)) { view.CSS.highlights?.delete('found'); view.CSS.highlights?.delete('found-now'); } };
  useEffect(() => {
    const timer = setTimeout(() => { found.current = root.current && words.trim() ? places(root.current, words) : []; setCount(found.current.length); setAt(0); show(0); }, 120);
    return () => clearTimeout(timer);
    // eslint-disable-next-line
  }, [words]);
  useEffect(() => clear, []); // eslint-disable-line
  const show = (n: number) => {
    clear();
    const now = found.current[n], box = root.current;
    if (!now || !box) return;
    for (const { view, body } of views(box)) {
      if (!view.CSS.highlights) continue; // older browsers only scroll there
      const doc = body.ownerDocument, own = found.current.filter((x) => x.range.startContainer.ownerDocument === doc).map((x) => x.range);
      if (!styled.current.has(doc)) { const sheet = new view.CSSStyleSheet(); sheet.replaceSync(marks(tone.current!)); doc.adoptedStyleSheets = [...doc.adoptedStyleSheets, sheet]; styled.current.add(doc); }
      view.CSS.highlights.set('found', new view.Highlight(...own));
      if (own.includes(now.range)) { const mark = new view.Highlight(now.range); mark.priority = 1; view.CSS.highlights.set('found-now', mark); }
    }
    const top = now.range.getBoundingClientRect().top + (now.frame?.getBoundingClientRect().top ?? 0), sheet = box.getBoundingClientRect();
    // A draft lies over the lower part.
    const dock = box.parentElement?.querySelector('.dock')?.getBoundingClientRect(), end = dock && dock.left < sheet.left + 60 && dock.top > sheet.top ? Math.min(dock.top, sheet.bottom) : sheet.bottom;
    if (top < sheet.top + 50 || top > end - 50) box.scrollBy({ top: top - sheet.top - (end - sheet.top) / 3 });
  };
  const go = (by: number) => { if (!count) return; const n = (at + by + count) % count; setAt(n); show(n); };
  return (
    <form className="seek" role="search" onSubmit={(e) => { e.preventDefault(); go(1); }} onKeyDown={(e) => { if (e.key === 'Escape') { e.stopPropagation(); onClose(); } if (e.key === 'Enter' && e.shiftKey) { e.preventDefault(); go(-1); } }}>
      <i ref={tone} hidden style={{ color: 'var(--on-plum)', background: 'var(--plum)' }} />
      <input autoFocus value={words} maxLength={200} onChange={(e) => setWords(e.target.value)} placeholder={t('Find in this message')} aria-label={t('Find in this message')} />
      <span role="status">{words.trim() && (count ? t('{n} of {count}', { n: at + 1, count }) : t('Nothing found'))}</span>
      <IconButton label={t('Previous match')} disabled={!count} onClick={() => go(-1)}><ChevronUp size={16} /></IconButton>
      <IconButton label={t('Next match')} disabled={!count} onClick={() => go(1)}><ChevronDown size={16} /></IconButton>
      <IconButton label={t('Close')} onClick={onClose}><X size={16} /></IconButton>
    </form>
  );
}
