/**
 * What a choice costs, and whether the kitchen may have it.
 *
 * Pure functions, deliberately. These decide money and they decide whether a
 * ticket can be sent, and both need to be testable without a database, a
 * session or a counter — a till does this arithmetic on every tap, and the
 * rules are the part that has to be right rather than fast.
 */

export interface Modifier {
  id: string;
  name: string;
  priceCents: number;
  multiplierPct: number;
}

export interface ModifierGroup {
  id: string;
  name: string;
  minChoices: number;
  maxChoices: number | null;
  modifiers: Modifier[];
}

export interface Chosen {
  modifierId: string;
  /** 100 unless somebody asked for extra or light. */
  multiplierPct?: number;
}

/**
 * The price of a modifier at the strength it was asked for.
 *
 * Integer cents throughout, and rounded once at the end. "Extra bacon" at 200
 * is twice the price of bacon; "light" at 50 is half — and half of an odd
 * number of pence has to land somewhere, so it lands the same way money lands
 * everywhere else in this product.
 */
export function modifierPrice(modifier: Modifier, multiplierPct = 100): number {
  return Math.round((modifier.priceCents * multiplierPct) / 100);
}

/**
 * What the chosen modifiers add to a line, and what they are called.
 *
 * Returns the snapshot the ticket stores: a name and a price as they were at
 * the moment of sale. A receipt has to still say what it said, whatever the
 * menu is renamed to next week.
 */
export function chosenModifiers(
  groups: ModifierGroup[],
  chosen: Chosen[],
): {
  name: string;
  modifierId: string;
  priceCents: number;
  multiplierPct: number;
}[] {
  const byId = new Map<string, Modifier>();
  for (const group of groups) {
    for (const modifier of group.modifiers) byId.set(modifier.id, modifier);
  }

  const out = [];
  for (const pick of chosen) {
    const modifier = byId.get(pick.modifierId);
    // A choice that is not on the menu is dropped rather than guessed at. It
    // means a stale terminal, and inventing a price for it would be worse.
    if (!modifier) continue;
    const multiplierPct = pick.multiplierPct ?? 100;
    out.push({
      modifierId: modifier.id,
      name:
        multiplierPct === 100
          ? modifier.name
          : `${multiplierPct > 100 ? "Extra" : "Light"} ${modifier.name}`,
      priceCents: modifierPrice(modifier, multiplierPct),
      multiplierPct,
    });
  }
  return out;
}

/**
 * The groups that are not satisfied yet, in the words the counter needs.
 *
 * **This is what stops half an order reaching the pass.** A group with a
 * minimum is forced: a pizza with no base is not a pizza, and a kitchen that
 * receives one has to stop and find somebody. The till asks first.
 *
 * A maximum is checked in the same pass because it fails the same way — four
 * toppings on a three-topping deal is a price nobody agreed.
 */
export function unsatisfiedGroups(
  groups: ModifierGroup[],
  chosen: Chosen[],
): string[] {
  const problems: string[] = [];

  for (const group of groups) {
    const ids = new Set(group.modifiers.map((m) => m.id));
    const picked = chosen.filter((c) => ids.has(c.modifierId)).length;

    /*
     * A question with nothing to answer it.
     *
     * Somebody makes a group, attaches it to a product, and has not added the
     * choices yet — which is the ordinary order to do things in. If that group
     * demands an answer, every sale of that product is blocked by a question
     * with no buttons, and the till gives no reason. Said plainly instead, and
     * named so it can be found and fixed.
     */
    if (group.minChoices > 0 && group.modifiers.length === 0) {
      problems.push(`${group.name}: no choices to pick from yet`);
      continue;
    }

    if (picked < group.minChoices) {
      problems.push(
        group.minChoices === 1
          ? `${group.name}: choose one`
          : `${group.name}: choose ${group.minChoices}`,
      );
      continue;
    }
    if (group.maxChoices !== null && picked > group.maxChoices) {
      problems.push(
        `${group.name}: at most ${group.maxChoices}, and ${picked} were chosen`,
      );
    }
  }

  return problems;
}
