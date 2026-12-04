import { afterAll, beforeAll, expect, test } from "bun:test";
import { db, eq, schema } from "@sentrello/db";
import { runModuleMigrations } from "@sentrello/db/module-migrations";
import { dropOrganization, makeOrganization } from "@sentrello/db/testing";
import { applyCode, runningSale } from "./checkout";
import { shopCategories, shopProductCollections, shopProducts } from "./schema";
import { shopDiscounts } from "./schema-sales";

/**
 * What a discount actually applies to.
 *
 * `applyCode` had no test of its own, and the scope it could not honour was
 * the one that costs money: a discount saved against a collection was stored,
 * shown back on the screen, and then taken off the whole basket, because the
 * check for it was never written. The product scope beside it was honoured,
 * which is exactly what made the omission easy to miss.
 */
const suffix = crypto.randomUUID().slice(0, 8);
const orgId = `discount-scope-${suffix}`;
/*
 * Real rows, not invented ids. `product_collections` was keyed to both
 * `products` and `categories` on 2026-09-28 — it is a pair table, and a pair
 * naming a product nobody has is the orphan those keys exist to forbid.
 */
let collectionId: string;
let inCollection: string;
let outsideIt: string;

const discount = async (
  code: string,
  scope: { productId?: string; collectionId?: string },
) => {
  await db.insert(shopDiscounts).values({
    organizationId: orgId,
    code,
    kind: "percent",
    value: 1000,
    productId: scope.productId ?? null,
    collectionId: scope.collectionId ?? null,
  });
  return code;
};

beforeAll(async () => {
  await runModuleMigrations(
    `${import.meta.dir}/../drizzle`,
    "__drizzle_migrations_mod_shop",
  );
  // `shop.discounts` names an organization and, since 2026-09-27, has to mean
  // one that exists.
  await makeOrganization(orgId);

  const made = await db
    .insert(shopCategories)
    .values({
      organizationId: orgId,
      kind: "collection",
      name: "Summer",
      slug: `summer-${suffix}`,
    })
    .returning();
  collectionId = made[0]?.id ?? "";
  const products = await db
    .insert(shopProducts)
    .values([
      { organizationId: orgId, name: "In it", slug: `in-${suffix}` },
      { organizationId: orgId, name: "Not in it", slug: `out-${suffix}` },
    ])
    .returning();
  inCollection = products[0]?.id ?? "";
  outsideIt = products[1]?.id ?? "";

  await db
    .insert(shopProductCollections)
    .values({ productId: inCollection, collectionId });
});

afterAll(async () => {
  // One call for all of it now. The pair used to be swept by hand here,
  // because nothing tied it to the organization; since 2026-09-28 it goes
  // when the product and the collection do, and they go with the business.
  await dropOrganization(orgId);
});

test("a discount on a collection needs something from it in the basket", async () => {
  const code = await discount(`SUMMER${suffix}`.toUpperCase(), {
    collectionId,
  });

  const applies = await applyCode(orgId, code, 5000, [inCollection]);
  expect(applies).toMatchObject({ code });

  // The whole defect, in one assertion: this basket contains nothing from the
  // collection and used to get the discount anyway.
  const refused = await applyCode(orgId, code, 5000, [outsideIt]);
  expect(refused).toEqual({ refused: "wrong-items" });

  // A mixed basket qualifies — the collection is a reason to shop, not a
  // condition that the rest of the basket has to meet.
  const mixed = await applyCode(orgId, code, 5000, [outsideIt, inCollection]);
  expect(mixed).toMatchObject({ code });

  // And an empty one does not, rather than the query matching everything.
  expect(await applyCode(orgId, code, 5000, [])).toEqual({
    refused: "wrong-items",
  });
});

test("a discount on one product still needs that product", async () => {
  const code = await discount(`ONEOF${suffix}`.toUpperCase(), {
    productId: inCollection,
  });
  expect(await applyCode(orgId, code, 5000, [inCollection])).toMatchObject({
    code,
  });
  expect(await applyCode(orgId, code, 5000, [outsideIt])).toEqual({
    refused: "wrong-items",
  });
});

test("a discount scoped to nothing applies to whatever is there", async () => {
  const code = await discount(`ANY${suffix}`.toUpperCase(), {});
  expect(await applyCode(orgId, code, 5000, [outsideIt])).toMatchObject({
    code,
  });
});

/**
 * The same scope, on the path where nobody types anything.
 *
 * `applyCode` was taught to honour the collection; `runningSale` beside it was
 * not, and it is the one that needs no code at all. "20% off the Summer
 * collection this weekend" came off every basket in the shop — the scope was
 * stored, shown back on the screen, and never read at the till.
 */
test("a sale nobody types still only comes off what it is for", async () => {
  await db.insert(shopDiscounts).values({
    organizationId: orgId,
    code: null,
    kind: "percent",
    value: 1000,
    collectionId,
  });

  expect(await runningSale(orgId, 5000, [inCollection])).toMatchObject({
    code: null,
    value: 1000,
  });

  // The defect, in one assertion: nothing here is in the collection.
  expect(await runningSale(orgId, 5000, [outsideIt])).toBeNull();

  // A mixed basket qualifies, as it does for a code.
  expect(
    await runningSale(orgId, 5000, [outsideIt, inCollection]),
  ).toMatchObject({
    value: 1000,
  });

  // And an empty basket does not, rather than matching everything.
  expect(await runningSale(orgId, 5000, [])).toBeNull();
});

/**
 * A sale runs on the days it says, in the shop's own days.
 *
 * Both ends come from a `type="date"` control, so each is a day somebody picked,
 * stored as midnight UTC because that is how a day is stored. The checks compared
 * those days with `now`, which got both ends wrong and in opposite directions: a
 * sale ending on the 15th stopped at the first second of the 15th, so its last
 * day never happened, and a sale starting on the 10th began at midnight UTC — the
 * evening of the 9th in New York.
 *
 * `dates-are-days.test.ts` could not find it. The columns are honestly named
 * `startsAt` and `endsAt`, and comparing a moment with `now` is right for a
 * moment; what was wrong was the day written into them.
 */
const windowed = async (
  code: string,
  window: { startsAt?: Date | null; endsAt?: Date | null },
) => {
  await db.insert(shopDiscounts).values({
    organizationId: orgId,
    code,
    kind: "percent",
    value: 1000,
    startsAt: window.startsAt ?? null,
    endsAt: window.endsAt ?? null,
  });
  return code;
};

/** A day, the way a `type="date"` control sends one. */
const day = (iso: string) => new Date(`${iso}T00:00:00.000Z`);

test("a code is live on the last day of its window", async () => {
  const code = await windowed(`LAST-${suffix}`.toUpperCase(), {
    startsAt: day("2026-10-10"),
    endsAt: day("2026-10-15"),
  });

  // Late on the final day, which the old arithmetic had already ended.
  const onTheDay = new Date("2026-10-15T18:00:00.000Z");
  expect(await applyCode(orgId, code, 5000, [], onTheDay)).toMatchObject({
    kind: "percent",
  });

  // And the first day, which the old arithmetic allowed only from midnight UTC.
  const firstDay = new Date("2026-10-10T09:00:00.000Z");
  expect(await applyCode(orgId, code, 5000, [], firstDay)).toMatchObject({
    kind: "percent",
  });
});

test("the day after the window is over, and the day before has not started", async () => {
  const code = await windowed(`EDGES-${suffix}`.toUpperCase(), {
    startsAt: day("2026-10-10"),
    endsAt: day("2026-10-15"),
  });
  expect(
    await applyCode(orgId, code, 5000, [], new Date("2026-10-16T00:30:00Z")),
  ).toEqual({ refused: "expired" });
  expect(
    await applyCode(orgId, code, 5000, [], new Date("2026-10-09T23:30:00Z")),
  ).toEqual({ refused: "not-started" });
});

/**
 * And the timezone half, which is the one a receipt shows.
 *
 * A shop in New York, at eight in the evening on the last day of the sale: that
 * instant is already the 16th in UTC, and the shopkeeper is still on the 15th.
 * Comparing in the business's own days is the only way that answer comes out
 * right.
 */
test("the shop's own day decides, not the server's", async () => {
  await db
    .update(schema.organizations)
    .set({ timezone: "America/New_York" })
    .where(eq(schema.organizations.id, orgId));
  const code = await windowed(`ZONE-${suffix}`.toUpperCase(), {
    endsAt: day("2026-10-15"),
  });

  // 2026-10-16T00:30Z is 20:30 on the 15th in New York.
  expect(
    await applyCode(orgId, code, 5000, [], new Date("2026-10-16T00:30:00Z")),
  ).toMatchObject({ kind: "percent" });

  // And the 16th there really is over.
  expect(
    await applyCode(orgId, code, 5000, [], new Date("2026-10-17T04:30:00Z")),
  ).toEqual({ refused: "expired" });

  await db
    .update(schema.organizations)
    .set({ timezone: null })
    .where(eq(schema.organizations.id, orgId));
});
