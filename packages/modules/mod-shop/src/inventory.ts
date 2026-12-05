import { and, asc, db, eq, inArray, sql } from "@sentrello/db";
import {
  CORE_ACCOUNTS,
  ensureAccount,
  type LedgerTx,
  postJournalEntry,
} from "@sentrello/db/ledger";
import {
  type CostBasis,
  consumeLayers,
  isCostBasis,
  openLayer,
  unitCost,
  variantsOfStock,
} from "./cost-basis";
import type { Executor } from "./executor";
import { asTotal } from "./helpers";
import {
  shopAllocations,
  shopStock,
  shopStockLayers,
  shopStockMoves,
  shopWarehouses,
} from "./schema-inventory";
import { settingsFor } from "./settings";

/**
 * Stock, and where it is.
 *
 * The rule the whole file exists to keep: **two people buying the last one
 * cannot both win.** Every write that takes stock is a single conditional
 * UPDATE whose WHERE clause carries the condition — the database decides, and
 * the number of rows it changed says who won. A read followed by a write is
 * two people passing the same check before either of them wrote.
 *
 * What can be sold is `quantity - allocated`, summed across the locations that
 * are sellable. Keeping the two apart is the point: the shelf still holds five
 * after three are sold this morning, and only two of them may be promised to
 * anybody else.
 */

/**
 * What stock is worth, and the two entries that keep the books honest about it.
 *
 * Stock on a shelf is an asset until somebody buys it, and what it cost is an
 * expense of the sale that sold it — not of the week it arrived. Neither half
 * was posted at all: the chart of accounts has carried a Cost of Sales line
 * since the beginning and nothing ever wrote to it, so the demo traded for four
 * months and reported $98,750 of income against $272 of expenses. A 99.7%
 * margin, on a shop that buys everything it sells.
 *
 * **Valued at the variant's standing cost.** `costCents` is what the business
 * says the thing costs it, and it is the number already in the data model. Not
 * FIFO and not a weighted average of actual purchases: both need cost layers
 * per receipt, which is a different data model and a much larger change, and
 * neither is worth having before the simple version is right. A business whose
 * costs move sharply will want one later; the accounts will be closer to true
 * with this than they are with nothing.
 *
 * A variant with no cost posts nothing rather than posting zero. Zero is a
 * claim — that the thing was free — and a journal line saying so is worse than
 * a gap somebody can see in the margin.
 */
/** What this shop values stock at, defaulting to FIFO rather than guessing. */
async function basisFor(orgId: string): Promise<CostBasis> {
  const settings = await settingsFor(orgId);
  const chosen = (settings as { costBasis?: unknown }).costBasis;
  return isCostBasis(chosen) ? chosen : "fifo";
}

/**
 * One balanced entry for a stock movement, or nothing at all.
 *
 * Gated on the same setting as a sale: a shop told not to post to the ledger
 * must not post half of its story either.
 */
async function postStockValue(args: {
  orgId: string;
  /** Already valued, by whichever basis the shop has chosen. */
  cents: number;
  /** "in" for a delivery, "out" for a sale or a loss. */
  direction: "in" | "out";
  /**
   * What the other side of the entry is, when it is not the obvious one.
   *
   * Stock arriving is normally a supplier delivery and so a debt. A customer
   * bringing something back is stock arriving too, and booking it as a debt to
   * a supplier would invent money owed to somebody who was never involved —
   * the right other half is the cost of the sale that is being undone.
   */
  againstCostOfSales?: boolean;
  description: string;
  reference: string;
  /** The transaction the movement itself was written in. */
  tx?: LedgerTx;
}): Promise<void> {
  const settings = await settingsFor(args.orgId);
  if (!settings.postToLedger) return;
  if (args.cents <= 0) return;
  const cents = args.cents;

  const goingIn = args.direction === "in";
  const [inventory, other] = await Promise.all([
    ensureAccount(args.orgId, CORE_ACCOUNTS.inventory),
    ensureAccount(
      args.orgId,
      goingIn && !args.againstCostOfSales
        ? // Owed, but not billed yet: the supplier's bill, coded to this
          // account, is what moves it to Accounts Payable.
          CORE_ACCOUNTS.receivedNotBilled
        : CORE_ACCOUNTS.costOfSales,
    ),
  ]);

  await postJournalEntry(
    args.orgId,
    args.description,
    args.reference,
    [
      goingIn
        ? { accountId: inventory, debitCents: cents }
        : { accountId: other, debitCents: cents },
      goingIn
        ? { accountId: other, creditCents: cents }
        : { accountId: inventory, creditCents: cents },
    ],
    undefined,
    args.tx ? { tx: args.tx } : undefined,
  );
}

/** Stock coming back from a customer rather than in from a supplier. */
const RETURNED = new Set(["return", "returned", "refund"]);

/** Every shop has one place to begin with, whatever else it grows into. */
export async function defaultWarehouse(orgId: string): Promise<string> {
  const [existing] = await db
    .select({ id: shopWarehouses.id })
    .from(shopWarehouses)
    .where(eq(shopWarehouses.organizationId, orgId))
    .orderBy(asc(shopWarehouses.createdAt))
    .limit(1);
  if (existing) return existing.id;

  const [made] = await db
    .insert(shopWarehouses)
    .values({ organizationId: orgId, name: "Main", slug: "main" })
    .onConflictDoNothing()
    .returning({ id: shopWarehouses.id });
  if (made) return made.id;

  // Two requests created it at once; one of them lost and reads the winner.
  const [now] = await db
    .select({ id: shopWarehouses.id })
    .from(shopWarehouses)
    .where(eq(shopWarehouses.organizationId, orgId))
    .orderBy(asc(shopWarehouses.createdAt))
    .limit(1);
  if (!now) throw new Error("could not create a warehouse");
  return now.id;
}

/** The stock row for one variant in one place, created empty if it is new. */
export async function stockRow(
  orgId: string,
  variantId: string,
  warehouseId: string,
): Promise<string> {
  const [existing] = await db
    .select({ id: shopStock.id })
    .from(shopStock)
    .where(
      and(
        eq(shopStock.organizationId, orgId),
        eq(shopStock.variantId, variantId),
        eq(shopStock.warehouseId, warehouseId),
      ),
    )
    .limit(1);
  if (existing) return existing.id;

  const [made] = await db
    .insert(shopStock)
    .values({ organizationId: orgId, warehouseId, variantId })
    .onConflictDoNothing()
    .returning({ id: shopStock.id });
  if (made) return made.id;

  const [now] = await db
    .select({ id: shopStock.id })
    .from(shopStock)
    .where(
      and(
        eq(shopStock.organizationId, orgId),
        eq(shopStock.variantId, variantId),
        eq(shopStock.warehouseId, warehouseId),
      ),
    )
    .limit(1);
  if (!now) throw new Error("could not create a stock row");
  return now.id;
}

export interface Availability {
  /**
   * Whether anybody has ever said how many there are.
   *
   * No stock row anywhere is not the same as a row saying zero. A variant
   * nobody has counted is unlimited — which is what a `null` quantity on the
   * old column meant, and dropping that distinction would have turned every
   * uncounted product in every existing shop into "sold out".
   */
  tracked: boolean;
  /** On the shelf, everywhere that sells. */
  onHand: number;
  /** Spoken for by orders that have not gone out. */
  allocated: number;
  /** What may still be promised to somebody: on hand less allocated. */
  available: number;
}

/**
 * What is available to sell, across every location that sells.
 *
 * A location marked not sellable is left out entirely — goods in for repair, a
 * consignment that is not ours to sell — which is the distinction a single
 * number on the variant could never make.
 */
export async function freeToSell(variantId: string): Promise<Availability> {
  const [row] = await db
    .select({
      places: sql<number>`count(*)::int`,
      onHand:
        sql<number>`coalesce(sum(${shopStock.quantity}), 0)::bigint`.mapWith(
          asTotal,
        ),
      allocated:
        sql<number>`coalesce(sum(${shopStock.allocated}), 0)::bigint`.mapWith(
          asTotal,
        ),
    })
    .from(shopStock)
    .innerJoin(shopWarehouses, eq(shopWarehouses.id, shopStock.warehouseId))
    .where(
      and(
        eq(shopStock.variantId, variantId),
        eq(shopWarehouses.sellable, true),
      ),
    );

  const onHand = row?.onHand ?? 0;
  const allocated = row?.allocated ?? 0;
  return {
    tracked: (row?.places ?? 0) > 0,
    onHand,
    allocated,
    available: onHand - allocated,
  };
}

/** The same question for a page of variants, in one query. */
export async function freeToSellFor(
  variantIds: string[],
  /** Whoever is doing the talking — see `Executor`. */
  on: Executor = db,
): Promise<Map<string, Availability>> {
  const out = new Map<string, Availability>();
  if (variantIds.length === 0) return out;

  const rows = await on
    .select({
      variantId: shopStock.variantId,
      onHand:
        sql<number>`coalesce(sum(${shopStock.quantity}), 0)::bigint`.mapWith(
          asTotal,
        ),
      allocated:
        sql<number>`coalesce(sum(${shopStock.allocated}), 0)::bigint`.mapWith(
          asTotal,
        ),
    })
    .from(shopStock)
    .innerJoin(shopWarehouses, eq(shopWarehouses.id, shopStock.warehouseId))
    .where(
      and(
        inArray(shopStock.variantId, variantIds),
        eq(shopWarehouses.sellable, true),
      ),
    )
    .groupBy(shopStock.variantId);

  for (const row of rows) {
    out.set(row.variantId, {
      // A row exists, so somebody has counted this one.
      tracked: true,
      onHand: row.onHand,
      allocated: row.allocated,
      available: row.onHand - row.allocated,
    });
  }
  return out;
}

/**
 * Commits stock to an order, or refuses.
 *
 * Allocated rather than removed. The goods are still on the shelf until
 * somebody packs them — a business counting stock this afternoon should find
 * what is actually there — so an order takes a claim on them and the count
 * moves when the parcel does.
 *
 * Fills from the locations that have it, in creation order, so a shop with one
 * place behaves exactly as it always has and a shop with three empties the
 * oldest first. Every step is conditional on the row still holding what it
 * held when it was read.
 */
export async function allocate(
  orgId: string,
  orderLineId: string,
  variantId: string,
  quantity: number,
  /**
   * `allowNegative` is for a backorder: the business has said it will make
   * more, so the order is accepted and the claim recorded even though the
   * shelf cannot cover it. Recording it is the point — a commitment that
   * exists nowhere is one nobody packs.
   */
  options: { allowNegative?: boolean } = {},
  /** Whoever is doing the talking — see `Executor`. */
  on: Executor = db,
): Promise<boolean> {
  if (quantity <= 0) return true;

  const rows = await on
    .select({
      id: shopStock.id,
      quantity: shopStock.quantity,
      allocated: shopStock.allocated,
    })
    .from(shopStock)
    .innerJoin(shopWarehouses, eq(shopWarehouses.id, shopStock.warehouseId))
    .where(
      and(
        eq(shopStock.variantId, variantId),
        eq(shopWarehouses.sellable, true),
      ),
    )
    .orderBy(asc(shopWarehouses.createdAt));

  /*
   * A fast path, and nothing more. The loop below reaches the same answer on
   * its own — it releases what it managed to claim and returns false — so no
   * test can tell whether this line is here. What it saves is the writing and
   * unwriting, on the request every sold-out storefront page makes.
   */
  // Nobody has counted this one, so there is nothing to take from and nothing
  // to refuse. The same meaning the old null quantity had.
  if (rows.length === 0) return true;

  if (options.allowNegative) {
    const first = rows[0];
    if (!first) return true;
    await on
      .update(shopStock)
      .set({
        allocated: sql`${shopStock.allocated} + ${quantity}`,
        updatedAt: new Date(),
      })
      .where(eq(shopStock.id, first.id));
    await on.insert(shopAllocations).values({
      organizationId: orgId,
      orderLineId,
      stockId: first.id,
      quantity,
    });
    return true;
  }

  /*
   * Claiming, and trying again if somebody else moved the row first.
   *
   * The write below is a compare-and-set: the row must still hold what it held
   * when it was read, so two orders for the last one cannot both win. That is
   * right and it is not enough on its own — an attempt that loses the race has
   * not discovered that the shelf is empty, only that somebody else wrote to
   * the row a moment sooner.
   *
   * It used to give up there, and the buyer was told "there are not enough
   * left". Four people buying one thing each out of forty in stock, and three
   * of them refused: the busier the shop, the more sales it turns away, which
   * is the worst possible shape for this failure to have. Found by four
   * checkouts in the same tick, which is a quiet Tuesday for anyone real.
   *
   * So it re-reads and tries again. A bounded number of times, because a loop
   * that never gives up is a request that never answers, and the count is
   * generous: losing five in a row means genuine contention on one row, where
   * failing honestly is the right answer.
   */
  for (let attempt = 0; attempt < 5; attempt++) {
    // A fresh read each time round. Retrying against the values that already
    // lost is retrying the same losing bet.
    const current =
      attempt === 0
        ? rows
        : await on
            .select({
              id: shopStock.id,
              quantity: shopStock.quantity,
              allocated: shopStock.allocated,
            })
            .from(shopStock)
            .innerJoin(
              shopWarehouses,
              eq(shopWarehouses.id, shopStock.warehouseId),
            )
            .where(
              and(
                eq(shopStock.variantId, variantId),
                eq(shopWarehouses.sellable, true),
              ),
            )
            .orderBy(asc(shopWarehouses.createdAt));

    const free = current.reduce(
      (sum, r) => sum + Math.max(0, r.quantity - r.allocated),
      0,
    );
    // This one is the real answer: the shelf cannot cover it, and no amount of
    // trying again will change that.
    if (free < quantity) return false;

    let left = quantity;
    for (const row of current) {
      if (left === 0) break;
      const spare = Math.max(0, row.quantity - row.allocated);
      if (spare === 0) continue;
      const take = Math.min(spare, left);

      const claimed = await on
        .update(shopStock)
        .set({ allocated: row.allocated + take, updatedAt: new Date() })
        .where(
          and(
            eq(shopStock.id, row.id),
            // The guard: the row must still hold what it held when it was read.
            eq(shopStock.allocated, row.allocated),
            eq(shopStock.quantity, row.quantity),
          ),
        )
        .returning({ id: shopStock.id });
      if (claimed.length === 0) continue;

      await on.insert(shopAllocations).values({
        organizationId: orgId,
        orderLineId,
        stockId: row.id,
        quantity: take,
      });
      left -= take;
    }

    if (left === 0) return true;

    /*
     * Somebody else wrote to the rows between the read and the write. Give back
     * whatever this attempt managed to claim — half an order holding stock
     * nobody will ever ship is worse than none — and go round again.
     */
    await release(orderLineId, on);
  }

  return false;
}

/** Gives back everything an order line was holding. */
export async function release(
  orderLineId: string,
  on: Executor = db,
): Promise<void> {
  const rows = await on
    .select()
    .from(shopAllocations)
    .where(eq(shopAllocations.orderLineId, orderLineId));

  for (const row of rows) {
    await on
      .update(shopStock)
      .set({
        allocated: sql`greatest(0, ${shopStock.allocated} - ${row.quantity})`,
        updatedAt: new Date(),
      })
      .where(eq(shopStock.id, row.stockId));
  }
  await on
    .delete(shopAllocations)
    .where(eq(shopAllocations.orderLineId, orderLineId));
}

/**
 * The parcel is packed: what was claimed actually leaves.
 *
 * This is where the count changes. Until now the goods were on the shelf and
 * spoken for; now they are gone, and the movement is written down so the
 * Inventory module can explain the count rather than only report it.
 */
export async function shipAllocated(
  orgId: string,
  orderLineId: string,
  reference?: string,
): Promise<void> {
  const rows = await db
    .select()
    .from(shopAllocations)
    .where(eq(shopAllocations.orderLineId, orderLineId));

  if (rows.length === 0) {
    await db
      .delete(shopAllocations)
      .where(eq(shopAllocations.orderLineId, orderLineId));
    return;
  }

  // Read before the transaction opens; neither answer depends on what it writes.
  const basis = await basisFor(orgId);
  const variants = await variantsOfStock(rows.map((r) => r.stockId));

  /*
   * The goods leaving, and what they cost, in one commit.
   *
   * This wrote the count down, drew the layers off, posted the cost and then
   * dropped the claim — four commits, in that order. The posting is the one
   * that throws: a closed accounting period refuses it, and then the stock
   * had gone, the layers were spent, the claim was released and Cost of Sales
   * had never heard of the shipment. Nothing comes back for it either — the
   * allocations it would be found by are the rows just deleted — so inventory
   * stayed overstated by the cost of the parcel, permanently.
   *
   * Every write here is local, which is why one transaction is the answer
   * rather than a guard: no provider is asked and no mail is sent between the
   * first write and the last.
   *
   * One entry per order line rather than one per order, which is noisier in
   * the journal and is the honest boundary: a line ships when it ships, and a
   * part-shipped order has genuinely only cost the business what went out.
   */
  await db.transaction(async (tx) => {
    let cents = 0;
    for (const row of rows) {
      await tx
        .update(shopStock)
        .set({
          quantity: sql`${shopStock.quantity} - ${row.quantity}`,
          allocated: sql`greatest(0, ${shopStock.allocated} - ${row.quantity})`,
          updatedAt: new Date(),
        })
        .where(eq(shopStock.id, row.stockId));

      await tx.insert(shopStockMoves).values({
        organizationId: orgId,
        stockId: row.stockId,
        delta: -row.quantity,
        reason: "fulfilment",
        reference: reference ?? orderLineId,
      });

      const variant = variants.get(row.stockId);
      if (!variant) continue;
      cents += await consumeLayers({
        orgId,
        variantId: variant.variantId,
        quantity: row.quantity,
        basis,
        fallbackUnitCents: variant.costCents,
        tx,
      });
    }

    await postStockValue({
      orgId,
      cents,
      direction: "out",
      description: `Cost of ${reference ?? orderLineId}`,
      reference: `shop-cost:${orderLineId}`,
      tx,
    });

    await tx
      .delete(shopAllocations)
      .where(eq(shopAllocations.orderLineId, orderLineId));
  });
}

/**
 * Stock on the shelf that the books were never told the worth of.
 *
 * A count with no cost behind it opens no layer and posts nothing, which is
 * right: zero is a claim that the goods were free. But the cost usually comes
 * second — a product made with fifty in stock, its cost typed in afterwards —
 * and nothing then valued the fifty. The sale charged them at the standing cost
 * anyway, so Inventory was credited for goods it had never been debited for and
 * went negative by every sale.
 *
 * So when a variant gains a cost, whatever it holds beyond its layers is valued
 * at it, the way a delivery is. Asked of the layers as they stand, so running it
 * twice values nothing the second time.
 */
export async function valueUncostedStock(
  orgId: string,
  variantId: string,
  unitCostCents: number,
): Promise<void> {
  if (unitCostCents <= 0) return;
  await db.transaction(async (tx) => {
    const [held] = await tx
      .select({ n: sql<number>`coalesce(sum(${shopStock.quantity}), 0)::int` })
      .from(shopStock)
      .where(
        and(
          eq(shopStock.organizationId, orgId),
          eq(shopStock.variantId, variantId),
        ),
      );
    const [layered] = await tx
      .select({
        n: sql<number>`coalesce(sum(${shopStockLayers.remaining}), 0)::int`,
      })
      .from(shopStockLayers)
      .where(
        and(
          eq(shopStockLayers.organizationId, orgId),
          eq(shopStockLayers.variantId, variantId),
        ),
      );
    const uncosted = (held?.n ?? 0) - (layered?.n ?? 0);
    if (uncosted <= 0) return;

    const [layer] = await tx
      .insert(shopStockLayers)
      .values({
        organizationId: orgId,
        variantId,
        quantity: uncosted,
        remaining: uncosted,
        unitCostCents,
        reference: "valued when its cost was set",
      })
      .returning({ id: shopStockLayers.id });
    await postStockValue({
      orgId,
      cents: uncosted * unitCostCents,
      direction: "in",
      description: "Stock valued when its cost was set",
      reference: `shop-stock-valued:${layer?.id ?? variantId}`,
      tx,
    });
  });
}

/**
 * Setting a count by hand — a stocktake, a delivery, a breakage.
 *
 * Recorded as the difference rather than the new number, because the history
 * is what the Inventory module needs and a number that replaced another number
 * explains nothing.
 */
/**
 * A shelf row removed, and everything keyed to it removed with it.
 *
 * Allocations and movements hang from the stock row's id and from nothing
 * else, so deleting stock on its own leaves them pointing at a row that is
 * gone — invisible rather than wrong, because every screen that reads them
 * joins back through the stock row. Both routes that can remove stock — a
 * warehouse going, and a product going — go through here, so neither can
 * strand them again.
 */
export async function removeStock(stockIds: string[]): Promise<void> {
  if (stockIds.length === 0) return;
  await db
    .delete(shopAllocations)
    .where(inArray(shopAllocations.stockId, stockIds));
  await db
    .delete(shopStockMoves)
    .where(inArray(shopStockMoves.stockId, stockIds));
  await db.delete(shopStock).where(inArray(shopStock.id, stockIds));
}

/**
 * What a product's variants still hold, and where.
 *
 * Returns every stock row for the variants given, so a caller can refuse while
 * any of them is non-zero before removing anything.
 */
export async function stockHeldBy(
  variantIds: string[],
): Promise<{ id: string; quantity: number }[]> {
  if (variantIds.length === 0) return [];
  return db
    .select({ id: shopStock.id, quantity: shopStock.quantity })
    .from(shopStock)
    .where(inArray(shopStock.variantId, variantIds));
}

/**
 * The cost layers behind a variant, which is where its value in the books
 * comes from. They follow the variant, not the warehouse.
 */
export async function removeCostLayers(variantIds: string[]): Promise<void> {
  if (variantIds.length === 0) return;
  await db
    .delete(shopStockLayers)
    .where(inArray(shopStockLayers.variantId, variantIds));
}

export async function setStock(args: {
  orgId: string;
  variantId: string;
  warehouseId: string;
  quantity: number;
  reason?: string;
  note?: string;
}): Promise<void> {
  const id = await stockRow(args.orgId, args.variantId, args.warehouseId);

  /*
   * A delivery is an asset arriving and a debt to the supplier. Anything that
   * takes stock off the shelf without selling it — a breakage, a stocktake
   * that came up short — is a cost, and lands where a sale's cost lands: stock
   * the business paid for and will not be paid for.
   *
   * Referenced by the movement row rather than by the clock. A reference exists
   * so the same event cannot post twice; one built from `Date.now()` is unique
   * every time it runs, which is the opposite of what that is for.
   */
  const returned = RETURNED.has((args.reason ?? "").toLowerCase());
  const basis = await basisFor(args.orgId);
  const variants = await variantsOfStock([id]);
  const standing = variants.get(id)?.costCents ?? 0;

  /*
   * Arriving stock opens a layer, and a return opens one too — at what the
   * business would say the next one is worth, because nothing records which
   * layer a particular item came off and the cost of the sale it undoes is
   * not recoverable. Valuing it at the current basis keeps inventory and cost
   * of sales moving by the same figure in both directions.
   *
   * Asked before the transaction opens, because it is a question about the
   * layers as they stand and nothing has been written yet — and asked of any
   * return, because whether this one adds stock is only known under the lock.
   */
  const returnUnit = returned
    ? await unitCost({
        orgId: args.orgId,
        variantId: args.variantId,
        basis,
        fallbackUnitCents: standing,
      })
    : standing;

  /*
   * The count, the movement, the layers and the entry, or none of them.
   *
   * These were four commits with the posting last, so a refusal there — a
   * closed accounting period is the everyday one — left the shelf count
   * changed, a movement row saying so, layers opened or spent, and the ledger
   * told nothing. Setting a count by hand is a one-shot action with no re-run
   * behind it, so that gap never closed: Inventory and the books disagreed
   * from then on. Every write is local, so one transaction settles it and no
   * guard is needed, because no half-state exists to recover from.
   */
  await db.transaction(async (tx) => {
    /*
     * The count it replaces, read under a lock on the row.
     *
     * Read before the transaction, a sale or a second stocktake landing in
     * between was written over and the movement recorded the difference from
     * a number that was no longer on the shelf — the history and the count
     * disagreeing by exactly the sale, for good.
     */
    const [row] = await tx
      .select({ quantity: shopStock.quantity })
      .from(shopStock)
      .where(
        and(eq(shopStock.id, id), eq(shopStock.organizationId, args.orgId)),
      )
      .for("update");
    const delta = args.quantity - (row?.quantity ?? 0);
    if (delta === 0) return;
    const moved = Math.abs(delta);
    const unit = delta > 0 && returned ? returnUnit : standing;

    await tx
      .update(shopStock)
      .set({ quantity: args.quantity, updatedAt: new Date() })
      .where(eq(shopStock.id, id));

    const [move] = await tx
      .insert(shopStockMoves)
      .values({
        organizationId: args.orgId,
        stockId: id,
        delta,
        reason: args.reason ?? "correction",
        note: args.note ?? null,
      })
      .returning({ id: shopStockMoves.id });

    let cents: number;
    if (delta > 0) {
      cents = moved * unit;
      await openLayer({
        orgId: args.orgId,
        variantId: args.variantId,
        quantity: moved,
        unitCostCents: unit,
        reference: move?.id,
        tx,
      });
    } else {
      cents = await consumeLayers({
        orgId: args.orgId,
        variantId: args.variantId,
        quantity: moved,
        basis,
        fallbackUnitCents: standing,
        tx,
      });
    }

    await postStockValue({
      orgId: args.orgId,
      cents,
      direction: delta > 0 ? "in" : "out",
      againstCostOfSales: returned,
      description:
        delta > 0
          ? `${returned ? "Stock returned" : "Stock received"}${args.note ? ` — ${args.note}` : ""}`
          : `Stock written off${args.note ? ` — ${args.note}` : ""}`,
      reference: `shop-stock:${move?.id ?? id}`,
      tx,
    });
  });
}
