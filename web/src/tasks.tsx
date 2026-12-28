import { AlignLeft, Bell, CalendarDays, CheckSquare, Clock, Flag, ListChecks, Plus, Repeat, Sparkles, Trash2, X } from 'lucide-react';
import { lazy, Suspense, useState } from 'react';
import { locale, msg, t } from '../../shared/i18n.ts';
import type { MessageSummary, Task, TaskInput, TaskRepeat, TaskStep, Understood } from '../../shared/types.ts';
import { api, isoDay, isoLocal, nameOf, refresh, useGet, when } from './api.ts';
import { useApp } from './app.tsx';
import { Block } from './overview.tsx';
import { Bones, Button, Dialog, Empty, Failed, Field, IconButton, useUi } from './ui.tsx';

const NewEvent = lazy(() => import('./calendar.tsx').then((m) => ({ default: m.NewEvent })));
export type Edited = TaskInput & { id: number | null };

export default function TasksPage() {
  const { boot, go, want } = useApp();
  const ui = useUi();
  const { data, error, refetch } = useGet<Task[]>('tasks', '/tasks'), all = data ?? [];
  const lists = boot.accounts.filter((a) => a.capabilities.tasks);
  const [title, setTitle] = useState('');
  const [due, setDue] = useState('');
  const [edit, setEdit] = useState<Edited | null>(null);
  const [event, setEvent] = useState<Extract<Understood, { kind: 'event' }> | null>(null), [reading, setReading] = useState(false);
  const flags = useGet<MessageSummary[]>('list', '/due-flags').data ?? [];
  const [showDone, setShowDone] = useState(false);
  const today = isoDay(new Date());
  const put = async (x: Task, patch: Partial<TaskInput>, done?: string) => {
    const { id, createdAt: _at, ...rest } = { ...x, ...patch };
    const ok = await ui.attempt(api('PUT', `/tasks/${id}`, rest), done);
    refresh('tasks', 'today');
    return ok;
  };
  const drop = async (x: Task) => {
    if (await ui.attempt(api('DELETE', `/tasks/${x.id}`)) === undefined) return;
    refresh('tasks', 'today');
    // A reminder that has already come does not come again.
    const { id: _id, createdAt: _at, ...rest } = x, again = { ...rest, remindAt: x.remindAt && x.remindAt > Date.now() ? x.remindAt : null };
    ui.toast(t('Task deleted'), { ms: 8000, action: { label: t('Undo'), run: () => void ui.attempt(api('POST', '/tasks', again)).then(() => refresh('tasks', 'today')) } });
  };
  /** The sentence in the field becomes a filled-in form, which the user saves. */
  const understand = async () => {
    setReading(true);
    const u = await ui.attempt(api<Understood>('POST', '/ai/understand', { text: title.trim() }));
    setReading(false);
    if (u?.kind === 'event') setEvent(u);
    else if (u) setEdit({ id: null, accountId: lists[0]?.id ?? null, title: u.title, notes: u.notes, due: u.due ?? (due || null), priority: u.priority, done: false, messageId: null, steps: [], repeat: null, remindAt: null });
  };
  const open = all.filter((x) => !x.done);
  const groups: [string, Task[]][] = [
    [t('Overdue'), open.filter((x) => x.due && x.due < today)], [t('Today'), open.filter((x) => x.due === today)],
    [t('Later'), open.filter((x) => x.due && x.due > today)], [t('No date'), open.filter((x) => !x.due)], ...(showDone ? [[t('Done'), all.filter((x) => x.done)] as [string, Task[]]] : []),
  ];
  return (
    <main className="page narrow tasks-page">
      <h1>{t('Tasks')}</h1>
      <form className="quick composer" onSubmit={async (e) => {
        e.preventDefault();
        if (title.trim() && await ui.attempt(api('POST', '/tasks', { accountId: lists[0]?.id ?? null, title: title.trim(), notes: '', due: due || null, priority: 'normal', done: false, messageId: null }))) { setTitle(''); setDue(''); refresh('tasks'); }
      }}><Plus size={18} /><input value={title} placeholder={t('New task')} aria-label={t('New task')} onChange={(e) => setTitle(e.target.value)} />{boot.settings.aiEnabled && title.trim().split(/\s+/).length > 2 && <IconButton label={t('Fill in the form from this sentence')} disabled={reading} onClick={() => void understand()}><Sparkles size={16} /></IconButton>}<input type="date" className={due ? '' : 'none'} aria-label={t('Due on')} title={t('Due on')} value={due} onChange={(e) => setDue(e.target.value)} /><Button type="submit" kind="main" disabled={!title.trim()}>{t('Add')}</Button></form>
      {!data ? error ? <Failed error={error} refetch={refetch} /> : <Bones lines={5} /> : !open.length && <Empty icon={<CheckSquare size={28} strokeWidth={1.5} />} title={t('No open tasks')} />}
      {flags.length > 0 && <Block icon={<Flag size={16} />} title={t('Flagged messages with a date')}>{flags.map((m) => <li key={m.id}><button type="button" onClick={() => { want(m.id); go('mail'); }}><span><b dir="auto">{m.subject || t('(No subject)')}</b><small dir="auto">{nameOf(m.from)}</small></span><time>{when(m.date)}</time></button></li>)}</Block>}
      {groups.map(([name, list]) => list.length > 0 && <section key={name}><h2>{name}<small>{list.length}</small></h2><ul className="tasks group">{list.map((x) => (
        <li key={x.id} className={x.done ? 'done' : ''}><input type="checkbox" className="round" checked={x.done} aria-label={t('{title} done', { title: x.title })} onChange={(e) => void put(x, { done: e.target.checked })} />
          <button type="button" onClick={() => setEdit(x)}><span dir="auto">{x.title}{!!x.steps?.length && <em>{x.steps.filter((s) => s.done).length}/{x.steps.length}</em>}{x.notes && <small>{x.notes}</small>}</span>{x.repeat && <Repeat size={14} aria-label={t(REPEAT[x.repeat])} />}{!x.done && !!x.remindAt && x.remindAt > Date.now() && <Bell size={14} aria-label={t('Reminder')} />}{x.priority === 'high' && <i className="high">{t('Important')}</i>}{x.due && <time className={!x.done && x.due < today ? 'late' : ''}><CalendarDays size={13} />{new Date(`${x.due}T00:00:00`).toLocaleDateString(locale(), { weekday: 'short', day: 'numeric', month: 'short' })}</time>}</button>
          <IconButton label={t('Delete')} onClick={() => void drop(x)}><Trash2 size={15} /></IconButton></li>))}</ul></section>)}
      {all.some((x) => x.done) && <Button kind="quiet" onClick={() => setShowDone(!showDone)}>{showDone ? t('Hide completed') : t('Show completed')}</Button>}
      {edit && <TaskDialog key={edit.id ?? 0} value={edit} onClose={() => setEdit(null)} onSaved={() => { if (!edit.id) { setTitle(''); setDue(''); } }} />}
      <Suspense>{event && <NewEvent title={event.title} location={event.location} start={event.start} end={event.end} allDay={event.allDay} more={{ rrule: event.rrule, attendees: event.attendees }} onSaved={() => setTitle('')} onClose={() => setEvent(null)} />}</Suspense>
    </main>
  );
}

const REPEAT: Record<TaskRepeat, string> = { daily: msg('Daily'), weekdays: msg('Every weekday'), weekly: msg('Weekly'), monthly: msg('Monthly'), yearly: msg('Yearly') };

export function TaskDialog({ value, onClose, onSaved }: { value: Edited; onClose: () => void; onSaved: () => void }) {
  const { boot } = useApp();
  const ui = useUi();
  const [edit, setEdit] = useState(value), [step, setStep] = useState(''), [busy, setBusy] = useState(false);
  const set = (p: Partial<TaskInput>) => setEdit((x) => ({ ...x, ...p })), steps = edit.steps ?? [];
  const change = (i: number, p: Partial<TaskStep>) => set({ steps: steps.map((s, n) => (n === i ? { ...s, ...p } : s)) });
  const add = () => { if (step.trim()) { set({ steps: [...steps, { text: step.trim(), done: false }] }); setStep(''); } };
  const save = async () => {
    const { id, createdAt: _at, ...rest } = edit as Edited & { createdAt?: number }, all = step.trim() ? [...steps, { text: step.trim(), done: false }] : steps;
    if (await ui.attempt(api(id ? 'PUT' : 'POST', `/tasks${id ? `/${id}` : ''}`, { ...rest, steps: all.filter((s) => s.text.trim()) }), t('Saved'))) { refresh('tasks', 'today'); onSaved(); onClose(); }
  };
  const split = async () => {
    setBusy(true);
    const r = await ui.attempt(api<{ steps: string[] }>('POST', '/ai/steps', { title: edit.title, notes: edit.notes }));
    setBusy(false);
    if (!r) return;
    if (!r.steps.length) return ui.toast(t('This is a single step already.'));
    // The user may have gone on typing in the meantime.
    setEdit((x) => { const have = x.steps ?? []; return { ...x, steps: [...have, ...r.steps.filter((s) => !have.some((h) => h.text.toLowerCase() === s.toLowerCase())).map((text) => ({ text, done: false }))].slice(0, 100) }; });
  };
  return (
    <Dialog title={value.id ? t('Task') : t('New task')} onClose={onClose} footer={<Button kind="main" disabled={!edit.title.trim()} onClick={() => void save()}>{t('Save')}</Button>}>
      <input className="headline" autoFocus={!value.title} value={edit.title} placeholder={t('Title')} aria-label={t('Title')} dir="auto" onChange={(e) => set({ title: e.target.value })} />
      <div className="with-icon"><Clock size={18} /><div className="two"><Field label={t('Due on')}><input type="date" value={edit.due ?? ''} onChange={(e) => set({ due: e.target.value || null })} /></Field>
        <Field label={t('Priority')}><select value={edit.priority} onChange={(e) => set({ priority: e.target.value as Task['priority'] })}><option value="high">{t('High')}</option><option value="normal">{t('Normal')}</option><option value="low">{t('Low')}</option></select></Field>
        <Field label={t('Repeat')}><select value={edit.repeat ?? ''} onChange={(e) => set({ repeat: (e.target.value || null) as TaskRepeat | null })}><option value="">{t('Never')}</option>{(Object.keys(REPEAT) as TaskRepeat[]).map((r) => <option key={r} value={r}>{t(REPEAT[r])}</option>)}</select></Field>
        <Field label={t('Reminder')}><input type="datetime-local" value={edit.remindAt ? isoLocal(new Date(edit.remindAt)) : ''} onChange={(e) => set({ remindAt: e.target.value ? new Date(e.target.value).getTime() : null })} /></Field></div></div>
      <div className="with-icon"><ListChecks size={18} aria-label={t('Steps')} /><div>
        <ul className="tasks group steps">{steps.map((s, i) => <li key={i} className={s.done ? 'done' : ''}><input type="checkbox" className="round" checked={s.done} aria-label={t('{title} done', { title: s.text })} onChange={(e) => change(i, { done: e.target.checked })} />
          <input value={s.text} dir="auto" aria-label={t('Step {n}', { n: i + 1 })} onChange={(e) => change(i, { text: e.target.value })} /><IconButton label={t('Remove {name}', { name: s.text })} onClick={() => set({ steps: steps.filter((_, n) => n !== i) })}><X size={14} /></IconButton></li>)}
          <li><Plus size={16} /><input value={step} placeholder={t('Add a step')} aria-label={t('Add a step')} onChange={(e) => setStep(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); add(); } }} onBlur={add} /></li></ul>
        {boot.settings.aiEnabled && edit.title.trim() && <button type="button" className="text-btn from-title" disabled={busy} onClick={() => void split()}><Sparkles size={14} />{busy ? t('Writing …') : t('Break down into steps with the AI')}</button>}</div></div>
      <div className="with-icon"><AlignLeft size={18} /><textarea rows={3} value={edit.notes} placeholder={t('Notes')} aria-label={t('Notes')} dir="auto" onChange={(e) => set({ notes: e.target.value })} /></div>
      {!!boot.accounts.find((a) => a.id === edit.accountId) && <p className="soft">{t('Steps, repetition and reminder are only on this computer.')}</p>}
    </Dialog>
  );
}
