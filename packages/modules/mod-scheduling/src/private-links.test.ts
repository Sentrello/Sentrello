import { afterAll, beforeAll, expect, test } from "bun:test";
import { db, eq } from "@sentrello/db";
import { runModuleMigrations } from "@sentrello/db/module-migrations";
import { dropOrganization, makeOrganization } from "@sentrello/db/testing";
import { newLinkToken, resolveLink, spendUse } from "./private-links";
import { privateLinks, services } from "./schema";

/**
 * A link that books what the public page does not offer.
 *
 * Two rules and one race. A link expires on a date *or* after so many uses,
 * never both — "ten uses or the fifteenth, whichever" is a sentence somebody
 * reads twice and still gets wrong. And the last use has to be spent by
 * exactly one person: a link sent to a family is opened twice at once as a
 * matter of course, not as a rare accident.
 */

const orgId = `links-${crypto.randomUUID().slice(0, 8)}`;
let serviceId: string;

beforeAll(async () => {
  await runModuleMigrations(
    `${import.meta.dir}/../drizzle`,
    "__drizzle_migrations_scheduling",
  );
  // A service names an organization and, since 2026-09-27, has to mean one
  // that exists.
  await makeOrganization(orgId);
  const [service] = await db
    .insert(services)
    .values({
      organizationId: orgId,
      name: "Private survey",
      durationMinutes: 60,
      // Deliberately not on the public page: this is what the link is for.
      publicBookable: false,
    })
    .returning();
  if (!service) throw new Error("could not create the service");
  serviceId = service.id;
});

afterAll(async () => {
  await dropOrganization(orgId);
});

async function link(input: {
  expiresAt?: Date | null;
  maxUses?: number | null;
}) {
  const [made] = await db
    .insert(privateLinks)
    .values({
      organizationId: orgId,
      serviceId,
      token: newLinkToken(),
      expiresAt: input.expiresAt ?? null,
      maxUses: input.maxUses ?? null,
    })
    .returning();
  if (!made) throw new Error("could not create the link");
  return made;
}

test("a token nobody issued opens nothing", async () => {
  expect(await resolveLink(newLinkToken())).toBeNull();
  expect(await resolveLink("")).toBeNull();
});

test("an open link opens the service the public page will not", async () => {
  const made = await link({});
  const found = await resolveLink(made.token);
  expect(found?.serviceId).toBe(serviceId);
});

test("a link past its date is finished", async () => {
  const yesterday = new Date(Date.now() - 24 * 3600_000);
  const made = await link({ expiresAt: yesterday });
  expect(await resolveLink(made.token)).toBeNull();
});

/**
 * "Until the 15th" means through the 15th.
 *
 * The field is a `type="date"` control labelled "Until", so a day arrives and is
 * stored at midnight UTC. Compared with the clock, the link died at the first
 * second of the day somebody chose: send a client a link "until Friday" and it
 * stops working on Thursday evening. Nothing asked about the day itself — the
 * test above uses yesterday and the one below tomorrow, so the edge that was
 * wrong sat exactly between them.
 */
test("a link set to today still opens today", async () => {
  const today = new Date(`${new Date().toISOString().slice(0, 10)}T00:00:00Z`);
  const made = await link({ expiresAt: today });
  const found = await resolveLink(made.token);
  expect(found?.serviceId).toBe(serviceId);
});

test("reading a link spends nothing", async () => {
  const made = await link({ maxUses: 1 });
  // Somebody looking at the times has not booked anything. A link finished by
  // a customer who decided not to come is a link that never worked.
  await resolveLink(made.token);
  await resolveLink(made.token);
  const [row] = await db
    .select()
    .from(privateLinks)
    .where(eq(privateLinks.id, made.id));
  expect(row?.usedCount).toBe(0);
  expect(await resolveLink(made.token)).not.toBeNull();
});

test("a counted link runs out", async () => {
  const made = await link({ maxUses: 2 });
  expect(await spendUse(made.id)).toBe(true);
  expect(await spendUse(made.id)).toBe(true);
  // Third time it is finished, and it stops resolving too.
  expect(await spendUse(made.id)).toBe(false);
  expect(await resolveLink(made.token)).toBeNull();
});

/**
 * The race, which is the reason the check and the increment are one statement.
 *
 * Read-then-write lets both callers through and the second books against a
 * link that was already finished. A link sent to a family is opened twice at
 * once as a matter of course.
 */
test("only one of two simultaneous bookings gets the last use", async () => {
  const made = await link({ maxUses: 1 });
  const [first, second] = await Promise.all([
    spendUse(made.id),
    spendUse(made.id),
  ]);
  expect([first, second].filter(Boolean)).toHaveLength(1);

  const [row] = await db
    .select()
    .from(privateLinks)
    .where(eq(privateLinks.id, made.id));
  expect(row?.usedCount).toBe(1);
});

test("an unlimited link never runs out", async () => {
  const made = await link({});
  for (let i = 0; i < 5; i += 1) {
    expect(await spendUse(made.id)).toBe(true);
  }
  expect(await resolveLink(made.token)).not.toBeNull();
});

test("a dated link is not counted", async () => {
  const tomorrow = new Date(Date.now() + 24 * 3600_000);
  const made = await link({ expiresAt: tomorrow });
  // Spending against it succeeds and never exhausts it: the date is the rule.
  expect(await spendUse(made.id)).toBe(true);
  expect(await resolveLink(made.token)).not.toBeNull();
});
