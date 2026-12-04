import { afterAll, beforeAll, expect, test } from "bun:test";
import { db, eq, schema } from "@sentrello/db";
import { runModuleMigrations } from "@sentrello/db/module-migrations";
import { dropOrganization, makeOrganization } from "@sentrello/db/testing";
import { allAccountSections, registerForTest } from "@sentrello/module-sdk";
import newsletterModule from "./index";
import {
  campaignMessages,
  campaigns,
  lists,
  subscribers,
  subscriptions,
} from "./schema";

/**
 * Newsletter's slice of the customer's own account page.
 *
 * The section every other one differs from: the rest are things the customer
 * bought, this is the thing the business sends them unasked. What matters is
 * who sees it at all — absence is the only answer that discloses nothing —
 * and that the link goes to the same preference page the unsubscribe footer
 * uses rather than a second screen that would have to agree with it.
 */

registerForTest(newsletterModule);
const section = allAccountSections().find((s) => s.id === "newsletter");
if (!section) throw new Error("newsletter section did not register");

const orgId = `news-account-${crypto.randomUUID().slice(0, 8)}`;
let contactId = "";
let strangerId = "";
let subscriberId = "";
let listId = "";

beforeAll(async () => {
  await runModuleMigrations(
    `${import.meta.dir}/../drizzle`,
    "__drizzle_migrations_newsletter",
  );
  process.env.SENTRELLO_BASE_URL ??= "http://localhost:3000";
  // Contacts, lists and subscribers all point at an organization now.
  await makeOrganization(orgId);

  const [contact] = await db
    .insert(schema.contacts)
    .values({
      organizationId: orgId,
      name: "Rosa Pike",
      email: "rosa@reader.test",
      kind: "person",
    })
    .returning();
  const [stranger] = await db
    .insert(schema.contacts)
    .values({
      organizationId: orgId,
      name: "Never Written To",
      email: "quiet@reader.test",
      kind: "person",
    })
    .returning();
  if (!contact || !stranger) throw new Error("contact insert returned no row");
  contactId = contact.id;
  strangerId = stranger.id;

  const [list] = await db
    .insert(lists)
    .values({
      organizationId: orgId,
      name: "The Wash Club letter",
      publicKey: crypto.randomUUID().replace(/-/g, ""),
    })
    .returning();
  if (!list) throw new Error("list insert returned no row");
  listId = list.id;

  const [subscriber] = await db
    .insert(subscribers)
    .values({
      organizationId: orgId,
      email: "rosa@reader.test",
      name: "Rosa Pike",
      contactId,
      token: crypto.randomUUID().replace(/-/g, ""),
    })
    .returning();
  if (!subscriber) throw new Error("subscriber insert returned no row");
  subscriberId = subscriber.id;

  await db.insert(subscriptions).values({
    organizationId: orgId,
    subscriberId,
    listId,
    status: "confirmed",
  });
});

// Six deletes in the right order became one: the organization owns all of it.
afterAll(async () => {
  await dropOrganization(orgId);
});

test("a customer who has never been written to has no section at all", async () => {
  expect(await section.hasAny(orgId, strangerId)).toBe(false);
});

test("a subscriber sees which lists they are on, and the one they are on by name", async () => {
  expect(await section.hasAny(orgId, contactId)).toBe(true);

  const figures = await section.load(orgId, contactId);
  const by = (label: string) => figures.find((f) => f.label === label)?.value;
  expect(by("Lists you are on")).toBe(1);
  // The name, not just the count: "1" is a fact, "The Wash Club letter" is
  // what the reader wanted to know.
  expect(by("Which")).toBe("The Wash Club letter");
});

test("the link is the preference page the unsubscribe footer already uses", async () => {
  const [row] = await db
    .select({ token: subscribers.token })
    .from(subscribers)
    .where(eq(subscribers.id, subscriberId));
  const href = await section.href?.(orgId, contactId);
  // The base address, not a literal: Bun shares process.env across the whole
  // suite, and another file may have set it first.
  expect(href).toBe(
    `${process.env.SENTRELLO_BASE_URL}/newsletter/unsubscribe/${row?.token}`,
  );
});

test("unsubscribing from everything keeps the section, so they can come back", async () => {
  await db
    .update(subscriptions)
    .set({ status: "unsubscribed" })
    .where(eq(subscriptions.subscriberId, subscriberId));

  expect(await section.hasAny(orgId, contactId)).toBe(true);
  const figures = await section.load(orgId, contactId);
  expect(figures.find((f) => f.label === "Lists you are on")?.value).toBe(0);

  await db
    .update(subscriptions)
    .set({ status: "confirmed" })
    .where(eq(subscriptions.subscriberId, subscriberId));
});

test("a blocklisted subscriber is told their mail is bouncing", async () => {
  await db
    .update(subscribers)
    .set({ status: "blocklisted" })
    .where(eq(subscribers.id, subscriberId));

  const figures = await section.load(orgId, contactId);
  const delivery = figures.find((f) => f.label === "Delivery");
  expect(delivery?.value).toContain("bounced");
  expect(delivery?.tone).toBe("bad");

  await db
    .update(subscribers)
    .set({ status: "enabled" })
    .where(eq(subscribers.id, subscriberId));
});

test("another business's subscriber is not this business's customer", async () => {
  const other = `news-other-${crypto.randomUUID().slice(0, 8)}`;
  // The same contact id, a different organization: the section must answer on
  // both, because one of them is a copied id and the other is the real one.
  expect(await section.hasAny(other, contactId)).toBe(false);
});
