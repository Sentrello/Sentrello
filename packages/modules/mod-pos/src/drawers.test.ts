import { afterAll, beforeAll, expect, test } from "bun:test";
import { auth } from "@sentrello/auth";
import { signUpAsOwner } from "@sentrello/auth/testing";
import { db, eq, outsideTransaction, schema, sql } from "@sentrello/db";
import { runModuleMigrations } from "@sentrello/db/module-migrations";
import shopModule from "@sentrello/mod-shop";
import { registerForTest } from "@sentrello/module-sdk";
import posModule from "./index";

/**
 * The drawer, which is the only reason a business can trust its cash.
 *
 * A card sale has a processor's records behind it and a bank statement to
 * reconcile against. A twenty-pound note has a person and a box. So every
 * movement is written down as it happens and closing a shift is a subtraction
 * rather than a memory — and the difference, when there is one, has a name and
 * a time beside it instead of being found in the books a week later.
 */

const suffix = crypto.randomUUID().slice(0, 8);
process.env.SENTRELLO_SECRET_KEY ||= `test-secret-${suffix}`;

const app = registerForTest(shopModule);
registerForTest(posModule, app);

let orgId: string;
let headers: Headers;
let userId: string;
let productId: string;
let variantId: string;

const json = async <T>(res: Response): Promise<T> => (await res.json()) as T;
const post = (path: string, body: unknown) =>
  app.request(`http://localhost${path}`, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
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

  const signUp = await signUpAsOwner({
    email: `drawer-${suffix}@example.test`,
    password: "correct-horse-battery-staple",
    name: "Till Owner",
  });
  const cookie = signUp.headers.get("set-cookie");
  if (!cookie) throw new Error("sign-up returned no session cookie");
  userId = signUp.response.user.id;
  headers = new Headers({ cookie, "content-type": "application/json" });

  const org = await auth.api.createOrganization({
    body: { name: `Drawer ${suffix}`, slug: `drawer-${suffix}` },
    headers,
  });
  if (!org) throw new Error("could not create organization");
  orgId = org.id;
  await auth.api.setActiveOrganization({
    body: { organizationId: org.id },
    headers,
  });

  const made = await json<{
    product: { id: string };
    variant: { id: string };
  }>(await post("/api/shop/products", { name: "Bun", priceCents: 250 }));
  productId = made.product.id;
  variantId = made.variant.id;
  await app.request(`http://localhost/api/shop/products/${productId}`, {
    method: "PATCH",
    headers,
    body: JSON.stringify({ status: "published" }),
  });
});

afterAll(async () => {
  await db.delete(schema.member).where(eq(schema.member.organizationId, orgId));
  await db
    .delete(schema.organizations)
    .where(eq(schema.organizations.id, orgId));
  await db.delete(schema.session).where(eq(schema.session.userId, userId));
  await db.delete(schema.account).where(eq(schema.account.userId, userId));
  await db.delete(schema.user).where(eq(schema.user.id, userId));
});

/** Ring one bun and pay for it, cash unless told otherwise. */
async function sellABun(method: "cash" | "card" = "cash") {
  const ticket = await json<{ ticket: { id: string } }>(
    await post("/api/pos/tickets", { orderType: "takeaway", terminalId: "T1" }),
  );
  await post(`/api/pos/tickets/${ticket.ticket.id}/lines`, {
    productId,
    variantId,
    quantity: 1,
  });
  return post(`/api/pos/tickets/${ticket.ticket.id}/tender`, {
    method,
    tenderedCents: 500,
  });
}

test("a shift counts out to the penny when nothing has gone wrong", async () => {
  const opened = await json<{ drawer: { id: string } }>(
    await post("/api/pos/drawers", { openingFloatCents: 5000 }),
  );
  const drawerId = opened.drawer.id;

  await sellABun();
  await sellABun();

  // Fifty pounds of float and two buns at 2.50.
  const seen = await json<{ expectedCents: number }>(
    await app.request("http://localhost/api/pos/drawers/current", { headers }),
  );
  expect(seen.expectedCents).toBe(5500);

  const closed = await json<{
    expectedCents: number;
    countedCents: number;
    varianceCents: number;
  }>(await post(`/api/pos/drawers/${drawerId}/close`, { countedCents: 5500 }));

  expect(closed.expectedCents).toBe(5500);
  expect(closed.varianceCents).toBe(0);
});

/**
 * The number the whole table exists to produce.
 *
 * A till that hid a shortfall, or rounded it away as "within tolerance", would
 * teach everybody to ignore the figure — and then it is worth nothing on the
 * night it is large.
 */
test("a shortfall is reported as a shortfall", async () => {
  const opened = await json<{ drawer: { id: string } }>(
    await post("/api/pos/drawers", { openingFloatCents: 2000 }),
  );
  await sellABun();

  // Twenty pounds and one bun is 2250. Somebody counts 2245.
  const closed = await json<{
    expectedCents: number;
    varianceCents: number;
  }>(
    await post(`/api/pos/drawers/${opened.drawer.id}/close`, {
      countedCents: 2245,
    }),
  );
  expect(closed.expectedCents).toBe(2250);
  expect(closed.varianceCents).toBe(-5);
});

test("money taken out has to say what it was for", async () => {
  const opened = await json<{ drawer: { id: string } }>(
    await post("/api/pos/drawers", { openingFloatCents: 10000 }),
  );

  // "Where did forty pounds go" is the question a variance produces, and a note
  // written at the time is the only answer anybody will ever have.
  const nameless = await post("/api/pos/drawers/movement", {
    kind: "payout",
    amountCents: 4000,
  });
  expect(nameless.status).toBe(400);

  const paid = await json<{ expectedCents: number }>(
    await post("/api/pos/drawers/movement", {
      kind: "payout",
      amountCents: 4000,
      note: "window cleaner",
    }),
  );
  // Out is negative, so everything that sums these needs to know nothing about
  // what a payout is.
  expect(paid.expectedCents).toBe(6000);

  // And the books heard about it: an expense, out of Cash. Only the drawer
  // knew, so the count balanced and the ledger kept forty pounds nobody had.
  const posted = (await db.execute(
    sql`select a.code, jl.debit_cents, jl.credit_cents
        from journal_lines jl
        join journal_entries je on je.id = jl.entry_id
        join accounts a on a.id = jl.account_id
        where je.organization_id = ${orgId}
          and je.source like 'pos-payout:%'
        order by a.code`,
  )) as unknown as {
    code: string;
    debit_cents: number;
    credit_cents: number;
  }[];
  expect(posted).toEqual([
    { code: "1000", debit_cents: 0, credit_cents: 4000 },
    { code: "6000", debit_cents: 4000, credit_cents: 0 },
  ]);

  // A drop is the till to the safe: Cash either way, so nothing is posted.
  const dropped = await post("/api/pos/drawers/movement", {
    kind: "drop",
    amountCents: 1000,
    note: "to the safe",
  });
  expect(dropped.status).toBe(200);
  const drops = (await db.execute(
    sql`select count(*)::int as n from journal_entries
        where organization_id = ${orgId} and memo like '%to the safe%'`,
  )) as unknown as { n: number }[];
  expect(drops[0]?.n).toBe(0);

  const closed = await json<{ varianceCents: number }>(
    await post(`/api/pos/drawers/${opened.drawer.id}/close`, {
      countedCents: 5000,
    }),
  );
  expect(closed.varianceCents).toBe(0);
});

/**
 * Money out lands on a drawer that is still open, or not at all.
 *
 * The drawer was found open and the row written a moment later, with nothing
 * holding it in between, so a shift counted and closed in that moment took
 * the payout after its Z read: the cash gone, on a shift nobody would count
 * again. Closed here by hand, in a transaction that holds the drawer while
 * the drop is already on its way.
 */
test("a drop that arrives as the shift closes is refused, not written", async () => {
  const opened = await json<{ drawer: { id: string } }>(
    await post("/api/pos/drawers", { openingFloatCents: 5000 }),
  );
  const drawerId = opened.drawer.id;

  const sent: { answer?: ReturnType<typeof post> } = {};
  await db.transaction(async (tx) => {
    await tx.execute(
      sql`select id from pos.drawers where id = ${drawerId} for update`,
    );
    sent.answer = outsideTransaction(() =>
      post("/api/pos/drawers/movement", {
        kind: "drop",
        amountCents: 1000,
        note: "as it closed",
      }),
    );
    // Long enough for the drop to have found the drawer open.
    await Bun.sleep(300);
    await tx.execute(
      sql`update pos.drawers set status = 'closed', closed_at = now()
          where id = ${drawerId}`,
    );
  });
  const answer = await sent.answer;
  expect(answer?.status).toBe(409);

  const events = (await db.execute(
    sql`select count(*)::int as n from pos.drawer_events
        where drawer_id = ${drawerId} and note = 'as it closed'`,
  )) as unknown as { n: number }[];
  expect(events[0]?.n).toBe(0);
});

/**
 * The Z read counts what was in the drawer when it closed.
 *
 * The figures were added up before the close took the drawer, so money that
 * moved in between was in the drawer's rows and missing from its Z read. Here
 * a drop lands while the count is waiting on the drawer.
 */
test("money that moves while the shift is closing is in its Z read", async () => {
  const opened = await json<{ drawer: { id: string } }>(
    await post("/api/pos/drawers", { openingFloatCents: 5000 }),
  );
  const drawerId = opened.drawer.id;

  const sent: { answer?: ReturnType<typeof post> } = {};
  await db.transaction(async (tx) => {
    await tx.execute(
      sql`select id from pos.drawers where id = ${drawerId} for update`,
    );
    sent.answer = outsideTransaction(() =>
      post(`/api/pos/drawers/${drawerId}/close`, {
        countedCents: 4000,
      }),
    );
    // Long enough for the count to be waiting on the drawer.
    await Bun.sleep(300);
    await tx.execute(
      sql`insert into pos.drawer_events
            (organization_id, drawer_id, kind, amount_cents, note, user_id)
          values (${orgId}, ${drawerId}, 'drop', -1000, 'mid-count', ${userId})`,
    );
  });
  const closed = await json<{ expectedCents: number; varianceCents: number }>(
    (await sent.answer) as Response,
  );
  expect(closed.expectedCents).toBe(4000);
  expect(closed.varianceCents).toBe(0);
});

test("one person cannot have two drawers open", async () => {
  const first = await json<{ drawer: { id: string } }>(
    await post("/api/pos/drawers", { openingFloatCents: 1000 }),
  );
  const second = await post("/api/pos/drawers", { openingFloatCents: 1000 });
  // Two sets of expectations and one box, and nothing that reads them
  // afterwards can tell which was which.
  expect(second.status).toBe(409);

  // Closed again here rather than left for the next test to trip over. A
  // drawer left open made the test below pass for the wrong reason: it read
  // the drawer out of *this* refusal's body and closed that instead.
  await post(`/api/pos/drawers/${first.drawer.id}/close`, {
    countedCents: 1000,
  });
});

test("a closed drawer stays closed", async () => {
  const opened = await json<{ drawer: { id: string } }>(
    await post("/api/pos/drawers", { openingFloatCents: 0 }),
  );
  await post(`/api/pos/drawers/${opened.drawer.id}/close`, {
    countedCents: 0,
  });
  const again = await post(`/api/pos/drawers/${opened.drawer.id}/close`, {
    countedCents: 9999,
  });
  // Closing twice would overwrite the count somebody signed off.
  expect(again.status).toBe(409);
});

/**
 * Selling without a drawer is allowed, and is not an oversight.
 *
 * A business that never opens one still sells things. A till that refused a
 * sale over bookkeeping nobody asked for is a till nobody uses — so cash
 * reconciliation is something a business opts into by opening a drawer, and
 * the sale itself is never held up by it.
 */
test("a sale still goes through with no drawer open", async () => {
  const res = await sellABun();
  expect(res.status).toBe(200);
});

/**
 * The drawer is a box of notes, and a card sale does not put one in it.
 *
 * This is the whole of what "card" means at a counter: the machine beside the
 * till took the money and the till is being told the sale is settled. Crediting
 * the drawer for it would leave every shift short by exactly the day's card
 * takings, and the person counting notes would be hunting for money that was
 * never in the box.
 *
 * The books hear about it either way — Shop posts the same balanced entry for
 * both — which is why what is expected in the drawer is computed from the
 * drawer's own events and never from the ledger.
 */
test("a card sale is real money and none of it is in the drawer", async () => {
  const opened = await json<{ drawer: { id: string } }>(
    await post("/api/pos/drawers", { openingFloatCents: 5000 }),
  );
  const drawerId = opened.drawer.id;

  const cash = await sellABun("cash");
  expect(cash.status).toBe(200);
  const onCard = await sellABun("card");
  expect(onCard.status).toBe(200);

  // Both sales happened. Neither is a special case anywhere downstream.
  const paid = await json<{
    order: { id: string; totalCents: number };
    method: string;
    changeCents: number;
  }>(onCard);
  expect(paid.method).toBe("card");
  // A terminal takes the exact amount, so there is never change from one.
  expect(paid.changeCents).toBe(0);

  const { shopOrders } = await import("@sentrello/mod-shop/schema-sales");
  const [order] = await db
    .select()
    .from(shopOrders)
    .where(eq(shopOrders.id, paid.order.id));
  expect(order?.status).toBe("fulfilled");
  expect(order?.paidAt).not.toBeNull();

  // And the ledger has it, balanced, from the same posting a web sale uses.
  const lines = await db
    .select()
    .from(schema.journalLines)
    .innerJoin(
      schema.journalEntries,
      eq(schema.journalLines.entryId, schema.journalEntries.id),
    )
    .where(eq(schema.journalEntries.source, `shop-order:${paid.order.id}`));
  expect(lines.length).toBeGreaterThan(0);
  const debits = lines.reduce((n, l) => n + l.journal_lines.debitCents, 0);
  const credits = lines.reduce((n, l) => n + l.journal_lines.creditCents, 0);
  expect(debits).toBe(credits);

  /*
   * Fifty of float and one bun in cash. The card sale is deliberately absent:
   * if this reads 5500 the feature is wrong in the way that costs somebody an
   * evening at the end of a shift.
   */
  const seen = await json<{ expectedCents: number }>(
    await app.request("http://localhost/api/pos/drawers/current", { headers }),
  );
  expect(seen.expectedCents).toBe(5250);

  const closed = await json<{ varianceCents: number }>(
    await post(`/api/pos/drawers/${drawerId}/close`, { countedCents: 5250 }),
  );
  expect(closed.varianceCents).toBe(0);
});

/** And a method the counter does not have is refused rather than guessed at. */
test("a tender the counter cannot take is refused by name", async () => {
  const ticket = await json<{ ticket: { id: string } }>(
    await post("/api/pos/tickets", { orderType: "takeaway", terminalId: "T1" }),
  );
  await post(`/api/pos/tickets/${ticket.ticket.id}/lines`, {
    productId,
    variantId,
    quantity: 1,
  });
  const res = await post(`/api/pos/tickets/${ticket.ticket.id}/tender`, {
    method: "cheque",
  });
  expect(res.status).toBe(400);
  expect((await json<{ error: string }>(res)).error).toMatch(/cash|terminal/i);
});

/**
 * A figure too big for where it is kept.
 *
 * A float, a payout and a count are each kept in a 32-bit column. A slip of
 * the keypad past $21,474,836.47 reached Postgres as "integer out of range"
 * and the till said it had broken; each is refused by name now.
 */
test("a float, a payout and a count past what a column keeps are refused by name", async () => {
  const float = await post("/api/pos/drawers", {
    openingFloatCents: 3_000_000_000,
  });
  expect(float.status).toBe(400);
  expect(JSON.stringify(await float.json())).toContain("openingFloatCents");

  const opened = await json<{ drawer: { id: string } }>(
    await post("/api/pos/drawers", { openingFloatCents: 1000 }),
  );
  const payout = await post("/api/pos/drawers/movement", {
    kind: "payout",
    amountCents: 3_000_000_000,
    note: "a slip of the keypad",
  });
  expect(payout.status).toBe(400);
  expect(JSON.stringify(await payout.json())).toContain("amountCents");

  const count = await post(`/api/pos/drawers/${opened.drawer.id}/close`, {
    countedCents: 3_000_000_000,
  });
  expect(count.status).toBe(400);
  expect(JSON.stringify(await count.json())).toContain("countedCents");

  // Still open, and closes on an honest count.
  const closed = await post(`/api/pos/drawers/${opened.drawer.id}/close`, {
    countedCents: 1000,
  });
  expect(closed.status).toBe(200);
});

test("a tender past what a column keeps is refused by name, and the bill stays open", async () => {
  const ticket = await json<{ ticket: { id: string } }>(
    await post("/api/pos/tickets", { orderType: "takeaway", terminalId: "T1" }),
  );
  await post(`/api/pos/tickets/${ticket.ticket.id}/lines`, {
    productId,
    variantId,
    quantity: 1,
  });
  const res = await post(`/api/pos/tickets/${ticket.ticket.id}/tender`, {
    method: "cash",
    tenderedCents: 3_000_000_000,
  });
  expect(res.status).toBe(400);
  expect(JSON.stringify(await res.json())).toContain("tenderedCents");
  // And it takes the honest note afterwards.
  const paid = await post(`/api/pos/tickets/${ticket.ticket.id}/tender`, {
    method: "cash",
    tenderedCents: 500,
  });
  expect(paid.status).toBe(200);
});
