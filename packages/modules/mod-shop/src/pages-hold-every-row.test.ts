import { afterAll, beforeAll, expect, test } from "bun:test";
import { auth } from "@sentrello/auth";
import { signUpAsOwner } from "@sentrello/auth/testing";
import { db, eq, schema } from "@sentrello/db";
import { runModuleMigrations } from "@sentrello/db/module-migrations";
import { registerForTest } from "@sentrello/module-sdk";
import shopModule from "./index";
import { shopProducts, shopVariants } from "./schema";
import { shopStock, shopStockMoves, shopWarehouses } from "./schema-inventory";
import { shopAuditLog, shopOrders } from "./schema-sales";

/**
 * A page that repeats or skips a row.
 *
 * Every list here was ordered by one column that rows share — a stamp, a name,
 * a status — and paged by offset. Postgres hands back rows that tie in
 * whichever order its sort reaches them, and that order is not the same from
 * one page to the next, so reading every page of a list showed some rows
 * twice and others never. The change log paged by its stamp alone, printed to
 * the millisecond.
 *
 * Each list is filled with rows on three values, interleaved, and read a page
 * at a time: every row exactly once.
 */
const suffix = crypto.randomUUID().slice(0, 8);
const email = `pages-${suffix}@example.test`;
const app = registerForTest(shopModule);

let orgId: string;
let headers: Headers;

const ROWS = 60;
/** Three values for sixty rows, so every page boundary falls inside a tie. */
const stamp = (n: number) => new Date(Date.UTC(2026, 8, 1, 12, 0, n % 3));

async function readAll<T extends { id: string }>(
  pathFor: (page: number) => string,
  rowsOf: (body: unknown) => T[],
  perPage: number,
): Promise<string[]> {
  const ids: string[] = [];
  for (let page = 1; page <= Math.ceil(ROWS / perPage); page += 1) {
    const res = await app.request(`http://localhost${pathFor(page)}`, {
      headers,
    });
    expect(res.status).toBe(200);
    ids.push(...rowsOf(await res.json()).map((row) => row.id));
  }
  return ids;
}

function onceEach(read: string[], made: string[]) {
  expect(new Set(read).size).toBe(read.length);
  expect([...read].sort()).toEqual([...made].sort());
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
  const cookie = signUp.headers.get("set-cookie");
  if (!cookie) throw new Error("sign-up returned no session cookie");
  headers = new Headers({ cookie, "content-type": "application/json" });
  const org = await auth.api.createOrganization({
    body: { name: `Pages ${suffix}`, slug: `pages-${suffix}` },
    headers,
  });
  if (!org) throw new Error("could not create organization");
  orgId = org.id;
  await auth.api.setActiveOrganization({
    body: { organizationId: orgId },
    headers,
  });
});

afterAll(async () => {
  await db.delete(shopAuditLog).where(eq(shopAuditLog.organizationId, orgId));
  await db.delete(shopOrders).where(eq(shopOrders.organizationId, orgId));
  await db
    .delete(shopStockMoves)
    .where(eq(shopStockMoves.organizationId, orgId));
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
  const [user] = await db
    .select({ id: schema.user.id })
    .from(schema.user)
    .where(eq(schema.user.email, email));
  if (user) {
    await db.delete(schema.session).where(eq(schema.session.userId, user.id));
    await db.delete(schema.account).where(eq(schema.account.userId, user.id));
    await db.delete(schema.user).where(eq(schema.user.id, user.id));
  }
});

test("orders placed in the same second are each on one page", async () => {
  const made = await db
    .insert(shopOrders)
    .values(
      Array.from({ length: ROWS }, (_, n) => ({
        organizationId: orgId,
        number: `P-${suffix}-${n}`,
        token: crypto.randomUUID().replace(/-/g, ""),
        status: "paid",
        email: "buyer@example.test",
        currency: "USD",
        subtotalCents: 100,
        totalCents: 100,
        paidCents: 100,
        testMode: false,
        placedAt: stamp(n),
      })),
    )
    .returning({ id: shopOrders.id });
  const read = await readAll(
    (page) => `/api/shop/orders?perPage=10&page=${page}`,
    (body) => (body as { orders: { id: string }[] }).orders,
    10,
  );
  onceEach(
    read,
    made.map((row) => row.id),
  );
});

test("products sharing a name are each on one page", async () => {
  const made = await db
    .insert(shopProducts)
    .values(
      Array.from({ length: ROWS }, (_, n) => ({
        organizationId: orgId,
        name: `Mug ${n % 3}`,
        slug: `mug-${suffix}-${n}`,
      })),
    )
    .returning({ id: shopProducts.id });
  const read = await readAll(
    (page) => `/api/shop/products?perPage=10&page=${page}`,
    (body) => (body as { products: { id: string }[] }).products,
    10,
  );
  onceEach(
    read,
    made.map((row) => row.id),
  );
});

let stock: { id: string }[] = [];

test("a warehouse's stock, one product in many sizes, is each on one page", async () => {
  const [product] = await db
    .insert(shopProducts)
    .values({ organizationId: orgId, name: "Shirt", slug: `shirt-${suffix}` })
    .returning();
  const [place] = await db
    .insert(shopWarehouses)
    .values({ organizationId: orgId, name: "Back", slug: `back-${suffix}` })
    .returning();
  if (!product || !place) throw new Error("no product or warehouse");
  // Every variant of one product shares its name: the stock list's default.
  const variants = await db
    .insert(shopVariants)
    .values(
      Array.from({ length: ROWS }, (_, n) => ({
        organizationId: orgId,
        productId: product.id,
        name: `Size ${n}`,
        priceCents: 100,
      })),
    )
    .returning({ id: shopVariants.id });
  stock = await db
    .insert(shopStock)
    .values(
      variants.map((variant, n) => ({
        organizationId: orgId,
        warehouseId: place.id,
        variantId: variant.id,
        quantity: n % 3,
      })),
    )
    .returning({ id: shopStock.id });

  const readStock = await readAll(
    (page) => `/api/shop/warehouses/${place.id}/stock?perPage=10&page=${page}`,
    (body) =>
      (body as { stock: { stockId: string }[] }).stock.map((row) => ({
        id: row.stockId,
      })),
    10,
  );
  onceEach(
    readStock,
    stock.map((row) => row.id),
  );
});

test("stock moves made in the same second are each on one page", async () => {
  const moves = await db
    .insert(shopStockMoves)
    .values(
      stock.map((row, n) => ({
        organizationId: orgId,
        stockId: row.id,
        delta: 1,
        reason: "count",
        createdAt: stamp(n),
      })),
    )
    .returning({ id: shopStockMoves.id });
  const readMoves = await readAll(
    (page) => `/api/shop/stock-moves?perPage=10&page=${page}`,
    (body) => (body as { "stock-moves": { id: string }[] })["stock-moves"],
    10,
  );
  onceEach(
    readMoves,
    moves.map((row) => row.id),
  );
});

test("the change log reads every entry, however many share a stamp", async () => {
  // Past one page of a hundred, on three stamps, the page boundary inside a
  // tie; and two entries a quarter of a millisecond apart, which a stamp
  // printed to the millisecond cannot tell apart.
  const at = (n: number) => new Date(Date.UTC(2026, 8, 1, 12, 0, n % 3));
  const made = await db
    .insert(shopAuditLog)
    .values(
      Array.from({ length: 250 }, (_, n) => ({
        organizationId: orgId,
        method: "POST",
        path: `/api/shop/products/${n}`,
        status: 200,
        at: at(n),
      })),
    )
    .returning({ id: shopAuditLog.id });
  const ids: string[] = [];
  let before: string | null = null;
  for (let turn = 0; turn < 10; turn += 1) {
    const res = await app.request(
      `http://localhost/api/shop/audit-log${
        before ? `?before=${encodeURIComponent(before)}` : ""
      }`,
      { headers },
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      entries: { id: string }[];
      before: string | null;
    };
    ids.push(...body.entries.map((entry) => entry.id));
    before = body.before;
    if (!before) break;
  }
  onceEach(
    ids,
    made.map((row) => row.id),
  );
});
