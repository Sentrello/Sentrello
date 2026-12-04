import { afterAll, beforeAll, expect, test } from "bun:test";
import { auth } from "@sentrello/auth";
import { signUpAsOwner } from "@sentrello/auth/testing";
import { and, db, eq, inArray, schema } from "@sentrello/db";
import { runModuleMigrations } from "@sentrello/db/module-migrations";
import { dropOrganization } from "@sentrello/db/testing";
import { registerForTest, resetRateLimits } from "@sentrello/module-sdk";
import scheduling from "./index";
import { bookingEvents, bookings } from "./schema";

/**
 * Ten people pressing the same button at once.
 *
 * Every one of these is a read that decides and a write that acts: "is the
 * hour free", "is the course billed yet", "is it cancelled already". Each test
 * fires ten identical requests together and counts what landed.
 */

const suffix = crypto.randomUUID().slice(0, 8);
const ownerEmail = `sched-race-${suffix}@example.test`;
const app = registerForTest(scheduling);
const N = 10;
/**
 * One site per racer. The public endpoints allow five a minute from one
 * caller, and with no address a caller is its origin — so ten requests from
 * one origin would be five racing and five refused at the door.
 */
const ORIGINS = Array.from({ length: N }, (_, i) => `https://race${i}.example`);

let orgId: string;
let userId: string;
let headers: Headers;

beforeAll(async () => {
  await runModuleMigrations(
    `${import.meta.dir}/../drizzle`,
    "__drizzle_migrations_scheduling",
  );
  const signUp = await signUpAsOwner({
    email: ownerEmail,
    password: "correct-horse-battery-staple",
    name: "Owner",
  });
  const cookie = signUp.headers.get("set-cookie");
  if (!cookie) throw new Error("sign-up returned no session cookie");
  userId = signUp.response.user.id;
  headers = new Headers({ cookie, "content-type": "application/json" });
  const org = await auth.api.createOrganization({
    body: { name: `Sched race ${suffix}`, slug: `sched-race-${suffix}` },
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
      timeZone: "UTC",
      leadTimeMinutes: 0,
      allowedOrigins: ORIGINS,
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
});

afterAll(async () => {
  await dropOrganization(orgId);
  await db.delete(schema.session).where(eq(schema.session.userId, userId));
  await db.delete(schema.account).where(eq(schema.account.userId, userId));
  await db.delete(schema.user).where(eq(schema.user.id, userId));
});

async function service(body: Record<string, unknown>): Promise<string> {
  const res = await app.request("http://localhost/api/scheduling/services", {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });
  const { service } = (await res.json()) as { service: { id: string } };
  return service.id;
}

const book = (body: Record<string, unknown>, i = 0) =>
  app.request("http://localhost/api/booking", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      origin: ORIGINS[i % N] as string,
    },
    body: JSON.stringify(body),
  });

const someone = (i: number) => ({
  name: `Racer ${i}`,
  email: `racer-${i}-${crypto.randomUUID().slice(0, 6)}@buyer.example`,
});

async function live(serviceIds: string[]) {
  return db
    .select()
    .from(bookings)
    .where(
      and(
        eq(bookings.organizationId, orgId),
        inArray(bookings.serviceId, serviceIds),
        inArray(bookings.status, ["pending", "confirmed"]),
      ),
    );
}

test("ten people booking the last place take it once", async () => {
  const id = await service({ name: "One chair", durationMinutes: 60 });
  resetRateLimits();
  const res = await Promise.all(
    Array.from({ length: N }, (_, i) =>
      book(
        {
          serviceId: id,
          startsAt: "2027-04-06T10:00:00.000Z",
          ...someone(i),
        },
        i,
      ),
    ),
  );
  expect(res.filter((r) => r.status === 201)).toHaveLength(1);
  expect(res.filter((r) => r.status === 409)).toHaveLength(N - 1);
  expect(await live([id])).toHaveLength(1);
}, 60_000);

test("ten people booking a class of three fill it to three", async () => {
  const id = await service({
    name: "Three mats",
    durationMinutes: 60,
    seats: 3,
  });
  resetRateLimits();
  const res = await Promise.all(
    Array.from({ length: N }, (_, i) =>
      book(
        {
          serviceId: id,
          startsAt: "2027-04-07T10:00:00.000Z",
          ...someone(i),
        },
        i,
      ),
    ),
  );
  expect(res.filter((r) => r.status === 201)).toHaveLength(3);
  expect(res.filter((r) => r.status === 409)).toHaveLength(N - 3);
  expect(await live([id])).toHaveLength(3);
}, 60_000);

/**
 * Overlapping, not identical.
 *
 * The lock was keyed on the minute a booking starts, so a two-hour job at nine
 * and an hour at ten took different locks, each read a diary that was free,
 * and the one person who works here was booked into both.
 */
test("bookings that overlap without starting together cannot both land", async () => {
  const long = await service({ name: "Two hours", durationMinutes: 120 });
  const short = await service({ name: "One hour", durationMinutes: 60 });
  resetRateLimits();
  const res = await Promise.all(
    Array.from({ length: N }, (_, i) =>
      i % 2 === 0
        ? book(
            {
              serviceId: long,
              startsAt: "2027-04-08T09:00:00.000Z",
              ...someone(i),
            },
            i,
          )
        : book(
            {
              serviceId: short,
              startsAt: "2027-04-08T10:00:00.000Z",
              ...someone(i),
            },
            i,
          ),
    ),
  );
  expect(res.filter((r) => r.status === 201)).toHaveLength(1);
  expect(res.filter((r) => r.status === 409)).toHaveLength(N - 1);
  expect(await live([long, short])).toHaveLength(1);
}, 60_000);

/**
 * A course billed once, however many of its sessions are confirmed together.
 *
 * `billBooking` asked the siblings whether one already carried a bill, and
 * every confirm asked before any had raised one.
 */
test("confirming every session of a course at once raises one invoice", async () => {
  const id = await service({
    name: "Six-week course",
    durationMinutes: 60,
    priceCents: 4_000,
    paymentMode: "invoice",
    requiresConfirmation: true,
    recurringMax: 6,
  });
  resetRateLimits();
  const made = await book({
    serviceId: id,
    startsAt: "2027-05-03T10:00:00.000Z",
    repeat: 6,
    ...someone(0),
  });
  expect(made.status).toBe(201);
  const course = await live([id]);
  expect(course.length).toBeGreaterThan(1);

  const res = await Promise.all(
    course.map((b) =>
      app.request(`http://localhost/api/scheduling/bookings/${b.id}`, {
        method: "PATCH",
        headers,
        body: JSON.stringify({ status: "confirmed" }),
      }),
    ),
  );
  expect(res.every((r) => r.status === 200)).toBe(true);

  const after = await live([id]);
  const invoiceIds = new Set(after.map((b) => b.invoiceId));
  expect(invoiceIds.size).toBe(1);
  expect([...invoiceIds][0]).toBeTruthy();
  const raised = await db
    .select()
    .from(schema.invoices)
    .where(eq(schema.invoices.organizationId, orgId));
  expect(raised).toHaveLength(1);
}, 60_000);

test("ten cancels of one booking cancel it once", async () => {
  const id = await service({ name: "Cancel me", durationMinutes: 60 });
  resetRateLimits();
  const made = await book({
    serviceId: id,
    startsAt: "2027-04-09T10:00:00.000Z",
    ...someone(0),
  });
  const { booking } = (await made.json()) as {
    booking: { id: string; manageToken: string };
  };
  resetRateLimits();
  const res = await Promise.all(
    Array.from({ length: N }, () =>
      app.request(
        `http://localhost/booking/manage/${booking.manageToken}/cancel`,
        { method: "POST" },
      ),
    ),
  );
  // The manage routes allow five a minute from one caller, which is still
  // five requests racing.
  expect(res.filter((r) => r.status === 200).length).toBeGreaterThan(1);
  const events = await db
    .select()
    .from(bookingEvents)
    .where(
      and(
        eq(bookingEvents.bookingId, booking.id),
        eq(bookingEvents.action, "cancelled"),
      ),
    );
  expect(events).toHaveLength(1);
}, 60_000);

/**
 * One person pressing Confirm twice.
 *
 * The booking page is a plain form, so a double click is two requests. For a
 * class with room in it the second found a seat still free and took it: two
 * places, two invoices and two confirmations for one customer. The second is
 * the first request again, and is answered with the booking it already made.
 */
test("a booking sent twice by the same person is made once", async () => {
  const id = await service({
    name: "Five mats",
    durationMinutes: 60,
    seats: 5,
    priceCents: 1_500,
    paymentMode: "invoice",
  });
  resetRateLimits();
  const who = someone(0);
  const res = await Promise.all(
    [0, 1].map((i) =>
      book({ serviceId: id, startsAt: "2027-04-09T10:00:00.000Z", ...who }, i),
    ),
  );
  expect(res.map((r) => r.status)).toEqual([201, 201]);
  const [first, second] = (await Promise.all(res.map((r) => r.json()))) as {
    booking: { id: string };
  }[];
  expect(second?.booking.id).toBe(first?.booking.id as string);

  const made = await live([id]);
  expect(made).toHaveLength(1);
  const billed = await db
    .select()
    .from(schema.invoices)
    .where(
      and(
        eq(schema.invoices.organizationId, orgId),
        eq(schema.invoices.contactId, made[0]?.contactId as string),
      ),
    );
  expect(billed).toHaveLength(1);

  // Somebody else at the same hour still gets a place of their own.
  resetRateLimits();
  const other = await book(
    { serviceId: id, startsAt: "2027-04-09T10:00:00.000Z", ...someone(1) },
    2,
  );
  expect(other.status).toBe(201);
  expect(await live([id])).toHaveLength(2);
}, 60_000);
