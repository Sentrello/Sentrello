import { afterAll, beforeAll, expect, test } from "bun:test";
import { db, eq, schema, sql } from "@sentrello/db";
import { runModuleMigrations } from "@sentrello/db/module-migrations";
import {
  forgetRetentionSweep,
  retentionBacklog,
  sweepAllRetention,
  sweepRetention,
} from "@sentrello/db/retention";
import { dropOrganization } from "@sentrello/db/testing";
import type {
  RegisteredRetention,
  RetentionPolicy,
} from "@sentrello/module-sdk";
import {
  addRetention,
  registerForTest,
  retentionPolicies,
} from "@sentrello/module-sdk";
import { EVENT_LOG } from "../modules/mod-documents/src/retention";
import { documentEvents } from "../modules/mod-documents/src/schema";
import {
  CLICK_LOG,
  WEBHOOK_DELIVERIES,
} from "../modules/mod-links/src/retention";
import { clicks, webhookDeliveries } from "../modules/mod-links/src/schema";
import {
  BOUNCES,
  CAMPAIGN_CLICKS,
  CAMPAIGN_MESSAGES,
  CAMPAIGN_VIEWS,
} from "../modules/mod-newsletter/src/retention";
import {
  bounces,
  campaignClicks,
  campaignMessages,
  campaignViews,
} from "../modules/mod-newsletter/src/schema";
import { OPERATION_LOG } from "../modules/mod-pos/src/once";
import { operations } from "../modules/mod-pos/src/schema";
import { BOOKING_HISTORY } from "../modules/mod-scheduling/src/history";
import { bookingEvents } from "../modules/mod-scheduling/src/schema";
import {
  AI_MENTIONS,
  AUDITS,
  RANKINGS,
} from "../modules/mod-seo/src/retention";
import {
  aiMentions,
  auditIssues,
  audits,
  rankings,
} from "../modules/mod-seo/src/schema";
import { AUDIT_LOG } from "../modules/mod-shop/src/audit";
import { shopAuditLog } from "../modules/mod-shop/src/schema-sales";
import { MODULES } from "./modules";

/**
 * Nothing in this repository grows for ever, and nothing that must be kept is
 * swept.
 *
 * Thirteen tables here only ever grew: a row per redirect, a row per recipient
 * per campaign, a row per keyword per day, a row per till operation. On a
 * self-hosted box under twenty people, with nobody watching the disk, that is
 * not an incident this year — it is an incident in two years on a customer's
 * own server, where the only answer we had was "buy a bigger server".
 *
 * The engine is Core's and is tested there. What is tested here is **this
 * repository's policies**: that each one is pointed at the right clock, empties
 * the right payload, and is right about its window to the day. That is the half
 * a module gets wrong, and getting it wrong in either direction is serious —
 * a window a day short removes a row somebody needed, a clock on the wrong
 * column removes live state.
 *
 * Every case is driven off the policy objects the modules actually register, so
 * a window edited in a module and not here fails, and a policy quietly dropped
 * from a module's `register` fails too.
 */

const suffix = crypto.randomUUID().slice(0, 8);
const DAY = 24 * 60 * 60 * 1000;

/** Two businesses on one instance, which is what makes the scoping testable. */
let orgId: string;
let otherId: string;

/** `n` days ago, at this moment of the day. */
const daysAgo = (n: number) => new Date(Date.now() - n * DAY);

/**
 * One policy, and how to put a row under it.
 *
 * `seed` writes a row whose clock is exactly `at` and whose payloads — where
 * the policy has any — are full. `holds` answers whether they still are, which
 * is what tells an emptied row from an untouched one.
 */
interface Case {
  policy: RetentionPolicy<never> | RetentionPolicy;
  /** What the module's own window resolves to, per horizon. */
  empty?: number;
  remove: number;
  seed: (organizationId: string, at: Date) => Promise<string>;
  holds?: (id: string) => Promise<boolean>;
  count: (organizationId: string) => Promise<number>;
}

const uuid = () => crypto.randomUUID();

const rows = async (table: unknown, organizationId: string) => {
  const [row] = await db.execute<{ n: number }>(sql`
    select count(*)::int as n from ${table as never}
    where organization_id = ${organizationId}
  `);
  return row?.n ?? 0;
};

const CASES: Record<string, Case> = {
  "links-clicks": {
    policy: CLICK_LOG,
    empty: 30,
    remove: 730,
    seed: async (organizationId, at) => {
      const id = uuid();
      await db.insert(clicks).values({
        id,
        organizationId,
        linkId: uuid(),
        at,
        clickId: `c-${id}`,
        visitorIp: "203.0.113.9",
      });
      return id;
    },
    holds: async (id) => {
      const [row] = await db
        .select({ ip: clicks.visitorIp })
        .from(clicks)
        .where(eq(clicks.id, id));
      return row?.ip !== null && row?.ip !== undefined;
    },
    count: (organizationId) => rows(clicks, organizationId),
  },

  "links-webhook-deliveries": {
    policy: WEBHOOK_DELIVERIES,
    empty: 7,
    remove: 90,
    seed: async (organizationId, at) => {
      const id = uuid();
      await db.insert(webhookDeliveries).values({
        id,
        organizationId,
        webhookId: uuid(),
        event: "click",
        payload: { click: id },
        status: "delivered",
        createdAt: at,
        deliveredAt: at,
      });
      return id;
    },
    holds: async (id) => {
      const [row] = await db
        .select({ payload: webhookDeliveries.payload })
        .from(webhookDeliveries)
        .where(eq(webhookDeliveries.id, id));
      return JSON.stringify(row?.payload ?? {}) !== "{}";
    },
    count: (organizationId) => rows(webhookDeliveries, organizationId),
  },

  "pos-operations": {
    policy: OPERATION_LOG,
    remove: 30,
    seed: async (organizationId, at) => {
      const id = `op-${uuid()}`;
      await db.insert(operations).values({
        id,
        organizationId,
        kind: "line",
        result: { ok: true },
        at,
      });
      return id;
    },
    count: (organizationId) => rows(operations, organizationId),
  },

  "shop-audit-log": {
    policy: AUDIT_LOG,
    remove: 730,
    seed: async (organizationId, at) => {
      const id = uuid();
      await db.insert(shopAuditLog).values({
        id,
        organizationId,
        method: "PATCH",
        path: "/api/shop/products/1",
        status: 200,
        detail: { priceCents: 400 },
        at,
      });
      return id;
    },
    count: (organizationId) => rows(shopAuditLog, organizationId),
  },

  "newsletter-campaign-messages": {
    policy: CAMPAIGN_MESSAGES,
    remove: 730,
    seed: async (organizationId, at) => {
      const id = uuid();
      await db.insert(campaignMessages).values({
        id,
        organizationId,
        campaignId: uuid(),
        subscriberId: uuid(),
        status: "sent",
        sentAt: at,
      });
      return id;
    },
    count: (organizationId) => rows(campaignMessages, organizationId),
  },

  "newsletter-campaign-views": {
    policy: CAMPAIGN_VIEWS,
    remove: 730,
    seed: async (organizationId, at) => {
      const id = uuid();
      await db
        .insert(campaignViews)
        .values({ id, organizationId, campaignId: uuid(), at });
      return id;
    },
    count: (organizationId) => rows(campaignViews, organizationId),
  },

  "newsletter-campaign-clicks": {
    policy: CAMPAIGN_CLICKS,
    remove: 730,
    seed: async (organizationId, at) => {
      const id = uuid();
      await db.insert(campaignClicks).values({
        id,
        organizationId,
        campaignId: uuid(),
        url: "https://example.test",
        at,
      });
      return id;
    },
    count: (organizationId) => rows(campaignClicks, organizationId),
  },

  "newsletter-bounces": {
    policy: BOUNCES,
    remove: 365,
    seed: async (organizationId, at) => {
      const id = uuid();
      await db.insert(bounces).values({
        id,
        organizationId,
        subscriberId: uuid(),
        kind: "soft",
        at,
      });
      return id;
    },
    count: (organizationId) => rows(bounces, organizationId),
  },

  "seo-rankings": {
    policy: RANKINGS,
    empty: 180,
    remove: 1095,
    seed: async (organizationId, at) => {
      const id = uuid();
      await db.insert(rankings).values({
        id,
        organizationId,
        keywordId: uuid(),
        checkedAt: at,
        position: 4,
        topResults: [
          {
            position: 1,
            domain: "example.test",
            url: "https://x",
            kind: "web",
          },
        ],
      });
      return id;
    },
    holds: async (id) => {
      const [row] = await db
        .select({ top: rankings.topResults })
        .from(rankings)
        .where(eq(rankings.id, id));
      return row?.top != null;
    },
    count: (organizationId) => rows(rankings, organizationId),
  },

  "seo-ai-mentions": {
    policy: AI_MENTIONS,
    empty: 180,
    remove: 1095,
    seed: async (organizationId, at) => {
      const id = uuid();
      await db.insert(aiMentions).values({
        id,
        organizationId,
        promptId: uuid(),
        model: "a-model",
        checkedAt: at,
        mentioned: true,
        answer: "a page of generated text",
        citations: ["https://example.test"],
      });
      return id;
    },
    holds: async (id) => {
      const [row] = await db
        .select({ answer: aiMentions.answer, cites: aiMentions.citations })
        .from(aiMentions)
        .where(eq(aiMentions.id, id));
      return row?.answer != null || row?.cites != null;
    },
    count: (organizationId) => rows(aiMentions, organizationId),
  },

  "seo-audits": {
    policy: AUDITS,
    remove: 365,
    seed: async (organizationId, at) => {
      const id = uuid();
      await db.insert(audits).values({
        id,
        organizationId,
        projectId: uuid(),
        startedAt: at,
        finishedAt: at,
        crawledPages: 3,
      });
      await db.insert(auditIssues).values({
        auditId: id,
        url: "https://example.test/a",
        code: "missing-title",
        severity: "error",
      });
      return id;
    },
    count: (organizationId) => rows(audits, organizationId),
  },

  "scheduling-booking-events": {
    policy: BOOKING_HISTORY,
    empty: 365,
    remove: 1095,
    seed: async (organizationId, at) => {
      const id = uuid();
      await db.insert(bookingEvents).values({
        id,
        organizationId,
        bookingId: uuid(),
        action: "rescheduled",
        actor: "somebody@example.test",
        detail: { from: "10:00", to: "11:00" },
        at,
      });
      return id;
    },
    holds: async (id) => {
      const [row] = await db
        .select({ detail: bookingEvents.detail })
        .from(bookingEvents)
        .where(eq(bookingEvents.id, id));
      return row?.detail != null;
    },
    count: (organizationId) => rows(bookingEvents, organizationId),
  },

  "documents-events": {
    policy: EVENT_LOG,
    remove: 365,
    seed: async (organizationId, at) => {
      const id = uuid();
      await db.insert(documentEvents).values({
        id,
        organizationId,
        documentId: uuid(),
        documentName: "Insurance.pdf",
        action: "uploaded",
        at,
      });
      return id;
    },
    count: (organizationId) => rows(documentEvents, organizationId),
  },
};

/** The policy as the engine wants it, with the module id the loader adds. */
const registered = (id: string): RegisteredRetention =>
  ({
    ...(CASES[id]?.policy as object),
    moduleId: "test",
  }) as RegisteredRetention;

beforeAll(async () => {
  for (const [dir, table] of [
    ["mod-links", "__drizzle_migrations_pro_links"],
    ["mod-newsletter", "__drizzle_migrations_newsletter"],
    ["mod-pos", "__drizzle_migrations_mod_pos"],
    ["mod-scheduling", "__drizzle_migrations_scheduling"],
    ["mod-seo", "__drizzle_migrations_mod_seo"],
    ["mod-shop", "__drizzle_migrations_mod_shop"],
    ["mod-documents", "__drizzle_migrations_documents"],
  ] as const) {
    await runModuleMigrations(
      `${import.meta.dir}/../modules/${dir}/drizzle`,
      table,
    );
  }

  orgId = `ret-${suffix}`;
  otherId = `ret-other-${suffix}`;
  await db.insert(schema.organizations).values([
    {
      id: orgId,
      name: `Retention ${suffix}`,
      slug: `retention-${suffix}`,
      createdAt: new Date(),
    },
    {
      id: otherId,
      name: `Retention other ${suffix}`,
      slug: `retention-other-${suffix}`,
      createdAt: new Date(),
    },
  ]);
});

afterAll(async () => {
  await db.delete(auditIssues).where(sql`true`);
  await dropOrganization(orgId, otherId);
  await db
    .delete(schema.organizations)
    .where(eq(schema.organizations.id, orgId));
  await db
    .delete(schema.organizations)
    .where(eq(schema.organizations.id, otherId));
  forgetRetentionSweep();
});

/**
 * Every policy this repository ships is registered by the module that owns it.
 *
 * Written against the modules' own `register`, so a policy defined and never
 * registered — which is a table that quietly goes on growing while the file
 * beside it says otherwise — fails here.
 */
test("every module registers the policies it defines", () => {
  for (const module of Object.values(MODULES)) registerForTest(module);

  const registeredIds = new Set(retentionPolicies().map((p) => p.id));
  const missing = Object.keys(CASES).filter((id) => !registeredIds.has(id));
  expect(missing).toEqual([]);
});

/**
 * To the day, in both directions.
 *
 * A row a day past the window goes; a row a day inside it is still there
 * afterwards. Both halves matter and only one of them is obvious: a sweep that
 * removes nothing passes a test that only checks what survived, and a sweep
 * that removes everything passes one that only checks what went.
 */
test.each(Object.keys(CASES))(
  "%s: removes past the window, to the day",
  async (id) => {
    const c = CASES[id];
    if (!c) throw new Error(id);

    const doomed = await c.seed(orgId, daysAgo(c.remove + 1));
    const spared = await c.seed(orgId, daysAgo(c.remove - 1));
    const before = await c.count(orgId);

    const result = await sweepRetention(registered(id), orgId);
    expect(result.removed).toBeGreaterThanOrEqual(1);

    const after = await c.count(orgId);
    expect(after).toBe(before - result.removed);
    expect(await present(id, doomed)).toBe(false);
    expect(await present(id, spared)).toBe(true);
  },
);

test.each(Object.keys(CASES).filter((id) => CASES[id]?.empty))(
  "%s: empties the payload past the window and leaves the row",
  async (id) => {
    const c = CASES[id];
    if (!c?.empty || !c.holds) throw new Error(id);

    const doomed = await c.seed(orgId, daysAgo(c.empty + 1));
    const spared = await c.seed(orgId, daysAgo(c.empty - 1));

    const result = await sweepRetention(registered(id), orgId);
    expect(result.emptied).toBeGreaterThanOrEqual(1);

    // The row stands; what was on it does not.
    expect(await present(id, doomed)).toBe(true);
    expect(await c.holds(doomed)).toBe(false);
    expect(await c.holds(spared)).toBe(true);
  },
);

/**
 * The other business is not touched.
 *
 * Every statement the engine writes is scoped, and with one organization in a
 * test database a scoped query and an unscoped one return the same thing — so
 * the second business is the only thing that can show the difference.
 */
test.each(Object.keys(CASES))(
  "%s: another business is untouched",
  async (id) => {
    const c = CASES[id];
    if (!c) throw new Error(id);

    const theirs = await c.seed(otherId, daysAgo(c.remove + 1));
    await c.seed(orgId, daysAgo(c.remove + 1));

    await sweepRetention(registered(id), orgId);

    // Old enough to go, and still there, because it is not this sweep's to take.
    expect(await present(id, theirs)).toBe(true);
  },
);

/**
 * A sweep that stops half way loses nothing and repeats nothing.
 *
 * There is no cursor anywhere in the engine: every predicate is the complement
 * of what the sweep writes, so a row already done no longer matches and a row
 * not done still does. Two halves of that, both deterministic — a run that
 * stops before it starts must not half-do a batch, and a run that starts after
 * one batch has already committed must take exactly what is left.
 */
test("an interrupted sweep resumes without loss or duplication", async () => {
  const c = CASES["links-clicks"];
  if (!c) throw new Error("links-clicks");

  const ids: string[] = [];
  for (let i = 0; i < 5; i += 1) {
    ids.push(await c.seed(orgId, daysAgo(c.remove + 1 + i)));
  }

  // Out of budget before it began, which is the night a backlog elsewhere ate
  // the whole minute. Nothing is done, and nothing is half done.
  const none = await sweepRetention(registered("links-clicks"), orgId, {
    batch: 1,
    deadline: Date.now() - 1,
  });
  expect(none.removed).toBe(0);
  // It still says what is owed, which is the number somebody watches.
  expect(none.backlog).toBeGreaterThanOrEqual(5);

  // One batch committed, and then the power went: the row is gone and nothing
  // recorded that it was.
  const done = ids[0];
  if (!done) throw new Error("no rows seeded");
  await db.delete(clicks).where(eq(clicks.id, done));

  const resumed = await sweepRetention(registered("links-clicks"), orgId, {
    batch: 1,
  });
  // Exactly the four that were left: nothing done twice, nothing missed.
  expect(resumed.removed).toBe(4);

  for (const id of ids) expect(await present("links-clicks", id)).toBe(false);
  expect(await retentionBacklog(registered("links-clicks"), orgId)).toBe(0);
});

/**
 * A sweep never puts back what an erasure took out.
 *
 * The engine empties with the erasure's own `emptied`, so the two write the
 * same thing — and the predicate that finds a full payload is the complement of
 * it. A row a person has already been erased from is therefore invisible to the
 * sweep: it is not emptied again, and it is not counted as work that happened.
 */
test("a sweep does not restore or recount what an erasure emptied", async () => {
  const c = CASES["links-clicks"];
  if (!c?.holds) throw new Error("links-clicks");

  // Inside the window, so the sweep would not touch it on age alone.
  const erased = await c.seed(orgId, daysAgo(1));
  await db.update(clicks).set({ visitorIp: null }).where(eq(clicks.id, erased));

  // And one past the window that has also been erased already.
  const old = await c.seed(orgId, daysAgo(400));
  await db.update(clicks).set({ visitorIp: null }).where(eq(clicks.id, old));

  const result = await sweepRetention(registered("links-clicks"), orgId);

  expect(result.emptied).toBe(0);
  expect(await c.holds(erased)).toBe(false);
  expect(await c.holds(old)).toBe(false);
});

/**
 * The crawl's issues go before the crawl does.
 *
 * They are reached by their audit's id and by nothing else, so an audit removed
 * first leaves them orphaned with nothing to find them by — growing in the
 * dark, which is the failure this whole facility exists to prevent.
 */
test("a crawl takes its issues with it", async () => {
  const c = CASES["seo-audits"];
  if (!c) throw new Error("seo-audits");

  const id = await c.seed(orgId, daysAgo(400));
  const result = await sweepRetention(registered("seo-audits"), orgId);

  expect(result.cascaded).toBeGreaterThanOrEqual(1);
  const [left] = await db.execute<{ n: number }>(sql`
    select count(*)::int as n from seo.audit_issues where audit_id = ${id}
  `);
  expect(left?.n).toBe(0);
});

/**
 * A bounce that is the reason somebody was suppressed is kept for ever.
 *
 * The window is housekeeping for soft bounces — a mailbox that was full on
 * Tuesday. A hard bounce and a complaint are the evidence for why this business
 * stopped mailing an address, and a regulator asking why is asking years later.
 */
test("hard bounces and complaints survive their window", async () => {
  const spared: string[] = [];
  for (const kind of ["hard", "complaint"] as const) {
    const id = uuid();
    spared.push(id);
    await db.insert(bounces).values({
      id,
      organizationId: orgId,
      subscriberId: uuid(),
      kind,
      at: daysAgo(4000),
    });
  }
  const soft = await CASES["newsletter-bounces"]?.seed(orgId, daysAgo(4000));

  await sweepRetention(registered("newsletter-bounces"), orgId);

  // Ten years old and still here, because why an address was suppressed is
  // the question asked years later.
  for (const id of spared) {
    expect(await present("newsletter-bounces", id)).toBe(true);
  }
  expect(await present("newsletter-bounces", soft ?? "")).toBe(false);
});

/**
 * Live state is never swept, however old.
 *
 * A campaign message that has not been sent is the send queue; a delivery that
 * has not been made is the retry queue; a crawl that has not finished is being
 * polled for. The engine reads a null clock as "this has not finished" and
 * leaves it alone — which is the difference between housekeeping and deleting
 * somebody's work.
 */
test("a row that has not finished is left alone whatever its age", async () => {
  const pending = uuid();
  await db.insert(campaignMessages).values({
    id: pending,
    organizationId: orgId,
    campaignId: uuid(),
    subscriberId: uuid(),
    status: "pending",
    sentAt: null,
  });

  const queued = uuid();
  await db.insert(webhookDeliveries).values({
    id: queued,
    organizationId: orgId,
    webhookId: uuid(),
    event: "click",
    payload: { click: queued },
    status: "pending",
    createdAt: daysAgo(4000),
  });

  await sweepRetention(registered("newsletter-campaign-messages"), orgId);
  await sweepRetention(registered("links-webhook-deliveries"), orgId);

  expect(await present("newsletter-campaign-messages", pending)).toBe(true);
  expect(await present("links-webhook-deliveries", queued)).toBe(true);
  // And its payload, which a sweep would otherwise have taken at seven days.
  const [row] = await db
    .select({ payload: webhookDeliveries.payload })
    .from(webhookDeliveries)
    .where(eq(webhookDeliveries.id, queued));
  expect(row?.payload).toEqual({ click: queued });
});

/**
 * Nothing financial can be pointed at from here.
 *
 * The compiler refuses it — `NotStatutory` resolves a statutory table to
 * `never` — and this is the other half, for a policy that reached the registry
 * from JavaScript, through a cast, or from a module built against a shorter
 * list. A till's takings, a shop's orders and an invoice are the same kind of
 * record and none of them is a log.
 */
test("a financial table is refused at registration", () => {
  const invoices = {
    _: { name: "invoices" },
    id: { name: "id", getSQL: () => null },
    organizationId: { name: "organization_id", getSQL: () => null },
    [Symbol.for("drizzle:Name")]: "invoices",
  };

  expect(() =>
    addRetention({
      id: "test-invoices",
      moduleId: "test",
      label: "Invoices",
      table: invoices as never,
      clock: { name: "created_at", getSQL: () => null },
      window: () => ({ removeAfterDays: 1 }),
    }),
  ).toThrow(/statutory/);
});

/**
 * The whole instance, in one pass, with every policy isolated from the rest.
 *
 * What this proves that the per-policy cases do not: a policy that throws costs
 * its own table and nothing else. pg-boss marks a whole job failed on a throw
 * and waits for tomorrow, so one module's bad policy escaping would be every
 * other module's table quietly never swept again.
 */
test("one failing policy does not stop the others", async () => {
  const id = await CASES["pos-operations"]?.seed(orgId, daysAgo(400));

  const broken: RegisteredRetention = {
    ...registered("pos-operations"),
    id: "test-broken",
    window: () => {
      throw new Error("this policy is wrong");
    },
  };

  const report = await sweepAllRetention([
    broken,
    registered("pos-operations"),
  ]);

  expect(report.failed.map((f) => f.policy)).toContain("test-broken");
  expect(report.removed).toBeGreaterThanOrEqual(1);
  expect(await present("pos-operations", id ?? "")).toBe(false);
});

/** Whether a seeded row is still there, by the policy that made it. */
async function present(id: string, rowId: string): Promise<boolean> {
  const table = {
    "links-clicks": sql`links.clicks`,
    "links-webhook-deliveries": sql`links.webhook_deliveries`,
    "pos-operations": sql`pos.operations`,
    "shop-audit-log": sql`shop.audit_log`,
    "newsletter-campaign-messages": sql`newsletter.campaign_messages`,
    "newsletter-campaign-views": sql`newsletter.campaign_views`,
    "newsletter-campaign-clicks": sql`newsletter.campaign_clicks`,
    "newsletter-bounces": sql`newsletter.bounces`,
    "seo-rankings": sql`seo.rankings`,
    "seo-ai-mentions": sql`seo.ai_mentions`,
    "seo-audits": sql`seo.audits`,
    "scheduling-booking-events": sql`scheduling.scheduling_booking_events`,
    "documents-events": sql`storage.document_events`,
  }[id];
  if (!table) throw new Error(`no table for ${id}`);

  const [row] = await db.execute<{ n: number }>(
    sql`select count(*)::int as n from ${table} where id = ${rowId}`,
  );
  return (row?.n ?? 0) > 0;
}
