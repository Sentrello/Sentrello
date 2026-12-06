import { expect, test } from "bun:test";
import { fill, fillAll, type RunContext } from "./workflow-template";

/**
 * Putting the record into what an automation writes, and nothing more.
 *
 * Not a template language: no loops, no conditions, no expressions. Those are a
 * programming language in a text box — a thing to maintain for ever, and a way
 * to put a customer's data into a stack trace on somebody's screen.
 */

const context: RunContext = {
  record: {
    name: "Henderson job",
    value: 1200,
    contact: { firstName: "Ruth" },
    closeOn: new Date("2026-03-14T00:00:00.000Z"),
    note: null,
  },
  steps: { found: { id: "c-1", email: "ruth@example.com" } },
};

test("a placeholder becomes the value", () => {
  expect(fill("Deal: {{record.name}}", context)).toBe("Deal: Henderson job");
  expect(fill("{{ record.contact.firstName }}", context)).toBe("Ruth");
});

test("an earlier step's answer is readable by a later one", () => {
  expect(fill("{{steps.found.email}}", context)).toBe("ruth@example.com");
});

/**
 * "Dear undefined" is the classic failure of every mail merge ever written, and
 * it is worse than a blank: a blank looks like a mistake, and "undefined" looks
 * like the business is broken.
 */
test("a value that is not there leaves nothing, never the word undefined", () => {
  expect(fill("Dear {{record.nothing}},", context)).toBe("Dear ,");
  expect(fill("{{record.note}}", context)).toBe("");
  expect(fill("{{steps.missing.thing}}", context)).toBe("");
});

/**
 * Spelled, and in UTC.
 *
 * It read `14/03/2026` until 26 September 2026 — which is the fourteenth of
 * March to a British reader and nothing at all to an American one, in text
 * that goes straight into a letter to a customer. The month is a word now,
 * which is one day to every reader in the four countries this sells into.
 *
 * And the zone is named. A date column arrives as midnight UTC, so a merge
 * running on a server set west of Greenwich wrote the day before.
 */
test("a date reads as a date rather than as a timestamp", () => {
  expect(fill("Closing {{record.closeOn}}", context)).toBe(
    "Closing 14 Mar 2026",
  );
});

test("anything that is not a placeholder is left exactly alone", () => {
  expect(fill("100% of {£} and {{not a path}}", context)).toBe(
    "100% of {£} and {{not a path}}",
  );
});

/**
 * Every string in a step's settings, so no step has to remember — and one that
 * forgot would email somebody the literal text of the placeholder.
 */
test("a whole step's settings are filled, however deep", () => {
  const filled = fillAll(
    {
      subject: "About {{record.name}}",
      to: ["{{steps.found.email}}", "sales@example.com"],
      body: { text: "Worth {{record.value}}" },
      delayDays: 3,
      quiet: false,
    },
    context,
  );
  expect(filled).toEqual({
    subject: "About Henderson job",
    to: ["ruth@example.com", "sales@example.com"],
    body: { text: "Worth 1200" },
    delayDays: 3,
    quiet: false,
  });
});

/**
 * Money reads as money in an email a customer opens.
 *
 * `record` is the row, so a deal's amount is `amountCents` — and "your deal,
 * worth 250000" is a placeholder that resolved perfectly and is still wrong in
 * front of somebody. Every money column in this product ends in `Cents` and
 * holds an integer, which makes the name enough to know what the number is.
 *
 * Found 2026-09-28, alongside the published examples that named fields the row
 * does not have and rendered blank.
 */
test("a Cents field is written as an amount, not as a count of cents", () => {
  const context = {
    record: { name: "New roof", amountCents: 250_000, quantity: 3 },
    steps: {},
  };

  expect(fill("{{record.amountCents}}", context)).toBe("2,500.00");
  // Two decimal places even when it is round, because a price with one is a
  // price somebody wrote by hand.
  expect(
    fill("{{record.amountCents}}", {
      record: { amountCents: 5_000 },
      steps: {},
    }),
  ).toBe("50.00");
  // And a negative one, which a credit is.
  expect(
    fill("{{record.amountCents}}", {
      record: { amountCents: -1_250 },
      steps: {},
    }),
  ).toBe("-12.50");

  // A number that is not money is untouched: the rule is the column's name,
  // not "any number in a record".
  expect(fill("{{record.quantity}}", context)).toBe("3");
  expect(fill("{{record.name}}", context)).toBe("New roof");

  // And a missing value is still a blank rather than the word undefined,
  // which is the oldest failure in mail merge.
  expect(fill("{{record.nothing}}", context)).toBe("");
});

// "2,500.00" is two and a half in Berlin. The step passes the business's own
// way of writing figures, and a row that names its currency gets the symbol.
test("money is written the way the business writes it", () => {
  const context = {
    record: { amountCents: 127_997, currency: "EUR" },
  } as unknown as Parameters<typeof fill>[1];
  expect(fill("{{record.amountCents}}", context, "de-DE")).toBe(
    "1.279,97\u00a0€",
  );
  expect(fill("{{record.amountCents}}", context, "en-US")).toBe("€1,279.97");
});
