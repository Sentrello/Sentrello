import { afterAll, beforeAll, expect, test } from "bun:test";
import { auth } from "@sentrello/auth";
import { signUpAsOwner } from "@sentrello/auth/testing";
import { db, eq, schema } from "@sentrello/db";
import { runModuleMigrations } from "@sentrello/db/module-migrations";
import shopModule from "@sentrello/mod-shop";
import { registerForTest, resetRateLimits } from "@sentrello/module-sdk";
import posModule from "./index";
import { printJobs, printers } from "./schema";

/**
 * A printer that collects its own work, driven the way a printer drives it.
 *
 * The harness below is the protocol and nothing else: a POST carrying a status,
 * a GET for the job, a DELETE saying what came of it. No printer is mocked out —
 * the routes answer the same three requests a device on a counter makes, in the
 * same order, with the same query parameters, so what is being tested is the
 * exchange rather than our idea of it.
 *
 * What a harness cannot prove is a real firmware's choice of media type, so the
 * tests drive both: a printer asking for raw command bytes and one asking for
 * plain text, because the two can do different things and the product says so.
 */
const suffix = crypto.randomUUID().slice(0, 8);
process.env.SENTRELLO_SECRET_KEY ||= `test-secret-${suffix}`;

const app = registerForTest(shopModule);
registerForTest(posModule, app);

let orgId: string;
let ownerId: string;
let owner: Headers;

const json = async <T>(res: Response): Promise<T> => (await res.json()) as T;
const call = (path: string, body?: unknown, method?: string) =>
  app.request(`http://localhost${path}`, {
    method: method ?? (body === undefined ? "GET" : "POST"),
    headers: owner,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });

/**
 * The printer's side of the protocol.
 *
 * Every request carries `mac` the way a device does, and the IP is fixed so the
 * coarse rate limit sees one caller — a detail that matters, because the limit
 * in front of the lookup is keyed on the caller and a test that varied it would
 * never exercise it.
 */
function aPrinter(url: string, mac = "00:11:e5:06:04:ff") {
  const ask = (path: string, init?: RequestInit) =>
    app.request(`http://localhost${path}`, {
      ...init,
      headers: { "x-real-ip": "198.51.100.7", ...(init?.headers ?? {}) },
    });
  return {
    /** The poll, with whatever the printer has to say about itself. */
    poll: (said: Record<string, unknown> = { statusCode: "200%20OK" }) =>
      ask(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ printerMAC: mac, ...said }),
      }),
    /** Fetch the job in a named format. */
    fetch: (type: string, token?: string) =>
      ask(
        `${url}?mac=${encodeURIComponent(mac)}&type=${encodeURIComponent(type)}${
          token ? `&token=${encodeURIComponent(token)}` : ""
        }`,
      ),
    /** Say what came of it. `code` is the printer's own response code. */
    confirm: (code: string, token?: string) =>
      ask(
        `${url}?mac=${encodeURIComponent(mac)}&code=${encodeURIComponent(code)}${
          token ? `&token=${encodeURIComponent(token)}` : ""
        }`,
        { method: "DELETE" },
      ),
  };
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
    email: `cloudprnt-${suffix}@example.test`,
    password: "correct-horse-battery-staple",
    name: "Till Owner",
  });
  const cookie = up.headers.get("set-cookie");
  if (!cookie) throw new Error("sign-up returned no session cookie");
  ownerId = up.response.user.id;
  owner = new Headers({ cookie, "content-type": "application/json" });

  const org = await auth.api.createOrganization({
    body: { name: `CloudPRNT ${suffix}`, slug: `cloudprnt-${suffix}` },
    headers: owner,
  });
  if (!org) throw new Error("could not create organization");
  orgId = org.id;
  await auth.api.setActiveOrganization({
    body: { organizationId: orgId },
    headers: owner,
  });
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

/** Add a polling printer and return the address it would be configured with. */
async function addPolling(
  label: string,
  extra: Record<string, unknown> = {},
): Promise<{ id: string; path: string }> {
  const made = await json<{ printer?: { id: string }; error?: string }>(
    await call("/api/pos/printers", {
      label,
      transport: "cloudprnt",
      ...extra,
    }),
  );
  if (!made.printer) throw new Error(`could not add a printer: ${made.error}`);
  const list = await json<{
    printers: Array<{ id: string; pollPath: string | null }>;
  }>(await call("/api/pos/printers"));
  const row = list.printers.find((p) => p.id === made.printer?.id);
  if (!row?.pollPath) throw new Error("no address was minted");
  return { id: made.printer.id, path: row.pollPath };
}

/**
 * A polling printer needs no address of ours, and is given one of ours.
 *
 * The inversion is the whole point of the transport, so it is the first thing
 * asserted: nothing is typed in for where the printer is, and what comes back is
 * an address to type into the printer.
 */
test("a polling printer is given an address rather than asked for one", async () => {
  resetRateLimits();
  const { id, path } = await addPolling(`Counter ${suffix}`);
  expect(path).toStartWith("/api/pos/cloudprnt/");
  // Twenty-four bytes of base64url, so an address nobody guesses.
  expect(path.split("/").pop()?.length).toBeGreaterThanOrEqual(32);

  const [row] = await db.select().from(printers).where(eq(printers.id, id));
  expect(row?.transport).toBe("cloudprnt");
  expect(row?.host).toBe("");

  // And the token itself never leaves on a list — only the whole address does.
  const raw = await (await call("/api/pos/printers")).text();
  expect(raw).not.toContain('"pollToken"');
});

/** Nothing to print is the ordinary answer, and it must be cheap and quiet. */
test("an idle printer is told there is nothing", async () => {
  resetRateLimits();
  const { path } = await addPolling(`Idle ${suffix}`);
  const printer = aPrinter(path);
  const said = await json<{ jobReady: boolean }>(await printer.poll());
  expect(said.jobReady).toBe(false);
  // And an address nobody minted is answered the same way, saying nothing about
  // whether this instance has printers at all.
  const stranger = aPrinter("/api/pos/cloudprnt/not-a-real-token");
  expect(
    (await json<{ jobReady: boolean }>(await stranger.poll())).jobReady,
  ).toBe(false);
  expect((await stranger.fetch("text/plain")).status).toBe(404);
});

/**
 * The whole exchange, on a printer that takes command bytes.
 *
 * Poll, fetch, confirm — and the drawer kick inside the job, which is the only
 * place it can be: there is no request in this protocol that opens a drawer.
 */
test("a receipt goes out as commands, with the drawer in the job", async () => {
  resetRateLimits();
  const { id, path } = await addPolling(`Bytes ${suffix}`, { drawerPin: 2 });
  const printer = aPrinter(path);

  const queued = await json<{ ok: boolean; queued: boolean }>(
    await call(`/api/pos/printers/${id}/test`, {}),
  );
  expect(queued.ok).toBe(true);
  expect(queued.queued).toBe(true);

  const offered = await json<{
    jobReady: boolean;
    mediaTypes: string[];
    jobToken: string;
    deleteMethod: string;
  }>(await printer.poll());
  expect(offered.jobReady).toBe(true);
  expect(offered.mediaTypes).toContain("application/octet-stream");
  expect(offered.deleteMethod).toBe("DELETE");
  expect(offered.jobToken).toBeString();

  const got = await printer.fetch("application/octet-stream", offered.jobToken);
  expect(got.status).toBe(200);
  expect(got.headers.get("content-type")).toBe("application/octet-stream");
  const bytes = new Uint8Array(await got.arrayBuffer());
  expect([...bytes.slice(0, 2)]).toEqual([0x1b, 0x40]);
  expect(String.fromCharCode(...bytes)).toContain("Sentrello test print");
  // The drawer, on pin 2, at the end of the job.
  expect([...bytes.slice(-5)]).toEqual([0x1b, 0x70, 0, 25, 25]);

  // Nothing is offered twice while it is out being printed.
  expect(
    (await json<{ jobReady: boolean }>(await printer.poll())).jobReady,
  ).toBe(false);

  expect((await printer.confirm("200 OK", offered.jobToken)).status).toBe(200);
  const [job] = await db
    .select()
    .from(printJobs)
    .where(eq(printJobs.printerId, id));
  expect(job?.status).toBe("done");
  expect(job?.lastCode).toBe("200 OK");

  const [row] = await db.select().from(printers).where(eq(printers.id, id));
  expect(row?.lastOkAt).toBeDate();
  expect(row?.lastError).toBeNull();
  expect(row?.lastMediaType).toBe("application/octet-stream");
});

/**
 * A printer that only takes text prints a correct receipt and cannot open a
 * drawer — and the product refuses the drawer rather than queueing a pulse that
 * will go out as a blank piece of paper.
 */
test("a text-only printer gets the document and no drawer", async () => {
  resetRateLimits();
  const { id, path } = await addPolling(`Text ${suffix}`, { drawerPin: 2 });
  const printer = aPrinter(path);

  await call(`/api/pos/printers/${id}/test`, {});
  const offered = await json<{ jobToken: string }>(await printer.poll());
  const got = await printer.fetch("text/plain", offered.jobToken);
  expect(got.status).toBe(200);
  expect(got.headers.get("content-type")).toContain("text/plain");
  const paper = await got.text();
  expect(paper).toContain("Sentrello test print");
  // No command bytes at all on this path.
  expect(paper).not.toContain("\u001b");
  await printer.confirm("200 OK", offered.jobToken);

  // Now the till knows what this printer takes, a drawer-only job is refused
  // with the reason rather than queued to print nothing.
  await call("/api/pos/drawers", {
    terminalId: "T1",
    openingFloatCents: 5_000,
  });
  await call("/api/pos/terminals/T1", { receiptPrinterId: id }, "PUT");
  const press = await json<{ opened: boolean | null; why: string | null }>(
    await call("/api/pos/drawers/no-sale", { terminalId: "T1" }),
  );
  expect(press.opened).toBe(false);
  expect(press.why).toContain("plain text only");
  const queue = await db
    .select()
    .from(printJobs)
    .where(eq(printJobs.printerId, id));
  expect(queue.filter((row) => row.kind === "drawer")).toHaveLength(0);
});

/**
 * Paper out, which is the failure this transport exists to make visible.
 *
 * It is the one that separates a polling printer from a socket: the device says
 * so on every poll whether or not anybody is printing, so a counter can be told
 * before somebody tries. And the job goes back in the queue, because the
 * commonest fix takes a minute and the receipt somebody is waiting for should
 * then come out.
 */
test("paper out is said in words, and the receipt waits for the paper", async () => {
  resetRateLimits();
  const { id, path } = await addPolling(`Empty ${suffix}`);
  const printer = aPrinter(path);

  await printer.poll({ statusCode: "802%20Paper%20Empty", status: "23 6 0" });
  const [unwell] = await db.select().from(printers).where(eq(printers.id, id));
  expect(unwell?.statusText).toBe("the paper has run out");
  expect(unwell?.lastSeenAt).toBeDate();

  await call(`/api/pos/printers/${id}/test`, {});
  const offered = await json<{ jobToken: string }>(await printer.poll());
  await printer.fetch("application/octet-stream", offered.jobToken);
  expect(
    (await printer.confirm("802 Paper Empty", offered.jobToken)).status,
  ).toBe(200);

  const [waiting] = await db
    .select()
    .from(printJobs)
    .where(eq(printJobs.printerId, id));
  expect(waiting?.status).toBe("queued");
  expect(waiting?.attempts).toBe(1);
  const [said] = await db.select().from(printers).where(eq(printers.id, id));
  expect(said?.lastError).toBe("the paper has run out");

  // Paper goes in. The same receipt is offered again and prints.
  const again = await json<{ jobReady: boolean; jobToken: string }>(
    await printer.poll({ statusCode: "200%20OK" }),
  );
  expect(again.jobReady).toBe(true);
  expect(again.jobToken).toBe(offered.jobToken);
  await printer.fetch("application/octet-stream", again.jobToken);
  await printer.confirm("200 OK", again.jobToken);
  const [done] = await db
    .select()
    .from(printJobs)
    .where(eq(printJobs.printerId, id));
  expect(done?.status).toBe("done");
  const [well] = await db.select().from(printers).where(eq(printers.id, id));
  expect(well?.statusText).toBeNull();
});

/**
 * A job that cannot print gives up, and that is a feature.
 *
 * A queue that retries for ever prints last Tuesday's receipt when somebody
 * finally puts paper in, which is worse than losing it: a customer is handed a
 * stranger's bill.
 */
test("a job that fails three times stops being offered", async () => {
  resetRateLimits();
  const { id, path } = await addPolling(`Hopeless ${suffix}`);
  const printer = aPrinter(path);
  await call(`/api/pos/printers/${id}/test`, {});

  for (let round = 0; round < 3; round += 1) {
    const offered = await json<{ jobReady: boolean; jobToken?: string }>(
      await printer.poll(),
    );
    expect(offered.jobReady).toBe(true);
    await printer.fetch("application/octet-stream", offered.jobToken);
    await printer.confirm("803 Cover Open", offered.jobToken);
  }

  expect(
    (await json<{ jobReady: boolean }>(await printer.poll())).jobReady,
  ).toBe(false);
  const [gave] = await db
    .select()
    .from(printJobs)
    .where(eq(printJobs.printerId, id));
  expect(gave?.status).toBe("failed");
  expect(gave?.attempts).toBe(3);
});

/**
 * A printer that collects a job and loses power leaves it collected for ever,
 * and the next receipt queues behind it. The job comes back after a while.
 */
test("a job collected and never confirmed is offered again", async () => {
  resetRateLimits();
  const { id, path } = await addPolling(`Vanished ${suffix}`);
  const printer = aPrinter(path);
  await call(`/api/pos/printers/${id}/test`, {});

  const offered = await json<{ jobToken: string }>(await printer.poll());
  await printer.fetch("application/octet-stream", offered.jobToken);
  // Power goes. No confirmation ever arrives.
  expect(
    (await json<{ jobReady: boolean }>(await printer.poll())).jobReady,
  ).toBe(false);

  await db
    .update(printJobs)
    .set({ collectedAt: new Date(Date.now() - 60_000) })
    .where(eq(printJobs.printerId, id));
  const back = await json<{ jobReady: boolean; jobToken: string }>(
    await printer.poll(),
  );
  expect(back.jobReady).toBe(true);
  expect(back.jobToken).toBe(offered.jobToken);
});

/*
 * Switched off is switched off for what was already queued.
 *
 * Sending refused a printer that was off, and the poll handed over whatever it
 * had queued before the switch, because the poll asked only for the token.
 */
test("a printer switched off is handed nothing it had queued", async () => {
  resetRateLimits();
  const { id, path } = await addPolling(`Off ${suffix}`);
  const printer = aPrinter(path);
  await call(`/api/pos/printers/${id}/test`, {});
  await db.update(printers).set({ enabled: false }).where(eq(printers.id, id));

  expect(
    (await json<{ jobReady: boolean }>(await printer.poll())).jobReady,
    "a switched-off printer was offered its queue",
  ).toBe(false);
  expect((await printer.fetch("application/octet-stream")).status).toBe(404);
});

/*
 * And switched back on, it does not print the heap that waited through it:
 * receipts for customers long gone, chits for tables already paid.
 */
test("a printer switched back on does not print what was queued before", async () => {
  resetRateLimits();
  const { id, path } = await addPolling(`Back on ${suffix}`);
  const printer = aPrinter(path);
  await call(`/api/pos/printers/${id}/test`, {});

  const toggle = (enabled: boolean) =>
    call(`/api/pos/printers/${id}`, { enabled }, "PATCH");
  expect((await toggle(false)).status).toBe(200);
  expect((await toggle(true)).status).toBe(200);

  expect(
    (await json<{ jobReady: boolean }>(await printer.poll())).jobReady,
    "the old queue printed when the printer came back",
  ).toBe(false);
  const [old] = await db
    .select()
    .from(printJobs)
    .where(eq(printJobs.printerId, id));
  expect(old?.status).toBe("failed");

  // What is sent from now on prints.
  await call(`/api/pos/printers/${id}/test`, {});
  expect(
    (await json<{ jobReady: boolean }>(await printer.poll())).jobReady,
  ).toBe(true);
});

/** A sale's receipt reaches the queue, which is the path a counter uses. */
test("a receipt for a real sale is queued for the printer", async () => {
  resetRateLimits();
  const { id, path } = await addPolling(`Till ${suffix}`);
  const printer = aPrinter(path);
  await call("/api/pos/terminals/T2", { receiptPrinterId: id }, "PUT");

  const made = await json<{
    product: { id: string };
    variant: { id: string };
  }>(await call("/api/shop/products", { name: "Bun", priceCents: 200 }));
  await call(
    `/api/shop/products/${made.product.id}`,
    { status: "published" },
    "PATCH",
  );
  const ticket = await json<{ ticket: { id: string } }>(
    await call("/api/pos/tickets", { terminalId: "T2" }),
  );
  await call(`/api/pos/tickets/${ticket.ticket.id}/lines`, {
    productId: made.product.id,
    variantId: made.variant.id,
    quantity: 1,
  });
  await call(`/api/pos/tickets/${ticket.ticket.id}/tender`, {
    method: "cash",
    tenderedCents: 500,
  });

  const given = await json<{
    printedOn: string | null;
    printQueued: boolean;
    printError: unknown;
  }>(
    await call(`/api/pos/tickets/${ticket.ticket.id}/receipt`, {
      channel: "print",
      terminalId: "T2",
    }),
  );
  expect(given.printedOn).toBe(`Till ${suffix}`);
  expect(given.printQueued).toBe(true);
  expect(given.printError).toBeNull();

  const offered = await json<{ jobReady: boolean; jobToken: string }>(
    await printer.poll(),
  );
  expect(offered.jobReady).toBe(true);
  const paper = await (
    await printer.fetch("text/plain", offered.jobToken)
  ).text();
  expect(paper).toContain("Bun");

  // And the manager's list says how many are waiting, which is what somebody
  // looks at when a receipt has not appeared.
  const list = await json<{
    printers: Array<{ id: string; waiting: number }>;
  }>(await call("/api/pos/printers"));
  expect(list.printers.find((p) => p.id === id)?.waiting).toBe(1);
});
