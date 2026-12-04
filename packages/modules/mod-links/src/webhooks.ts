import { createHmac } from "node:crypto";
import {
  activeOrganizationId,
  requirePermission,
  requireSession,
} from "@sentrello/auth/hono";
import { and, at, db, desc, eq, gte, lte, sql } from "@sentrello/db";
import { asFlag } from "@sentrello/db/request-values";
import { record } from "@sentrello/db/security-events";
import { asText } from "@sentrello/db/text-columns";
import { dayAfter, demandDay } from "@sentrello/db/timezone";
import type { ModuleContext, RouteContext } from "@sentrello/module-sdk";
import { mayCall, secrets } from "@sentrello/module-sdk";
import type { ModuleOnly } from "./helpers";
import { webhookDeliveries, webhooks } from "./schema";

/**
 * Telling the business's own systems what happened.
 *
 * The platform's job system is the extension point for code we run; a
 * customer cannot run our jobs. When a click lands or a conversion fires,
 * this posts to a URL the business gave us — signed, retried, and given up on
 * eventually, with every attempt visible on a screen rather than in a log
 * file on a server they may not have shell access to.
 */

/** The three things worth telling somebody about. */
export const WEBHOOK_EVENTS = ["click", "lead", "sale"] as const;

/**
 * Minutes until the next try, by how many tries have already failed.
 *
 * Backing off rather than hammering: a receiver that is down for a deploy is
 * back within the first two retries, and one that is down for the day gets a
 * handful of polite attempts instead of a thousand. After the last entry —
 * six attempts across roughly fifteen hours — the delivery is abandoned, and
 * the log says so, because retrying for ever turns one dead endpoint into a
 * permanent background job.
 */
export const RETRY_MINUTES = [1, 5, 30, 120, 720] as const;

/** How long a webhook may wait for somebody else's server. */
const TIMEOUT_MS = 10_000;

/** How many due deliveries one sweep takes on. */
const SWEEP_LIMIT = 100;

/**
 * What goes in the signature header: `t=<unix seconds>,v1=<hex>`.
 *
 * The HMAC covers the timestamp as well as the body, so a captured call
 * cannot be replayed later as a fresh one — a receiver that checks the
 * timestamp is checking something the signature vouches for.
 */
export function sign(secret: string, timestamp: number, body: string): string {
  const mac = createHmac("sha256", secret)
    .update(`${timestamp}.${body}`)
    .digest("hex");
  return `t=${timestamp},v1=${mac}`;
}

/**
 * Queue one event for every endpoint of this business that wants it.
 *
 * A row per endpoint, not per event: two endpoints are two deliveries with
 * two histories, and one of them failing must not hide the other succeeding.
 * Callers treat a failure here as loggable, never fatal — a webhook that
 * cannot be queued must not lose a click or refuse a sale.
 */
export async function fanOut(
  organizationId: string,
  event: (typeof WEBHOOK_EVENTS)[number],
  payload: Record<string, unknown>,
): Promise<void> {
  const hooks = await db
    .select()
    .from(webhooks)
    .where(eq(webhooks.organizationId, organizationId));
  const wanted = hooks.filter((hook) => hook.events.includes(event));
  if (wanted.length === 0) return;

  // Due now by this process's clock, not the column's database-side default.
  // The sweep compares against the application's clock, and a database whose
  // clock sits seconds ahead — a containerised Postgres drifts — would leave
  // a fresh delivery "not due yet". One clock for writing and comparing.
  const now = new Date();
  await db.insert(webhookDeliveries).values(
    wanted.map((hook) => ({
      organizationId,
      webhookId: hook.id,
      event,
      payload: { event, ...payload },
      nextAttemptAt: now,
    })),
  );
}

/**
 * Deliver everything that is due.
 *
 * One pass, oldest first, a hundred at a time — the same frequent-and-small
 * shape as the newsletter's sender. Each delivery's URL is judged again
 * before anything is sent: DNS can change between the day an endpoint was
 * accepted and today, and yesterday's public name pointing at `127.0.0.1`
 * now is exactly the trick the guard exists for.
 */
export async function deliverDue(
  now: Date = new Date(),
  /**
   * The sender, so a test can watch without anything leaving the machine.
   * Typed as the one call rather than as `fetch` itself, which carries
   * `preconnect`.
   */
  send: (url: string, init: RequestInit) => Promise<Response> = fetch,
): Promise<{ delivered: number; retried: number; abandoned: number }> {
  const due = await db
    .select({ delivery: webhookDeliveries, hook: webhooks })
    .from(webhookDeliveries)
    .innerJoin(webhooks, eq(webhookDeliveries.webhookId, webhooks.id))
    .where(
      and(
        eq(webhookDeliveries.status, "pending"),
        lte(webhookDeliveries.nextAttemptAt, now),
      ),
    )
    .orderBy(webhookDeliveries.nextAttemptAt)
    .limit(SWEEP_LIMIT);

  const outcome = { delivered: 0, retried: 0, abandoned: 0 };

  for (const { delivery, hook } of due) {
    const answer = await attempt(delivery, hook, send);

    if (answer.ok) {
      outcome.delivered += 1;
      await db
        .update(webhookDeliveries)
        .set({
          status: "delivered",
          attempts: delivery.attempts + 1,
          lastStatus: answer.status,
          lastError: null,
          deliveredAt: now,
        })
        .where(eq(webhookDeliveries.id, delivery.id));
      continue;
    }

    const attempts = delivery.attempts + 1;
    const minutes = RETRY_MINUTES[attempts - 1];
    const abandoned = minutes === undefined;
    if (abandoned) outcome.abandoned += 1;
    else outcome.retried += 1;

    await db
      .update(webhookDeliveries)
      .set({
        status: abandoned ? "abandoned" : "pending",
        attempts,
        lastStatus: answer.status ?? null,
        lastError: answer.why,
        ...(abandoned
          ? {}
          : { nextAttemptAt: new Date(now.getTime() + minutes * 60_000) }),
      })
      .where(eq(webhookDeliveries.id, delivery.id));
  }

  return outcome;
}

type Delivery = typeof webhookDeliveries.$inferSelect;
type Hook = typeof webhooks.$inferSelect;

async function attempt(
  delivery: Delivery,
  hook: Hook,
  send: (url: string, init: RequestInit) => Promise<Response>,
): Promise<{ ok: boolean; status?: number; why?: string }> {
  const allowed = await mayCall(hook.url, {
    allowInsecure: hook.allowInsecure,
  });
  if (!allowed.ok) return { ok: false, why: allowed.why };

  let secret: string;
  try {
    secret = secrets.open(hook.secret);
  } catch {
    return { ok: false, why: "the endpoint's secret cannot be opened" };
  }

  const body = JSON.stringify(delivery.payload);
  const timestamp = Math.floor(Date.now() / 1000);

  const controller = new AbortController();
  const giveUp = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    const answer = await send(hook.url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "user-agent": "Sentrello-Webhook/1",
        "x-sentrello-event": delivery.event,
        "x-sentrello-delivery": delivery.id,
        "x-sentrello-signature": sign(secret, timestamp, body),
      },
      body,
      // A redirect is the guard's question again from a place we are no
      // longer looking. An endpoint that moved can be re-pointed.
      redirect: "manual",
      signal: controller.signal,
    });
    if (!answer.ok) {
      return {
        ok: false,
        status: answer.status,
        why: `that server answered ${answer.status}`,
      };
    }
    return { ok: true, status: answer.status };
  } catch (error) {
    const why =
      (error as Error).name === "AbortError"
        ? "that server did not answer in ten seconds"
        : (error as Error).message.slice(0, 200);
    return { ok: false, why };
  } finally {
    clearTimeout(giveUp);
  }
}

export function registerWebhooks(ctx: ModuleContext, moduleOnly: ModuleOnly) {
  /**
   * The sweep, every minute.
   *
   * Re-checked per run, not just at boot: the schedule keeps firing after a
   * licence lapses, and a delivery that still goes out is the paid feature
   * working unattended. Nothing new is queued on a lapsed instance anyway —
   * the redirect declines — but the queue must stop draining too.
   */
  ctx.registerJob({
    name: "webhooks",
    cron: "* * * * *",
    handler: async () => {
      if (!ctx.entitled({ module: "links" }))
        return { skipped: "not entitled" };
      return deliverDue();
    },
  });

  ctx.app.get(
    "/api/links/webhooks",
    requireSession(),
    requirePermission({ links: ["read"] }),
    moduleOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const rows = await db
        .select()
        .from(webhooks)
        .where(eq(webhooks.organizationId, orgId))
        .orderBy(desc(webhooks.createdAt));
      return c.json({
        // Never the secret — it was shown once, when it was issued.
        webhooks: rows.map(({ secret: _secret, ...hook }) => hook),
      });
    },
  );

  ctx.app.post(
    "/api/links/webhooks",
    requireSession(),
    requirePermission({ links: ["update"] }),
    moduleOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const body = (await c.req.json().catch(() => ({}))) as Record<
        string,
        unknown
      >;

      const url = asText(body.url, "url").trim().slice(0, 2048);
      const allowInsecure = asFlag(body.allowInsecure, "allowInsecure", false);
      const allowed = await mayCall(url, { allowInsecure });
      if (!allowed.ok) return c.json({ error: allowed.why }, 400);

      const asked = body.events;
      const events = Array.isArray(asked)
        ? WEBHOOK_EVENTS.filter((event) => asked.includes(event))
        : [...WEBHOOK_EVENTS];
      if (events.length === 0) {
        return c.json(
          { error: "pick at least one event to be told about" },
          400,
        );
      }

      /**
       * Issued here, returned once, and sealed in the row.
       *
       * The receiver keeps it and uses it to verify our signature. A secret
       * that can be read back is a secret that leaks from a screen left
       * open; a business that loses one deletes the endpoint and adds it
       * again.
       */
      const secret = `srws_${crypto.randomUUID().replace(/-/g, "")}`;
      const [made] = await db
        .insert(webhooks)
        .values({
          organizationId: orgId,
          url,
          secret: secrets.seal(secret),
          events,
          allowInsecure,
        })
        .returning();
      if (!made) throw new Error("the webhook was not written");

      // The destination and what it hears — never the signing secret.
      await record({
        organizationId: orgId,
        actor: c.get("session").user,
        action: "links.webhook.created",
        detail: { url, events },
      });

      const { secret: _sealed, ...hook } = made;
      return c.json({ webhook: hook, secret }, 201);
    },
  );

  ctx.app.delete(
    "/api/links/webhooks/:id",
    requireSession(),
    requirePermission({ links: ["update"] }),
    moduleOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const id = c.req.param("id") ?? "";
      const [gone] = await db
        .delete(webhooks)
        .where(and(eq(webhooks.id, id), eq(webhooks.organizationId, orgId)))
        .returning();
      if (!gone) return c.json({ error: "not found" }, 404);
      // Its history goes with it: a log for an endpoint that no longer
      // exists is a screen full of rows nobody can act on.
      await db
        .delete(webhookDeliveries)
        .where(eq(webhookDeliveries.webhookId, id));

      await record({
        organizationId: orgId,
        actor: c.get("session").user,
        action: "links.webhook.deleted",
        detail: { url: gone.url },
      });

      return c.json({ ok: true });
    },
  );

  /**
   * What fired, what happened, and what is being retried.
   *
   * The most recent hundred, newest first — enough to answer "did you tell
   * us about that sale" without paging, which is the question this screen
   * exists for.
   */
  ctx.app.get(
    "/api/links/webhooks/:id/deliveries",
    requireSession(),
    requirePermission({ links: ["read"] }),
    moduleOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const id = c.req.param("id") ?? "";
      const [hook] = await db
        .select()
        .from(webhooks)
        .where(and(eq(webhooks.id, id), eq(webhooks.organizationId, orgId)))
        .limit(1);
      if (!hook) return c.json({ error: "not found" }, 404);

      /**
       * A delivery log is an audit feed, so its filters are a status and a
       * date range — "what was still failing last Tuesday" is the question a
       * missing row in the receiver's own data raises. The list contract's
       * `page`/`perPage` and a `total` ride alongside; the counts stay
       * unfiltered, because "how many has it abandoned" is about the
       * endpoint, not about the slice being read.
       */
      const status = (c.req.query("status") ?? "").trim();
      const from = c.req.query("from");
      const to = c.req.query("to");
      const perPage = Math.min(
        200,
        Math.max(1, Number.parseInt(c.req.query("perPage") ?? "50", 10) || 50),
      );
      const page = Math.max(
        1,
        Number.parseInt(c.req.query("page") ?? "1", 10) || 1,
      );

      const where = and(
        eq(webhookDeliveries.webhookId, id),
        eq(webhookDeliveries.organizationId, orgId),
        ...(status ? [eq(webhookDeliveries.status, status)] : []),
        ...(from ? [gte(webhookDeliveries.createdAt, demandDay(from))] : []),
        // The whole of the day named, not midnight at its start.
        ...(to
          ? [sql`${webhookDeliveries.createdAt} < ${at(dayAfter(to))}`]
          : []),
      );

      const [rows, [counted], [counts]] = await Promise.all([
        db
          .select()
          .from(webhookDeliveries)
          .where(where)
          // One click fans out to several deliveries in the same instant, so
          // the id settles which comes first and every page agrees on it.
          .orderBy(
            desc(webhookDeliveries.createdAt),
            desc(webhookDeliveries.id),
          )
          .limit(perPage)
          .offset((page - 1) * perPage),
        db
          .select({ total: sql<number>`count(*)::int` })
          .from(webhookDeliveries)
          .where(where),
        db
          .select({
            delivered: sql<number>`count(*) filter (where status = 'delivered')::int`,
            pending: sql<number>`count(*) filter (where status = 'pending')::int`,
            abandoned: sql<number>`count(*) filter (where status = 'abandoned')::int`,
          })
          .from(webhookDeliveries)
          .where(
            and(
              eq(webhookDeliveries.webhookId, id),
              eq(webhookDeliveries.organizationId, orgId),
            ),
          ),
      ]);

      return c.json({
        deliveries: rows,
        counts,
        total: counted?.total ?? 0,
        page,
        perPage,
      });
    },
  );
}
