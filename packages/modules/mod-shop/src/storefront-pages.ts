import {
  type Credit,
  creditFooter,
  SENTRELLO_CREDIT,
} from "@sentrello/db/credit";
import {
  CUSTOMER_THEME_CSS,
  type CustomerTheme,
  customerThemeSwitch,
  themeAttribute,
} from "@sentrello/module-sdk";
import { ADDRESS_LABELS } from "./address-labels";
import type { Address } from "./schema-sales";
import { SUBDIVISIONS } from "./subdivisions";

/**
 * The shop this instance serves itself.
 *
 * The module is headless, and most businesses will put the storefront on their
 * own website. This is for the ones who have no website — a trade business
 * whose whole presence is a phone number — and for trying the thing out before
 * building anything. It is plain HTML with a little script, served from the
 * instance, and it uses exactly the same public API a customer's own
 * storefront would.
 *
 * Deliberately unstyled beyond the basics. It is a working shop, not a theme,
 * and a business that wants a designed one should build it against the API.
 */

/**
 * The countries this product is sold in.
 *
 * The same list that decides which tax regimes and statutory rules exist at all
 * — the United States, Canada, the United Kingdom and the European Union — so a
 * shop cannot take an address it has no idea how to tax.
 *
 * A business that needs somewhere else needs more than a line here: it needs
 * that country's tax rules, which is a decision rather than a list entry.
 */
export const COUNTRIES = [
  { code: "US", name: "United States" },
  { code: "CA", name: "Canada" },
  { code: "GB", name: "United Kingdom" },
  { code: "IE", name: "Ireland" },
  { code: "AT", name: "Austria" },
  { code: "BE", name: "Belgium" },
  { code: "BG", name: "Bulgaria" },
  { code: "HR", name: "Croatia" },
  { code: "CY", name: "Cyprus" },
  { code: "CZ", name: "Czechia" },
  { code: "DK", name: "Denmark" },
  { code: "EE", name: "Estonia" },
  { code: "FI", name: "Finland" },
  { code: "FR", name: "France" },
  { code: "DE", name: "Germany" },
  { code: "GR", name: "Greece" },
  { code: "HU", name: "Hungary" },
  { code: "IT", name: "Italy" },
  { code: "LV", name: "Latvia" },
  { code: "LT", name: "Lithuania" },
  { code: "LU", name: "Luxembourg" },
  { code: "MT", name: "Malta" },
  { code: "NL", name: "Netherlands" },
  { code: "PL", name: "Poland" },
  { code: "PT", name: "Portugal" },
  { code: "RO", name: "Romania" },
  { code: "SK", name: "Slovakia" },
  { code: "SI", name: "Slovenia" },
  { code: "ES", name: "Spain" },
  { code: "SE", name: "Sweden" },
];

export function html(value: string): string {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/*
 * In the shop's own convention, not the browser's and not America's.
 *
 * `en-US` for everybody printed a German shop's prices as `€24.00` — the way
 * you write a European figure when you are not in Europe. The seller set the
 * price, so the seller's country decides how it is written; `moneyLocale`
 * turns that country into a locale and falls back to `en-US` when a business
 * has not said where it is.
 */
export function money(
  cents: number,
  currency: string,
  locale = "en-US",
): string {
  return new Intl.NumberFormat(locale, {
    style: "currency",
    /*
     * dollar-default: not a currency decision — a crash guard. The shop's
     * currency is a notNull column, set to the business's own when the shop
     * is opened, so an empty string here means a row somebody edited by
     * hand. `Intl.NumberFormat` throws on one, and a storefront that 500s
     * is worse than a storefront with the wrong sign on it.
     */
    currency: currency || "USD",
  }).format(cents / 100);
}

const STYLE = `${CUSTOMER_THEME_CSS}
:root { color-scheme: light dark; --edge: color-mix(in srgb, currentColor 15%, transparent); }
* { box-sizing: border-box; }
body {
  font: 16px/1.55 system-ui, -apple-system, "Segoe UI", sans-serif;
  margin: 0; background: Canvas; color: CanvasText;
}
header, main, footer { max-width: 60rem; margin: 0 auto; padding: 1rem 1.25rem; }
/* Wrapping, on a phone. Side by side, a logo and a long business name left the
   name a column one word wide, six lines tall, and pushed Cart off the edge. */
header { display: flex; align-items: baseline; justify-content: space-between; gap: 1rem; }
header h1 { flex: 1 1 0; min-width: 0; overflow-wrap: anywhere; }
header h1 a { display: inline-flex; flex-wrap: wrap; align-items: center; gap: .6rem; }
header .head-tools { flex: none; }
header .logo { max-height: 2.5rem; max-width: 10rem; width: auto; }
/* Every link on the shop, not only the ones in the header.
   Scoped to the header, this left every product name and price rendering in
   the browser's own link colour: blue and underlined on the near-black a
   dark-mode browser paints, which is what an unstyled page looks like. */
a { color: inherit; text-decoration: none; }
a:hover { text-decoration: underline; }
h1 { font-size: 1.375rem; margin: 0; }
h2 { font-size: 1.125rem; margin: 0 0 .25rem; }
.grid { display: grid; gap: 1.5rem; grid-template-columns: repeat(auto-fill, minmax(14rem, 1fr)); }
.card { border: 1px solid var(--edge); border-radius: .75rem; overflow: hidden; }
.card img, .hero img { width: 100%; aspect-ratio: 1; object-fit: cover; display: block; }
.card div { padding: .75rem; }
.muted { opacity: .65; font-size: .875rem; }
/* What a thing is, as pairs. Two columns on a desktop, stacked on a phone,
   because a long value beside a long label is unreadable at 360px. */
.specs { display: grid; grid-template-columns: auto 1fr; gap: .25rem .75rem; margin: 1rem 0; }
.specs dt { opacity: .65; font-size: .875rem; }
.specs dd { margin: 0; font-size: .875rem; }
@media (max-width: 30rem) { .specs { grid-template-columns: 1fr; gap: 0 } .specs dd { margin-bottom: .5rem } }
.product { display: grid; gap: 2rem; grid-template-columns: minmax(0, 1fr) minmax(0, 1fr); }
/* A product with no picture gives the space back rather than holding half the
   page empty, which reads as an image that failed to load. */
.product:not(:has(.hero img)) { grid-template-columns: 1fr; }
.product:not(:has(.hero img)) .hero { display: none; }
@media (max-width: 40rem) { .product { grid-template-columns: 1fr; } }
/* The buy button, in whichever scheme the reader is using.
   It was #1a1a1a on white text: fine on paper, nearly invisible on a dark
   page, and it is the one control the whole storefront exists to offer.
   CanvasText on Canvas is the page's own ink and paper, so inverting them is
   legible in both and needs no media query. */
button, .button {
  font: inherit; padding: .625rem 1.125rem; border: 0; border-radius: .5rem;
  background: CanvasText; color: Canvas; cursor: pointer; text-decoration: none;
  display: inline-block;
}
button[disabled] { opacity: .5; cursor: not-allowed; }
select, input { font: inherit; padding: .5rem; border: 1px solid var(--edge); border-radius: .5rem; width: 100%; }
label { display: block; font-size: .875rem; margin: .75rem 0 .25rem; }
table { width: 100%; border-collapse: collapse; }
td, th { text-align: left; padding: .5rem 0; border-bottom: 1px solid var(--edge); }
td:last-child, th:last-child { text-align: right; }
.row { display: flex; gap: 1rem; align-items: center; justify-content: space-between; }
.error { color: light-dark(#b3261e, #ef8377); }
.note { border: 1px solid var(--edge); border-radius: .75rem; padding: 1rem; }
.head-tools { display: inline-flex; align-items: center; gap: .75rem; }
.credit { margin: 0; opacity: .65; font-size: .8125rem; }
`;

/**
 * `path` turns the light/dark switch on.
 *
 * The order page carries it, because that is a page a customer comes back to
 * and one of the sections their account links out to; the storefront itself
 * follows the reader's machine, as a shop on somebody's own website would.
 */
function page(
  title: string,
  shopName: string,
  body: string,
  opts: {
    theme?: CustomerTheme;
    path?: string;
    /**
     * Where this page lives, absolute, when the page is one a search engine is
     * invited to.
     *
     * The same claim the sitemap makes, from the same `requestOrigin`, because
     * a storefront can be reached on the instance's own hostname and on the
     * business's domain — and a product page that will not say which of the two
     * it is leaves a search engine to pick, which it does by splitting the two
     * and ranking neither. This is the fault the documentation site had until
     * 1.12.1; the shop is the half with money on it.
     */
    canonical?: string | null;
    /**
     * What a search result shows under the title.
     *
     * A shop's own words, from the product's `seoDescription` — a field that
     * has been stored, edited in the admin screen and served to the headless
     * API since the module shipped, while the page it names showed neither it
     * nor anything else.
     */
    description?: string | null;
    /**
     * The picture a shared link shows, absolute.
     *
     * Only on a page that has a canonical, which is the same thing as a page
     * worth sharing: the cart and an order page get neither.
     */
    image?: string | null;
    /**
     * The business's credit line, from `creditFor`. Left out, it is ours;
     * null is a business that removed it.
     */
    credit?: Credit | null;
    /** The mark beside the shop's name, from `shopLogo`. None, no picture. */
    logo?: string | null;
  } = {},
): string {
  /*
   * What a chat window, a social post or a messaging app shows when somebody
   * pastes a link to this page.
   *
   * The links module has done this since it shipped — a short link unfurls with
   * a title, a description and a picture — and the storefront, which is the
   * page people actually paste, had none of it. So a product shared anywhere
   * showed a bare URL.
   *
   * Built from what the page already says rather than from fields of its own:
   * the title is the title, the description is the description, and a second
   * source for either is a second thing to disagree.
   */
  const shared = opts.canonical
    ? [
        `<meta property="og:type" content="website">`,
        `<meta property="og:title" content="${html(title)}">`,
        `<meta property="og:url" content="${html(opts.canonical)}">`,
        opts.description
          ? `<meta property="og:description" content="${html(opts.description)}">`
          : "",
        opts.image
          ? `<meta property="og:image" content="${html(opts.image)}">`
          : "",
        `<meta name="twitter:card" content="${opts.image ? "summary_large_image" : "summary"}">`,
      ]
        .filter(Boolean)
        .join("\n")
    : "";

  return `<!doctype html>
<html lang="en"${themeAttribute(opts.theme)}>
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${html(title)}</title>
${opts.description ? `<meta name="description" content="${html(opts.description)}">\n` : ""}${opts.canonical ? `<link rel="canonical" href="${html(opts.canonical)}">\n` : ""}${shared ? `${shared}\n` : ""}<style>${STYLE}</style>
</head>
<body>
<header>
  <h1><a href="/shop">${
    /* Empty alt: the name is beside it, and saying it twice is noise. */
    opts.logo ? `<img class="logo" src="${html(opts.logo)}" alt="">` : ""
  }${html(shopName)}</a></h1>
  <span class="head-tools">
    <a href="/shop/cart" class="muted">Cart</a>
    ${opts.path ? customerThemeSwitch(opts.path, opts.theme) : ""}
  </span>
</header>
<main>${body}</main>
<footer>${creditFooter(opts.credit === undefined ? SENTRELLO_CREDIT : opts.credit)}</footer>
</body>
</html>`;
}

export interface ListedProduct {
  slug: string;
  name: string;
  priceFromCents: number | null;
  /**
   * With the alt text the shop wrote, which this page used to throw away.
   *
   * The product page has honoured it from the start and the listing never
   * carried it at all, so a shop that described every photograph got that
   * description on one of the two pages showing the photograph.
   */
  images: { id: string; alt?: string | null }[];
}

export function listingPage(
  shopName: string,
  currency: string,
  products: ListedProduct[],
  locale = "en-US",
  opts: {
    origin?: string | null;
    credit?: Credit | null;
    logo?: string | null;
  } = {},
): string {
  const cards = products
    .map(
      (p) => `<article class="card">
  <a href="/shop/${html(p.slug)}">
    ${
      p.images[0]
        ? `<img src="/api/shop/media/${html(p.images[0].id)}" alt="${html(p.images[0].alt ?? p.name)}">`
        : ""
    }
    <div>
      <h2>${html(p.name)}</h2>
      <span class="muted">${
        p.priceFromCents === null
          ? ""
          : money(p.priceFromCents, currency, locale)
      }</span>
    </div>
  </a>
</article>`,
    )
    .join("\n");

  return page(
    shopName,
    shopName,
    products.length === 0
      ? `<p class="muted">Nothing is for sale here yet.</p>`
      : `<div class="grid">${cards}</div>`,
    {
      credit: opts.credit,
      logo: opts.logo,
      canonical: opts.origin ? `${opts.origin}/shop` : null,
      // The first product's photograph stands in for the shop. Better than
      // nothing, which is what a shop link showed before.
      image:
        opts.origin && products[0]?.images[0]
          ? `${opts.origin}/api/shop/media/${products[0].images[0].id}`
          : null,
    },
  );
}

export interface ProductView {
  slug: string;
  name: string;
  description: string | null;
  /**
   * What a search engine and a shared link show, when the shop has said.
   *
   * Both fall back: a title to the product's name, a description to the first
   * line of the product's own description. A shop that has filled neither still
   * gets a page that says something about itself.
   */
  seoTitle?: string | null;
  seoDescription?: string | null;
  /** Set when the money is taken somewhere else, so there is nothing to add. */
  externalCheckoutUrl?: string | null;
  images: { id: string; alt: string | null }[];
  options: {
    id: string;
    name: string;
    values: { id: string; value: string }[];
  }[];
  variants: {
    id: string;
    name: string | null;
    priceCents: number;
    compareAtCents: number | null;
    optionValueIds: string[];
    available: boolean;
  }[];
  /** Facts about the thing, as its kind of thing defines them. */
  attributes?: { name: string; value: string }[];
}

export function productPage(
  shopName: string,
  currency: string,
  product: ProductView,
  locale = "en-US",
  opts: {
    origin?: string | null;
    credit?: Credit | null;
    logo?: string | null;
  } = {},
): string {
  const pickers = product.options
    .map(
      (
        option,
      ) => `<label for="opt-${html(option.id)}">${html(option.name)}</label>
<select id="opt-${html(option.id)}" data-option="${html(option.id)}">
  ${option.values
    .map((v) => `<option value="${html(v.id)}">${html(v.value)}</option>`)
    .join("")}
</select>`,
    )
    .join("\n");

  // The variants ride along as data so choosing an option can show its price
  // without a round trip. The price that is charged still comes from the
  // server, every time — this is only what the page displays.
  const data = JSON.stringify(product.variants);

  return page(
    product.seoTitle?.trim()
      ? product.seoTitle
      : `${product.name} — ${shopName}`,
    shopName,
    `<div class="product">
  <div class="hero">
    ${
      product.images[0]
        ? `<img src="/api/shop/media/${html(product.images[0].id)}" alt="${html(product.images[0].alt ?? product.name)}">`
        : ""
    }
  </div>
  <div>
    <h2>${html(product.name)}</h2>
    <p id="price" class="muted"></p>
    ${product.description ? `<p>${html(product.description)}</p>` : ""}
    ${
      /*
       * What it is, under what it costs.
       *
       * The business filled these in against its own vocabulary and the
       * storefront had no idea they existed, so a bookshop could record every
       * author and show none of them. A definition list rather than a table: it
       * is pairs, it reads as pairs on a phone, and a screen reader says them
       * as pairs.
       */
      product.attributes?.length
        ? `<dl class="specs">
  ${product.attributes
    .map((row) => `<dt>${html(row.name)}</dt><dd>${html(row.value)}</dd>`)
    .join("\n  ")}
</dl>`
        : ""
    }
    ${
      product.externalCheckoutUrl
        ? /*
           * Paid for somewhere else, so there is nothing to add.
           *
           * A distributor, a marketplace, a booking system the business
           * already runs. An Add button beside that link would take the money
           * twice and leave two records disagreeing about the sale.
           */
          `<p><a class="go" href="${html(product.externalCheckoutUrl)}">Buy it there</a></p>
    <p class="muted">This one is bought elsewhere.</p>`
        : `${pickers}
    <label for="qty">Quantity</label>
    <input id="qty" type="number" min="1" value="1">
    <p><button id="buy" type="button">Add to cart</button></p>
    <p id="said" class="muted"></p>`
    }
  </div>
</div>
<script>
// The buy controls are absent for a product bought elsewhere; without this the
// first getElementById below throws and the page's prices never render.
if (document.getElementById("buy")) {
const variants = ${data};
const currency = ${JSON.stringify(currency)};
const locale = ${JSON.stringify(locale)};
const format = (cents) => new Intl.NumberFormat(locale, { style: "currency", currency }).format(cents / 100);

function chosen() {
  const picked = [...document.querySelectorAll("[data-option]")].map((s) => s.value);
  if (picked.length === 0) return variants[0];
  return variants.find((v) => picked.every((id) => v.optionValueIds.includes(id)));
}

function show() {
  const variant = chosen();
  const price = document.getElementById("price");
  const buy = document.getElementById("buy");
  if (!variant) {
    price.textContent = "That combination is not available";
    buy.disabled = true;
    return;
  }
  price.textContent = format(variant.priceCents) + (variant.available ? "" : " — out of stock");
  buy.disabled = !variant.available;
}

document.querySelectorAll("[data-option]").forEach((s) => s.addEventListener("change", show));
show();

document.getElementById("buy").addEventListener("click", async () => {
  const variant = chosen();
  if (!variant) return;
  const said = document.getElementById("said");
  said.textContent = "Adding…";

  const token = localStorage.getItem("sentrello-basket");
  const quantity = Number(document.getElementById("qty").value) || 1;
  const res = token
    ? await fetch("/api/shop/storefront/checkout/" + token + "/lines", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ variantId: variant.id, quantity }),
      })
    : await fetch("/api/shop/storefront/checkout", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ variantId: variant.id, quantity }),
      });

  let body = await res.json().catch(() => ({}));
  /*
   * The basket this browser remembered is gone — paid for, cleaned up, or
   * simply from last week. That is not an error a customer should be shown and
   * certainly not one to stop on: start a new basket with the thing they just
   * asked for, which is what they wanted either way.
   */
  if (res.status === 404 && body.basketGone) {
    localStorage.removeItem("sentrello-basket");
    const again = await fetch("/api/shop/storefront/checkout", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ variantId: variant.id, quantity }),
    });
    body = await again.json().catch(() => ({}));
    if (again.ok && body.checkout) {
      localStorage.setItem("sentrello-basket", body.checkout.token);
      location.href = "/shop/cart";
      return;
    }
  }
  if (!res.ok && !body.checkout) {
    // The server's own words when it has any: "that is not for sale" and
    // "there are not enough left" are answers; "that did not work" is not.
    said.textContent = body.error || "The shop could not be reached";
    said.className = "error";
    return;
  }
  if (body.checkout) localStorage.setItem("sentrello-basket", body.checkout.token);
  location.href = "/shop/cart";
});
}
</script>`,
    {
      credit: opts.credit,
      logo: opts.logo,
      canonical: opts.origin ? `${opts.origin}/shop/${product.slug}` : null,
      /*
       * The shop's own sentence, or the first of the product's own. Truncated
       * because a search engine shows about 155 characters and a cut-off word
       * reads worse than a shorter sentence; `blurb` stops at a boundary.
       */
      description: blurb(product.seoDescription ?? product.description),
      image:
        opts.origin && product.images[0]
          ? `${opts.origin}/api/shop/media/${product.images[0].id}`
          : null,
    },
  );
}

/**
 * One line about a thing, for a search result.
 *
 * The description a shop writes is prose, sometimes with markup in it and often
 * several paragraphs. A meta description is one sentence of plain text, so tags
 * come out, whitespace collapses, and the cut lands on a space rather than
 * mid-word.
 */
function blurb(text: string | null | undefined): string | null {
  if (!text) return null;
  const flat = text
    .replace(/<[^>]*>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!flat) return null;
  if (flat.length <= 155) return flat;
  const cut = flat.slice(0, 155);
  const space = cut.lastIndexOf(" ");
  return `${(space > 80 ? cut.slice(0, space) : cut).trimEnd()}…`;
}

/**
 * The basket and the checkout on one page.
 *
 * Everything on it is drawn from the API rather than rendered here, because
 * the totals must be the server's — the same numbers a customer's own
 * storefront would get, computed in the same place.
 */
/** Said on the cart, above everything and again beside Pay. */
const NOT_TAKING_PAYMENTS =
  "This shop isn't taking payments online yet, so you can't check out here. Your cart is kept, so you can come back to it.";

export function cartPage(
  shopName: string,
  locale = "en-US",
  opts: {
    credit?: Credit | null;
    logo?: string | null;
    /*
     * Whether a payment processor is connected. Without one the shopper used
     * to fill in the whole checkout and learn only at Pay that it could not
     * be paid for, so the page says so before anything is typed.
     */
    takingPayments?: boolean;
    /**
     * The shop's own country, which an address starts from until the shopper
     * picks another. A shop in York asked its own customers for a "State" and
     * a "ZIP code" until they had saved an address.
     */
    homeCountry?: string | null;
  } = {},
): string {
  const takingPayments = opts.takingPayments !== false;
  return page(
    `Cart — ${shopName}`,
    shopName,
    `${takingPayments ? "" : `<p class="note" role="status">${NOT_TAKING_PAYMENTS}</p>`}
<div id="cart"><p class="muted">Loading…</p></div>
<script>
const TAKING_PAYMENTS = ${JSON.stringify(takingPayments)};
// A basket opened by an embed on another site arrives in the fragment, which
// never reaches a server log; otherwise it is the one this browser already has.
const fromLink = location.hash.replace(/^#/, "");
if (fromLink) localStorage.setItem("sentrello-basket", fromLink);
const token = localStorage.getItem("sentrello-basket");
/* The countries this shop will take an address in, written into the page.

   It has to be written in rather than referred to: this script is a string the
   server sends, so a name from the module around it does not exist by the time
   a browser runs it. Referring to one threw "COUNTRIES is not defined" on the
   first basket that needed delivering — which is every physical order — and the
   page died before it drew the Pay button. */
const COUNTRIES = ${JSON.stringify(COUNTRIES)};
/* The states and provinces that decide a tax rate, written in for the same
   reason the countries are. A box asking for free text is what charged a
   customer who typed "New York" nothing at all, against a rate recorded as
   "NY": no matching row, no country-wide row behind it, and a zero that read
   exactly like a business with no nexus in that state. */
const SUBDIVISIONS = ${JSON.stringify(SUBDIVISIONS)};
/* What this country calls the three fields under the street line, written in
   for the same reason the other two lists are. The default is American — the
   country select sits below these labels, so they are drawn before anybody has
   said where they are, and the US is the market this is sold into first. */
const ADDRESS_LABELS = ${JSON.stringify(ADDRESS_LABELS)};
const HOME_COUNTRY = ${JSON.stringify((opts.homeCountry ?? "").toUpperCase())};
function addressLabels(country) {
  return ADDRESS_LABELS[(country || "").toUpperCase()] || ADDRESS_LABELS.US;
}
function regionControl(id, country, value) {
  const list = SUBDIVISIONS[country || ""];
  if (!list) return '<input id="' + id + '" value="' + (value || "") + '">';
  return '<select id="' + id + '"><option value="">Choose a state or province</option>' +
    list.map((s) =>
      '<option value="' + s.code + '"' + (value === s.code ? " selected" : "") + '>' +
      s.name + '</option>').join("") +
    '</select>';
}
const locale = ${JSON.stringify(locale)};
const format = (cents, currency) =>
  // dollar-default: the crash guard again, in the browser this time.
  new Intl.NumberFormat(locale, { style: "currency", currency: currency || "USD" }).format(cents / 100);
const el = document.getElementById("cart");

async function load() {
  if (!token) {
    el.innerHTML = '<p class="muted">Your cart is empty. <a href="/shop">Keep looking</a>.</p>';
    return null;
  }
  const res = await fetch("/api/shop/storefront/checkout/" + token);
  if (!res.ok) {
    localStorage.removeItem("sentrello-basket");
    el.innerHTML = '<p class="muted">That cart has gone. <a href="/shop">Start again</a>.</p>';
    return null;
  }
  const { checkout } = await res.json();
  draw(checkout);
  return checkout;
}

function draw(c) {
  const t = c.totals;
  /* The address is labelled in the shopper's own convention, or the shop's
     until they say otherwise. */
  const shipTo = (c.shippingAddress||{}).country || HOME_COUNTRY;
  const labels = addressLabels(shipTo);
  /* The rows have to add up to the figure on the button, and twice they did
     not. A shop quoting gross shows line prices with the tax already inside
     them, and a Tax row underneath added it a second time — a UK cart read
     about a fifth over what it charged. And the discount counts a
     free-delivery code while the shipping figure has already had it taken
     off, so the same delivery came off twice.

     Delivery is therefore derived from the total rather than read off the
     shipping figure: it is whatever is left once the goods and the discount
     are accounted for, which is the rate's own price in both kinds of shop.
     Tax is stated rather than added when it is already in the prices. */
  const goodsCents = c.lines.reduce((sum, l) => sum + l.quantity * l.unitPriceCents, 0);
  const deliveryCents = t.totalCents - (goodsCents - t.discountCents) -
    (c.pricesIncludeTax ? 0 : t.taxCents);
  el.innerHTML =
    '<table><tbody>' +
    c.lines.map((l) =>
      '<tr><td>' + l.name + ' × ' + l.quantity + '</td><td>' +
      format(l.quantity * l.unitPriceCents, c.currency) + '</td></tr>').join("") +
    '</tbody><tfoot>' +
    (t.discountCents ? '<tr><td>Discount</td><td>−' + format(t.discountCents, c.currency) + '</td></tr>' : '') +
    (deliveryCents ? '<tr><td>Delivery</td><td>' + format(deliveryCents, c.currency) + '</td></tr>' : '') +
    (t.taxCents ? '<tr><td>' + (c.pricesIncludeTax ? 'Includes tax' : 'Tax') + '</td><td>' + format(t.taxCents, c.currency) + '</td></tr>' : '') +
    '<tr><th>Total</th><th>' + format(t.totalCents, c.currency) + '</th></tr>' +
    '</tfoot></table>' +
    '<div class="note" style="margin-top:1.5rem">' +
    '<label for="email">Email</label><input id="email" type="email" value="' + (c.email || "") + '">' +
    /*
     * Where it is going, asked whenever anything in the basket is posted.
     *
     * The shop decides that from the products themselves, so the block is
     * drawn the first time the page loads. It used to be gated on delivery
     * rates having been found — which needs the country — so nobody was ever
     * asked, and the money was taken anyway. A download or a service is not
     * posted and is still not asked: six fields of friction for nothing.
     */
    (c.needsAddress
      ? '<label for="name">Name</label><input id="name" value="' + ((c.shippingAddress||{}).name || "") + '">' +
        '<label for="line1">Address</label><input id="line1" value="' + ((c.shippingAddress||{}).line1 || "") + '">' +
        '<label for="city">' + labels.city + '</label><input id="city" value="' + ((c.shippingAddress||{}).city || "") + '">' +
        '<label for="region">' + labels.region + '</label>' +
        regionControl("region", shipTo, (c.shippingAddress||{}).region) +
        '<label for="postal">' + labels.postal + '</label><input id="postal" value="' + ((c.shippingAddress||{}).postalCode || "") + '">' +
        /*
         * A list rather than a box asking for two letters.
         *
         * "Country (two letters)" is a developer asking a customer for an ISO
         * code, and the customer who types "UK" — which is not one — gets no
         * delivery options and no idea why. The list is the markets this
         * product is sold in, which is the same list that decides which tax
         * rules exist at all.
         */
        '<label for="country">Country</label><select id="country">' +
        '<option value="">Choose a country</option>' +
        COUNTRIES.map((country) =>
          '<option value="' + country.code + '"' +
          (shipTo === country.code ? " selected" : "") +
          '>' + country.name + '</option>').join("") +
        '</select>' +
        '<p><button type="button" id="save">Save address</button></p>'
      : '') +
    /*
     * Where you are, for a basket with nothing to post.
     *
     * One dropdown, and a second only where the shop taxes that country by
     * state or province. A download does not need six fields of address — but
     * it does need this: VAT on a digital supply is due where the customer is
     * in the EU and the UK, and without an answer the sale used to go out
     * zero-rated with an invoice saying as much.
     */
    (c.needsCountry
      ? '<label for="place">Where are you?</label><select id="place">' +
        '<option value="">Choose a country</option>' +
        COUNTRIES.map((country) =>
          '<option value="' + country.code + '"' +
          (((c.billingAddress||{}).country || "") === country.code ? " selected" : "") +
          '>' + country.name + '</option>').join("") +
        '</select>' +
        (c.needsRegion
          ? '<label for="placeRegion">State or province</label>' +
            regionControl("placeRegion", (c.billingAddress||{}).country, (c.billingAddress||{}).region)
          : '') +
        '<p><button type="button" id="savePlace">Save</button>' +
        /* Standing by an answer the connection disagrees with. Shown only when
           there is something to stand by, because a confirm button on a page
           with nothing in dispute is a button people press without reading. */
        (c.place && c.place.basis === "declared" && c.problems.some((p) => p.indexOf("connecting from") !== -1)
          ? ' <button type="button" id="confirmPlace">That is where I am</button>'
          : '') +
        '</p>'
      : '') +
    (c.shipping.options.length
      ? '<label for="rate">Delivery</label><select id="rate">' +
        (c.shipping.chosen ? "" : '<option value="">Choose a delivery option</option>') +
        c.shipping.options.map((o) =>
          '<option value="' + o.id + '"' + (c.shipping.chosen === o.id ? " selected" : "") + '>' +
          o.name + " — " + format(o.priceCents, c.currency) + '</option>').join("") +
        '</select>'
      : '') +
    /* A sale nobody typed a code for reports a code of null, and the word
       "null" is what a shopper read in the box where their code would be.
       (No backticks in here: this whole script is a template literal.) */
    '<label for="code">Discount code</label><input id="code" value="' + ((c.discount && c.discount.code) || "") + '">' +
    '<p><button type="button" id="apply">Apply code</button></p>' +
    '</div>' +
    /* Each one a sentence of its own: joined as they come, the second began
       in lowercase ("an email address is needed. a delivery address…"). */
    (c.problems.length ? '<p class="muted">' + c.problems.map((p) => p.charAt(0).toUpperCase() + p.slice(1)).join(". ") + '.</p>' : '') +
    // Where the processor's own card fields go, when it has them. Empty and
    // out of the way until there is something to put in it.
    '<div id="card"></div>' +
    '<p><button type="button" id="pay"' + (c.ready && TAKING_PAYMENTS ? "" : " disabled") + '>Pay ' + format(t.totalCents, c.currency) + '</button></p>' +
    '<p id="said" class="muted">' + (TAKING_PAYMENTS ? "" : ${JSON.stringify(NOT_TAKING_PAYMENTS)}) + '</p>';

  /*
   * The email saves itself, and does not wait for the address button.
   *
   * It used to be sent only by "Save address" — so a basket with nothing to
   * deliver, which has no address block and therefore no button, had no way to
   * set an email at all. No email means the basket is never ready, which means
   * the Pay button is disabled for ever with no explanation. A shop selling
   * downloads could not take a single order.
   */
  document
    .getElementById("email")
    .addEventListener("change", (e) => patch({ email: e.target.value }));

  /*
   * Guarded, because the address block is not always drawn. Without this the
   * whole script threw on a basket with nothing to post — taking the discount
   * code and the Pay button with it, and leaving a checkout that looked fine
   * and did nothing at all.
   */
  const save = document.getElementById("save");
  if (save) {
    save.addEventListener("click", () => patch({
      email: document.getElementById("email").value,
      shippingAddress: {
        name: document.getElementById("name").value,
        line1: document.getElementById("line1").value,
        city: document.getElementById("city").value,
        region: document.getElementById("region").value,
        postalCode: document.getElementById("postal").value,
        country: document.getElementById("country").value,
      },
    }));
  }

  const savePlace = document.getElementById("savePlace");
  if (savePlace) {
    savePlace.addEventListener("click", () => patch({
      billingAddress: {
        country: document.getElementById("place").value,
        region: (document.getElementById("placeRegion") || {}).value || "",
      },
    }));
  }
  const confirmPlace = document.getElementById("confirmPlace");
  if (confirmPlace) {
    confirmPlace.addEventListener("click", () => patch({ confirmPlace: true }));
  }

  /* Picking a country swaps the box beside it for that country's own list,
     without a round trip. The UK and the EU keep a free-text box: a region
     there is an address line and never a rate. */
  const countryPicked = document.getElementById("country");
  if (countryPicked) {
    countryPicked.addEventListener("change", () => {
      const box = document.getElementById("region");
      if (box) box.outerHTML = regionControl("region", countryPicked.value, "");
      /* And the words beside the boxes, which are as country-specific as the
         box itself: a shopper who picks the United Kingdom should be asked for
         a postcode, not a ZIP code. */
      const words = addressLabels(countryPicked.value);
      ["city", "region", "postal"].forEach((id) => {
        const lab = document.querySelector('label[for="' + id + '"]');
        if (lab) lab.textContent = words[id];
      });
    });
  }

  const rate = document.getElementById("rate");
  if (rate) rate.addEventListener("change", () => patch({ shippingRateId: rate.value }));

  document.getElementById("apply").addEventListener("click", async () => {
    const res = await fetch("/api/shop/storefront/checkout/" + token + "/code", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ code: document.getElementById("code").value }),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) { say(body.error || "That code was not accepted"); return; }
    draw(body.checkout);
  });

  /*
   * Paying without leaving this page, where the processor can do it.
   *
   * "inPage" asks for the card fields to be put here instead of a page
   * somewhere else. What comes back is a secret good for this one payment,
   * which the processor's own script turns into an iframe of card fields —
   * the details are typed into that frame and never touch this page or this
   * server, which is the only reason doing it this way is acceptable at all.
   *
   * A processor with no such flow answers with a URL instead, and the buyer is
   * sent there exactly as before. So is a shop whose processor is reachable but
   * whose script is not: nothing here assumes the network cooperated.
   */
  let stripe = null;
  let element = null;
  let paying = null;

  function loadStripe() {
    if (window.Stripe) return Promise.resolve(true);
    return new Promise((resolve) => {
      const tag = document.createElement("script");
      // Stripe's own terms require their script to be served by them, which is
      // also how a security fix reaches every shop without anybody updating.
      tag.src = "https://js.stripe.com/v3/";
      tag.onload = () => resolve(Boolean(window.Stripe));
      tag.onerror = () => resolve(false);
      document.head.appendChild(tag);
    });
  }

  async function payHere(started) {
    if (!(await loadStripe())) {
      say("The payment form could not be loaded. Please try again.");
      return false;
    }
    stripe = window.Stripe(started.publicKey);
    element = stripe.elements({ clientSecret: started.clientSecret });
    element.create("payment").mount("#card");
    paying = started;
    say("");
    const button = document.getElementById("pay");
    button.textContent = "Pay now";
    return true;
  }

  document.getElementById("pay").addEventListener("click", async () => {
    const button = document.getElementById("pay");

    // Second press: the fields are on the screen and filled in.
    if (paying && stripe && element) {
      button.disabled = true;
      say("Taking the payment…");
      const done = await stripe.confirmPayment({
        elements: element,
        confirmParams: { return_url: paying.returnUrl },
        redirect: "if_required",
      });
      if (done.error) {
        // The processor's own words: "your card was declined" is more use than
        // anything this page could invent.
        say(done.error.message || "That payment did not go through");
        button.disabled = false;
        return;
      }
      localStorage.removeItem("sentrello-basket");
      localStorage.setItem("sentrello-order", paying.orderToken);
      location.href = paying.returnUrl;
      return;
    }

    say("One moment…");
    button.disabled = true;
    const res = await fetch("/api/shop/storefront/checkout/" + token + "/pay", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ inPage: true }),
    });
    const body = await res.json().catch(() => ({}));
    button.disabled = false;
    if (!res.ok) { say(body.error || "That did not work"); return; }

    if (body.clientSecret) {
      if (await payHere(body)) return;
      // The script would not load. The order exists and is unpaid, so say so
      // rather than leaving somebody pressing a button that does nothing.
      say("The payment form could not be loaded. Please try again.");
      return;
    }

    localStorage.removeItem("sentrello-basket");
    localStorage.setItem("sentrello-order", body.orderToken);
    location.href = body.url;
  });
}

async function patch(changes) {
  const res = await fetch("/api/shop/storefront/checkout/" + token, {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(changes),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) { say(body.error || "That did not work"); return; }
  /* Kept across the redraw. The email saves the moment it changes, and the
     redraw that follows emptied the name and address the shopper was half
     way through typing, which had not been saved yet. Only a box the redraw
     left empty gets its typing back, so a saved value still wins. */
  const typed = {};
  for (const box of el.querySelectorAll("input, select")) {
    if (box.id) typed[box.id] = box.value;
  }
  const focused = document.activeElement && document.activeElement.id;
  draw(body.checkout);
  for (const id in typed) {
    const box = document.getElementById(id);
    if (box && !box.value && typed[id]) box.value = typed[id];
  }
  if (focused && document.getElementById(focused)) {
    document.getElementById(focused).focus();
  }
}

function say(text) {
  const said = document.getElementById("said");
  if (said) said.textContent = text;
}

load();
</script>`,
    opts,
  );
}

export interface OrderView {
  number: string;
  status: string;
  currency: string;
  totalCents: number;
  placedAt: Date | string;
  shippingAddress: Address | null;
  lines: { name: string; quantity: number; unitPriceCents: number }[];
  downloads: { token: string; expired: boolean }[];
  tracking: {
    carrier: string | null;
    number: string | null;
    url: string | null;
  }[];
  /*
   * No account link here, on purpose. Whoever holds this page proved nothing
   * about the address on the order, and the contact behind it was matched by
   * that address — see the test "an order page never carries the account link
   * of the contact its email matched". The paid email carries it instead.
   */
}

export function orderPage(
  shopName: string,
  order: OrderView,
  paidJustNow: boolean,
  opts: {
    theme?: CustomerTheme;
    path?: string;
    locale?: string;
    credit?: Credit | null;
    logo?: string | null;
  } = {},
): string {
  const said =
    order.status === "pending"
      ? paidJustNow
        ? "Thank you. We are waiting for the payment to confirm — this page will show it once it does."
        : "This order has not been paid for yet."
      : order.status === "refunded"
        ? "This order has been refunded."
        : "Thank you. This order has been paid for.";

  return page(
    `Order ${order.number} — ${shopName}`,
    shopName,
    `<h2>Order ${html(order.number)}</h2>
<p>${html(said)}</p>
<table><tbody>
${order.lines
  .map(
    (l) =>
      `<tr><td>${html(l.name)} × ${l.quantity}</td><td>${money(
        l.quantity * l.unitPriceCents,
        order.currency,
        opts.locale,
      )}</td></tr>`,
  )
  .join("")}
</tbody><tfoot><tr><th>Total</th><th>${money(order.totalCents, order.currency, opts.locale)}</th></tr></tfoot></table>
${
  order.downloads.length
    ? `<h2 style="margin-top:2rem">Your files</h2><ul>${order.downloads
        .map((d) =>
          d.expired
            ? `<li class="muted">A link has expired — ask us for another.</li>`
            : `<li><a href="/api/shop/download/${html(d.token)}">Download</a></li>`,
        )
        .join("")}</ul>`
    : ""
}
${
  order.tracking.length
    ? `<h2 style="margin-top:2rem">On its way</h2><ul>${order.tracking
        .map(
          (t) =>
            `<li>${html(t.carrier ?? "Tracking")}: ${
              t.url
                ? `<a href="${html(t.url)}">${html(t.number ?? "track")}</a>`
                : html(t.number ?? "")
            }</li>`,
        )
        .join("")}</ul>`
    : ""
}`,
    opts,
  );
}

/**
 * Confirming a shop account from the link in its email.
 *
 * A form rather than a click, because mail scanners follow links; and a
 * password box, because the link alone proves the inbox and not that the inbox
 * is who signed up. See `customer-accounts.ts`.
 */
export function confirmAccountPage(
  shopName: string,
  opts: {
    state: "ask" | "wrong" | "done" | "gone";
    action: string;
    email: string | null;
    credit?: Credit | null;
    logo?: string | null;
  },
): string {
  const form = `<form method="post" action="${html(opts.action)}">
  <p><label for="password">Password</label><br>
  <input id="password" name="password" type="password" autocomplete="current-password" required></p>
  <p><button type="submit">Confirm my account</button></p>
</form>`;
  const body =
    opts.state === "done"
      ? "<h2>Confirmed</h2><p>Your account is ready. Sign in on the shop's website to see your orders.</p>"
      : opts.state === "gone"
        ? "<h2>This link no longer works</h2><p>It has been used, or it has expired. Sign up again on the shop's website and a fresh one will be sent.</p>"
        : `<h2>Confirm your account</h2>
<p>${opts.email ? `For ${html(opts.email)}. ` : ""}Enter the password you chose when you signed up.</p>
${opts.state === "wrong" ? '<p class="muted" role="alert">That is not the password this account was made with.</p>' : ""}
${form}`;
  return page("Confirm your account", shopName, body, {
    credit: opts.credit,
    logo: opts.logo,
  });
}
