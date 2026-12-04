import { expect, test } from "bun:test";
import { isPrivate, parse, toNumber } from "./geo";

/**
 * Where a visitor is, worked out on this machine and nowhere else.
 *
 * The lookup is a binary search over ranges, so the two things that can be
 * wrong are the ordering of the address space and which addresses have no
 * place at all. Both are pure functions and both are swept here.
 */

test("addresses order the way a range table needs them to", () => {
  const a = toNumber("1.0.0.0");
  const b = toNumber("1.0.0.1");
  const c = toNumber("255.255.255.255");
  if (a === null || b === null || c === null) throw new Error("unparsed");
  expect(a < b).toBe(true);
  expect(b < c).toBe(true);

  /**
   * And v4 sits inside v6, so one sorted list serves both.
   *
   * Two tables and two searches would be two places for the range logic to
   * disagree with itself.
   */
  expect(toNumber("::ffff:1.0.0.0")).toBe(a);
  const v6 = toNumber("2001:db8::1");
  if (v6 === null) throw new Error("unparsed");
  expect(v6 > c).toBe(true);

  /**
   * And a v4 address sorts above the bottom of the v6 space.
   *
   * This is what the mapping is for. Without it, `0.0.0.1` is the number 1 and
   * falls inside any v6 range starting at `::` — so a table holding both
   * families would answer a British visitor with whichever country happens to
   * own the lowest v6 block.
   */
  const lowV6 = toNumber("::2");
  const lowV4 = toNumber("0.0.0.1");
  if (lowV6 === null || lowV4 === null) throw new Error("unparsed");
  expect(lowV4 > lowV6).toBe(true);
});

test("what is not an address is not given a number", () => {
  for (const bad of ["", "1.2.3", "1.2.3.4.5", "256.0.0.1", "abc", "1.2.3.x"]) {
    expect(toNumber(bad)).toBeNull();
  }
});

test("shortened v6 addresses expand the way they are written", () => {
  expect(toNumber("::1")).toBe(1n);
  expect(toNumber("::")).toBe(0n);
  // Two double-colons is not an address; it is ambiguous by definition.
  expect(toNumber("1::2::3")).toBeNull();
  expect(toNumber("2001:db8:0:0:0:0:0:1")).toBe(toNumber("2001:db8::1"));
});

/**
 * A visitor on the same network as the instance is not in a country.
 *
 * Putting one in a report as a location would be a lie a business cannot see
 * through — and on a self-hosted box behind a proxy that forgot to forward the
 * real address, it would be every visitor.
 */
test("addresses that are not on the internet have no place", () => {
  for (const ip of [
    "127.0.0.1",
    "::1",
    "10.1.2.3",
    "192.168.0.1",
    "172.16.5.4",
    "172.31.255.255",
    "169.254.1.1",
    "100.64.0.1",
    "fd00::1",
    "fe80::1",
    "::ffff:192.168.1.1",
  ]) {
    expect(isPrivate(ip)).toBe(true);
  }

  for (const ip of [
    "8.8.8.8",
    "1.1.1.1",
    "172.32.0.1",
    "100.128.0.1",
    "2001:db8::1",
  ]) {
    expect(isPrivate(ip)).toBe(false);
  }
});

test("a database file is read, and rubbish in it is skipped", () => {
  const ranges = parse(
    [
      "# a comment",
      "",
      // Out of order on purpose: the lookup binary-searches this, and a table
      // in the order the file happened to be written answers the wrong
      // country for most of the internet.
      '"8.8.8.0","8.8.8.255","US"',
      "1.0.0.0,1.0.0.255,AU,Queensland,Brisbane",
      "not,an,address",
      "9.9.9.9,9.9.9.0,GB",
      "2.0.0.0,2.0.0.255,XX1",
    ].join("\n"),
  );
  expect(ranges).toHaveLength(2);
  // Sorted, because the lookup binary-searches it.
  expect(ranges[0]?.country).toBe("AU");
  expect(ranges[1]?.country).toBe("US");
  expect(ranges[0]?.city).toBe("Brisbane");
  // A range that ends before it starts would swallow the whole table.
  expect(ranges.some((r) => r.country === "GB")).toBe(false);
});
