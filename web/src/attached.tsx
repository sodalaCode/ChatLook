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
