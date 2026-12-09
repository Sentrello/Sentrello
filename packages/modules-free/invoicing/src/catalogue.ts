import {
  activeOrganizationId,
  requirePermission,
  requireSession,
} from "@sentrello/auth/hono";
import { and, asc, db, eq, ne, schema, sql } from "@sentrello/db";
import { baseCurrency } from "@sentrello/db/currency";
import {
  asChoice,
  asFlag,
  asIdOrNothing,
  asStoredCents,
  asTextOrNothing,
  asWholeNumber,
  asWholeNumberOrNothing,
  fits,
  noughtOrMore,
  RequestFieldError,
} from "@sentrello/db/request-values";
import { asText, checkedText, notText } from "@sentrello/db/text-columns";
import type { ModuleContext } from "@sentrello/module-sdk";

/**
 * The two lists a business fills in once and then picks from.
 *
 * **Tax definitions** — the rates it actually charges, named. A rate typed
 * into a line is a rate somebody will mistype, and a tax summary built from
 * mistyped rates is not a tax summary. Naming them is also what makes the
 * EN 16931 category code somewhere to live, which is what an e-invoice will
 * need to state later.
 *
 * **Billable items** — what it sells, so a line is picked rather than
 * retyped. Deliberately not the Shop's products: Shop is a module for
 * selling to the public, with variants, stock and delivery. This is a list of
 * things to put on an invoice, and most businesses that need one will never
 * use the other.
 */

/**
 * EN 16931's tax categories.
 *
 * Stored now even though nothing renders an e-invoice yet, because the
 * alternative is a migration over live documents later — and because the
 * distinction between "zero-rated" and "exempt" is a real one that a business
 * gets asked about at the end of the year.
 */
export const TAX_CATEGORIES = [
  { code: "S", label: "Standard rate" },
  { code: "Z", label: "Zero-rated" },
  { code: "E", label: "Exempt" },
  { code: "AE", label: "Reverse charge" },
  { code: "G", label: "Export, outside the tax area" },
  { code: "O", label: "Outside the scope of tax" },
] as const;

const CATEGORY_CODES = new Set(TAX_CATEGORIES.map((c) => c.code));

/** 100% in millionths — enough for any tax, and a refusal for a runaway. */
const MAX_RATE_PPM = 1_000_000;

/**
 * The provinces that levy their own retail sales tax beside GST — British
 * Columbia's and Saskatchewan's PST, Manitoba's RST. What sets them apart
 * from every other Canadian jurisdiction is recoverability: PST paid on a
 * purchase never comes back, so it is cost, where GST, HST and Quebec's QST
 * all return as input tax credits. Which provinces these are was checked
 * against gov.bc.ca, sets.saskatchewan.ca and gov.mb.ca on
 * 15 September 2026.
 */
const CA_PST_JURISDICTIONS = new Set(["CA-BC", "CA-SK", "CA-MB"]);

export class CatalogueError extends Error {}

/** A tax rate as the browser sent it, or a refusal saying which part is wrong. */
export function parseTaxDefinition(body: Record<string, unknown>): {
  name: string;
  rateBp: number;
  ratePpm: number;
  categoryCode: string;
  description: string | null;
  jurisdiction: string | null;
  regime: string | null;
  recoverable?: boolean;
} {
  /*
   * An object where text belongs is refused rather than flattened. `String({})`
   * is the words "[object Object]" and the column takes it, so the row is saved
   * under a name nobody can search for or correct. See `checkedText`.
   */
  const shaped = checkedText(schema.taxDefinitions, body);
  if (!shaped.ok) throw new CatalogueError(notText(shaped.field));

  const name = asText(body.name, "name").trim();
  if (!name) throw new CatalogueError("a name is required");
  if (name.length > 60) throw new CatalogueError("that name is too long");

  /**
   * Millionths, not a percentage: 9.975% is 99,750, and accepting 9.975 here
   * would quietly charge everybody 0.0009975%. `rateBp` is still honoured at
   * ×100 for callers that predate the finer unit.
   */
  const sent = body.ratePpm !== undefined ? body.ratePpm : body.rateBp;
  if (!Number.isInteger(sent)) {
    throw new CatalogueError(
      "the rate must be whole millionths (99750 = 9.975%)",
    );
  }
  const ratePpm =
    body.ratePpm !== undefined ? (sent as number) : (sent as number) * 100;
  if (ratePpm < 0 || ratePpm > MAX_RATE_PPM) {
    throw new CatalogueError("that rate is not a tax rate");
  }

  const categoryCode = asText(body.categoryCode, "categoryCode", "S").trim();
  if (!CATEGORY_CODES.has(categoryCode as "S")) {
    throw new CatalogueError("that is not a tax category");
  }

  /**
   * A category that means "no tax" cannot carry a rate.
   *
   * Zero-rated at 20% is not a thing, and a document that says so is one a
   * tax authority will ask about. Refusing here beats discovering it on a
   * return.
   */
  const zeroOnly =
    categoryCode === "Z" ||
    categoryCode === "E" ||
    categoryCode === "AE" ||
    categoryCode === "G" ||
    categoryCode === "O";
  if (zeroOnly && ratePpm !== 0) {
    throw new CatalogueError(
      `a ${categoryCode} rate is charged at nothing; set the rate to 0`,
    );
  }

  /**
   * Which authority the rate belongs to: "US-TX", "US-TX-Austin", "CA-QC".
   *
   * Optional everywhere except in meaning: a rate with a jurisdiction is one
   * the filing report can group, and a US one is posted to its own liability
   * account so what is owed to Texas never shares a figure with what is owed
   * to Ohio. Uppercased on the way in, because "us-tx" and "US-TX" must be
   * the same authority.
   */
  const jurisdiction =
    asText(body.jurisdiction, "jurisdiction").trim().toUpperCase() || null;
  if (jurisdiction && jurisdiction.length > 80) {
    throw new CatalogueError("that jurisdiction is too long");
  }

  return {
    name,
    // Both columns written: millionths are the truth, and the basis-point
    // column keeps the nearest whole figure for anything still reading it.
    rateBp: Math.round(ratePpm / 100),
    ratePpm,
    categoryCode,
    description: asText(body.description, "description").trim() || null,
    jurisdiction,
    // Inferred rather than asked for: a "US-…" jurisdiction is US sales tax
    // and a "CA…" one is Canadian, which is what routes each liability to
    // its own account downstream and puts it on the right return. US sales
    // tax and provincial PST are never reclaimed on a purchase, so both are
    // marked as cost; GST, HST and QST come back as input tax credits.
    regime: jurisdiction?.startsWith("US-")
      ? "us"
      : jurisdiction === "CA" || jurisdiction?.startsWith("CA-")
        ? "ca"
        : null,
    ...(jurisdiction?.startsWith("US-")
      ? { recoverable: false }
      : jurisdiction === "CA" || jurisdiction?.startsWith("CA-")
        ? { recoverable: !CA_PST_JURISDICTIONS.has(jurisdiction) }
        : {}),
  };
}

/**
 * Exactly one default, or none.
 *
 * Two defaults means the line editor picks whichever the database happened to
 * return first, which is a different tax rate on different days.
 */
async function clearOtherDefaults(orgId: string, keepId: string) {
  await db
    .update(schema.taxDefinitions)
    .set({ isDefault: false })
    .where(
      and(
        eq(schema.taxDefinitions.organizationId, orgId),
        eq(schema.taxDefinitions.isDefault, true),
      ),
    );
  await db
    .update(schema.taxDefinitions)
    .set({ isDefault: true })
    .where(eq(schema.taxDefinitions.id, keepId));
}

/** A tax definition named by the caller, confirmed to be this business's. */
/** This business's rate by that id, with whether it is still current. */
async function ownedTaxDefinition(orgId: string, id: string) {
  // Postgres answers a malformed uuid with an error, not an empty result.
  if (
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)
  ) {
    return null;
  }
  const [row] = await db
    .select({
      id: schema.taxDefinitions.id,
      name: schema.taxDefinitions.name,
      active: schema.taxDefinitions.active,
    })
    .from(schema.taxDefinitions)
    .where(
      and(
        eq(schema.taxDefinitions.id, id),
        eq(schema.taxDefinitions.organizationId, orgId),
      ),
    )
    .limit(1);
  return row ?? null;
}

/**
 * A retired rate, said in words.
 *
 * Retiring a rate takes it out of every picker, and the item routes still took
 * it by id — so an item made or edited through a stale screen or the API went
 * on handing the old rate to every new line drawn from it.
 */
function retired(name: string): string {
  return `${name} has been retired — choose a current rate`;
}

/**
 * The terms and the units a business starts with.
 *
 * The same list the column defaults to, kept here as well because the GET
 * answers before a row exists — an instance that has never opened the settings
 * screen still has to offer something on the invoice form.
 */
export const DEFAULT_PAYMENT_TERMS = [
  { label: "Due on receipt", days: 0 },
  { label: "Net 7", days: 7 },
  { label: "Net 14", days: 14 },
  { label: "Net 30", days: 30 },
  { label: "Net 60", days: 60 },
];

/**
 * The terms a business in this country starts with.
 *
 * "Net 30" is American shorthand. A customer in York reads "30 days", which
 * is how British and European invoices put it, so a business outside North
 * America starts with those words. Only the first answer: a list a business
 * has saved is its own.
 */
export function paymentTermsFor(
  countryCode?: string | null,
): { label: string; days: number }[] {
  const code = (countryCode ?? "").trim().toUpperCase();
  if (!code || code === "US" || code === "CA") return DEFAULT_PAYMENT_TERMS;
  return DEFAULT_PAYMENT_TERMS.map((t) =>
    t.days === 0 ? t : { label: `${t.days} days`, days: t.days },
  );
}

export const DEFAULT_UNITS = [
  "piece",
  "hour",
  "day",
  "week",
  "month",
  "kg",
  "m",
  "lump sum",
];

/**
 * A term is a name and a number of days, and nothing else.
 *
 * Nothing sent keeps the list everybody starts with. Something of the wrong
 * shape is refused naming it — it used to fall back to that list too, so a
 * business that sent its terms as an object lost every term it had and was
 * told it saved. An entry with no name, or days out of range, is still left
 * out: this drives a select on the invoice form.
 */
function cleanTerms(
  given: unknown,
  fallback = DEFAULT_PAYMENT_TERMS,
): { label: string; days: number }[] {
  if (given === undefined || given === null) return fallback;
  if (!Array.isArray(given)) {
    throw new RequestFieldError(
      "paymentTermOptions",
      "paymentTermOptions has to be a list.",
    );
  }
  const out: { label: string; days: number }[] = [];
  for (const [i, entry] of given.slice(0, 20).entries()) {
    const at = `paymentTermOptions[${i}]`;
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      throw new RequestFieldError(at, `${at} has to be a label and days.`);
    }
    const term = entry as { label?: unknown; days?: unknown };
    const label = (asTextOrNothing(term.label, `${at}.label`) ?? "").trim();
    const days = asWholeNumberOrNothing(term.days, `${at}.days`);
    if (!label || days === null || days < 0 || days > 365) continue;
    out.push({ label: label.slice(0, 60), days });
  }
  return out;
}

/** Units, trimmed and deduplicated — "hour" and "Hour" are one unit. */
function cleanUnits(given: unknown): string[] {
  if (given === undefined || given === null) return DEFAULT_UNITS;
  if (!Array.isArray(given)) {
    throw new RequestFieldError("units", "units has to be a list.");
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (const [i, entry] of given.slice(0, 40).entries()) {
    const unit = (asTextOrNothing(entry, `units[${i}]`) ?? "")
      .trim()
      .slice(0, 30);
    if (!unit || seen.has(unit.toLowerCase())) continue;
    seen.add(unit.toLowerCase());
    out.push(unit);
  }
  return out;
}

export function registerCatalogue(ctx: ModuleContext) {
  // ---------------------------------------------------------------------
  // Tax definitions
  // ---------------------------------------------------------------------

  ctx.app.get(
    "/api/invoicing/taxes",
    requireSession(),
    // Read, not update: the line editor needs the rates to offer them, and
    // anybody who can raise an invoice can see what it may be taxed at.
    requirePermission({ invoicing: ["read"] }),
    async (c) => {
      const orgId = activeOrganizationId(c.get("session"));
      const rows = await db
        .select()
        .from(schema.taxDefinitions)
        .where(eq(schema.taxDefinitions.organizationId, orgId))
        .orderBy(asc(schema.taxDefinitions.name));
      return c.json({ taxes: rows, categories: TAX_CATEGORIES });
    },
  );

  ctx.app.post(
    "/api/invoicing/taxes",
    requireSession(),
    requirePermission({ invoicing: ["update"] }),
    async (c) => {
      const orgId = activeOrganizationId(c.get("session"));
      const body = (await c.req.json().catch(() => ({}))) as Record<
        string,
        unknown
      >;

      let parsed: ReturnType<typeof parseTaxDefinition>;
      try {
        parsed = parseTaxDefinition(body);
      } catch (err) {
        if (err instanceof CatalogueError) {
          return c.json({ error: err.message }, 400);
        }
        throw err;
      }

      const [made] = await db
        .insert(schema.taxDefinitions)
        .values({ organizationId: orgId, ...parsed })
        .returning();
      if (!made) throw new Error("tax insert returned no row");

      if (asFlag(body.isDefault, "isDefault", false))
        await clearOtherDefaults(orgId, made.id);
      return c.json({ tax: made }, 201);
    },
  );

  ctx.app.patch(
    "/api/invoicing/taxes/:id",
    requireSession(),
    requirePermission({ invoicing: ["update"] }),
    async (c) => {
      const orgId = activeOrganizationId(c.get("session"));
      const id = c.req.param("id");
      const body = (await c.req.json().catch(() => ({}))) as Record<
        string,
        unknown
      >;

      /*
       * Read under a lock and written in the same transaction.
       *
       * A partial edit is validated as a whole, so the fields it leaves out are
       * read from the row and written back. Two edits together both read the
       * row first, and the second wrote back the first one's field as it had
       * been: a rate corrected to 8.25% put back to 8% by somebody renaming
       * it in the same second, with both answering 200.
       */
      const written = await db.transaction(async (tx) => {
        const patch: Record<string, unknown> = {};
        if (
          body.name !== undefined ||
          body.ratePpm !== undefined ||
          body.rateBp !== undefined ||
          body.jurisdiction !== undefined
        ) {
          // Re-read the row so a partial edit is validated as a whole: changing
          // only the category on a 20% rate has to be refused the same way.
          const [current] = await tx
            .select()
            .from(schema.taxDefinitions)
            .where(
              and(
                eq(schema.taxDefinitions.id, id),
                eq(schema.taxDefinitions.organizationId, orgId),
              ),
            )
            .for("update");
          if (!current) return c.json({ error: "not found" }, 404);

          try {
            Object.assign(
              patch,
              parseTaxDefinition({
                name: body.name ?? current.name,
                // Handed over as sent, so the parser checks basis points
                // before it multiplies them: `["5"] * 100` is a whole 500.
                ...(body.ratePpm !== undefined && body.ratePpm !== null
                  ? { ratePpm: body.ratePpm }
                  : body.rateBp !== undefined
                    ? { rateBp: body.rateBp }
                    : { ratePpm: current.ratePpm ?? current.rateBp * 100 }),
                categoryCode: body.categoryCode ?? current.categoryCode,
                description: body.description ?? current.description,
                jurisdiction: body.jurisdiction ?? current.jurisdiction,
              }),
            );
            // A regime set some other way — a preset, an import — survives an
            // edit that only touched the name or the rate.
            if (patch.regime === null && current.regime !== null) {
              patch.regime = current.regime;
            }
          } catch (err) {
            if (err instanceof CatalogueError) {
              return c.json({ error: err.message }, 400);
            }
            throw err;
          }
        }
        if (body.active !== undefined)
          patch.active = asFlag(body.active, "active");
        // "Make it the default" sends only this flag. It was read after the
        // write and never put in the patch, so that request had nothing to
        // change and was refused.
        if (body.isDefault !== undefined) {
          patch.isDefault = asFlag(body.isDefault, "isDefault");
          if (patch.isDefault)
            await tx
              .update(schema.taxDefinitions)
              .set({ isDefault: false })
              .where(
                and(
                  eq(schema.taxDefinitions.organizationId, orgId),
                  eq(schema.taxDefinitions.isDefault, true),
                  ne(schema.taxDefinitions.id, id),
                ),
              );
        }

        const [row] = await tx
          .update(schema.taxDefinitions)
          .set(patch)
          .where(
            and(
              eq(schema.taxDefinitions.id, id),
              eq(schema.taxDefinitions.organizationId, orgId),
            ),
          )
          .returning();
        if (!row) return c.json({ error: "not found" }, 404);
        return row;
      });
      if (written instanceof Response) return written;
      return c.json({ tax: written });
    },
  );

  /**
   * A rate is retired, never deleted.
   *
   * Documents copy the rate they were issued at, so removing the row would not
   * change any of them — but it would break the tax summary, which groups by
   * the definition to name each band. Marking it inactive takes it out of the
   * line editor and leaves the history readable.
   */
  ctx.app.delete(
    "/api/invoicing/taxes/:id",
    requireSession(),
    requirePermission({ invoicing: ["update"] }),
    async (c) => {
      const orgId = activeOrganizationId(c.get("session"));
      const [row] = await db
        .update(schema.taxDefinitions)
        .set({ active: false, isDefault: false })
        .where(
          and(
            eq(schema.taxDefinitions.id, c.req.param("id")),
            eq(schema.taxDefinitions.organizationId, orgId),
          ),
        )
        .returning();
      if (!row) return c.json({ error: "not found" }, 404);
      return c.json({ retired: row.id });
    },
  );

  // ---------------------------------------------------------------------
  // Billable items
  // ---------------------------------------------------------------------

  ctx.app.get(
    "/api/invoicing/items",
    requireSession(),
    requirePermission({ invoicing: ["read"] }),
    async (c) => {
      const orgId = activeOrganizationId(c.get("session"));
      const rows = await db
        .select()
        .from(schema.billableItems)
        .where(eq(schema.billableItems.organizationId, orgId))
        .orderBy(asc(schema.billableItems.name));
      return c.json({ items: rows });
    },
  );

  ctx.app.post(
    "/api/invoicing/items",
    requireSession(),
    requirePermission({ invoicing: ["update"] }),
    async (c) => {
      const orgId = activeOrganizationId(c.get("session"));
      const body = (await c.req.json().catch(() => ({}))) as Record<
        string,
        unknown
      >;

      // Same refusal as the tax route above, and the reason it was found: an
      // item called "[object Object]" was sitting in the catalogue on the
      // invoicing settings screen.
      const shaped = checkedText(schema.billableItems, body);
      if (!shaped.ok) return c.json({ error: notText(shaped.field) }, 400);

      const name = asText(body.name, "name").trim();
      if (!name) return c.json({ error: "a name is required" }, 400);

      const unitPriceCents = body.unitPriceCents ?? 0;
      if (!Number.isInteger(unitPriceCents)) {
        return c.json(
          { error: "unitPriceCents must be a whole number of cents" },
          400,
        );
      }
      // A minus is refused as a minus. It was answered in words about whole
      // cents, which a price of -500 is.
      noughtOrMore(unitPriceCents as number, "unitPriceCents");
      fits(unitPriceCents as number, "unitPriceCents");

      const taxDefinitionId = asIdOrNothing(
        body.taxDefinitionId,
        "taxDefinitionId",
      );
      // Has to be one of this business's own rates, not an id pointed at
      // another organisation's.
      if (taxDefinitionId) {
        const rate = await ownedTaxDefinition(orgId, taxDefinitionId);
        if (!rate) return c.json({ error: "no such tax rate" }, 404);
        if (!rate.active) return c.json({ error: retired(rate.name) }, 400);
      }

      const [made] = await db
        .insert(schema.billableItems)
        .values({
          organizationId: orgId,
          name,
          description: asText(body.description, "description").trim() || null,
          sku: asText(body.sku, "sku").trim() || null,
          unitPriceCents: unitPriceCents as number,
          unit: asText(body.unit, "unit", "piece").trim() || "piece",
          kind: asChoice(body.kind, "kind", ["product", "service"], "service"),
          taxDefinitionId,
        })
        .returning();
      return c.json({ item: made }, 201);
    },
  );

  ctx.app.patch(
    "/api/invoicing/items/:id",
    requireSession(),
    requirePermission({ invoicing: ["update"] }),
    async (c) => {
      const orgId = activeOrganizationId(c.get("session"));
      const body = (await c.req.json().catch(() => ({}))) as Record<
        string,
        unknown
      >;

      const patch: Record<string, unknown> = {};
      const name = asTextOrNothing(body.name, "name")?.trim();
      if (name) patch.name = name;
      if (body.description !== undefined) {
        patch.description =
          asText(body.description, "description").trim() || null;
      }
      if (body.sku !== undefined) {
        patch.sku = asText(body.sku, "sku").trim() || null;
      }
      if (body.unitPriceCents !== undefined) {
        // Whole cents a column can keep, or a 400 naming the field.
        const unitPriceCents = asStoredCents(
          body.unitPriceCents,
          "unitPriceCents",
        );
        noughtOrMore(unitPriceCents, "unitPriceCents");
        patch.unitPriceCents = unitPriceCents;
      }
      const unit = asTextOrNothing(body.unit, "unit")?.trim();
      if (unit) patch.unit = unit;
      if (body.kind !== undefined) {
        patch.kind = asChoice(body.kind, "kind", ["product", "service"]);
      }
      if (body.taxDefinitionId !== undefined) {
        const wanted = asIdOrNothing(body.taxDefinitionId, "taxDefinitionId");
        if (wanted) {
          const rate = await ownedTaxDefinition(orgId, wanted);
          if (!rate) return c.json({ error: "no such tax rate" }, 404);
          // Keeping the rate the item already carries is not choosing it: an
          // edit to the price of an item on a retired rate still saves.
          if (!rate.active) {
            const [item] = await db
              .select({ taxDefinitionId: schema.billableItems.taxDefinitionId })
              .from(schema.billableItems)
              .where(
                and(
                  eq(schema.billableItems.id, c.req.param("id")),
                  eq(schema.billableItems.organizationId, orgId),
                ),
              )
              .limit(1);
            if (!item) return c.json({ error: "not found" }, 404);
            if (item.taxDefinitionId !== wanted) {
              return c.json({ error: retired(rate.name) }, 400);
            }
          }
        }
        patch.taxDefinitionId = wanted;
      }
      if (body.active !== undefined)
        patch.active = asFlag(body.active, "active");

      const [row] = await db
        .update(schema.billableItems)
        .set(patch)
        .where(
          and(
            eq(schema.billableItems.id, c.req.param("id")),
            eq(schema.billableItems.organizationId, orgId),
          ),
        )
        .returning();
      if (!row) return c.json({ error: "not found" }, 404);
      return c.json({ item: row });
    },
  );

  /** Retired rather than deleted, for the same reason a tax rate is. */
  ctx.app.delete(
    "/api/invoicing/items/:id",
    requireSession(),
    requirePermission({ invoicing: ["update"] }),
    async (c) => {
      const orgId = activeOrganizationId(c.get("session"));
      const [row] = await db
        .update(schema.billableItems)
        .set({ active: false })
        .where(
          and(
            eq(schema.billableItems.id, c.req.param("id")),
            eq(schema.billableItems.organizationId, orgId),
          ),
        )
        .returning();
      if (!row) return c.json({ error: "not found" }, 404);
      return c.json({ retired: row.id });
    },
  );
}

/** Where the business is, for the defaults that differ by market. */
async function countryOf(orgId: string): Promise<string | null> {
  const [org] = await db
    .select({ countryCode: schema.organizations.countryCode })
    .from(schema.organizations)
    .where(eq(schema.organizations.id, orgId))
    .limit(1);
  return org?.countryCode ?? null;
}

/**
 * When this business chases, and what being late costs.
 *
 * Separate from the two lists above because it is one row rather than many:
 * a business has a policy, not a catalogue of them.
 */
export function registerBillingRules(ctx: ModuleContext) {
  ctx.app.get(
    "/api/invoicing/settings",
    requireSession(),
    requirePermission({ invoicing: ["read"] }),
    async (c) => {
      const orgId = activeOrganizationId(c.get("session"));
      const [row] = await db
        .select()
        .from(schema.invoicingSettings)
        .where(eq(schema.invoicingSettings.organizationId, orgId))
        .limit(1);

      const rules = await db
        .select()
        .from(schema.reminderRules)
        .where(eq(schema.reminderRules.organizationId, orgId))
        .orderBy(asc(schema.reminderRules.daysOffset));

      /*
       * What this business can raise a document in.
       *
       * Its own currency, plus every one it has recorded a rate for — which
       * is the same test `/api/invoices` applies on the way in, so the form
       * cannot offer a currency the route will then refuse.
       *
       * Sent from here rather than from Accounting's own currency route,
       * because that route is `pro-accounting`'s and this form is not: an
       * invoice in a customer's currency is this module's work, and only
       * *recording* the rate is Accounting's. A business with no rates gets a
       * list of one and the form shows no picker at all.
       */
      const base = await baseCurrency(orgId);
      const priced = await db
        .selectDistinct({ code: schema.exchangeRates.code })
        .from(schema.exchangeRates)
        .where(eq(schema.exchangeRates.organizationId, orgId))
        .orderBy(asc(schema.exchangeRates.code));

      return c.json({
        baseCurrency: base,
        currencies: [
          base,
          ...priced.map((r) => r.code).filter((code) => code !== base),
        ],
        settings: row ?? {
          defaultDueDays: 30,
          defaultPaymentTerms: null,
          paymentTermOptions: paymentTermsFor(await countryOf(orgId)),
          units: DEFAULT_UNITS,
          lateFeeType: null,
          lateFeeValue: 0,
          lateFeeGraceDays: 7,
          overpaymentPolicy: "refuse",
          pricesIncludeTax: false,
        },
        rules,
        usingDefaults: !row,
      });
    },
  );

  ctx.app.put(
    "/api/invoicing/settings",
    requireSession(),
    requirePermission({ invoicing: ["update"] }),
    async (c) => {
      const orgId = activeOrganizationId(c.get("session"));
      const sent = (await c.req.json().catch(() => ({}))) as Record<
        string,
        unknown
      >;

      /*
       * What was sent, laid over what is stored — read under a lock.
       *
       * The screen saves one field at a time, and this route used to read a
       * field left out as its default: the screen made up for it by sending
       * back every field it had loaded, so two changes in quick succession —
       * the grace days, then the overpayment rule before the first save came
       * back — sent the first one's old value with the second and undid it.
       * Now a field left out is a field left alone, and the lock makes a second
       * save read what the first one wrote. Advisory rather than `for update`
       * because a business that has never saved has no row to lock.
       */
      return db.transaction(async (tx) => {
        await tx.execute(
          sql`select pg_advisory_xact_lock(hashtext(${`invoicing-settings:${orgId}`}))`,
        );
        const [stored] = await tx
          .select()
          .from(schema.invoicingSettings)
          .where(eq(schema.invoicingSettings.organizationId, orgId))
          .limit(1);
        const body: Record<string, unknown> = { ...stored, ...sent };

        const defaultDueDays = Math.max(
          0,
          Math.min(
            365,
            // Refused under nought, not saved as "due on receipt".
            noughtOrMore(
              asWholeNumber(body.defaultDueDays, "defaultDueDays", 30),
              "defaultDueDays",
            ),
          ),
        );

        // No late fee is a choice too, said with null or nothing at all.
        const lateFeeType =
          body.lateFeeType === undefined ||
          body.lateFeeType === null ||
          body.lateFeeType === ""
            ? null
            : asChoice(body.lateFeeType, "lateFeeType", ["percent", "amount"]);
        const lateFeeValue = asStoredCents(
          body.lateFeeValue,
          "lateFeeValue",
          0,
        );
        if (lateFeeType && lateFeeValue <= 0) {
          return c.json(
            { error: "a late fee of nothing is not a late fee" },
            400,
          );
        }
        // A percentage over 100 is a typo, not a policy anybody wrote down.
        if (lateFeeType === "percent" && lateFeeValue > 100_00) {
          return c.json({ error: "that is not a percentage" }, 400);
        }

        const overpaymentPolicy = asChoice(
          body.overpaymentPolicy,
          "overpaymentPolicy",
          ["credit", "refuse"],
          "refuse",
        );

        /*
         * Gross or net, for documents raised from here on.
         *
         * Changing it never reaches a document that already exists: each one
         * carries its own answer, so February's invoices keep meaning what they
         * meant after a business switches in March.
         */
        const pricesIncludeTax = asFlag(
          body.pricesIncludeTax,
          "pricesIncludeTax",
          false,
        );

        const values = {
          defaultDueDays,
          defaultPaymentTerms:
            asText(body.defaultPaymentTerms, "defaultPaymentTerms").trim() ||
            null,
          paymentTermOptions: cleanTerms(
            body.paymentTermOptions,
            paymentTermsFor(await countryOf(orgId)),
          ),
          units: cleanUnits(body.units),
          lateFeeType,
          lateFeeValue: lateFeeType ? lateFeeValue : 0,
          lateFeeGraceDays: Math.max(
            0,
            Math.min(
              180,
              noughtOrMore(
                asWholeNumber(body.lateFeeGraceDays, "lateFeeGraceDays", 7),
                "lateFeeGraceDays",
              ),
            ),
          ),
          overpaymentPolicy,
          pricesIncludeTax,
          updatedAt: new Date(),
        };

        const [saved] = await tx
          .insert(schema.invoicingSettings)
          .values({ organizationId: orgId, ...values })
          .onConflictDoUpdate({
            target: schema.invoicingSettings.organizationId,
            set: values,
          })
          .returning();

        return c.json({ settings: saved, usingDefaults: false });
      });
    },
  );

  ctx.app.post(
    "/api/invoicing/reminders",
    requireSession(),
    requirePermission({ invoicing: ["update"] }),
    async (c) => {
      const orgId = activeOrganizationId(c.get("session"));
      const body = (await c.req.json().catch(() => ({}))) as Record<
        string,
        unknown
      >;

      const name = asText(body.name, "name").trim();
      const subject = asText(body.subject, "subject").trim();
      const text = asText(body.body, "body").trim();
      if (!name || !subject || !text) {
        return c.json(
          { error: "a reminder needs a name, a subject and something to say" },
          400,
        );
      }
      if (!Number.isInteger(body.daysOffset)) {
        // Negative is before the due date, positive after. Zero is the day.
        return c.json(
          { error: "daysOffset must be a whole number of days" },
          400,
        );
      }

      const [made] = await db
        .insert(schema.reminderRules)
        .values({
          organizationId: orgId,
          name,
          daysOffset: asWholeNumber(body.daysOffset, "daysOffset"),
          subject,
          body: text,
          active: asFlag(body.active, "active", false),
        })
        .returning();
      return c.json({ rule: made }, 201);
    },
  );

  ctx.app.patch(
    "/api/invoicing/reminders/:id",
    requireSession(),
    requirePermission({ invoicing: ["update"] }),
    async (c) => {
      const orgId = activeOrganizationId(c.get("session"));
      const body = (await c.req.json().catch(() => ({}))) as Record<
        string,
        unknown
      >;

      const patch: Record<string, unknown> = {};
      const name = asTextOrNothing(body.name, "name")?.trim();
      if (name) patch.name = name;
      const subject = asTextOrNothing(body.subject, "subject")?.trim();
      if (subject) patch.subject = subject;
      const text = asTextOrNothing(body.body, "body")?.trim();
      if (text) patch.body = text;
      const daysOffset = asWholeNumberOrNothing(body.daysOffset, "daysOffset");
      if (daysOffset !== null) patch.daysOffset = daysOffset;
      if (body.active !== undefined)
        patch.active = asFlag(body.active, "active");

      const [row] = await db
        .update(schema.reminderRules)
        .set(patch)
        .where(
          and(
            eq(schema.reminderRules.id, c.req.param("id")),
            eq(schema.reminderRules.organizationId, orgId),
          ),
        )
        .returning();
      if (!row) return c.json({ error: "not found" }, 404);
      return c.json({ rule: row });
    },
  );

  /**
   * A rule can be deleted outright, unlike a tax rate.
   *
   * Nothing on a document points at it — the log keeps its own record of what
   * was sent, with the wording as it went out — so removing the rule changes
   * no history.
   */
  ctx.app.delete(
    "/api/invoicing/reminders/:id",
    requireSession(),
    requirePermission({ invoicing: ["update"] }),
    async (c) => {
      const orgId = activeOrganizationId(c.get("session"));
      const [row] = await db
        .delete(schema.reminderRules)
        .where(
          and(
            eq(schema.reminderRules.id, c.req.param("id")),
            eq(schema.reminderRules.organizationId, orgId),
          ),
        )
        .returning();
      if (!row) return c.json({ error: "not found" }, 404);
      return c.json({ deleted: row.id });
    },
  );
}
