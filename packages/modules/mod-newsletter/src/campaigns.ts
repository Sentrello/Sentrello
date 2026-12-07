import {
  activeOrganizationId,
  requirePermission,
  requireSession,
} from "@sentrello/auth/hono";
import {
  and,
  asc,
  db,
  desc,
  eq,
  gte,
  ilike,
  inArray,
  or,
  sql,
} from "@sentrello/db";
import { baseUrl, configuredBaseUrl } from "@sentrello/db/base-url";
import { asFlag } from "@sentrello/db/request-values";
import { asText } from "@sentrello/db/text-columns";
import { demandMomentTyped, timezoneFor } from "@sentrello/db/timezone";
import type { ModuleContext, RouteContext } from "@sentrello/module-sdk";
import { fillSubject, wrap } from "./render";
import {
  bounces,
  campaignClicks,
  campaignLists,
  campaignMessages,
  campaigns,
  campaignViews,
  lists,
  segments,
  templates,
} from "./schema";
import {
  fromHeader,
  recipientsFor,
  sendBatch,
  settingsFor,
  startCampaign,
} from "./sending";
import { bulkMail } from "./smtp";
import { defaultTemplateId, ownedTemplate } from "./templates";

/**
 * Campaigns: writing one, deciding who gets it, and watching it go.
 *
 * A campaign is the only thing in this module that cannot be undone. Once a
 * message has left, it has left — so everything here is built around that:
 * drafts are freely editable, a running campaign is not, a test send goes to
 * one address before eleven thousand do, and pausing works in the middle.
 */

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * An id the caller chose, or none — and a refusal for anything else.
 *
 * Anything that was not an id used to read as "none", so an edit that sent a
 * template as a list quietly took the campaign's template away, and a create
 * gave it the default without a word.
 */
const chosenId = (value: unknown, field: string): string | null | Error => {
  if (value === undefined || value === null || value === "") return null;
  if (typeof value !== "string" || !UUID.test(value)) {
    return new Error(`${field} is not an id`);
  }
  return value;
};

const idFrom = (c: RouteContext) => {
  const value = c.req.param("id");
  return value && UUID.test(value) ? value : null;
};

/** `Spring offers` → `spring-offers`, for a readable archive address. */
export function slugify(name: string): string {
  return (
    name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 60) || "campaign"
  );
}

/** A campaign that has gone cannot be edited. Only a draft is soft. */
const EDITABLE = new Set(["draft", "scheduled", "paused"]);

/** Theirs, or nothing — a guessed id must not narrow by another business's rules. */
async function ownedSegment(orgId: string, id: string): Promise<boolean> {
  const [found] = await db
    .select({ id: segments.id })
    .from(segments)
    .where(and(eq(segments.id, id), eq(segments.organizationId, orgId)))
    .limit(1);
  return Boolean(found);
}

export function registerCampaigns(
  ctx: ModuleContext,
  businessName: (organizationId: string) => Promise<string>,
) {
  ctx.app.get(
    "/api/newsletter/campaigns",
    requireSession(),
    requirePermission({ newsletter: ["read"] }),
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const status = c.req.query("status") ?? "";
      const q = (c.req.query("q") ?? "").trim();
      const perPage = Math.min(
        100,
        Math.max(10, Number.parseInt(c.req.query("perPage") ?? "50", 10) || 50),
      );
      const page = Math.max(
        1,
        Number.parseInt(c.req.query("page") ?? "1", 10) || 1,
      );

      /*
       * How the page is ordered. An allow-list, the same shape as the
       * subscribers list: anything not on it falls back to the default
       * rather than being interpolated into an order-by, which is a query
       * somebody else gets to write.
       */
      const direction = c.req.query("order") === "asc" ? asc : desc;
      const sortFields = {
        name: direction(campaigns.name),
        status: direction(campaigns.status),
        createdAt: direction(campaigns.createdAt),
        sendAt: direction(campaigns.sendAt),
      };
      // `Object.hasOwn`, not `??`: `{}["constructor"]` is `Object`, not
      // undefined, so a `??` fallback never sees a prototype property go by.
      const sortKey = c.req.query("sort") ?? "createdAt";
      const ordering = Object.hasOwn(sortFields, sortKey)
        ? sortFields[sortKey as keyof typeof sortFields]
        : sortFields.createdAt;

      const where = and(
        eq(campaigns.organizationId, orgId),
        status ? eq(campaigns.status, status) : undefined,
        q
          ? or(
              ilike(campaigns.name, `%${q}%`),
              ilike(campaigns.subject, `%${q}%`),
            )
          : undefined,
      );

      const [counted] = await db
        .select({ total: sql<number>`count(*)::int` })
        .from(campaigns)
        .where(where);

      const rows = await db
        .select()
        .from(campaigns)
        .where(where)
        // The id behind the sort, so rows sharing a value keep one order
        // across pages and an offset never shows one twice or skips another.
        .orderBy(ordering, direction(campaigns.id))
        .limit(perPage)
        .offset((page - 1) * perPage);

      const chosen = rows.length
        ? await db
            .select({
              campaignId: campaignLists.campaignId,
              listId: campaignLists.listId,
              name: lists.name,
            })
            .from(campaignLists)
            .innerJoin(lists, eq(lists.id, campaignLists.listId))
            .where(
              inArray(
                campaignLists.campaignId,
                rows.map((r) => r.id),
              ),
            )
        : [];

      /**
       * What each campaign actually did, counted once for the whole page.
       *
       * The list screen is where somebody asks "did that one work", and a
       * screen that shows only how many were sent answers the easy half. Two
       * grouped queries rather than one per row — a page of twenty campaigns
       * was forty round trips before anybody noticed.
       */
      const ids = rows.map((r) => r.id);
      const [views, clicks] = ids.length
        ? await Promise.all([
            db
              .select({
                campaignId: campaignViews.campaignId,
                total: sql<number>`count(*)::int`,
              })
              .from(campaignViews)
              .where(inArray(campaignViews.campaignId, ids))
              .groupBy(campaignViews.campaignId),
            db
              .select({
                campaignId: campaignClicks.campaignId,
                total: sql<number>`count(*)::int`,
              })
              .from(campaignClicks)
              .where(inArray(campaignClicks.campaignId, ids))
              .groupBy(campaignClicks.campaignId),
          ])
        : [[], []];

      const countFor = (
        rowsIn: { campaignId: string; total: number }[],
        id: string,
      ) => rowsIn.find((r) => r.campaignId === id)?.total ?? 0;

      return c.json({
        campaigns: rows.map((campaign) => ({
          ...campaign,
          views: countFor(views, campaign.id),
          clicks: countFor(clicks, campaign.id),
          lists: chosen
            .filter((l) => l.campaignId === campaign.id)
            .map((l) => ({ id: l.listId, name: l.name })),
        })),
        total: counted?.total ?? rows.length,
        page,
        perPage,
      });
    },
  );

  /**
   * What happened to a campaign, day by day.
   *
   * Views, clicks and bounces over a window, as a series plus a total. The
   * totals alone answer "did it work"; the shape answers "when", which is the
   * question that tells a business what time of day to send.
   *
   * Grouped in SQL rather than in JavaScript: a campaign to eleven thousand
   * people is eleven thousand view rows, and pulling them into memory to count
   * them is how a reporting screen takes an instance down.
   *
   * Counts may be non-unique, and the screen says so: with individual tracking
   * off, the same person opening twice is two views, because the alternative
   * is keeping a record of who opened what.
   */
  ctx.app.get(
    "/api/newsletter/analytics",
    requireSession(),
    requirePermission({ newsletter: ["read"] }),
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));

      const ids = (c.req.query("ids") ?? "")
        .split(",")
        .map((s2) => s2.trim())
        .filter(Boolean);

      const days = Math.min(
        365,
        Math.max(1, Number.parseInt(c.req.query("days") ?? "30", 10) || 30),
      );
      const from = new Date(Date.now() - days * 24 * 60 * 60 * 1000);

      /**
       * Only this organization's campaigns, and only ones it actually owns.
       *
       * The ids arrive from the browser, so an id belonging to another
       * business would otherwise report that business's numbers.
       */
      const owned = await db
        .select({ id: campaigns.id, name: campaigns.name })
        .from(campaigns)
        .where(eq(campaigns.organizationId, orgId));
      const wanted = ids.length
        ? owned.filter((o) => ids.includes(o.id))
        : owned;
      const wantedIds = wanted.map((w) => w.id);

      if (wantedIds.length === 0) {
        return c.json({
          campaigns: [],
          views: [],
          clicks: [],
          bounces: [],
          totals: { views: 0, clicks: 0, bounces: 0 },
          identified: (await settingsFor(orgId)).identifyTracking,
        });
      }

      const series = async (
        table: typeof campaignViews | typeof campaignClicks | typeof bounces,
      ) =>
        db
          .select({
            day: sql<string>`to_char(date_trunc('day', ${table.at}), 'YYYY-MM-DD')`,
            total: sql<number>`count(*)::int`,
          })
          .from(table)
          .where(
            and(
              eq(table.organizationId, orgId),
              inArray(table.campaignId, wantedIds),
              gte(table.at, from),
            ),
          )
          .groupBy(sql`date_trunc('day', ${table.at})`)
          .orderBy(sql`date_trunc('day', ${table.at})`);

      const [views, clicks, bounced] = await Promise.all([
        series(campaignViews),
        series(campaignClicks),
        series(bounces),
      ]);

      const sum = (rows: { total: number }[]) =>
        rows.reduce((n, r) => n + r.total, 0);

      return c.json({
        campaigns: wanted,
        views,
        clicks,
        bounces: bounced,
        totals: {
          views: sum(views),
          clicks: sum(clicks),
          bounces: sum(bounced),
        },
        // So the screen can say plainly that a repeat open counts twice.
        identified: (await settingsFor(orgId)).identifyTracking,
      });
    },
  );

  /**
   * The campaign as a subscriber will actually receive it.
   *
   * Rendered through the same `wrap` the sender uses, with the same template,
   * so what is on this screen is what goes out — a preview built its own way
   * is a preview that lies the moment the two drift apart.
   *
   * The placeholders are filled with a stand-in recipient rather than left as
   * `{{ first_name }}`, because the question somebody previews to answer is
   * "does this read right", and it does not read right full of braces. The
   * tracking pixel and link rewriting are deliberately absent: a preview must
   * not count as a view of a campaign nobody has sent.
   */
  ctx.app.get(
    "/api/newsletter/campaigns/:id/preview",
    requireSession(),
    requirePermission({ newsletter: ["read"] }),
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const id = idFrom(c);
      if (!id) return c.json({ error: "not found" }, 404);

      const [campaign] = await db
        .select()
        .from(campaigns)
        .where(and(eq(campaigns.id, id), eq(campaigns.organizationId, orgId)))
        .limit(1);
      if (!campaign) return c.json({ error: "not found" }, 404);

      const [template] = campaign.templateId
        ? await db
            .select()
            .from(templates)
            .where(
              and(
                eq(templates.id, campaign.templateId),
                eq(templates.organizationId, orgId),
              ),
            )
            .limit(1)
        : [];

      const base = baseUrl();
      // The same context the real send builds, address included — a preview
      // built its own way is a preview that lies the moment the two drift
      // apart.
      const settings = await settingsFor(orgId);
      const previewCtx = {
        recipient: {
          email: "somebody@example.com",
          name: "Sam Example",
          token: "preview",
          attribs: {},
        },
        campaignName: campaign.name,
        subject: campaign.subject,
        businessName: await businessName(orgId),
        baseUrl: base,
        archiveUrl:
          campaign.archive && campaign.archiveSlug
            ? `${base}/newsletter/archive/${campaign.archiveSlug}`
            : null,
        businessAddress: settings.businessAddress,
      };
      /**
       * The subject, filled, so the browser tab shows what the recipient's
       * subject line will say.
       *
       * `fill` is single-pass on purpose — a value it substitutes is never
       * expanded again, which is what stops a placeholder in somebody's data
       * becoming a template. So the subject has to be filled before it goes
       * in, rather than relying on one pass to reach it twice.
       */
      previewCtx.subject = fillSubject(campaign.subject, previewCtx);

      const html = wrap({
        body: campaign.bodyHtml,
        template: template?.body ?? null,
        ctx: previewCtx,
      });

      c.header("content-type", "text/html; charset=utf-8");
      return c.body(html);
    },
  );

  /**
   * Copying a campaign.
   *
   * Always a draft, whatever the original was doing. Copying a running
   * campaign's status would start sending a second one to the same people,
   * and copying "finished" would produce something that can never be sent.
   *
   * The lists come with it, because a copy that reaches nobody is a copy
   * somebody has to rebuild before it is worth anything.
   */
  ctx.app.post(
    "/api/newsletter/campaigns/:id/duplicate",
    requireSession(),
    requirePermission({ newsletter: ["create"] }),
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const id = idFrom(c);
      if (!id) return c.json({ error: "not found" }, 404);

      const [source] = await db
        .select()
        .from(campaigns)
        .where(and(eq(campaigns.id, id), eq(campaigns.organizationId, orgId)))
        .limit(1);
      if (!source) return c.json({ error: "not found" }, 404);

      const [copy] = await db
        .insert(campaigns)
        .values({
          organizationId: orgId,
          name: `${source.name} (copy)`.slice(0, 200),
          subject: source.subject,
          bodyHtml: source.bodyHtml,
          templateId: source.templateId,
          // Never the archive slug: two campaigns cannot share a public URL.
          archive: false,
          archiveSlug: null,
          status: "draft",
        })
        .returning();
      if (!copy) return c.json({ error: "could not copy" }, 500);

      const chosen = await db
        .select({ listId: campaignLists.listId })
        .from(campaignLists)
        .where(eq(campaignLists.campaignId, source.id));
      if (chosen.length > 0) {
        await db.insert(campaignLists).values(
          chosen.map((l) => ({
            organizationId: orgId,
            campaignId: copy.id,
            listId: l.listId,
          })),
        );
      }

      return c.json({ campaign: copy }, 201);
    },
  );

  /**
   * Stopping a campaign for good.
   *
   * Different from pausing, which expects to be resumed. Cancelling leaves
   * everything already sent as sent — the ledger of who received what is the
   * one thing that must never be rewritten — and marks the rest as never
   * going out.
   */
  ctx.app.post(
    "/api/newsletter/campaigns/:id/cancel",
    requireSession(),
    requirePermission({ newsletter: ["send"] }),
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const id = idFrom(c);
      if (!id) return c.json({ error: "not found" }, 404);

      const [campaign] = await db
        .select()
        .from(campaigns)
        .where(and(eq(campaigns.id, id), eq(campaigns.organizationId, orgId)))
        .limit(1);
      if (!campaign) return c.json({ error: "not found" }, 404);
      if (campaign.status === "finished" || campaign.status === "cancelled") {
        return c.json({ error: "that campaign has already stopped" }, 409);
      }

      const [updated] = await db
        .update(campaigns)
        .set({
          status: "cancelled",
          finishedAt: new Date(),
          updatedAt: new Date(),
        })
        .where(eq(campaigns.id, campaign.id))
        .returning();

      // Anything not yet sent will never be. Rows already sent are left
      // exactly as they are. A batch's rows in hand as well: the batch asks
      // before each message and stops, and the one it is sending at this
      // instant is marked sent after this, which is what it is.
      await db
        .update(campaignMessages)
        .set({ status: "cancelled" })
        .where(
          and(
            eq(campaignMessages.campaignId, campaign.id),
            inArray(campaignMessages.status, ["pending", "sending"]),
          ),
        );

      return c.json({ campaign: updated });
    },
  );

  ctx.app.post(
    "/api/newsletter/campaigns",
    requireSession(),
    requirePermission({ newsletter: ["create"] }),
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const body = (await c.req.json().catch(() => ({}))) as Record<
        string,
        unknown
      >;
      const name = asText(body.name, "name").trim();
      if (!name) return c.json({ error: "a campaign needs a name" }, 400);

      /*
       * A campaign nobody chose a template for gets the default one, which is
       * the whole reason a template can be marked default. Without this a
       * business that built a template still sends its first campaign as a
       * bare white page and has no idea why.
       */
      const named = chosenId(body.templateId, "templateId");
      if (named instanceof Error) return c.json({ error: named.message }, 400);
      // A named template has to be this organisation's own, or a guessed id
      // would send a campaign under another business's design.
      if (named && !(await ownedTemplate(orgId, named))) {
        return c.json({ error: "no such template" }, 404);
      }
      const chosen = named ?? (await defaultTemplateId(orgId));

      const wantedSegment = chosenId(body.segmentId, "segmentId");
      if (wantedSegment instanceof Error) {
        return c.json({ error: wantedSegment.message }, 400);
      }
      if (wantedSegment && !(await ownedSegment(orgId, wantedSegment))) {
        return c.json({ error: "no such segment" }, 404);
      }

      const archivedList = await archivedAmong(orgId, null, body.listIds);
      if (archivedList) return c.json({ error: archivedList }, 400);

      const [made] = await db
        .insert(campaigns)
        .values({
          organizationId: orgId,
          name,
          segmentId: wantedSegment,
          subject: asText(body.subject, "subject", name).trim(),
          bodyHtml: asText(body.bodyHtml, "bodyHtml"),
          templateId: chosen,
          // A slug per campaign, whether or not it is published: turning the
          // archive on later must not need a new address.
          archiveSlug: `${slugify(name)}-${crypto.randomUUID().slice(0, 8)}`,
        })
        .returning();
      if (!made) throw new Error("campaign insert returned no row");

      await setLists(orgId, made.id, body.listIds);
      return c.json({ campaign: made }, 201);
    },
  );

  ctx.app.patch(
    "/api/newsletter/campaigns/:id",
    requireSession(),
    requirePermission({ newsletter: ["update"] }),
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const id = idFrom(c);
      if (!id) return c.json({ error: "not found" }, 404);

      const [campaign] = await db
        .select()
        .from(campaigns)
        .where(and(eq(campaigns.id, id), eq(campaigns.organizationId, orgId)))
        .limit(1);
      if (!campaign) return c.json({ error: "not found" }, 404);
      if (!EDITABLE.has(campaign.status)) {
        /**
         * A campaign that is going out, or has gone, is a thing that happened.
         *
         * Editing the body of a running campaign means half the recipients
         * received one letter and half received another, over the same
         * subject line, with no record of which.
         */
        return c.json(
          { error: "a campaign that has been sent cannot be changed" },
          409,
        );
      }

      const body = (await c.req.json().catch(() => ({}))) as Record<
        string,
        unknown
      >;
      const patch: Record<string, unknown> = { updatedAt: new Date() };
      for (const field of [
        "name",
        "subject",
        "bodyHtml",
        "fromName",
        "fromEmail",
      ]) {
        if (body[field] !== undefined) {
          // `asText`, not `String`: `{}` was stored as "[object Object]".
          patch[field] = asText(body[field], field) || null;
        }
      }
      /*
       * A campaign with no subject line is one nobody opens, and an empty
       * string is not a subject. Refused, as the create refuses it: it used
       * to keep the old one and answer 200, so a box emptied on the way past
       * came back on the next load with nothing said.
       */
      if (patch.subject === null) {
        return c.json({ error: "subject cannot be empty" }, 400);
      }
      if (patch.name === null) {
        return c.json({ error: "name cannot be empty" }, 400);
      }
      if (patch.bodyHtml === null) patch.bodyHtml = "";

      if (body.templateId !== undefined) {
        const named = chosenId(body.templateId, "templateId");
        if (named instanceof Error) {
          return c.json({ error: named.message }, 400);
        }
        // Same rule as creation: theirs, or nothing.
        if (named && !(await ownedTemplate(orgId, named))) {
          return c.json({ error: "no such template" }, 404);
        }
        patch.templateId = named;
      }
      if (body.archive !== undefined)
        patch.archive = asFlag(body.archive, "archive", false);

      if (body.segmentId !== undefined) {
        const wantedSegment = chosenId(body.segmentId, "segmentId");
        if (wantedSegment instanceof Error) {
          return c.json({ error: wantedSegment.message }, 400);
        }
        // Same rule as the template: theirs, or nothing.
        if (wantedSegment && !(await ownedSegment(orgId, wantedSegment))) {
          return c.json({ error: "no such segment" }, 404);
        }
        patch.segmentId = wantedSegment;
      }

      if (body.listIds !== undefined) {
        const archivedList = await archivedAmong(orgId, id, body.listIds);
        if (archivedList) return c.json({ error: archivedList }, 400);
      }

      const [updated] = await db
        .update(campaigns)
        .set(patch)
        .where(eq(campaigns.id, id))
        .returning();

      if (body.listIds !== undefined) {
        await setLists(orgId, id, body.listIds);
      }
      return c.json({ campaign: updated });
    },
  );

  /**
   * How many people this would actually reach, before it is sent.
   *
   * Shown beside the list picker, it is the number that stops a business
   * sending to a list it forgot was empty — or to eleven thousand people when
   * it meant to reach eleven.
   */
  ctx.app.get(
    "/api/newsletter/campaigns/:id/audience",
    requireSession(),
    requirePermission({ newsletter: ["read"] }),
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const id = idFrom(c);
      if (!id) return c.json({ error: "not found" }, 404);
      const people = await recipientsFor(orgId, id);
      return c.json({ total: people.length });
    },
  );

  /**
   * One copy, to one address, before eleven thousand go out.
   *
   * Every campaign product has this and every one of them has it for the same
   * reason: the mistakes that matter — a broken link, a placeholder that did
   * not fill, a subject with the wrong month in it — are only visible in a
   * real inbox.
   */
  ctx.app.post(
    "/api/newsletter/campaigns/:id/test",
    requireSession(),
    requirePermission({ newsletter: ["update"] }),
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const id = idFrom(c);
      if (!id) return c.json({ error: "not found" }, 404);
      const body = (await c.req.json().catch(() => ({}))) as { email?: string };
      const to = asText(body.email, "email").trim();
      if (!to.includes("@")) {
        return c.json({ error: "an address to send it to" }, 400);
      }

      const result = await sendTest(orgId, id, to, businessName);
      return "error" in result
        ? c.json({ error: result.error }, 400)
        : c.json({ ok: true });
    },
  );

  /** Sending it: now, or at a time. */
  ctx.app.post(
    "/api/newsletter/campaigns/:id/send",
    requireSession(),
    requirePermission({ newsletter: ["send"] }),
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const id = idFrom(c);
      if (!id) return c.json({ error: "not found" }, 404);

      /*
       * Every message carries an unsubscribe link, and with no address
       * configured that link was this request's own Host, whatever the caller
       * sent, or a bare path that opens nothing in an inbox. Refused here
       * rather than sent without a way out, now or at a time.
       */
      const base = configuredBaseUrl();
      if (!base) {
        return c.json(
          {
            error:
              "set this instance's address first: every campaign carries an unsubscribe link that has to open somewhere",
          },
          409,
        );
      }

      const body = (await c.req.json().catch(() => ({}))) as {
        sendAt?: string;
      };
      if (body.sendAt) {
        /*
         * A moment, read where the business is.
         *
         * The control is `datetime-local`, which sends `2026-10-12T09:00` and
         * says nothing about a zone — and a zone-less date-time is parsed in the
         * *runtime's* zone, which in the shipped container is UTC. So a business
         * in Denver that scheduled a campaign for nine in the morning had nine
         * UTC stored: three in the morning where they are, to their whole list,
         * and the screen then showed them three because the browser renders the
         * instant in its own zone. Typed one time, saved, and a different one
         * read back.
         *
         * `demandMomentTyped` takes a string that names its own zone at its word
         * and treats one that does not as a wall clock belonging to this
         * organization. It refuses an unreadable date through `app.onError`, and
         * the 30th of February rather than rolling it into March.
         */
        const when = demandMomentTyped(body.sendAt, await timezoneFor(orgId));
        /*
         * The same question a send now and a test send ask. A campaign
         * scheduled with no mail to go out through was accepted without a
         * word, then paused itself at the time it was due, which nobody was
         * watching for.
         */
        const [draft] = await db
          .select({ fromEmail: campaigns.fromEmail })
          .from(campaigns)
          .where(and(eq(campaigns.id, id), eq(campaigns.organizationId, orgId)))
          .limit(1);
        if (!draft) return c.json({ error: "not found" }, 404);
        const from =
          draft.fromEmail ?? (await settingsFor(orgId)).fromEmail ?? null;
        if (!(await bulkMail(orgId, from))) {
          return c.json(
            { error: "this instance has no email provider configured" },
            409,
          );
        }
        const [scheduled] = await db
          .update(campaigns)
          .set({ status: "scheduled", sendAt: when, updatedAt: new Date() })
          // Only one that has not gone out: a finished campaign rescheduled
          // went back to `scheduled`, and the scheduler would start it again.
          .where(
            and(
              eq(campaigns.id, id),
              eq(campaigns.organizationId, orgId),
              inArray(campaigns.status, ["draft", "scheduled", "paused"]),
            ),
          )
          .returning();
        if (!scheduled) {
          const [found] = await db
            .select({ status: campaigns.status })
            .from(campaigns)
            .where(
              and(eq(campaigns.id, id), eq(campaigns.organizationId, orgId)),
            )
            .limit(1);
          if (!found) return c.json({ error: "not found" }, 404);
          return c.json(
            {
              error:
                found.status === "running"
                  ? "it is already going out"
                  : found.status === "cancelled"
                    ? "that campaign was cancelled"
                    : "that campaign has already been sent",
            },
            409,
          );
        }
        return c.json({ campaign: scheduled });
      }

      const result = await startCampaign(orgId, id);
      if ("error" in result) {
        return c.json(
          { error: result.error },
          result.error === "not found" ? 404 : 409,
        );
      }

      /**
       * The first batch goes now, not on the next tick.
       *
       * Somebody who presses Send and sees nothing happen for a minute presses
       * it again. The rest is the job's, which is what keeps a campaign from
       * being an outage.
       */
      await sendBatch({
        organizationId: orgId,
        campaignId: id,
        baseUrl: base,
        businessName: await businessName(orgId),
      });

      const [now] = await db
        .select()
        .from(campaigns)
        .where(eq(campaigns.id, id))
        .limit(1);
      return c.json({ campaign: now, toSend: result.toSend });
    },
  );

  /**
   * Stopping one in the middle.
   *
   * A campaign to eleven thousand people going out with the wrong link has to
   * be stoppable, and resumable once it is fixed. The rows already sent stay
   * sent, so resuming writes to the people who have not been written to.
   */
  ctx.app.post(
    "/api/newsletter/campaigns/:id/pause",
    requireSession(),
    requirePermission({ newsletter: ["send"] }),
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const id = idFrom(c);
      if (!id) return c.json({ error: "not found" }, 404);

      const [paused] = await db
        .update(campaigns)
        // A person pausing knows why; clearing the sender's own reason stops
        // a stale "paused after 100 failures" outliving the thing it named.
        .set({ status: "paused", pausedReason: null, updatedAt: new Date() })
        .where(
          and(
            eq(campaigns.id, id),
            eq(campaigns.organizationId, orgId),
            eq(campaigns.status, "running"),
          ),
        )
        .returning();
      if (!paused) return c.json({ error: "it is not going out" }, 409);

      /*
       * The rows a batch has in hand are left in its hands. It asks before
       * each message whether the campaign is still running, stops, and puts
       * back what it did not reach itself; putting them back from here, while
       * it was still sending them, let a resume hand them to a second pass
       * and both sent them. A pass that died holding rows is the next pass's
       * to put back, once they are stale.
       */
      return c.json({ campaign: paused });
    },
  );

  ctx.app.delete(
    "/api/newsletter/campaigns/:id",
    requireSession(),
    requirePermission({ newsletter: ["delete"] }),
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const id = idFrom(c);
      if (!id) return c.json({ error: "not found" }, 404);

      const [campaign] = await db
        .select({ status: campaigns.status })
        .from(campaigns)
        .where(and(eq(campaigns.id, id), eq(campaigns.organizationId, orgId)))
        .limit(1);
      if (!campaign) return c.json({ error: "not found" }, 404);
      if (campaign.status === "running") {
        return c.json({ error: "pause it before deleting it" }, 409);
      }

      await db
        .delete(campaignMessages)
        .where(eq(campaignMessages.campaignId, id));
      await db.delete(campaignLists).where(eq(campaignLists.campaignId, id));
      await db.delete(campaignViews).where(eq(campaignViews.campaignId, id));
      await db.delete(campaignClicks).where(eq(campaignClicks.campaignId, id));
      await db.delete(campaigns).where(eq(campaigns.id, id));
      return c.json({ ok: true });
    },
  );

  /**
   * What happened to it: sent, opened, clicked, bounced, failed.
   *
   * Read from the message rows rather than from counters, because a counter
   * that disagrees with the rows is the figure a business quotes to somebody.
   */
  ctx.app.get(
    "/api/newsletter/campaigns/:id/stats",
    requireSession(),
    requirePermission({ newsletter: ["read"] }),
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const id = idFrom(c);
      if (!id) return c.json({ error: "not found" }, 404);

      const [counts] = await db
        .select({
          total: sql<number>`count(*)::int`,
          sent: sql<number>`count(*) filter (where status = 'sent')::int`,
          pending: sql<number>`count(*) filter (where status = 'pending')::int`,
          failed: sql<number>`count(*) filter (where status = 'failed')::int`,
          bounced: sql<number>`count(*) filter (where status = 'bounced')::int`,
        })
        .from(campaignMessages)
        .where(
          and(
            eq(campaignMessages.campaignId, id),
            eq(campaignMessages.organizationId, orgId),
          ),
        );

      const [views] = await db
        .select({
          total: sql<number>`count(*)::int`,
          people: sql<number>`count(distinct subscriber_id)::int`,
        })
        .from(campaignViews)
        .where(eq(campaignViews.campaignId, id));

      const clicks = await db
        .select({
          url: campaignClicks.url,
          total: sql<number>`count(*)::int`,
        })
        .from(campaignClicks)
        .where(eq(campaignClicks.campaignId, id))
        .groupBy(campaignClicks.url)
        .orderBy(desc(sql`count(*)`))
        .limit(20);

      const failures = await db
        .select({ error: campaignMessages.error })
        .from(campaignMessages)
        .where(
          and(
            eq(campaignMessages.campaignId, id),
            eq(campaignMessages.status, "failed"),
          ),
        )
        .limit(10);

      return c.json({
        counts: counts ?? {
          total: 0,
          sent: 0,
          pending: 0,
          failed: 0,
          bounced: 0,
        },
        views: views ?? { total: 0, people: 0 },
        clicks,
        failures: failures.map((f) => f.error).filter(Boolean),
      });
    },
  );
}

/**
 * Why the lists given cannot be the campaign's, if one of them is archived.
 *
 * An archived list is hidden from the picker and skipped by the send, and an
 * id typed into the request put a campaign on one all the same. One the
 * campaign was already on before it was archived is left alone: the editor
 * sends every list the campaign is on with each tick, and refusing those
 * would refuse every change to a campaign whose list was archived since.
 */
async function archivedAmong(
  organizationId: string,
  campaignId: string | null,
  given: unknown,
): Promise<string | null> {
  const ids = Array.isArray(given)
    ? given.filter(
        (id): id is string => typeof id === "string" && UUID.test(id),
      )
    : [];
  if (ids.length === 0) return null;
  const archived = await db
    .select({ id: lists.id, name: lists.name })
    .from(lists)
    .where(
      and(
        eq(lists.organizationId, organizationId),
        inArray(lists.id, ids),
        eq(lists.archived, true),
      ),
    );
  const already = campaignId
    ? new Set(
        (
          await db
            .select({ listId: campaignLists.listId })
            .from(campaignLists)
            .where(eq(campaignLists.campaignId, campaignId))
        ).map((l) => l.listId),
      )
    : new Set<string>();
  const added = archived.find((l) => !already.has(l.id));
  return added ? `the list "${added.name}" is archived` : null;
}

/** Which lists a campaign goes to, replaced wholesale. */
async function setLists(
  organizationId: string,
  campaignId: string,
  given: unknown,
): Promise<void> {
  const ids = Array.isArray(given)
    ? given.filter(
        (id): id is string => typeof id === "string" && UUID.test(id),
      )
    : [];

  await db
    .delete(campaignLists)
    .where(eq(campaignLists.campaignId, campaignId));
  if (ids.length === 0) return;

  // Checked against this organization's own lists: a guessed id must not put
  // another business's subscribers on the receiving end.
  const mine = await db
    .select({ id: lists.id })
    .from(lists)
    .where(
      and(eq(lists.organizationId, organizationId), inArray(lists.id, ids)),
    );
  if (mine.length === 0) return;

  await db
    .insert(campaignLists)
    .values(mine.map((l) => ({ campaignId, listId: l.id })))
    .onConflictDoNothing();
}

/**
 * The test send, which deliberately does not go through the message rows.
 *
 * A test is not part of the campaign: it must not count towards what was sent,
 * must not stop the real message reaching that address, and must work on a
 * draft that has no recipients at all.
 */
async function sendTest(
  organizationId: string,
  campaignId: string,
  to: string,
  businessName: (organizationId: string) => Promise<string>,
): Promise<{ ok: true } | { error: string }> {
  const [campaign] = await db
    .select()
    .from(campaigns)
    .where(
      and(
        eq(campaigns.id, campaignId),
        eq(campaigns.organizationId, organizationId),
      ),
    )
    .limit(1);
  if (!campaign) return { error: "not found" };

  const [template] = campaign.templateId
    ? await db
        .select()
        .from(templates)
        // Org-filtered: a campaign row carrying another business's template
        // id must not send under their design.
        .where(
          and(
            eq(templates.id, campaign.templateId),
            eq(templates.organizationId, organizationId),
          ),
        )
        .limit(1)
    : [undefined];

  const { fillSubject, wrap } = await import("./render");
  const settings = await settingsFor(organizationId);

  /**
   * Through the server the campaign itself would use, which is the whole
   * point of a test send. It went out through the platform's mail whatever
   * the campaign was configured with, so it proved a server the real send
   * would never touch — and refused outright on an instance whose only mail
   * is one of this module's own.
   */
  const bulk = await bulkMail(
    organizationId,
    campaign.fromEmail ?? settings.fromEmail ?? null,
  );
  if (!bulk) {
    return { error: "this instance has no email provider configured" };
  }
  const base = configuredBaseUrl() ?? "";

  const ctx = {
    recipient: {
      email: to,
      name: "Test",
      // A token that belongs to nobody: the unsubscribe link in a test must
      // not unsubscribe a real person.
      token: "test",
      attribs: {},
    },
    campaignName: campaign.name,
    subject: campaign.subject,
    businessName: await businessName(organizationId),
    baseUrl: base,
    archiveUrl: null,
    businessAddress: settings.businessAddress,
  };

  await bulk.mail.send({
    to,
    subject: `[test] ${fillSubject(campaign.subject, ctx)}`,
    html: wrap({
      body: campaign.bodyHtml,
      template: template?.body ?? null,
      ctx,
    }),
    // The same header the real send builds, or the test proves nothing
    // about the one thing a test send is for: what it looks like arriving.
    from: fromHeader(
      campaign.fromName ?? settings.fromName,
      campaign.fromEmail ?? settings.fromEmail,
    ),
  });
  return { ok: true };
}
