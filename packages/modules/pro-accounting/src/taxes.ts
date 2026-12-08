import {
  activeOrganizationId,
  requirePermission,
  requireSession,
} from "@sentrello/auth/hono";
import { and, db, eq, inArray, schema } from "@sentrello/db";
import { asFlag, asTextOrNothing } from "@sentrello/db/request-values";
import { asText } from "@sentrello/db/text-columns";
import type { ModuleContext, RouteContext } from "@sentrello/module-sdk";
import { isUuid, refuseUnwritable } from "./helpers";

/**
 * Tax, in the four markets Sentrello sells into and no others.
 *
 * The US first, then Canada, the UK and the EU. That is a scoping instrument
 * rather than a shortlist: it decides which regimes exist at all, and a rate
 * for a country we do not sell into is a rate nobody can maintain.
 *
 * The rates themselves live in `tax_definitions`, which Invoicing already owns
 * and writes — one table, because a rate charged on a sale and reclaimed on a
 * purchase is the same rate, and two tables would be two answers to what the
 * standard rate is. What Accounting adds is the part invoicing does not need:
 * whether a rate compounds, whether it is withheld, whether it comes back on a
 * purchase, and which jurisdiction it belongs to.
 */

export type Regime = "us" | "ca" | "uk" | "eu";

export interface TaxPreset {
  name: string;
  /** Millionths of the base: 99,750 is 9.975%. */
  ratePpm: number;
  /** @deprecated Basis points, kept for the legacy column; read `ratePpm`. */
  rateBp: number;
  categoryCode: string;
  description?: string;
  appliesTo?: "sales" | "purchases" | "both";
  compound?: boolean;
  withholding?: boolean;
  recoverable?: boolean;
  jurisdiction?: string;
}

/**
 * What each regime's rates are, as at the day this was written.
 *
 * Rates move, and a stale rate in a book is worse than no rate — so these are a
 * starting point a business edits, every one of them nameable and every one
 * editable afterwards. Nothing here is applied automatically to a document.
 */
export const TAX_PRESETS: Record<Regime, TaxPreset[]> = {
  /**
   * US sales tax is set by state and often by county and city on top, so there
   * is no national rate to ship. What is shipped is the shape: a rate charged
   * on sales that the business does *not* reclaim on its purchases, because
   * sales tax paid on a purchase is part of what the purchase cost.
   */
  us: [
    {
      name: "Sales Tax",
      ratePpm: 0,
      rateBp: 0,
      categoryCode: "S",
      description:
        "Set your state and local rate — US sales tax has no national figure",
      appliesTo: "sales",
      recoverable: false,
    },
    {
      name: "Exempt",
      ratePpm: 0,
      rateBp: 0,
      categoryCode: "E",
      description: "Resale or exemption certificate held",
      appliesTo: "sales",
      recoverable: false,
    },
  ],
  /**
   * Canada: GST federally, HST where it is harmonised, and the provincial
   * systems that sit beside it — PST, and Quebec's QST.
   */
  ca: [
    {
      name: "GST 5%",
      ratePpm: 50_000,
      rateBp: 500,
      categoryCode: "S",
      jurisdiction: "CA",
    },
    {
      name: "HST 13% (Ontario)",
      ratePpm: 130_000,
      rateBp: 1300,
      categoryCode: "S",
      jurisdiction: "CA-ON",
    },
    /*
     * One "HST 15% (Atlantic)" rate stood for four provinces under Nova
     * Scotia's code, and Nova Scotia has charged 14% since 1 April 2025.
     * Each province now has its own rate and its own code.
     */
    {
      name: "HST 14% (Nova Scotia)",
      ratePpm: 140_000,
      rateBp: 1400,
      categoryCode: "S",
      jurisdiction: "CA-NS",
    },
    {
      name: "HST 15% (New Brunswick)",
      ratePpm: 150_000,
      rateBp: 1500,
      categoryCode: "S",
      jurisdiction: "CA-NB",
    },
    {
      name: "HST 15% (Newfoundland and Labrador)",
      ratePpm: 150_000,
      rateBp: 1500,
      categoryCode: "S",
      jurisdiction: "CA-NL",
    },
    {
      name: "HST 15% (Prince Edward Island)",
      ratePpm: 150_000,
      rateBp: 1500,
      categoryCode: "S",
      jurisdiction: "CA-PE",
    },
    {
      name: "QST 9.975%",
      ratePpm: 99_750,
      rateBp: 998,
      categoryCode: "S",
      description: "Charged alongside GST in Quebec",
      jurisdiction: "CA-QC",
    },
    {
      name: "PST 7% (British Columbia)",
      ratePpm: 70_000,
      rateBp: 700,
      categoryCode: "S",
      // PST is not a value-added tax: a business does not reclaim it.
      recoverable: false,
      jurisdiction: "CA-BC",
    },
    {
      name: "PST 6% (Saskatchewan)",
      ratePpm: 60_000,
      rateBp: 600,
      categoryCode: "S",
      recoverable: false,
      jurisdiction: "CA-SK",
    },
    {
      name: "RST 7% (Manitoba)",
      ratePpm: 70_000,
      rateBp: 700,
      categoryCode: "S",
      recoverable: false,
      jurisdiction: "CA-MB",
    },
    {
      name: "Zero-rated",
      ratePpm: 0,
      rateBp: 0,
      categoryCode: "Z",
      jurisdiction: "CA",
    },
  ],
  uk: [
    {
      name: "VAT 20%",
      ratePpm: 200_000,
      rateBp: 2000,
      categoryCode: "S",
      jurisdiction: "GB",
    },
    {
      name: "VAT 5% (reduced)",
      ratePpm: 50_000,
      rateBp: 500,
      // Standard-rated at a lower percentage, as the European e-invoice
      // standard counts it. "AA" is not in its list of categories, so an
      // e-invoice carrying it would be refused, and every screen printed the
      // bare code because no label exists for it.
      categoryCode: "S",
      jurisdiction: "GB",
    },
    {
      name: "Zero-rated",
      ratePpm: 0,
      rateBp: 0,
      categoryCode: "Z",
      jurisdiction: "GB",
    },
    {
      name: "Exempt",
      ratePpm: 0,
      rateBp: 0,
      categoryCode: "E",
      jurisdiction: "GB",
    },
  ],
  /**
   * The EU has a standard rate per member state, so what ships is the
   * machinery rather than twenty-seven numbers: a standard rate to set, the
   * reverse charge that applies to cross-border business supplies, and the
   * zero rate for intra-community supplies.
   */
  eu: [
    {
      name: "VAT (standard)",
      ratePpm: 0,
      rateBp: 0,
      categoryCode: "S",
      description: "Set your member state's standard rate",
    },
    {
      name: "Reverse charge",
      ratePpm: 0,
      rateBp: 0,
      categoryCode: "AE",
      description:
        "Cross-border business supply — the customer accounts for the tax",
    },
    {
      name: "Intra-community supply",
      ratePpm: 0,
      rateBp: 0,
      categoryCode: "Z",
      description: "Goods to a VAT-registered customer in another member state",
    },
    { name: "Exempt", ratePpm: 0, rateBp: 0, categoryCode: "E" },
  ],
};

export const REGIMES = Object.keys(TAX_PRESETS) as Regime[];

export function registerTaxes(ctx: ModuleContext) {
  ctx.app.get(
    "/api/accounting/taxes/presets",
    requireSession(),
    requirePermission({ bookkeeping: ["read"] }),
    async (c: RouteContext) =>
      c.json({ regimes: REGIMES, presets: TAX_PRESETS }),
  );

  /**
   * Installs a regime's rates, skipping any this business already named.
   *
   * Idempotent by name for the same reason the standard chart is: a second
   * press must not give a business two rates called "VAT 20%", because the
   * next invoice would be raised against whichever one the picker listed
   * first and the tax summary would show the business's VAT in two rows.
   */
  ctx.app.post(
    "/api/accounting/taxes/presets",
    requireSession(),
    requirePermission({ bookkeeping: ["create"] }),
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const body = await c.req.json().catch(() => ({}));
      const regime = asText(body.regime, "regime") as Regime;
      if (!REGIMES.includes(regime)) {
        return c.json(
          { error: `regime must be one of ${REGIMES.join(", ")}` },
          400,
        );
      }

      const existing = await db
        .select({
          id: schema.taxDefinitions.id,
          name: schema.taxDefinitions.name,
          active: schema.taxDefinitions.active,
        })
        .from(schema.taxDefinitions)
        .where(eq(schema.taxDefinitions.organizationId, orgId));
      const named = new Set(existing.map((row) => row.name));

      /*
       * A preset the business retired comes back.
       *
       * It was skipped as "already named", so the press answered and changed
       * nothing: a retired QST stayed retired, and this screen lists only
       * the rates in use, so there was nothing to say why. The row is the
       * business's own, edits and all; only `active` is touched.
       */
      const presetNames = new Set(TAX_PRESETS[regime].map((p) => p.name));
      const retired = existing.filter(
        (row) => !row.active && presetNames.has(row.name),
      );
      if (retired.length > 0) {
        await db
          .update(schema.taxDefinitions)
          .set({ active: true })
          .where(
            and(
              eq(schema.taxDefinitions.organizationId, orgId),
              inArray(
                schema.taxDefinitions.id,
                retired.map((row) => row.id),
              ),
            ),
          );
      }

      const missing = TAX_PRESETS[regime].filter(
        (preset) => !named.has(preset.name),
      );
      if (missing.length > 0) {
        await db.insert(schema.taxDefinitions).values(
          missing.map((preset) => ({
            organizationId: orgId,
            name: preset.name,
            rateBp: preset.rateBp,
            ratePpm: preset.ratePpm,
            categoryCode: preset.categoryCode,
            description: preset.description ?? null,
            appliesTo: preset.appliesTo ?? "both",
            compound: preset.compound ?? false,
            withholding: preset.withholding ?? false,
            recoverable: preset.recoverable ?? true,
            regime,
            jurisdiction: preset.jurisdiction ?? null,
          })),
        );
      }
      return c.json({
        added: missing.length,
        restored: retired.length,
        regime,
      });
    },
  );

  /**
   * The part of a rate that only the books care about.
   *
   * Invoicing owns the name, the rate and the category, because they are what
   * appears on a document. Whether the tax compounds, is withheld or comes back
   * on a purchase changes the journal entry rather than the document, so it is
   * set here.
   */
  ctx.app.patch(
    "/api/accounting/taxes/:id",
    requireSession(),
    requirePermission({ bookkeeping: ["update"] }),
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const id = c.req.param("id") ?? "";
      if (!isUuid(id)) return c.json({ error: "not found" }, 404);
      const body = await c.req.json().catch(() => ({}));
      // What appears on a document is invoicing's, as the note above says; it
      // was answered 200 here and left as it was.
      const onTheDocument =
        "is set where the rate is defined — PATCH /api/invoicing/taxes/:id";
      refuseUnwritable(body, {
        name: onTheDocument,
        ratePpm: onTheDocument,
        rateBp: onTheDocument,
        categoryCode: onTheDocument,
        description: onTheDocument,
        isDefault: onTheDocument,
        active: onTheDocument,
      });

      if (
        body.appliesTo !== undefined &&
        !["sales", "purchases", "both"].includes(
          asText(body.appliesTo, "appliesTo"),
        )
      ) {
        return c.json(
          { error: "appliesTo must be sales, purchases or both" },
          400,
        );
      }
      if (
        body.regime !== undefined &&
        body.regime !== null &&
        !REGIMES.includes(asText(body.regime, "regime") as Regime)
      ) {
        return c.json(
          { error: `regime must be one of ${REGIMES.join(", ")}` },
          400,
        );
      }

      const set = {
        ...(body.appliesTo !== undefined
          ? { appliesTo: asText(body.appliesTo, "appliesTo") }
          : {}),
        ...(body.compound !== undefined
          ? { compound: asFlag(body.compound, "compound") }
          : {}),
        ...(body.withholding !== undefined
          ? { withholding: asFlag(body.withholding, "withholding") }
          : {}),
        ...(body.recoverable !== undefined
          ? { recoverable: asFlag(body.recoverable, "recoverable") }
          : {}),
        ...(body.regime !== undefined
          ? { regime: body.regime ? asText(body.regime, "regime") : null }
          : {}),
        ...(body.jurisdiction !== undefined
          ? {
              jurisdiction:
                asTextOrNothing(body.jurisdiction, "jurisdiction") || null,
            }
          : {}),
      };
      // An edit with nothing in it is said, rather than handed to the driver,
      // which refuses an update with no values and answered a 500.
      if (Object.keys(set).length === 0) {
        return c.json({ error: "nothing to change" }, 400);
      }

      const [row] = await db
        .update(schema.taxDefinitions)
        .set(set)
        .where(
          and(
            eq(schema.taxDefinitions.id, id),
            eq(schema.taxDefinitions.organizationId, orgId),
          ),
        )
        .returning();
      if (!row) return c.json({ error: "not found" }, 404);
      return c.json({ tax: row });
    },
  );
}
