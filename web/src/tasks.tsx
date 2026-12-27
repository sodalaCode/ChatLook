import { CheckSquare, Trash2 } from 'lucide-react';
import { useState } from 'react';
import type { Task, TaskInput } from '../../shared/types.ts';
import { api, isoDay, refresh, useGet } from './api.ts';
import { useApp } from './app.tsx';
import { Button, Dialog, Empty, Field, IconButton, useUi } from './ui.tsx';

export default function TasksPage() {
  const { boot } = useApp();
  const ui = useUi();
  const all = useGet<Task[]>('tasks', '/tasks').data ?? [];
  const lists = boot.accounts.filter((a) => a.capabilities.tasks);
  const [title, setTitle] = useState('');
  const [due, setDue] = useState('');
  const [edit, setEdit] = useState<Task | null>(null);
  const [showDone, setShowDone] = useState(false);
  const today = isoDay(new Date());
  const put = async (t: Task, patch: Partial<TaskInput>, done?: string) => {
    const { id, createdAt: _at, ...rest } = { ...t, ...patch };
    const ok = await ui.attempt(api('PUT', `/tasks/${id}`, rest), done);
    refresh('tasks');
    return ok;
  };
  const open = all.filter((t) => !t.done);
  const groups: [string, Task[]][] = [
    ['Überfällig', open.filter((t) => t.due && t.due < today)], ['Heute', open.filter((t) => t.due === today)],
    ['Später', open.filter((t) => t.due && t.due > today)], ['Ohne Datum', open.filter((t) => !t.due)], ...(showDone ? [['Erledigt', all.filter((t) => t.done)] as [string, Task[]]] : []),
  ];
  return (
    <main className="page narrow">
      <h1>Aufgaben</h1>
      <form className="quick" onSubmit={async (e) => {
        e.preventDefault();
        if (title.trim() && await ui.attempt(api('POST', '/tasks', { accountId: lists[0]?.id ?? null, title: title.trim(), notes: '', due: due || null, priority: 'normal', done: false, messageId: null }))) { setTitle(''); setDue(''); refresh('tasks'); }
      }}><input value={title} placeholder="Neue Aufgabe" aria-label="Neue Aufgabe" onChange={(e) => setTitle(e.target.value)} /><input type="date" aria-label="Fällig am" value={due} onChange={(e) => setDue(e.target.value)} /><Button type="submit" kind="main" disabled={!title.trim()}>Hinzufügen</Button></form>
      {!open.length && <Empty icon={<CheckSquare size={28} strokeWidth={1.5} />} title="Keine offenen Aufgaben" />}
      {groups.map(([name, list]) => list.length > 0 && <section key={name}><h2>{name}</h2><ul className="tasks">{list.map((t) => (
        <li key={t.id} className={t.done ? 'done' : ''}><input type="checkbox" checked={t.done} aria-label={`${t.title} erledigt`} onChange={(e) => void put(t, { done: e.target.checked })} />
          <button type="button" onClick={() => setEdit(t)}><span>{t.title}</span>{t.priority === 'high' && <i className="high">Wichtig</i>}{t.due && <time className={!t.done && t.due < today ? 'late' : ''}>{new Date(`${t.due}T00:00:00`).toLocaleDateString('de-DE', { weekday: 'short', day: 'numeric', month: 'short' })}</time>}</button>
          <IconButton label="Löschen" onClick={() => void ui.attempt(api('DELETE', `/tasks/${t.id}`), 'Aufgabe gelöscht').then(() => refresh('tasks'))}><Trash2 size={15} /></IconButton></li>))}</ul></section>)}
      {all.some((t) => t.done) && <Button kind="quiet" onClick={() => setShowDone(!showDone)}>{showDone ? 'Erledigte ausblenden' : 'Erledigte anzeigen'}</Button>}
      {edit && <Dialog title="Aufgabe" onClose={() => setEdit(null)} footer={<Button kind="main" onClick={async () => { if (await put(edit, {}, 'Gespeichert')) setEdit(null); }}>Speichern</Button>}>
        <Field label="Titel"><input autoFocus value={edit.title} onChange={(e) => setEdit({ ...edit, title: e.target.value })} /></Field>
        <div className="two"><Field label="Fällig am"><input type="date" value={edit.due ?? ''} onChange={(e) => setEdit({ ...edit, due: e.target.value || null })} /></Field>
          <Field label="Priorität"><select value={edit.priority} onChange={(e) => setEdit({ ...edit, priority: e.target.value as Task['priority'] })}><option value="high">Hoch</option><option value="normal">Normal</option><option value="low">Niedrig</option></select></Field></div>
        <Field label="Notizen"><textarea rows={5} value={edit.notes} onChange={(e) => setEdit({ ...edit, notes: e.target.value })} /></Field></Dialog>}
    </main>
  );
}
