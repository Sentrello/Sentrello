import { expect, test } from "bun:test";
import {
  SENTRELLO_CREDIT,
  creditFooter,
  creditFor,
  instanceCredit,
} from "./credit";

/**
 * What goes at the foot of a page a visitor sees: ours, on every instance,
 * with nothing that turns it off.
 */

test("every organization's public pages credit Sentrello", async () => {
  expect(await creditFor(crypto.randomUUID())).toEqual(SENTRELLO_CREDIT);
  // What Pro and Modules still pass as a second argument changes nothing.
  expect(await creditFor(crypto.randomUUID(), true)).toEqual(SENTRELLO_CREDIT);
  expect(await creditFor(crypto.randomUUID(), false)).toEqual(SENTRELLO_CREDIT);
});

test("so does the sign-in page, which has no organization to ask about", async () => {
  expect(await instanceCredit()).toEqual(SENTRELLO_CREDIT);
});

test("the line is drawn as a link that opens beside the page, not over it", () => {
  expect(creditFooter(SENTRELLO_CREDIT)).toBe(
    '<p class="credit"><a href="https://sentrello.com" target="_blank" rel="noopener noreferrer">Powered by Sentrello</a></p>',
  );
});

test("text handed to the footer is escaped, and none draws nothing", () => {
  expect(creditFooter({ text: "<b>Pike & Co</b>", url: null })).toBe(
    '<p class="credit">&lt;b&gt;Pike &amp; Co&lt;/b&gt;</p>',
  );
  expect(creditFooter(null)).toBe("");
  expect(creditFooter({ text: "  ", url: null })).toBe("");
});
