import type { schema } from "@sentrello/db";

/**
 * The part of the Subscriptions module the Shop's account page uses, named
 * rather than imported.
 *
 * A bundle ships on its own and the container links only the platform's
 * packages, so importing another module resolves on a developer's machine and
 * fails on a customer's. The shape is that module's promise, kept in its own
 * `api.ts`.
 *
 * Unlike the till's use of the Shop, this is **optional**: the Shop does not
 * require the Subscriptions module, and a business can sell a recurring charge
 * through Invoicing's own machinery with it absent. `hasService` is the
 * question, and the answer decides whether a seat change can be quoted and
 * prorated or simply lands on the next invoice.
 */

export const SUBSCRIPTIONS_SERVICE = "subscriptions";

/**
 * A quote, opaque on purpose. The account page asks for one, hands it to the
 * screen and sends back the total it showed; what is inside is the other
 * module's business, and picking at it here would be depending on internals
 * nobody promised.
 */
export type TermsQuoteView = Record<string, unknown> & { totalCents: number };

export interface TermsRefusal {
  error: string;
  status: 400 | 409;
  quote?: TermsQuoteView;
}

export interface SubscriptionsApi {
  /** Whether the business lets a subscriber pause, as its own screen says. */
  pausingAllowed: (orgId: string) => Promise<boolean>;
  quoteTerms: (
    orgId: string,
    profile: typeof schema.recurringProfiles.$inferSelect,
    body: { quantity?: unknown; expectTotalCents?: unknown },
  ) => Promise<{ quote: TermsQuoteView } | TermsRefusal>;
  changeTerms: (
    orgId: string,
    profile: typeof schema.recurringProfiles.$inferSelect,
    body: { quantity?: unknown; expectTotalCents?: unknown },
  ) => Promise<{ quote: TermsQuoteView; applied: unknown } | TermsRefusal>;
}
