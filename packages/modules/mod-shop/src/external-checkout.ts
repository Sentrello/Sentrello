import { RequestFieldError } from "@sentrello/db/request-values";
/**
 * A product somebody else takes the money for.
 *
 * A business selling through a distributor, a marketplace or a booking system
 * it already runs: the item belongs in the catalogue so the shop reads as the
 * whole range, and the money is taken elsewhere. When a product carries a
 * link, the basket refuses it — a thing bought elsewhere must not also be
 * buyable here, or the two would disagree about what was sold.
 *
 * This is not how a subscription is sold. Subscriptions are Invoicing's:
 * plans, subscribers, trials and renewals live there, and the shop sells
 * things that are bought once.
 */

/**
 * A link, over TLS, or nothing — and anything else refused by name.
 *
 * It used to read anything else as nothing: `http://…`, a typo or `{}` cleared
 * the link and answered 200, and a product meant to be sold elsewhere was
 * quietly buyable here.
 */
export function httpsOnly(value: unknown): string | null {
  if (value === undefined || value === null || value === "") return null;
  const url = linkOrNull(value);
  if (url === null) {
    throw new RequestFieldError(
      "externalCheckoutUrl",
      "externalCheckoutUrl has to be an https:// link, or empty for none",
    );
  }
  return url;
}

function linkOrNull(value: unknown): string | null {
  if (typeof value !== "string") return null;
  try {
    const url = new URL(value.trim());
    // `javascript:` is the obvious one; plain http matters too, because this
    // is where a buyer is sent from a page that is otherwise all TLS.
    return url.protocol === "https:" ? url.toString() : null;
  } catch {
    return null;
  }
}

/** Whether this product is bought here or somewhere else. */
export function boughtElsewhere(product: {
  externalCheckoutUrl?: string | null;
}): boolean {
  return Boolean(product.externalCheckoutUrl);
}
