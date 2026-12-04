import { expect, test } from "bun:test";
import {
  PlaceFieldError,
  hasSubdivisions,
  normalisePlace,
  subdivisionCode,
} from "./subdivisions";

/**
 * The lookup key a tax rate is recorded under, from whatever somebody wrote.
 *
 * No database here on purpose: this is the table that turns "New York" into
 * the "NY" a rate row is stored as, and a table is exactly the thing an edit
 * breaks quietly. The rest of the rule — that anything it cannot place is
 * refused rather than charged at zero — is tested against real baskets in
 * `digital-place.test.ts`.
 */

test("a state written any way somebody writes it reaches the same code", () => {
  for (const written of ["NY", "ny", "New York", "new york", " NEW YORK "]) {
    expect(subdivisionCode("US", written)).toBe("NY");
  }
  expect(subdivisionCode("CA", "Quebec")).toBe("QC");
  expect(subdivisionCode("CA", "Prince Edward Island")).toBe("PE");
  // "CA" is California in the United States and no province at all in Canada,
  // which is why the country has to be part of the question.
  expect(subdivisionCode("US", "CA")).toBe("CA");
  expect(subdivisionCode("CA", "CA")).toBeNull();
});

test("anything that is not a state or province at all comes back as nothing", () => {
  // Null, never the input and never a rate. The caller says so out loud; the
  // one thing it must not become is a lookup that quietly finds no row.
  expect(subdivisionCode("US", "Nu York")).toBeNull();
  expect(subdivisionCode("US", "")).toBeNull();
});

test("a country whose regions do not decide tax keeps what was written", () => {
  // Neither the UK nor any member state taxes below the country, so a region
  // there is an address line. Refusing over one would be friction for nothing.
  expect(hasSubdivisions("GB")).toBe(false);
  expect(subdivisionCode("GB", "Greater London")).toBe("Greater London");
  expect(subdivisionCode("DE", "Bayern")).toBe("Bayern");
});

test("a place is cleaned once, the same way wherever it came from", () => {
  expect(normalisePlace(" us ", "california")).toEqual({
    country: "US",
    region: "CA",
  });
  expect(normalisePlace("US", "Nu York")).toEqual({
    country: "US",
    region: "Nu York",
  });
  expect(normalisePlace("", "")).toEqual({ country: null, region: null });
});

/**
 * A list or an object is not a place.
 *
 * `String(["NY"])` is "NY" and `String({})` is "[object Object]", and both
 * were stored as a shop location's region by an edit — the second one under a
 * rate lookup that then matched nothing and charged no tax at the counter.
 */
test("a list or an object where a country or region belongs is refused", () => {
  for (const [country, region] of [
    ["US", ["NY"]],
    ["US", {}],
    [["US"], "NY"],
  ] as const) {
    expect(() => normalisePlace(country, region)).toThrow(PlaceFieldError);
  }
  expect(normalisePlace("us", "new york")).toEqual({
    country: "US",
    region: "NY",
  });
});
