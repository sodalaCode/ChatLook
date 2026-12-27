import ICAL from 'ical.js';

// ical.js looks for the next date until it finds one. A rule that never applies ("every day that is 30 February") or a
// definition with a date for every second would therefore stop the whole program, and both can come with a stranger's mail.
const PER_SERIES = 60_000, PER_CHECK = 20_000;
export interface Budget { left: number }
let shared: Budget | null = null;

class BoundedIterator extends ICAL.RecurIterator {
  // No initial value: the constructor of the base class already iterates.
  declare budget: Budget | undefined;
  spend(n: number) {
    const b = this.budget ??= shared ?? { left: PER_SERIES };
    b.left -= n;
    if (!(b.left >= 0)) throw new Error('The recurrence takes too long to work out.');
  }
  override check_contracting_rules() { this.spend(1); return super.check_contracting_rules(); }
  override increment_monthday(inc: number) { this.spend(inc); super.increment_monthday(inc); }
  override increment_month() { this.spend(1); super.increment_month(); }
  override increment_year(inc: number) { this.spend(5); super.increment_year(inc); }
}
// ical.js itself also calls this, for the definitions of time zones.
ICAL.Recur.prototype.iterator = function (this: InstanceType<typeof ICAL.Recur>, start) { return new BoundedIterator({ rule: this, dtstart: start }); };

/** Everything that is worked out inside `run` shares one limit. */
export function bounded<T>(steps: number | Budget, run: () => T): T {
  const before = shared;
  shared = typeof steps === 'number' ? { left: steps } : steps;
  try { return run(); } finally { shared = before; }
}

export const startTime = (local: string) => (local.length === 10 ? ICAL.Time.fromDateString(local) : ICAL.Time.fromDateTimeString(`${local}:00`));

/** Whether a series can be shown in a calendar: its dates can be found, and there are at most 24 of them a day. */
export function usableRule(rule: string, local: string): boolean {
  if (rule.length > 1_000) return false;
  try {
    return bounded(PER_CHECK, () => {
      const it = ICAL.Recur.fromString(rule).iterator(startTime(local));
      let first: number | null = null;
      for (let i = 0; i <= 24; i++) {
        const at = it.next()?.toJSDate().getTime();
        if (at === undefined) return true;
        first ??= at;
        if (i === 24) return at - first >= 86_400_000;
      }
      return true;
    });
  } catch { return false; }
}

const gcd = (a: number, b: number): number => (b ? gcd(b, a % b) : a);
/** A later start from which the rule gives the same dates from `early` on. Old series need not be walked through from their first date then.
 *  It lies before `early`, because the start itself is always given as a date, even if the rule does not fit it. */
export function ahead(rule: InstanceType<typeof ICAL.Recur>, start: string, early: string): string {
  const n = rule.interval, parts = rule.parts as Record<string, unknown>, from = Date.parse(`${start.slice(0, 10)}T00:00:00Z`), to = Date.parse(`${early.slice(0, 10)}T00:00:00Z`) - 86_400_000;
  // A count begins at the first date, and a week number alone takes its day of the week from there.
  if (rule.count || parts['BYWEEKNO'] || !(Number.isInteger(n) && n > 0 && n <= 1_000) || !(to > from)) return start;
  const day = new Date(from);
  if (rule.freq === 'MONTHLY' || rule.freq === 'YEARLY') {
    // Whole leap cycles, so that the 29th, 30th and 31st stay possible.
    const months = rule.freq === 'MONTHLY' ? n * 48 / gcd(n, 48) : 12 * n * 4 / gcd(n, 4), end = new Date(to);
    const passed = (end.getUTCFullYear() - day.getUTCFullYear()) * 12 + end.getUTCMonth() - day.getUTCMonth() - 1, date = day.getUTCDate();
    if (passed < months) return start;
    day.setUTCMonth(day.getUTCMonth() + Math.floor(passed / months) * months);
    if (day.getUTCDate() !== date) return start;
  } else {
    const step = (rule.freq === 'WEEKLY' ? 7 : 1) * n;
    day.setUTCDate(day.getUTCDate() + Math.floor((to - from) / 86_400_000 / step) * step);
  }
  return day.toISOString().slice(0, 10) + start.slice(10);
}
