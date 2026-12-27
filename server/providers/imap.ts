import { ImapFlow, type ImapFlowOptions, type ListResponse, type SearchObject } from 'imapflow';
import nodemailer, { type TransportOptions } from 'nodemailer';
import { t } from '../../shared/i18n.ts';
import { attachmentFromMime, buildMime, parseMime } from '../mail/mime.ts';
import type { FolderRole } from '../../shared/types.ts';
import { AuthError, NotSentError, type FlagUpdate, type OutgoingMail, type Provider, type RemoteFolder, type RemoteMessage, type SearchTerms, type SyncBatch, type SyncContext } from './types.ts';

export interface ImapOptions {
  email: string; username: string;
  password?: string;
  getToken?: (forceRefresh?: boolean) => Promise<string>;
  imap: { host: string; port: number; secure: boolean };
  smtp: { host: string; port: number; secure: boolean };
}

interface State { uidValidity: string; modseq: string; exists: number; uidNext: number; done: boolean }

const ROLES: Record<string, FolderRole> = {
  '\\Inbox': 'inbox', '\\Sent': 'sent', '\\Drafts': 'drafts', '\\Trash': 'trash', '\\Junk': 'junk', '\\Archive': 'archive',
};
const BATCH = 25;
const isLoopback = (host: string) => ['localhost', '127.0.0.1', '::1'].includes(host);
/** Gmail files sent mail by itself; appending would duplicate it. */
const storesSentItself = (host: string) => /(^|\.)(gmail|googlemail)\.com$/i.test(host);

function readable(e: unknown, host: string): Error {
  const err = e as Error & { authenticationFailed?: boolean; code?: string; responseText?: string };
  if (err.authenticationFailed || err.code === 'EAUTH') return new AuthError(t('Sign-in refused. Please check the user name and (app) password.'));
  if (err.code === 'ENOTFOUND' || err.code === 'EDNS') return new Error(t('The server {host} was not found.', { host }));
  if (err.code && /ECONN|ETIMEDOUT|EHOSTUNREACH|ENETUNREACH|ECONNECTION|CONNECT_TIMEOUT/.test(err.code)) return new Error(t('{host} cannot be reached.', { host }));
  if (err.code && /CERT|TLS|SSL|SELF_SIGNED/.test(err.code)) return new Error(t('The security certificate of {host} is invalid.', { host }));
  return new Error(err.responseText || err.message || t('Unknown error'));
}

/** "4:9,120:180": ranges that cover all uids. Small gaps are included, so that the list stays short. */
export function covering(uids: number[], max = 60): string {
  const sorted = [...uids].sort((a, b) => a - b);
  for (let gap = 1; ; gap *= 4) {
    const out: [number, number][] = [];
    for (const u of sorted) { const last = out.at(-1); if (last && u - last[1] <= gap) last[1] = u; else out.push([u, u]); }
    if (out.length <= max) return out.map(([a, b]) => (a === b ? `${a}` : `${a}:${b}`)).join(',');
  }
}

export function createImapProvider(opts: ImapOptions): Provider {
  const { imap, smtp } = opts;
  let ops: ImapFlow | null = null;
  let connecting: Promise<ImapFlow> | null = null;
  let closed = false;

  async function open(refresh = false): Promise<ImapFlow> {
    const config: ImapFlowOptions = {
      host: imap.host, port: imap.port, secure: imap.secure,
      // Never fall back to an unencrypted login on a remote server. On this computer nothing crosses a network.
      doSTARTTLS: imap.secure ? undefined : !isLoopback(imap.host),
      auth: opts.getToken
        ? { user: opts.username, accessToken: await opts.getToken(refresh) }
        : { user: opts.username, pass: opts.password ?? '' },
      logger: false, emitLogs: false, connectionTimeout: 30_000, greetingTimeout: 20_000, socketTimeout: 6 * 60_000,
    };
    const client = new ImapFlow(config);
    client.on('error', () => client.close()); // surfaced through 'close' and rejected commands
    try { await client.connect(); return client; }
    catch (e) {
      client.close();
      if ((e as { authenticationFailed?: boolean }).authenticationFailed && opts.getToken && !refresh) return open(true);
      throw readable(e, imap.host);
    }
  }

  async function client(): Promise<ImapFlow> {
    if (closed) throw new Error(t('The account is disconnected.'));
    if (ops?.usable) return ops;
    connecting ??= open().then((c) => (ops = c)).finally(() => { connecting = null; });
    return connecting;
  }

  async function inFolder<T>(path: string, fn: (c: ImapFlow) => Promise<T>): Promise<T> {
    const c = await client();
    const lock = await c.getMailboxLock(path);
    try { return await fn(c); } catch (e) { throw readable(e, imap.host); } finally { lock.release(); }
  }
  const source = (folder: string, id: string) => inFolder(folder, async (c) => {
    const m = await c.fetchOne(id, { source: true }, { uid: true });
    if (!m || !m.source) throw new Error(t('The message no longer exists on the server.'));
    return m.source;
  });

  const range = (ids: string[]) => ids.join(',');

  function usable(f: ListResponse) {
    return !f.flags.has('\\Noselect') && !f.flags.has('\\NonExistent') && f.specialUse !== '\\All' && f.specialUse !== '\\Flagged';
  }

  async function listFolders(): Promise<RemoteFolder[]> {
    const all = await (await client()).list().catch((e: unknown) => { throw readable(e, imap.host); });
    const known = new Set(all.filter(usable).map((f) => f.path));
    const taken = new Set<string>();
    return all.filter(usable).map((f) => {
      let role = f.path.toUpperCase() === 'INBOX' ? 'inbox' as const : ROLES[f.specialUse ?? ''] ?? null;
      if (role && taken.has(role)) role = null;
      if (role) taken.add(role);
      return {
        remoteId: f.path, parentRemoteId: known.has(f.parentPath) ? f.parentPath : null,
        name: f.name, path: f.path.split(f.delimiter || '/').join('/'), role,
      };
    });
  }

  async function load(c: ImapFlow, uids: number[]): Promise<RemoteMessage[]> {
    const out: RemoteMessage[] = [];
    if (!uids.length) return out;
    for await (const m of c.fetch(range(uids.map(String)), { uid: true, flags: true, internalDate: true, source: true }, { uid: true })) {
      if (!m.source) continue;
      const received = m.internalDate ? new Date(m.internalDate).getTime() : 0;
      try {
        out.push({
          ...(await parseMime(m.source, received)), remoteId: String(m.uid),
          seen: !!m.flags?.has('\\Seen'), flagged: !!m.flags?.has('\\Flagged'),
          answered: !!m.flags?.has('\\Answered'), isDraft: !!m.flags?.has('\\Draft'),
        });
      } catch { /* one malformed mail must not block the folder */ }
    }
    return out.sort((a, b) => Number(b.remoteId) - Number(a.remoteId));
  }

  /** IMAP combines only one term per field, so every word is a search of its own and the results are intersected. */
  const search = (path: string, t: SearchTerms, known: Set<string>, limit: number) => inFolder(path, async (c) => {
    const base: SearchObject = {
      ...(t.before !== undefined ? { before: new Date(t.before) } : {}), ...(t.after !== undefined ? { since: new Date(t.after) } : {}),
      ...(t.seen !== undefined ? { seen: t.seen } : {}), ...(t.flagged ? { flagged: true } : {}),
    };
    const results: Set<number>[] = [];
    for (const w of t.words.length ? t.words : [null]) {
      const q: SearchObject = { ...base, ...(w ? { [w.field ?? 'text']: w.text } : Object.keys(base).length ? {} : { all: true }) };
      const found = new Set((await c.search(q, { uid: true })) || []);
      if (!found.size) return [];
      results.push(found);
    }
    const uids = [...results[0]!].filter((u) => !known.has(String(u)) && results.every((r) => r.has(u))).sort((a, b) => b - a).slice(0, limit), out: RemoteMessage[] = [];
    for (let i = 0; i < uids.length; i += BATCH) out.push(...await load(c, uids.slice(i, i + BATCH)));
    return t.attachments ? out.filter((m) => m.attachments.some((a) => !a.inline)) : out;
  });

  async function* sync(path: string, ctx: SyncContext): AsyncGenerator<SyncBatch> {
    const c = await client();
    const wasOpen = c.mailbox && c.mailbox.path === path;
    const lock = await c.getMailboxLock(path);
    try {
      // A folder that stays selected keeps its old counters, so new mail would go unnoticed.
      if (wasOpen) await c.mailboxOpen(path);
      const box = c.mailbox;
      if (!box) throw new Error(t('The folder could not be opened.'));
      let state: State | null = ctx.syncState ? JSON.parse(ctx.syncState) : null;
      const uidValidity = String(box.uidValidity);
      if (state && state.uidValidity !== uidValidity) { yield { reset: true }; state = null; }
      const modseq = String(box.highestModseq ?? '');
      const next: State = { uidValidity, modseq, exists: box.exists, uidNext: box.uidNext, done: true };
      if (state?.done && modseq && state.modseq === modseq && state.exists === next.exists && state.uidNext === next.uidNext) return;

      const known = ctx.known();
      const gone = new Set(known);
      const flags: FlagUpdate[] = [];
      if (known.size && box.exists) {
        // Single old mails found by a search must not make every sync read the whole folder.
        for await (const m of c.fetch(covering([...known].map(Number)), { uid: true, flags: true }, { uid: true })) {
          const id = String(m.uid);
          if (!gone.delete(id)) continue;
          flags.push({ remoteId: id, seen: !!m.flags?.has('\\Seen'), flagged: !!m.flags?.has('\\Flagged'), answered: !!m.flags?.has('\\Answered') });
        }
      }
      if (gone.size || flags.length) yield { deletes: [...gone], flags };

      const wanted = new Set<number>();
      if (box.exists) {
        for (const uid of (await c.search({ since: new Date(ctx.since) }, { uid: true })) || []) wanted.add(uid);
        // Old mail that was moved here since the last sync gets a new UID but keeps its old date.
        if (state?.done && next.uidNext > state.uidNext) {
          for (const uid of (await c.search({ uid: `${state.uidNext}:*` }, { uid: true })) || []) if (uid >= state.uidNext) wanted.add(uid);
        }
      }
      const missing = [...wanted].filter((uid) => !known.has(String(uid))).sort((a, b) => b - a);
      for (let i = 0; i < missing.length; i += BATCH) {
        const upserts = await load(c, missing.slice(i, i + BATCH));
        yield { upserts };
      }
      yield { syncState: JSON.stringify(next) };
    } catch (e) { throw e instanceof AuthError ? e : readable(e, imap.host); }
    finally { lock.release(); }
  }

  async function appendTo(role: FolderRole, raw: Buffer, flags: string[]) {
    const folder = (await listFolders()).find((f) => f.role === role);
    if (folder) await (await client()).append(folder.remoteId, raw, flags);
  }

  function transport(token?: string) {
    return nodemailer.createTransport({
      host: smtp.host, port: smtp.port, secure: smtp.secure, requireTLS: !smtp.secure && !isLoopback(smtp.host), ignoreTLS: !smtp.secure && isLoopback(smtp.host),
      auth: opts.getToken ? { type: 'OAuth2', user: opts.username, accessToken: token } : { user: opts.username, pass: opts.password ?? '' },
      connectionTimeout: 30_000, greetingTimeout: 20_000, socketTimeout: 120_000,
      disableFileAccess: true, disableUrlAccess: true,
    } as TransportOptions);
  }

  async function send(mail: OutgoingMail) {
    const raw = await buildMime(mail);
    let token: string | undefined;
    try { token = await opts.getToken?.(); }
    catch (e) { throw new NotSentError((e as Error).message, e instanceof AuthError); }
    const smtpClient = transport(token);
    let rejected: string[] = [];
    try {
      const info = await smtpClient.sendMail({
        envelope: { from: mail.from.address, to: [...mail.to, ...mail.cc, ...mail.bcc].map((a) => a.address) }, raw,
      });
      rejected = (info as { rejected?: unknown[] }).rejected?.map(String) ?? [];
    } catch (e) {
      const err = e as Error & { code?: string; command?: string; responseCode?: number; response?: string };
      const answered = typeof err.responseCode === 'number'; // the server explicitly refused
      const beforeData = ['EAUTH', 'EDNS', 'EENVELOPE', 'ETLS'].includes(err.code ?? '') || err.command === 'CONN' || /^(EHLO|HELO|AUTH|STARTTLS|MAIL|RCPT)/.test(err.command ?? '');
      if (answered || beforeData) {
        const permanent = err.code === 'EAUTH' || (err.responseCode ?? 0) >= 500;
        throw new NotSentError(err.code === 'EAUTH' ? readable(e, smtp.host).message : err.response || readable(e, smtp.host).message, permanent);
      }
      throw readable(e, smtp.host);
    } finally { smtpClient.close(); }
    if (!storesSentItself(smtp.host)) {
      const copy = mail.bcc.length ? await buildMime(mail, { keepBcc: true }) : raw;
      await appendTo('sent', copy, ['\\Seen']).catch(() => { /* delivered; a missing copy is no reason to report failure */ });
    }
    if (rejected.length) throw new Error(t('Not delivered to: {addresses}. The other recipients have received the message.', { addresses: rejected.join(', ') }));
  }

  return {
    capabilities: { calendar: false, contacts: false, tasks: false, autoReply: false, categories: false, importMail: true },

    async test() {
      await client();
      const s = transport(await opts.getToken?.());
      try { await s.verify(); }
      catch (e) { const r = readable(e, smtp.host); throw r instanceof AuthError ? new AuthError(t('Outgoing mail: {reason}', { reason: r.message })) : new Error(t('Outgoing mail: {reason}', { reason: r.message })); }
      finally { s.close(); }
    },
    async close() { closed = true; const c = ops; ops = null; await c?.logout().catch(() => c.close()); },

    watch(onChange, onState) {
      let stopped = false, idle: ImapFlow | null = null, timer: NodeJS.Timeout | undefined, delay = 5_000;
      const run = async () => {
        if (stopped) return;
        try {
          const c = idle = await open();
          if (stopped) return c.close();
          const lost = new Promise<void>((resolve) => c.once('close', () => resolve()));
          await c.mailboxOpen('INBOX', { readOnly: true });
          for (const ev of ['exists', 'expunge', 'flags'] as const) c.on(ev, onChange);
          delay = 5_000;
          onState(null);
          onChange(); // catch up on whatever happened while disconnected
          while (!stopped && c.usable) await Promise.race([c.idle(), lost]);
          throw new Error(t('The connection was interrupted.'));
        } catch (e) {
          idle?.close();
          idle = null;
          if (stopped) return;
          onState(e as Error);
          if (e instanceof AuthError) return;
          timer = setTimeout(run, delay);
          delay = Math.min(delay * 2, 5 * 60_000);
        }
      };
      void run();
      return () => { stopped = true; clearTimeout(timer); idle?.close(); };
    },

    listFolders,
    async createFolder(parent, name) {
      const c = await client();
      await c.mailboxCreate(parent ? [...await delimiterPath(c, parent), name] : name).catch((e: unknown) => { throw readable(e, imap.host); });
    },
    async renameFolder(id, name) {
      const c = await client();
      const parts = await delimiterPath(c, id);
      await c.mailboxRename(id, [...parts.slice(0, -1), name]).catch((e: unknown) => { throw readable(e, imap.host); });
    },
    async deleteFolder(id) { await (await client()).mailboxDelete(id).catch((e: unknown) => { throw readable(e, imap.host); }); },

    sync, search,
    setFlags: (folder, ids, flags) => inFolder(folder, async (c) => {
      const pairs: [string, boolean | undefined][] = [['\\Seen', flags.seen], ['\\Flagged', flags.flagged], ['\\Answered', flags.answered]];
      for (const [flag, on] of pairs) {
        if (on === true) await c.messageFlagsAdd(range(ids), [flag], { uid: true });
        else if (on === false) await c.messageFlagsRemove(range(ids), [flag], { uid: true });
      }
    }),
    move: (folder, ids, target) => inFolder(folder, async (c) => {
      const r = await c.messageMove(range(ids), target, { uid: true });
      if (!r) throw new Error(t('The server refused to move the message.'));
      return new Map(ids.map((id) => { const uid = r.uidMap?.get(Number(id)); return [id, uid ? String(uid) : null]; }));
    }),
    remove: (folder, ids) => inFolder(folder, async (c) => {
      if (!(await c.messageDelete(range(ids), { uid: true }))) throw new Error(t('The server refused to delete the message.'));
    }),
    source,
    getAttachment: async (folder, id, index) => attachmentFromMime(await source(folder, id), Number(index)),
    send,
    async importMail(folder, raw, date) { if (!(await (await client()).append(folder, raw, ['\\Seen'], new Date(date)))) throw new Error(t('The server refused to store the message.')); },
    async saveDraft(folder, mail, previous) {
      const c = await client();
      const r = await c.append(folder, await buildMime(mail, { keepBcc: true }), ['\\Draft', '\\Seen']);
      if (!r) throw new Error(t('The draft could not be saved.'));
      if (previous) await inFolder(folder, (cc) => cc.messageDelete(previous, { uid: true }));
      return r.uid ? String(r.uid) : null;
    },
  };

  async function delimiterPath(c: ImapFlow, path: string): Promise<string[]> {
    const f = (await c.list()).find((x) => x.path === path);
    return path.split(f?.delimiter || '/');
  }
}
