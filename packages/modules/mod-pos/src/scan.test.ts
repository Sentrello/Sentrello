import { afterAll, beforeAll, expect, test } from "bun:test";
import { auth } from "@sentrello/auth";
import { signUpAsOwner } from "@sentrello/auth/testing";
import { asc, db, eq, schema } from "@sentrello/db";
import { runModuleMigrations } from "@sentrello/db/module-migrations";
import shopModule from "@sentrello/mod-shop";
import { registerForTest } from "@sentrello/module-sdk";
import posModule from "./index";

/**
 * A scan, resolved to one thing or to nothing.
 *
 * A scanner is a keyboard that types fast and presses Enter, so none of this is
 * about hardware. What it is about is the two ways a lookup can be quietly
 * wrong: answering with something the shop has taken off sale, and answering
 * with one of two things that share a code.
 */

const suffix = crypto.randomUUID().slice(0, 8);
process.env.SENTRELLO_SECRET_KEY ||= `test-secret-${suffix}`;

const app = registerForTest(shopModule);
registerForTest(posModule, app);

let orgId: string;
let userId: string;
let headers: Headers;
let productId: string;
let variantId: string;
let secondProductId: string;
let secondVariantId: string;

const json = async <T>(res: Response): Promise<T> => (await res.json()) as T;
const get = (path: string) =>
  app.request(`http://localhost${path}`, { headers });
const post = (path: string, body: unknown = {}) =>
  app.request(`http://localhost${path}`, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });

async function aProduct(name: string, priceCents: number) {
  const made = await json<{
    product: { id: string };
    variant: { id: string };
  }>(await post("/api/shop/products", { name, priceCents }));
  await app.request(`http://localhost/api/shop/products/${made.product.id}`, {
    method: "PATCH",
    headers,
    body: JSON.stringify({ status: "published" }),
  });
  return made;
}

beforeAll(async () => {
  await runModuleMigrations(
    `${import.meta.dir}/../../mod-shop/drizzle`,
    "__drizzle_migrations_mod_shop",
  );
  await runModuleMigrations(
    `${import.meta.dir}/../drizzle`,
    "__drizzle_migrations_mod_pos",
  );

  const signUp = await signUpAsOwner({
    email: `scan-${suffix}@example.test`,
    password: "correct-horse-battery-staple",
    name: "Till Owner",
  });
  const cookie = signUp.headers.get("set-cookie");
  if (!cookie) throw new Error("sign-up returned no session cookie");
  userId = signUp.response.user.id;
  headers = new Headers({ cookie, "content-type": "application/json" });

  const org = await auth.api.createOrganization({
    body: { name: `Scan ${suffix}`, slug: `scan-${suffix}` },
    headers,
  });
  if (!org) throw new Error("could not create organization");
  orgId = org.id;
  await auth.api.setActiveOrganization({
    body: { organizationId: org.id },
    headers,
  });

  const first = await aProduct("Flat white", 350);
  productId = first.product.id;
  variantId = first.variant.id;
  const second = await aProduct("Toastie", 575);
  secondProductId = second.product.id;
  secondVariantId = second.variant.id;
});

afterAll(async () => {
  await db.delete(schema.member).where(eq(schema.member.organizationId, orgId));
  await db
    .delete(schema.organizations)
    .where(eq(schema.organizations.id, orgId));
  await db.delete(schema.session).where(eq(schema.session.userId, userId));
  await db.delete(schema.account).where(eq(schema.account.userId, userId));
  await db.delete(schema.user).where(eq(schema.user.id, userId));
});

interface Answer {
  code: string;
  found: {
    productId: string;
    variantId: string;
    name: string;
    priceCents: number;
    sku: string | null;
  } | null;
}

/** Put a code on a variant, the way the catalogue screen does. */
async function label(variantId: string, barcode: string | null) {
  return app.request(`http://localhost/api/shop/variants/${variantId}`, {
    method: "PATCH",
    headers,
    body: JSON.stringify({ barcode }),
  });
}

const scan = (code: string) =>
  get(`/api/pos/scan?code=${encodeURIComponent(code)}`);

test("a labelled product comes back ready to ring", async () => {
  expect((await label(variantId, "5012345678900")).status).toBe(200);

  const answer = await json<Answer>(await scan("5012345678900"));
  expect(answer.found?.productId).toBe(productId);
  expect(answer.found?.variantId).toBe(variantId);
  expect(answer.found?.name).toBe("Flat white");
  expect(answer.found?.priceCents).toBe(350);
});

/**
 * A miss is the common case and not an error.
 *
 * Somebody at a counter scans a loyalty card, a delivery note, a book, the
 * back of their hand. A 404 would have the screen draw a failure twenty times
 * a day.
 */
test("a code nothing matches answers 200 with nothing found", async () => {
  const res = await scan("0000000000000");
  expect(res.status).toBe(200);
  expect((await json<Answer>(res)).found).toBeNull();
});

/** Whitespace a wedge adds must not change the answer. */
test("a trailing space from the scanner still matches", async () => {
  await label(variantId, "5012345678900");
  const answer = await json<Answer>(await scan("5012345678900 "));
  expect(answer.found?.variantId).toBe(variantId);
});

/** And a code stored with a space in it is stored without one. */
test("a code is stored stripped, so it matches tomorrow", async () => {
  await label(secondVariantId, " 5099999999999 ");
  const answer = await json<Answer>(await scan("5099999999999"));
  expect(answer.found?.productId).toBe(secondProductId);
});

/**
 * One code, one variant. A scan that resolved to two would have the till pick
 * one and be wrong half the time, silently, at a counter — so the database
 * refuses it rather than the code.
 */
test("two things cannot share a barcode", async () => {
  await label(variantId, "5011111111111");
  const clash = await label(secondVariantId, "5011111111111");
  expect(clash.status).toBeGreaterThanOrEqual(400);

  // And the first one still answers, rather than both being broken.
  const answer = await json<Answer>(await scan("5011111111111"));
  expect(answer.found?.variantId).toBe(variantId);
});

/**
 * Blank clears it rather than storing an empty string.
 *
 * The column is unique per business where it is set, so two variants holding
 * "" would be refused by the database — and a shop would be told its second
 * product already has that barcode.
 */
test("clearing a barcode leaves room for another blank one", async () => {
  await label(variantId, "5012222222222");
  expect((await label(variantId, "")).status).toBe(200);
  expect((await label(secondVariantId, "")).status).toBe(200);
  expect((await json<Answer>(await scan("5012222222222"))).found).toBeNull();
});

/**
 * A product the shop has taken down does not come back.
 *
 * The barcode is still on the packet and the packet is still on the shelf, and
 * neither is an agreement about a price. Refused in the catalogue rather than
 * filtered at the till, so a second caller cannot get a different answer.
 */
test("an unpublished product does not answer a scan", async () => {
  const hidden = await aProduct("Seasonal", 900);
  await label(hidden.variant.id, "5013333333333");
  expect(
    (await json<Answer>(await scan("5013333333333"))).found,
  ).not.toBeNull();

  await app.request(`http://localhost/api/shop/products/${hidden.product.id}`, {
    method: "PATCH",
    headers,
    body: JSON.stringify({ status: "draft" }),
  });

  expect((await json<Answer>(await scan("5013333333333"))).found).toBeNull();
});

/** Nothing scanned is a bad request, because nothing asked a question. */
test("an empty code is refused", async () => {
  expect((await scan("")).status).toBe(400);
});
