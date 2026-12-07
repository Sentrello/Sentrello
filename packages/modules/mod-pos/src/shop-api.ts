import { moduleService } from "@sentrello/module-sdk";

/**
 * The part of Shop a till uses, named rather than imported.
 *
 * A bundle ships on its own and the container links only the platform's
 * packages, so importing the host resolves on a developer's machine and fails
 * on a customer's instance. `requires: ["shop"]` is what guarantees the answer
 * is there. The shape is Shop's promise, kept in its `api.ts`.
 *
 * Here rather than beside the tender, because three files need it now: ringing
 * a sale, correcting one, and giving the money back.
 */

/**
 * Shop's checkout, as far as the till is concerned.
 *
 * Opaque on purpose. The till receives one, hands it back, and never reads a
 * field off it — what is inside is Shop's business, and a plugin that started
 * picking at it would be depending on internals nobody promised.
 */
export interface ShopCheckout {
  token: string;
  organizationId: string;
}

/** A country, and its subdivision where the country taxes below national level. */
export interface Place {
  country: string | null;
  region: string | null;
}

export interface ShopApi {
  createCheckout: (
    orgId: string,
    input: {
      email?: string | null;
      origin?: string | null;
      currency?: string;
      inPerson?: boolean;
      /** A rehearsal: the till is in sandbox and nothing may reach the books. */
      rehearsal?: boolean;
    },
  ) => Promise<ShopCheckout>;
  checkoutByToken: (
    orgId: string,
    token: string,
  ) => Promise<ShopCheckout | null>;
  setLine: (
    checkout: ShopCheckout,
    variantId: string,
    quantity: number,
    variation?: {
      key?: string;
      surchargeCents?: number;
      /** The price of one for this way of selling, in place of the catalogue's. */
      priceCents?: number | null;
    },
  ) => Promise<{ ok: true } | { error: string; available?: number }>;
  /** Whose order this is, where the till was told rather than an address matched. */
  setOrderContact: (
    orgId: string,
    orderId: string,
    contactId: string,
  ) => Promise<boolean>;
  /**
   * A mandatory service charge on this bill, or none.
   *
   * A rate and the wording that was disclosed, never an amount: only Shop knows
   * what the goods come to after a discount, and that is the base. The till
   * decides *whether* one applies, because the policy and the party size are
   * its business.
   */
  setServiceCharge: (
    checkout: ShopCheckout,
    charge: { bp: number; note: string } | null,
  ) => Promise<{ ok: true } | { error: string }>;
  /** How many people the bill is for. Null is nobody counted. */
  setGuests: (checkout: ShopCheckout, guests: number | null) => Promise<void>;
  viewCheckout: (checkout: ShopCheckout) => Promise<{
    lines: {
      id: string;
      variantId: string;
      /**
       * What the product is called, as the basket reads it.
       *
       * Declared here because a kitchen chit has to say what to cook, and the
       * chit is written while the sale is still a basket — the order's own
       * line names arrive too late, at the moment somebody pays.
       */
      name: string;
      quantity: number;
      unitPriceCents: number;
      variationKey: string;
    }[];
    totals: {
      totalCents: number;
      /** The goods before tax, which is what a tip is usually suggested on. */
      subtotalCents: number;
      taxCents: number;
      /** Net of its own tax, and zero when none applies. */
      serviceChargeCents: number;
    };
    /** The wording a mandatory charge was disclosed with, if there is one. */
    serviceChargeNote: string | null;
  } | null>;
  placeOrder: (checkout: ShopCheckout) => Promise<
    | {
        order: {
          id: string;
          number: string;
          totalCents: number;
          /** Needed to apportion a discount's share of the tax. */
          taxCents: number;
        };
        /**
         * The basket as it was read, and the order lines written from it, in
         * the same order. The till hangs its choices and its item notes off a
         * basket line; the receipt is built from the order's lines, which are
         * copies with new ids. This is the only thing that pairs the two.
         */
        view: { lines: { id: string }[] };
        lines: { id: string }[];
      }
    | { error: string }
  >;
  fulfil: (
    orgId: string,
    orderId: string,
    opts: { userId?: string | null; notify?: boolean },
  ) => Promise<{ error: string } | { complete: boolean }>;
  applyPaymentEvent: (
    orgId: string,
    event: {
      reference: string;
      status: string;
      eventId: string;
      amountCents?: number;
      /** How much went on a card; the rest was cash. */
      cardCents?: number;
      /** What the till gave away, posted against Till Discounts Clearing. */
      reliefCents?: number;
    },
  ) => Promise<{ applied: boolean; reason?: string }>;
  /**
   * One order and its lines, for a document somebody keeps.
   *
   * A receipt has to say what was sold, at what price, and the tax on each line
   * at the rate it was charged — and all of that is Shop's, because a counter
   * sale is a Shop order. Read-only.
   */
  orderWithLines: (
    orgId: string,
    orderId: string,
  ) => Promise<{
    order: {
      number: string;
      currency: string;
      subtotalCents: number;
      discountCents: number;
      taxCents: number;
      totalCents: number;
      /** Where the sale was taxed, recorded when it was. */
      taxCountry: string | null;
      taxRegion: string | null;
      /** Net of its own tax, which is inside `taxCents`. */
      serviceChargeCents: number;
      serviceChargeNote: string | null;
    };
    lines: {
      id: string;
      name: string;
      quantity: number;
      unitPriceCents: number;
      taxRateBp: number;
      taxRatePpm: number | null;
      taxCents: number;
    }[];
  } | null>;
  /**
   * Where the counter stands.
   *
   * The same question the tax on an in-person sale was answered from, asked
   * again by the receipt: Canada shows GST and the province's own tax on two
   * lines, the UK wants a VAT registration number, and a cash total rounds to
   * five cents in some markets and not in others.
   */
  shopPlace: (orgId: string) => Promise<Place>;
  /**
   * Why the tax on a counter sale cannot be worked out yet, or null.
   *
   * Shown when the till opens, so a counter with no province is told before
   * it quotes a customer GST alone, not when the cash is already in hand.
   */
  counterTaxProblem: (orgId: string) => Promise<string | null>;
  /**
   * Splitting money into shares that add up to exactly it.
   *
   * Borrowed rather than rewritten: a receipt showing one posted tax as two
   * lines has to land on the same cents Shop posted, and two implementations of
   * that sum is a penny of disagreement waiting to be filed by a customer.
   */
  spread: (amountCents: number, weights: number[]) => number[];
  /**
   * The whole amount, divided by ratios. Not `spread`, which caps at the sum
   * of its weights because it apportions a discount — hand that one a bill and
   * three equal weights and it returns a penny each.
   */
  apportion: (amountCents: number, weights: number[]) => number[];
  /**
   * What a scanner just read.
   *
   * One variant or none: the barcode is unique per business where it is set,
   * because a scan that resolved to two things would have the till pick one and
   * be wrong half the time without saying so. Unpublished and inactive are
   * refused by Shop rather than filtered here — a shop that took a product down
   * has taken it down, and a barcode still on the shelf is not an agreement
   * about a price.
   */
  /** The product of one of this business's variants, or null for anyone else's. */
  productOfVariant: (
    orgId: string,
    variantId: string,
  ) => Promise<string | null>;
  /** Whether a product id is one of this business's. */
  ownsProduct: (orgId: string, productId: string) => Promise<boolean>;
  variantByBarcode: (
    orgId: string,
    code: string,
  ) => Promise<{
    product: { id: string; name: string; status: string };
    variant: {
      id: string;
      name: string | null;
      sku: string | null;
      barcode: string | null;
      priceCents: number;
    };
  } | null>;
  /**
   * What one line of a sale is worth in the money that was handed over.
   *
   * Cumulative rather than a per-unit price, because the shares have to sum:
   * one of three at 1000 is 333 and two is 667, not 333 twice. Only the Shop
   * knows the sale's total, and on a discounted counter sale the goods and the
   * money are two different figures.
   */
  lineShare: (
    orgId: string,
    orderId: string,
    lineId: string,
  ) => Promise<{
    lineId: string;
    variantId: string | null;
    name: string;
    quantity: number;
    /**
     * Cumulative, and differenced by the caller.
     *
     * `upTo(already + n) - upTo(already)`. Rounding each slice on its own
     * drifts: three lines of 1000 on a sale paid at 2500 came out 833 each and
     * left a penny unrefundable for ever, so the sale never reached fully
     * refunded and its discount never reversed.
     */
    upTo: (units: number) => number;
    wholeLine: number;
  } | null>;
  /**
   * One line's goods back on the shelf. Whole line only.
   *
   * An allocation is a claim keyed by line and stock row and `release` drops
   * all of a line's, so there is no third of a claim to return. A shipped line
   * has none left and this does nothing — putting those back is a receipt with
   * a cost basis, not the release of a claim.
   */
  releaseLineStock: (
    orgId: string,
    orderId: string,
    lineId: string,
  ) => Promise<boolean>;
  /**
   * Every rehearsal thrown away: test orders and the baskets behind them.
   *
   * The till asks, because the till is what was being rehearsed. Shop decides
   * what a rehearsal is, which is the flag it wrote when the basket opened.
   */
  discardRehearsals: (
    orgId: string,
  ) => Promise<{ orders: number; baskets: number }>;
  /** What the shop prices in, and whether its sales reach the books at all. */
  settingsFor: (orgId: string) => Promise<{
    currency: string;
    postToLedger: boolean;
    /** Whether the prices somebody types already include the tax. */
    pricesIncludeTax: boolean;
  }>;
}

export const shop = () => moduleService<ShopApi>("shop");
