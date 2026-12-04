import { expect, test } from "bun:test";
import { redact } from "./audit";

/**
 * The audit log records what a person changed. What it must never record is
 * the credential they changed it with — a log that quietly becomes a second
 * copy of the API keys is worse than no log.
 */

test("anything credential-shaped is redacted, whatever it is called", () => {
  expect(
    redact({
      provider: "stripe",
      secretKey: "sk_live_abc123",
      webhookSecret: "whsec_xyz",
      publicKey: "pk_live_visible",
      apiToken: "t-123",
      password: "hunter2",
    }),
  ).toEqual({
    provider: "stripe",
    secretKey: "[redacted]",
    webhookSecret: "[redacted]",
    publicKey: "[redacted]",
    apiToken: "[redacted]",
    password: "[redacted]",
  });
});

test("what changed is kept, so the log answers the question", () => {
  // "Who dropped the price of this to £4" is the whole point.
  expect(
    redact({ priceCents: 400, active: false, name: "Work shirt" }),
  ).toEqual({
    priceCents: 400,
    active: false,
    name: "Work shirt",
  });
});

test("long text is trimmed and lists are counted rather than copied", () => {
  const out = redact({
    description: "x".repeat(500),
    lines: [1, 2, 3],
  });
  expect((out?.description as string).length).toBe(201);
  expect(out?.lines).toBe("3 items");
});

test("nested objects are cleaned too, and deep ones are dropped", () => {
  expect(
    redact({ payment: { provider: "paypal", secretKey: "shhh" } }),
  ).toEqual({ payment: { provider: "paypal", secretKey: "[redacted]" } });

  // A body nested several deep is a payload, not a change worth reading.
  expect(redact({ a: { b: { c: { d: { e: 1 } } } } })).toEqual({
    a: { b: {} },
  });
});

test("a body that is not an object is not logged", () => {
  expect(redact("a string")).toBeNull();
  expect(redact([1, 2, 3])).toBeNull();
  expect(redact(null)).toBeNull();
});
