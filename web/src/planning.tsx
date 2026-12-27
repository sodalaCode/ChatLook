import { Sparkles } from 'lucide-react';
import type { ReactNode } from 'react';
import { t } from '../../shared/i18n.ts';
import type { AiNote, Bootstrap, TaskInput, Understood } from '../../shared/types.ts';
import { api, refresh, when } from './api.ts';
import { Answer } from './answer.tsx';
import type { UiState } from './ui.tsx';

/** What the AI has written down about a person or a meeting. */
export function Written({ note, onOpen, actions }: { note: AiNote; onOpen: (id: number) => void; actions?: ReactNode }) {
  return (
    <div className="brief"><Sparkles size={17} /><div><Answer text={note.text} refs={note.refs} onOpen={onOpen} />
      <small className="soft">{t('Written by the AI, {time}', { time: when(note.createdAt) })}{note.outdated && ` · ${t('There is something newer')}`}</small>
      {actions && <div className="actions">{actions}</div>}</div></div>
  );
}

/** Saves what a sentence was understood as. */
export async function asTask(ui: UiState, boot: Bootstrap, u: Extract<Understood, { kind: 'task' }>): Promise<boolean> {
  const task: TaskInput = { accountId: boot.accounts.find((a) => a.capabilities.tasks)?.id ?? null, title: u.title, notes: u.notes, due: u.due, priority: u.priority, done: false, messageId: null };
  const ok = await ui.attempt(api('POST', '/tasks', task), t('Task added'));
  if (ok) refresh('tasks', 'today');
  return !!ok;
}
