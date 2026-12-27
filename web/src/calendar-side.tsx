import { ChevronLeft, ChevronRight, Plus } from 'lucide-react';
import { useEffect, useMemo, useState, type CSSProperties } from 'react';
import { locale, t } from '../../shared/i18n.ts';
import type { CalendarOccurrence } from '../../shared/types.ts';
import { endOf, isoDay, startOf, time, useGet } from './api.ts';
import { Button, IconButton } from './ui.tsx';

const DAY = 86_400_000, AHEAD = 14, MOST = 8;
export const addDays = (d: Date, n: number) => { const x = new Date(d); x.setDate(x.getDate() + n); return x; };
export const midnight = (d: Date) => { const x = new Date(d); x.setHours(0, 0, 0, 0); return x; };
export const monday = (d: Date) => addDays(midnight(d), -((d.getDay() + 6) % 7));
/** The weeks that a month touches, as days. */
export function monthDays(d: Date): Date[] {
  const first = monday(new Date(d.getFullYear(), d.getMonth(), 1)), last = monday(new Date(d.getFullYear(), d.getMonth() + 1, 0));
  return Array.from({ length: Math.round((last.getTime() - first.getTime()) / DAY) + 7 }, (_, i) => addDays(first, i));
}

interface Props { days: Date[]; day: Date; shown: (e: CalendarOccurrence) => boolean; color: (e: CalendarOccurrence) => string; onDay: (d: Date) => void; onOpen: (e: CalendarOccurrence) => void; onNew: () => void }

/** Beside the calendar on wide windows: a month to jump around in, and what comes next. */
export function CalendarSide({ days, day, shown, color, onDay, onOpen, onNew }: Props) {
  const [month, setMonth] = useState(day);
  useEffect(() => setMonth(day), [day]);
  const [, tick] = useState(0);
  useEffect(() => { const timer = setInterval(() => tick((n) => n + 1), 60_000); return () => clearInterval(timer); }, []);
  const cells = useMemo(() => monthDays(month), [month]);
  const inMonth = useGet<CalendarOccurrence[]>('calendar', `/calendar?from=${cells[0]!.getTime() - DAY}&to=${addDays(cells.at(-1)!, 2).getTime()}`).data ?? [];
  const today = midnight(new Date());
  const ahead = useGet<CalendarOccurrence[]>('calendar', `/calendar?from=${today.getTime() - DAY}&to=${addDays(today, AHEAD).getTime()}`).data;
  const open = (e: CalendarOccurrence) => shown(e) && e.myStatus !== 'declined';

  const busy = new Set<string>();
  for (const e of inMonth.filter(open)) for (const d of cells) if (startOf(e) < addDays(d, 1) && endOf(e) > d) busy.add(isoDay(d));
  const visible = new Set(days.map(isoDay)), whole = days.length > 7;
  const next = new Map<string, CalendarOccurrence[]>();
  (ahead ?? []).filter((e) => open(e) && endOf(e).getTime() > Date.now()).sort((a, b) => startOf(a).getTime() - startOf(b).getTime()).slice(0, MOST)
    .forEach((e) => { const d = isoDay(startOf(e) < today ? today : startOf(e)); next.set(d, [...(next.get(d) ?? []), e]); });
  const turn = (n: number) => setMonth(new Date(month.getFullYear(), month.getMonth() + n, 1));
  return (
    <aside className="cal-side">
      <Button kind="main" icon={<Plus size={16} />} onClick={onNew}>{t('New event')}</Button>
      <div className="mini">
        <header><b>{month.toLocaleDateString(locale(), { month: 'long', year: 'numeric' })}</b><IconButton label={t('Back')} onClick={() => turn(-1)}><ChevronLeft size={16} /></IconButton><IconButton label={t('Continue')} onClick={() => turn(1)}><ChevronRight size={16} /></IconButton></header>
        <div>
          {cells.slice(0, 7).map((d) => <i key={d.getDay()} aria-hidden>{d.toLocaleDateString(locale(), { weekday: 'narrow' })}</i>)}
          {cells.map((d) => {
            const key = isoDay(d), now = d.getTime() === today.getTime();
            return <button key={key} type="button" aria-label={d.toLocaleDateString(locale(), { dateStyle: 'full' })} aria-current={now ? 'date' : undefined}
              className={`${d.getMonth() === month.getMonth() ? '' : 'other '}${!whole && visible.has(key) ? 'shown ' : ''}${busy.has(key) ? 'busy' : ''}`} onClick={() => onDay(d)}><span>{d.getDate()}</span></button>;
          })}
        </div>
      </div>
      <div className="ahead">
        {[...next].map(([d, list]) => (
          <section key={d}><h2>{d === isoDay(today) ? t('Today') : new Date(`${d}T00:00:00`).toLocaleDateString(locale(), { weekday: 'long', day: 'numeric', month: 'long' })}</h2>
            <ul>{list.map((e) => <li key={e.key}><button type="button" style={{ '--c': color(e) } as CSSProperties} onClick={() => onOpen(e)}>
              <b dir="auto">{e.title || t('(No title)')}</b><small>{e.allDay ? t('all day') : time(e.start)}{e.location && <>, <bdi>{e.location}</bdi></>}</small></button></li>)}</ul></section>
        ))}
        {ahead && !next.size && <p className="soft">{t('Nothing to do here')}</p>}
      </div>
    </aside>
  );
}
