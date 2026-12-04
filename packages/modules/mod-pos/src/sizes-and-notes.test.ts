import { afterAll, beforeAll, expect, test } from "bun:test";
import { auth } from "@sentrello/auth";
import { signUpAsOwner } from "@sentrello/auth/testing";
import { db, eq, inArray, schema, sql } from "@sentrello/db";
import { runModuleMigrations } from "@sentrello/db/module-migrations";
import shopModule from "@sentrello/mod-shop";
import { registerForTest, resetRateLimits } from "@sentrello/module-sdk";
import { renderSVG } from "uqr";
import posModule from "./index";
import type { ReceiptDocument } from "./receipts";

/**
 * Two things a counter says all day that this till could not.
 *
 * **"A large."** A size is a *variant*, not a modifier with a surcharge on it.
 * A large coffee has its own price and comes off its own shelf; oat milk has
 * neither, which is exactly the line the modifier tables are drawn along. Put
 * through as a variant, the size goes through Shop's pricing, Shop's tax and
 * Shop's posting — the same arithmetic as every other sale in the business —
 * and the ledger has to agree with the receipt to the cent. A surcharge would
 * have invented a second arithmetic for money, and stock the till could not
 * count.
 *
 * **"No onions."** A note is neither: it costs nothing and nothing comes off a
 * shelf for it. It has to reach the two places that act on it — the pass, and
 * the piece of paper the customer takes away — and it has to make its own
 * line, or the burger without onions and the burger with them are one line of
 * two and somebody eats the wrong thing.
 */

const suffix = crypto.randomUUID().slice(0, 8);
process.env.SENTRELLO_SECRET_KEY ||= `test-secret-${suffix}`;

const app = registerForTest(shopModule);
registerForTest(posModule, app);

let orgId: string;
let ownerId: string;
let owner: Headers;
let taxClassId: string;
let sizeAttributeId: string;
let productTypeId: string;
/** Put back afterwards: it is the whole process's variable, not this file's. */
const baseUrlWas = process.env.SENTRELLO_BASE_URL;

const json = async <T>(res: Response): Promise<T> => (await res.json()) as T;
const call = async (
  path: string,
  body?: unknown,
  method = "POST",
): Promise<Response> =>
  app.request(`http://localhost${path}`, {
    method: body === undefined ? "GET" : method,
    headers: owner,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });

interface ListedVariant {
  id: string;
  name: string | null;
  priceCents: number;
}

/** What one account is standing at, across everything posted so far. */
async function balance(code: string): Promise<number> {
  const rows = (await db.execute(
    sql`select coalesce(sum(jl.debit_cents - jl.credit_cents), 0)::int as net
        from journal_lines jl
        join journal_entries je on je.id = jl.entry_id
        join accounts a on a.id = jl.account_id
        where je.organization_id = ${orgId} and a.code = ${code}`,
  )) as unknown as { net: number }[];
  return rows[0]?.net ?? 0;
}

/** Every entry this business has posted balances, or it is not a ledger. */
async function booksBalance(): Promise<boolean> {
  const rows = (await db.execute(
    sql`select count(*)::int as wrong from (
          select je.id
          from journal_entries je
          join journal_lines jl on jl.entry_id = je.id
          where je.organization_id = ${orgId}
          group by je.id
          having sum(jl.debit_cents) <> sum(jl.credit_cents)
        ) bad`,
  )) as unknown as { wrong: number }[];
  return (rows[0]?.wrong ?? 0) === 0;
}

const openTicket = async () =>
  (
    await json<{ ticket: { id: string } }>(
      await call("/api/pos/tickets", {
        orderType: "takeaway",
        terminalId: "T1",
      }),
    )
  ).ticket.id;

interface Issued {
  receipt: { number: string; token: string };
  document: ReceiptDocument;
  text: string;
  qrSvg: string | null;
}

const receiptFor = async (ticketId: string): Promise<Issued> => {
  const res = await call(`/api/pos/tickets/${ticketId}/receipt`, {
    channel: "screen",
  });
  expect(res.status).toBe(200);
  return json<Issued>(res);
};

beforeAll(async () => {
  // A receipt has an address only if the instance knows its own.
  process.env.SENTRELLO_BASE_URL = "https://counter.example.test";

  await runModuleMigrations(
    `${import.meta.dir}/../../mod-shop/drizzle`,
    "__drizzle_migrations_mod_shop",
  );
  await runModuleMigrations(
    `${import.meta.dir}/../drizzle`,
    "__drizzle_migrations_mod_pos",
  );

  const signUp = await signUpAsOwner({
    email: `sizes-${suffix}@example.test`,
    password: "correct-horse-battery-staple",
    name: "Ada on the counter",
  });
  const cookie = signUp.headers.get("set-cookie");
  if (!cookie) throw new Error("sign-up returned no session cookie");
  ownerId = signUp.response.user.id;
  owner = new Headers({ cookie, "content-type": "application/json" });

  const org = await auth.api.createOrganization({
    body: { name: `Sizes ${suffix}`, slug: `sizes-${suffix}` },
    headers: owner,
  });
  if (!org) throw new Error("could not create organization");
  orgId = org.id;
  await auth.api.setActiveOrganization({
    body: { organizationId: org.id },
    headers: owner,
  });

  // 20% VAT, quoted net, so the arithmetic on a size is checkable by hand.
  const { taxClass } = await json<{ taxClass: { id: string } }>(
    await call("/api/shop/tax/classes", { name: `Standard ${suffix}` }),
  );
  taxClassId = taxClass.id;
  await call(
    "/api/shop/tax/rates",
    { taxClassId, country: "GB", region: null, ratePpm: 200_000 },
    "PUT",
  );
  const { warehouses } = await json<{ warehouses: { id: string }[] }>(
    await call("/api/shop/warehouses"),
  );
  await call(
    `/api/shop/warehouses/${warehouses[0]?.id}`,
    { country: "GB", region: "" },
    "PATCH",
  );
  await call("/api/pos/drawers", { openingFloatCents: 0 });

  // One vocabulary for the whole file: Size, and a kind of product that varies
  // by it. A shop defines these once and means the same by them everywhere.
  const { attribute } = await json<{ attribute: { id: string } }>(
    await call("/api/shop/attributes", {
      name: `Size ${suffix}`,
      inputType: "dropdown",
      values: ["Small", "Large"],
    }),
  );
  sizeAttributeId = attribute.id;
  const { productType } = await json<{ productType: { id: string } }>(
    await call("/api/shop/product-types", {
      name: `Drink ${suffix}`,
      hasVariants: true,
    }),
  );
  productTypeId = productType.id;
  await call(
    `/api/shop/product-types/${productTypeId}/attributes`,
    { attributes: [{ attributeId: sizeAttributeId, scope: "variant" }] },
    "PUT",
  );
});

afterAll(async () => {
  // `Reflect.deleteProperty` rather than `delete`, which the linter refuses,
  // and rather than assigning undefined, which leaves the string "undefined"
  // behind — a perfectly valid-looking value that is not a URL.
  if (baseUrlWas === undefined)
    Reflect.deleteProperty(process.env, "SENTRELLO_BASE_URL");
  else process.env.SENTRELLO_BASE_URL = baseUrlWas;

  for (const table of [
    "pos.receipt_issues",
    "pos.receipts",
    "pos.adjustments",
    "pos.drawer_events",
    "pos.closures",
    "pos.drawers",
    "pos.operations",
    "pos.ticket_line_modifiers",
    "pos.tickets",
    "pos.settings",
  ]) {
    await db.execute(
      sql`delete from ${sql.raw(table)} where organization_id = ${orgId}`,
    );
  }
  await db.delete(schema.member).where(eq(schema.member.organizationId, orgId));
  await db
    .delete(schema.organizations)
    .where(eq(schema.organizations.id, orgId));
  await db
    .delete(schema.session)
    .where(inArray(schema.session.userId, [ownerId]));
  await db
    .delete(schema.account)
    .where(inArray(schema.account.userId, [ownerId]));
  await db.delete(schema.user).where(inArray(schema.user.id, [ownerId]));
});

/**
 * A product in two sizes, the large priced as its own thing.
 *
 * Built the way a shop builds one — an attribute, a product type that varies
 * by it, and the grid generated from both — rather than by writing rows, so
 * what the till is handed is what a real menu hands it.
 */
async function drinkInTwoSizes(): Promise<{
  productId: string;
  small: ListedVariant;
  large: ListedVariant;
}> {
  await resetRateLimits();
  const { product } = await json<{ product: { id: string } }>(
    await call("/api/shop/products", {
      name: `Flat white ${crypto.randomUUID().slice(0, 6)}`,
      priceCents: 250,
      taxClassId,
      productTypeId,
    }),
  );

  const values = (await db.execute(
    sql`select id from shop.attribute_values
        where attribute_id = ${sizeAttributeId} order by position`,
  )) as unknown as { id: string }[];
  const generated = await call(
    `/api/shop/products/${product.id}/generate-variants`,
    {
      priceCents: 250,
      attributes: [
        { attributeId: sizeAttributeId, valueIds: values.map((v) => v.id) },
      ],
    },
  );
  expect(generated.status).toBe(200);
  await call(
    `/api/shop/products/${product.id}`,
    { status: "published" },
    "PATCH",
  );

  const listed = await json<{
    products: { id: string; variants: ListedVariant[] }[];
  }>(await call("/api/shop/products?perPage=100"));
  const variants = (
    listed.products.find((p) => p.id === product.id)?.variants ?? []
  ).filter((v) => v.name);
  const small = variants.find((v) => v.name?.includes("Small"));
  const large = variants.find((v) => v.name?.includes("Large"));
  if (!small || !large) throw new Error("the grid did not generate");

  // A large is not a small plus a surcharge: it is priced on its own row.
  await call(`/api/shop/variants/${large.id}`, { priceCents: 320 }, "PATCH");
  return { productId: product.id, small, large: { ...large, priceCents: 320 } };
}

test("a size is a variant, and a large reaches the ledger at a large's price", async () => {
  const { productId, large } = await drinkInTwoSizes();

  // A card sale: the money waits with the processor, in Payments in Transit.
  const cashBefore = await balance("1080");
  const salesBefore = await balance("4000");
  const taxBefore = await balance("2200");

  const ticketId = await openTicket();
  const added = await call(`/api/pos/tickets/${ticketId}/lines`, {
    productId,
    variantId: large.id,
    quantity: 1,
  });
  expect(added.status).toBe(200);

  const tendered = await call(`/api/pos/tickets/${ticketId}/tender`, {
    method: "card",
  });
  expect(tendered.status).toBe(200);

  /*
   * £3.20 net, 20% VAT, £3.84 taken. To the cent, and on the three accounts
   * that make it a sale rather than a number on a screen: the money in, the
   * income recognised, and the tax that belongs to HMRC rather than the shop.
   */
  expect((await balance("1080")) - cashBefore).toBe(384);
  expect(salesBefore - (await balance("4000"))).toBe(320);
  expect(taxBefore - (await balance("2200"))).toBe(64);
  expect(await booksBalance()).toBe(true);

  const issued = await receiptFor(ticketId);
  const line = issued.document.lines[0];
  // The size is on the document by name, because "Flat white £3.84" on a
  // receipt for a large is a receipt that cannot be checked.
  expect(line?.name).toContain("Large");
  expect(line?.netCents).toBe(320);
  expect(line?.taxCents).toBe(64);
  expect(line?.grossCents).toBe(384);
  expect(issued.document.totalCents).toBe(384);
});

test("a note reaches the pass and the receipt, and costs nothing", async () => {
  const { productId, small } = await drinkInTwoSizes();

  const ticketId = await openTicket();
  const plain = await call(`/api/pos/tickets/${ticketId}/lines`, {
    productId,
    variantId: small.id,
    quantity: 1,
  });
  expect(plain.status).toBe(200);
  const noted = await call(`/api/pos/tickets/${ticketId}/lines`, {
    productId,
    variantId: small.id,
    quantity: 1,
    note: "  no  onions\nplease ",
  });
  expect(noted.status).toBe(200);

  const view = await json<{
    lines: { note: string | null; modifiers: unknown[]; quantity: number }[];
  }>(await call(`/api/pos/tickets/${ticketId}`));

  /*
   * Two lines, not one of two.
   *
   * The same drink asked for two different ways is two different things to
   * whoever makes them, and a till that merged them hands one customer the
   * other's order.
   */
  expect(view.lines).toHaveLength(2);
  const kitchen = view.lines.find((l) => l.note !== null);
  // Flattened and trimmed: it is read off a screen and printed on a 40-column
  // roll, and a newline in the middle of it is a second line on the pass.
  expect(kitchen?.note).toBe("no onions please");
  // A note is not a choice off the menu, so it is not one of them.
  expect(kitchen?.modifiers).toHaveLength(0);
  expect(view.lines.find((l) => l.note === null)?.quantity).toBe(1);

  const tendered = await call(`/api/pos/tickets/${ticketId}/tender`, {
    method: "card",
  });
  expect(tendered.status).toBe(200);

  const issued = await receiptFor(ticketId);
  // Two smalls at £2.50 and 20% on top. The note added nothing — that is the
  // whole of what makes it a note rather than a modifier.
  expect(issued.document.totalCents).toBe(600);
  expect(issued.document.lines.find((l) => l.note)?.note).toBe(
    "no onions please",
  );
  // On the paper, marked differently from a modifier, which is charged for.
  expect(issued.text).toContain("* no onions please");
});

test("the digital receipt is offered as a code, not thirty-two characters", async () => {
  const { productId, small } = await drinkInTwoSizes();
  const ticketId = await openTicket();
  await call(`/api/pos/tickets/${ticketId}/lines`, {
    productId,
    variantId: small.id,
    quantity: 1,
  });
  await call(`/api/pos/tickets/${ticketId}/tender`, { method: "card" });

  const issued = await receiptFor(ticketId);
  const url = issued.document.url;
  if (!url) throw new Error("no address on the receipt");
  expect(url).toContain(`/api/pos/r/${issued.receipt.token}`);

  /*
   * The code is that address and nothing else. Asserted against the encoder's
   * own output rather than by eye: a QR that renders beautifully and encodes
   * the wrong string is a shop handing out a receipt nobody can open.
   */
  expect(issued.qrSvg).toBe(renderSVG(url, { ecc: "M", border: 2 }));
  expect(issued.qrSvg?.startsWith("<svg")).toBe(true);

  // And the address it carries answers with the receipt itself.
  const scanned = await app.request(`http://localhost${new URL(url).pathname}`);
  expect(scanned.status).toBe(200);
  expect(await scanned.text()).toContain(issued.receipt.number);
});

/**
 * The phrases a counter taps instead of typing.
 *
 * A note on a line is free text and stays free text: a preset only saves the
 * typing, so nothing downstream has to know one existed. What is asserted here
 * is the list itself — tidied on the way in, because an untidied one puts two
 * buttons saying the same thing on a screen read at a glance.
 */
test("the note presets are tidied, deduplicated and capped", async () => {
  const save = (notePresets: unknown[]) =>
    app.request("http://localhost/api/pos/settings", {
      method: "PATCH",
      headers: owner,
      body: JSON.stringify({ notePresets }),
    });

  expect(
    (
      await save([
        "  no onions  ",
        "no onions",
        "NO ONIONS",
        "",
        "   ",
        "extra hot",
      ])
    ).status,
  ).toBe(200);

  const read = await json<{
    settings: { notePresets: string[] | null };
  }>(
    await app.request("http://localhost/api/pos/settings", { headers: owner }),
  );
  // Trimmed, blanks gone, and the same phrase once however it was cased.
  expect(read.settings.notePresets).toEqual(["no onions", "extra hot"]);

  // Twenty at most: one is a chip, not a paragraph, and the row is not a book.
  await save(Array.from({ length: 30 }, (_, i) => `phrase ${i}`));
  const many = await json<{
    settings: { notePresets: string[] | null };
  }>(
    await app.request("http://localhost/api/pos/settings", { headers: owner }),
  );
  expect(many.settings.notePresets).toHaveLength(20);

  // And a long one is cut rather than refused — a counter should not be told
  // off for pasting something.
  await save(["x".repeat(100)]);
  const long = await json<{
    settings: { notePresets: string[] | null };
  }>(
    await app.request("http://localhost/api/pos/settings", { headers: owner }),
  );
  expect(long.settings.notePresets?.[0]).toHaveLength(40);

  // Not a list is refused by name, as the tip presets are. It was skipped and
  // whatever came with it saved, with a 200.
  const notAList = await app.request("http://localhost/api/pos/settings", {
    method: "PATCH",
    headers: owner,
    body: JSON.stringify({ notePresets: "no onions", splitAllowed: true }),
  });
  expect(notAList.status).toBe(400);
  expect((await json<{ error: string }>(notAList)).error).toContain(
    "notePresets",
  );
});
