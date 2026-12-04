import { expect, test } from "bun:test";

/**
 * Columns and routes that worked, and screens that could not reach them.
 *
 * This is the module's own instance of the project's commonest bug, found
 * five times over on 2026-09-27. `attribs` drove the import and the segment
 * builder and `PATCH` took it, and the editor showed Email, Name, Lists.
 * Bounces were recorded, acted on, and readable by nothing. A campaign's
 * From name and address were stored, accepted and preferred by the sender,
 * and unsettable. Import was a paste box on the first screen a new customer
 * meets. And the opt-in mail could be sent by a stranger on a website and by
 * nobody inside the business.
 *
 * The routes and the bundle build into different artefacts, so this reads
 * the bundle as text — `spending-ui.test.ts` in the SEO module does the same
 * and for the same reason. Crude, and it catches what actually happens:
 * somebody adds the column, wires the route, and stops.
 */

const ui = () => Bun.file(`${import.meta.dir}/../ui/src/index.tsx`).text();

test("an unconfirmed subscriber can be asked again, one at a time", async () => {
  const source = await ui();

  expect(source).toContain(
    "`/api/newsletter/subscribers/${person.id}/confirmation`",
  );
  // Offered only where there is something to confirm and the address is not
  // blocklisted, which is what the route itself refuses.
  expect(source).toContain(
    'person.lists.some((l) => l.status === "unconfirmed")',
  );
});

test("a whole list of people waiting can be asked again", async () => {
  const source = await ui();

  expect(source).toContain("`/api/newsletter/lists/${id}/confirmations`");
  // A press sends a hundred and says how many are left, so nobody assumes
  // the other three thousand went.
  expect(source).toContain("still waiting — press it again");
});

test("the editor shows and saves what else is known about a person", async () => {
  const source = await ui();

  // The fields the segment builder filters on, on the one screen that is
  // about a person — invisible there since the module was written.
  expect(source).toContain("Object.entries(person.attribs ?? {})");
  expect(source).toContain("attribs: Object.fromEntries(");
});

test("the bounce log is readable, whole and per person", async () => {
  const source = await ui();

  // Settings → Bounces could set the rules and never see what they acted on.
  expect(source).toContain("function BounceLog()");
  expect(source).toContain("<BounceLog />");
  // And the one screen where "why did you stop mailing me" is asked.
  expect(source).toContain(
    "`/api/newsletter/bounces?subscriberId=${person.id}`",
  );
});

test("a campaign can say who it comes from", async () => {
  const source = await ui();

  // Both columns existed, PATCH took both, and `sending.ts` preferred the
  // address — which made the per-from-address SMTP round-robin decorative.
  expect(source).toContain("save.mutate({ fromName: draft.fromName })");
  expect(source).toContain("save.mutate({ fromEmail: draft.fromEmail })");
});

test("a spreadsheet can arrive as a file, not only as a paste", async () => {
  const source = await ui();

  // The first screen a new customer meets, and a paste box is where they
  // decide the product is a toy. Read in the browser and sent as the text
  // the route already takes, so there is one import path and one set of
  // rules.
  expect(source).toContain('accept=".csv,text/csv"');
  // As bytes, decoded whatever saved them, so a UTF-16 or Windows-1252 list
  // reads as written.
  expect(source).toContain(
    "setCsv(decodeSpreadsheet(await file.arrayBuffer()));",
  );
});

test("a campaign that stopped itself says so on the row", async () => {
  const source = await ui();

  /*
   * The sender can now pause a campaign after enough failures, which is only
   * an improvement if somebody is told. "Paused" on its own sends them
   * hunting through logs for a mail server that stopped answering an hour
   * ago; the reason names the count and quotes the last error.
   */
  expect(source).toContain("{campaign.pausedReason}");
  expect(source).toContain("pausedReason: string | null");
});

test("the multi-list form builder and the name toggle are on a screen", async () => {
  const source = await ui();

  /*
   * `formHtml` has existed since the module was written and nothing called
   * it, so "build one, choose the lists a signup joins" was true of a
   * function and of no screen. And `askName` was hardcoded true in the embed
   * config, so "the builder tells you which of the two you have" described a
   * choice nobody could make.
   */
  expect(source).toContain("function OneFormManyLists(");
  expect(source).toContain("/api/newsletter/forms/html?${query}");
  expect(source).toContain("lists: chosen.join()");
  // The per-list setting, where a list is edited.
  expect(source).toContain("Ask for a name on this list");
  expect(source).toContain("askName,");
});
