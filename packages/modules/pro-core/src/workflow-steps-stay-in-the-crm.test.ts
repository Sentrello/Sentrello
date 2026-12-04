import { expect, test } from "bun:test";
import { entityTable } from "./workflow-steps";

/**
 * An automation may edit CRM records and nothing else.
 *
 * The published automations page tells a reader that a rule "acts as the person
 * who published it… so writing a rule is not a way around your own permissions",
 * and publishing needs `manage` on the CRM. **Nothing checks a permission while a
 * step runs.** The claim holds for one reason only: every table a step can reach
 * is inside what `crm:manage` already grants.
 *
 * Which makes the list of reachable tables a security boundary that looks like a
 * convenience. Adding `invoice` to it would let anybody who can publish a rule
 * edit the books, and the page would have become untrue without a word of it
 * changing — the worst shape a documentation claim can fail in.
 *
 * So the words are pinned, with the reason, and a fifth one fails here.
 */
const IN_THE_CRM = ["company", "contact", "deal", "task"] as const;

test("a step can address CRM records and nothing else", () => {
  for (const word of IN_THE_CRM) {
    expect(entityTable(word), `${word} should be addressable`).not.toBeNull();
  }

  /*
   * And nothing beyond them. Asked of the words a business would actually try
   * rather than of the map's own keys: reading the keys back out of the thing
   * under test is a check that agrees with whatever it finds.
   */
  for (const beyond of [
    "invoice",
    "quote",
    "payment",
    "bill",
    "journal",
    "account",
    "order",
    "product",
    "user",
    "organization",
    "policy",
    "subscription",
  ]) {
    expect(
      entityTable(beyond),
      `${beyond} is outside crm:manage, so a rule must not reach it`,
    ).toBeNull();
  }
});
