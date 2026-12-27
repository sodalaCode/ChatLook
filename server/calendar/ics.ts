import ICAL from 'ical.js';
import type { Address, Attendee, AttendeeStatus } from '../../shared/types.ts';
import { localToUtc, utcToLocal, validTz } from './time.ts';

export interface IcsEvent {
  uid: string; title: string; location: string; description: string;
  start: string; end: string; tz: string; allDay: boolean; // wall clock in tz; all-day dates with exclusive end
  startUtc: number; endUtc: number;
  rrule: string | null; exdates: string[]; reminderMinutes: number | null;
  organizer: Address | null; attendees: Attendee[]; sequence: number; cancelled: boolean;
  /** Set when this describes a changed date of a series: the original start. */
  recurrence: { local: string; utc: number } | null;
}

/** Outlook writes Windows zone names into invitations. */
const WINDOWS: Record<string, string> = {
  'W. Europe Standard Time': 'Europe/Berlin', 'Central European Standard Time': 'Europe/Warsaw', 'Central Europe Standard Time': 'Europe/Budapest',
  'Romance Standard Time': 'Europe/Paris', 'GMT Standard Time': 'Europe/London', 'Greenwich Standard Time': 'Atlantic/Reykjavik', 'E. Europe Standard Time': 'Europe/Chisinau',
  'FLE Standard Time': 'Europe/Kiev', 'GTB Standard Time': 'Europe/Bucharest', 'Turkey Standard Time': 'Europe/Istanbul', 'Russian Standard Time': 'Europe/Moscow',
  'Eastern Standard Time': 'America/New_York', 'Central Standard Time': 'America/Chicago', 'Mountain Standard Time': 'America/Denver', 'Pacific Standard Time': 'America/Los_Angeles',
  'India Standard Time': 'Asia/Kolkata', 'China Standard Time': 'Asia/Shanghai', 'Tokyo Standard Time': 'Asia/Tokyo', 'Singapore Standard Time': 'Asia/Singapore',
  'Arabian Standard Time': 'Asia/Dubai', 'AUS Eastern Standard Time': 'Australia/Sydney', 'UTC': 'UTC',
};
const STATUS: Record<string, AttendeeStatus> = { ACCEPTED: 'accepted', TENTATIVE: 'tentative', DECLINED: 'declined' };
const systemTz = () => Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';

const person = (p: InstanceType<typeof ICAL.Property>): Address => ({
  name: String(p.getParameter('cn') ?? '').replace(/^"|"$/g, ''), address: String(p.getFirstValue() ?? '').replace(/^mailto:/i, ''),
});

export function parseIcs(text: string): { method: string; events: IcsEvent[] } {
  const root = new ICAL.Component(ICAL.parse(text));
  const zones = new Map(root.getAllSubcomponents('vtimezone').map((z) => [String(z.getFirstPropertyValue('tzid')), new ICAL.Timezone(z)]));
  const events = root.getAllSubcomponents('vevent').flatMap((v): IcsEvent[] => {
    const ev = new ICAL.Event(v);
    if (!ev.startDate) return [];
    const allDay = ev.startDate.isDate;
    const tzidOf = (name: string) => String(v.getFirstProperty(name)?.getParameter('tzid') ?? '');
    const known = validTz(WINDOWS[tzidOf('dtstart')] ?? tzidOf('dtstart'));
    // Unknown zone names are resolved with the definition inside the file and stored in local time.
    const tz = known ?? systemTz();
    const at = (t: InstanceType<typeof ICAL.Time>, tzid = tzidOf('dtstart')) => {
      const wall = t.toString().slice(0, 16);
      if (allDay) return { local: wall.slice(0, 10), utc: Date.parse(`${wall.slice(0, 10)}T00:00:00Z`) };
      if (t.zone === ICAL.Timezone.utcTimezone) { const utc = Date.parse(t.toString()); return { local: utcToLocal(utc, tz), utc }; }
      const zone = zones.get(tzid), own = validTz(WINDOWS[tzid] ?? tzid);
      const utc = own ? localToUtc(wall, own) : zone ? Date.parse(t.convertToZone.call(Object.assign(t.clone(), { zone }), ICAL.Timezone.utcTimezone).toString()) : localToUtc(wall, tz);
      return { local: own === tz ? wall : utcToLocal(utc, tz), utc };
    };
    const start = at(ev.startDate), end = at(ev.endDate, tzidOf('dtend') || undefined);
    const recurrence = v.getFirstPropertyValue('recurrence-id');
    const alarm = v.getFirstSubcomponent('valarm')?.getFirstPropertyValue('trigger');
    const organizer = v.getFirstProperty('organizer');
    const rrule = v.getFirstPropertyValue('rrule');
    return [{
      uid: ev.uid, title: ev.summary ?? '', location: ev.location ?? '', description: ev.description ?? '',
      start: start.local, end: end.local, tz, allDay, startUtc: start.utc, endUtc: Math.max(end.utc, start.utc + (allDay ? 86_400_000 : 0)),
      rrule: rrule ? String(rrule) : null,
      exdates: v.getAllProperties('exdate').flatMap((p) => p.getValues()).map((t) => at(t as InstanceType<typeof ICAL.Time>, tzidOf('exdate') || undefined).local),
      reminderMinutes: alarm instanceof ICAL.Duration ? Math.max(0, Math.round(-alarm.toSeconds() / 60)) : null,
      organizer: organizer ? person(organizer) : null,
      attendees: v.getAllProperties('attendee').map((p) => ({ ...person(p), status: STATUS[String(p.getParameter('partstat') ?? '').toUpperCase()] ?? 'needs-action' })),
      sequence: Number(v.getFirstPropertyValue('sequence') ?? 0), cancelled: String(v.getFirstPropertyValue('status') ?? '').toUpperCase() === 'CANCELLED',
      recurrence: recurrence instanceof ICAL.Time ? at(recurrence, tzidOf('recurrence-id') || undefined) : null,
    }];
  });
  return { method: String(root.getFirstPropertyValue('method') ?? 'PUBLISH').toUpperCase(), events };
}

const esc = (s: string) => s.replace(/\\/g, '\\\\').replace(/\r?\n/g, '\\n').replace(/([,;])/g, '\\$1');
const param = (s: string) => `"${s.replace(/["\r\n]/g, '')}"`;
function fold(line: string): string {
  const out: string[] = [];
  let cur = '', size = 0;
  for (const ch of line) {
    const n = Buffer.byteLength(ch);
    if (size + n > 73) { out.push(cur); cur = ' '; size = 1; }
    cur += ch; size += n;
  }
  return [...out, cur].join('\r\n');
}
const stamp = (ms: number) => new Date(ms).toISOString().replace(/[-:]|\.\d{3}/g, '');
const wall = (local: string) => `${local.replace(/[-:]/g, '')}${local.length === 16 ? '00' : ''}`;

/** VTIMEZONE built from the runtime's zone data: one entry per offset change in the years around the event. */
function vtimezone(tz: string, around: number): string[] {
  const offset = (t: number) => Math.round((Date.parse(`${utcToLocal(t, tz)}:00Z`) - Math.floor(t / 60_000) * 60_000) / 60_000);
  const fmt = (min: number) => `${min < 0 ? '-' : '+'}${String(Math.floor(Math.abs(min) / 60)).padStart(2, '0')}${String(Math.abs(min) % 60).padStart(2, '0')}`;
  const from = Date.UTC(new Date(around).getUTCFullYear() - 1, 0, 1), to = Date.UTC(new Date(around).getUTCFullYear() + 5, 0, 1);
  const standard = Math.min(offset(Date.UTC(2026, 0, 1)), offset(Date.UTC(2026, 6, 1)));
  const lines = ['BEGIN:VTIMEZONE', `TZID:${tz}`];
  const add = (at: number, before: number, after: number) => {
    const kind = after > standard ? 'DAYLIGHT' : 'STANDARD';
    lines.push(`BEGIN:${kind}`, `DTSTART:${stamp(at + before * 60_000).replace('Z', '')}`, `TZOFFSETFROM:${fmt(before)}`, `TZOFFSETTO:${fmt(after)}`, `END:${kind}`);
  };
  add(from, offset(from), offset(from));
  for (let t = from; t < to; t += 86_400_000) {
    let lo = t, hi = t + 86_400_000;
    if (offset(lo) === offset(hi)) continue;
    while (hi - lo > 60_000) { const mid = lo + Math.floor((hi - lo) / 120_000) * 60_000; if (offset(mid) === offset(t)) lo = mid; else hi = mid; }
    add(hi, offset(t), offset(hi));
  }
  return [...lines, 'END:VTIMEZONE'];
}

export function buildIcs(method: 'REQUEST' | 'REPLY' | 'CANCEL' | 'PUBLISH', events: IcsEvent[]): string {
  const zones = [...new Set(events.filter((e) => !e.allDay && e.tz !== 'UTC').map((e) => e.tz))];
  const lines = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//ChatLook//DE', 'CALSCALE:GREGORIAN', `METHOD:${method}`,
    ...zones.flatMap((z) => vtimezone(z, events.find((e) => e.tz === z)!.startUtc))];
  for (const e of events) {
    const when = (name: string, local: string) => (e.allDay ? `${name};VALUE=DATE:${wall(local)}` : e.tz === 'UTC' ? `${name}:${wall(local)}Z` : `${name};TZID=${e.tz}:${wall(local)}`);
    lines.push('BEGIN:VEVENT', `UID:${e.uid}`, `DTSTAMP:${stamp(Date.now())}`, `SEQUENCE:${e.sequence}`, when('DTSTART', e.start), when('DTEND', e.end), `SUMMARY:${esc(e.title)}`,
      ...(e.location ? [`LOCATION:${esc(e.location)}`] : []), ...(e.description ? [`DESCRIPTION:${esc(e.description)}`] : []),
      ...(e.recurrence ? [when('RECURRENCE-ID', e.recurrence.local)] : []), ...(e.rrule ? [`RRULE:${e.rrule}`] : []), ...e.exdates.map((d) => when('EXDATE', d)), `STATUS:${method === 'CANCEL' ? 'CANCELLED' : 'CONFIRMED'}`,
      ...(e.organizer ? [`ORGANIZER;CN=${param(e.organizer.name || e.organizer.address)}:mailto:${e.organizer.address}`] : []),
      ...e.attendees.map((a) => `ATTENDEE;CN=${param(a.name || a.address)};PARTSTAT=${a.status === 'needs-action' ? 'NEEDS-ACTION' : a.status.toUpperCase()}${method === 'REQUEST' ? ';RSVP=TRUE' : ''}:mailto:${a.address}`),
      ...(method === 'PUBLISH' || method === 'REQUEST' ? e.reminderMinutes !== null ? ['BEGIN:VALARM', 'ACTION:DISPLAY', `DESCRIPTION:${esc(e.title)}`, `TRIGGER:-PT${e.reminderMinutes}M`, 'END:VALARM'] : [] : []),
      'END:VEVENT');
  }
  return [...lines, 'END:VCALENDAR'].map(fold).join('\r\n') + '\r\n';
}
