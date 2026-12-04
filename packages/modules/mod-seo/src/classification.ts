import { declareClassification } from "@sentrello/module-sdk";
import * as schema from "./schema";

/**
 * Measurements of somebody else's search results.
 *
 * `seo.usage` is deliberately absent: it is metered and billed on, which the
 * SDK's list holds. A ranking is a reading taken on a Tuesday.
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
  "seo.ai_mentions",
  "seo.ai_prompts",
  "seo.audit_issues",
  "seo.audits",
  "seo.backlink_snapshots",
  "seo.keywords",
  "seo.projects",
  "seo.rankings",
  "seo.reports",
  "seo.settings",
] as const;

/**
 * The gaps, returned rather than swallowed, so this repository's suite can
 * assert there are none — a declaration that quietly left a table unplaced
 * would still let the module start, and the refusal would arrive later as a
 * policy that could not register.
 */
export const classification = declareClassification(schema, ORDINARY_TABLES);
