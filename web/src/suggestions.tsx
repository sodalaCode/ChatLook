import { CalendarPlus, FolderInput, ListPlus, UserPlus, X } from 'lucide-react';
import { lazy, Suspense, useState } from 'react';
import { locale, t } from '../../shared/i18n.ts';
import type { Suggestion } from '../../shared/types.ts';
import { api, isoDay, isoLocal, refresh } from './api.ts';
import { useApp } from './app.tsx';
import { useUi } from './ui.tsx';

const NewEvent = lazy(() => import('./calendar.tsx').then((m) => ({ default: m.NewEvent })));
const ContactDialog = lazy(() => import('./contacts.tsx').then((m) => ({ default: m.ContactDialog })));
const ICONS = { event: CalendarPlus, task: ListPlus, contact: UserPlus, folder: FolderInput };

const day = (s: string) => new Date(`${s.slice(0, 10)}T00:00:00`).toLocaleDateString(locale(), { weekday: 'short', day: 'numeric', month: 'short' });
const clock = (s: string) => (s.length > 10 ? `, ${new Date(s).toLocaleTimeString(locale(), { timeStyle: 'short' })}` : '');
function label(s: Suggestion): string {
  if (s.kind === 'event') return `${s.title}, ${day(s.start)}${clock(s.start)}`;
  if (s.kind === 'task') return s.due ? t('{title}, by {date}', { title: s.title, date: day(s.due) }) : s.title;
  if (s.kind === 'contact') return t('Save {name} as a contact', { name: s.name });
  return t('Move to “{folder}”', { folder: s.path });
}

/** What the mail suggests. A click opens the filled-in form or does the one step named on the button; nothing happens by itself. */
export function Suggestions({ list, onMoved }: { list: Suggestion[]; onMoved?: () => void }) {
  const { boot } = useApp();
  const ui = useUi();
  const [open, setOpen] = useState<Suggestion | null>(null);
  const close = async (s: Suggestion, state: 'done' | 'dismissed') => { await ui.attempt(api('POST', `/suggestions/${s.id}`, { state })); refresh('thread', 'today'); };
  const done = () => { if (open) void close(open, 'done'); };
  const take = async (s: Suggestion) => {
    if (s.kind === 'event' || s.kind === 'contact') return setOpen(s);
    if (s.kind === 'task') {
      const accountId = boot.accounts.find((a) => a.capabilities.tasks)?.id ?? null;
      if (await ui.attempt(api('POST', '/tasks', { accountId, title: s.title, notes: '', due: s.due, priority: 'normal', done: false, messageId: s.messageId }), t('Task added'))) { refresh('tasks'); await close(s, 'done'); }
      return;
    }
    await close(s, 'done');
    if (await ui.attempt(api('POST', '/messages/actions', { ids: [s.messageId], action: { type: 'move', folderId: s.folderId } }), t('Moved to “{folder}”', { folder: s.path }))) { refresh('list', 'boot', 'thread'); onMoved?.(); }
  };
  if (!list.length && !open) return null;
  return (
    <>
      <ul className="hints" aria-label={t('Suggestions')}>{list.map((s) => {
        const Icon = ICONS[s.kind];
        return <li key={s.id}><button type="button" onClick={() => void take(s)}><Icon size={15} /><span dir="auto">{label(s)}</span></button><button type="button" className="drop" aria-label={t('Not needed: {what}', { what: label(s) })} title={t('Not needed')} onClick={() => void close(s, 'dismissed')}><X size={13} /></button></li>;
      })}</ul>
      <Suspense>
        {open?.kind === 'event' && <NewEvent title={open.title} location={open.location} allDay={open.start.length === 10} start={open.start}
          end={open.end ? (open.start.length === 10 ? isoDay(new Date(new Date(`${open.end}T12:00:00`).getTime() + 86_400_000)) : open.end) : open.start.length === 10 ? isoDay(new Date(new Date(`${open.start}T12:00:00`).getTime() + 86_400_000)) : isoLocal(new Date(new Date(open.start).getTime() + 3_600_000))}
          onSaved={done} onClose={() => setOpen(null)} />}
        {open?.kind === 'contact' && <ContactDialog value={{ id: null, accountId: boot.accounts.find((a) => a.capabilities.contacts)?.id ?? null, name: open.name, email: open.email, phone: open.phone, company: open.company, jobTitle: open.jobTitle, address: open.address, notes: '' }} onSaved={done} onClose={() => setOpen(null)} />}
      </Suspense>
    </>
  );
}
