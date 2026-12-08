import { expect, test } from "bun:test";
import { typedNumber } from "./typed-number";

test("a number that cannot be read is sent as typed, never as null", () => {
  expect(typedNumber("5.6", Math.round)).toBe(6);
  expect(typedNumber(" 6 ")).toBe(6);
  for (const text of ["4,50", "$4.50", "six", "1e999"]) {
    const sent = typedNumber(text, Math.round);
    expect([text, JSON.stringify(sent)]).toEqual([text, JSON.stringify(text)]);
  }
});
