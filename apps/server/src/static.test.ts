import { afterAll, beforeAll, expect, test } from "bun:test";
import { rm } from "node:fs/promises";
import { createModuleApp } from "@sentrello/module-sdk";
import { serveWeb, shellPolicy } from "./static";

const dist = `/tmp/sentrello-web-test-${crypto.randomUUID().slice(0, 8)}`;
const app = createModuleApp();

beforeAll(async () => {
  await Bun.write(`${dist}/index.html`, "<!doctype html><title>app</title>");
  await Bun.write(`${dist}/assets/app.js`, "console.log('hi')");
  await Bun.write("/tmp/sentrello-secret-probe.txt", "TOP SECRET");

  app.get("/api/contacts", (c) => c.json({ contacts: [] }));
  serveWeb(app, dist);
});

afterAll(async () => {
  await rm(dist, { recursive: true, force: true });
  await rm("/tmp/sentrello-secret-probe.txt", { force: true });
});

test("serves index.html at the root", async () => {
  const res = await app.request("http://localhost/");
  expect(res.status).toBe(200);
  expect(await res.text()).toContain("<title>app</title>");
});

test("serves a real asset", async () => {
  const res = await app.request("http://localhost/assets/app.js");
  expect(res.status).toBe(200);
  expect(await res.text()).toContain("console.log");
});

test("an unknown client route falls back to index.html", async () => {
  const res = await app.request("http://localhost/contacts/123");
  expect(res.status).toBe(200);
  expect(await res.text()).toContain("<title>app</title>");
});

test("an address whose escape cannot be decoded is a 404, not a 500", async () => {
  for (const path of ["/%zz", "/%ff", "/assets/%E0%A4%A"]) {
    const res = await app.request(`http://localhost${path}`);
    expect(res.status, path).toBe(404);
    expect(await res.json()).toEqual({ error: "not found" });
  }
});

test("routes registered earlier still win", async () => {
  const res = await app.request("http://localhost/api/contacts");
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual({ contacts: [] });
});

test("an unknown /api path stays a 404 and never returns HTML", async () => {
  const res = await app.request("http://localhost/api/nope");
  expect(res.status).toBe(404);
  expect(await res.text()).not.toContain("<title>");
});

test("path traversal cannot escape the dist directory", async () => {
  for (const attempt of [
    "/../sentrello-secret-probe.txt",
    "/../../tmp/sentrello-secret-probe.txt",
    "/assets/../../sentrello-secret-probe.txt",
    "/%2e%2e/sentrello-secret-probe.txt",
    "/..%2fsentrello-secret-probe.txt",
  ]) {
    const res = await app.request(`http://localhost${attempt}`);
    const body = await res.text();
    expect(body).not.toContain("TOP SECRET");
  }
});

/**
 * The one file the browser must never keep.
 *
 * The service worker decides what everything else is allowed to remember, so a
 * stale copy of it is an instance that cannot be updated by any means it knows
 * about — the old worker would keep answering with the old application for as
 * long as the browser felt like holding it.
 */
test("the service worker is served, and told not to be cached", async () => {
  await Bun.write(`${dist}/sw.js`, "self.addEventListener('fetch', () => {});");
  const res = await app.request("http://localhost/sw.js");

  expect(res.status).toBe(200);
  expect(res.headers.get("cache-control")).toBe("no-cache");
});

test("the shell is revalidated every time, and hashed assets are kept for ever", async () => {
  /*
   * index.html carries no hash of its own and names which hashed assets to
   * load, so a browser holding an old copy loads an old application and keeps
   * doing it — nothing in that copy knows a newer one exists. It went out with
   * no `cache-control` at all, which leaves the decision to whatever each
   * browser does with a document that has no directive and no validator.
   *
   * The two rules are opposites and both are right: the shell must always be
   * asked about, and a file whose name changes with its contents never needs
   * to be.
   */
  const app = createModuleApp();
  serveWeb(app, dist);

  const shell = await app.request("http://localhost/");
  expect(shell.status).toBe(200);
  expect(shell.headers.get("cache-control")).toBe("no-cache");

  // A deep link is the same document, and must carry the same rule.
  const deep = await app.request("http://localhost/money");
  expect(deep.headers.get("cache-control")).toBe("no-cache");

  const asset = await app.request("http://localhost/assets/app.js");
  expect(asset.status).toBe(200);
  expect(asset.headers.get("cache-control")).toContain("immutable");
});

/**
 * The shell says what it may load.
 *
 * `frame-ancestors 'none'` was the whole policy, which left React's escaping
 * as the only layer against an injected script. The inline theme script has
 * to keep running, and the way that is allowed is the point: by a hash of
 * exactly that script, so a different inline script is still refused.
 */
test("the shell names its one inline script by hash and allows no other", async () => {
  const inline = "document.documentElement.dataset.theme = 'dark';";
  const html = `<!doctype html><title>app</title><script>${inline}</script><script type="module" src="/assets/app.js"></script>`;
  const policy = shellPolicy(html);
  const digest = new Bun.CryptoHasher("sha256").update(inline).digest("base64");

  expect(policy).toContain(`script-src 'self' 'sha256-${digest}'`);
  // One hash: the script with a `src` is decided by 'self', not listed.
  expect(policy.match(/sha256-/g)).toHaveLength(1);
  expect(policy).not.toMatch(/script-src[^;]*unsafe-inline/);
  expect(policy).not.toContain("unsafe-eval");
  for (const directive of [
    "default-src 'self'",
    "connect-src 'self'",
    "frame-ancestors 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    "object-src 'none'",
  ]) {
    expect(policy.split("; ")).toContain(directive);
  }
});

test("a script closed with a space in its end tag is hashed as the browser reads it", () => {
  // `</script >` ends a script in a browser. Read as text, it would run the
  // match on to the next end tag and hash two scripts and the markup between
  // as one, which names nothing the browser will ever run.
  const digest = (body: string) =>
    `'sha256-${new Bun.CryptoHasher("sha256").update(body).digest("base64")}'`;
  const policy = shellPolicy(
    "<script>one()</script ><p>between</p><script>two()</SCRIPT\n>",
  );

  expect(policy).toContain(digest("one()"));
  expect(policy).toContain(digest("two()"));
  expect(policy.match(/sha256-/g)).toHaveLength(2);
});

test("every way of reaching the shell carries the policy, and an asset does not", async () => {
  const app = createModuleApp();
  serveWeb(app, dist);

  for (const path of ["/", "/contacts/123", "/index.html"]) {
    const res = await app.request(`http://localhost${path}`);
    expect(res.headers.get("content-security-policy")).toContain(
      "script-src 'self'",
    );
    expect(res.headers.get("content-type")).toContain("text/html");
  }
  const asset = await app.request("http://localhost/assets/app.js");
  expect(asset.headers.get("content-security-policy")).toBeNull();
});

test("a rebuilt shell gets a policy for the script it now has", async () => {
  const own = `/tmp/sentrello-web-test-${crypto.randomUUID().slice(0, 8)}`;
  const app = createModuleApp();
  serveWeb(app, own);
  const hashOf = async () =>
    /sha256-[^']+/.exec(
      (await app.request("http://localhost/")).headers.get(
        "content-security-policy",
      ) ?? "",
    )?.[0];

  await Bun.write(`${own}/index.html`, "<script>one()</script>");
  const before = await hashOf();
  // A second later on the clock, which is what a file's modified time counts.
  await Bun.write(`${own}/index.html`, "<script>two()</script>");
  const { utimes } = await import("node:fs/promises");
  await utimes(`${own}/index.html`, new Date(), new Date(Date.now() + 5000));
  const after = await hashOf();
  await rm(own, { recursive: true, force: true });

  expect(before).toBeDefined();
  expect(after).toBeDefined();
  expect(after).not.toBe(before);
});
