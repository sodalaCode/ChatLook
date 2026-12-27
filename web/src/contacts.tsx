import { Building2, CalendarDays, Copy, Download, Mail, MapPin, Paperclip, Phone, Plus, Search, StickyNote, Trash2, Upload, Users } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { locale, t } from '../../shared/i18n.ts';
import type { CalendarOccurrence, Contact, ContactInput, MessageSummary } from '../../shared/types.ts';
import { api, emptyMail, endOf, refresh, startOf, useGet, when } from './api.ts';
import { useApp } from './app.tsx';
import { Block } from './overview.tsx';
import { Avatar, Bones, Button, Dialog, Empty, Failed, Field, IconButton, useUi } from './ui.tsx';

const EMPTY: ContactInput = { accountId: null, name: '', email: '', phone: '', company: '', jobTitle: '', address: '', notes: '' };

export default function ContactsPage() {
  const { boot, compose, go, detail } = useApp();
  const ui = useUi();
  const { data, error, refetch } = useGet<Contact[]>('contacts', '/contacts'), all = data ?? [];
  const [q, setQ] = useState('');
  const [open, setOpen] = useState<number | null>(null);
  const [edit, setEdit] = useState<Edited | null>(null);
  const file = useRef<HTMLInputElement>(null);
  const list = all.filter((c) => `${c.name} ${c.email} ${c.company}`.toLowerCase().includes(q.trim().toLowerCase()));
  const chosen = all.find((x) => x.id === open);
  // Next to the list there is room for a card, so the first one is shown until another is chosen.
  const c = chosen ?? (innerWidth > 760 ? list[0] : undefined);
  const books = boot.accounts.filter((a) => a.capabilities.contacts);
  const fresh = () => setEdit({ ...EMPTY, accountId: books[0]?.id ?? null, id: null });
  // From the search in the title bar; the address goes back so that it works a second time.
  useEffect(() => { if (detail === 'new') { location.replace('#/contacts'); fresh(); } /* eslint-disable-next-line */ }, [detail]);
  let letter = '';
  return (
    <main className={`page split${chosen ? ' reading' : ''}`}>
      <section className="list-pane">
        <header className="page-head">
          <Button kind="main" icon={<Plus size={16} />} onClick={fresh}>{t('New contact')}</Button>
          <span className="push" /><IconButton label={t('Import vCard')} onClick={() => file.current?.click()}><Upload size={17} /></IconButton>
          <a className="icon-btn" href="/api/contacts.vcf" download aria-label={t('Export as vCard')} title={t('Export as vCard')}><Download size={17} /></a>
          <input ref={file} type="file" accept=".vcf,text/vcard" hidden onChange={async (e) => { const f = e.target.files?.[0]; e.target.value = ''; if (!f) return; const r = await ui.attempt(f.text().then((vcf) => api<{ imported: number }>('POST', '/contacts/import', { vcf }))); if (r) ui.toast(t('Contacts imported: {n}', { n: r.imported })); }} />
        </header>
        <div className="search"><label><Search size={16} /><input type="search" placeholder={t('Search contacts')} aria-label={t('Search contacts')} value={q} onChange={(e) => setQ(e.target.value)} /></label></div>
        <div className="list">{list.map((x) => {
          const l = (x.name || x.email)[0]?.toUpperCase() ?? '', head = l !== letter && <div className="day">{l}</div>;
          letter = l;
          return <div key={x.id}>{head}<button type="button" className={`row faced${x.id === c?.id ? ' on' : ''}`} onClick={() => setOpen(x.id)}><Avatar name={x.name} address={x.email} /><div className="row-main"><div className="row-1"><span className="who">{x.name || x.email}</span></div><div className="row-3">{x.company && x.company !== x.name ? x.company : x.email}</div></div></button></div>;
        })}{!data ? error ? <Failed error={error} refetch={refetch} /> : Array.from({ length: 7 }, (_, i) => <Bones key={i} lines={2} face />) : !list.length && <Empty icon={<Users size={28} strokeWidth={1.5} />} title={q ? t('Nothing found') : t('No contacts yet')} />}</div>
      </section>
      <section className="read-pane">{c ? (
        <article className="card-view">
          <span className="only-small"><Button onClick={() => setOpen(null)}>{t('Back')}</Button></span>
          <header className="card-head"><Avatar name={c.name} address={c.email} /><div><h1>{c.name || c.email}</h1>{about(c) && <p className="soft">{about(c)}</p>}</div></header>
          <div className="buttons">
            {c.email && <Button kind="main" icon={<Mail size={16} />} onClick={() => { const a = boot.accounts[0]!; go('mail'); compose({ ...emptyMail(a.id, a.signature), to: [{ name: c.name, address: c.email }] }); }}>{t('Write email')}</Button>}
            <Button onClick={() => setEdit(c)}>{t('Edit')}</Button>
            <IconButton label={t('Delete')} onClick={async () => { if (confirm(t('Delete {name}?', { name: c.name || c.email })) && await ui.attempt(api('DELETE', `/contacts/${c.id}`), t('Contact deleted'))) { refresh('contacts'); setOpen(null); } }}><Trash2 size={17} /></IconButton>
          </div>
          <dl className="facts">{([[Mail, t('Email'), c.email], [Phone, t('Phone'), c.phone], [Building2, t('Company'), c.company], [MapPin, t('Postal address'), c.address], [StickyNote, t('Notes'), c.notes]] as const).filter(([, , v]) => v).map(([Icon, l, v]) => (
            <div key={l}><Icon size={17} /><dt>{l}</dt><dd dir="auto">{v}</dd>{(Icon === Mail || Icon === Phone || Icon === MapPin) && <IconButton label={`${t('Copy')}: ${l}`} onClick={() => void ui.attempt(navigator.clipboard.writeText(v), t('Copied'))}><Copy size={15} /></IconButton>}</div>))}</dl>
          {c.email && <Shared key={c.id} email={c.email} />}
        </article>) : data && <Empty icon={<Users size={32} strokeWidth={1.3} />} title={t('No contact selected')} />}</section>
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

const about = (c: Contact) => [c.jobTitle, c.company !== c.name && c.company].filter(Boolean).join(', ');

/** What there was last with this person, and what comes next. */
function Shared({ email }: { email: string }) {
  const { go, want, setQuery } = useApp();
  const [today] = useState(() => new Date().setHours(0, 0, 0, 0));
  const search = (field: string) => `/messages?limit=5&q=${encodeURIComponent(`${field}:${email}`)}`;
  const received = useGet<MessageSummary[]>('list', search('from')), sent = useGet<MessageSummary[]>('list', search('to'));
  const events = useGet<CalendarOccurrence[]>('calendar', `/calendar?from=${today}&to=${today + 60 * 86_400_000}`);
  if (received.isPending || sent.isPending || events.isPending) return null;
  const mails = [...new Map([...(received.data ?? []), ...(sent.data ?? [])].map((m) => [m.id, m])).values()].sort((a, b) => b.date - a.date).slice(0, 5);
  const same = (a: { address: string } | null) => a?.address.toLowerCase() === email.toLowerCase();
  const next = (events.data ?? []).filter((e) => endOf(e).getTime() > Date.now() && (same(e.organizer) || e.attendees.some(same))).sort((a, b) => startOf(a).getTime() - startOf(b).getTime()).slice(0, 3);
  return (
    <div className="shared">
      <Block icon={<Mail size={16} />} title={t('Messages')} onOpen={() => { setQuery(`from:${email}`); go('mail'); }}>
        {mails.map((m) => <li key={m.id}><button type="button" onClick={() => { want(m.id); go('mail'); }}><span><b dir="auto">{m.subject || t('(No subject)')}</b>{m.ai?.summary && <small dir="auto">{m.ai.summary}</small>}</span>{m.hasAttachments && <Paperclip size={14} />}<time>{when(m.date)}</time></button></li>)}
        {!mails.length && <li className="soft">{t('Nothing found')}</li>}
      </Block>
      {next.length > 0 && <Block icon={<CalendarDays size={16} />} title={t('Calendar')} onOpen={() => go('calendar')}>
        {next.map((e) => <li key={e.key}><button type="button" onClick={() => go('calendar')}><span><b dir="auto">{e.title || t('(No title)')}</b>{(e.allDay || e.location) && <small dir="auto">{[e.allDay && t('all day'), e.location].filter(Boolean).join(', ')}</small>}</span><time>{e.allDay ? startOf(e).toLocaleDateString(locale(), { weekday: 'short', day: 'numeric', month: 'short' }) : when(startOf(e).getTime())}</time></button></li>)}
      </Block>}
    </div>
  );
}
