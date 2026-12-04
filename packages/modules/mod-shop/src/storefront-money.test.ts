import { expect, test } from "bun:test";
import { shopEmbedScript } from "./storefront-embed";
import {
  cartPage,
  listingPage,
  orderPage,
  productPage,
} from "./storefront-pages";

/**
 * A shop's prices, written the way the shop writes them.
 *
 * `en-US` everywhere printed a Berlin shop's window as `€12.79` where Germany
 * reads `12,79 €`, and a Toronto shop's as `CA$12.79` — the form you use when
 * you are *not* in Canada. Nobody had ever looked at a European storefront.
 *
 * The seller's convention rather than the reader's, and the same string on
 * every surface: the listing, the product page's live price, the basket, the
 * order somebody comes back to, and the buy button on the shop's own website.
 * Two customers in two countries reading different versions of one price is
 * how a support ticket about being overcharged starts.
 */
const flat = (html: string) => html.replace(/\p{Zs}/gu, " ");

test("the window price is in the shop's own convention", () => {
  const products = [
    { slug: "a", name: "A thing", priceFromCents: 127997, images: [] },
  ];
  expect(flat(listingPage("A shop", "EUR", products, "de-DE"))).toContain(
    "1.279,97 €",
  );
  expect(flat(listingPage("A shop", "GBP", products, "en-GB"))).toContain(
    "£1,279.97",
  );
  // A shop that has not said where it is keeps what it had.
  expect(flat(listingPage("A shop", "USD", products))).toContain("$1,279.97");
});

/**
 * The product page prices itself in the browser, because choosing an option
 * must not cost a round trip. That formatter is written into the page, so the
 * locale has to be too — it is the one place the reader's own machine would
 * otherwise win.
 */
test("the price that follows a chosen option is written the same way", () => {
  const html = productPage(
    "A shop",
    "EUR",
    {
      slug: "a",
      name: "A thing",
      description: null,
      externalCheckoutUrl: null,
      images: [],
      options: [],
      variants: [
        {
          id: "v1",
          name: "A thing",
          priceCents: 127997,
          compareAtCents: null,
          optionValueIds: [],
          available: true,
        },
      ],
    },
    "de-DE",
  );
  expect(html).toContain('const locale = "de-DE"');
  expect(html).toContain("new Intl.NumberFormat(locale");
  expect(html).not.toContain('new Intl.NumberFormat("en-US"');
});

test("the basket totals in the shop's convention too", () => {
  const html = cartPage("A shop", "de-DE");
  expect(html).toContain('const locale = "de-DE"');
  expect(html).not.toContain('new Intl.NumberFormat("en-US"');
});

test("and the order they come back to", () => {
  const order = {
    number: "S-0001",
    status: "paid",
    currency: "EUR",
    totalCents: 127997,
    placedAt: new Date("2026-09-21T10:00:00Z"),
    shippingAddress: null,
    lines: [{ name: "A thing", quantity: 1, unitPriceCents: 127997 }],
    downloads: [],
    tracking: [],
    accountUrl: null,
  };
  expect(
    flat(orderPage("A shop", order, false, { locale: "de-DE" })),
  ).toContain("1.279,97 €");
  expect(flat(orderPage("A shop", order, false))).toContain("€1,279.97");
});

/**
 * The buy button on the shop's own website was the worst of them: it asked
 * the visitor's browser, so one price had as many spellings as the shop had
 * customers.
 */
test("the embed prices in the seller's convention, not the visitor's", () => {
  const script = shopEmbedScript("https://shop.example", "de-DE");
  expect(script).toContain('var LOCALE = "de-DE"');
  expect(script).toContain("new Intl.NumberFormat(LOCALE");
  expect(script).not.toContain("__LOCALE__");
  // And the address is still baked in beside it.
  expect(script).toContain('var base = "https://shop.example"');
});
