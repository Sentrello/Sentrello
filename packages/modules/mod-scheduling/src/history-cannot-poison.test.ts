import { afterAll, beforeAll, expect, test } from "bun:test";
import { and, db, eq, schema } from "@sentrello/db";
import { dropOrganization, makeOrganization } from "@sentrello/db/testing";
import { record } from "./history";

/**
 * A booking's history line that cannot be written, inside the transaction
 * that changed the booking. The catch in `record` hid the failure but the
 * transaction was already aborted, so the caller's COMMIT rolled its own
 * work back and nothing said so.
 */
const orgId = crypto.randomUUID();

beforeAll(async () => {
  await makeOrganization(orgId);
});

afterAll(async () => {
  await dropOrganization(orgId);
});

test("a history line that fails does not roll back the caller's work", async () => {
  const marker = crypto.randomUUID();
  await db.transaction(async (tx) => {
    await tx.insert(schema.securityEvents).values({
      organizationId: orgId,
      action: "group.created",
      subjectName: marker,
    });
    // No such business or booking, so the history insert fails.
    await record(crypto.randomUUID(), crypto.randomUUID(), "booked", "x");
  });
  const kept = await db
    .select()
    .from(schema.securityEvents)
    .where(
      and(
        eq(schema.securityEvents.organizationId, orgId),
        eq(schema.securityEvents.subjectName, marker),
      ),
    );
  expect(kept).toHaveLength(1);
});
