import { expect, test } from "bun:test";
import { byUrgency, expiryOf } from "./expiry";

const now = new Date("2026-08-12T14:30:00Z");

test("a certificate is valid all day on the day it expires", () => {
  // "Expires on the 1st" means valid on the 1st and not on the 2nd. Comparing
  // instants rather than days would lapse it at whatever hour it was issued.
  const today = expiryOf("2026-08-12T00:00:00Z", { now });
  expect(today.daysRemaining).toBe(0);
  expect(today.state).toBe("expiring");

  const yesterday = expiryOf("2026-08-11T23:59:00Z", { now });
  expect(yesterday.state).toBe("expired");
  expect(yesterday.daysRemaining).toBe(-1);
});

test("the hour of day never changes the answer", () => {
  // Same day, four different times, all valid — a certificate must not lapse
  // because someone looked at it after lunch.
  for (const hour of ["00:01", "09:00", "14:30", "23:59"]) {
    const e = expiryOf(`2026-08-12T${hour}:00Z`, { now });
    expect(e.state).toBe("expiring");
    expect(e.daysRemaining).toBe(0);
  }
});

test("something far off is simply valid", () => {
  const e = expiryOf("2027-08-12T00:00:00Z", { now });
  expect(e.state).toBe("valid");
  expect(e.daysRemaining).toBe(365);
});

test("the warning window is inclusive at its edge", () => {
  expect(expiryOf("2026-09-11T00:00:00Z", { now }).state).toBe("expiring"); // 30
  expect(expiryOf("2026-09-12T00:00:00Z", { now }).state).toBe("valid"); // 31
});

test("the window can be widened for something slow to renew", () => {
  // Insurance takes longer to replace than a first-aid certificate.
  const e = expiryOf("2026-10-01T00:00:00Z", { now, warnWithinDays: 90 });
  expect(e.state).toBe("expiring");
});

test("a document with no expiry is never urgent", () => {
  const e = expiryOf(null, { now });
  expect(e).toEqual({ state: "none", daysRemaining: null });
});

test("an unreadable date is treated as no expiry, not as expired", () => {
  // Better to say nothing than to raise a false alarm about a real document.
  expect(expiryOf("not a date", { now }).state).toBe("none");
});

test("the worst comes first, and things that never expire sink", () => {
  const sorted = byUrgency(
    [
      { name: "Contract", expiresOn: null },
      { name: "Insurance", expiresOn: "2026-09-01T00:00:00Z" },
      { name: "Gas safety", expiresOn: "2026-07-01T00:00:00Z" },
      { name: "Licence", expiresOn: "2027-01-01T00:00:00Z" },
    ],
    { now },
  );

  expect(sorted.map((d) => d.name)).toEqual([
    "Gas safety", // already lapsed
    "Insurance", // 20 days
    "Licence", // next year
    "Contract", // never expires
  ]);
  expect(sorted[0]?.expiry.state).toBe("expired");
});

test("a month boundary does not shift the count", () => {
  // 31 August to 1 September is one day, not zero and not two.
  const e = expiryOf("2026-09-01T00:00:00Z", {
    now: new Date("2026-08-31T23:00:00Z"),
  });
  expect(e.daysRemaining).toBe(1);
});

test("a leap day counts as a day", () => {
  const e = expiryOf("2028-03-01T00:00:00Z", {
    now: new Date("2028-02-28T00:00:00Z"),
  });
  expect(e.daysRemaining).toBe(2);
});
