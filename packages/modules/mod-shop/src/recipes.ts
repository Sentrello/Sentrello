import { and, asc, db, eq, inArray } from "@sentrello/db";
import type { Executor } from "./executor";
import { allocate, release } from "./inventory";
import { shopProducts, shopVariants } from "./schema";
import { type RecipeItem, shopRecipeItems } from "./schema-inventory";

/**
 * What a made thing is made of, and taking it off the shelf.
 *
 * A latte is not on a shelf. Milk, beans and a cup are, and selling the latte
 * should take one of each. Without that a business either tracks nothing it
 * actually sells or counts its coffees by hand, and both send somebody back to
 * the spreadsheet they were trying to leave.
 *
 * **The hard part is failing cleanly.** A latte needs three things and the milk
 * has run out: the beans and the cup must not be left claimed by a sale that
 * never happened. So every component is claimed in turn and the first refusal
 * releases everything already taken — the same shape `allocate` uses across
 * warehouses, for the same reason.
 *
 * **Nesting is allowed and cycles are not.** A burger is a bun, a patty and
 * sauce; the patty may be mince and seasoning. A recipe that reached itself
 * would take stock until the database refused, so the save path walks the graph
 * first and says no.
 */

/** How deep a recipe may go. */
const DEEPEST = 8;

/**
 * What these variants are called, for a screen and for a tenancy check.
 *
 * Scoped by organization, which is the second job: a component id from another
 * business comes back missing, so the count not matching is the refusal. The
 * foreign key would also refuse it, with a constraint violation rather than a
 * sentence.
 *
 * The product's name joined to the variant's, because "Large" on its own names
 * nothing and "Milk" is what somebody is looking for in a list.
 */
export async function variantNames(
  organizationId: string,
  ids: string[],
  on: Executor = db,
): Promise<{ id: string; name: string }[]> {
  if (ids.length === 0) return [];
  const rows = await on
    .select({
      id: shopVariants.id,
      variant: shopVariants.name,
      product: shopProducts.name,
    })
    .from(shopVariants)
    .innerJoin(shopProducts, eq(shopProducts.id, shopVariants.productId))
    .where(
      and(
        eq(shopVariants.organizationId, organizationId),
        inArray(shopVariants.id, ids),
      ),
    );
  return rows.map((row) => ({
    id: row.id,
    name: row.variant ? `${row.product} — ${row.variant}` : row.product,
  }));
}

/** The lines of one variant's recipe, in the order somebody wrote them. */
export async function recipeFor(
  organizationId: string,
  variantId: string,
  on: Executor = db,
): Promise<RecipeItem[]> {
  return on
    .select()
    .from(shopRecipeItems)
    .where(
      and(
        eq(shopRecipeItems.organizationId, organizationId),
        eq(shopRecipeItems.variantId, variantId),
      ),
    )
    .orderBy(asc(shopRecipeItems.createdAt));
}

/**
 * Whether adding this line would make a recipe that contains itself.
 *
 * Walks down from the component: if the thing being consumed can reach the
 * thing being sold, the line closes a loop. Breadth first and bounded, because
 * the point is to answer rather than to explore — a business with a recipe
 * eight deep has a different problem.
 *
 * Checked at the moment somebody saves, which is the only moment anybody is
 * there to be told. A cycle found at a counter is a sale that hangs.
 */
export async function wouldLoop(
  organizationId: string,
  variantId: string,
  componentVariantId: string,
  on: Executor = db,
): Promise<boolean> {
  if (variantId === componentVariantId) return true;

  let frontier = [componentVariantId];
  const seen = new Set(frontier);
  for (let depth = 0; depth < DEEPEST && frontier.length > 0; depth++) {
    const next = await on
      .select({ component: shopRecipeItems.componentVariantId })
      .from(shopRecipeItems)
      .where(
        and(
          eq(shopRecipeItems.organizationId, organizationId),
          inArray(shopRecipeItems.variantId, frontier),
        ),
      );
    frontier = [];
    for (const row of next) {
      if (row.component === variantId) return true;
      if (seen.has(row.component)) continue;
      seen.add(row.component);
      frontier.push(row.component);
    }
  }
  return false;
}

/**
 * What one of this variant actually consumes, with nesting flattened.
 *
 * A burger of (bun ×1, patty ×1) where a patty is (mince ×150, seasoning ×2)
 * consumes a bun, 150 mince and 2 seasoning — and no patties, unless the
 * business also stocks made-up patties, which is exactly the distinction a
 * component having its own recipe expresses.
 *
 * **A component with a recipe of its own is made, not held.** That is the rule,
 * and it is the one a kitchen would state: if we assemble it, selling the thing
 * it goes into consumes its parts. A business that genuinely stocks both — trays
 * of patties in the freezer *and* mince to make more — gives them two variants,
 * because they are two things with two counts.
 *
 * Returns nothing for a variant with no recipe, which is most of them, so the
 * caller can tell "made of these" from "not made of anything".
 */
export async function componentsOf(
  organizationId: string,
  variantId: string,
  quantity = 1,
  on: Executor = db,
  depth = 0,
): Promise<Map<string, number>> {
  const need = new Map<string, number>();
  if (depth >= DEEPEST) return need;

  const lines = await recipeFor(organizationId, variantId, on);
  for (const line of lines) {
    const wanted = line.quantity * quantity;
    const deeper = await componentsOf(
      organizationId,
      line.componentVariantId,
      wanted,
      on,
      depth + 1,
    );
    if (deeper.size === 0) {
      need.set(
        line.componentVariantId,
        (need.get(line.componentVariantId) ?? 0) + wanted,
      );
      continue;
    }
    // Made rather than held: its parts come off the shelf and it does not.
    for (const [id, count] of deeper) {
      need.set(id, (need.get(id) ?? 0) + count);
    }
  }
  return need;
}

/**
 * Claim everything a made thing consumes, or claim nothing.
 *
 * `null` means this variant has no recipe and the caller should do what it did
 * before — said as `null` rather than `true` because "nothing to do" and "done"
 * are different answers, and conflating them is how a latte with no recipe
 * would silently stop reserving its own stock.
 *
 * `false` means something was short, and everything already claimed has been
 * put back: a sale that did not happen must not leave the beans held.
 *
 * **Every component is claimed under the order line's own id.** The first
 * version gave each one a key of its own so they could be released
 * individually, which `shop.allocations.order_line_id` refused outright — it is
 * a uuid column, and the composite string never reached the database. Which was
 * the better answer anyway: allocations are keyed by line *and* stock row, so
 * three components under one line are three rows that coexist, `release` takes
 * all of them, and `returnStock` needed no change at all to put a made thing's
 * parts back.
 */
export async function takeComponents(
  organizationId: string,
  orderLineId: string,
  variantId: string,
  quantity: number,
  on: Executor = db,
): Promise<boolean | null> {
  const need = await componentsOf(organizationId, variantId, quantity, on);
  if (need.size === 0) return null;

  for (const [componentId, count] of need) {
    const got = await allocate(
      organizationId,
      orderLineId,
      componentId,
      count,
      {},
      on,
    );
    if (!got) {
      // Everything this line was holding, which is exactly what it claimed:
      // a made thing never claims itself, so there is nothing else under it.
      await release(orderLineId, on);
      return false;
    }
  }
  return true;
}
