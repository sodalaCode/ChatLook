import { BookOpen, FileText, Search, Trash2, Upload } from 'lucide-react';
import { useRef, useState } from 'react';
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
    if (ok) ui.toast(ok === 1 ? 'Ein Dokument hinzugefügt' : `${ok} Dokumente hinzugefügt`);
  };
  return (
    <main className="page narrow">
      <h1>Wissen</h1>
      <p className="lead">Aus diesen Dokumenten schöpft die KI, wenn sie Antworten vorbereitet: Preislisten, Handbücher, Standardantworten. Sie bleiben auf diesem Computer. An den KI-Anbieter gehen nur die Auszüge, die zu einer Mail passen.</p>
      <div className={`dropzone${over ? ' over' : ''}`} onDragOver={(e) => { e.preventDefault(); setOver(true); }} onDragLeave={() => setOver(false)} onDrop={(e) => { e.preventDefault(); setOver(false); void add([...e.dataTransfer.files]); }}>
        <Upload size={22} strokeWidth={1.6} /><span>{busy ? `${busy} wird gelesen …` : 'Dateien hierher ziehen'}</span><Button disabled={!!busy} onClick={() => input.current?.click()}>Dateien auswählen</Button>
        <small>PDF, Word, PowerPoint, Excel, Markdown, Text, HTML, CSV und E-Mails bis 50 MB</small>
        <input ref={input} type="file" multiple hidden accept={TYPES} onChange={(e) => { const f = [...(e.target.files ?? [])]; e.target.value = ''; void add(f); }} />
      </div>
      {docs.length > 0 ? <ul className="docs">{docs.map((d) => <li key={d.id}><FileText size={17} strokeWidth={1.6} /><span>{d.name}</span><small>{size(d.bytes)}, {d.chunks} {d.chunks === 1 ? 'Abschnitt' : 'Abschnitte'}</small><IconButton label={`${d.name} entfernen`} onClick={() => void ui.attempt(api('DELETE', `/knowledge/${d.id}`), 'Dokument entfernt').then(() => refresh('knowledge', 'knowledge-search'))}><Trash2 size={15} /></IconButton></li>)}</ul>
        : <Empty icon={<BookOpen size={28} strokeWidth={1.5} />} title="Noch keine Dokumente" />}
      {docs.length > 0 && <section><h2>Ausprobieren</h2><div className="search"><label><Search size={16} /><input type="search" value={q} placeholder="Welche Stellen würde die KI finden?" aria-label="Wissensdatenbank durchsuchen" onChange={(e) => setQ(e.target.value)} /></label></div>
        {q.trim() && hits && (hits.length ? <ul className="hits">{hits.map((h, i) => <li key={i}><b>{h.title}</b><p>{h.snippet}</p></li>)}</ul> : <p className="soft">Dazu steht nichts in den Dokumenten.</p>)}</section>}
      <section><h2>Weitere Quellen</h2><p>Online-Quellen wie Notion, Google Drive oder ein Firmen-Wiki lassen sich als MCP-Server anbinden, bei Claude auch über die Connectors deines Kontos.</p><Button onClick={() => go('einstellungen', 'ki')}>Quellen verbinden</Button></section>
    </main>
  );
}
