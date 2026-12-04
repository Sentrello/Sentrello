import { afterAll, beforeAll, expect, test } from "bun:test";
import { db, eq, schema } from "@sentrello/db";
import { runModuleMigrations } from "@sentrello/db/module-migrations";
import { dropOrganization, makeOrganization } from "@sentrello/db/testing";
import { personalDataSources, registerForTest } from "@sentrello/module-sdk";
import subscriptions from "./index";
import { cardsOnFile } from "./schema";

/**
 * A saved card is found by whoever the person is, however their address was
 * typed.
 *
 * The lookup compared the stored address with the lowercased one asked for,
 * so a contact saved as `Ana@Example.test` held a card that an export did
 * not list and an erasure did not delete, and the business could still
 * charge it. The extra addresses on the record were not asked at all.
 */
const suffix = crypto.randomUUID().slice(0, 8);
const orgId = `subs-pd-${suffix}`;
registerForTest(subscriptions);

beforeAll(async () => {
  await runModuleMigrations(
    `${import.meta.dir}/../drizzle`,
    "__drizzle_migrations_subscriptions",
  );
  await makeOrganization(orgId);
});

afterAll(async () => {
  await db.delete(cardsOnFile).where(eq(cardsOnFile.organizationId, orgId));
  await dropOrganization(orgId);
});

test("a card is found by any case of the address, and by a second one", async () => {
  const source = personalDataSources().find((s) => s.id === "subscriptions");
  if (!source?.erase) throw new Error("no subscriptions source");

  const people = await db
    .insert(schema.contacts)
    .values([
      {
        organizationId: orgId,
        name: "Ana",
        email: `Ana-${suffix}@Example.test`,
      },
      {
        organizationId: orgId,
        name: "Bo",
        email: `bo-work-${suffix}@example.test`,
        emails: [{ value: `bo-${suffix}@example.test`, label: "home" }],
      },
    ])
    .returning({ id: schema.contacts.id });
  for (const [i, person] of people.entries()) {
    await db.insert(cardsOnFile).values({
      organizationId: orgId,
      contactId: person.id,
      provider: "stripe",
      mode: "test",
      customerRef: `cus_${suffix}_${i}`,
      methodRef: `pm_${suffix}_${i}`,
      consentedAt: new Date(),
    });
  }

  const listed = await source.export(orgId, {
    email: `ana-${suffix}@example.test`,
  });
  expect(listed).toHaveLength(1);

  await source.erase(orgId, { email: `bo-${suffix}@example.test` });
  const left = await db
    .select()
    .from(cardsOnFile)
    .where(eq(cardsOnFile.organizationId, orgId));
  expect(left).toHaveLength(1);
});
