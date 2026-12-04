import { afterAll, beforeAll, expect, test } from "bun:test";
import { auth } from "@sentrello/auth";
import { signUpAsOwner } from "@sentrello/auth/testing";
import { runModuleMigrations } from "@sentrello/db/module-migrations";
import { dropOrganization } from "@sentrello/db/testing";
import { registerForTest } from "@sentrello/module-sdk";
import links from "./index";

/**
 * The gate in front of a protected link, which had no test at all.
 *
 * A link password is a short word a business shares with the people it wants
 * in — a price list for dealers, a draft for a client. The comparison was
 * already constant time, so the word does not leak a character at a time, and
 * nothing counted the guesses, so the word could simply be guessed.
 *
 * Only a wrong answer counts against the limit. Somebody who knows the
 * password opens their link as often as they like; only guessing costs
 * anything. And the counter is per link as well as per caller, so one person
 * working on one link cannot shut the others.
 */
const suffix = crypto.randomUUID().slice(0, 8);
process.env.SENTRELLO_SECRET_KEY ||= `test-secret-${suffix}`;
const app = registerForTest(links);

const PASSWORD = "swordfish-and-a-half";
let headers: Headers;
let orgId: string;
let key: string;
let other: string;

/** Through the proxy, the way a real visit arrives. */
const visit = (
  path: string,
  body?: Record<string, string>,
  ip = "198.51.100.7",
) =>
  app.request(`http://localhost${path}`, {
    method: body ? "POST" : "GET",
    headers: { "x-real-ip": ip },
    body: body ? new URLSearchParams(body) : undefined,
  });

beforeAll(async () => {
  await runModuleMigrations(
    `${import.meta.dir}/../drizzle`,
    "__drizzle_migrations_pro_links",
  );

  const signUp = await signUpAsOwner({
    email: `linkgate-${suffix}@x.test`,
    password: "correct-horse-battery-staple",
    name: "Owner",
  });
  const cookie = signUp.headers.get("set-cookie");
  if (!cookie) throw new Error("sign-up returned no session cookie");
  headers = new Headers({ cookie, "content-type": "application/json" });

  const org = await auth.api.createOrganization({
    body: { name: `LinkGate ${suffix}`, slug: `linkgate-${suffix}` },
    headers,
  });
  if (!org) throw new Error("could not create organization");
  orgId = org.id;
  await auth.api.setActiveOrganization({
    body: { organizationId: orgId },
    headers,
  });

  key = `gate-${suffix}`;
  other = `open-${suffix}`;
  for (const [slug, password] of [
    [key, PASSWORD],
    [other, PASSWORD],
  ] as const) {
    const made = await app.request("http://localhost/api/links", {
      method: "POST",
      headers,
      body: JSON.stringify({
        key: slug,
        url: "https://example.com/private",
        password,
      }),
    });
    if (made.status >= 300) {
      throw new Error(`link not made: ${made.status} ${await made.text()}`);
    }
  }
});

/*
 * Through the shared helper, not table by table.
 *
 * A hand-written teardown here left the organisation behind the first time a
 * test in this file failed, and one stranded organisation is fifty-one
 * failures in a module nobody touched the next time the suite runs: the public
 * pages refuse to serve an instance holding more than one business, which is
 * correct and says nothing about the change in front of you. The helper knows
 * every table keyed by an organisation, whichever module made it.
 */
afterAll(async () => {
  await dropOrganization(orgId);
});

test("the right password opens the link and a wrong one does not", async () => {
  const asked = await visit(`/l/${key}`);
  expect(asked.status).toBe(200);
  expect(await asked.text()).toContain("Enter the password");

  const wrong = await visit(`/l/${key}`, { password: "not-it" });
  expect(wrong.status).toBe(401);
  expect(await wrong.text()).toContain("not the password");

  const right = await visit(`/l/${key}`, { password: PASSWORD });
  expect(right.status).toBe(302);
  expect(right.headers.get("location")).toBe("https://example.com/private");
});

test("guessing is cut off, and knowing the password is not", async () => {
  let refused = 0;
  for (let i = 0; i < 14; i += 1) {
    const res = await visit(`/l/${key}`, { password: `guess-${i}` });
    if (res.status === 429) refused += 1;
  }
  expect(refused).toBeGreaterThan(0);

  // The other link is a separate counter, so one guessed-at link does not
  // shut the rest of the business's.
  const elsewhere = await visit(`/l/${other}`, { password: PASSWORD });
  expect(elsewhere.status).toBe(302);
});

test("opening your own link as often as you like costs nothing", async () => {
  for (let i = 0; i < 20; i += 1) {
    const res = await visit(`/l/${key}`, { password: PASSWORD });
    expect(res.status).toBe(302);
  }
});
