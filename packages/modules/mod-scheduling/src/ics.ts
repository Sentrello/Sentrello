/**
 * iCalendar output.
 *
 * A subscribable .ics URL is how bookings reach Google Calendar, Outlook and
 * Apple Calendar without any of them being involved: no OAuth app to register,
 * no client secret on a customer's own server, nothing that stops working when
 * a token expires. Every calendar client speaks this, and it is one-way, which
 * is the direction that matters — put the business's bookings where they
 * already look.
 *
 * Two-way sync (reading someone's existing calendar to avoid collisions) needs
 * OAuth and is a later, larger job.
 */

export interface CalendarEvent {
  id: string;
  startsAt: Date;
  endsAt: Date;
  summary: string;
  description?: string | null;
  location?: string | null;
  status: string;
  updatedAt?: Date | null;
}

/** RFC 5545 wants basic-format UTC: 20270312T150000Z */
export function icsDate(at: Date): string {
  return `${at.toISOString().replace(/[-:]/g, "").split(".")[0]}Z`;
}

/**
 * Escapes a value for a text property: commas, semicolons and backslashes are
 * field separators in iCalendar, and a newline in a summary ends the property.
 */
export function icsText(value: string): string {
  return value
    .replace(/\\/g, "\\\\")
    .replace(/;/g, "\\;")
    .replace(/,/g, "\\,")
    .replace(/\r?\n/g, "\\n");
}

/**
 * Folds a line to 75 octets as the spec requires.
 *
 * Outlook in particular rejects a file with over-long lines, and a long
 * description is easy to produce. Folding counts bytes, not characters: a
 * multi-byte character split across the fold is invalid, so the split points
 * are found by encoding.
 */
export function fold(line: string): string {
  const bytes = new TextEncoder().encode(line);
  if (bytes.length <= 75) return line;

  const out: string[] = [];
  let start = 0;
  let limit = 75;
  while (start < bytes.length) {
    let end = Math.min(start + limit, bytes.length);
    // never split a multi-byte character: 0b10xxxxxx is a continuation byte
    while (
      end > start &&
      end < bytes.length &&
      (bytes[end] as number) >= 0x80
    ) {
      if (((bytes[end] as number) & 0xc0) !== 0x80) break;
      end -= 1;
    }
    out.push(new TextDecoder().decode(bytes.slice(start, end)));
    start = end;
    limit = 74; // continuation lines carry a leading space
  }
  return out.join("\r\n ");
}

export function toCalendar(
  events: CalendarEvent[],
  options: { name: string; timeZone: string; domain?: string },
): string {
  const domain = options.domain ?? "sentrello.local";
  const stamp = icsDate(new Date());

  const lines = [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//Sentrello//Scheduling//EN",
    "CALSCALE:GREGORIAN",
    // a subscribed calendar refreshes on the client's own schedule; these are
    // hints that most clients honour
    "METHOD:PUBLISH",
    `X-WR-CALNAME:${icsText(options.name)}`,
    `X-WR-TIMEZONE:${icsText(options.timeZone)}`,
    "REFRESH-INTERVAL;VALUE=DURATION:PT15M",
    "X-PUBLISHED-TTL:PT15M",
  ];

  for (const e of events) {
    lines.push(
      "BEGIN:VEVENT",
      `UID:${e.id}@${domain}`,
      `DTSTAMP:${stamp}`,
      `DTSTART:${icsDate(e.startsAt)}`,
      `DTEND:${icsDate(e.endsAt)}`,
      `SUMMARY:${icsText(e.summary)}`,
    );
    if (e.description) lines.push(`DESCRIPTION:${icsText(e.description)}`);
    if (e.location) lines.push(`LOCATION:${icsText(e.location)}`);
    // A cancelled booking stays in the feed as CANCELLED rather than vanishing:
    // a client that already imported it will otherwise keep showing it forever.
    lines.push(
      `STATUS:${e.status === "cancelled" ? "CANCELLED" : "CONFIRMED"}`,
      // bumping the sequence is what tells a client the event changed
      `SEQUENCE:${e.updatedAt ? Math.floor(e.updatedAt.getTime() / 1000) : 0}`,
      "END:VEVENT",
    );
  }

  lines.push("END:VCALENDAR");
  return `${lines.map(fold).join("\r\n")}\r\n`;
}
