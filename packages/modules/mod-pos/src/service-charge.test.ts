import { afterAll, beforeAll, expect, test } from "bun:test";
import { auth } from "@sentrello/auth";
import { signUpAsOwner } from "@sentrello/auth/testing";
import { db, eq, sql } from "@sentrello/db";
import { runModuleMigrations } from "@sentrello/db/module-migrations";
import { dropOrganization } from "@sentrello/db/testing";
import shopModule from "@sentrello/mod-shop";
import { registerForTest } from "@sentrello/module-sdk";
import posModule from "./index";
import { settings as posSettings } from "./schema";

/**
 * A mandatory service charge, on a real bill, through the till.
 *
 * The arithmetic is tested without a database in `gratuity.test.ts` and
 * `pricing.test.ts`. What is checked here is the part those cannot reach: that
 * the charge is applied by the policy the owner set, that it reaches the number
 * a customer pays, and that **it lands in income rather than in Tips Payable**.
 * Confusing the two misstates what the business earned and what it owes its
 * staff in the same entry, which is the whole reason the two exist separately.
 */
const suffix = crypto.randomUUID().slice(0, 8);
process.env.SENTRELLO_SECRET_KEY ||= `test-secret-${suffix}`;

const app = registerForTest(shopModule);
registerForTest(posModule, app);

let orgId: string;
let owner: Headers;
let productId: string;
let variantId: string;

const json = async <T>(res: Response): Promise<T> => (await res.json()) as T;
const send = (path: string, method: string, body?: unknown) =>
  app.request(`http://localhost${path}`, {
    method,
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
    email: `charge-${suffix}@example.test`,
    password: "correct-horse-battery-staple",
    name: "Charge Owner",
  });
  const cookie = up.headers.get("set-cookie");
  if (!cookie) throw new Error("sign-up returned no cookie");
  owner = new Headers({ cookie, "content-type": "application/json" });

  const org = await auth.api.createOrganization({
    body: { name: `Charge ${suffix}`, slug: `charge-${suffix}` },
    headers: owner,
  });
  if (!org) throw new Error("no organization");
  orgId = org.id;
  await auth.api.setActiveOrganization({
    body: { organizationId: orgId },
    headers: owner,
  });

  /*
   * Through the Shop's own API, not its tables.
   *
   * A plugin may not reach into another module's internals, and TypeScript said
   * so in a way worth remembering: importing `../../mod-shop/src/schema` put
   * Shop's whole source inside this package's project, which failed `tsc -b`
   * with a rootDir complaint *and* emitted forty-three declaration files beside
   * Shop's source as a side effect. One mistake, two symptoms, and the second
   * showed up only as the formatter objecting to generated code.
   */
  const made = await json<{
    product: { id: string };
    variant: { id: string };
  }>(
    await send("/api/shop/products", "POST", {
      name: "Dinner",
      priceCents: 10_000,
    }),
  );
  productId = made.product.id;
  variantId = made.variant.id;
  await send(`/api/shop/products/${productId}`, "PATCH", {
    status: "published",
  });
});

afterAll(async () => {
  await dropOrganization(orgId);
});

/** 18% on parties of six or more, disclosed in words, as a real bar runs it. */
const policy = (over: Record<string, unknown> = {}) =>
  db
    .insert(posSettings)
    .values({
      organizationId: orgId,
      serviceChargeEnabled: true,
      serviceChargeBp: 1800,
      serviceChargeMinGuests: 6,
      serviceChargeNote:
        "An 18% service charge is added to parties of six or more.",
      ...over,
    })
    .onConflictDoUpdate({
      target: posSettings.organizationId,
      set: {
        serviceChargeEnabled: true,
        serviceChargeBp: 1800,
        serviceChargeMinGuests: 6,
        serviceChargeNote:
          "An 18% service charge is added to parties of six or more.",
        ...over,
      },
    });

/**
 * A bill for a party of this size, the way the till opens one.
 *
 * The party size goes on at the start, which is where the till sends it and
 * where `pos.tickets.guests` has carried it since the floor plan shipped. The
 * charge is decided when the first thing is rung up, because that is the first
 * moment there is a basket to take a percentage of.
 */
async function billFor(guests: number | null) {
  const ticket = await json<{ ticket: { id: string } }>(
    await send("/api/pos/tickets", "POST", {
      terminalId: "T1",
      /*
       * Eating in, because that is the only kind of sale that asks how many
       * people there are — and an automatic gratuity is a table's charge.
       *
       * A counter order type drops the number on purpose: `showsGuestCount` is
       * false for it, so `guests` arrives and is discarded. The first version of
       * this test opened a default ticket, passed a party of six, and got no
       * charge at all — which was the product being right and the test asking
       * the wrong question.
       */
      orderType: "eat_in",
      ...(guests === null ? {} : { guests }),
    }),
  );
  const id = ticket.ticket.id;
  const rung = await send(`/api/pos/tickets/${id}/lines`, "POST", {
    productId,
    variantId,
    quantity: 1,
  });
  return { id, rung };
}

async function balanceOf(code: string): Promise<number> {
  const rows = (await db.execute(
    sql`select coalesce(sum(jl.debit_cents - jl.credit_cents), 0)::int as net
        from journal_lines jl
        join journal_entries je on je.id = jl.entry_id
        join accounts a on a.id = jl.account_id
        where je.organization_id = ${orgId} and a.code = ${code}`,
  )) as unknown as { net: number }[];
  return rows[0]?.net ?? 0;
}

async function booksBalance() {
  const rows = (await db.execute(
    sql`select coalesce(sum(jl.debit_cents - jl.credit_cents), 0)::int as net
        from journal_lines jl
        join journal_entries je on je.id = jl.entry_id
        where je.organization_id = ${orgId}`,
  )) as unknown as { net: number }[];
  expect(rows[0]?.net ?? 0).toBe(0);
}

test("a party of six is charged and the money is income, not a tip", async () => {
  await policy();
  const payable = await balanceOf("2210");
  const charges = await balanceOf("4300");
  const sales = await balanceOf("4000");

  const { id, rung } = await billFor(6);
  expect(rung.status).toBe(200);
  const applied = await json<{
    totals?: { serviceChargeCents: number };
  }>(rung);
  expect(applied.totals?.serviceChargeCents).toBe(1800);

  const paid = await send(`/api/pos/tickets/${id}/tender`, "POST", {
    method: "cash",
  });
  expect(paid.status).toBe(200);

  // 18% of $100 of food, into its own income account.
  expect(await balanceOf("4300")).toBe(charges - 1800);
  // The food is still the food, and the charge is not in it.
  expect(await balanceOf("4000")).toBe(sales - 10_000);
  // And nothing has touched what the business owes its staff.
  expect(await balanceOf("2210")).toBe(payable);
  await booksBalance();
});

test("a party of five is not charged", async () => {
  await policy();
  const { rung } = await billFor(5);
  const applied = await json<{ totals?: { serviceChargeCents: number } }>(rung);
  expect(applied.totals?.serviceChargeCents).toBe(0);
});

/**
 * A bill where nobody counted the party is not a large party.
 *
 * Null is every counter sale. Reading it as "big enough" puts an automatic
 * gratuity on a coffee, which is the case the disclosure was never written for.
 */
test("a bill with no party size is not charged", async () => {
  await policy();
  const { rung } = await billFor(null);
  const applied = await json<{ totals?: { serviceChargeCents: number } }>(rung);
  expect(applied.totals?.serviceChargeCents).toBe(0);
});

/**
 * No disclosure, no charge.
 *
 * In Colorado a required fee is lawful only if clearly disclosed in advance. The
 * product cannot read a menu, so it refuses to apply a charge the business has
 * not put into words.
 */
test("a charge with no wording is never applied", async () => {
  await policy({ serviceChargeNote: null });
  const { rung } = await billFor(8);
  const applied = await json<{ totals?: { serviceChargeCents: number } }>(rung);
  expect(applied.totals?.serviceChargeCents).toBe(0);
});

/** A table that complains ends with somebody removing it. */
test("a manager can take the charge off", async () => {
  await policy();
  const { id, rung } = await billFor(8);
  const applied = await json<{ totals?: { serviceChargeCents: number } }>(rung);
  expect(applied.totals?.serviceChargeCents).toBeGreaterThan(0);

  const off = await send(`/api/pos/tickets/${id}/service-charge`, "PUT", {
    on: false,
  });
  expect(off.status).toBe(200);

  const charges = await balanceOf("4300");
  const paid = await send(`/api/pos/tickets/${id}/tender`, "POST", {
    method: "cash",
  });
  expect(paid.status).toBe(200);
  // Nothing extra was charged, so nothing extra was earned.
  expect(await balanceOf("4300")).toBe(charges);
  await booksBalance();
});

/**
 * What the settings route refuses, which is where an owner meets these rules.
 *
 * Two of them, and both exist because the alternative is a business finding out
 * later that nothing happened.
 */
test("a charge cannot be switched on without the wording", async () => {
  await policy({ serviceChargeEnabled: false, serviceChargeNote: null });

  const refused = await send("/api/pos/settings", "PATCH", {
    serviceChargeEnabled: true,
  });
  expect(refused.status).toBe(400);
  expect((await json<{ error: string }>(refused)).error).toContain("menu");

  // With the wording, in the same breath or a separate one, it is allowed.
  const wording = await send("/api/pos/settings", "PATCH", {
    serviceChargeNote: "An 18% service charge is added to parties of six.",
  });
  expect(wording.status).toBe(200);
  const allowed = await send("/api/pos/settings", "PATCH", {
    serviceChargeEnabled: true,
  });
  expect(allowed.status).toBe(200);
});

/**
 * Shares that do not total exactly 100% are refused rather than stored.
 *
 * A pool summing to 99% loses a penny of somebody's evening on every bill, and
 * one summing to 101% pays out money the business never took. The till falls
 * back to "all of it to whoever served" if it ever reads a broken pool, and this
 * is what stops one being written in the first place.
 */
test("a pool that does not add up is refused at the door", async () => {
  const short = await send("/api/pos/settings", "PATCH", {
    tipShares: [
      { to: "server", bp: 7000 },
      { to: "bar", bp: 2000 },
    ],
  });
  expect(short.status).toBe(400);
  expect((await json<{ error: string }>(short)).error).toContain(
    "100 per cent",
  );

  const over = await send("/api/pos/settings", "PATCH", {
    tipShares: [{ to: "server", bp: 11_000 }],
  });
  expect(over.status).toBe(400);

  const nowhere = await send("/api/pos/settings", "PATCH", {
    tipShares: [{ to: "the-owners-cousin", bp: 10_000 }],
  });
  expect(nowhere.status).toBe(400);

  const good = await send("/api/pos/settings", "PATCH", {
    tipShares: [
      { to: "server", bp: 7500 },
      { to: "bar", bp: 2500 },
    ],
  });
  expect(good.status).toBe(200);
});

/**
 * And a house share is allowed, deliberately.
 *
 * The rules on an employer keeping part of a voluntary tip differ by country and
 * by state, and the product says so on the screen beside the field rather than
 * deciding for a business it knows nothing about. What it will not do is let a
 * pool be saved that does not add up, which is the part that is arithmetic
 * rather than law.
 */
test("the business may take a share, and is warned rather than stopped", async () => {
  const saved = await send("/api/pos/settings", "PATCH", {
    tipShares: [
      { to: "server", bp: 8000 },
      { to: "house", bp: 2000 },
    ],
  });
  expect(saved.status).toBe(200);
});

/**
 * The suggestions the till shows, worked out on this side.
 *
 * Here rather than on the counter because the policy and the figures both live
 * on this side — a till computing its own base would be a second place deciding
 * one number, and the screen would eventually disagree with the receipt.
 */
test("the till is told what the owner's percentages come to", async () => {
  await policy({ serviceChargeEnabled: false, serviceChargeNote: null });
  await send("/api/pos/settings", "PATCH", {
    tipsEnabled: true,
    tipPresetsBp: [1800, 2000],
    tipBase: "subtotal",
  });

  const { id } = await billFor(2);
  const read = await json<{
    tipSuggestions: { bp: number; cents: number }[];
  }>(await send(`/api/pos/tickets/${id}`, "GET"));

  // $100 of food, no tax configured: 18% and 20% of the goods.
  expect(read.tipSuggestions).toEqual([
    { bp: 1800, cents: 1800 },
    { bp: 2000, cents: 2000 },
  ]);
});

/** A business that does not take tips is never asked about them. */
test("no suggestions reach a till that does not take tips", async () => {
  await send("/api/pos/settings", "PATCH", { tipsEnabled: false });
  const { id } = await billFor(2);
  const read = await json<{ tipSuggestions: unknown[] }>(
    await send(`/api/pos/tickets/${id}`, "GET"),
  );
  expect(read.tipSuggestions).toEqual([]);
});

test("the receipt carries the charge in the words it was disclosed with", async () => {
  await policy();
  const { id } = await billFor(6);
  await send(`/api/pos/tickets/${id}/tender`, "POST", { method: "cash" });

  const issued = await json<{
    document: {
      subtotalCents: number;
      discountCents: number;
      taxCents: number;
      totalCents: number;
      serviceCharge: { note: string | null; cents: number } | null;
    };
    text: string;
  }>(
    await send(`/api/pos/tickets/${id}/receipt`, "POST", { channel: "print" }),
  );
  const doc = issued.document;
  expect(doc.serviceCharge?.cents).toBe(1800);
  expect(doc.serviceCharge?.note).toBe(
    "An 18% service charge is added to parties of six or more.",
  );
  expect(issued.text).toContain("parties of six or more");
  // And the paper adds up with the charge on it.
  expect(
    doc.subtotalCents -
      doc.discountCents +
      (doc.serviceCharge?.cents ?? 0) +
      doc.taxCents,
  ).toBe(doc.totalCents);
});
