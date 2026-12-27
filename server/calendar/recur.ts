import ICAL from 'ical.js';

// ical.js looks for the next date until it finds one. A rule that never applies ("every day that is 30 February") or a
// definition with a date for every second would therefore stop the whole program, and both can come with a stranger's mail.
const PER_SERIES = 60_000, PER_CHECK = 20_000;
interface Budget { left: number }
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
export function bounded<T>(steps: number, run: () => T): T {
  const before = shared;
  shared = { left: steps };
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
