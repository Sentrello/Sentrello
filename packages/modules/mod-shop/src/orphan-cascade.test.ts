import { afterAll, beforeAll, expect, test } from "bun:test";
import { db, eq, schema } from "@sentrello/db";
import { runModuleMigrations } from "@sentrello/db/module-migrations";
import { dropOrganization, makeOrganization } from "@sentrello/db/testing";
import { registerForTest } from "@sentrello/module-sdk";
import shopModule from "./index";
import {
  shopAttributes,
  shopAttributeValues,
  shopCategories,
  shopCustomerSessions,
  shopCustomers,
  shopMedia,
  shopOptions,
  shopOptionValues,
  shopProductAttributeValues,
  shopProductCollections,
  shopProducts,
  shopProductTypeAttributes,
  shopProductTypes,
  shopVariantPrices,
  shopVariants,
  shopVariantValues,
} from "./schema";
import {
  shopStock,
  shopStockLayers,
  shopWarehouses,
  shopWarehouseZones,
} from "./schema-inventory";
import {
  shopCheckoutLines,
  shopCheckouts,
  shopOrderLines,
  shopOrders,
  shopShippingZones,
} from "./schema-sales";

/** The row an insert just made: `.returning()` is typed as a list of them. */
function only<T>(rows: T[]): T {
  const [row] = rows;
  if (!row) throw new Error("an insert returned no row");
  return row;
}

/**
 * What a closed business leaves behind.
 *
 * Every table here carrying `organization_id` got a key to `organizations` on
 * 2026-09-27, which made closing a business remove its own rows. Sixteen
 * tables were passed over, for one reason: a child table has no
 * `organization_id` to key. An order line belongs to the order; the order
 * belongs to the business. Having no key to its parent either, an order line
 * belonged to nothing a cascade could reach — so deleting the business deleted
 * the orders and left every line of every order standing, unreachable by any
 * query and invisible to any sweep that walks by organization.
 *
 * The routes hid it, as they always do: the product delete removes the
 * options, the option values, the variant values and the prices by hand
 * before it removes the product. So every parent is deleted here **straight
 * from the table**. Going through a route tests the route's own tidying,
 * which is the thing that kept this quiet.
 */

registerForTest(shopModule);

beforeAll(async () => {
  await runModuleMigrations(
    `${import.meta.dir}/../drizzle`,
    "__drizzle_migrations_mod_shop",
  );
});

const orgIds = new Set<string>();

afterAll(async () => {
  await dropOrganization(...orgIds);
});

/** One shop with one of everything, wired together the way the routes wire it. */
async function makeShop() {
  const organizationId = crypto.randomUUID();
  await makeOrganization(organizationId);
  orgIds.add(organizationId);
  const tag = organizationId.slice(0, 8);

  const collection = only(
    await db
      .insert(shopCategories)
      .values({ organizationId, kind: "collection", name: "Summer", slug: tag })
      .returning(),
  );
  const productType = only(
    await db
      .insert(shopProductTypes)
      .values({ organizationId, name: "Shirt", slug: tag })
      .returning(),
  );
  const attribute = only(
    await db
      .insert(shopAttributes)
      .values({ organizationId, name: "Fabric", slug: tag })
      .returning(),
  );
  const attributeValue = only(
    await db
      .insert(shopAttributeValues)
      .values({ attributeId: attribute.id, name: "Linen", slug: tag })
      .returning(),
  );
  await db
    .insert(shopProductTypeAttributes)
    .values({ productTypeId: productType.id, attributeId: attribute.id });

  const product = only(
    await db
      .insert(shopProducts)
      .values({ organizationId, name: "Tee", slug: tag })
      .returning(),
  );
  await db
    .insert(shopProductCollections)
    .values({ productId: product.id, collectionId: collection.id });
  await db.insert(shopProductAttributeValues).values({
    productId: product.id,
    attributeId: attribute.id,
    valueId: attributeValue.id,
  });

  const option = only(
    await db
      .insert(shopOptions)
      .values({ productId: product.id, name: "Size" })
      .returning(),
  );
  const optionValue = only(
    await db
      .insert(shopOptionValues)
      .values({ optionId: option.id, value: "M" })
      .returning(),
  );
  const variant = only(
    await db
      .insert(shopVariants)
      .values({ organizationId, productId: product.id, priceCents: 2500 })
      .returning(),
  );
  await db
    .insert(shopVariantValues)
    .values({ variantId: variant.id, optionValueId: optionValue.id });
  await db
    .insert(shopVariantPrices)
    .values({ variantId: variant.id, currency: "CAD", priceCents: 3400 });

  const warehouse = only(
    await db
      .insert(shopWarehouses)
      .values({ organizationId, name: "Back room", slug: tag })
      .returning(),
  );
  const zone = only(
    await db
      .insert(shopShippingZones)
      .values({ organizationId, name: "Canada" })
      .returning(),
  );
  await db
    .insert(shopWarehouseZones)
    .values({ warehouseId: warehouse.id, zoneId: zone.id });

  const customer = only(
    await db
      .insert(shopCustomers)
      .values({
        organizationId,
        email: `${tag}@x.test`,
        passwordHash: "not-a-password",
      })
      .returning(),
  );
  await db.insert(shopCustomerSessions).values({
    customerId: customer.id,
    tokenHash: `hash-${tag}`,
    expiresAt: new Date(Date.now() + 3_600_000),
  });

  const checkout = only(
    await db
      .insert(shopCheckouts)
      .values({ organizationId, token: `co-${tag}`, currency: "USD" })
      .returning(),
  );
  await db
    .insert(shopCheckoutLines)
    .values({ checkoutId: checkout.id, variantId: variant.id, quantity: 2 });

  const order = only(
    await db
      .insert(shopOrders)
      .values({
        organizationId,
        number: `S-${tag}`,
        token: `or-${tag}`,
        currency: "USD",
        subtotalCents: 5000,
        totalCents: 5000,
      })
      .returning(),
  );
  await db.insert(shopOrderLines).values({
    orderId: order.id,
    productId: product.id,
    variantId: variant.id,
    name: "Tee",
    quantity: 2,
    unitPriceCents: 2500,
  });

  return {
    organizationId,
    attribute,
    attributeValue,
    checkout,
    collection,
    customer,
    option,
    optionValue,
    order,
    product,
    productType,
    variant,
    warehouse,
    zone,
  };
}

const rows = async (
  // biome-ignore lint/suspicious/noExplicitAny: any table, one count.
  table: any,
  // biome-ignore lint/suspicious/noExplicitAny: any column, one value.
  column: any,
  value: string,
) => (await db.select().from(table).where(eq(column, value))).length;

test("closing a business takes the child rows with it", async () => {
  const shop = await makeShop();

  // Straight from the table. This is the delete that has no route behind it
  // and therefore no hand-tidying: it is what removing a business is.
  await db
    .delete(schema.organizations)
    .where(eq(schema.organizations.id, shop.organizationId));

  expect({
    orderLines: await rows(
      shopOrderLines,
      shopOrderLines.orderId,
      shop.order.id,
    ),
    checkoutLines: await rows(
      shopCheckoutLines,
      shopCheckoutLines.checkoutId,
      shop.checkout.id,
    ),
    options: await rows(shopOptions, shopOptions.productId, shop.product.id),
    optionValues: await rows(
      shopOptionValues,
      shopOptionValues.optionId,
      shop.option.id,
    ),
    variantValues: await rows(
      shopVariantValues,
      shopVariantValues.variantId,
      shop.variant.id,
    ),
    variantPrices: await rows(
      shopVariantPrices,
      shopVariantPrices.variantId,
      shop.variant.id,
    ),
    attributeValues: await rows(
      shopAttributeValues,
      shopAttributeValues.attributeId,
      shop.attribute.id,
    ),
    productAttributeValues: await rows(
      shopProductAttributeValues,
      shopProductAttributeValues.productId,
      shop.product.id,
    ),
    productCollections: await rows(
      shopProductCollections,
      shopProductCollections.productId,
      shop.product.id,
    ),
    productTypeAttributes: await rows(
      shopProductTypeAttributes,
      shopProductTypeAttributes.productTypeId,
      shop.productType.id,
    ),
    warehouseZones: await rows(
      shopWarehouseZones,
      shopWarehouseZones.warehouseId,
      shop.warehouse.id,
    ),
    customerSessions: await rows(
      shopCustomerSessions,
      shopCustomerSessions.customerId,
      shop.customer.id,
    ),
  }).toEqual({
    orderLines: 0,
    checkoutLines: 0,
    options: 0,
    optionValues: 0,
    variantValues: 0,
    variantPrices: 0,
    attributeValues: 0,
    productAttributeValues: 0,
    productCollections: 0,
    productTypeAttributes: 0,
    warehouseZones: 0,
    customerSessions: 0,
  });
});

test("a pair goes when either half of it does", async () => {
  const shop = await makeShop();

  // Four join tables, each keyed on both sides, because a pair is not a fact
  // that outlives either end. Deleting the *second* parent proves the second
  // key: the first would have carried the row away anyway.
  await db
    .delete(shopCategories)
    .where(eq(shopCategories.id, shop.collection.id));
  await db
    .delete(shopOptionValues)
    .where(eq(shopOptionValues.id, shop.optionValue.id));
  await db
    .delete(shopShippingZones)
    .where(eq(shopShippingZones.id, shop.zone.id));
  await db
    .delete(shopAttributes)
    .where(eq(shopAttributes.id, shop.attribute.id));

  expect({
    productCollections: await rows(
      shopProductCollections,
      shopProductCollections.productId,
      shop.product.id,
    ),
    variantValues: await rows(
      shopVariantValues,
      shopVariantValues.variantId,
      shop.variant.id,
    ),
    warehouseZones: await rows(
      shopWarehouseZones,
      shopWarehouseZones.warehouseId,
      shop.warehouse.id,
    ),
    productTypeAttributes: await rows(
      shopProductTypeAttributes,
      shopProductTypeAttributes.productTypeId,
      shop.productType.id,
    ),
    attributeValues: await rows(
      shopAttributeValues,
      shopAttributeValues.attributeId,
      shop.attribute.id,
    ),
  }).toEqual({
    productCollections: 0,
    variantValues: 0,
    warehouseZones: 0,
    productTypeAttributes: 0,
    attributeValues: 0,
  });
});

test("what a sold line remembers is not cascaded away", async () => {
  const shop = await makeShop();

  /*
   * The other half of the decision, and the one worth a test of its own. An
   * order is a snapshot: the name, the price and the tax rate are copied onto
   * the line. `product_id` and `variant_id` are reporting conveniences, so
   * neither is keyed — tidying last season's catalogue must not delete what
   * somebody was charged.
   */
  await db.delete(shopProducts).where(eq(shopProducts.id, shop.product.id));

  const [line] = await db
    .select()
    .from(shopOrderLines)
    .where(eq(shopOrderLines.orderId, shop.order.id));
  expect(line?.unitPriceCents).toBe(2500);
});

/**
 * A variant, a picture and a stock count belong to the product.
 *
 * `0016` keyed sixteen child tables and passed over these four, which are the
 * ones the catalogue is made of. Deleting a product through the route was
 * always safe — the route removes each of them in sequence — but that is a
 * cascade written by hand, and it holds for as long as everybody goes through
 * the route. It does not hold for the cascade from above: closing a business
 * deleted its products and left every variant of every product standing, with
 * a price, a SKU and a stock count, pointing at a product that is gone.
 *
 * Found and fixed 2026-09-28, by `0017`.
 */
test("a product takes its variants, its pictures and their stock", async () => {
  const shop = await makeShop();

  const picture = only(
    await db
      .insert(shopMedia)
      .values({
        organizationId: shop.organizationId,
        productId: shop.product.id,
        path: "front.jpg",
      })
      .returning(),
  );
  const held = only(
    await db
      .insert(shopStock)
      .values({
        organizationId: shop.organizationId,
        warehouseId: shop.warehouse.id,
        variantId: shop.variant.id,
        quantity: 7,
      })
      .returning(),
  );
  const layer = only(
    await db
      .insert(shopStockLayers)
      .values({
        organizationId: shop.organizationId,
        variantId: shop.variant.id,
        quantity: 7,
        remaining: 7,
        unitCostCents: 900,
      })
      .returning(),
  );

  // Straight at the table, which is the whole point: the route's own tidying
  // is not what is under test here.
  await db.delete(shopProducts).where(eq(shopProducts.id, shop.product.id));

  expect({
    variants: await rows(shopVariants, shopVariants.id, shop.variant.id),
    media: await rows(shopMedia, shopMedia.id, picture.id),
    stock: await rows(shopStock, shopStock.id, held.id),
    layers: await rows(shopStockLayers, shopStockLayers.id, layer.id),
  }).toEqual({ variants: 0, media: 0, stock: 0, layers: 0 });
});
