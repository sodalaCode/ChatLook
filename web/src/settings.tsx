import { useEditor } from '@tiptap/react';
import { ArrowDown, ArrowUp, CircleUser, Copy, ListFilter, Mail, NotepadText, Palette, Plus, SlidersHorizontal, Sparkles, Tag, Trash2 } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { msg, t } from '../../shared/i18n.ts';
import { MAIL_FONTS, MAIL_SIZES, type MailFont } from '../../shared/mailfont.ts';
import type { Account, AiConnection, AiProvider, ConnectorTool, McpServer, McpToolInfo, Rule, RuleAction, RuleCondition, Settings, UpdateStatus } from '../../shared/types.ts';
import { AccountWizard, AutoReplyForm, DavForm, LanguageSelect, SharedMailbox } from './accounts.tsx';
import { api, folderTree, parseAddresses, refresh, useGet, when } from './api.ts';
import { EXTENSIONS, RichField } from './editor.tsx';
import { useApp } from './app.tsx';
import { CertificateList } from './smime.tsx';
import { QuickSteps, Senders } from './steps.tsx';
import { Templates } from './templates.tsx';
import { Avatar, Button, Check, Dialog, Field, IconButton, useUi } from './ui.tsx';

const TABS = [['accounts', msg('Accounts'), CircleUser], ['mail', msg('Mail'), Mail], ['ai', msg('AI'), Sparkles], ['rules', msg('Rules'), ListFilter], ['templates', msg('Templates'), NotepadText], ['categories', msg('Categories'), Tag], ['look', msg('Appearance'), Palette], ['general', msg('General'), SlidersHorizontal]] as const;
type Patch = Omit<Partial<Settings>, 'mcpServers'> & { mcpServers?: Omit<McpServer, 'hasToken'>[]; googleClientSecret?: string | null; githubToken?: string | null; mcpTokens?: Record<string, string | null> };

export default function SettingsPage() {
  const { detail, boot } = useApp();
  const [tab, title] = TABS.find(([k]) => k === detail) ?? TABS[0];
  const nav = useRef<HTMLElement>(null);
  // In a small window the sections are a row that may be wider than the screen.
  useEffect(() => { void nav.current?.querySelector('[aria-current]')?.scrollIntoView({ block: 'nearest', inline: 'center' }); }, [tab]);
  return (
    <main className="page settings">
      <nav ref={nav} aria-label={t('Sections of the settings')}><h1>{t('Settings')}</h1>{TABS.map(([k, l, Icon]) => <a key={k} href={`#/settings/${k}`} aria-current={k === tab ? 'page' : undefined}><Icon size={17} />{t(l)}</a>)}</nav>
      <div className="settings-body" key={tab}>
      <h2 className="title">{t(title)}</h2>
      {tab === 'accounts' && <Accounts />}{tab === 'ai' && <Ai />}{tab === 'rules' && <Rules />}{tab === 'templates' && <Templates />}{tab === 'categories' && <Categories />}{tab === 'mail' && <Mails />}{tab === 'look' && <Look />}{tab === 'general' && <General />}
      <p className="soft version">ChatLook {boot.version}{boot.demo && ', Demo'} · © 2026 sodalaCode · {t('Free software')}: <a href="/license.txt" target="_blank">GNU AGPL 3</a> · <a href={`https://github.com/sodalaCode/ChatLook/tree/v${boot.version}`} target="_blank" rel="noreferrer">{t('Source code')}</a> · <a href="/third-party-licenses.txt" target="_blank">{t('Third-party software')}</a></p>
      </div>
    </main>
  );
}

function useSave() {
  const ui = useUi();
  return async (patch: Patch, done = '') => { const r = await ui.attempt(api<Settings>('PATCH', '/settings', patch), done || undefined); refresh('boot', 'ai'); return !!r; };
}
/** Text that is stored when the field is left. */
function Saved({ value, onSave, area, ...rest }: { value: string; onSave: (v: string) => void; area?: number; placeholder?: string; type?: string }) {
  const [v, setV] = useState(value);
  useEffect(() => setV(value), [value]);
  const p = { ...rest, value: v, onChange: (e: { target: { value: string } }) => setV(e.target.value), onBlur: () => { if (v !== value) onSave(v); } };
  return area ? <textarea rows={area} {...p} /> : <input {...p} />;
}

// ---- accounts ----
function Accounts() {
  const { boot } = useApp();
  const ui = useUi();
  const save = useSave();
  const [dialog, setDialog] = useState<{ kind: 'new' | 'edit' | 'profile' | 'away' | 'dav' | 'shared'; account?: Account } | null>(null);
  const s = boot.settings, close = () => setDialog(null);
  return (
    <>
      <ul className="items group">{boot.accounts.map((a) => (
        <li key={a.id}><span className="face"><Avatar name={a.name} address={a.email} /><span className={`dot ${a.state}`} /></span><div><b>{a.email}</b><small>{{ imap: 'IMAP', graph: 'Microsoft 365', ews: 'Exchange', demo: 'Demo' }[a.kind]}{a.shared && `, ${t('shared mailbox')}`}{a.error && `: ${a.error}`}</small>{a.davError && <small>{t('Calendar and contacts')}: {a.davError}</small>}</div>
          <Button onClick={() => setDialog({ kind: 'profile', account: a })}>{t('Name and signature')}</Button><Button onClick={() => setDialog({ kind: 'away', account: a })}>{t('Automatic replies')}</Button>
          {a.kind !== 'demo' && <Button onClick={() => setDialog({ kind: 'edit', account: a })}>{a.state === 'auth-error' ? t('Sign in again') : t('Connection')}</Button>}
          {a.kind === 'imap' && <Button onClick={() => setDialog({ kind: 'dav', account: a })}>{t('Calendar and contacts')}</Button>}
          {(a.kind === 'graph' || a.kind === 'ews') && !a.shared && <Button onClick={() => setDialog({ kind: 'shared', account: a })}>{t('Add shared mailbox')}</Button>}
          <IconButton label={t('Remove {name}', { name: a.email })} onClick={async () => { if (await ui.ask(t('Remove {email} from ChatLook? Everything stays on the server.', { email: a.email }), t('Remove')) && await ui.attempt(api('DELETE', `/accounts/${a.id}`), t('Account removed'))) refresh('boot', 'list'); }}><Trash2 size={16} /></IconButton></li>
      ))}</ul>
      <Button kind="main" icon={<Plus size={16} />} disabled={boot.demo} onClick={() => setDialog({ kind: 'new' })}>{t('Add account')}</Button>
      <details className="more-settings group"><summary>{t('Signing and encrypting (S/MIME)')}</summary>
        <CertificateList />
        <Check label={t('Sign every message if possible')} checked={s.smimeSign} onChange={(smimeSign) => void save({ smimeSign })} />
      </details>
      <details className="more-settings group"><summary>{t('App registration for Microsoft and Google')}</summary>
        <p>{t('Microsoft 365, Outlook.com and signing in with Google require every app to be registered there. This is needed only once; the README describes the steps.')}</p>
        <Field label={t('Microsoft: application (client) ID')}><Saved value={s.microsoftClientId} onSave={(microsoftClientId) => void save({ microsoftClientId: microsoftClientId.trim() })} /></Field>
        <Field label={t('Microsoft: tenant')} hint={t('“common” for all accounts, otherwise the tenant ID of your company')}><Saved value={s.microsoftTenant} onSave={(microsoftTenant) => void save({ microsoftTenant: microsoftTenant.trim() })} /></Field>
        <Field label={t('Google: client ID')}><Saved value={s.googleClientId} onSave={(googleClientId) => void save({ googleClientId: googleClientId.trim() })} /></Field>
        <Field label={t('Google: client secret')}><Saved type="password" value="" placeholder={s.hasGoogleClientSecret ? t('Saved') : ''} onSave={(v) => void save({ googleClientSecret: v.trim() || null })} /></Field>
      </details>
      {dialog?.kind === 'new' && <Dialog title={t('Add account')} onClose={close}><AccountWizard onDone={close} /></Dialog>}
      {dialog?.kind === 'edit' && <Dialog title={t('Connection')} onClose={close}><AccountWizard account={dialog.account!} onDone={close} /></Dialog>}
      {dialog?.kind === 'profile' && <Profile account={dialog.account!} onClose={close} />}
      {dialog?.kind === 'dav' && <DavForm account={dialog.account!} onClose={close} />}
      {dialog?.kind === 'shared' && <SharedMailbox account={dialog.account!} onClose={close} />}
      {dialog?.kind === 'away' && <AutoReplyForm account={dialog.account!} onClose={close} />}
    </>
  );
}
function Profile({ account, onClose }: { account: Account; onClose: () => void }) {
  const ui = useUi();
  const [name, setName] = useState(account.name);
  // The one being edited: null is the standard signature. The others wait here until everything is saved.
  const [others, setOthers] = useState(account.signatures), [reply, setReply] = useState(account.replySignature);
  const [standard, setStandard] = useState(account.signature), [at, setAt] = useState<number | null>(null), [label, setLabel] = useState('');
  const written = () => (editor?.isEmpty ? '' : editor?.getHTML() ?? '');
  const kept = () => (at === null ? { standard: written(), others } : { standard, others: others.map((s, i) => (i === at ? { ...s, html: written() } : s)) });
  const show = (next: number | null, list = kept()) => { setStandard(list.standard); setOthers(list.others); setAt(next); editor?.commands.setContent(next === null ? list.standard : list.others[next]?.html ?? ''); };
  const add = () => { const list = kept(), name = label.trim(); if (!name || list.others.some((s) => s.name === name)) return; setLabel(''); show(list.others.length, { ...list, others: [...list.others, { name, html: '' }] }); };
  const drop = () => { const list = kept(), name = others[at!]!.name; if (reply === name) setReply(null); show(null, { ...list, others: list.others.filter((_, i) => i !== at) }); };
  const [aliases, setAliases] = useState(account.aliases.map((a) => (a.name ? `${a.name} <${a.address}>` : a.address)).join('\n'));
  const editor = useEditor({ extensions: EXTENSIONS, content: account.signature, editorProps: { attributes: { class: 'prose boxed', 'aria-label': t('Signature') } } });
  return (
    <Dialog title={t('Name and signature')} onClose={onClose} footer={<Button kind="main" onClick={async () => { const list = kept(); if (await ui.attempt(api('PATCH', `/accounts/${account.id}`, { name: name.trim(), signature: list.standard, signatures: list.others, replySignature: reply, aliases: parseAddresses(aliases.replace(/\n/g, ',')) }), t('Saved'))) { refresh('boot'); onClose(); } }}>{t('Save')}</Button>}>
      <Field label={t('Name')}><input value={name} onChange={(e) => setName(e.target.value)} /></Field>
      <div className="signatures">
        {others.length > 0 && <div className="segments wrap">{[null, ...others.keys()].map((i) => <button key={i ?? 'standard'} type="button" aria-pressed={at === i} onClick={() => show(i)}><bdi>{i === null ? t('Standard') : others[i]!.name}</bdi></button>)}</div>}
        <RichField editor={editor} label={t('Signature')} />
        <div className="line-form"><input value={label} maxLength={100} placeholder={t('Name of a further signature')} aria-label={t('Name of a further signature')} onChange={(e) => setLabel(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); add(); } }} /><Button disabled={!label.trim()} onClick={add}>{t('Add')}</Button>{at !== null && <Button kind="danger" onClick={drop}>{t('Delete')}</Button>}</div></div>
      <Field label={t('In replies and forwarded messages')}><select value={reply === null ? 'same' : reply === '' ? 'none' : `=${reply}`} onChange={(e) => setReply(e.target.value === 'same' ? null : e.target.value === 'none' ? '' : e.target.value.slice(1))}><option value="same">{t('Same signature')}</option><option value="none">{t('None')}</option>{others.map((s) => <option key={s.name} value={`=${s.name}`}>{s.name}</option>)}</select></Field>
      <Field label={t('Further addresses')} hint={t('One per line, e.g. sales@example.com. They have to belong to this mailbox; otherwise the server refuses to send from them.')}><textarea rows={3} dir="ltr" value={aliases} onChange={(e) => setAliases(e.target.value)} /></Field>
    </Dialog>
  );
}

// ---- AI ----
const NAMES: Record<AiProvider, string> = { chatgpt: 'ChatGPT', claude: 'Claude' };
function Ai() {
  const { boot, go } = useApp();
  const save = useSave();
  const s = boot.settings;
  const { data } = useGet<{ connections: AiConnection[]; pauseReason: string | null }>('ai', '/ai/status', { refetchInterval: 20_000 });
  const active = data?.connections.find((c) => c.provider === s.aiProvider);
  return (
    <>
      <section className="group">
        <Check label={t('Let an AI prepare replies')} checked={s.aiEnabled} onChange={(aiEnabled) => void save({ aiEnabled })}
          hint={t('New messages, the conversation so far and matching passages from your knowledge go to {provider} for this. Nothing is ever sent without you.', { provider: s.aiProvider === 'chatgpt' ? 'OpenAI' : 'Anthropic' })} />
        <Check label={t('As soon as a message arrives')} hint={t('Otherwise a draft is only written when you ask for it.')} checked={s.aiAuto} disabled={!s.aiEnabled} onChange={(aiAuto) => void save({ aiAuto })} />
        {s.aiEnabled && data?.pauseReason && <p className="notice">{t('Paused: {reason}', { reason: data.pauseReason })}</p>}
        {s.aiEnabled && active && active.state !== 'connected' && !data?.pauseReason && <p className="notice">{t('Not signed in to {provider} yet.', { provider: NAMES[s.aiProvider] })}</p>}
      </section>
      <section className="providers">{(['chatgpt', 'claude'] as const).map((p) => <Provider key={p} id={p} c={data?.connections.find((c) => c.provider === p)} chosen={s.aiProvider === p} onChoose={() => void save({ aiProvider: p })} />)}</section>
      <section><h2>{t('How the AI writes')}</h2><div className="group">
        <Field label={t('About you')} hint={t('Role, company, responsibilities')}><Saved area={3} value={s.aiAboutMe} onSave={(aiAboutMe) => void save({ aiAboutMe })} /></Field>
        <Field label={t('Style and rules')} hint={t('e.g. “Always address customers formally. No promises about prices.”')}><Saved area={3} value={s.aiStyle} onSave={(aiStyle) => void save({ aiStyle })} /></Field>
        <LearnedStyle />
        <Check label={t('Consider free times in the calendar')} hint={t('Only busy times are shared, no titles.')} checked={s.aiCalendarContext} onChange={(aiCalendarContext) => void save({ aiCalendarContext })} />
        <Check label={t('Read messages once more before sending')} hint={t('The AI looks for a wrong recipient, a missing attachment and unanswered questions. This takes a few seconds for every message.')} checked={s.aiCheckSending} onChange={(aiCheckSending) => void save({ aiCheckSending })} />
        </div>
      </section>
      <section><h2>{t('What matters to you')}</h2><div className="group">
        <Field label={t('What the AI should mark as important')} hint={t('Applies to new messages. “Most important first” puts them at the top of the list.')}><Saved area={3} placeholder={t('e.g. Everything about the trade fair and from our three largest customers. Offers from suppliers can wait.')} value={s.aiImportant} onSave={(aiImportant) => void save({ aiImportant })} /></Field>
        <Check label={t('Suggest appointments, tasks, contacts and folders')} hint={t('ChatLook only suggests. Nothing is added or moved until you click.')} checked={s.aiSuggestions} onChange={(aiSuggestions) => void save({ aiSuggestions })} />
        <Check label={t('Keep an eye on open matters')} hint={t('The AI also reads the messages you send, and notes what you are waiting for and what you promised.')} checked={s.aiFollowUps} onChange={(aiFollowUps) => void save({ aiFollowUps })} />
        <Field label={t('Write the overview of the day at')} hint={t('Once a day while ChatLook is running. If this is empty, it is only written when you ask for it.')}><Saved type="time" value={s.aiBriefAt} onSave={(aiBriefAt) => void save({ aiBriefAt })} /></Field>
      </div></section>
      <section><h2>{t('Limits')}</h2><div className="group">
        <Field label={t('Never give to the AI')} hint={t('Addresses or whole domains, one per line, e.g. @lawfirm.com')}><Saved area={3} value={s.aiExcluded.join('\n')} onSave={(v) => void save({ aiExcluded: v.split(/[\n,;]/).map((x) => x.trim()).filter(Boolean) })} /></Field>
        <Check label={t('Read attachments')} hint={t('Text from PDF, Word, Excel and PowerPoint files goes to the AI together with the message. Scanned pages cannot be read.')} checked={s.aiAttachments} onChange={(aiAttachments) => void save({ aiAttachments })} />
        <Field label={t('Automatic drafts per day, at most')}><Saved type="number" value={String(s.aiDailyLimit)} onSave={(v) => void save({ aiDailyLimit: Math.max(0, Math.round(Number(v)) || 0) })} /></Field></div>
      </section>
      <section><h2>{t('Knowledge sources')}</h2>
        <p>{t('Besides your own documents, you can connect services here. The AI may only use the tools that you allow one by one.')} <button type="button" className="text-btn" onClick={() => go('knowledge')}>{t('Manage documents')}</button></p>
        <McpServers />
        {s.aiProvider === 'claude' && active?.state === 'connected' && <Connectors />}
      </section>
    </>
  );
}
function LearnedStyle() {
  const { boot } = useApp();
  const ui = useUi();
  const save = useSave();
  const [busy, setBusy] = useState(false);
  const s = boot.settings;
  const learn = async () => { setBusy(true); await ui.attempt(api('POST', '/ai/style'), t('Your style has been learned. Please read it over.')); setBusy(false); refresh('boot'); };
  return <div className="learned">
    {s.aiLearnedStyle && <Field label={t('How you write')} hint={t('Learned from your sent messages. You can change it or empty the field.')}><Saved area={7} value={s.aiLearnedStyle} onSave={(aiLearnedStyle) => void save({ aiLearnedStyle: aiLearnedStyle.trim() })} /></Field>}
    <Button disabled={busy || !s.aiEnabled || boot.demo} onClick={() => void learn()}>{busy ? t('Reading your sent messages …') : s.aiLearnedStyle ? t('Learn again') : t('Learn my style from sent messages')}</Button>
    {!s.aiLearnedStyle && <small className="soft">{t('About 30 sent messages go to the AI once for this. For a reply it also sees your last messages to the same person.')}</small>}
  </div>;
}
const WINDOWS = navigator.userAgent.includes('Windows');
const INSTALL_CLAUDE = WINDOWS ? 'irm https://claude.ai/install.ps1 | iex' : 'curl -fsSL https://claude.ai/install.sh | bash';

function Provider({ id, c, chosen, onChoose }: { id: AiProvider; c: AiConnection | undefined; chosen: boolean; onChoose: () => void }) {
  const { boot } = useApp();
  const ui = useUi();
  const save = useSave();
  const s = boot.settings;
  const login = async () => { await ui.attempt(api('POST', `/ai/${id}/login`)); setTimeout(() => refresh('ai'), 400); };
  const check = async () => {
    const now = await ui.attempt(api<{ connections: AiConnection[] }>('GET', '/ai/status'));
    const state = now?.connections.find((x) => x.provider === id)?.state;
    if (state === 'missing') ui.toast(t('Claude Code was not found yet. Has the installation finished?'), { error: true });
    else if (state === 'disconnected') await login();
    refresh('ai');
  };
  const logout = async () => {
    if (id === 'claude' && !await ui.ask(t('This signs Claude Code out on this computer, for other programs as well. Continue?'), t('Sign out'), false)) return;
    await ui.attempt(api('POST', `/ai/${id}/logout`), t('Signed out')); refresh('ai');
  };
  const models = c?.models ?? [];
  // Called, not used as a component: made anew with each drawing, it would lose the focus.
  const model = (label: string, k: 'chatgptModel' | 'claudeModel' | 'claudeTriageModel', auto?: string) => <Field label={label}><select value={s[k]} onChange={(e) => void save({ [k]: e.target.value })}>{auto && <option value="">{auto}</option>}{s[k] && !models.some((m) => m.id === s[k]) && <option value={s[k]}>{s[k]}</option>}{models.map((m) => <option key={m.id} value={m.id}>{m.name}</option>)}</select></Field>;
  return (
    <div className={`provider${chosen ? ' chosen' : ''}`}>
      <label className="check"><input type="radio" name="provider" checked={chosen} onChange={onChoose} /><span><b>{NAMES[id]}</b></span></label>
      {!c ? <p className="soft">{t('Checking the status …')}</p> : c.state === 'connected' ? <>
        <p>{c.account ? t('Signed in as {name}', { name: c.account }) : t('Signed in')}{c.plan && ` (${c.plan})`}</p>
        {id === 'chatgpt' ? model(t('Model'), 'chatgptModel', t('Automatic')) : <>{model(t('Model for drafts'), 'claudeModel')}{model(t('Model for sorting'), 'claudeTriageModel')}</>}
        {id === 'chatgpt' && <p>{t('Drafts use your ChatGPT plan.')} <a href="https://chatgpt.com/settings/usage" target="_blank" rel="noreferrer">{t('Manage usage')}</a></p>}
        <Button disabled={boot.demo} onClick={() => void logout()}>{t('Sign out')}</Button>
      </> : c.state === 'missing' ? <>
        <p>{t('Claude runs through Anthropic’s program Claude Code, which is still missing on this computer. Set it up once, no administrator rights needed:')}</p>
        <ol className="steps">
          <li>{WINDOWS ? t('Open “PowerShell” from the Start menu') : t('Open the “Terminal” app')}</li>
          <li>{t('Paste this command and press Enter:')}<span className="command"><code>{INSTALL_CLAUDE}</code><IconButton label={t('Copy command')} onClick={() => void ui.attempt(navigator.clipboard.writeText(INSTALL_CLAUDE), t('Command copied'))}><Copy size={15} /></IconButton></span></li>
          <li>{t('Wait until the installation has finished, then continue here')}</li>
        </ol>
        <Button kind={chosen ? 'main' : 'plain'} onClick={() => void check()}>{t('Done, continue to sign-in')}</Button>
        <p><a href="https://code.claude.com/docs/en/setup" target="_blank" rel="noreferrer">{t('Instructions by Anthropic')}</a></p>
      </> : c.state === 'connecting' ? <><p>{t('Please sign in in the browser …')}</p><Button onClick={() => void login()}>{t('Open again')}</Button></> : <>
        <p>{id === 'chatgpt' ? t('With your ChatGPT account, no API key. You need a plan such as Go, Plus, Pro or Business; drafts count towards its usage.') : t('With your Claude account through Claude Code, no API key. Drafts count towards the usage of your plan.')}</p>
        <Button kind={chosen ? 'main' : 'plain'} disabled={boot.demo} onClick={() => void login()}>{id === 'chatgpt' ? t('Continue with ChatGPT') : t('Sign in in Claude Code')}</Button>
      </>}
      {c?.error && <p className="notice">{c.error}</p>}
    </div>
  );
}

function McpServers() {
  const { boot } = useApp();
  const save = useSave();
  const ui = useUi();
  const list = boot.settings.mcpServers;
  const [edit, setEdit] = useState<{ id: string; label: string; url: string; token: string; isNew: boolean } | null>(null);
  const [tools, setTools] = useState<Record<string, McpToolInfo[]>>({});
  const plain = (m: McpServer) => ({ id: m.id, label: m.label, url: m.url, enabled: m.enabled, allowedTools: m.allowedTools });
  const put = (id: string, patch: Partial<McpServer>) => save({ mcpServers: list.map((m) => ({ ...plain(m), ...(m.id === id ? patch : {}) })) });
  const load = async (id: string) => { const found = await ui.attempt(api<McpToolInfo[]>('GET', `/ai/mcp/${id}/tools`)); if (found) setTools((x) => ({ ...x, [id]: found })); };
  const store = async () => {
    const e = edit!, server = { id: e.id, label: e.label.trim() || new URL(e.url).hostname, url: e.url.trim(), enabled: true, allowedTools: list.find((m) => m.id === e.id)?.allowedTools ?? [] };
    if (await save({ mcpServers: e.isNew ? [...list.map(plain), server] : list.map((m) => (m.id === e.id ? server : plain(m))), ...(e.token ? { mcpTokens: { [e.id]: e.token.trim() } } : {}) })) { setEdit(null); void load(e.id); }
  };
  return (
    <>
      {list.map((m) => (
        <div key={m.id} className="mcp"><div className="mcp-head"><Check label={m.label} hint={m.url} checked={m.enabled} onChange={(enabled) => void put(m.id, { enabled })} />
          <Button onClick={() => setEdit({ id: m.id, label: m.label, url: m.url, token: '', isNew: false })}>{t('Edit')}</Button><IconButton label={t('Remove {name}', { name: m.label })} onClick={async () => { if (await ui.ask(t('Remove {name}?', { name: m.label }), t('Remove'))) void save({ mcpServers: list.filter((x) => x.id !== m.id).map(plain) }); }}><Trash2 size={16} /></IconButton></div>
          {tools[m.id] ? <ToolList tools={tools[m.id]!.map((x) => ({ id: x.name, name: x.name, hint: x.description, readOnly: x.readOnly }))} allowed={m.allowedTools} onChange={(allowedTools) => void put(m.id, { allowedTools })} />
            : <button type="button" className="text-btn" onClick={() => void load(m.id)}>{m.allowedTools.length ? t('{n} tools allowed', { n: m.allowedTools.length }) : t('Allow tools')}</button>}</div>
      ))}
      <Button icon={<Plus size={16} />} onClick={() => setEdit({ id: Math.random().toString(36).slice(2, 10), label: '', url: '', token: '', isNew: true })}>{t('Connect MCP server')}</Button>
      {edit && <Dialog title={t('MCP server')} onClose={() => setEdit(null)} footer={<Button kind="main" disabled={!URL.canParse(edit.url)} onClick={() => void store()}>{t('Save')}</Button>}>
        <input className="headline" autoFocus={!edit.label} value={edit.label} placeholder={t('e.g. company wiki')} aria-label={t('Name')} dir="auto" onChange={(e) => setEdit({ ...edit, label: e.target.value })} />
        <Field label={t('Address')}><input type="url" value={edit.url} onChange={(e) => setEdit({ ...edit, url: e.target.value })} placeholder="https://mcp.example.com/mcp" /></Field>
        <Field label={t('Access token')} hint={t('Only if the server asks for one')}><input type="password" autoComplete="off" value={edit.token} onChange={(e) => setEdit({ ...edit, token: e.target.value })} /></Field></Dialog>}
    </>
  );
}
function ToolList({ tools, allowed, onChange }: { tools: { id: string; name: string; hint?: string; readOnly?: boolean }[]; allowed: string[]; onChange: (v: string[]) => void }) {
  if (!tools.length) return <p className="soft">{t('This service offers no tools.')}</p>;
  return <><p className="soft">{t('Only allow tools that read or search. Otherwise a message could try to change something through the AI.')}</p><div className="tools">{tools.map((tool) => <Check key={tool.id} label={`${tool.name}${tool.readOnly ? ` (${t('read only')})` : ''}`} hint={tool.hint?.slice(0, 160)} checked={allowed.includes(tool.id)} onChange={(on) => onChange(on ? [...allowed, tool.id] : allowed.filter((x) => x !== tool.id))} />)}</div></>;
}
function Connectors() {
  const { boot } = useApp();
  const save = useSave();
  const ui = useUi();
  const [tools, setTools] = useState<ConnectorTool[] | null>(null);
  const [busy, setBusy] = useState(false);
  const allowed = boot.settings.claudeTools;
  const load = async () => { setBusy(true); const found = await ui.attempt(api<ConnectorTool[]>('GET', '/ai/connector-tools')); setBusy(false); if (found) setTools(found); };
  return <div className="mcp"><b>{t('Connectors from your Claude account')}</b>
    {tools ? tools.length ? <ToolList tools={tools.map((x) => ({ id: x.name, name: `${x.connector}: ${x.tool}` }))} allowed={allowed} onChange={(claudeTools) => void save({ claudeTools })} /> : <p className="soft">{t('No connectors are connected in your Claude account.')}</p>
      : <button type="button" className="text-btn" disabled={busy} onClick={() => void load()}>{busy ? t('Loading …') : allowed.length ? t('{n} tools allowed', { n: allowed.length }) : t('Show connectors')}</button>}</div>;
}

// ---- rules ----
type Draft = Omit<Rule, 'id'>;
const FIELDS: [RuleCondition['field'], string][] = [['from', msg('Sender contains')], ['to', msg('Recipient contains')], ['subject', msg('Subject contains')], ['body', msg('Text contains')], ['attachment', msg('has an attachment')], ['topic', msg('Is about (the AI decides)')], ['bulk', msg('Is a newsletter or automatic message')], ['important', msg('Marked as important by the sender')], ['cc', msg('I am only in Cc')]];
const PLAIN: RuleCondition['field'][] = ['attachment', 'bulk', 'important', 'cc'];
const ACTIONS: [RuleAction['type'], string][] = [['move', msg('Move to folder')], ['category', msg('Assign category')], ['markRead', msg('Mark as read')], ['flag', msg('Flag')], ['archive', msg('Archive')], ['delete', msg('Delete')], ['noAi', msg('Do not give to the AI')]];
function Rules() {
  const { boot } = useApp();
  const ui = useUi();
  const rules = useGet<Rule[]>('rules', '/rules').data ?? [];
  // Without a place it is a new rule, which goes to the end of the list as it is when saving.
  type Open = { at: number | null; rule: Draft; problem?: string };
  const [edit, setEdit] = useState<Open | null>(null);
  // What the AI wrote while another rule was open waits until that one is closed.
  const [next, setNext] = useState<Open | null>(null);
  const editing = useRef(false); editing.current = !!edit;
  const shut = () => { setEdit(next); setNext(null); };
  const [wish, setWish] = useState({ text: '', busy: false });
  const strip = ({ id: _id, ...r }: Rule): Draft => r;
  const ask = async () => {
    setWish({ ...wish, busy: true });
    const r = await ui.attempt(api<{ rule: Draft; problem: string }>('POST', '/rules/draft', { wish: wish.text.trim() }));
    setWish({ text: r ? '' : wish.text, busy: false });
    if (r) (editing.current ? setNext : setEdit)({ at: null, rule: r.rule, problem: r.problem });
  };
  const store = async (list: Draft[]) => { const ok = await ui.attempt(api('PUT', '/rules', list)); refresh('rules'); return !!ok; };
  const swap = (i: number, by: number) => { const l = rules.map(strip); [l[i], l[i + by]] = [l[i + by]!, l[i]!]; void store(l); };
  const describe = (r: Rule) => `${r.conditions.map((c) => `${c.not ? `${t('not:')} ` : ''}${t(FIELDS.find(([k]) => k === c.field)![1])}${PLAIN.includes(c.field) ? '' : ` ${t('“{text}”', { text: c.value })}`}`).join(r.match === 'all' ? ` ${t('and')} ` : ` ${t('or')} `)}: ${r.actions.map((a) => `${t(ACTIONS.find(([k]) => k === a.type)![1])}${a.value ? ` (${a.value})` : ''}`).join(', ')}`;
  const e = edit?.rule, set = (p: Partial<Draft>) => setEdit((x) => x && { ...x, rule: { ...x.rule, ...p } });
  const topic = !!e?.conditions.some((c) => c.field === 'topic'), clash = topic && !!e?.actions.some((a) => a.type === 'delete');
  const complete = !!e && e.conditions.length > 0 && e.actions.length > 0 && e.conditions.every((c) => PLAIN.includes(c.field) || c.value.trim()) && !clash && e.actions.every((a) => !['move', 'category'].includes(a.type) || a.value);
  return (
    <>
      {rules.length ? <p className="lead soft">{t('Rules run from top to bottom over every new message in the inbox.')}</p> : <div className="empty-card"><ListFilter size={30} strokeWidth={1.5} /><p>{t('Rules run from top to bottom over every new message in the inbox.')}</p></div>}
      {boot.settings.aiEnabled && <form className="quick composer" onSubmit={(x) => { x.preventDefault(); void ask(); }}><Sparkles size={18} aria-hidden /><input value={wish.text} disabled={wish.busy} onChange={(x) => setWish({ ...wish, text: x.target.value })} aria-label={t('Describe a rule')} placeholder={t('e.g. Move invoices from the hosting company to “Invoices” and mark them as read')} /><Button type="submit" disabled={wish.busy || wish.text.trim().length < 3}>{wish.busy ? t('Working …') : t('Create rule')}</Button></form>}
      <ul className="items group">{rules.map((r, i) => <li key={r.id}><input type="checkbox" aria-label={t('{name} is active', { name: r.name })} checked={r.enabled} onChange={(x) => void store(rules.map((y) => ({ ...strip(y), enabled: y.id === r.id ? x.target.checked : y.enabled })))} /><div><b>{r.name}</b><small>{describe(r)}</small></div>
        <IconButton label={t('Move up')} disabled={!i} onClick={() => swap(i, -1)}><ArrowUp size={16} /></IconButton><IconButton label={t('Move down')} disabled={i === rules.length - 1} onClick={() => swap(i, 1)}><ArrowDown size={16} /></IconButton>
        <Button onClick={() => setEdit({ at: i, rule: strip(r) })}>{t('Edit')}</Button><IconButton label={t('Delete {name}', { name: r.name })} onClick={async () => { if (await ui.ask(t('Delete the rule “{name}”?', { name: r.name }), t('Delete'))) void store(rules.filter((x) => x.id !== r.id).map(strip)); }}><Trash2 size={16} /></IconButton></li>)}</ul>
      <div className="buttons"><Button kind="main" icon={<Plus size={16} />} onClick={() => setEdit({ at: null, rule: { name: '', enabled: true, match: 'all', conditions: [{ field: 'from', value: '' }], actions: [{ type: 'move', value: '' }], stop: false } })}>{t('New rule')}</Button>
        {rules.some((r) => r.enabled) && <Button title={t('Flagged messages stay where they are.')} onClick={async () => { const r = await ui.attempt(api<{ checked: number }>('POST', '/rules/run')); if (r) ui.toast(t('Rules applied to {n} messages', { n: r.checked })); }}>{t('Apply to the inbox now')}</Button>}</div>
      {e && <Dialog title={t('Rule')} wide onClose={shut} footer={<Button kind="main" disabled={!complete} onClick={async () => { const l = rules.map(strip); l[edit.at ?? l.length] = { ...e, name: e.name.trim() || t('Rule') }; if (await store(l)) shut(); }}>{t('Save')}</Button>}>
        {edit.problem && <p className="notice">{edit.problem}</p>}
        <input className="headline" autoFocus={!e.name} value={e.name} placeholder={t('Name')} aria-label={t('Name')} dir="auto" onChange={(x) => set({ name: x.target.value })} />
        <h3>{t('If')} <select aria-label={t('Combination')} value={e.match} onChange={(x) => set({ match: x.target.value as Rule['match'] })}><option value="all">{t('all of these match')}</option><option value="any">{t('any of these matches')}</option></select></h3>
        {e.conditions.map((c, i) => { const put = (p: Partial<RuleCondition>) => set({ conditions: e.conditions.map((x, j) => (j === i ? { ...x, ...p } : x)) }); return <div key={i} className="rule-line"><select className="not" aria-label={t('Applies or does not apply')} value={c.not ? 'not' : ''} onChange={(x) => put({ not: !!x.target.value })}><option value="">{t('Applies')}</option><option value="not">{t('Does not apply')}</option></select><select aria-label={t('Condition')} value={c.field} onChange={(x) => put({ field: x.target.value as RuleCondition['field'] })}>{FIELDS.map(([k, l]) => <option key={k} value={k}>{t(l)}</option>)}</select>{!PLAIN.includes(c.field) && <input aria-label={t('Search text')} placeholder={c.field === 'topic' ? t('e.g. complaints about deliveries') : undefined} value={c.value} onChange={(x) => put({ value: x.target.value })} />}<IconButton label={t('Remove condition')} onClick={() => set({ conditions: e.conditions.filter((_, j) => j !== i) })}><Trash2 size={15} /></IconButton></div>; })}
        <Button onClick={() => set({ conditions: [...e.conditions, { field: 'subject', value: '' }] })}>{t('Add condition')}</Button>
        {topic && <p className="notice">{boot.settings.aiEnabled ? t('The AI decides this while it sorts new messages. It can be wrong, so such a rule cannot delete anything.') : t('The AI is turned off, so this condition never applies.')}</p>}
        <h3>{t('Then')}</h3>
        {e.actions.map((a, i) => { const put = (p: Partial<RuleAction>) => set({ actions: e.actions.map((x, j) => (j === i ? { ...x, ...p } : x)) }); return <div key={i} className="rule-line"><select aria-label={t('Action')} value={a.type} onChange={(x) => put({ type: x.target.value as RuleAction['type'], value: '' })}>{ACTIONS.map(([k, l]) => <option key={k} value={k}>{t(l)}</option>)}</select>
          {a.type === 'move' && <select aria-label={t('Choose folder')} value={a.value} onChange={(x) => put({ value: x.target.value })}><option value="">{t('Choose folder')}</option>{[...new Set(boot.accounts.flatMap((acc) => folderTree(boot.folders, acc.id).map(({ folder }) => folder.path)))].map((p) => <option key={p}>{p}</option>)}</select>}
          {a.type === 'category' && <select aria-label={t('Category')} value={a.value} onChange={(x) => put({ value: x.target.value })}><option value="">{t('Choose category')}</option>{boot.categories.map((c) => <option key={c.id}>{c.name}</option>)}</select>}
          <IconButton label={t('Remove action')} onClick={() => set({ actions: e.actions.filter((_, j) => j !== i) })}><Trash2 size={15} /></IconButton></div>; })}
        <Button onClick={() => set({ actions: [...e.actions, { type: 'markRead', value: '' }] })}>{t('Add action')}</Button>
        <Check label={t('Do not apply any further rules after this one')} checked={e.stop} onChange={(stop) => set({ stop })} />
        {complete && <RulePreview rule={e} manual={topic} />}</Dialog>}
      <QuickSteps />
      <Senders />
    </>
  );
}

/** What the rule would catch right now, so that a mistake shows before it does harm. */
function RulePreview({ rule, manual }: { rule: Draft; /** Asks the AI, so only on request. */ manual: boolean }) {
  const [r, setR] = useState<{ total: number; found: number; examples: string[] } | null>(null);
  const ui = useUi();
  const [busy, setBusy] = useState(false);
  const key = JSON.stringify(rule);
  useEffect(() => { setR(null); if (manual) return; const timer = setTimeout(() => void api<{ total: number; found: number; examples: string[] }>('POST', '/rules/preview', JSON.parse(key)).then(setR, () => {}), 400); return () => clearTimeout(timer); }, [key, manual]);
  const look = async () => { setBusy(true); const x = await ui.attempt(api<{ total: number; found: number; examples: string[] }>('POST', '/rules/preview', rule)); setBusy(false); if (x) setR(x); };
  if (manual && !r) return <Button disabled={busy} icon={<Sparkles size={15} />} onClick={() => void look()}>{busy ? t('Reading the messages …') : t('Try it on the newest messages')}</Button>;
  return r && <div className="rule-hits"><p>{t('Applies to {found} of {total} messages in the inbox.', { found: r.found, total: r.total })}</p>{r.examples.length > 0 && <ul>{r.examples.map((x, i) => <li key={i} dir="auto">{x}</li>)}</ul>}</div>;
}

// ---- categories, general ----
function Categories() {
  const { boot } = useApp();
  const ui = useUi();
  const [name, setName] = useState('');
  const [color, setColor] = useState('#2f7d5b');
  const put = async (id: number | null, n: string, c: string) => { const ok = await ui.attempt(api('POST', '/categories', { id, name: n.trim(), color: c })); refresh('boot'); return ok; };
  return (
    <>
      <div className="group categories"><ul className="items">{boot.categories.map((c) => <li key={c.id}><input type="color" aria-label={t('Color of {name}', { name: c.name })} value={c.color} onChange={(e) => void put(c.id, c.name, e.target.value)} /><div><Saved value={c.name} onSave={(n) => { if (n.trim()) void put(c.id, n, c.color); }} /></div><IconButton label={t('Delete {name}', { name: c.name })} onClick={async () => { if (await ui.ask(t('Delete the category “{name}”?', { name: c.name }), t('Delete'))) void ui.attempt(api('DELETE', `/categories/${c.id}`)).then(() => refresh('boot')); }}><Trash2 size={16} /></IconButton></li>)}</ul>
      <form className="quick" onSubmit={async (e) => { e.preventDefault(); if (name.trim() && await put(null, name, color)) setName(''); }}><input type="color" aria-label={t('Color')} value={color} onChange={(e) => setColor(e.target.value)} /><input value={name} placeholder={t('New category')} aria-label={t('New category')} onChange={(e) => setName(e.target.value)} /><Button type="submit" kind="main" disabled={!name.trim()}>{t('Add')}</Button></form></div>
    </>
  );
}
function Updates() {
  const { boot } = useApp();
  const ui = useUi();
  const save = useSave();
  const u = useGet<UpdateStatus>('update', '/update').data;
  if (!u) return null;
  const post = async (step: string) => { await ui.attempt(api('POST', `/update/${step}`)); refresh('update'); };
  const s = boot.settings;
  return (
    <section><h2>{t('Updates')}</h2><div className="group updates">
      <p role="status">{{
        unknown: t('ChatLook {version} is installed.', { version: boot.version }), checking: t('Looking for updates …'), current: t('ChatLook {version} is the latest version.', { version: boot.version }),
        available: t('ChatLook {version} is available. {installed} is installed.', { version: u.version ?? '', installed: boot.version }), downloading: t('Downloading ChatLook {version}: {percent} %', { version: u.version ?? '', percent: u.progress }),
        ready: t('ChatLook {version} is downloaded and verified.', { version: u.version ?? '' }), installing: t('ChatLook is being updated and restarts in a moment …'),
      }[u.state]}{u.state === 'current' && u.checkedAt && <span className="soft"> {t('Last checked: {when}', { when: when(u.checkedAt) })}</span>}</p>
      {u.state === 'downloading' && <progress value={u.progress} max={100} aria-label={t('Progress')} />}
      {u.error && <p className="notice">{u.error}</p>}
      {u.state === 'available' && u.manual && <p className="notice">{u.manual}</p>}
      <div className="row-actions">
        {(u.state === 'unknown' || u.state === 'current') && <Button onClick={() => void post('check')}>{t('Check for updates')}</Button>}
        {u.state === 'available' && !u.manual && <Button kind="main" onClick={() => void post('download')}>{t('Download update')}</Button>}
        {u.state === 'ready' && <Button kind="main" onClick={() => void post('install')}>{t('Restart and update')}</Button>}
        {u.url && <a href={u.url} target="_blank" rel="noreferrer">{u.manual ? t('Download from GitHub') : t('What’s new?')}</a>}
      </div>
      {(u.needsKey || s.hasGithubToken) && (
        <Field label={t('GitHub access key')} hint={t('Only needed while the project is private on GitHub. A key for this one repository with read access to “Contents” is enough.')}>
          <Saved type="password" value="" placeholder={s.hasGithubToken ? t('Saved') : ''} onSave={(v) => void save({ githubToken: v.trim() || null }).then((saved) => { if (saved) void post('check'); })} />
        </Field>
      )}
      {s.hasGithubToken && <Button onClick={() => void save({ githubToken: null }, t('Key removed'))}>{t('Remove key')}</Button>}
      <Check label={t('Check for updates once a day')} hint={t('Asks GitHub for the latest version. Nothing is downloaded until you want it.')} checked={s.updateCheck} onChange={(updateCheck) => void save({ updateCheck })} />
    </div></section>
  );
}
function Look() {
  const save = useSave(), s = useApp().boot.settings;
  return (
    <>
      <section><div className="themes" role="radiogroup" aria-label={t('Appearance')}>{([['system', t('Same as the system')], ['light', t('Light')], ['dark', t('Dark')]] as const).map(([k, l]) => (
        <label key={k}><input type="radio" name="theme" checked={s.theme === k} onChange={() => void save({ theme: k })} /><span className="preview" aria-hidden>{(k === 'system' ? ['light', 'dark'] : [k]).map((scheme) => <span key={scheme} className={scheme}><i /><i /><i /></span>)}</span>{l}</label>))}</div></section>
      <section><h2 id="accent">{t('Accent color')}</h2><div className="accents" role="radiogroup" aria-labelledby="accent">{([['plum', t('Plum')], ['blue', t('Blue')], ['teal', t('Teal')], ['green', t('Green')], ['graphite', t('Graphite')]] as const).map(([k, l]) => (
        <label key={k}><input type="radio" name="accent" checked={s.accent === k} onChange={() => void save({ accent: k })} /><i data-accent={k} aria-hidden />{l}</label>))}</div></section>
      <section><h2 id="reading">{t('Reading pane')}</h2><div className="themes plans" role="radiogroup" aria-labelledby="reading">{([['right', t('Right')], ['bottom', t('Bottom')], ['off', t('Off')]] as const).map(([k, l]) => (
        <label key={k}><input type="radio" name="readingPane" checked={s.readingPane === k} onChange={() => void save({ readingPane: k })} /><span className={`preview plan ${k}`} aria-hidden><span>{[0, 1, 2].map((i) => <i key={i} />)}</span><span /></span>{l}</label>))}</div></section>
      <section><h2 id="rows">{t('Message list')}</h2><div className="themes plans" role="radiogroup" aria-labelledby="rows">{([[false, t('With preview')], [true, t('Compact')]] as const).map(([k, l]) => (
        <label key={l}><input type="radio" name="compactList" checked={s.compactList === k} onChange={() => void save({ compactList: k })} /><span className={`preview plan rows${k ? ' dense' : ''}`} aria-hidden><span>{Array.from({ length: k ? 5 : 2 }, (_, i) => <i key={i} />)}</span></span>{l}</label>))}</div></section>
    </>
  );
}
function Mails() {
  const { boot } = useApp();
  const save = useSave();
  const s = boot.settings;
  return (
    <>
      <section><h2>{t('Messages')}</h2><div className="group">
      <Field label={t('Fetch mail')} hint={t('Applies to newly added accounts; older messages stay on the server.')}><select value={s.syncDays} onChange={(e) => void save({ syncDays: Number(e.target.value) })}>{[[30, t('Last month')], [90, t('Last 3 months')], [365, t('Last year')], [1095, t('Last 3 years')], [36500, t('All')]].map(([v, l]) => <option key={v} value={v}>{l}</option>)}</select></Field>
      <Field label={t('Mark opened messages as read')}><select value={s.markRead} onChange={(e) => void save({ markRead: e.target.value as Settings['markRead'] })}><option value="now">{t('At once')}</option><option value="delay">{t('After a few seconds')}</option><option value="never">{t('Only by hand')}</option></select></Field>
      <Field label={t('After deleting or moving the open message')}><select value={s.afterMove} onChange={(e) => void save({ afterMove: e.target.value as Settings['afterMove'] })}><option value="next">{t('Open the next message')}</option><option value="list">{t('Back to the list')}</option></select></Field>
      <Check label={t('Group by conversation')} hint={t('Shows one line per conversation instead of one per message.')} checked={s.conversations} onChange={(conversations) => void save({ conversations })} />
      <Check label={t('Divide the inbox into Focused and Other')} hint={t('Newsletters and automatic messages are shown under “Other”. For each sender you can change that in the menu of a message.')} checked={s.focusedInbox} onChange={(focusedInbox) => void save({ focusedInbox })} />
      <Check label={t('Always load external images')} hint={t('Senders can tell from this when you open a message.')} checked={s.loadRemoteImages} onChange={(loadRemoteImages) => void save({ loadRemoteImages })} />
      </div></section>
      <section><h2>{t('Write')}</h2><div className="group">
      {boot.accounts.length > 1 && <Field label={t('Write new messages from')} hint={t('In a folder of another account, that account counts.')}><select value={s.defaultAccount ?? boot.accounts[0]!.id} onChange={(e) => void save({ defaultAccount: Number(e.target.value) })}>{boot.accounts.map((a) => <option key={a.id} value={a.id}>{a.email}</option>)}</select></Field>}
      <Field label={t('Font of new messages')} hint={t('Others see it too. What you format yourself while writing stays as it is.')}><select value={s.mailFont} onChange={(e) => void save({ mailFont: e.target.value as MailFont })}>{(Object.keys(MAIL_FONTS) as MailFont[]).map((k) => <option key={k} value={k} style={{ fontFamily: MAIL_FONTS[k] }}>{k || t('Automatic')}</option>)}</select></Field>
      <Field label={t('Font size of new messages')}><select value={s.mailSize} onChange={(e) => void save({ mailSize: Number(e.target.value) })}>{MAIL_SIZES.map((n) => <option key={n} value={n}>{n ? `${n} pt` : t('Automatic')}</option>)}</select></Field>
      <Field label={t('Undo sending')}><select value={s.undoSeconds} onChange={(e) => void save({ undoSeconds: Number(e.target.value) })}>{[0, 5, 10, 20, 30].map((n) => <option key={n} value={n}>{n ? t('For {n} seconds', { n }) : t('Off')}</option>)}</select></Field>
      </div></section>
    </>
  );
}
function General() {
  const save = useSave(), s = useApp().boot.settings;
  const [permission, setPermission] = useState('Notification' in window ? Notification.permission : 'denied');
  return (
    <>
      <div className="group">
      <Field label={t('Language')} hint={t('Drafts are written in the language of the message, whatever you choose here.')}><LanguageSelect /></Field>
      </div>
      <section><h2>{t('Calendar')}</h2><div className="group">
        <Field label={t('Second time zone')} hint={t('Its time stands next to your own in the calendar.')}><select value={s.secondZone} onChange={(e) => void save({ secondZone: e.target.value })}><option value="">{t('None')}</option>{Intl.supportedValuesOf('timeZone').map((z) => <option key={z} value={z}>{z.replaceAll('_', ' ')}</option>)}</select></Field>
      </div></section>
      <section><h2>{t('Notifications')}</h2><div className="group">
        <Field label={t('New messages')}><select value={s.notifyMail} onChange={(e) => void save({ notifyMail: e.target.value as Settings['notifyMail'] })}><option value="all">{t('All')}</option><option value="focused">{t('Only important ones')}</option><option value="none">{t('Off')}</option></select></Field>
        <Field label={t('Quiet from')} hint={t('No notifications about new messages during this time. Reminders of events still come.')}><Saved type="time" value={s.quietFrom} onSave={(quietFrom) => void save({ quietFrom })} /></Field>
        <Field label={t('Quiet until')}><Saved type="time" value={s.quietUntil} onSave={(quietUntil) => void save({ quietUntil })} /></Field>
      {permission === 'granted' ? <p className="soft">{t('Notifications are on.')}</p> : permission === 'denied' ? <p className="soft">{t('Notifications are blocked by the system or the browser.')}</p> : <Button onClick={() => void Notification.requestPermission().then(setPermission)}>{t('Turn on notifications')}</Button>}
      </div></section>
      <Updates />
      <section><h2>{t('Keyboard shortcuts')}</h2><dl className="keys group">{[[t('Ctrl+N'), t('New message')], [t('Ctrl+R'), t('Reply')], [t('Ctrl+Shift+R'), t('Reply all')], [t('Ctrl+Shift+F'), t('Forward')], [t('Ctrl+Enter'), t('Send')], [t('Ctrl+K or /'), t('Search')], [t('Ctrl+F'), t('Find in this message')], ['↑ ↓', t('Previous or next message')], ['E', t('Archive')], [t('Del'), t('Delete')], [t('Ctrl+Shift+1 to 9'), t('Quick steps')], ['M', t('Flag')], ['U', t('Mark as unread')]].map(([k, l]) => <div key={k}><dt>{(/^\S+\+\S+$/.test(k) ? k.split('+') : [k]).map((x) => <kbd key={x}>{x}</kbd>)}</dt><dd>{l}</dd></div>)}</dl></section>
    </>
  );
}
