import { afterAll, beforeAll, expect, test } from "bun:test";
import { and, eq } from "drizzle-orm";
import { db } from "./client";
import { recordChanged } from "./record-events";
import { securityEvents } from "./schema";
import { record } from "./security-events";
import { dropOrganization, makeOrganization } from "./testing";

/**
 * A log that never throws, called inside somebody else's transaction.
 *
 * Its catch hides a failed insert from the caller, but Postgres does not: the
 * transaction is aborted, the caller carries on and returns, and its COMMIT
 * is answered with a rollback. A security policy saved this way answered 200
 * and was not saved. Each logger writes in a savepoint now, so its failure
 * stays its own.
 */

const orgId = crypto.randomUUID();
// No such business, so the log's own insert fails on its foreign key.
const nobody = crypto.randomUUID();

beforeAll(async () => {
  await makeOrganization(orgId);
});

afterAll(async () => {
  await dropOrganization(orgId);
});

/** The caller's own work, then a log that fails, in one transaction. */
async function callerSurvives(failingLog: () => Promise<void>) {
  const marker = crypto.randomUUID();
  await db.transaction(async (tx) => {
    await tx.insert(securityEvents).values({
      organizationId: orgId,
      action: "group.created",
      subjectName: marker,
    });
    await failingLog();
  });
  const kept = await db
    .select()
    .from(securityEvents)
    .where(
      and(
        eq(securityEvents.organizationId, orgId),
        eq(securityEvents.subjectName, marker),
      ),
    );
  expect(kept).toHaveLength(1);
}

test("a security event that cannot be written does not roll back the caller", async () => {
  // The unchained path, which is the one that wrote with a bare insert.
  const saved = [
    process.env.SENTRELLO_SECRET_KEY,
    process.env.BETTER_AUTH_SECRET,
  ];
  process.env.SENTRELLO_SECRET_KEY = "";
  process.env.BETTER_AUTH_SECRET = "";
  try {
    await callerSurvives(() =>
      record({ organizationId: nobody, actor: null, action: "group.created" }),
    );
  } finally {
    // Assigning undefined would store the word "undefined".
    if (saved[0] === undefined) delete process.env.SENTRELLO_SECRET_KEY;
    else process.env.SENTRELLO_SECRET_KEY = saved[0];
    if (saved[1] === undefined) delete process.env.BETTER_AUTH_SECRET;
    else process.env.BETTER_AUTH_SECRET = saved[1];
  }
});

test("a record change that cannot be written does not roll back the caller", async () => {
  await callerSurvives(() =>
    recordChanged({
      organizationId: nobody,
      entity: "contact",
      entityId: crypto.randomUUID(),
      action: "created",
    }),
  );
});
