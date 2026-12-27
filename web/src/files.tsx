import { Mail, Paperclip, Search } from 'lucide-react';
import { useEffect, useState } from 'react';
import { locale, t } from '../../shared/i18n.ts';
import type { FileEntry } from '../../shared/types.ts';
import { nameOf, size, useGet, when } from './api.ts';
import { useApp } from './app.tsx';
import { Bones, Button, Dialog, Empty, Failed, IconButton, Kind, useUi } from './ui.tsx';

const PAGE = 100;
/** Attachments of the whole mailbox. */
export function Files() {
  const { go, want } = useApp();
  const [text, setText] = useState('');
  const [q, setQ] = useState('');
  const [type, setType] = useState('');
  const [limit, setLimit] = useState(PAGE);
  useEffect(() => { const timer = setTimeout(() => { setQ(text.trim()); setLimit(PAGE); }, 220); return () => clearTimeout(timer); }, [text]);
  const { data, error, refetch } = useGet<FileEntry[]>('list', `/files?${new URLSearchParams({ q, type, limit: String(limit) })}`);
  return (
    <>
      <div className="search"><label><Search size={16} /><input type="search" value={text} placeholder={t('File name, sender or subject')} aria-label={t('Search files')} onChange={(e) => setText(e.target.value)} /></label>
        <select aria-label={t('Type')} value={type} onChange={(e) => { setType(e.target.value); setLimit(PAGE); }}><option value="">{t('All types')}</option><option value="pdf">PDF</option><option value="word">{t('Documents')}</option><option value="table">{t('Tables')}</option><option value="slides">{t('Presentations')}</option><option value="image">{t('Images')}</option></select></div>
      {error && !data ? <Failed error={error} refetch={refetch} /> : !data ? <Bones lines={5} /> : !data.length ? <Empty icon={<Paperclip size={28} strokeWidth={1.5} />} title={t('No files found')} /> : (
        <ul className="docs group">{data.map((f) => <li key={f.id}><Kind name={f.filename} /><span><a href={`/api/attachments/${f.id}`} download={f.filename} dir="auto"><b>{f.filename || t('Attachment')}</b></a><small dir="auto">{nameOf(f.from)} · {f.subject || t('(No subject)')}</small><small>{size(f.size)}, {when(f.date)}</small></span><IconButton label={t('Show message')} onClick={() => { want(f.messageId); go('mail'); }}><Mail size={16} /></IconButton></li>)}</ul>)}
      {(data?.length ?? 0) >= limit && limit < 500 && <Button onClick={() => setLimit(limit + PAGE)}>{t('Load more')}</Button>}
    </>
  );
}

/** Takes files that came with messages along to a new one. */
export function PickFiles({ onPick, onClose }: { onPick: (files: File[]) => void; onClose: () => void }) {
  const ui = useUi();
  const [text, setText] = useState(''), [q, setQ] = useState(''), [chosen, setChosen] = useState<Map<number, FileEntry>>(new Map()), [busy, setBusy] = useState(false);
  useEffect(() => { const timer = setTimeout(() => setQ(text.trim()), 220); return () => clearTimeout(timer); }, [text]);
  const { data, error, refetch } = useGet<FileEntry[]>('list', `/files?${new URLSearchParams({ q, limit: '50' })}`);
  const toggle = (f: FileEntry) => setChosen((x) => { const n = new Map(x); if (!n.delete(f.id)) n.set(f.id, f); return n; });
  const take = async () => {
    setBusy(true);
    const list = await ui.attempt(Promise.all([...chosen.values()].map(async (f) => { const r = await fetch(`/api/attachments/${f.id}`); if (!r.ok) throw new Error(t('The file could not be read.')); return new File([await r.blob()], f.filename, { type: f.contentType }); })));
    setBusy(false);
    if (list) { onClose(); onPick(list); }
  };
  return <Dialog title={t('Files from messages')} wide onClose={onClose} footer={<Button kind="main" disabled={!chosen.size || busy} onClick={() => void take()}>{t('Attach')}{chosen.size > 1 && <b className="count">{chosen.size.toLocaleString(locale())}</b>}</Button>}>
    <div className="search"><label><Search size={16} /><input type="search" value={text} placeholder={t('File name, sender or subject')} aria-label={t('Search files')} onChange={(e) => setText(e.target.value)} /></label></div>
    <div className="pick-files">{error && !data ? <Failed error={error} refetch={refetch} /> : !data ? <Bones lines={5} /> : !data.length ? <Empty icon={<Paperclip size={28} strokeWidth={1.5} />} title={t('No files found')} />
      : <ul>{data.map((f) => <li key={f.id}><label><Kind name={f.filename} /><span><b dir="auto">{f.filename || t('Attachment')}</b><small dir="auto">{nameOf(f.from)} · {f.subject || t('(No subject)')}</small></span><small>{size(f.size)}</small><input type="checkbox" className="round" checked={chosen.has(f.id)} onChange={() => toggle(f)} /></label></li>)}</ul>}</div>
  </Dialog>;
}
