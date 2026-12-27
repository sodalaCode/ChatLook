import { EditorContent, useEditor } from '@tiptap/react';
import StarterKit from '@tiptap/starter-kit';
import { Plus, NotepadText, Trash2 } from 'lucide-react';
import { useState } from 'react';
import { t } from '../../shared/i18n.ts';
import type { Address, Template } from '../../shared/types.ts';
import { api, escapeHtml, refresh, useGet } from './api.ts';
import { Button, Dialog, Field, IconButton, useUi } from './ui.tsx';

export const useTemplates = () => useGet<Template[]>('templates', '/templates').data ?? [];
/** “{name}” stands for the recipient; without one it becomes a gap that has to be filled in. */
export const fillIn = (html: string, to: Address[]) => html.replaceAll('{name}', escapeHtml(to[0]?.name || `[${t('Name')}]`));

export function TemplateDialog({ value, onClose }: { value: Omit<Template, 'id'> & { id: number | null }; onClose: () => void }) {
  const ui = useUi();
  const [name, setName] = useState(value.name);
  const [empty, setEmpty] = useState(!value.html);
  const editor = useEditor({ extensions: [StarterKit.configure({ link: { openOnClick: false, defaultProtocol: 'https' } })], content: value.html, textDirection: 'auto', editorProps: { attributes: { class: 'prose boxed', 'aria-label': t('Text') } }, onUpdate: ({ editor: e }) => setEmpty(e.isEmpty) });
  const save = async () => { if (await ui.attempt(api(value.id ? 'PUT' : 'POST', `/templates${value.id ? `/${value.id}` : ''}`, { name: name.trim(), html: editor!.getHTML() }), t('Saved'))) { refresh('templates'); onClose(); } };
  return (
    <Dialog title={value.id ? t('Edit template') : t('New template')} wide onClose={onClose} footer={<Button kind="main" disabled={!name.trim() || empty} onClick={() => void save()}>{t('Save')}</Button>}>
      <Field label={t('Name')}><input autoFocus value={name} onChange={(e) => setName(e.target.value)} placeholder={t('e.g. directions')} /></Field>
      <div className="field"><span>{t('Text')}</span><EditorContent editor={editor} /><small>{t('{name} is replaced by the name of the recipient. A gap in square brackets, for example [date], reminds you before sending.', { name: '{name}' })}</small></div>
    </Dialog>
  );
}

export function Templates() {
  const ui = useUi();
  const list = useTemplates();
  const [edit, setEdit] = useState<(Omit<Template, 'id'> & { id: number | null }) | null>(null);
  return (
    <>
      {list.length ? <p className="lead soft">{t('Texts you need again and again. You insert them while writing.')}</p> : <div className="empty-card"><NotepadText size={30} strokeWidth={1.5} /><p>{t('Texts you need again and again. You insert them while writing.')}</p></div>}
      <ul className="items group">{list.map((x) => <li key={x.id}><div><b dir="auto">{x.name}</b><small dir="auto">{x.html.replace(/<[^>]*>/g, ' ').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/\s+/g, ' ').trim().slice(0, 120)}</small></div><Button onClick={() => setEdit(x)}>{t('Edit')}</Button>
        <IconButton label={t('Delete {name}', { name: x.name })} onClick={() => { if (confirm(t('Delete the template “{name}”?', { name: x.name }))) void ui.attempt(api('DELETE', `/templates/${x.id}`)).then(() => refresh('templates')); }}><Trash2 size={16} /></IconButton></li>)}</ul>
      <Button kind="main" icon={<Plus size={16} />} onClick={() => setEdit({ id: null, name: '', html: '' })}>{t('New template')}</Button>
      {edit && <TemplateDialog key={edit.id ?? 0} value={edit} onClose={() => setEdit(null)} />}
    </>
  );
}
