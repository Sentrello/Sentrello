import { afterAll, beforeAll, expect, test } from "bun:test";
import { auth } from "@sentrello/auth";
import { signUpAsOwner } from "@sentrello/auth/testing";
import { db, eq, schema } from "@sentrello/db";
import { runModuleMigrations } from "@sentrello/db/module-migrations";
import { registerForTest } from "@sentrello/module-sdk";
import docsModule from "./index";
import { docPages } from "./schema";

/**
 * A page that repeats or skips a row.
 *
 * The pages list was ordered by one column — position, title or the stamp —
 * and paged by offset. Pages imported together share a position of nought and
 * a stamp, and Postgres hands back rows that tie in whichever order its sort
 * reaches them, not the same from one page to the next. Reading every page
 * showed some twice and others never.
 */
const app = registerForTest(docsModule);
const MIGRATIONS = "__drizzle_migrations_docs";

const suffix = crypto.randomUUID().slice(0, 8);
const email = `pages-${suffix}@example.test`;

let orgId: string;
let headers: Headers;

const ROWS = 60;
/** Three values for sixty rows, so every page boundary falls inside a tie. */
const stamp = (n: number) => new Date(Date.UTC(2026, 8, 1, 12, 0, n % 3));

/** Every id across six pages of ten, in the order the pages gave them. */
async function readAll(
  pathFor: (page: number) => string,
  key: string,
): Promise<string[]> {
  const ids: string[] = [];
  for (let page = 1; page <= ROWS / 10; page += 1) {
    const res = await app.request(`http://localhost${pathFor(page)}`, {
      headers,
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, { id: string }[]>;
    ids.push(...(body[key] ?? []).map((row) => row.id));
  }
  return ids;
}

function onceEach(read: string[], made: { id: string }[]) {
  expect(new Set(read).size).toBe(read.length);
  expect([...read].sort()).toEqual(made.map((row) => row.id).sort());
}

beforeAll(async () => {
  await runModuleMigrations(`${import.meta.dir}/../drizzle`, MIGRATIONS);
  const signUp = await signUpAsOwner({
    email,
    password: "correct-horse-battery-staple",
    name: "Owner",
  });
  const cookie = signUp.headers.get("set-cookie");
  if (!cookie) throw new Error("sign-up returned no session cookie");
  headers = new Headers({ cookie, "content-type": "application/json" });
  const org = await auth.api.createOrganization({
    body: { name: `Pages ${suffix}`, slug: `pages-${suffix}` },
    headers,
  });
  if (!org) throw new Error("could not create organization");
  orgId = org.id;
  await auth.api.setActiveOrganization({
    body: { organizationId: orgId },
    headers,
  });
});

afterAll(async () => {
  // Everything here cascades from the organization.
  await db
    .delete(schema.organizations)
    .where(eq(schema.organizations.id, orgId));
  const [user] = await db
    .select({ id: schema.user.id })
    .from(schema.user)
    .where(eq(schema.user.email, email));
  if (user) {
    await db.delete(schema.session).where(eq(schema.session.userId, user.id));
    await db.delete(schema.account).where(eq(schema.account.userId, user.id));
    await db.delete(schema.user).where(eq(schema.user.id, user.id));
  }
});

test("pages sharing a position are each on one page of the list", async () => {
  const siteId = crypto.randomUUID();
  const versionId = crypto.randomUUID();
  const made = await db
    .insert(docPages)
    .values(
      Array.from({ length: ROWS }, (_, n) => ({
        organizationId: orgId,
        siteId,
        versionId,
        slug: `page-${n}`,
        title: `Page ${n}`,
        position: n % 3,
      })),
    )
    .returning({ id: docPages.id });
  onceEach(
    await readAll((page) => `/api/docs/pages?perPage=10&page=${page}`, "pages"),
    made,
  );
});
