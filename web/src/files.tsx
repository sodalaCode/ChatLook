import { Mail, Paperclip, Search } from 'lucide-react';
import { useEffect, useState } from 'react';
import { t } from '../../shared/i18n.ts';
import type { FileEntry } from '../../shared/types.ts';
import { nameOf, size, useGet, when } from './api.ts';
import { useApp } from './app.tsx';
import { Bones, Button, Empty, Failed, IconButton, Kind } from './ui.tsx';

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
