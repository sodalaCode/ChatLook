import { Sparkles, Table2 } from 'lucide-react';
import { useState } from 'react';
import { t } from '../../shared/i18n.ts';
import type { MailRef, MailTable, MessageSummary } from '../../shared/types.ts';
import { Answer } from './answer.tsx';
import { api } from './api.ts';
import { useApp } from './app.tsx';
import { Button, useUi } from './ui.tsx';

/** One value for a spreadsheet. Text from a mail must never start a formula there. */
export const cell = (s: string) => { const safe = /^[=+\-@\t\r]/.test(s) && !/^[-+]?[\d.,\s]+$/.test(s) ? `'${s}` : s; return `"${safe.replaceAll('"', '""')}"`; };
/** Spreadsheets split at the character that the region uses, and find umlauts only with a mark at the start. */
export const csv = (rows: string[][]) => `\ufeff${rows.map((r) => r.map(cell).join((1.5).toLocaleString().includes(',') ? ';' : ',')).join('\r\n')}`;

/** What the AI can do with several messages at once. */
export function Gather({ rows }: { rows: MessageSummary[] }) {
  const { boot, want } = useApp();
  const ui = useUi();
  const [asking, setAsking] = useState(false), [columns, setColumns] = useState(''), [busy, setBusy] = useState(false);
  const [text, setText] = useState<{ text: string; refs: MailRef[]; left: number } | null>(null), [table, setTable] = useState<MailTable | null>(null);
  if (!boot.settings.aiEnabled) return null;
  const ids = rows.slice(0, 500).map((r) => r.id);
  const run = async <T,>(path: string, body: object, then: (r: T) => void) => { setBusy(true); setText(null); setTable(null); const r = await ui.attempt(api<T>('POST', path, { ids, ...body })); setBusy(false); if (r) then(r); };
  const save = () => {
    const a = document.createElement('a'), url = URL.createObjectURL(new Blob([csv([[t('Sender'), t('Subject'), ...table!.columns], ...table!.rows.map((r) => [r.ref.from, r.ref.subject, ...r.cells])])], { type: 'text/csv' }));
    a.href = url; a.download = `${t('Table from messages')}.csv`; a.click(); setTimeout(() => URL.revokeObjectURL(url), 10_000);
  };
  const left = text?.left ?? table?.left ?? 0;
  return (
    <section className="gather">
      <div className="buttons"><Button icon={<Sparkles size={15} />} disabled={busy} onClick={() => void run('/selection/summary', {}, setText)}>{t('Summarize these messages')}</Button><Button icon={<Table2 size={15} />} disabled={busy} onClick={() => setAsking(!asking)}>{t('Collect in a table …')}</Button></div>
      {asking && <form className="line-form" onSubmit={(e) => { e.preventDefault(); if (columns.trim()) void run('/selection/table', { columns: columns.trim() }, setTable); }}><input autoFocus value={columns} maxLength={500} dir="auto" placeholder={t('e.g. invoice number, amount, due date')} aria-label={t('What should be in the table?')} onChange={(e) => setColumns(e.target.value)} /><Button type="submit" disabled={busy || !columns.trim()}>{t('Collect')}</Button></form>}
      {busy && <p className="soft" role="status">{t('Reading the messages …')}</p>}
      {text && <Answer text={text.text} refs={text.refs} onOpen={want} />}
      {table && (table.rows.length ? <><div className="table-scroll"><table><thead><tr><th>{t('Message')}</th>{table.columns.map((c, i) => <th key={i} dir="auto">{c}</th>)}</tr></thead>
        <tbody>{table.rows.map((r, i) => <tr key={i}><td><button type="button" className="text-btn" title={r.ref.subject} onClick={() => want(r.ref.id)}><bdi>{r.ref.from}</bdi></button></td>{r.cells.map((c, j) => <td key={j} dir="auto">{c}</td>)}</tr>)}</tbody></table></div>
        <div className="buttons"><Button onClick={save}>{t('Save as a table')}</Button></div></> : <p className="soft">{t('None of these messages contains that.')}</p>)}
      {(text || table) && <small className="soft">{t('Collected by the AI. Please check important figures in the message itself.')}{rows.length > 30 && ` ${t('Only the {n} newest messages were read.', { n: 30 })}`}{left > 0 && ` ${t('Left out, because they are encrypted or excluded from the AI: {n}', { n: left })}`}</small>}
    </section>
  );
}
