import { afterAll, expect, test } from "bun:test";
import { db, sql } from "@sentrello/db";
import { runModuleMigrations } from "@sentrello/db/module-migrations";
import { dropOrganization, makeOrganization } from "@sentrello/db/testing";
import { consumeLayers, openLayer, unitCost } from "./cost-basis";
import { shopProducts, shopVariants } from "./schema";

/**
 * FIFO and a weighted average, over the same rows.
 *
 * The whole point of one layer table is that the choice changes which number
 * comes off it and never how stock is kept. So these two tests buy the same
 * goods at two different prices and sell the same quantity, and the only thing
 * that differs is the answer.
 *
 * **Two bases, not three.** Both are permitted everywhere Sentrello sells — the
 * US under GAAP, the UK, the EU and Canada under IAS 2. LIFO is permitted in
 * the US and prohibited under IAS 2, so a business that chose it and later sold
 * into Canada or the EU would have books it could not use.
 *
 * No session here: these are the arithmetic. The organization is real but
 * empty — `shop.stock_layers` has carried a foreign key to `organizations`
 * since 2026-09-27, and a made-up id is exactly the orphan that closes.
 *
 * The variants are real too, since 2026-09-28: a cost layer now keys to the
 * variant it prices, because a layer for goods that no longer exist prices
 * nothing. Every test below invented a uuid and called it a variant, which is
 * the orphan that key closes — and these tests were how it announced itself.
 */

const orgId = `cost-basis-${crypto.randomUUID().slice(0, 8)}`;

await runModuleMigrations(
  `${import.meta.dir}/../drizzle`,
  "__drizzle_migrations_mod_shop",
);
await makeOrganization(orgId);

/**
 * A real variant to price, with the product it varies.
 *
 * One product for all of them: these tests are about layers on a variant,
 * and what the variant is a variant *of* is not part of the arithmetic.
 */
const [product] = await db
  .insert(shopProducts)
  .values({
    organizationId: orgId,
    name: "Cost basis",
    slug: `cost-basis-${crypto.randomUUID().slice(0, 8)}`,
  })
  .returning();

async function makeVariant(): Promise<string> {
  const [variant] = await db
    .insert(shopVariants)
    .values({
      organizationId: orgId,
      productId: product?.id ?? "",
      priceCents: 0,
    })
    .returning();
  if (!variant) throw new Error("could not create a variant to price");
  return variant.id;
}

/** Two deliveries: ten at 100, then ten at 200. */
async function twoDeliveries(variant: string): Promise<void> {
  await openLayer({
    orgId,
    variantId: variant,
    quantity: 10,
    unitCostCents: 100,
  });
  await openLayer({
    orgId,
    variantId: variant,
    quantity: 10,
    unitCostCents: 200,
  });
}

test("FIFO charges the oldest price first, then the next", async () => {
  const variant = await makeVariant();
  await twoDeliveries(variant);

  // The first ten come off the 100 layer.
  expect(
    await consumeLayers({
      orgId,
      variantId: variant,
      quantity: 10,
      basis: "fifo",
      fallbackUnitCents: 999,
    }),
  ).toBe(1000);

  // The next five have no choice but the 200 layer.
  expect(
    await consumeLayers({
      orgId,
      variantId: variant,
      quantity: 5,
      basis: "fifo",
      fallbackUnitCents: 999,
    }),
  ).toBe(1000);
});

test("a weighted average charges every unit the same", async () => {
  const variant = await makeVariant();
  await twoDeliveries(variant);

  // Twenty units worth 3,000 in total: 150 each.
  expect(
    await consumeLayers({
      orgId,
      variantId: variant,
      quantity: 10,
      basis: "average",
      fallbackUnitCents: 999,
    }),
  ).toBe(1500);
});

/**
 * Selling more than was ever counted in is not an error.
 *
 * A business can sell something it never received on the system. What the
 * layers cover is charged from them; the rest falls back to the standing cost,
 * which is a better answer than pretending the goods were free.
 */
test("more going out than the layers hold falls back rather than failing", async () => {
  const variant = await makeVariant();
  await openLayer({
    orgId,
    variantId: variant,
    quantity: 2,
    unitCostCents: 500,
  });

  // Two at 500 from the layer, three at the standing 700.
  expect(
    await consumeLayers({
      orgId,
      variantId: variant,
      quantity: 5,
      basis: "fifo",
      fallbackUnitCents: 700,
    }),
  ).toBe(2 * 500 + 3 * 700);
});

test("what the next one is worth, which is what a return is valued at", async () => {
  const variant = await makeVariant();
  await twoDeliveries(variant);

  // FIFO: the next one out is the oldest one in.
  expect(
    await unitCost({
      orgId,
      variantId: variant,
      basis: "fifo",
      fallbackUnitCents: 1,
    }),
  ).toBe(100);
  // Average: the value of everything open over the quantity in it.
  expect(
    await unitCost({
      orgId,
      variantId: variant,
      basis: "average",
      fallbackUnitCents: 1,
    }),
  ).toBe(150);
});

test("nothing bought yet falls back to what the business says it costs", async () => {
  expect(
    await unitCost({
      orgId,
      variantId: await makeVariant(),
      basis: "fifo",
      fallbackUnitCents: 425,
    }),
  ).toBe(425);
});

test("a layer is closed, not deleted — the history is the answer", async () => {
  const variant = await makeVariant();
  await openLayer({
    orgId,
    variantId: variant,
    quantity: 4,
    unitCostCents: 300,
  });
  await consumeLayers({
    orgId,
    variantId: variant,
    quantity: 4,
    basis: "fifo",
    fallbackUnitCents: 0,
  });

  const rows = (await db.execute(
    sql`select quantity, remaining from shop.stock_layers where variant_id = ${variant}`,
  )) as unknown as { quantity: number; remaining: number }[];
  expect(rows).toHaveLength(1);
  expect(rows[0]?.quantity).toBe(4);
  expect(rows[0]?.remaining).toBe(0);
});

// The layers used to be swept away by a raw delete at the end of the last
// test, which cleaned up only if that test got that far. Dropping the
// organization takes them, and the organization itself — which the
// leftovers gate counts.
afterAll(async () => {
  await dropOrganization(orgId);
});
