import { afterAll, beforeAll, expect, test } from "bun:test";
import { db, eq } from "@sentrello/db";
import { baseUrl } from "@sentrello/db/base-url";
import { runModuleMigrations } from "@sentrello/db/module-migrations";
import { dropOrganization, makeOrganization } from "@sentrello/db/testing";
import { defineModule, registerForTest } from "@sentrello/module-sdk";
import links from "./index";
import { domains, link as linkTable } from "./schema";

/**
 * Two things the server held and never handed out.
 *
 * `domains.rootUrl` was validated, stored and offered on the settings screen
 * with no route reading it, so a business typed where their bare domain
 * should go and the domain went on answering with whatever the instance
 * serves at `/`. The three preview columns were the same shape of hole one
 * step further on: stored, described in the design note as **built**, and
 * served to nobody — every caller got a 302, so what a chat window drew was
 * the destination's own card, exactly as it would with no shortener at all.
 *
 * Both are about who is asking, which is why they are tested together: a
 * person still gets a redirect in every case below.
 */
const suffix = crypto.randomUUID().slice(0, 8);
process.env.SENTRELLO_SECRET_KEY ||= `test-secret-${suffix}`;
const orgId = `links-serve-${suffix}`;
const host = `acme-${suffix}.test`;

/**
 * A stand-in for the application, registered after the module — the real
 * order, and the one that makes a root route able to swallow a front page.
 */
const front = defineModule({
  id: "test-front",
  tier: "free",
  register(ctx) {
    ctx.app.get("/", (c) => c.text("the application's own front page"));
  },
});

const app = registerForTest(links);
registerForTest(front, app);

beforeAll(async () => {
  await runModuleMigrations(
    `${import.meta.dir}/../drizzle`,
    "__drizzle_migrations_pro_links",
  );
  await makeOrganization(orgId);

  await db.insert(domains).values([
    {
      organizationId: orgId,
      host,
      verifyToken: "sentrello-verify=x",
      verifiedAt: new Date(),
      rootUrl: "https://acme.test/home",
    },
    {
      // Verified, and nobody said where a bare visit should go.
      organizationId: orgId,
      host: `quiet-${suffix}.test`,
      verifyToken: "sentrello-verify=y",
      verifiedAt: new Date(),
    },
    {
      // Claimed and never proved. Nothing is served on it at all.
      organizationId: orgId,
      host: `unproven-${suffix}.test`,
      verifyToken: "sentrello-verify=z",
      rootUrl: "https://acme.test/should-not-be-served",
    },
  ]);

  await db.insert(linkTable).values([
    {
      organizationId: orgId,
      key: `card-${suffix}`,
      url: "https://acme.test/spring",
      previewTitle: 'Spring sale — "20% off" <everything>',
      previewDescription: "Until the end of April.",
      previewImageUrl: "https://acme.test/spring.png",
    },
    {
      organizationId: orgId,
      key: `bare-${suffix}`,
      url: "https://acme.test/plain",
    },
    {
      organizationId: orgId,
      key: `open-${suffix}`,
      url: "https://acme.test/open",
      indexable: true,
    },
  ]);
});

afterAll(async () => {
  await dropOrganization(orgId);
});

/**
 * The header, spelled out.
 *
 * A `Request` built from a URL carries no `Host` header of its own — the
 * platform forbids setting it implicitly — and the redirect reads exactly
 * that header to decide whose domain this is. So a test that only puts the
 * hostname in the URL is a test of a request no server ever receives.
 */
const visit = (hostname: string, path = "/") =>
  app.request(`http://${hostname}${path}`, { headers: { host: hostname } });

test("a bare visit to a verified domain goes where the business said", async () => {
  const res = await visit(host);
  expect(res.status).toBe(302);
  expect(res.headers.get("location")).toBe("https://acme.test/home");
});

test("every other bare visit is handed back to the application", async () => {
  /*
   * The half that matters more than the redirect. `/` is the instance's own
   * front page, and a module answering it for a host it does not own — or
   * for one whose owner set no address — takes the product away from the
   * business using it.
   */
  for (const bare of [
    `quiet-${suffix}.test`,
    `unproven-${suffix}.test`,
    "localhost",
  ]) {
    const res = await visit(bare);
    expect(res.status, `${bare} was not handed back`).toBe(200);
    expect(await res.text()).toContain("front page");
  }
});

test("a crawler gets the card the business wrote, and a redirect with it", async () => {
  const res = await app.request(`http://localhost/l/card-${suffix}`, {
    headers: { "user-agent": "Twitterbot/1.0" },
  });
  expect(res.status).toBe(200);

  const html = await res.text();
  expect(html).toContain('property="og:title"');
  expect(html).toContain('property="og:description" content="Until the end');
  expect(html).toContain(
    'property="og:image" content="https://acme.test/spring.png"',
  );
  // The address on the card is the short link, not the destination: it is
  // what somebody pasted, and what the card will show underneath itself.
  // On the instance's own path that is the configured address, never the
  // Host the request named.
  expect(html).toContain(
    `property="og:url" content="${baseUrl()}/l/card-${suffix}"`,
  );
  // A business types this, and it lands on their own domain as markup.
  expect(html).toContain("&quot;20% off&quot; &lt;everything&gt;");
  expect(html).not.toContain("<everything>");
  // Robots are not the only thing `readAgent` calls a robot — `curl` is one
  // too — so the page still goes somewhere.
  expect(html).toContain("0;url=https://acme.test/spring");
});

test("the card quotes the address the browser asked for, not the proxy's", async () => {
  /*
   * A custom domain reaches this instance through a reverse proxy, so by the
   * time the request is here it is plain http on an internal port. A card
   * quoting `http://` under an https link looks broken in exactly the place
   * a business is showing the link off. Only on a verified domain, whose Host
   * was matched before anything was served.
   */
  const [domain] = await db
    .select({ id: domains.id })
    .from(domains)
    .where(eq(domains.host, host));
  await db.insert(linkTable).values({
    organizationId: orgId,
    domainId: domain?.id,
    key: `dcard-${suffix}`,
    url: "https://acme.test/spring",
    previewTitle: "Spring sale",
  });
  const res = await app.request(`http://${host}/dcard-${suffix}`, {
    headers: {
      host,
      "user-agent": "facebookexternalhit/1.1",
      "x-forwarded-proto": "https",
    },
  });
  expect(res.status).toBe(200);
  expect(await res.text()).toContain(
    `property="og:url" content="https://${host}/dcard-${suffix}"`,
  );
});

test("a person still gets the 302, card or no card", async () => {
  const chrome =
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0 Safari/537.36";
  const res = await app.request(`http://localhost/l/card-${suffix}`, {
    headers: { "user-agent": chrome },
  });
  expect(res.status).toBe(302);
  expect(res.headers.get("location")).toBe("https://acme.test/spring");
});

test("a link with nothing to say draws no card at all", async () => {
  /*
   * An empty card is worse than the destination's own, so a link with none
   * of the three fields set falls through to the redirect the crawler would
   * have followed anyway.
   */
  const res = await app.request(`http://localhost/l/bare-${suffix}`, {
    headers: { "user-agent": "Slackbot-LinkExpanding 1.0" },
  });
  expect(res.status).toBe(302);
  expect(res.headers.get("location")).toBe("https://acme.test/plain");
});

test("the redirect says noindex unless the business let search engines in", async () => {
  /*
   * The setting was honoured on the card and the cloaked frame only, so the
   * plain 302 that nearly every click gets carried no word either way.
   */
  const closed = await app.request(`http://localhost/l/bare-${suffix}`);
  expect(closed.status).toBe(302);
  expect(closed.headers.get("x-robots-tag")).toBe("noindex");

  const open = await app.request(`http://localhost/l/open-${suffix}`);
  expect(open.status).toBe(302);
  expect(open.headers.get("x-robots-tag")).toBeNull();
});
