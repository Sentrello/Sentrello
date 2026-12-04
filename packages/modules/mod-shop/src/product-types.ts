import {
  activeOrganizationId,
  requirePermission,
  requireSession,
} from "@sentrello/auth/hono";
import { and, asc, db, eq, inArray } from "@sentrello/db";
import { ownedIdOrNothing } from "@sentrello/db/owned";
import {
  RequestFieldError,
  asChoice,
  asFlag,
  asIdOrNothing,
  asStoredCentsOrNothing,
  asTextOrNothing,
} from "@sentrello/db/request-values";
import { asText } from "@sentrello/db/text-columns";
import type { ModuleContext, RouteContext } from "@sentrello/module-sdk";
import { slugify } from "./catalogue";
import type { ModuleOnly } from "./helpers";
import {
  shopAttributeValues,
  shopAttributes,
  shopOptionValues,
  shopOptions,
  shopProductAttributeValues,
  shopProductTypeAttributes,
  shopProductTypes,
  shopProducts,
  shopTaxClasses,
  shopVariantValues,
  shopVariants,
} from "./schema";

/**
 * What kind of thing a business sells, and what is known about it.
 *
 * The reference's product types and attributes, which the first pass of this module
 * dropped and should not have: the moment somebody sells shirts *and* prints,
 * the two want different fields, and "add a text box to every product" is how
 * a catalogue turns into a spreadsheet with pictures.
 *
 * The division of labour with the rest of the module:
 *
 *  - An **attribute** is the business's vocabulary — Colour, Size, Material,
 *    Author — defined once so a storefront can filter on it and two products
 *    mean the same thing by it.
 *  - A **product type** says which attributes a kind of thing carries, and
 *    which of them the variants are built from.
 *  - **Options** stay what they always were: the per-product materialisation
 *    of the variant-building attributes. Everything downstream — the picker,
 *    the basket, an order line — already reads options, and a second answer to
 *    "what did they buy" is the one thing this must not add.
 */

/** Attributes that can build variants: the ones that choose from a list. */
const LIST_TYPES = new Set(["dropdown", "multiselect", "swatch"]);
const INPUT_TYPES = [
  "dropdown",
  "multiselect",
  "swatch",
  "text",
  "numeric",
  "boolean",
  "date",
];

export function canBuildVariants(inputType: string): boolean {
  return LIST_TYPES.has(inputType);
}

/**
 * Every combination of the chosen values, in order.
 *
 * Three colours and four sizes is twelve things to sell, and the order matters
 * because it is the order they appear in the admin and on the storefront:
 * grouped by the first attribute, then the second, the way a size chart reads.
 */
export function combinations<T>(groups: T[][]): T[][] {
  return groups.reduce<T[][]>(
    (acc, group) => acc.flatMap((row) => group.map((value) => [...row, value])),
    [[]],
  );
}

/** The name a generated variant carries: "Blue / Medium". */
export function variantName(values: string[]): string | null {
  const named = values.filter(Boolean);
  return named.length > 0 ? named.join(" / ") : null;
}

interface AttributeValueInput {
  attributeId?: unknown;
  valueId?: unknown;
  value?: unknown;
}

/**
 * What a product says for its type's attributes.
 *
 * A list attribute stores the id of a value it owns — checked, because an id
 * from another business's attribute would put their vocabulary on this
 * catalogue. A typed one stores text, capped.
 */
/**
 * What a product says about itself, named and ordered, for a reader.
 *
 * Here beside the writer so the two cannot drift about which table holds the
 * label: a list value's label lives on `shop.attribute_values` and a typed one
 * is the text itself, and a caller joining that by hand is a caller that will
 * get it wrong once.
 */
export async function saidAbout(
  productId: string,
): Promise<{ name: string; value: string }[]> {
  const rows = await db
    .select({
      name: shopAttributes.name,
      unit: shopAttributes.unit,
      label: shopAttributeValues.name,
      plainValue: shopProductAttributeValues.plainValue,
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
    .where(eq(shopProductAttributeValues.productId, productId))
    .orderBy(asc(shopProductAttributeValues.position));

  return rows.flatMap((row) => {
    const said = row.label ?? row.plainValue;
    if (!said) return [];
    // The unit belongs to the attribute, not to what somebody typed: "60" in a
    // box labelled Wattage reads as 60 W on the page and is stored as 60.
    return [{ name: row.name, value: row.unit ? `${said} ${row.unit}` : said }];
  });
}

/** One product's attribute values, checked on the way in. */
export interface CheckedAttributeValue {
  attributeId: string;
  valueId: string | null;
  value: string | null;
}

/**
 * The attribute values a request sent, each refused by name when it is the
 * wrong shape — and read before anything is written, by the route. They were
 * read inside the save, after the old values had been deleted, and anything
 * odd was dropped: `{}` for the whole list wiped a product's attributes and
 * answered 200, and `{}` for one value was a field left empty.
 */
export function attributeInputFrom(input: unknown): CheckedAttributeValue[] {
  if (input === null) return [];
  if (!Array.isArray(input)) {
    throw new RequestFieldError("attributes", "attributes has to be a list.");
  }
  return input.map((raw, i) => {
    const at = `attributes[${i}]`;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      throw new RequestFieldError(at, `${at} has to be an attribute value.`);
    }
    const row = raw as AttributeValueInput;
    return {
      attributeId: asIdOrNothing(row.attributeId, `${at}.attributeId`) ?? "",
      valueId: asIdOrNothing(row.valueId, `${at}.valueId`),
      value: asTextOrNothing(row.value, `${at}.value`),
    };
  });
}

export async function saveProductAttributes(
  orgId: string,
  productId: string,
  rows: CheckedAttributeValue[],
): Promise<void> {
  await db
    .delete(shopProductAttributeValues)
    .where(eq(shopProductAttributeValues.productId, productId));
  if (rows.length === 0) return;

  const attributeIds = rows.map((row) => row.attributeId).filter(Boolean);
  if (attributeIds.length === 0) return;

  const mine = await db
    .select()
    .from(shopAttributes)
    .where(
      and(
        eq(shopAttributes.organizationId, orgId),
        inArray(shopAttributes.id, attributeIds),
      ),
    );
  const byId = new Map(mine.map((a) => [a.id, a]));

  const values = mine.length
    ? await db
        .select()
        .from(shopAttributeValues)
        .where(
          inArray(
            shopAttributeValues.attributeId,
            mine.map((a) => a.id),
          ),
        )
    : [];
  const valueIds = new Set(values.map((v) => v.id));

  type Row = typeof shopProductAttributeValues.$inferInsert;
  const toWrite: Row[] = rows.flatMap((row, position): Row[] => {
    const attribute = byId.get(row.attributeId);
    if (!attribute) return [];

    if (canBuildVariants(attribute.inputType)) {
      const valueId = row.valueId;
      // A value that is not one of this attribute's own is not stored: it
      // would show as an empty field nobody can explain.
      if (!valueId || !valueIds.has(valueId)) return [];
      return [
        {
          productId,
          attributeId: attribute.id,
          valueId,
          plainValue: null,
          position,
        },
      ];
    }

    const plain = row.value?.trim().slice(0, 500) ?? null;
    if (!plain) return [];
    return [
      {
        productId,
        attributeId: attribute.id,
        valueId: null,
        plainValue: plain,
        position,
      },
    ];
  });

  if (toWrite.length > 0) {
    await db.insert(shopProductAttributeValues).values(toWrite);
  }
}

/**
 * Turning chosen attribute values into the product's options.
 *
 * This is the bridge: a type says "shirts vary by Colour and Size", somebody
 * ticks three colours and four sizes, and what comes out the other side is two
 * ordinary options with three and four values — which the variant generator,
 * the storefront picker and every order line already understand.
 *
 * Existing options are replaced, so unticking a colour removes it. Variants
 * are generated separately, by the caller, from the options this returns.
 */
export async function materialiseOptions(
  orgId: string,
  productId: string,
  chosen: { attributeId: string; valueIds: string[] }[],
): Promise<
  { id: string; name: string; values: { id: string; value: string }[] }[]
> {
  const attributeIds = chosen.map((c) => c.attributeId);
  const attributes = attributeIds.length
    ? await db
        .select()
        .from(shopAttributes)
        .where(
          and(
            eq(shopAttributes.organizationId, orgId),
            inArray(shopAttributes.id, attributeIds),
          ),
        )
    : [];
  const byId = new Map(attributes.map((a) => [a.id, a]));

  const values = attributes.length
    ? await db
        .select()
        .from(shopAttributeValues)
        .where(
          inArray(
            shopAttributeValues.attributeId,
            attributes.map((a) => a.id),
          ),
        )
        .orderBy(asc(shopAttributeValues.position))
    : [];
  const valuesByAttribute = new Map<string, typeof values>();
  for (const value of values) {
    const list = valuesByAttribute.get(value.attributeId) ?? [];
    list.push(value);
    valuesByAttribute.set(value.attributeId, list);
  }

  // Replaced wholesale: the alternative is working out which of six options
  // moved, and getting that wrong orphans variants.
  const existing = await db
    .select({ id: shopOptions.id })
    .from(shopOptions)
    .where(eq(shopOptions.productId, productId));
  if (existing.length > 0) {
    await db.delete(shopOptionValues).where(
      inArray(
        shopOptionValues.optionId,
        existing.map((o) => o.id),
      ),
    );
    await db.delete(shopOptions).where(eq(shopOptions.productId, productId));
  }

  const made: {
    id: string;
    name: string;
    values: { id: string; value: string }[];
  }[] = [];

  let position = 0;
  for (const pick of chosen) {
    const attribute = byId.get(pick.attributeId);
    if (!attribute || !canBuildVariants(attribute.inputType)) continue;

    const allowed = valuesByAttribute.get(attribute.id) ?? [];
    const picked = allowed.filter((value) => pick.valueIds.includes(value.id));
    if (picked.length === 0) continue;

    const [option] = await db
      .insert(shopOptions)
      .values({ productId, name: attribute.name, position })
      .returning();
    if (!option) continue;

    const rows = await db
      .insert(shopOptionValues)
      .values(
        picked.map((value, index) => ({
          optionId: option.id,
          value: value.name,
          position: index,
        })),
      )
      .returning();

    made.push({
      id: option.id,
      name: option.name,
      values: rows.map((r) => ({ id: r.id, value: r.value })),
    });
    position += 1;
  }

  return made;
}

export function registerProductTypes(
  ctx: ModuleContext,
  moduleOnly: ModuleOnly,
) {
  /**
   * Three colours and four sizes is twelve things to sell.
   *
   * The screen that does this by hand exists and is fine for a product with
   * two variants; it is not fine for twelve, and a business that has to type
   * twelve rows will type eleven. So this takes the values somebody ticked and
   * writes the whole grid: the options, their values, and a variant for every
   * combination with the product's price on it.
   *
   * Existing variants are matched by their combination and kept — their price,
   * their stock and their SKU are what somebody has been maintaining, and
   * regenerating a grid must not reset them. Combinations that no longer exist
   * are removed only when nothing has been bought from them; the rest are
   * deactivated, because an order line points at a variant and a receipt has
   * to stay readable.
   */
  ctx.app.post(
    "/api/shop/products/:id/generate-variants",
    requireSession(),
    requirePermission({ shop: ["update"] }),
    moduleOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const id = c.req.param("id") ?? "";

      const [product] = await db
        .select()
        .from(shopProducts)
        .where(
          and(eq(shopProducts.id, id), eq(shopProducts.organizationId, orgId)),
        )
        .limit(1);
      if (!product) return c.json({ error: "not found" }, 404);

      const body = (await c.req.json().catch(() => ({}))) as {
        attributes?: unknown;
        priceCents?: unknown;
      };
      // Ids or a 400 naming them: an id sent as `{}` was quietly no choice.
      const chosen = (Array.isArray(body.attributes) ? body.attributes : [])
        .map((raw, i) => {
          const at = `attributes[${i}]`;
          const row = (raw ?? {}) as {
            attributeId?: unknown;
            valueIds?: unknown;
          };
          const valueIds = row.valueIds ?? [];
          if (!Array.isArray(valueIds)) {
            throw new RequestFieldError(
              `${at}.valueIds`,
              `${at}.valueIds has to be a list.`,
            );
          }
          return {
            attributeId:
              asIdOrNothing(row.attributeId, `${at}.attributeId`) ?? "",
            valueIds: valueIds
              .map((v, j) => asIdOrNothing(v, `${at}.valueIds[${j}]`))
              .filter((v): v is string => v !== null),
          };
        })
        .filter((row) => row.attributeId && row.valueIds.length > 0);

      if (chosen.length === 0) {
        return c.json({ error: "pick some values to build from" }, 400);
      }

      /**
       * A ceiling, because this multiplies.
       *
       * Four attributes with ten values each is ten thousand variants, which
       * is a business that has mis-ticked something rather than a catalogue.
       */
      const total = chosen.reduce((n, row) => n * row.valueIds.length, 1);
      if (total > 200) {
        return c.json(
          { error: `that would make ${total} variants; 200 is the most` },
          400,
        );
      }

      const priceCents = asStoredCentsOrNothing(body.priceCents, "priceCents");

      // What is already here, by the combination each one stands for.
      const before = await db
        .select()
        .from(shopVariants)
        .where(eq(shopVariants.productId, product.id));
      const beforeValues = before.length
        ? await db
            .select()
            .from(shopVariantValues)
            .where(
              inArray(
                shopVariantValues.variantId,
                before.map((v) => v.id),
              ),
            )
        : [];
      const oldOptionValues = await db
        .select()
        .from(shopOptionValues)
        .where(
          inArray(
            shopOptionValues.optionId,
            (
              await db
                .select({ id: shopOptions.id })
                .from(shopOptions)
                .where(eq(shopOptions.productId, product.id))
            ).map((o) => o.id),
          ),
        );
      const oldLabel = new Map(oldOptionValues.map((v) => [v.id, v.value]));
      const keyOf = (labels: string[]) =>
        labels
          .map((l) => l.toLowerCase())
          .sort()
          .join("|");
      const existing = new Map(
        before.map((variant) => [
          keyOf(
            beforeValues
              .filter((v) => v.variantId === variant.id)
              .map((v) => oldLabel.get(v.optionValueId) ?? ""),
          ),
          variant,
        ]),
      );

      const options = await materialiseOptions(orgId, product.id, chosen);
      if (options.length === 0) {
        return c.json({ error: "none of those can build variants" }, 400);
      }

      const grid = combinations(options.map((option) => option.values));
      const kept: string[] = [];

      let position = 0;
      for (const row of grid) {
        const labels = row.map((value) => value.value);
        const match = existing.get(keyOf(labels));

        const variantId =
          match?.id ??
          (
            await db
              .insert(shopVariants)
              .values({
                organizationId: orgId,
                productId: product.id,
                name: variantName(labels),
                priceCents: priceCents ?? before[0]?.priceCents ?? 0,
                trackStock: product.kind === "physical",
                weightGrams: product.weightGrams,
                position,
              })
              .returning()
          )[0]?.id;
        if (!variantId) continue;

        if (match) {
          // Kept as it was, except for where it sits in the grid.
          await db
            .update(shopVariants)
            .set({ name: variantName(labels), active: true, position })
            .where(eq(shopVariants.id, variantId));
        }

        await db
          .delete(shopVariantValues)
          .where(eq(shopVariantValues.variantId, variantId));
        await db.insert(shopVariantValues).values(
          row.map((value) => ({
            variantId,
            optionValueId: value.id,
          })),
        );

        kept.push(variantId);
        position += 1;
      }

      /**
       * What the new grid no longer contains.
       *
       * Deactivated rather than deleted: an order line points at a variant,
       * and a receipt that cannot say what was bought is worse than a row
       * nobody sells any more. The old option values are already gone, so
       * these carry their name and nothing else.
       */
      const gone = before.filter((variant) => !kept.includes(variant.id));
      if (gone.length > 0) {
        await db
          .update(shopVariants)
          .set({ active: false })
          .where(
            inArray(
              shopVariants.id,
              gone.map((v) => v.id),
            ),
          );
        await db.delete(shopVariantValues).where(
          inArray(
            shopVariantValues.variantId,
            gone.map((v) => v.id),
          ),
        );
      }

      return c.json({
        options,
        created: kept.length - (before.length - gone.length),
        kept: before.length - gone.length,
        retired: gone.length,
      });
    },
  );

  // ---------------------------------------------------------------
  // Attributes: the business's own vocabulary.
  // ---------------------------------------------------------------
  ctx.app.get(
    "/api/shop/attributes",
    requireSession(),
    requirePermission({ shop: ["read"] }),
    moduleOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const attributes = await db
        .select()
        .from(shopAttributes)
        .where(eq(shopAttributes.organizationId, orgId))
        .orderBy(asc(shopAttributes.name));

      const values = attributes.length
        ? await db
            .select()
            .from(shopAttributeValues)
            .where(
              inArray(
                shopAttributeValues.attributeId,
                attributes.map((a) => a.id),
              ),
            )
            .orderBy(asc(shopAttributeValues.position))
        : [];

      return c.json({
        attributes: attributes.map((attribute) => ({
          ...attribute,
          values: values.filter((v) => v.attributeId === attribute.id),
        })),
      });
    },
  );

  ctx.app.post(
    "/api/shop/attributes",
    requireSession(),
    requirePermission({ shop: ["update"] }),
    moduleOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const body = (await c.req.json().catch(() => ({}))) as Record<
        string,
        unknown
      >;

      const name = asText(body.name, "name").trim().slice(0, 60);
      if (!name) return c.json({ error: "an attribute needs a name" }, 400);

      const inputType = asChoice(
        body.inputType,
        "inputType",
        INPUT_TYPES,
        "dropdown",
      );
      // Read before the attribute is written, each value refused by name:
      // `String({})` named a colour "[object Object]".
      const wanted = (Array.isArray(body.values) ? body.values : [])
        .slice(0, 200)
        .map((value, position) => {
          const at = `values[${position}]`;
          const entry = (
            value !== null && typeof value === "object"
              ? value
              : { name: value }
          ) as { name?: unknown; swatch?: unknown };
          const label = (asTextOrNothing(entry.name, `${at}.name`) ?? "")
            .trim()
            .slice(0, 60);
          return {
            name: label,
            slug: slugify(label, `value-${position}`),
            swatch:
              asTextOrNothing(entry.swatch, `${at}.swatch`)?.slice(0, 40) ??
              null,
            position,
          };
        });

      const [attribute] = await db
        .insert(shopAttributes)
        .values({
          organizationId: orgId,
          name,
          slug: slugify(asText(body.slug, "slug", name), "attribute"),
          inputType,
          unit: asTextOrNothing(body.unit, "unit")?.trim().slice(0, 12) ?? null,
          filterable: asFlag(body.filterable, "filterable", true),
        })
        .returning();

      if (attribute && canBuildVariants(inputType) && wanted.length > 0) {
        await db
          .insert(shopAttributeValues)
          .values(wanted.map((v) => ({ attributeId: attribute.id, ...v })));
      }

      return c.json({ attribute }, 201);
    },
  );

  ctx.app.post(
    "/api/shop/attributes/:id/values",
    requireSession(),
    requirePermission({ shop: ["update"] }),
    moduleOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const [attribute] = await db
        .select()
        .from(shopAttributes)
        .where(
          and(
            eq(shopAttributes.id, c.req.param("id") ?? ""),
            eq(shopAttributes.organizationId, orgId),
          ),
        )
        .limit(1);
      if (!attribute) return c.json({ error: "not found" }, 404);
      if (!canBuildVariants(attribute.inputType)) {
        return c.json(
          { error: "only a list attribute has values to choose from" },
          400,
        );
      }

      const body = (await c.req.json().catch(() => ({}))) as Record<
        string,
        unknown
      >;
      const name = asText(body.name, "name").trim().slice(0, 60);
      if (!name) return c.json({ error: "a value needs a name" }, 400);

      const [last] = await db
        .select({ position: shopAttributeValues.position })
        .from(shopAttributeValues)
        .where(eq(shopAttributeValues.attributeId, attribute.id))
        .orderBy(asc(shopAttributeValues.position));

      const [value] = await db
        .insert(shopAttributeValues)
        .values({
          attributeId: attribute.id,
          name,
          slug: slugify(name, "value"),
          swatch: asTextOrNothing(body.swatch, "swatch")?.slice(0, 40) ?? null,
          position: (last?.position ?? -1) + 1,
        })
        .returning();

      return c.json({ value }, 201);
    },
  );

  ctx.app.delete(
    "/api/shop/attributes/:id",
    requireSession(),
    requirePermission({ shop: ["update"] }),
    moduleOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const id = c.req.param("id") ?? "";

      const [attribute] = await db
        .select()
        .from(shopAttributes)
        .where(
          and(
            eq(shopAttributes.id, id),
            eq(shopAttributes.organizationId, orgId),
          ),
        )
        .limit(1);
      if (!attribute) return c.json({ error: "not found" }, 404);

      /**
       * Not while products are described by it.
       *
       * Deleting it would leave those products with a field that renders as
       * nothing, and the business would find out from a customer asking what
       * colour the shirt is.
       */
      const [inUse] = await db
        .select({ productId: shopProductAttributeValues.productId })
        .from(shopProductAttributeValues)
        .where(eq(shopProductAttributeValues.attributeId, id))
        .limit(1);
      if (inUse) {
        return c.json(
          { error: "products still use this attribute", inUse: true },
          409,
        );
      }

      await db
        .delete(shopAttributeValues)
        .where(eq(shopAttributeValues.attributeId, id));
      await db
        .delete(shopProductTypeAttributes)
        .where(eq(shopProductTypeAttributes.attributeId, id));
      await db.delete(shopAttributes).where(eq(shopAttributes.id, id));
      return c.json({ deleted: true });
    },
  );

  // ---------------------------------------------------------------
  // Product types.
  // ---------------------------------------------------------------
  ctx.app.get(
    "/api/shop/product-types",
    requireSession(),
    requirePermission({ shop: ["read"] }),
    moduleOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const types = await db
        .select()
        .from(shopProductTypes)
        .where(eq(shopProductTypes.organizationId, orgId))
        .orderBy(asc(shopProductTypes.name));

      const assigned = types.length
        ? await db
            .select()
            .from(shopProductTypeAttributes)
            .where(
              inArray(
                shopProductTypeAttributes.productTypeId,
                types.map((t) => t.id),
              ),
            )
            .orderBy(asc(shopProductTypeAttributes.position))
        : [];

      return c.json({
        productTypes: types.map((type) => ({
          ...type,
          attributes: assigned.filter((a) => a.productTypeId === type.id),
        })),
      });
    },
  );

  ctx.app.post(
    "/api/shop/product-types",
    requireSession(),
    requirePermission({ shop: ["update"] }),
    moduleOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const body = (await c.req.json().catch(() => ({}))) as Record<
        string,
        unknown
      >;
      const name = asText(body.name, "name").trim().slice(0, 60);
      if (!name) return c.json({ error: "a product type needs a name" }, 400);

      const [type] = await db
        .insert(shopProductTypes)
        .values({
          organizationId: orgId,
          name,
          slug: slugify(asText(body.slug, "slug", name), "type"),
          kind: asChoice(
            body.kind,
            "kind",
            ["physical", "digital", "service"],
            "physical",
          ),
          hasVariants: asFlag(body.hasVariants, "hasVariants", false),
          taxClassId: await ownedIdOrNothing(
            shopTaxClasses,
            orgId,
            body.taxClassId,
            "taxClassId",
          ),
        })
        .returning();

      return c.json({ productType: type }, 201);
    },
  );

  /** Which attributes this type carries, replaced as a set. */
  ctx.app.put(
    "/api/shop/product-types/:id/attributes",
    requireSession(),
    requirePermission({ shop: ["update"] }),
    moduleOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const id = c.req.param("id") ?? "";

      const [type] = await db
        .select()
        .from(shopProductTypes)
        .where(
          and(
            eq(shopProductTypes.id, id),
            eq(shopProductTypes.organizationId, orgId),
          ),
        )
        .limit(1);
      if (!type) return c.json({ error: "not found" }, 404);

      const body = (await c.req.json().catch(() => ({}))) as {
        attributes?: unknown;
      };
      // The whole set, so it has to be sent. Left out it read as none: every
      // attribute taken off the type, and a 200.
      if (!Array.isArray(body.attributes)) {
        throw new RequestFieldError(
          "attributes",
          "attributes is every attribute on the type — send [] to take them all off",
        );
      }
      const wanted: unknown[] = body.attributes;
      /*
       * What each one already says about being required, kept where a row
       * leaves it out. The screen sends an attribute and its scope and never
       * `required`, which read as no — so every "Save attributes" quietly
       * made every attribute on the type optional again.
       */
      const stored = new Map(
        (
          await db
            .select({
              attributeId: shopProductTypeAttributes.attributeId,
              required: shopProductTypeAttributes.required,
            })
            .from(shopProductTypeAttributes)
            .where(eq(shopProductTypeAttributes.productTypeId, id))
        ).map((row) => [row.attributeId, row.required]),
      );
      // Every row read before anything is deleted, each refused by name: a
      // scope nobody offered was "product", `{}` for required was no, and an
      // id sent as an object was quietly left off the type.
      const asked = wanted.map((raw, i) => {
        const at = `attributes[${i}]`;
        const row = (raw ?? {}) as {
          attributeId?: unknown;
          scope?: unknown;
          required?: unknown;
        };
        const attributeId = asIdOrNothing(row.attributeId, `${at}.attributeId`);
        return {
          attributeId,
          required: asFlag(
            row.required,
            `${at}.required`,
            (attributeId ? stored.get(attributeId) : undefined) ?? false,
          ),
          scope: asChoice(
            row.scope,
            `${at}.scope`,
            ["product", "variant"],
            "product",
          ),
        };
      });
      const ids = asked
        .map((row) => row.attributeId)
        .filter((id): id is string => id !== null);

      const mine = ids.length
        ? await db
            .select()
            .from(shopAttributes)
            .where(
              and(
                eq(shopAttributes.organizationId, orgId),
                inArray(shopAttributes.id, ids),
              ),
            )
        : [];
      const byId = new Map(mine.map((a) => [a.id, a]));

      /*
       * Every row checked before the old ones are deleted, and a row that
       * cannot be kept refused by name. Each was left off with a 200, so the
       * type saved without an attribute somebody had just put on it.
       */
      const rows = asked.map((row, position) => {
        const at = `attributes[${position}]`;
        const attribute = row.attributeId
          ? byId.get(row.attributeId)
          : undefined;
        if (!attribute) {
          throw new RequestFieldError(
            `${at}.attributeId`,
            `${at}.attributeId is not one of this shop's attributes`,
          );
        }

        const scope = row.scope;
        /**
         * A variant attribute has to be one somebody can choose from.
         *
         * "Material: a paragraph about cotton" cannot be a thing on a shelf,
         * and a type that claims it can produces variants with no names.
         */
        if (scope === "variant" && !canBuildVariants(attribute.inputType)) {
          throw new RequestFieldError(
            `${at}.scope`,
            `${at}.scope cannot be variant — only a list of choices builds variants`,
          );
        }
        return {
          productTypeId: id,
          attributeId: attribute.id,
          scope,
          required: row.required,
          position,
        };
      });

      await db
        .delete(shopProductTypeAttributes)
        .where(eq(shopProductTypeAttributes.productTypeId, id));
      if (rows.length > 0) {
        await db.insert(shopProductTypeAttributes).values(rows);
      }
      return c.json({ attributes: rows });
    },
  );

  ctx.app.delete(
    "/api/shop/product-types/:id",
    requireSession(),
    requirePermission({ shop: ["update"] }),
    moduleOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const id = c.req.param("id") ?? "";

      const [type] = await db
        .select()
        .from(shopProductTypes)
        .where(
          and(
            eq(shopProductTypes.id, id),
            eq(shopProductTypes.organizationId, orgId),
          ),
        )
        .limit(1);
      if (!type) return c.json({ error: "not found" }, 404);

      // Products of this type would be left claiming a type that is gone.
      const [inUse] = await db
        .select({ id: shopProducts.id })
        .from(shopProducts)
        .where(
          and(
            eq(shopProducts.organizationId, orgId),
            eq(shopProducts.productTypeId, id),
          ),
        )
        .limit(1);
      if (inUse) {
        return c.json({ error: "products are still of this type" }, 409);
      }

      await db
        .delete(shopProductTypeAttributes)
        .where(eq(shopProductTypeAttributes.productTypeId, id));
      await db.delete(shopProductTypes).where(eq(shopProductTypes.id, id));
      return c.json({ deleted: true });
    },
  );
}
