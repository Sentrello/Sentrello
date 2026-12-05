import { GlobalRegistrator } from "@happy-dom/global-registrator";

GlobalRegistrator.register({ url: "http://localhost/" });
(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

import { afterAll, afterEach, expect, test } from "bun:test";
import { act } from "react";
import { type } from "../../apps/web/src/lib/typing";
import {
  button,
  choose,
  draw,
  field,
  installRuntime,
  press,
  Refusal,
  serve,
  settle,
} from "./module-screen";

installRuntime();
await import("../modules/mod-seo/ui/src/index");

// After a beat: on a slow machine, work React scheduled before the last
// unmount still runs here, and it reads `window`.
afterAll(async () => {
  await new Promise((done) => setTimeout(done, 50));
  GlobalRegistrator.unregister();
});

/**
 * The search module: the sites a business wants found for, the words they
 * rank on, what a crawl found, who links to them, and what all of it cost.
 *
 * Nearly every button here buys data from a provider, so the thing worth
 * reading back is what each one asks before it spends and what it sends
 * when it does.
 */
let server = serve({});
afterEach(() => server.restore());

function site(over: Record<string, unknown> = {}) {
  return {
    id: "p1",
    name: "Harbour Plumbing",
    domain: "harbourplumbing.test",
    location: "United Kingdom",
    language: "en",
    device: "mobile",
    linkCadence: "off",
    aiCadence: "off",
    keywords: 12,
    tracked: 4,
    averagePosition: 7.25,
    topThree: 1,
    topTen: 3,
    ...over,
  };
}

const settings = {
  hasOwnAccount: false,
  ownAccountLogin: null,
  verifiedAt: null,
  defaultLocation: "United States",
  defaultLanguage: "en",
  monthlyCapMicros: 0,
  hasAgentKey: false,
  agentKeyIssuedAt: null,
  agentMaySpend: false,
  spentThisMonth: "$3.40",
  byOperation: [{ operation: "serp", costMicros: 2_000_000, calls: 4 }],
  ownAccount: null,
};

function routes(projects: unknown[] = [site()]) {
  return {
    "/api/seo/projects": { projects },
    "/api/seo/settings": settings,
    "/api/profile/columns": { columns: {} },
  };
}

/** The last button with these words: a confirm repeats its trigger's. */
async function confirm(label: string) {
  const all = [...document.body.querySelectorAll("button")].filter(
    (b) => b.textContent?.trim() === label,
  );
  await act(async () => all.at(-1)?.click());
  await settle();
}

test("every screen but the overview sends somebody with no site to it", async () => {
  server = serve(routes([]));
  for (const id of [
    "seo-keywords",
    "seo-audit",
    "seo-visibility",
    "seo-reports",
  ]) {
    const screen = await draw(id);
    expect(screen.text()).toContain("Nothing to measure yet");
    expect(button("Go to the overview", screen.node)).toBeDefined();
    screen.stop();
  }
  const overview = await draw("seo");
  expect(overview.text()).toContain("No sites yet");
  overview.stop();
});

test("the overview lists each site with its market and positions", async () => {
  server = serve(
    routes([
      site(),
      site({
        id: "p2",
        name: "Acme",
        domain: "acme.test",
        location: null,
        language: null,
        device: "desktop",
        averagePosition: null,
      }),
    ]),
  );
  const screen = await draw("seo-overview");
  const text = screen.text();
  expect(text).toContain("harbourplumbing.test · United Kingdom · en · mobile");
  expect(text).toContain("4 of 12");
  expect(text).toContain("7.3");
  expect(text).toContain("How Harbour Plumbing is doing overall");
  // Two sites, so there is a picker.
  expect(field<HTMLSelectElement>("Site", screen.node).value).toBe("p1");
  screen.stop();
});

test("a new site is added with who it is for and where it is measured", async () => {
  server = serve({
    ...routes(),
    "/api/seo/contacts": {
      contacts: [{ id: "c1", name: "Harbour Plumbing Ltd" }],
      more: false,
    },
    "POST /api/seo/projects": {},
  });
  const screen = await draw("seo");
  await press("Add a site", screen.node);
  expect(button("Add it", screen.node)?.disabled).toBe(true);
  type(field("Website", screen.node), "newsite.test");
  type(field("Called", screen.node), "New Site");
  choose(field<HTMLSelectElement>("Who it is for", screen.node), "c1");
  type(field("Where", screen.node), "Canada");
  choose(field<HTMLSelectElement>("On", screen.node), "mobile");
  choose(field<HTMLSelectElement>("Links to the site", screen.node), "monthly");
  await press("Add it", screen.node);
  const made = server.calls.find((c) => c.method === "POST");
  expect(JSON.parse(made?.body ?? "{}")).toEqual({
    name: "New Site",
    domain: "newsite.test",
    contactId: "c1",
    location: "Canada",
    language: "",
    device: "mobile",
    linkCadence: "monthly",
    aiCadence: "off",
  });
  screen.stop();
});

test("editing a site keeps its address and archiving puts it away", async () => {
  server = serve({ ...routes(), "PUT /api/seo/projects/p1": {} });
  const screen = await draw("seo");
  await press("edit", screen.node);
  expect(field("Website", screen.node).disabled).toBe(true);
  type(field("Called", screen.node), "Harbour Plumbing & Heating");
  await press("Save it", screen.node);
  const saved = server.calls.find((c) => c.method === "PUT");
  expect(JSON.parse(saved?.body ?? "{}")).toMatchObject({
    name: "Harbour Plumbing & Heating",
    device: "mobile",
  });
  await press("archive", screen.node);
  expect(server.calls.at(-2)?.body).toBe(JSON.stringify({ archived: true }));
  screen.stop();
});

test("a paid lookup says what it costs before it is made, and what it cost after", async () => {
  server = serve({
    ...routes(),
    "POST /api/seo/overview": {
      domain: "rival.test",
      overview: { organicKeywords: 340, organicTrafficEstimate: 1210.6 },
      cost: "$0.02",
    },
    "POST /api/seo/competitors": {
      domain: "rival.test",
      competitors: [
        {
          domain: "other.test",
          sharedKeywords: 55,
          organicTrafficEstimate: null,
        },
      ],
      cost: "$0.05",
    },
  });
  const screen = await draw("seo");
  const box = screen.node.querySelector<HTMLInputElement>(
    '[aria-label="Which site to look up"]',
  );
  if (!box) throw new Error("no lookup box");
  type(box, "rival.test");
  await press("Estimate traffic", screen.node);
  expect(document.body.textContent).toContain("Look up rival.test?");
  // Serp has cost $0.50 a call this month; nothing has been looked up yet.
  expect(document.body.textContent).toContain(
    "Nothing of this kind has been bought",
  );
  await press("Look it up");
  expect(
    JSON.parse(
      server.calls.find((c) => c.path === "/api/seo/overview")?.body ?? "{}",
    ),
  ).toEqual({
    projectId: "p1",
    domain: "rival.test",
  });
  expect(screen.text()).toContain("340");
  expect(screen.text()).toContain("1211");
  expect(screen.text()).toContain("That cost $0.02.");

  choose(
    screen.node.querySelector<HTMLSelectElement>(
      '[aria-label="How many rivals to fetch"]',
    ) as HTMLSelectElement,
    "50",
  );
  await press("Who else ranks", screen.node);
  expect(document.body.textContent).toContain("the top 50 sites");
  await press("Find them");
  expect(
    JSON.parse(
      server.calls.find((c) => c.path === "/api/seo/competitors")?.body ?? "{}",
    ),
  ).toEqual({
    projectId: "p1",
    limit: 50,
    domain: "rival.test",
  });
  expect(screen.text()).toContain("other.test");
  expect(screen.text()).toContain("That cost $0.05.");
  screen.stop();
});

const keyword = {
  id: "k1",
  keyword: "emergency plumber",
  tracked: true,
  cadence: "weekly",
  volume: 880,
  difficulty: 41,
  intent: "commercial",
  tag: "services",
  position: 4,
  previousPosition: 7,
  movement: 3,
  url: "https://harbourplumbing.test/emergency",
  checkedAt: "2026-11-30T00:00:00.000Z",
};

function keywordRoutes(extra: Record<string, unknown> = {}) {
  return {
    ...routes(),
    "/api/seo/keywords": {
      keywords: [
        keyword,
        {
          ...keyword,
          id: "k2",
          keyword: "boiler repair",
          tracked: false,
          movement: -2,
          position: null,
          url: null,
          checkedAt: null,
          tag: null,
        },
      ],
      total: 2,
    },
    "/api/seo/rankings": {
      rankings: [
        {
          keywordId: "k1",
          keyword: "emergency plumber",
          checkedAt: "2026-11-01T00:00:00.000Z",
          position: 7,
        },
        {
          keywordId: "k1",
          keyword: "emergency plumber",
          checkedAt: "2026-11-30T00:00:00.000Z",
          position: 4,
        },
      ],
    },
    "PUT /api/seo/keywords/k1": {},
    "PUT /api/seo/keywords/k2": {},
    "DELETE /api/seo/keywords/k1": {},
    ...extra,
  };
}

test("saved keywords show where each ranks and how far it moved", async () => {
  server = serve(keywordRoutes());
  const screen = await draw("seo-keywords");
  // The saved list and the chart wait for the site list.
  await settle();
  const text = screen.text();
  expect(text).toContain("emergency plumber");
  expect(text).toContain("https://harbourplumbing.test/emergency");
  expect(text).toContain("+3");
  expect(text).toContain("-2");
  expect(text).toContain("not tracked");
  expect(text).toContain("not yet");
  expect(text).toContain("Where it has ranked");
  expect(text).toContain("1 keyword, best at the top");
  screen.stop();
});

test("a keyword's tracking, rhythm and filing are each one request", async () => {
  server = serve(keywordRoutes());
  const screen = await draw("seo-keywords");
  // The saved list and the chart wait for the site list.
  await settle();
  await press("track it", screen.node);
  expect(
    server.calls.find((c) => c.path === "/api/seo/keywords/k2")?.body,
  ).toBe(JSON.stringify({ tracked: true }));
  choose(
    screen.node.querySelector<HTMLSelectElement>(
      '[aria-label="How often “emergency plumber” is checked"]',
    ) as HTMLSelectElement,
    "daily",
  );
  await settle();
  expect(
    server.calls.some((c) => c.body === JSON.stringify({ cadence: "daily" })),
  ).toBe(true);

  const tag = screen.node.querySelector<HTMLInputElement>(
    '[aria-label="What “emergency plumber” is filed under"]',
  );
  if (!tag) throw new Error("no tag box");
  tag.value = "emergencies";
  act(() => {
    tag.dispatchEvent(new FocusEvent("focusout", { bubbles: true }));
  });
  await settle();
  expect(
    server.calls.some((c) => c.body === JSON.stringify({ tag: "emergencies" })),
  ).toBe(true);

  await press("remove", screen.node);
  expect(document.body.textContent).toContain('Remove "emergency plumber"?');
  await press("Remove it");
  expect(server.calls).toContainEqual(
    expect.objectContaining({ method: "DELETE", path: "/api/seo/keywords/k1" }),
  );
  screen.stop();
});

test("ideas are found for a phrase, priced first, and tracked one by one", async () => {
  server = serve(
    keywordRoutes({
      "POST /api/seo/keywords/research": {
        ideas: [
          {
            keyword: "plumber near me",
            volume: 2400,
            difficulty: null,
            intent: null,
          },
        ],
        cost: "$0.08",
      },
      "POST /api/seo/keywords": {},
      "POST /api/seo/rankings/check": { checked: 4, cost: "$0.12" },
      "POST /api/seo/keywords/cluster": {
        clusters: [
          {
            label: "emergency",
            keywords: ["emergency plumber", "plumber tonight"],
            volume: 1200,
          },
        ],
        unchecked: 2,
      },
    }),
  );
  const screen = await draw("seo-keywords");
  // The saved list and the chart wait for the site list.
  await settle();
  type(field("What could this site rank for?", screen.node), "plumber");
  choose(
    screen.node.querySelector<HTMLSelectElement>(
      '[aria-label="How many ideas to fetch"]',
    ) as HTMLSelectElement,
    "50",
  );
  await press("Find ideas", screen.node);
  expect(document.body.textContent).toContain("Find 50 ideas from “plumber”?");
  // Positions have averaged $0.50 a call; ideas have never been bought.
  await press("Find 50 ideas");
  expect(
    JSON.parse(
      server.calls.find((c) => c.path === "/api/seo/keywords/research")?.body ??
        "{}",
    ),
  ).toEqual({
    seed: "plumber",
    projectId: "p1",
    limit: 50,
  });
  expect(screen.text()).toContain("plumber near me");
  expect(screen.text()).toContain("that cost $0.08");
  const track = [...screen.node.querySelectorAll("button")].filter(
    (b) => b.textContent?.trim() === "track it",
  );
  await act(async () => track[0]?.click());
  await settle();
  expect(
    JSON.parse(
      server.calls.find(
        (c) => c.method === "POST" && c.path === "/api/seo/keywords",
      )?.body ?? "{}",
    ),
  ).toEqual({
    projectId: "p1",
    keywords: [
      {
        keyword: "plumber near me",
        volume: 2400,
        difficulty: null,
        intent: null,
      },
    ],
    tracked: true,
  });

  await press("Check positions now", screen.node);
  expect(document.body.textContent).toContain("Check 4 positions now?");
  expect(document.body.textContent).toContain("averaged $0.50 each");
  await press("Check 4 positions");
  expect(screen.text()).toContain("4 checked, $0.12");

  choose(
    screen.node.querySelector<HTMLSelectElement>(
      '[aria-label="How alike the phrases must be"]',
    ) as HTMLSelectElement,
    "5",
  );
  await press("Group into pages", screen.node);
  expect(
    server.calls.find((c) => c.path === "/api/seo/keywords/cluster")?.body,
  ).toBe(JSON.stringify({ projectId: "p1", threshold: 5 }));
  expect(screen.text()).toContain("1,200 searches a month");
  expect(screen.text()).toContain("2 could not be grouped");
  screen.stop();
});

test("a crawl is priced, started, and what it found reads in words", async () => {
  server = serve({
    ...routes(),
    "/api/seo/audits": {
      audits: [
        {
          id: "a1",
          startedAt: "2026-11-20T00:00:00.000Z",
          finishedAt: "2026-11-20T00:10:00.000Z",
          crawledPages: 148,
          errors: 3,
          warnings: 9,
          notices: 21,
          lastError: null,
        },
        {
          id: "a2",
          startedAt: "2026-12-04T00:00:00.000Z",
          finishedAt: null,
          crawledPages: 0,
          errors: 0,
          warnings: 0,
          notices: 0,
          lastError: "The site refused the crawler",
        },
      ],
    },
    "/api/seo/audits/a1": {
      issues: [
        {
          code: "no_title",
          severity: "error",
          pages: ["https://harbourplumbing.test/a"],
        },
        {
          code: "made_up_code",
          severity: "notice",
          pages: Array.from(
            { length: 101 },
            (_, i) => `https://harbourplumbing.test/p${i}`,
          ),
        },
      ],
    },
    "POST /api/seo/audits": { cost: "$0.30" },
  });
  const screen = await draw("seo-audit");
  expect(screen.text()).toContain("148");
  expect(screen.text()).toContain("still running");
  expect(screen.text()).toContain("The site refused the crawler");
  const open = [...screen.node.querySelectorAll("button")].filter(
    (b) => b.textContent?.trim() === "what it found",
  );
  await act(async () => open[0]?.click());
  await settle();
  expect(screen.text()).toContain("No title");
  expect(screen.text()).toContain("1 page");
  expect(screen.text()).toContain("made_up_code");
  expect(screen.text()).toContain("and 1 more");

  await press("Crawl the site", screen.node);
  expect(document.body.textContent).toContain("Crawl harbourplumbing.test?");
  await press("Crawl it");
  expect(server.calls.find((c) => c.method === "POST")?.body).toBe(
    JSON.stringify({ projectId: "p1", maxPages: 200 }),
  );
  expect(screen.text()).toContain("Starting it cost $0.30.");
  screen.stop();
});

test("an uncrawled site says what a crawl is for", async () => {
  server = serve({ ...routes(), "/api/seo/audits": { audits: [] } });
  const screen = await draw("seo-audit");
  expect(screen.text()).toContain("Not crawled yet");
  screen.stop();
});

test("links show the change since the last check, and a rival's are not kept", async () => {
  server = serve({
    ...routes(),
    "/api/seo/backlinks": {
      history: [
        {
          id: "b2",
          takenAt: "2026-12-01T00:00:00.000Z",
          backlinks: 130,
          referringDomains: 40,
          domainRank: 22,
          followedShareBp: 6150,
        },
        {
          id: "b1",
          takenAt: "2026-11-01T00:00:00.000Z",
          backlinks: 120,
          referringDomains: 42,
          domainRank: null,
          followedShareBp: null,
        },
      ],
    },
    "/api/seo/ai-prompts": { prompts: [] },
    "POST /api/seo/backlinks/check": {
      domain: "rival.test",
      recorded: false,
      summary: {
        backlinks: 5,
        referringDomains: 2,
        domainRank: 10,
        followedShare: 0.5,
      },
      links: [
        {
          fromUrl: "https://news.test/a",
          toUrl: "https://rival.test/",
          anchor: null,
          followed: false,
          firstSeen: null,
          domainRank: null,
        },
      ],
      cost: "$0.04",
    },
  });
  const screen = await draw("seo-visibility");
  const text = screen.text();
  expect(text).toContain("+10 since the check before");
  expect(text).toContain("-2 since the check before");
  expect(text).toContain("61.5%");
  expect(text).toContain("The last 2 checks");

  const whose = screen.node.querySelector<HTMLInputElement>(
    '[aria-label="Whose links to check"]',
  );
  if (!whose) throw new Error("no address box");
  type(whose, "rival.test");
  await press("Check now", screen.node);
  expect(document.body.textContent).toContain(
    "Somebody else's profile is answered but not kept",
  );
  await confirm("Check now");
  expect(
    JSON.parse(
      server.calls.find((c) => c.path === "/api/seo/backlinks/check")?.body ??
        "{}",
    ),
  ).toEqual({
    projectId: "p1",
    limit: 100,
    domain: "rival.test",
  });
  expect(screen.text()).toContain("— answered, not kept");
  expect(screen.text()).toContain("https://news.test/a");
  expect(screen.text()).toContain("That cost $0.04.");
  screen.stop();
});

test("a question is watched, and each model's newest answer is shown", async () => {
  server = serve({
    ...routes(),
    "/api/seo/backlinks": { history: [] },
    "/api/seo/ai-prompts": {
      prompts: [
        {
          id: "q1",
          prompt: "best plumber in Leeds?",
          brand: null,
          mentions: [
            {
              id: "m2",
              model: "model-a",
              mentioned: true,
              position: 2,
              citations: ["https://harbourplumbing.test/"],
              answer: "Harbour Plumbing is well rated.",
              checkedAt: "2026-12-02T00:00:00.000Z",
            },
            {
              id: "m1",
              model: "model-a",
              mentioned: false,
              position: null,
              citations: null,
              answer: "An older answer.",
              checkedAt: "2026-11-02T00:00:00.000Z",
            },
            {
              id: "m3",
              model: "model-b",
              mentioned: false,
              position: null,
              citations: null,
              answer: null,
              checkedAt: "2026-12-02T00:00:00.000Z",
            },
          ],
        },
        {
          id: "q2",
          prompt: "who fixes boilers fast?",
          brand: "Harbour",
          mentions: [],
        },
      ],
    },
    "POST /api/seo/ai-prompts": {},
    "POST /api/seo/ai-prompts/check": { cost: "$0.40" },
  });
  const screen = await draw("seo-visibility");
  const text = screen.text();
  expect(text).toContain("Not checked yet.");
  expect(text).toContain("looking for Harbour Plumbing");
  expect(text).toContain("looking for Harbour");
  expect(text).toContain("mentioned you");
  expect(text).toContain("did not mention you");
  expect(text).toContain("The model returned no text.");
  // Only the newest answer per model.
  expect(text).not.toContain("An older answer.");
  expect(text).toContain("Not asked yet.");

  expect(button("Watch it", screen.node)?.disabled).toBe(true);
  type(
    field("A question somebody would ask", screen.node),
    "emergency plumber open now?",
  );
  await press("Watch it", screen.node);
  expect(
    JSON.parse(
      server.calls.find(
        (c) => c.path === "/api/seo/ai-prompts" && c.method === "POST",
      )?.body ?? "{}",
    ),
  ).toEqual({
    projectId: "p1",
    prompt: "emergency plumber open now?",
  });

  choose(
    screen.node.querySelector<HTMLSelectElement>(
      '[aria-label="Which assistants to ask"]',
    ) as HTMLSelectElement,
    "gpt-4o-mini,gpt-4o",
  );
  await press("Ask now", screen.node);
  // Two questions to two models is four answers.
  expect(document.body.textContent).toContain("Ask 4 questions?");
  await press("Ask for 4 answers");
  expect(
    JSON.parse(
      server.calls.find((c) => c.path === "/api/seo/ai-prompts/check")?.body ??
        "{}",
    ).models,
  ).toHaveLength(2);
  expect(screen.text()).toContain("That cost $0.40.");
  screen.stop();
});

test("reports are made, shared, copied and deleted", async () => {
  server = serve({
    ...routes(),
    "/api/seo/reports": {
      reports: [
        {
          id: "r1",
          title: "November",
          fromDate: "2026-11-01T00:00:00.000Z",
          toDate: "2026-11-30T00:00:00.000Z",
          createdAt: "2026-12-01T00:00:00.000Z",
          shared: true,
          shareToken: "tok",
        },
        {
          id: "r2",
          title: "October",
          fromDate: "2026-10-01T00:00:00.000Z",
          toDate: "2026-10-31T00:00:00.000Z",
          createdAt: "2026-11-01T00:00:00.000Z",
          shared: false,
          shareToken: null,
        },
      ],
    },
    "POST /api/seo/reports": {},
    "POST /api/seo/reports/r2/share": {},
    "DELETE /api/seo/reports/r1": {},
  });
  const screen = await draw("seo-reports");
  // Asked once the first answer is in.
  await settle();
  expect(screen.text()).toContain("not shared");
  await press("copy the link", screen.node);
  expect(screen.text()).toContain("copied");
  await press("share it", screen.node);
  expect(
    server.calls.find((c) => c.path === "/api/seo/reports/r2/share")?.body,
  ).toBe(JSON.stringify({ shared: true }));
  await press("Report on the last month", screen.node);
  expect(
    server.calls.find(
      (c) => c.path === "/api/seo/reports" && c.method === "POST",
    )?.body,
  ).toBe(JSON.stringify({ projectId: "p1" }));
  const del = [...screen.node.querySelectorAll("button")].filter(
    (b) => b.textContent?.trim() === "delete",
  );
  await act(async () => del[0]?.click());
  expect(document.body.textContent).toContain('Delete "November"?');
  await press("Delete it");
  expect(server.calls).toContainEqual(
    expect.objectContaining({ method: "DELETE", path: "/api/seo/reports/r1" }),
  );
  screen.stop();
});

test("no reports says what one is for", async () => {
  server = serve({ ...routes(), "/api/seo/reports": { reports: [] } });
  const screen = await draw("seo-reports");
  expect(screen.text()).toContain("No reports yet");
  screen.stop();
});

test("settings connect an account, show the month's spend, and set a cap", async () => {
  server = serve({
    ...routes(),
    "/api/seo/usage": {
      usage: [
        {
          id: "u1",
          at: "2026-12-01T00:00:00.000Z",
          operation: "serp",
          costMicros: 500_000,
          source: "user",
          detail: "emergency plumber",
        },
      ],
      total: 1,
    },
    "PUT /api/seo/settings/account": {},
    "PUT /api/seo/settings": {},
    "POST /api/seo/agent-key": { agentKey: "sk_agent_123" },
  });
  const screen = await draw("seo-settings");
  // Asked once the first answer is in.
  await settle();
  const text = screen.text();
  expect(text).toContain("$3.40");
  expect(text).toContain("Checking positions");
  expect(text).toContain("$2.00");
  expect(text).toContain("$0.5000");
  expect(text).toContain("emergency plumber");

  expect(button("Connect it", screen.node)?.disabled).toBe(true);
  type(field("Provider login", screen.node), "me@harbour.test");
  type(field("Password", screen.node), "s3cret");
  await press("Connect it", screen.node);
  expect(
    server.calls.find((c) => c.path === "/api/seo/settings/account")?.body,
  ).toBe(JSON.stringify({ login: "me@harbour.test", password: "s3cret" }));

  choose(
    field<HTMLSelectElement>("Stop spending after", screen.node),
    "50000000",
  );
  await settle();
  expect(
    server.calls.some(
      (c) => c.body === JSON.stringify({ monthlyCapMicros: 50_000_000 }),
    ),
  ).toBe(true);
  choose(field<HTMLSelectElement>("Let an agent spend", screen.node), "yes");
  await settle();
  expect(
    server.calls.some(
      (c) => c.body === JSON.stringify({ agentMaySpend: true }),
    ),
  ).toBe(true);

  const where = field("Where to measure", screen.node);
  where.value = "Canada";
  act(() => {
    where.dispatchEvent(new FocusEvent("focusout", { bubbles: true }));
  });
  await settle();
  expect(
    server.calls.some(
      (c) => c.body === JSON.stringify({ defaultLocation: "Canada" }),
    ),
  ).toBe(true);

  expect(field("Address", screen.node).value).toBe(
    "http://localhost/api/seo/mcp",
  );
  await press("Make a key", screen.node);
  expect(field("The key", screen.node).value).toBe("sk_agent_123");
  screen.stop();
});

test("a connected account shows its balance, what it lacks, and can be removed", async () => {
  server = serve({
    ...routes(),
    "/api/seo/settings": {
      ...settings,
      hasOwnAccount: true,
      ownAccountLogin: "me@harbour.test",
      verifiedAt: "2026-12-01T00:00:00.000Z",
      hasAgentKey: true,
      agentKeyIssuedAt: "2026-11-15T00:00:00.000Z",
      byOperation: [],
      ownAccount: {
        balanceMicros: 12_500_000,
        balance: "$12.50",
        missing: ["backlinks", "AI"],
      },
    },
    "/api/seo/usage": { usage: [], total: 0 },
    "DELETE /api/seo/settings/account": {},
    "DELETE /api/seo/agent-key": {},
  });
  const screen = await draw("seo-settings");
  const text = screen.text();
  expect(text).toContain("$12.50 left in your provider account.");
  expect(text).toContain("no backlinks and no AI subscription, so those part");
  expect(text).toContain(
    "connected as me@harbour.test, checked against the provider on Dec 1, 2026",
  );
  expect(text).toContain("Nothing yet this month.");
  expect(text).toContain("Nothing in the last thirty days.");
  expect(text).toContain("A key has been in use since Nov 15, 2026");
  await press("remove it", screen.node);
  expect(server.calls).toContainEqual(
    expect.objectContaining({
      method: "DELETE",
      path: "/api/seo/settings/account",
    }),
  );
  await press("Revoke", screen.node);
  await press("Revoke it");
  expect(server.calls).toContainEqual(
    expect.objectContaining({ method: "DELETE", path: "/api/seo/agent-key" }),
  );
  screen.stop();
});

test("a refused connection and a failed site list are both shown", async () => {
  server = serve({
    ...routes(),
    "/api/seo/usage": { usage: [], total: 0 },
    "PUT /api/seo/settings/account": new Refusal(
      422,
      "The provider did not recognise that login.",
    ),
  });
  const screen = await draw("seo-settings");
  type(field("Provider login", screen.node), "wrong");
  await press("Connect it", screen.node);
  expect(screen.text()).toContain("The provider did not recognise that login.");
  screen.stop();

  server.restore();
  server = serve({
    ...routes(),
    "/api/seo/projects": new Refusal(500, "The database is unreachable."),
  });
  const overview = await draw("seo");
  expect(overview.text()).toContain("The database is unreachable.");
  overview.stop();
});
