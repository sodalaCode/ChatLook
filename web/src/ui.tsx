import { t } from '../../shared/i18n.ts';
import { AlertTriangle, ChevronDown, CircleQuestionMark, X, Paperclip } from 'lucide-react';
import { Component, createContext, createRef, useContext, useEffect, useLayoutEffect, useRef, useState, type ButtonHTMLAttributes, type CSSProperties, type DragEvent, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from 'react';

type Kind = 'plain' | 'main' | 'quiet' | 'danger';
export function Button({ kind = 'plain', icon, children, className = '', ...rest }: { kind?: Kind; icon?: ReactNode } & ButtonHTMLAttributes<HTMLButtonElement>) {
  return <button type="button" className={`btn ${kind} ${className}`} {...rest}>{icon}{children}</button>;
}
export function IconButton({ label, children, on, ...rest }: { label: string; on?: boolean } & ButtonHTMLAttributes<HTMLButtonElement>) {
  return <button type="button" className={`icon-btn${on ? ' on' : ''}`} aria-label={label} title={label} aria-pressed={on} {...rest}>{children}</button>;
}

export interface Toast { id: number; text: string; error?: boolean; action?: { label: string; run: () => void } }
interface Question { text: string; yes: string; danger: boolean; answer: (yes: boolean) => void }
export interface UiState {
  /** Asks before something that cannot be taken back. `yes` names what happens then; with `danger`, something is lost. */
  ask: (text: string, yes: string, danger?: boolean) => Promise<boolean>;
  toast: (text: string, more?: Partial<Omit<Toast, 'id' | 'text'>> & { ms?: number }) => void; attempt: <T>(job: Promise<T>, done?: string) => Promise<T | undefined>;
}
export const UiContext = createContext<UiState>(null as never);
export const useUi = () => useContext(UiContext);

export function UiProvider({ children }: { children: ReactNode }) {
  const [toasts, setToasts] = useState<Toast[]>([]), [question, setQuestion] = useState<Question | null>(null);
  const next = useRef(1), box = useRef<HTMLDivElement>(null), open = useRef<((yes: boolean) => void) | null>(null);
  // An open dialog lies above the whole page. Shown anew, the messages lie above the dialog.
  useEffect(() => {
    const el = box.current!;
    if (!el.matches(':popover-open')) el.showPopover();
    else if (toasts.length && document.querySelector('dialog[open]')) { el.hidePopover(); el.showPopover(); }
  }, [toasts]);
  const drop = (id: number) => setToasts((all) => all.filter((x) => x.id !== id));
  const [ui] = useState<UiState>(() => {
    const toast: UiState['toast'] = (text, { ms, ...more } = {}) => {
      const id = next.current++;
      setToasts((all) => [...all.slice(-3), { id, text, ...more }]);
      setTimeout(() => drop(id), ms ?? (more.error ? 9000 : 4500));
    };
    return {
      toast,
      ask: (text, yes, danger = true) => new Promise((resolve) => {
        open.current?.(false); // there is only ever one question
        const answer = (r: boolean) => { open.current = null; setQuestion(null); resolve(r); };
        open.current = answer; setQuestion({ text, yes, danger, answer });
      }),
      attempt: async (job, done) => {
        try { const r = await job; if (done) toast(done); return r; } catch (e) { toast((e as Error).message, { error: true }); return undefined; }
      },
    };
  });
  return (
    <UiContext.Provider value={ui}>
      {children}
      {question && <Ask key={question.text} {...question} />}
      <div className="toasts" role="status" popover="manual" ref={box}>
        {toasts.map((item) => (
          <div key={item.id} className={`toast${item.error ? ' error' : ''}`}>
            <span>{item.text}</span>
            {item.action && <button type="button" onClick={() => { item.action!.run(); drop(item.id); }}>{item.action.label}</button>}
            <button type="button" aria-label={t('Close')} onClick={() => drop(item.id)}><X size={15} /></button>
          </div>
        ))}
      </div>
    </UiContext.Provider>
  );
}

function Ask({ text, yes, danger, answer }: Question) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => { ref.current!.showModal(); ref.current!.querySelector<HTMLElement>('footer .btn:last-child')!.focus(); }, []);
  useLayoutEffect(() => { const d = ref.current!; return () => d.close(); }, []);
  // The question itself stands out, what follows explains it.
  const [, head = text, more] = /^(.*?[?？؟][”"»“」]?)\s*(\S.*)$/s.exec(text) ?? [];
  return (
    <dialog ref={ref} className="dialog ask" role="alertdialog" aria-labelledby="asked" aria-describedby={more ? 'asked-more' : undefined} onCancel={(e) => { e.preventDefault(); answer(false); }} onKeyDown={(e) => e.stopPropagation()}>
      <i className={danger ? 'danger' : ''} aria-hidden>{danger ? <AlertTriangle size={22} /> : <CircleQuestionMark size={22} />}</i>
      <div><h2 id="asked" dir="auto">{head}</h2>{more && <p id="asked-more" dir="auto">{more}</p>}</div>
      <footer><Button onClick={() => answer(false)}>{t('Cancel')}</Button><Button kind="main" className={danger ? 'lose' : ''} onClick={() => answer(true)}>{yes}</Button></footer>
    </dialog>
  );
}

const mac = /Mac/.test(navigator.platform);
/** The keys of a shortcut one by one, with the signs that are on them on a Mac. */
export const keysOf = (text: string): string[] => {
  const own = mac ? text.replace(/^(Ctrl|Strg)\+/, '⌘+').replace(/^⌘\+(Shift|Umschalt|Mayús|Maj|Maiusc)\+/, '⌘+⇧+') : text;
  return /^\S+\+\S+$/.test(own) ? own.split('+') : [mac ? own.replaceAll('+', '') : own];
};
export const keyText = (text: string) => keysOf(text).join(mac ? '' : '+');

export function Dialog({ title, face, onClose, children, footer, wide }: { title: string; face?: ReactNode; onClose: () => void; children: ReactNode; footer?: ReactNode; wide?: boolean }) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => { const d = ref.current!; d.showModal();
    // The browser would take the button for closing, where a space ends everything. On a phone the keyboard stays away.
    if (matchMedia('(pointer: fine)').matches) d.querySelector<HTMLElement>('.dialog-body :is(input:not([type="checkbox"], [type="radio"], [type="file"]), textarea)')?.focus();
  }, []);
  // Closed while it is still in the page, so that the browser gives the focus back to where it was.
  useLayoutEffect(() => { const d = ref.current!; return () => d.close(); }, []);
  return (
    <dialog ref={ref} className={`dialog${wide ? ' wide' : ''}`} aria-label={title} onCancel={(e) => { e.preventDefault(); onClose(); }}
      onKeyDown={(e) => e.stopPropagation() /* shortcuts of the window behind stay out of it */}>
      <header>{face}<h2 dir="auto">{title}</h2><IconButton label={t('Close')} onClick={onClose}><X size={18} /></IconButton></header>
      <div className="dialog-body">{children}</div>
      {footer && <footer>{footer}</footer>}
    </dialog>
  );
}

export function Field({ label, hint, children }: { label: string; hint?: ReactNode; children: ReactNode }) {
  return <label className="field"><span>{label}</span>{children}{hint && <small>{hint}</small>}</label>;
}
export function Check({ label, hint, checked, onChange, disabled }: { label: string; hint?: ReactNode; checked: boolean; onChange: (v: boolean) => void; disabled?: boolean }) {
  return <label className="check"><input type="checkbox" checked={checked} disabled={disabled} onChange={(e) => onChange(e.target.checked)} /><span>{label}{hint && <small>{hint}</small>}</span></label>;
}

/** Initial on a color that stays the same for each person. */
export function Avatar({ name, address }: { name: string; address: string }) {
  const color = [...(address || name).toLowerCase()].reduce((n, c) => (n * 31 + c.codePointAt(0)!) % 9973, 7) % 5 + 1;
  return <span className="avatar" style={{ '--c': `var(--cal-${color})` } as CSSProperties} aria-hidden>{((name || address).match(/\p{L}/u)?.[0] ?? '?').toUpperCase()}</span>;
}

/** File type as a small label, colored by kind. */
export function Kind({ name }: { name: string }) {
  const type = /\.([a-z0-9]{1,4})$/i.exec(name)?.[1]?.toLowerCase() ?? '';
  const color = /^pdf$/.test(type) ? 'var(--bad)' : /^(xlsx?|csv|ods)$/.test(type) ? 'var(--cal-5)' : /^(docx?|odt|txt|md)$/.test(type) ? 'var(--cal-4)' : /^(png|jpe?g|gif|webp|svg|heic)$/.test(type) ? 'var(--cal-2)' : 'var(--soft)';
  return <i className="kind" style={{ '--c': color } as CSSProperties} aria-hidden>{type || <Paperclip size={14} />}</i>;
}

/** Button with a small menu; closes on choice, outside click and Escape. */
export function Menu({ label, icon, children, text }: { label: string; icon: ReactNode; text?: string; children: (close: () => void) => ReactNode }) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null), byKey = useRef(false);
  useEffect(() => {
    if (!open) return;
    const out = (e: Event) => { if (!ref.current?.contains(e.target as Node)) setOpen(false); };
    const key = (e: KeyboardEvent) => { if (e.key === 'Escape') { e.stopPropagation(); if (ref.current?.contains(document.activeElement)) ref.current.querySelector('button')!.focus(); setOpen(false); } };
    document.addEventListener('pointerdown', out); document.addEventListener('keydown', key, true);
    return () => { document.removeEventListener('pointerdown', out); document.removeEventListener('keydown', key, true); };
  }, [open]);
  const items = () => [...ref.current!.querySelectorAll<HTMLElement>('.menu-list :is(button, a, input, select):not(:disabled)')];
  // A menu at the edge moves back into the area that shows it.
  useLayoutEffect(() => {
    const list = open && ref.current?.querySelector<HTMLElement>(':scope > .menu-list');
    if (!list) return;
    const r = list.getBoundingClientRect(), area = (list.closest('.list-pane, .read-pane, .page, .compose, .dialog') ?? document.body).getBoundingClientRect();
    const from = Math.max(area.left, 0) + 6, to = Math.min(area.right, innerWidth) - 6;
    const by = r.left < from ? from - r.left : r.right > to ? Math.max(to - r.right, from - r.left) : 0;
    if (by) list.style.translate = `${by}px 0`;
  }, [open]);
  // Opened with a key, the first entry has the focus; the arrow keys go through the entries, not through the list behind.
  useEffect(() => { if (open && byKey.current) items()[0]?.focus(); }, [open]);
  const go = (e: ReactKeyboardEvent) => {
    if (!open || (e.target as Element).matches('select, textarea, input:not([type="checkbox"])')) return;
    const list = items(), at = list.indexOf(document.activeElement as HTMLElement), last = list.length - 1;
    const to = { ArrowDown: at < last ? at + 1 : 0, ArrowUp: at > 0 ? at - 1 : last, Home: 0, End: last }[e.key];
    if (to !== undefined) { e.preventDefault(); e.stopPropagation(); list[to]?.focus(); }
  };
  return (
    <div className="menu" ref={ref} onKeyDown={go} onBlur={(e) => { if (e.relatedTarget && !e.currentTarget.contains(e.relatedTarget)) setOpen(false); }}>
      <button type="button" className={text ? 'btn plain' : 'icon-btn'} aria-label={label} title={label} aria-expanded={open} onClick={(e) => { byKey.current = e.detail === 0; setOpen(!open); }}>{icon}{text}</button>
      {open && <div className="menu-list">{children(() => { if (byKey.current || ref.current?.contains(document.activeElement)) ref.current?.querySelector('button')!.focus(); setOpen(false); })}</div>}
    </div>
  );
}
/** What is rarely needed waits behind one more click, so that the menu stays short. */
export function MenuRest({ children }: { children: ReactNode }) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => { if (!open) return; ref.current?.scrollIntoView({ block: 'nearest' }); ref.current?.querySelector<HTMLElement>('button, a')?.focus(); }, [open]);
  return open ? <div className="menu-rest" ref={ref}>{children}</div> : <button type="button" className="soft" onClick={() => setOpen(true)}><ChevronDown size={15} />{t('More …')}</button>;
}
export function Empty({ icon, title, children }: { icon?: ReactNode; title: string; children?: ReactNode }) {
  return <div className="empty">{icon}<h3>{title}</h3>{children}</div>;
}

/** What did not load must not look as if there were nothing. */
export function Failed({ error, refetch }: { error: Error; refetch: () => unknown }) {
  return <Empty icon={<AlertTriangle size={28} strokeWidth={1.5} />} title={t('Loading failed')}><p>{error.message}</p><Button onClick={() => void refetch()}>{t('Try again')}</Button></Empty>;
}

/** A fault in one area stays there; the rest of the window goes on working. */
export class Guard extends Component<{ children: ReactNode; /** Closes what failed instead of showing the fault in its place. */ onFail?: (error: Error) => void }, { error: Error | null }> {
  override state: { error: Error | null } = { error: null };
  static getDerivedStateFromError(error: Error) { return { error }; }
  override componentDidCatch(error: Error) { this.props.onFail?.(error); }
  override render() { return this.state.error ? this.props.onFail ? null : <main className="page"><Failed error={this.state.error} refetch={() => this.setState({ error: null })} /></main> : this.props.children; }
}

/** Shows why a passage or a message was found. */
export function Marked({ text, words }: { text: string; words: string }) {
  const list = (words.match(/[\p{L}\p{N}]{3,}/gu) ?? []);
  if (!list.length) return text;
  return text.split(new RegExp(`(${list.join('|')})`, 'giu')).map((part, i) => (i % 2 ? <mark key={i}>{part}</mark> : part));
}

/** Grey lines while something loads. They only appear when it takes a moment. */
export function Bones({ lines, face }: { lines: number; face?: boolean }) {
  return <div className={`bones${face ? ' faced' : ''}`} aria-hidden>{face && <em />}<span>{Array.from({ length: lines }, (_, i) => <i key={i} style={{ '--w': `${[62, 94, 81, 97, 48][i % 5]}%` } as CSSProperties} />)}</span></div>;
}

/** In a list: when a few entries go or come, the others slide to their new places instead of jumping there. */
export class Slide extends Component<{ of: string; count: number }> {
  readonly #ref = createRef<HTMLElement>();
  /** Where the visible entries stand before the change. They follow each other, so the first one is quickly found. */
  override getSnapshotBeforeUpdate(before: { of: string; count: number }): Map<Element, number> | null {
    const list = this.#ref.current?.parentElement, off = Math.abs(before.count - this.props.count);
    if (!list || before.of !== this.props.of || !off || off > 20 || matchMedia('(prefers-reduced-motion: reduce)').matches) return null;
    const { top, bottom } = list.getBoundingClientRect(), all = list.children, places = new Map<Element, number>();
    let low = 0, high = all.length;
    while (low < high) { const mid = (low + high) >> 1; if (all[mid]!.getBoundingClientRect().bottom < top) low = mid + 1; else high = mid; }
    for (let i = low; i < all.length; i++) { const at = all[i]!.getBoundingClientRect().top; if (at > bottom + 200) break; places.set(all[i]!, at); }
    return places;
  }
  override componentDidUpdate(_: unknown, __: unknown, places: Map<Element, number> | null) {
    if (!places) return;
    // A new entry only gets its real height when it is drawn, which would be one picture too late.
    for (const el of places.keys()) { const fresh = el.previousElementSibling; if (fresh instanceof HTMLElement && !places.has(fresh)) { fresh.style.contentVisibility = 'visible'; setTimeout(() => fresh.style.removeProperty('content-visibility'), 300); } }
    const moves = [...places].filter(([el]) => el.isConnected).map(([el, was]) => [el, was - el.getBoundingClientRect().top] as const);
    for (const [el, by] of moves) if (Math.abs(by) > 1 && Math.abs(by) < 700) el.animate([{ transform: `translateY(${by}px)` }, { transform: 'none' }], { duration: 220, easing: 'cubic-bezier(.2, .8, .2, 1)' });
  }
  override render() { return <i ref={this.#ref} hidden />; }
}

/** What hangs on the pointer while something is dragged: a small card instead of a picture of the whole row. */
export function dragCard(e: DragEvent, text: string, count = 1) {
  const card = document.createElement('div');
  card.className = 'drag-card'; card.dir = 'auto';
  if (count > 1) card.append(Object.assign(document.createElement('b'), { textContent: count.toLocaleString() }));
  card.append(Object.assign(document.createElement('span'), { textContent: text }));
  document.body.append(card);
  e.dataTransfer.setDragImage(card, -12, -8);
  setTimeout(() => card.remove());
}
