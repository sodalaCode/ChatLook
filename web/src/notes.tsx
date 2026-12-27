import { Sparkles, X } from 'lucide-react';
import { useEffect, useState, useSyncExternalStore, type ReactNode } from 'react';
import { language, t } from '../../shared/i18n.ts';
import type { AiNote, AttachmentInfo, MailRef, MessageFull } from '../../shared/types.ts';
import { Answer } from './answer.tsx';
import { api, refresh, useGet } from './api.ts';
import { useApp } from './app.tsx';
import { isForeign } from './lang.ts';
import { Button, IconButton, useUi, type UiState } from './ui.tsx';

// What the AI is writing at the moment. The menu and the message both start it, so it is kept outside of them.
let running: readonly string[] = [];
const watchers = new Set<() => void>();
const setRunning = (list: string[]) => { running = list; watchers.forEach((f) => f()); };
const useRunning = () => useSyncExternalStore((f) => { watchers.add(f); return () => watchers.delete(f); }, () => running);

/** Lets the AI write something down; the server keeps it, and whoever shows it loads it again. */
export async function note(ui: UiState, path: string): Promise<void> {
  if (running.includes(path)) return;
  setRunning([...running, path]);
  await ui.attempt(api<AiNote>('POST', path));
  setRunning(running.filter((x) => x !== path));
  refresh('notes');
}

// Which message a question is being asked about; the menu opens the field, the message shows it.
let asking: { id: number; check: boolean } | null = null;
export const askAbout = (id: number | null, check = false) => { asking = id === null ? null : { id, check }; watchers.forEach((f) => f()); };
function Question({ m }: { m: MessageFull }) {
  const { want } = useApp();
  const ui = useUi();
  const [q, setQ] = useState(''), [busy, setBusy] = useState(false), [a, setA] = useState<{ text: string; refs: MailRef[] } | null>(null);
  const send = async () => { setBusy(true); const r = await ui.attempt(api<{ text: string; refs: MailRef[] }>('POST', `/messages/${m.id}/question`, { question: q.trim() })); setBusy(false); if (r) setA(r); };
  return <section className="translation"><form className="line-form" onSubmit={(e) => { e.preventDefault(); void send(); }}><Sparkles size={15} aria-hidden /><input autoFocus value={q} maxLength={1000} dir="auto" placeholder={t('e.g. What did we agree on?')} aria-label={t('Question about this conversation')} onChange={(e) => setQ(e.target.value)} onKeyDown={(e) => { if (e.key === 'Escape') { e.stopPropagation(); askAbout(null); } }} /><Button type="submit" disabled={busy || !q.trim()}>{busy ? t('Reading …') : t('Ask')}</Button><IconButton label={t('Close')} onClick={() => askAbout(null)}><X size={16} /></IconButton></form>{a && <Answer text={a.text} refs={a.refs} onOpen={want} />}</section>;
}

/** What the AI thinks of a message that may be a fraud attempt. */
function Check({ m }: { m: MessageFull }) {
  const ui = useUi();
  const [text, setText] = useState('');
  useEffect(() => { void ui.attempt(api<{ text: string }>('POST', `/messages/${m.id}/check`)).then((r) => (r ? setText(r.text) : askAbout(null))); /* eslint-disable-next-line */ }, []);
  return <section className="translation"><header><Sparkles size={15} aria-hidden /><b>{t('Is this message genuine?')}</b><IconButton label={t('Close')} onClick={() => askAbout(null)}><X size={16} /></IconButton></header>{text ? <><Answer text={text} refs={[]} onOpen={() => {}} /><small className="soft">{t('An opinion of the AI, which can be wrong.')}</small></> : <p className="soft">{t('The AI is looking at the message …')}</p>}</section>;
}

/** The demo has no AI; what it shows was written by hand. */
const Example = () => (useApp().boot.demo ? <small className="soft">{t('Example, not written by an AI')}</small> : null);

/** Short view of the conversation and translation, in the place where the one-line summary stands. */
export function Notes({ m, thread, short }: { m: MessageFull; thread: MessageFull[]; short: string | null | undefined }) {
  const { boot, want } = useApp();
  const ui = useUi();
  const busy = useRunning();
  const [original, setOriginal] = useState(false), question = useSyncExternalStore((f) => { watchers.add(f); return () => watchers.delete(f); }, () => asking);
  const list = useGet<AiNote[]>('notes', `/messages/${m.id}/notes`).data ?? [];
  const all = list.find((n) => n.kind === 'conversation'), other = list.find((n) => n.kind === 'translation');
  const on = boot.settings.aiEnabled && m.smime !== 'sealed', [summary, translation] = [`/messages/${m.id}/summary`, `/messages/${m.id}/translate`];
  const foreign = on && !other && isForeign(m.text, language());
  const buttons: ReactNode[] = [
    ...(on && !all && thread.length > 1 ? [<button key="s" type="button" className="text-btn" disabled={busy.includes(summary)} onClick={() => void note(ui, summary)}>{busy.includes(summary) ? t('Reading the conversation …') : t('Summarize conversation')}</button>] : []),
    ...(on && all?.outdated ? [<button key="u" type="button" className="text-btn" disabled={busy.includes(summary)} onClick={() => void note(ui, summary)}>{busy.includes(summary) ? t('Reading the conversation …') : t('New messages have arrived. Summarize again')}</button>] : []),
    ...(foreign || busy.includes(translation) ? [<button key="t" type="button" className="text-btn" disabled={busy.includes(translation)} onClick={() => void note(ui, translation)}>{busy.includes(translation) ? t('Translating …') : t('Translate')}</button>] : []),
  ];
  return <>
    {all ? <div className="summary long"><Sparkles size={15} aria-label={t('Summary by the AI')} /><Answer text={all.text} refs={all.refs} onOpen={want} /><Example /></div>
      : short && <p className="summary"><Sparkles size={15} aria-label={t('Summary by the AI')} /><span dir="auto">{short}</span></p>}
    {buttons.length > 0 && <p className="note-actions">{buttons}</p>}
    {on && question?.id === m.id && (question.check ? <Check m={m} /> : <Question m={m} />)}
    {other && <section className="translation"><header><Sparkles size={15} aria-hidden /><b>{t('Translation by the AI')}</b><Example /><button type="button" className="text-btn" onClick={() => setOriginal(!original)}>{original ? t('Show translation') : t('Hide translation')}</button></header>{!original && <div className="text-body" dir="auto">{other.text}</div>}</section>}
  </>;
}

export const READABLE = /\.(pdf|docx|xlsx|pptx|txt|md|csv|html?|eml|json|xml)$/i;
/** Button next to an attachment. */
export function FileSummary({ file }: { file: AttachmentInfo }) {
  const { boot } = useApp();
  const ui = useUi();
  const path = `/attachments/${file.id}/summary`, busy = useRunning().includes(path);
  if (!boot.settings.aiEnabled || !boot.settings.aiAttachments || !READABLE.test(file.filename)) return null;
  return <button type="button" className="save" disabled={busy} onClick={() => void note(ui, path)}>{busy ? t('Reading …') : t('Summarize')}</button>;
}
export function FileNotes({ files }: { files: AttachmentInfo[] }) {
  return <>{files.filter((f) => READABLE.test(f.filename)).map((f) => <FileNote key={f.id} file={f} />)}</>;
}
function FileNote({ file }: { file: AttachmentInfo }) {
  const data = useGet<{ note: AiNote | null }>('notes', `/attachments/${file.id}/summary`).data?.note;
  return data ? <details className="file-note" open><summary><Sparkles size={14} aria-hidden /><bdi>{file.filename}</bdi></summary><Answer text={data.text} refs={[]} onOpen={() => {}} /></details> : null;
}

/** What the less important half of the inbox is about. */
export function Digest({ onSenders }: { onSenders: () => void }) {
  const { boot, want } = useApp();
  const ui = useUi();
  const [open, setOpen] = useState(false);
  const busy = useRunning().includes('/digest'), data = useGet<{ note: AiNote | null }>('notes', '/digest').data?.note;
  return <div className="digest">
    <p className="note-actions">{data && <button type="button" className="text-btn" aria-expanded={open} onClick={() => setOpen(!open)}>{open ? t('Hide overview') : t('Show overview')}</button>}
      {boot.settings.aiEnabled && <button type="button" className="text-btn" disabled={busy} onClick={() => { setOpen(true); void note(ui, '/digest'); }}>{busy ? t('Reading the messages …') : data ? t('Summarize again') : t('What is in these messages?')}</button>}<button type="button" className="text-btn" onClick={onSenders}>{t('Clean up by sender')}</button></p>
    {data && open && <Answer text={data.text} refs={data.refs} onOpen={want} />}
  </div>;
}
