import { BookOpen, FileText, Search, Trash2, Upload } from 'lucide-react';
import { useRef, useState } from 'react';
import { t } from '../../shared/i18n.ts';
import type { AiSource, KnowledgeDoc } from '../../shared/types.ts';
import { api, readBase64, refresh, size, useGet } from './api.ts';
import { useApp } from './app.tsx';
import { Button, Empty, IconButton, useUi } from './ui.tsx';

const TYPES = '.txt,.md,.markdown,.csv,.tsv,.json,.html,.htm,.pdf,.docx,.pptx,.xlsx,.eml,.xml,.yaml,.yml,.log';

export default function KnowledgePage() {
  const { go } = useApp();
  const ui = useUi();
  const docs = useGet<KnowledgeDoc[]>('knowledge', '/knowledge').data ?? [];
  const [busy, setBusy] = useState<string | null>(null);
  const [over, setOver] = useState(false);
  const [q, setQ] = useState('');
  const hits = useGet<AiSource[]>('knowledge-search', q.trim() ? `/knowledge/search?q=${encodeURIComponent(q.trim())}` : null).data;
  const input = useRef<HTMLInputElement>(null);
  const add = async (files: File[]) => {
    let ok = 0;
    for (const f of files) {
      setBusy(f.name);
      try { await api('POST', '/knowledge', { name: f.name, contentBase64: await readBase64(f) }); ok++; refresh('knowledge', 'knowledge-search'); } catch (e) { ui.toast(`${f.name}: ${(e as Error).message}`, { error: true }); }
    }
    setBusy(null);
    if (ok) ui.toast(ok === 1 ? t('One document added') : t('{n} documents added', { n: ok }));
  };
  return (
    <main className="page narrow">
      <h1>{t('Knowledge')}</h1>
      <p className="lead">{t('The AI draws on these documents when it prepares replies: price lists, manuals, standard answers. They stay on this computer. Only the passages that fit a message go to the AI provider.')}</p>
      <div className={`dropzone${over ? ' over' : ''}`} onDragOver={(e) => { e.preventDefault(); setOver(true); }} onDragLeave={() => setOver(false)} onDrop={(e) => { e.preventDefault(); setOver(false); void add([...e.dataTransfer.files]); }}>
        <Upload size={22} strokeWidth={1.6} /><span>{busy ? t('Reading {name} …', { name: busy }) : t('Drag files here')}</span><Button disabled={!!busy} onClick={() => input.current?.click()}>{t('Choose files')}</Button>
        <small>{t('PDF, Word, PowerPoint, Excel, Markdown, text, HTML, CSV and email files up to 50 MB')}</small>
        <input ref={input} type="file" multiple hidden accept={TYPES} onChange={(e) => { const f = [...(e.target.files ?? [])]; e.target.value = ''; void add(f); }} />
      </div>
      {docs.length > 0 ? <ul className="docs">{docs.map((d) => <li key={d.id}><FileText size={17} strokeWidth={1.6} /><span>{d.name}</span><small>{size(d.bytes)}, {d.chunks === 1 ? t('1 section') : t('{n} sections', { n: d.chunks })}</small><IconButton label={t('Remove {name}', { name: d.name })} onClick={() => void ui.attempt(api('DELETE', `/knowledge/${d.id}`), t('Document removed')).then(() => refresh('knowledge', 'knowledge-search'))}><Trash2 size={15} /></IconButton></li>)}</ul>
        : <Empty icon={<BookOpen size={28} strokeWidth={1.5} />} title={t('No documents yet')} />}
      {docs.length > 0 && <section><h2>{t('Try it out')}</h2><div className="search"><label><Search size={16} /><input type="search" value={q} placeholder={t('Which passages would the AI find?')} aria-label={t('Search the knowledge base')} onChange={(e) => setQ(e.target.value)} /></label></div>
        {q.trim() && hits && (hits.length ? <ul className="hits">{hits.map((h, i) => <li key={i}><b>{h.title}</b><p>{h.snippet}</p></li>)}</ul> : <p className="soft">{t('The documents say nothing about this.')}</p>)}</section>}
      <section><h2>{t('More sources')}</h2><p>{t('Online sources such as Notion, Google Drive or a company wiki can be connected as MCP servers, with Claude also through the connectors of your account.')}</p><Button onClick={() => go('settings', 'ai')}>{t('Connect sources')}</Button></section>
    </main>
  );
}
