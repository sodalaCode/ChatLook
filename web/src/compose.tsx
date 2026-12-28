import { EditorContent, useEditor } from '@tiptap/react';
import { ALargeSmall, AppWindow, ChevronDown, ImagePlus, Lock, LockOpen, Mail, Maximize2, Minimize2, Minus, Monitor, MoreHorizontal, Paperclip, PenLine, ShieldCheck, Sparkles, SpellCheck, NotepadText, Trash2, Users, X } from 'lucide-react';
import { lazy, Suspense, useCallback, useEffect, useRef, useState, type CSSProperties } from 'react';
import { t } from '../../shared/i18n.ts';
import type { Address, ComposePayload, LocalDraft, MessageFull } from '../../shared/types.ts';
import { MAIL_FONTS } from '../../shared/mailfont.ts';
import { replySignature, splitSignature } from '../../shared/signature.ts';
import { AdviceMenu } from './advice.tsx';
import { api, isoLocal, nameOf, openDraft, parseAddresses, readBase64, refresh, size, tell, textToHtml, useGet, validAddress, when } from './api.ts';
import { Together } from './together.tsx';
import { useApp } from './app.tsx';
import { EXTENSIONS, heavy, insertPictures, isPicture, smaller, Toolbar } from './editor.tsx';
import { Mentions } from './mention.tsx';
import { MessageView, REMIND } from './reader.tsx';
import { fillIn, TemplateDialog, useTemplates } from './templates.tsx';
import { Avatar, Button, Check, Failed, Field, IconButton, Kind, Menu, useUi, keyText } from './ui.tsx';

const PickFiles = lazy(() => import('./files.tsx').then((m) => ({ default: m.PickFiles })));
export interface ComposeState { key: number; payload: ComposePayload; draftId: number | null; unsaved?: boolean; /** Only the title is in view. aside: because another message was opened. */ folded?: boolean | 'aside' }
/** Replies start next to the original where there is room, new messages in the corner; the last choice counts. */
const sizeKey = (p: ComposePayload) => (p.mode === 'new' ? 'compose-new' : 'compose-reply');
const startsLarge = (p: ComposePayload) => innerWidth >= 1000 && (localStorage.getItem(sizeKey(p)) ?? (p.mode === 'new' ? 'small' : 'large')) === 'large';
const MAX_BYTES = 25 * 1024 * 1024;
const tooLarge = (files: ComposePayload['attachments'], html: string) => (html.length + files.reduce((n, a) => n + a.contentBase64.length, 0)) * 0.75 > MAX_BYTES;

/** A window that is there for one message only. It closes with the message. */
export function ComposeWindow({ id }: { id: number }) {
  const [state, setState] = useState<ComposeState | null>(null), [error, setError] = useState<Error | null>(null);
  const load = useCallback(() => { setError(null); api<LocalDraft>('GET', `/drafts/${id}`).then((d) => setState({ key: Date.now(), payload: d.payload, draftId: d.id }), setError); }, [id]);
  useEffect(load, [load]);
  // The main window can tell by this that the draft is open here.
  useEffect(() => { let free = () => {}; void navigator.locks?.request(`draft-${id}`, { ifAvailable: true }, () => new Promise<void>((done) => { free = done; })); return () => free(); }, [id]);
  if (error) return <main className="page alone"><Failed error={error} refetch={load} /></main>;
  return state && <Compose state={state} own onClose={() => window.close()} />;
}

export function Compose({ state, own = false, slot = 0, onClose, onFold = () => {} }: { state: ComposeState; own?: boolean; /** Position among the folded ones. */ slot?: number; onClose: () => void; onFold?: (folded: boolean) => void }) {
  const { boot, send, check, go, wanted, query } = useApp();
  const ui = useUi();
  const [p, setP] = useState(state.payload);
  const [copies, setCopies] = useState(state.payload.cc.length + state.payload.bcc.length > 0);
  const [large, setLarge] = useState(() => own || startsLarge(state.payload));
  const [saved, setSaved] = useState(false), folded = !!state.folded, written = useRef(!!state.unsaved);
  const [busy, setBusy] = useState(false);
  const [ai, setAi] = useState<{ open: boolean; prompt: string; busy: boolean; note: string }>({ open: false, prompt: '', busy: false, note: '' });
  const [over, setOver] = useState<'files' | 'pictures' | null>(null);
  const [format, setFormat] = useState(() => localStorage.getItem('compose-format') !== 'off');
  const [keep, setKeep] = useState<string | null>(null);
  const templates = useTemplates();
  const draftId = useRef(state.draftId), touched = useRef(!!state.unsaved), closed = useRef(false), saving = useRef<Promise<boolean>>(Promise.resolve(true));
  // While a mail is looked through and handed over, nothing in it may change. Closing stops it until the very last moment.
  const under = useRef<'' | 'way' | 'stopped' | 'gone'>(''), sheet = useRef<HTMLElement>(null);
  useEffect(() => { for (const c of sheet.current!.children) (c as HTMLElement).inert = busy && c.tagName !== 'HEADER'; if (busy) sheet.current!.focus(); }, [busy]);
  const files = useRef<HTMLInputElement>(null);
  // The large view covers the page, so it steps aside as soon as someone wants to see something there.
  const searched = useRef(query);
  useEffect(() => { if (!own && (wanted || query !== searched.current)) setLarge(false); }, [own, wanted, query]);
  useEffect(() => { if (own) return; const small = () => { if (Date.now() - state.key > 500) setLarge(false); /* else the change that led here */ }; addEventListener('hashchange', small); return () => removeEventListener('hashchange', small); }, [own, state.key]);
  /** Only the title stays in view, so that one can look something up behind the window. */
  const fold = () => { onFold(true); requestAnimationFrame(() => sheet.current?.querySelector<HTMLElement>('.unfold')?.focus()); };
  const unfold = () => { onFold(false); requestAnimationFrame(() => editor?.commands.focus()); };
  // A message in which nothing was written does not wait at the bottom of the window.
  useEffect(() => { if (!folded) return; setLarge(false); if (state.folded === 'aside' && !written.current) onClose(); }, [folded]);
  // The draft is open here already: a second copy would overwrite it.
  useEffect(() => {
    const show = (e: Event) => { const d = (e as CustomEvent<{ id: number; open: boolean }>).detail; if (d.id !== draftId.current) return; d.open = true; unfold(); };
    addEventListener('draft', show); return () => removeEventListener('draft', show);
  });
  const resize = () => { localStorage.setItem(sizeKey(p), large ? 'small' : 'large'); setLarge(!large); };
  /** Nothing has been written yet: the draft is only there because the message moved into this window. */
  const blank = useRef(own && location.hash.endsWith('&blank'));
  const change = useCallback((patch: Partial<ComposePayload>) => { touched.current = written.current = true; blank.current = false; setSaved(false); setP((x) => ({ ...x, ...patch })); }, []);
  const source = useGet<MessageFull>('source', p.relatedMessageId ? `/messages/${p.relatedMessageId}` : null).data;

  // S/MIME is only offered to those who have a certificate for the sender.
  const account = boot.accounts.find((a) => a.id === p.accountId)!, sender = p.from ?? account.email, everyone = [...p.to, ...p.cc].map((a) => a.address);
  const [ready, setReady] = useState<{ own: boolean; missing: string[] } | null>(null);
  const names = everyone.join('\n');
  useEffect(() => {
    let current = true;
    void api<{ own: boolean; missing: string[] }>('POST', '/certificates/ready', { sender, recipients: names ? names.split('\n') : [] }).then((r) => { if (current) setReady(r); }, () => {});
    return () => { current = false; };
  }, [sender, names]);
  const sign = p.sign ?? (boot.settings.smimeSign && !!ready?.own);

  const mention = useRef<(e: KeyboardEvent) => boolean>(() => false);
  // Who moves into a window of its own goes on writing where they were.
  const at = useRef(own ? Number(/\?at=(\d+)/.exec(location.hash)?.[1] ?? 0) : 0);
  const editor = useEditor({
    extensions: EXTENSIONS, content: state.payload.html, parseOptions: { preserveWhitespace: at.current > 0 }, autofocus: at.current > 1 ? at.current : state.payload.to.length ? 'start' : false,
    textDirection: 'auto', editorProps: { attributes: { 'aria-label': t('Message'), class: 'prose' },
      // A copied picture goes into the text. Office programs add one to copied text as well; there the text counts.
      handleKeyDown: (_view, e) => mention.current(e),
      // The editor would select the whole paragraph, and the next letter would replace it.
      handleDOMEvents: { keydown: (_view, e) => { if (e.key !== 'Escape') return false; if (mention.current(e)) e.preventDefault(); return true; } },
      handlePaste: (_view, e) => { const list = [...e.clipboardData?.files ?? []]; if (!list.length || e.clipboardData!.getData('text/plain').trim()) return false; place.current(list); return true; } },
    onUpdate: ({ editor: e }) => change({ html: e.getHTML() }),
  });

  const latest = useRef(p);
  latest.current = p;
  // Every change is kept; a crash or a closed window loses nothing.
  const save = useCallback((payload: ComposePayload, done = false) => {
    const run = saving.current.then(async () => { if (closed.current) return true; const r = await api<{ id: number }>('POST', '/drafts', { id: draftId.current, payload, done }); draftId.current = r.id; if (latest.current === payload) { touched.current = false; setSaved(true); } return true; });
    saving.current = run.catch(() => false);
    return run;
  }, []);
  useEffect(() => { if (!touched.current) return; const timer = setTimeout(() => void save(p).catch(() => {}), 1200); return () => clearTimeout(timer); }, [p, save]);
  useEffect(() => {
    /** Whether there is something to save. What is not handed over yet stays a draft. */
    const open = () => { if (under.current === 'way') { under.current = 'stopped'; closed.current = false; } return touched.current && !closed.current; };
    // A window that closes waits for nobody. The request outlives the page as long as it is not too large; the rest was saved a second ago.
    const last = () => { if (blank.current && !closed.current) fetch(`/api/drafts/${draftId.current}`, { method: 'DELETE', keepalive: true }).catch(() => {}); if (!open()) return; const body = JSON.stringify({ id: draftId.current, payload: latest.current, done: true }); fetch('/api/drafts', { method: 'POST', headers: { 'content-type': 'application/json' }, body, keepalive: body.length < 60_000 }).catch(() => {}); };
    const soon = () => { if (touched.current && !closed.current) void save(latest.current).catch(() => {}); };
    // The desktop app asks before it stops the server, and waits for the answer.
    const quit = (e: Event) => { if (open()) (e as CustomEvent<Promise<unknown>[]>).detail.push(save(latest.current)); };
    addEventListener('pagehide', last); addEventListener('blur', soon); addEventListener('quit', quit);
    return () => { removeEventListener('pagehide', last); removeEventListener('blur', soon); removeEventListener('quit', quit); };
  }, [save]);
  // Another message takes the place of this one.
  useEffect(() => () => { if (written.current && !closed.current) ui.toast(t('Saved as a draft')); if (touched.current && !closed.current) void save(latest.current, true).then(() => refresh('drafts', 'boot'), () => {}); }, [save]);

  /** Pictures into the text, everything else next to it. */
  const place = useRef<(list: File[], at?: number) => void>(() => {});
  const [picking, setPicking] = useState(false);
  const attach = async (list: Iterable<File>) => {
    const added = await ui.attempt(Promise.all([...list].map(async (f) => ({ filename: f.name, contentType: f.type || 'application/octet-stream', contentBase64: await readBase64(f) }))));
    if (!added) return;
    // Another file may have arrived while this one was read.
    if (tooLarge([...latest.current.attachments, ...added], latest.current.html)) return ui.toast(t('Together, the attachments are larger than 25 MB. Most servers do not accept that.'), { error: true });
    change({}); setP((x) => ({ ...x, attachments: [...x.attachments, ...added] }));
  };
  /** Pictures that would not become smaller are not offered again. */
  const [kept, setKept] = useState<string[]>([]);
  const shrink = async () => {
    const made = await ui.attempt(Promise.all(latest.current.attachments.map(async (a) => [a, await smaller(a)] as const)));
    if (!made) return;
    const by = new Map(made);
    setKept(made.map(([, b]) => b.contentBase64)); change({}); setP((x) => ({ ...x, attachments: x.attachments.map((a) => by.get(a) ?? a) }));
  };
  place.current = (list, at) => { const [inside, beside] = [list.filter(isPicture), list.filter((f) => !isPicture(f))]; if (inside.length) void ui.attempt(insertPictures(editor!, inside, at)); if (beside.length) void attach(beside); };

  const submit = async (sendAt: number | null = null) => {
    if (under.current) return;
    under.current = 'way';
    try { await hand(sendAt); } finally { under.current = ''; }
  };
  const hand = async (sendAt: number | null) => {
    // An address that is still being typed belongs to the message.
    const field = document.activeElement;
    if (field instanceof HTMLElement && field.closest('.people')) { field.blur(); await new Promise((r) => setTimeout(r)); }
    const p = latest.current;
    const all = [...p.to, ...p.cc, ...p.bcc], bad = all.find((a) => !validAddress(a.address));
    if (bad) return ui.toast(t('“{address}” is not a valid address.', { address: bad.address }), { error: true });
    if (!all.length) return ui.toast(t('Please enter at least one recipient.'), { error: true });
    if (p.encrypt && ready && (!ready.own || ready.missing.length)) return ui.toast(ready.own ? t('There is no trusted certificate for {address}. To get one, open a signed message from this person.', { address: ready.missing[0]! }) : t('There is no valid certificate for {address}. You can add one in the settings.', { address: sender }), { error: true });
    if (tooLarge(p.attachments, p.html)) return ui.toast(t('Together, the attachments are larger than 25 MB. Most servers do not accept that.'), { error: true });
    if (p.separately && p.to.length > 1 && !await ui.ask(t('Send {n} separate messages, one to each person?', { n: p.to.length }), t('Send'), false)) return;
    setBusy(true);
    await saving.current;
    closed.current = true; // no late save may bring the draft back
    if (await send({ ...p, sign, html: editor?.getHTML() ?? p.html }, { sendAt, draftId: draftId.current, alive: (last) => { if (under.current === 'stopped') return false; if (last) under.current = 'gone'; return true; } })) return onClose();
    if (under.current as string === 'stopped') return; // closed in the meantime
    closed.current = false; setBusy(false);
    // It did not leave, and its place has been taken in the meantime.
    if (!sheet.current && touched.current) { ui.toast(t('Saved as a draft')); void save(latest.current, true).then(() => refresh('drafts', 'boot'), () => {}); }
  };
  const close = async () => {
    if (under.current === 'gone') return;
    if (under.current) { under.current = 'stopped'; closed.current = false; }
    // What could not be saved must not be closed as if it had been.
    if ((touched.current || draftId.current) && !await ui.attempt(save(touched.current ? { ...p, html: editor?.getHTML() ?? p.html } : p, true))) { if (under.current) closed.current = true; return; }
    closed.current = true; refresh('drafts', 'boot'); onClose(); if (draftId.current) { if (own) tell({ done: t('Saved as a draft') }); else ui.toast(t('Saved as a draft')); }
  };
  const letGo = async () => {
    if (under.current) return;
    setBusy(true); await saving.current;
    const fresh = !touched.current && !draftId.current;
    const r = await ui.attempt(api<{ id: number }>('POST', '/drafts', { id: draftId.current, payload: { ...p, html: editor?.getHTML() ?? p.html } }));
    setBusy(false);
    if (!r) return;
    draftId.current = r.id;
    if (openDraft(r.id, p.mode !== 'new' && !!source, editor?.state.selection.from, fresh)) { closed.current = true; refresh('drafts', 'boot'); onClose(); }
  };
  const discard = async () => {
    if (touched.current || draftId.current) { if (!await ui.ask(t('Discard this message?'), t('Discard'))) return; }
    await saving.current; closed.current = true;
    if (draftId.current) await ui.attempt(api('DELETE', `/drafts/${draftId.current}`));
    onClose();
  };
  const askAi = async () => {
    if (!editor || !ai.prompt.trim()) return;
    setAi({ ...ai, busy: true, note: '' });
    const before = editor.getHTML(), signature = splitSignature(before, account).signature || (p.mode === 'new' ? account.signature : replySignature(account));
    const r = await ui.attempt(api<{ reply: string; openQuestions: string[] }>('POST', '/ai/compose', { accountId: p.accountId, prompt: ai.prompt.trim(), current: editor.getText({ blockSeparator: '\n' }).trim(), relatedMessageId: p.relatedMessageId, recipients: [...p.to, ...p.cc].map((a) => a.address), hidden: p.bcc.map((a) => a.address), encrypt: !!p.encrypt }));
    if (editor.isDestroyed) return;
    // What was written in the meantime stays, below the text of the AI.
    const now = editor.getHTML(), kept = now !== before;
    if (r) { editor.commands.setContent(textToHtml(r.reply) + (kept ? now : signature), { emitUpdate: true }); setAi({ open: true, prompt: '', busy: false, note: kept ? t('Inserted above, because you have gone on writing.') : r.openQuestions.length ? t('Still open: {questions}', { questions: r.openQuestions.join(' ') }) : t('Inserted. Ctrl+Z brings back the previous text.') }); }
    else setAi((x) => ({ ...x, busy: false }));
  };
  const forwarded = source?.attachments.filter((a) => p.forwardAttachmentIds.includes(a.id)) ?? [];
  const title = { new: t('New message'), reply: t('Reply'), replyAll: t('Reply all'), forward: t('Forward') }[p.mode];
  useEffect(() => { if (own) document.title = p.subject || title; }, [own, p.subject, title]);
  const pair = large && p.mode !== 'new' && source;
  return (<>
    {large && <div className="compose-desk">{pair && <aside className="original" aria-label={t('Original message from {name}, {date}', { name: nameOf(source.from), date: when(source.date) })}><h2 className="subject" dir="auto">{source.subject || t('(No subject)')}</h2><MessageView m={source} open single onToggle={() => {}} /></aside>}</div>}
    <section className={`compose${large ? ' large' : ''}${pair ? ' paired' : ''}${over ? ' over' : ''}${folded ? ' folded' : ''}`} ref={sheet} style={{ '--place': slot } as CSSProperties} tabIndex={-1} role="dialog" aria-label={folded ? p.subject || title : title}
      onKeyDown={(e) => { if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') { e.preventDefault(); if (!folded) void submit(); /* not what is out of sight */ } if (e.key === 'Escape' && !e.defaultPrevented) void close(); }}
      onDragOver={(e) => { if (e.dataTransfer.types.includes('Files')) { e.preventDefault(); setOver([...e.dataTransfer.items].every(isPicture) ? 'pictures' : 'files'); } }} onDragLeave={(e) => { if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setOver(null); }}
      onDropCapture={(e) => { setOver(null); const list = [...e.dataTransfer.files]; if (!list.length) return; e.preventDefault(); e.stopPropagation(); if ((e.target as Element).closest('.into')) { (e.target as Element).closest<HTMLElement>('.drop-hint')!.style.display = 'none'; place.current(list, editor?.view.posAtCoords({ left: e.clientX, top: e.clientY })?.pos); } else void attach(list); }}>
      <header>{folded ? <button type="button" className="unfold" title={t('Open')} onClick={unfold}><PenLine size={15} /><b dir="auto">{p.subject || title}</b></button> : <h2>{title}</h2>}{saved && <small role="status">{t('Saved')}</small>}<span className="push" />{!own && <>{!folded && <IconButton label={t('Minimize')} onClick={fold}><Minus size={17} /></IconButton>}<span className="not-small"><IconButton label={t('Open in a new window')} disabled={busy} onClick={() => void letGo()}><AppWindow size={16} /></IconButton><IconButton label={large ? t('Make smaller') : t('Make larger')} onClick={() => { if (folded) unfold(); else resize(); }}>{large ? <Minimize2 size={16} /> : <Maximize2 size={16} />}</IconButton></span><IconButton label={t('Close and save')} onClick={() => void close()}><X size={18} /></IconButton></>}</header>
      <div className="compose-fields">
        {(boot.accounts.length > 1 || account.aliases.length > 0) && <label className="line"><span>{t('From')}</span><select value={`${p.accountId} ${p.from ?? ''}`} disabled={p.forwardAttachmentIds.length > 0} onChange={(e) => {
          const [id, from] = e.target.value.split(' '), next = Number(id);
          if (next === p.accountId) return change({ from: from || null });
          const html = editor?.getHTML() ?? p.html, other = boot.accounts.find((a) => a.id === next)!, before = splitSignature(html, account), after = p.mode === 'new' ? other.signature : replySignature(other);
          if (before.signature && editor) editor.commands.setContent(before.text + after);
          change({ accountId: next, from: from || null });
        }}>{boot.accounts.flatMap((a) => [{ name: a.name, address: a.email, from: '' }, ...a.aliases.map((x) => ({ name: x.name || a.name, address: x.address, from: x.address }))].map((x) => <option key={`${a.id} ${x.from}`} value={`${a.id} ${x.from}`}>{x.name ? `${x.name} <${x.address}>` : x.address}</option>))}</select></label>}
        <div className="line"><span id="to">{t('To')}</span><People label={t('To')} value={p.to} onChange={(to) => change({ to })} autoFocus={!p.to.length} />{!copies && <button type="button" className="text-btn" onClick={() => setCopies(true)}>{t('Cc/Bcc')}</button>}</div>
        {copies && <><div className="line"><span>Cc</span><People label="Cc" value={p.cc} onChange={(cc) => change({ cc })} /></div><div className="line"><span>{t('Bcc')}</span><People label={t('Bcc')} value={p.bcc} onChange={(bcc) => change({ bcc })} /></div></>}
        {!p.separately && (p.mode === 'new' || p.mode === 'forward') && <Together accountId={p.accountId} chosen={[...p.to, ...p.cc, ...p.bcc]} onAdd={(x) => change({ to: [...p.to, x] })} />}
        <label className="line title"><input value={p.subject} placeholder={t('Subject')} aria-label={t('Subject')} dir="auto" onChange={(e) => change({ subject: e.target.value })} /></label>
      </div>
      <div className={`compose-scroll${boot.settings.mailFont || boot.settings.mailSize ? ' own-font' : ''}`} style={{ '--mail-font': MAIL_FONTS[boot.settings.mailFont], '--mail-size': boot.settings.mailSize ? `${boot.settings.mailSize}pt` : '15px' } as React.CSSProperties}>
        {/* The empty space below the signature belongs to the text: a click there does not start behind the signature. */}
        <EditorContent editor={editor} onMouseDown={(e) => {
          const last = editor?.view.dom.lastElementChild, { text, signature } = splitSignature(editor?.getHTML() ?? '', account);
          if (e.button || !last || !signature || e.clientY <= last.getBoundingClientRect().bottom || new DOMParser().parseFromString(text, 'text/html').body.textContent?.trim()) return;
          e.preventDefault(); editor!.commands.focus('start');
        }} />
        {editor && <Mentions editor={editor} people={[...p.to, ...p.cc]} keys={mention} onPick={(a) => { const { to, cc, bcc } = latest.current; if (![...to, ...cc, ...bcc].some((x) => x.address.toLowerCase() === a.address.toLowerCase())) change({ to: [...to, a] }); }} />}
        {pair ? <label className="check inline quote"><input type="checkbox" checked={p.includeQuote} onChange={(e) => change({ includeQuote: e.target.checked })} /><span>{t('Include the original message')}</span></label> : source && p.mode !== 'new' && <details className="quote"><summary><input type="checkbox" checked={p.includeQuote} aria-label={t('Include the original message')} onClick={(e) => e.stopPropagation()} onChange={(e) => change({ includeQuote: e.target.checked })} />{t('Original message from {name}, {date}', { name: nameOf(source.from), date: when(source.date) })}</summary><div>{source.text.slice(0, 6000)}</div></details>}
      </div>
      {(p.attachments.length > 0 || forwarded.length > 0) && <ul className="files">
        {forwarded.map((a) => <li key={`f${a.id}`}><Kind name={a.filename} /><b>{a.filename}</b><span className="soft">{size(a.size)}</span><IconButton label={t('Remove {name}', { name: a.filename })} onClick={() => change({ forwardAttachmentIds: p.forwardAttachmentIds.filter((x) => x !== a.id) })}><X size={13} /></IconButton></li>)}
        {p.attachments.map((a, i) => <li key={i}><Kind name={a.filename} /><b>{a.filename}</b><span className="soft">{size(a.contentBase64.length * 0.75)}</span><IconButton label={t('Remove {name}', { name: a.filename })} onClick={() => change({ attachments: p.attachments.filter((_, j) => j !== i) })}><X size={13} /></IconButton></li>)}
        {p.attachments.some((a) => heavy(a) && !kept.includes(a.contentBase64)) && <li><button type="button" className="save" disabled={busy} onClick={() => void shrink()}>{t('Make pictures smaller')}</button></li>}
      </ul>}
      {ai.open && <form className="wishes" onSubmit={(e) => { e.preventDefault(); void askAi(); }}><Sparkles size={17} className={ai.busy ? 'thinking' : ''} />
        <input autoFocus value={ai.prompt} disabled={ai.busy} onChange={(e) => setAi({ ...ai, prompt: e.target.value })} placeholder={t('e.g. Ask politely to move the meeting to next week')} aria-label={t('Instruction for the AI')} />
        <Button type="submit" disabled={ai.busy || !ai.prompt.trim()}>{ai.busy ? t('Writing …') : t('Write')}</Button>{ai.note && <small>{ai.note}</small>}</form>}
      {p.encrypt && ready && ready.missing.length > 0 && <p className="notice"><Lock size={16} /><span>{t('There is no trusted certificate for {address}. To get one, open a signed message from this person.', { address: ready.missing.join(', ') })}</span></p>}
      {editor && format && <Toolbar editor={editor} people={[...p.to, ...p.cc]} accountId={p.accountId} />}
      <footer>
        <div className="send"><Button kind="main" disabled={busy} title={keyText(t('Ctrl+Enter'))} onClick={() => void submit()}>{t('Send')}</Button>
          <Menu label={t('Send later')} icon={<ChevronDown size={16} />}>{(done) => <Later onPick={(at) => { done(); void submit(at); }} />}</Menu></div>
        <IconButton label={t('Formatting')} on={format} onClick={() => { localStorage.setItem('compose-format', format ? 'off' : 'on'); setFormat(!format); }}><ALargeSmall size={19} /></IconButton>
        <Menu label={t('Attach file')} icon={<Paperclip size={17} />}>{(done) => <><button type="button" onClick={() => { files.current?.click(); done(); }}><Monitor size={15} />{t('From this computer …')}</button><button type="button" onClick={() => { done(); setPicking(true); }}><Mail size={15} />{t('From messages …')}</button></>}</Menu>
        {picking && <Suspense><PickFiles onPick={(list) => void attach(list)} onClose={() => setPicking(false)} /></Suspense>}
        <input ref={files} type="file" multiple hidden onChange={(e) => { void attach(e.target.files ?? []); e.target.value = ''; }} />
        {boot.settings.aiEnabled && <IconButton label={t('Write with AI')} on={ai.open} onClick={() => setAi({ ...ai, open: !ai.open, note: '' })}><Sparkles size={17} /></IconButton>}
        <Menu label={t('Insert template')} icon={<NotepadText size={17} />}>{(done) => <>
          {templates.map((x) => <button key={x.id} type="button" onClick={() => { done(); editor?.chain().focus().insertContent(p.separately ? x.html : fillIn(x.html, p.to)).run(); }}><bdi>{x.name}</bdi></button>)}
          <button type="button" className="soft" disabled={!editor || editor.isEmpty} onClick={() => { done(); const html = editor!.getHTML(); setKeep(splitSignature(html, account).text); }}>{t('Save this text as a template')}</button>
          {templates.length > 0 && <button type="button" className="soft" onClick={() => { done(); void close(); go('settings', 'templates'); }}>{t('Manage templates')}</button>}</>}</Menu>
        {boot.settings.aiEnabled && <IconButton label={t('Check before sending')} onClick={() => void check({ ...p, html: editor?.getHTML() ?? p.html }, false)}><SpellCheck size={17} /></IconButton>}
        {boot.settings.aiEnabled && <AdviceMenu editor={editor} read={() => ({ ...p, html: editor?.getHTML() ?? p.html })} onSubject={(subject) => change({ subject })} />}
        {(ready?.own || p.encrypt) && <><IconButton label={t('Sign')} on={sign} onClick={() => change({ sign: !sign })}><ShieldCheck size={17} /></IconButton>
          <IconButton label={p.encrypt ? t('Encrypted. The subject stays readable.') : t('Encrypt')} on={!!p.encrypt} onClick={() => change({ encrypt: !p.encrypt })}>{p.encrypt ? <Lock size={17} /> : <LockOpen size={17} />}</IconButton></>}
        <Menu label={t('Options')} icon={<MoreHorizontal size={17} />}>{() => <div className="menu-form">
          {account.signatures.length > 0 && <Field label={t('Signature')}><select value={splitSignature(p.html, account).signature} onChange={(e) => {
            if (!editor) return;
            editor.commands.setContent(splitSignature(editor.getHTML(), account).text + e.target.value, { emitUpdate: true });
          }}><option value="">{t('None')}</option>{account.signature && <option value={account.signature}>{t('Standard')}</option>}{account.signatures.filter((x) => x.html).map((x) => <option key={x.name} value={x.html}>{x.name}</option>)}</select></Field>}
          {p.mode === 'new' && <Check label={t('Send to each person separately')} hint={t('Nobody sees the other recipients. {name} becomes the name of the recipient.', { name: '{name}' })} checked={!!p.separately} onChange={(v) => change({ separately: v })} />}
          <Check label={t('High importance')} checked={p.importance === 'high'} onChange={(v) => change({ importance: v ? 'high' : 'normal' })} />
          <Check label={t('Request a read receipt')} checked={p.requestReadReceipt} onChange={(v) => change({ requestReadReceipt: v })} />
          <Field label={t('Remind me if nobody answers')}><select value={p.remindDays ?? ''} onChange={(e) => change({ remindDays: e.target.value ? Number(e.target.value) : null })}><option value="">{t('Never')}</option>{REMIND.map(([days, l]) => <option key={days} value={days}>{t(l)}</option>)}</select></Field>
        </div>}</Menu>
        <span className="push"><IconButton label={t('Discard')} onClick={() => void discard()}><Trash2 size={17} /></IconButton></span>
      </footer>
      {over && <div className="drop-hint">{over === 'pictures' && <div className="into"><ImagePlus size={30} strokeWidth={1.5} />{t('Insert picture')}</div>}<div><Paperclip size={30} strokeWidth={1.5} />{t('Attach file')}</div></div>}
      {keep !== null && <TemplateDialog value={{ id: null, name: '', html: keep }} onClose={() => setKeep(null)} />}
    </section>
  </>);
}

function Later({ onPick }: { onPick: (at: number) => void }) {
  const tomorrow = new Date(); tomorrow.setDate(tomorrow.getDate() + 1); tomorrow.setHours(8, 0, 0, 0);
  const [value, setValue] = useState(isoLocal(tomorrow));
  const at = new Date(value).getTime();
  return <div className="menu-form"><label className="field"><span>{t('Send on')}</span><input type="datetime-local" value={value} min={isoLocal(new Date())} onChange={(e) => setValue(e.target.value)} /><small>{t('ChatLook has to be running at that time.')}</small></label><Button kind="main" disabled={!(at > Date.now())} onClick={() => onPick(at)}>{t('Schedule')}</Button></div>;
}

/** Address field with suggestions from contacts and mail history. */
export function People({ label, value, onChange, autoFocus, placeholder }: { label: string; placeholder?: string; value: Address[]; onChange: (v: Address[]) => void; autoFocus?: boolean }) {
  const [text, setText] = useState('');
  const [active, setActive] = useState(0);
  const groups = useApp().boot.groups;
  const { data, isPlaceholderData } = useGet<Address[]>('suggest', text.trim().length > 1 ? `/suggest?q=${encodeURIComponent(text.trim())}` : null);
  const fresh = (l: Address[]) => l.filter((f) => !value.some((v) => v.address.toLowerCase() === f.address.toLowerCase()));
  const asked = text.trim().toLocaleLowerCase();
  // Until the answer is there, only those of the last one count that fit what is written now.
  const found = (data ?? []).filter((a) => !isPlaceholderData || `${a.name} ${a.address}`.toLocaleLowerCase().includes(asked));
  // A group stands for its members; everyone sees who else gets the message.
  const list: { key: string; group: string; people: Address[] }[] = asked.length > 1 ? [
    ...groups.filter((g) => g.name.toLocaleLowerCase().includes(asked) && fresh(g.members).length).map((g) => ({ key: `g${g.id}`, group: g.name, people: fresh(g.members) })),
    ...fresh(found).map((a) => ({ key: a.address, group: '', people: [a] }))] : [];
  const add = (a: Address[]) => { if (a.length) onChange([...value, ...a]); setText(''); setActive(0); };
  return (
    <div className="people">
      {value.map((a, i) => <span key={`${a.address}${i}`} className={`person${validAddress(a.address) ? '' : ' bad'}`} title={a.address}><Avatar {...a} />{nameOf(a)}<button type="button" aria-label={t('Remove {name}', { name: nameOf(a) })} onClick={() => onChange(value.filter((_, j) => j !== i))}><X size={12} /></button></span>)}
      <input aria-label={label} placeholder={value.length ? undefined : placeholder} value={text} autoFocus={autoFocus} autoComplete="off" onChange={(e) => { setText(e.target.value); setActive(0); }}
        onBlur={() => { if (text.trim()) add(parseAddresses(text)); }}
        onPaste={(e) => { const t = e.clipboardData.getData('text'); if (/[,;\n]/.test(t)) { e.preventDefault(); add(parseAddresses(t.replace(/\n/g, ','))); } }}
        onKeyDown={(e) => {
          if (e.key === 'ArrowDown' && list.length) { e.preventDefault(); setActive((active + 1) % list.length); }
          else if (e.key === 'ArrowUp' && list.length) { e.preventDefault(); setActive((active + list.length - 1) % list.length); }
          else if ((e.key === 'Enter' && !e.ctrlKey && !e.metaKey) || e.key === ',' || e.key === ';' || (e.key === 'Tab' && text.trim())) { if (!text.trim()) return; e.preventDefault(); add(list[active] && !validAddress(text.trim()) ? list[active].people : parseAddresses(text)); }
          else if (e.key === 'Backspace' && !text && value.length) onChange(value.slice(0, -1));
          else if (e.key === 'Escape' && list.length) { e.preventDefault(); e.stopPropagation(); setText(''); }
        }} />
      {list.length > 0 && <div className="suggestions">{list.map(({ key, group, people: [a, ...more] }, i) => <button key={key} type="button" className={i === active ? 'on' : ''} onPointerDown={(e) => { e.preventDefault(); add([a!, ...more]); }}>{group ? <><span className="avatar many"><Users /></span><b>{group}</b><span>{[a!, ...more].map(nameOf).join(', ')}</span></> : <><Avatar {...a!} /><b>{a!.name || a!.address}</b>{a!.name && <span>{a!.address}</span>}</>}</button>)}</div>}
    </div>
  );
}
