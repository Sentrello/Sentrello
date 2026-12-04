import { expect, test } from "bun:test";
import { printsInTheBrowser } from "./receipt-outcome";

test("a counter with no printer set up gets the browser's dialogue", () => {
  expect(printsInTheBrowser({ printedOn: null, printError: null })).toBe(true);
});

test("a receipt a printer already took is not printed twice", () => {
  expect(
    printsInTheBrowser({ printedOn: "Front counter", printError: null }),
  ).toBe(false);
});

test("a printer that refused it falls through to the browser", () => {
  // The whole reason this is not simply "did a printer take it": out of paper
  // is the case where the customer still needs something.
  expect(
    printsInTheBrowser({ printedOn: "Front counter", printError: "no paper" }),
  ).toBe(true);
});
