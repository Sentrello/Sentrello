import {
  activeOrganizationId,
  requirePermission,
  requireSession,
} from "@sentrello/auth/hono";
import { and, asc, db, eq, isNull, sql } from "@sentrello/db";
import { bpToPpm } from "@sentrello/db/money";
import { ownedIdOrNothing } from "@sentrello/db/owned";
import {
  asFlag,
  asStoredCents,
  asStoredCentsOrNothing,
  asTextOrNothing,
  asWholeNumber,
  asWholeNumberOrNothing,
  fits,
  noughtOrMore,
  RequestFieldError,
} from "@sentrello/db/request-values";
import { asText } from "@sentrello/db/text-columns";
import { demandDay } from "@sentrello/db/timezone";
import type { ModuleContext, RouteContext } from "@sentrello/module-sdk";
import { canadianRateWarnings } from "./checkout";
import { refuseUnwritable } from "./helpers";
import {
  shopCategories,
  shopProducts,
  shopRegions,
  shopTaxClasses,
  shopTaxRates,
} from "./schema";
import {
  shopDiscounts,
  shopShippingRates,
  shopShippingZones,
} from "./schema-sales";
import { normalisePlace } from "./subdivisions";

/**
 * Setting up the selling side: where the shop delivers and for how much, what
 * tax applies where, and what codes are being honoured.
 *
 * Behind a session and the shop permission throughout. The storefront reads
 * none of this directly — it asks a checkout what the delivery options are,
 * and the checkout works them out.
 */

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const RATE_KINDS = new Set(["flat", "weight", "price", "pickup"]);
const DISCOUNT_KINDS = new Set(["percent", "fixed", "shipping"]);

const idFrom = (c: RouteContext) => {
  const value = c.req.param("id");
  return value && UUID.test(value) ? value : null;
};

/** Two-letter country codes, upper case, and nothing that is not one. */
function countries(input: unknown): string[] {
  if (input === undefined || input === null) return [];
  // A list, or a 400: `{}` here was a region selling to nowhere.
  if (!Array.isArray(input)) {
    throw new RequestFieldError("countries", "countries has to be a list.");
  }
  return [
    ...new Set(
      input
        .map((v, i) => {
          const code = (asTextOrNothing(v, `countries[${i}]`) ?? "")
            .trim()
            .toUpperCase();
          // Refused by name: "Canada" or "USA" was dropped with a 201 or a
          // 200, and the region quietly sold to fewer places than it said.
          if (code && !/^[A-Z]{2}$/.test(code)) {
            throw new RequestFieldError(
              `countries[${i}]`,
              `countries[${i}] is a two-letter country code, like CA — not ${code}`,
            );
          }
          return code;
        })
        .filter(Boolean),
    ),
  ].slice(0, 250);
}

export function registerSellingAdmin(ctx: ModuleContext) {
  // --- where the shop sells, and in what money -------------------------------
  //
  // A region groups countries and names the currency a buyer in them is priced
  // in. **Nothing could create one**, which made this the only thing choosing a
  // buyer's currency and always absent: `regionFor` returned null for every
  // shop, every buyer was priced in the shop's own currency, and the per-currency
  // prices a variant can carry could never be selected for anybody. In four
  // markets. The onboarding step "Say where you deliver to" had been asking for
  // this since the module shipped, pointing at a screen with no control on it.
  //
  // Found by sweeping every onboarding step's completion check against the
  // tables the product actually writes; this was the only one left after the
  // documentation module's own version of it.

  ctx.app.get(
    "/api/shop/regions",
    requireSession(),
    requirePermission({ shop: ["read"] }),
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const regions = await db
        .select()
        .from(shopRegions)
        .where(eq(shopRegions.organizationId, orgId))
        .orderBy(asc(shopRegions.name));
      return c.json({ regions });
    },
  );

  /**
   * One default, held by whoever was asked for it last.
   *
   * A shop with two defaults prices a buyer from an unlisted country by
   * whichever row the database happened to return, which is a different answer
   * on different days. Shared by the create and the update so the rule cannot
   * hold on one path and not the other.
   */
  const makeOnlyDefault = async (orgId: string, id: string) => {
    await db
      .update(shopRegions)
      .set({ isDefault: false })
      .where(eq(shopRegions.organizationId, orgId));
    await db
      .update(shopRegions)
      .set({ isDefault: true })
      .where(eq(shopRegions.id, id));
  };

  ctx.app.post(
    "/api/shop/regions",
    requireSession(),
    requirePermission({ shop: ["create"] }),
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const body = (await c.req.json().catch(() => ({}))) as Record<
        string,
        unknown
      >;
      const name = asText(body.name, "name").trim();
      if (!name) return c.json({ error: "a name is required" }, 400);

      /*
       * A currency, in so many words, and never a default of our own. Three of
       * the four markets this product sells into are not in dollars, and a
       * currency guessed here is one the whole order inherits — the price, the
       * tax and the ledger entry behind it.
       */
      const currency = asText(body.currency, "currency").trim().toUpperCase();
      if (!/^[A-Z]{3}$/.test(currency)) {
        return c.json(
          { error: "a three-letter currency code is required, such as EUR" },
          400,
        );
      }

      const existing = await db
        .select({ id: shopRegions.id })
        .from(shopRegions)
        .where(eq(shopRegions.organizationId, orgId));

      const [region] = await db
        .insert(shopRegions)
        .values({
          organizationId: orgId,
          name: name.slice(0, 60),
          currency,
          countries: countries(body.countries),
          // The first region is the default, the way the first shipping zone
          // is: a shop that has set one up still has an answer for a buyer
          // from a country nobody listed.
          isDefault:
            existing.length === 0 || asFlag(body.isDefault, "isDefault", false),
        })
        .returning();
      if (!region) throw new Error("region insert returned no row");

      if (region.isDefault) await makeOnlyDefault(orgId, region.id);
      return c.json({ region }, 201);
    },
  );

  ctx.app.patch(
    "/api/shop/regions/:id",
    requireSession(),
    requirePermission({ shop: ["update"] }),
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const id = idFrom(c);
      if (!id) return c.json({ error: "not found" }, 404);
      const body = (await c.req.json().catch(() => ({}))) as Record<
        string,
        unknown
      >;

      const [existing] = await db
        .select()
        .from(shopRegions)
        .where(
          and(eq(shopRegions.id, id), eq(shopRegions.organizationId, orgId)),
        );
      if (!existing) return c.json({ error: "not found" }, 404);

      /*
       * Each refused rather than answered 200 and kept: an emptied name kept
       * the old one, and the default can only move — taking it off one leaves
       * an unlisted country with no answer.
       */
      if (body.name !== undefined && !asText(body.name, "name").trim()) {
        return c.json({ error: "name cannot be empty" }, 400);
      }
      if (
        body.isDefault !== undefined &&
        !asFlag(body.isDefault, "isDefault")
      ) {
        return c.json(
          { error: "isDefault moves by making another region the default" },
          400,
        );
      }

      const currency =
        body.currency === undefined
          ? existing.currency
          : asText(body.currency, "currency").trim().toUpperCase();
      if (!/^[A-Z]{3}$/.test(currency)) {
        return c.json(
          { error: "a three-letter currency code is required, such as EUR" },
          400,
        );
      }

      const [region] = await db
        .update(shopRegions)
        .set({
          name:
            body.name === undefined
              ? existing.name
              : asText(body.name, "name").trim().slice(0, 60),
          currency,
          countries:
            body.countries === undefined
              ? existing.countries
              : countries(body.countries),
        })
        .where(eq(shopRegions.id, existing.id))
        .returning();
      if (!region) return c.json({ error: "not found" }, 404);

      /*
       * The default can be moved and never simply switched off. Turning the last
       * one off leaves a shop with regions and no answer for an unlisted country,
       * which is the state this rule exists to prevent.
       */
      if (asFlag(body.isDefault, "isDefault", false)) {
        await makeOnlyDefault(orgId, region.id);
        return c.json({ region: { ...region, isDefault: true } });
      }
      return c.json({ region });
    },
  );

  ctx.app.delete(
    "/api/shop/regions/:id",
    requireSession(),
    requirePermission({ shop: ["delete"] }),
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const id = idFrom(c);
      if (!id) return c.json({ error: "not found" }, 404);

      const [gone] = await db
        .delete(shopRegions)
        .where(
          and(eq(shopRegions.id, id), eq(shopRegions.organizationId, orgId)),
        )
        .returning();
      if (!gone) return c.json({ error: "not found" }, 404);

      /*
       * Somebody has to be the default. Deleting the one that was hands it to
       * whatever is left, rather than leaving a shop whose unlisted buyers have
       * no currency — and a shop with no regions at all is the ordinary case,
       * priced in its own currency, so there is nothing to do then.
       */
      if (gone.isDefault) {
        const [next] = await db
          .select({ id: shopRegions.id })
          .from(shopRegions)
          .where(eq(shopRegions.organizationId, orgId))
          .orderBy(asc(shopRegions.name))
          .limit(1);
        if (next) await makeOnlyDefault(orgId, next.id);
      }
      return c.json({ ok: true });
    },
  );

  // --- shipping --------------------------------------------------------------

  ctx.app.get(
    "/api/shop/shipping",
    requireSession(),
    requirePermission({ shop: ["read"] }),
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const zones = await db
        .select()
        .from(shopShippingZones)
        .where(eq(shopShippingZones.organizationId, orgId))
        .orderBy(asc(shopShippingZones.name));
      const rates = await db
        .select()
        .from(shopShippingRates)
        .where(eq(shopShippingRates.organizationId, orgId))
        .orderBy(asc(shopShippingRates.position));

      return c.json({
        zones: zones.map((z) => ({
          ...z,
          rates: rates.filter((r) => r.zoneId === z.id),
        })),
      });
    },
  );

  ctx.app.post(
    "/api/shop/shipping/zones",
    requireSession(),
    requirePermission({ shop: ["create"] }),
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const body = (await c.req.json().catch(() => ({}))) as Record<
        string,
        unknown
      >;
      const name = asText(body.name, "name").trim();
      if (!name) return c.json({ error: "a name is required" }, 400);

      const existing = await db
        .select({ id: shopShippingZones.id })
        .from(shopShippingZones)
        .where(eq(shopShippingZones.organizationId, orgId));

      const [zone] = await db
        .insert(shopShippingZones)
        .values({
          organizationId: orgId,
          name: name.slice(0, 60),
          countries: countries(body.countries),
          // The first zone catches everywhere, so a shop that has set up one
          // zone can still sell to somebody from a country nobody listed.
          isDefault:
            existing.length === 0 || asFlag(body.isDefault, "isDefault", false),
        })
        .returning();
      if (!zone) throw new Error("zone insert returned no row");

      if (zone.isDefault) {
        await db
          .update(shopShippingZones)
          .set({ isDefault: false })
          .where(eq(shopShippingZones.organizationId, orgId));
        await db
          .update(shopShippingZones)
          .set({ isDefault: true })
          .where(eq(shopShippingZones.id, zone.id));
      }
      return c.json({ zone }, 201);
    },
  );

  ctx.app.delete(
    "/api/shop/shipping/zones/:id",
    requireSession(),
    requirePermission({ shop: ["delete"] }),
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const id = idFrom(c);
      if (!id) return c.json({ error: "not found" }, 404);

      const [gone] = await db
        .delete(shopShippingZones)
        .where(
          and(
            eq(shopShippingZones.id, id),
            eq(shopShippingZones.organizationId, orgId),
          ),
        )
        .returning();
      if (!gone) return c.json({ error: "not found" }, 404);

      // The rates go with it: a rate whose zone is gone applies nowhere, and
      // would sit in the table looking like an option that is switched off.
      await db
        .delete(shopShippingRates)
        .where(eq(shopShippingRates.zoneId, gone.id));
      return c.json({ ok: true });
    },
  );

  ctx.app.post(
    "/api/shop/shipping/rates",
    requireSession(),
    requirePermission({ shop: ["create"] }),
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const body = (await c.req.json().catch(() => ({}))) as Record<
        string,
        unknown
      >;

      const zoneId = asTextOrNothing(body.zoneId, "zoneId") ?? "";
      if (!UUID.test(zoneId)) return c.json({ error: "no such zone" }, 400);
      const [zone] = await db
        .select({ id: shopShippingZones.id })
        .from(shopShippingZones)
        .where(
          and(
            eq(shopShippingZones.id, zoneId),
            eq(shopShippingZones.organizationId, orgId),
          ),
        )
        .limit(1);
      if (!zone) return c.json({ error: "no such zone" }, 400);

      const name = asText(body.name, "name").trim();
      if (!name) return c.json({ error: "a name is required" }, 400);
      const kind = asText(body.kind, "kind", "flat");
      if (!RATE_KINDS.has(kind)) {
        return c.json(
          { error: "kind must be flat, weight, price or pickup" },
          400,
        );
      }
      // Whole cents a column can keep, or a 400 naming the field.
      const priceCents = asStoredCents(body.priceCents, "priceCents");
      // A minus is refused as a minus, not in words about whole cents.
      noughtOrMore(priceCents, "priceCents");
      const taxClassId = await ownedIdOrNothing(
        shopTaxClasses,
        orgId,
        body.taxClassId,
        "taxClassId",
      );
      const minWeightGrams = noughtOrMore(
        asWholeNumberOrNothing(body.minWeightGrams, "minWeightGrams"),
        "minWeightGrams",
      );
      const maxWeightGrams = noughtOrMore(
        asWholeNumberOrNothing(body.maxWeightGrams, "maxWeightGrams"),
        "maxWeightGrams",
      );
      const minOrderCents = noughtOrMore(
        asStoredCentsOrNothing(body.minOrderCents, "minOrderCents"),
        "minOrderCents",
      );
      const maxOrderCents = noughtOrMore(
        asStoredCentsOrNothing(body.maxOrderCents, "maxOrderCents"),
        "maxOrderCents",
      );
      const minDeliveryDays = noughtOrMore(
        asWholeNumberOrNothing(body.minDeliveryDays, "minDeliveryDays"),
        "minDeliveryDays",
      );
      const maxDeliveryDays = noughtOrMore(
        asWholeNumberOrNothing(body.maxDeliveryDays, "maxDeliveryDays"),
        "maxDeliveryDays",
      );

      const [rate] = await db
        .insert(shopShippingRates)
        .values({
          organizationId: orgId,
          zoneId: zone.id,
          name: name.slice(0, 60),
          kind,
          priceCents: priceCents,
          taxClassId,
          minWeightGrams,
          maxWeightGrams,
          minOrderCents,
          maxOrderCents,
          minDeliveryDays,
          maxDeliveryDays,
          pickupAddress:
            kind === "pickup"
              ? asText(body.pickupAddress, "pickupAddress").trim() || null
              : null,
        })
        .returning();
      return c.json({ rate }, 201);
    },
  );

  ctx.app.delete(
    "/api/shop/shipping/rates/:id",
    requireSession(),
    requirePermission({ shop: ["delete"] }),
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const id = idFrom(c);
      if (!id) return c.json({ error: "not found" }, 404);

      const [gone] = await db
        .delete(shopShippingRates)
        .where(
          and(
            eq(shopShippingRates.id, id),
            eq(shopShippingRates.organizationId, orgId),
          ),
        )
        .returning();
      if (!gone) return c.json({ error: "not found" }, 404);
      return c.json({ ok: true });
    },
  );

  // --- tax -------------------------------------------------------------------

  ctx.app.get(
    "/api/shop/tax",
    requireSession(),
    requirePermission({ shop: ["read"] }),
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const classes = await db
        .select()
        .from(shopTaxClasses)
        .where(eq(shopTaxClasses.organizationId, orgId))
        .orderBy(asc(shopTaxClasses.name));
      const rates = await db
        .select()
        .from(shopTaxRates)
        .where(eq(shopTaxRates.organizationId, orgId))
        .orderBy(asc(shopTaxRates.country));

      return c.json({
        classes: classes.map((cls) => {
          const own = rates.filter((r) => r.taxClassId === cls.id);
          // What the rates as entered will charge, where that is probably
          // not what was meant. See `canadianRateWarnings`.
          const warnings = canadianRateWarnings(own);
          return {
            ...cls,
            rates: own.map((r) => ({
              ...r,
              ...(warnings.has(r.id) ? { warning: warnings.get(r.id) } : {}),
            })),
          };
        }),
      });
    },
  );

  ctx.app.post(
    "/api/shop/tax/classes",
    requireSession(),
    requirePermission({ shop: ["create"] }),
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const body = (await c.req.json().catch(() => ({}))) as Record<
        string,
        unknown
      >;
      const name = asText(body.name, "name").trim();
      if (!name) return c.json({ error: "a name is required" }, 400);

      const existing = await db
        .select({ id: shopTaxClasses.id })
        .from(shopTaxClasses)
        .where(eq(shopTaxClasses.organizationId, orgId));

      // Read before the try, whose catch calls every failure a duplicate name.
      const askedDefault = asFlag(body.isDefault, "isDefault", false);
      try {
        const [made] = await db
          .insert(shopTaxClasses)
          .values({
            organizationId: orgId,
            name: name.slice(0, 60),
            // The first one is the default, so a product that names no class
            // is still taxed the way the business expects.
            isDefault: existing.length === 0 || askedDefault,
          })
          .returning();
        if (made?.isDefault) {
          await db
            .update(shopTaxClasses)
            .set({ isDefault: false })
            .where(eq(shopTaxClasses.organizationId, orgId));
          await db
            .update(shopTaxClasses)
            .set({ isDefault: true })
            .where(eq(shopTaxClasses.id, made.id));
        }
        return c.json({ taxClass: made }, 201);
      } catch {
        return c.json({ error: "a class already has that name" }, 409);
      }
    },
  );

  ctx.app.put(
    "/api/shop/tax/rates",
    requireSession(),
    requirePermission({ shop: ["update"] }),
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const body = (await c.req.json().catch(() => ({}))) as Record<
        string,
        unknown
      >;

      const taxClassId = asTextOrNothing(body.taxClassId, "taxClassId") ?? "";
      if (!UUID.test(taxClassId)) {
        return c.json({ error: "no such tax class" }, 400);
      }
      const [cls] = await db
        .select({ id: shopTaxClasses.id })
        .from(shopTaxClasses)
        .where(
          and(
            eq(shopTaxClasses.id, taxClassId),
            eq(shopTaxClasses.organizationId, orgId),
          ),
        )
        .limit(1);
      if (!cls) return c.json({ error: "no such tax class" }, 400);

      /*
       * The fourth way a place reaches this module, and the one `subdivisions`
       * did not list: the rate table itself.
       *
       * A shopper's address, a download buyer's country and the business's own
       * location were all cleaned through `normalisePlace`; a rate somebody
       * typed was merely uppercased. So "Colorado" was filed as `COLORADO`,
       * the checkout looked up `CO`, no row matched, and every customer in
       * Colorado was charged no tax at all — quietly, and on every order.
       */
      const { country, region } = normalisePlace(body.country, body.region);
      if (!country || !/^[A-Z]{2}$/.test(country)) {
        return c.json({ error: "a two-letter country code" }, 400);
      }

      // Millionths, never a percentage as a float: 8.875% is 88,750, and a
      // rate that arrived as 0.08875 would tax somebody a fraction of what is
      // owed. `rateBp` is still honoured at ×100 for callers that predate the
      // finer unit.
      const sent = body.ratePpm !== undefined ? body.ratePpm : body.rateBp;
      if (!Number.isInteger(sent) || (sent as number) < 0) {
        return c.json(
          { error: "ratePpm must be whole millionths (88750 = 8.875%)" },
          400,
        );
      }
      const ratePpm =
        body.ratePpm !== undefined ? (sent as number) : bpToPpm(sent as number);
      if (ratePpm > 1_000_000) {
        return c.json({ error: "a tax rate cannot exceed 100%" }, 400);
      }
      // Both columns written: millionths are the truth, and the basis-point
      // column keeps the nearest whole figure for anything still reading it.
      const written = { ratePpm, rateBp: Math.round(ratePpm / 100) };

      /*
       * An update, then an insert only if there was nothing to update.
       *
       * This was an insert with `on conflict do update`, and the unique key it
       * leaned on includes `region` — which is null for a country-wide rate,
       * and Postgres does not count two nulls as the same. So saving a
       * country's rate a second time never conflicted: it added another row,
       * answered with the new rate, and the checkout went on charging
       * whichever row it found first, which was the old one. Every row for
       * the place is updated, so one already duplicated is put right by the
       * next save, and a lock keeps two saves at once from both inserting.
       */
      await db.transaction(async (tx) => {
        await tx.execute(
          sql`select pg_advisory_xact_lock(hashtext(${`shop-tax-rate:${orgId}:${cls.id}:${country}:${region ?? ""}`}))`,
        );
        const updated = await tx
          .update(shopTaxRates)
          .set(written)
          .where(
            and(
              eq(shopTaxRates.organizationId, orgId),
              eq(shopTaxRates.taxClassId, cls.id),
              eq(shopTaxRates.country, country),
              region === null
                ? isNull(shopTaxRates.region)
                : eq(shopTaxRates.region, region),
            ),
          )
          .returning({ id: shopTaxRates.id });
        if (updated.length === 0) {
          await tx.insert(shopTaxRates).values({
            organizationId: orgId,
            taxClassId: cls.id,
            country,
            region,
            ...written,
          });
        }
      });
      return c.json({ country, region, ...written });
    },
  );

  ctx.app.delete(
    "/api/shop/tax/rates/:id",
    requireSession(),
    requirePermission({ shop: ["delete"] }),
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const id = idFrom(c);
      if (!id) return c.json({ error: "not found" }, 404);
      const [gone] = await db
        .delete(shopTaxRates)
        .where(
          and(eq(shopTaxRates.id, id), eq(shopTaxRates.organizationId, orgId)),
        )
        .returning();
      if (!gone) return c.json({ error: "not found" }, 404);
      return c.json({ ok: true });
    },
  );

  // --- discounts -------------------------------------------------------------

  ctx.app.get(
    "/api/shop/discounts",
    requireSession(),
    requirePermission({ shop: ["read"] }),
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      return c.json({
        discounts: await db
          .select()
          .from(shopDiscounts)
          .where(eq(shopDiscounts.organizationId, orgId))
          .orderBy(asc(shopDiscounts.code)),
      });
    },
  );

  ctx.app.post(
    "/api/shop/discounts",
    requireSession(),
    requirePermission({ shop: ["create"] }),
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const body = (await c.req.json().catch(() => ({}))) as Record<
        string,
        unknown
      >;

      /*
       * A sale needs no code, and asking for one would be asking a shop to
       * invent a secret nobody will ever be told. `code: null` is the whole
       * difference between "SPRING20" and "20% off this weekend".
       *
       * Upper case and no spaces for the ones that do have a code, because a
       * buyer types it off an email and half of them will type it in lower
       * case with a trailing space.
       */
      const wantsCode = body.code !== null && body.code !== undefined;
      const code = wantsCode
        ? asText(body.code, "code").trim().toUpperCase().replace(/\s+/g, "")
        : null;
      if (code !== null && !/^[A-Z0-9_-]{3,40}$/.test(code)) {
        return c.json(
          { error: "a code is 3–40 letters, numbers, dashes or underscores" },
          400,
        );
      }

      const kind = asText(body.kind, "kind", "percent");
      if (!DISCOUNT_KINDS.has(kind)) {
        return c.json(
          { error: "kind must be percent, fixed or shipping" },
          400,
        );
      }
      const value =
        kind === "shipping" ? 0 : asStoredCents(body.value, "value");
      if (kind !== "shipping" && (!Number.isInteger(value) || value <= 0)) {
        return c.json(
          {
            error:
              // Read by a person when a form lets it through: no units.
              kind === "fixed"
                ? "enter an amount to take off, more than zero"
                : "enter a percentage to take off, more than zero",
          },
          400,
        );
      }
      // A percentage above 100 is a shop paying people to take things away.
      if (kind === "percent" && value > 10_000) {
        return c.json({ error: "a percentage cannot exceed 100%" }, 400);
      }

      /*
       * Read before the write, and refused rather than defaulted. A minimum
       * sent as a list was stored as no minimum, a product sent as an object
       * as no product — so a code meant for one thing over $25 took money off
       * everything — and a cap that was not a number as no cap at all.
       */
      const minSubtotalCents = noughtOrMore(
        asStoredCents(body.minSubtotalCents, "minSubtotalCents", 0),
        "minSubtotalCents",
      );
      const maxRedemptions =
        body.maxRedemptions === undefined ||
        body.maxRedemptions === null ||
        body.maxRedemptions === ""
          ? null
          : noughtOrMore(
              asWholeNumber(body.maxRedemptions, "maxRedemptions"),
              "maxRedemptions",
            );
      // Ours, or refused: a discount on another business's product is one
      // that never applies, and it cannot be edited once made.
      const productId = await ownedIdOrNothing(
        shopProducts,
        orgId,
        body.productId,
        "productId",
      );
      const collectionId = await ownedIdOrNothing(
        shopCategories,
        orgId,
        body.collectionId,
        "collectionId",
      );

      try {
        const [made] = await db
          .insert(shopDiscounts)
          .values({
            organizationId: orgId,
            code,
            kind,
            value,
            minSubtotalCents,
            productId,
            collectionId,
            // Days, from date inputs: `demandDay` stores the day and refuses the
            // 30th of February rather than rolling it into March.
            startsAt: body.startsAt ? demandDay(body.startsAt) : null,
            endsAt: body.endsAt ? demandDay(body.endsAt) : null,
            maxRedemptions,
          })
          .returning();
        return c.json({ discount: made }, 201);
      } catch {
        // The unique index is the real guard: two codes that differ only in
        // case would be one code to every buyer who types it.
        return c.json({ error: "that code already exists" }, 409);
      }
    },
  );

  const FIXED_ON_A_DISCOUNT = [
    "code",
    "kind",
    "value",
    "productId",
    "collectionId",
    "minSubtotalCents",
  ] as const;

  ctx.app.patch(
    "/api/shop/discounts/:id",
    requireSession(),
    requirePermission({ shop: ["update"] }),
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const id = idFrom(c);
      if (!id) return c.json({ error: "not found" }, 404);
      const body = (await c.req.json().catch(() => ({}))) as Record<
        string,
        unknown
      >;

      // What a code is worth is fixed once made (see below), and said so
      // rather than answered 200 with the old value still in place.
      const fixed = FIXED_ON_A_DISCOUNT.find((f) => body[f] !== undefined);
      if (fixed) {
        return c.json(
          {
            error: `${fixed} cannot be changed once a discount exists — switch it off and issue another`,
          },
          400,
        );
      }

      refuseUnwritable(body, {
        redemptions: "is counted at checkout",
      });

      const set: Record<string, unknown> = {};
      if (body.active !== undefined) set.active = asFlag(body.active, "active");
      // When it starts, as the create takes it. It was answered 200 and kept
      // as it was, so a sale moved back a week still started on the old day.
      if (body.startsAt !== undefined) {
        set.startsAt =
          body.startsAt === null
            ? null
            : demandDay(asText(body.startsAt, "startsAt"));
      }
      if (body.endsAt !== undefined) {
        set.endsAt =
          body.endsAt === null
            ? null
            : demandDay(asText(body.endsAt, "endsAt"));
      }
      if (body.maxRedemptions !== undefined) {
        set.maxRedemptions =
          body.maxRedemptions === null
            ? null
            : noughtOrMore(
                asWholeNumber(body.maxRedemptions, "maxRedemptions"),
                "maxRedemptions",
              );
      }
      // A body with nothing this route writes was a 200 saying nought.
      if (Object.keys(set).length === 0) {
        return c.json({ error: "nothing to change" }, 400);
      }

      // Nothing here changes what a code is worth. A percentage edited after
      // it was advertised is a customer paying a different price from the one
      // they were promised; stopping a code and issuing another is the honest
      // way to change your mind.
      const updated = await db
        .update(shopDiscounts)
        .set(set)
        .where(
          and(
            eq(shopDiscounts.id, id),
            eq(shopDiscounts.organizationId, orgId),
          ),
        )
        .returning();
      if (updated.length === 0) return c.json({ error: "not found" }, 404);
      return c.json({ discount: updated[0] });
    },
  );

  /**
   * Removing one, which the screen has always had a button for.
   *
   * There was no route behind it. The Remove button on every sale and every
   * code answered 404, since the day the screen was written — found by asking
   * the opposite question to the usual one: not "does this route have a
   * screen" but "does this screen's request reach a route".
   *
   * Refused once it has been used, and that is the whole point of the guard: a
   * discount that has been redeemed is part of what a customer was charged,
   * and the reports that explain a month's takings read it by id. Switching it
   * off is the answer there, which is what the same row now offers.
   */
  ctx.app.delete(
    "/api/shop/discounts/:id",
    requireSession(),
    requirePermission({ shop: ["delete"] }),
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const id = idFrom(c);
      if (!id) return c.json({ error: "not found" }, 404);

      const [existing] = await db
        .select({ redemptions: shopDiscounts.redemptions })
        .from(shopDiscounts)
        .where(
          and(
            eq(shopDiscounts.id, id),
            eq(shopDiscounts.organizationId, orgId),
          ),
        )
        .limit(1);
      if (!existing) return c.json({ error: "not found" }, 404);

      if (existing.redemptions > 0) {
        return c.json(
          {
            error:
              "this has been used on an order — switch it off instead so the takings still explain themselves",
          },
          409,
        );
      }

      await db
        .delete(shopDiscounts)
        .where(
          and(
            eq(shopDiscounts.id, id),
            eq(shopDiscounts.organizationId, orgId),
          ),
        );
      return c.json({ ok: true });
    },
  );
}
