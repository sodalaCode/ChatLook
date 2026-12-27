import { Lock, Paperclip, Plus, ShieldAlert, ShieldCheck, ShieldQuestion, Trash2 } from 'lucide-react';
import { useState } from 'react';
import { locale, t } from '../../shared/i18n.ts';
import type { CertificateInfo, MessageFull, SmimeInfo } from '../../shared/types.ts';
import { api, readBase64, refresh, size, useGet } from './api.ts';
import { Button, Dialog, Field, IconButton, useUi } from './ui.tsx';

/** Result of the check, and the content of a mail that has to be unpacked first. */
export function Smime({ m, children }: { m: MessageFull; children: (opened: SmimeInfo['content'] | null) => React.ReactNode }) {
  const ui = useUi();
  const { data, error } = useGet<SmimeInfo>('smime', `/messages/${m.id}/smime`);
  const s = data?.signature;
  const trust = () => ui.attempt(api('POST', `/messages/${m.id}/smime/trust`), t('ChatLook now trusts this certificate.')).then(() => refresh('smime', 'certificates'));
  return (
    <>
      {error ? <p className="notice"><ShieldQuestion size={15} /><span>{error.message}</span></p> : !data ? <p className="soft">{m.smime === 'sealed' ? t('Decrypting …') : t('Checking the signature …')}</p> : <>
        {data.encrypted && <p className="seal"><Lock size={15} />{t('Encrypted. The content is neither stored nor given to the AI.')}</p>}
        {s && (s.state === 'valid' ? <p className="seal good"><ShieldCheck size={15} /><span>{t('Signed by {name}, confirmed by {issuer}', { name: s.email || s.name, issuer: s.issuer || s.name })}</span></p>
          : s.state === 'changed' ? <div className="warnings" role="alert"><ShieldAlert size={18} aria-hidden /><div><b>{t('The signature does not match.')}</b><p>{s.reason}</p></div></div>
          : <p className="notice"><ShieldQuestion size={15} /><span>{t('Signed by {name}.', { name: s.email || s.name || t('unknown') })} {s.reason}</span>
            {s.email && <button type="button" onClick={async () => { if (await ui.ask(t('Trust the certificate of {name}? Only do this if you are sure that it belongs to this person.', { name: s.email }), t('Trust'), false)) void trust(); }}>{t('Trust')}</button>}</p>)}
      </>}
      {data && data.content.attachments.length > 0 && <ul className="files">{data.content.attachments.map((a) => <li key={a.index}><Paperclip size={14} /><a href={`/api/messages/${m.id}/smime/${a.index}`} download={a.filename}>{a.filename}</a><span className="soft">{size(a.size)}</span></li>)}</ul>}
      {(m.smime !== 'sealed' || data) && children(data?.content ?? null)}
    </>
  );
}

/** Certificates for signing and encrypting, in the settings. */
export function CertificateList() {
  const ui = useUi();
  const list = useGet<CertificateInfo[]>('certificates', '/certificates').data ?? [];
  const [own, setOwn] = useState<{ file: File | null; password: string } | null>(null);
  const add = async (file: File, password: string | null) => {
    const body = { own: password !== null, file: await readBase64(file), password: password ?? '' };
    const ok = await ui.attempt(api('POST', '/certificates', body), t('Certificate added')); refresh('certificates', 'smime'); return ok;
  };
  const remove = async (c: CertificateInfo) => {
    if (!await ui.ask(c.own ? t('Remove your certificate for {name}? Without it, ChatLook can no longer read messages encrypted for it.', { name: c.emails.join(', ') }) : t('Remove the certificate of {name}?', { name: c.emails.join(', ') || c.name }), t('Remove'))) return;
    await ui.attempt(api('DELETE', `/certificates/${c.id}${c.own ? '?own' : ''}`)); refresh('certificates', 'smime');
  };
  const rows = (mine: boolean) => list.some((c) => c.own === mine) && <ul className="items">{list.filter((c) => c.own === mine).map((c) => <li key={c.id}><div><b><bdi>{c.emails.join(', ') || c.name}</bdi></b><small>{[c.issuer, c.until < Date.now() ? t('expired') : t('valid until {date}', { date: new Date(c.until).toLocaleDateString(locale(), { dateStyle: 'medium' }) }), !c.encrypts && t('for signing only')].filter(Boolean).join(', ')}</small></div><IconButton label={t('Remove {name}', { name: c.emails[0] ?? c.name })} onClick={() => void remove(c)}><Trash2 size={16} /></IconButton></li>)}</ul>;
  return (
    <>
      <p>{t('With an S/MIME certificate you can sign and encrypt messages. You get one from a certificate authority or from your company, as a .p12 or .pfx file.')}</p>
      {rows(true)}
      <Button icon={<Plus size={16} />} onClick={() => setOwn({ file: null, password: '' })}>{t('Add your own certificate')}</Button>
      <h3>{t('Certificates of other people')}</h3>
      <p className="soft">{t('They are added on their own when you open a message with a valid signature.')}</p>
      {rows(false)}
      <label className="btn plain"><Plus size={16} />{t('Add from a file')}<input type="file" hidden accept=".cer,.crt,.pem,.der,.p7b,.p7c" onChange={(e) => { const f = e.target.files?.[0]; if (f) void add(f, null); e.target.value = ''; }} /></label>
      {own && <Dialog title={t('Add your own certificate')} onClose={() => setOwn(null)} footer={<Button kind="main" disabled={!own.file} onClick={async () => { if (await add(own.file!, own.password)) setOwn(null); }}>{t('Add')}</Button>}>
        <Field label={t('File (.p12 or .pfx)')}><input type="file" accept=".p12,.pfx" onChange={(e) => setOwn({ ...own, file: e.target.files?.[0] ?? null })} /></Field>
        <Field label={t('Password of the file')} hint={t('ChatLook stores the key encrypted on this computer. The password is not kept.')}><input type="password" autoComplete="off" value={own.password} onChange={(e) => setOwn({ ...own, password: e.target.value })} /></Field></Dialog>}
    </>
  );
}
