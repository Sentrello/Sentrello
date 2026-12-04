import { afterAll, beforeAll, expect, test } from "bun:test";
import { auth } from "@sentrello/auth";
import { signUpAsOwner } from "@sentrello/auth/testing";
import { db, eq, schema } from "@sentrello/db";
import { runModuleMigrations } from "@sentrello/db/module-migrations";
import { registerForTest } from "@sentrello/module-sdk";
import scheduling from "./index";
import { bookingEvents, bookings, services } from "./schema";

/**
 * The diary's list contract, exercised as a route.
 *
 * The screen used to fetch a year of rows and split them in the browser; the
 * split now happens here, so its boundaries — pending is unconfirmed whenever
 * it starts, a started booking is past, cancelled is its own pile — are only
 * testable here. The paging shape (`total` beside the rows, a page past the
 * end answering empty but honest) is the same contract every converted list
 * in the platform speaks.
 */
const suffix = crypto.randomUUID().slice(0, 8);
const app = registerForTest(scheduling);

let headers: Headers;
let orgId: string;
let serviceId: string;

const req = (path: string) =>
  app.request(`http://localhost${path}`, { headers });

const hour = 3600_000;

beforeAll(async () => {
  await runModuleMigrations(
    `${import.meta.dir}/../drizzle`,
    "__drizzle_migrations_scheduling",
  );

  const signUp = await signUpAsOwner({
    email: `diaryroute-${suffix}@x.test`,
    password: "correct-horse-battery-staple",
    name: "Owner",
  });
  const cookie = signUp.headers.get("set-cookie");
  if (!cookie) throw new Error("sign-up returned no session cookie");
  headers = new Headers({ cookie, "content-type": "application/json" });

  const org = await auth.api.createOrganization({
    body: { name: `Diary ${suffix}`, slug: `diaryroute-${suffix}` },
    headers,
  });
  if (!org) throw new Error("could not create organization");
  orgId = org.id;
  await auth.api.setActiveOrganization({
    body: { organizationId: orgId },
    headers,
  });

  const [service] = await db
    .insert(services)
    .values({
      organizationId: orgId,
      name: "Consultation",
      durationMinutes: 30,
    })
    .returning();
  if (!service) throw new Error("could not create the service");
  serviceId = service.id;

  // One of each state the tabs split by, plus a second upcoming row so the
  // paging has something to page.
  const at = (offsetHours: number) => new Date(Date.now() + offsetHours * hour);
  await db.insert(bookings).values(
    (
      [
        ["Alice Upcoming", "confirmed", 24],
        ["Bob Upcoming", "confirmed", 48],
        ["Carol Pending", "pending", 72],
        ["Dan Past", "completed", -24],
        ["Eve Cancelled", "cancelled", 24],
      ] as const
    ).map(([customerName, status, offset]) => ({
      organizationId: orgId,
      serviceId,
      customerName,
      customerEmail: `${customerName.split(" ")[0]?.toLowerCase()}@x.test`,
      status,
      startsAt: at(offset),
      endsAt: at(offset + 1),
    })),
  );
});

afterAll(async () => {
  for (const t of [bookingEvents, bookings, services]) {
    await db.delete(t).where(eq(t.organizationId, orgId));
  }
  await db.delete(schema.member).where(eq(schema.member.organizationId, orgId));
  await db
    .delete(schema.organizations)
    .where(eq(schema.organizations.id, orgId));
});

interface Page {
  bookings: { customerName: string; status: string }[];
  total: number;
  counts: {
    upcoming: number;
    unconfirmed: number;
    past: number;
    cancelled: number;
  };
}

test("each tab is its own pile, and the default is upcoming", async () => {
  const opened = (await (await req("/api/scheduling/bookings")).json()) as Page;
  expect(opened.bookings.map((b) => b.customerName).sort()).toEqual([
    "Alice Upcoming",
    "Bob Upcoming",
  ]);
  expect(opened.total).toBe(2);

  const names = async (tab: string) =>
    (
      (await (await req(`/api/scheduling/bookings?tab=${tab}`)).json()) as Page
    ).bookings.map((b) => b.customerName);
  expect(await names("unconfirmed")).toEqual(["Carol Pending"]);
  expect(await names("past")).toEqual(["Dan Past"]);
  expect(await names("cancelled")).toEqual(["Eve Cancelled"]);
});

test("the tab badges count every state, whatever tab is open", async () => {
  const page = (await (
    await req("/api/scheduling/bookings?tab=cancelled")
  ).json()) as Page;
  expect(page.counts).toEqual({
    upcoming: 2,
    unconfirmed: 1,
    past: 1,
    cancelled: 1,
  });
});

test("search narrows the rows and the total together", async () => {
  const page = (await (
    await req("/api/scheduling/bookings?q=alice")
  ).json()) as Page;
  expect(page.bookings.map((b) => b.customerName)).toEqual(["Alice Upcoming"]);
  expect(page.total).toBe(1);
});

test("a page past the end is empty, and the total still says what exists", async () => {
  const page = (await (
    await req("/api/scheduling/bookings?page=9&perPage=1")
  ).json()) as Page;
  expect(page.bookings).toEqual([]);
  expect(page.total).toBe(2);
});

test("a sort key off the allow-list falls back rather than being interpolated", async () => {
  const page = (await (
    await req("/api/scheduling/bookings?sort=;drop%20table&order=desc")
  ).json()) as Page;
  // Falls back to startsAt — descending, since order is still honoured.
  expect(page.bookings.map((b) => b.customerName)).toEqual([
    "Bob Upcoming",
    "Alice Upcoming",
  ]);
});
