import { expect, test } from "bun:test";
import { Glob } from "bun";

/**
 * What the shop prices is written in the shop's currency, on every screen.
 *
 * A shop can trade in a currency that is not the business's. The product
 * list printed a US-dollar shop's prices with a bare `formatMoney`, which is
 * the business's currency: "$100.00" under a Canadian business, beside a till
 * charging US$100.00 for it.
 *
 * Read from the screens' source, because that is where the fault is written:
 * a price formatted with no currency named. Takings are left alone on
 * purpose, since the server adds those up in the business's currency.
 */
const PRICED =
  /formatMoney\(\s*[^(),]*(priceCents|OrderCents|minSubtotalCents|discount\.value)[^(),]*\)/g;

test("no shop screen prints a price in the business's currency", async () => {
  const bare: string[] = [];
  let read = 0;
  for await (const file of new Glob("*.tsx").scan(
    `${import.meta.dir}/../ui/src`,
  )) {
    read += 1;
    const source = await Bun.file(
      `${import.meta.dir}/../ui/src/${file}`,
    ).text();
    for (const found of source.matchAll(PRICED)) {
      bare.push(`${file}: ${found[0]}`);
    }
  }
  // It read the screens, and the sweep can find the fault it is looking for.
  expect(read).toBeGreaterThan(4);
  expect("formatMoney(first.priceCents)".match(PRICED)).toHaveLength(1);
  expect("formatMoney(i.priceCents, i.currency)".match(PRICED)).toBeNull();
  expect(bare).toEqual([]);
});
