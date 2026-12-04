import { expect, test } from "bun:test";
import { type Recorded, suggestMatches } from "./banking";

/**
 * Bucketing the open documents by amount must not change a single suggestion.
 *
 * The reference below is the straight scan it replaced: every document and
 * every recorded payment compared against every line. Small amounts and a
 * narrow spread of dates make ties and repeats common, which is where a
 * bucket that lost its order would show.
 */
function reference(
  rows: Parameters<typeof suggestMatches>[0],
  open: Parameters<typeof suggestMatches>[1],
  recorded: Recorded[],
) {
  const near = (d: Date, row: { date: Date }) =>
    Math.abs(d.getTime() - row.date.getTime());
  return rows
    .filter((row) => !row.matchedEntryId && row.amountCents !== 0)
    .map((row) => {
      const wanted = row.amountCents > 0 ? "invoice" : "bill";
      const amount = Math.abs(row.amountCents);
      const already = recorded
        .filter(
          (e) =>
            e.netCents === row.amountCents &&
            near(e.date, row) <= 30 * 86_400_000,
        )
        .sort((a, b) => near(a.date, row) - near(b.date, row))
        .map((e) => ({
          kind: "recorded" as const,
          id: e.id,
          number: e.memo,
          balanceDue: amount,
        }));
      const documents = open
        .filter((d) => d.kind === wanted && d.balanceDue === amount)
        .sort((a, b) => near(a.date, row) - near(b.date, row))
        .map(({ kind, id, number, balanceDue }) => ({
          kind,
          id,
          number,
          balanceDue,
        }));
      return {
        bankTransactionId: row.id,
        amountCents: row.amountCents,
        date: row.date,
        candidates: [...already, ...documents].slice(0, 3),
      };
    })
    .filter((s) => s.candidates.length > 0);
}

test("suggestions are the same as comparing every line with every document", () => {
  let seed = 7;
  const next = (n: number) => {
    seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;
    return seed % n;
  };
  const day = (n: number) => new Date(Date.UTC(2026, 0, 1 + n));

  const rows = Array.from({ length: 300 }, (_, i) => ({
    id: `line-${i}`,
    amountCents: (next(9) - 4) * 100,
    date: day(next(90)),
    matchedEntryId: next(10) === 0 ? "taken" : null,
  }));
  const open = Array.from({ length: 200 }, (_, i) => ({
    kind: next(2) === 0 ? ("invoice" as const) : ("bill" as const),
    id: `doc-${i}`,
    number: `N-${i}`,
    balanceDue: next(5) * 100,
    date: day(next(90)),
  }));
  const recorded: Recorded[] = Array.from({ length: 60 }, (_, i) => ({
    id: `entry-${i}`,
    memo: `memo ${i}`,
    netCents: (next(9) - 4) * 100,
    date: day(next(90)),
  }));

  const expected = reference(rows, open, recorded);
  expect(expected.length).toBeGreaterThan(50);
  expect(suggestMatches(rows, open, recorded)).toEqual(expected);
});
