import {
  activeOrganizationId,
  requirePermission,
  requireSession,
} from "@sentrello/auth/hono";
import { and, db, desc, eq } from "@sentrello/db";
import { configuredBaseUrl } from "@sentrello/db/base-url";
import { moneyLocale } from "@sentrello/db/portal";
import { asFlag } from "@sentrello/db/request-values";
import {
  type ModuleContext,
  type RouteContext,
  callerKey,
  rateLimit,
} from "@sentrello/module-sdk";
import { posSettingsFor } from "./adjustments";
import { tipSuggestions } from "./gratuity";
import type { ModuleOnly } from "./helpers";
import { terminals, tickets } from "./schema";
import { shop } from "./shop-api";

/**
 * The screen the customer reads.
 *
 * A counter that cannot show somebody what they are being charged while it is
 * being rung up is a counter where the first time they see a figure is when they
 * are asked for it — which is where disputes come from, and where a mis-tapped
 * quantity goes unnoticed until it is on a receipt.
 *
 * **It is a device, not a user.** There is nobody to sign a second tablet in, so
 * it holds an unguessable address instead of a session: the same bargain a
 * customer's own order page makes. The address reads one till's current bill and
 * can write nothing at all — no tender, no tip, no line. A customer tapping 20%
 * on a display is a feature that needs a card reader's own screen, which has one.
 *
 * What it must never show, and does not: who served, what the day has taken,
 * anything about another till, or anything at all once the bill is paid for
 * beyond a thank-you. A screen facing a queue is read by everybody in it.
 */
const SHOWN_FOR_MS = 90_000;

export function registerDisplay(ctx: ModuleContext, moduleOnly: ModuleOnly) {
  /** Pair a display to this till, or send it away. */
  ctx.app.put(
    "/api/pos/terminals/:terminalId/display",
    moduleOnly,
    requireSession(),
    requirePermission({ pos: ["manage"] }),
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const terminalId = String(c.req.param("terminalId") ?? "").trim();
      if (!terminalId) return c.json({ error: "which till?" }, 400);

      const body = (await c.req.json().catch(() => ({}))) as {
        paired?: boolean;
      };
      const paired = asFlag(body.paired, "paired", true);

      /*
       * A fresh address every time one is asked for, including when a display is
       * already paired. "Pair" is what somebody presses when the tablet has
       * gone, or been replaced, or been handed to a customer who photographed
       * the screen — and all three want the old address to stop working.
       */
      const displayToken = paired ? newToken() : null;

      const [row] = await db
        .insert(terminals)
        .values({ organizationId: orgId, terminalId, displayToken })
        .onConflictDoUpdate({
          target: [terminals.organizationId, terminals.terminalId],
          set: { displayToken, updatedAt: new Date() },
        })
        .returning();

      const base = configuredBaseUrl() ?? "";
      return c.json({
        terminalId,
        paired: row?.displayToken !== null,
        /*
         * The whole address, because somebody has to type it into a tablet with
         * no keyboard worth using. The screen shows it as a code to scan too.
         */
        url:
          row?.displayToken && base
            ? `${base}/pos/display/${row.displayToken}`
            : null,
      });
    },
  );

  /**
   * What the display shows, asked for every couple of seconds.
   *
   * Public, so it is capped per caller — thirty a minute is a poll every two
   * seconds with room to spare, and anybody who has the address is one device on
   * one counter. A wrong address gets the same answer as a right one with nothing
   * on the till, so guessing tells nobody whether they found something.
   */
  ctx.app.get(
    "/api/pos/display/:token",
    moduleOnly,
    async (c: RouteContext) => {
      /*
       * Two limits, because there are two callers and only one of them is
       * welcome.
       *
       * The first version counted every request against `callerKey`, and that
       * was wrong twice. A display polls its own page's origin, and a browser
       * sends **no `Origin` on a same-origin GET** — so on an instance with no
       * proxy in front of it every display in the building keyed to `anon` and
       * shared one budget. And the budget was thirty a minute against a poll
       * every two seconds, which is exactly thirty: the cap was reached on the
       * first quiet minute and the screen went blank in front of a customer.
       *
       * So a *known* address is its own caller — which is what it is — with
       * headroom over the poll it is documented to make. An address that
       * resolves to nothing is counted against whoever asked, which is what
       * bounds guessing. The lookup in between is an indexed equality on a
       * unique column, so letting a guess reach it costs a single index hit
       * rather than the scan a token compared in constant time would.
       */
      /*
       * The coarse one first, and it is deliberately loose: ten a second across
       * every display in the building. It exists to bound a *guesser*, who pays
       * one index hit per attempt, and it must not be the thing that silences a
       * room full of legitimate screens.
       */
      if (
        !rateLimit(`pos-display-asking:${callerKey(c)}`, 600, 60_000).allowed
      ) {
        return c.json({ state: "waiting" });
      }

      const token = String(c.req.param("token") ?? "");
      const [terminal] = token
        ? await db
            .select()
            .from(terminals)
            .where(eq(terminals.displayToken, token))
            .limit(1)
        : [];
      if (!terminal) return c.json({ state: "waiting" });

      /*
       * And the tight one per address, which is the caller that actually exists:
       * one screen on one counter, polling every two seconds. Sixty would be
       * exactly the documented poll and therefore no headroom at all — a tab
       * reloaded, or a second screen sharing an address, would blank in front of
       * a customer.
       */
      if (!rateLimit(`pos-display:${token}`, 120, 60_000).allowed) {
        return c.json({ state: "waiting" });
      }

      const orgId = terminal.organizationId;
      const [settings, shopSettings, place] = await Promise.all([
        posSettingsFor(orgId),
        shop().settingsFor(orgId),
        shop().shopPlace(orgId),
      ]);
      /*
       * What this counter prices in and how it writes it, on every answer.
       *
       * Resolved here because the display runs in a browser that cannot reach
       * the platform's own locale table — and because a second screen reading a
       * total one way beside a till reading it another is the same sale written
       * twice. The page has no default for either: a counter in Manchester is
       * not a dollar counter.
       */
      const says = {
        currency: shopSettings.currency,
        locale: moneyLocale(place.country),
      };

      /*
       * The bill on this till, and only this till.
       *
       * Open first; if there is none, the one just closed — so somebody paying can
       * still see what they paid while they put their card away, and it goes blank
       * on its own rather than holding the last customer's lunch in front of the
       * next one.
       */
      const [open] = await db
        .select()
        .from(tickets)
        .where(
          and(
            eq(tickets.organizationId, orgId),
            eq(tickets.terminalId, terminal.terminalId),
            eq(tickets.status, "open"),
          ),
        )
        .orderBy(desc(tickets.openedAt))
        .limit(1);

      const [justPaid] = open
        ? []
        : await db
            .select()
            .from(tickets)
            .where(
              and(
                eq(tickets.organizationId, orgId),
                eq(tickets.terminalId, terminal.terminalId),
                eq(tickets.status, "closed"),
              ),
            )
            .orderBy(desc(tickets.closedAt))
            .limit(1);

      const recent =
        justPaid?.closedAt &&
        Date.now() - new Date(justPaid.closedAt).getTime() < SHOWN_FOR_MS
          ? justPaid
          : null;

      const ticket = open ?? recent;
      if (!ticket) {
        return c.json({ state: "waiting", ...says });
      }

      const checkout = ticket.checkoutToken
        ? await shop().checkoutByToken(orgId, ticket.checkoutToken)
        : null;
      const view = checkout ? await shop().viewCheckout(checkout) : null;

      if (recent) {
        return c.json({
          state: "paid",
          ...says,
          rehearsal: ticket.sandbox,
          totalCents: ticket.paidCents ?? view?.totals.totalCents ?? 0,
        });
      }

      return c.json({
        state: "ringing",
        ...says,
        rehearsal: ticket.sandbox,
        lines: (view?.lines ?? []).map((line) => ({
          name: line.name,
          quantity: line.quantity,
          totalCents: line.quantity * line.unitPriceCents,
        })),
        subtotalCents: view?.totals.subtotalCents ?? 0,
        taxCents: view?.totals.taxCents ?? 0,
        serviceChargeCents: view?.totals.serviceChargeCents ?? 0,
        serviceChargeNote: view?.serviceChargeNote ?? null,
        totalCents: view?.totals.totalCents ?? 0,
        /*
         * The suggestions, so a customer can read what 18% comes to before being
         * asked. Shown and not tappable: nothing here can take money.
         */
        tips: view
          ? tipSuggestions(
              {
                enabled: settings.tipsEnabled,
                base: settings.tipBase === "total" ? "total" : "subtotal",
                presetsBp: settings.tipPresetsBp,
              },
              {
                subtotalCents: view.totals.subtotalCents,
                totalCents: view.totals.totalCents,
              },
            )
          : [],
      });
    },
  );

  /**
   * The page itself, served to a device with no sign-in and no app shell.
   *
   * Plain and self-contained on purpose: it runs on whatever tablet was in the
   * drawer, it has one job, and a bundle is one more thing that can fail to load
   * on a counter at nine on a Saturday. Big type, because it is read from the
   * other side of a counter.
   */
  ctx.app.get("/pos/display/:token", moduleOnly, async (c: RouteContext) => {
    const token = String(c.req.param("token") ?? "");
    if (!/^[A-Za-z0-9_-]{16,64}$/.test(token)) return c.notFound();
    return c.html(displayPage(token));
  });
}

/** Twenty-four bytes, the same minting an order's own link uses. */
function newToken(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(24));
  return btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

function displayPage(token: string): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex,nofollow">
<title>Your order</title>
<style>
  :root { color-scheme: light dark; --ink: #111; --paper: #fff; --quiet: #6b7280; }
  @media (prefers-color-scheme: dark) {
    :root { --ink: #f4f4f5; --paper: #09090b; --quiet: #a1a1aa; }
  }
  * { box-sizing: border-box; }
  body {
    margin: 0; padding: 24px; background: var(--paper); color: var(--ink);
    font: 24px/1.35 system-ui, -apple-system, "Segoe UI", sans-serif;
    display: flex; flex-direction: column; min-height: 100vh;
  }
  h1 { font-size: 22px; font-weight: 600; color: var(--quiet); margin: 0 0 16px; }
  ol { list-style: none; margin: 0; padding: 0; flex: 1; }
  li { display: flex; gap: 16px; padding: 8px 0; border-bottom: 1px solid color-mix(in srgb, var(--ink) 12%, transparent); }
  li .qty { min-width: 2.5ch; color: var(--quiet); }
  li .amount { margin-left: auto; font-variant-numeric: tabular-nums; }
  .totals { margin-top: 16px; }
  .totals div { display: flex; padding: 4px 0; color: var(--quiet); font-size: 20px; }
  .totals div span:last-child { margin-left: auto; font-variant-numeric: tabular-nums; }
  .total { color: var(--ink) !important; font-size: 40px !important; font-weight: 650; padding-top: 12px !important; }
  .middle { flex: 1; display: grid; place-items: center; text-align: center; color: var(--quiet); }
  .middle strong { display: block; font-size: 44px; color: var(--ink); }
  .flag { background: #b45309; color: #fff; padding: 8px 12px; border-radius: 8px; font-size: 18px; margin-bottom: 16px; }
  .tips { margin-top: 12px; color: var(--quiet); font-size: 18px; }
</style>
</head>
<body>
<div id="screen" class="middle"><span>Ready</span></div>
<script>
  const token = ${JSON.stringify(token)};
  /*
   * Both come from the server on every answer and neither has a default here.
   * A counter in Manchester is not a dollar counter, and a page that guessed one
   * would be wrong in three of the four markets this product sells in.
   */
  let locale = null;
  let currency = null;
  const el = document.getElementById("screen");
  const esc = (s) => String(s).replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" })[c]);
  const money = (cents) =>
    currency
      ? new Intl.NumberFormat(locale || undefined, { style: "currency", currency }).format((cents || 0) / 100)
      : "";

  function draw(data) {
    locale = data.locale || locale;
    currency = data.currency || currency;
    const flag = data.rehearsal
      ? '<div class="flag">The till is being tested — this is not a sale</div>'
      : "";
    if (data.state === "paid") {
      el.className = "middle";
      el.innerHTML = flag + "<div><strong>Thank you</strong>" + money(data.totalCents) + "</div>";
      return;
    }
    if (data.state !== "ringing" || !(data.lines || []).length) {
      el.className = "middle";
      el.innerHTML = flag + "<span>Ready</span>";
      return;
    }
    el.className = "";
    const rows = data.lines
      .map(
        (l) =>
          '<li><span class="qty">' + l.quantity + '</span><span>' + esc(l.name) +
          '</span><span class="amount">' + money(l.totalCents) + "</span></li>",
      )
      .join("");
    const charge = data.serviceChargeCents
      ? '<div><span>' + esc(data.serviceChargeNote || "Service") + '</span><span>' + money(data.serviceChargeCents) + "</span></div>"
      : "";
    const tax = data.taxCents
      ? '<div><span>Tax</span><span>' + money(data.taxCents) + "</span></div>"
      : "";
    const tips = (data.tips || []).length
      ? '<div class="tips">Tip, if you would like to: ' +
        data.tips.map((t) => t.bp / 100 + "% is " + money(t.cents)).join(" · ") +
        "</div>"
      : "";
    el.innerHTML =
      flag + "<h1>Your order</h1><ol>" + rows + "</ol>" +
      '<div class="totals">' + charge + tax +
      '<div class="total"><span>Total</span><span>' + money(data.totalCents) + "</span></div></div>" + tips;
  }

  async function tick() {
    try {
      const res = await fetch("/api/pos/display/" + encodeURIComponent(token), {
        headers: { accept: "application/json" },
      });
      if (res.ok) draw(await res.json());
    } catch (err) {
      // A counter's network drops. The screen keeps what it had rather than
      // flashing an error at a customer, and the next tick fixes it.
    }
  }
  tick();
  setInterval(tick, 2000);
</script>
</body>
</html>`;
}
