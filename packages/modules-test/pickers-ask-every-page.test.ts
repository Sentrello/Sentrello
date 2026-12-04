import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { everyPage } from "../modules/mod-newsletter/ui/src/every-page";
import { everyProduct } from "../modules/mod-shop/ui/src/every-product";

/**
 * A picker fed one page of a list cannot offer the rest of it.
 *
 * Here rather than beside the screens because those two packages keep
 * `types: []` on their browser code, which a bun test would break.
 *
 * The shop's recipe and timed-price editors asked for `?limit=200`, a
 * parameter the products route has never read, and got its default fifty.
 * The newsletter's list and segment pickers asked once for a hundred, the
 * routes' ceiling, and called it every list. The till's own pages through
 * products the same way, beside its screen: `mod-pos/ui/src/every-page`.
 */
const packages = join(import.meta.dir, "..", "modules");
const read = (path: string) => readFileSync(join(packages, path), "utf8");

test("the fifty-first product, and the hundred-and-first, are offered", async () => {
  const catalogue = Array.from({ length: 130 }, (_, n) => ({ name: `p${n}` }));
  const got = await everyProduct(async (path) => {
    const page = Number(new URL(path, "http://x").searchParams.get("page"));
    return { products: catalogue.slice((page - 1) * 100, page * 100) };
  });
  expect(got.products).toHaveLength(130);
});

test("the hundred-and-first segment is offered", async () => {
  const segments = Array.from({ length: 140 }, (_, n) => `segment ${n}`);
  const all = await everyPage(async (page) =>
    segments.slice((page - 1) * 100, page * 100),
  );
  expect(all).toHaveLength(140);
});

test("no shop picker asks for a parameter the products route ignores", () => {
  for (const file of ["catalogue.tsx", "timed-prices.tsx"]) {
    const source = read(`mod-shop/ui/src/${file}`);
    expect(source.includes("/api/shop/products?limit=")).toBe(false);
    expect(source.includes("everyProduct(")).toBe(true);
  }
});

test("no newsletter picker asks for one page of lists or segments", () => {
  const source = read("mod-newsletter/ui/src/index.tsx");
  expect(
    source.match(/\/api\/newsletter\/(lists|segments)\?perPage=100"/g),
  ).toBeNull();
});

test("a row pushed onto the next page while reading is offered once", async () => {
  // Something added mid-read moves the last of page one to the top of page
  // two; offered twice, it is two rows in a picker and one key for both.
  const rows = Array.from({ length: 150 }, (_, n) => ({ id: `r${n}` }));
  const shifted = (page: number) =>
    page === 1 ? rows.slice(0, 100) : rows.slice(99);
  const products = await everyProduct(async (path) => ({
    products: shifted(
      Number(new URL(path, "http://x").searchParams.get("page")),
    ),
  }));
  expect(products.products.map((row) => row.id)).toEqual(
    rows.map((row) => row.id),
  );
  const lists = await everyPage(async (page) => shifted(page));
  expect(lists.map((row) => row.id)).toEqual(rows.map((row) => row.id));
});
