import { expect, test } from "bun:test";
import { ApiError } from "./api";
import { needsSecondFactor } from "./second-factor";

const refusal =
  "this business requires a second factor for your role. Set one up in your profile.";

test("the server's second-factor refusal is recognised", () => {
  expect(
    needsSecondFactor(new ApiError(403, "GET /api/_meta failed", refusal)),
  ).toBe(true);
});

test("anything else keeps its own screen", () => {
  expect(
    needsSecondFactor(
      new ApiError(403, "GET /api/_meta failed", "You don't have permission"),
    ),
  ).toBe(false);
  expect(
    needsSecondFactor(new ApiError(500, "GET /api/_meta failed", refusal)),
  ).toBe(false);
  expect(needsSecondFactor(new Error(refusal))).toBe(false);
  expect(needsSecondFactor(undefined)).toBe(false);
});
