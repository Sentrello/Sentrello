import { afterAll, beforeAll, expect, test } from "bun:test";
import { auth } from "@sentrello/auth";
import { signUpAsOwner } from "@sentrello/auth/testing";
import { db, eq, schema } from "@sentrello/db";
import { runModuleMigrations } from "@sentrello/db/module-migrations";
import { registerForTest } from "@sentrello/module-sdk";
import subscriptions from "./index";
import { dunningCycles, meters, readings } from "./schema";

/**
 * A page that repeats or skips a row.
 *
 * The dunning list and a subscription's readings were each ordered by one
 * stamp and paged by offset. One run opens every cycle it finds with the same
 * `now`, and a batch of readings sent at once shares its stamp; Postgres hands
 * back rows that tie in whichever order its sort reaches them — not the same
 * from one page to the next — so reading every page showed some rows twice
 * and others never.
 */
const app = registerForTest(subscriptions);
const MIGRATIONS = "__drizzle_migrations_subscriptions";

const suffix = crypto.randomUUID().slice(0, 8);
const email = `pages-${suffix}@example.test`;

let orgId: string;
let headers: Headers;

const ROWS = 60;
/** Three values for sixty rows, so every page boundary falls inside a tie. */
const stamp = (n: number) => new Date(Date.UTC(2026, 8, 1, 12, 0, n % 3));

/** Every id across six pages of ten, in the order the pages gave them. */
async function readAll(
  pathFor: (page: number) => string,
  key: string,
): Promise<string[]> {
  const ids: string[] = [];
  for (let page = 1; page <= ROWS / 10; page += 1) {
    const res = await app.request(`http://localhost${pathFor(page)}`, {
      headers,
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, { id: string }[]>;
    ids.push(...(body[key] ?? []).map((row) => row.id));
  }
  return ids;
}

function onceEach(read: string[], made: { id: string }[]) {
  expect(new Set(read).size).toBe(read.length);
  expect([...read].sort()).toEqual(made.map((row) => row.id).sort());
}

beforeAll(async () => {
  await runModuleMigrations(`${import.meta.dir}/../drizzle`, MIGRATIONS);
  const signUp = await signUpAsOwner({
    email,
    password: "correct-horse-battery-staple",
    name: "Owner",
  });
  const cookie = signUp.headers.get("set-cookie");
  if (!cookie) throw new Error("sign-up returned no session cookie");
  headers = new Headers({ cookie, "content-type": "application/json" });
  const org = await auth.api.createOrganization({
    body: { name: `Pages ${suffix}`, slug: `pages-${suffix}` },
    headers,
  });
  if (!org) throw new Error("could not create organization");
  orgId = org.id;
  await auth.api.setActiveOrganization({
    body: { organizationId: orgId },
    headers,
  });
});

afterAll(async () => {
  // Everything here cascades from the organization.
  await db
    .delete(schema.organizations)
    .where(eq(schema.organizations.id, orgId));
  const [user] = await db
    .select({ id: schema.user.id })
    .from(schema.user)
    .where(eq(schema.user.email, email));
  if (user) {
    await db.delete(schema.session).where(eq(schema.session.userId, user.id));
    await db.delete(schema.account).where(eq(schema.account.userId, user.id));
    await db.delete(schema.user).where(eq(schema.user.id, user.id));
  }
});

async function aProfile() {
  const [contact] = await db
    .insert(schema.contacts)
    .values({ organizationId: orgId, name: `Customer ${suffix}` })
    .returning();
  if (!contact) throw new Error("no contact");
  const [profile] = await db
    .insert(schema.recurringProfiles)
    .values({
      organizationId: orgId,
      contactId: contact.id,
      interval: "monthly",
      nextRunAt: new Date(Date.UTC(2026, 9, 1)),
    })
    .returning();
  if (!profile) throw new Error("no profile");
  return { contact, profile };
}

test("cycles opened by one run are each on one page", async () => {
  const { contact, profile } = await aProfile();
  const invoices = await db
    .insert(schema.invoices)
    .values(
      Array.from({ length: ROWS }, (_, n) => ({
        organizationId: orgId,
        contactId: contact.id,
        number: `D-${suffix}-${n}`,
        status: "open",
        subtotalCents: 2_500,
        totalCents: 2_500,
      })),
    )
    .returning({ id: schema.invoices.id });
  const made = await db
    .insert(dunningCycles)
    .values(
      invoices.map((invoice, n) => ({
        organizationId: orgId,
        profileId: profile.id,
        invoiceId: invoice.id,
        startedAt: stamp(n),
        attempts: [],
      })),
    )
    .returning({ id: dunningCycles.id });
  onceEach(
    await readAll(
      (page) => `/api/subscriptions/dunning?perPage=10&page=${page}`,
      "dunning",
    ),
    made,
  );
});

test("readings sent in one batch are each on one page", async () => {
  const { profile } = await aProfile();
  const [meter] = await db
    .insert(meters)
    .values({ organizationId: orgId, code: `calls-${suffix}`, label: "Calls" })
    .returning();
  if (!meter) throw new Error("no meter");
  const made = await db
    .insert(readings)
    .values(
      Array.from({ length: ROWS }, (_, n) => ({
        organizationId: orgId,
        profileId: profile.id,
        meterId: meter.id,
        quantity: 1,
        at: stamp(n),
        reference: `r-${suffix}-${n}`,
      })),
    )
    .returning({ id: readings.id });
  onceEach(
    await readAll(
      (page) =>
        `/api/subscriptions/${profile.id}/readings?perPage=10&page=${page}`,
      "readings",
    ),
    made,
  );
});
