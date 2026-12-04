import { afterAll, beforeAll, expect, test } from "bun:test";
import { auth } from "@sentrello/auth";
import { signUpAsOwner } from "@sentrello/auth/testing";
import { db, eq, schema } from "@sentrello/db";
import { dayIn } from "@sentrello/db/day";
import { runModuleMigrations } from "@sentrello/db/module-migrations";
import { registerForTest } from "@sentrello/module-sdk";
import { fakeDiskForTest } from "./disk";
import documentsModule from "./index";
import { documentFolders, documents } from "./schema";

/**
 * The file listing's list contract, exercised as a route.
 *
 * Sorting, paging and the total now come from the endpoint, on top of what
 * it always answered: the folders and breadcrumb beside the rows, the expiry
 * counts, and the disk figure the upload guard surfaces on every listing so
 * a filling volume is seen while deleting still fixes it quietly. A caller
 * that never asks for a page still gets every row, the way it always did.
 */
const suffix = crypto.randomUUID().slice(0, 8);
const app = registerForTest(documentsModule);

let headers: Headers;
let orgId: string;
let folderId: string;

const req = (path: string) =>
  app.request(`http://localhost${path}`, { headers });

const DAY = 86_400_000;
const days = (n: number) => new Date(Date.now() + n * DAY);

beforeAll(async () => {
  await runModuleMigrations(
    `${import.meta.dir}/../drizzle`,
    "__drizzle_migrations_documents",
  );

  const signUp = await signUpAsOwner({
    email: `doclists-${suffix}@x.test`,
    password: "correct-horse-battery-staple",
    name: "Owner",
  });
  const cookie = signUp.headers.get("set-cookie");
  if (!cookie) throw new Error("sign-up returned no session cookie");
  headers = new Headers({ cookie, "content-type": "application/json" });

  const org = await auth.api.createOrganization({
    body: { name: `Files ${suffix}`, slug: `doclists-${suffix}` },
    headers,
  });
  if (!org) throw new Error("could not create organization");
  orgId = org.id;
  await auth.api.setActiveOrganization({
    body: { organizationId: orgId },
    headers,
  });

  const [folder] = await db
    .insert(documentFolders)
    .values({ organizationId: orgId, name: "Contracts" })
    .returning();
  if (!folder) throw new Error("could not create the folder");
  folderId = folder.id;

  // Three at the root — one lapsed, one about to, one that never will —
  // and one filed away, so scope and search pull different answers.
  await db.insert(documents).values(
    (
      [
        ["gas certificate", days(-40), 300, null],
        ["insurance policy", days(10), 100, null],
        ["lease", null, 500, null],
        ["signed contract", null, 200, folderId],
      ] as const
    ).map(([name, expiresOn, sizeBytes, inFolder]) => ({
      organizationId: orgId,
      name,
      fileKey: `${orgId}/test-${name.replaceAll(" ", "-")}`,
      sizeBytes,
      expiresOn,
      folderId: inFolder,
    })),
  );
});

afterAll(async () => {
  fakeDiskForTest(null);
  await db.delete(documents).where(eq(documents.organizationId, orgId));
  await db
    .delete(documentFolders)
    .where(eq(documentFolders.organizationId, orgId));
  await db.delete(schema.member).where(eq(schema.member.organizationId, orgId));
  await db
    .delete(schema.organizations)
    .where(eq(schema.organizations.id, orgId));
});

interface Listing {
  documents: { name: string }[];
  total: number;
  folders: { name: string }[];
  breadcrumb: { name: string }[];
  expiredCount: number;
  expiringCount: number;
  disk: { usedPercent: number; state: string } | null;
}

test("the root answers rows, a total, and what rides beside them", async () => {
  const page = (await (await req("/api/documents")).json()) as Listing;
  expect(page.total).toBe(3);
  // Lapsed paperwork first: the reason to open this screen unprompted.
  expect(page.documents.map((d) => d.name)).toEqual([
    "gas certificate",
    "insurance policy",
    "lease",
  ]);
  expect(page.folders.map((f) => f.name)).toEqual(["Contracts"]);
  expect(page.expiredCount).toBe(1);
  expect(page.expiringCount).toBe(1);
});

test("sort and order come from the allow-list", async () => {
  const byName = (await (
    await req("/api/documents?sort=name&order=asc")
  ).json()) as Listing;
  expect(byName.documents.map((d) => d.name)).toEqual([
    "gas certificate",
    "insurance policy",
    "lease",
  ]);

  const bySize = (await (
    await req("/api/documents?sort=sizeBytes&order=desc")
  ).json()) as Listing;
  expect(bySize.documents.map((d) => d.name)).toEqual([
    "lease",
    "gas certificate",
    "insurance policy",
  ]);
});

test("a page carries the total for rows it cannot show, and no page means every row", async () => {
  const paged = (await (
    await req("/api/documents?page=2&perPage=2")
  ).json()) as Listing;
  expect(paged.documents).toHaveLength(1);
  expect(paged.total).toBe(3);

  const whole = (await (await req("/api/documents")).json()) as Listing;
  expect(whole.documents).toHaveLength(3);
});

test("search spans folders and narrows rows and total together", async () => {
  const found = (await (
    await req("/api/documents?q=contract")
  ).json()) as Listing;
  expect(found.total).toBe(1);
  expect(found.documents[0]?.name).toBe("signed contract");
});

test("inside a folder the scope is the folder, and the way back rides along", async () => {
  const inside = (await (
    await req(`/api/documents?folderId=${folderId}`)
  ).json()) as Listing;
  expect(inside.total).toBe(1);
  expect(inside.documents[0]?.name).toBe("signed contract");
  expect(inside.breadcrumb.map((f) => f.name)).toEqual(["Contracts"]);
});

test("the disk figure still rides on every listing", async () => {
  // 80 of 95 usable blocks used is 84.2% — past the warning line, short of
  // the stop at 90 — so the listing must say "nearly-full" while an upload
  // would still be let through.
  fakeDiskForTest(async () => ({ blocks: 100, bfree: 20, bavail: 15 }));
  const page = (await (await req("/api/documents")).json()) as Listing;
  expect(page.disk?.state).toBe("nearly-full");
  expect(page.disk?.usedPercent).toBe(84.2);
  fakeDiskForTest(null);
});

test("expiry is read in the business's day, not Greenwich's", async () => {
  /*
   * The list worked out "today" in UTC, so in the evening in New York a
   * certificate good through today was drawn as expired a day ago, while the
   * dashboard and the digest said expiring. One of these two zones is always
   * on a different day from UTC, whatever the hour the test runs.
   */
  const now = new Date();
  const zone =
    dayIn(now, "Pacific/Kiritimati").getTime() !== dayIn(now, null).getTime()
      ? "Pacific/Kiritimati"
      : "Pacific/Pago_Pago";
  const theirToday = dayIn(now, zone);
  await db
    .update(schema.organizations)
    .set({ timezone: zone })
    .where(eq(schema.organizations.id, orgId));
  const [row] = await db
    .insert(documents)
    .values({
      organizationId: orgId,
      name: "zone certificate",
      fileKey: `${orgId}/test-zone-certificate`,
      sizeBytes: 1,
      expiresOn: theirToday,
    })
    .returning();

  try {
    const page = (await (
      await req("/api/documents?q=zone%20certificate")
    ).json()) as {
      documents: { expiry: { state: string; daysRemaining: number } }[];
    };
    expect(page.documents[0]?.expiry).toEqual({
      state: "expiring",
      daysRemaining: 0,
    });
  } finally {
    await db
      .update(schema.organizations)
      .set({ timezone: null })
      .where(eq(schema.organizations.id, orgId));
    if (row) await db.delete(documents).where(eq(documents.id, row.id));
  }
});
