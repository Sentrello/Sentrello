import { organizations } from "./auth-schema";
import { db, eq } from "./index";

/**
 * Where a business is, in time.
 *
 * Anything that acts at a *time of day* has to know: an automation chasing
 * quiet deals every Monday at nine, a report of "yesterday", a shift that ends
 * at midnight. A server rented in another country is the ordinary case for a
 * business paying for hosting, and nine o'clock there is not nine o'clock here.
 *
 * **An IANA name, never an offset.** "America/New_York" rather than "-05:00",
 * because an offset is wrong for half the year and the business that wrote it
 * down means the same nine o'clock in March and in November.
 */

// Asked on every `timezoneFor`; a formatter is too dear to build each time.
const knownZones = new Map<string, boolean>();

/**
 * Whether this machine can actually resolve a timezone.
 *
 * A name the runtime does not know does not fail loudly — the calculation falls
 * back to the server's own — so a business that typed "EST" would find its
 * reminders going out at the wrong hour with nothing anywhere saying why. This
 * is what lets a screen refuse it while somebody is still looking at the form.
 */
export function knownTimezone(name: string): boolean {
  let known = knownZones.get(name);
  if (known === undefined) {
    try {
      new Intl.DateTimeFormat("en-GB", { timeZone: name });
      known = true;
    } catch {
      known = false;
    }
    knownZones.set(name, known);
  }
  return known;
}

/** The business's own, or the server's when it has not said. */
export async function timezoneFor(
  orgId: string,
  /** The caller's transaction, so a read inside one takes no second connection. */
  conn: Pick<typeof db, "select"> = db,
): Promise<string | null> {
  const [org] = await conn
    .select({ timezone: organizations.timezone })
    .from(organizations)
    .where(eq(organizations.id, orgId))
    .limit(1);
  const zone = org?.timezone ?? null;
  return zone && knownTimezone(zone) ? zone : null;
}

/**
 * The wall-clock parts of a moment, where the business is.
 *
 * Returned as numbers rather than a Date, deliberately. A Date is a moment, and
 * "what is the hour there" is not a moment — building a Date "in" a timezone is
 * the operation that does not exist and the mistake everybody makes trying.
 * Whoever is deciding whether nine o'clock has come round wants the hour, and
 * that is what this gives them.
 */
export function partsIn(
  when: Date,
  zone: string | null,
): {
  year: number;
  month: number;
  day: number;
  hours: number;
  minutes: number;
  weekday: number;
} {
  /*
   * **No zone set means UTC, never the server's clock.**
   *
   * This read `getHours()` and friends, and the test beside it argued for that:
   * no timezone means the server's own, which is what a box in the office
   * wants. The reasoning is real and the cost was higher. An organization has
   * no timezone until somebody fills one in, so the fallback is the *default*
   * state of a fresh instance rather than an edge — and in that state the same
   * instance answered "has nine o'clock come round" differently depending on
   * what `TZ` the container was started with. A business's own hours moving
   * because somebody restarted a machine is not a thing anybody can debug.
   *
   * UTC is the one answer that is the same everywhere, which makes it the only
   * safe thing to assume when nobody has said. It is also what the platform's
   * date rule already promised in writing. James, 3 October 2026: fix it to
   * UTC, and have onboarding ask for the timezone so this is never what a real
   * business is running on.
   */
  const where = zone ?? "UTC";

  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: where,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    weekday: "short",
    hour12: false,
  }).formatToParts(when);

  const get = (type: string) =>
    Number(parts.find((part) => part.type === type)?.value ?? "0");

  const days = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
  const weekdayName = (
    parts.find((part) => part.type === "weekday")?.value ?? ""
  )
    .slice(0, 3)
    .toLowerCase();

  return {
    year: get("year"),
    month: get("month"),
    day: get("day"),
    /*
     * Midnight reads as 24 in some runtimes with hour12 false, which is the
     * same instant and a different number — and a rule set for midnight would
     * never come round.
     */
    hours: get("hour") % 24,
    minutes: get("minute"),
    weekday: Math.max(0, days.indexOf(weekdayName)),
  };
}

/**
 * The moment that is this wall-clock time, where the business is.
 *
 * There is no way to construct a Date from parts in another zone directly, so
 * this reads the zone's offset a day either side and tries both. Almost always
 * they agree and there is one answer. On the two nights a year they do not,
 * the wall clock names either no moment or two, and the rule is the same in
 * every zone:
 *
 * - **A time the clock skips is the moment it jumps past it.** Half past two on
 *   the morning New York springs forward is 03:30 new time, the way an alarm
 *   set for half past two would be seen to go off.
 * - **A time the clock repeats is its first occurrence.** Half past one on the
 *   morning the clocks go back is the earlier of the two.
 *
 * Guessing and correcting, which this did before, also answered — but which
 * side of a gap it landed on depended on the sign of the zone's offset: New
 * York got 01:30, an hour before the time asked for, and London the hour
 * after; and in the repeated hour New York took the first and London the
 * second.
 *
 * Parts out of range roll over the way `Date.UTC` rolls them: month 0 is
 * December of the year before, day 32 of January is the 1st of February.
 */
export function momentAt(
  parts: {
    year: number;
    month: number;
    day: number;
    hours: number;
    minutes: number;
  },
  zone: string | null,
): Date {
  const asUtc = Date.UTC(
    parts.year,
    parts.month - 1,
    parts.day,
    parts.hours,
    parts.minutes,
  );
  // The inverse of `partsIn`, and it has to agree with it about an unset zone
  // or a round trip moves the time. UTC both ways — see the note there.
  if (!zone) return new Date(asUtc);

  // How far the zone's clock reads ahead of UTC at a moment. Whole minutes in,
  // whole minutes out, which is all `partsIn` carries.
  const offset = (at: number) => {
    const seen = partsIn(new Date(at), zone);
    return (
      Date.UTC(seen.year, seen.month - 1, seen.day, seen.hours, seen.minutes) -
      at
    );
  };
  const day = 86_400_000;
  const before = asUtc - offset(asUtc - day);
  const after = asUtc - offset(asUtc + day);
  const reads = (at: number) => offset(at) + at === asUtc;

  // Both real: the repeated hour, and the earlier is the first occurrence.
  // Neither: the gap, and the old offset carries the time past it.
  const valid = [before, after].filter(reads);
  return new Date(valid.length ? Math.min(...valid) : before);
}

/**
 * A moment, written the way a person would say it.
 *
 * For prose: a note on a customer's timeline, a line in an email, anything a
 * human reads rather than a column a machine sorts. **Never for storage**, and
 * never for an API answer — those stay ISO, which is what a client parses.
 *
 * It exists because an ISO timestamp reached a customer's timeline: "Booked
 * Puppy Foundations for 2026-10-06T15:00:00.000Z", on a screen a dog trainer
 * reads. That was one `toISOString()` in one module, and the next one would
 * have been written the same way for want of anywhere to look.
 *
 * **In the business's own zone**, because the customer was booked at three in
 * the afternoon where the business is, not wherever the server happens to be;
 * an unset zone is UTC, like everything else here. **And in the business's own
 * convention**, which is the seller's: a shop in Denver reads "3:00 pm" and one
 * in Manchester reads "15:00", and the locale is the same one money is written
 * with — `moneyLocale(countryCode)`. Defaults to `en-GB` only because something
 * has to; pass the locale wherever the country is known.
 */
export function whenInWords(
  when: Date,
  zone: string | null,
  locale = "en-GB",
): string {
  return new Intl.DateTimeFormat(locale, {
    timeZone: zone ?? "UTC",
    day: "numeric",
    month: "long",
    year: "numeric",
    hour: "numeric",
    minute: "2-digit",
  }).format(when);
}

/**
 * `2026-03-31` → the first instant of that day, in UTC.
 *
 * Not the last instant, despite how it reads: `plan()` in the accounting
 * year-end close adds one day to a previous year end's `dayFrom` to get the
 * start of the next period, and that arithmetic only lands on midnight
 * because this is midnight. The year-end close gets the *last* instant of
 * the closing date from its own local `endOfDay()`, deliberately a different
 * function — this one is start-of-day everywhere it is used.
 */
export function dayFrom(value: unknown): Date | null {
  /*
   * The day *named* at the front, so a full timestamp gives up its date rather
   * than being refused — `2026-10-15T20:00:00-05:00` is the 15th to whoever
   * typed it, and stored as the instant it would be the 16th in UTC, which is
   * the day the aging buckets and every comparison would then read.
   */
  const named =
    typeof value === "string"
      ? /^(\d{4}-\d{2}-\d{2})(?:[T ]|$)/.exec(value.trim())?.[1]
      : undefined;
  if (!named) return null;
  return dateFrom(`${named}T00:00:00.000Z`);
}

/**
 * The exclusive upper bound of a date-only filter: the midnight after the day.
 *
 * "to 15 September" means the whole of the fifteenth, not its first second —
 * and the same five lines were written out in four modules, each reading the
 * value with a bare `new Date`. A nonsense `to` therefore became an Invalid
 * Date and the list answered 500 "something went wrong" to `to=not-a-date`,
 * which is an ordinary typing mistake in a query string. Here it is one
 * function, and it refuses what it cannot read.
 */
export function dayAfter(value: unknown): Date {
  const day = demandDay(value);
  return new Date(day.getTime() + 86_400_000);
}

/**
 * `dayFrom`, insisting — a 400 through `app.onError`, like `demandDate`.
 *
 * Reach for this wherever a *day* is being stored: a due date, a validity, an
 * expiry, the date on a journal entry. `demandDate` is for a moment.
 */
export function demandDay(value: unknown): Date {
  const day = dayFrom(value);
  if (!day) {
    throw new UnreadableDateError(`"${String(value)}" is not a real date`);
  }
  return day;
}

/**
 * A date somebody typed, refusing a day that never existed.
 *
 * `new Date` rolls an impossible day *forward* without complaint: the 30th of
 * February becomes the 2nd of March, `2024-02-29` is a real day and
 * `2026-02-29` is the 1st of March. A shape check of `YYYY-MM-DD` cannot see
 * the difference, and neither can anything downstream — by then it is a
 * perfectly valid date, in the wrong month.
 *
 * That matters here more than it would elsewhere, because a date in this
 * product decides *which period a figure lands in*: an accounting period, a
 * VAT quarter, a US filing period, a retention window, a statement window. A
 * day that rolls silently puts money in a month nobody chose and passes every
 * check after it.
 *
 * The test is a round trip. A day that does not format back to the one it was
 * given was never that day. The month and year need no such check — `new Date`
 * already refuses `2026-13-01` and `2026-00-10` outright.
 */
export function dateFrom(value: unknown): Date | null {
  if (typeof value !== "string") return null;
  const text = value.trim();
  const parsed = new Date(text);
  if (Number.isNaN(parsed.getTime())) return null;

  const named = /^(\d{4}-\d{2}-\d{2})/.exec(text)?.[1];
  if (named) {
    const probe = new Date(`${named}T00:00:00.000Z`);
    if (
      Number.isNaN(probe.getTime()) ||
      probe.toISOString().slice(0, 10) !== named
    ) {
      return null;
    }
  }
  return parsed;
}

/**
 * A date that is not readable is a 400, wherever it was read.
 *
 * Thrown rather than returned so that the places a date is parsed *deep* in a
 * request — a list filter, a report period, a query parameter three functions
 * below the route — can refuse without every one of them growing its own
 * error path. `app.onError` turns this into a 400 carrying the value that was
 * wrong, which is the difference between a form somebody can correct and a
 * filter that quietly went missing.
 *
 * **It carries its own status**, so the module SDK's test harness answers it
 * the way the host does. That handler reads a `status` off the error rather
 * than matching a list of classes — deliberately, so the SDK keeps its one
 * dependency — and this class had none, so the host said 400 and every module
 * test app said 500. A date refusal in a module was therefore unassertable:
 * the test either claimed the wrong status or stopped covering the rule,
 * which is exactly what the comment above that handler warns about. Found on
 * 2026-10-08 writing a test for two routes that are 400 in production.
 */
export class UnreadableDateError extends Error {
  readonly status = 400;
}

/** `dateFrom`, insisting. */
export function demandDate(value: unknown): Date {
  const date = dateFrom(value);
  if (!date) {
    throw new UnreadableDateError(`"${String(value)}" is not a real date`);
  }
  return date;
}

/**
 * A time somebody typed, read where the business is.
 *
 * `<input type="datetime-local">` sends `2026-10-12T09:00` and says nothing
 * about a zone — and **a zone-less date-time is parsed in the runtime's own
 * zone**, which in the shipped container is UTC. So a business in Denver that
 * scheduled a campaign for nine in the morning had it stored as nine UTC: three
 * in the morning where they are, and the screen then showed them three, because
 * the browser renders the instant in its own zone. Measured, not reasoned: the
 * same string parses six hours apart depending on `TZ`, which is the fault
 * `partsIn` exists to have stopped.
 *
 * So: a string that carries a zone — a trailing `Z`, or an offset — is an
 * instant and is taken as one, which is what an API caller sends and what the
 * product stores. A string that carries none is a wall clock, and a wall clock
 * belongs to the business's own zone rather than to whatever the server was
 * started with.
 *
 * Returns null for anything unreadable, like `dateFrom`, whose validation it
 * uses for the date half.
 */
export function momentTyped(value: unknown, zone: string | null): Date | null {
  if (typeof value !== "string") return null;
  const text = value.trim();

  const parts =
    /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::\d{2}(?:\.\d+)?)?$/.exec(
      text,
    );
  // No zone in it, so it is a wall clock. `dateFrom` first, so an impossible
  // date is still refused rather than rolled into the next month.
  if (parts) {
    if (!dateFrom(text)) return null;
    return momentAt(
      {
        year: Number(parts[1]),
        month: Number(parts[2]),
        day: Number(parts[3]),
        hours: Number(parts[4]),
        minutes: Number(parts[5]),
      },
      zone,
    );
  }
  return dateFrom(text);
}

/** `momentTyped`, insisting. */
export function demandMomentTyped(value: unknown, zone: string | null): Date {
  const when = momentTyped(value, zone);
  if (!when) {
    throw new UnreadableDateError(`"${String(value)}" is not a real date`);
  }
  return when;
}
