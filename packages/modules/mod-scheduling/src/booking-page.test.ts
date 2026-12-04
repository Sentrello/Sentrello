import { afterAll, beforeAll, expect, test } from "bun:test";
import { auth } from "@sentrello/auth";
import { signUpAsOwner } from "@sentrello/auth/testing";
import { db, eq, schema } from "@sentrello/db";
import { runModuleMigrations } from "@sentrello/db/module-migrations";
import { moneyLocale } from "@sentrello/db/portal";
import { HONEYPOT_FIELD, registerForTest } from "@sentrello/module-sdk";
import { confirmedPage, managePage, money, postalLabel } from "./booking-page";
import scheduling from "./index";
import {
  bookings,
  businessHours,
  schedulingSettings,
  services,
} from "./schema";

/**
 * The customer's side of booking.
 *
 * The API had tests from the start; the page a customer actually uses did not
 * exist, so /book fell through to the business's own application and a
 * customer met a sign-in form. These cover the doorway, not the mechanism —
 * that a stranger with no session can see what is bookable, pick a time, and
 * come away with a booking that is a real row.
 */

const suffix = crypto.randomUUID().slice(0, 8);
const email = `book-${suffix}@example.test`;
const app = registerForTest(scheduling);

let orgId: string;
let headers: Headers;
let serviceId: string;

/** A Friday far enough ahead that lead time never interferes. */
const DATE = "2027-03-12";

/**
 * The last month the fixture's horizon reaches.
 *
 * Nine hundred days, set on the settings row above, so this follows the clock
 * rather than naming a date that will go past.
 */
const FAR_MONTH = (() => {
  const at = new Date();
  at.setUTCDate(at.getUTCDate() + 900);
  return at.toISOString().slice(0, 7);
})();

beforeAll(async () => {
  await runModuleMigrations(
    `${import.meta.dir}/../drizzle`,
    "__drizzle_migrations_scheduling",
  );

  const signUp = await signUpAsOwner({
    email,
    password: "correct-horse-battery-staple",
    name: "Owner",
  });
  const cookie = signUp.headers.get("set-cookie");
  if (!cookie) throw new Error("sign-up returned no session cookie");
  headers = new Headers({ cookie, "content-type": "application/json" });

  const org = await auth.api.createOrganization({
    body: { name: `Bickerstaff Joinery ${suffix}`, slug: `book-${suffix}` },
    headers,
  });
  if (!org) throw new Error("could not create organization");
  orgId = org.id;
  await auth.api.setActiveOrganization({
    body: { organizationId: orgId },
    headers,
  });

  await db.insert(schedulingSettings).values({
    organizationId: orgId,
    timeZone: "America/Denver",
    leadTimeMinutes: 0,
    // The dates here are fixed Fridays in 2027 and the default horizon is
    // sixty days, which is honoured as of 5 October 2026.
    horizonDays: 900,
  });
  await db.insert(businessHours).values({
    organizationId: orgId,
    weekday: 5,
    opensAt: "09:00",
    closesAt: "17:00",
  });

  const [service] = await db
    .insert(services)
    .values({
      organizationId: orgId,
      name: "Kitchen consultation",
      description: "A look at the space and a rough price",
      durationMinutes: 60,
      priceCents: 12500,
      active: true,
      publicBookable: true,
    })
    .returning();
  if (!service) throw new Error("could not create test service");
  serviceId = service.id;
});

afterAll(async () => {
  for (const [table, column] of [
    [bookings, bookings.organizationId],
    [services, services.organizationId],
    [businessHours, businessHours.organizationId],
    [schedulingSettings, schedulingSettings.organizationId],
    [schema.activities, schema.activities.organizationId],
    [schema.contacts, schema.contacts.organizationId],
  ] as const) {
    await db.delete(table).where(eq(column, orgId));
  }
  await db.delete(schema.member).where(eq(schema.member.organizationId, orgId));
  await db
    .delete(schema.organizations)
    .where(eq(schema.organizations.id, orgId));
  const [u] = await db
    .select({ id: schema.user.id })
    .from(schema.user)
    .where(eq(schema.user.email, email));
  if (u) {
    await db.delete(schema.session).where(eq(schema.session.userId, u.id));
    await db.delete(schema.account).where(eq(schema.account.userId, u.id));
    await db.delete(schema.user).where(eq(schema.user.id, u.id));
  }
});

/** No cookie, no origin: exactly what a customer's browser sends. */
const visit = (path: string) => app.request(`http://localhost${path}`);

test("/book shows a stranger what can be booked, not a sign-in form", async () => {
  const res = await visit("/book");
  expect(res.status).toBe(200);
  expect(res.headers.get("content-type")).toContain("text/html");

  const page = await res.text();
  expect(page).toContain("Kitchen consultation");
  expect(page).toContain("$125.00");
  expect(page).toContain(`/book/${serviceId}`);
  // The business's own application, which is what used to answer here.
  expect(page).not.toContain("<title>Sentrello</title>");
});

test("the service page offers real times in the business's timezone", async () => {
  const res = await visit(`/book/${serviceId}?date=${DATE}`);
  expect(res.status).toBe(200);

  const page = await res.text();
  expect(page).toContain("Kitchen consultation");
  // 09:00 Denver is 16:00Z on 12 March 2027, two days before daylight saving
  // starts, so the zone the customer is shown is MST.
  expect(page).toContain(`value="${DATE}T16:00:00.000Z"`);
  expect(page).toContain("9:00 AM");
  expect(page).toContain("MST");
  // The trap only works if the page renders the name the server checks.
  expect(page).toContain(`name="${HONEYPOT_FIELD}"`);
  // Choosing a time must not submit the form: a customer who has not filled it
  // in yet would get a validation bubble and lose the time they had picked.
  expect(page).toContain('type="radio" name="startsAt"');
  expect(page).toContain("Confirm booking");
});

test("a day the business is closed is not offered in the calendar", async () => {
  // The 13th is a Saturday and this business does not open on one.
  const page = await (await visit(`/book/${serviceId}?date=2027-03-13`)).text();
  expect(page).toContain('<div class="day" aria-disabled="true">13</div>');
  expect(page).not.toContain("?date=2027-03-13");
  // And asking for it anyway lands on a day that does have times, rather than
  // on an empty page that reads as "they are fully booked".
  expect(page).toContain('aria-current="date"');
  expect(page).toContain("9:00 AM");
});

test("the grid stops at the month it is showing, and goes forward", async () => {
  const page = await (await visit(`/book/${serviceId}?month=2027-03`)).text();
  expect(page).toContain('March <span class="muted">2027</span>');
  expect(page).toContain("month=2027-04");
  expect(page).toContain("month=2027-02");
});

test("the customer can ask for a 24-hour clock", async () => {
  const page = await (
    await visit(`/book/${serviceId}?date=${DATE}&clock=24`)
  ).text();
  expect(page).toContain("09:00");
  expect(page).not.toContain("9:00 AM");
});

test("the embed script is served, and public", async () => {
  const res = await visit("/booking/embed.js");
  expect(res.status).toBe(200);
  expect(res.headers.get("content-type")).toContain("javascript");
  const script = await res.text();
  expect(script).toContain("data-sentrello-booking");
  expect(script).toContain("/book/");
});

test("the framed page drops the page chrome but keeps the calendar", async () => {
  const res = await visit(`/book/${serviceId}?date=${DATE}&embed=1`);
  const page = await res.text();
  expect(page).toContain('<body class="embed">');
  expect(page).toContain('class="book"');
  // No way out of the frame onto a page the website did not ask for.
  expect(page).not.toContain(">All services<");
  // And nobody frames it who is not on the list.
  expect(res.headers.get("content-security-policy")).toBe(
    "frame-ancestors 'self'",
  );
});

test("a private service is not bookable from the page", async () => {
  const [hidden] = await db
    .insert(services)
    .values({
      organizationId: orgId,
      name: "Trade rate survey",
      durationMinutes: 30,
      priceCents: 0,
      active: true,
      publicBookable: false,
    })
    .returning();
  if (!hidden) throw new Error("could not create the private service");

  expect(await (await visit("/book")).text()).not.toContain(
    "Trade rate survey",
  );
  expect((await visit(`/book/${hidden.id}`)).status).toBe(404);
});

test("posting the form books the time and confirms it", async () => {
  const body = new URLSearchParams({
    startsAt: `${DATE}T16:00:00.000Z`,
    name: "Priya Raghunathan",
    email: "priya@example.test",
    phone: "555 0147",
    notes: "Side gate is unlocked",
  });

  const res = await app.request(`http://localhost/book/${serviceId}`, {
    method: "POST",
    body,
  });
  expect(res.status).toBe(200);

  const page = await res.text();
  expect(page).toContain("You are booked in");
  expect(page).toContain("9:00 AM");
  /**
   * And no promise of an email, because this instance cannot send one.
   *
   * The adapter a mailless instance falls back to drops the message with a
   * line in the log, and this page used to tell the customer a confirmation
   * was on its way to them either way — then point them at replying to it.
   * The same page with mail configured is two tests below.
   */
  expect(page).not.toContain("priya@example.test");
  expect(page).not.toContain("Reply to that email");

  const [booked] = await db
    .select()
    .from(bookings)
    .where(eq(bookings.organizationId, orgId));
  expect(booked?.customerName).toBe("Priya Raghunathan");
  expect(booked?.notes).toBe("Side gate is unlocked");
  expect(booked?.startsAt.toISOString()).toBe(`${DATE}T16:00:00.000Z`);

  // The same booking a widget would have made: the customer is on file.
  const [contact] = await db
    .select()
    .from(schema.contacts)
    .where(eq(schema.contacts.organizationId, orgId));
  expect(contact?.email).toBe("priya@example.test");
});

/**
 * And it says so *on the calendar*, not on a page of its own.
 *
 * A dead end with a link back to the start is the wrong answer on the one
 * screen in this product a stranger uses: the alternatives are what they came
 * for, and they were a click away. The refusal now takes the same path every
 * other refusal on this form takes.
 */
test("a slot taken while the customer was typing says so plainly", async () => {
  const res = await app.request(`http://localhost/book/${serviceId}`, {
    method: "POST",
    body: new URLSearchParams({
      startsAt: `${DATE}T16:00:00.000Z`, // booked by the test above
      name: "Second Comer",
      email: "second@example.test",
    }),
  });

  expect(res.status).toBe(409);
  const page = await res.text();
  expect(page).toContain("while you were filling this in");
  expect(page).toContain("not been charged");
  expect(page).toContain("pick another below");
  // And it is the calendar, not the cul-de-sac it used to be: the month grid
  // and the form are both on the page, so the next free day is one press away
  // rather than back at the start.
  expect(page).toContain('class="grid"');
  expect(page).toContain('id="book"');

  const rows = await db
    .select()
    .from(bookings)
    .where(eq(bookings.organizationId, orgId));
  expect(rows).toHaveLength(1);
});

test("a bot filling the honeypot is thanked and ignored", async () => {
  const before = await db
    .select()
    .from(bookings)
    .where(eq(bookings.organizationId, orgId));

  const res = await app.request(`http://localhost/book/${serviceId}`, {
    method: "POST",
    body: new URLSearchParams({
      startsAt: `${DATE}T17:00:00.000Z`,
      name: "Cheap Meds",
      email: "spam@example.test",
      [HONEYPOT_FIELD]: "http://spam.example",
    }),
  });
  expect(res.status).toBe(200);

  const after = await db
    .select()
    .from(bookings)
    .where(eq(bookings.organizationId, orgId));
  expect(after).toHaveLength(before.length);
});

test("a booking with no name comes back to the form rather than failing", async () => {
  const res = await app.request(`http://localhost/book/${serviceId}`, {
    method: "POST",
    body: new URLSearchParams({
      startsAt: `${DATE}T17:00:00.000Z`,
      email: "nameless@example.test",
    }),
  });
  expect(res.status).toBe(400);
  expect(await res.text()).toContain("Your details");
});

/**
 * The area a business actually works in.
 *
 * A mobile trade turns down the jobs outside its patch, and the refusal has to
 * happen where the customer asks — not in an email the next morning.
 */
test("a job outside the area is refused, and one inside is taken", async () => {
  await db
    .update(schedulingSettings)
    .set({ serviceAreaCodes: ["802"] })
    .where(eq(schedulingSettings.organizationId, orgId));

  const [callout] = await db
    .insert(services)
    .values({
      organizationId: orgId,
      name: "Site measure",
      durationMinutes: 60,
      priceCents: 0,
      active: true,
      publicBookable: true,
      checkServiceArea: true,
    })
    .returning();
  if (!callout) throw new Error("could not create the travelling service");

  // The page asks, and says where they go.
  const page = await (await visit(`/book/${callout.id}?date=${DATE}`)).text();
  expect(page).toContain('name="postcode"');
  expect(page).toContain("We come to you in 802");
  /*
   * And it is called what the business's market calls it.
   *
   * "Postcode" is the British word on the one page a stranger fills in. The
   * default locale is en-US, so this asks for a ZIP code — and the negative
   * half matters as much, because a substitution that missed would still leave
   * a field with the right name attribute.
   */
  expect(page).toContain("ZIP code");
  expect(page).not.toContain("Postcode");

  const post = (postcode: string) =>
    app.request(`http://localhost/book/${callout.id}`, {
      method: "POST",
      body: new URLSearchParams({
        startsAt: `${DATE}T21:00:00.000Z`,
        name: "Wendell Achterberg",
        email: `wendell-${suffix}@example.test`,
        address: "14 Larimer Street",
        postcode,
      }),
    });

  const refused = await post("80301");
  expect(refused.status).toBe(400);
  const said = await refused.text();
  expect(said).toContain("we do not travel to 80301");
  expect(said).toContain("we cover 802");

  const taken = await post("80202");
  expect(taken.status).toBe(200);
  expect(await taken.text()).toContain("You are booked in");

  const [booked] = await db
    .select()
    .from(bookings)
    .where(eq(bookings.serviceId, callout.id));
  // Where to go, kept: it is the reason for asking.
  expect(booked?.customerAddress).toBe("14 Larimer Street");
  expect(booked?.customerPostcode).toBe("80202");

  // The area is the business's, so it is put back for whatever runs next.
  await db
    .update(schedulingSettings)
    .set({ serviceAreaCodes: [] })
    .where(eq(schedulingSettings.organizationId, orgId));
});

/**
 * A price on a public booking page, in the money the business actually takes.
 *
 * Every call here passed no currency at all, so the default stood: a British
 * salon offered a cut at `$45.00` on the page its customers book from. This
 * module stores a price and no currency of its own, so the answer is the
 * business's base currency — the same one the invoice for that booking is
 * raised in.
 */
test("a price is shown in the business's own currency and convention", () => {
  expect(money(4500, "GBP")).toBe("£45.00");
  // `moneyLocale("DE")`, which is `de-DE` and not `en-DE`: an `en-` tag with
  // a European region resolves to plain `en` on the build this ships in.
  expect(money(4500, "EUR", moneyLocale("DE")).replace(/\p{Zs}/gu, " ")).toBe(
    "45,00 €",
  );
  expect(money(4500, "CAD", moneyLocale("CA"))).toBe("$45.00");
  // And what it always did for a business that has said nothing.
  expect(money(4500)).toBe("$45.00");
});

/**
 * The page a customer lands on tells them what actually happened.
 *
 * Found on 2026-09-27: a service set to "requires confirmation" makes its
 * bookings `pending`, and this page said "You are booked in" regardless. The
 * one screen whose whole job is telling somebody where they stand told them
 * the opposite of the truth, and the email beside it agreed with it.
 */
test("a request does not tell the customer they are booked in", () => {
  const args = {
    businessName: "Acme",
    serviceName: "Survey",
    startsAt: "2027-03-12T16:00:00.000Z",
    timeZone: "America/Denver",
    email: "asking@buyer.example",
    manageUrl: "/booking/manage/abc",
  };

  const agreed = confirmedPage(args);
  expect(agreed).toContain("You are booked in");

  const asked = confirmedPage({ ...args, pending: true });
  expect(asked).not.toContain("You are booked in");
  expect(asked).toContain("We have your request");
  expect(asked).toContain("Nothing is booked yet");
  // The time is still theirs while they wait, which is the reassurance the
  // page has to give or the customer books somewhere else.
  expect(asked).toContain("holding that time");
});

/**
 * What the page says about mail, both ways.
 *
 * An instance with no mail configured drops the confirmation with a line in
 * the log, and this page promised it anyway — then told the customer to reply
 * to it. Two sentences, and neither is true on a self-hosted instance whose
 * owner never set a mail server up.
 */
test("the page only promises an email when one can be sent", () => {
  const args = {
    businessName: "Acme",
    serviceName: "Survey",
    startsAt: "2027-03-12T16:00:00.000Z",
    timeZone: "America/Denver",
    email: "asking@buyer.example",
  };

  const sending = confirmedPage({ ...args, mailWorks: true });
  expect(sending).toContain("A confirmation is on its way to");
  expect(sending).toContain("Reply to that email");

  const silent = confirmedPage({ ...args, mailWorks: false });
  expect(silent).not.toContain("on its way to");
  expect(silent).not.toContain("Reply to that email");
  expect(silent).toContain("Ring us");
  // Still the page that says what happened to the booking itself.
  expect(silent).toContain("You are booked in");
});

/** And the page they come back to says the same thing. */
test("the manage page calls an unconfirmed booking a request", () => {
  const args = {
    businessName: "Acme",
    serviceName: "Survey",
    startsAt: "2027-03-12T16:00:00.000Z",
    timeZone: "America/Denver",
    token: "t".repeat(32),
    slots: [],
  };
  expect(managePage({ ...args, status: "confirmed" })).toContain(
    "Your booking",
  );
  const waiting = managePage({ ...args, status: "pending" });
  expect(waiting).toContain("Your request");
  expect(waiting).toContain("Waiting on us");
});

/*
 * The label follows the market, and the market is the business's own.
 *
 * Four markets, three words for one field. A unit test rather than four pages
 * through a database, because the mapping is the thing that can be got wrong
 * and it is a pure function.
 */
test("the postal code field is called what the business's market calls it", () => {
  expect(postalLabel("en-US")).toBe("ZIP code");
  expect(postalLabel("en-GB")).toBe("Postcode");
  expect(postalLabel("en-CA")).toBe("Postal code");
  expect(postalLabel("fr-CA")).toBe("Postal code");
  expect(postalLabel("de-DE")).toBe("Postal code");
  // Nothing set is the first market, not the British word.
  expect(postalLabel()).toBe("ZIP code");
  expect(postalLabel("EN-us")).toBe("ZIP code");
});

/**
 * The manage page carries no link to somebody's account.
 *
 * A booking is made by typing a name and an email address, and nothing in the flow
 * proves the typist owns either — `upsertContact` matches an existing CRM contact
 * by email and mints that contact a portal token if they had none. So the page
 * authenticated by a *booking's* manage token was handing out a working
 * `/account/:token` for whoever owns the address that was typed: book an
 * appointment in a customer's name, open your own manage page, follow the link, and
 * read their invoices, orders and subscriptions.
 *
 * The renderer still takes the field, because the confirmation *email* carries it
 * and that is the right channel — it goes to the address itself, which is the only
 * evidence in this flow that anybody controls it. This asserts the page will not
 * print one even when handed one, so the route cannot quietly start passing it
 * again.
 */
test("the manage page never prints an account link, even when given one", () => {
  /*
   * Handed one anyway, through an `unknown` cast, because the point is that the
   * page will not print it even if the route starts passing it again — the field
   * is gone from the type and a test that could only pass a well-typed argument
   * would not be asking the question.
   */
  const page = managePage({
    businessName: "Acme",
    serviceName: "Survey",
    startsAt: "2027-03-12T16:00:00.000Z",
    timeZone: "America/Denver",
    status: "confirmed",
    token: "t".repeat(32),
    slots: [],
    accountUrl: "https://instance.example.test/account/somebody-elses-token",
  } as unknown as Parameters<typeof managePage>[0]);

  expect(page).not.toContain("/account/");
  expect(page).not.toContain("somebody-elses-token");
  expect(page).not.toContain("See everything you have with us");
});

/**
 * The grid stops where the diary does.
 *
 * The arrow back has been disabled at the current month since this page was
 * written; the arrow forward never was. A visitor could step on for years and be
 * shown an empty grid, and an empty grid reads as "fully booked" — the exact
 * misreading the day fallback in `calendarView` exists to prevent. Now that how
 * far ahead a service may be booked is honoured, there is a last month to stop
 * at.
 */
test("the next-month arrow stops at the last month anything is free in", async () => {
  const page = await (await visit(`/book/${serviceId}`)).text();
  // The fixture's horizon reaches 2027, so from this month there is somewhere to
  // go — the assertion below would pass on a page with no arrows at all.
  expect(page).toContain('aria-label="Next month"');

  const last = await (
    await visit(`/book/${serviceId}?month=${FAR_MONTH}`)
  ).text();
  expect(last).not.toContain('aria-label="Next month"');
  expect(last).toContain("&rsaquo;");
});
