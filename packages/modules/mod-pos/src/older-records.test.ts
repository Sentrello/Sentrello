import { afterAll, beforeAll, expect, test } from "bun:test";
import { auth } from "@sentrello/auth";
import { signUpAsOwner } from "@sentrello/auth/testing";
import { db, eq, schema, sql } from "@sentrello/db";
import { runModuleMigrations } from "@sentrello/db/module-migrations";
import shopModule from "@sentrello/mod-shop";
import { registerForTest } from "@sentrello/module-sdk";
import posModule from "./index";
import { closures, drawers, lineFires, receipts, tickets } from "./schema";

/**
 * The receipt from Tuesday, and the Z report from last year.
 *
 * Both lists answered the newest hundred and nothing else, with no way to ask
 * for the next. A café issues a hundred receipts before lunch, and one till
 * closing nightly passes a hundred Z numbers in three months — after which the
 * records an inspector asks for existed and no screen could reach them.
 */
const suffix = crypto.randomUUID().slice(0, 8);
process.env.SENTRELLO_SECRET_KEY ||= `test-secret-${suffix}`;

const app = registerForTest(shopModule);
registerForTest(posModule, app);

let orgId: string;
let ownerId: string;
let owner: Headers;

const get = async <T>(path: string): Promise<T> =>
  (await (
    await app.request(`http://localhost${path}`, { headers: owner })
  ).json()) as T;

beforeAll(async () => {
  await runModuleMigrations(
    `${import.meta.dir}/../../mod-shop/drizzle`,
    "__drizzle_migrations_mod_shop",
  );
  await runModuleMigrations(
    `${import.meta.dir}/../drizzle`,
    "__drizzle_migrations_mod_pos",
  );
  const signUp = await signUpAsOwner({
    email: `older-${suffix}@example.test`,
    password: "correct-horse-battery-staple",
    name: "Ada",
  });
  const cookie = signUp.headers.get("set-cookie");
  if (!cookie) throw new Error("sign-up returned no session cookie");
  ownerId = signUp.response.user.id;
  owner = new Headers({ cookie, "content-type": "application/json" });
  const org = await auth.api.createOrganization({
    body: { name: `Older ${suffix}`, slug: `older-${suffix}` },
    headers: owner,
  });
  if (!org) throw new Error("could not create organization");
  orgId = org.id;
  await auth.api.setActiveOrganization({
    body: { organizationId: orgId },
    headers: owner,
  });

  const many = Array.from({ length: 130 }, (_, n) => n + 1);
  const made = await db
    .insert(tickets)
    .values(many.map((n) => ({ organizationId: orgId, number: `T${n}` })))
    .returning({ id: tickets.id });
  await db.insert(receipts).values(
    made.map((ticket, i) => ({
      organizationId: orgId,
      ticketId: ticket.id,
      number: `R-${i + 1}`,
      sequence: i + 1,
      token: `older-${suffix}-${i}`,
      document: { paidCents: 100 },
    })),
  );
  const shifts = await db
    .insert(drawers)
    .values(
      many.map(() => ({
        organizationId: orgId,
        userId: ownerId,
        status: "closed",
      })),
    )
    .returning({ id: drawers.id });
  await db.insert(closures).values(
    shifts.map((drawer, i) => ({
      organizationId: orgId,
      drawerId: drawer.id,
      zNumber: i + 1,
      userId: ownerId,
      closedBy: ownerId,
      openedAt: new Date(),
      expectedCents: 0,
      countedCents: 0,
      varianceCents: 0,
    })),
  );
});

afterAll(async () => {
  for (const table of [
    "pos.line_fires",
    "pos.receipts",
    "pos.closures",
    "pos.drawers",
    "pos.tickets",
  ]) {
    await db.execute(
      sql`delete from ${sql.raw(table)} where organization_id = ${orgId}`,
    );
  }
  await db.delete(schema.member).where(eq(schema.member.organizationId, orgId));
  await db
    .delete(schema.organizations)
    .where(eq(schema.organizations.id, orgId));
});

test("the first receipt of 130 is reachable, a page at a time", async () => {
  const first = await get<{
    receipts: { number: string }[];
    before: number | null;
  }>("/api/pos/receipts");
  expect(first.receipts).toHaveLength(100);
  expect(first.before).toBe(31);
  const rest = await get<{
    receipts: { number: string }[];
    before: number | null;
  }>(`/api/pos/receipts?before=${first.before}`);
  expect(rest.receipts.map((r) => r.number).at(-1)).toBe("R-1");
  expect(rest.receipts).toHaveLength(30);
  expect(rest.before).toBeNull();
});

test("Z1 is reachable after 130 closures", async () => {
  const first = await get<{
    closures: { zNumber: number }[];
    before: number | null;
  }>("/api/pos/closures");
  expect(first.closures).toHaveLength(100);
  const rest = await get<{ closures: { zNumber: number }[] }>(
    `/api/pos/closures?before=${first.before}`,
  );
  expect(rest.closures.map((z) => z.zNumber).at(-1)).toBe(1);
});

test("a cursor that is not a number is refused, not read as zero", async () => {
  const res = await app.request("http://localhost/api/pos/receipts?before=x", {
    headers: owner,
  });
  expect(res.status).toBe(400);
});

test("a chit sent now reaches the pass past four hundred never bumped", async () => {
  /*
   * The pass read the oldest 400 unserved items. Nothing but a bump serves
   * one, so a kitchen that works from the printer, or forgets the odd plate,
   * fills that window with last month — and tonight's orders never show.
   */
  const [stale, tonight] = await db
    .insert(tickets)
    .values([
      { organizationId: orgId, number: "STALE" },
      { organizationId: orgId, number: "TONIGHT" },
    ])
    .returning({ id: tickets.id });
  if (!stale || !tonight) throw new Error("no tickets");
  const month = Date.now() - 30 * 86_400_000;
  await db.insert(lineFires).values([
    ...Array.from({ length: 400 }, (_, n) => ({
      organizationId: orgId,
      ticketId: stale.id,
      lineId: crypto.randomUUID(),
      round: n + 1,
      quantity: 1,
      name: "soup",
      firedAt: new Date(month + n * 60_000),
    })),
    {
      organizationId: orgId,
      ticketId: tonight.id,
      lineId: crypto.randomUUID(),
      round: 1,
      quantity: 1,
      name: "burger",
    },
  ]);
  const pass = await get<{ chits: { ticketId: string }[] }>("/api/pos/pass");
  expect(pass.chits.some((chit) => chit.ticketId === tonight.id)).toBe(true);
  // Still oldest first: a pass works the order it was asked.
  expect(pass.chits.at(-1)?.ticketId).toBe(tonight.id);
});
