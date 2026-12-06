import { afterAll, beforeAll, expect, test } from "bun:test";
import { auth } from "@sentrello/auth";
import { signUpAsOwner } from "@sentrello/auth/testing";
import { and, db, eq, schema } from "@sentrello/db";
import { runModuleMigrations } from "@sentrello/db/module-migrations";
import shopModule from "@sentrello/mod-shop";
import { registerForTest, resetRateLimits } from "@sentrello/module-sdk";
import { escpos } from "./escpos";
import posModule from "./index";
import { mayPrintTo } from "./printers";
import { printers } from "./schema";

/**
 * A printer, tested against a socket that writes down what it was sent.
 *
 * The whole feature is "the right bytes reach the right address", so that is
 * what is asserted: a real listener on loopback, a real sale through the till,
 * and the bytes compared against what the command set says they should be. A
 * test that mocked the socket would be a test of the mock — and the bug this
 * catches is the one where the drawer kick is built correctly and sent nowhere.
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

/** A printer that is only a socket, which is all a printer is. */
interface FakePrinter {
  port: number;
  /** Everything it has been sent, in order, as one run of bytes. */
  bytes(): Uint8Array;
  clear(): void;
  stop(): void;
}

function standUpPrinter(): FakePrinter {
  let seen: number[] = [];
  const server = Bun.listen({
    hostname: "127.0.0.1",
    port: 0,
    socket: {
      data(_socket, data) {
        seen.push(...data);
      },
    },
  });
  return {
    port: server.port,
    bytes: () => new Uint8Array(seen),
    clear: () => {
      seen = [];
    },
    stop: () => server.stop(true),
  };
}

const json = async <T>(res: Response): Promise<T> => (await res.json()) as T;
const call = (path: string, body?: unknown, method?: string) =>
  app.request(`http://localhost${path}`, {
    method: method ?? (body === undefined ? "GET" : "POST"),
    headers: owner,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });

/**
 * Bytes arrive when the socket says so, not when the handler returns.
 *
 * `sendTo` resolves the moment the write is flushed, which is before the
 * listener's `data` handler has run — so a bare assertion after the call reads
 * an empty buffer about one time in five. Waiting on the content rather than on
 * a sleep keeps the test honest and fast.
 */
async function settles(
  printer: FakePrinter,
  atLeast: number,
  within = 2_000,
): Promise<Uint8Array> {
  const until = Date.now() + within;
  while (printer.bytes().length < atLeast && Date.now() < until) {
    await Bun.sleep(5);
  }
  return printer.bytes();
}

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
    email: `printers-${suffix}@example.test`,
    password: "correct-horse-battery-staple",
    name: "Till Owner",
  });
  const cookie = up.headers.get("set-cookie");
  if (!cookie) throw new Error("sign-up returned no session cookie");
  ownerId = up.response.user.id;
  owner = new Headers({ cookie, "content-type": "application/json" });

  const org = await auth.api.createOrganization({
    body: { name: `Printers ${suffix}`, slug: `printers-${suffix}` },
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
  }>(await call("/api/shop/products", { name: "Flat white", priceCents: 350 }));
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

const add = async (body: Record<string, unknown>) =>
  json<{ printer?: { id: string }; error?: string }>(
    await call("/api/pos/printers", body),
  );

/** What the command set says a job looks like, byte for byte. */
test("the bytes are the bytes the command set describes", () => {
  const out = escpos({ text: "hi" });
  expect([...out.slice(0, 2)]).toEqual([0x1b, 0x40]); // ESC @
  expect([...out.slice(2, 5)]).toEqual([0x1b, 0x74, 16]); // code page WPC1252
  expect([...out.slice(5, 8)]).toEqual([0x68, 0x69, 0x0a]); // "hi\n"
  expect([...out.slice(-4)]).toEqual([0x1d, 0x56, 66, 0]); // partial cut

  const kicked = escpos({ text: "", cut: false, kick: 2 });
  expect([...kicked.slice(-5)]).toEqual([0x1b, 0x70, 0, 25, 25]);
  expect([...escpos({ text: "", cut: false, kick: 5 }).slice(-5)]).toEqual([
    0x1b, 0x70, 1, 25, 25,
  ]);
  // No cut asked for, none sent: a drawer-only job has no paper to cut.
  expect([...kicked].join(",")).not.toContain("29,86,66");
});

/**
 * A pound sign is one byte and the right one.
 *
 * Three of our four markets need a currency symbol CP437 does not have, so this
 * is the assertion behind choosing the code page at all. The transliteration is
 * the other half: a name that prints without its accent is legible, and four
 * question marks is a complaint.
 */
test("a receipt in the currency of the place it is printed", () => {
  const body = (text: string) => [...escpos({ text, cut: false })].slice(5, -1);
  expect(body("£4.20")).toEqual([0xa3, 0x34, 0x2e, 0x32, 0x30]);
  expect(body("€4,20")).toEqual([0x80, 0x34, 0x2c, 0x32, 0x30]);
  expect(body("Café")).toEqual([0x43, 0x61, 0x66, 0xe9]);
  expect(body("—")).toEqual([0x97]);
  // Outside the page: stripped to the letter underneath rather than dropped.
  expect(String.fromCharCode(...body("Łódź"))).toBe("Lódz");
});

/**
 * Every address a name resolves to is judged, not the first. A name with a
 * private record and a public one would otherwise pass on the private one,
 * and the socket, resolving for itself, could connect to the other.
 */
test("a printer's name passes only when every address it resolves to is local", async () => {
  const resolving =
    (...addresses: string[]) =>
    async () =>
      addresses;

  const local = await mayPrintTo("till-printer.lan", {
    resolve: resolving("192.168.1.50", "fd00::50"),
  });
  expect(local.ok).toBe(true);

  for (const order of [
    ["192.168.1.50", "8.8.8.8"],
    ["8.8.8.8", "192.168.1.50"],
    ["10.0.0.9", "169.254.169.254"],
  ]) {
    const mixed = await mayPrintTo("till-printer.lan", {
      resolve: resolving(...order),
    });
    expect(mixed.ok, order.join(", ")).toBe(false);
  }

  const none = await mayPrintTo("till-printer.lan", { resolve: resolving() });
  expect(none.ok).toBe(false);
  expect(none.ok === false && none.why).toContain("nothing on this network");

  const failed = await mayPrintTo("till-printer.lan", {
    resolve: async () => {
      throw new Error("ENOTFOUND");
    },
  });
  expect(failed.ok).toBe(false);
});

/**
 * The address rule, which is the opposite of the webhook rule and on purpose.
 *
 * A printer may only be somewhere this network can already reach. Public
 * addresses are the attack this stops — a manager's settings screen pointing
 * the server at a stranger's host — and link-local is the one that matters most,
 * because that is where a cloud host hands out credentials.
 */
test("a printer has to be on this network", async () => {
  expect((await mayPrintTo("192.168.1.50")).ok).toBe(true);
  expect((await mayPrintTo("10.0.0.9")).ok).toBe(true);
  expect((await mayPrintTo("127.0.0.1")).ok).toBe(true);

  const metadata = await mayPrintTo("169.254.169.254");
  expect(metadata.ok).toBe(false);
  const public_ = await mayPrintTo("93.184.216.34");
  expect(public_.ok).toBe(false);
  expect(public_.ok === false && public_.why).toContain("on this network");
  expect((await mayPrintTo("0.0.0.0")).ok).toBe(false);
  expect((await mayPrintTo("   ")).ok).toBe(false);
  expect((await mayPrintTo("febf::1")).ok).toBe(false); // link-local, top of fe80::/10
  expect((await mayPrintTo("::ffff:169.254.169.254")).ok).toBe(false);
  // The metadata service in the spellings a private-only check let through.
  for (const address of [
    "64:ff9b::a9fe:a9fe",
    "2002:a9fe:a9fe::1",
    "fd00:ec2::254",
    "100.100.100.200",
    "::0",
  ]) {
    expect((await mayPrintTo(address)).ok, address).toBe(false);
  }

  // And the same judgement at the moment it is typed, not only at send time.
  const refused = await add({
    label: `Out there ${suffix}`,
    host: "93.184.216.34",
  });
  expect(refused.error).toContain("on this network");
});

/** Adding one, testing it, and what the row remembers afterwards. */
test("the test print is a piece of paper, and the row says so", async () => {
  resetRateLimits();
  const printer = standUpPrinter();
  const made = await add({
    label: `Counter ${suffix}`,
    host: "127.0.0.1",
    port: printer.port,
    drawerPin: 2,
  });
  const id = made.printer?.id;
  expect(id).toBeString();

  const res = await call(`/api/pos/printers/${id}/test`, {});
  expect(res.status).toBe(200);
  const sent = await settles(printer, 40);
  expect(String.fromCharCode(...sent)).toContain("Sentrello test print");
  // And the drawer, because "did the drawer open?" is the other half.
  expect([...sent.slice(-5)]).toEqual([0x1b, 0x70, 0, 25, 25]);

  const [row] = await db
    .select()
    .from(printers)
    .where(eq(printers.id, id ?? ""));
  expect(row?.lastOkAt).toBeDate();
  expect(row?.lastError).toBeNull();
  printer.stop();
});

/**
 * A printer that is not there says why, and keeps saying it.
 *
 * The row is where a manager finds out, which is the whole reason the columns
 * exist: a printer that quietly stops is the complaint every counter has.
 */
test("a printer nobody can reach records the reason", async () => {
  resetRateLimits();
  const printer = standUpPrinter();
  const port = printer.port;
  printer.stop();

  const made = await add({
    label: `Gone ${suffix}`,
    host: "127.0.0.1",
    port,
  });
  const id = made.printer?.id;
  const res = await call(`/api/pos/printers/${id}/test`, {});
  expect(res.status).toBe(502);
  const said = await json<{ error: string }>(res);
  expect(said.error).toContain("switched on");

  const [row] = await db
    .select()
    .from(printers)
    .where(eq(printers.id, id ?? ""));
  expect(row?.lastError).toContain("switched on");
  expect(row?.lastErrorAt).toBeDate();
  expect(row?.lastOkAt).toBeNull();
});

/**
 * Taken out of service without being deleted, which is what `enabled` is for.
 *
 * The press sends one field. A handler that wanted the label and the address
 * with it would make a toggle into a form, and a form sent from a toggle
 * overwrites whatever somebody else changed in the meantime.
 */
test("a printer can be switched off by itself", async () => {
  resetRateLimits();
  const printer = standUpPrinter();
  const made = await add({
    label: `Away ${suffix}`,
    host: "127.0.0.1",
    port: printer.port,
  });
  const id = made.printer?.id;
  const off = await call(
    `/api/pos/printers/${id}`,
    { enabled: false },
    "PATCH",
  );
  expect(off.status).toBe(200);
  const [row] = await db
    .select()
    .from(printers)
    .where(eq(printers.id, id ?? ""));
  expect(row?.enabled).toBe(false);
  expect(row?.label).toBe(`Away ${suffix}`);

  // And nothing is sent to it while it is off, with the reason said rather
  // than a socket opened and a success reported.
  const tried = await call(`/api/pos/printers/${id}/test`, {});
  expect(tried.status).toBe(502);
  expect((await json<{ error: string }>(tried)).error).toContain(
    "switched off",
  );
  printer.stop();
});

/**
 * The no-sale: the drawer opened by hand, and the log that is the point of it.
 *
 * A drawer opened outside a sale is the oldest way money leaves a counter, so
 * the press lives with the shift rather than with the printer — one door, with
 * a row behind it.
 */
test("a no-sale opens the drawer and is written down", async () => {
  resetRateLimits();
  const counter = standUpPrinter();
  const made = await add({
    label: `No-sale ${suffix}`,
    host: "127.0.0.1",
    port: counter.port,
    drawerPin: 2,
  });
  await call(
    "/api/pos/terminals/T6",
    { receiptPrinterId: made.printer?.id },
    "PUT",
  );
  await call("/api/pos/drawers", {
    terminalId: "T6",
    openingFloatCents: 10_000,
  });

  counter.clear();
  const opened = await json<{ opened: boolean | null }>(
    await call("/api/pos/drawers/no-sale", {
      terminalId: "T6",
      note: "change for a fiver",
    }),
  );
  expect(opened.opened).toBe(true);
  expect([...(await settles(counter, 5)).slice(-5)]).toEqual([
    0x1b, 0x70, 0, 25, 25,
  ]);

  const shift = await json<{
    expectedCents: number | null;
    events: Array<{ kind: string; note: string | null; amountCents: number }>;
  }>(await call("/api/pos/drawers/current"));
  const press = shift.events.find((row) => row.kind === "no-sale");
  expect(press?.note).toBe("change for a fiver");
  // Nothing moved, so the shift still expects exactly its float.
  expect(press?.amountCents).toBe(0);
  expect(shift.expectedCents).toBe(10_000);

  counter.stop();
});

/**
 * The sale, end to end: paper out of the right printer and the box open.
 *
 * The one that would have caught the real bug. Everything above can be right
 * while the kick is built and sent nowhere, because nothing in the sale path
 * asks for it — so this drives a cash tender through the till and reads the
 * socket.
 */
test("a cash sale prints a receipt and opens the drawer", async () => {
  resetRateLimits();
  const counter = standUpPrinter();
  const made = await add({
    label: `Front ${suffix}`,
    host: "127.0.0.1",
    port: counter.port,
    drawerPin: 5,
  });
  const printerId = made.printer?.id;
  await call("/api/pos/terminals/T9", { receiptPrinterId: printerId }, "PUT");

  const ticket = await json<{ ticket: { id: string } }>(
    await call("/api/pos/tickets", { terminalId: "T9" }),
  );
  await call(`/api/pos/tickets/${ticket.ticket.id}/lines`, {
    productId,
    variantId,
    quantity: 1,
  });

  counter.clear();
  const tender = await json<{
    cashCents: number;
    drawerOpened: boolean | null;
  }>(
    await call(`/api/pos/tickets/${ticket.ticket.id}/tender`, {
      method: "cash",
      tenderedCents: 500,
    }),
  );
  expect(tender.cashCents).toBeGreaterThan(0);
  expect(tender.drawerOpened).toBe(true);
  const kick = await settles(counter, 5);
  // Pin 5 this time, so the figure proves the setting reached the solenoid
  // rather than a constant being right by accident.
  expect([...kick.slice(-5)]).toEqual([0x1b, 0x70, 1, 25, 25]);

  counter.clear();
  const receipt = await json<{ printedOn: string | null; printError: unknown }>(
    await call(`/api/pos/tickets/${ticket.ticket.id}/receipt`, {
      channel: "print",
      terminalId: "T9",
    }),
  );
  expect(receipt.printedOn).toBe(`Front ${suffix}`);
  expect(receipt.printError).toBeNull();
  const paper = await settles(counter, 60);
  expect(String.fromCharCode(...paper)).toContain("Flat white");

  counter.stop();
});

/**
 * One printer needs no pairing; two need it.
 *
 * A one-counter shop should not have to pair anything, and a shop with two ends
 * of a counter must not have a receipt guessed onto the wrong one — "nothing
 * printed" is recoverable, a receipt in the kitchen is not.
 */
test("a lone printer is used without being paired, and a second stops that", async () => {
  resetRateLimits();
  const only = standUpPrinter();
  await db
    .delete(printers)
    .where(
      and(eq(printers.organizationId, orgId), eq(printers.role, "receipt")),
    );
  const made = await add({
    label: `Only one ${suffix}`,
    host: "127.0.0.1",
    port: only.port,
  });
  expect(made.printer?.id).toBeString();

  const ticket = await json<{ ticket: { id: string } }>(
    await call("/api/pos/tickets", { terminalId: "T8" }),
  );
  await call(`/api/pos/tickets/${ticket.ticket.id}/lines`, {
    productId,
    variantId,
    quantity: 1,
  });
  await call(`/api/pos/tickets/${ticket.ticket.id}/tender`, {
    method: "cash",
    tenderedCents: 500,
  });
  const alone = await json<{ printedOn: string | null }>(
    await call(`/api/pos/tickets/${ticket.ticket.id}/receipt`, {
      channel: "print",
      terminalId: "T8",
    }),
  );
  expect(alone.printedOn).toBe(`Only one ${suffix}`);

  const second = standUpPrinter();
  await add({
    label: `And another ${suffix}`,
    host: "127.0.0.1",
    port: second.port,
  });
  const ambiguous = await json<{ printedOn: string | null }>(
    await call(`/api/pos/tickets/${ticket.ticket.id}/receipt`, {
      channel: "print",
      terminalId: "T8",
    }),
  );
  expect(ambiguous.printedOn).toBeNull();

  only.stop();
  second.stop();
});

/**
 * The kitchen's copy, which is the printer's other job.
 *
 * A pass screen and a kitchen printer say the same thing, and a kitchen with no
 * screen in it is most kitchens. The round goes on paper when the rows are
 * written, so every path that fires — a Send, a course, another item rung after
 * the mains — prints without being told to.
 */
test("a round sent to the kitchen comes out on the kitchen printer", async () => {
  resetRateLimits();
  const pass = standUpPrinter();
  await add({
    label: `Kitchen ${suffix}`,
    host: "127.0.0.1",
    port: pass.port,
    role: "kitchen",
  });

  const ticket = await json<{ ticket: { id: string } }>(
    // Eaten in: sent before it is paid for, which a takeaway refuses.
    await call("/api/pos/tickets", { terminalId: "T7", orderType: "eat_in" }),
  );
  await call(`/api/pos/tickets/${ticket.ticket.id}/lines`, {
    productId,
    variantId,
    quantity: 2,
  });

  pass.clear();
  await call(`/api/pos/tickets/${ticket.ticket.id}/fire`, {});
  const chit = String.fromCharCode(...(await settles(pass, 60)));
  expect(chit).toContain("Flat white");
  expect(chit).toContain(" 2  ");
  expect(chit).toContain("round 1");
  expect(chit).toContain("Till Owner");
  expect(chit).not.toContain("CANCEL");

  /*
   * And the recall, which is the half that matters more.
   *
   * Food sent and then cancelled has to reach the kitchen or somebody cooks
   * something nobody is paying for. The quantity prints positive under the word
   * CANCEL, because a minus sign in front of a number is the one thing a
   * kitchen misreads.
   */
  pass.clear();
  const lines = await json<{ lines: Array<{ id: string }> }>(
    await call(`/api/pos/tickets/${ticket.ticket.id}`),
  );
  const first = lines.lines[0]?.id;
  expect(first).toBeString();
  const voided = await call(`/api/pos/tickets/${ticket.ticket.id}/void`, {
    lineId: first,
    reason: "changed their mind",
  });
  expect(voided.status).toBe(200);
  const recall = String.fromCharCode(...(await settles(pass, 60)));
  expect(recall).toContain("CANCEL");
  expect(recall).toContain(" 2  Flat white");
  // The ticket's own number has a dash in it, so this looks at the quantity
  // column rather than at the whole chit.
  expect(recall).not.toContain("-2  ");

  pass.stop();
});

/**
 * An edit changes what it was sent, and nothing it was not.
 *
 * It was read as a whole new printer, so a label and an address sent to a
 * kitchen printer made it a receipt printer on port 9100 with its drawer
 * unwired. And moving a printer to polling never gave it an address to poll.
 */
test("an edit keeps what it was not sent, and polling gets its address", async () => {
  resetRateLimits();
  const made = await add({
    label: `Pass ${suffix}`,
    host: "127.0.0.1",
    port: 9101,
    role: "kitchen",
    drawerPin: 5,
  });
  const id = made.printer?.id ?? "";
  const renamed = await call(
    `/api/pos/printers/${id}`,
    { label: `Pass two ${suffix}`, host: "127.0.0.2" },
    "PATCH",
  );
  expect(renamed.status).toBe(200);
  const [row] = await db.select().from(printers).where(eq(printers.id, id));
  expect(row?.label).toBe(`Pass two ${suffix}`);
  expect(row?.role).toBe("kitchen");
  expect(row?.port).toBe(9101);
  expect(row?.drawerPin).toBe(5);
  expect(row?.pollToken).toBeNull();

  const polling = await call(
    `/api/pos/printers/${id}`,
    { transport: "cloudprnt" },
    "PATCH",
  );
  expect(polling.status).toBe(200);
  const [after] = await db.select().from(printers).where(eq(printers.id, id));
  expect(after?.pollToken).toBeTruthy();

  await call(
    `/api/pos/printers/${id}`,
    { transport: "socket", port: 9101, host: "127.0.0.1" },
    "PATCH",
  );
  const [back] = await db.select().from(printers).where(eq(printers.id, id));
  expect(back?.pollToken).toBeNull();
  await call(`/api/pos/printers/${id}`, undefined, "DELETE");
});

/**
 * What the printer reports about itself is not the caller's to set.
 *
 * Sent with an edit, each of these was answered 200 and kept as it was, so
 * the caller had every reason to think the printer now said "paper is out".
 */
test("an edit refuses what only the printer reports", async () => {
  resetRateLimits();
  const printer = standUpPrinter();
  const made = await add({
    label: `Says ${suffix}`,
    host: "127.0.0.1",
    port: printer.port,
  });
  const id = made.printer?.id;
  for (const field of ["statusText", "lastError", "waiting", "pollUrl"]) {
    const res = await call(
      `/api/pos/printers/${id}`,
      { label: `Says ${suffix}`, [field]: "x" },
      "PATCH",
    );
    expect(res.status).toBe(400);
    expect(await res.text()).toContain(field);
  }
  const [row] = await db
    .select()
    .from(printers)
    .where(eq(printers.id, id ?? ""));
  expect(row?.statusText).toBeNull();
  expect(row?.lastError).toBeNull();
});
