import { ChevronDown, ChevronLeft, ChevronUp, FileText, Forward, Image, Paperclip, Pencil, Printer, Reply, ReplyAll, Sparkles } from 'lucide-react';
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import type { AiInfo, AttendeeStatus, MessageFull, MessageSummary } from '../../shared/types.ts';
import { answer, api, emptyMail, longDate, nameOf, refresh, size, textToHtml, time, useGet, when } from './api.ts';
import { useApp } from './app.tsx';
import type { Action } from './mail.tsx';
import { Button, IconButton, Menu, useUi } from './ui.tsx';

export function Reader({ id, summary, onBack, actions, act }: { id: number; summary: MessageSummary | undefined; onBack: () => void; actions: (m: MessageFull) => ReactNode; act: (rows: MessageSummary[], a: Action) => Promise<void> }) {
  const { boot, compose } = useApp();
  const { data: thread, error } = useGet<MessageFull[]>('thread', `/messages/${id}/thread`);
  const [shown, setShown] = useState<Set<number>>(new Set([id]));
  const scroll = useRef<HTMLDivElement>(null);
  const m = thread?.find((x) => x.id === id);
  // Opened from a notification: the list has not marked it as read.
  const unseen = m && !m.seen && !summary;
  useEffect(() => { if (unseen) void act([{ ...m, threadCount: 1, threadUnread: 1, ai: null }], { type: 'read' }); /* eslint-disable-next-line */ }, [unseen]);
  useLayoutEffect(() => { if (thread && thread.length > 1) document.getElementById(`t${id}`)?.scrollIntoView({ block: 'start' }); /* eslint-disable-next-line */ }, [!!thread]);
  if (error) return <div className="empty"><p>{error.message}</p><Button onClick={onBack}>Zurück</Button></div>;
  if (!thread || !m) return <div className="reader" />;

  // The newest message that carries a result of the AI leads.
  const withAi = [...thread].reverse().find((x) => x.ai && x.from.address.toLowerCase() !== boot.accounts.find((a) => a.id === x.accountId)?.email.toLowerCase());
  const others = m.to.length + m.cc.length > 1;
  const draft = m.folderRole === 'drafts';
  return (
    <article className="reader">
      <header className="reader-head">
        <span className="only-small"><IconButton label="Zurück" onClick={onBack}><ChevronLeft size={20} /></IconButton></span>
        <div className="reply-buttons">
          {draft ? <Button kind="main" icon={<Pencil size={16} />} onClick={() => compose({ ...emptyMail(m.accountId), to: m.to, cc: m.cc, bcc: m.bcc, subject: m.subject, html: m.html ?? textToHtml(m.text), relatedMessageId: m.id, forwardAttachmentIds: m.attachments.filter((a) => !a.inline).map((a) => a.id) })}>Weiter bearbeiten</Button> : <>
            <Button icon={<Reply size={16} />} onClick={() => compose(answer(m, 'reply', boot))}>Antworten</Button>
            {others && <IconButton label="Allen antworten" onClick={() => compose(answer(m, 'replyAll', boot))}><ReplyAll size={17} /></IconButton>}
            <IconButton label="Weiterleiten" onClick={() => compose(answer(m, 'forward', boot))}><Forward size={17} /></IconButton></>}
        </div>
        {actions(m)}
        <span className="not-small"><IconButton label="Drucken" onClick={() => print()}><Printer size={17} /></IconButton></span>
      </header>
      <div className="reader-scroll" ref={scroll}>
        <h1 className="subject">{m.subject || '(Kein Betreff)'}</h1>
        {withAi?.ai?.summary && <p className="summary"><Sparkles size={15} aria-label="Zusammenfassung der KI" /><span>{withAi.ai.summary}</span></p>}
        {thread.map((x) => <MessageView key={x.id} m={x} open={shown.has(x.id)} single={thread.length === 1} onToggle={() => setShown((s) => { const n = new Set(s); if (!n.delete(x.id)) n.add(x.id); return n; })} />)}
      </div>
      {withAi?.ai ? <DraftDock key={withAi.id} m={withAi} ai={withAi.ai} /> : boot.settings.aiEnabled && !draft && m.folderRole !== 'sent' && <DraftDock key={m.id} m={m} ai={null} />}
    </article>
  );
}

function MessageView({ m, open, single, onToggle }: { m: MessageFull; open: boolean; single: boolean; onToggle: () => void }) {
  const [details, setDetails] = useState(false);
  const files = m.attachments.filter((a) => !a.inline || !m.html);
  if (!open) return <button type="button" id={`t${m.id}`} className="message closed" onClick={onToggle}><b>{nameOf(m.from)}</b><span>{m.snippet}</span><time>{when(m.date)}</time></button>;
  const people = (list: MessageFull['to']) => list.map((a) => (a.name && a.name !== a.address ? `${a.name} <${a.address}>` : a.address)).join(', ');
  return (
    <section className="message" id={`t${m.id}`}>
      <header>
        <div className="avatar" aria-hidden>{(nameOf(m.from).match(/\p{L}/gu)?.[0] ?? '?').toUpperCase()}</div>
        <div className="message-who">
          <div><b>{nameOf(m.from)}</b>{m.from.name && <span className="soft"> {m.from.address}</span>}</div>
          <button type="button" className="to" aria-expanded={details} onClick={() => setDetails(!details)}>an {m.to.map(nameOf).join(', ') || 'unbekannt'}{m.cc.length > 0 && `, Cc ${m.cc.map(nameOf).join(', ')}`} {details ? <ChevronUp size={13} /> : <ChevronDown size={13} />}</button>
          {details && <dl><dt>Von</dt><dd>{people([m.from])}</dd><dt>An</dt><dd>{people(m.to)}</dd>{m.cc.length > 0 && <><dt>Cc</dt><dd>{people(m.cc)}</dd></>}{m.replyTo.length > 0 && <><dt>Antwort an</dt><dd>{people(m.replyTo)}</dd></>}<dt>Ordner</dt><dd>{m.folderName}</dd></dl>}
        </div>
        <time>{longDate(m.date)}</time>
        {!single && <IconButton label="Zuklappen" onClick={onToggle}><ChevronUp size={16} /></IconButton>}
      </header>
      {m.invite && <Invite m={m} />}
      {files.length > 0 && <ul className="files">{files.map((a) => {
        const viewable = /^(image\/(png|jpeg|gif|webp|bmp)|application\/pdf)$/i.test(a.contentType);
        return <li key={a.id}><Paperclip size={14} /><a href={`/api/attachments/${a.id}${viewable ? '?inline' : ''}`} {...(viewable ? { target: '_blank', rel: 'noreferrer' } : { download: a.filename })}>{a.filename || 'Anlage'}</a><span className="soft">{size(a.size)}</span>{viewable && <a className="save" href={`/api/attachments/${a.id}`} download={a.filename}>Speichern</a>}</li>;
      })}</ul>}
      {m.html ? <HtmlBody m={m} /> : <div className="text-body"><Linked text={m.text} /></div>}
    </section>
  );
}

function Linked({ text }: { text: string }) {
  return text.split(/(https?:\/\/[^\s<>"]+[^\s<>".,;:!?)\]])/g).map((p, i) => (i % 2 ? <a key={i} href={p} target="_blank" rel="noreferrer">{p}</a> : p));
}

/** HTML mail is a document of its own without scripts; the frame is only sized and its links are watched from here. */
function HtmlBody({ m }: { m: MessageFull }) {
  const { boot, compose } = useApp();
  const [images, setImages] = useState(boot.settings.loadRemoteImages);
  const [height, setHeight] = useState(120);
  const ref = useRef<HTMLIFrameElement>(null);
  const observer = useRef<ResizeObserver>(undefined);
  useEffect(() => () => observer.current?.disconnect(), []);
  const onLoad = () => {
    const doc = ref.current?.contentDocument;
    if (!doc?.body) return;
    const measure = () => setHeight(Math.min(Math.max(doc.body.scrollHeight, doc.documentElement.offsetHeight) + 6, 30_000));
    measure();
    observer.current?.disconnect();
    observer.current = new ResizeObserver(measure);
    observer.current.observe(doc.body);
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
      {m.hasRemoteImages && !images && <p className="notice"><Image size={15} />Externe Bilder sind blockiert. Beim Laden erfährt der Absender, dass du die Mail öffnest. <button type="button" onClick={() => setImages(true)}>Bilder laden</button></p>}
      <iframe ref={ref} className="html-body" title="Inhalt der Nachricht" sandbox="allow-same-origin allow-popups allow-popups-to-escape-sandbox" src={`/api/messages/${m.id}/body${images ? '?images=1' : ''}`} style={{ height }} onLoad={onLoad} />
    </>
  );
}

const STATUS: Record<AttendeeStatus, string> = { accepted: 'Zugesagt', tentative: 'Mit Vorbehalt zugesagt', declined: 'Abgesagt', 'needs-action': 'Noch nicht beantwortet' };
function Invite({ m }: { m: MessageFull }) {
  const ui = useUi();
  const i = m.invite!;
  const [busy, setBusy] = useState(false);
  const respond = async (status: 'accepted' | 'tentative' | 'declined') => { setBusy(true); await ui.attempt(api('POST', `/messages/${m.id}/invite`, { status, comment: '' }), `${STATUS[status]}. Der Organisator wird informiert.`); setBusy(false); refresh('thread', 'calendar'); };
  const date = new Date(i.start).toLocaleDateString('de-DE', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric', ...(i.allDay ? { timeZone: 'UTC' } : {}) });
  return (
    <div className="invite">
      <div><b>{i.title || 'Termin'}</b><span>{date}{!i.allDay && `, ${time(i.start)} bis ${time(i.end)}`}{i.recurring && ', wiederkehrend'}</span>{i.location && <span>{i.location}</span>}</div>
      {i.method === 'REQUEST' ? <div className="invite-actions">{i.myStatus && i.myStatus !== 'needs-action' && <span className="chip">{STATUS[i.myStatus]}</span>}
        <Button kind={i.myStatus ? 'plain' : 'main'} disabled={busy} onClick={() => void respond('accepted')}>Zusagen</Button><Button disabled={busy} onClick={() => void respond('tentative')}>Vorbehalt</Button><Button disabled={busy} onClick={() => void respond('declined')}>Absagen</Button></div>
        : <span className="chip">{i.method === 'CANCEL' ? 'Termin abgesagt' : i.method === 'REPLY' ? 'Antwort auf eine Einladung' : 'Termin'}</span>}
    </div>
  );
}

const WISHES = [['Kürzer', 'Kürze den Entwurf deutlich, ohne Inhalte wegzulassen, die gebraucht werden.'], ['Förmlicher', 'Schreibe den Entwurf förmlicher.'], ['Persönlicher', 'Schreibe den Entwurf wärmer und persönlicher.'], ['Freundlich absagen', 'Formuliere stattdessen eine freundliche Absage.']] as const;
const SURE = { high: 'Durch Quellen gedeckt', medium: 'Teilweise durch Quellen gedeckt', low: 'Kaum durch Quellen gedeckt' } as const;
const GAP = /\[[^\]\n]{2,120}\]/g;

function DraftDock({ m, ai }: { m: MessageFull; ai: AiInfo | null }) {
  const { boot, compose, send, go } = useApp();
  const ui = useUi();
  const [text, setText] = useState(ai?.draft ?? '');
  const [wish, setWish] = useState('');
  const [open, setOpen] = useState(true);
  const [toAll, setToAll] = useState(false);
  const area = useRef<HTMLTextAreaElement>(null), dirty = useRef(false);
  const stamp = ai?.updatedAt;
  useEffect(() => { if (!dirty.current) setText(ai?.draft ?? ''); }, [stamp, ai?.draft]);
  useEffect(() => {
    if (!dirty.current) return;
    const t = setTimeout(() => { void api('PATCH', `/messages/${m.id}/ai`, { draft: text }).then(() => { dirty.current = false; }, () => {}); }, 700);
    return () => clearTimeout(t);
  }, [text, m.id]);
  useLayoutEffect(() => { const a = area.current; if (a) { a.style.height = '0'; a.style.height = `${a.scrollHeight + 2}px`; } }, [text, open, ai?.status]);

  const ask = async (instruction: string | null) => {
    if (dirty.current) await api('PATCH', `/messages/${m.id}/ai`, { draft: text }).catch(() => {});
    dirty.current = false;
    if (await ui.attempt(api('POST', `/messages/${m.id}/ai`, { instruction }))) { setWish(''); refresh('thread', 'list'); }
  };
  const busy = ai && ['queued', 'triaging', 'drafting'].includes(ai.status);
  const example = ai?.isExample;
  if (busy) return <aside className="dock slim"><span className="pulse" /><span>{ai.error ?? { queued: 'Wartet auf die KI.', triaging: 'Die KI liest die Mail.', drafting: 'Der Entwurf wird mit deiner Wissensdatenbank formuliert.' }[ai.status as 'queued']}</span>{ai.error && <Button onClick={() => go('einstellungen', 'ki')}>KI-Einstellungen</Button>}</aside>;
  if (!ai || ai.status !== 'ready' || !ai.draft) {
    const reason = !ai || ai.status === 'discarded' ? '' : ai.status === 'error' ? ai.error : ai.reason;
    if (!boot.settings.aiEnabled) return reason && ai?.status !== 'discarded' ? <aside className="dock slim"><span>{reason}</span></aside> : null;
    return <aside className="dock slim"><span>{reason || 'Für diese Mail gibt es keinen Entwurf.'}</span><Button icon={<Sparkles size={15} />} onClick={() => void ask(null)}>Entwurf erstellen</Button></aside>;
  }
  const gaps = text.match(GAP) ?? [];
  const payload = () => answer(m, toAll ? 'replyAll' : 'reply', boot, text);
  const jump = () => { const a = area.current, at = text.indexOf(gaps[0]!); if (a) { a.focus(); a.setSelectionRange(at, at + gaps[0]!.length); } };
  return (
    <aside className="dock" aria-label="Antwortentwurf">
      <header>
        <button type="button" className="dock-title" aria-expanded={open} onClick={() => setOpen(!open)}><span className="chip mark">Entwurf</span><span>an {toAll ? 'alle' : nameOf(m.replyTo[0] ?? m.from)}</span>{open ? <ChevronDown size={16} /> : <ChevronUp size={16} />}</button>
        {ai.confidence && <span className={`sure ${ai.confidence}`}>{SURE[ai.confidence]}</span>}
        {example && <span className="soft" title="In der Demo ist keine KI angemeldet.">Beispiel, nicht von einer KI erzeugt</span>}
      </header>
      {open && <>
        <div className="dock-scroll">
          {ai.openQuestions.length > 0 && <div className="questions"><b>Das weiß die KI nicht:</b><ul>{ai.openQuestions.map((q) => <li key={q}>{q}</li>)}</ul></div>}
          <textarea ref={area} aria-label="Text des Entwurfs" value={text} onChange={(e) => { dirty.current = true; setText(e.target.value); }} spellCheck />
          {ai.sources.length > 0 && <div className="sources">{ai.sources.map((s, i) => <details key={i}><summary><FileText size={13} />{s.title}</summary><p>{s.snippet}</p></details>)}</div>}
        </div>
        {boot.settings.aiEnabled && (
          <form className="wishes" onSubmit={(e) => { e.preventDefault(); if (wish.trim()) void ask(wish.trim()); }}>
            <input value={wish} onChange={(e) => setWish(e.target.value)} placeholder="Was soll anders sein?" aria-label="Wunsch an die KI" />
            <Menu label="Vorschläge" icon={<Sparkles size={15} />} text="Umformulieren">{(close) => <>{WISHES.map(([label, prompt]) => <button key={label} type="button" onClick={() => { close(); void ask(prompt); }}>{label}</button>)}<button type="button" onClick={() => { close(); void ask(null); }}>Ganz neu schreiben</button></>}</Menu>
          </form>
        )}
        <footer>
          {gaps.length ? <Button kind="main" onClick={jump}>{gaps.length === 1 ? 'Lücke ausfüllen' : `${gaps.length} Lücken ausfüllen`}</Button>
            : <Button kind="main" onClick={async () => { if (await send(payload())) refresh('thread', 'list'); }}>Senden</Button>}
          <Button onClick={() => compose(payload())}>Im Editor öffnen</Button>
          {m.to.length + m.cc.length > 1 && <label className="check inline"><input type="checkbox" checked={toAll} onChange={(e) => setToAll(e.target.checked)} /><span>An alle</span></label>}
          <Button kind="quiet" className="push" onClick={() => void ui.attempt(api('DELETE', `/messages/${m.id}/ai`)).then(() => refresh('thread', 'list', 'boot'))}>Verwerfen</Button>
        </footer>
      </>}
    </aside>
  );
}
