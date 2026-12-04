import { expect, test } from "bun:test";
import { assignHost, isAssignment, offerable } from "./hosts";

/**
 * Two shapes, and the difference is the difference between a clinic and a
 * meeting: round robin offers a time if *any* of them can take it, collective
 * only if *all* of them are free.
 */

const host = (userId: string, free: number[], priority = 0) => ({
  userId,
  priority,
  free,
});

test("round robin offers what anybody can take", () => {
  expect(
    offerable([host("a", [9, 10]), host("b", [10, 11])], "round_robin"),
  ).toEqual([9, 10, 11]);
});

test("collective offers only what everybody can take", () => {
  // A meeting one of them cannot attend is not a meeting.
  expect(
    offerable([host("a", [9, 10]), host("b", [10, 11])], "collective"),
  ).toEqual([10]);

  expect(
    offerable([host("a", [9]), host("b", [10]), host("c", [11])], "collective"),
  ).toEqual([]);
});

test("nobody attached offers nothing, whichever way it is assigned", () => {
  expect(offerable([], "round_robin")).toEqual([]);
  expect(offerable([], "collective")).toEqual([]);
});

test("the one with the least on gets it", () => {
  // Without this the first name takes every appointment, which is the
  // complaint every round-robin system gets first.
  expect(
    assignHost([
      { userId: "busy", priority: 0, upcoming: 9 },
      { userId: "quiet", priority: 1, upcoming: 2 },
    ]),
  ).toBe("quiet");
});

test("priority settles a tie, and the id settles that", () => {
  expect(
    assignHost([
      { userId: "second", priority: 1, upcoming: 3 },
      { userId: "first", priority: 0, upcoming: 3 },
    ]),
  ).toBe("first");

  // Same load, same priority: stable rather than whichever the database
  // happened to return first.
  expect(
    assignHost([
      { userId: "b", priority: 0, upcoming: 1 },
      { userId: "a", priority: 0, upcoming: 1 },
    ]),
  ).toBe("a");
});

test("nobody free means nobody is given it", () => {
  expect(assignHost([])).toBeNull();
});

test("an assignment is one of the three", () => {
  expect(isAssignment("round_robin")).toBe(true);
  expect(isAssignment("collective")).toBe(true);
  expect(isAssignment("single")).toBe(true);
  expect(isAssignment("whoever")).toBe(false);
});
