import { and, asc, db, eq, gt, inArray, sql } from "@sentrello/db";
import type { LedgerTx } from "@sentrello/db/ledger";
import { shopVariants } from "./schema";
import { shopStock, shopStockLayers } from "./schema-inventory";

/**
 * What stock is worth on the way out, and what a delivery adds on the way in.
 *
 * Two bases, one set of rows. A delivery opens a layer — how many arrived, what
 * each cost, how many are left — and a sale takes value off those layers. FIFO
 * takes the oldest first; a weighted average takes the value of every open
 * layer over the quantity in them. The business's choice decides which number
 * comes off, never how the rows are kept, which is why there is one table and
 * not two ways of storing stock.
 *
 * **Two, not three.** Both are permitted everywhere Sentrello sells — the US
 * under GAAP, and the UK, the EU and Canada under IAS 2. LIFO is permitted in
 * the US and prohibited under IAS 2, so a business that chose it and later sold
 * into Canada or the EU would have books it could not use. Offering it would be
 * building a trap.
 */

export const COST_BASES = ["fifo", "average"] as const;
export type CostBasis = (typeof COST_BASES)[number];

export const isCostBasis = (value: unknown): value is CostBasis =>
  typeof value === "string" &&
  (COST_BASES as readonly string[]).includes(value);

/** A layer, as the arithmetic below needs it. */
interface Layer {
  id: string;
  remaining: number;
  unitCostCents: number;
}

/**
 * A delivery, as a layer.
 *
 * At the variant's standing cost, which is what the business says the thing
 * costs it and the only figure available at the point stock is counted in by
 * hand. A purchase order carrying its own prices would set it per receipt; that
 * is what this row exists to make possible later without moving anything.
 */
export async function openLayer(args: {
  orgId: string;
  variantId: string;
  quantity: number;
  unitCostCents: number;
  reference?: string;
  /** A transaction the caller has open, so the layer lives or dies with it. */
  tx?: LedgerTx;
}): Promise<void> {
  if (args.quantity <= 0 || args.unitCostCents <= 0) return;
  await (args.tx ?? db).insert(shopStockLayers).values({
    organizationId: args.orgId,
    variantId: args.variantId,
    quantity: args.quantity,
    remaining: args.quantity,
    unitCostCents: args.unitCostCents,
    reference: args.reference ?? null,
  });
}

async function openLayers(
  orgId: string,
  variantId: string,
  /*
   * Read on the caller's connection when there is one. A second call in the
   * same transaction has to see the first call's draw-down, or two lines of
   * the same variant are both charged the oldest layer.
   */
  tx?: LedgerTx,
): Promise<Layer[]> {
  return (tx ?? db)
    .select({
      id: shopStockLayers.id,
      remaining: shopStockLayers.remaining,
      unitCostCents: shopStockLayers.unitCostCents,
    })
    .from(shopStockLayers)
    .where(
      and(
        eq(shopStockLayers.organizationId, orgId),
        eq(shopStockLayers.variantId, variantId),
        gt(shopStockLayers.remaining, 0),
      ),
    )
    .orderBy(asc(shopStockLayers.receivedAt));
}

/**
 * Take `quantity` off the layers and say what it was worth.
 *
 * The layers are reduced either way. Which ones, and at what price, is the
 * difference between the two bases:
 *
 * - **FIFO** walks the oldest first and charges each one's own cost.
 * - **Average** charges every unit the same — the value of all open layers over
 *   the quantity in them — and then reduces the layers oldest-first anyway,
 *   because *which* rows are drawn down does not change a figure that was
 *   computed across all of them, and keeping one order means the history reads
 *   the same on both settings.
 *
 * More going out than the layers hold is not an error: a business can sell
 * something it never counted in. What is covered is charged from the layers and
 * the rest falls back to the variant's standing cost, which is the best
 * available answer and better than pretending the goods were free.
 */
export async function consumeLayers(args: {
  orgId: string;
  variantId: string;
  quantity: number;
  basis: CostBasis;
  fallbackUnitCents: number;
  /**
   * A transaction the caller has open.
   *
   * Drawing layers down is half of a movement; the ledger entry for what it
   * was worth is the other half, and the two have to commit together or the
   * stock is valued in one place and not the other.
   */
  tx?: LedgerTx;
}): Promise<number> {
  if (args.quantity <= 0) return 0;
  const layers = await openLayers(args.orgId, args.variantId, args.tx);

  const held = layers.reduce((n, l) => n + l.remaining, 0);
  const value = layers.reduce((n, l) => n + l.remaining * l.unitCostCents, 0);
  // Rounded per unit rather than per line: the same unit must cost the same
  // whether it is sold alone or with four others, or two sales of one differ
  // from one sale of two and the inventory account never lands on zero.
  const averageUnit = held > 0 ? Math.round(value / held) : 0;

  let left = args.quantity;
  let cents = 0;

  for (const layer of layers) {
    if (left <= 0) break;
    const taken = Math.min(left, layer.remaining);
    cents +=
      taken * (args.basis === "average" ? averageUnit : layer.unitCostCents);
    left -= taken;
    await (args.tx ?? db)
      .update(shopStockLayers)
      .set({ remaining: sql`${shopStockLayers.remaining} - ${taken}` })
      .where(eq(shopStockLayers.id, layer.id));
  }

  // Whatever the layers could not cover.
  cents += left * args.fallbackUnitCents;
  return cents;
}

/**
 * What one of these is worth right now, for stock going back on the shelf.
 *
 * A return has to be valued at something, and the cost of the sale it undoes is
 * not recoverable — nothing records which layer a particular item came off.
 * The current basis is the honest answer: it is what the business would say the
 * next one is worth, and it keeps inventory and cost of sales moving by the
 * same figure in both directions.
 */
export async function unitCost(args: {
  orgId: string;
  variantId: string;
  basis: CostBasis;
  fallbackUnitCents: number;
}): Promise<number> {
  const layers = await openLayers(args.orgId, args.variantId);
  if (layers.length === 0) return args.fallbackUnitCents;

  if (args.basis === "average") {
    const held = layers.reduce((n, l) => n + l.remaining, 0);
    const value = layers.reduce((n, l) => n + l.remaining * l.unitCostCents, 0);
    return held > 0 ? Math.round(value / held) : args.fallbackUnitCents;
  }
  // FIFO: the next one out is the oldest one in.
  return layers[0]?.unitCostCents ?? args.fallbackUnitCents;
}

/** The variant behind a stock row, and what the business says it costs. */
export async function variantsOfStock(
  stockIds: string[],
): Promise<Map<string, { variantId: string; costCents: number }>> {
  if (stockIds.length === 0) return new Map();
  const rows = await db
    .select({
      id: shopStock.id,
      variantId: shopStock.variantId,
      cost: shopVariants.costCents,
    })
    .from(shopStock)
    .innerJoin(shopVariants, eq(shopVariants.id, shopStock.variantId))
    .where(inArray(shopStock.id, stockIds));
  return new Map(
    rows.map((r) => [r.id, { variantId: r.variantId, costCents: r.cost ?? 0 }]),
  );
}
