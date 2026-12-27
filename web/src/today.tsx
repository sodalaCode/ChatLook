import { CalendarDays, CalendarPlus, Check as Tick, CheckSquare, Clock, Flag, Hourglass, Lightbulb, Mail, MessageCircleQuestion, PenLine, RefreshCw, Sparkles, Sun } from 'lucide-react';
import { useState, type CSSProperties } from 'react';
import { locale, t } from '../../shared/i18n.ts';
import type { Brief, DayPlan, FollowUp, MessageFull, MessageSummary, Task, Today } from '../../shared/types.ts';
import { answer, api, isoDay, nameOf, refresh, time, useGet, when } from './api.ts';
import { useApp } from './app.tsx';
import { Answer } from './answer.tsx';
import { Block } from './overview.tsx';
import { Suggestions } from './suggestions.tsx';
import { Avatar, Bones, Button, Empty, Failed, IconButton, Menu, useUi } from './ui.tsx';

/** The plan stays while the window is open, also when another page is looked at. Nothing of it is saved until the user takes it over. */
let kept: DayPlan | null = null;
const TZ = Intl.DateTimeFormat().resolvedOptions().timeZone;

export default function TodayPage() {
  const { boot, go, want, compose } = useApp();
  const ui = useUi();
  const { data, error, refetch } = useGet<Today>('today', '/today', { refetchInterval: 5 * 60_000 });
  const [busy, setBusy] = useState(0);
  const [writing, setWriting] = useState(false), [taking, setTaking] = useState(false);
  const [plan, setPlan] = useState(() => (kept && kept.day >= isoDay(new Date()) ? kept : null));
  const keep = (p: DayPlan | null) => { kept = p; setPlan(p); };
  if (!data) return <main className="page narrow">{error ? <Failed error={error} refetch={refetch} /> : <Bones lines={5} />}</main>;
  const open = (id: number) => { want(id); go('mail'); };
  const brief = async () => { setWriting(true); const [, p] = await Promise.all([ui.attempt(api<Brief>('POST', '/today/brief')).then(() => refresh('today')), ui.attempt(api<DayPlan>('POST', '/ai/plan'))]); if (p) keep(p); setWriting(false); };
  /** Puts blocks of the plan into the calendar. */
  const take = async (blocks: DayPlan['blocks']) => {
    const own = boot.calendars.find((c) => c.accountId && c.main && c.writable && !boot.accounts.find((a) => a.id === c.accountId)?.shared) ?? boot.calendars[0]!;
    setTaking(true);
    for (const b of blocks) {
      if (!await ui.attempt(api('POST', '/calendar', { sendFrom: null, event: { accountId: own.accountId, calendarId: own.id, title: b.title, location: '', description: b.why, start: b.start, end: b.end, tz: TZ, allDay: false, rrule: null, reminderMinutes: null, showAs: 'busy', attendees: [] } }))) break;
      if (kept) keep({ ...kept, blocks: kept.blocks.filter((x) => x !== b) });
    }
    setTaking(false);
    refresh('calendar', 'today');
  };
  const followUp = async (f: FollowUp, body: object) => { await ui.attempt(api('POST', `/follow-ups/${f.id}`, body)); refresh('today'); };
  /** The reminder is only prepared: it opens in the editor. */
  const remind = async (f: FollowUp) => {
    setBusy(f.id);
    const m = await ui.attempt(api<MessageFull>('GET', `/messages/${f.messageId}`));
    if (m) {
      const p = answer(m, 'reply', boot);
      if (boot.settings.aiEnabled) {
        const prompt = f.kind === 'waiting' ? 'The person has not received an answer to this message of theirs yet. Write a short, friendly reminder to the recipients that names what is still needed. Same language and form of address as the message.'
          : `In this message the person promised something: ${f.text}. Write the short message with which they now deliver it or report on it. Use a placeholder for everything you do not know.`;
        const r = await ui.attempt(api<{ reply: string }>('POST', '/ai/compose', { accountId: m.accountId, prompt, current: '', relatedMessageId: m.id, recipients: p.to.map((a) => a.address) }));
        compose(r ? answer(m, 'reply', boot, r.reply) : p);
      } else compose(p);
    }
    setBusy(0);
  };
  const colorOf = (id: number | null) => boot.calendars.find((c) => c.id === id)?.color || `var(--cal-${(Math.max(0, boot.calendars.findIndex((c) => c.id === id)) % 5) + 1})`;
  const date = (ms: number) => new Date(ms).toLocaleDateString(locale(), { weekday: 'short', day: 'numeric', month: 'short' });
  const mails = (list: MessageSummary[]) => list.map((m) => <li key={m.id}><button type="button" onClick={() => open(m.id)}><Avatar {...m.from} /><span><b dir="auto">{nameOf(m.from)}</b><small dir="auto">{m.ai?.summary || m.subject || t('(No subject)')}</small></span><time>{when(m.date)}</time></button></li>);
  const important = data.important, drafts = data.drafts.filter((d) => !important.some((m) => m.id === d.id));
  const finish = async (x: Task) => { const { id, createdAt: _at, ...rest } = x; await ui.attempt(api('PUT', `/tasks/${id}`, { ...rest, done: true }), t('Done')); refresh('tasks', 'today'); };
  const nothing = !data.events.length && !important.length && !drafts.length && !data.followUps.length && !data.tasks.length && !data.suggestions.length && !data.flagged.length;
  return (
    <main className="page today">
      <header className="today-head"><h1>{new Date().toLocaleDateString(locale(), { weekday: 'long', day: 'numeric', month: 'long' })}</h1>
        {boot.settings.aiEnabled && <span className="only-small"><Button icon={<MessageCircleQuestion size={15} />} onClick={() => go('ask')}>{t('Ask')}</Button></span>}
        {boot.settings.aiEnabled && !nothing && <Button icon={data.brief ? <RefreshCw size={15} /> : <Sparkles size={15} />} disabled={writing} onClick={() => void brief()}>{writing ? t('Writing …') : data.brief ? t('Summarize again') : t('Summarize and plan the day')}</Button>}</header>
      {(data.brief || plan) && <div className="brief"><Sparkles size={17} /><div>{data.brief && <><Answer text={data.brief.text} refs={data.brief.refs} onOpen={open} /><small className="soft">{t('Written by the AI, {time}', { time: time(data.brief.createdAt) })}</small></>}
        {plan && (plan.blocks.length > 0 || plan.note) && <div className="plan"><h2>{plan.day === isoDay(new Date()) ? t('Suggested plan for today') : t('Suggested plan for {day}', { day: new Date(`${plan.day}T12:00:00`).toLocaleDateString(locale(), { weekday: 'long' }) })}</h2>
          {plan.blocks.length ? <><ul>{plan.blocks.map((b) => <li key={b.start}><time>{time(new Date(b.start).getTime())}<small>{time(new Date(b.end).getTime())}</small></time><span><b dir="auto">{b.title}</b>{b.why && <small dir="auto">{b.why}</small>}</span>
            <IconButton label={t('Add {title} to the calendar', { title: b.title })} disabled={taking} onClick={() => void take([b])}><CalendarPlus size={16} /></IconButton></li>)}</ul>
            <div className="actions"><button type="button" className="text-btn" disabled={taking} onClick={() => void take(plan.blocks)}>{t('Add all to the calendar')}</button><button type="button" className="text-btn" onClick={() => keep(null)}>{t('Discard')}</button></div></> : <p className="soft">{plan.note}</p>}</div>}</div></div>}
      {nothing && <Empty icon={<Sun size={30} strokeWidth={1.4} />} title={t('Nothing urgent today')} />}
      <div className="today-grid">
        {data.events.length + data.tasks.length > 0 && <div>
          {data.events.length > 0 && <Block className="agenda" icon={<CalendarDays size={16} />} title={t('Events')} onOpen={() => go('calendar')}>{data.events.map((e) => (
            <li key={e.key} className={e.allDay ? '' : e.end < Date.now() ? 'past' : e.start <= Date.now() ? 'running' : ''}><button type="button" style={{ '--c': colorOf(e.calendarId) } as CSSProperties} onClick={() => go('calendar')}>
              <time>{e.allDay ? t('all day') : <>{time(e.start)}<small>{time(e.end)}</small></>}</time><span><b dir="auto">{e.title || t('(No title)')}</b>{e.location && <small dir="auto">{e.location}</small>}</span></button></li>))}</Block>}
          {data.tasks.length > 0 && <Block icon={<CheckSquare size={16} />} title={t('Tasks due')} onOpen={() => go('tasks')}>{data.tasks.map((x) => (
            <li key={x.id} className="task"><input type="checkbox" className="round" checked={false} aria-label={t('{title} done', { title: x.title })} onChange={() => void finish(x)} /><button type="button" onClick={() => go('tasks')}><span dir="auto">{x.title}</span>{x.due && <time className={x.due < isoDay(new Date()) ? 'late' : ''}>{x.due === isoDay(new Date()) ? t('Today') : date(new Date(`${x.due}T12:00:00`).getTime())}</time>}</button></li>))}</Block>}
        </div>}
        <div>
          {drafts.length > 0 && <Block className="ready" icon={<PenLine size={16} />} title={t('Drafts to check')}>{mails(drafts)}</Block>}
          {important.length > 0 && <Block icon={<Mail size={16} />} title={t('Important and not answered yet')}>{mails(important)}</Block>}
          {data.flagged.length > 0 && <Block icon={<Flag size={16} />} title={t('Flagged and due')}>{data.flagged.map((m) => <li key={m.id}><button type="button" onClick={() => open(m.id)}><Avatar {...m.from} /><span><b dir="auto">{nameOf(m.from)}</b><small dir="auto">{m.subject || t('(No subject)')}</small></span>{m.flagDue && <time className={m.flagDue < isoDay(new Date()) ? 'late' : ''}>{m.flagDue === isoDay(new Date()) ? t('Today') : date(new Date(`${m.flagDue}T12:00:00`).getTime())}</time>}</button></li>)}</Block>}
          {data.followUps.length > 0 && <Block icon={<Hourglass size={16} />} title={t('Waiting and promised')}>{data.followUps.map((f) => (
            <li key={f.id} className="with-steps"><button type="button" disabled={!f.messageId} onClick={() => open(f.messageId!)}><span><b dir="auto">{f.person}</b><small dir="auto">{f.kind === 'waiting' ? t('No reply yet: {what}', { what: f.text || f.subject }) : t('Promised: {what}', { what: f.text || f.subject })}</small></span>{f.due && <time className={f.due < Date.now() ? 'late' : ''}>{date(f.due)}</time>}</button>
              <div>{f.messageId && <Button disabled={busy === f.id} onClick={() => void remind(f)}>{busy === f.id ? t('Writing …') : f.kind === 'waiting' ? t('Remind') : t('Write')}</Button>}
                <Menu label={t('Later')} icon={<Clock size={16} />}>{(done) => ([[1, t('Tomorrow')], [3, t('In 3 days')], [7, t('In a week')]] as const).map(([days, l]) => <button key={days} type="button" onClick={() => { done(); void followUp(f, { days }); }}>{l}</button>)}</Menu>
                <IconButton label={t('Done')} onClick={() => void followUp(f, { state: 'done' })}><Tick size={16} /></IconButton></div></li>))}</Block>}
          {data.suggestions.length > 0 && <Block icon={<Lightbulb size={16} />} title={t('Suggestions from your messages')}><li><Suggestions list={data.suggestions} /></li></Block>}
        </div>
      </div>
    </main>
  );
}
