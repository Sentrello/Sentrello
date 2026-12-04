import { declareClassification } from "@sentrello/module-sdk";
import * as schema from "./schema";

/**
 * A file store: the files, who they were shared with, and the log of what
 * happened to them.
 *
 * A business may keep an invoice in here as a PDF, and that does not make
 * this the invoice — the record is the row in Core's tables, and this is a
 * copy of a document beside it.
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
  "document_events",
  "document_folders",
  "document_shares",
  "document_upload_links",
  "document_versions",
  "documents",
] as const;

/**
 * The gaps, returned rather than swallowed, so this repository's suite can
 * assert there are none — a declaration that quietly left a table unplaced
 * would still let the module start, and the refusal would arrive later as a
 * policy that could not register.
 */
export const classification = declareClassification(schema, ORDINARY_TABLES);
