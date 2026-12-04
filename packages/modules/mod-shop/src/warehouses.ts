import {
  activeOrganizationId,
  requirePermission,
  requireSession,
} from "@sentrello/auth/hono";
import {
  and,
  asc,
  at,
  db,
  desc,
  eq,
  gte,
  ilike,
  inArray,
  or,
  sql,
} from "@sentrello/db";
import { asFlag, asTextOrNothing, fits } from "@sentrello/db/request-values";
import { asText } from "@sentrello/db/text-columns";
import { dayAfter, demandDay } from "@sentrello/db/timezone";
import type { ModuleContext, RouteContext } from "@sentrello/module-sdk";
import { slugify } from "./catalogue";
import type { ModuleOnly } from "./helpers";
import { defaultWarehouse, removeStock, setStock } from "./inventory";
import { shopProducts, shopVariants } from "./schema";
import {
  shopAllocations,
  shopStock,
  shopStockMoves,
  shopWarehouses,
} from "./schema-inventory";
import { normalisePlace } from "./subdivisions";

/**
 * Where stock is kept, and what is in each place.
 *
 * The screen half of the inventory model. The Inventory module reads the same
 * tables directly rather than through here — it is a module on the same
 * instance, not a client — so these routes exist for the shopkeeper, not as
 * an integration surface.
 */

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const idFrom = (c: RouteContext) => {
  const value = c.req.param("id");
  return value && UUID.test(value) ? value : null;
};

export function registerWarehouses(ctx: ModuleContext, moduleOnly: ModuleOnly) {
  ctx.app.get(
    "/api/shop/warehouses",
    requireSession(),
    requirePermission({ shop: ["read"] }),
    moduleOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      // Created on first read, so a shop always has somewhere to put things.
      await defaultWarehouse(orgId);
      const rows = await db
        .select()
        .from(shopWarehouses)
        .where(eq(shopWarehouses.organizationId, orgId))
        .orderBy(asc(shopWarehouses.createdAt));
      return c.json({ warehouses: rows });
    },
  );

  ctx.app.post(
    "/api/shop/warehouses",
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
      if (!name) return c.json({ error: "give it a name" }, 400);

      const [made] = await db
        .insert(shopWarehouses)
        .values({
          organizationId: orgId,
          name,
          slug: slugify(name),
          addressLine1: asText(body.addressLine1, "addressLine1") || null,
          addressLine2: asText(body.addressLine2, "addressLine2") || null,
          city: asText(body.city, "city") || null,
          postcode: asText(body.postcode, "postcode") || null,
          /*
           * The shop's own place, cleaned the same way a customer's is.
           *
           * It is a rate lookup too: a counter sale is taxed where the shop
           * stands, and a location saved as "california" against a rate
           * recorded under "CA" matched nothing and rang the whole till
           * through at zero.
           */
          ...normalisePlace(body.country, body.region),
          email: asText(body.email, "email") || null,
          collection: asFlag(body.collection, "collection", false),
          sellable: asFlag(body.sellable, "sellable", true),
        })
        .onConflictDoNothing()
        .returning();
      if (!made) return c.json({ error: "that name is already in use" }, 409);
      return c.json({ warehouse: made }, 201);
    },
  );

  ctx.app.patch(
    "/api/shop/warehouses/:id",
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

      const patch: Record<string, unknown> = {};
      const name = asTextOrNothing(body.name, "name")?.trim();
      // The screen sends the whole location back, so an emptied Name box
      // arrives here — and was skipped, the old name kept, with a 200.
      if (body.name !== undefined && !name) {
        return c.json({ error: "name cannot be empty" }, 400);
      }
      if (name) patch.name = name;
      for (const field of [
        "addressLine1",
        "addressLine2",
        "city",
        "postcode",
        "email",
      ] as const) {
        if (body[field] !== undefined) {
          // `asText`, as the create reads them: `String({})` is the words
          // "[object Object]", and that was a location's city.
          patch[field] = asText(body[field], field) || null;
        }
      }
      // Together, because a region is only meaningful under its country: a
      // patch that moved the country and left "CA" behind would read as
      // California in the United States and as nothing in Canada.
      if (body.country !== undefined || body.region !== undefined) {
        const [row] = await db
          .select({
            country: shopWarehouses.country,
            region: shopWarehouses.region,
          })
          .from(shopWarehouses)
          .where(
            and(
              eq(shopWarehouses.organizationId, orgId),
              eq(shopWarehouses.id, id),
            ),
          )
          .limit(1);
        Object.assign(
          patch,
          normalisePlace(
            body.country !== undefined ? body.country : row?.country,
            body.region !== undefined ? body.region : row?.region,
          ),
        );
      }
      if (body.collection !== undefined)
        patch.collection = asFlag(body.collection, "collection");
      if (body.sellable !== undefined)
        patch.sellable = asFlag(body.sellable, "sellable");

      const [updated] = await db
        .update(shopWarehouses)
        .set(patch)
        .where(
          and(
            eq(shopWarehouses.id, id),
            eq(shopWarehouses.organizationId, orgId),
          ),
        )
        .returning();
      if (!updated) return c.json({ error: "not found" }, 404);
      return c.json({ warehouse: updated });
    },
  );

  ctx.app.delete(
    "/api/shop/warehouses/:id",
    requireSession(),
    requirePermission({ shop: ["delete"] }),
    moduleOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const id = idFrom(c);
      if (!id) return c.json({ error: "not found" }, 404);

      const places = await db
        .select({ id: shopWarehouses.id })
        .from(shopWarehouses)
        .where(eq(shopWarehouses.organizationId, orgId));
      /*
       * The place has to be this business's before anything is counted on
       * it. The stock lookup below used to go by the warehouse id alone, so
       * another business's warehouse id emptied that business's shelves of
       * every zero-count line, and then deleted nothing of ours.
       */
      if (!places.some((place) => place.id === id)) {
        return c.json({ error: "not found" }, 404);
      }
      if (places.length <= 1) {
        // A shop with nowhere to keep anything cannot sell anything, and the
        // error is easier to read here than the four confusing ones later.
        return c.json({ error: "a shop needs somewhere to keep things" }, 409);
      }

      const held = await db
        .select({ id: shopStock.id, quantity: shopStock.quantity })
        .from(shopStock)
        .where(
          and(
            eq(shopStock.warehouseId, id),
            eq(shopStock.organizationId, orgId),
          ),
        );
      if (held.some((row) => row.quantity !== 0)) {
        // Deleting stock by deleting the shelf it is on is how a count goes
        // wrong in a way nobody can explain afterwards.
        return c.json(
          { error: "move or zero its stock before removing it" },
          409,
        );
      }

      await removeStock(held.map((row) => row.id));
      await db
        .delete(shopWarehouses)
        .where(
          and(
            eq(shopWarehouses.id, id),
            eq(shopWarehouses.organizationId, orgId),
          ),
        );
      return c.json({ ok: true });
    },
  );

  /**
   * What is in one place, with what each line is spoken for.
   *
   * Searched, sorted and paged where the data is. It used to be every line at
   * the place, every time — a location with a few hundred SKUs sent all of
   * them down, with no way to find one or to see them in a useful order.
   */
  ctx.app.get(
    "/api/shop/warehouses/:id/stock",
    requireSession(),
    requirePermission({ shop: ["read"] }),
    moduleOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const id = idFrom(c);
      if (!id) return c.json({ error: "not found" }, 404);

      /*
       * Proves the *place* is this organization's, not merely that the stock
       * rows join to it. A warehouse id from another organization has to 404
       * here — the stock filter below is scoped by organization too, but that
       * alone only stops the wrong stock from being read; it says nothing
       * about whether the shelf being asked for is this business's at all.
       */
      const [place] = await db
        .select({ id: shopWarehouses.id })
        .from(shopWarehouses)
        .where(
          and(
            eq(shopWarehouses.id, id),
            eq(shopWarehouses.organizationId, orgId),
          ),
        )
        .limit(1);
      if (!place) return c.json({ error: "not found" }, 404);

      const q = (c.req.query("q") ?? "").trim();
      const perPage = Math.min(
        100,
        Math.max(10, Number.parseInt(c.req.query("perPage") ?? "50", 10) || 50),
      );
      const page = Math.max(
        1,
        Number.parseInt(c.req.query("page") ?? "1", 10) || 1,
      );

      /*
       * How the page is ordered. The same allow-list shape as products and
       * orders: anything not on it falls back to the default rather than
       * being interpolated into an order-by, which is a query somebody else
       * gets to write. Matches this endpoint's own former default — by
       * product name, ascending — so a screen moving onto this does not
       * silently change what it opens to.
       */
      const direction = c.req.query("order") === "desc" ? desc : asc;
      const sortFields = {
        productName: direction(shopProducts.name),
        sku: direction(shopVariants.sku),
        quantity: direction(shopStock.quantity),
        allocated: direction(shopStock.allocated),
        available: direction(
          sql`(${shopStock.quantity} - ${shopStock.allocated})`,
        ),
      };
      // `Object.hasOwn`, not `??`: `{}["constructor"]` is `Object`, not
      // undefined, so a `??` fallback never sees a prototype property go by.
      const sortKey = c.req.query("sort") ?? "productName";
      const ordering = Object.hasOwn(sortFields, sortKey)
        ? sortFields[sortKey as keyof typeof sortFields]
        : sortFields.productName;

      const where = and(
        eq(shopStock.organizationId, orgId),
        eq(shopStock.warehouseId, id),
        q
          ? or(
              ilike(shopProducts.name, `%${q}%`),
              ilike(shopVariants.sku, `%${q}%`),
            )
          : undefined,
      );

      const [counted] = await db
        .select({ total: sql<number>`count(*)::int` })
        .from(shopStock)
        .innerJoin(shopVariants, eq(shopVariants.id, shopStock.variantId))
        .innerJoin(shopProducts, eq(shopProducts.id, shopVariants.productId))
        .where(where);

      const rows = await db
        .select({
          stockId: shopStock.id,
          variantId: shopVariants.id,
          sku: shopVariants.sku,
          variantName: shopVariants.name,
          productName: shopProducts.name,
          quantity: shopStock.quantity,
          allocated: shopStock.allocated,
        })
        .from(shopStock)
        .innerJoin(shopVariants, eq(shopVariants.id, shopStock.variantId))
        .innerJoin(shopProducts, eq(shopProducts.id, shopVariants.productId))
        .where(where)
        // Every variant of a product shares its name, so the stock row's id
        // breaks the tie and a page turn neither repeats nor drops one.
        .orderBy(ordering, direction(shopStock.id))
        .limit(perPage)
        .offset((page - 1) * perPage);

      return c.json({
        stock: rows.map((row) => ({
          ...row,
          available: row.quantity - row.allocated,
        })),
        total: counted?.total ?? rows.length,
        page,
        perPage,
      });
    },
  );

  /** Counting something, receiving a delivery, writing off a breakage. */
  ctx.app.put(
    "/api/shop/warehouses/:id/stock",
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

      const variantId = asText(body.variantId, "variantId");
      if (!UUID.test(variantId)) return c.json({ error: "no such thing" }, 400);
      if (!Number.isInteger(body.quantity)) {
        return c.json({ error: "a count is a whole number" }, 400);
      }
      if ((body.quantity as number) < 0) {
        return c.json({ error: "a count cannot be negative" }, 400);
      }
      fits(body.quantity as number, "quantity");

      const [mine] = await db
        .select({ id: shopVariants.id })
        .from(shopVariants)
        .where(
          and(
            eq(shopVariants.id, variantId),
            eq(shopVariants.organizationId, orgId),
          ),
        )
        .limit(1);
      if (!mine) return c.json({ error: "no such thing" }, 404);

      // And the shelf has to be ours too: a count posted into another
      // business's warehouse is stock that business's books never had.
      const [place] = await db
        .select({ id: shopWarehouses.id })
        .from(shopWarehouses)
        .where(
          and(
            eq(shopWarehouses.id, id),
            eq(shopWarehouses.organizationId, orgId),
          ),
        )
        .limit(1);
      if (!place) return c.json({ error: "not found" }, 404);

      /*
       * The count the screen was showing, when it sends one.
       *
       * A count typed over a list that refreshed underneath it — a sale, a
       * delivery booked at the other till — would otherwise put back the
       * number somebody saw a minute ago and undo whatever happened since.
       * Optional, because a count from a stocktake sheet means "this is what
       * is there now" whatever the shelf said before.
       */
      if (body.expectedQuantity !== undefined) {
        if (!Number.isInteger(body.expectedQuantity)) {
          return c.json({ error: "a count is a whole number" }, 400);
        }
        const [now] = await db
          .select({ quantity: shopStock.quantity })
          .from(shopStock)
          .where(
            and(
              eq(shopStock.organizationId, orgId),
              eq(shopStock.warehouseId, id),
              eq(shopStock.variantId, variantId),
            ),
          )
          .limit(1);
        const current = now?.quantity ?? 0;
        if (current !== body.expectedQuantity) {
          return c.json(
            {
              error: `the count changed while you were typing — it is now ${current}`,
              quantity: current,
            },
            409,
          );
        }
      }

      await setStock({
        orgId,
        variantId,
        warehouseId: id,
        quantity: body.quantity as number,
        reason: asTextOrNothing(body.reason, "reason") ?? "correction",
        note: asTextOrNothing(body.note, "note")?.slice(0, 200),
      });
      return c.json({ ok: true });
    },
  );

  /**
   * Why a count is what it is.
   *
   * The shop only needs the number; this is the history the Inventory module
   * is being built to work from, and it is readable here because the person
   * asking "where did four of these go" is usually the shopkeeper.
   *
   * An audit feed, so its filters are a reason and a date range rather than a
   * search box — "what came in last week" and "every breakage in March" are
   * the questions a count that looks wrong actually raises, and neither of
   * them is a word anybody can type. The shared list contract rides
   * alongside: `page`, `perPage`, and a `total` beside the rows. It used to
   * hand back the newest two hundred and nothing else, which is a history
   * that quietly stops answering the month somebody needs.
   *
   * The rows come back under `stock-moves`, not `moves`: the list machinery
   * reads them from the resource's own last path segment, and this one is
   * hyphenated.
   */
  ctx.app.get(
    "/api/shop/stock-moves",
    requireSession(),
    requirePermission({ shop: ["read"] }),
    moduleOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const reason = (c.req.query("reason") ?? "").trim();
      const from = c.req.query("from");
      const to = c.req.query("to");
      const perPage = Math.min(
        200,
        Math.max(1, Number.parseInt(c.req.query("perPage") ?? "50", 10) || 50),
      );
      const page = Math.max(
        1,
        Number.parseInt(c.req.query("page") ?? "1", 10) || 1,
      );

      const where = and(
        eq(shopStockMoves.organizationId, orgId),
        ...(reason ? [eq(shopStockMoves.reason, reason)] : []),
        ...(from ? [gte(shopStockMoves.createdAt, demandDay(from))] : []),
        // The whole of the day named, not midnight at its start.
        ...(to ? [sql`${shopStockMoves.createdAt} < ${at(dayAfter(to))}`] : []),
      );

      const [rows, [counted]] = await Promise.all([
        db
          .select({
            id: shopStockMoves.id,
            delta: shopStockMoves.delta,
            reason: shopStockMoves.reason,
            reference: shopStockMoves.reference,
            note: shopStockMoves.note,
            createdAt: shopStockMoves.createdAt,
            warehouseId: shopStock.warehouseId,
            variantId: shopStock.variantId,
            sku: shopVariants.sku,
            productName: shopProducts.name,
          })
          .from(shopStockMoves)
          .innerJoin(shopStock, eq(shopStock.id, shopStockMoves.stockId))
          .innerJoin(shopVariants, eq(shopVariants.id, shopStock.variantId))
          .innerJoin(shopProducts, eq(shopProducts.id, shopVariants.productId))
          .where(where)
          // An order's lines move stock in one instant; the id orders them.
          .orderBy(desc(shopStockMoves.createdAt), desc(shopStockMoves.id))
          .limit(perPage)
          .offset((page - 1) * perPage),
        db
          .select({ total: sql<number>`count(*)::int` })
          .from(shopStockMoves)
          .where(where),
      ]);

      return c.json({
        "stock-moves": rows,
        total: counted?.total ?? 0,
        page,
        perPage,
      });
    },
  );
}
