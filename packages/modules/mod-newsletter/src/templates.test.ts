import { afterAll, beforeAll, expect, test } from "bun:test";
import { auth } from "@sentrello/auth";
import { signUpAsOwner } from "@sentrello/auth/testing";
import { db, eq, schema } from "@sentrello/db";
import { runModuleMigrations } from "@sentrello/db/module-migrations";
import { registerForTest } from "@sentrello/module-sdk";
import { DEFAULT_TEMPLATE, DEFAULT_TEMPLATE_NAME } from "./default-template";
import newsletter from "./index";
import { contentSlots } from "./render";
import { campaigns, templates } from "./schema";
import { previewHtml, templateProblem } from "./templates";

/**
 * Templates, which are now whole HTML documents.
 *
 * The thing that must not be wrong: a campaign template with no place for the
 * message. That sends an empty letter to every subscriber at once, and there
 * is no version of finding out afterwards that helps.
 */

const suffix = crypto.randomUUID().slice(0, 8);
const email = `newstpl-${suffix}@example.test`;
const app = registerForTest(newsletter);

let orgId: string;
let headers: Headers;

const post = (path: string, body?: unknown) =>
  app.request(`http://localhost${path}`, {
    method: "POST",
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });

let smtpWasSet = false;

beforeAll(async () => {
  /*
   * Restored afterwards, because this is one process.
   *
   * Bun runs every test file in the same process, so a variable set here is
   * set for the whole repository's suite — and the scheduling reminder sweep,
   * which sends for real when one is configured, then spent its run trying to
   * reach an SMTP server that does not exist. Set it if nobody else has, and
   * put it back.
   */
  smtpWasSet = process.env.SMTP_HOST !== undefined;
  process.env.SMTP_HOST ??= "localhost";
  await runModuleMigrations(
    `${import.meta.dir}/../drizzle`,
    "__drizzle_migrations_newsletter",
  );

  const signUp = await signUpAsOwner({
    email,
    password: "correct-horse-battery-staple",
    name: "Owner",
  });
  const cookie = signUp.headers.get("set-cookie");
  if (!cookie) throw new Error("sign-up returned no session cookie");
  headers = new Headers({ cookie, "content-type": "application/json" });

  const org = await auth.api.createOrganization({
    body: { name: `News tpl ${suffix}`, slug: `news-tpl-${suffix}` },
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
  if (!smtpWasSet) process.env.SMTP_HOST = undefined;
  await db.delete(campaigns).where(eq(campaigns.organizationId, orgId));
  await db.delete(templates).where(eq(templates.organizationId, orgId));
  await db.delete(schema.member).where(eq(schema.member.organizationId, orgId));
  await db
    .delete(schema.organizations)
    .where(eq(schema.organizations.id, orgId));
  const [u] = await db
    .select({ id: schema.user.id })
    .from(schema.user)
    .where(eq(schema.user.email, email));
  if (u) {
    await db.delete(schema.session).where(eq(schema.session.userId, u.id));
    await db.delete(schema.account).where(eq(schema.account.userId, u.id));
    await db.delete(schema.user).where(eq(schema.user.id, u.id));
  }
});

test("the template shipped with the module has one place for the message", () => {
  // If this is ever zero, every instance's first campaign goes out empty.
  expect(contentSlots(DEFAULT_TEMPLATE)).toBe(1);
});

test("the shipped template carries an unsubscribe link of its own", () => {
  expect(DEFAULT_TEMPLATE).toContain("{{ unsubscribe_url }}");
});

test("a campaign template with nowhere for the message is refused", () => {
  expect(
    templateProblem({
      kind: "campaign",
      name: "Nice",
      body: "<html><body><h1>Nice</h1></body></html>",
    }),
  ).toBe("put {{ content }} where the campaign's message should go");
});

test("a campaign template asking twice is refused, and says how many", () => {
  expect(
    templateProblem({
      kind: "campaign",
      name: "Nice",
      body: "<body>{{ content }}{{ content }}</body>",
    }),
  ).toContain("2 times");
});

test("a transactional template needs no place for a message", () => {
  expect(
    templateProblem({
      kind: "transactional",
      name: "Receipt",
      body: "<p>Thanks, {{ first_name }}.</p>",
    }),
  ).toBeNull();
});

test("an empty template is refused whatever its kind", () => {
  expect(
    templateProblem({ kind: "transactional", name: "Receipt", body: "   " }),
  ).toBe("a template needs some HTML in it");
});

test("an instance that has never had a template is given one", async () => {
  const res = await app.request("http://localhost/api/newsletter/templates", {
    headers,
  });
  expect(res.status).toBe(200);
  const body = (await res.json()) as {
    templates: { name: string; isDefault: boolean; body: string }[];
  };
  const first = body.templates[0];
  expect(body.templates).toHaveLength(1);
  expect(first?.name).toBe(DEFAULT_TEMPLATE_NAME);
  expect(first?.isDefault).toBe(true);
});

test("the API refuses a campaign template with no content placeholder", async () => {
  const res = await post("/api/newsletter/templates", {
    name: `Broken ${suffix}`,
    kind: "campaign",
    body: "<html><body>nothing here</body></html>",
  });
  expect(res.status).toBe(400);
  expect((await res.json()).error).toContain("{{ content }}");
});

test("a copy is never the default, and carries the HTML", async () => {
  const list = await app.request("http://localhost/api/newsletter/templates", {
    headers,
  });
  const original = (
    (await list.json()) as { templates: { id: string; body: string }[] }
  ).templates[0];
  if (!original) throw new Error("no template to copy");

  const res = await post(`/api/newsletter/templates/${original.id}/copy`);
  expect(res.status).toBe(201);
  const copy = (
    (await res.json()) as {
      template: { id: string; name: string; isDefault: boolean; body: string };
    }
  ).template;
  expect(copy.isDefault).toBe(false);
  expect(copy.body).toBe(original.body);
  expect(copy.name).toContain("(copy)");
});

test("the default cannot be deleted while it is the default", async () => {
  const list = await app.request("http://localhost/api/newsletter/templates", {
    headers,
  });
  const rows = (
    (await list.json()) as { templates: { id: string; isDefault: boolean }[] }
  ).templates;
  const current = rows.find((t) => t.isDefault);
  const other = rows.find((t) => !t.isDefault);
  if (!current || !other) throw new Error("need a default and a spare");

  const refused = await app.request(
    `http://localhost/api/newsletter/templates/${current.id}`,
    { method: "DELETE", headers },
  );
  expect(refused.status).toBe(409);

  // Handing the badge over is what makes it deletable.
  const moved = await post(`/api/newsletter/templates/${other.id}/default`);
  expect(moved.status).toBe(200);

  const after = await app.request("http://localhost/api/newsletter/templates", {
    headers,
  });
  const defaults = (
    (await after.json()) as { templates: { id: string; isDefault: boolean }[] }
  ).templates.filter((t) => t.isDefault);
  // Exactly one, or a new campaign has to guess.
  expect(defaults.map((d) => d.id)).toEqual([other.id]);

  const gone = await app.request(
    `http://localhost/api/newsletter/templates/${current.id}`,
    { method: "DELETE", headers },
  );
  expect(gone.status).toBe(200);
});

test("a preview shows the template with a message inside it", () => {
  const html = previewHtml({
    body: "<html><body><h1>Bickerstaff</h1>{{ content }}</body></html>",
    kind: "campaign",
    businessName: "Bickerstaff Joinery",
    baseUrl: "https://acme.test",
    businessAddress: null,
  });
  expect(html).toContain("<h1>Bickerstaff</h1>");
  expect(html).toContain("This is where the campaign's own message goes");
  expect(html).not.toContain("{{ content }}");
});

test("a transactional preview is the message itself, not wrapped in one", () => {
  const html = previewHtml({
    body: "<p>Thanks, {{ first_name }}.</p>",
    kind: "transactional",
    businessName: "Bickerstaff Joinery",
    baseUrl: "https://acme.test",
    businessAddress: null,
  });
  expect(html).toBe("<p>Thanks, Sam.</p>");
});

test("a campaign created without a template gets the default one", async () => {
  const res = await post("/api/newsletter/campaigns", {
    name: `Spring ${suffix}`,
    subject: "Spring",
  });
  expect(res.status).toBe(201);
  const made = (
    (await res.json()) as { campaign: { templateId: string | null } }
  ).campaign;

  const [chosen] = await db
    .select({ isDefault: templates.isDefault })
    .from(templates)
    .where(eq(templates.id, made.templateId ?? ""))
    .limit(1);
  // Otherwise a business that built a template still sends a bare white page.
  expect(chosen?.isDefault).toBe(true);
});

test("a transactional template with a content slot is refused", () => {
  // Nothing would fill it, so the braces would arrive in somebody's receipt.
  expect(
    templateProblem({
      kind: "transactional",
      name: "Receipt",
      body: "<p>Thanks.</p>{{ content }}",
    }),
  ).toContain("nothing to put where");
});

/**
 * The footer's grey against its white card, measured rather than eyeballed.
 * #999999 on #ffffff was 2.85:1, a fail against WCAG AA's 4.5:1 floor for
 * normal text — left in place while every other pairing in the sweep was
 * fixed, because an email footer needs a literal colour, not a token. Now
 * #767676, which measures 4.54:1. Darken further only if it starts failing
 * again; this is the floor, not a target.
 */
function srgbToLinear(channel: number): number {
  const c = channel / 255;
  return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
}

function luminance(hex: string): number {
  const r = Number.parseInt(hex.slice(0, 2), 16);
  const g = Number.parseInt(hex.slice(2, 4), 16);
  const b = Number.parseInt(hex.slice(4, 6), 16);
  return (
    0.2126 * srgbToLinear(r) +
    0.7152 * srgbToLinear(g) +
    0.0722 * srgbToLinear(b)
  );
}

function contrastRatio(fg: string, bg: string): number {
  const a = luminance(fg);
  const b = luminance(bg);
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
}

test("the footer text and its links meet WCAG AA against the card behind them", () => {
  const footer = DEFAULT_TEMPLATE.slice(
    DEFAULT_TEMPLATE.indexOf("Unsubscribe") - 600,
  );
  const greys = [...footer.matchAll(/color:#([0-9a-f]{6})/g)].map(
    (m) => m[1] as string,
  );
  expect(greys.length).toBeGreaterThan(0);
  for (const grey of greys) {
    expect(contrastRatio(grey, "ffffff")).toBeGreaterThanOrEqual(4.5);
  }
});

test("the measurement rejects the old failing grey", () => {
  // The checker has to be able to fail, or a green run proves nothing.
  expect(contrastRatio("999999", "ffffff")).toBeLessThan(4.5);
});
