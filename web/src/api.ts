import { keepPreviousData, QueryClient, useQuery } from '@tanstack/react-query';
import { isRtl, locale, setLanguage, t } from '../../shared/i18n.ts';
import type { Address, Bootstrap, CalendarOccurrence, ComposeMode, ComposePayload, Folder, MessageFull, MessageSummary, ServerEvent } from '../../shared/types.ts';
import { replySignature } from '../../shared/signature.ts';
import type { UiState } from './ui.tsx';

export async function api<T = unknown>(method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE', path: string, body?: unknown): Promise<T> {
  const r = await fetch(`/api${path}`, { method, ...(body === undefined ? {} : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }) })
    .catch(() => { throw new Error(t('ChatLook does not respond. Is the program still running?')); });
  if (r.ok) return r.json() as Promise<T>;
  throw new Error(((await r.json().catch(() => null)) as { error?: string } | null)?.error ?? t('The request failed.'));
}
export const queries = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, retry: 1, refetchOnWindowFocus: false } } });
export const useGet = <T,>(key: string, path: string | null, more: { refetchInterval?: number } = {}) =>
  useQuery({ queryKey: [key, path], queryFn: () => api<T>('GET', path!), enabled: path !== null, placeholderData: keepPreviousData, ...more });
export const refresh = (...keys: string[]) => { for (const k of keys) void queries.invalidateQueries({ queryKey: [k] }); };
/** Loads the chosen language along with the data, so that nothing is ever drawn in the wrong one. */
export const useBoot = () => useQuery({
  queryKey: ['boot', '/bootstrap'],
  queryFn: async () => { const boot = await api<Bootstrap>('GET', '/bootstrap'); await setLanguage(boot.language, [boot.locale]);
    // Servers call this one folder INBOX in every language; the others have the names given to them there.
    for (const f of boot.folders) if (f.role === 'inbox') f.name = t('Inbox');
    return boot; },
}).data;

const AFFECTED: Record<ServerEvent['type'], string[]> = {
  mail: ['boot', 'list', 'thread', 'drafts', 'today'], accounts: ['boot'], outbox: ['outbox', 'boot', 'thread'], calendar: ['calendar', 'thread', 'today'], contacts: ['contacts'],
  tasks: ['tasks', 'today'], followups: ['today'], settings: ['boot', 'ai'], update: ['update'], ai: ['list', 'thread', 'boot', 'today'], notify: [],
};
export function listen(onNotify: (n: Extract<ServerEvent, { type: 'notify' }>) => void): () => void {
  let pending = new Set<string>(), timer: number | undefined, opened = false;
  const flush = () => { timer = undefined; refresh(...pending); pending = new Set(); };
  const others = new BroadcastChannel('events'), gone = new AbortController();
  /** null: events may have been missed while disconnected. */
  const take = (e: ServerEvent | null) => {
    if (!e) return void queries.invalidateQueries();
    if (e.type === 'notify') return onNotify(e);
    AFFECTED[e.type].forEach((k) => pending.add(k));
    timer ??= window.setTimeout(flush, 120);
  };
  others.onmessage = (m: MessageEvent<ServerEvent | null>) => take(m.data);
  const open = () => {
    const source = new EventSource('/api/events'), tell = (e: ServerEvent | null) => { take(e); others.postMessage(e); };
    source.onopen = () => { if (opened) tell(null); opened = true; };
    source.onmessage = (m) => tell(JSON.parse(m.data as string) as ServerEvent);
    gone.signal.addEventListener('abort', () => source.close());
  };
  // Browsers allow six connections to a server for all windows together, and this one never ends. So only one window has it
  // and passes on what it hears; when it closes, the next one takes over.
  const held = (lock: Lock | null): Promise<void> => {
    if (gone.signal.aborted) return Promise.resolve();
    if (lock) { open(); return new Promise((done) => gone.signal.addEventListener('abort', () => done())); }
    opened = true;
    return navigator.locks.request('events', { signal: gone.signal }, held);
  };
  if (navigator.locks) navigator.locks.request('events', { ifAvailable: true }, held).catch(() => {}); else open(); // without: another computer's address, not encrypted
  return () => { gone.abort(); others.close(); clearTimeout(timer); };
}

// ---- formatting ----
const same = (a: Date, b: Date) => a.toDateString() === b.toDateString();
/** Keeps "8:00 AM" and "47 KB" together where the text around them runs from right to left. */
const isolate = (s: string) => (isRtl() ? `\u2068${s}\u2069` : s);
const formats = new Map<string, Intl.DateTimeFormat>();
/** Making a format takes far longer than using it, and a long list needs thousands. The offset makes a new one after travelling. */
function format(ms: number, options: Intl.DateTimeFormatOptions): string {
  if (!Number.isFinite(ms)) return '';
  const key = `${locale()} ${new Date().getTimezoneOffset()} ${JSON.stringify(options)}`;
  let f = formats.get(key);
  if (!f) formats.set(key, f = new Intl.DateTimeFormat(locale(), options));
  return f.format(ms);
}
export const time = (ms: number) => isolate(format(ms, { timeStyle: 'short' }));
export function when(ms: number): string {
  const d = new Date(ms), now = new Date();
  if (same(d, now)) return time(ms);
  if (Math.abs(now.getTime() - ms) < 6 * 86_400_000) return `${format(ms, { weekday: 'short' })} ${time(ms)}`;
  return format(ms, { day: '2-digit', month: '2-digit', year: d.getFullYear() === now.getFullYear() ? undefined : '2-digit' });
}
export const longDate = (ms: number) => format(ms, { weekday: 'short', day: 'numeric', month: 'long', year: 'numeric', hour: 'numeric', minute: '2-digit' });
export function dayGroup(ms: number): string {
  const start = new Date(); start.setHours(0, 0, 0, 0);
  const days = Math.ceil((start.getTime() - ms) / 86_400_000);
  if (days <= 0) return t('Today');
  if (days === 1) return t('Yesterday');
  if (days < 7) return t('Last 7 days');
  return format(ms, { month: 'long', year: 'numeric' });
}
export const size = (n: number) => isolate(n < 1024 ? `${n} B` : n < 1_048_576 ? `${Math.round(n / 1024)} KB` : `${(n / 1_048_576).toLocaleString(locale(), { maximumFractionDigits: 1 })} MB`);
export const nameOf = (a: Address) => a.name || a.address;
export const isoDay = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
export const isoLocal = (d: Date) => `${isoDay(d)}T${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
/** All-day events are stored as UTC days; everything on screen uses local days. */
export const startOf = (e: CalendarOccurrence) => (e.allDay ? new Date(`${new Date(e.start).toISOString().slice(0, 10)}T00:00:00`) : new Date(e.start));
export const endOf = (e: CalendarOccurrence) => (e.allDay ? new Date(`${new Date(e.end).toISOString().slice(0, 10)}T00:00:00`) : new Date(e.end));
export const escapeHtml = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);
export const textToHtml = (s: string) => s.trim().split(/\n{2,}/).map((p) => `<p>${escapeHtml(p).replace(/\n/g, '<br>')}</p>`).join('');

export function parseAddresses(input: string): Address[] {
  return (input.match(/(?:"[^"]*"|[^,;"])+/g) ?? []).map((s) => s.trim()).filter(Boolean).map((s) => {
    const m = /^"?([^"<]*?)"?\s*<([^<>]+)>$/.exec(s);
    return m ? { name: m[1]!.trim(), address: m[2]!.trim() } : { name: '', address: s };
  });
}
export const validAddress = (a: string) => /^[^\s@<>,;]+@[^\s@<>,;]+$/.test(a);
export const readBase64 = (f: Blob) => new Promise<string>((ok, fail) => {
  const r = new FileReader();
  r.onload = () => ok((r.result as string).split(',')[1] ?? '');
  r.onerror = () => fail(new Error(t('The file could not be read.')));
  r.readAsDataURL(f);
});

const ROLE_ORDER = ['inbox', 'drafts', 'sent', 'archive', 'junk', 'trash'];
/** Depth-first list of an account's folders, standard folders first. */
export function folderTree(folders: Folder[], accountId: number): { folder: Folder; depth: number }[] {
  const mine = folders.filter((f) => f.accountId === accountId), ids = new Set(mine.map((f) => f.id));
  const rank = (f: Folder) => { const i = ROLE_ORDER.indexOf(f.role ?? ''); return i < 0 ? 99 : i; };
  const walk = (parent: number | null, depth: number): { folder: Folder; depth: number }[] => mine
    .filter((f) => (f.parentId && ids.has(f.parentId) ? f.parentId : null) === parent)
    .sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name, locale())).flatMap((folder) => [{ folder, depth }, ...walk(folder.id, depth + 1)]);
  return walk(null, 0);
}

// ---- composing ----
export const SIGNATURE_FILE = /\.p7[ms]$/i;
export function isOwn(boot: Bootstrap, accountId: number, address: string): boolean {
  const a = boot.accounts.find((x) => x.id === accountId), x = address.toLowerCase();
  return !!a && [a.email, ...a.aliases.map((y) => y.address)].some((y) => y.toLowerCase() === x);
}
/** The account new messages go out from, unless the folder in view belongs to another one. */
export const mainAccount = (boot: Bootstrap, folderId?: number) => { const id = folderId ? boot.folders.find((f) => f.id === folderId)?.accountId : boot.settings.defaultAccount; return boot.accounts.find((a) => a.id === id) ?? boot.accounts[0]!; };
export const emptyMail = (accountId: number, signature = ''): ComposePayload => ({
  accountId, mode: 'new', to: [], cc: [], bcc: [], subject: '', html: signature ? `<p></p><p></p>${signature}` : '', relatedMessageId: null, includeQuote: false,
  forwardAttachmentIds: [], attachments: [], importance: 'normal', requestReadReceipt: false,
});
export function answer(m: MessageFull, mode: ComposeMode, boot: Bootstrap, text = ''): ComposePayload {
  const account = boot.accounts.find((a) => a.id === m.accountId)!;
  const mineToo = (address: string) => isOwn(boot, account.id, address), not = (list: Address[], skip: Address[]) => list.filter((a) => !mineToo(a.address) && !skip.some((s) => s.address.toLowerCase() === a.address.toLowerCase()));
  const mine = mineToo(m.from.address);
  // Whoever wrote to a further address gets the answer from there.
  const used = [...(mine ? [m.from] : []), ...m.to, ...m.cc].find((a) => mineToo(a.address))?.address.toLowerCase();
  const to = mode === 'forward' ? [] : mine ? m.to : m.replyTo.length ? m.replyTo : [m.from];
  const prefix = mode === 'forward' ? t('FW') : t('RE');
  return {
    ...emptyMail(account.id), from: used && used !== account.email.toLowerCase() ? used : null, mode, encrypt: m.smime === 'sealed' && mode !== 'forward', to: mode === 'replyAll' && !mine ? [...to, ...not(m.to, to)] : to, cc: mode === 'replyAll' ? not(m.cc, to) : [],
    subject: new RegExp(`^(${mode === 'forward' ? 'FW|FWD|WG|TR|RV|I|ENC|İLT|转发|轉寄' : 'RE|AW|R|RES|YNT|回复|答复|回覆'})[:：]`, 'i').test(m.subject) ? m.subject : `${prefix}: ${m.subject}`,
    html: `${text ? textToHtml(text) : '<p></p><p></p>'}${replySignature(account)}`, relatedMessageId: m.id, includeQuote: true,
    forwardAttachmentIds: mode === 'forward' ? m.attachments.filter((a) => !a.inline && !SIGNATURE_FILE.test(a.filename)).map((a) => a.id) : [],
  };
}
/** Changes mails. What only moved them can be taken back for a few seconds. */
export async function change(ui: UiState, ids: number[], action: object, done?: string): Promise<boolean> {
  const seen = () => refresh('list', 'boot', 'thread', 'today');
  const r = await ui.attempt(api<{ undo: number | null; error?: string }>('POST', '/messages/actions', { ids, action }));
  if (r && (done || r.error)) ui.toast(r.error ?? done!, r.undo ? { error: !!r.error,  ms: 8000, action: { label: t('Undo'), run: () => void ui.attempt(api('POST', '/messages/undo', { undo: r.undo })).then(seen) } } : { error: !!r.error });
  seen();
  return !!r;
}
/** A message in a window of its own, one window per message. */
export const openWindow = (id: number): void => { if (!window.open(`/#/message/${id}`, `message-${id}`, 'popup,width=960,height=760')) location.hash = '#/mail'; };
/** A message being written in a window of its own. Replies need room for the original beside them. */
export const openDraft = (id: number, wide = false, cursor = 0, blank = false): boolean => !!window.open(`/#/compose/${id}${cursor ? `?at=${cursor}${blank ? '&blank' : ''}` : ''}`, `compose-${id}`, `popup,width=${Math.min(wide ? 1240 : 860, screen.availWidth)},height=${Math.min(800, screen.availHeight)}`);
/** What a window of its own tells the main one: what it did before it closed, so that this can be undone, or what is to be seen there. */
export interface Left { ids?: number[]; done?: string; error?: string; undo?: number | null; sent?: { ids: number[]; sendAt: number | null; payload: ComposePayload }; go?: [page: string, detail: string]; want?: number }
export const tell = (x: Left): void => { const channel = new BroadcastChannel('left'); channel.postMessage(x); channel.close(); };
/** Everything the rows of a list stand for. Not more: what a filter or the other half of the inbox hides is not touched, either. */
export const idsOf = (rows: MessageSummary[]): number[] => [...new Set(rows.flatMap((r) => r.threadIds ?? [r.id]))];
