import { expect, test } from "bun:test";
import { registerForTest } from "@sentrello/module-sdk";
import shop from "./index";
import { shopEmbedScript } from "./storefront-embed";

/**
 * The embed script ships as a string, which is the risk it carries.
 *
 * Nothing type-checks it, no bundler parses it, and a stray comma would reach
 * every storefront that pasted the tag — where it fails on somebody else's
 * website, in front of their customers, and is reported to us as "the shop
 * stopped working". So the first test is simply that it is a program.
 */

const app = registerForTest(shop);

test("the script is served to anybody, as a script", async () => {
  const res = await app.request("http://localhost/shop/embed.js");
  expect(res.status).toBe(200);
  expect(res.headers.get("content-type")).toContain("javascript");
  // Readable from any site: a storefront on someone's own domain is the only
  // place this is ever used.
  expect(res.headers.get("access-control-allow-origin")).toBe("*");
});

test("the script parses, because nothing else would catch it if it did not", () => {
  // `new Function` compiles without running: the syntax is checked, and no
  // browser API is touched.
  expect(
    () => new Function(shopEmbedScript("https://shop.example")),
  ).not.toThrow();
});

test("the old markup still works, so no site breaks when this improves", () => {
  const source = shopEmbedScript("https://shop.example");
  /*
   * The first embed offered one thing: a div carrying data-sentrello-product,
   * which became a Buy button. Sites are using it. An embed that stops working
   * the day we improve it is worse than never improving it, so the old markup
   * keeps its old behaviour — straight to the shop's own basket — beside the
   * new elements.
   */
  expect(source).toContain("data-sentrello-product");
  expect(source).toContain("/shop/cart#");
});

test("it defines the elements a site is told to paste", () => {
  const source = shopEmbedScript("https://shop.example");
  for (const element of [
    "sentrello-shop-products",
    "sentrello-shop-product",
    "sentrello-shop-cart-button",
    "sentrello-shop-cart",
  ]) {
    expect(source).toContain(`define("${element}"`);
  }
});

/**
 * The two habits that keep an embed from becoming somebody else's incident.
 *
 * A product name is written by the business but drawn on the customer's site,
 * so it is escaped before it reaches `innerHTML` — an injection here would be
 * theirs to explain and ours to have caused. And the elements are defined only
 * if they are not already, because a site that includes the tag twice (a
 * header partial and a layout, which is how it happens) would otherwise throw
 * on the second and lose every component after it.
 */
test("it escapes what it draws and tolerates being included twice", () => {
  const source = shopEmbedScript("https://shop.example");
  expect(source).toContain("&amp;");
  expect(source).toContain("customElements.get(name)");
  /*
   * Named rather than counted. A count of `esc(` calls breaks the day somebody
   * adds a component for an honest reason, which teaches people to raise the
   * number instead of reading why it moved. These are the fields that carry
   * text a business typed, and each has to be escaped where it is drawn.
   */
  for (const field of [
    "esc(p.name)",
    "esc(p.externalCheckoutUrl)",
    "esc(image.alt || p.name)",
    "esc(variant.id)",
    'esc(l.name || "")',
  ]) {
    expect(source).toContain(field);
  }
});

/**
 * Three things the API does that an embed is easy to get wrong about, each of
 * which was got wrong here and found by walking a real purchase rather than by
 * reading.
 *
 * These are asserted against the source because the script has no DOM to run
 * in from a test. That is a weak check and it is written down as one: it
 * catches the line being deleted, not the behaviour regressing in some other
 * way. What actually proved them was buying something.
 */
test("it reads totals where totals are, and hands the basket over in the fragment", () => {
  const source = shopEmbedScript("https://shop.example");

  // A checkout carries `totals: { totalCents }`. Reading `checkout.totalCents`
  // finds undefined and draws a basket worth nothing.
  expect(source).toContain("view.totals");
  expect(source).not.toContain("view.totalCents");

  /*
   * The hosted basket adopts a token from the *fragment* and never the query
   * string, on purpose: a fragment is not sent to the server and so cannot
   * appear in an access log. A basket token is the whole credential for
   * somebody's order.
   */
  expect(source).toContain('"/shop/cart#"');
  expect(source).not.toContain("cart?token=");
});

test("adding one to a basket that already holds two asks for three", () => {
  /*
   * `POST /lines` *sets* a quantity — it is the endpoint a basket page uses
   * when somebody types 3 into a box, and zero removes the line. An Add button
   * that sends 1 every time is how a customer clicks Add twice and ends up
   * with one of the thing.
   */
  const source = shopEmbedScript("https://shop.example");
  expect(source).toContain("quantityOf");
  expect(source).toContain("asked + this.quantityOf(variantId)");
});
