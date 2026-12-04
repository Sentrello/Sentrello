import { expect, test } from "bun:test";
import { schemaTableNames } from "@sentrello/module-sdk";
import { CLASSIFICATION_GAPS } from "./retention-classification";
import * as projectSchema from "./schema";

/**
 * What the declaration found, asserted.
 *
 * The declaration runs when the module loads and refuses a policy against a
 * table it could not place; this is the other half — that there are no such
 * tables to begin with. A table added tomorrow is in neither list, and this
 * fails until somebody has said what losing it would cost.
 */
test("every table pro-projects adds has been classified, one way or the other", () => {
  // A new table. Decide whether losing it would stop a business answering an
  // auditor: name it in Core's `STATUTORY_TABLES` if so, and in
  // `ORDINARY_TABLES` if not.
  expect(CLASSIFICATION_GAPS.unclassified).toEqual([]);
  // And in both, which is somebody having decided twice and differently.
  expect(CLASSIFICATION_GAPS.both).toEqual([]);
  expect(CLASSIFICATION_GAPS.stale).toEqual([]);

  // And that it looked at this module's schema rather than at something that
  // was not one: three empty lists is also what that would produce.
  expect(CLASSIFICATION_GAPS.checked).toBe(
    schemaTableNames(projectSchema as Record<string, unknown>).length,
  );
});
