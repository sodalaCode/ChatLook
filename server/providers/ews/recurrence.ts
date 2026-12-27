// RFC 5545 RRULE <-> EWS t:Recurrence. EWS knows fewer patterns; what it cannot express is refused rather than bent.
import { t } from '../../../shared/i18n.ts';
import { el, textAt, type Xml, type XmlNode } from './xml.ts';
import { utcToWall, wallToUtc } from './timezones.ts';

const DAYS: Record<string, string> = {
  MO: 'Monday', TU: 'Tuesday', WE: 'Wednesday', TH: 'Thursday', FR: 'Friday', SA: 'Saturday', SU: 'Sunday',
};
const DAY_CODES = Object.keys(DAYS);
const codeOf = Object.fromEntries(Object.entries(DAYS).map(([code, name]) => [name, code]));
/** Groups EWS has a name for, only usable together with an ordinal ("last weekday"). */
const GROUPS: Record<string, string> = { Weekday: 'MO,TU,WE,TH,FR', WeekendDay: 'SA,SU', Day: DAY_CODES.join() };
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const ORDINALS: Record<string, string> = { 1: 'First', 2: 'Second', 3: 'Third', 4: 'Fourth', '-1': 'Last' };

const unsupported = (): never => { throw new Error(t('Exchange does not support this recurrence.')); };

/** `start`: wall clock of the first occurrence in `tz`. */
export function toEwsRecurrence(rrule: string, start: string, tz: string): Xml {
  const parts = new Map<string, string>();
  for (const part of rrule.replace(/^RRULE:/i, '').split(';').filter(Boolean)) {
    const [k, v = ''] = part.split('=');
    parts.set(k!.toUpperCase().trim(), v.toUpperCase().trim());
  }
  const supported = ['FREQ', 'INTERVAL', 'COUNT', 'UNTIL', 'BYDAY', 'BYMONTHDAY', 'BYMONTH', 'BYSETPOS', 'WKST'];
  for (const k of parts.keys()) if (!supported.includes(k)) unsupported();
  const freq = parts.get('FREQ');
  const interval = Number(parts.get('INTERVAL') ?? 1);
  if (!Number.isInteger(interval) || interval < 1) unsupported();
  const startDate = new Date(`${start.slice(0, 10)}T00:00:00Z`);
  const weekday = DAY_CODES[(startDate.getUTCDay() + 6) % 7]!;
  const byDay = parts.get('BYDAY')?.split(',').filter(Boolean) ?? [];
  const setPos = parts.get('BYSETPOS');

  const weekly = (days: string[]) => {
    if (setPos || days.some((d) => !DAYS[d])) unsupported();
    const wanted = DAY_CODES.filter((d) => days.includes(d)).map((d) => DAYS[d]).join(' ');
    return el('t:WeeklyRecurrence', null, el('t:Interval', null, interval), el('t:DaysOfWeek', null, wanted),
      el('t:FirstDayOfWeek', null, DAYS[parts.get('WKST') ?? 'MO'] ?? unsupported()));
  };
  /** "2TU", "TU" + BYSETPOS=2, or a weekday group + BYSETPOS. */
  const relative = (): [Xml, Xml] => {
    const single = /^([+-]?\d)?([A-Z]{2})$/.exec(byDay[0]!);
    let day: string | undefined, position = setPos;
    if (byDay.length === 1 && single) {
      day = DAYS[single[2]!];
      if (single[1]) {
        if (setPos) unsupported();
        position = String(Number(single[1]));
      }
    } else {
      const sorted = DAY_CODES.filter((d) => byDay.includes(d)).join();
      if (sorted.split(',').length === byDay.length) day = Object.keys(GROUPS).find((g) => GROUPS[g] === sorted);
    }
    const index = ORDINALS[position ?? ''];
    if (!day || !index) return unsupported();
    return [el('t:DaysOfWeek', null, day), el('t:DayOfWeekIndex', null, index)];
  };
  const monthDay = (): number | 'last' => {
    const text = parts.get('BYMONTHDAY');
    if (text === '-1') return 'last';
    const day = text === undefined ? startDate.getUTCDate() : Number(text);
    return Number.isInteger(day) && day >= 1 && day <= 31 ? day : unsupported();
  };
  const lastDay: [Xml, Xml] = [el('t:DaysOfWeek', null, 'Day'), el('t:DayOfWeekIndex', null, 'Last')];

  let pattern: Xml;
  if (freq === 'DAILY') {
    if (parts.has('BYMONTHDAY') || parts.has('BYMONTH')) unsupported();
    if (byDay.length && interval !== 1) unsupported();
    pattern = byDay.length ? weekly(byDay) : el('t:DailyRecurrence', null, el('t:Interval', null, interval));
  } else if (freq === 'WEEKLY') {
    if (parts.has('BYMONTHDAY') || parts.has('BYMONTH')) unsupported();
    pattern = weekly(byDay.length ? byDay : [weekday]);
  } else if (freq === 'MONTHLY' || freq === 'YEARLY') {
    if (byDay.length && parts.has('BYMONTHDAY')) unsupported();
    if (!byDay.length && setPos) unsupported();
    const day = byDay.length ? null : monthDay();
    const days = byDay.length ? relative() : lastDay;
    const month = Number(parts.get('BYMONTH') ?? startDate.getUTCMonth() + 1);
    if (freq === 'MONTHLY' && parts.has('BYMONTH')) unsupported();
    if (freq === 'YEARLY' && interval === 1) {
      const name = MONTHS[month - 1] ?? unsupported();
      pattern = typeof day === 'number'
        ? el('t:AbsoluteYearlyRecurrence', null, el('t:DayOfMonth', null, day), el('t:Month', null, name))
        : el('t:RelativeYearlyRecurrence', null, days, el('t:Month', null, name));
    } else {
      // EWS has no interval for years, but "every 24 months" is the same thing.
      if (freq === 'YEARLY' && month !== startDate.getUTCMonth() + 1) unsupported();
      const months = freq === 'YEARLY' ? interval * 12 : interval;
      if (months > 99) unsupported();
      pattern = typeof day === 'number'
        ? el('t:AbsoluteMonthlyRecurrence', null, el('t:Interval', null, months), el('t:DayOfMonth', null, day))
        : el('t:RelativeMonthlyRecurrence', null, el('t:Interval', null, months), days);
    }
  } else return unsupported();

  const first = el('t:StartDate', null, start.slice(0, 10));
  const count = parts.get('COUNT'), until = parts.get('UNTIL');
  let range = el('t:NoEndRecurrence', null, first);
  if (count) {
    if (!(Number(count) >= 1)) unsupported();
    range = el('t:NumberedRecurrence', null, first, el('t:NumberOfOccurrences', null, Number(count)));
  } else if (until) {
    const m = /^(\d{4})(\d\d)(\d\d)(?:T(\d\d)(\d\d)(\d\d)(Z)?)?$/.exec(until) ?? unsupported();
    let end = `${m[1]}-${m[2]}-${m[3]}`;
    if (m[7]) end = utcToWall(Date.parse(`${end}T${m[4]}:${m[5]}:${m[6]}Z`), tz).slice(0, 10);
    if (end < start.slice(0, 10)) end = start.slice(0, 10);
    range = el('t:EndDateRecurrence', null, first, el('t:EndDate', null, end));
  }
  return el('t:Recurrence', null, pattern, range);
}

/** `start`: wall clock of the first occurrence in `tz`. Returns null for patterns without an equivalent. */
export function fromEwsRecurrence(node: XmlNode | undefined, start: string, tz: string, allDay: boolean): string | null {
  const [pattern, range] = node?.children ?? [];
  if (!pattern || !range) return null;
  const interval = Number(textAt(pattern, 'Interval')) || 1;
  const days = textAt(pattern, 'DaysOfWeek').split(/\s+/).filter(Boolean);
  const month = MONTHS.indexOf(textAt(pattern, 'Month')) + 1 || Number(start.slice(5, 7));
  const position = Object.keys(ORDINALS).find((k) => ORDINALS[k] === textAt(pattern, 'DayOfWeekIndex')) ?? '1';
  const relative = (): string => {
    const day = days[0] ?? '';
    return GROUPS[day] ? `BYDAY=${GROUPS[day]};BYSETPOS=${position}` : `BYDAY=${position}${codeOf[day]}`;
  };
  const absolute = () => `BYMONTHDAY=${textAt(pattern, 'DayOfMonth')}`;
  const rule = (freq: string, n: number, ...rest: string[]) => [`FREQ=${freq}`, ...(n > 1 ? [`INTERVAL=${n}`] : []), ...rest].join(';');
  const monthly = (by: string) => (interval % 12 === 0 ? rule('YEARLY', interval / 12, `BYMONTH=${month}`, by) : rule('MONTHLY', interval, by));

  let out: string;
  switch (pattern.name) {
    case 'DailyRecurrence': out = rule('DAILY', interval); break;
    case 'WeeklyRecurrence': {
      const codes = days.flatMap((d) => GROUPS[d]?.split(',') ?? codeOf[d] ?? []);
      const first = codeOf[textAt(pattern, 'FirstDayOfWeek')];
      // The first day of the week only matters when weeks are skipped.
      out = rule('WEEKLY', interval, `BYDAY=${DAY_CODES.filter((d) => codes.includes(d)).join()}`, ...(first && first !== 'MO' && interval > 1 ? [`WKST=${first}`] : []));
      break;
    }
    case 'AbsoluteMonthlyRecurrence': out = monthly(absolute()); break;
    case 'RelativeMonthlyRecurrence': out = monthly(relative()); break;
    case 'AbsoluteYearlyRecurrence': out = rule('YEARLY', 1, `BYMONTH=${month}`, absolute()); break;
    case 'RelativeYearlyRecurrence': out = rule('YEARLY', 1, `BYMONTH=${month}`, relative()); break;
    default: return null;
  }
  const count = Number(textAt(range, 'NumberOfOccurrences'));
  if (count) return `${out};COUNT=${count}`;
  const end = textAt(range, 'EndDate').slice(0, 10);
  if (!end) return out;
  if (allDay) return `${out};UNTIL=${end.replaceAll('-', '')}`;
  const until = new Date(wallToUtc(end + start.slice(10), tz)).toISOString();
  return `${out};UNTIL=${until.replace(/[-:]|\.\d+/g, '')}`;
}
