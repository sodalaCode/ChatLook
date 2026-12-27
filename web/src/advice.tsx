import type { Editor } from '@tiptap/react';
import { MessageSquareQuote } from 'lucide-react';
import { useState } from 'react';
import { t } from '../../shared/i18n.ts';
import type { Advice, ComposePayload } from '../../shared/types.ts';
import { api } from './api.ts';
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
export function AdviceMenu({ editor, read, onSubject }: { editor: Editor | null; read: () => ComposePayload; onSubject: (subject: string) => void }) {
  const ui = useUi();
  const [busy, setBusy] = useState(false);
  const [advice, setAdvice] = useState<Advice | null>(null);
  const [subjects, setSubjects] = useState<string[] | null>(null);
  const ask = async <T,>(path: string, then: (r: T) => void) => { setBusy(true); ui.toast(t('Reading the message once more …'), { ms: 2500 }); const r = await ui.attempt(api<T>('POST', path, read())); setBusy(false); if (r) then(r); };
  const take = (h: Advice['hints'][number]) => {
    if (editor && replace(editor, h.quote, h.better)) setAdvice((a) => a && { ...a, hints: a.hints.filter((x) => x !== h) });
    else ui.toast(t('This passage has changed in the meantime.'), { error: true });
  };
  return <>
    <Menu label={t('Advice from the AI')} icon={<MessageSquareQuote size={17} className={busy ? 'thinking' : ''} />}>{(close) => <>
      <button type="button" disabled={busy} onClick={() => { close(); void ask<Advice>('/advice', setAdvice); }}>{t('How does this come across?')}</button>
      <button type="button" disabled={busy} onClick={() => { close(); void ask<{ subjects: string[] }>('/subjects', (r) => setSubjects(r.subjects)); }}>{t('Suggest a subject')}</button></>}</Menu>
    {advice && <Dialog title={t('How does this come across?')} wide onClose={() => setAdvice(null)}><p dir="auto">{advice.verdict}</p>
      {advice.hints.length > 0 && <ul className="advised">{advice.hints.map((h) => <li key={h.quote}><del dir="auto">{h.quote}</del>{h.better && <ins dir="auto">{h.better}</ins>}<small dir="auto">{h.why}</small><Button onClick={() => take(h)}>{h.better ? t('Replace') : t('Remove')}</Button></li>)}</ul>}</Dialog>}
    {subjects && <Dialog title={t('Suggest a subject')} onClose={() => setSubjects(null)}><div className="choices">{subjects.map((s) => <Button key={s} onClick={() => { onSubject(s); setSubjects(null); }}><bdi>{s}</bdi></Button>)}</div></Dialog>}
  </>;
}
