import { Paperclip } from 'lucide-react';
import { useState } from 'react';
import { t } from '../../shared/i18n.ts';
import type { AttachedMail, AttachmentInfo } from '../../shared/types.ts';
import { longDate, nameOf, size, useGet } from './api.ts';
import { Bones, Dialog } from './ui.tsx';

/** A message that hangs on another one. Pictures from the internet are not loaded, and its files are only for saving. */
export default function AttachedDialog({ file, onClose }: { file: AttachmentInfo; onClose: () => void }) {
  const { data: m, error } = useGet<AttachedMail>('attached', `/attachments/${file.id}/mail`);
  const [height, setHeight] = useState(160);
  return <Dialog title={m?.subject || file.filename} wide onClose={onClose}>
    {error ? <p className="notice">{error.message}</p> : !m ? <Bones lines={4} /> : <>
      <p className="notice">{t('This message is an attachment. Whether it is genuine has not been checked.')}</p>
      <dl className="mail-facts"><dt>{t('From')}</dt><dd dir="auto">{nameOf(m.from)} <span className="soft">{m.from.name && m.from.address}</span></dd><dt>{t('To')}</dt><dd dir="auto">{[...m.to, ...m.cc].map(nameOf).join(', ')}</dd><dt>{t('Date')}</dt><dd>{longDate(m.date)}</dd></dl>
      {m.attachments.length > 0 && <ul className="files">{m.attachments.map((a) => <li key={a.index}><Paperclip size={14} /><a href={`/api/attachments/${file.id}/mail/${a.index}`} download={a.filename}>{a.filename}</a><span className="soft">{size(a.size)}</span></li>)}</ul>}
      {m.html ? <iframe className="html-body sheet" title={t('Message content')} sandbox="allow-same-origin allow-popups allow-popups-to-escape-sandbox" src={`/api/attachments/${file.id}/mail/body`} style={{ height }} onLoad={(e) => setHeight(Math.min((e.currentTarget.contentDocument?.body.scrollHeight ?? 160) + 6, 30_000))} /> : <div className="text-body" dir="auto">{m.text}</div>}</>}
  </Dialog>;
}

const SEEN = 500;
const NUMBER = /^[-+(]?\s*[€$£]?\s*\d[\d.,'’\s]*\s*([€$£%]|EUR|USD|CHF)?\)?$/;
/** What stands in a document, a table or slides. How it looks is up to the program it was made with. */
export function TextDialog({ file, onClose }: { file: AttachmentInfo; onClose: () => void }) {
  const { data, error } = useGet<{ text: string; more: boolean }>('text', `/attachments/${file.id}/text`);
  const rows = /\.xlsx$/i.test(file.filename) && data ? data.text.split('\n').map((x) => x.split(' | ')) : null;
  // Columns of numbers are easier to compare when they end at the same place.
  const head = rows?.slice(0, 60) ?? [], numbers = new Set(Array.from({ length: 40 }, (_, j) => j).filter((j) => { const cells = head.flatMap((r) => (r[j]?.trim() ? [r[j]!.trim()] : [])); return cells.length > 1 && cells.filter((c) => c.length < 24 && NUMBER.test(c)).length >= cells.length * 0.6; }));
  return <Dialog title={file.filename || t('Attachment')} wide onClose={onClose} footer={<a className="btn main" href={`/api/attachments/${file.id}`} download={file.filename}>{t('Save')}</a>}>
    {error ? <p className="notice">{error.message}</p> : !data ? <Bones lines={6} /> : <>
      <p className="soft">{data.more || (rows?.length ?? 0) > SEEN ? t('Only the beginning of the text, without layout and pictures.') : t('Only the text, without layout and pictures.')}</p>
      {rows ? <div className="table-scroll sheet-text"><table><tbody>{rows.slice(0, SEEN).map((r, i) => <tr key={i}>{r.slice(0, 40).map((c, j) => <td key={j} dir="auto" className={numbers.has(j) ? 'number' : undefined}>{c}</td>)}</tr>)}</tbody></table></div> : <div className="text-body" dir="auto">{data.text}</div>}</>}
  </Dialog>;
}
