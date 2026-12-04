import type { schema } from "@sentrello/db";
import { pausingAllowed } from "./settings";
import {
  type TermsBody,
  type TermsChanged,
  type TermsQuote,
  type TermsRefusal,
  changeTerms,
  quoteTerms,
} from "./terms";

/**
 * What another module may use, and nothing else.
 *
 * Modules cooperate through the database wherever they can, and this one does:
 * a subscription is a row in the platform's own `recurringProfiles`, so the
 * Shop's account page can list a customer's subscriptions without knowing this
 * module exists, and does.
 *
 * *Changing what somebody pays* is the case reading does not cover. It is a
 * quote, a proration policy the business chose, an invoice, a card charge and
 * a standing discount, and a second door answering those questions its own way
 * is how the Shop's account page came to move a subscriber's seat count with
 * no quote and no proration at all. So this is offered: one answer, asked for
 * by name.
 *
 * Offered rather than exported, because a bundle ships alone and the container
 * links only the platform's packages — one bundle importing another resolves
 * in development and fails on a customer's instance.
 *
 * **A consumer need not require this module.** Shop does not:
 * `hasService("subscriptions")` is the question to ask, and when the answer
 * is no there is no proration, no card on file and no quote to show — a
 * change simply lands on the next invoice, which is what the platform's
 * default policy says anyway. Nothing raises that invoice without this
 * module, mind: the billing run is here.
 */

type Profile = typeof schema.recurringProfiles.$inferSelect;

export interface SubscriptionsApi {
  /**
   * Whether this business lets a subscriber pause.
   *
   * Every door onto a pause asks the same setting, and the Shop's account page
   * is a door the business never watches.
   */
  pausingAllowed: (orgId: string) => Promise<boolean>;
  /**
   * What a change would cost, before anybody agrees to it. Writes nothing.
   *
   * The profile is passed in rather than looked up by id: the door has
   * already found it, and it found it by asking whether it belongs to the
   * person asking — which is a question only the door can answer.
   */
  quoteTerms: (
    orgId: string,
    profile: Profile,
    body: TermsBody,
  ) => Promise<TermsQuote | TermsRefusal>;
  /**
   * Make the change, for exactly the figure that was quoted.
   *
   * `expectTotalCents` is required here. This is the surface a customer's own
   * screen reaches, so the card being charged is theirs, and nothing may be
   * taken from it that they were not shown first.
   */
  changeTerms: (
    orgId: string,
    profile: Profile,
    body: TermsBody,
  ) => Promise<TermsChanged | TermsRefusal>;
}

export const SUBSCRIPTIONS_SERVICE = "subscriptions";

export const subscriptionsApi: SubscriptionsApi = {
  pausingAllowed,
  quoteTerms: (orgId, profile, body) =>
    quoteTerms(orgId, profile, body, new Date()),
  changeTerms: (orgId, profile, body) =>
    changeTerms(orgId, profile, body, new Date(), "required"),
};
