import { declareClassification } from "@sentrello/module-sdk";
import * as schema from "./schema";

/**
 * Lists, campaigns, and the delivery record behind them.
 *
 * A bounce is kept for years and a hard one for ever — not because it is
 * evidence of money, but because why an address was suppressed is the
 * question asked years later. That is the policy's own window, not this
 * list's business.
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
  "newsletter.bounces",
  "newsletter.campaign_clicks",
  "newsletter.campaign_lists",
  "newsletter.campaign_messages",
  "newsletter.campaign_views",
  "newsletter.campaigns",
  "newsletter.lists",
  "newsletter.privacy_requests",
  "newsletter.segments",
  "newsletter.settings",
  "newsletter.smtp_servers",
  "newsletter.subscribers",
  "newsletter.subscriptions",
  "newsletter.templates",
] as const;

/**
 * The gaps, returned rather than swallowed, so this repository's suite can
 * assert there are none — a declaration that quietly left a table unplaced
 * would still let the module start, and the refusal would arrive later as a
 * policy that could not register.
 */
export const classification = declareClassification(schema, ORDINARY_TABLES);
