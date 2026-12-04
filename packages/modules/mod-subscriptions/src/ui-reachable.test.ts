import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * The bug class this module keeps producing: built, correct, unreachable.
 *
 * A seat count was validated in `resolveTarget`, priced in every quote, and
 * refused by a fixed discount that could not divide by it — end to end on
 * the server, and `grep -n quantity ui/src/index.tsx` returned the interface
 * field and two read-only displays. No input, in the create form or on the
 * detail card. The only door that could move a seat count was the Shop's
 * account page, so a business without the Shop had a feature it had paid for
 * and could not sell.
 *
 * A browser is the only thing that can say whether a control is usable; what
 * this asks is the question that was actually answered wrongly for weeks —
 * whether the field exists at all, and whether what it holds reaches the
 * server. Both are true or false in the source.
 */
/*
 * Read from here rather than from a test beside the screen: the UI package
 * compiles with `types: []`, which is what stops a browser bundle reaching
 * for a server global, and a test file next to `index.tsx` would need that
 * turned off for the whole package.
 */
const screen = readFileSync(
  join(import.meta.dir, "..", "ui", "src", "index.tsx"),
  "utf8",
);

test("a seat count can be typed on this module's own screens", () => {
  // Two inputs bound to the seat state: one on the create form, one on the
  // subscriber's detail card.
  const inputs = [...screen.matchAll(/value=\{seats\}/g)];
  expect(inputs).toHaveLength(2);
  const handlers = [...screen.matchAll(/setSeats\(e\.target\.value\)/g)];
  expect(handlers).toHaveLength(2);
});

test("what is typed into it reaches the server, on both doors", () => {
  /*
   * Three sends, and each one is a door a seat count has to survive:
   * subscribing somebody, quoting a plan move, quoting a price or seat
   * change. A field that renders and posts nothing is the same bug wearing
   * a control.
   */
  const sends = [...screen.matchAll(/quantity: Number\(seats\) \|\| 1/g)];
  expect(sends).toHaveLength(3);

  // And the quote is what the change is confirmed against, so the seat count
  // has to be in the body that was quoted rather than added afterwards.
  expect(screen).toContain("change.mutate({ ...asked, expectTotalCents:");
});
