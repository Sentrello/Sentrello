import { expect, test } from "bun:test";

/**
 * What a sync can change, a sync refreshes.
 *
 * A sync writes pages and the categories built from the repository's
 * directories, and stamps the connection's last-sync fields. The host caches
 * queries for thirty seconds, so a list the sync changed but did not
 * invalidate sits stale on screen for that long — which is how a page filed
 * in a brand-new section showed no section at all.
 *
 * Read as text, the way the drift tests read screens: the mutation lives in
 * a browser bundle a test cannot import. The window is the sync mutation's
 * own few lines, so a key appearing elsewhere in the file cannot stand in
 * for the one that belongs here.
 */
test("the sync mutation refreshes every list a sync can change", async () => {
  const ui = await Bun.file(`${import.meta.dir}/../ui/src/index.tsx`).text();
  const at = ui.indexOf('"/api/docs/sync"');
  expect(at).toBeGreaterThan(-1);
  const mutation = ui.slice(at, at + 700);
  for (const key of ["docs-connection", "docs/pages", "docs-categories"]) {
    expect(mutation).toContain(`queryKey: ["${key}"]`);
  }
});
