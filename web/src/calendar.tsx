import { AlignLeft, Bell, ChevronLeft, ChevronRight, Clock, Download, MapPin, Pencil, Plus, Upload, Users } from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { locale, msg, t } from '../../shared/i18n.ts';
import type { Address, AttendeeStatus, Availability, Bootstrap, Calendar, CalendarOccurrence, EventInput, EventScope } from '../../shared/types.ts';
import { api, endOf, isoDay, isoLocal, refresh, startOf, time, useGet } from './api.ts';
import { useApp } from './app.tsx';
import { CalendarSide, addDays, midnight, monday, monthDays } from './calendar-side.tsx';
import { People } from './compose.tsx';
import { Button, Check, Dialog, Failed, Field, IconButton, useUi } from './ui.tsx';

type View = 'day' | 'work' | 'week' | 'month';
const HOUR_PX = 48, DAY = 86_400_000;
const TZ = Intl.DateTimeFormat().resolvedOptions().timeZone;
const covers = (e: CalendarOccurrence, d: Date) => startOf(e) < addDays(d, 1) && endOf(e) > d;
function isoWeek(d: Date): number {
  const t = new Date(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()));
  t.setUTCDate(t.getUTCDate() + 4 - (t.getUTCDay() || 7));
  return Math.ceil(((t.getTime() - Date.UTC(t.getUTCFullYear(), 0, 1)) / DAY + 1) / 7);
}

interface Editing { event: EventInput; from: CalendarOccurrence | null }

export default function CalendarPage() {
  const { boot, detail } = useApp();
  const ui = useUi();
  const [view, setView] = useState<View>(() => (innerWidth < 760 ? 'day' : (localStorage.getItem('calendarView') as View | null) ?? 'week'));
  const [day, setDay] = useState(() => midnight(new Date()));
  const [editing, setEditing] = useState<Editing | null>(null);
  const [own, setOwn] = useState<Partial<Calendar> | null>(null);
  const file = useRef<HTMLInputElement>(null);
  useEffect(() => { localStorage.setItem('calendarView', view); }, [view]);

  const days = useMemo(() => {
    if (view === 'day') return [day];
    if (view === 'month') return monthDays(day);
    return Array.from({ length: view === 'work' ? 5 : 7 }, (_, i) => addDays(monday(day), i));
  }, [view, day]);
  const from = days[0]!.getTime() - DAY, to = addDays(days.at(-1)!, 2).getTime();
  const { data, error, refetch } = useGet<CalendarOccurrence[]>('calendar', `/calendar?from=${from}&to=${to}`), all = data ?? [];
  const { calendars } = boot;
  const events = all;
  const colorOf = (id: number | null) => calendars.find((c) => c.id === id)?.color || `var(--cal-${(Math.max(0, calendars.findIndex((c) => c.id === id)) % 5) + 1})`;
  const show = async (c: Calendar, visible: boolean) => { await ui.attempt(api('PATCH', `/calendars/${c.id}`, { visible })); refresh('boot', 'calendar'); };

  const move = (n: number) => setDay(view === 'month' ? new Date(day.getFullYear(), day.getMonth() + n, 1) : addDays(day, view === 'day' ? n : 7 * n));
  const create = (at: Date, allDay = false) => {
    const end = new Date(at.getTime() + 30 * 60_000);
    setEditing({ from: null, event: { ...targetOf(defaultCalendar(boot)), title: '', location: '', description: '', start: allDay ? isoDay(at) : isoLocal(at), end: allDay ? isoDay(addDays(at, 1)) : isoLocal(end), tz: TZ, allDay, rrule: null, reminderMinutes: allDay ? null : 15, showAs: 'busy', attendees: [] } });
  };
  const fresh = () => create(day.getTime() === midnight(new Date()).getTime() ? next() : new Date(day.getTime() + 9 * 3_600_000));
  // From the search in the title bar; the address goes back so that it works a second time.
  useEffect(() => { if (detail === 'new') { location.replace('#/calendar'); fresh(); } /* eslint-disable-next-line */ }, [detail]);
  const edit = (e: CalendarOccurrence) => setEditing({ from: e, event: { accountId: e.accountId, calendarId: e.calendarId, title: e.title, location: e.location, description: e.description, start: e.allDay ? isoDay(startOf(e)) : isoLocal(new Date(e.start)), end: e.allDay ? isoDay(endOf(e)) : isoLocal(new Date(e.end)), tz: TZ, allDay: e.allDay, rrule: e.rrule, reminderMinutes: e.reminderMinutes, showAs: e.showAs, attendees: e.attendees.map(({ name, address }) => ({ name, address })) } });
  const next = () => { const d = new Date(); d.setMinutes(d.getMinutes() < 30 ? 30 : 60, 0, 0); return d; };

  const head = view === 'month' ? day.toLocaleDateString(locale(), { month: 'long', year: 'numeric' }) : view === 'day' ? day.toLocaleDateString(locale(), { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' })
    : new Intl.DateTimeFormat(locale(), { day: 'numeric', month: 'long', year: 'numeric' }).formatRange(days[0]!, days.at(-1)!);
  return (
    <main className="page calendar">
      <CalendarSide days={days} day={day} color={(e) => colorOf(e.calendarId)} onOpen={edit} onNew={fresh} onDay={(d) => { setDay(d); if (view === 'month') setView('day'); }} />
      <header className="page-head">
        <Button kind="main" icon={<Plus size={16} />} onClick={fresh}>{t('New event')}</Button>
        <Button onClick={() => setDay(midnight(new Date()))}>{t('Today')}</Button>
        <div className="pair"><IconButton label={t('Back')} onClick={() => move(-1)}><ChevronLeft size={19} /></IconButton><IconButton label={t('Continue')} onClick={() => move(1)}><ChevronRight size={19} /></IconButton></div>
        <h1>{head}{view !== 'month' && <small>{t('Week {n}', { n: isoWeek(days[0]!) })}</small>}</h1>
        <div className="tools push"><div className="segments" role="group" aria-label={t('View mode')}>{([['day', t('Day')], ['work', t('Work week')], ['week', t('Week')], ['month', t('Month')]] as const).map(([v, l]) => <button key={v} type="button" aria-pressed={view === v} onClick={() => setView(v)}>{l}</button>)}</div>
        <IconButton label={t('Import ICS file')} onClick={() => file.current?.click()}><Upload size={17} /></IconButton>
        <a className="icon-btn" href="/api/calendar.ics" download aria-label={t('Export as ICS')} title={t('Export as ICS')}><Download size={17} /></a></div>
        <input ref={file} type="file" accept=".ics,text/calendar" hidden onChange={async (e) => { const f = e.target.files?.[0]; e.target.value = ''; if (!f) return; const r = await ui.attempt(f.text().then((ics) => api<{ imported: number }>('POST', '/calendar/import', { ics }))); if (r) ui.toast(t('Events imported: {n}', { n: r.imported })); }} />
      </header>
      <div className="legend">
        {calendars.length > 1 && calendars.map((c) => <span key={c.id}><label style={{ '--c': colorOf(c.id) } as React.CSSProperties}><input type="checkbox" checked={c.visible} onChange={() => void show(c, !c.visible)} /><bdi>{nameOf(c, boot)}</bdi></label>
          {!c.accountId && !c.main && <IconButton label={t('Edit {name}', { name: c.name })} onClick={() => setOwn(c)}><Pencil size={13} /></IconButton>}</span>)}
        <button type="button" className="text-btn" onClick={() => setOwn({ name: '', color: '#3f58a8' })}>{t('New calendar')}</button>
      </div>
      {error && !data ? <Failed error={error} refetch={refetch} /> : view === 'month' ? <Month days={days} month={day.getMonth()} events={events} color={colorOf} onOpen={edit} onCreate={(d) => create(new Date(d.getTime() + 9 * 3_600_000))} onDay={(d) => { setDay(d); setView('day'); }} />
        : <Grid days={days} events={events} color={colorOf} onOpen={edit} onCreate={create} onDay={(d) => { setDay(d); setView('day'); }} />}
      {editing && <EventDialog editing={editing} onClose={() => setEditing(null)} />}
      {own && <CalendarDialog value={own} onClose={() => setOwn(null)} />}
    </main>
  );
}

interface ViewProps { days: Date[]; events: CalendarOccurrence[]; color: (id: number | null) => string; onOpen: (e: CalendarOccurrence) => void; onDay: (d: Date) => void }
const isToday = (d: Date) => d.toDateString() === new Date().toDateString();

function Month({ days, month, events, color, onOpen, onCreate, onDay }: ViewProps & { month: number; onCreate: (d: Date) => void }) {
  return (
    <div className="month">
      {days.slice(0, 7).map((d) => <div key={d.getDay()} className="month-head">{d.toLocaleDateString(locale(), { weekday: 'short' })}</div>)}
      {days.map((d) => {
        const list = events.filter((e) => covers(e, d)).sort((a, b) => Number(b.allDay) - Number(a.allDay) || a.start - b.start);
        return (
          <div key={d.getTime()} className={`month-day${d.getMonth() === month ? '' : ' other'}${isToday(d) ? ' today' : ''}`} onDoubleClick={() => onCreate(d)}>
            <button type="button" className="day-number" onClick={() => onDay(d)} aria-label={d.toLocaleDateString(locale(), { dateStyle: 'full' })}>{d.getDate()}</button>
            {list.slice(0, 3).map((e) => <button key={e.key} type="button" className={`month-event${e.allDay ? ' full' : ''}${e.myStatus === 'declined' ? ' declined' : ''}`} style={{ '--c': color(e.calendarId) } as React.CSSProperties} title={e.allDay ? undefined : `${time(e.start)} ${e.title}`} onClick={() => onOpen(e)}><span dir="auto">{e.title || t('(No title)')}</span>{!e.allDay && <time>{time(e.start)}</time>}</button>)}
            {list.length > 3 && <button type="button" className="month-more" onClick={() => onDay(d)}>{t('{n} more', { n: list.length - 3 })}</button>}
          </div>
        );
      })}
    </div>
  );
}

/** Places overlapping events side by side. */
function layout(list: CalendarOccurrence[], day: Date) {
  const from = day.getTime(), minutes = (t: number) => { const d = new Date(Math.min(Math.max(t, from), addDays(day, 1).getTime() - 1)); return d.getHours() * 60 + d.getMinutes() + (t >= addDays(day, 1).getTime() ? 1 : 0); };
  const boxes = list.map((e) => ({ e, a: minutes(e.start), b: Math.max(minutes(e.end), minutes(e.start) + 24), col: 0, cols: 1 })).sort((x, y) => x.a - y.a || y.b - x.b);
  let cluster: typeof boxes = [], end = -1;
  const close = () => { const cols = Math.max(1, ...cluster.map((c) => c.col + 1)); cluster.forEach((c) => { c.cols = cols; }); cluster = []; };
  for (const box of boxes) {
    if (box.a >= end) close();
    while (cluster.some((c) => c.col === box.col && c.b > box.a)) box.col++;
    cluster.push(box); end = Math.max(cluster.length === 1 ? 0 : end, box.b);
  }
  close();
  return boxes;
}

function Grid({ days, events, color, onOpen, onCreate, onDay }: ViewProps & { onCreate: (d: Date, allDay?: boolean) => void }) {
  const scroll = useRef<HTMLDivElement>(null);
  const [now, setNow] = useState(new Date());
  const hour = now.getHours() + now.getMinutes() / 60, withToday = days.some(isToday);
  // A week starts in the morning; today on its own starts so that the current time is in view.
  useEffect(() => {
    const box = scroll.current!, seen = box.clientHeight / HOUR_PX;
    box.scrollTo(0, HOUR_PX * (days.length === 1 && withToday ? Math.min(Math.max(7.5, hour - seen * .7), Math.max(0, hour - 1)) : 7.5));
    /* eslint-disable-next-line */
  }, [days.length === 1]);
  useEffect(() => { const timer = setInterval(() => setNow(new Date()), 60_000); return () => clearInterval(timer); }, []);
  const cols = { gridTemplateColumns: `64px repeat(${days.length}, minmax(0, 1fr))` };
  const isFull = (e: CalendarOccurrence) => e.allDay || e.end - e.start >= DAY;
  return (
    <div className="grid-wrap">
      <div className="grid-head" style={cols}>
        <span />
        {days.map((d) => <button key={d.getTime()} type="button" className={isToday(d) ? 'today' : ''} onClick={() => onDay(d)}><span>{d.toLocaleDateString(locale(), { weekday: 'short' })}</span><b>{d.getDate()}</b></button>)}
        <span className="axis">{t('all day')}</span>
        {days.map((d) => <div key={d.getTime()} className="full-day" onClick={(e) => { if (e.target === e.currentTarget) onCreate(d, true); }}>{events.filter((e) => isFull(e) && covers(e, d)).map((e) => <button key={e.key} type="button" dir="auto" className="month-event full" style={{ '--c': color(e.calendarId) } as React.CSSProperties} onClick={() => onOpen(e)}>{e.title || t('(No title)')}</button>)}</div>)}
      </div>
      <div className="grid-scroll" ref={scroll}>
        <div className="grid" style={{ ...cols, height: 24 * HOUR_PX }}>
          <div className="hours">{Array.from({ length: 23 }, (_, i) => <span key={i} hidden={withToday && Math.abs(hour - i - 1) < .4} style={{ top: (i + 1) * HOUR_PX }}>{time(new Date(2026, 0, 1, i + 1).getTime())}</span>)}{withToday && <b style={{ top: hour * HOUR_PX }}>{time(now.getTime())}</b>}</div>
          {days.map((d) => (
            <div key={d.getTime()} className={`column${[0, 6].includes(d.getDay()) ? ' weekend' : ''}${isToday(d) ? ' today' : ''}`} onClick={(e) => {
              if (e.target !== e.currentTarget) return;
              const m = Math.floor((e.clientY - e.currentTarget.getBoundingClientRect().top) / HOUR_PX * 2) * 30, at = new Date(d);
              at.setHours(0, m); onCreate(at);
            }}>
              {isToday(d) && <i className="now" style={{ top: hour * HOUR_PX }} />}
              {layout(events.filter((e) => !isFull(e) && covers(e, d)), d).map(({ e, a, b, col, cols: n }) => (
                <button key={e.key} type="button" className={`event ${e.showAs}${e.myStatus === 'declined' ? ' declined' : ''}${e.myStatus === 'needs-action' ? ' open-invite' : ''}${b - a < 45 ? ' short' : b - a < 75 ? ' tight' : ''}${e.end < now.getTime() ? ' past' : ''}`} onClick={() => onOpen(e)}
                  style={{ '--c': color(e.calendarId), top: a / 60 * HOUR_PX, height: (b - a) / 60 * HOUR_PX - 2, insetInlineStart: `${col / n * 100}%`, width: `calc(${100 / n}% - 4px)` } as React.CSSProperties}>
                  <b><bdi>{e.title || t('(No title)')}</bdi></b><span>{time(e.start)}{e.location && <>, <bdi>{e.location}</bdi></>}</span></button>
              ))}
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}

const REPEAT = (start: string): [string, string][] => {
  const d = new Date(start), by = ['SU', 'MO', 'TU', 'WE', 'TH', 'FR', 'SA'][d.getDay()]!;
  const weekday = d.toLocaleDateString(locale(), { weekday: 'long' }), nth = Math.ceil(d.getDate() / 7);
  const monthly = [t('Monthly on the first {weekday}', { weekday }), t('Monthly on the second {weekday}', { weekday }), t('Monthly on the third {weekday}', { weekday }), t('Monthly on the fourth {weekday}', { weekday })][nth - 1];
  return [['', t('Never')], ['FREQ=DAILY', t('Daily')], ['FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR', t('Every weekday')], [`FREQ=WEEKLY;BYDAY=${by}`, t('Every {weekday}', { weekday })], [`FREQ=WEEKLY;INTERVAL=2;BYDAY=${by}`, t('Every two weeks')],
    [`FREQ=MONTHLY;BYMONTHDAY=${d.getDate()}`, t('Monthly on day {n}', { n: d.getDate() })], ...(monthly ? [[`FREQ=MONTHLY;BYDAY=${nth}${by}`, monthly] as [string, string]] : []), [`FREQ=YEARLY;BYMONTH=${d.getMonth() + 1};BYMONTHDAY=${d.getDate()}`, t('Yearly')]];
};
const ANSWER: Record<AttendeeStatus, string> = { accepted: msg('accepted'), tentative: msg('tentative'), declined: msg('declined'), 'needs-action': msg('no answer') };

/** The main calendar of an account is named after it; others say where they are if that is not obvious. */
const nameOf = (c: Calendar, boot: Bootstrap) => {
  const email = boot.accounts.find((a) => a.id === c.accountId)?.email;
  return !email ? c.name : c.main ? email : boot.accounts.length > 1 ? `${c.name} (${email})` : c.name;
};
const targetOf = (c: Calendar) => ({ accountId: c.accountId, calendarId: c.id });
const defaultCalendar = (boot: Bootstrap) => boot.calendars.find((c) => c.accountId && c.main && c.writable && !boot.accounts.find((a) => a.id === c.accountId)?.shared) ?? boot.calendars[0]!;

function CalendarDialog({ value, onClose }: { value: Partial<Calendar>; onClose: () => void }) {
  const ui = useUi();
  const [name, setName] = useState(value.name ?? ''), [color, setColor] = useState(value.color || '#3f58a8');
  const done = (ok: unknown) => { if (ok) { refresh('boot', 'calendar'); onClose(); } };
  return (
    <Dialog title={value.id ? t('Edit calendar') : t('New calendar')} onClose={onClose} footer={<>
      {value.id && <Button kind="danger" onClick={async () => { if (confirm(t('Delete the calendar “{name}” with all its events?', { name: value.name! }))) done(await ui.attempt(api('DELETE', `/calendars/${value.id}`), t('Calendar deleted'))); }}>{t('Delete')}</Button>}
      <Button kind="main" disabled={!name.trim()} onClick={async () => done(await ui.attempt(api(value.id ? 'PATCH' : 'POST', `/calendars${value.id ? `/${value.id}` : ''}`, { name: name.trim(), color }), t('Saved')))}>{t('Save')}</Button></>}>
      <Field label={t('Name')}><input value={name} autoFocus onChange={(e) => setName(e.target.value)} /></Field>
      <Field label={t('Color')}><input type="color" value={color} onChange={(e) => setColor(e.target.value)} /></Field>
      <p className="soft">{t('This calendar is only on this computer. Calendars of your accounts appear by themselves.')}</p>
    </Dialog>
  );
}

/** Who has time, and when everybody does. */
function Times({ event, eventId, accountId, onPick }: { event: EventInput; eventId: number | null; accountId: number | null; onPick: (start: number, end: number) => void }) {
  const [found, setFound] = useState<Availability | null>(null);
  const start = new Date(event.start).getTime(), minutes = Math.round((new Date(event.end).getTime() - start) / 60_000), addresses = event.attendees.map((a) => a.address).join(' ');
  useEffect(() => {
    let current = true;
    if (!(minutes > 0 && minutes <= 1440)) { setFound(null); return; }
    const timer = setTimeout(() => void api<Availability>('POST', '/calendar/availability', { accountId, addresses: addresses.split(' '), start, minutes, tz: TZ, eventId }).then((r) => { if (current) setFound(r); }, () => { if (current) setFound(null); }), 500);
    return () => { current = false; clearTimeout(timer); };
  }, [accountId, addresses, start, minutes, eventId]);
  if (!found) return null;
  const day = (ms: number) => new Date(ms).toLocaleDateString(locale(), { weekday: 'short', day: 'numeric', month: 'short' });
  const name = (address: string) => event.attendees.find((a) => a.address === address)?.name || address || t('You');
  return (
    <div className="times">
      <ul>{found.people.map((p) => <li key={p.address} className={p.busy === null ? 'unknown' : p.busy ? 'busy' : 'free'}><bdi>{name(p.address)}</bdi>: {p.busy === null ? t('not known') : p.busy ? t('busy') : t('free')}</li>)}</ul>
      {found.slots.length > 0 && <><span>{found.people.some((p) => p.busy === null) ? t('Free, as far as known:') : t('Everyone is free:')}</span>
        <div>{found.slots.map((s) => <button key={s.start} type="button" aria-pressed={s.start === start} onClick={() => onPick(s.start, s.end)}>{day(s.start)}, {time(s.start)}</button>)}</div></>}
    </div>
  );
}

/** The form for a new event, filled in with what a mail says. */
export function NewEvent({ title, location, start, end, allDay, onSaved, onClose }: { title: string; location: string; start: string; end: string; allDay: boolean; onSaved: () => void; onClose: () => void }) {
  const { boot } = useApp();
  const [editing] = useState<Editing>({ from: null, event: { ...targetOf(defaultCalendar(boot)), title, location, description: '', start, end, tz: TZ, allDay, rrule: null, reminderMinutes: allDay ? null : 15, showAs: 'busy', attendees: [] } });
  return <EventDialog editing={editing} onClose={onClose} onSaved={onSaved} />;
}

function EventDialog({ editing, onClose, onSaved }: { editing: Editing; onClose: () => void; onSaved?: () => void }) {
  const { boot } = useApp();
  const ui = useUi();
  const { from } = editing;
  const [e, setE] = useState(editing.event);
  const [scope, setScope] = useState<EventScope>('occurrence');
  const calendar = boot.calendars.find((c) => c.id === e.calendarId), writable = boot.calendars.filter((c) => c.writable);
  const [sendFrom, setSendFrom] = useState((boot.accounts.find((a) => !a.capabilities.calendar) ?? boot.accounts[0])?.id ?? null);
  const [busy, setBusy] = useState(false);
  const [until, setUntil] = useState(() => { const u = /UNTIL=(\d{4})(\d{2})(\d{2})/.exec(editing.event.rrule ?? ''); return u ? `${u[1]}-${u[2]}-${u[3]}` : ''; });
  const set = (p: Partial<EventInput>) => setE((x) => ({ ...x, ...p }));
  const invited = !!from && !from.isOrganizer && from.attendees.length > 0, foreign = invited || (!!from && calendar?.writable === false);
  const base = (e.rrule ?? '').replace(/;?UNTIL=[^;]+/, '');
  const choices = REPEAT(e.start);
  const single = !!from?.recurring && scope === 'occurrence';
  const shift = (start: string) => { const d = new Date(e.end).getTime() - new Date(e.start).getTime(), n = new Date(new Date(start).getTime() + Math.max(d, 0)); set({ start, end: e.allDay ? isoDay(n) : isoLocal(n) }); };
  const lastDay = e.allDay ? isoDay(addDays(new Date(`${e.end}T00:00:00`), -1)) : '';

  const save = async () => {
    setBusy(true);
    // The whole last day counts, in the user's time zone.
    const end = until && base ? `;UNTIL=${e.allDay ? until.replaceAll('-', '') : new Date(`${until}T23:59:59`).toISOString().replace(/[-:]|\.\d{3}/g, '')}` : '';
    const event = { ...e, rrule: base && !single ? base + end : null };
    const ok = await ui.attempt(from ? api('PUT', `/calendar/${from.eventId}`, { event, scope: from.recurring ? scope : 'series', occurrenceStart: from.start }) : api('POST', '/calendar', { event, sendFrom: calendar?.accountId ? null : sendFrom }), e.attendees.length ? t('Saved, invitations are being sent') : t('Saved'));
    setBusy(false);
    if (ok) { refresh('calendar'); onSaved?.(); onClose(); }
  };
  const remove = async () => {
    if (from!.attendees.length && !foreign && !confirm(t('Delete the event and cancel it for all attendees?'))) return;
    if (await ui.attempt(api('POST', `/calendar/${from!.eventId}/delete`, { scope: from!.recurring ? scope : 'series', occurrenceStart: from!.start }), t('Event deleted'))) { refresh('calendar'); onClose(); }
  };
  return (
    <Dialog title={from ? t('Event') : t('New event')} onClose={onClose} footer={<>
      {from && <Button kind="danger" onClick={() => void remove()}>{from.recurring ? (scope === 'series' ? t('Delete series') : t('Delete this event')) : t('Delete')}</Button>}
      {!foreign && <Button kind="main" disabled={busy} onClick={() => void save()}>{t('Save')}</Button>}</>}>
      {from?.recurring && <div className="segments"><button type="button" aria-pressed={scope === 'occurrence'} onClick={() => setScope('occurrence')}>{t('Only this event')}</button><button type="button" aria-pressed={scope === 'series'} onClick={() => setScope('series')}>{t('Whole series')}</button></div>}
      {foreign && !invited && <p className="notice">{t('This calendar can only be read.')}</p>}
      {invited && <p className="notice">{t('This event belongs to {name}. Only they can change it.', { name: from.organizer?.name || from.organizer?.address || t('the organizer') })}</p>}
      <fieldset disabled={foreign}>
        <input className="headline" value={e.title} autoFocus={!from} placeholder={t('Title')} aria-label={t('Title')} dir="auto" onChange={(x) => set({ title: x.target.value })} />
        <div className="with-icon"><Clock size={18} /><div>
        <Check label={t('All day')} checked={e.allDay} onChange={(allDay) => set(allDay ? { allDay, start: e.start.slice(0, 10), end: isoDay(addDays(new Date(`${e.end.slice(0, 10)}T00:00:00`), 1)), reminderMinutes: null } : { allDay, start: `${e.start}T09:00`, end: `${lastDay}T10:00`, reminderMinutes: 15 })} />
        <div className="two">
          <Field label={t('Start')}><input type={e.allDay ? 'date' : 'datetime-local'} value={e.start} required onChange={(x) => { if (x.target.value) shift(x.target.value); }} /></Field>
          <Field label={t('End')}><input type={e.allDay ? 'date' : 'datetime-local'} value={e.allDay ? lastDay : e.end} required onChange={(x) => { if (x.target.value) set({ end: e.allDay ? isoDay(addDays(new Date(`${x.target.value}T00:00:00`), 1)) : x.target.value }); }} /></Field>
        </div></div></div>
        <div className="with-icon"><MapPin size={18} /><input value={e.location} placeholder={t('Location')} aria-label={t('Location')} dir="auto" onChange={(x) => set({ location: x.target.value })} /></div>
        <div className="with-icon field"><Users size={18} /><People label={t('Attendees')} placeholder={t('Attendees')} value={e.attendees} onChange={(attendees: Address[]) => set({ attendees })} /></div>
        {!foreign && !e.allDay && e.attendees.length > 0 && <Times event={e} eventId={from && !from.recurring ? from.eventId : null} accountId={calendar?.accountId ?? boot.accounts.find((a) => a.capabilities.calendar || a.dav?.calendarUrl)?.id ?? null} onPick={(a, b) => set({ start: isoLocal(new Date(a)), end: isoLocal(new Date(b)) })} />}
        {from && from.attendees.length > 0 && <p className="answers"><Users size={14} />{from.attendees.map((a) => `${a.name || a.address}: ${t(ANSWER[a.status])}`).join(', ')}</p>}
        {!from && !calendar?.accountId && e.attendees.length > 0 && boot.accounts.length > 1 && <Field label={t('Send invitation from')}><select value={sendFrom ?? ''} onChange={(x) => setSendFrom(Number(x.target.value))}>{boot.accounts.map((a) => <option key={a.id} value={a.id}>{a.email}</option>)}</select></Field>}
        <div className="with-icon"><Bell size={18} /><div className="two">
          {!single && <Field label={t('Repeat')}><select value={base} onChange={(x) => set({ rrule: x.target.value || null })}>{choices.map(([v, l]) => <option key={l} value={v}>{l}</option>)}{base && !choices.some(([v]) => v === base) && <option value={base}>{t('Custom rule')}</option>}</select></Field>}
          {!single && base && <Field label={t('Ends on')}><input type="date" value={until} onChange={(x) => setUntil(x.target.value)} /></Field>}
          <Field label={t('Reminder')}><select value={e.reminderMinutes ?? ''} onChange={(x) => set({ reminderMinutes: x.target.value === '' ? null : Number(x.target.value) })}><option value="">{t('None')}</option>{([[0, t('At the start')], [5, t('5 minutes before')], [15, t('15 minutes before')], [30, t('30 minutes before')], [60, t('1 hour before')], [1440, t('1 day before')], [10080, t('1 week before')]] as const).map(([v, l]) => <option key={v} value={v}>{l}</option>)}{e.reminderMinutes !== null && ![0, 5, 15, 30, 60, 1440, 10080].includes(e.reminderMinutes) && <option value={e.reminderMinutes}>{t('{n} minutes before', { n: e.reminderMinutes })}</option>}</select></Field>
          <Field label={t('Show as')}><select value={e.showAs} onChange={(x) => set({ showAs: x.target.value as EventInput['showAs'] })}><option value="busy">{t('Busy')}</option><option value="tentative">{t('Tentative')}</option><option value="free">{t('Free')}</option><option value="oof">{t('Away')}</option></select></Field>
          {!from && writable.length > 1 && <Field label={t('Calendar')}><select value={e.calendarId ?? ''} onChange={(x) => set(targetOf(writable.find((c) => c.id === Number(x.target.value))!))}>{writable.map((c) => <option key={c.id} value={c.id}>{nameOf(c, boot)}</option>)}</select></Field>}
        </div></div>
        <div className="with-icon"><AlignLeft size={18} /><textarea rows={3} value={e.description} placeholder={t('Notes')} aria-label={t('Notes')} dir="auto" onChange={(x) => set({ description: x.target.value })} /></div>
      </fieldset>
    </Dialog>
  );
}
