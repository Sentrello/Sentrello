import { resolve, sep } from "node:path";
import { and, asc, db, eq, isNull, lt, or, sql } from "@sentrello/db";
import { baseUrl } from "@sentrello/db/base-url";
import { creditFor } from "@sentrello/db/credit";
import { putAway } from "@sentrello/db/modules";
import { businessIdentity, moneyLocale } from "@sentrello/db/portal";
import {
  type ModuleContext,
  type Next,
  type RouteContext,
  callerKey,
  contentDisposition,
  customerThemeFor,
  rateLimit,
  requestOrigin,
} from "@sentrello/module-sdk";
import { catalogueFor, priceIn } from "./catalogue";
import { freeToSellFor } from "./inventory";
import { shopLogo } from "./media";
import { saidAbout } from "./product-types";
import { publicShop } from "./public-shop";
import { shopMedia, shopProducts } from "./schema";
import {
  shopDownloads,
  shopFulfillments,
  shopOrderLines,
  shopOrders,
} from "./schema-sales";
import { settingsFor } from "./settings";
import { shopEmbedScript } from "./storefront-embed";
import {
  cartPage,
  html,
  listingPage,
  orderPage,
  productPage,
} from "./storefront-pages";

/**
 * The storefront this instance serves itself, and the file a purchase bought.
 *
 * Registered before the application's catch-all, so `/shop` belongs to the
 * shop rather than falling through to a sign-in form. A customer buying
 * something should never be asked to sign in to anything.
 */

/** Which organization's shop these pages are, with no Origin header to go on. */
async function hostedShop(c: RouteContext) {
  const found = await publicShop(c);
  if (!found) return null;
  const settings = await settingsFor(found.orgId);
  // A business that has built its own storefront elsewhere can turn these off,
  // and then they are gone rather than a second shop competing with theirs.
  if (!settings.hostedStorefront) return null;
  /**
   * And a shop put away under Modules is shut, not merely hidden.
   *
   * Switching the module off took the section out of the sidebar and left the
   * storefront selling — so the orders kept arriving in the one place their
   * owner could no longer see, and stock went down for them. A deliberate
   * "off" only: a module nobody has set up yet behaves exactly as before.
   */
  if (await putAway(found.orgId, "shop")) return null;
  return { orgId: found.orgId, settings };
}

/**
 * The same shop, for a page that belongs to a customer rather than to the
 * business: a receipt they were sent keeps opening after the shop is shut.
 */
async function receiptShop(c: RouteContext) {
  const found = await publicShop(c);
  if (!found) return null;
  const settings = await settingsFor(found.orgId);
  if (!settings.hostedStorefront) return null;
  return { orgId: found.orgId, settings };
}

/**
 * What `/shop` does on an instance that does not serve a storefront here.
 *
 * Not a 404. These routes are registered before the application's catch-all
 * on purpose, so with the storefront off they were claiming an address and
 * then refusing it — and the refusal is terminal, because `c.notFound()` ends
 * the request rather than passing it on. An admin who typed `/shop` on their
 * own instance got "404 Not Found" in plain text; the single-page application
 * never saw the request, so the shell could not send them to the Shop
 * dashboard as it does for every other section without a screen of its own.
 *
 * `next()` passes instead, and the catch-all serves the shell. The storefront
 * still owns the address whenever there is a storefront to own it.
 *
 * Found by the browser walk against an instance with its own website — which
 * is the only kind this happens on, and is why the first fix for it (removing
 * the admin screen registered at `shop`) looked complete and was half of the
 * answer.
 *
 * Only for "no storefront here". A product slug that does not exist on a shop
 * that *is* hosted here is a genuine 404 and stays one.
 */
/**
 * Nothing here — pass it on, and remember that we did.
 *
 * A business with its own shop elsewhere turns these pages off, and what then
 * answers `/shop` is **the application shell, with a status of 200** — not a
 * 404. Core's `x-robots-tag` leaves anything under a published prefix alone, so
 * the shell was being offered at the shop's addresses with nothing saying no.
 *
 * That matters only where a CDN has overruled our robots.txt with its own
 * permissive one, which is the single reason the header exists. Decided here
 * rather than in Core, because whether this instance serves a storefront is a
 * row in this module's settings and Core cannot ask that once per response.
 *
 * **A flag, not a header.** Setting the header here and calling `next()` works
 * in a test app and does nothing on a real instance: Core serves the shell as
 * `new Response(file)`, which keeps none of the headers set on the way in. So
 * the note is left on the context and `shutTheDoor` below sets the header on
 * the way back out, which is the same shape Core's own middleware uses and the
 * reason that one works. Found by asking a running instance; the unit test had
 * passed.
 */
// biome-ignore lint/suspicious/noExplicitAny: the host's context type
function passOn(c: any, next: Next) {
  c.set("shopPassedOn", true);
  return next();
}

/**
 * On the way out: if the shop did not serve this address, nobody should index
 * whatever did.
 *
 * Registered before the routes so it wraps them, and it costs nothing when the
 * storefront is on — no query, no second look at the settings, just a flag that
 * the route itself already had to work out.
 */
function shutTheDoor(ctx: ModuleContext) {
  // biome-ignore lint/suspicious/noExplicitAny: the host's middleware type
  const guard = async (c: any, next: Next) => {
    await next();
    if (c.get("shopPassedOn")) {
      c.res.headers.set("x-robots-tag", "noindex, nofollow");
    }
  };
  ctx.app.use("/shop", guard);
  ctx.app.use("/shop/*", guard);
}

export function registerStorefrontHost(ctx: ModuleContext) {
  shutTheDoor(ctx);

  ctx.app.get("/shop", async (c: RouteContext, next: Next) => {
    const shop = await hostedShop(c);
    if (!shop) return passOn(c, next);

    const rows = await db
      .select()
      .from(shopProducts)
      .where(
        and(
          eq(shopProducts.organizationId, shop.orgId),
          eq(shopProducts.status, "published"),
        ),
      )
      .orderBy(asc(shopProducts.name));

    const media = await db
      .select()
      .from(shopMedia)
      .where(eq(shopMedia.organizationId, shop.orgId))
      .orderBy(asc(shopMedia.position));
    const catalogue = await catalogueFor(rows.map((p) => p.id));

    const listed = [];
    for (const product of rows) {
      const variants = (catalogue.get(product.id)?.variants ?? []).filter(
        (v) => v.active,
      );
      let from: number | null = null;
      for (const variant of variants) {
        const { priceCents } = await priceIn(variant, shop.settings.currency, {
          organizationId: shop.orgId,
          channel: "online",
        });
        if (from === null || priceCents < from) from = priceCents;
      }
      listed.push({
        slug: product.slug,
        name: product.name,
        priceFromCents: from,
        images: media.filter((m) => m.productId === product.id),
      });
    }

    const seller = await businessIdentity(shop.orgId);
    return c.html(
      listingPage(
        shop.settings.name ?? seller.name,
        shop.settings.currency,
        listed,
        moneyLocale(seller.countryCode),
        {
          origin: requestOrigin(c),
          // Commercial modules run on Pro only, so the business's own line.
          credit: await creditFor(shop.orgId, true),
          logo: await shopLogo(shop.orgId),
        },
      ),
    );
  });

  ctx.app.get("/shop/cart", async (c: RouteContext, next: Next) => {
    const shop = await hostedShop(c);
    if (!shop) return passOn(c, next);
    const seller = await businessIdentity(shop.orgId);
    return c.html(
      cartPage(
        shop.settings.name ?? seller.name,
        moneyLocale(seller.countryCode),
        {
          credit: await creditFor(shop.orgId, true),
          logo: await shopLogo(shop.orgId),
        },
      ),
    );
  });

  /** What somebody bought, by the token their receipt carries. */
  ctx.app.get("/shop/orders/:token", async (c: RouteContext, next: Next) => {
    const shop = await receiptShop(c);
    if (!shop) return passOn(c, next);

    // Their light or dark, shared with every other page their account links
    // to. The cookie spans modules, so choosing it here holds on the invoice.
    const { theme, setCookie } = customerThemeFor({
      query: (name) => c.req.query(name),
      header: (name) => c.req.header(name),
    });
    if (setCookie) c.header("set-cookie", setCookie, { append: true });

    const [order] = await db
      .select()
      .from(shopOrders)
      .where(
        and(
          eq(shopOrders.organizationId, shop.orgId),
          eq(shopOrders.token, c.req.param("token") ?? ""),
        ),
      )
      .limit(1);
    if (!order) return c.notFound();

    const [lines, downloads, parcels, seller] = await Promise.all([
      db
        .select()
        .from(shopOrderLines)
        .where(eq(shopOrderLines.orderId, order.id)),
      db
        .select()
        .from(shopDownloads)
        .where(eq(shopDownloads.orderId, order.id)),
      db
        .select()
        .from(shopFulfillments)
        .where(eq(shopFulfillments.orderId, order.id)),
      businessIdentity(shop.orgId),
    ]);

    return c.html(
      orderPage(
        shop.settings.name ?? seller.name,
        {
          number: order.number,
          status: order.status,
          currency: order.currency,
          totalCents: order.totalCents,
          placedAt: order.placedAt,
          shippingAddress: order.shippingAddress ?? null,
          lines: lines.map((l) => ({
            name: l.name,
            quantity: l.quantity,
            unitPriceCents: l.unitPriceCents,
          })),
          downloads: downloads.map((d) => ({
            token: d.token,
            expired: d.expiresAt.getTime() < Date.now(),
          })),
          tracking: parcels
            .filter((p) => p.trackingNumber)
            .map((p) => ({
              carrier: p.carrier,
              number: p.trackingNumber,
              url: p.trackingUrl,
            })),
        },
        c.req.query("paid") === "1",
        {
          theme,
          path: `/shop/orders/${order.token}`,
          locale: moneyLocale(seller.countryCode),
          credit: await creditFor(shop.orgId, true),
          logo: await shopLogo(shop.orgId),
        },
      ),
    );
  });

  /**
   * A buy button for somebody else's website.
   *
   * The smallest possible embed: a script tag and an element naming a product.
   * It talks to the same public API a full storefront would, so a business
   * that outgrows it has nothing to unpick — and it only works on a site the
   * shop has listed, because everything it calls is behind the allow-list.
   */
  ctx.app.get("/shop/embed.js", async (c: RouteContext) => {
    // The configured address, never the Host this request named: the script
    // is cached for five minutes by whatever sits in front of us.
    const base = baseUrl();
    // A script tag carries no Origin header, so this is the instance's own
    // shop; a business that has not said where it is keeps `en-US`.
    const found = await publicShop(c);
    const locale = found
      ? moneyLocale((await businessIdentity(found.orgId)).countryCode)
      : "en-US";
    return new Response(shopEmbedScript(base, locale), {
      headers: {
        "content-type": "application/javascript; charset=utf-8",
        // The script itself is public — what it can fetch is not.
        "access-control-allow-origin": "*",
        "cache-control": "public, max-age=300",
      },
    });
  });

  // Registered before `/shop/:slug`, or the slug route treats "embed.js" as
  // a product nobody has and answers 404.
  /**
   * The catalogue, as a map.
   *
   * robots.txt advertises this the moment a storefront is switched on, and a
   * crawler invited into a prefix with no map finds only what the listing page
   * links to — which for a shop with a few hundred products is a crawl that
   * takes weeks and misses the ones nobody has linked.
   *
   * Published products only, and `lastmod` from the row's own stamp, so a
   * catalogue that changed yesterday says so.
   *
   * **Before `/shop/:slug`**, which is a catch-all and would otherwise read
   * `sitemap.xml` as a product nobody is selling — a 404 for the one address
   * robots.txt tells every crawler to fetch. Hono matches in the order routes
   * are registered, so this is the order, not a preference.
   */
  ctx.app.get("/shop/sitemap.xml", async (c: RouteContext, next: Next) => {
    const shop = await hostedShop(c);
    if (!shop) return passOn(c, next);

    /*
     * Every `<loc>` has to be absolute. No Host header means no origin we could
     * honestly print, and inventing one publishes addresses nobody can fetch.
     */
    const origin = requestOrigin(c);
    if (!origin) return c.notFound();

    const rows = await db
      .select({
        slug: shopProducts.slug,
        updatedAt: shopProducts.updatedAt,
      })
      .from(shopProducts)
      .where(
        and(
          eq(shopProducts.organizationId, shop.orgId),
          eq(shopProducts.status, "published"),
        ),
      )
      .orderBy(asc(shopProducts.slug));

    const entry = (path: string, when?: Date) =>
      `<url><loc>${html(`${origin}${path}`)}</loc>${
        when ? `<lastmod>${when.toISOString().slice(0, 10)}</lastmod>` : ""
      }</url>`;

    const body = [
      entry("/shop"),
      ...rows.map((row) => entry(`/shop/${row.slug}`, row.updatedAt)),
    ].join("");
    return c.text(
      `<?xml version="1.0" encoding="UTF-8"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${body}</urlset>`,
      200,
      { "content-type": "application/xml; charset=utf-8" },
    );
  });

  ctx.app.get("/shop/:slug", async (c: RouteContext, next: Next) => {
    const shop = await hostedShop(c);
    if (!shop) return passOn(c, next);

    const [product] = await db
      .select()
      .from(shopProducts)
      .where(
        and(
          eq(shopProducts.organizationId, shop.orgId),
          eq(shopProducts.slug, c.req.param("slug") ?? ""),
          eq(shopProducts.status, "published"),
        ),
      )
      .limit(1);
    if (!product) return c.notFound();

    const catalogue = await catalogueFor([product.id]);
    const media = await db
      .select()
      .from(shopMedia)
      .where(eq(shopMedia.productId, product.id))
      .orderBy(asc(shopMedia.position));

    // One query for the page's variants: stock is a sum across locations now.
    const free = await freeToSellFor(
      (catalogue.get(product.id)?.variants ?? []).map(
        (v: { id: string }) => v.id,
      ),
    );

    const variants = [];
    for (const variant of catalogue.get(product.id)?.variants ?? []) {
      if (!variant.active) continue;
      const { priceCents, compareAtCents } = await priceIn(
        variant,
        shop.settings.currency,
        { organizationId: shop.orgId, channel: "online" },
      );
      variants.push({
        id: variant.id,
        name: variant.name,
        priceCents,
        compareAtCents,
        optionValueIds: variant.optionValueIds,
        available: (() => {
          if (!variant.trackStock || variant.allowBackorder) return true;
          const seen = free.get(variant.id);
          // No row anywhere means nobody has counted it, which is unlimited —
          // not sold out. That distinction used to be a null quantity.
          return !seen || seen.available > 0;
        })(),
      });
    }

    const seller = await businessIdentity(shop.orgId);
    return c.html(
      productPage(
        shop.settings.name ?? seller.name,
        shop.settings.currency,
        {
          slug: product.slug,
          name: product.name,
          description: product.description,
          // Stored since the module shipped, edited in the admin screen, served
          // to the headless API — and until now not on the page they name.
          seoTitle: product.seoTitle,
          seoDescription: product.seoDescription,
          // Bought elsewhere, so the page offers the link rather than a button
          // the basket would refuse.
          externalCheckoutUrl: product.externalCheckoutUrl,
          images: media.map((m) => ({ id: m.id, alt: m.alt })),
          options: catalogue.get(product.id)?.options ?? [],
          variants,
          attributes: await saidAbout(product.id),
        },
        moneyLocale(seller.countryCode),
        {
          origin: requestOrigin(c),
          // Commercial modules run on Pro only, so the business's own line.
          credit: await creditFor(shop.orgId, true),
          logo: await shopLogo(shop.orgId),
        },
      ),
    );
  });

  /**
   * The file a purchase bought.
   *
   * The token is the whole credential — a buyer has no account — so it is
   * long, random, checked in constant time, expires, and is counted. A wrong
   * or expired token is a 404 rather than a 403: telling a stranger a token is
   * real but stale is telling them something.
   */
  ctx.app.get("/api/shop/download/:token", async (c: RouteContext) => {
    const supplied = c.req.param("token") ?? "";
    if (!supplied) return c.notFound();

    /*
     * Counted, and found by the index rather than by reading every link.
     *
     * This loaded every download row of every shop into the process and
     * compared each, with no limit — a whole-table read for anybody on the
     * internet, per request. The lookup is an index probe now; the constant-time
     * comparison stays on the one row it found, so the credential check is ours
     * rather than the planner's. Found 10 October 2026.
     */
    if (!rateLimit(`shop-download:${callerKey(c)}`, 30, 60_000).allowed) {
      return c.text("Too many requests. Try again in a minute.", 429);
    }
    const [link] = await db
      .select()
      .from(shopDownloads)
      .where(eq(shopDownloads.token, supplied))
      .limit(1);
    if (!link || !matches(supplied, link.token)) return c.notFound();
    if (link.expiresAt.getTime() < Date.now()) return c.notFound();
    if (link.maxDownloads !== null && link.downloadCount >= link.maxDownloads) {
      return c.notFound();
    }

    /*
     * Still the buyer's. A link is deleted when its order is refunded in full,
     * and that delete is the only thing that ended access — so an order
     * cancelled, or refunded by a path that missed it, went on handing its file
     * to whoever held the link. The order is asked here, in the link's own
     * business, every time.
     */
    const [bought] = await db
      .select({ status: shopOrders.status })
      .from(shopOrders)
      .where(
        and(
          eq(shopOrders.id, link.orderId),
          eq(shopOrders.organizationId, link.organizationId),
        ),
      )
      .limit(1);
    if (!bought || !["paid", "fulfilled"].includes(bought.status)) {
      return c.notFound();
    }

    const { shopVariants } = await import("./schema");
    const [variant] = await db
      .select()
      .from(shopVariants)
      .where(
        and(
          eq(shopVariants.id, link.variantId),
          eq(shopVariants.organizationId, link.organizationId),
        ),
      )
      .limit(1);
    if (!variant?.fileKey) return c.notFound();

    const root = resolve(process.env.SENTRELLO_FILES_DIR ?? "/data/files");
    const path = resolve(root, `./${variant.fileKey}`);
    // The key comes from the database rather than the request, but it is still
    // typed in by a person: anything landing outside the files directory is
    // refused.
    if (path !== root && !path.startsWith(root + sep)) return c.notFound();

    const file = Bun.file(path);
    if (!(await file.exists())) return c.notFound();

    /*
     * Counted by a condition, not by the check above.
     *
     * The count used to be written as what was read plus one, so ten requests
     * for a single-use link all read nought, all passed, all wrote one — and
     * all ten were handed the file. The increment is the claim now: a request
     * that does not get a row back has lost the last download to somebody
     * else. Found 10 October 2026 by asking ten times at once.
     */
    const [counted] = await db
      .update(shopDownloads)
      .set({ downloadCount: sql`${shopDownloads.downloadCount} + 1` })
      .where(
        and(
          eq(shopDownloads.id, link.id),
          or(
            isNull(shopDownloads.maxDownloads),
            lt(shopDownloads.downloadCount, shopDownloads.maxDownloads),
          ),
        ),
      )
      .returning({ id: shopDownloads.id });
    if (!counted) return c.notFound();

    return new Response(file, {
      headers: {
        // The SDK's, not a hand-rolled quote: a key with a control character
        // in it makes a header the runtime refuses, so the download a
        // customer paid for answers 500 rather than arriving.
        "content-disposition": contentDisposition(
          "attachment",
          variant.fileKey.split("/").pop() ?? "download",
        ),
        // Never the type the file's extension suggests: a `.html` or `.svg`
        // sold as a download would otherwise be one a browser could render.
        "content-type": "application/octet-stream",
        "content-security-policy": "default-src 'none'",
        "cache-control": "private, no-store",
        "x-content-type-options": "nosniff",
      },
    });
  });
}

/** Constant time: a token check that leaks timing is not a check. */
function matches(supplied: string, expected: string): boolean {
  const a = new TextEncoder().encode(supplied);
  const b = new TextEncoder().encode(expected);
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) {
    diff |= (a[i] as number) ^ (b[i] as number);
  }
  return diff === 0;
}
