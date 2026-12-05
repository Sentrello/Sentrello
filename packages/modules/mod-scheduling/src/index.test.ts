import { afterAll, beforeAll, expect, test } from "bun:test";
import { auth } from "@sentrello/auth";
import { signUpAsOwner } from "@sentrello/auth/testing";
import { and, db, eq, schema } from "@sentrello/db";
import { runModuleMigrations } from "@sentrello/db/module-migrations";
import { dropOrganization, makeOrganization } from "@sentrello/db/testing";
import {
  HONEYPOT_FIELD,
  registerForTest,
  resetRateLimits,
} from "@sentrello/module-sdk";
import scheduling, { schedulingFigures, sendBookingReminders } from "./index";
import { dueForReminder } from "./notify";
import {
  bookingQuestions,
  bookings,
  businessHours,
  calendarFeeds,
  dateOverrides,
  externalBusy,
  scheduleIntervals,
  schedules,
  schedulingSettings,
  serviceHosts,
  services,
  timeOff,
} from "./schema";

const suffix = crypto.randomUUID().slice(0, 8);
const email = `sched-${suffix}@example.test`;
const app = registerForTest(scheduling);
const ORIGIN = "https://acme.example";

let orgId: string;
let headers: Headers;
let serviceId: string;

/** A Friday far enough ahead that lead time never interferes. */
const DATE = "2027-03-12";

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
    body: { name: `Sched ${suffix}`, slug: `sched-${suffix}` },
    headers,
  });
  if (!org) throw new Error("could not create organization");
  orgId = org.id;
  await auth.api.setActiveOrganization({
    body: { organizationId: orgId },
    headers,
  });

  await app.request("http://localhost/api/scheduling/settings", {
    method: "PUT",
    headers,
    body: JSON.stringify({
      timeZone: "America/Denver",
      leadTimeMinutes: 0,
      allowedOrigins: [ORIGIN],
      /*
       * Far enough ahead to reach the dates below.
       *
       * They are fixed Fridays in 2027, picked so lead time never interferes,
       * and `horizonDays` — sixty on a fresh instance — is honoured as of
       * 5 October 2026. Said here rather than moving forty tests onto relative
       * dates and losing the weekday each was chosen for. The bound itself is
       * asserted in "nothing beyond the booking horizon is offered".
       */
      horizonDays: 900,
    }),
  });

  await app.request("http://localhost/api/scheduling/hours", {
    method: "PUT",
    headers,
    body: JSON.stringify({
      hours: [1, 2, 3, 4, 5].map((weekday) => ({
        weekday,
        opensAt: "09:00",
        closesAt: "17:00",
      })),
    }),
  });

  const created = await app.request(
    "http://localhost/api/scheduling/services",
    {
      method: "POST",
      headers,
      body: JSON.stringify({
        name: "Consultation",
        durationMinutes: 60,
        priceCents: 12500,
      }),
    },
  );
  const { service } = (await created.json()) as { service: { id: string } };
  serviceId = service.id;
});

afterAll(async () => {
  // Schedules first: their intervals and overrides hang from them, and the
  // rows are keyed by schedule rather than by organization.
  const mine = await db
    .select({ id: schedules.id })
    .from(schedules)
    .where(eq(schedules.organizationId, orgId));
  for (const schedule of mine) {
    await db
      .delete(scheduleIntervals)
      .where(eq(scheduleIntervals.scheduleId, schedule.id));
    await db
      .delete(dateOverrides)
      .where(eq(dateOverrides.scheduleId, schedule.id));
  }
  await db.delete(schedules).where(eq(schedules.organizationId, orgId));
  await db.delete(serviceHosts).where(eq(serviceHosts.organizationId, orgId));
  await db.delete(externalBusy).where(eq(externalBusy.organizationId, orgId));
  await db.delete(calendarFeeds).where(eq(calendarFeeds.organizationId, orgId));
  await db
    .delete(bookingQuestions)
    .where(eq(bookingQuestions.organizationId, orgId));

  for (const [table, column] of [
    [bookings, bookings.organizationId],
    [timeOff, timeOff.organizationId],
    [businessHours, businessHours.organizationId],
    [services, services.organizationId],
    [schedulingSettings, schedulingSettings.organizationId],
    [schema.activities, schema.activities.organizationId],
    [schema.contacts, schema.contacts.organizationId],
  ] as const) {
    await db.delete(table).where(eq(column, orgId));
  }
  // What a paid booking raised in Invoicing and posted to the books. The
  // invoice carries a due date, and every reminder round in the platform
  // selects overdue invoices across organizations rather than within one — so
  // an invoice stranded here is one another suite's sweep picks up and counts.
  const raised = await db
    .select({ id: schema.invoices.id })
    .from(schema.invoices)
    .where(eq(schema.invoices.organizationId, orgId));
  for (const invoice of raised) {
    await db
      .delete(schema.invoiceLines)
      .where(eq(schema.invoiceLines.invoiceId, invoice.id));
  }
  await db
    .delete(schema.invoices)
    .where(eq(schema.invoices.organizationId, orgId));
  const posted = await db
    .select({ id: schema.journalEntries.id })
    .from(schema.journalEntries)
    .where(eq(schema.journalEntries.organizationId, orgId));
  for (const entry of posted) {
    await db
      .delete(schema.journalLines)
      .where(eq(schema.journalLines.entryId, entry.id));
  }
  for (const [table, column] of [
    [schema.journalEntries, schema.journalEntries.organizationId],
    [schema.accounts, schema.accounts.organizationId],
    [schema.documentCounters, schema.documentCounters.organizationId],
  ] as const) {
    await db.delete(table).where(eq(column, orgId));
  }
  await db.delete(schema.member).where(eq(schema.member.organizationId, orgId));
  // The colleagues the team tests invented. Left behind they would be members
  // of nothing, and the next run's fixtures would collide on their ids.
  for (const who of [`alex-${suffix}`, `bo-${suffix}`, `cass-${suffix}`]) {
    await db.delete(schema.user).where(eq(schema.user.id, who));
  }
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

const publicGet = (path: string, origin = ORIGIN) =>
  app.request(`http://localhost${path}`, { headers: { origin } });

/**
 * A fresh instance answers its own booking page, with nothing in its list.
 *
 * "An empty list means same-origin only" is what the origin rule has always
 * said, and with an explicit same-origin header it refused for being exactly
 * that: the list was empty, so the named origin matched nothing. The shop
 * carried its own `sameOrigin` check outside the rule to compensate, and
 * booking, the newsletter's embedded form and a CRM form had no copy of it.
 *
 * So a fresh install — nobody has listed anything yet, which is every install
 * on its first day — refused a request from itself. Found by the release walk
 * on 1.2.1, and only because the module probe had just started sending the
 * instance's own origin instead of none: asking the question browsers do not
 * ask on a GET had been hiding it, and the walk skipped these two journeys
 * rather than failing them.
 */
test("an instance with no listed sites still answers its own pages", async () => {
  const empty = async (list: string[]) =>
    app.request("http://localhost/api/scheduling/settings", {
      method: "PUT",
      headers,
      body: JSON.stringify({
        timeZone: "America/Denver",
        leadTimeMinutes: 0,
        allowedOrigins: list,
      }),
    });

  await empty([]);
  try {
    // Its own address, named. This is what a fresh instance looks like.
    const mine = await publicGet("/api/booking/services", "http://localhost");
    expect(mine.status).toBe(200);

    // And a read with no Origin at all, which is what a browser sends.
    const anonymous = await app.request(
      "http://localhost/api/booking/services",
    );
    expect(anonymous.status).toBe(200);

    // Somebody else's website is still refused, empty list or not.
    const elsewhere = await publicGet(
      "/api/booking/services",
      "https://not-theirs.test",
    );
    expect(elsewhere.status).toBe(404);
  } finally {
    await empty([ORIGIN]);
  }
});

/**
 * And the limit does not depend on the lookup in front of it succeeding.
 *
 * `readingTooFast` sat *after* `soleOrganization()` on the calendar feed and
 * the private link. On an instance holding more than one organization that call
 * answers nothing and the route returns 404 — so the limit was never reached
 * and a flood was never refused. The test for it passed locally, where the
 * database happened to hold one organization, and went red in CI on a database
 * shaped differently. It was passing for a reason that had nothing to do with
 * the limit.
 *
 * So this one makes the condition on purpose: a second organization, which is
 * exactly the state that used to let the flood through.
 */
test("a flood is refused even when nothing can be looked up", async () => {
  const theirs = await makeOrganization(
    `second-${crypto.randomUUID().slice(0, 8)}`,
  );
  try {
    resetRateLimits();
    let refused = 0;
    for (let i = 0; i < 70; i += 1) {
      const res = await publicGet("/api/booking/calendar/not-a-real-token.ics");
      if (res.status === 429) refused += 1;
    }
    expect(refused).toBeGreaterThan(0);
  } finally {
    await dropOrganization(theirs);
    resetRateLimits();
  }
});

/**
 * Every public door is limited, not just the one that writes.
 *
 * Booking a slot was limited at five a minute. The four reads beside it had
 * nothing: what can be booked, which times are free, a private invitation
 * link, and the calendar feed. Three of those compute a day of availability
 * per request, and the calendar carries every booking with the customer's
 * name and address on it behind a token — which makes guessing the attack and
 * a limit the answer to it.
 *
 * Sixty a minute for a read, because a booking page legitimately asks several
 * times and a calendar feed is meant to be polled. A real visitor never
 * reaches it; a script reaches it immediately.
 *
 * Asked with tokens that are not real, because what is being tested is the
 * refusal. A 404 means the route was reached; a 429 means the caller was cut
 * off, and the counter is shared so the first door to run out shuts the rest.
 */
test("every public read is limited, not only the booking itself", async () => {
  resetRateLimits();
  const doors = [
    "/api/booking/services",
    // Nothing real behind it. The limit is checked before the service is looked
    // up, which is the property worth having and the one that makes this cheap:
    // with a real id each of these requests computed a day of availability.
    "/api/booking/slots?serviceId=not-a-real-service&date=2027-03-12",
    "/api/booking/private/not-a-real-token",
    "/api/booking/calendar/not-a-real-token.ics",
  ];

  for (const door of doors) {
    resetRateLimits();
    // Stopping at the first refusal rather than counting them: sixty a minute is
    // the budget, so the sixty-first says everything this asserts.
    let refused = false;
    for (let i = 0; i < 70 && !refused; i += 1) {
      refused = (await publicGet(door)).status === 429;
    }
    expect(refused, `${door} was never refused`).toBe(true);
  }

  resetRateLimits();
  /*
   * A timeout said out loud, because the number of requests is not negotiable.
   *
   * A limit of sixty a minute cannot be shown to fire in fewer than sixty-one
   * calls, and four doors is two hundred and forty-four. That is a fifth of a
   * second here and several on a shared build box — the sibling test below used a
   * real service and timed out after five, which cost twenty-five minutes of a
   * runner. Generous on purpose: this should fail because a limit is gone, never
   * because the box was busy.
   */
}, 30_000);

/**
 * And every public *write*, including the forms rather than only the API.
 *
 * `POST /api/booking` was capped at five a minute. The page forms beside it
 * were not — and those are what a business's own booking page posts to, so
 * the guard was on the route nobody's customer uses. Cancelling and
 * rescheduling are here too: both are state changes behind a token, so
 * enumerating tokens cancels strangers' appointments.
 *
 * Posted with tokens and services that are not real, because the refusal is
 * what is being tested. One counter for every door, so a flood cannot move
 * from the API to the form.
 */
test("every public write is limited, forms included", async () => {
  const doors = [
    "/book/not-a-real-service",
    "/book/link/not-a-real-token",
    "/booking/manage/not-a-real-token/cancel",
    "/booking/manage/not-a-real-token/reschedule",
  ];

  for (const door of doors) {
    resetRateLimits();
    let refused = 0;
    for (let i = 0; i < 12; i += 1) {
      const res = await app.request(`http://localhost${door}`, {
        method: "POST",
        headers: { origin: ORIGIN },
        body: new URLSearchParams({ name: "Nobody" }),
      });
      if (res.status === 429) refused += 1;
    }
    expect(refused, `${door} was never refused`).toBeGreaterThan(0);
  }

  resetRateLimits();
});

/**
 * And the page that reads one, which was the cheapest to ask for.
 *
 * `GET /booking/manage/:token` was the only public door with no limit at all,
 * and the dearest to answer: the token had no index behind it, so every request
 * scanned every booking the business had ever taken, and then a fortnight of
 * availability was computed to draw the grid. The reader's limit rather than the
 * booker's, because opening the page and looking at a few days is several
 * requests from one ordinary customer.
 */
test("every public page is limited, not only the JSON beside it", async () => {
  /*
   * The JSON doors have been limited since they were written. The HTML pages
   * that do strictly more work — each one computes a fortnight of availability
   * to shade its grid — had nothing, and the manage page had no index behind its
   * token either, so the cheapest request to make a lot of was the dearest to
   * answer.
   */
  /*
   * Nothing real behind any of them, and it stops at the first refusal.
   *
   * The guard runs before the lookup — that is the property, and it is the
   * stronger one: a guess costs a refusal rather than a query. It also makes this
   * cheap. The first version pointed at a real service, so each of its three
   * hundred and twenty requests drew a fortnight of availability; it ran in under
   * a fifth of a second here and timed out after five seconds on the build box,
   * which is twenty-five minutes of a shared runner spent on a test of mine.
   */
  for (const door of [
    "/book",
    "/book/not-a-real-service",
    "/book/link/not-a-real-token",
    "/booking/manage/not-a-real-token",
  ]) {
    resetRateLimits();
    let refused = false;
    for (let i = 0; i < 70 && !refused; i += 1) {
      refused = (await app.request(`http://localhost${door}`)).status === 429;
    }
    expect(refused, `${door} was never refused`).toBe(true);
  }
  resetRateLimits();
  // As above: two hundred and forty-four requests is the floor for four doors at
  // sixty a minute, and this one is the test that timed out at five seconds.
}, 30_000);

/**
 * And how much of one.
 *
 * Nothing bounded what a public door would take. The server's own ceiling is
 * sized for the one feature that legitimately wants half a gigabyte — reading an
 * archive back in, behind a session and a permission — and a booking is a few
 * hundred bytes, so everything between the two was a gap anybody on the internet
 * could stand in.
 */
test("a booking the size of a film is refused before it is read", async () => {
  resetRateLimits();
  const res = await app.request("http://localhost/api/booking", {
    method: "POST",
    headers: { "content-type": "application/json", origin: ORIGIN },
    body: JSON.stringify({ name: "x".repeat(2 * 1024 * 1024) }),
  });
  expect(res.status).toBe(413);
  resetRateLimits();
});

const book = (body: unknown, origin = ORIGIN) => {
  resetRateLimits();
  return app.request("http://localhost/api/booking", {
    method: "POST",
    headers: { "content-type": "application/json", origin },
    body: JSON.stringify(body),
  });
};

/**
 * What a stranger may send, per field.
 *
 * Every one of these lands in a `text` column and Postgres will take a megabyte
 * of any of them, from three doors that need no account: the page, the JSON
 * endpoint and the widget somebody embeds on their own site. The module already
 * knew to bound what it stores — the business's own questions have been cut to a
 * thousand characters since they were written — while the name and address
 * beside them took whatever arrived.
 */
const BOUNDS_DATE = "2027-05-21"; // a Friday nothing else here books on

test("a booking cannot be used as somewhere to keep a file", async () => {
  const slots = await slotsFor(BOUNDS_DATE);
  const target = slots[0];
  expect(target, "no slot to book").toBeDefined();

  const res = await book({
    serviceId,
    startsAt: target,
    name: "N".repeat(5_000),
    email: "long@buyer.example",
    phone: "0".repeat(5_000),
    notes: "x".repeat(50_000),
  });
  expect(res.status).toBe(201);

  const [row] = await db
    .select()
    .from(bookings)
    .where(eq(bookings.customerEmail, "long@buyer.example"));
  expect(row?.customerName.length).toBe(120);
  expect(row?.customerPhone?.length).toBe(40);
  expect(row?.notes?.length).toBe(2_000);
});

/*
 * And an address that is not one.
 *
 * Cut rather than refused is right for a name — a name shortened is still a
 * name, and refusing somebody over a paste is worse. An email address is the
 * exception: the shortened version is a *different* address, and one the
 * business would then write to. `type="email"` on the page is a courtesy to
 * whoever is typing and nothing at all to the JSON endpoint.
 */
test("an email address that cannot be written to is refused, not trimmed", async () => {
  const slots = await slotsFor(BOUNDS_DATE);
  for (const email of [
    "not-an-address",
    "two@@at.example",
    "no-tld@example",
    `${"a".repeat(250)}@buyer.example`,
  ]) {
    const res = await book({
      serviceId,
      startsAt: slots[1],
      name: "Hopeful",
      email,
    });
    expect(res.status, `${email.slice(0, 30)} was accepted`).toBe(400);
  }
});

async function slotsFor(date = DATE, which = serviceId): Promise<string[]> {
  const res = await publicGet(
    `/api/booking/slots?serviceId=${which}&date=${date}`,
  );
  const body = (await res.json()) as { slots: string[] };
  return body.slots;
}

/**
 * A diary put away under Modules takes no more appointments.
 *
 * Switching the module off hid the section and left the booking page taking
 * bookings — into a diary nobody could open, because the sidebar no longer had
 * it. Only a deliberate "off" does this: a module nobody has set up yet is
 * unchanged, and a booking somebody already holds is still theirs to move or
 * cancel.
 */
/**
 * A body of the wrong shape is a 400, not a crash.
 *
 * `{"name":[]}` made `body.name?.trim()` a TypeError, and this route — the one
 * an administrator creates services through — answered 500 "something went
 * wrong". Found by asking every route in the product for wrong things, on a
 * freshly installed instance; the public booking endpoint had the same fault.
 */
test("a service named with the wrong shape is refused, not a 500", async () => {
  for (const name of [[], {}, 42, null]) {
    const res = await app.request("http://localhost/api/scheduling/services", {
      method: "POST",
      headers,
      body: JSON.stringify({ name, durationMinutes: 30 }),
    });
    expect(res.status, `name: ${JSON.stringify(name)}`).toBe(400);
  }

  // And a real one still works.
  const ok = await app.request("http://localhost/api/scheduling/services", {
    method: "POST",
    headers,
    body: JSON.stringify({ name: "  Shaped well  ", durationMinutes: 30 }),
  });
  expect(ok.status).toBe(201);
  const made = (await ok.json()) as { service: { name: string } };
  expect(made.service.name).toBe("Shaped well");
});

/**
 * An edit to a service is read field by field. It copied whatever arrived
 * into the update, so `{}` for a duration, a list for a price, "Tuesday" for
 * the first day of a window and a kind of place nobody offered were all
 * saved, and the booking page worked its times out from them.
 */
test("a service edit of the wrong shape is refused, naming the field", async () => {
  for (const [field, value] of [
    ["durationMinutes", {}],
    ["priceCents", [100]],
    ["windowStartsOn", "Tuesday"],
    ["locationKind", "the moon"],
    ["publicBookable", "yes"],
    ["description", { text: "x" }],
  ] as const) {
    const res = await app.request(
      `http://localhost/api/scheduling/services/${serviceId}`,
      { method: "PATCH", headers, body: JSON.stringify({ [field]: value }) },
    );
    expect([field, res.status]).toEqual([field, 400]);
    expect(((await res.json()) as { error: string }).error).toContain(field);
  }
  const [stored] = await db
    .select()
    .from(services)
    .where(eq(services.id, serviceId));
  expect(stored?.durationMinutes).toBe(60);
  expect(stored?.locationKind).toBe("in_person");
});

test("a diary put away under Modules takes no bookings", async () => {
  const away = async (enabled: boolean) => {
    await db
      .insert(schema.moduleState)
      .values({ organizationId: orgId, moduleId: "scheduling", enabled })
      .onConflictDoUpdate({
        target: [
          schema.moduleState.organizationId,
          schema.moduleState.moduleId,
        ],
        set: { enabled },
      });
  };

  /*
   * However many are already here.
   *
   * This read `toHaveLength(0)` and so held only while this test ran before
   * every test that books — which is a fact about the order of a file, not
   * about the module. What is being asserted is that the refused booking
   * wrote nothing.
   */
  const already = (
    await db.select().from(bookings).where(eq(bookings.organizationId, orgId))
  ).length;

  try {
    await away(false);

    // Nothing to book: the list an embedded page reads is empty, the page a
    // customer books on is gone, and the write is refused.
    const listed = (await (
      await publicGet("/api/booking/services")
    ).json()) as {
      services: unknown[];
    };
    expect(listed.services).toEqual([]);
    expect((await app.request("http://localhost/book")).status).toBe(404);
    expect(
      (
        await book({
          serviceId,
          startsAt: `${DATE}T16:00:00.000Z`,
          name: "Nobody",
          email: "nobody@example.test",
        })
      ).status,
    ).toBe(404);
    expect(
      await db
        .select()
        .from(bookings)
        .where(eq(bookings.organizationId, orgId)),
    ).toHaveLength(already);

    // Set up again, and the diary is open.
    await away(true);
    expect((await app.request("http://localhost/book")).status).toBe(200);
  } finally {
    // No row is not an "off": nobody has been asked yet. And this must come
    // off whatever happened above — a module left switched off here is
    // forty-six failures in the rest of the file, none of them naming why.
    await db
      .delete(schema.moduleState)
      .where(eq(schema.moduleState.organizationId, orgId));
  }
  expect((await app.request("http://localhost/book")).status).toBe(200);
});

test("the public page lists bookable services with the business timezone", async () => {
  const res = await publicGet("/api/booking/services");
  expect(res.status).toBe(200);
  const body = (await res.json()) as {
    timeZone: string;
    services: { name: string; priceCents: number }[];
  };
  expect(body.timeZone).toBe("America/Denver");
  // By name, as the page orders them — not "whichever row the heap held
  // first", which is what this used to assert by accident.
  expect(body.services.map((s) => s.name)).toContain("Consultation");
  expect(body.services[0]?.priceCents).toBe(12500);
});

test("an unlisted origin is refused", async () => {
  const res = await publicGet("/api/booking/services", "https://evil.example");
  expect(res.status).toBe(404);
});

test("slots follow the business's own opening hours", async () => {
  const slots = await slotsFor();
  expect(slots).toHaveLength(8); // 09:00–17:00, hourly, last start 16:00
  // 09:00 Denver in March is 15:00 or 16:00 UTC depending on DST; assert the
  // local rendering rather than a hardcoded instant
  const first = new Intl.DateTimeFormat("en-GB", {
    timeZone: "America/Denver",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).format(new Date(slots[0] ?? ""));
  expect(first).toBe("09:00");
});

test("a closed day offers nothing", async () => {
  expect(await slotsFor("2027-03-14")).toEqual([]); // Sunday
});

/*
 * How far ahead the page will go.
 *
 * `horizonDays` has been in `scheduling_settings` since the module was written,
 * described as how far ahead the public page will offer, and until 5 October
 * 2026 nothing read it. A service with no window of its own was bookable for
 * ever: the grid draws whichever month it is asked for, so a customer could
 * step on to 2031 and take a slot, and the POST agreed because it generated the
 * same unbounded list to check against.
 *
 * This instance's fixture sets nine hundred days, so the Friday asked for here
 * is a thousand out — past the horizon on both the list and the booking.
 */
test("nothing beyond the booking horizon is offered", async () => {
  const far = new Date();
  far.setUTCDate(far.getUTCDate() + 1000);
  while (far.getUTCDay() !== 5) far.setUTCDate(far.getUTCDate() + 1);
  const date = far.toISOString().slice(0, 10);

  expect(await slotsFor(date)).toEqual([]);

  const res = await book({
    serviceId,
    startsAt: `${date}T16:00:00.000Z`,
    name: "Patient Person",
    email: "patient@buyer.example",
  });
  // 409, the same answer as a slot somebody else has taken: that time is not on
  // offer. The point is that it is refused, not which of the two it reads as.
  expect(res.status).toBe(409);
});

test("booking takes the slot out of circulation", async () => {
  const before = await slotsFor();
  const target = before[2];

  const res = await book({
    serviceId,
    startsAt: target,
    name: "Dana Pike",
    email: "dana@buyer.example",
    phone: "555-0100",
  });
  expect(res.status).toBe(201);

  const after = await slotsFor();
  expect(after).not.toContain(target);
  expect(after).toHaveLength(before.length - 1);
});

test("the same slot cannot be booked twice", async () => {
  const [taken] = await db
    .select()
    .from(bookings)
    .where(eq(bookings.organizationId, orgId));

  // Two people looking at the same page will both try the last slot; the
  // second must be told, not silently double-booked.
  const res = await book({
    serviceId,
    startsAt: taken?.startsAt.toISOString(),
    name: "Second Person",
    email: "second@buyer.example",
  });
  expect(res.status).toBe(409);
  const body = (await res.json()) as { slots: string[] };
  expect(Array.isArray(body.slots)).toBe(true); // and offered alternatives
});

test("a booking creates the contact and puts it on their timeline", async () => {
  const [contact] = await db
    .select()
    .from(schema.contacts)
    .where(eq(schema.contacts.email, "dana@buyer.example"));
  expect(contact?.organizationId).toBe(orgId);

  const activities = await db
    .select()
    .from(schema.activities)
    .where(eq(schema.activities.contactId, contact?.id ?? ""));
  expect(activities[0]?.type).toBe("meeting");
});

test("a repeat booking reuses the same contact", async () => {
  const slots = await slotsFor();
  await book({
    serviceId,
    startsAt: slots[0],
    name: "Dana Pike",
    email: "dana@buyer.example",
  });

  const rows = await db
    .select()
    .from(schema.contacts)
    .where(eq(schema.contacts.email, "dana@buyer.example"));
  expect(rows).toHaveLength(1);
});

test("a time made up by the caller is refused, not accepted", async () => {
  // 03:00 Denver is outside opening hours and was never offered
  const res = await book({
    serviceId,
    startsAt: "2027-03-12T10:00:00.000Z",
    name: "Night Owl",
    email: "owl@buyer.example",
  });
  expect(res.status).toBe(409);
});

test("time off removes the slots it covers", async () => {
  const slots = await slotsFor("2027-03-11"); // Thursday
  expect(slots.length).toBeGreaterThan(0);

  await app.request("http://localhost/api/scheduling/time-off", {
    method: "POST",
    headers,
    body: JSON.stringify({
      startsAt: "2027-03-11T00:00:00.000Z",
      endsAt: "2027-03-12T00:00:00.000Z",
      reason: "Public holiday",
    }),
  });

  expect(await slotsFor("2027-03-11")).toEqual([]);
});

test("a cancelled booking frees its slot again", async () => {
  const mine = await db
    .select()
    .from(bookings)
    .where(eq(bookings.organizationId, orgId));
  /*
   * One on this file's shared date, not whichever row came back first.
   *
   * The select had no order and no date in it, so as soon as another test
   * booked a different day this took that booking, cancelled it, and then
   * asserted the slot had come back on a date it was never on.
   */
  const booking = mine.find((b) => b.startsAt.toISOString().startsWith(DATE));
  expect(booking, "nothing is booked on the shared date").toBeDefined();

  const freed = booking?.startsAt.toISOString() ?? "";
  const before = await slotsFor();
  expect(before).not.toContain(freed);

  await app.request(`http://localhost/api/scheduling/bookings/${booking?.id}`, {
    method: "PATCH",
    headers,
    body: JSON.stringify({ status: "cancelled" }),
  });

  const after = await slotsFor();
  expect(after).toContain(freed);
});

test("a filled honeypot is accepted silently and books nothing", async () => {
  const slots = await slotsFor();
  const before = await db
    .select()
    .from(bookings)
    .where(eq(bookings.organizationId, orgId));

  const res = await book({
    serviceId,
    startsAt: slots[0],
    name: "Spam Bot",
    email: "bot@spam.example",
    [HONEYPOT_FIELD]: "http://buy-pills.example",
  });
  expect(res.status).toBe(202);

  const after = await db
    .select()
    .from(bookings)
    .where(eq(bookings.organizationId, orgId));
  expect(after.length).toBe(before.length);
});

test("a booking needs a name", async () => {
  const slots = await slotsFor();
  const res = await book({
    serviceId,
    startsAt: slots[0],
    email: "x@buyer.example",
  });
  expect(res.status).toBe(400);
});

test("an internal-only service is not offered publicly", async () => {
  const created = await app.request(
    "http://localhost/api/scheduling/services",
    {
      method: "POST",
      headers,
      body: JSON.stringify({
        name: "Internal review",
        durationMinutes: 30,
        publicBookable: false,
      }),
    },
  );
  const { service } = (await created.json()) as { service: { id: string } };

  const listed = await publicGet("/api/booking/services");
  const body = (await listed.json()) as { services: { id: string }[] };
  expect(body.services.some((s) => s.id === service.id)).toBe(false);

  const res = await publicGet(
    `/api/booking/slots?serviceId=${service.id}&date=${DATE}`,
  );
  expect(res.status).toBe(404);
});

test("the calendar feed needs its token and serves the bookings", async () => {
  const minted = await app.request("http://localhost/api/scheduling/calendar", {
    method: "POST",
    headers,
  });
  const { url } = (await minted.json()) as { url: string };
  const path = new URL(url).pathname;
  expect(path).toMatch(/^\/api\/booking\/calendar\/[\w-]{43}\.ics$/);

  const feed = await app.request(`http://localhost${path}`);
  expect(feed.status).toBe(200);
  expect(feed.headers.get("content-type")).toContain("text/calendar");
  const body = await feed.text();
  expect(body).toContain("BEGIN:VCALENDAR");
  expect(body).toContain("Consultation");

  // a guessed token gets the same answer as a URL that does not exist
  const wrong = await app.request(
    `http://localhost/api/booking/calendar/${"z".repeat(43)}.ics`,
  );
  expect(wrong.status).toBe(404);
});

test("rotating the token revokes the old feed", async () => {
  const before = await app.request("http://localhost/api/scheduling/calendar", {
    method: "POST",
    headers,
  });
  const oldPath = new URL(((await before.json()) as { url: string }).url)
    .pathname;

  const after = await app.request(
    "http://localhost/api/scheduling/calendar?rotate=1",
    { method: "POST", headers },
  );
  const newPath = new URL(((await after.json()) as { url: string }).url)
    .pathname;

  expect(newPath).not.toBe(oldPath);
  expect((await app.request(`http://localhost${oldPath}`)).status).toBe(404);
  expect((await app.request(`http://localhost${newPath}`)).status).toBe(200);
});

test("the calendar feed is not public without a session or token", async () => {
  const res = await app.request("http://localhost/api/scheduling/calendar", {
    method: "POST",
  });
  expect(res.status).toBe(401);
});

test("the reminder job sends once and never again", async () => {
  // a booking 12 hours out, inside the default 24-hour window
  const startsAt = new Date(Date.now() + 12 * 60 * 60 * 1000);
  const [row] = await db
    .insert(bookings)
    .values({
      organizationId: orgId,
      serviceId,
      startsAt,
      endsAt: new Date(startsAt.getTime() + 60 * 60_000),
      customerName: "Dana Pike",
      customerEmail: "dana@buyer.example",
    })
    .returning();

  expect((await sendBookingReminders()).sent).toBeGreaterThanOrEqual(1);

  const [after] = await db
    .select()
    .from(bookings)
    .where(eq(bookings.id, row?.id ?? ""));
  expect(after?.reminderSentAt).not.toBeNull();

  // a second pass must find nothing: the mark is what stops the nagging
  const again = await db
    .select()
    .from(bookings)
    .where(eq(bookings.organizationId, orgId));
  expect(dueForReminder(again, new Date(), 24).map((b) => b.id)).not.toContain(
    row?.id,
  );
});

test("an unknown timezone is refused rather than silently ignored", async () => {
  const res = await app.request("http://localhost/api/scheduling/settings", {
    method: "PUT",
    headers,
    body: JSON.stringify({ timeZone: "Mars/Olympus_Mons" }),
  });
  expect(res.status).toBe(400);
});

/**
 * An emptied Timezone box is "no zone set", not a zone called "".
 *
 * The empty string skipped the check and was stored, and every booking page
 * then threw building a date formatter for it. Saved now as UTC, and a row
 * still holding "" from before is read the same way.
 */
test("an empty timezone is UTC, and one already stored does not break booking", async () => {
  const put = (timeZone: string) =>
    app.request("http://localhost/api/scheduling/settings", {
      method: "PUT",
      headers,
      body: JSON.stringify({ timeZone }),
    });
  try {
    const saved = await put("");
    expect(saved.status).toBe(200);
    expect(
      ((await saved.json()) as { settings: { timeZone: string } }).settings
        .timeZone,
    ).toBe("UTC");

    await db
      .update(schedulingSettings)
      .set({ timeZone: "" })
      .where(eq(schedulingSettings.organizationId, orgId));
    const page = await publicGet(
      `/api/booking/slots?serviceId=${serviceId}&date=${DATE}`,
    );
    expect(page.status).toBe(200);
  } finally {
    await put("America/Denver");
  }
});

/**
 * Null clears the address, as the emptied box does.
 *
 * It was read as "keep the one there", so a caller clearing who hears about
 * new bookings was answered 200 and the notices kept going to the old address.
 */
test("a notify address sent as null is cleared, not kept", async () => {
  const put = (notifyEmail: string | null) =>
    app.request("http://localhost/api/scheduling/settings", {
      method: "PUT",
      headers,
      body: JSON.stringify({ notifyEmail }),
    });
  const stored = async () =>
    (
      await db
        .select({ notifyEmail: schedulingSettings.notifyEmail })
        .from(schedulingSettings)
        .where(eq(schedulingSettings.organizationId, orgId))
    )[0]?.notifyEmail;
  expect((await put("desk@acme.example")).status).toBe(200);
  expect(await stored()).toBe("desk@acme.example");
  expect((await put(null)).status).toBe(200);
  expect(await stored()).toBeNull();
});

test("opening hours that close before they open are refused", async () => {
  const res = await app.request("http://localhost/api/scheduling/hours", {
    method: "PUT",
    headers,
    body: JSON.stringify({
      hours: [{ weekday: 1, opensAt: "17:00", closesAt: "09:00" }],
    }),
  });
  expect(res.status).toBe(400);
});

/**
 * Scheduling holds a diary and the customers in it, and its public endpoints
 * mean the module is reachable without a session at all. This is the test that
 * says the management side stays inside one organization.
 */
test("opening hours that are not a list of days are refused by name", async () => {
  for (const [hours, field] of [
    [[null], "hours[0]"],
    [[{ weekday: 1, opensAt: "09:00", closesAt: "17:00" }, 5], "hours[1]"],
    ["Mon 9-5", "hours"],
  ] as const) {
    const res = await app.request("http://localhost/api/scheduling/hours", {
      method: "PUT",
      headers,
      body: JSON.stringify({ hours }),
    });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toContain(field);
  }
});

test("another organization's diary is invisible from here", async () => {
  const theirs = await makeOrganization(
    `other-org-${crypto.randomUUID().slice(0, 8)}`,
  );

  const [service] = await db
    .insert(services)
    .values({
      organizationId: theirs,
      name: "Their Secret Service",
      durationMinutes: 30,
      priceCents: 9999,
    })
    .returning();

  await db.insert(bookings).values({
    organizationId: theirs,
    serviceId: service?.id as string,
    startsAt: new Date("2027-05-05T09:00:00Z"),
    endsAt: new Date("2027-05-05T09:30:00Z"),
    customerName: "Their Private Customer",
    status: "confirmed",
  });

  for (const path of ["/api/scheduling/services", "/api/scheduling/bookings"]) {
    const res = await app.request(`http://localhost${path}`, { headers });
    const body = await res.text();
    expect(body).not.toContain("Their Secret Service");
    expect(body).not.toContain("Their Private Customer");
  }

  await dropOrganization(theirs);
});

/**
 * A Friday a week after DATE.
 *
 * Bookings block the whole business, not one service — a person cannot be in
 * two places — so these tests use a day nothing else in this file books on.
 */
const QUIET_DATE = "2027-03-19";

/** A third Friday, for the tests that need a whole empty day of their own. */
const TEAM_DATE = "2027-03-26";
/** And a fourth, so the collective test is not reading the round robin's work. */
const MEETING_DATE = "2027-04-02";
/** And a seventh, for the test about a customer's choice of colours. */
const THEME_DATE = "2027-04-23";
/** And a sixth, for the test about how close to an appointment one may change it. */
const LATE_DATE = "2027-04-16";
/** And a fifth, for the tests that block time from an outside calendar. */
const FEED_DATE = "2027-04-09";

test("a service on its own schedule is bookable in those hours, not the shop's", async () => {
  // The point of schedules: consultations are Tuesday and Thursday mornings
  // even though the business is open all week.
  const made = await app.request("http://localhost/api/scheduling/schedules", {
    method: "POST",
    headers,
    body: JSON.stringify({
      name: "Mornings only",
      intervals: [
        { weekday: 5, startsAt: "09:00", endsAt: "11:00" },
        { weekday: 4, startsAt: "09:00", endsAt: "11:00" },
      ],
    }),
  });
  expect(made.status).toBe(201);
  const { schedule } = (await made.json()) as { schedule: { id: string } };

  const created = await app.request(
    "http://localhost/api/scheduling/services",
    {
      method: "POST",
      headers,
      body: JSON.stringify({
        name: "Morning consultation",
        durationMinutes: 60,
        scheduleId: schedule.id,
      }),
    },
  );
  const { service } = (await created.json()) as { service: { id: string } };

  const res = await publicGet(
    `/api/booking/slots?serviceId=${service.id}&date=${QUIET_DATE}`,
  );
  const { slots } = (await res.json()) as { slots: string[] };

  // 09:00 and 10:00 in Denver, and nothing in the afternoon the business is
  // otherwise open for.
  expect(slots).toHaveLength(2);
  const shown = slots.map((s) =>
    new Intl.DateTimeFormat("en-GB", {
      timeZone: "America/Denver",
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    }).format(new Date(s)),
  );
  expect(shown).toEqual(["09:00", "10:00"]);
});

test("a date override closes a day for that service alone", async () => {
  const made = await app.request("http://localhost/api/scheduling/schedules", {
    method: "POST",
    headers,
    body: JSON.stringify({
      name: "Site visits",
      intervals: [{ weekday: 5, startsAt: "09:00", endsAt: "12:00" }],
    }),
  });
  const { schedule } = (await made.json()) as { schedule: { id: string } };

  const created = await app.request(
    "http://localhost/api/scheduling/services",
    {
      method: "POST",
      headers,
      body: JSON.stringify({
        name: "Site visit",
        durationMinutes: 60,
        scheduleId: schedule.id,
      }),
    },
  );
  const { service } = (await created.json()) as { service: { id: string } };

  const before = await publicGet(
    `/api/booking/slots?serviceId=${service.id}&date=${QUIET_DATE}`,
  );
  expect(((await before.json()) as { slots: string[] }).slots).toHaveLength(3);

  const blocked = await app.request(
    `http://localhost/api/scheduling/schedules/${schedule.id}/overrides`,
    {
      method: "POST",
      headers,
      body: JSON.stringify({ onDate: QUIET_DATE, closed: true }),
    },
  );
  expect(blocked.status).toBe(201);

  const after = await publicGet(
    `/api/booking/slots?serviceId=${service.id}&date=${QUIET_DATE}`,
  );
  expect(((await after.json()) as { slots: string[] }).slots).toHaveLength(0);

  // And the ordinary service, which follows the business's hours, is unmoved.
  const others = await publicGet(
    `/api/booking/slots?serviceId=${serviceId}&date=${QUIET_DATE}`,
  );
  expect(
    ((await others.json()) as { slots: string[] }).slots.length,
  ).toBeGreaterThan(0);
});

test("a schedule in use cannot be deleted out from under a service", async () => {
  const made = await app.request("http://localhost/api/scheduling/schedules", {
    method: "POST",
    headers,
    body: JSON.stringify({
      name: "In use",
      intervals: [{ weekday: 5, startsAt: "09:00", endsAt: "10:00" }],
    }),
  });
  const { schedule } = (await made.json()) as { schedule: { id: string } };

  await app.request("http://localhost/api/scheduling/services", {
    method: "POST",
    headers,
    body: JSON.stringify({
      name: "Attached",
      durationMinutes: 30,
      scheduleId: schedule.id,
    }),
  });

  const res = await app.request(
    `http://localhost/api/scheduling/schedules/${schedule.id}`,
    { method: "DELETE", headers },
  );
  // Deleting it would silently widen those services back to the business's
  // hours, and the first anybody would know is a booking on a day off.
  expect(res.status).toBe(409);
});

test("a service that needs more notice than the business does gets it", async () => {
  // A survey needs three days; a haircut can be booked this afternoon. The
  // notice belongs to the thing being booked, not to the shop.
  const created = await app.request(
    "http://localhost/api/scheduling/services",
    {
      method: "POST",
      headers,
      body: JSON.stringify({
        name: "Structural survey",
        durationMinutes: 60,
        // Two years, so a date this suite books comfortably falls inside it.
        minimumNoticeMinutes: 2 * 365 * 24 * 60,
      }),
    },
  );
  const { service } = (await created.json()) as { service: { id: string } };

  const guarded = await publicGet(
    `/api/booking/slots?serviceId=${service.id}&date=${QUIET_DATE}`,
  );
  expect(((await guarded.json()) as { slots: string[] }).slots).toHaveLength(0);

  // And the ordinary service, on the business's own lead time, is unaffected.
  const ordinary = await publicGet(
    `/api/booking/slots?serviceId=${serviceId}&date=${QUIET_DATE}`,
  );
  expect(
    ((await ordinary.json()) as { slots: string[] }).slots.length,
  ).toBeGreaterThan(0);
});

test("a customer can move their own booking without an account", async () => {
  // The alternative is ringing up during working hours — or not turning up,
  // which costs the business the slot.
  const booked = await book({
    serviceId,
    startsAt: (await slotsFor(QUIET_DATE))[0],
    name: "Mo Reschedule",
    email: "mo@example.test",
  });
  expect(booked.status).toBe(201);
  const { booking } = (await booked.json()) as {
    booking: { id: string; manageToken: string; startsAt: string };
  };
  expect(booking.manageToken).toBeTruthy();

  const page = await app.request(
    `http://localhost/booking/manage/${booking.manageToken}`,
  );
  expect(page.status).toBe(200);
  const html = await page.text();
  expect(html).toContain("Your booking");
  // The slot they are already in is not offered as a move.
  expect(html).not.toContain(`value="${booking.startsAt}"`);

  const free = (await slotsFor(QUIET_DATE)).find(
    (slot) => slot !== booking.startsAt,
  );
  if (!free) throw new Error("nothing else was free to move to");

  const form = new FormData();
  form.set("startsAt", free);
  const moved = await app.request(
    `http://localhost/booking/manage/${booking.manageToken}/reschedule`,
    { method: "POST", body: form },
  );
  expect(moved.status).toBe(200);
  expect(await moved.text()).toContain("your new time");

  const [after] = await db
    .select()
    .from(bookings)
    .where(eq(bookings.id, booking.id));
  expect(after?.startsAt.toISOString()).toBe(free);
  // What it was moved from is kept: the business needs to know it changed.
  expect(after?.rescheduledFrom?.toISOString()).toBe(booking.startsAt);
  // And the reminder goes again for the new time.
  expect(after?.reminderSentAt).toBeNull();
});

/**
 * A booking's manage page hands out nobody's account link, and the email hands out
 * only a brand-new customer's.
 *
 * A booking is made by typing a name and an email address, and nothing in the flow
 * proves the typist owns either — `upsertContact` matches an existing CRM contact
 * by email, and minted that contact a portal token if it had none. So the manage
 * page, which is authenticated by the *booking's* token and therefore readable by
 * whoever made the booking, was printing a working `/account/:token` for whoever
 * owns the address typed in: book an appointment in a customer's name, open your own
 * manage page, follow the link, read their invoices, orders and subscriptions.
 *
 * This test used to assert that link was there. Its title said "and nobody else's"
 * and it only ever checked the booker's own contact, so the attack it was named for
 * was the one thing it did not try.
 *
 * Two rules now. The manage page prints no account link at all, because the token
 * that opens it proves nothing about an address. And the confirmation email carries
 * one only for a contact the booking itself created — a contact with no history has
 * nothing to disclose — which is also the channel that proves control, because it
 * goes to the address.
 */
test("the manage page hands out no account link, whoever booked", async () => {
  const booked = await book({
    serviceId,
    startsAt: (await slotsFor(QUIET_DATE))[0],
    name: "Ada Account",
    email: `ada-account-${crypto.randomUUID()}@example.test`,
  });
  expect(booked.status).toBe(201);
  const { booking } = (await booked.json()) as {
    booking: { id: string; manageToken: string };
  };

  const [row] = await db
    .select()
    .from(bookings)
    .where(eq(bookings.id, booking.id));
  const [contact] = await db
    .select()
    .from(schema.contacts)
    .where(eq(schema.contacts.id, row?.contactId as string));
  // The contact and its token still exist — the portal is not the thing removed.
  expect(contact?.portalToken).toBeTruthy();

  const previous = process.env.SENTRELLO_BASE_URL;
  process.env.SENTRELLO_BASE_URL = "https://instance.example.test";
  const page = await app.request(
    `http://localhost/booking/manage/${booking.manageToken}`,
  );
  process.env.SENTRELLO_BASE_URL = previous;

  const html = await page.text();
  expect(html).not.toContain("/account/");
  expect(html).not.toContain(contact?.portalToken as string);
  expect(html).not.toContain("everything you have with us");

  // Give QUIET_DATE's slot back — every other test in this file shares
  // that day's diary, one calendar per business.
  await app.request(
    `http://localhost/booking/manage/${booking.manageToken}/cancel`,
    { method: "POST" },
  );
});

test("a booking with no email gets no account link on its manage page", async () => {
  const booked = await book({
    serviceId,
    startsAt: (await slotsFor(QUIET_DATE))[0],
    name: "No Email",
  });
  expect(booked.status).toBe(201);
  const { booking } = (await booked.json()) as {
    booking: { id: string; manageToken: string };
  };

  const page = await app.request(
    `http://localhost/booking/manage/${booking.manageToken}`,
  );
  const html = await page.text();
  expect(html).not.toContain("everything you have with us");

  await app.request(
    `http://localhost/booking/manage/${booking.manageToken}/cancel`,
    { method: "POST" },
  );
});

test("a customer can cancel, and the slot comes back", async () => {
  const when = (await slotsFor(QUIET_DATE))[0];
  if (!when) throw new Error("nothing was free to book");
  const booked = await book({
    serviceId,
    startsAt: when,
    name: "Cass Cancel",
    email: "cass@example.test",
  });
  const { booking } = (await booked.json()) as {
    booking: { id: string; manageToken: string };
  };

  // While it stands, that time is not offered to anybody else.
  expect(await slotsFor(QUIET_DATE)).not.toContain(when);

  const cancelled = await app.request(
    `http://localhost/booking/manage/${booking.manageToken}/cancel`,
    { method: "POST" },
  );
  expect(cancelled.status).toBe(200);
  expect(await cancelled.text()).toContain("canceled");

  const [after] = await db
    .select()
    .from(bookings)
    .where(eq(bookings.id, booking.id));
  expect(after?.status).toBe("cancelled");
  expect(after?.cancelledAt).toBeTruthy();

  // And somebody else can have it.
  expect(await slotsFor(QUIET_DATE)).toContain(when);
});

test("a link that is not somebody's booking is a 404, not a refusal", async () => {
  // Telling somebody a link is real but not theirs is telling them something.
  expect(
    (await app.request("http://localhost/booking/manage/short")).status,
  ).toBe(404);
  expect(
    (await app.request(`http://localhost/booking/manage/${"0".repeat(43)}`))
      .status,
  ).toBe(404);
  expect(
    (
      await app.request(
        `http://localhost/booking/manage/${"0".repeat(43)}/cancel`,
        { method: "POST" },
      )
    ).status,
  ).toBe(404);
});

test("a booking cannot be moved onto a time somebody else has taken", async () => {
  // The page they are looking at was rendered before the other person booked.
  const free = await slotsFor(QUIET_DATE);
  const mine = free[0];
  const theirs = free[1];
  if (!mine || !theirs) throw new Error("two free slots were needed");

  const first = await book({
    serviceId,
    startsAt: mine,
    name: "First Booker",
    email: "first@example.test",
  });
  const { booking } = (await first.json()) as {
    booking: { id: string; manageToken: string };
  };

  await book({
    serviceId,
    startsAt: theirs,
    name: "Second Booker",
    email: "second@example.test",
  });

  const form = new FormData();
  form.set("startsAt", theirs);
  const refused = await app.request(
    `http://localhost/booking/manage/${booking.manageToken}/reschedule`,
    { method: "POST", body: form },
  );
  expect(refused.status).toBe(200);
  expect(await refused.text()).toContain("just gone");

  // And they still have the time they had.
  const [after] = await db
    .select()
    .from(bookings)
    .where(eq(bookings.id, booking.id));
  expect(after?.startsAt.toISOString()).toBe(mine);
});

/**
 * Two customers moving their own, separate bookings onto the same free slot
 * at the same instant. Symmetric on purpose — two requests through the same
 * code path, so nothing but real locking decides who gets it. Without one,
 * both read "free" before either writes, and the slot ends up holding two
 * confirmed bookings.
 */
test("two reschedules cannot both land on the same slot", async () => {
  // Its own service, so this does not compete with every other test for a
  // share of the default service's daily slots on QUIET_DATE.
  const created = await app.request(
    "http://localhost/api/scheduling/services",
    {
      method: "POST",
      headers,
      body: JSON.stringify({ name: "Reschedule race", durationMinutes: 60 }),
    },
  );
  const { service } = (await created.json()) as { service: { id: string } };

  const free = await slotsFor(QUIET_DATE, service.id);
  const [target, fromA, fromB] = free;
  if (!target || !fromA || !fromB)
    throw new Error("three free slots were needed");

  const [bookedA, bookedB] = await Promise.all([
    book({
      serviceId: service.id,
      startsAt: fromA,
      name: "Rescheduling Rita",
      email: `rita-${crypto.randomUUID().slice(0, 6)}@buyer.example`,
    }),
    book({
      serviceId: service.id,
      startsAt: fromB,
      name: "Rescheduling Ravi",
      email: `ravi-${crypto.randomUUID().slice(0, 6)}@buyer.example`,
    }),
  ]);
  const { booking: bookingA } = (await bookedA.json()) as {
    booking: { id: string; manageToken: string };
  };
  const { booking: bookingB } = (await bookedB.json()) as {
    booking: { id: string; manageToken: string };
  };

  const formA = new FormData();
  formA.set("startsAt", target);
  const formB = new FormData();
  formB.set("startsAt", target);
  const [movedA, movedB] = await Promise.all([
    app.request(
      `http://localhost/booking/manage/${bookingA.manageToken}/reschedule`,
      { method: "POST", body: formA },
    ),
    app.request(
      `http://localhost/booking/manage/${bookingB.manageToken}/reschedule`,
      { method: "POST", body: formB },
    ),
  ]);
  expect(movedA.status).toBe(200);
  expect(movedB.status).toBe(200);
  const texts = await Promise.all([movedA.text(), movedB.text()]);
  const wins = texts.filter((t) => t.includes("your new time"));
  const refusals = texts.filter((t) => t.includes("just gone"));
  // One of them got the slot; the other was told it had just gone.
  expect(wins).toHaveLength(1);
  expect(refusals).toHaveLength(1);

  const atTarget = await db
    .select()
    .from(bookings)
    .where(
      and(
        eq(bookings.serviceId, service.id),
        eq(bookings.startsAt, new Date(target)),
        eq(bookings.status, "confirmed"),
      ),
    );
  // Whichever won, only one confirmed booking holds the slot — never both.
  expect(atTarget).toHaveLength(1);

  // Give QUIET_DATE's slots back — every other test in this file shares
  // that day's diary, one calendar per business.
  await app.request(
    `http://localhost/booking/manage/${bookingA.manageToken}/cancel`,
    { method: "POST" },
  );
  await app.request(
    `http://localhost/booking/manage/${bookingB.manageToken}/cancel`,
    { method: "POST" },
  );
});

test("what the business asks is on the form, and the answers land on the booking", async () => {
  // The alternative to asking here is a phone call the next morning, which is
  // the thing this module exists to remove.
  const created = await app.request(
    "http://localhost/api/scheduling/services",
    {
      method: "POST",
      headers,
      body: JSON.stringify({ name: "Dog groom", durationMinutes: 60 }),
    },
  );
  const { service } = (await created.json()) as { service: { id: string } };

  const askBreed = await app.request(
    `http://localhost/api/scheduling/services/${service.id}/questions`,
    {
      method: "POST",
      headers,
      body: JSON.stringify({ label: "Breed", required: true }),
    },
  );
  expect(askBreed.status).toBe(201);
  const { question } = (await askBreed.json()) as {
    question: { id: string };
  };

  await app.request(
    `http://localhost/api/scheduling/services/${service.id}/questions`,
    {
      method: "POST",
      headers,
      body: JSON.stringify({
        label: "Size",
        kind: "select",
        options: ["Small", "Large"],
      }),
    },
  );

  // The public page asks them.
  const form = await publicGet(`/book/${service.id}`);
  const html = await form.text();
  expect(html).toContain("Breed");
  expect(html).toContain("Small");

  const when = (await slotsFor(QUIET_DATE, service.id))[0];
  if (!when) throw new Error("nothing was free to book");

  // Sent straight to the endpoint with the required answer missing.
  const missing = await book({
    serviceId: service.id,
    startsAt: when,
    name: "Dee Owner",
    email: "dee@example.test",
  });
  expect(missing.status).toBe(400);
  expect(((await missing.json()) as { error: string }).error).toContain(
    "Breed",
  );

  const booked = await book({
    serviceId: service.id,
    startsAt: when,
    name: "Dee Owner",
    email: "dee@example.test",
    [`q_${question.id}`]: "Border collie",
    q_nonsense: "should not be kept",
  });
  expect(booked.status).toBe(201);

  const { booking } = (await booked.json()) as { booking: { id: string } };
  const [stored] = await db
    .select()
    .from(bookings)
    .where(eq(bookings.id, booking.id));
  expect(stored?.answers).toEqual({ [question.id]: "Border collie" });
});

test("a course is booked in one go, and each session stands on its own", async () => {
  const created = await app.request(
    "http://localhost/api/scheduling/services",
    {
      method: "POST",
      headers,
      body: JSON.stringify({
        name: "Physio course",
        durationMinutes: 60,
        recurringMax: 4,
        recurringInterval: "weekly",
      }),
    },
  );
  const { service } = (await created.json()) as { service: { id: string } };

  const when = (await slotsFor(QUIET_DATE, service.id))[0];
  if (!when) throw new Error("nothing was free to book");

  const booked = await book({
    serviceId: service.id,
    startsAt: when,
    name: "Ronnie Repeat",
    email: "ronnie@example.test",
    repeat: 4,
  });
  expect(booked.status).toBe(201);

  const rows = await db
    .select()
    .from(bookings)
    .where(eq(bookings.customerEmail, "ronnie@example.test"));
  expect(rows).toHaveLength(4);

  // One series, in order, a week apart.
  const series = new Set(rows.map((r) => r.seriesId));
  expect(series.size).toBe(1);
  expect([...series][0]).toBeTruthy();
  const times = rows
    .sort((a, b) => a.startsAt.getTime() - b.startsAt.getTime())
    .map((r) => r.startsAt.getTime());
  expect((times[1] ?? 0) - (times[0] ?? 0)).toBe(7 * 24 * 3600_000);
  expect(rows.map((r) => r.seriesIndex).sort()).toEqual([1, 2, 3, 4]);

  // Each carries its own link, because each is moved or missed on its own.
  expect(new Set(rows.map((r) => r.manageToken)).size).toBe(4);
});

test("a date in the middle that is taken is left out and said so", async () => {
  // A course with a hole in it is something the customer needs to know about
  // now, not on the day.
  const created = await app.request(
    "http://localhost/api/scheduling/services",
    {
      method: "POST",
      headers,
      body: JSON.stringify({
        name: "Weekly lesson",
        durationMinutes: 60,
        recurringMax: 3,
      }),
    },
  );
  const { service } = (await created.json()) as { service: { id: string } };

  const first = (await slotsFor(QUIET_DATE, service.id))[0];
  if (!first) throw new Error("nothing was free to book");

  // Somebody else takes the second week's slot first.
  const secondWeek = new Date(
    new Date(first).getTime() + 7 * 24 * 3600_000,
  ).toISOString();
  const blocker = await book({
    serviceId: service.id,
    startsAt: secondWeek,
    name: "Blocker",
    email: "blocker@example.test",
  });
  expect(blocker.status).toBe(201);

  const res = await book({
    serviceId: service.id,
    startsAt: first,
    name: "Holey Course",
    email: "holey@example.test",
    repeat: 3,
  });
  expect(res.status).toBe(201);

  const rows = await db
    .select()
    .from(bookings)
    .where(eq(bookings.customerEmail, "holey@example.test"));
  expect(rows).toHaveLength(2);
  expect(rows.some((r) => r.startsAt.toISOString() === secondWeek)).toBe(false);
});

test("a service that does not offer a course sells one appointment", async () => {
  const when = (await slotsFor(QUIET_DATE))[0];
  if (!when) throw new Error("nothing was free to book");

  const res = await book({
    serviceId,
    startsAt: when,
    name: "Single Sam",
    email: "sam@example.test",
    // Asked for anyway, straight at the endpoint.
    repeat: 6,
  });
  expect(res.status).toBe(201);

  const rows = await db
    .select()
    .from(bookings)
    .where(eq(bookings.customerEmail, "sam@example.test"));
  expect(rows).toHaveLength(1);
  expect(rows[0]?.seriesId).toBeNull();
});

test("cancelling one session leaves the course standing; cancelling the course does not", async () => {
  const created = await app.request(
    "http://localhost/api/scheduling/services",
    {
      method: "POST",
      headers,
      body: JSON.stringify({
        name: "Course to cancel",
        durationMinutes: 60,
        recurringMax: 3,
      }),
    },
  );
  const { service } = (await created.json()) as { service: { id: string } };
  const when = (await slotsFor(QUIET_DATE, service.id))[0];
  if (!when) throw new Error("nothing was free to book");

  const booked = await book({
    serviceId: service.id,
    startsAt: when,
    name: "Cara Course",
    email: "cara@example.test",
    repeat: 3,
  });
  const { booking } = (await booked.json()) as {
    booking: { manageToken: string };
  };

  const mine = async () =>
    db
      .select()
      .from(bookings)
      .where(eq(bookings.customerEmail, "cara@example.test"));
  expect(await mine()).toHaveLength(3);

  // The page offers both, and says how many the second one takes.
  const page = await app.request(
    `http://localhost/booking/manage/${booking.manageToken}`,
  );
  const html = await page.text();
  expect(html).toContain("Cancel this booking");
  expect(html).toContain("other 2 in the course");
  /*
   * And which session of the course it is.
   *
   * `seriesIndex` has been written on every booking in a series since courses
   * were built and read by nothing, so somebody holding a reminder for one of
   * three sessions could not tell which one they were looking at. "The other 2
   * in the course" says how many are left and never where they are in it.
   */
  expect(html).toContain("session 1 of 3");

  // One session first.
  await app.request(
    `http://localhost/booking/manage/${booking.manageToken}/cancel`,
    { method: "POST" },
  );
  let rows = await mine();
  expect(rows.filter((r) => r.status === "cancelled")).toHaveLength(1);
  expect(rows.filter((r) => r.status === "confirmed")).toHaveLength(2);

  // Then the rest, from one of the sessions that is left.
  const next = rows.find((r) => r.status === "confirmed");
  await app.request(
    `http://localhost/booking/manage/${next?.manageToken}/cancel?series=1`,
    { method: "POST" },
  );
  rows = await mine();
  expect(rows.filter((r) => r.status === "confirmed")).toHaveLength(0);
});

test("cancelling a course does not reach back into what already happened", async () => {
  // Marking last week's session as cancelled would rewrite what the business
  // actually did — and it was attended.
  const seriesId = crypto.randomUUID();
  const [past] = await db
    .insert(bookings)
    .values({
      organizationId: orgId,
      serviceId,
      startsAt: new Date("2026-01-08T17:00:00Z"),
      endsAt: new Date("2026-01-08T18:00:00Z"),
      customerName: "Past Session",
      customerEmail: "past@example.test",
      status: "confirmed",
      seriesId,
      seriesIndex: 1,
      manageToken: `${"p".repeat(20)}${crypto.randomUUID()}`,
    })
    .returning();
  const [future] = await db
    .insert(bookings)
    .values({
      organizationId: orgId,
      serviceId,
      startsAt: new Date("2027-06-08T17:00:00Z"),
      endsAt: new Date("2027-06-08T18:00:00Z"),
      customerName: "Past Session",
      customerEmail: "past@example.test",
      status: "confirmed",
      seriesId,
      seriesIndex: 2,
      manageToken: `${"f".repeat(20)}${crypto.randomUUID()}`,
    })
    .returning();

  await app.request(
    `http://localhost/booking/manage/${future?.manageToken}/cancel?series=1`,
    { method: "POST" },
  );

  const [stillPast] = await db
    .select()
    .from(bookings)
    .where(eq(bookings.id, past?.id ?? ""));
  const [nowCancelled] = await db
    .select()
    .from(bookings)
    .where(eq(bookings.id, future?.id ?? ""));

  expect(stillPast?.status).toBe("confirmed");
  expect(nowCancelled?.status).toBe("cancelled");
});

test("round robin offers whoever is free, and shares the work out", async () => {
  // Two physios, one diary each. The customer picks a time and gets whichever
  // of them has the least on — without that the first name does everything.
  const [alex] = await db
    .insert(schema.user)
    .values({
      id: `alex-${suffix}`,
      name: "Alex Physio",
      email: `alex-${suffix}@example.test`,
      emailVerified: true,
      createdAt: new Date(),
      updatedAt: new Date(),
    })
    .returning();
  const [bo] = await db
    .insert(schema.user)
    .values({
      id: `bo-${suffix}`,
      name: "Bo Physio",
      email: `bo-${suffix}@example.test`,
      emailVerified: true,
      createdAt: new Date(),
      updatedAt: new Date(),
    })
    .returning();
  await db.insert(schema.member).values([
    {
      id: `m-alex-${suffix}`,
      organizationId: orgId,
      userId: alex?.id ?? "",
      role: "member",
      createdAt: new Date(),
    },
    {
      id: `m-bo-${suffix}`,
      organizationId: orgId,
      userId: bo?.id ?? "",
      role: "member",
      createdAt: new Date(),
    },
  ]);

  const created = await app.request(
    "http://localhost/api/scheduling/services",
    {
      method: "POST",
      headers,
      body: JSON.stringify({ name: "Physio", durationMinutes: 60 }),
    },
  );
  const { service } = (await created.json()) as { service: { id: string } };

  const assigned = await app.request(
    `http://localhost/api/scheduling/services/${service.id}/hosts`,
    {
      method: "PUT",
      headers,
      body: JSON.stringify({
        assignment: "round_robin",
        hosts: [{ userId: alex?.id }, { userId: bo?.id }],
      }),
    },
  );
  expect(assigned.status).toBe(200);

  // Two customers, two appointments at the same time is impossible for one
  // person and fine for two.
  const times = await slotsFor(TEAM_DATE, service.id);
  const first = times[0];
  if (!first) throw new Error("nothing was free to book");

  const one = await book({
    serviceId: service.id,
    startsAt: first,
    name: "Patient One",
    email: "one@example.test",
  });
  expect(one.status).toBe(201);

  const two = await book({
    serviceId: service.id,
    startsAt: first,
    name: "Patient Two",
    email: "two@example.test",
  });
  expect(two.status).toBe(201);

  const taken = await db
    .select()
    .from(bookings)
    .where(eq(bookings.serviceId, service.id));
  expect(taken).toHaveLength(2);
  // One each: the second went to whoever was not already booked.
  expect(new Set(taken.map((t) => t.staffUserId)).size).toBe(2);

  // And a third at that time has nobody left to take it.
  const three = await book({
    serviceId: service.id,
    startsAt: first,
    name: "Patient Three",
    email: "three@example.test",
  });
  expect(three.status).toBe(409);

  // Bo leaves. Nothing here was told, and the next hour has one host left.
  await db.delete(schema.member).where(eq(schema.member.id, `m-bo-${suffix}`));
  try {
    const next = times[1];
    if (!next) throw new Error("no second slot");
    const four = await book({
      serviceId: service.id,
      startsAt: next,
      name: "Patient Four",
      email: "four@example.test",
    });
    expect(four.status).toBe(201);
    const five = await book({
      serviceId: service.id,
      startsAt: next,
      name: "Patient Five",
      email: "five@example.test",
    });
    expect(five.status).toBe(409);
    const [given] = await db
      .select({ staff: bookings.staffUserId })
      .from(bookings)
      .where(
        and(
          eq(bookings.serviceId, service.id),
          eq(bookings.customerName, "Patient Four"),
        ),
      );
    expect(given?.staff).toBe(alex?.id);
  } finally {
    await db.insert(schema.member).values({
      id: `m-bo-${suffix}`,
      organizationId: orgId,
      userId: bo?.id ?? "",
      role: "member",
      createdAt: new Date(),
    });
  }
});

test("a collective event is offered only when everybody is free", async () => {
  const [cass] = await db
    .insert(schema.user)
    .values({
      id: `cass-${suffix}`,
      name: "Cass",
      email: `cass-${suffix}@example.test`,
      emailVerified: true,
      createdAt: new Date(),
      updatedAt: new Date(),
    })
    .returning();
  await db.insert(schema.member).values({
    id: `m-cass-${suffix}`,
    organizationId: orgId,
    userId: cass?.id ?? "",
    role: "member",
    createdAt: new Date(),
  });

  const created = await app.request(
    "http://localhost/api/scheduling/services",
    {
      method: "POST",
      headers,
      body: JSON.stringify({ name: "Review meeting", durationMinutes: 60 }),
    },
  );
  const { service } = (await created.json()) as { service: { id: string } };
  await app.request(
    `http://localhost/api/scheduling/services/${service.id}/hosts`,
    {
      method: "PUT",
      headers,
      body: JSON.stringify({
        assignment: "collective",
        hosts: [{ userId: `alex-${suffix}` }, { userId: cass?.id }],
      }),
    },
  );

  const before = await slotsFor(MEETING_DATE, service.id);
  expect(before.length).toBeGreaterThan(0);
  const when = before[0];
  if (!when) throw new Error("nothing was free");

  // One of them is busy at that time; the meeting cannot happen.
  await db.insert(bookings).values({
    organizationId: orgId,
    serviceId,
    staffUserId: cass?.id,
    startsAt: new Date(when),
    endsAt: new Date(new Date(when).getTime() + 3600_000),
    customerName: "Someone else",
    status: "confirmed",
  });

  const after = await slotsFor(MEETING_DATE, service.id);
  // Alex is still free then — a round robin would still offer it, and that is
  // exactly the difference this test exists to hold.
  expect(after).not.toContain(when);
  expect(before.length - after.length).toBe(1);
});

test("an hour in somebody's own calendar is not offered to a customer", async () => {
  // The half that stops a double booking: the dentist, the school run, the
  // meeting somebody else organised.
  const slots = await slotsFor(FEED_DATE);
  const taken = slots[1];
  if (!taken) throw new Error("nothing was free to block");

  const ics = [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "BEGIN:VEVENT",
    `DTSTART:${taken.replace(/[-:]/g, "").replace(/\.\d{3}/, "")}`,
    `DTEND:${new Date(new Date(taken).getTime() + 3600_000)
      .toISOString()
      .replace(/[-:]/g, "")
      .replace(/\.\d{3}/, "")}`,
    "SUMMARY:Dentist",
    "END:VEVENT",
    "END:VCALENDAR",
  ].join("\r\n");

  const made = await app.request("http://localhost/api/scheduling/calendars", {
    method: "POST",
    headers,
    body: JSON.stringify({
      name: "Owner's own",
      url: "https://calendar.example/private.ics",
    }),
  });
  expect(made.status).toBe(201);
  // The address is a credential — anybody holding it can read the diary — so
  // it does not come back out.
  const body = (await made.json()) as { calendar: Record<string, unknown> };
  expect(body.calendar.url).toBeUndefined();
  expect(body.calendar.host).toBe("calendar.example");

  const { refreshCalendars } = await import("./calendars");
  const outcome = await refreshCalendars(
    new Date(taken),
    async () => new Response(ics, { status: 200 }),
  );
  expect(outcome.fetched).toBeGreaterThanOrEqual(1);

  const after = await slotsFor(FEED_DATE);
  expect(after).not.toContain(taken);
  expect(slots.length - after.length).toBe(1);
});

test("a calendar that cannot be read keeps what it last knew", async () => {
  // An unreachable calendar has not become free, and clearing it is precisely
  // how a double booking happens.
  const slots = await slotsFor(FEED_DATE);
  const before = slots.length;

  const { refreshCalendars } = await import("./calendars");
  const outcome = await refreshCalendars(new Date(), async () => {
    throw new Error("connection refused");
  });
  expect(outcome.failed).toBeGreaterThan(0);

  expect((await slotsFor(FEED_DATE)).length).toBe(before);

  // And the failure is on the record rather than silent.
  const listed = await app.request(
    "http://localhost/api/scheduling/calendars",
    { headers },
  );
  const { calendars } = (await listed.json()) as {
    calendars: { lastError: string | null }[];
  };
  expect(calendars.some((cal) => cal.lastError)).toBe(true);
});

test("a former employee's diary is no longer read", async () => {
  // Their secret calendar address, fetched every few minutes after they left,
  // and their dentist still blocking the business's slots.
  const [feed] = await db
    .insert(calendarFeeds)
    .values({
      organizationId: orgId,
      userId: `left-${suffix}`,
      name: "Gone",
      url: "https://calendar.example/left.ics",
    })
    .returning();
  if (!feed) throw new Error("no feed");
  await db.insert(externalBusy).values({
    organizationId: orgId,
    feedId: feed.id,
    userId: feed.userId,
    startsAt: new Date(),
    endsAt: new Date(Date.now() + 3600_000),
  });

  const asked: string[] = [];
  const { refreshCalendars } = await import("./calendars");
  await refreshCalendars(new Date(), async (url) => {
    asked.push(url);
    return new Response("BEGIN:VCALENDAR\r\nEND:VCALENDAR", { status: 200 });
  });

  expect(asked).not.toContain(feed.url);
  expect(asked.length).toBeGreaterThan(0);
  const left = await db
    .select()
    .from(externalBusy)
    .where(eq(externalBusy.feedId, feed.id));
  expect(left).toEqual([]);
});

test("a calendar address has to be one the server can fetch", async () => {
  for (const url of [
    "http://calendar.example/x.ics",
    "javascript:alert(1)",
    "nope",
  ]) {
    const res = await app.request("http://localhost/api/scheduling/calendars", {
      method: "POST",
      headers,
      body: JSON.stringify({ name: "Bad", url }),
    });
    expect(res.status).toBe(400);
  }

  // webcal: is what a calendar app hands you, and it is https underneath.
  const ok = await app.request("http://localhost/api/scheduling/calendars", {
    method: "POST",
    headers,
    body: JSON.stringify({
      name: "Webcal",
      url: "webcal://calendar.example/feed.ics",
    }),
  });
  expect(ok.status).toBe(201);
});

/**
 * A service that charges raises an invoice, and the invoice reaches the books.
 *
 * Invoicing owns money on this platform, so a booking that charges produces a
 * document Invoicing understands rather than a second checkout. What is worth
 * testing is that the whole chain happened: a real invoice, for the right
 * amount, with a balanced entry behind it — and that the booking knows which
 * invoice is its own.
 */
test("a booking for a paid service raises an invoice in Invoicing", async () => {
  const created = await app.request(
    "http://localhost/api/scheduling/services",
    {
      method: "POST",
      headers,
      body: JSON.stringify({
        name: "Paid survey",
        durationMinutes: 60,
        priceCents: 15_000,
        paymentMode: "invoice",
      }),
    },
  );
  expect(created.status).toBe(201);
  const { service } = (await created.json()) as { service: { id: string } };

  const slots = await slotsFor(DATE, service.id);
  expect(slots.length).toBeGreaterThan(0);

  const res = await book({
    serviceId: service.id,
    startsAt: slots[0],
    name: "Iris Vance",
    email: `paid-${crypto.randomUUID().slice(0, 6)}@buyer.example`,
  });
  expect(res.status).toBe(201);
  const { booking } = (await res.json()) as { booking: { id: string } };

  const [row] = await db
    .select()
    .from(bookings)
    .where(eq(bookings.id, booking.id));
  expect(row?.invoiceId).toBeTruthy();

  const [invoice] = await db
    .select()
    .from(schema.invoices)
    .where(eq(schema.invoices.id, row?.invoiceId as string));
  expect(invoice?.totalCents).toBe(15_000);
  // Open, not draft: the customer has booked and owes for it.
  expect(invoice?.status).toBe("open");

  // And it is in the books, balanced.
  const lines = await db
    .select({
      debitCents: schema.journalLines.debitCents,
      creditCents: schema.journalLines.creditCents,
    })
    .from(schema.journalLines)
    .innerJoin(
      schema.journalEntries,
      eq(schema.journalEntries.id, schema.journalLines.entryId),
    )
    .where(eq(schema.journalEntries.source, `invoice:${invoice?.id}`));
  const debits = lines.reduce((sum, l) => sum + l.debitCents, 0);
  expect(debits).toBe(15_000);
  expect(lines.reduce((sum, l) => sum + l.creditCents, 0)).toBe(debits);
});

/**
 * The bill reaches the customer in the confirmation, as a link they can open.
 *
 * The invoice was raised and the customer was never told it existed: the
 * confirmation said when, and nothing about what was owed. The link is the
 * one Invoicing's own Share button makes, so the invoice has to carry a token
 * and be published for it to open at all.
 */
const BILL_DATE = "2027-05-07";

async function paidService(body: Record<string, unknown> = {}) {
  const created = await app.request(
    "http://localhost/api/scheduling/services",
    {
      method: "POST",
      headers,
      body: JSON.stringify({
        name: `Paid ${crypto.randomUUID().slice(0, 6)}`,
        durationMinutes: 60,
        priceCents: 8_000,
        paymentMode: "invoice",
        ...body,
      }),
    },
  );
  expect(created.status).toBe(201);
  return ((await created.json()) as { service: { id: string } }).service.id;
}

test("a booking's invoice is shared, so the confirmation can link to it", async () => {
  const id = await paidService();
  const slots = await slotsFor(BILL_DATE, id);
  const res = await book({
    serviceId: id,
    startsAt: slots[0],
    name: "Link Reader",
    email: `link-${crypto.randomUUID().slice(0, 6)}@buyer.example`,
  });
  expect(res.status).toBe(201);
  const { booking } = (await res.json()) as { booking: { id: string } };
  const [row] = await db
    .select()
    .from(bookings)
    .where(eq(bookings.id, booking.id));
  const [invoice] = await db
    .select()
    .from(schema.invoices)
    .where(eq(schema.invoices.id, row?.invoiceId as string));
  expect(invoice?.shareToken).toBeTruthy();
  expect(invoice?.published).toBe(true);
});

/**
 * A bill that was refused is on the booking, counted on the dashboard, and
 * can be tried again — once.
 *
 * Raising an invoice is never allowed to fail a booking, and until now the
 * failure went to the log and nowhere else. A rate that does not exist is the
 * refusal used here: Invoicing words it for a person, and fixing the service
 * is how a business would put it right.
 */
test("a refused invoice is shown on the booking, counted, and retried once", async () => {
  const id = await paidService();
  await db
    .update(services)
    .set({ taxDefinitionId: crypto.randomUUID() })
    .where(eq(services.id, id));

  const slots = await slotsFor(BILL_DATE, id);
  const res = await book({
    serviceId: id,
    startsAt: slots[1],
    name: "Refused Bill",
    email: `refused-${crypto.randomUUID().slice(0, 6)}@buyer.example`,
  });
  // The booking stands whatever the books said.
  expect(res.status).toBe(201);
  const { booking } = (await res.json()) as { booking: { id: string } };

  const [failed] = await db
    .select()
    .from(bookings)
    .where(eq(bookings.id, booking.id));
  expect(failed?.invoiceId).toBeNull();
  expect(failed?.invoiceError).toContain("tax rate does not exist");
  expect(failed?.invoiceFailedAt).toBeTruthy();

  const before = await schedulingFigures(orgId);
  const unbilled = before.find((f) => f.label === "Invoices not raised");
  expect(unbilled?.value).toBeGreaterThanOrEqual(1);

  // Put right where it went wrong, then asked again.
  await db
    .update(services)
    .set({ taxDefinitionId: null })
    .where(eq(services.id, id));
  const retry = await app.request(
    `http://localhost/api/scheduling/bookings/${booking.id}/invoice`,
    { method: "POST", headers },
  );
  expect(retry.status).toBe(200);
  const { booking: after } = (await retry.json()) as {
    booking: { invoiceId: string | null; invoiceError: string | null };
  };
  expect(after.invoiceId).toBeTruthy();
  expect(after.invoiceError).toBeNull();

  // Nothing left to retry, so a second press raises nothing.
  const again = await app.request(
    `http://localhost/api/scheduling/bookings/${booking.id}/invoice`,
    { method: "POST", headers },
  );
  expect(again.status).toBe(409);
  const raised = await db
    .select({ id: schema.invoices.id })
    .from(schema.invoices)
    .where(eq(schema.invoices.id, after.invoiceId as string));
  expect(raised).toHaveLength(1);

  const figures = await schedulingFigures(orgId);
  expect(figures.find((f) => f.label === "Invoices not raised")?.value).toBe(
    Number(unbilled?.value ?? 1) - 1,
  );
});

test("retrying an invoice needs a session", async () => {
  const res = await app.request(
    `http://localhost/api/scheduling/bookings/${crypto.randomUUID()}/invoice`,
    { method: "POST" },
  );
  expect(res.status).toBe(401);
});

/**
 * An inactive service is kept and listed, and nobody can book it.
 *
 * The flag was checked by every public route and set by no screen; the
 * editor's control is asserted in `reachable-ui.test.ts`, and this is the
 * half that says what the control does.
 */
test("a service switched off is still listed for staff and offers no times", async () => {
  const id = await paidService({ paymentMode: "none", priceCents: 0 });
  const off = await app.request(
    `http://localhost/api/scheduling/services/${id}`,
    { method: "PATCH", headers, body: JSON.stringify({ active: false }) },
  );
  expect(off.status).toBe(200);

  const listed = await app.request("http://localhost/api/scheduling/services", {
    headers,
  });
  const { services: all } = (await listed.json()) as {
    services: { id: string; active: boolean }[];
  };
  expect(all.find((s) => s.id === id)?.active).toBe(false);

  const res = await book({
    serviceId: id,
    startsAt: `${BILL_DATE}T17:00:00.000Z`,
    name: "Too Late",
    email: "late@buyer.example",
  });
  expect(res.status).toBe(404);
});

test("the settings say which country, so the screen can name a postal code", async () => {
  const res = await app.request("http://localhost/api/scheduling/settings", {
    headers,
  });
  const body = (await res.json()) as Record<string, unknown>;
  expect("country" in body).toBe(true);
});

/**
 * The day the bill names, which is the diary's day and not the machine's.
 *
 * `startsAt` is a moment — an hour somebody booked — so the day it falls on is
 * a question about where the business is, and `toDateString()` answered it with
 * wherever the machine was. A half-nine appointment in Denver is already
 * tomorrow in UTC, and that is what went onto the invoice: an appointment the
 * customer has on Friday, billed as Saturday's.
 *
 * The clock is moved to UTC for the request, because that is the only way to
 * see it: the diary here is Denver, so a host in Denver gets the right answer
 * from the wrong code and this test would pass on a laptop while shipping the
 * fault. Restored by assignment rather than `delete`, which leaves Bun unable to
 * honour the next change at all.
 */
test("the bill names the day the appointment is on, where the business is", async () => {
  const created = await app.request(
    "http://localhost/api/scheduling/services",
    {
      method: "POST",
      headers,
      body: JSON.stringify({
        name: "Evening call",
        durationMinutes: 60,
        priceCents: 9_000,
        paymentMode: "invoice",
      }),
    },
  );
  expect(created.status).toBe(201);
  const { service } = (await created.json()) as { service: { id: string } };

  // Half nine on the evening of Friday 12 March in Denver, which is already
  // Saturday the 13th in UTC.
  const [pending] = await db
    .insert(bookings)
    .values({
      organizationId: orgId,
      serviceId: service.id,
      startsAt: new Date("2027-03-13T04:30:00Z"),
      endsAt: new Date("2027-03-13T05:30:00Z"),
      status: "pending",
      customerName: "Late Booker",
      customerEmail: `evening-${crypto.randomUUID().slice(0, 6)}@buyer.example`,
    })
    .returning();
  if (!pending) throw new Error("could not create the pending booking");

  const was =
    process.env.TZ ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
  process.env.TZ = "UTC";
  let res: Response;
  try {
    res = await app.request(
      `http://localhost/api/scheduling/bookings/${pending.id}`,
      {
        method: "PATCH",
        headers,
        body: JSON.stringify({ status: "confirmed" }),
      },
    );
  } finally {
    process.env.TZ = was;
  }
  expect(res.status).toBe(200);

  const [row] = await db
    .select()
    .from(bookings)
    .where(eq(bookings.id, pending.id));
  expect(row?.invoiceId).toBeTruthy();

  const [invoice] = await db
    .select()
    .from(schema.invoices)
    .where(eq(schema.invoices.id, row?.invoiceId as string));
  expect(invoice?.notes).toBe("Evening call — Mar 12, 2027");
  expect(invoice?.notes).not.toContain("Mar 13");
});

test("a service that does not charge raises nothing", async () => {
  // Every service that existed before payment mode did. The price may still be
  // shown; the business bills however it already did.
  const created = await app.request(
    "http://localhost/api/scheduling/services",
    {
      method: "POST",
      headers,
      body: JSON.stringify({
        name: "Free chat",
        durationMinutes: 30,
        priceCents: 5_000,
      }),
    },
  );
  const { service } = (await created.json()) as { service: { id: string } };
  const slots = await slotsFor(DATE, service.id);
  const res = await book({
    serviceId: service.id,
    startsAt: slots[0],
    name: "Nobody Owes",
    email: `free-${crypto.randomUUID().slice(0, 6)}@buyer.example`,
  });
  expect(res.status).toBe(201);
  const { booking } = (await res.json()) as { booking: { id: string } };

  const [row] = await db
    .select()
    .from(bookings)
    .where(eq(bookings.id, booking.id));
  expect(row?.invoiceId).toBeNull();
});

test("charging for something priced at nothing is refused", async () => {
  const res = await app.request("http://localhost/api/scheduling/services", {
    method: "POST",
    headers,
    body: JSON.stringify({
      name: "Priceless",
      durationMinutes: 30,
      paymentMode: "invoice",
    }),
  });
  expect(res.status).toBe(400);
});

/**
 * What happened to a booking, as opposed to what it says now.
 *
 * The row is overwritten every time somebody changes their mind, so the
 * question a business actually asks — who moved it, and when did they tell us
 * — has no answer without this.
 */
test("a booking keeps a history of what was done to it", async () => {
  const slots = await slotsFor();
  const res = await book({
    serviceId,
    startsAt: slots[0],
    name: "Wilhelmina Fry",
    email: `history-${crypto.randomUUID().slice(0, 6)}@buyer.example`,
  });
  expect(res.status).toBe(201);
  const { booking } = (await res.json()) as { booking: { id: string } };

  // Staff mark it as a no-show.
  const changed = await app.request(
    `http://localhost/api/scheduling/bookings/${booking.id}`,
    {
      method: "PATCH",
      headers,
      body: JSON.stringify({ status: "no_show" }),
    },
  );
  expect(changed.status).toBe(200);

  const read = await app.request(
    `http://localhost/api/scheduling/bookings/${booking.id}/history`,
    { headers },
  );
  expect(read.status).toBe(200);
  const { history } = (await read.json()) as {
    history: {
      action: string;
      actor: string;
      detail: Record<string, unknown>;
    }[];
  };

  const actions = history.map((h) => h.action);
  expect(actions).toContain("booked");
  expect(actions).toContain("status");

  /**
   * The previous value is the point.
   *
   * "cancelled" is obvious from the row. "confirmed → no_show, by Marion, at
   * four" is the thing somebody needs when a customer says nobody told them.
   */
  const change = history.find((h) => h.action === "status");
  expect(change?.detail.from).toBe("confirmed");
  expect(change?.detail.to).toBe("no_show");
  expect(change?.actor).toContain("@");

  // The customer booked it, and the trail says so rather than naming staff.
  expect(history.find((h) => h.action === "booked")?.actor).toBe("customer");
});

test("a booking's history is not another organization's to read", async () => {
  const res = await app.request(
    `http://localhost/api/scheduling/bookings/${crypto.randomUUID()}/history`,
    { headers },
  );
  expect(res.status).toBe(404);
});

/**
 * "Tuesday shows nothing" is the support question this module gets.
 *
 * The answer is always one of a handful of things, and the troubleshooter has
 * to name which — reporting what availability actually used, not a second
 * derivation of it, because an explanation that disagrees with the page sends
 * somebody hunting a problem they do not have.
 */
test("the troubleshooter explains a day with nothing on it", async () => {
  // A Sunday: the seeded hours are weekdays, so nothing is offered.
  const sunday = "2026-09-06";
  const res = await app.request(
    `http://localhost/api/scheduling/troubleshoot?serviceId=${serviceId}&date=${sunday}`,
    { headers },
  );
  expect(res.status).toBe(200);
  const body = (await res.json()) as {
    slots: string[];
    notes: string[];
    hoursThatDay: unknown[];
  };
  expect(body.slots).toHaveLength(0);
  expect(body.hoursThatDay).toHaveLength(0);
  expect(body.notes.join(" ")).toContain("No opening hours");
});

test("the troubleshooter agrees with the page it is explaining", async () => {
  const offered = await slotsFor();
  const res = await app.request(
    `http://localhost/api/scheduling/troubleshoot?serviceId=${serviceId}&date=${DATE}`,
    { headers },
  );
  const body = (await res.json()) as { slots: string[] };
  // The same times, from the same computation. A troubleshooter that answers
  // differently from the booking page is worse than none at all.
  expect(body.slots).toEqual(offered);
});

test("the troubleshooter names what is in the way", async () => {
  const slots = await slotsFor();
  await book({
    serviceId,
    startsAt: slots[0],
    name: "In The Way",
    email: `way-${crypto.randomUUID().slice(0, 6)}@buyer.example`,
  });

  const res = await app.request(
    `http://localhost/api/scheduling/troubleshoot?serviceId=${serviceId}&date=${DATE}`,
    { headers },
  );
  const body = (await res.json()) as {
    busy: { source: string }[];
    notes: string[];
  };
  // Labelled, because a booking reads very differently from somebody's own
  // calendar when you are working out why a slot vanished.
  expect(body.busy.some((b) => b.source === "an existing booking")).toBe(true);
});

/**
 * And which setting closed the window, not merely that one did.
 *
 * Three can: a rolling number of days on the service, a fixed end date on the
 * service, and how far ahead the instance offers at all. "Past the end of the
 * booking window" was true of all three and no use to somebody working out which
 * box to change — and the instance-wide one is the box nobody would think to look
 * in, because it is not on the service at all.
 *
 * The comparison was wrong as well. Both ends of a window are whole days where the
 * business is, and this compared the date against an instant: west of Greenwich
 * the day *after* the window closed still read as inside it, so the tool somebody
 * opens to find out why a day is empty said nothing about it.
 */
/**
 * Whole days and whole minutes, or a refusal.
 *
 * These three went in as whatever arrived. A negative notice read as "none
 * needed" wherever it was compared; a negative horizon read as "no limit" — the
 * same shape as the lead-time bug fixed this morning, written a second time in
 * the settings route. And a settings screen is the one place where saying so is
 * better than quietly deciding what somebody meant.
 */
test("a negative or fractional setting is refused rather than stored", async () => {
  const put = (body: unknown) =>
    app.request("http://localhost/api/scheduling/settings", {
      method: "PUT",
      headers,
      body: JSON.stringify(body),
    });

  for (const body of [
    { leadTimeMinutes: -30 },
    { horizonDays: -1 },
    { horizonDays: 1.5 },
    { reminderHoursBefore: -24 },
    { horizonDays: "soon" },
    // Lists that aren't lists: a string was walked a letter at a time into
    // the embed page's frame-ancestors header, and a number made it a 500.
    { allowedOrigins: "example.com" },
    { allowedOrigins: 5 },
    { allowedOrigins: [{ host: "example.com" }] },
    // One address per entry: a `;` would start another directive.
    { allowedOrigins: ["example.com; script-src *"] },
    { allowedOrigins: ["a.example b.example"] },
    // An empty entry is no address and no postcode.
    { allowedOrigins: [""] },
    { allowedOrigins: ["example.com", "  "] },
    { serviceAreaCodes: "SW1A" },
    { serviceAreaCodes: [{}] },
    { serviceAreaCodes: [" "] },
  ]) {
    const res = await put(body);
    expect(res.status, `${JSON.stringify(body)} was accepted`).toBe(400);
  }

  // Guarding the loop: the ones that are fine still are, or this would pass
  // against a route that refuses everything.
  expect((await put({ horizonDays: 900, leadTimeMinutes: 0 })).ok).toBe(true);
  const after = (await (
    await app.request("http://localhost/api/scheduling/settings", { headers })
  ).json()) as { settings: { horizonDays: number; leadTimeMinutes: number } };
  expect(after.settings.horizonDays).toBe(900);
  expect(after.settings.leadTimeMinutes).toBe(0);
});

/**
 * A time somebody typed belongs to the business, not to the browser.
 *
 * Both controls on the time-off form are `datetime-local`, which sends
 * `2026-10-12T09:00` and says nothing about a zone. The screen used to wrap each
 * in `new Date(...)` first, which parses a zone-less time in the *browser's*
 * zone — so a receptionist on a laptop in Berlin booking a Denver business's
 * Friday off blocked out the Thursday evening and most of the Friday morning,
 * against hours that are kept in the business's own zone.
 *
 * A caller that names its own zone is still taken at its word, which is what the
 * API answers with and what an integration sends.
 */
test("a time off typed without a zone is read where the business is", async () => {
  const made = await app.request("http://localhost/api/scheduling/time-off", {
    method: "POST",
    headers,
    body: JSON.stringify({
      // No Z and no offset: a wall clock, as the form sends it.
      startsAt: "2027-06-14T09:00",
      endsAt: "2027-06-14T17:00",
      reason: "Typed, not converted",
    }),
  });
  expect(made.status).toBeLessThan(300);

  // The fixture's organization keeps its books in Denver, where nine in the
  // morning in June is 15:00 UTC.
  const [row] = await db
    .select()
    .from(timeOff)
    .where(eq(timeOff.reason, "Typed, not converted"));
  expect(row?.startsAt.toISOString()).toBe("2027-06-14T15:00:00.000Z");
  expect(row?.endsAt.toISOString()).toBe("2027-06-14T23:00:00.000Z");

  // And one that says Z means Z.
  const explicit = await app.request(
    "http://localhost/api/scheduling/time-off",
    {
      method: "POST",
      headers,
      body: JSON.stringify({
        startsAt: "2027-06-15T09:00:00.000Z",
        endsAt: "2027-06-15T17:00:00.000Z",
        reason: "Named its own zone",
      }),
    },
  );
  expect(explicit.status).toBeLessThan(300);
  const [named] = await db
    .select()
    .from(timeOff)
    .where(eq(timeOff.reason, "Named its own zone"));
  expect(named?.startsAt.toISOString()).toBe("2027-06-15T09:00:00.000Z");
});

test("the troubleshooter says which setting closed the window", async () => {
  const far = new Date();
  far.setUTCDate(far.getUTCDate() + 1200);
  const date = far.toISOString().slice(0, 10);

  const res = await app.request(
    `http://localhost/api/scheduling/troubleshoot?serviceId=${serviceId}&date=${date}`,
    { headers },
  );
  const body = (await res.json()) as { notes: string[] };
  const said = body.notes.join(" ");
  expect(said).toContain("how far ahead this instance offers");
  // The last day it does offer, so somebody can see what they are up against.
  expect(said).toMatch(/\d{4}-\d{2}-\d{2}/);
});

test("the troubleshooter refuses a service that is not this organization's", async () => {
  const res = await app.request(
    `http://localhost/api/scheduling/troubleshoot?serviceId=${crypto.randomUUID()}&date=${DATE}`,
    { headers },
  );
  expect(res.status).toBe(404);
});

/**
 * The private link, walked the way a customer walks it.
 *
 * The unit tests cover expiry and the race. This covers the thing that was
 * actually broken when the screen was written: the link showed a URL the
 * server did not serve, so the feature existed everywhere except where
 * somebody would use it.
 */
test("a private link books a service the public page will not", async () => {
  const created = await app.request(
    "http://localhost/api/scheduling/services",
    {
      method: "POST",
      headers,
      body: JSON.stringify({
        name: "By invitation",
        durationMinutes: 30,
        publicBookable: false,
      }),
    },
  );
  const { service } = (await created.json()) as { service: { id: string } };

  // It is not on the public page, which is the point.
  const listed = await publicGet("/api/booking/services");
  const shown = (await listed.json()) as { services: { id: string }[] };
  expect(shown.services.some((s) => s.id === service.id)).toBe(false);

  const minted = await app.request(
    `http://localhost/api/scheduling/services/${service.id}/links`,
    { method: "POST", headers, body: JSON.stringify({ maxUses: 1 }) },
  );
  expect(minted.status).toBe(201);
  const { link } = (await minted.json()) as { link: { token: string } };

  // The page the link opens exists and names the service.
  const opened = await app.request(`http://localhost/book/link/${link.token}`);
  expect(opened.status).toBe(200);
  expect(await opened.text()).toContain("By invitation");

  /**
   * And the times come back through the link's own endpoint.
   *
   * The public slots endpoint refuses anything not on the booking page, which
   * is exactly what this points at — so the link needs its own way to answer,
   * or it works as a page and not at all as an embed.
   */
  const times = await publicGet(
    `/api/booking/private/${link.token}?date=${DATE}`,
  );
  expect(times.status).toBe(200);
  const { slots } = (await times.json()) as { slots: string[] };
  expect(slots.length).toBeGreaterThan(0);
  resetRateLimits();
  const booked = await app.request("http://localhost/api/booking", {
    method: "POST",
    headers: { "content-type": "application/json", origin: ORIGIN },
    body: JSON.stringify({
      privateToken: link.token,
      serviceId: service.id,
      startsAt: slots[0],
      name: "Invited Guest",
      email: `invited-${crypto.randomUUID().slice(0, 6)}@buyer.example`,
    }),
  });
  expect(booked.status).toBe(201);

  // One use, and it is spent: the page now says so rather than 404ing.
  const again = await app.request(`http://localhost/book/link/${link.token}`);
  expect(again.status).toBe(410);
  expect(await again.text()).toContain("expired");
});

/**
 * And a link reaches past where the public page stops.
 *
 * `horizonDays` is described in the schema as how far ahead *the public page*
 * will offer, and a private link exists to book what the public page does not
 * offer — a site visit in six months, a course that starts next year. Honouring
 * the page's reach on a link would refuse the exact booking the business sent
 * somebody a link to make.
 *
 * All three doors have to agree or the page offers a slot the post then calls
 * unavailable: the page, the endpoint an embed of it calls, and the booking
 * itself.
 */
test("a private link books further ahead than the public page offers", async () => {
  const created = await app.request(
    "http://localhost/api/scheduling/services",
    {
      method: "POST",
      headers,
      body: JSON.stringify({
        name: "Far future visit",
        durationMinutes: 30,
        publicBookable: false,
      }),
    },
  );
  const { service } = (await created.json()) as { service: { id: string } };
  const minted = await app.request(
    `http://localhost/api/scheduling/services/${service.id}/links`,
    { method: "POST", headers, body: JSON.stringify({}) },
  );
  const { link } = (await minted.json()) as { link: { token: string } };

  // Well past this instance's nine hundred days.
  const far = new Date();
  far.setUTCDate(far.getUTCDate() + 1400);
  while (far.getUTCDay() !== 5) far.setUTCDate(far.getUTCDate() + 1);
  const date = far.toISOString().slice(0, 10);

  const times = await publicGet(
    `/api/booking/private/${link.token}?date=${date}`,
  );
  expect(times.status).toBe(200);
  const { slots } = (await times.json()) as { slots: string[] };
  expect(slots.length, "the link offered nothing that far out").toBeGreaterThan(
    0,
  );

  // And the booking agrees with the page, which is the half that would have
  // failed on its own.
  resetRateLimits();
  const booked = await app.request("http://localhost/api/booking", {
    method: "POST",
    headers: { "content-type": "application/json", origin: ORIGIN },
    body: JSON.stringify({
      privateToken: link.token,
      serviceId: service.id,
      startsAt: slots[0],
      name: "Patient Guest",
      email: `far-${crypto.randomUUID().slice(0, 6)}@buyer.example`,
    }),
  });
  expect(booked.status).toBe(201);
});

test("a booking through a link is refused once the link is finished", async () => {
  const created = await app.request(
    "http://localhost/api/scheduling/services",
    {
      method: "POST",
      headers,
      body: JSON.stringify({
        name: "One shot",
        durationMinutes: 30,
        publicBookable: false,
      }),
    },
  );
  const { service } = (await created.json()) as { service: { id: string } };
  const minted = await app.request(
    `http://localhost/api/scheduling/services/${service.id}/links`,
    { method: "POST", headers, body: JSON.stringify({ maxUses: 1 }) },
  );
  const { link } = (await minted.json()) as {
    link: { id: string; token: string };
  };

  // Spend it without booking, then try.
  await app.request(`http://localhost/api/scheduling/links/${link.id}`, {
    method: "DELETE",
    headers,
  });

  resetRateLimits();
  const res = await app.request("http://localhost/api/booking", {
    method: "POST",
    headers: { "content-type": "application/json", origin: ORIGIN },
    body: JSON.stringify({
      privateToken: link.token,
      serviceId: service.id,
      startsAt: new Date(`${DATE}T10:00:00Z`).toISOString(),
      name: "Too Late",
      email: `late-${crypto.randomUUID().slice(0, 6)}@buyer.example`,
    }),
  });
  expect(res.status).toBeGreaterThanOrEqual(400);
});

/**
 * An update route that spreads the request body writes whatever it is sent.
 *
 * This one used to, with `id` and `organizationId` picked back out — which
 * covers the two fields somebody thought of and nothing added since. What it
 * accepts is named now, and this is the test that says so.
 */
test("a service update writes only the fields it names", async () => {
  const created = await app.request(
    "http://localhost/api/scheduling/services",
    {
      method: "POST",
      headers,
      body: JSON.stringify({ name: "Guarded", durationMinutes: 30 }),
    },
  );
  const { service } = (await created.json()) as {
    service: { id: string; createdAt: string };
  };

  const res = await app.request(
    `http://localhost/api/scheduling/services/${service.id}`,
    {
      method: "PATCH",
      headers,
      body: JSON.stringify({
        name: "Renamed",
        // None of these are the API's to accept.
        createdAt: "1999-01-01T00:00:00.000Z",
        organizationId: "somebody-else",
      }),
    },
  );
  expect(res.status).toBe(200);

  const [row] = await db
    .select()
    .from(services)
    .where(eq(services.id, service.id));
  // The field it names changed.
  expect(row?.name).toBe("Renamed");
  // The ones it does not, did not.
  expect(row?.organizationId).toBe(orgId);
  expect(new Date(row?.createdAt as Date).getFullYear()).toBeGreaterThan(2000);
});

test("zero seats is refused on update as well as on create", async () => {
  const created = await app.request(
    "http://localhost/api/scheduling/services",
    {
      method: "POST",
      headers,
      body: JSON.stringify({ name: "Capped", durationMinutes: 30, seats: 4 }),
    },
  );
  const { service } = (await created.json()) as { service: { id: string } };

  const res = await app.request(
    `http://localhost/api/scheduling/services/${service.id}`,
    { method: "PATCH", headers, body: JSON.stringify({ seats: 0 }) },
  );
  expect(res.status).toBe(400);

  const [row] = await db
    .select()
    .from(services)
    .where(eq(services.id, service.id));
  expect(row?.seats).toBe(4);
});

/**
 * Two people going for the last place at the same moment.
 *
 * Re-checking availability before inserting is not enough on its own: both
 * requests can read "one place left" and both write. It matters more with
 * seats than without — a single slot is two people who happened to click
 * together, while a class of twelve is twelve people sent the same link at
 * once, which is the ordinary way a class fills.
 */
test("only one of two simultaneous bookings gets the last place", async () => {
  const created = await app.request(
    "http://localhost/api/scheduling/services",
    {
      method: "POST",
      headers,
      body: JSON.stringify({
        name: "Two places only",
        durationMinutes: 60,
        seats: 2,
      }),
    },
  );
  const { service } = (await created.json()) as { service: { id: string } };

  const slots = await slotsFor(DATE, service.id);
  const when = slots[0] as string;

  // Fill one of the two places.
  resetRateLimits();
  const first = await book({
    serviceId: service.id,
    startsAt: when,
    name: "First",
    email: `first-${crypto.randomUUID().slice(0, 6)}@buyer.example`,
  });
  expect(first.status).toBe(201);

  // Then two people go for the last one together.
  resetRateLimits();
  const [a, b] = await Promise.all([
    book({
      serviceId: service.id,
      startsAt: when,
      name: "Race A",
      email: `a-${crypto.randomUUID().slice(0, 6)}@buyer.example`,
    }),
    book({
      serviceId: service.id,
      startsAt: when,
      name: "Race B",
      email: `b-${crypto.randomUUID().slice(0, 6)}@buyer.example`,
    }),
  ]);

  const won = [a, b].filter((r) => r.status === 201);
  expect(won).toHaveLength(1);

  // And the class holds exactly its two, not three.
  const rows = await db
    .select()
    .from(bookings)
    .where(
      and(
        eq(bookings.serviceId, service.id),
        eq(bookings.startsAt, new Date(when)),
      ),
    );
  expect(rows).toHaveLength(2);
});

/**
 * Building the seventh service by copying the sixth.
 *
 * A business whose services differ by half an hour should not type every field
 * again, and the copy has to bring the questions with it — a duplicate that
 * quietly stops asking for the gate code is the kind of difference nobody
 * notices until the van is outside.
 */
test("a service can be duplicated, questions and all", async () => {
  const [original] = await db
    .insert(services)
    .values({
      organizationId: orgId,
      name: "Deep clean",
      durationMinutes: 120,
      priceCents: 18000,
      bufferMinutes: 15,
      active: true,
      publicBookable: true,
      checkServiceArea: true,
    })
    .returning();
  if (!original) throw new Error("could not create the service to copy");

  await db.insert(bookingQuestions).values({
    organizationId: orgId,
    serviceId: original.id,
    label: "Gate code",
    kind: "text",
    required: true,
  });

  const res = await app.request(
    `http://localhost/api/scheduling/services/${original.id}/duplicate`,
    { method: "POST", headers },
  );
  expect(res.status).toBe(201);
  const { service: copy } = (await res.json()) as { service: typeof original };

  expect(copy.name).toBe("Deep clean (copy)");
  expect(copy.durationMinutes).toBe(120);
  expect(copy.bufferMinutes).toBe(15);
  expect(copy.checkServiceArea).toBe(true);
  // Private until somebody says otherwise: a half-edited duplicate must not
  // appear on the booking page the moment it is made.
  expect(copy.publicBookable).toBe(false);

  const asked = await db
    .select()
    .from(bookingQuestions)
    .where(eq(bookingQuestions.serviceId, copy.id));
  expect(asked.map((q) => q.label)).toEqual(["Gate code"]);
});

test("a service that has been booked cannot be deleted", async () => {
  // serviceId has bookings from the tests above.
  const res = await app.request(
    `http://localhost/api/scheduling/services/${serviceId}`,
    { method: "DELETE", headers },
  );
  expect(res.status).toBe(409);
  expect(((await res.json()) as { error: string }).error).toContain(
    "turn it off instead",
  );

  // And it is still there, because a refusal that deletes anything is not one.
  const [still] = await db
    .select()
    .from(services)
    .where(eq(services.id, serviceId));
  expect(still).toBeDefined();
});

test("a service nobody booked is deleted, and takes its questions with it", async () => {
  const [spare] = await db
    .insert(services)
    .values({
      organizationId: orgId,
      name: "Mistyped service",
      durationMinutes: 30,
      priceCents: 0,
      active: true,
    })
    .returning();
  if (!spare) throw new Error("could not create the service to delete");
  await db.insert(bookingQuestions).values({
    organizationId: orgId,
    serviceId: spare.id,
    label: "Anything else",
  });

  const res = await app.request(
    `http://localhost/api/scheduling/services/${spare.id}`,
    { method: "DELETE", headers },
  );
  expect(res.status).toBe(200);

  expect(
    await db.select().from(services).where(eq(services.id, spare.id)),
  ).toHaveLength(0);
  expect(
    await db
      .select()
      .from(bookingQuestions)
      .where(eq(bookingQuestions.serviceId, spare.id)),
  ).toHaveLength(0);
});

/**
 * Moving a booking, and the point at which it is too late.
 *
 * Set by James, 21 September: a customer may move an appointment to any open
 * slot, and nothing may change inside twenty-four hours. A slot given up the
 * night before is one nobody else can take, and the business has already
 * turned other people away for it.
 */
test("a customer is offered days beyond the one they booked", async () => {
  const booked = await book({
    serviceId,
    startsAt: (await slotsFor(QUIET_DATE))[0],
    name: "Ola Fortnight",
    email: "ola@example.test",
  });
  const { booking } = (await booked.json()) as {
    booking: { manageToken: string; startsAt: string };
  };

  const html = await (
    await app.request(`http://localhost/booking/manage/${booking.manageToken}`)
  ).text();

  // Day chips, each one a real address somebody can send to themselves.
  const offered = [
    ...html.matchAll(/manage\/[^"?]+\?date=(\d{4}-\d{2}-\d{2})/g),
  ]
    .map((m) => m[1])
    .filter((v, i, all) => all.indexOf(v) === i);
  expect(offered.length).toBeGreaterThan(1);

  // And asking for one of them shows that day's times.
  const other = offered.find((date) => date !== QUIET_DATE) ?? offered[0];
  const another = await app.request(
    `http://localhost/booking/manage/${booking.manageToken}?date=${other}`,
  );
  expect(another.status).toBe(200);
  expect(await another.text()).toContain("Move it");
});

test("inside twenty-four hours it can no longer be moved, and the post agrees", async () => {
  /*
   * A day of its own: the tests above have taken slots out of QUIET_DATE, and
   * a booking that fails to be made reads here as a rule that did not fire.
   */
  const free = await slotsFor(LATE_DATE);
  const booked = await book({
    serviceId,
    startsAt: free[0],
    name: "Tam Toolate",
    email: "tam@example.test",
  });
  expect(booked.status).toBe(201);
  const { booking } = (await booked.json()) as {
    booking: { id: string; manageToken: string };
  };

  // Brought forward to this evening, which is what a booking becomes on its
  // own as the day arrives.
  const soon = new Date(Date.now() + 3 * 60 * 60 * 1000);
  await db
    .update(bookings)
    .set({ startsAt: soon, endsAt: new Date(soon.getTime() + 3_600_000) })
    .where(eq(bookings.id, booking.id));

  const page = await (
    await app.request(`http://localhost/booking/manage/${booking.manageToken}`)
  ).text();
  expect(page).toContain("less than 24 hours away");
  // No times offered, because none of them can be taken.
  expect(page).not.toContain('name="startsAt"');

  /*
   * And a page held open since yesterday still has its buttons, so the rule
   * is checked where the booking actually moves as well.
   */
  const form = new FormData();
  form.set("startsAt", free[1] ?? "");
  const refused = await app.request(
    `http://localhost/booking/manage/${booking.manageToken}/reschedule`,
    { method: "POST", body: form },
  );
  expect(await refused.text()).toContain("no longer be moved");

  const [after] = await db
    .select()
    .from(bookings)
    .where(eq(bookings.id, booking.id));
  expect(after?.startsAt.toISOString()).toBe(soon.toISOString());
});

test("a customer's colours follow them onto the booking page", async () => {
  // Its own day: the tests above have taken slots out of the quiet one, and a
  // booking that failed to be made reads here as a theme that did not carry.
  const booked = await book({
    serviceId,
    startsAt: (await slotsFor(THEME_DATE))[0],
    name: "Robin Dark",
    email: "robin@example.test",
  });
  expect(booked.status).toBe(201);
  const { booking } = (await booked.json()) as {
    booking: { manageToken: string };
  };
  const url = `http://localhost/booking/manage/${booking.manageToken}`;

  const asked = await app.request(`${url}?theme=dark`);
  expect(asked.headers.get("set-cookie")).toContain("sentrello_theme=dark");
  expect(await asked.text()).toContain('data-theme="dark"');

  const carried = await app.request(url, {
    headers: { cookie: "sentrello_theme=dark" },
  });
  expect(await carried.text()).toContain('data-theme="dark"');
});

/**
 * A Friday of its own, for the requests nobody has agreed to yet.
 *
 * They hold their hour like any other booking as of 2026-09-27, so a test
 * that shares a day with another one takes a slot out from under it.
 */
const ASKING_DATE = "2027-04-30";
/** And one more, for the request that gets turned down. */
const DECLINE_DATE = "2027-05-07";
/** And one more again, for the booking that answers a question. */
const ANSWER_DATE = "2027-05-14";

/**
 * "Requires confirmation", end to end.
 *
 * The tick in the service editor did four wrong things at once, found in the
 * 27 September walk. The hour stayed on sale — fixed separately. The other
 * three are here: the booking is `pending` rather than confirmed, no bill is
 * raised for work nobody has agreed to, and saying yes does both of the
 * things saying yes means.
 *
 * The route has accepted `status: "confirmed"` since the day it was written
 * and nothing ever called it, which is why none of this was noticed.
 */
test("a request is held unconfirmed and raises no invoice until somebody says yes", async () => {
  const created = await app.request(
    "http://localhost/api/scheduling/services",
    {
      method: "POST",
      headers,
      body: JSON.stringify({
        name: "Survey, if we can fit it",
        durationMinutes: 60,
        priceCents: 20_000,
        paymentMode: "invoice",
        requiresConfirmation: true,
      }),
    },
  );
  expect(created.status).toBe(201);
  const { service } = (await created.json()) as { service: { id: string } };

  const slots = await slotsFor(ASKING_DATE, service.id);
  expect(slots.length).toBeGreaterThan(0);
  const wanted = slots[0] as string;

  const res = await book({
    serviceId: service.id,
    startsAt: wanted,
    name: "Asking Ashworth",
    email: `asking-${suffix}@buyer.example`,
  });
  expect(res.status).toBe(201);
  const { booking } = (await res.json()) as { booking: { id: string } };

  const [asked] = await db
    .select()
    .from(bookings)
    .where(eq(bookings.id, booking.id));
  expect(asked?.status).toBe("pending");
  // The bill used to go out here, before anybody had looked at the request.
  expect(asked?.invoiceId).toBeNull();
  // And the hour is already held, so nobody else is sold it while it waits.
  expect(await slotsFor(ASKING_DATE, service.id)).not.toContain(wanted);

  const yes = await app.request(
    `http://localhost/api/scheduling/bookings/${booking.id}`,
    { method: "PATCH", headers, body: JSON.stringify({ status: "confirmed" }) },
  );
  expect(yes.status).toBe(200);

  const [agreed] = await db
    .select()
    .from(bookings)
    .where(eq(bookings.id, booking.id));
  expect(agreed?.status).toBe("confirmed");
  expect(agreed?.invoiceId).toBeTruthy();

  const [invoice] = await db
    .select()
    .from(schema.invoices)
    .where(eq(schema.invoices.id, agreed?.invoiceId as string));
  expect(invoice?.totalCents).toBe(20_000);

  // And it reached the books, balanced, the way every financial event here
  // has to.
  const lines = await db
    .select({
      debitCents: schema.journalLines.debitCents,
      creditCents: schema.journalLines.creditCents,
    })
    .from(schema.journalLines)
    .innerJoin(
      schema.journalEntries,
      eq(schema.journalEntries.id, schema.journalLines.entryId),
    )
    .where(eq(schema.journalEntries.source, `invoice:${invoice?.id}`));
  const debits = lines.reduce((sum, l) => sum + l.debitCents, 0);
  expect(debits).toBe(20_000);
  expect(lines.reduce((sum, l) => sum + l.creditCents, 0)).toBe(debits);

  /*
   * Pressed twice, at the same moment — the owner on a phone and whoever is
   * on the desk, both looking at the same request. One of them changes it
   * and the other changes nothing; what must never happen is two invoices
   * for one appointment, which is the failure that turns a booking system
   * into a billing complaint.
   *
   * The status each of them is told is not the assertion: whether the second
   * press arrives during the first or after it decides between 409 and a
   * no-op 200, and both are honest answers. The bill is the assertion.
   */
  const again = () =>
    app.request(`http://localhost/api/scheduling/bookings/${booking.id}`, {
      method: "PATCH",
      headers,
      body: JSON.stringify({ status: "confirmed" }),
    });
  const [a, b] = await Promise.all([again(), again()]);
  expect([a.status, b.status].every((s) => s === 200 || s === 409)).toBe(true);

  const billed = await db
    .select({ id: schema.invoices.id })
    .from(schema.invoices)
    .where(
      and(
        eq(schema.invoices.organizationId, orgId),
        eq(schema.invoices.totalCents, 20_000),
      ),
    );
  expect(billed).toHaveLength(1);
});

/** And the other half of the queue: turning one down gives the hour back. */
test("a request can be declined, and the hour goes back on the page", async () => {
  const created = await app.request(
    "http://localhost/api/scheduling/services",
    {
      method: "POST",
      headers,
      body: JSON.stringify({
        name: "Maybe visit",
        durationMinutes: 60,
        requiresConfirmation: true,
      }),
    },
  );
  const { service } = (await created.json()) as { service: { id: string } };

  const wanted = (await slotsFor(DECLINE_DATE, service.id))[0] as string;
  const res = await book({
    serviceId: service.id,
    startsAt: wanted,
    name: "Hopeful Hale",
    email: `hopeful-${suffix}@buyer.example`,
  });
  expect(res.status).toBe(201);
  const { booking } = (await res.json()) as { booking: { id: string } };
  expect(await slotsFor(DECLINE_DATE, service.id)).not.toContain(wanted);

  // The Cancel control was drawn only for a confirmed booking, so this was
  // the state nothing could get a booking out of.
  const no = await app.request(
    `http://localhost/api/scheduling/bookings/${booking.id}`,
    { method: "PATCH", headers, body: JSON.stringify({ status: "cancelled" }) },
  );
  expect(no.status).toBe(200);

  const [declined] = await db
    .select()
    .from(bookings)
    .where(eq(bookings.id, booking.id));
  expect(declined?.status).toBe("cancelled");
  expect(declined?.cancelledAt).toBeTruthy();
  expect(await slotsFor(DECLINE_DATE, service.id)).toContain(wanted);
});

/**
 * A no-show can be recorded, and the figure that promised it moves.
 *
 * `no_show` has always been a valid status and the dashboard has always
 * published "No-shows, 30 days". Nothing anywhere set it, so that tile read
 * zero for ever — a number on the first screen of the product that could not
 * be anything else.
 */
test("marking a no-show moves the figure the dashboard publishes", async () => {
  const figure = async () =>
    Number(
      (await schedulingFigures(orgId)).find(
        (f) => f.label === "No-shows, 30 days",
      )?.value ?? 0,
    );
  const before = await figure();

  const yesterday = new Date(Date.now() - 24 * 60 * 60 * 1000);
  const [missed] = await db
    .insert(bookings)
    .values({
      organizationId: orgId,
      serviceId,
      status: "confirmed",
      startsAt: yesterday,
      endsAt: new Date(yesterday.getTime() + 60 * 60 * 1000),
      customerName: "Never Turned Up",
      customerEmail: `noshow-${suffix}@buyer.example`,
      source: "public",
    })
    .returning();

  const marked = await app.request(
    `http://localhost/api/scheduling/bookings/${missed?.id}`,
    { method: "PATCH", headers, body: JSON.stringify({ status: "no_show" }) },
  );
  expect(marked.status).toBe(200);
  expect(await figure()).toBe(before + 1);

  // And the other one beside it, which is the commoner press.
  const done = await app.request(
    `http://localhost/api/scheduling/bookings/${missed?.id}`,
    { method: "PATCH", headers, body: JSON.stringify({ status: "completed" }) },
  );
  expect(done.status).toBe(200);
  expect(await figure()).toBe(before);

  await db.delete(bookings).where(eq(bookings.id, String(missed?.id)));
});

/**
 * The answers reach the screen the business reads.
 *
 * The question editor is real, the public form asks them, the server
 * validates them, the row stores them, and until 2026-09-27 no screen printed
 * one: the breed of the dog was collected and thrown away.
 */
test("a booking's answers come back on the diary with their question", async () => {
  const created = await app.request(
    "http://localhost/api/scheduling/services",
    {
      method: "POST",
      headers,
      body: JSON.stringify({ name: "Groom", durationMinutes: 60 }),
    },
  );
  const { service } = (await created.json()) as { service: { id: string } };

  const asked = await app.request(
    `http://localhost/api/scheduling/services/${service.id}/questions`,
    {
      method: "POST",
      headers,
      body: JSON.stringify({ label: "Breed", kind: "text", required: true }),
    },
  );
  expect(asked.status).toBe(201);
  const { question } = (await asked.json()) as { question: { id: string } };

  const res = await book({
    serviceId: service.id,
    startsAt: (await slotsFor(ANSWER_DATE, service.id))[0],
    name: "Collie Owner",
    email: `breed-${suffix}@buyer.example`,
    [`q_${question.id}`]: "Border collie",
  });
  if (res.status !== 201) throw new Error(await res.text());
  expect(res.status).toBe(201);

  const diary = await app.request(
    "http://localhost/api/scheduling/bookings?q=Collie%20Owner",
    { headers },
  );
  expect(diary.status).toBe(200);
  const listed = (await diary.json()) as {
    bookings: { answered: { label: string; value: string }[] }[];
  };
  expect(listed.bookings[0]?.answered).toEqual([
    { label: "Breed", value: "Border collie" },
  ]);
});

/**
 * The integration the Share screen describes, which was closed to whoever used it.
 *
 * It says to call `GET /api/booking/services` and `GET /api/booking/slots` from a
 * website's build step. That is a server-side request with no `Origin` — and so is
 * a same-origin GET from a browser — so once the business listed its website,
 * which the same screen asks for, both answered 404. The demo's own reseed is what
 * found it: it could not read the services it had just created.
 */
test("a server-side read with no Origin is answered", async () => {
  const listed = await app.request("http://localhost/api/booking/services");
  expect(listed.status).toBe(200);
  const body = (await listed.json()) as { services: { name: string }[] };
  // Ordered by name, so this asks what it means: the service is listed.
  expect(body.services.map((s) => s.name)).toContain("Consultation");

  const slots = await app.request(
    `http://localhost/api/booking/slots?serviceId=${serviceId}&date=2026-03-10`,
  );
  expect(slots.status).toBe(200);
});

test("and a booking with no Origin is still refused", async () => {
  // The exception is for reads. A write is a state-changing call with a key
  // anybody can lift out of a page's source.
  resetRateLimits();
  const res = await app.request("http://localhost/api/booking", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      serviceId,
      startsAt: "2026-03-10T16:00:00.000Z",
      name: "Nobody",
      email: "nobody@example.test",
    }),
  });
  expect(res.status).toBe(404);
});

/**
 * An open day is not the same as a day with anything left on it.
 *
 * The booking page picks the day it opens on from `openDays`, which is the
 * hours minus the days that have already gone. Today survives that filter all
 * day — including at seven in the evening, when every slot on it has passed —
 * so the page opened on an empty today and said "Nothing free on this day". To
 * somebody looking at it that reads as a business with no appointments left.
 *
 * Found on 2026-09-30 by the end-to-end walk, which had passed at 12:34 UTC
 * and failed at 19:19 on the same commit. A fault that only exists after
 * closing time is one nobody meets while they are at work.
 *
 * Reproduced here without moving the clock: an override leaves today open by
 * its hours and offers a window too short to fit the service in, which is the
 * same shape as a day whose hours have passed — open, and empty. It is also
 * the commoner real case, a day that is simply fully booked.
 */
test("the booking page rolls past a day with nothing left on it", async () => {
  const today = new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Denver",
  }).format(new Date());

  const made = await app.request("http://localhost/api/scheduling/schedules", {
    method: "POST",
    headers,
    body: JSON.stringify({
      name: `Rolls forward ${crypto.randomUUID().slice(0, 6)}`,
      // Every weekday, so whichever day this runs on has hours on it and the
      // day after does too.
      intervals: [0, 1, 2, 3, 4, 5, 6].map((weekday) => ({
        weekday,
        startsAt: "09:00",
        endsAt: "17:00",
      })),
    }),
  });
  expect(made.status).toBe(201);
  const { schedule } = (await made.json()) as { schedule: { id: string } };

  const created = await app.request(
    "http://localhost/api/scheduling/services",
    {
      method: "POST",
      headers,
      body: JSON.stringify({
        name: `Rolls forward ${crypto.randomUUID().slice(0, 6)}`,
        durationMinutes: 60,
        scheduleId: schedule.id,
        active: true,
        publicBookable: true,
      }),
    },
  );
  expect(created.status).toBe(201);
  const { service } = (await created.json()) as { service: { id: string } };

  // Today: open, and one minute wide. Nothing an hour long fits in it.
  const narrowed = await app.request(
    `http://localhost/api/scheduling/schedules/${schedule.id}/overrides`,
    {
      method: "POST",
      headers,
      body: JSON.stringify({
        onDate: today,
        closed: false,
        startsAt: "00:00",
        endsAt: "00:01",
      }),
    },
  );
  expect(narrowed.status).toBe(201);

  const page = await publicGet(`/book/${service.id}`);
  expect(page.status).toBe(200);
  const html = await page.text();

  /*
   * The assertion is about what the customer is told, not which date the
   * page chose: landing on tomorrow is one right answer and landing on the
   * day after is another, and pinning the date would make this fail on a
   * bank holiday for no reason.
   */
  expect(
    html.includes("Nothing free on this day"),
    "the booking page opened on a day with nothing on it while later days were free",
  ).toBe(false);
  expect(
    html.includes('type="radio" name="startsAt"'),
    "the booking page offered no times at all",
  ).toBe(true);
  // And not today, which is the day that had nothing left.
  expect(html).not.toContain(`value="${today}T00:00`);
});

/**
 * Two different services cannot both take the same minute.
 *
 * `blocking()` treats a booking for *any* service as occupying the minute when a
 * service seats one — one staff member cannot be in two places — but the advisory
 * lock was keyed on `service.id:startsAt`. So two requests for different services
 * at the same time took different locks, both read a diary that looked free, and
 * both inserted. One minute, two appointments, no error anywhere.
 *
 * The existing race test books the same service twice, which shares a lock either
 * way and so could never see this. Keyed on the organization and the instant now.
 */
test("two services cannot both take the same minute", async () => {
  const names = ["Race A", "Race B"];
  const ids: string[] = [];
  for (const name of names) {
    const made = await app.request("http://localhost/api/scheduling/services", {
      method: "POST",
      headers,
      body: JSON.stringify({ name: `${name} ${suffix}`, durationMinutes: 60 }),
    });
    const { service } = (await made.json()) as { service: { id: string } };
    ids.push(service.id);
  }
  const [a, b] = ids;
  if (!a || !b) throw new Error("two services were needed");

  /*
   * Its own day.
   *
   * A booking blocks the whole business rather than one service, and this test runs
   * last in the file — by then `QUIET_DATE` is full of everything above it, so
   * asking for a free minute there answers with none. The comment on `QUIET_DATE`
   * says exactly this about itself; a second race needs a second day.
   */
  const RACE_DATE = "2027-03-26";
  const free = await slotsFor(RACE_DATE, a);
  const at = free[0];
  if (!at) throw new Error("a free slot was needed");

  const [first, second] = await Promise.all([
    book({
      serviceId: a,
      startsAt: at,
      name: "First",
      email: `race-a-${suffix}@example.test`,
    }),
    book({
      serviceId: b,
      startsAt: at,
      name: "Second",
      email: `race-b-${suffix}@example.test`,
    }),
  ]);

  const statuses = [first.status, second.status].sort();
  expect(
    statuses.filter((s) => s === 201).length,
    `both services took ${at}: ${statuses.join(" and ")}`,
  ).toBe(1);

  // And the diary holds exactly one of them at that minute.
  const held = await db
    .select()
    .from(bookings)
    .where(
      and(
        eq(bookings.organizationId, orgId),
        eq(bookings.startsAt, new Date(at)),
      ),
    );
  expect(held.length).toBe(1);

  // Give the slot back for the rest of the file.
  const [kept] = held;
  if (kept?.manageToken) {
    await app.request(
      `http://localhost/booking/manage/${kept.manageToken}/cancel`,
      { method: "POST" },
    );
  }
});

/**
 * A private service cannot be read off an error page.
 *
 * `POST /book/:serviceId` renders the slots page again when a booking is refused,
 * and that path looked the service up by id alone — no organization, no `active`,
 * no `publicBookable`. `createBooking` refuses a missing name before it ever looks
 * at the service, so an empty body was enough: post to any service id and the page
 * came back carrying its name, price, description, duration, location and every
 * custom question with its options.
 *
 * Those are the services the GET route is careful to hide. Ids leak readily — a
 * private link, a screenshot, an old booking — so "you need the uuid" is not the
 * protection it sounds like.
 */
test("a service that is not publicly bookable is not described by its error page", async () => {
  const made = await app.request("http://localhost/api/scheduling/services", {
    method: "POST",
    headers,
    body: JSON.stringify({
      name: `Invitation Only ${suffix}`,
      durationMinutes: 30,
      publicBookable: false,
      description: "Board meeting room, never offered publicly",
    }),
  });
  expect(made.status).toBe(201);
  const { service } = (await made.json()) as { service: { id: string } };

  // The GET already hides it, which is the behaviour being matched.
  const page = await app.request(`http://localhost/book/${service.id}`);
  expect(page.status).toBe(404);

  // An empty body refuses before the service is looked at — the error path.
  const posted = await app.request(`http://localhost/book/${service.id}`, {
    method: "POST",
    body: new URLSearchParams({}),
  });
  const body = await posted.text();
  expect(
    body,
    "a private service was described by the page that refused the booking",
  ).not.toContain(`Invitation Only ${suffix}`);
  expect(body).not.toContain("Board meeting room");
});

/*
 * Switched off, and still taking a move.
 *
 * Every new-booking path asked whether a service was still offered; the manage
 * link did not, so a customer holding one from before could take a fresh time
 * in a service the business had switched off. Cancelling stays open.
 */
test("a booking in a service switched off since cannot be moved into a new time", async () => {
  const made = await app.request("http://localhost/api/scheduling/services", {
    method: "POST",
    headers,
    body: JSON.stringify({ name: "Soon Gone", durationMinutes: 30 }),
  });
  const { service } = (await made.json()) as { service: { id: string } };
  const times = await slotsFor("2027-07-02", service.id);
  const booked = await book({
    serviceId: service.id,
    startsAt: times[0],
    name: "Kit Switch",
    email: "kit@example.test",
  });
  expect(booked.status).toBe(201);
  const { booking } = (await booked.json()) as {
    booking: { id: string; manageToken: string; startsAt: string };
  };

  const off = await app.request(
    `http://localhost/api/scheduling/services/${service.id}`,
    { method: "PATCH", headers, body: JSON.stringify({ active: false }) },
  );
  expect(off.status).toBe(200);

  const page = await app.request(
    `http://localhost/booking/manage/${booking.manageToken}`,
  );
  expect(page.status).toBe(200);
  expect(await page.text(), "the page still drew new times").not.toContain(
    `value="${times[1]}"`,
  );

  const form = new FormData();
  form.set("startsAt", times[1] ?? "");
  const moved = await app.request(
    `http://localhost/booking/manage/${booking.manageToken}/reschedule`,
    { method: "POST", body: form },
  );
  expect(moved.status).toBe(200);
  const [after] = await db
    .select()
    .from(bookings)
    .where(eq(bookings.id, booking.id));
  expect(after?.startsAt.toISOString()).toBe(booking.startsAt);
});

/*
 * A move decides who takes it again.
 *
 * The reschedule kept the host it was booked with, so a round-robin booking
 * stayed with somebody who had left the business by the time it was moved.
 */
test("a round-robin booking moved after its host left goes to somebody still here", async () => {
  const made = await app.request("http://localhost/api/scheduling/services", {
    method: "POST",
    headers,
    body: JSON.stringify({ name: "Team Move", durationMinutes: 60 }),
  });
  const { service } = (await made.json()) as { service: { id: string } };
  const assigned = await app.request(
    `http://localhost/api/scheduling/services/${service.id}/hosts`,
    {
      method: "PUT",
      headers,
      body: JSON.stringify({
        assignment: "round_robin",
        hosts: [{ userId: `alex-${suffix}` }, { userId: `bo-${suffix}` }],
      }),
    },
  );
  expect(assigned.status).toBe(200);

  const times = await slotsFor("2027-07-02", service.id);
  const booked = await book({
    serviceId: service.id,
    startsAt: times[0],
    name: "Rio Move",
    email: "rio@example.test",
  });
  expect(booked.status).toBe(201);
  const { booking } = (await booked.json()) as {
    booking: { id: string; manageToken: string };
  };
  const [before] = await db
    .select({ staff: bookings.staffUserId })
    .from(bookings)
    .where(eq(bookings.id, booking.id));
  const leaver = before?.staff;
  if (!leaver) throw new Error("the booking went to nobody");
  const stayer =
    leaver === `alex-${suffix}` ? `bo-${suffix}` : `alex-${suffix}`;
  const memberId =
    leaver === `alex-${suffix}` ? `m-alex-${suffix}` : `m-bo-${suffix}`;

  await db.delete(schema.member).where(eq(schema.member.id, memberId));
  try {
    const form = new FormData();
    form.set("startsAt", times[2] ?? "");
    const moved = await app.request(
      `http://localhost/booking/manage/${booking.manageToken}/reschedule`,
      { method: "POST", body: form },
    );
    expect(moved.status).toBe(200);
    const [after] = await db
      .select()
      .from(bookings)
      .where(eq(bookings.id, booking.id));
    expect(after?.startsAt.toISOString()).toBe(times[2]);
    expect(after?.staffUserId).toBe(stayer);
    expect(after?.hostUserIds).toEqual([stayer]);
  } finally {
    await db.insert(schema.member).values({
      id: memberId,
      organizationId: orgId,
      userId: leaver,
      role: "member",
      createdAt: new Date(),
    });
  }
});

/*
 * Cancelled after the sweep read it, reminded all the same.
 *
 * The reminder job read its candidates once and then marked each by id alone,
 * so a booking cancelled while the run was part-way through still got its
 * "see you tomorrow".
 */
test("a booking cancelled while the reminder run is under way is not reminded", async () => {
  const startsAt = new Date(Date.now() + 10 * 60 * 60 * 1000);
  const rows = await db
    .insert(bookings)
    .values(
      ["first", "second"].map((who) => ({
        organizationId: orgId,
        serviceId,
        startsAt,
        endsAt: new Date(startsAt.getTime() + 60 * 60_000),
        customerName: `Sweep ${who}`,
        customerEmail: `sweep-${who}-${suffix}@buyer.example`,
      })),
    )
    .returning();
  const mine = new Map(rows.map((row) => [row.customerEmail, row.id]));

  const realFetch = globalThis.fetch;
  const keyWas = process.env.RESEND_API_KEY;
  const smtpWas = process.env.SMTP_HOST;
  Reflect.deleteProperty(process.env, "SMTP_HOST");
  process.env.RESEND_API_KEY = "re_test_not_a_real_key";
  const sentTo: string[] = [];
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    if (URL.parse(String(url))?.hostname === "api.resend.com") {
      const { to } = JSON.parse(String(init?.body ?? "{}")) as { to?: string };
      const address = String(to ?? "");
      if (mine.has(address)) {
        sentTo.push(address);
        // The first reminder out; the other customer cancels meanwhile.
        for (const [other, id] of mine) {
          if (other !== address) {
            await db
              .update(bookings)
              .set({ status: "cancelled" })
              .where(eq(bookings.id, id as string));
          }
        }
      }
      return new Response(JSON.stringify({ id: "test" }), { status: 200 });
    }
    return realFetch(url as string, init);
  }) as unknown as typeof fetch;
  try {
    await sendBookingReminders();
  } finally {
    globalThis.fetch = realFetch;
    if (keyWas === undefined)
      Reflect.deleteProperty(process.env, "RESEND_API_KEY");
    else process.env.RESEND_API_KEY = keyWas;
    if (smtpWas !== undefined) process.env.SMTP_HOST = smtpWas;
  }
  expect(sentTo, "the cancelled booking was reminded").toHaveLength(1);
});

test("a schedule a host keeps their hours on cannot be deleted", async () => {
  const made = await app.request("http://localhost/api/scheduling/schedules", {
    method: "POST",
    headers,
    body: JSON.stringify({
      name: "Alex's week",
      intervals: [{ weekday: 2, startsAt: "09:00", endsAt: "12:00" }],
    }),
  });
  const { schedule } = (await made.json()) as { schedule: { id: string } };
  const service = await app.request(
    "http://localhost/api/scheduling/services",
    {
      method: "POST",
      headers,
      body: JSON.stringify({ name: "Hosted Hours", durationMinutes: 30 }),
    },
  );
  const { service: created } = (await service.json()) as {
    service: { id: string };
  };
  const assigned = await app.request(
    `http://localhost/api/scheduling/services/${created.id}/hosts`,
    {
      method: "PUT",
      headers,
      body: JSON.stringify({
        assignment: "round_robin",
        hosts: [{ userId: `alex-${suffix}`, scheduleId: schedule.id }],
      }),
    },
  );
  expect(assigned.status).toBe(200);

  const res = await app.request(
    `http://localhost/api/scheduling/schedules/${schedule.id}`,
    { method: "DELETE", headers },
  );
  // Gone, the host would quietly be offered on the shop's hours instead.
  expect(res.status).toBe(409);
});

/*
 * A move is checked against the diary without the booking being moved.
 *
 * The comment above the check said so and the code did not: a booking stood
 * in its own way, so moving an hour's appointment a quarter of an hour later
 * was refused as "that time has just gone" — clashing with itself.
 */
test("a booking moved a quarter of an hour inside its own time is not refused", async () => {
  const made = await app.request("http://localhost/api/scheduling/services", {
    method: "POST",
    headers,
    body: JSON.stringify({
      name: "Hour Long",
      durationMinutes: 60,
      stepMinutes: 15,
    }),
  });
  expect(made.status).toBe(201);
  const { service } = (await made.json()) as { service: { id: string } };
  const times = await slotsFor("2027-07-16", service.id);
  const first = times[0];
  if (!first) throw new Error("nothing free that day");
  const later = new Date(new Date(first).getTime() + 15 * 60_000).toISOString();
  expect(times, "the service does not step by a quarter hour").toContain(later);

  const booked = await book({
    serviceId: service.id,
    startsAt: first,
    name: "Quarter Later",
    email: "quarter@example.test",
  });
  expect(booked.status).toBe(201);
  const { booking } = (await booked.json()) as {
    booking: { id: string; manageToken: string };
  };

  const form = new FormData();
  form.set("startsAt", later);
  const moved = await app.request(
    `http://localhost/booking/manage/${booking.manageToken}/reschedule`,
    { method: "POST", body: form },
  );
  expect(moved.status).toBe(200);
  const [after] = await db
    .select()
    .from(bookings)
    .where(eq(bookings.id, booking.id));
  expect(after?.startsAt.toISOString(), "it clashed with itself").toBe(later);
});

/*
 * Put away is put away for a move and a private link as well.
 *
 * Both take a new appointment, and both still did after the business put
 * Scheduling away: the private link's own page closed and its embed answered.
 */
test("a diary put away under Modules moves nothing and opens no private link", async () => {
  const made = await app.request("http://localhost/api/scheduling/services", {
    method: "POST",
    headers,
    body: JSON.stringify({ name: "Closing Soon", durationMinutes: 30 }),
  });
  const { service } = (await made.json()) as { service: { id: string } };
  const times = await slotsFor("2027-07-23", service.id);
  const booked = await book({
    serviceId: service.id,
    startsAt: times[0],
    name: "Put Away",
    email: "putaway@example.test",
  });
  expect(booked.status).toBe(201);
  const { booking } = (await booked.json()) as {
    booking: { id: string; manageToken: string; startsAt: string };
  };
  const minted = await app.request(
    `http://localhost/api/scheduling/services/${service.id}/links`,
    { method: "POST", headers, body: JSON.stringify({ maxUses: 1 }) },
  );
  expect(minted.status).toBe(201);
  const { link } = (await minted.json()) as { link: { token: string } };
  expect((await publicGet(`/api/booking/private/${link.token}`)).status).toBe(
    200,
  );

  const away = (enabled: boolean) =>
    db
      .insert(schema.moduleState)
      .values({ organizationId: orgId, moduleId: "scheduling", enabled })
      .onConflictDoUpdate({
        target: [
          schema.moduleState.organizationId,
          schema.moduleState.moduleId,
        ],
        set: { enabled },
      });
  try {
    await away(false);
    expect(
      (await publicGet(`/api/booking/private/${link.token}`)).status,
      "a private link answered for a diary put away",
    ).toBe(404);

    const form = new FormData();
    form.set("startsAt", times[1] ?? "");
    const moved = await app.request(
      `http://localhost/booking/manage/${booking.manageToken}/reschedule`,
      { method: "POST", body: form },
    );
    expect(moved.status).toBe(200);
    const [after] = await db
      .select()
      .from(bookings)
      .where(eq(bookings.id, booking.id));
    expect(after?.startsAt.toISOString(), "it was moved anyway").toBe(
      booking.startsAt,
    );

    // Cancelling stays open: it gives the time back.
    const cancelled = await app.request(
      `http://localhost/booking/manage/${booking.manageToken}/cancel`,
      { method: "POST" },
    );
    expect(cancelled.status).toBe(200);
  } finally {
    await db
      .delete(schema.moduleState)
      .where(eq(schema.moduleState.organizationId, orgId));
  }
});

/**
 * A figure too big for where it is kept: a price is a 32-bit column, and one
 * past $21,474,836.47 reached Postgres as "integer out of range" and came back
 * as a server error, on the way in and on an edit.
 */
test("a $30M service price is refused by name, not with a server error", async () => {
  const made = await app.request("http://localhost/api/scheduling/services", {
    method: "POST",
    headers,
    body: JSON.stringify({
      name: "Gala",
      durationMinutes: 60,
      priceCents: 3_000_000_000,
    }),
  });
  expect(made.status).toBe(400);
  expect(JSON.stringify(await made.json())).toContain("priceCents");

  const edited = await app.request(
    `http://localhost/api/scheduling/services/${serviceId}`,
    {
      method: "PATCH",
      headers,
      body: JSON.stringify({ priceCents: 3_000_000_000 }),
    },
  );
  expect(edited.status).toBe(400);
  expect(JSON.stringify(await edited.json())).toContain("priceCents");
});

/**
 * A link built from who asked.
 *
 * The calendar feed's address and the manage link in a confirmation took the
 * request's own origin when no address was configured, or a bare path that a
 * mail client opens as nothing. `Host: evil.example` put evil.example into a
 * link we mailed in the business's name.
 */
const HOST_DATE = "2027-06-04"; // a Friday nothing else here books on

test("the calendar feed names our address, never the Host it was asked on", async () => {
  const before = process.env.SENTRELLO_BASE_URL;
  const mint = () =>
    app.request("http://evil.example/api/scheduling/calendar", {
      method: "POST",
      headers: { cookie: headers.get("cookie") ?? "", host: "evil.example" },
    });
  try {
    process.env.SENTRELLO_BASE_URL = "https://book.example";
    const { url } = (await (await mint()).json()) as { url: string };
    expect(url).toStartWith("https://book.example/api/booking/calendar/");

    // Unset, the screen gets the same default sign-in uses, not the Host.
    Reflect.deleteProperty(process.env, "SENTRELLO_BASE_URL");
    const unset = (await (await mint()).json()) as { url: string };
    expect(unset.url).not.toContain("evil.example");
  } finally {
    if (before === undefined)
      Reflect.deleteProperty(process.env, "SENTRELLO_BASE_URL");
    else process.env.SENTRELLO_BASE_URL = before;
  }
});

test("a confirmation's manage link names our address, or is left out", async () => {
  const realFetch = globalThis.fetch;
  const keyWas = process.env.RESEND_API_KEY;
  const smtpWas = process.env.SMTP_HOST;
  const baseWas = process.env.SENTRELLO_BASE_URL;
  Reflect.deleteProperty(process.env, "SMTP_HOST");
  process.env.RESEND_API_KEY = "re_test_not_a_real_key";
  const mail: string[] = [];
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    if (URL.parse(String(url))?.hostname === "api.resend.com") {
      const { to, html } = JSON.parse(String(init?.body ?? "{}")) as {
        to?: string;
        html?: string;
      };
      if (String(to).startsWith(`host-${suffix}`)) mail.push(String(html));
      return new Response(JSON.stringify({ id: "test" }), { status: 200 });
    }
    return realFetch(url as string, init);
  }) as unknown as typeof fetch;
  const bookAs = async (who: string, at: string) => {
    resetRateLimits();
    return app.request("http://evil.example/api/booking", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        host: "evil.example",
        origin: "http://evil.example",
      },
      body: JSON.stringify({
        serviceId,
        startsAt: at,
        name: "Host Test",
        email: `host-${suffix}-${who}@buyer.example`,
      }),
    });
  };
  try {
    const slots = await slotsFor(HOST_DATE);
    expect(slots.length, "no slots to book").toBeGreaterThan(1);

    process.env.SENTRELLO_BASE_URL = "https://book.example";
    expect((await bookAs("set", slots[0] as string)).status).toBe(201);
    Reflect.deleteProperty(process.env, "SENTRELLO_BASE_URL");
    expect((await bookAs("unset", slots[1] as string)).status).toBe(201);

    expect(mail).toHaveLength(2);
    expect(mail[0]).toContain('href="https://book.example/booking/manage/');
    expect(mail[1]).not.toContain("/booking/manage/");
    for (const html of mail) expect(html).not.toContain("evil.example");
  } finally {
    globalThis.fetch = realFetch;
    if (keyWas === undefined)
      Reflect.deleteProperty(process.env, "RESEND_API_KEY");
    else process.env.RESEND_API_KEY = keyWas;
    if (smtpWas !== undefined) process.env.SMTP_HOST = smtpWas;
    if (baseWas === undefined)
      Reflect.deleteProperty(process.env, "SENTRELLO_BASE_URL");
    else process.env.SENTRELLO_BASE_URL = baseWas;
  }
});
