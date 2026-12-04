import { afterAll, beforeAll, expect, test } from "bun:test";
import { db, eq, schema } from "@sentrello/db";
import { runModuleMigrations } from "@sentrello/db/module-migrations";
import { dropOrganization, makeOrganization } from "@sentrello/db/testing";
import { campaignLists, campaigns, lists } from "./schema";

/** The row an insert just made: `.returning()` is typed as a list of them. */
function only<T>(rows: T[]): T {
  const [row] = rows;
  if (!row) throw new Error("an insert returned no row");
  return row;
}
/**
 * What a closed business leaves behind.
 *
 * `campaign_lists` carries no `organization_id` — the pair belongs to the
 * campaign, and the campaign belongs to the business — so the sweep that
 * keyed every business table to `organizations` on 2026-09-27 went past it.
 * With no key to the campaign either, closing a business deleted every
 * campaign and left its record of who it was sent to: 364 such rows were
 * sitting in the test database when this was found.
 *
 * Deleted straight from the table here, never through the route. The route
 * clears the pairs before it deletes the campaign, and that hand-tidying is
 * what kept this quiet.
 */

beforeAll(async () => {
  await runModuleMigrations(
    `${import.meta.dir}/../drizzle`,
    "__drizzle_migrations_newsletter",
  );
});

const orgIds = new Set<string>();

afterAll(async () => {
  await dropOrganization(...orgIds);
});

async function makeCampaign() {
  const organizationId = crypto.randomUUID();
  await makeOrganization(organizationId);
  orgIds.add(organizationId);

  const list = only(
    await db
      .insert(lists)
      .values({ organizationId, name: "Everyone", publicKey: organizationId })
      .returning(),
  );
  const campaign = only(
    await db
      .insert(campaigns)
      .values({ organizationId, name: "March", subject: "Hello" })
      .returning(),
  );
  await db
    .insert(campaignLists)
    .values({ campaignId: campaign.id, listId: list.id });

  return { organizationId, campaign, list };
}

const pairsFor = async (campaignId: string) =>
  (
    await db
      .select()
      .from(campaignLists)
      .where(eq(campaignLists.campaignId, campaignId))
  ).length;

test("deleting a campaign takes its audience with it", async () => {
  const { campaign } = await makeCampaign();
  expect(await pairsFor(campaign.id)).toBe(1);

  await db.delete(campaigns).where(eq(campaigns.id, campaign.id));

  expect(await pairsFor(campaign.id)).toBe(0);
});

test("closing a business leaves no audience rows behind", async () => {
  const { organizationId, campaign } = await makeCampaign();

  // Two levels of cascade, and no route in the way: organization to campaign
  // to pair.
  await db
    .delete(schema.organizations)
    .where(eq(schema.organizations.id, organizationId));

  expect(await pairsFor(campaign.id)).toBe(0);
});

test("deleting a list does not rewrite what was sent", async () => {
  const { campaign, list } = await makeCampaign();

  /*
   * The other half of the decision. `listId` is not keyed: the pair is a sent
   * campaign's own record of its audience, and tidying an old list a year
   * later must not change what went out last March. It is reachable either
   * way, because the campaign is still there to read it from.
   */
  await db.delete(lists).where(eq(lists.id, list.id));

  expect(await pairsFor(campaign.id)).toBe(1);
});
