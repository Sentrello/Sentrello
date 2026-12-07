import { and, asc, db, eq, inArray } from "@sentrello/db";
import { dayIn } from "@sentrello/db/day";
import {
  asFlag,
  asTextOrNothing,
  asWholeNumber,
} from "@sentrello/db/request-values";
import { asText } from "@sentrello/db/text-columns";
import { timezoneFor } from "@sentrello/db/timezone";
import type { ModuleContext, RouteContext } from "@sentrello/module-sdk";
import { HONEYPOT_FIELD, looksAutomated } from "@sentrello/module-sdk";
import { catalogueFor, priceIn } from "./catalogue";
import {
  applyCode,
  checkoutByToken,
  cleanAddress,
  createCheckout,
  ipCountryOf,
  REFUSAL_TEXT,
  regionFor,
  setLine,
  viewCheckout,
} from "./checkout";
import { freeToSellFor } from "./inventory";
import { shopLogo } from "./media";
import { activeAccount } from "./payments";
import { availability } from "./preorder";
import { limited, openShop } from "./public-shop";
import {
  shopCategories,
  shopMedia,
  shopProductCollections,
  shopProducts,
  shopVariants,
} from "./schema";
import { shopCheckouts } from "./schema-sales";
import { settingsFor } from "./settings";

/**
 * The shop as a stranger sees it.
 *
 * This is the headless half: JSON in, JSON out, answered only for the sites
 * the business listed. A storefront can be their existing website on their own
 * domain, a page built by their designer, or the plain one this module serves
 * — none of them are this module's business, which is the point.
 *
 * Nothing here needs a session. What guards it instead: the allow-list of
 * origins, a rate limit, a honeypot on anything that writes, and the rule that
 * every price is computed here and none arrives from the caller.
 */

/**
 * A basket that is no longer there.
 *
 * `c.notFound()` answers in plain text, and every other reply on this API is
 * JSON — so a storefront doing the obvious thing, reading `body.error`, gets an
 * exception instead and falls back to whatever it says when it cannot reach the
 * shop at all. A customer whose basket expired was told the shop was down.
 *
 * Baskets go for ordinary reasons: it was paid for, it was cleaned up, the
 * browser kept a token from last week. The honest answer says so, and says it
 * in the shape the caller is already parsing.
 */
/**
 * Something the storefront asked for that is not there.
 *
 * With the headers, and that is the whole point of it existing. A 404 with no
 * `access-control-allow-origin` is reported by every browser as "blocked by
 * CORS policy" — so a site asking for a product whose slug has a typo in it is
 * told its domain is not allowed, which is a different problem with a different
 * fix and a long afternoon between them. It was met the first time this was
 * tried from another origin.
 */
function missing(
  c: RouteContext,
  headers: Record<string, string>,
  what: string,
) {
  return c.json({ error: `no such ${what}` }, 404, headers);
}

function gone(c: RouteContext, headers: Record<string, string>) {
  return c.json(
    { error: "that cart has gone", basketGone: true },
    404,
    headers,
  );
}

export function registerStorefrontApi(ctx: ModuleContext) {
  /** Preflight, for a storefront on another domain. */
  ctx.app.options("/api/shop/storefront/*", async (c: RouteContext) => {
    const allowed = await openShop(c);
    if (!allowed) return c.notFound();
    return new Response(null, { status: 204, headers: allowed.headers });
  });

  /** The shop itself: name, currency, and whether tax is inside the prices. */
  ctx.app.get("/api/shop/storefront/shop", async (c: RouteContext) => {
    const allowed = await openShop(c);
    if (!allowed) return c.notFound();
    const settings = await settingsFor(allowed.orgId);

    const categories = await db
      .select({
        id: shopCategories.id,
        kind: shopCategories.kind,
        name: shopCategories.name,
        slug: shopCategories.slug,
        parentId: shopCategories.parentId,
      })
      .from(shopCategories)
      .where(eq(shopCategories.organizationId, allowed.orgId))
      .orderBy(asc(shopCategories.position), asc(shopCategories.name));

    return c.json(
      {
        name: settings.name,
        /*
         * The shop's logo, or the business's from its invoices, as a path on
         * this instance like every picture this API hands out. Null when
         * there is neither.
         */
        logoUrl: await shopLogo(allowed.orgId),
        currency: settings.currency,
        pricesIncludeTax: settings.pricesIncludeTax,
        /*
         * Whether there is a hosted basket page to send somebody to.
         *
         * The cart element's Checkout link was hard-coded to `/shop/cart`,
         * which the host serves only while the hosted storefront is switched
         * on — and the page that documents the element recommends switching
         * it off once a business has built its own front end. So the
         * documented combination produced a 404 on the one button that takes
         * the money. The element asks now, and says so instead of linking
         * into nothing. Found 2026-09-28.
         */
        hostedStorefront: settings.hostedStorefront,
        /*
         * Whether Pay can work at all. A storefront built on this API can
         * tell a shopper before they fill in a checkout, rather than at the
         * 503 the pay route answers with no processor connected.
         */
        takingPayments: (await activeAccount(allowed.orgId)) !== null,
        categories: categories.filter((r) => r.kind === "category"),
        collections: categories.filter((r) => r.kind === "collection"),
      },
      200,
      allowed.headers,
    );
  });

  /**
   * What is for sale.
   *
   * Published products only, and only the fields a storefront draws. Cost
   * price, stock counts and margins are the business's own and never leave the
   * admin, whatever the storefront asks for.
   */
  ctx.app.get("/api/shop/storefront/products", async (c: RouteContext) => {
    const allowed = await openShop(c);
    if (!allowed) return c.notFound();

    const currency = (
      c.req.query("currency") ?? (await settingsFor(allowed.orgId)).currency
    ).toUpperCase();

    let rows = await db
      .select()
      .from(shopProducts)
      .where(
        and(
          eq(shopProducts.organizationId, allowed.orgId),
          eq(shopProducts.status, "published"),
        ),
      )
      .orderBy(asc(shopProducts.name));

    /**
     * What somebody typed, matched against what they can see.
     *
     * Filtered here rather than in the browser because a shop with four
     * hundred products would otherwise send all four hundred to answer one
     * word — and the element that uses this is meant to sit in a header, where
     * it is loaded on every page of somebody's site.
     *
     * Name and description only. A search that matched an internal SKU or a
     * supplier's note would be answering a public question with the shop's own
     * records.
     */
    const q = (c.req.query("q") ?? "").trim().toLowerCase();
    if (q) {
      rows = rows.filter(
        (p) =>
          p.name.toLowerCase().includes(q) ||
          (p.description ?? "").toLowerCase().includes(q),
      );
    }

    /*
     * `collection=` is the same question under the other word.
     *
     * The embed sends whichever attribute the tag carries, and the published
     * page documents both — and this read only `category`, so a tag written
     * the documented way silently rendered the whole catalogue. The lookup
     * below already branches on what it finds, a category or a collection, so
     * the two names have only ever needed to arrive at the same place. Found
     * 2026-09-28.
     */
    const category = c.req.query("category") ?? c.req.query("collection");
    if (category) {
      const [found] = await db
        .select({ id: shopCategories.id, kind: shopCategories.kind })
        .from(shopCategories)
        .where(
          and(
            eq(shopCategories.organizationId, allowed.orgId),
            eq(shopCategories.slug, category),
          ),
        )
        .limit(1);
      if (!found) return c.json({ products: [] }, 200, allowed.headers);

      if (found.kind === "collection") {
        const inCollection = await db
          .select({ productId: shopProductCollections.productId })
          .from(shopProductCollections)
          .where(eq(shopProductCollections.collectionId, found.id));
        const ids = new Set(inCollection.map((r) => r.productId));
        rows = rows.filter((p) => ids.has(p.id));
      } else {
        rows = rows.filter((p) => p.categoryId === found.id);
      }
    }

    return c.json(
      { products: await publicProducts(rows, currency, allowed.orgId) },
      200,
      allowed.headers,
    );
  });

  ctx.app.get(
    "/api/shop/storefront/products/:slug",
    async (c: RouteContext) => {
      const allowed = await openShop(c);
      if (!allowed) return c.notFound();

      const [product] = await db
        .select()
        .from(shopProducts)
        .where(
          and(
            eq(shopProducts.organizationId, allowed.orgId),
            eq(shopProducts.slug, c.req.param("slug") ?? ""),
            eq(shopProducts.status, "published"),
          ),
        )
        .limit(1);
      if (!product) return missing(c, allowed.headers, "product");

      const currency = (
        c.req.query("currency") ?? (await settingsFor(allowed.orgId)).currency
      ).toUpperCase();
      const [view] = await publicProducts([product], currency, allowed.orgId);
      return c.json({ product: view }, 200, allowed.headers);
    },
  );

  // --- the basket ------------------------------------------------------------

  ctx.app.post("/api/shop/storefront/checkout", async (c: RouteContext) => {
    const allowed = await openShop(c);
    if (!allowed) return c.notFound();
    if (limited(c)) {
      return c.json({ error: "too many requests" }, 429, allowed.headers);
    }

    const body = (await c.req.json().catch(() => ({}))) as Record<
      string,
      unknown
    >;
    // Accepted and ignored, exactly as the forms module does it: a bot that is
    // told it failed simply tries again.
    if (looksAutomated(body)) {
      return c.json({ ok: true }, 202, allowed.headers);
    }

    const country = asTextOrNothing(body.country, "country");
    const email = asTextOrNothing(body.email, "email");
    const variantId = asTextOrNothing(body.variantId, "variantId");
    const quantity = asWholeNumber(body.quantity, "quantity", 1);
    const region = await regionFor(allowed.orgId, { country });
    const checkout = await createCheckout(allowed.orgId, {
      email,
      origin: c.req.header("origin") ?? null,
      currency: region?.currency,
      // One of the two things that place a customer for a digital sale, and
      // the only one they do not have to type. Taken when the basket opens.
      ipCountry: ipCountryOf(c.req.raw.headers),
    });

    if (variantId !== null) {
      const added = await setLine(checkout, variantId, quantity);
      if ("error" in added) {
        return c.json({ error: added.error }, 400, allowed.headers);
      }
    }

    return c.json(
      { checkout: await viewCheckout(checkout) },
      201,
      allowed.headers,
    );
  });

  ctx.app.get(
    "/api/shop/storefront/checkout/:token",
    async (c: RouteContext) => {
      const allowed = await openShop(c);
      if (!allowed) return c.notFound();

      const checkout = await checkoutByToken(
        allowed.orgId,
        c.req.param("token") ?? "",
      );
      if (!checkout) return gone(c, allowed.headers);
      return c.json(
        { checkout: await viewCheckout(checkout) },
        200,
        allowed.headers,
      );
    },
  );

  /** Add, change or remove a line. Quantity zero takes it out. */
  ctx.app.post(
    "/api/shop/storefront/checkout/:token/lines",
    async (c: RouteContext) => {
      const allowed = await openShop(c);
      if (!allowed) return c.notFound();
      if (limited(c)) {
        return c.json({ error: "too many requests" }, 429, allowed.headers);
      }

      const checkout = await checkoutByToken(
        allowed.orgId,
        c.req.param("token") ?? "",
      );
      if (!checkout) return gone(c, allowed.headers);

      const body = (await c.req.json().catch(() => ({}))) as Record<
        string,
        unknown
      >;
      if (typeof body.variantId !== "string") {
        return c.json({ error: "variantId is required" }, 400, allowed.headers);
      }
      const quantity = asWholeNumber(body.quantity, "quantity", 1);

      const done = await setLine(checkout, body.variantId, quantity);
      if ("error" in done) {
        return c.json({ error: done.error }, 400, allowed.headers);
      }
      return c.json(
        { checkout: await viewCheckout(checkout) },
        200,
        allowed.headers,
      );
    },
  );

  /** Email, addresses, delivery option and note, in one call. */
  ctx.app.patch(
    "/api/shop/storefront/checkout/:token",
    async (c: RouteContext) => {
      const allowed = await openShop(c);
      if (!allowed) return c.notFound();
      if (limited(c)) {
        return c.json({ error: "too many requests" }, 429, allowed.headers);
      }

      const checkout = await checkoutByToken(
        allowed.orgId,
        c.req.param("token") ?? "",
      );
      if (!checkout) return gone(c, allowed.headers);

      const body = (await c.req.json().catch(() => ({}))) as Record<
        string,
        unknown
      >;
      const patch: Record<string, unknown> = { updatedAt: new Date() };

      const email = asTextOrNothing(body.email, "email");
      if (email !== null) patch.email = email.trim().slice(0, 200) || null;
      if (body.shippingAddress !== undefined) {
        patch.shippingAddress = cleanAddress(body.shippingAddress);
        // Changing where it is going changes what delivery costs, so a
        // previously chosen option is dropped rather than silently kept at a
        // price that was quoted for somewhere else.
        patch.shippingRateId = null;
      }
      if (body.billingAddress !== undefined) {
        patch.billingAddress = cleanAddress(body.billingAddress);
        // A confirmation belongs to the answer it confirmed. Choosing a
        // different country asks the question again rather than inheriting a
        // yes given about somewhere else.
        patch.placeConfirmed = false;
      }
      /*
       * Standing by a country that disagrees with the connection.
       *
       * The rule for contradictory evidence is to go back to the customer,
       * not to pick whichever item is easier to read. This is them having
       * answered; both items stay on the order either way.
       */
      if (asFlag(body.confirmPlace, "confirmPlace", false))
        patch.placeConfirmed = true;
      // A basket resumed from somewhere else is a fresh sighting, and a stale
      // one is worse than none: it would contradict a country that is right.
      const seen = ipCountryOf(c.req.raw.headers);
      if (seen) patch.ipCountry = seen;
      const note = asTextOrNothing(body.note, "note");
      if (note !== null) patch.note = note.trim().slice(0, 500) || null;
      if (body.shippingRateId !== undefined) {
        patch.shippingRateId = asTextOrNothing(
          body.shippingRateId,
          "shippingRateId",
        );
      }

      await db
        .update(shopCheckouts)
        .set(patch)
        .where(eq(shopCheckouts.id, checkout.id));

      const updated = await checkoutByToken(allowed.orgId, checkout.token);
      if (!updated) return c.notFound();

      // A delivery option that does not apply to this basket is refused here
      // rather than at payment, where a quoted price that vanishes is worse.
      let view = await viewCheckout(updated);

      /**
       * One option is not a choice.
       *
       * A shop with a single delivery rate would otherwise show a dropdown
       * with one entry, display it as if it were chosen, and refuse to take
       * payment until somebody selected the thing already on the screen.
       */
      if (view && !view.shipping.chosen && view.shipping.options.length === 1) {
        const only = view.shipping.options[0];
        if (only) {
          await db
            .update(shopCheckouts)
            .set({ shippingRateId: only.id })
            .where(eq(shopCheckouts.id, checkout.id));
          const withRate = await checkoutByToken(allowed.orgId, checkout.token);
          if (withRate) view = await viewCheckout(withRate);
        }
      }
      if (
        patch.shippingRateId &&
        view &&
        view.shipping.chosen !== patch.shippingRateId
      ) {
        await db
          .update(shopCheckouts)
          .set({ shippingRateId: null })
          .where(eq(shopCheckouts.id, checkout.id));
        return c.json(
          { error: "that delivery option does not apply to this cart" },
          400,
          allowed.headers,
        );
      }

      return c.json({ checkout: view }, 200, allowed.headers);
    },
  );

  /** A code, checked against this basket, with the reason if it is refused. */
  ctx.app.post(
    "/api/shop/storefront/checkout/:token/code",
    async (c: RouteContext) => {
      const allowed = await openShop(c);
      if (!allowed) return c.notFound();
      if (limited(c)) {
        return c.json({ error: "too many requests" }, 429, allowed.headers);
      }

      const checkout = await checkoutByToken(
        allowed.orgId,
        c.req.param("token") ?? "",
      );
      if (!checkout) return gone(c, allowed.headers);

      const body = (await c.req.json().catch(() => ({}))) as { code?: unknown };
      const code = asText(body.code, "code").trim();

      if (!code) {
        await db
          .update(shopCheckouts)
          .set({ discountId: null, discountCode: null })
          .where(eq(shopCheckouts.id, checkout.id));
        const cleared = await checkoutByToken(allowed.orgId, checkout.token);
        return c.json(
          { checkout: cleared ? await viewCheckout(cleared) : null },
          200,
          allowed.headers,
        );
      }

      const view = await viewCheckout(checkout);
      const outcome = await applyCode(
        allowed.orgId,
        code,
        /*
         * What the shopper sees the basket come to, which in a shop quoting
         * gross is not `totals.subtotalCents` — that one is net of tax. A
         * minimum spend was therefore read against a smaller number than the
         * one on the screen, and a basket that plainly met it was told it was
         * too small. The running-sale path has always used this figure.
         */
        view?.lines.reduce(
          (sum, l) => sum + l.quantity * l.unitPriceCents,
          0,
        ) ?? 0,
        view?.lines.map((l) => l.productId) ?? [],
      );
      if ("refused" in outcome) {
        return c.json(
          { error: REFUSAL_TEXT[outcome.refused], refused: outcome.refused },
          400,
          allowed.headers,
        );
      }

      await db
        .update(shopCheckouts)
        .set({ discountId: outcome.id, discountCode: outcome.code })
        .where(eq(shopCheckouts.id, checkout.id));
      const updated = await checkoutByToken(allowed.orgId, checkout.token);
      return c.json(
        { checkout: updated ? await viewCheckout(updated) : null },
        200,
        allowed.headers,
      );
    },
  );
}

/**
 * A product as a storefront may see it.
 *
 * Built by naming the fields rather than by deleting the private ones: a
 * column added to the table later must not appear in public because somebody
 * forgot to add it to a blocklist.
 */
async function publicProducts(
  rows: (typeof shopProducts.$inferSelect)[],
  currency: string,
  /**
   * Whose shop, because a price can be on for part of the week.
   *
   * These are the storefront's own reads, so the channel is always the website
   * — a happy hour reaches here only when the business said it should.
   */
  organizationId: string,
) {
  if (rows.length === 0) return [];
  const catalogue = await catalogueFor(rows.map((p) => p.id));
  const media = await db
    .select()
    .from(shopMedia)
    .where(
      inArray(
        shopMedia.productId,
        rows.map((p) => p.id),
      ),
    )
    .orderBy(asc(shopMedia.position));

  /*
   * Free-to-sell counts for every variant on the page, in one query. Stock
   * lives per location now, so "is this available" is a sum rather than a
   * column — and asking per variant would be one query per row of a catalogue
   * page.
   */
  const free = await freeToSellFor(
    [...catalogue.values()].flatMap((entry) =>
      entry.variants.map((v: { id: string }) => v.id),
    ),
  );

  // The business's day, for a presale's last one; once for the page.
  const now = new Date();
  const today = dayIn(now, await timezoneFor(organizationId));

  const out = [];
  for (const product of rows) {
    const variants = catalogue.get(product.id)?.variants ?? [];
    const priced = [];
    for (const variant of variants) {
      if (!variant.active) continue;
      const { priceCents, compareAtCents } = await priceIn(variant, currency, {
        organizationId,
        channel: "online",
      });
      priced.push({
        id: variant.id,
        name: variant.name,
        sku: variant.sku,
        priceCents,
        compareAtCents,
        optionValueIds: variant.optionValueIds,
        // Whether it can be bought, not how many are left: a competitor should
        // not be able to read the stock room off a public page. A presale says
        // so, and says when it ships, because that is what turns "out of
        // stock" into a sale.
        ...availability(
          variant,
          variant.trackStock ? (free.get(variant.id)?.available ?? null) : null,
          now,
          today,
        ),
      });
    }

    out.push({
      id: product.id,
      slug: product.slug,
      name: product.name,
      description: product.description,
      kind: product.kind,
      /*
       * Which category it is in.
       *
       * The route already takes `?category=` to filter, and answered without
       * ever saying which one anything was in — so a storefront wanting to
       * group its catalogue, or offer the filter itself, had to fetch the whole
       * thing once per category and stitch the results together. One field, and
       * a shop with eight categories makes one request instead of eight.
       */
      categoryId: product.categoryId,
      // Where to send somebody who wants this: the basket refuses it, so the
      // storefront must offer the link instead of an Add button.
      externalCheckoutUrl: product.externalCheckoutUrl,
      seoTitle: product.seoTitle,
      seoDescription: product.seoDescription,
      options: catalogue.get(product.id)?.options ?? [],
      variants: priced,
      images: media
        .filter((m) => m.productId === product.id)
        .map((m) => ({
          id: m.id,
          url: `/api/shop/media/${m.id}`,
          alt: m.alt,
          width: m.width,
          height: m.height,
        })),
      priceFromCents: priced.reduce(
        (lowest, v) =>
          lowest === null || v.priceCents < lowest ? v.priceCents : lowest,
        null as number | null,
      ),
    });
  }
  return out;
}

export { HONEYPOT_FIELD };
