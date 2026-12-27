import { EditorContent, useEditor } from '@tiptap/react';
import StarterKit from '@tiptap/starter-kit';
import { ArrowDown, ArrowUp, Copy, Plus, Trash2 } from 'lucide-react';
import { useEffect, useState } from 'react';
import type { Account, AiConnection, AiProvider, ConnectorTool, McpServer, McpToolInfo, Rule, RuleAction, RuleCondition, Settings, UpdateStatus } from '../../shared/types.ts';
import { AccountWizard, AutoReplyForm } from './accounts.tsx';
import { api, folderTree, refresh, useGet, when } from './api.ts';
import { useApp } from './app.tsx';
import { Button, Check, Dialog, Field, IconButton, useUi } from './ui.tsx';

const TABS = [['konten', 'Konten'], ['ki', 'KI'], ['regeln', 'Regeln'], ['kategorien', 'Kategorien'], ['allgemein', 'Allgemein']] as const;
type Patch = Omit<Partial<Settings>, 'mcpServers'> & { mcpServers?: Omit<McpServer, 'hasToken'>[]; googleClientSecret?: string | null; githubToken?: string | null; mcpTokens?: Record<string, string | null> };

export default function SettingsPage() {
  const { detail, boot } = useApp();
  const tab = TABS.find(([k]) => k === detail)?.[0] ?? 'konten';
  return (
    <main className="page narrow settings">
      <h1>Einstellungen</h1>
      <nav className="tabs" aria-label="Bereiche der Einstellungen">{TABS.map(([k, l]) => <a key={k} href={`#/einstellungen/${k}`} aria-current={k === tab ? 'page' : undefined}>{l}</a>)}</nav>
      {tab === 'konten' && <Accounts />}{tab === 'ki' && <Ai />}{tab === 'regeln' && <Rules />}{tab === 'kategorien' && <Categories />}{tab === 'allgemein' && <General />}
      <p className="soft version">ChatLook {boot.version}{boot.demo && ', Demo'} · © 2026 sodalaCode, freie Software unter der <a href="/lizenz.txt" target="_blank">GNU AGPL 3</a> · <a href={`https://github.com/sodalaCode/ChatLook/tree/v${boot.version}`} target="_blank" rel="noreferrer">Quellcode</a> · <a href="/fremde-lizenzen.txt" target="_blank">Verwendete Software</a></p>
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
  const [dialog, setDialog] = useState<{ kind: 'new' | 'edit' | 'profile' | 'away'; account?: Account } | null>(null);
  const s = boot.settings, close = () => setDialog(null);
  return (
    <>
      <ul className="items">{boot.accounts.map((a) => (
        <li key={a.id}><span className={`dot ${a.state}`} /><div><b>{a.email}</b><small>{{ imap: 'IMAP', graph: 'Microsoft 365', ews: 'Exchange', demo: 'Demo' }[a.kind]}{a.error && `: ${a.error}`}</small></div>
          <Button onClick={() => setDialog({ kind: 'profile', account: a })}>Name und Signatur</Button><Button onClick={() => setDialog({ kind: 'away', account: a })}>Abwesenheit</Button>
          {a.kind !== 'demo' && <Button onClick={() => setDialog({ kind: 'edit', account: a })}>{a.state === 'auth-error' ? 'Neu anmelden' : 'Verbindung'}</Button>}
          <IconButton label={`${a.email} entfernen`} onClick={async () => { if (confirm(`${a.email} aus ChatLook entfernen? Auf dem Server bleibt alles erhalten.`) && await ui.attempt(api('DELETE', `/accounts/${a.id}`), 'Konto entfernt')) refresh('boot', 'list'); }}><Trash2 size={16} /></IconButton></li>
      ))}</ul>
      <Button kind="main" icon={<Plus size={16} />} disabled={boot.demo} onClick={() => setDialog({ kind: 'new' })}>Konto hinzufügen</Button>
      <details className="more-settings"><summary>App-Registrierung für Microsoft und Google</summary>
        <p>Microsoft 365, Outlook.com und die Google-Anmeldung verlangen, dass jede App dort registriert ist. Das ist einmalig nötig; die Schritte stehen in der README.</p>
        <Field label="Microsoft: Anwendungs-ID (Client)"><Saved value={s.microsoftClientId} onSave={(microsoftClientId) => void save({ microsoftClientId: microsoftClientId.trim() })} /></Field>
        <Field label="Microsoft: Mandant" hint="„common“ für alle Konten, sonst die Mandanten-ID deiner Firma"><Saved value={s.microsoftTenant} onSave={(microsoftTenant) => void save({ microsoftTenant: microsoftTenant.trim() })} /></Field>
        <Field label="Google: Client-ID"><Saved value={s.googleClientId} onSave={(googleClientId) => void save({ googleClientId: googleClientId.trim() })} /></Field>
        <Field label="Google: Clientschlüssel"><Saved type="password" value="" placeholder={s.hasGoogleClientSecret ? 'Gespeichert' : ''} onSave={(v) => void save({ googleClientSecret: v.trim() || null })} /></Field>
      </details>
      {dialog?.kind === 'new' && <Dialog title="Konto hinzufügen" onClose={close}><AccountWizard onDone={close} /></Dialog>}
      {dialog?.kind === 'edit' && <Dialog title="Verbindung" onClose={close}><AccountWizard account={dialog.account!} onDone={close} /></Dialog>}
      {dialog?.kind === 'profile' && <Profile account={dialog.account!} onClose={close} />}
      {dialog?.kind === 'away' && <AutoReplyForm account={dialog.account!} onClose={close} />}
    </>
  );
}
function Profile({ account, onClose }: { account: Account; onClose: () => void }) {
  const ui = useUi();
  const [name, setName] = useState(account.name);
  const editor = useEditor({ extensions: [StarterKit], content: account.signature, editorProps: { attributes: { class: 'prose boxed', 'aria-label': 'Signatur' } } });
  return (
    <Dialog title="Name und Signatur" onClose={onClose} footer={<Button kind="main" onClick={async () => { if (await ui.attempt(api('PATCH', `/accounts/${account.id}`, { name: name.trim(), signature: editor?.isEmpty ? '' : editor?.getHTML() ?? '' }), 'Gespeichert')) { refresh('boot'); onClose(); } }}>Speichern</Button>}>
      <Field label="Name"><input value={name} onChange={(e) => setName(e.target.value)} /></Field>
      <div className="field"><span>Signatur</span><EditorContent editor={editor} /></div>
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
      <section>
        <Check label="Antworten von einer KI vorbereiten lassen" checked={s.aiEnabled} onChange={(aiEnabled) => void save({ aiEnabled })}
          hint={`Dafür gehen neue Mails, der bisherige Verlauf und passende Auszüge aus deinem Wissen an ${s.aiProvider === 'chatgpt' ? 'OpenAI' : 'Anthropic'}. Gesendet wird nie etwas ohne dich.`} />
        <Check label="Schon beim Eintreffen einer Mail" hint="Sonst entsteht ein Entwurf erst auf Knopfdruck." checked={s.aiAuto} disabled={!s.aiEnabled} onChange={(aiAuto) => void save({ aiAuto })} />
        {s.aiEnabled && data?.pauseReason && <p className="notice">Pausiert: {data.pauseReason}</p>}
        {s.aiEnabled && active && active.state !== 'connected' && !data?.pauseReason && <p className="notice">Noch nicht bei {NAMES[s.aiProvider]} angemeldet.</p>}
      </section>
      <section className="providers">{(['chatgpt', 'claude'] as const).map((p) => <Provider key={p} id={p} c={data?.connections.find((c) => c.provider === p)} chosen={s.aiProvider === p} onChoose={() => void save({ aiProvider: p })} />)}</section>
      <section><h2>So schreibt die KI</h2>
        <Field label="Über dich" hint="Rolle, Firma, Zuständigkeiten"><Saved area={3} value={s.aiAboutMe} onSave={(aiAboutMe) => void save({ aiAboutMe })} /></Field>
        <Field label="Stil und Regeln" hint="z. B. „Kunden immer siezen. Keine Zusagen zu Preisen.“"><Saved area={3} value={s.aiStyle} onSave={(aiStyle) => void save({ aiStyle })} /></Field>
        <Check label="Freie Zeiten aus dem Kalender berücksichtigen" hint="Übertragen werden nur belegte Zeiträume, keine Titel." checked={s.aiCalendarContext} onChange={(aiCalendarContext) => void save({ aiCalendarContext })} />
      </section>
      <section><h2>Grenzen</h2>
        <Field label="Nie an die KI geben" hint="Adressen oder ganze Domains, eine je Zeile, z. B. @kanzlei.de"><Saved area={3} value={s.aiExcluded.join('\n')} onSave={(v) => void save({ aiExcluded: v.split(/[\n,;]/).map((x) => x.trim()).filter(Boolean) })} /></Field>
        <Field label="Automatische Entwürfe pro Tag, höchstens"><Saved type="number" value={String(s.aiDailyLimit)} onSave={(v) => void save({ aiDailyLimit: Math.max(0, Math.round(Number(v)) || 0) })} /></Field>
      </section>
      <section><h2>Wissensquellen</h2>
        <p>Dokumente auf diesem Computer verwaltest du unter <button type="button" className="text-btn" onClick={() => go('wissen')}>Wissen</button>. Dazu kommen hier angebundene Dienste. Die KI darf nur Werkzeuge benutzen, die du einzeln freigibst.</p>
        <McpServers />
        {s.aiProvider === 'claude' && active?.state === 'connected' && <Connectors />}
      </section>
    </>
  );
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
    if (state === 'missing') ui.toast('Claude Code wurde noch nicht gefunden. Ist die Installation schon fertig?', { error: true });
    else if (state === 'disconnected') await login();
    refresh('ai');
  };
  const logout = async () => {
    if (id === 'claude' && !confirm('Das meldet Claude Code auf diesem Computer ab, auch für andere Programme. Fortfahren?')) return;
    await ui.attempt(api('POST', `/ai/${id}/logout`), 'Abgemeldet'); refresh('ai');
  };
  const models = c?.models ?? [];
  const Model = ({ label, k, auto }: { label: string; k: 'chatgptModel' | 'claudeModel' | 'claudeTriageModel'; auto?: string }) => <Field label={label}><select value={s[k]} onChange={(e) => void save({ [k]: e.target.value })}>{auto && <option value="">{auto}</option>}{s[k] && !models.some((m) => m.id === s[k]) && <option value={s[k]}>{s[k]}</option>}{models.map((m) => <option key={m.id} value={m.id}>{m.name}</option>)}</select></Field>;
  return (
    <div className={`provider${chosen ? ' chosen' : ''}`}>
      <label className="check"><input type="radio" name="provider" checked={chosen} onChange={onChoose} /><span><b>{NAMES[id]}</b></span></label>
      {!c ? <p className="soft">Status wird geprüft …</p> : c.state === 'connected' ? <>
        <p>Angemeldet{c.account && <> als <b>{c.account}</b></>}{c.plan && ` (${c.plan})`}</p>
        {id === 'chatgpt' ? <Model label="Modell" k="chatgptModel" auto="Automatisch" /> : <><Model label="Modell für Entwürfe" k="claudeModel" /><Model label="Modell zum Vorsortieren" k="claudeTriageModel" /></>}
        {id === 'chatgpt' && <p>Entwürfe nutzen deinen ChatGPT-Plan. <a href="https://chatgpt.com/settings/usage" target="_blank" rel="noreferrer">Nutzung verwalten</a></p>}
        <Button disabled={boot.demo} onClick={() => void logout()}>Abmelden</Button>
      </> : c.state === 'missing' ? <>
        <p>Claude läuft über das Programm Claude Code von Anthropic. Es fehlt auf diesem Computer noch. Einmal einrichten, ohne Administratorrechte:</p>
        <ol className="steps">
          <li>{WINDOWS ? 'Im Startmenü „PowerShell“ öffnen' : 'Das Programm „Terminal“ öffnen'}</li>
          <li>Diesen Befehl einfügen und mit Enter starten:<span className="command"><code>{INSTALL_CLAUDE}</code><IconButton label="Befehl kopieren" onClick={() => void ui.attempt(navigator.clipboard.writeText(INSTALL_CLAUDE), 'Befehl kopiert')}><Copy size={15} /></IconButton></span></li>
          <li>Warten, bis die Installation fertig ist, dann hier weiter</li>
        </ol>
        <Button kind={chosen ? 'main' : 'plain'} onClick={() => void check()}>Fertig, weiter zur Anmeldung</Button>
        <p><a href="https://code.claude.com/docs/en/setup" target="_blank" rel="noreferrer">Anleitung von Anthropic</a></p>
      </> : c.state === 'connecting' ? <><p>Bitte im Browser anmelden …</p><Button onClick={() => void login()}>Noch einmal öffnen</Button></> : <>
        <p>{id === 'chatgpt' ? 'Mit deinem ChatGPT-Konto, ohne API-Schlüssel. Nötig ist ein Plan wie Go, Plus, Pro oder Business; Entwürfe zählen zu dessen Nutzung.' : 'Mit deinem Claude-Konto über Claude Code, ohne API-Schlüssel. Entwürfe zählen zur Nutzung deines Plans.'}</p>
        <Button kind={chosen ? 'main' : 'plain'} disabled={boot.demo} onClick={() => void login()}>{id === 'chatgpt' ? 'Weiter mit ChatGPT' : 'In Claude Code anmelden'}</Button>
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
  const load = async (id: string) => { const t = await ui.attempt(api<McpToolInfo[]>('GET', `/ai/mcp/${id}/tools`)); if (t) setTools((x) => ({ ...x, [id]: t })); };
  const store = async () => {
    const e = edit!, server = { id: e.id, label: e.label.trim() || new URL(e.url).hostname, url: e.url.trim(), enabled: true, allowedTools: list.find((m) => m.id === e.id)?.allowedTools ?? [] };
    if (await save({ mcpServers: e.isNew ? [...list.map(plain), server] : list.map((m) => (m.id === e.id ? server : plain(m))), ...(e.token ? { mcpTokens: { [e.id]: e.token.trim() } } : {}) })) { setEdit(null); void load(e.id); }
  };
  return (
    <>
      {list.map((m) => (
        <div key={m.id} className="mcp"><div className="mcp-head"><Check label={m.label} hint={m.url} checked={m.enabled} onChange={(enabled) => void put(m.id, { enabled })} />
          <Button onClick={() => setEdit({ id: m.id, label: m.label, url: m.url, token: '', isNew: false })}>Bearbeiten</Button><IconButton label={`${m.label} entfernen`} onClick={() => { if (confirm(`${m.label} entfernen?`)) void save({ mcpServers: list.filter((x) => x.id !== m.id).map(plain) }); }}><Trash2 size={16} /></IconButton></div>
          {tools[m.id] ? <ToolList tools={tools[m.id]!.map((t) => ({ id: t.name, name: t.name, hint: t.description, readOnly: t.readOnly }))} allowed={m.allowedTools} onChange={(allowedTools) => void put(m.id, { allowedTools })} />
            : <button type="button" className="text-btn" onClick={() => void load(m.id)}>{m.allowedTools.length ? `${m.allowedTools.length} Werkzeuge freigegeben` : 'Werkzeuge freigeben'}</button>}</div>
      ))}
      <Button icon={<Plus size={16} />} onClick={() => setEdit({ id: Math.random().toString(36).slice(2, 10), label: '', url: '', token: '', isNew: true })}>MCP-Server verbinden</Button>
      {edit && <Dialog title="MCP-Server" onClose={() => setEdit(null)} footer={<Button kind="main" disabled={!URL.canParse(edit.url)} onClick={() => void store()}>Speichern</Button>}>
        <Field label="Name"><input autoFocus value={edit.label} onChange={(e) => setEdit({ ...edit, label: e.target.value })} placeholder="z. B. Firmen-Wiki" /></Field>
        <Field label="Adresse"><input type="url" value={edit.url} onChange={(e) => setEdit({ ...edit, url: e.target.value })} placeholder="https://mcp.beispiel.de/mcp" /></Field>
        <Field label="Zugriffstoken" hint="Nur wenn der Server eines verlangt"><input type="password" autoComplete="off" value={edit.token} onChange={(e) => setEdit({ ...edit, token: e.target.value })} /></Field></Dialog>}
    </>
  );
}
function ToolList({ tools, allowed, onChange }: { tools: { id: string; name: string; hint?: string; readOnly?: boolean }[]; allowed: string[]; onChange: (v: string[]) => void }) {
  if (!tools.length) return <p className="soft">Dieser Dienst bietet keine Werkzeuge an.</p>;
  return <><p className="soft">Gib nur Werkzeuge frei, die lesen oder suchen. Eine Mail könnte sonst versuchen, über die KI etwas zu verändern.</p><div className="tools">{tools.map((t) => <Check key={t.id} label={`${t.name}${t.readOnly ? ' (nur lesend)' : ''}`} hint={t.hint?.slice(0, 160)} checked={allowed.includes(t.id)} onChange={(on) => onChange(on ? [...allowed, t.id] : allowed.filter((x) => x !== t.id))} />)}</div></>;
}
function Connectors() {
  const { boot } = useApp();
  const save = useSave();
  const ui = useUi();
  const [tools, setTools] = useState<ConnectorTool[] | null>(null);
  const [busy, setBusy] = useState(false);
  const allowed = boot.settings.claudeTools;
  const load = async () => { setBusy(true); const t = await ui.attempt(api<ConnectorTool[]>('GET', '/ai/connector-tools')); setBusy(false); if (t) setTools(t); };
  return <div className="mcp"><b>Connectors aus deinem Claude-Konto</b>
    {tools ? tools.length ? <ToolList tools={tools.map((t) => ({ id: t.name, name: `${t.connector}: ${t.tool}` }))} allowed={allowed} onChange={(claudeTools) => void save({ claudeTools })} /> : <p className="soft">In deinem Claude-Konto sind keine Connectors verbunden.</p>
      : <button type="button" className="text-btn" disabled={busy} onClick={() => void load()}>{busy ? 'Wird geladen …' : allowed.length ? `${allowed.length} Werkzeuge freigegeben` : 'Connectors anzeigen'}</button>}</div>;
}

// ---- rules ----
type Draft = Omit<Rule, 'id'>;
const FIELDS: [RuleCondition['field'], string][] = [['from', 'Absender enthält'], ['to', 'Empfänger enthält'], ['subject', 'Betreff enthält'], ['body', 'Text enthält'], ['attachment', 'hat eine Anlage']];
const ACTIONS: [RuleAction['type'], string][] = [['move', 'In Ordner verschieben'], ['category', 'Kategorie zuweisen'], ['markRead', 'Als gelesen kennzeichnen'], ['flag', 'Markieren'], ['delete', 'Löschen'], ['noAi', 'Nicht an die KI geben']];
function Rules() {
  const { boot } = useApp();
  const ui = useUi();
  const rules = useGet<Rule[]>('rules', '/rules').data ?? [];
  const [edit, setEdit] = useState<{ at: number; rule: Draft } | null>(null);
  const strip = ({ id: _id, ...r }: Rule): Draft => r;
  const store = async (list: Draft[]) => { const ok = await ui.attempt(api('PUT', '/rules', list)); refresh('rules'); return !!ok; };
  const swap = (i: number, by: number) => { const l = rules.map(strip); [l[i], l[i + by]] = [l[i + by]!, l[i]!]; void store(l); };
  const describe = (r: Rule) => `${r.conditions.map((c) => `${FIELDS.find(([k]) => k === c.field)![1]}${c.field === 'attachment' ? '' : ` „${c.value}“`}`).join(r.match === 'all' ? ' und ' : ' oder ')}: ${r.actions.map((a) => `${ACTIONS.find(([k]) => k === a.type)![1]}${a.value ? ` (${a.value})` : ''}`).join(', ')}`;
  const e = edit?.rule, set = (p: Partial<Draft>) => setEdit((x) => x && { ...x, rule: { ...x.rule, ...p } });
  const complete = !!e && e.conditions.length > 0 && e.actions.length > 0 && e.conditions.every((c) => c.field === 'attachment' || c.value.trim()) && e.actions.every((a) => !['move', 'category'].includes(a.type) || a.value);
  return (
    <>
      <p className="lead">Regeln laufen von oben nach unten über jede neue Mail im Posteingang.</p>
      <ul className="items">{rules.map((r, i) => <li key={r.id}><input type="checkbox" aria-label={`${r.name} aktiv`} checked={r.enabled} onChange={(x) => void store(rules.map((y) => ({ ...strip(y), enabled: y.id === r.id ? x.target.checked : y.enabled })))} /><div><b>{r.name}</b><small>{describe(r)}</small></div>
        <IconButton label="Nach oben" disabled={!i} onClick={() => swap(i, -1)}><ArrowUp size={16} /></IconButton><IconButton label="Nach unten" disabled={i === rules.length - 1} onClick={() => swap(i, 1)}><ArrowDown size={16} /></IconButton>
        <Button onClick={() => setEdit({ at: i, rule: strip(r) })}>Bearbeiten</Button><IconButton label={`${r.name} löschen`} onClick={() => { if (confirm(`Regel „${r.name}“ löschen?`)) void store(rules.filter((x) => x.id !== r.id).map(strip)); }}><Trash2 size={16} /></IconButton></li>)}</ul>
      <div className="buttons"><Button kind="main" icon={<Plus size={16} />} onClick={() => setEdit({ at: rules.length, rule: { name: '', enabled: true, match: 'all', conditions: [{ field: 'from', value: '' }], actions: [{ type: 'move', value: '' }], stop: false } })}>Neue Regel</Button>
        {rules.some((r) => r.enabled) && <Button onClick={async () => { const r = await ui.attempt(api<{ checked: number }>('POST', '/rules/run')); if (r) ui.toast(`Regeln auf ${r.checked} Nachrichten angewendet`); }}>Jetzt auf den Posteingang anwenden</Button>}</div>
      {e && <Dialog title="Regel" wide onClose={() => setEdit(null)} footer={<Button kind="main" disabled={!complete} onClick={async () => { const l = rules.map(strip); l[edit.at] = { ...e, name: e.name.trim() || 'Regel' }; if (await store(l)) setEdit(null); }}>Speichern</Button>}>
        <Field label="Name"><input autoFocus value={e.name} onChange={(x) => set({ name: x.target.value })} /></Field>
        <h3>Wenn <select aria-label="Verknüpfung" value={e.match} onChange={(x) => set({ match: x.target.value as Rule['match'] })}><option value="all">alles zutrifft</option><option value="any">eines zutrifft</option></select></h3>
        {e.conditions.map((c, i) => { const put = (p: Partial<RuleCondition>) => set({ conditions: e.conditions.map((x, j) => (j === i ? { ...x, ...p } : x)) }); return <div key={i} className="rule-line"><select aria-label="Bedingung" value={c.field} onChange={(x) => put({ field: x.target.value as RuleCondition['field'] })}>{FIELDS.map(([k, l]) => <option key={k} value={k}>{l}</option>)}</select>{c.field !== 'attachment' && <input aria-label="Suchtext" value={c.value} onChange={(x) => put({ value: x.target.value })} />}<IconButton label="Bedingung entfernen" onClick={() => set({ conditions: e.conditions.filter((_, j) => j !== i) })}><Trash2 size={15} /></IconButton></div>; })}
        <Button onClick={() => set({ conditions: [...e.conditions, { field: 'subject', value: '' }] })}>Bedingung hinzufügen</Button>
        <h3>Dann</h3>
        {e.actions.map((a, i) => { const put = (p: Partial<RuleAction>) => set({ actions: e.actions.map((x, j) => (j === i ? { ...x, ...p } : x)) }); return <div key={i} className="rule-line"><select aria-label="Aktion" value={a.type} onChange={(x) => put({ type: x.target.value as RuleAction['type'], value: '' })}>{ACTIONS.map(([k, l]) => <option key={k} value={k}>{l}</option>)}</select>
          {a.type === 'move' && <select aria-label="Ordner" value={a.value} onChange={(x) => put({ value: x.target.value })}><option value="">Ordner wählen</option>{[...new Set(boot.accounts.flatMap((acc) => folderTree(boot.folders, acc.id).map(({ folder }) => folder.path)))].map((p) => <option key={p}>{p}</option>)}</select>}
          {a.type === 'category' && <select aria-label="Kategorie" value={a.value} onChange={(x) => put({ value: x.target.value })}><option value="">Kategorie wählen</option>{boot.categories.map((c) => <option key={c.id}>{c.name}</option>)}</select>}
          <IconButton label="Aktion entfernen" onClick={() => set({ actions: e.actions.filter((_, j) => j !== i) })}><Trash2 size={15} /></IconButton></div>; })}
        <Button onClick={() => set({ actions: [...e.actions, { type: 'markRead', value: '' }] })}>Aktion hinzufügen</Button>
        <Check label="Danach keine weiteren Regeln anwenden" checked={e.stop} onChange={(stop) => set({ stop })} /></Dialog>}
    </>
  );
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
      <ul className="items">{boot.categories.map((c) => <li key={c.id}><input type="color" aria-label={`Farbe von ${c.name}`} value={c.color} onChange={(e) => void put(c.id, c.name, e.target.value)} /><div><Saved value={c.name} onSave={(n) => { if (n.trim()) void put(c.id, n, c.color); }} /></div><IconButton label={`${c.name} löschen`} onClick={() => { if (confirm(`Kategorie „${c.name}“ löschen?`)) void ui.attempt(api('DELETE', `/categories/${c.id}`)).then(() => refresh('boot')); }}><Trash2 size={16} /></IconButton></li>)}</ul>
      <form className="quick" onSubmit={async (e) => { e.preventDefault(); if (name.trim() && await put(null, name, color)) setName(''); }}><input type="color" aria-label="Farbe" value={color} onChange={(e) => setColor(e.target.value)} /><input value={name} placeholder="Neue Kategorie" aria-label="Neue Kategorie" onChange={(e) => setName(e.target.value)} /><Button type="submit" kind="main" disabled={!name.trim()}>Hinzufügen</Button></form>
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
    <section className="updates">
      <h2>Updates</h2>
      <p role="status">{{
        unknown: `Installiert ist ChatLook ${boot.version}.`, checking: 'Es wird nach Updates gesucht …', current: `ChatLook ${boot.version} ist die neueste Version.`,
        available: `ChatLook ${u.version} ist da. Installiert ist ${boot.version}.`, downloading: `ChatLook ${u.version} wird geladen: ${u.progress} %`,
        ready: `ChatLook ${u.version} ist geladen und geprüft.`, installing: 'ChatLook wird aktualisiert und startet gleich neu …',
      }[u.state]}{u.state === 'current' && u.checkedAt && <span className="soft"> Zuletzt geprüft: {when(u.checkedAt)}</span>}</p>
      {u.state === 'downloading' && <progress value={u.progress} max={100} aria-label="Fortschritt" />}
      {u.error && <p className="notice">{u.error}</p>}
      {u.state === 'available' && u.manual && <p className="notice">{u.manual}</p>}
      <div className="row-actions">
        {(u.state === 'unknown' || u.state === 'current') && <Button onClick={() => void post('check')}>Nach Updates suchen</Button>}
        {u.state === 'available' && !u.manual && <Button kind="main" onClick={() => void post('download')}>Update laden</Button>}
        {u.state === 'ready' && <Button kind="main" onClick={() => void post('install')}>Neu starten und aktualisieren</Button>}
        {u.url && <a href={u.url} target="_blank" rel="noreferrer">{u.manual ? 'Von GitHub herunterladen' : 'Was ist neu?'}</a>}
      </div>
      {(u.needsKey || s.hasGithubToken) && (
        <Field label="GitHub-Zugriffsschlüssel" hint="Nur nötig, solange das Projekt auf GitHub privat ist. Es genügt ein Schlüssel für dieses eine Repository mit Leserecht auf „Contents“.">
          <Saved type="password" value="" placeholder={s.hasGithubToken ? 'Gespeichert' : ''} onSave={(v) => void save({ githubToken: v.trim() || null }).then((saved) => { if (saved) void post('check'); })} />
        </Field>
      )}
      {s.hasGithubToken && <Button onClick={() => void save({ githubToken: null }, 'Schlüssel entfernt')}>Schlüssel entfernen</Button>}
      <Check label="Einmal am Tag nach Updates suchen" hint="Fragt bei GitHub nach der neuesten Version. Geladen wird erst, wenn du es willst." checked={s.updateCheck} onChange={(updateCheck) => void save({ updateCheck })} />
    </section>
  );
}
function General() {
  const { boot } = useApp();
  const save = useSave();
  const s = boot.settings;
  const [permission, setPermission] = useState('Notification' in window ? Notification.permission : 'denied');
  return (
    <>
      <Field label="Darstellung"><select value={s.theme} onChange={(e) => void save({ theme: e.target.value as Settings['theme'] })}><option value="system">Wie das System</option><option value="light">Hell</option><option value="dark">Dunkel</option></select></Field>
      <Field label="Senden rückgängig machen"><select value={s.undoSeconds} onChange={(e) => void save({ undoSeconds: Number(e.target.value) })}>{[0, 5, 10, 20, 30].map((n) => <option key={n} value={n}>{n ? `${n} Sekunden lang` : 'Aus'}</option>)}</select></Field>
      <Field label="Mails abrufen" hint="Gilt für neu eingerichtete Konten; ältere Mails bleiben auf dem Server."><select value={s.syncDays} onChange={(e) => void save({ syncDays: Number(e.target.value) })}>{[[30, 'Letzter Monat'], [90, 'Letzte 3 Monate'], [365, 'Letztes Jahr'], [1095, 'Letzte 3 Jahre'], [36500, 'Alle']].map(([v, l]) => <option key={v} value={v}>{l}</option>)}</select></Field>
      <Check label="Externe Bilder immer laden" hint="Absender erkennen daran, wann du eine Mail öffnest." checked={s.loadRemoteImages} onChange={(loadRemoteImages) => void save({ loadRemoteImages })} />
      {permission === 'granted' ? <p className="soft">Benachrichtigungen sind eingeschaltet.</p> : permission === 'denied' ? <p className="soft">Benachrichtigungen sind im System oder Browser gesperrt.</p> : <Button onClick={() => void Notification.requestPermission().then(setPermission)}>Benachrichtigungen einschalten</Button>}
      <Updates />
      <section><h2>Tastenkürzel</h2><dl className="keys">{[['Strg+N', 'Neue E-Mail'], ['Strg+R', 'Antworten'], ['Strg+Umschalt+R', 'Allen antworten'], ['Strg+Umschalt+F', 'Weiterleiten'], ['Strg+Enter', 'Senden'], ['Strg+F oder /', 'Suchen'], ['↑ ↓', 'Vorige oder nächste Mail'], ['E', 'Archivieren'], ['Entf', 'Löschen'], ['M', 'Markieren'], ['U', 'Als ungelesen kennzeichnen']].map(([k, l]) => <div key={k}><dt><kbd>{k}</kbd></dt><dd>{l}</dd></div>)}</dl></section>
    </>
  );
}
