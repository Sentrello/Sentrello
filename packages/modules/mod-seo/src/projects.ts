import {
  activeOrganizationId,
  requirePermission,
  requireSession,
} from "@sentrello/auth/hono";
import {
  and,
  asc,
  db,
  eq,
  ilike,
  isNull,
  isUuid,
  schema,
  sql,
} from "@sentrello/db";
import {
  asChoice,
  asFlag,
  asIdOrNothing,
  asTextOrNothing,
} from "@sentrello/db/request-values";
import { asText } from "@sentrello/db/text-columns";
import type { ModuleContext, RouteContext } from "@sentrello/module-sdk";
import { type ModuleOnly, refuseUnwritable } from "./helpers";
import { domainOf } from "./provider";
import { keywords, projects } from "./schema";

/**
 * A site being worked on.
 *
 * For one business it is "our website" and there will be exactly one. For an
 * agency it is a client, and there will be twenty — which is the case that
 * decides the shape, because an agency needs client A's keywords kept away
 * from client B's without anybody having to remember to filter.
 *
 * Everything else in this module hangs off one of these for that reason: a
 * keyword, an audit, a report and a bill all belong to a project, so "what did
 * we spend on this client" and "send this client their report" are the same
 * query with a different column.
 */
/**
 * A schedule, or none.
 *
 * Anything unrecognised is off, deliberately: a typo in a body must not turn
 * into a standing instruction to spend somebody's money every week.
 */
function cadence(value: unknown, field: string): "off" | "weekly" | "monthly" {
  return asChoice(value, field, ["off", "weekly", "monthly"], "off");
}

export function registerProjects(ctx: ModuleContext, moduleOnly: ModuleOnly) {
  /**
   * Who a site is for.
   *
   * `contactId` has been on a project since it was written — the agency case
   * the module's own comment describes, and what erasure follows when a client
   * asks to be forgotten — and no screen could ever set it, because there was
   * nothing for a picker to read. The CRM's own list is gated on `crm: read`,
   * which somebody whose whole job is this module has no reason to hold.
   *
   * Names only. The rest of a contact is the CRM's business.
   *
   * Searchable, because five hundred alphabetically is not a list a business
   * with ten thousand contacts can find anybody in — the first five hundred
   * names all begin with A, and the client being picked does not.
   */
  ctx.app.get(
    "/api/seo/contacts",
    requireSession(),
    requirePermission({ seo: ["update"] }),
    moduleOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const query = (c.req.query("q") ?? "").trim();
      const rows = await db
        .select({
          id: schema.contacts.id,
          name: schema.contacts.name,
        })
        .from(schema.contacts)
        .where(
          query
            ? and(
                eq(schema.contacts.organizationId, orgId),
                ilike(
                  schema.contacts.name,
                  `%${query.replace(/[\\%_]/g, "\\$&")}%`,
                ),
              )
            : eq(schema.contacts.organizationId, orgId),
        )
        .orderBy(asc(schema.contacts.name))
        .limit(500);
      return c.json({ contacts: rows, more: rows.length === 500 });
    },
  );

  ctx.app.get(
    "/api/seo/projects",
    requireSession(),
    requirePermission({ seo: ["read"] }),
    moduleOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const rows = await db
        .select()
        .from(projects)
        .where(
          and(
            eq(projects.organizationId, orgId),
            ...(c.req.query("archived") === "yes"
              ? []
              : [isNull(projects.archivedAt)]),
          ),
        )
        .orderBy(asc(projects.name));

      /**
       * How many keywords each has, and how they are doing.
       *
       * One grouped query rather than one per project: an agency with thirty
       * clients would otherwise make thirty round trips to draw a list, and
       * the list is the first thing they see every morning.
       */
      const counts = rows.length
        ? await db
            .select({
              projectId: keywords.projectId,
              total: sql<number>`count(*)::int`,
              tracked: sql<number>`count(*) filter (where ${keywords.tracked})::int`,
            })
            .from(keywords)
            .where(eq(keywords.organizationId, orgId))
            .groupBy(keywords.projectId)
        : [];

      /**
       * The average position across each project's tracked keywords, as of the
       * most recent check.
       *
       * `distinct on` so one keyword contributes once however many times it
       * has been checked — without it a keyword tracked daily for a year would
       * outweigh one added last week by three hundred and sixty five.
       */
      const positions = rows.length
        ? await db.execute(sql`
            select k.project_id as "projectId",
                   avg(r.position)::numeric as "average",
                   count(*) filter (where r.position <= 3)::int as "topThree",
                   count(*) filter (where r.position <= 10)::int as "topTen"
            from (
              select distinct on (keyword_id) keyword_id, position
              from seo.rankings
              where organization_id = ${orgId}
              order by keyword_id, checked_at desc
            ) r
            join seo.keywords k on k.id = r.keyword_id
            where k.tracked
            group by k.project_id
          `)
        : [];

      const byProject = new Map(
        (
          positions as unknown as {
            projectId: string;
            average: string | null;
            topThree: number;
            topTen: number;
          }[]
        ).map((row) => [row.projectId, row]),
      );

      return c.json({
        projects: rows.map((row) => {
          const count = counts.find((entry) => entry.projectId === row.id);
          const rank = byProject.get(row.id);
          return {
            ...row,
            keywords: count?.total ?? 0,
            tracked: count?.tracked ?? 0,
            averagePosition: rank?.average ? Number(rank.average) : null,
            topThree: rank?.topThree ?? 0,
            topTen: rank?.topTen ?? 0,
          };
        }),
      });
    },
  );

  ctx.app.post(
    "/api/seo/projects",
    requireSession(),
    requirePermission({ seo: ["create"] }),
    moduleOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const body = (await c.req.json().catch(() => ({}))) as Record<
        string,
        unknown
      >;

      const domain = readDomain(body.domain);
      if (typeof domain !== "string") {
        return c.json({ error: domain.error }, 400);
      }
      const name = asText(body.name, "name").trim().slice(0, 120) || domain;

      const contactId = body.contactId
        ? await ownedContact(orgId, asText(body.contactId, "contactId"))
        : null;
      if (body.contactId && !contactId) {
        return c.json({ error: "that is not a contact of yours" }, 404);
      }

      // Read before the write: the catch below answers every failure as a
      // duplicate, and an unreadable field is not one.
      const location = text(body.location, 80, "location");
      const language = text(body.language, 10, "language");

      // Read before the try: its catch answers every failure as a duplicate.
      const device = asChoice(
        body.device,
        "device",
        ["desktop", "mobile"],
        "desktop",
      );
      const linkCadence = cadence(body.linkCadence, "linkCadence");
      const aiCadence = cadence(body.aiCadence, "aiCadence");

      try {
        const [made] = await db
          .insert(projects)
          .values({
            organizationId: orgId,
            name,
            domain,
            contactId,
            location,
            language,
            device,
            linkCadence,
            aiCadence,
          })
          .returning();
        return c.json({ project: made }, 201);
      } catch {
        return c.json(
          { error: "you already have that site under that name" },
          409,
        );
      }
    },
  );

  ctx.app.put(
    "/api/seo/projects/:id",
    requireSession(),
    requirePermission({ seo: ["update"] }),
    moduleOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const id = c.req.param("id") ?? "";
      const body = (await c.req.json().catch(() => ({}))) as Record<
        string,
        unknown
      >;

      /*
       * The site is fixed: every ranking was measured against it, and a
       * project for another site is another project. Sent here, as the
       * create takes it, it was answered 200 and kept as it was.
       */
      refuseUnwritable(body, {
        domain:
          "is fixed — every ranking was measured against it; add a project for the other site",
      });
      const patch: Record<string, unknown> = {};
      if (body.name !== undefined) {
        patch.name = text(body.name, 120, "name");
        // Emptied, it reached a NOT NULL column and answered 500.
        if (!patch.name) {
          return c.json({ error: "name cannot be empty" }, 400);
        }
      }
      if (body.location !== undefined)
        patch.location = text(body.location, 80, "location");
      if (body.language !== undefined)
        patch.language = text(body.language, 10, "language");
      if (body.device !== undefined) {
        patch.device = asChoice(body.device, "device", ["desktop", "mobile"]);
      }
      if (body.linkCadence !== undefined) {
        patch.linkCadence = cadence(body.linkCadence, "linkCadence");
      }
      if (body.aiCadence !== undefined)
        patch.aiCadence = cadence(body.aiCadence, "aiCadence");
      // Who it is for can change hands, as on the way in: one of ours, or nobody.
      if (body.contactId !== undefined) {
        const wanted = asText(body.contactId, "contactId").trim();
        const contactId = wanted ? await ownedContact(orgId, wanted) : null;
        if (wanted && !contactId) {
          return c.json({ error: "that is not a contact of yours" }, 404);
        }
        patch.contactId = contactId;
      }
      if (body.archived !== undefined) {
        /**
         * Archived, never deleted, and the rankings stay.
         *
         * An agency that stops working for a client still has to be able to
         * answer what happened while they did — and a client who comes back in
         * six months should find their history where they left it.
         */
        patch.archivedAt = asFlag(body.archived, "archived")
          ? new Date()
          : null;
      }

      const [saved] = await db
        .update(projects)
        .set(patch)
        .where(and(eq(projects.id, id), eq(projects.organizationId, orgId)))
        .returning();
      if (!saved) return c.json({ error: "not found" }, 404);
      return c.json({ project: saved });
    },
  );
}

/** A project this business owns, for every other route in the module. */
export async function ownedProject(
  organizationId: string,
  id: unknown,
): Promise<typeof projects.$inferSelect | null> {
  // An id or a 400: `String({})` reached the uuid column and answered 500.
  const wanted = asIdOrNothing(id, "projectId");
  if (!wanted) return null;
  const [row] = await db
    .select()
    .from(projects)
    .where(
      and(eq(projects.id, wanted), eq(projects.organizationId, organizationId)),
    )
    .limit(1);
  return row ?? null;
}

/**
 * A domain somebody typed, however they typed it.
 *
 * People paste `https://www.acme.com/about?utm_source=x`. What is meant is
 * `acme.com`, and refusing the paste rather than reading it is how a setup
 * screen becomes something people give up on.
 */
export function readDomain(value: unknown): string | { error: string } {
  const raw = (asTextOrNothing(value, "domain") ?? "").trim().toLowerCase();
  if (!raw) return { error: "which website" };

  const withScheme = /^https?:\/\//.test(raw) ? raw : `https://${raw}`;
  const host = domainOf(withScheme);
  if (!host || !host.includes("."))
    return { error: "that is not a website address" };
  if (host.length > 253) return { error: "that is not a website address" };
  return host;
}

async function ownedContact(
  organizationId: string,
  id: string,
): Promise<string | null> {
  // A uuid column refuses a malformed value with an error, not an empty row, so
  // a stale or hand-typed id would be a 500 rather than "no such client".
  if (!isUuid(id)) return null;
  const [row] = await db
    .select({ id: schema.contacts.id })
    .from(schema.contacts)
    .where(
      and(
        eq(schema.contacts.id, id),
        eq(schema.contacts.organizationId, organizationId),
      ),
    )
    .limit(1);
  return row?.id ?? null;
}

function text(value: unknown, max: number, field: string): string | null {
  // `asText`, not `String`: an object was stored as "[object Object]", and a
  // list of one as its element.
  const out = asText(value, field).trim().slice(0, max);
  return out === "" ? null : out;
}
