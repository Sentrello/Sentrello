import { expect, test } from "bun:test";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { sourceFiles, unreachableRoutes } from "@sentrello/module-sdk";

/**
 * Every admin route has something that calls it.
 *
 * The defect this catches has now been found by hand in four modules, and by
 * hand is how it stays found: a route is written, tested, and described in the
 * parity notes as **built**, and no screen ever calls it. The API test passes,
 * because the API is right. The feature does not exist, because a customer
 * cannot reach it.
 *
 * It is worse than an unbuilt feature, because the notes say it is done. The
 * Docs module's "Edit this page" was documented as "built — off by default"
 * and was off permanently, since no route accepted the setting it needs.
 * Booking's named schedules, its booking questions, its round robin, its
 * out-of-office and its calendar feeds were all built and all unreachable at
 * once.
 *
 * The matching lives in `@sentrello/module-sdk` because Core's own modules
 * have the same shape of hole and run the same test: a second copy is a copy
 * that gets the comparison subtly wrong in one repository only.
 */

/**
 * Routes nothing calls, and what does call them.
 *
 * Each of these is reached by something other than an admin screen — a
 * customer's browser, a payment provider, a calendar application. A route
 * added later with no screen belongs in `KNOWN_GAPS` or, better, gets the
 * screen; writing it here says something already calls it, and saying that
 * falsely is how a module comes back clean with a feature nobody can use.
 */
const CALLED_BY_SOMETHING_ELSE: Record<string, string> = {
  // Booking: the public page, the widget a customer's own site embeds, and
  // the feed a calendar application subscribes to.
  "/api/booking": "the public booking page posts it",
  "/api/booking/services": "the public booking page",
  "/api/booking/slots": "the public booking page",
  "/api/booking/private/:token": "a private link somebody was sent",
  "/api/booking/calendar/:token{.+\\.ics}": "a calendar application",
  // Newsletter: the signup form a customer embeds on their own site.
  "/api/embed/newsletter/:key": "an embedded signup form",
  /*
   * Newsletter: sending a transactional template — a receipt, a confirmation.
   *
   * Called by the business's own back end with a bearer key this instance
   * issued, or by another module in-process through `sendTransactional()`.
   * No screen of ours sends one and none should: the trigger is an order
   * shipping, not a person at a screen. The General settings screen, where
   * the key is made, shows the caller what to send.
   */
  "/api/newsletter/transactional": "the business's own back end, by issued key",
  /*
   * Links: the business's own back end, reporting what became of a click.
   *
   * No screen of ours calls these and none should. The whole value of the
   * module is following a person from the click to a signup to a sale, and only
   * the business's own server knows when the last two happened — so it tells
   * us, authenticated by a bearer token this instance issued rather than by a
   * session. A screen doing it would be a screen guessing.
   */
  "/api/links/track/lead": "the business's own back end",
  "/api/links/track/sale": "the business's own back end",
  /*
   * POS: the customer-facing screen on a counter, polling for its own till.
   *
   * No screen of ours calls it and none should. The caller is a second tablet
   * facing the customer, opened once at an address a manager minted and left
   * running — it has no session, no app shell and no navigation. The page it
   * polls from is served by this module too (`/pos/display/:token`), which is
   * the only thing that ever asks.
   */
  "/api/pos/display/:token": "the counter's customer-facing screen",
  /*
   * POS: the receipt printer, asking whether there is anything to print.
   *
   * No screen of ours calls it and none can. The caller is the printer itself,
   * at an address a manager typed into its own setup page, and it varies the verb
   * on that one address because that is the shape of the protocol it speaks: a
   * POST carrying its status, a GET for the job, a DELETE saying what came of it.
   *
   * Exercised end to end by `cloudprnt.test.ts`, which drives all three the way a
   * device does — which is the thing this sweep is really asking. A route with no
   * caller rots; a route with a harness does not.
   */
  "/api/pos/cloudprnt/:token": "the receipt printer, polling for work",
  /*
   * SEO: the business's own AI agent, holding a key this instance issued.
   *
   * One endpoint speaking the Model Context Protocol, which is what an agent
   * knows how to talk to. No screen of ours calls it and none should — the
   * caller is somebody's agent, not a person at a page. The Search settings
   * screen is where the key is made, revoked, and told whether it may spend,
   * and `reachable-ui.test.ts` in that module holds all four of those to the
   * screen.
   */
  "/api/seo/mcp": "the business's own AI agent, by issued key",
  /*
   * Shop: a customer's own account, which no screen of ours opens.
   *
   * These are called by the shop's own website. A member of staff has their own
   * screens for the parts they are allowed to do, and deliberately cannot set a
   * customer's password or sign in as one.
   */
  "/api/shop/account": "the shop's own website",
  "/api/shop/account/sign-up": "the shop's own website",
  "/api/shop/account/sign-in": "the shop's own website",
  "/api/shop/account/sign-out": "the shop's own website",
  "/api/shop/account/orders": "the shop's own website",
  "/api/shop/account/subscriptions": "the shop's own website",
  "/api/shop/account/subscriptions/:id": "the shop's own website",
  "/api/shop/account/confirm/:token": "the link in the confirmation email",
  /*
   * No entry for the preflight these sit behind, and none for the other three.
   *
   * `app.options("/api/shop/account/*")` and its counterparts under
   * `/api/booking`, `/api/embed/newsletter` and `/api/shop/storefront` are in
   * no sweep at all: the scan reads GET, POST, PUT, PATCH and DELETE, and a
   * preflight is not a feature anybody reaches — it is the browser asking
   * whether it may send the request underneath. Excusing one here read as
   * though OPTIONS were swept and merely forgiven. It was never looked at.
   */
  // Shop: the storefront is the shopper's browser, not an admin's.
  "/api/shop/storefront/shop": "the storefront",
  "/api/shop/storefront/products": "the storefront",
  "/api/shop/storefront/products/:slug": "the storefront",
  "/api/shop/storefront/checkout": "the storefront",
  "/api/shop/storefront/checkout/:token": "the storefront",
  "/api/shop/storefront/checkout/:token/code": "the storefront",
  "/api/shop/storefront/checkout/:token/lines": "the storefront",
  "/api/shop/storefront/checkout/:token/pay": "the storefront",
  "/api/shop/storefront/orders/:token": "the buyer, after paying",
  "/api/shop/download/:token": "the buyer, from the link in their email",
  "/api/shop/logo/:file":
    "an <img> on the storefront and in shop settings, from the logoUrl the server hands out",
  /*
   * POS: the receipt somebody was handed, read from the code on it.
   *
   * No screen of ours opens this and none should. The caller is a customer's
   * phone camera, following an address the till put on screen or printed on the
   * paper — which is the whole point of it, and the reason it takes a 24-byte
   * token instead of a session.
   */
  "/api/pos/r/:token": "the customer, from the code on their receipt",
  // The browser, as a CSS background on the floor plan — `url(/api/pos/floors/
  // ${floor.id}/background)` in ui/src/room.tsx. A picture is fetched by the
  // page rather than asked for by a screen, so there is no `api()` call for
  // this sweep to find. Verifiable: delete that url() and the plan loses its
  // background.
  "/api/pos/floors/:id/background": "the floor plan, as a CSS background",
  // Shop settings answer PATCH and PUT to the same handler. The screen sends
  // PATCH, which is the honest verb — the handler merges into what is stored —
  // and PUT stays because it is what shipped and a customer's own script may
  // be calling it. Only PATCH has a screen, on purpose.
  "PUT /api/shop/settings": "kept for scripts written against the old verb",

  // The three `pro-*` packages: the page a customer opens, a tracking
  // key on somebody's own site, a provider's redirect, an outside system.
  /*
   * True, and checked by reading the caller rather than by believing the line.
   * `packages/pro-projects/src/time.ts`, in the `POST /api/projects/:id/invoice`
   * handler: it posts the invoice to the Invoicing module, reads the lines back,
   * and posts here once per line with the hours that became it.
   *
   * This line has been wrong twice. It was first written about a caller that
   * did not exist at all, and then kept when the invoice route marked the hours
   * by writing the column itself — so the route it excused still had no caller,
   * and there were two implementations of marking an hour billed that disagreed
   * about an hour already on an invoice. An excuse written in good faith reads
   * exactly like a fact. Before adding a line here, open the caller.
   */
  "POST /api/projects/time/invoiced":
    "POST /api/projects/:id/invoice, once per line, in pro-projects/src/time.ts",
  // Conversion tracking: the customer's own website posts these with the
  // tracking key, the way any analytics API is called. There is no screen
  // because there is no person — a checkout page reports its own sale.
  "POST /api/links/track/lead": "the customer's site, with its tracking key",
  "POST /api/links/track/sale": "the customer's site, with its tracking key",
  // The page a visitor lands on, server-rendered rather than fetched.
  "GET /p/:token": "the page a customer opens; server-rendered HTML",
  // A webhook-triggered automation's own address. The caller is whatever
  // outside system the business gave it to; the editor shows the URL when
  // the trigger is a webhook, and the secret in it is the credential.
  "POST /api/workflows/hooks/:id/:secret":
    "the outside system the business gave the address to",
  /*
   * Where a mailbox provider sends somebody back after they authorise. The
   * browser follows a redirect to it rather than a screen fetching it, so
   * there is no call to find — the screen sends them to the provider and the
   * provider sends them here.
   */
  "GET /api/mailbox/callback/:provider":
    "the provider's own redirect, once somebody has authorised",
};

/**
 * Nothing is unreachable in any module.
 *
 * Ten routes were on 2026-09-05. Eight got the screen they were missing; two
 * were the older per-product options routes, superseded by product types and
 * attributes writing the same tables, and were deleted rather than given a
 * second editor that would let a shop build options two incompatible ways.
 *
 * Six more appeared on 2026-09-07, when this comparison started reading the
 * HTTP method as well as the path — until then a screen that fetched a path
 * made every other verb on it look reached. All six were a delete or an edit:
 * a campaign could be cancelled and never removed, a keyword could be stopped
 * and never taken off the list, a category could not be renamed, a sale could
 * not be switched off without losing its redemptions, and a variant generated
 * by mistake stayed for ever. The seventh was worse than unreachable — the
 * shop settings screen sent PATCH to a route registered only as PUT, so its
 * save button answered 404 for every shop that has run this module.
 *
 * Asserted as empty, so the next one fails this test on the day it is written
 * rather than being noticed a release later.
 */
const KNOWN_GAPS: Record<string, string[]> = {};

const packages = join(import.meta.dir, "..", "modules");

const modules = readdirSync(packages).filter((name) => {
  try {
    return readdirSync(join(packages, name)).includes("src");
  } catch {
    return false;
  }
});

test.each(modules)("%s: every admin route has a caller", (name) => {
  let screenFiles: string[];
  try {
    screenFiles = sourceFiles(join(packages, name, "ui", "src"), [
      ".ts",
      ".tsx",
    ]);
  } catch {
    // A module with no bundle has no screens to check against.
    return;
  }
  /*
   * The shell's screens as well, for the `pro-*` packages only. They add
   * fields to the shell's own pages rather than pages of their own — a
   * recurring schedule on the invoice page, a bank feed on the accounting
   * one — so a route of theirs with no caller in its own package is not yet a
   * route nobody calls.
   */
  if (name.startsWith("pro-")) {
    screenFiles = [
      ...screenFiles,
      ...sourceFiles(join(packages, "../../apps/web/src"), [".ts", ".tsx"]),
    ];
  }

  const unreachable = unreachableRoutes({
    routeFiles: sourceFiles(join(packages, name, "src"), [".ts"]),
    screenFiles,
    calledByOther: CALLED_BY_SOMETHING_ELSE,
  });

  expect(unreachable).toEqual(KNOWN_GAPS[name] ?? []);
});
