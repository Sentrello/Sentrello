import { expect, test } from "bun:test";
import { typedNumber } from "./typed-number";

test("a number that cannot be read is sent as typed, never as null", () => {
  expect(typedNumber("4.50", (n) => Math.round(n * 100))).toBe(450);
  expect(typedNumber(" 6 ")).toBe(6);
  for (const text of ["4,50", "$4.50", "six", "1e999"]) {
    const sent = typedNumber(text, (n) => Math.round(n * 100));
    expect([text, JSON.stringify(sent)]).toEqual([text, JSON.stringify(text)]);
  }
});
