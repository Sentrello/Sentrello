import { afterAll, beforeAll, expect, test } from "bun:test";
import { auth } from "@sentrello/auth";
import { signUpAsOwner } from "@sentrello/auth/testing";
import { and, db, eq, or, schema, sql } from "@sentrello/db";
import { runModuleMigrations } from "@sentrello/db/module-migrations";
import { dropOrganization } from "@sentrello/db/testing";
import { registerForTest, resetRateLimits } from "@sentrello/module-sdk";
import scheduling from "./index";
import { bookings, businessHours } from "./schema";

/**
 * What a cancelled booking does to the bill it raised.
 *
 * Nothing, until 2026-10-12. The appointment was called off and the invoice
 * stayed open: the customer went on owing for an hour nobody gave them, and
 * Receivable carried it into every report. The rule is the narrow one — void
 * the bill only when nothing it covers is still happening and nothing has
 * been paid or credited against it — because a paid bill is a refund the
 * business decides on, and half a course is still half a course owed.
 */

const suffix = crypto.randomUUID().slice(0, 8);
const ownerEmail = `sched-cancel-${suffix}@example.test`;
const app = registerForTest(scheduling);

let orgId: string;
let userId: string;
let headers: Headers;
let serviceId: string;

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
    body: { name: `Sched cancel ${suffix}`, slug: `sched-cancel-${suffix}` },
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
    body: JSON.stringify({ timeZone: "UTC", horizonDays: 900 }),
  });
  // Open every day: a booking brought back is asked whether its hour is
  // still free, and a business with no hours has none.
  await db.insert(businessHours).values(
    [0, 1, 2, 3, 4, 5, 6].map((weekday) => ({
      organizationId: orgId,
      weekday,
      opensAt: "09:00",
      closesAt: "17:00",
    })),
  );
  const res = await app.request("http://localhost/api/scheduling/services", {
    method: "POST",
    headers,
    body: JSON.stringify({
      name: "Lesson",
      durationMinutes: 60,
      priceCents: 8_000,
      paymentMode: "invoice",
    }),
  });
  serviceId = ((await res.json()) as { service: { id: string } }).service.id;
});

afterAll(async () => {
  await dropOrganization(orgId);
  await db.delete(schema.session).where(eq(schema.session.userId, userId));
  await db.delete(schema.account).where(eq(schema.account.userId, userId));
  await db.delete(schema.user).where(eq(schema.user.id, userId));
});

/** Asked-for bookings, one per start, sharing a course when there are two. */
async function requested(starts: string[]) {
  const seriesId = starts.length > 1 ? crypto.randomUUID() : null;
  return db
    .insert(bookings)
    .values(
      starts.map((at) => ({
        organizationId: orgId,
        serviceId,
        startsAt: new Date(at),
        endsAt: new Date(new Date(at).getTime() + 3_600_000),
        status: "pending",
        seriesId,
        customerName: "Rowan Hale",
        customerEmail: `rowan-${crypto.randomUUID().slice(0, 6)}@buyer.example`,
        manageToken: crypto.randomUUID().replaceAll("-", ""),
      })),
    )
    .returning();
}

const setStatus = (id: string, status: string) =>
  app.request(`http://localhost/api/scheduling/bookings/${id}`, {
    method: "PATCH",
    headers,
    body: JSON.stringify({ status }),
  });

async function billOf(bookingId: string) {
  const [row] = await db
    .select({ invoiceId: bookings.invoiceId })
    .from(bookings)
    .where(eq(bookings.id, bookingId));
  if (!row?.invoiceId) return null;
  const [invoice] = await db
    .select()
    .from(schema.invoices)
    .where(eq(schema.invoices.id, row.invoiceId));
  return invoice ?? null;
}

/** What Accounts Receivable holds for one invoice: its entry and any undoing it. */
async function receivableFor(invoiceId: string) {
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
    .innerJoin(
      schema.accounts,
      eq(schema.accounts.id, schema.journalLines.accountId),
    )
    .where(
      and(
        eq(schema.journalEntries.organizationId, orgId),
        eq(schema.accounts.code, "1100"),
        or(
          eq(schema.journalEntries.source, `invoice:${invoiceId}`),
          sql`${schema.journalEntries.source} in (
            select 'reversal:' || id from journal_entries
            where organization_id = ${orgId}
              and source = ${`invoice:${invoiceId}`}
          )`,
        ),
      ),
    );
  return lines.reduce((sum, l) => sum + l.debitCents - l.creditCents, 0);
}

test("cancelling the only booking on a bill voids it and takes it out of Receivable", async () => {
  const [booking] = await requested(["2027-06-07T10:00:00.000Z"]);
  if (!booking) throw new Error("no booking");
  expect((await setStatus(booking.id, "confirmed")).status).toBe(200);
  const billed = await billOf(booking.id);
  expect(billed?.status).toBe("open");
  expect(await receivableFor(billed?.id as string)).toBe(8_000);

  expect((await setStatus(booking.id, "cancelled")).status).toBe(200);
  const after = await billOf(booking.id);
  expect(after?.id).toBe(billed?.id as string);
  expect(after?.status).toBe("void");
  expect(await receivableFor(billed?.id as string)).toBe(0);

  /*
   * And brought back, it is billed again. The booking still names the void
   * invoice, and that used to count as billed: confirmed again, it owed
   * nothing anywhere.
   */
  expect((await setStatus(booking.id, "confirmed")).status).toBe(200);
  const again = await billOf(booking.id);
  expect(again?.id).not.toBe(billed?.id as string);
  expect(again?.status).toBe("open");
  expect(again?.totalCents).toBe(8_000);
});

test("a course's bill stays while one session is left, and goes with the last", async () => {
  const course = await requested([
    "2027-06-14T10:00:00.000Z",
    "2027-06-21T10:00:00.000Z",
  ]);
  const [first, second] = course;
  if (!first || !second) throw new Error("no course");
  expect((await setStatus(first.id, "confirmed")).status).toBe(200);
  expect((await setStatus(second.id, "confirmed")).status).toBe(200);
  const billed = await billOf(first.id);
  expect(billed?.totalCents).toBe(16_000);
  expect((await billOf(second.id))?.id).toBe(billed?.id as string);

  // The business calls off one; the other is still happening and still owed.
  expect((await setStatus(first.id, "cancelled")).status).toBe(200);
  expect((await billOf(first.id))?.status).toBe("open");
  expect(await receivableFor(billed?.id as string)).toBe(16_000);

  // The customer calls off the other, from the link in their email.
  resetRateLimits();
  const res = await app.request(
    `http://localhost/booking/manage/${second.manageToken}/cancel`,
    { method: "POST" },
  );
  expect(res.status).toBe(200);
  expect((await billOf(second.id))?.status).toBe("void");
  expect(await receivableFor(billed?.id as string)).toBe(0);
});

test("a bill that has been paid is left for the business to refund", async () => {
  const [booking] = await requested(["2027-06-28T10:00:00.000Z"]);
  if (!booking) throw new Error("no booking");
  expect((await setStatus(booking.id, "confirmed")).status).toBe(200);
  const billed = await billOf(booking.id);
  if (!billed) throw new Error("not billed");
  await db.insert(schema.payments).values({
    organizationId: orgId,
    invoiceId: billed.id,
    amountCents: billed.totalCents,
  });
  await db
    .update(schema.invoices)
    .set({ status: "paid" })
    .where(eq(schema.invoices.id, billed.id));

  expect((await setStatus(booking.id, "cancelled")).status).toBe(200);
  expect((await billOf(booking.id))?.status).toBe("paid");
  expect(await receivableFor(billed.id)).toBe(8_000);
});
