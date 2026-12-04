import { afterAll, beforeAll, expect, test } from "bun:test";
import { auth } from "@sentrello/auth";
import { signUpAsOwner } from "@sentrello/auth/testing";
import { db, eq, schema, sql } from "@sentrello/db";
import { runModuleMigrations } from "@sentrello/db/module-migrations";
import { ensurePortalToken } from "@sentrello/db/portal";
import {
  createModuleApp,
  registerForTest,
  resetRateLimits,
} from "@sentrello/module-sdk";
import shopModule from "./index";
import { returnAddress, storefrontPages } from "./orders-api";
import {
  shopMedia,
  shopOptionValues,
  shopOptions,
  shopSettings,
} from "./schema";
import { shopDownloads, shopOrderLines, shopOrders } from "./schema-sales";

/**
 * The storefront the instance serves itself, and the file a purchase bought.
 *
 * The pages exist for a business with no website at all. What is checked here
 * is that they are a real shop rather than a demonstration: they show only
 * what is published, they can be turned off, and the download link behind a
 * digital purchase behaves like the credential it is.
 */

const suffix = crypto.randomUUID().slice(0, 8);
const email = `host-${suffix}@example.test`;
const filesDir = `/tmp/sentrello-shop-host-${suffix}`;
process.env.SENTRELLO_FILES_DIR = filesDir;

const app = registerForTest(shopModule);

let orgId: string;
let headers: Headers;

beforeAll(async () => {
  await runModuleMigrations(
    `${import.meta.dir}/../drizzle`,
    "__drizzle_migrations_mod_shop",
  );

  const signUp = await signUpAsOwner({
    email,
    password: "correct-horse-battery-staple",
    name: "Owner",
  });
  const set = signUp.headers.get("set-cookie");
  if (!set) throw new Error("sign-up returned no session cookie");
  headers = new Headers({ cookie: set, "content-type": "application/json" });

  const org = await auth.api.createOrganization({
    body: { name: `Hosted ${suffix}`, slug: `hosted-${suffix}` },
    headers,
  });
  if (!org) throw new Error("could not create organization");
  orgId = org.id;
  await auth.api.setActiveOrganization({
    body: { organizationId: orgId },
    headers,
  });

  await app.request("http://localhost/api/shop/settings", {
    method: "PUT",
    headers,
    body: JSON.stringify({ name: `Hollow Oak ${suffix}`, currency: "USD" }),
  });
});

afterAll(async () => {
  await db.execute(
    sql`delete from shop.checkout_lines where checkout_id in
        (select id from shop.checkouts where organization_id = ${orgId})`,
  );
  for (const table of [
    "order_events",
    "fulfillments",
    "downloads",
    "checkouts",
    // shop.payment_accounts is gone — migration 0004 carried its rows onto
    // the shared table and dropped it.
    "variants",
    "media",
    "products",
    "settings",
  ]) {
    await db.execute(
      sql`delete from shop.${sql.raw(table)} where organization_id = ${orgId}`,
    );
  }
  const orders = await db
    .select({ id: shopOrders.id })
    .from(shopOrders)
    .where(eq(shopOrders.organizationId, orgId));
  for (const order of orders) {
    await db.delete(shopOrderLines).where(eq(shopOrderLines.orderId, order.id));
  }
  await db.delete(shopOrders).where(eq(shopOrders.organizationId, orgId));

  // The buyer the account-link test linked to an order. Left behind it
  // outlives its organization, and an orphan contact is how a delete path that
  // does not clean up looks from the outside.
  await db
    .delete(schema.contacts)
    .where(eq(schema.contacts.organizationId, orgId));
  await db.delete(schema.member).where(eq(schema.member.organizationId, orgId));
  await db
    .delete(schema.organizations)
    .where(eq(schema.organizations.id, orgId));
  const [u] = await db
    .select({ id: schema.user.id })
    .from(schema.user)
    .where(eq(schema.user.email, email));
  if (u) {
    await db.delete(schema.session).where(eq(schema.session.userId, u.id));
    await db.delete(schema.account).where(eq(schema.account.userId, u.id));
    await db.delete(schema.user).where(eq(schema.user.id, u.id));
  }
  await Bun.$`rm -rf ${filesDir}`.quiet().nothrow();
});

async function product(name: string, priceCents: number, publish = true) {
  const created = await app.request("http://localhost/api/shop/products", {
    method: "POST",
    headers,
    body: JSON.stringify({ name, priceCents }),
  });
  const { product: made, variant } = (await created.json()) as {
    product: { id: string; slug: string };
    variant: { id: string };
  };
  if (publish) {
    await app.request(`http://localhost/api/shop/products/${made.id}`, {
      method: "PATCH",
      headers,
      body: JSON.stringify({ status: "published" }),
    });
  }
  return { id: made.id, slug: made.slug, variantId: variant.id };
}

test("the shop page lists what is published and nothing else", async () => {
  const onSale = await product("Beeswax candle", 1450);
  const notYet = await product("Half-written listing", 900, false);

  const res = await app.request("http://localhost/shop");
  expect(res.status).toBe(200);
  const page = await res.text();

  expect(page).toContain("Beeswax candle");
  expect(page).toContain("$14.50");
  expect(page).not.toContain("Half-written listing");
  expect(page).toContain(`Hollow Oak ${suffix}`);
  expect(page).toContain(`/shop/${onSale.slug}`);
  expect(notYet.slug).toBeTruthy();
});

/**
 * The credit at the foot is the one every instance shows.
 *
 * The storefront asks the platform's resolver rather than drawing a line of
 * its own, so these pages cannot disagree with the sign-in screen about what
 * is at the foot. A business that once replaced or removed its credit still
 * has those columns filled, and they change nothing here.
 */
test("the storefront's foot carries the credit every instance shows", async () => {
  const setCredit = (creditText: string | null, creditUrl: string | null) =>
    db
      .update(schema.organizations)
      .set({ creditText, creditUrl })
      .where(eq(schema.organizations.id, orgId));

  try {
    for (const [text, url] of [
      [null, null],
      ["Made by Pike & Co", "https://pike.example"],
      ["", null],
    ] as const) {
      await setCredit(text, url);
      for (const path of ["/shop", "/shop/cart"]) {
        const page = await (
          await app.request(`http://localhost${path}`)
        ).text();
        expect(page).toContain("Powered by Sentrello");
        expect(page).not.toContain("Pike");
      }
    }
  } finally {
    await setCredit(null, null);
  }
});

test("a product page offers what can be bought and refuses what cannot", async () => {
  const shirt = await product("Work shirt", 3200);

  /*
   * The option rows, written straight in.
   *
   * What is under test here is the page, not how the option got made — and
   * the route that used to build one by hand is gone, superseded by
   * `generate-variants`, which has its own tests in `product-types.test.ts`.
   * Going through product types and attributes to set up a rendering test
   * would test them twice and this once.
   */
  const [option] = await db
    .insert(shopOptions)
    .values({ productId: shirt.id, name: "Size", position: 0 })
    .returning();
  if (!option) throw new Error("no option");
  await db.insert(shopOptionValues).values([
    { optionId: option.id, value: "Small", position: 0 },
    { optionId: option.id, value: "Large", position: 1 },
  ]);

  const res = await app.request(`http://localhost/shop/${shirt.slug}`);
  const page = await res.text();
  expect(page).toContain("Work shirt");
  expect(page).toContain("Size");
  expect(page).toContain("Small");
  // The variants ride along so a picker can show a price without a round
  // trip; what is charged still comes from the server.
  expect(page).toContain(shirt.variantId);

  const missing = await app.request("http://localhost/shop/no-such-thing");
  expect(missing.status).toBe(404);
});

test("a draft product has no page at all", async () => {
  const hidden = await product("Secret", 100, false);
  const res = await app.request(`http://localhost/shop/${hidden.slug}`);
  expect(res.status).toBe(404);
});

test("a business with its own storefront can switch these pages off", async () => {
  await app.request("http://localhost/api/shop/settings", {
    method: "PUT",
    headers,
    body: JSON.stringify({ hostedStorefront: false }),
  });

  // Gone rather than a second shop competing with the one they built.
  expect((await app.request("http://localhost/shop")).status).toBe(404);
  expect((await app.request("http://localhost/shop/cart")).status).toBe(404);

  await app.request("http://localhost/api/shop/settings", {
    method: "PUT",
    headers,
    body: JSON.stringify({ hostedStorefront: true }),
  });
  expect((await app.request("http://localhost/shop")).status).toBe(200);
});

/**
 * Naming the website you also sell from stopped your own storefront working.
 *
 * A browser sends no `Origin` on a top-level navigation, and none on a
 * same-origin GET either — the header goes on cross-origin requests and on
 * writes. The origin rule read a missing one as an unlisted caller, so the
 * moment a shop listed its own website, the pages this instance serves itself
 * answered 404 to anybody typing the address. On the demo that was every
 * visit: `hostedStorefront` was on, the products were there, and `/shop` was
 * "404 Not Found" in plain text.
 *
 * A write stays strict, and that is the one the allow-list is for: a checkout
 * is a state-changing call made with a key out of somebody's page source.
 *
 * Booking fixed this on 2026-09-29 and the Shop kept it, which is the lesson
 * worth more than the fix.
 */
test("a shop that lists its own site still serves its own pages", async () => {
  const list = async (allowedOrigins: string[]) =>
    app.request("http://localhost/api/shop/settings", {
      method: "PUT",
      headers,
      body: JSON.stringify({ allowedOrigins }),
    });

  await list(["books.example.test"]);
  // Restored even when an expectation throws. Without this, a failure here
  // leaves every later test in the file running against a list that refuses
  // them, and twelve cascading failures bury the one that matters.
  try {
    // No Origin at all: somebody typing the address, or a page fetching from
    // itself.
    const page = await app.request("http://localhost/shop");
    expect(page.status).toBe(200);
    const api = await app.request(
      "http://localhost/api/shop/storefront/products",
    );
    expect(api.status).toBe(200);

    // Still nobody else's site.
    const elsewhere = await app.request(
      "http://localhost/api/shop/storefront/products",
      { headers: { origin: "https://not-theirs.test" } },
    );
    expect(elsewhere.status).toBe(404);

    // And a write with no Origin is refused, which is what the list is for.
    const wrote = await app.request(
      "http://localhost/api/shop/storefront/checkout",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ lines: [] }),
      },
    );
    expect(wrote.status).toBe(404);
  } finally {
    await list([]);
  }
});

/**
 * Switched off, the address goes back to the application rather than to a 404.
 *
 * These routes are registered before the host's catch-all so that a customer
 * buying something is never shown a sign-in form. The refusal was terminal:
 * `c.notFound()` ends the request, so on an instance with its own website
 * `/shop` answered "404 Not Found" in plain text and the single-page
 * application never saw it. An admin typing their own Shop's name got a dead
 * page, and the shell could not send them to the Dashboard the way it does for
 * every other section with no screen of its own.
 *
 * The tests above still read 404 and are still right: nothing is registered
 * after the module in them, so a passed-on request meets Hono's own refusal.
 * That is the shape of the bug — the status looked identical either way, and
 * only what comes *after* the module tells them apart. So this one puts
 * something after it, as the host does.
 */
test("with the storefront off, /shop reaches what the host registers last", async () => {
  const withShell = registerForTest(shopModule, createModuleApp());
  /*
   * A raw Response, because that is what the host does.
   *
   * Core serves the application shell as `new Response(file)`, which keeps none
   * of the headers set on the way in. This test used `c.text()`, which merges
   * them — so a fix that set the header before calling `next()` passed here and
   * did nothing on a real instance, where `/shop` came back 200 with no header
   * at all. Measured on a running instance, not deduced.
   */
  withShell.get(
    "*",
    () =>
      new Response("the application shell", {
        headers: { "content-type": "text/plain" },
      }),
  );

  const storefront = (on: boolean) =>
    app.request("http://localhost/api/shop/settings", {
      method: "PUT",
      headers,
      body: JSON.stringify({ hostedStorefront: on }),
    });

  /*
   * Restored in a `finally`, because this setting is the whole file's.
   *
   * Written without one, and a single failing assertion in the loop below left
   * the storefront switched off for every test after it: sixteen failures
   * reporting a shop that was not serving, from one fault that had nothing to do
   * with any of them. A test that changes shared state puts it back even when it
   * is the test that is wrong.
   */
  try {
    await storefront(false);

    for (const path of ["/shop", "/shop/cart", "/shop/a-slug"]) {
      const res = await withShell.request(`http://localhost${path}`);
      expect(res.status).toBe(200);
      expect(await res.text()).toBe("the application shell");
      /*
       * And it is not offered to a crawler. The shell answers 200 rather than
       * 404, and Core leaves anything under a published prefix alone, so without
       * this the application was being advertised at the shop's addresses —
       * wherever a CDN had overruled our robots.txt with its own, which is the
       * one case this header exists for.
       */
      expect(res.headers.get("x-robots-tag")).toBe("noindex, nofollow");
    }
  } finally {
    await storefront(true);
  }

  // And with it back on, the shop owns the address again.
  const shop = await withShell.request("http://localhost/shop");
  expect(shop.status).toBe(200);
  expect(await shop.text()).not.toBe("the application shell");
});

/**
 * Putting the module away shuts the shop, and does not shut a receipt.
 *
 * Switching a module off took its section out of the sidebar and left every
 * public door open: the storefront kept selling, stock kept going down, and
 * the orders arrived in the one screen their owner could no longer reach. A
 * receipt somebody was already sent is the other half — that page belongs to
 * the buyer, so it keeps opening.
 */
test("a shop put away under Modules stops selling", async () => {
  const away = async (enabled: boolean) => {
    await db
      .insert(schema.moduleState)
      .values({ organizationId: orgId, moduleId: "shop", enabled })
      .onConflictDoUpdate({
        target: [
          schema.moduleState.organizationId,
          schema.moduleState.moduleId,
        ],
        set: { enabled },
      });
  };

  await away(false);
  expect((await app.request("http://localhost/shop")).status).toBe(404);
  expect((await app.request("http://localhost/shop/cart")).status).toBe(404);
  expect(
    (await app.request("http://localhost/api/shop/storefront/products")).status,
  ).toBe(404);

  /*
   * And the door the money goes through, which this test was named after and
   * never asked.
   *
   * "Stops selling" was browsing and the product list. Paying for a basket runs
   * through a different resolver — the one that keeps a receipt opening after the
   * shop is shut — so a buyer holding a checkout token could still be charged, and
   * the order landed in the one place its owner had just stopped being able to
   * see. Which is the harm the published page names in as many words.
   *
   * The token is taken while the shop is open, as a buyer's would have been.
   */
  await away(true);
  const item = await product("Candle bought on the way out", 900);
  const opened = await app.request(
    "http://localhost/api/shop/storefront/checkout",
    {
      method: "POST",
      headers: {
        origin: "http://localhost",
        "content-type": "application/json",
      },
      body: JSON.stringify({ variantId: item.variantId, quantity: 1 }),
    },
  );
  expect(opened.status).toBe(201);
  const { checkout } = (await opened.json()) as { checkout: { token: string } };

  await away(false);
  const paid = await app.request(
    `http://localhost/api/shop/storefront/checkout/${checkout.token}/pay`,
    {
      method: "POST",
      headers: {
        origin: "http://localhost",
        "content-type": "application/json",
      },
      body: JSON.stringify({ email: "late@buyer.example" }),
    },
  );
  expect(paid.status, "a shop that is shut took a payment").toBe(404);

  /*
   * And it takes no new customers while it is shut.
   *
   * The rest of that surface stays open on purpose — an account somebody already
   * holds is theirs, and reading their own orders after the shop closes is the
   * promise a receipt makes. Creating one writes a customer row and a CRM contact
   * into a business that has just taken the section out of its own sidebar.
   */
  const signedUp = await app.request(
    "http://localhost/api/shop/account/sign-up",
    {
      method: "POST",
      headers: {
        origin: "http://localhost",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        email: "late-signup@buyer.example",
        password: "correct-horse-battery-staple",
        name: "Late Arrival",
      }),
    },
  );
  expect(signedUp.status, "a shop that is shut took a new customer").toBe(404);

  // Set up again, and the same doors answer.
  await away(true);
  expect((await app.request("http://localhost/shop")).status).toBe(200);
  expect(
    (await app.request("http://localhost/api/shop/storefront/products")).status,
  ).toBe(200);

  // And a module nobody has ever decided about is not a module switched off:
  // no row at all leaves the pages exactly as they were.
  await db
    .delete(schema.moduleState)
    .where(eq(schema.moduleState.organizationId, orgId));
  expect((await app.request("http://localhost/shop")).status).toBe(200);
});

/**
 * And robots.txt only invites a crawler in when there is a shop to crawl.
 *
 * The prefix is registered the moment the module loads, so a business with its
 * own storefront elsewhere — or one that has put the module away — was still
 * answering `Allow: /shop` for pages that are 404.
 */
test("robots.txt follows the storefront rather than the module", async () => {
  const { robotsTxt } = await import("@sentrello/module-sdk");

  expect(await robotsTxt("https://books.example.test")).toContain(
    "Allow: /shop",
  );

  await app.request("http://localhost/api/shop/settings", {
    method: "PUT",
    headers,
    body: JSON.stringify({ hostedStorefront: false }),
  });
  expect(await robotsTxt("https://books.example.test")).not.toContain(
    "Allow: /shop",
  );

  await app.request("http://localhost/api/shop/settings", {
    method: "PUT",
    headers,
    body: JSON.stringify({ hostedStorefront: true }),
  });
  expect(await robotsTxt("https://books.example.test")).toContain(
    "Allow: /shop",
  );
});

test("the embed script is served to anybody and names this instance", async () => {
  const res = await app.request("http://localhost/shop/embed.js");
  expect(res.status).toBe(200);
  expect(res.headers.get("content-type")).toContain("javascript");
  // The script itself is public; what it can fetch is behind the allow-list.
  expect(res.headers.get("access-control-allow-origin")).toBe("*");
  expect(await res.text()).toContain("data-sentrello-product");
});

test("a download link is the whole credential, and stops working", async () => {
  const digital = await product("Pattern pack", 1200);
  await Bun.write(`${filesDir}/files/pattern.pdf`, "the pattern");
  await db.execute(
    sql`update shop.variants set file_key = 'files/pattern.pdf' where id = ${digital.variantId}`,
  );

  const [order] = await db
    .insert(shopOrders)
    .values({
      organizationId: orgId,
      number: `T-${suffix}`,
      token: `order-${suffix}`,
      status: "paid",
      currency: "USD",
      subtotalCents: 1200,
      totalCents: 1200,
    })
    .returning();
  const [link] = await db
    .insert(shopDownloads)
    .values({
      organizationId: orgId,
      orderId: order?.id ?? "",
      variantId: digital.variantId,
      token: `dl-${suffix}-${"a".repeat(20)}`,
      expiresAt: new Date(Date.now() + 3600_000),
      maxDownloads: 2,
    })
    .returning();

  const ok = await app.request(
    `http://localhost/api/shop/download/${link?.token}`,
  );
  expect(ok.status).toBe(200);
  expect(await ok.text()).toBe("the pattern");

  // A wrong token, and a token of the wrong length, are both simply 404 —
  // telling a stranger that a token is real but stale tells them something.
  expect(
    (await app.request(`http://localhost/api/shop/download/${"z".repeat(26)}`))
      .status,
  ).toBe(404);
  for (const attempt of ["../../../etc/passwd", "%2e%2e%2f", ""]) {
    const res = await app.request(
      `http://localhost/api/shop/download/${encodeURIComponent(attempt)}`,
    );
    expect(res.status).toBe(404);
  }

  // Counted, and capped: a link forwarded around does not become a shop.
  await app.request(`http://localhost/api/shop/download/${link?.token}`);
  const spent = await app.request(
    `http://localhost/api/shop/download/${link?.token}`,
  );
  expect(spent.status).toBe(404);

  await db.execute(
    sql`update shop.downloads set expires_at = now() - interval '1 day', download_count = 0
        where id = ${link?.id}`,
  );
  const stale = await app.request(
    `http://localhost/api/shop/download/${link?.token}`,
  );
  expect(stale.status).toBe(404);
});

/**
 * The buyer's, and only while it is a sale.
 *
 * The link was the whole of the check: an order cancelled, or refunded by a
 * path that did not delete its links, went on handing over its file. And the
 * response carried whatever type the file's extension suggested, so a `.html`
 * sold as a download was one a browser could render on this origin.
 */
test("a download is served only for a paid order, and never as a page", async () => {
  resetRateLimits();
  const digital = await product("Page pack", 900);
  await Bun.write(`${filesDir}/files/page.html`, "<script>alert(1)</script>");
  await db.execute(
    sql`update shop.variants set file_key = 'files/page.html' where id = ${digital.variantId}`,
  );
  const [order] = await db
    .insert(shopOrders)
    .values({
      organizationId: orgId,
      number: `H-${suffix}`,
      token: `order-h-${suffix}`,
      status: "paid",
      currency: "USD",
      subtotalCents: 900,
      totalCents: 900,
    })
    .returning();
  const [link] = await db
    .insert(shopDownloads)
    .values({
      organizationId: orgId,
      orderId: order?.id ?? "",
      variantId: digital.variantId,
      token: `dl-h-${suffix}-${"b".repeat(20)}`,
      expiresAt: new Date(Date.now() + 3600_000),
      maxDownloads: null,
    })
    .returning();

  const got = await app.request(
    `http://localhost/api/shop/download/${link?.token}`,
  );
  expect(got.status).toBe(200);
  expect(got.headers.get("content-type")).toBe("application/octet-stream");
  expect(got.headers.get("content-disposition")).toStartWith("attachment");

  await db
    .update(shopOrders)
    .set({ status: "cancelled" })
    .where(eq(shopOrders.id, order?.id ?? ""));
  const gone = await app.request(
    `http://localhost/api/shop/download/${link?.token}`,
  );
  expect(gone.status).toBe(404);
});

/**
 * Guessing at download links is counted.
 *
 * The route compared the guess against every download link in every shop, in
 * this process, with no limit — an unauthenticated read of the whole table per
 * request. It is found by the indexed token now, and a caller who keeps
 * missing is cut off. Found 10 October 2026.
 */
test("guessing at download links is cut off", async () => {
  resetRateLimits();
  let refused = 0;
  for (let i = 0; i < 40; i += 1) {
    const res = await app.request(
      `http://localhost/api/shop/download/${"y".repeat(32)}${i}`,
    );
    if (res.status === 429) refused += 1;
  }
  expect(refused).toBeGreaterThan(0);
  resetRateLimits();
});

test("an order page shows the buyer what they bought", async () => {
  const [order] = await db
    .insert(shopOrders)
    .values({
      organizationId: orgId,
      number: `S-${suffix}`,
      token: `receipt-${suffix}`,
      status: "paid",
      currency: "USD",
      subtotalCents: 2500,
      totalCents: 2500,
    })
    .returning();
  await db.insert(shopOrderLines).values({
    orderId: order?.id ?? "",
    name: "Beeswax candle",
    quantity: 2,
    unitPriceCents: 1250,
  });

  const res = await app.request(
    `http://localhost/shop/orders/receipt-${suffix}`,
  );
  expect(res.status).toBe(200);
  const page = await res.text();
  expect(page).toContain(`S-${suffix}`);
  expect(page).toContain("Beeswax candle");
  expect(page).toContain("$25.00");

  // Somebody else's receipt is not readable by guessing.
  expect(
    (await app.request(`http://localhost/shop/orders/${crypto.randomUUID()}`))
      .status,
  ).toBe(404);

  // No contact ever linked this order — a guest checkout, or one still
  // pending — so the page must not offer a link that goes nowhere.
  expect(page).not.toContain("everything you have with us");
});

/**
 * The order page never hands out the buyer's account page.
 *
 * A checkout proves nothing about the address typed into it, and the order is
 * matched to a CRM contact by that address — so a stranger who paid a dollar
 * with an existing customer's email was shown that customer's `/account/`
 * link on the receipt they hold, which opens every invoice, booking and
 * subscription the business has for them. The link goes in the paid email
 * instead, which reaches the address and nobody else. Booking closed the same
 * door on its own manage page. Found 10 October 2026.
 */
test("an order page never carries the account link of the contact its email matched", async () => {
  const buyerToken = `receipt-linked-${suffix}`;
  const [contact] = await db
    .insert(schema.contacts)
    .values({
      organizationId: orgId,
      name: "Linked Buyer",
      email: `linked-${suffix}@example.test`,
      kind: "person",
    })
    .returning();
  if (!contact) throw new Error("contact insert returned no row");
  await ensurePortalToken(contact);
  const [refreshed] = await db
    .select()
    .from(schema.contacts)
    .where(eq(schema.contacts.id, contact.id));

  await db.insert(shopOrders).values({
    organizationId: orgId,
    number: `S-linked-${suffix}`,
    token: buyerToken,
    status: "paid",
    currency: "USD",
    subtotalCents: 500,
    totalCents: 500,
    contactId: contact.id,
  });

  const previous = process.env.SENTRELLO_BASE_URL;
  process.env.SENTRELLO_BASE_URL = "https://instance.example.test";
  const res = await app.request(`http://localhost/shop/orders/${buyerToken}`);
  process.env.SENTRELLO_BASE_URL = previous;

  const page = await res.text();
  expect(res.status).toBe(200);
  expect(refreshed?.portalToken).toBeTruthy();
  expect(page).not.toContain(String(refreshed?.portalToken));
  expect(page).not.toContain("everything you have with us");
});

test("a name with markup in it does not become markup", async () => {
  const nasty = await product('Chair <script>alert("x")</script>', 5000);
  const res = await app.request(`http://localhost/shop/${nasty.slug}`);
  const page = await res.text();
  // The shop's own admin is trusted, but a product name still ends up on a
  // page a stranger loads, and one day it will be pasted from somewhere else.
  expect(page).not.toContain('<script>alert("x")</script>');
  expect(page).toContain("&lt;script&gt;");
});

test("the shop's own pages can use its own API without an allow-list", async () => {
  // A new shop has listed nothing, and its hosted storefront still has to
  // work: the browser sends an Origin header on a write even when it is the
  // same site, and refusing it would break the shop out of the box.
  const item = await product("Same-origin candle", 900);

  const res = await app.request(
    "http://localhost/api/shop/storefront/checkout",
    {
      method: "POST",
      headers: {
        origin: "http://localhost",
        "content-type": "application/json",
      },
      body: JSON.stringify({ variantId: item.variantId, quantity: 1 }),
    },
  );
  expect(res.status).toBe(201);

  // Somewhere else still gets nothing.
  const stranger = await app.request(
    "http://localhost/api/shop/storefront/checkout",
    {
      method: "POST",
      headers: {
        origin: "https://not-ours.example",
        "content-type": "application/json",
      },
      body: JSON.stringify({ variantId: item.variantId, quantity: 1 }),
    },
  );
  expect(stranger.status).toBe(404);
});

test("a product bought elsewhere offers the link, not a basket button", async () => {
  // The button would be refused by the basket, and a refusal is a worse answer
  // than sending somebody to the place that does take the money.
  const created = await app.request("http://localhost/api/shop/products", {
    method: "POST",
    headers,
    body: JSON.stringify({
      name: "Paid for elsewhere",
      priceCents: 4900,
      kind: "service",
      externalCheckoutUrl: "https://sentrello.com/buy",
    }),
  });
  const { product } = (await created.json()) as {
    product: { id: string; slug: string };
  };
  await app.request(`http://localhost/api/shop/products/${product.id}`, {
    method: "PATCH",
    headers,
    body: JSON.stringify({ status: "published" }),
  });

  const page = await app.request(`http://localhost/shop/${product.slug}`);
  expect(page.status).toBe(200);
  const html = await page.text();
  expect(html).toContain("https://sentrello.com/buy");
  expect(html).toContain("Buy it there");
  expect(html).not.toContain("Add to cart");
});

/**
 * And the limit covers the whole storefront, not the file it was written in.
 *
 * It lived privately in `storefront-api.ts`, which holds browsing and the
 * basket. The public payment step and the receipt lookup are in
 * `orders-api.ts` — a sibling file on the same unauthenticated surface — and
 * had no limit at all, so a flood simply used the other door. Taking a
 * payment is the most expensive thing an unauthenticated caller can ask of
 * an instance: it writes an order and then calls the processor.
 *
 * Asked of both doors with a token that is not real, because what is being
 * checked is the refusal rather than the payment. A 404 means the route was
 * reached and the token was not found; a 429 means the caller was cut off,
 * which is the point.
 */
test("the limit reaches the payment route and the receipt route too", async () => {
  resetRateLimits();

  const hammer = async (path: string, method: "GET" | "POST") => {
    let refused = 0;
    for (let i = 0; i < 45; i += 1) {
      const res = await app.request(`http://localhost${path}`, {
        method,
        headers: { "content-type": "application/json" },
        body: method === "POST" ? JSON.stringify({}) : undefined,
      });
      if (res.status === 429) refused += 1;
    }
    return refused;
  };

  expect(
    await hammer("/api/shop/storefront/checkout/not-a-token/pay", "POST"),
  ).toBeGreaterThan(0);
  resetRateLimits();
  expect(
    await hammer("/api/shop/storefront/orders/not-a-token", "GET"),
  ).toBeGreaterThan(0);

  resetRateLimits();
});

test("the storefront's write limit cannot be shaken off with a forged header", async () => {
  // Two bugs met here. The guard read `!rateLimit(...)`, negating an object
  // that is always truthy, so it never fired at all. And it keyed on
  // `x-forwarded-for`, which nginx sets with `$proxy_add_x_forwarded_for` —
  // that *appends* the real address to whatever the client sent, so the value
  // begins with text the caller chose and a fresh one each request meant a
  // fresh bucket each request. Either alone leaves a public storefront open to
  // a scripted flood of checkouts.
  // The limiter's state is one map for the whole process, so a flood in a test
  // is a flood every later test shares. Cleared on both sides rather than one:
  // this test must not inherit somebody else's hits either, or its own count
  // means nothing.
  resetRateLimits();

  const flood = async (header: (i: number) => Record<string, string>) => {
    let refused = 0;
    for (let i = 0; i < 45; i += 1) {
      const res = await app.request(
        "http://localhost/api/shop/storefront/checkout",
        {
          method: "POST",
          headers: { "content-type": "application/json", ...header(i) },
          body: JSON.stringify({ country: "US" }),
        },
      );
      if (res.status === 429) refused += 1;
    }
    return refused;
  };

  // A caller changing the header it controls on every single request is still
  // one caller, and must still be cut off.
  const forged = await flood((i) => ({ "x-forwarded-for": `198.51.100.${i}` }));
  expect(forged).toBeGreaterThan(0);

  resetRateLimits();
});

/**
 * Where a buyer is sent back to after paying.
 *
 * The defect this is about shipped: the card went through, the order was
 * marked paid, and the last thing the customer saw was a login page, because
 * the address handed to the processor was the application rather than the
 * storefront. Everything worked except the only part they judge it by.
 *
 * The check on it used to read this file for the strings it contains, which
 * cannot fail for a wrong answer — only for a rewrite. Now it asks the rule.
 */
test("a buyer paying on our own pages comes back to the storefront", () => {
  const base = "https://acme.example";

  // Our pages, so the storefront's own prefix.
  expect(storefrontPages(base, base, true)).toBe(`${base}/shop`);
});

test("a shop with its own website is sent back to its own website", () => {
  const base = "https://acme.example";
  const theirs = "https://shop.acme.example";

  // Adding /shop to somebody else's site invents a page that does not exist.
  expect(storefrontPages(theirs, base, true)).toBe(theirs);
  expect(storefrontPages(theirs, base, false)).toBe(theirs);
});

/**
 * And the prefix is not added when we are not serving the pages.
 *
 * A business that turned the hosted storefront off has built its own, and the
 * instance answering `/shop` is then not something a buyer should be sent to.
 */
test("no hosted storefront means no prefix", () => {
  const base = "https://acme.example";
  expect(storefrontPages(base, base, false)).toBe(base);
});

/**
 * The shop looks like a shop, in either colour scheme.
 *
 * Three things that no API test can see and that a business would never
 * report, because a business does not visit its own storefront in dark mode
 * to check the buy button is visible — it finds out when nobody orders.
 *
 * Asserted against the stylesheet the page actually serves, which is the
 * thing that shipped wrong: every rule below was written and then scoped or
 * hard-coded so that it did not apply where it mattered.
 */
test("the storefront styles its links, its button and a product with no picture", async () => {
  const res = await app.request("http://localhost/shop");
  expect(res.status).toBe(200);
  const page = await res.text();

  /*
    Links everywhere, not only in the header.

    `header a { color: inherit }` left every product name and price in the
    browser's own link colour — blue and underlined on the near-black a
    dark-mode browser paints, which is what an unstyled page looks like.
  */
  /*
    Anchored to the start of a line, because the rule this replaced was
    `header a { color: inherit }` — and a pattern allowing anything before the
    `a` matches that too. Reverting the fix left this assertion green, which
    is the whole reason to check that a test can fail.
  */
  expect(page).toMatch(/^a \{[^}]*color: inherit/m);

  /*
    A buy button visible on either background.

    It was #1a1a1a on white text: fine on paper, nearly invisible on a dark
    page — and it is the one control the whole storefront exists to offer.
  */
  expect(page).toMatch(/button[^{]*\{[^}]*background: CanvasText/);
  expect(page).not.toMatch(/button[^{]*\{[^}]*background: #1a1a1a/);

  // And half a page held empty reads as a picture that failed to load.
  expect(page).toContain(":not(:has(.hero img))");
});

/**
 * A basket that has gone says so, in the shape the storefront is parsing.
 *
 * Found by James adding ten candles on a real browser: he was told "The shop
 * could not be reached". The shop was fine. His browser had a basket token from
 * earlier, the basket no longer existed, and `c.notFound()` answers in **plain
 * text** while every other reply on this API is JSON — so the page's
 * `res.json()` threw, its body was empty, and it fell back to the sentence it
 * keeps for a shop that is actually down.
 *
 * Two failures, and the second is the one that matters: a customer whose basket
 * expired was told the business was broken. Baskets expire for ordinary
 * reasons — paid for, cleaned up, a browser that kept a token for a week — and
 * the answer is to start a new one, not to stop.
 */
test("a basket that no longer exists answers in JSON and says which problem it is", async () => {
  const res = await app.request(
    "http://localhost/api/shop/storefront/checkout/gone_last_week/lines",
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ variantId: "whatever", quantity: 1 }),
    },
  );

  expect(res.status).toBe(404);
  // JSON, because everything else on this API is, and a caller reading
  // `body.error` should not have to guess which replies are the exception.
  expect(res.headers.get("content-type")).toContain("json");

  const body = (await res.json()) as { error: string; basketGone: boolean };
  expect(body.error).toContain("cart");
  // Flagged rather than matched on wording: the storefront starts a fresh
  // basket when it sees this, and it should not be doing that by reading
  // English.
  expect(body.basketGone).toBe(true);
});

/**
 * Where a customer lands after paying, when the instance answers on more than
 * one address.
 *
 * James bought something from the hosted shop and was taken to the
 * application's dashboard. Not a thank-you page, not his order — the admin
 * dashboard of the business he had just bought from.
 *
 * The cause is a single string equality. `/shop` was prefixed only when the
 * address the buyer came from matched `SENTRELLO_BASE_URL` exactly, and an
 * instance is routinely reachable at more than one: a configured public
 * address and whatever host the request actually arrived on. They differ behind
 * a proxy and they differ in development. When they differ, the success URL
 * becomes `/orders/<token>` — which is not a shop route, so the application's
 * catch-all serves the app, and the app sends an unknown path to the dashboard.
 *
 * The customer has paid at this point. It is the last screen they see.
 */
test("a buyer is sent to their order whichever of our addresses they came from", () => {
  const configured = "https://shop.example";
  const arrivedOn = "http://localhost:3000";
  const ours = [configured, arrivedOn];

  // The address in the configuration.
  expect(storefrontPages(configured, ours, true)).toBe(`${configured}/shop`);
  // And the one the request actually came in on, which used to be treated as
  // a stranger's website.
  expect(storefrontPages(arrivedOn, ours, true)).toBe(`${arrivedOn}/shop`);

  // Somebody else's storefront still gets no invented path.
  const theirs = "https://acme.example";
  expect(storefrontPages(theirs, ours, true)).toBe(theirs);
  // And a business that turned the hosted shop off keeps its own pages.
  expect(storefrontPages(configured, ours, false)).toBe(configured);
});

/**
 * A buyer goes back only to a site the shop listed, or to our own address.
 *
 * The checkout keeps the Origin that opened it, and the address it arrived on
 * counted as ours; with `Host: evil.example` and an Origin to match, a paid
 * buyer was handed to evil.example by the processor.
 */
test("a checkout begun on a Host we never configured returns to our own address", () => {
  const previous = process.env.SENTRELLO_BASE_URL;
  process.env.SENTRELLO_BASE_URL = "https://shop.example";
  try {
    expect(returnAddress("http://evil.example", [])).toBe(
      "https://shop.example",
    );
    expect(returnAddress("http://evil.example", ["acme.example"])).toBe(
      "https://shop.example",
    );
    expect(returnAddress(null, [])).toBe("https://shop.example");
    // A site the shop listed keeps its own pages.
    expect(returnAddress("https://acme.example", ["acme.example"])).toBe(
      "https://acme.example",
    );
    // And our own, at the configured address, gets the hosted shop.
    expect(
      storefrontPages(
        returnAddress("https://shop.example", []),
        "https://shop.example",
        true,
      ),
    ).toBe("https://shop.example/shop");
  } finally {
    if (previous === undefined)
      Reflect.deleteProperty(process.env, "SENTRELLO_BASE_URL");
    else process.env.SENTRELLO_BASE_URL = previous;
  }
});

/**
 * A 404 from the storefront still says who may read it.
 *
 * Without the header a browser reports the 404 as "blocked by CORS policy", so
 * a site asking for a product whose slug has a typo in it is told its domain is
 * not allowed — a different problem, with a different fix, and a long afternoon
 * between them. Met the first time the embed was tried from another origin.
 */
test("a product that is not there is a 404 the browser can read", async () => {
  // Same origin as the instance, which is the case that is allowed without a
  // shop having listed anything.
  const res = await app.request(
    "http://localhost/api/shop/storefront/products/no-such-thing",
    { headers: { origin: "http://localhost" } },
  );

  expect(res.status).toBe(404);
  expect(res.headers.get("access-control-allow-origin")).toBe(
    "http://localhost",
  );
  // And in the shape every other answer on this API takes, so a storefront
  // reading body.error gets a sentence rather than an exception.
  expect(((await res.json()) as { error: string }).error).toContain("product");
});

/** What the page offers a search engine, for the two tests that read it. */
async function describedAs(slug: string): Promise<string> {
  const page = await (
    await app.request(`http://localhost/shop/${slug}`)
  ).text();
  const found = page.match(/<meta name="description" content="([^"]*)">/);
  expect(found).not.toBeNull();
  return found?.[1] ?? "";
}

/**
 * A storefront reachable on two addresses has to say which one it is.
 *
 * An instance serves the shop on its own hostname and, when a business points a
 * domain at it, on that too. Both answer every product page, and a page that
 * carries no canonical leaves a search engine to pick — which it does by
 * treating them as two pages and ranking neither properly. This is the fault the
 * documentation site had until 1.12.1; nobody had asked it of the half with
 * money on it.
 *
 * Asked of the response, with the Host header a reader would send, because the
 * whole point is the address the reader used rather than the one nginx did.
 */
test("a storefront page names the address the reader asked for", async () => {
  const kettle = await product("Brass kettle", 4800);

  const listing = await app.request("http://books.example.test/shop");
  expect(await listing.text()).toContain(
    '<link rel="canonical" href="http://books.example.test/shop">',
  );

  const page = await app.request(
    `http://books.example.test/shop/${kettle.slug}`,
  );
  expect(await page.text()).toContain(
    `<link rel="canonical" href="http://books.example.test/shop/${kettle.slug}">`,
  );

  /*
   * And the same page on the instance's own hostname names that instead. A
   * canonical built from a stored setting, or from the host nginx used, would
   * give both of these the same answer and one of them would be a lie.
   */
  const elsewhere = await app.request(
    `http://shop.example.test/shop/${kettle.slug}`,
  );
  expect(await elsewhere.text()).toContain(
    `<link rel="canonical" href="http://shop.example.test/shop/${kettle.slug}">`,
  );
});

/**
 * What a search result shows, from the field named for it.
 *
 * `seoTitle` and `seoDescription` have been stored on every product, editable in
 * the admin screen and served to the headless API since the module shipped. The
 * hosted storefront read neither — so a shop that filled them in got exactly
 * what a shop that had not, and the column comment saying "what a search engine
 * and a shared link show" was describing nothing.
 */
test("a product page shows the words the shop wrote for a search engine", async () => {
  const soap = await product("Olive soap", 650);
  await app.request(`http://localhost/api/shop/products/${soap.id}`, {
    method: "PATCH",
    headers,
    body: JSON.stringify({
      seoTitle: "Olive soap, cured for nine months",
      seoDescription: "Cold-pressed, unscented, and cut by hand in Vermont.",
    }),
  });

  const page = await (
    await app.request(`http://localhost/shop/${soap.slug}`)
  ).text();
  expect(page).toContain("<title>Olive soap, cured for nine months</title>");
  expect(page).toContain(
    '<meta name="description" content="Cold-pressed, unscented, and cut by hand in Vermont.">',
  );
});

/**
 * A product with no words of its own still says something.
 *
 * The fallback matters more than the field: most products will never have an
 * `seoDescription`, and an empty search result is the thing this is for. The
 * product's own description is prose with markup in it, so it arrives flattened
 * and cut at a word boundary.
 */
test("a description falls back to the product's own prose, flattened", async () => {
  const chair = await product("Windsor chair", 24000);
  const long = `<p>Ash and elm, steam-bent.</p>  <p>${"Turned on a pole lathe in the old way. ".repeat(6)}</p>`;
  await app.request(`http://localhost/api/shop/products/${chair.id}`, {
    method: "PATCH",
    headers,
    body: JSON.stringify({ description: long }),
  });

  const said = await describedAs(chair.slug);
  // No markup, and no run of whitespace where a tag used to be.
  expect(said).not.toContain("<p>");
  expect(said).not.toContain("  ");
  expect(said.startsWith("Ash and elm, steam-bent.")).toBe(true);
  expect(said.length).toBeLessThanOrEqual(156);
});

/**
 * And the cut lands on a space, not inside a word.
 *
 * Asserted against the source rather than against a character count, because a
 * count passes on a naive `slice` — both are 155 characters and only one of them
 * ends on a word. The description here is plain prose with single spaces, so the
 * flattened text is the source and the invariant can be read straight off it:
 * whatever was kept is a prefix, and the character after it is a space.
 *
 * Written the other way first, with a long word straddling the boundary, and it
 * could not fail: only three letters of that word fell inside the window, so
 * "unmist" was absent either way. A guard that cannot fail is worse than none.
 */
test("a description is cut between words", async () => {
  const chair = await product("Ladderback chair", 19000);
  const prose = `Ash and elm, steam-bent and pegged. ${"Turned on a pole lathe, finished with wax. ".repeat(5)}Sold by the maker.`;
  await app.request(`http://localhost/api/shop/products/${chair.id}`, {
    method: "PATCH",
    headers,
    body: JSON.stringify({ description: prose }),
  });

  const said = await describedAs(chair.slug);
  expect(said.endsWith("\u2026")).toBe(true);
  const kept = said.slice(0, -1);
  expect(prose.startsWith(kept)).toBe(true);
  // The whole point: the next character in the shop's own words is a space, so
  // nothing was cut in half.
  expect(prose[kept.length]).toBe(" ");
});

/**
 * The catalogue, as a map a crawler can read.
 *
 * robots.txt advertises `/shop` the moment a storefront is on, and before this
 * there was no sitemap behind the invitation: a crawler found whatever the
 * listing page happened to link and nothing else.
 */
test("the sitemap lists published products, absolutely", async () => {
  const sold = await product("Linen apron", 3600);
  const draft = await product("Unfinished thing", 100, false);

  const res = await app.request("http://books.example.test/shop/sitemap.xml");
  expect(res.status).toBe(200);
  expect(res.headers.get("content-type")).toContain("xml");
  const xml = await res.text();

  expect(xml).toContain("<loc>http://books.example.test/shop</loc>");
  expect(xml).toContain(
    `<loc>http://books.example.test/shop/${sold.slug}</loc>`,
  );
  // A draft is not for sale, so it is not in the map — the listing page already
  // leaves it out and the two must agree.
  expect(xml).not.toContain(draft.slug);
  // Nothing shut is advertised either: the cart and an order page are disallowed
  // in robots.txt, and a sitemap that names them undoes that.
  expect(xml).not.toContain("/shop/cart");
  expect(xml).not.toContain("/shop/orders");
  expect(xml).toMatch(/<lastmod>\d{4}-\d{2}-\d{2}<\/lastmod>/);
});

/**
 * And the shop declares which of its own pages stay shut.
 *
 * Not a test of the registry — Core owns that — but of what this module tells
 * it. `/shop/orders/<token>` carries a name, a delivery address, what was
 * ordered and any download links, and a prefix cannot tell it from a product
 * page.
 */
test("robots.txt shuts the cart and the order pages inside the shop", async () => {
  const { robotsTxt } = await import("@sentrello/module-sdk");
  const txt = await robotsTxt("https://books.example.test");

  expect(txt).toContain("Allow: /shop");
  expect(txt).toContain("Disallow: /shop/cart");
  expect(txt).toContain("Disallow: /shop/orders");
  expect(txt).toContain("Sitemap: https://books.example.test/shop/sitemap.xml");
});

/**
 * The alt text a shop wrote, on both pages that show the photograph.
 *
 * The product page has honoured it since the module shipped and the listing
 * never carried it at all — so a shop that described every picture got the
 * description on one page and the product's name on the other. Half a question
 * answered, which is the harder kind to notice: both pages had an alt attribute
 * and only one of them was the shop's own words.
 */
test("a picture's own description reaches the listing as well", async () => {
  const kettle = await product("Copper kettle", 5400);
  await db.insert(shopMedia).values({
    organizationId: orgId,
    productId: kettle.id,
    path: "kettle.jpg",
    alt: "A copper kettle on a trivet, seen from the side",
  });

  const listing = await (await app.request("http://localhost/shop")).text();
  expect(listing).toContain(
    'alt="A copper kettle on a trivet, seen from the side"',
  );

  const page = await (
    await app.request(`http://localhost/shop/${kettle.slug}`)
  ).text();
  expect(page).toContain(
    'alt="A copper kettle on a trivet, seen from the side"',
  );
});

/**
 * And what a pasted link shows.
 *
 * The links module has unfurled a short link with a title, a description and a
 * picture since it shipped. The storefront — the page people actually paste into
 * a chat — had none of it, so a product someone shared showed a bare URL.
 *
 * Only on the pages that carry a canonical, which is the same set as the pages
 * worth sharing: the cart and an order page offer nothing.
 */
test("a shared product link carries a title, a description and a picture", async () => {
  const soap = await product("Tallow soap", 700);
  await db.insert(shopMedia).values({
    organizationId: orgId,
    productId: soap.id,
    path: "soap.jpg",
  });
  await app.request(`http://localhost/api/shop/products/${soap.id}`, {
    method: "PATCH",
    headers,
    body: JSON.stringify({ seoDescription: "Rendered, cut and wrapped here." }),
  });

  const page = await (
    await app.request(`http://books.example.test/shop/${soap.slug}`)
  ).text();
  expect(page).toContain('<meta property="og:title" content="Tallow soap');
  expect(page).toContain(
    '<meta property="og:description" content="Rendered, cut and wrapped here.">',
  );
  expect(page).toContain(
    `<meta property="og:url" content="http://books.example.test/shop/${soap.slug}">`,
  );
  // Absolute, because the reader of this tag is another server fetching it.
  expect(page).toMatch(
    /<meta property="og:image" content="http:\/\/books\.example\.test\/api\/shop\/media\/[^"]+">/,
  );
  expect(page).toContain(
    '<meta name="twitter:card" content="summary_large_image">',
  );

  // The cart has no canonical, so it offers nothing to unfurl either.
  const cart = await (
    await app.request("http://books.example.test/shop/cart")
  ).text();
  expect(cart).not.toContain("og:title");
  expect(cart).not.toContain('rel="canonical"');
});
