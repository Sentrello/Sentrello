import { expect, test } from "bun:test";
import { registerForTest } from "@sentrello/module-sdk";
import { MODULES } from "./modules";

/**
 * Every entry a module puts in the sidebar says who may see it.
 *
 * Booking's own entry said nothing while each of its pages asked for
 * `scheduling: read`, so it showed to everybody — a till-only cashier, a
 * shop-only reader — and led to a screen with nothing on it for them. Found by
 * walking the product as a narrowed role, which no test did. A child's
 * requirement is not its parent's: the shell draws the parent from its own.
 */
interface Entry {
  id: string;
  requires?: Record<string, string[]>;
}

function navOf(mod: unknown): Entry[] {
  const found: Entry[] = [];
  registerForTest(mod as never, undefined, () => true, {
    registerNav: (entry: Entry) => found.push(entry),
  } as never);
  return found;
}

test("no module's sidebar entry is open to everybody", () => {
  const open: string[] = [];
  let seen = 0;
  for (const [name, mod] of Object.entries(MODULES)) {
    for (const entry of navOf(mod)) {
      seen += 1;
      if (!entry.requires || Object.keys(entry.requires).length === 0) {
        open.push(`${name}: ${entry.id}`);
      }
    }
  }
  // A sweep that read no entries would pass this proving nothing.
  expect(seen).toBeGreaterThan(20);
  expect(open).toEqual([]);
});
