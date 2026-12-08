import { expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * Every page in the sidebar has something to draw.
 *
 * A nav entry whose id nothing registered renders an empty panel — no error,
 * no clue, just a blank page under a working-looking link. It is invisible to
 * every test that talks to the API, because the API is fine: the hole is
 * between a module's nav and the screens the web app registers, and those two
 * are written in different packages by different halves of a change.
 *
 * The modules under `packages/modules` have had this check since one shipped
 * with three doors onto nothing. Core did not, which is the gap this closes — it
 * finds nothing today, and that is what a guard is for.
 *
 * Read from source rather than imported: `App.tsx` is a browser bundle and
 * pulls in every screen in the product, which a server test cannot load.
 */
const root = join(import.meta.dir, "../../..");

/**
 * Nav ids a module registers, however the call is written.
 *
 * Matching the `id`/`label` pair rather than the `registerNav(` around it, for
 * the reason the Modules copy of this learned the hard way: an earlier version
 * understood two call shapes, missed a third, and quietly checked six fewer
 * pages than the module had. A guard that narrows its own scope is worse than
 * none, because it reports success.
 */
function navEntries(source: string): { id: string; parent: string | null }[] {
  const found: { id: string; parent: string | null }[] = [];
  for (const m of source.matchAll(
    /id:\s*"([a-z0-9-]+)"\s*,\s*label:\s*"[^"]*"([\s\S]{0,220}?)(?=\bid:\s*"|\}\s*\)\s*;)/g,
  )) {
    const id = m[1] as string;
    const parent = /\bparent:\s*"([a-z0-9-]+)"/.exec(m[2] ?? "");
    found.push({ id, parent: parent?.[1] ?? null });
  }
  return found;
}

/**
 * The ids a nav entry can open — `SCREENS`, and deliberately not
 * `RECORD_SCREENS`.
 *
 * `App.tsx` reaches for the record screen only when a record id is carried,
 * and a sidebar entry carries none. Reading both registries made this test
 * pass while `contacts` was deleted from `SCREENS`, because the detail view
 * still named it — which is a blank page under a working-looking link, the
 * exact thing this exists to catch.
 */
function registeredScreens(): Set<string> {
  const app = readFileSync(join(root, "apps/web/src/App.tsx"), "utf8");
  const from = app.indexOf("const SCREENS");
  if (from === -1) return new Set();
  const block = app.slice(from, from + app.slice(from).indexOf("};"));
  return new Set(
    [...block.matchAll(/["']?([a-z0-9-]+)["']?\s*:/g)].map(
      (m) => m[1] as string,
    ),
  );
}

const modules = readdirSync(join(root, "packages/modules-free")).filter(
  (name) =>
    existsSync(join(root, "packages/modules-free", name, "src/index.ts")),
);

test("there are modules and screens to check", () => {
  // A glob or a renamed registry that matched nothing would pass every
  // assertion below it without looking at one thing.
  expect(modules.length).toBeGreaterThan(3);
  expect(registeredScreens().size).toBeGreaterThan(20);
});

test.each(modules)("%s: every nav entry has a screen", (name) => {
  const source = readFileSync(
    join(root, "packages/modules-free", name, "src/index.ts"),
    "utf8",
  );
  const entries = navEntries(source);
  if (!entries.length) return;

  /**
   * A section is not a page.
   *
   * `crm` holds five entries and draws nothing itself — opening it opens its
   * dashboard. Derived from the children rather than written down as an
   * exception, so the next module to group its pages needs no edit here, and
   * a section that loses its last child stops being excused.
   */
  const sections = new Set(
    entries.map((e) => e.parent).filter((p): p is string => Boolean(p)),
  );
  const screens = registeredScreens();

  expect(
    entries
      .filter((e) => !sections.has(e.id) && !screens.has(e.id))
      .map((e) => e.id),
  ).toEqual([]);
});

/**
 * A section does not ask for a bundle that does not exist.
 *
 * `/api/_meta` already lists the modules whose screens this instance can serve,
 * and nothing read it. So opening a section that draws nothing itself — the
 * CRM's own entry, Shop's, Settings' — asked the server for a script that was
 * never built: a 404 in plain text, which the browser refuses on MIME grounds
 * and writes to the console twice.
 *
 * It failed no test that talks to the API, because the API was right to say no.
 * It failed the end-to-end suite, on every screen, for thirty runs — and a
 * suite that has been red for thirty runs is a suite nobody reads.
 */
test("the web app only asks for screens the instance says it has", () => {
  const app = readFileSync(join(root, "apps/web/src/App.tsx"), "utf8");
  // The instance's own list reaches the component that decides whether to ask.
  expect(app).toContain("withScreens");
  expect(app).toMatch(/shipsScreens=\{withScreens\.includes\(/);

  const screen = readFileSync(
    join(root, "apps/web/src/routes/module-screen.tsx"),
    "utf8",
  );
  // And the component refuses to ask when the answer is already known.
  expect(screen).toMatch(/if \(shipsScreens === false\)/);
});

/**
 * The VAT screen shows the figures that will actually be sent.
 *
 * Boxes 6 to 9 go to HMRC as whole pounds, rounded down; the screen drew the
 * unrounded pence. So a business checked £12,345.67 and declared 12,345 — up
 * to 99p out on four boxes of a legal declaration, with nothing on the page
 * saying so. `forHmrc`'s own comment says the point of rounding once is that
 * the figures checked and the figures sent are the same numbers; the screen
 * was reading the wrong one of the two.
 */
test("the VAT return screen reads the submitted figures, not the raw ones", async () => {
  const screen = await Bun.file(
    `${import.meta.dir}/../../web/src/routes/vat-filing.tsx`,
  ).text();

  expect(screen).toContain("asSubmitted: Record<string, number>");
  // Through `boxCents`, which reads `asSubmitted` whenever the books are in
  // pounds. Books in anything else are never sent, and show what they hold.
  expect(screen).toContain("boxCents(preview.data, String(key))");
  expect(screen).toContain(
    "inPounds(figures?.currency) || !figures?.boxes\n    ? Math.round((figures?.asSubmitted[key] ?? 0) * 100)",
  );
  // And it says why four of the nine look rounder than the books do.
  expect(screen).toContain("Boxes 6 to 9 are whole pounds");
  // Said of pounds only. Books kept in anything else get the other line on
  // both tables, and a button that is off: see `inPounds` on the screen.
  expect(screen.split("inPounds(figures.data.currency) ?").length).toBe(2);
  expect(screen.split("{sterling ? (").length).toBe(2);
  expect(screen.split("<NotInPounds ").length).toBe(3);
  expect(screen).toContain("HMRC takes a return in pounds");
  expect(screen).toContain("submit.isPending || !sterling");
  // The raw pence must not be what the table draws.
  expect(screen).not.toContain("formatMoney(preview.data?.boxes[String(key)]");
});

/**
 * A tax return is in its jurisdiction's currency, not the instance's.
 *
 * The EU One Stop Shop screen has always said EUR. The other three followed
 * whatever the business keeps its books in, so a Canadian company with US
 * nexus saw its US sales tax in dollars that were not the dollars owed, and
 * the UK VAT table could render euros beside notes that say £ — two
 * currencies on one legal declaration.
 *
 * The Canadian, US and UK screens name the books' currency instead, the one
 * their reports send. Their figures are read off the ledger and are never
 * converted, so "USD" on them relabeled a number: C$3.00 of Texas tax in
 * Canadian-dollar books was printed as US$3.00, which is neither what was
 * collected nor what is owed. The UK screen kept "GBP" a day longer and did
 * the same to a business with euro books and a UK registration. A true label
 * on an unconverted figure, until one is converted. What stays fixed is that every figure names a currency,
 * and a state's threshold names the dollar. Found on 8 December 2026.
 *
 * `omission.` figures are the exception and are meant to be in the books'
 * currency: they are sales that are *not* on the return, quoted from the
 * documents themselves before any conversion, and converting them would
 * claim a precision the return does not have for them.
 *
 * Read as source, because the defect is a missing argument and the thing
 * worth preventing is the next figure being added without one.
 */
test.each([
  ["vat-filing.tsx", "currency"],
  ["ca-tax.tsx", "currency"],
  ["us-sales-tax.tsx", "currency"],
  ["oss-return.tsx", '"EUR"'],
])("%s prints its figures in %s", async (file, named) => {
  const screen = await Bun.file(
    `${import.meta.dir}/../../web/src/routes/${file}`,
  ).text();

  /** Each `formatMoney(...)` call, to its own closing bracket. */
  const calls: string[] = [];
  for (let at = screen.indexOf("formatMoney("); at !== -1; ) {
    let depth = 0;
    let end = at + "formatMoney".length;
    do {
      if (screen[end] === "(") depth += 1;
      if (screen[end] === ")") depth -= 1;
      end += 1;
    } while (depth > 0 && end < screen.length);
    calls.push(screen.slice(at, end));
    at = screen.indexOf("formatMoney(", end);
  }
  expect(calls.length).toBeGreaterThan(0);

  const unnamed = calls.filter(
    (call) =>
      !call.includes(named) &&
      !call.includes("omission.") &&
      // A state's economic-nexus threshold is set in US dollars.
      !/threshold\.salesCents, "USD"\)$/.test(call),
  );
  expect(unnamed.map((c) => c.replace(/\s+/g, " ").slice(0, 70))).toEqual([]);
});
