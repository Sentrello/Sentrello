import { expect, test } from "bun:test";
import { chosenModifiers, modifierPrice } from "./modifiers";

/**
 * A double shot rings at double.
 *
 * "Extra" and "light" are the same choice at different strengths — 200 is
 * twice the price and twice the word on the kitchen ticket, 50 is half — and
 * the arithmetic for it has been here since the module shipped. What was
 * missing was the till sending the number: every pick went up as a bare
 * modifier id, so `multiplierPct` defaulted to 100 and an Extra shot set to
 * 200 rang at single price. The published page said the till prices a double
 * at double.
 *
 * Found 2026-09-28. The server was never wrong; nothing asked it the question.
 */
const shot = {
  id: "shot",
  groupId: "syrup",
  name: "Shot of syrup",
  priceCents: 60,
  multiplierPct: 200,
  position: 0,
};

test("the strength on a choice is what prices it", () => {
  expect(modifierPrice(shot, 100)).toBe(60);
  expect(modifierPrice(shot, shot.multiplierPct)).toBe(120);
  // And down as well as up: half a portion for half the money is a real line
  // on a real menu.
  expect(modifierPrice(shot, 50)).toBe(30);
});

test("a pick carrying its strength is named and priced by it", () => {
  const groups = [
    {
      id: "syrup",
      name: "Syrup",
      minChoices: 0,
      maxChoices: null,
      modifiers: [shot],
    },
  ];

  const asked = chosenModifiers(groups, [
    { modifierId: "shot", multiplierPct: 200 },
  ]);
  expect(asked[0]?.priceCents).toBe(120);
  // The kitchen ticket says which one, because "Shot of syrup" twice at two
  // prices is a ticket somebody has to interpret.
  expect(asked[0]?.name).toBe("Extra Shot of syrup");

  // A pick that says nothing is still the plain one, which is what every
  // existing ticket relied on.
  const plain = chosenModifiers(groups, [{ modifierId: "shot" }]);
  expect(plain[0]?.priceCents).toBe(60);
  expect(plain[0]?.name).toBe("Shot of syrup");
});

/**
 * And the till actually sends it, which is the half that was missing.
 *
 * Read as text: the screens are a bundle the browser fetches and cannot be
 * imported here, and what this catches is exactly what happened — the
 * arithmetic being right while nothing asked for it.
 */
test("the till sends each pick's strength", async () => {
  const ui = await Bun.file(`${import.meta.dir}/../ui/src/index.tsx`).text();
  expect(ui).toContain("multiplierPct: input.strengths?.[id] ?? 100");
  expect(ui).toContain("strengths: Object.fromEntries(");
});
