import { afterAll, beforeAll, expect, test } from "bun:test";
import { db, eq, schema } from "@sentrello/db";
import { runModuleMigrations } from "@sentrello/db/module-migrations";
import { dropOrganization, makeOrganization } from "@sentrello/db/testing";
import { shopSettings } from "./schema";
import { shopOrders } from "./schema-sales";
import { settingsFor } from "./settings";

/**
 * A shop trades in the business's currency until it has one of its own.
 *
 * The settings row is made the first time anything asks, which on a new
 * instance is before the business has said what it trades in. The row froze
 * dollars, the business then chose Canadian ones, and the till priced a
 * Montreal counter in "US$".
 */

const suffix = crypto.randomUUID().slice(0, 8);
const early = `shop-early-${suffix}`;
const sold = `shop-sold-${suffix}`;
const practised = `shop-practised-${suffix}`;
const chosen = `shop-chosen-${suffix}`;
const all = [early, sold, practised, chosen];

const trade = (orgId: string, baseCurrency: string) =>
  db
    .update(schema.organizations)
    .set({ baseCurrency })
    .where(eq(schema.organizations.id, orgId));

const order = (orgId: string, rehearsal: boolean) =>
  db.insert(shopOrders).values({
    organizationId: orgId,
    number: `C-${suffix}-${rehearsal ? "r" : "s"}`,
    token: crypto.randomUUID(),
    currency: "USD",
    subtotalCents: 1000,
    totalCents: 1000,
    status: "paid",
    email: "buyer@example.test",
    rehearsal,
  });

beforeAll(async () => {
  await runModuleMigrations(
    `${import.meta.dir}/../drizzle`,
    "__drizzle_migrations_mod_shop",
  );
  for (const id of all) {
    await makeOrganization(id);
    await trade(id, "USD");
    // The first read, before the business has chosen: the row begins in USD.
    expect((await settingsFor(id)).currency).toBe("USD");
  }
});

afterAll(async () => {
  await dropOrganization(...all);
});

test("a shop made before the business chose its currency follows the choice", async () => {
  await trade(early, "CAD");
  expect((await settingsFor(early)).currency).toBe("CAD");
  // And stored, for the readers that join the row rather than ask for it.
  const [row] = await db
    .select()
    .from(shopSettings)
    .where(eq(shopSettings.organizationId, early));
  expect(row).toMatchObject({ currency: "CAD", currencyChosen: false });
});

test("a shop that has sold keeps the currency it sold in", async () => {
  await order(sold, false);
  await trade(sold, "CAD");
  expect(await settingsFor(sold)).toMatchObject({
    currency: "USD",
    currencyChosen: true,
  });
});

test("a rehearsal on the till is not a sale", async () => {
  await order(practised, true);
  await trade(practised, "CAD");
  expect((await settingsFor(practised)).currency).toBe("CAD");
});

test("a currency chosen for the shop is kept, whatever the books are in", async () => {
  await db
    .update(shopSettings)
    .set({ currency: "EUR", currencyChosen: true })
    .where(eq(shopSettings.organizationId, chosen));
  await trade(chosen, "CAD");
  expect((await settingsFor(chosen)).currency).toBe("EUR");
});
