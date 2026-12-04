import { expect, test } from "bun:test";
import { MoneyError } from "@sentrello/db/money";
import { type UsageCharging, checkCharging, priceCharge } from "./usage-tiers";

/**
 * The arithmetic that decides what a metered customer pays, against the model
 * it is meant to match exactly.
 *
 * Every number below is worked by hand from the reference arrangement, because
 * the failure this file exists for is the one that adds up: a tier read as units
 * when it counts blocks under-charges every tier whose block is bigger than one
 * and spills the rest into a dearer tier. The invoice balances, the ledger
 * balances, and the figure is somebody else's money.
 */

const MINUTES = "minutes";
const DATA = "data";

/** Blocks of 10 at £1, for the first 100 blocks; then blocks of 10 at 50p. */
const phone: UsageCharging = {
  measure: "total",
  pricing: "each_tier",
  tiers: [
    {
      blocks: [
        { meterId: MINUTES, blockSize: 10, blocks: 100, blockCents: 100 },
      ],
    },
    {
      blocks: [
        { meterId: MINUTES, blockSize: 10, blocks: null, blockCents: 50 },
      ],
    },
  ],
};

/**
 * A tier's limit counts blocks, and that is the whole correction.
 *
 * *Blocks of 10, up to 100 blocks* is a thousand minutes at the first price. Read
 * as a hundred units, the first tier would hold ten blocks and nine hundred
 * minutes would spill into the cheaper one — an under-charge of £45 on a
 * thousand-minute month, on an invoice that adds up.
 */
test("a tier's limit counts blocks of its own size, not units", () => {
  // Exactly the first tier's capacity: 100 blocks of 10 at £1 each.
  const full = priceCharge(phone, { [MINUTES]: [1_000] });
  expect(full.amountCents).toBe(10_000);
  expect(full.workings).toHaveLength(1);
  expect(full.workings[0]?.blocks).toBe(100);

  // One minute more: a whole block of the second tier.
  const over = priceCharge(phone, { [MINUTES]: [1_001] });
  expect(over.amountCents).toBe(10_050);
  expect(over.workings).toHaveLength(2);
  expect(over.workings[1]?.blocks).toBe(1);
});

/** A part-used block is a whole block, inside each tier. */
test("a part-used block is a whole block, counted per tier", () => {
  // 5 minutes is one block of ten.
  expect(priceCharge(phone, { [MINUTES]: [5] }).amountCents).toBe(100);
  // 1,005 is the first tier full plus one block of the second.
  expect(priceCharge(phone, { [MINUTES]: [1_005] }).amountCents).toBe(10_050);
});

/** Readings are added up before the tiers see them. */
test("many readings are one quantity through the tiers", () => {
  const hourly = Array.from({ length: 100 }, () => 10);
  expect(priceCharge(phone, { [MINUTES]: hourly }).amountCents).toBe(10_000);
});

/**
 * Volume pricing charges everything at the tier reached, and the difference is
 * real money rather than rounding.
 */
test("volume pricing charges every unit at the tier the quantity reaches", () => {
  const volume: UsageCharging = { ...phone, pricing: "top_tier" };
  // 1,001 minutes reaches the second tier, so all 101 blocks are at 50p.
  expect(priceCharge(volume, { [MINUTES]: [1_001] }).amountCents).toBe(5_050);
  // Inside the first tier the two arrangements agree. They must.
  expect(priceCharge(volume, { [MINUTES]: [500] }).amountCents).toBe(5_000);
  expect(priceCharge(phone, { [MINUTES]: [500] }).amountCents).toBe(5_000);
});

/**
 * One charge can price two meters, and each goes through its own blocks.
 *
 * The reference's own example: minutes in blocks of ten and data by the megabyte,
 * in one arrangement, on one invoice line.
 */
test("one charge prices several meters, each through its own blocks", () => {
  const bundle: UsageCharging = {
    measure: "total",
    pricing: "each_tier",
    tiers: [
      {
        blocks: [
          { meterId: MINUTES, blockSize: 10, blocks: 100, blockCents: 100 },
          { meterId: DATA, blockSize: 1, blocks: 1_024, blockCents: 50 },
        ],
      },
      {
        blocks: [
          { meterId: MINUTES, blockSize: 10, blocks: null, blockCents: 50 },
          { meterId: DATA, blockSize: 1, blocks: null, blockCents: 25 },
        ],
      },
    ],
  };

  const charge = priceCharge(bundle, {
    [MINUTES]: [1_010],
    [DATA]: [1_100],
  });
  // Minutes: 100 blocks at £1, then 1 block at 50p = £100.50.
  // Data: 1,024 at 50p = £512, then 76 at 25p = £19.
  expect(charge.amountCents).toBe(10_050 + 51_200 + 1_900);
  expect(charge.quantities).toEqual({ [MINUTES]: 1_010, [DATA]: 1_100 });
  expect(charge.workings).toHaveLength(4);
});

/**
 * A peak tier is reached only when **every** one of its limits is satisfied.
 *
 * This is why a charge holds several meters rather than being split into one per
 * meter: "up to 100 of bandwidth and up to 500 members, £5" is one arrangement,
 * and two separate meters would bill a business inside both of them twice.
 */
test("a peak tier is reached only when all of its limits are satisfied", () => {
  const capacity: UsageCharging = {
    measure: "peak",
    pricing: "each_tier",
    tiers: [
      {
        limits: [
          { meterId: "bandwidth", max: 100 },
          { meterId: "members", max: 500 },
        ],
        blockCents: 500,
      },
      {
        limits: [
          { meterId: "bandwidth", max: null },
          { meterId: "members", max: null },
        ],
        blockCents: 10_000,
      },
    ],
  };

  // Inside both: five pounds, once.
  const inside = priceCharge(capacity, {
    bandwidth: [40, 90, 60],
    members: [200, 480],
  });
  expect(inside.amountCents).toBe(500);
  expect(inside.quantities).toEqual({ bandwidth: 90, members: 480 });

  // Over on one of them, and the whole charge moves to the next tier.
  expect(
    priceCharge(capacity, { bandwidth: [40], members: [501] }).amountCents,
  ).toBe(10_000);

  // The peak is the highest reading, not the last or the sum.
  expect(
    priceCharge(capacity, { bandwidth: [10, 420, 10], members: [1] }).quantities
      .bandwidth,
  ).toBe(420);
});

/** Nothing used is nothing charged, for either measure. */
test("a period with no readings costs nothing", () => {
  expect(priceCharge(phone, {}).amountCents).toBe(0);
  expect(priceCharge(phone, { [MINUTES]: [0, 0] }).amountCents).toBe(0);
});

/** A first tier priced at nothing is a free allowance, which is a real plan. */
test("a tier priced at nothing is free and still shows in the working", () => {
  const freeFirst: UsageCharging = {
    measure: "total",
    pricing: "each_tier",
    tiers: [
      {
        blocks: [
          { meterId: MINUTES, blockSize: 1, blocks: 1_000, blockCents: 0 },
        ],
      },
      {
        blocks: [
          { meterId: MINUTES, blockSize: 1, blocks: null, blockCents: 5 },
        ],
      },
    ],
  };
  expect(priceCharge(freeFirst, { [MINUTES]: [1_000] }).amountCents).toBe(0);
  const over = priceCharge(freeFirst, { [MINUTES]: [1_200] });
  expect(over.amountCents).toBe(1_000);
  expect(over.workings).toHaveLength(2);
});

/**
 * A table that cannot be read in one direction is refused.
 *
 * Each of these arrives from a route, and every one would otherwise produce a
 * confident wrong number rather than an error.
 */
test("an unusable tier table is refused, with the reason", () => {
  const bad = (charging: UsageCharging) => () => checkCharging(charging);

  expect(bad({ measure: "total", pricing: "each_tier", tiers: [] })).toThrow(
    MoneyError,
  );

  // The last tier still stops, so usage above it has no price at all.
  expect(
    bad({
      measure: "total",
      pricing: "each_tier",
      tiers: [
        {
          blocks: [
            { meterId: MINUTES, blockSize: 1, blocks: 100, blockCents: 100 },
          ],
        },
      ],
    }),
  ).toThrow(/no limit/);

  // A block of nought units prices any quantity at infinity.
  expect(
    bad({
      measure: "total",
      pricing: "each_tier",
      tiers: [
        {
          blocks: [
            { meterId: MINUTES, blockSize: 0, blocks: null, blockCents: 100 },
          ],
        },
      ],
    }),
  ).toThrow(/at least one unit/);

  /*
   * A meter priced in the first tier and missing from the last. Usage of it
   * above the tiers that name it would simply stop being charged — the quietest
   * of the lot, because the invoice is right about everything else.
   */
  expect(
    bad({
      measure: "total",
      pricing: "each_tier",
      tiers: [
        {
          blocks: [
            { meterId: MINUTES, blockSize: 1, blocks: 10, blockCents: 100 },
            { meterId: DATA, blockSize: 1, blocks: 10, blockCents: 50 },
          ],
        },
        {
          blocks: [
            { meterId: MINUTES, blockSize: 1, blocks: null, blockCents: 50 },
          ],
        },
      ],
    }),
  ).toThrow(/priced on the last tier/);

  // A peak tier that keeps a ceiling on the last rung.
  expect(
    bad({
      measure: "peak",
      pricing: "each_tier",
      tiers: [{ limits: [{ meterId: "seats", max: 10 }], blockCents: 500 }],
    }),
  ).toThrow(/leave its limits open/);

  // And a charge priced from its readings has nothing to tier.
  expect(
    bad({
      measure: "cost",
      pricing: "each_tier",
      tiers: [
        {
          blocks: [
            { meterId: MINUTES, blockSize: 1, blocks: null, blockCents: 1 },
          ],
        },
      ],
    }),
  ).toThrow(/arrives with the usage/);
});

/** A fractional reading is refused: a block count is money. */
test("a fractional or negative reading is refused", () => {
  expect(() => priceCharge(phone, { [MINUTES]: [1.5] })).toThrow(
    /whole number of units/,
  );
  expect(() => priceCharge(phone, { [MINUTES]: [-2] })).toThrow(/not negative/);
});
