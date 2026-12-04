import { afterAll, beforeAll, expect, test } from "bun:test";
import { auth } from "@sentrello/auth";
import { signUpAsOwner } from "@sentrello/auth/testing";
import { and, db, eq, schema } from "@sentrello/db";
import { runModuleMigrations } from "@sentrello/db/module-migrations";
import shopModule from "@sentrello/mod-shop";
import { registerForTest, resetRateLimits } from "@sentrello/module-sdk";
import posModule from "./index";
import { terminals } from "./schema";

/**
 * The screen a customer reads, and what it must never say.
 *
 * It is a device with no sign-in, so the address is the whole credential — which
 * makes the interesting assertions the negative ones. A screen facing a queue is
 * read by everybody in it, so it shows one till's current bill and nothing about
 * who served it, what the day has taken, or what the last customer had.
 */
const suffix = crypto.randomUUID().slice(0, 8);
process.env.SENTRELLO_SECRET_KEY ||= `test-secret-${suffix}`;
/*
 * `SENTRELLO_BASE_URL` is deliberately not set here.
 *
 * One `bun test` run is one process with one environment, so a file that sets
 * it changes what every later file reads — a newsletter test asserting an
 * unsubscribe link failed in exactly that way. The address is read from the
 * till's own row instead, and the one test that needs a base sets and restores
 * it around itself.
 */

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
/** The display has no session, so it asks as a stranger with an address. */
const asDisplay = (path: string) =>
  app.request(`http://localhost${path}`, {
    headers: { "x-real-ip": "203.0.113.9" },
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
    email: `display-${suffix}@example.test`,
    password: "correct-horse-battery-staple",
    name: "Till Owner",
  });
  const cookie = up.headers.get("set-cookie");
  if (!cookie) throw new Error("sign-up returned no session cookie");
  ownerId = up.response.user.id;
  owner = new Headers({ cookie, "content-type": "application/json" });

  const org = await auth.api.createOrganization({
    body: { name: `Display ${suffix}`, slug: `display-${suffix}` },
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
  }>(await call("/api/shop/products", { name: "Scone", priceCents: 275 }));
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

const pair = async (terminalId: string) => {
  const res = await call(`/api/pos/terminals/${terminalId}/display`, {}, "PUT");
  if (res.status !== 200) throw new Error(`pairing said ${res.status}`);
  const [row] = await db
    .select({ displayToken: terminals.displayToken })
    .from(terminals)
    .where(
      and(
        eq(terminals.organizationId, orgId),
        eq(terminals.terminalId, terminalId),
      ),
    );
  const token = row?.displayToken;
  if (!token) throw new Error("pairing minted no address");
  return token;
};

/** A bill being rung up, as the customer sees it. */
test("the display shows the bill on its own till", async () => {
  resetRateLimits();
  const token = await pair("T1");

  const empty = await json<{ state: string }>(
    await asDisplay(`/api/pos/display/${token}`),
  );
  expect(empty.state).toBe("waiting");

  const ticket = await json<{ ticket: { id: string } }>(
    await call("/api/pos/tickets", { terminalId: "T1" }),
  );
  await call(`/api/pos/tickets/${ticket.ticket.id}/lines`, {
    productId,
    variantId,
    quantity: 2,
  });

  const showing = await json<{
    state: string;
    lines: { name: string; quantity: number; totalCents: number }[];
    totalCents: number;
    currency: string;
  }>(await asDisplay(`/api/pos/display/${token}`));
  expect(showing.state).toBe("ringing");
  expect(showing.lines.length).toBe(1);
  expect(showing.lines[0]?.quantity).toBe(2);
  expect(showing.totalCents).toBe(550);
  // Never dollars by default — the shop says what it prices in.
  expect(showing.currency).toBeTruthy();
});

/**
 * Another till's bill is not this screen's business.
 *
 * A counter with two tills has two queues, and a display that showed whichever
 * sale was most recent would show the other customer's lunch to this one.
 */
test("a display paired to one till shows nothing of another", async () => {
  resetRateLimits();
  const token = await pair("T2");
  const other = await json<{ ticket: { id: string } }>(
    await call("/api/pos/tickets", { terminalId: "T3" }),
  );
  await call(`/api/pos/tickets/${other.ticket.id}/lines`, {
    productId,
    variantId,
    quantity: 1,
  });

  const showing = await json<{ state: string }>(
    await asDisplay(`/api/pos/display/${token}`),
  );
  expect(showing.state).toBe("waiting");
});

/** Nothing about the staff, the day, or anybody else reaches the screen. */
test("the display carries no figure that is not this bill", async () => {
  resetRateLimits();
  const token = await pair("T4");
  const ticket = await json<{ ticket: { id: string } }>(
    await call("/api/pos/tickets", { terminalId: "T4" }),
  );
  await call(`/api/pos/tickets/${ticket.ticket.id}/lines`, {
    productId,
    variantId,
    quantity: 1,
  });

  const body = await (await asDisplay(`/api/pos/display/${token}`)).text();
  for (const leak of ["serverId", "server_id", "Till Owner", ownerId, orgId]) {
    expect(body).not.toContain(leak);
  }
});

/**
 * Unpairing takes the address away, and pairing again replaces it.
 *
 * Both halves matter: a tablet that walks off the counter is a bill somebody can
 * keep watching, and "pair" is what gets pressed when it has gone.
 */
test("an address can be taken away, and is replaced rather than reused", async () => {
  resetRateLimits();
  const first = await pair("T5");
  const second = await pair("T5");
  expect(second).not.toBe(first);
  expect(
    (
      await json<{ state: string }>(
        await asDisplay(`/api/pos/display/${first}`),
      )
    ).state,
  ).toBe("waiting");

  const away = await json<{ paired: boolean; url: string | null }>(
    await call("/api/pos/terminals/T5/display", { paired: false }, "PUT"),
  );
  expect(away.paired).toBe(false);
  expect(away.url).toBe(null);
  expect(
    (
      await json<{ state: string }>(
        await asDisplay(`/api/pos/display/${second}`),
      )
    ).state,
  ).toBe("waiting");
});

/**
 * A wrong address is answered exactly as a right one with nothing on the till.
 *
 * Guessing then tells nobody whether they found something, which is the same
 * bargain every token in this product makes.
 */
test("a guess looks like a quiet till", async () => {
  resetRateLimits();
  const nothing = await asDisplay("/api/pos/display/not-a-real-address");
  expect(nothing.status).toBe(200);
  expect((await json<{ state: string }>(nothing)).state).toBe("waiting");
});

/**
 * A screen polling as it is documented to is never the thing that gets cut off.
 *
 * The first version counted every request against the caller, and that was wrong
 * twice over. A browser sends **no `Origin` on a same-origin GET**, so on an
 * instance with no proxy in front of it every display in the building keyed to
 * the same word and shared one budget — and the budget was thirty a minute
 * against a poll every two seconds, which is exactly thirty. The screen went
 * blank in front of a customer on the first quiet minute.
 */
test("two screens polling for a minute are both still answered", async () => {
  resetRateLimits();
  const one = await pair("T6");
  const two = await pair("T6b");

  // A minute of polling each, at the two-second cadence the page uses.
  for (let i = 0; i < 30; i++) {
    for (const token of [one, two]) {
      const res = await asDisplay(`/api/pos/display/${token}`);
      expect(res.status).toBe(200);
      const body = await json<{ currency?: string }>(res);
      // A refusal looks like a quiet till, so the figure is what proves it was
      // actually answered rather than turned away.
      expect(body.currency).toBeTruthy();
    }
  }
});

/** One screen cannot shout for ever, though, and the cap is its own address. */
test("one address is capped without touching another", async () => {
  resetRateLimits();
  const loud = await pair("T6c");
  const quiet = await pair("T6d");

  let refused = false;
  for (let i = 0; i < 140; i++) {
    const body = await json<{ currency?: string }>(
      await asDisplay(`/api/pos/display/${loud}`),
    );
    if (!body.currency) {
      refused = true;
      break;
    }
  }
  expect(refused).toBe(true);

  const other = await json<{ currency?: string }>(
    await asDisplay(`/api/pos/display/${quiet}`),
  );
  expect(other.currency).toBeTruthy();
  /*
   * Thirty seconds, because the assertion is a hundred and forty requests.
   *
   * The per-token cap is a hundred and twenty a minute, so proving it means
   * going past that, one request at a time, each through the real route and the
   * real database. That is a second on a laptop and five on the shared builder
   * with three jobs queued behind it — where it timed out at exactly 5002ms on
   * 4 October 2026 and turned main red for a reason that had nothing to do with
   * the change that pushed it.
   *
   * The timeout is not the thing being measured here. Bun's default is a bet on
   * a quiet machine, and CI is the one place that is never a quiet machine.
   */
}, 30_000);

/** The page itself is served to a device with no session. */
test("the page loads without anybody signed in", async () => {
  resetRateLimits();
  const token = await pair("T7");
  const page = await app.request(`http://localhost/pos/display/${token}`);
  expect(page.status).toBe(200);
  expect(page.headers.get("content-type")).toContain("text/html");
  const html = await page.text();
  expect(html).toContain("Your order");
  // Nothing of the business is baked into the page: it asks for everything.
  expect(html).not.toContain(orgId);
});

/**
 * The whole address, because somebody types it into a tablet.
 *
 * A device with no keyboard worth using and a manager standing over it, so the
 * answer carries the address rather than a token to assemble. Set and restored
 * around this one test: the environment is shared by every file in the run.
 */
test("pairing answers with an address, not a token to assemble", async () => {
  resetRateLimits();
  const was = process.env.SENTRELLO_BASE_URL;
  process.env.SENTRELLO_BASE_URL = "https://till.example.test";
  try {
    const res = await json<{ url: string | null }>(
      await call("/api/pos/terminals/T8/display", {}, "PUT"),
    );
    expect(res.url).toMatch(
      /^https:\/\/till\.example\.test\/pos\/display\/[A-Za-z0-9_-]{16,}$/,
    );
  } finally {
    /*
     * Deleted rather than assigned undefined: an env var assigned undefined
     * holds the *string* "undefined", and the next file to read it would
     * believe an address that cannot be fetched.
     */
    // biome-ignore lint/performance/noDelete: see above
    if (was === undefined) delete process.env.SENTRELLO_BASE_URL;
    else process.env.SENTRELLO_BASE_URL = was;
  }
});
