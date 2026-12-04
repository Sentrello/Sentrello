import { expect, test } from "bun:test";
import { everyPage } from "./every-page";

/**
 * A list that stops at a page is not the list.
 *
 * The till pages through the shop's products; the settings screen that hangs
 * modifier groups and per-way prices on them asked once for a hundred, so the
 * hundred-and-first product was never offered.
 */
const catalogue = Array.from({ length: 250 }, (_, n) => `product ${n}`);
const pageOf = async (page: number) =>
  catalogue.slice((page - 1) * 100, page * 100);

test("the hundred-and-first product is on the list", async () => {
  const all = await everyPage(pageOf);
  expect(all).toHaveLength(250);
  expect(all).toContain("product 249");
});

test("an exact page asks once more and stops on the empty one", async () => {
  const asked: number[] = [];
  const all = await everyPage(async (page) => {
    asked.push(page);
    return page === 1 ? catalogue.slice(0, 100) : [];
  });
  expect(all).toHaveLength(100);
  expect(asked).toEqual([1, 2]);
});

test("no screen in the till asks the shop for one page of products", async () => {
  const source = await Bun.file(`${import.meta.dir}/index.tsx`).text();
  const asks = source.match(/\/api\/shop\/products[^`"]*/g) ?? [];
  // Every ask names its page, which only `everyPage` supplies.
  expect(asks.length).toBeGreaterThan(0);
  for (const ask of asks) expect(ask).toContain("page=${page}");
});

test("a row pushed onto the next page while reading is listed once", async () => {
  // A product added mid-read moves the last of page one to the top of page
  // two. Offered twice, it is two picker rows and two children with one key.
  const rows = Array.from({ length: 150 }, (_, n) => ({ id: `p${n}` }));
  const all = await everyPage(async (page) =>
    page === 1 ? rows.slice(0, 100) : rows.slice(99),
  );
  expect(all.map((row) => row.id)).toEqual(rows.map((row) => row.id));
});
