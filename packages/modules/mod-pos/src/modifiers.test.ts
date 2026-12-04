import { expect, test } from "bun:test";
import {
  type ModifierGroup,
  chosenModifiers,
  modifierPrice,
  unsatisfiedGroups,
} from "./modifiers";

/**
 * The rules that decide money and decide whether the kitchen may have it.
 *
 * No database and no session on purpose: a till runs these on every tap, and
 * they are the part that has to be right rather than the part that has to be
 * fast.
 */

const BASE: ModifierGroup = {
  id: "g-base",
  name: "Base",
  minChoices: 1,
  maxChoices: 1,
  modifiers: [
    { id: "m-tomato", name: "Tomato", priceCents: 0, multiplierPct: 100 },
    { id: "m-white", name: "White sauce", priceCents: 150, multiplierPct: 100 },
  ],
};

const TOPPINGS: ModifierGroup = {
  id: "g-tops",
  name: "Toppings",
  minChoices: 0,
  maxChoices: 3,
  modifiers: [
    { id: "m-bacon", name: "Bacon", priceCents: 175, multiplierPct: 100 },
    { id: "m-olives", name: "Olives", priceCents: 125, multiplierPct: 100 },
    { id: "m-onion", name: "Onion", priceCents: 100, multiplierPct: 100 },
    { id: "m-chilli", name: "Chilli", priceCents: 75, multiplierPct: 100 },
  ],
};

test("extra costs more and light costs less, in whole pennies", () => {
  const bacon = TOPPINGS.modifiers[0];
  if (!bacon) throw new Error("the fixture lost its bacon");

  expect(modifierPrice(bacon)).toBe(175);
  expect(modifierPrice(bacon, 200)).toBe(350);
  /*
   * Half of 175 is 87.5, and a price is an integer number of cents. It rounds
   * the way money rounds everywhere else in this product rather than
   * truncating — a till that quietly favours the customer on every light
   * option is a till that loses a little all day.
   */
  expect(modifierPrice(bacon, 50)).toBe(88);
});

test("a choice is stored as it was named and priced at the moment of sale", () => {
  const chosen = chosenModifiers(
    [BASE, TOPPINGS],
    [
      { modifierId: "m-white" },
      { modifierId: "m-bacon", multiplierPct: 200 },
      { modifierId: "m-chilli", multiplierPct: 50 },
    ],
  );

  expect(chosen).toEqual([
    {
      modifierId: "m-white",
      name: "White sauce",
      priceCents: 150,
      multiplierPct: 100,
    },
    {
      modifierId: "m-bacon",
      name: "Extra Bacon",
      priceCents: 350,
      multiplierPct: 200,
    },
    {
      modifierId: "m-chilli",
      name: "Light Chilli",
      priceCents: 38,
      multiplierPct: 50,
    },
  ]);
});

test("a choice that is not on the menu is dropped, not guessed at", () => {
  /*
   * A terminal that has been offline since before somebody deleted a modifier
   * will send one. Inventing a price for it would put a number on a receipt
   * that no menu can account for, so it is left out and the rest of the line
   * still rings up.
   */
  const chosen = chosenModifiers(
    [BASE],
    [{ modifierId: "m-tomato" }, { modifierId: "m-deleted-last-week" }],
  );
  expect(chosen.map((c) => c.modifierId)).toEqual(["m-tomato"]);
});

/**
 * The property that stops half an order reaching the pass.
 *
 * A pizza with no base is not a pizza, and a kitchen that receives one has to
 * stop what it is doing and find somebody. The till is the only place that can
 * ask, so it has to be the place that refuses.
 */
test("a forced group refuses the ticket until it is answered", () => {
  expect(unsatisfiedGroups([BASE, TOPPINGS], [])).toEqual(["Base: choose one"]);

  // Answered, and the toppings group asks for nothing, so the ticket may go.
  expect(
    unsatisfiedGroups([BASE, TOPPINGS], [{ modifierId: "m-tomato" }]),
  ).toEqual([]);
});

test("a group with a ceiling refuses more than it allows", () => {
  const problems = unsatisfiedGroups(
    [BASE, TOPPINGS],
    [
      { modifierId: "m-tomato" },
      { modifierId: "m-bacon" },
      { modifierId: "m-olives" },
      { modifierId: "m-onion" },
      { modifierId: "m-chilli" },
    ],
  );
  // Four toppings on a three-topping deal is a price nobody agreed to.
  expect(problems).toEqual(["Toppings: at most 3, and 4 were chosen"]);
});

test("choices in one group do not satisfy another", () => {
  /*
   * The counting is per group, which is the whole point of grouping. Three
   * toppings and no base is a common tap-tap-tap mistake, and a till that
   * counted choices in total would send it to the kitchen.
   */
  const problems = unsatisfiedGroups(
    [BASE, TOPPINGS],
    [
      { modifierId: "m-bacon" },
      { modifierId: "m-olives" },
      { modifierId: "m-onion" },
    ],
  );
  expect(problems).toEqual(["Base: choose one"]);
});

test("a group that asks for two says so, rather than saying 'one'", () => {
  const two: ModifierGroup = { ...TOPPINGS, minChoices: 2, name: "Sides" };
  expect(unsatisfiedGroups([two], [{ modifierId: "m-bacon" }])).toEqual([
    "Sides: choose 2",
  ]);
});
