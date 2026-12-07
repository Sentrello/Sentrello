/**
 * What another module may use, and nothing else.
 *
 * Modules in this platform cooperate through the database: Shop's orders reach
 * Accounting because both read the same ledger, not because either imports the
 * other. That works while the cooperation is *reading*.
 *
 * A plugin is different. The till sells the same catalogue, at the same prices,
 * reserving the same stock, and its sale has to become the same order a website
 * sale becomes — otherwise the business has two tills' worth of arithmetic to
 * keep in step and a day when they disagree. Rewriting that against the tables
 * would be copying the part of Shop that is hardest to get right and easiest to
 * get subtly wrong: a price computed twice is a price that eventually differs.
 *
 * So this is a deliberate surface rather than an open door. It is the smallest
 * set that lets a plugin open a basket, put things in it, and turn it into an
 * order — and it is a promise: what is exported here does not change shape
 * without the plugins being changed with it.
 *
 * **A plugin still declares `requires: ["shop"]`.** The loader will not start
 * it without Shop, so an instance that has one has both.
 *
 * What is deliberately not here: anything that writes settings, anything about
 * payment credentials, and the storefront's own routes. A plugin that wants
 * those wants to be Shop.
 */

export {
  catalogueFor,
  /** Ownership, for a till that is handed ids it has to check are ours. */
  ownsProduct,
  priceIn,
  productOfVariant,
  /**
   * What a scanner just read, resolved to one sellable variant or nothing.
   *
   * Here rather than as a route of its own, because the till is where a scan
   * happens and the catalogue is where the answer lives. Unique per business,
   * so it answers one thing or none — a scan that resolved to two would make
   * the till pick one and be wrong half the time, at a counter, silently.
   */
  variantByBarcode,
} from "./catalogue";
export {
  type Checkout,
  checkoutByToken,
  /** Why a counter sale cannot be taxed yet, asked before anything is rung up. */
  counterTaxProblem,
  createCheckout,
  type Place,
  setGuests,
  setLine,
  setServiceCharge,
  /**
   * Where the counter stands. A receipt has to know which market it is being
   * printed in — Canada shows GST and the province's own tax on two lines, the
   * UK shows VAT and a registration number — and that is the same question the
   * tax on the sale was already answered from.
   */
  shopPlace,
  viewCheckout,
} from "./checkout";
export { freeToSell } from "./inventory";
export {
  applyPaymentEvent,
  /**
   * Every rehearsal thrown away, which only the till ever asks for.
   *
   * Here because the orders are Shop's and the sandbox is the till's: the one
   * that knows what a test order is cannot be the one that decides an owner has
   * finished practising.
   */
  discardRehearsals,
  fulfil,
  /**
   * What one line of a sale is worth in the money that was handed over.
   *
   * The till needs it to refund "one of these three", and only this side knows
   * the sale's total — the books hold the price of the goods and the customer
   * paid something else wherever a discount was given. Derived once, here.
   */
  lineShare,
  orderWithLines,
  placeOrder,
  /** One line's goods back on the shelf, whole line only. See the function. */
  releaseLineStock,
  /** The till's customer, onto the order a counter sale became. */
  setOrderContact,
} from "./orders";
/**
 * Splitting money into shares that still add up to it.
 *
 * Exported because a receipt showing one tax as two lines must arrive at the
 * same cent Shop posted — a presentation that adds to a penny more than the
 * ledger is a customer and an accountant holding different documents.
 */
export { apportion, spread } from "./pricing";
export { settingsFor } from "./settings";
