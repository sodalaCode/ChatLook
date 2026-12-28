import { AlarmClock, AppWindow, TextSearch, Archive, BellOff, Brush, CalendarPlus, Download, FileCode, Forward, Languages, MessageCircleQuestion, Send, ShieldQuestion, Sparkles, UserCog, Volume2, VolumeX, Zap } from 'lucide-react';
import { lazy, Suspense, useState, type ReactNode } from 'react';
import { language, t } from '../../shared/i18n.ts';
import { splitMbox } from '../../shared/mbox.ts';
import type { ComposePayload, Folder, MessageFull, MessageSummary, QuickStep, SenderCount, SenderList } from '../../shared/types.ts';
import { answer, api, emptyMail, folderTree, isoDay, isoLocal, nameOf, readBase64, refresh, tell, textToHtml, useGet, when, openWindow } from './api.ts';
import { alone, useApp } from './app.tsx';
import { languageOf } from './lang.ts';
import type { Action } from './mail.tsx';
import { askAbout, note } from './notes.tsx';
import { Avatar, Button, Check, Dialog, Field, MenuRest, useUi, type UiState, keyText } from './ui.tsx';

const Unsubscribe = lazy(() => import('./reader.tsx').then((x) => ({ default: x.Unsubscribe })));
type Act = (rows: MessageSummary[], a: Action, done?: string) => Promise<void>;
export type Asked = 'meeting' | 'due' | 'snooze' | 'sender' | 'headers' | null;
const seen = () => refresh('list', 'boot', 'thread', 'today');
/** Says what happened and offers to take it back. */
export function undoable(ui: UiState, text: string, undo: number | null, error?: string) {
  ui.toast(error ?? text, undo ? { error: !!error, ms: 8000, action: { label: t('Undo'), run: () => void ui.attempt(api('POST', '/messages/undo', { undo })).then(() => { seen(); refresh('rules', 'sweep'); }) } } : { error: !!error });
}
/** Like undoable, for what takes the open message away. Its own window closes, so the main window says it. */
function taken(ui: UiState, m: MessageFull, onGone: () => void, text: string, r: { undo: number | null; error?: string }) {
  if (alone()) tell({ ids: [m.id], done: text, undo: r.undo, error: r.error }); else undoable(ui, text, r.undo, r.error);
  onGone();
}

/** Runs the steps in a sensible order: what opens an editor needs the message before it moves away. */
export function useSteps(act: Act) {
  const { boot, compose } = useApp();
  const ui = useUi();
  return async (step: QuickStep, rows: MessageSummary[]) => {
    const first = rows[0], has = (type: string) => step.actions.find((a) => a.type === type);
    if (!first) return;
    const write = has('reply') ?? has('replyAll') ?? has('forward') ?? has('aiReply');
    // Doing only the rest would delete or file messages that nobody has answered.
    if (write && rows.length > 1) return ui.toast(t('This quick step writes a message, so it works with one message at a time.'), { error: true });
    if (write) {
      const m = await ui.attempt(api<MessageFull>('GET', `/messages/${first.id}`));
      if (!m) return;
      if (write.type === 'aiReply') {
        ui.toast(t('The AI is writing the reply …'));
        const p = answer(m, 'reply', boot), r = await ui.attempt(api<{ reply: string }>('POST', '/ai/compose', { accountId: m.accountId, prompt: write.value || 'Write a suitable reply.', current: '', relatedMessageId: m.id, recipients: p.to.map((a) => a.address) }));
        if (!r) return;
        compose(answer(m, 'reply', boot, r.reply));
      } else {
        const p = answer(m, write.type as 'reply' | 'replyAll' | 'forward', boot, write.type === 'forward' ? '' : write.value);
        compose(write.type === 'forward' && write.value ? { ...p, to: [{ name: '', address: write.value }] } : p);
      }
    }
    for (const a of step.actions) {
      if (a.type === 'read' || a.type === 'unread' || a.type === 'flag') await act(rows, { type: a.type });
      const category = a.type === 'category' && boot.categories.find((c) => c.name === a.value);
      if (category) await act(rows, { type: 'category', categoryId: category.id });
      if (a.type === 'task') { for (const r of rows.slice(0, 20)) await ui.attempt(api('POST', '/tasks', { accountId: null, title: r.subject || t('(No subject)'), notes: '', due: null, priority: 'normal', done: false, messageId: r.id }), t('Task created')); refresh('tasks', 'today'); }
    }
    const move = has('move') ?? has('archive') ?? has('delete');
    if (!move) return;
    if (move.type !== 'move') return act(rows, { type: move.type as 'archive' | 'delete' }, step.name);
    // The same folder name can exist in several accounts.
    for (const accountId of new Set(rows.map((r) => r.accountId))) {
      const folder = boot.folders.find((f) => f.accountId === accountId && f.path === move.value);
      if (folder) await act(rows.filter((r) => r.accountId === accountId), { type: 'move', folderId: folder.id }, t('Moved to “{folder}”', { folder: folder.name }));
      else ui.toast(t('This mailbox has no folder “{folder}”.', { folder: move.value }), { error: true });
    }
  };
}

export function StepItems({ rows, act, close }: { rows: MessageSummary[]; act: Act; close: () => void }) {
  const { boot } = useApp();
  const run = useSteps(act);
  if (!boot.quickSteps.length) return null;
  return <>{boot.quickSteps.map((s, i) => <button key={s.id} type="button" title={i < 9 ? keyText(t('Ctrl+Shift+{n}', { n: i + 1 })) : undefined} onClick={() => { close(); void run(s, rows); }}><Zap size={15} /><bdi>{s.name}</bdi></button>)}<hr /></>;
}

/** Everything about a single message that is needed now and then. */
export function MoreItems({ m, many, close, ask, onGone }: { m: MessageFull; many: boolean; close: () => void; ask: (what: Asked) => void; onGone: () => void }) {
  const { boot, compose } = useApp();
  const ui = useUi();
  const item = (icon: ReactNode, label: string, run: () => unknown) => <button type="button" onClick={() => { close(); void run(); }}>{icon}{label}</button>;
  const ai = boot.settings.aiEnabled && m.smime !== 'sealed', account = boot.accounts.find((a) => a.id === m.accountId)!, incoming = m.folderRole !== 'sent' && m.folderRole !== 'drafts';
  const ignore = async () => {
    const r = await ui.attempt(api<{ undo: number | null; error?: string }>('POST', `/messages/${m.id}/ignore`, { on: !m.ignored }));
    if (!r) return;
    if (m.ignored) ui.toast(t('New replies arrive in the inbox again')); else taken(ui, m, onGone, t('Conversation ignored. New replies go to the trash.'), r);
    seen();
  };
  const clean = async () => {
    const r = await ui.attempt(api<{ moved: number; undo: number | null; error?: string }>('POST', `/messages/${m.id}/cleanup`));
    if (r) undoable(ui, r.moved ? t('{n} messages removed that are quoted in later ones', { n: r.moved }) : t('Nothing to clean up here'), r.undo, r.error);
    seen();
  };
  const attached = async () => {
    const file = await ui.attempt(fetch(`/api/messages/${m.id}/source`).then(async (r) => { if (!r.ok) throw new Error(((await r.json()) as { error: string }).error); return readBase64(await r.blob()); }));
    if (file) compose({ ...emptyMail(account.id, account.signature), subject: `${t('FW')}: ${m.subject}`, attachments: [{ filename: `${m.subject.replace(/[\\/:*?"<>|]+/g, ' ').trim().slice(0, 80) || t('Message')}.eml`, contentType: 'message/rfc822', contentBase64: file }] });
  };
  /** The same message once more, as if it had just been written. */
  const again = async () => {
    const files = await ui.attempt(Promise.all(m.attachments.filter((a) => !a.inline).map(async (a) => { const r = await fetch(`/api/attachments/${a.id}`); if (!r.ok) throw new Error(t('The file could not be read.')); return { filename: a.filename, contentType: a.contentType, contentBase64: await readBase64(await r.blob()) }; })));
    if (files) compose({ ...emptyMail(account.id), from: account.aliases.find((a) => a.address.toLowerCase() === m.from.address.toLowerCase())?.address ?? null, to: m.to, cc: m.cc, bcc: m.bcc, subject: m.subject, html: textToHtml(m.text), attachments: files } satisfies ComposePayload);
  };
  const reading = window.speechSynthesis?.speaking;
  return <>
    <hr />
    {item(<AlarmClock size={15} />, t('Flag with a date …'), () => ask('due'))}
    {incoming && item(<UserCog size={15} />, t('Sender and clean up …'), () => ask('sender'))}
    {incoming && item(<BellOff size={15} />, m.ignored ? t('Stop ignoring conversation') : t('Ignore conversation'), ignore)}
    {incoming && item(<CalendarPlus size={15} />, t('Reply with a meeting'), () => ask('meeting'))}
    {many && item(<Brush size={15} />, t('Clean up conversation'), clean)}
    <hr />
    {ai && item(<Sparkles size={15} />, t('Summarize'), () => note(ui, `/messages/${m.id}/summary`))}
    {ai && item(<Languages size={15} />, t('Translate'), () => note(ui, `/messages/${m.id}/translate`))}
    {ai && item(<MessageCircleQuestion size={15} />, t('Ask about this conversation'), () => askAbout(m.id))}
    <MenuRest>
    {!alone() && item(<AppWindow size={15} />, t('Open in a new window'), () => openWindow(m.id))}
    {item(<TextSearch size={15} />, t('Find in this message'), () => dispatchEvent(new Event('find')))}
    {ai && incoming && item(<ShieldQuestion size={15} />, t('Check for fraud'), () => askAbout(m.id, true))}
    {'speechSynthesis' in window && item(reading ? <VolumeX size={15} /> : <Volume2 size={15} />, reading ? t('Stop reading aloud') : t('Read aloud'), () => (reading ? speechSynthesis.cancel() : speak(m)))}
    {item(<Forward size={15} />, t('Forward as attachment'), attached)}
    {m.folderRole === 'sent' && item(<Send size={15} />, t('Send again …'), again)}
    <a href={`/api/messages/${m.id}/source`} download onClick={close}><Download size={15} />{t('Save as file')}</a>
    {item(<FileCode size={15} />, t('Show headers'), () => ask('headers'))}
    </MenuRest>
  </>;
}

function speak(m: MessageFull) {
  const lang = languageOf(m.text) ?? language();
  speechSynthesis.cancel();
  // Long texts stop halfway in some browsers, so they are read paragraph by paragraph.
  for (const part of [`${nameOf(m.from)}. ${m.subject}`, ...m.text.slice(0, 20_000).split(/\n\s*\n/)]) {
    const text = part.replace(/https?:\/\/\S+/g, ' ').replace(/\s+/g, ' ').trim();
    if (text) speechSynthesis.speak(Object.assign(new SpeechSynthesisUtterance(text), { lang }));
  }
}

/** The dialogs behind the menu; they stay open after the menu has closed. */
export function OrganizeDialogs({ what, rows, full, act, onClose, onGone }: { what: Asked; rows: MessageSummary[]; full: MessageFull | undefined; act: Act; onClose: () => void; onGone: () => void }) {
  if (what === 'due' || what === 'snooze') return <PickDay kind={what} rows={rows} act={act} onClose={onClose} />;
  if (what === 'sender' && full) return <Sender m={full} onClose={onClose} onGone={onGone} />;
  if (what === 'meeting' && full) return <Suspense><Meeting m={full} onClose={onClose} /></Suspense>;
  if (what === 'headers' && full) return <Headers id={full.id} onClose={onClose} />;
  return null;
}

const NewEvent = lazy(() => import('./calendar.tsx').then((x) => ({ default: x.NewEvent })));
/** An invitation to everyone in the message; it goes out only once the form is saved. */
function Meeting({ m, onClose }: { m: MessageFull; onClose: () => void }) {
  const { boot } = useApp();
  const own = new Set(boot.accounts.flatMap((a) => [a.email, ...a.aliases.map((x) => x.address)]).map((a) => a.toLowerCase())), seenAt = new Set<string>();
  const people = [m.from, ...m.to, ...m.cc].filter((a) => { const k = a.address.toLowerCase(); return k && !own.has(k) && !seenAt.has(k) && !!seenAt.add(k); });
  const start = new Date(); start.setDate(start.getDate() + 1); start.setHours(10, 0, 0, 0);
  return <NewEvent title={m.subject.replace(/^((re|aw|fw|fwd|wg)\s*:\s*)+/i, '')} location="" start={isoLocal(start)} end={isoLocal(new Date(start.getTime() + 3_600_000))} allDay={false} more={{ attendees: people.slice(0, 100).map((a) => ({ name: a.name, address: a.address })) }} onClose={onClose} onSaved={onClose} />;
}

function PickDay({ kind, rows, act, onClose }: { kind: 'due' | 'snooze'; rows: MessageSummary[]; act: Act; onClose: () => void }) {
  const day = (n: number) => { const d = new Date(); d.setDate(d.getDate() + n); return d; };
  const start = day(1); start.setHours(8, 0, 0, 0);
  const [value, setValue] = useState(kind === 'due' ? rows[0]?.flagDue ?? isoDay(day(0)) : isoLocal(start));
  const at = new Date(value).getTime(), ok = kind === 'due' ? !!value : at > Date.now();
  const save = () => { onClose(); void (kind === 'due' ? act(rows, { type: 'due', day: value }, t('Flagged')) : act(rows, { type: 'snooze', until: at }, t('Snoozed'))); };
  return (
    <Dialog title={kind === 'due' ? t('Flag with a date') : t('Snooze until')} onClose={onClose} footer={<>{kind === 'due' && rows.some((r) => r.flagDue) && <Button onClick={() => { onClose(); void act(rows, { type: 'due', day: null }); }}>{t('Without a date')}</Button>}<Button kind="main" disabled={!ok} onClick={save}>{t('Save')}</Button></>}>
      {kind === 'due' && <div className="segments">{([[0, t('Today')], [1, t('Tomorrow')], [7, t('In a week')]] as const).map(([n, l]) => <button key={n} type="button" aria-pressed={value === isoDay(day(n))} onClick={() => setValue(isoDay(day(n)))}>{l}</button>)}</div>}
      <Field label={t('Date')} hint={kind === 'due' ? t('On this day the message is shown under “Today”.') : undefined}><input type={kind === 'due' ? 'date' : 'datetime-local'} value={value} onChange={(e) => setValue(e.target.value)} /></Field>
    </Dialog>
  );
}

function Sender({ m, onClose, onGone }: { m: MessageFull; onClose: () => void; onGone: () => void }) {
  const { boot } = useApp();
  const ui = useUi();
  const [what, setWhat] = useState<'all' | 'latest' | 'old'>('all');
  const [to, setTo] = useState('delete');
  const [always, setAlways] = useState(false);
  const [lists, setLists] = useState(m.senderLists);
  const info = useGet<{ all: number; latest: number; old: number }>('sweep', `/messages/${m.id}/sweep`).data;
  const set = async (list: SenderList, on: boolean) => {
    setLists((x) => [...x.filter((y) => y !== list && !(on && list !== 'images' && list !== 'blocked' && (y === 'focused' || y === 'other'))), ...(on ? [list] : [])]);
    const put = (address: string) => ui.attempt(api<{ lists: SenderList[] }>('PUT', '/senders', { address, list, on })), domain = `@${m.from.address.split('@').at(-1)}`;
    let r = await put(m.from.address);
    if (r && !on && r.lists.includes(list) && await ui.ask(t('An entry for everyone at {domain} applies here. Remove it?', { domain }), t('Remove'), false)) r = await put(domain);
    if (r) setLists(r.lists);
    seen();
  };
  const sweep = async () => {
    onClose();
    const r = await ui.attempt(api<{ moved: number; undo: number | null; error?: string }>('POST', `/messages/${m.id}/sweep`, { what, to: Number(to) || to, always: always && what === 'all' }));
    if (r) taken(ui, m, onGone, t('{n} messages cleaned up', { n: r.moved }), r);
    seen(); refresh('sweep', 'rules');
  };
  const block = async () => {
    onClose();
    const r = await ui.attempt(api<{ undo: number | null; error?: string }>('POST', `/messages/${m.id}/block`));
    if (r) taken(ui, m, onGone, t('Blocked. Messages from {name} go to junk.', { name: m.from.address }), r);
    seen();
  };
  const place = lists.includes('focused') ? 'focused' : lists.includes('other') ? 'other' : '';
  return (
    <Dialog title={nameOf(m.from)} onClose={onClose}>
      <p className="soft" dir="ltr">{m.from.address}</p>
      {boot.settings.focusedInbox && <Field label={t('Show messages in the inbox under')}><select value={place} onChange={(e) => void set((e.target.value || place) as SenderList, !!e.target.value)}><option value="">{t('Automatic')}</option><option value="focused">{t('Focused')}</option><option value="other">{t('Other')}</option></select></Field>}
      <Check label={t('Always load external images')} checked={lists.includes('images')} onChange={(on) => void set('images', on)} />
      {m.unsubscribe && <p><Suspense><Unsubscribe m={m} /></Suspense></p>}
      {lists.includes('blocked') ? <Button onClick={() => void set('blocked', false)}>{t('Unblock sender')}</Button> : <Button kind="danger" onClick={() => void block()}>{t('Block sender')}</Button>}
      <h3>{t('Clean up the inbox')}</h3>
      <Field label={t('Messages')}><select value={what} onChange={(e) => setWhat(e.target.value as 'all')}><option value="all">{t('All ({n})', { n: info?.all ?? 0 })}</option><option value="latest">{t('All but the latest ({n})', { n: info?.latest ?? 0 })}</option><option value="old">{t('Older than 10 days ({n})', { n: info?.old ?? 0 })}</option></select></Field>
      <Field label={t('Action')} hint={t('Flagged messages stay where they are.')}><select value={to} onChange={(e) => setTo(e.target.value)}><option value="delete">{t('Delete')}</option><option value="archive">{t('Archive')}</option>{folderTree(boot.folders, m.accountId).filter(({ folder }) => folder.role !== 'inbox' && folder.role !== 'drafts' && folder.role !== 'sent').map(({ folder }) => <option key={folder.id} value={folder.id}>{t('Move to “{folder}”', { folder: folder.name })}</option>)}</select></Field>
      {what === 'all' && <Check label={t('Do the same with new messages')} hint={t('Creates a rule that you can change in the settings.')} checked={always} onChange={setAlways} />}
      <Button kind="main" icon={<Archive size={15} />} disabled={!info?.[what] && !always} onClick={() => void sweep()}>{t('Clean up')}</Button>
    </Dialog>
  );
}

/** Who fills the inbox, so that a few clicks empty most of it. */
export function TopSenders({ onClose }: { onClose: () => void }) {
  const ui = useUi();
  const { data, error } = useGet<SenderCount[]>('list', '/top-senders');
  const [m, setM] = useState<MessageFull | null>(null);
  if (m) return <Sender m={m} onClose={() => setM(null)} onGone={() => {}} />;
  return <Dialog title={t('Clean up by sender')} wide onClose={onClose}>
    {error && <p className="notice">{error.message}</p>}
    {data && !data.length && <p className="soft">{t('No sender has more than two messages in the inbox.')}</p>}
    <ul className="items senders">{(data ?? []).map((s) => <li key={`${s.messageId}`}><Avatar {...s.from} /><div><b dir="auto">{nameOf(s.from)}</b><small>{t('{n} messages, {unread} unread, last {when}', { n: s.count, unread: s.unread, when: when(s.latest) })}</small></div><Button onClick={async () => { const x = await ui.attempt(api<MessageFull>('GET', `/messages/${s.messageId}`)); if (x) setM(x); }}>{t('Clean up …')}</Button></li>)}</ul>
  </Dialog>;
}

function Headers({ id, onClose }: { id: number; onClose: () => void }) {
  const ui = useUi();
  const { data, error } = useGet<{ headers: string }>('headers', `/messages/${id}/source?headers`);
  return <Dialog title={t('Headers')} wide onClose={onClose} footer={data && <Button onClick={() => void ui.attempt(navigator.clipboard.writeText(data.headers), t('Copied'))}>{t('Copy')}</Button>}>{error ? <p className="notice">{error.message}</p> : <pre className="headers" dir="ltr">{data?.headers ?? t('Loading …')}</pre>}</Dialog>;
}

/** What can be done with a whole folder. */
// Asked once about each sender, not after every move.
const offered = new Set<string>();
/** Moved the same sender into the same folder again and again: offers to do that by rule from now on. */
export async function offerRule(ui: UiState, rows: MessageSummary[], folderId: number, folders: Folder[]) {
  const from = rows[0]!.from, key = `${from.address.toLowerCase()} ${folderId}`, folder = folders.find((f) => f.id === folderId);
  if (!folder || folder.role || offered.has(key) || rows.some((r) => r.from.address.toLowerCase() !== from.address.toLowerCase())) return;
  const r = await api<{ often: boolean }>('GET', `/habit?${new URLSearchParams({ address: from.address, folderId: String(folderId) })}`).catch(() => null);
  if (!r?.often) return;
  offered.add(key);
  ui.toast(t('You often move messages from {name} to “{folder}”.', { name: nameOf(from), folder: folder.name }), { ms: 12_000, action: { label: t('Always do that'), run: () => void ui.attempt(api('POST', '/habit', { address: from.address, name: from.name, folderId }), t('Rule created. You can change it in the settings.')).then(() => refresh('rules')) } });
}

const MAIL_BYTES = 40 * 1024 * 1024;
let importing = false;
/** Sends the messages of the chosen files to the server one by one. What cannot be read is counted and left out. */
async function bring(ui: UiState, folder: Folder, files: File[]) {
  if (importing) return ui.toast(t('An import is already running.'), { error: true });
  importing = true;
  let done = 0, failed = 0, last = Date.now(), why = '';
  ui.toast(t('Importing messages …'), { ms: 4000 });
  const put = async (raw: Blob | null) => {
    if (!raw || raw.size > MAIL_BYTES) { failed++; return; }
    const r = await fetch(`/api/folders/${folder.id}/import`, { method: 'POST', headers: { 'content-type': 'message/rfc822' }, body: raw }).catch(() => null);
    if (r?.ok) done++; else { failed++; why = ((await r?.json().catch(() => null)) as { error?: string } | null)?.error ?? why; }
    if (Date.now() - last > 5000) { last = Date.now(); ui.toast(t('{n} messages imported so far', { n: done }), { ms: 4000 }); }
  };
  async function* read(f: File) { const r = f.stream().getReader(); for (;;) { const { done: end, value } = await r.read(); if (end) return; yield value; } }
  try {
    for (const f of files) {
      if (/\.eml$/i.test(f.name) || (await f.slice(0, 5).text()) !== 'From ') await put(f);
      else for await (const raw of splitMbox(read(f), MAIL_BYTES)) await put(raw && new Blob([raw]));
    }
  } catch { failed++; }
  importing = false;
  await api('POST', `/folders/${folder.id}/imported`).catch(() => {});
  ui.toast(failed ? `${t('{n} messages imported, {failed} could not be read or stored.', { n: done, failed })} ${why}` : t('{n} messages imported', { n: done }), failed ? { error: true } : {});
}

export function FolderItems({ folder, close, onEdit }: { folder: Folder; close: () => void; onEdit: () => void }) {
  const { boot } = useApp();
  const ui = useUi();
  const post = async (path: string, done: string) => { close(); const r = await ui.attempt(api<{ undo?: number | null; error?: string }>('POST', `/folders/${folder.id}/${path}`)); if (r) undoable(ui, done, r.undo ?? null, r.error); seen(); };
  return <>
    <button type="button" disabled={!folder.unread} onClick={() => void post('read', t('All marked as read'))}>{t('Mark all as read')}</button>
    <button type="button" onClick={() => { close(); void ui.attempt(api('PUT', `/folders/${folder.id}/favorite`, { on: !folder.favorite })).then(() => refresh('boot')); }}>{folder.favorite ? t('Remove from favorites') : t('Add to favorites')}</button>
    {!folder.role && <button type="button" onClick={() => { close(); onEdit(); }}>{t('Edit folder')}</button>}
    {!boot.demo && <a href={`/api/folders/${folder.id}/export.mbox`} download onClick={close}>{t('Export folder')}</a>}
    {boot.accounts.find((a) => a.id === folder.accountId)?.capabilities.importMail && folder.role !== 'sent' && folder.role !== 'drafts' && <label className="as-item">{t('Import messages …')}<input type="file" accept=".eml,.mbox,message/rfc822,application/mbox" multiple hidden onChange={(e) => { const files = [...e.target.files ?? []]; close(); void bring(ui, folder, files); }} /></label>}
    {(folder.role === 'trash' || folder.role === 'junk') && <button type="button" disabled={!folder.total} onClick={async () => { if (await ui.ask(folder.role === 'trash' ? t('Delete all {n} messages in “{folder}” for good?', { n: folder.total, folder: folder.name }) : t('Move all {n} messages in “{folder}” to the trash?', { n: folder.total, folder: folder.name }), t('Empty folder'))) void post('empty', t('“{folder}” has been emptied', { folder: folder.name })); else close(); }}>{t('Empty folder')}</button>}
  </>;
}

/** The search with a form; it writes the words of the search field, so that both can be used together. */
export function SearchForm({ onSearch, onClose }: { onSearch: (q: string) => void; onClose: () => void }) {
  const { boot } = useApp();
  const [f, setF] = useState({ from: '', to: '', subject: '', text: '', folder: '', category: '', after: '', before: '', larger: '', files: false, unread: false, flagged: false });
  const set = (p: Partial<typeof f>) => setF((x) => ({ ...x, ...p })), say = (k: string, v: string) => { const x = v.replace(/"/g, '').trim(); return x ? [`${k}:${/\s/.test(x) ? `"${x}"` : x}`] : []; };
  // Each word on its own, so that their order does not matter.
  const words = (k: string, v: string) => v.replace(/"/g, ' ').split(/\s+/).flatMap((w) => say(k, w));
  const q = [...words('from', f.from), ...words('to', f.to), ...words('subject', f.subject), ...f.text.trim() ? [f.text.trim()] : [], ...say('in', f.folder), ...say('category', f.category), ...say('after', f.after), ...say('before', f.before), ...say('larger', f.larger), ...f.files ? ['has:attachment'] : [], ...f.unread ? ['is:unread'] : [], ...f.flagged ? ['is:flagged'] : []].join(' ');
  const names = [...new Set(boot.folders.map((x) => x.name))].sort((a, b) => a.localeCompare(b));
  const input = (k: 'from' | 'to' | 'subject' | 'text', label: string, focus = false) => <Field label={label}><input autoFocus={focus} dir="auto" value={f[k]} onChange={(e) => set({ [k]: e.target.value })} /></Field>;
  return <Dialog title={t('Search with a form')} onClose={onClose} footer={<Button kind="main" type="submit" form="search-form" disabled={!q}>{t('Search')}</Button>}>
    <form id="search-form" onSubmit={(e) => { e.preventDefault(); if (q) { onSearch(q); onClose(); } }}>
      {input('from', t('From'), true)}{input('to', t('To'))}{input('subject', t('Subject'))}{input('text', t('Words'))}
      <div className="grid-2">
        <Field label={t('Folder')}><select value={f.folder} onChange={(e) => set({ folder: e.target.value })}><option value="">{t('All folders')}</option>{names.map((n) => <option key={n}>{n}</option>)}</select></Field>
        <Field label={t('Category')}><select value={f.category} onChange={(e) => set({ category: e.target.value })}><option value="">{t('All categories')}</option>{boot.categories.map((c) => <option key={c.id}>{c.name}</option>)}</select></Field>
        <Field label={t('From date')}><input type="date" value={f.after} onChange={(e) => set({ after: e.target.value })} /></Field>
        <Field label={t('Before')}><input type="date" value={f.before} onChange={(e) => set({ before: e.target.value })} /></Field>
      </div>
      <Field label={t('Size of the attachments')}><select value={f.larger} onChange={(e) => set({ larger: e.target.value })}><option value="">{t('Any')}</option>{['1M', '5M', '10M', '25M'].map((x) => <option key={x} value={x}>{t('Larger than {size}', { size: `${parseInt(x, 10)} MB` })}</option>)}</select></Field>
      <Check label={t('With attachment')} checked={f.files} onChange={(files) => set({ files })} /><Check label={t('Unread')} checked={f.unread} onChange={(unread) => set({ unread })} /><Check label={t('Flagged')} checked={f.flagged} onChange={(flagged) => set({ flagged })} />
    </form>
  </Dialog>;
}

/** Keeps a search as if it were a folder. */
export function SearchDialog({ value, onClose, onGone }: { value: { id: number | null; name: string; query: string }; onClose: () => void; onGone?: () => void }) {
  const ui = useUi();
  const [name, setName] = useState(value.name);
  const [query, setQuery] = useState(value.query);
  const save = async () => { if (await ui.attempt(api(value.id ? 'PUT' : 'POST', `/searches${value.id ? `/${value.id}` : ''}`, { name: name.trim(), query: query.trim() }), t('Saved'))) { refresh('boot'); onClose(); } };
  return (
    <Dialog title={value.id ? t('Edit saved search') : t('Save search')} onClose={onClose} footer={<>{value.id && <Button kind="danger" onClick={async () => { await ui.attempt(api('DELETE', `/searches/${value.id}`)); refresh('boot'); onClose(); onGone?.(); }}>{t('Delete')}</Button>}<Button kind="main" disabled={!name.trim() || !query.trim()} onClick={() => void save()}>{t('Save')}</Button></>}>
      <Field label={t('Name')}><input autoFocus value={name} onChange={(e) => setName(e.target.value)} /></Field>
      <Field label={t('Search')} hint={t('Shows every message that fits, now and in the future.')}><input dir="auto" value={query} onChange={(e) => setQuery(e.target.value)} /></Field>
    </Dialog>
  );
}

/** Turns a wish in plain words into a search. */
export function useWish() {
  const { setQuery, go } = useApp();
  const ui = useUi();
  const [busy, setBusy] = useState(false);
  const ask = async (wish: string) => {
    setBusy(true);
    ui.toast(t('The AI is putting together a search …'), { ms: 2500 });
    const r = await ui.attempt(api<{ query: string; explanation: string }>('POST', '/search/draft', { wish }));
    setBusy(false);
    if (r) { go('mail'); setQuery(r.query); if (r.explanation) ui.toast(r.explanation, { ms: 7000 }); }
  };
  return { busy, ask };
}
