import { expect, test } from "bun:test";
import { cluster, type Clusterable, overlap } from "./clustering";

/**
 * Which keywords belong on one page.
 *
 * The method is to compare what already ranks rather than to compare the
 * words, because the search engine has already decided which phrases are the
 * same job. Everything below is a property of that decision.
 */
const of = (
  id: string,
  keyword: string,
  volume: number,
  domains: string[],
): Clusterable => ({ id, keyword, volume, domains });

test("phrases the same sites rank for end up together", () => {
  const shared = ["a.com", "b.com", "c.com", "d.com"];
  /**
   * Handed over in the wrong order on purpose.
   *
   * The group is named after the phrase worth the most, not the one that
   * happened to arrive first — and a test whose input is already sorted cannot
   * tell the two apart.
   */
  const clusters = cluster([
    of("3", "plumber leeds prices", 200, shared),
    of("1", "cheap plumber leeds", 500, shared),
    of("2", "affordable plumber leeds", 300, shared),
  ]);

  expect(clusters).toHaveLength(1);
  expect(clusters[0]?.keywords).toHaveLength(3);
  // Named after the phrase worth the most: the page would be written for it.
  expect(clusters[0]?.label).toBe("cheap plumber leeds");
  // And worth what all three are worth together, which is the number that
  // decides whether the page is worth writing.
  expect(clusters[0]?.volume).toBe(1_000);
});

test("phrases with different results stay apart", () => {
  const clusters = cluster([
    of("1", "plumber leeds", 900, ["a.com", "b.com", "c.com", "d.com"]),
    of("2", "plumbing courses leeds", 400, [
      "x.com",
      "y.com",
      "z.com",
      "w.com",
    ]),
  ]);

  expect(clusters).toHaveLength(2);
  // The words are nearly identical and the jobs are not. Comparing the words
  // is exactly how this gets it wrong.
  expect(clusters.map((c) => c.label).sort()).toEqual([
    "plumber leeds",
    "plumbing courses leeds",
  ]);
});

/**
 * The mistake that looks right on small examples.
 *
 * A overlaps B, B overlaps C, and A and C share nothing. Connected components
 * — the obvious implementation — merges all three, and the business writes one
 * page that ranks for none of them. Every member is measured against the
 * phrase the page would be written for instead.
 */
test("a chain of near misses does not merge two different topics", () => {
  const a = of("a", "topic a", 900, ["1.com", "2.com", "3.com", "4.com"]);
  /**
   * B overlaps A on three and C on three; A and C share nothing.
   *
   * B is worth *less* than C on purpose. B joins A's group first, and only
   * then is C considered — so an implementation that measured C against
   * everything already in the group, rather than against the phrase the page
   * would be written for, pulls it in on B's results. Considering C first
   * would let the ordering hide that bug.
   */
  const b = of("b", "in between", 700, [
    "3.com",
    "4.com",
    "2.com",
    "7.com",
    "8.com",
    "9.com",
  ]);
  const c = of("c", "topic c", 800, ["7.com", "8.com", "9.com", "6.com"]);

  const clusters = cluster([a, b, c]);
  const withA = clusters.find((group) => group.keywords.includes("topic a"));
  expect(withA?.keywords).not.toContain("topic c");
});

test("a phrase nothing has been checked for is left out", () => {
  const clusters = cluster([
    of("1", "checked", 100, ["a.com", "b.com", "c.com"]),
    of("2", "never checked", 900, []),
  ]);
  // Not a group of one on no evidence: there is nothing to compare it with,
  // and putting it somewhere would be a guess presented as a finding.
  expect(clusters).toHaveLength(1);
  expect(clusters[0]?.keywords).toEqual(["checked"]);
});

/**
 * Counted by site, not by page.
 *
 * Two phrases served by different pages of the same site are still the same
 * topic to the search engine, and counting URLs would miss most real overlap.
 */
test("the same site twice counts once", () => {
  const centre = new Set(["a.com", "b.com"]);
  expect(overlap(centre, ["a.com", "a.com", "a.com"])).toBe(1);
  expect(overlap(centre, ["a.com", "b.com", "c.com"])).toBe(2);
  expect(overlap(centre, ["x.com"])).toBe(0);
});

test("a stricter threshold splits what a looser one joins", () => {
  const keywords = [
    of("1", "one", 500, ["a.com", "b.com", "c.com", "z.com"]),
    of("2", "two", 400, ["a.com", "b.com", "y.com", "x.com"]),
  ];
  // Two shared sites: together at two, apart at three.
  expect(cluster(keywords, 2)).toHaveLength(1);
  expect(cluster(keywords, 3)).toHaveLength(2);
});

/**
 * Ordered by what the group is worth, not by its centre.
 *
 * A group built round a 500-a-month phrase with five 400s attached is worth
 * 2,500 and beats a lone 900. Ordering by the centre would put the smaller
 * opportunity first, which is the opposite of the question being asked — and
 * the groups come out in centre order naturally, so this is the only thing
 * that makes the answer right.
 */
test("the biggest opportunity is first, by what the whole group is worth", () => {
  const together = ["a.com", "b.com", "c.com", "d.com"];
  const clusters = cluster([
    of("lone", "one big phrase", 900, ["x.com", "y.com", "z.com", "w.com"]),
    of("1", "smaller centre", 500, together),
    of("2", "and another", 400, together),
    of("3", "and another still", 400, together),
  ]);

  expect(clusters[0]?.label).toBe("smaller centre");
  expect(clusters[0]?.volume).toBe(1_300);
  expect(clusters[1]?.label).toBe("one big phrase");
});

test("nothing in, nothing out", () => {
  expect(cluster([])).toEqual([]);
});
