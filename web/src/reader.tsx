import { BellRing, CalendarSearch, ChevronDown, ChevronLeft, ChevronUp, Clock, FileText, Forward, Image, Mail, MapPin, Paperclip, Pencil, Printer, Reply, ReplyAll, Send, ShieldAlert, Sparkles, Video } from 'lucide-react';
import { lazy, Suspense, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import { locale, msg, t } from '../../shared/i18n.ts';
import type { AiInfo, AttachmentInfo, AttendeeStatus, LocalDraft, MessageFull, MessageSummary } from '../../shared/types.ts';
import { answer, api, emptyMail, isOwn, longDate, nameOf, refresh, SIGNATURE_FILE, size, time, useGet, when } from './api.ts';
import { useApp } from './app.tsx';
import { Find } from './find.tsx';
import { darken, replaceBlocked } from './htmlmail.ts';
import type { Action } from './mail.tsx';
import { askAbout, FileNotes, FileSummary, Notes, READABLE } from './notes.tsx';
import { Smime } from './smime.tsx';
import { Suggestions } from './suggestions.tsx';
import { Avatar, Bones, Button, Failed, IconButton, Menu, useUi } from './ui.tsx';

// Brings the calendar along, so it is only loaded with an invitation.
const ProposeTime = lazy(() => import('./propose.tsx').then((m) => ({ default: m.ProposeTime })));
const PersonDialog = lazy(() => import('./contacts.tsx').then((m) => ({ default: m.PersonDialog })));
const AttachedDialog = lazy(() => import('./attached.tsx'));
const TextDialog = lazy(() => import('./attached.tsx').then((m) => ({ default: m.TextDialog })));
export const REMIND = [[1, msg('After 1 day')], [3, msg('After 3 days')], [7, msg('After 1 week')], [14, msg('After 2 weeks')]] as const;

export function Reader({ id, summary, onBack, actions, act }: { id: number; summary: MessageSummary | undefined; onBack: () => void; actions: (m: MessageFull) => ReactNode; act: (rows: MessageSummary[], a: Action) => Promise<void> }) {
  const { boot, compose } = useApp();
  const ui = useUi();
  const { data: thread, error, refetch } = useGet<MessageFull[]>('thread', `/messages/${id}/thread`);
  const [shown, setShown] = useState<Set<number>>(new Set([id]));
  const [past, setPast] = useState(false); // the subject has scrolled out of sight
  const scroll = useRef<HTMLDivElement>(null);
  const m = thread?.find((x) => x.id === id);
  const [finding, setFinding] = useState(false);
  useEffect(() => {
    const open = () => { setFinding(true); scroll.current?.parentElement?.querySelector<HTMLInputElement>('.seek input')?.select(); };
    const key = (e: KeyboardEvent) => { if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'f' && !(e.target as HTMLElement).closest?.('dialog, .compose:not(.folded)') && !document.querySelector('.compose-desk')) { e.preventDefault(); open(); } };
    addEventListener('keydown', key); addEventListener('find', open);
    return () => { removeEventListener('keydown', key); removeEventListener('find', open); };
  }, []);
  // Opened from a notification: the list has not marked it as read.
  const unseen = m && !m.seen && !summary && boot.settings.markRead === 'now';
  const looked = useRef(false); // once only, or “Mark as unread” would be taken back at once
  useEffect(() => { if (!m || looked.current) return; looked.current = true; if (unseen) void act([{ ...m, threadCount: 1, threadUnread: 1, ai: null }], { type: 'read' }); /* eslint-disable-next-line */ }, [!!m, unseen]);
  useLayoutEffect(() => { if (thread && thread.length > 1) document.getElementById(`t${id}`)?.scrollIntoView({ block: 'start' }); /* eslint-disable-next-line */ }, [!!thread]);
  // Whoever goes on to another message does not want to hear this one any longer.
  useEffect(() => () => { if ('speechSynthesis' in window) speechSynthesis.cancel(); }, []);
  if (error && !m) return <article className="reader"><header className="reader-head"><span className="only-small"><IconButton label={t('Back')} onClick={onBack}><ChevronLeft size={20} /></IconButton></span></header><Failed error={error} refetch={refetch} /></article>;
  // The list already knows subject and sender, so they stand there at once.
  if (!thread || !m) return (
    <article className="reader" aria-busy><header className="reader-head"><span className="only-small"><IconButton label={t('Back')} onClick={onBack}><ChevronLeft size={20} /></IconButton></span></header>
      <div className="reader-scroll">{summary && <><h1 className="subject" dir="auto">{summary.subject || t('(No subject)')}</h1>
        {summary.ai?.summary && <p className="summary"><Sparkles size={15} aria-hidden /><span dir="auto">{summary.ai.summary}</span></p>}
        <section className="message"><header><Avatar {...summary.from} /><div className="message-who"><div><b>{nameOf(summary.from)}</b></div></div><time>{longDate(summary.date)}</time></header></section></>}
        <Bones lines={5} /></div>
    </article>
  );

  // The newest message that carries a result of the AI leads.
  const results = [...thread].reverse().filter((x) => x.ai && !isOwn(boot, x.accountId, x.from.address));
  // A draft stays in view even if something without need for an answer, such as an absence note, came after it.
  // One that was sent or discarded ends the search: older drafts do not come back.
  const done = results.findIndex((x) => x.ai!.status === 'discarded');
  const withAi = results.slice(0, done < 0 ? undefined : done).find((x) => x.ai!.draft || ['queued', 'triaging', 'drafting'].includes(x.ai!.status)) ?? results[0];
  const others = m.to.length + m.cc.length > 1;
  const draft = m.folderRole === 'drafts';
  return (
    <article className={`reader${past ? ' past' : ''}`}>
      <header className="reader-head">
        <span className="only-small"><IconButton label={t('Back')} onClick={onBack}><ChevronLeft size={20} /></IconButton></span>
        <div className="reply-buttons">
          {draft ? <Button kind="main" icon={<Pencil size={16} />} onClick={async () => { const d = await ui.attempt(api<LocalDraft>('POST', `/messages/${m.id}/draft`)); if (d) compose(d.payload, d.id); }}>{t('Continue editing')}</Button> : <>
            <Button icon={<Reply size={16} />} onClick={() => compose(answer(m, 'reply', boot))}>{t('Reply')}</Button>
            {others && <IconButton label={t('Reply all')} onClick={() => compose(answer(m, 'replyAll', boot))}><ReplyAll size={17} /></IconButton>}
            <IconButton label={t('Forward')} onClick={() => compose(answer(m, 'forward', boot))}><Forward size={17} /></IconButton></>}
        </div>
        <button type="button" className="bar-title" dir="auto" tabIndex={-1} aria-hidden onClick={() => scroll.current?.scrollTo({ top: 0, behavior: 'smooth' })}>{m.subject || t('(No subject)')}</button>
        {m.folderRole === 'sent' && <Menu label={t('Remind me if nobody answers')} icon={<BellRing size={17} />}>{(done) => REMIND.map(([days, l]) => <button key={days} type="button" onClick={() => { done(); void ui.attempt(api('POST', `/messages/${m.id}/remind`, { days }), t('You will be reminded if nobody answers.')).then(() => refresh('today')); }}>{t(l)}</button>)}</Menu>}
        {actions(m)}
        <span className="not-small"><IconButton label={t('Print')} onClick={() => print()}><Printer size={17} /></IconButton></span>
      </header>
      {finding && <Find root={scroll} onClose={() => setFinding(false)} />}
      <div className="reader-scroll" ref={scroll} onScroll={(e) => { const h = e.currentTarget.querySelector('h1'); setPast(!!h && e.currentTarget.scrollTop > h.offsetTop + h.offsetHeight - e.currentTarget.offsetTop); }}>
        <h1 className="subject" dir="auto">{m.subject || t('(No subject)')}</h1>
        <Notes m={m} thread={thread} short={withAi?.ai?.summary} />
        <Suggestions list={thread.flatMap((x) => x.suggestions)} onMoved={onBack} />
        {thread.map((x) => <MessageView key={x.id} m={x} open={shown.has(x.id)} single={thread.length === 1} onToggle={() => setShown((s) => { const n = new Set(s); if (!n.delete(x.id)) n.add(x.id); return n; })} />)}
      </div>
      {withAi?.ai ? <DraftDock key={withAi.id} m={withAi} ai={withAi.ai} /> : boot.settings.aiEnabled && !draft && m.folderRole !== 'sent' && <DraftDock key={m.id} m={m} ai={null} />}
    </article>
  );
}

export function MessageView({ m, open, single, onToggle }: { m: MessageFull; open: boolean; single: boolean; onToggle: () => void }) {
  const { boot } = useApp();
  const [details, setDetails] = useState(false), [person, setPerson] = useState(false), [mail, setMail] = useState<AttachmentInfo | null>(null), [look, setLook] = useState<AttachmentInfo | null>(null);
  const files = m.attachments.filter((a) => (!a.inline || !m.html) && !(m.smime && SIGNATURE_FILE.test(a.filename)));
  const body = m.html ? <HtmlBody m={m} /> : <div className="text-body"><Linked text={m.text} /></div>;
  const all = files.length > 1 && m.smime !== 'sealed';
  const fileList = files.length > 0 && <ul className="files">{files.map((a) => {
    const viewable = /^(image\/(png|jpeg|gif|webp|bmp)|application\/pdf)$/i.test(a.contentType);
    if (m.smime !== 'sealed' && (/^message\/rfc822$/i.test(a.contentType) || /\.eml$/i.test(a.filename))) return <li key={a.id}><Mail size={14} /><button type="button" onClick={() => setMail(a)}>{a.filename}</button><span className="soft">{size(a.size)}</span><a className="save" href={`/api/attachments/${a.id}`} download={a.filename}>{t('Save')}</a></li>;
    return <li key={a.id}><Paperclip size={14} /><a href={`/api/attachments/${a.id}${viewable ? '?inline' : ''}`} {...(viewable ? { target: '_blank', rel: 'noreferrer' } : { download: a.filename })}>{a.filename || t('Attachment')}</a><span className="soft">{size(a.size)}</span>{viewable && <a className="save" href={`/api/attachments/${a.id}`} download={a.filename}>{t('Save')}</a>}{m.smime !== 'sealed' && !viewable && READABLE.test(a.filename) && <button type="button" className="save" onClick={() => setLook(a)}>{t('View')}</button>}{m.smime !== 'sealed' && <FileSummary file={a} />}</li>;
  })}{all && <li><a className="save" href={`/api/messages/${m.id}/attachments.zip`} download>{t('Save all')}</a></li>}</ul>;
  if (!open) return <button type="button" id={`t${m.id}`} className="message closed" onClick={onToggle}><Avatar {...m.from} /><b>{nameOf(m.from)}</b><span dir="auto">{m.snippet}</span><time>{when(m.date)}</time></button>;
  const people = (list: MessageFull['to']) => list.map((a) => (a.name && a.name !== a.address ? `${a.name} <${a.address}>` : a.address)).join(', ');
  return (
    <section className="message" id={`t${m.id}`}>
      <header>
        <button type="button" className="face" tabIndex={-1} aria-hidden onClick={() => setPerson(true)}><Avatar {...m.from} /></button>
        <div className="message-who">
          <div><button type="button" className="sender" title={t('Show person')} onClick={() => setPerson(true)}><b>{nameOf(m.from)}</b></button>{m.from.name && <> <span className="soft" title={m.from.address}>{m.from.address}</span></>}</div>
          <button type="button" className="to" aria-expanded={details} onClick={() => setDetails(!details)}>{t('to {names}', { names: m.to.map(nameOf).join(', ') || t('unknown') })}{m.cc.length > 0 && `, Cc ${m.cc.map(nameOf).join(', ')}`} {details ? <ChevronUp size={13} /> : <ChevronDown size={13} />}</button>{m.unsubscribe && !m.warnings.length && <Unsubscribe m={m} />}
          {details && <dl><dt>{t('From')}</dt><dd>{people([m.from])}</dd><dt>{t('To')}</dt><dd>{people(m.to)}</dd>{m.cc.length > 0 && <><dt>Cc</dt><dd>{people(m.cc)}</dd></>}{m.replyTo.length > 0 && <><dt>{t('Reply to')}</dt><dd>{people(m.replyTo)}</dd></>}<dt>{t('Folders')}</dt><dd>{m.folderName}</dd></dl>}
        </div>
        <time>{longDate(m.date)}</time>
        {!single && <IconButton label={t('Collapse')} onClick={onToggle}><ChevronUp size={16} /></IconButton>}
      </header>
      {person && <Suspense><PersonDialog person={m.from} onClose={() => setPerson(false)} /></Suspense>}
      {look && <Suspense><TextDialog file={look} onClose={() => setLook(null)} /></Suspense>}
      {mail && <Suspense><AttachedDialog file={mail} onClose={() => setMail(null)} /></Suspense>}
      {m.warnings.length > 0 && <div className="warnings" role="alert"><ShieldAlert size={18} aria-hidden /><div><b>{t('Be careful with this message')}</b><ul>{m.warnings.map((w) => <li key={w} dir="auto">{w}</li>)}</ul>{boot.settings.aiEnabled && m.smime !== 'sealed' && <button type="button" className="text-btn" onClick={() => askAbout(m.id, true)}><Sparkles size={14} />{t('Ask the AI for its opinion')}</button>}</div></div>}
      {m.invite && <Invite m={m} />}
      {!m.smime && fileList}
      <FileNotes files={files} />
      {m.smime ? <Smime m={m}>{(inner) => (!inner ? m.smime === 'sealed' ? null : <>{fileList}{body}</> : inner.html ? <HtmlBody key="checked" checked m={{ ...m, hasRemoteImages: inner.hasRemoteImages }} /> : <div className="text-body"><Linked text={inner.text} /></div>)}</Smime> : body}
    </section>
  );
}

export function Unsubscribe({ m }: { m: MessageFull }) {
  const ui = useUi();
  const [done, setDone] = useState(false);
  const { kind, target } = m.unsubscribe!;
  if (done) return <span className="soft">{t('Unsubscribed')}</span>;
  if (kind === 'web') return <a className="text-btn" href={target} target="_blank" rel="noreferrer">{t('Unsubscribe')}</a>;
  const leave = async () => {
    if (!await ui.ask(kind === 'click' ? t('Unsubscribe from {name}? ChatLook tells the sender with a single request.', { name: nameOf(m.from) }) : t('Unsubscribe from {name}? ChatLook sends the sender a short message for this.', { name: nameOf(m.from) }), t('Unsubscribe'), false)) return;
    if (await ui.attempt(api('POST', `/messages/${m.id}/unsubscribe`), t('Unsubscribed. It can take a few days until no more messages arrive.'))) setDone(true);
  };
  return <button type="button" className="text-btn" onClick={() => void leave()}>{t('Unsubscribe')}</button>;
}

function Linked({ text }: { text: string }) {
  return text.split(/(https?:\/\/[^\s<>"]+[^\s<>".,;:!?)\]])/g).map((p, i) => (i % 2 ? <a key={i} href={p} target="_blank" rel="noreferrer">{p}</a> : p));
}

function useDark(theme: string): boolean {
  const system = useSyncExternalStore((f) => { const q = matchMedia('(prefers-color-scheme: dark)'); q.addEventListener('change', f); return () => q.removeEventListener('change', f); }, () => matchMedia('(prefers-color-scheme: dark)').matches);
  return theme === 'dark' || (theme !== 'light' && system);
}

/** HTML mail is a document of its own without scripts; the frame is only sized and its links are watched from here. */
function HtmlBody({ m, checked = false }: { m: MessageFull; /** Show what the signature was made for. */ checked?: boolean }) {
  const { boot, compose } = useApp();
  const ui = useUi();
  const [images, setImages] = useState(boot.settings.loadRemoteImages || (m.senderLists.includes('images') && !m.warnings.length));
  const [height, setHeight] = useState(120);
  const ref = useRef<HTMLIFrameElement>(null);
  const observer = useRef<ResizeObserver>(undefined);
  useEffect(() => () => observer.current?.disconnect(), []);
  const dark = useDark(boot.settings.theme);
  const [adapted, setAdapted] = useState(dark); // until it is known, so that no white area flashes
  const onLoad = () => {
    const doc = ref.current?.contentDocument;
    if (!doc?.body) return;
    setAdapted(dark && darken(doc));
    if (!images) replaceBlocked(doc);
    const measure = () => setHeight(Math.min(Math.max(doc.body.scrollHeight, doc.documentElement.offsetHeight) + 6, 30_000));
    measure();
    observer.current?.disconnect();
    observer.current = new ResizeObserver(measure);
    observer.current.observe(doc.body);
    // Shortcuts work here as well. The keys for scrolling stay with the text.
    doc.addEventListener('keydown', (e) => {
      if (/^(Arrow|Page|Home|End|Tab| )/.test(e.key) || ((e.ctrlKey || e.metaKey) && /^[acx]$/i.test(e.key))) return;
      const { key, code, ctrlKey, metaKey, shiftKey, altKey } = e;
      if (!ref.current?.dispatchEvent(new KeyboardEvent('keydown', { key, code, ctrlKey, metaKey, shiftKey, altKey, bubbles: true, cancelable: true }))) e.preventDefault();
    });
    doc.addEventListener('click', (e) => {
      const a = (e.target as Element).closest?.('a[href]');
      const href = a?.getAttribute('href') ?? '';
      if (href.startsWith('#')) e.preventDefault();
      if (!href.toLowerCase().startsWith('mailto:')) return;
      e.preventDefault();
      const account = boot.accounts.find((x) => x.id === m.accountId)!;
      try { compose({ ...emptyMail(account.id, account.signature), to: [{ name: '', address: decodeURIComponent(new URL(href).pathname) }] }); } catch { /* broken link */ }
    });
  };
  return (
    <>
      {m.hasRemoteImages && !images && <p className="notice"><Image size={16} /><span>{t('External images are blocked. Loading them tells the sender that you are opening the message.')}</span><button type="button" onClick={() => setImages(true)}>{t('Load images')}</button>{!m.warnings.length && <button type="button" onClick={() => { setImages(true); void ui.attempt(api('PUT', '/senders', { address: m.from.address, list: 'images', on: true })).then(() => refresh('thread')); }}>{t('Always for this sender')}</button>}</p>}
      <iframe key={String(dark)} ref={ref} className={`html-body${adapted ? ' dark' : ''}`} title={t('Message content')} sandbox="allow-same-origin allow-popups allow-popups-to-escape-sandbox" src={`/api/messages/${m.id}/body?${checked ? 'checked=1&' : ''}${images ? 'images=1' : ''}`} style={{ height }} onLoad={onLoad} />
    </>
  );
}

const STATUS: Record<AttendeeStatus, string> = { accepted: msg('Accepted'), tentative: msg('Tentatively accepted'), declined: msg('Declined'), 'needs-action': msg('Not answered yet') };
function Invite({ m }: { m: MessageFull }) {
  const ui = useUi();
  const i = m.invite!;
  const [busy, setBusy] = useState(false);
  const respond = async (status: 'accepted' | 'tentative' | 'declined') => { setBusy(true); await ui.attempt(api('POST', `/messages/${m.id}/invite`, { status, comment: '' }), t('{status}. The organizer will be informed.', { status: t(STATUS[status]) })); setBusy(false); refresh('thread', 'calendar'); };
  const day = (o: Intl.DateTimeFormatOptions) => new Date(i.start).toLocaleDateString(locale(), { ...o, ...(i.allDay ? { timeZone: 'UTC' } : {}) });
  const off = i.method === 'CANCEL' || i.myStatus === 'declined';
  return (
    <div className={`invite${off ? ' off' : ''}`}>
      <span className="leaf" aria-hidden><i>{day({ month: 'short' })}</i><b>{day({ day: 'numeric' })}</b></span>
      <div><b dir="auto">{i.title || t('Event')}</b><span><Clock size={14} aria-hidden />{day({ weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' })}{!i.allDay && `, ${time(i.start)} – ${time(i.end)}`}{i.recurring && `, ${t('recurring')}`}</span>{i.location && <span dir="auto"><MapPin size={14} aria-hidden />{i.location}</span>}</div>
      {i.join && i.end > Date.now() && !off && !m.warnings.length && <a className="btn plain" href={i.join} target="_blank" rel="noreferrer"><Video size={16} />{t('Join')}</a>}
      {i.method === 'REQUEST' ? <div className="invite-actions">{i.myStatus && i.myStatus !== 'needs-action' && <span className={`chip ${i.myStatus}`}>{t(STATUS[i.myStatus])}</span>}
        <Button kind={i.myStatus ? 'plain' : 'main'} disabled={busy} onClick={() => void respond('accepted')}>{t('Accept')}</Button><Button disabled={busy} onClick={() => void respond('tentative')}>{t('Maybe')}</Button><Button disabled={busy} onClick={() => void respond('declined')}>{t('Decline')}</Button><Suspense>{i.end > Date.now() && <ProposeTime message={m} />}</Suspense></div>
        : <span className="chip">{i.method === 'CANCEL' ? t('Event cancelled') : i.method === 'REPLY' ? t('Reply to an invitation') : t('Event')}</span>}
    </div>
  );
}

const WISHES = [[msg('Shorter'), 'Make the draft much shorter without leaving out anything that is needed.'], [msg('More formal'), 'Make the draft more formal.'], [msg('More personal'), 'Make the draft warmer and more personal.'], [msg('Decline politely'), 'Write a friendly refusal instead.']] as const;
const SURE = { high: msg('Backed by sources'), medium: msg('Partly backed by sources'), low: msg('Hardly backed by sources') } as const;
const GAP = /\[[^\]\n]{2,120}\]/g;

function DraftDock({ m, ai }: { m: MessageFull; ai: AiInfo | null }) {
  const { boot, compose, send, go } = useApp();
  const ui = useUi();
  const [text, setText] = useState(ai?.draft ?? '');
  const [wish, setWish] = useState('');
  const [quick, setQuick] = useState<'busy' | { label: string; text: string }[] | null>(null);
  // An answer to a suspicious mail is not put forward.
  const wary = m.warnings.length > 0;
  // In a small or low window the message comes first; the draft is one tap away.
  const [open, setOpen] = useState(!wary && !matchMedia(boot.settings.readingPane === 'bottom' ? '(max-width: 1210px), (max-height: 740px)' : '(max-width: 760px), (max-height: 740px)').matches);
  const [toAll, setToAll] = useState(false);
  const area = useRef<HTMLTextAreaElement>(null), dirty = useRef(false), last = useRef(text);
  const [sending, setSending] = useState(false);
  last.current = text;
  const stamp = ai?.updatedAt;
  useEffect(() => { if (!dirty.current) setText(ai?.draft ?? ''); }, [stamp, ai?.draft]);
  useEffect(() => {
    if (!dirty.current) return;
    const timer = setTimeout(() => { void api('PATCH', `/messages/${m.id}/ai`, { draft: text }).then(() => { dirty.current = false; }, () => {}); }, 700);
    return () => clearTimeout(timer);
  }, [text, m.id]);
  // Whoever goes on right after typing keeps the last words, too.
  useEffect(() => () => { if (dirty.current) void api('PATCH', `/messages/${m.id}/ai`, { draft: last.current }).then(() => refresh('thread'), () => {}); }, [m.id]);
  useLayoutEffect(() => { const a = area.current; if (a) { a.style.height = '0'; a.style.height = `${a.scrollHeight + 2}px`; } }, [text, open, ai?.status]);

  const ask = async (instruction: string | null) => {
    if (dirty.current) await api('PATCH', `/messages/${m.id}/ai`, { draft: text }).catch(() => {});
    dirty.current = false;
    if (await ui.attempt(api('POST', `/messages/${m.id}/ai`, { instruction }))) { setWish(''); refresh('thread', 'list'); }
  };
  const short = async () => { setQuick('busy'); const r = await ui.attempt(api<{ replies: { label: string; text: string }[] }>('POST', `/messages/${m.id}/replies`)); setQuick(r?.replies ?? null); };
  const busy = ai && ['queued', 'triaging', 'drafting'].includes(ai.status);
  const example = ai?.isExample;
  if (m.answering) return <aside className="dock slim sent"><Send size={16} aria-hidden /><span>{m.answering.sendAt > Date.now() + 60_000 ? t('Your answer will be sent on {when}.', { when: longDate(m.answering.sendAt) }) : t('Your answer is on its way.')}</span></aside>;
  // Paused or failed: what is already written stays usable.
  const stopped = !!ai?.draft && !!ai.error && ['queued', 'error'].includes(ai.status);
  if (busy && !stopped) return <aside className="dock slim"><span className="pulse" /><span>{ai.error ?? { queued: t('Waiting for the AI.'), triaging: t('The AI is reading the message.'), drafting: t('The draft is being written with your knowledge base.') }[ai.status as 'queued']}</span>{ai.error && <Button onClick={() => go('settings', 'ai')}>{t('AI settings')}</Button>}</aside>;
  if (!ai || (ai.status !== 'ready' && !stopped) || !ai.draft) {
    const reason = !ai || ai.status === 'discarded' ? '' : ai.status === 'error' ? ai.error : ai.reason;
    if (!boot.settings.aiEnabled) return reason && ai?.status !== 'discarded' ? <aside className="dock slim"><span>{reason}</span></aside> : null;
    return <aside className="dock slim"><span>{reason || t('There is no draft for this message.')}</span><Button icon={<Sparkles size={15} />} onClick={() => void ask(null)}>{t('Create draft')}</Button><Button disabled={quick === 'busy'} onClick={() => void short()}>{quick === 'busy' ? t('Writing …') : t('Short answers')}</Button><IconButton label={t('Look for appointments and tasks')} onClick={() => void ui.attempt(api('POST', `/messages/${m.id}/ai`, { instruction: null, sortOnly: true })).then(() => refresh('thread', 'list'))}><CalendarSearch size={16} /></IconButton>{Array.isArray(quick) && <div className="short">{quick.map((r) => <Button key={r.label} title={r.text} onClick={() => compose(answer(m, 'reply', boot, r.text))}><bdi>{r.label}</bdi></Button>)}</div>}</aside>;
  }
  const gaps = text.match(GAP) ?? [];
  const payload = () => answer(m, toAll ? 'replyAll' : 'reply', boot, text);
  const jump = () => { const a = area.current, at = text.indexOf(gaps[0]!); if (a) { a.focus(); a.setSelectionRange(at, at + gaps[0]!.length); } };
  return (
    <aside className={`dock${wary ? ' wary' : ''}`} aria-label={t('Reply draft')}>
      <header>
        <button type="button" className="dock-title" aria-expanded={open} onClick={() => setOpen(!open)}><span className="chip mark">{t('Draft')}</span><span>{t('to {names}', { names: toAll ? t('everyone') : nameOf(m.replyTo[0] ?? m.from) })}</span>{open ? <ChevronDown size={16} /> : <ChevronUp size={16} />}</button>
        {ai.confidence && <span className={`sure ${ai.confidence}`}>{t(SURE[ai.confidence])}</span>}
        {example && <span className="soft" title={t('No AI is signed in in the demo.')}>{t('Example, not written by an AI')}</span>}
      </header>
      {open && <>
        <div className="dock-scroll">
          {ai.error && <p className="notice">{ai.error}</p>}
          {ai.openQuestions.length > 0 && <div className="questions"><b>{t('What the AI does not know:')}</b><ul>{ai.openQuestions.map((q) => <li key={q}><bdi>{q}</bdi></li>)}</ul></div>}
          <textarea ref={area} dir="auto" aria-label={t('Text of the draft')} value={text} onChange={(e) => { dirty.current = true; setText(e.target.value); }} spellCheck />
          {ai.sources.length > 0 && <div className="sources">{ai.sources.map((s, i) => <details key={i}><summary><FileText size={13} />{s.title}</summary><p>{s.snippet}</p></details>)}</div>}
        </div>
        {boot.settings.aiEnabled && (
          <form className="wishes" onSubmit={(e) => { e.preventDefault(); if (wish.trim()) void ask(wish.trim()); }}>
            <input value={wish} onChange={(e) => setWish(e.target.value)} placeholder={t('What should be different?')} aria-label={t('Request to the AI')} />
            <Menu label={t('Suggestions')} icon={<Sparkles size={15} />} text={t('Rephrase')}>{(close) => <>{WISHES.map(([label, prompt]) => <button key={label} type="button" onClick={() => { close(); void ask(prompt); }}>{t(label)}</button>)}<button type="button" onClick={() => { close(); void ask(null); }}>{t('Rewrite from scratch')}</button></>}</Menu>
          </form>
        )}
        <footer>
          {gaps.length ? <Button kind="main" onClick={jump}>{gaps.length === 1 ? t('Fill in the gap') : t('Fill in {n} gaps', { n: gaps.length })}</Button>
            : <Button kind="main" disabled={sending} onClick={async () => { setSending(true); if (await send(payload())) refresh('list'); setSending(false); }}>{t('Send')}</Button>}
          <Button onClick={() => compose(payload())}>{t('Open in the editor')}</Button>
          {m.to.length + m.cc.length > 1 && <label className="check inline"><input type="checkbox" checked={toAll} onChange={(e) => setToAll(e.target.checked)} /><span>{t('To everyone')}</span></label>}
          <Button kind="quiet" className="push" onClick={() => void ui.attempt(api('DELETE', `/messages/${m.id}/ai`)).then(() => refresh('thread', 'list', 'boot'))}>{t('Discard')}</Button>
        </footer>
      </>}
    </aside>
  );
}
