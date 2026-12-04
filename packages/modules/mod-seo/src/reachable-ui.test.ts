import { expect, test } from "bun:test";

/**
 * What the routes return, and what a screen can actually reach.
 *
 * This module's recurring bug is not a broken feature. It is a feature that
 * works, is tested, is paid for on every call — and has no control. Five of
 * them were found together on 2026-09-27: every keyword in the product was
 * checked weekly because nothing could send a cadence; an audit counted the
 * pages it found and threw the addresses away; a project could not be told
 * which country it sells in; a backlink check bought a thousand links and
 * drew three integers; and an AI answer bought from two models showed one of
 * them and never the answer.
 *
 * The routes and the bundle build into different artefacts, so this reads the
 * bundle as text — the same crude, effective trick `spending-ui.test.ts`
 * uses. It catches the thing that actually happens: somebody adds a column
 * next year, wires up the route, and stops.
 */

const ui = () => Bun.file(`${import.meta.dir}/../ui/src/index.tsx`).text();

test("a tracked keyword's cadence can be changed from the row", async () => {
  const source = await ui();

  // `PUT /api/seo/keywords/:id` has always taken it and the nightly job has
  // always read it. What was missing is a screen that sends one.
  expect(source).toContain("JSON.stringify({ cadence: args.cadence })");
  for (const cadence of ["daily", "weekly", "monthly"]) {
    expect(source).toContain(`<option value="${cadence}">`);
  }
});

test("the audit shows the pages it found, and the notices it counted", async () => {
  const source = await ui();

  // The addresses come down the wire on every open of an audit. Counting
  // them and dropping them left the screen unable to say which page to fix.
  expect(source).toContain("issue.pages.slice(0, 100).map((url) =>");
  // A third of what each crawl reported had no column at all.
  expect(source).toContain("{audit.notices}");
});

test("a site can be told which market to measure", async () => {
  const source = await ui();

  // One form for adding and for editing, so both send all three. Without
  // them an agency measures every client wherever the instance default
  // points, and is never told.
  const form = source.slice(source.indexOf("function SiteForm("));
  expect(form).toContain("location: draft.location");
  expect(form).toContain("language: draft.language");
  expect(form).toContain("device: draft.device");
  // And the site list says which market each one is in, because two clients
  // with similar names and different countries looked identical.
  expect(source).toContain("project.location ? ` · ${project.location}`");
});

test("a backlink check draws the links it bought, not three integers", async () => {
  const source = await ui();

  // The reply has always carried every link with its anchor, its follow flag
  // and its first-seen date. Reading only `summary` made "the top 1000"
  // three prices for the same three numbers.
  expect(source).toContain("checkLinks.data.links.map((link) =>");
  expect(source).toContain('{link.anchor || "—"}');
  expect(source).toContain('{link.followed ? "yes" : "no"}');

  // And the stored history is more than its first row: the route returns up
  // to a hundred and twenty checks and the screen read `history[0]`.
  expect(source).toContain("history.map((row) =>");
  expect(source).not.toContain("backlinks.data?.history[0]");
});

test("an AI answer is shown per model, with what the model said", async () => {
  const source = await ui();

  // Rows are kept per model because the answer differs per model. Reading
  // `mentions[0]` showed whichever was newest and said nothing about which.
  expect(source).toContain("latestPerModel(row.mentions)");
  expect(source).not.toContain("row.mentions[0]");
  // The paragraph the whole judgement was made from was never on the screen.
  expect(source).toContain("{answer.answer}");
});

test("every screen showing a provider figure says it is an estimate", async () => {
  const source = await ui();

  /*
   * Nothing in this module is measured on the business's own site. Search
   * Console is the measured version and is not built; until it is, the line
   * is the honest thing and it belongs where the figures are — the domain
   * overview, the keyword table, and the link profile.
   */
  expect(source).toContain("function Estimates()");
  expect([...source.matchAll(/<Estimates \/>/g)]).toHaveLength(3);
});

test("the agent key can be made, seen once, revoked, and told what it may do", async () => {
  const source = await ui();

  /*
   * A key that no screen can issue is an endpoint nobody uses. All four parts
   * have to be on the card or the feature is unreachable in a different way
   * each time: no way to make one, no way to copy the one you made, no way to
   * take it back, or no way to say whether it may spend money.
   */
  expect(source).toContain("function AgentAccess(");
  expect(source).toContain('api<{ agentKey: string }>("/api/seo/agent-key"');
  expect(source).toContain('api("/api/seo/agent-key", { method: "DELETE" })');
  // The address, because a key alone points at nothing.
  expect(source).toContain("/api/seo/mcp");
  // Shown once, from the reply — never read back from the settings route,
  // which does not carry it and must never be changed to.
  expect(source).toContain("setFresh(result.agentKey)");
  expect(source).toContain("JSON.stringify({ agentMaySpend })");
});

test("the three lookups can be pointed at any domain, not only your own", async () => {
  const source = await ui();

  /*
   * "Any domain, not only your own" is on the published page. It was true of
   * the API for the domain overview and of nothing else: backlinks and
   * competitors hard-wired the project's own domain server-side, and no
   * screen sent another one anywhere. A claim that is true of a route and
   * false of the product is a claim that is false.
   */
  expect(source).toContain('aria-label="Which site to look up"');
  expect(source).toContain('aria-label="Whose links to check"');
  // Sent, not merely typed.
  expect(source).toContain("JSON.stringify({ projectId, domain: site })");
  expect(source).toContain("domain: linksFor.trim() || undefined");
  // And the answer says whose it is, because two rivals looked up in a row
  // are two tables that look identical.
  expect(source).toContain("{checkLinks.data.domain}");
  expect(source).toContain("Competing with {competitors.data.domain}");
});

test("the rank chart can be asked for everything that is kept", async () => {
  const source = await ui();

  /*
   * Three years is what retention keeps and what the published page sells.
   * The chart asked for ninety days, hard-coded, with no control — so two of
   * the three years were stored, paid for and unaskable, and the route's own
   * ceiling was two years anyway.
   */
  expect(source).toContain("&days=${span}");
  expect(source).toContain('aria-label="How far back to draw"');
  expect(source).toContain('<option value="1095">');
  // Keyed on the span as well, or switching it redraws the same cached rows.
  expect(source).toContain('queryKey: ["seo-rankings", chosen?.id, span]');
});

test("the two checks that run overnight can be turned on from the site's form", async () => {
  const source = await ui();

  /*
   * Rank tracking has always run overnight. Links and AI visibility were
   * written by a button and by nothing else, which made "kept as a line over
   * time" a line with a point on it for each afternoon somebody remembered.
   * Both have a schedule now — off by default, because every check is bought.
   */
  expect(source).toContain("linkCadence: draft.linkCadence");
  expect(source).toContain("aiCadence: draft.aiCadence");
  for (const every of ["off", "monthly", "weekly"]) {
    expect(source).toContain(`<option value="${every}">`);
  }
  // And the form says the two things somebody needs before turning it on:
  // that it costs, and that the limit still holds.
  expect(source).toContain("cost money every time");
});
