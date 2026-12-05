import { expect, test } from "bun:test";
import { Window } from "happy-dom";
import { shopEmbedScript } from "./storefront-embed";

/**
 * The embed, actually running.
 *
 * The tests beside this one read the script as text, which catches a line being
 * deleted and nothing else. It is not enough, and that was demonstrated rather
 * than argued: three bugs shipped past it — a total read from the wrong place,
 * an Add button that set a quantity instead of raising it, and a basket token
 * written into a query string. All three were found by buying something by
 * hand, which is not a thing that happens on every commit.
 *
 * So the script is run here in a real DOM, against a stubbed API answering
 * exactly what the storefront answers. The shapes below were copied from a live
 * response, not from the handler's source: a test written against what the code
 * *means* to return agrees with it about being wrong.
 */

const BASE = "https://shop.example";

/** A product, shaped as `/storefront/products` really answers. */
const PRODUCT = {
  id: "p1",
  slug: "beeswax-candle",
  name: "Beeswax candle",
  description: null,
  kind: "physical",
  externalCheckoutUrl: null,
  options: [],
  variants: [
    {
      id: "v1",
      name: null,
      sku: null,
      priceCents: 1450,
      compareAtCents: null,
      optionValueIds: [],
      available: true,
      preorder: false,
    },
  ],
  images: [],
  priceFromCents: 1450,
};

function checkout(quantity: number) {
  return {
    checkout: {
      token: "tok_abc",
      currency: "USD",
      email: null,
      lines: [
        {
          id: "l1",
          variantId: "v1",
          productId: "p1",
          name: "Beeswax candle",
          quantity,
          unitPriceCents: 1450,
        },
      ],
      totals: { subtotalCents: 1450 * quantity, totalCents: 1450 * quantity },
      problems: [],
      ready: true,
    },
  };
}

interface Call {
  url: string;
  method: string;
  body: Record<string, unknown> | null;
}

/** A window with the script loaded and every call to the shop recorded. */
async function storefront(
  overrides: { product?: unknown; page?: string } = {},
) {
  const window = new Window({ url: "https://buyer.example/" });
  // What is on the page before the script runs, which is when the old
  // one-button markup is looked for.
  if (overrides.page) window.document.body.innerHTML = overrides.page;
  const calls: Call[] = [];
  let quantity = 0;

  // biome-ignore lint/suspicious/noExplicitAny: a stub standing in for fetch
  (window as any).fetch = (url: string, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    const body = init?.body ? JSON.parse(String(init.body)) : null;
    calls.push({ url, method, body });

    const answer = (value: unknown) =>
      Promise.resolve({ ok: true, json: () => Promise.resolve(value) });

    // Matched on the path. The real endpoints take query strings — `category`,
    // `currency`, `q` — and a stub keyed on the whole address answers `null` to
    // every one of them, which reads as a broken element rather than a stub
    // that was never asked.
    const path = url.split("?")[0] ?? url;

    if (path.endsWith("/storefront/shop")) {
      return answer({ name: "A shop", currency: "USD", categories: [] });
    }
    if (path.includes("/storefront/products/")) {
      return answer({ product: overrides.product ?? PRODUCT });
    }
    if (path.endsWith("/storefront/products")) {
      return answer({ products: [overrides.product ?? PRODUCT] });
    }
    if (path.endsWith("/storefront/checkout")) {
      quantity = Number(body?.quantity ?? 1);
      return answer(checkout(quantity));
    }
    if (path.endsWith("/lines")) {
      // The real endpoint SETS the quantity. Doing the same here is the only
      // reason this test can tell a correct Add button from a broken one.
      quantity = Number(body?.quantity ?? 1);
      return answer(checkout(quantity));
    }
    return answer(null);
  };

  /*
   * Run with the window's own globals bound as parameters. happy-dom has no
   * `window.eval`, and the script is written to run as a plain script on a
   * page — so the names it expects to find in scope are handed to it.
   */
  const run = new Function(
    "window",
    "document",
    "fetch",
    "HTMLElement",
    "CustomEvent",
    "location",
    "setTimeout",
    shopEmbedScript(BASE),
  );
  run(
    window,
    window.document,
    // biome-ignore lint/suspicious/noExplicitAny: the stub above
    (window as any).fetch,
    window.HTMLElement,
    window.CustomEvent,
    window.location,
    window.setTimeout,
  );
  return { window, calls };
}

/** Let the script's promises settle. */
const settle = () => new Promise((r) => setTimeout(r, 25));

/** Clicks what `selector` finds in `host`'s shadow root; a missing one fails here, not later. */
function press(
  // Only what it uses: the document here is happy-dom's, not the DOM's.
  host: {
    shadowRoot: { querySelector(selector: string): unknown } | null;
  } | null,
  selector: string,
): void {
  const target = host?.shadowRoot?.querySelector(selector) as
    | { click: () => void }
    | null
    | undefined;
  if (!target)
    throw new Error(`nothing in the shadow root matches ${selector}`);
  target.click();
}

test("a product grid draws what is for sale", async () => {
  const { window } = await storefront();
  window.document.body.innerHTML =
    "<sentrello-shop-products></sentrello-shop-products>";
  await settle();

  const grid = window.document.querySelector("sentrello-shop-products");
  const html = grid?.shadowRoot?.innerHTML ?? "";
  expect(html).toContain("Beeswax candle");
  // Formatted as money, not as a number of pennies.
  expect(html).toContain("14.50");
  expect(html).toContain("Add to cart");
});

/**
 * The one that matters most, and the one a source-text test cannot make.
 *
 * A product name is written by the business but drawn on the *customer's* site.
 * An injection here executes on their domain, against their visitors, and is
 * theirs to explain.
 */
test("a product named with a script tag is drawn, not run", async () => {
  const { window } = await storefront({
    product: { ...PRODUCT, name: '<img src=x onerror="window.PWNED=1">' },
  });
  window.document.body.innerHTML =
    "<sentrello-shop-products></sentrello-shop-products>";
  await settle();

  const grid = window.document.querySelector("sentrello-shop-products");
  // No element was created from the name — it is text, not markup.
  expect(grid?.shadowRoot?.querySelector("img")).toBeNull();
  // biome-ignore lint/suspicious/noExplicitAny: reading back off the stub window
  expect((window as any).PWNED).toBeUndefined();
  expect(grid?.shadowRoot?.innerHTML ?? "").toContain("&lt;img");
});

test("clicking Add twice puts two in the basket, not one", async () => {
  const { window, calls } = await storefront();
  window.document.body.innerHTML =
    "<sentrello-shop-products></sentrello-shop-products>";
  await settle();

  const grid = window.document.querySelector("sentrello-shop-products");
  const button = grid?.shadowRoot?.querySelector(
    "button[data-variant]",
  ) as unknown as { click: () => void };

  button.click();
  await settle();
  button.click();
  await settle();

  const written = calls.filter((c) => c.method === "POST");
  expect(written[0]?.body?.quantity).toBe(1);
  /*
   * Two, because the endpoint sets rather than adds. This is the assertion that
   * would have caught the shipped bug: sending 1 again leaves one candle in the
   * basket and the customer clicks a third time.
   */
  expect(written[1]?.body?.quantity).toBe(2);
  expect(written[1]?.url).toContain("/checkout/tok_abc/lines");
});

test("the basket shows a total and leaves for checkout by the fragment", async () => {
  const { window } = await storefront();
  window.document.body.innerHTML =
    "<sentrello-shop-products></sentrello-shop-products><sentrello-shop-cart></sentrello-shop-cart>";
  await settle();

  press(
    window.document.querySelector("sentrello-shop-products"),
    "button[data-variant]",
  );
  await settle();

  const cart = window.document.querySelector("sentrello-shop-cart");
  const html = cart?.shadowRoot?.innerHTML ?? "";
  /*
   * The total element, not the markup as a whole.
   *
   * Asserting "14.50 appears somewhere" passed while the total was broken,
   * because the line above it reads "1 × $14.50" and satisfied the search. A
   * test that can be satisfied by the wrong element is a test of nothing —
   * this reads the element that is supposed to hold the answer.
   */
  const total = cart?.shadowRoot?.querySelector('[part="total"]');
  expect(total?.textContent ?? "").toContain("14.50");
  /*
   * The fragment, never the query string: a fragment is not sent to a server,
   * so a basket token cannot appear in an access log on the way to checkout.
   */
  expect(html).toContain("/shop/cart#tok_abc");
  expect(html).not.toContain("cart?token=");
});

test("the cart button counts what is in the basket and asks the page to open it", async () => {
  const { window } = await storefront();
  window.document.body.innerHTML =
    "<sentrello-shop-cart-button></sentrello-shop-cart-button><sentrello-shop-products></sentrello-shop-products>";
  await settle();

  let opened = 0;
  window.addEventListener("sentrello-shop:open-cart", () => {
    opened += 1;
  });

  press(
    window.document.querySelector("sentrello-shop-products"),
    "button[data-variant]",
  );
  await settle();

  const button = window.document.querySelector("sentrello-shop-cart-button");
  expect(button?.shadowRoot?.innerHTML ?? "").toContain("(1)");

  /*
   * It opens nothing itself. Where a basket appears is the site's decision, and
   * a panel fighting their header would be worse than none — so it says it was
   * clicked and the page decides.
   */
  press(button, "button");
  await settle();
  expect(opened).toBe(1);
});

/**
 * A search box, wherever the site wants one.
 *
 * A shop's search belongs in different places on different sites — a big
 * catalogue puts it in the top navigation, a small one in a footer or a
 * sidebar — so it is an element like any other rather than something only the
 * shop page can have. Running it here because the source-text tests beside this
 * one would pass on a box that renders and searches nothing.
 */
test("searching asks the shop and draws what came back", async () => {
  const { window, calls } = await storefront();
  window.document.body.innerHTML =
    "<sentrello-shop-search></sentrello-shop-search>";
  await settle();

  const box = window.document.querySelector("sentrello-shop-search");
  const input = box?.shadowRoot?.querySelector("input");
  expect(input).toBeTruthy();

  // Nothing typed asks nothing: the whole catalogue arriving because somebody
  // clicked into the box and out again is not a search result.
  expect(calls.some((c) => c.url.includes("q="))).toBe(false);

  (input as unknown as { value: string }).value = "candle";
  box?.shadowRoot
    ?.querySelector("form")
    ?.dispatchEvent(new window.Event("submit", { cancelable: true }));
  await settle();

  const asked = calls.find((c) => c.url.includes("q="));
  expect(asked?.url).toContain("q=candle");
  expect(box?.shadowRoot?.innerHTML ?? "").toContain("Beeswax candle");
});

/**
 * With an address to send them to, it navigates instead of drawing.
 *
 * A box in a header sits on every page of somebody's site, and the answers
 * belong on one of them rather than unfolding underneath the navigation.
 */
test("a search with an action sends them to the site's own results page", async () => {
  const { window, calls } = await storefront();
  window.document.body.innerHTML =
    '<sentrello-shop-search action="/shop"></sentrello-shop-search>';
  await settle();

  const box = window.document.querySelector("sentrello-shop-search");
  const input = box?.shadowRoot?.querySelector("input");
  (input as unknown as { value: string }).value = "bed";
  box?.shadowRoot
    ?.querySelector("form")
    ?.dispatchEvent(new window.Event("submit", { cancelable: true }));
  await settle();

  expect(String(window.location.href)).toContain("/shop?q=bed");
  // And it did not also ask the API, which would be a request nobody reads.
  expect(calls.some((c) => c.url.includes("q="))).toBe(false);
});

test("a product in another currency asks the shop for that currency", async () => {
  /*
   * The tag wrote the figure in the currency it was given, and fetched the
   * figure in the shop's own, so a euro label sat on a dollar price.
   */
  const { calls } = await storefront({
    page:
      '<sentrello-shop-product slug="candle" currency="EUR"></sentrello-shop-product>' +
      '<div data-sentrello-product="candle" data-currency="EUR"></div>',
  });
  await settle();

  const asked = calls.filter((c) => c.url.includes("/storefront/products/"));
  expect(asked.length).toBe(2);
  for (const call of asked) expect(call.url).toContain("currency=EUR");
});
