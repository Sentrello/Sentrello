import { organizations } from "@sentrello/db";
import {
  boolean,
  index,
  integer,
  text,
  timestamp,
  unique,
  uuid,
} from "@sentrello/db/orm";
import { shop, shopVariants } from "./schema";
import { shopShippingZones } from "./schema-sales";

/**
 * Where stock physically is, and how much of it is there.
 *
 * The shop used to hold one number on the variant. That is enough for a maker
 * with a shelf and wrong for everybody else: a business with a workshop and a
 * market stall has the same mug in two places, sells from both, and needs to
 * know which one to pick from when an order arrives. It also cannot answer the
 * question a courier asks — where does this ship from — so a delivery zone
 * could offer a rate for stock that is four hundred miles away.
 *
 * The shape here is the reference's, and it is the right one: a location, a
 * quantity per location per variant, and a record of what is spoken for. The
 * Inventory module is being built next and will read exactly this — counts by
 * location, and what is committed but not yet sent — so the shop's stock is
 * the same stock, not a second copy that drifts.
 */
export const shopWarehouses = shop.table(
  "warehouses",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    slug: text("slug").notNull(),
    /** Where it is, for the paperwork and for deciding what ships from where. */
    addressLine1: text("address_line1"),
    addressLine2: text("address_line2"),
    city: text("city"),
    region: text("region"),
    postcode: text("postcode"),
    country: text("country"),
    email: text("email"),
    /**
     * Whether a buyer may collect from here.
     *
     * A workshop that lets people pick up is a different thing from a bonded
     * store nobody may visit, and the storefront has to know which is which
     * before it offers collection at checkout.
     */
    collection: boolean("collection").notNull().default(false),
    /**
     * Whether its stock counts towards what the storefront says is available.
     *
     * Off for a location holding stock that is not for sale — goods in for
     * repair, a supplier's consignment — which is the case a single number on
     * the variant could never express.
     */
    sellable: boolean("sellable").notNull().default(true),
    createdAt: timestamp("created_at").defaultNow().notNull(),
  },
  (t) => [
    index("shop_warehouses_org_idx").on(t.organizationId),
    unique("shop_warehouses_org_slug").on(t.organizationId, t.slug),
  ],
);

/**
 * Which delivery zones a location serves. Empty means all of them.
 *
 * A join table with two owners and, until 2026-09-28, no keys at all — and
 * no `organization_id` either, so it survived its business. Both delete paths
 * left it: removing a warehouse never touched the pairs, and removing a
 * shipping zone cleared its rates and not these. What was left said a
 * location nobody has serves an area nobody delivers to.
 */
export const shopWarehouseZones = shop.table(
  "warehouse_zones",
  {
    warehouseId: uuid("warehouse_id")
      .notNull()
      .references(() => shopWarehouses.id, { onDelete: "cascade" }),
    zoneId: uuid("zone_id")
      .notNull()
      .references(() => shopShippingZones.id, { onDelete: "cascade" }),
  },
  (t) => [unique("shop_warehouse_zones_pair").on(t.warehouseId, t.zoneId)],
);

/**
 * How many of one variant are in one place.
 *
 * `quantity` is what is on the shelf; `allocated` is how much of that is
 * already spoken for by orders that have not been sent. What can be sold is
 * the difference, and keeping them apart is the whole point: a business
 * counting its shelf sees five, and five minus the three in this morning's
 * orders is what the storefront may promise anybody else.
 */
export const shopStock = shop.table(
  "stock",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    warehouseId: uuid("warehouse_id").notNull(),
    /*
     * A count of something belongs to the something. With the variant gone
     * this row counts nothing, and a stocktake that sums it is summing a
     * ghost.
     */
    variantId: uuid("variant_id")
      .notNull()
      .references(() => shopVariants.id, { onDelete: "cascade" }),
    quantity: integer("quantity").notNull().default(0),
    allocated: integer("allocated").notNull().default(0),
    updatedAt: timestamp("updated_at").defaultNow().notNull(),
  },
  (t) => [
    index("shop_stock_org_idx").on(t.organizationId),
    index("shop_stock_variant_idx").on(t.variantId),
    // One row per variant per place, so "how many are in the workshop" has
    // exactly one answer.
    unique("shop_stock_place").on(t.warehouseId, t.variantId),
  ],
);

/**
 * What each delivery cost, and how much of it is left.
 *
 * One row per receipt, because that is what a cost basis needs: FIFO takes the
 * oldest layer first, and a weighted average is the value of every open layer
 * over the quantity in them. Both read the same rows — the business's choice
 * only decides which number comes off them — which is why this is one table
 * rather than two ways of storing stock.
 *
 * Per variant rather than per warehouse. What a thing cost is a property of
 * the goods, not of the shelf they happen to be on, and a business moving
 * stock between its own locations has not changed what it paid.
 *
 * `remaining` rather than deleting a spent layer: the history is what answers
 * "what were we paying for these in June", and a row that is gone answers
 * nothing. A layer at zero is closed, not absent.
 */
export const shopStockLayers = shop.table(
  "stock_layers",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    /*
     * And these go with the variant too, which is what the delete route has
     * always done by hand: a cost layer for goods that no longer exist
     * prices nothing, and FIFO reading one is reading a ghost.
     */
    variantId: uuid("variant_id")
      .notNull()
      .references(() => shopVariants.id, { onDelete: "cascade" }),
    /** What arrived. */
    quantity: integer("quantity").notNull(),
    /** How much of it has not been sold yet. */
    remaining: integer("remaining").notNull(),
    /** What one of them cost, in cents. */
    unitCostCents: integer("unit_cost_cents").notNull(),
    /** What put it here — a stock movement, so the two can be read together. */
    reference: text("reference"),
    receivedAt: timestamp("received_at").defaultNow().notNull(),
  },
  (t) => [
    index("shop_stock_layers_org_idx").on(t.organizationId),
    // The order FIFO reads them in, as an index rather than a sort every time.
    index("shop_stock_layers_variant_idx").on(t.variantId, t.receivedAt),
  ],
);

/**
 * Stock committed to an order line and not yet sent.
 *
 * The row that lets a business answer "where is this going to ship from" and
 * lets stock be released cleanly when an order is cancelled. Without it the
 * only record of a commitment is a number that has already been subtracted,
 * and a cancellation has to guess which location to put it back into.
 */
export const shopAllocations = shop.table(
  "allocations",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    orderLineId: uuid("order_line_id").notNull(),
    stockId: uuid("stock_id").notNull(),
    quantity: integer("quantity").notNull(),
    createdAt: timestamp("created_at").defaultNow().notNull(),
  },
  (t) => [
    index("shop_allocations_org_idx").on(t.organizationId),
    index("shop_allocations_line_idx").on(t.orderLineId),
    index("shop_allocations_stock_idx").on(t.stockId),
  ],
);

/**
 * Every movement, and why.
 *
 * The shop only needs the counts; the Inventory module needs the history, and
 * history cannot be reconstructed from a number afterwards. Written as it
 * happens, never edited, so a count that looks wrong can be explained rather
 * than argued about.
 */
export const shopStockMoves = shop.table(
  "stock_moves",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    stockId: uuid("stock_id").notNull(),
    /** Negative takes stock away, positive puts it back. */
    delta: integer("delta").notNull(),
    /** sale | return | fulfilment | correction | receipt | transfer */
    reason: text("reason").notNull(),
    /** The order, transfer or person this movement belongs to. */
    reference: text("reference"),
    note: text("note"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
  },
  (t) => [
    index("shop_stock_moves_org_idx").on(t.organizationId, t.createdAt),
    index("shop_stock_moves_stock_idx").on(t.stockId),
  ],
);

/**
 * What a made thing is made of.
 *
 * A latte is not on a shelf. What is on the shelf is milk, beans and a cup, and
 * selling the latte should take one of each — which is the piece every café
 * needs and the one our inventory did not have. Without it a business either
 * tracks nothing it actually sells or counts its coffees by hand, and both of
 * those send somebody back to the spreadsheet.
 *
 * The reference calls it a recipe and models it exactly this way: the thing
 * sold, the thing consumed, and how much.
 *
 * **Quantities are whole units of the component**, and the component is stocked
 * in whatever unit it is consumed in. A café using 200ml of milk per latte
 * stocks milk in millilitres, not litres. That is a real constraint and it is
 * stated rather than hidden: `shop.stock.quantity` is an integer, and making it
 * fractional is a change to the most money-sensitive table in the product —
 * every allocation, every stock layer, every cost basis — which is its own
 * piece of work rather than a detail of this one. Most trades that assemble
 * things already count this way, because a supplier sells by the case and a
 * kitchen measures by the gram.
 *
 * **Nesting is allowed and cycles are not.** A burger is a bun, a patty and
 * sauce; the patty may itself be mince and seasoning. A recipe that reached
 * itself would take stock until the database said no, so the save path walks
 * the graph and refuses.
 */
export const shopRecipeItems = shop.table(
  "recipe_items",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    /** The thing being sold. */
    variantId: uuid("variant_id")
      .notNull()
      .references(() => shopVariants.id, { onDelete: "cascade" }),
    /**
     * The thing it consumes.
     *
     * A variant like any other, which is what makes this work: a component is
     * bought, counted, costed and can itself be sold. A separate "ingredient"
     * table would be a second catalogue to keep in step, and the first time
     * somebody sold a bag of beans over the counter it would be wrong.
     */
    componentVariantId: uuid("component_variant_id")
      .notNull()
      .references(() => shopVariants.id, { onDelete: "cascade" }),
    /** How many of the component one of the product takes. */
    quantity: integer("quantity").notNull().default(1),
    createdAt: timestamp("created_at").defaultNow().notNull(),
  },
  (t) => [
    index("shop_recipe_items_variant_idx").on(t.organizationId, t.variantId),
    // So "what is this used in" is answerable, which is the question a
    // shortage asks: the milk ran out, what can we no longer sell?
    index("shop_recipe_items_component_idx").on(
      t.organizationId,
      t.componentVariantId,
    ),
    // One line per component. Two rows for milk is somebody meaning to change
    // the amount and adding instead, and the sum would be silently right the
    // first time and wrong the next.
    unique("shop_recipe_items_once").on(t.variantId, t.componentVariantId),
  ],
);

export type RecipeItem = typeof shopRecipeItems.$inferSelect;
