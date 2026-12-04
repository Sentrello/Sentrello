/** One subscription as the portal reads it. Shared by the page and its test. */
export interface SubscriptionRow {
  id: string;
  /** Null when nobody named it — the plan's own name stands in. */
  name: string | null;
  status: string;
  interval: string;
  intervalCount: number;
  quantity: number;
  /** Null on a profile that has never been priced; shown as nothing owed. */
  unitPriceCents: number | null;
  currency: string;
  nextRunAt: Date | string | null;
  cancelAt: Date | string | null;
  trialEndsAt: Date | string | null;
  /**
   * What the next invoice will actually say, as the billing run would plan it.
   *
   * Absent on a caller that has not asked for one — the JSON answer, and this
   * type's own tests — so the card falls back to what it drew before.
   */
  next?: {
    money: { taxCents: number; totalCents: number } | null;
    period: { from: Date | string; to: Date | string } | null;
    says: string;
    /**
     * What they have used so far, where the plan meters something.
     *
     * Shown to the customer because it is the part of the figure that is still
     * moving, and because "how many have I used" is the question a metered
     * customer opens this page to answer — the alternative is emailing to ask.
     */
    usage?: {
      /** The charge's own name, as the invoice line says it. */
      meter: string;
      /** What was counted, per meter: one charge may price several. */
      counts: { unit: string; label: string; quantity: number }[];
      amountCents: number;
      /** Accruing rather than on this invoice — see the note on the card. */
      carrying?: boolean;
    }[];
  } | null;
}
