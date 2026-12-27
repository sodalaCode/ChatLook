import { useState } from 'react';
import { locale, t } from '../../shared/i18n.ts';
import type { EventInput, MessageFull } from '../../shared/types.ts';
import { answer, isoLocal } from './api.ts';
import { useApp } from './app.tsx';
import { Times } from './calendar.tsx';
import { Button, Dialog, Field } from './ui.tsx';

/** For an invitation that comes at a bad time: choose another one, then the reply opens in the editor. Nothing is sent by itself. */
export function ProposeTime({ message }: { message: MessageFull }) {
  const { boot, compose } = useApp();
  const i = message.invite!, minutes = Math.min(Math.max(Math.round((i.end - i.start) / 60_000), 15), 1440);
  const [open, setOpen] = useState(false);
  const [start, setStart] = useState(() => isoLocal(new Date(i.start)));
  if (i.allDay || i.method !== 'REQUEST') return null;
  const from = new Date(start).getTime(), end = from + minutes * 60_000;
  const event: EventInput = { accountId: null, title: i.title, location: '', description: '', start, end: Number.isNaN(end) ? start : isoLocal(new Date(end)), tz: '', allDay: false, rrule: null, reminderMinutes: null, showAs: 'busy', attendees: i.organizer ? [i.organizer] : [] };
  const account = boot.accounts.find((a) => a.id === message.accountId), server = account && (account.capabilities.calendar || account.dav?.calendarUrl) ? account.id : null;
  const write = () => {
    // With the time zone, because the organizer may be elsewhere.
    const when = new Intl.DateTimeFormat(locale(), { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric', hour: 'numeric', minute: '2-digit', timeZoneName: 'short' }).format(from);
    compose(answer(message, 'reply', boot, t('The suggested time does not suit me. Would {time} work for you instead?', { time: when })));
    setOpen(false);
  };
  return <>
    <Button onClick={() => setOpen(true)}>{t('Propose another time')}</Button>
    {open && <Dialog title={t('Propose another time')} onClose={() => setOpen(false)} footer={<Button kind="main" disabled={Number.isNaN(from) || from < Date.now()} onClick={write}>{t('Write reply')}</Button>}>
      <Field label={t('Start')}><input type="datetime-local" value={start} autoFocus onChange={(e) => setStart(e.target.value)} /></Field>
      <Times event={event} eventId={null} accountId={server} onPick={(at) => setStart(isoLocal(new Date(at)))} />
      <p className="soft">{t('The reply opens in the editor. It is only sent when you send it.')}</p>
    </Dialog>}
  </>;
}
