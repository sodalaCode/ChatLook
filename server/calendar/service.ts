import { createHash, randomUUID } from 'node:crypto';
import ICAL from 'ical.js';
import { locale, msg, t } from '../../shared/i18n.ts';
import { meetingLink } from '../../shared/meeting.ts';
import type { Address, Attendee, Availability, Calendar, CalendarOccurrence, ComposePayload, EventInput, EventScope, InviteInfo } from '../../shared/types.ts';
import type { Db, Row } from '../db.ts';
import type { EventBus } from '../events.ts';
import { escapeHtml, textToHtml } from '../mail/html.ts';
import type { Outbox } from '../mail/outbox.ts';
import type { MailService } from '../mail/service.ts';
import { ConflictError, type CalDav } from '../providers/dav.ts';
import type { RemoteCalendar, RemoteEvent } from '../providers/types.ts';
import { feedUrl, loadFeed, type FeedOptions } from './feed.ts';
import { buildIcs, parseIcs, storeIcs, type IcsEvent } from './ics.ts';
import { ahead, bounded, startTime, usableRule, type Budget } from './recur.ts';
import { addLocal, localDiff, localToUtc, utcToLocal, validTz } from './time.ts';

const DAY = 86_400_000;
/** How long the list of coming reminders is used. */
const UPCOMING = 15 * 60_000;
/** Subscribed calendars: how often they are read, and how much of them is taken. */
const FEED_EVERY = 3 * 3_600_000, FEED_RETRY = 6 * 3_600_000, FEED_PAST = 400 * DAY, FEED_EVENTS = 5_000, FEED_SERIES = 500;
/** What the series of one subscribed calendar may cost each time they are shown: dates, and steps to find them. */
const FEED_DATES = 10_000, FEED_STEPS = 60_000;
const REMOTE_PAST = 60 * DAY, REMOTE_FUTURE = 400 * DAY;
/** Changed dates of a series are stored as events of their own; the date itself is excluded from the series. */
const storedUid = (e: IcsEvent) => (e.recurrence ? `${e.uid}#${e.recurrence.utc}` : e.uid);
const baseUid = (uid: string) => uid.replace(/#\d+$/, '');
type Response = 'accepted' | 'tentative' | 'declined';
const ANSWER: Record<Response, string> = { accepted: msg('Accepted'), tentative: msg('Tentative'), declined: msg('Declined') };

/** Not from a subscribed calendar: those cannot be changed by mail. */
const OWN = 'COALESCE(calendar_id, 1) NOT IN (SELECT id FROM calendars WHERE url IS NOT NULL)';

export class CalendarService {
  #db: Db; #mail: MailService; #outbox: Outbox; #bus: EventBus;
  #remoteAt = new Map<number, number>();
  /** Whether the user wants to see the birthdays of their contacts. */
  birthdays: () => boolean = () => true;
  /** Replaced in tests. */
  feeds: FeedOptions = {};
  #loading = new Set<number>();
  /** What may need a reminder soon. Looked up again after every change, and now and then because time goes on. */
  #upcoming: { until: number; events: CalendarOccurrence[] } | null = null;
  constructor(db: Db, mail: MailService, outbox: Outbox, bus: EventBus) {
    this.#db = db; this.#mail = mail; this.#outbox = outbox; this.#bus = bus;
    bus.subscribe((e) => { if (e.type === 'calendar' || e.type === 'accounts') this.#upcoming = null; });
  }

  // ---- reading ----
  /** `own`: only calendars that say something about the user's time, not those others share or publish. */
  list(from: number, to: number, own = false): CalendarOccurrence[] {
    const rows = this.#db.all(`SELECT e.* FROM events e LEFT JOIN calendars c ON c.id = COALESCE(e.calendar_id, CASE WHEN e.account_id IS NULL THEN 1 END) LEFT JOIN accounts a ON a.id = c.account_id
      WHERE COALESCE(c.visible, 1) AND (NOT ? OR (COALESCE(c.writable, 1) AND NOT COALESCE(json_extract(a.config, '$.shared'), 0)))
      AND ((rrule IS NULL AND start_utc < ? AND end_utc > ?) OR (rrule IS NOT NULL AND e.account_id IS NOT NULL AND start_utc < ? AND end_utc > ?) OR (rrule IS NOT NULL AND e.account_id IS NULL AND start_utc < ?))`, Number(own), to, from, to, from, to);
    // Servers deliver occurrences already expanded; only series managed here are expanded.
    const feeds = new Map(this.#db.all('SELECT id FROM calendars WHERE url IS NOT NULL').map((c) => [c.id as number, { left: FEED_DATES, steps: { left: FEED_STEPS } }]));
    const events = rows.flatMap((r) => (r.rrule && !r.account_id ? this.#expand(r, from, to, feeds.get(r.calendar_id)) : [this.#occurrence(r, r.start_utc, r.end_utc)]));
    const marked = new Map(this.#db.all('SELECT uid, category_id FROM event_categories').map((r) => [r.uid as string, r.category_id as number])), uids = marked.size ? new Map(rows.map((r) => [r.id as number, baseUid(r.uid)])) : null;
    if (uids) for (const e of events) e.categoryId = marked.get(uids.get(e.eventId)!) ?? null;
    return [...events, ...(own || !this.birthdays() ? [] : this.#birthdays(from, to))].sort((a, b) => a.start - b.start);
  }
  /** Birthdays of the contacts, as whole days that only exist while they are shown. */
  #birthdays(from: number, to: number): CalendarOccurrence[] {
    const out: CalendarOccurrence[] = [], seen = new Set<string>();
    for (const c of this.#db.all(`SELECT id, name, email, birthday FROM contacts WHERE birthday <> ''`)) {
      const m = /^(\d{4}|-)-(\d{2})-(\d{2})$/.exec(c.birthday), name = c.name || c.email, key = `${name}${c.birthday}`.toLowerCase();
      // The same person may be in several address books.
      if (!m || seen.has(key)) continue;
      seen.add(key);
      for (let year = new Date(from).getUTCFullYear(); year <= new Date(to).getUTCFullYear(); year++) {
        // 29 February is celebrated on the 28th in other years.
        const last = new Date(Date.UTC(year, Number(m[2]), 0)).getUTCDate(), start = Date.UTC(year, Number(m[2]) - 1, Math.min(Number(m[3]), last)), age = year - Number(m[1]);
        if (start >= to || start + DAY <= from || age < 0) continue;
        out.push({
          key: `b${c.id}:${year}`, eventId: 0, accountId: null, calendarId: null, title: age > 0 ? t('Birthday: {name} ({age})', { name, age }) : t('Birthday: {name}', { name }), location: '', description: '', start, end: start + DAY,
          allDay: true, recurring: true, rrule: null, tz: 'UTC', reminderMinutes: null, showAs: 'free', organizer: null, attendees: [], isOrganizer: true, myStatus: null, categoryId: null, contactId: c.id,
        });
      }
    }
    return out;
  }
  uidOf(id: number): string { return baseUid(this.#event(id).uid); }
  organizerOf(id: number): Address | null { return JSON.parse(this.#event(id).organizer ?? 'null') as Address | null; }
  /** Only on this computer; the whole series shares one category. */
  setCategory(id: number, categoryId: number | null) { this.#categorize(baseUid(this.#event(id).uid), categoryId); this.#bus.emit({ type: 'calendar' }); }
  #categorize(uid: string, categoryId: number | null) {
    if (categoryId) this.#db.run('INSERT INTO event_categories (uid, category_id) SELECT ?, id FROM categories WHERE id = ? ON CONFLICT (uid) DO UPDATE SET category_id = excluded.category_id', uid, categoryId);
    else this.#db.run('DELETE FROM event_categories WHERE uid = ?', uid);
  }
  #occurrence(r: Row, start: number, end: number): CalendarOccurrence {
    return {
      key: `${r.id}:${start}`, eventId: r.id, accountId: r.account_id, calendarId: r.calendar_id ?? (r.account_id ? null : 1), title: r.title, location: r.location, description: r.description, start, end,
      allDay: !!r.all_day, recurring: !!r.rrule || !!r.series_remote_id, rrule: r.rrule, tz: r.tz, reminderMinutes: r.reminder_minutes, showAs: r.show_as,
      organizer: r.organizer ? JSON.parse(r.organizer) : null, attendees: JSON.parse(r.attendees), isOrganizer: !!r.is_organizer, myStatus: r.my_status, categoryId: null, contactId: null,
    };
  }
  #toUtc(local: string, r: Row) { return r.all_day ? Date.parse(`${local.slice(0, 10)}T00:00:00Z`) : localToUtc(local, r.tz); }
  #expand(r: Row, from: number, to: number, feed?: { left: number; steps: Budget }): CalendarOccurrence[] {
    const out: CalendarOccurrence[] = [];
    if (feed && (feed.left <= 0 || feed.steps.left <= 0)) return out;
    const skip = new Set(JSON.parse(r.exdates) as string[]);
    const length = localDiff(r.start_local, r.end_local);
    // Working out the time zone is expensive, so dates that are long over by any clock are passed by. All of this only compares text.
    const early = new Date(Math.max(from - length - 2 * DAY, 0)).toISOString().slice(0, r.all_day ? 10 : 16);
    let found = false;
    try {
      // UNTIL is given in UTC but compared in wall clock time here.
      const rule = ICAL.Recur.fromString(String(r.rrule).replace(/UNTIL=(\d{8}T\d{6})Z/, (_, u: string) => {
        const ms = Date.parse(`${u.slice(0, 4)}-${u.slice(4, 6)}-${u.slice(6, 8)}T${u.slice(9, 11)}:${u.slice(11, 13)}:00Z`);
        return `UNTIL=${utcToLocal(ms, r.tz).replace(/[-:]/g, '')}00`;
      }));
      const first = startTime(ahead(rule, r.all_day ? r.start_local.slice(0, 10) : r.start_local, early));
      const walk = <T>(run: () => T) => (feed ? bounded(feed.steps, run) : run()), it = walk(() => rule.iterator(first));
      for (let i = 0; i < 20_000; i++) {
        if (feed && --feed.left < 0) break;
        const t = walk(() => it.next());
        if (!t) break;
        found = true;
        if (t.year < Number(early.slice(0, 4))) continue;
        const local = r.all_day ? t.toString().slice(0, 10) : t.toString().slice(0, 16);
        if (local < early) continue;
        const start = this.#toUtc(local, r);
        if (start >= to) break;
        const end = r.all_day ? start + length : this.#toUtc(addLocal(local, length), r);
        if (end > from && !skip.has(local)) out.push(this.#occurrence(r, start, end));
      }
    } catch { /* A rule that cannot be worked out must not hide the rest of the calendar. */ }
    if (!found && r.start_utc < to && r.end_utc > from) out.push(this.#occurrence(r, r.start_utc, r.end_utc));
    return out;
  }
  busy(from: number, to: number, except: number | null = null) {
    return this.list(from, to, true).filter((e) => e.eventId !== except && e.showAs !== 'free' && e.myStatus !== 'declined').map((e) => ({ start: e.start, end: e.end }));
  }

  // ---- changing ----
  #check(e: EventInput) {
    if (!validTz(e.tz)) throw new Error(t('Unknown time zone.'));
    if (localDiff(e.start, e.end) <= 0) throw new Error(t('The end has to be after the start.'));
    if (e.rrule && !usableRule(e.rrule, e.start)) throw new Error(t('The recurrence is invalid.'));
  }
  #columns(e: EventInput) {
    const r = { all_day: Number(e.allDay), tz: e.tz } as Row;
    return [e.title, e.location, e.description, e.start, e.end, e.tz, Number(e.allDay), this.#toUtc(e.start, r), this.#toUtc(e.end, r), e.rrule, e.reminderMinutes, e.showAs] as const;
  }

  /** The calendar an event goes to. */
  #target(e: EventInput): Row {
    const row = e.calendarId ? this.#db.get('SELECT * FROM calendars WHERE id = ?', e.calendarId)
      : this.#db.get('SELECT * FROM calendars WHERE account_id IS ? ORDER BY main DESC, id LIMIT 1', e.accountId);
    if (!row && e.accountId && !e.calendarId) return { id: null, account_id: e.accountId, main: 1, writable: 1 }; // not read yet
    if (!row) throw new Error(t('The calendar no longer exists.'));
    if (!row.writable) throw new Error(t('This calendar can only be read.'));
    return row;
  }
  /** Undefined for the main calendar, which providers address without an id. */
  #remoteId(calendarId: number | null) { const c = this.#db.get('SELECT * FROM calendars WHERE id = ?', calendarId); return c && !c.main ? c.remote_id as string : undefined; }

  /** `sendFrom`: the mail account that sends invitations for local events. */
  async create(e: EventInput, sendFrom: number | null) {
    this.#check(e);
    const cal = this.#target(e);
    if (cal.account_id && !this.#mail.provider(cal.account_id).caldav) {
      const before = this.#db.get('SELECT COALESCE(MAX(id), 0) AS id FROM events')!.id as number;
      await this.#remoteCalendar(cal.account_id).create(e, cal.main ? undefined : cal.remote_id);
      await this.syncRemote(cal.account_id, true);
      const made = e.categoryId ? this.#db.get('SELECT uid FROM events WHERE id > ? AND account_id = ? AND title = ? ORDER BY start_utc LIMIT 1', before, cal.account_id, e.title) : undefined;
      if (made) { this.#categorize(baseUid(made.uid), e.categoryId!); this.#bus.emit({ type: 'calendar' }); }
      return;
    }
    const from = (cal.account_id ?? sendFrom) as number | null;
    if (e.attendees.length && !from) throw new Error(t('Invitations need an email account as the sender.'));
    const uid = `${randomUUID()}@chatlook`;
    await this.#store(cal, uid, () => { this.#insert(e, uid, cal.id, from); if (e.categoryId) this.#categorize(uid, e.categoryId); });
    this.#notify(uid, cal.id, 'REQUEST', e.attendees);
  }
  #insert(e: EventInput, uid: string, calendarId: number, sendFrom: number | null) {
    const organizer = sendFrom && e.attendees.length ? this.#mail.account(sendFrom) : null;
    this.#db.run(`INSERT INTO events (title, location, description, start_local, end_local, tz, all_day, start_utc, end_utc, rrule, reminder_minutes, show_as,
      uid, organizer, attendees, is_organizer, invite_account_id, calendar_id) VALUES (${Array(18).fill('?').join(',')})`, ...this.#columns(e),
      uid, organizer ? JSON.stringify({ name: organizer.name, address: organizer.email }) : null,
      JSON.stringify(e.attendees.map((a) => ({ ...a, status: 'needs-action' }))), 1, sendFrom, calendarId);
  }

  async update(id: number, e: EventInput, scope: EventScope, occurrenceStart: number | null) {
    this.#check(e);
    const r = this.#event(id);
    if (e.categoryId !== undefined) this.#categorize(baseUid(r.uid), e.categoryId);
    if (r.account_id) {
      await this.#remoteCalendar(r.account_id).update(r.remote_id, e, scope, this.#remoteId(r.calendar_id));
      return this.syncRemote(r.account_id, true);
    }
    const cal = this.#calendarOf(r);
    if (!cal.writable) throw new Error(t('This calendar can only be read.'));
    if (r.rrule && scope === 'occurrence' && occurrenceStart !== null) {
      if (!cal.account_id) {
        // Take the single date out of the series and store it as an event of its own.
        this.#exclude(r, occurrenceStart);
        return this.create({ ...e, rrule: null, accountId: null, calendarId: cal.id }, r.invite_account_id);
      }
      const uid = `${r.uid}#${occurrenceStart}`;
      await this.#store(cal, r.uid, () => { this.#exclude(this.#event(id), occurrenceStart); this.#insert({ ...e, rrule: null }, uid, cal.id, r.invite_account_id); });
      if (r.is_organizer) this.#notify(uid, cal.id, 'REQUEST', e.attendees);
      return;
    }
    if (r.rrule && occurrenceStart !== null && !!r.all_day === e.allDay) {
      // The form shows one date of the series; what it was moved by applies to the start of the series.
      const by = localDiff(this.#local(occurrenceStart, r), e.start), length = localDiff(e.start, e.end), start = addLocal(r.start_local, by);
      e = { ...e, start, end: addLocal(start, length) };
    }
    const before = JSON.parse(r.attendees) as Attendee[];
    const attendees = e.attendees.map((a) => ({ ...a, status: before.find((b) => b.address.toLowerCase() === a.address.toLowerCase())?.status ?? 'needs-action' as const }));
    const sender = r.invite_account_id ?? cal.account_id, me = attendees.length && sender ? this.#mail.account(sender) : null;
    const organizer = r.organizer ?? (me && JSON.stringify({ name: me.name, address: me.email }));
    await this.#store(cal, baseUid(r.uid), () => this.#db.run(`UPDATE events SET title=?, location=?, description=?, start_local=?, end_local=?, tz=?, all_day=?, start_utc=?, end_utc=?, rrule=?, reminder_minutes=?, show_as=?,
      attendees=?, organizer=?, sequence=sequence+1 WHERE uid=? AND account_id IS NULL AND calendar_id=?`, ...this.#columns(e), JSON.stringify(attendees), organizer, r.uid, cal.id));
    if (r.is_organizer) {
      const removed = before.filter((b) => !attendees.some((a) => a.address.toLowerCase() === b.address.toLowerCase()));
      this.#notify(r.uid, cal.id, 'CANCEL', removed);
      this.#notify(r.uid, cal.id, 'REQUEST', attendees);
    }
  }

  async remove(id: number, scope: EventScope, occurrenceStart: number | null) {
    const r = this.#event(id);
    if (r.account_id) {
      await this.#remoteCalendar(r.account_id).remove(r.remote_id, scope, this.#remoteId(r.calendar_id));
      return this.syncRemote(r.account_id, true);
    }
    const cal = this.#calendarOf(r), attendees = r.is_organizer ? JSON.parse(r.attendees) as Attendee[] : [];
    if (!cal.writable) throw new Error(t('This calendar can only be read.'));
    if (r.rrule && scope === 'occurrence' && occurrenceStart !== null) {
      await this.#store(cal, r.uid, () => this.#exclude(this.#event(id), occurrenceStart));
      return this.#notify(r.uid, cal.id, 'REQUEST', attendees);
    }
    const cancelled = this.#ics(r);
    // On a server the changed dates of a series are part of it.
    await this.#store(cal, baseUid(r.uid), () => {
      if (cal.account_id && r.rrule) this.#dropGroup(cal.id, r.uid);
      else this.#db.run('DELETE FROM events WHERE uid = ? AND account_id IS NULL AND calendar_id = ?', r.uid, cal.id);
    });
    this.#send(r, cancelled, 'CANCEL', attendees);
  }

  // ---- own calendars ----
  calendars(): Calendar[] {
    return this.#db.all('SELECT * FROM calendars ORDER BY account_id IS NOT NULL, account_id, main DESC, id').map((c) => ({
      id: c.id, accountId: c.account_id, name: c.name || t('My calendar'), color: c.color, writable: !!c.writable, main: !!c.main, visible: !!c.visible, url: c.url, error: c.error,
    }));
  }
  async saveCalendar(id: number | null, c: { name?: string; color?: string; visible?: boolean }) {
    const old = id ? this.#db.get('SELECT * FROM calendars WHERE id = ?', id) : undefined;
    if (id && !old) throw new Error(t('The calendar no longer exists.'));
    const { name = old?.name ?? '', color = old?.color ?? '', visible = old ? !!old.visible : true } = c;
    if (!old && !name.trim()) throw new Error(t('Please enter a name.'));
    if (old?.account_id && (name !== old.name || color !== old.color)) throw new Error(t('The name and color of this calendar are set on the server.'));
    if (old) this.#db.run('UPDATE calendars SET name = ?, color = ?, visible = ? WHERE id = ?', name.trim(), color, Number(visible), id);
    else this.#db.run('INSERT INTO calendars (name, color) VALUES (?, ?)', name.trim(), color);
    this.#changed();
    if (old?.account_id && visible && !old.visible) await this.syncRemote(old.account_id, true);
  }
  /** Adds a published calendar. It is read first, so that a wrong address shows at once. */
  async subscribe(address: string, name: string, color: string) {
    const url = feedUrl(address);
    if (this.#db.get('SELECT 1 FROM calendars WHERE url = ?', url)) throw new Error(t('This calendar is already there.'));
    const feed = (await loadFeed(url, '', this.feeds))!, events = this.#readFeed(feed.text);
    const title = name.trim() || (/^X-WR-CALNAME[^:\r\n]*:([^\r\n]{1,200})/im.exec(feed.text.slice(0, 20_000))?.[1] ?? '').replace(/\\([,;\\])/g, '$1').trim() || new URL(url).hostname;
    const { id } = this.#db.run('INSERT INTO calendars (name, color, writable, url) VALUES (?, ?, 0, ?)', title, color, url);
    this.#storeFeed(id, events, feed);
    this.#changed();
  }
  #readFeed(text: string): IcsEvent[] {
    let events: IcsEvent[];
    try { ({ events } = parseIcs(text)); } catch { throw new Error(t('The calendar at this address cannot be read.')); }
    const since = Date.now() - FEED_PAST;
    let series = 0;
    const shown = (e: IcsEvent) => !e.cancelled && (!!e.rrule || e.endUtc > since), list = events.filter((e) => shown(e) && (!e.rrule || ++series <= FEED_SERIES)).slice(-FEED_EVENTS);
    // Dates of a series that were cancelled or moved to long ago are not shown, but the series has to leave them out.
    const of = new Set(list.flatMap((e) => (e.rrule ? [e.uid] : [])));
    return [...list, ...events.filter((e) => e.recurrence && !shown(e) && of.has(e.uid)).slice(-FEED_EVENTS).map((e) => ({ ...e, cancelled: true }))];
  }
  #storeFeed(id: number, events: IcsEvent[], feed: { text: string; etag: string }) {
    this.#db.tx(() => {
      this.#db.run('DELETE FROM events WHERE calendar_id = ?', id);
      const series = new Map(events.filter((e) => !e.recurrence).map((e) => [e.uid, e]));
      // A changed date replaces the one in its series.
      for (const e of events) { const master = e.recurrence && series.get(e.uid); if (master?.rrule) master.exdates.push(master.allDay ? new Date(e.recurrence!.utc).toISOString().slice(0, 10) : utcToLocal(e.recurrence!.utc, master.tz)); }
      for (const e of events) if (!e.cancelled) this.#insertIcs({ ...e, reminderMinutes: null, attendees: [], rrule: e.rrule && usableRule(e.rrule, e.start) ? e.rrule : null }, { calendarId: id, isOrganizer: false, myStatus: null, accountId: null, exact: true });
      this.#db.run('UPDATE calendars SET fetched_at = ?, error = NULL, sync_state = ? WHERE id = ?', Date.now(), JSON.stringify([feed.etag, createHash('sha256').update(feed.text).digest('hex')]), id);
    });
  }
  /** Reads a subscribed calendar again. What is wrong with it is shown next to it. */
  async refreshFeed(id: number) {
    const c = this.#db.get('SELECT * FROM calendars WHERE id = ? AND url IS NOT NULL', id);
    if (!c || this.#loading.has(id)) return;
    this.#loading.add(id);
    try {
      const [etag, hash] = JSON.parse(c.sync_state ?? '["",""]') as [string, string], feed = await loadFeed(c.url, etag, this.feeds);
      if (!this.#db.get('SELECT 1 FROM calendars WHERE id = ?', id)) return;
      if (feed && createHash('sha256').update(feed.text).digest('hex') !== hash) { this.#storeFeed(id, this.#readFeed(feed.text), feed); this.#bus.emit({ type: 'calendar' }); }
      else this.#db.run('UPDATE calendars SET fetched_at = ?, error = NULL WHERE id = ?', Date.now(), id);
      if (c.error) this.#bus.emit({ type: 'accounts' });
    } catch (e) {
      const message = (e as Error).message;
      this.#db.run('UPDATE calendars SET fetched_at = ?, error = ? WHERE id = ?', Date.now(), message, id);
      if (message !== c.error) this.#bus.emit({ type: 'accounts' });
    } finally { this.#loading.delete(id); }
  }
  /** One at a time, so that the regular check stays light. */
  checkFeeds() {
    const now = Date.now();
    const c = this.#loading.size ? undefined : this.#db.get('SELECT id FROM calendars WHERE url IS NOT NULL AND visible = 1 AND COALESCE(fetched_at, 0) < CASE WHEN error IS NULL THEN ? ELSE ? END ORDER BY fetched_at LIMIT 1', now - FEED_EVERY, now - FEED_RETRY);
    if (c) void this.refreshFeed(c.id);
  }
  removeCalendar(id: number) {
    this.#db.run('DELETE FROM calendars WHERE id = ? AND account_id IS NULL AND main = 0', id);
    this.#changed();
  }
  #changed() { this.#bus.emit({ type: 'accounts' }); this.#bus.emit({ type: 'calendar' }); }
  #calendarOf(r: Row): Row { return this.#db.get('SELECT * FROM calendars WHERE id = ?', r.calendar_id ?? 1)!; }

  // ---- finding a time ----
  /** Whether the attendees have time at `start`, and the next times during working hours that suit everyone whose calendar can be seen. */
  async availability(q: { accountId: number | null; addresses: string[]; start: number; minutes: number; tz: string; eventId: number | null }): Promise<Availability> {
    const length = q.minutes * 60_000, from = q.start, to = from + 15 * DAY;
    const provider = q.accountId ? this.#mail.provider(q.accountId) : null;
    const source = provider?.calendar ?? provider?.caldav;
    const found = source && q.addresses.length ? await source.freeBusy(q.addresses, from, to).catch(() => null) : null;
    const others = q.addresses.map((address, i) => ({ address, busy: found?.[i] ?? null }));
    const mine = this.busy(from, to, q.eventId);
    const taken = [mine, ...others.map((o) => o.busy ?? [])].flat();
    const free = (at: number) => !taken.some((b) => b.start < at + length && b.end > at);
    const slots: Availability['slots'] = [];
    const first = utcToLocal(Math.max(from, Date.now()), q.tz).slice(0, 10);
    for (let d = 0; d < 14 && slots.length < 6; d++) {
      const day = addLocal(first, d * DAY), weekday = new Date(`${day}T00:00:00Z`).getUTCDay();
      if (weekday === 0 || weekday === 6) continue;
      const evening = localToUtc(`${day}T18:00`, q.tz);
      let last = 0;
      // At most two per day and not right after each other, so that there is a real choice.
      for (let at = localToUtc(`${day}T08:00`, q.tz), n = 0; at + length <= evening && n < 2 && slots.length < 6; at += 30 * 60_000) {
        if (at < Math.max(from, Date.now()) || at < last || !free(at)) continue;
        slots.push({ start: at, end: at + length }); n++; last = at + Math.max(length, 3 * 3_600_000);
      }
    }
    const now = (list: { start: number; end: number }[]) => list.some((b) => b.start < from + length && b.end > from);
    return { people: [{ address: '', busy: now(mine) }, ...others.map((o) => ({ address: o.address, busy: o.busy && now(o.busy) }))], slots };
  }

  #event(id: number): Row { const r = this.#db.get('SELECT * FROM events WHERE id = ?', id); if (!r) throw new Error(t('The event no longer exists.')); return r; }
  #remoteCalendar(accountId: number) { const c = this.#mail.provider(accountId).calendar; if (!c) throw new Error('This account has no server calendar.'); return c; }
  #exclude(r: Row, start: number) {
    this.#db.run('UPDATE events SET exdates = ?, sequence = sequence + 1 WHERE id = ?', JSON.stringify([...JSON.parse(r.exdates), this.#local(start, r)]), r.id);
  }

  // ---- invitations by mail (accounts without a server calendar) ----
  #ics(r: Row): IcsEvent {
    const start = Number(/#(\d+)$/.exec(r.uid)?.[1] ?? NaN), uid = baseUid(r.uid);
    const series = Number.isNaN(start) ? undefined : this.#db.get('SELECT * FROM events WHERE account_id IS NULL AND uid = ? AND calendar_id = ?', uid, r.calendar_id ?? 1);
    return {
      uid, title: r.title, location: r.location, description: r.description, start: r.start_local, end: r.end_local, tz: r.tz, allDay: !!r.all_day,
      startUtc: r.start_utc, endUtc: r.end_utc, rrule: r.rrule, exdates: JSON.parse(r.exdates), reminderMinutes: r.reminder_minutes, showAs: r.show_as,
      organizer: r.organizer ? JSON.parse(r.organizer) : null, attendees: JSON.parse(r.attendees), sequence: r.sequence, cancelled: false,
      recurrence: Number.isNaN(start) ? null : { local: (series ? series.all_day : r.all_day) ? new Date(start).toISOString().slice(0, 10) : utcToLocal(start, r.tz), utc: start },
    };
  }
  #when(start: number, end: number, allDay: boolean, tz: string) {
    if (allDay) return new Date(start).toLocaleDateString(locale(), { dateStyle: 'full', timeZone: 'UTC' });
    return `${new Date(start).toLocaleString(locale(), { dateStyle: 'full', timeStyle: 'short', timeZone: tz })} – ${new Date(end).toLocaleTimeString(locale(), { timeStyle: 'short', timeZone: tz })}`;
  }
  #mailBase(accountId: number, subject: string, html: string): ComposePayload {
    return { accountId, mode: 'new', to: [], cc: [], bcc: [], subject, html, relatedMessageId: null, includeQuote: false, forwardAttachmentIds: [], attachments: [], importance: 'normal', requestReadReceipt: false };
  }
  #notify(uid: string, calendarId: number, method: 'REQUEST' | 'CANCEL', to: Address[]) {
    const r = to.length ? this.#db.get('SELECT * FROM events WHERE account_id IS NULL AND uid = ? AND calendar_id = ?', uid, calendarId) : undefined;
    if (r) this.#send(r, this.#ics(r), method, to);
  }
  #send(r: Row, ics: IcsEvent, method: 'REQUEST' | 'CANCEL', to: Address[]) {
    const from = r.invite_account_id ?? this.#calendarOf(r).account_id;
    if (!to.length || !from) return;
    const html = `<p>${method === 'CANCEL' ? t('This event has been cancelled:') : t('You are invited to this event:')}</p><p><b>${escapeHtml(r.title)}</b><br>${escapeHtml(this.#when(r.start_utc, r.end_utc, !!r.all_day, r.tz))}${r.location ? `<br>${escapeHtml(r.location)}` : ''}</p>${textToHtml(r.description)}`;
    const payload = this.#mailBase(from, `${method === 'CANCEL' ? `${t('Cancelled')}: ` : ''}${r.title}`, html);
    this.#outbox.enqueue({ ...payload, to: to.map(({ name, address }) => ({ name, address })) }, Date.now(), { ics: { method, content: buildIcs(method, [ics]) } });
  }

  invite(m: Row): InviteInfo | null {
    if (!m.ics) return null;
    try {
      const { method, events: [e] } = parseIcs(m.ics);
      if (!e || !['REQUEST', 'CANCEL', 'REPLY', 'PUBLISH'].includes(method)) return null;
      return { method, uid: e.uid, title: e.title, start: e.startUtc, end: e.endUtc, allDay: e.allDay, location: e.location, organizer: e.organizer, recurring: !!e.rrule, myStatus: m.invite_status, join: meetingLink(e.location, e.description) };
    } catch { return null; }
  }

  async respond(messageId: number, status: Response, comment: string) {
    const m = this.#mail.store.row(messageId);
    if (!m?.ics) throw new Error(t('This message contains no invitation.'));
    const account = this.#mail.account(m.account_id);
    const remote = this.#mail.provider(m.account_id).calendar;
    if (remote) {
      await remote.respond(m.remote_id, status, comment);
      this.#db.run('UPDATE messages SET invite_status = ? WHERE id = ?', status, messageId);
      return this.syncRemote(m.account_id, true);
    }
    const { events } = parseIcs(m.ics);
    const e = events[0];
    if (!e?.organizer) throw new Error(t('The invitation names no organizer.'));
    const invited = e.attendees.find((a) => this.#mail.isOwn(m.account_id, a.address))?.address ?? account.email, me = { name: account.name, address: invited, status };
    const reply = buildIcs('REPLY', [{ ...e, attendees: [me], reminderMinutes: null }]);
    const text = `${t(ANSWER[status])}: ${e.title}${comment ? `\n\n${comment}` : ''}`;
    this.#outbox.enqueue({ ...this.#mailBase(m.account_id, `${t(ANSWER[status])}: ${e.title}`, textToHtml(text)), to: [e.organizer], from: invited }, Date.now(), { ics: { method: 'REPLY', content: reply } });
    this.#db.run('UPDATE messages SET invite_status = ? WHERE id = ?', status, messageId);
    this.#bus.emit({ type: 'mail' });
    const known = this.#db.get(`SELECT * FROM events WHERE account_id IS NULL AND uid = ? AND ${OWN}`, e.uid);
    if (known?.is_organizer) return;
    const cal = known ? this.#calendarOf(known) : this.#db.get('SELECT * FROM calendars WHERE account_id = ? AND main = 1 AND writable = 1', m.account_id) ?? this.#calendarOf({});
    await this.#store(cal, e.uid, () => {
      for (const x of events) {
        this.#dropIcs(x, cal.id);
        if (status !== 'declined' && !x.cancelled) this.#insertIcs({ ...x, attendees: x.attendees.map((a) => (a.address.toLowerCase() === invited.toLowerCase() ? { ...a, status } : a)) }, { calendarId: cal.id, isOrganizer: false, myStatus: status, accountId: m.account_id });
      }
    });
  }

  /** An event with all its separately stored dates. */
  #group(calendarId: number, uid: string) { return this.#db.all('SELECT * FROM events WHERE account_id IS NULL AND calendar_id = ?1 AND (uid = ?2 OR substr(uid, 1, length(?2) + 1) = ?2 || \'#\') ORDER BY uid', calendarId, uid); }
  #dropGroup(calendarId: number, uid: string) { for (const r of this.#group(calendarId, uid)) this.#db.run('DELETE FROM events WHERE id = ?', r.id); }
  /** Removes the stored event, or takes the single date out of its series. */
  #dropIcs(e: IcsEvent, calendarId: number) {
    if (!e.recurrence) return this.#dropGroup(calendarId, e.uid);
    this.#db.run('DELETE FROM events WHERE account_id IS NULL AND calendar_id = ? AND uid = ?', calendarId, storedUid(e));
    const series = this.#db.get('SELECT * FROM events WHERE account_id IS NULL AND calendar_id = ? AND uid = ? AND rrule IS NOT NULL', calendarId, e.uid);
    if (series && !this.#isExcluded(series, e.recurrence!.utc)) this.#exclude(series, e.recurrence!.utc);
  }
  #isExcluded(r: Row, start: number) { return JSON.parse(r.exdates).includes(this.#local(start, r)); }
  #local(start: number, r: Row) { return r.all_day ? new Date(start).toISOString().slice(0, 10) : utcToLocal(start, r.tz); }

  #insertIcs(e: IcsEvent, o: { calendarId: number; isOrganizer: boolean; myStatus: string | null; accountId: number | null; /** Exactly as stored on a server: no reminder means none. */ exact?: boolean; id?: number }) {
    const reminder = e.reminderMinutes ?? (e.allDay || o.exact ? null : 15), showAs = o.myStatus === 'tentative' ? 'tentative' : o.exact ? e.showAs ?? 'busy' : 'busy';
    this.#db.run(`INSERT INTO events (id, uid, title, location, description, start_local, end_local, tz, all_day, start_utc, end_utc, rrule, exdates, reminder_minutes, show_as, organizer, attendees, is_organizer, my_status, sequence, invite_account_id, calendar_id)
      VALUES (${Array(22).fill('?').join(',')})`, o.id ?? null, storedUid(e), e.title, e.location, e.description, e.start, e.end, e.tz, Number(e.allDay), e.startUtc, e.endUtc, o.exact || !e.rrule || usableRule(e.rrule, e.start) ? e.rrule : null, JSON.stringify(e.exdates),
      reminder, showAs, e.organizer ? JSON.stringify(e.organizer) : null, JSON.stringify(e.attendees), Number(o.isOrganizer), o.myStatus, e.sequence, o.accountId, o.calendarId);
  }

  /** Applies answers, updates and cancellations that arrive by mail. Only the people concerned may change an event. */
  processIncoming(messageIds: number[]) {
    for (const id of messageIds) {
      const m = this.#mail.store.row(id);
      if (!m?.ics || this.#mail.provider(m.account_id).calendar) continue;
      try {
        const { method, events } = parseIcs(m.ics);
        const e = events[0];
        if (!e) continue;
        const sender = String(m.from_addr).toLowerCase();
        const find = () => this.#db.get(`SELECT * FROM events WHERE account_id IS NULL AND uid IN (?, ?) AND ${OWN} ORDER BY uid = ? DESC`, storedUid(e), e.uid, storedUid(e));
        const row = find();
        if (!row) continue;
        const cal = this.#calendarOf(row);
        const store = (change: () => void) => void this.#store(cal, e.uid, change).catch((err: unknown) => console.error('Calendar message:', (err as Error).message));
        if (method === 'REPLY' && row.is_organizer) {
          const status = e.attendees.find((a) => a.address.toLowerCase() === sender)?.status;
          store(() => {
            const now = find();
            const attendees = (JSON.parse(now?.attendees ?? '[]') as Attendee[]).map((a) => (status && a.address.toLowerCase() === sender ? { ...a, status } : a));
            if (now) this.#db.run('UPDATE events SET attendees = ? WHERE id = ?', JSON.stringify(attendees), now.id);
          });
        } else if (!row.is_organizer && JSON.parse(row.organizer ?? '{}').address?.toLowerCase() === sender && (e.recurrence || e.sequence >= row.sequence)) {
          if (method === 'CANCEL' || e.cancelled) store(() => this.#dropIcs(e, cal.id));
          else if (method === 'REQUEST') store(() => {
            for (const x of events) {
              const moved = x.recurrence ? x.startUtc !== x.recurrence.utc : x.startUtc !== row.start_utc || x.endUtc !== row.end_utc;
              this.#dropIcs(x, cal.id);
              if (!x.cancelled) this.#insertIcs(x, { calendarId: cal.id, isOrganizer: false, myStatus: moved ? 'needs-action' : row.my_status, accountId: row.invite_account_id });
            }
          });
        }
      } catch (err) { console.error('Calendar message:', (err as Error).message); }
    }
  }

  importIcs(text: string): number {
    const { events } = parseIcs(text);
    this.#db.tx(() => events.forEach((e) => { this.#dropIcs(e, 1); if (!e.cancelled) this.#insertIcs(e, { calendarId: 1, isOrganizer: false, myStatus: null, accountId: null }); }));
    this.#bus.emit({ type: 'calendar' });
    return events.length;
  }
  exportIcs(): string { return buildIcs('PUBLISH', this.#db.all('SELECT e.* FROM events e JOIN calendars c ON c.id = e.calendar_id WHERE c.account_id IS NULL AND c.url IS NULL').map((r) => this.#ics(r))); }

  // ---- calendars on a CalDAV server ----
  // Their events are stored and expanded here like local ones; every change is written to the server at once.
  #locks = new Map<number, Promise<unknown>>();
  #locked<T>(accountId: number, work: () => Promise<T>): Promise<T> {
    const run = (this.#locks.get(accountId) ?? Promise.resolve()).then(work, work);
    this.#locks.set(accountId, run.catch(() => {}));
    return run;
  }
  /** Carries out a change and, if the calendar lives on a server, stores it there. If that fails, the change is undone. */
  async #store(cal: Row, uid: string, change: () => void) {
    const done = () => this.#bus.emit({ type: 'calendar' });
    if (!cal.account_id) { this.#db.tx(change); return done(); }
    await this.#locked(cal.account_id, async () => {
      this.#db.tx(change);
      try { await this.#push(cal, uid); }
      catch (e) {
        const o = this.#db.get('SELECT * FROM dav_objects WHERE calendar_id = ? AND uid = ?', cal.id, uid);
        this.#db.tx(() => this.#importObject(cal, uid, o?.ics ?? null));
        done();
        // The next synchronisation fetches what the other device wrote.
        if (e instanceof ConflictError) this.#db.run('UPDATE calendars SET sync_state = NULL WHERE id = ?', cal.id);
        throw e;
      }
      done();
    }).catch((e: unknown) => { if (e instanceof ConflictError) void this.syncRemote(cal.account_id, true).catch(() => {}); throw e; });
  }
  async #push(cal: Row, uid: string) {
    const dav = this.#mail.provider(cal.account_id).caldav;
    if (!dav) throw new Error(t('The account is not connected.'));
    const old = this.#db.get('SELECT * FROM dav_objects WHERE calendar_id = ? AND uid = ?', cal.id, uid), rows = this.#group(cal.id, uid);
    if (!rows.length) {
      if (old) { await dav.remove(old.href, old.etag); this.#db.run('DELETE FROM dav_objects WHERE calendar_id = ? AND href = ?', cal.id, old.href); }
      return;
    }
    const events = rows.map((r) => this.#ics(r)), moved = new Set(events.flatMap((e) => (e.recurrence ? [e.recurrence.utc] : [])));
    // Dates with an entry of their own are not exceptions for the server.
    for (const e of events) if (!e.recurrence) e.exdates = e.exdates.filter((d) => !moved.has(this.#toUtc(d, rows.find((r) => r.uid === e.uid)!)));
    const ics = storeIcs(events, old?.ics ?? null), href = old?.href ?? new URL(`${randomUUID()}.ics`, cal.remote_id).href;
    const etag = await dav.put(href, ics, old ? old.etag : null);
    this.#db.run('INSERT OR REPLACE INTO dav_objects (calendar_id, href, uid, etag, ics) VALUES (?, ?, ?, ?, ?)', cal.id, href, uid, etag, ics);
  }
  /** Replaces an event by what the server has. Ids stay, so that reminders are not shown twice. */
  #importObject(cal: Row, uid: string, ics: string | null) {
    const ids = new Map(this.#group(cal.id, uid).map((r) => [r.uid as string, r.id as number]));
    this.#dropGroup(cal.id, uid);
    if (!ics) return;
    const account = this.#mail.account(cal.account_id), mine = [account.email, ...account.aliases.map((a) => a.address), account.username, account.dav?.username].map((a) => a?.toLowerCase());
    const isMe = (a: Address | null) => !!a && mine.includes(a.address.toLowerCase());
    const { events } = parseIcs(ics);
    const master = events.find((e) => !e.recurrence);
    if (master) master.exdates.push(...events.flatMap((e) => (e.recurrence ? [master.allDay ? new Date(e.recurrence.utc).toISOString().slice(0, 10) : utcToLocal(e.recurrence.utc, master.tz)] : [])));
    for (const e of events) {
      if (e.cancelled) continue;
      const isOrganizer = !e.organizer || !e.attendees.length || isMe(e.organizer);
      this.#insertIcs(e, { calendarId: cal.id, isOrganizer, myStatus: isOrganizer ? null : e.attendees.find(isMe)?.status ?? null, accountId: cal.account_id, exact: true, id: ids.get(storedUid(e)) });
    }
  }
  async #syncDav(accountId: number, dav: CalDav) {
    const list = await dav.calendars(), rows = this.#storeCalendars(accountId, list);
    let changed = false, error: unknown = null;
    for (const [i, cal] of rows.entries()) {
      const { ctag } = list[i]!;
      if (!cal.visible || (ctag && ctag === cal.sync_state)) continue;
      try {
        const now = await dav.versions(cal.remote_id);
        const known = new Map(this.#db.all('SELECT href, uid, etag FROM dav_objects WHERE calendar_id = ?', cal.id).map((o) => [o.href as string, o]));
        const gone = [...known.values()].filter((o) => !now.has(o.href));
        const fresh = await dav.load(cal.remote_id, [...now].filter(([href, etag]) => known.get(href)?.etag !== etag).map(([href]) => href));
        this.#db.tx(() => {
          for (const o of gone) { this.#dropGroup(cal.id, o.uid); this.#db.run('DELETE FROM dav_objects WHERE calendar_id = ? AND href = ?', cal.id, o.href); }
          for (const f of fresh) {
            let uid = '';
            // One unreadable entry must not hold up the others; it stays on the server as it is.
            try { uid = parseIcs(f.data).events[0]?.uid ?? ''; if (uid) this.#importObject(cal, uid, f.data); } catch (e) { console.error('Calendar entry:', (e as Error).message); }
            this.#db.run('INSERT OR REPLACE INTO dav_objects (calendar_id, href, uid, etag, ics) VALUES (?, ?, ?, ?, ?)', cal.id, f.href, uid, f.etag, f.data);
          }
          this.#db.run('UPDATE calendars SET sync_state = ? WHERE id = ?', ctag, cal.id);
        });
        changed ||= gone.length + fresh.length > 0;
      } catch (e) { error ??= e; }
    }
    if (changed) this.#bus.emit({ type: 'calendar' });
    if (error) throw error;
  }

  // ---- server calendars ----
  async syncRemote(accountId: number, force = false) {
    const p = this.#mail.provider(accountId), cal = p.calendar;
    if ((!cal && !p.caldav) || (!force && Date.now() - (this.#remoteAt.get(accountId) ?? 0) < 60_000)) return;
    const now = Date.now();
    if (p.caldav) await this.#locked(accountId, () => this.#syncDav(accountId, p.caldav!));
    else if (cal) {
      const rows = this.#storeCalendars(accountId, await cal.calendars());
      let changed = false, error: unknown = null;
      for (const c of rows.filter((x) => x.visible)) {
        try { if (this.#storeRemote(accountId, c, await cal.list(now - REMOTE_PAST, now + REMOTE_FUTURE, c.main ? undefined : c.remote_id))) changed = true; }
        // A calendar someone else shares may be withdrawn at any time; that must not stop the others.
        catch (e) { if (c.main) error = e; else console.error('Calendar:', (e as Error).message); }
      }
      if (changed) this.#bus.emit({ type: 'calendar' });
      if (error) throw error;
    }
    this.#remoteAt.set(accountId, now);
  }
  /** Returns the rows in the order of the list. */
  #storeCalendars(accountId: number, list: RemoteCalendar[]): Row[] {
    const all = () => this.#db.all('SELECT * FROM calendars WHERE account_id = ?', accountId);
    const { rows, changed } = this.#db.tx(() => {
      const old = new Map(all().map((c) => [c.remote_id as string, c]));
      let changed = false;
      for (const c of list) {
        const values = [c.name, c.color, Number(c.writable), Number(c.primary)], prev = old.get(c.remoteId);
        old.delete(c.remoteId);
        if (prev && ['name', 'color', 'writable', 'main'].every((n, i) => prev[n] === values[i])) continue;
        changed = true;
        if (prev) this.#db.run('UPDATE calendars SET name = ?, color = ?, writable = ?, main = ? WHERE id = ?', ...values, prev.id);
        else this.#db.run('INSERT INTO calendars (name, color, writable, main, account_id, remote_id) VALUES (?, ?, ?, ?, ?, ?)', ...values, accountId, c.remoteId);
      }
      for (const c of old.values()) { changed = true; this.#db.run('DELETE FROM calendars WHERE id = ?', c.id); }
      const now = new Map(all().map((c) => [c.remote_id as string, c]));
      return { rows: list.map((c) => now.get(c.remoteId)!), changed };
    });
    if (changed) this.#changed();
    return rows;
  }
  #storeRemote(accountId: number, cal: Row, events: RemoteEvent[]): boolean {
    return this.#db.tx(() => {
      const old = new Map(this.#db.all('SELECT * FROM events WHERE account_id = ?', accountId).map((r) => [r.remote_id as string, r]));
      let changed = false;
      for (const e of events) {
        const local = (t: number) => (e.allDay ? new Date(t).toISOString().slice(0, 10) : utcToLocal(t, validTz(e.tz) ?? 'UTC'));
        const v = [e.seriesRemoteId, e.uid, e.title, e.location, e.description, local(e.start), local(e.end), validTz(e.tz) ?? 'UTC', Number(e.allDay), e.start, e.end, e.rrule,
          e.reminderMinutes, e.showAs, e.organizer ? JSON.stringify(e.organizer) : null, JSON.stringify(e.attendees), Number(e.isOrganizer), e.myStatus, cal.id];
        const names = ['series_remote_id', 'uid', 'title', 'location', 'description', 'start_local', 'end_local', 'tz', 'all_day', 'start_utc', 'end_utc', 'rrule', 'reminder_minutes', 'show_as', 'organizer', 'attendees', 'is_organizer', 'my_status', 'calendar_id'];
        const prev = old.get(e.remoteId);
        old.delete(e.remoteId);
        if (prev && names.every((n, i) => prev[n] === v[i])) continue;
        changed = true;
        if (prev) this.#db.run(`UPDATE events SET ${names.map((n) => `${n} = ?`).join(', ')} WHERE id = ?`, ...v, prev.id);
        else this.#db.run(`INSERT INTO events (${names.join(', ')}, account_id, remote_id) VALUES (${Array(names.length + 2).fill('?').join(',')})`, ...v, accountId, e.remoteId);
      }
      // Events from before there were several calendars belong to the main one.
      for (const r of old.values()) if (r.calendar_id === cal.id || (cal.main && !r.calendar_id)) { changed = true; this.#db.run('DELETE FROM events WHERE id = ?', r.id); }
      return changed;
    });
  }

  // ---- reminders ----
  checkReminders() {
    const now = Date.now();
    if (!this.#upcoming || this.#upcoming.until < now || this.#upcoming.until > now + UPCOMING) {
      this.#upcoming = { until: now + UPCOMING, events: this.list(now - DAY, now + 15 * DAY, true).filter((e) => e.reminderMinutes !== null && e.myStatus !== 'declined') };
    }
    for (const e of this.#upcoming.events) {
      // All-day events are stored as UTC days; remind relative to midnight of the user's day.
      const start = e.allDay ? new Date(`${new Date(e.start).toISOString().slice(0, 10)}T00:00:00`).getTime() : e.start;
      const due = start - e.reminderMinutes! * 60_000;
      if (due > now || start < now - 10 * 60_000) continue;
      if (!this.#db.run('INSERT OR IGNORE INTO reminders_shown VALUES (?, ?)', `${e.eventId}:${e.start}`, now).changes) continue;
      this.#bus.emit({ type: 'notify', kind: 'reminder', title: e.title || t('(No title)'), body: `${this.#when(e.start, e.end, e.allDay, Intl.DateTimeFormat().resolvedOptions().timeZone)}${e.location ? ` · ${e.location}` : ''}` });
    }
    this.#db.run('DELETE FROM reminders_shown WHERE at < ?', now - 60 * DAY);
  }
}
