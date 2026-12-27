import { t } from '../../../shared/i18n.ts';
import type { Address, Attendee, AttendeeStatus, EventInput, EventScope } from '../../../shared/types.ts';
import type { Busy, RemoteCalendar, RemoteEvent } from '../types.ts';
import { EwsError, isTransient } from './errors.ts';
import { cleanText } from './html.ts';
import { fromEwsRecurrence, toEwsRecurrence } from './recurrence.ts';
import { addDays, dayNumber, ianaZone, nearestDate, utcToWall, wallToUtc, windowsZone } from './timezones.ts';
import { el, find, isTrue, textAt, type Xml, type XmlNode } from './xml.ts';
import {
  changeKeyOf, chunks, deleteField, field, formatDate, getItem, folderId, idOf, itemId, itemOf, itemShape, parseDate, setField, wellKnown,
  type EwsClient,
} from './client.ts';

const VIEW_PROPS = [
  'item:Subject', 'item:ReminderIsSet', 'item:ReminderMinutesBeforeStart',
  'calendar:Start', 'calendar:End', 'calendar:IsAllDayEvent', 'calendar:LegacyFreeBusyStatus', 'calendar:Location', 'calendar:IsMeeting',
  'calendar:CalendarItemType', 'calendar:MyResponseType', 'calendar:UID',
].map(field);
// These cannot be requested from FindItem.
const DETAIL_PROPS = [...VIEW_PROPS, ...[
  'item:Body', 'calendar:Organizer', 'calendar:RequiredAttendees', 'calendar:OptionalAttendees', 'calendar:Resources', 'calendar:Recurrence',
  'calendar:StartTimeZone',
].map(field)];
const DETAILS = { body: 'Text', props: DETAIL_PROPS } as const;

const DAY = 86_400_000;
const MAX_VIEW = 730 * DAY; // the server refuses more than two years at once
const MAX_ITEMS = 1000; // limit of the default throttling policy
const GET_CHUNK = 50;
const GROUPS = ['RequiredAttendees', 'OptionalAttendees', 'Resources'] as const;

const BUSY = { busy: 'Busy', free: 'Free', tentative: 'Tentative', oof: 'OOF' } as const;
const showAs = (text: string): RemoteEvent['showAs'] => (
  text === 'OOF' ? 'oof' : text === 'Tentative' ? 'tentative' : text === 'Free' || text === 'WorkingElsewhere' ? 'free' : 'busy');
const status = (text: string): AttendeeStatus => (
  text === 'Accept' || text === 'Organizer' ? 'accepted' : text === 'Tentative' ? 'tentative' : text === 'Decline' ? 'declined' : 'needs-action');

const attendeesIn = (item: XmlNode | undefined, group: string): Attendee[] => (find(item, group)?.children ?? []).map((a) => ({
  name: textAt(a, 'Mailbox', 'Name'), address: textAt(a, 'Mailbox', 'EmailAddress'), status: status(textAt(a, 'ResponseType')),
}));
const zoneOf = (item: XmlNode | undefined) => find(item, 'StartTimeZone')?.attrs.Id ?? '';
const typeOf = (item: XmlNode | undefined) => textAt(item, 'CalendarItemType');
const isPartOfSeries = (item: XmlNode | undefined) => /^(Occurrence|Exception)$/.test(typeOf(item));

/** `item` supplies the occurrence, `details` (possibly the master of the series) what FindItem cannot deliver. */
function toEvent(item: XmlNode, details: XmlNode, master: XmlNode | null): RemoteEvent {
  const tz = ianaZone(zoneOf(details) || zoneOf(master ?? undefined)) ?? 'UTC';
  const allDay = isTrue(item, 'IsAllDayEvent');
  // All-day events are stored as midnight in their own zone.
  const time = (name: string) => {
    const utc = parseDate(textAt(item, name));
    return allDay ? nearestDate(Date.parse(`${utcToWall(utc, tz)}Z`)) : utc;
  };
  const response = textAt(item, 'MyResponseType');
  const isOrganizer = response === 'Organizer' || !isTrue(item, 'IsMeeting');
  const organizer = find(details, 'Organizer', 'Mailbox');
  const series = master ?? (typeOf(details) === 'RecurringMaster' ? details : null);
  return {
    remoteId: idOf(item), seriesRemoteId: master ? idOf(master) : null,
    uid: textAt(item, 'UID'), title: textAt(item, 'Subject'), location: textAt(item, 'Location'), description: cleanText(textAt(details, 'Body')),
    start: time('Start'), end: time('End'), allDay, tz,
    rrule: series && fromEwsRecurrence(find(series, 'Recurrence'), utcToWall(parseDate(textAt(series, 'Start')), tz), tz, allDay),
    reminderMinutes: isTrue(item, 'ReminderIsSet') ? Number(textAt(item, 'ReminderMinutesBeforeStart')) || 0 : null,
    showAs: showAs(textAt(item, 'LegacyFreeBusyStatus')),
    organizer: organizer ? { name: textAt(organizer, 'Name'), address: textAt(organizer, 'EmailAddress') } : null,
    attendees: GROUPS.flatMap((g) => attendeesIn(details, g)),
    isOrganizer, myStatus: isOrganizer || response === 'Unknown' || !response ? null : status(response),
  };
}

/** Input with its times resolved; all-day events run from midnight to midnight in their zone. */
function timesOf(e: EventInput): { start: string; end: string; startUtc: number; endUtc: number; zone: string } {
  const start = e.allDay ? e.start.slice(0, 10) : e.start;
  let end = e.allDay ? e.end.slice(0, 10) : e.end;
  if (e.allDay && end <= start) end = addDays(start, 1);
  const startUtc = wallToUtc(start, e.tz), endUtc = wallToUtc(end, e.tz);
  if (endUtc < startUtc) throw new Error(t('The event ends before it starts.'));
  return { start, end, startUtc, endUtc, zone: windowsZone(e.tz) };
}

const attendeeList = (group: string, list: Address[]): Xml => el(`t:${group}`, null, list.map((a) => el('t:Attendee', null,
  el('t:Mailbox', null, el('t:Name', null, a.name || a.address), el('t:EmailAddress', null, a.address)))));
const textBody = (text: string): Xml => el('t:Body', { BodyType: 'Text' }, text);
const reminder = (minutes: number | null): Xml[] => [
  el('t:ReminderIsSet', null, String(minutes !== null)), ...(minutes === null ? [] : [el('t:ReminderMinutesBeforeStart', null, minutes)])];

const place = (calendar?: string): Xml => (calendar ? folderId(calendar) : wellKnown('calendar'));

export class EwsCalendar {
  readonly #client: EwsClient;
  constructor(client: EwsClient) { this.#client = client; }

  async calendars(): Promise<RemoteCalendar[]> {
    const idOfFolder = (n: XmlNode | undefined) => find(n, 'FolderId')?.attrs.Id ?? '';
    const known = await this.#client.call(el('m:GetFolder', null, el('m:FolderShape', null, el('t:BaseShape', null, 'Default')),
      el('m:FolderIds', null, wellKnown('calendar'), wellKnown('deleteditems'))), { idempotent: true });
    if (known[0]!.error) throw known[0]!.error;
    const [main, trash] = known.map((m) => find(m.node, 'Folders')?.children[0]);
    const out: RemoteCalendar[] = [{ remoteId: idOfFolder(main), name: textAt(main, 'DisplayName'), color: '', writable: true, primary: true }];
    for (let offset = 0; ;) {
      const page = find(await this.#client.one(el('m:FindFolder', { Traversal: 'Deep' },
        el('m:FolderShape', null, el('t:BaseShape', null, 'IdOnly'), el('t:AdditionalProperties', null, field('folder:DisplayName'), field('folder:ParentFolderId'), field('folder:FolderClass'))),
        el('m:IndexedPageFolderView', { MaxEntriesReturned: 500, Offset: offset, BasePoint: 'Beginning' }),
        el('m:ParentFolderIds', null, wellKnown('msgfolderroot'))), { idempotent: true }), 'RootFolder');
      const nodes = find(page, 'Folders')?.children ?? [];
      for (const n of nodes) {
        const type = textAt(n, 'FolderClass'), id = idOfFolder(n);
        if (n.name !== 'CalendarFolder' || id === out[0]!.remoteId || find(n, 'ParentFolderId')?.attrs.Id === idOfFolder(trash)) continue;
        out.push({ remoteId: id, name: textAt(n, 'DisplayName'), color: '', writable: !type || type === 'IPF.Appointment', primary: false }); // others: birthdays and the like
      }
      offset = Number(page?.attrs.IndexedPagingOffset) || offset + nodes.length;
      if (!nodes.length || page?.attrs.IncludesLastItemInRange !== 'false') return out;
    }
  }

  async freeBusy(addresses: string[], from: number, to: number): Promise<(Busy[] | null)[]> {
    const change = (name: string, order: number, month: number, day: string) => el(name, null, el('t:Bias', null, 0), el('t:Time', null, '00:00:00'), el('t:DayOrder', null, order), el('t:Month', null, month), el('t:DayOfWeek', null, day));
    const time = (ms: number) => new Date(ms).toISOString().slice(0, 19);
    const answer = await this.#client.request(el('m:GetUserAvailabilityRequest', null,
      el('t:TimeZone', null, el('t:Bias', null, 0), change('t:StandardTime', 1, 1, 'Monday'), change('t:DaylightTime', 5, 12, 'Sunday')),
      el('m:MailboxDataArray', null, addresses.map((a) => el('t:MailboxData', null, el('t:Email', null, el('t:Address', null, a)), el('t:AttendeeType', null, 'Required'), el('t:ExcludeConflicts', null, 'false')))),
      el('t:FreeBusyViewOptions', null, el('t:TimeWindow', null, el('t:StartTime', null, time(from)), el('t:EndTime', null, time(to))),
        el('t:MergedFreeBusyIntervalInMinutes', null, 30), el('t:RequestedView', null, 'FreeBusy'))), { idempotent: true });
    const people = find(answer, 'FreeBusyResponseArray')?.children ?? [];
    return addresses.map((_, i) => {
      const view = find(people[i], 'FreeBusyView');
      if (!view || find(people[i], 'ResponseMessage')?.attrs.ResponseClass === 'Error' || textAt(view, 'FreeBusyViewType') === 'None') return null;
      return (find(view, 'CalendarEventArray')?.children ?? []).filter((e) => !['Free', 'WorkingElsewhere'].includes(textAt(e, 'BusyType')))
        .map((e) => ({ start: parseDate(textAt(e, 'StartTime')), end: parseDate(textAt(e, 'EndTime')) }));
    });
  }

  async list(from: number, to: number, calendar?: string): Promise<RemoteEvent[]> {
    const items = new Map<string, XmlNode>();
    for (let at = from; at < to; at += MAX_VIEW) {
      for (const item of await this.#view(at, Math.min(to, at + MAX_VIEW), calendar)) items.set(idOf(item), item);
    }

    // Regular occurrences share everything FindItem does not deliver with their master, so one request per series is enough.
    const representatives = new Map<string, string>();
    for (const [id, item] of items) if (isPartOfSeries(item) && textAt(item, 'UID')) representatives.set(textAt(item, 'UID'), id);
    const masters = await this.#load([...representatives].map(([uid, id]) => (
      { key: uid, ref: el('t:RecurringMasterItemId', { OccurrenceId: id }) })));
    const masterOf = (item: XmlNode) => (isPartOfSeries(item) ? masters.get(textAt(item, 'UID')) ?? null : null);
    const own = await this.#load([...items].filter(([, item]) => typeOf(item) !== 'Occurrence' || !masterOf(item))
      .map(([id]) => ({ key: id, ref: itemId(id) })));

    return [...items].map(([id, item]) => {
      const master = masterOf(item);
      return toEvent(item, own.get(id) ?? master ?? item, master);
    });
  }

  async #view(from: number, to: number, calendar?: string): Promise<XmlNode[]> {
    let root: XmlNode | undefined;
    try {
      root = find(await this.#client.one(el('m:FindItem', { Traversal: 'Shallow' },
        itemShape({ props: VIEW_PROPS }),
        el('m:CalendarView', { MaxEntriesReturned: MAX_ITEMS, StartDate: formatDate(from), EndDate: formatDate(to) }),
        el('m:ParentFolderIds', null, place(calendar))), { idempotent: true }), 'RootFolder');
    } catch (e) {
      if (!(e instanceof EwsError && e.code === 'ErrorExceededFindCountLimit')) throw e;
    }
    // Calendar views cannot be paged. Halving the period reaches the rest.
    if ((!root || root.attrs.IncludesLastItemInRange === 'false') && to - from > DAY) {
      const middle = from + Math.floor((to - from) / 2);
      return [...await this.#view(from, middle, calendar), ...await this.#view(middle, to, calendar)];
    }
    return (find(root, 'Items')?.children ?? []).filter((n) => n.name === 'CalendarItem');
  }

  async #load(wanted: { key: string; ref: Xml }[]): Promise<Map<string, XmlNode>> {
    const out = new Map<string, XmlNode>();
    for (const part of chunks(wanted, GET_CHUNK)) {
      const messages = await this.#client.call(getItem(part.map((w) => w.ref), DETAILS), { idempotent: true });
      part.forEach(({ key }, i) => {
        const m = messages[i];
        if (m?.error && isTransient(m.error)) throw m.error;
        const item = m && !m.error && itemOf(m.node);
        if (item) out.set(key, item);
      });
    }
    return out;
  }

  async #get(ref: Xml): Promise<XmlNode> {
    const item = itemOf(await this.#client.one(getItem([ref], DETAILS), { idempotent: true }));
    if (!item) throw new EwsError('ErrorItemNotFound');
    return item;
  }

  async create(e: EventInput, calendar?: string): Promise<void> {
    const t = timesOf(e);
    await this.#client.one(el('m:CreateItem', { SendMeetingInvitations: e.attendees.length ? 'SendToAllAndSaveCopy' : 'SendToNone' },
      el('m:SavedItemFolderId', null, place(calendar)),
      el('m:Items', null, el('t:CalendarItem', null,
        el('t:Subject', null, e.title),
        textBody(e.description),
        reminder(e.reminderMinutes),
        el('t:Start', null, formatDate(t.startUtc)),
        el('t:End', null, formatDate(t.endUtc)),
        el('t:IsAllDayEvent', null, String(e.allDay)),
        el('t:LegacyFreeBusyStatus', null, BUSY[e.showAs]),
        el('t:Location', null, e.location),
        e.attendees.length ? attendeeList('RequiredAttendees', e.attendees) : null,
        e.rrule ? toEwsRecurrence(e.rrule, t.start, e.tz) : null,
        el('t:StartTimeZone', { Id: t.zone }),
        el('t:EndTimeZone', { Id: t.zone })))), { idempotent: false, timeZone: t.zone });
  }

  async update(remoteId: string, input: EventInput, scope: EventScope): Promise<void> {
    const opened = await this.#get(itemId(remoteId));
    const wholeSeries = scope === 'series' && isPartOfSeries(opened);
    const target = wholeSeries ? await this.#get(el('t:RecurringMasterItemId', { OccurrenceId: remoteId })) : opened;
    const current = toEvent(target, target, null);

    let e = input;
    if (typeOf(target) === 'RecurringMaster') {
      // The user edited one occurrence. Its date must not become the start of the series, or everything before it would vanish.
      const day = (item: XmlNode) => {
        const { allDay, start } = toEvent(item, item, null);
        return allDay ? start / DAY : dayNumber(utcToWall(start, input.tz));
      };
      const seriesDay = day(target) + (wholeSeries ? dayNumber(input.start) - day(opened) : 0);
      const shift = seriesDay - dayNumber(input.start);
      e = { ...input, start: addDays(input.start, shift), end: addDays(input.end, shift) };
    }
    const t = timesOf(e);
    // Only real changes are written: touching the pattern of a series discards its exceptions, touching the body its formatting.
    const updates: Xml[] = [];
    let visible = false; // to other attendees
    const set = (uri: string, value: Xml) => { updates.push(setField(field(uri), 'CalendarItem', value)); visible = true; };
    if (e.title !== current.title) set('item:Subject', el('t:Subject', null, e.title));
    if (cleanText(e.description) !== current.description) set('item:Body', textBody(e.description));
    if (e.location !== current.location) set('calendar:Location', el('t:Location', null, e.location));

    const zoneChanged = !e.allDay && e.tz !== current.tz && t.zone !== zoneOf(target);
    const startUtc = parseDate(textAt(target, 'Start')), endUtc = parseDate(textAt(target, 'End'));
    const timeChanged = zoneChanged || e.allDay !== current.allDay || (e.allDay
      ? Date.parse(t.start) !== current.start || Date.parse(t.end) !== current.end : t.startUtc !== startUtc || t.endUtc !== endUtc);
    if (timeChanged) {
      set('calendar:Start', el('t:Start', null, formatDate(t.startUtc)));
      set('calendar:End', el('t:End', null, formatDate(t.endUtc)));
      set('calendar:IsAllDayEvent', el('t:IsAllDayEvent', null, String(e.allDay)));
      set('calendar:StartTimeZone', el('t:StartTimeZone', { Id: t.zone }));
      set('calendar:EndTimeZone', el('t:EndTimeZone', { Id: t.zone }));
    }

    if (!isPartOfSeries(target)) {
      const wanted = e.rrule ? toEwsRecurrence(e.rrule, t.start, e.tz) : null;
      const before = current.rrule ? toEwsRecurrence(current.rrule, utcToWall(startUtc, current.tz), current.tz) : null;
      if (wanted && wanted.xml !== before?.xml) set('calendar:Recurrence', wanted);
      else if (!wanted && current.rrule) { updates.push(deleteField(field('calendar:Recurrence'))); visible = true; }
    }

    const rest = new Map(e.attendees.map((a) => [a.address.toLowerCase(), a]));
    for (const group of ['OptionalAttendees', 'Resources', 'RequiredAttendees'] as const) {
      const before = attendeesIn(target, group);
      // Whoever was optional stays optional; newcomers are required.
      const now = group === 'RequiredAttendees' ? [...rest.values()] : before.filter((a) => rest.has(a.address.toLowerCase()));
      for (const a of now) rest.delete(a.address.toLowerCase());
      const key = (list: Address[]) => list.map((a) => a.address.toLowerCase()).sort().join();
      if (key(now) === key(before)) continue;
      if (now.length) set(`calendar:${group}`, attendeeList(group, now));
      else { updates.push(deleteField(field(`calendar:${group}`))); visible = true; }
    }

    if (e.showAs !== current.showAs) updates.push(setField(field('calendar:LegacyFreeBusyStatus'), 'CalendarItem', el('t:LegacyFreeBusyStatus', null, BUSY[e.showAs])));
    if (e.reminderMinutes !== current.reminderMinutes) {
      const [isSet, minutes] = reminder(e.reminderMinutes);
      updates.push(setField(field('item:ReminderIsSet'), 'CalendarItem', isSet!));
      if (minutes) updates.push(setField(field('item:ReminderMinutesBeforeStart'), 'CalendarItem', minutes));
    }
    if (!updates.length) return;

    const notify = visible && current.isOrganizer && (e.attendees.length > 0 || current.attendees.length > 0);
    await this.#client.one(el('m:UpdateItem', {
      ConflictResolution: 'AlwaysOverwrite', MessageDisposition: 'SaveOnly',
      SendMeetingInvitationsOrCancellations: notify ? 'SendToAllAndSaveCopy' : 'SendToNone',
    }, el('m:ItemChanges', null, el('t:ItemChange', null,
      itemId(idOf(target), changeKeyOf(target)), el('t:Updates', null, updates)))), { idempotent: false, timeZone: t.zone });
  }

  async remove(remoteId: string, scope: EventScope): Promise<void> {
    let item = await this.#get(itemId(remoteId));
    if (scope === 'series' && isPartOfSeries(item)) item = await this.#get(el('t:RecurringMasterItemId', { OccurrenceId: remoteId }));
    const notify = textAt(item, 'MyResponseType') === 'Organizer' && GROUPS.some((g) => attendeesIn(item, g).length);
    await this.#client.one(el('m:DeleteItem', {
      DeleteType: 'MoveToDeletedItems', SendMeetingCancellations: notify ? 'SendToAllAndSaveCopy' : 'SendToNone',
    }, el('m:ItemIds', null, itemId(idOf(item), changeKeyOf(item)))), { idempotent: false });
  }

  async respond(inviteId: string, answer: 'accepted' | 'tentative' | 'declined', comment: string): Promise<void> {
    const invite = itemOf(await this.#client.one(getItem([itemId(inviteId)], {}), { idempotent: true }));
    if (invite?.name !== 'MeetingRequest') throw new Error(t('This message contains no invitation that can be answered.'));
    const element = { accepted: 'AcceptItem', tentative: 'TentativelyAcceptItem', declined: 'DeclineItem' }[answer];
    await this.#client.one(el('m:CreateItem', { MessageDisposition: 'SendAndSaveCopy' },
      el('m:SavedItemFolderId', null, wellKnown('sentitems')),
      el('m:Items', null, el(`t:${element}`, null,
        comment.trim() ? textBody(comment) : null,
        el('t:ReferenceItemId', { Id: idOf(invite), ChangeKey: changeKeyOf(invite) })))), { idempotent: false });
  }
}
