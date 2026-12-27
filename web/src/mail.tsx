import {
  AlertTriangle, Archive, Clock, Flag, FolderInput, FolderPlus, Inbox, Mail as MailIcon, MailOpen, Menu as MenuIcon, MoreHorizontal, Paperclip, PenLine, RefreshCw, Search, Send, ShieldAlert, Tag, Trash2, X,
} from 'lucide-react';
import { useEffect, useMemo, useRef, useState, type DragEvent, type KeyboardEvent as KeyEvent, type ReactNode } from 'react';
import type { Folder, LocalDraft, MessageFull, MessageSummary, OutboxItem } from '../../shared/types.ts';
import { answer, api, dayGroup, emptyMail, folderTree, idsOf, nameOf, refresh, useGet, when } from './api.ts';
import { useApp } from './app.tsx';
import { Reader } from './reader.tsx';
import { Button, Dialog, Empty, IconButton, Menu, useUi } from './ui.tsx';

export type Action = { type: 'read' | 'unread' | 'flag' | 'unflag' | 'archive' | 'junk' | 'delete' | 'unsnooze' } | { type: 'move'; folderId: number } | { type: 'snooze'; until: number } | { type: 'category' | 'uncategory'; categoryId: number };
type Place = { view: 'inbox' | 'ai' | 'flagged' | 'snoozed' } | { folderId: number } | { categoryId: number } | { local: 'drafts' | 'outbox' };
type Filter = '' | 'unread' | 'flagged' | 'attachments' | 'ai';
const PAGE = 60;
const LEAVES: Action['type'][] = ['archive', 'junk', 'delete', 'move', 'snooze'];

export function snoozeTimes(): [string, number][] {
  const at = (days: number, hour: number) => { const d = new Date(); d.setDate(d.getDate() + days); d.setHours(hour, 0, 0, 0); return d.getTime(); };
  const toMonday = ((8 - new Date().getDay()) % 7) || 7;
  return [...(new Date().getHours() < 16 ? [['Heute Abend, 18 Uhr', at(0, 18)] as [string, number]] : []), ['Morgen, 8 Uhr', at(1, 8)], ['Montag, 8 Uhr', at(toMonday, 8)], ['In einer Woche', at(7, 8)]];
}

export function MailPage() {
  const { boot, compose, wanted, want } = useApp();
  const ui = useUi();
  const [place, setPlace] = useState<Place>({ view: 'inbox' });
  const [filter, setFilter] = useState<Filter>('');
  const [query, setQuery] = useState('');
  const [search, setSearch] = useState('');
  const [limit, setLimit] = useState(PAGE);
  const [open, setOpen] = useState<number | null>(null);
  const [marked, setMarked] = useState<Set<number>>(new Set());
  const [drawer, setDrawer] = useState(false);
  const listRef = useRef<HTMLDivElement>(null), searchRef = useRef<HTMLInputElement>(null);

  useEffect(() => { const t = setTimeout(() => setSearch(query.trim()), 220); return () => clearTimeout(t); }, [query]);
  const isLocal = 'local' in place;
  const path = useMemo(() => {
    if ('local' in place) return null;
    const p = new URLSearchParams(search ? { q: search } : Object.entries(place).map(([k, v]) => [k, String(v)]));
    if (filter) p.set('filter', filter);
    p.set('limit', String(Math.min(limit, 200)));
    return `/messages?${p}`;
  }, [place, search, filter, limit]);
  const { data, isPending, error } = useGet<MessageSummary[]>('list', path);
  const rows = useMemo(() => (isLocal ? [] : data ?? []), [data, isLocal]);

  const choose = (p: Place) => { setPlace(p); setQuery(''); setSearch(''); setFilter(''); setLimit(PAGE); setMarked(new Set()); setOpen(null); setDrawer(false); listRef.current?.scrollTo(0, 0); };
  useEffect(() => { if (wanted) { setOpen(wanted); want(null); } }, [wanted, want]);

  const act = async (targets: MessageSummary[], action: Action, done?: string) => {
    if (!targets.length) return;
    if (LEAVES.includes(action.type)) {
      const gone = new Set(targets.map((t) => t.id)), at = rows.findIndex((r) => r.id === open);
      if (open && gone.has(open)) setOpen(rows.slice(at + 1).find((r) => !gone.has(r.id))?.id ?? rows.slice(0, Math.max(at, 0)).reverse().find((r) => !gone.has(r.id))?.id ?? null);
      setMarked(new Set());
    }
    await ui.attempt(idsOf(targets).then((ids) => api('POST', '/messages/actions', { ids, action })), done);
    refresh('list', 'boot', 'thread');
  };
  const current = rows.find((r) => r.id === open);
  const selection = marked.size ? rows.filter((r) => marked.has(r.id)) : current ? [current] : [];

  const openRow = (r: MessageSummary) => {
    setMarked(new Set()); setOpen(r.id);
    if (r.threadUnread) void act([r], { type: 'read' });
  };
  const reply = async (mode: 'reply' | 'replyAll' | 'forward') => {
    if (!current) return;
    const m = await ui.attempt(api<MessageFull>('GET', `/messages/${current.id}`));
    if (m) compose(answer(m, mode, boot));
  };
  const step = (by: number) => {
    const i = rows.findIndex((r) => r.id === open), next = rows[Math.min(Math.max(i + by, 0), rows.length - 1)];
    if (next) { openRow(next); document.getElementById(`m${next.id}`)?.scrollIntoView({ block: 'nearest' }); }
  };

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement;
      if (t.closest('input, textarea, select, [contenteditable], dialog, .compose')) return;
      const mod = e.ctrlKey || e.metaKey, key = e.key.toLowerCase();
      const run = (fn: () => unknown) => { e.preventDefault(); void fn(); };
      if (mod && key === 'n') return run(() => compose(emptyMail(boot.accounts[0]!.id, boot.accounts[0]!.signature)));
      if (mod && key === 'r') return run(() => reply(e.shiftKey ? 'replyAll' : 'reply'));
      if (mod && key === 'f') return run(() => (e.shiftKey ? reply('forward') : searchRef.current?.focus()));
      if (mod || e.altKey) return;
      if (e.key === 'ArrowDown') return run(() => step(1));
      if (e.key === 'ArrowUp') return run(() => step(-1));
      if (e.key === 'Delete') return run(() => act(selection, { type: 'delete' }, 'Gelöscht'));
      if (key === 'e') return run(() => act(selection, { type: 'archive' }, 'Archiviert'));
      if (key === 'u') return run(() => act(selection, { type: 'unread' }));
      if (key === 'm') return run(() => act(selection, { type: current?.flagged ? 'unflag' : 'flag' }));
      if (key === '/') return run(() => searchRef.current?.focus());
      if (e.key === 'Escape') { setMarked(new Set()); setOpen(null); }
    };
    addEventListener('keydown', onKey);
    return () => removeEventListener('keydown', onKey);
  });

  const title = 'view' in place ? { inbox: 'Posteingang', ai: 'Entwürfe bereit', flagged: 'Markiert', snoozed: 'Wiedervorlage' }[place.view]
    : 'folderId' in place ? boot.folders.find((f) => f.id === place.folderId)?.name ?? '' : 'categoryId' in place ? boot.categories.find((c) => c.id === place.categoryId)?.name ?? '' : place.local === 'drafts' ? 'Begonnene Mails' : 'Postausgang';
  let group = '';
  return (
    <main className={`mail${open ? ' reading' : ''}`}>
      <FolderPane place={place} onChoose={choose} open={drawer} onClose={() => setDrawer(false)} onDropMail={(folder, ids) => void act(rows.filter((r) => ids.includes(r.id)), { type: 'move', folderId: folder.id }, `Nach „${folder.name}“ verschoben`)} />
      <section className="list-pane" aria-label="Nachrichten">
        <div className="search">
          <span className="only-small"><IconButton label="Ordner" onClick={() => setDrawer(true)}><MenuIcon size={19} /></IconButton></span>
          <label><Search size={16} /><input ref={searchRef} type="search" placeholder="Suchen, z. B. von:meier hat:anlage" aria-label="Suchen" value={query}
            title={'von: an: betreff: text: hat:anlage ist:ungelesen ist:markiert\nvor:2026-01-31 nach:2026-01-01 "genauer Text"'} onChange={(e) => { setQuery(e.target.value); setLimit(PAGE); }} /></label>
        </div>
        {marked.size > 1 ? (
          <div className="list-head marked">
            <strong>{marked.size} ausgewählt</strong>
            <RowActions rows={selection} act={act} />
            <IconButton label="Auswahl aufheben" onClick={() => setMarked(new Set())}><X size={17} /></IconButton>
          </div>
        ) : (
          <div className="list-head">
            <h1>{search ? 'Suchergebnisse' : title}</h1>
            {!isLocal && (
              <select aria-label="Filter" value={filter} onChange={(e) => { setFilter(e.target.value as Filter); setLimit(PAGE); }}>
                <option value="">Alle</option><option value="unread">Ungelesen</option><option value="flagged">Markiert</option><option value="attachments">Mit Anlage</option><option value="ai">Entwurf bereit</option>
              </select>
            )}
          </div>
        )}
        <div className="list" ref={listRef} role="listbox" aria-label={title} aria-multiselectable tabIndex={-1}>
          {isLocal ? <LocalList kind={place.local} /> : error ? <Empty icon={<AlertTriangle size={26} />} title="Laden fehlgeschlagen"><p>{error.message}</p></Empty>
            : !rows.length ? !isPending && <Empty icon={<Inbox size={28} strokeWidth={1.5} />} title={search ? 'Nichts gefunden' : filter ? 'Kein Treffer in diesem Filter' : 'Hier ist nichts zu tun'} />
              : rows.map((r) => {
                const g = dayGroup(r.date), head = g !== group && <div className="day" role="presentation">{g}</div>;
                group = g;
                return (
                  <div key={r.id} role="presentation">
                    {head}
                    <Row r={r} on={r.id === open} marked={marked.has(r.id)} act={act}
                      onOpen={(e) => {
                        if (e.ctrlKey || e.metaKey) setMarked((s) => { const n = new Set(s.size ? s : open ? [open] : []); if (!n.delete(r.id)) n.add(r.id); return n; });
                        else if (e.shiftKey && open) { const a = rows.findIndex((x) => x.id === open), b = rows.indexOf(r); setMarked(new Set(rows.slice(Math.min(a, b), Math.max(a, b) + 1).map((x) => x.id))); } else openRow(r);
                      }}
                      onDrag={(e) => e.dataTransfer.setData('application/x-chatlook', JSON.stringify(marked.has(r.id) ? [...marked] : [r.id]))} />
                  </div>
                );
              })}
          {rows.length >= limit && limit < 200 && <button type="button" className="more" onClick={() => setLimit(Math.min(limit + PAGE, 200))}>Weitere laden</button>}
          {rows.length >= 200 && <p className="more-hint">Ältere Nachrichten findest du über die Suche, z. B. mit „vor:2026-01-31“.</p>}
        </div>
      </section>
      <section className="read-pane" aria-label="Lesebereich">
        {open ? <Reader id={open} key={open} act={act} summary={current} onBack={() => setOpen(null)} actions={(m) => <RowActions rows={[current ?? { ...m, threadCount: 1, threadUnread: 0, ai: null }]} act={act} />} />
          : <Empty icon={<MailOpen size={34} strokeWidth={1.3} />} title={boot.counts.aiReady ? `${boot.counts.aiReady === 1 ? 'Ein Antwortentwurf liegt' : `${boot.counts.aiReady} Antwortentwürfe liegen`} bereit` : 'Keine Nachricht ausgewählt'}>
            {boot.counts.aiReady > 0 && <Button onClick={() => choose({ view: 'ai' })}>Entwürfe ansehen</Button>}
          </Empty>}
      </section>
    </main>
  );
}

function FolderPane({ place, onChoose, open, onClose, onDropMail }: { place: Place; onChoose: (p: Place) => void; open: boolean; onClose: () => void; onDropMail: (f: Folder, ids: number[]) => void }) {
  const { boot, compose } = useApp();
  const ui = useUi();
  const [edit, setEdit] = useState<{ accountId: number; folder: Folder | null; name: string } | null>(null);
  const [syncing, setSyncing] = useState(false);
  const key = JSON.stringify(place);
  const Item = ({ to, icon, label, count, mark, depth = 0, folder }: { to: Place; icon?: ReactNode; label: string; count?: number; mark?: boolean; depth?: number; folder?: Folder }) => {
    const [over, setOver] = useState(false);
    const drop = folder && {
      onDragOver: (e: DragEvent) => { if (e.dataTransfer.types.includes('application/x-chatlook')) { e.preventDefault(); setOver(true); } },
      onDragLeave: () => setOver(false),
      onDrop: (e: DragEvent) => { e.preventDefault(); setOver(false); onDropMail(folder, JSON.parse(e.dataTransfer.getData('application/x-chatlook')) as number[]); },
    };
    return (
      <button type="button" className={`folder${over ? ' over' : ''}`} style={{ paddingLeft: 12 + depth * 14 }} aria-current={JSON.stringify(to) === key || undefined} onClick={() => onChoose(to)} {...drop}
        onContextMenu={folder && !folder.role ? (e) => { e.preventDefault(); setEdit({ accountId: folder.accountId, folder, name: folder.name }); } : undefined}>
        {icon}<span>{label}</span>{!!count && <b className={mark ? 'mark' : ''}>{count}</b>}
      </button>
    );
  };
  const sync = async () => { setSyncing(true); await ui.attempt(api('POST', '/sync')); setSyncing(false); };
  const { counts } = boot;
  const s = { size: 16, strokeWidth: 1.8 };
  return (
    <>
      {open && <div className="scrim" onClick={onClose} />}
      <aside className={`folders${open ? ' open' : ''}`} aria-label="Ordner">
        <div className="folders-top">
          <Button kind="main" icon={<PenLine size={16} />} onClick={() => { const a = boot.accounts[0]!; compose(emptyMail(a.id, a.signature)); onClose(); }}>Neue E-Mail</Button>
          <IconButton label="Senden und empfangen" onClick={() => void sync()} disabled={syncing}><RefreshCw size={16} className={syncing ? 'spin' : ''} /></IconButton>
        </div>
        <div className="folders-scroll">
          <Item to={{ view: 'inbox' }} icon={<Inbox {...s} />} label={boot.accounts.length > 1 ? 'Alle Posteingänge' : 'Posteingang'} count={boot.folders.filter((f) => f.role === 'inbox').reduce((n, f) => n + f.unread, 0)} />
          <Item to={{ view: 'ai' }} icon={<PenLine {...s} />} label="Entwürfe bereit" count={counts.aiReady} mark />
          <Item to={{ view: 'flagged' }} icon={<Flag {...s} />} label="Markiert" count={counts.flagged} />
          <Item to={{ view: 'snoozed' }} icon={<Clock {...s} />} label="Wiedervorlage" count={counts.snoozed} />
          {counts.drafts > 0 && <Item to={{ local: 'drafts' }} icon={<MailIcon {...s} />} label="Begonnene Mails" count={counts.drafts} />}
          {counts.outbox > 0 && <Item to={{ local: 'outbox' }} icon={<Send {...s} />} label="Postausgang" count={counts.outbox} />}
          {boot.accounts.map((a) => (
            <div key={a.id} className="account">
              <h2 title={a.error ?? a.email}>
                <span className={`dot ${a.state}`} role="img" aria-label={{ online: 'Verbunden', connecting: 'Verbindet', offline: 'Offline', 'auth-error': 'Anmeldung nötig' }[a.state]} />
                <span>{a.email}</span>
                <IconButton label="Neuer Ordner" onClick={() => setEdit({ accountId: a.id, folder: null, name: '' })}><FolderPlus size={14} /></IconButton>
              </h2>
              {a.error && <p className="account-error">{a.error}</p>}
              {folderTree(boot.folders, a.id).map(({ folder: f, depth }) => <Item key={f.id} to={{ folderId: f.id }} label={f.name} count={f.role === 'drafts' ? f.total : f.unread} depth={depth} folder={f} />)}
            </div>
          ))}
          {boot.categories.length > 0 && (
            <div className="account"><h2><span>Kategorien</span></h2>
              {boot.categories.map((c) => <Item key={c.id} to={{ categoryId: c.id }} icon={<i className="swatch" style={{ background: c.color }} />} label={c.name} />)}
            </div>
          )}
        </div>
      </aside>
      {edit && (
        <Dialog title={edit.folder ? 'Ordner bearbeiten' : 'Neuer Ordner'} onClose={() => setEdit(null)} footer={<>
          {edit.folder && <Button kind="danger" onClick={async () => { if (confirm(`„${edit.folder!.name}“ mit allen Nachrichten löschen?`)) { await ui.attempt(api('POST', '/folders', { type: 'delete', id: edit.folder!.id }), 'Ordner gelöscht'); setEdit(null); } }}>Ordner löschen</Button>}
          <Button kind="main" disabled={!edit.name.trim()} onClick={async () => {
            const ok = await ui.attempt(api('POST', '/folders', edit.folder ? { type: 'rename', id: edit.folder.id, name: edit.name.trim() } : { type: 'create', accountId: edit.accountId, parentId: null, name: edit.name.trim() }));
            if (ok) setEdit(null);
          }}>{edit.folder ? 'Umbenennen' : 'Anlegen'}</Button></>}>
          <label className="field"><span>Name</span><input autoFocus value={edit.name} onChange={(e) => setEdit({ ...edit, name: e.target.value })} /></label>
        </Dialog>
      )}
    </>
  );
}

function RowActions({ rows, act }: { rows: MessageSummary[]; act: (rows: MessageSummary[], a: Action, done?: string) => Promise<void> }) {
  const { boot } = useApp();
  const r = rows[0];
  if (!r) return null;
  const one = rows.every((x) => x.accountId === r.accountId);
  const flagged = rows.every((x) => x.flagged), unread = rows.some((x) => !x.seen);
  return (
    <div className="actions">
      <IconButton label="Archivieren (E)" onClick={() => void act(rows, { type: 'archive' }, 'Archiviert')}><Archive size={17} /></IconButton>
      <IconButton label="Löschen (Entf)" onClick={() => void act(rows, { type: 'delete' }, 'Gelöscht')}><Trash2 size={17} /></IconButton>
      <IconButton label={flagged ? 'Markierung entfernen (M)' : 'Markieren (M)'} on={flagged} onClick={() => void act(rows, { type: flagged ? 'unflag' : 'flag' })}><Flag size={17} /></IconButton>
      <Menu label="Wiedervorlage" icon={<Clock size={17} />}>{(close) => <>
        {snoozeTimes().map(([label, until]) => <button key={label} type="button" onClick={() => { close(); void act(rows, { type: 'snooze', until }, `Kommt wieder: ${label}`); }}>{label}</button>)}
        {rows.some((x) => x.snoozedUntil) && <button type="button" onClick={() => { close(); void act(rows, { type: 'unsnooze' }); }}>Zurück in den Posteingang</button>}
      </>}</Menu>
      {one && <Menu label="Verschieben" icon={<FolderInput size={17} />}>{(close) => folderTree(boot.folders, r.accountId).filter(({ folder }) => folder.id !== r.folderId)
        .map(({ folder, depth }) => <button key={folder.id} type="button" style={{ paddingLeft: 12 + depth * 12 }} onClick={() => { close(); void act(rows, { type: 'move', folderId: folder.id }, `Nach „${folder.name}“ verschoben`); }}>{folder.name}</button>)}</Menu>}
      <Menu label="Weitere Aktionen" icon={<MoreHorizontal size={17} />}>{(close) => <>
        <button type="button" onClick={() => { close(); void act(rows, { type: unread ? 'read' : 'unread' }); }}><MailOpen size={15} />Als {unread ? 'gelesen' : 'ungelesen'} kennzeichnen</button>
        <button type="button" onClick={() => { close(); void act(rows, { type: 'junk' }, 'Als Junk verschoben'); }}><ShieldAlert size={15} />Als Junk verschieben</button>
        {boot.categories.length > 0 && <hr />}
        {boot.categories.map((c) => { const has = rows.every((x) => x.categoryIds.includes(c.id)); return <button key={c.id} type="button" onClick={() => { close(); void act(rows, { type: has ? 'uncategory' : 'category', categoryId: c.id }); }}><Tag size={15} style={{ color: c.color }} />{c.name}{has && ' entfernen'}</button>; })}
      </>}</Menu>
    </div>
  );
}

function Row({ r, on, marked, onOpen, onDrag, act }: { r: MessageSummary; on: boolean; marked: boolean; onOpen: (e: { ctrlKey: boolean; metaKey: boolean; shiftKey: boolean }) => void; onDrag: (e: DragEvent) => void; act: (rows: MessageSummary[], a: Action, done?: string) => Promise<void> }) {
  const { boot } = useApp();
  const sent = boot.folders.find((f) => f.id === r.folderId)?.role === 'sent';
  const who = sent ? `An ${r.to.map(nameOf).join(', ')}` : nameOf(r.from);
  const categories = boot.categories.filter((c) => r.categoryIds.includes(c.id));
  const status = r.ai?.status;
  return (
    <div id={`m${r.id}`} role="option" aria-selected={on || marked} tabIndex={0} draggable onDragStart={onDrag} className={`row${on ? ' on' : ''}${marked ? ' marked' : ''}${r.threadUnread ? ' unread' : ''}`}
      onClick={onOpen} onKeyDown={(e: KeyEvent) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onOpen(e); } }}>
      <div className="row-1"><span className="who">{who}{r.threadCount > 1 && <i>{r.threadCount}</i>}</span>
        {r.importance === 'high' && <AlertTriangle size={13} className="high" aria-label="Wichtig" />}{r.hasAttachments && <Paperclip size={13} aria-label="Mit Anlage" />}{r.flagged && <Flag size={13} className="flagged" aria-label="Markiert" />}
        <time>{r.snoozedUntil ? `bis ${when(r.snoozedUntil)}` : when(r.date)}</time></div>
      <div className="row-2">{r.subject || '(Kein Betreff)'}</div>
      <div className="row-3">{r.ai?.summary || r.snippet}</div>
      {(status === 'ready' || status === 'queued' || status === 'triaging' || status === 'drafting' || categories.length > 0) && (
        <div className="row-4">
          {status === 'ready' && <span className="chip mark">Entwurf bereit</span>}
          {(status === 'queued' || status === 'triaging' || status === 'drafting') && <span className="chip busy">{status === 'drafting' ? 'Entwurf entsteht' : status === 'triaging' ? 'Wird gelesen' : 'Wartet auf KI'}</span>}
          {categories.map((c) => <span key={c.id} className="chip"><i className="swatch" style={{ background: c.color }} />{c.name}</span>)}
        </div>
      )}
      <div className="row-hover" onClick={(e) => e.stopPropagation()}>
        <IconButton label="Archivieren" tabIndex={-1} onClick={() => void act([r], { type: 'archive' }, 'Archiviert')}><Archive size={15} /></IconButton>
        <IconButton label="Löschen" tabIndex={-1} onClick={() => void act([r], { type: 'delete' }, 'Gelöscht')}><Trash2 size={15} /></IconButton>
      </div>
    </div>
  );
}

function LocalList({ kind }: { kind: 'drafts' | 'outbox' }) {
  const { compose } = useApp();
  const ui = useUi();
  const drafts = useGet<LocalDraft[]>('drafts', kind === 'drafts' ? '/drafts' : null).data ?? [];
  const items = useGet<OutboxItem[]>('outbox', kind === 'outbox' ? '/outbox' : null).data ?? [];
  if (kind === 'drafts') return drafts.length ? drafts.map((d) => (
    <div key={d.id} className="row" role="option" aria-selected={false} tabIndex={0} onClick={() => compose(d.payload, d.id)} onKeyDown={(e) => { if (e.key === 'Enter') compose(d.payload, d.id); }}>
      <div className="row-1"><span className="who">{d.payload.to.map(nameOf).join(', ') || 'Noch kein Empfänger'}</span><time>{when(d.updatedAt)}</time></div>
      <div className="row-2">{d.payload.subject || '(Kein Betreff)'}</div>
    </div>
  )) : <Empty title="Keine begonnenen Mails" />;
  const status = (i: OutboxItem) => (i.status === 'failed' ? 'Nicht gesendet' : i.status === 'uncertain' ? 'Unklar, ob gesendet' : i.status === 'sending' ? 'Wird gesendet' : i.sendAt > Date.now() + 120_000 ? `Geplant: ${when(i.sendAt)}` : 'Wartet auf Versand');
  return items.length ? items.map((i) => (
    <div key={i.id} className="row static">
      <div className="row-1"><span className="who">{i.to.map(nameOf).join(', ')}</span></div>
      <div className="row-2">{i.subject || '(Kein Betreff)'}</div>
      <div className={`row-3${i.status === 'failed' || i.status === 'uncertain' ? ' error' : ''}`}>{status(i)}{i.error ? `: ${i.error}` : ''}</div>
      <div className="row-buttons">
        <Button onClick={async () => { const r = await ui.attempt(api<{ payload: LocalDraft['payload'] | null }>('POST', `/outbox/${i.id}/cancel`)); if (r?.payload) compose(r.payload); }}>Bearbeiten</Button>
        {i.status !== 'sending' && <Button onClick={() => { if (i.status !== 'uncertain' || confirm('Die Nachricht wurde vielleicht schon gesendet. Trotzdem noch einmal senden?')) void ui.attempt(api('POST', `/outbox/${i.id}/retry`)); }}>Jetzt senden</Button>}
      </div>
    </div>
  )) : <Empty title="Der Postausgang ist leer" />;
}
