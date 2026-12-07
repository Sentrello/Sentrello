import { afterAll, beforeAll, expect, test } from "bun:test";
import { auth } from "@sentrello/auth";
import { signUpAsOwner } from "@sentrello/auth/testing";
import { db, eq, schema } from "@sentrello/db";
import { runModuleMigrations } from "@sentrello/db/module-migrations";
import { registerForTest, resetRateLimits } from "@sentrello/module-sdk";
import scheduling from "./index";
import { businessHours } from "./schema";

/**
 * Booking keeps the business's hours where the business is.
 *
 * Booking had a timezone of its own that started as UTC. A business that set
 * America/Denver in its settings and opened nine to five was offered at two in
 * the morning, and its booking page said UTC, because nobody had found the
 * second box under Booking. An unset Booking zone now means the business's.
 */
const suffix = crypto.randomUUID().slice(0, 8);
const app = registerForTest(scheduling);
const DENVER = "America/Denver";

let headers: Headers;
let orgId: string;

const req = (path: string, init?: RequestInit) =>
  app.request(`http://localhost${path}`, { headers, ...init });

const send = (path: string, method: string, body: unknown) =>
  req(path, { method, body: JSON.stringify(body) });

/** A Tuesday two weeks or more ahead, past any notice or horizon. */
function nextTuesday(): string {
  const day = new Date();
  day.setUTCDate(day.getUTCDate() + 14);
  while (day.getUTCDay() !== 2) day.setUTCDate(day.getUTCDate() + 1);
  return day.toISOString().slice(0, 10);
}

/** The wall-clock time an instant reads in Denver, "09:00". */
const inDenver = (iso: string) =>
  new Intl.DateTimeFormat("en-GB", {
    timeZone: DENVER,
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).format(new Date(iso));

beforeAll(async () => {
  await runModuleMigrations(
    `${import.meta.dir}/../drizzle`,
    "__drizzle_migrations_scheduling",
  );

  const signUp = await signUpAsOwner({
    email: `bookzone-${suffix}@x.test`,
    password: "correct-horse-battery-staple",
    name: "Owner",
  });
  const cookie = signUp.headers.get("set-cookie");
  if (!cookie) throw new Error("sign-up returned no session cookie");
  headers = new Headers({ cookie, "content-type": "application/json" });

  const org = await auth.api.createOrganization({
    body: { name: `Zone ${suffix}`, slug: `bookzone-${suffix}` },
    headers,
  });
  if (!org) throw new Error("could not create organization");
  orgId = org.id;
  await auth.api.setActiveOrganization({
    body: { organizationId: orgId },
    headers,
  });

  // The zone is set where a business sets it: on the organization.
  await db
    .update(schema.organizations)
    .set({ timezone: DENVER })
    .where(eq(schema.organizations.id, orgId));
  await db.insert(businessHours).values({
    organizationId: orgId,
    weekday: 2,
    opensAt: "09:00",
    closesAt: "17:00",
  });
});

afterAll(async () => {
  // Every business table cascades from the organization.
  await db.delete(schema.member).where(eq(schema.member.organizationId, orgId));
  await db
    .delete(schema.organizations)
    .where(eq(schema.organizations.id, orgId));
});

test("a business in Denver open nine to five is offered nine o'clock Denver time", async () => {
  const settings = await req("/api/scheduling/settings");
  const { settings: current } = (await settings.json()) as {
    settings: { timeZone: string; ownTimeZone: string | null };
  };
  expect(current.timeZone).toBe(DENVER);
  expect(current.ownTimeZone).toBeNull();

  const created = await send("/api/scheduling/services", "POST", {
    name: "Consultation",
    durationMinutes: 60,
    publicBookable: false,
  });
  const { service } = (await created.json()) as { service: { id: string } };

  const date = nextTuesday();
  resetRateLimits();
  const res = await req(
    `/api/scheduling/troubleshoot?serviceId=${service.id}&date=${date}`,
  );
  const { slots } = (await res.json()) as { slots: string[] };
  expect(slots.map(inDenver)).toEqual([
    "09:00",
    "10:00",
    "11:00",
    "12:00",
    "13:00",
    "14:00",
    "15:00",
    "16:00",
  ]);

  // And the page a customer books on names the business's zone, not UTC.
  const minted = await send(
    `/api/scheduling/services/${service.id}/links`,
    "POST",
    {},
  );
  const { link } = (await minted.json()) as { link: { token: string } };
  const page = await app.request(
    `http://localhost/book/link/${link.token}?date=${date}`,
  );
  const html = await page.text();
  expect(html).toMatch(/\bM[SD]T\b/);
  expect(html).not.toContain("UTC");
});

test("Booking's own zone wins when set, and emptying it follows the business again", async () => {
  const set = await send("/api/scheduling/settings", "PUT", {
    timeZone: "Europe/London",
  });
  expect(set.status).toBe(200);
  const own = (await set.json()) as {
    settings: { timeZone: string; ownTimeZone: string | null };
  };
  expect(own.settings.timeZone).toBe("Europe/London");
  expect(own.settings.ownTimeZone).toBe("Europe/London");

  const cleared = await send("/api/scheduling/settings", "PUT", {
    timeZone: "",
  });
  const back = (await cleared.json()) as {
    settings: { timeZone: string; ownTimeZone: string | null };
  };
  expect(back.settings.timeZone).toBe(DENVER);
  expect(back.settings.ownTimeZone).toBeNull();
});
