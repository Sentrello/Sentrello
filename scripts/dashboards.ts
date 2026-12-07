/**
 * The two community dashboards pinned in this repository: where help is
 * wanted, and which pull requests from outside are waiting on whom.
 *
 * Each dashboard is an ordinary issue, found by a hidden marker in its body,
 * so a run edits the same issue every time and opens one only when it is
 * missing. Anybody can open an issue that starts with a marker, so only one
 * opened by a maintainer or by the workflow itself counts.
 *
 * Needs a token that can write issues here (GH_TOKEN in Actions).
 *
 *   bun run scripts/dashboards.ts --dry-run
 */

export const REPO = "Sentrello/Sentrello";
const CORE_TEAM = new Set(["jamesconwaydev"]);
const MAINTAINER_ROLES = new Set(["OWNER", "MEMBER", "COLLABORATOR"]);
const BOARD_OWNERS = new Set(["github-actions[bot]"]);
const CONTRIBUTING = `https://github.com/${REPO}/blob/main/CONTRIBUTING.md`;
/** GitHub refuses an issue body over 65,536 characters. */
const BODY_LIMIT = 65_000;

/** The first label that matches decides the section, so an issue shows once. */
export const KINDS: [label: string, title: string][] = [
  ["good first issue", "🌱 Good first issues"],
  ["writers wanted", "✍️ Writers wanted"],
  ["help wanted", "🤝 Help wanted"],
];

/**
 * "I'd like to" alone is as often a question ("I'd like to know why"), so it
 * needs a verb of taking the work after it.
 */
const CLAIM =
  /\b(i'?ll take|i will take|(i'?d|i would) (like|love) to (work|take|try|help|pick|fix)|can i (take|work|pick|have)|may i (take|work)|assign (it |this )?(to )?me|working on (this|it)|i'?m on (it|this)|dibs)\b/i;

type Login = { login: string } | null;
type Labelled = { nodes: { name: string }[] };

export interface Issue {
  number: number;
  title: string;
  url: string;
  createdAt: string;
  labels: Labelled;
  assignees: { nodes: { login: string }[] };
  comments: {
    nodes: { author: Login; authorAssociation: string; body: string }[];
  };
  closedByPullRequestsReferences: { totalCount: number };
}

export interface PullRequest {
  number: number;
  title: string;
  url: string;
  isDraft: boolean;
  createdAt: string;
  additions: number;
  deletions: number;
  changedFiles: number;
  mergeable: string;
  author: { __typename: string; login: string } | null;
  authorAssociation: string;
  commits: {
    nodes: {
      commit: {
        committedDate: string;
        statusCheckRollup: { state: string } | null;
      };
    }[];
  };
  reviews: {
    nodes: {
      author: Login;
      authorAssociation: string;
      submittedAt: string | null;
    }[];
  };
  comments: {
    nodes: { author: Login; authorAssociation: string; createdAt: string }[];
  };
}

export function maintainer(login: string, association?: string): boolean {
  return CORE_TEAM.has(login) || MAINTAINER_ROLES.has(association ?? "");
}

/**
 * Text safe for a table cell, which must never notify anyone or link
 * elsewhere. One pass, so an escape is never itself re-escaped: every
 * mention and issue reference (`#12`, `GH-12`) goes into a code span,
 * whatever precedes it; every character markdown or a table could act on
 * gets a backslash; and so does the colon of `://`, so a bare address isn't
 * turned into a link.
 */
export function esc(text: string): string {
  return text
    .split(/\s+/)
    .filter(Boolean)
    .join(" ")
    .replace(
      /@[A-Za-z0-9][\w-]*(?:\/[\w.-]+)?|#\d+|[Gg][Hh]-\d+|:\/\/|[\\`*_~[\]()!|<]/g,
      (m) => {
        if (m === "://") return "\\://";
        if (m.length > 1) return `\`${m}\``;
        return m === "<" ? "&lt;" : `\\${m}`;
      },
    );
}

const handle = (login: string) => `\`@${login}\``;

export function age(since: Date, now: Date): string {
  const hours = Math.floor((now.getTime() - since.getTime()) / 3_600_000);
  if (hours < 1) return "<1h";
  if (hours < 48) return `${hours}h`;
  return `${Math.floor(hours / 24)}d`;
}

function table(header: string[], rows: string[][]): string {
  if (!rows.length) return "Nothing here right now.\n";
  return `${[`| ${header.join(" | ")} |`, `|${"---|".repeat(header.length)}`, ...rows.map((r) => `| ${r.join(" | ")} |`)].join("\n")}\n`;
}

function header(
  title: string,
  marker: string,
  now: Date,
  intro: string,
): string {
  const stamp = now.toISOString().slice(0, 16).replace("T", " ");
  return `<!-- sentrello-dashboard:${marker} -->\n# ${title}\n\n_Snapshot taken ${stamp} UTC. This issue updates itself when an issue changes and every few hours besides, so please don't edit it by hand._\n\n${intro.trim()}\n`;
}

/** Who has an issue, as display text, or null when it's free. */
export function claim(issue: Issue): string | null {
  const assignees = issue.assignees.nodes.map((a) => a.login);
  if (assignees.length) return `taken by ${assignees.map(handle).join(", ")}`;
  if (issue.closedByPullRequestsReferences.totalCount) return "taken (PR open)";
  for (const c of [...issue.comments.nodes].reverse()) {
    const who = c.author?.login ?? "";
    if (!who || maintainer(who, c.authorAssociation) || who.endsWith("[bot]"))
      continue;
    if (CLAIM.test(c.body)) return `taken by ${handle(who)}`;
  }
  return null;
}

export function helpBoard(issues: Issue[], now: Date): string {
  const intro = `
Every open issue in Sentrello where we'd love a hand, in one place. Find one
marked **free**, say on the issue that you're taking it, and it's yours. A
question first is fine too.

New here? The [contributing guide](${CONTRIBUTING}) covers setup, tests and how
review works. Writers wanted issues need little or no code: if something
confused you, you're exactly who we want fixing it.

**Taken** means someone is assigned, has said they're on it, or has an open
pull request linked. If one has gone quiet for a few weeks, ask on the issue.
`;
  const groups = new Map<string, Issue[]>(KINDS.map(([label]) => [label, []]));
  for (const issue of [...issues].sort((a, b) =>
    a.createdAt.localeCompare(b.createdAt),
  )) {
    const names = new Set(issue.labels.nodes.map((l) => l.name));
    const kind = KINDS.find(([label]) => names.has(label));
    if (kind) groups.get(kind[0])?.push(issue);
  }
  const listed = [...groups.values()].flat();
  const free = listed.filter((i) => !claim(i)).length;

  const render = (cap: number) => {
    const out = [
      header("🙋 Help wanted", "help-wanted", now, intro),
      `\n${free} of ${listed.length} are free right now.\n`,
    ];
    for (const [label, title] of KINDS) {
      const items = groups.get(label) ?? [];
      const rows = items
        .slice(0, cap)
        .map((i) => [
          `[${esc(i.title)}](${i.url})`,
          age(new Date(i.createdAt), now),
          claim(i) ?? "**free**",
        ]);
      const query = encodeURIComponent(`is:issue is:open label:"${label}"`);
      const more =
        items.length > cap
          ? `\n…and ${items.length - cap} more. [See them all](https://github.com/${REPO}/issues?q=${query}).\n`
          : "";
      out.push(
        `\n## ${title} (${items.length})\n\n`,
        table(["Issue", "Age", "Status"], rows),
        more,
      );
    }
    return out.join("");
  };
  let cap = 200;
  let body = render(cap);
  while (body.length > BODY_LIMIT && cap > 5) {
    cap = Math.floor(cap / 2);
    body = render(cap);
  }
  return body;
}

const BUCKETS: [key: string, title: string, blurb: string][] = [
  ["maintainer", "Waiting on us", "We owe these a review or a reply."],
  [
    "author",
    "Waiting on the author",
    "We've left feedback, so the next move is yours.",
  ],
  [
    "ci",
    "Failing checks",
    "Checks are red. The logs usually say why; ask on the pull request if they don't.",
  ],
  ["rebase", "Needs a rebase", "These conflict with main."],
  [
    "draft",
    "Drafts",
    "Still in progress. Mark it ready when you want a review.",
  ],
];

/** From outside: not a bot, not the core team, not a maintainer. */
export function outside(pr: PullRequest): boolean {
  return (
    !!pr.author &&
    pr.author.__typename !== "Bot" &&
    !maintainer(pr.author.login, pr.authorAssociation)
  );
}

/** Which bucket a pull request is in, and since when it has waited there. */
export function bucket(pr: PullRequest): [string, string] {
  const author = pr.author?.login;
  const commit = pr.commits.nodes[0]?.commit;
  let lastAuthor = [pr.createdAt, commit?.committedDate ?? pr.createdAt]
    .sort()
    .at(-1) as string;
  let lastUs: string | null = null;
  for (const item of [...pr.reviews.nodes, ...pr.comments.nodes]) {
    const who = item.author?.login;
    const when = "submittedAt" in item ? item.submittedAt : item.createdAt;
    if (!who || !when) continue;
    if (who === author) lastAuthor = [lastAuthor, when].sort().at(-1) as string;
    else if (maintainer(who, item.authorAssociation))
      lastUs = [lastUs ?? when, when].sort().at(-1) as string;
  }
  if (pr.isDraft) return ["draft", lastAuthor];
  if (pr.mergeable === "CONFLICTING") return ["rebase", lastAuthor];
  if (["FAILURE", "ERROR"].includes(commit?.statusCheckRollup?.state ?? ""))
    return ["ci", lastAuthor];
  if (lastUs && lastUs > lastAuthor) return ["author", lastUs];
  return ["maintainer", lastAuthor];
}

export function prBoard(prs: PullRequest[], now: Date): string {
  const intro = `
Open pull requests from the community: everyone except ${handle("jamesconwaydev")}
and the bots. If yours is here, thank you.

Each list is sorted by how long it has been waiting, longest first.
`;
  const groups = new Map<string, [string, PullRequest][]>(
    BUCKETS.map(([key]) => [key, []]),
  );
  for (const pr of prs) {
    const [key, since] = bucket(pr);
    groups.get(key)?.push([since, pr]);
  }
  const out = [header("🔀 Community pull requests", "pr-triage", now, intro)];
  for (const [key, title, blurb] of BUCKETS) {
    const rows = (groups.get(key) ?? [])
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([since, pr]) => [
        `[${esc(pr.title)}](${pr.url})`,
        handle(pr.author?.login ?? "ghost"),
        `+${pr.additions} −${pr.deletions}, ${pr.changedFiles} file${pr.changedFiles === 1 ? "" : "s"}`,
        age(new Date(since), now),
      ]);
    out.push(
      `\n## ${title} (${rows.length})\n\n${blurb}\n\n`,
      table(["Pull request", "Author", "Size", "Waiting"], rows),
    );
  }
  return out.join("");
}

// ---- GitHub ---------------------------------------------------------------

const ISSUE_FIELDS = `... on Issue {
  number title url createdAt
  labels(first: 20) { nodes { name } }
  assignees(first: 3) { nodes { login } }
  comments(last: 30) { nodes { author { login } authorAssociation body } }
  closedByPullRequestsReferences(first: 1, includeClosedPrs: false) { totalCount }
}`;

const PR_FIELDS = `... on PullRequest {
  number title url isDraft createdAt additions deletions changedFiles mergeable
  author { __typename login } authorAssociation
  commits(last: 1) { nodes { commit { committedDate statusCheckRollup { state } } } }
  reviews(last: 30) { nodes { author { login } authorAssociation submittedAt } }
  comments(last: 30) { nodes { author { login } authorAssociation createdAt } }
}`;

async function github(
  path: string,
  init: { method?: string; body?: unknown } = {},
): Promise<unknown> {
  const token = process.env.GH_TOKEN || process.env.GITHUB_TOKEN;
  if (!token) throw new Error("set GH_TOKEN");
  const res = await fetch(`https://api.github.com/${path}`, {
    method: init.method ?? "GET",
    headers: {
      authorization: `Bearer ${token}`,
      accept: "application/vnd.github+json",
    },
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
    signal: AbortSignal.timeout(30_000),
  });
  if (!res.ok)
    throw new Error(
      `${init.method ?? "GET"} ${path}: ${res.status} ${await res.text()}`,
    );
  return res.json();
}

async function search<T>(query: string, fields: string): Promise<T[]> {
  const q = `query($q: String!, $after: String) {
    search(query: $q, type: ISSUE, first: 100, after: $after) {
      pageInfo { hasNextPage endCursor }
      nodes { ${fields} }
    }
  }`;
  const nodes: T[] = [];
  let after: string | null = null;
  for (;;) {
    const res = (await github("graphql", {
      method: "POST",
      body: { query: q, variables: { q: query, after } },
    })) as {
      data?: {
        search: {
          pageInfo: { hasNextPage: boolean; endCursor: string };
          nodes: (T | null)[];
        };
      };
      errors?: unknown;
    };
    if (res.errors || !res.data)
      throw new Error(`GraphQL: ${JSON.stringify(res.errors)}`);
    nodes.push(...(res.data.search.nodes.filter(Boolean) as T[]));
    if (!res.data.search.pageInfo.hasNextPage) return nodes;
    after = res.data.search.pageInfo.endCursor;
  }
}

/**
 * Every open pull request, from the repository's own list. Search hid a
 * first-time contributor's draft from the Actions token while showing it to
 * a person's, so the board said nobody was waiting when somebody was.
 */
async function openPullRequests(): Promise<PullRequest[]> {
  const [owner, name] = REPO.split("/");
  const q = `query($owner: String!, $name: String!, $after: String) {
    repository(owner: $owner, name: $name) {
      pullRequests(states: OPEN, first: 100, after: $after) {
        pageInfo { hasNextPage endCursor }
        nodes { ${PR_FIELDS} }
      }
    }
  }`;
  const nodes: PullRequest[] = [];
  let after: string | null = null;
  for (;;) {
    const res = (await github("graphql", {
      method: "POST",
      body: { query: q, variables: { owner, name, after } },
    })) as {
      data?: {
        repository: {
          pullRequests: {
            pageInfo: { hasNextPage: boolean; endCursor: string };
            nodes: (PullRequest | null)[];
          };
        };
      };
      errors?: unknown;
    };
    if (res.errors || !res.data)
      throw new Error(`GraphQL: ${JSON.stringify(res.errors)}`);
    const page = res.data.repository.pullRequests;
    nodes.push(...(page.nodes.filter(Boolean) as PullRequest[]));
    if (!page.pageInfo.hasNextPage) return nodes;
    after = page.pageInfo.endCursor;
  }
}

type RestIssue = {
  number: number;
  body: string | null;
  user: { login: string } | null;
  author_association: string;
  pull_request?: unknown;
};

async function existingBoards(): Promise<Map<string, number>> {
  const found = new Map<string, number>();
  for (let page = 1; ; page++) {
    const issues = (await github(
      `repos/${REPO}/issues?state=open&per_page=100&page=${page}`,
    )) as RestIssue[];
    for (const i of issues) {
      const marker = /^<!-- sentrello-dashboard:([\w-]+) -->/.exec(
        i.body ?? "",
      )?.[1];
      const login = i.user?.login ?? "";
      const owner =
        maintainer(login, i.author_association) || BOARD_OWNERS.has(login);
      if (marker && owner && !i.pull_request && !found.has(marker))
        found.set(marker, i.number);
    }
    if (issues.length < 100) return found;
  }
}

async function main() {
  const dryRun = process.argv.includes("--dry-run");
  const now = new Date();
  const labels = KINDS.map(([label]) => `"${label}"`).join(",");
  const issues = await search<Issue>(
    `repo:${REPO} is:issue is:open label:${labels}`,
    ISSUE_FIELDS,
  );
  const prs = (await openPullRequests()).filter(outside);
  const boards: [marker: string, title: string, body: string][] = [
    ["help-wanted", "🙋 Help wanted", helpBoard(issues, now)],
    ["pr-triage", "🔀 Community pull requests", prBoard(prs, now)],
  ];
  if (dryRun) {
    for (const [, , body] of boards) console.log(`${body}\n---\n`);
    return;
  }
  const existing = await existingBoards();
  for (const [marker, title, body] of boards) {
    const number = existing.get(marker);
    if (number) {
      await github(`repos/${REPO}/issues/${number}`, {
        method: "PATCH",
        body: { body },
      });
      console.log(`updated #${number} (${marker})`);
    } else {
      const made = (await github(`repos/${REPO}/issues`, {
        method: "POST",
        body: { title, body },
      })) as { number: number };
      console.log(`created #${made.number} (${marker})`);
    }
  }
}

if (import.meta.main) await main();
