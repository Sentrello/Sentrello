import { expect, test } from "bun:test";

/**
 * Every attribute the storefront tags accept reaches the server.
 *
 * The embed sends whichever attribute a tag carries and the published page
 * documents them all. `collection=` was sent, documented, and read by nothing
 * — so a tag written the documented way silently rendered the entire
 * catalogue instead of one collection. Found 2026-09-28.
 *
 * Read as text on both sides, because the embed is a string the browser
 * fetches and the routes are TypeScript the host imports: they cannot be
 * tested against each other any other way, and the failure this catches is
 * somebody adding a third attribute next year and stopping at the embed.
 */
const embed = () => Bun.file(`${import.meta.dir}/storefront-embed.ts`).text();
const routes = () => Bun.file(`${import.meta.dir}/storefront-api.ts`).text();

test("every query the embed sends is read by a storefront route", async () => {
  const sent = [...(await embed()).matchAll(/query\.push\("(\w+)="/g)].map(
    (m) => m[1] as string,
  );

  // Matching nothing would pass the loop below without checking one thing.
  expect(sent.length).toBeGreaterThan(2);

  const source = await routes();
  for (const name of sent) {
    expect(
      source.includes(`c.req.query("${name}")`),
      `the storefront embed sends ${name}= and no route reads it, so a tag carrying it is ignored`,
    ).toBe(true);
  }
});

/**
 * And the basket's Checkout goes somewhere that exists.
 *
 * The link was hard-coded to the hosted basket page, which the host serves
 * only while the hosted storefront is switched on — and the page documenting
 * these tags tells a business to switch it off once it has built its own
 * front end. The documented combination sent the one button that takes the
 * money to a 404.
 */
test("the cart asks whether a hosted basket page exists", async () => {
  const source = await embed();
  expect(source).toContain("hostedStorefront");
  // And says so, rather than linking into nothing.
  expect(source).toContain("sentrello-shop:checkout");

  // The server has to be the one telling it.
  expect(await routes()).toContain(
    "hostedStorefront: settings.hostedStorefront",
  );
});
