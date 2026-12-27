import { EditorContent, useEditor, useEditorState, type Editor } from '@tiptap/react';
import StarterKit from '@tiptap/starter-kit';
import { Bold, CalendarClock, Italic, Link2, List, ListOrdered, Maximize2, Minimize2, Paperclip, Quote, Sparkles, Strikethrough, Underline, X } from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';
import type { Address, ComposePayload, MessageFull } from '../../shared/types.ts';
import { api, isoLocal, nameOf, parseAddresses, readBase64, refresh, size, textToHtml, useGet, validAddress, when } from './api.ts';
import { useApp } from './app.tsx';
import { Button, Check, Dialog, Field, IconButton, Menu, useUi } from './ui.tsx';

export interface ComposeState { key: number; payload: ComposePayload; draftId: number | null }
const MAX_BYTES = 25 * 1024 * 1024;

export function Compose({ state, onClose }: { state: ComposeState; onClose: () => void }) {
  const { boot, send } = useApp();
  const ui = useUi();
  const [p, setP] = useState(state.payload);
  const [copies, setCopies] = useState(state.payload.cc.length + state.payload.bcc.length > 0);
  const [large, setLarge] = useState(false);
  const [busy, setBusy] = useState(false);
  const [ai, setAi] = useState<{ open: boolean; prompt: string; busy: boolean; note: string }>({ open: false, prompt: '', busy: false, note: '' });
  const [over, setOver] = useState(false);
  const draftId = useRef(state.draftId), touched = useRef(false), closed = useRef(false), saving = useRef<Promise<unknown>>(Promise.resolve());
  const files = useRef<HTMLInputElement>(null);
  const change = useCallback((patch: Partial<ComposePayload>) => { touched.current = true; setP((x) => ({ ...x, ...patch })); }, []);
  const source = useGet<MessageFull>('source', p.relatedMessageId ? `/messages/${p.relatedMessageId}` : null).data;

  const editor = useEditor({
    extensions: [StarterKit.configure({ link: { openOnClick: false, defaultProtocol: 'https' } })], content: state.payload.html, autofocus: state.payload.to.length ? 'start' : false,
    editorProps: { attributes: { 'aria-label': 'Nachricht', class: 'prose' } },
    onUpdate: ({ editor: e }) => change({ html: e.getHTML() }),
  });

  // Every change is kept; a crash or a closed window loses nothing.
  const save = useCallback((payload: ComposePayload) => {
    saving.current = saving.current.then(async () => { if (closed.current) return; const r = await api<{ id: number }>('POST', '/drafts', { id: draftId.current, payload }); draftId.current = r.id; touched.current = false; }).catch(() => {});
    return saving.current;
  }, []);
  useEffect(() => { if (!touched.current) return; const t = setTimeout(() => void save(p), 1200); return () => clearTimeout(t); }, [p, save]);

  const attach = async (list: Iterable<File>) => {
    const added = await ui.attempt(Promise.all([...list].map(async (f) => ({ filename: f.name, contentType: f.type || 'application/octet-stream', contentBase64: await readBase64(f) }))));
    if (!added) return;
    const all = [...p.attachments, ...added];
    if (all.reduce((n, a) => n + a.contentBase64.length * 0.75, 0) > MAX_BYTES) return ui.toast('Die Anlagen sind zusammen größer als 25 MB. Die meisten Server nehmen das nicht an.', { error: true });
    change({ attachments: all });
  };

  const submit = async (sendAt: number | null = null) => {
    const everyone = [...p.to, ...p.cc, ...p.bcc], bad = everyone.find((a) => !validAddress(a.address));
    if (bad) return ui.toast(`„${bad.address}“ ist keine gültige Adresse.`, { error: true });
    if (!everyone.length) return ui.toast('Bitte mindestens einen Empfänger angeben.', { error: true });
    const text = editor?.getText() ?? '';
    if (!p.subject.trim() && !confirm('Ohne Betreff senden?')) return;
    if (/\b(anbei|angehängt|im Anhang|als Anlage)\b/i.test(text) && !p.attachments.length && !p.forwardAttachmentIds.length && !confirm('Im Text ist von einer Anlage die Rede, es ist aber keine angehängt. Trotzdem senden?')) return;
    const gap = /\[[^\]\n]{2,120}\]/.exec(text);
    if (gap && !confirm(`Im Text steht noch ein Platzhalter: ${gap[0]}. Trotzdem senden?`)) return;
    setBusy(true);
    await saving.current;
    closed.current = true; // no late save may bring the draft back
    if (await send({ ...p, html: editor?.getHTML() ?? p.html }, { sendAt, draftId: draftId.current })) onClose();
    else { closed.current = false; setBusy(false); }
  };
  const close = async () => { if (touched.current) await save({ ...p, html: editor?.getHTML() ?? p.html }); refresh('drafts', 'boot'); onClose(); if (draftId.current) ui.toast('Unter „Begonnene Mails“ gespeichert'); };
  const discard = async () => {
    if (touched.current || draftId.current) { if (!confirm('Diese Mail verwerfen?')) return; }
    await saving.current; closed.current = true;
    if (draftId.current) await ui.attempt(api('DELETE', `/drafts/${draftId.current}`));
    onClose();
  };
  const askAi = async () => {
    if (!editor || !ai.prompt.trim()) return;
    setAi({ ...ai, busy: true, note: '' });
    const signature = boot.accounts.find((a) => a.id === p.accountId)?.signature ?? '';
    const r = await ui.attempt(api<{ reply: string; openQuestions: string[] }>('POST', '/ai/compose', { accountId: p.accountId, prompt: ai.prompt.trim(), current: editor.getText({ blockSeparator: '\n' }).trim(), relatedMessageId: p.relatedMessageId }));
    if (r) { editor.commands.setContent(textToHtml(r.reply) + signature, { emitUpdate: true }); setAi({ open: true, prompt: '', busy: false, note: r.openQuestions.length ? `Offen: ${r.openQuestions.join(' ')}` : 'Eingefügt. Strg+Z stellt den vorigen Text wieder her.' }); }
    else setAi((x) => ({ ...x, busy: false }));
  };
  const forwarded = source?.attachments.filter((a) => p.forwardAttachmentIds.includes(a.id)) ?? [];
  const title = { new: 'Neue E-Mail', reply: 'Antwort', replyAll: 'Antwort an alle', forward: 'Weiterleitung' }[p.mode];
  return (
    <section className={`compose${large ? ' large' : ''}${over ? ' over' : ''}`} role="dialog" aria-label={title}
      onKeyDown={(e) => { if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') { e.preventDefault(); void submit(); } if (e.key === 'Escape' && !e.defaultPrevented) void close(); }}
      onDragOver={(e) => { if (e.dataTransfer.types.includes('Files')) { e.preventDefault(); setOver(true); } }} onDragLeave={(e) => { if (e.currentTarget === e.target) setOver(false); }}
      onDrop={(e) => { setOver(false); if (e.dataTransfer.files.length) { e.preventDefault(); void attach(e.dataTransfer.files); } }}>
      <header><h2>{title}</h2><IconButton label={large ? 'Verkleinern' : 'Vergrößern'} onClick={() => setLarge(!large)}>{large ? <Minimize2 size={16} /> : <Maximize2 size={16} />}</IconButton><IconButton label="Schließen und speichern" onClick={() => void close()}><X size={18} /></IconButton></header>
      <div className="compose-fields">
        {boot.accounts.length > 1 && <label className="line"><span>Von</span><select value={p.accountId} disabled={p.forwardAttachmentIds.length > 0} onChange={(e) => {
          const next = Number(e.target.value), before = boot.accounts.find((a) => a.id === p.accountId)?.signature, after = boot.accounts.find((a) => a.id === next)?.signature ?? '';
          const html = editor?.getHTML() ?? p.html;
          if (before && editor && html.endsWith(before)) editor.commands.setContent(html.slice(0, -before.length) + after);
          change({ accountId: next });
        }}>{boot.accounts.map((a) => <option key={a.id} value={a.id}>{a.name ? `${a.name} <${a.email}>` : a.email}</option>)}</select></label>}
        <div className="line"><span id="to">An</span><People label="An" value={p.to} onChange={(to) => change({ to })} autoFocus={!p.to.length} />{!copies && <button type="button" className="text-btn" onClick={() => setCopies(true)}>Cc/Bcc</button>}</div>
        {copies && <><div className="line"><span>Cc</span><People label="Cc" value={p.cc} onChange={(cc) => change({ cc })} /></div><div className="line"><span>Bcc</span><People label="Bcc" value={p.bcc} onChange={(bcc) => change({ bcc })} /></div></>}
        <label className="line"><span>Betreff</span><input value={p.subject} onChange={(e) => change({ subject: e.target.value })} /></label>
      </div>
      {editor && <Toolbar editor={editor} />}
      <div className="compose-scroll">
        <EditorContent editor={editor} />
        {source && p.mode !== 'new' && <details className="quote"><summary><input type="checkbox" checked={p.includeQuote} aria-label="Ursprüngliche Nachricht mitsenden" onClick={(e) => e.stopPropagation()} onChange={(e) => change({ includeQuote: e.target.checked })} />Ursprüngliche Nachricht von {nameOf(source.from)}, {when(source.date)}</summary><div>{source.text.slice(0, 6000)}</div></details>}
      </div>
      {(p.attachments.length > 0 || forwarded.length > 0) && <ul className="files">
        {forwarded.map((a) => <li key={`f${a.id}`}><Paperclip size={14} />{a.filename}<span className="soft">{size(a.size)}</span><IconButton label={`${a.filename} entfernen`} onClick={() => change({ forwardAttachmentIds: p.forwardAttachmentIds.filter((x) => x !== a.id) })}><X size={13} /></IconButton></li>)}
        {p.attachments.map((a, i) => <li key={i}><Paperclip size={14} />{a.filename}<span className="soft">{size(a.contentBase64.length * 0.75)}</span><IconButton label={`${a.filename} entfernen`} onClick={() => change({ attachments: p.attachments.filter((_, j) => j !== i) })}><X size={13} /></IconButton></li>)}
      </ul>}
      {ai.open && <form className="wishes" onSubmit={(e) => { e.preventDefault(); void askAi(); }}>
        <input autoFocus value={ai.prompt} disabled={ai.busy} onChange={(e) => setAi({ ...ai, prompt: e.target.value })} placeholder="z. B. Bitte um Terminverschiebung auf nächste Woche, freundlich" aria-label="Auftrag an die KI" />
        <Button type="submit" disabled={ai.busy || !ai.prompt.trim()}>{ai.busy ? 'Schreibt …' : 'Schreiben'}</Button>{ai.note && <small>{ai.note}</small>}</form>}
      <footer>
        <Button kind="main" disabled={busy} onClick={() => void submit()}>Senden</Button>
        <Menu label="Später senden" icon={<CalendarClock size={17} />}>{(done) => <Later onPick={(t) => { done(); void submit(t); }} />}</Menu>
        <IconButton label="Datei anhängen" onClick={() => files.current?.click()}><Paperclip size={17} /></IconButton>
        <input ref={files} type="file" multiple hidden onChange={(e) => { void attach(e.target.files ?? []); e.target.value = ''; }} />
        {boot.settings.aiEnabled && <IconButton label="Mit KI schreiben" on={ai.open} onClick={() => setAi({ ...ai, open: !ai.open, note: '' })}><Sparkles size={17} /></IconButton>}
        <Menu label="Optionen" icon={<span className="dots">…</span>}>{() => <div className="menu-form">
          <Check label="Hohe Wichtigkeit" checked={p.importance === 'high'} onChange={(v) => change({ importance: v ? 'high' : 'normal' })} />
          <Check label="Lesebestätigung anfordern" checked={p.requestReadReceipt} onChange={(v) => change({ requestReadReceipt: v })} />
        </div>}</Menu>
        <Button kind="quiet" className="push" onClick={() => void discard()}>Verwerfen</Button>
      </footer>
    </section>
  );
}

function Later({ onPick }: { onPick: (t: number) => void }) {
  const tomorrow = new Date(); tomorrow.setDate(tomorrow.getDate() + 1); tomorrow.setHours(8, 0, 0, 0);
  const [value, setValue] = useState(isoLocal(tomorrow));
  const t = new Date(value).getTime();
  return <div className="menu-form"><label className="field"><span>Senden am</span><input type="datetime-local" value={value} min={isoLocal(new Date())} onChange={(e) => setValue(e.target.value)} /><small>ChatLook muss zu diesem Zeitpunkt laufen.</small></label><Button kind="main" disabled={!(t > Date.now())} onClick={() => onPick(t)}>Versand planen</Button></div>;
}

function Toolbar({ editor }: { editor: Editor }) {
  const s = useEditorState({ editor, selector: ({ editor: e }) => ({ bold: e.isActive('bold'), italic: e.isActive('italic'), underline: e.isActive('underline'), strike: e.isActive('strike'), ul: e.isActive('bulletList'), ol: e.isActive('orderedList'), quote: e.isActive('blockquote'), link: e.isActive('link') }) });
  const c = () => editor.chain().focus();
  const [asking, setAsking] = useState(false);
  const link = () => { if (s.link) c().extendMarkRange('link').unsetLink().run(); else setAsking(true); };
  const setLink = (href: string) => {
    setAsking(false);
    if (editor.state.selection.empty) c().insertContent({ type: 'text', text: href.replace(/^mailto:/, ''), marks: [{ type: 'link', attrs: { href } }] }).run();
    else c().setLink({ href }).run();
  };
  const i = { size: 16 };
  return (
    <div className="toolbar" role="toolbar" aria-label="Formatierung">
      <IconButton label="Fett" on={s.bold} onClick={() => c().toggleBold().run()}><Bold {...i} /></IconButton><IconButton label="Kursiv" on={s.italic} onClick={() => c().toggleItalic().run()}><Italic {...i} /></IconButton>
      <IconButton label="Unterstrichen" on={s.underline} onClick={() => c().toggleUnderline().run()}><Underline {...i} /></IconButton><IconButton label="Durchgestrichen" on={s.strike} onClick={() => c().toggleStrike().run()}><Strikethrough {...i} /></IconButton>
      <IconButton label="Aufzählung" on={s.ul} onClick={() => c().toggleBulletList().run()}><List {...i} /></IconButton><IconButton label="Nummerierung" on={s.ol} onClick={() => c().toggleOrderedList().run()}><ListOrdered {...i} /></IconButton>
      <IconButton label="Zitat" on={s.quote} onClick={() => c().toggleBlockquote().run()}><Quote {...i} /></IconButton><IconButton label="Link" on={s.link} onClick={link}><Link2 {...i} /></IconButton>
      {asking && <LinkDialog onClose={() => setAsking(false)} onPick={setLink} />}
    </div>
  );
}

/** Own dialog, because window.prompt does not exist in the desktop app. */
function LinkDialog({ onClose, onPick }: { onClose: () => void; onPick: (href: string) => void }) {
  const [value, setValue] = useState('');
  const text = value.trim();
  const href = !text || /\s/.test(text) ? '' : /^(https?:\/\/|mailto:)./i.test(text) ? text : validAddress(text) ? `mailto:${text}` : /^[^:/]+\.[^:/]+(:\d+)?(\/|$)/.test(text) ? `https://${text}` : '';
  return (
    <Dialog title="Link einfügen" onClose={onClose} footer={<><Button onClick={onClose}>Abbrechen</Button><Button kind="main" disabled={!href} onClick={() => onPick(href)}>Einfügen</Button></>}>
      <Field label="Adresse"><input autoFocus value={value} placeholder="https://" onChange={(e) => setValue(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter' && href) { e.preventDefault(); onPick(href); } }} /></Field>
    </Dialog>
  );
}

/** Address field with suggestions from contacts and mail history. */
export function People({ label, value, onChange, autoFocus }: { label: string; value: Address[]; onChange: (v: Address[]) => void; autoFocus?: boolean }) {
  const [text, setText] = useState('');
  const [active, setActive] = useState(0);
  const found = useGet<Address[]>('suggest', text.trim().length > 1 ? `/suggest?q=${encodeURIComponent(text.trim())}` : null).data ?? [];
  const list = text.trim().length > 1 ? found.filter((f) => !value.some((v) => v.address.toLowerCase() === f.address.toLowerCase())) : [];
  const add = (a: Address[]) => { if (a.length) onChange([...value, ...a]); setText(''); setActive(0); };
  return (
    <div className="people">
      {value.map((a, i) => <span key={`${a.address}${i}`} className={`person${validAddress(a.address) ? '' : ' bad'}`} title={a.address}>{nameOf(a)}<button type="button" aria-label={`${nameOf(a)} entfernen`} onClick={() => onChange(value.filter((_, j) => j !== i))}><X size={12} /></button></span>)}
      <input aria-label={label} value={text} autoFocus={autoFocus} autoComplete="off" onChange={(e) => { setText(e.target.value); setActive(0); }}
        onBlur={() => { if (text.trim()) add(parseAddresses(text)); }}
        onPaste={(e) => { const t = e.clipboardData.getData('text'); if (/[,;\n]/.test(t)) { e.preventDefault(); add(parseAddresses(t.replace(/\n/g, ','))); } }}
        onKeyDown={(e) => {
          if (e.key === 'ArrowDown' && list.length) { e.preventDefault(); setActive((active + 1) % list.length); }
          else if (e.key === 'ArrowUp' && list.length) { e.preventDefault(); setActive((active + list.length - 1) % list.length); }
          else if ((e.key === 'Enter' && !e.ctrlKey && !e.metaKey) || e.key === ',' || e.key === ';' || (e.key === 'Tab' && text.trim())) { if (!text.trim()) return; e.preventDefault(); add(list[active] && !validAddress(text.trim()) ? [list[active]] : parseAddresses(text)); }
          else if (e.key === 'Backspace' && !text && value.length) onChange(value.slice(0, -1));
          else if (e.key === 'Escape' && list.length) { e.preventDefault(); e.stopPropagation(); setText(''); }
        }} />
      {list.length > 0 && <div className="suggestions">{list.map((a, i) => <button key={a.address} type="button" className={i === active ? 'on' : ''} onPointerDown={(e) => { e.preventDefault(); add([a]); }}><b>{a.name || a.address}</b>{a.name && <span>{a.address}</span>}</button>)}</div>}
    </div>
  );
}
