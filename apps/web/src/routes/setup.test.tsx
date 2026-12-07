import { describe, expect, test } from "bun:test";
import { countryFromPlaces } from "./setup";

/**
 * Setup asks "where do you operate" as a set of markets. Only a single
 * selection that names one country decides the business's own country
 * (issue #133): the EU and California are markets, and two selections
 * mean the answer is "several", not "one".
 */
describe("countryFromPlaces", () => {
  test("a single country place names that country", () => {
    expect(countryFromPlaces(["us"])).toEqual({
      code: "US",
      label: "United States",
    });
    expect(countryFromPlaces(["uk"])).toEqual({
      code: "GB",
      label: "United Kingdom",
    });
    expect(countryFromPlaces(["ca"])).toEqual({
      code: "CA",
      label: "Canada",
    });
  });

  test("markets that are not countries never name one", () => {
    expect(countryFromPlaces(["eu"])).toBeNull();
    expect(countryFromPlaces(["us-ca"])).toBeNull();
  });

  test("no selection or several selections name nothing", () => {
    expect(countryFromPlaces([])).toBeNull();
    expect(countryFromPlaces(["us", "uk"])).toBeNull();
    expect(countryFromPlaces(["us", "us-ca"])).toBeNull();
  });
});
