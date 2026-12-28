import { AlignLeft, Building2, Cake, CalendarDays, Copy, Download, Mail, MapPin, Paperclip, Phone, Plus, Search, Sparkles, StickyNote, Trash2, Upload, UserRound, Users } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { locale, t } from '../../shared/i18n.ts';
import type { Address, AiNote, CalendarOccurrence, Contact, ContactGroup, ContactInput, MessageSummary } from '../../shared/types.ts';
import { api, emptyMail, endOf, nameOf, refresh, startOf, useGet, when, mainAccount } from './api.ts';
import { useApp } from './app.tsx';
import { People } from './compose.tsx';
import { Block } from './overview.tsx';
import { Written } from './planning.tsx';
import { Avatar, Bones, Button, Check, Dialog, Empty, Failed, Field, IconButton, useUi } from './ui.tsx';

const EMPTY: ContactInput = { accountId: null, name: '', email: '', phone: '', company: '', jobTitle: '', address: '', notes: '', birthday: '' };

export default function ContactsPage() {
  const { boot, compose, go, detail } = useApp();
  const ui = useUi();
  const { data, error, refetch } = useGet<Contact[]>('contacts', '/contacts'), all = data ?? [];
  const [q, setQ] = useState('');
  const [open, setOpen] = useState<number | null>(null);
  const [edit, setEdit] = useState<Edited | null>(null);
  const [groups, setGroups] = useState(false), [group, setGroup] = useState<number | null>(null), [change, setChange] = useState<Omit<ContactGroup, 'id'> & { id: number | null } | null>(null);
  const file = useRef<HTMLInputElement>(null);
  const list = all.filter((c) => `${c.name} ${c.email} ${c.company}`.toLowerCase().includes(q.trim().toLowerCase()));
  const chosen = all.find((x) => x.id === open);
  // Next to the list there is room for a card, so the first one is shown until another is chosen.
  const c = chosen ?? (innerWidth > 760 ? list[0] : undefined);
  const books = boot.accounts.filter((a) => a.capabilities.contacts);
  const fresh = () => setEdit({ ...EMPTY, accountId: books[0]?.id ?? null, id: null });
  // From the search in the title bar; the address goes back so that it works a second time.
  useEffect(() => { if (!detail) return; location.replace('#/contacts'); if (detail === 'new') fresh(); else if (Number(detail)) { setGroups(false); setOpen(Number(detail)); } /* eslint-disable-next-line */ }, [detail]);
  const found = boot.groups.filter((x) => x.name.toLowerCase().includes(q.trim().toLowerCase())), chosenGroup = boot.groups.find((x) => x.id === group), g = chosenGroup ?? (innerWidth > 760 ? found[0] : undefined);
  const write = (to: Address[]) => { const a = mainAccount(boot); go('mail'); compose({ ...emptyMail(a.id, a.signature), to }); };
  let letter = '';
  return (
    <main className={`page split${(groups ? chosenGroup : chosen) ? ' reading' : ''}`}>
      <section className="list-pane">
        <header className="page-head">
          <Button kind="main" icon={<Plus size={16} />} onClick={groups ? () => setChange({ id: null, name: '', members: [] }) : fresh}>{groups ? t('New group') : t('New contact')}</Button>
          <span className="push" /><IconButton label={t('Import vCard')} onClick={() => file.current?.click()}><Upload size={17} /></IconButton>
          <a className="icon-btn" href="/api/contacts.vcf" download aria-label={t('Export as vCard')} title={t('Export as vCard')}><Download size={17} /></a>
          <input ref={file} type="file" accept=".vcf,text/vcard" hidden onChange={async (e) => { const f = e.target.files?.[0]; e.target.value = ''; if (!f) return; const r = await ui.attempt(f.text().then((vcf) => api<{ imported: number }>('POST', '/contacts/import', { vcf }))); if (r) ui.toast(t('Contacts imported: {n}', { n: r.imported })); }} />
        </header>
        <div className="segments" role="group" aria-label={t('View mode')}><button type="button" aria-pressed={!groups} onClick={() => setGroups(false)}>{t('People')}</button><button type="button" aria-pressed={groups} onClick={() => setGroups(true)}>{t('Groups')}</button></div>
        <div className="search"><label><Search size={16} /><input type="search" placeholder={t('Search contacts')} aria-label={t('Search contacts')} value={q} onChange={(e) => setQ(e.target.value)} /></label></div>
        {groups ? <div className="list">{found.map((x) => <button key={x.id} type="button" className={`row faced${x.id === g?.id ? ' on' : ''}`} onClick={() => setGroup(x.id)}><span className="avatar many"><Users /></span><div className="row-main"><div className="row-1"><span className="who">{x.name}</span></div><div className="row-3">{x.members.map(nameOf).join(', ')}</div></div></button>)}
          {!found.length && <Empty icon={<Users size={28} strokeWidth={1.5} />} title={q ? t('Nothing found') : t('No groups yet')} />}</div>
        : <div className="list">{list.map((x) => {
          const l = (x.name || x.email)[0]?.toUpperCase() ?? '', head = l !== letter && <div className="day">{l}</div>;
          letter = l;
          return <div key={x.id}>{head}<button type="button" className={`row faced${x.id === c?.id ? ' on' : ''}`} onClick={() => setOpen(x.id)}><Avatar name={x.name} address={x.email} /><div className="row-main"><div className="row-1"><span className="who">{x.name || x.email}</span></div><div className="row-3">{x.company && x.company !== x.name ? x.company : x.email}</div></div></button></div>;
        })}{!data ? error ? <Failed error={error} refetch={refetch} /> : Array.from({ length: 7 }, (_, i) => <Bones key={i} lines={2} face />) : !list.length && <Empty icon={<Users size={28} strokeWidth={1.5} />} title={q ? t('Nothing found') : t('No contacts yet')} />}</div>}
      </section>
      {groups ? <section className="read-pane">{g ? (
        <article className="card-view">
          <span className="only-small"><Button onClick={() => setGroup(null)}>{t('Back')}</Button></span>
          <header className="card-head"><span className="avatar many"><Users /></span><div><h1>{g.name}</h1><p className="soft">{t('{n} people', { n: g.members.length })}</p></div></header>
          <div className="buttons">
            {g.members.length > 0 && <Button kind="main" icon={<Mail size={16} />} onClick={() => write(g.members)}>{t('Write email')}</Button>}
            <Button onClick={() => setChange(g)}>{t('Edit')}</Button>
            <IconButton label={t('Delete')} onClick={async () => { if (await ui.ask(t('Delete the group “{name}”? The contacts stay.', { name: g.name }), t('Delete')) && await ui.attempt(api('DELETE', `/groups/${g.id}`), t('Group deleted'))) { refresh('boot'); setGroup(null); } }}><Trash2 size={17} /></IconButton>
          </div>
          <div className="shared"><Block icon={<Users size={16} />} title={t('Members')}>{g.members.map((m) => { const known = all.find((x) => x.email.toLowerCase() === m.address.toLowerCase()); return (
            <li key={m.address}><button type="button" onClick={() => { if (known) { setGroups(false); setOpen(known.id); } else write([m]); }}><Avatar {...m} /><span><b dir="auto">{nameOf(m)}</b>{m.name && <small>{m.address}</small>}</span></button></li>); })}</Block></div>
        </article>) : <Empty icon={<Users size={32} strokeWidth={1.3} />} title={t('No group selected')}>{t('A group is a list of people to whom you often write together.')}</Empty>}</section>
      : <section className="read-pane">{c ? (
        <article className="card-view">
          <span className="only-small"><Button onClick={() => setOpen(null)}>{t('Back')}</Button></span>
          <header className="card-head"><Avatar name={c.name} address={c.email} /><div><h1>{c.name || c.email}</h1>{about(c) && <p className="soft">{about(c)}</p>}</div></header>
          <div className="buttons">
            {c.email && <Button kind="main" icon={<Mail size={16} />} onClick={() => write([{ name: c.name, address: c.email }])}>{t('Write email')}</Button>}
            <Button onClick={() => setEdit(c)}>{t('Edit')}</Button>
            <IconButton label={t('Delete')} onClick={async () => { if (await ui.ask(t('Delete {name}?', { name: c.name || c.email }), t('Delete')) && await ui.attempt(api('DELETE', `/contacts/${c.id}`), t('Contact deleted'))) { refresh('contacts'); setOpen(null); } }}><Trash2 size={17} /></IconButton>
          </div>
          <dl className="facts">{([[Mail, t('Email'), c.email], [Phone, t('Phone'), c.phone], [Building2, t('Company'), c.company], [MapPin, t('Postal address'), c.address], [Cake, t('Birthday'), birthday(c.birthday)], [StickyNote, t('Notes'), c.notes]] as const).filter(([, , v]) => v).map(([Icon, l, v]) => (
            <div key={l}><Icon size={17} /><dt>{l}</dt><dd dir="auto">{v}</dd>{(Icon === Mail || Icon === Phone || Icon === MapPin) && <IconButton label={`${t('Copy')}: ${l}`} onClick={() => void ui.attempt(navigator.clipboard.writeText(v), t('Copied'))}><Copy size={15} /></IconButton>}</div>))}</dl>
          {c.email && <Overview key={`o${c.id}`} email={c.email} />}
          {c.email && <Shared key={c.id} email={c.email} />}
        </article>) : data && <Empty icon={<Users size={32} strokeWidth={1.3} />} title={t('No contact selected')} />}</section>}
      {edit && <ContactDialog value={edit} onClose={() => setEdit(null)} />}
      {change && <GroupDialog value={change} onClose={() => setChange(null)} />}
    </main>
  );
}

function GroupDialog({ value, onClose }: { value: Omit<ContactGroup, 'id'> & { id: number | null }; onClose: () => void }) {
  const ui = useUi();
  const [name, setName] = useState(value.name), [members, setMembers] = useState(value.members);
  return (
    <Dialog title={value.id ? t('Edit group') : t('New group')} onClose={onClose} footer={<Button kind="main" disabled={!name.trim()} onClick={async () => { if (await ui.attempt(api(value.id ? 'PUT' : 'POST', `/groups${value.id ? `/${value.id}` : ''}`, { name: name.trim(), members: members.map(({ name: n, address }) => ({ name: n, address })) }), t('Saved'))) { refresh('boot'); onClose(); } }}>{t('Save')}</Button>}>
      <input className="headline" value={name} autoFocus={!name} placeholder={t('Name')} aria-label={t('Name')} dir="auto" onChange={(e) => setName(e.target.value)} />
      <div className="with-icon field"><Users size={18} /><People label={t('Members')} placeholder={t('Name or email address')} value={members} onChange={setMembers} /></div>
    </Dialog>
  );
}

/** Where things stand with this person. The AI writes it when asked, and it stays until it is written again. */
function Overview({ email }: { email: string }) {
  const { boot, go, want } = useApp(), ai = boot.settings.aiEnabled;
  const ui = useUi();
  const [busy, setBusy] = useState(false);
  const { data } = useGet<{ note: AiNote | null }>('person', `/ai/person?address=${encodeURIComponent(email)}`);
  if (!data || (!data.note && !ai)) return null;
  const ask = async () => { setBusy(true); await ui.attempt(api('POST', '/ai/person', { address: email })); setBusy(false); refresh('person'); };
  if (!data.note) return <Button icon={<Sparkles size={15} />} disabled={busy} onClick={() => void ask()}>{busy ? t('Writing …') : t('Where do things stand?')}</Button>;
  return <Written note={data.note} onOpen={(id) => { want(id); go('mail'); }} actions={ai && <button type="button" className="text-btn" disabled={busy} onClick={() => void ask()}>{busy ? t('Writing …') : t('Summarize again')}</button>} />;
}

/** "--04-12" if the year is not known. */
const birthday = (b = '') => (b ? new Date(`${b.startsWith('--') ? `2000${b.slice(1)}` : b}T12:00:00`).toLocaleDateString(locale(), { day: 'numeric', month: 'long', ...(!b.startsWith('--') && { year: 'numeric' }) }) : '');

type Edited = ContactInput & { id: number | null };
export function ContactDialog({ value, onClose, onSaved }: { value: Edited; onClose: () => void; onSaved?: () => void }) {
  const { boot } = useApp();
  const ui = useUi();
  const [edit, setEdit] = useState(value);
  const books = boot.accounts.filter((a) => a.capabilities.contacts);
  const save = async () => {
    const { id, ...input } = edit;
    if (await ui.attempt(api(id ? 'PUT' : 'POST', `/contacts${id ? `/${id}` : ''}`, { accountId: input.accountId, name: input.name, email: input.email, phone: input.phone, company: input.company, jobTitle: input.jobTitle, address: input.address, notes: input.notes, birthday: input.birthday ?? '' }), t('Saved'))) { refresh('contacts'); onSaved?.(); onClose(); }
  };
  const line = (k: 'email' | 'phone' | 'company' | 'jobTitle' | 'address', label: string, type = 'text') => <input type={type} value={edit[k]} placeholder={label} aria-label={label} dir="auto" onChange={(e) => setEdit({ ...edit, [k]: e.target.value })} />;
  return (
    <Dialog title={edit.id ? t('Edit contact') : t('New contact')} onClose={onClose} footer={<Button kind="main" onClick={() => void save()}>{t('Save')}</Button>}>
        <div className="titled">{edit.name || edit.email ? <Avatar name={edit.name} address={edit.email} /> : <span className="avatar nobody" aria-hidden><UserRound size={20} /></span>}<input className="headline" value={edit.name} autoFocus={!edit.name} placeholder={t('Name')} aria-label={t('Name')} dir="auto" onChange={(e) => setEdit({ ...edit, name: e.target.value })} /></div>
        <div className="with-icon"><Mail size={18} />{line('email', t('Email'), 'email')}</div>
        <div className="with-icon"><Phone size={18} />{line('phone', t('Phone'), 'tel')}</div>
        <div className="with-icon"><Building2 size={18} /><div className="two">{line('company', t('Company'))}{line('jobTitle', t('Job title'))}</div></div>
        <div className="with-icon"><MapPin size={18} />{line('address', t('Postal address'))}</div>
        <div className="with-icon"><Cake size={18} /><div className="two"><Field label={t('Birthday')}><input type="date" value={edit.birthday?.replace(/^--/, '2000-') ?? ''} onChange={(e) => setEdit({ ...edit, birthday: edit.birthday?.startsWith('--') && e.target.value ? `-${e.target.value.slice(4)}` : e.target.value })} /></Field>
          {edit.birthday && <Check label={t('Year unknown')} checked={edit.birthday.startsWith('--')} onChange={(no) => setEdit({ ...edit, birthday: no ? `-${edit.birthday!.slice(4)}` : edit.birthday!.replace(/^--/, '2000-') })} />}</div></div>
        <div className="with-icon"><AlignLeft size={18} /><textarea rows={3} value={edit.notes} placeholder={t('Notes')} aria-label={t('Notes')} dir="auto" onChange={(e) => setEdit({ ...edit, notes: e.target.value })} /></div>
        {!edit.id && books.length > 0 && <Field label={t('Save in')}><select value={edit.accountId ?? ''} onChange={(e) => setEdit({ ...edit, accountId: e.target.value ? Number(e.target.value) : null })}><option value="">{t('Only in ChatLook')}</option>{books.map((a) => <option key={a.id} value={a.id}>{a.email}</option>)}</select></Field>}
    </Dialog>
  );
}

const about = (c: Contact) => [c.jobTitle, c.company !== c.name && c.company].filter(Boolean).join(', ');

/** What there was last with this person, and what comes next. */
/** Who wrote a message: what is known about them, without leaving the message. */
export function PersonDialog({ person, onClose }: { person: Address; onClose: () => void }) {
  const { boot, compose } = useApp();
  const all = useGet<Contact[]>('contacts', '/contacts').data, c = all?.find((x) => x.email.toLowerCase() === person.address.toLowerCase());
  const [edit, setEdit] = useState<Edited | null>(null), account = mainAccount(boot);
  if (edit) return <ContactDialog value={edit} onClose={() => setEdit(null)} />;
  return <Dialog title={nameOf(person)} face={<Avatar {...person} />} onClose={onClose} footer={<>{all && <Button onClick={() => setEdit(c ?? { ...EMPTY, accountId: boot.accounts.find((a) => a.capabilities.contacts)?.id ?? null, name: person.name, email: person.address, id: null })}>{c ? t('Edit contact') : t('Add to contacts')}</Button>}<Button kind="main" icon={<Mail size={16} />} onClick={() => { onClose(); compose({ ...emptyMail(account.id, account.signature), to: [person] }); }}>{t('Write email')}</Button></>}>
    <div className="card-view plain" onClick={(e) => { if ((e.target as Element).closest('.shared button, .refs button')) onClose(); }}>
      <dl className="facts">{([[Mail, t('Email'), person.address], [Phone, t('Phone'), c?.phone], [Building2, t('Company'), c && about(c)], [Cake, t('Birthday'), birthday(c?.birthday)]] as const).filter(([, , v]) => v).map(([Icon, l, v]) => <div key={l}><Icon size={17} /><dt>{l}</dt><dd dir="auto">{v}</dd></div>)}</dl>
      <Overview email={person.address} />
      <Shared email={person.address} />
    </div>
  </Dialog>;
}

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
