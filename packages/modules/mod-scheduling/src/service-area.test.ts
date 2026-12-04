import { expect, test } from "bun:test";
import {
  describeServiceArea,
  normalizePostcode,
  withinServiceArea,
} from "./service-area";

test("one postcode written three ways is one postcode", () => {
  expect(normalizePostcode("SW1A 1AA")).toBe("SW1A1AA");
  expect(normalizePostcode("sw1a-1aa")).toBe("SW1A1AA");
  expect(normalizePostcode(" 80202 ")).toBe("80202");
});

test("a business that has not set an area goes everywhere", () => {
  // Every instance starts here, and bookings must not start being refused.
  expect(withinServiceArea([], "80202")).toBe(true);
  expect(withinServiceArea(["  ", ""], "80202")).toBe(true);
});

test("a prefix covers the postcodes underneath it", () => {
  expect(withinServiceArea(["802"], "80202")).toBe(true);
  expect(withinServiceArea(["802"], "80301")).toBe(false);
});

test("a full postcode covers exactly itself", () => {
  expect(withinServiceArea(["SW1A 1AA"], "sw1a1aa")).toBe(true);
  expect(withinServiceArea(["SW1A 1AA"], "SW1A 2AA")).toBe(false);
});

test("no postcode is outside an area that has been set", () => {
  expect(withinServiceArea(["802"], "")).toBe(false);
  expect(withinServiceArea(["802"], "  -- ")).toBe(false);
});

test("the area reads back the way it was typed", () => {
  expect(describeServiceArea(["802", "803"])).toBe("802, 803");
  expect(describeServiceArea([])).toBe("");
  expect(describeServiceArea(["1", "2", "3", "4", "5", "6", "7"])).toBe(
    "1, 2, 3, 4, 5, 6 and 1 more",
  );
});
