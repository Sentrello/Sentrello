import { declareClassification } from "@sentrello/module-sdk";
import * as schema from "./schema";

/**
 * The settings, and the authority to charge.
 *
 * The subscription itself is a `recurring_profiles` row in Core's tables and
 * is statutory there. What was taken, what failed, what the customer moved
 * between and what was chased is statutory too, and none of it is here.
 *
 * A card on file and an opt-out are live state: the permission a business
 * holds to take money, not a record that it did.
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
  "subscriptions.autopay_opt_outs",
  "subscriptions.cards_on_file",
  "subscriptions.dunning_settings",
  /*
   * What the business counts, and what it charges for counting it: catalogue
   * rows. A meter is a code and a label; a plan's meter is a tier table. Both
   * are the price list rather than the sale — the amounts a customer was
   * actually charged are copied onto the usage charge's own working, which is
   * statutory, exactly as a subscription copies the price it was sold at.
   */
  "subscriptions.meters",
  "subscriptions.plan_usage",
  "subscriptions.settings",
] as const;

/**
 * The gaps, returned rather than swallowed, so this repository's suite can
 * assert there are none — a declaration that quietly left a table unplaced
 * would still let the module start, and the refusal would arrive later as a
 * policy that could not register.
 */
export const classification = declareClassification(schema, ORDINARY_TABLES);
