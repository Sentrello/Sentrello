import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { auth } from "@sentrello/auth";
import { signUpAsOwner } from "@sentrello/auth/testing";
import { db, eq, inArray, schema } from "@sentrello/db";
import { runModuleMigrations } from "@sentrello/db/module-migrations";
import { dropOrganization, makeOrganization } from "@sentrello/db/testing";
import { registerForTest, resetRateLimits } from "@sentrello/module-sdk";
import { priceIn } from "./catalogue";
import { runningSale } from "./checkout";
import shopModule from "./index";
import {
  shopCategories,
  shopMedia,
  shopOptions,
  shopOptionValues,
  shopProductCollections,
  shopProducts,
  shopSettings,
  shopVariantPrices,
  shopVariants,
  shopVariantValues,
} from "./schema";
import { shopDiscounts } from "./schema-sales";
import { settingsFor } from "./settings";

/**
 * The catalogue, against a real database.
 *
 * What matters here is the shape the reference is right about: a variant is what is
 * bought and priced, a product is a page, and nothing in the catalogue may be
 * reachable across organizations.
 */

const suffix = crypto.randomUUID().slice(0, 8);
const email = `shop-${suffix}@example.test`;
const OTHER_ORG = `other-org-${suffix}`;

const app = registerForTest(shopModule);

/**
 * Each test is a different notional caller.
 *
 * The storefront's write limit is real — 30 a minute, one map for the whole
 * process — so without this a file's later tests inherit the hits of its
 * earlier ones and start being refused. That is correct in production and
 * meaningless here.
 */
beforeEach(resetRateLimits);

let orgId: string;
let headers: Headers;
let cookie: string;

beforeAll(async () => {
  // The other business has to be a real one: since 2026-09-27 every
  // organization_id in this module's tables has a foreign key behind it.
  await makeOrganization(OTHER_ORG);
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
  cookie = set;
  headers = new Headers({ cookie, "content-type": "application/json" });

  const org = await auth.api.createOrganization({
    body: { name: `Shop ${suffix}`, slug: `shop-${suffix}` },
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
  await dropOrganization(OTHER_ORG);
  const products = await db
    .select({ id: shopProducts.id })
    .from(shopProducts)
    .where(eq(shopProducts.organizationId, orgId));
  const productIds = products.map((p) => p.id);
  const variants = productIds.length
    ? await db
        .select({ id: shopVariants.id })
        .from(shopVariants)
        .where(inArray(shopVariants.productId, productIds))
    : [];
  const options = productIds.length
    ? await db
        .select({ id: shopOptions.id })
        .from(shopOptions)
        .where(inArray(shopOptions.productId, productIds))
    : [];

  if (variants.length) {
    const ids = variants.map((v) => v.id);
    await db
      .delete(shopVariantValues)
      .where(inArray(shopVariantValues.variantId, ids));
    await db
      .delete(shopVariantPrices)
      .where(inArray(shopVariantPrices.variantId, ids));
    await db.delete(shopVariants).where(inArray(shopVariants.id, ids));
  }
  if (options.length) {
    await db.delete(shopOptionValues).where(
      inArray(
        shopOptionValues.optionId,
        options.map((o) => o.id),
      ),
    );
    await db.delete(shopOptions).where(
      inArray(
        shopOptions.id,
        options.map((o) => o.id),
      ),
    );
  }
  if (productIds.length) {
    await db
      .delete(shopProductCollections)
      .where(inArray(shopProductCollections.productId, productIds));
    await db.delete(shopMedia).where(inArray(shopMedia.productId, productIds));
    await db.delete(shopProducts).where(inArray(shopProducts.id, productIds));
  }
  await db.delete(shopDiscounts).where(eq(shopDiscounts.organizationId, orgId));
  await db
    .delete(shopCategories)
    .where(eq(shopCategories.organizationId, orgId));
  await db.delete(shopSettings).where(eq(shopSettings.organizationId, orgId));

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

async function post(path: string, body: unknown) {
  return app.request(`http://localhost${path}`, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });
}

async function product(
  name: string,
  extra: Record<string, unknown> = {},
): Promise<{ id: string; slug: string; variantId: string }> {
  const res = await post("/api/shop/products", {
    name,
    priceCents: 2500,
    ...extra,
  });
  const body = (await res.json()) as {
    product?: { id: string; slug: string };
    variant?: { id: string };
  };
  if (!body.product || !body.variant) {
    throw new Error(`could not create ${name}: ${JSON.stringify(body)}`);
  }
  return {
    id: body.product.id,
    slug: body.product.slug,
    variantId: body.variant.id,
  };
}

test("a new product is a draft, with the one variant it needs to be bought", async () => {
  const res = await post("/api/shop/products", {
    name: "Oak side table",
    priceCents: 24_900,
  });
  expect(res.status).toBe(201);

  const body = (await res.json()) as {
    product: { slug: string; status: string; kind: string };
    variant: { priceCents: number; trackStock: boolean };
  };
  // Draft, so a half-written listing is not on sale the moment it is named.
  expect(body.product.status).toBe("draft");
  expect(body.product.slug).toBe("oak-side-table");
  expect(body.variant.priceCents).toBe(24_900);
  expect(body.variant.trackStock).toBe(true);
});

test("a digital product does not keep count of stock", async () => {
  const res = await post("/api/shop/products", {
    name: "Pattern pack",
    priceCents: 1200,
    kind: "digital",
  });
  const body = (await res.json()) as { variant: { trackStock: boolean } };
  expect(body.variant.trackStock).toBe(false);
});

test("two products of the same name get slugs that can both be linked to", async () => {
  const first = await product("Blue mug");
  const second = await product("Blue mug");
  expect(first.slug).toBe("blue-mug");
  // Not an error, and not the same URL: a shop with two similar things is
  // ordinary, and one of them silently overwriting the other's address is not.
  expect(second.slug).toBe("blue-mug-2");
});

test("a price that is not integer cents is refused", async () => {
  const res = await post("/api/shop/products", {
    name: "Bad price",
    priceCents: 19.99,
  });
  expect(res.status).toBe(400);
  expect(((await res.json()) as { error: string }).error).toContain(
    "priceCents has to be a whole number",
  );
});

/*
 * Two tests stood here, for the per-product options routes deleted on
 * 2026-09-05 along with them.
 *
 * One checked that a variant could not be assembled out of another product's
 * option values. That guard has no equivalent under product types, and does
 * not need one: attributes are the organization's own vocabulary, shared
 * across products on purpose. What replaces it is
 * "another business's vocabulary cannot be used here" in
 * `product-types.test.ts` — the tenancy question, which is the one that
 * matters when the values are shared by design.
 */

test("the last variant cannot be deleted out from under a product", async () => {
  const p = await product("Only one");
  const res = await app.request(
    `http://localhost/api/shop/variants/${p.variantId}`,
    { method: "DELETE", headers },
  );
  // A product with no variants cannot be bought at all.
  expect(res.status).toBe(409);
});

test("a second currency is set, not converted, and can be taken away again", async () => {
  const p = await product("Priced twice");

  const set = await app.request(
    `http://localhost/api/shop/variants/${p.variantId}/prices`,
    {
      method: "PUT",
      headers,
      body: JSON.stringify({ currency: "eur", priceCents: 2900 }),
    },
  );
  expect(set.status).toBe(200);
  expect((await set.json()) as { currency: string }).toMatchObject({
    // Upper-cased on the way in, so "eur" and "EUR" are one price rather than
    // two rows the shop picks between.
    currency: "EUR",
  });

  const removed = await app.request(
    `http://localhost/api/shop/variants/${p.variantId}/prices`,
    {
      method: "PUT",
      headers,
      body: JSON.stringify({ currency: "EUR", priceCents: null }),
    },
  );
  expect((await removed.json()) as { removed: boolean }).toMatchObject({
    removed: true,
  });
});

/**
 * The tile on a till shows what the ticket will charge.
 *
 * A cap priced 10.00, with 1.00 set for the shop's own currency, read
 * "$10.00" on its tile and rang at 1.00: the list gave the variant's own price
 * and the basket asked `priceIn`. Asked as a till, the list gives `priceIn`'s
 * answer beside it.
 */
test("the list, asked as a till, says what each variant rings up at", async () => {
  const cap = await product(`Cap ${suffix}`, { priceCents: 1000 });
  const plain = await product(`Capless ${suffix}`, { priceCents: 700 });
  const { currency } = await settingsFor(orgId);
  const set = await app.request(
    `http://localhost/api/shop/variants/${cap.variantId}/prices`,
    {
      method: "PUT",
      headers,
      body: JSON.stringify({ currency, priceCents: 100 }),
    },
  );
  expect(set.status).toBe(200);

  const listed = async (query: string) => {
    const res = await app.request(
      `http://localhost/api/shop/products?q=${encodeURIComponent(`Cap`)}&perPage=100${query}`,
      { headers },
    );
    const { products } = (await res.json()) as {
      products: {
        id: string;
        variants: { priceCents: number; tillPriceCents?: number }[];
      }[];
    };
    return (id: string) => products.find((p) => p.id === id)?.variants[0];
  };

  const till = await listed("&priced=till");
  // The variant's own price is still there; what it rings at is beside it.
  expect(till(cap.id)).toMatchObject({ priceCents: 1000, tillPriceCents: 100 });
  // And it is the resolver's own answer, not a second reading of the table.
  expect(till(cap.id)?.tillPriceCents).toBe(
    (
      await priceIn(
        { id: cap.variantId, priceCents: 1000, compareAtCents: null },
        currency,
        { organizationId: orgId, channel: "till" },
      )
    ).priceCents,
  );
  // Nothing set for it: its own price.
  expect(till(plain.id)).toMatchObject({
    priceCents: 700,
    tillPriceCents: 700,
  });

  // Every other caller gets the price somebody typed, and no second figure.
  const ordinary = await listed("");
  expect(ordinary(cap.id)?.priceCents).toBe(1000);
  expect(ordinary(cap.id)?.tillPriceCents).toBeUndefined();
});

test("deleting a category keeps the products that were in it", async () => {
  const category = await post("/api/shop/categories", { name: "Furniture" });
  const { category: made } = (await category.json()) as {
    category: { id: string };
  };
  const p = await product("Filed away", { categoryId: made.id });

  const gone = await app.request(
    `http://localhost/api/shop/categories/${made.id}`,
    { method: "DELETE", headers },
  );
  expect(gone.status).toBe(200);

  const [still] = await db
    .select()
    .from(shopProducts)
    .where(eq(shopProducts.id, p.id));
  // The product survives, uncategorised — which is where a new one starts.
  expect(still?.categoryId).toBeNull();
});

test("a collection cannot be given a parent, and only collections can be assigned", async () => {
  const collection = await post("/api/shop/categories", {
    name: "Summer",
    kind: "collection",
    parentId: crypto.randomUUID(),
  });
  const { category } = (await collection.json()) as {
    category: { id: string; kind: string; parentId: string | null };
  };
  expect(category.kind).toBe("collection");
  expect(category.parentId).toBeNull();

  const plain = await post("/api/shop/categories", { name: "Chairs" });
  const { category: chairs } = (await plain.json()) as {
    category: { id: string };
  };

  const p = await product("In a collection");
  const assigned = await app.request(
    `http://localhost/api/shop/products/${p.id}/collections`,
    {
      method: "PUT",
      headers,
      // One real collection and one category: the category is dropped, because
      // a product filed into a category through this door would be in a place
      // the storefront cannot show.
      body: JSON.stringify({ collectionIds: [category.id, chairs.id] }),
    },
  );
  expect((await assigned.json()) as { collectionIds: string[] }).toEqual({
    collectionIds: [category.id],
  });
});

test("another organization's product is not reachable by id", async () => {
  const [theirs] = await db
    .insert(shopProducts)
    .values({
      organizationId: OTHER_ORG,
      name: "Not yours",
      slug: `not-yours-${suffix}`,
    })
    .returning();

  const patched = await app.request(
    `http://localhost/api/shop/products/${theirs?.id}`,
    { method: "PATCH", headers, body: JSON.stringify({ name: "Mine now" }) },
  );
  expect(patched.status).toBe(404);

  const deleted = await app.request(
    `http://localhost/api/shop/products/${theirs?.id}`,
    { method: "DELETE", headers },
  );
  expect(deleted.status).toBe(404);

  await db.delete(shopProducts).where(eq(shopProducts.id, theirs?.id ?? ""));
});

test("the products list does not widen beyond this business", async () => {
  const marker = `list-scope-${suffix}`;
  const mine = await product(`Zzz mine ${marker}`, { priceCents: 500 });

  // Another business's product, named to sort first alphabetically and
  // priced to sort first when the most expensive comes first — if either
  // query ever drops the organization filter, this is the row that would
  // show up first.
  const [theirs] = await db
    .insert(shopProducts)
    .values({
      organizationId: OTHER_ORG,
      name: `0-not-yours ${marker}`,
      slug: `not-yours-${marker}`,
    })
    .returning();
  if (!theirs) throw new Error("could not create the other business's product");
  await db.insert(shopVariants).values({
    organizationId: OTHER_ORG,
    productId: theirs.id,
    priceCents: 999_00,
  });

  try {
    const byName = await app.request(
      `http://localhost/api/shop/products?q=${marker}&sort=name`,
      { headers },
    );
    const byNameIds = (
      (await byName.json()) as { products: { id: string }[] }
    ).products.map((p) => p.id);
    expect(byNameIds).toContain(mine.id);
    expect(byNameIds).not.toContain(theirs.id);

    const byPrice = await app.request(
      "http://localhost/api/shop/products?sort=price&order=desc&perPage=100",
      { headers },
    );
    const byPriceIds = (
      (await byPrice.json()) as { products: { id: string }[] }
    ).products.map((p) => p.id);
    expect(byPriceIds).not.toContain(theirs.id);
  } finally {
    await db.delete(shopVariants).where(eq(shopVariants.productId, theirs.id));
    await db.delete(shopProducts).where(eq(shopProducts.id, theirs.id));
  }
});

/**
 * The save button on the settings screen actually saves.
 *
 * It did not, for every shop that has ever run this module. The screen sends
 * PATCH, only PUT was registered, and the button answered 404 — silently, in
 * the sense that nothing in this repository was watching: the route has tests,
 * the screen has tests, and every one of the route's tests used PUT because it
 * was written from the route.
 *
 * So this test does not name a verb. It reads the one the screen sends and
 * asks the module to answer it, which is the only version of this test that
 * would have failed on the day the bug was introduced. If somebody changes the
 * screen, this follows them.
 */
test("the settings screen's save reaches a route", async () => {
  const screen = await Bun.file(
    `${import.meta.dir}/../ui/src/shop-settings.tsx`,
  ).text();

  // The mutation that writes settings: the method beside the settings path.
  const call = screen.slice(screen.indexOf('api("/api/shop/settings"'));
  const verb = call.match(/method:\s*"([A-Z]+)"/)?.[1];
  expect(verb, "the settings screen does not send a method").toBeTruthy();

  const res = await app.request("http://localhost/api/shop/settings", {
    method: verb,
    headers,
    body: JSON.stringify({ orderPrefix: "SAVE" }),
  });
  expect(
    res.status,
    `the screen sends ${verb} and the module does not answer it`,
  ).toBe(200);

  // And it saved, rather than answering 200 and doing nothing.
  const after = await app.request("http://localhost/api/shop/settings", {
    headers,
  });
  const { settings } = (await after.json()) as {
    settings: { orderPrefix: string };
  };
  expect(settings.orderPrefix).toBe("SAVE");
});

test("the settings a shop starts with are a working shop", async () => {
  const res = await app.request("http://localhost/api/shop/settings", {
    headers,
  });
  const { settings } = (await res.json()) as {
    settings: {
      currency: string;
      pricesIncludeTax: boolean;
      hostedStorefront: boolean;
      allowedOrigins: string[];
    };
  };
  expect(settings.currency).toBe("USD");
  expect(settings.pricesIncludeTax).toBe(false);
  expect(settings.hostedStorefront).toBe(true);
  expect(settings.allowedOrigins).toEqual([]);
});

test("allowed sites are stored as hosts, and typos are refused rather than kept", async () => {
  // Refused by name, not dropped: a typo left out with a 200 was a storefront
  // that mysteriously did not work on the site somebody meant.
  const typo = await app.request("http://localhost/api/shop/settings", {
    method: "PUT",
    headers,
    body: JSON.stringify({
      allowedOrigins: ["https://shop.example.com", "not a website"],
    }),
  });
  expect(typo.status).toBe(400);
  expect(((await typo.json()) as { error: string }).error).toContain(
    "allowedOrigins[1]",
  );

  const res = await app.request("http://localhost/api/shop/settings", {
    method: "PUT",
    headers,
    body: JSON.stringify({
      allowedOrigins: [
        "https://shop.example.com/products?page=2",
        "  WWW.EXAMPLE.COM  ",
        "*.example.org",
        "",
      ],
      currency: "gbp",
      pricesIncludeTax: true,
    }),
  });
  const { settings } = (await res.json()) as {
    settings: {
      allowedOrigins: string[];
      currency: string;
      pricesIncludeTax: boolean;
    };
  };

  expect(settings.allowedOrigins).toEqual([
    "shop.example.com",
    "www.example.com",
    "*.example.org",
  ]);
  expect(settings.currency).toBe("GBP");
  expect(settings.pricesIncludeTax).toBe(true);
});

test("the product list says which collections each product is in", async () => {
  // The product screen ticks these boxes. Without them on the list payload it
  // would show every collection unticked and silently clear them on save.
  const made = await post("/api/shop/categories", {
    name: `Autumn ${suffix}`,
    kind: "collection",
  });
  const { category: autumn } = (await made.json()) as {
    category: { id: string };
  };

  const inIt = await product(`Filed ${suffix}`);
  const notInIt = await product(`Unfiled ${suffix}`);
  await app.request(
    `http://localhost/api/shop/products/${inIt.id}/collections`,
    {
      method: "PUT",
      headers,
      body: JSON.stringify({ collectionIds: [autumn.id] }),
    },
  );

  const res = await app.request(
    "http://localhost/api/shop/products?perPage=100",
    { headers },
  );
  const { products } = (await res.json()) as {
    products: { id: string; collectionIds: string[] }[];
  };
  expect(products.find((p) => p.id === inIt.id)?.collectionIds).toEqual([
    autumn.id,
  ]);
  // The asymmetry is the test: a payload that says "everything" passes the
  // line above and fails this one.
  expect(products.find((p) => p.id === notInIt.id)?.collectionIds).toEqual([]);
});

test("the catalogue can be filtered by category, kind of thing and what it is", async () => {
  // Searching by name finds what somebody can already name. A shopkeeper
  // asking "everything in Chairs that is still a draft" has no name to type.
  const madeCat = await post("/api/shop/categories", {
    name: `Chairs ${suffix}`,
  });
  const { category } = (await madeCat.json()) as { category: { id: string } };

  const inIt = await product(`Stool ${suffix}`);
  await app.request(`http://localhost/api/shop/products/${inIt.id}`, {
    method: "PATCH",
    headers,
    body: JSON.stringify({ categoryId: category.id }),
  });
  const notInIt = await product(`Lamp ${suffix}`);

  const byCategory = await app.request(
    `http://localhost/api/shop/products?categoryId=${category.id}&perPage=100`,
    { headers },
  );
  const ids = (
    (await byCategory.json()) as { products: { id: string }[] }
  ).products.map((p) => p.id);
  expect(ids).toContain(inIt.id);
  // The asymmetry is the test: a filter that ignores its argument passes the
  // line above and fails this one.
  expect(ids).not.toContain(notInIt.id);

  const byKind = await app.request(
    "http://localhost/api/shop/products?kind=service&perPage=100",
    { headers },
  );
  const serviceIds = (
    (await byKind.json()) as { products: { id: string }[] }
  ).products.map((p) => p.id);
  expect(serviceIds).not.toContain(inIt.id);
});

test("the catalogue can be ordered by price, cheapest variant first", async () => {
  // Price lives on the variants, and a product with several is worth what its
  // cheapest one costs — which is the number somebody scanning the column is
  // comparing.
  const dear = await product(`Zzz dear ${suffix}`, { priceCents: 90_000 });
  const cheap = await product(`Aaa cheap ${suffix}`, { priceCents: 100 });

  const asc = await app.request(
    "http://localhost/api/shop/products?sort=price&perPage=100",
    { headers },
  );
  const ids = ((await asc.json()) as { products: { id: string }[] }).products
    .map((p) => p.id)
    .filter((id) => id === dear.id || id === cheap.id);
  expect(ids).toEqual([cheap.id, dear.id]);

  const down = await app.request(
    "http://localhost/api/shop/products?sort=price&dir=desc&perPage=100",
    { headers },
  );
  const reversed = (
    (await down.json()) as { products: { id: string }[] }
  ).products
    .map((p) => p.id)
    .filter((id) => id === dear.id || id === cheap.id);
  // Both directions, because an order-by that ignores `dir` passes the first
  // half and is wrong for half the presses.
  expect(reversed).toEqual([dear.id, cheap.id]);
});

test("the products list takes the ordering word the rest of the product uses", async () => {
  // Same fixture, same assertion as `dir=desc` above — `order` is the shared
  // list machinery's word for the same thing, and both have to keep working.
  const dear = await product(`Zzz dear ${suffix}`, { priceCents: 90_000 });
  const cheap = await product(`Aaa cheap ${suffix}`, { priceCents: 100 });

  const down = await app.request(
    "http://localhost/api/shop/products?sort=price&order=desc&perPage=100",
    { headers },
  );
  const reversed = (
    (await down.json()) as { products: { id: string }[] }
  ).products
    .map((p) => p.id)
    .filter((id) => id === dear.id || id === cheap.id);
  expect(reversed).toEqual([dear.id, cheap.id]);
});

test("a sort nobody offers falls back to the name", async () => {
  const res = await app.request(
    "http://localhost/api/shop/products?sort=;drop%20table&perPage=100",
    { headers },
  );
  // Not an error and not interpolated: an unknown sort is the default one.
  expect(res.status).toBe(200);
});

test("a prototype property is not a sort field either", async () => {
  // `{}["constructor"]` is `Object`, not undefined — a `??` fallback never
  // sees it. This has to fall back to the default (name, ascending) exactly
  // like an unknown field does, not hand a function to the query builder.
  const zzz = await product(`Zzz constructor-test ${suffix}`);
  const aaa = await product(`Aaa constructor-test ${suffix}`);

  const res = await app.request(
    "http://localhost/api/shop/products?sort=constructor&perPage=100",
    { headers },
  );
  expect(res.status).toBe(200);
  const ids = ((await res.json()) as { products: { id: string }[] }).products
    .map((p) => p.id)
    .filter((id) => id === zzz.id || id === aaa.id);
  expect(ids).toEqual([aaa.id, zzz.id]);
});

test("deleting a collection stops the sale on it rather than widening it", async () => {
  const made = await post("/api/shop/categories", {
    name: "Clearance",
    kind: "collection",
  });
  const { category } = (await made.json()) as { category: { id: string } };

  const inIt = await product("Half price chair");
  const notInIt = await product("Full price chair");
  await app.request(
    `http://localhost/api/shop/products/${inIt.id}/collections`,
    {
      method: "PUT",
      headers,
      body: JSON.stringify({ collectionIds: [category.id] }),
    },
  );

  // A sale, not a code: nobody types this, so nothing narrows it but its scope.
  await db.insert(shopDiscounts).values({
    organizationId: orgId,
    code: null,
    kind: "percent",
    value: 2000,
    collectionId: category.id,
    startsAt: new Date(Date.now() - 60_000),
  });
  expect(await runningSale(orgId, 10_000, [inIt.id])).toMatchObject({
    value: 2000,
  });
  expect(await runningSale(orgId, 10_000, [notInIt.id])).toBeNull();

  // Deleting the collection takes the memberships with it, which leaves the
  // sale pointing at a collection that is gone. It must then come off nothing
  // — a scope that fails open is 20% off the whole shop, running on a window
  // nobody can see any more because the collection it named is not there.
  const removed = await app.request(
    `http://localhost/api/shop/categories/${category.id}`,
    { method: "DELETE", headers },
  );
  expect(removed.status).toBe(200);

  expect(await runningSale(orgId, 10_000, [inIt.id])).toBeNull();
  expect(await runningSale(orgId, 10_000, [notInIt.id])).toBeNull();
});

test("an edit of the wrong kind is refused by name, not answered 200 with nothing changed", async () => {
  const send = (method: string, path: string, body: unknown) =>
    app.request(`http://localhost${path}`, {
      method,
      headers,
      body: JSON.stringify(body),
    });

  const made = await send("POST", "/api/shop/products", {
    name: `Refusals ${suffix}`,
    priceCents: 1200,
  });
  expect(made.status).toBe(201);
  const { product } = (await made.json()) as { product: { id: string } };

  // Each of these used to keep the old value (or clear it) and say it saved.
  for (const wrong of [
    { name: {} },
    { name: " " },
    { slug: [] },
    { status: "live" },
    { categoryId: "shoes" },
    { weightGrams: ["500"] },
    { externalCheckoutUrl: "http://example.test/buy" },
  ]) {
    const res = await send("PATCH", `/api/shop/products/${product.id}`, wrong);
    expect(res.status, JSON.stringify(wrong)).toBe(400);
  }

  const code = await send("POST", "/api/shop/discounts", {
    code: `refuse${suffix}`,
    kind: "percent",
    value: 500,
  });
  expect(code.status).toBe(201);
  const { discount } = (await code.json()) as { discount: { id: string } };
  // What a code is worth is fixed once made, and now it says so.
  for (const wrong of [
    { value: 900 },
    { active: "no" },
    { maxRedemptions: {} },
  ]) {
    const res = await send(
      "PATCH",
      `/api/shop/discounts/${discount.id}`,
      wrong,
    );
    expect(res.status, JSON.stringify(wrong)).toBe(400);
  }
  const off = await send("PATCH", `/api/shop/discounts/${discount.id}`, {
    active: false,
  });
  expect(off.status).toBe(200);
});

test("a variant edit with a wrongly typed value is refused and leaves it as it was", async () => {
  const p = await product(`Typed ${suffix}`);
  const send = (body: unknown) =>
    app.request(`http://localhost/api/shop/variants/${p.variantId}`, {
      method: "PATCH",
      headers,
      body: JSON.stringify(body),
    });
  expect((await send({ sku: `SKU-${suffix}`, costCents: 900 })).status).toBe(
    200,
  );

  // Each used to drop the bad field, save the good one beside it and say 200.
  for (const wrong of [
    { priceCents: 100, sku: [] },
    { priceCents: 100, costCents: "lots" },
    { priceCents: 100, barcode: {} },
    { priceCents: 100, preorderNote: ["soon"] },
  ]) {
    const res = await send(wrong);
    expect([wrong, res.status]).toEqual([wrong, 400]);
  }
  const [variant] = await db
    .select()
    .from(shopVariants)
    .where(eq(shopVariants.id, p.variantId));
  expect(variant?.priceCents).toBe(2500);
  expect(variant?.sku).toBe(`SKU-${suffix}`);
  expect(variant?.costCents).toBe(900);
});

test("a product made with a wrongly typed value is refused, not made without it", async () => {
  for (const wrong of [
    { categoryId: {} },
    { weightGrams: "heavy" },
    { stockQty: [5] },
  ]) {
    const name = `Unmade ${suffix} ${Object.keys(wrong)[0]}`;
    const res = await post("/api/shop/products", {
      name,
      priceCents: 1000,
      ...wrong,
    });
    expect([wrong, res.status]).toEqual([wrong, 400]);
    const made = await db
      .select({ id: shopProducts.id })
      .from(shopProducts)
      .where(eq(shopProducts.name, name));
    expect(made).toEqual([]);
  }
});

const call = (path: string, method: string, body: unknown) =>
  app.request(`http://localhost${path}`, {
    method,
    headers,
    body: JSON.stringify(body),
  });

/**
 * What a product's edit does not write is said, not dropped.
 *
 * The create takes a first price, cost and stock, and the read answers with
 * the variants and collections; each sent to the edit was answered 200 and
 * kept as it was. The screen sends its own fields and none of these.
 */
test("a product's price, stock or collections sent to its edit are refused by name", async () => {
  const made = await product(`Edited ${suffix}`);
  for (const [field, value] of [
    ["priceCents", 9_900],
    ["stockQty", 4],
    ["kind", "digital"],
    ["collectionIds", []],
  ] as const) {
    const res = await call(`/api/shop/products/${made.id}`, "PATCH", {
      name: "Half saved",
      [field]: value,
    });
    expect([field, res.status]).toEqual([field, 400]);
    expect(((await res.json()) as { error: string }).error).toContain(field);
  }
  const [row] = await db
    .select()
    .from(shopProducts)
    .where(eq(shopProducts.id, made.id));
  expect(row?.name).toBe(`Edited ${suffix}`);
});

/**
 * A variant's name, stock and presale count come from elsewhere.
 *
 * Each was answered 200 and kept; a negative presale limit was skipped; an
 * edit with nothing it writes answered `{updated: 0}`. And a SKU sent as null
 * now clears, as the barcode beside it always did.
 */
test("a variant's edit refuses what it does not write, and null clears a SKU", async () => {
  const made = await product(`Variant edit ${suffix}`);
  const path = `/api/shop/variants/${made.variantId}`;
  expect((await call(path, "PATCH", { sku: `VE-${suffix}` })).status).toBe(200);
  for (const [field, body] of [
    ["name", { costCents: 100, name: "Large" }],
    ["stockQty", { costCents: 100, stockQty: 9 }],
    ["preorderSold", { costCents: 100, preorderSold: 0 }],
    ["preorderLimit", { preorderLimit: -1 }],
    ["nothing", {}],
  ] as const) {
    const res = await call(path, "PATCH", body);
    expect([field, res.status]).toEqual([field, 400]);
    if (field !== "nothing") {
      expect(((await res.json()) as { error: string }).error).toContain(field);
    }
  }
  expect((await call(path, "PATCH", { sku: null })).status).toBe(200);
  const [row] = await db
    .select()
    .from(shopVariants)
    .where(eq(shopVariants.id, made.variantId));
  expect(row?.sku).toBeNull();
  expect(row?.costCents).not.toBe(100);
});

/**
 * Leaving the collections out is not "none", and a category's place is fixed.
 *
 * A body without `collectionIds` took the product out of every collection
 * with a 200. A category's parent and kind sent to its edit were answered
 * 200 and kept, and an emptied name beside another change was skipped.
 */
test("collections left out, and a category's parent or kind, are refused", async () => {
  const made = await product(`Collected ${suffix}`);
  const res = await call(
    `/api/shop/products/${made.id}/collections`,
    "PUT",
    {},
  );
  expect(res.status).toBe(400);
  expect(((await res.json()) as { error: string }).error).toContain(
    "collectionIds",
  );

  const category = (await (
    await post("/api/shop/categories", { name: `Placed ${suffix}` })
  ).json()) as { category: { id: string } };
  for (const [field, body] of [
    ["parentId", { position: 3, parentId: crypto.randomUUID() }],
    ["kind", { position: 3, kind: "collection" }],
    ["name", { position: 3, name: "" }],
  ] as const) {
    const refused = await call(
      `/api/shop/categories/${category.category.id}`,
      "PATCH",
      body,
    );
    expect([field, refused.status]).toEqual([field, 400]);
    expect(((await refused.json()) as { error: string }).error).toContain(
      field,
    );
  }
});

/**
 * An emptied order prefix is refused.
 *
 * It kept the old one and answered 200, and the screen sends the whole row
 * back — so only a box somebody cleared arrives empty.
 */
test("an emptied order prefix is refused, not quietly kept", async () => {
  const res = await call("/api/shop/settings", "PATCH", { orderPrefix: " " });
  expect(res.status).toBe(400);
  expect(((await res.json()) as { error: string }).error).toContain(
    "orderPrefix",
  );
  // The screen's whole-row save still works.
  const read = (await (
    await app.request("http://localhost/api/shop/settings", { headers })
  ).json()) as { settings: Record<string, unknown> };
  const saved = await call("/api/shop/settings", "PATCH", read.settings);
  expect(saved.status).toBe(200);
  // And chooses no currency by sending back the one that was there: the
  // shop goes on following the business until somebody picks another.
  const chose = async (res: Response) =>
    ((await res.json()) as { settings: { currencyChosen: boolean } }).settings
      .currencyChosen;
  expect(await chose(saved)).toBe(read.settings.currencyChosen as boolean);
  const was = read.settings.currency as string;
  const other = was === "EUR" ? "GBP" : "EUR";
  expect(
    await chose(await call("/api/shop/settings", "PATCH", { currency: other })),
  ).toBe(true);
  await call("/api/shop/settings", "PATCH", { currency: was });
});

/**
 * A sale's start can be moved, as its end can; what it has been used is
 * counted.
 *
 * `startsAt` is taken on the way in and was answered 200 on the edit and kept
 * as it was, so a sale moved back a week still began on the old day. An edit
 * with nothing it writes answered `{updated: 0}`.
 */
test("a discount's start can be moved, and its count and an empty edit are refused", async () => {
  const made = await post("/api/shop/discounts", {
    code: `start${suffix}`,
    kind: "percent",
    value: 500,
  });
  const { discount } = (await made.json()) as { discount: { id: string } };
  const path = `/api/shop/discounts/${discount.id}`;
  expect((await call(path, "PATCH", { startsAt: "2027-03-01" })).status).toBe(
    200,
  );
  const [row] = await db
    .select()
    .from(shopDiscounts)
    .where(eq(shopDiscounts.id, discount.id));
  expect(row?.startsAt?.toISOString().slice(0, 10)).toBe("2027-03-01");

  const counted = await call(path, "PATCH", { active: false, redemptions: 0 });
  expect(counted.status).toBe(400);
  expect(((await counted.json()) as { error: string }).error).toContain(
    "redemptions",
  );
  expect((await call(path, "PATCH", {})).status).toBe(400);
});

/**
 * A timed price's hours, in the words the create takes them in.
 *
 * The create reads `start` and `end` beside `startMinute` and `endMinute`;
 * the edit read only the second pair, so `{ start: "13:00" }` was answered
 * 200 and the offer kept its old hours.
 */
test("a timed price's hours can be moved by the names the create takes", async () => {
  const made = await post("/api/shop/price-windows", {
    name: `Lunch ${suffix}`,
    weekdays: [1, 2, 3],
    start: "12:00",
    end: "14:00",
    atTill: true,
  });
  expect(made.status).toBe(201);
  const { window } = (await made.json()) as { window: { id: string } };
  const moved = await call(`/api/shop/price-windows/${window.id}`, "PUT", {
    start: "13:00",
    end: "15:30",
  });
  expect(moved.status).toBe(200);
  const { window: after } = (await moved.json()) as {
    window: { startMinute: number; endMinute: number };
  };
  expect([after.startMinute, after.endMinute]).toEqual([780, 930]);
});

/**
 * A refused discount is refused in words a person can act on.
 *
 * A sale with no figure came back "value must be basis points (1000 is 10%)",
 * and an amount off "value must be integer cents": how the figure is stored,
 * shown on the Discounts screen to somebody who had left a box empty.
 */
test("a discount with no figure is refused without naming a stored unit", async () => {
  for (const kind of ["percent", "fixed"]) {
    const res = await post("/api/shop/discounts", {
      code: null,
      kind,
      value: 0,
    });
    expect(res.status).toBe(400);
    const { error } = (await res.json()) as { error: string };
    expect(error).toStartWith(
      kind === "percent" ? "enter a percentage" : "enter an amount",
    );
    expect(error).not.toMatch(/basis points|cents|value must/);
  }
});
