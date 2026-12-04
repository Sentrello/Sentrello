/**
 * Every table this bundle adds, decided about: there are none.
 *
 * Bills, vendor credits, fixed assets, budgets and the journal all live in
 * Core's schema, which classifies each of them as statutory or ordinary and
 * fails its own suite when a table is in neither. This bundle owns the screens,
 * the routes and the posting rules over them, and not one row of storage.
 *
 * Said out loud, on the load path, rather than left to be inferred. Silence and
 * absence read identically: a bundle with nothing to classify and a bundle
 * whose schema moved somewhere the ratchet no longer looks produce the same
 * empty answer, and the second is how twenty-three tables in another repository
 * came to be registering retention policies against a list that had never heard
 * of them. The sibling bundles call `declareClassification`, which refuses to
 * have examined nothing; this one has nothing to hand it, so the equivalent
 * statement is this file and the ratchet in `bundle-contract.test.ts` that
 * fails the day a `pgTable` appears in this directory.
 *
 * It follows that this bundle registers no retention policy either, and could
 * not: `addRetention` refuses a table no repository has placed, and nothing
 * here has placed anything. A sweep over accounting data would be a sweep over
 * the books, which is the one thing that facility exists never to do.
 *
 * When a table does arrive: add the schema module here, classify its tables
 * below, and call `declareClassification` the way `pro-core` and `pro-projects`
 * do.
 */
export const ORDINARY_TABLES: readonly string[] = [];
