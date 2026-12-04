import { moneyLocale } from "@sentrello/db/portal";
import type { EmailAdapter, EmailMessage } from "@sentrello/email";

/**
 * Each message on its own, so one that fails does not stop the next.
 *
 * Booking mail went out customer first and business second inside one `try`,
 * so a customer address the provider refused meant the business never heard
 * about the booking either — the one side that could have picked up the phone.
 */
export async function mailEach(
  mailer: Pick<EmailAdapter, "send">,
  messages: (EmailMessage | null)[],
  label: string,
): Promise<number> {
  let sent = 0;
  for (const message of messages) {
    if (!message) continue;
    try {
      await mailer.send(message);
      sent += 1;
    } catch (err) {
      console.error(`[scheduling] ${label} failed`, err);
    }
  }
  return sent;
}

/**
 * Booking mail: the confirmation sent when someone books, and the reminder
 * sent before the appointment.
 *
 * Templates live here rather than in @sentrello/email because they are this
 * module's concern — a core install without Scheduling has no use for them.
 * Times are always rendered in the business's timezone with the zone named,
 * so a customer in another one can tell which nine o'clock is meant.
 */

const escapeHtml = (s: string) =>
  s.replace(
    /[&<>"']/g,
    (ch) =>
      ({
        "&": "&amp;",
        "<": "&lt;",
        ">": "&gt;",
        '"': "&quot;",
        "'": "&#39;",
      })[ch] ?? ch,
  );

/**
 * The English the business's own country writes a time in.
 *
 * The mail is in English, but `en-US` names a Paris time "GMT+1" and a London
 * one "GMT+1" in summer; English as written in France says CET, and in Britain
 * BST. A region the runtime has no English for falls back to British, which
 * still names a European zone properly.
 */
export function mailLocale(countryCode?: string | null): string {
  const region = moneyLocale(countryCode).split("-")[1] ?? "US";
  const wanted = `en-${region}`;
  // Only asking which locale the runtime has; nothing is formatted here.
  const has = new Intl.DateTimeFormat(wanted, { timeZone: "UTC" });
  return has.resolvedOptions().locale === wanted ? wanted : "en-GB";
}

/** "Thursday, 12 March 2027 at 09:00 MDT" */
export function formatWhen(
  at: Date,
  timeZone: string,
  locale = "en-US",
): string {
  return new Intl.DateTimeFormat(locale, {
    timeZone,
    weekday: "long",
    day: "numeric",
    month: "long",
    year: "numeric",
    hour: "numeric",
    minute: "2-digit",
    timeZoneName: "short",
  }).format(at);
}

function layout(title: string, body: string): string {
  return `<!doctype html><html><body style="font-family:system-ui,sans-serif;line-height:1.5;color:#111">
<h1 style="font-size:18px">${escapeHtml(title)}</h1>
${body}
</body></html>`;
}

interface BookingMail {
  serviceName: string;
  startsAt: Date;
  timeZone: string;
  /** From `mailLocale`; US English when absent. */
  locale?: string;
  customerName?: string;
  notes?: string | null;
  /** Where the customer can move or cancel it themselves. */
  manageUrl?: string | null;
  /**
   * The unified account page — Shop, Booking, Subscriptions, whatever else
   * this customer has going. Confirmation only (see the call site): a
   * reminder about one appointment is not the place to promote browsing
   * everything else, and it fires once per occurrence of a course besides.
   */
  accountUrl?: string | null;
  /**
   * The invoice the booking raised, as the customer opens it. Confirmation
   * only, and in this mail rather than a second one: the bill is part of
   * what was booked, and two messages a minute apart is one of them unread.
   */
  invoiceUrl?: string | null;
}

export function bookingConfirmationEmail(b: BookingMail) {
  const when = formatWhen(b.startsAt, b.timeZone, b.locale);
  return {
    subject: `Booking confirmed: ${b.serviceName}, ${when}`,
    html: layout(
      "Your booking is confirmed",
      `<p><strong>${escapeHtml(b.serviceName)}</strong><br>${escapeHtml(when)}</p>
${
  b.invoiceUrl
    ? `<p><a href="${escapeHtml(b.invoiceUrl)}">View your invoice</a></p>`
    : ""
}
${
  b.manageUrl
    ? `<p><a href="${escapeHtml(b.manageUrl)}">Change or cancel this booking</a></p>
<p style="color:#666;font-size:12px">Keep this link — it is how you move the
appointment without ringing up.</p>`
    : "<p>If you need to change or cancel it, reply to this email.</p>"
}
${
  b.accountUrl
    ? `<p style="color:#666;font-size:12px"><a href="${escapeHtml(b.accountUrl)}">See everything you have with us</a></p>`
    : ""
}`,
    ),
  };
}

/**
 * Mail for a booking nobody has agreed to yet.
 *
 * The defect this exists for, found on 2026-09-27: a service with "requires
 * confirmation" sent the confirmation anyway. The subject read "Booking
 * confirmed" and the body read "Your booking is confirmed", to somebody whose
 * request was sitting in a queue nothing could even empty. They turned up.
 *
 * No manage link, either. A request is not yet a thing to move; the
 * confirmation that follows carries the link, and that is the message worth
 * keeping.
 */
export function bookingRequestedEmail(b: BookingMail) {
  const when = formatWhen(b.startsAt, b.timeZone, b.locale);
  return {
    subject: `Booking requested: ${b.serviceName}, ${when}`,
    html: layout(
      "We have your request",
      `<p><strong>${escapeHtml(b.serviceName)}</strong><br>${escapeHtml(when)}</p>
<p>Nothing is booked yet. Somebody here has to say yes to this one, and you
will hear from us the moment they do.</p>
<p style="color:#666;font-size:12px">That time is being held for you in the
meantime.</p>`,
    ),
  };
}

/**
 * Mail when a booking is called off, from either side.
 *
 * Until 2026-09-27 nothing was sent at all: a business cancelling from the
 * diary told the customer nothing, so the customer turned up to a locked
 * door. A declined request says so in those words rather than "cancelled" —
 * nothing was ever agreed, and telling somebody a booking of theirs is
 * cancelled reads as a booking they have lost.
 */
export function bookingCancelledEmail(
  b: BookingMail & { wasRequest?: boolean },
) {
  const when = formatWhen(b.startsAt, b.timeZone, b.locale);
  return {
    subject: b.wasRequest
      ? `Booking request declined: ${b.serviceName}, ${when}`
      : `Booking canceled: ${b.serviceName}, ${when}`,
    html: layout(
      b.wasRequest ? "We could not take that one" : "Your booking is canceled",
      `<p><strong>${escapeHtml(b.serviceName)}</strong><br>${escapeHtml(when)}</p>
<p>${
        b.wasRequest
          ? "We are sorry — that one did not work out. Pick another time and we will take a look."
          : "That appointment is out of the diary. Nothing further is needed."
      }</p>`,
    ),
  };
}

/** Mail when a booking moves, so the new time is somewhere they can find it. */
export function bookingMovedEmail(b: BookingMail & { movedFrom: Date }) {
  const to = formatWhen(b.startsAt, b.timeZone, b.locale);
  return {
    subject: `Booking moved: ${b.serviceName}, ${to}`,
    html: layout(
      "Your booking has moved",
      `<p><strong>${escapeHtml(b.serviceName)}</strong><br>${escapeHtml(to)}</p>
<p style="color:#666">Previously ${escapeHtml(formatWhen(b.movedFrom, b.timeZone, b.locale))}.</p>
${
  b.manageUrl
    ? `<p><a href="${escapeHtml(b.manageUrl)}">Change or cancel this booking</a></p>`
    : ""
}`,
    ),
  };
}

/**
 * What the business sees when a booking is cancelled or moved.
 *
 * One template for both, because it answers one question: what changed, to
 * what, and for whom. Before this the business found out from a CRM activity
 * row nobody watches — which is to say it did not find out.
 */
export function bookingChangedNotification(
  b: BookingMail & {
    email?: string;
    change: "cancelled" | "moved";
    movedFrom?: Date | null;
    by: string;
  },
) {
  const when = formatWhen(b.startsAt, b.timeZone, b.locale);
  const headline =
    b.change === "cancelled" ? "Booking canceled" : "Booking moved";
  return {
    subject: `${headline}: ${b.serviceName}, ${when}`,
    html: layout(
      headline,
      `<p><strong>${escapeHtml(b.serviceName)}</strong><br>${escapeHtml(when)}</p>
${
  b.movedFrom
    ? `<p style="color:#666">Previously ${escapeHtml(formatWhen(b.movedFrom, b.timeZone, b.locale))}.</p>`
    : ""
}
<p>${escapeHtml(b.customerName ?? "")}${b.email ? ` &lt;${escapeHtml(b.email)}&gt;` : ""}</p>
<p style="color:#666;font-size:12px">By ${escapeHtml(b.by)}.</p>`,
    ),
  };
}

export function bookingReminderEmail(b: BookingMail) {
  const when = formatWhen(b.startsAt, b.timeZone, b.locale);
  return {
    subject: `Reminder: ${b.serviceName}, ${when}`,
    html: layout(
      "A reminder about your booking",
      `<p><strong>${escapeHtml(b.serviceName)}</strong><br>${escapeHtml(when)}</p>
${
  b.manageUrl
    ? `<p><a href="${escapeHtml(b.manageUrl)}">Change or cancel this booking</a></p>`
    : ""
}`,
    ),
  };
}

/**
 * What the business sees when someone books, so they need not watch a screen.
 *
 * A request reads as a request. The one that needs somebody to act said
 * exactly what the one that needs nothing said, so the mail that was meant to
 * save the business watching a screen sent them to the screen to find out.
 */
export function newBookingNotification(
  b: BookingMail & { email?: string; pending?: boolean },
) {
  const when = formatWhen(b.startsAt, b.timeZone, b.locale);
  const headline = b.pending ? "New booking request" : "New booking";
  return {
    subject: `${headline}: ${b.serviceName}, ${when}`,
    html: layout(
      headline,
      `<p><strong>${escapeHtml(b.serviceName)}</strong><br>${escapeHtml(when)}</p>
<p>${escapeHtml(b.customerName ?? "")}${b.email ? ` &lt;${escapeHtml(b.email)}&gt;` : ""}</p>
${b.notes ? `<p>${escapeHtml(b.notes).replace(/\r?\n/g, "<br>")}</p>` : ""}
${
  b.pending
    ? `<p style="color:#666;font-size:12px">This one is waiting on you. The time
is held until you confirm or decline it, under Bookings → Unconfirmed.</p>`
    : ""
}`,
    ),
  };
}

export interface Remindable {
  startsAt: Date;
  status: string;
  customerEmail: string | null;
  reminderSentAt: Date | null;
}

/**
 * Which bookings should be reminded about now.
 *
 * Pure so the window arithmetic can be tested without a database. A reminder
 * is worth sending only while the appointment is still ahead: sending one for
 * a booking that already started is worse than sending nothing.
 */
export function dueForReminder<T extends Remindable>(
  candidates: T[],
  now: Date,
  hoursBefore: number,
): T[] {
  if (hoursBefore <= 0) return [];
  const horizon = now.getTime() + hoursBefore * 60 * 60 * 1000;
  return candidates.filter(
    (b) =>
      b.status === "confirmed" &&
      !b.reminderSentAt &&
      b.customerEmail &&
      b.startsAt.getTime() > now.getTime() &&
      b.startsAt.getTime() <= horizon,
  );
}
