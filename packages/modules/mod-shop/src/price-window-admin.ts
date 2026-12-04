import {
  activeOrganizationId,
  requirePermission,
  requireSession,
} from "@sentrello/auth/hono";
import { and, asc, db, eq } from "@sentrello/db";
import {
  asFlag,
  asIdOrNothing,
  asStoredCents,
  asTextOrNothing,
  asWholeNumber,
} from "@sentrello/db/request-values";
import { asText } from "@sentrello/db/text-columns";
import { partsIn, timezoneFor } from "@sentrello/db/timezone";
import type { ModuleContext, RouteContext } from "@sentrello/module-sdk";
import type { ModuleOnly } from "./helpers";
import { covers } from "./price-windows";
import { shopPriceWindowItems, shopPriceWindows, shopVariants } from "./schema";

/**
 * Setting up an offer that is on for part of the week.
 *
 * The screen a business actually uses, because a feature nobody can reach is
 * not a feature — this module has shipped that mistake before. See
 * `price-windows.ts` for what a window means and when it is on.
 */

/** Minutes from local midnight, from whatever the form sent. */
function minuteOf(value: unknown, field: string): number | null {
  if (value === undefined || value === null || value === "") return null;
  // A whole number from anybody calling the API, or a 400 naming the field.
  if (typeof value !== "string") {
    const minute = asWholeNumber(value, field);
    return minute >= 0 && minute <= 24 * 60 ? minute : null;
  }
  // "14:30" from a time input.
  const text = value.trim();
  const match = /^(\d{1,2}):(\d{2})$/.exec(text);
  if (!match) return null;
  const hours = Number(match[1]);
  const minutes = Number(match[2]);
  if (hours > 24 || minutes > 59) return null;
  const total = hours * 60 + minutes;
  return total <= 24 * 60 ? total : null;
}

/** ISO weekdays, deduplicated and in order, from whatever arrived. */
function weekdaysOf(value: unknown): number[] | null {
  if (!Array.isArray(value)) return null;
  // `Number([3])` is 3, so a list inside the list was a Wednesday.
  const days = [
    ...new Set(value.map((d, i) => asWholeNumber(d, `weekdays[${i}]`))),
  ].sort((a, b) => a - b);
  if (days.some((d) => !Number.isInteger(d) || d < 1 || d > 7)) return null;
  return days;
}

export function registerPriceWindowAdmin(
  ctx: ModuleContext,
  moduleOnly: ModuleOnly,
) {
  ctx.app.get(
    "/api/shop/price-windows",
    requireSession(),
    requirePermission({ shop: ["read"] }),
    moduleOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const windows = await db
        .select()
        .from(shopPriceWindows)
        .where(eq(shopPriceWindows.organizationId, orgId))
        .orderBy(asc(shopPriceWindows.name));

      // The business's own clock, for `onNow` below.
      const now = partsIn(new Date(), await timezoneFor(orgId));

      /*
       * Each window's items with it, because the screen is one list and a
       * second request per row is a screen that draws in pieces.
       */
      const items = await db
        .select({
          windowId: shopPriceWindowItems.windowId,
          variantId: shopPriceWindowItems.variantId,
          currency: shopPriceWindowItems.currency,
          priceCents: shopPriceWindowItems.priceCents,
          variantName: shopVariants.name,
          ordinaryCents: shopVariants.priceCents,
        })
        .from(shopPriceWindowItems)
        .innerJoin(
          shopVariants,
          eq(shopVariants.id, shopPriceWindowItems.variantId),
        )
        .where(eq(shopVariants.organizationId, orgId));

      return c.json({
        windows: windows.map((w) => ({
          ...w,
          /*
           * Whether it is on right now, answered by the same function the
           * pricing uses.
           *
           * A schedule is the one setting somebody cannot check by reading it
           * back — "Mon–Fri 12:00–16:00" looks right whether or not the code
           * agrees, and a window that is quietly never on is a business
           * wondering why nobody is getting the offer.
           */
          onNow: covers(w, now),
          items: items
            .filter((i) => i.windowId === w.id)
            .map(({ windowId: _, ...rest }) => rest),
        })),
      });
    },
  );

  ctx.app.post(
    "/api/shop/price-windows",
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
      if (!name) return c.json({ error: "give the offer a name" }, 400);

      const weekdays = weekdaysOf(body.weekdays);
      if (!weekdays) {
        return c.json({ error: "days are 1 for Monday to 7 for Sunday" }, 400);
      }
      /*
       * An empty week is refused here and off everywhere else.
       *
       * `covers` reads no days as "never", which is the safe reading of a
       * half-filled form. Saying so at the door as well means a business finds
       * out now rather than wondering why the offer never came on.
       */
      if (weekdays.length === 0) {
        return c.json({ error: "pick at least one day" }, 400);
      }

      const startMinute = minuteOf(
        body.startMinute ?? body.start,
        "startMinute",
      );
      const endMinute = minuteOf(body.endMinute ?? body.end, "endMinute");
      if (startMinute === null || endMinute === null) {
        return c.json({ error: "times are like 12:00 and 16:00" }, 400);
      }
      if (startMinute === endMinute) {
        return c.json(
          {
            error: "a window that starts and ends at the same time is never on",
          },
          400,
        );
      }

      const atTill = asFlag(body.atTill, "atTill", true);
      const online = asFlag(body.online, "online", false);
      if (!atTill && !online) {
        return c.json(
          { error: "an offer that applies nowhere cannot be saved" },
          400,
        );
      }

      const [made] = await db
        .insert(shopPriceWindows)
        .values({
          organizationId: orgId,
          name,
          weekdays,
          startMinute,
          endMinute,
          atTill,
          online,
          active: asFlag(body.active, "active", true),
        })
        .returning();
      return c.json({ window: made }, 201);
    },
  );

  ctx.app.put(
    "/api/shop/price-windows/:id",
    requireSession(),
    requirePermission({ shop: ["update"] }),
    moduleOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const body = (await c.req.json().catch(() => ({}))) as Record<
        string,
        unknown
      >;

      const patch: Record<string, unknown> = {};
      if (body.name !== undefined) {
        const name = asText(body.name, "name").trim();
        if (!name) return c.json({ error: "give the offer a name" }, 400);
        patch.name = name;
      }
      if (body.weekdays !== undefined) {
        const weekdays = weekdaysOf(body.weekdays);
        if (!weekdays || weekdays.length === 0) {
          return c.json({ error: "pick at least one day" }, 400);
        }
        patch.weekdays = weekdays;
      }
      // The create's own spellings too: `start` and `end` were taken on the
      // way in and answered 200 here with the old hours kept.
      for (const [key, raw] of [
        ["startMinute", body.startMinute ?? body.start],
        ["endMinute", body.endMinute ?? body.end],
      ] as const) {
        if (raw === undefined) continue;
        const minute = minuteOf(raw, key);
        if (minute === null) {
          return c.json({ error: "times are like 12:00 and 16:00" }, 400);
        }
        patch[key] = minute;
      }
      if (body.atTill !== undefined)
        patch.atTill = asFlag(body.atTill, "atTill", false);
      if (body.online !== undefined)
        patch.online = asFlag(body.online, "online", false);
      if (body.active !== undefined)
        patch.active = asFlag(body.active, "active", false);

      if (Object.keys(patch).length === 0) {
        return c.json({ error: "nothing to change" }, 400);
      }

      const [updated] = await db
        .update(shopPriceWindows)
        .set(patch)
        .where(
          and(
            eq(shopPriceWindows.id, c.req.param("id") ?? ""),
            eq(shopPriceWindows.organizationId, orgId),
          ),
        )
        .returning();
      if (!updated) return c.json({ error: "not found" }, 404);
      return c.json({ window: updated });
    },
  );

  ctx.app.delete(
    "/api/shop/price-windows/:id",
    requireSession(),
    requirePermission({ shop: ["delete"] }),
    moduleOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const [gone] = await db
        .delete(shopPriceWindows)
        .where(
          and(
            eq(shopPriceWindows.id, c.req.param("id") ?? ""),
            eq(shopPriceWindows.organizationId, orgId),
          ),
        )
        .returning({ id: shopPriceWindows.id });
      if (!gone) return c.json({ error: "not found" }, 404);
      return c.json({ ok: true });
    },
  );

  /**
   * What the offer covers, set as a whole rather than a row at a time.
   *
   * A business editing an offer is deciding which drinks are on it, and sending
   * the list replaces the list — the same shape as the tables a ticket sits on.
   * A row at a time means a screen that has to reconcile, and two staff editing
   * at once silently merging their answers.
   */
  ctx.app.put(
    "/api/shop/price-windows/:id/items",
    requireSession(),
    requirePermission({ shop: ["update"] }),
    moduleOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const windowId = c.req.param("id") ?? "";
      const body = (await c.req.json().catch(() => ({}))) as Record<
        string,
        unknown
      >;

      const [window] = await db
        .select({ id: shopPriceWindows.id })
        .from(shopPriceWindows)
        .where(
          and(
            eq(shopPriceWindows.id, windowId),
            eq(shopPriceWindows.organizationId, orgId),
          ),
        )
        .limit(1);
      if (!window) return c.json({ error: "not found" }, 404);

      const wanted = Array.isArray(body.items) ? body.items : null;
      if (!wanted) return c.json({ error: "send a list of items" }, 400);

      const rows: {
        windowId: string;
        variantId: string;
        currency: string;
        priceCents: number;
      }[] = [];
      for (const [i, raw] of wanted.entries()) {
        // Each read or refused by name: `Number([])` was a price of nought.
        const item = (raw ?? {}) as Record<string, unknown>;
        const at = `items[${i}]`;
        const variantId =
          asIdOrNothing(item.variantId, `${at}.variantId`) ?? "";
        const currency = (
          asTextOrNothing(item.currency, `${at}.currency`) ?? ""
        ).toUpperCase();
        const priceCents = asStoredCents(item.priceCents, `${at}.priceCents`);
        if (!variantId || !/^[A-Z]{3}$/.test(currency)) {
          return c.json(
            { error: "each item needs a variant and a currency" },
            400,
          );
        }
        if (!Number.isInteger(priceCents) || priceCents < 0) {
          return c.json(
            { error: "a price is whole cents, and not negative" },
            400,
          );
        }
        rows.push({ windowId, variantId, currency, priceCents });
      }

      /*
       * This shop's own variants, checked rather than trusted.
       *
       * The id arrives from a form, and without this a window could be hung on
       * another business's product — which would then be priced by this
       * business's offer the next time anybody bought it.
       */
      for (const row of rows) {
        const [mine] = await db
          .select({ id: shopVariants.id })
          .from(shopVariants)
          .where(
            and(
              eq(shopVariants.id, row.variantId),
              eq(shopVariants.organizationId, orgId),
            ),
          )
          .limit(1);
        if (!mine) return c.json({ error: "not found" }, 404);
      }

      await db
        .delete(shopPriceWindowItems)
        .where(eq(shopPriceWindowItems.windowId, windowId));
      if (rows.length > 0) {
        await db.insert(shopPriceWindowItems).values(rows);
      }
      return c.json({ ok: true, items: rows.length });
    },
  );
}
