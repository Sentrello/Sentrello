import { useQuery } from "@tanstack/react-query";
import { api, ui } from "./runtime";

/**
 * A price on the shelf, written in the shop's own currency.
 *
 * A shop can trade in a currency that is not the business's: a US-dollar shop
 * under a Canadian business. A bare `formatMoney` prints the business's, so
 * the product list said "$100.00", which on a Canadian screen is Canadian
 * dollars, beside a till charging US$100.00 for the same thing.
 *
 * For what the shop prices: a product, a variant, a delivery rate, a fixed
 * discount. Not for takings, which the server adds up in the business's
 * currency and a bare `formatMoney` is right for.
 *
 * The same query the settings screen holds, so it is asked once. Until it
 * answers there is no sign to print, and a guess at one is the fault.
 */
export function useShopMoney(): (cents: number) => string {
  const settings = useQuery({
    queryKey: ["shop", "settings"],
    queryFn: () =>
      api<{ settings: { currency: string } }>("/api/shop/settings"),
  });
  const currency = settings.data?.settings.currency;
  return (cents) => (currency ? ui.formatMoney(cents, currency) : "…");
}
