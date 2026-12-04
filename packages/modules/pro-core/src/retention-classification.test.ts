import { expect, test } from "bun:test";
import { schemaTableNames } from "@sentrello/module-sdk";
import {
  CLASSIFICATION_GAPS,
  ORDINARY_TABLES,
  PRO_CORE_SCHEMA,
} from "./retention-classification";

/**
 * What the declaration found, asserted.
 *
 * The declaration itself runs when the bundle loads and refuses a policy
 * against a table it could not place; this is the other half — that there are
 * no such tables to begin with. A table added tomorrow is in neither list, and
 * this fails until somebody has said what losing it would cost.
 */
test("every table pro-core adds has been classified, one way or the other", () => {
  // A new table. Decide whether losing it would stop a business answering an
  // auditor: name it in Core's `STATUTORY_TABLES` if so, and in
  // `ORDINARY_TABLES` if not.
  expect(CLASSIFICATION_GAPS.unclassified).toEqual([]);
  // Statutory and ordinary at once is somebody having decided twice, and
  // differently.
  expect(CLASSIFICATION_GAPS.both).toEqual([]);
  // And a name left behind by a table that has been renamed or removed, which
  // would quietly stop guarding anything.
  expect(CLASSIFICATION_GAPS.stale).toEqual([]);

  /*
   * And that it looked at the whole of this bundle's schema.
   *
   * Three empty lists is what a pass looks like, and it is also what a merge
   * that dropped two tables looks like. The count is the difference.
   */
  expect(CLASSIFICATION_GAPS.checked).toBe(
    schemaTableNames(PRO_CORE_SCHEMA).length,
  );
  expect(CLASSIFICATION_GAPS.checked).toBe(ORDINARY_TABLES.length);
});
