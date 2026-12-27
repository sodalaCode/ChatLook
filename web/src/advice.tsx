import type { Editor } from '@tiptap/react';
import { MessageSquareQuote } from 'lucide-react';
import { useState } from 'react';
import { LANGUAGES, msg, t } from '../../shared/i18n.ts';
import type { Advice, ComposePayload } from '../../shared/types.ts';
import { api, textToHtml } from './api.ts';
import { Button, Dialog, Menu, useUi } from './ui.tsx';

/** Replaces a passage of the text; false if it is no longer there. */
function replace(editor: Editor, quote: string, better: string): boolean {
  let at: number | null = null, length = quote.length;
  editor.state.doc.descendants((node, pos) => {
    if (at !== null || !node.isTextblock) return at === null;
    // A line break counts as one character, as in the document itself.
    const text = node.textBetween(0, node.content.size, undefined, ' ').replace(/\s/g, ' '), found = text.indexOf(quote);
    if (found >= 0) { at = pos + 1 + found; length = quote.length; }
    return false;
  });
  if (at === null) return false;
  return editor.chain().focus().insertContentAt({ from: at, to: at + length }, better ? { type: 'text', text: better } : '').run();
}

/** How a message comes across, and a good subject for it: the AI proposes, the author decides line by line. */
const WAYS = [['correct', msg('Correct mistakes')], ['shorter', msg('Shorter')], ['clearer', msg('Clearer')], ['friendlier', msg('Friendlier')], ['formal', msg('More formal')]] as const;

export function AdviceMenu({ editor, read, onSubject }: { editor: Editor | null; read: () => ComposePayload; onSubject: (subject: string) => void }) {
  const ui = useUi();
  const [busy, setBusy] = useState(false);
  const [advice, setAdvice] = useState<Advice | null>(null);
  const [fresh, setFresh] = useState<{ from: number; to: number; old: string; text: string } | null>(null);
  const [subjects, setSubjects] = useState<string[] | null>(null);
  const ask = async <T,>(path: string, then: (r: T) => void) => { setBusy(true); ui.toast(t('Reading the message once more …'), { ms: 2500 }); const r = await ui.attempt(api<T>('POST', path, read())); setBusy(false); if (r) then(r); };
  /** Rewrites what is selected; the old text stays until the author accepts the new one. */
  const rewrite = async (how: string | null, target = '') => {
    if (!editor) return;
    const { from, to } = editor.state.selection, old = editor.state.doc.textBetween(from, to, '\n\n', '\n');
    let more = false; editor.state.doc.nodesBetween(from, to, (n) => { if (/image|table/.test(n.type.name)) more = true; });
    if (more) return ui.toast(t('Please select only text, without pictures and tables.'), { error: true });
    if (old.length > 12_000) return ui.toast(t('This passage is too long. Please select a shorter one.'), { error: true });
    setBusy(true); ui.toast(t('The AI is rewriting the text …'), { ms: 2500 });
    const r = await ui.attempt(api<{ text: string }>('POST', '/rewrite', { payload: read(), text: old.trim(), how, language: target }));
    setBusy(false);
    if (r) setFresh({ from, to, old, text: r.text });
  };
  /** Goes on where the cursor stands. The words are there at once, and one step back takes them away. */
  const further = async () => {
    if (!editor) return;
    const at = editor.state.selection.to, doc = editor.state.doc, before = doc.textBetween(0, at, '\n', '\n');
    setBusy(true);
    const r = await ui.attempt(api<{ text: string }>('POST', '/continue', { payload: read(), before }));
    setBusy(false);
    if (!r?.text) return;
    if (!editor.state.doc.eq(doc)) return ui.toast(t('This passage has changed in the meantime.'), { error: true });
    editor.chain().focus().insertContentAt(at, { type: 'text', text: `${before && !/\s$/.test(before) && !/^[.,;:!?)]/.test(r.text) ? ' ' : ''}${r.text.replace(/\s*\n\s*/g, ' ')}` }).run();
    ui.toast(t('Inserted. Ctrl+Z brings back the previous text.'));
  };
  const accept = () => {
    const f = fresh!, still = f.to <= editor!.state.doc.content.size && editor!.state.doc.textBetween(f.from, f.to, '\n\n', '\n') === f.old;
    setFresh(null);
    if (!still) return ui.toast(t('This passage has changed in the meantime.'), { error: true });
    // One paragraph stays within its line; several bring their own.
    editor!.chain().focus().insertContentAt({ from: f.from, to: f.to }, /\n/.test(f.text) ? textToHtml(f.text) : { type: 'text', text: /^ */.exec(f.old)![0] + f.text + / *$/.exec(f.old)![0] }).run();
  };
  const some = () => !!editor && !editor.state.selection.empty;
  const take = (h: Advice['hints'][number]) => {
    if (editor && replace(editor, h.quote, h.better)) setAdvice((a) => a && { ...a, hints: a.hints.filter((x) => x !== h) });
    else ui.toast(t('This passage has changed in the meantime.'), { error: true });
  };
  return <>
    <Menu label={t('Advice from the AI')} icon={<MessageSquareQuote size={17} className={busy ? 'thinking' : ''} />}>{(close) => <>
      <button type="button" disabled={busy} onClick={() => { close(); void ask<Advice>('/advice', setAdvice); }}>{t('How does this come across?')}</button>
      <button type="button" disabled={busy} onClick={() => { close(); void ask<{ subjects: string[] }>('/subjects', (r) => setSubjects(r.subjects)); }}>{t('Suggest a subject')}</button>
      <button type="button" disabled={busy || !editor || editor.isEmpty} onClick={() => { close(); void further(); }}>{t('Continue writing here')}</button><hr />
      <span className="menu-title">{some() ? t('Rewrite the selected text') : t('Select text to rewrite it')}</span>
      {WAYS.map(([k, l]) => <button key={k} type="button" disabled={busy || !some()} onClick={() => { close(); void rewrite(k); }}>{t(l)}</button>)}
      <label className="menu-form field"><span>{t('Translate into')}</span><select disabled={busy || !some()} value="" onChange={(e) => { close(); void rewrite(null, e.target.value); }}><option value="">{t('Choose language')}</option>{Object.entries(LANGUAGES).map(([k, name]) => <option key={k} value={k}>{name}</option>)}</select></label></>}</Menu>
    {fresh && <Dialog title={t('New wording')} wide onClose={() => setFresh(null)} footer={<><Button onClick={() => setFresh(null)}>{t('Keep the old text')}</Button><Button kind="main" onClick={accept}>{t('Replace')}</Button></>}><div className="hints"><del dir="auto" className="text-body">{fresh.old}</del><ins dir="auto" className="text-body">{fresh.text}</ins></div></Dialog>}
    {advice && <Dialog title={t('How does this come across?')} wide onClose={() => setAdvice(null)}><p dir="auto">{advice.verdict}</p>
      {advice.hints.length > 0 && <ul className="advised">{advice.hints.map((h) => <li key={h.quote}><del dir="auto">{h.quote}</del>{h.better && <ins dir="auto">{h.better}</ins>}<small dir="auto">{h.why}</small><Button onClick={() => take(h)}>{h.better ? t('Replace') : t('Remove')}</Button></li>)}</ul>}</Dialog>}
    {subjects && <Dialog title={t('Suggest a subject')} onClose={() => setSubjects(null)}><div className="choices">{subjects.map((s) => <Button key={s} onClick={() => { onSubject(s); setSubjects(null); }}><bdi>{s}</bdi></Button>)}</div></Dialog>}
  </>;
}
