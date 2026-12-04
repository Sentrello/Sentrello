import { expect, test } from "bun:test";
import {
  type LocalTicket,
  type QueuedOperation,
  drain,
  enqueue,
  heldTickets,
  holdTicket,
  letGo,
  memoryStore,
  mintNumber,
  pending,
  recallCatalogue,
  rememberCatalogue,
  ringUp,
  ticketTotal,
} from "./offline";

/**
 * Selling through an outage.
 *
 * The server half of this — answering an operation it has already seen rather
 * than doing it twice — was built first and is tested beside the till's routes.
 * This is the terminal's half: keeping the menu, queuing what it did, and
 * sending it in an order that can actually succeed.
 */

const anOperation = (
  n: number,
  extra: Partial<QueuedOperation> = {},
): QueuedOperation => ({
  operationId: `op-${n}`,
  path: "/api/pos/tickets/t1/lines",
  method: "POST",
  body: { n },
  localTicketId: "t1",
  at: 1_700_000_000_000 + n,
  ...extra,
});

test("a menu read that fails is answered from the last one that worked", async () => {
  const store = memoryStore();
  expect(await recallCatalogue(store, "products")).toBeNull();

  await rememberCatalogue(store, { products: [{ id: "p1", name: "Latte" }] });
  await rememberCatalogue(store, { groups: [{ id: "g1", name: "Milk" }] });

  // Written separately, kept together: a second read must not wipe the first.
  expect(await recallCatalogue(store, "products")).toHaveLength(1);
  expect(await recallCatalogue(store, "groups")).toHaveLength(1);
});

test("the queue goes out oldest first", async () => {
  const store = memoryStore();
  for (const n of [1, 2, 3]) await enqueue(store, anOperation(n));

  const seen: string[] = [];
  const done = await drain(store, async (operation) => {
    seen.push(operation.operationId);
    return { ok: true };
  });

  // A line cannot be added to a ticket that has not been opened yet.
  expect(seen).toEqual(["op-1", "op-2", "op-3"]);
  expect(done.sent).toBe(3);
  expect(await pending(store)).toEqual([]);
});

/**
 * The half that makes a queue safe to retry.
 *
 * If the third operation cannot go because the connection dropped again, the
 * fourth must not be sent: it would arrive at a ticket that was never finished.
 */
test("a connection that drops again stops the queue where it is", async () => {
  const store = memoryStore();
  for (const n of [1, 2, 3, 4]) await enqueue(store, anOperation(n));

  const done = await drain(store, async (operation) =>
    operation.operationId === "op-3" ? { unreachable: true } : { ok: true },
  );

  expect(done.sent).toBe(2);
  // What did go is gone; what did not keeps its place and its order.
  expect((await pending(store)).map((o) => o.operationId)).toEqual([
    "op-3",
    "op-4",
  ]);
});

/**
 * A refusal is an answer, not a failure.
 *
 * Retrying "there are none free to sell" forever would block every sale behind
 * it until somebody cleared the browser's storage.
 */
test("a refusal is dropped and reported rather than retried for ever", async () => {
  const store = memoryStore();
  for (const n of [1, 2]) await enqueue(store, anOperation(n));

  const done = await drain(store, async (operation) =>
    operation.operationId === "op-1"
      ? { refused: "there are none free to sell" }
      : { ok: true },
  );

  expect(done.sent).toBe(2);
  expect(await pending(store)).toEqual([]);
  expect(done.refused).toHaveLength(1);
  expect(done.refused[0]?.why).toBe("there are none free to sell");
  // Named against the sale it was part of, so somebody can be told which one.
  expect(done.refused[0]?.operation.localTicketId).toBe("t1");
});

test("a queue sent twice is still in order the second time", async () => {
  const store = memoryStore();
  for (const n of [1, 2, 3]) await enqueue(store, anOperation(n));

  await drain(store, async (operation) =>
    operation.operationId === "op-2" ? { unreachable: true } : { ok: true },
  );
  const seen: string[] = [];
  await drain(store, async (operation) => {
    seen.push(operation.operationId);
    return { ok: true };
  });
  expect(seen).toEqual(["op-2", "op-3"]);
});

const aTicket = (): LocalTicket => ({
  id: "t1",
  number: "T1-260910-1",
  lines: [],
  paidCents: null,
});

test("two taps on a coffee are two coffees", () => {
  const line = {
    variantId: "v1",
    productId: "p1",
    name: "Flat white",
    quantity: 1,
    unitPriceCents: 320,
    modifiers: [],
  };
  const after = ringUp(ringUp(aTicket(), line), line);
  expect(after.lines).toHaveLength(1);
  expect(after.lines[0]?.quantity).toBe(2);
  expect(ticketTotal(after)).toBe(640);
});

/**
 * The same rule the server keeps, kept here too.
 *
 * Two of the same drink made differently are two lines. Online this stopped one
 * customer getting another's drink; offline the till has to reach the same
 * answer on its own, or the sale changes shape when the queue drains.
 */
test("the same drink made differently is a second line", () => {
  const base = {
    variantId: "v1",
    productId: "p1",
    name: "Flat white",
    quantity: 1,
    unitPriceCents: 320,
  };
  const withOat = {
    ...base,
    modifiers: [{ modifierId: "m-oat", name: "Oat", priceCents: 50 }],
  };
  const withWhole = {
    ...base,
    modifiers: [{ modifierId: "m-whole", name: "Whole", priceCents: 0 }],
  };

  const after = ringUp(ringUp(aTicket(), withOat), withWhole);
  expect(after.lines).toHaveLength(2);
  // 3.20 + 0.50 for the oat, and 3.20 for the other.
  expect(ticketTotal(after)).toBe(690);
});

test("a held ticket survives, and is let go when it is paid for", async () => {
  const store = memoryStore();
  await holdTicket(store, aTicket());
  await holdTicket(store, { ...aTicket(), lines: [] });
  // Held by id, so the second write is the same sale rather than another one.
  expect(await heldTickets(store)).toHaveLength(1);

  await letGo(store, "t1");
  expect(await heldTickets(store)).toEqual([]);
});

/**
 * Two tills that both went dark at nine o'clock must not both call their next
 * sale number four.
 */
test("a number minted on a dark terminal carries the terminal", () => {
  const at = Date.parse("2026-09-10T21:00:00Z");
  expect(mintNumber("T1", at, 4)).toBe("T1-260910-4");
  expect(mintNumber("T2", at, 4)).not.toBe(mintNumber("T1", at, 4));
});

/**
 * The day is the till's, and the till is in the shop.
 *
 * This read `toISOString()` and the server read its own local date, so the two
 * halves of one numbering scheme named different days on any host away from
 * UTC: a receipt printed at seven in the evening in Denver was dated tomorrow.
 * Asserted against the till's own calendar rather than a written-out string,
 * because the assertion has to hold wherever this suite is run.
 */
test("an evening sale is dated the evening it was rung up", () => {
  const evening = new Date();
  evening.setHours(19, 30, 0, 0);
  const expected = `${String(evening.getFullYear()).slice(2)}${String(
    evening.getMonth() + 1,
  ).padStart(2, "0")}${String(evening.getDate()).padStart(2, "0")}`;
  expect(mintNumber("T1", evening.getTime(), 1)).toBe(`T1-${expected}-1`);
});
