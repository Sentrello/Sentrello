/**
 * Slot generation.
 *
 * Everything here is pure and works in UTC instants. Business hours are
 * wall-clock times in the organisation's timezone — "we open at nine" means
 * nine where the business is, not nine UTC — so converting between the two is
 * the whole problem, and it is the part a booking system cannot afford to get
 * wrong. Nobody forgives software that books them for 3am.
 */

export interface BusinessHour {
  /** 0 = Sunday … 6 = Saturday, matching Date#getUTCDay */
  weekday: number;
  /** "09:00" in the organisation's timezone */
  opensAt: string;
  /** "17:00" */
  closesAt: string;
}

export interface Busy {
  startsAt: Date;
  endsAt: Date;
}

/**
 * A date that does not follow the week.
 *
 * Closed, or open at different times. Both are "this date is not what the
 * pattern says", and a schedule that can only express the first sends somebody
 * to edit their weekly hours twice a year and forget to put them back.
 */
export interface DateOverride {
  /** A local date in the same zone as the hours: "2026-12-24". */
  onDate: string;
  closed: boolean;
  startsAt?: string | null;
  endsAt?: string | null;
}

export interface SlotOptions {
  date: string; // "2026-08-14", a local date in the organisation's timezone
  timeZone: string; // IANA, e.g. "America/Denver"
  hours: BusinessHour[];
  /** Dates that do not follow the week. */
  overrides?: DateOverride[];
  durationMinutes: number;
  /** gap enforced after each booking, e.g. travel or cleanup */
  bufferMinutes?: number;
  /**
   * And before it.
   *
   * The walk from the car park is not the appointment, but it is time the
   * business cannot sell twice. Held apart from the after-buffer because they
   * are different amounts for the same job — five minutes to arrive, twenty to
   * clean up.
   */
  bufferBeforeMinutes?: number;
  /** No slot after this instant is offered — the end of the booking window. */
  notAfter?: Date;
  /** how far apart candidate start times are; defaults to the duration */
  stepMinutes?: number;
  busy?: Busy[];
  /** slots starting before this are not offered */
  notBefore?: Date;
  /** minimum notice, e.g. no bookings within the next 2 hours */
  leadTimeMinutes?: number;
  /**
   * The moment "now" means, so a test can pin it.
   *
   * A slot in the past is never offered, and before that rule existed the unit
   * tests used fixed dates in the past with `notBefore` as their only floor — so
   * they were passing because the floor was missing. Injecting the clock keeps
   * their fixed dates and makes the floor itself testable, which is the part that
   * had nothing on it.
   */
  now?: Date;
}

/**
 * The UTC instant for a wall-clock time on a date in a timezone.
 *
 * There is no built-in for this. The trick is to guess UTC, ask what that
 * instant looks like in the target zone, and correct by the difference — which
 * lands correctly either side of a daylight-saving change without a library.
 */
export function zonedTimeToUtc(
  date: string,
  time: string,
  timeZone: string,
): Date {
  const [y, m, d] = date.split("-").map(Number);
  const [hh, mm] = time.split(":").map(Number);
  if (!y || !m || !d || Number.isNaN(hh) || Number.isNaN(mm)) {
    throw new Error(`invalid date or time: ${date} ${time}`);
  }

  const guess = Date.UTC(y, m - 1, d, hh, mm, 0, 0);
  const offset = zoneOffsetMs(new Date(guess), timeZone);
  const corrected = guess - offset;

  // A second pass settles the case where the first guess landed on the other
  // side of a DST boundary from the real answer.
  const settled = guess - zoneOffsetMs(new Date(corrected), timeZone);
  return new Date(settled);
}

/**
 * The inverse of {@link zonedTimeToUtc}: the local calendar date and
 * wall-clock time a UTC instant falls on in a timezone.
 */
export function utcToZoned(
  at: Date,
  timeZone: string,
): { date: string; time: string } {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hour12: false,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  }).formatToParts(at);
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? "";
  const hour = get("hour") === "24" ? "00" : get("hour");
  return {
    date: `${get("year")}-${get("month")}-${get("day")}`,
    time: `${hour}:${get("minute")}`,
  };
}

/** How far ahead of UTC the zone is, in milliseconds, at a given instant. */
function zoneOffsetMs(at: Date, timeZone: string): number {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hour12: false,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  }).formatToParts(at);

  const get = (type: string) =>
    Number(parts.find((p) => p.type === type)?.value ?? "0");
  const asUtc = Date.UTC(
    get("year"),
    get("month") - 1,
    get("day"),
    get("hour") % 24,
    get("minute"),
    get("second"),
  );
  return asUtc - at.getTime();
}

/** The weekday (0–6) that a local date falls on in a timezone. */
export function weekdayInZone(date: string, timeZone: string): number {
  const noon = zonedTimeToUtc(date, "12:00", timeZone);
  const name = new Intl.DateTimeFormat("en-US", {
    timeZone,
    weekday: "short",
  }).format(noon);
  return ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].indexOf(name);
}

export function overlaps(a: Busy, b: Busy): boolean {
  // Touching is not overlapping: a 10:00–11:00 booking leaves 11:00 free.
  return a.startsAt < b.endsAt && b.startsAt < a.endsAt;
}

/**
 * Bookable start times for one day.
 *
 * Returns UTC instants. A slot is offered only if the whole appointment plus
 * its buffer fits inside opening hours and touches nothing already booked.
 */
export function generateSlots(options: SlotOptions): Date[] {
  const {
    date,
    timeZone,
    hours,
    overrides,
    durationMinutes,
    bufferMinutes = 0,
    bufferBeforeMinutes = 0,
    stepMinutes,
    busy = [],
    notBefore,
    notAfter,
    leadTimeMinutes = 0,
    now = new Date(),
  } = options;

  if (durationMinutes <= 0) return [];

  /**
   * An override wins over the week, whatever it says.
   *
   * Closed means closed even on a Tuesday the pattern calls open, and hours
   * given on an override replace the day's rather than adding to them —
   * "we're open 10 till 2 that Saturday" is the whole answer for that date.
   */
  const forToday = (overrides ?? []).filter((o) => o.onDate === date);
  if (forToday.some((o) => o.closed)) return [];

  const weekday = weekdayInZone(date, timeZone);
  const todaysHours = forToday.length
    ? forToday
        .filter((o) => o.startsAt && o.endsAt)
        .map((o) => ({
          weekday,
          opensAt: o.startsAt as string,
          closesAt: o.endsAt as string,
        }))
    : hours.filter((h) => h.weekday === weekday);
  if (todaysHours.length === 0) return []; // closed

  const step = stepMinutes && stepMinutes > 0 ? stepMinutes : durationMinutes;
  /*
   * Never earlier than now, whatever the notice is set to.
   *
   * This read `leadTimeMinutes > 0 ? Date.now() + … : 0`, so a lead time of nought
   * — which is a reasonable setting, meaning "book me right now" — made the floor
   * the epoch. There is no other "not before now" in `generateSlots`, so yesterday
   * morning was offered and bookable: `createBooking` takes the day from the
   * submitted `startsAt`, generates that day's grid, finds the slot in it, and
   * writes the row, raises the invoice and sends the confirmation. A negative lead
   * time, which nothing validated, moved the floor backwards on purpose.
   *
   * Clamped at nought here as well as refused at the write: this is the place the
   * floor is decided, and a setting that arrives wrong from anywhere should not be
   * able to offer the past.
   */
  const notice = Math.max(0, leadTimeMinutes);
  const earliest = new Date(
    Math.max(notBefore?.getTime() ?? 0, now.getTime() + notice * 60_000),
  );

  const slots: Date[] = [];
  for (const window of todaysHours) {
    const opens = zonedTimeToUtc(date, window.opensAt, timeZone);
    const closes = zonedTimeToUtc(date, window.closesAt, timeZone);

    for (
      let start = opens.getTime();
      start + durationMinutes * 60_000 <= closes.getTime();
      start += step * 60_000
    ) {
      const startsAt = new Date(start);
      const endsAt = new Date(start + durationMinutes * 60_000);
      // The buffers are time the business needs either side, so they count
      // against availability but are not offered to the customer as part of
      // the slot. Only the appointment itself has to fit inside opening hours;
      // arriving five minutes early does not need the door open.
      const blocked = {
        startsAt: new Date(start - bufferBeforeMinutes * 60_000),
        endsAt: new Date(endsAt.getTime() + bufferMinutes * 60_000),
      };

      if (startsAt < earliest) continue;
      if (notAfter && startsAt > notAfter) continue;
      if (busy.some((b) => overlaps(blocked, b))) continue;
      slots.push(startsAt);
    }
  }

  return slots.sort((a, b) => a.getTime() - b.getTime());
}

const DAY_MS = 24 * 3600_000;

/** The calendar day after a local date string, in the same spelling. */
export function nextDate(date: string): string {
  const [y, m, d] = date.split("-").map(Number);
  if (!y || !m || !d) throw new Error(`invalid date: ${date}`);
  return new Date(Date.UTC(y, m - 1, d) + DAY_MS).toISOString().slice(0, 10);
}

/**
 * The same wall-clock time a number of dates later, where the business is.
 *
 * "The next thirty days" from nine in the morning ends at nine in the morning.
 * Thirty days of milliseconds ended at ten when the clocks went forward in
 * between and at eight when they went back, so a nine o'clock slot on the
 * last day came and went with the season.
 */
function sameTimeLater(now: Date, days: number, timeZone: string): Date {
  const { date, time } = utcToZoned(now, timeZone);
  const [y, m, d] = date.split("-").map(Number) as [number, number, number];
  const later = new Date(Date.UTC(y, m - 1, d + days))
    .toISOString()
    .slice(0, 10);
  // `utcToZoned` stops at the minute; the seconds come back as they were.
  return new Date(
    zonedTimeToUtc(later, time, timeZone).getTime() + (now.getTime() % 60_000),
  );
}

/**
 * The window a service may be booked inside, as two instants.
 *
 * Three things can bound it and they were resolved in two places with two
 * copies of the same expression, which is how the third went missing:
 *
 *  - `rollingDays` on the service — "the next month", whatever today is;
 *  - `windowEndsOn` — a course or a season that ends on a date;
 *  - `horizonDays` on the instance, labelled *how far ahead the public page
 *    will offer* and read by nothing. A service naming neither of its own was
 *    bookable for ever: the grid only draws the month somebody asks for, so a
 *    customer could step forward to 2031 and take a slot, and the POST that
 *    checks the booking generated the same unbounded list and agreed.
 *
 * And the two dates are days, not instants. `${windowEndsOn}T23:59:59Z` closed
 * a Friday window at ten to six on the Friday afternoon in Denver and kept it
 * open until nine on the Saturday morning in Berlin; `${windowStartsOn}T00:00:00Z`
 * opened a Monday one at six on the Sunday evening. Both ends are now the whole
 * of that day where the business is.
 */
export function bookableWindow(
  service: {
    rollingDays?: number | null;
    windowEndsOn?: string | null;
    windowStartsOn?: string | null;
  },
  horizonDays: number,
  timeZone: string,
  now: Date = new Date(),
): {
  notBefore?: Date;
  notAfter?: Date;
  /**
   * Which of the three decided the far end.
   *
   * Three settings can close a booking window and the troubleshooter said "past
   * the end of the booking window" for all of them — true, and no use to somebody
   * trying to work out which box to change. Two of the three are on the service
   * and one is on the instance, which is the part nobody would guess.
   */
  because?: "rolling" | "endsOn" | "horizon";
} {
  const notBefore = service.windowStartsOn
    ? zonedTimeToUtc(service.windowStartsOn, "00:00", timeZone)
    : undefined;

  if (service.rollingDays) {
    return {
      notBefore,
      notAfter: sameTimeLater(now, service.rollingDays, timeZone),
      because: "rolling",
    };
  }
  if (service.windowEndsOn) {
    return {
      notBefore,
      // The last instant of that day: midnight on the next one, less a
      // millisecond. Built from the next day rather than "23:59:59" so a day
      // that gains or loses an hour still ends where it ends.
      notAfter: new Date(
        zonedTimeToUtc(
          nextDate(service.windowEndsOn),
          "00:00",
          timeZone,
        ).getTime() - 1,
      ),
      because: "endsOn",
    };
  }
  if (horizonDays > 0) {
    return {
      notBefore,
      notAfter: sameTimeLater(now, horizonDays, timeZone),
      because: "horizon",
    };
  }
  return { notBefore };
}
