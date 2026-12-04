import { db, eq } from "@sentrello/db";
import type { ModuleContext } from "@sentrello/module-sdk";
import { shopProducts, shopRegions, shopSettings } from "./schema";

/**
 * In its own file, and not because it is long.
 *
 * `test/screens.test.ts` reads `index.ts` as text and treats every
 * `id: "…", label: "…"` pair it finds as a nav entry that must have a screen
 * behind it. An onboarding step is written in exactly that shape and is not a
 * screen, so four of these would have been reported as pages with nothing to
 * draw. The guard is right to match on shape rather than on the call around
 * it — that is what stopped it missing a third registration style — so the
 * steps move rather than the guard widening.
 */
export function registerShopOnboarding(ctx: ModuleContext): void {
  /**
   * What has to be true before the Shop can take a single order.
   *
   * Four things, and three of them are the ones a business discovers by
   * finding out it cannot sell: no currency, no product, nowhere it
   * delivers to. The fourth is the one nobody discovers at all — a
   * storefront on another domain is refused by this instance until that
   * domain is named, and the refusal looks like a broken website rather
   * than like a setting.
   *
   * Each asks the data, so a shop set up months ago opens with four ticks
   * rather than with homework.
   */
  ctx.registerOnboarding({
    id: "shop",
    label: "Selling online",
    icon: "shopping-cart",
    requires: { shop: ["update"] },
    steps: [
      {
        id: "shop-named",
        label: "Name the shop and pick its currency",
        detail:
          "It goes on the storefront, on the order confirmation and on every invoice the shop raises.",
        opens: "shop-settings",
        done: async (orgId) => {
          const [row] = await db
            .select({ name: shopSettings.name })
            .from(shopSettings)
            .where(eq(shopSettings.organizationId, orgId))
            .limit(1);
          return Boolean(row?.name?.trim());
        },
      },
      {
        id: "first-product",
        label: "Add something to sell",
        detail:
          "One product with a price is enough to take an order and see the books written for it.",
        opens: "shop-products",
        done: async (orgId) => {
          const [row] = await db
            .select({ id: shopProducts.id })
            .from(shopProducts)
            .where(eq(shopProducts.organizationId, orgId))
            .limit(1);
          return Boolean(row);
        },
      },
      {
        id: "where-you-deliver",
        label: "Price other countries in their own money",
        /*
         * It said "Without one, a customer reaches the checkout and cannot
         * finish", and that was never true: `regionFor` returns null for a shop
         * with no regions and the checkout prices in the shop's own currency,
         * which the code beside it calls the common case. Worse, the step could
         * not be completed at all — nothing in the product created a region
         * until the screen this points at grew the control. A step somebody
         * cannot finish, under a sentence that is not true, is two faults in
         * four lines.
         */
        detail:
          "A region groups countries and names the currency buyers in them are priced in. Skip it and everybody pays in the shop's own currency, which suits most shops.",
        opens: "shop-selling",
        done: async (orgId) => {
          const [row] = await db
            .select({ id: shopRegions.id })
            .from(shopRegions)
            .where(eq(shopRegions.organizationId, orgId))
            .limit(1);
          return Boolean(row);
        },
      },
      {
        id: "allowed-site",
        label: "Name the website your storefront runs on",
        detail:
          "The shop is headless: this instance refuses a browser from a domain it has not been told about, and the refusal looks like a broken website rather than like a setting.",
        opens: "shop-settings",
        done: async (orgId) => {
          const [row] = await db
            .select({ allowedOrigins: shopSettings.allowedOrigins })
            .from(shopSettings)
            .where(eq(shopSettings.organizationId, orgId))
            .limit(1);
          return (row?.allowedOrigins ?? []).length > 0;
        },
      },
    ],
  });
}
