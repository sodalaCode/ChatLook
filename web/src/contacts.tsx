import { Building2, Download, Mail, MapPin, Phone, Plus, Upload, Users } from 'lucide-react';
import { useRef, useState } from 'react';
import { t } from '../../shared/i18n.ts';
import type { Contact, ContactInput } from '../../shared/types.ts';
import { api, emptyMail, refresh, useGet } from './api.ts';
import { useApp } from './app.tsx';
import { Button, Dialog, Empty, Field, IconButton, useUi } from './ui.tsx';

const EMPTY: ContactInput = { accountId: null, name: '', email: '', phone: '', company: '', jobTitle: '', address: '', notes: '' };

export default function ContactsPage() {
  const { boot, compose, go } = useApp();
  const ui = useUi();
  const all = useGet<Contact[]>('contacts', '/contacts').data ?? [];
  const [q, setQ] = useState('');
  const [open, setOpen] = useState<number | null>(null);
  const [edit, setEdit] = useState<Edited | null>(null);
  const file = useRef<HTMLInputElement>(null);
  const list = all.filter((c) => `${c.name} ${c.email} ${c.company}`.toLowerCase().includes(q.trim().toLowerCase()));
  const c = all.find((x) => x.id === open);
  const books = boot.accounts.filter((a) => a.capabilities.contacts);
  let letter = '';
  return (
    <main className={`page split${c ? ' reading' : ''}`}>
      <section className="list-pane">
        <header className="page-head">
          <Button kind="main" icon={<Plus size={16} />} onClick={() => setEdit({ ...EMPTY, accountId: books[0]?.id ?? null, id: null })}>{t('New contact')}</Button>
          <span className="push" /><IconButton label={t('Import vCard')} onClick={() => file.current?.click()}><Upload size={17} /></IconButton>
          <a className="icon-btn" href="/api/contacts.vcf" download aria-label={t('Export as vCard')} title={t('Export as vCard')}><Download size={17} /></a>
          <input ref={file} type="file" accept=".vcf,text/vcard" hidden onChange={async (e) => { const f = e.target.files?.[0]; e.target.value = ''; if (!f) return; const r = await ui.attempt(f.text().then((vcf) => api<{ imported: number }>('POST', '/contacts/import', { vcf }))); if (r) ui.toast(t('Contacts imported: {n}', { n: r.imported })); }} />
        </header>
        <div className="search"><label><input type="search" placeholder={t('Search contacts')} aria-label={t('Search contacts')} value={q} onChange={(e) => setQ(e.target.value)} /></label></div>
        <div className="list">{list.map((x) => {
          const l = (x.name || x.email)[0]?.toUpperCase() ?? '', head = l !== letter && <div className="day">{l}</div>;
          letter = l;
          return <div key={x.id}>{head}<button type="button" className={`row${x.id === open ? ' on' : ''}`} onClick={() => setOpen(x.id)}><div className="row-1"><span className="who">{x.name || x.email}</span></div><div className="row-3">{x.company || x.email}</div></button></div>;
        })}{!list.length && <Empty icon={<Users size={28} strokeWidth={1.5} />} title={q ? t('Nothing found') : t('No contacts yet')} />}</div>
      </section>
      <section className="read-pane">{c ? (
        <article className="card-view">
          <span className="only-small"><Button onClick={() => setOpen(null)}>{t('Back')}</Button></span>
          <h1>{c.name || c.email}</h1>{(c.jobTitle || c.company) && <p className="soft">{[c.jobTitle, c.company].filter(Boolean).join(', ')}</p>}
          <div className="buttons">
            {c.email && <Button kind="main" icon={<Mail size={16} />} onClick={() => { const a = boot.accounts[0]!; go('mail'); compose({ ...emptyMail(a.id, a.signature), to: [{ name: c.name, address: c.email }] }); }}>{t('Write email')}</Button>}
            <Button onClick={() => setEdit(c)}>{t('Edit')}</Button>
            <Button kind="quiet" onClick={async () => { if (confirm(t('Delete {name}?', { name: c.name || c.email })) && await ui.attempt(api('DELETE', `/contacts/${c.id}`), t('Contact deleted'))) { refresh('contacts'); setOpen(null); } }}>{t('Delete')}</Button>
          </div>
          <dl className="facts">{([[Mail, c.email], [Phone, c.phone], [Building2, c.company], [MapPin, c.address]] as const).filter(([, v]) => v).map(([Icon, v], i) => <div key={i}><Icon size={16} />{v}</div>)}</dl>
          {c.notes && <p className="text-body">{c.notes}</p>}
        </article>) : <Empty icon={<Users size={32} strokeWidth={1.3} />} title={t('No contact selected')} />}</section>
      {edit && <ContactDialog value={edit} onClose={() => setEdit(null)} />}
    </main>
  );
}

type Edited = ContactInput & { id: number | null };
export function ContactDialog({ value, onClose, onSaved }: { value: Edited; onClose: () => void; onSaved?: () => void }) {
  const { boot } = useApp();
  const ui = useUi();
  const [edit, setEdit] = useState(value);
  const books = boot.accounts.filter((a) => a.capabilities.contacts);
  const save = async () => {
    const { id, ...input } = edit;
    if (await ui.attempt(api(id ? 'PUT' : 'POST', `/contacts${id ? `/${id}` : ''}`, { accountId: input.accountId, name: input.name, email: input.email, phone: input.phone, company: input.company, jobTitle: input.jobTitle, address: input.address, notes: input.notes }), t('Saved'))) { refresh('contacts'); onSaved?.(); onClose(); }
  };
  return (
    <Dialog title={edit.id ? t('Edit contact') : t('New contact')} onClose={onClose} footer={<Button kind="main" onClick={() => void save()}>{t('Save')}</Button>}>
        <div className="two">{([['name', t('Name')], ['email', t('Email')], ['phone', t('Phone')], ['company', t('Company')], ['jobTitle', t('Job title')], ['address', t('Postal address')]] as const).map(([k, l], i) => <Field key={k} label={l}><input autoFocus={!i} type={k === 'email' ? 'email' : k === 'phone' ? 'tel' : 'text'} value={edit[k]} onChange={(e) => setEdit({ ...edit, [k]: e.target.value })} /></Field>)}</div>
        <Field label={t('Notes')}><textarea rows={4} value={edit.notes} onChange={(e) => setEdit({ ...edit, notes: e.target.value })} /></Field>
        {!edit.id && books.length > 0 && <Field label={t('Save in')}><select value={edit.accountId ?? ''} onChange={(e) => setEdit({ ...edit, accountId: e.target.value ? Number(e.target.value) : null })}><option value="">{t('Only in ChatLook')}</option>{books.map((a) => <option key={a.id} value={a.id}>{a.email}</option>)}</select></Field>}
    </Dialog>
  );
}
