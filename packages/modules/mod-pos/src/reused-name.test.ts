import { expect, test } from "bun:test";
import { fingerprint } from "./once";

/**
 * A name, checked against what it was used for.
 *
 * `once` exists so a till draining a queue cannot charge twice. Its weakness
 * was that it trusted the name completely: a terminal that reused an operation
 * id for something else got the *first* request's answer back and was told it
 * succeeded. A coffee replies to a round, nothing is rung, the screen says it
 * worked — the exact failure the mechanism exists to prevent, arriving through
 * the mechanism.
 *
 * These are the fingerprint's own properties. The refusal itself is asserted in
 * `tickets.test.ts`, against a real till.
 */

test("the same request fingerprints the same however the keys were ordered", () => {
  // Two terminals building one body in a different order asked the same thing.
  expect(fingerprint({ a: 1, b: 2 })).toBe(fingerprint({ b: 2, a: 1 }));
  expect(fingerprint({ card: { brand: "Visa", tipCents: 50 } })).toBe(
    fingerprint({ card: { tipCents: 50, brand: "Visa" } }),
  );
});

test("a different request fingerprints differently", () => {
  expect(fingerprint({ tenderedCents: 250 })).not.toBe(
    fingerprint({ tenderedCents: 2500 }),
  );
  // The money one, said explicitly: a coffee and a round are not the same ask.
  expect(fingerprint({ quantity: 1 })).not.toBe(fingerprint({ quantity: 10 }));
});

/** Order matters in a list, because a list of modifiers is not a set. */
test("a list keeps its order", () => {
  expect(fingerprint({ m: ["oat", "shot"] })).not.toBe(
    fingerprint({ m: ["shot", "oat"] }),
  );
});

/**
 * The name itself is not part of what was asked.
 *
 * It has to be left out, or every request fingerprints uniquely and the check
 * can never fire — which is the way this kind of guard usually fails: present,
 * well meant, and incapable of saying no.
 */
test("the operation id is not part of the fingerprint", () => {
  expect(fingerprint({ operationId: "a", quantity: 1 })).toBe(
    fingerprint({ operationId: "b", quantity: 1 }),
  );
});

/** A missing body is a body, and fingerprints stably rather than throwing. */
test("nothing is still something", () => {
  expect(fingerprint({})).toBe(fingerprint({}));
  expect(fingerprint(undefined)).toBe(fingerprint(undefined));
  expect(fingerprint({})).not.toBe(fingerprint({ quantity: 1 }));
});
