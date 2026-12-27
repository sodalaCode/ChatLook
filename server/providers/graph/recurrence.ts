// RRULE <-> Graph patternedRecurrence. Graph knows six patterns; anything beyond them is refused, not approximated.
import { t } from '../../../shared/i18n.ts';
import { addDays, epochToWall, wallToEpoch } from './zones.ts';

export interface GraphRecurrence {
  pattern: {
    type: 'daily' | 'weekly' | 'absoluteMonthly' | 'relativeMonthly' | 'absoluteYearly' | 'relativeYearly';
    interval: number; month?: number; dayOfMonth?: number; daysOfWeek?: string[]; firstDayOfWeek?: string; index?: string;
  };
  range: { type: 'noEnd' | 'endDate' | 'numbered'; startDate: string; endDate?: string; numberOfOccurrences?: number; recurrenceTimeZone?: string };
}
/** Start of the series as wall clock ("2026-12-27T10:00:00", all-day: "2026-12-27") in `tz`. */
export interface SeriesStart { wall: string; tz: string; allDay: boolean }

const DAYS = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];
const CODES = ['SU', 'MO', 'TU', 'WE', 'TH', 'FR', 'SA'];
const INDEX: Record<string, number> = { first: 1, second: 2, third: 3, fourth: 4, last: -1 };
const indexName = (n: number) => Object.keys(INDEX).find((k) => INDEX[k] === n);
const code = (day: string) => CODES[DAYS.indexOf(day.toLowerCase())]!;

const unsupported = () => new Error(t('Microsoft 365 does not support this recurrence.'));

export function toGraphRecurrence(rrule: string, start: SeriesStart): GraphRecurrence {
  const rule = new Map(rrule.replace(/^RRULE:/i, '').split(';').filter(Boolean).map((part) => {
    const [key = '', value = ''] = part.toUpperCase().split('=');
    return [key.trim(), value.trim()] as const;
  }));
  const known = new Set(['FREQ', 'INTERVAL', 'COUNT', 'UNTIL', 'BYDAY', 'BYMONTHDAY', 'BYMONTH', 'BYSETPOS', 'WKST']);
  if ([...rule.keys()].some((key) => !known.has(key))) throw unsupported();

  const startDate = start.wall.slice(0, 10);
  const number = (key: string): number | undefined => {
    const value = rule.get(key);
    if (value === undefined) return undefined;
    if (!/^[+-]?\d+$/.test(value)) throw unsupported(); // lists such as BYMONTHDAY=1,15 have no counterpart
    return Number(value);
  };

  const days = (rule.get('BYDAY') ?? '').split(',').filter(Boolean).map((part) => {
    const match = /^([+-]?\d+)?(SU|MO|TU|WE|TH|FR|SA)$/.exec(part);
    if (!match) throw unsupported();
    return { nth: match[1] ? Number(match[1]) : null, name: DAYS[CODES.indexOf(match[2]!)]! };
  });
  const names = days.map((d) => d.name);
  const interval = number('INTERVAL') ?? 1;
  if (interval < 1) throw unsupported();
  const monthDay = number('BYMONTHDAY');
  const month = number('BYMONTH');
  const setPos = number('BYSETPOS');
  const plain = (...allowed: string[]) => {
    if (['BYMONTHDAY', 'BYMONTH', 'BYSETPOS'].some((key) => rule.has(key) && !allowed.includes(key)) || days.some((d) => d.nth !== null)) throw unsupported();
  };
  const weekly = () => ({
    type: 'weekly' as const, interval,
    daysOfWeek: names.length ? names : [DAYS[new Date(`${startDate}T00:00Z`).getUTCDay()]!],
    firstDayOfWeek: DAYS[CODES.indexOf(rule.get('WKST') ?? 'MO')] ?? 'monday',
  });
  const position = () => {
    const nths = new Set(days.map((d) => d.nth ?? setPos ?? null));
    const index = nths.size === 1 ? indexName([...nths][0] ?? 0) : undefined;
    // "1MO,1TU" is two dates a month, while Graph would take the first of either day.
    if (!index || monthDay !== undefined || (days.length > 1 && days.some((d) => d.nth !== null))) throw unsupported();
    return { daysOfWeek: names, index };
  };
  const dayOfMonth = () => {
    if (setPos !== undefined) throw unsupported();
    const day = monthDay ?? Number(startDate.slice(8));
    if (day === -1) return 31; // Exchange moves the 31st to the last day of shorter months
    if (day < 1 || day > 31) throw unsupported();
    return day;
  };

  let pattern: GraphRecurrence['pattern'];
  switch (rule.get('FREQ')) {
    case 'DAILY':
      plain();
      if (days.length && interval !== 1) throw unsupported();
      pattern = days.length ? weekly() : { type: 'daily', interval };
      break;
    case 'WEEKLY': plain(); pattern = weekly(); break;
    case 'MONTHLY':
      if (month !== undefined) throw unsupported();
      pattern = days.length ? { type: 'relativeMonthly', interval, ...position() } : { type: 'absoluteMonthly', interval, dayOfMonth: dayOfMonth() };
      break;
    case 'YEARLY': {
      const m = month ?? Number(startDate.slice(5, 7));
      if (m < 1 || m > 12 || (month === undefined && days.length)) throw unsupported();
      pattern = days.length ? { type: 'relativeYearly', interval, month: m, ...position() } : { type: 'absoluteYearly', interval, month: m, dayOfMonth: dayOfMonth() };
      break;
    }
    default: throw unsupported();
  }

  const count = number('COUNT');
  const until = rule.get('UNTIL');
  let range: GraphRecurrence['range'] = { type: 'noEnd', startDate };
  if (count !== undefined) range = { type: 'numbered', startDate, numberOfOccurrences: count };
  else if (until) range = { type: 'endDate', startDate, endDate: lastDate(until, start) };
  return { pattern, range };
}

/** The last local date on which an occurrence may start under this UNTIL. */
function lastDate(until: string, start: SeriesStart): string {
  const match = /^(\d{4})(\d\d)(\d\d)(?:T(\d\d)(\d\d)(\d\d)(Z?))?$/.exec(until);
  if (!match) throw unsupported();
  const date = `${match[1]}-${match[2]}-${match[3]}`;
  if (match[4] === undefined || start.allDay) return date;
  const time = `${match[4]}:${match[5]}:${match[6]}`;
  const limit = match[7] ? Date.parse(`${date}T${time}Z`) : wallToEpoch(`${date}T${time}`, start.tz);
  const local = epochToWall(limit, start.tz).slice(0, 10);
  return wallToEpoch(`${local}T${start.wall.slice(11) || '00:00'}`, start.tz) <= limit ? local : addDays(local, -1);
}

/** Returns null for a pattern this app does not know. */
export function toRRule(recurrence: GraphRecurrence | null | undefined, start: SeriesStart): string | null {
  if (!recurrence?.pattern) return null;
  const { pattern: p, range } = recurrence;
  const parts: string[] = [];
  const interval = (p.interval ?? 1) > 1 ? [`INTERVAL=${p.interval}`] : [];
  const list = (p.daysOfWeek ?? []).map(code);
  const relative = () => {
    const nth = INDEX[p.index ?? 'first'] ?? 1;
    return list.length === 1 ? [`BYDAY=${nth}${list[0]}`] : [`BYDAY=${list.join(',')}`, `BYSETPOS=${nth}`];
  };
  switch (p.type) {
    case 'daily': parts.push('FREQ=DAILY', ...interval); break;
    case 'weekly':
      parts.push('FREQ=WEEKLY', ...interval, `BYDAY=${list.join(',')}`);
      // Only matters when weeks are skipped; Monday is the default of RFC 5545.
      if (interval.length && p.firstDayOfWeek && p.firstDayOfWeek !== 'monday') parts.push(`WKST=${code(p.firstDayOfWeek)}`);
      break;
    case 'absoluteMonthly': parts.push('FREQ=MONTHLY', ...interval, `BYMONTHDAY=${p.dayOfMonth}`); break;
    case 'relativeMonthly': parts.push('FREQ=MONTHLY', ...interval, ...relative()); break;
    case 'absoluteYearly': parts.push('FREQ=YEARLY', ...interval, `BYMONTH=${p.month}`, `BYMONTHDAY=${p.dayOfMonth}`); break;
    case 'relativeYearly': parts.push('FREQ=YEARLY', ...interval, `BYMONTH=${p.month}`, ...relative()); break;
    default: return null;
  }
  if (range?.type === 'numbered') parts.push(`COUNT=${range.numberOfOccurrences}`);
  if (range?.type === 'endDate' && range.endDate) {
    const compact = (iso: string) => iso.replace(/[-:]/g, '').replace(/\.\d+/, '');
    parts.push(`UNTIL=${start.allDay ? compact(range.endDate)
      : compact(new Date(wallToEpoch(`${range.endDate}T${start.wall.slice(11) || '00:00'}`, start.tz)).toISOString())}`);
  }
  return parts.join(';');
}
