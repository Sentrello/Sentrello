/**
 * Reading somebody else's calendar, so we do not book over it.
 *
 * The other direction from `ics.ts`, and the one that stops a double booking:
 * a person's existing appointments — the school run, the dentist, the meeting
 * somebody else organised — are in Google, Outlook or Apple, and a booking
 * page that cannot see them will happily sell the same hour twice.
 *
 * Deliberately a **subscribed .ics URL** rather than OAuth. Every calendar
 * publishes one — Google's "secret address in iCal format", Outlook's
 * published calendar, Apple's public URL — and it needs no app to register, no
 * client secret on a customer's own server, and nothing that stops working
 * when a refresh token expires. It is also the only option that works for a
 * business self-hosting behind their own firewall.
 *
 * What is parsed is what blocks time: when an event starts, when it ends, and
 * whether it repeats. Titles are not stored — this is one business reading
 * another person's diary, and "busy" is the only thing it needs to know.
 */

export interface BusyBlock {
  startsAt: Date;
  endsAt: Date;
}

/**
 * Unfold, because a long line is wrapped with a space.
 *
 * A DTSTART two lines long is common in exports from Outlook, and read line by
 * line it is two fields, one of which is nonsense.
 */
export function unfold(text: string): string[] {
  return text
    .replace(/\r\n/g, "\n")
    .replace(/\n[ \t]/g, "")
    .split("\n")
    .filter((line) => line.trim() !== "");
}

/** `DTSTART;TZID=Europe/London:20270312T090000` → name, params, value. */
export function field(line: string): {
  name: string;
  params: Record<string, string>;
  value: string;
} | null {
  const colon = line.indexOf(":");
  if (colon === -1) return null;

  const left = line.slice(0, colon);
  const value = line.slice(colon + 1);
  const [name, ...rest] = left.split(";");
  const params: Record<string, string> = {};
  for (const part of rest) {
    const eq = part.indexOf("=");
    if (eq > 0) {
      params[part.slice(0, eq).toUpperCase()] = part.slice(eq + 1);
    }
  }
  return { name: (name ?? "").toUpperCase(), params, value };
}

/**
 * An iCalendar date, in whatever form it arrived.
 *
 * Three forms in the wild: a UTC instant ending in Z, a local time with a
 * TZID, and a date with no time at all for an all-day event. The third is
 * treated as midnight to midnight in the calendar's own zone, because an
 * all-day event is a day somebody is not available.
 */
export function icsToDate(
  value: string,
  params: Record<string, string> = {},
  fallbackZone = "UTC",
): Date | null {
  const raw = value.trim();

  if (/^\d{8}$/.test(raw)) {
    const year = Number(raw.slice(0, 4));
    const month = Number(raw.slice(4, 6));
    const day = Number(raw.slice(6, 8));
    return zonedToUtc(
      { year, month, day, hour: 0, minute: 0, second: 0 },
      params.TZID ?? fallbackZone,
    );
  }

  const match = raw.match(/^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(Z)?$/);
  if (!match) return null;

  const [, y, mo, d, h, mi, sec, zulu] = match;
  const parts = {
    year: Number(y),
    month: Number(mo),
    day: Number(d),
    hour: Number(h),
    minute: Number(mi),
    second: Number(sec),
  };
  if (zulu) {
    return new Date(
      Date.UTC(
        parts.year,
        parts.month - 1,
        parts.day,
        parts.hour,
        parts.minute,
        parts.second,
      ),
    );
  }
  return zonedToUtc(parts, params.TZID ?? fallbackZone);
}

/**
 * A wall-clock time in a zone, as an instant.
 *
 * The same trick as the slot generator: guess UTC, ask what that looks like in
 * the zone, correct by the difference, and settle once — which lands correctly
 * on either side of a daylight-saving change without a library.
 */
function zonedToUtc(
  parts: {
    year: number;
    month: number;
    day: number;
    hour: number;
    minute: number;
    second: number;
  },
  timeZone: string,
): Date {
  const guess = Date.UTC(
    parts.year,
    parts.month - 1,
    parts.day,
    parts.hour,
    parts.minute,
    parts.second,
  );
  const offset = (at: number) => {
    try {
      const shown = new Intl.DateTimeFormat("en-US", {
        timeZone,
        hour12: false,
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit",
      }).formatToParts(new Date(at));
      const get = (type: string) =>
        Number(shown.find((p) => p.type === type)?.value ?? "0");
      return (
        Date.UTC(
          get("year"),
          get("month") - 1,
          get("day"),
          get("hour") % 24,
          get("minute"),
          get("second"),
        ) - at
      );
    } catch {
      // An unknown TZID is not a reason to drop the event: UTC is a guess, and
      // a busy block an hour out is better than an hour sold twice.
      return 0;
    }
  };
  const corrected = guess - offset(guess);
  return new Date(guess - offset(corrected));
}

interface RawEvent {
  start: Date;
  end: Date;
  /**
   * The zone its start was written in, which every repeat keeps.
   *
   * A weekly nine o'clock is nine o'clock after the clocks change, so its
   * repeats are counted on that zone's calendar. UTC when the start ended in
   * Z, which is the one case where the instant is what repeats.
   */
  zone?: string;
  rrule?: string;
  exdates: Date[];
  transparent: boolean;
  cancelled: boolean;
}

/**
 * Every busy block in a calendar, inside a window.
 *
 * The window matters: a calendar with five years of history in it would
 * otherwise be expanded in full, and only the next few weeks can ever affect
 * what is offered.
 */
export function parseBusy(
  text: string,
  window: { from: Date; to: Date },
  calendarZone = "UTC",
): BusyBlock[] {
  const lines = unfold(text);
  const zone = calendarZone;

  const events: RawEvent[] = [];
  let current: Partial<RawEvent> & { exdates: Date[] } = { exdates: [] };
  let inside = false;
  let duration: string | null = null;

  for (const line of lines) {
    if (line.startsWith("BEGIN:VEVENT")) {
      inside = true;
      current = { exdates: [] };
      duration = null;
      continue;
    }
    if (line.startsWith("END:VEVENT")) {
      inside = false;
      if (current.start) {
        const end =
          current.end ??
          (duration
            ? new Date(current.start.getTime() + durationMs(duration))
            : // No end and no duration: RFC says an hour is not implied, but a
              // calendar entry with a start and nothing else is somebody's
              // appointment, and treating it as instant blocks nothing.
              new Date(current.start.getTime() + 3600_000));
        events.push({
          start: current.start,
          end,
          rrule: current.rrule,
          zone: current.zone,
          exdates: current.exdates,
          transparent: current.transparent ?? false,
          cancelled: current.cancelled ?? false,
        });
      }
      continue;
    }
    if (!inside) continue;

    const parsed = field(line);
    if (!parsed) continue;

    switch (parsed.name) {
      case "DTSTART":
        current.start =
          icsToDate(parsed.value, parsed.params, zone) ?? undefined;
        current.zone = /Z$/i.test(parsed.value.trim())
          ? "UTC"
          : (parsed.params.TZID ?? zone);
        break;
      case "DTEND":
        current.end = icsToDate(parsed.value, parsed.params, zone) ?? undefined;
        break;
      case "DURATION":
        duration = parsed.value;
        break;
      case "RRULE":
        current.rrule = parsed.value;
        break;
      case "EXDATE": {
        for (const one of parsed.value.split(",")) {
          const at = icsToDate(one, parsed.params, zone);
          if (at) current.exdates.push(at);
        }
        break;
      }
      case "STATUS":
        // Cancelled means it is not happening, and a cancelled event still
        // sitting in the feed must not block an hour.
        current.cancelled = parsed.value.toUpperCase() === "CANCELLED";
        break;
      case "TRANSP":
        // "Free" in every calendar's own words: the person marked it as not
        // taking up their time.
        current.transparent = parsed.value.toUpperCase() === "TRANSPARENT";
        break;
      default:
        break;
    }
  }

  const busy: BusyBlock[] = [];
  for (const event of events) {
    if (event.cancelled || event.transparent) continue;
    for (const occurrence of expand(event, window)) {
      busy.push(occurrence);
    }
  }
  return busy.sort((a, b) => a.startsAt.getTime() - b.startsAt.getTime());
}

/** `PT1H30M`, `P1D` — enough of ISO 8601 for a calendar entry. */
export function durationMs(value: string): number {
  const match = value
    .trim()
    .match(/^P(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/);
  if (!match) return 3600_000;
  const [, w, d, h, m, s] = match;
  return (
    (Number(w ?? 0) * 7 * 24 * 3600 +
      Number(d ?? 0) * 24 * 3600 +
      Number(h ?? 0) * 3600 +
      Number(m ?? 0) * 60 +
      Number(s ?? 0)) *
    1000
  );
}

const DAYS = ["SU", "MO", "TU", "WE", "TH", "FR", "SA"];

/** The calendar date and time an instant shows in a zone; UTC for one unknown. */
function wallClock(
  at: Date,
  timeZone: string,
): {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
} {
  let shown: Intl.DateTimeFormatPart[];
  try {
    shown = new Intl.DateTimeFormat("en-US", {
      timeZone,
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    }).formatToParts(at);
  } catch {
    return wallClock(at, "UTC");
  }
  const get = (type: string) =>
    Number(shown.find((p) => p.type === type)?.value ?? "0");
  return {
    year: get("year"),
    month: get("month"),
    day: get("day"),
    hour: get("hour") % 24,
    minute: get("minute"),
    second: get("second"),
  };
}

/**
 * A repeating event, as the times it actually falls on.
 *
 * Daily, weekly (with days of the week) and monthly, with INTERVAL, COUNT and
 * UNTIL. That covers the standing meeting, the weekly class and the monthly
 * review, which is what is in a working calendar.
 *
 * Known limit: an RRULE this does not understand blocks its first occurrence
 * only. The alternative — dropping it — sells an hour somebody is busy, and
 * the alternative to that — blocking the whole window — loses a week of
 * bookings to one misread line. Upgrade path is a real RRULE library if
 * anybody reports a pattern being missed.
 */
export function expand(
  event: RawEvent,
  window: { from: Date; to: Date },
): BusyBlock[] {
  const length = event.end.getTime() - event.start.getTime();
  const within = (at: Date) =>
    at <= window.to && at.getTime() + length >= window.from.getTime();
  const skipped = (at: Date) =>
    event.exdates.some((ex) => ex.getTime() === at.getTime());

  if (!event.rrule) {
    return within(event.start) && !skipped(event.start)
      ? [{ startsAt: event.start, endsAt: event.end }]
      : [];
  }

  const rule: Record<string, string> = {};
  for (const part of event.rrule.split(";")) {
    const [k, v] = part.split("=");
    if (k && v) rule[k.toUpperCase()] = v;
  }

  const freq = (rule.FREQ ?? "").toUpperCase();
  const interval = Math.max(1, Number(rule.INTERVAL ?? 1) || 1);
  const count = rule.COUNT ? Number(rule.COUNT) : null;
  const until = rule.UNTIL ? icsToDate(rule.UNTIL) : null;
  const byDay = rule.BYDAY
    ? rule.BYDAY.split(",")
        .map((d) => DAYS.indexOf(d.trim().slice(-2).toUpperCase()))
        .filter((d) => d >= 0)
    : [];

  if (!["DAILY", "WEEKLY", "MONTHLY"].includes(freq)) {
    return within(event.start)
      ? [{ startsAt: event.start, endsAt: event.end }]
      : [];
  }

  /**
   * Every occurrence is worked out from the first one, not from the last.
   *
   * Walking a mutable date makes monthly clamping sticky: the 31st lands on
   * the 28th in February and then stays on the 28th for the rest of the year.
   * A calendar anchors on the day the series began, so each occurrence is
   * computed from it.
   *
   * And on the calendar of the zone the event was written in, not in UTC.
   * Adding seven days of milliseconds moved a weekly nine o'clock in New York
   * to ten after the clocks went forward on 8 March, so the hour the person
   * was really busy was sold and the hour after it was blocked; a Monday
   * evening there is Tuesday in UTC, so its BYDAY landed a day out as well.
   */
  const first = event.start;
  const zone = event.zone ?? "UTC";
  const local = wallClock(first, zone);
  const onDay = (year: number, month: number, day: number): Date =>
    zonedToUtc({ ...local, year, month, day }, zone);
  const occurrenceAt = (n: number): Date => {
    if (freq === "MONTHLY") {
      const month = local.month - 1 + n * interval;
      const year = local.year + Math.floor(month / 12);
      const inYear = ((month % 12) + 12) % 12;
      const inMonth = new Date(Date.UTC(year, inYear + 1, 0)).getUTCDate();
      return onDay(year, inYear + 1, Math.min(local.day, inMonth));
    }
    const days = (freq === "WEEKLY" ? 7 : 1) * interval * n;
    const date = new Date(
      Date.UTC(local.year, local.month - 1, local.day + days),
    );
    return onDay(
      date.getUTCFullYear(),
      date.getUTCMonth() + 1,
      date.getUTCDate(),
    );
  };

  /**
   * Start from the window, not from the year the event began.
   *
   * A daily standup that started in 2020 is two and a half thousand
   * occurrences away from a question about next week. Iterating from the
   * beginning either takes that long or, with a loop guard, quietly returns
   * nothing — and an empty answer reads as "they are free".
   */
  const perStep = freq === "WEEKLY" && byDay.length > 0 ? byDay.length : 1;
  let n = 0;
  if (first < window.from) {
    if (freq === "MONTHLY") {
      const months =
        (window.from.getUTCFullYear() - first.getUTCFullYear()) * 12 +
        (window.from.getUTCMonth() - first.getUTCMonth());
      n = Math.max(0, Math.floor(months / interval) - 1);
    } else {
      const step = (freq === "WEEKLY" ? 7 : 1) * interval * 24 * 3600_000;
      // One fewer than the arithmetic says: an occurrence can sit an hour
      // either side of it when the clocks have changed in between.
      n = Math.max(
        0,
        Math.floor((window.from.getTime() - length - first.getTime()) / step) -
          1,
      );
    }
  }

  const out: BusyBlock[] = [];
  // Occurrences before the window still count against COUNT: twelve sessions
  // that began in January are finished by March.
  let made = n * perStep;

  for (let guard = 0; guard < 2000; guard += 1, n += 1) {
    const at = occurrenceAt(n);
    if (at > window.to) break;
    if (until && at > until) break;
    if (count !== null && made >= count) break;

    const occurrences =
      freq === "WEEKLY" && byDay.length > 0
        ? byDay.map((day) => {
            const on = wallClock(at, zone);
            const date = new Date(Date.UTC(on.year, on.month - 1, on.day));
            date.setUTCDate(
              date.getUTCDate() + ((day - date.getUTCDay() + 7) % 7),
            );
            return onDay(
              date.getUTCFullYear(),
              date.getUTCMonth() + 1,
              date.getUTCDate(),
            );
          })
        : [at];

    for (const occurrence of occurrences) {
      if (count !== null && made >= count) break;
      if (until && occurrence > until) continue;
      made += 1;
      if (!within(occurrence) || skipped(occurrence)) continue;
      out.push({
        startsAt: occurrence,
        endsAt: new Date(occurrence.getTime() + length),
      });
    }
  }

  return out;
}
