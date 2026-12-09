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
await import("../modules/pro-projects/ui/src/index");

// After a beat: on a slow machine, work React scheduled before the last
// unmount still runs here, and it reads `window`.
afterAll(async () => {
  await new Promise((done) => setTimeout(done, 50));
  GlobalRegistrator.unregister();
});

/**
 * The projects module's screens: the list of jobs and what one has cost, the
 * board, the plan, the calendar, who is doing what this week, the hours, the
 * money, and the working calendar behind every date.
 *
 * Read back as somebody running a job reads them — what is over budget, what
 * is ready to invoice, what a logged hour sends — because the module's own
 * tests reach only its routes.
 */
let server = serve({});
afterEach(() => {
  server.restore();
  // The screens keep the chosen job in the address; each test starts clean.
  window.history.replaceState({}, "", "/");
});

function project(over: Record<string, unknown> = {}) {
  return {
    id: "p1",
    name: "Kitchen refit",
    key: "KITCHEN",
    status: "on_track",
    statusNote: null,
    startsOn: "2026-11-02T00:00:00.000Z",
    endsOn: "2027-01-29T00:00:00.000Z",
    contactId: null,
    companyId: null,
    classId: null,
    archivedAt: null,
    isTemplate: false,
    parentId: null,
    money: { plannedCents: 1_000_000, actualCents: 400_000, overByCents: 0 },
    ...over,
  };
}

const jobs = [
  project(),
  project({
    id: "p2",
    name: "Loft conversion",
    key: "LOFT",
    status: "at_risk",
    money: {
      plannedCents: 500_000,
      actualCents: 620_000,
      overByCents: 120_000,
    },
  }),
  project({
    id: "p3",
    name: "Garden wall",
    key: "WALL",
    status: "finished",
    money: undefined,
  }),
];

function detailRoutes(over: Record<string, unknown> = {}) {
  return {
    "/api/projects": { projects: jobs, total: jobs.length },
    "/api/profile/columns": { columns: {} },
    "/api/projects/p1": {
      project: jobs[0],
      totals: {
        tasks: 12,
        tasksClosed: 5,
        loggedMinutes: 2_700,
        labourCostCents: 135_000,
        unbilledCents: 42_000,
      },
    },
    "/api/projects/p1/budgets": {
      planned: { totalCents: 1_000_000 },
      actual: { totalCents: 400_000 },
      ratioSpent: 0.4,
    },
    "/api/projects/p1/billable": {
      lines: [
        { subject: "Fit the cabinets", minutes: 360, chargeCents: 30_000 },
        { subject: null, minutes: 120, chargeCents: 12_000 },
      ],
      totalCents: 42_000,
    },
    "/api/projects/p1/share": {
      shares: [
        { id: "s1", token: "tok123", showMoney: false, lastViewedAt: null },
      ],
    },
    "/api/projects/p1/costs": {
      costs: [
        {
          cost: {
            id: "c1",
            spentOn: "2026-11-10T00:00:00.000Z",
            costCents: 24_000,
            unitsMilli: 2_000,
          },
          typeName: "Skip hire",
          unit: "skip",
        },
      ],
      totalCents: 24_000,
    },
    "/api/projects/cost-types": {
      costTypes: [{ id: "ct1", name: "Skip hire", unit: "skip" }],
    },
    "/api/dimensions": {
      dimensions: [{ id: "d1", name: "Residential", kind: "class" }],
    },
    ...over,
  };
}

test("the job list says how each job is going and what its budget has left", async () => {
  server = serve(detailRoutes());
  const screen = await draw("projects-list");
  const text = screen.text();
  expect(text).toContain("Kitchen refit");
  expect(text).toContain("On track");
  expect(text).toContain("At risk");
  expect(text).toContain("$6,000.00 left");
  expect(text).toContain("$1,200.00 over");
  expect(text).toContain("No budget");
  screen.stop();
});

test("no jobs, no archived jobs and a refused list are each said plainly", async () => {
  server = serve({
    "/api/projects": { projects: [], total: 0 },
    "/api/profile/columns": { columns: {} },
  });
  const screen = await draw("projects-list");
  expect(screen.text()).toContain("No jobs yet");
  await press("Show archived", screen.node);
  expect(screen.text()).toContain("Nothing archived");
  expect(server.calls.some((c) => c.url.includes("archived=yes"))).toBe(true);
  screen.stop();

  server.restore();
  window.history.replaceState({}, "", "/");
  server = serve({
    "/api/projects": new Refusal(403, "You may not see jobs."),
  });
  const refused = await draw("projects-list");
  expect(refused.text()).toContain("You may not see jobs.");
  refused.stop();
});

test("a new job sends its name and its key in capitals", async () => {
  server = serve({ ...detailRoutes(), "POST /api/projects": {} });
  const screen = await draw("projects-list");
  await press("New project");
  type(field("Name"), "Bathroom");
  type(field("Key"), "bath");
  await press("Create");
  const sent = server.calls.find(
    (c) => c.method === "POST" && c.path === "/api/projects",
  );
  expect(JSON.parse(sent?.body ?? "{}")).toEqual({
    name: "Bathroom",
    key: "BATH",
  });
  screen.stop();
});

test("a job opens on its hours, its costs, what is ready to invoice and its customer link", async () => {
  server = serve({ ...detailRoutes(), "POST /api/projects/p1/invoice": {} });
  const screen = await draw("projects-list");
  await press("KITCHEN Kitchen refit", screen.node);
  const text = document.body.textContent ?? "";
  expect(text).toContain("45.0h");
  expect(text).toContain("$1,350.00");
  expect(text).toContain("Fit the cabinets");
  expect(text).toContain("Time on the job");
  expect(text).toContain("Skip hire");
  expect(text).toContain("2.00 skip");
  expect(text).toContain("not opened yet");
  const link = document.body.querySelector<HTMLInputElement>(
    '[aria-label="The link to send the customer"]',
  );
  expect(link?.value).toBe("http://localhost/p/tok123");

  await press("Invoice $420.00");
  expect(
    server.calls.some(
      (c) => c.method === "POST" && c.path === "/api/projects/p1/invoice",
    ),
  ).toBe(true);
  screen.stop();
});

test("a cost recorded against a job says where that leaves its budget", async () => {
  server = serve({
    ...detailRoutes(),
    "POST /api/projects/costs": {
      budget: {
        plannedCents: 1_000_000,
        actualCents: 1_050_000,
        overByCents: 50_000,
      },
    },
  });
  const screen = await draw("projects-list");
  await press("KITCHEN Kitchen refit", screen.node);
  choose(field<HTMLSelectElement>("What"), "ct1");
  type(field("How many"), "1.5");
  type(field("Day"), "2026-12-01");
  await press("Record it");
  const sent = server.calls.find(
    (c) => c.method === "POST" && c.path === "/api/projects/costs",
  );
  expect(JSON.parse(sent?.body ?? "{}")).toEqual({
    projectId: "p1",
    costTypeId: "ct1",
    spentOn: "2026-12-01",
    unitsMilli: 1_500,
  });
  expect(document.body.textContent).toContain(
    "That takes this job $500.00 over its budget — $10,500.00 spent against $10,000.00 planned.",
  );
  screen.stop();
});

test("a job's links, status, archive and delete each go to the job", async () => {
  server = serve({
    ...detailRoutes(),
    "POST /api/projects/p1/share": {},
    "DELETE /api/projects/shares/s1": {},
    "PATCH /api/projects/p1": {},
    "DELETE /api/projects/p1": {},
  });
  const screen = await draw("projects-list");
  await press("KITCHEN Kitchen refit", screen.node);
  await press("Make one that shows the money");
  expect(
    JSON.parse(
      server.calls.find(
        (c) => c.method === "POST" && c.path === "/api/projects/p1/share",
      )?.body ?? "{}",
    ),
  ).toEqual({ showMoney: true });
  await press("Revoke");
  expect(
    server.calls.some(
      (c) => c.method === "DELETE" && c.path === "/api/projects/shares/s1",
    ),
  ).toBe(true);

  choose(field<HTMLSelectElement>("How it is going"), "off_track");
  await settle();
  expect(
    server.calls
      .filter((c) => c.method === "PATCH")
      .map((c) => JSON.parse(c.body ?? "{}")),
  ).toContainEqual({ status: "off_track" });

  await press("Archive this job");
  expect(
    server.calls
      .filter((c) => c.method === "PATCH")
      .map((c) => JSON.parse(c.body ?? "{}")),
  ).toContainEqual({ archived: true });
  screen.stop();
});

test("deleting a job asks first, naming what goes with it", async () => {
  server = serve({ ...detailRoutes(), "DELETE /api/projects/p1": {} });
  const screen = await draw("projects-list");
  await press("KITCHEN Kitchen refit", screen.node);
  await press("Delete this job");
  expect(server.calls.some((c) => c.method === "DELETE")).toBe(false);
  expect(document.body.textContent).toContain("Its tasks go with it");
  await press("Delete the job");
  expect(
    server.calls.some(
      (c) => c.method === "DELETE" && c.path === "/api/projects/p1",
    ),
  ).toBe(true);
  screen.stop();
});

function task(over: Record<string, unknown> = {}) {
  return {
    id: "t1",
    number: 1,
    subject: "Strip out the old units",
    type: "task",
    statusId: "st1",
    assigneeId: "u1",
    parentId: null,
    startsOn: "2026-11-02T00:00:00.000Z",
    endsOn: "2026-11-06T00:00:00.000Z",
    durationDays: 5,
    estimateMinutes: 480,
    percentComplete: 50,
    closedAt: null,
    description: null,
    priority: 2,
    scheduling: "manual",
    billable: true,
    ...over,
  };
}

const boardTasks = [
  task(),
  task({
    id: "t2",
    number: 2,
    subject: "Fit the cabinets",
    statusId: "st2",
    startsOn: null,
    estimateMinutes: null,
    percentComplete: 0,
  }),
  task({
    id: "t3",
    number: 3,
    subject: "Handover",
    type: "milestone",
    statusId: "st2",
  }),
];

function boardRoutes(over: Record<string, unknown> = {}) {
  return {
    "/api/projects": { projects: jobs, total: jobs.length },
    "/api/projects/views": {
      views: [
        {
          id: "v1",
          name: "My order",
          display: "board",
          groupBy: "manual",
          projectId: "p1",
          ownerId: "u1",
        },
        {
          id: "v2",
          name: "Team",
          display: "board",
          groupBy: "assignee",
          projectId: "p1",
          ownerId: null,
        },
      ],
    },
    "/api/projects/p1/board": {
      field: "statusId",
      columns: [
        { id: "st1", label: "To do", taskIds: ["t1"] },
        { id: "st2", label: "Doing", taskIds: ["t2", "t3"] },
      ],
      tasks: boardTasks,
    },
    "/api/projects/p1/statuses": {
      statuses: [
        { id: "st1", label: "To do", isClosed: false, position: 0 },
        { id: "st2", label: "Doing", isClosed: false, position: 1 },
        { id: "st3", label: "Done", isClosed: true, position: 2 },
      ],
    },
    ...over,
  };
}

test("the board asks for a job, then lays its tasks out in their columns", async () => {
  server = serve(boardRoutes());
  const screen = await draw("projects-board");
  expect(screen.text()).toContain("Pick a project to see its board.");
  const pick = screen.node.querySelector<HTMLSelectElement>(
    '[aria-label="Project"]',
  );
  if (!pick) throw new Error("no project picker");
  choose(pick, "p1");
  await settle();
  const text = screen.text();
  expect(text).toContain("To do · 1");
  expect(text).toContain("Doing · 2");
  expect(text).toContain("Strip out the old units");
  expect(text).toContain("8.0h · 50%");
  expect(text).toContain("no dates");
  expect(text).toContain("◆");
  expect(text).toContain("Team — By person");
  expect(window.location.search).toContain("project=p1");
  screen.stop();
});

test("moving a card by its select changes its status, then its place", async () => {
  window.history.replaceState({}, "", "/?project=p1");
  server = serve({
    ...boardRoutes(),
    "POST /api/projects/tasks/t1/move": {},
    "POST /api/projects/tasks/order": {},
  });
  const screen = await draw("projects-board");
  const move = screen.node.querySelector<HTMLSelectElement>(
    '[aria-label="Move Strip out the old units"]',
  );
  if (!move) throw new Error("no move select");
  choose(move, "st2");
  await settle();
  expect(
    JSON.parse(
      server.calls.find((c) => c.path === "/api/projects/tasks/t1/move")
        ?.body ?? "{}",
    ),
  ).toEqual({
    statusId: "st2",
  });
  expect(
    JSON.parse(
      server.calls.find((c) => c.path === "/api/projects/tasks/order")?.body ??
        "{}",
    ),
  ).toEqual({
    taskIds: ["t2", "t3", "t1"],
  });
  screen.stop();
});

test("a hand-made board moves a card by rewriting both columns' order", async () => {
  window.history.replaceState({}, "", "/?project=p1&groupBy=manual&view=v1");
  server = serve({
    ...boardRoutes({
      "/api/projects/p1/board": {
        field: null,
        columns: [
          { id: "col1", label: "This week", taskIds: ["t1", "t2"] },
          { id: "col2", label: "Later", taskIds: ["t3"] },
        ],
        tasks: boardTasks,
      },
    }),
    "POST /api/projects/columns/col1/order": {},
    "POST /api/projects/columns/col2/order": {},
  });
  const screen = await draw("projects-board");
  expect(screen.text()).toContain("This week · 2");
  const move = screen.node.querySelector<HTMLSelectElement>(
    '[aria-label="Move Fit the cabinets"]',
  );
  if (!move) throw new Error("no move select");
  choose(move, "col2");
  await settle();
  expect(
    JSON.parse(
      server.calls.find((c) => c.path === "/api/projects/columns/col1/order")
        ?.body ?? "{}",
    ),
  ).toEqual({
    taskIds: ["t1"],
  });
  expect(
    JSON.parse(
      server.calls.find((c) => c.path === "/api/projects/columns/col2/order")
        ?.body ?? "{}",
    ),
  ).toEqual({
    taskIds: ["t3", "t2"],
  });
  screen.stop();
});

test("saving a board sends its name and grouping, and a saved one can be deleted", async () => {
  window.history.replaceState({}, "", "/?project=p1");
  server = serve({
    ...boardRoutes(),
    "POST /api/projects/views": {
      view: {
        id: "v3",
        name: "Mine",
        display: "board",
        groupBy: "status",
        projectId: "p1",
        ownerId: "u1",
      },
    },
    "DELETE /api/projects/views/v1": {},
  });
  const screen = await draw("projects-board");
  await press("Save this board", screen.node);
  type(field("Name"), "Mine");
  await press("Save");
  expect(
    JSON.parse(
      server.calls.find(
        (c) => c.method === "POST" && c.path === "/api/projects/views",
      )?.body ?? "{}",
    ),
  ).toEqual({
    projectId: "p1",
    name: "Mine",
    display: "board",
    groupBy: "status",
    shared: false,
  });
  expect(window.location.search).toContain("view=v3");

  await press("Save this board", screen.node);
  const deletes = [...document.body.querySelectorAll("button")].filter(
    (b) => b.textContent?.trim() === "Delete",
  );
  await act(async () => deletes[0]?.click());
  await press("Delete the board");
  expect(
    server.calls.some(
      (c) => c.method === "DELETE" && c.path === "/api/projects/views/v1",
    ),
  ).toBe(true);
  screen.stop();
});

test("the board's columns are renamed, marked finished, reordered and added to", async () => {
  window.history.replaceState({}, "", "/?project=p1");
  server = serve({
    ...boardRoutes(),
    "PATCH /api/projects/statuses/st1": {},
    "PATCH /api/projects/statuses/st2": {},
    "POST /api/projects/p1/statuses": {},
  });
  const screen = await draw("projects-board");
  await press("Rename columns", screen.node);
  const finished = screen.node.querySelector<HTMLSelectElement>(
    '[aria-label="Does Doing count as finished"]',
  );
  if (!finished) throw new Error("no finished select");
  choose(finished, "yes");
  await settle();
  expect(
    server.calls
      .filter((c) => c.method === "PATCH")
      .map((c) => [c.path, JSON.parse(c.body ?? "{}")]),
  ).toContainEqual(["/api/projects/statuses/st2", { isClosed: true }]);

  const later = screen.node.querySelector<HTMLButtonElement>(
    '[aria-label="Move To do later"]',
  );
  await act(async () => later?.click());
  await settle();
  const swaps = server.calls
    .filter((c) => c.method === "PATCH")
    .map((c) => [c.path, JSON.parse(c.body ?? "{}")]);
  expect(swaps).toContainEqual(["/api/projects/statuses/st1", { position: 1 }]);
  expect(swaps).toContainEqual(["/api/projects/statuses/st2", { position: 0 }]);

  type(field("Another column"), "Snagging");
  await press("Add it", screen.node);
  expect(
    JSON.parse(
      server.calls.find(
        (c) => c.method === "POST" && c.path === "/api/projects/p1/statuses",
      )?.body ?? "{}",
    ),
  ).toEqual({ label: "Snagging", position: 3 });
  screen.stop();
});

function planRoutes(over: Record<string, unknown> = {}) {
  return {
    "/api/projects": { projects: jobs, total: jobs.length },
    "/api/projects/p1/tasks": {
      tasks: [
        task({
          type: "phase",
          subject: "First fix",
          startsOn: "2026-11-02",
          endsOn: "2026-11-13",
        }),
        task({
          id: "t2",
          number: 2,
          subject: "Fit the cabinets",
          parentId: "t1",
          startsOn: "2026-11-09",
          endsOn: "2026-11-11",
        }),
        task({
          id: "t3",
          number: 3,
          subject: "Handover",
          type: "milestone",
          startsOn: "2026-11-13",
          endsOn: "2026-11-13",
        }),
        task({
          id: "t4",
          number: 4,
          subject: "Snagging",
          startsOn: null,
          endsOn: null,
        }),
      ],
    },
    "/api/projects/settings/calendar": {
      calendar: { weekdays: [1, 2, 3, 4, 5], holidays: ["2026-11-11"] },
    },
    "/api/projects/people": { people: [{ userId: "u1", name: "Dana Reyes" }] },
    "/api/projects/tasks/t2/relations": {
      relations: [
        {
          id: "r1",
          kind: "precedes",
          lagDays: 2,
          direction: "incoming",
          crossProject: true,
          other: {
            id: "x9",
            number: 7,
            subject: "Deliver units",
            projectKey: "SUPPLY",
            startsOn: "2026-11-04",
            endsOn: null,
          },
        },
        {
          id: "r2",
          kind: "blocks",
          lagDays: 0,
          direction: "outgoing",
          crossProject: false,
          other: null,
        },
      ],
    },
    "/api/projects/tasks/t2/activity": {
      activity: [
        {
          id: "a1",
          kind: "comment",
          body: "The worktop is on order.",
          userId: "u1",
          createdAt: "2026-11-05T09:00:00.000Z",
          changes: null,
        },
        {
          id: "a2",
          kind: "change",
          body: null,
          userId: null,
          createdAt: "2026-11-06T09:00:00.000Z",
          changes: [
            { field: "startsOn", from: "a", to: "b" },
            { field: "assigneeId", from: null, to: "u1" },
          ],
        },
      ],
      watchers: [],
      me: "u1",
    },
    "/api/projects/tasks/search": {
      tasks: [
        {
          id: "x8",
          number: 3,
          subject: "Electrics signed off",
          projectKey: "SPARK",
        },
      ],
    },
    ...over,
  };
}

test("the plan draws each dated task and says which have no dates", async () => {
  window.history.replaceState({}, "", "/?project=p1");
  server = serve({ ...planRoutes(), "PATCH /api/projects/tasks/t2": {} });
  const screen = await draw("projects-plan");
  const text = screen.text();
  expect(text).toContain("First fix");
  expect(text).toContain("◆ Handover");
  expect(text).toContain("1 task has no dates yet, so it is not on the chart.");
  const bar = screen.node.querySelector<HTMLButtonElement>(
    '[aria-label="Fit the cabinets, 2026-11-09 to 2026-11-11. Arrow keys move it a day."]',
  );
  if (!bar) throw new Error("no bar");
  await act(async () => {
    bar.dispatchEvent(
      new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }),
    );
  });
  await settle();
  expect(
    JSON.parse(server.calls.find((c) => c.method === "PATCH")?.body ?? "{}"),
  ).toEqual({
    startsOn: "2026-11-10",
  });
  screen.stop();
});

test("nothing planned, and no job chosen, are each said", async () => {
  server = serve(planRoutes({ "/api/projects/p1/tasks": { tasks: [] } }));
  const screen = await draw("projects-plan");
  expect(screen.text()).toContain("Pick a project to see its plan.");
  screen.stop();
  window.history.replaceState({}, "", "/?project=p1");
  const again = await draw("projects-plan");
  expect(again.text()).toContain("Nothing planned yet");
  again.stop();
});

test("adding to the plan sends the kind, the days and the hours in minutes", async () => {
  window.history.replaceState({}, "", "/?project=p1");
  server = serve({ ...planRoutes(), "POST /api/projects/p1/tasks": {} });
  const screen = await draw("projects-plan");
  await press("Add to the plan");
  type(field("What it is"), "Tile the floor");
  type(field("Starts"), "2026-11-16");
  type(field("Working days"), "3");
  type(field("Hours expected"), "12.5");
  choose(field<HTMLSelectElement>("Inside"), "t1");
  await press("Add it");
  expect(
    JSON.parse(
      server.calls.find(
        (c) => c.method === "POST" && c.path === "/api/projects/p1/tasks",
      )?.body ?? "{}",
    ),
  ).toEqual({
    subject: "Tile the floor",
    type: "task",
    startsOn: "2026-11-16",
    durationDays: 3,
    parentId: "t1",
    estimateMinutes: 750,
  });
  screen.stop();
});

test("a task opens on what it waits on, what happened, and who is on it", async () => {
  window.history.replaceState({}, "", "/?project=p1");
  server = serve({
    ...planRoutes(),
    "PATCH /api/projects/tasks/t2": {},
    "DELETE /api/projects/relations/r1": {},
    "POST /api/projects/tasks/x8/relations": {},
    "POST /api/projects/tasks/t2/comments": {},
    "POST /api/projects/tasks/t2/watchers": {},
  });
  const screen = await draw("projects-plan");
  await press("Fit the cabinets", screen.node);
  const text = document.body.textContent ?? "";
  expect(text).toContain("waits on (+2 days)");
  expect(text).toContain("SUPPLY-7");
  expect(text).toContain("another job");
  expect(text).toContain("a task that has since gone");
  expect(text).toContain("The worktop is on order.");
  expect(text).toContain("changed the start and who is on it");

  choose(field<HTMLSelectElement>("Priority"), "4");
  await settle();
  expect(
    server.calls
      .filter((c) => c.method === "PATCH")
      .map((c) => JSON.parse(c.body ?? "{}")),
  ).toContainEqual({
    priority: 4,
  });

  await act(async () =>
    [...document.body.querySelectorAll("button")]
      .find((b) => b.textContent === "Unlink")
      ?.click(),
  );
  await settle();
  expect(
    server.calls.some(
      (c) => c.method === "DELETE" && c.path === "/api/projects/relations/r1",
    ),
  ).toBe(true);

  type(field("Working days between"), "1");
  type(field("This waits on…"), "el");
  await settle();
  await press("Wait on this");
  expect(
    JSON.parse(
      server.calls.find((c) => c.path === "/api/projects/tasks/x8/relations")
        ?.body ?? "{}",
    ),
  ).toEqual({ kind: "precedes", toTaskId: "t2", lagDays: 1 });

  type(field("Say something"), "Delivery moved to Friday");
  await press("Post");
  expect(
    JSON.parse(
      server.calls.find((c) => c.path === "/api/projects/tasks/t2/comments")
        ?.body ?? "{}",
    ),
  ).toEqual({ body: "Delivery moved to Friday" });

  await press("Watch this");
  expect(
    server.calls.some(
      (c) =>
        c.method === "POST" && c.path === "/api/projects/tasks/t2/watchers",
    ),
  ).toBe(true);
  screen.stop();
});

const week = { "/api/projects/week": { from: "2026-11-30", to: "2026-12-04" } };

test("the planner says who is over this week, and what to move to fit it", async () => {
  server = serve({
    ...week,
    "/api/projects/planner": {
      workingDays: 5,
      capacityMinutes: 2_400,
      people: [
        {
          userId: "u1",
          name: "Dana Reyes",
          bookedMinutes: 3_000,
          loggedMinutes: 600,
          overBy: 600,
          tasks: [
            task({
              id: "t1",
              subject: "Strip out the old units",
              estimateMinutes: 480,
              startsOn: "2026-11-30",
            }),
            task({
              id: "t2",
              subject: "Fit the cabinets",
              estimateMinutes: 1_200,
              startsOn: "2026-12-01",
            }),
          ],
        },
        {
          userId: "u2",
          name: "Sam Ortiz",
          bookedMinutes: 1_200,
          loggedMinutes: 0,
          overBy: 0,
          tasks: [],
        },
      ],
      unassigned: [task({ id: "t9" }), task({ id: "t8" })],
    },
    "PATCH /api/projects/tasks/t2": {},
  });
  const screen = await draw("projects-planner");
  expect(
    server.calls.find((c) => c.path === "/api/projects/planner")?.url,
  ).toBe("/api/projects/planner?from=2026-11-30&to=2026-12-04");
  const text = screen.text();
  expect(text).toContain("5 working days · 40.0h each");
  expect(text).toContain("Dana Reyes");
  expect(text).toContain("50.0h");
  expect(text).toContain("2 dated tasks with nobody on them.");
  await press("What to move", screen.node);
  expect(screen.text()).toContain("Dana Reyes is 10.0h over");
  // Heaviest first: the cabinets recover the whole ten hours.
  const pushes = [...screen.node.querySelectorAll("button")].filter(
    (b) => b.textContent === "Push out a week",
  );
  await act(async () => pushes[0]?.click());
  await settle();
  expect(
    JSON.parse(server.calls.find((c) => c.method === "PATCH")?.body ?? "{}"),
  ).toEqual({
    startsOn: "2026-12-08",
  });
  screen.stop();
});

test("an empty week on the planner says how somebody gets onto it", async () => {
  server = serve({
    ...week,
    "/api/projects/planner": {
      workingDays: 5,
      capacityMinutes: 2_400,
      people: [],
      unassigned: [],
    },
  });
  const screen = await draw("projects-planner");
  expect(screen.text()).toContain("Nobody is booked in this window");
  screen.stop();
});

function timeRoutes(over: Record<string, unknown> = {}) {
  return {
    ...week,
    "/api/projects": { projects: jobs, total: jobs.length },
    "/api/projects/people": {
      people: [
        { userId: "u1", name: "Dana Reyes" },
        { userId: "u2", name: "Sam Ortiz" },
      ],
    },
    "/api/projects/p1/tasks": {
      tasks: [{ id: "t1", subject: "Strip out the old units" }],
    },
    "/api/projects/time/mine": {
      entries: [
        {
          entry: {
            id: "e1",
            spentOn: "2026-12-01T00:00:00.000Z",
            minutes: 90,
            comment: "Measured up",
            billable: true,
          },
          projectKey: "KITCHEN",
          taskSubject: "Strip out the old units",
        },
      ],
      totalMinutes: 90,
    },
    "/api/projects/time": {
      entries: [
        {
          entry: {
            id: "e2",
            spentOn: "2026-12-02T00:00:00.000Z",
            minutes: 240,
            comment: null,
            billable: true,
            costCents: 8_000,
            chargeCents: 20_000,
            invoiceLineId: null,
          },
          projectKey: "LOFT",
          taskSubject: null,
          personName: "Sam Ortiz",
        },
      ],
      totals: {
        minutes: 240,
        costCents: 8_000,
        chargeCents: 20_000,
        unbilledCents: 20_000,
      },
    },
    ...over,
  };
}

test("my hours list what I logged, and logging one sends the job, the task and the minutes", async () => {
  server = serve({
    ...timeRoutes(),
    "POST /api/projects/time": {
      budget: { plannedCents: 1_000_000, actualCents: 410_000, overByCents: 0 },
    },
  });
  const screen = await draw("projects-time");
  expect(screen.text()).toContain("1.5h between those dates");
  expect(screen.text()).toContain("KITCHEN");
  const job = screen.node.querySelector<HTMLSelectElement>(
    '[aria-label="Project"]',
  );
  if (!job) throw new Error("no job picker");
  choose(job, "p1");
  await settle();
  choose(field<HTMLSelectElement>("Task"), "t1");
  choose(field<HTMLSelectElement>("Who"), "u2");
  type(field("Day"), "2026-12-03");
  type(field("Minutes"), "45");
  type(field("What you did"), "Ordered the worktop");
  await press("Log it", screen.node);
  expect(
    JSON.parse(
      server.calls.find(
        (c) => c.method === "POST" && c.path === "/api/projects/time",
      )?.body ?? "{}",
    ),
  ).toEqual({
    projectId: "p1",
    taskId: "t1",
    spentOn: "2026-12-03",
    comment: "Ordered the worktop",
    minutes: 45,
    userId: "u2",
  });
  expect(screen.text()).toContain("$4,100.00 spent of $10,000.00 planned.");
  screen.stop();
});

test("an hour is corrected, made unbillable, or removed after asking", async () => {
  server = serve({
    ...timeRoutes(),
    "PATCH /api/projects/time/e1": {},
    "DELETE /api/projects/time/e1": {},
  });
  const screen = await draw("projects-time");
  const label =
    screen.node
      .querySelector('[aria-label^="Billable on"]')
      ?.getAttribute("aria-label") ?? "";
  const day = label.replace("Billable on ", "");
  const hoursBox = screen.node.querySelector<HTMLInputElement>(
    `[aria-label="Hours on ${day}"]`,
  );
  if (!hoursBox) throw new Error("no hours box");
  await act(async () => {
    hoursBox.value = "2";
    hoursBox.dispatchEvent(new FocusEvent("focusout", { bubbles: true }));
  });
  await settle();
  await press("Yes", screen.node);
  const patches = server.calls
    .filter((c) => c.method === "PATCH")
    .map((c) => JSON.parse(c.body ?? "{}"));
  expect(patches).toContainEqual({ minutes: 120 });
  expect(patches).toContainEqual({ billable: false });

  await press("Remove", screen.node);
  expect(document.body.textContent).toContain(
    "An hour already on an invoice is refused",
  );
  await press("Remove it");
  expect(
    server.calls.some(
      (c) => c.method === "DELETE" && c.path === "/api/projects/time/e1",
    ),
  ).toBe(true);
  screen.stop();
});

test("everyone's hours add up what they cost, what they are worth and what is still to bill", async () => {
  server = serve(timeRoutes());
  const screen = await draw("projects-time");
  const whose = screen.node.querySelector<HTMLSelectElement>(
    '[aria-label="Whose hours"]',
  );
  if (!whose) throw new Error("no whose select");
  choose(whose, "everyone");
  await settle();
  const text = screen.text();
  expect(text).toContain("Sam Ortiz");
  expect(text).toContain("$80.00");
  expect(text).toContain("Still to bill");
  expect(text).toContain("$200.00");

  const which = screen.node.querySelector<HTMLSelectElement>(
    '[aria-label="Which hours"]',
  );
  if (!which) throw new Error("no which select");
  choose(which, "unbilled");
  const person = screen.node.querySelector<HTMLSelectElement>(
    '[aria-label="Which person"]',
  );
  if (!person) throw new Error("no person select");
  choose(person, "u2");
  await settle();
  expect(server.calls.map((c) => c.url)).toContain(
    "/api/projects/time?from=2026-11-30&to=2026-12-04&userId=u2&unbilled=yes",
  );
  screen.stop();
});

test("the calendar puts every job's dated work on its days, four weeks at a time", async () => {
  server = serve({
    "/api/projects/calendar": (_call: unknown, url: URL) => {
      const from = url.searchParams.get("from") ?? "";
      const plus = (n: number) => {
        const d = new Date(`${from}T00:00:00Z`);
        d.setUTCDate(d.getUTCDate() + n);
        return d.toISOString().slice(0, 10);
      };
      return {
        tasks: [
          {
            id: "t1",
            subject: "Fit the cabinets",
            type: "task",
            projectKey: "KITCHEN",
            startsOn: plus(1),
            endsOn: plus(3),
            percentComplete: 0,
          },
          {
            id: "t3",
            subject: "Handover",
            type: "milestone",
            projectKey: null,
            startsOn: plus(4),
            endsOn: plus(4),
            percentComplete: 0,
          },
        ],
      };
    },
  });
  const screen = await draw("projects-calendar");
  const text = screen.text();
  expect(text).toContain("KITCHEN Fit the cabinets");
  expect(text).toContain("◆ Handover");
  expect(text).toContain("today");
  expect(
    screen.node.querySelectorAll('[title="KITCHEN Fit the cabinets"]').length,
  ).toBe(3);
  const first = server.calls[0]?.url ?? "";
  await press("On four weeks", screen.node);
  await press("Back four weeks", screen.node);
  await press("This week", screen.node);
  const asked = server.calls.map((c) => c.url);
  expect(new Set(asked).size).toBe(2);
  expect(asked[0]).toBe(first);
  screen.stop();
});

test("four empty weeks on the calendar say what puts something there", async () => {
  server = serve({ "/api/projects/calendar": { tasks: [] } });
  const screen = await draw("projects-calendar");
  expect(screen.text()).toContain("Nothing dated in these four weeks");
  screen.stop();
});

function moneyRoutes(over: Record<string, unknown> = {}) {
  return {
    "/api/projects/money": {
      projects: [
        {
          id: "p1",
          name: "Kitchen refit",
          key: "KITCHEN",
          labourCents: 300_000,
          unbilledCents: 42_000,
          costCents: 100_000,
          plannedCents: 1_000_000,
        },
        {
          id: "p2",
          name: "Loft conversion",
          key: "LOFT",
          labourCents: 500_000,
          unbilledCents: 0,
          costCents: 120_000,
          plannedCents: 500_000,
        },
        {
          id: "p3",
          name: "Garden wall",
          key: "WALL",
          labourCents: 20_000,
          unbilledCents: 0,
          costCents: 0,
          plannedCents: 0,
        },
      ],
    },
    "/api/projects/people": { people: [{ userId: "u1", name: "Dana Reyes" }] },
    "/api/projects/cost-types": {
      costTypes: [{ id: "ct1", name: "Skip hire" }],
    },
    "/api/projects/p1/budgets": {
      budgets: [
        {
          id: "b1",
          name: "Quote",
          pricedOn: "2026-10-20T00:00:00.000Z",
          plannedLabourCents: 800_000,
          plannedUnitCents: 200_000,
          lines: [
            { kind: "labour", userId: "u1", costTypeId: null, quantity: 6_000 },
            { kind: "units", userId: null, costTypeId: "ct1", quantity: 2_000 },
          ],
        },
      ],
    },
    "/api/projects/p3/budgets": { budgets: [] },
    ...over,
  };
}

test("the money screen sets what each job planned against what it has spent", async () => {
  server = serve(moneyRoutes());
  const screen = await draw("projects-money");
  const text = screen.text();
  expect(text).toContain("$10,000.00");
  expect(text).toContain("$420.00");
  expect(text).toContain("40%");
  expect(text).toContain("124%");
  expect(text).toContain("set a budget");
  screen.stop();
});

test("a job with no budget is given one, priced in hours and units", async () => {
  server = serve({ ...moneyRoutes(), "POST /api/projects/p3/budgets": {} });
  const screen = await draw("projects-money");
  await act(async () =>
    screen.node
      .querySelector<HTMLButtonElement>(
        '[aria-label="set a budget — budget for WALL"]',
      )
      ?.click(),
  );
  await settle();
  expect(document.body.textContent).toContain("Budget for WALL");
  type(field("Called"), "Estimate");
  type(field("Priced on"), "2026-12-01");
  const qty = document.body.querySelector<HTMLInputElement>(
    '[aria-label="Line 1 quantity"]',
  );
  if (!qty) throw new Error("no quantity");
  type(qty, "7.5");
  await press("Another line");
  const kind = document.body.querySelector<HTMLSelectElement>(
    '[aria-label="Line 2 kind"]',
  );
  if (!kind) throw new Error("no kind");
  choose(kind, "units");
  const cost = document.body.querySelector<HTMLSelectElement>(
    '[aria-label="Line 2 cost"]',
  );
  if (!cost) throw new Error("no cost");
  choose(cost, "ct1");
  const qty2 = document.body.querySelector<HTMLInputElement>(
    '[aria-label="Line 2 quantity"]',
  );
  if (!qty2) throw new Error("no second quantity");
  type(qty2, "1.25");
  await press("Save the budget");
  expect(
    JSON.parse(server.calls.find((c) => c.method === "POST")?.body ?? "{}"),
  ).toEqual({
    name: "Estimate",
    pricedOn: "2026-12-01",
    lines: [
      { kind: "labour", quantity: 450, userId: "*" },
      { kind: "units", quantity: 1_250, costTypeId: "ct1" },
    ],
  });
  /*
   * The dialog stays open on purpose, and the figure stayed in it: a second
   * press of the same button added the same budget again. The form is empty
   * after a save, which is what shuts the button.
   */
  await settle();
  expect(
    document.body.querySelector<HTMLInputElement>(
      '[aria-label="Line 1 quantity"]',
    )?.value,
  ).toBe("");
  expect(document.body.querySelector('[aria-label="Line 2 quantity"]')).toBe(
    null,
  );
  const again = [...document.body.querySelectorAll("button")].find(
    (b) => b.textContent === "Save the budget",
  );
  expect(again?.disabled).toBe(true);
  again?.click();
  await settle();
  expect(server.calls.filter((c) => c.method === "POST")).toHaveLength(1);
  screen.stop();
});

test("a budget already on a job is corrected in one step, or removed after asking", async () => {
  server = serve({
    ...moneyRoutes(),
    "POST /api/projects/budgets/b1/replace": {},
    "DELETE /api/projects/budgets/b1": {},
  });
  const screen = await draw("projects-money");
  await act(async () =>
    screen.node
      .querySelector<HTMLButtonElement>(
        '[aria-label="40% — budget for KITCHEN"]',
      )
      ?.click(),
  );
  await settle();
  expect(document.body.textContent).toContain("Quote");
  await press("Correct");
  expect(
    document.body.querySelector<HTMLInputElement>(
      '[aria-label="Line 1 quantity"]',
    )?.value,
  ).toBe("100");
  await press("Save the correction");
  expect(
    JSON.parse(
      server.calls.find((c) => c.path === "/api/projects/budgets/b1/replace")
        ?.body ?? "{}",
    ),
  ).toEqual({
    name: "Quote",
    pricedOn: "2026-10-20",
    lines: [
      { kind: "labour", quantity: 6_000, userId: "u1" },
      { kind: "units", quantity: 2_000, costTypeId: "ct1" },
    ],
  });

  await press("Remove");
  await press("Remove the budget");
  expect(
    server.calls.some(
      (c) => c.method === "DELETE" && c.path === "/api/projects/budgets/b1",
    ),
  ).toBe(true);
  screen.stop();
});

test("no jobs to cost is said, and a refused money screen says why", async () => {
  server = serve({ "/api/projects/money": { projects: [] } });
  const screen = await draw("projects-money");
  expect(screen.text()).toContain("No jobs to cost yet");
  screen.stop();
  server.restore();
  server = serve({
    "/api/projects/money": new Refusal(403, "Money is for the owner."),
  });
  const refused = await draw("projects-money");
  expect(refused.text()).toContain("Money is for the owner.");
  refused.stop();
});

function settingsRoutes(over: Record<string, unknown> = {}) {
  return {
    "/api/projects": { projects: jobs, total: jobs.length },
    "/api/projects/settings/calendar": {
      calendar: { weekdays: [1, 2, 3, 4, 5], holidays: ["2026-12-25"] },
    },
    "/api/projects/settings/rates": {
      rates: [
        {
          id: "rt1",
          userId: "*",
          validFrom: "2026-01-01T00:00:00.000Z",
          costCents: 2_500,
          chargeCents: 6_000,
        },
        {
          id: "rt2",
          userId: "u9",
          validFrom: "2026-06-01T00:00:00.000Z",
          costCents: 3_000,
          chargeCents: 7_500,
        },
      ],
    },
    "/api/projects/people": { people: [{ userId: "u1", name: "Dana Reyes" }] },
    "/api/accounts": {
      accounts: [{ id: "a1", name: "Subcontractors", code: "5100" }],
    },
    "/api/projects/cost-types": {
      costTypes: [
        {
          id: "ct1",
          name: "Skip hire",
          unit: "skip",
          unitCostCents: 18_000,
          unitChargeCents: 24_000,
        },
      ],
    },
    "/api/projects/schedules": {
      schedules: [
        {
          schedule: {
            id: "sc1",
            everyMonths: 3,
            everyWeeks: null,
            nextOn: "2027-01-04T00:00:00.000Z",
            lastRunOn: null,
            pausedAt: null,
          },
          templateName: "Boiler service",
          templateKey: "BOILER",
        },
        {
          schedule: {
            id: "sc2",
            everyMonths: null,
            everyWeeks: 1,
            nextOn: "2026-12-07T00:00:00.000Z",
            lastRunOn: "2026-11-30T00:00:00.000Z",
            pausedAt: "2026-12-01T00:00:00.000Z",
          },
          templateName: null,
          templateKey: null,
        },
      ],
    },
    ...over,
  };
}

test("settings show the working week, days shut, rates, costs and repeating jobs", async () => {
  server = serve(settingsRoutes());
  const screen = await draw("projects-settings");
  const text = screen.text();
  expect(text).toContain("Everybody");
  expect(text).toContain("Somebody who has left");
  expect(text).toContain("$25.00");
  expect(text).toContain("$75.00");
  expect(text).toContain("Skip hire");
  expect(text).toContain("$240.00");
  expect(text).toContain("every 3 months");
  expect(text).toContain("every week");
  expect(text).toContain("paused");
  expect(text).toContain("the job it copied has been deleted");
  expect(button("Mon", screen.node)?.getAttribute("aria-pressed")).toBe("true");
  expect(button("Sat", screen.node)?.getAttribute("aria-pressed")).toBe(
    "false",
  );
  screen.stop();
});

test("the working week and the days shut are saved whole", async () => {
  server = serve({
    ...settingsRoutes(),
    "PUT /api/projects/settings/calendar": {},
    "DELETE /api/projects/settings/calendar/holidays/2026-12-25": {},
  });
  const screen = await draw("projects-settings");
  await press("Sat", screen.node);
  type(field("Add a day off"), "2026-12-26");
  await settle();
  const puts = server.calls
    .filter((c) => c.method === "PUT")
    .map((c) => JSON.parse(c.body ?? "{}"));
  expect(puts).toContainEqual({
    weekdays: [1, 2, 3, 4, 5, 6],
    holidays: ["2026-12-25"],
  });
  expect(puts).toContainEqual({
    weekdays: [1, 2, 3, 4, 5],
    holidays: ["2026-12-25", "2026-12-26"],
  });
  const remove = screen.node.querySelector<HTMLButtonElement>(
    '[aria-label^="Remove Dec 25"]',
  );
  await act(async () => remove?.click());
  await settle();
  expect(
    server.calls.some(
      (c) => c.method === "DELETE" && c.path.endsWith("/holidays/2026-12-25"),
    ),
  ).toBe(true);
  screen.stop();
});

/** The card under a heading: the nearest box around it that holds a form. */
function card(within: ParentNode, heading: string): ParentNode {
  let at: Element | null =
    [...within.querySelectorAll("h2, h3")].find(
      (h) => h.textContent === heading,
    ) ?? null;
  while (at && !at.querySelector("label")) at = at.parentElement;
  if (!at) throw new Error(`no card headed ${heading}`);
  return at;
}

test("a rate, a cost and a repeating job each send what was typed, in cents", async () => {
  server = serve({
    ...settingsRoutes(),
    "POST /api/projects/settings/rates": {},
    "POST /api/projects/cost-types": {},
    "POST /api/projects/schedules": {},
    "PATCH /api/projects/schedules/sc1": {},
    "DELETE /api/projects/schedules/sc1": {},
  });
  const screen = await draw("projects-settings");
  const rateCard = card(screen.node, "What an hour costs");
  choose(field<HTMLSelectElement>("Who", rateCard), "u1");
  type(field("From", rateCard), "2027-01-01");
  type(field("Cost / hour", rateCard), "28");
  type(field("Charged / hour", rateCard), "65.50");
  await press("Set the rate", rateCard);
  expect(
    JSON.parse(
      server.calls.find(
        (c) => c.path === "/api/projects/settings/rates" && c.method === "POST",
      )?.body ?? "{}",
    ),
  ).toEqual({
    userId: "u1",
    validFrom: "2027-01-01",
    costCents: 2_800,
    chargeCents: 6_550,
  });

  const costCard = card(screen.node, "Things a job costs, other than time");
  choose(field<HTMLSelectElement>("Goes to", costCard), "a1");
  type(field("What", costCard), "Scaffold");
  type(field("One of it is", costCard), "week");
  type(field("Cost", costCard), "150");
  type(field("Charged", costCard), "210");
  await press("Add it", costCard);
  expect(
    JSON.parse(
      server.calls.find(
        (c) => c.path === "/api/projects/cost-types" && c.method === "POST",
      )?.body ?? "{}",
    ),
  ).toEqual({
    name: "Scaffold",
    unit: "week",
    unitCostCents: 15_000,
    unitChargeCents: 21_000,
    accountId: "a1",
  });

  const repeatCard = card(screen.node, "Jobs that come round again");
  choose(field<HTMLSelectElement>("Copy this job", repeatCard), "p1");
  choose(field<HTMLSelectElement>("How often", repeatCard), "1w");
  type(field("First one starts", repeatCard), "2027-01-04");
  await press("Add", repeatCard);
  expect(
    JSON.parse(
      server.calls.find(
        (c) => c.path === "/api/projects/schedules" && c.method === "POST",
      )?.body ?? "{}",
    ),
  ).toEqual({ templateProjectId: "p1", nextOn: "2027-01-04", everyWeeks: 1 });

  await press("Pause", screen.node);
  expect(
    JSON.parse(server.calls.find((c) => c.method === "PATCH")?.body ?? "{}"),
  ).toEqual({ paused: true });
  const removes = [...repeatCard.querySelectorAll("button")].filter(
    (b) => b.textContent?.trim() === "Remove",
  );
  await act(async () => removes[0]?.click());
  await press("Remove it");
  expect(
    server.calls.some(
      (c) => c.method === "DELETE" && c.path === "/api/projects/schedules/sc1",
    ),
  ).toBe(true);
  screen.stop();
});
