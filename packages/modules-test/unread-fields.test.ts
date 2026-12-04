import { expect, test } from "bun:test";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { sourceFiles, unreadFields } from "@sentrello/module-sdk";

/**
 * Every field a module accepts can be set from one of its screens.
 *
 * The route sweeps beside this one ask whether a route is reached, and both are
 * green on a route whose fields nobody can set — a route is reached by whichever
 * single field its screen does send. Project Management's customer link, the
 * connection that module exists for, was unreachable for its whole life behind
 * a `PATCH` the status dropdown called every day.
 *
 * Asserted exactly, so it is a ratchet both ways: a new unreachable field fails
 * on the day it is written, and fixing one without deleting its line fails just
 * as loudly.
 */
const root = join(import.meta.dir, "..", "modules");

/** Names that are noise: handlers\' locals and words every file contains. */
const IGNORE = ["id", "name", "type", "status", "kind", "label", "value"];

/**
 * Written by something that is not one of our screens, and by what.
 *
 * **Find the caller before adding a line here.** Pro\'s route-level list carried
 * one route excused as "the module that raises the invoice" for months — a
 * plausible sentence about a caller that did not exist, which hid the fact that
 * billable hours could not be invoiced at all.
 */
const WRITTEN_ELSEWHERE: Record<string, string> = {
  /*
   * Everything the Links tracking endpoints accept.
   *
   * `POST /api/links/track/lead` and `.../sale` are called by the business's
   * own back end, not by any screen here — it is the only thing that knows a
   * visitor signed up or paid. So every field on them is set somewhere this
   * sweep cannot see, by design, and the snippet on the settings screen shows
   * the caller exactly what to send.
   */
  clickId: "the business's own back end, reporting a signup or a sale",
  eventId: "the business's own back end, reporting a signup or a sale",
  eventName: "the business's own back end, reporting a signup or a sale",
  customerId: "the business's own back end, reporting a signup or a sale",
  contactId: "the business's own back end, reporting a signup or a sale",
  email: "the business's own back end, reporting a signup or a sale",
  amountCents: "the business's own back end, reporting a sale",
  currency: "the business's own back end, reporting a sale",
  metadata: "the business's own back end, reporting a signup or a sale",

  /*
   * The transactional send, posted by the business's own back end.
   *
   * `POST /api/newsletter/transactional` is authenticated by a key rather
   * than a session — an order system sending a receipt, another module
   * confirming a booking. No screen of ours sends it, by design; the
   * newsletter's General settings screen, where the key is made, shows the
   * caller what to send.
   */
  to: "the business's own back end, sending a transactional template",
  from: "the business's own back end, sending a transactional template",

  /*
   * The shopper's own choice at checkout, sent by the storefront's script.
   *
   * That script lives in `storefront-pages.ts` as an embedded string, which the
   * sweep skips because the file parses no request body of its own — so the
   * field looks unreachable and is sent every time somebody picks a delivery
   * option. Verified by reading the line that sends it, not assumed.
   */
  shippingRateId:
    "the storefront's checkout script, when a shopper picks a delivery option",

  /*
   * Standing by a country the connection disagrees with.
   *
   * The same embedded script, and the same reason the sweep cannot see it: the
   * "That is where I am" button next to the country dropdown, drawn only when
   * the two items of evidence for a digital sale name different countries.
   * Verified by reading the line that sends it.
   */
  confirmPlace:
    "the storefront's checkout script, when a shopper stands by the country they chose",

  /*
   * Which shape of payment a website is asking for.
   *
   * Sent by the site that is checking out, not by any screen of ours, and it
   * belongs there: only the site knows whether it can host the processor's card
   * fields — whether it has loaded the script and has somewhere to put them. A
   * setting on our side would be a promise about a page we do not control, and
   * a shop that switched it on would find out at a customer's checkout.
   *
   * Verified by reading the caller: `checkout.js` on the demo storefront sends
   * it, and the shop's own cart page sends it too.
   */
  inPage: "the website checking out, when it can show the card fields itself",

  /*
   * A customer's own account, on the shop's own website.
   *
   * No screen of ours sends these because no member of staff types them: a
   * customer chooses their own password, and a customer decides to pause or
   * cancel their own subscription. Staff have their own routes for the parts
   * they are allowed to do, and deliberately cannot set a customer's password
   * at all.
   *
   * Verified by reading the callers: `account.js` on the demo storefront sends
   * both.
   */
  password: "the shop's own website, when a customer makes an account",
  action:
    "the shop's own website, when a customer pauses or cancels their subscription",

  /*
   * The customer's own answers on the public booking page.
   *
   * `POST /book/link/:token` is the form a customer fills in, and the inputs
   * are rendered in `booking-page.ts` — `<textarea name="address">` and
   * `<input name="postcode">` among them. No screen of ours sends these
   * because no member of staff types them.
   */
  address: "the public booking form, filled in by the customer",
  phone: "the public booking form, filled in by the customer",
  postcode: "the public booking form, filled in by the customer",
  repeat: "the public booking form, when a customer books a course",

  /*
   * The private-link path, which is the token in the URL rather than a field
   * anybody types. `/book/link/:token` passes it through to the same helper,
   * and `POST /api/booking` accepts it so an integration can do the same.
   */
  privateToken: "the private booking link, from the token in its URL",

  /*
   * The figure a subscriber was shown before they agreed to it.
   *
   * `POST /api/shop/account/subscriptions/:id` is the shop's customer account
   * page, which lives on the business's own website beside the cart — the same
   * caller that sends `action: "pause" | "cancel" | "quantity"` and the reason
   * none of this route's fields can be set from a screen in this repository.
   * The page asks for a quote, shows it, and echoes its total back here; a
   * seat change that does not is refused, which is what makes it impossible
   * for that page to charge somebody quietly.
   */
  expectTotalCents:
    "the shop's customer account page on the business's own website, echoing the quote it was shown",
};

/**
 * The same, for the three `pro-*` packages.
 *
 * Kept apart from the list above rather than merged into it. Each list is
 * keyed by a field's name and nothing else, so one list would let `reason`
 * here excuse a field called `reason` in the shop, and `password` there
 * excuse one in the mailbox. Two lists are as narrow as the question was when
 * these packages were swept separately.
 */
const WRITTEN_ELSEWHERE_PRO: Record<string, string> = {
  entryIds:
    "POST /api/projects/:id/invoice, server-side, after raising the invoice",
  invoiceLineId:
    "the same route, with the line each group of hours became — pro-projects/src/time.ts",
  // POST /api/payments/webhook/stripe, the platform's one door, which offers
  // the event to this module's payment consumer. Stripe sends these when an
  // invoice is paid; there is no screen because there is no person.
  amountCents:
    "Stripe, through the platform payment webhook — and the conversion API",
  reason: "Stripe, through the platform payment webhook",
  // The conversion API: a customer's own checkout page posts these with its
  // tracking key, the way any analytics endpoint is called. Already excused at
  // route level for the same reason.
  clickId: "the customer's site, with its tracking key",
  customerId: "the customer's site, with its tracking key",
  eventId: "the customer's site, with its tracking key",
  eventName: "the customer's site, with its tracking key",
  metadata: "the customer's site, with its tracking key",
  currency: "the customer's site, with its tracking key",
  email: "the customer's site, with its tracking key",
  contactId: "the customer's site, with its tracking key",
  // A screen, but Core's: the CRM settings screen ships in the host and its
  // field editor saves through PUT /api/crm/custom-fields. pro-core's own
  // screen set is what this sweep reads, so the caller is written down here
  // instead — findable in apps/web/src/routes/crm-settings.tsx.
  customFields: "Core's CRM settings screen, which hosts the field editor",
};

/**
 * Accepted by a route, reachable from no screen, and not yet fixed.
 *
 * Asserted exactly, per package, so it is a ratchet in both directions. These
 * are **recorded, not excused** — the difference matters, and the entry above
 * that said "the module that raises the invoice" for months about a caller that
 * did not exist is why. Nobody can set any of these today.
 *
 * **Empty, and it should stay that way.** The nine that were here were the
 * Links module's and are fixed: the GDPR erasure that took a permission and had
 * no screen, un-archiving a link (deleting one that has been clicked archives
 * it instead, and that was a one-way door), where an expired link sends people,
 * whether search engines may index one, a tag's colour, the two addresses a
 * custom domain needs for a bare visit and an unknown link, and the window a
 * split test runs in.
 *
 * The split test itself was worse than a field: the list rendered "3-way test"
 * beside links that had one and nothing could make one, so the badge described
 * a feature reachable only through the API. This sweep did not catch that,
 * because the word appears in the screen — which is the known cost of
 * `fieldsWritten` over-collecting on purpose.
 */
const KNOWN_GAPS: Record<string, string[]> = {
  "pro-accounting": [
    /*
     * The widget connection path, and a decision rather than an oversight —
     * carried here with the file it describes. A provider that hosts its own
     * page hands back a redirect and the browser never sees a public token.
     * One that uses a widget gives the token to the browser, and loading a
     * third party's script into the application a business keeps its books in
     * would give that script the run of every page. So the branch that would
     * receive the result stays unreachable on purpose: `hostedConnection` is
     * a declared capability, and a provider that needs a window says so
     * before anybody clicks. Do not close this gap by loading the widget.
     */
    "src/bank-feeds.ts: publicToken",
  ],
};

test("there are modules with screens to check", () => {
  // A glob matching nothing passes every assertion below it.
  expect(readdirSync(root).length).toBeGreaterThan(3);
});

for (const name of readdirSync(root, { withFileTypes: true })
  .filter((d) => d.isDirectory())
  .map((d) => d.name)) {
  const src = join(root, name, "src");
  const ui = join(root, name, "ui", "src");
  if (!existsSync(src) || !existsSync(ui)) continue;

  let screens = sourceFiles(ui, [".tsx", ".ts"]);
  /*
   * pro-accounting's screens still ship inside the shell's build — the routes
   * moved to the package first, and the screens follow when it grows its own.
   * Until then its fields are set from the shell's screens, the same stance
   * `reachable.test.ts` takes for every package. Scoped to this one package so
   * a genuine gap in the others cannot hide behind a word that happens to
   * appear somewhere in the shell's much larger screen set.
   */
  if (name === "pro-accounting") {
    screens = [
      ...screens,
      ...sourceFiles(join(root, "../../apps/web/src"), [".tsx", ".ts"]),
    ];
  }

  test(`every field ${name} accepts can be set from a screen`, () => {
    const routes = sourceFiles(src, [".ts"]).filter(
      (f) => !f.endsWith(".test.ts"),
    );
    expect(
      unreadFields({
        routeFiles: routes,
        screenFiles: screens,
        writtenElsewhere: name.startsWith("pro-")
          ? WRITTEN_ELSEWHERE_PRO
          : WRITTEN_ELSEWHERE,
        ignore: IGNORE,
      }),
    ).toEqual(KNOWN_GAPS[name] ?? []);
  });
}
