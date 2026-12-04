import { expect, test } from "bun:test";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { registerForTest } from "@sentrello/module-sdk";
import { MODULES } from "./modules";
import { PUBLIC_BY_DESIGN } from "./public-routes";

/**
 * A module put away under Modules is shut, not merely hidden.
 *
 * `putAway` in `@sentrello/db/modules` says what that means, at length: it closes
 * the doors a *stranger* comes through — a storefront that takes an order, a
 * booking page that takes an appointment, a signup form that takes an address —
 * and it must never close a link somebody has already been sent. The published
 * page says the same thing to customers: "A shop switched off stops selling …
 * otherwise the orders keep arriving somewhere you can no longer see."
 *
 * Three modules called it. On 5 October 2026 three doors that should have did not:
 * the shop's own *pay* route, which used the resolver that keeps a receipt
 * opening, so a buyer holding a checkout token was charged after the owner
 * switched the module off; the shop's customer sign-up, which wrote a customer and
 * a CRM contact into a business that had just hidden the section; and the
 * documents drop-off point, which accepted anonymous files onto the disk of a
 * module nobody could see any more.
 *
 * **Read per file rather than per route**, which is the honest granularity of a
 * text sweep and was enough for all three: every one of those handlers lived in a
 * file that had never heard of `putAway`. A file that calls it has somebody who
 * thought about the question; a public write in a file that does not has nobody.
 *
 * The exceptions are written down with their reason, which is the point — a
 * reviewer argues with the entry instead of rediscovering the route.
 */

/** Public writes that belong to the customer rather than to the business. */
const THEIRS_NOT_THE_SHOP = new Set([
  /*
   * Managing a booking that already exists, by the token it was mailed with.
   * Cancelling or moving an appointment after the diary is put away is exactly
   * the link `putAway` must never close — and a 404 to somebody trying to cancel
   * is how a business ends up with a no-show it was told about.
   */
  "POST /booking/manage/:token/cancel",
  "POST /booking/manage/:token/reschedule",
  /*
   * The newsletter's own footer, every one of them: confirming, leaving, saying
   * why, and asking what is held. Answering 404 to an unsubscribe link is both
   * rude and, in three of our four markets, unlawful.
   */
  "POST /newsletter/confirm/:token",
  "POST /newsletter/unsubscribe/:token",
  "POST /newsletter/unsubscribe/:token/reason",
  "POST /newsletter/privacy/:token",
  "POST /newsletter/privacy/confirm/:token",
  /*
   * A password typed to open a file somebody was already sent. The share page is
   * a read of one known file; only the drop-off point is new work.
   */
  "POST /documents/shared/:token",
  /*
   * A subscriber's own pause, resume and cancel, and the shop account's
   * equivalent. Taking away somebody's ability to stop paying is the worst
   * possible thing to close.
   */
  "POST /portal/:token/subscriptions/:id",
  "POST /api/shop/account/subscriptions/:id",
  /*
   * Signing in and out of an account somebody already holds, so they can still
   * read their own orders. Signing *up* is intake and is not here.
   */
  "POST /api/shop/account/sign-in",
  "POST /api/shop/account/sign-out",
  // Confirming an account somebody already made: the link in their inbox.
  "POST /api/shop/account/confirm/:token",
  /*
   * A short link being followed, and a conversion reported against one already
   * sent out. Following a link is a read of something issued; the write is the
   * statistic beside it.
   */
  "POST /l/:key",
  "POST /:key",
  /*
   * A provider reporting a bounce. A robot at the mail host, delivering news
   * about mail the business already sent; refusing it loses the news.
   */
  "POST /newsletter/bounces/webhook",
  /*
   * A till's printer polling for work it has already been given, on a device the
   * business owns rather than a stranger's browser.
   */
  "POST /api/pos/cloudprnt/:token",
  "DELETE /api/pos/cloudprnt/:token",
]);

/** Every `.ts` under a module's `src`, excluding tests. */
function sources(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    if (name === "node_modules" || name === "dist") continue;
    const path = join(dir, name);
    if (statSync(path).isDirectory()) sources(path, out);
    else if (name.endsWith(".ts") && !name.includes(".test.")) out.push(path);
  }
  return out;
}

test("a public write lives in a file that knows about putAway", () => {
  const packages = join(import.meta.dir, "..", "modules");
  const unasked: string[] = [];
  const checkedKeys = new Set<string>();

  for (const [name, mod] of Object.entries(MODULES)) {
    const app = registerForTest(mod) as unknown as {
      routes?: { method: string; path: string }[];
    };

    const writes = (app.routes ?? []).filter(
      (r) =>
        ["POST", "PUT", "PATCH", "DELETE"].includes(r.method) &&
        PUBLIC_BY_DESIGN.has(`${r.method} ${r.path}`) &&
        !THEIRS_NOT_THE_SHOP.has(`${r.method} ${r.path}`),
    );
    for (const route of writes) {
      checkedKeys.add(`${route.method} ${route.path}`);
    }
    if (writes.length === 0) continue;

    /*
     * Which files this module's routes live in is not readable from the table, so
     * the module is the unit: if it takes a public write that is not somebody's
     * own link, something in it has to have asked the question.
     */
    const dir = join(packages, `mod-${name}`, "src");
    const asks = sources(dir).some((file) =>
      /\bputAway\s*\(/.test(readFileSync(file, "utf8")),
    );
    if (!asks) {
      unasked.push(
        `${name}: takes ${[
          ...new Set(writes.map((r) => `${r.method} ${r.path}`)),
        ].join(", ")} and nothing in it calls putAway`,
      );
    }
  }

  // So a sweep that matched no public writes cannot pass as a clean one.
  expect(checkedKeys.size).toBeGreaterThan(5);
  expect(unasked).toEqual([]);
});
