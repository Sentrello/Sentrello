import { afterAll, beforeAll, expect, test } from "bun:test";
import { auth } from "@sentrello/auth";
import { signUpAsOwner } from "@sentrello/auth/testing";
import { and, db, eq, inArray, schema } from "@sentrello/db";
import { runModuleMigrations } from "@sentrello/db/module-migrations";
import { dropOrganization } from "@sentrello/db/testing";
import { registerForTest } from "@sentrello/module-sdk";
import {
  shopStock,
  shopWarehouses,
} from "../modules/mod-shop/src/schema-inventory";
import { MODULES } from "./modules";

/**
 * No write takes another business's id.
 *
 * `tenancy.test.ts` asks whether a read hands one business another's rows.
 * This asks the other half: whether a write that is *given* another
 * business's id — a category for a product, a warehouse to count stock into, a
 * tax rate for a plan — stores it, or acts on that business's rows. Each was
 * found by sending the second business's ids to every write on a running
 * instance and reading the database afterwards.
 *
 * And the refusal itself is checked: another business's id is answered
 * exactly as an id nobody has, so the answer cannot be used to learn that the
 * record exists somewhere else on the instance.
 */

const suffix = crypto.randomUUID().slice(0, 8);
process.env.SENTRELLO_SECRET_KEY ||= `test-secret-${suffix}`;

const app = registerForTest(MODULES.shop);
for (const mod of [
  MODULES.pos,
  MODULES.scheduling,
  MODULES.subscriptions,
  MODULES.newsletter,
]) {
  registerForTest(mod, app);
}

type Business = { headers: Headers; orgId: string; userId: string };
let a: Business;
let b: Business;

async function business(label: string): Promise<Business> {
  const signUp = await signUpAsOwner({
    email: `foreign-${label}-${suffix}@example.test`,
    password: "correct-horse-battery-staple",
    name: label,
  });
  const cookie = signUp.headers.get("set-cookie");
  if (!cookie) throw new Error("sign-up returned no session cookie");
  const headers = new Headers({ cookie, "content-type": "application/json" });
  const org = await auth.api.createOrganization({
    body: { name: `${label} ${suffix}`, slug: `foreign-${label}-${suffix}` },
    headers,
  });
  if (!org) throw new Error("could not create organization");
  await auth.api.setActiveOrganization({
    body: { organizationId: org.id },
    headers,
  });
  return { headers, orgId: org.id, userId: signUp.response.user.id };
}

const send = (who: Business, method: string, path: string, body?: unknown) =>
  app.request(`http://localhost${path}`, {
    method,
    headers: who.headers,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });

/** A seed that has to work, said loudly when it does not. */
async function made<T>(
  who: Business,
  path: string,
  body: unknown,
  method = "POST",
): Promise<T> {
  const res = await send(who, method, path, body);
  if (res.status >= 300)
    throw new Error(`seeding ${path}: ${res.status} ${await res.text()}`);
  return (await res.json()) as T;
}

/**
 * Sends the same request twice from the first business — once with the second
 * business's id, once with an id nobody owns — and expects one refusal, word
 * for word.
 */
async function refusedAlike(
  method: string,
  path: (id: string) => string,
  body: (id: string) => unknown,
  theirs: string,
  nobody: string = crypto.randomUUID(),
) {
  const foreign = await send(a, method, path(theirs), body(theirs));
  const invented = await send(a, method, path(nobody), body(nobody));
  const words = async (res: Response, id: string) =>
    (await res.text()).replaceAll(id, "<id>");
  const answer = { status: foreign.status, says: await words(foreign, theirs) };
  expect(answer.status).toBeGreaterThanOrEqual(400);
  expect(answer.status).toBeLessThan(500);
  expect({
    status: invented.status,
    says: await words(invented, nobody),
  }).toEqual(answer);
}

const ids = {
  aProduct: "",
  aVariant: "",
  aWay: "",
  aGroup: "",
  aTable: "",
  aTicket: "",
  aService: "",
  bProduct: "",
  bVariant: "",
  bWarehouse: "",
  bCategory: "",
  bCollection: "",
  bTaxClass: "",
  bProductType: "",
  bFloor: "",
  bSchedule: "",
  bTax: "",
  bCampaign: "",
  aZone: "",
  aSubscriber: "",
};

async function productWithVariant(who: Business, name: string) {
  const { product, variant } = await made<{
    product: { id: string };
    variant: { id: string };
  }>(who, "/api/shop/products", { name, priceCents: 1000, stockQty: 0 });
  return { productId: product.id, variantId: variant.id };
}

beforeAll(async () => {
  for (const [dir, table] of [
    ["mod-shop", "__drizzle_migrations_mod_shop"],
    ["mod-pos", "__drizzle_migrations_mod_pos"],
    ["mod-scheduling", "__drizzle_migrations_scheduling"],
    ["mod-newsletter", "__drizzle_migrations_newsletter"],
    ["mod-subscriptions", "__drizzle_migrations_subscriptions"],
  ] as const) {
    await runModuleMigrations(
      `${import.meta.dir}/../modules/${dir}/drizzle`,
      table,
    );
  }
  a = await business("alpha");
  b = await business("beta");

  // The second business: one of everything the first will try to borrow.
  const bp = await productWithVariant(b, "Theirs");
  ids.bProduct = bp.productId;
  ids.bVariant = bp.variantId;
  const [bPlace] = await db
    .select({ id: shopWarehouses.id })
    .from(shopWarehouses)
    .where(eq(shopWarehouses.organizationId, b.orgId));
  if (!bPlace)
    throw new Error("the second business has nowhere to keep things");
  ids.bWarehouse = bPlace.id;
  ids.bCategory = (
    await made<{ category: { id: string } }>(b, "/api/shop/categories", {
      name: "Theirs",
    })
  ).category.id;
  ids.bCollection = (
    await made<{ category: { id: string } }>(b, "/api/shop/categories", {
      name: "Their set",
      kind: "collection",
    })
  ).category.id;
  ids.bTaxClass = (
    await made<{ taxClass: { id: string } }>(b, "/api/shop/tax/classes", {
      name: "Theirs",
    })
  ).taxClass.id;
  ids.bProductType = (
    await made<{ productType: { id: string } }>(b, "/api/shop/product-types", {
      name: "Theirs",
    })
  ).productType.id;
  ids.bFloor = (
    await made<{ floor: { id: string } }>(b, "/api/pos/floors", {
      name: "Their room",
    })
  ).floor.id;
  ids.bSchedule = (
    await made<{ schedule: { id: string } }>(b, "/api/scheduling/schedules", {
      name: "Their hours",
    })
  ).schedule.id;
  ids.bCampaign = (
    await made<{ campaign: { id: string } }>(b, "/api/newsletter/campaigns", {
      name: "Their news",
      subject: "Hi",
    })
  ).campaign.id;
  const [tax] = await db
    .insert(schema.taxDefinitions)
    .values({ organizationId: b.orgId, name: "Their tax", rateBp: 2000 })
    .returning({ id: schema.taxDefinitions.id });
  ids.bTax = tax?.id ?? "";

  // The first business: its own things to hang the borrowed ids on.
  const ap = await productWithVariant(a, "Ours");
  ids.aProduct = ap.productId;
  ids.aVariant = ap.variantId;
  // A second place, so a warehouse delete gets past "a shop needs somewhere".
  await made(a, "/api/shop/warehouses", { name: "Back room" });
  const { orderTypes } = await made<{ orderTypes: { id: string }[] }>(
    a,
    "/api/pos/order-types",
    undefined,
    "GET",
  );
  ids.aWay = orderTypes[0]?.id ?? "";
  ids.aGroup = (
    await made<{ group: { id: string } }>(a, "/api/pos/modifier-groups", {
      name: "Ours",
    })
  ).group.id;
  ids.aTable = (
    await made<{ table: { id: string } }>(a, "/api/pos/tables", { name: "T1" })
  ).table.id;
  ids.aTicket = (
    await made<{ ticket: { id: string } }>(a, "/api/pos/tickets", {})
  ).ticket.id;
  ids.aService = (
    await made<{ service: { id: string } }>(a, "/api/scheduling/services", {
      name: "Ours",
      durationMinutes: 30,
    })
  ).service.id;
  ids.aZone = (
    await made<{ zone: { id: string } }>(a, "/api/shop/shipping/zones", {
      name: "Home",
      countries: ["US"],
    })
  ).zone.id;
  await made(a, "/api/newsletter/subscribers", {
    email: `ours-${suffix}@example.test`,
  });
}, 60_000);

afterAll(async () => {
  await dropOrganization(a?.orgId, b?.orgId);
});

test("a warehouse of another business is not ours to delete, and its shelves stay", async () => {
  const before = await db
    .select({ id: shopStock.id })
    .from(shopStock)
    .where(eq(shopStock.organizationId, b.orgId));
  expect(before.length).toBeGreaterThan(0);

  // The damage first, then the answer: the shelves are the point.
  await send(a, "DELETE", `/api/shop/warehouses/${ids.bWarehouse}`);
  const after = await db
    .select({ id: shopStock.id })
    .from(shopStock)
    .where(eq(shopStock.organizationId, b.orgId));
  expect(after.map((r) => r.id).sort()).toEqual(before.map((r) => r.id).sort());
  const [place] = await db
    .select()
    .from(shopWarehouses)
    .where(eq(shopWarehouses.id, ids.bWarehouse));
  expect(place).toBeDefined();
  await refusedAlike(
    "DELETE",
    (id) => `/api/shop/warehouses/${id}`,
    () => undefined,
    ids.bWarehouse,
  );
});

test("stock is not counted into another business's warehouse", async () => {
  await send(a, "PUT", `/api/shop/warehouses/${ids.bWarehouse}/stock`, {
    variantId: ids.aVariant,
    quantity: 7,
  });
  const counted = await db
    .select({ id: shopStock.id })
    .from(shopStock)
    .where(
      and(
        eq(shopStock.warehouseId, ids.bWarehouse),
        eq(shopStock.variantId, ids.aVariant),
      ),
    );
  expect(counted).toEqual([]);
  await refusedAlike(
    "PUT",
    (id) => `/api/shop/warehouses/${id}/stock`,
    () => ({ variantId: ids.aVariant, quantity: 7 }),
    ids.bWarehouse,
  );
  const into = await db
    .select({ id: shopStock.id })
    .from(shopStock)
    .where(
      and(
        eq(shopStock.warehouseId, ids.bWarehouse),
        eq(shopStock.variantId, ids.aVariant),
      ),
    );
  expect(into).toEqual([]);
});

test("a product takes only our category, tax class and product type", async () => {
  for (const [field, theirs] of [
    ["categoryId", ids.bCategory],
    ["taxClassId", ids.bTaxClass],
    ["productTypeId", ids.bProductType],
  ] as const) {
    await refusedAlike(
      "POST",
      () => "/api/shop/products",
      (id) => ({ name: "x", priceCents: 1, [field]: id }),
      theirs,
    );
    await refusedAlike(
      "PATCH",
      () => `/api/shop/products/${ids.aProduct}`,
      (id) => ({ [field]: id }),
      theirs,
    );
  }
});

test("the rest of the shop takes only our ids", async () => {
  await refusedAlike(
    "POST",
    () => "/api/shop/categories",
    (id) => ({ name: "Child", parentId: id }),
    ids.bCategory,
  );
  await refusedAlike(
    "PUT",
    (id) => `/api/shop/variants/${id}/recipe`,
    () => ({ recipe: [] }),
    ids.bVariant,
  );
  await refusedAlike(
    "POST",
    () => "/api/shop/discounts",
    (id) => ({ kind: "percent", value: 500, productId: id }),
    ids.bProduct,
  );
  await refusedAlike(
    "POST",
    () => "/api/shop/discounts",
    (id) => ({ kind: "percent", value: 500, collectionId: id }),
    ids.bCollection,
  );
  await refusedAlike(
    "POST",
    () => "/api/shop/shipping/rates",
    (id) => ({
      zoneId: ids.aZone,
      name: "Post",
      priceCents: 500,
      taxClassId: id,
    }),
    ids.bTaxClass,
  );
  await refusedAlike(
    "POST",
    () => "/api/shop/product-types",
    (id) => ({ name: "Kind", taxClassId: id }),
    ids.bTaxClass,
  );
});

test("the till takes only our floors, products and people", async () => {
  await refusedAlike(
    "PUT",
    () => "/api/pos/tables/positions",
    (id) => ({ tables: [{ id: ids.aTable, floorId: id, x: 10, y: 10 }] }),
    ids.bFloor,
  );
  await refusedAlike(
    "PUT",
    () => "/api/pos/way-prices",
    (id) => ({ variantId: id, orderTypeId: ids.aWay, priceCents: 100 }),
    ids.bVariant,
  );
  await refusedAlike(
    "POST",
    (id) => `/api/pos/products/${id}/modifier-groups`,
    () => ({ groupId: ids.aGroup }),
    ids.bProduct,
  );
  await refusedAlike(
    "POST",
    () => `/api/pos/tickets/${ids.aTicket}/lines`,
    (id) => ({ productId: id, variantId: ids.aVariant, quantity: 1 }),
    ids.bProduct,
  );
  await refusedAlike(
    "POST",
    () => `/api/pos/tickets/${ids.aTicket}/lines`,
    (id) => ({ productId: ids.aProduct, variantId: id, quantity: 1 }),
    ids.bVariant,
  );
  await refusedAlike(
    "POST",
    () => "/api/pos/tips/payout",
    (id) => ({ userId: id, pool: "kitchen" }),
    b.userId,
    "nobody",
  );
});

test("booking, plans and bounces take only our ids", async () => {
  await refusedAlike(
    "POST",
    () => "/api/scheduling/calendars",
    (id) => ({
      name: "Theirs",
      url: "https://example.com/feed.ics",
      userId: id,
    }),
    b.userId,
    "nobody",
  );
  for (const [field, theirs] of [
    ["taxDefinitionId", ids.bTax],
    ["scheduleId", ids.bSchedule],
  ] as const) {
    await refusedAlike(
      "POST",
      () => "/api/scheduling/services",
      (id) => ({ name: "x", durationMinutes: 30, [field]: id }),
      theirs,
    );
    await refusedAlike(
      "PATCH",
      () => `/api/scheduling/services/${ids.aService}`,
      (id) => ({ [field]: id }),
      theirs,
    );
  }
  await refusedAlike(
    "POST",
    () => "/api/subscriptions/plans",
    (id) => ({
      name: "Monthly",
      unitPriceCents: 1000,
      billingInterval: "monthly",
      taxDefinitionId: id,
    }),
    ids.bTax,
  );
  await refusedAlike(
    "POST",
    () => "/api/newsletter/bounces",
    (id) => ({ email: `ours-${suffix}@example.test`, campaignId: id }),
    ids.bCampaign,
  );
  // Nothing of the second business's was stored by any of it.
  const stored = await db
    .select({ id: schema.billableItems.id })
    .from(schema.billableItems)
    .where(
      and(
        eq(schema.billableItems.organizationId, a.orgId),
        inArray(schema.billableItems.taxDefinitionId, [ids.bTax]),
      ),
    );
  expect(stored).toEqual([]);
});
