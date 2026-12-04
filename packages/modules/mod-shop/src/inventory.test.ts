import { afterAll, beforeAll, expect, test } from "bun:test";
import { auth } from "@sentrello/auth";
import { signUpAsOwner } from "@sentrello/auth/testing";
import { and, db, eq, schema } from "@sentrello/db";
import { runModuleMigrations } from "@sentrello/db/module-migrations";
import { registerForTest } from "@sentrello/module-sdk";
import shopModule from "./index";
import {
  allocate,
  defaultWarehouse,
  freeToSell,
  release,
  setStock,
  shipAllocated,
  stockRow,
} from "./inventory";
import { shopProducts, shopVariants } from "./schema";
import {
  shopAllocations,
  shopStock,
  shopStockLayers,
  shopStockMoves,
  shopWarehouses,
} from "./schema-inventory";

/**
 * Stock in more than one place.
 *
 * The rule this file exists for: **two people buying the last one cannot both
 * win.** Everything else here is about the distinction the old single number
 * could not make — what is on the shelf against what is already spoken for.
 */

const suffix = crypto.randomUUID().slice(0, 8);
const email = `inv-${suffix}@example.test`;

let orgId: string;
let variantId: string;
let mainId: string;
let sessionCookie: string;
const app = registerForTest(shopModule);

beforeAll(async () => {
  await runModuleMigrations(
    `${import.meta.dir}/../drizzle`,
    "__drizzle_migrations_mod_shop",
  );

  const signUp = await signUpAsOwner({
    email,
    password: "correct-horse-battery-staple",
    name: "Owner",
  });
  const cookie = signUp.headers.get("set-cookie");
  if (!cookie) throw new Error("sign-up returned no session cookie");
  sessionCookie = cookie;
  const headers = new Headers({ cookie, "content-type": "application/json" });

  const org = await auth.api.createOrganization({
    body: { name: `Inv ${suffix}`, slug: `inv-${suffix}` },
    headers,
  });
  if (!org) throw new Error("could not create organization");
  orgId = org.id;

  const [product] = await db
    .insert(shopProducts)
    .values({ organizationId: orgId, name: "Mug", slug: `mug-${suffix}` })
    .returning();
  if (!product) throw new Error("no product");
  const [variant] = await db
    .insert(shopVariants)
    .values({ organizationId: orgId, productId: product.id, priceCents: 1200 })
    .returning();
  if (!variant) throw new Error("no variant");
  variantId = variant.id;

  mainId = await defaultWarehouse(orgId);
});

afterAll(async () => {
  const rows = await db
    .select({ id: shopStock.id })
    .from(shopStock)
    .where(eq(shopStock.organizationId, orgId));
  for (const row of rows) {
    await db.delete(shopStockMoves).where(eq(shopStockMoves.stockId, row.id));
    await db.delete(shopAllocations).where(eq(shopAllocations.stockId, row.id));
  }
  await db.delete(shopStock).where(eq(shopStock.organizationId, orgId));
  await db
    .delete(shopWarehouses)
    .where(eq(shopWarehouses.organizationId, orgId));
  await db.delete(shopVariants).where(eq(shopVariants.organizationId, orgId));
  await db.delete(shopProducts).where(eq(shopProducts.organizationId, orgId));
  await db.delete(schema.member).where(eq(schema.member.organizationId, orgId));
  await db
    .delete(schema.organizations)
    .where(eq(schema.organizations.id, orgId));
  const [u] = await db
    .select({ id: schema.user.id })
    .from(schema.user)
    .where(eq(schema.user.email, email));
  if (u) {
    await db.delete(schema.session).where(eq(schema.session.userId, u.id));
    await db.delete(schema.account).where(eq(schema.account.userId, u.id));
    await db.delete(schema.user).where(eq(schema.user.id, u.id));
  }
});

/** Order lines are real rows elsewhere, so their ids are real uuids here. */
const line = () => crypto.randomUUID();

/** Puts the shelf back to a known state between tests. */
async function shelf(quantity: number) {
  const id = await stockRow(orgId, variantId, mainId);
  await db.delete(shopAllocations).where(eq(shopAllocations.stockId, id));
  await db
    .update(shopStock)
    .set({ quantity, allocated: 0 })
    .where(eq(shopStock.id, id));
  return id;
}

test("a shop is given one place to keep things", async () => {
  // Asked twice, because the second caller must not create a second one.
  expect(await defaultWarehouse(orgId)).toBe(mainId);
});

test("allocating leaves the goods on the shelf and marks them spoken for", async () => {
  const id = await shelf(5);
  expect(await allocate(orgId, line(), variantId, 3)).toBe(true);

  const [row] = await db.select().from(shopStock).where(eq(shopStock.id, id));
  // Five are still there. A business counting this afternoon finds five.
  expect(row?.quantity).toBe(5);
  expect(row?.allocated).toBe(3);

  const seen = await freeToSell(variantId);
  expect(seen).toEqual({
    tracked: true,
    onHand: 5,
    allocated: 3,
    available: 2,
  });
});

test("a variant nobody has counted is unlimited, not sold out", async () => {
  // The old column said this with a null, and losing the distinction would
  // have turned every uncounted product in every existing shop into "sold
  // out" the moment this shipped.
  const [other] = await db
    .insert(shopVariants)
    .values({
      organizationId: orgId,
      productId: (
        await db
          .select({ id: shopProducts.id })
          .from(shopProducts)
          .where(eq(shopProducts.organizationId, orgId))
          .limit(1)
      )[0]?.id as string,
      priceCents: 500,
    })
    .returning();
  if (!other) throw new Error("no variant");

  expect((await freeToSell(other.id)).tracked).toBe(false);
  expect(await allocate(orgId, line(), other.id, 99)).toBe(true);
});

test("more than is free is refused, and nothing is half-taken", async () => {
  const id = await shelf(2);
  const held = line();
  expect(await allocate(orgId, held, variantId, 3)).toBe(false);

  const [row] = await db.select().from(shopStock).where(eq(shopStock.id, id));
  expect(row?.allocated).toBe(0);
  const rows = await db
    .select()
    .from(shopAllocations)
    .where(eq(shopAllocations.orderLineId, held));
  expect(rows).toHaveLength(0);
});

test("eight people, three on the shelf: three win and no more", async () => {
  /*
   * Eight at once rather than two, because two rarely overlap in one process
   * and a race that does not race proves nothing. The assertion that matters
   * is not how many succeeded — it is that the shelf never promises more than
   * it holds. Remove the condition from the UPDATE and `allocated` climbs past
   * `quantity`, which is the shop selling stock it does not have.
   */
  const id = await shelf(3);
  const results = await Promise.all(
    Array.from({ length: 8 }, () => allocate(orgId, line(), variantId, 1)),
  );

  const [row] = await db.select().from(shopStock).where(eq(shopStock.id, id));
  expect(row?.allocated).toBeLessThanOrEqual(row?.quantity ?? 0);
  expect(row?.allocated).toBe(results.filter(Boolean).length);
  expect(results.filter(Boolean).length).toBeLessThanOrEqual(3);
  expect((await freeToSell(variantId)).available).toBeGreaterThanOrEqual(0);
});

test("a cancelled order gives its claim back", async () => {
  await shelf(4);
  const cancelled = line();
  await allocate(orgId, cancelled, variantId, 4);
  expect((await freeToSell(variantId)).available).toBe(0);

  await release(cancelled);
  expect((await freeToSell(variantId)).available).toBe(4);
});

test("packing the parcel is when the count changes", async () => {
  const id = await shelf(6);
  const packed = line();
  await allocate(orgId, packed, variantId, 2);
  await shipAllocated(orgId, packed, "order-99");

  const [row] = await db.select().from(shopStock).where(eq(shopStock.id, id));
  expect(row?.quantity).toBe(4);
  expect(row?.allocated).toBe(0);

  const [move] = await db
    .select()
    .from(shopStockMoves)
    .where(
      and(
        eq(shopStockMoves.stockId, id),
        eq(shopStockMoves.reason, "fulfilment"),
      ),
    );
  // The Inventory module needs the history, and history cannot be worked out
  // from a number afterwards.
  expect(move?.delta).toBe(-2);
  expect(move?.reference).toBe("order-99");
});

test("stock somewhere that does not sell is not for sale", async () => {
  await shelf(3);
  const [store] = await db
    .insert(shopWarehouses)
    .values({
      organizationId: orgId,
      name: "Repairs",
      slug: `repairs-${suffix}`,
      sellable: false,
    })
    .returning();
  if (!store) throw new Error("no warehouse");

  await setStock({
    orgId,
    variantId,
    warehouseId: store.id,
    quantity: 100,
    reason: "receipt",
  });

  // A hundred mugs in for repair are not a hundred mugs for sale. The old
  // single number on the variant could not say this at all.
  expect((await freeToSell(variantId)).onHand).toBe(3);
  expect(await allocate(orgId, line(), variantId, 10)).toBe(false);
});

test("a stocktake records the difference, not the new number", async () => {
  const id = await shelf(7);
  await setStock({
    orgId,
    variantId,
    warehouseId: mainId,
    quantity: 5,
    reason: "correction",
    note: "two broken",
  });

  const [row] = await db.select().from(shopStock).where(eq(shopStock.id, id));
  expect(row?.quantity).toBe(5);

  const moves = await db
    .select()
    .from(shopStockMoves)
    .where(
      and(
        eq(shopStockMoves.stockId, id),
        eq(shopStockMoves.reason, "correction"),
      ),
    );
  // "Set to 5" explains nothing later. "Two went missing" does.
  expect(moves.at(-1)?.delta).toBe(-2);
  expect(moves.at(-1)?.note).toBe("two broken");
});

/**
 * Two counts at once: each records its difference from the other's.
 *
 * The count being replaced was read before the transaction, so a delivery and
 * a breakage entered together both measured from the same 10: +5 and -5,
 * which sums to nothing, against a shelf that moved. The history stopped
 * adding up to the count.
 */
test("two counts entered together leave a history that adds up to the shelf", async () => {
  const id = await shelf(10);
  const started = await db
    .select({ delta: shopStockMoves.delta })
    .from(shopStockMoves)
    .where(eq(shopStockMoves.stockId, id));
  const before = started.reduce((n, m) => n + m.delta, 0);

  await Promise.all([
    setStock({
      orgId,
      variantId,
      warehouseId: mainId,
      quantity: 15,
      reason: "received",
    }),
    setStock({
      orgId,
      variantId,
      warehouseId: mainId,
      quantity: 5,
      reason: "correction",
    }),
  ]);

  const [row] = await db.select().from(shopStock).where(eq(shopStock.id, id));
  const moves = await db
    .select({ delta: shopStockMoves.delta })
    .from(shopStockMoves)
    .where(eq(shopStockMoves.stockId, id));
  const recorded = moves.reduce((n, m) => n + m.delta, 0) - before;
  expect(recorded).toBe((row?.quantity ?? 0) - 10);
});

/**
 * The screen's end of it. The Inventory module will read the tables directly,
 * so these routes are for the shopkeeper rather than for an integration.
 */
test("a place cannot be removed while it still holds something", async () => {
  /*
   * Uses this file's own organization rather than creating one. An earlier
   * version made its own and cleaned up at the end — so when an assertion
   * failed, the organization survived, and every later run of the *scheduling*
   * suite failed with "this instance holds more than one organization". A test
   * that leaks on failure breaks tests it has never heard of.
   */
  const signIn = await signUpAsOwner({
    email,
    password: "correct-horse-battery-staple",
    name: "Owner",
  }).catch(() => null);
  const cookie = signIn?.headers.get("set-cookie") ?? sessionCookie;
  const headers = new Headers({ cookie, "content-type": "application/json" });
  await auth.api.setActiveOrganization({
    body: { organizationId: orgId },
    headers,
  });

  // Reading the list is what gives a shop its first place, so this is also the
  // assertion that a shop always has one.
  const listed = await app.request("http://localhost/api/shop/warehouses", {
    headers,
  });
  const before = ((await listed.json()) as { warehouses: unknown[] })
    .warehouses;
  expect(before.length).toBeGreaterThanOrEqual(1);

  const made = await app.request("http://localhost/api/shop/warehouses", {
    method: "POST",
    headers,
    body: JSON.stringify({ name: `Market stall ${suffix}` }),
  });
  expect(made.status).toBe(201);
  const stall = ((await made.json()) as { warehouse: { id: string } })
    .warehouse;

  await app.request(`http://localhost/api/shop/warehouses/${stall.id}/stock`, {
    method: "PUT",
    headers,
    body: JSON.stringify({ variantId, quantity: 4 }),
  });

  const refused = await app.request(
    `http://localhost/api/shop/warehouses/${stall.id}`,
    { method: "DELETE", headers },
  );
  // Deleting stock by deleting the shelf it sits on is how a count goes wrong
  // in a way nobody can explain later.
  expect(refused.status).toBe(409);

  await app.request(`http://localhost/api/shop/warehouses/${stall.id}/stock`, {
    method: "PUT",
    headers,
    body: JSON.stringify({ variantId, quantity: 0 }),
  });
  const gone = await app.request(
    `http://localhost/api/shop/warehouses/${stall.id}`,
    { method: "DELETE", headers },
  );
  expect(gone.status).toBe(200);
});

test("the last place cannot be removed at all", async () => {
  const headers = new Headers({
    cookie: sessionCookie,
    "content-type": "application/json",
  });
  await auth.api.setActiveOrganization({
    body: { organizationId: orgId },
    headers,
  });

  /*
   * Empties and removes every other place first, rather than assuming this
   * file's earlier tests left exactly one. A test that depends on the order it
   * runs in is a test that fails for reasons nobody can see.
   */
  const listed = await app.request("http://localhost/api/shop/warehouses", {
    headers,
  });
  const places = ((await listed.json()) as { warehouses: { id: string }[] })
    .warehouses;
  expect(places.length).toBeGreaterThanOrEqual(1);

  for (const place of places.slice(1)) {
    await db
      .update(shopStock)
      .set({ quantity: 0, allocated: 0 })
      .where(eq(shopStock.warehouseId, place.id));
    await app.request(`http://localhost/api/shop/warehouses/${place.id}`, {
      method: "DELETE",
      headers,
    });
  }

  /*
   * And empty the last one as well, or the refusal below could be the stock
   * guard rather than this one — which is exactly what happened first time:
   * removing the last-place check changed nothing, because Main still held
   * something and was refused for that instead.
   */
  await db
    .update(shopStock)
    .set({ quantity: 0, allocated: 0 })
    .where(eq(shopStock.warehouseId, places[0]?.id as string));

  const refused = await app.request(
    `http://localhost/api/shop/warehouses/${places[0]?.id}`,
    { method: "DELETE", headers },
  );
  // A shop with nowhere to keep anything cannot sell anything, and this error
  // is easier to read than the four confusing ones that would follow it.
  expect(refused.status).toBe(409);
  expect(((await refused.json()) as { error: string }).error).toContain(
    "somewhere to keep",
  );
});

/**
 * Deleting a product must not strand what is on the shelf.
 *
 * Stock, its cost layers, its allocations and its movements all hang from the
 * variant rather than from the product, and every screen that reads them joins
 * back through the variant. Delete the product and the variants go with it, so
 * those rows stop being wrong and start being invisible: a count nobody can
 * see, and — because the layers are what the inventory asset is valued at — a
 * figure the books keep carrying for goods the shop no longer sells.
 *
 * Removing a warehouse already answers this properly: it refuses while
 * anything is held there, and clears what it does remove. A product is the
 * other way to strand the same rows, so it answers the same way.
 */
test("a product still holding stock is refused, and deleting an empty one takes its shelves with it", async () => {
  const signIn = await signUpAsOwner({
    email,
    password: "correct-horse-battery-staple",
    name: "Owner",
  }).catch(() => null);
  const cookie = signIn?.headers.get("set-cookie") ?? sessionCookie;
  const headers = new Headers({ cookie, "content-type": "application/json" });
  await auth.api.setActiveOrganization({
    body: { organizationId: orgId },
    headers,
  });

  const [product] = await db
    .insert(shopProducts)
    .values({ organizationId: orgId, name: "Teapot", slug: `teapot-${suffix}` })
    .returning();
  if (!product) throw new Error("no product");
  const [variant] = await db
    .insert(shopVariants)
    .values({ organizationId: orgId, productId: product.id, priceCents: 3400 })
    .returning();
  if (!variant) throw new Error("no variant");

  await setStock({
    orgId,
    variantId: variant.id,
    warehouseId: mainId,
    quantity: 6,
  });
  const shelfId = await stockRow(orgId, variant.id, mainId);

  const refused = await app.request(
    `http://localhost/api/shop/products/${product.id}`,
    { method: "DELETE", headers },
  );
  expect(refused.status).toBe(409);
  expect(((await refused.json()) as { error: string }).error).toContain(
    "stock",
  );

  // Counted down to nothing, it can go — and nothing of it is left behind.
  await setStock({
    orgId,
    variantId: variant.id,
    warehouseId: mainId,
    quantity: 0,
  });
  const gone = await app.request(
    `http://localhost/api/shop/products/${product.id}`,
    { method: "DELETE", headers },
  );
  expect(gone.status).toBe(200);

  for (const left of [
    await db
      .select()
      .from(shopStock)
      .where(eq(shopStock.variantId, variant.id)),
    await db
      .select()
      .from(shopStockLayers)
      .where(eq(shopStockLayers.variantId, variant.id)),
    await db
      .select()
      .from(shopAllocations)
      .where(eq(shopAllocations.stockId, shelfId)),
    await db
      .select()
      .from(shopStockMoves)
      .where(eq(shopStockMoves.stockId, shelfId)),
  ]) {
    expect(left).toHaveLength(0);
  }
});

/**
 * The admin list says what is on the shelf, not nought.
 *
 * `shopVariants.stockQty` stopped being written on 2026-09-05, when stock moved
 * into rows per location, and its own comment said "nothing reads this column
 * now" — which was wrong. Two screens went on reading it: the stock cell on the
 * product's own page and the Stock column on the catalogue list. So every
 * variant created after that migration showed a stock of nought however much of
 * it was there, and the column's comment is the reason nobody looked.
 *
 * Asserted on what the route sends, because that is what the screens were given
 * all along and ignored.
 */
test("a counted variant is sent to the admin list as what may be sold", async () => {
  const mine = new Headers({
    cookie: sessionCookie,
    "content-type": "application/json",
  });
  const made = await app.request("http://localhost/api/shop/products", {
    method: "POST",
    headers: mine,
    body: JSON.stringify({
      name: `Counted ${suffix}`,
      priceCents: 500,
      stockQty: 9,
    }),
  });
  expect(made.status).toBe(201);
  const { variant } = (await made.json()) as { variant: { id: string } };

  const listed = await app.request("http://localhost/api/shop/products", {
    headers: mine,
  });
  const { products } = (await listed.json()) as {
    products: {
      variants: {
        id: string;
        stock: number | null;
        onHand: number | null;
        stockQty: number | null;
      }[];
    }[];
  };
  const row = products
    .flatMap((p) => p.variants)
    .find((v) => v.id === variant.id);

  // What the screens draw now.
  expect(row?.stock).toBe(9);
  expect(row?.onHand).toBe(9);
  // And the column they used to draw, which the write never touches.
  expect(row?.stockQty).toBeNull();
});
