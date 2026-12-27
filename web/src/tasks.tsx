import { CalendarDays, CheckSquare, Plus, Trash2 } from 'lucide-react';
import { useState } from 'react';
import { locale, t } from '../../shared/i18n.ts';
import type { Task, TaskInput } from '../../shared/types.ts';
import { api, isoDay, refresh, useGet } from './api.ts';
import { useApp } from './app.tsx';
import { Bones, Button, Dialog, Empty, Failed, Field, IconButton, useUi } from './ui.tsx';

export default function TasksPage() {
  const { boot } = useApp();
  const ui = useUi();
  const { data, error, refetch } = useGet<Task[]>('tasks', '/tasks'), all = data ?? [];
  const lists = boot.accounts.filter((a) => a.capabilities.tasks);
  const [title, setTitle] = useState('');
  const [due, setDue] = useState('');
  const [edit, setEdit] = useState<Task | null>(null);
  const [showDone, setShowDone] = useState(false);
  const today = isoDay(new Date());
  const put = async (x: Task, patch: Partial<TaskInput>, done?: string) => {
    const { id, createdAt: _at, ...rest } = { ...x, ...patch };
    const ok = await ui.attempt(api('PUT', `/tasks/${id}`, rest), done);
    refresh('tasks');
    return ok;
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
      }}><Plus size={18} /><input value={title} placeholder={t('New task')} aria-label={t('New task')} onChange={(e) => setTitle(e.target.value)} /><input type="date" className={due ? '' : 'none'} aria-label={t('Due on')} title={t('Due on')} value={due} onChange={(e) => setDue(e.target.value)} /><Button type="submit" kind="main" disabled={!title.trim()}>{t('Add')}</Button></form>
      {!data ? error ? <Failed error={error} refetch={refetch} /> : <Bones lines={5} /> : !open.length && <Empty icon={<CheckSquare size={28} strokeWidth={1.5} />} title={t('No open tasks')} />}
      {groups.map(([name, list]) => list.length > 0 && <section key={name}><h2>{name}<small>{list.length}</small></h2><ul className="tasks group">{list.map((x) => (
        <li key={x.id} className={x.done ? 'done' : ''}><input type="checkbox" className="round" checked={x.done} aria-label={t('{title} done', { title: x.title })} onChange={(e) => void put(x, { done: e.target.checked })} />
          <button type="button" onClick={() => setEdit(x)}><span dir="auto">{x.title}{x.notes && <small>{x.notes}</small>}</span>{x.priority === 'high' && <i className="high">{t('Important')}</i>}{x.due && <time className={!x.done && x.due < today ? 'late' : ''}><CalendarDays size={13} />{new Date(`${x.due}T00:00:00`).toLocaleDateString(locale(), { weekday: 'short', day: 'numeric', month: 'short' })}</time>}</button>
          <IconButton label={t('Delete')} onClick={() => void ui.attempt(api('DELETE', `/tasks/${x.id}`), t('Task deleted')).then(() => refresh('tasks'))}><Trash2 size={15} /></IconButton></li>))}</ul></section>)}
      {all.some((x) => x.done) && <Button kind="quiet" onClick={() => setShowDone(!showDone)}>{showDone ? t('Hide completed') : t('Show completed')}</Button>}
      {edit && <Dialog title={t('Task')} onClose={() => setEdit(null)} footer={<Button kind="main" onClick={async () => { if (await put(edit, {}, t('Saved'))) setEdit(null); }}>{t('Save')}</Button>}>
        <Field label={t('Title')}><input autoFocus value={edit.title} onChange={(e) => setEdit({ ...edit, title: e.target.value })} /></Field>
        <div className="two"><Field label={t('Due on')}><input type="date" value={edit.due ?? ''} onChange={(e) => setEdit({ ...edit, due: e.target.value || null })} /></Field>
          <Field label={t('Priority')}><select value={edit.priority} onChange={(e) => setEdit({ ...edit, priority: e.target.value as Task['priority'] })}><option value="high">{t('High')}</option><option value="normal">{t('Normal')}</option><option value="low">{t('Low')}</option></select></Field></div>
        <Field label={t('Notes')}><textarea rows={5} value={edit.notes} onChange={(e) => setEdit({ ...edit, notes: e.target.value })} /></Field></Dialog>}
    </main>
  );
}
