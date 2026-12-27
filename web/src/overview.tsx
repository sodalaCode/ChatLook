import { CalendarDays, CheckSquare, ChevronRight, MailOpen, PenLine } from 'lucide-react';
import { useEffect, useState, type ReactNode } from 'react';
import { locale, t } from '../../shared/i18n.ts';
import type { CalendarOccurrence, MessageSummary, Task } from '../../shared/types.ts';
import { api, endOf, isoDay, nameOf, refresh, startOf, useGet, when } from './api.ts';
import { useApp } from './app.tsx';
import { Avatar, Empty, useUi } from './ui.tsx';

const DAY = 86_400_000;
const midnight = () => { const d = new Date(); d.setHours(0, 0, 0, 0); return d.getTime(); };
const weekday = (ms: number) => new Date(ms).toLocaleDateString(locale(), { weekday: 'short' });

/** What lies ahead, shown in place of a message as long as none is open. */
export function Overview({ onOpen, onDrafts }: { onOpen: (id: number) => void; onDrafts: () => void }) {
  const { boot, go } = useApp();
  const ui = useUi();
  const [, tick] = useState(0);
  // ChatLook often stays open for days: events pass and a new day begins.
  useEffect(() => { const timer = setInterval(() => tick((n) => n + 1), 60_000); return () => clearInterval(timer); }, []);
  const today = midnight();
  const drafts = useGet<MessageSummary[]>('list', '/messages?view=ai&limit=4');
  const events = useGet<CalendarOccurrence[]>('calendar', `/calendar?from=${today - DAY}&to=${today + 7 * DAY}`);
  const all = useGet<Task[]>('tasks', '/tasks');
  if (drafts.isPending || events.isPending || all.isPending) return null;

  const ready = (drafts.data ?? []).slice(0, 4);
  const next = (events.data ?? []).filter((e) => endOf(e).getTime() > Date.now() && e.myStatus !== 'declined').sort((a, b) => startOf(a).getTime() - startOf(b).getTime()).slice(0, 5);
  const day = isoDay(new Date());
  // Without a date last, otherwise by date; what is late therefore comes first.
  const tasks = (all.data ?? []).filter((x) => !x.done).sort((a, b) => (a.due ?? '9').localeCompare(b.due ?? '9')).slice(0, 5);
  if (!ready.length && !next.length && !tasks.length) return <Empty icon={<MailOpen size={34} strokeWidth={1.3} />} title={t('No message selected')} />;

  const finish = async ({ id, createdAt: _at, ...task }: Task) => {
    await ui.attempt(api('PUT', `/tasks/${id}`, { ...task, done: true }));
    refresh('tasks');
  };
  return (
    <div className="overview">
      <h1><button type="button" title={t('Today')} onClick={() => go('today')}>{new Date().toLocaleDateString(locale(), { weekday: 'long', day: 'numeric', month: 'long' })}<ChevronRight size={22} /></button></h1>
      {ready.length > 0 && (
        <Block className="ready" icon={<PenLine size={16} />} title={boot.counts.aiReady === 1 ? t('One reply draft is ready') : t('{n} reply drafts are ready', { n: boot.counts.aiReady })} onOpen={onDrafts}>
          {ready.map((m) => (
            <li key={m.id}><button type="button" onClick={() => onOpen(m.id)}><Avatar {...m.from} />
              <span><b>{nameOf(m.from)}</b><small dir="auto">{m.ai?.summary || m.subject || t('(No subject)')}</small></span><time>{when(m.date)}</time></button></li>
          ))}
        </Block>
      )}
      <div className="overview-pair">
        <Block icon={<CalendarDays size={16} />} title={t('Calendar')} onOpen={() => go('calendar')}>
          {next.map((e) => (
            <li key={e.key}><button type="button" onClick={() => go('calendar')}><time>{e.allDay ? weekday(Math.max(startOf(e).getTime(), today)) : when(e.start)}</time>
              <span><b dir="auto">{e.title || t('(No title)')}</b>{(e.allDay || e.location) && <small dir="auto">{e.allDay ? t('all day') : e.location}</small>}</span></button></li>
          ))}
          {!next.length && <li className="soft">{t('Nothing to do here')}</li>}
        </Block>
        <Block icon={<CheckSquare size={16} />} title={t('Tasks')} onOpen={() => go('tasks')}>
          {tasks.map((x) => (
            <li key={x.id} className="task"><input type="checkbox" className="round" checked={false} aria-label={t('{title} done', { title: x.title })} onChange={() => void finish(x)} />
              <button type="button" onClick={() => go('tasks')}><span dir="auto">{x.title}</span>{x.due && <time className={x.due < day ? 'late' : ''}>{x.due === day ? t('Today') : new Date(`${x.due}T00:00:00`).toLocaleDateString(locale(), { day: 'numeric', month: 'short' })}</time>}</button></li>
          ))}
          {!tasks.length && <li className="soft">{t('No open tasks')}</li>}
        </Block>
      </div>
    </div>
  );
}

/** Short list under a heading that leads to the full one, if there is one. */
export function Block({ icon, title, onOpen, className = '', children }: { icon: ReactNode; title: string; onOpen?: () => void; className?: string; children: ReactNode }) {
  return <section className={`block ${className}`}><h2>{onOpen ? <button type="button" onClick={onOpen}>{icon}{title}<ChevronRight size={15} /></button> : <span>{icon}{title}</span>}</h2><ul>{children}</ul></section>;
}
