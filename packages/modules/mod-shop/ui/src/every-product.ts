/**
 * Every product, for a screen that has to offer any of them.
 *
 * Its own file so it can be asked directly: the screens pull in the host's
 * browser runtime, and a unit test that imports them needs a host to install.
 *
 * The recipe editor and the timed-price editor both asked for
 * `?limit=200` — a parameter the products route has never read — and so got
 * its default page of fifty. The fifty-first product, by name, could not be a
 * component of anything or go on an offer, and nothing said so.
 *
 * Known limit: fifty pages, five thousand products at a hundred a page. A
 * catalogue past that wants a search box, not a longer list.
 */
export async function everyProduct<T>(
  fetchPage: (path: string) => Promise<{ products: T[] }>,
): Promise<{ products: T[] }> {
  const products: T[] = [];
  const seen = new Set<unknown>();
  for (let page = 1; page <= 50; page += 1) {
    const batch = await fetchPage(
      `/api/shop/products?perPage=100&page=${page}`,
    );
    /*
     * Once each. A product added while the pages are being read pushes the
     * rest down one, and the last of one page came back first on the next.
     */
    for (const product of batch.products) {
      // Every product the route returns has an id, whatever a caller's
      // type for it says.
      const id = (product as { id?: unknown }).id;
      if (id !== undefined) {
        if (seen.has(id)) continue;
        seen.add(id);
      }
      products.push(product);
    }
    if (batch.products.length < 100) break;
  }
  return { products };
}
