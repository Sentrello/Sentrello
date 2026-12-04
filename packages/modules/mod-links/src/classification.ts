import { declareClassification } from "@sentrello/module-sdk";
import * as schema from "./schema";

/**
 * Short links, and the traffic on them.
 *
 * `links.events` is deliberately absent: it is the metered basis a bill is
 * computed from, which makes it evidence rather than a log, and the SDK's
 * list holds it. A click is analytics about the same traffic, and is swept
 * at thirty days.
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
  "links.clicks",
  "links.customers",
  "links.domains",
  "links.folders",
  "links.link_tags",
  "links.links",
  "links.settings",
  "links.tags",
  "links.visitor_salts",
  "links.webhook_deliveries",
  "links.webhooks",
] as const;

/**
 * The gaps, returned rather than swallowed, so this repository's suite can
 * assert there are none — a declaration that quietly left a table unplaced
 * would still let the module start, and the refusal would arrive later as a
 * policy that could not register.
 */
export const classification = declareClassification(schema, ORDINARY_TABLES);
