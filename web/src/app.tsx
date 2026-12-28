import { BookOpen, CalendarDays, CheckSquare, Mail, MessageCircleQuestion, Settings as Cog, Sun, Users } from 'lucide-react';
import { createContext, lazy, Suspense, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { isRtl, msg, t } from '../../shared/i18n.ts';
import type { Bootstrap, ComposePayload, UpdateStatus } from '../../shared/types.ts';
import { api, emptyMail, escapeHtml, listen, mainAccount, openDraft, parseAddresses, refresh, tell, useBoot, useGet, type Left } from './api.ts';
import type { ComposeState } from './compose.tsx';
import { TitleBar } from './frame.tsx';
import { MailPage, MailWindow } from './mail.tsx';
import { Welcome } from './accounts.tsx';
import { Find } from './palette.tsx';
import { Button, Dialog, Guard, useUi } from './ui.tsx';

const editor = () => import('./compose.tsx');
const Compose = lazy(() => editor().then((m) => ({ default: m.Compose })));
const ComposeWindow = lazy(() => editor().then((m) => ({ default: m.ComposeWindow })));
const TodayPage = lazy(() => import('./today.tsx'));
const AskPage = lazy(() => import('./ask.tsx'));
const CalendarPage = lazy(() => import('./calendar.tsx'));
const ContactsPage = lazy(() => import('./contacts.tsx'));
const TasksPage = lazy(() => import('./tasks.tsx'));
const KnowledgePage = lazy(() => import('./knowledge.tsx'));
const SettingsPage = lazy(() => import('./settings.tsx'));

const PAGES = [['mail', msg('Mail'), Mail], ['today', msg('Today'), Sun], ['ask', msg('Ask'), MessageCircleQuestion], ['calendar', msg('Calendar'), CalendarDays], ['contacts', msg('Contacts'), Users], ['tasks', msg('Tasks'), CheckSquare], ['knowledge', msg('Knowledge'), BookOpen], ['settings', msg('Settings'), Cog]] as const;
type Page = (typeof PAGES)[number][0];

export interface AppState {
  boot: Bootstrap;
  go: (page: Page, detail?: string) => void;
  detail: string;
  /** `unsaved`: the text exists nowhere else, so it is kept as a draft at once. */
  compose: (payload: ComposePayload, draftId?: number | null, unsaved?: boolean) => void;
  /** Looks for slips, asks if there are any, and hands the mail over. False: it stays where it is. */
  send: (payload: ComposePayload, options?: { sendAt?: number | null; draftId?: number | null; /** Asked after waiting and, with `last`, right before the mail is handed over: false stops it. */ alive?: (last: boolean) => boolean }) => Promise<boolean>;
  /** Shows what stands out in a mail. With `sending` the user decides whether it goes out nevertheless. */
  check: (payload: ComposePayload, sending: boolean, alive?: (last: boolean) => boolean) => Promise<boolean>;
  /** Message to open, e.g. after a click on a notification. */
  wanted: number | null; want: (id: number | null) => void;
  /** Mail search in the title bar. */
  query: string; setQuery: (q: string) => void;
}
const Context = createContext<AppState>(null as never);
export const useApp = () => useContext(Context);

/** The message this window belongs to, if it is not the main one. */
export const alone = (): number | null => Number(/^#\/?message\/(\d+)$/.exec(location.hash)?.[1]) || null;
/** The draft that is written in this window, if it is there for nothing else. */
const writing = (): number | null => Number(/^#\/?compose\/(\d+)(\?|$)/.exec(location.hash)?.[1]) || null;
const apart = () => !!(alone() || writing());
function readHash(): { page: Page; detail: string } {
  const [page = '', ...detail] = location.hash.replace(/^#\/?/, '').split('/');
  return { page: PAGES.find(([p]) => p === page)?.[0] ?? 'mail', detail: decodeURIComponent(detail.join('/')) };
}
function fromMailto(url: string, base: ComposePayload): ComposePayload {
  const u = new URL(url), q = (k: string) => u.searchParams.get(k) ?? '';
  return { ...base, to: parseAddresses(decodeURIComponent(u.pathname)).concat(parseAddresses(q('to'))), cc: parseAddresses(q('cc')), bcc: parseAddresses(q('bcc')), subject: q('subject'), html: `${q('body') ? `<p>${escapeHtml(q('body')).replace(/\r?\n/g, '<br>')}</p>` : ''}${base.html}` };
}

/** Beyond three, the one waiting longest goes to the drafts. */
const waiting = (list: ComposeState[]) => { const folded = list.filter((x) => x.folded); return folded.length > 3 ? list.filter((x) => x !== folded[0]) : list; };

export function App() {
  const boot = useBoot();
  const lang = boot?.language;
  useEffect(() => { if (lang) document.documentElement.lang = lang; document.documentElement.dir = isRtl(lang) ? 'rtl' : 'ltr'; }, [lang]);
  const ui = useUi();
  const [route, setRoute] = useState(readHash);
  /** One is being written, up to three wait at the bottom of the window. */
  const [mails, setMails] = useState<ComposeState[]>([]);
  // In another language everything is built anew. Open messages go to the drafts then: here they would come back as they were at the start.
  const [spoken, setSpoken] = useState(lang);
  if (lang !== spoken) { setSpoken(lang); if (spoken) setMails([]); }
  const [wanted, setWanted] = useState<number | null>(null);
  const want = useCallback((id: number | null) => { if (!id || !apart()) return setWanted(id); tell({ want: id }); (window.opener as Window | null)?.focus(); }, []);
  const [query, setQuery] = useState('');
  const bootRef = useRef(boot);
  bootRef.current = boot;

  const go = useCallback((page: Page, detail = '') => { if (apart()) { tell({ go: [page, detail] }); (window.opener as Window | null)?.focus(); return; } location.hash = `/${page}${detail ? `/${encodeURIComponent(detail)}` : ''}`; }, []);
  const openCompose = useCallback((payload: ComposePayload, draftId: number | null = null, unsaved = false) => {
    const start = () => setMails((list) => [...waiting(list.map((x): ComposeState => (x.folded ? x : { ...x, folded: 'aside' }))), { key: Date.now(), payload, draftId, unsaved }]);
    const here = { id: draftId, open: false };
    if (draftId) { dispatchEvent(new CustomEvent('draft', { detail: here })); if (here.open) return; }
    if (!draftId || !navigator.locks) return start();
    // Open in a window of its own already: two of them would overwrite each other.
    void navigator.locks.query().then(({ held }) => { if (held?.some((x) => x.name === `draft-${draftId}`)) openDraft(draftId); else start(); }, start);
  }, []);

  const loaded = !!boot;
  // The editor is large: it loads after the mail is on the screen, but before anyone needs it.
  useEffect(() => { if (!loaded) return; const timer = setTimeout(() => void editor(), 1500); return () => clearTimeout(timer); }, [loaded]);
  useEffect(() => {
    if (!loaded) return;
    const read = () => {
      const mailto = /^#\/?compose\?mailto=(.+)$/.exec(location.hash)?.[1];
      if (mailto) {
        const account = bootRef.current?.accounts.length ? mainAccount(bootRef.current) : undefined;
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
    if (apart()) return; // the main window tells it
    const open = n.messageId ? () => { want(n.messageId!); go('mail'); window.focus(); } : undefined;
    if ('Notification' in window && Notification.permission === 'granted' && (document.hidden || !document.hasFocus())) {
      const note = new Notification(n.title, { body: n.body, silent: n.kind === 'ai' });
      note.onclick = () => { window.focus(); open?.(); };
    } else ui.toast(`${n.title}: ${n.body}`, { error: n.kind === 'error', ms: n.kind === 'reminder' ? 20_000 : 7_000, action: open && { label: t('Open'), run: open } });
  }), [go, ui]);

  useEffect(() => { if (route.page !== 'mail') setQuery(''); }, [route.page]);

  const update = useGet<UpdateStatus>('update', '/update').data;
  const newer = update?.version ?? null;
  useEffect(() => {
    // Once per version; after that the mark on "Settings" is reminder enough.
    if (!loaded || !newer || apart() || localStorage.getItem('update') === newer) return;
    localStorage.setItem('update', newer);
    ui.toast(t('ChatLook {version} is available.', { version: newer }), { ms: 15_000, action: { label: t('View'), run: () => go('settings', 'general') } });
  }, [loaded, newer, go, ui]);

  useEffect(() => {
    if (apart()) return;
    const channel = new BroadcastChannel('left');
    channel.onmessage = (e: MessageEvent<Left>) => {
      const { done, error, undo, sent, go: to, want: message } = e.data, seen = () => refresh('list', 'boot', 'thread', 'today', 'drafts');
      if (to) return go(to[0] as Page, to[1]);
      if (message) { want(message); return go('mail'); }
      seen();
      if (sent) onSent.current(sent);
      if (done || error) ui.toast(error ?? done!, undo ? { error: !!error, ms: 8000, action: { label: t('Undo'), run: () => void ui.attempt(api('POST', '/messages/undo', { undo })).then(seen) } } : {});
    };
    return () => channel.close();
  }, [ui, go]);

  const theme = boot?.settings.theme ?? 'system';
  const accent = boot?.settings.accent ?? 'plum';
  useEffect(() => { Object.assign(document.documentElement.dataset, { theme, accent }); }, [theme, accent]);
  const unread = boot?.folders.filter((f) => f.role === 'inbox').reduce((n, f) => n + f.unread, 0) ?? 0;
  useEffect(() => { if (!apart()) document.title = unread ? `(${unread}) ChatLook` : 'ChatLook'; }, [unread]);

  const [found, setFound] = useState<{ problems: string[]; sending: boolean; decide: (go: boolean) => void } | null>(null);
  const check = useCallback<AppState['check']>(async (payload, sending, alive) => {
    const s = bootRef.current!.settings, ai = !sending || (s.aiEnabled && s.aiCheckSending);
    if (!sending || ai) ui.toast(t('Reading the message once more …'), { ms: 2500 });
    const r = await ui.attempt(api<{ problems: string[]; error: string | null }>('POST', '/check', { payload, ai }));
    if (!r || alive?.(false) === false) return false;
    if (r.error && !sending) ui.toast(r.error, { error: true });
    if (!r.problems.length) { if (!sending && !r.error) ui.toast(t('Nothing stands out.')); return true; }
    return new Promise((ok) => setFound({ problems: r.problems, sending, decide: (yes) => { setFound(null); ok(yes); } }));
  }, [ui]);
  const sent = ({ ids, sendAt, payload }: NonNullable<Left['sent']>) => {
    const seconds = bootRef.current?.settings.undoSeconds ?? 0;
    const undo = async () => {
      const back: ComposePayload[] = [];
      for (const id of [...ids].reverse()) { const { payload: p } = await api<{ payload: ComposePayload | null }>('POST', `/outbox/${id}/cancel`); if (p) back.push(p); }
      // Of messages to each person separately, only those that have not left yet come back.
      if (back.length) openCompose(ids.length > 1 ? { ...payload, to: back.reverse().flatMap((p) => p.to) } : back[0]!, null, true); else ui.toast(t('The message is already on its way.'), { error: true });
    };
    ui.toast(sendAt ? t('Sending scheduled') : seconds ? t('Sending …') : t('Sent'), seconds || sendAt ? { ms: sendAt ? 8000 : seconds * 1000, action: { label: t('Undo'), run: () => void ui.attempt(undo()) } } : {});
    refresh('outbox', 'boot', 'drafts', 'thread');
  };
  const onSent = useRef(sent);
  onSent.current = sent;
  const send = useCallback<AppState['send']>(async (payload, { sendAt = null, draftId = null, alive } = {}) => {
    if (!await check(payload, true, alive) || alive?.(true) === false) return false;
    const r = await ui.attempt(api<{ id: number; ids: number[] }>('POST', '/send', { payload, sendAt, draftId }));
    if (!r) return false;
    // A window that closes now cannot offer to undo it.
    if (writing()) tell({ sent: { ids: r.ids, sendAt, payload } }); else onSent.current({ ids: r.ids, sendAt, payload });
    return true;
  }, [check, ui]);

  const state = useMemo<AppState | null>(() => boot ? { boot, go, detail: route.detail, compose: openCompose, send, check, wanted, want, query, setQuery } : null, [boot, go, route.detail, openCompose, send, check, wanted, want, query]);
  if (!state || !boot) return <div className="loading">{t('Loading ChatLook …')}</div>;
  if (!boot.accounts.length && route.page !== 'settings') return <Context.Provider value={state}><div className="app bare" key={boot.language}><TitleBar /><Welcome /></div></Context.Provider>;
  const over = <>
        {mails.map((x) => { const close = () => setMails((list) => list.filter((y) => y.key !== x.key)); return (
          <Guard key={x.key} onFail={(e) => { close(); void ui.attempt(Promise.reject(e)); }}><Suspense><Compose state={x} slot={mails.filter((y) => y.folded && y.key > x.key).length} onClose={close}
            onFold={(folded) => setMails((list) => waiting(list.map((y) => (y.key === x.key ? { ...y, folded } : folded || y.folded ? y : { ...y, folded: 'aside' }))))} /></Suspense></Guard>); })}
        {found && <Dialog title={found.sending ? t('Before you send') : t('What stands out')} onClose={() => found.decide(false)} footer={found.sending ? <><Button onClick={() => found.decide(true)}>{t('Send anyway')}</Button><Button kind="main" onClick={() => found.decide(false)}>{t('Keep editing')}</Button></> : <Button kind="main" onClick={() => found.decide(false)}>{t('OK')}</Button>}>
          <ul className="problems">{found.problems.map((x) => <li key={x} dir="auto">{x}</li>)}</ul></Dialog>}
  </>, only = alone(), draft = writing();
  if (draft) return <Context.Provider value={state}><div className="app bare" key={boot.language}><TitleBar /><Guard><Suspense><ComposeWindow id={draft} /></Suspense></Guard>{over}</div></Context.Provider>;
  if (only) return <Context.Provider value={state}><div className="app bare" key={boot.language}><TitleBar /><Guard><MailWindow id={only} /></Guard>{over}</div></Context.Provider>;
  return (
    <Context.Provider value={state}>
      <div className="app" key={boot.language}>
        <TitleBar>
          <Find onMail={route.page === 'mail'} />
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
        <Guard key={route.page}><Suspense fallback={<main className="page" />}>
          {route.page === 'mail' && <MailPage />}
          {route.page === 'today' && <TodayPage />}
          {route.page === 'ask' && <AskPage />}
          {route.page === 'calendar' && <CalendarPage />}
          {route.page === 'contacts' && <ContactsPage />}
          {route.page === 'tasks' && <TasksPage />}
          {route.page === 'knowledge' && <KnowledgePage />}
          {route.page === 'settings' && <SettingsPage />}
        </Suspense></Guard>
        {over}
      </div>
    </Context.Provider>
  );
}
