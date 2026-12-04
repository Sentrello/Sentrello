import { expect, test } from "bun:test";
import {
  bookingCancelledEmail,
  bookingChangedNotification,
  bookingConfirmationEmail,
  bookingMovedEmail,
  bookingReminderEmail,
  bookingRequestedEmail,
  dueForReminder,
  formatWhen,
  mailEach,
  mailLocale,
  newBookingNotification,
} from "./notify";

const NOW = new Date("2027-03-12T15:00:00Z");

const booking = (over: Partial<Parameters<typeof dueForReminder>[0][0]> = {}) =>
  ({
    startsAt: new Date("2027-03-13T15:00:00Z"), // 24h out
    status: "confirmed",
    customerEmail: "dana@buyer.example",
    reminderSentAt: null,
    ...over,
  }) as const;

test("a booking inside the window is reminded about", () => {
  expect(dueForReminder([booking()], NOW, 24)).toHaveLength(1);
});

test("a booking beyond the window waits its turn", () => {
  const far = booking({ startsAt: new Date("2027-03-20T15:00:00Z") });
  expect(dueForReminder([far], NOW, 24)).toEqual([]);
  // and is picked up once the window catches up
  expect(
    dueForReminder([far], new Date("2027-03-19T16:00:00Z"), 24),
  ).toHaveLength(1);
});

test("a booking that already started is not reminded about", () => {
  // worse than useless: the appointment is happening or missed
  const past = booking({ startsAt: new Date("2027-03-12T14:00:00Z") });
  expect(dueForReminder([past], NOW, 24)).toEqual([]);
});

test("a reminder is sent once", () => {
  expect(
    dueForReminder([booking({ reminderSentAt: new Date() })], NOW, 24),
  ).toEqual([]);
});

test("cancelled bookings are left alone", () => {
  expect(dueForReminder([booking({ status: "cancelled" })], NOW, 24)).toEqual(
    [],
  );
});

test("a booking with no email cannot be reminded", () => {
  expect(dueForReminder([booking({ customerEmail: null })], NOW, 24)).toEqual(
    [],
  );
});

test("zero hours turns reminders off", () => {
  expect(dueForReminder([booking()], NOW, 0)).toEqual([]);
  expect(dueForReminder([booking()], NOW, -1)).toEqual([]);
});

test("times are rendered in the business's zone and say which zone", () => {
  const when = formatWhen(new Date("2027-03-12T15:00:00Z"), "America/Denver");
  expect(when).toContain("8:00 AM"); // 15:00 UTC is 08:00 in Denver in March
  expect(when).toContain("MST");
  expect(when).toContain("March");

  // the same instant, described to a business in London
  expect(formatWhen(new Date("2027-03-12T15:00:00Z"), "Europe/London")).toBe(
    "Friday, March 12, 2027 at 3:00 PM GMT",
  );
});

test("a European business's times name its own zone, a US one's are unchanged", () => {
  const summer = new Date("2027-07-12T09:00:00Z");
  expect(formatWhen(summer, "Europe/London", mailLocale("GB"))).toContain(
    "BST",
  );
  expect(formatWhen(summer, "Europe/Paris", mailLocale("FR"))).toContain(
    "CEST",
  );
  expect(formatWhen(summer, "Europe/Paris", mailLocale("FR"))).not.toContain(
    "GMT+",
  );
  expect(formatWhen(summer, "America/Denver", mailLocale("US"))).toBe(
    formatWhen(summer, "America/Denver"),
  );
  expect(mailLocale(null)).toBe("en-US");
});

test("a customer's notes keep their line breaks", () => {
  const mail = newBookingNotification({
    serviceName: "Consultation",
    startsAt: new Date("2027-03-12T15:00:00Z"),
    timeZone: "UTC",
    notes: "Side door\nRing twice & wait",
  });
  expect(mail.html).toContain("Side door<br>Ring twice &amp; wait");
});

test("customer-supplied text cannot inject markup into the mail", () => {
  const mail = newBookingNotification({
    serviceName: "Consultation",
    startsAt: new Date("2027-03-12T15:00:00Z"),
    timeZone: "UTC",
    customerName: '<script>alert("xss")</script>',
    email: "bot@spam.example",
    notes: "<img src=x onerror=1>",
  });
  expect(mail.html).not.toContain("<script>");
  expect(mail.html).not.toContain("<img");
  expect(mail.html).toContain("&lt;script&gt;");
});

test("the confirmation names the service and the time", () => {
  const mail = bookingConfirmationEmail({
    serviceName: "Consultation",
    startsAt: new Date("2027-03-12T15:00:00Z"),
    timeZone: "America/Denver",
  });
  expect(mail.subject).toContain("Consultation");
  expect(mail.subject).toContain("8:00 AM");
  expect(mail.html).toContain("confirmed");
});

test("the confirmation carries the link that lets them move it themselves", () => {
  // Without it the only way to change an appointment is to ring up, which is
  // the thing a booking system is meant to replace.
  const withLink = bookingConfirmationEmail({
    serviceName: "Consultation",
    startsAt: new Date("2027-03-12T16:00:00Z"),
    timeZone: "America/Denver",
    manageUrl: "https://acme.example/booking/manage/abc123",
  });
  expect(withLink.html).toContain("https://acme.example/booking/manage/abc123");

  // And without one it still says what to do, rather than nothing.
  const without = bookingConfirmationEmail({
    serviceName: "Consultation",
    startsAt: new Date("2027-03-12T16:00:00Z"),
    timeZone: "America/Denver",
  });
  expect(without.html).toContain("reply to this email");
});

test("a link with something odd in it is escaped, not rendered", () => {
  const mail = bookingConfirmationEmail({
    serviceName: "Consultation",
    startsAt: new Date("2027-03-12T16:00:00Z"),
    timeZone: "America/Denver",
    manageUrl: 'https://x.test/"><script>alert(1)</script>',
  });
  expect(mail.html).not.toContain("<script>");
  expect(mail.html).toContain("&quot;");
});

test("the confirmation carries the account link when this customer has one", () => {
  const mail = bookingConfirmationEmail({
    serviceName: "Consultation",
    startsAt: new Date("2027-03-12T16:00:00Z"),
    timeZone: "America/Denver",
    accountUrl: "https://acme.example/account/tok123",
  });
  expect(mail.html).toContain("https://acme.example/account/tok123");
  expect(mail.html).toContain("everything you have with us");
});

test("no account token yet means no account link at all, not a broken one", () => {
  const mail = bookingConfirmationEmail({
    serviceName: "Consultation",
    startsAt: new Date("2027-03-12T16:00:00Z"),
    timeZone: "America/Denver",
  });
  expect(mail.html).not.toContain("everything you have with us");
  expect(mail.html).not.toContain("/account/");
});

test("a reminder never carries the account link", () => {
  // A reminder is about one appointment, not a promotion of everything else;
  // `bookingReminderEmail` does not even accept `accountUrl` for this reason.
  const mail = bookingConfirmationEmail({
    serviceName: "Consultation",
    startsAt: new Date("2027-03-12T16:00:00Z"),
    timeZone: "America/Denver",
    accountUrl: "https://acme.example/account/tok123",
  });
  const reminder = bookingReminderEmail({
    serviceName: "Consultation",
    startsAt: new Date("2027-03-12T16:00:00Z"),
    timeZone: "America/Denver",
  });
  expect(mail.html).toContain("/account/");
  expect(reminder.html).not.toContain("/account/");
});

/**
 * A request does not read as a booking.
 *
 * The defect these were written for, found on 2026-09-27: `announceBooking`
 * sent `bookingConfirmationEmail` whatever the status, so a service set to
 * "requires confirmation" emailed "Booking confirmed" and "Your booking is
 * confirmed" to somebody nobody had said yes to. They turned up.
 */
test("the request email never says the booking is confirmed", () => {
  const mail = bookingRequestedEmail({
    serviceName: "Survey",
    startsAt: new Date("2027-03-13T15:00:00Z"),
    timeZone: "America/Denver",
    customerName: "Asking Ashworth",
  });
  expect(mail.subject).toContain("requested");
  expect(mail.subject).not.toContain("confirmed");
  expect(mail.html).not.toContain("is confirmed");
  // And it says what is actually true: the time is held, nothing is agreed.
  expect(mail.html).toContain("Nothing is booked yet");
});

test("the business is told a request is a request", () => {
  const asked = newBookingNotification({
    serviceName: "Survey",
    startsAt: new Date("2027-03-13T15:00:00Z"),
    timeZone: "America/Denver",
    customerName: "Asking Ashworth",
    pending: true,
  });
  expect(asked.subject).toContain("New booking request");
  expect(asked.html).toContain("waiting on you");

  // And an ordinary booking is unchanged, because it needs nobody.
  const taken = newBookingNotification({
    serviceName: "Survey",
    startsAt: new Date("2027-03-13T15:00:00Z"),
    timeZone: "America/Denver",
    customerName: "Asking Ashworth",
  });
  expect(taken.subject).toContain("New booking:");
  expect(taken.html).not.toContain("waiting on you");
});

/**
 * Nothing was sent when a booking was called off or moved, in either
 * direction — so a business that cancelled from the diary told the customer
 * nothing at all, and the customer turned up to a locked door.
 */
test("a cancelled booking and a declined request are not the same sentence", () => {
  const when = {
    serviceName: "Survey",
    startsAt: new Date("2027-03-13T15:00:00Z"),
    timeZone: "America/Denver",
    customerName: "Hopeful Hale",
  };
  const cancelled = bookingCancelledEmail(when);
  expect(cancelled.subject).toContain("Booking canceled");
  expect(cancelled.html).toContain("out of the diary");

  // Telling somebody a booking of theirs is cancelled, when they never had
  // one, reads as an appointment they have lost.
  const declined = bookingCancelledEmail({ ...when, wasRequest: true });
  expect(declined.subject).toContain("declined");
  expect(declined.subject).not.toContain("canceled");
});

test("a moved booking names both times", () => {
  const mail = bookingMovedEmail({
    serviceName: "Survey",
    startsAt: new Date("2027-03-20T15:00:00Z"),
    movedFrom: new Date("2027-03-13T15:00:00Z"),
    timeZone: "America/Denver",
    customerName: "Hopeful Hale",
  });
  expect(mail.subject).toContain("Booking moved");
  // The new one in the subject, and the old one in the body, because the
  // confirmation they already have names the old one.
  expect(mail.subject).toContain("March 20");
  expect(mail.html).toContain("March 13");
});

test("the business's note says what changed and who changed it", () => {
  const mail = bookingChangedNotification({
    serviceName: "Survey",
    startsAt: new Date("2027-03-13T15:00:00Z"),
    timeZone: "America/Denver",
    customerName: "Hopeful Hale",
    email: "hale@buyer.example",
    change: "cancelled",
    by: "the customer",
  });
  expect(mail.subject).toContain("Booking canceled");
  expect(mail.html).toContain("hale@buyer.example");
  expect(mail.html).toContain("By the customer");
});

test("the confirmation links to the invoice the booking raised, when there is one", () => {
  const base = {
    serviceName: "Survey",
    startsAt: new Date("2027-03-12T15:00:00Z"),
    timeZone: "America/Denver",
  };
  const billed = bookingConfirmationEmail({
    ...base,
    invoiceUrl: "https://acme.example/share/invoice/abc123",
  });
  expect(billed.html).toContain(
    'href="https://acme.example/share/invoice/abc123"',
  );
  expect(billed.html).toContain("View your invoice");

  // Free, or not yet billed: no promise of a bill that does not exist.
  expect(bookingConfirmationEmail(base).html).not.toContain("invoice");
});

/**
 * A refused customer address is one message lost, not two.
 *
 * Booking mail went out customer first and business second inside one `try`,
 * so a mistyped address the provider refused meant the business never heard
 * about the booking either.
 */
test("the business is told even when the customer's mail is refused", async () => {
  const delivered: string[] = [];
  const mailer = {
    send: async (m: { to: string }) => {
      if (m.to === "typo@nowhere.invalid") throw new Error("550 no such user");
      delivered.push(m.to);
    },
  };
  const quiet = console.error;
  console.error = () => {};
  try {
    const sent = await mailEach(
      mailer,
      [
        {
          to: "typo@nowhere.invalid",
          subject: "Booked",
          html: "<p>Booked</p>",
        },
        null,
        { to: "office@business.test", subject: "New", html: "<p>New</p>" },
      ],
      "booking mail",
    );
    expect(sent).toBe(1);
  } finally {
    console.error = quiet;
  }
  expect(delivered).toEqual(["office@business.test"]);
});
