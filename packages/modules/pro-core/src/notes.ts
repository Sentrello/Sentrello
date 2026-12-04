import {
  activeOrganizationId,
  requirePermission,
  requireSession,
} from "@sentrello/auth/hono";
import { and, asc, db, desc, eq, inArray, schema, sql } from "@sentrello/db";
import {
  type ListSpec,
  listParams,
  searchCondition,
} from "@sentrello/db/list-query";
import type { ModuleContext } from "@sentrello/module-sdk";
import { scoreFor } from "@sentrello/module-sdk";
import type { ProOnly } from "./helpers";
import { type Block, noteBlocks, noteSnippet } from "./rich-text";

/**
 * What a search over notes looks through, with the platform's escaping.
 *
 * The term went into `ilike` as typed, so a search for "50%" matched every
 * note with a 50 in it — "500 litres" included — and "a_b" matched "a b".
 */
const NOTE_TEXT: ListSpec = {
  search: [schema.notes.text],
  sortable: { createdAt: schema.notes.createdAt },
  defaultSort: { field: "createdAt", order: "desc" },
};

/**
 * Every note this business has written, read as the formatting says.
 *
 * Two things, and neither of them is a second note editor. Notes are written
 * where they have always been written — on the contact, the company or the
 * deal they are about, by the Free CRM's own route — and this reads them:
 *
 * - **A page of all of them**, searchable, with the formatting drawn. Notes
 *   are the one thing in a CRM that is written in sentences, and until now the
 *   only way to read one was to already know which record it was filed under.
 *   "The note about the boiler" is a question nobody could ask.
 * - **A line in the global search**, where a note's words are reduced to plain
 *   text — the degradation is the point. A search result is a single line of
 *   somebody else's chrome; asterisks and brackets leaking into it would be
 *   this feature making every other screen slightly worse.
 *
 * Writing stays exactly where it was. A second editor would be a second set of
 * rules about what a note may contain, and this module has already paid for
 * that lesson three times in one day.
 */

/** contact | company | deal — the words the CRM files a note under. */
const NAMED = [
  ["contact", schema.contacts],
  ["company", schema.companies],
  ["deal", schema.deals],
] as const;

/** Which of the CRM's pages a note's record is opened on. */
const OPENS: Record<string, string> = {
  contact: "contacts",
  company: "companies",
  deal: "deals",
};

interface NoteRow {
  id: string;
  entityType: string;
  entityId: string;
  text: string;
  createdAt: Date | null;
}

/**
 * What each note is filed against, by name.
 *
 * One query per kind rather than three joins: a note's entity is a type and an
 * id in two loose columns, not a foreign key, so there is nothing to join on
 * that Postgres could plan. Three `in (…)` lookups over a page of rows is the
 * dull version and it is fast enough at the size this product is for.
 */
async function namesFor(
  orgId: string,
  rows: NoteRow[],
): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  for (const [kind, table] of NAMED) {
    const ids = [
      ...new Set(
        rows
          .filter((row) => row.entityType === kind)
          .map((row) => row.entityId),
      ),
    ];
    if (!ids.length) continue;
    const found = await db
      .select({ id: table.id, name: table.name })
      .from(table)
      .where(and(eq(table.organizationId, orgId), inArray(table.id, ids)));
    for (const record of found) out.set(`${kind}:${record.id}`, record.name);
  }
  return out;
}

export function registerCrmNotes(ctx: ModuleContext, proOnly: ProOnly) {
  ctx.registerNav({
    id: "crm-notes",
    label: "Notes",
    icon: "clipboard",
    // After the three record pages and before the settings: it is reading, not
    // configuration, and it is the page somebody opens when they remember a
    // sentence and not who said it.
    order: 6,
    group: "Sales",
    parent: "crm",
    section: "Correspondence",
    requires: { crm: ["read"] },
  });

  ctx.app.get(
    "/api/crm/notes",
    requireSession(),
    requirePermission({ crm: ["read"] }),
    proOnly,
    async (c) => {
      const orgId = activeOrganizationId(c.get("session"));
      const q = (c.req.query("q") ?? "").trim();
      const order = c.req.query("order") === "asc" ? asc : desc;
      /**
       * The platform's own paging, rather than a third copy of the arithmetic.
       *
       * `Number("1e999")` is Infinity, and `Math.max(1, Infinity)` is Infinity
       * — so `?page=1e999` reached the database as `offset Infinity` and this
       * list answered 500 to a query string. `listParams` reads an integer or
       * keeps its default, which is what every other list in the product uses.
       */
      const params = listParams({
        page: c.req.query("page"),
        perPage: c.req.query("perPage"),
      });
      const page = params.page ?? 1;
      const perPage = params.perPage;

      /*
       * The organization filter is first and is never optional. A note is the
       * most candid thing anybody writes into this product, and `entityType`
       * and `entityId` are loose columns — an id from another business would
       * match the second half of this condition perfectly well on its own.
       */
      const where = q
        ? and(
            eq(schema.notes.organizationId, orgId),
            searchCondition(NOTE_TEXT, q),
          )
        : eq(schema.notes.organizationId, orgId);

      const [counted] = await db
        .select({ total: sql<number>`count(*)::int` })
        .from(schema.notes)
        .where(where);

      const rows = (await db
        .select({
          id: schema.notes.id,
          entityType: schema.notes.entityType,
          entityId: schema.notes.entityId,
          text: schema.notes.text,
          createdAt: schema.notes.createdAt,
        })
        .from(schema.notes)
        .where(where)
        /*
         * The id breaks the tie, running the same way. An import writes a
         * dozen notes in one instant, and ordered by the timestamp alone the
         * database put them in whatever order it found them — which moves
         * when one is edited — so a note read on page one came round again on
         * page three and another was never shown.
         */
        .orderBy(order(schema.notes.createdAt), order(schema.notes.id))
        .limit(perPage)
        .offset((page - 1) * perPage)) as NoteRow[];

      const names = await namesFor(orgId, rows);

      return c.json({
        notes: rows.map((row) => ({
          id: row.id,
          entityType: row.entityType,
          entityId: row.entityId,
          /** Null when the record has been deleted from under the note. */
          entityName: names.get(`${row.entityType}:${row.entityId}`) ?? null,
          opens: OPENS[row.entityType] ?? null,
          createdAt: row.createdAt,
          /** The formatting, as something a screen can draw without markup. */
          blocks: noteBlocks(row.text) as Block[],
        })),
        total: counted?.total ?? 0,
      });
    },
  );

  /**
   * Notes in the command palette.
   *
   * The subtitle is the plain-text reduction rather than the stored text: the
   * palette is one line of Core's own chrome, and a row reading
   * `**Urgent** — see [the quote](https://…)` would be this module leaking its
   * own conventions into a screen it does not own.
   */
  ctx.registerSearch({
    requires: { crm: ["read"] },
    find: async ({ organizationId, q, limit }) => {
      if (!ctx.entitled({ tier: "pro" })) return [];
      const rows = (await db
        .select({
          id: schema.notes.id,
          entityType: schema.notes.entityType,
          entityId: schema.notes.entityId,
          text: schema.notes.text,
          createdAt: schema.notes.createdAt,
        })
        .from(schema.notes)
        .where(
          and(
            eq(schema.notes.organizationId, organizationId),
            searchCondition(NOTE_TEXT, q),
          ),
        )
        .orderBy(desc(schema.notes.createdAt))
        .limit(limit)) as NoteRow[];

      const names = await namesFor(organizationId, rows);
      return rows.map((row) => ({
        kind: "Note",
        title: names.get(`${row.entityType}:${row.entityId}`) ?? "Note",
        subtitle: noteSnippet(row.text, 120),
        opens: {
          moduleId: OPENS[row.entityType] ?? "contacts",
          recordId: row.entityId,
        },
        // Against the note's own words, not the record's name: "boiler" is a
        // fragment of a sentence, and a contact actually called Boiler should
        // still come first.
        score: scoreFor(q, row.text) * 0.9,
      }));
    },
  });
}
