import { declareClassification } from "@sentrello/module-sdk";
import * as schema from "./schema";
import * as inventory from "./schema-inventory";
import * as sales from "./schema-sales";

/**
 * The catalogue, the baskets, and the shop's own admin log.
 *
 * What was bought and billed is in the SDK's statutory list: the orders and
 * their lines, the fulfilments, and the allocations, cost layers and stock
 * moves that are the inventory asset's cost basis and the cost of every sale.
 *
 * Three of these are judgement calls worth stating. `shop.order_events` is
 * the narrative beside an order — placed, paid, refunded, a note somebody
 * typed — and every figure it narrates is somewhere the statutory list
 * already holds: the cumulative refund is a column on the order, and each
 * individual refund is a journal entry in Core's ledger. `shop.stock` is the
 * quantity on hand, derived from the moves. `shop.downloads` is a
 * time-limited link to a digital purchase: what was bought is the order line,
 * and this is delivery, which expires by design.
 *
 * The price book and the shipping rates are here for the same reason: an
 * order snapshots its own subtotal, shipping, discount, tax, total, what was
 * actually taken and what went back, so what stands behind it is current
 * state rather than the record.
 *
 * Declared when the schema loads, not asserted in a test.
 *
 * `addRetention` refuses a policy pointed at a table no repository has placed,
 * so a module that skips this does not start — which is the point: the
 * guarantee used to hold only where somebody remembered to check it, and this
 * repository is where the evidence lives.
 *
 * Only the ordinary half is named here. Anything in this module that is
 * evidence of money is in `STATUTORY_TABLES` in the module SDK instead: one
 * shared list, so a policy written in any repository is refused by the same
 * rule. Being on this list is not permission to sweep a table — it says only
 * that losing it would not stop a business answering an auditor.
 */
export const ORDINARY_TABLES = [
  /*
   * Which payment events have already been acted on.
   *
   * Ordinary, and the line is worth drawing. What a business keeps as evidence
   * is the order, the payment and the journal entry behind them. This is the
   * note that says "we have seen this message before" — machinery for not
   * paying somebody twice, not a record of having paid them.
   */
  "shop.applied_payment_events",
  "shop.attribute_values",
  "shop.attributes",
  "shop.audit_log",
  "shop.categories",
  "shop.checkout_lines",
  "shop.checkouts",
  "shop.customer_sessions",
  "shop.customers",
  "shop.downloads",
  "shop.media",
  "shop.option_values",
  "shop.options",
  "shop.order_events",
  "shop.product_attribute_values",
  "shop.product_collections",
  "shop.product_type_attributes",
  "shop.product_types",
  "shop.products",
  "shop.regions",
  "shop.settings",
  "shop.shipping_rates",
  "shop.shipping_zones",
  "shop.stock",
  /*
   * What a made thing is made of: the rule, not the record.
   *
   * A recipe decides what comes off a shelf when a latte is sold; what actually
   * came off is `shop.stock_moves`, and that is where the evidence lives.
   * Losing this would cost a business its bill of materials — somebody would
   * retype it from the kitchen wall — not its ability to answer an auditor.
   */
  "shop.recipe_items",
  /**
   * An offer and its schedule: the rule, not the record.
   *
   * A happy hour decides what a drink costs between noon and four. What a
   * customer was actually charged is on the order line and the journal entry
   * behind it, and those are the evidence. Losing these two would cost a
   * business its offer — somebody retypes it from the chalkboard — not its
   * ability to answer anybody about a sale that has already happened.
   *
   * Which is also why a window stores a price rather than "two pounds off":
   * the number charged has to be recoverable from the sale alone, and it is.
   */
  "shop.price_window_items",
  "shop.price_windows",
  "shop.variant_prices",
  "shop.variant_values",
  "shop.variants",
  "shop.warehouse_zones",
  "shop.warehouses",
] as const;

/**
 * The gaps, returned rather than swallowed, so this repository's suite can
 * assert there are none — a declaration that quietly left a table unplaced
 * would still let the module start, and the refusal would arrive later as a
 * policy that could not register.
 */
export const classification = declareClassification(
  { ...schema, ...inventory, ...sales },
  ORDINARY_TABLES,
);
