import { expect, test } from "bun:test";
import { cleanAddress } from "./checkout";
import { PlaceFieldError } from "./subdivisions";

/**
 * A buyer's address is read, not stringified.
 *
 * `String({})` is "[object Object]", which this stored as somebody's street
 * and printed on the packing slip. Refused by field instead.
 */
test("an object or a list in a delivery address is refused", () => {
  const address = { line1: "114 Greene Street", country: "US", region: "NY" };
  expect(() => cleanAddress({ ...address, line1: {} })).toThrow(
    PlaceFieldError,
  );
  expect(() => cleanAddress({ ...address, city: ["New York"] })).toThrow(
    PlaceFieldError,
  );
  expect(cleanAddress(address)?.line1).toBe("114 Greene Street");
});
