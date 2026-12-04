import { afterAll, beforeAll, expect, test } from "bun:test";
import { auth } from "@sentrello/auth";
import { signUpAsOwner } from "@sentrello/auth/testing";
import { db, eq, schema } from "@sentrello/db";
import { runModuleMigrations } from "@sentrello/db/module-migrations";
import { registerForTest } from "@sentrello/module-sdk";
import subscriptions from "./index";
import { meters, readings } from "./schema";

/**
 * A day somebody picked, read where the business is.
 *
 * The readings list compared the `from` and `to` days with each reading's
 * instant as midnight UTC and 23:59:59.999 UTC. For a business in New York the
 * 12th then began at eight in the evening of the 11th and ended at eight in
 * the evening of the 12th — the evening it asked about was missing, and the
 * one before it was shown in its place.
 */
const app = registerForTest(subscriptions);

const suffix = crypto.randomUUID().slice(0, 8);
const email = `readday-${suffix}@example.test`;

let orgId: string;
let headers: Headers;
let profileId: string;

beforeAll(async () => {
  await runModuleMigrations(
    `${import.meta.dir}/../drizzle`,
    "__drizzle_migrations_subscriptions",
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
    body: { name: `Read day ${suffix}`, slug: `readday-${suffix}` },
    headers,
  });
  if (!org) throw new Error("could not create organization");
  orgId = org.id;
  await auth.api.setActiveOrganization({
    body: { organizationId: orgId },
    headers,
  });
  await db
    .update(schema.organizations)
    .set({ timezone: "America/New_York" })
    .where(eq(schema.organizations.id, orgId));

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
      nextRunAt: new Date(Date.UTC(2026, 10, 1)),
    })
    .returning();
  if (!profile) throw new Error("no profile");
  profileId = profile.id;
  const [meter] = await db
    .insert(meters)
    .values({ organizationId: orgId, code: `calls-${suffix}`, label: "Calls" })
    .returning();
  if (!meter) throw new Error("no meter");
  await db.insert(readings).values([
    {
      organizationId: orgId,
      profileId,
      meterId: meter.id,
      quantity: 1,
      // Nine in the evening of the 11th, in New York.
      at: new Date("2026-10-12T01:00:00Z"),
      reference: `eve-11-${suffix}`,
    },
    {
      organizationId: orgId,
      profileId,
      meterId: meter.id,
      quantity: 1,
      // Half past seven in the evening of the 12th, in New York.
      at: new Date("2026-10-12T23:30:00Z"),
      reference: `eve-12-${suffix}`,
    },
  ]);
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

test("a day's readings are that day where the business is", async () => {
  const res = await app.request(
    `http://localhost/api/subscriptions/${profileId}/readings?from=2026-10-12&to=2026-10-12`,
    { headers },
  );
  expect(res.status).toBe(200);
  const body = (await res.json()) as { readings: { reference: string }[] };
  expect(body.readings.map((r) => r.reference)).toEqual([`eve-12-${suffix}`]);
});

test("a day that cannot be read is refused, not a failure", async () => {
  const res = await app.request(
    `http://localhost/api/subscriptions/${profileId}/readings?to=not-a-date`,
    { headers },
  );
  expect(res.status).toBe(400);
});
