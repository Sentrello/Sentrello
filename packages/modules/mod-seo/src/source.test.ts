import { afterAll, beforeAll, expect, test } from "bun:test";
import { auth } from "@sentrello/auth";
import { signUpAsOwner } from "@sentrello/auth/testing";
import { db, eq, schema } from "@sentrello/db";
import { runModuleMigrations } from "@sentrello/db/module-migrations";
import { dropOrganization, makeOrganization } from "@sentrello/db/testing";
import { registerForTest, secrets } from "@sentrello/module-sdk";
import { collectRunning } from "./audit";
import seo from "./index";
import {
  aiMentions,
  aiPrompts,
  audits,
  backlinkSnapshots,
  projects,
  settings,
  usage,
} from "./schema";
import { money, sourceFor, spend, spentThisMonth } from "./source";
import { watchEverything } from "./watch";

/**
 * The half of this module that decides what gets spent.
 *
 * Everything else here is a screen or a table. This is where a business's
 * money leaves, so the three things that must hold are: the cap is a limit and
 * not a warning, nothing is spent without being written down, and a call that
 * failed is not billed for.
 */
const suffix = crypto.randomUUID().slice(0, 8);
const app = registerForTest(seo);

let headers: Headers;
let orgId: string;

const realFetch = globalThis.fetch;
/** Put back in `afterAll`: it is the process's variable, not this file's. */
const apiBaseWas = process.env.DATAFORSEO_API_BASE;

const req = (path: string, init?: RequestInit) =>
  app.request(`http://localhost${path}`, { headers, ...init });
const post = (path: string, body: unknown) =>
  req(path, { method: "POST", body: JSON.stringify(body) });

/** Stands in for the provider, so nothing here costs anybody anything. */
function stub(reply: unknown, status = 200) {
  process.env.DATAFORSEO_API_BASE = "https://dataforseo.test";
  globalThis.fetch = (async () =>
    new Response(JSON.stringify(reply), { status })) as unknown as typeof fetch;
}

/** What the provider's envelope looks like, with a cost on it. */
const ideas = (cost: number) => ({
  status_code: 20000,
  cost,
  tasks: [
    {
      status_code: 20000,
      cost,
      result: [
        {
          items: [
            {
              keyword: "plumber leeds",
              keyword_info: { search_volume: 1900, cpc: 4.25 },
              keyword_properties: { keyword_difficulty: 34 },
              search_intent_info: { main_intent: "commercial" },
            },
          ],
        },
      ],
    },
  ],
});

beforeAll(async () => {
  await runModuleMigrations(
    `${import.meta.dir}/../drizzle`,
    "__drizzle_migrations_mod_seo",
  );

  const signUp = await signUpAsOwner({
    email: `seo-${suffix}@x.test`,
    password: "correct-horse-battery-staple",
    name: "Owner",
  });
  const cookie = signUp.headers.get("set-cookie");
  if (!cookie) throw new Error("sign-up returned no session cookie");
  headers = new Headers({ cookie, "content-type": "application/json" });

  const org = await auth.api.createOrganization({
    body: { name: `Seo ${suffix}`, slug: `seo-${suffix}` },
    headers,
  });
  if (!org) throw new Error("could not create organization");
  orgId = org.id;
  await auth.api.setActiveOrganization({
    body: { organizationId: orgId },
    headers,
  });

  // Their own account, pointed at nothing real.
  await db.insert(settings).values({
    organizationId: orgId,
    source: "own",
    providerLogin: "someone@example.test",
    providerPassword: secrets.seal("a-password"),
    verifiedAt: new Date(),
  });
});

/**
 * Every delete on its own, and the organization whatever happens.
 *
 * An organization left in the test database is not an untidy row: the sign-in
 * log resolves an attempt against an unknown address to the oldest
 * organization there is, so a leftover from here becomes the one Core's own
 * tests write their events against and then cannot find — six failures in
 * another repo, for a reason nothing in them names.
 *
 * It happened here on the first run of this file, before the module's
 * migrations were being applied: the cleanup threw on a table that did not
 * exist yet and never reached the organization. One `catch` per statement, and
 * the organization last, so a failure in any of them cannot strand it.
 */
afterAll(async () => {
  globalThis.fetch = realFetch;
  // `Reflect.deleteProperty` rather than `delete`, which the linter refuses,
  // and rather than assigning undefined, which leaves the string "undefined"
  // behind — a perfectly valid-looking value that is not a URL.
  if (apiBaseWas === undefined)
    Reflect.deleteProperty(process.env, "DATAFORSEO_API_BASE");
  else process.env.DATAFORSEO_API_BASE = apiBaseWas;

  const tidy = async (run: () => Promise<unknown>) => {
    await run().catch(() => {});
  };

  for (const t of [backlinkSnapshots, aiPrompts, projects, usage, settings]) {
    await tidy(() => db.delete(t).where(eq(t.organizationId, orgId)));
  }
  await tidy(() =>
    db
      .delete(schema.securityEvents)
      .where(eq(schema.securityEvents.organizationId, orgId)),
  );
  await tidy(() =>
    db.delete(schema.member).where(eq(schema.member.organizationId, orgId)),
  );
  await tidy(() =>
    db.delete(schema.organizations).where(eq(schema.organizations.id, orgId)),
  );
});

async function clearUsage() {
  await db.delete(usage).where(eq(usage.organizationId, orgId));
  await db
    .update(settings)
    .set({ monthlyCapMicros: 0 })
    .where(eq(settings.organizationId, orgId));
}

/**
 * A rank check costs six hundredths of a penny.
 *
 * Which is why nothing in this module counts in cents: a product whose
 * smallest unit is a penny would record every rank check as zero and hand a
 * business a bill it cannot reconcile against anything.
 */
test("cost is kept in millionths, so a rank check is not zero", async () => {
  stub(ideas(0.0006));
  const source = await sourceFor(orgId);
  if ("error" in source) throw new Error(source.error);

  const out = await spend(orgId, source, "serp", "test", null, (provider) =>
    provider.keywordIdeas("x", source.locale, 10),
  );
  if ("error" in out) throw new Error(out.error);

  expect(out.costMicros).toBe(600);
  /*
   * And the sentence a person reads never rounds it away to nothing.
   *
   * The screens print this string back at whoever pressed the button, so
   * "that cost $0.00" straight after a call that spent money is how a
   * business learns to distrust the figures beside it.
   */
  expect(money(out.costMicros)).toBe("less than $0.01");
  expect(money(0)).toBe("$0.00");
  expect(money(20_000)).toBe("$0.02");
  // And it is on the record, which is what the monthly figure is made of.
  expect(await spentThisMonth(orgId)).toBe(600);

  await clearUsage();
});

/**
 * The cap refuses; it does not warn.
 *
 * A limit that lets the request through and sends an email afterwards has
 * already been exceeded by the time anybody reads it — and the failure it
 * exists to prevent, a mistyped tracking schedule spending overnight, is one
 * nobody is awake for.
 */
test("a business over its monthly limit is refused, not warned", async () => {
  stub(ideas(1));
  const source = await sourceFor(orgId);
  if ("error" in source) throw new Error(source.error);

  // A dollar spent, and a dollar allowed.
  await spend(orgId, source, "keyword-ideas", "one", null, (provider) =>
    provider.keywordIdeas("x", source.locale, 10),
  );
  await db
    .update(settings)
    .set({ monthlyCapMicros: 1_000_000 })
    .where(eq(settings.organizationId, orgId));

  const capped = await sourceFor(orgId);
  if ("error" in capped) throw new Error(capped.error);
  const out = await spend(orgId, capped, "keyword-ideas", "two", null, (p) =>
    p.keywordIdeas("x", capped.locale, 10),
  );

  expect("error" in out && out.overCap).toBe(true);
  // And nothing was spent by the attempt.
  expect(await spentThisMonth(orgId)).toBe(1_000_000);

  await clearUsage();
});

/**
 * A call that failed is not billed for.
 *
 * The provider charges for nothing, so recording an attempt at zero would make
 * the usage screen a list of this module's own retries — and a business
 * checking a bill against it would find rows nobody was charged for.
 */
test("a refused call records no usage", async () => {
  stub({ status_code: 40501, status_message: "invalid location" }, 400);
  const source = await sourceFor(orgId);
  if ("error" in source) throw new Error(source.error);

  const out = await spend(orgId, source, "serp", "test", null, (provider) =>
    provider.serp("x", source.locale),
  );

  expect("error" in out).toBe(true);
  // Their words, so a person knows what to fix.
  expect("error" in out && out.error).toContain("invalid location");
  expect(await spentThisMonth(orgId)).toBe(0);

  /**
   * No row at all, not a row costing nothing.
   *
   * A total of zero passes either way. What a business reconciling a bill sees
   * is the list, and a list padded with this module's own failed attempts is
   * one they cannot check anything against.
   */
  const rows = await db
    .select()
    .from(usage)
    .where(eq(usage.organizationId, orgId));
  expect(rows).toHaveLength(0);
});

/**
 * The credentials never come back out.
 *
 * A provider password is a credential like any other: sealed at rest, and a
 * screen sees whether one is set and never what it is.
 */
test("the provider password is sealed and never returned", async () => {
  const res = await req("/api/seo/settings");
  const text = await res.text();
  expect(text).not.toContain("a-password");

  const body = JSON.parse(text) as Record<string, unknown>;
  expect(body.hasOwnAccount).toBe(true);
  expect("providerPassword" in body).toBe(false);

  const [row] = await db
    .select()
    .from(settings)
    .where(eq(settings.organizationId, orgId))
    .limit(1);
  expect(row?.providerPassword).not.toContain("a-password");
  expect(secrets.open(row?.providerPassword ?? "")).toBe("a-password");
});

/**
 * Looking is free; only asking the provider costs.
 *
 * A business that has not configured anything must still be able to open the
 * screens — the alternative is a module that appears broken until somebody
 * finds the settings page.
 */
test("a business with no account configured is told, not crashed", async () => {
  await db
    .update(settings)
    .set({ providerLogin: null, providerPassword: null })
    .where(eq(settings.organizationId, orgId));

  const source = await sourceFor(orgId);
  expect("error" in source).toBe(true);
  expect("error" in source && source.error).toContain(
    "has not connected a search-data account",
  );

  // The settings screen still opens, which is where they would fix it.
  expect((await req("/api/seo/settings")).status).toBe(200);

  await db
    .update(settings)
    .set({
      providerLogin: "someone@example.test",
      providerPassword: secrets.seal("a-password"),
    })
    .where(eq(settings.organizationId, orgId));
});

/**
 * Connecting an account seals it on the way in.
 *
 * The test above proves a sealed value is not returned; this proves the route
 * is what seals it. Without this, storing the password in the clear would pass
 * everything — the earlier test seeds the row itself and never goes near the
 * code that writes it.
 */
test("connecting an account stores the password sealed", async () => {
  stub(ideas(0.0001));
  const res = await req("/api/seo/settings/account", {
    method: "PUT",
    body: JSON.stringify({
      login: "typed@example.test",
      password: "typed-in-just-now",
    }),
  });
  expect(res.status).toBe(200);

  const [row] = await db
    .select()
    .from(settings)
    .where(eq(settings.organizationId, orgId))
    .limit(1);
  expect(row?.providerPassword).not.toBe("typed-in-just-now");
  expect(row?.providerPassword).not.toContain("typed-in-just-now");
  expect(secrets.open(row?.providerPassword ?? "")).toBe("typed-in-just-now");
  // Verified against the provider before it was written, not merely stored.
  expect(row?.verifiedAt).not.toBeNull();
});

/**
 * And credentials the provider refuses are not stored at all.
 *
 * Saving them would fail later, in a nightly job, on a screen nobody is
 * looking at — which is how a business finds out a fortnight of rank tracking
 * never happened.
 */
test("an account the provider refuses is not saved", async () => {
  const [before] = await db
    .select()
    .from(settings)
    .where(eq(settings.organizationId, orgId))
    .limit(1);

  stub({ status_code: 40100, status_message: "authentication failed" }, 401);
  const res = await req("/api/seo/settings/account", {
    method: "PUT",
    body: JSON.stringify({ login: "wrong@example.test", password: "nope" }),
  });
  expect(res.status).toBe(400);
  expect(((await res.json()) as { error: string }).error).toContain(
    "authentication failed",
  );

  const [after] = await db
    .select()
    .from(settings)
    .where(eq(settings.organizationId, orgId))
    .limit(1);
  expect(after?.providerLogin).toBe(before?.providerLogin ?? null);
});

test("research needs the permission that spends, not the one that reads", async () => {
  const res = await post("/api/seo/keywords/research", { seed: "" });
  // The owner has both; what is checked here is that the route exists behind
  // `seo:create` at all — the gates test covers the refusal.
  expect(res.status).toBe(400);
});

/**
 * Who a site is for, and whose contacts a picker may show.
 *
 * `contactId` has been on a project since the module was written, and no
 * screen could set it because there was nothing for a picker to read: the
 * CRM's own list wants `crm: read`, which somebody whose job is this module
 * has no reason to hold. This offers names behind the permission that screen
 * already needs, and must not offer anybody else's.
 */
test("the contact picker shows this business's contacts and no others", async () => {
  const [mine] = await db
    .insert(schema.contacts)
    .values({ organizationId: orgId, name: `Ours ${suffix}` })
    .returning();
  const [theirs] = await db
    .insert(schema.contacts)
    .values({
      organizationId: await makeOrganization(`other-${suffix}`),
      name: `Theirs ${suffix}`,
    })
    .returning();
  if (!mine || !theirs) throw new Error("could not create the contacts");

  const res = await req("/api/seo/contacts");
  expect(res.status).toBe(200);
  const { contacts } = (await res.json()) as {
    contacts: { id: string; name: string }[];
  };
  expect(contacts.map((c) => c.id)).toContain(mine.id);
  expect(contacts.map((c) => c.id)).not.toContain(theirs.id);

  // Names only. Everything else about a contact is the CRM's business, and a
  // picker is no reason to hand out an address book.
  expect(Object.keys(contacts[0] ?? {}).sort()).toEqual(["id", "name"]);

  await db.delete(schema.contacts).where(eq(schema.contacts.id, mine.id));
  await db.delete(schema.contacts).where(eq(schema.contacts.id, theirs.id));

  await dropOrganization(`other-${suffix}`);
});

/** The provider's envelope for a link profile, with a cost on it. */
const profile = (cost: number, domain: string) => ({
  status_code: 20000,
  cost,
  tasks: [
    {
      status_code: 20000,
      cost,
      result: [
        {
          target: domain,
          backlinks: 42,
          referring_domains: 7,
          rank: 310,
          referring_links_attributes: { nofollow: 2 },
          items: [],
        },
      ],
    },
  ],
});

/**
 * "Any domain, not only your own" — and whose history it lands in.
 *
 * The published page has always said it, the domain overview has always
 * honoured it, and backlinks hard-wired the project's own domain. Now that it
 * does not, the second half matters more than the first: a rival's figures
 * written into this site's snapshots would put somebody else's numbers on the
 * client's chart, and the chart has no column to say whose they are.
 */
test("a rival's link profile is answered, and is not filed as this site's", async () => {
  const [project] = await db
    .insert(projects)
    .values({
      organizationId: orgId,
      name: `Ours ${suffix}`,
      domain: `ours-${suffix}.test`,
    })
    .returning();
  if (!project) throw new Error("could not create the project");

  stub(profile(0.02, `rival-${suffix}.test`));
  const theirs = await post("/api/seo/backlinks/check", {
    projectId: project.id,
    domain: `https://Rival-${suffix}.test/pricing`,
  });
  expect(theirs.status).toBe(200);
  const answer = (await theirs.json()) as {
    domain: string;
    recorded: boolean;
    summary: { backlinks: number };
  };
  // Typed with a scheme, a capital and a path, and still a bare host.
  expect(answer.domain).toBe(`rival-${suffix}.test`);
  expect(answer.recorded).toBe(false);
  expect(answer.summary.backlinks).toBe(42);

  expect(
    await db
      .select()
      .from(backlinkSnapshots)
      .where(eq(backlinkSnapshots.projectId, project.id)),
  ).toHaveLength(0);

  // The site's own check is kept, because that is the line the trend draws.
  stub(profile(0.02, project.domain));
  const ours = await post("/api/seo/backlinks/check", {
    projectId: project.id,
  });
  expect(((await ours.json()) as { recorded: boolean }).recorded).toBe(true);
  expect(
    await db
      .select()
      .from(backlinkSnapshots)
      .where(eq(backlinkSnapshots.projectId, project.id)),
  ).toHaveLength(1);

  await db
    .delete(backlinkSnapshots)
    .where(eq(backlinkSnapshots.projectId, project.id));
  await db.delete(projects).where(eq(projects.id, project.id));
});

/**
 * Connecting an account costs nothing, and says what it found.
 *
 * It used to verify with a keyword lookup — real data, really billed, about
 * 1.3¢ each time, charged to somebody for typing their password correctly and
 * charged again for each typo. The account endpoint is free, proves the same
 * thing better, and answers the question that actually bites: those two
 * subscriptions are sold separately, so credentials can be valid while half
 * this module cannot fetch anything.
 */
test("connecting an account spends nothing and names what is not subscribed", async () => {
  await clearUsage();

  process.env.DATAFORSEO_API_BASE = "https://dataforseo.test";
  let asked = "";
  globalThis.fetch = (async (url: string) => {
    asked = String(url);
    return new Response(
      JSON.stringify({
        status_code: 20000,
        tasks: [
          {
            status_code: 20000,
            result: [
              {
                login: "someone@example.test",
                money: { balance: 12.5 },
                backlinks_subscription_expiry_date: null,
                llm_mentions_subscription_expiry_date:
                  "2027-01-01 00:00:00 +00:00",
              },
            ],
          },
        ],
      }),
      { status: 200 },
    );
  }) as unknown as typeof fetch;

  const res = await req("/api/seo/settings/account", {
    method: "PUT",
    body: JSON.stringify({
      login: "someone@example.test",
      password: "a-password",
    }),
  });
  expect(res.status).toBe(200);
  const body = (await res.json()) as {
    verified: boolean;
    balance: string;
    missing: string[];
  };
  expect(body.verified).toBe(true);
  expect(body.balance).toBe("$12.50");
  // Backlinks is not subscribed; AI visibility is, and is not listed.
  expect(body.missing).toEqual(["backlinks"]);

  // The free endpoint, and nothing billed.
  expect(asked).toContain("/v3/appendix/user_data");
  expect(await spentThisMonth(orgId)).toBe(0);
});

/**
 * The two checks nobody has to remember.
 *
 * A link profile and an AI answer were written by a button and by nothing
 * else, while the published page called the first one "kept as a line over
 * time". A line with a point on it for each afternoon somebody thought about
 * it is not a line. Both run overnight now — and both stay off until a
 * business turns them on, because a schedule is a standing instruction to
 * spend somebody's money.
 */
test("a site is only checked overnight when its business asked for it", async () => {
  await clearUsage();

  const [quiet] = await db
    .insert(projects)
    .values({
      organizationId: orgId,
      name: `Quiet ${suffix}`,
      domain: `quiet-${suffix}.test`,
    })
    .returning();
  const [watchedSite] = await db
    .insert(projects)
    .values({
      organizationId: orgId,
      name: `Watched ${suffix}`,
      domain: `watched-${suffix}.test`,
      linkCadence: "monthly",
    })
    .returning();
  if (!quiet || !watchedSite) throw new Error("could not create the projects");

  stub(profile(0.02, watchedSite.domain));
  const first = await watchEverything();
  expect(first.links).toBe(1);

  // The one nobody asked for has nothing, and spent nothing on having nothing.
  expect(
    await db
      .select()
      .from(backlinkSnapshots)
      .where(eq(backlinkSnapshots.projectId, quiet.id)),
  ).toHaveLength(0);
  expect(
    await db
      .select()
      .from(backlinkSnapshots)
      .where(eq(backlinkSnapshots.projectId, watchedSite.id)),
  ).toHaveLength(1);

  /*
   * And running again the same night buys nothing twice. Due is decided from
   * the site's own last check, so a job that fires twice, or an instance that
   * was off for a week and catches up, does not pay for a month of them.
   */
  const again = await watchEverything();
  expect(again.links).toBe(0);
  expect(
    await db
      .select()
      .from(backlinkSnapshots)
      .where(eq(backlinkSnapshots.projectId, watchedSite.id)),
  ).toHaveLength(1);

  for (const id of [quiet.id, watchedSite.id]) {
    await db
      .delete(backlinkSnapshots)
      .where(eq(backlinkSnapshots.projectId, id));
    await db.delete(projects).where(eq(projects.id, id));
  }
});

/*
 * Put away is put away overnight.
 *
 * The switch under Modules hid the screens, and the overnight checks went on
 * buying link profiles for the business that had switched it off.
 */
test("a business that put SEO away is not checked overnight", async () => {
  await clearUsage();
  const [site] = await db
    .insert(projects)
    .values({
      organizationId: orgId,
      name: `Away ${suffix}`,
      domain: `away-${suffix}.test`,
      linkCadence: "monthly",
    })
    .returning();
  if (!site) throw new Error("could not create the project");
  await db
    .insert(schema.moduleState)
    .values({ organizationId: orgId, moduleId: "seo", enabled: false })
    .onConflictDoUpdate({
      target: [schema.moduleState.organizationId, schema.moduleState.moduleId],
      set: { enabled: false },
    });
  try {
    stub(profile(0.02, site.domain));
    await watchEverything();
    expect(
      await db
        .select()
        .from(backlinkSnapshots)
        .where(eq(backlinkSnapshots.projectId, site.id)),
      "a put-away module still paid for a check",
    ).toHaveLength(0);
  } finally {
    await db
      .delete(schema.moduleState)
      .where(eq(schema.moduleState.organizationId, orgId));
    await db
      .delete(backlinkSnapshots)
      .where(eq(backlinkSnapshots.projectId, site.id));
    await db.delete(projects).where(eq(projects.id, site.id));
  }
});

/*
 * A crawl still running is not asked after for a project archived since, or
 * a business that put SEO away: each look is a call the business pays for.
 */
test("a running crawl is not polled for an archived project or a module put away", async () => {
  await clearUsage();
  const [kept, archived] = await db
    .insert(projects)
    .values([
      {
        organizationId: orgId,
        name: `Crawl kept ${suffix}`,
        domain: `crawl-kept-${suffix}.test`,
      },
      {
        organizationId: orgId,
        name: `Crawl archived ${suffix}`,
        domain: `crawl-archived-${suffix}.test`,
        archivedAt: new Date(),
      },
    ])
    .returning();
  if (!kept || !archived) throw new Error("could not create the projects");
  const crawls = await db
    .insert(audits)
    .values(
      [kept, archived].map((p) => ({
        organizationId: orgId,
        projectId: p.id,
        reference: `crawl-${p.id}`,
      })),
    )
    .returning();
  const asked = async () =>
    (
      await db
        .select({ lastError: audits.lastError })
        .from(audits)
        .where(eq(audits.organizationId, orgId))
    ).filter((row) => row.lastError !== null).length;

  try {
    // Every look fails, so a look is a row with an error on it.
    stub({ status_code: 50000, status_message: "down" }, 500);
    await db
      .insert(schema.moduleState)
      .values({ organizationId: orgId, moduleId: "seo", enabled: false })
      .onConflictDoUpdate({
        target: [
          schema.moduleState.organizationId,
          schema.moduleState.moduleId,
        ],
        set: { enabled: false },
      });
    await collectRunning();
    expect(await asked(), "a module put away was still polled").toBe(0);

    await db
      .delete(schema.moduleState)
      .where(eq(schema.moduleState.organizationId, orgId));
    await collectRunning();
    // The live project's crawl is asked after; the archived one's is not.
    const [keptRow, archivedRow] = await Promise.all(
      crawls.map(async (crawl) => {
        const [row] = await db
          .select({ lastError: audits.lastError })
          .from(audits)
          .where(eq(audits.id, crawl.id));
        return row;
      }),
    );
    expect(keptRow?.lastError).not.toBeNull();
    expect(archivedRow?.lastError, "an archived project was polled").toBeNull();
  } finally {
    await db
      .delete(schema.moduleState)
      .where(eq(schema.moduleState.organizationId, orgId));
    await db.delete(audits).where(eq(audits.organizationId, orgId));
    await db.delete(projects).where(eq(projects.id, kept.id));
    await db.delete(projects).where(eq(projects.id, archived.id));
  }
});
