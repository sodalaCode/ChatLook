import { z } from 'zod';
import { t } from '../../shared/i18n.ts';
import type { Address, AiNote, DayPlan, MailRef, Understood } from '../../shared/types.ts';
import type { CalendarService } from '../calendar/service.ts';
import type { MailService } from '../mail/service.ts';
import type { Pim } from '../pim.ts';
import type { SettingsStore } from '../settings.ts';
import { isExcluded, isHidden } from './access.ts';
import { cite } from './assistant.ts';
import type { FollowUps } from './followups.ts';
import type { Knowledge } from './knowledge.ts';
import { current, mailRef, type Mailbox, type Mark } from './mailbox.ts';
import type { AiPipeline } from './pipeline.ts';
import { askSchema, askShape, fence, limit, list, object, str, uiLanguage, UNTRUSTED, who } from './prompts.ts';
import type { Db, Row } from '../db.ts';

const DAY = 86_400_000, MINUTE = 60_000;
/** Working hours into which the day is planned, and the grid it is planned on. */
const OPENS = 8, CLOSES = 18, STEP = 5;
const KEEP = 90 * DAY;
const PEOPLE = 6, MAIL_CHARS = 1_500;

type PlanBlock = DayPlan['blocks'][number];
export interface MeetingInfo { title: string; description: string; location: string; start: number; end: number; people: Address[]; organizer: Address | null; /** Empty for an event that is not saved yet. */ uid: string }

const FOREIGN = () => UNTRUSTED.replace('in “reason” or “openQuestions”', 'in the answer');
const notes = `- Back up statements from messages with their identifier in square brackets right behind them, for example [M12]. Only use identifiers that were shown to you.
- Make nothing up. Plain text without Markdown; list items start with “– ” on a new line.

Reply only with a JSON object with the field “answer”.`;

const meetingSystem = () => `You prepare the mailbox owner for a meeting, in ${uiLanguage()}. ${FOREIGN()}

- At most 180 words, without a greeting. First what the meeting is probably about, then what was last agreed or is still open with these people, then what the owner should have ready or decide.
- Leave out messages that have nothing to do with the meeting. If there is nothing useful, say so in one sentence.
${notes}`;
const personSystem = () => `You remind the mailbox owner of where they stand with a person, in ${uiLanguage()}. ${FOREIGN()}

- At most 110 words, without a greeting. What the two are dealing with at the moment, what was agreed last, who is waiting for what.
- Describe only what the messages say. No judgement of the person, and nothing about their private life, health or beliefs.
${notes}`;

const planSchema = object({ blocks: { type: 'array', items: object({ item: str, start: str, minutes: { type: 'integer' }, why: str }) } });
const planShape = z.object({ blocks: z.array(z.object({ item: z.string(), start: z.string(), minutes: z.number(), why: z.string() })) });
const planSystem = () => `You plan the working day of the mailbox owner by giving open items a time between their appointments. ${FOREIGN()}

- Use only the free times that are given, and only identifiers from the list. Each item at most once. Blocks must not overlap.
- What is due first or urgent comes first. Put short replies one after the other, and demanding work into a long free stretch. Estimate the length realistically: 10 to 20 minutes for a reply, 25 to 120 for work.
- Do not fill the whole day: leave at least a quarter of the free time open and some minutes after appointments. Leave out what can wait.

Reply only with a JSON object with the field “blocks”: a list of objects with item (the identifier, for example "T3" or "M12"), start (“HH:MM”), minutes and why (at most twelve words in ${uiLanguage()}).`;

const stepsSchema = object({ steps: list }), stepsShape = z.object({ steps: z.array(z.string()) });
const stepsSystem = () => `You break a task down into steps for its owner. ${FOREIGN()}

- Three to eight steps in a sensible order, each one definite action of at most ten words that begins with the verb, in the language of the task.
- Only what the task really needs. Do not invent names, dates or amounts. If the task is a single step already, return an empty list.

Reply only with a JSON object with the field “steps”.`;

const REPEATS = ['none', 'daily', 'weekdays', 'weekly', 'every two weeks', 'monthly', 'yearly'] as const;
const RULES: Record<(typeof REPEATS)[number], string | null> = { none: null, daily: 'FREQ=DAILY', weekdays: 'FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR', weekly: 'FREQ=WEEKLY', 'every two weeks': 'FREQ=WEEKLY;INTERVAL=2', monthly: 'FREQ=MONTHLY', yearly: 'FREQ=YEARLY' };
const quickSchema = object({ kind: { type: 'string', enum: ['event', 'task'] }, title: str, start: str, end: str, location: str, repeat: { type: 'string', enum: [...REPEATS] }, people: list, due: str, notes: str, important: { type: 'boolean' } });
const quickShape = z.object({ kind: z.enum(['event', 'task']), title: z.string(), start: z.string(), end: z.string(), location: z.string(), repeat: z.enum(REPEATS).catch('none'), people: z.array(z.string()), due: z.string(), notes: z.string().catch(''), important: z.boolean().catch(false) });
const quickSystem = () => `You turn a sentence of the user into an appointment or a task. They see the filled-in form before anything is stored.

Reply only with a JSON object with these fields:
- kind: "event" for something that takes place at a time or on a day, "task" for something to be done, also if it has a deadline.
- title: short, in the language of the sentence, without date, time, place and the people invited, unless it would say nothing without them.
- start, end: for events local time “YYYY-MM-DDTHH:MM”, or “YYYY-MM-DD” for whole days (end is then the last day). end empty if neither an end nor a length is given. Both empty for tasks. Work out words like “tomorrow” or “next Tuesday” from the current date; without a year the next such day is meant.
- location: the place, otherwise empty.
- people: names or addresses of the others who take part, exactly as in the sentence; otherwise empty.
- repeat: how often an event repeats; "none" if the sentence does not say so.
- due: for tasks the day “YYYY-MM-DD”, otherwise empty.
- notes: details of the sentence that fit nowhere else, otherwise empty.
- important: true only if a task is called important or urgent.`;

const isoDay = (d: Date) => d.toLocaleDateString('sv-SE');
const clock = (ms: number) => new Date(ms).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
const local = (ms: number) => `${isoDay(new Date(ms))}T${clock(ms)}`;
export const short = (s: string, n = 200) => s.replace(/\s+/g, ' ').trim().slice(0, n);
/** A day or time that exists. */
export const real = (s: string) => { const d = /^(\d{4}-\d{2}-\d{2})(T([01]\d|2[0-3]):[0-5]\d)?$/.exec(s)?.[1]; return !!d && !Number.isNaN(Date.parse(d)) && new Date(Date.parse(d)).toISOString().startsWith(d); };

/** From what the AI says to a period as the form has it: a whole day ends on the next one, and without an end an appointment takes an hour. */
export function period(start: string, until: string): { start: string; end: string; allDay: boolean } {
  const allDay = start.length === 10, last = real(until) && until.length === start.length && until >= start ? until : '';
  return { start, allDay, end: allDay ? new Date(Date.parse(last || start) + DAY).toISOString().slice(0, 10) : last > start ? last : local(new Date(start).getTime() + 60 * MINUTE) };
}

/** Help with time and people. Runs only when the user asks for it, and only proposes: the user stores what they like. */
export class Planner {
  #db: Db; #mail: MailService; #calendar: CalendarService; #pim: Pim; #settings: SettingsStore; #followUps: FollowUps; #mailbox: Mailbox; #knowledge: Knowledge; #ai: AiPipeline;
  constructor(db: Db, mail: MailService, calendar: CalendarService, pim: Pim, settings: SettingsStore, followUps: FollowUps, mailbox: Mailbox, knowledge: Knowledge, ai: AiPipeline) {
    this.#db = db; this.#mail = mail; this.#calendar = calendar; this.#pim = pim; this.#settings = settings; this.#followUps = followUps; this.#mailbox = mailbox; this.#knowledge = knowledge; this.#ai = ai;
  }
  get #excluded() { return this.#settings.get().aiExcluded; }
  /** What was written down stays with the person or event for a while, only on this computer. */
  #save(about: string, kind: 'person' | 'meeting', stamp: string, { text, refs }: { text: string; refs: MailRef[] }): AiNote {
    const at = Date.now();
    if (about) this.#db.tx(() => {
      this.#db.run(`DELETE FROM ai_notes WHERE kind IN ('person', 'meeting') AND created_at < ?`, at - KEEP);
      this.#db.run('INSERT OR REPLACE INTO ai_notes (about, kind, text, refs, stamp, created_at) VALUES (?, ?, ?, ?, ?, ?)', about, kind, text, JSON.stringify(refs), stamp, at);
    });
    return { kind, text, refs, createdAt: at, outdated: false };
  }
  #note(about: string, kind: 'person' | 'meeting', stamp: string): AiNote | null {
    const r = this.#db.get('SELECT * FROM ai_notes WHERE about = ? AND kind = ?', about, kind);
    return r ? { kind, text: r.text, refs: (JSON.parse(r.refs) as MailRef[]).map((x) => current(x, (id) => this.#mail.store.row(id))), createdAt: r.created_at, outdated: r.stamp !== stamp } : null;
  }
  #last(address: string) { return String(this.#mailbox.latest(address, 1)[0]?.id ?? ''); }
  /** Needs no AI. */
  personNote(address: string): AiNote | null { return this.#note(`p${address.toLowerCase()}`, 'person', this.#last(address)); }
  /** Only for the date it was written for; the next one of a series is another meeting. */
  meetingNote(uid: string, start: number): AiNote | null { const n = this.#note(`e${uid}`, 'meeting', String(start)); return n?.outdated ? null : n; }
  #own(address: string) { return this.#mail.accounts().some((a) => this.#mail.isOwn(a.id, address)); }
  #show(rows: Row[], seen: Map<number, MailRef>) { return [...new Map(rows.map((r) => [r.id as number, r])).values()].map((r) => { seen.set(r.id, mailRef(r)); return this.#mailbox.line(r, MAIL_CHARS); }).join('\n\n'); }
  /** Matters that are still open with someone, from messages the AI may see. */
  #open(addresses: string[], seen: Map<number, MailRef>): string {
    return this.#followUps.list().flatMap((f) => {
      const m = f.messageId ? this.#mail.store.row(f.messageId) : undefined;
      if (!m || isHidden(m, this.#excluded) || !addresses.some((a) => String(m.to_json).toLowerCase().includes(`"${a.toLowerCase()}"`))) return [];
      seen.set(m.id, mailRef(m));
      return [`[M${m.id}] ${f.kind === 'waiting' ? 'waiting for a reply from' : 'promised to'} ${f.person}: ${f.text || f.subject}`];
    }).join('\n');
  }

  /** What to know before a meeting: only mail with the people who take part, and the user's own documents. */
  async meeting(e: MeetingInfo): Promise<AiNote> {
    const all = e.people.filter((p) => p.address && !this.#own(p.address)), people = all.filter((p) => !isExcluded(p.address, this.#excluded)).slice(0, PEOPLE);
    // Title, place and text come from the organizer, who may be one of those the AI must not see.
    if (e.organizer && isExcluded(e.organizer.address, this.#excluded)) throw new Error(t('This sender is excluded from the AI in the settings.'));
    if (all.length && !people.length) throw new Error(t('Everyone in this event is excluded from the AI in the settings.'));
    const hidden = all.length > people.length && all.some((p) => isExcluded(p.address, this.#excluded));
    const mark = fence(), seen = new Map<number, MailRef>(), topic = [e.title, hidden ? '' : e.description.slice(0, 300)].filter((x) => x.trim());
    const rows = people.length ? people.flatMap((p) => [...this.#mailbox.find(topic, { person: p.address }, 4), ...this.#mailbox.latest(p.address, 3)]) : this.#mailbox.find(topic, {}, 6);
    const docs = this.#knowledge.search(topic, 3), open = this.#open(people.map((p) => p.address), seen);
    const user = [
      `Now it is ${new Date().toLocaleString('en-GB', { dateStyle: 'full', timeStyle: 'short' })}.`,
      mark('Meeting', [`Title: ${e.title}`, `Start: ${new Date(e.start).toLocaleString('en-GB', { dateStyle: 'full', timeStyle: 'short' })}`, e.location && `Place: ${e.location}`, people.length && `With: ${people.map(who).join('; ')}`, !hidden && e.description && `\n${limit(e.description, 4_000)}`].filter(Boolean).join('\n')),
      rows.length ? `Messages with these people:\n${mark('Messages', this.#show(rows.slice(0, 16), seen))}` : 'There are no messages about this.',
      open ? `Open matters:\n${mark('Open', open)}` : '',
      docs.length ? `Excerpts from the person’s own documents:\n${mark('Documents', docs.map((d) => `[${d.title}]\n${d.text}`).join('\n\n'))}` : '',
    ].filter(Boolean).join('\n\n');
    // 'ask' keeps online sources out.
    const r = await this.#ai.run({ purpose: 'ask', system: meetingSystem(), user, schema: askSchema, validate: askShape });
    return this.#save(e.uid && `e${e.uid}`, 'meeting', String(e.start), cite(r.value.answer, seen));
  }

  /** Where things stand with one person. */
  async person(address: string): Promise<AiNote> {
    if (isExcluded(address, this.#excluded)) throw new Error(t('This sender is excluded from the AI in the settings.'));
    const mark = fence(), seen = new Map<number, MailRef>(), rows = this.#mailbox.latest(address, 12);
    if (!rows.length) throw new Error(t('There are no messages with this person yet.'));
    const open = this.#open([address], seen), now = Date.now(), same = (a: Address | null) => a?.address.toLowerCase() === address.toLowerCase();
    const events = this.#calendar.list(now - 30 * DAY, now + 60 * DAY).filter((e) => (same(e.organizer) || e.attendees.some(same)) && ![e.organizer, ...e.attendees].some((a) => a && isExcluded(a.address, this.#excluded))).slice(0, 10);
    const user = [
      `Now it is ${new Date(now).toLocaleString('en-GB', { dateStyle: 'full', timeStyle: 'short' })}.`, `The person: ${mark('Person', address)}`,
      `Latest messages:\n${mark('Messages', this.#show(rows, seen))}`, open ? `Open matters:\n${mark('Open', open)}` : '',
      events.length ? `Appointments with this person:\n${mark('Calendar', events.map((e) => `${new Date(e.start).toLocaleString('en-GB', { dateStyle: 'medium', timeStyle: 'short' })}: ${e.title}`).join('\n'))}` : '',
    ].filter(Boolean).join('\n\n');
    const r = await this.#ai.run({ purpose: 'ask', system: personSystem(), user, schema: askSchema, validate: askShape });
    return this.#save(`p${address.toLowerCase()}`, 'person', this.#last(address), cite(r.value.answer, seen));
  }

  /** The rest of today, or the next working day once today is over. */
  #span(now: number): { from: number; to: number } {
    const at = (d: Date, h: number) => { const x = new Date(d); x.setHours(h, 0, 0, 0); return x.getTime(); };
    const grid = STEP * MINUTE, d = new Date(now), from = Math.max(Math.ceil((now + 2 * MINUTE) / grid) * grid, at(d, OPENS));
    if (at(d, CLOSES) - from >= 30 * MINUTE) return { from, to: at(d, CLOSES) };
    do d.setDate(d.getDate() + 1); while (d.getDay() === 0 || d.getDay() === 6);
    return { from: at(d, OPENS), to: at(d, CLOSES) };
  }

  /** Proposes times for what is open. The AI only chooses item and time; names come from here, and what does not fit is dropped. */
  async day(now = Date.now()): Promise<DayPlan> {
    const { from, to } = this.#span(now), day = isoDay(new Date(from)), soon = isoDay(new Date(from + 7 * DAY));
    const busy = this.#calendar.list(from - DAY, to + DAY, true).filter((e) => !e.allDay && e.showAs !== 'free' && e.myStatus !== 'declined' && e.start < to && e.end > from).sort((a, b) => a.start - b.start);
    const free: { start: number; end: number }[] = [];
    let at = from;
    for (const b of [...busy, { start: to, end: to }]) { if (b.start - at >= 10 * MINUTE) free.push({ start: at, end: b.start }); at = Math.max(at, b.end); }
    if (!free.length) return { day, blocks: [], note: t('There is no free time left on this day.') };
    const items = new Map<string, { title: string; text: string; taskId: number | null; messageId: number | null }>();
    for (const x of this.#pim.tasks().filter((x) => !x.done && (x.priority === 'high' || (x.due && x.due <= soon))).slice(0, 25)) {
      items.set(`T${x.id}`, { title: x.title, taskId: x.id, messageId: null, text: `task: ${short(x.title)}${x.due ? `, due ${x.due}` : ''}${x.priority === 'high' ? ', important' : ''}${x.notes ? ` (${short(x.notes, 150)})` : ''}` });
    }
    const mails = new Map([...this.#mail.store.list({ view: 'important', limit: 12 }), ...this.#mail.store.list({ view: 'ai', limit: 12 })].map((m) => [m.id, m]));
    for (const m of mails.values()) {
      const row = this.#mail.store.row(m.id);
      if (!row || isHidden(row, this.#excluded) || this.#mail.store.smime(row) === 'sealed') continue;
      const ai = this.#mail.store.ai(m.id);
      items.set(`M${m.id}`, { title: t('Reply: {subject}', { subject: m.subject || m.from.name || m.from.address }), taskId: null, messageId: m.id, text: `message to answer, from ${short(m.from.name || m.from.address, 80)}: ${short(m.subject)}${ai?.summary ? ` (${short(ai.summary)})` : ''}${ai?.status === 'ready' ? ', a draft is ready' : ''}` });
    }
    if (!items.size) return { day, blocks: [], note: t('Nothing is open that needs a time.') };
    const mark = fence();
    const user = [
      `The day to plan is ${new Date(from).toLocaleDateString('en-GB', { dateStyle: 'full' })}.`,
      `Free times:\n${free.map((f) => `${clock(f.start)}–${clock(f.end)}`).join('\n')}`,
      `Appointments:\n${mark('Calendar', busy.map((b) => `${clock(b.start)}–${clock(b.end)}${b.organizer && isExcluded(b.organizer.address, this.#excluded) ? '' : `: ${short(b.title, 100)}`}`).join('\n') || 'none')}`,
      `Open items:\n${mark('Items', [...items].map(([id, i]) => `${id}: ${i.text}`).join('\n'))}`,
    ].join('\n\n');
    const { value } = await this.#ai.run({ purpose: 'ask', system: planSystem(), user, schema: planSchema, validate: planShape });
    const blocks: (PlanBlock & { from: number; to: number })[] = [], used = new Set<string>();
    for (const b of value.blocks.slice(0, 20)) {
      const id = b.item.trim().replace(/^\[|\]$/g, ''), item = items.get(id);
      if (!item || used.has(id) || !/^([01]\d|2[0-3]):[0-5]\d$/.test(b.start)) continue;
      const start = new Date(`${day}T${b.start}`).getTime(), end = start + Math.min(Math.max(Math.round(b.minutes / STEP) * STEP, 10), 240) * MINUTE;
      if (!free.some((f) => start >= f.start && end <= f.end) || blocks.some((x) => x.from < end && x.to > start)) continue;
      used.add(id);
      blocks.push({ title: item.title, start: local(start), end: local(end), why: short(b.why, 160), taskId: item.taskId, messageId: item.messageId, from: start, to: end });
    }
    return { day, blocks: blocks.sort((a, b) => a.from - b.from).map(({ from: _f, to: _t, ...b }) => b), note: blocks.length ? '' : t('The AI found nothing to plan.') };
  }

  async steps(title: string, details: string): Promise<string[]> {
    const mark: Mark = fence();
    const { value } = await this.#ai.run({ purpose: 'triage', system: stepsSystem(), user: mark('Task', `${title}${details.trim() ? `\n\n${limit(details, 6_000)}` : ''}`), schema: stepsSchema, validate: stepsShape });
    return [...new Set(value.steps.map((s) => short(s.replace(/^\s*(?:[-–•*]|\d{1,2}[.)])\s+/, ''), 200)).filter(Boolean))].slice(0, 10);
  }

  /** From a sentence to a filled-in form. */
  async quick(sentence: string): Promise<Understood> {
    const now = new Date();
    const { value: v } = await this.#ai.run({ purpose: 'triage', system: quickSystem(), user: `Now it is ${now.toLocaleString('en-GB', { dateStyle: 'full', timeStyle: 'short' })} (${local(now.getTime())}).\n\nSentence: ${sentence}`, schema: quickSchema, validate: quickShape });
    const title = short(v.title) || short(sentence), task = (): Understood => ({ kind: 'task', title, notes: v.notes.trim().slice(0, 2_000), priority: v.important ? 'high' : 'normal', due: real(v.due) ? v.due.slice(0, 10) : real(v.start) ? v.start.slice(0, 10) : null });
    if (v.kind === 'task' || !real(v.start)) return task();
    // Only people who are known without doubt are filled in; nobody is invited by a guess.
    const attendees = v.people.slice(0, 20).flatMap((p) => {
      const name = p.trim(); if (/^[^\s@]+@[^\s@]+$/.test(name)) return [{ name: '', address: name }];
      const found = name.length > 1 ? this.#pim.contacts().filter((c) => c.email && ` ${c.name.toLowerCase()} `.includes(` ${name.toLowerCase()} `)) : [];
      return found.length === 1 ? [{ name: found[0]!.name, address: found[0]!.email }] : [];
    });
    return { kind: 'event', title, ...period(v.start, v.end), location: short(v.location), rrule: RULES[v.repeat], attendees };
  }
}
