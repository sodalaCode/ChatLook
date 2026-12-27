const formats = new Map<string, Intl.DateTimeFormat>();
function format(tz: string) {
  let f = formats.get(tz);
  if (!f) formats.set(tz, (f = new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric' })));
  return f;
}
export function validTz(tz: string | null | undefined): string | null {
  if (!tz) return null;
  try { format(tz); return tz; } catch { return null; }
}
const pad = (n: number, l = 2) => String(n).padStart(l, '0');

/** Epoch ms -> wall clock "2026-12-27T10:00" in the zone. */
export function utcToLocal(ms: number, tz: string): string {
  const p = Object.fromEntries(format(tz).formatToParts(ms).map((x) => [x.type, Number(x.value)]));
  return `${pad(p['year']!, 4)}-${pad(p['month']!)}-${pad(p['day']!)}T${pad(p['hour']!)}:${pad(p['minute']!)}`;
}
const asUtc = (local: string) => Date.parse(`${local.length === 10 ? `${local}T00:00` : local.slice(0, 16)}:00Z`);

/** Wall clock -> epoch ms. Times skipped by the DST change move forward, ambiguous ones use the first occurrence. */
export function localToUtc(local: string, tz: string): number {
  const wanted = asUtc(local);
  const offset = (t: number) => asUtc(utcToLocal(t, tz)) - t;
  const before = offset(wanted - 86_400_000), after = offset(wanted + 86_400_000);
  for (const o of before === after ? [before] : [Math.max(before, after), Math.min(before, after)]) {
    if (asUtc(utcToLocal(wanted - o, tz)) === wanted) return wanted - o;
  }
  return wanted - before;
}
/** Shifts a wall clock value by the time between two others; used to keep the duration of occurrences. */
export const localDiff = (a: string, b: string) => asUtc(b) - asUtc(a);
export const addLocal = (local: string, ms: number) => {
  const s = new Date(asUtc(local) + ms).toISOString().slice(0, 16);
  return local.length === 10 ? s.slice(0, 10) : s;
};
