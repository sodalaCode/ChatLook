import { AlignLeft, Bell, CalendarDays, ChevronLeft, ChevronRight, Clock, Copy, Download, Mail, MapPin, Pencil, Plus, Printer, Sparkles, Tag, TriangleAlert, Upload, Users, Video } from 'lucide-react';
import { useEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import { locale, msg, t } from '../../shared/i18n.ts';
import { meetingLink } from '../../shared/meeting.ts';
import type { Address, AiNote, AttendeeStatus, Availability, Bootstrap, Calendar, CalendarOccurrence, EventInput, EventScope, Understood } from '../../shared/types.ts';
import { api, emptyMail, endOf, isoDay, isoLocal, isOwn, refresh, startOf, textToHtml, time, useGet, mainAccount } from './api.ts';
import { useApp } from './app.tsx';
import { CalendarSide, addDays, midnight, monday, monthDays } from './calendar-side.tsx';
import { People } from './compose.tsx';
import { Block } from './overview.tsx';
import { Written, asTask } from './planning.tsx';
import { Bones, Button, Check, Dialog, Empty, Failed, Field, IconButton, useUi } from './ui.tsx';

type View = 'day' | 'work' | 'week' | 'month' | 'agenda';
/** Days that the agenda shows at once. */
const AGENDA = 28;
const HOUR_PX = 48, DAY = 86_400_000;
const TZ = Intl.DateTimeFormat().resolvedOptions().timeZone;
const covers = (e: CalendarOccurrence, d: Date) => startOf(e) < addDays(d, 1) && endOf(e) > d;
function isoWeek(d: Date): number {
  const t = new Date(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()));
  t.setUTCDate(t.getUTCDate() + 4 - (t.getUTCDay() || 7));
  return Math.ceil(((t.getTime() - Date.UTC(t.getUTCFullYear(), 0, 1)) / DAY + 1) / 7);
}

interface Editing { event: EventInput; from: CalendarOccurrence | null; key?: number }

export default function CalendarPage() {
  const { boot, detail, go } = useApp();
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
    if (view === 'agenda') return Array.from({ length: AGENDA }, (_, i) => addDays(day, i));
    return Array.from({ length: view === 'work' ? 5 : 7 }, (_, i) => addDays(monday(day), i));
  }, [view, day]);
  const from = days[0]!.getTime() - DAY, to = addDays(days.at(-1)!, 2).getTime();
  const { data, error, refetch } = useGet<CalendarOccurrence[]>('calendar', `/calendar?from=${from}&to=${to}`), all = data ?? [];
  const { calendars } = boot;
  const events = all;
  const calendarColor = (id: number | null) => calendars.find((c) => c.id === id)?.color || `var(--cal-${(Math.max(0, calendars.findIndex((c) => c.id === id)) % 5) + 1})`;
  // A category colours the event, as in Outlook; otherwise its calendar does.
  const colorOf = (e: CalendarOccurrence) => (e.contactId ? 'var(--birthday)' : boot.categories.find((c) => c.id === e.categoryId)?.color ?? calendarColor(e.calendarId));
  const show = async (c: Calendar, visible: boolean) => { await ui.attempt(api('PATCH', `/calendars/${c.id}`, { visible })); refresh('boot', 'calendar'); };

  const move = (n: number) => setDay(view === 'month' ? new Date(day.getFullYear(), day.getMonth() + n, 1) : addDays(day, view === 'day' ? n : view === 'agenda' ? AGENDA * n : 7 * n));
  const create = (at: Date, allDay = false) => {
    const end = new Date(at.getTime() + 30 * 60_000);
    setEditing({ from: null, event: { ...targetOf(defaultCalendar(boot)), title: '', location: '', description: '', start: allDay ? isoDay(at) : isoLocal(at), end: allDay ? isoDay(addDays(at, 1)) : isoLocal(end), tz: TZ, allDay, rrule: null, reminderMinutes: allDay ? null : 15, showAs: 'busy', attendees: [] } });
  };
  const fresh = () => create(day.getTime() === midnight(new Date()).getTime() ? next() : new Date(day.getTime() + 9 * 3_600_000));
  // From the search in the title bar; the address goes back so that it works a second time.
  useEffect(() => { if (detail === 'new') { location.replace('#/calendar'); fresh(); } /* eslint-disable-next-line */ }, [detail]);
  const edit = (e: CalendarOccurrence) => (e.contactId ? go('contacts', String(e.contactId)) : setEditing({ from: e, event: { categoryId: e.categoryId, accountId: e.accountId, calendarId: e.calendarId, title: e.title, location: e.location, description: e.description, start: e.allDay ? isoDay(startOf(e)) : isoLocal(new Date(e.start)), end: e.allDay ? isoDay(endOf(e)) : isoLocal(new Date(e.end)), tz: TZ, allDay: e.allDay, rrule: e.rrule, reminderMinutes: e.reminderMinutes, showAs: e.showAs, attendees: e.attendees.map(({ name, address }) => ({ name, address })) } }));
  const next = () => { const d = new Date(); d.setMinutes(d.getMinutes() < 30 ? 30 : 60, 0, 0); return d; };

  const head = view === 'month' ? day.toLocaleDateString(locale(), { month: 'long', year: 'numeric' }) : view === 'day' ? day.toLocaleDateString(locale(), { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' })
    : new Intl.DateTimeFormat(locale(), { day: 'numeric', month: 'long', year: 'numeric' }).formatRange(days[0]!, days.at(-1)!);
  return (
    <main className="page calendar">
      <CalendarSide days={days} day={day} color={colorOf} onOpen={edit} onNew={fresh} onDay={(d) => { setDay(d); if (view === 'month') setView('day'); }} />
      <header className="page-head">
        <Button kind="main" icon={<Plus size={16} />} onClick={fresh}>{t('New event')}</Button>
        <Button onClick={() => setDay(midnight(new Date()))}>{t('Today')}</Button>
        <div className="pair"><IconButton label={t('Back')} onClick={() => move(-1)}><ChevronLeft size={19} /></IconButton><IconButton label={t('Continue')} onClick={() => move(1)}><ChevronRight size={19} /></IconButton></div>
        <h1>{head}{view !== 'month' && view !== 'agenda' && <small>{t('Week {n}', { n: isoWeek(days[0]!) })}</small>}</h1>
        <div className="tools push"><div className="segments" role="group" aria-label={t('View mode')}>{([['day', t('Day')], ['work', t('Work week')], ['week', t('Week')], ['month', t('Month')], ['agenda', t('Agenda')]] as const).map(([v, l]) => <button key={v} type="button" className={v === 'work' ? 'not-small' : undefined} aria-pressed={view === v} onClick={() => setView(v)}>{l}</button>)}</div>
        <span className="not-small"><IconButton label={t('Print')} onClick={() => print()}><Printer size={17} /></IconButton></span>
        <IconButton label={t('Import ICS file')} onClick={() => file.current?.click()}><Upload size={17} /></IconButton>
        <a className="icon-btn" href="/api/calendar.ics" download aria-label={t('Export as ICS')} title={t('Export as ICS')}><Download size={17} /></a></div>
        <input ref={file} type="file" accept=".ics,text/calendar" hidden onChange={async (e) => { const f = e.target.files?.[0]; e.target.value = ''; if (!f) return; const r = await ui.attempt(f.text().then((ics) => api<{ imported: number }>('POST', '/calendar/import', { ics }))); if (r) ui.toast(t('Events imported: {n}', { n: r.imported })); }} />
      </header>
      <div className="legend">
        {calendars.length > 1 && calendars.map((c) => <span key={c.id}><label style={{ '--c': calendarColor(c.id) } as React.CSSProperties}><input type="checkbox" checked={c.visible} onChange={() => void show(c, !c.visible)} /><bdi>{nameOf(c, boot)}</bdi></label>
          {!c.accountId && !c.main && <IconButton label={c.error ? t('{name}: could not be loaded', { name: c.name }) : t('Edit {name}', { name: c.name })} onClick={() => setOwn(c)}>{c.error ? <TriangleAlert size={14} /> : <Pencil size={13} />}</IconButton>}</span>)}
        <span><label style={{ '--c': 'var(--birthday)' } as React.CSSProperties}><input type="checkbox" checked={boot.settings.showBirthdays} onChange={async (e) => { await ui.attempt(api('PATCH', '/settings', { showBirthdays: e.target.checked })); refresh('boot', 'calendar'); }} />{t('Birthdays')}</label></span>
        <button type="button" className="text-btn" onClick={() => setOwn({ name: '', color: '#3f58a8' })}>{t('New calendar')}</button>
      </div>
      {error && !data ? <Failed error={error} refetch={refetch} /> : view === 'month' ? <Month days={days} month={day.getMonth()} events={events} color={colorOf} onOpen={edit} onCreate={(d) => create(new Date(d.getTime() + 9 * 3_600_000))} onDay={(d) => { setDay(d); setView('day'); }} />
        : view === 'agenda' ? <Agenda days={days} events={data} color={colorOf} onOpen={edit} onDay={(d) => { setDay(d); setView('day'); }} />
        : <Grid days={days} events={events} color={colorOf} onOpen={edit} onCreate={create} onDay={(d) => { setDay(d); setView('day'); }} />}
      {editing && <EventDialog key={editing.key ?? 0} editing={editing} onClose={() => setEditing(null)} onCopy={(event) => setEditing({ from: null, event, key: Date.now() })} />}
      {own && <CalendarDialog value={own} onClose={() => setOwn(null)} />}
    </main>
  );
}

interface ViewProps { days: Date[]; events: CalendarOccurrence[]; color: (e: CalendarOccurrence) => string; onOpen: (e: CalendarOccurrence) => void; onDay: (d: Date) => void }
const isToday = (d: Date) => d.toDateString() === new Date().toDateString();

/** What comes, day after day; free days are left out. */
function Agenda({ days, events, color, onOpen, onDay }: Omit<ViewProps, 'events'> & { events: CalendarOccurrence[] | undefined }) {
  const [now] = useState(Date.now);
  if (!events) return <div className="grid-wrap"><Bones lines={6} /></div>;
  const list = days.map((d) => ({ d, events: events.filter((e) => covers(e, d)).sort((a, b) => Number(b.allDay) - Number(a.allDay) || a.start - b.start) })).filter((x) => x.events.length);
  if (!list.length) return <Empty icon={<CalendarDays size={30} strokeWidth={1.4} />} title={t('No events in this period')} />;
  return (
    <div className="grid-wrap"><div className="grid-scroll agenda-list">{list.map(({ d, events: of }) => (
      <Block key={d.getTime()} className="agenda" icon={null} title={d.toLocaleDateString(locale(), { weekday: 'long', day: 'numeric', month: 'long' })} onOpen={() => onDay(d)}>{of.map((e) => (
        <li key={e.key} className={endOf(e).getTime() < now ? 'past' : ''}><button type="button" className={e.myStatus === 'declined' ? 'declined' : ''} style={{ '--c': color(e) } as React.CSSProperties} onClick={() => onOpen(e)}>
          <time>{e.allDay || (e.start < d.getTime() && endOf(e) >= addDays(d, 1)) ? t('all day') : <>{time(Math.max(e.start, d.getTime()))}<small>{time(e.end)}</small></>}</time><span><b dir="auto">{e.title || t('(No title)')}</b>{e.location && <small dir="auto">{e.location}</small>}</span></button></li>))}</Block>))}</div></div>
  );
}

function Month({ days, month, events, color, onOpen, onCreate, onDay }: ViewProps & { month: number; onCreate: (d: Date) => void }) {
  return (
    <div className="month">
      {days.slice(0, 7).map((d) => <div key={d.getDay()} className="month-head">{d.toLocaleDateString(locale(), { weekday: 'short' })}</div>)}
      {days.map((d) => {
        const list = events.filter((e) => covers(e, d)).sort((a, b) => Number(b.allDay) - Number(a.allDay) || a.start - b.start);
        return (
          <div key={d.getTime()} className={`month-day${d.getMonth() === month ? '' : ' other'}${isToday(d) ? ' today' : ''}`} onDoubleClick={() => onCreate(d)}>
            <button type="button" className="day-number" onClick={() => onDay(d)} aria-label={d.toLocaleDateString(locale(), { dateStyle: 'full' })}>{d.getDate()}</button>
            {list.slice(0, 3).map((e) => <button key={e.key} type="button" className={`month-event${e.allDay ? ' full' : ''}${e.myStatus === 'declined' ? ' declined' : ''}`} style={{ '--c': color(e) } as React.CSSProperties} title={e.allDay ? undefined : `${time(e.start)} ${e.title}`} onClick={() => onOpen(e)}><span dir="auto">{e.title || t('(No title)')}</span>{!e.allDay && <time>{time(e.start)}</time>}</button>)}
            {list.length > 3 && <button type="button" className="month-more" onClick={() => onDay(d)}>{t('{n} more', { n: list.length - 3 })}</button>}
          </div>
        );
      })}
    </div>
  );
}

/**
 * Places overlapping events. Those that start at about the same time share the width. In a week, where columns are narrow, one that
 * starts later lies on top, moved in a little: the first line of the one below stays readable.
 */
function layout(list: CalendarOccurrence[], day: Date, narrow: boolean) {
  const from = day.getTime(), minutes = (t: number) => { const d = new Date(Math.min(Math.max(t, from), addDays(day, 1).getTime() - 1)); return d.getHours() * 60 + d.getMinutes() + (t >= addDays(day, 1).getTime() ? 1 : 0); };
  const boxes = list.map((e) => ({ e, a: minutes(e.start), b: Math.max(minutes(e.end), minutes(e.start) + 24), col: 0, left: 0, width: 100, under: false })).sort((x, y) => x.a - y.a || y.b - x.b);
  type Box = (typeof boxes)[number];
  const meet = (x: Box, y: Box) => x.a < y.b && y.a < x.b, placed: Box[] = [];
  let group: Box[] = [];
  const close = () => {
    const cols = Math.max(1, ...group.map((c) => c.col + 1)), below = placed.filter((o) => group.some((c) => meet(o, c)));
    const left = below.length ? Math.min(60, Math.max(...below.map((o) => o.left)) + 14) : 0;
    for (const o of below) o.under ||= group.some((c) => meet(o, c) && c.a - o.a < 60);
    for (const c of group) {
      let span = 1;
      while (c.col + span < cols && !group.some((o) => o.col === c.col + span && meet(o, c))) span++;
      c.left = left + c.col * (100 - left) / cols; c.width = span * (100 - left) / cols;
    }
    placed.push(...group); group = [];
  };
  for (const box of boxes) {
    if (!group.some((c) => meet(c, box)) || (narrow && box.a >= group[0]!.a + 30)) close();
    while (group.some((c) => c.col === box.col && meet(c, box))) box.col++;
    group.push(box);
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
  // The second time zone stands below the own one, for the first day on view.
  const { secondZone } = useApp().boot.settings, there = (h: number) => { const d = new Date(days[0]!); d.setHours(h); return inZone(d.getTime(), secondZone); };
  const cols = { gridTemplateColumns: `64px repeat(${days.length}, minmax(0, 1fr))` };
  const isFull = (e: CalendarOccurrence) => e.allDay || e.end - e.start >= DAY;
  // On paper only the hours in which something happens, and the usual ones.
  const timed = events.filter((e) => !isFull(e) && days.some((d) => covers(e, d))), clock = (at: number) => { const d = new Date(at); return d.getHours() + d.getMinutes() / 60; };
  const over = timed.some((e) => new Date(e.start).toDateString() !== new Date(e.end - 1).toDateString());
  const from = over ? 0 : Math.floor(Math.min(7, ...timed.map((e) => clock(e.start)))), to = over ? 24 : Math.ceil(Math.max(19, ...timed.map((e) => clock(e.end - 1))));
  return (
    <div className="grid-wrap" style={{ '--from': over ? 0 : from - .2, '--hours': to - from + (over ? 0 : .4), '--hour': `${HOUR_PX}px`, '--full': Math.max(...days.map((d) => events.filter((e) => isFull(e) && covers(e, d)).length)) } as CSSProperties}>
      <div className="grid-head" style={cols}>
        <span className="axis" title={secondZone && zoneName(secondZone)}>{there(0) && zoneName(secondZone)}</span>
        {days.map((d) => <button key={d.getTime()} type="button" className={isToday(d) ? 'today' : ''} onClick={() => onDay(d)}><span>{d.toLocaleDateString(locale(), { weekday: 'short' })}</span><b>{d.getDate()}</b></button>)}
        <span className="axis">{t('all day')}</span>
        {days.map((d) => <div key={d.getTime()} className="full-day" onClick={(e) => { if (e.target === e.currentTarget) onCreate(d, true); }}>{events.filter((e) => isFull(e) && covers(e, d)).map((e) => <button key={e.key} type="button" dir="auto" className="month-event full" style={{ '--c': color(e) } as React.CSSProperties} onClick={() => onOpen(e)}>{e.title || t('(No title)')}</button>)}</div>)}
      </div>
      <div className="grid-scroll" ref={scroll}>
        <div className="grid" style={{ ...cols, height: 24 * HOUR_PX }}>
          <div className="hours">{Array.from({ length: 23 }, (_, i) => <span key={i} hidden={withToday && Math.abs(hour - i - 1) < .4} style={{ top: (i + 1) * HOUR_PX }}>{time(new Date(2026, 0, 1, i + 1).getTime())}{there(i + 1) && <small>{there(i + 1)}</small>}</span>)}{withToday && <b style={{ top: hour * HOUR_PX }}>{time(now.getTime())}</b>}</div>
          {days.map((d) => (
            <div key={d.getTime()} className={`column${[0, 6].includes(d.getDay()) ? ' weekend' : ''}${isToday(d) ? ' today' : ''}`} onClick={(e) => {
              if (e.target !== e.currentTarget) return;
              const m = Math.floor((e.clientY - e.currentTarget.getBoundingClientRect().top) / HOUR_PX * 2) * 30, at = new Date(d);
              at.setHours(0, m); onCreate(at);
            }}>
              {isToday(d) && <i className="now" style={{ top: hour * HOUR_PX }} />}
              {layout(events.filter((e) => !isFull(e) && covers(e, d)), d, days.length > 1).map(({ e, a, b, left, width, under }) => (
                <button key={e.key} type="button" className={`event ${e.showAs}${e.myStatus === 'declined' ? ' declined' : ''}${e.myStatus === 'needs-action' ? ' open-invite' : ''}${b - a < 45 ? ' short' : b - a < 75 || under ? ' tight' : ''}${under ? ' under' : ''}${e.end < now.getTime() ? ' past' : ''}`} onClick={() => onOpen(e)}
                  style={{ '--c': color(e), top: a / 60 * HOUR_PX, height: (b - a) / 60 * HOUR_PX - 2, insetInlineStart: `${left}%`, width: `calc(${width}% - 4px)` } as React.CSSProperties}
                  title={`${e.title || t('(No title)')}\n${time(e.start)} – ${time(e.end)}${e.location && `, ${e.location}`}`}>
                  <b><bdi>{e.title || t('(No title)')}</bdi></b><span>{time(e.start)}{e.location && <>, <bdi>{e.location}</bdi></>}</span></button>
              ))}
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}

/** The time elsewhere, or nothing if there is no such time zone. */
export const inZone = (ms: number, timeZone: string, more: Intl.DateTimeFormatOptions = {}) => { if (!timeZone || timeZone === TZ || Number.isNaN(ms)) return ''; try { return new Date(ms).toLocaleTimeString(locale(), { hour: 'numeric', minute: '2-digit', ...more, timeZone }); } catch { return ''; } };
export const zoneName = (z: string) => z.split('/').at(-1)!.replaceAll('_', ' ');

/** A day alone would be read as UTC, which is the day before in America. */
const dateOf = (s: string) => new Date(s.length > 10 ? s : `${s}T00:00:00`);
const REPEAT = (start: string): [string, string][] => {
  const d = dateOf(start), by = ['SU', 'MO', 'TU', 'WE', 'TH', 'FR', 'SA'][d.getDay()]!;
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
  const [kind, setKind] = useState<'own' | 'feed'>(value.url ? 'feed' : 'own'), [url, setUrl] = useState(value.url ?? ''), [busy, setBusy] = useState(false);
  const feed = kind === 'feed', fresh = feed && !value.id;
  const [name, setName] = useState(value.name ?? ''), [color, setColor] = useState(value.color || '#3f58a8');
  const done = (ok: unknown) => { if (ok) { refresh('boot', 'calendar'); onClose(); } };
  const save = async () => {
    setBusy(true);
    done(await ui.attempt(fresh ? api('POST', '/calendars/subscribe', { url, name: name.trim(), color }) : api(value.id ? 'PATCH' : 'POST', `/calendars${value.id ? `/${value.id}` : ''}`, { name: name.trim(), color }), t('Saved')));
    setBusy(false);
  };
  return (
    <Dialog title={value.id ? t('Edit calendar') : t('New calendar')} onClose={onClose} footer={<>
      {value.id && <Button kind="danger" onClick={async () => { if (await ui.ask(feed ? t('Remove the calendar “{name}” from ChatLook?', { name: value.name! }) : t('Delete the calendar “{name}” with all its events?', { name: value.name! }), feed ? t('Remove') : t('Delete'))) done(await ui.attempt(api('DELETE', `/calendars/${value.id}`), t('Calendar deleted'))); }}>{t('Delete')}</Button>}
      {feed && value.id && <Button disabled={busy} onClick={async () => { setBusy(true); await ui.attempt(api('POST', `/calendars/${value.id}/refresh`)); done(true); }}>{t('Load again')}</Button>}
      <Button kind="main" disabled={busy || (fresh ? !url.trim() : !name.trim())} onClick={() => void save()}>{fresh ? t('Subscribe') : t('Save')}</Button></>}>
      {!value.id && <div className="segments"><button type="button" aria-pressed={!feed} onClick={() => setKind('own')}>{t('Own calendar')}</button><button type="button" aria-pressed={feed} onClick={() => setKind('feed')}>{t('Subscribe')}</button></div>}
      {value.error && <p className="notice"><TriangleAlert size={16} /><span>{value.error}</span></p>}
      {feed && <Field label={t('Address of the calendar')}><input type="url" dir="ltr" value={url} readOnly={!!value.id} autoFocus={!value.id} placeholder="https://…/calendar.ics" onChange={(e) => setUrl(e.target.value)} /></Field>}
      <div className="titled"><input type="color" aria-label={t('Color')} title={t('Color')} value={color} onChange={(e) => setColor(e.target.value)} />
        <input className="headline" value={name} autoFocus={!feed && !name} placeholder={fresh ? t('Name (optional)') : t('Name')} aria-label={t('Name')} dir="auto" onChange={(e) => setName(e.target.value)} /></div>
      <p className="soft">{feed ? t('ChatLook reads this calendar every few hours. It can only be read, and its events do not count as busy.') : t('This calendar is only on this computer. Calendars of your accounts appear by themselves.')}</p>
    </Dialog>
  );
}

/** Who has time, and when everybody does. */
export function Times({ event, eventId, accountId, onPick }: { event: EventInput; eventId: number | null; accountId: number | null; onPick: (start: number, end: number) => void }) {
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
export function NewEvent({ title, location, start, end, allDay, more, onSaved, onClose }: { title: string; location: string; start: string; end: string; allDay: boolean; more?: Partial<EventInput>; onSaved: () => void; onClose: () => void }) {
  const { boot } = useApp();
  const [editing] = useState<Editing>({ from: null, event: { ...targetOf(defaultCalendar(boot)), title, location, description: '', start, end, tz: TZ, allDay, rrule: null, reminderMinutes: allDay ? null : 15, showAs: 'busy', attendees: [], ...more } });
  return <EventDialog editing={editing} onClose={onClose} onSaved={onSaved} />;
}

function EventDialog({ editing, onClose, onSaved, onCopy }: { editing: Editing; onClose: () => void; onSaved?: () => void; onCopy?: (event: EventInput) => void }) {
  const { boot, go, want, compose } = useApp();
  const ui = useUi();
  const { from } = editing;
  const [e, setE] = useState(editing.event);
  const [scope, setScope] = useState<EventScope>('occurrence');
  const calendar = boot.calendars.find((c) => c.id === e.calendarId), writable = boot.calendars.filter((c) => c.writable);
  const [sendFrom, setSendFrom] = useState(() => [boot.accounts.length ? mainAccount(boot) : undefined, ...boot.accounts].find((a) => a && !a.capabilities.calendar)?.id ?? boot.accounts[0]?.id ?? null);
  const [busy, setBusy] = useState(false);
  const [until, setUntil] = useState(() => { const u = /UNTIL=(\d{4})(\d{2})(\d{2})/.exec(editing.event.rrule ?? ''); return u ? `${u[1]}-${u[2]}-${u[3]}` : ''; });
  const set = (p: Partial<EventInput>) => setE((x) => ({ ...x, ...p }));
  const invited = !!from && !from.isOrganizer && from.attendees.length > 0, foreign = invited || (!!from && calendar?.writable === false);
  const base = (e.rrule ?? '').replace(/;?UNTIL=[^;]+/, '');
  const choices = REPEAT(e.start);
  const single = !!from?.recurring && scope === 'occurrence';
  const shift = (start: string) => {
    const d = Math.max(dateOf(e.end).getTime() - dateOf(e.start).getTime(), 0);
    // "Every Friday" becomes "Every Sunday" with an event that is moved to a Sunday.
    const kind = (v: string) => v.replace(/\d+/g, '').replace(/BYDAY=[A-Z]{2}$/, 'BYDAY'), moved = base && choices.some(([v]) => v === base) ? REPEAT(start).find(([v]) => kind(v) === kind(base))?.[0] : undefined;
    set({ ...(moved && { rrule: moved }), start, end: e.allDay ? isoDay(addDays(dateOf(start), Math.max(Math.round(d / 86_400_000), 1))) : isoLocal(new Date(dateOf(start).getTime() + d)) });
  };
  const join = meetingLink(e.location, e.description), ai = boot.settings.aiEnabled;
  // The clock elsewhere, with the day if it is another one there.
  const elsewhere = (s: string) => { const ms = new Date(s).getTime(), zone = boot.settings.secondZone; return inZone(ms, zone) && inZone(ms, zone, new Date(ms).toLocaleDateString('sv-SE', { timeZone: zone }) === isoDay(new Date(ms)) ? {} : { weekday: 'short' }); };

  // A sentence such as "Lunch with Anna on Friday at 12" can be typed as the title. Only a click gives it to the AI.
  const [reading, setReading] = useState(false), [read, setRead] = useState('');
  const sentence = !from && ai && e.title !== read && e.title.trim().split(/\s+/).length > 2;
  const understand = async () => {
    setReading(true);
    const asked = e.title, u = await ui.attempt(api<Understood>('POST', '/ai/understand', { text: asked.trim() }));
    setReading(false);
    if (!u) return;
    setRead(u.title);
    if (u.kind === 'task') { set({ title: u.title }); ui.toast(t('This sounds like a task.'), { action: { label: t('Add as a task'), run: () => void asTask(ui, boot, u).then((ok) => { if (ok) onClose(); }) } }); return; }
    // Kept as the form knows it, so that the choice of the repetition shows it.
    const rrule = u.rrule && (REPEAT(u.start).find(([v]) => v.startsWith(u.rrule!) && (u.rrule !== 'FREQ=WEEKLY' || v.includes('BYDAY') && !v.includes('MO,TU')))?.[0] ?? u.rrule);
    // What was typed in the meantime stays.
    setE((x) => ({ ...x, title: x.title === asked ? u.title : x.title, start: u.start, end: u.end, allDay: u.allDay, location: u.location || x.location, rrule, attendees: [...x.attendees, ...u.attendees.filter((a) => !x.attendees.some((y) => y.address.toLowerCase() === a.address.toLowerCase()))], reminderMinutes: u.allDay ? null : x.reminderMinutes ?? 15 }));
  };
  const [note, setNote] = useState<AiNote | null>(null), [preparing, setPreparing] = useState(false);
  useEffect(() => { if (from) void api<{ note: AiNote | null }>('GET', `/calendar/${from.eventId}/note?start=${from.start}`).then((r) => setNote(r.note), () => {}); }, [from]);
  const prepare = async () => {
    setPreparing(true);
    const people = [...e.attendees, ...(from?.organizer && !e.attendees.some((a) => a.address === from.organizer!.address) ? [from.organizer] : [])].map(({ name, address }) => ({ name, address }));
    const r = await ui.attempt(api<AiNote>('POST', '/ai/meeting', { eventId: from?.eventId ?? null, title: e.title, description: e.description, location: e.location, start: from?.start ?? dateOf(e.start).getTime(), end: from?.end ?? dateOf(e.end).getTime(), people }));
    if (r) setNote(r);
    setPreparing(false);
  };
  // Everyone else in this event, for a message from the user's own address.
  const sender = boot.accounts.find((a) => a.id === (from?.accountId ?? sendFrom)) ?? boot.accounts[0], others = from && sender ? [...from.attendees, ...(from.organizer && !from.isOrganizer ? [from.organizer] : [])].filter((a, i, all) => !boot.accounts.some((x) => isOwn(boot, x.id, a.address)) && all.findIndex((x) => x.address.toLowerCase() === a.address.toLowerCase()) === i).map(({ name, address }) => ({ name, address })) : [];
  const over = !!from && endOf(from).getTime() < Date.now(), minutes = ai && over && !foreign && !!e.description.trim();
  const [writing, setWriting] = useState(false);
  const write = async () => {
    const mail = emptyMail(sender!.id, sender!.signature);
    let html = mail.html;
    if (minutes) {
      setWriting(true);
      const r = await ui.attempt(api<{ reply: string }>('POST', '/ai/compose', { accountId: sender!.id, current: '', relatedMessageId: null, recipients: others.map((a) => a.address), prompt: `Write a short message to the people who were at the meeting “${e.title.slice(0, 200)}” on ${new Date(from!.start).toLocaleDateString('en-GB', { dateStyle: 'full' })}: what was agreed, who does what by when, what is still open. Use only what these notes of the meeting say:\n${e.description.slice(0, 3_000)}` }));
      setWriting(false);
      if (!r) return;
      html = textToHtml(r.reply) + mail.html;
    }
    compose({ ...mail, to: others, subject: e.title, html });
    onClose();
  };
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
    if (from!.attendees.length && !foreign && !await ui.ask(t('Delete the event and cancel it for all attendees?'), t('Delete'))) return;
    if (await ui.attempt(api('POST', `/calendar/${from!.eventId}/delete`, { scope: from!.recurring ? scope : 'series', occurrenceStart: from!.start }), t('Event deleted'))) { refresh('calendar'); onClose(); }
  };
  // Categories are only on this computer, so invitations of others can have one, too.
  const category = boot.categories.length > 0 && <Field label={t('Category')}><select value={e.categoryId ?? ''} onChange={async (x) => {
    const categoryId = Number(x.target.value) || null;
    set({ categoryId });
    if (foreign && await ui.attempt(api('PUT', `/calendar/${from!.eventId}/category`, { categoryId }), t('Saved'))) refresh('calendar');
  }}><option value="">{t('None')}</option>{boot.categories.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}</select></Field>;
  return (
    <Dialog title={from ? t('Event') : t('New event')} onClose={onClose} footer={<>
      {from && calendar?.writable !== false && <Button kind="danger" onClick={() => void remove()}>{from.recurring ? (scope === 'series' ? t('Delete series') : t('Delete this event')) : t('Delete')}</Button>}
      {from && onCopy && <Button icon={<Copy size={15} />} onClick={() => onCopy({ ...e, ...(calendar?.writable === false ? targetOf(defaultCalendar(boot)) : {}), attendees: foreign ? [] : e.attendees, rrule: null })}>{t('Duplicate')}</Button>}
      {!foreign && <Button kind="main" disabled={busy} onClick={() => void save()}>{t('Save')}</Button>}</>}>
      {from?.recurring && <div className="segments"><button type="button" aria-pressed={scope === 'occurrence'} onClick={() => setScope('occurrence')}>{t('Only this event')}</button><button type="button" aria-pressed={scope === 'series'} onClick={() => setScope('series')}>{t('Whole series')}</button></div>}
      {foreign && !invited && <p className="notice">{t('This calendar can only be read.')}</p>}
      {invited && <p className="notice">{t('This event belongs to {name}. Only they can change it.', { name: from.organizer?.name || from.organizer?.address || t('the organizer') })}</p>}
      {((join && !over) || others.length > 0) && <div className="buttons">
        {join && !over && <a className="btn join" href={join} target="_blank" rel="noreferrer"><Video size={16} />{t('Join the meeting')}</a>}
        {others.length > 0 && <Button icon={minutes ? <Sparkles size={15} /> : <Mail size={15} />} disabled={writing} onClick={() => void write()}>{writing ? t('Writing …') : minutes ? t('Write up the results for everyone') : t('Write to everyone')}</Button>}</div>}
      <fieldset disabled={foreign}>
        <input className="headline" value={e.title} autoFocus={!from} placeholder={t('Title')} aria-label={t('Title')} dir="auto" onChange={(x) => set({ title: x.target.value })} />
        {(sentence || reading) && <button type="button" className="text-btn from-title" disabled={reading} onClick={() => void understand()}><Sparkles size={14} />{reading ? t('Reading …') : t('Take time and people from the title')}</button>}
        <div className="with-icon"><Clock size={18} /><div>
        <Check label={t('All day')} checked={e.allDay} onChange={(allDay) => set(allDay ? { allDay, start: e.start.slice(0, 10), end: isoDay(addDays(new Date(`${e.end.slice(0, 10)}T00:00:00`), 1)), reminderMinutes: null } : { allDay, start: `${e.start}T09:00`, end: `${lastDay}T10:00`, reminderMinutes: 15 })} />
        <div className="two">
          <Field label={t('Start')}><input type={e.allDay ? 'date' : 'datetime-local'} value={e.start} required onChange={(x) => { if (x.target.value) shift(x.target.value); }} /></Field>
          <Field label={t('End')}><input type={e.allDay ? 'date' : 'datetime-local'} value={e.allDay ? lastDay : e.end} required onChange={(x) => { if (x.target.value) set({ end: e.allDay ? isoDay(addDays(new Date(`${x.target.value}T00:00:00`), 1)) : x.target.value }); }} /></Field>
        </div>
        {!e.allDay && elsewhere(e.start) && <p className="soft">{t('In {place}: {from} to {until}', { place: zoneName(boot.settings.secondZone), from: elsewhere(e.start), until: elsewhere(e.end) })}</p>}</div></div>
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
          {!foreign && category}
          {!from && writable.length > 1 && <Field label={t('Calendar')}><select value={e.calendarId ?? ''} onChange={(x) => set(targetOf(writable.find((c) => c.id === Number(x.target.value))!))}>{writable.map((c) => <option key={c.id} value={c.id}>{nameOf(c, boot)}</option>)}</select></Field>}
        </div></div>
        <div className="with-icon"><AlignLeft size={18} /><textarea rows={3} value={e.description} placeholder={t('Notes')} aria-label={t('Notes')} dir="auto" onChange={(x) => set({ description: x.target.value })} /></div>
      </fieldset>
      {foreign && category && <div className="with-icon"><Tag size={18} />{category}</div>}
      {note && <Written note={note} onOpen={(id) => { want(id); go('mail'); }} actions={<>
        {/* The notes of an event with others go to them, so the preparation is not put there. */}
        {!foreign && !e.attendees.length && !e.description.includes(note.text) && <button type="button" className="text-btn" onClick={() => set({ description: [e.description.trim(), note.text].filter(Boolean).join('\n\n') })}>{t('Add to the notes')}</button>}
        <button type="button" className="text-btn" disabled={preparing} onClick={() => void prepare()}>{preparing ? t('Preparing …') : t('Prepare again')}</button></>} />}
      {ai && !note && e.title.trim() && <button type="button" className="text-btn from-title" disabled={preparing} onClick={() => void prepare()}><Sparkles size={14} />{preparing ? t('Preparing …') : t('Prepare with the AI')}</button>}
    </Dialog>
  );
}
