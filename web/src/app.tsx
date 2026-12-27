import { BookOpen, CalendarDays, CheckSquare, Mail, Search, Settings as Cog, Users } from 'lucide-react';
import { createContext, lazy, Suspense, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { isRtl, msg, t } from '../../shared/i18n.ts';
import type { Bootstrap, ComposePayload, UpdateStatus } from '../../shared/types.ts';
import { api, emptyMail, escapeHtml, listen, parseAddresses, refresh, useBoot, useGet } from './api.ts';
import { Compose, type ComposeState } from './compose.tsx';
import { TitleBar } from './frame.tsx';
import { MailPage } from './mail.tsx';
import { Welcome } from './accounts.tsx';
import { useUi } from './ui.tsx';

const CalendarPage = lazy(() => import('./calendar.tsx'));
const ContactsPage = lazy(() => import('./contacts.tsx'));
const TasksPage = lazy(() => import('./tasks.tsx'));
const KnowledgePage = lazy(() => import('./knowledge.tsx'));
const SettingsPage = lazy(() => import('./settings.tsx'));

const PAGES = [['mail', msg('Mail'), Mail], ['calendar', msg('Calendar'), CalendarDays], ['contacts', msg('Contacts'), Users], ['tasks', msg('Tasks'), CheckSquare], ['knowledge', msg('Knowledge'), BookOpen], ['settings', msg('Settings'), Cog]] as const;
type Page = (typeof PAGES)[number][0];

export interface AppState {
  boot: Bootstrap;
  go: (page: Page, detail?: string) => void;
  detail: string;
  compose: (payload: ComposePayload, draftId?: number | null) => void;
  send: (payload: ComposePayload, options?: { sendAt?: number | null; draftId?: number | null }) => Promise<boolean>;
  /** Message to open, e.g. after a click on a notification. */
  wanted: number | null; want: (id: number | null) => void;
  /** Mail search in the title bar. */
  query: string; setQuery: (q: string) => void;
}
const Context = createContext<AppState>(null as never);
export const useApp = () => useContext(Context);

function readHash(): { page: Page; detail: string } {
  const [page = '', ...detail] = location.hash.replace(/^#\/?/, '').split('/');
  return { page: PAGES.find(([p]) => p === page)?.[0] ?? 'mail', detail: decodeURIComponent(detail.join('/')) };
}
function fromMailto(url: string, base: ComposePayload): ComposePayload {
  const u = new URL(url), q = (k: string) => u.searchParams.get(k) ?? '';
  return { ...base, to: parseAddresses(decodeURIComponent(u.pathname)).concat(parseAddresses(q('to'))), cc: parseAddresses(q('cc')), bcc: parseAddresses(q('bcc')), subject: q('subject'), html: `${q('body') ? `<p>${escapeHtml(q('body')).replace(/\r?\n/g, '<br>')}</p>` : ''}${base.html}` };
}

export function App() {
  const boot = useBoot();
  const lang = boot?.language;
  useEffect(() => { if (lang) document.documentElement.lang = lang; document.documentElement.dir = isRtl(lang) ? 'rtl' : 'ltr'; }, [lang]);
  const ui = useUi();
  const [route, setRoute] = useState(readHash);
  const [compose, setCompose] = useState<ComposeState | null>(null);
  const [wanted, want] = useState<number | null>(null);
  const [query, setQuery] = useState('');
  const searchRef = useRef<HTMLInputElement>(null);
  const bootRef = useRef(boot);
  bootRef.current = boot;

  const go = useCallback((page: Page, detail = '') => { location.hash = `/${page}${detail ? `/${encodeURIComponent(detail)}` : ''}`; }, []);
  const openCompose = useCallback((payload: ComposePayload, draftId: number | null = null) => setCompose({ key: Date.now(), payload, draftId }), []);

  const loaded = !!boot;
  useEffect(() => {
    if (!loaded) return;
    const read = () => {
      const mailto = /^#\/?compose\?mailto=(.+)$/.exec(location.hash)?.[1];
      if (mailto) {
        const account = bootRef.current?.accounts[0];
        history.replaceState(null, '', '#/mail');
        try { if (account) openCompose(fromMailto(decodeURIComponent(mailto), emptyMail(account.id, account.signature))); } catch { /* not a valid address */ }
      }
      setRoute(readHash());
    };
    read();
    addEventListener('hashchange', read);
    return () => removeEventListener('hashchange', read);
  }, [loaded, openCompose]);

  useEffect(() => listen((n) => {
    const open = n.messageId ? () => { want(n.messageId!); go('mail'); window.focus(); } : undefined;
    if ('Notification' in window && Notification.permission === 'granted' && (document.hidden || !document.hasFocus())) {
      const note = new Notification(n.title, { body: n.body, silent: n.kind === 'ai' });
      note.onclick = () => { window.focus(); open?.(); };
    } else ui.toast(`${n.title}: ${n.body}`, { error: n.kind === 'error', ms: n.kind === 'reminder' ? 20_000 : 7_000, action: open && { label: t('Open'), run: open } });
  }), [go, ui]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const mod = e.ctrlKey || e.metaKey;
      if ((e.target as HTMLElement).closest('input, textarea, select, [contenteditable], dialog, .compose')) return;
      if (mod ? e.key.toLowerCase() !== 'f' || e.shiftKey : e.key !== '/' || e.altKey) return;
      e.preventDefault(); searchRef.current?.focus();
    };
    addEventListener('keydown', onKey);
    return () => removeEventListener('keydown', onKey);
  }, []);

  useEffect(() => { if (route.page !== 'mail') setQuery(''); }, [route.page]);

  const update = useGet<UpdateStatus>('update', '/update').data;
  const newer = update?.version ?? null;
  useEffect(() => {
    // Once per version; after that the mark on "Settings" is reminder enough.
    if (!loaded || !newer || localStorage.getItem('update') === newer) return;
    localStorage.setItem('update', newer);
    ui.toast(t('ChatLook {version} is available.', { version: newer }), { ms: 15_000, action: { label: t('View'), run: () => go('settings', 'general') } });
  }, [loaded, newer, go, ui]);

  const theme = boot?.settings.theme ?? 'system';
  useEffect(() => { document.documentElement.dataset['theme'] = theme; }, [theme]);
  const unread = boot?.folders.filter((f) => f.role === 'inbox').reduce((n, f) => n + f.unread, 0) ?? 0;
  useEffect(() => { document.title = unread ? `(${unread}) ChatLook` : 'ChatLook'; }, [unread]);

  const send = useCallback<AppState['send']>(async (payload, { sendAt = null, draftId = null } = {}) => {
    const r = await ui.attempt(api<{ id: number }>('POST', '/send', { payload, sendAt, draftId }));
    if (!r) return false;
    const seconds = bootRef.current?.settings.undoSeconds ?? 0;
    const undo = async () => {
      const { payload: back } = await api<{ payload: ComposePayload | null }>('POST', `/outbox/${r.id}/cancel`);
      if (back) openCompose(back); else ui.toast(t('The message is already on its way.'), { error: true });
    };
    ui.toast(sendAt ? t('Sending scheduled') : seconds ? t('Sending …') : t('Sent'), seconds || sendAt ? { ms: sendAt ? 8000 : seconds * 1000, action: { label: t('Undo'), run: () => void ui.attempt(undo()) } } : {});
    refresh('outbox', 'boot', 'drafts');
    return true;
  }, [openCompose, ui]);

  const state = useMemo<AppState | null>(() => boot ? { boot, go, detail: route.detail, compose: openCompose, send, wanted, want, query, setQuery } : null, [boot, go, route.detail, openCompose, send, wanted, query]);
  if (!state || !boot) return <div className="loading">{t('Loading ChatLook …')}</div>;
  if (!boot.accounts.length && route.page !== 'settings') return <Context.Provider value={state}><div className="app bare" key={boot.language}><TitleBar /><Welcome /></div></Context.Provider>;
  return (
    <Context.Provider value={state}>
      <div className="app" key={boot.language}>
        <TitleBar>
          <label className="find" role="search"><Search size={16} />
            <input ref={searchRef} type="search" placeholder={t('Search, e.g. from:smith has:attachment')} aria-label={t('Search')} value={query}
              title={t('from: to: subject: text: has:attachment is:unread is:flagged\nbefore:2026-01-31 after:2026-01-01 "exact phrase"')}
              onChange={(e) => setQuery(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter' && route.page !== 'mail') go('mail'); }} />
            <kbd aria-hidden>/</kbd></label>
        </TitleBar>
        <nav className="rail" aria-label={t('Sections')}>
          {PAGES.map(([page, label, Icon]) => (
            <a key={page} href={`#/${page}`} aria-current={route.page === page ? 'page' : undefined} className={page === 'settings' ? 'last' : ''}>
              <i><Icon size={20} strokeWidth={1.75} /></i><span>{t(label)}</span>
              {page === 'mail' && unread > 0 && <b>{unread > 99 ? '99+' : unread}</b>}
              {page === 'settings' && newer && <b aria-label={t('Update available')}>1</b>}
            </a>
          ))}
        </nav>
        <Suspense fallback={<main className="page" />}>
          {route.page === 'mail' && <MailPage />}
          {route.page === 'calendar' && <CalendarPage />}
          {route.page === 'contacts' && <ContactsPage />}
          {route.page === 'tasks' && <TasksPage />}
          {route.page === 'knowledge' && <KnowledgePage />}
          {route.page === 'settings' && <SettingsPage />}
        </Suspense>
        {compose && <Compose key={compose.key} state={compose} onClose={() => setCompose(null)} />}
      </div>
    </Context.Provider>
  );
}
