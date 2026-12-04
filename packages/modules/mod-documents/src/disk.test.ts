import { afterEach, expect, test } from "bun:test";
import {
  diskFullMessage,
  diskState,
  fakeDiskForTest,
  fullAtPercent,
} from "./disk";

/**
 * The guard's arithmetic, against a filesystem made to order. Filling a real
 * disk to prove a threshold would be the bug this module exists to prevent.
 */

/** A filesystem sitting at exactly this percent used, no root reserve. */
const at = (usedPercent: number) => async () => {
  const free = Math.round(1000 - usedPercent * 10);
  return { blocks: 1000, bfree: free, bavail: free };
};

afterEach(() => {
  fakeDiskForTest(null);
  process.env.SENTRELLO_STORAGE_FULL_PERCENT = "";
});

test("uploads stop at 90 by default, and the operator can move the line", () => {
  expect(fullAtPercent()).toBe(90);

  process.env.SENTRELLO_STORAGE_FULL_PERCENT = "95";
  expect(fullAtPercent()).toBe(95);

  // Out of range or not a number: the default holds rather than a guard at
  // 0% (nothing uploads) or 100% (the outage it exists to prevent).
  for (const nonsense of ["0", "100", "-5", "plenty"]) {
    process.env.SENTRELLO_STORAGE_FULL_PERCENT = nonsense;
    expect(fullAtPercent()).toBe(90);
  }
});

test("the warning arrives ten points before the refusal", async () => {
  fakeDiskForTest(at(50));
  expect((await diskState())?.state).toBe("ok");

  fakeDiskForTest(at(82));
  expect((await diskState())?.state).toBe("nearly-full");

  fakeDiskForTest(at(90));
  expect((await diskState())?.state).toBe("full");

  fakeDiskForTest(at(97));
  const disk = await diskState();
  expect(disk?.state).toBe("full");
  expect(disk?.usedPercent).toBe(97);
  expect(disk?.fullAtPercent).toBe(90);
  expect(disk?.warnAtPercent).toBe(80);
});

test("blocks reserved for root count as used, the way df counts them", async () => {
  // 100 blocks: 50 used, 45 available, 5 reserved — df calls that 52.6%.
  fakeDiskForTest(async () => ({ blocks: 100, bfree: 50, bavail: 45 }));
  expect((await diskState())?.usedPercent).toBe(52.6);
});

test("one reading answers for a while, not one per request", async () => {
  let reads = 0;
  fakeDiskForTest(async () => {
    reads += 1;
    return { blocks: 1000, bfree: 500, bavail: 500 };
  });

  await diskState();
  await diskState();
  await diskState();
  expect(reads).toBe(1);
});

test("a filesystem that cannot be read does not become an outage", async () => {
  fakeDiskForTest(async () => {
    throw new Error("statfs said no");
  });
  // Null, and the caller lets the upload through: the guard protects a
  // working instance, and must not turn its own failure into one.
  expect(await diskState()).toBeNull();
});

test("the refusal names the problem and the way out", async () => {
  fakeDiskForTest(at(93));
  const disk = await diskState();
  if (!disk) throw new Error("expected a reading");
  const message = diskFullMessage(disk);
  expect(message).toContain("93% full");
  expect(message).toContain("stop at 90%");
  expect(message).toContain("delete");
  expect(message).toContain("grow the volume");
});
