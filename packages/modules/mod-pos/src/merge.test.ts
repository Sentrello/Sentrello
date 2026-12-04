import { afterAll, beforeAll, expect, test } from "bun:test";
import { auth } from "@sentrello/auth";
import { signUpAsOwner } from "@sentrello/auth/testing";
import { and, db, eq, schema } from "@sentrello/db";
import { runModuleMigrations } from "@sentrello/db/module-migrations";
import shopModule from "@sentrello/mod-shop";
import { registerForTest } from "@sentrello/module-sdk";
import posModule from "./index";
import { lineFires, tickets } from "./schema";

/**
 * Two bills becoming one.
 *
 * The most ordinary thing a dining room does that the till could not: two
 * friends at the bar move to a table, a four becomes a six. The answer was to
 * read one bill out loud and ring it up again, which takes a minute, loses every
 * note and tells the kitchen to cook it all twice.
 */
const suffix = crypto.randomUUID().slice(0, 8);
process.env.SENTRELLO_SECRET_KEY ||= `test-secret-${suffix}`;

const app = registerForTest(shopModule);
registerForTest(posModule, app);

let orgId: string;
let ownerId: string;
let owner: Headers;
let productId: string;
let variantId: string;

const json = async <T>(res: Response): Promise<T> => (await res.json()) as T;
const call = (path: string, body?: unknown, method?: string) =>
  app.request(`http://localhost${path}`, {
    method: method ?? (body === undefined ? "GET" : "POST"),
    headers: owner,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });

beforeAll(async () => {
  await runModuleMigrations(
    `${import.meta.dir}/../../mod-shop/drizzle`,
    "__drizzle_migrations_mod_shop",
  );
  await runModuleMigrations(
    `${import.meta.dir}/../drizzle`,
    "__drizzle_migrations_mod_pos",
  );

  const up = await signUpAsOwner({
    email: `merge-${suffix}@example.test`,
    password: "correct-horse-battery-staple",
    name: "Till Owner",
  });
  const cookie = up.headers.get("set-cookie");
  if (!cookie) throw new Error("sign-up returned no session cookie");
  ownerId = up.response.user.id;
  owner = new Headers({ cookie, "content-type": "application/json" });

  const org = await auth.api.createOrganization({
    body: { name: `Merge ${suffix}`, slug: `merge-${suffix}` },
    headers: owner,
  });
  if (!org) throw new Error("could not create organization");
  orgId = org.id;
  await auth.api.setActiveOrganization({
    body: { organizationId: orgId },
    headers: owner,
  });

  const made = await json<{
    product: { id: string };
    variant: { id: string };
  }>(await call("/api/shop/products", { name: "Flat white", priceCents: 300 }));
  productId = made.product.id;
  variantId = made.variant.id;
  await call(
    `/api/shop/products/${productId}`,
    { status: "published" },
    "PATCH",
  );
});

afterAll(async () => {
  await db.delete(schema.member).where(eq(schema.member.organizationId, orgId));
  await db
    .delete(schema.organizations)
    .where(eq(schema.organizations.id, orgId));
  await db.delete(schema.session).where(eq(schema.session.userId, ownerId));
  await db.delete(schema.account).where(eq(schema.account.userId, ownerId));
  await db.delete(schema.user).where(eq(schema.user.id, ownerId));
});

const openBill = async (what: { guests?: number } = {}) => {
  const made = await json<{ ticket: { id: string; number: string } }>(
    await call("/api/pos/tickets", {
      terminalId: "T1",
      orderType: what.guests === undefined ? "takeaway" : "eat_in",
      ...(what.guests === undefined ? {} : { guests: what.guests }),
    }),
  );
  return made.ticket;
};

const ring = (id: string, quantity: number, note?: string) =>
  call(`/api/pos/tickets/${id}/lines`, {
    productId,
    variantId,
    quantity,
    ...(note ? { note } : {}),
  });

const linesOf = async (id: string) => {
  const read = await json<{
    lines: { quantity: number; variationKey: string }[];
  }>(await call(`/api/pos/tickets/${id}`));
  return read.lines;
};

/**
 * The same drink adds up; a different one does not.
 *
 * A line is the same line only when the variant *and* the variation match — the
 * choices and the note run together. Two flat whites become one line of two;
 * one with "no sugar" on it stays its own line, because somebody has to carry it
 * to the right person.
 */
test("two bills join, and only identical lines add up", async () => {
  const table = await openBill({ guests: 2 });
  const bar = await openBill({ guests: 2 });
  await ring(table.id, 1);
  await ring(bar.id, 2);
  await ring(bar.id, 1, "no sugar");

  const joined = await json<{
    merged: { from: string; into: string; lines: number };
  }>(await call(`/api/pos/tickets/${table.id}/merge`, { from: bar.id }));
  expect(joined.merged.into).toBe(table.number);
  expect(joined.merged.lines).toBe(2);

  const lines = await linesOf(table.id);
  // Three plain ones on one line, and the one with a note on its own.
  const plain = lines.find((l) => !l.variationKey.includes("note:"));
  const noted = lines.find((l) => l.variationKey.includes("note:no sugar"));
  expect(plain?.quantity).toBe(3);
  expect(noted?.quantity).toBe(1);

  // Nothing is left on the bill that moved.
  expect(await linesOf(bar.id)).toEqual([]);

  const [gone] = await db.select().from(tickets).where(eq(tickets.id, bar.id));
  expect(gone?.status).toBe("merged");
  expect(gone?.parentTicketId).toBe(table.id);
  // Two and two sat down at one table, which the service charge policy asks.
  const [kept] = await db
    .select()
    .from(tickets)
    .where(eq(tickets.id, table.id));
  expect(kept?.guests).toBe(4);
});

/**
 * The kitchen must not cook it twice.
 *
 * A merged line with no fire against it looks unsent, and the next send would
 * put everything the other table has already eaten back on the pass. This is the
 * assertion that would have been missed by anybody testing the money alone.
 */
test("what the kitchen already knows moves with the lines", async () => {
  const table = await openBill({ guests: 2 });
  const bar = await openBill({ guests: 1 });
  await ring(bar.id, 2);
  const fired = await call(`/api/pos/tickets/${bar.id}/fire`, {});
  expect(fired.status).toBe(200);

  /*
   * Rung onto the table first, so this is the harder half: the bill being
   * joined to already has a basket, so each line is moved into it rather than
   * the basket being adopted whole.
   */
  await ring(table.id, 1, "to follow");
  const joined = await call(`/api/pos/tickets/${table.id}/merge`, {
    from: bar.id,
  });
  expect(joined.status).toBe(200);

  const moved = await db
    .select()
    .from(lineFires)
    .where(
      and(
        eq(lineFires.organizationId, orgId),
        eq(lineFires.ticketId, table.id),
      ),
    );
  expect(moved.length).toBe(1);
  expect(moved[0]?.quantity).toBe(2);
});

/**
 * Practice and real money never mix.
 *
 * A joined bill would have to be both, and whichever answer it took would be
 * wrong about half of itself: either a real sale stops reaching the books, or an
 * owner's practice lands in them.
 */
test("a rehearsal cannot be joined to a real sale", async () => {
  const real = await openBill();
  await ring(real.id, 1);

  await call("/api/pos/sandbox", { on: true });
  const practice = await openBill();
  await ring(practice.id, 1);
  await call("/api/pos/sandbox", { on: false });

  const refused = await call(`/api/pos/tickets/${real.id}/merge`, {
    from: practice.id,
  });
  expect(refused.status).toBe(409);
  expect((await json<{ error: string }>(refused)).error).toContain("rehearsal");

  // And it is not offered in the list either.
  const offered = await json<{ tickets: { id: string }[] }>(
    await call(`/api/pos/tickets/${real.id}/mergeable`),
  );
  expect(offered.tickets.some((t) => t.id === practice.id)).toBe(false);
});

/** A bill that has been paid for is history, and history does not move. */
test("a closed sale cannot be joined", async () => {
  const open = await openBill();
  const paid = await openBill();
  await ring(paid.id, 1);
  const took = await call(`/api/pos/tickets/${paid.id}/tender`, {
    method: "cash",
    cashCents: 1000,
  });
  expect(took.status).toBe(200);

  const refused = await call(`/api/pos/tickets/${open.id}/merge`, {
    from: paid.id,
  });
  expect(refused.status).toBe(409);
});

/** And a sale cannot be joined to itself, which is the obvious mis-tap. */
test("a sale cannot be joined to itself", async () => {
  const one = await openBill();
  const refused = await call(`/api/pos/tickets/${one.id}/merge`, {
    from: one.id,
  });
  expect(refused.status).toBe(400);
});

/**
 * An empty bill takes the other's basket whole, and that is the ordinary case.
 *
 * Somebody seats a party, opens their table and moves the bar tab onto it.
 * Moving the basket rather than re-ringing each line is also the only version
 * that cannot lose anything: no price is recomputed, no stock is touched, and
 * every choice, note and chit stays attached to the line it belongs to.
 */
test("a bill with nothing on it adopts the whole basket", async () => {
  const bar = await openBill({ guests: 2 });
  await ring(bar.id, 2, "oat milk");
  const fired = await call(`/api/pos/tickets/${bar.id}/fire`, {});
  expect(fired.status).toBe(200);

  const table = await openBill({ guests: 2 });
  const joined = await call(`/api/pos/tickets/${table.id}/merge`, {
    from: bar.id,
  });
  expect(joined.status).toBe(200);

  const lines = await linesOf(table.id);
  expect(lines.length).toBe(1);
  expect(lines[0]?.quantity).toBe(2);

  // The note came with it, and so did the chit — one of each, not two.
  const read = await json<{
    lines: { note: string | null; firedQuantity: number }[];
  }>(await call(`/api/pos/tickets/${table.id}`));
  expect(read.lines[0]?.note).toBe("oat milk");
  expect(read.lines[0]?.firedQuantity).toBe(2);

  const left = await db
    .select()
    .from(lineFires)
    .where(
      and(eq(lineFires.organizationId, orgId), eq(lineFires.ticketId, bar.id)),
    );
  expect(left.length).toBe(0);
});
