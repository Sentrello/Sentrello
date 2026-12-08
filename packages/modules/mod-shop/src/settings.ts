import { and, db, eq, schema } from "@sentrello/db";
import {
  asTextOrNothing,
  RequestFieldError,
} from "@sentrello/db/request-values";
import { normalizeOrigin } from "@sentrello/module-sdk";
import type { Executor } from "./executor";
import { shopSettings } from "./schema";
import { shopOrders } from "./schema-sales";

/**
 * How a shop is set up, and the one place that reads it.
 *
 * A row is created the first time anybody asks, so no part of the module has
 * to cope with a shop that has no settings — and the defaults are a working
 * shop: the business's own currency, tax added at the till, its own
 * storefront on.
 *
 * That first default said dollars until 2026-09-28, because the column's own
 * default is USD and nothing overrode it. A shop opened by a business in
 * London therefore priced everything in dollars on the storefront a customer
 * reads, and kept doing it until somebody noticed the sign.
 */

export type ShopSettings = typeof shopSettings.$inferSelect;

export async function settingsFor(
  orgId: string,
  on: Executor = db,
): Promise<ShopSettings> {
  const [existing] = await on
    .select()
    .from(shopSettings)
    .where(eq(shopSettings.organizationId, orgId))
    .limit(1);
  if (existing) {
    return existing.currencyChosen
      ? existing
      : await followTheBusiness(existing, on);
  }

  /*
   * Read through `on` rather than the pool.
   *
   * `settingsFor` is called from inside transactions, and a helper that
   * takes its own connection while one is held is how a pool of ten becomes
   * a deadlock at eleven.
   */
  const [org] = await on
    .select({
      baseCurrency: schema.organizations.baseCurrency,
      countryCode: schema.organizations.countryCode,
    })
    .from(schema.organizations)
    .where(eq(schema.organizations.id, orgId))
    .limit(1);

  const [created] = await on
    .insert(shopSettings)
    .values({
      organizationId: orgId,
      ...(org?.baseCurrency ? { currency: org.baseCurrency } : {}),
      /*
       * Prices quoted with the tax inside, outside North America. A UK or EU
       * shopper reads a shelf price as what they pay, and the shop's own help
       * says so, but a new shop in York started out adding VAT at the
       * checkout. Only a new shop's first answer: a stored choice is kept.
       */
      pricesIncludeTax: !["", "US", "CA"].includes(
        (org?.countryCode ?? "").trim().toUpperCase(),
      ),
    })
    .onConflictDoNothing()
    .returning();
  if (created) return created;

  // Two requests arriving together: the loser reads what the winner wrote.
  const [raced] = await on
    .select()
    .from(shopSettings)
    .where(eq(shopSettings.organizationId, orgId))
    .limit(1);
  if (!raced) throw new Error("could not resolve shop settings");
  return raced;
}

/**
 * A shop nobody has given a currency trades in the business's.
 *
 * Read live rather than frozen into the row at its first read: that first
 * read comes before the business has chosen its currency on a new instance,
 * and the dollars it froze outlived the choice. Two things end the following,
 * and both write the flag so this stops asking:
 *
 * - somebody picks a currency on the shop's own screen (the save does it);
 * - the shop sells. An order is in the currency it was priced in, and a shop
 *   whose past sales are in one currency and whose shelf is in another has
 *   two meanings for every figure on its reports.
 */
async function followTheBusiness(
  settings: ShopSettings,
  on: Executor,
): Promise<ShopSettings> {
  const orgId = settings.organizationId;
  const [org] = await on
    .select({ baseCurrency: schema.organizations.baseCurrency })
    .from(schema.organizations)
    .where(eq(schema.organizations.id, orgId))
    .limit(1);
  if (!org?.baseCurrency || org.baseCurrency === settings.currency) {
    return settings;
  }
  const [sold] = await on
    .select({ id: shopOrders.id })
    .from(shopOrders)
    // A rehearsal on a till in sandbox is practice, and sells nothing.
    .where(
      and(
        eq(shopOrders.organizationId, orgId),
        eq(shopOrders.rehearsal, false),
      ),
    )
    .limit(1);
  const [updated] = await on
    .update(shopSettings)
    .set(sold ? { currencyChosen: true } : { currency: org.baseCurrency })
    .where(eq(shopSettings.organizationId, orgId))
    .returning();
  return updated ?? settings;
}

/**
 * Cleaning up the list of sites allowed to use the storefront API.
 *
 * People paste whole URLs — `https://shop.example.com/products?page=2` — and
 * mean the site. The platform's own normaliser reduces one to a host, keeping
 * a `*.` wildcard where somebody wrote one, and refuses anything that is a
 * typo rather than a site. Storing the typo would be a storefront that
 * mysteriously does not work.
 */
export function cleanOrigins(input: unknown): string[] {
  if (input === undefined || input === null) return [];
  // A list, or a 400: `{}` here cleared every site the shop was allowed on.
  if (!Array.isArray(input)) {
    throw new RequestFieldError(
      "allowedOrigins",
      "allowedOrigins has to be a list.",
    );
  }
  // Each refused by name rather than dropped: a typo kept out of the list
  // with a 200 was a storefront that mysteriously did not work.
  if (input.length > 50) {
    throw new RequestFieldError(
      "allowedOrigins",
      "allowedOrigins holds fifty sites at most",
    );
  }
  const seen = new Set<string>();
  for (const [i, raw] of input.entries()) {
    const said = (asTextOrNothing(raw, `allowedOrigins[${i}]`) ?? "").trim();
    if (!said) continue;
    const origin = normalizeOrigin(said);
    if (!origin) {
      throw new RequestFieldError(
        `allowedOrigins[${i}]`,
        `allowedOrigins[${i}] "${said}" is not a website, like https://example.com`,
      );
    }
    seen.add(origin);
  }
  return [...seen];
}

/** Three letters, upper case, or nothing. */
export function cleanCurrency(input: unknown): string | null {
  const value = (asTextOrNothing(input, "currency") ?? "").trim().toUpperCase();
  return /^[A-Z]{3}$/.test(value) ? value : null;
}
