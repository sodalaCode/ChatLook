import { t } from '../../shared/i18n.ts';
import type { Account, AccountKind, Address, AuthKind, AutoReply, DavConfig, FolderRole } from '../../shared/types.ts';
import { marks, type Db, type Row } from '../db.ts';
import type { EventBus } from '../events.ts';
import { createTokenSource, type OAuthClient, type OAuthTokens } from '../oauth.ts';
import { CalDav, createCardDav } from '../providers/dav.ts';
import { createDemoProvider } from '../providers/demo.ts';
import { createEwsProvider } from '../providers/ews.ts';
import { createGraphProvider } from '../providers/graph.ts';
import { createImapProvider } from '../providers/imap.ts';
import { AuthError, type Provider } from '../providers/types.ts';
import type { SecretBox } from '../secrets.ts';
import type { SettingsStore } from '../settings.ts';
import { parseMime, type ParsedContent } from './mime.ts';
import { isMoving, MOVING, parseSearch, type MailStore } from './store.ts';

export interface AccountConfig {
  imapHost: string; imapPort: number; imapSecure: boolean;
  smtpHost: string; smtpPort: number; smtpSecure: boolean;
  ewsUrl: string; username: string; shared: boolean; dav: DavConfig | null; aliases: Address[];
  signatures: Account['signatures']; replySignature: string | null;
}
const ATTACHED = 25 * 1024 * 1024;
const EXTRAS: Pick<AccountConfig, 'shared' | 'dav' | 'aliases' | 'signatures' | 'replySignature'> = { shared: false, dav: null, aliases: [], signatures: [], replySignature: null };
export interface AccountSecret { password?: string; tokens?: OAuthTokens; davPassword?: string }
export interface AccountInput extends Omit<AccountConfig, keyof typeof EXTRAS>, Partial<Pick<AccountConfig, keyof typeof EXTRAS>> {
  kind: AccountKind; auth: AuthKind; email: string; name: string; signature: string;
}
export type MessageAction =
  | { type: 'read' | 'unread' | 'flag' | 'unflag' | 'archive' | 'junk' | 'unsnooze' }
  /** What is in the trash already only goes with `forever`: the user may not see where a message is. */
  | { type: 'delete'; forever?: boolean }
  | { type: 'pin' | 'unpin' } | { type: 'due'; day: string | null }
  | { type: 'move'; folderId: number } | { type: 'snooze'; until: number }
  | { type: 'category' | 'uncategory'; categoryId: number };

interface Runtime {
  provider: Provider; state: Account['state']; error: string | null; davError?: string | null;
  stopWatch?: () => void; timer?: NodeJS.Timeout; debounce?: NodeJS.Timeout;
  running: Promise<void> | null; again: false | 'inbox' | 'all';
  /** How often in a row the server refused the sign-in: for loading mail, and for the connection that reports new mail. */
  refused: number; watchRefused: number; watchAgain: number; davRefused?: number; davAgain?: number;
}

const NONE = { calendar: false, contacts: false, tasks: false, autoReply: false, categories: false };
const FULL_SYNC_MS = 3 * 60_000;
/** After a refused sign-in: each further try with the same password brings the user closer to a locked account. */
const REFUSED_MS = 30 * 60_000, REFUSED_MAX_MS = 6 * 3_600_000;
const afterRefusal = (times: number) => Math.min(REFUSED_MS * 2 ** Math.max(times - 1, 0), REFUSED_MAX_MS);
const ORDER: FolderRole[] = ['inbox', 'sent', 'drafts', 'archive'];
const SERVER_SEARCH = { perFolder: 50, total: 200, ms: 45_000 };
/** How many of the last moves can be taken back. */
const UNDO = 30;
export interface Moved { id: number; accountId: number; messageId: string; from: number; to: number; snoozed: number | null }
/** Messages per request to a server. */
const PORTION = 500;
const FIRST_RUN_AI = { days: 2, max: 15 };

export class MailService {
  #db: Db; #box: SecretBox; #settings: SettingsStore; #bus: EventBus;
  readonly store: MailStore;
  #live = new Map<number, Runtime>();
  #moves = new Map<number, { list: Moved[]; also?: () => void }>(); #lastMove = 0;
  /** Unread mail that just arrived in an inbox; `first` marks the initial import. */
  onArrival: (messageIds: number[], first: boolean) => Promise<void> = async () => {};
  /** Mail the user sent, on whatever device. Not called for the initial import. */
  onSent: (messageIds: number[]) => void = () => {};
  /** Called after each full sync so that calendar, contacts and tasks can follow. */
  onFullSync: (accountId: number) => Promise<void> = async () => {};

  #make: ((account: AccountInput) => Provider) | undefined;
  /** `make` replaces the connection to the server in tests. */
  constructor(db: Db, box: SecretBox, settings: SettingsStore, bus: EventBus, store: MailStore, make?: (account: AccountInput) => Provider) {
    this.#make = make; this.#db = db; this.#box = box; this.#settings = settings; this.#bus = bus; this.store = store;
  }

  // ---- accounts ----
  #row(id: number): Row {
    const r = this.#db.get('SELECT * FROM accounts WHERE id = ?', id);
    if (!r) throw new Error(t('The account no longer exists.'));
    return r;
  }
  #toAccount(r: Row): Account {
    const live = this.#live.get(r.id);
    return {
      id: r.id, kind: r.kind, auth: r.auth, email: r.email, name: r.name, signature: r.signature,
      ...EXTRAS, ...(JSON.parse(r.config) as AccountConfig), davError: live?.davError ?? null,
      state: live?.state ?? 'offline', error: live?.error ?? null, capabilities: live?.provider.capabilities ?? NONE,
    };
  }
  accounts(): Account[] { return this.#db.all('SELECT * FROM accounts ORDER BY id').map((r) => this.#toAccount(r)); }
  account(id: number): Account { return this.#toAccount(this.#row(id)); }
  /** Whether an address belongs to the user, including further addresses of the account. */
  isOwn(id: number, address: string): boolean { const a = this.account(id), x = address.toLowerCase(); return x === a.email.toLowerCase() || a.aliases.some((y) => y.address.toLowerCase() === x); }
  provider(id: number): Provider {
    const live = this.#live.get(id);
    if (!live) throw new Error(t('The account is not connected.'));
    return live.provider;
  }

  oauthClient(vendor: 'microsoft' | 'google', shared = false): OAuthClient {
    const s = this.#settings.get();
    const client: OAuthClient = vendor === 'microsoft'
      ? { vendor, clientId: s.microsoftClientId, tenant: s.microsoftTenant || 'common', shared }
      : { vendor, clientId: s.googleClientId, clientSecret: this.#settings.secret('googleClientSecret') ?? undefined };
    if (!client.clientId) throw new Error(t('The client ID for signing in with {vendor} is still missing (Settings › Accounts).', { vendor: vendor === 'microsoft' ? 'Microsoft' : 'Google' }));
    return client;
  }

  #build(input: AccountInput, secret: AccountSecret, onTokens: (t: OAuthTokens) => void): Provider {
    if (this.#make) return this.#make(input);
    const getToken = secret.tokens && (input.auth === 'microsoft' || input.auth === 'google')
      ? createTokenSource(this.oauthClient(input.auth, input.shared), secret.tokens, onTokens) : undefined;
    const username = input.username || input.email;
    switch (input.kind) {
      case 'demo': return createDemoProvider();
      case 'graph':
        if (!getToken) throw new AuthError(t('Please sign in with Microsoft.'));
        return createGraphProvider({ email: input.email, shared: input.shared, getToken });
      case 'ews': return createEwsProvider({ url: input.ewsUrl, username, password: secret.password ?? '', email: input.email, shared: input.shared });
      case 'imap': return this.#withDav(input, secret, createImapProvider({
        email: input.email, username, password: secret.password, getToken,
        imap: { host: input.imapHost, port: input.imapPort, secure: input.imapSecure },
        smtp: { host: input.smtpHost, port: input.smtpPort, secure: input.smtpSecure },
      }));
    }
  }
  #withDav(input: AccountInput, secret: AccountSecret, provider: Provider): Provider {
    if (!input.dav) return provider;
    const { calendarUrl, contactsUrl, username } = input.dav;
    const o = { username: username || input.username || input.email, password: secret.davPassword ?? secret.password ?? '', email: input.email };
    if (calendarUrl) provider.caldav = new CalDav({ ...o, url: calendarUrl });
    if (contactsUrl) { provider.contacts = createCardDav({ ...o, url: contactsUrl }); provider.capabilities.contacts = true; }
    return provider;
  }

  /** Verifies the connection before anything is stored. */
  async save(id: number | null, input: AccountInput, secret: AccountSecret | null): Promise<Account> {
    const old = id ? this.#row(id) : null, stored = old ? this.#secret(old) : {};
    const effective: AccountSecret = secret ? { ...secret, davPassword: secret.davPassword ?? stored.davPassword } : stored;
    let fresh = effective;
    const probe = this.#build(input, effective, (tokens) => { fresh = { ...effective, tokens }; });
    try { await probe.test(); } finally { await probe.close().catch(() => {}); }
    const { kind, auth, email, name, signature, ...rest } = input;
    const before = { ...EXTRAS, ...(old ? JSON.parse(old.config) as AccountConfig : {}) };
    const config: AccountConfig = {
      imapHost: rest.imapHost, imapPort: rest.imapPort, imapSecure: rest.imapSecure, smtpHost: rest.smtpHost,
      smtpPort: rest.smtpPort, smtpSecure: rest.smtpSecure, ewsUrl: rest.ewsUrl, username: rest.username, shared: rest.shared ?? before.shared, dav: rest.dav === undefined ? before.dav : rest.dav, aliases: rest.aliases ?? before.aliases,
      signatures: before.signatures, replySignature: before.replySignature,
    };
    const values = [kind, auth, email, name, signature, JSON.stringify(config), this.#box.seal(fresh)];
    if (id) this.#db.run('UPDATE accounts SET kind=?, auth=?, email=?, name=?, signature=?, config=?, secret=? WHERE id=?', ...values, id);
    else id = this.#db.run('INSERT INTO accounts (kind, auth, email, name, signature, config, secret) VALUES (?,?,?,?,?,?,?)', ...values).id;
    await this.#disconnect(id);
    this.#connect(id);
    return this.account(id);
  }
  /** Name and signature do not need a new connection test. */
  updateProfile(id: number, name: string, signature: string, more: Pick<AccountConfig, 'aliases' | 'signatures' | 'replySignature'>) {
    const config: AccountConfig = { ...EXTRAS, ...(JSON.parse(this.#row(id).config) as AccountConfig), ...more };
    this.#db.run('UPDATE accounts SET name = ?, signature = ?, config = ? WHERE id = ?', name, signature, JSON.stringify(config), id);
    this.#bus.emit({ type: 'accounts' });
  }
  /** Another mailbox the user may open with the sign-in of an existing Exchange account. */
  addShared(id: number, email: string, name: string): Promise<Account> {
    const r = this.#row(id), config = JSON.parse(r.config) as AccountConfig;
    return this.save(null, { ...config, kind: r.kind, auth: r.auth, email, name, signature: '', username: config.username || r.email, shared: true, aliases: [] }, this.#secret(r));
  }
  /** Connects or disconnects the calendar and address book of an IMAP account. Without a password the stored one stays in use. */
  async saveDav(id: number, dav: DavConfig | null, password: string | null) {
    const r = this.#row(id), account = this.account(id), stored = this.#secret(r);
    if (r.kind !== 'imap') throw new Error(t('This account already has a calendar and contacts on its server.'));
    const secret: AccountSecret = { ...stored, davPassword: password ?? (dav?.username && dav.username !== account.dav?.username ? undefined : stored.davPassword) };
    if (dav) {
      const probe = this.#withDav({ ...account, dav }, secret, { capabilities: { ...NONE } } as Provider);
      await probe.caldav?.calendars();
      await probe.contacts?.list();
    } else delete secret.davPassword;
    const config: AccountConfig = { ...EXTRAS, ...(JSON.parse(r.config) as AccountConfig), dav };
    this.#db.tx(() => {
      this.#db.run('UPDATE accounts SET config = ?, secret = ? WHERE id = ?', JSON.stringify(config), this.#box.seal(secret), id);
      if (dav?.calendarUrl !== account.dav?.calendarUrl) this.#db.run('DELETE FROM calendars WHERE account_id = ?', id);
      if (dav?.contactsUrl !== account.dav?.contactsUrl) this.#db.run('DELETE FROM contacts WHERE account_id = ?', id);
    });
    await this.#disconnect(id);
    this.#connect(id);
    for (const type of ['calendar', 'contacts', 'accounts'] as const) this.#bus.emit({ type });
  }
  /** Trouble with the calendar or contacts does not affect the mail, so it is shown separately. */
  setDavError(id: number, error: Error | null) {
    const live = this.#live.get(id), message = error?.message ?? null;
    if (!live) return;
    live.davRefused = error instanceof AuthError ? (live.davRefused ?? 0) + 1 : 0;
    live.davAgain = live.davRefused ? Date.now() + afterRefusal(live.davRefused) : 0;
    if ((live.davError ?? null) === message) return;
    live.davError = message;
    this.#bus.emit({ type: 'accounts' });
  }
  /** Whether the server of the calendar and contacts refused the password a moment ago. */
  davPaused(id: number): boolean { return (this.#live.get(id)?.davAgain ?? 0) > Date.now(); }
  async remove(id: number) {
    await this.#disconnect(id);
    this.#db.run('DELETE FROM accounts WHERE id = ?', id);
    this.#bus.emit({ type: 'accounts' }); this.#bus.emit({ type: 'mail' });
  }
  #secret(r: Row): AccountSecret { return r.secret ? this.#box.open<AccountSecret>(r.secret) : {}; }

  start() { for (const { id } of this.#db.all('SELECT id FROM accounts')) this.#connect(id); }
  async stop() { await Promise.all([...this.#live.keys()].map((id) => this.#disconnect(id))); }

  #setState(id: number, state: Account['state'], error: string | null) {
    const live = this.#live.get(id);
    if (!live || (live.state === state && live.error === error)) return;
    if (state === 'auth-error' && live.state !== 'auth-error') {
      this.#bus.emit({ type: 'notify', kind: 'error', title: t('Sign-in required'), body: `${this.#row(id).email}: ${error}` });
    }
    live.state = state; live.error = error;
    this.#bus.emit({ type: 'accounts' });
  }
  #fail(id: number, e: unknown) {
    this.#setState(id, e instanceof AuthError ? 'auth-error' : 'offline', (e as Error).message);
  }

  #connect(id: number) {
    const r = this.#row(id);
    const secret = this.#secret(r);
    let provider: Provider;
    try {
      provider = this.#build(
        { kind: r.kind, auth: r.auth, email: r.email, name: r.name, signature: r.signature, ...EXTRAS, ...(JSON.parse(r.config) as AccountConfig) }, secret,
        (tokens) => this.#db.run('UPDATE accounts SET secret = ? WHERE id = ?', this.#box.seal({ ...secret, tokens }), id));
    } catch (e) {
      provider = createDemoProvider(); // inert stand-in until the configuration is fixed
      this.#live.set(id, { provider, state: 'auth-error', error: (e as Error).message, running: null, again: false, refused: 0, watchRefused: 0, watchAgain: 0 });
      this.#bus.emit({ type: 'accounts' });
      return;
    }
    const live: Runtime = { provider, state: 'connecting', error: null, running: null, again: false, refused: 0, watchRefused: 0, watchAgain: 0 };
    this.#live.set(id, live);
    this.#bus.emit({ type: 'accounts' });
    const watch = () => provider.watch(
      () => { clearTimeout(live.debounce); live.debounce = setTimeout(() => void this.sync(id, r.kind === 'imap' ? 'inbox' : 'all'), 250); },
      (error) => {
        if (this.#live.get(id) !== live) return;
        if (!error) { live.watchRefused = 0; return this.#setState(id, 'online', null); }
        // The connection gives up when the sign-in is refused, so it has to be started anew later.
        if (error instanceof AuthError) { live.watchRefused++; live.watchAgain = Date.now() + afterRefusal(live.watchRefused); }
        this.#fail(id, error);
      },
    );
    live.stopWatch = watch();
    const full = async () => {
      await this.sync(id, 'all');
      if (this.#live.get(id) !== live) return;
      if (!live.refused && live.watchRefused && Date.now() >= live.watchAgain) { live.stopWatch?.(); live.stopWatch = watch(); }
      live.timer = setTimeout(full, live.refused ? afterRefusal(live.refused) : FULL_SYNC_MS);
    };
    void full();
  }
  async #disconnect(id: number) {
    const live = this.#live.get(id);
    if (!live) return;
    this.#live.delete(id);
    clearTimeout(live.timer); clearTimeout(live.debounce);
    live.stopWatch?.();
    await live.provider.close().catch(() => {});
    await live.running?.catch(() => {});
  }

  // ---- synchronisation ----
  /** One sync per account at a time; requests during a run are merged into one follow-up. */
  sync(id: number, scope: 'inbox' | 'all' = 'all'): Promise<void> {
    const live = this.#live.get(id);
    if (!live) return Promise.resolve();
    if (live.running) { live.again = live.again === 'all' ? 'all' : scope; return live.running; }
    live.running = (async () => {
      let next: false | 'inbox' | 'all' = scope;
      while (next && this.#live.get(id) === live) {
        live.again = false;
        try {
          await this.#syncOnce(id, live, next);
          live.refused = 0;
          if (this.#live.get(id) === live) this.#setState(id, 'online', null);
        } catch (e) {
          live.refused = e instanceof AuthError ? live.refused + 1 : 0;
          if (this.#live.get(id) === live) this.#fail(id, e);
          return;
        }
        next = live.again;
      }
    })().finally(() => { live.running = null; });
    return live.running;
  }

  async #syncOnce(id: number, live: Runtime, scope: 'inbox' | 'all') {
    if (scope === 'all' || !this.store.folderByRole(id, 'inbox')) {
      if (this.store.updateFolders(id, await live.provider.listFolders())) this.#bus.emit({ type: 'mail' });
    }
    const rank = (r: Row) => { const i = ORDER.indexOf(r.role); return i < 0 ? 99 : i; };
    const folders = this.#db.all('SELECT * FROM folders WHERE account_id = ?', id)
      .filter((f) => scope === 'all' || f.role === 'inbox').sort((a, b) => rank(a) - rank(b));
    for (const f of folders) {
      if (this.#live.get(id) !== live) return;
      await this.#syncFolder(id, live.provider, f);
    }
    if (scope === 'all') await this.onFullSync(id).catch((e: unknown) => console.error('Calendar/contacts sync:', (e as Error).message));
  }

  async #syncFolder(accountId: number, provider: Provider, f: Row) {
    const first = !f.synced_at;
    const arrived: number[] = [], sent: number[] = [];
    let firstRunAi = 0;
    const moving = this.store.moving(f.id);
    const since = Date.now() - this.#settings.get().syncDays * 86_400_000;
    for await (const batch of provider.sync(f.remote_id, { syncState: f.sync_state, since, known: () => this.store.knownRemoteIds(f.id) })) {
      if (!this.#db.get('SELECT 1 FROM folders WHERE id = ?', f.id)) return; // account or folder was removed meanwhile
      let changed = 0;
      const fresh: number[] = [];
      this.#db.tx(() => {
        if (batch.reset) { this.store.clearFolder(f.id); changed++; }
        if (batch.deletes?.length) changed += this.store.removeRemote(f.id, batch.deletes);
        if (batch.flags?.length) changed += this.store.applyFlags(f.id, batch.flags);
        for (const m of batch.upserts ?? []) {
          const isNew = this.store.take(accountId, f.id, m);
          changed++;
          if (isNew && !first && f.role === 'sent') sent.push(isNew);
          if (isNew && f.role === 'inbox' && !m.seen && !m.isDraft) {
            if (!first) fresh.push(isNew);
            else if (m.date > Date.now() - FIRST_RUN_AI.days * 86_400_000 && firstRunAi < FIRST_RUN_AI.max) { firstRunAi++; fresh.push(isNew); }
          }
        }
        if (batch.syncState !== undefined) this.#db.run('UPDATE folders SET sync_state = ? WHERE id = ?', batch.syncState, f.id);
      });
      if (first) { if (fresh.length) await this.#arrived(fresh, true); } else arrived.push(...fresh);
      if (changed) this.#bus.emit({ type: 'mail' });
    }
    // Not found although the server had it before: too old to be kept here, or gone.
    this.store.forgetMoving(moving);
    this.#db.run('UPDATE folders SET synced_at = ? WHERE id = ?', Date.now(), f.id);
    // Only now: rules may move mail, which needs the mailbox the sync was holding.
    if (arrived.length) await this.#arrived(arrived, false);
    if (sent.length) this.onSent(sent);
  }

  /** Trouble with rules, appointments and the like is no reason to stop loading mail. */
  async #arrived(ids: number[], first: boolean) {
    try { await this.onArrival(ids, first); } catch (e) { console.error('New mail:', (e as Error).message); }
  }

  // ---- searching on the server ----
  /** Looks for mail that is not on this computer and stores what it finds, so that it can be opened like any other. */
  async searchServer(q: string, folderId: number | null = null): Promise<{ ids: number[]; complete: boolean }> {
    const terms = parseSearch(q), ids: number[] = [], stopAt = Date.now() + SERVER_SEARCH.ms;
    if (!terms.words.length && terms.before === undefined && terms.after === undefined) throw new Error(t('Please enter a search term or a period.'));
    let complete = true;
    const errors: string[] = [];
    await Promise.all(this.#db.all('SELECT id FROM accounts').map(async ({ id: accountId }) => {
      const search = this.#live.get(accountId)?.provider.search;
      if (!search) return;
      const rank = (r: Row) => { const i = ORDER.indexOf(r.role); return i < 0 ? 99 : i; };
      const folders = this.#db.all('SELECT * FROM folders WHERE account_id = ?', accountId)
        .filter((f) => (folderId ? f.id === folderId : !['trash', 'junk', 'drafts', 'outbox'].includes(f.role))).sort((a, b) => rank(a) - rank(b));
      const next = async (): Promise<void> => {
        const f = folders.shift();
        if (!f) return;
        if (Date.now() > stopAt || ids.length >= SERVER_SEARCH.total) { complete = false; return; }
        try {
          const found = await search(f.remote_id, terms, this.store.knownRemoteIds(f.id), SERVER_SEARCH.perFolder);
          if (found.length >= SERVER_SEARCH.perFolder) complete = false;
          if (this.#db.get('SELECT 1 FROM folders WHERE id = ?', f.id)) this.#db.tx(() => { for (const m of found) { const id = this.store.take(accountId, f.id, m); if (id) ids.push(id); } });
        } catch (e) { errors.push((e as Error).message); complete = false; }
        return next();
      };
      await Promise.all([next(), next(), next()]);
    }));
    if (!ids.length && errors.length) throw new Error(t('Searching the server failed: {error}', { error: errors[0]! }));
    if (ids.length) this.#bus.emit({ type: 'mail' });
    return { ids: ids.sort((a, b) => this.store.row(b)!.date - this.store.row(a)!.date), complete };
  }

  // ---- actions ----
  /** Returns what was moved, for undo(). One mailbox in trouble does not hold up the others: with `trouble` the caller learns of it there and can still take back the rest. */
  async act(ids: number[], action: MessageAction, trouble?: string[]): Promise<Moved[]> {
    const moved: Moved[] = [], errors: unknown[] = [];
    const read = () => ids.flatMap((id) => this.#db.get('SELECT id, account_id, folder_id, remote_id, message_id, snoozed_until, flagged FROM messages WHERE id = ?', id) ?? []);
    let rows = read();
    // Just moved, and the server has not said yet what they are called now.
    const waiting = new Set(rows.filter((r) => isMoving(r.remote_id)).map((r) => r.account_id as number));
    if (waiting.size) {
      for (const id of waiting) await this.sync(id, 'all');
      const known = (rows = read()).filter((r) => !isMoving(r.remote_id));
      if (known.length < rows.length) errors.push(new Error(t('The connection was interrupted.')));
      rows = known;
    }
    const groups = new Map<number, Row[]>();
    for (const r of rows) { const all = groups.get(r.folder_id); if (all) all.push(r); else groups.set(r.folder_id, [r]); }
    for (const [folderId, all] of groups) {
      for (let i = 0; i < all.length; i += PORTION) {
        const folder = this.store.folderRow(folderId);
        try { if (folder) moved.push(...await this.#actInFolder(folder, all.slice(i, i + PORTION), action) ?? []); } catch (e) { errors.push(e); break; }
      }
    }
    this.#bus.emit({ type: 'mail' });
    if (errors.length && !trouble) throw errors[0];
    trouble?.push(...errors.map((e) => (e as Error).message));
    return moved;
  }
  /** Keeps a move for a while so that the user can take it back. Null if nothing was moved. */
  remember(moved: Moved[], /** What else belongs to it, such as an entry in a list. */ also?: () => void): number | null {
    if (!moved.length && !also) return null;
    this.#moves.set(++this.#lastMove, { list: moved, also });
    if (this.#moves.size > UNDO) this.#moves.delete(this.#moves.keys().next().value!);
    return this.#lastMove;
  }
  async undo(move: number): Promise<void> {
    const entry = this.#moves.get(move) ?? { list: [] }, { list, also } = entry;
    also?.();
    entry.also = undefined; // if the server fails halfway, the rest can be tried again
    // Some servers do not say what a moved mail is called in its new folder. It then has a new entry here, which may still be on its way.
    for (const id of new Set(list.filter((x) => isMoving(this.store.row(x.id)?.remote_id ?? MOVING)).map((x) => x.accountId))) await this.sync(id, 'all');
    const back = new Map<string, { row: Row; was: Moved }[]>();
    let missing = !list.length && !also;
    for (const was of list) {
      const row = this.store.row(was.id) ?? (was.messageId ? this.#db.get('SELECT * FROM messages WHERE folder_id = ? AND message_id = ? ORDER BY id DESC', was.to, was.messageId) : undefined);
      if (!row) { missing = true; continue; }
      if (row.folder_id === was.from) continue;
      const key = `${row.folder_id} ${was.from}`;
      back.set(key, [...(back.get(key) ?? []), { row, was }]);
    }
    for (const items of back.values()) {
      const at = this.store.folderRow(items[0]!.row.folder_id)!, home = this.store.folderRow(items[0]!.was.from);
      if (!home) throw new Error(t('The folder no longer exists on the server.'));
      for (let i = 0; i < items.length; i += PORTION) await this.#move(at, items.slice(i, i + PORTION).map((x) => x.row), home);
      for (const { row, was } of items) if (was.snoozed) this.#db.run('UPDATE messages SET snoozed_until = ? WHERE id = ?', was.snoozed, row.id);
    }
    this.#moves.delete(move);
    this.#bus.emit({ type: 'mail' });
    if (missing) throw new Error(t('The message no longer exists.'));
  }

  async #actInFolder(folder: Row, rows: Row[], action: MessageAction): Promise<Moved[] | void> {
    const provider = this.provider(folder.account_id);
    const remote = rows.map((r) => r.remote_id as string);
    const flag = async (column: 'seen' | 'flagged', on: boolean) => {
      await provider.setFlags(folder.remote_id, remote, { [column]: on });
      this.#db.tx(() => rows.forEach((r) => this.#db.run(`UPDATE messages SET ${column} = ? WHERE id = ?`, Number(on), r.id)));
      if (column === 'flagged') this.#db.tx(() => rows.forEach((r) => this.#db.run('UPDATE messages SET flag_due = NULL WHERE id = ?', r.id)));
    };
    // Whoever deletes or files a draft does not want to find its local copy again.
    if (folder.role === 'drafts' && ['delete', 'archive', 'junk', 'move'].includes(action.type)) this.#db.run(`DELETE FROM drafts WHERE account_id = ? AND remote_id IN (${marks(remote)})`, folder.account_id, ...remote);
    switch (action.type) {
      case 'read': return flag('seen', true);
      case 'unread': return flag('seen', false);
      case 'flag': return flag('flagged', true);
      case 'unflag': return flag('flagged', false);
      case 'pin': case 'unpin': return this.#db.tx(() => rows.forEach((r) => this.#db.run('UPDATE messages SET pinned = ? WHERE id = ?', Number(action.type === 'pin'), r.id)));
      case 'due':
        if (rows.some((r) => !r.flagged)) await flag('flagged', true);
        return this.#db.tx(() => rows.forEach((r) => this.#db.run('UPDATE messages SET flag_due = ? WHERE id = ?', action.day, r.id)));
      case 'snooze': return this.#db.tx(() => rows.forEach((r) => this.#db.run('UPDATE messages SET snoozed_until = ? WHERE id = ?', action.until, r.id)));
      case 'unsnooze': return this.#db.tx(() => rows.forEach((r) => this.#db.run('UPDATE messages SET snoozed_until = NULL WHERE id = ?', r.id)));
      case 'category': case 'uncategory': {
        const name = this.#db.get('SELECT name FROM categories WHERE id = ?', action.categoryId)?.name;
        if (!name) return;
        for (const r of rows) {
          const names = this.store.categoryNames(r.id).filter((n) => n !== name);
          if (action.type === 'category') names.push(name);
          await provider.setCategories?.(folder.remote_id, r.remote_id, names);
          this.store.setCategoryNames(r.id, names);
        }
        return;
      }
      case 'delete':
        if (folder.role === 'trash' && !action.forever) return;
        if (folder.role === 'trash' || !this.store.folderByRole(folder.account_id, 'trash')) {
          await provider.remove(folder.remote_id, remote);
          this.store.removeRemote(folder.id, remote);
          return;
        }
        return this.#move(folder, rows, this.store.folderByRole(folder.account_id, 'trash')!);
      case 'junk': return this.#move(folder, rows, await this.#ensureRole(folder.account_id, 'junk', 'Junk'));
      case 'archive': return this.#move(folder, rows, await this.#ensureRole(folder.account_id, 'archive', 'Archive'));
      case 'move': {
        const target = this.store.folderRow(action.folderId);
        if (!target || target.account_id !== folder.account_id) throw new Error(t('Messages can only be moved within one account.'));
        return this.#move(folder, rows, target);
      }
    }
  }

  async #ensureRole(accountId: number, role: string, name: string): Promise<Row> {
    const find = () => this.store.folderByRole(accountId, role)
      ?? this.#db.get('SELECT * FROM folders WHERE account_id = ? AND name = ? COLLATE NOCASE', accountId, name);
    const existing = find();
    if (existing) return existing;
    const p = this.provider(accountId);
    await p.createFolder(null, name);
    this.store.updateFolders(accountId, await p.listFolders());
    const created = find();
    if (!created) throw new Error(t('The folder “{name}” could not be created.', { name }));
    return created;
  }

  async #move(from: Row, rows: Row[], to: Row): Promise<Moved[]> {
    if (from.id === to.id) return [];
    const map = await this.provider(from.account_id).move(from.remote_id, rows.map((r) => r.remote_id), to.remote_id);
    let resync = false;
    this.#db.tx(() => {
      for (const r of rows) {
        const id = map.get(r.remote_id);
        if (id) {
          this.#db.run('DELETE FROM messages WHERE folder_id = ? AND remote_id = ? AND id <> ?', to.id, id, r.id);
          this.#db.run('UPDATE messages SET folder_id = ?, remote_id = ?, snoozed_until = NULL WHERE id = ?', to.id, id, r.id);
        } else {
          // It keeps its place here with all that hangs on it, until the next synchronization finds it in the new folder.
          if (r.message_id) this.#db.run('UPDATE messages SET folder_id = ?, remote_id = ?, snoozed_until = NULL WHERE id = ?', to.id, `${MOVING}${r.id}`, r.id);
          else this.#db.run('DELETE FROM messages WHERE id = ?', r.id);
          resync = true;
        }
      }
    });
    if (resync) void this.sync(from.account_id, 'all');
    return rows.map((r) => ({ id: r.id, accountId: from.account_id, messageId: r.message_id, from: from.id, to: to.id, snoozed: r.snoozed_until }));
  }

  async folderOp(op: { type: 'create'; accountId: number; parentId: number | null; name: string } | { type: 'rename'; id: number; name: string } | { type: 'delete'; id: number }) {
    const folder = op.type === 'create' ? null : this.store.folderRow(op.id);
    if (op.type !== 'create' && (!folder || folder.role)) throw new Error(t('Standard folders cannot be changed.'));
    const accountId = op.type === 'create' ? op.accountId : folder!.account_id as number;
    const p = this.provider(accountId);
    if (op.type === 'create') await p.createFolder(op.parentId ? this.store.folderRow(op.parentId)?.remote_id ?? null : null, op.name);
    if (op.type === 'rename') await p.renameFolder(folder!.remote_id, op.name);
    if (op.type === 'delete') await p.deleteFolder(folder!.remote_id);
    this.store.updateFolders(accountId, await p.listFolders());
    this.#bus.emit({ type: 'mail' });
  }

  async attachment(id: number): Promise<{ filename: string; contentType: string; content: Buffer }> {
    const a = this.#db.get(`SELECT a.*, m.remote_id AS mid, m.account_id, f.remote_id AS fid FROM attachments a
      JOIN messages m ON m.id = a.message_id JOIN folders f ON f.id = m.folder_id WHERE a.id = ?`, id);
    if (!a) throw new Error(t('The attachment no longer exists.'));
    return { filename: a.filename, contentType: a.content_type, content: await this.provider(a.account_id).getAttachment(a.fid, a.mid, a.remote_id) };
  }

  /** Puts a message from a file into a folder on the server; the next synchronization brings it here. */
  async importMail(folderId: number, raw: Buffer): Promise<void> {
    const f = this.store.folderRow(folderId), p = f && this.provider(f.account_id);
    // Sent mail decides whom the user knows, which a file from elsewhere must not.
    if (!f || !p?.importMail || f.role === 'sent' || f.role === 'drafts') throw new Error(t('Messages cannot be imported into this mailbox.'));
    const m = await parseMime(raw).catch(() => null);
    if (!m || (!m.from.address && !m.subject && !m.messageId)) throw new Error(t('This file is not an email.'));
    // The first synchronization of a folder leaves out old mail; what is imported must not count as that.
    if (!f.synced_at) await this.sync(f.account_id);
    // Mails in a file often have the line ends of the system; servers want those of the network.
    await p.importMail(f.remote_id, Buffer.from(raw.toString('latin1').replace(/\r?\n/g, '\r\n'), 'latin1'), m.date);
  }
  /** A message that is attached to another one, taken apart like any other. */
  async attachedMail(id: number): Promise<{ mail: ParsedContent; source: Buffer }> {
    const { content } = await this.attachment(id), mail = content.length <= ATTACHED ? await parseMime(content).catch(() => null) : null;
    if (!mail || (!mail.from.address && !mail.subject)) throw new Error(t('This file is not an email.'));
    return { mail, source: content };
  }
  source(m: Row): Promise<Buffer> { return this.provider(m.account_id).source(this.store.folderRow(m.folder_id)!.remote_id, m.remote_id); }

  // ---- automatic replies ----
  async getAutoReply(id: number): Promise<AutoReply> {
    const p = this.provider(id);
    if (p.autoReply) return p.autoReply.get();
    const raw = this.#row(id).auto_reply;
    return raw ? JSON.parse(raw) : { enabled: false, from: null, until: null, text: '' };
  }
  async setAutoReply(id: number, value: AutoReply) {
    const p = this.provider(id);
    if (p.autoReply) return p.autoReply.set(value);
    this.#db.tx(() => {
      this.#db.run('UPDATE accounts SET auto_reply = ? WHERE id = ?', JSON.stringify(value), id);
      this.#db.run('DELETE FROM auto_replied WHERE account_id = ?', id);
    });
  }

  /** Brings back snoozed mail. Returns the ids that woke up. */
  wakeSnoozed(): Row[] {
    const due = this.#db.all('SELECT * FROM messages WHERE snoozed_until <= ?', Date.now());
    if (due.length) { this.#db.run('UPDATE messages SET snoozed_until = NULL WHERE snoozed_until <= ?', Date.now()); this.#bus.emit({ type: 'mail' }); }
    return due;
  }
}
