import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { auth } from "@sentrello/auth";
import { signUpAsOwner } from "@sentrello/auth/testing";
import { db, eq, schema } from "@sentrello/db";
import { runModuleMigrations } from "@sentrello/db/module-migrations";
import { registerForTest, resetRateLimits } from "@sentrello/module-sdk";
import { slugify } from "./catalogue";
import shopModule from "./index";
import { shopProducts, shopVariants } from "./schema";
import { shopStock, shopStockMoves, shopWarehouses } from "./schema-inventory";

/**
 * What is at one place: search, sort and pages, the same machinery Products
 * and Orders already stand on.
 *
 * It used to be every line at the place, every time — a location with a few
 * hundred SKUs sent all of them down, with no way to find one or to see them
 * in a useful order.
 *
 * Sorting is tested alongside the organization filter deliberately, the same
 * as the orders list: an ordering clause is exactly where a scoped query has
 * lost its scope before. This endpoint is the harder case, because the id in
 * the URL is a warehouse rather than the caller's own organization — so what
 * has to be proved is that the *warehouse* is this business's, not merely
 * that its stock rows join to it.
 */

const suffix = crypto.randomUUID().slice(0, 8);
const email = `warehouses-${suffix}@example.test`;
const otherEmail = `warehouses-other-${suffix}@example.test`;

const app = registerForTest(shopModule);

beforeEach(resetRateLimits);

let orgId: string;
let headers: Headers;
let warehouseId: string;

let otherOrgId: string;
let otherWarehouseId: string;

/** One product, one variant, one stock row at this test's warehouse. */
async function addLine(
  name: string,
  sku: string,
  quantity: number,
  allocated = 0,
) {
  const [product] = await db
    .insert(shopProducts)
    .values({ organizationId: orgId, name, slug: slugify(`${name}-${sku}`) })
    .returning();
  if (!product) throw new Error("no product");
  const [variant] = await db
    .insert(shopVariants)
    .values({
      organizationId: orgId,
      productId: product.id,
      sku,
      priceCents: 500,
    })
    .returning();
  if (!variant) throw new Error("no variant");
  await db.insert(shopStock).values({
    organizationId: orgId,
    warehouseId,
    variantId: variant.id,
    quantity,
    allocated,
  });
  return { productId: product.id, variantId: variant.id };
}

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
  const set = signUp.headers.get("set-cookie");
  if (!set) throw new Error("sign-up returned no session cookie");
  headers = new Headers({ cookie: set, "content-type": "application/json" });

  const org = await auth.api.createOrganization({
    body: { name: `Warehouses ${suffix}`, slug: `warehouses-${suffix}` },
    headers,
  });
  if (!org) throw new Error("could not create organization");
  orgId = org.id;
  await auth.api.setActiveOrganization({
    body: { organizationId: orgId },
    headers,
  });

  // Reading the warehouse list is what gives a shop its first place.
  const listed = await app.request("http://localhost/api/shop/warehouses", {
    headers,
  });
  const places = ((await listed.json()) as { warehouses: { id: string }[] })
    .warehouses;
  warehouseId = places[0]?.id as string;

  // Three lines, deliberately out of every ordering this test asks for, so a
  // test reading them back sorted cannot pass by accident of insertion order.
  await addLine(`Mango ${suffix}`, `MNG-${suffix}`, 5, 2);
  await addLine(`Anvil ${suffix}`, `ANV-${suffix}`, 20, 0);
  await addLine(`Zebra ${suffix}`, `ZBR-${suffix}`, 1, 1);

  // A genuine second business, with its own warehouse and its own stock —
  // not a made-up id, because a fixture with nothing behind it proves
  // nothing was ever at risk of leaking.
  const otherSignUp = await signUpAsOwner({
    email: otherEmail,
    password: "correct-horse-battery-staple",
    name: "Other Owner",
  });
  const otherSet = otherSignUp.headers.get("set-cookie");
  if (!otherSet) throw new Error("sign-up returned no session cookie");
  const otherHeaders = new Headers({
    cookie: otherSet,
    "content-type": "application/json",
  });
  const otherOrg = await auth.api.createOrganization({
    body: { name: `Other Warehouses ${suffix}`, slug: `other-wh-${suffix}` },
    headers: otherHeaders,
  });
  if (!otherOrg) throw new Error("could not create the other organization");
  otherOrgId = otherOrg.id;
  await auth.api.setActiveOrganization({
    body: { organizationId: otherOrgId },
    headers: otherHeaders,
  });

  const otherListed = await app.request(
    "http://localhost/api/shop/warehouses",
    { headers: otherHeaders },
  );
  const otherPlaces = (
    (await otherListed.json()) as { warehouses: { id: string }[] }
  ).warehouses;
  otherWarehouseId = otherPlaces[0]?.id as string;

  const [otherProduct] = await db
    .insert(shopProducts)
    .values({
      organizationId: otherOrgId,
      name: "Not yours",
      slug: `not-yours-${suffix}`,
    })
    .returning();
  if (!otherProduct) throw new Error("no product");
  const [otherVariant] = await db
    .insert(shopVariants)
    .values({
      organizationId: otherOrgId,
      productId: otherProduct.id,
      sku: `OTHER-${suffix}`,
      priceCents: 500,
    })
    .returning();
  if (!otherVariant) throw new Error("no variant");
  await db.insert(shopStock).values({
    organizationId: otherOrgId,
    warehouseId: otherWarehouseId,
    variantId: otherVariant.id,
    quantity: 99,
    allocated: 0,
  });
});

afterAll(async () => {
  for (const org of [orgId, otherOrgId]) {
    await db
      .delete(shopStockMoves)
      .where(eq(shopStockMoves.organizationId, org));
    await db.delete(shopStock).where(eq(shopStock.organizationId, org));
    await db.delete(shopVariants).where(eq(shopVariants.organizationId, org));
    await db.delete(shopProducts).where(eq(shopProducts.organizationId, org));
    await db
      .delete(shopWarehouses)
      .where(eq(shopWarehouses.organizationId, org));
    await db.delete(schema.member).where(eq(schema.member.organizationId, org));
    await db
      .delete(schema.organizations)
      .where(eq(schema.organizations.id, org));
  }
  for (const addr of [email, otherEmail]) {
    const [u] = await db
      .select({ id: schema.user.id })
      .from(schema.user)
      .where(eq(schema.user.email, addr));
    if (u) {
      await db.delete(schema.session).where(eq(schema.session.userId, u.id));
      await db.delete(schema.account).where(eq(schema.account.userId, u.id));
      await db.delete(schema.user).where(eq(schema.user.id, u.id));
    }
  }
});

/**
 * The shop's own place is a rate lookup too.
 *
 * A counter sale is taxed where the shop stands, and where it stands is these
 * two columns. Saved as somebody typed them, "california" matched no rate
 * recorded under "CA" and the whole till rang through at zero — the same
 * silent zero a customer's own free-text state produced at the checkout, on
 * the other side of the counter.
 */
test("a location saved in longhand is stored as the code a rate is under", async () => {
  const res = await app.request(
    `http://localhost/api/shop/warehouses/${warehouseId}`,
    {
      method: "PATCH",
      headers,
      body: JSON.stringify({ country: "us", region: "california" }),
    },
  );
  const { warehouse } = (await res.json()) as {
    warehouse: { country: string; region: string };
  };
  expect(warehouse.country).toBe("US");
  expect(warehouse.region).toBe("CA");

  // And moving the country re-reads the region under it rather than leaving
  // a code that means somewhere else: "CA" is California in one and nothing
  // in the other.
  const moved = await app.request(
    `http://localhost/api/shop/warehouses/${warehouseId}`,
    {
      method: "PATCH",
      headers,
      body: JSON.stringify({ country: "CA", region: "Quebec" }),
    },
  );
  const after = (await moved.json()) as { warehouse: { region: string } };
  expect(after.warehouse.region).toBe("QC");
});

/**
 * An address line sent as an object is not the words it prints as.
 *
 * The create read every field through `asText`; the edit used `String()`, so
 * `{"city": {}}` saved a location in "[object Object]" and a list of one was
 * read as its element.
 */
test("an object or a list in a location's address is refused on an edit", async () => {
  for (const sent of [
    { city: {} },
    { city: ["Leeds"] },
    // And the region, which is a rate lookup: "[object Object]" matched no
    // rate and the counter charged no tax.
    { country: "US", region: {} },
    { country: "US", region: ["NY"] },
  ]) {
    const res = await app.request(
      `http://localhost/api/shop/warehouses/${warehouseId}`,
      { method: "PATCH", headers, body: JSON.stringify(sent) },
    );
    expect(res.status, `${JSON.stringify(sent)} was accepted`).toBe(400);
  }
  const [row] = await db
    .select({ city: shopWarehouses.city })
    .from(shopWarehouses)
    .where(eq(shopWarehouses.id, warehouseId));
  expect(row?.city).not.toBe("[object Object]");
  expect(row?.city).not.toBe("Leeds");
});

test("a page of stock, searched and counted", async () => {
  const res = await app.request(
    `http://localhost/api/shop/warehouses/${warehouseId}/stock?q=${suffix}`,
    { headers },
  );
  expect(res.status).toBe(200);
  const body = (await res.json()) as {
    stock: { productName: string }[];
    total: number;
    page: number;
    perPage: number;
  };
  expect(body.total).toBe(3);
  expect(body.page).toBe(1);
  expect(body.perPage).toBe(50);
  expect(body.stock).toHaveLength(3);
});

test("stock opens by product name, the same order the old endpoint gave it with no parameters at all", async () => {
  const res = await app.request(
    `http://localhost/api/shop/warehouses/${warehouseId}/stock?q=${suffix}`,
    { headers },
  );
  const body = (await res.json()) as { stock: { productName: string }[] };
  const names = body.stock.map((s) => s.productName);
  expect(names).toEqual([...names].sort());
});

test("stock pages, ten to a page at minimum", async () => {
  // Enough rows to need a second page. Zero-padded so alphabetical order is
  // also numeric order, which keeps the assertion below simple.
  for (let i = 0; i < 12; i++) {
    await addLine(
      `Paged ${String(i).padStart(2, "0")} ${suffix}`,
      `PGD-${i}-${suffix}`,
      1,
    );
  }

  const first = await app.request(
    `http://localhost/api/shop/warehouses/${warehouseId}/stock?q=Paged&page=1`,
    { headers },
  );
  const firstBody = (await first.json()) as {
    stock: { productName: string }[];
    total: number;
    perPage: number;
  };
  expect(firstBody.total).toBe(12);
  expect(firstBody.perPage).toBe(50);
  // Twelve rows and the default page size, on page one, is every row.
  expect(firstBody.stock).toHaveLength(12);

  const smaller = await app.request(
    `http://localhost/api/shop/warehouses/${warehouseId}/stock?q=Paged&page=2&perPage=1`,
    { headers },
  );
  const smallerBody = (await smaller.json()) as {
    stock: { productName: string }[];
    total: number;
    perPage: number;
  };
  // `perPage=1` is below the floor, so the server still hands back ten.
  expect(smallerBody.perPage).toBe(10);
  expect(smallerBody.total).toBe(12);
  expect(smallerBody.stock).toHaveLength(2);
});

test("stock is searched by product name or by SKU", async () => {
  const byName = await app.request(
    `http://localhost/api/shop/warehouses/${warehouseId}/stock?q=Mango ${suffix}`,
    { headers },
  );
  const byNameBody = (await byName.json()) as {
    stock: { productName: string }[];
  };
  expect(byNameBody.stock.map((s) => s.productName)).toEqual([
    `Mango ${suffix}`,
  ]);

  const bySku = await app.request(
    `http://localhost/api/shop/warehouses/${warehouseId}/stock?q=ANV-${suffix}`,
    { headers },
  );
  const bySkuBody = (await bySku.json()) as {
    stock: { productName: string }[];
  };
  expect(bySkuBody.stock.map((s) => s.productName)).toEqual([
    `Anvil ${suffix}`,
  ]);
});

test("stock can be sorted by what is on the shelf, without widening past this warehouse", async () => {
  const res = await app.request(
    `http://localhost/api/shop/warehouses/${warehouseId}/stock?q=${suffix}&sort=quantity&order=desc&perPage=100`,
    { headers },
  );
  expect(res.status).toBe(200);
  const body = (await res.json()) as {
    stock: { productName: string; quantity: number }[];
  };
  const quantities = body.stock.map((s) => s.quantity);
  expect(quantities).toEqual([...quantities].sort((a, b) => b - a));
  // Nothing from the other business's warehouse rode along.
  expect(body.stock.some((s) => s.productName === "Not yours")).toBe(false);
});

test("stock can be sorted by what is actually free to sell, not just what is on the shelf", async () => {
  /*
   * Crafted so ordering by `available` (quantity minus allocated) disagrees
   * with ordering by `quantity` alone — Mango/Anvil/Zebra above do not: the
   * one with the most on the shelf there also has the most free, so a sort
   * that quietly used `quantity` instead of the subtraction would still pass
   * against that fixture. Here, the one with more on the shelf has almost
   * all of it claimed, so the two orderings put these two rows the other
   * way round from each other.
   */
  await addLine(`Free A ${suffix}`, `FRA-${suffix}`, 10, 9); // available 1
  await addLine(`Free B ${suffix}`, `FRB-${suffix}`, 2, 0); // available 2

  const byAvailableDesc = await app.request(
    `http://localhost/api/shop/warehouses/${warehouseId}/stock?q=Free&sort=available&order=desc`,
    { headers },
  );
  const byAvailableDescBody = (await byAvailableDesc.json()) as {
    stock: { productName: string }[];
  };
  expect(byAvailableDescBody.stock.map((s) => s.productName)).toEqual([
    `Free B ${suffix}`,
    `Free A ${suffix}`,
  ]);

  const byAvailableAsc = await app.request(
    `http://localhost/api/shop/warehouses/${warehouseId}/stock?q=Free&sort=available&order=asc`,
    { headers },
  );
  const byAvailableAscBody = (await byAvailableAsc.json()) as {
    stock: { productName: string }[];
  };
  expect(byAvailableAscBody.stock.map((s) => s.productName)).toEqual([
    `Free A ${suffix}`,
    `Free B ${suffix}`,
  ]);

  // The point of the fixture: sorting by quantity puts these two the other
  // way round, so the `available` result above could not pass by accident of
  // secretly sorting on `quantity` instead.
  const byQuantityDesc = await app.request(
    `http://localhost/api/shop/warehouses/${warehouseId}/stock?q=Free&sort=quantity&order=desc`,
    { headers },
  );
  const byQuantityDescBody = (await byQuantityDesc.json()) as {
    stock: { productName: string }[];
  };
  expect(byQuantityDescBody.stock.map((s) => s.productName)).toEqual([
    `Free A ${suffix}`,
    `Free B ${suffix}`,
  ]);
});

test("a prototype property is not a sort field either", async () => {
  // `{}["constructor"]` is `Object`, not undefined — a `??` fallback never
  // sees it. This has to fall back to the default ordering exactly like an
  // unknown field does, not hand a function to the query builder.
  const res = await app.request(
    `http://localhost/api/shop/warehouses/${warehouseId}/stock?q=${suffix}&sort=constructor`,
    { headers },
  );
  expect(res.status).toBe(200);
  const body = (await res.json()) as { stock: { productName: string }[] };
  const names = body.stock.map((s) => s.productName);
  expect(names).toEqual([...names].sort());
});

test("an unknown sort field is refused rather than interpolated", async () => {
  const res = await app.request(
    `http://localhost/api/shop/warehouses/${warehouseId}/stock?q=${suffix}&sort=quantity;drop%20table`,
    { headers },
  );
  // Either a 400 or a fall back to the default order — never the string in
  // SQL. "Refused" means the rows come back the way they do with no sort at
  // all, so that is what gets checked rather than just the status code.
  expect([200, 400]).toContain(res.status);
  if (res.status === 200) {
    const body = (await res.json()) as { stock: { productName: string }[] };
    const names = body.stock.map((s) => s.productName);
    expect(names).toEqual([...names].sort());
  }
});

test("a warehouse belonging to another organization is not found, not listed", async () => {
  const res = await app.request(
    `http://localhost/api/shop/warehouses/${otherWarehouseId}/stock`,
    { headers },
  );
  // Not merely empty — not found. The stock rows would join to this
  // warehouse just fine; what has to fail is the warehouse itself not being
  // this organization's.
  expect(res.status).toBe(404);
});

test("a stock row filed under another organization is not listed at this organization's own warehouse", async () => {
  // The warehouse-ownership check above proves the *place* is this
  // organization's. This proves the stock query is scoped too, on its own,
  // rather than trusting that check to carry the whole weight — the id in
  // the URL is already this business's warehouse, so nothing about the join
  // would catch a stock row somebody else's organization left here.
  const [strayProduct] = await db
    .insert(shopProducts)
    .values({
      organizationId: otherOrgId,
      name: `Stray ${suffix}`,
      slug: `stray-${suffix}`,
    })
    .returning();
  if (!strayProduct) throw new Error("no product");
  const [strayVariant] = await db
    .insert(shopVariants)
    .values({
      organizationId: otherOrgId,
      productId: strayProduct.id,
      sku: `STRAY-${suffix}`,
      priceCents: 500,
    })
    .returning();
  if (!strayVariant) throw new Error("no variant");
  await db.insert(shopStock).values({
    organizationId: otherOrgId,
    warehouseId,
    variantId: strayVariant.id,
    quantity: 1,
    allocated: 0,
  });

  const res = await app.request(
    `http://localhost/api/shop/warehouses/${warehouseId}/stock?q=${suffix}&perPage=100`,
    { headers },
  );
  const body = (await res.json()) as { stock: { productName: string }[] };
  expect(body.stock.map((s) => s.productName)).not.toContain(`Stray ${suffix}`);
});

/**
 * The movement feed, on the shared list machinery.
 *
 * An audit feed, so its filters are a reason and a date range rather than a
 * search box — "what came in last week" and "every breakage in March" are the
 * questions a count that looks wrong actually raises, and neither of them is
 * a word somebody can type into a search box. Every other converted screen in
 * the product speaks this contract; this one was missed.
 */
async function seedMoves() {
  const [stock] = await db
    .select({ id: shopStock.id })
    .from(shopStock)
    .where(eq(shopStock.organizationId, orgId))
    .limit(1);
  if (!stock) throw new Error("no stock row to move");
  const day = 86_400_000;
  await db.insert(shopStockMoves).values(
    (
      [
        ["receipt", 10, 1],
        ["receipt", 4, 20],
        ["breakage", -2, 1],
        ["correction", 3, 40],
      ] as const
    ).map(([reason, delta, daysAgo]) => ({
      organizationId: orgId,
      stockId: stock.id,
      reason,
      delta,
      createdAt: new Date(Date.now() - daysAgo * day),
    })),
  );
}

const iso = (daysAgo: number) =>
  new Date(Date.now() - daysAgo * 86_400_000).toISOString().slice(0, 10);

const moves = async (query: string) =>
  (await (
    await app.request(`http://localhost/api/shop/stock-moves?${query}`, {
      headers,
    })
  ).json()) as {
    "stock-moves": { reason: string; delta: number }[];
    total: number;
  };

test("the movement feed answers rows and a total, newest first", async () => {
  await seedMoves();
  const page = await moves("");
  expect(page.total).toBe(4);
  expect(page["stock-moves"]).toHaveLength(4);
  expect(page["stock-moves"][0]?.reason).not.toBe("correction");
});

test("the movement feed narrows by reason, rows and total together", async () => {
  const receipts = await moves("reason=receipt");
  expect(receipts.total).toBe(2);
  expect(receipts["stock-moves"].every((m) => m.reason === "receipt")).toBe(
    true,
  );
});

test("the movement feed narrows by a date range, both ends inclusive", async () => {
  // The last week: the twenty- and forty-day-old rows fall out.
  const week = await moves(`from=${iso(7)}&to=${iso(0)}`);
  expect(week.total).toBe(2);
  // A single day, named at both ends, still holds the whole of that day.
  const oneDay = await moves(`from=${iso(20)}&to=${iso(20)}`);
  expect(oneDay.total).toBe(1);
  expect(oneDay["stock-moves"][0]?.delta).toBe(4);
});

test("a reason and a range narrow together, not one or the other", async () => {
  const page = await moves(`reason=receipt&from=${iso(7)}&to=${iso(0)}`);
  expect(page.total).toBe(1);
  expect(page["stock-moves"][0]?.delta).toBe(10);
});

test("the movement feed pages, and the total counts past the page", async () => {
  const page = await moves("page=2&perPage=3");
  expect(page["stock-moves"]).toHaveLength(1);
  expect(page.total).toBe(4);
});

test("another organization's movements are not in this one's feed", async () => {
  const [otherStock] = await db
    .select({ id: shopStock.id })
    .from(shopStock)
    .where(eq(shopStock.organizationId, otherOrgId))
    .limit(1);
  if (!otherStock) throw new Error("no stock row at the other business");
  await db.insert(shopStockMoves).values({
    organizationId: otherOrgId,
    stockId: otherStock.id,
    reason: "receipt",
    delta: 99,
  });
  const page = await moves("");
  expect(page.total).toBe(4);
  expect(page["stock-moves"].some((m) => m.delta === 99)).toBe(false);
});

/**
 * A count typed over a list that has since moved is refused, not applied.
 *
 * The screen sends the count it was showing. Without that check, a box typed
 * into before a sale put the sold goods back on the shelf when it was saved.
 */
test("a count typed over a shelf that has since changed is refused", async () => {
  const { variantId } = await addLine(`Kettle ${suffix}`, `KTL-${suffix}`, 7);
  const put = (body: Record<string, unknown>) =>
    app.request(`http://localhost/api/shop/warehouses/${warehouseId}/stock`, {
      method: "PUT",
      headers,
      body: JSON.stringify({ variantId, reason: "correction", ...body }),
    });

  // Somebody sold two while the box said seven.
  await db
    .update(shopStock)
    .set({ quantity: 5 })
    .where(eq(shopStock.variantId, variantId));

  const stale = await put({ quantity: 9, expectedQuantity: 7 });
  expect(stale.status).toBe(409);
  const [kept] = await db
    .select({ quantity: shopStock.quantity })
    .from(shopStock)
    .where(eq(shopStock.variantId, variantId));
  expect(kept?.quantity).toBe(5);

  const fresh = await put({ quantity: 9, expectedQuantity: 5 });
  expect(fresh.status).toBe(200);

  // And a count with no expectation is still taken as it stands.
  expect((await put({ quantity: 4 })).status).toBe(200);
});

/**
 * An emptied name is refused, not quietly kept.
 *
 * The screen sends the whole location back on Save, so a cleared Name box
 * arrives here as "" — and was skipped, the old name kept, with a 200.
 */
test("a location's emptied name is refused by name", async () => {
  const res = await app.request(
    `http://localhost/api/shop/warehouses/${warehouseId}`,
    {
      method: "PATCH",
      headers,
      body: JSON.stringify({ name: " ", city: "Leeds" }),
    },
  );
  expect(res.status).toBe(400);
  expect(((await res.json()) as { error: string }).error).toContain("name");
});
