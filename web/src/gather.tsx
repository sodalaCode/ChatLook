import { FolderInput, Sparkles, Table2 } from 'lucide-react';
import { useState } from 'react';
import { t } from '../../shared/i18n.ts';
import type { MailRef, MailTable, MessageSummary, Placed } from '../../shared/types.ts';
import { Answer } from './answer.tsx';
import { api, idsOf, refresh } from './api.ts';
import { useApp } from './app.tsx';
import { Button, useUi } from './ui.tsx';

/** One value for a spreadsheet. Text from a mail must never start a formula there. */
export const cell = (s: string) => { const safe = /^[=+\-@\t\r]/.test(s) && !/^[-+]?[\d.,\s]+$/.test(s) ? `'${s}` : s; return `"${safe.replaceAll('"', '""')}"`; };
/** Spreadsheets split at the character that the region uses, and find umlauts only with a mark at the start. */
export const csv = (rows: string[][]) => `\ufeff${rows.map((r) => r.map(cell).join((1.5).toLocaleString().includes(',') ? ';' : ',')).join('\r\n')}`;

/** What the AI can do with several messages at once. */
export function Gather({ rows, onDone }: { rows: MessageSummary[]; onDone: () => void }) {
  const { boot, want } = useApp();
  const ui = useUi();
  const [asking, setAsking] = useState(false), [columns, setColumns] = useState(''), [busy, setBusy] = useState(false);
  const [text, setText] = useState<{ text: string; refs: MailRef[]; left: number } | null>(null), [table, setTable] = useState<MailTable | null>(null), [plan, setPlan] = useState<{ items: Placed[]; left: number } | null>(null), [skip, setSkip] = useState<Set<number>>(new Set());
  if (!boot.settings.aiEnabled) return null;
  const ids = rows.slice(0, 500).map((r) => r.id);
  const run = async <T,>(path: string, body: object, then: (r: T) => void) => { setBusy(true); setText(null); setTable(null); setPlan(null); setSkip(new Set()); if (!path.endsWith('table')) setAsking(false); const r = await ui.attempt(api<T>('POST', path, { ids, ...body })); setBusy(false); if (r) then(r); };
  const save = () => {
    const a = document.createElement('a'), url = URL.createObjectURL(new Blob([csv([[t('Sender'), t('Subject'), ...table!.columns], ...table!.rows.map((r) => [r.ref.from, r.ref.subject, ...r.cells])])], { type: 'text/csv' }));
    a.href = url; a.download = `${t('Table from messages')}.csv`; a.click(); setTimeout(() => URL.revokeObjectURL(url), 10_000);
  };
  /** Categories first, because moving gives some servers a reason to renumber. */
  const apply = async () => {
    setBusy(true);
    const steps = new Map<string, { action: object; ids: number[] }>(), undo: number[] = [];
    const add = (action: object, ids: number[]) => { const k = JSON.stringify(action), s = steps.get(k); if (s) s.ids.push(...ids); else steps.set(k, { action, ids }); };
    const chosen = plan!.items.filter((i) => !skip.has(i.ref.id)), of = (i: Placed) => idsOf(rows.filter((r) => r.id === i.ref.id));
    for (const i of chosen) if (i.categoryId) add({ type: 'category', categoryId: i.categoryId }, of(i));
    for (const i of chosen) if (i.folderId) add({ type: 'move', folderId: i.folderId }, of(i)); else if (i.archive) add({ type: 'archive' }, of(i));
    const marked: { action: object; ids: number[] }[] = [];
    let ok = true;
    for (const x of steps.values()) { const r = await ui.attempt(api<{ undo: number | null; fresh?: number[]; error?: string }>('POST', '/messages/actions', x)); if (!r) { ok = false; break; } if (r.fresh) marked.push({ ...x, ids: r.fresh }); if (r.undo) undo.push(r.undo); if (r.error) { ui.toast(r.error, { error: true }); ok = false; break; } }
    const seen = () => refresh('list', 'boot', 'thread', 'today'), back = async () => { for (const n of undo.reverse()) await api('POST', '/messages/undo', { undo: n }); for (const x of marked) if (x.ids.length) await api('POST', '/messages/actions', { ids: x.ids, action: { ...x.action, type: 'uncategory' } }); };
    setBusy(false); seen();
    if (ok) onDone();
    if (ok || undo.length) ui.toast(t('{n} messages sorted', { n: chosen.length }), undo.length || marked.length ? { ms: 10_000, action: { label: t('Undo'), run: () => void ui.attempt(back()).then(seen) } } : {});
  };
  const folderOf = (i: Placed) => (i.folderId ? boot.folders.find((f) => f.id === i.folderId)?.path : i.archive ? t('Archive') : null), categoryOf = (i: Placed) => boot.categories.find((c) => c.id === i.categoryId);
  const left = text?.left ?? table?.left ?? plan?.left ?? 0;
  return (
    <section className="gather">
      <div className="buttons"><Button icon={<Sparkles size={15} />} disabled={busy} onClick={() => void run('/selection/summary', {}, setText)}>{t('Summarize these messages')}</Button><Button icon={<Table2 size={15} />} disabled={busy} onClick={() => setAsking(!asking)}>{t('Collect in a table …')}</Button><Button icon={<FolderInput size={15} />} disabled={busy} onClick={() => void run('/selection/sort', { wish: '' }, setPlan)}>{t('Suggest where they belong')}</Button></div>
      {asking && <form className="line-form" onSubmit={(e) => { e.preventDefault(); if (columns.trim()) void run('/selection/table', { columns: columns.trim() }, setTable); }}><input autoFocus value={columns} maxLength={500} dir="auto" placeholder={t('e.g. invoice number, amount, due date')} aria-label={t('What should be in the table?')} onChange={(e) => setColumns(e.target.value)} /><Button type="submit" disabled={busy || !columns.trim()}>{t('Collect')}</Button></form>}
      {busy && <p className="working" role="status"><Sparkles size={15} aria-hidden />{t('Reading the messages …')}</p>}
      {text && <Answer text={text.text} refs={text.refs} onOpen={want} />}
      {table && (table.rows.length ? <><div className="table-scroll"><table><thead><tr><th>{t('Message')}</th>{table.columns.map((c, i) => <th key={i} dir="auto">{c}</th>)}</tr></thead>
        <tbody>{table.rows.map((r, i) => <tr key={i}><td><button type="button" className="text-btn" title={r.ref.subject} onClick={() => want(r.ref.id)}><bdi>{r.ref.from}</bdi></button></td>{r.cells.map((c, j) => <td key={j} dir="auto">{c}</td>)}</tr>)}</tbody></table></div>
        <div className="buttons"><Button onClick={save}>{t('Save as a table')}</Button></div></> : <p className="soft">{t('None of these messages contains that.')}</p>)}
      {plan && (plan.items.length ? <><ul className="items placed">{plan.items.map((i) => <li key={i.ref.id}><label className="check"><input type="checkbox" checked={!skip.has(i.ref.id)} onChange={() => setSkip((x) => { const n = new Set(x); if (!n.delete(i.ref.id)) n.add(i.ref.id); return n; })} />
        <span><b><bdi>{i.ref.from}: {i.ref.subject || t('(No subject)')}</bdi></b><span className="goal">{folderOf(i) && <span className="chip"><FolderInput size={13} aria-hidden /><bdi>{folderOf(i)}</bdi></span>}{categoryOf(i) && <span className="chip"><i className="dot" style={{ background: categoryOf(i)!.color }} /><bdi>{categoryOf(i)!.name}</bdi></span>}</span><small><bdi>{i.why}</bdi></small></span></label></li>)}</ul>
        <div className="buttons file"><Button kind="main" disabled={busy || plan.items.every((i) => skip.has(i.ref.id))} onClick={() => void apply()}>{t('File the ticked ones')}</Button></div></> : <p className="soft">{t('Nothing here fits one of your folders or categories better.')}</p>)}
      {(text || table || plan) && <small className="soft">{plan ? t('Suggested by the AI. Nothing is moved until you say so.') : t('Collected by the AI. Please check important figures in the message itself.')}{rows.length > 30 && ` ${t('Only the {n} newest messages were read.', { n: 30 })}`}{left > 0 && ` ${t('Left out, because they are encrypted or excluded from the AI: {n}', { n: left })}`}</small>}
    </section>
  );
}
