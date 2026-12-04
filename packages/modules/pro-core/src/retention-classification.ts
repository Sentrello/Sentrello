import { declareClassification } from "@sentrello/module-sdk";
import * as formulas from "./formula-schema";
import * as mailbox from "./mailbox-schema";
import * as trash from "./trash-schema";
import * as workflows from "./workflow-schema";

/**
 * Every table this bundle adds, looked at once and decided about.
 *
 * The platform refuses a retention policy pointed at a statutory record — the
 * type resolves the table to `never`, and `addRetention` refuses it again at
 * runtime — but the refusal is by name, against a list Core keeps. A table on
 * neither that list nor a local one is a table nobody has decided about, and
 * the protection then rests on whoever writes the next sweep happening to know
 * what it holds. Core has held that property over its own schema for a while;
 * nothing in Core could prove this repository had, and until now it had not.
 *
 * Declared here rather than asserted in a test, because a test is exactly the
 * thing that can be skipped: `addRetention` refuses a policy against a table no
 * repository has placed, so this has to run for this bundle's own sweep to
 * register at all. `index.ts` imports it for that side effect.
 *
 * Being in `ORDINARY_TABLES` is not permission to sweep anything. Most of these
 * are live state no policy has any business touching either; it says only that
 * losing one would not stop a business answering an auditor. The one actually
 * swept is `workflows.runs` and the steps under it — see `workflow-retention`.
 */
export const ORDINARY_TABLES = [
  /*
   * A formula is a definition somebody typed, not a record of anything. Losing
   * one loses a computed column, which comes back by typing it again.
   */
  "formulas.fields",
  /*
   * A mailbox connection and the app credentials behind it are configuration,
   * and the entries are correspondence — what was said to a customer, which is
   * not evidence that money changed hands. An invoice emailed to somebody is
   * still an invoice.
   */
  "mailbox.apps",
  "mailbox.connections",
  "mailbox.entries",
  /*
   * A deletion that can still be undone. The copy it holds is of a CRM record
   * — contact, company, deal, task — and never of a document; the module
   * empties it itself at thirty days, which is the promise it makes.
   */
  "trash.records",
  /*
   * An automation, its versions, and the log of it running. `runs` and
   * `run_steps` are the one thing in this bundle a retention policy is
   * actually written against.
   */
  "workflows.definitions",
  "workflows.versions",
  "workflows.runs",
  "workflows.run_steps",
  "workflows.settings",
] as const;

/**
 * The four schema modules as one object, keys prefixed.
 *
 * Merged by their own export names, the second `settings` and the second
 * `entries` would overwrite the first — a table dropped on the way in, which
 * is the one way this can pass having looked at less than it was given. The
 * declaration reads the values and never the keys.
 */
export const PRO_CORE_SCHEMA: Record<string, unknown> = {};
for (const [label, module] of [
  ["formulas", formulas],
  ["mailbox", mailbox],
  ["trash", trash],
  ["workflows", workflows],
] as const) {
  for (const [name, value] of Object.entries(module)) {
    PRO_CORE_SCHEMA[`${label}.${name}`] = value;
  }
}

/** What the declaration found wanting, for the suite beside this to assert. */
export const CLASSIFICATION_GAPS = declareClassification(
  PRO_CORE_SCHEMA,
  ORDINARY_TABLES,
);
