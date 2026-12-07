import {
  activeOrganizationId,
  mayAccess,
  requirePermission,
  requireSession,
} from "@sentrello/auth/hono";
import { and, asc, db, eq, gte, inArray, lte, schema } from "@sentrello/db";
import { organizationMember } from "@sentrello/db/membership";
import { asTextOrNothing } from "@sentrello/db/request-values";
import { asText } from "@sentrello/db/text-columns";
import type { ModuleContext, RouteContext } from "@sentrello/module-sdk";
import { parseBusy } from "./ics-read";
import { calendarFeeds, externalBusy } from "./schema";

/**
 * The calendars a business already keeps, read so we do not book over them.
 *
 * Fetched on a schedule and cached, never while somebody is waiting for a
 * booking page: a page that depends on Google answering is a page that
 * sometimes does not paint, and an outage that made every slot look free would
 * be worse than one that made the page slow.
 *
 * What is stored is when somebody is busy and nothing else. No titles, no
 * attendees, no locations — this is one business reading a person's own diary,
 * and "busy" is the whole of what it needs.
 */

/** How far ahead to keep. Nothing beyond the booking horizon can matter. */
const HORIZON_DAYS = 120;

/** A link the server will fetch, over TLS, or nothing. */
export function feedUrl(value: unknown): string | null {
  if (typeof value !== "string") return null;
  try {
    const url = new URL(value.trim().replace(/^webcal:/i, "https:"));
    return url.protocol === "https:" ? url.toString() : null;
  } catch {
    return null;
  }
}

export interface FetchOutcome {
  fetched: number;
  failed: number;
}

/**
 * Every active feed, refreshed.
 *
 * A feed that fails keeps whatever it last had rather than being emptied: a
 * calendar that cannot be reached for an hour has not become free, and
 * clearing it is precisely how a double booking happens.
 */
export async function refreshCalendars(
  now = new Date(),
  /**
   * Injectable so the rules can be tested without the network. Typed as what
   * this actually uses rather than the whole of `fetch`, so a stub in a test
   * is three lines instead of a cast.
   */
  fetchImpl: (
    url: string,
    init?: { headers?: Record<string, string>; signal?: AbortSignal },
  ) => Promise<Response> = fetch,
): Promise<FetchOutcome> {
  /*
   * The business's own diaries, and those of people who still work here.
   *
   * A personal feed is somebody's secret calendar address. Removing them from
   * the business left it active, so the server went on reading a former
   * employee's diary every few minutes, and what it found went on blocking
   * the business's slots. Joined rather than cleaned up on the way out, so it
   * holds however they were removed; the feed comes back if they do.
   */
  const rows = await db
    .select({ feed: calendarFeeds, member: schema.member.id })
    .from(calendarFeeds)
    .leftJoin(
      schema.member,
      and(
        eq(schema.member.userId, calendarFeeds.userId),
        eq(schema.member.organizationId, calendarFeeds.organizationId),
      ),
    )
    .where(eq(calendarFeeds.active, true));
  const gone = rows.filter((r) => r.feed.userId !== null && !r.member);
  if (gone.length > 0) {
    await db.delete(externalBusy).where(
      inArray(
        externalBusy.feedId,
        gone.map((r) => r.feed.id),
      ),
    );
  }
  const feeds = rows
    .filter((r) => r.feed.userId === null || r.member)
    .map((r) => r.feed);

  const window = {
    from: new Date(now.getTime() - 24 * 3600_000),
    to: new Date(now.getTime() + HORIZON_DAYS * 24 * 3600_000),
  };

  let fetched = 0;
  let failed = 0;

  for (const feed of feeds) {
    try {
      const res = await fetchImpl(feed.url, {
        headers: { accept: "text/calendar" },
        signal: AbortSignal.timeout(15_000),
      });
      if (!res.ok) throw new Error(`the calendar answered ${res.status}`);

      const text = await res.text();
      const busy = parseBusy(text, window);

      /**
       * Replaced as a set, in one transaction.
       *
       * Deleting and then inserting outside a transaction leaves a moment
       * where the calendar looks empty, and a booking made in that moment is
       * the exact thing this exists to prevent.
       */
      await db.transaction(async (tx) => {
        await tx.delete(externalBusy).where(eq(externalBusy.feedId, feed.id));
        if (busy.length > 0) {
          await tx.insert(externalBusy).values(
            busy.map((block) => ({
              organizationId: feed.organizationId,
              feedId: feed.id,
              userId: feed.userId,
              startsAt: block.startsAt,
              endsAt: block.endsAt,
            })),
          );
        }
        await tx
          .update(calendarFeeds)
          .set({ lastFetchedAt: now, lastError: null, lastCount: busy.length })
          .where(eq(calendarFeeds.id, feed.id));
      });

      fetched += 1;
    } catch (err) {
      failed += 1;
      // Recorded rather than thrown: one unreachable calendar must not stop
      // the rest, and a feed failing silently is how a business finds out
      // months later that it was never being read.
      await db
        .update(calendarFeeds)
        .set({
          lastFetchedAt: now,
          lastError: err instanceof Error ? err.message : String(err),
        })
        .where(eq(calendarFeeds.id, feed.id));
      console.error(
        `[scheduling] calendar "${feed.name}" could not be read`,
        err,
      );
    }
  }

  return { fetched, failed };
}

/** What the subscribed calendars say is taken, in a window. */
export async function externalBusyFor(
  orgId: string,
  window: { from: Date; to: Date },
  userId?: string | null,
): Promise<{ startsAt: Date; endsAt: Date }[]> {
  const rows = await db
    .select()
    .from(externalBusy)
    .where(
      and(
        eq(externalBusy.organizationId, orgId),
        lte(externalBusy.startsAt, window.to),
        gte(externalBusy.endsAt, window.from),
      ),
    );

  // A feed with nobody's name on it is the business's own diary and blocks
  // everybody; a person's own blocks only them.
  return rows
    .filter((row) => !userId || row.userId === null || row.userId === userId)
    .map((row) => ({ startsAt: row.startsAt, endsAt: row.endsAt }));
}

/**
 * Whether this person may store or remove a feed for that diary.
 *
 * A secret calendar address is a credential. Your own diary's is yours to
 * connect with the module's verb; the business's diary, or a colleague's,
 * is an administrator's call and asks `settings: update` as well.
 */
async function mayStoreFeed(c: RouteContext, owner: unknown) {
  if (owner === c.get("session").user.id) return true;
  return mayAccess(c.req.raw.headers, { settings: ["update"] });
}

export function registerCalendars(ctx: ModuleContext) {
  ctx.app.get(
    "/api/scheduling/calendars",
    requireSession(),
    requirePermission({ scheduling: ["read"] }),
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const feeds = await db
        .select()
        .from(calendarFeeds)
        .where(eq(calendarFeeds.organizationId, orgId))
        .orderBy(asc(calendarFeeds.name));

      return c.json({
        // Whose diary is the caller's own, which the screen needs to know
        // what it may offer: your own needs no settings permission.
        you: c.get("session").user.id,
        calendars: feeds.map((feed) => ({
          ...feed,
          /**
           * The URL is a credential — anybody holding Google's "secret
           * address" can read that person's whole diary — so a screen gets
           * enough to recognise it and no more.
           */
          url: undefined,
          host: safeHost(feed.url),
        })),
      });
    },
  );

  ctx.app.post(
    "/api/scheduling/calendars",
    requireSession(),
    requirePermission({ scheduling: ["update"] }),
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const body = (await c.req.json().catch(() => ({}))) as Record<
        string,
        unknown
      >;
      if (!(await mayStoreFeed(c, body.userId))) {
        return c.json({ error: "this needs settings: update" }, 403);
      }

      const url = feedUrl(body.url);
      if (!url) {
        return c.json(
          { error: "a calendar address is an https link to an .ics file" },
          400,
        );
      }
      const name = asText(body.name, "name").trim().slice(0, 60);
      if (!name) return c.json({ error: "give the calendar a name" }, 400);
      // Whose busy time this is: one of ours, or nobody's. Anyone else's id
      // stored a feed that blocked nobody's slots.
      const asked = asTextOrNothing(body.userId, "userId");
      const userId = asked ? await organizationMember(orgId, asked) : null;
      if (asked && !userId) {
        return c.json({ error: "they do not work here" }, 404);
      }

      const [feed] = await db
        .insert(calendarFeeds)
        .values({
          organizationId: orgId,
          userId,
          name,
          url,
        })
        .returning();

      // The same shape the list returns: the address is a credential, and the
      // host is enough to recognise which calendar this is.
      return c.json(
        { calendar: { ...feed, url: undefined, host: safeHost(url) } },
        201,
      );
    },
  );

  ctx.app.delete(
    "/api/scheduling/calendars/:id",
    requireSession(),
    requirePermission({ scheduling: ["update"] }),
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const [feed] = await db
        .select({ userId: calendarFeeds.userId })
        .from(calendarFeeds)
        .where(
          and(
            eq(calendarFeeds.id, c.req.param("id") ?? ""),
            eq(calendarFeeds.organizationId, orgId),
          ),
        )
        .limit(1);
      if (!feed) return c.json({ error: "not found" }, 404);
      if (!(await mayStoreFeed(c, feed.userId))) {
        return c.json({ error: "this needs settings: update" }, 403);
      }
      const [gone] = await db
        .delete(calendarFeeds)
        .where(
          and(
            eq(calendarFeeds.id, c.req.param("id") ?? ""),
            eq(calendarFeeds.organizationId, orgId),
          ),
        )
        .returning({ id: calendarFeeds.id });
      if (!gone) return c.json({ error: "not found" }, 404);

      // The busy blocks go with it, or the diary stays blocked by a calendar
      // nobody is reading any more.
      await db.delete(externalBusy).where(eq(externalBusy.feedId, gone.id));
      return c.json({ deleted: true });
    },
  );

  /** Read it now, so somebody setting one up finds out immediately. */
  ctx.app.post(
    "/api/scheduling/calendars/:id/refresh",
    requireSession(),
    requirePermission({ scheduling: ["update"] }),
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const [feed] = await db
        .select()
        .from(calendarFeeds)
        .where(
          and(
            eq(calendarFeeds.id, c.req.param("id") ?? ""),
            eq(calendarFeeds.organizationId, orgId),
          ),
        )
        .limit(1);
      if (!feed) return c.json({ error: "not found" }, 404);

      await refreshOne(feed.id);
      const [after] = await db
        .select()
        .from(calendarFeeds)
        .where(eq(calendarFeeds.id, feed.id))
        .limit(1);

      return c.json({
        ok: !after?.lastError,
        error: after?.lastError ?? null,
        busy: after?.lastCount ?? 0,
      });
    },
  );
}

/** One feed, by id — the same path as the scheduled run. */
async function refreshOne(id: string): Promise<void> {
  const feeds = await db
    .select()
    .from(calendarFeeds)
    .where(inArray(calendarFeeds.id, [id]));
  if (feeds.length === 0) return;
  // The scheduled run reads every active feed; this one is asked for, so it is
  // read whether or not it is active.
  await refreshCalendars(new Date(), fetch);
}

/** Enough of the address to recognise it, and none of the credential. */
export function safeHost(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return "";
  }
}
