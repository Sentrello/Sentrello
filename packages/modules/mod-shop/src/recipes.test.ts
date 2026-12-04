import { afterAll, beforeAll, expect, test } from "bun:test";
import { auth } from "@sentrello/auth";
import { signUpAsOwner } from "@sentrello/auth/testing";
import { and, db, eq, schema } from "@sentrello/db";
import { runModuleMigrations } from "@sentrello/db/module-migrations";
import { registerForTest } from "@sentrello/module-sdk";
import { takeStock } from "./catalogue";
import shopModule from "./index";
import { componentsOf, takeComponents } from "./recipes";
import { shopProducts, shopVariants } from "./schema";
import {
  shopAllocations,
  shopRecipeItems,
  shopStock,
  shopWarehouses,
} from "./schema-inventory";

/**
 * What a made thing is made of, and taking it off the shelf.
 *
 * A latte is not on a shelf — milk, beans and a cup are. The two ways this can
 * be quietly wrong are both asserted here: a recipe that cannot be filled must
 * leave *nothing* claimed, and a recipe that reaches itself must be refused
 * when somebody saves it rather than when somebody sells it.
 */

const suffix = crypto.randomUUID().slice(0, 8);

let orgId: string;
let userId: string;
let headers: Headers;
let warehouseId: string;
const app = registerForTest(shopModule);

const json = async <T>(res: Response): Promise<T> => (await res.json()) as T;

/*
 * Real uuids, because `shop.allocations.order_line_id` is a uuid column.
 *
 * The first version of these tests passed `line-abc-1`, which the database
 * refused with `invalid input syntax for type uuid` — reported as a failing
 * assertion two frames away from the cause.
 */
const lineOne = crypto.randomUUID();
const lineTwo = crypto.randomUUID();
const lineThree = crypto.randomUUID();
const lineFour = crypto.randomUUID();

/** A variant of its own product, so each component is a sellable thing. */
async function aThing(name: string, priceCents = 100) {
  const [product] = await db
    .insert(shopProducts)
    .values({
      organizationId: orgId,
      name,
      slug: `${name.toLowerCase().replace(/\W+/g, "-")}-${suffix}`,
      status: "published",
    })
    .returning();
  if (!product) throw new Error("no product");
  const [variant] = await db
    .insert(shopVariants)
    .values({
      organizationId: orgId,
      productId: product.id,
      priceCents,
      trackStock: true,
    })
    .returning();
  if (!variant) throw new Error("no variant");
  return variant.id;
}

/** Put this many of it on the one shelf. */
async function shelve(variantId: string, quantity: number) {
  await db
    .insert(shopStock)
    .values({ organizationId: orgId, warehouseId, variantId, quantity })
    .onConflictDoUpdate({
      target: [shopStock.warehouseId, shopStock.variantId],
      set: { quantity },
    });
}

/** What is on the shelf and what of it is spoken for. */
async function level(variantId: string) {
  const [row] = await db
    .select()
    .from(shopStock)
    .where(
      and(
        eq(shopStock.organizationId, orgId),
        eq(shopStock.variantId, variantId),
      ),
    )
    .limit(1);
  return { quantity: row?.quantity ?? 0, allocated: row?.allocated ?? 0 };
}

const setRecipe = (
  variantId: string,
  recipe: { componentVariantId: string; quantity: number }[],
) =>
  app.request(`http://localhost/api/shop/variants/${variantId}/recipe`, {
    method: "PUT",
    headers,
    body: JSON.stringify({ recipe }),
  });

beforeAll(async () => {
  await runModuleMigrations(
    `${import.meta.dir}/../drizzle`,
    "__drizzle_migrations_mod_shop",
  );

  const signUp = await signUpAsOwner({
    email: `recipes-${suffix}@example.test`,
    password: "correct-horse-battery-staple",
    name: "Owner",
  });
  const cookie = signUp.headers.get("set-cookie");
  if (!cookie) throw new Error("sign-up returned no session cookie");
  userId = signUp.response.user.id;
  headers = new Headers({ cookie, "content-type": "application/json" });

  const org = await auth.api.createOrganization({
    body: { name: `Recipes ${suffix}`, slug: `recipes-${suffix}` },
    headers,
  });
  if (!org) throw new Error("could not create organization");
  orgId = org.id;
  await auth.api.setActiveOrganization({
    body: { organizationId: org.id },
    headers,
  });

  const [place] = await db
    .insert(shopWarehouses)
    .values({
      organizationId: orgId,
      name: `Counter ${suffix}`,
      slug: `counter-${suffix}`,
    })
    .returning();
  if (!place) throw new Error("no warehouse");
  warehouseId = place.id;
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

test("selling a made thing takes its parts and not itself", async () => {
  const latte = await aThing("Latte", 350);
  const milk = await aThing("Milk");
  const beans = await aThing("Beans");
  await shelve(milk, 1000);
  await shelve(beans, 500);
  await shelve(latte, 0);

  expect(
    (
      await setRecipe(latte, [
        { componentVariantId: milk, quantity: 200 },
        { componentVariantId: beans, quantity: 18 },
      ])
    ).status,
  ).toBe(200);

  const sold = await takeStock(orgId, lineOne, latte, 2);
  expect(sold).toBe(true);

  // Two lattes: 400 of milk, 36 of beans, and no lattes.
  expect((await level(milk)).allocated).toBe(400);
  expect((await level(beans)).allocated).toBe(36);
  expect((await level(latte)).allocated).toBe(0);
});

/**
 * The one that matters.
 *
 * A latte short of milk must not leave the beans held by a sale that never
 * happened — stock spoken for by nothing is stock a business cannot sell and
 * cannot find.
 */
test("a recipe that cannot be filled leaves nothing claimed", async () => {
  const mocha = await aThing("Mocha", 400);
  const milk = await aThing("Milk for mocha");
  const chocolate = await aThing("Chocolate");
  await shelve(milk, 1000);
  // Not enough chocolate for even one.
  await shelve(chocolate, 5);

  await setRecipe(mocha, [
    { componentVariantId: milk, quantity: 200 },
    { componentVariantId: chocolate, quantity: 30 },
  ]);

  const sold = await takeStock(orgId, lineTwo, mocha, 1);
  expect(sold).toBe(false);

  // The milk went back. This is the assertion the whole file is for.
  expect((await level(milk)).allocated).toBe(0);
  expect((await level(chocolate)).allocated).toBe(0);
  const held = await db
    .select()
    .from(shopAllocations)
    .where(eq(shopAllocations.orderLineId, lineTwo));
  expect(held).toHaveLength(0);
});

/**
 * A component with a recipe of its own is made, not held.
 *
 * A burger of (bun, patty) where a patty is (mince ×150, seasoning ×2)
 * consumes a bun, 150 mince and 2 seasoning — and no patties.
 */
test("a nested recipe flattens to what is actually on a shelf", async () => {
  const burger = await aThing("Burger", 800);
  const bun = await aThing("Bun");
  const patty = await aThing("Patty");
  const mince = await aThing("Mince");
  const seasoning = await aThing("Seasoning");
  for (const id of [bun, mince, seasoning]) await shelve(id, 1000);
  await shelve(patty, 0);

  await setRecipe(patty, [
    { componentVariantId: mince, quantity: 150 },
    { componentVariantId: seasoning, quantity: 2 },
  ]);
  await setRecipe(burger, [
    { componentVariantId: bun, quantity: 1 },
    { componentVariantId: patty, quantity: 1 },
  ]);

  const need = await componentsOf(orgId, burger, 2);
  expect(need.get(bun)).toBe(2);
  expect(need.get(mince)).toBe(300);
  expect(need.get(seasoning)).toBe(4);
  // The patty itself is made, so nothing comes off a patty shelf.
  expect(need.has(patty)).toBe(false);

  expect(await takeStock(orgId, lineThree, burger, 2)).toBe(true);
  expect((await level(mince)).allocated).toBe(300);
  expect((await level(patty)).allocated).toBe(0);
});

/** A thing with no recipe behaves exactly as it did before. */
test("a variant with no recipe is untouched by any of this", async () => {
  const mug = await aThing("Mug", 1200);
  await shelve(mug, 3);
  expect(await takeComponents(orgId, lineFour, mug, 1)).toBeNull();
  expect(await takeStock(orgId, lineFour, mug, 1)).toBe(true);
  expect((await level(mug)).allocated).toBe(1);
});

/**
 * A recipe that reaches itself would take stock until the database refused.
 * Refused when somebody saves it, which is the only moment anybody is there to
 * be told — a cycle found at a counter is a sale that hangs.
 */
test("a recipe cannot be made to contain itself", async () => {
  const a = await aThing("Thing A");
  const b = await aThing("Thing B");

  // Straight at itself.
  const direct = await setRecipe(a, [{ componentVariantId: a, quantity: 1 }]);
  expect(direct.status).toBe(400);
  expect((await json<{ error: string }>(direct)).error).toContain(
    "made of itself",
  );

  // And the long way round: A is made of B, so B cannot be made of A.
  expect(
    (await setRecipe(a, [{ componentVariantId: b, quantity: 1 }])).status,
  ).toBe(200);
  const round = await setRecipe(b, [{ componentVariantId: a, quantity: 1 }]);
  expect(round.status).toBe(400);
  expect((await json<{ error: string }>(round)).error).toContain(
    "contains itself",
  );
});

/** Another business's variant is not yours to put in a recipe. */
test("a component from somewhere else is refused", async () => {
  const mine = await aThing("Mine");
  const refused = await setRecipe(mine, [
    { componentVariantId: crypto.randomUUID(), quantity: 1 },
  ]);
  expect(refused.status).toBe(400);
  expect((await json<{ error: string }>(refused)).error).toContain("not yours");
});

/** Whole list in, whole list out — and an empty list clears it. */
test("saving a recipe replaces it, and an empty one removes it", async () => {
  const thing = await aThing("Replaceable");
  const one = await aThing("One");
  const two = await aThing("Two");

  await setRecipe(thing, [{ componentVariantId: one, quantity: 1 }]);
  await setRecipe(thing, [{ componentVariantId: two, quantity: 5 }]);

  const read = await json<{
    recipe: { componentVariantId: string; quantity: number; name: string }[];
  }>(
    await app.request(`http://localhost/api/shop/variants/${thing}/recipe`, {
      headers,
    }),
  );
  expect(read.recipe).toHaveLength(1);
  expect(read.recipe[0]?.componentVariantId).toBe(two);
  expect(read.recipe[0]?.quantity).toBe(5);
  // Named, because a uuid is not an ingredient.
  expect(read.recipe[0]?.name).toContain("Two");

  await setRecipe(thing, []);
  const rows = await db
    .select()
    .from(shopRecipeItems)
    .where(eq(shopRecipeItems.variantId, thing));
  expect(rows).toHaveLength(0);
});

/**
 * A recipe line that cannot be kept is refused by name.
 *
 * A line of nought, a negative or a half was skipped and the recipe saved
 * without it — typing -5 over an amount took the component out, with a 200.
 * A component listed twice kept the first and dropped the second. And a body
 * without the recipe read as none, deleting every component.
 */
test("a recipe line it cannot keep, or no recipe at all, is refused", async () => {
  const bundle = await aThing("Refused bundle");
  const milk = await aThing("Refused milk");
  expect(
    (await setRecipe(bundle, [{ componentVariantId: milk, quantity: 2 }]))
      .status,
  ).toBe(200);

  for (const [at, recipe] of [
    ["recipe[0].quantity", [{ componentVariantId: milk, quantity: -5 }]],
    ["recipe[0].quantity", [{ componentVariantId: milk, quantity: 0.5 }]],
    [
      "recipe[1].componentVariantId",
      [
        { componentVariantId: milk, quantity: 2 },
        { componentVariantId: milk, quantity: 3 },
      ],
    ],
  ] as const) {
    const res = await setRecipe(bundle, [...recipe]);
    expect([at, res.status]).toEqual([at, 400]);
    expect((await json<{ error: string }>(res)).error).toContain(at);
  }
  const missing = await app.request(
    `http://localhost/api/shop/variants/${bundle}/recipe`,
    { method: "PUT", headers, body: JSON.stringify({}) },
  );
  expect(missing.status).toBe(400);
  expect((await json<{ error: string }>(missing)).error).toContain("recipe");

  const kept = await json<{
    recipe: { componentVariantId: string; quantity: number }[];
  }>(
    await app.request(`http://localhost/api/shop/variants/${bundle}/recipe`, {
      headers,
    }),
  );
  expect(
    kept.recipe.map((line) => [line.componentVariantId, line.quantity]),
  ).toEqual([[milk, 2]]);
});
