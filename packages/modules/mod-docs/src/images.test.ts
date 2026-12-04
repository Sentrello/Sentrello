import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { and, db, eq } from "@sentrello/db";
import { runModuleMigrations } from "@sentrello/db/module-migrations";
import { dropOrganization, makeOrganization } from "@sentrello/db/testing";
import { registerForTest } from "@sentrello/module-sdk";
import { cappedBody, fetchRepository } from "./github";
import {
  imageAddress,
  imageReferences,
  resolveImage,
  rewriteImages,
} from "./images";
import docs from "./index";
import { docImages, docPages, docSites, docVersions } from "./schema";
import { syncFromRepository } from "./sync";

/**
 * A synced page brings the pictures it points at.
 *
 * The sync copied `![The settings screen](./img/settings.png)` and left the
 * picture in the repository, so every screenshot on a synced site was a
 * broken image. These say which references count, that nothing outside the
 * docs folder is followed, and that the picture arrives, is served, and goes
 * again when the page stops using it.
 */

test("a reference is resolved from the page's own folder", () => {
  expect(resolveImage("guides/setup.md", "./img/a.png")).toBe(
    "guides/img/a.png",
  );
  expect(resolveImage("guides/setup.md", "../img/a.png")).toBe("img/a.png");
  expect(resolveImage("setup.md", "img/a%20b.png")).toBe("img/a b.png");
  expect(resolveImage("setup.md", "<img/a b.png>")).toBe("img/a b.png");
});

test("nothing outside the docs folder, and nothing absolute, is followed", () => {
  expect(resolveImage("setup.md", "../secrets.png")).toBeNull();
  expect(resolveImage("a/setup.md", "../../../etc/passwd")).toBeNull();
  expect(resolveImage("setup.md", "https://cdn.example/a.png")).toBeNull();
  expect(resolveImage("setup.md", "//cdn.example/a.png")).toBeNull();
  expect(resolveImage("setup.md", "/img/a.png")).toBeNull();
  expect(resolveImage("setup.md", "data:image/png;base64,AAAA")).toBeNull();
});

test("only the pictures are rewritten, titles and links left alone", () => {
  const page = '![Shot](./a.png "The screen") and [a link](./a.png)';
  expect(imageReferences("p.md", page)).toEqual(["a.png"]);
  const hash = "f".repeat(64);
  expect(rewriteImages("p.md", page, new Map([["a.png", hash]]))).toBe(
    `![Shot](${imageAddress(hash)} "The screen") and [a link](./a.png)`,
  );
});

/** One red pixel, as a PNG. */
const png = async () =>
  Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==",
    "base64",
  );

/** A public repository, answered from memory: the tree, then raw files. */
function repository(files: Record<string, string | Buffer>) {
  return (async (input: string | URL | Request) => {
    const url = String(input);
    if (url.includes("/git/trees/")) {
      return new Response(
        JSON.stringify({
          truncated: false,
          tree: Object.entries(files).map(([path, body]) => ({
            path,
            type: "blob",
            size: body.length,
          })),
        }),
      );
    }
    const path = decodeURIComponent(url.split("/main/")[1] ?? "");
    const body = files[path];
    return body === undefined
      ? new Response("missing", { status: 404 })
      : new Response(typeof body === "string" ? body : new Uint8Array(body));
  }) as typeof fetch;
}

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

const connection = {
  repository: "acme/handbook",
  branch: "main",
  path: "docs",
  token: null,
};

test("a sync reads the pictures its pages use, and says what it left", async () => {
  globalThis.fetch = repository({
    "docs/intro.md":
      "# Intro\n\n![Shot](./img/shot.png)\n![Logo](./img/logo.svg)\n![Gone](./img/gone.png)",
    "docs/img/shot.png": await png(),
    "docs/img/logo.svg": "<svg/>",
    "docs/img/unused.png": await png(),
  });

  const fetched = await fetchRepository(connection);
  expect(fetched.images).toHaveLength(1);
  const hash = fetched.images[0]?.hash as string;
  expect(fetched.files[0]?.content).toContain(`(${imageAddress(hash)})`);
  // The SVG and the missing file keep their links, and are named.
  expect(fetched.files[0]?.content).toContain("(./img/logo.svg)");
  expect(fetched.problems.join("\n")).toContain("img/logo.svg");
  expect(fetched.problems.join("\n")).toContain("img/gone.png");
});

test("a picture over the per-image cap is not read at all", async () => {
  let reads = 0;
  const inner = repository({
    "docs/intro.md": "![Big](big.png)",
    "docs/big.png": Buffer.alloc(5 * 1024 * 1024 + 1),
  });
  globalThis.fetch = (async (input: string | URL | Request) => {
    if (String(input).endsWith("big.png")) reads++;
    return inner(input);
  }) as typeof fetch;

  const fetched = await fetchRepository(connection);
  expect(reads).toBe(0);
  expect(fetched.images).toHaveLength(0);
  expect(fetched.problems.join("\n")).toContain("over 5 MB");
});

const orgId = `docs-img-${crypto.randomUUID().slice(0, 8)}`;
const host = `${orgId}.example`;
const app = registerForTest(docs);
let siteId: string;
let versionId: string;

beforeAll(async () => {
  await runModuleMigrations(
    `${import.meta.dir}/../drizzle`,
    "__drizzle_migrations_docs",
  );
  await makeOrganization(orgId);
  const [site] = await db
    .insert(docSites)
    .values({
      organizationId: orgId,
      title: "Handbook",
      basePath: "/docs",
      hostname: host,
    })
    .returning();
  if (!site) throw new Error("no site");
  siteId = site.id;
  const [version] = await db
    .insert(docVersions)
    .values({
      organizationId: orgId,
      siteId,
      label: "Current",
      slug: "",
      isDefault: true,
      isCurrent: true,
    })
    .returning();
  if (!version) throw new Error("no version");
  versionId = version.id;
});

afterAll(async () => {
  await dropOrganization(orgId);
});

test("a synced picture is stored, served on the site, and cleared when unused", async () => {
  globalThis.fetch = repository({
    "docs/intro.md": "# Intro\n\n![Shot](./img/shot.png)",
    "docs/img/shot.png": await png(),
  });
  await syncFromRepository(orgId, siteId, versionId, "en", connection);
  globalThis.fetch = realFetch;

  const [stored] = await db
    .select({ hash: docImages.hash })
    .from(docImages)
    .where(eq(docImages.siteId, siteId));
  expect(stored?.hash).toMatch(/^[0-9a-f]{64}$/);

  const visit = (path: string) =>
    app.request(`http://${host}${path}`, { headers: { host } });
  const served = await visit(`/docs/_assets/images/${stored?.hash}.webp`);
  expect(served.status).toBe(200);
  expect(served.headers.get("content-type")).toBe("image/webp");
  // RIFF....WEBP: bytes this process encoded, not the file that was sent.
  const bytes = Buffer.from(await served.arrayBuffer());
  expect(bytes.subarray(0, 4).toString()).toBe("RIFF");
  expect(bytes.subarray(8, 12).toString()).toBe("WEBP");

  // On the page, under the site's own address.
  const page = await visit("/docs/intro");
  expect(await page.text()).toContain(
    `src="/docs/_assets/images/${stored?.hash}.webp"`,
  );

  // The page stops using it, and the next sync takes it away.
  globalThis.fetch = repository({ "docs/intro.md": "# Intro\n\nNo picture." });
  await syncFromRepository(orgId, siteId, versionId, "en", connection);
  const left = await db
    .select({ id: docImages.id })
    .from(docImages)
    .where(and(eq(docImages.siteId, siteId), eq(docImages.locale, "en")));
  expect(left).toHaveLength(0);
  expect(
    (await visit(`/docs/_assets/images/${stored?.hash}.webp`)).status,
  ).toBe(404);

  const [row] = await db
    .select({ body: docPages.body })
    .from(docPages)
    .where(eq(docPages.siteId, siteId));
  expect(row?.body).toContain("No picture.");
});

/**
 * A file larger than the listing said is dropped at the cap.
 *
 * The size check read the repository's listing, and the body was then read
 * whole with `arrayBuffer` — so a file that arrived larger than it was listed
 * was held in full before anything looked at it.
 */
test("a body past its cap is dropped while it streams", async () => {
  let pulled = 0;
  const big = new Response(
    new ReadableStream<Uint8Array>({
      pull(controller) {
        if (pulled >= 20) return controller.close();
        pulled += 1;
        controller.enqueue(new Uint8Array(1024));
      },
    }),
  );
  expect(await cappedBody(big, 4 * 1024)).toBeUndefined();
  expect(pulled).toBeLessThan(20);

  const small = await cappedBody(new Response("a picture"), 1024);
  expect(small?.toString("utf8")).toBe("a picture");
});
