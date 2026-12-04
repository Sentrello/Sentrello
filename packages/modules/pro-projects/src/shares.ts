import { randomBytes } from "node:crypto";
import {
  activeOrganizationId,
  requirePermission,
  requireSession,
} from "@sentrello/auth/hono";
import { and, db, eq, isNull, schema, sql } from "@sentrello/db";
import { type Credit, creditFooter, creditFor } from "@sentrello/db/credit";
import { baseCurrency } from "@sentrello/db/currency";
import { moneyLocale } from "@sentrello/db/portal";
import { accountUrlFor } from "@sentrello/db/portal";
import { asFlag } from "@sentrello/db/request-values";
import {
  CUSTOMER_THEME_CSS,
  type CustomerTheme,
  calendarDay,
  callerKey,
  customerThemeFor,
  customerThemeSwitch,
  rateLimit,
  themeAttribute,
} from "@sentrello/module-sdk";
import type { ModuleContext, Next, RouteContext } from "@sentrello/module-sdk";
import type { ProOnly } from "./helpers";
import { type JobMoney, jobMoney } from "./money";
import { ownedProject } from "./projects";
import { project, projectShare, task, taskStatus } from "./schema";

/**
 * "Where are we?" answered without creating anybody an account.
 *
 * The most common question a job attracts, and the reference's answer is to
 * invite the customer into the workspace as a user. A joiner's customer will
 * not make a login to look at a plan any more than they will to look at a
 * bill, so this is the same shape as the invoice page: the token in the link
 * is the whole credential, the page is server-rendered, and it survives a
 * phone on a bad signal.
 */
export function registerShares(ctx: ModuleContext, proOnly: ProOnly) {
  ctx.app.get(
    "/api/projects/:id/share",
    requireSession(),
    requirePermission({ projects: ["read"] }),
    proOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const found = await ownedProject(orgId, c.req.param("id"));
      if (!found) return c.json({ error: "not found" }, 404);

      const rows = await db
        .select()
        .from(projectShare)
        .where(
          and(
            eq(projectShare.organizationId, orgId),
            eq(projectShare.projectId, found.id),
            isNull(projectShare.revokedAt),
          ),
        );
      return c.json({ shares: rows });
    },
  );

  ctx.app.post(
    "/api/projects/:id/share",
    requireSession(),
    requirePermission({ projects: ["update"] }),
    proOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const found = await ownedProject(orgId, c.req.param("id"));
      if (!found) return c.json({ error: "not found" }, 404);
      const body = (await c.req.json().catch(() => ({}))) as Record<
        string,
        unknown
      >;

      const [row] = await db
        .insert(projectShare)
        .values({
          organizationId: orgId,
          projectId: found.id,
          // 32 bytes of randomness. The token is the whole credential, so it
          // has to be long enough that guessing is not a strategy.
          token: randomBytes(24).toString("base64url"),
          // Money is off unless somebody says otherwise. A customer seeing
          // what the job costs the business, rather than what they are being
          // charged, is a conversation nobody wants to have by accident.
          showMoney: asFlag(body.showMoney, "showMoney", false),
        })
        .returning();
      return c.json({ share: row }, 201);
    },
  );

  ctx.app.delete(
    "/api/projects/shares/:shareId",
    requireSession(),
    requirePermission({ projects: ["update"] }),
    proOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const [row] = await db
        .update(projectShare)
        .set({ revokedAt: new Date() })
        .where(
          and(
            eq(projectShare.organizationId, orgId),
            eq(projectShare.id, c.req.param("shareId") ?? ""),
          ),
        )
        .returning();
      if (!row) return c.json({ error: "not found" }, 404);
      // Revoked rather than deleted, so a link that stops working leaves a
      // record of having existed — "I sent them that in March" is a question
      // a deleted row cannot answer.
      return c.json({ revoked: true });
    },
  );

  /**
   * The page a customer opens.
   *
   * No session, no permission — the token is the credential. Registered under
   * a prefix of its own so it cannot shadow anything: `/p/:token` is one
   * segment deep, and a bare `/:token` at the root is how this morning's
   * `/healthz` went missing.
   */
  ctx.app.get("/p/:token", proOnly, async (c: RouteContext, next: Next) => {
    /*
     * Limited per caller before anything is read, like every other token
     * page. Not against guessing — 192 bits answers that — but against a
     * public address that reads three tables and writes one on every hit.
     * The window is the portal's, so a customer moving between the two
     * pages shares one budget.
     */
    const limited = rateLimit(`portal:${callerKey(c)}`, 30, 60_000);
    if (!limited.allowed) {
      return c.text("Too many requests. Try again in a minute.", 429, {
        "retry-after": String(limited.retryAfterSeconds),
      });
    }

    const token = c.req.param("token") ?? "";
    if (token.length < 20) return next();

    const [share] = await db
      .select()
      .from(projectShare)
      .where(and(eq(projectShare.token, token), isNull(projectShare.revokedAt)))
      .limit(1);
    if (!share) return next();

    const [p] = await db
      .select()
      .from(project)
      .where(
        and(
          eq(project.id, share.projectId),
          eq(project.organizationId, share.organizationId),
        ),
      )
      .limit(1);
    if (!p) return next();

    const rows = await db
      .select({
        subject: task.subject,
        type: task.type,
        startsOn: task.startsOn,
        endsOn: task.endsOn,
        percentComplete: task.percentComplete,
        closedAt: task.closedAt,
        statusLabel: taskStatus.label,
      })
      .from(task)
      .leftJoin(
        taskStatus,
        and(
          eq(taskStatus.id, task.statusId),
          eq(taskStatus.organizationId, task.organizationId),
        ),
      )
      .where(
        and(
          eq(task.organizationId, share.organizationId),
          eq(task.projectId, p.id),
          // Phases and milestones are the shape of the job; the customer does
          // not want every sub-task, and showing them turns a plan into a
          // to-do list they did not ask for.
          sql`${task.type} in ('phase', 'milestone')`,
        ),
      )
      .orderBy(task.startsOn, task.number);

    /**
     * The money, on the links that were made to show it.
     *
     * `showMoney` has been stored since the table was written and read by
     * nothing, so the second button on the project screen — "Make one that
     * shows the money" — made a link identical to the first. A business that
     * pressed it believed its customer could see what had been spent against
     * the agreed figure, and the customer saw dates.
     *
     * `jobMoney` rather than a query written for this page, so the figure the
     * customer is shown is the figure the job list shows and the one the
     * over-budget warning uses. A customer and a builder reading different
     * numbers for the same job is worse than the customer reading none.
     */
    const money = share.showMoney
      ? await jobMoney(share.organizationId, p.id)
      : null;
    const currency = money ? await baseCurrency(share.organizationId) : "USD";
    const [business] = await db
      .select({ countryCode: schema.organizations.countryCode })
      .from(schema.organizations)
      .where(eq(schema.organizations.id, share.organizationId))
      .limit(1);
    const locale = moneyLocale(business?.countryCode);

    // Noted rather than counted: "have they looked at it" is worth answering,
    // "how many times" is not worth a row per view.
    await db
      .update(projectShare)
      .set({ lastViewedAt: new Date() })
      .where(eq(projectShare.id, share.id));

    /*
     * And the way back to the rest of it.
     *
     * A customer who was sent this link may also have invoices, a
     * subscription and a booking with the same business, and this page was
     * the only one of those that did not say so. Null when the contact has
     * no portal token yet, which is a link to nowhere rather than a page
     * they cannot reach.
     */
    const { theme, setCookie } = customerThemeFor({
      query: (name) => c.req.query(name),
      header: (name) => c.req.header(name),
    });
    if (setCookie) c.header("set-cookie", setCookie, { append: true });

    return c.html(
      page(
        p,
        rows,
        money,
        currency,
        locale,
        await accountUrlFor(share.organizationId, p.contactId ?? null),
        `/p/${token}`,
        theme,
        await creditFor(share.organizationId, true),
      ),
    );
  });
}

const esc = (s: string) =>
  s.replace(
    /[&<>"']/g,
    (ch) =>
      ({
        "&": "&amp;",
        "<": "&lt;",
        ">": "&gt;",
        '"': "&quot;",
        "'": "&#39;",
      })[ch] ?? ch,
  );

/**
 * Cents as the customer's own currency, worked out once per page.
 *
 * `Intl` rather than a symbol table: the markets this platform serves write
 * their money four different ways and the browser already knows all of them.
 *
 * Which was true and then hardcoded `en-US`, so `Intl` was never told which
 * of the four. A German business's page read `€1,279.97` where Germany
 * writes `1.279,97 €`, and a Canadian one `CA$` — the form you use when you
 * are not in Canada. The seller's convention, from the country on their
 * settings screen, the same as the invoice.
 */
const amount = (cents: number, currency: string, locale = "en-US") =>
  new Intl.NumberFormat(locale, {
    style: "currency",
    currency,
    minimumFractionDigits: 2,
  }).format(cents / 100);

const day = (value: string | null) => calendarDay(value);

/**
 * Server-rendered, and deliberately plain.
 *
 * A customer opening this is on a phone, outside, once. It needs no script and
 * no stylesheet fetch — the whole page is one request, which is the only
 * design decision that matters here.
 */
function page(
  p: {
    name: string;
    status: string;
    startsOn: string | null;
    endsOn: string | null;
  },
  rows: {
    subject: string;
    type: string;
    startsOn: string | null;
    endsOn: string | null;
    percentComplete: number;
    closedAt: Date | null;
    statusLabel: string | null;
  }[],
  money: JobMoney | null,
  currency: string,
  /** How the business writes a number — `de-DE`, `en-CA`, `en-US`. */
  locale = "en-US",
  /** Everything else this customer has with the business, when they have a page. */
  accountUrl?: string | null,
  /** The page's own address and the reader's chosen colours. */
  path?: string,
  theme?: CustomerTheme,
  /** The business's credit line, from `creditFor`; none when left out. */
  credit: Credit | null = null,
): string {
  const words: Record<string, string> = {
    on_track: "On track",
    at_risk: "At risk",
    off_track: "Behind",
    finished: "Finished",
  };
  return `<!doctype html><html lang="en"${themeAttribute(theme)}><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(p.name)}</title>
<style>
/* The palette and the switch are the platform's, so a plan looks like the
   invoice beside it. */
${CUSTOMER_THEME_CSS}
.page-tools{display:flex;justify-content:flex-end;margin-bottom:1rem}
body{font-family:system-ui,sans-serif;max-width:44rem;margin:0 auto;padding:2rem 1.25rem;
line-height:1.6;color:var(--ink);background:var(--bg)}
h1{font-size:1.5rem;margin:0 0 .25rem}
.status{display:inline-block;font-size:.8rem;padding:.15rem .6rem;border:1px solid var(--line);border-radius:999px;color:var(--muted)}
table{width:100%;border-collapse:collapse;margin-top:1.5rem}
th,td{text-align:left;padding:.6rem .4rem;border-bottom:1px solid var(--line);font-size:.95rem}
th{font-weight:600;font-size:.8rem;color:var(--muted);text-transform:uppercase;letter-spacing:.04em}
.done{color:var(--muted);text-decoration:line-through}
.milestone td:first-child::before{content:"◆ ";color:var(--muted)}
footer{margin-top:2.5rem;color:var(--muted);font-size:.85rem}
.credit{margin:1rem 0 0;font-size:.8125rem}
.credit a{color:var(--muted)}
</style></head><body>
${path ? `<div class="page-tools">${customerThemeSwitch(path, theme)}</div>` : ""}
<h1>${esc(p.name)}</h1>
<p><span class="status">${esc(words[p.status] ?? p.status)}</span></p>
<p style="color:var(--muted)">${day(p.startsOn)} &ndash; ${day(p.endsOn)}</p>
${
  rows.length
    ? `<table><thead><tr><th>Stage</th><th>From</th><th>To</th><th>Progress</th></tr></thead><tbody>
${rows
  .map(
    (r) => `<tr class="${r.type === "milestone" ? "milestone" : ""}">
<td class="${r.closedAt ? "done" : ""}">${esc(r.subject)}</td>
<td>${day(r.startsOn)}</td><td>${day(r.endsOn)}</td>
<td>${r.closedAt ? "Done" : `${r.percentComplete}%`}</td></tr>`,
  )
  .join("\n")}
</tbody></table>`
    : `<p style="color:var(--muted)">The plan is being put together.</p>`
}
${
  /*
   * Only where there is something to say. A job nobody has budgeted has no
   * agreed figure to show against, so the customer is shown what has been
   * spent and not a plan of nought.
   */
  money
    ? `<table><tbody>
${
  money.plannedCents
    ? `<tr><th>Agreed</th><td>${amount(money.plannedCents, currency, locale)}</td></tr>`
    : ""
}<tr><th>Spent so far</th><td>${amount(money.actualCents, currency, locale)}</td></tr>
${
  money.overByCents
    ? `<tr><th>Over</th><td>${amount(money.overByCents, currency, locale)}</td></tr>`
    : ""
}</tbody></table>`
    : ""
}
<footer>This page updates as the work does. It has no login — keep the link to yourself.${
    accountUrl
      ? `<br><a href="${esc(accountUrl)}">Everything you have with us</a>`
      : ""
  }${creditFooter(credit)}</footer>
</body></html>`;
}
