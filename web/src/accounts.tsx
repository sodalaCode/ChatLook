import { Languages, Sparkles } from 'lucide-react';
import { useEffect, useRef, useState, type CSSProperties } from 'react';
import { LANGUAGES, t } from '../../shared/i18n.ts';
import type { Account, AccountDefaults, AutoReply, DavConfig, Settings } from '../../shared/types.ts';
import { api, isoLocal, refresh, useGet } from './api.ts';
import { useApp } from './app.tsx';
import { Button, Check, Dialog, Field, useUi } from './ui.tsx';

/** Signing in happens in the browser; this waits for its outcome. */
function useLogin(onDone: () => void) {
  const ui = useUi();
  const [login, setLogin] = useState<{ state: string; url: string } | null>(null);
  useEffect(() => {
    if (!login) return;
    const timer = setInterval(() => void api<{ status: string; error: string | null }>('GET', `/oauth/status?state=${encodeURIComponent(login.state)}`).then((s) => {
      if (s.status === 'waiting') return;
      setLogin(null);
      if (s.status === 'done') { refresh('boot'); ui.toast(t('Account connected')); onDone(); } else ui.toast(s.error ?? t('Signing in failed.'), { error: true });
    }, () => {}), 1200);
    return () => clearInterval(timer);
  }, [login, onDone, ui]);
  const start = async (body: { vendor: 'microsoft' | 'google'; email: string; accountId: number | null; shared?: string }) => {
    const r = await ui.attempt(api<{ state: string; url: string }>('POST', '/oauth/start', body));
    if (r) setLogin(r);
  };
  const waiting = login && <div className="wizard"><p>{t('Sign in in the browser window. ChatLook then continues by itself.')}</p><p><a href={login.url} target="_blank" rel="noreferrer">{t('The window did not open? Open it here')}</a></p><Button onClick={() => setLogin(null)}>{t('Cancel')}</Button></div>;
  return { start, waiting };
}

type Form = Omit<AccountDefaults, 'kind' | 'auth'> & { id: number | null; kind: 'imap' | 'ews'; name: string; signature: string; password: string; username: string; ewsUrl: string };
const VENDORS = { microsoft: 'Microsoft', google: 'Google' };
const base = { signature: '', password: '', username: '', ewsUrl: '', name: '' };

export function LanguageSelect() {
  const { boot } = useApp();
  const ui = useUi();
  const choose = async (language: string) => { await ui.attempt(api<Settings>('PATCH', '/settings', { language })); refresh('boot', 'ai'); };
  return <select value={boot.settings.language} onChange={(e) => void choose(e.target.value)}><option value="system">{t('Same as the system')}</option>{Object.entries(LANGUAGES).map(([k, l]) => <option key={k} value={k} lang={k}>{l}</option>)}</select>;
}

export function Welcome() {
  const { go } = useApp();
  return (
    <main className="welcome">
      <div className="welcome-form">
      <img src="/icon.svg" alt="" width={60} height={60} />
      <h1>{t('Welcome to ChatLook')}</h1>
      <p>{t('Connect your mailbox first. Then you can sign in to ChatGPT or Claude, so that replies are ready when you open a message.')}</p>
      <AccountWizard onDone={() => go('mail')} />
      <button type="button" className="text-btn" onClick={() => go('settings', 'ai')}>{t('Set up the AI first')}</button>
      {/* The icon is for people who cannot read the language ChatLook has started in. */}
      <label className="language" title={t('Language')}><Languages size={18} role="img" aria-label={t('Language')} /><LanguageSelect /></label>
      </div>
      <Scene />
    </main>
  );
}

/** What ChatLook does, without words: a message arrives and its reply is already being written. */
function Scene() {
  const lines = (...widths: number[]) => widths.map((w, i) => <i key={i} style={{ '--w': `${w}%`, '--n': i } as CSSProperties} />);
  return (
    <div className="scene" aria-hidden>
      <div className="scene-list">{[4, 5, 2, 3].map((c, i) => <div key={i}><em style={{ background: `var(--cal-${c})` }} /><span>{lines(46, 88 - i * 9)}</span></div>)}</div>
      <div className="scene-mail"><b />{lines(94, 88, 97, 62)}</div>
      <div className="scene-draft"><Sparkles size={20} />{lines(38, 92, 84, 95, 56)}<u /></div>
    </div>
  );
}

/** Address first; server settings are only shown when they are needed. */
export function AccountWizard({ onDone, account }: { onDone: () => void; account?: Account }) {
  const { boot, go } = useApp();
  const ui = useUi();
  const [email, setEmail] = useState(account?.email ?? '');
  const [found, setFound] = useState<AccountDefaults | null>(null);
  const [f, setF] = useState<Form | null>(account && (account.kind === 'imap' || account.kind === 'ews') ? { ...account, ...base, id: account.id, kind: account.kind, name: account.name, signature: account.signature, username: account.username, ewsUrl: account.ewsUrl, label: '', hint: '' } : null);
  const [advanced, setAdvanced] = useState(!!account);
  const [busy, setBusy] = useState(false);
  const login = useLogin(onDone);
  const oauth = !!account && (account.auth === 'microsoft' || account.auth === 'google');

  const manual = (d: AccountDefaults, kind: 'imap' | 'ews') => { setFound(d); setF({ ...base, ...d, id: null, kind, username: d.username ?? '' }); setAdvanced(!!d.guessed || kind === 'ews'); };
  const next = async () => {
    setBusy(true);
    const d = await ui.attempt(api<AccountDefaults>('GET', `/accounts/discover?email=${encodeURIComponent(email.trim())}`));
    setBusy(false);
    if (!d) return;
    if (d.auth === 'password') manual(d, 'imap'); else setFound(d);
  };
  const save = async () => {
    if (!f) return;
    setBusy(true);
    const { id, label: _l, hint: _h, guessed: _g, ...rest } = f;
    const body = { kind: rest.kind, email: rest.email.trim(), name: rest.name.trim(), signature: rest.signature, password: rest.password || null, username: rest.username.trim(), ewsUrl: rest.ewsUrl.trim(), imapHost: rest.imapHost.trim(), imapPort: rest.imapPort, imapSecure: rest.imapSecure, smtpHost: rest.smtpHost.trim(), smtpPort: rest.smtpPort, smtpSecure: rest.smtpSecure };
    const ok = await ui.attempt(api(id ? 'PUT' : 'POST', `/accounts${id ? `/${id}` : ''}`, body), t('Account connected'));
    setBusy(false);
    if (ok) { refresh('boot'); onDone(); }
  };
  const vendor = oauth ? account.auth as 'microsoft' | 'google' : found?.auth === 'microsoft' || found?.auth === 'google' ? found.auth : null;
  const hasClient = vendor === 'microsoft' ? boot.settings.microsoftClientId : boot.settings.googleClientId;

  if (login.waiting) return login.waiting;
  if (vendor && !f) return (
    <div className="wizard">
      <p><b>{email}</b> {account ? '' : t('is hosted by {provider}.', { provider: found!.label })}</p>
      {hasClient ? <Button kind="main" onClick={() => void login.start({ vendor, email: email.trim(), accountId: account?.id ?? null })}>{t('Sign in with {vendor}', { vendor: VENDORS[vendor] })}</Button>
        : <p className="notice">{t('To sign in with {vendor}, ChatLook needs an app registration once. Enter its client ID under Settings › Accounts.', { vendor: VENDORS[vendor] })} <button type="button" onClick={() => go('settings', 'accounts')}>{t('Go there')}</button></p>}
      {!account && <div className="buttons">{vendor === 'google' && <Button onClick={() => manual(found!, 'imap')}>{t('Use an app password')}</Button>}{vendor === 'microsoft' && <Button onClick={() => manual(found!, 'ews')}>{t('My own Exchange server')}</Button>}<Button kind="quiet" onClick={() => setFound(null)}>{t('Back')}</Button></div>}
    </div>
  );
  if (!f) return (
    <form className="wizard" onSubmit={(e) => { e.preventDefault(); void next(); }}>
      <Field label={t('Your email address')}><input type="email" autoFocus required value={email} onChange={(e) => setEmail(e.target.value)} placeholder="name@example.com" autoComplete="email" /></Field>
      <Button type="submit" kind="main" disabled={busy || !email.includes('@')}>{busy ? t('Looking up the provider …') : t('Continue')}</Button>
    </form>
  );
  const set = (p: Partial<Form>) => setF({ ...f, ...p });
  const port = (label: string, host: 'imapHost' | 'smtpHost', p: 'imapPort' | 'smtpPort', secure: 'imapSecure' | 'smtpSecure', std: [number, number]) => (
    <div className="server"><Field label={label}><input value={f[host]} onChange={(e) => set({ [host]: e.target.value })} /></Field><Field label={t('Port')}><input type="number" value={f[p]} onChange={(e) => set({ [p]: Number(e.target.value) })} /></Field>
      <Field label={t('Encryption')}><select value={f[secure] ? 'tls' : 'starttls'} onChange={(e) => set({ [secure]: e.target.value === 'tls', [p]: e.target.value === 'tls' ? std[0] : std[1] })}><option value="tls">SSL/TLS</option><option value="starttls">STARTTLS</option></select></Field></div>);
  return (
    <form className="wizard" onSubmit={(e) => { e.preventDefault(); void save(); }}>
      {!f.id && <div className="segments"><button type="button" aria-pressed={f.kind === 'imap'} onClick={() => set({ kind: 'imap' })}>IMAP</button><button type="button" aria-pressed={f.kind === 'ews'} onClick={() => { set({ kind: 'ews' }); setAdvanced(true); }}>{t('Exchange server')}</button></div>}
      {f.kind === 'imap' && f.hint && <p className="notice">{f.hint}</p>}
      <Field label={t('Your name')}><input value={f.name} onChange={(e) => set({ name: e.target.value })} placeholder={t('As recipients will see it')} autoComplete="name" /></Field>
      <Field label={t('Email address')}><input type="email" required value={f.email} onChange={(e) => set({ email: e.target.value })} /></Field>
      <Field label={t('Password')} hint={t('Stored encrypted on this computer.')}><input type="password" autoFocus required={!f.id} placeholder={f.id ? t('Unchanged') : ''} value={f.password} onChange={(e) => set({ password: e.target.value })} autoComplete="off" /></Field>
      {!advanced ? <button type="button" className="text-btn" onClick={() => setAdvanced(true)}>{t('Server settings')}</button> : <>
        <Field label={t('User name')} hint={f.kind === 'ews' ? t('Often COMPANY\\name or the email address') : t('Leave empty if it is the same as the email address')}><input value={f.username} onChange={(e) => set({ username: e.target.value })} autoComplete="off" /></Field>
        {f.kind === 'ews' ? <Field label={t('EWS address')} hint={t('Leave empty to let ChatLook find the server through Autodiscover.')}><input value={f.ewsUrl} onChange={(e) => set({ ewsUrl: e.target.value })} placeholder="https://mail.example.com/EWS/Exchange.asmx" /></Field>
          : <>{port(t('Incoming mail (IMAP)'), 'imapHost', 'imapPort', 'imapSecure', [993, 143])}{port(t('Outgoing mail (SMTP)'), 'smtpHost', 'smtpPort', 'smtpSecure', [465, 587])}</>}</>}
      <div className="buttons"><Button type="submit" kind="main" disabled={busy}>{busy ? t('Checking the connection …') : t('Connect')}</Button>{!account && <Button kind="quiet" onClick={() => { setF(null); setFound(null); }}>{t('Back')}</Button>}</div>
    </form>
  );
}

/** A mailbox of a colleague or a team, e.g. info@, opened with the sign-in of an existing account. */
export function SharedMailbox({ account, onClose }: { account: Account; onClose: () => void }) {
  const ui = useUi();
  const login = useLogin(onClose);
  const [email, setEmail] = useState(''), [name, setName] = useState(''), [busy, setBusy] = useState(false);
  const add = async () => {
    if (account.kind === 'graph') return login.start({ vendor: 'microsoft', email: account.email, accountId: null, shared: email.trim() });
    setBusy(true);
    const ok = await ui.attempt(api('POST', `/accounts/${account.id}/shared`, { email: email.trim(), name: name.trim() }), t('Account connected'));
    setBusy(false);
    if (ok) { refresh('boot'); onClose(); }
  };
  return (
    <Dialog title={t('Add shared mailbox')} onClose={onClose}>{login.waiting ?? (
      <form className="wizard" onSubmit={(e) => { e.preventDefault(); void add(); }}>
        <p>{t('For a mailbox that others have opened to {email}, such as a team address.', { email: account.email })}</p>
        <Field label={t('Address of the shared mailbox')}><input type="email" required autoFocus value={email} onChange={(e) => setEmail(e.target.value)} placeholder="info@example.com" /></Field>
        {account.kind === 'graph' ? <p className="soft">{t('Microsoft asks for your consent once more, because this needs further permissions. Sign in as yourself, not as the shared mailbox.')}</p>
          : <Field label={t('Sender name')}><input value={name} onChange={(e) => setName(e.target.value)} placeholder={t('As recipients will see it')} /></Field>}
        <div className="buttons"><Button type="submit" kind="main" disabled={busy || !email.includes('@')}>{busy ? t('Checking the connection …') : account.kind === 'graph' ? t('Sign in with {vendor}', { vendor: 'Microsoft' }) : t('Connect')}</Button></div>
      </form>)}
    </Dialog>
  );
}

/** Calendar and address book of an IMAP account. */
export function DavForm({ account, onClose }: { account: Account; onClose: () => void }) {
  const ui = useUi();
  const { data } = useGet<DavConfig>(`dav${account.id}`, `/accounts/${account.id}/dav`);
  const [edited, setEdited] = useState<Partial<DavConfig>>({}), [password, setPassword] = useState(''), [busy, setBusy] = useState(false);
  const v = data && { ...data, ...edited };
  const save = async (value: DavConfig) => {
    setBusy(true);
    const ok = await ui.attempt(api('PUT', `/accounts/${account.id}/dav`, { ...value, password: password || null }), value.calendarUrl || value.contactsUrl ? t('Calendar and contacts connected') : t('Calendar and contacts disconnected'));
    setBusy(false);
    if (ok) { refresh('boot', 'calendar', 'contacts', `dav${account.id}`); onClose(); }
  };
  return (
    <Dialog title={t('Calendar and contacts: {email}', { email: account.email })} onClose={onClose}>
      {!v ? <p className="soft">{t('Looking up the provider …')}</p> : (
        <form className="wizard" onSubmit={(e) => { e.preventDefault(); void save(v); }}>
          <p>{t('Many providers and own servers such as Nextcloud offer calendars over CalDAV and contacts over CardDAV. ChatLook then keeps both in step with your other devices.')}</p>
          {account.davError && <p className="notice">{account.davError}</p>}
          <Field label={t('Calendar server (CalDAV)')} hint={t('Leave empty if you do not need it.')}><input value={v.calendarUrl} onChange={(e) => setEdited({ ...edited, calendarUrl: e.target.value })} placeholder="https://cloud.example.com/remote.php/dav/" /></Field>
          <Field label={t('Contacts server (CardDAV)')} hint={t('Leave empty if you do not need it.')}><input value={v.contactsUrl} onChange={(e) => setEdited({ ...edited, contactsUrl: e.target.value })} placeholder="https://cloud.example.com/remote.php/dav/" /></Field>
          <div className="two">
            <Field label={t('User name')} hint={t('Leave empty if it is the same as for the mail')}><input value={v.username} onChange={(e) => setEdited({ ...edited, username: e.target.value })} autoComplete="off" /></Field>
            <Field label={t('Password')} hint={t('Leave empty if it is the same as for the mail')}><input type="password" value={password} onChange={(e) => setPassword(e.target.value)} autoComplete="off" placeholder={account.dav ? t('Unchanged') : ''} /></Field>
          </div>
          <div className="buttons"><Button type="submit" kind="main" disabled={busy || !(v.calendarUrl.trim() || v.contactsUrl.trim())}>{busy ? t('Checking the connection …') : t('Connect')}</Button>
            {account.dav && <Button kind="danger" disabled={busy} onClick={async () => { if (await ui.ask(t('Disconnect the calendar and contacts? Everything stays on the server.'), t('Disconnect'), false)) void save({ calendarUrl: '', contactsUrl: '', username: '' }); }}>{t('Disconnect')}</Button>}</div>
        </form>)}
    </Dialog>
  );
}

export function AutoReplyForm({ account, onClose }: { account: Account; onClose: () => void }) {
  const ui = useUi();
  const { boot } = useApp();
  const [notes, setNotes] = useState('');
  const [busy, setBusy] = useState(false);
  const [v, setV] = useState<AutoReply | null>(null);
  const write = async () => {
    setBusy(true);
    const r = await ui.attempt(api<{ text: string }>('POST', `/accounts/${account.id}/autoreply/draft`, { from: v?.from ?? null, until: v?.until ?? null, notes }));
    setBusy(false);
    if (r) setV((x) => x && { ...x, text: r.text });
  };
  const loaded = useRef(false);
  const { data, error } = useGet<AutoReply>(`autoreply${account.id}`, `/accounts/${account.id}/autoreply`);
  useEffect(() => { if (data && !loaded.current) { loaded.current = true; setV(data); } }, [data]);
  const date = (ms: number | null) => (ms ? isoLocal(new Date(ms)) : ''), stamp = (s: string) => (s ? new Date(s).getTime() : null);
  return (
    <Dialog title={t('Automatic replies: {email}', { email: account.email })} onClose={onClose} footer={v && <Button kind="main" onClick={async () => { if (await ui.attempt(api('PUT', `/accounts/${account.id}/autoreply`, v), v.enabled ? t('Automatic replies are on') : t('Automatic replies are off'))) { refresh(`autoreply${account.id}`); onClose(); } }}>{t('Save')}</Button>}>
      {error && <p className="notice">{error.message}</p>}
      {v && <>
        <Check label={t('Reply automatically')} checked={v.enabled} onChange={(enabled) => setV({ ...v, enabled })} hint={account.capabilities.autoReply ? t('The server replies even when ChatLook is closed.') : t('IMAP servers cannot do this themselves, so ChatLook has to be running. Each sender gets only one reply.')} />
        <div className="two"><Field label={t('Start')}><input type="datetime-local" value={date(v.from)} onChange={(e) => setV({ ...v, from: stamp(e.target.value) })} /></Field><Field label={t('End')}><input type="datetime-local" value={date(v.until)} onChange={(e) => setV({ ...v, until: stamp(e.target.value) })} /></Field></div>
        {boot.settings.aiEnabled && <form className="wishes" onSubmit={(e) => { e.preventDefault(); void write(); }}><Sparkles size={17} className={busy ? 'thinking' : ''} /><input value={notes} disabled={busy} onChange={(e) => setNotes(e.target.value)} placeholder={t('e.g. On holiday, Tom Berg stands in, in German and English')} aria-label={t('Notes for the AI')} /><Button type="submit" disabled={busy}>{busy ? t('Writing …') : t('Write')}</Button></form>}
        <Field label={t('Text')}><textarea rows={7} value={v.text} onChange={(e) => setV({ ...v, text: e.target.value })} placeholder={t('I am out of the office until …')} /></Field></>}
    </Dialog>
  );
}
