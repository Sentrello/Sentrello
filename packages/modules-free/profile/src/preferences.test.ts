import { expect, test } from "bun:test";
import { defaultsFor, normalize } from "./preferences";

/**
 * A British business's people read British dates until they say otherwise.
 *
 * The default was month first for everybody, so the invoice screen of a
 * business in York said "Issued Dec 7, 2026" to a reader who had never
 * opened their profile.
 */
test("the date order follows the business's country", () => {
  expect(defaultsFor("GB").dateFormat).toBe("DMY");
  expect(defaultsFor("DE").dateFormat).toBe("DMY");
  expect(defaultsFor("US").dateFormat).toBe("MDY");
  expect(defaultsFor("CA").dateFormat).toBe("MDY");
  // No country yet is what every instance did before it was asked.
  expect(defaultsFor(null).dateFormat).toBe("MDY");
});

test("a saved choice is kept, and only a missing one takes the default", () => {
  expect(normalize({ dateFormat: "MDY" }, defaultsFor("GB")).dateFormat).toBe(
    "MDY",
  );
  expect(normalize({ timezone: "" }, defaultsFor("GB")).dateFormat).toBe("DMY");
});
