import { db, inArray } from "@sentrello/db";
import type { ModuleContext, RetentionPolicy } from "@sentrello/module-sdk";
import { aiMentions, auditIssues, audits, rankings } from "./schema";

/**
 * What a project keeps once a check is old.
 *
 * Everything this module does on a schedule writes a row and keeps it: a rank
 * per keyword per day, an answer per prompt per model per day, and a crawl
 * that can produce a thousand issues in one pass. A hundred keywords is
 * thirty-six thousand rankings a year, each carrying the top of the page as it
 * stood — which is the heavy half and the half that goes stale first.
 *
 * So the shape is the platform's: **keep the fact, drop the copy.** That a
 * keyword sat at four on the eleventh of March is twenty bytes and stays true
 * for years; the ten results that were above it are kilobytes and are of no
 * interest to anybody six months later.
 *
 * **Nothing here touches `seo.usage`.** That table is what the business was
 * charged for every call this module made, and it is the evidence behind an
 * invoice we raised. It is not a log and it is never swept.
 */

/** When a copy of the page stops being worth its disk. */
const DETAIL_DAYS = 180;

/** When the measurement itself goes: three years of a rank graph. */
const HISTORY_DAYS = 1095;

/**
 * Rankings, and the page around them.
 *
 * `checkedAt` is never null — a ranking is written once the check has come
 * back — so every row is eligible once it is old enough.
 */
export const RANKINGS: RetentionPolicy<typeof rankings> = {
  id: "seo-rankings",
  label: "Keyword rankings",
  table: rankings,
  clock: rankings.checkedAt,
  payloads: [rankings.topResults],
  window: () => ({
    emptyAfterDays: DETAIL_DAYS,
    removeAfterDays: HISTORY_DAYS,
  }),
};

/**
 * Whether an assistant mentioned the business, and what it actually said.
 *
 * The answer is a page of generated text per prompt per model per run. The
 * fact — mentioned, at what position, citing whom — is the row, and the row is
 * what the trend on the screen is drawn from.
 */
export const AI_MENTIONS: RetentionPolicy<typeof aiMentions> = {
  id: "seo-ai-mentions",
  label: "Assistant mentions",
  table: aiMentions,
  clock: aiMentions.checkedAt,
  payloads: [aiMentions.answer, aiMentions.citations],
  window: () => ({
    emptyAfterDays: DETAIL_DAYS,
    removeAfterDays: HISTORY_DAYS,
  }),
};

/**
 * Crawls, and the issues they found.
 *
 * One horizon rather than two, because the issues are the whole of what a
 * crawl is: an audit row with its issues taken out is four counts, and the
 * counts on their own are not a thing this module charts. A year is past the
 * point where anybody re-reads a crawl — the next one is a week old — and the
 * site itself has changed underneath it several times since.
 *
 * `finishedAt`, which is null while a crawl is still running or being polled
 * for. That is live state and the engine never touches it, so a crawl the
 * provider never finished stays for ever. That is a handful of rows and it is
 * deliberate: the alternative is a rule about how long a crawl may plausibly
 * take, which would eventually be wrong about a real one.
 *
 * The issues are dealt with **first**, in the cascade, because they are found
 * by their audit's id and nothing else. Removing the audit first would leave
 * them orphaned with nothing to find them by, growing in the dark; this way
 * round a power cut leaves an audit with no issues, which the same query
 * offers again and finishes.
 *
 * Scoped by the ids the engine passes rather than by an organisation column,
 * because `audit_issues` has none — it is reached through its audit, and the
 * batch handed here was already selected with the organisation filter on.
 */
export const AUDITS: RetentionPolicy<typeof audits> = {
  id: "seo-audits",
  label: "Site crawls",
  table: audits,
  clock: audits.finishedAt,
  window: () => ({ removeAfterDays: 365 }),
  cascade: async (ids, _organizationId, phase) => {
    if (phase !== "remove") return 0;
    const gone = await db
      .delete(auditIssues)
      .where(inArray(auditIssues.auditId, ids))
      .returning({ id: auditIssues.id });
    return gone.length;
  },
};

export function registerSeoRetention(ctx: ModuleContext) {
  ctx.registerRetention?.(RANKINGS);
  ctx.registerRetention?.(AI_MENTIONS);
  ctx.registerRetention?.(AUDITS);
}
