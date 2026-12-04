import { afterAll, beforeAll, expect, test } from "bun:test";
import { db, eq, schema } from "@sentrello/db";
import { dayOf } from "@sentrello/db/day";
import { runModuleMigrations } from "@sentrello/db/module-migrations";
import { dropOrganization } from "@sentrello/db/testing";
import { runStep } from "./workflow-steps";

/**
 * The night the clocks change, for the steps that count in days.
 *
 * A day was 86,400,000 milliseconds everywhere in here. It is 23 hours on the
 * night the clocks go forward and 25 on the night they go back, so "wait a
 * day" from nine on a Saturday woke at ten on the Sunday, and an approval
 * asked at nine expired at ten a week later. And a task's due date is a day,
 * not an instant: `now` plus 24 hours, read back as its UTC day, was the day
 * after tomorrow for a rule that fired in a New York evening.
 */

const suffix = crypto.randomUUID().slice(0, 8);
const newYork = crypto.randomUUID();
const london = crypto.randomUUID();

beforeAll(async () => {
  await runModuleMigrations(
    `${import.meta.dir}/../drizzle`,
    "__drizzle_migrations_pro_core",
  );
  await db.insert(schema.organizations).values([
    {
      id: newYork,
      name: `Clocks NY ${suffix}`,
      slug: `clocks-ny-${suffix}`,
      timezone: "America/New_York",
      createdAt: new Date(),
    },
    {
      id: london,
      name: `Clocks London ${suffix}`,
      slug: `clocks-ldn-${suffix}`,
      timezone: "Europe/London",
      createdAt: new Date(),
    },
  ]);
});

afterAll(async () => {
  await dropOrganization(newYork, london);
});

const step = (
  orgId: string,
  kind: string,
  settings: Record<string, unknown>,
  now: Date,
) =>
  runStep(
    { name: kind, kind, settings },
    {
      organizationId: orgId,
      runId: crypto.randomUUID(),
      context: { record: null, steps: {} },
    },
    now,
  );

const until = (result: Awaited<ReturnType<typeof runStep>>) =>
  (result as { until?: Date }).until?.toISOString();

test("a day's wait wakes at the same time on the clock across spring forward", async () => {
  // Nine on Saturday 7 March in New York is 14:00 UTC; nine on the Sunday,
  // after the clocks went forward, is 13:00 UTC.
  const result = await step(
    newYork,
    "wait",
    { days: 1 },
    new Date("2026-03-07T14:00:00Z"),
  );
  expect(until(result)).toBe("2026-03-08T13:00:00.000Z");

  // London's night is three weeks later: nine GMT on the 28th, nine BST on
  // the 29th.
  const there = await step(
    london,
    "wait",
    { days: 1 },
    new Date("2026-03-28T09:00:00Z"),
  );
  expect(until(there)).toBe("2026-03-29T08:00:00.000Z");
});

test("a day's wait wakes at the same time on the clock across fall back", async () => {
  // Nine EDT on 31 October is 13:00 UTC; nine EST on 1 November is 14:00.
  const result = await step(
    newYork,
    "wait",
    { days: 1 },
    new Date("2026-10-31T13:00:00Z"),
  );
  expect(until(result)).toBe("2026-11-01T14:00:00.000Z");

  // Nine BST on 24 October, nine GMT on the 25th.
  const there = await step(
    london,
    "wait",
    { days: 1 },
    new Date("2026-10-24T08:00:00Z"),
  );
  expect(until(there)).toBe("2026-10-25T09:00:00.000Z");
});

test("hours in a wait stay hours, even through the hour that repeats", async () => {
  // Midnight EDT on 1 November, plus three hours of stopwatch, is two in the
  // morning EST: the clock read one o'clock twice on the way.
  const result = await step(
    newYork,
    "wait",
    { hours: 3 },
    new Date("2026-11-01T04:00:00Z"),
  );
  expect(until(result)).toBe("2026-11-01T07:00:00.000Z");
});

test("an approval's week ends at the hour it was asked, across a clock change", async () => {
  // Asked at nine EDT on Monday 26 October; a week later the clocks have gone
  // back, and nine EST is 14:00 UTC.
  const result = await step(
    newYork,
    "approval",
    { title: "Sign off", days: 7 },
    new Date("2026-10-26T13:00:00Z"),
  );
  expect(until(result)).toBe("2026-11-02T14:00:00.000Z");
});

test("a task due tomorrow is due on the business's tomorrow", async () => {
  // Half past eleven at night on 7 March in New York, and already 04:30 on
  // the 8th in UTC. Tomorrow there is the 8th — the day the clocks change.
  const result = await step(
    newYork,
    "create-task",
    { title: `Call back ${suffix}`, dueInDays: 1 },
    new Date("2026-03-08T04:30:00Z"),
  );
  expect(result.status).toBe("done");
  const [task] = await db
    .select({ dueAt: schema.tasks.dueAt })
    .from(schema.tasks)
    .where(eq(schema.tasks.organizationId, newYork));
  expect(task?.dueAt).toBeTruthy();
  expect(
    dayOf(task?.dueAt as Date)
      .toISOString()
      .slice(0, 10),
  ).toBe("2026-03-08");
});
