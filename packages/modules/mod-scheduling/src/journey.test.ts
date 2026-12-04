import { afterAll, beforeAll, expect, test } from "bun:test";
import { auth } from "@sentrello/auth";
import { signUpAsOwner } from "@sentrello/auth/testing";
import { db, eq, schema } from "@sentrello/db";
import { runModuleMigrations } from "@sentrello/db/module-migrations";
import { registerForTest, resetRateLimits } from "@sentrello/module-sdk";
import scheduling from "./index";
import {
  bookings,
  businessHours,
  dateOverrides,
  scheduleIntervals,
  schedules,
  services,
  timeOff,
} from "./schema";

/**
 * The availability chain, walked the way a business walks it.
 *
 * Every screen built on 2026-09-05 writes into this chain, and none of them is
 * worth anything unless the customer's view of it changes. The unit tests
 * prove each route stores what it was given; this proves the whole path — a
 * schedule made on one screen, an exception on another, time off on a third —
 * arrives at the one place that matters, which is what a stranger is offered
 * on the public booking page.
 *
 * It is the shape of check that found the defects a full suite missed all
 * week: everything green, and the feature reachable by nobody.
 */
const suffix = crypto.randomUUID().slice(0, 8);
const app = registerForTest(scheduling);

let headers: Headers;
let orgId: string;
let serviceId: string;
let scheduleId: string;

const req = (path: string, init?: RequestInit) =>
  app.request(`http://localhost${path}`, { headers, ...init });

const send = (path: string, method: string, body: unknown) =>
  req(path, { method, body: JSON.stringify(body) });

/**
 * What is actually offered on a day, and why.
 *
 * Read through the troubleshooter rather than the public booking route,
 * because that route answers only for an instance holding exactly one
 * organization and a shared test database never does — it would return an
 * empty list for every day and this whole file would pass by accident.
 * The troubleshooter runs the same `availableSlots` against this org, and
 * carries the reasons with it, which is what makes a failure here readable.
 */
async function offered(date: string): Promise<string[]> {
  resetRateLimits();
  const res = await req(
    `/api/scheduling/troubleshoot?serviceId=${serviceId}&date=${date}`,
  );
  expect(res.status).toBe(200);
  const body = (await res.json()) as { slots?: string[] };
  return body.slots ?? [];
}

/** The sentences the troubleshooter offers when a day is empty. */
async function why(date: string): Promise<string[]> {
  resetRateLimits();
  const res = await req(
    `/api/scheduling/troubleshoot?serviceId=${serviceId}&date=${date}`,
  );
  const body = (await res.json()) as { notes?: string[] };
  return body.notes ?? [];
}

/** The next date that falls on a given weekday, safely ahead of any notice. */
function nextWeekday(weekday: number): string {
  const day = new Date();
  day.setUTCDate(day.getUTCDate() + 14);
  while (day.getUTCDay() !== weekday) day.setUTCDate(day.getUTCDate() + 1);
  return day.toISOString().slice(0, 10);
}

const TUESDAY = 2;
const WEDNESDAY = 3;
let tuesday: string;
let wednesday: string;

beforeAll(async () => {
  await runModuleMigrations(
    `${import.meta.dir}/../drizzle`,
    "__drizzle_migrations_scheduling",
  );

  const signUp = await signUpAsOwner({
    email: `journey-${suffix}@x.test`,
    password: "correct-horse-battery-staple",
    name: "Owner",
  });
  const cookie = signUp.headers.get("set-cookie");
  if (!cookie) throw new Error("sign-up returned no session cookie");
  headers = new Headers({ cookie, "content-type": "application/json" });

  const org = await auth.api.createOrganization({
    body: { name: `Journey ${suffix}`, slug: `journey-${suffix}` },
    headers,
  });
  if (!org) throw new Error("could not create organization");
  orgId = org.id;
  await auth.api.setActiveOrganization({
    body: { organizationId: orgId },
    headers,
  });

  tuesday = nextWeekday(TUESDAY);
  wednesday = nextWeekday(WEDNESDAY);

  // The business is open all week. The point of the schedule below is that it
  // narrows this, so the two must actually differ.
  await db.insert(businessHours).values(
    [0, 1, 2, 3, 4, 5, 6].map((weekday) => ({
      organizationId: orgId,
      weekday,
      opensAt: "09:00",
      closesAt: "17:00",
    })),
  );
});

afterAll(async () => {
  const mine = await db
    .select({ id: schedules.id })
    .from(schedules)
    .where(eq(schedules.organizationId, orgId));
  for (const row of mine) {
    await db.delete(dateOverrides).where(eq(dateOverrides.scheduleId, row.id));
    await db
      .delete(scheduleIntervals)
      .where(eq(scheduleIntervals.scheduleId, row.id));
  }
  for (const t of [schedules, timeOff, businessHours, services]) {
    await db.delete(t).where(eq(t.organizationId, orgId));
  }
  await db.delete(schema.member).where(eq(schema.member.organizationId, orgId));
  await db
    .delete(schema.organizations)
    .where(eq(schema.organizations.id, orgId));
});

test("a service is created, and the business's own hours apply", async () => {
  const made = await send("/api/scheduling/services", "POST", {
    name: "Consultation",
    durationMinutes: 30,
    publicBookable: true,
  });
  expect(made.status).toBe(201);
  serviceId = ((await made.json()) as { service: { id: string } }).service.id;

  // Open every day, so both of these have times on them.
  expect((await offered(tuesday)).length).toBeGreaterThan(0);
  expect((await offered(wednesday)).length).toBeGreaterThan(0);
});

/**
 * The feature the module was missing: hours that belong to a schedule rather
 * than to the business, so one service can be Tuesday mornings while the shop
 * is open all week.
 */
test("a named schedule narrows the service to the days it names", async () => {
  const made = await send("/api/scheduling/schedules", "POST", {
    name: "Consultations",
    intervals: [
      { weekday: TUESDAY, startsAt: "09:00", endsAt: "12:00" },
      { weekday: TUESDAY, startsAt: "14:00", endsAt: "17:00" },
    ],
  });
  expect(made.status).toBe(201);
  scheduleId = ((await made.json()) as { schedule: { id: string } }).schedule
    .id;

  const attached = await send(
    `/api/scheduling/services/${serviceId}`,
    "PATCH",
    {
      scheduleId,
    },
  );
  expect(attached.status).toBe(200);

  // Tuesday still has times; Wednesday is no longer a day this is offered on,
  // even though the business itself is open.
  expect((await offered(tuesday)).length).toBeGreaterThan(0);
  expect(await offered(wednesday)).toEqual([]);
  expect(await why(wednesday)).toContain(
    "No opening hours are set for that weekday.",
  );
});

test("the lunch break in the middle is a break, not a boundary", async () => {
  const times = (await offered(tuesday)).map((t) => t.slice(11, 16));
  expect(times).toContain("09:00");
  expect(times).toContain("14:00");
  // 12:00–14:00 is the gap between the two windows.
  expect(times).not.toContain("12:30");
  expect(times).not.toContain("13:00");
});

test("an exception closes one day without touching the week", async () => {
  const made = await send(
    `/api/scheduling/schedules/${scheduleId}/overrides`,
    "POST",
    { onDate: tuesday, closed: true },
  );
  expect(made.status).toBe(201);
  const { override } = (await made.json()) as { override: { id: string } };

  expect(await offered(tuesday)).toEqual([]);
  // And the screen a business opens when a day looks wrong says which of the
  // four possible reasons this is. An empty day with no explanation is the
  // support call this feature exists to prevent.
  expect(await why(tuesday)).toContain("A date override closes that day.");

  // And the next Tuesday, which the exception says nothing about, is unharmed.
  const after = new Date(`${tuesday}T00:00:00Z`);
  after.setUTCDate(after.getUTCDate() + 7);
  expect(
    (await offered(after.toISOString().slice(0, 10))).length,
  ).toBeGreaterThan(0);

  const removed = await req(
    `/api/scheduling/schedules/${scheduleId}/overrides/${override.id}`,
    { method: "DELETE" },
  );
  expect(removed.status).toBe(200);
  expect((await offered(tuesday)).length).toBeGreaterThan(0);
});

/**
 * Time off, which until 2026-09-05 could be created and never taken back.
 *
 * Both halves are walked here, because the half that was missing is the half a
 * business needs when somebody enters the wrong fortnight.
 */
test("time off takes the morning out, and giving it back puts it in", async () => {
  const before = (await offered(tuesday)).map((t) => t.slice(11, 16));
  expect(before).toContain("09:00");

  const made = await send("/api/scheduling/time-off", "POST", {
    startsAt: `${tuesday}T08:00:00.000Z`,
    endsAt: `${tuesday}T12:00:00.000Z`,
    reason: "Dentist",
  });
  expect(made.status).toBe(201);
  const { timeOff: row } = (await made.json()) as { timeOff: { id: string } };

  const during = (await offered(tuesday)).map((t) => t.slice(11, 16));
  expect(during).not.toContain("09:00");
  // The afternoon window is untouched: this blocked a morning, not a day.
  expect(during).toContain("14:00");

  // It is listed, which is the half that did not exist.
  const listed = await req("/api/scheduling/time-off");
  const { timeOff: rows } = (await listed.json()) as {
    timeOff: { id: string }[];
  };
  expect(rows.map((r) => r.id)).toContain(row.id);

  const removed = await req(`/api/scheduling/time-off/${row.id}`, {
    method: "DELETE",
  });
  expect(removed.status).toBe(200);

  const after = (await offered(tuesday)).map((t) => t.slice(11, 16));
  expect(after).toContain("09:00");
});

/**
 * And the schedule cannot be deleted while a service depends on it.
 *
 * Deleting it would silently move that service back to the business's own
 * hours — a wider window than anybody chose — and the first sign would be a
 * booking on a day the business does not work.
 */
test("a schedule in use cannot be deleted", async () => {
  const refused = await req(`/api/scheduling/schedules/${scheduleId}`, {
    method: "DELETE",
  });
  expect(refused.status).toBe(409);
  expect((await offered(tuesday)).length).toBeGreaterThan(0);
});

/**
 * A booking that is waiting to be confirmed still holds its hour.
 *
 * The defect this was written for, found on 2026-09-27: availability counted
 * only `confirmed` and `completed`, and a service with "requires
 * confirmation" creates its bookings `pending`. So the hour a customer had
 * just asked for stayed on offer, and the next customer was sold it, and the
 * one after that — in a booking product, against this module's own written
 * promise that it will not book anybody twice.
 *
 * Asserted through the same troubleshooter every other test here uses, so it
 * measures what a stranger on the public page is actually offered.
 */
test("an unconfirmed booking takes its hour off the page", async () => {
  const day = tuesday;
  const before = (await offered(day)).map((t) => t.slice(11, 16));
  expect(before).toContain("09:00");

  const startsAt = new Date(`${day}T09:00:00.000Z`);
  const [held] = await db
    .insert(bookings)
    .values({
      organizationId: orgId,
      serviceId,
      status: "pending",
      startsAt,
      endsAt: new Date(startsAt.getTime() + 60 * 60 * 1000),
      customerName: "Waiting On You",
      customerEmail: `pending-${suffix}@example.test`,
      source: "public",
    })
    .returning();

  const during = (await offered(day)).map((t) => t.slice(11, 16));
  expect(during).not.toContain("09:00");

  // Declining it gives the hour back.
  await db
    .update(bookings)
    .set({ status: "cancelled" })
    .where(eq(bookings.id, String(held?.id)));

  const after = (await offered(day)).map((t) => t.slice(11, 16));
  expect(after).toContain("09:00");

  // This file's own rows go with it: a booking left behind is work the
  // sweeps in every other suite will pick up and count.
  await db.delete(bookings).where(eq(bookings.id, String(held?.id)));
});

/**
 * The gap after one appointment is a gap before the next one, whatever the
 * next one is.
 *
 * The defect, found on 2026-09-27: `generateSlots` padded the *candidate*
 * slot with its own buffers and compared that against the diary taken at bare
 * start and end. The existing appointment's after-buffer was in nobody's
 * comparison — so an hour's deep clean with half an hour to pack up was
 * followed straight away by a consultation, and the half hour the business
 * needs had been sold. It only looked right where every service carried the
 * same buffers, which is most instances, which is why it lasted a year.
 *
 * Read through the troubleshooter, like everything else here, because what
 * matters is what a stranger on the public page is offered.
 */
test("one service's buffer holds the next service off", async () => {
  const day = tuesday;
  const clean = await send("/api/scheduling/services", "POST", {
    name: "Deep clean",
    durationMinutes: 60,
    // Half an hour to pack the kit away. Nothing else in this file has any
    // buffer at all, which is the case that was broken.
    bufferMinutes: 30,
    publicBookable: true,
  });
  expect(clean.status).toBe(201);
  const cleanId = ((await clean.json()) as { service: { id: string } }).service
    .id;

  const before = (await offered(day)).map((t) => t.slice(11, 16));
  expect(before).toContain("10:00");

  const startsAt = new Date(`${day}T09:00:00.000Z`);
  const [booked] = await db
    .insert(bookings)
    .values({
      organizationId: orgId,
      serviceId: cleanId,
      status: "confirmed",
      startsAt,
      endsAt: new Date(startsAt.getTime() + 60 * 60 * 1000),
      customerName: "Buffered Brenda",
      customerEmail: `buffer-${suffix}@example.test`,
      source: "public",
    })
    .returning();

  try {
    const during = (await offered(day)).map((t) => t.slice(11, 16));
    // The appointment itself, and the half hour after it that belongs to
    // the business. 10:00 is the one that was being sold.
    expect(during).not.toContain("09:00");
    expect(during).not.toContain("09:30");
    expect(during).not.toContain("10:00");
    // And no further than that: a buffer that swallowed the morning would
    // be the opposite mistake.
    expect(during).toContain("10:30");
  } finally {
    // In a `finally`, because a failing assertion above is exactly when the
    // row gets left behind — and `scripts/verify.sh` fails the build on a
    // stranded booking, which then reads as a second, unrelated fault.
    await db.delete(bookings).where(eq(bookings.id, String(booked?.id)));
  }
});

/**
 * A cancelled booking gave its place back, and somebody may have taken it.
 *
 * Restoring it asked nothing, so a class of two that had been refilled took a
 * third person. It is asked now the way a new booking is, and refused while
 * the class is full.
 */
test("a cancelled place is not put back into a class that has refilled", async () => {
  const made = await send("/api/scheduling/services", "POST", {
    name: "Pair class",
    durationMinutes: 60,
    seats: 2,
    publicBookable: true,
  });
  expect(made.status).toBe(201);
  const classId = ((await made.json()) as { service: { id: string } }).service
    .id;
  const startsAt = new Date(`${wednesday}T10:00:00.000Z`);
  const place = (status: "cancelled" | "confirmed", who: string) => ({
    organizationId: orgId,
    serviceId: classId,
    status,
    startsAt,
    endsAt: new Date(startsAt.getTime() + 60 * 60 * 1000),
    customerName: who,
    customerEmail: `${who.toLowerCase()}-${suffix}@example.test`,
    source: "public",
  });
  const rows = await db
    .insert(bookings)
    .values([
      place("cancelled", "Left"),
      place("confirmed", "Took"),
      place("confirmed", "Also"),
    ])
    .returning();
  const [left, , also] = rows;

  try {
    const full = await send(`/api/scheduling/bookings/${left?.id}`, "PATCH", {
      status: "confirmed",
    });
    expect(full.status).toBe(409);

    // A place comes free, and then it can go back.
    await db
      .update(bookings)
      .set({ status: "cancelled" })
      .where(eq(bookings.id, String(also?.id)));
    const back = await send(`/api/scheduling/bookings/${left?.id}`, "PATCH", {
      status: "confirmed",
    });
    expect(back.status).toBe(200);
  } finally {
    for (const row of rows) {
      await db.delete(bookings).where(eq(bookings.id, row.id));
    }
  }
});
