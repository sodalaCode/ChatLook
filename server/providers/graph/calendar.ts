import { randomUUID } from 'node:crypto';
import { t } from '../../../shared/i18n.ts';
import type { Attendee, AttendeeStatus, EventInput, EventScope } from '../../../shared/types.ts';
import type { Provider, RemoteEvent } from '../types.ts';
import { failure, GraphError, query, seg, type GraphClient } from './client.ts';
import { address, type GraphRecipient } from './messages.ts';
import { toGraphRecurrence, toRRule, type GraphRecurrence } from './recurrence.ts';
import { htmlToText, textToHtml } from './text.ts';
import { addDays, daysBetween, epochToWall, toIana, toWindows, wallToEpoch } from './zones.ts';

interface GraphTime { dateTime: string; timeZone?: string }
interface GraphEvent {
  id: string; iCalUId?: string; subject?: string | null; location?: { displayName?: string | null } | null;
  body?: { contentType: string; content: string }; start: GraphTime; end: GraphTime; isAllDay?: boolean;
  originalStartTimeZone?: string | null; recurrence?: GraphRecurrence | null; type?: string; seriesMasterId?: string | null;
  isReminderOn?: boolean; reminderMinutesBeforeStart?: number; showAs?: string; isOnlineMeeting?: boolean; responseRequested?: boolean;
  organizer?: GraphRecipient | null; isOrganizer?: boolean; responseStatus?: { response?: string } | null;
  attendees?: (GraphRecipient & { type?: string; status?: { response?: string } })[];
}

const FIELDS = 'id,iCalUId,subject,location,body,start,end,isAllDay,originalStartTimeZone,recurrence,type,seriesMasterId,isReminderOn,'
  + 'reminderMinutesBeforeStart,showAs,isOnlineMeeting,organizer,isOrganizer,responseStatus,attendees';
const UTC = 'outlook.timezone="UTC"';
/** Events in calendars other people share are only found through their calendar. */
const calendarPath = (calendar?: string) => (calendar ? `/me/calendars/${seg(calendar)}` : '/me');
const eventPath = (id: string, calendar?: string) => `${calendarPath(calendar)}/events/${seg(id)}`;

const STATUS: Record<string, AttendeeStatus> = { accepted: 'accepted', organizer: 'accepted', tentativelyaccepted: 'tentative', declined: 'declined' };
const status = (response: string | undefined): AttendeeStatus => STATUS[response?.toLowerCase() ?? ''] ?? 'needs-action';

function instant(time: GraphTime): number {
  return wallToEpoch(time.dateTime.slice(0, 19), toIana(time.timeZone));
}

function startOf(e: GraphEvent) {
  const tz = toIana(e.originalStartTimeZone);
  const start = instant(e.start);
  // All-day events are floating: Graph reports midnight whatever zone was asked for. If a server converts them, undo that.
  const day = (t: GraphTime) => (t.dateTime.slice(11, 19) === '00:00:00' ? t.dateTime.slice(0, 10) : epochToWall(instant(t), tz).slice(0, 10));
  return e.isAllDay
    ? { tz, allDay: true, start: Date.parse(day(e.start)), end: Date.parse(day(e.end)), wall: day(e.start) }
    : { tz, allDay: false, start, end: instant(e.end), wall: epochToWall(start, tz) };
}

function toRemote(e: GraphEvent, master: GraphEvent | undefined): RemoteEvent {
  const { tz, allDay, start, end } = startOf(e);
  const series = master ?? e;
  const attendees: Attendee[] = (e.attendees ?? []).map((a) => ({ ...address(a), status: status(a.status?.response) }));
  const organizer = attendees.length && e.organizer ? address(e.organizer) : null;
  return {
    remoteId: e.id, seriesRemoteId: e.seriesMasterId ?? null,
    // Graph gives every occurrence an iCalUId of its own; invitations carry the one of the series.
    uid: series.iCalUId ?? '', title: e.subject ?? '', location: e.location?.displayName ?? '',
    description: e.body?.contentType?.toLowerCase() === 'html' ? htmlToText(e.body.content) : (e.body?.content ?? '').trim(),
    start, end, allDay, tz, rrule: toRRule(series.recurrence, startOf(series)),
    reminderMinutes: e.isReminderOn ? e.reminderMinutesBeforeStart ?? 0 : null,
    showAs: e.showAs === 'free' || e.showAs === 'tentative' || e.showAs === 'oof' ? e.showAs : e.showAs === 'workingElsewhere' ? 'free' : 'busy',
    organizer, attendees, isOrganizer: e.isOrganizer !== false,
    myStatus: e.isOrganizer === false ? status(e.responseStatus?.response) : null,
  };
}

const graphTime = (wall: string, tz: string): GraphTime => ({ dateTime: wall.length === 10 ? `${wall}T00:00:00` : wall.length === 16 ? `${wall}:00` : wall, timeZone: toWindows(tz) });
const reminder = (minutes: number | null) => (minutes === null ? { isReminderOn: false } : { isReminderOn: true, reminderMinutesBeforeStart: minutes });
const attendee = (a: { name: string; address: string }, type = 'required') => ({ type, emailAddress: { address: a.address, name: a.name || a.address } });
const recurrence = (input: EventInput) =>
  (input.rrule ? toGraphRecurrence(input.rrule, { wall: input.start, tz: input.tz, allDay: input.allDay }) : null);

const WEEK = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];

/** The rule stayed the same but the series moved by some days: "every Tuesday" follows to Wednesday, the end date stays. */
function shifted(rrule: string, from: ReturnType<typeof startOf>, startDate: string): GraphRecurrence {
  const { pattern, range } = toGraphRecurrence(rrule, from);
  const days = daysBetween(from.wall.slice(0, 10), startDate);
  if (pattern.type === 'weekly') pattern.daysOfWeek = pattern.daysOfWeek!.map((d) => WEEK[(((WEEK.indexOf(d) + days) % 7) + 7) % 7]!);
  if (pattern.dayOfMonth) pattern.dayOfMonth = Number(startDate.slice(8));
  if (pattern.month) pattern.month = Number(startDate.slice(5, 7));
  return { pattern, range: { ...range, startDate } };
}

/** Teams keeps the join information in the body behind a ruler of underscores; losing it would take the meeting offline. */
function bodyFor(description: string, current: GraphEvent | null) {
  const old = current?.body?.content ?? '';
  const ruler = current?.isOnlineMeeting ? /<(?:div|p)\b[^>]*>(?:\s*<span\b[^>]*>)?\s*_{20,}/i.exec(old) : null;
  if (!ruler) return { contentType: 'text', content: description };
  const meeting = old.slice(ruler.index).replace(/<\/body>[\s\S]*$/i, '');
  const own = description.split(/\n?_{20,}/)[0]!.trimEnd();
  return { contentType: 'html', content: `<html><body>${own ? textToHtml(own) : ''}<br>${meeting}</body></html>` };
}

export function createCalendar(client: GraphClient): NonNullable<Provider['calendar']> {
  const load = (id: string, calendar?: string) => client.get<GraphEvent>(`${eventPath(id, calendar)}${query({ $select: FIELDS })}`, { prefer: [UTC] });

  async function mastersOf(events: GraphEvent[], calendar?: string): Promise<Map<string, GraphEvent>> {
    const ids = [...new Set(events.map((e) => e.seriesMasterId).filter((id): id is string => !!id))];
    const select = query({ $select: 'id,iCalUId,start,end,isAllDay,originalStartTimeZone,recurrence' });
    const answers = await client.batch<GraphEvent>(ids.map((id) => ({ method: 'GET', path: eventPath(id, calendar) + select, prefer: [UTC] })));
    const masters = new Map<string, GraphEvent>();
    answers.forEach((answer, i) => {
      if (answer.ok) masters.set(ids[i]!, answer.body);
      else if (answer.status !== 404) throw failure(answer.status, answer.body);
    });
    return masters;
  }

  /** The event a change applies to: the series master for scope "series", else the event itself. */
  async function target(remoteId: string, scope: EventScope, calendar?: string): Promise<{ event: GraphEvent; clicked: GraphEvent }> {
    const clicked = await load(remoteId, calendar);
    return { clicked, event: scope === 'series' && clicked.seriesMasterId ? await load(clicked.seriesMasterId, calendar) : clicked };
  }

  /**
   * An edit of the whole series usually starts from one occurrence and carries its date.
   * The series must keep its own first day, shifted as far as the user moved the occurrence.
   */
  function onMaster(input: EventInput, master: GraphEvent, clicked: GraphEvent): EventInput {
    const day = input.start.slice(0, 10);
    const first = startOf(master).wall.slice(0, 10);
    if (master.id === clicked.id || day === first) return input;
    const from = startOf(clicked);
    const shift = daysBetween(from.allDay || input.allDay ? from.wall.slice(0, 10) : epochToWall(from.start, input.tz).slice(0, 10), day);
    const start = addDays(first, shift);
    const end = addDays(start, daysBetween(day, input.end.slice(0, 10)));
    return { ...input, start: start + input.start.slice(10), end: end + input.end.slice(10) };
  }

  /** Only real differences are sent, so that what this app does not show (optional attendees, room details, formatting) survives. */
  function changes(input: EventInput, current: GraphEvent, scope: EventScope): Record<string, unknown> {
    const before = toRemote(current, undefined);
    const patch: Record<string, unknown> = {};
    if (input.title !== before.title) patch.subject = input.title;
    if (input.location !== before.location) patch.location = { displayName: input.location };
    if (input.description.trim() !== before.description) patch.body = bodyFor(input.description, current);
    if (input.showAs !== before.showAs) patch.showAs = input.showAs;
    if (input.reminderMinutes !== before.reminderMinutes) Object.assign(patch, reminder(input.reminderMinutes));

    const zone = input.allDay ? 'UTC' : input.tz;
    const moved = input.allDay !== before.allDay || wallToEpoch(input.start, zone) !== before.start || wallToEpoch(input.end, zone) !== before.end
      || (!input.allDay && toWindows(input.tz) !== toWindows(before.tz));
    if (moved) Object.assign(patch, { isAllDay: input.allDay, start: graphTime(input.start, input.tz), end: graphTime(input.end, input.tz) });

    if (scope === 'series') {
      const day = input.start.slice(0, 10); const from = startOf(current);
      if ((input.rrule || null) !== before.rrule) patch.recurrence = recurrence(input);
      else if (before.rrule && day !== from.wall.slice(0, 10)) patch.recurrence = shifted(before.rrule, from, day);
    }

    const old = new Map((current.attendees ?? []).map((a) => [address(a).address.toLowerCase(), a]));
    const wanted = new Set(input.attendees.map((a) => a.address.toLowerCase()));
    if (wanted.size !== old.size || [...wanted].some((a) => !old.has(a))) {
      patch.attendees = input.attendees.map((a) => attendee(a, old.get(a.address.toLowerCase())?.type));
    }
    return patch;
  }

  return {
    async calendars() {
      const list = await client.all<{ id: string; name?: string; hexColor?: string; canEdit?: boolean; isDefaultCalendar?: boolean }>(`/me/calendars${query({ $select: 'id,name,hexColor,canEdit,isDefaultCalendar', $top: 100 })}`);
      return list.map((c) => ({ remoteId: c.id, name: c.name ?? '', color: /^#[0-9a-f]{6}$/i.test(c.hexColor ?? '') ? c.hexColor! : '', writable: c.canEdit !== false, primary: !!c.isDefaultCalendar }));
    },

    async list(from, to, calendar) {
      const path = `${calendarPath(calendar)}/calendarView${query({ startDateTime: new Date(from).toISOString(), endDateTime: new Date(to).toISOString(), $select: FIELDS, $top: 200 })}`;
      const events = await client.all<GraphEvent>(path, { prefer: [UTC] });
      const masters = await mastersOf(events, calendar);
      return events.map((e) => toRemote(e, e.seriesMasterId ? masters.get(e.seriesMasterId) : undefined));
    },

    async create(input, calendar) {
      await client.send('POST', `${calendarPath(calendar)}/events`, {
        json: {
          subject: input.title, body: bodyFor(input.description, null), location: { displayName: input.location },
          isAllDay: input.allDay, start: graphTime(input.start, input.tz), end: graphTime(input.end, input.tz),
          showAs: input.showAs, ...reminder(input.reminderMinutes), attendees: input.attendees.map((a) => attendee(a)),
          ...(input.rrule && { recurrence: recurrence(input) }), transactionId: randomUUID(),
        },
        idempotent: true, // the transactionId makes the server recognize a repetition
      });
    },

    async update(remoteId, input, scope, calendar) {
      const { event, clicked } = await target(remoteId, scope, calendar);
      const patch = changes(scope === 'series' ? onMaster(input, event, clicked) : input, event, scope);
      // Not repeated after an unclear outcome: attendees might get the update twice.
      if (Object.keys(patch).length) await client.send('PATCH', eventPath(event.id, calendar), { json: patch, idempotent: false });
    },

    async remove(remoteId, scope, calendar) {
      try {
        const { event } = await target(remoteId, scope, calendar);
        if (event.isOrganizer !== false && event.attendees?.length) await client.send('POST', `${eventPath(event.id, calendar)}/cancel`, { json: {} });
        else await client.send('DELETE', eventPath(event.id, calendar));
      } catch (error) {
        if (!(error instanceof GraphError) || error.status !== 404) throw error; // already gone
      }
    },

    async freeBusy(addresses, from, to) {
      const time = (ms: number) => ({ dateTime: new Date(ms).toISOString().slice(0, 19), timeZone: 'UTC' });
      const out: ({ start: number; end: number }[] | null)[] = [];
      for (let i = 0; i < addresses.length; i += 20) {
        const schedules = addresses.slice(i, i + 20);
        const answer = await client.send('POST', '/me/calendar/getSchedule', { json: { schedules, startTime: time(from), endTime: time(to), availabilityViewInterval: 30 }, prefer: [UTC], idempotent: true });
        const found = new Map<string, any>((answer?.value ?? []).map((s: any) => [String(s.scheduleId).toLowerCase(), s]));
        for (const a of schedules) {
          const s = found.get(a.toLowerCase());
          out.push(!s || s.error || !s.scheduleItems ? null
            : s.scheduleItems.filter((x: any) => !['free', 'workingElsewhere'].includes(x.status)).map((x: any) => ({ start: instant(x.start), end: instant(x.end) })));
        }
      }
      return out;
    },

    async respond(inviteId, answer, comment) {
      const message = await client.get(`/me/messages/${seg(inviteId)}?$expand=microsoft.graph.eventMessage/event`);
      const event = message?.event;
      if (!event?.id) throw new Error(t('There is no event in the calendar for this invitation. It may have been withdrawn or already declined.'));
      const action = { accepted: 'accept', tentative: 'tentativelyAccept', declined: 'decline' }[answer];
      // Graph refuses to send an answer the organizer did not ask for.
      await client.send('POST', `${eventPath(event.id)}/${action}`, { json: { comment, sendResponse: event.responseRequested !== false } });
    },
  };
}

