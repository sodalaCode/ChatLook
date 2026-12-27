import { randomUUID } from 'node:crypto';
import ICAL from 'ical.js';
import { locale, msg, t } from '../../shared/i18n.ts';
import type { Attendee, CalendarOccurrence, ComposePayload, EventInput, EventScope, InviteInfo } from '../../shared/types.ts';
import type { Db, Row } from '../db.ts';
import type { EventBus } from '../events.ts';
import { escapeHtml, textToHtml } from '../mail/html.ts';
import type { Outbox } from '../mail/outbox.ts';
import type { MailService } from '../mail/service.ts';
import type { RemoteEvent } from '../providers/types.ts';
import { buildIcs, parseIcs, type IcsEvent } from './ics.ts';
import { startTime, usableRule } from './recur.ts';
import { addLocal, localDiff, localToUtc, utcToLocal, validTz } from './time.ts';

const DAY = 86_400_000;
const REMOTE_PAST = 60 * DAY, REMOTE_FUTURE = 400 * DAY;
/** Changed dates of a series are stored as events of their own; the date itself is excluded from the series. */
const storedUid = (e: IcsEvent) => (e.recurrence ? `${e.uid}#${e.recurrence.utc}` : e.uid);
type Response = 'accepted' | 'tentative' | 'declined';
const ANSWER: Record<Response, string> = { accepted: msg('Accepted'), tentative: msg('Tentative'), declined: msg('Declined') };

export class CalendarService {
  #db: Db; #mail: MailService; #outbox: Outbox; #bus: EventBus;
  #remoteAt = new Map<number, number>();
  constructor(db: Db, mail: MailService, outbox: Outbox, bus: EventBus) { this.#db = db; this.#mail = mail; this.#outbox = outbox; this.#bus = bus; }

  // ---- reading ----
  list(from: number, to: number): CalendarOccurrence[] {
    const rows = this.#db.all('SELECT * FROM events WHERE (rrule IS NULL AND start_utc < ? AND end_utc > ?) OR (rrule IS NOT NULL AND account_id IS NOT NULL AND start_utc < ? AND end_utc > ?) OR (rrule IS NOT NULL AND account_id IS NULL AND start_utc < ?)', to, from, to, from, to);
    // Servers deliver occurrences already expanded; only local series are expanded here.
    return rows.flatMap((r) => (r.rrule && !r.account_id ? this.#expand(r, from, to) : [this.#occurrence(r, r.start_utc, r.end_utc)])).sort((a, b) => a.start - b.start);
  }
  #occurrence(r: Row, start: number, end: number): CalendarOccurrence {
    return {
      key: `${r.id}:${start}`, eventId: r.id, accountId: r.account_id, title: r.title, location: r.location, description: r.description, start, end,
      allDay: !!r.all_day, recurring: !!r.rrule || !!r.series_remote_id, rrule: r.rrule, tz: r.tz, reminderMinutes: r.reminder_minutes, showAs: r.show_as,
      organizer: r.organizer ? JSON.parse(r.organizer) : null, attendees: JSON.parse(r.attendees), isOrganizer: !!r.is_organizer, myStatus: r.my_status,
    };
  }
  #toUtc(local: string, r: Row) { return r.all_day ? Date.parse(`${local.slice(0, 10)}T00:00:00Z`) : localToUtc(local, r.tz); }
  #expand(r: Row, from: number, to: number): CalendarOccurrence[] {
    const out: CalendarOccurrence[] = [];
    const skip = new Set(JSON.parse(r.exdates) as string[]);
    const length = localDiff(r.start_local, r.end_local);
    let found = false;
    try {
      // UNTIL is given in UTC but compared in wall clock time here.
      const rule = ICAL.Recur.fromString(String(r.rrule).replace(/UNTIL=(\d{8}T\d{6})Z/, (_, u: string) => {
        const ms = Date.parse(`${u.slice(0, 4)}-${u.slice(4, 6)}-${u.slice(6, 8)}T${u.slice(9, 11)}:${u.slice(11, 13)}:00Z`);
        return `UNTIL=${utcToLocal(ms, r.tz).replace(/[-:]/g, '')}00`;
      }));
      const it = rule.iterator(startTime(r.all_day ? r.start_local.slice(0, 10) : r.start_local));
      for (let i = 0; i < 20_000; i++) {
        const t = it.next();
        if (!t) break;
        found = true;
        const local = r.all_day ? t.toString().slice(0, 10) : t.toString().slice(0, 16);
        const start = this.#toUtc(local, r);
        if (start >= to) break;
        const end = r.all_day ? start + length : this.#toUtc(addLocal(local, length), r);
        if (end > from && !skip.has(local)) out.push(this.#occurrence(r, start, end));
      }
    } catch { /* A rule that cannot be worked out must not hide the rest of the calendar. */ }
    if (!found && r.start_utc < to && r.end_utc > from) out.push(this.#occurrence(r, r.start_utc, r.end_utc));
    return out;
  }
  busy(from: number, to: number) {
    return this.list(from, to).filter((e) => e.showAs !== 'free' && e.myStatus !== 'declined').map((e) => ({ start: e.start, end: e.end }));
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

  /** `sendFrom`: the mail account that sends invitations for local events. */
  async create(e: EventInput, sendFrom: number | null) {
    this.#check(e);
    if (e.accountId) {
      const cal = this.#remoteCalendar(e.accountId);
      await cal.create(e);
      return this.syncRemote(e.accountId, true);
    }
    const organizer = sendFrom ? this.#mail.account(sendFrom) : null;
    if (e.attendees.length && !organizer) throw new Error(t('Invitations need an email account as the sender.'));
    const { id } = this.#db.run(`INSERT INTO events (title, location, description, start_local, end_local, tz, all_day, start_utc, end_utc, rrule, reminder_minutes, show_as,
      uid, organizer, attendees, is_organizer, invite_account_id) VALUES (${Array(17).fill('?').join(',')})`, ...this.#columns(e),
      `${randomUUID()}@chatlook`, organizer && e.attendees.length ? JSON.stringify({ name: organizer.name, address: organizer.email }) : null,
      JSON.stringify(e.attendees.map((a) => ({ ...a, status: 'needs-action' }))), 1, sendFrom);
    this.#notifyAttendees(id, 'REQUEST', e.attendees);
    this.#bus.emit({ type: 'calendar' });
  }

  async update(id: number, e: EventInput, scope: EventScope, occurrenceStart: number | null) {
    this.#check(e);
    const r = this.#event(id);
    if (r.account_id) {
      await this.#remoteCalendar(r.account_id).update(r.remote_id, e, scope);
      return this.syncRemote(r.account_id, true);
    }
    if (r.rrule && scope === 'occurrence' && occurrenceStart !== null) {
      // Take the single date out of the series and store it as an event of its own.
      this.#exclude(r, occurrenceStart);
      return this.create({ ...e, rrule: null }, r.invite_account_id);
    }
    if (r.rrule && occurrenceStart !== null && !!r.all_day === e.allDay) {
      // The form shows one date of the series; what it was moved by applies to the start of the series.
      const by = localDiff(this.#local(occurrenceStart, r), e.start), length = localDiff(e.start, e.end), start = addLocal(r.start_local, by);
      e = { ...e, start, end: addLocal(start, length) };
    }
    const before = JSON.parse(r.attendees) as Attendee[];
    const attendees = e.attendees.map((a) => ({ ...a, status: before.find((b) => b.address.toLowerCase() === a.address.toLowerCase())?.status ?? 'needs-action' as const }));
    this.#db.run(`UPDATE events SET title=?, location=?, description=?, start_local=?, end_local=?, tz=?, all_day=?, start_utc=?, end_utc=?, rrule=?, reminder_minutes=?, show_as=?,
      attendees=?, sequence=sequence+1 WHERE id=?`, ...this.#columns(e), JSON.stringify(attendees), id);
    if (r.is_organizer) {
      const removed = before.filter((b) => !attendees.some((a) => a.address.toLowerCase() === b.address.toLowerCase()));
      this.#notifyAttendees(id, 'CANCEL', removed);
      this.#notifyAttendees(id, 'REQUEST', attendees);
    }
    this.#bus.emit({ type: 'calendar' });
  }

  async remove(id: number, scope: EventScope, occurrenceStart: number | null) {
    const r = this.#event(id);
    if (r.account_id) {
      await this.#remoteCalendar(r.account_id).remove(r.remote_id, scope);
      return this.syncRemote(r.account_id, true);
    }
    if (r.rrule && scope === 'occurrence' && occurrenceStart !== null) {
      this.#exclude(r, occurrenceStart);
      if (r.is_organizer) this.#notifyAttendees(id, 'REQUEST', JSON.parse(r.attendees));
    } else {
      if (r.is_organizer) this.#notifyAttendees(id, 'CANCEL', JSON.parse(r.attendees));
      this.#db.run('DELETE FROM events WHERE id = ?', id);
    }
    this.#bus.emit({ type: 'calendar' });
  }

  #event(id: number): Row { const r = this.#db.get('SELECT * FROM events WHERE id = ?', id); if (!r) throw new Error(t('The event no longer exists.')); return r; }
  #remoteCalendar(accountId: number) { const c = this.#mail.provider(accountId).calendar; if (!c) throw new Error('This account has no server calendar.'); return c; }
  #exclude(r: Row, start: number) {
    this.#db.run('UPDATE events SET exdates = ?, sequence = sequence + 1 WHERE id = ?', JSON.stringify([...JSON.parse(r.exdates), this.#local(start, r)]), r.id);
  }

  // ---- invitations by mail (accounts without a server calendar) ----
  #ics(r: Row): IcsEvent {
    return {
      uid: r.uid, title: r.title, location: r.location, description: r.description, start: r.start_local, end: r.end_local, tz: r.tz, allDay: !!r.all_day,
      startUtc: r.start_utc, endUtc: r.end_utc, rrule: r.rrule, exdates: JSON.parse(r.exdates), reminderMinutes: r.reminder_minutes,
      organizer: r.organizer ? JSON.parse(r.organizer) : null, attendees: JSON.parse(r.attendees), sequence: r.sequence, cancelled: false, recurrence: null,
    };
  }
  #when(start: number, end: number, allDay: boolean, tz: string) {
    if (allDay) return new Date(start).toLocaleDateString(locale(), { dateStyle: 'full', timeZone: 'UTC' });
    return `${new Date(start).toLocaleString(locale(), { dateStyle: 'full', timeStyle: 'short', timeZone: tz })} – ${new Date(end).toLocaleTimeString(locale(), { timeStyle: 'short', timeZone: tz })}`;
  }
  #mailBase(accountId: number, subject: string, html: string): ComposePayload {
    return { accountId, mode: 'new', to: [], cc: [], bcc: [], subject, html, relatedMessageId: null, includeQuote: false, forwardAttachmentIds: [], attachments: [], importance: 'normal', requestReadReceipt: false };
  }
  #notifyAttendees(id: number, method: 'REQUEST' | 'CANCEL', to: { name: string; address: string }[]) {
    const r = this.#event(id);
    if (!to.length || !r.invite_account_id) return;
    const html = `<p>${method === 'CANCEL' ? t('This event has been cancelled:') : t('You are invited to this event:')}</p><p><b>${escapeHtml(r.title)}</b><br>${escapeHtml(this.#when(r.start_utc, r.end_utc, !!r.all_day, r.tz))}${r.location ? `<br>${escapeHtml(r.location)}` : ''}</p>${textToHtml(r.description)}`;
    const payload = this.#mailBase(r.invite_account_id, `${method === 'CANCEL' ? `${t('Cancelled')}: ` : ''}${r.title}`, html);
    this.#outbox.enqueue({ ...payload, to: to.map(({ name, address }) => ({ name, address })) }, Date.now(), { ics: { method, content: buildIcs(method, [this.#ics(r)]) } });
  }

  invite(m: Row): InviteInfo | null {
    if (!m.ics) return null;
    try {
      const { method, events: [e] } = parseIcs(m.ics);
      if (!e || !['REQUEST', 'CANCEL', 'REPLY', 'PUBLISH'].includes(method)) return null;
      return { method, uid: e.uid, title: e.title, start: e.startUtc, end: e.endUtc, allDay: e.allDay, location: e.location, organizer: e.organizer, recurring: !!e.rrule, myStatus: m.invite_status };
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
    const me = { name: account.name, address: account.email, status };
    const reply = buildIcs('REPLY', [{ ...e, attendees: [me], reminderMinutes: null }]);
    const text = `${t(ANSWER[status])}: ${e.title}${comment ? `\n\n${comment}` : ''}`;
    this.#outbox.enqueue({ ...this.#mailBase(m.account_id, `${t(ANSWER[status])}: ${e.title}`, textToHtml(text)), to: [e.organizer] }, Date.now(), { ics: { method: 'REPLY', content: reply } });
    this.#db.tx(() => {
      this.#db.run('UPDATE messages SET invite_status = ? WHERE id = ?', status, messageId);
      if (this.#db.get('SELECT 1 FROM events WHERE account_id IS NULL AND uid = ? AND is_organizer = 1', e.uid)) return;
      for (const x of events) {
        this.#dropIcs(x);
        if (status !== 'declined' && !x.cancelled) this.#insertIcs({ ...x, attendees: x.attendees.map((a) => (a.address.toLowerCase() === account.email.toLowerCase() ? { ...a, status } : a)) }, false, status, m.account_id);
      }
    });
    this.#bus.emit({ type: 'calendar' }); this.#bus.emit({ type: 'mail' });
  }

  /** Removes the stored event, or takes the single date out of its series. */
  #dropIcs(e: IcsEvent) {
    this.#db.run('DELETE FROM events WHERE account_id IS NULL AND (uid = ?1 OR (?2 AND substr(uid, 1, length(?1) + 1) = ?1 || \'#\'))', storedUid(e), Number(!e.recurrence));
    const series = e.recurrence && this.#db.get('SELECT * FROM events WHERE account_id IS NULL AND uid = ? AND rrule IS NOT NULL', e.uid);
    if (series && !this.#isExcluded(series, e.recurrence!.utc)) this.#exclude(series, e.recurrence!.utc);
  }
  #isExcluded(r: Row, start: number) { return JSON.parse(r.exdates).includes(this.#local(start, r)); }
  #local(start: number, r: Row) { return r.all_day ? new Date(start).toISOString().slice(0, 10) : utcToLocal(start, r.tz); }

  #insertIcs(e: IcsEvent, isOrganizer: boolean, myStatus: string | null, accountId: number | null) {
    this.#db.run(`INSERT INTO events (uid, title, location, description, start_local, end_local, tz, all_day, start_utc, end_utc, rrule, exdates, reminder_minutes, show_as, organizer, attendees, is_organizer, my_status, sequence, invite_account_id)
      VALUES (${Array(20).fill('?').join(',')})`, storedUid(e), e.title, e.location, e.description, e.start, e.end, e.tz, Number(e.allDay), e.startUtc, e.endUtc, e.rrule && usableRule(e.rrule, e.start) ? e.rrule : null, JSON.stringify(e.exdates),
      e.reminderMinutes ?? (e.allDay ? null : 15), myStatus === 'tentative' ? 'tentative' : 'busy', e.organizer ? JSON.stringify(e.organizer) : null, JSON.stringify(e.attendees), Number(isOrganizer), myStatus, e.sequence, accountId);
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
        const row = this.#db.get('SELECT * FROM events WHERE account_id IS NULL AND uid IN (?, ?) ORDER BY uid = ? DESC', storedUid(e), e.uid, storedUid(e));
        if (!row) continue;
        if (method === 'REPLY' && row.is_organizer) {
          const status = e.attendees.find((a) => a.address.toLowerCase() === sender)?.status;
          const attendees = (JSON.parse(row.attendees) as Attendee[]).map((a) => (status && a.address.toLowerCase() === sender ? { ...a, status } : a));
          this.#db.run('UPDATE events SET attendees = ? WHERE id = ?', JSON.stringify(attendees), row.id);
        } else if (!row.is_organizer && JSON.parse(row.organizer ?? '{}').address?.toLowerCase() === sender && (e.recurrence || e.sequence >= row.sequence)) {
          if (method === 'CANCEL' || e.cancelled) this.#db.tx(() => this.#dropIcs(e));
          else if (method === 'REQUEST') this.#db.tx(() => {
            for (const x of events) {
              const moved = x.recurrence ? x.startUtc !== x.recurrence.utc : x.startUtc !== row.start_utc || x.endUtc !== row.end_utc;
              this.#dropIcs(x);
              if (!x.cancelled) this.#insertIcs(x, false, moved ? 'needs-action' : row.my_status, row.invite_account_id);
            }
          });
        } else continue;
        this.#bus.emit({ type: 'calendar' });
      } catch (err) { console.error('Calendar message:', (err as Error).message); }
    }
  }

  importIcs(text: string): number {
    const { events } = parseIcs(text);
    this.#db.tx(() => events.forEach((e) => { this.#dropIcs(e); if (!e.cancelled) this.#insertIcs(e, false, null, null); }));
    this.#bus.emit({ type: 'calendar' });
    return events.length;
  }
  exportIcs(): string { return buildIcs('PUBLISH', this.#db.all('SELECT * FROM events WHERE account_id IS NULL').map((r) => this.#ics(r))); }

  // ---- server calendars ----
  async syncRemote(accountId: number, force = false) {
    const cal = this.#mail.provider(accountId).calendar;
    if (!cal || (!force && Date.now() - (this.#remoteAt.get(accountId) ?? 0) < 60_000)) return;
    const now = Date.now();
    const events = await cal.list(now - REMOTE_PAST, now + REMOTE_FUTURE);
    this.#remoteAt.set(accountId, now);
    if (this.#storeRemote(accountId, events)) this.#bus.emit({ type: 'calendar' });
  }
  #storeRemote(accountId: number, events: RemoteEvent[]): boolean {
    return this.#db.tx(() => {
      const old = new Map(this.#db.all('SELECT * FROM events WHERE account_id = ?', accountId).map((r) => [r.remote_id as string, r]));
      let changed = false;
      for (const e of events) {
        const local = (t: number) => (e.allDay ? new Date(t).toISOString().slice(0, 10) : utcToLocal(t, validTz(e.tz) ?? 'UTC'));
        const v = [e.seriesRemoteId, e.uid, e.title, e.location, e.description, local(e.start), local(e.end), validTz(e.tz) ?? 'UTC', Number(e.allDay), e.start, e.end, e.rrule,
          e.reminderMinutes, e.showAs, e.organizer ? JSON.stringify(e.organizer) : null, JSON.stringify(e.attendees), Number(e.isOrganizer), e.myStatus];
        const names = ['series_remote_id', 'uid', 'title', 'location', 'description', 'start_local', 'end_local', 'tz', 'all_day', 'start_utc', 'end_utc', 'rrule', 'reminder_minutes', 'show_as', 'organizer', 'attendees', 'is_organizer', 'my_status'];
        const prev = old.get(e.remoteId);
        old.delete(e.remoteId);
        if (prev && names.every((n, i) => prev[n] === v[i])) continue;
        changed = true;
        if (prev) this.#db.run(`UPDATE events SET ${names.map((n) => `${n} = ?`).join(', ')} WHERE id = ?`, ...v, prev.id);
        else this.#db.run(`INSERT INTO events (${names.join(', ')}, account_id, remote_id) VALUES (${Array(names.length + 2).fill('?').join(',')})`, ...v, accountId, e.remoteId);
      }
      for (const r of old.values()) { changed = true; this.#db.run('DELETE FROM events WHERE id = ?', r.id); }
      return changed;
    });
  }

  // ---- reminders ----
  checkReminders() {
    const now = Date.now();
    for (const e of this.list(now - DAY, now + 15 * DAY)) {
      if (e.reminderMinutes === null || e.myStatus === 'declined') continue;
      // All-day events are stored as UTC days; remind relative to midnight of the user's day.
      const start = e.allDay ? new Date(`${new Date(e.start).toISOString().slice(0, 10)}T00:00:00`).getTime() : e.start;
      const due = start - e.reminderMinutes * 60_000;
      if (due > now || start < now - 10 * 60_000) continue;
      if (!this.#db.run('INSERT OR IGNORE INTO reminders_shown VALUES (?, ?)', `${e.eventId}:${e.start}`, now).changes) continue;
      this.#bus.emit({ type: 'notify', kind: 'reminder', title: e.title || t('(No title)'), body: `${this.#when(e.start, e.end, e.allDay, Intl.DateTimeFormat().resolvedOptions().timeZone)}${e.location ? ` · ${e.location}` : ''}` });
    }
    this.#db.run('DELETE FROM reminders_shown WHERE at < ?', now - 60 * DAY);
  }
}
