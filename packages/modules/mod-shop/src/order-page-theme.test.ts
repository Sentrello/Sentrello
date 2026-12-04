import { expect, test } from "bun:test";
import { orderPage } from "./storefront-pages";

const order = {
  number: "S-0001",
  status: "paid",
  currency: "USD",
  totalCents: 2500,
  placedAt: new Date("2026-09-21T10:00:00Z"),
  shippingAddress: null,
  lines: [{ name: "A bag of feed", quantity: 1, unitPriceCents: 2500 }],
  downloads: [],
  tracking: [],
  accountUrl: null,
};

/**
 * A customer reaches this page from their account, which has a light/dark
 * switch; without one here the walk between the two sections changes colour
 * halfway.
 */
test("the order page carries the theme switch when it is given its address", () => {
  const html = orderPage("Barker Pawski", order, false, {
    theme: "dark",
    path: "/shop/orders/tok",
  });
  expect(html).toContain('data-theme="dark"');
  expect(html).toContain('href="/shop/orders/tok?theme=light"');
});

test("the storefront itself follows the reader's machine, with no switch", () => {
  const html = orderPage("Barker Pawski", order, false);
  // The palette is in the shared stylesheet either way; what a page without
  // an address of its own must not have is the link itself, or a theme
  // stamped on the document.
  expect(html).not.toContain('<a class="theme-switch"');
  expect(html).toContain('<html lang="en">');
});
