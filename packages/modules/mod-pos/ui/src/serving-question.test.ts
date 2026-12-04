import { expect, test } from "bun:test";
import { servingGate } from "./serving-question";

const dining = {
  prompt: "first",
  waysOfSelling: 3,
  stillAsking: false,
  answered: false,
  onTheTill: false,
  finished: false,
};

test("a dining room that asked to be asked first is asked first", () => {
  expect(servingGate(dining)).toBe("ask");
});

test("a counter is never stopped before the keypad", () => {
  expect(servingGate({ ...dining, prompt: "inline" })).toBe("sell");
  // Nobody has been to the Serving screen, which reads as inline.
  expect(servingGate({ ...dining, prompt: null })).toBe("sell");
});

test("one way of selling is no question, whichever flow was picked", () => {
  expect(servingGate({ ...dining, waysOfSelling: 1 })).toBe("sell");
  expect(servingGate({ ...dining, waysOfSelling: 0 })).toBe("sell");
});

test("asked once a sale, not once a shift", () => {
  // The answer is kept between sales deliberately, so "answered" is what says
  // this sale has been asked about — without it the question comes once.
  expect(servingGate({ ...dining, answered: true })).toBe("sell");
});

test("not over a sale already on the till, nor over a finished one", () => {
  expect(servingGate({ ...dining, onTheTill: true })).toBe("sell");
  expect(servingGate({ ...dining, finished: true })).toBe("sell");
});

/**
 * The case the first version of this got wrong.
 *
 * The settings and the ways of selling come from two requests. Read as "no
 * setting" while they are in flight, the till opens the keypad — and the sale
 * that goes through in that moment is the first one of the day, on the morning
 * somebody's connection is slow. It waits instead.
 */
test("an unanswered question is not read as no", () => {
  expect(servingGate({ ...dining, stillAsking: true, prompt: null })).toBe(
    "wait",
  );
  // Including when what is not yet known is how many ways there are to sell.
  expect(servingGate({ ...dining, stillAsking: true, waysOfSelling: 0 })).toBe(
    "wait",
  );
});

test("waiting never becomes blocking", () => {
  // A sale already open does not wait for a setting that decides nothing about
  // it, which is what keeps a till that has lost its connection selling.
  expect(servingGate({ ...dining, stillAsking: true, onTheTill: true })).toBe(
    "sell",
  );
  expect(servingGate({ ...dining, stillAsking: true, answered: true })).toBe(
    "sell",
  );
});
