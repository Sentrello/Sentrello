import { afterAll, beforeAll, expect, test } from "bun:test";
import { db, eq, schema } from "@sentrello/db";
import { runModuleMigrations } from "@sentrello/db/module-migrations";
import { dropOrganization, makeOrganization } from "@sentrello/db/testing";
import type { ModuleContext } from "@sentrello/module-sdk";
import { registerForTest } from "@sentrello/module-sdk";
import { maybeCreateContact } from "./forms";
import newsletter from "./index";
import { upsertSubscriber } from "./lists";
import { newsletterSettings, subscribers } from "./schema";

/**
 * Whose address is this?
 *
 * The newsletter asks it twice — when a new subscriber turns out to be a
 * customer already, and when a list is set to feed the CRM — and both read the
 * primary column alone. So somebody who subscribed from their work address
 * became a second contact beside the one the business already had, and a
 * contact merged last week stopped being recognised entirely, because the
 * merge moves the folded-in address into the list beside the primary.
 */

registerForTest(newsletter);

beforeAll(async () => {
  await runModuleMigrations(
    `${import.meta.dir}/../drizzle`,
    "__drizzle_migrations_newsletter",
  );
});

const orgIds = new Set<string>();

/**
 * A real, empty organization for one test.
 *
 * A bare random id did until 2026-09-27, when `newsletter.settings`,
 * `subscribers` and `contacts` all gained a foreign key to `organizations`.
 */
async function track(id = crypto.randomUUID()): Promise<string> {
  await makeOrganization(id);
  orgIds.add(id);
  return id;
}

afterAll(async () => {
  await dropOrganization(...orgIds);
});

/** A contact as the CRM's merge leaves it: kept row, folded-in address beside. */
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

const entitled = { entitled: () => true } as unknown as ModuleContext;

test("a subscriber signing up from a merged-away address is the contact that kept it", async () => {
  const org = await track();
  const kept = await makeMerged(
    org,
    `kept-${org}@example.test`,
    `folded-${org}@example.test`,
  );

  const person = await upsertSubscriber(
    org,
    { email: `folded-${org}@example.test` },
    "stranger",
  );
  expect(person.contactId).toBe(kept.id);
});

test("a list that feeds the CRM does not mint a second contact for a second address", async () => {
  const org = await track();
  const kept = await makeMerged(
    org,
    `crm-${org}@example.test`,
    `crm-second-${org}@example.test`,
  );

  const found = await maybeCreateContact(
    entitled,
    org,
    [{ createContact: true }],
    `crm-second-${org}@example.test`,
    "Two Addresses",
  );
  expect(found).toBe(kept.id);

  const rows = await db
    .select()
    .from(schema.contacts)
    .where(eq(schema.contacts.organizationId, org));
  expect(rows.length).toBe(1);
});

test("an address given in capitals matches the contact that already exists", async () => {
  const org = await track();
  const kept = await makeMerged(
    org,
    `Case-${org}@Example.Test`,
    `spare-${org}@example.test`,
  );

  // The subscriber half lowercases what it is given; the contact column holds
  // whatever an operator typed. Both sides have to fold, or these do not meet.
  const person = await upsertSubscriber(
    org,
    { email: `case-${org}@example.test` },
    "stranger",
  );
  expect(person.contactId).toBe(kept.id);

  expect(
    await maybeCreateContact(
      entitled,
      org,
      [{ createContact: true }],
      `case-${org}@example.test`,
      null,
    ),
  ).toBe(kept.id);
});

test("another business's contact is never the one a signup is filed against", async () => {
  const theirs = await track();
  const ours = await track();
  const shared = `crossed-${theirs}@example.test`;
  await makeMerged(theirs, shared, `crossed-second-${theirs}@example.test`);

  const person = await upsertSubscriber(ours, { email: shared }, "stranger");
  expect(person.contactId).toBeNull();

  const made = await maybeCreateContact(
    entitled,
    ours,
    [{ createContact: true }],
    `crossed-second-${theirs}@example.test`,
    null,
  );
  const [row] = await db
    .select()
    .from(schema.contacts)
    .where(eq(schema.contacts.id, made as string));
  expect(row?.organizationId).toBe(ours);
});

test("the two reasons for no contact are both reported as no contact", async () => {
  const org = await track();

  // Nothing asked for one, and the CRM is not installed. Both are decisions
  // rather than failures, and both are correctly `null` — what must not join
  // them is a CRM that is present and went wrong, which is why the catch below
  // it in `maybeCreateContact` says so out loud rather than only returning.
  expect(
    await maybeCreateContact(
      entitled,
      org,
      [{ createContact: false }],
      `a-${org}@example.test`,
      null,
    ),
  ).toBe(null);
  expect(
    await maybeCreateContact(
      { entitled: () => false } as unknown as ModuleContext,
      org,
      [{ createContact: true }],
      `b-${org}@example.test`,
      null,
    ),
  ).toBe(null);

  const rows = await db
    .select()
    .from(schema.contacts)
    .where(eq(schema.contacts.organizationId, org));
  expect(rows.length).toBe(0);
});
