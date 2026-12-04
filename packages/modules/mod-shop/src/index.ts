/*
 * Loaded for its side effect: this module says which of its tables are
 * evidence of money and which are not, before it registers a policy that
 * sweeps one. `addRetention` refuses a table no repository has placed.
 */
import "./classification";
import {
  activeOrganizationId,
  requirePermission,
  requireSession,
} from "@sentrello/auth/hono";
import { and, asc, db, desc, eq, ilike, inArray, sql } from "@sentrello/db";
import { putAway } from "@sentrello/db/modules";
import { ownedIdOrNothing } from "@sentrello/db/owned";
import {
  RequestFieldError,
  asChoice,
  asFlag,
  asIdOrNothing,
  asStoredCentsOrNothing,
  asTextOrNothing,
  asWholeNumber,
  asWholeNumberOrNothing,
  fits,
} from "@sentrello/db/request-values";
import { asText } from "@sentrello/db/text-columns";
import { demandDay } from "@sentrello/db/timezone";
import type { ModuleContext, RouteContext } from "@sentrello/module-sdk";
import {
  defineMiddleware,
  defineModule,
  publicBodyLimit,
} from "@sentrello/module-sdk";
import {
  backfillShopAccountLinks,
  registerShopAccountSection,
} from "./account-section";
import * as shopApi from "./api";
import { registerAudit, registerAuditReader } from "./audit";
import {
  buyableVariant,
  catalogueFor,
  slugify,
  variantLabel,
} from "./catalogue";
import { COST_BASES } from "./cost-basis";
import { registerCustomerAccounts } from "./customer-accounts";
import { registerCustomerSelfService } from "./customer-self-service";
import { registerCustomers } from "./customers";
import { httpsOnly } from "./external-checkout";
import { catchUpFees } from "./fees";
import { type ModuleOnly, refuseUnwritable } from "./helpers";
import {
  defaultWarehouse,
  freeToSellFor,
  removeCostLayers,
  removeStock,
  setStock,
  stockHeldBy,
  valueUncostedStock,
} from "./inventory";
import { limitPictureUploads, registerMedia, shopLogo } from "./media";
import { registerShopOnboarding } from "./onboarding";
import { expireUnpaidOrders } from "./orders";
import { registerOrdersApi } from "./orders-api";
import { registerPriceWindowAdmin } from "./price-window-admin";
import { registerPrivacy, sweepAbandonedBaskets } from "./privacy";
import {
  attributeInputFrom,
  combinations,
  materialiseOptions,
  registerProductTypes,
  saveProductAttributes,
  variantName,
} from "./product-types";
import { soleShop } from "./public-shop";
import { recipeFor, variantNames, wouldLoop } from "./recipes";
import {
  shopAttributeValues,
  shopAttributes,
  shopCategories,
  shopMedia,
  shopOptionValues,
  shopOptions,
  shopProductAttributeValues,
  shopProductCollections,
  shopProductTypes,
  shopProducts,
  shopSettings,
  shopTaxClasses,
  shopVariantPrices,
  shopVariantValues,
  shopVariants,
} from "./schema";
import { shopCustomers } from "./schema";
import { shopRecipeItems } from "./schema-inventory";
// Order lines live with the sales schema, not the catalogue one.
import { shopOrderLines } from "./schema-sales";
import { shopOrders } from "./schema-sales";
import { registerSellingAdmin } from "./selling-admin";
import { cleanCurrency, cleanOrigins, settingsFor } from "./settings";
import { registerStorefrontApi } from "./storefront-api";
import { registerStorefrontHost } from "./storefront-host";
import { registerShopSearch, registerShopSummary } from "./summary";
import { registerWarehouses } from "./warehouses";

/**
 * Shop — a business selling its own things, from its own instance.
 *
 * Learned from the reference and rebuilt in our stack. Headless on purpose: the admin
 * lives here, and the storefront can be the business's own website on its own
 * domain, because a small business that already has a website should not have
 * to move it to sell from it.
 *
 * Not to be confused with SubShop, which is ours and sells Sentrello. This is
 * the one customers buy.
 */

const KINDS = new Set(["physical", "digital", "service"]);
const STATUSES = new Set(["draft", "published"]);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** An id from the path, or null — a malformed one must not reach Postgres. */
export function idFrom(c: RouteContext, name = "id"): string | null {
  const value = c.req.param(name);
  return value && UUID.test(value) ? value : null;
}

/** One product of this organization's, or nothing. */
async function productIn(orgId: string, id: string | null) {
  if (!id) return undefined;
  const [row] = await db
    .select()
    .from(shopProducts)
    .where(and(eq(shopProducts.id, id), eq(shopProducts.organizationId, orgId)))
    .limit(1);
  return row;
}

/** A slug nobody else in this shop is using. */
async function freeSlug(
  orgId: string,
  wanted: string,
  exceptId?: string,
): Promise<string> {
  const base = slugify(wanted);
  for (let attempt = 0; attempt < 50; attempt += 1) {
    const slug = attempt === 0 ? base : `${base}-${attempt + 1}`;
    const [taken] = await db
      .select({ id: shopProducts.id })
      .from(shopProducts)
      .where(
        and(
          eq(shopProducts.organizationId, orgId),
          eq(shopProducts.slug, slug),
        ),
      )
      .limit(1);
    if (!taken || taken.id === exceptId) return slug;
  }
  // Fifty products called the same thing is not a naming collision any more.
  return `${base}-${crypto.randomUUID().slice(0, 8)}`;
}

function registerCatalogue(ctx: ModuleContext, moduleOnly: ModuleOnly) {
  // --- categories and collections -------------------------------------------

  ctx.app.get(
    "/api/shop/categories",
    requireSession(),
    requirePermission({ shop: ["read"] }),
    moduleOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const rows = await db
        .select()
        .from(shopCategories)
        .where(eq(shopCategories.organizationId, orgId))
        .orderBy(asc(shopCategories.position), asc(shopCategories.name));
      return c.json({
        categories: rows.filter((r) => r.kind === "category"),
        collections: rows.filter((r) => r.kind === "collection"),
      });
    },
  );

  ctx.app.post(
    "/api/shop/categories",
    requireSession(),
    requirePermission({ shop: ["create"] }),
    moduleOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const body = (await c.req.json().catch(() => ({}))) as Record<
        string,
        unknown
      >;

      const name = asText(body.name, "name").trim();
      if (!name) return c.json({ error: "a name is required" }, 400);
      const kind = asChoice(
        body.kind,
        "kind",
        ["category", "collection"],
        "category",
      );

      // A collection is a set somebody curated, not a place in a tree, so a
      // parent on one would be a hierarchy nothing renders.
      const parentAsked = asTextOrNothing(body.parentId, "parentId");
      const parentId = kind === "category" ? parentAsked : null;
      // Ours, or no such category: another business's would hang this one
      // in a tree that business draws, and ours would never show it.
      if (
        parentId &&
        !(await ownedIdOrNothing(
          shopCategories,
          orgId,
          parentId,
          "parentId",
        ).catch(() => null))
      ) {
        return c.json({ error: "no such category" }, 400);
      }

      try {
        const [made] = await db
          .insert(shopCategories)
          .values({
            organizationId: orgId,
            kind,
            name,
            slug: slugify(asText(body.slug, "slug", name)),
            description: asText(body.description, "description").trim() || null,
            parentId,
          })
          .returning();
        return c.json({ category: made }, 201);
      } catch {
        return c.json({ error: "that slug is already in use" }, 409);
      }
    },
  );

  ctx.app.patch(
    "/api/shop/categories/:id",
    requireSession(),
    requirePermission({ shop: ["update"] }),
    moduleOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const id = idFrom(c);
      if (!id) return c.json({ error: "not found" }, 404);
      const body = (await c.req.json().catch(() => ({}))) as Record<
        string,
        unknown
      >;

      /*
       * Where it sits and what it is are set when it is made; each sent here
       * was answered 200 and kept as it was. And an emptied name beside
       * another change was skipped rather than refused.
       */
      const madeSo =
        "is set when it is made — make another under the right one";
      refuseUnwritable(body, { parentId: madeSo, kind: madeSo });
      const patch: Record<string, unknown> = {};
      const name = asTextOrNothing(body.name, "name")?.trim();
      if (body.name !== undefined && !name) {
        return c.json({ error: "name cannot be empty" }, 400);
      }
      if (name) patch.name = name;
      const slug = asTextOrNothing(body.slug, "slug");
      if (slug?.trim()) patch.slug = slugify(slug);
      if (body.description !== undefined) {
        patch.description =
          asText(body.description, "description").trim() || null;
      }
      const position = asWholeNumberOrNothing(body.position, "position");
      if (position !== null) patch.position = position;
      if (Object.keys(patch).length === 0) {
        return c.json({ error: "nothing to change" }, 400);
      }

      const [updated] = await db
        .update(shopCategories)
        .set(patch)
        .where(
          and(
            eq(shopCategories.id, id),
            eq(shopCategories.organizationId, orgId),
          ),
        )
        .returning();
      if (!updated) return c.json({ error: "not found" }, 404);
      return c.json({ category: updated });
    },
  );

  ctx.app.delete(
    "/api/shop/categories/:id",
    requireSession(),
    requirePermission({ shop: ["delete"] }),
    moduleOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const id = idFrom(c);
      if (!id) return c.json({ error: "not found" }, 404);

      const [gone] = await db
        .delete(shopCategories)
        .where(
          and(
            eq(shopCategories.id, id),
            eq(shopCategories.organizationId, orgId),
          ),
        )
        .returning();
      if (!gone) return c.json({ error: "not found" }, 404);

      // Products outlive the category they were in — deleting a category must
      // never take the things filed under it. They fall back to uncategorised,
      // which is where a new product starts anyway.
      await db
        .update(shopProducts)
        .set({ categoryId: null })
        .where(
          and(
            eq(shopProducts.organizationId, orgId),
            eq(shopProducts.categoryId, id),
          ),
        );
      await db
        .delete(shopProductCollections)
        .where(eq(shopProductCollections.collectionId, id));
      await db
        .update(shopCategories)
        .set({ parentId: null })
        .where(
          and(
            eq(shopCategories.organizationId, orgId),
            eq(shopCategories.parentId, id),
          ),
        );

      return c.json({ ok: true });
    },
  );

  // --- products --------------------------------------------------------------

  ctx.app.get(
    "/api/shop/products",
    requireSession(),
    requirePermission({ shop: ["read"] }),
    moduleOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));

      /**
       * A page of products, searched on the server.
       *
       * Every row drags its variants and its media with it, so a catalogue of
       * four hundred was four hundred products, their variants and their
       * pictures fetched to draw one screen. Filtering in the browser means
       * fetching all of it first, which is the thing being avoided.
       */
      const q = (c.req.query("q") ?? "").trim();
      const status = c.req.query("status") ?? "";
      const perPage = Math.min(
        100,
        Math.max(10, Number.parseInt(c.req.query("perPage") ?? "50", 10) || 50),
      );
      const page = Math.max(
        1,
        Number.parseInt(c.req.query("page") ?? "1", 10) || 1,
      );

      /*
       * Filters a catalogue of any size actually needs. Searching by name
       * finds a product somebody can already name; a shopkeeper looking at
       * "everything in Chairs that is still a draft" cannot.
       */
      const categoryId = c.req.query("categoryId") ?? "";
      const typeId = c.req.query("typeId") ?? "";
      const kind = c.req.query("kind") ?? "";

      /*
       * How the page is ordered.
       *
       * Price is the one that needs a subquery: it lives on the variants, and
       * a product with several is worth what its cheapest one costs — which is
       * the number a shopkeeper is scanning the column for. Anything not on
       * this list falls back to the name rather than being interpolated into
       * an order-by, which is a query somebody else gets to write.
       */
      /*
       * `order` is what every other list in the product sends, and what the
       * shared list machinery sends. `dir` is what this endpoint shipped with:
       * still accepted, because a saved link or a bookmarked admin view should
       * not stop working to tidy up a parameter name.
       */
      const direction =
        (c.req.query("order") ?? c.req.query("dir")) === "desc" ? desc : asc;
      const cheapest = sql`(
        select min(v.price_cents) from ${shopVariants} v
        where v.product_id = ${shopProducts.id}
      )`;
      const sortFields = {
        name: direction(shopProducts.name),
        price: direction(cheapest),
        created: direction(shopProducts.createdAt),
        updated: direction(shopProducts.updatedAt),
      };
      // `Object.hasOwn`, not `??`: `{}["constructor"]` is `Object`, not
      // undefined, so a `??` fallback never sees a prototype property go by.
      const sortKey = c.req.query("sort") ?? "name";
      const ordering = Object.hasOwn(sortFields, sortKey)
        ? sortFields[sortKey as keyof typeof sortFields]
        : sortFields.name;

      const where = and(
        eq(shopProducts.organizationId, orgId),
        q ? ilike(shopProducts.name, `%${q}%`) : undefined,
        UUID.test(categoryId)
          ? eq(shopProducts.categoryId, categoryId)
          : undefined,
        UUID.test(typeId) ? eq(shopProducts.productTypeId, typeId) : undefined,
        kind === "physical" || kind === "digital" || kind === "service"
          ? eq(shopProducts.kind, kind)
          : undefined,
        status === "published" || status === "draft"
          ? eq(shopProducts.status, status)
          : undefined,
      );

      const [counted] = await db
        .select({ total: sql<number>`count(*)::int` })
        .from(shopProducts)
        .where(where);

      const rows = await db
        .select()
        .from(shopProducts)
        .where(where)
        // The id behind the sort, so rows sharing a value keep one order
        // across pages and an offset never shows one twice or skips another.
        .orderBy(ordering, direction(shopProducts.id))
        .limit(perPage)
        .offset((page - 1) * perPage);

      const catalogue = await catalogueFor(rows.map((p) => p.id));
      const free = await freeToSellFor(
        [...catalogue.values()].flatMap((entry) =>
          entry.variants.map((v: { id: string }) => v.id),
        ),
      );
      /*
       * Which collections each product is in, so the product screen can show
       * them ticked. One query for the page rather than one per product — the
       * same reason the media are fetched in a set.
       */
      const inCollections = rows.length
        ? await db
            .select()
            .from(shopProductCollections)
            .where(
              inArray(
                shopProductCollections.productId,
                rows.map((p) => p.id),
              ),
            )
        : [];
      /**
       * Prices in other currencies, which the storefront already honours.
       *
       * `priceIn` has read these since the module shipped and no screen could
       * set one, so a shop selling into more than one of its markets could not
       * say what a thing costs in the second. One query for the page.
       */
      const otherPrices = catalogue.size
        ? await db
            .select()
            .from(shopVariantPrices)
            .where(
              inArray(
                shopVariantPrices.variantId,
                [...catalogue.values()].flatMap((entry) =>
                  entry.variants.map((v: { id: string }) => v.id),
                ),
              ),
            )
        : [];

      const media = rows.length
        ? await db
            .select()
            .from(shopMedia)
            .where(
              inArray(
                shopMedia.productId,
                rows.map((p) => p.id),
              ),
            )
            .orderBy(asc(shopMedia.position))
        : [];

      /**
       * What each product says for its type's attributes.
       *
       * `shop.product_attribute_values` has been written by `PUT` and `POST`
       * since product types arrived, carefully — a value id from another
       * business's attribute is refused, typed text is capped — and read back by
       * nothing. So no screen could show what a product said, and the form had
       * no way to send it: the editor's own hint says a kind of thing "decides
       * its attributes" and there were no attributes to fill in.
       *
       * Named here rather than in the browser, because the value's label lives
       * on a third table and a screen joining three tables per row is a screen
       * that fetches the whole vocabulary to draw ten products.
       */
      const said = rows.length
        ? await db
            .select({
              productId: shopProductAttributeValues.productId,
              attributeId: shopProductAttributeValues.attributeId,
              attributeName: shopAttributes.name,
              valueId: shopProductAttributeValues.valueId,
              valueLabel: shopAttributeValues.name,
              plainValue: shopProductAttributeValues.plainValue,
              position: shopProductAttributeValues.position,
            })
            .from(shopProductAttributeValues)
            .innerJoin(
              shopAttributes,
              eq(shopAttributes.id, shopProductAttributeValues.attributeId),
            )
            .leftJoin(
              shopAttributeValues,
              eq(shopAttributeValues.id, shopProductAttributeValues.valueId),
            )
            .where(
              inArray(
                shopProductAttributeValues.productId,
                rows.map((p) => p.id),
              ),
            )
            .orderBy(asc(shopProductAttributeValues.position))
        : [];

      return c.json({
        products: rows.map((p) => ({
          ...p,
          options: catalogue.get(p.id)?.options ?? [],
          variants: (catalogue.get(p.id)?.variants ?? []).map(
            (v: { id: string }) => ({
              ...v,
              // Stock lives in rows per location now. The list still wants one
              // number per variant, so it is the sum of what may be sold —
              // null where nobody has counted, which reads as "not tracked"
              // rather than "none left".
              stock: free.get(v.id)?.available ?? null,
              onHand: free.get(v.id)?.onHand ?? null,
              prices: otherPrices
                .filter((row) => row.variantId === v.id)
                .map((row) => ({
                  currency: row.currency,
                  priceCents: row.priceCents,
                })),
            }),
          ),
          media: media.filter((m) => m.productId === p.id),
          collectionIds: inCollections
            .filter((c) => c.productId === p.id)
            .map((c) => c.collectionId),
          attributes: said
            .filter((row) => row.productId === p.id)
            .map((row) => ({
              attributeId: row.attributeId,
              attributeName: row.attributeName,
              valueId: row.valueId,
              // The label for a list value, the text for a typed one. One field
              // to draw, because a specification line is one line either way.
              value: row.valueLabel ?? row.plainValue ?? "",
            })),
        })),
        total: counted?.total ?? rows.length,
        page,
        perPage,
      });
    },
  );

  ctx.app.post(
    "/api/shop/products",
    requireSession(),
    requirePermission({ shop: ["create"] }),
    moduleOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const body = (await c.req.json().catch(() => ({}))) as Record<
        string,
        unknown
      >;
      // Read before the product is written, so a refusal leaves nothing.
      const attributes =
        body.attributes === undefined
          ? undefined
          : attributeInputFrom(body.attributes);

      const name = asText(body.name, "name").trim();
      if (!name) return c.json({ error: "a name is required" }, 400);
      if (
        !Number.isInteger(body.priceCents) ||
        (body.priceCents as number) < 0
      ) {
        return c.json({ error: "priceCents must be integer cents" }, 400);
      }
      // A price no column can keep is a 400 naming it, not the database's 500.
      fits(body.priceCents as number, "priceCents");
      const kind = asText(body.kind, "kind", "physical");
      if (!KINDS.has(kind)) {
        return c.json(
          { error: "kind must be physical, digital or service" },
          400,
        );
      }
      // Each has to be this business's: another's category or tax class
      // stored here is read back onto this product by every screen that joins.
      const categoryId = await ownedIdOrNothing(
        shopCategories,
        orgId,
        body.categoryId,
        "categoryId",
      );
      const taxClassId = await ownedIdOrNothing(
        shopTaxClasses,
        orgId,
        body.taxClassId,
        "taxClassId",
      );
      const productTypeId = await ownedIdOrNothing(
        shopProductTypes,
        orgId,
        body.productTypeId,
        "productTypeId",
      );
      const weightGrams = asWholeNumberOrNothing(
        body.weightGrams,
        "weightGrams",
      );
      const costCents = asStoredCentsOrNothing(body.costCents, "costCents");
      const stockQty = asWholeNumberOrNothing(body.stockQty, "stockQty");
      if (stockQty !== null) fits(stockQty, "stockQty");

      const [product] = await db
        .insert(shopProducts)
        .values({
          organizationId: orgId,
          name,
          slug: await freeSlug(orgId, asText(body.slug, "slug", name)),
          description: asText(body.description, "description").trim() || null,
          kind,
          // Drafts by default. A product appearing in a public shop the moment
          // somebody starts typing its name is how half-written listings get
          // sold at the wrong price.
          status: "draft",
          categoryId,
          taxClassId,
          // Somewhere else takes the money — https only, because this is a
          // link a stranger is sent to from a public page.
          externalCheckoutUrl: httpsOnly(body.externalCheckoutUrl),
          // What kind of thing it is, and therefore what is known about it.
          productTypeId,
          weightGrams,
        })
        .returning();
      if (!product) throw new Error("product insert returned no row");

      if (attributes !== undefined) {
        await saveProductAttributes(orgId, product.id, attributes);
      }

      // The variant a product with no options implicitly has, created with it
      // so nothing downstream ever meets a product that cannot be bought.
      const [variant] = await db
        .insert(shopVariants)
        .values({
          organizationId: orgId,
          productId: product.id,
          priceCents: body.priceCents as number,
          // Before the opening count below, so that count is valued at it
          // rather than arriving free and being charged at it when sold.
          costCents: costCents !== null && costCents >= 0 ? costCents : null,
          // A digital product or a service does not run out.
          trackStock: kind === "physical",
          weightGrams,
        })
        .returning();

      /*
       * The count goes to a place, not to a column on the variant. A shop with
       * one location behaves exactly as it did; a shop with three now has an
       * answer to which of them this arrived at.
       */
      if (variant && stockQty !== null) {
        await setStock({
          orgId,
          variantId: variant.id,
          warehouseId: await defaultWarehouse(orgId),
          quantity: stockQty,
          reason: "receipt",
        });
      }

      return c.json({ product, variant }, 201);
    },
  );

  ctx.app.patch(
    "/api/shop/products/:id",
    requireSession(),
    requirePermission({ shop: ["update"] }),
    moduleOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const product = await productIn(orgId, idFrom(c));
      if (!product) return c.json({ error: "not found" }, 404);

      const body = (await c.req.json().catch(() => ({}))) as Record<
        string,
        unknown
      >;
      /*
       * What lives elsewhere, said rather than dropped. The create takes a
       * first price, cost and stock and puts them on the first variant; the
       * read answers with the variants, pictures and collections. Each sent
       * here was answered 200 and kept as it was.
       */
      const onVariant = "lives on the variant — PATCH /api/shop/variants/:id";
      refuseUnwritable(body, {
        kind: "is set when the product is made",
        priceCents: onVariant,
        costCents: onVariant,
        stockQty:
          "is counted per location — PUT /api/shop/warehouses/:id/stock",
        variants: "are made from its options and edited one by one",
        options: "are changed at the product's options",
        media: "is uploaded and ordered at the product's pictures",
        collectionIds: "are saved at PUT /api/shop/products/:id/collections",
      });
      // Read before the product is written, so a refusal leaves nothing.
      const attributes =
        body.attributes === undefined
          ? undefined
          : attributeInputFrom(body.attributes);
      const patch: Record<string, unknown> = { updatedAt: new Date() };

      if (body.name !== undefined) {
        const name = asText(body.name, "name").trim();
        if (!name) return c.json({ error: "a product needs a name" }, 400);
        patch.name = name;
      }
      if (body.slug !== undefined) {
        const slug = asText(body.slug, "slug").trim();
        if (!slug) return c.json({ error: "a product needs a slug" }, 400);
        patch.slug = await freeSlug(orgId, slug, product.id);
      }
      if (body.description !== undefined) {
        patch.description =
          asText(body.description, "description").trim() || null;
      }
      if (body.status !== undefined) {
        patch.status = asChoice(body.status, "status", [...STATUSES]);
      }
      // Nothing (null or "") clears one of these; anything not an id is
      // refused, where it used to clear the field and answer 200.
      if (body.categoryId !== undefined) {
        patch.categoryId = await ownedIdOrNothing(
          shopCategories,
          orgId,
          body.categoryId,
          "categoryId",
        );
      }
      if (body.taxClassId !== undefined) {
        patch.taxClassId = await ownedIdOrNothing(
          shopTaxClasses,
          orgId,
          body.taxClassId,
          "taxClassId",
        );
      }
      if (body.externalCheckoutUrl !== undefined) {
        patch.externalCheckoutUrl = httpsOnly(body.externalCheckoutUrl);
      }
      if (body.productTypeId !== undefined) {
        patch.productTypeId = await ownedIdOrNothing(
          shopProductTypes,
          orgId,
          body.productTypeId,
          "productTypeId",
        );
      }
      if (body.weightGrams !== undefined) {
        patch.weightGrams =
          body.weightGrams === null || body.weightGrams === ""
            ? null
            : asWholeNumber(body.weightGrams, "weightGrams");
      }
      if (body.seoTitle !== undefined) {
        patch.seoTitle = asText(body.seoTitle, "seoTitle").trim() || null;
      }
      if (body.seoDescription !== undefined) {
        patch.seoDescription =
          asText(body.seoDescription, "seoDescription").trim() || null;
      }

      if (attributes !== undefined) {
        await saveProductAttributes(orgId, product.id, attributes);
      }

      const [updated] = await db
        .update(shopProducts)
        .set(patch)
        .where(eq(shopProducts.id, product.id))
        .returning();
      return c.json({ product: updated });
    },
  );

  /** Which collections a product belongs to, set as a whole. */
  ctx.app.put(
    "/api/shop/products/:id/collections",
    requireSession(),
    requirePermission({ shop: ["update"] }),
    moduleOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const product = await productIn(orgId, idFrom(c));
      if (!product) return c.json({ error: "not found" }, 404);

      const body = (await c.req.json().catch(() => ({}))) as {
        collectionIds?: unknown;
      };
      // The whole set, so it has to be sent. Left out it read as none: the
      // product taken out of every collection, and a 200.
      if (!Array.isArray(body.collectionIds)) {
        throw new RequestFieldError(
          "collectionIds",
          "collectionIds is every collection it is in — send [] to take it out of all of them",
        );
      }
      const wanted = body.collectionIds.filter(
        (v): v is string => typeof v === "string" && UUID.test(v),
      );

      // Only this shop's collections, and only collections — a category id
      // here would put a product in a place the storefront cannot show.
      const valid = wanted.length
        ? await db
            .select({ id: shopCategories.id })
            .from(shopCategories)
            .where(
              and(
                eq(shopCategories.organizationId, orgId),
                eq(shopCategories.kind, "collection"),
                inArray(shopCategories.id, wanted),
              ),
            )
        : [];

      await db
        .delete(shopProductCollections)
        .where(eq(shopProductCollections.productId, product.id));
      if (valid.length > 0) {
        await db
          .insert(shopProductCollections)
          .values(
            valid.map((v) => ({ productId: product.id, collectionId: v.id })),
          );
      }
      return c.json({ collectionIds: valid.map((v) => v.id) });
    },
  );

  ctx.app.delete(
    "/api/shop/products/:id",
    requireSession(),
    requirePermission({ shop: ["delete"] }),
    moduleOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const product = await productIn(orgId, idFrom(c));
      if (!product) return c.json({ error: "not found" }, 404);

      const variants = await db
        .select({ id: shopVariants.id })
        .from(shopVariants)
        .where(eq(shopVariants.productId, product.id));
      const variantIds = variants.map((v) => v.id);

      // Stock, its cost layers, its allocations and its movements all hang
      // from the variant, and every screen that reads them joins back through
      // it — so a product deleted over the top of them makes a count nobody
      // can see and leaves the books valuing goods the shop no longer sells.
      // Removing a warehouse already refuses while anything is held there;
      // this is the other way to strand the same rows, so it answers the same.
      const held = await stockHeldBy(variantIds);
      if (held.some((row) => row.quantity !== 0)) {
        return c.json(
          { error: "count its stock down to nothing before deleting it" },
          409,
        );
      }

      if (variantIds.length > 0) {
        await db
          .delete(shopVariantValues)
          .where(inArray(shopVariantValues.variantId, variantIds));
        await db
          .delete(shopVariantPrices)
          .where(inArray(shopVariantPrices.variantId, variantIds));
      }
      const options = await db
        .select({ id: shopOptions.id })
        .from(shopOptions)
        .where(eq(shopOptions.productId, product.id));
      if (options.length > 0) {
        await db.delete(shopOptionValues).where(
          inArray(
            shopOptionValues.optionId,
            options.map((o) => o.id),
          ),
        );
      }
      await db.delete(shopOptions).where(eq(shopOptions.productId, product.id));
      await removeStock(held.map((row) => row.id));
      await removeCostLayers(variantIds);
      await db
        .delete(shopVariants)
        .where(eq(shopVariants.productId, product.id));
      await db
        .delete(shopProductCollections)
        .where(eq(shopProductCollections.productId, product.id));
      await db.delete(shopMedia).where(eq(shopMedia.productId, product.id));
      await db.delete(shopProducts).where(eq(shopProducts.id, product.id));

      // Order lines keep the name and price they were sold at, so a receipt
      // still says what it always said. That is why they hold their own copy.
      return c.json({ ok: true });
    },
  );

  // --- options and variants ---------------------------------------------------

  /*
   * Building options and variants by hand used to live here.
   *
   * `POST /api/shop/products/:id/options` and
   * `POST /api/shop/products/:id/variants` were the per-product way: name an
   * option, list its values, then post a variant for each combination. Product
   * types and attributes replaced it — `generate-variants` writes the same
   * `options`, `option_values`, `variants` and `variant_values` rows from
   * attributes the shop has defined once and means the same by everywhere —
   * and nothing had called these two since. Removed 2026-09-05.
   *
   * A second editor for them would have been worse than the gap: a shop could
   * then build options two ways that do not know about each other, and
   * `generate-variants` would rebuild the grid over the top of whichever came
   * first. Every product still gets its implicit variant when it is created,
   * so nothing downstream meets a product that cannot be bought.
   */

  /**
   * What a made thing is made of.
   *
   * One route, whole list in and whole list out, because that is how a recipe
   * is edited: somebody changes the milk from 200 to 180 and adds a cup, and a
   * per-line route would be two calls to do one thing. It also makes the cycle
   * check answerable — a loop is a property of the finished recipe, not of a
   * line, and checking line by line would pass each of two steps that together
   * close one.
   */
  ctx.app.get(
    "/api/shop/variants/:id/recipe",
    requireSession(),
    requirePermission({ shop: ["read"] }),
    moduleOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const id = idFrom(c);
      if (!id) return c.json({ error: "not found" }, 404);
      const lines = await recipeFor(orgId, id);

      /*
       * Named, because a uuid is not an ingredient.
       *
       * The screen shows "Milk (ml) × 200", and a list of ids would have it
       * fetch the catalogue to find out what it is looking at.
       */
      const ids = lines.map((line) => line.componentVariantId);
      const named = ids.length ? await variantNames(orgId, ids) : [];
      return c.json({
        recipe: lines.map((line) => ({
          componentVariantId: line.componentVariantId,
          quantity: line.quantity,
          name:
            named.find((n) => n.id === line.componentVariantId)?.name ??
            "something that has gone",
        })),
      });
    },
  );

  ctx.app.put(
    "/api/shop/variants/:id/recipe",
    requireSession(),
    requirePermission({ shop: ["update"] }),
    moduleOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const id = idFrom(c);
      if (!id) return c.json({ error: "not found" }, 404);
      // The variant being given a recipe has to be ours as well as its parts.
      if ((await variantNames(orgId, [id])).length === 0) {
        return c.json({ error: "not found" }, 404);
      }

      const body = (await c.req.json().catch(() => ({}))) as {
        recipe?: { componentVariantId?: string; quantity?: number }[];
      };
      // The whole recipe, so it has to be sent. Left out it read as none:
      // every component deleted and a 200. An empty list still clears it.
      if (!Array.isArray(body.recipe)) {
        throw new RequestFieldError(
          "recipe",
          "recipe is every component — send [] to sell this as itself",
        );
      }
      const asked = body.recipe;

      const lines: { componentVariantId: string; quantity: number }[] = [];
      const seen = new Set<string>();
      for (const [i, one] of asked.entries()) {
        // Each read or refused by name: `Number([])` was an amount of nought,
        // skipped, and the recipe saved without the line.
        const at = `recipe[${i}]`;
        const component =
          asIdOrNothing(one?.componentVariantId, `${at}.componentVariantId`) ??
          "";
        if (!component) {
          throw new RequestFieldError(
            `${at}.componentVariantId`,
            `${at}.componentVariantId is required`,
          );
        }
        /*
         * Whole units, at least one, or a refusal naming the line. A line of
         * nought, a negative or a half was skipped and the recipe saved
         * without it — so typing -5 over an amount removed the component,
         * with a 200.
         */
        const quantity = asWholeNumber(one?.quantity, `${at}.quantity`);
        if (quantity < 1) {
          throw new RequestFieldError(
            `${at}.quantity`,
            `${at}.quantity is a whole number of at least 1 — remove the line to take it out`,
          );
        }
        // One line per component: two rows for milk is somebody meaning to
        // change the amount and adding instead. Said, rather than keeping
        // the first and dropping the second.
        if (seen.has(component)) {
          throw new RequestFieldError(
            `${at}.componentVariantId`,
            `${at}.componentVariantId is already in this recipe — change its amount instead`,
          );
        }
        seen.add(component);
        if (component === id) {
          return c.json({ error: "a thing cannot be made of itself" }, 400);
        }
        lines.push({ componentVariantId: component, quantity });
      }

      /*
       * Every component has to be a variant of this business.
       *
       * Checked rather than left to the foreign key, because the key would
       * answer with a constraint violation and this has to answer with a
       * sentence — and because a uuid from another business is a tenancy
       * question, not a typo.
       */
      if (lines.length > 0) {
        const theirs = await variantNames(
          orgId,
          lines.map((line) => line.componentVariantId),
        );
        if (theirs.length !== lines.length) {
          return c.json({ error: "something here is not yours to use" }, 400);
        }
      }

      /*
       * A recipe that reaches itself would take stock until the database
       * refused. Checked against what the recipe *will* be, line by line
       * against the graph as it stands — which is sound because the lines being
       * replaced are this variant's own, and a loop through them is caught by
       * the `component === id` refusal above.
       */
      for (const line of lines) {
        if (await wouldLoop(orgId, id, line.componentVariantId)) {
          return c.json(
            {
              error:
                "that would make a recipe that contains itself — " +
                "something in it is already made of this",
            },
            400,
          );
        }
      }

      const written = await db.transaction(async (tx) => {
        await tx
          .delete(shopRecipeItems)
          .where(
            and(
              eq(shopRecipeItems.organizationId, orgId),
              eq(shopRecipeItems.variantId, id),
            ),
          );
        if (lines.length === 0) return [];
        return tx
          .insert(shopRecipeItems)
          .values(
            lines.map((line) => ({
              organizationId: orgId,
              variantId: id,
              componentVariantId: line.componentVariantId,
              quantity: line.quantity,
            })),
          )
          .returning();
      });

      return c.json({ recipe: written.length });
    },
  );

  ctx.app.patch(
    "/api/shop/variants/:id",
    requireSession(),
    requirePermission({ shop: ["update"] }),
    moduleOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const id = idFrom(c);
      if (!id) return c.json({ error: "not found" }, 404);
      const body = (await c.req.json().catch(() => ({}))) as Record<
        string,
        unknown
      >;

      /*
       * What a variant is answered with but not edited by, each said rather
       * than answered 200 and kept: its name and place come from the
       * product's options, its stock from the locations, and what a presale
       * has promised from the orders taken.
       */
      const fromOptions =
        "comes from the product's options — change the option values";
      refuseUnwritable(body, {
        name: fromOptions,
        position: fromOptions,
        stockQty:
          "is counted per location — PUT /api/shop/warehouses/:id/stock",
        preorderSold: "is counted from the orders taken",
        fileKey: "is a stored file, and cannot be set by an edit",
      });

      const set: Record<string, unknown> = {};
      for (const field of [
        "priceCents",
        "costCents",
        "compareAtCents",
        "lowStockThreshold",
        "weightGrams",
      ] as const) {
        // Each kept in a 32-bit column, so one past it is refused by name.
        const value = asWholeNumberOrNothing(body[field], field);
        if (body[field] === null) set[field] = null;
        else if (value !== null) set[field] = fits(value, field);
      }

      // Null clears it, as it does the barcode beside it; it was skipped.
      const sku = asTextOrNothing(body.sku, "sku");
      if (sku !== null) set.sku = sku.slice(0, 40);
      else if (body.sku === null) set.sku = null;
      /*
       * The barcode, which is not the SKU.
       *
       * Blank clears it rather than storing an empty string: the column is
       * unique per business where it is set, so two variants with "" would be
       * refused by the database and the shop would be told its second product
       * already has that barcode.
       *
       * Spaces out, because a scanner occasionally sends a trailing one and a
       * code that differs by whitespace is a code that will not match tomorrow.
       */
      const barcode = asTextOrNothing(body.barcode, "barcode");
      if (barcode !== null) {
        const code = barcode.replace(/\s+/g, "").slice(0, 64);
        set.barcode = code || null;
      } else if (body.barcode === null) set.barcode = null;
      if (body.trackStock !== undefined)
        set.trackStock = asFlag(body.trackStock, "trackStock");
      if (body.allowBackorder !== undefined) {
        set.allowBackorder = asFlag(body.allowBackorder, "allowBackorder");
      }
      if (body.active !== undefined) set.active = asFlag(body.active, "active");

      /**
       * Putting it on presale.
       *
       * `preorderSold` is not settable: it is what has been promised, and a
       * business that could type over it could promise the same run twice.
       * Turning the presale off resets it, because the next one is a new
       * promise.
       */
      if (body.preorder !== undefined) {
        set.preorder = asFlag(body.preorder, "preorder");
        if (!set.preorder) set.preorderSold = 0;
      }
      const endsAt = asTextOrNothing(body.preorderEndsAt, "preorderEndsAt");
      if (body.preorderEndsAt === null) set.preorderEndsAt = null;
      else if (endsAt !== null) {
        // A day, from a date input. `demandDay` refuses what it cannot read
        // through `app.onError`, where this quietly kept the old value.
        set.preorderEndsAt = demandDay(endsAt);
      }
      const limit = asWholeNumberOrNothing(body.preorderLimit, "preorderLimit");
      // A negative was skipped with a 200, so the screen said the limit was
      // set and the presale ran without one.
      if (limit !== null && limit < 0) {
        return c.json({ error: "preorderLimit is nought or more" }, 400);
      }
      if (body.preorderLimit === null) set.preorderLimit = null;
      else if (limit !== null) set.preorderLimit = limit;
      if (body.preorderNote !== undefined) {
        set.preorderNote =
          asTextOrNothing(body.preorderNote, "preorderNote")
            ?.trim()
            .slice(0, 200) || null;
      }

      // A body with nothing this route writes was a 200 saying nought.
      if (Object.keys(set).length === 0) {
        return c.json({ error: "nothing to change" }, 400);
      }

      const updated = await db
        .update(shopVariants)
        .set(set)
        .where(
          and(eq(shopVariants.id, id), eq(shopVariants.organizationId, orgId)),
        )
        .returning();
      if (updated.length === 0) return c.json({ error: "not found" }, 404);
      if (typeof set.costCents === "number") {
        await valueUncostedStock(orgId, id, set.costCents);
      }
      return c.json({ variant: updated[0] });
    },
  );

  /** A price in another currency, set rather than converted. */
  ctx.app.put(
    "/api/shop/variants/:id/prices",
    requireSession(),
    requirePermission({ shop: ["update"] }),
    moduleOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const id = idFrom(c);
      if (!id) return c.json({ error: "not found" }, 404);

      const [variant] = await db
        .select({ id: shopVariants.id })
        .from(shopVariants)
        .where(
          and(eq(shopVariants.id, id), eq(shopVariants.organizationId, orgId)),
        )
        .limit(1);
      if (!variant) return c.json({ error: "not found" }, 404);

      const body = (await c.req.json().catch(() => ({}))) as Record<
        string,
        unknown
      >;
      const currency = cleanCurrency(body.currency);
      if (!currency) {
        return c.json({ error: "a three-letter currency code" }, 400);
      }

      // Null removes it, and the variant's own price applies again.
      if (body.priceCents === null) {
        await db
          .delete(shopVariantPrices)
          .where(
            and(
              eq(shopVariantPrices.variantId, variant.id),
              eq(shopVariantPrices.currency, currency),
            ),
          );
        return c.json({ removed: true });
      }
      if (
        !Number.isInteger(body.priceCents) ||
        (body.priceCents as number) < 0
      ) {
        return c.json({ error: "priceCents must be integer cents" }, 400);
      }
      // A price no column can keep is a 400 naming it, not the database's 500.
      fits(body.priceCents as number, "priceCents");
      const compareAtCents = asStoredCentsOrNothing(
        body.compareAtCents,
        "compareAtCents",
      );

      await db
        .insert(shopVariantPrices)
        .values({
          variantId: variant.id,
          currency,
          priceCents: body.priceCents as number,
          compareAtCents,
        })
        .onConflictDoUpdate({
          target: [shopVariantPrices.variantId, shopVariantPrices.currency],
          /*
           * Both fields, not just the price.
           *
           * Setting only `priceCents` meant changing a price left the old
           * "was £X" behind it — so a shop that ended a sale kept advertising a
           * discount against a price nobody was charging. Worse in the other
           * direction: lowering the price without clearing the compare-at
           * inflates the apparent saving, which in the UK is a pricing claim
           * the CMA takes an interest in.
           */
          set: {
            priceCents: body.priceCents as number,
            compareAtCents,
          },
        });
      return c.json({ currency, priceCents: body.priceCents });
    },
  );

  /**
   * Removing a combination.
   *
   * Deactivated rather than deleted when it has ever been sold: an order line
   * points at it, and a shop that forgets what was bought cannot answer a
   * customer asking about their own purchase.
   */
  ctx.app.delete(
    "/api/shop/variants/:id",
    requireSession(),
    requirePermission({ shop: ["update"] }),
    moduleOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const id = idFrom(c);
      if (!id) return c.json({ error: "not found" }, 404);

      const [variant] = await db
        .select()
        .from(shopVariants)
        .where(
          and(eq(shopVariants.id, id), eq(shopVariants.organizationId, orgId)),
        )
        .limit(1);
      if (!variant) return c.json({ error: "not found" }, 404);

      const siblings = await db
        .select({ id: shopVariants.id })
        .from(shopVariants)
        .where(eq(shopVariants.productId, variant.productId));
      if (siblings.length <= 1) {
        // A product with no variants cannot be bought at all, which is not
        // what deleting one combination is meant to do.
        return c.json({ error: "a product needs at least one variant" }, 409);
      }

      /**
       * Not one that has sold.
       *
       * An order line copies the name, the SKU and the price it was bought at,
       * so a past order reads correctly whatever happens to the variant. What
       * it does not copy is the link back — putting stock back looks the variant
       * up by id — so deleting one that has sold leaves a refund that cannot
       * return it.
       *
       * That was written before anything did it: refunds released no stock at
       * all until 2026-10-03, so this guard was being justified by a behaviour
       * that did not exist. The behaviour exists now, on a full refund of goods
       * that never shipped, which makes the sentence above true and the guard
       * load-bearing rather than merely plausible.
       *
       * Retiring is what this is for, and the screen already says so: retired
       * combinations are "kept so past orders still read correctly". This is
       * the guard that makes offering a Delete button safe at all; without it
       * the route was reachable from nothing, which was its own protection.
       */
      const [sold] = await db
        .select({ id: shopOrderLines.id })
        .from(shopOrderLines)
        .where(eq(shopOrderLines.variantId, variant.id))
        .limit(1);
      if (sold) {
        return c.json(
          {
            error:
              "this has been ordered — retire it instead so past orders and their refunds still work",
          },
          409,
        );
      }

      await db
        .delete(shopVariantValues)
        .where(eq(shopVariantValues.variantId, variant.id));
      await db
        .delete(shopVariantPrices)
        .where(eq(shopVariantPrices.variantId, variant.id));
      await db.delete(shopVariants).where(eq(shopVariants.id, variant.id));
      return c.json({ ok: true });
    },
  );

  // --- settings --------------------------------------------------------------

  ctx.app.get(
    "/api/shop/settings",
    requireSession(),
    requirePermission({ shop: ["read"] }),
    moduleOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      return c.json({
        settings: await settingsFor(orgId),
        // What the storefront shows: the shop's own, or the business's.
        logoUrl: await shopLogo(orgId),
      });
    },
  );

  /**
   * Saving them.
   *
   * Registered as PATCH **and** PUT, and the reason is worth the two lines:
   * the screen has always sent PATCH, only PUT was ever registered, and the
   * save button therefore answered 404 for every shop that has run this
   * module. Nothing caught it — the route has tests, the screen has tests, and
   * the reachability sweep compared paths without their methods, so a GET on
   * this path made the PUT look reached.
   *
   * PATCH is the honest verb: the handler merges into what is already stored
   * rather than replacing it. PUT stays because it is what shipped, and a
   * customer's own script calling it should not break on an upgrade.
   */
  const saveSettings = async (c: RouteContext) => {
    const orgId = activeOrganizationId(c.get("session"));
    const current = await settingsFor(orgId);
    const body = (await c.req.json().catch(() => ({}))) as Record<
      string,
      unknown
    >;

    const currency =
      body.currency === undefined
        ? current.currency
        : cleanCurrency(body.currency);
    if (!currency) {
      return c.json({ error: "a three-letter currency code" }, 400);
    }
    // An emptied prefix kept the old one and answered 200; the screen sends
    // the whole row back, so only a box somebody cleared arrives empty.
    const orderPrefix =
      body.orderPrefix === undefined
        ? current.orderPrefix
        : asText(body.orderPrefix, "orderPrefix")
            .trim()
            .slice(0, 6)
            .toUpperCase();
    if (!orderPrefix) {
      return c.json(
        { error: "orderPrefix is one to six letters, like S" },
        400,
      );
    }

    const [updated] = await db
      .update(shopSettings)
      .set({
        name:
          body.name === undefined
            ? current.name
            : asText(body.name, "name").trim() || null,
        currency,
        pricesIncludeTax:
          body.pricesIncludeTax !== undefined
            ? asFlag(body.pricesIncludeTax, "pricesIncludeTax")
            : current.pricesIncludeTax,
        allowedOrigins:
          body.allowedOrigins === undefined
            ? current.allowedOrigins
            : cleanOrigins(body.allowedOrigins),
        hostedStorefront:
          body.hostedStorefront !== undefined
            ? asFlag(body.hostedStorefront, "hostedStorefront")
            : current.hostedStorefront,
        orderPrefix,
        notifyEmail:
          body.notifyEmail === undefined
            ? current.notifyEmail
            : asText(body.notifyEmail, "notifyEmail").trim() || null,
        postToLedger:
          body.postToLedger !== undefined
            ? asFlag(body.postToLedger, "postToLedger")
            : current.postToLedger,
        /*
         * How stock is valued when it is sold. Anything that is not one of the
         * two we support is refused by name: a typo here would silently change
         * every future cost entry, and keeping the old one while saying it
         * saved hid the typo instead.
         */
        costBasis: asChoice(
          body.costBasis,
          "costBasis",
          COST_BASES,
          current.costBasis,
        ),
        updatedAt: new Date(),
      })
      .where(eq(shopSettings.organizationId, orgId))
      .returning();
    return c.json({ settings: updated });
  };

  ctx.app.patch(
    "/api/shop/settings",
    requireSession(),
    requirePermission({ shop: ["update"] }),
    moduleOnly,
    saveSettings,
  );
  ctx.app.put(
    "/api/shop/settings",
    requireSession(),
    requirePermission({ shop: ["update"] }),
    moduleOnly,
    saveSettings,
  );
}

export default defineModule({
  id: "shop",
  tier: "module",
  /*
   * `money`, not `invoicing`. Invoicing stopped being a module of its own when
   * it merged into `money`, which imports and registers it — so this asked for
   * something the loader no longer has, and the Shop was silently absent on
   * every instance that bought it. The POS requires the Shop, so it went too.
   */
  requires: ["crm", "money"],
  migrations: {
    dir: `${import.meta.dir}/../drizzle`,
    table: "__drizzle_migrations_mod_shop",
  },
  ui: `${import.meta.dir}/../ui/index.js`,
  register(ctx) {
    // What names a CRM contact, so a merge moves it and a delete asks.
    ctx.registerContactLink?.({
      id: "customers",
      table: shopCustomers,
      contact: shopCustomers.contactId,
      organization: shopCustomers.organizationId,
      one: "shop customer account",
      many: "shop customer accounts",
      onDelete: "block",
    });
    ctx.registerContactLink?.({
      id: "orders",
      table: shopOrders,
      contact: shopOrders.contactId,
      organization: shopOrders.organizationId,
      one: "shop order",
      onDelete: "block",
    });
    /*
     * How much a stranger may post, on every public door this module opens.
     *
     * The server's own ceiling is sized for the one feature that legitimately
     * wants half a gigabyte — reading an archive back in, behind a session and a
     * permission. Everything here is a form: a few hundred bytes, from a caller
     * with no account. Counted off the stream rather than taken from
     * `content-length`, which is a claim by the sender.
     */
    for (const doors of ["/api/shop/storefront/*", "/api/shop/account/*"]) {
      ctx.app.use(doors, publicBodyLimit());
    }

    /*
     * The one part of an instance a search engine should find.
     *
     * `/robots.txt` refuses everything by default, because almost all of a
     * Sentrello instance is behind a sign-in. A shop is the exception: a
     * business selling from these pages wants them in a search result, and a
     * storefront nobody can find is a storefront nobody buys from.
     *
     * Registered whether or not the hosted storefront is switched on. A shop
     * that has moved to its own website serves 404s under this prefix, which
     * costs a crawler one request and costs the business nothing — and the
     * alternative is a robots.txt that changes the moment somebody toggles a
     * setting, which is a cache nobody expects to go stale.
     */
    ctx.registerCrawlable({
      prefix: "/shop",
      /*
       * The storefront is public; what somebody bought is not.
       *
       * `/shop/orders/<token>` carries a name, a delivery address, what was
       * ordered and any download links, and the token is the only thing
       * standing in front of it. A prefix cannot tell those pages from a
       * product page, so it was inviting crawlers into both — and the
       * `x-robots-tag` header, which exists for exactly the case where a CDN
       * overrules robots.txt, read the prefix too and left them alone.
       *
       * The cart is here because it is a page of somebody's own session with
       * nothing to rank, not because it is private.
       */
      closed: ["/shop/cart", "/shop/orders"],
      /*
       * And a map, because a crawler invited into a prefix with no map finds
       * only what the listing page links to. A catalogue is exactly the kind of
       * thing worth listing properly.
       */
      sitemap: "/shop/sitemap.xml",
      /*
       * Only while the instance actually serves a storefront. A business with
       * its own shop elsewhere turns these pages off, and one that puts the
       * module away has stopped selling — in both cases `/shop` is a 404, and
       * robots.txt was telling crawlers to come in anyway.
       */
      live: async () => {
        const orgId = await soleShop();
        if (!orgId) return false;
        if (await putAway(orgId, "shop")) return false;
        return (await settingsFor(orgId)).hostedStorefront;
      },
    });

    registerShopOnboarding(ctx);

    ctx.registerNav({
      id: "shop",
      label: "Shop",
      order: 26,
      group: "Sales",
      icon: "store",
      requires: { shop: ["read"] },
    });

    /**
     * Its pages, as pages.
     *
     * Eight screens behind one entry meant the module had nothing to put in
     * the sidebar's second level, and its work was reachable only by knowing
     * which tab it was filed under. Somebody looking for their orders is
     * looking for a place.
     */
    /*
     * Under headings, because ten rows is a list rather than a menu.
     *
     * The dashboard leads with no heading, the way every module's does. The
     * rest are grouped the way a shopkeeper thinks about them: what is for
     * sale, how much of it there is, what has been bought, and the settings
     * underneath. A heading is a row that opens; what must not happen is a
     * page hung off a page, which is one level below anything the panel
     * draws and is how screens go missing.
     */
    for (const page of [
      { id: "shop-dashboard", label: "Dashboard", icon: "gauge" },
      // What is for sale, and what it costs.
      {
        id: "shop-products",
        label: "Products",
        icon: "package",
        section: "Catalog",
      },
      {
        id: "shop-types",
        label: "Types & attributes",
        icon: "tag",
        section: "Catalog",
      },
      {
        id: "shop-categories",
        label: "Categories",
        icon: "boxes",
        section: "Catalog",
      },
      {
        id: "shop-discounts",
        label: "Discounts",
        icon: "tag",
        section: "Catalog",
      },
      /*
       * Beside Discounts, because that is what somebody is looking for.
       *
       * "Timed prices" rather than "Happy hour": the same screen sets up a
       * lunch deal, a late licence and a weekend rate, and naming it after one
       * of them sends anybody wanting the others looking elsewhere.
       */
      {
        id: "shop-price-windows",
        label: "Timed prices",
        icon: "clock",
        section: "Catalog",
      },
      // How much of it there is.
      {
        id: "shop-inventory",
        label: "Inventory",
        icon: "boxes",
        section: "Stock",
      },
      // What has been bought, and by whom.
      {
        id: "shop-orders",
        label: "Orders",
        icon: "receipt",
        section: "Orders",
      },
      {
        id: "shop-customers",
        label: "Customers",
        icon: "users",
        section: "Orders",
      },
      // What a sale has to satisfy before it can be taken.
      {
        id: "shop-selling",
        label: "Delivery & tax",
        icon: "package",
        section: "Setup",
      },
      {
        id: "shop-settings",
        label: "Settings",
        icon: "settings",
        section: "Setup",
      },
    ].entries()) {
      ctx.registerNav({
        ...page[1],
        // Beside its parent: `order` sorts the whole nav, not each module.
        order: 26 + (page[0] + 1) / 100,
        parent: "shop",
        group: "Sales",
        requires: { shop: ["read"] },
      });
    }
    for (const p of ["read", "create", "update", "delete"]) {
      ctx.registerPermission(`shop:${p}`);
    }

    /**
     * Checked per request as well as at load.
     *
     * The loader already refuses this bundle on an unentitled instance — that
     * is the first layer. This is the second: a licence can lapse while the
     * process is running, and the moment it does these endpoints should stop
     * existing rather than answer until the next restart. 404 rather than
     * 403, so an unlicensed instance looks the same as one that never had
     * the bundle.
     *
     * Only the working side takes it. The storefront, the checkout, the
     * customer accounts, the order-status and download links, the payment
     * webhooks and the product images belong to the business's own
     * customers, and a billing lapse must not turn into an abandoned basket
     * or a paid-for file that will not download.
     *
     * The predicate is the loader's own: the module's id. If this bundle
     * ever gains `includedWith`, this check gains it too, or the routes of a
     * paying customer vanish while their licence stands.
     */
    const moduleOnly = defineMiddleware(async (c, next) => {
      if (!ctx.entitled({ module: "shop" })) return c.notFound();
      await next();
    });

    // Ahead of the audit trail, which reads a JSON body before any route.
    limitPictureUploads(ctx);
    // First, so everything registered after it is covered.
    registerAudit(ctx);
    registerAuditReader(ctx, moduleOnly);
    registerCatalogue(ctx, moduleOnly);
    registerMedia(ctx, moduleOnly);
    registerCustomerAccounts(ctx);
    registerCustomerSelfService(ctx);
    registerShopAccountSection(ctx);
    registerProductTypes(ctx, moduleOnly);
    registerCustomers(ctx, moduleOnly);
    registerPrivacy(ctx, moduleOnly);
    registerWarehouses(ctx, moduleOnly);

    /**
     * Baskets nobody came back to.
     *
     * An abandoned checkout holds a name and an address for a sale that never
     * happened, which is personal data kept for no purpose. Swept nightly.
     */
    ctx.registerJob({
      name: "sweep-baskets",
      cron: "23 3 * * *",
      handler: () => sweepAbandonedBaskets(),
    });

    /**
     * Orders and shop customers a year of history left unlinked or
     * untokened. A monthly safety net beside `linkContact`'s own work on
     * every order, and run once at boot too, so a fresh install's existing
     * data catches up without waiting a month for it.
     */
    ctx.registerJob({
      name: "backfill-account-links",
      cron: "9 4 3 * *",
      runAtBoot: true,
      handler: () => backfillShopAccountLinks(),
    });

    /*
     * Stripe creates the balance transaction carrying the fee after it sends
     * the webhook, so asking at the moment of payment usually finds nothing.
     * Hourly is soon enough that the books are right the same morning, and
     * rare enough that it is a handful of API calls a day.
     */
    /**
     * Orders nobody ever paid for.
     *
     * Placing an order claims its stock, so a shelf cannot be sold out from
     * under somebody mid-checkout. A buyer who closes the tab never comes back
     * to release it, and the claim stood for ever — four abandoned checkouts
     * held every candle a shop had. Swept nightly, well after the window in
     * which a slow bank payment could still arrive.
     */
    ctx.registerJob({
      name: "expire-unpaid-orders",
      cron: "41 3 * * *",
      handler: () => expireUnpaidOrders(),
    });

    ctx.registerJob({
      name: "catch-up-fees",
      cron: "17 * * * *",
      // Re-checked per run, not just at boot: this one calls Stripe and
      // posts to the books, which is the paid feature working unattended
      // after a lapse. The two sweeps above are different on purpose — they
      // only delete stale personal data, and a lapse must not turn a privacy
      // promise off.
      handler: async () => {
        if (!ctx.entitled({ module: "shop" })) {
          return { skipped: "not entitled" };
        }
        return catchUpFees();
      },
    });
    registerSellingAdmin(ctx, moduleOnly);
    registerPriceWindowAdmin(ctx, moduleOnly);
    /*
     * What a plugin may use. Offered rather than exported, because a bundle
     * ships alone and the container links only the platform's packages — one
     * bundle importing another resolves in development and fails on a
     * customer's instance.
     */
    ctx.provide("shop", shopApi);
    registerStorefrontApi(ctx);
    registerOrdersApi(ctx, moduleOnly);
    registerStorefrontHost(ctx);
    registerShopSummary(ctx, moduleOnly);
    registerShopSearch(ctx);
  },
});

export { buyableVariant, catalogueFor };
