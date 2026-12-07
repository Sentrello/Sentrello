import { afterAll, beforeAll, expect, test } from "bun:test";
import { db, eq, schema } from "@sentrello/db";
import { runModuleMigrations } from "@sentrello/db/module-migrations";
import { dropOrganization, makeOrganization } from "@sentrello/db/testing";
import { shopSettings } from "./schema";
import { settingsFor } from "./settings";

/**
 * A new shop quotes prices the way its own market does.
 *
 * A shop in York started out adding VAT at the checkout, while its own help
 * says UK prices are quoted with the VAT inside. North America quotes before
 * tax; everybody else this sells into quotes after it.
 */

const suffix = crypto.randomUUID().slice(0, 8);
const uk = `shop-gb-${suffix}`;
const us = `shop-us-${suffix}`;
const kept = `shop-kept-${suffix}`;

beforeAll(async () => {
  await runModuleMigrations(
    `${import.meta.dir}/../drizzle`,
    "__drizzle_migrations_mod_shop",
  );
  for (const [id, country] of [
    [uk, "GB"],
    [us, "US"],
    [kept, "GB"],
  ] as const) {
    await makeOrganization(id);
    await db
      .update(schema.organizations)
      .set({ countryCode: country })
      .where(eq(schema.organizations.id, id));
  }
});

afterAll(async () => {
  await dropOrganization(uk, us, kept);
});

test("a new shop outside North America quotes prices with the tax inside", async () => {
  expect((await settingsFor(uk)).pricesIncludeTax).toBe(true);
  expect((await settingsFor(us)).pricesIncludeTax).toBe(false);
});

test("a choice already stored is not replaced", async () => {
  await db
    .insert(shopSettings)
    .values({ organizationId: kept, pricesIncludeTax: false });
  expect((await settingsFor(kept)).pricesIncludeTax).toBe(false);
});
