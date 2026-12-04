import { expect, test } from "bun:test";
import { type PickableGroup, openingPicks } from "./opening-picks";

/**
 * "Ticked by default" ticks something.
 *
 * `modifiers.preselected` has been stored, offered on the admin form and sent to
 * the till since modifier groups were built, and the chooser opened with nothing
 * picked — so a business that marked whole milk as the default watched every
 * order ring without it. A visible setting that decides nothing.
 */
const group = (
  maxChoices: number | null,
  modifiers: { id: string; preselected?: boolean }[],
): PickableGroup => ({ maxChoices, modifiers });

test("a modifier marked default opens ticked", () => {
  expect(
    openingPicks([
      group(null, [{ id: "whole", preselected: true }, { id: "oat" }]),
    ]),
  ).toEqual(["whole"]);
});

test("a group nobody marked opens empty", () => {
  expect(
    openingPicks([group(null, [{ id: "vanilla" }, { id: "hazelnut" }])]),
  ).toEqual([]);
});

/**
 * And a group's own limit is never broken before a finger touches it.
 *
 * The defaults are typed on one screen and the limits on another, so two
 * defaults in a group that takes one is a thing a business can save. Opening
 * with both ticked would break the maximum and let `unanswered` pass on a sale
 * the till would then refuse.
 */
test("two defaults in a group that takes one leaves the last", () => {
  expect(
    openingPicks([
      group(1, [
        { id: "small", preselected: true },
        { id: "large", preselected: true },
      ]),
    ]),
  ).toEqual(["large"]);
});

test("a group that takes two keeps two of three", () => {
  expect(
    openingPicks([
      group(2, [
        { id: "a", preselected: true },
        { id: "b", preselected: true },
        { id: "c", preselected: true },
      ]),
    ]),
  ).toEqual(["b", "c"]);
});

/** A group that takes none is a group nothing opens ticked. */
test("a maximum of nought ticks nothing", () => {
  expect(openingPicks([group(0, [{ id: "x", preselected: true }])])).toEqual(
    [],
  );
});

test("every group contributes, in the order they are asked", () => {
  expect(
    openingPicks([
      group(1, [{ id: "whole", preselected: true }]),
      group(null, [{ id: "double", preselected: true }]),
    ]),
  ).toEqual(["whole", "double"]);
});
