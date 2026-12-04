import { afterAll, beforeAll, expect, test } from "bun:test";
import { auth } from "@sentrello/auth";
import { signUpAsOwner } from "@sentrello/auth/testing";
import { runModuleMigrations } from "@sentrello/db/module-migrations";
import { dropOrganization, dropUsers } from "@sentrello/db/testing";
import { registerForTest } from "@sentrello/module-sdk";
import links from "./index";

/**
 * A short key is unique across every business on the instance, because the
 * instance's own host is one address space. Somebody else holding the key used
 * to surface as a 500; it is a 409 that says the address is taken and nothing
 * about who took it.
 */
const suffix = crypto.randomUUID().slice(0, 8);
process.env.SENTRELLO_SECRET_KEY ||= `test-secret-${suffix}`;
const app = registerForTest(links);
const emails = [`keytaken-a-${suffix}@x.test`, `keytaken-b-${suffix}@x.test`];
const orgIds: string[] = [];
const sessions: Headers[] = [];

async function owner(email: string, n: number) {
  const signUp = await signUpAsOwner({
    email,
    password: "correct-horse-battery-staple",
    name: "Owner",
  });
  const cookie = signUp.headers.get("set-cookie");
  if (!cookie) throw new Error("sign-up returned no session cookie");
  const headers = new Headers({ cookie, "content-type": "application/json" });
  const org = await auth.api.createOrganization({
    body: { name: `Business ${n} ${suffix}`, slug: `keytaken-${n}-${suffix}` },
    headers,
  });
  if (!org) throw new Error("could not create organization");
  orgIds.push(org.id);
  await auth.api.setActiveOrganization({
    body: { organizationId: org.id },
    headers,
  });
  return headers;
}

const make = (headers: Headers, key: string) =>
  app.request("http://localhost/api/links", {
    method: "POST",
    headers,
    body: JSON.stringify({ url: "https://acme.test/offer", key }),
  });

beforeAll(async () => {
  await runModuleMigrations(
    `${import.meta.dir}/../drizzle`,
    "__drizzle_migrations_pro_links",
  );
  sessions.push(
    await owner(emails[0] ?? "", 1),
    await owner(emails[1] ?? "", 2),
  );
});

afterAll(async () => {
  for (const id of orgIds) await dropOrganization(id);
  await dropUsers(...emails);
});

test("a key another business holds is a 409 naming nobody", async () => {
  const [first, second] = sessions as [Headers, Headers];
  const key = `spring-${suffix}`;
  expect((await make(first, key)).status).toBe(201);

  const res = await make(second, key);
  expect(res.status).toBe(409);
  const body = (await res.json()) as { error: string };
  expect(body.error).toBe("that address is taken");
  expect(JSON.stringify(body)).not.toContain("Business 1");
  expect(JSON.stringify(body)).not.toContain(orgIds[0] ?? "-");

  // The same answer inside one business, so the two cannot be told apart.
  const again = await make(first, key);
  expect(again.status).toBe(409);
  expect(await again.json()).toEqual(body);
});
