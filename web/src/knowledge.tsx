import { Library, Search, Trash2, Upload } from 'lucide-react';
import { useRef, useState } from 'react';
import { t } from '../../shared/i18n.ts';
import type { AiSource, KnowledgeDoc } from '../../shared/types.ts';
import { api, readBase64, refresh, size, useGet } from './api.ts';
import { useApp } from './app.tsx';
import { Files } from './files.tsx';
import { Button, Failed, IconButton, Kind, Marked, useUi } from './ui.tsx';

const TYPES = '.txt,.md,.markdown,.csv,.tsv,.json,.html,.htm,.pdf,.docx,.pptx,.xlsx,.eml,.xml,.yaml,.yml,.log';

export default function KnowledgePage() {
  const { detail, go } = useApp(), files = detail === 'files';
  return (
    <main className="page narrow knowledge">
      <div className="page-switch"><h1>{files ? t('Files') : t('Knowledge')}</h1><div className="segments"><button type="button" aria-pressed={!files} onClick={() => go('knowledge')}>{t('Documents for the AI')}</button><button type="button" aria-pressed={files} onClick={() => go('knowledge', 'files')}>{t('Files from messages')}</button></div></div>
      {files ? <Files /> : <Documents />}
    </main>
  );
}

function Documents() {
  const { go } = useApp();
  const ui = useUi();
  const { data, isPending, error, refetch } = useGet<KnowledgeDoc[]>('knowledge', '/knowledge');
  const docs = data ?? [];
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
    <>
      <p className="lead soft">{t('The AI draws on these documents when it prepares replies: price lists, manuals, standard answers. They stay on this computer. Only the passages that fit a message go to the AI provider.')}</p>
      <div className={`dropzone${over ? ' over' : ''}${docs.length || isPending ? '' : ' first'}`} onDragOver={(e) => { e.preventDefault(); setOver(true); }} onDragLeave={() => setOver(false)} onDrop={(e) => { e.preventDefault(); setOver(false); void add([...e.dataTransfer.files]); }}>
        <i><Upload size={20} /></i><span><b>{busy ? t('Reading {name} …', { name: busy }) : t('Drag files here')}</b><small>{t('PDF, Word, PowerPoint, Excel, Markdown, text, HTML, CSV and email files up to 50 MB')}</small></span><Button disabled={!!busy} onClick={() => input.current?.click()}>{t('Choose files')}</Button>
        <input ref={input} type="file" multiple hidden accept={TYPES} onChange={(e) => { const f = [...(e.target.files ?? [])]; e.target.value = ''; void add(f); }} />
      </div>
      {error && !data && <Failed error={error} refetch={refetch} />}
      {docs.length > 0 && <ul className="docs group">{docs.map((d) => <li key={d.id}><Kind name={d.name} /><span><b>{d.name}</b><small>{size(d.bytes)}, {d.chunks === 1 ? t('1 section') : t('{n} sections', { n: d.chunks })}</small></span><IconButton label={t('Remove {name}', { name: d.name })} onClick={() => void ui.attempt(api('DELETE', `/knowledge/${d.id}`), t('Document removed')).then(() => refresh('knowledge', 'knowledge-search'))}><Trash2 size={15} /></IconButton></li>)}</ul>}
      {docs.length > 0 && <section><h2>{t('Try it out')}</h2><div className="search"><label><Search size={16} /><input type="search" value={q} placeholder={t('Which passages would the AI find?')} aria-label={t('Search the knowledge base')} onChange={(e) => setQ(e.target.value)} /></label></div>
        {q.trim() && hits && (hits.length ? <ul className="hits">{hits.map((h, i) => <li key={i}><b><Kind name={h.title} />{h.title}</b><p dir="auto"><Marked text={h.snippet} words={q} /></p></li>)}</ul> : <p className="soft">{t('The documents say nothing about this.')}</p>)}</section>}
      <section className="group more-sources"><i><Library size={20} /></i><div><h2>{t('More sources')}</h2><p className="soft">{t('Online sources such as Notion, Google Drive or a company wiki can be connected as MCP servers, with Claude also through the connectors of your account.')}</p></div><Button onClick={() => go('settings', 'ai')}>{t('Connect sources')}</Button></section>
    </>
  );
}
