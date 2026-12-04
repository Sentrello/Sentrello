import { and, db, eq, gte, sql } from "@sentrello/db";
import { secrets } from "@sentrello/module-sdk";
import { DataForSeo } from "./dataforseo";
import { asTotal } from "./helpers";
import type { Cost, Locale, SeoProvider } from "./provider";
import { settings, usage } from "./schema";

/**
 * Getting hold of the data, and paying for it.
 *
 * Everything in this module that costs money goes through `spend` below. That
 * is not tidiness: it is the only way the monthly cap can be a real limit
 * rather than a number on a settings screen. A single call site that reached
 * the provider directly would be the one that spent a thousand dollars
 * overnight on a mistyped rank-tracking schedule.
 */

export interface Source {
  provider: SeoProvider;
  /** Written to the usage row; `own` on everything new. */
  kind: string;
  locale: Locale;
  monthlyCapMicros: number;
}

/** What this business has configured, or the reason it cannot be used. */
export async function sourceFor(
  organizationId: string,
): Promise<Source | { error: string }> {
  const [row] = await db
    .select()
    .from(settings)
    .where(eq(settings.organizationId, organizationId))
    .limit(1);

  const locale: Locale = {
    location: row?.defaultLocation ?? "United States",
    language: row?.defaultLanguage ?? "en",
    device: "desktop",
  };
  const monthlyCapMicros = row?.monthlyCapMicros ?? 0;

  /*
   * A business brings its own account with the provider. Nobody self-hosts a
   * search index, so the data is bought, and it is bought by the business that
   * uses it.
   */
  if (!row?.providerLogin || !row.providerPassword) {
    return {
      error:
        "this business has not connected a search-data account yet — add one under SEO, Settings",
    };
  }
  let password: string;
  try {
    password = secrets.open(row.providerPassword);
  } catch {
    return { error: "the stored search-data credentials cannot be read" };
  }
  return {
    provider: new DataForSeo({ login: row.providerLogin, password }),
    kind: "own",
    locale,
    monthlyCapMicros,
  };
}

/**
 * What has been spent this calendar month, in micros.
 *
 * From the usage table rather than a counter, so it cannot drift and cannot be
 * reset by anything but deleting the rows it is counting.
 */
export async function spentThisMonth(organizationId: string): Promise<number> {
  const from = new Date();
  from.setUTCDate(1);
  from.setUTCHours(0, 0, 0, 0);

  const [row] = await db
    .select({
      total: sql<number>`coalesce(sum(${usage.costMicros}), 0)::bigint`.mapWith(
        asTotal,
      ),
    })
    .from(usage)
    .where(and(eq(usage.organizationId, organizationId), gte(usage.at, from)));
  return Number(row?.total ?? 0);
}

export interface Spent<T> {
  result: T;
  costMicros: number;
}

/**
 * One paid call: checked against the cap, made, and written down.
 *
 * The cap is checked *before* the call and the usage recorded *after* it,
 * which is the only order that cannot lose money: a call that is made and not
 * recorded is spending nobody can see, and a call recorded and not made is a
 * bill for nothing.
 *
 * A failed call records nothing, because the provider charges for nothing —
 * and recording an attempt that cost zero would make the usage screen a list
 * of the module's own retries.
 */
export async function spend<T extends { cost: Cost }>(
  organizationId: string,
  source: Source,
  operation: string,
  detail: string | null,
  projectId: string | null,
  call: (provider: SeoProvider) => Promise<T>,
): Promise<Spent<T> | { error: string; overCap?: true }> {
  if (source.monthlyCapMicros > 0) {
    const already = await spentThisMonth(organizationId);
    if (already >= source.monthlyCapMicros) {
      /**
       * Refused rather than warned.
       *
       * A cap that lets the request through and sends an email afterwards is
       * a cap that has already been exceeded by the time anybody reads it.
       */
      return {
        error: `this month's search-data limit of ${money(source.monthlyCapMicros)} has been reached`,
        overCap: true,
      };
    }
  }

  let result: T;
  try {
    result = await call(source.provider);
  } catch (err) {
    return { error: (err as Error).message };
  }

  await db.insert(usage).values({
    organizationId,
    projectId,
    operation,
    costMicros: result.cost.micros,
    source: source.kind,
    detail,
  });

  return { result, costMicros: result.cost.micros };
}

/**
 * Micros as money, for a sentence somebody reads.
 *
 * Anything that spent something but rounds to nothing says so in words. The
 * screens print this string straight back at somebody who has just pressed a
 * button, and "that cost $0.00" after a call that really did cost six
 * hundredths of a penny is the same lie the millionths exist to avoid — and
 * the one that makes a business stop believing every figure beside it.
 */
export function money(micros: number): string {
  if (micros > 0 && micros < 10_000) return "less than $0.01";
  return `$${(micros / 1_000_000).toFixed(2)}`;
}
