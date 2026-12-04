import { expect, test } from "bun:test";
import { readLines } from "./purchases";

/**
 * A bill's line is read, not coerced.
 *
 * `Number(["500"])` is 500 and `Number([])` is 0, so a price sent in a list
 * passed "whole cents" and became a $5 bill — or a free one. `String({})` is
 * "[object Object]", which passed "a description". Each is refused by line.
 */
test("a list or an object in a bill line is refused, not coerced", () => {
  const line = { description: "Proof prints", unitPriceCents: 6400 };
  for (const bad of [
    { ...line, unitPriceCents: ["500"] },
    { ...line, unitPriceCents: [] },
    { ...line, quantityMilli: ["2000"] },
    { ...line, taxRatePpm: ["88750"] },
    { ...line, taxRateBp: {} },
    { ...line, description: {} },
    // An id sent as an object was stored as the id "[object Object]".
    { ...line, accountId: {} },
    { ...line, taxDefinitionId: ["x"] },
    { ...line, classId: 7 },
    { ...line, locationId: {} },
  ]) {
    expect(refused(bad), JSON.stringify(bad)).toBe(true);
  }
});

/** Refused either way a line can be: an error returned, or a 400 thrown. */
function refused(line: Record<string, unknown>): boolean {
  try {
    return "error" in readLines([line]);
  } catch (e) {
    return (e as { status?: number }).status === 400;
  }
}

test("and an ordinary line, digits as text included, still reads", () => {
  const read = readLines([
    {
      description: "Proof prints",
      unitPriceCents: "6400",
      quantityMilli: 2000,
    },
  ]);
  expect("lines" in read && read.lines[0]).toMatchObject({
    description: "Proof prints",
    unitPriceCents: 6400,
    quantityMilli: 2000,
    taxRatePpm: 0,
  });
});
