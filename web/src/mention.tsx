import { useEditorState, type Editor } from '@tiptap/react';
import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import { t } from '../../shared/i18n.ts';
import type { Address } from '../../shared/types.ts';
import { nameOf, useGet } from './api.ts';
import { Avatar } from './ui.tsx';

/** An @ at the beginning of a word, and up to two words behind it. */
const ASKED = /(?:^|[\s(])@((?:[\p{L}\p{N}][\p{L}\p{N}.'’_-]{0,30}(?: [\p{L}\p{N}][\p{L}\p{N}.'’-]{0,30})?)?)$/u;
const ROOM = 270;

/** “@” in the text offers people: those the message goes to first. Whoever is chosen is named in the text. */
export function Mentions({ editor, people, keys, onPick }: { editor: Editor; people: Address[]; keys: RefObject<(e: KeyboardEvent) => boolean>; onPick: (who: Address) => void }) {
  const at = useEditorState({ editor, selector: ({ editor: e }) => {
    const { $from, empty } = e.state.selection;
    if (!empty || !e.isFocused || $from.parent.type.spec.code || e.isActive('link') || e.isActive('code')) return null;
    const q = ASKED.exec($from.parent.textBetween(0, $from.parentOffset, '\n', '￼'))?.[1];
    return q === undefined ? null : { from: $from.pos - q.length - 1, to: $from.pos, q };
  } });
  const [left, setLeft] = useState<number | null>(null), [active, setActive] = useState(0), box = useRef<HTMLDivElement>(null);
  const q = at?.q.toLocaleLowerCase() ?? '';
  const found = useGet<Address[]>('suggest', q ? `/suggest?q=${encodeURIComponent(q)}` : null).data ?? [];
  const list = !at || left === at.from ? [] : [...new Map([...people.filter((a) => `${a.name} ${a.address}`.toLocaleLowerCase().includes(q)), ...found].reverse().map((a) => [a.address.toLowerCase(), a])).values()].reverse().slice(0, 6);
  useEffect(() => setActive(0), [q]);
  useEffect(() => { if (!at) setLeft(null); }, [at]);
  const pick = (a: Address) => {
    editor.chain().focus().insertContentAt({ from: at!.from, to: at!.to }, [{ type: 'text', text: `@${nameOf(a)}`, marks: [{ type: 'link', attrs: { href: `mailto:${a.address}` } }] }, { type: 'text', text: ' ' }]).run();
    onPick(a);
  };
  useEffect(() => {
    keys.current = (e) => {
      if (!list.length || e.isComposing || e.ctrlKey || e.metaKey) return false;
      if (e.key === 'ArrowDown') setActive((active + 1) % list.length);
      else if (e.key === 'ArrowUp') setActive((active + list.length - 1) % list.length);
      else if (e.key === 'Enter' || e.key === 'Tab') pick(list[active] ?? list[0]!);
      else if (e.key === 'Escape') setLeft(at!.from);
      else return false;
      return true;
    };
  });
  useEffect(() => () => { keys.current = () => false; }, [keys]);
  const shown = list.length > 0;
  // Above everything else, because the text area cuts off what reaches beyond it.
  useLayoutEffect(() => {
    if (!shown || !at) return;
    const el = box.current!, put = () => {
      const r = editor.view.coordsAtPos(at.from), below = innerHeight - r.bottom > ROOM;
      el.style.left = `${Math.max(8, Math.min(r.left - 12, innerWidth - el.offsetWidth - 8))}px`;
      el.style.top = below ? `${r.bottom + 6}px` : 'auto'; el.style.bottom = below ? 'auto' : `${innerHeight - r.top + 6}px`;
    };
    if (!el.matches(':popover-open')) el.showPopover();
    put();
    addEventListener('scroll', put, true); addEventListener('resize', put);
    return () => { removeEventListener('scroll', put, true); removeEventListener('resize', put); };
  }, [shown, at, editor]);
  if (!shown) return null;
  return <div ref={box} popover="manual" className="suggestions mentions" role="listbox" aria-label={t('Mention someone')}>{list.map((a, i) => (
    <button key={a.address} type="button" role="option" aria-selected={i === active} tabIndex={-1} className={i === active ? 'on' : ''} onPointerDown={(e) => { e.preventDefault(); pick(a); }}><Avatar {...a} /><b>{a.name || a.address}</b>{a.name && <span>{a.address}</span>}</button>))}</div>;
}
