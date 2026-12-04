import { afterAll, beforeAll, expect, test } from "bun:test";
import { and, db, eq, schema } from "@sentrello/db";
import { runModuleMigrations } from "@sentrello/db/module-migrations";
import { fireSchedules } from "./workflow-engine";
import { definitions, runSteps, runs, versions } from "./workflow-schema";
import { runStep } from "./workflow-steps";

/**
 * A rule over a business with more records than one read takes.
 *
 * The for-each and the scheduled automation both read the first five thousand
 * rows of the table, in no order, and filtered those. A business with five
 * thousand and one contacts had one that no rule could ever reach, and which
 * one it was depended on where the database happened to keep it. Nothing said
 * so: the run read "done", over nobody.
 */

const suffix = crypto.randomUUID().slice(0, 8);
const orgId = crypto.randomUUID();

beforeAll(async () => {
  await runModuleMigrations(
    `${import.meta.dir}/../drizzle`,
    "__drizzle_migrations_pro_core",
  );
  await db.insert(schema.organizations).values({
    id: orgId,
    name: `Past the first ${suffix}`,
    slug: `past-the-first-${suffix}`,
    createdAt: new Date(),
  });
  // Five thousand who match nothing, written first, then the one who does.
  await db.insert(schema.contacts).values(
    Array.from({ length: 5000 }, (_, i) => ({
      organizationId: orgId,
      name: `Lead ${suffix} ${i}`,
      status: "lead",
    })),
  );
  await db.insert(schema.contacts).values({
    organizationId: orgId,
    name: `The one ${suffix}`,
    status: "customer",
  });
});

afterAll(async () => {
  await db.delete(runSteps).where(eq(runSteps.organizationId, orgId));
  await db.delete(runs).where(eq(runs.organizationId, orgId));
  await db.delete(versions).where(eq(versions.organizationId, orgId));
  await db.delete(definitions).where(eq(definitions.organizationId, orgId));
  await db
    .delete(schema.contacts)
    .where(eq(schema.contacts.organizationId, orgId));
  await db
    .delete(schema.organizations)
    .where(eq(schema.organizations.id, orgId));
});

const customers = [{ field: "status", is: "equals", value: "customer" }];

test("a for-each finds the record after the five thousandth", async () => {
  // The children ride on the step the way a published version stores them,
  // which the dispatcher's own type does not spell out.
  const forEach = {
    kind: "for-each",
    settings: { entity: "contact", when: customers },
    steps: [{ name: "look", kind: "filter" }],
  };
  const result = await runStep(
    forEach,
    {
      organizationId: orgId,
      runId: crypto.randomUUID(),
      context: { record: null, steps: {} },
    },
    new Date(),
  );
  expect(result.status).toBe("done");
  const output = (
    result as unknown as {
      output: { items: number; log: { record: string }[] };
    }
  ).output;
  expect(output.items).toBe(1);
  expect(output.log[0]?.record).toBe(`The one ${suffix}`);
});

test("a scheduled automation finds the record after the five thousandth", async () => {
  const definitionId = crypto.randomUUID();
  const versionId = crypto.randomUUID();
  await db.insert(definitions).values({
    id: definitionId,
    organizationId: orgId,
    name: `Nine o'clock ${suffix}`,
    status: "live",
    liveVersionId: versionId,
  });
  await db.insert(versions).values({
    id: versionId,
    organizationId: orgId,
    definitionId,
    version: 1,
    trigger: {
      kind: "schedule",
      entity: "contact",
      when: customers,
      schedule: { every: "day", at: "00:00" },
    },
    steps: [{ name: "look", kind: "filter" }],
  });

  await fireSchedules(new Date());

  const started = await db
    .select({ context: runs.context, detail: runs.detail })
    .from(runs)
    .where(
      and(eq(runs.organizationId, orgId), eq(runs.definitionId, definitionId)),
    );
  expect(
    started.map((r) => (r.context.record as { name?: string } | null)?.name),
  ).toEqual([`The one ${suffix}`]);
});
