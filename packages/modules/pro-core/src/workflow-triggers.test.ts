import { expect, test } from "bun:test";
import {
  type Condition,
  holds,
  type RecordEvent,
  type RecordTrigger,
  triggerMatches,
  valueAt,
} from "./workflow-triggers";

/**
 * Whether a change is the one an automation was waiting for.
 *
 * The half that is wrong in interesting ways. A rule that fires when it should
 * not sends somebody an email they did not earn; a rule that does not fire when
 * it should is a business quietly not doing the thing it believes it does. The
 * second is worse, because nobody notices.
 */

const won = (over: Partial<RecordEvent> = {}): RecordEvent => ({
  entity: "deal",
  action: "updated",
  changed: ["stage"],
  before: { stage: "proposal", value: 1200, name: "Henderson job" },
  after: { stage: "won", value: 1200, name: "Henderson job" },
  ...over,
});

const onWon: RecordTrigger = {
  kind: "record",
  entity: "deal",
  action: "updated",
  fields: ["stage"],
  when: [{ field: "stage", is: "equals", value: "won" }],
};

test("the rule everybody writes first fires when it should", () => {
  expect(triggerMatches(onWon, won())).toBe(true);
});

test("and not on a different record, or a different action", () => {
  expect(triggerMatches(onWon, won({ entity: "contact" }))).toBe(false);
  expect(triggerMatches(onWon, won({ action: "deleted" }))).toBe(false);
});

/**
 * The narrowing this feature lives or dies on.
 *
 * Without it, editing the deal's description a week later is still an update to
 * a deal whose stage is won — and the customer gets the congratulations email
 * again.
 */
test("editing something else on a won deal does not fire it again", () => {
  const later = won({
    changed: ["description"],
    before: { stage: "won", description: "" },
    after: { stage: "won", description: "signed" },
  });
  expect(triggerMatches(onWon, later)).toBe(false);
});

/**
 * A creation names no changed fields, so a rule narrowed to a field does not
 * fire on one. Otherwise every new deal fires "when the stage changes", because
 * every deal is created with a stage.
 */
test("a new record does not satisfy a rule about a field changing", () => {
  const born = won({ action: "created", changed: [], before: null });
  expect(triggerMatches({ ...onWon, action: "any" }, born)).toBe(false);
});

/**
 * The loop everybody builds by accident: a rule that updates a record, watched
 * by a rule that updates a record.
 */
test("an automation's own work does not set another one off", () => {
  const byRobot = won({ causedByRunId: crypto.randomUUID() });
  expect(triggerMatches(onWon, byRobot)).toBe(false);
  expect(triggerMatches({ ...onWon, includeAutomated: true }, byRobot)).toBe(
    true,
  );
});

test("every condition has to hold, not just one", () => {
  const big: RecordTrigger = {
    ...onWon,
    when: [
      { field: "stage", is: "equals", value: "won" },
      { field: "value", is: "greater", value: 5000 },
    ],
  };
  expect(triggerMatches(big, won())).toBe(false);
  expect(
    triggerMatches(big, won({ after: { stage: "won", value: 9000 } })),
  ).toBe(true);
});

/**
 * The two conditions that are about the change rather than the state, and the
 * reason an event carries a before at all.
 */
test("changed-to is true once, and being that value is true for ever", () => {
  const became: Condition = { field: "stage", is: "changed-to", value: "won" };
  expect(holds(became, won())).toBe(true);

  // Already won, and something else was edited.
  const still = won({
    before: { stage: "won", note: "" },
    after: { stage: "won", note: "call them" },
  });
  expect(holds(became, still)).toBe(false);
  expect(holds({ field: "stage", is: "equals", value: "won" }, still)).toBe(
    true,
  );
});

test("changed-from catches a record leaving a state", () => {
  const left: Condition = { field: "stage", is: "changed-from", value: "won" };
  const reopened = won({
    before: { stage: "won" },
    after: { stage: "proposal" },
  });
  expect(holds(left, reopened)).toBe(true);
  expect(holds(left, won())).toBe(false);
});

test("empty and not-empty treat a blank string as empty", () => {
  const event = won({ after: { email: "", phone: "0113 496 0000" } });
  expect(holds({ field: "email", is: "empty" }, event)).toBe(true);
  expect(holds({ field: "phone", is: "not-empty" }, event)).toBe(true);
  expect(holds({ field: "nothing", is: "empty" }, event)).toBe(true);
});

/**
 * Compared by their JSON, or a condition on a date never holds: two dates for
 * the same moment are different objects.
 */
test("two equal dates are equal", () => {
  const when = "2026-09-11T10:00:00.000Z";
  const event = won({ after: { closeOn: new Date(when) } });
  expect(
    holds({ field: "closeOn", is: "equals", value: new Date(when) }, event),
  ).toBe(true);
});

test("a condition can reach into a record's shape", () => {
  expect(valueAt({ address: { city: "Leeds" } }, "address.city")).toBe("Leeds");
  expect(valueAt({ address: null }, "address.city")).toBeUndefined();
  expect(valueAt(null, "anything")).toBeUndefined();

  const event = won({ after: { address: { city: "Leeds" } } });
  expect(
    holds({ field: "address.city", is: "equals", value: "Leeds" }, event),
  ).toBe(true);
});

/**
 * A number typed into a form arrives as a string, and a business that wrote
 * "greater than 5000" means it whichever way the value is stored.
 */
test("a numeric comparison copes with a number written as text", () => {
  const event = won({ after: { value: "9000" } });
  expect(holds({ field: "value", is: "greater", value: 5000 }, event)).toBe(
    true,
  );
  expect(holds({ field: "value", is: "less", value: 5000 }, event)).toBe(false);
  // Not a number at all: false rather than an accident of string ordering.
  expect(holds({ field: "name", is: "greater", value: 5000 }, won())).toBe(
    false,
  );
});
