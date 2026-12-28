import {
  AlertTriangle, Archive, Clock, FilePen, Flag, FolderClosed, FolderInput, FolderPlus, Inbox, Mail as MailIcon, MailOpen, MoreHorizontal,
  PanelLeft, PanelLeftClose, PanelLeftOpen, Paperclip, PenLine, RefreshCw, Search, Send, ShieldAlert, Tag, Trash2, X, AlarmClock, ArrowDownUp, BookmarkPlus, Check, Pencil, Pin, PinOff, Sparkles,
} from 'lucide-react';
import { memo, useEffect, useMemo, useRef, useState, type CSSProperties, type DragEvent, type KeyboardEvent as KeyEvent, type ReactNode, type RefObject } from 'react';
import { isRtl, locale, t } from '../../shared/i18n.ts';
import { splitSignature } from '../../shared/signature.ts';
import type { Category, Folder, LocalDraft, MessageFull, MessageSummary, OutboxItem } from '../../shared/types.ts';
import { answer, api, change, dayGroup, emptyMail, folderTree, idsOf, isoDay, nameOf, refresh, useGet, when, mainAccount, openWindow, tell, type Left } from './api.ts';
import { useApp } from './app.tsx';
import { Gather } from './gather.tsx';
import { Digest } from './notes.tsx';
import { FolderItems, MoreItems, OrganizeDialogs, SearchDialog, offerRule, StepItems, TopSenders, useSteps, useWish, type Asked } from './organize.tsx';
import { Overview } from './overview.tsx';
import { Reader } from './reader.tsx';
import { Avatar, Bones, Button, Dialog, dragCard, Empty, Failed, IconButton, Marked, Menu, Slide, useUi, type UiState } from './ui.tsx';

export type Action = { type: 'read' | 'unread' | 'flag' | 'unflag' | 'pin' | 'unpin' | 'archive' | 'junk' | 'unsnooze' } | { type: 'delete'; forever?: boolean } | { type: 'move'; folderId: number } | { type: 'snooze'; until: number } | { type: 'category' | 'uncategory'; categoryId: number } | { type: 'due'; day: string | null };
type Place = { view: 'inbox' | 'ai' | 'flagged' | 'snoozed' } | { folderId: number } | { categoryId: number } | { q: string } | { local: 'drafts' | 'outbox' };
type Part = 'focused' | 'other';
type Sort = 'newest' | 'oldest' | 'important' | 'from' | 'subject';
type Filter = '' | 'unread' | 'flagged' | 'attachments' | 'ai';
const PAGE = 60, MOST = 2000;
/** From the trash, or without one, a message goes for good, so the question comes first. Null if it is to stay. */
const certain = async (ui: UiState, rows: MessageSummary[], action: Action, folders: Folder[]): Promise<Action | null> => action.type !== 'delete' || !rows.some((r) => folders.find((f) => f.id === r.folderId)?.role === 'trash' || !folders.some((f) => f.accountId === r.accountId && f.role === 'trash')) ? action
  : await ui.ask(t('Delete for good? This cannot be undone.'), t('Delete')) ? { ...action, forever: true } : null;
const LEAVES: Action['type'][] = ['archive', 'junk', 'delete', 'move', 'snooze'];

/** Like `RANK` in the store. */
const rankOf = (r: MessageSummary) => (r.flagged ? 0 : r.answered ? 2 : r.importance === 'high' ? 0 : r.ai && r.ai.status !== 'skipped' ? { high: 0, normal: 1, low: 2 }[r.ai.priority ?? 'normal'] : 1);
export function snoozeTimes(): [string, number][] {
  const at = (days: number, hour: number) => { const d = new Date(); d.setDate(d.getDate() + days); d.setHours(hour, 0, 0, 0); return d.getTime(); };
  const toMonday = ((8 - new Date().getDay()) % 7) || 7;
  return [...(new Date().getHours() < 16 ? [[t('This evening, 6 pm'), at(0, 18)] as [string, number]] : []), [t('Tomorrow, 8 am'), at(1, 8)], [t('Monday, 8 am'), at(toMonday, 8)], [t('In one week'), at(7, 8)]];
}

export function MailPage() {
  const { boot, compose, wanted, want, query, setQuery } = useApp();
  const ui = useUi();
  const [place, setPlace] = useState<Place>({ view: 'inbox' });
  const [filter, setFilter] = useState<Filter>('');
  const [search, setSearch] = useState(query.trim());
  const [part, setPart] = useState<Part>('focused');
  const [sort, setSort] = useState<Sort>('newest');
  const [keep, setKeep] = useState<{ id: number | null; name: string; query: string } | null>(null);
  const [counting, setCounting] = useState(false);
  const [editing, setEditing] = useState<Folder | null>(null);
  const [limit, setLimit] = useState(PAGE);
  const [open, setOpen] = useState<number | null>(null);
  const [marked, setMarked] = useState<Set<number>>(new Set());
  const [drawer, setDrawer] = useState(false);
  // Folded, the folders come over the list when they are needed, as in a small window.
  const [folded, setFolded] = useState(() => localStorage.getItem('folders') === 'folded');
  const fold = (yes: boolean) => { setFolded(yes); setDrawer(false); localStorage.setItem('folders', yes ? 'folded' : 'open'); };
  const [width, setWidth] = useState(() => lastSize(LIST)), [height, setHeight] = useState(() => lastSize(ROWS)), pane = boot.settings.readingPane;
  const listRef = useRef<HTMLDivElement>(null);
  const wish = useWish();

  useEffect(() => { const timer = setTimeout(() => setSearch(query.trim()), 220); return () => clearTimeout(timer); }, [query]);
  useEffect(() => {
    setLimit(PAGE);
    // On a small window the open message covers the results.
    if (search && matchMedia('(max-width: 760px)').matches) setOpen(null);
  }, [search]);
  const isLocal = 'local' in place && !search;
  const divided = boot.settings.focusedInbox && !search && 'view' in place && place.view === 'inbox';
  const path = useMemo(() => {
    if ('local' in place && !search) return null;
    const p = new URLSearchParams(search ? { q: search } : Object.entries(place).map(([k, v]) => [k, String(v)]));
    if (filter) p.set('filter', filter);
    if (divided) p.set('part', part);
    if (sort !== 'newest') p.set('sort', sort);
    p.set('limit', String(limit));
    return `/messages?${p}`;
  }, [place, search, filter, limit, divided, part, sort]);
  const { data, isPending, error, refetch } = useGet<MessageSummary[]>('list', path);
  // Only free words are marked; from:smith and the like already say where they fit.
  const words = useMemo(() => search.replace(/[\p{L}]+:("[^"]*"|\S*)/gu, ' '), [search]);
  const rows = useMemo(() => (isLocal ? [] : data ?? []), [data, isLocal]);

  const today = new Date().toDateString(), pins = !search && (('view' in place && place.view === 'inbox') || 'folderId' in place);
  const days = useMemo(() => rows.map((r) => (r.pinned && pins ? t('Pinned') : sort === 'newest' || sort === 'oldest' ? dayGroup(r.date) : sort === 'important' ? [t('Important'), t('Normal'), t('Can wait')][rankOf(r)]! : '')), [rows, today, sort, pins]);

  const choose = (p: Place) => { setPlace(p); setQuery(''); setSearch(''); setFilter(''); setLimit(PAGE); setMarked(new Set()); setOpen(null); setDrawer(false); listRef.current?.scrollTo(0, 0); };
  useEffect(() => { if (wanted) { setMarked(new Set()); setOpen(wanted); want(null); } }, [wanted, want]);

  /** Where the open message is in the list, or was before it left. */
  const spot = useRef(0);
  useEffect(() => { const at = rows.findIndex((r) => r.id === open); if (at >= 0 || !open) spot.current = Math.max(at, 0); }, [rows, open]);
  /** The open message goes with those that leave the list; the next one takes its place. */
  const goOn = (ids: number[]) => {
    const gone = new Set(ids), here = rows.findIndex((r) => r.id === open), at = here < 0 ? spot.current - 1 : here;
    if (!open || !gone.has(open)) return;
    // With nothing open, the keys act on the line that has the focus. That must not be one from earlier.
    if (boot.settings.afterMove === 'list' && focused()) (document.activeElement as HTMLElement).blur();
    setOpen(boot.settings.afterMove === 'list' ? null : rows.slice(at + 1).find((r) => !gone.has(r.id))?.id ?? rows.slice(0, Math.max(at, 0)).reverse().find((r) => !gone.has(r.id))?.id ?? null);
  };
  const latest = useRef(goOn);
  latest.current = goOn;
  useEffect(() => { const channel = new BroadcastChannel('left'); channel.onmessage = (e: MessageEvent<Left>) => { if (e.data.ids) latest.current(e.data.ids); }; return () => channel.close(); }, []);
  const act = async (targets: MessageSummary[], wish: Action, done?: string) => {
    const action = targets.length ? await certain(ui, targets, wish, boot.folders) : null;
    if (!action) return;
    if (LEAVES.includes(action.type)) { latest.current(targets.map((x) => x.id)); setMarked(new Set()); }
    const ok = await change(ui, idsOf(targets), action, done);
    if (ok && action.type === 'move') void offerRule(ui, targets, action.folderId, boot.folders);
  };
  const steps = useSteps(act);
  const current = rows.find((r) => r.id === open);
  // Read under the filter “Unread” or opened from a notification, the open message is not in the list. The keys still belong to it.
  const full = useGet<MessageFull[]>('thread', open && !current ? `/messages/${open}/thread` : null).data?.find((m) => m.id === open);
  const shown: MessageSummary | undefined = current ?? (full && { ...full, threadCount: 1, threadUnread: Number(!full.seen), ai: null });
  const selection = marked.size ? rows.filter((r) => marked.has(r.id)) : shown ? [shown] : [];

  const openRow = (r: MessageSummary) => {
    setMarked(new Set()); setOpen(r.id);
    if (r.threadUnread && boot.settings.markRead === 'now') void act([r], { type: 'read' });
  };
  // Whoever only looks in and moves on has not read it.
  const read = useRef(() => {});
  read.current = () => { if (shown?.threadUnread) void act([shown], { type: 'read' }); };
  useEffect(() => { if (!open || boot.settings.markRead !== 'delay') return; const timer = setTimeout(() => read.current(), 4000); return () => clearTimeout(timer); }, [open, boot.settings.markRead]);
  // Without a reading pane the message covers the list; on the way back the focus returns to its row.
  const back = () => { setOpen(null); requestAnimationFrame(() => document.getElementById(`m${open}`)?.focus()); };
  const write = () => { const a = mainAccount(boot, 'folderId' in place ? place.folderId : undefined); compose(emptyMail(a.id, a.signature)); };
  const reply = async (mode: 'reply' | 'replyAll' | 'forward') => {
    if (!shown) return;
    const m = await ui.attempt(api<MessageFull>('GET', `/messages/${shown.id}`));
    if (m) compose(answer(m, mode, boot));
  };
  const step = (by: number) => {
    if (pane === 'off' && !open) {
      const at = rows.findIndex((r) => r.id === focused()), next = rows[Math.min(Math.max(at + by, 0), rows.length - 1)];
      document.getElementById(`m${next?.id}`)?.focus();
      return;
    }
    const i = rows.findIndex((r) => r.id === open), at = i >= 0 ? i + by : by > 0 ? spot.current : spot.current - 1, next = rows[Math.min(Math.max(at, 0), rows.length - 1)];
    if (next) { openRow(next); document.getElementById(`m${next.id}`)?.focus(); }
  };

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.target as HTMLElement).closest('input, textarea, select, [contenteditable], dialog, .compose:not(.folded)') || document.querySelector('.compose-desk')) return;
      const mod = e.ctrlKey || e.metaKey, key = e.key.toLowerCase();
      const run = (fn: () => unknown) => { e.preventDefault(); void fn(); };
      // Ctrl+Shift+1 to 9 run the quick steps, whatever the digit looks like with Shift.
      const quick = mod && e.shiftKey && /^Digit[1-9]$/.test(e.code) && boot.quickSteps[Number(e.code.slice(5)) - 1];
      if (quick) return run(() => steps(quick, selection));
      if (mod && !e.shiftKey && key === 'a' && rows.length) return run(() => setMarked(new Set(rows.map((r) => r.id))));
      if (mod && key === 'n') return run(() => write());
      if (mod && key === 'r') return run(() => reply(e.shiftKey ? 'replyAll' : 'reply'));
      if (mod && e.shiftKey && key === 'f') return run(() => reply('forward'));
      if (mod || e.altKey) return;
      if (e.key === 'ArrowDown') return run(() => step(1));
      if (e.key === 'ArrowUp') return run(() => step(-1));
      const at = selection.length || open ? -1 : rows.findIndex((r) => r.id === focused()), chosen = at < 0 ? selection : [rows[at]!];
      const leave = (a: Action, done: string) => { if (at >= 0) document.getElementById(`m${(rows[at + 1] ?? rows[at - 1])?.id}`)?.focus(); return act(chosen, a, done); };
      if (e.key === 'Delete') return run(() => leave({ type: 'delete' }, t('Deleted')));
      if (key === 'e') return run(() => leave({ type: 'archive' }, t('Archived')));
      if (key === 'u') return run(() => act(chosen, { type: 'unread' }));
      if (key === 'm') return run(() => act(chosen, { type: chosen[0]?.flagged ? 'unflag' : 'flag' }));
      if (e.key === 'Escape') { setMarked(new Set()); if (open) back(); }
    };
    addEventListener('keydown', onKey);
    return () => removeEventListener('keydown', onKey);
  });

  const title = 'view' in place ? { inbox: boot.accounts.length > 1 ? t('All inboxes') : t('Inbox'), ai: t('Drafts ready'), flagged: t('Flagged'), snoozed: t('Snoozed') }[place.view]
    : 'folderId' in place ? boot.folders.find((f) => f.id === place.folderId)?.name ?? '' : 'categoryId' in place ? boot.categories.find((c) => c.id === place.categoryId)?.name ?? '' : 'q' in place ? boot.searches.find((s) => s.query === place.q)?.name ?? t('Search results') : place.local === 'drafts' ? t('Drafts') : t('Outbox');
  const EmptyIcon = search ? Search : 'view' in place ? { inbox: Inbox, ai: PenLine, flagged: Flag, snoozed: Clock }[place.view] : 'folderId' in place ? ROLE_ICONS[boot.folders.find((f) => f.id === place.folderId)?.role ?? 'none'] : 'categoryId' in place ? Tag : Inbox;
  // The rows only get what stays the same between two drawings; otherwise every key press would draw all of them again.
  const onRow = { act, drag: (r: MessageSummary, e: DragEvent) => { const ids = marked.has(r.id) ? [...marked] : [r.id]; e.dataTransfer.setData('application/x-chatlook', JSON.stringify(ids)); dragCard(e, r.subject || t('(No subject)'), ids.length);
    // Later, because a page that changes at once ends the dragging.
    if (folded || matchMedia('(max-width: 1180px)').matches) setTimeout(() => setDrawer(true)); },
    open: (r: MessageSummary, e: { ctrlKey: boolean; metaKey: boolean; shiftKey: boolean }) => {
      if (e.ctrlKey || e.metaKey) {
        const n = new Set(marked.size ? marked : open ? [open] : []); if (!n.delete(r.id)) n.add(r.id);
        // With one left there is no pile any more: what is chosen and what is shown have to be the same message.
        if (n.size === 1 && open) { setOpen([...n][0]!); setMarked(new Set()); } else setMarked(n);
      }
      else if (e.shiftKey && open) { const a = rows.findIndex((x) => x.id === open), b = rows.findIndex((x) => x.id === r.id); setMarked(new Set(rows.slice(Math.min(a, b), Math.max(a, b) + 1).map((x) => x.id))); } else openRow(r);
    } };
  const hand = useRef(onRow);
  useEffect(() => { hand.current = onRow; });
  let group = '';
  const folder = 'folderId' in place && !search ? boot.folders.find((f) => f.id === place.folderId) : undefined, stored = 'q' in place && !search ? boot.searches.find((s) => s.query === place.q) : undefined;
  return (
    <main className={`mail pane-${pane}${open ? ' reading' : ''}${boot.settings.compactList ? ' compact' : ''}${folded ? ' folded' : ''}`} style={{ '--list': `${width}px`, '--rows': `${height}px` } as CSSProperties}>
      <FolderPane place={search ? null : place} onChoose={choose} editing={editing} onEdited={() => setEditing(null)} open={drawer} onClose={() => setDrawer(false)} folded={folded} onFold={fold} onDropMail={(folder, ids) => { setDrawer(false); void act(rows.filter((r) => ids.includes(r.id)), { type: 'move', folderId: folder.id }, t('Moved to “{folder}”', { folder: folder.name })); }} />
      <section className="list-pane" aria-label={t('Messages')}>
        {marked.size > 1 ? (
          <div className="list-head marked">
            <strong>{t('{n} selected', { n: marked.size })}</strong>
            <RowActions rows={selection} act={act} />
            <IconButton label={t('Clear selection')} onClick={() => setMarked(new Set())}><X size={17} /></IconButton>
          </div>
        ) : (
          <div className="list-head">
            <span className="only-drawer"><IconButton label={t('Folders')} onClick={() => setDrawer(true)}><PanelLeft size={18} /></IconButton></span>
            <h1>{search ? t('Search results') : title}</h1>{search && <IconButton label={t('Close')} onClick={() => { setQuery(''); setSearch(''); }}><X size={17} /></IconButton>}
            {search && <IconButton label={t('Save search')} onClick={() => setKeep({ id: null, name: '', query: search })}><BookmarkPlus size={17} /></IconButton>}
            {stored && <IconButton label={t('Edit saved search')} onClick={() => setKeep(stored)}><Pencil size={15} /></IconButton>}
            {folder && <Menu label={t('Folder')} icon={<MoreHorizontal size={17} />}>{(close) => <FolderItems folder={folder} close={close} onEdit={() => setEditing(folder)} />}</Menu>}
            {!isLocal && (
              <select aria-label={t('Filter')} value={filter} onChange={(e) => { setFilter(e.target.value as Filter); setLimit(PAGE); }}>
                <option value="">{t('All')}</option><option value="unread">{t('Unread')}</option><option value="flagged">{t('Flagged')}</option><option value="attachments">{t('With attachment')}</option><option value="ai">{t('Draft ready')}</option>
              </select>
            )}
            {!isLocal && <Menu label={t('Sort')} icon={<ArrowDownUp size={16} />}>{(close) => ([['newest', t('Newest first')], ['oldest', t('Oldest first')], ['important', t('Most important first')], ['from', t('By sender')], ['subject', t('By subject')]] as const).map(([k, l]) => <button key={k} type="button" aria-pressed={sort === k} onClick={() => { close(); setSort(k); setLimit(PAGE); listRef.current?.scrollTo(0, 0); }}>{sort === k ? <Check size={15} /> : <i className="no-icon" />}{l}</button>)}</Menu>}
          </div>
        )}
        {divided && marked.size < 2 && <div className="parts"><div className="segments">{([['focused', t('Focused')], ['other', t('Other')]] as const).map(([k, l]) => <button key={k} type="button" aria-pressed={part === k} onClick={() => { setPart(k); setLimit(PAGE); setMarked(new Set()); listRef.current?.scrollTo(0, 0); }}>{l}{k === 'other' && boot.counts.other > 0 && <b>{boot.counts.other.toLocaleString(locale())}</b>}</button>)}</div></div>}
        {divided && part === 'other' && rows.length > 0 && <Digest onSenders={() => setCounting(true)} />}
        <div className="list" ref={listRef} role="listbox" aria-label={title} aria-multiselectable tabIndex={-1} onDragEnd={() => setDrawer(false)}>
          {isLocal && 'local' in place ? <LocalList kind={place.local} /> : error && !data ? <Failed error={error} refetch={refetch} />
            : !rows.length ? isPending ? Array.from({ length: 7 }, (_, i) => <Bones key={i} lines={3} face />) : <Empty icon={<EmptyIcon size={28} strokeWidth={1.5} />} title={search ? t('Nothing found') : filter ? t('Nothing matches this filter') : t('Nothing to do here')}>{search && <><ServerSearch key={search} q={search} />{boot.settings.aiEnabled && !/\w:/.test(search) && <Button disabled={wish.busy} icon={<Sparkles size={15} />} onClick={() => void wish.ask(search)}>{t('Let the AI search')}</Button>}</>}</Empty>
              : rows.map((r, i) => {
                const g = days[i], head = g && g !== group && <div className="day" role="presentation">{g}</div>;
                group = g!;
                return (
                  <div key={r.id} role="presentation">
                    {head}
                    <Row r={r} words={words} on={r.id === open} marked={marked.has(r.id)} folders={boot.folders} categories={boot.categories} hand={hand} />
                  </div>
                );
              })}
          <Slide of={JSON.stringify([place, search, filter, part, sort, limit])} count={rows.length} />
          {rows.length >= limit && limit < MOST && <More key={limit} onMore={() => setLimit(Math.min(limit * 2, MOST))} />}
          {!!search && rows.length > 0 && rows.length < limit && <div className="more-hint"><ServerSearch key={search} q={search} /></div>}
          {rows.length >= MOST && <p className="more-hint">{t('Use the search to find older messages, e.g. “before:2026-01-31”.')}</p>}
        </div>
      </section>
      {pane === 'bottom' ? <Splitter key="rows" size={height} range={ROWS} onChange={setHeight} flat /> : <Splitter key="list" size={width} range={LIST} onChange={setWidth} />}
      <section className="read-pane" aria-label={t('Reading pane')}>
        {marked.size > 1 ? <Chosen rows={selection} act={act} onClear={() => setMarked(new Set())} /> : open ? <Reader id={open} key={open} act={act} summary={current} onBack={back} actions={(m) => <RowActions full={m} onGone={() => setOpen(null)} rows={[current ?? { ...m, threadCount: 1, threadUnread: 0, ai: null }]} act={act} />} />
          : <Overview onOpen={setOpen} onDrafts={() => choose({ view: 'ai' })} />}
      </section>
      {counting && <TopSenders onClose={() => setCounting(false)} />}
      {keep && <SearchDialog value={keep} onClose={() => setKeep(null)} onGone={() => choose({ view: 'inbox' })} />}
    </main>
  );
}

/** One message in a window of its own. It closes when the message has gone elsewhere. */
export function MailWindow({ id }: { id: number }) {
  const ui = useUi(), { boot, compose } = useApp();
  const leave = () => { if (!document.querySelector('.compose')) window.close(); };
  const mail = useGet<MessageFull[]>('thread', `/messages/${id}/thread`).data?.find((m) => m.id === id), subject = mail?.subject;
  useEffect(() => { document.title = subject || 'ChatLook'; }, [subject]);
  const act = async (rows: MessageSummary[], wish: Action, done?: string) => {
    const action = await certain(ui, rows, wish, boot.folders);
    if (!action) return;
    if (!LEAVES.includes(action.type)) return void await change(ui, idsOf(rows), action, done);
    const r = await ui.attempt(api<{ undo: number | null; error?: string }>('POST', '/messages/actions', { ids: idsOf(rows), action }));
    if (!r) return;
    tell({ ids: idsOf(rows), done, error: r.error, undo: r.undo }); leave();
  };
  // The same keys as in the main window.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!mail || e.defaultPrevented || e.altKey || (e.target as HTMLElement).closest('input, textarea, select, [contenteditable], dialog, .compose:not(.folded)') || document.querySelector('.compose-desk')) return;
      const mod = e.ctrlKey || e.metaKey, key = e.key.toLowerCase(), rows = [{ ...mail, threadCount: 1, threadUnread: 0, ai: null }];
      const answers = mod && (key === 'r' ? e.shiftKey ? 'replyAll' : 'reply' : key === 'f' && e.shiftKey ? 'forward' : null);
      const run = answers ? () => compose(answer(mail, answers, boot)) : mod ? null : ({
        delete: () => act(rows, { type: 'delete' }, t('Deleted')), e: () => act(rows, { type: 'archive' }, t('Archived')), u: () => act(rows, { type: 'unread' }),
        m: () => act(rows, { type: mail.flagged ? 'unflag' : 'flag' }), escape: leave } as Record<string, () => unknown>)[key];
      if (run) { e.preventDefault(); void run(); }
    };
    addEventListener('keydown', onKey);
    return () => removeEventListener('keydown', onKey);
  });
  return <main className="page alone"><section className="read-pane" aria-label={t('Message')}><Reader id={id} act={act} summary={undefined} onBack={leave} actions={(m) => <RowActions full={m} onGone={leave} rows={[{ ...m, threadCount: 1, threadUnread: 0, ai: null }]} act={act} />} /></section></main>;
}

/** Several messages at once: a pile instead of the one that happened to be open. */
function Chosen({ rows, act, onClear }: { rows: MessageSummary[]; act: (rows: MessageSummary[], a: Action, done?: string) => Promise<void>; onClear: () => void }) {
  return (
    <div className="several">
      <div className="pile" aria-hidden>{rows.slice(0, 4).reverse().map((r) => <div key={r.id}><Avatar {...r.from} /><span><b>{nameOf(r.from)}</b><small dir="auto">{r.subject || t('(No subject)')}</small></span></div>)}</div>
      <h1>{t('{n} selected', { n: rows.length })}</h1>
      <div className="buttons"><RowActions rows={rows} act={act} /></div>
      <Gather key={rows.map((r) => r.id).join()} rows={rows} onDone={onClear} />
      <Button kind="quiet" onClick={onClear}>{t('Clear selection')}</Button>
    </div>
  );
}

/** Only recent mail is kept on this computer; the rest is searched where it is. */
function ServerSearch({ q }: { q: string }) {
  const { boot } = useApp();
  const ui = useUi();
  const [state, setState] = useState<'idle' | 'busy' | { found: number; complete: boolean }>('idle');
  if (boot.demo) return null;
  if (typeof state === 'object') return <p>{state.found ? t('Older messages loaded from the server: {n}', { n: state.found }) : t('There are no further matches on the server either.')}{!state.complete && ` ${t('There may be more; narrow down the search.')}`}</p>;
  return (
    <Button disabled={state === 'busy'} icon={<Search size={15} />} onClick={async () => {
      setState('busy');
      const r = await ui.attempt(api<{ found: number; complete: boolean }>('POST', '/search', { q, folderId: null }));
      setState(r ?? 'idle');
      if (r?.found) refresh('list', 'boot');
    }}>{state === 'busy' ? t('Searching the server …') : t('Search older messages on the server')}</Button>
  );
}

interface Range { min: number; normal: number; max: number; key: string }
const LIST: Range = { min: 290, normal: 390, max: 620, key: 'list-width' }, ROWS: Range = { min: 150, normal: 320, max: 900, key: 'list-height' };
const within = (n: number, r: Range) => Math.round(Math.min(Math.max(n, r.min), r.max));
const lastSize = (r: Range) => within(Number(localStorage.getItem(r.key)) || r.normal, r);
/** The message whose row has the focus. */
const focused = () => Number(document.activeElement?.id.match(/^m(\d+)$/)?.[1]) || null;

/** Between list and message: drag, arrow keys, or double-click for the normal size. Flat: the list is above. */
function Splitter({ size, range, onChange, flat = false }: { size: number; range: Range; onChange: (n: number) => void; flat?: boolean }) {
  const from = useRef<{ at: number; size: number } | null>(null);
  const set = (n: number) => { const next = within(n, range); onChange(next); localStorage.setItem(range.key, String(next)); };
  const sign = () => (!flat && isRtl() ? -1 : 1), at = (e: { clientX: number; clientY: number }) => (flat ? e.clientY : e.clientX);
  return (
    <div className={`splitter${flat ? ' flat' : ''}`} role="separator" aria-orientation={flat ? 'horizontal' : 'vertical'} aria-label={t('Messages')} aria-valuemin={range.min} aria-valuemax={range.max} aria-valuenow={size} tabIndex={0}
      onPointerDown={(e) => { if (e.button) return; e.currentTarget.setPointerCapture(e.pointerId); const r = e.currentTarget.previousElementSibling!.getBoundingClientRect(); from.current = { at: at(e), size: flat ? r.height : r.width }; }}
      onPointerMove={(e) => { if (from.current) set(from.current.size + (at(e) - from.current.at) * sign()); }}
      onLostPointerCapture={() => { from.current = null; }}
      onDoubleClick={() => set(range.normal)}
      onKeyDown={(e) => { const by = (flat ? { ArrowUp: -16, ArrowDown: 16 } : { ArrowLeft: -16, ArrowRight: 16 } as Record<string, number>)[e.key as 'ArrowUp']; if (by) { e.preventDefault(); e.stopPropagation(); set(size + by * sign()); } }} />
  );
}

const ROLE_ICONS = { inbox: Inbox, sent: Send, drafts: FilePen, trash: Trash2, junk: ShieldAlert, archive: Archive, outbox: Send, none: FolderClosed };
function FolderIcon({ role }: { role: Folder['role'] }) { const Icon = ROLE_ICONS[role ?? 'none']; return <Icon size={16} strokeWidth={1.8} />; }

function FolderItem({ to, icon, label, count, mark, depth = 0, folder, at, onChoose, onDropMail, onEdit }: { to: Place; icon?: ReactNode; label: string; count?: number; mark?: boolean; depth?: number; folder?: Folder; at: string; onChoose: (p: Place) => void; onDropMail: (f: Folder, ids: number[]) => void; onEdit: (f: Folder) => void }) {
  const [over, setOver] = useState(false);
  const drop = folder && {
    onDragOver: (e: DragEvent) => { if (e.dataTransfer.types.includes('application/x-chatlook')) { e.preventDefault(); setOver(true); } },
    onDragLeave: () => setOver(false),
    onDrop: (e: DragEvent) => { e.preventDefault(); setOver(false); onDropMail(folder, JSON.parse(e.dataTransfer.getData('application/x-chatlook')) as number[]); },
  };
  return (
    <button type="button" className={`folder${over ? ' over' : ''}`} style={{ paddingInlineStart: 12 + depth * 14 }} aria-current={JSON.stringify(to) === at || undefined} onClick={() => onChoose(to)} {...drop}
      onContextMenu={folder && !folder.role ? (e) => { e.preventDefault(); onEdit(folder); } : undefined}>
      {icon}<span title={label} dir="auto">{label}</span>{!!count && <b className={mark ? 'mark' : ''}>{count.toLocaleString(locale())}</b>}
    </button>
  );
}

function FolderPane({ place, onChoose, open, onClose, folded, onFold, onDropMail, editing, onEdited }: { folded: boolean; onFold: (yes: boolean) => void; editing: Folder | null; onEdited: () => void; place: Place | null; onChoose: (p: Place) => void; open: boolean; onClose: () => void; onDropMail: (f: Folder, ids: number[]) => void }) {
  const { boot, compose } = useApp();
  const ui = useUi();
  const [edit, setEdit] = useState<{ accountId: number; folder: Folder | null; name: string } | null>(null);
  useEffect(() => { if (editing) { setEdit({ accountId: editing.accountId, folder: editing, name: editing.name }); onEdited(); } }, [editing, onEdited]);
  const [syncing, setSyncing] = useState(false);
  const items = { at: JSON.stringify(place), onChoose, onDropMail, onEdit: (f: Folder) => setEdit({ accountId: f.accountId, folder: f, name: f.name }) };
  useEffect(() => {
    if (!open) return;
    const key = (e: KeyboardEvent) => { if (e.key === 'Escape' && !document.querySelector('dialog[open]')) { e.stopPropagation(); onClose(); } };
    document.addEventListener('keydown', key, true);
    return () => document.removeEventListener('keydown', key, true);
  });
  const sync = async () => { setSyncing(true); await ui.attempt(api('POST', '/sync')); setSyncing(false); };
  const { counts } = boot, favorites = boot.folders.filter((f) => f.favorite);
  const s = { size: 16, strokeWidth: 1.8 };
  return (
    <>
      {open && <div className="scrim" onClick={onClose} />}
      <aside className={`folders${open ? ' open' : ''}`} aria-label={t('Folders')}>
        <div className="folders-top">
          <Button kind="main" icon={<PenLine size={16} />} onClick={() => { const a = mainAccount(boot, place && 'folderId' in place ? place.folderId : undefined); compose(emptyMail(a.id, a.signature)); onClose(); }}>{t('New message')}</Button>
          <IconButton label={t('Send and receive')} onClick={() => void sync()} disabled={syncing}><RefreshCw size={16} className={syncing ? 'spin' : ''} /></IconButton>
          <span className="fold"><IconButton label={folded ? t('Keep folders visible') : t('Hide folders')} onClick={() => onFold(!folded)}>{folded ? <PanelLeftOpen size={16} /> : <PanelLeftClose size={16} />}</IconButton></span>
        </div>
        <div className="folders-scroll">
          <FolderItem {...items} to={{ view: 'inbox' }} icon={<Inbox {...s} />} label={boot.accounts.length > 1 ? t('All inboxes') : t('Inbox')} count={boot.folders.filter((f) => f.role === 'inbox').reduce((n, f) => n + f.unread, 0)} />
          <FolderItem {...items} to={{ view: 'ai' }} icon={<PenLine {...s} />} label={t('Drafts ready')} count={counts.aiReady} mark />
          <FolderItem {...items} to={{ view: 'flagged' }} icon={<Flag {...s} />} label={t('Flagged')} count={counts.flagged} />
          <FolderItem {...items} to={{ view: 'snoozed' }} icon={<Clock {...s} />} label={t('Snoozed')} count={counts.snoozed} />
          {counts.drafts > 0 && <FolderItem {...items} to={{ local: 'drafts' }} icon={<MailIcon {...s} />} label={t('Drafts')} count={counts.drafts} />}
          {counts.outbox > 0 && <FolderItem {...items} to={{ local: 'outbox' }} icon={<Send {...s} />} label={t('Outbox')} count={counts.outbox} />}
          {favorites.length + boot.searches.length > 0 && (
            <div className="account"><h2><span>{t('Favorites')}</span></h2>
              {favorites.map((f) => <FolderItem {...items} key={f.id} to={{ folderId: f.id }} icon={<FolderIcon role={f.role} />} label={boot.accounts.length > 1 ? `${f.name} (${boot.accounts.find((a) => a.id === f.accountId)?.email ?? ''})` : f.name} count={f.role === 'drafts' ? f.total : f.unread} folder={f} />)}
              {boot.searches.map((x) => <FolderItem {...items} key={`s${x.id}`} to={{ q: x.query }} icon={<Search {...s} />} label={x.name} />)}
            </div>
          )}
          {boot.accounts.map((a) => (
            <div key={a.id} className="account">
              <h2 title={a.error ?? a.email}>
                <span className={`dot ${a.state}`} role="img" aria-label={{ online: t('Connected'), connecting: t('Connecting'), offline: t('Offline'), 'auth-error': t('Sign-in required') }[a.state]} />
                <span dir="ltr">{a.email}</span>
                <IconButton label={t('New folder')} onClick={() => setEdit({ accountId: a.id, folder: null, name: '' })}><FolderPlus size={14} /></IconButton>
              </h2>
              {a.error && (a.state === 'auth-error' ? <a className="account-error" href="#/settings/accounts" dir="auto">{a.error}</a> : <p className="account-error quiet" dir="auto">{a.error}</p>)}
              {folderTree(boot.folders, a.id).map(({ folder: f, depth }) => <FolderItem {...items} key={f.id} to={{ folderId: f.id }} icon={<FolderIcon role={f.role} />} label={f.name} count={f.role === 'drafts' ? f.total : f.unread} depth={depth} folder={f} />)}
            </div>
          ))}
          {boot.categories.length > 0 && (
            <div className="account"><h2><span>{t('Categories')}</span></h2>
              {boot.categories.map((c) => <FolderItem {...items} key={c.id} to={{ categoryId: c.id }} icon={<i className="swatch" style={{ background: c.color }} />} label={c.name} />)}
            </div>
          )}
        </div>
      </aside>
      {edit && (
        <Dialog title={edit.folder ? t('Edit folder') : t('New folder')} onClose={() => setEdit(null)} footer={<>
          {edit.folder && <Button kind="danger" onClick={async () => { if (await ui.ask(t('Delete “{folder}” and all messages in it?', { folder: edit.folder!.name }), t('Delete folder'))) { await ui.attempt(api('POST', '/folders', { type: 'delete', id: edit.folder!.id }), t('Folder deleted')); setEdit(null); } }}>{t('Delete folder')}</Button>}
          <Button kind="main" disabled={!edit.name.trim()} onClick={async () => {
            const ok = await ui.attempt(api('POST', '/folders', edit.folder ? { type: 'rename', id: edit.folder.id, name: edit.name.trim() } : { type: 'create', accountId: edit.accountId, parentId: null, name: edit.name.trim() }));
            if (ok) setEdit(null);
          }}>{edit.folder ? t('Rename') : t('Create')}</Button></>}>
          <label className="field"><span>{t('Name')}</span><input autoFocus value={edit.name} onChange={(e) => setEdit({ ...edit, name: e.target.value })} /></label>
        </Dialog>
      )}
    </>
  );
}

/** The folders where messages of this sender usually end up. */
function Usual({ id, onPick }: { id: number; onPick: (f: Folder) => void }) {
  const { boot } = useApp(), list = (useGet<number[]>('list', `/messages/${id}/folders`).data ?? []).flatMap((x) => boot.folders.find((f) => f.id === x) ?? []);
  return list.length > 0 && <><span className="menu-title">{t('Usual for this sender')}</span>{list.map((f) => <button key={f.id} type="button" onClick={() => onPick(f)}><FolderIcon role={null} />{f.name}</button>)}<span className="menu-title">{t('All folders')}</span></>;
}

function RowActions({ rows, act, full, onGone = () => {} }: { full?: MessageFull; onGone?: () => void; rows: MessageSummary[]; act: (rows: MessageSummary[], a: Action, done?: string) => Promise<void> }) {
  const { boot } = useApp();
  const [asked, setAsked] = useState<Asked>(null);
  const r = rows[0];
  if (!r) return null;
  const one = rows.every((x) => x.accountId === r.accountId);
  const flagged = rows.every((x) => x.flagged), unread = rows.some((x) => !x.seen);
  return (
    <div className="actions">
      <IconButton label={t('Archive (E)')} onClick={() => void act(rows, { type: 'archive' }, t('Archived'))}><Archive size={17} /></IconButton>
      <IconButton label={t('Delete (Del)')} onClick={() => void act(rows, { type: 'delete' }, t('Deleted'))}><Trash2 size={17} /></IconButton>
      <IconButton label={flagged ? t('Remove flag (M)') : t('Flag (M)')} on={flagged} onClick={() => void act(rows, { type: flagged ? 'unflag' : 'flag' })}><Flag size={17} /></IconButton>
      <Menu label={t('Snoozed')} icon={<Clock size={17} />}>{(close) => <>
        {snoozeTimes().map(([label, until]) => <button key={label} type="button" onClick={() => { close(); void act(rows, { type: 'snooze', until }, t('Coming back: {when}', { when: label })); }}>{label}</button>)}
        <button type="button" onClick={() => { close(); setAsked('snooze'); }}>{t('Pick a date …')}</button>
        {rows.some((x) => x.snoozedUntil) && <button type="button" onClick={() => { close(); void act(rows, { type: 'unsnooze' }); }}>{t('Back to the inbox')}</button>}
      </>}</Menu>
      {one && <Menu label={t('Move')} icon={<FolderInput size={17} />}>{(close) => <><Usual id={r.id} onPick={(folder) => { close(); void act(rows, { type: 'move', folderId: folder.id }, t('Moved to “{folder}”', { folder: folder.name })); }} />{folderTree(boot.folders, r.accountId).filter(({ folder }) => folder.id !== r.folderId)
        .map(({ folder, depth }) => <button key={folder.id} type="button" style={{ paddingInlineStart: 12 + depth * 12 }} onClick={() => { close(); void act(rows, { type: 'move', folderId: folder.id }, t('Moved to “{folder}”', { folder: folder.name })); }}><FolderIcon role={folder.role} />{folder.name}</button>)}</>}</Menu>}
      <Menu label={t('More actions')} icon={<MoreHorizontal size={17} />}>{(close) => <>
        <StepItems rows={rows} act={act} close={close} />
        <button type="button" onClick={() => { close(); void act(rows, { type: unread ? 'read' : 'unread' }); }}><MailOpen size={15} />{unread ? t('Mark as read') : t('Mark as unread')}</button>
        <button type="button" onClick={() => { close(); void act(rows, { type: 'junk' }, t('Moved to junk')); }}><ShieldAlert size={15} />{t('Move to junk')}</button>
        <button type="button" onClick={() => { close(); void act(rows, { type: rows.every((x) => x.pinned) ? 'unpin' : 'pin' }); }}>{rows.every((x) => x.pinned) ? <PinOff size={15} /> : <Pin size={15} />}{rows.every((x) => x.pinned) ? t('Unpin') : t('Pin to the top')}</button>
        {boot.categories.length > 0 && <hr />}
        {boot.categories.map((c) => { const has = rows.every((x) => x.categoryIds.includes(c.id)); return <button key={c.id} type="button" onClick={() => { close(); void act(rows, { type: has ? 'uncategory' : 'category', categoryId: c.id }); }}><Tag size={15} style={{ color: c.color }} />{has ? t('Remove {name}', { name: c.name }) : c.name}</button>; })}
        {full ? <MoreItems m={full} many={r.threadCount > 1} close={close} ask={setAsked} onGone={onGone} /> : <><hr /><button type="button" onClick={() => { close(); setAsked('due'); }}><AlarmClock size={15} />{t('Flag with a date …')}</button></>}
      </>}</Menu>
      {asked && <OrganizeDialogs what={asked} rows={rows} full={full} act={act} onClose={() => setAsked(null)} onGone={onGone} />}
    </div>
  );
}

/** Loads older messages shortly before the end of the list comes into sight. */
function More({ onMore }: { onMore: () => void }) {
  const ref = useRef<HTMLButtonElement>(null), more = useRef(onMore);
  useEffect(() => {
    const seen = new IntersectionObserver((l) => { if (l.some((x) => x.isIntersecting)) more.current(); }, { root: ref.current!.closest('.list'), rootMargin: '900px' });
    seen.observe(ref.current!);
    return () => seen.disconnect();
  }, []);
  return <button type="button" ref={ref} className="more" onClick={onMore}>{t('Load more')}</button>;
}

interface Hand { act: (rows: MessageSummary[], a: Action, done?: string) => Promise<void>; drag: (r: MessageSummary, e: DragEvent) => void; open: (r: MessageSummary, e: { ctrlKey: boolean; metaKey: boolean; shiftKey: boolean }) => void }
const Row = memo(function Row({ r, words, on, marked, folders, categories: all, hand }: { r: MessageSummary; words: string; on: boolean; marked: boolean; folders: Folder[]; categories: Category[]; hand: RefObject<Hand> }) {
  const act: Hand['act'] = (...x) => hand.current.act(...x), onOpen = (e: { ctrlKey: boolean; metaKey: boolean; shiftKey: boolean }) => hand.current.open(r, e);
  const sent = folders.find((f) => f.id === r.folderId)?.role === 'sent';
  const who = sent ? t('To {names}', { names: r.to.map(nameOf).join(', ') }) : nameOf(r.from);
  const categories = all.filter((c) => r.categoryIds.includes(c.id));
  const status = r.ai?.status;
  return (
    <div id={`m${r.id}`} role="option" aria-selected={on || marked} tabIndex={0} draggable onDragStart={(e) => hand.current.drag(r, e)} className={`row faced${on ? ' on' : ''}${marked ? ' marked' : ''}${r.threadUnread ? ' unread' : ''}`}
      onClick={onOpen} onDoubleClick={(e) => { if (!e.ctrlKey && !e.metaKey && !e.shiftKey) openWindow(r.id); }} onKeyDown={(e: KeyEvent) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onOpen(e); } }}>
      <Avatar name={sent ? r.to[0]?.name ?? '' : r.from.name} address={sent ? r.to[0]?.address ?? '' : r.from.address} />
      <div className="row-main">
      <div className="row-1"><span className="who"><Marked text={who} words={words} />{r.threadCount > 1 && <i>{r.threadCount}</i>}</span>
        {r.importance === 'high' && <AlertTriangle size={13} className="high" aria-label={t('Important')} />}{r.pinned && <Pin size={13} aria-label={t('Pinned')} />}{r.hasAttachments && <Paperclip size={13} aria-label={t('With attachment')} />}{r.flagged && <Flag size={13} className="flagged" aria-label={t('Flagged')} />}
        <time>{r.snoozedUntil ? t('until {when}', { when: when(r.snoozedUntil) }) : when(r.date)}</time></div>
      <div className="row-2" dir="auto"><Marked text={r.subject || t('(No subject)')} words={words} /></div>
      <div className="row-3" dir="auto"><Marked text={r.ai?.summary || r.snippet} words={words} /></div>
      {(r.flagDue || status === 'ready' || status === 'queued' || status === 'triaging' || status === 'drafting' || categories.length > 0) && (
        <div className="row-4">
          {r.flagDue && <span className={`chip${r.flagDue <= isoDay(new Date()) ? ' due' : ''}`}><Flag size={12} aria-hidden />{new Date(`${r.flagDue}T12:00:00`).toLocaleDateString(locale(), { day: 'numeric', month: 'short' })}</span>}
          {status === 'ready' && <span className="chip mark">{t('Draft ready')}</span>}
          {(status === 'queued' || status === 'triaging' || status === 'drafting') && <span className="chip busy">{status === 'drafting' ? t('Draft in progress') : status === 'triaging' ? t('Being read') : t('Waiting for AI')}</span>}
          {categories.map((c) => <span key={c.id} className="chip"><i className="swatch" style={{ background: c.color }} />{c.name}</span>)}
        </div>
      )}
      </div>
      <div className="row-hover" onClick={(e) => e.stopPropagation()} onDoubleClick={(e) => e.stopPropagation()}>
        <IconButton label={t('Archive')} tabIndex={-1} onClick={() => void act([r], { type: 'archive' }, t('Archived'))}><Archive size={15} /></IconButton>
        <IconButton label={t('Delete')} tabIndex={-1} onClick={() => void act([r], { type: 'delete' }, t('Deleted'))}><Trash2 size={15} /></IconButton>
      </div>
    </div>
  );
});

/** The beginning of a text as it stands in the list. */
const plain = (html: string) => (new DOMParser().parseFromString(html.replace(/<\/(p|div|li|h\d|td)>|<br\b[^>]*>/gi, '$& '), 'text/html').body.textContent ?? '').replace(/\s+/g, ' ').trim().slice(0, 160);

function LocalList({ kind }: { kind: 'drafts' | 'outbox' }) {
  const { boot, compose } = useApp();
  const ui = useUi();
  const saved = useGet<LocalDraft[]>('drafts', kind === 'drafts' ? '/drafts' : null), waiting = useGet<OutboxItem[]>('outbox', kind === 'outbox' ? '/outbox' : null);
  const drafts = saved.data ?? [], items = waiting.data ?? [], shown = kind === 'drafts' ? saved : waiting;
  if (!shown.data) return shown.error ? <Failed error={shown.error} refetch={shown.refetch} /> : <Bones lines={3} />;
  if (kind === 'drafts') return drafts.length ? drafts.map((d) => { const { to, subject, html, attachments } = d.payload, one = to[0], account = boot.accounts.find((a) => a.id === d.payload.accountId);
    const drop = async () => { if (await ui.attempt(api('DELETE', `/drafts/${d.id}`)) !== undefined) { refresh('drafts', 'boot'); ui.toast(t('Deleted'), { action: { label: t('Undo'), run: () => void ui.attempt(api('POST', '/drafts', { id: null, payload: d.payload, done: true }).then(() => refresh('drafts', 'boot'))) } }); } };
    return (
      <div key={d.id} className="row faced" role="option" aria-selected={false} tabIndex={0} onClick={() => compose(d.payload, d.id)} onKeyDown={(e) => { if (e.key === 'Enter') compose(d.payload, d.id); if (e.key === 'Delete') void drop(); }}>
        {one ? <Avatar name={one.name} address={one.address} /> : <span className="avatar none" aria-hidden><FilePen size={16} strokeWidth={1.8} /></span>}
        <div className="row-main">
          <div className="row-1"><span className={`who${one ? '' : ' soft'}`}>{to.map(nameOf).join(', ') || t('No recipient yet')}</span>{attachments.length > 0 && <Paperclip size={13} aria-label={t('With attachment')} />}<time>{when(d.updatedAt)}</time></div>
          <div className="row-2" dir="auto">{subject || t('(No subject)')}</div>
          <div className="row-3" dir="auto">{plain(account ? splitSignature(html, account).text : html)}</div>
        </div>
        <div className="row-hover" onClick={(e) => e.stopPropagation()}><IconButton label={t('Delete')} tabIndex={-1} onClick={() => void drop()}><Trash2 size={15} /></IconButton></div>
      </div>); }) : <Empty icon={<FilePen size={28} strokeWidth={1.5} />} title={t('No unfinished messages')} />;
  const status = (i: OutboxItem) => (i.status === 'failed' ? t('Not sent') : i.status === 'uncertain' ? t('Unclear whether sent') : i.status === 'sending' ? t('Sending') : i.sendAt > Date.now() + 120_000 ? t('Scheduled: {when}', { when: when(i.sendAt) }) : t('Waiting to be sent'));
  return items.length ? items.map((i) => (
    <div key={i.id} className="row static faced">
      <Avatar name={i.to[0]?.name ?? ''} address={i.to[0]?.address ?? ''} />
      <div className="row-main">
      <div className="row-1"><span className="who">{i.to.map(nameOf).join(', ')}</span></div>
      <div className="row-2" dir="auto">{i.subject || t('(No subject)')}</div>
      <div className={`row-3${i.status === 'failed' || i.status === 'uncertain' ? ' error' : ''}`}>{status(i)}{i.error ? `: ${i.error}` : ''}</div>
      <div className="row-buttons">
        <Button onClick={async () => { const r = await ui.attempt(api<{ payload: LocalDraft['payload'] | null }>('POST', `/outbox/${i.id}/cancel`)); if (r?.payload) compose(r.payload, null, true); }}>{t('Edit')}</Button>
        {i.status !== 'sending' && <Button onClick={async () => { if (i.status !== 'uncertain' || await ui.ask(t('The message may already have been sent. Send it once more anyway?'), t('Send now'), false)) void ui.attempt(api('POST', `/outbox/${i.id}/retry`)); }}>{t('Send now')}</Button>}
      </div>
      </div>
    </div>
  )) : <Empty icon={<Send size={28} strokeWidth={1.5} />} title={t('The outbox is empty')} />;
}
