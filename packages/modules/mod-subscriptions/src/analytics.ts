import {
  activeOrganizationId,
  requirePermission,
  requireSession,
} from "@sentrello/auth/hono";
import { and, db, eq, inArray, schema } from "@sentrello/db";
import { toBaseCents } from "@sentrello/db/currency";
import { nextRun } from "@sentrello/db/subscriptions";
import type { ModuleContext, RouteContext } from "@sentrello/module-sdk";
import type { ModuleOnly } from "./helpers";

/**
 * The trend behind today's figures: churn, cohorts and lifetime value.
 *
 * The headline row answers "how are we doing today"; a subscription business
 * also has to know whether today is better than last month, and a wrong
 * trend misleads worse than none — a business pricing against a churn figure
 * that quietly counts trial kickers, or an LTV that projects three data
 * points into a decade, makes a real decision on a fictional number. So each
 * measure here is defined exactly, computed from the subscription rows and
 * the invoices actually raised (never from a running tally that can drift),
 * and the ones that cannot be computed honestly are not computed at all.
 *
 * ## The definitions, precisely
 *
 * Months are calendar months, UTC. All money is integer cents in the books'
 * base currency, converted per invoice at the rate the invoice itself was
 * fixed at — the same conversion its ledger entry used.
 *
 * **Churn (monthly subscription churn rate).** For a month M:
 * `cancellations landed in M ÷ paying subscribers at the start of M`, as
 * millionths (50,000 ppm = 5%). A cancellation lands when `cancelledAt`
 * falls in M — the day notice was given, not the later day billing stops,
 * because churn is measuring the decision to leave. The base is
 * subscriptions that had started before M and were not cancelled or still
 * in trial at its first instant. Cancellations made during a trial are
 * excluded from the numerator to match: a trial that walks away was never a
 * paying subscriber, and counting it against a base it was never in
 * overstates churn exactly when a business runs a signup push. Null when
 * the base is zero — no rate exists, and 0% would be a claim.
 * Deliberately not counted as churn: a subscription parked `unpaid` by
 * dunning. It can still be revived, its debt is still being worked, and the
 * money at risk is already the collections tab's figure; it becomes churn
 * when it becomes a cancellation.
 *
 * **Cohorts.** A cohort is every subscription whose `startedAt` falls in the
 * same calendar month — grouped by signup, trials included, because the
 * question a cohort answers is "of the people who signed up in June, how
 * many are still here". Retained after k months means not cancelled before
 * the anniversary: `cancelledAt` is null or ≥ startedAt + k months
 * (month-end clamped, so the 31st keeps its February anniversary). A cell no
 * member has reached yet is null, never a flattering 100%: a cohort signed
 * up last week has not survived three months, it has merely not had them.
 *
 * **Lifetime value (realised).** The average, over subscriptions that have
 * *ended*, of the money actually received for that subscription's invoices,
 * excluding tax — tax was never the business's money, and an invoice raised
 * but never paid was never value. A partially paid invoice contributes its
 * paid share, ex-tax pro rata. Only ended subscriptions, because theirs are
 * the only lifetimes whose value is a fact; the count averaged over is
 * returned so the screen can say how much history the figure rests on.
 *
 * ## Deliberately not computed
 *
 * - **Projected LTV** (ARPU ÷ churn): a projection dressed as a measurement,
 *   wildly unstable at a small business's n.
 * - **Reconstructed historical MRR**: a profile's price is mutable (plan
 *   changes, discounts), so replaying today's rows over past months drifts
 *   from what was billed. The billed-per-month series below is the true
 *   trend, from the invoices themselves: ex-tax subscription billing by
 *   issue month, drafts and voids excluded.
 */

const MONTHS_SHOWN = 12;

interface ProfileFacts {
  id: string;
  startedAt: Date | null;
  cancelledAt: Date | null;
  trialEndsAt: Date | null;
}

const monthStart = (d: Date) =>
  new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1));
const monthKey = (d: Date) =>
  `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
/** `from` plus k calendar months, month-end clamped; k = 0 is `from`. */
const monthsOn = (from: Date, k: number) =>
  k <= 0 ? new Date(from) : nextRun(from, "monthly", k);

/** Was this subscription a paying one at instant `at`? */
function paying(p: ProfileFacts, at: Date): boolean {
  if (!p.startedAt || p.startedAt >= at) return false;
  if (p.cancelledAt && p.cancelledAt < at) return false;
  if (p.trialEndsAt && p.trialEndsAt > at) return false;
  return true;
}

/** A cancellation that ends a paying subscription, not a trial walking away. */
function paidChurn(p: ProfileFacts): boolean {
  if (!p.cancelledAt) return false;
  return !p.trialEndsAt || p.cancelledAt > p.trialEndsAt;
}

export interface MonthFigures {
  month: string;
  baseAtStart: number;
  started: number;
  churned: number;
  /** Millionths, the platform's rate unit. Null when there was no base. */
  churnPpm: number | null;
  /** Ex-tax subscription billing issued this month, base-currency cents. */
  billedCents: number;
}

export interface Cohort {
  month: string;
  size: number;
  /** Index k: members still subscribed k months after starting. Null = too soon to know. */
  retained: (number | null)[];
}

export function monthlyFigures(
  profiles: ProfileFacts[],
  invoices: { issueDate: Date; exTaxBaseCents: number }[],
  now: Date,
): MonthFigures[] {
  const months: MonthFigures[] = [];
  for (let back = MONTHS_SHOWN - 1; back >= 0; back -= 1) {
    const start = monthsOn(monthStart(now), 0);
    start.setUTCMonth(start.getUTCMonth() - back);
    const end = new Date(start);
    end.setUTCMonth(end.getUTCMonth() + 1);

    const base = profiles.filter((p) => paying(p, start)).length;
    const churned = profiles.filter(
      (p) =>
        paidChurn(p) &&
        (p.cancelledAt as Date) >= start &&
        (p.cancelledAt as Date) < end,
    ).length;
    months.push({
      month: monthKey(start),
      baseAtStart: base,
      started: profiles.filter(
        (p) => p.startedAt && p.startedAt >= start && p.startedAt < end,
      ).length,
      churned,
      churnPpm: base > 0 ? Math.round((churned / base) * 1_000_000) : null,
      billedCents: invoices
        .filter((i) => i.issueDate >= start && i.issueDate < end)
        .reduce((sum, i) => sum + i.exTaxBaseCents, 0),
    });
  }
  return months;
}

export function cohortTable(profiles: ProfileFacts[], now: Date): Cohort[] {
  const cohorts: Cohort[] = [];
  for (let back = MONTHS_SHOWN - 1; back >= 0; back -= 1) {
    const start = monthStart(now);
    start.setUTCMonth(start.getUTCMonth() - back);
    const end = new Date(start);
    end.setUTCMonth(end.getUTCMonth() + 1);
    const members = profiles.filter(
      (p) => p.startedAt && p.startedAt >= start && p.startedAt < end,
    );

    const retained: (number | null)[] = [];
    for (let k = 0; k < MONTHS_SHOWN; k += 1) {
      /*
       * Knowable only once every member has reached its k-month mark — the
       * last possible mark is k months after the cohort month closes. A cell
       * counted early could only ever flatter (nobody can have churned at a
       * mark they have not reached), and a flattering placeholder is the
       * kind of wrong number this screen exists to avoid.
       */
      const lastMark = monthsOn(end, k);
      if (lastMark > now) {
        retained.push(null);
        continue;
      }
      retained.push(
        members.filter(
          (p) =>
            !p.cancelledAt || p.cancelledAt >= monthsOn(p.startedAt as Date, k),
        ).length,
      );
    }
    cohorts.push({ month: monthKey(start), size: members.length, retained });
  }
  return cohorts;
}

export function registerAnalytics(ctx: ModuleContext, moduleOnly: ModuleOnly) {
  ctx.app.get(
    "/api/subscriptions/analytics",
    requireSession(),
    requirePermission({ subscriptions: ["read"] }),
    moduleOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const now = new Date();

      const profiles: ProfileFacts[] = await db
        .select({
          id: schema.recurringProfiles.id,
          startedAt: schema.recurringProfiles.startedAt,
          cancelledAt: schema.recurringProfiles.cancelledAt,
          trialEndsAt: schema.recurringProfiles.trialEndsAt,
        })
        .from(schema.recurringProfiles)
        .where(
          and(
            eq(schema.recurringProfiles.organizationId, orgId),
            eq(schema.recurringProfiles.kind, "subscription"),
          ),
        );

      /**
       * Every invoice a subscription raised, found through the period rows
       * the scheduler writes — the subscription history, not a tally.
       */
      const billed = await db
        .select({
          profileId: schema.recurringPeriods.profileId,
          invoiceId: schema.invoices.id,
          issueDate: schema.invoices.issueDate,
          status: schema.invoices.status,
          totalCents: schema.invoices.totalCents,
          taxCents: schema.invoices.taxCents,
          rateMicro: schema.invoices.rateMicro,
        })
        .from(schema.recurringPeriods)
        .innerJoin(
          schema.recurringProfiles,
          and(
            eq(schema.recurringPeriods.profileId, schema.recurringProfiles.id),
            eq(
              schema.recurringPeriods.organizationId,
              schema.recurringProfiles.organizationId,
            ),
            eq(schema.recurringProfiles.kind, "subscription"),
          ),
        )
        .innerJoin(
          schema.invoices,
          and(
            eq(schema.recurringPeriods.invoiceId, schema.invoices.id),
            eq(
              schema.recurringPeriods.organizationId,
              schema.invoices.organizationId,
            ),
          ),
        )
        .where(eq(schema.recurringPeriods.organizationId, orgId));

      const real = billed.filter(
        (i) => i.status !== "draft" && i.status !== "void",
      );
      const exTax = (i: (typeof real)[number]) =>
        toBaseCents(i.totalCents, i.rateMicro) -
        toBaseCents(i.taxCents, i.rateMicro);

      // ---- Lifetime value, realised --------------------------------------
      const ended = profiles.filter((p) => p.cancelledAt);
      let ltv: { averageCents: number; endedCount: number } | null = null;
      if (ended.length > 0) {
        // Through the period rows rather than a list of ids: postgres.js
        // refuses a query past 65,534 bind parameters, and a business five
        // years in has that many subscription invoices. A payment against a
        // draft or void one is fetched and never looked up.
        const payments = real.length
          ? await db
              .select({
                invoiceId: schema.payments.invoiceId,
                amountCents: schema.payments.amountCents,
              })
              .from(schema.payments)
              .where(
                and(
                  eq(schema.payments.organizationId, orgId),
                  inArray(
                    schema.payments.invoiceId,
                    db
                      .select({ id: schema.recurringPeriods.invoiceId })
                      .from(schema.recurringPeriods)
                      .where(eq(schema.recurringPeriods.organizationId, orgId)),
                  ),
                ),
              )
          : [];
        const paidByInvoice = new Map<string, number>();
        for (const p of payments) {
          paidByInvoice.set(
            p.invoiceId,
            (paidByInvoice.get(p.invoiceId) ?? 0) + p.amountCents,
          );
        }
        const endedIds = new Set(ended.map((p) => p.id));
        let takenCents = 0;
        for (const invoice of real) {
          if (!endedIds.has(invoice.profileId)) continue;
          const received = Math.min(
            paidByInvoice.get(invoice.invoiceId) ?? 0,
            invoice.totalCents,
          );
          if (received <= 0) continue;
          takenCents +=
            received >= invoice.totalCents
              ? exTax(invoice)
              : Math.round((exTax(invoice) * received) / invoice.totalCents);
        }
        ltv = {
          averageCents: Math.round(takenCents / ended.length),
          endedCount: ended.length,
        };
      }

      return c.json({
        months: monthlyFigures(
          profiles,
          real.map((i) => ({
            issueDate: i.issueDate,
            exTaxBaseCents: exTax(i),
          })),
          now,
        ),
        cohorts: cohortTable(profiles, now),
        ltv,
      });
    },
  );
}
