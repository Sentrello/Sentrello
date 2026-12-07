import { expect, test } from "bun:test";
import { regimeOf } from "./regime-of";

/**
 * "Where you trade" started on the United Kingdom for every business, so a
 * business in Montreal was offered VAT at 20% unless it read the select.
 */
test("where you trade starts from the business's own country", () => {
  expect(regimeOf("CA")).toBe("ca");
  expect(regimeOf("US")).toBe("us");
  expect(regimeOf("GB")).toBe("uk");
  expect(regimeOf("DE")).toBe("eu");
  expect(regimeOf(undefined)).toBe("us");
});
