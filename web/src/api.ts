import { keepPreviousData, QueryClient, useQuery } from '@tanstack/react-query';
import type { Address, Bootstrap, ComposeMode, ComposePayload, Folder, MessageFull, MessageSummary, ServerEvent } from '../../shared/types.ts';

export async function api<T = unknown>(method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE', path: string, body?: unknown): Promise<T> {
  const r = await fetch(`/api${path}`, { method, ...(body === undefined ? {} : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }) })
    .catch(() => { throw new Error('ChatLook antwortet nicht. Läuft das Programm noch?'); });
  if (r.ok) return r.json() as Promise<T>;
  throw new Error(((await r.json().catch(() => null)) as { error?: string } | null)?.error ?? 'Die Anfrage ist fehlgeschlagen.');
}
export const queries = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, retry: 1, refetchOnWindowFocus: false } } });
export const useGet = <T,>(key: string, path: string | null, more: { refetchInterval?: number } = {}) =>
  useQuery({ queryKey: [key, path], queryFn: () => api<T>('GET', path!), enabled: path !== null, placeholderData: keepPreviousData, ...more });
export const refresh = (...keys: string[]) => { for (const k of keys) void queries.invalidateQueries({ queryKey: [k] }); };
export const useBoot = () => useGet<Bootstrap>('boot', '/bootstrap').data;

const AFFECTED: Record<ServerEvent['type'], string[]> = {
  mail: ['boot', 'list', 'thread', 'drafts'], accounts: ['boot'], outbox: ['outbox', 'boot'], calendar: ['calendar', 'thread'], contacts: ['contacts'],
  tasks: ['tasks'], settings: ['boot', 'ai'], update: ['update'], ai: ['list', 'thread', 'boot'], notify: [],
};
export function listen(onNotify: (n: Extract<ServerEvent, { type: 'notify' }>) => void): () => void {
  let pending = new Set<string>(), timer: number | undefined, opened = false;
  const flush = () => { timer = undefined; refresh(...pending); pending = new Set(); };
  const source = new EventSource('/api/events');
  source.onopen = () => { if (opened) void queries.invalidateQueries(); opened = true; }; // events may have been missed while disconnected
  source.onmessage = (m) => {
    const e = JSON.parse(m.data as string) as ServerEvent;
    if (e.type === 'notify') return onNotify(e);
    AFFECTED[e.type].forEach((k) => pending.add(k));
    timer ??= window.setTimeout(flush, 120);
  };
  return () => { source.close(); clearTimeout(timer); };
}

// ---- formatting ----
const same = (a: Date, b: Date) => a.toDateString() === b.toDateString();
export const time = (t: number) => new Date(t).toLocaleTimeString('de-DE', { hour: '2-digit', minute: '2-digit' });
export function when(t: number): string {
  const d = new Date(t), now = new Date();
  if (same(d, now)) return time(t);
  if (Math.abs(now.getTime() - t) < 6 * 86_400_000) return `${d.toLocaleDateString('de-DE', { weekday: 'short' })} ${time(t)}`;
  return d.toLocaleDateString('de-DE', { day: '2-digit', month: '2-digit', year: d.getFullYear() === now.getFullYear() ? undefined : '2-digit' });
}
export const longDate = (t: number) => new Date(t).toLocaleString('de-DE', { weekday: 'short', day: 'numeric', month: 'long', year: 'numeric', hour: '2-digit', minute: '2-digit' });
export function dayGroup(t: number): string {
  const start = new Date(); start.setHours(0, 0, 0, 0);
  const days = Math.ceil((start.getTime() - t) / 86_400_000);
  if (days <= 0) return 'Heute';
  if (days === 1) return 'Gestern';
  if (days < 7) return 'Letzte 7 Tage';
  return new Date(t).toLocaleDateString('de-DE', { month: 'long', year: 'numeric' });
}
export const size = (n: number) => (n < 1024 ? `${n} B` : n < 1_048_576 ? `${Math.round(n / 1024)} KB` : `${(n / 1_048_576).toLocaleString('de-DE', { maximumFractionDigits: 1 })} MB`);
export const nameOf = (a: Address) => a.name || a.address;
export const isoDay = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
export const isoLocal = (d: Date) => `${isoDay(d)}T${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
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
  r.onerror = () => fail(new Error('Die Datei konnte nicht gelesen werden.'));
  r.readAsDataURL(f);
});

const ROLE_ORDER = ['inbox', 'drafts', 'sent', 'archive', 'junk', 'trash'];
/** Depth-first list of an account's folders, standard folders first. */
export function folderTree(folders: Folder[], accountId: number): { folder: Folder; depth: number }[] {
  const mine = folders.filter((f) => f.accountId === accountId), ids = new Set(mine.map((f) => f.id));
  const rank = (f: Folder) => { const i = ROLE_ORDER.indexOf(f.role ?? ''); return i < 0 ? 99 : i; };
  const walk = (parent: number | null, depth: number): { folder: Folder; depth: number }[] => mine
    .filter((f) => (f.parentId && ids.has(f.parentId) ? f.parentId : null) === parent)
    .sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name, 'de')).flatMap((folder) => [{ folder, depth }, ...walk(folder.id, depth + 1)]);
  return walk(null, 0);
}

// ---- composing ----
export const emptyMail = (accountId: number, signature = ''): ComposePayload => ({
  accountId, mode: 'new', to: [], cc: [], bcc: [], subject: '', html: signature ? `<p></p><p></p>${signature}` : '', relatedMessageId: null, includeQuote: false,
  forwardAttachmentIds: [], attachments: [], importance: 'normal', requestReadReceipt: false,
});
export function answer(m: MessageFull, mode: ComposeMode, boot: Bootstrap, text = ''): ComposePayload {
  const account = boot.accounts.find((a) => a.id === m.accountId)!;
  const own = account.email.toLowerCase(), not = (list: Address[], skip: Address[]) => list.filter((a) => a.address.toLowerCase() !== own && !skip.some((s) => s.address.toLowerCase() === a.address.toLowerCase()));
  const mine = m.from.address.toLowerCase() === own;
  const to = mode === 'forward' ? [] : mine ? m.to : m.replyTo.length ? m.replyTo : [m.from];
  const prefix = mode === 'forward' ? 'WG' : 'AW';
  return {
    ...emptyMail(account.id), mode, to: mode === 'replyAll' && !mine ? [...to, ...not(m.to, to)] : to, cc: mode === 'replyAll' ? not(m.cc, to) : [],
    subject: new RegExp(`^(${mode === 'forward' ? 'WG|FW|FWD' : 'AW|RE'}):`, 'i').test(m.subject) ? m.subject : `${prefix}: ${m.subject}`,
    html: `${text ? textToHtml(text) : '<p></p><p></p>'}${account.signature}`, relatedMessageId: m.id, includeQuote: true,
    forwardAttachmentIds: mode === 'forward' ? m.attachments.filter((a) => !a.inline).map((a) => a.id) : [],
  };
}
/** Everything a row in the list stands for: the whole conversation within the same folder. */
export async function idsOf(rows: MessageSummary[]): Promise<number[]> {
  const all = await Promise.all(rows.map(async (r) => (r.threadCount < 2 ? [r.id]
    : (await api<MessageFull[]>('GET', `/messages/${r.id}/thread`)).filter((m) => m.folderId === r.folderId).map((m) => m.id))));
  return [...new Set(all.flat())];
}
