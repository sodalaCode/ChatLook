import { Plus, Trash2, UserX, Zap } from 'lucide-react';
import { useState } from 'react';
import { msg, t } from '../../shared/i18n.ts';
import type { QuickAction, QuickStep, SenderEntry, SenderList } from '../../shared/types.ts';
import { api, folderTree, refresh, useGet } from './api.ts';
import { useApp } from './app.tsx';
import { Button, Dialog, IconButton, useUi } from './ui.tsx';

const ACTIONS: [QuickAction['type'], string][] = [['read', msg('Mark as read')], ['unread', msg('Mark as unread')], ['flag', msg('Flag')], ['category', msg('Assign category')], ['task', msg('Create task')], ['reply', msg('Reply with a text')], ['replyAll', msg('Reply to all with a text')], ['aiReply', msg('Let the AI write a reply')], ['forward', msg('Forward to')], ['move', msg('Move to folder')], ['archive', msg('Archive')], ['delete', msg('Delete')]];
const HINTS: Partial<Record<QuickAction['type'], string>> = { reply: msg('Text of the reply'), replyAll: msg('Text of the reply'), aiReply: msg('What the reply should say'), forward: msg('Address') };

/** Several actions on one click, chosen by the user. */
export function QuickSteps() {
  const { boot } = useApp();
  const ui = useUi();
  const [edit, setEdit] = useState<Omit<QuickStep, 'id'> & { id: number | null } | null>(null);
  const describe = (s: QuickStep) => s.actions.map((a) => `${t(ACTIONS.find(([k]) => k === a.type)![1])}${a.value ? ` (${a.value})` : ''}`).join(', ');
  const put = (i: number, p: Partial<QuickAction>) => setEdit((e) => e && { ...e, actions: e.actions.map((a, j) => (j === i ? { ...a, ...p } : a)) });
  const ok = !!edit?.name.trim() && edit.actions.length > 0 && edit.actions.every((a) => !['move', 'category'].includes(a.type) || a.value);
  const save = async () => { if (await ui.attempt(api(edit!.id ? 'PUT' : 'POST', `/quick-steps${edit!.id ? `/${edit!.id}` : ''}`, { name: edit!.name.trim(), actions: edit!.actions }), t('Saved'))) { refresh('boot'); setEdit(null); } };
  return (
    <section><h2>{t('Quick steps')}</h2>
      <p className="soft">{t('Several actions on one click, in the menu “More actions” of a message. Replies only open in the editor; nothing is sent without you.')}</p>
      {boot.quickSteps.length > 0 && <ul className="items group">{boot.quickSteps.map((s) => <li key={s.id}><Zap size={16} aria-hidden /><div><b dir="auto">{s.name}</b><small>{describe(s)}</small></div><Button onClick={() => setEdit(s)}>{t('Edit')}</Button><IconButton label={t('Delete {name}', { name: s.name })} onClick={() => void ui.attempt(api('DELETE', `/quick-steps/${s.id}`)).then(() => refresh('boot'))}><Trash2 size={16} /></IconButton></li>)}</ul>}
      <Button icon={<Plus size={16} />} onClick={() => setEdit({ id: null, name: '', actions: [{ type: 'read', value: '' }, { type: 'archive', value: '' }] })}>{t('New quick step')}</Button>
      {edit && <Dialog title={t('Quick step')} wide onClose={() => setEdit(null)} footer={<Button kind="main" disabled={!ok} onClick={() => void save()}>{t('Save')}</Button>}>
        <input className="headline" autoFocus={!edit.name} value={edit.name} placeholder={t('e.g. Done')} aria-label={t('Name')} dir="auto" onChange={(e) => setEdit({ ...edit, name: e.target.value })} />
        {edit.actions.map((a, i) => <div key={i} className="rule-line"><select aria-label={t('Action')} value={a.type} onChange={(e) => put(i, { type: e.target.value as QuickAction['type'], value: '' })}>{ACTIONS.filter(([k]) => k !== 'aiReply' || boot.settings.aiEnabled || a.type === k).map(([k, l]) => <option key={k} value={k}>{t(l)}</option>)}</select>
          {a.type === 'move' && <select aria-label={t('Choose folder')} value={a.value} onChange={(e) => put(i, { value: e.target.value })}><option value="">{t('Choose folder')}</option>{[...new Set(boot.accounts.flatMap((acc) => folderTree(boot.folders, acc.id).map(({ folder }) => folder.path)))].map((p) => <option key={p}>{p}</option>)}</select>}
          {a.type === 'category' && <select aria-label={t('Category')} value={a.value} onChange={(e) => put(i, { value: e.target.value })}><option value="">{t('Choose category')}</option>{boot.categories.map((c) => <option key={c.id}>{c.name}</option>)}</select>}
          {HINTS[a.type] && <input dir="auto" aria-label={t(HINTS[a.type]!)} placeholder={t(HINTS[a.type]!)} value={a.value} onChange={(e) => put(i, { value: e.target.value })} />}
          <IconButton label={t('Remove action')} onClick={() => setEdit({ ...edit, actions: edit.actions.filter((_, j) => j !== i) })}><Trash2 size={15} /></IconButton></div>)}
        {edit.actions.length < 12 && <Button onClick={() => setEdit({ ...edit, actions: [...edit.actions, { type: 'flag', value: '' }] })}>{t('Add action')}</Button>}
      </Dialog>}
    </section>
  );
}

const LISTS: [SenderList, string][] = [['blocked', msg('Blocked')], ['focused', msg('Always under “Focused”')], ['other', msg('Always under “Other”')], ['images', msg('External images are loaded')]];
/** Senders for whom something special applies. */
export function Senders() {
  const ui = useUi();
  const list = useGet<SenderEntry[]>('senders', '/senders').data ?? [];
  const [address, setAddress] = useState('');
  const [kind, setKind] = useState<SenderList>('blocked');
  const set = async (a: string, l: SenderList, on: boolean) => { const ok = await ui.attempt(api('PUT', '/senders', { address: a, list: l, on })); refresh('senders', 'list', 'boot', 'thread'); return !!ok; };
  return (
    <section><h2>{t('Senders')}</h2>
      <p className="soft">{t('Messages from blocked senders go straight to junk.')}</p>
      {list.length > 0 && <ul className="items group">{list.map((s) => <li key={`${s.list}${s.address}`}><UserX size={16} aria-hidden /><div><b dir="ltr">{s.address}</b><small>{t(LISTS.find(([k]) => k === s.list)![1])}</small></div><IconButton label={t('Remove {name}', { name: s.address })} onClick={() => void set(s.address, s.list, false)}><Trash2 size={16} /></IconButton></li>)}</ul>}
      <form className="quick" onSubmit={async (e) => { e.preventDefault(); if (await set(address, kind, true)) setAddress(''); }}><input dir="ltr" value={address} placeholder={t('Address or @domain')} aria-label={t('Address or @domain')} onChange={(e) => setAddress(e.target.value)} /><select aria-label={t('What applies')} value={kind} onChange={(e) => setKind(e.target.value as SenderList)}>{LISTS.map(([k, l]) => <option key={k} value={k}>{t(l)}</option>)}</select><Button type="submit" disabled={!address.includes('@')}>{t('Add')}</Button></form>
    </section>
  );
}
