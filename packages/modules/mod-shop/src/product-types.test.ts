import { afterAll, beforeAll, expect, test } from "bun:test";
import { auth } from "@sentrello/auth";
import { signUpAsOwner } from "@sentrello/auth/testing";
import { db, eq, inArray, schema } from "@sentrello/db";
import { runModuleMigrations } from "@sentrello/db/module-migrations";
import { dropOrganization, makeOrganization } from "@sentrello/db/testing";
import { registerForTest } from "@sentrello/module-sdk";
import shopModule from "./index";
import { combinations, saidAbout, variantName } from "./product-types";
import {
  shopAttributeValues,
  shopAttributes,
  shopOptionValues,
  shopOptions,
  shopProductAttributeValues,
  shopProductTypeAttributes,
  shopProductTypes,
  shopProducts,
  shopVariantValues,
  shopVariants,
} from "./schema";
import { shopAuditLog } from "./schema-sales";

/**
 * Product types and attributes — the shirt in three colours and four sizes.
 *
 * The arithmetic of a grid is the easy part; what these are actually about is
 * that regenerating one does not throw away what a business has been
 * maintaining, and that nothing here reaches another organization's
 * vocabulary.
 */

const suffix = crypto.randomUUID().slice(0, 8);
const OTHER_ORG = `other-org-${suffix}`;
const email = `types-${suffix}@example.test`;
const app = registerForTest(shopModule);

let orgId: string;
let headers: Headers;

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
  const cookie = signUp.headers.get("set-cookie");
  if (!cookie) throw new Error("sign-up returned no session cookie");
  headers = new Headers({ cookie, "content-type": "application/json" });

  const org = await auth.api.createOrganization({
    body: { name: `Types ${suffix}`, slug: `types-${suffix}` },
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
  const ids = products.map((p) => p.id);

  if (ids.length) {
    const variants = await db
      .select({ id: shopVariants.id })
      .from(shopVariants)
      .where(inArray(shopVariants.productId, ids));
    if (variants.length) {
      await db.delete(shopVariantValues).where(
        inArray(
          shopVariantValues.variantId,
          variants.map((v) => v.id),
        ),
      );
      await db.delete(shopVariants).where(
        inArray(
          shopVariants.id,
          variants.map((v) => v.id),
        ),
      );
    }
    const options = await db
      .select({ id: shopOptions.id })
      .from(shopOptions)
      .where(inArray(shopOptions.productId, ids));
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
    await db
      .delete(shopProductAttributeValues)
      .where(inArray(shopProductAttributeValues.productId, ids));
    await db.delete(shopProducts).where(inArray(shopProducts.id, ids));
  }

  const attributes = await db
    .select({ id: shopAttributes.id })
    .from(shopAttributes)
    .where(eq(shopAttributes.organizationId, orgId));
  if (attributes.length) {
    await db.delete(shopAttributeValues).where(
      inArray(
        shopAttributeValues.attributeId,
        attributes.map((a) => a.id),
      ),
    );
  }
  const types = await db
    .select({ id: shopProductTypes.id })
    .from(shopProductTypes)
    .where(eq(shopProductTypes.organizationId, orgId));
  if (types.length) {
    await db.delete(shopProductTypeAttributes).where(
      inArray(
        shopProductTypeAttributes.productTypeId,
        types.map((t) => t.id),
      ),
    );
  }
  await db
    .delete(shopProductTypes)
    .where(eq(shopProductTypes.organizationId, orgId));
  await db
    .delete(shopAttributes)
    .where(eq(shopAttributes.organizationId, orgId));
  await db.delete(shopAuditLog).where(eq(shopAuditLog.organizationId, orgId));

  /**
   * And the organization itself.
   *
   * Not housekeeping. The scheduling module's public booking pages work out
   * "which business is this" by there being exactly one organization, so a
   * test that leaves one behind fails a different module's entire suite — as
   * this one did, twenty-two tests in a package it never touches.
   */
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

test("a grid is every combination, grouped by the first attribute", () => {
  expect(
    combinations([
      ["Blue", "Red"],
      ["S", "M", "L"],
    ]),
  ).toEqual([
    ["Blue", "S"],
    ["Blue", "M"],
    ["Blue", "L"],
    ["Red", "S"],
    ["Red", "M"],
    ["Red", "L"],
  ]);
  // A product with no options still has to produce exactly one thing to sell.
  expect(combinations([])).toEqual([[]]);
  expect(variantName(["Blue", "M"])).toBe("Blue / M");
  expect(variantName([])).toBeNull();
});

const makeAttribute = async (name: string, values: string[]) => {
  const res = await app.request("http://localhost/api/shop/attributes", {
    method: "POST",
    headers,
    body: JSON.stringify({ name, inputType: "dropdown", values }),
  });
  expect(res.status).toBe(201);
  return ((await res.json()) as { attribute: { id: string } }).attribute.id;
};

const valuesOf = async (attributeId: string) =>
  db
    .select()
    .from(shopAttributeValues)
    .where(eq(shopAttributeValues.attributeId, attributeId));

const makeProduct = async (name: string, productTypeId?: string) => {
  const res = await app.request("http://localhost/api/shop/products", {
    method: "POST",
    headers,
    body: JSON.stringify({ name, priceCents: 2500, productTypeId }),
  });
  return ((await res.json()) as { product: { id: string } }).product.id;
};

test("three colours and four sizes is twelve things to sell", async () => {
  const colour = await makeAttribute("Colour", ["Blue", "Red", "Green"]);
  const size = await makeAttribute("Size", ["S", "M", "L", "XL"]);

  const typeRes = await app.request("http://localhost/api/shop/product-types", {
    method: "POST",
    headers,
    body: JSON.stringify({ name: "Shirt", hasVariants: true }),
  });
  const { productType } = (await typeRes.json()) as {
    productType: { id: string };
  };

  const assigned = await app.request(
    `http://localhost/api/shop/product-types/${productType.id}/attributes`,
    {
      method: "PUT",
      headers,
      body: JSON.stringify({
        attributes: [
          { attributeId: colour, scope: "variant" },
          { attributeId: size, scope: "variant" },
        ],
      }),
    },
  );
  expect(assigned.status).toBe(200);

  const productId = await makeProduct("Work shirt", productType.id);
  const colours = await valuesOf(colour);
  const sizes = await valuesOf(size);

  const gen = await app.request(
    `http://localhost/api/shop/products/${productId}/generate-variants`,
    {
      method: "POST",
      headers,
      body: JSON.stringify({
        priceCents: 3200,
        attributes: [
          { attributeId: colour, valueIds: colours.map((v) => v.id) },
          { attributeId: size, valueIds: sizes.map((v) => v.id) },
        ],
      }),
    },
  );
  expect(gen.status).toBe(200);

  const variants = await db
    .select()
    .from(shopVariants)
    .where(eq(shopVariants.productId, productId));
  // Twelve, plus the one every product is created with.
  expect(variants.filter((v) => v.active && v.name).length).toBe(12);
  expect(variants.some((v) => v.name === "Blue / S")).toBe(true);
  expect(variants.some((v) => v.name === "Green / XL")).toBe(true);
  expect(
    variants.filter((v) => v.name).every((v) => v.priceCents === 3200),
  ).toBe(true);
});

test("regenerating keeps the prices and stock somebody has been maintaining", async () => {
  const colour = await makeAttribute("Finish", ["Matt", "Gloss"]);
  const productId = await makeProduct("Paint");
  const finishes = await valuesOf(colour);

  const generate = (valueIds: string[]) =>
    app.request(
      `http://localhost/api/shop/products/${productId}/generate-variants`,
      {
        method: "POST",
        headers,
        body: JSON.stringify({
          priceCents: 1000,
          attributes: [{ attributeId: colour, valueIds }],
        }),
      },
    );

  await generate(finishes.map((v) => v.id));

  const [matt] = await db
    .select()
    .from(shopVariants)
    .where(eq(shopVariants.name, "Matt"));
  await db
    .update(shopVariants)
    .set({ priceCents: 4500, stockQty: 7, sku: "PAINT-MATT" })
    .where(eq(shopVariants.id, matt?.id ?? ""));

  // The same grid again — somebody added a third finish and pressed the button.
  const third = await app.request(
    `http://localhost/api/shop/attributes/${colour}/values`,
    { method: "POST", headers, body: JSON.stringify({ name: "Satin" }) },
  );
  expect(third.status).toBe(201);
  const all = await valuesOf(colour);
  await generate(all.map((v) => v.id));

  const live = (
    await db
      .select()
      .from(shopVariants)
      .where(eq(shopVariants.productId, productId))
  ).filter((v) => v.active && v.name);

  // The one on the shelf, not merely a row that still exists: a rebuilt grid
  // that quietly replaces "Matt" with a fresh row at the list price loses the
  // price, the stock and the SKU somebody has been maintaining.
  expect(live).toHaveLength(3);
  const stillMatt = live.find((v) => v.name === "Matt");
  expect(stillMatt?.id).toBe(matt?.id ?? "");
  expect(stillMatt?.priceCents).toBe(4500);
  expect(stillMatt?.stockQty).toBe(7);
  expect(stillMatt?.sku).toBe("PAINT-MATT");
});

test("a combination that goes away is retired, not deleted", async () => {
  // An order line points at a variant. A receipt that cannot say what was
  // bought is worse than a row nobody sells any more.
  const attribute = await makeAttribute("Length", ["Short", "Long"]);
  const productId = await makeProduct("Cable");
  const values = await valuesOf(attribute);

  const generate = (valueIds: string[]) =>
    app.request(
      `http://localhost/api/shop/products/${productId}/generate-variants`,
      {
        method: "POST",
        headers,
        body: JSON.stringify({
          priceCents: 900,
          attributes: [{ attributeId: attribute, valueIds }],
        }),
      },
    );

  await generate(values.map((v) => v.id));
  await generate([values[0]?.id ?? ""]);

  const rows = await db
    .select()
    .from(shopVariants)
    .where(eq(shopVariants.productId, productId));
  const long = rows.find((v) => v.name === "Long");
  expect(long).toBeTruthy();
  expect(long?.active).toBe(false);
});

test("a grid that would run away is refused", async () => {
  const productId = await makeProduct("Too much");
  const attributes = await Promise.all(
    ["A", "B", "C", "D"].map((letter) =>
      makeAttribute(
        `Axis ${letter} ${suffix}`,
        Array.from({ length: 10 }, (_, i) => `${letter}${i}`),
      ),
    ),
  );
  const picked = await Promise.all(
    attributes.map(async (id) => ({
      attributeId: id,
      valueIds: (await valuesOf(id)).map((v) => v.id),
    })),
  );

  const res = await app.request(
    `http://localhost/api/shop/products/${productId}/generate-variants`,
    {
      method: "POST",
      headers,
      body: JSON.stringify({ priceCents: 100, attributes: picked }),
    },
  );
  expect(res.status).toBe(400);
  expect((await res.json()).error).toContain("10000");
});

test("another business's vocabulary cannot be used here", async () => {
  const [theirs] = await db
    .insert(shopAttributes)
    .values({
      organizationId: OTHER_ORG,
      name: "Theirs",
      slug: `theirs-${suffix}`,
      inputType: "dropdown",
    })
    .returning();
  const [theirValue] = await db
    .insert(shopAttributeValues)
    .values({
      attributeId: theirs?.id ?? "",
      name: "Secret",
      slug: "secret",
    })
    .returning();

  const productId = await makeProduct("Ours");
  const res = await app.request(
    `http://localhost/api/shop/products/${productId}/generate-variants`,
    {
      method: "POST",
      headers,
      body: JSON.stringify({
        priceCents: 100,
        attributes: [{ attributeId: theirs?.id, valueIds: [theirValue?.id] }],
      }),
    },
  );
  expect(res.status).toBe(400);

  const options = await db
    .select()
    .from(shopOptions)
    .where(eq(shopOptions.productId, productId));
  expect(options).toHaveLength(0);

  await db
    .delete(shopAttributeValues)
    .where(eq(shopAttributeValues.attributeId, theirs?.id ?? ""));
  await db
    .delete(shopAttributes)
    .where(eq(shopAttributes.id, theirs?.id ?? ""));
});

test("a product records what its type says is known about it", async () => {
  const material = await makeAttribute("Material", ["Cotton", "Linen"]);
  const care = await app.request("http://localhost/api/shop/attributes", {
    method: "POST",
    headers,
    body: JSON.stringify({ name: "Care", inputType: "text" }),
  });
  const careId = ((await care.json()) as { attribute: { id: string } })
    .attribute.id;

  const productId = await makeProduct("Tea towel");
  const materials = await valuesOf(material);

  const res = await app.request(
    `http://localhost/api/shop/products/${productId}`,
    {
      method: "PATCH",
      headers,
      body: JSON.stringify({
        attributes: [
          { attributeId: material, valueId: materials[0]?.id },
          { attributeId: careId, value: "Wash at 40" },
          // Not one of this attribute's values: it must not be stored, or the
          // product shows a field with nothing in it and no explanation.
          { attributeId: material, valueId: crypto.randomUUID() },
        ],
      }),
    },
  );
  expect(res.status).toBe(200);

  const stored = await db
    .select()
    .from(shopProductAttributeValues)
    .where(eq(shopProductAttributeValues.productId, productId));
  expect(stored).toHaveLength(2);
  expect(stored.find((r) => r.attributeId === careId)?.plainValue).toBe(
    "Wash at 40",
  );
  expect(stored.find((r) => r.attributeId === material)?.valueId).toBe(
    materials[0]?.id,
  );

  /*
   * And now something reads them back, which nothing did.
   *
   * The route stored and validated these from the day product types arrived and
   * no query anywhere asked what a product said: the catalogue list could not
   * show them, so the editor had nothing to fill in and no way to send one, and
   * the storefront had no idea they existed. A business could record every
   * author in a bookshop and show none of them.
   */
  const listed = await app.request("http://localhost/api/shop/products", {
    headers,
  });
  const { products } = (await listed.json()) as {
    products: {
      id: string;
      attributes: {
        attributeName: string;
        valueId: string | null;
        value: string;
      }[];
    }[];
  };
  const said = products.find((p) => p.id === productId)?.attributes ?? [];
  expect(said.find((a) => a.attributeName === "Care")?.value).toBe(
    "Wash at 40",
  );
  // A list value comes back by its label, which is the thing to draw, and by
  // its id, which is what the control has to select.
  const chosen = said.find((a) => a.attributeName === "Material");
  expect(chosen?.valueId).toBe(materials[0]?.id);
  expect(chosen?.value).toBe(materials[0]?.name);

  // And the customer's own page prints them.
  const page = await saidAbout(productId);
  expect(page.map((row) => row.name).sort()).toEqual(["Care", "Material"]);
  expect(page.find((row) => row.name === "Care")?.value).toBe("Wash at 40");
});

/**
 * Attribute values of the wrong shape are refused, by name, before anything
 * is touched. They were read inside the save after the old values had been
 * deleted, so `{}` for the list wiped what the product said and answered 200,
 * and `{}` for one value was a field quietly left empty.
 */
test("attribute values of the wrong shape are refused and nothing is wiped", async () => {
  const care = await app.request("http://localhost/api/shop/attributes", {
    method: "POST",
    headers,
    body: JSON.stringify({ name: "Fabric care", inputType: "text" }),
  });
  const careId = ((await care.json()) as { attribute: { id: string } })
    .attribute.id;
  const productId = await makeProduct("Apron");
  const saved = await app.request(
    `http://localhost/api/shop/products/${productId}`,
    {
      method: "PATCH",
      headers,
      body: JSON.stringify({
        attributes: [{ attributeId: careId, value: "Wash at 30" }],
      }),
    },
  );
  expect(saved.status).toBe(200);

  for (const [attributes, field] of [
    [{}, "attributes"],
    [[{ attributeId: careId, value: { text: "x" } }], "attributes[0].value"],
    [[{ attributeId: {}, value: "x" }], "attributes[0].attributeId"],
  ] as const) {
    const res = await app.request(
      `http://localhost/api/shop/products/${productId}`,
      { method: "PATCH", headers, body: JSON.stringify({ attributes }) },
    );
    expect([field, res.status]).toEqual([field, 400]);
    expect(((await res.json()) as { error: string }).error).toContain(field);
  }
  const stored = await db
    .select()
    .from(shopProductAttributeValues)
    .where(eq(shopProductAttributeValues.productId, productId));
  expect(stored.map((r) => r.plainValue)).toEqual(["Wash at 30"]);

  // And a product refused on the way in is not made at all: it was inserted
  // first, and the attributes read after.
  const ghost = `Ghost ${suffix}`;
  const made = await app.request("http://localhost/api/shop/products", {
    method: "POST",
    headers,
    body: JSON.stringify({ name: ghost, priceCents: 100, attributes: {} }),
  });
  expect(made.status).toBe(400);
  expect(
    await db
      .select({ id: shopProducts.id })
      .from(shopProducts)
      .where(eq(shopProducts.name, ghost)),
  ).toHaveLength(0);
});

test("an attribute in use cannot be deleted out from under a product", async () => {
  const attribute = await makeAttribute("Origin", ["UK", "EU"]);
  const productId = await makeProduct("Cheese");
  const values = await valuesOf(attribute);

  await app.request(`http://localhost/api/shop/products/${productId}`, {
    method: "PATCH",
    headers,
    body: JSON.stringify({
      attributes: [{ attributeId: attribute, valueId: values[0]?.id }],
    }),
  });

  const res = await app.request(
    `http://localhost/api/shop/attributes/${attribute}`,
    { method: "DELETE", headers },
  );
  expect(res.status).toBe(409);

  const still = await db
    .select()
    .from(shopAttributes)
    .where(eq(shopAttributes.id, attribute));
  expect(still).toHaveLength(1);
});

test("who changed what is recorded, and never with the key they used", async () => {
  // "Who dropped the price of this to £4" had no answer before this; and the
  // log must not quietly become a second copy of the payment credentials.
  const productId = await makeProduct("Audited");
  const [variant] = await db
    .select()
    .from(shopVariants)
    .where(eq(shopVariants.productId, productId));

  await app.request(`http://localhost/api/shop/variants/${variant?.id}`, {
    method: "PATCH",
    headers,
    body: JSON.stringify({ priceCents: 400 }),
  });

  const connected = await app.request(
    "http://localhost/api/shop/payments/stripe/test",
    {
      method: "PUT",
      headers,
      body: JSON.stringify({
        publicKey: "pk_test_visible",
        secretKey: "sk_test_should_never_be_logged",
      }),
    },
  );
  // The instance may have no sealing secret configured, in which case saving
  // credentials is correctly refused and there is nothing to log.
  const stored = connected.status < 400;

  const rows = await db
    .select()
    .from(shopAuditLog)
    .where(eq(shopAuditLog.organizationId, orgId));

  const priced = rows.find((row) => row.path.includes("/variants/"));
  expect(priced?.method).toBe("PATCH");
  expect(priced?.userEmail).toBe(email);
  expect(priced?.detail?.priceCents).toBe(400);

  // Nothing anywhere in the log contains the secret.
  expect(JSON.stringify(rows)).not.toContain("sk_test_should_never_be_logged");
  if (stored) {
    expect(JSON.stringify(rows)).toContain("[redacted]");
  }

  // And a read is not a change: the log would be unreadable if it were.
  await app.request("http://localhost/api/shop/products", { headers });
  const after = await db
    .select()
    .from(shopAuditLog)
    .where(eq(shopAuditLog.organizationId, orgId));
  expect(after.filter((row) => row.method === "GET")).toHaveLength(0);
});

/**
 * Saving a type's attributes keeps what it was not told.
 *
 * The screen sends each attribute and its scope and never `required`, which
 * read as no — so every "Save attributes" made every attribute optional
 * again. A body without the list read as none; an attribute that is not this
 * shop's, or a variant scope on free text, was left off with a 200.
 */
test("saving a type's attributes keeps required, and refuses what it cannot keep", async () => {
  const colour = await makeAttribute(`Kept colour ${suffix}`, ["Blue"]);
  const typeRes = await app.request("http://localhost/api/shop/product-types", {
    method: "POST",
    headers,
    body: JSON.stringify({ name: `Kept ${suffix}` }),
  });
  const { productType } = (await typeRes.json()) as {
    productType: { id: string };
  };
  const save = (body: unknown) =>
    app.request(
      `http://localhost/api/shop/product-types/${productType.id}/attributes`,
      { method: "PUT", headers, body: JSON.stringify(body) },
    );
  const stored = async () =>
    db
      .select()
      .from(shopProductTypeAttributes)
      .where(eq(shopProductTypeAttributes.productTypeId, productType.id));

  expect(
    (
      await save({
        attributes: [{ attributeId: colour, scope: "product", required: true }],
      })
    ).status,
  ).toBe(200);
  // What the screen sends.
  expect(
    (await save({ attributes: [{ attributeId: colour, scope: "variant" }] }))
      .status,
  ).toBe(200);
  expect((await stored())[0]?.required).toBe(true);
  expect((await stored())[0]?.scope).toBe("variant");

  for (const [at, body] of [
    ["attributes", {}],
    [
      "attributes[0].attributeId",
      { attributes: [{ attributeId: crypto.randomUUID() }] },
    ],
  ] as const) {
    const res = await save(body);
    expect([at, res.status]).toEqual([at, 400]);
    expect(((await res.json()) as { error: string }).error).toContain(at);
  }
  expect(await stored()).toHaveLength(1);
});
