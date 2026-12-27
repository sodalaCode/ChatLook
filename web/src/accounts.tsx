import { useEffect, useRef, useState } from 'react';
import type { Account, AccountDefaults, AutoReply } from '../../shared/types.ts';
import { api, isoLocal, refresh, useGet } from './api.ts';
import { useApp } from './app.tsx';
import { Button, Check, Dialog, Field, useUi } from './ui.tsx';

type Form = Omit<AccountDefaults, 'kind' | 'auth'> & { id: number | null; kind: 'imap' | 'ews'; name: string; signature: string; password: string; username: string; ewsUrl: string };
const base = { signature: '', password: '', username: '', ewsUrl: '', name: '' };

export function Welcome() {
  const { go } = useApp();
  return (
    <main className="welcome">
      <img src="/icon.svg" alt="" width={72} height={72} />
      <h1>Willkommen bei ChatLook</h1>
      <p>Verbinde zuerst dein Postfach. Danach kannst du dich bei ChatGPT oder Claude anmelden, damit Antworten schon bereitliegen, wenn du eine Mail öffnest.</p>
      <AccountWizard onDone={() => go('mail')} />
      <button type="button" className="text-btn" onClick={() => go('einstellungen', 'ki')}>Zuerst die KI einrichten</button>
    </main>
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
  const [login, setLogin] = useState<{ state: string; url: string } | null>(null);
  const oauth = !!account && (account.auth === 'microsoft' || account.auth === 'google');

  useEffect(() => {
    if (!login) return;
    const t = setInterval(() => void api<{ status: string; error: string | null }>('GET', `/oauth/status?state=${encodeURIComponent(login.state)}`).then((s) => {
      if (s.status === 'waiting') return;
      setLogin(null);
      if (s.status === 'done') { refresh('boot'); ui.toast('Konto verbunden'); onDone(); } else ui.toast(s.error ?? 'Die Anmeldung ist fehlgeschlagen.', { error: true });
    }, () => {}), 1200);
    return () => clearInterval(t);
  }, [login, onDone, ui]);

  const manual = (d: AccountDefaults, kind: 'imap' | 'ews') => { setFound(d); setF({ ...base, ...d, id: null, kind, username: d.username ?? '' }); setAdvanced(!!d.guessed || kind === 'ews'); };
  const next = async () => {
    setBusy(true);
    const d = await ui.attempt(api<AccountDefaults>('GET', `/accounts/discover?email=${encodeURIComponent(email.trim())}`));
    setBusy(false);
    if (!d) return;
    if (d.auth === 'password') manual(d, 'imap'); else setFound(d);
  };
  const signIn = async (vendor: 'microsoft' | 'google') => {
    const r = await ui.attempt(api<{ state: string; url: string }>('POST', '/oauth/start', { vendor, email: email.trim(), accountId: account?.id ?? null }));
    if (r) setLogin(r);
  };
  const save = async () => {
    if (!f) return;
    setBusy(true);
    const { id, label: _l, hint: _h, guessed: _g, ...rest } = f;
    const body = { kind: rest.kind, email: rest.email.trim(), name: rest.name.trim(), signature: rest.signature, password: rest.password || null, username: rest.username.trim(), ewsUrl: rest.ewsUrl.trim(), imapHost: rest.imapHost.trim(), imapPort: rest.imapPort, imapSecure: rest.imapSecure, smtpHost: rest.smtpHost.trim(), smtpPort: rest.smtpPort, smtpSecure: rest.smtpSecure };
    const ok = await ui.attempt(api(id ? 'PUT' : 'POST', `/accounts${id ? `/${id}` : ''}`, body), 'Konto verbunden');
    setBusy(false);
    if (ok) { refresh('boot'); onDone(); }
  };
  const vendor = oauth ? account.auth as 'microsoft' | 'google' : found?.auth === 'microsoft' || found?.auth === 'google' ? found.auth : null;
  const hasClient = vendor === 'microsoft' ? boot.settings.microsoftClientId : boot.settings.googleClientId;

  if (login) return <div className="wizard"><p>Melde dich im Browserfenster an. ChatLook macht danach von selbst weiter.</p><p><a href={login.url} target="_blank" rel="noreferrer">Fenster nicht aufgegangen? Hier öffnen</a></p><Button onClick={() => setLogin(null)}>Abbrechen</Button></div>;
  if (vendor && !f) return (
    <div className="wizard">
      <p><b>{email}</b> {account ? '' : `liegt bei ${found!.label}.`}</p>
      {hasClient ? <Button kind="main" onClick={() => void signIn(vendor)}>Mit {vendor === 'microsoft' ? 'Microsoft' : 'Google'} anmelden</Button>
        : <p className="notice">Für die {vendor === 'microsoft' ? 'Microsoft' : 'Google'}-Anmeldung braucht ChatLook einmalig eine App-Registrierung. Die Client-ID trägst du unter Einstellungen › Konten ein. <button type="button" onClick={() => go('einstellungen', 'konten')}>Dorthin</button></p>}
      {!account && <div className="buttons">{vendor === 'google' && <Button onClick={() => manual(found!, 'imap')}>App-Passwort verwenden</Button>}{vendor === 'microsoft' && <Button onClick={() => manual(found!, 'ews')}>Eigener Exchange-Server</Button>}<Button kind="quiet" onClick={() => setFound(null)}>Zurück</Button></div>}
    </div>
  );
  if (!f) return (
    <form className="wizard" onSubmit={(e) => { e.preventDefault(); void next(); }}>
      <Field label="Deine E-Mail-Adresse"><input type="email" autoFocus required value={email} onChange={(e) => setEmail(e.target.value)} placeholder="name@firma.de" autoComplete="email" /></Field>
      <Button type="submit" kind="main" disabled={busy || !email.includes('@')}>{busy ? 'Suche den Anbieter …' : 'Weiter'}</Button>
    </form>
  );
  const set = (p: Partial<Form>) => setF({ ...f, ...p });
  const port = (label: string, host: 'imapHost' | 'smtpHost', p: 'imapPort' | 'smtpPort', secure: 'imapSecure' | 'smtpSecure', std: [number, number]) => (
    <div className="server"><Field label={label}><input value={f[host]} onChange={(e) => set({ [host]: e.target.value })} /></Field><Field label="Port"><input type="number" value={f[p]} onChange={(e) => set({ [p]: Number(e.target.value) })} /></Field>
      <Field label="Verschlüsselung"><select value={f[secure] ? 'tls' : 'starttls'} onChange={(e) => set({ [secure]: e.target.value === 'tls', [p]: e.target.value === 'tls' ? std[0] : std[1] })}><option value="tls">SSL/TLS</option><option value="starttls">STARTTLS</option></select></Field></div>);
  return (
    <form className="wizard" onSubmit={(e) => { e.preventDefault(); void save(); }}>
      {!f.id && <div className="segments"><button type="button" aria-pressed={f.kind === 'imap'} onClick={() => set({ kind: 'imap' })}>IMAP</button><button type="button" aria-pressed={f.kind === 'ews'} onClick={() => { set({ kind: 'ews' }); setAdvanced(true); }}>Exchange-Server</button></div>}
      {f.kind === 'imap' && f.hint && <p className="notice">{f.hint}</p>}
      <Field label="Dein Name"><input value={f.name} onChange={(e) => set({ name: e.target.value })} placeholder="So erscheint er beim Empfänger" autoComplete="name" /></Field>
      <Field label="E-Mail-Adresse"><input type="email" required value={f.email} onChange={(e) => set({ email: e.target.value })} /></Field>
      <Field label="Passwort" hint="Wird verschlüsselt auf diesem Computer gespeichert."><input type="password" autoFocus required={!f.id} placeholder={f.id ? 'Unverändert' : ''} value={f.password} onChange={(e) => set({ password: e.target.value })} autoComplete="off" /></Field>
      {!advanced ? <button type="button" className="text-btn" onClick={() => setAdvanced(true)}>Servereinstellungen</button> : <>
        <Field label="Benutzername" hint={f.kind === 'ews' ? 'Oft FIRMA\\name oder die E-Mail-Adresse' : 'Leer lassen, wenn er der E-Mail-Adresse entspricht'}><input value={f.username} onChange={(e) => set({ username: e.target.value })} autoComplete="off" /></Field>
        {f.kind === 'ews' ? <Field label="EWS-Adresse" hint="Leer lassen, dann sucht ChatLook den Server per Autodiscover."><input value={f.ewsUrl} onChange={(e) => set({ ewsUrl: e.target.value })} placeholder="https://mail.firma.de/EWS/Exchange.asmx" /></Field>
          : <>{port('Posteingang (IMAP)', 'imapHost', 'imapPort', 'imapSecure', [993, 143])}{port('Postausgang (SMTP)', 'smtpHost', 'smtpPort', 'smtpSecure', [465, 587])}</>}</>}
      <div className="buttons"><Button type="submit" kind="main" disabled={busy}>{busy ? 'Verbindung wird geprüft …' : 'Verbinden'}</Button>{!account && <Button kind="quiet" onClick={() => { setF(null); setFound(null); }}>Zurück</Button>}</div>
    </form>
  );
}

export function AutoReplyForm({ account, onClose }: { account: Account; onClose: () => void }) {
  const ui = useUi();
  const [v, setV] = useState<AutoReply | null>(null);
  const loaded = useRef(false);
  const { data, error } = useGet<AutoReply>(`autoreply${account.id}`, `/accounts/${account.id}/autoreply`);
  useEffect(() => { if (data && !loaded.current) { loaded.current = true; setV(data); } }, [data]);
  const date = (t: number | null) => (t ? isoLocal(new Date(t)) : ''), stamp = (s: string) => (s ? new Date(s).getTime() : null);
  return (
    <Dialog title={`Abwesenheit: ${account.email}`} onClose={onClose} footer={v && <Button kind="main" onClick={async () => { if (await ui.attempt(api('PUT', `/accounts/${account.id}/autoreply`, v), v.enabled ? 'Abwesenheitsantwort ist aktiv' : 'Abwesenheitsantwort ist aus')) { refresh(`autoreply${account.id}`); onClose(); } }}>Speichern</Button>}>
      {error && <p className="notice">{error.message}</p>}
      {v && <>
        <Check label="Automatisch antworten" checked={v.enabled} onChange={(enabled) => setV({ ...v, enabled })} hint={account.capabilities.autoReply ? 'Der Server antwortet, auch wenn ChatLook geschlossen ist.' : 'IMAP-Server können das nicht selbst: ChatLook muss dafür laufen. Jeder Absender bekommt nur eine Antwort.'} />
        <div className="two"><Field label="Von"><input type="datetime-local" value={date(v.from)} onChange={(e) => setV({ ...v, from: stamp(e.target.value) })} /></Field><Field label="Bis"><input type="datetime-local" value={date(v.until)} onChange={(e) => setV({ ...v, until: stamp(e.target.value) })} /></Field></div>
        <Field label="Text"><textarea rows={7} value={v.text} onChange={(e) => setV({ ...v, text: e.target.value })} placeholder="Ich bin bis einschließlich … nicht im Büro." /></Field></>}
    </Dialog>
  );
}
