import { randomBytes, randomInt } from "node:crypto";
import {
  activeOrganizationId,
  requirePermission,
  requireSession,
} from "@sentrello/auth/hono";
import { and, asc, db, desc, eq, inArray, isNull, sql } from "@sentrello/db";
import { asFlag, asNumber } from "@sentrello/db/request-values";
import { record } from "@sentrello/db/security-events";
import { asText } from "@sentrello/db/text-columns";
import { dayFrom, demandDay } from "@sentrello/db/timezone";
import type { ModuleContext, RouteContext } from "@sentrello/module-sdk";
import { secrets } from "@sentrello/module-sdk";
import { refuseUnwritable } from "./helpers";
import { readHost, readKey, safeDestination } from "./safety";
import {
  clicks,
  domains,
  folders,
  link as linkTable,
  linkTags,
  tags,
} from "./schema";

/**
 * Making and keeping links.
 *
 * The management half — everything here needs a session and a permission, and
 * none of it is reachable by a stranger. The one route the public sees lives
 * in `redirect.ts` and shares nothing with this but the table.
 */
export function registerLinks(ctx: ModuleContext) {
  ctx.app.get(
    "/api/links",
    requireSession(),
    requirePermission({ links: ["read"] }),
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const folderId = c.req.query("folderId");
      /**
       * Narrowing by tag, which is most of the point of having tags.
       *
       * A tag crosses folders — one campaign runs in several of them — so
       * filtering by folder cannot answer "everything in the spring push".
       * Done in the database rather than over the rows already fetched,
       * because a filter applied after paging pages the wrong set: page one
       * of two hundred links, then two of them kept, and the count under the
       * list disagreeing with what is on it.
       */
      const tagId = c.req.query("tagId");
      const search = (c.req.query("q") ?? "").trim();

      /**
       * The list machinery's contract, on top of what this route always
       * took: `sort`/`order` from an allow-list, `page`/`perPage`, and a
       * `total` beside the rows. A caller that never asks for a page — the
       * analytics screen's link picker — still gets the old answer, capped
       * the same way it always was.
       */
      const paged = c.req.query("page") ?? c.req.query("perPage");
      const perPage = paged
        ? Math.min(
            100,
            Math.max(
              1,
              Number.parseInt(c.req.query("perPage") ?? "25", 10) || 25,
            ),
          )
        : 500;
      const page = Math.max(
        1,
        Number.parseInt(c.req.query("page") ?? "1", 10) || 1,
      );
      const direction = c.req.query("order") === "asc" ? asc : desc;
      const sortFields = {
        createdAt: direction(linkTable.createdAt),
        key: direction(linkTable.key),
      };
      const sortKey = c.req.query("sort") ?? "createdAt";
      const ordering = Object.hasOwn(sortFields, sortKey)
        ? sortFields[sortKey as keyof typeof sortFields]
        : sortFields.createdAt;

      const where = and(
        eq(linkTable.organizationId, orgId),
        ...(folderId ? [eq(linkTable.folderId, folderId)] : []),
        ...(tagId
          ? [
              inArray(
                linkTable.id,
                db
                  .select({ id: linkTags.linkId })
                  .from(linkTags)
                  .where(eq(linkTags.tagId, tagId)),
              ),
            ]
          : []),
        ...(c.req.query("archived") === "yes"
          ? []
          : [isNull(linkTable.archivedAt)]),
        ...(search
          ? [
              sql`(${linkTable.key} ilike ${`%${search}%`} or ${linkTable.url} ilike ${`%${search}%`})`,
            ]
          : []),
      );

      const [rows, [counted]] = await Promise.all([
        db
          .select()
          .from(linkTable)
          .where(where)
          // The id behind the sort, or links made in one import trade places
          // between pages and one of them is never shown.
          .orderBy(ordering, direction(linkTable.id))
          .limit(perPage)
          .offset(paged ? (page - 1) * perPage : 0),
        db
          .select({ total: sql<number>`count(*)::int` })
          .from(linkTable)
          .where(where),
      ]);

      /**
       * The number beside each link, which is the only reason anybody opens
       * this screen.
       *
       * One grouped query rather than one per link: a business with two
       * hundred links would otherwise make two hundred round trips to draw a
       * list, and the list is the first thing they see.
       */
      const ids = rows.map((row) => row.id);
      const counts = ids.length
        ? await db
            .select({
              linkId: clicks.linkId,
              clicks: sql<number>`count(*)::int`,
              people: sql<number>`count(distinct ${clicks.visitorHash})::int`,
            })
            .from(clicks)
            .where(
              and(
                eq(clicks.organizationId, orgId),
                inArray(clicks.linkId, ids),
                // Robots are counted and kept apart everywhere: a link pasted
                // into a chat window is fetched by that window for a preview.
                sql`${clicks.device} <> 'bot'`,
              ),
            )
            .groupBy(clicks.linkId)
        : [];
      const byLink = new Map(counts.map((row) => [row.linkId, row]));

      const [domainRows, tagRows, folderRows] = await Promise.all([
        db.select().from(domains).where(eq(domains.organizationId, orgId)),
        ids.length
          ? db.select().from(linkTags).where(inArray(linkTags.linkId, ids))
          : [],
        db.select().from(folders).where(eq(folders.organizationId, orgId)),
      ]);

      return c.json({
        links: rows.map((row) => ({
          ...withoutSecrets(row),
          clicks: byLink.get(row.id)?.clicks ?? 0,
          people: byLink.get(row.id)?.people ?? 0,
          tagIds: tagRows
            .filter((tag) => tag.linkId === row.id)
            .map((tag) => tag.tagId),
        })),
        domains: domainRows,
        folders: folderRows,
        total: counted?.total ?? 0,
      });
    },
  );

  ctx.app.post(
    "/api/links",
    requireSession(),
    requirePermission({ links: ["create"] }),
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const body = (await c.req.json().catch(() => ({}))) as Record<
        string,
        unknown
      >;

      const draft = await readLink(orgId, body, null);
      if ("error" in draft) return c.json({ error: draft.error }, draft.status);

      try {
        const [made] = await db
          .insert(linkTable)
          .values({
            ...draft.values,
            organizationId: orgId,
            createdBy: c.get("session").user.id,
          })
          .returning();
        if (!made) throw new Error("the link was not written");
        await setTags(orgId, made.id, body.tagIds);
        return c.json({ link: withoutSecrets(made) }, 201);
      } catch (err) {
        if (!taken(err)) throw err;
        return c.json({ error: taken(err) }, 409);
      }
    },
  );

  ctx.app.put(
    "/api/links/:id",
    requireSession(),
    requirePermission({ links: ["update"] }),
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const id = c.req.param("id") ?? "";
      const [existing] = await db
        .select()
        .from(linkTable)
        .where(and(eq(linkTable.id, id), eq(linkTable.organizationId, orgId)))
        .limit(1);
      if (!existing) return c.json({ error: "not found" }, 404);

      const body = (await c.req.json().catch(() => ({}))) as Record<
        string,
        unknown
      >;
      const draft = await readLink(orgId, body, existing);
      if ("error" in draft) return c.json({ error: draft.error }, draft.status);

      try {
        const [saved] = await db
          .update(linkTable)
          .set({ ...draft.values, updatedAt: new Date() })
          .where(and(eq(linkTable.id, id), eq(linkTable.organizationId, orgId)))
          .returning();
        if (body.tagIds !== undefined) {
          await setTags(orgId, id, body.tagIds);
        }
        return c.json({ link: withoutSecrets(saved ?? existing) });
      } catch (err) {
        if (!taken(err)) throw err;
        return c.json({ error: taken(err) }, 409);
      }
    },
  );

  /**
   * Archived, not deleted — unless nobody ever followed it.
   *
   * A link that has been clicked is a link somebody has written down
   * somewhere, and deleting it turns a printed poster into a 404. One with no
   * clicks is a mistake somebody made a minute ago and wants gone.
   */
  ctx.app.delete(
    "/api/links/:id",
    requireSession(),
    requirePermission({ links: ["delete"] }),
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const id = c.req.param("id") ?? "";
      const [existing] = await db
        .select()
        .from(linkTable)
        .where(and(eq(linkTable.id, id), eq(linkTable.organizationId, orgId)))
        .limit(1);
      if (!existing) return c.json({ error: "not found" }, 404);

      const [{ count } = { count: 0 }] = await db
        .select({ count: sql<number>`count(*)::int` })
        .from(clicks)
        .where(eq(clicks.linkId, id));

      if (count > 0) {
        await db
          .update(linkTable)
          .set({ archivedAt: new Date(), updatedAt: new Date() })
          .where(
            and(eq(linkTable.id, id), eq(linkTable.organizationId, orgId)),
          );
        return c.json({ archived: true, clicks: count });
      }

      await db.delete(linkTags).where(eq(linkTags.linkId, id));
      await db
        .delete(linkTable)
        .where(and(eq(linkTable.id, id), eq(linkTable.organizationId, orgId)));
      return c.json({ deleted: true });
    },
  );

  registerFolders(ctx);
  registerTags(ctx);
  registerDomains(ctx);
}

function registerFolders(ctx: ModuleContext) {
  ctx.app.post(
    "/api/links/folders",
    requireSession(),
    requirePermission({ links: ["create"] }),
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const body = (await c.req.json().catch(() => ({}))) as Record<
        string,
        unknown
      >;
      const name = asText(body.name, "name").trim().slice(0, 80);
      if (!name) return c.json({ error: "give the folder a name" }, 400);
      const [made] = await db
        .insert(folders)
        .values({ organizationId: orgId, name })
        .returning();
      return c.json({ folder: made }, 201);
    },
  );

  ctx.app.delete(
    "/api/links/folders/:id",
    requireSession(),
    requirePermission({ links: ["delete"] }),
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const id = c.req.param("id") ?? "";
      const [gone] = await db
        .delete(folders)
        .where(and(eq(folders.id, id), eq(folders.organizationId, orgId)))
        .returning();
      if (!gone) return c.json({ error: "not found" }, 404);
      /**
       * The links inside it are not deleted with it.
       *
       * A folder is a way of looking at links, not a thing that owns them —
       * and a business that tidied up should not find its campaign dead.
       */
      await db
        .update(linkTable)
        .set({ folderId: null })
        .where(
          and(eq(linkTable.folderId, id), eq(linkTable.organizationId, orgId)),
        );
      return c.json({ ok: true });
    },
  );
}

function registerTags(ctx: ModuleContext) {
  ctx.app.get(
    "/api/links/tags",
    requireSession(),
    requirePermission({ links: ["read"] }),
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      return c.json({
        tags: await db
          .select()
          .from(tags)
          .where(eq(tags.organizationId, orgId)),
      });
    },
  );

  ctx.app.post(
    "/api/links/tags",
    requireSession(),
    requirePermission({ links: ["create"] }),
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const body = (await c.req.json().catch(() => ({}))) as Record<
        string,
        unknown
      >;
      const name = asText(body.name, "name").trim().slice(0, 60);
      if (!name) return c.json({ error: "give the tag a name" }, 400);
      try {
        const [made] = await db
          .insert(tags)
          .values({
            organizationId: orgId,
            name,
            color: asText(body.color, "color", "#94a3b8").slice(0, 20),
          })
          .returning();
        return c.json({ tag: made }, 201);
      } catch {
        return c.json({ error: "you already have a tag called that" }, 409);
      }
    },
  );

  ctx.app.delete(
    "/api/links/tags/:id",
    requireSession(),
    requirePermission({ links: ["delete"] }),
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const id = c.req.param("id") ?? "";
      const [gone] = await db
        .delete(tags)
        .where(and(eq(tags.id, id), eq(tags.organizationId, orgId)))
        .returning();
      if (!gone) return c.json({ error: "not found" }, 404);
      await db.delete(linkTags).where(eq(linkTags.tagId, id));
      return c.json({ ok: true });
    },
  );
}

/**
 * Domains a business points at this instance.
 *
 * Its own permission, because it is not the same job as writing links: this
 * decides which hostnames this instance will answer to, and getting it wrong
 * means serving somebody else's domain.
 */
function registerDomains(ctx: ModuleContext) {
  ctx.app.get(
    "/api/links/domains",
    requireSession(),
    requirePermission({ links: ["read"] }),
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      return c.json({
        domains: await db
          .select()
          .from(domains)
          .where(eq(domains.organizationId, orgId)),
      });
    },
  );

  ctx.app.post(
    "/api/links/domains",
    requireSession(),
    requirePermission({ links: ["domains"] }),
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const body = (await c.req.json().catch(() => ({}))) as Record<
        string,
        unknown
      >;
      const host = readHost(body.host);
      if (typeof host !== "string") return c.json({ error: host.error }, 400);

      const rootUrl = body.rootUrl ? safeDestination(body.rootUrl) : null;
      if (body.rootUrl && !rootUrl) {
        return c.json({ error: "that is not a web address" }, 400);
      }

      try {
        const [made] = await db
          .insert(domains)
          .values({
            organizationId: orgId,
            host,
            // What the business is asked to put in DNS. Random, so claiming a
            // domain means proving control of it rather than guessing.
            verifyToken: `sentrello-verify=${randomBytes(16).toString("hex")}`,
            rootUrl,
            notFoundUrl: body.notFoundUrl
              ? safeDestination(body.notFoundUrl)
              : null,
          })
          .returning();

        await record({
          organizationId: orgId,
          actor: c.get("session").user,
          action: "links.domain.claimed",
          detail: { host },
        });

        return c.json({ domain: made }, 201);
      } catch {
        /**
         * One host, one business, across the whole instance.
         *
         * Said without saying who has it: on a shared instance that would tell
         * one business which domains another has claimed.
         */
        return c.json({ error: "that domain is already in use here" }, 409);
      }
    },
  );

  /**
   * Changing where the bare host and an unknown key go.
   *
   * Both addresses could only ever be typed on the way in, with the domain
   * itself, and a business almost never knows them then — the domain gets
   * claimed and verified first, and somewhere to send a stray visitor is
   * decided afterwards. Getting one wrong meant deleting the domain and
   * claiming it again, which the delete route rightly refuses the moment a
   * single live link is on that host. So the answer was: never.
   *
   * The host is deliberately not editable. Changing it would move every link
   * printed on that domain in one write, and claiming another is one form.
   */
  ctx.app.put(
    "/api/links/domains/:id",
    requireSession(),
    requirePermission({ links: ["domains"] }),
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const id = c.req.param("id") ?? "";
      const body = (await c.req.json().catch(() => ({}))) as Record<
        string,
        unknown
      >;

      // Said, not just decided: sent here, as the claim takes it, the host
      // was answered 200 and kept as it was.
      refuseUnwritable(body, {
        host: "is fixed — every link printed on it would move; claim the other domain instead",
      });
      const patch: Partial<typeof domains.$inferInsert> = {};
      for (const field of ["rootUrl", "notFoundUrl"] as const) {
        if (body[field] === undefined) continue;
        if (!body[field]) {
          patch[field] = null;
          continue;
        }
        const safe = safeDestination(body[field]);
        // http and https and nothing else, the same allow-list every other
        // address in this module goes through: these are handed to a
        // stranger's browser off the business's own domain.
        if (!safe) return c.json({ error: "that is not a web address" }, 400);
        patch[field] = safe;
      }

      const [saved] = await db
        .update(domains)
        .set(patch)
        .where(and(eq(domains.id, id), eq(domains.organizationId, orgId)))
        .returning();
      if (!saved) return c.json({ error: "not found" }, 404);
      return c.json({ domain: saved });
    },
  );

  /**
   * Checking the DNS record, which is what makes the claim real.
   *
   * Until this passes the instance serves nothing on that host. Anybody can
   * type a domain into a form; only whoever controls it can put a record in
   * its zone.
   */
  ctx.app.post(
    "/api/links/domains/:id/verify",
    requireSession(),
    requirePermission({ links: ["domains"] }),
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const id = c.req.param("id") ?? "";
      const [domain] = await db
        .select()
        .from(domains)
        .where(and(eq(domains.id, id), eq(domains.organizationId, orgId)))
        .limit(1);
      if (!domain) return c.json({ error: "not found" }, 404);

      const found = await lookupTxt(domain.host);
      if (!found.includes(domain.verifyToken)) {
        return c.json(
          {
            error:
              "that record is not there yet — DNS can take a few minutes, and some providers an hour",
            expecting: domain.verifyToken,
            found: found.slice(0, 10),
          },
          409,
        );
      }

      const [verified] = await db
        .update(domains)
        .set({ verifiedAt: new Date() })
        .where(and(eq(domains.id, id), eq(domains.organizationId, orgId)))
        .returning();

      await record({
        organizationId: orgId,
        actor: c.get("session").user,
        action: "links.domain.verified",
        detail: { host: domain.host },
      });

      return c.json({ domain: verified });
    },
  );

  ctx.app.delete(
    "/api/links/domains/:id",
    requireSession(),
    requirePermission({ links: ["domains"] }),
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const id = c.req.param("id") ?? "";

      const [{ count } = { count: 0 }] = await db
        .select({ count: sql<number>`count(*)::int` })
        .from(linkTable)
        .where(
          and(
            eq(linkTable.domainId, id),
            eq(linkTable.organizationId, orgId),
            isNull(linkTable.archivedAt),
          ),
        );
      if (count > 0) {
        // Removing it would break every one of them at once, silently.
        return c.json({ error: `${count} links still use that domain` }, 409);
      }

      const [gone] = await db
        .delete(domains)
        .where(and(eq(domains.id, id), eq(domains.organizationId, orgId)))
        .returning();
      if (!gone) return c.json({ error: "not found" }, 404);
      return c.json({ ok: true });
    },
  );
}

/** The TXT records on a host, or none. Separated so a test can stand in. */
export async function lookupTxt(host: string): Promise<string[]> {
  try {
    const dns = await import("node:dns/promises");
    const records = await dns.resolveTxt(host);
    return records.map((parts) => parts.join(""));
  } catch {
    return [];
  }
}

type Link = typeof linkTable.$inferSelect;

/**
 * The password never comes back out.
 *
 * Whether one is set is all a screen needs; the word itself is sealed and is
 * only ever opened inside the redirect, to be compared.
 */
function withoutSecrets(row: Link): Omit<Link, "password"> & {
  hasPassword: boolean;
} {
  const { password, ...rest } = row;
  return { ...rest, hasPassword: Boolean(password) };
}

/**
 * Whether a write failed because somebody already has that key.
 *
 * The constraint's name is on Postgres's error, and Drizzle wraps that in one
 * of its own whose message is the failed query — so reading only the outer
 * message never matched, and a key held by another business on the instance
 * was a 500. Walks the causes. Says nothing about who holds the key: the key
 * is unique across every business here, and naming the holder would tell one
 * business which campaigns another is running.
 */
function taken(err: unknown): string {
  for (
    let e = err as
      | { message?: string; constraint_name?: string; cause?: unknown }
      | undefined;
    e;
    e = e.cause as typeof e
  ) {
    const named = `${e.constraint_name ?? ""} ${e.message ?? ""}`;
    if (
      named.includes("links_domain_key") ||
      named.includes("links_instance_key")
    ) {
      return "that address is taken";
    }
  }
  return "";
}

async function setTags(
  organizationId: string,
  linkId: string,
  input: unknown,
): Promise<void> {
  if (!Array.isArray(input)) return;
  const wanted = input.map(String).filter(Boolean);

  // Only tags this business owns, so an id from somewhere else cannot be
  // attached to a link and then read back as if it belonged here.
  const owned = wanted.length
    ? await db
        .select({ id: tags.id })
        .from(tags)
        .where(
          and(
            eq(tags.organizationId, organizationId),
            inArray(tags.id, wanted),
          ),
        )
    : [];

  await db.delete(linkTags).where(eq(linkTags.linkId, linkId));
  if (owned.length === 0) return;
  await db
    .insert(linkTags)
    .values(owned.map((tag) => ({ linkId, tagId: tag.id })));
}

interface Draft {
  values: Partial<typeof linkTable.$inferInsert> & { key: string; url: string };
}

/**
 * A link somebody typed, checked before anything is stored.
 *
 * Every URL on it goes through `safeDestination`, which allows http and https
 * and nothing else — these are addresses this instance will hand to somebody
 * else's browser, and a `javascript:` destination is a script running on
 * whatever page the link was opened from.
 */
async function readLink(
  organizationId: string,
  body: Record<string, unknown>,
  existing: Link | null,
): Promise<Draft | { error: string; status: 400 | 404 | 409 }> {
  const url = safeDestination(body.url ?? existing?.url);
  if (!url) {
    return { error: "where should it go? http or https only", status: 400 };
  }

  const key =
    body.key === undefined && existing
      ? existing.key
      : readKey(body.key ?? randomKey());
  if (typeof key !== "string") return { error: key.error, status: 400 };

  let domainId: string | null = existing?.domainId ?? null;
  if (body.domainId !== undefined) {
    domainId = body.domainId ? asText(body.domainId, "domainId") : null;
    if (domainId) {
      const [domain] = await db
        .select()
        .from(domains)
        .where(
          and(
            eq(domains.id, domainId),
            eq(domains.organizationId, organizationId),
          ),
        )
        .limit(1);
      if (!domain)
        return { error: "that is not a domain of yours", status: 404 };
      if (!domain.verifiedAt) {
        // Serving a link on an unverified host would be this instance
        // answering for a domain nobody has proved they control.
        return {
          error: "that domain is not verified yet",
          status: 409,
        };
      }
    }
  }

  let folderId: string | null = existing?.folderId ?? null;
  if (body.folderId !== undefined) {
    folderId = body.folderId ? asText(body.folderId, "folderId") : null;
    if (folderId) {
      const [folder] = await db
        .select({ id: folders.id })
        .from(folders)
        .where(
          and(
            eq(folders.id, folderId),
            eq(folders.organizationId, organizationId),
          ),
        )
        .limit(1);
      if (!folder)
        return { error: "that is not a folder of yours", status: 404 };
    }
  }

  const optionalUrl = (name: string, current: string | null | undefined) => {
    if (body[name] === undefined) return current ?? null;
    if (!body[name]) return null;
    return safeDestination(body[name]);
  };

  const iosUrl = optionalUrl("iosUrl", existing?.iosUrl);
  const androidUrl = optionalUrl("androidUrl", existing?.androidUrl);
  const expiredUrl = optionalUrl("expiredUrl", existing?.expiredUrl);
  if (body.iosUrl && !iosUrl)
    return { error: "the iOS address is not a web address", status: 400 };
  if (body.androidUrl && !androidUrl) {
    return { error: "the Android address is not a web address", status: 400 };
  }
  if (body.expiredUrl && !expiredUrl) {
    return { error: "the expiry address is not a web address", status: 400 };
  }
  const previewImageUrl = optionalUrl(
    "previewImageUrl",
    existing?.previewImageUrl,
  );
  if (body.previewImageUrl && !previewImageUrl) {
    return { error: "the preview image is not a web address", status: 400 };
  }

  let geo = existing?.geo ?? null;
  if (body.geo !== undefined) {
    geo = null;
    // An object of country codes, or nothing; anything else used to clear it.
    if (
      body.geo !== null &&
      (typeof body.geo !== "object" || Array.isArray(body.geo))
    ) {
      return { error: "geo has to be an object of country codes", status: 400 };
    }
    if (body.geo && typeof body.geo === "object") {
      const cleaned: Record<string, string> = {};
      // Narrowed to an object by the line above, so no cast is needed to read it.
      for (const [country, target] of Object.entries(body.geo)) {
        if (!/^[A-Za-z]{2}$/.test(country)) {
          return { error: `"${country}" is not a country code`, status: 400 };
        }
        const safe = safeDestination(target);
        if (!safe) {
          return {
            error: `the address for ${country} is not a web address`,
            status: 400,
          };
        }
        cleaned[country.toUpperCase()] = safe;
      }
      geo = Object.keys(cleaned).length > 0 ? cleaned : null;
    }
  }

  let testVariants = existing?.testVariants ?? null;
  if (body.testVariants !== undefined) {
    testVariants = null;
    if (body.testVariants !== null && !Array.isArray(body.testVariants)) {
      return { error: "testVariants has to be a list", status: 400 };
    }
    if (Array.isArray(body.testVariants) && body.testVariants.length > 0) {
      if (body.testVariants.length < 2 || body.testVariants.length > 4) {
        // One variant is not a test, and five is a test nobody can read.
        return {
          error: "a test needs between two and four addresses",
          status: 400,
        };
      }
      const cleaned: { url: string; percent: number }[] = [];
      const variants: unknown[] = body.testVariants;
      for (const [i, raw] of variants.entries()) {
        // A list was checked, its entries were not: `[null, null]` read
        // `null.url` and answered 500.
        if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
          return {
            error: `testVariants[${i}] has to be an object with a url and a percent`,
            status: 400,
          };
        }
        const variant = raw as Record<string, unknown>;
        const safe = safeDestination(variant.url);
        // `Number(["50"])` is 50: a share in a list was taken as the share.
        const percent = asNumber(
          variant.percent,
          `testVariants[${i}].percent`,
          0,
        );
        if (!safe) {
          return { error: "a test address is not a web address", status: 400 };
        }
        if (!Number.isFinite(percent) || percent <= 0 || percent > 100) {
          return { error: "each share is between 1 and 100", status: 400 };
        }
        cleaned.push({ url: safe, percent });
      }
      testVariants = cleaned;
    }
  }

  const expiresAt =
    body.expiresAt === undefined
      ? (existing?.expiresAt ?? null)
      : body.expiresAt
        ? dayFrom(asText(body.expiresAt, "expiresAt"))
        : null;
  if (body.expiresAt && !expiresAt) {
    return { error: "that is not a date", status: 400 };
  }

  const password =
    body.password === undefined
      ? (existing?.password ?? null)
      : body.password
        ? secrets.seal(asText(body.password, "password"))
        : null;

  const text = (name: string, current: string | null | undefined, max = 255) =>
    body[name] === undefined
      ? (current ?? null)
      : // `asText`, not `String`: an object was stored as "[object Object]".
        asText(body[name], name).trim().slice(0, max) || null;

  return {
    values: {
      key,
      url,
      domainId,
      folderId,
      comment: text("comment", existing?.comment, 500),
      externalId: text("externalId", existing?.externalId),
      expiresAt,
      expiredUrl,
      password,
      cloak:
        body.cloak === undefined
          ? (existing?.cloak ?? false)
          : asFlag(body.cloak, "cloak", false),
      indexable:
        body.indexable === undefined
          ? (existing?.indexable ?? false)
          : asFlag(body.indexable, "indexable", false),
      iosUrl,
      androidUrl,
      geo,
      utmSource: text("utmSource", existing?.utmSource),
      utmMedium: text("utmMedium", existing?.utmMedium),
      utmCampaign: text("utmCampaign", existing?.utmCampaign),
      utmTerm: text("utmTerm", existing?.utmTerm),
      utmContent: text("utmContent", existing?.utmContent),
      previewTitle: text("previewTitle", existing?.previewTitle),
      previewDescription: text(
        "previewDescription",
        existing?.previewDescription,
        500,
      ),
      previewImageUrl,
      testVariants,
      testStartedAt:
        body.testStartedAt === undefined
          ? (existing?.testStartedAt ?? null)
          : body.testStartedAt
            ? demandDay(body.testStartedAt)
            : null,
      testEndsAt:
        body.testEndsAt === undefined
          ? (existing?.testEndsAt ?? null)
          : body.testEndsAt
            ? demandDay(body.testEndsAt)
            : null,
      trackConversion:
        body.trackConversion === undefined
          ? (existing?.trackConversion ?? false)
          : asFlag(body.trackConversion, "trackConversion", false),
      archivedAt:
        body.archived === undefined
          ? (existing?.archivedAt ?? null)
          : asFlag(body.archived, "archived", false)
            ? (existing?.archivedAt ?? new Date())
            : null,
    },
  };
}

/**
 * A key nobody has to think of.
 *
 * Seven characters from an alphabet with no `l`, `1`, `O` or `0` in it,
 * because these get read off posters and dictated over the phone.
 */
function randomKey(): string {
  const alphabet = "abcdefghijkmnopqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  // `randomInt`, not a byte modulo the length: 256 is not a multiple of 57,
  // so the first 28 characters came up more often than the rest.
  return Array.from(
    { length: 7 },
    () => alphabet[randomInt(alphabet.length)],
  ).join("");
}
