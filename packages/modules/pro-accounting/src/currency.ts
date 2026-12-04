import {
  activeOrganizationId,
  requirePermission,
  requireSession,
} from "@sentrello/auth/hono";
import { db, desc, eq, schema } from "@sentrello/db";
import {
  RATE_SCALE,
  baseCurrency,
  rateOn,
  setBaseCurrency,
  toBaseCents,
} from "@sentrello/db/currency";
import {
  CORE_ACCOUNTS,
  ensureAccount,
  exchangeAccount,
} from "@sentrello/db/ledger";
import { asText } from "@sentrello/db/text-columns";
import { demandDate } from "@sentrello/db/timezone";
import type { ModuleContext, RouteContext } from "@sentrello/module-sdk";
import type { ProOnly } from "./helpers";

/** Re-exported so this module's callers keep their import. */
export { RATE_SCALE, baseCurrency, rateOn, toBaseCents };

/**
 * More than one currency, without the books becoming unreadable.
 *
 * A document may be raised in anything a customer or supplier uses. The ledger
 * is kept in exactly one currency, because a report that adds euros to dollars
 * is not a report — so every posting is converted on the way in, at the rate
 * that applied on the document's own date.
 *
 * Rates are stored rather than fetched. A rate has to be the one that applied
 * when the document was raised, not the one a service returns today, or last
 * year's accounts change every time somebody opens them.
 */

/**
 * The account exchange differences land in.
 *
 * Lives in `@sentrello/db/ledger`, because the sales side needs it too: an
 * invoice settled across a moving rate asks exactly the question a bill being
 * paid does.
 */
export const EXCHANGE_ACCOUNT = CORE_ACCOUNTS.exchange;
export { exchangeAccount };

export function registerCurrency(ctx: ModuleContext, proOnly: ProOnly) {
  ctx.app.get(
    "/api/accounting/currencies",
    requireSession(),
    requirePermission({ bookkeeping: ["read"] }),
    proOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const rates = await db
        .select()
        .from(schema.exchangeRates)
        .where(eq(schema.exchangeRates.organizationId, orgId))
        .orderBy(desc(schema.exchangeRates.asOf));
      return c.json({ baseCurrency: await baseCurrency(orgId), rates });
    },
  );

  /**
   * What the books are kept in.
   *
   * Changing it once there are postings is refused: the entries already in the
   * ledger were converted into the old one, and reinterpreting them as the new
   * one would silently restate every report the business has ever run.
   */
  ctx.app.put(
    "/api/accounting/currencies/base",
    requireSession(),
    requirePermission({ bookkeeping: ["update"] }),
    proOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const body = await c.req.json().catch(() => ({}));
      /*
       * The rule lives in `@sentrello/db/currency` now, because Settings has a
       * field for the same column on every tier — this route was the only way
       * to set it, and a Free instance outside the United States therefore kept
       * its books in dollars for ever. Two copies of "may this still change"
       * would disagree the week one of them moved, about somebody's books.
       */
      const set = await setBaseCurrency(orgId, asText(body.code, "code"));
      if ("error" in set) return c.json({ error: set.error }, set.status);
      return c.json(set);
    },
  );

  /** Recording what a currency was worth on a day. */
  ctx.app.post(
    "/api/accounting/currencies",
    requireSession(),
    requirePermission({ bookkeeping: ["create"] }),
    proOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const body = await c.req.json().catch(() => ({}));
      const code = asText(body.code, "code").trim().toUpperCase();
      const rateMicro = body.rateMicro;
      if (!/^[A-Z]{3}$/.test(code)) {
        return c.json({ error: "a three-letter currency code" }, 400);
      }
      if (code === (await baseCurrency(orgId))) {
        return c.json(
          { error: "the currency the books are kept in is always 1" },
          400,
        );
      }
      if (!Number.isInteger(rateMicro) || rateMicro <= 0) {
        return c.json(
          { error: "rateMicro must be a whole number of millionths" },
          400,
        );
      }
      /*
       * `demandDate` rather than `new Date`, which said nothing and checked
       * nothing. It refuses the 30th of February through `app.onError` instead of
       * letting `new Date` roll it into the 2nd of March — and this is a field
       * that decides which period a figure lands in, so a day that rolls puts
       * money in a month nobody chose and passes every check after it.
       *
       * A moment, as it was: no screen posts this field today, so nothing is
       * typing a bare day into it. The day it gains a date picker it should become
       * `demandDay`.
       */
      const asOf = body.asOf ? demandDate(body.asOf) : new Date();

      const [row] = await db
        .insert(schema.exchangeRates)
        .values({ organizationId: orgId, code, rateMicro, asOf })
        .returning();
      return c.json({ rate: row }, 201);
    },
  );
}
