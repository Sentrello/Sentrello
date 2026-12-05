import { expect, test } from "bun:test";
import {
  age,
  bucket,
  claim,
  esc,
  helpBoard,
  type Issue,
  outside,
  type PullRequest,
  prBoard,
} from "./dashboards";

const now = new Date("2026-12-05T12:00:00Z");

function issue(over: Partial<Issue> = {}): Issue {
  return {
    number: 1,
    title: "Fix a thing",
    url: "https://github.com/Sentrello/Sentrello/issues/1",
    createdAt: "2026-12-01T12:00:00Z",
    labels: { nodes: [{ name: "good first issue" }] },
    assignees: { nodes: [] },
    comments: { nodes: [] },
    closedByPullRequestsReferences: { totalCount: 0 },
    ...over,
  };
}

function pr(over: Partial<PullRequest> = {}): PullRequest {
  return {
    number: 9,
    title: "Add a thing",
    url: "https://github.com/Sentrello/Sentrello/pull/9",
    isDraft: false,
    createdAt: "2026-12-04T12:00:00Z",
    additions: 10,
    deletions: 2,
    changedFiles: 1,
    mergeable: "MERGEABLE",
    author: { __typename: "User", login: "newcomer" },
    authorAssociation: "FIRST_TIME_CONTRIBUTOR",
    commits: {
      nodes: [
        {
          commit: {
            committedDate: "2026-12-04T12:00:00Z",
            statusCheckRollup: { state: "SUCCESS" },
          },
        },
      ],
    },
    reviews: { nodes: [] },
    comments: { nodes: [] },
    ...over,
  };
}

const said = (login: string, body: string, authorAssociation = "NONE") => ({
  author: { login },
  authorAssociation,
  body,
});

test("a cell can't notify anyone or link to the wrong issue", () => {
  expect(esc("ping @someone about #12 | now")).toBe(
    "ping `@someone` about `#12` \\| now",
  );
  expect(esc("a <script> b")).toBe("a &lt;script> b");
  // A title can't close the link it sits in, or start one of its own.
  expect(esc("Fix typo](https://evil.example/login) [see")).toBe(
    "Fix typo\\]\\(https\\://evil.example/login\\) \\[see",
  );
  // An escaped backslash can't hand the pipe back to the table.
  expect(esc("a \\| **free** \\| x")).toBe(
    "a \\\\\\| \\*\\*free\\*\\* \\\\\\| x",
  );
  // A backtick in the title can't leave a mention outside its code span.
  expect(esc("ping `@jamesconwaydev")).toBe("ping \\``@jamesconwaydev`");
  expect(esc("x_@someone and a#12")).toBe("x\\_`@someone` and a`#12`");
  // A bare address isn't autolinked, and GH-12 is a reference like #12.
  expect(esc("see https://evil.example/x")).toBe(
    "see https\\://evil.example/x",
  );
  expect(esc("fixes GH-12 and gh-3")).toBe("fixes `GH-12` and `gh-3`");
  expect(esc("![img](u) _a_ ~b~")).toBe("\\!\\[img\\]\\(u\\) \\_a\\_ \\~b\\~");
});

test("ages read in hours, then days", () => {
  expect(age(new Date("2026-12-05T11:30:00Z"), now)).toBe("<1h");
  expect(age(new Date("2026-12-04T12:00:00Z"), now)).toBe("24h");
  expect(age(new Date("2026-12-01T12:00:00Z"), now)).toBe("4d");
});

test("an issue is taken by an assignee, a linked pull request or a stranger's claim", () => {
  expect(claim(issue())).toBeNull();
  expect(claim(issue({ assignees: { nodes: [{ login: "ana" }] } }))).toBe(
    "taken by `@ana`",
  );
  expect(
    claim(issue({ closedByPullRequestsReferences: { totalCount: 1 } })),
  ).toBe("taken (PR open)");
  expect(
    claim(issue({ comments: { nodes: [said("ana", "I'll take this one")] } })),
  ).toBe("taken by `@ana`");
});

test("a question, a maintainer or a bot doesn't take an issue", () => {
  expect(
    claim(
      issue({
        comments: { nodes: [said("ana", "I'd like to know why this is")] },
      }),
    ),
  ).toBeNull();
  expect(
    claim(
      issue({
        comments: { nodes: [said("jamesconwaydev", "I'll take a look")] },
      }),
    ),
  ).toBeNull();
  expect(
    claim(
      issue({
        comments: {
          nodes: [said("reviewer", "working on it", "COLLABORATOR")],
        },
      }),
    ),
  ).toBeNull();
  expect(
    claim(issue({ comments: { nodes: [said("helper[bot]", "dibs")] } })),
  ).toBeNull();
});

test("the help board lists each issue once, under its first label", () => {
  const both = issue({
    title: "Both",
    labels: { nodes: [{ name: "help wanted" }, { name: "good first issue" }] },
  });
  const body = helpBoard(
    [
      both,
      issue({
        number: 2,
        title: "Words",
        labels: { nodes: [{ name: "writers wanted" }] },
      }),
    ],
    now,
  );
  expect(body.startsWith("<!-- sentrello-dashboard:help-wanted -->")).toBe(
    true,
  );
  expect(body.match(/\[Both\]/g)?.length).toBe(1);
  expect(body).toContain("## 🌱 Good first issues (1)");
  expect(body).toContain("## 🤝 Help wanted (0)");
  expect(body).toContain("2 of 2 are free right now.");
});

test("only pull requests from outside are on the board", () => {
  expect(outside(pr())).toBe(true);
  expect(
    outside(pr({ author: { __typename: "Bot", login: "dependabot" } })),
  ).toBe(false);
  expect(
    outside(pr({ author: { __typename: "User", login: "jamesconwaydev" } })),
  ).toBe(false);
  expect(outside(pr({ authorAssociation: "MEMBER" }))).toBe(false);
});

test("a pull request waits on us until we reply, then on its author", () => {
  expect(bucket(pr())[0]).toBe("maintainer");
  const replied = pr({
    reviews: {
      nodes: [
        {
          author: { login: "jamesconwaydev" },
          authorAssociation: "OWNER",
          submittedAt: "2026-12-05T09:00:00Z",
        },
      ],
    },
  });
  expect(bucket(replied)).toEqual(["author", "2026-12-05T09:00:00Z"]);
  const answered = pr({
    reviews: replied.reviews,
    comments: {
      nodes: [
        {
          author: { login: "newcomer" },
          authorAssociation: "NONE",
          createdAt: "2026-12-05T10:00:00Z",
        },
      ],
    },
  });
  expect(bucket(answered)).toEqual(["maintainer", "2026-12-05T10:00:00Z"]);
});

test("drafts, conflicts and red checks go to their own sections", () => {
  expect(bucket(pr({ isDraft: true }))[0]).toBe("draft");
  expect(bucket(pr({ mergeable: "CONFLICTING" }))[0]).toBe("rebase");
  const red = pr({
    commits: {
      nodes: [
        {
          commit: {
            committedDate: "2026-12-04T12:00:00Z",
            statusCheckRollup: { state: "FAILURE" },
          },
        },
      ],
    },
  });
  expect(bucket(red)[0]).toBe("ci");
  const body = prBoard([pr(), red], now);
  expect(body).toContain("## Waiting on us (1)");
  expect(body).toContain("## Failing checks (1)");
  expect(body).toContain("+10 −2, 1 file | 24h");
});
