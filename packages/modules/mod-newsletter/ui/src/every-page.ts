/**
 * Every page of a paged list, for a picker that has to offer all of it.
 *
 * Its own file so it can be asked directly: `index.tsx` pulls in the host's
 * browser runtime, and a unit test that imports it needs a host to install.
 *
 * The list and segment routes stop at a hundred a page. The subscribers
 * filter, the import checkboxes and the campaign's "Who gets it" asked for one
 * page and called it every list, so the hundred-and-first list or segment,
 * by name, could not be chosen to send to.
 *
 * Known limit: fifty pages, five thousand rows at a hundred a page.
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
