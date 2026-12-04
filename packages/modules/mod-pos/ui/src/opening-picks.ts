/**
 * What a modifier chooser opens with.
 *
 * Its own file so it can be asked directly: `index.tsx` pulls in the till's
 * browser runtime, and a unit test that imports it needs a host to install.
 */

/** Only the fields this decision reads. */
export interface PickableGroup {
  maxChoices: number | null;
  modifiers: { id: string; preselected?: boolean }[];
}

/**
 * What is ticked before anybody taps, from what the business marked as default.
 *
 * `modifiers.preselected` has been stored, offered on the admin form as "Ticked
 * by default" and sent to the till since modifier groups were built — and the
 * chooser opened with nothing picked, so the setting decided nothing. A business
 * that marked whole milk as the default watched every order ring without it.
 *
 * Each group's own limit is respected as this fills, because the defaults are
 * typed on one screen and the limits on another: a group that takes one, with two
 * of its modifiers marked default, would otherwise open with both ticked and a
 * sale that cannot be rung — `unanswered` would pass and the group's maximum
 * would be broken before a finger touched it. The last ones win, the way tapping
 * a second choice in a single-choice group means "that one instead".
 *
 * Exported so it can be asked directly. The alternative is a DOM test that
 * renders the till to read a checkbox, and this is the whole of the decision.
 */
export function openingPicks(groups: PickableGroup[]): string[] {
  const start: string[] = [];
  for (const group of groups) {
    const wanted = group.modifiers.filter((m) => m.preselected);
    if (wanted.length === 0) continue;
    const room =
      group.maxChoices === null ? wanted.length : Math.max(0, group.maxChoices);
    // `slice(-0)` is `slice(0)`, which is everything — so a group that takes
    // none would have opened with every one of its defaults ticked. Negative
    // zero is the whole array in JavaScript, and the test for this caught it.
    if (room === 0) continue;
    for (const modifier of wanted.slice(-room)) start.push(modifier.id);
  }
  return start;
}
