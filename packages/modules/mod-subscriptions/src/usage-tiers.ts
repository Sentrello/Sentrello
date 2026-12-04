import { MoneyError } from "@sentrello/db/money";

/**
 * A usage charge's tiers, and what a period of readings comes to.
 *
 * Pure, and the only place this arithmetic lives. The rest of metered billing is
 * plumbing — recording a reading, finding a window, putting a line on an invoice
 * — and this is the part that decides what somebody is charged.
 *
 * **A tier's limit counts blocks, not units.** This is the correction that
 * prompted the file: *blocks of 10, up to 100* is a thousand units at that
 * price, not a hundred. Read as units it under-charges every tier whose block is
 * bigger than one and then spills the rest into a dearer tier, which is a wrong
 * invoice that adds up.
 *
 * **One charge can price several meters together**, and for the peak measure it
 * has to: "up to 100 of bandwidth *and* up to 500 members, £5 a month" is one
 * tier with two limits and one price, and it cannot be written as two meters
 * priced separately — that bills £10 for a business inside both.
 */

/** One meter's block pricing inside a tier, for a charge that counts usage. */
export interface TierBlock {
  meterId: string;
  /** How many units one block is. A part-used block is a whole block. */
  blockSize: number;
  /**
   * How many blocks of that size this tier covers. Null is no limit, which is
   * the usual answer on the last tier.
   */
  blocks: number | null;
  blockCents: number;
}

/** One meter's ceiling inside a tier, for a charge that measures a peak. */
export interface TierLimit {
  meterId: string;
  /** The highest reading this tier covers. Null is no limit. */
  max: number | null;
}

/**
 * One rung.
 *
 * A counting charge uses `blocks`; a peak charge uses `limits` and the tier's own
 * `blockCents` as a flat amount for the period. Both shapes in one type because
 * they are one ordered list either way, and a tier that carried both would be a
 * charge that could not say what it was.
 */
export interface UsageTier {
  blocks?: TierBlock[];
  limits?: TierLimit[];
  /** The flat amount for a peak tier. Ignored by a counting charge. */
  blockCents?: number;
}

export interface UsageCharging {
  /**
   * total — what they used, summed and put through the blocks.
   * peak — the most they had at once, charged the flat amount of the tier it
   *   lands in.
   * cost — what it cost, taken from the readings themselves, for a service
   *   resold at a price that is not ours to work out.
   */
  measure: "total" | "peak" | "cost";
  /**
   * each_tier prices each tier's own blocks — graduated. top_tier prices
   * everything at the rate of the tier the quantity reaches — volume.
   *
   * Only meaningful for `total`: a peak lands in one tier and is charged that
   * tier's flat amount, and a cost charge has no tiers at all.
   */
  pricing: "each_tier" | "top_tier";
  /** Cheapest first. */
  tiers: UsageTier[];
}

/** One line of the working, kept so a figure can be explained a year later. */
export interface TierWorking {
  /** 1-based, as a person counts tiers. */
  tier: number;
  meterId: string;
  /** How many units were priced in this tier. */
  quantity: number;
  blockSize: number;
  blocks: number;
  blockCents: number;
  amountCents: number;
}

export interface ChargedUsage {
  /** Per meter, what was measured: the sum, or the peak. */
  quantities: Record<string, number>;
  amountCents: number;
  workings: TierWorking[];
}

/**
 * A tier table has to be readable in one direction, and cover everything.
 *
 * Checked rather than trusted, because it arrives from a route and a table
 * somebody typed a limit backwards into is a wrong invoice rather than an error.
 */
export function checkCharging(charging: UsageCharging): void {
  const { measure, tiers } = charging;
  if (measure === "cost") {
    if (tiers.length > 0) {
      throw new MoneyError(
        "a charge priced from its readings has no tiers — the price arrives with the usage",
      );
    }
    return;
  }
  if (tiers.length === 0) {
    throw new MoneyError("a metered charge needs at least one tier");
  }

  for (const [i, tier] of tiers.entries()) {
    const at = `tier ${i + 1}`;
    const last = i === tiers.length - 1;

    if (measure === "peak") {
      const limits = tier.limits ?? [];
      if (limits.length === 0) {
        throw new MoneyError(`${at}: a peak tier needs at least one limit`);
      }
      if (
        !Number.isInteger(tier.blockCents ?? Number.NaN) ||
        (tier.blockCents ?? -1) < 0
      ) {
        throw new MoneyError(
          `${at}: a peak tier is charged one amount for the period, in whole cents`,
        );
      }
      for (const limit of limits) {
        if (
          limit.max !== null &&
          (!Number.isInteger(limit.max) || limit.max < 1)
        ) {
          throw new MoneyError(`${at}: a limit must be a whole number above 0`);
        }
      }
      /*
       * The last tier has to catch everything above the others, or a peak past
       * the end has no price at all — and the honest answer to that is a
       * refusal rather than charging for the part that fits.
       */
      if (last && limits.some((limit) => limit.max !== null)) {
        throw new MoneyError(
          `${at} is the last one and still has a ceiling, so a peak above it has no price — leave its limits open`,
        );
      }
      continue;
    }

    const blocks = tier.blocks ?? [];
    if (blocks.length === 0) {
      throw new MoneyError(`${at}: a tier needs at least one meter priced`);
    }
    for (const block of blocks) {
      if (!Number.isInteger(block.blockCents) || block.blockCents < 0) {
        throw new MoneyError(`${at}: a price must be a whole number of cents`);
      }
      if (!Number.isInteger(block.blockSize) || block.blockSize < 1) {
        throw new MoneyError(`${at}: a block must be at least one unit`);
      }
      if (
        block.blocks !== null &&
        (!Number.isInteger(block.blocks) || block.blocks < 1)
      ) {
        throw new MoneyError(
          `${at}: a tier covers at least one block, or no limit at all`,
        );
      }
      if (last && block.blocks !== null) {
        throw new MoneyError(
          `${at} is the last one and still stops after ${block.blocks} block(s), so usage above it has no price — give it no limit`,
        );
      }
    }
  }

  /*
   * Every meter named anywhere has to be priced on the last tier, or usage of
   * it past the tiers that do name it falls off the end. A table that prices
   * minutes in both tiers and data only in the first is the shape this catches.
   */
  if (measure === "total") {
    const everywhere = new Set(
      tiers.flatMap((tier) => (tier.blocks ?? []).map((b) => b.meterId)),
    );
    const onLast = new Set(
      (tiers[tiers.length - 1]?.blocks ?? []).map((b) => b.meterId),
    );
    for (const meterId of everywhere) {
      if (!onLast.has(meterId)) {
        throw new MoneyError(
          "every meter priced here has to be priced on the last tier too, or usage of it above the tiers that name it has no price",
        );
      }
    }
  }
}

/** Blocks needed for a quantity: a part-used block is a whole block. */
const blocksFor = (quantity: number, blockSize: number) =>
  Math.ceil(quantity / blockSize);

/**
 * What a period comes to, per meter and in total.
 *
 * `readings` is every reading in the window, by meter, in the order they were
 * taken — summed for `total`, maxed for `peak`.
 */
export function priceCharge(
  charging: UsageCharging,
  readings: Record<string, number[]>,
): ChargedUsage {
  checkCharging(charging);

  const quantities: Record<string, number> = {};
  for (const [meterId, taken] of Object.entries(readings)) {
    for (const [i, quantity] of taken.entries()) {
      if (!Number.isInteger(quantity) || quantity < 0) {
        throw new MoneyError(
          `reading ${i + 1}: a reading must be a whole number of units, and not negative`,
        );
      }
    }
    quantities[meterId] =
      charging.measure === "peak"
        ? taken.reduce((most, q) => Math.max(most, q), 0)
        : taken.reduce((sum, q) => sum + q, 0);
  }

  const anything = Object.values(quantities).some((q) => q > 0);
  if (!anything) return { quantities, amountCents: 0, workings: [] };

  if (charging.measure === "peak") return peak(charging, quantities);
  return counted(charging, quantities);
}

/**
 * A peak lands in one tier, and the tier is reached only when every one of its
 * limits is satisfied.
 *
 * That "every" is the whole reason a charge can hold several meters: *up to 100
 * of bandwidth and up to 500 members, £5* is one arrangement, and a business
 * inside both pays five pounds rather than five for each.
 */
function peak(
  charging: UsageCharging,
  quantities: Record<string, number>,
): ChargedUsage {
  const index = charging.tiers.findIndex((tier) =>
    (tier.limits ?? []).every((limit) => {
      if (limit.max === null) return true;
      return (quantities[limit.meterId] ?? 0) <= limit.max;
    }),
  );
  const tier = charging.tiers[index];
  // Unreachable while the last tier's limits are open, which `checkCharging`
  // insists on. Stated rather than trusted: the alternative to a throw is a
  // charge of nought on a customer who used something.
  if (!tier) {
    throw new MoneyError(
      "this peak falls above every tier, which should be impossible",
    );
  }
  const amountCents = tier.blockCents ?? 0;
  return {
    quantities,
    amountCents,
    workings: (tier.limits ?? [])
      .map((limit) => ({
        tier: index + 1,
        meterId: limit.meterId,
        quantity: quantities[limit.meterId] ?? 0,
        blockSize: 0,
        blocks: 0,
        blockCents: amountCents,
        // The amount belongs to the tier, not to each meter in it: spreading it
        // would make a two-meter charge look like two charges.
        amountCents: 0,
      }))
      .map((working, i) => (i === 0 ? { ...working, amountCents } : working)),
  };
}

/** Each meter is priced through its own blocks, tier by tier. */
function counted(
  charging: UsageCharging,
  quantities: Record<string, number>,
): ChargedUsage {
  const workings: TierWorking[] = [];
  let amountCents = 0;

  for (const [meterId, quantity] of Object.entries(quantities)) {
    if (quantity === 0) continue;

    /*
     * Everything at the rate of the tier the quantity reaches.
     *
     * The cheaper-at-scale arrangement, and the one that surprises people when
     * it is written the other way: 7 units against tiers of 5 at £2 then £1
     * costs £7 here and £12 graduated. Which a charge means is stored on it and
     * never inferred — both tables look identical.
     */
    if (charging.pricing === "top_tier") {
      let ceiling = 0;
      let landed = charging.tiers.length - 1;
      for (const [i, tier] of charging.tiers.entries()) {
        const block = (tier.blocks ?? []).find((b) => b.meterId === meterId);
        if (!block) continue;
        if (block.blocks === null) {
          landed = i;
          break;
        }
        ceiling += block.blocks * block.blockSize;
        if (quantity <= ceiling) {
          landed = i;
          break;
        }
      }
      const block = (charging.tiers[landed]?.blocks ?? []).find(
        (b) => b.meterId === meterId,
      );
      if (!block) continue;
      const blocks = blocksFor(quantity, block.blockSize);
      const cents = blocks * block.blockCents;
      amountCents += cents;
      workings.push({
        tier: landed + 1,
        meterId,
        quantity,
        blockSize: block.blockSize,
        blocks,
        blockCents: block.blockCents,
        amountCents: cents,
      });
      continue;
    }

    /*
     * Graduated: each tier prices its own blocks, and a tier's capacity is its
     * block count times its block size — *blocks of 10, up to 100* is a
     * thousand units, not a hundred.
     *
     * Blocks are counted and rounded inside each tier. Rounding once at the end
     * would price the units that fall in the first tier at the second's rate.
     */
    let left = quantity;
    for (const [i, tier] of charging.tiers.entries()) {
      if (left <= 0) break;
      const block = (tier.blocks ?? []).find((b) => b.meterId === meterId);
      if (!block) continue;
      const capacity =
        block.blocks === null ? left : block.blocks * block.blockSize;
      const inTier = Math.min(left, capacity);
      left -= inTier;
      const blocks = blocksFor(inTier, block.blockSize);
      const cents = blocks * block.blockCents;
      amountCents += cents;
      workings.push({
        tier: i + 1,
        meterId,
        quantity: inTier,
        blockSize: block.blockSize,
        blocks,
        blockCents: block.blockCents,
        amountCents: cents,
      });
    }
  }

  return { quantities, amountCents, workings };
}
