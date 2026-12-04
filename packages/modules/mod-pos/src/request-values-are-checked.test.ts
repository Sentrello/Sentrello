import { expect, test } from "bun:test";
/**
 * A request value coerced instead of checked, in either of the two shapes that
 * cost a day on 6 October.
 *
 * `String(body.name ?? "")` stores an object as the words "[object Object]" —
 * accepted by the driver, drawn on every screen, nothing failed. `Number([])`
 * is **0**, so an empty list sent where a price belongs passed every range
 * check in the product. Both are refused where they are read, by `asText` and
 * `asWholeNumber` in `@sentrello/db`, and the sweep is shared with Core rather
 * than retyped here.
 */
import { readdirSync } from "node:fs";
import { resolve } from "node:path";
import {
  WHY_NOT_DEFAULTED,
  WHY_NOT_FLAG,
  WHY_NOT_GUESSED,
  WHY_NOT_NUMBER,
  WHY_NOT_STRING,
  coercedFlagSites,
  coercedNumberSites,
  coercedTextSites,
  defaultedChoiceSites,
  guessedShapeSites,
  sourcesUnder,
} from "@sentrello/db/request-coercion-sweep";

const REPO = resolve(import.meta.dir, "../../../..");
/*
 * The sweep parses every file and follows values between them — about a
 * second here, once, shared by the five questions below. Said out loud
 * because the shared builder is many times slower than a laptop, and a guard
 * that fails on a busy box rather than on a bug teaches people to skip it.
 */
const SWEEP_TIMEOUT = 60_000;
// Every `mod-*` package; the other family has a copy of this file of its own.
const WHERE = readdirSync(resolve(REPO, "packages/modules"))
  .filter((name) => name.startsWith("mod-"))
  .map((name) => `packages/modules/${name}`);

test("there is source to sweep", () => {
  expect(sourcesUnder(REPO, WHERE).length).toBeGreaterThan(100);
});

test(
  "no route flattens a request value into text with String()",
  () => {
    const offenders = coercedTextSites(REPO, WHERE);
    expect(
      offenders,
      `${WHY_NOT_STRING}:\n    ${offenders.join("\n    ")}`,
    ).toEqual([]);
  },
  SWEEP_TIMEOUT,
);

test(
  "and none turns one into a number with Number()",
  () => {
    const offenders = coercedNumberSites(REPO, WHERE);
    expect(
      offenders,
      `${WHY_NOT_NUMBER}:\n    ${offenders.join("\n    ")}`,
    ).toEqual([]);
  },
  SWEEP_TIMEOUT,
);

test(
  "and no choice turns a word nobody offered into the default",
  () => {
    const offenders = defaultedChoiceSites(REPO, WHERE);
    expect(
      offenders,
      `${WHY_NOT_DEFAULTED}:\n    ${offenders.join("\n    ")}`,
    ).toEqual([]);
  },
  SWEEP_TIMEOUT,
);

test(
  "and no flag is read by comparing it with true or false",
  () => {
    const offenders = coercedFlagSites(REPO, WHERE);
    expect(
      offenders,
      `${WHY_NOT_FLAG}:\n    ${offenders.join("\n    ")}`,
    ).toEqual([]);
  },
  SWEEP_TIMEOUT,
);

test(
  "and none reads a value only when it is already the right type",
  () => {
    const offenders = guessedShapeSites(REPO, WHERE);
    expect(
      offenders,
      `${WHY_NOT_GUESSED}:\n    ${offenders.join("\n    ")}`,
    ).toEqual([]);
  },
  SWEEP_TIMEOUT,
);
