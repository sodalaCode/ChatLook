import { BookOpen, CalendarDays, CheckSquare, Mail, Settings as Cog, Users } from 'lucide-react';
import { createContext, lazy, Suspense, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import type { Bootstrap, ComposePayload, UpdateStatus } from '../../shared/types.ts';
import { api, emptyMail, escapeHtml, listen, parseAddresses, refresh, useBoot, useGet } from './api.ts';
import { Compose, type ComposeState } from './compose.tsx';
import { MailPage } from './mail.tsx';
import { Welcome } from './accounts.tsx';
import { useUi } from './ui.tsx';

const CalendarPage = lazy(() => import('./calendar.tsx'));
const ContactsPage = lazy(() => import('./contacts.tsx'));
const TasksPage = lazy(() => import('./tasks.tsx'));
const KnowledgePage = lazy(() => import('./knowledge.tsx'));
const SettingsPage = lazy(() => import('./settings.tsx'));

const PAGES = [['mail', 'Mail', Mail], ['kalender', 'Kalender', CalendarDays], ['kontakte', 'Kontakte', Users], ['aufgaben', 'Aufgaben', CheckSquare], ['wissen', 'Wissen', BookOpen], ['einstellungen', 'Einstellungen', Cog]] as const;
type Page = (typeof PAGES)[number][0];

export interface AppState {
  boot: Bootstrap;
  go: (page: Page, detail?: string) => void;
  detail: string;
  compose: (payload: ComposePayload, draftId?: number | null) => void;
  send: (payload: ComposePayload, options?: { sendAt?: number | null; draftId?: number | null }) => Promise<boolean>;
  /** Message to open, e.g. after a click on a notification. */
  wanted: number | null; want: (id: number | null) => void;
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
  const ui = useUi();
  const [route, setRoute] = useState(readHash);
  const [compose, setCompose] = useState<ComposeState | null>(null);
  const [wanted, want] = useState<number | null>(null);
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
    } else ui.toast(`${n.title}: ${n.body}`, { error: n.kind === 'error', ms: n.kind === 'reminder' ? 20_000 : 7_000, action: open && { label: 'Öffnen', run: open } });
  }), [go, ui]);

  const update = useGet<UpdateStatus>('update', '/update').data;
  const newer = update?.version ?? null;
  useEffect(() => {
    // Once per version; after that the mark on "Einstellungen" is reminder enough.
    if (!newer || localStorage.getItem('update') === newer) return;
    localStorage.setItem('update', newer);
    ui.toast(`ChatLook ${newer} ist da.`, { ms: 15_000, action: { label: 'Ansehen', run: () => go('einstellungen', 'allgemein') } });
  }, [newer, go, ui]);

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
      if (back) openCompose(back); else ui.toast('Die Nachricht ist schon unterwegs.', { error: true });
    };
    ui.toast(sendAt ? 'Versand geplant' : seconds ? 'Wird gesendet …' : 'Gesendet', seconds || sendAt ? { ms: sendAt ? 8000 : seconds * 1000, action: { label: 'Rückgängig', run: () => void ui.attempt(undo()) } } : {});
    refresh('outbox', 'boot', 'drafts');
    return true;
  }, [openCompose, ui]);

  const state = useMemo<AppState | null>(() => boot ? { boot, go, detail: route.detail, compose: openCompose, send, wanted, want } : null, [boot, go, route.detail, openCompose, send, wanted]);
  if (!state || !boot) return <div className="loading">ChatLook wird geladen …</div>;
  if (!boot.accounts.length && route.page !== 'einstellungen') return <Context.Provider value={state}><Welcome /></Context.Provider>;
  return (
    <Context.Provider value={state}>
      <div className="app">
        <nav className="rail" aria-label="Bereiche">
          <img src="/icon.svg" alt="" className="logo" />
          {PAGES.map(([page, label, Icon]) => (
            <a key={page} href={`#/${page}`} aria-current={route.page === page ? 'page' : undefined} className={page === 'einstellungen' ? 'last' : ''}>
              <Icon size={21} strokeWidth={1.75} /><span>{label}</span>
              {page === 'mail' && unread > 0 && <b>{unread > 99 ? '99+' : unread}</b>}
              {page === 'einstellungen' && newer && <b aria-label="Update verfügbar">1</b>}
            </a>
          ))}
        </nav>
        <Suspense fallback={<main className="page" />}>
          {route.page === 'mail' && <MailPage />}
          {route.page === 'kalender' && <CalendarPage />}
          {route.page === 'kontakte' && <ContactsPage />}
          {route.page === 'aufgaben' && <TasksPage />}
          {route.page === 'wissen' && <KnowledgePage />}
          {route.page === 'einstellungen' && <SettingsPage />}
        </Suspense>
        {compose && <Compose key={compose.key} state={compose} onClose={() => setCompose(null)} />}
      </div>
    </Context.Provider>
  );
}
