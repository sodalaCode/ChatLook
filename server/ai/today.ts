import type { Brief, MailRef, Today } from '../../shared/types.ts';
import type { CalendarService } from '../calendar/service.ts';
import type { Db } from '../db.ts';
import type { MailService } from '../mail/service.ts';
import type { Pim } from '../pim.ts';
import type { SettingsStore } from '../settings.ts';
import { isHidden } from './access.ts';
import { cite } from './assistant.ts';
import type { FollowUps } from './followups.ts';
import { current, mailRef, type Mailbox } from './mailbox.ts';
import type { AiPipeline } from './pipeline.ts';
import { askSchema, askShape, briefSystem, fence } from './prompts.ts';

const DAY = 86_400_000;
const isoToday = () => new Date().toLocaleDateString('sv-SE');

/** What matters today, put together on this computer. Only the short summary comes from the AI: on request, or once in the morning if the user has set a time for it. */
export class DayView {
  #db: Db; #mail: MailService; #calendar: CalendarService; #pim: Pim; #settings: SettingsStore; #followUps: FollowUps; #mailbox: Mailbox; #ai: AiPipeline;
  constructor(db: Db, mail: MailService, calendar: CalendarService, pim: Pim, settings: SettingsStore, followUps: FollowUps, mailbox: Mailbox, ai: AiPipeline) {
    this.#db = db; this.#mail = mail; this.#calendar = calendar; this.#pim = pim; this.#settings = settings; this.#followUps = followUps; this.#mailbox = mailbox; this.#ai = ai;
  }

  #parts() {
    const start = new Date(); start.setHours(0, 0, 0, 0);
    const today = isoToday(), next = new Date(start.getTime() + 36 * 3_600_000); next.setHours(0, 0, 0, 0);
    // All-day events are UTC days, so the span is asked a little wider and then checked by the local day.
    const events = this.#calendar.list(start.getTime() - DAY, next.getTime() + DAY).filter((e) => (e.allDay
      ? new Date(e.start).toISOString().slice(0, 10) <= today && new Date(e.end).toISOString().slice(0, 10) > today : e.start < next.getTime() && e.end > start.getTime()) && e.myStatus !== 'declined');
    return {
      events, important: this.#mail.store.list({ view: 'important', limit: 15 }), drafts: this.#mail.store.list({ view: 'ai', limit: 15 }),
      followUps: this.#followUps.list(), tasks: this.#pim.tasks().filter((x) => !x.done && x.due && x.due <= today), suggestions: this.#mail.store.openSuggestions(20), flagged: this.#mail.store.dueFlags(today),
    };
  }
  get(): Today { return { ...this.#parts(), brief: this.#brief() }; }
  #brief(): Brief | null {
    const r = this.#db.get('SELECT * FROM briefs WHERE day = ?', isoToday());
    return r ? { text: r.text, refs: (JSON.parse(r.refs) as MailRef[]).map((x) => current(x, (id) => this.#mail.store.row(id))), createdAt: r.created_at } : null;
  }

  #tried = '';
  /** Once a day at the time in the settings, or as soon as ChatLook runs after it. Returns the overview if one was written. */
  async morning(now = new Date()): Promise<Brief | null> {
    const { aiEnabled, aiBriefAt } = this.#settings.get(), today = isoToday();
    if (!aiEnabled || !aiBriefAt || this.#tried === today || now.toTimeString().slice(0, 5) < aiBriefAt) return null;
    // Also after a failure only once; the button is always there.
    this.#tried = today;
    if (this.#brief()) return null;
    const p = this.#parts();
    return p.events.length + p.important.length + p.drafts.length + p.followUps.length + p.tasks.length ? this.write() : null;
  }

  async write(): Promise<Brief> {
    const p = this.#parts(), mark = fence(), seen = new Map<number, MailRef>(), excluded = this.#settings.get().aiExcluded;
    const show = (ids: number[]) => ids.map((id) => this.#mail.store.row(id)).filter((m) => m && !isHidden(m, excluded)).map((m) => {
      seen.set(m!.id, mailRef(m!));
      const summary = this.#mail.store.ai(m!.id)?.summary;
      return `${this.#mailbox.line(m!, summary ? 0 : 500)}${summary ? `\nSummary: ${summary}` : ''}`;
    }).join('\n\n');
    const open = p.followUps.filter((f) => { const m = f.messageId ? this.#mail.store.row(f.messageId) : undefined; return m && !isHidden(m, excluded) && !!seen.set(m.id, mailRef(m)); });
    const now = new Date(), start = new Date(now); start.setHours(0, 0, 0, 0);
    const user = [
      `Now it is ${now.toLocaleString('en-GB', { dateStyle: 'full', timeStyle: 'short' })}.`,
      `Appointments of today and tomorrow:\n${mark('Calendar', this.#mailbox.events(start.getTime(), start.getTime() + 2 * DAY))}`,
      `Important messages that are not answered yet:\n${mark('Messages', show(p.important.map((m) => m.id)) || 'none')}`,
      `Reply drafts that are ready to be checked:\n${mark('Drafts', show(p.drafts.filter((d) => !p.important.some((m) => m.id === d.id)).map((m) => m.id)) || 'none')}`,
      `Open matters from messages the person sent:\n${mark('Open', open.map((f) => `[M${f.messageId}] ${f.kind === 'waiting' ? 'waiting for a reply from' : 'promised to'} ${f.person}: ${f.text || f.subject}${f.due ? `, due ${new Date(f.due).toLocaleDateString('sv-SE')}` : ''}`).join('\n') || 'none')}`,
      `Tasks that are due:\n${mark('Tasks', p.tasks.map((x) => `${x.title}, due ${x.due}`).join('\n') || 'none')}`,
    ].join('\n\n');
    const r = await this.#ai.run({ purpose: 'ask', system: briefSystem(), user, schema: askSchema, validate: askShape });
    const { text, refs } = cite(r.value.answer, seen);
    this.#db.run('INSERT OR REPLACE INTO briefs (day, text, refs, created_at) VALUES (?, ?, ?, ?)', isoToday(), text, JSON.stringify(refs), Date.now());
    this.#db.run('DELETE FROM briefs WHERE created_at < ?', Date.now() - 30 * DAY);
    return this.#brief()!;
  }
}
