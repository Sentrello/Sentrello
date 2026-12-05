import {
  activeOrganizationId,
  requirePermission,
  requireSession,
} from "@sentrello/auth/hono";
import { and, asc, db, desc, eq, ilike, inArray, or, sql } from "@sentrello/db";
import { asNumber } from "@sentrello/db/request-values";
import { asText } from "@sentrello/db/text-columns";
import type { ModuleContext, RouteContext } from "@sentrello/module-sdk";
import {
  campaigns,
  lists,
  segments,
  subscribers,
  subscriptions,
} from "./schema";

/**
 * Segments: "who, among the people who can be written to".
 *
 * The reference's segmentation is an arbitrary SQL expression typed into a
 * screen and run by the database. We refused to build that — it is an
 * injection surface, it exposes the schema, and the person who owns a mailing
 * list does not write SQL — and this is the honest replacement. A segment is
 * a structured rule tree over the fields the module already stores: the
 * subscriber's email, their name, and their `attribs`. The tree is validated
 * against a closed set of fields and operators, and compiled here into a
 * parameterised query. Nothing anybody types is ever part of the SQL text:
 * attribute keys and values travel as bind parameters, operators come from a
 * dictionary this file owns.
 *
 * And a segment only ever narrows. The consent conditions — enabled, not
 * unsubscribed, confirmed where the list demands it — are applied by
 * `audienceIds` outside and after the segment's own condition, so no rule
 * tree, however written, widens a send past the people who agreed to one.
 */

/** One comparison: a field, an operator, and (usually) a value. */
export interface SegmentRule {
  field: string;
  op: string;
  value?: string;
}

/** All-of or any-of a set of rules and nested groups. */
export interface SegmentGroup {
  match: "all" | "any";
  rules: (SegmentRule | SegmentGroup)[];
}

/** The compiled shape drizzle's builders hand around. */
type Condition = ReturnType<typeof sql>;

/** Operators that compare text, valid on every field. */
const STRING_OPS = new Set(["is", "is_not", "contains", "starts_with"]);
/**
 * Operators that compare numbers — attribute fields only.
 *
 * Asked with `Object.hasOwn`, never `in`: `in` also finds what every object
 * inherits, so an operator called "constructor" passed the validator and
 * reached the query as a function, and the preview answered with a 500.
 */
const NUMBER_OPS: Record<string, string> = {
  gt: ">",
  gte: ">=",
  lt: "<",
  lte: "<=",
};
/** Whether the attribute is there at all — attribute fields only. */
const PRESENCE_OPS = new Set(["exists", "missing"]);

/** The two fields that are columns rather than attributes. */
const COLUMNS = { email: subscribers.email, name: subscribers.name } as const;

/** How deep groups may nest, and how many rules one segment may carry. */
const MAX_DEPTH = 4;
const MAX_RULES = 50;

const isGroup = (node: SegmentRule | SegmentGroup): node is SegmentGroup =>
  "rules" in node;

/**
 * Why a definition cannot be used, or null when it can.
 *
 * Everything the compiler assumes is checked here first, so the compiler can
 * be plain: fields are known, operators fit their field, values are present
 * where the operator needs one and numeric where it compares numbers.
 */
/**
 * A segment somebody sent, as the group it was checked to be, or why it is
 * not one. The routes store and count what this returns, never the raw body.
 */
export function readSegment(node: unknown): SegmentGroup | string {
  return invalidSegment(node) ?? (node as SegmentGroup);
}

export function invalidSegment(
  node: unknown,
  depth = 0,
  budget = { rules: 0 },
): string | null {
  if (depth > MAX_DEPTH) return "that segment nests too deeply";
  if (typeof node !== "object" || node === null) {
    return "a segment is a group of rules";
  }
  const group = node as SegmentGroup;
  if (group.match !== "all" && group.match !== "any") {
    return 'a group matches "all" or "any" of its rules';
  }
  if (!Array.isArray(group.rules) || group.rules.length === 0) {
    return "a group needs at least one rule";
  }
  for (const rule of group.rules) {
    if (typeof rule !== "object" || rule === null) return "not a rule";
    if (isGroup(rule)) {
      const why = invalidSegment(rule, depth + 1, budget);
      if (why) return why;
      continue;
    }
    budget.rules += 1;
    if (budget.rules > MAX_RULES) return "that segment has too many rules";

    const { field, op, value } = rule;
    if (typeof field !== "string") return "a rule names a field";
    const attribKey = field.startsWith("attribs.") ? field.slice(8) : null;
    if (!attribKey && !Object.hasOwn(COLUMNS, field)) {
      return `"${field}" is not a field a segment can use`;
    }
    if (
      attribKey !== null &&
      (attribKey.length === 0 || attribKey.length > 100)
    ) {
      return "that attribute name will not do";
    }

    if (typeof op !== "string") return "a rule names how to compare";
    const numeric = Object.hasOwn(NUMBER_OPS, op);
    const presence = PRESENCE_OPS.has(op);
    if (!numeric && !presence && !STRING_OPS.has(op)) {
      return `"${op}" is not a comparison a segment can make`;
    }
    if ((numeric || presence) && !attribKey) {
      return `"${op}" only works on an attribute`;
    }

    if (presence) continue;
    if (typeof value !== "string" || value.length === 0) {
      return "that rule needs a value to compare against";
    }
    if (value.length > 200) return "that value is too long to compare";
    if (numeric && !/^-?\d+(\.\d+)?$/.test(value)) {
      return `"${op}" compares numbers, and "${value}" is not one`;
    }
  }
  return null;
}

/** `%` and `_` in what somebody typed are characters, not wildcards. */
const escapeLike = (value: string) =>
  value.replace(/[\\%_]/g, (ch) => `\\${ch}`);

/** Text an attribute key holds — a bind parameter, never part of the SQL. */
const attribText = (key: string) => sql`(${subscribers.attribs} ->> ${key})`;

/** Only a value that is a number gets compared as one; anything else fails. */
const NUMERIC = "^-?[0-9]+([.][0-9]+)?$";

/**
 * One rule as one parameterised condition.
 *
 * Every user-supplied string — the attribute key, the value — is a bind
 * parameter. The only text spliced into the query is an operator looked up in
 * this file's own dictionary.
 */
function ruleCondition(rule: SegmentRule): Condition {
  const { field, op } = rule;
  const value = rule.value ?? "";
  const attribKey = field.startsWith("attribs.") ? field.slice(8) : null;

  if (op === "exists" && attribKey !== null) {
    return sql`${subscribers.attribs} ? ${attribKey}`;
  }
  if (op === "missing" && attribKey !== null) {
    return sql`not (${subscribers.attribs} ? ${attribKey})`;
  }
  if (Object.hasOwn(NUMBER_OPS, op) && attribKey !== null) {
    const text = attribText(attribKey);
    // Text first: an attribute holding "tall" must not blow up a cast, it
    // must simply not be a number that compares.
    return sql`(${text} ~ ${NUMERIC} and (${text})::numeric ${sql.raw(
      NUMBER_OPS[op] ?? "=",
    )} ${asNumber(value, "value")})`;
  }

  const subject =
    attribKey !== null ? attribText(attribKey) : COLUMNS[field as "email"];
  switch (op) {
    case "is":
      return sql`lower(coalesce(${subject}, '')) = lower(${value})`;
    case "is_not":
      return sql`lower(coalesce(${subject}, '')) <> lower(${value})`;
    case "starts_with":
      return sql`${subject} ilike ${`${escapeLike(value)}%`}`;
    default:
      // "contains" — the validator admits nothing else this far.
      return sql`${subject} ilike ${`%${escapeLike(value)}%`}`;
  }
}

/** The whole tree as one condition: and-of for "all", or-of for "any". */
export function segmentCondition(group: SegmentGroup): Condition {
  const parts = group.rules.map((rule) =>
    isGroup(rule) ? segmentCondition(rule) : ruleCondition(rule),
  );
  const joined = group.match === "any" ? or(...parts) : and(...parts);
  // A validated group is never empty, but the builders' types allow it.
  return (joined ?? sql`false`) as Condition;
}

/**
 * Who would actually be written to: the send's own selection, in one place.
 *
 * This is the query `recipientsFor` runs when a campaign starts and the query
 * the preview count runs when somebody is deciding whether to press send —
 * one function, so the number shown can never drift from the send.
 *
 * The consent conditions live here, around and after any segment: only
 * enabled subscribers, only confirmed subscriptions on any list,
 * never the unsubscribed. `narrow` can only shrink what those conditions
 * allow, because it is AND-ed inside them.
 */
export async function audienceIds(
  organizationId: string,
  chosen: { listId: string; optin: string }[],
  narrow?: Condition,
): Promise<string[]> {
  if (chosen.length === 0) return [];

  const rows = await db
    .selectDistinct({ subscriberId: subscriptions.subscriberId })
    .from(subscriptions)
    .innerJoin(subscribers, eq(subscribers.id, subscriptions.subscriberId))
    .where(
      and(
        eq(subscriptions.organizationId, organizationId),
        eq(subscribers.organizationId, organizationId),
        eq(subscribers.status, "enabled"),
        /*
         * Confirmed only, on either kind of list.
         *
         * A single opt-in list confirms a newcomer at once, so the only
         * unconfirmed rows on one are somebody coming back after a stop —
         * unconfirmed on purpose until their inbox answers, because anybody can
         * type an address into a form — and people who never answered while the
         * list was double opt-in. Writing to either undid the point of asking:
         * a stranger re-subscribing an address put it back into the next send.
         */
        inArray(
          subscriptions.listId,
          chosen.map((l) => l.listId),
        ),
        eq(subscriptions.status, "confirmed"),
        narrow,
      ),
    );

  return rows.map((r) => r.subscriberId);
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function registerSegments(ctx: ModuleContext) {
  ctx.app.get(
    "/api/newsletter/segments",
    requireSession(),
    requirePermission({ newsletter: ["read"] }),
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const q = (c.req.query("q") ?? "").trim();
      const perPage = Math.min(
        100,
        Math.max(10, Number.parseInt(c.req.query("perPage") ?? "50", 10) || 50),
      );
      const page = Math.max(
        1,
        Number.parseInt(c.req.query("page") ?? "1", 10) || 1,
      );

      // The same allow-list shape every list screen here uses: a sort field
      // from the browser is never interpolated, only looked up.
      const direction = c.req.query("order") === "desc" ? desc : asc;
      const sortFields = {
        name: direction(segments.name),
        createdAt: direction(segments.createdAt),
      };
      const sortKey = c.req.query("sort") ?? "name";
      const ordering = Object.hasOwn(sortFields, sortKey)
        ? sortFields[sortKey as keyof typeof sortFields]
        : sortFields.name;

      const where = and(
        eq(segments.organizationId, orgId),
        q ? ilike(segments.name, `%${escapeLike(q)}%`) : undefined,
      );

      const [counted] = await db
        .select({ total: sql<number>`count(*)::int` })
        .from(segments)
        .where(where);
      const rows = await db
        .select()
        .from(segments)
        .where(where)
        // The id behind the sort, so rows sharing a value keep one order
        // across pages and an offset never shows one twice or skips another.
        .orderBy(ordering, direction(segments.id))
        .limit(perPage)
        .offset((page - 1) * perPage);

      return c.json({
        segments: rows,
        total: counted?.total ?? rows.length,
        page,
        perPage,
      });
    },
  );

  /**
   * What the builder can offer: the attributes actually in this business's
   * subscriber data, with the kind most of their values hold.
   *
   * This is what makes the screen usable by the person who owns the list — a
   * menu of real choices, read from `attribs`, rather than a blank field that
   * assumes they remember what they imported.
   */
  ctx.app.get(
    "/api/newsletter/segments/fields",
    requireSession(),
    requirePermission({ newsletter: ["read"] }),
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const found = await db.execute<{
        key: string;
        kind: string;
        total: number;
      }>(sql`
        select k as key, jsonb_typeof(${subscribers.attribs} -> k) as kind,
               count(*)::int as total
        from ${subscribers},
             lateral jsonb_object_keys(${subscribers.attribs}) as k
        where ${subscribers.organizationId} = ${orgId}
        group by 1, 2
        order by 1
      `);

      // One entry per key, under its most common kind.
      const rows = [...found] as { key: string; kind: string; total: number }[];
      const byKey = new Map<string, { kind: string; total: number }>();
      for (const row of rows) {
        const held = byKey.get(row.key);
        if (!held || row.total > held.total) {
          byKey.set(row.key, { kind: row.kind, total: row.total });
        }
      }
      return c.json({
        fields: [
          { field: "email", label: "Email", kind: "string" },
          { field: "name", label: "Name", kind: "string" },
          ...[...byKey.entries()].map(([key, held]) => ({
            field: `attribs.${key}`,
            label: key,
            kind: held.kind === "number" ? "number" : "string",
          })),
        ],
      });
    },
  );

  /**
   * "This would reach N people" — before anything is saved or sent.
   *
   * Counted through `audienceIds`, the same function a send selects with, so
   * the number is the send's number: consent applied, duplicates collapsed.
   * With no lists named it counts across every unarchived list, which is what
   * a segment being drafted on its own screen can honestly claim to reach.
   */
  ctx.app.post(
    "/api/newsletter/segments/preview",
    requireSession(),
    requirePermission({ newsletter: ["read"] }),
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const body = (await c.req.json().catch(() => ({}))) as {
        definition?: unknown;
        listIds?: unknown;
      };
      const definition = readSegment(body.definition);
      if (typeof definition === "string") {
        return c.json({ error: definition }, 400);
      }

      const asked = Array.isArray(body.listIds)
        ? body.listIds.filter((id) => typeof id === "string" && UUID.test(id))
        : null;
      const chosen = await db
        .select({ listId: lists.id, optin: lists.optin })
        .from(lists)
        .where(
          and(
            eq(lists.organizationId, orgId),
            eq(lists.archived, false),
            asked ? inArray(lists.id, asked) : undefined,
          ),
        );

      const people = await audienceIds(
        orgId,
        chosen,
        segmentCondition(definition),
      );
      return c.json({ total: people.length });
    },
  );

  ctx.app.post(
    "/api/newsletter/segments",
    requireSession(),
    requirePermission({ newsletter: ["create"] }),
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const body = (await c.req.json().catch(() => ({}))) as {
        name?: unknown;
        definition?: unknown;
      };
      const name = asText(body.name, "name").trim();
      if (!name) return c.json({ error: "a segment needs a name" }, 400);
      const definition = readSegment(body.definition);
      if (typeof definition === "string") {
        return c.json({ error: definition }, 400);
      }

      try {
        const [made] = await db
          .insert(segments)
          .values({
            organizationId: orgId,
            name,
            // Spread: the column is typed as any object, which an interface is not.
            definition: { ...definition },
          })
          .returning();
        return c.json({ segment: made }, 201);
      } catch {
        return c.json({ error: "a segment with that name exists" }, 409);
      }
    },
  );

  ctx.app.patch(
    "/api/newsletter/segments/:id",
    requireSession(),
    requirePermission({ newsletter: ["update"] }),
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const id = c.req.param("id") ?? "";
      if (!UUID.test(id)) return c.json({ error: "not found" }, 404);
      const body = (await c.req.json().catch(() => ({}))) as {
        name?: unknown;
        definition?: unknown;
      };

      const patch: Record<string, unknown> = { updatedAt: new Date() };
      if (body.name !== undefined) {
        const name = asText(body.name, "name").trim();
        if (!name) return c.json({ error: "a segment needs a name" }, 400);
        patch.name = name;
      }
      if (body.definition !== undefined) {
        const definition = readSegment(body.definition);
        if (typeof definition === "string") {
          return c.json({ error: definition }, 400);
        }
        patch.definition = definition;
      }

      try {
        const [updated] = await db
          .update(segments)
          .set(patch)
          .where(and(eq(segments.id, id), eq(segments.organizationId, orgId)))
          .returning();
        if (!updated) return c.json({ error: "not found" }, 404);
        return c.json({ segment: updated });
      } catch {
        return c.json({ error: "a segment with that name exists" }, 409);
      }
    },
  );

  ctx.app.delete(
    "/api/newsletter/segments/:id",
    requireSession(),
    requirePermission({ newsletter: ["delete"] }),
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const id = c.req.param("id") ?? "";
      if (!UUID.test(id)) return c.json({ error: "not found" }, 404);

      /**
       * Not while a campaign still means to use it.
       *
       * A send whose segment vanished underneath it would either widen to
       * the whole list — the one thing a segment must never do — or go to
       * nobody. Refusing here keeps both from arising; a finished campaign's
       * reference is history and does not hold the segment hostage.
       */
      const [using] = await db
        .select({ name: campaigns.name })
        .from(campaigns)
        .where(
          and(
            eq(campaigns.organizationId, orgId),
            eq(campaigns.segmentId, id),
            inArray(campaigns.status, [
              "draft",
              "scheduled",
              "running",
              "paused",
            ]),
          ),
        )
        .limit(1);
      if (using) {
        return c.json(
          { error: `the campaign "${using.name}" still uses this segment` },
          409,
        );
      }

      const [gone] = await db
        .delete(segments)
        .where(and(eq(segments.id, id), eq(segments.organizationId, orgId)))
        .returning();
      if (!gone) return c.json({ error: "not found" }, 404);
      return c.json({ ok: true });
    },
  );
}
