import { afterAll, beforeAll, expect, test } from "bun:test";
import { and, db, eq, schema } from "@sentrello/db";
import { runModuleMigrations } from "@sentrello/db/module-migrations";
import { dropOrganization, makeOrganization } from "@sentrello/db/testing";
import { allAccountSections, registerForTest } from "@sentrello/module-sdk";
import { accountUrlFor } from "./account-section";
import subscriptionsModule from "./index";

/**
 * Subscriptions' slice of the unified customer account page.
 *
 * `recurringProfiles.contactId` is `notNull`, so — unlike Shop and Booking —
 * there is no contact-linking gap to backfill here; a subscription cannot
 * exist without one. What this proves is narrower: who is shown the section,
 * what it counts, and that its `href` reuses the same portal token the
 * customer already reached the page with rather than minting or looking up
 * anything of its own.
 */

registerForTest(subscriptionsModule);
const section = allAccountSections().find((s) => s.id === "subscriptions");
if (!section) throw new Error("subscriptions section did not register");

beforeAll(async () => {
  await runModuleMigrations(
    `${import.meta.dir}/../drizzle`,
    "__drizzle_migrations_subscriptions",
  );
});

const orgId = () => crypto.randomUUID();

async function makeContact(organizationId: string, email: string) {
  const [row] = await db
    .insert(schema.contacts)
    .values({ organizationId, name: email, email, kind: "person" })
    .returning();
  if (!row) throw new Error("contact insert returned no row");
  return row;
}

async function makeProfile(
  organizationId: string,
  contactId: string,
  over: Partial<typeof schema.recurringProfiles.$inferInsert> = {},
) {
  const [row] = await db
    .insert(schema.recurringProfiles)
    .values({
      organizationId,
      contactId,
      kind: "subscription",
      interval: "monthly",
      intervalCount: 1,
      nextRunAt: new Date(),
      unitPriceCents: 1_000,
      ...over,
    })
    .returning();
  if (!row) throw new Error("recurring profile insert returned no row");
  return row;
}

const orgIds = new Set<string>();
/**
 * An organization that exists, and is remembered so it can be removed.
 *
 * This used to hand back an id and create nothing. That was fine while
 * `organization_id` was free text; since the foreign key landed on
 * 2026-09-27 a row cannot belong to an organization that is not there, so
 * every insert under one of these was refused.
 */
async function track(id: string = crypto.randomUUID()): Promise<string> {
  orgIds.add(id);
  return makeOrganization(id);
}

afterAll(async () => {
  /*
   * The organizations, and by cascade everything that belonged to them.
   *
   * This used to name the two tables it had put rows in, which left the
   * organization row itself behind once `track` started creating one — and
   * a hand-written table list is a list that drifts from the schema. There
   * is nothing to keep in step now.
   */
  if (orgIds.size > 0) await dropOrganization(...orgIds);
});

test("a subscriber sees the section, a contact with no plan does not", async () => {
  const org = await track();
  const subscriber = await makeContact(org, `subscriber-${org}@example.test`);
  const nobody = await makeContact(org, `nobody-${org}@example.test`);
  await makeProfile(org, subscriber.id);

  expect(await section.hasAny(org, subscriber.id)).toBe(true);
  expect(await section.hasAny(org, nobody.id)).toBe(false);
});

test("a plain invoice-kind profile is not a subscription", async () => {
  const org = await track();
  const contact = await makeContact(org, `invoiced-${org}@example.test`);
  await makeProfile(org, contact.id, { kind: "invoice" });

  expect(await section.hasAny(org, contact.id)).toBe(false);
});

test("one business's subscriber cannot see another's plans", async () => {
  const orgA = await track();
  const orgB = await track();
  const contact = await makeContact(orgA, `cross-${orgA}@example.test`);
  await makeProfile(orgA, contact.id);

  expect(await section.hasAny(orgB, contact.id)).toBe(false);
});

test("figures count all plans and separately the active ones", async () => {
  const org = await track();
  const contact = await makeContact(org, `plans-${org}@example.test`);
  await makeProfile(org, contact.id, { status: "active" });
  await makeProfile(org, contact.id, { status: "trialing" });
  await makeProfile(org, contact.id, { status: "cancelled" });

  const figures = await section.load(org, contact.id);
  expect(figures.find((f) => f.label === "Plans")?.value).toBe(3);
  expect(figures.find((f) => f.label === "Active")?.value).toBe(2);
});

test("href opens the subscriber portal with this contact's own portal token", async () => {
  const org = await track();
  const contact = await makeContact(org, `portal-${org}@example.test`);
  await makeProfile(org, contact.id);
  await db
    .update(schema.contacts)
    .set({ portalToken: "a-known-test-token" })
    .where(eq(schema.contacts.id, contact.id));

  const real = process.env.SENTRELLO_BASE_URL;
  process.env.SENTRELLO_BASE_URL = "https://instance.example.test";
  const href = await section.href?.(org, contact.id);
  process.env.SENTRELLO_BASE_URL = real;

  expect(href).toBe(
    "https://instance.example.test/portal/a-known-test-token/subscriptions",
  );
});

test("no href without a portal token to give out", async () => {
  const org = await track();
  const contact = await makeContact(org, `no-token-${org}@example.test`);
  await makeProfile(org, contact.id);
  expect(contact.portalToken).toBeNull();

  const real = process.env.SENTRELLO_BASE_URL;
  process.env.SENTRELLO_BASE_URL = "https://instance.example.test";
  const href = await section.href?.(org, contact.id);
  process.env.SENTRELLO_BASE_URL = real;

  expect(href).toBeNull();
});

test("accountUrlFor points at the unified page with this contact's own token", async () => {
  const org = await track();
  const a = await makeContact(org, `unified-a-${org}@example.test`);
  const b = await makeContact(org, `unified-b-${org}@example.test`);
  await db
    .update(schema.contacts)
    .set({ portalToken: "unified-token-a" })
    .where(eq(schema.contacts.id, a.id));
  await db
    .update(schema.contacts)
    .set({ portalToken: "unified-token-b" })
    .where(eq(schema.contacts.id, b.id));

  const real = process.env.SENTRELLO_BASE_URL;
  process.env.SENTRELLO_BASE_URL = "https://instance.example.test";
  const urlA = await accountUrlFor(org, a.id);
  const urlB = await accountUrlFor(org, b.id);
  process.env.SENTRELLO_BASE_URL = real;

  expect(urlA).toBe("https://instance.example.test/account/unified-token-a");
  expect(urlB).toBe("https://instance.example.test/account/unified-token-b");
});

test("accountUrlFor gives nothing rather than a broken link", async () => {
  const org = await track();
  const noToken = await makeContact(
    org,
    `no-account-token-${org}@example.test`,
  );
  expect(await accountUrlFor(org, null)).toBeNull();
  expect(await accountUrlFor(org, noToken.id)).toBeNull();
});
