import { afterAll, beforeAll, expect, test } from "bun:test";
import { auth } from "@sentrello/auth";
import { signUpAsOwner } from "@sentrello/auth/testing";
import { db, eq, schema, sql } from "@sentrello/db";
import { runModuleMigrations } from "@sentrello/db/module-migrations";
import { registerForTest } from "@sentrello/module-sdk";
import shopModule from "./index";
import {
  allocate,
  defaultWarehouse,
  setStock,
  shipAllocated,
  stockRow,
} from "./inventory";
import { shopProducts, shopSettings, shopVariants } from "./schema";

/**
 * Stock is worth something, and selling it costs something.
 *
 * Neither was in the books. The chart of accounts has carried a Cost of Sales
 * line since the beginning and nothing ever posted to it, so a shop that buys
 * everything it sells reported a margin near a hundred per cent — the demo
 * traded four months, took $98,750 and showed $272 of expenses.
 *
 * These are the two entries that fix it, checked against a real ledger: a
 * delivery is an asset arriving and a debt to the supplier, and stock leaving
 * without a sale is a cost. Balance is not asserted by hand anywhere here —
 * `postJournalEntry` throws on an unbalanced entry, so a passing test is a
 * balanced one.
 */

const suffix = crypto.randomUUID().slice(0, 8);
const email = `stock-cost-${suffix}@example.test`;
const app = registerForTest(shopModule);
let orgId: string;
let headers: Headers;

/** What an account's code holds, as a signed total. */
async function balance(code: string): Promise<number> {
  const rows = (await db.execute(
    sql`select coalesce(sum(jl.debit_cents) - sum(jl.credit_cents), 0)::int as net
        from journal_lines jl
        join journal_entries je on je.id = jl.entry_id
        join accounts a on a.id = jl.account_id
        where je.organization_id = ${orgId} and a.code = ${code}`,
  )) as unknown as { net: number }[];
  return rows[0]?.net ?? 0;
}

async function makeVariant(costCents: number | null): Promise<string> {
  const unique = crypto.randomUUID();
  const [product] = await db
    .insert(shopProducts)
    .values({
      organizationId: orgId,
      name: `Thing ${unique}`,
      slug: `thing-${unique}`,
    })
    .returning({ id: shopProducts.id });
  const [variant] = await db
    .insert(shopVariants)
    .values({
      organizationId: orgId,
      productId: product?.id as string,
      priceCents: 5000,
      costCents,
    })
    .returning({ id: shopVariants.id });
  return variant?.id as string;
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
  headers = new Headers({
    cookie: set,
    "content-type": "application/json",
  });

  const org = await auth.api.createOrganization({
    body: { name: `Stock ${suffix}`, slug: `stock-${suffix}` },
    headers,
  });
  if (!org) throw new Error("could not create organization");
  orgId = org.id;
  await auth.api.setActiveOrganization({
    body: { organizationId: orgId },
    headers,
  });
  await app.request("http://localhost/api/shop/settings", {
    method: "PUT",
    headers,
    body: JSON.stringify({ currency: "USD" }),
  });
});

afterAll(async () => {
  for (const table of [
    "allocations",
    "stock_moves",
    "stock_layers",
    "stock",
    "variants",
    "products",
  ]) {
    await db
      .execute(
        sql`delete from shop.${sql.raw(table)} where organization_id = ${orgId}`,
      )
      .catch(() => {});
  }
  await db.execute(
    sql`delete from journal_lines where entry_id in
        (select id from journal_entries where organization_id = ${orgId})`,
  );
  await db.execute(
    sql`delete from journal_entries where organization_id = ${orgId}`,
  );
  await db.execute(sql`delete from accounts where organization_id = ${orgId}`);
  await db.execute(
    sql`delete from ledger_settings where organization_id = ${orgId}`,
  );

  // The organization itself, and the person who owns it. A suite that leaves
  // one behind fails the gate for every suite after it, which is the point of
  // the gate: a stray org is a row the next run's queries can find.
  await db.delete(schema.member).where(eq(schema.member.organizationId, orgId));
  await db
    .delete(schema.organizations)
    .where(eq(schema.organizations.id, orgId));
  const [owner] = await db
    .select({ id: schema.user.id })
    .from(schema.user)
    .where(eq(schema.user.email, email));
  if (owner) {
    await db.delete(schema.session).where(eq(schema.session.userId, owner.id));
    await db.delete(schema.account).where(eq(schema.account.userId, owner.id));
    await db.delete(schema.user).where(eq(schema.user.id, owner.id));
  }
});

test("a delivery is an asset arriving and a debt to the supplier", async () => {
  const variantId = await makeVariant(250);
  const warehouseId = await defaultWarehouse(orgId);

  await setStock({
    orgId,
    variantId,
    warehouseId,
    quantity: 40,
    reason: "receipt",
  });

  // 40 at 250 = 10,000. Inventory up, and owed to the supplier — in Stock
  // Received, Not Billed, until their bill arrives and moves it to Accounts
  // Payable. Straight into Payables it was a debt no bill could ever settle,
  // and the real bill then put it on the books a second time.
  expect(await balance("1200")).toBe(10_000);
  expect(await balance("2050")).toBe(-10_000);
  expect(await balance("2000")).toBe(0);
  // Nothing has been sold, so nothing has cost anything yet.
  expect(await balance("5000")).toBe(0);
});

test("stock that leaves without being sold is a cost, not a lost asset", async () => {
  const variantId = await makeVariant(250);
  const warehouseId = await defaultWarehouse(orgId);
  await setStock({
    orgId,
    variantId,
    warehouseId,
    quantity: 10,
    reason: "receipt",
  });

  const inventoryBefore = await balance("1200");
  const costBefore = await balance("5000");

  // Four broken in the stockroom.
  await setStock({
    orgId,
    variantId,
    warehouseId,
    quantity: 6,
    reason: "breakage",
    note: "dropped",
  });

  expect((await balance("1200")) - inventoryBefore).toBe(-1000);
  expect((await balance("5000")) - costBefore).toBe(1000);
});

/**
 * A variant nobody has priced the cost of posts nothing.
 *
 * Zero is a claim — that the thing was free — and a journal line saying so is
 * worse than a gap somebody can see in the margin.
 */
test("a variant with no cost posts nothing at all", async () => {
  const variantId = await makeVariant(null);
  const warehouseId = await defaultWarehouse(orgId);
  const before = await balance("1200");

  await setStock({
    orgId,
    variantId,
    warehouseId,
    quantity: 25,
    reason: "receipt",
  });

  expect(await balance("1200")).toBe(before);
  // And the stock itself still moved: the books being quiet is not the shelf
  // being empty.
  const id = await stockRow(orgId, variantId, warehouseId);
  const rows = (await db.execute(
    sql`select quantity from shop.stock where id = ${id}`,
  )) as unknown as { quantity: number }[];
  expect(rows[0]?.quantity).toBe(25);
});

/**
 * And when the cost arrives after the count, the count is valued then.
 *
 * Nothing did that, so the fifty on the shelf were never in Inventory, and the
 * sale that charged them at the cost took Inventory below zero by every sale.
 */
test("a cost set after the count values the stock already on the shelf", async () => {
  const variantId = await makeVariant(null);
  const warehouseId = await defaultWarehouse(orgId);
  await setStock({
    orgId,
    variantId,
    warehouseId,
    quantity: 25,
    reason: "receipt",
  });
  const before = await balance("1200");

  const priced = () =>
    app.request(`http://localhost/api/shop/variants/${variantId}`, {
      method: "PATCH",
      headers,
      body: JSON.stringify({ costCents: 400 }),
    });
  expect((await priced()).status).toBe(200);
  expect((await balance("1200")) - before).toBe(10_000);

  // Asked of the layers, so a second save of the same cost values nothing.
  expect((await priced()).status).toBe(200);
  expect((await balance("1200")) - before).toBe(10_000);
});

test("a product made with a cost and a count is valued from the start", async () => {
  const before = await balance("1200");
  const res = await app.request("http://localhost/api/shop/products", {
    method: "POST",
    headers,
    body: JSON.stringify({
      name: `Mug ${crypto.randomUUID()}`,
      priceCents: 1250,
      costCents: 300,
      stockQty: 10,
    }),
  });
  expect(res.status).toBe(201);
  expect((await balance("1200")) - before).toBe(3000);
});

/** A shop told not to post to the ledger must not post half its story either. */
test("a shop with ledger posting off posts no stock value", async () => {
  await db
    .update(shopSettings)
    .set({ postToLedger: false })
    .where(sql`organization_id = ${orgId}`);
  try {
    const variantId = await makeVariant(900);
    const warehouseId = await defaultWarehouse(orgId);
    const before = await balance("1200");

    await setStock({
      orgId,
      variantId,
      warehouseId,
      quantity: 5,
      reason: "receipt",
    });

    expect(await balance("1200")).toBe(before);
  } finally {
    await db
      .update(shopSettings)
      .set({ postToLedger: true })
      .where(sql`organization_id = ${orgId}`);
  }
});

/**
 * The entry the whole thing exists for: what the goods sold actually cost.
 *
 * Posted when the stock leaves for a customer, not when it arrived — gross
 * profit is a sale minus the cost of *that* sale, and a shop that expensed
 * its deliveries on arrival would show a loss every time it restocked and a
 * fortune every quiet week.
 */
test("shipping what was sold moves its cost out of inventory", async () => {
  const variantId = await makeVariant(1200);
  const warehouseId = await defaultWarehouse(orgId);
  await setStock({
    orgId,
    variantId,
    warehouseId,
    quantity: 12,
    reason: "receipt",
  });

  const inventoryBefore = await balance("1200");
  const costBefore = await balance("5000");

  const orderLineId = crypto.randomUUID();
  await allocate(orgId, orderLineId, variantId, 3);
  await shipAllocated(orgId, orderLineId, "TEST-1");

  // 3 at 1,200 = 3,600 off the shelf and onto the cost of the sale.
  expect((await balance("1200")) - inventoryBefore).toBe(-3600);
  expect((await balance("5000")) - costBefore).toBe(3600);
});

/**
 * A customer bringing something back is not a supplier delivering one.
 *
 * Both put stock on the shelf. Booking a return as a debt would invent money
 * owed to somebody who was never involved — what it actually undoes is the
 * cost of the sale.
 */
test("a return reverses the cost of the sale, not a debt to a supplier", async () => {
  const variantId = await makeVariant(800);
  const warehouseId = await defaultWarehouse(orgId);
  await setStock({
    orgId,
    variantId,
    warehouseId,
    quantity: 5,
    reason: "receipt",
  });

  const payableBefore = await balance("2050");
  const costBefore = await balance("5000");
  const inventoryBefore = await balance("1200");

  await setStock({
    orgId,
    variantId,
    warehouseId,
    quantity: 7,
    reason: "return",
    note: "two came back",
  });

  // Two at 800 back on the shelf, and 1,600 off the cost of sales.
  expect((await balance("1200")) - inventoryBefore).toBe(1600);
  expect((await balance("5000")) - costBefore).toBe(-1600);
  expect(await balance("2050")).toBe(payableBefore);
});

// ---------------------------------------------------------------------------
// What happens when the entry will not post
// ---------------------------------------------------------------------------

/** Shuts the books through a date, which is how a posting is made to throw. */
async function closeTheBooks(through: Date | null) {
  const values = { organizationId: orgId, closedThrough: through };
  await db
    .insert(schema.ledgerSettings)
    .values(values)
    .onConflictDoUpdate({
      target: schema.ledgerSettings.organizationId,
      set: { closedThrough: through },
    });
}

/** One number out of a table, as a count or a quantity. */
async function count(query: ReturnType<typeof sql>): Promise<number> {
  const rows = (await db.execute(query)) as unknown as { n: number }[];
  return rows[0]?.n ?? 0;
}

const shelfOf = (stockId: string) =>
  count(sql`select quantity as n from shop.stock where id = ${stockId}`);
const movesOf = (stockId: string) =>
  count(sql`select count(*)::int as n from shop.stock_moves
            where stock_id = ${stockId}`);
const layersOf = (variantId: string) =>
  count(sql`select count(*)::int as n from shop.stock_layers
            where variant_id = ${variantId}`);

/**
 * The property a happy-path test cannot see.
 *
 * The count, the movement row, the cost layer and the entry were four
 * commits, with the posting last. A refusal there — a closed accounting
 * period is the everyday one — changed the shelf, wrote the movement, opened
 * the layer, and never told the books. Setting a count by hand has no re-run
 * behind it, so Inventory and the ledger simply disagreed from then on.
 */
test("a stock count whose entry cannot post moves nothing at all", async () => {
  const variantId = await makeVariant(250);
  const warehouseId = await defaultWarehouse(orgId);
  await setStock({
    orgId,
    variantId,
    warehouseId,
    quantity: 40,
    reason: "receipt",
  });
  const stockId = await stockRow(orgId, variantId, warehouseId);

  const inventoryBefore = await balance("1200");
  const movesBefore = await movesOf(stockId);
  const layersBefore = await layersOf(variantId);

  await closeTheBooks(new Date());
  await expect(
    setStock({
      orgId,
      variantId,
      warehouseId,
      quantity: 60,
      reason: "receipt",
    }),
  ).rejects.toThrow();

  expect(await balance("1200")).toBe(inventoryBefore);
  expect(await shelfOf(stockId)).toBe(40);
  expect(await movesOf(stockId)).toBe(movesBefore);
  expect(await layersOf(variantId)).toBe(layersBefore);

  // Open again, and the same count does the whole job.
  await closeTheBooks(null);
  await setStock({
    orgId,
    variantId,
    warehouseId,
    quantity: 60,
    reason: "receipt",
  });
  // 20 more at 250.
  expect((await balance("1200")) - inventoryBefore).toBe(5000);
  expect(await shelfOf(stockId)).toBe(60);
  expect(await movesOf(stockId)).toBe(movesBefore + 1);
  expect(await layersOf(variantId)).toBe(layersBefore + 1);
});

/**
 * The same property on the way out, where it costs more.
 *
 * Shipping wrote the count down, drew the layers off, posted the cost and
 * then released the claim. A posting that threw had already let the goods go
 * and deleted the allocations it would have been found by, so nothing would
 * ever come back for it: inventory overstated by the cost of the parcel,
 * permanently.
 */
test("a shipment whose cost cannot post leaves the goods on the shelf", async () => {
  const variantId = await makeVariant(1200);
  const warehouseId = await defaultWarehouse(orgId);
  await setStock({
    orgId,
    variantId,
    warehouseId,
    quantity: 12,
    reason: "receipt",
  });
  const stockId = await stockRow(orgId, variantId, warehouseId);

  const orderLineId = crypto.randomUUID();
  await allocate(orgId, orderLineId, variantId, 3);

  const inventoryBefore = await balance("1200");
  const costBefore = await balance("5000");

  await closeTheBooks(new Date());
  await expect(
    shipAllocated(orgId, orderLineId, "TEST-CLOSED"),
  ).rejects.toThrow();

  expect(await balance("1200")).toBe(inventoryBefore);
  expect(await balance("5000")).toBe(costBefore);
  expect(await shelfOf(stockId)).toBe(12);
  // The claim is still there, which is what makes the retry possible at all.
  expect(
    await count(
      sql`select count(*)::int as n from shop.allocations
          where order_line_id = ${orderLineId}`,
    ),
  ).toBe(1);

  await closeTheBooks(null);
  await shipAllocated(orgId, orderLineId, "TEST-CLOSED");

  expect((await balance("1200")) - inventoryBefore).toBe(-3600);
  expect((await balance("5000")) - costBefore).toBe(3600);
  expect(await shelfOf(stockId)).toBe(9);
  expect(
    await count(
      sql`select count(*)::int as n from shop.allocations
          where order_line_id = ${orderLineId}`,
    ),
  ).toBe(0);
});
