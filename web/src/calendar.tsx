import { ChevronLeft, ChevronRight, Download, Plus, Upload, Users } from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { locale, msg, t } from '../../shared/i18n.ts';
import type { Address, AttendeeStatus, Bootstrap, CalendarOccurrence, EventInput, EventScope } from '../../shared/types.ts';
import { api, isoDay, isoLocal, refresh, time, useGet } from './api.ts';
import { useApp } from './app.tsx';
import { People } from './compose.tsx';
import { Button, Check, Dialog, Field, IconButton, useUi } from './ui.tsx';

type View = 'day' | 'work' | 'week' | 'month';
const HOUR_PX = 48, DAY = 86_400_000;
const TZ = Intl.DateTimeFormat().resolvedOptions().timeZone;
const addDays = (d: Date, n: number) => { const x = new Date(d); x.setDate(x.getDate() + n); return x; };
const midnight = (d: Date) => { const x = new Date(d); x.setHours(0, 0, 0, 0); return x; };
const monday = (d: Date) => addDays(midnight(d), -((d.getDay() + 6) % 7));
/** All-day events are stored as UTC days; everything on screen uses local days. */
const startOf = (e: CalendarOccurrence) => (e.allDay ? new Date(`${new Date(e.start).toISOString().slice(0, 10)}T00:00:00`) : new Date(e.start));
const endOf = (e: CalendarOccurrence) => (e.allDay ? new Date(`${new Date(e.end).toISOString().slice(0, 10)}T00:00:00`) : new Date(e.end));
const covers = (e: CalendarOccurrence, d: Date) => startOf(e) < addDays(d, 1) && endOf(e) > d;
function isoWeek(d: Date): number {
  const t = new Date(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()));
  t.setUTCDate(t.getUTCDate() + 4 - (t.getUTCDay() || 7));
  return Math.ceil(((t.getTime() - Date.UTC(t.getUTCFullYear(), 0, 1)) / DAY + 1) / 7);
}

interface Editing { event: EventInput; from: CalendarOccurrence | null }

export default function CalendarPage() {
  const { boot } = useApp();
  const ui = useUi();
  const [view, setView] = useState<View>(() => (innerWidth < 760 ? 'day' : (localStorage.getItem('calendarView') as View | null) ?? 'week'));
  const [day, setDay] = useState(() => midnight(new Date()));
  const [editing, setEditing] = useState<Editing | null>(null);
  const [hidden, setHidden] = useState<Set<number | null>>(new Set());
  const file = useRef<HTMLInputElement>(null);
  useEffect(() => { localStorage.setItem('calendarView', view); }, [view]);

  const days = useMemo(() => {
    if (view === 'day') return [day];
    if (view === 'month') { const first = monday(new Date(day.getFullYear(), day.getMonth(), 1)); return Array.from({ length: 42 }, (_, i) => addDays(first, i)); }
    return Array.from({ length: view === 'work' ? 5 : 7 }, (_, i) => addDays(monday(day), i));
  }, [view, day]);
  const from = days[0]!.getTime() - DAY, to = addDays(days.at(-1)!, 2).getTime();
  const all = useGet<CalendarOccurrence[]>('calendar', `/calendar?from=${from}&to=${to}`).data ?? [];
  const events = all.filter((e) => !hidden.has(e.accountId));
  const calendars = calendarsOf(boot);
  const colorOf = (id: number | null) => `var(--cal-${(calendars.findIndex((c) => c.id === id) % 5) + 1})`;

  const move = (n: number) => setDay(view === 'month' ? new Date(day.getFullYear(), day.getMonth() + n, 1) : addDays(day, view === 'day' ? n : 7 * n));
  const create = (at: Date, allDay = false) => {
    const end = new Date(at.getTime() + 30 * 60_000);
    setEditing({ from: null, event: { accountId: calendars.at(-1)!.id, title: '', location: '', description: '', start: allDay ? isoDay(at) : isoLocal(at), end: allDay ? isoDay(addDays(at, 1)) : isoLocal(end), tz: TZ, allDay, rrule: null, reminderMinutes: allDay ? null : 15, showAs: 'busy', attendees: [] } });
  };
  const edit = (e: CalendarOccurrence) => setEditing({ from: e, event: { accountId: e.accountId, title: e.title, location: e.location, description: e.description, start: e.allDay ? isoDay(startOf(e)) : isoLocal(new Date(e.start)), end: e.allDay ? isoDay(endOf(e)) : isoLocal(new Date(e.end)), tz: TZ, allDay: e.allDay, rrule: e.rrule, reminderMinutes: e.reminderMinutes, showAs: e.showAs, attendees: e.attendees.map(({ name, address }) => ({ name, address })) } });
  const next = () => { const d = new Date(); d.setMinutes(d.getMinutes() < 30 ? 30 : 60, 0, 0); return d; };

  const head = view === 'month' ? day.toLocaleDateString(locale(), { month: 'long', year: 'numeric' }) : view === 'day' ? day.toLocaleDateString(locale(), { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' })
    : new Intl.DateTimeFormat(locale(), { day: 'numeric', month: 'long', year: 'numeric' }).formatRange(days[0]!, days.at(-1)!);
  return (
    <main className="page calendar">
      <header className="page-head">
        <Button kind="main" icon={<Plus size={16} />} onClick={() => create(day.getTime() === midnight(new Date()).getTime() ? next() : new Date(day.getTime() + 9 * 3_600_000))}>{t('New event')}</Button>
        <Button onClick={() => setDay(midnight(new Date()))}>{t('Today')}</Button>
        <div className="pair"><IconButton label={t('Back')} onClick={() => move(-1)}><ChevronLeft size={19} /></IconButton><IconButton label={t('Continue')} onClick={() => move(1)}><ChevronRight size={19} /></IconButton></div>
        <h1>{head}{view !== 'month' && <small>{t('Week {n}', { n: isoWeek(days[0]!) })}</small>}</h1>
        <div className="segments push" role="group" aria-label={t('View mode')}>{([['day', t('Day')], ['work', t('Work week')], ['week', t('Week')], ['month', t('Month')]] as const).map(([v, l]) => <button key={v} type="button" aria-pressed={view === v} onClick={() => setView(v)}>{l}</button>)}</div>
        <IconButton label={t('Import ICS file')} onClick={() => file.current?.click()}><Upload size={17} /></IconButton>
        <a className="icon-btn" href="/api/calendar.ics" download aria-label={t('Export as ICS')} title={t('Export as ICS')}><Download size={17} /></a>
        <input ref={file} type="file" accept=".ics,text/calendar" hidden onChange={async (e) => { const f = e.target.files?.[0]; e.target.value = ''; if (!f) return; const r = await ui.attempt(f.text().then((ics) => api<{ imported: number }>('POST', '/calendar/import', { ics }))); if (r) ui.toast(t('Events imported: {n}', { n: r.imported })); }} />
      </header>
      {calendars.length > 1 && <div className="legend">{calendars.map((c) => <label key={String(c.id)} style={{ '--c': colorOf(c.id) } as React.CSSProperties}><input type="checkbox" checked={!hidden.has(c.id)} onChange={() => setHidden((h) => { const n = new Set(h); if (!n.delete(c.id)) n.add(c.id); return n; })} />{c.name}</label>)}</div>}
      {view === 'month' ? <Month days={days} month={day.getMonth()} events={events} color={colorOf} onOpen={edit} onCreate={(d) => create(new Date(d.getTime() + 9 * 3_600_000))} onDay={(d) => { setDay(d); setView('day'); }} />
        : <Grid days={days} events={events} color={colorOf} onOpen={edit} onCreate={create} onDay={(d) => { setDay(d); setView('day'); }} />}
      {editing && <EventDialog editing={editing} calendars={calendars} onClose={() => setEditing(null)} />}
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
            {list.slice(0, 3).map((e) => <button key={e.key} type="button" dir="auto" className={`month-event${e.allDay ? ' full' : ''}${e.myStatus === 'declined' ? ' declined' : ''}`} style={{ '--c': color(e.accountId) } as React.CSSProperties} onClick={() => onOpen(e)}>{!e.allDay && <time>{time(e.start)}</time>}{e.title || t('(No title)')}</button>)}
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
  useEffect(() => { scroll.current?.scrollTo(0, 7.5 * HOUR_PX); const timer = setInterval(() => setNow(new Date()), 60_000); return () => clearInterval(timer); }, []);
  const cols = { gridTemplateColumns: `64px repeat(${days.length}, minmax(0, 1fr))` };
  const isFull = (e: CalendarOccurrence) => e.allDay || e.end - e.start >= DAY;
  return (
    <div className="grid-wrap">
      <div className="grid-head" style={cols}>
        <span />
        {days.map((d) => <button key={d.getTime()} type="button" className={isToday(d) ? 'today' : ''} onClick={() => onDay(d)}><span>{d.toLocaleDateString(locale(), { weekday: 'short' })}</span><b>{d.getDate()}</b></button>)}
        <span className="axis">{t('all day')}</span>
        {days.map((d) => <div key={d.getTime()} className="full-day" onClick={(e) => { if (e.target === e.currentTarget) onCreate(d, true); }}>{events.filter((e) => isFull(e) && covers(e, d)).map((e) => <button key={e.key} type="button" dir="auto" className="month-event full" style={{ '--c': color(e.accountId) } as React.CSSProperties} onClick={() => onOpen(e)}>{e.title || t('(No title)')}</button>)}</div>)}
      </div>
      <div className="grid-scroll" ref={scroll}>
        <div className="grid" style={{ ...cols, height: 24 * HOUR_PX }}>
          <div className="hours">{Array.from({ length: 23 }, (_, i) => <span key={i} style={{ top: (i + 1) * HOUR_PX }}>{time(new Date(2026, 0, 1, i + 1).getTime())}</span>)}</div>
          {days.map((d) => (
            <div key={d.getTime()} className={`column${[0, 6].includes(d.getDay()) ? ' weekend' : ''}`} onClick={(e) => {
              if (e.target !== e.currentTarget) return;
              const m = Math.floor((e.clientY - e.currentTarget.getBoundingClientRect().top) / HOUR_PX * 2) * 30, at = new Date(d);
              at.setHours(0, m); onCreate(at);
            }}>
              {isToday(d) && <i className="now" style={{ top: (now.getHours() + now.getMinutes() / 60) * HOUR_PX }} />}
              {layout(events.filter((e) => !isFull(e) && covers(e, d)), d).map(({ e, a, b, col, cols: n }) => (
                <button key={e.key} type="button" className={`event ${e.showAs}${e.myStatus === 'declined' ? ' declined' : ''}${e.myStatus === 'needs-action' ? ' open-invite' : ''}${b - a < 45 ? ' short' : ''}`} onClick={() => onOpen(e)}
                  style={{ '--c': color(e.accountId), top: a / 60 * HOUR_PX, height: (b - a) / 60 * HOUR_PX - 2, insetInlineStart: `${col / n * 100}%`, width: `calc(${100 / n}% - 4px)` } as React.CSSProperties}>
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

const calendarsOf = (boot: Bootstrap) => [{ id: null as number | null, name: t('My calendar') }, ...boot.accounts.filter((a) => a.capabilities.calendar).map((a) => ({ id: a.id as number | null, name: a.email }))];

/** The form for a new event, filled in with what a mail says. */
export function NewEvent({ title, location, start, end, allDay, onSaved, onClose }: { title: string; location: string; start: string; end: string; allDay: boolean; onSaved: () => void; onClose: () => void }) {
  const { boot } = useApp();
  const calendars = calendarsOf(boot);
  const [editing] = useState<Editing>({ from: null, event: { accountId: calendars.at(-1)!.id, title, location, description: '', start, end, tz: TZ, allDay, rrule: null, reminderMinutes: allDay ? null : 15, showAs: 'busy', attendees: [] } });
  return <EventDialog editing={editing} calendars={calendars} onClose={onClose} onSaved={onSaved} />;
}

function EventDialog({ editing, calendars, onClose, onSaved }: { editing: Editing; calendars: { id: number | null; name: string }[]; onClose: () => void; onSaved?: () => void }) {
  const { boot } = useApp();
  const ui = useUi();
  const { from } = editing;
  const [e, setE] = useState(editing.event);
  const [scope, setScope] = useState<EventScope>('occurrence');
  const [sendFrom, setSendFrom] = useState(boot.accounts.find((a) => !a.capabilities.calendar)?.id ?? null);
  const [busy, setBusy] = useState(false);
  const [until, setUntil] = useState(() => { const u = /UNTIL=(\d{4})(\d{2})(\d{2})/.exec(editing.event.rrule ?? ''); return u ? `${u[1]}-${u[2]}-${u[3]}` : ''; });
  const set = (p: Partial<EventInput>) => setE((x) => ({ ...x, ...p }));
  const foreign = !!from && !from.isOrganizer && from.attendees.length > 0;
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
    const ok = await ui.attempt(from ? api('PUT', `/calendar/${from.eventId}`, { event, scope: from.recurring ? scope : 'series', occurrenceStart: from.start }) : api('POST', '/calendar', { event, sendFrom: e.accountId ? null : sendFrom }), e.attendees.length ? t('Saved, invitations are being sent') : t('Saved'));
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
      {foreign && <p className="notice">{t('This event belongs to {name}. Only they can change it.', { name: from.organizer?.name || from.organizer?.address || t('the organizer') })}</p>}
      <fieldset disabled={foreign}>
        <Field label={t('Title')}><input value={e.title} autoFocus={!from} onChange={(x) => set({ title: x.target.value })} /></Field>
        <Check label={t('All day')} checked={e.allDay} onChange={(allDay) => set(allDay ? { allDay, start: e.start.slice(0, 10), end: isoDay(addDays(new Date(`${e.end.slice(0, 10)}T00:00:00`), 1)), reminderMinutes: null } : { allDay, start: `${e.start}T09:00`, end: `${lastDay}T10:00`, reminderMinutes: 15 })} />
        <div className="two">
          <Field label={t('Start')}><input type={e.allDay ? 'date' : 'datetime-local'} value={e.start} required onChange={(x) => { if (x.target.value) shift(x.target.value); }} /></Field>
          <Field label={t('End')}><input type={e.allDay ? 'date' : 'datetime-local'} value={e.allDay ? lastDay : e.end} required onChange={(x) => { if (x.target.value) set({ end: e.allDay ? isoDay(addDays(new Date(`${x.target.value}T00:00:00`), 1)) : x.target.value }); }} /></Field>
        </div>
        <Field label={t('Location')}><input value={e.location} onChange={(x) => set({ location: x.target.value })} /></Field>
        <div className="field"><span>{t('Attendees')}</span><People label={t('Attendees')} value={e.attendees} onChange={(attendees: Address[]) => set({ attendees })} /></div>
        {from && from.attendees.length > 0 && <p className="answers"><Users size={14} />{from.attendees.map((a) => `${a.name || a.address}: ${t(ANSWER[a.status])}`).join(', ')}</p>}
        {!from && !e.accountId && e.attendees.length > 0 && boot.accounts.length > 1 && <Field label={t('Send invitation from')}><select value={sendFrom ?? ''} onChange={(x) => setSendFrom(Number(x.target.value))}>{boot.accounts.map((a) => <option key={a.id} value={a.id}>{a.email}</option>)}</select></Field>}
        <div className="two">
          {!single && <Field label={t('Repeat')}><select value={base} onChange={(x) => set({ rrule: x.target.value || null })}>{choices.map(([v, l]) => <option key={l} value={v}>{l}</option>)}{base && !choices.some(([v]) => v === base) && <option value={base}>{t('Custom rule')}</option>}</select></Field>}
          {!single && base && <Field label={t('Ends on')}><input type="date" value={until} onChange={(x) => setUntil(x.target.value)} /></Field>}
          <Field label={t('Reminder')}><select value={e.reminderMinutes ?? ''} onChange={(x) => set({ reminderMinutes: x.target.value === '' ? null : Number(x.target.value) })}><option value="">{t('None')}</option>{([[0, t('At the start')], [5, t('5 minutes before')], [15, t('15 minutes before')], [30, t('30 minutes before')], [60, t('1 hour before')], [1440, t('1 day before')], [10080, t('1 week before')]] as const).map(([v, l]) => <option key={v} value={v}>{l}</option>)}{e.reminderMinutes !== null && ![0, 5, 15, 30, 60, 1440, 10080].includes(e.reminderMinutes) && <option value={e.reminderMinutes}>{t('{n} minutes before', { n: e.reminderMinutes })}</option>}</select></Field>
          <Field label={t('Show as')}><select value={e.showAs} onChange={(x) => set({ showAs: x.target.value as EventInput['showAs'] })}><option value="busy">{t('Busy')}</option><option value="tentative">{t('Tentative')}</option><option value="free">{t('Free')}</option><option value="oof">{t('Away')}</option></select></Field>
          {!from && calendars.length > 1 && <Field label={t('Calendar')}><select value={e.accountId ?? ''} onChange={(x) => set({ accountId: x.target.value ? Number(x.target.value) : null })}>{calendars.map((c) => <option key={String(c.id)} value={c.id ?? ''}>{c.name}</option>)}</select></Field>}
        </div>
        <Field label={t('Notes')}><textarea rows={4} value={e.description} onChange={(x) => set({ description: x.target.value })} /></Field>
      </fieldset>
    </Dialog>
  );
}
