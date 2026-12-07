import { expect, test } from "bun:test";
import { Window } from "happy-dom";
import { ADDRESS_LABELS } from "./address-labels";
import { COUNTRIES, cartPage } from "./storefront-pages";

/**
 * The checkout page, actually running.
 *
 * It is a client-rendered page: the HTML carries a script and the form is drawn
 * from whatever the API answers. So reading the HTML proves nothing at all —
 * every branch of the form is in the source whether it is drawn or not, which
 * is how the first version of this test passed while the page was broken.
 *
 * Run here in a real DOM against a stubbed API answering exactly what the
 * storefront answers.
 */

interface Call {
  url: string;
  method: string;
  body: Record<string, unknown> | null;
}

/** A basket, shaped as `/storefront/checkout/:token` really answers. */
function basket(over: Record<string, unknown> = {}) {
  return {
    checkout: {
      token: "tok",
      currency: "USD",
      email: null,
      lines: [
        {
          id: "l1",
          name: "A download",
          quantity: 1,
          unitPriceCents: 500,
          available: true,
        },
      ],
      totals: {
        subtotalCents: 500,
        shippingCents: 0,
        discountCents: 0,
        taxCents: 0,
        totalCents: 500,
        lines: [],
      },
      shipping: { chosen: null, options: [] },
      discount: null,
      needsAddress: false,
      shippingAddress: null,
      billingAddress: null,
      ready: false,
      problems: ["an email address is needed"],
      ...over,
    },
  };
}

/** A window with the cart page loaded and every call to the shop recorded. */
async function checkout(
  answer: Record<string, unknown> = {},
  page: Parameters<typeof cartPage>[2] = {},
) {
  const window = new Window({ url: "https://shop.example/shop/cart" });
  const calls: Call[] = [];

  window.document.body.innerHTML = '<div id="cart"></div>';
  // The page reads the basket it already has; without one it draws "empty" and
  // never asks the shop anything.
  window.localStorage.setItem("sentrello-basket", "tok");

  // biome-ignore lint/suspicious/noExplicitAny: a stub standing in for fetch
  (window as any).fetch = (url: string, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    const body = init?.body ? JSON.parse(String(init.body)) : null;
    calls.push({ url, method, body });
    // The pay route answers something else entirely: what a page needs to take
    // the money where it stands, rather than a basket.
    if (url.endsWith("/pay")) {
      return Promise.resolve({
        ok: true,
        json: () =>
          Promise.resolve({
            clientSecret: "pi_1_secret_abc",
            publicKey: "pk_test_visible",
            orderNumber: "S-1001",
            orderToken: "ordertoken",
            returnUrl: "https://shop.example/shop/orders/ordertoken?paid=1",
          }),
      });
    }
    return Promise.resolve({
      ok: true,
      json: () => Promise.resolve(basket(answer)),
    });
  };

  /*
   * The page's own script, pulled out of the HTML and run with the window's
   * globals bound as parameters — happy-dom has no `window.eval`, and the
   * script is written to run as a plain script on a page.
   */
  const html = cartPage("A shop", "en-US", page);
  const source = html.slice(
    html.indexOf("<script>") + "<script>".length,
    html.lastIndexOf("</script>"),
  );

  const run = new Function(
    "window",
    "document",
    "fetch",
    "location",
    "localStorage",
    source,
  );
  run(
    window,
    window.document,
    // biome-ignore lint/suspicious/noExplicitAny: the stub above
    (window as any).fetch,
    window.location,
    window.localStorage,
  );

  // The page loads the basket on start; let the promise chain settle.
  await new Promise((resolve) => setTimeout(resolve, 20));
  return { window, calls };
}

/**
 * A shop with nothing to post does not ask for a postcode.
 *
 * Six fields of friction before somebody can pay for a download — and the
 * readiness rule already knew nothing was going anywhere. The form did not.
 */
test("a basket with nothing to deliver asks for no address", async () => {
  const { window } = await checkout();
  const doc = window.document;

  expect(doc.getElementById("email")).not.toBeNull();
  expect(doc.getElementById("postal")).toBeNull();
  expect(doc.getElementById("country")).toBeNull();
  expect(doc.getElementById("save")).toBeNull();
});

/**
 * And the rest of the page still works, which is the half that actually broke.
 *
 * The address block carried the only listener that read the email, and the
 * script bound it without checking the button existed — so hiding the block
 * threw on the line after, taking the discount code and the Pay button with it
 * and leaving a checkout that looked fine and did nothing at all.
 */
test("the email saves itself when there is no address to save it with", async () => {
  const { window, calls } = await checkout();
  const doc = window.document;

  // The buttons after the address block are there, which they are not if the
  // script threw while binding.
  expect(doc.getElementById("apply")).not.toBeNull();
  expect(doc.getElementById("pay")).not.toBeNull();

  const email = doc.getElementById("email") as unknown as HTMLInputElement;
  email.value = "ruth@example.com";
  // happy-dom's Event and the DOM lib's Event are different types to
  // TypeScript and the same thing to the page.
  email.dispatchEvent(
    new window.Event("change", { bubbles: true }) as unknown as Event,
  );
  await new Promise((resolve) => setTimeout(resolve, 20));

  const saved = calls.find((call) => call.method === "PATCH");
  expect(saved?.body?.email).toBe("ruth@example.com");
});

/** A basket that is going somewhere still asks where. */
test("a basket that needs delivering asks for an address", async () => {
  const { window } = await checkout({ needsAddress: true });
  const doc = window.document;

  expect(doc.getElementById("postal")).not.toBeNull();
  expect(doc.getElementById("save")).not.toBeNull();

  /*
   * A list, not a box wanting two letters. Somebody typing "UK" — which is not
   * a country code — got no delivery options and no idea why.
   */
  const country = doc.getElementById("country");
  expect(country?.tagName).toBe("SELECT");
  expect(country?.textContent).toContain("United Kingdom");

  /*
   * And the box beside it is a list too, once the country has one.
   *
   * A rate is recorded under "NY"; a customer typing "New York" matched no
   * row, fell through to a country-wide rate that did not exist, and was
   * charged nothing. The UK and the EU keep a free-text box, because a region
   * there is an address line and never a rate.
   */
  expect(doc.getElementById("region")?.tagName).toBe("INPUT");
  const picked = country as unknown as HTMLSelectElement;
  picked.value = "US";
  picked.dispatchEvent(
    new window.Event("change", { bubbles: true }) as unknown as Event,
  );
  const states = doc.getElementById("region");
  expect(states?.tagName).toBe("SELECT");
  expect(states?.textContent).toContain("New York");
});

/**
 * And it asks the American questions, until the shopper says otherwise.
 *
 * "Town or city", "County or state" and "Postcode" went to every shopper in
 * every market — three British questions in a product sold into the US first.
 * The country select sits *below* these fields, so the labels are drawn before
 * anybody has answered it: unset has to mean American, not generic.
 */
test("the address labels follow the country, and default to American", async () => {
  const { window } = await checkout({ needsAddress: true });
  const doc = window.document;
  const wordsFor = (id: string) =>
    doc.querySelector(`label[for="${id}"]`)?.textContent;

  expect(wordsFor("city")).toBe("City");
  expect(wordsFor("region")).toBe("State");
  expect(wordsFor("postal")).toBe("ZIP code");

  const country = doc.getElementById("country") as unknown as HTMLSelectElement;
  country.value = "GB";
  country.dispatchEvent(
    new window.Event("change", { bubbles: true }) as unknown as Event,
  );

  expect(wordsFor("city")).toBe("Town or city");
  expect(wordsFor("region")).toBe("County");
  expect(wordsFor("postal")).toBe("Postcode");

  country.value = "CA";
  country.dispatchEvent(
    new window.Event("change", { bubbles: true }) as unknown as Event,
  );
  expect(wordsFor("region")).toBe("Province");
  expect(wordsFor("postal")).toBe("Postal code");

  // An EU member state: a region there is an address line, never a rate.
  country.value = "DE";
  country.dispatchEvent(
    new window.Event("change", { bubbles: true }) as unknown as Event,
  );
  expect(wordsFor("city")).toBe("City");
  expect(wordsFor("region")).toBe("Region");
  expect(wordsFor("postal")).toBe("Postal code");
});

/*
 * A shop in York starts from York. Its customers were asked for a "State"
 * and a "ZIP code" until they had saved an address, because unset meant
 * American whatever country the shop was in.
 */
test("an unsaved address starts from the shop's own country", async () => {
  const { window } = await checkout(
    { needsAddress: true },
    { homeCountry: "GB" },
  );
  const doc = window.document;
  const wordsFor = (id: string) =>
    doc.querySelector(`label[for="${id}"]`)?.textContent;
  expect(wordsFor("region")).toBe("County");
  expect(wordsFor("postal")).toBe("Postcode");
  // Read off the markup: happy-dom's `value` on a select drawn through
  // innerHTML does not honour the `selected` attribute.
  expect(
    doc.querySelector("#country option[selected]")?.getAttribute("value"),
  ).toBe("GB");
});

/**
 * And no market is left without them.
 *
 * The labels are keyed by country and the market list lives next door, so the
 * two can drift: a country added to one and not the other would quietly get
 * the American wording in Europe. This is the cheap guard against that.
 */
test("every market this shop sells into has its address labels", () => {
  for (const country of COUNTRIES) {
    expect(ADDRESS_LABELS[country.code]).toBeDefined();
  }
});

/**
 * A basket with nothing to post still asks where the customer is.
 *
 * One dropdown and, where the shop taxes that country by subdivision, one box
 * — never the six fields a parcel needs. The point of drawing it at all is
 * that a download used to be sold with no place resolved and therefore no
 * tax, which is wrong in two of the four markets this product sells into.
 */
test("a download asks which country, and nothing else", async () => {
  const { window, calls } = await checkout({
    needsCountry: true,
    needsRegion: false,
    place: { country: null, region: null, basis: "none", evidence: [] },
    problems: ["the country you are in is needed before this can be paid for"],
  });
  const doc = window.document;

  // The dropdown, and not the address block beside it.
  const place = doc.getElementById("place") as unknown as HTMLSelectElement;
  expect(place?.tagName).toBe("SELECT");
  expect(place?.textContent).toContain("Germany");
  expect(doc.getElementById("postal")).toBeNull();
  expect(doc.getElementById("placeRegion")).toBeNull();

  place.value = "DE";
  (doc.getElementById("savePlace") as unknown as HTMLElement).click();
  await new Promise((resolve) => setTimeout(resolve, 20));

  const saved = calls.find((call) => call.method === "PATCH");
  expect(saved?.body?.billingAddress).toEqual({ country: "DE", region: "" });
});

/** A US shopper is asked the state too, because the state decides the tax. */
test("a shop that taxes by state asks for the state as well", async () => {
  const { window } = await checkout({
    needsCountry: true,
    needsRegion: true,
    place: {
      country: "US",
      region: null,
      basis: "declared",
      evidence: [{ kind: "billing-address", country: "US", region: null }],
    },
    billingAddress: { country: "US" },
    problems: [
      "the state or province you are in is needed before this can be paid for",
    ],
  });
  expect(window.document.getElementById("placeRegion")).not.toBeNull();
  expect(window.document.getElementById("postal")).toBeNull();
});

/**
 * Paying without leaving the page.
 *
 * The thing worth checking is not that a secret came back — it is that the page
 * asked for the in-page shape at all, and that it did not send somebody away.
 * A page that quietly fell back to the redirect would look identical from the
 * outside and would be the whole feature missing.
 *
 * Stripe's script is stubbed. What is being tested is this page's half: what it
 * asks for, where it puts the fields, and that it does not navigate.
 */
test("pressing Pay asks for the card fields here, and goes nowhere", async () => {
  const { window, calls } = await checkout({ ready: true, problems: [] });

  const before = window.location.href;
  let mountedTo = "";
  // biome-ignore lint/suspicious/noExplicitAny: standing in for Stripe's script
  (window as any).Stripe = () => ({
    elements: () => ({
      create: () => ({
        mount: (selector: string) => {
          mountedTo = selector;
        },
      }),
    }),
    confirmPayment: async () => ({}),
  });

  const pay = window.document.getElementById("pay") as HTMLButtonElement | null;
  expect(pay).not.toBeNull();
  pay?.click();
  await new Promise((resolve) => setTimeout(resolve, 40));

  const asked = calls.find((c) => c.url.endsWith("/pay"));
  expect(asked?.method).toBe("POST");
  // The field that decides the whole shape of the checkout.
  expect(asked?.body).toMatchObject({ inPage: true });

  // The card fields go in the page, and nobody has been sent anywhere.
  expect(mountedTo).toBe("#card");
  expect(window.location.href).toBe(before);
  expect(window.document.getElementById("card")).not.toBeNull();
});

/**
 * The rows a shopper reads have to add up to the figure they are charged.
 *
 * They did not, in two ordinary shops. A shop quoting gross — every shop in
 * the UK and the EU — shows line prices with the tax already in them, and the
 * page then added a Tax row underneath, so the cart read about twenty per
 * cent over the button next to it. And a free-delivery code counts in
 * `discountCents` while `shippingCents` has already had it taken off, so the
 * page subtracted the same delivery twice.
 */
function rows(window: { document: Document }) {
  return [...window.document.querySelectorAll("tfoot tr")].map((tr) => {
    const cells = [...tr.children].map((td) => td.textContent ?? "");
    return {
      label: (cells[0] ?? "").trim(),
      cents: Math.round(
        Number((cells[1] ?? "").replace(/[^0-9.-]/g, "")) * 100,
      ),
    };
  });
}

test("a gross-priced basket's rows add up to what the button charges", async () => {
  const { window } = await checkout({
    pricesIncludeTax: true,
    lines: [
      {
        id: "l1",
        name: "A chair",
        quantity: 1,
        unitPriceCents: 12_000,
        available: true,
      },
    ],
    totals: {
      subtotalCents: 10_000,
      shippingCents: 417,
      discountCents: 1_200,
      taxCents: 1_883,
      totalCents: 11_300,
      lines: [],
    },
  });

  const listed = rows(window as unknown as { document: Document });
  const total = listed.find((r) => r.label === "Total");
  expect(total?.cents).toBe(11_300);

  // Tax is stated, not added: it is already inside the line prices.
  expect(listed.some((r) => r.label === "Tax")).toBe(false);
  expect(listed.some((r) => r.label.startsWith("Includes"))).toBe(true);

  const added = listed
    .filter((r) => r.label !== "Total" && !r.label.startsWith("Includes"))
    .reduce(
      (sum, r) => sum + (r.label === "Discount" ? -r.cents : r.cents),
      12_000,
    );
  expect(added).toBe(11_300);
});

test("a free-delivery code is taken off once, not twice", async () => {
  const { window } = await checkout({
    lines: [
      {
        id: "l1",
        name: "A lamp",
        quantity: 1,
        unitPriceCents: 2_500,
        available: true,
      },
    ],
    totals: {
      subtotalCents: 2_500,
      shippingCents: 0,
      discountCents: 599,
      taxCents: 0,
      totalCents: 2_500,
      lines: [],
    },
  });

  const listed = rows(window as unknown as { document: Document });
  expect(listed.find((r) => r.label === "Total")?.cents).toBe(2_500);
  // The delivery the shopper chose is still on the receipt, and the code
  // beside it is what takes it away.
  expect(listed.find((r) => r.label === "Delivery")?.cents).toBe(599);
  expect(listed.find((r) => r.label === "Discount")?.cents).toBe(599);
});

/**
 * A sale nobody typed a code for.
 *
 * The basket reports the discount as one line whatever made it, and a running
 * sale has no code — so the box a shopper types their code into was filled in
 * with the word `null`. Empty is what it means.
 */
test("a codeless sale leaves the discount box empty, not saying null", async () => {
  const { window } = await checkout({
    discount: { code: null, amountCents: 500 },
    totals: {
      subtotalCents: 5_000,
      shippingCents: 0,
      discountCents: 500,
      taxCents: 0,
      totalCents: 4_500,
      lines: [],
    },
  });

  const code = window.document.getElementById(
    "code",
  ) as unknown as HTMLInputElement;
  expect(code).not.toBeNull();
  expect(code.value).toBe("");

  // And a code somebody did type still comes back to them.
  const typed = await checkout({
    discount: { code: "SPRING", amountCents: 500 },
    totals: {
      subtotalCents: 5_000,
      shippingCents: 0,
      discountCents: 500,
      taxCents: 0,
      totalCents: 4_500,
      lines: [],
    },
  });
  expect(
    (
      typed.window.document.getElementById(
        "code",
      ) as unknown as HTMLInputElement
    ).value,
  ).toBe("SPRING");
});

/**
 * Typing that has not been saved survives the email saving itself.
 *
 * The email saves the moment it changes, and the redraw that follows emptied
 * the name and address the shopper had typed but not yet saved: they tabbed
 * out of the email and watched their address disappear.
 */
test("changing the email keeps the address being typed", async () => {
  const { window } = await checkout({ needsAddress: true });
  const doc = window.document;

  const name = doc.getElementById("name") as unknown as HTMLInputElement;
  const line1 = doc.getElementById("line1") as unknown as HTMLInputElement;
  name.value = "Ruth Ellis";
  line1.value = "12 Mill Lane";

  const email = doc.getElementById("email") as unknown as HTMLInputElement;
  email.value = "ruth@example.com";
  email.dispatchEvent(
    new window.Event("change", { bubbles: true }) as unknown as Event,
  );
  await new Promise((resolve) => setTimeout(resolve, 20));

  expect(
    (doc.getElementById("name") as unknown as HTMLInputElement).value,
  ).toBe("Ruth Ellis");
  expect(
    (doc.getElementById("line1") as unknown as HTMLInputElement).value,
  ).toBe("12 Mill Lane");
});

/**
 * A shop with no payment processor says so before anybody types anything.
 *
 * It used to let a shopper fill in the whole checkout and then answer Pay with
 * "this shop is not taking payments yet". Now the page opens with the reason
 * and Pay stays off with it beside the button, even on a basket that is
 * otherwise ready.
 */
test("a shop that cannot take payments says so up front", async () => {
  const html = cartPage("A shop", "en-US", { takingPayments: false });
  const notice = html.indexOf("isn't taking payments online yet");
  expect(notice).toBeGreaterThan(-1);
  expect(notice).toBeLessThan(html.indexOf('<div id="cart">'));

  const { window } = await checkout(
    { email: "ruth@example.com", ready: true, problems: [] },
    { takingPayments: false },
  );
  const doc = window.document;
  const pay = doc.getElementById("pay") as unknown as HTMLButtonElement;
  expect(pay.disabled).toBe(true);
  expect(doc.getElementById("said")?.textContent).toContain(
    "isn't taking payments online yet",
  );
});

/** And a shop that can still offers Pay on a ready basket. */
test("a shop that takes payments leaves Pay on", async () => {
  const html = cartPage("A shop");
  expect(html).not.toContain('<p class="note" role="status">');
  const { window } = await checkout({
    email: "ruth@example.com",
    ready: true,
    problems: [],
  });
  const pay = window.document.getElementById(
    "pay",
  ) as unknown as HTMLButtonElement;
  expect(pay.disabled).toBe(false);
});
