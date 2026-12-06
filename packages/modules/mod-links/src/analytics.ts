import {
  activeOrganizationId,
  requirePermission,
  requireSession,
} from "@sentrello/auth/hono";
import {
  and,
  db,
  eq,
  gte,
  isNotNull,
  lte,
  notInArray,
  schema,
  sql,
} from "@sentrello/db";
import { asChoice, asIdOrNothing } from "@sentrello/db/request-values";
import { momentAt, timezoneFor } from "@sentrello/db/timezone";
import type { ModuleContext, RouteContext } from "@sentrello/module-sdk";
import { asTotal } from "./helpers";
import { clicks, events, link as linkTable } from "./schema";

/**
 * What happened, grouped however somebody asks.
 *
 * One route rather than a dozen, because every one of these questions is the
 * same query with a different column in the GROUP BY — and a dozen routes is a
 * dozen places for the robot filter or the organization scope to be forgotten.
 *
 * **Robots are excluded from every figure by default.** A link pasted into a
 * chat window is fetched by that window to draw a preview, and a business
 * whose click count included those would believe a campaign worked. They are
 * counted and can be asked for; they are never mixed in.
 */
/**
 * Revenue in the business's own money, not three currencies added together.
 *
 * Every figure here summed `amount_cents` straight and the screen rendered the
 * total in the business's currency — so a shop taking a €100 sale and a $100
 * sale through the conversion endpoint was shown 200 of its own money, a number
 * that was never true in any currency. A link's revenue is the whole reason
 * this table is read.
 *
 * `rate_micro` is fixed on each event when it arrives, the way an invoice
 * carries the rate it was raised at, so a rate recorded next March cannot
 * restate what a link earned in October. Null means the business has never
 * priced that currency, and it counts at par — which is exactly what every one
 * of these figures did before the column existed, so no instance's numbers move
 * except the ones that were wrong.
 *
 * One expression rather than three copies: a revenue figure that disagrees with
 * the revenue figure beside it is the bug this product has written most often.
 */
const MONEY_IN_BASE = sql<number>`coalesce(sum(
  round(${events.amountCents}::numeric * coalesce(${events.rateMicro}, 1000000) / 1000000)
), 0)::bigint`;

const DIMENSIONS = {
  country: clicks.country,
  region: clicks.region,
  city: clicks.city,
  device: clicks.device,
  browser: clicks.browser,
  os: clicks.os,
  referer: clicks.referer,
  trigger: clicks.trigger,
  link: clicks.linkId,
} as const;

type Dimension = keyof typeof DIMENSIONS;

export function registerAnalytics(ctx: ModuleContext) {
  ctx.app.get(
    "/api/links/analytics",
    requireSession(),
    requirePermission({ links: ["read"] }),
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const window = await periodFrom(c, orgId);
      const linkId = c.req.query("linkId");
      const groupBy = (c.req.query("groupBy") ?? "country") as Dimension;
      if (!Object.hasOwn(DIMENSIONS, groupBy)) {
        return c.json({ error: `nothing is grouped by ${groupBy}` }, 400);
      }

      const column = DIMENSIONS[groupBy];
      const rows = await db
        .select({
          value: column,
          clicks: sql<number>`count(*)::int`,
          people: sql<number>`count(distinct ${clicks.visitorHash})::int`,
        })
        .from(clicks)
        .where(
          and(
            eq(clicks.organizationId, orgId),
            ...(linkId ? [eq(clicks.linkId, linkId)] : []),
            ...bounded(window),
            ...robots(c),
          ),
        )
        .groupBy(column)
        .orderBy(sql`count(*) desc`)
        .limit(100);

      /**
       * Whether this instance can place a visitor at all.
       *
       * Three groupings — country, region, city — depend on something outside
       * this module: a header a reverse proxy sets, or a geography file it is
       * pointed at. With neither, all three come back as one "unknown" row,
       * which reads as "nobody visited from anywhere" rather than "this is
       * not set up". The failure was a line in the server log, which is not
       * where the person looking at the empty screen is.
       *
       * Asked as "has any visitor ever been placed", because that is the only
       * question with a true answer: a proxy header cannot be detected
       * without a request to read it from.
       */
      let geography: { placed: boolean; fileConfigured: boolean } | undefined;
      if (groupBy === "country" || groupBy === "region" || groupBy === "city") {
        const [ever] = await db
          .select({ total: sql<number>`count(*)::int` })
          .from(clicks)
          .where(
            and(
              eq(clicks.organizationId, orgId),
              sql`${clicks.country} is not null`,
            ),
          )
          .limit(1);
        geography = {
          placed: (ever?.total ?? 0) > 0,
          fileConfigured: Boolean(process.env.SENTRELLO_GEOIP_CSV),
        };
      }

      return c.json({
        groupBy,
        geography,
        rows: rows.map((row) => ({
          // Null is an honest answer and "unknown" is a readable one. A blank
          // cell reads as a bug in the screen.
          value: row.value ?? "unknown",
          clicks: row.clicks,
          people: row.people,
        })),
      });
    },
  );

  /**
   * The same numbers over time, for the chart.
   *
   * Bucketed in SQL rather than in the browser: a year of clicks is a lot of
   * rows to send somewhere just to count them again.
   */
  ctx.app.get(
    "/api/links/analytics/timeseries",
    requireSession(),
    requirePermission({ links: ["read"] }),
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const window = await periodFrom(c, orgId);
      const linkId = c.req.query("linkId");
      const by = asChoice(c.req.query("by"), "by", ["day", "hour"], "day");

      const bucket =
        by === "hour"
          ? sql<string>`to_char(date_trunc('hour', ${clicks.at}), 'YYYY-MM-DD"T"HH24:00')`
          : sql<string>`to_char(date_trunc('day', ${clicks.at}), 'YYYY-MM-DD')`;

      const rows = await db
        .select({
          at: bucket,
          clicks: sql<number>`count(*)::int`,
          people: sql<number>`count(distinct ${clicks.visitorHash})::int`,
        })
        .from(clicks)
        .where(
          and(
            eq(clicks.organizationId, orgId),
            ...(linkId ? [eq(clicks.linkId, linkId)] : []),
            ...bounded(window),
            ...robots(c),
          ),
        )
        .groupBy(bucket)
        .orderBy(bucket);

      return c.json({ by, rows });
    },
  );

  /**
   * Clicks, then the people who did something, then what they spent.
   *
   * The three numbers the module exists for. A shortener answers the first; a
   * business deciding where to spend next month needs all three beside each
   * other, which is the difference between counting clicks and attribution.
   */
  ctx.app.get(
    "/api/links/analytics/funnel",
    requireSession(),
    requirePermission({ links: ["read"] }),
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const window = await periodFrom(c, orgId);
      const linkId = c.req.query("linkId");

      const [clickRow] = await db
        .select({
          clicks: sql<number>`count(*)::int`,
          people: sql<number>`count(distinct ${clicks.visitorHash})::int`,
        })
        .from(clicks)
        .where(
          and(
            eq(clicks.organizationId, orgId),
            ...(linkId ? [eq(clicks.linkId, linkId)] : []),
            ...bounded(window),
            ...robots(c),
          ),
        );

      const eventRows = await db
        .select({
          kind: events.kind,
          count: sql<number>`count(*)::int`,
          amountCents: MONEY_IN_BASE.mapWith(asTotal),
        })
        .from(events)
        .where(
          and(
            eq(events.organizationId, orgId),
            ...(linkId ? [eq(events.linkId, linkId)] : []),
            ...(window.from ? [gte(events.at, window.from)] : []),
            ...(window.to ? [lte(events.at, window.to)] : []),
          ),
        )
        .groupBy(events.kind);

      const leads = eventRows.find((row) => row.kind === "lead");
      const sales = eventRows.find((row) => row.kind === "sale");

      /*
       * And the leads the platform's own form produced.
       *
       * Until 2026-09-28 a lead reached this report by exactly one route: an
       * API the business's *external* back end had to call with a tracking
       * key. So a business using the platform's own embedded form — the one
       * thing here that is ours end to end — had a funnel that counted clicks
       * and never a lead, which is the one comparison the module exists for.
       *
       * Core stores the click id the embed carried back and knows nothing
       * about this module; the join is made here, which is the only direction
       * that can work.
       *
       * Counted only where the click is one of this business's own, and only
       * where the same click has not already reported a lead through the API
       * — a business doing both should not see its leads doubled.
       */
      const reported = db
        .select({ clickId: events.clickId })
        .from(events)
        .where(and(eq(events.organizationId, orgId), eq(events.kind, "lead")));

      const [fromOurForm] = await db
        .select({ count: sql<number>`count(*)::int` })
        .from(schema.formSubmissions)
        .innerJoin(
          clicks,
          and(
            eq(clicks.clickId, schema.formSubmissions.clickId),
            eq(clicks.organizationId, orgId),
          ),
        )
        .where(
          and(
            eq(schema.formSubmissions.organizationId, orgId),
            isNotNull(schema.formSubmissions.clickId),
            ...(linkId ? [eq(clicks.linkId, linkId)] : []),
            ...(window.from
              ? [gte(schema.formSubmissions.createdAt, window.from)]
              : []),
            ...(window.to
              ? [lte(schema.formSubmissions.createdAt, window.to)]
              : []),
            notInArray(schema.formSubmissions.clickId, reported),
          ),
        );

      /*
       * And the same funnel per A/B destination, which is what an A/B test is.
       *
       * `clicks.variant_url` has recorded which of a link's destinations each
       * visitor was sent to since split testing was built, and nothing ever read
       * it: a business could set two destinations, split the traffic and never
       * find out which one won. Every report counted the link as one thing.
       *
       * Two passes joined in memory, for the reason the by-link report gives:
       * joining clicks to events multiplies rows, and a variant with a hundred
       * clicks and two sales would report two hundred clicks.
       *
       * Only when a link is named. Across a whole account "variant B" belongs to
       * several different tests and the column is a URL, so one list of URLs
       * would be adding up unrelated experiments.
       */
      const variants = linkId
        ? await (async () => {
            const sent = await db
              .select({
                variantUrl: clicks.variantUrl,
                clicks: sql<number>`count(*)::int`,
                people: sql<number>`count(distinct ${clicks.visitorHash})::int`,
              })
              .from(clicks)
              .where(
                and(
                  eq(clicks.organizationId, orgId),
                  eq(clicks.linkId, linkId),
                  isNotNull(clicks.variantUrl),
                  ...bounded(window),
                  ...robots(c),
                ),
              )
              .groupBy(clicks.variantUrl);
            if (sent.length === 0) return [];

            // Attributed through the click, because an event knows which click
            // it came from and nothing else knows which destination that was.
            const won = await db
              .select({
                variantUrl: clicks.variantUrl,
                kind: events.kind,
                count: sql<number>`count(*)::int`,
                amountCents: MONEY_IN_BASE.mapWith(asTotal),
              })
              .from(events)
              .innerJoin(
                clicks,
                and(
                  eq(clicks.clickId, events.clickId),
                  eq(clicks.organizationId, orgId),
                ),
              )
              .where(
                and(
                  eq(events.organizationId, orgId),
                  eq(clicks.linkId, linkId),
                  isNotNull(clicks.variantUrl),
                  ...(window.from ? [gte(events.at, window.from)] : []),
                  ...(window.to ? [lte(events.at, window.to)] : []),
                ),
              )
              .groupBy(clicks.variantUrl, events.kind);

            return sent
              .map((row) => {
                const mine = won.filter((w) => w.variantUrl === row.variantUrl);
                return {
                  url: row.variantUrl as string,
                  clicks: row.clicks,
                  people: row.people,
                  leads: mine.find((w) => w.kind === "lead")?.count ?? 0,
                  sales: mine.find((w) => w.kind === "sale")?.count ?? 0,
                  salesCents:
                    mine.find((w) => w.kind === "sale")?.amountCents ?? 0,
                };
              })
              .sort((a, b) => b.clicks - a.clicks);
          })()
        : [];

      return c.json({
        clicks: clickRow?.clicks ?? 0,
        people: clickRow?.people ?? 0,
        leads: (leads?.count ?? 0) + (fromOurForm?.count ?? 0),
        sales: sales?.count ?? 0,
        salesCents: sales?.amountCents ?? 0,
        variants,
      });
    },
  );

  /**
   * The same funnel per link, which is the question "which of these worked".
   *
   * Clicks and events are counted in separate passes and joined here rather
   * than in one query with two joins: joining clicks to events multiplies the
   * rows, and a link with 100 clicks and 2 sales would report 200 clicks.
   */
  ctx.app.get(
    "/api/links/analytics/by-link",
    requireSession(),
    requirePermission({ links: ["read"] }),
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const window = await periodFrom(c, orgId);

      const [clickRows, eventRows, linkRows] = await Promise.all([
        db
          .select({
            linkId: clicks.linkId,
            clicks: sql<number>`count(*)::int`,
            people: sql<number>`count(distinct ${clicks.visitorHash})::int`,
          })
          .from(clicks)
          .where(
            and(
              eq(clicks.organizationId, orgId),
              ...bounded(window),
              ...robots(c),
            ),
          )
          .groupBy(clicks.linkId),
        db
          .select({
            linkId: events.linkId,
            kind: events.kind,
            count: sql<number>`count(*)::int`,
            amountCents: MONEY_IN_BASE.mapWith(asTotal),
          })
          .from(events)
          .where(
            and(
              eq(events.organizationId, orgId),
              ...(window.from ? [gte(events.at, window.from)] : []),
              ...(window.to ? [lte(events.at, window.to)] : []),
            ),
          )
          .groupBy(events.linkId, events.kind),
        db
          .select({
            id: linkTable.id,
            key: linkTable.key,
            url: linkTable.url,
          })
          .from(linkTable)
          .where(eq(linkTable.organizationId, orgId)),
      ]);

      // Looked up, not searched: a find per link was links × groups.
      const clicksBy = new Map(clickRows.map((click) => [click.linkId, click]));
      const eventsBy = new Map(
        eventRows.map((event) => [`${event.linkId}:${event.kind}`, event]),
      );
      const rows = linkRows
        .map((row) => {
          const seen = clicksBy.get(row.id);
          const leads = eventsBy.get(`${row.id}:lead`);
          const sales = eventsBy.get(`${row.id}:sale`);
          return {
            linkId: row.id,
            key: row.key,
            url: row.url,
            clicks: seen?.clicks ?? 0,
            people: seen?.people ?? 0,
            leads: leads?.count ?? 0,
            sales: sales?.count ?? 0,
            salesCents: sales?.amountCents ?? 0,
          };
        })
        .filter((row) => row.clicks > 0 || row.leads > 0 || row.sales > 0)
        .sort((a, b) => b.salesCents - a.salesCents || b.clicks - a.clicks);

      return c.json({ rows });
    },
  );

  /**
   * The events themselves, most recent first.
   *
   * A list rather than a total, because "somebody signed up twenty minutes
   * ago from the newsletter" is what makes a business believe the totals.
   */
  ctx.app.get(
    "/api/links/events",
    requireSession(),
    requirePermission({ links: ["read"] }),
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const window = await periodFrom(c, orgId);
      // An id or nothing. `?linkId=x` reached Postgres as a uuid, and its
      // refusal came back a 404, as though the list itself were missing.
      const linkId = asIdOrNothing(c.req.query("linkId"), "linkId");
      const rows = await db
        .select()
        .from(events)
        .where(
          and(
            eq(events.organizationId, orgId),
            ...(linkId ? [eq(events.linkId, linkId)] : []),
            ...(window.from ? [gte(events.at, window.from)] : []),
            ...(window.to ? [lte(events.at, window.to)] : []),
          ),
        )
        .orderBy(sql`${events.at} desc`)
        .limit(200);
      return c.json({ events: rows });
    },
  );
}

interface Window {
  from?: Date;
  to?: Date;
}

/**
 * The period being asked about.
 *
 * A named interval by default, because nobody wants to type two dates to see
 * last week. Bare dates are stretched to whole days for the same reason the
 * accounting reports do it: "to the 23rd" means the end of the 23rd, and
 * reading it as midnight is how a report run in the afternoon shows none of
 * the morning.
 */
/**
 * The window a report covers, in the business's own day.
 *
 * `clicks.at` is an instant, and a bare date was stretched to the end of that
 * day in **UTC** — so "to 30 September" for a business in New York stopped four
 * hours before their day did, and the evening's clicks were missing from the
 * report. The same fault the ledger's period bounds had.
 */
async function periodFrom(c: RouteContext, orgId: string): Promise<Window> {
  const interval = c.req.query("interval");
  if (interval && interval !== "all") {
    const days: Record<string, number> = {
      "24h": 1,
      "7d": 7,
      "30d": 30,
      "90d": 90,
      "1y": 365,
    };
    const span = days[interval];
    if (span) {
      return { from: new Date(Date.now() - span * 24 * 60 * 60 * 1000) };
    }
  }

  const zone = await timezoneFor(orgId);
  const parse = (value: string | undefined, endOfDay = false) => {
    if (!value) return undefined;
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return undefined;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(value.trim())) return date;
    const parts = {
      year: date.getUTCFullYear(),
      month: date.getUTCMonth() + 1,
      day: date.getUTCDate(),
      hours: 0,
      minutes: 0,
    };
    if (!endOfDay) return momentAt(parts, zone);
    // From the next day's parts, because a day the clocks changed is not
    // twenty-four hours long.
    const next = new Date(Date.UTC(parts.year, parts.month - 1, parts.day));
    next.setUTCDate(next.getUTCDate() + 1);
    return new Date(
      momentAt(
        {
          year: next.getUTCFullYear(),
          month: next.getUTCMonth() + 1,
          day: next.getUTCDate(),
          hours: 0,
          minutes: 0,
        },
        zone,
      ).getTime() - 1,
    );
  };
  return {
    from: parse(c.req.query("start")),
    to: parse(c.req.query("end"), true),
  };
}

function bounded(window: Window) {
  return [
    ...(window.from ? [gte(clicks.at, window.from)] : []),
    ...(window.to ? [lte(clicks.at, window.to)] : []),
  ];
}

/** Robots out unless somebody deliberately asks for them. */
function robots(c: RouteContext) {
  return c.req.query("bots") === "yes" ? [] : [sql`${clicks.device} <> 'bot'`];
}
