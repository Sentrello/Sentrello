/**
 * Which keywords belong on one page.
 *
 * A business researching a topic comes back with two hundred phrases and the
 * real question is not which are good — it is how many pages to write. "Cheap
 * plumber leeds", "affordable plumber leeds" and "plumber leeds prices" are
 * one page; "emergency plumber leeds" is a different one, because the search
 * engine already thinks so.
 *
 * That last part is the whole method. Rather than comparing the words —
 * which gets "plumber" and "plumbing courses" wrong, and every language but
 * English wrong — this compares **what already ranks for them**. If the same
 * pages come up for two phrases, one page of yours can rank for both. If they
 * do not, no amount of writing will make one page serve both.
 *
 * **It costs nothing to run.** The results it compares were already bought for
 * rank tracking and are sitting in the rankings table. A business that has
 * tracked its keywords for a week can cluster them for free.
 */

export interface Clusterable {
  id: string;
  keyword: string;
  volume: number | null;
  /** The domains that ranked, from the last check. */
  domains: string[];
}

export interface Cluster {
  /** The keyword the group is named after: the one worth the most. */
  label: string;
  keywordIds: string[];
  keywords: string[];
  /** What the whole group is worth a month, added up. */
  volume: number;
}

/**
 * How many shared results make two phrases the same job.
 *
 * Three of the top ten is the figure the industry settled on and it holds up:
 * two unrelated phrases share one or two big sites by accident — a directory,
 * a marketplace — and almost never three.
 */
export const DEFAULT_THRESHOLD = 3;

/**
 * Grouped around the most valuable phrase in each group, not by chaining.
 *
 * The obvious implementation is a graph: draw an edge wherever two phrases
 * overlap, then take connected components. It is wrong, and wrong in a way
 * that looks right on small examples. A overlaps B, B overlaps C, and A and C
 * have nothing in common — so a chain of near-misses merges two genuinely
 * different topics into one group and the business writes one page that ranks
 * for neither.
 *
 * So: take the highest-volume phrase left, gather everything that overlaps
 * *with it*, and repeat. Every member of a group is measured against the same
 * phrase, which is the one the page would be written for.
 */
export function cluster(
  keywords: Clusterable[],
  threshold: number = DEFAULT_THRESHOLD,
): Cluster[] {
  const remaining = [...keywords]
    // Only phrases we have results for: one with none has nothing to compare
    // and would otherwise become a group of one on no evidence at all.
    .filter((keyword) => keyword.domains.length > 0)
    .sort(
      (a, b) =>
        (b.volume ?? 0) - (a.volume ?? 0) || a.keyword.localeCompare(b.keyword),
    );

  const clusters: Cluster[] = [];

  while (remaining.length > 0) {
    const centre = remaining.shift();
    if (!centre) break;

    const centreDomains = new Set(centre.domains);
    const members = [centre];

    for (let i = remaining.length - 1; i >= 0; i -= 1) {
      const candidate = remaining[i];
      if (!candidate) continue;
      if (overlap(centreDomains, candidate.domains) >= threshold) {
        members.push(candidate);
        remaining.splice(i, 1);
      }
    }

    clusters.push({
      label: centre.keyword,
      keywordIds: members.map((member) => member.id),
      keywords: members.map((member) => member.keyword),
      volume: members.reduce((sum, member) => sum + (member.volume ?? 0), 0),
    });
  }

  // Biggest opportunity first, which is the order somebody would work through
  // them in.
  return clusters.sort((a, b) => b.volume - a.volume);
}

/**
 * How many of the same sites rank for both.
 *
 * Counted by domain rather than by exact URL. Two phrases served by different
 * pages of the same site are still the same topic as far as the search engine
 * is concerned, and counting URLs would miss most real overlap.
 */
export function overlap(centre: Set<string>, candidate: string[]): number {
  let shared = 0;
  const seen = new Set<string>();
  for (const domain of candidate) {
    if (seen.has(domain)) continue;
    seen.add(domain);
    if (centre.has(domain)) shared += 1;
  }
  return shared;
}
