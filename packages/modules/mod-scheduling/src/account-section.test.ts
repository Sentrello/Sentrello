import { afterAll, beforeAll, expect, test } from "bun:test";
import { and, db, eq, schema } from "@sentrello/db";
import { runModuleMigrations } from "@sentrello/db/module-migrations";
import { dropOrganization, makeOrganization } from "@sentrello/db/testing";
import { allAccountSections, registerForTest } from "@sentrello/module-sdk";
import {
  accountUrlFor,
  backfillBookingAccountLinks,
  upsertContact,
} from "./account-section";
import schedulingModule from "./index";
import { bookings } from "./schema";

/**
 * Booking's slice of the unified customer account page: who is shown a
 * Booking section, what it counts, where it points, and that a year of
 * appointments made before this shipped still reaches it.
 *
 * `bookings.serviceId` is `notNull` with no foreign key backing it, so a
 * random id stands in for one — nothing under test reads the service.
 */

registerForTest(schedulingModule);
const section = allAccountSections().find((s) => s.id === "booking");
if (!section) throw new Error("booking section did not register");

beforeAll(async () => {
  await runModuleMigrations(
    `${import.meta.dir}/../drizzle`,
    "__drizzle_migrations_scheduling",
  );
});

async function makeContact(organizationId: string, email: string) {
  const [row] = await db
    .insert(schema.contacts)
    .values({ organizationId, name: email, email, kind: "person" })
    .returning();
  if (!row) throw new Error("contact insert returned no row");
  return row;
}

async function makeBooking(
  organizationId: string,
  over: Partial<typeof bookings.$inferInsert> = {},
) {
  const [row] = await db
    .insert(bookings)
    .values({
      organizationId,
      serviceId: crypto.randomUUID(),
      startsAt: new Date("2026-01-01T09:00:00Z"),
      endsAt: new Date("2026-01-01T09:30:00Z"),
      customerName: "Test Customer",
      status: "confirmed",
      ...over,
    })
    .returning();
  if (!row) throw new Error("booking insert returned no row");
  return row;
}

const orgIds = new Set<string>();

/**
 * A real, empty organization for one test.
 *
 * It used to be a bare `crypto.randomUUID()`, because nothing enforced that
 * an organization id belonged to an organization. Since 2026-09-27
 * `scheduling.bookings` and `contacts` both carry a foreign key to it, and an
 * id nobody owns is the orphan that change exists to make impossible.
 */
async function track(id = crypto.randomUUID()): Promise<string> {
  await makeOrganization(id);
  orgIds.add(id);
  return id;
}

// Removing the organization removes its bookings and contacts with it, so
// there is no table list here to fall out of step with the schema.
afterAll(async () => {
  await dropOrganization(...orgIds);
});

test("a customer with a booking sees the section, one without does not", async () => {
  const org = await track();
  const booked = await makeContact(org, `booked-${org}@example.test`);
  const never = await makeContact(org, `never-${org}@example.test`);
  await makeBooking(org, { contactId: booked.id });

  expect(await section.hasAny(org, booked.id)).toBe(true);
  expect(await section.hasAny(org, never.id)).toBe(false);
});

test("one business's customer cannot see another's appointments", async () => {
  const orgA = await track();
  const orgB = await track();
  const contact = await makeContact(orgA, `cross-${orgA}@example.test`);
  await makeBooking(orgA, { contactId: contact.id });

  expect(await section.hasAny(orgB, contact.id)).toBe(false);
});

test("figures split upcoming from past, cancelled does not count as upcoming", async () => {
  const org = await track();
  const contact = await makeContact(org, `appointments-${org}@example.test`);
  const future = new Date(Date.now() + 7 * 24 * 3600_000);
  const past = new Date(Date.now() - 7 * 24 * 3600_000);

  await makeBooking(org, {
    contactId: contact.id,
    startsAt: future,
    endsAt: future,
  });
  await makeBooking(org, {
    contactId: contact.id,
    startsAt: future,
    endsAt: future,
    status: "cancelled",
  });
  await makeBooking(org, {
    contactId: contact.id,
    startsAt: past,
    endsAt: past,
  });

  const figures = await section.load(org, contact.id);
  expect(figures.find((f) => f.label === "Upcoming")?.value).toBe(1);
  expect(figures.find((f) => f.label === "Past")?.value).toBe(2);
});

test("href prefers the soonest upcoming booking's manage link", async () => {
  const org = await track();
  const contact = await makeContact(org, `manage-${org}@example.test`);
  const soon = new Date(Date.now() + 2 * 24 * 3600_000);
  const later = new Date(Date.now() + 20 * 24 * 3600_000);

  await makeBooking(org, {
    contactId: contact.id,
    startsAt: later,
    endsAt: later,
    manageToken: "later-token",
  });
  await makeBooking(org, {
    contactId: contact.id,
    startsAt: soon,
    endsAt: soon,
    manageToken: "soon-token",
  });

  const real = process.env.SENTRELLO_BASE_URL;
  process.env.SENTRELLO_BASE_URL = "https://instance.example.test";
  const href = await section.href?.(org, contact.id);
  process.env.SENTRELLO_BASE_URL = real;

  expect(href).toBe("https://instance.example.test/booking/manage/soon-token");
});

test("href falls back to the most recent booking once nothing is upcoming", async () => {
  const org = await track();
  const contact = await makeContact(org, `past-only-${org}@example.test`);
  const older = new Date(Date.now() - 30 * 24 * 3600_000);
  const newer = new Date(Date.now() - 2 * 24 * 3600_000);

  await makeBooking(org, {
    contactId: contact.id,
    startsAt: older,
    endsAt: older,
    manageToken: "older-token",
  });
  await makeBooking(org, {
    contactId: contact.id,
    startsAt: newer,
    endsAt: newer,
    manageToken: "newer-token",
  });

  const real = process.env.SENTRELLO_BASE_URL;
  process.env.SENTRELLO_BASE_URL = "https://instance.example.test";
  const href = await section.href?.(org, contact.id);
  process.env.SENTRELLO_BASE_URL = real;

  expect(href).toBe("https://instance.example.test/booking/manage/newer-token");
});

test("upsertContact reuses one contact by email and mints one token", async () => {
  const org = await track();
  const email = `repeat-${org}@example.test`;

  const { id: idA } = await upsertContact(
    org,
    "Repeat Customer",
    email,
    "555-0100",
  );
  const { id: idB } = await upsertContact(
    org,
    "Repeat Customer",
    email,
    "555-0100",
  );
  expect(idA).toBe(idB);

  const rows = await db
    .select()
    .from(schema.contacts)
    .where(
      and(
        eq(schema.contacts.organizationId, org),
        eq(schema.contacts.email, email),
      ),
    );
  expect(rows.length).toBe(1);
  expect(rows[0]?.portalToken).toBeTruthy();
});

test("backfill links a legacy booking to an existing contact, without duplicating it", async () => {
  const org = await track();
  const email = `legacy-known-${org}@example.test`;
  const existing = await makeContact(org, email);
  const orphan = await makeBooking(org, {
    customerEmail: email,
    customerName: "Legacy Customer",
    contactId: null,
  });

  const result = await backfillBookingAccountLinks();
  expect(result.linked).toBeGreaterThan(0);

  const [updated] = await db
    .select()
    .from(bookings)
    .where(eq(bookings.id, orphan.id));
  expect(updated?.contactId).toBe(existing.id);

  const rows = await db
    .select()
    .from(schema.contacts)
    .where(
      and(
        eq(schema.contacts.organizationId, org),
        eq(schema.contacts.email, email),
      ),
    );
  expect(rows.length).toBe(1);
  expect(rows[0]?.portalToken).toBeTruthy();
});

test("backfill makes a contact for a legacy booking that never had one", async () => {
  const org = await track();
  const email = `legacy-new-${org}@example.test`;
  const orphan = await makeBooking(org, {
    customerEmail: email,
    customerName: "New Legacy Customer",
    contactId: null,
  });

  await backfillBookingAccountLinks();

  const [updated] = await db
    .select()
    .from(bookings)
    .where(eq(bookings.id, orphan.id));
  expect(updated?.contactId).toBeTruthy();

  const rows = await db
    .select()
    .from(schema.contacts)
    .where(
      and(
        eq(schema.contacts.organizationId, org),
        eq(schema.contacts.email, email),
      ),
    );
  expect(rows.length).toBe(1);
  expect(rows[0]?.id).toBe(updated?.contactId as string);
  expect(rows[0]?.portalToken).toBeTruthy();

  expect(await section.hasAny(org, rows[0]?.id as string)).toBe(true);
});

test("backfill mints a token for a contact already linked before this shipped", async () => {
  const org = await track();
  const contact = await makeContact(org, `already-linked-${org}@example.test`);
  await makeBooking(org, { contactId: contact.id });
  expect(contact.portalToken).toBeNull();

  const result = await backfillBookingAccountLinks();
  expect(result.tokened).toBeGreaterThan(0);

  const [row] = await db
    .select()
    .from(schema.contacts)
    .where(eq(schema.contacts.id, contact.id));
  expect(row?.portalToken).toBeTruthy();
});

test("accountUrlFor points a customer at their own token, and nobody else's", async () => {
  const org = await track();
  const { id: a } = await upsertContact(org, "A", `a-${org}@example.test`);
  const { id: b } = await upsertContact(org, "B", `b-${org}@example.test`);

  const real = process.env.SENTRELLO_BASE_URL;
  process.env.SENTRELLO_BASE_URL = "https://instance.example.test";
  const urlA = await accountUrlFor(org, a);
  const urlB = await accountUrlFor(org, b);
  process.env.SENTRELLO_BASE_URL = real;

  const [contactA] = await db
    .select()
    .from(schema.contacts)
    .where(eq(schema.contacts.id, a));
  const [contactB] = await db
    .select()
    .from(schema.contacts)
    .where(eq(schema.contacts.id, b));

  expect(urlA).toBe(
    `https://instance.example.test/account/${contactA?.portalToken}`,
  );
  expect(urlB).toBe(
    `https://instance.example.test/account/${contactB?.portalToken}`,
  );
  expect(urlA).not.toBe(urlB);
});

test("no contact means no link, not a broken one", async () => {
  const org = await track();
  expect(await accountUrlFor(org, null)).toBeNull();
});

test("no base URL configured means no link either", async () => {
  const org = await track();
  const { id: contactId } = await upsertContact(
    org,
    "C",
    `c-${org}@example.test`,
  );
  const real = process.env.SENTRELLO_BASE_URL;
  Reflect.deleteProperty(process.env, "SENTRELLO_BASE_URL");
  const url = await accountUrlFor(org, contactId);
  if (real !== undefined) process.env.SENTRELLO_BASE_URL = real;
  expect(url).toBeNull();
});

/**
 * Whose address is this?
 *
 * A booking matched the contact book on the primary column with `=`, so a
 * customer who booked from their second address became a second contact, and
 * one whose two records had been merged — which moves the folded-in address
 * into the list beside the primary — stopped being recognised at all.
 */
async function makeMerged(
  organizationId: string,
  primary: string,
  secondary: string,
) {
  const [row] = await db
    .insert(schema.contacts)
    .values({
      organizationId,
      name: "Two Addresses",
      email: primary,
      emails: [{ label: "merged", value: secondary }],
      kind: "person",
    })
    .returning();
  if (!row) throw new Error("contact insert returned no row");
  return row;
}

test("a booking from a merged-away address reaches the contact that kept it", async () => {
  const org = await track();
  const kept = await makeMerged(
    org,
    `kept-${org}@example.test`,
    `folded-${org}@example.test`,
  );

  expect(
    (await upsertContact(org, "Two Addresses", `folded-${org}@example.test`))
      .id,
  ).toBe(kept.id);

  const rows = await db
    .select()
    .from(schema.contacts)
    .where(eq(schema.contacts.organizationId, org));
  expect(rows.length).toBe(1);
});

test("a booking address given in capitals is the same address", async () => {
  const org = await track();
  const kept = await makeMerged(
    org,
    `Shouty-${org}@Example.Test`,
    `spare-${org}@example.test`,
  );

  expect(
    (await upsertContact(org, "Two Addresses", `shouty-${org}@example.test`))
      .id,
  ).toBe(kept.id);
  expect(
    (await upsertContact(org, "Two Addresses", `SPARE-${org}@EXAMPLE.TEST`)).id,
  ).toBe(kept.id);

  const rows = await db
    .select()
    .from(schema.contacts)
    .where(eq(schema.contacts.organizationId, org));
  expect(rows.length).toBe(1);
});

test("a booking never files itself against another business's contact", async () => {
  const theirs = await track();
  const ours = await track();
  const shared = `crossed-${theirs}@example.test`;
  await makeMerged(theirs, shared, `crossed-second-${theirs}@example.test`);

  const { id: made } = await upsertContact(
    ours,
    "Somebody Else",
    `crossed-second-${theirs}@example.test`,
  );
  const [row] = await db
    .select()
    .from(schema.contacts)
    .where(eq(schema.contacts.id, made));
  expect(row?.organizationId).toBe(ours);
});

/**
 * Whether the contact was created here, which decides who may be shown a portal
 * link.
 *
 * A booking is made by typing a name and an email address and nothing proves the
 * typist owns either, so an address that already belongs to a customer must never
 * hand their portal token to whoever typed it. A contact this call created has no
 * history to disclose, and that is the only case where the confirmation email
 * carries an account link.
 *
 * So the flag is the whole security property, and it is asserted both ways: the
 * first call creates, and a second call with the same address — however it is
 * cased — finds the one already there.
 */
test("upsertContact says whether it created the contact or found one", async () => {
  const org = await track();
  const email = `created-flag-${org}@example.test`;

  const first = await upsertContact(org, "New Person", email);
  expect(first.created).toBe(true);

  const again = await upsertContact(org, "Somebody Typing It", email);
  expect(again.created).toBe(false);
  expect(again.id).toBe(first.id);

  // And the folding the rest of this file is about does not reopen it.
  const shouted = await upsertContact(org, "Shouty", email.toUpperCase());
  expect(shouted.created).toBe(false);
  expect(shouted.id).toBe(first.id);
});
