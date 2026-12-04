/**
 * Every page of a paged list, for a screen that has to offer all of it.
 *
 * Its own file so it can be asked directly: `index.tsx` pulls in the till's
 * browser runtime, and a unit test that imports it needs a host to install.
 *
 * The shop's product list stops at a hundred a page. The till learned to keep
 * asking on 2026-09-28; the screen that attaches modifier groups and sets a
 * price per way of selling did not, so a business with a hundred and one
 * products could not reach the last one from it — on a list sorted by name,
 * everything after about the letter M.
 *
 * Known limit: fifty pages, five thousand rows at a hundred a page. A
 * catalogue past that wants a search box, not a longer list.
 */
export async function everyPage<T>(
  fetchPage: (page: number) => Promise<T[]>,
  perPage = 100,
): Promise<T[]> {
  const all: T[] = [];
  const seen = new Set<unknown>();
  for (let page = 1; page <= 50; page += 1) {
    const batch = await fetchPage(page);
    for (const row of batch) {
      /*
       * Once each. A row added while the pages are being read pushes the
       * rest down one, so the last of one page comes back first on the next,
       * and a picker offering it twice gives React two children with one key.
       */
      const id = idOf(row);
      if (id !== undefined) {
        if (seen.has(id)) continue;
        seen.add(id);
      }
      all.push(row);
    }
    if (batch.length < perPage) break;
  }
  return all;
}

function idOf(row: unknown): unknown {
  return typeof row === "object" && row !== null && "id" in row
    ? row.id
    : undefined;
}
