import "./index.css";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { api, listUi, may, money, registerScreen, ui } from "./runtime";

const {
  Button,
  Card,
  ConfirmButton,
  Dialog,
  Empty,
  ErrorNote,
  Field,
  Input,
  Loading,
  Page,
  PageActions,
  REFUSED,
  Row,
  SectionHeading,
  Select,
  StatFigure,
  Table,
  Toolbar,
  Warning,
  Writable,
  formatDate,
  formatMoney,
  muted,
} = ui;

const {
  useListState,
  useListQuery,
  Pagination,
  SortMenu,
  useColumns,
  ColumnsMenu,
  RecordPicker,
} = listUi;

/** Minutes are how the module stores effort; hours are how people say it. */
const hours = (minutes: number) => `${(minutes / 60).toFixed(1)}h`;

/**
 * Hours as somebody typed them, in minutes, or nothing when they cannot be
 * read. Read as hundredths of an hour and rounded once: "1,5" read as a
 * float was not a number, and was sent as no estimate at all.
 */
const typedMinutes = (typed: string): number | undefined => {
  const got = money.read(typed, "quantity", 2);
  return "value" in got ? Math.round((got.value * 60) / 100) : undefined;
};

/** A typed whole number, a count of days or minutes, or nothing. */
const typedWhole = (typed: string): number | undefined => {
  const got = money.read(typed, "quantity", 0);
  return "value" in got ? got.value : undefined;
};

/** 1 low, 2 normal, 3 high, 4 urgent — the column's own order. */
const PRIORITY_WORDS: [number, string][] = [
  [1, "Low"],
  [2, "Normal"],
  [3, "High"],
  [4, "Urgent"],
];

const STATUS_WORDS: Record<string, string> = {
  on_track: "On track",
  at_risk: "At risk",
  off_track: "Behind",
  finished: "Finished",
};

type Project = {
  id: string;
  name: string;
  key: string;
  status: string;
  statusNote: string | null;
  startsOn: string | null;
  endsOn: string | null;
  contactId: string | null;
  companyId: string | null;
  /** On the detail only, so the boxes can show who without a lookup. */
  contactName?: string | null;
  companyName?: string | null;
  classId: string | null;
  archivedAt: string | null;
  isTemplate: boolean;
  /** The job this one is part of, for a sub-project. */
  parentId: string | null;
  /** Absent on a job the list could not price; see the Budget column. */
  money?: { plannedCents: number; actualCents: number; overByCents: number };
};

type Task = {
  id: string;
  number: number;
  subject: string;
  type: string;
  statusId: string | null;
  assigneeId: string | null;
  parentId: string | null;
  startsOn: string | null;
  endsOn: string | null;
  durationDays: number | null;
  estimateMinutes: number | null;
  percentComplete: number;
  closedAt: string | null;
  description: string | null;
  /** 1 low, 2 normal, 3 high, 4 urgent. Ordered so a sort means something. */
  priority: number;
  scheduling: string;
  billable: boolean;
};

/**
 * Which project every screen below is looking at.
 *
 * Kept in the address rather than in React state, so a link to a board is a
 * link to *that* board. The SPA's own routing puts the id in the query string;
 * without this every screen would open on whichever project happened to be
 * first and somebody would send a colleague a link to the wrong job.
 */
function useProjectId(): [string | null, (id: string) => void] {
  const [id, setId] = useState<string | null>(
    new URLSearchParams(window.location.search).get("project"),
  );
  return [
    id,
    (next: string) => {
      const url = new URL(window.location.href);
      url.searchParams.set("project", next);
      window.history.replaceState({}, "", url);
      setId(next);
    },
  ];
}

/**
 * A choice on this screen, kept in the address bar.
 *
 * The same trick as the project id above, and for the same reason: the board
 * somebody saved and then picked went back to the status board on every
 * reload, so a saved board was a thing you had to choose again every time —
 * which is most of what saving one was for.
 */
function useUrlState(
  key: string,
  fallback: string,
): [string, (next: string) => void] {
  const [value, setValue] = useState(
    () => new URLSearchParams(window.location.search).get(key) ?? fallback,
  );
  return [
    value,
    (next: string) => {
      const url = new URL(window.location.href);
      if (next) url.searchParams.set(key, next);
      else url.searchParams.delete(key);
      window.history.replaceState({}, "", url);
      setValue(next);
    },
  ];
}

/** Every current job, for the pickers. The list screen pages on its own. */
function useProjects() {
  return useQuery({
    queryKey: ["projects", "current"],
    queryFn: () => api<{ projects: Project[] }>("/api/projects"),
  });
}

/** A project has to be chosen before the rest of a screen means anything. */
function ProjectPicker({
  value,
  onChange,
}: {
  value: string | null;
  onChange: (id: string) => void;
}) {
  const { data } = useProjects();
  const list = data?.projects ?? [];
  if (!list.length) return null;
  return (
    <Select
      value={value ?? ""}
      onChange={(e) => onChange(e.currentTarget.value)}
      aria-label="Project"
      // Sized to its content rather than filling the toolbar: a job picker as
      // wide as the page reads as the page's subject, not as a control.
      className="max-w-[22rem]"
    >
      <option value="">Choose a job…</option>
      {list.map((p) => (
        <option key={p.id} value={p.id}>
          {p.key} — {p.name}
        </option>
      ))}
    </Select>
  );
}

// --- projects ---------------------------------------------------------------

/**
 * Where a job stands against its budget, on the list rather than only in the
 * moment somebody spends the money.
 *
 * The warning this module already had arrives on the screen of whoever records
 * a cost or an hour, at the instant they record it. That is the right place for
 * it and it is not enough: in a firm of nine the person on site is rarely the
 * person watching the money, and nothing ever reached them. This is the column
 * they can look at.
 *
 * Three states, deliberately. A job **over** its budget says by how much,
 * because "over" without a number is an alarm nobody can act on. A job **with**
 * a budget shows what is left, which is the figure somebody planning next week
 * actually wants. A job with **no** budget says so plainly and is not styled as
 * a problem — most jobs in a business that does not budget would otherwise
 * light up, and a list where everything is flagged flags nothing.
 */
function BudgetCell({ money }: { money?: Project["money"] }) {
  if (!money || !money.plannedCents) {
    return <span style={muted}>No budget</span>;
  }
  if (money.overByCents) {
    return (
      <span style={{ color: "var(--text-danger)" }}>
        {formatMoney(money.overByCents)} over
      </span>
    );
  }
  return (
    <span style={muted}>
      {formatMoney(money.plannedCents - money.actualCents)} left
    </span>
  );
}

/**
 * Starting a job from one the business starts jobs from.
 *
 * The audit's third open item. A cadence schedules a job every month or
 * quarter; a new customer arriving is not a cadence, and the only thing that
 * existed was a copy button on a single job which meant picking out of every
 * job the business had ever run and then correcting the name, the key and the
 * dates by hand.
 *
 * The pieces were all there and none of them reachable: `isTemplate` on the
 * project, `?templates=only` on the list, and a copy route that already shifts
 * every date by the gap between the old start and the new one and already
 * accepts the customer. This is the screen that joins them up.
 */
function StartFromTemplate({
  open,
  onClose,
  onStarted,
}: {
  open: boolean;
  onClose: () => void;
  onStarted: () => void;
}) {
  const [from, setFrom] = useState("");
  const [form, setForm] = useState({
    name: "",
    key: "",
    startsOn: ui.businessToday(),
    contactId: "",
  });

  const templates = useQuery({
    queryKey: ["projects", "templates"],
    enabled: open,
    queryFn: () => api<{ projects: Project[] }>("/api/projects?templates=only"),
  });
  // Who it is for, searched as it is typed rather than read from a list that
  // stops at a thousand customers.
  const [forWhom, setForWhom] = useState<{ id: string; name: string } | null>(
    null,
  );

  const start = useMutation({
    mutationFn: () =>
      api(`/api/projects/${from}/copy`, {
        method: "POST",
        body: JSON.stringify({
          name: form.name,
          key: form.key,
          startsOn: form.startsOn,
          ...(form.contactId ? { contactId: form.contactId } : {}),
        }),
      }),
    onSuccess: () => {
      onStarted();
      onClose();
    },
  });

  const list = templates.data?.projects ?? [];

  return (
    <Dialog title="Start a job from a template" open={open} onClose={onClose}>
      {templates.isLoading ? (
        <Loading />
      ) : !list.length ? (
        <Empty title="No templates yet">
          Open a job you run again and again and choose "Keep this as a
          template". Its tasks, phases and dates come across every time you
          start one from it.
        </Empty>
      ) : (
        <>
          <Field label="Start from">
            <Select
              value={from}
              onChange={(e) => setFrom(e.currentTarget.value)}
            >
              <option value="">Choose a template…</option>
              {list.map((t) => (
                <option key={t.id} value={t.id}>
                  {t.key} — {t.name}
                </option>
              ))}
            </Select>
          </Field>
          <div className="mt-(--gap-stack) grid gap-(--gap-toolbar) sm:grid-cols-2">
            <Field label="Called">
              <Input
                value={form.name}
                onChange={(e) =>
                  setForm({ ...form, name: e.currentTarget.value })
                }
              />
            </Field>
            <Field label="Key" hint="Prefixes every task, like KITCHEN-14.">
              <Input
                value={form.key}
                onChange={(e) =>
                  setForm({
                    ...form,
                    key: e.currentTarget.value.toUpperCase(),
                  })
                }
              />
            </Field>
            <Field
              label="Starts"
              hint="Every date in the template moves by the same number of days."
            >
              <Input
                type="date"
                value={form.startsOn}
                onChange={(e) =>
                  setForm({ ...form, startsOn: e.currentTarget.value })
                }
              />
            </Field>
            <Field label="For">
              <RecordPicker
                path="/api/contacts"
                resource="contacts"
                noun="contact"
                clearLabel="Nobody yet"
                value={forWhom}
                onChange={(picked) => {
                  setForWhom(
                    picked ? { id: picked.id, name: picked.name } : null,
                  );
                  setForm({ ...form, contactId: picked?.id ?? "" });
                }}
              />
            </Field>
          </div>
          {start.error ? <ErrorNote error={start.error} /> : null}
          <Toolbar className="mt-(--gap-stack)">
            <Button
              disabled={
                !from ||
                !form.name.trim() ||
                !form.key.trim() ||
                start.isPending
              }
              needs={{ projects: ["create"] }}
              onClick={() => start.mutate()}
            >
              Start the job
            </Button>
            <Button variant="secondary" onClick={onClose}>
              Cancel
            </Button>
          </Toolbar>
        </>
      )}
    </Dialog>
  );
}

function ProjectsScreen() {
  const qc = useQueryClient();
  /**
   * Archived jobs are hidden until asked for, and until now could not be asked
   * for: `?archived=yes` was accepted by the route and sent by nothing, so
   * archiving a job — once there was a button for it — would have made it
   * vanish with no way back.
   *
   * In the address rather than in state, so "the archived list" is a link
   * somebody can send.
   */
  const [showing_, setShowingArchived] = useUrlState("archived", "");
  const showArchived = showing_ === "yes";

  // Matches the server's own default when no sort is sent at all — the old
  // screen ordered by when the job was made, newest first.
  const state = useListState({ sort: "createdAt", order: "desc" });
  /*
   * The address stays the truth for the archived toggle, so "the archived
   * list" is still a link somebody can send; the list state is what the query
   * is built from. Realigned during render rather than in the toggle handler,
   * so a sent link opens on the archived list from its first paint — and any
   * change of it goes back to page one, because setFilter does.
   */
  if ((state.filters.archived === "yes") !== showArchived) {
    state.setFilter({ archived: showArchived ? "yes" : undefined });
  }

  const { rows, total, paginated, isLoading, error } = useListQuery<Project>(
    "projects",
    state,
  );
  /*
   * The job itself is fixed — it is the only way into a project from here. A
   * business that runs jobs without dates reads two empty columns; one that
   * does not put money on a job reads a third.
   */
  const columns = useColumns("projects", [
    { field: "name", label: "Job", fixed: true },
    { field: "status", label: "Status" },
    { field: "budget", label: "Budget" },
    { field: "startsOn", label: "From" },
    { field: "endsOn", label: "To" },
  ]);
  const [open, setOpen] = useState(false);
  const [fromTemplate, setFromTemplate] = useState(false);
  const [showing, setShowing] = useState<Project | null>(null);
  const [form, setForm] = useState({ name: "", key: "" });

  const create = useMutation({
    mutationFn: () =>
      api("/api/projects", { method: "POST", body: JSON.stringify(form) }),
    onSuccess: () => {
      setOpen(false);
      setForm({ name: "", key: "" });
      qc.invalidateQueries({ queryKey: ["projects"] });
    },
  });

  if (isLoading) return <Loading />;
  if (error) return <ErrorNote error={error} />;

  return (
    <Page>
      {/* The primary actions go in the page's own title line, where every
          screen's do. Showing the archived list is a filter, so it sits with
          the search and the sort instead. */}
      <PageActions>
        {/* Both make a project, which a reader may not; they opened forms
            that were refused on save. */}
        <Button
          variant="secondary"
          needs={{ projects: ["create"] }}
          onClick={() => setFromTemplate(true)}
        >
          Start from a template
        </Button>
        <Button needs={{ projects: ["create"] }} onClick={() => setOpen(true)}>
          New project
        </Button>
      </PageActions>

      <StartFromTemplate
        open={fromTemplate}
        onClose={() => setFromTemplate(false)}
        onStarted={() => qc.invalidateQueries({ queryKey: ["projects"] })}
      />

      <Toolbar>
        <Input
          value={state.q}
          className="max-w-sm"
          placeholder="Search jobs"
          aria-label="Search jobs"
          onChange={(e) => state.setQ(e.currentTarget.value)}
        />
        <SortMenu
          state={state}
          fields={[
            { field: "createdAt", label: "Started", order: "desc" },
            { field: "name", label: "Name", order: "asc" },
            { field: "key", label: "Key", order: "asc" },
            { field: "startsOn", label: "From date", order: "asc" },
          ]}
        />
        <Button
          variant="secondary"
          onClick={() => setShowingArchived(showArchived ? "" : "yes")}
        >
          {showArchived ? "Show current jobs" : "Show archived"}
        </Button>
        <ColumnsMenu state={columns} />
      </Toolbar>

      {rows.length === 0 && state.q ? (
        <Empty title="Nothing matches">Try a different search.</Empty>
      ) : rows.length === 0 && showArchived ? (
        <Empty title="Nothing archived">
          Jobs put away appear here, and can be put back.
        </Empty>
      ) : rows.length === 0 ? (
        <Empty title="No jobs yet">
          A project is a piece of work you are doing for somebody, with a start,
          an end and money attached.
        </Empty>
      ) : (
        <>
          <Table
            headers={[
              "Job",
              ...(columns.shown("status") ? ["Status"] : []),
              ...(columns.shown("budget") ? ["Budget"] : []),
              ...(columns.shown("startsOn") ? ["From"] : []),
              ...(columns.shown("endsOn") ? ["To"] : []),
            ]}
          >
            {rows.map((p) => (
              <Row key={p.id}>
                <td>
                  {/*
                   * Enough of a target to hit, which a line of text is not.
                   *
                   * `p-0` left the button exactly as tall as its own text —
                   * about 16px, under the 24 WCAG 2.2 asks for — and this is
                   * the only way into a project from the list. The padding is
                   * vertical only, so nothing moves sideways and the column
                   * still reads as text.
                   */}
                  <button
                    type="button"
                    onClick={() => setShowing(p)}
                    className="min-h-6 cursor-pointer px-0 py-1 text-left"
                  >
                    <span style={muted}>{p.key}</span> {p.name}
                  </button>
                </td>
                {columns.shown("status") ? (
                  <td>{STATUS_WORDS[p.status] ?? p.status}</td>
                ) : null}
                {columns.shown("budget") ? (
                  <td>
                    <BudgetCell money={p.money} />
                  </td>
                ) : null}
                {columns.shown("startsOn") ? (
                  <td>{formatDate(p.startsOn)}</td>
                ) : null}
                {columns.shown("endsOn") ? (
                  <td>{formatDate(p.endsOn)}</td>
                ) : null}
              </Row>
            ))}
          </Table>
          {paginated ? <Pagination state={state} total={total} /> : null}
        </>
      )}

      {showing ? (
        <ProjectDetail project={showing} onClose={() => setShowing(null)} />
      ) : null}

      <Dialog title="New project" open={open} onClose={() => setOpen(false)}>
        <Field label="Name">
          <Input
            value={form.name}
            onChange={(e) => setForm({ ...form, name: e.currentTarget.value })}
          />
        </Field>
        <Field
          label="Key"
          hint="The short form that prefixes every task, like KITCHEN-14."
        >
          <Input
            value={form.key}
            onChange={(e) =>
              setForm({ ...form, key: e.currentTarget.value.toUpperCase() })
            }
          />
        </Field>
        {create.error ? <ErrorNote error={create.error} /> : null}
        <Toolbar className="mt-(--gap-stack)">
          <Button
            needs={{ projects: ["create"] }}
            onClick={() => create.mutate()}
          >
            Create
          </Button>
          <Button variant="secondary" onClick={() => setOpen(false)}>
            Cancel
          </Button>
        </Toolbar>
      </Dialog>
    </Page>
  );
}

/**
 * Money spent on a job that is not somebody's time.
 *
 * Recording one posts a balanced journal entry carrying the project's
 * accounting class — so this small form is the thing that makes "did the
 * kitchen job make money" answerable from the profit and loss. The route
 * existed from the first commit with no way to reach it, which meant the
 * connection the whole module is built around could not be used.
 */
/** Where a job stands after the cost or the hour just recorded against it. */
type BudgetPosition = {
  plannedCents: number;
  actualCents: number;
  overByCents: number;
};

function BudgetNote({ position }: { position: BudgetPosition | null }) {
  if (!position) return null;
  return position.overByCents ? (
    <Warning>
      That takes this job {formatMoney(position.overByCents)} over its budget —{" "}
      {formatMoney(position.actualCents)} spent against{" "}
      {formatMoney(position.plannedCents)} planned.
    </Warning>
  ) : (
    <p className="text-sm" style={muted}>
      {position.plannedCents
        ? `${formatMoney(position.actualCents)} spent of ${formatMoney(position.plannedCents)} planned.`
        : `${formatMoney(position.actualCents)} spent; this job has no budget.`}
    </p>
  );
}

function ProjectCosts({ projectId }: { projectId: string }) {
  const qc = useQueryClient();
  const [form, setForm] = useState({ costTypeId: "", units: "1", spentOn: "" });

  const costs = useQuery({
    queryKey: ["projects", "costs", projectId],
    queryFn: () =>
      api<{
        costs: {
          cost: {
            id: string;
            spentOn: string;
            costCents: number;
            unitsMilli: number;
          };
          typeName: string | null;
          unit: string | null;
        }[];
        totalCents: number;
      }>(`/api/projects/${projectId}/costs`),
  });

  const types = useQuery({
    queryKey: ["projects", "cost-types"],
    queryFn: () =>
      api<{ costTypes: { id: string; name: string; unit: string }[] }>(
        "/api/projects/cost-types",
      ),
  });

  /**
   * Where the job stands after the last thing recorded.
   *
   * Told, not asked: a business of nine buying materials it needs should not
   * be stopped by a workflow, and the answer arrives with the cost that caused
   * it rather than on a report somebody reads next month.
   */
  const [position, setPosition] = useState<BudgetPosition | null>(null);

  const add = useMutation({
    mutationFn: () => {
      // Thousandths, so half a day of scaffold is exact rather than 0.5.
      // Read as that whole number, and refused rather than sent as none.
      const units = money.read(form.units || "0", "quantity");
      if ("reason" in units) throw new Error(units.reason);
      return api<{
        budget: {
          plannedCents: number;
          actualCents: number;
          overByCents: number;
        };
      }>("/api/projects/costs", {
        method: "POST",
        body: JSON.stringify({
          projectId,
          costTypeId: form.costTypeId,
          spentOn: form.spentOn || ui.businessToday(),
          unitsMilli: units.value,
        }),
      });
    },
    onSuccess: (result) => {
      setForm({ ...form, units: "1" });
      setPosition(result.budget);
      qc.invalidateQueries({ queryKey: ["projects", "costs", projectId] });
      qc.invalidateQueries({ queryKey: ["projects", "budgets", projectId] });
    },
  });

  return (
    <div className="flex flex-col gap-(--gap-toolbar)">
      <BudgetNote position={position} />

      {/*
        The error branch sits above the empty one, here and everywhere else on
        this screen, because "nothing" is only true once the answer has
        arrived. A request that failed carries no costs either, so this told a
        builder their job had cost nothing but hours — on the screen the whole
        module's "did this job pay" argument is built from.
      */}
      {costs.error ? (
        <Warning>This job's costs did not load. Try again in a moment.</Warning>
      ) : costs.data?.costs.length ? (
        <Table
          headers={["Day", "What", "How many", { label: "Cost", money: true }]}
        >
          {costs.data.costs.map((r) => (
            <Row key={r.cost.id}>
              <td>{formatDate(r.cost.spentOn)}</td>
              <td>{r.typeName ?? "—"}</td>
              <td>
                {(r.cost.unitsMilli / 1000).toFixed(2)} {r.unit ?? ""}
              </td>
              <td>{formatMoney(r.cost.costCents)}</td>
            </Row>
          ))}
        </Table>
      ) : (
        <p style={muted}>Nothing but time so far.</p>
      )}

      {types.data?.costTypes.length ? (
        <Toolbar>
          <Field label="What">
            <Select
              value={form.costTypeId}
              onChange={(e) =>
                setForm({ ...form, costTypeId: e.currentTarget.value })
              }
            >
              <option value="">Choose…</option>
              {types.data.costTypes.map((t) => (
                <option key={t.id} value={t.id}>
                  {t.name}
                </option>
              ))}
            </Select>
          </Field>
          <Field label="How many">
            <Input
              figure="quantity"
              value={form.units}
              onChange={(e) =>
                setForm({ ...form, units: e.currentTarget.value })
              }
            />
          </Field>
          <Field label="Day">
            <Input
              type="date"
              value={form.spentOn}
              onChange={(e) =>
                setForm({ ...form, spentOn: e.currentTarget.value })
              }
            />
          </Field>
          <Button
            needs={{ projects: ["log-time"] }}
            onClick={() => add.mutate()}
            disabled={
              !form.costTypeId ||
              money.problem(form.units, "quantity") !== undefined
            }
          >
            Record it
          </Button>
        </Toolbar>
      ) : types.error ? (
        // Not the sentence below: a list that did not load has nothing in it
        // either, and that one sends somebody off to Settings to find the
        // costs they set up last month already sitting there.
        <Warning>
          The costs you can record did not load. Try again in a moment.
        </Warning>
      ) : (
        <p style={muted}>
          Set up what this business buys under Settings first.
        </p>
      )}
      {add.error ? <ErrorNote error={add.error} /> : null}
    </div>
  );
}

/**
 * Who the job is for.
 *
 * This is the connection the whole module is built around — a project carries a
 * company or a contact, so the job appears on the customer's record and "did
 * the kitchen job make money" is answerable from the books rather than from a
 * second set of figures. The column has been on the table since the first
 * commit and the API has always accepted it.
 *
 * No screen ever set it or showed it. The audit records the customer link as
 * fixed; the reachability sweep agrees, because `PATCH /api/projects/:id` *is*
 * reached — by the status dropdown. A route being called says nothing about
 * which of its fields anybody can reach, and this is the shape of gap only
 * looking at the screen finds.
 *
 * Either, neither or both, which is what the column comment says and what the
 * work is actually like: a kitchen can be for Fairview Ltd, for Mrs Okafor who
 * works there, for both, or for nobody because it is the yard's own shelving.
 * An earlier draft of this cleared one when the other was set — tidier, and
 * wrong: it would have made "the job for Mrs Okafor at Fairview" impossible to
 * say, and quietly unpicked the company link on any job that already had both.
 */
function CustomerFor({
  project: p,
  onChanged,
}: {
  project: Project;
  onChanged: () => void;
}) {
  /*
   * Searched, not listed. Both boxes were filled from the whole contacts and
   * companies lists, which stop at a thousand: past that, a customer could not
   * be chosen, and a job already for one read "Nobody yet". The names come
   * with the job. The picker has no `needs` to carry, so the permission is
   * asked here: somebody who may not change the job reads the names instead.
   */
  const mayChange = may("projects", "update");

  const classes = useQuery({
    queryKey: ["projects", "dimensions"],
    queryFn: () =>
      api<{ dimensions: { id: string; name: string; kind: string }[] }>(
        "/api/dimensions",
      ),
  });

  const set = useMutation({
    mutationFn: (patch: {
      contactId?: string | null;
      companyId?: string | null;
      classId?: string | null;
    }) =>
      api(`/api/projects/${p.id}`, {
        method: "PATCH",
        body: JSON.stringify(patch),
      }),
    onSuccess: onChanged,
  });

  return (
    <>
      <SectionHeading level={3}>Who this job is for</SectionHeading>
      <div className="grid gap-(--gap-toolbar) sm:grid-cols-3">
        <Field label="Company">
          {mayChange ? (
            <RecordPicker
              path="/api/companies"
              resource="companies"
              noun="company"
              clearLabel="Nobody yet"
              value={
                p.companyId
                  ? { id: p.companyId, name: p.companyName ?? "" }
                  : null
              }
              onChange={(picked) =>
                mayChange && set.mutate({ companyId: picked?.id ?? null })
              }
            />
          ) : (
            <span>{p.companyName ?? "Nobody yet"}</span>
          )}
        </Field>
        <Field label="Person">
          {mayChange ? (
            <RecordPicker
              path="/api/contacts"
              resource="contacts"
              noun="contact"
              clearLabel="Nobody yet"
              value={
                p.contactId
                  ? { id: p.contactId, name: p.contactName ?? "" }
                  : null
              }
              onChange={(picked) =>
                mayChange && set.mutate({ contactId: picked?.id ?? null })
              }
            />
          ) : (
            <span>{p.contactName ?? "Nobody yet"}</span>
          )}
        </Field>
        {/*
          The accounting class, which is the other half of the same sentence.
          The customer says whose job it is; the class is what makes "did the
          kitchen job make money" answerable from the profit and loss the
          business already files, rather than from a second set of figures this
          module keeps. Every cost posted carries it.

          Accepted by the route since the first commit, sent by nothing, so
          every job's costs landed unclassified and the report the module exists
          to feed could not separate one job from another.
        */}
        <Field label="Books it belongs to">
          <Select
            value={p.classId ?? ""}
            disabled={set.isPending}
            needs={{ projects: ["update"] }}
            onChange={(e) =>
              set.mutate({ classId: e.currentTarget.value || null })
            }
          >
            <option value="">Not classified</option>
            {(classes.data?.dimensions ?? [])
              .filter((d) => d.kind === "class")
              .map((d) => (
                <option key={d.id} value={d.id}>
                  {d.name}
                </option>
              ))}
          </Select>
        </Field>
      </div>
      {set.error ? <ErrorNote error={set.error} /> : null}
    </>
  );
}

/**
 * One job, everything about it.
 *
 * The module had a list and no way into a project — its status, its customer,
 * what it has cost, what can be invoiced, the columns its board uses, and the
 * link a customer opens were all routes with no screen. A reachability sweep
 * found twenty-nine of fifty routes unreachable on the day the module was
 * written, which is the Booking module's failure repeated, and this screen is
 * most of the answer.
 */
function ProjectDetail({
  project: p,
  onClose,
}: {
  project: Project;
  onClose: () => void;
}) {
  const qc = useQueryClient();
  const refresh = () => {
    qc.invalidateQueries({ queryKey: ["projects"] });
    qc.invalidateQueries({ queryKey: ["projects", "detail", p.id] });
  };

  const detail = useQuery({
    queryKey: ["projects", "detail", p.id],
    queryFn: () =>
      api<{
        project: Project;
        totals: {
          tasks: number;
          tasksClosed: number;
          loggedMinutes: number;
          labourCostCents: number;
          unbilledCents: number;
        };
      }>(`/api/projects/${p.id}`),
  });

  const budgets = useQuery({
    queryKey: ["projects", "budgets", p.id],
    queryFn: () =>
      api<{
        planned: { totalCents: number };
        actual: { totalCents: number };
        ratioSpent: number | null;
      }>(`/api/projects/${p.id}/budgets`),
  });

  const billable = useQuery({
    queryKey: ["projects", "billable", p.id],
    queryFn: () =>
      api<{
        lines: {
          subject: string | null;
          minutes: number;
          chargeCents: number;
        }[];
        totalCents: number;
      }>(`/api/projects/${p.id}/billable`),
  });

  const shares = useQuery({
    queryKey: ["projects", "shares", p.id],
    queryFn: () =>
      api<{
        shares: {
          id: string;
          token: string;
          showMoney: boolean;
          /** When the customer last opened it, or null if they never have. */
          lastViewedAt: string | null;
        }[];
      }>(`/api/projects/${p.id}/share`),
  });

  const edit = useMutation({
    mutationFn: (patch: { status: string } | { parentId: string | null }) =>
      api(`/api/projects/${p.id}`, {
        method: "PATCH",
        body: JSON.stringify(patch),
      }),
    onSuccess: refresh,
  });
  const { data: everyJob } = useProjects();

  /**
   * A read-only link for the customer.
   *
   * `showMoney` has always been accepted and never sent, so every link ever
   * made was moneyless — which is the right default and was also the only
   * option. A builder who wants to show a customer what has been spent against
   * the agreed figure had no way to.
   *
   * Off unless asked for, as the route's own comment says: a customer seeing
   * what a job *costs the business* rather than what they are charged is a
   * conversation nobody wants to have by accident. So it is a deliberate second
   * button rather than a checkbox somebody leaves ticked.
   */
  const share = useMutation({
    mutationFn: (showMoney: boolean) =>
      api(`/api/projects/${p.id}/share`, {
        method: "POST",
        body: JSON.stringify({ showMoney }),
      }),
    onSuccess: () =>
      qc.invalidateQueries({ queryKey: ["projects", "shares", p.id] }),
  });

  const revoke = useMutation({
    mutationFn: (id: string) =>
      api(`/api/projects/shares/${id}`, { method: "DELETE" }),
    onSuccess: () =>
      qc.invalidateQueries({ queryKey: ["projects", "shares", p.id] }),
  });

  /**
   * Turning the hours below into an invoice.
   *
   * This panel has listed billable hours since the module was written and had
   * no button, so the list could never be cleared — the route that marks hours
   * as invoiced was called by nothing at all. One request: the server raises
   * the invoice through the Invoicing module and marks the hours, and voids the
   * invoice if the second half fails, because an invoice that exists while its
   * hours still look billable is how the same hour reaches two bills.
   */
  /**
   * Putting a finished job away, which the screen has told people to do since
   * it was written.
   *
   * When a delete is refused it answers "time from this project has been
   * invoiced — archive it instead", and there was no archive control anywhere:
   * an instruction pointing at a button that did not exist. `body.archived` has
   * always been accepted and was never sent.
   *
   * Archiving is the right ending for anything real — a finished job stays in
   * the books and on the customer's record — and deleting is for the mistyped
   * copy. Both are here now, which is what makes the refusal message honest.
   */
  /**
   * Marking a job as one the business starts other jobs from.
   *
   * The flag and the `?templates=only` filter have existed since the module was
   * written and nothing set either, so "start a new job from this one" meant
   * picking out of every job the business had ever run. The audit named that:
   * making it feel like a template — a list of the jobs you start *from* — is
   * the piece that earns its keep.
   *
   * A template is an ordinary job with its tasks, phases and dates in place.
   * Nothing is copied at this point; it just stops appearing in the working
   * list and starts appearing in the one you pick from.
   */
  const asTemplate = useMutation({
    mutationFn: (isTemplate: boolean) =>
      api(`/api/projects/${p.id}`, {
        method: "PATCH",
        body: JSON.stringify({ isTemplate }),
      }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["projects"] });
      onClose();
    },
  });

  const archive = useMutation({
    mutationFn: (archived: boolean) =>
      api(`/api/projects/${p.id}`, {
        method: "PATCH",
        body: JSON.stringify({ archived }),
      }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["projects"] });
      onClose();
    },
  });

  const invoiceHours = useMutation({
    mutationFn: () =>
      api(`/api/projects/${p.id}/invoice`, {
        method: "POST",
        body: JSON.stringify({}),
      }),
    onSuccess: () => {
      billable.refetch();
      detail.refetch();
    },
  });

  const copy = useMutation({
    mutationFn: () =>
      api(`/api/projects/${p.id}/copy`, {
        method: "POST",
        body: JSON.stringify({
          name: `${p.name} (copy)`,
          key: `${p.key}2`.slice(0, 12),
          startsOn: ui.businessToday(),
        }),
      }),
    onSuccess: () => {
      refresh();
      onClose();
    },
  });

  /**
   * Removing a job that should not have been created.
   *
   * Archiving is right for anything real — a finished job stays in the books
   * and on the customer's record. The other case is a project made by a
   * mistyped copy or a false start, which had to stay in every list for ever
   * because the route that removes one was called from nowhere. The server
   * refuses where it matters: a job whose hours have reached an invoice is
   * archived, never deleted.
   */
  const remove = useMutation({
    mutationFn: () => api(`/api/projects/${p.id}`, { method: "DELETE" }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["projects"] });
      onClose();
    },
  });

  const totals = detail.data?.totals;

  return (
    <Dialog title={`${p.key} — ${p.name}`} open onClose={onClose} size="xl">
      {detail.isLoading ? (
        <Loading />
      ) : detail.error ? (
        <ErrorNote error={detail.error} />
      ) : (
        <div className="flex flex-col gap-(--gap-stack)">
          <Toolbar>
            <Field label="How it is going">
              <Select
                needs={{ projects: ["update"] }}
                value={detail.data?.project.status ?? "on_track"}
                onChange={(e) => edit.mutate({ status: e.currentTarget.value })}
              >
                {Object.entries(STATUS_WORDS).map(([value, label]) => (
                  <option key={value} value={value}>
                    {label}
                  </option>
                ))}
              </Select>
            </Field>
            <Field label="Part of">
              <Select
                needs={{ projects: ["update"] }}
                value={detail.data?.project.parentId ?? ""}
                onChange={(e) =>
                  edit.mutate({ parentId: e.currentTarget.value || null })
                }
              >
                <option value="">No other job</option>
                {(everyJob?.projects ?? [])
                  .filter((other) => other.id !== p.id)
                  .map((other) => (
                    <option key={other.id} value={other.id}>
                      {other.key} — {other.name}
                    </option>
                  ))}
              </Select>
            </Field>
            <p style={muted}>
              {formatDate(p.startsOn)} – {formatDate(p.endsOn)}
            </p>
          </Toolbar>
          {edit.error ? <ErrorNote error={edit.error} /> : null}

          {/* Figures, not a one-row table: these are the job's vital signs,
              and a table put its numbers in cells to scan rather than figures
              to glance at. */}
          <div className="grid gap-(--gap-toolbar) sm:grid-cols-5">
            <StatFigure
              size="sm"
              label="Tasks"
              value={`${totals?.tasksClosed ?? 0} of ${totals?.tasks ?? 0} done`}
            />
            <StatFigure
              size="sm"
              label="Hours"
              value={hours(totals?.loggedMinutes ?? 0)}
            />
            <StatFigure
              size="sm"
              label="Labour cost"
              value={formatMoney(totals?.labourCostCents ?? 0)}
            />
            <StatFigure
              size="sm"
              label="Not yet invoiced"
              value={formatMoney(totals?.unbilledCents ?? 0)}
            />
            <StatFigure
              size="sm"
              label="Budget"
              value={
                budgets.data?.ratioSpent === null ||
                budgets.data?.ratioSpent === undefined
                  ? "none set"
                  : `${budgets.data.ratioSpent}% of ${formatMoney(budgets.data.planned.totalCents)}`
              }
            />
          </div>

          {/* The detail's copy, which carries the names the boxes show. */}
          <CustomerFor
            project={detail.data?.project ?? p}
            onChanged={() => {
              detail.refetch();
              refresh();
            }}
          />

          <SectionHeading level={3}>Ready to invoice</SectionHeading>
          {billable.data?.lines.length ? (
            <Table
              headers={["Task", "Hours", { label: "Charge", money: true }]}
            >
              {billable.data.lines.map((l, i) => (
                <Row
                  // biome-ignore lint/suspicious/noArrayIndexKey: billable lines are totals by subject, which may be empty
                  key={`${l.subject}-${i}`}
                >
                  <td>{l.subject ?? "Time on the job"}</td>
                  <td>{hours(l.minutes)}</td>
                  <td>{formatMoney(l.chargeCents)}</td>
                </Row>
              ))}
            </Table>
          ) : billable.error ? (
            // Money somebody is owed, so this is the costliest of them:
            // "nothing outstanding" on a fetch that failed is the sentence
            // that stops a job being invoiced at all.
            <Warning>
              What is ready to invoice did not load. Try again in a moment.
            </Warning>
          ) : (
            <p style={muted}>Nothing billable outstanding.</p>
          )}
          {billable.data?.lines.length ? (
            <div className="flex flex-col gap-(--gap-tight)">
              <Toolbar>
                <Button
                  disabled={invoiceHours.isPending}
                  needs={{ invoicing: ["create"] }}
                  onClick={() => invoiceHours.mutate()}
                >
                  {invoiceHours.isPending
                    ? "Raising the invoice…"
                    : `Invoice ${formatMoney(billable.data.totalCents)}`}
                </Button>
              </Toolbar>
              {/*
                Named plainly rather than "Invoice": a draft is not a bill until
                somebody issues it, and a button that reads as "send this now"
                on a screen full of a customer's money is the wrong kind of
                surprise.
              */}
              <p className="text-xs" style={muted}>
                Creates a draft invoice for this job's customer. Nothing is sent
                and nothing reaches the books until you issue it.
              </p>
              {invoiceHours.error ? (
                <ErrorNote error={invoiceHours.error} />
              ) : null}
            </div>
          ) : null}

          <SectionHeading level={3}>What else this job has cost</SectionHeading>
          <ProjectCosts projectId={p.id} />

          <SectionHeading level={3}>A link for the customer</SectionHeading>
          <p style={muted}>
            Shows the phases and milestones, and needs no account. Money only on
            a link made to show it.
          </p>
          {shares.data?.shares.map((sh) => (
            <Toolbar key={sh.id}>
              <Input
                readOnly
                aria-label="The link to send the customer"
                value={`${window.location.origin}/p/${sh.token}`}
                onFocus={(e) => e.currentTarget.select()}
              />
              <span className="text-xs whitespace-nowrap" style={muted}>
                {sh.showMoney ? "with money" : "dates only"}
              </span>
              {/*
                Whether the customer has actually opened it.

                Stamped on every view since the link was written and returned by
                the route all along — the row is a bare select — and shown
                nowhere, so the one question somebody has before chasing a
                silent customer had no answer on the screen that hands out the
                link. "Not opened yet" is the useful half: it sends you to check
                the address rather than the customer.
              */}
              <span className="text-xs whitespace-nowrap" style={muted}>
                {sh.lastViewedAt
                  ? `opened ${formatDate(sh.lastViewedAt)}`
                  : "not opened yet"}
              </span>
              {/*
                Nothing asked here. Revoking is the reversal rather than the
                damage — whoever presses it has decided the customer should
                stop reading the job — and a fresh link is one button below.
              */}
              <Button
                variant="secondary"
                needs={{ projects: ["update"] }}
                onClick={() => revoke.mutate(sh.id)}
              >
                Revoke
              </Button>
            </Toolbar>
          ))}
          {/*
           * Both kinds, always offered.
           *
           * They used to appear only when the job had no link at all, so a job
           * that already had a dates-only link could never be given one that
           * shows the money — the second button existed and was unreachable the
           * moment the first had been pressed.
           */}
          <Toolbar>
            <Button
              needs={{ projects: ["update"] }}
              onClick={() => share.mutate(false)}
            >
              Make a link
            </Button>
            <Button
              variant="secondary"
              needs={{ projects: ["update"] }}
              onClick={() => share.mutate(true)}
            >
              Make one that shows the money
            </Button>
          </Toolbar>
          {/*
            Both halves of this matter to a customer. A link that was never
            made is a person waiting for something to send; a Revoke that was
            refused is a link still live, and whoever pressed it has stopped
            worrying about who can read the job.
          */}
          {share.error || revoke.error ? (
            <ErrorNote error={share.error ?? revoke.error} />
          ) : null}

          <Toolbar>
            <Button
              variant="secondary"
              needs={{ projects: ["create"] }}
              onClick={() => copy.mutate()}
            >
              Start a new job from this one
            </Button>
            <Button
              variant="secondary"
              disabled={asTemplate.isPending}
              needs={{ projects: ["update"] }}
              onClick={() => asTemplate.mutate(!p.isTemplate)}
            >
              {p.isTemplate
                ? "Make this a normal job"
                : "Keep this as a template"}
            </Button>
            <Button
              variant="secondary"
              disabled={archive.isPending}
              needs={{ projects: ["update"] }}
              onClick={() => archive.mutate(!p.archivedAt)}
            >
              {p.archivedAt ? "Put this job back" : "Archive this job"}
            </Button>
            {/*
              "time from this project has been invoiced — archive it instead"
              is what comes back for anything that has been billed, and until
              the button beside this one existed that sentence named nothing.
            */}
            <ConfirmButton
              variant="danger"
              danger
              disabled={remove.isPending}
              title={`Delete ${p.key}?`}
              message="Its tasks go with it, and everything hanging off them — what was said on each one, who was watching, and every dependency, including the ones another job points at. So do the hours logged, the costs, the budgets and the saved boards. Archiving keeps all of it and takes the job out of the list."
              confirmLabel="Delete the job"
              needs={{ projects: ["delete"] }}
              onConfirm={() => remove.mutate()}
            >
              Delete this job
            </ConfirmButton>
            <Button variant="secondary" onClick={onClose}>
              Close
            </Button>
          </Toolbar>
          {copy.error ? <ErrorNote error={copy.error} /> : null}
          {remove.error ? <ErrorNote error={remove.error} /> : null}
          {/*
            These two close the dialog on their way out, so a failure is the
            one case where the job is still sitting there — archived jobs that
            were not archived, kept in a working list somebody has just tidied.
          */}
          {asTemplate.error ? <ErrorNote error={asTemplate.error} /> : null}
          {archive.error ? <ErrorNote error={archive.error} /> : null}
        </div>
      )}
    </Dialog>
  );
}

// --- board ------------------------------------------------------------------

type Board = {
  columns: { id: string | null; label: string; taskIds: string[] }[];
  field: string | null;
  tasks: Task[];
};

type SavedView = {
  id: string;
  name: string;
  display: string;
  groupBy: string | null;
  projectId: string | null;
  ownerId: string | null;
};

/**
 * What each grouping is called, in one place.
 *
 * The picker printed "By person" and the saved-boards dialog printed
 * "assignee" for the same thing, which is a column name escaping onto a
 * screen. One map, read by both.
 */
const GROUPINGS: { value: string; label: string }[] = [
  { value: "status", label: "By status" },
  { value: "assignee", label: "By person" },
  { value: "parent", label: "By phase" },
  { value: "milestone", label: "By milestone" },
  { value: "subproject", label: "By sub-project" },
];

const groupLabel = (groupBy: string | null): string =>
  groupBy === "manual"
    ? "own columns"
    : (GROUPINGS.find((g) => g.value === groupBy)?.label ??
      groupBy ??
      "By status");

/**
 * The board, which is the screen this module is opened for.
 *
 * The drag handling is the CRM's, deliberately: one gesture, one request, and
 * a `<select>` on every card so the board is operable from a keyboard and a
 * screen reader. A board that only works with a mouse is a board half the
 * people on a job site cannot use.
 */
function BoardScreen() {
  const [projectId, setProjectId] = useProjectId();
  const [groupBy, setGroupBy] = useUrlState("groupBy", "status");
  const [viewId, setViewId] = useUrlState("view", "");
  const [editingColumns, setEditingColumns] = useState(false);
  const [naming, setNaming] = useState(false);
  const qc = useQueryClient();

  const views = useQuery({
    queryKey: ["projects", "views", projectId],
    enabled: Boolean(projectId),
    queryFn: () =>
      api<{ views: SavedView[] }>(`/api/projects/views?projectId=${projectId}`),
  });

  // A hand-made board is the one grouping that is not derived from a field, so
  // it only exists as a saved view and the view's id has to travel with the
  // request.
  const manual = groupBy === "manual";
  const { data, isLoading, error } = useQuery({
    queryKey: ["projects", "board", projectId, groupBy, viewId],
    enabled: Boolean(projectId) && (!manual || Boolean(viewId)),
    queryFn: () =>
      api<Board>(
        `/api/projects/${projectId}/board?groupBy=${groupBy}${
          manual ? `&viewId=${viewId}` : ""
        }`,
      ),
  });

  const refresh = () =>
    qc.invalidateQueries({ queryKey: ["projects", "board", projectId] });

  /*
   * A milestone or sub-project board is a way of looking, not of moving: its
   * columns stand for no field a drop could set, and it is not a hand-made
   * board with columns of its own either. Treating it as one sent every drop
   * to a column route that answered 404.
   */
  const readOnly = Boolean(data) && !data?.field && !manual;

  /**
   * A card dropped where it was dropped.
   *
   * `before` is the card it landed on, or null for the space under them all.
   * It used to be neither: a drop appended to the bottom of the column, and a
   * drop back on the card's own column returned early and did nothing — which
   * on a board is the gesture that means "do this one first".
   *
   * The two kinds of board keep their order in different places and this is
   * the one function that knows it. A hand-made board's order is the column's
   * own `taskIds`; a field board's is `task.position`, which every read sorts
   * by and nothing had ever written.
   */
  const move = useMutation({
    mutationFn: async ({
      taskId,
      columnId,
      before,
    }: {
      taskId: string;
      columnId: string | null;
      before?: string | null;
    }) => {
      /** The column's ids with this card taken out and put back at `before`. */
      const placed = (ids: string[]) => {
        const without = ids.filter((id) => id !== taskId);
        const at = before ? without.indexOf(before) : -1;
        if (at < 0) return [...without, taskId];
        return [...without.slice(0, at), taskId, ...without.slice(at)];
      };

      if (readOnly) return;
      if (!data?.field) {
        const from = (data?.columns ?? []).find((c) =>
          c.taskIds.includes(taskId),
        );
        const to = (data?.columns ?? []).find((c) => c.id === columnId);
        if (!to?.id) return;
        // Out of the old column first, unless it is the same one — where
        // taking it out and putting it back is a single rewrite.
        if (from?.id && from.id !== to.id) {
          await api(`/api/projects/columns/${from.id}/order`, {
            method: "POST",
            body: JSON.stringify({
              taskIds: from.taskIds.filter((id) => id !== taskId),
            }),
          });
        }
        return api(`/api/projects/columns/${to.id}/order`, {
          method: "POST",
          body: JSON.stringify({ taskIds: placed(to.taskIds) }),
        });
      }

      const to = (data.columns ?? []).find((c) => c.id === columnId);
      const alreadyThere = to?.taskIds.includes(taskId) === true;
      if (!alreadyThere) {
        await api(`/api/projects/tasks/${taskId}/move`, {
          method: "POST",
          body: JSON.stringify({ [data.field]: columnId }),
        });
      }
      // Then the order inside it, renumbered from zero.
      if (!to) return;
      return api("/api/projects/tasks/order", {
        method: "POST",
        body: JSON.stringify({ taskIds: placed(to.taskIds) }),
      });
    },
    onSuccess: refresh,
  });

  const byId = new Map((data?.tasks ?? []).map((t) => [t.id, t]));

  /**
   * A hand-made board starts with three empty columns and every task off it.
   *
   * Without somewhere to see those tasks there is nothing on the screen to
   * drag, so the board is three empty boxes and a dead end — which is exactly
   * what it was when the columns were built and no screen drew them.
   */
  const columns = data?.columns ?? [];
  const placed = new Set(columns.flatMap((c) => c.taskIds));
  const shown =
    data && manual
      ? [
          {
            id: null,
            label: "Not on this board",
            taskIds: data.tasks
              .map((t) => t.id)
              .filter((id) => !placed.has(id)),
          },
          ...columns,
        ]
      : columns;

  return (
    <Page>
      <Toolbar>
        <ProjectPicker value={projectId} onChange={setProjectId} />
        <Select
          value={viewId ? `view:${viewId}` : groupBy}
          onChange={(e) => {
            const picked = e.currentTarget.value;
            if (picked.startsWith("view:")) {
              const id = picked.slice(5);
              const view = (views.data?.views ?? []).find((v) => v.id === id);
              setViewId(id);
              // Its own grouping, not always "manual". A board saved without
              // "own columns" ticked is a named grouping and nothing more.
              setGroupBy(view?.groupBy ?? "manual");
            } else {
              setViewId("");
              setGroupBy(picked);
            }
          }}
          aria-label="Group by"
        >
          {GROUPINGS.map((g) => (
            <option key={g.value} value={g.value}>
              {g.label}
            </option>
          ))}
          {/*
            EVERY saved board, not only the ones with columns somebody made
            up. This used to filter on `groupBy === "manual"`, and "Save this
            board" does not require that box to be ticked — so a board saved
            over any other grouping went into the list, appeared in the Saved
            boards dialog with its name and its grouping, and could never be
            opened again from anywhere. The only thing the dialog offered it
            was Delete.

            Built, correct, unreachable: the shape of bug this project finds
            more often than any other, and this one was visible on screen the
            whole time.
          */}
          {(views.data?.views ?? []).map((v) => (
            <option key={v.id} value={`view:${v.id}`}>
              {v.groupBy === "manual"
                ? v.name
                : `${v.name} — ${groupLabel(v.groupBy)}`}
            </option>
          ))}
        </Select>
        {projectId && groupBy === "status" ? (
          <Button
            variant="secondary"
            onClick={() => setEditingColumns((was) => !was)}
          >
            {editingColumns ? "Done" : "Rename columns"}
          </Button>
        ) : null}
        {projectId ? (
          <Button variant="secondary" onClick={() => setNaming(true)}>
            Save this board
          </Button>
        ) : null}
      </Toolbar>

      {projectId ? (
        <SaveBoard
          projectId={projectId}
          groupBy={groupBy}
          open={naming}
          views={views.data?.views ?? []}
          onClose={() => setNaming(false)}
          onSaved={(view) => {
            qc.invalidateQueries({ queryKey: ["projects", "views"] });
            // Whatever it groups by. Saving a board and not landing on it is
            // the same unreachability one step earlier.
            if (view) {
              setViewId(view.id);
              setGroupBy(view.groupBy ?? "manual");
            }
          }}
          onDeleted={(id) => {
            qc.invalidateQueries({ queryKey: ["projects", "views"] });
            if (id === viewId) {
              setViewId("");
              setGroupBy("status");
            }
          }}
        />
      ) : null}

      {projectId && editingColumns ? (
        <BoardColumns projectId={projectId} />
      ) : null}

      {!projectId ? (
        <Empty title="Choose a job">Pick a project to see its board.</Empty>
      ) : manual && !viewId ? (
        <Empty title="No board chosen">
          Pick a saved board, or save this one.
        </Empty>
      ) : isLoading ? (
        <Loading />
      ) : error ? (
        <ErrorNote error={error} />
      ) : (
        <div className="flex gap-(--gap-toolbar) overflow-x-auto pb-2">
          {shown.map((col) => (
            // biome-ignore lint/a11y/noStaticElementInteractions: a drop target; keyboard users move a task with its column select
            <div
              key={col.id ?? col.label}
              className="min-w-64 flex-1"
              onDragOver={(e) => e.preventDefault()}
              onDrop={(e) => {
                e.preventDefault();
                const taskId = e.dataTransfer.getData("text/plain");
                // The column itself means the end of it. A card handles its
                // own drop below and stops this one seeing it.
                if (taskId) move.mutate({ taskId, columnId: col.id });
              }}
            >
              <p
                className="mb-(--gap-toolbar) text-xs uppercase tracking-wide"
                style={muted}
              >
                {col.label} · {col.taskIds.length}
              </p>
              {col.taskIds.map((id) => {
                const t = byId.get(id);
                if (!t) return null;
                return (
                  <Card key={id} className="mb-(--gap-toolbar)">
                    {/* biome-ignore lint/a11y/noStaticElementInteractions: dragging is an addition; keyboard users move a task with its column select */}
                    <div
                      draggable={!readOnly}
                      onDragStart={(e) =>
                        e.dataTransfer.setData("text/plain", id)
                      }
                      /*
                       * A card is its own drop target, meaning "put it here,
                       * before me". `stopPropagation` keeps the column from
                       * also hearing it and appending to the end — the two
                       * handlers would otherwise fight over one drop.
                       */
                      onDragOver={(e) => {
                        e.preventDefault();
                        e.stopPropagation();
                      }}
                      onDrop={(e) => {
                        e.preventDefault();
                        e.stopPropagation();
                        const taskId = e.dataTransfer.getData("text/plain");
                        if (taskId && taskId !== id) {
                          move.mutate({ taskId, columnId: col.id, before: id });
                        }
                      }}
                    >
                      <p className="font-medium">{t.subject}</p>
                      <p className="text-xs" style={muted}>
                        {t.type === "milestone" ? "◆ " : ""}
                        {t.startsOn ? formatDate(t.startsOn) : "no dates"}
                        {t.estimateMinutes
                          ? ` · ${hours(t.estimateMinutes)}`
                          : ""}
                        {t.percentComplete ? ` · ${t.percentComplete}%` : ""}
                      </p>
                    </div>
                    {/*
                      Moving a card without dragging it.

                      On a hand-made board too: that board's columns are the
                      only ones a drop changes anything about, so leaving it
                      mouse-only would have made the one board somebody built
                      by hand the one board they could not use from a keyboard.
                    */}
                    {readOnly ? null : (
                      <Select
                        className="mt-(--gap-toolbar) w-full text-xs"
                        needs={{ projects: ["update"] }}
                        value={col.id ?? ""}
                        aria-label={`Move ${t.subject}`}
                        onChange={(e) =>
                          move.mutate({
                            taskId: id,
                            columnId: e.currentTarget.value || null,
                          })
                        }
                      >
                        {shown.map((other) => (
                          <option
                            key={other.id ?? other.label}
                            value={other.id ?? ""}
                          >
                            {other.label}
                          </option>
                        ))}
                      </Select>
                    )}
                  </Card>
                );
              })}
            </div>
          ))}
        </div>
      )}
    </Page>
  );
}

/**
 * Saving a board, and making one with your own columns.
 *
 * Five of the six ways of grouping a board are derived from a field on the
 * task, and need nothing stored. The sixth — columns somebody made up, in an
 * order somebody chose — only exists as a saved view, which is why saved views
 * and hand-made boards are one screen rather than two: on their own, a list of
 * saved groupings is a preference nobody would open a dialog to set.
 *
 * Shared or mine is the only setting, and it defaults to mine. A view somebody
 * made for themselves appearing on everybody's screen is how a shared list
 * stops being worth reading.
 */
function SaveBoard({
  projectId,
  groupBy,
  open,
  views,
  onClose,
  onSaved,
  onDeleted,
}: {
  projectId: string;
  groupBy: string;
  open: boolean;
  views: SavedView[];
  onClose: () => void;
  onSaved: (view: SavedView | null) => void;
  onDeleted: (id: string) => void;
}) {
  const [name, setName] = useState("");
  const [shared, setShared] = useState(false);
  const [ownColumns, setOwnColumns] = useState(false);

  const save = useMutation({
    mutationFn: () =>
      api<{ view: SavedView }>("/api/projects/views", {
        method: "POST",
        body: JSON.stringify({
          projectId,
          name,
          display: "board",
          groupBy: ownColumns ? "manual" : groupBy,
          shared,
        }),
      }),
    onSuccess: (res) => {
      setName("");
      setOwnColumns(false);
      onSaved(res.view);
      onClose();
    },
  });

  const remove = useMutation({
    mutationFn: (id: string) =>
      api(`/api/projects/views/${id}`, { method: "DELETE" }),
    onSuccess: (_res, id) => onDeleted(id),
  });

  return (
    <Dialog title="Saved boards" open={open} onClose={onClose}>
      {views.length ? (
        <div className="mb-(--gap-stack) flex flex-col">
          {views.map((v) => (
            <div
              key={v.id}
              className="flex items-center gap-(--gap-toolbar) border-line border-t py-1"
            >
              <span className="flex-1">
                {v.name}
                <span className="text-xs ml-2" style={muted}>
                  {groupLabel(v.groupBy)}
                  {v.ownerId ? " · only mine" : " · shared"}
                </span>
              </span>
              {/*
                A board is more than the grouping that made it: its columns
                and the order cards were dragged into live nowhere else, and a
                shared one is somebody else's screen as well.
              */}
              <ConfirmButton
                variant="danger"
                danger
                title={`Delete the ${v.name} board?`}
                message={`Its columns go, and the order cards were dragged into them. The tasks themselves stay on the job.${v.ownerId ? "" : " This board is shared, so it goes for everybody."}`}
                confirmLabel="Delete the board"
                onConfirm={() => remove.mutate(v.id)}
              >
                Delete
              </ConfirmButton>
            </div>
          ))}
        </div>
      ) : (
        <p style={muted} className="mb-(--gap-stack)">
          Nothing saved yet.
        </p>
      )}

      <Field label="Name">
        <Input
          value={name}
          placeholder="What this board is for"
          onChange={(e) => setName(e.currentTarget.value)}
        />
      </Field>
      <Field
        label="Columns"
        hint="Start with To do, Doing and Done, and rename them to whatever this job is actually made of."
      >
        <label className="flex items-center gap-(--gap-tight)">
          <input
            type="checkbox"
            checked={ownColumns}
            onChange={(e) => setOwnColumns(e.currentTarget.checked)}
          />
          <span>My own columns, in my own order</span>
        </label>
      </Field>
      <Field label="Who sees it">
        <label className="flex items-center gap-(--gap-tight)">
          <input
            type="checkbox"
            checked={shared}
            onChange={(e) => setShared(e.currentTarget.checked)}
          />
          <span>Everybody in the business</span>
        </label>
      </Field>

      {save.error ? <ErrorNote error={save.error} /> : null}
      <Toolbar className="mt-(--gap-stack) justify-end">
        <Button variant="secondary" onClick={onClose}>
          Close
        </Button>
        <Button
          disabled={!name.trim() || save.isPending}
          onClick={() => save.mutate()}
        >
          Save
        </Button>
      </Toolbar>
    </Dialog>
  );
}

type Relation = {
  id: string;
  kind: string;
  lagDays: number;
  direction: "outgoing" | "incoming";
  crossProject: boolean;
  other: {
    id: string;
    number: number;
    subject: string;
    projectKey: string | null;
    startsOn: string | null;
    endsOn: string | null;
  } | null;
};

/**
 * What a task is waiting on, and what is waiting on it.
 *
 * The server has always allowed a dependency to cross projects — the kitchen
 * waits on the extension being watertight, and those are two jobs with two
 * customers — but there was no way to say so from a screen, which made a real
 * capability invisible. The search here spans every project for exactly that
 * reason, and a link to another job is marked, because "waiting on EXT-4" is
 * the fact worth seeing.
 */
type Activity = {
  id: string;
  kind: string;
  body: string | null;
  userId: string | null;
  createdAt: string;
  changes: { field: string; from: unknown; to: unknown }[] | null;
};

/** Field names as a person would say them. */
const FIELD_WORDS: Record<string, string> = {
  subject: "the name",
  statusId: "the column",
  assigneeId: "who is on it",
  startsOn: "the start",
  endsOn: "the finish",
};

/**
 * What was said and what changed, in one stream.
 *
 * Comments and field changes together because that is how a person reads it —
 * "moved to On site, then Sam said the bricks are late". The routes were
 * written with the module and had no screen, so a task carried a history
 * nobody could see and comments nobody could leave.
 */
/**
 * The three things a task carries that nothing could set.
 *
 * Priority was listed as **built** and had no control anywhere. Scheduling was
 * listed as **built**, and the dialog this sits in says "if this is scheduled
 * automatically" — describing a mode nobody could choose. A task's description
 * had the same problem: a column, a route that accepts it, and no field.
 *
 * All three were found by asking which *fields* a screen can reach rather than
 * which routes it calls. `PATCH /api/projects/tasks/:id` was reached — by the
 * board's status dropdown — so every route-level check was green.
 */
function TaskDetails({ task: t }: { task: Task }) {
  const qc = useQueryClient();
  const [description, setDescription] = useState(t.description ?? "");

  const people = useQuery({
    queryKey: ["projects", "people"],
    queryFn: () =>
      api<{ people: { userId: string; name: string }[] }>(
        "/api/projects/people",
      ),
  });

  const save = useMutation({
    mutationFn: (patch: Record<string, unknown>) =>
      api(`/api/projects/tasks/${t.id}`, {
        method: "PATCH",
        body: JSON.stringify(patch),
      }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["projects", "tasks"] });
      qc.invalidateQueries({ queryKey: ["projects", "board"] });
    },
  });

  return (
    <>
      <div className="grid gap-(--gap-toolbar) sm:grid-cols-2">
        <Field label="Priority">
          <Select
            needs={{ projects: ["update"] }}
            value={String(t.priority)}
            disabled={save.isPending}
            onChange={(e) =>
              save.mutate({ priority: Number(e.currentTarget.value) })
            }
          >
            {PRIORITY_WORDS.map(([value, label]) => (
              <option key={value} value={value}>
                {label}
              </option>
            ))}
          </Select>
        </Field>
        <Field
          label="Dates"
          hint="Automatic needs something to derive from — a predecessor or a child."
        >
          <Select
            needs={{ projects: ["update"] }}
            value={t.scheduling}
            disabled={save.isPending}
            onChange={(e) => save.mutate({ scheduling: e.currentTarget.value })}
          >
            <option value="manual">Set by hand</option>
            <option value="automatic">Follow what this waits on</option>
          </Select>
        </Field>
        <Field label="Who is on it">
          <Select
            needs={{ projects: ["update"] }}
            value={t.assigneeId ?? ""}
            disabled={save.isPending}
            onChange={(e) =>
              save.mutate({ assigneeId: e.currentTarget.value || null })
            }
          >
            <option value="">Nobody yet</option>
            {/* Somebody who has left still shows, so saving does not drop them. */}
            {t.assigneeId &&
            !(people.data?.people ?? []).some(
              (p) => p.userId === t.assigneeId,
            ) ? (
              <option value={t.assigneeId}>Somebody who has left</option>
            ) : null}
            {(people.data?.people ?? []).map((p) => (
              <option key={p.userId} value={p.userId}>
                {p.name}
              </option>
            ))}
          </Select>
        </Field>
        <label className="flex items-center gap-(--gap-tight) text-sm">
          <input
            type="checkbox"
            checked={t.billable}
            disabled={save.isPending || !may("projects", "update")}
            title={may("projects", "update") ? undefined : REFUSED}
            onChange={(e) => save.mutate({ billable: e.currentTarget.checked })}
          />
          Bill the customer for hours on this task
        </label>
      </div>

      <Field label="Notes">
        {/* The border is a class, not a style object: `borderColor` on its own
            drew nothing at all, because nothing set a width — so the notes box
            had no edge to it. */}
        <textarea
          className="min-h-[4.5rem] w-full rounded border border-line p-2 text-sm"
          value={description}
          disabled={!may("projects", "update")}
          title={may("projects", "update") ? undefined : REFUSED}
          onChange={(e) => setDescription(e.currentTarget.value)}
          // On blur rather than per keystroke: a PATCH per character would
          // write a row and an activity entry for every letter typed.
          onBlur={() => {
            if (description !== (t.description ?? "")) {
              save.mutate({ description });
            }
          }}
        />
      </Field>
      {save.error ? <ErrorNote error={save.error} /> : null}
    </>
  );
}

function TaskHistory({ taskId }: { taskId: string }) {
  const qc = useQueryClient();
  const [text, setText] = useState("");

  const activity = useQuery({
    queryKey: ["projects", "activity", taskId],
    queryFn: () =>
      api<{ activity: Activity[]; watchers: string[]; me: string | null }>(
        `/api/projects/tasks/${taskId}/activity`,
      ),
  });

  const people = useQuery({
    queryKey: ["projects", "people"],
    queryFn: () =>
      api<{ people: { userId: string; name: string }[] }>(
        "/api/projects/people",
      ),
  });

  const say = useMutation({
    mutationFn: () =>
      api(`/api/projects/tasks/${taskId}/comments`, {
        method: "POST",
        body: JSON.stringify({ body: text }),
      }),
    onSuccess: () => {
      setText("");
      qc.invalidateQueries({ queryKey: ["projects", "activity", taskId] });
    },
  });

  const me = activity.data?.me ?? "";
  const watching = Boolean(me) && (activity.data?.watchers ?? []).includes(me);

  /**
   * On the list, or off it.
   *
   * One button both ways: a screen that can put you on a list and not take you
   * off is worse than one that does neither, because the way off is to ask
   * somebody with database access.
   */
  const watch = useMutation({
    mutationFn: () =>
      watching
        ? api(`/api/projects/tasks/${taskId}/watchers/${me}`, {
            method: "DELETE",
          })
        : api(`/api/projects/tasks/${taskId}/watchers`, {
            method: "POST",
            body: JSON.stringify({}),
          }),
    onSuccess: () =>
      qc.invalidateQueries({ queryKey: ["projects", "activity", taskId] }),
  });

  /*
   * A name, never a bare id.
   *
   * `?? id` printed a uuid into a table a person reads whenever the work
   * belonged to somebody who has since left — which is precisely when somebody
   * is looking. The words are the platform's own, from the CRM's notes.
   */
  const nameOf = (id: string | null) =>
    id
      ? (people.data?.people.find((p) => p.userId === id)?.name ??
        "Somebody who has left")
      : "Sentrello";

  return (
    <div className="flex flex-col gap-(--gap-toolbar)">
      <SectionHeading
        level={3}
        /* Told about it without being the one doing it. */
        trailing={
          <Button
            variant="secondary"
            disabled={!me || watch.isPending}
            onClick={() => watch.mutate()}
          >
            {watching ? "Stop watching" : "Watch this"}
          </Button>
        }
      >
        What has happened
      </SectionHeading>
      {/*
        The button flips on what the server says, so a refused watch leaves it
        reading "Watch this" — which is honest but indistinguishable from a
        click that missed. Said out loud, because the thing being got wrong is
        whether somebody will hear about this task again.
      */}
      {watch.error ? <ErrorNote error={watch.error} /> : null}

      {activity.isLoading ? (
        <Loading />
      ) : activity.error ? (
        <Warning>
          What has happened here did not load. Try again in a moment.
        </Warning>
      ) : !activity.data?.activity.length ? (
        <p style={muted}>Nothing yet.</p>
      ) : (
        <div className="flex flex-col">
          {activity.data.activity.map((a) => (
            <div key={a.id} className="py-1 text-sm">
              <span style={muted}>
                {formatDate(a.createdAt)} · {nameOf(a.userId)}{" "}
              </span>
              {a.kind === "comment" ? (
                a.body
              ) : (
                <span style={muted}>
                  changed{" "}
                  {(a.changes ?? [])
                    .map((c) => FIELD_WORDS[c.field] ?? c.field)
                    .join(" and ")}
                </span>
              )}
            </div>
          ))}
        </div>
      )}

      <Toolbar>
        <Field label="Say something">
          <Input
            value={text}
            onChange={(e) => setText(e.currentTarget.value)}
            placeholder="The bricks are late"
          />
        </Field>
        <Button onClick={() => say.mutate()} disabled={!text.trim()}>
          Post
        </Button>
      </Toolbar>
      {say.error ? <ErrorNote error={say.error} /> : null}
    </div>
  );
}

function Dependencies({
  task: t,
  onClose,
}: {
  task: Task;
  onClose: () => void;
}) {
  const qc = useQueryClient();
  const [q, setQ] = useState("");
  // What kind of wait, and for how long after: only `precedes` moves dates.
  const [kind, setKind] = useState("precedes");
  const [lag, setLag] = useState("0");

  const relations = useQuery({
    queryKey: ["projects", "relations", t.id],
    queryFn: () =>
      api<{ relations: Relation[] }>(`/api/projects/tasks/${t.id}/relations`),
  });

  const found = useQuery({
    queryKey: ["projects", "task-search", q, t.id],
    enabled: q.trim().length > 1,
    queryFn: () =>
      api<{
        tasks: {
          id: string;
          number: number;
          subject: string;
          projectKey: string | null;
        }[];
      }>(
        `/api/projects/tasks/search?q=${encodeURIComponent(q)}&exclude=${t.id}`,
      ),
  });

  const done = () => {
    qc.invalidateQueries({ queryKey: ["projects", "relations", t.id] });
    qc.invalidateQueries({ queryKey: ["projects", "tasks"] });
  };

  /**
   * The relation is created from the OTHER task, not from this one.
   *
   * `precedes` reads from → to: the task it is posted against is the one that
   * comes first. This dialog asks "what does this wait on", so the answer is
   * the predecessor, and posting from here would have said the opposite.
   *
   * It did, until the screen was used: picking a task under "This waits on…"
   * produced a row reading "comes before". The route was right and the caller
   * had it backwards, which no test asserting "a relation exists" would catch.
   */
  const add = useMutation({
    mutationFn: (predecessorId: string) =>
      api(`/api/projects/tasks/${predecessorId}/relations`, {
        method: "POST",
        body: JSON.stringify({
          kind,
          toTaskId: t.id,
          ...(kind === "precedes" ? { lagDays: typedWhole(lag) ?? 0 } : {}),
        }),
      }),
    onSuccess: () => {
      setQ("");
      done();
    },
  });

  const remove = useMutation({
    mutationFn: (id: string) =>
      api(`/api/projects/relations/${id}`, { method: "DELETE" }),
    onSuccess: done,
  });

  return (
    <Dialog title={t.subject} open onClose={onClose} size="lg">
      <div className="flex flex-col gap-(--gap-stack)">
        <TaskDetails task={t} />

        <p style={muted}>
          A task can wait on work in another job. Moving the earlier one moves
          this, if this is scheduled automatically.
        </p>

        {relations.isLoading ? (
          <Loading />
        ) : relations.error ? (
          <ErrorNote error={relations.error} />
        ) : !relations.data?.relations.length ? (
          <Empty title="Nothing linked yet">
            Search below to say what this waits on.
          </Empty>
        ) : (
          <Table headers={["", "Task", "Dates", ""]}>
            {relations.data.relations.map((r) => (
              <Row key={r.id}>
                <td style={muted}>
                  {r.kind === "relates"
                    ? "related to"
                    : r.kind === "blocks"
                      ? r.direction === "incoming"
                        ? "blocked by"
                        : "blocks"
                      : r.direction === "incoming"
                        ? `waits on${r.lagDays ? ` (+${r.lagDays} days)` : ""}`
                        : "comes before"}
                </td>
                <td>
                  {r.other ? (
                    <>
                      <span style={muted}>
                        {r.other.projectKey}-{r.other.number}
                      </span>{" "}
                      {r.other.subject}
                      {r.crossProject ? (
                        <span
                          className="ml-2 rounded-full border px-1.5 text-xs"
                          style={muted}
                        >
                          another job
                        </span>
                      ) : null}
                    </>
                  ) : (
                    <span style={muted}>a task that has since gone</span>
                  )}
                </td>
                <td>
                  {r.other?.startsOn ? formatDate(r.other.startsOn) : "—"}
                </td>
                <td>
                  {/* Nothing asked: a link between two tasks, put back by
                      searching for the same task again. */}
                  <Button
                    variant="secondary"
                    needs={{ projects: ["update"] }}
                    onClick={() => remove.mutate(r.id)}
                  >
                    Unlink
                  </Button>
                </td>
              </Row>
            ))}
          </Table>
        )}

        <div className="flex flex-col gap-(--gap-toolbar)">
          <Toolbar>
            <Field label="How">
              <Select
                value={kind}
                onChange={(e) => setKind(e.currentTarget.value)}
              >
                <option value="precedes">Starts after it finishes</option>
                <option value="blocks">Cannot close until it is done</option>
                <option value="relates">Just related</option>
              </Select>
            </Field>
            {kind === "precedes" ? (
              <Field
                label="Working days between"
                hint="Below zero lets this start before the other finishes."
              >
                <Input
                  figure="quantity"
                  figureDecimals={0}
                  value={lag}
                  onChange={(e) => setLag(e.currentTarget.value)}
                />
              </Field>
            ) : null}
          </Toolbar>
          <Field
            label="This waits on…"
            hint="Search every job. Two letters is enough."
          >
            <Input
              value={q}
              onChange={(e) => setQ(e.currentTarget.value)}
              placeholder="roof, EXT, watertight…"
            />
          </Field>
          {add.error ? <ErrorNote error={add.error} /> : null}
          {found.data?.tasks.length ? (
            <div className="flex flex-col">
              {found.data.tasks.map((hit) => (
                <div
                  key={hit.id}
                  className="flex items-center gap-(--gap-toolbar) py-1"
                >
                  <span className="flex-1">
                    <span style={muted}>
                      {hit.projectKey}-{hit.number}
                    </span>{" "}
                    {hit.subject}
                  </span>
                  {/*
                   * "Wait on this", not "Link".
                   *
                   * One word is not a label: the Links module's own rail button
                   * is called Links, and a test looking for a button named Link
                   * found that instead — which is exactly what a screen reader
                   * would read out too. The verb says what pressing it does.
                   */}
                  <Button
                    needs={{ projects: ["update"] }}
                    disabled={
                      kind === "precedes" &&
                      money.problem(lag, "quantity", 0) !== undefined
                    }
                    onClick={() => add.mutate(hit.id)}
                  >
                    Wait on this
                  </Button>
                </div>
              ))}
            </div>
          ) : found.error ? (
            // A search that broke has no hits either, and telling somebody
            // there is no such task in any job — about one they can see on
            // the board — is the worst answer a search can give.
            <Warning>The search did not run. Try again in a moment.</Warning>
          ) : q.trim().length > 1 && !found.isLoading ? (
            <p style={muted}>Nothing matching, in any job.</p>
          ) : null}
        </div>

        <TaskHistory taskId={t.id} />

        <Toolbar>
          <Button variant="secondary" onClick={onClose}>
            Close
          </Button>
        </Toolbar>
      </div>
    </Dialog>
  );
}

/**
 * The columns a business's board actually uses.
 *
 * Statuses are per-project data precisely so a builder's board can read
 * Quoted, Booked, On site, Snagging — and with no screen to rename them it
 * read To do, In progress, Blocked, Done for everybody, which is software
 * telling a business how it works. The routes were there from the first
 * commit; this is the door.
 */
function BoardColumns({ projectId }: { projectId: string }) {
  const qc = useQueryClient();
  const [adding, setAdding] = useState("");

  const statuses = useQuery({
    queryKey: ["projects", "statuses", projectId],
    queryFn: () =>
      api<{
        statuses: {
          id: string;
          label: string;
          isClosed: boolean;
          position: number;
        }[];
      }>(`/api/projects/${projectId}/statuses`),
  });

  const done = () => {
    qc.invalidateQueries({ queryKey: ["projects", "statuses", projectId] });
    qc.invalidateQueries({ queryKey: ["projects", "board", projectId] });
  };

  /*
   * Sorted here as well as on the route, because the two arrows are about
   * neighbours: "the one after this" has to mean the same thing to the person
   * pressing and to the swap that follows.
   */
  const ordered = [...(statuses.data?.statuses ?? [])].sort(
    (a, b) => a.position - b.position,
  );

  const rename = useMutation({
    mutationFn: ({ id, label }: { id: string; label: string }) =>
      api(`/api/projects/statuses/${id}`, {
        method: "PATCH",
        body: JSON.stringify({ label }),
      }),
    onSuccess: done,
  });

  /**
   * One column moved past its neighbour, by swapping the two positions.
   *
   * A swap rather than a renumber: the two rows that change are the two the
   * person can see moving, so a request that half-fails leaves the board in a
   * state somebody can make sense of. Renumbering the whole set on every press
   * writes five rows to move one and, on a failure, leaves an order that
   * matches nothing anybody asked for.
   *
   * Two PATCHes rather than one route taking both. `position` was already on
   * the route and accepted by nobody — the board sent a guess on create and
   * nothing has ever sent one since — so this is the screen catching up with
   * what the server could always do, rather than new ground to get wrong.
   */
  const reorder = useMutation({
    mutationFn: async ({ id, by }: { id: string; by: -1 | 1 }) => {
      const at = ordered.findIndex((s) => s.id === id);
      const swapWith = ordered[at + by];
      const self = ordered[at];
      if (!self || !swapWith) return;
      await api(`/api/projects/statuses/${self.id}`, {
        method: "PATCH",
        body: JSON.stringify({ position: swapWith.position }),
      });
      await api(`/api/projects/statuses/${swapWith.id}`, {
        method: "PATCH",
        body: JSON.stringify({ position: self.position }),
      });
    },
    onSuccess: done,
  });

  const setClosed = useMutation({
    mutationFn: ({ id, isClosed }: { id: string; isClosed: boolean }) =>
      api(`/api/projects/statuses/${id}`, {
        method: "PATCH",
        body: JSON.stringify({ isClosed }),
      }),
    onSuccess: done,
  });

  const add = useMutation({
    mutationFn: () =>
      api(`/api/projects/${projectId}/statuses`, {
        method: "POST",
        /*
         * `statuses.data` without the `?.`, because the button below is
         * disabled until it is read.
         *
         * This used to send `statuses.data?.statuses.length ?? 0`. That is 0
         * whenever the read has failed or has not come back — for a board
         * that already has a column at 0 — so the new column landed on top of
         * the first one, and the order a business arranges its work in is not
         * a thing to get wrong quietly. The server now appends when no
         * position is asked for, which covers any other caller; this end
         * simply stops asking for a place it has not counted.
         */
        body: JSON.stringify({
          label: adding,
          position: statuses.data?.statuses.length ?? 0,
        }),
      }),
    onSuccess: () => {
      setAdding("");
      done();
    },
  });

  return (
    <Card className="flex flex-col gap-(--gap-toolbar)">
      <SectionHeading>The columns on this board</SectionHeading>
      <p style={muted}>
        Rename them to whatever this business calls them. Marking one as
        finished is what makes a task count as done — a board whose last column
        is Invoiced should not have to call it Done.
      </p>

      {statuses.isLoading ? (
        <Loading />
      ) : statuses.error ? (
        /*
         * A board always has columns — they are seeded with the project — so
         * an empty table here is never the truth, only a read that failed.
         * Drawn as a header row and nothing under it, on the screen that
         * renames them, it reads as the columns having been deleted.
         */
        <ErrorNote error={statuses.error} />
      ) : (
        <Table headers={["Column", "Counts as finished", "Order"]}>
          {ordered.map((st, i) => (
            <Row key={st.id}>
              <td>
                <Input
                  defaultValue={st.label}
                  aria-label={`Rename ${st.label}`}
                  disabled={!may("projects", "update")}
                  title={may("projects", "update") ? undefined : REFUSED}
                  onBlur={(e) => {
                    const label = e.currentTarget.value.trim();
                    if (label && label !== st.label) {
                      rename.mutate({ id: st.id, label });
                    }
                  }}
                />
              </td>
              <td>
                <Select
                  needs={{ projects: ["update"] }}
                  value={st.isClosed ? "yes" : "no"}
                  aria-label={`Does ${st.label} count as finished`}
                  onChange={(e) =>
                    setClosed.mutate({
                      id: st.id,
                      isClosed: e.currentTarget.value === "yes",
                    })
                  }
                >
                  <option value="no">No</option>
                  <option value="yes">Yes</option>
                </Select>
              </td>
              <td>
                {/*
                  Left to right on the board, so up is earlier. Disabled at
                  the ends, like every other reorder in the product — the
                  form builder's is the one this copies.
                */}
                <div className="flex items-center gap-(--gap-tight)">
                  <button
                    type="button"
                    aria-label={`Move ${st.label} earlier`}
                    className="px-1 text-xs"
                    style={muted}
                    disabled={
                      i === 0 || reorder.isPending || !may("projects", "update")
                    }
                    title={may("projects", "update") ? undefined : REFUSED}
                    onClick={() => reorder.mutate({ id: st.id, by: -1 })}
                  >
                    ↑
                  </button>
                  <button
                    type="button"
                    aria-label={`Move ${st.label} later`}
                    className="px-1 text-xs"
                    style={muted}
                    disabled={
                      i === ordered.length - 1 ||
                      reorder.isPending ||
                      !may("projects", "update")
                    }
                    title={may("projects", "update") ? undefined : REFUSED}
                    onClick={() => reorder.mutate({ id: st.id, by: 1 })}
                  >
                    ↓
                  </button>
                </div>
              </td>
            </Row>
          ))}
        </Table>
      )}
      {reorder.error ? <ErrorNote error={reorder.error} /> : null}

      <Toolbar>
        <Field label="Another column">
          <Input
            value={adding}
            onChange={(e) => setAdding(e.currentTarget.value)}
            placeholder="Snagging"
          />
        </Field>
        {/* Not while the columns are unread: a place on the end cannot be
            worked out from a list nobody has. */}
        <Button
          needs={{ projects: ["update"] }}
          onClick={() => add.mutate()}
          disabled={!adding.trim() || !statuses.data || add.isPending}
        >
          Add it
        </Button>
      </Toolbar>
      {rename.error ? <ErrorNote error={rename.error} /> : null}
      {add.error ? <ErrorNote error={add.error} /> : null}
      {/*
        Which column counts as finished is what every "done" figure on this
        module is built from. A refused change snaps the dropdown back and
        says nothing, so the board keeps reporting against a rule somebody
        thinks they have already altered.
      */}
      {setClosed.error ? <ErrorNote error={setClosed.error} /> : null}
    </Card>
  );
}

// --- plan (the Gantt) -------------------------------------------------------

const DAY_MS = 86_400_000;

/** `YYYY-MM-DD` as a UTC instant, so no local zone can shift a plan by a day. */
const at = (day: string) => Date.parse(`${day}T00:00:00Z`);
/** Back again. */
const dayAt = (ms: number) => new Date(ms).toISOString().slice(0, 10);
/** Whole days between two `YYYY-MM-DD`, which is what a bar's width is made of. */
const daysBetween = (from: string, to: string) =>
  Math.round((at(to) - at(from)) / DAY_MS);

type Calendar = { weekdays: number[]; holidays: string[] };

/**
 * The plan as bars, which is the thing a Gantt is for.
 *
 * A table of dates answers "when is this task"; a chart answers "what is
 * happening in March", which is the question somebody opens a plan with. The
 * table was the honest placeholder while the rest of the module was built and
 * the module was already listed as having this, so it is the listing that was
 * wrong until now.
 *
 * Deliberately not a charting library. The whole drawing is absolutely
 * positioned divs over a grid of days: one dependency avoided, and nothing
 * between the dates and the pixels that could disagree with the scheduler.
 */
function PlanScreen() {
  const [projectId, setProjectId] = useProjectId();
  const qc = useQueryClient();
  const [dragging, setDragging] = useState<{
    id: string;
    startX: number;
    days: number;
  } | null>(null);
  const [linking, setLinking] = useState<Task | null>(null);

  const { data, isLoading, error } = useQuery({
    queryKey: ["projects", "tasks", projectId],
    enabled: Boolean(projectId),
    queryFn: () => api<{ tasks: Task[] }>(`/api/projects/${projectId}/tasks`),
  });

  const { data: cal } = useQuery({
    queryKey: ["projects", "calendar"],
    queryFn: () =>
      api<{ calendar: Calendar }>("/api/projects/settings/calendar"),
  });

  /**
   * Moving a bar sets a start date and lets the server work out the rest.
   *
   * Not a finish date: duration is what a person means by "three days", and it
   * survives the start moving where a finish does not. The server re-derives
   * the finish, pushes anything scheduled after it, and rolls the parent up —
   * so the screen refetches rather than guessing at any of that.
   */
  const move = useMutation({
    mutationFn: ({ id, startsOn }: { id: string; startsOn: string }) =>
      api(`/api/projects/tasks/${id}`, {
        method: "PATCH",
        body: JSON.stringify({ startsOn }),
      }),
    onSuccess: () =>
      qc.invalidateQueries({ queryKey: ["projects", "tasks", projectId] }),
  });

  /**
   * Putting something on the plan.
   *
   * The empty state on this screen has always said "Add tasks, phases and
   * milestones, then give them dates" and there was no way to add one. Every
   * task in this module arrived through the API, so a business had a Gantt
   * chart, a board, a team planner and a rate card, and nothing to put on any
   * of them.
   */
  const [adding, setAdding] = useState(false);
  const [draft, setDraft] = useState({
    subject: "",
    type: "task",
    startsOn: "",
    durationDays: "1",
    parentId: "",
    estimateHours: "",
  });
  const add = useMutation({
    mutationFn: () =>
      api(`/api/projects/${projectId}/tasks`, {
        method: "POST",
        body: JSON.stringify({
          subject: draft.subject,
          type: draft.type,
          startsOn: draft.startsOn || null,
          // A milestone is a date, not a stretch of work, so it has no
          // duration to give — the server would take one and the chart would
          // draw a bar where a diamond belongs.
          durationDays:
            draft.type === "milestone"
              ? 1
              : Math.max(1, Number(draft.durationDays) || 1),
          parentId: draft.parentId || null,
          estimateMinutes: draft.estimateHours
            ? (typedMinutes(draft.estimateHours) ?? null)
            : null,
        }),
      }),
    onSuccess: () => {
      setDraft({ ...draft, subject: "", estimateHours: "" });
      setAdding(false);
      qc.invalidateQueries({ queryKey: ["projects", "tasks", projectId] });
    },
  });

  const tasks = data?.tasks ?? [];
  const dated = tasks.filter((t) => t.startsOn && t.endsOn);

  // The window the chart covers: the whole plan, plus a few days of air so the
  // first and last bars are not flush against the edge.
  const starts = dated.map((t) => t.startsOn as string).sort();
  const ends = dated.map((t) => t.endsOn as string).sort();
  const first = starts[0] ? at(starts[0]) - 2 * DAY_MS : Date.now();
  const last = ends.at(-1)
    ? at(ends.at(-1) as string) + 3 * DAY_MS
    : Date.now();
  const span = Math.max(1, Math.round((last - first) / DAY_MS));

  const COL = 26; // pixels per day
  const calendar = cal?.calendar ?? { weekdays: [1, 2, 3, 4, 5], holidays: [] };
  const offWork = (ms: number) => {
    const d = dayAt(ms);
    return (
      calendar.holidays.includes(d) ||
      !calendar.weekdays.includes(new Date(ms).getUTCDay())
    );
  };

  const days = Array.from({ length: span }, (_, i) => first + i * DAY_MS);

  return (
    <Page>
      <Toolbar>
        <ProjectPicker value={projectId} onChange={setProjectId} />
        {projectId ? (
          <Button onClick={() => setAdding(true)}>Add to the plan</Button>
        ) : null}
      </Toolbar>

      <Dialog
        title="Add to the plan"
        open={adding}
        onClose={() => setAdding(false)}
      >
        <div className="flex flex-col gap-(--gap-toolbar)">
          <Field label="What it is">
            <Input
              value={draft.subject}
              placeholder="Fit the units"
              onChange={(e) =>
                setDraft({ ...draft, subject: e.currentTarget.value })
              }
            />
          </Field>
          <Field
            label="Kind"
            hint="A phase holds other work and takes its dates from what is inside it. A milestone is a date somebody cares about."
          >
            <Select
              value={draft.type}
              onChange={(e) =>
                setDraft({ ...draft, type: e.currentTarget.value })
              }
            >
              <option value="task">Task</option>
              <option value="phase">Phase</option>
              <option value="milestone">Milestone</option>
            </Select>
          </Field>
          <Field label="Starts">
            <Input
              type="date"
              value={draft.startsOn}
              onChange={(e) =>
                setDraft({ ...draft, startsOn: e.currentTarget.value })
              }
            />
          </Field>
          {draft.type === "milestone" ? null : (
            <>
              <Field label="Working days" hint="Both ends count.">
                <Input
                  type="number"
                  min="1"
                  value={draft.durationDays}
                  onChange={(e) =>
                    setDraft({ ...draft, durationDays: e.currentTarget.value })
                  }
                />
              </Field>
              <Field label="Hours expected" hint="Optional; drives progress.">
                <Input
                  figure="quantity"
                  figureDecimals={2}
                  value={draft.estimateHours}
                  onChange={(e) =>
                    setDraft({ ...draft, estimateHours: e.currentTarget.value })
                  }
                />
              </Field>
            </>
          )}
          <Field label="Inside">
            <Select
              value={draft.parentId}
              onChange={(e) =>
                setDraft({ ...draft, parentId: e.currentTarget.value })
              }
            >
              <option value="">On its own</option>
              {tasks
                .filter((t) => t.type === "phase")
                .map((t) => (
                  <option key={t.id} value={t.id}>
                    {t.subject}
                  </option>
                ))}
            </Select>
          </Field>
          {add.error ? <ErrorNote error={add.error} /> : null}
          <Toolbar className="justify-end">
            <Button variant="secondary" onClick={() => setAdding(false)}>
              Cancel
            </Button>
            <Button
              disabled={
                !draft.subject.trim() ||
                add.isPending ||
                // A milestone has no hours box, so nothing in it can stop one.
                (draft.type !== "milestone" &&
                  money.problem(draft.estimateHours, "quantity", 2) !==
                    undefined)
              }
              needs={{ projects: ["create"] }}
              onClick={() => add.mutate()}
            >
              Add it
            </Button>
          </Toolbar>
        </div>
      </Dialog>

      {!projectId ? (
        <Empty title="Choose a job">Pick a project to see its plan.</Empty>
      ) : isLoading ? (
        <Loading />
      ) : error ? (
        <ErrorNote error={error} />
      ) : !tasks.length ? (
        <Empty title="Nothing planned yet">
          Add tasks, phases and milestones, then give them dates.
        </Empty>
      ) : (
        <>
          {move.error ? <ErrorNote error={move.error} /> : null}
          {/* The frame is a class, not a style object: `borderColor` on its
              own drew nothing, because nothing set a width. */}
          <div className="flex overflow-x-auto border border-line">
            {/* The names, which stay put while the chart scrolls. */}
            <div className="w-64 shrink-0">
              <div
                className="h-[34px] px-2 py-1 text-xs uppercase tracking-wide"
                style={muted}
              >
                Task
              </div>
              {tasks.map((t) => (
                <div
                  key={t.id}
                  className={`truncate px-2 text-sm ${t.parentId ? "pl-6" : ""}`}
                  style={{ height: 30, lineHeight: "30px" }}
                  title={t.subject}
                >
                  <button
                    type="button"
                    onClick={() => setLinking(t)}
                    title="What this waits on"
                    className="cursor-pointer p-0 text-left"
                  >
                    {t.type === "milestone" ? "◆ " : ""}
                    {t.subject}
                  </button>
                </div>
              ))}
            </div>

            {/* The chart. */}
            <div className="relative" style={{ width: span * COL }}>
              {/* Non-working days, shaded behind everything. */}
              <div className="absolute inset-0 flex" aria-hidden="true">
                {days.map((ms) => (
                  <div
                    key={ms}
                    style={{
                      width: COL,
                      background: offWork(ms)
                        ? "color-mix(in srgb, currentColor 6%, transparent)"
                        : undefined,
                    }}
                  />
                ))}
              </div>

              {/* The dates along the top. A label every Monday keeps it legible. */}
              <div className="relative flex" style={{ height: 34 }}>
                {days.map((ms) => (
                  <div
                    key={ms}
                    className="text-xs"
                    style={{ ...muted, width: COL, paddingTop: 8 }}
                  >
                    {new Date(ms).getUTCDay() === 1
                      ? new Date(ms).getUTCDate()
                      : ""}
                  </div>
                ))}
              </div>

              {tasks.map((t) => {
                if (!t.startsOn || !t.endsOn) {
                  return <div key={t.id} style={{ height: 30 }} />;
                }
                const offset = daysBetween(dayAt(first), t.startsOn);
                // Both ends count, so a one-day task is one column wide.
                const width = daysBetween(t.startsOn, t.endsOn) + 1;
                const nudge = dragging?.id === t.id ? dragging.days * COL : 0;

                return (
                  <div key={t.id} className="relative" style={{ height: 30 }}>
                    {t.type === "milestone" ? (
                      <div
                        className="absolute"
                        style={{
                          left: offset * COL + COL / 2 - 7 + nudge,
                          top: 8,
                          width: 14,
                          height: 14,
                          transform: "rotate(45deg)",
                          background: "var(--color-brand-600)",
                        }}
                        title={`${t.subject} — ${t.startsOn}`}
                      />
                    ) : (
                      // A real button, not a div wearing the role: it is
                      // focusable and operable from the keyboard without
                      // anything here having to arrange that.
                      <button
                        type="button"
                        aria-label={`${t.subject}, ${t.startsOn} to ${t.endsOn}. Arrow keys move it a day.`}
                        className="absolute rounded cursor-grab"
                        style={{
                          border: 0,
                          padding: 0,
                          textAlign: "left",
                          left: offset * COL + 2 + nudge,
                          top: 6,
                          width: Math.max(COL, width * COL) - 4,
                          height: 18,
                          background:
                            t.type === "phase"
                              ? "color-mix(in srgb, var(--color-brand-600) 55%, transparent)"
                              : "color-mix(in srgb, var(--color-brand-500) 28%, transparent)",
                          overflow: "hidden",
                        }}
                        onPointerDown={(e) => {
                          (e.target as HTMLElement).setPointerCapture(
                            e.pointerId,
                          );
                          setDragging({ id: t.id, startX: e.clientX, days: 0 });
                        }}
                        onPointerMove={(e) => {
                          if (dragging?.id !== t.id) return;
                          setDragging({
                            ...dragging,
                            days: Math.round(
                              (e.clientX - dragging.startX) / COL,
                            ),
                          });
                        }}
                        onPointerUp={() => {
                          if (dragging?.id !== t.id) return;
                          const moved = dragging.days;
                          setDragging(null);
                          if (moved !== 0) {
                            move.mutate({
                              id: t.id,
                              startsOn: dayAt(
                                at(t.startsOn as string) + moved * DAY_MS,
                              ),
                            });
                          }
                        }}
                        /*
                         * Moving a bar without a pointer.
                         *
                         * The board has a select on every card for the same
                         * reason: a plan that can only be changed by dragging
                         * is a plan half the people on a job site cannot
                         * change.
                         */
                        onKeyDown={(e) => {
                          const step =
                            e.key === "ArrowRight"
                              ? 1
                              : e.key === "ArrowLeft"
                                ? -1
                                : 0;
                          if (!step) return;
                          e.preventDefault();
                          move.mutate({
                            id: t.id,
                            startsOn: dayAt(
                              at(t.startsOn as string) + step * DAY_MS,
                            ),
                          });
                        }}
                      >
                        {/* How much of it is done, drawn inside the bar. */}
                        <div
                          style={{
                            width: `${t.closedAt ? 100 : t.percentComplete}%`,
                            height: "100%",
                            background:
                              "color-mix(in srgb, var(--color-brand-600) 70%, transparent)",
                          }}
                        />
                      </button>
                    )}
                  </div>
                );
              })}
            </div>
          </div>

          {tasks.length > dated.length ? (
            <p className="mt-(--gap-stack) text-sm" style={muted}>
              {tasks.length - dated.length} task
              {tasks.length - dated.length > 1 ? "s have" : " has"} no dates
              yet, so {tasks.length - dated.length > 1 ? "they are" : "it is"}{" "}
              not on the chart.
            </p>
          ) : null}
          <p className="mt-(--gap-toolbar) text-sm" style={muted}>
            Drag a bar to move it, or focus one and use the arrow keys. Shaded
            columns are days the business is shut. Click a task's name to say
            what it waits on — including work in another job.
          </p>
          {linking ? (
            <Dependencies task={linking} onClose={() => setLinking(null)} />
          ) : null}
        </>
      )}
    </Page>
  );
}

// --- team -------------------------------------------------------------------

type Range = { from: string; to: string };

/**
 * Monday of the business's current week and the Friday after it, until
 * somebody picks other dates.
 *
 * Asked of the server, which knows the business's timezone. This was worked
 * out here in UTC, so on a Sunday evening west of Greenwich the screen had
 * already turned the page to next week.
 */
function useWeek(): [Range | null, (next: Range) => void] {
  const week = useQuery({
    queryKey: ["projects", "week"],
    queryFn: () => api<Range>("/api/projects/week"),
    // Without a week the screen has nothing to ask for, so a failure here is
    // the screen's failure rather than a spinner that never stops.
    throwOnError: true,
  });
  const [picked, setPicked] = useState<Range | null>(null);
  return [picked ?? week.data ?? null, setPicked];
}

/** What a date input shows while the week is still on its way. */
const NO_RANGE: Range = { from: "", to: "" };

function TeamScreen() {
  const [week, setRange] = useWeek();
  const range = week ?? NO_RANGE;
  const qc = useQueryClient();

  /**
   * Which of somebody's jobs is making the week impossible, and moving one.
   *
   * The screen has always been able to say a person is eleven hours over and
   * offered nothing to do about it — which the audit called out as the first
   * thing an agency asks for. It needs no new route: the planner already
   * returns each person's tasks with their dates and estimates, and moving one
   * is the same PATCH the Gantt bar sends, which already drags every successor
   * along with it.
   *
   * Opened rather than always shown, because a week that balances should be a
   * table of figures and nothing else.
   */
  const [levelling, setLevelling] = useState<string | null>(null);

  const push = useMutation({
    mutationFn: (input: { id: string; startsOn: string }) =>
      api(`/api/projects/tasks/${input.id}`, {
        method: "PATCH",
        body: JSON.stringify({ startsOn: input.startsOn }),
      }),
    onSuccess: () =>
      qc.invalidateQueries({ queryKey: ["projects", "planner"] }),
  });

  const { data, isLoading, error } = useQuery({
    queryKey: ["projects", "planner", range.from, range.to],
    enabled: week !== null,
    queryFn: () =>
      api<{
        workingDays: number;
        capacityMinutes: number;
        people: {
          userId: string;
          name: string;
          bookedMinutes: number;
          loggedMinutes: number;
          overBy: number;
          tasks: Task[];
        }[];
        unassigned: Task[];
      }>(`/api/projects/planner?from=${range.from}&to=${range.to}`),
  });

  return (
    <Page>
      {/* Two dates, sized like dates: unconstrained they stretched across
          the whole screen and read as the page's main input. */}
      <Toolbar className="justify-end">
        <Input
          type="date"
          className="w-40"
          value={range.from}
          onChange={(e) => setRange({ ...range, from: e.currentTarget.value })}
          aria-label="From"
        />
        <Input
          type="date"
          className="w-40"
          value={range.to}
          onChange={(e) => setRange({ ...range, to: e.currentTarget.value })}
          aria-label="To"
        />
      </Toolbar>

      {isLoading || week === null ? (
        <Loading />
      ) : error ? (
        <ErrorNote error={error} />
      ) : (
        <div className="flex flex-col gap-(--gap-toolbar)">
          <p style={muted}>
            {data?.workingDays} working days ·{" "}
            {hours(data?.capacityMinutes ?? 0)} each
          </p>
          {!data?.people.length ? (
            <Empty title="Nobody is booked in this window">
              Give a task dates and an owner and it will show here.
            </Empty>
          ) : (
            <Table headers={["Person", "Booked", "Logged", "Over by", ""]}>
              {data.people.map((p) => (
                <Row key={p.userId}>
                  <td>{p.name}</td>
                  <td>{hours(p.bookedMinutes)}</td>
                  <td>{hours(p.loggedMinutes)}</td>
                  <td
                    style={p.overBy ? { color: "var(--text-danger)" } : muted}
                  >
                    {p.overBy ? hours(p.overBy) : "—"}
                  </td>
                  <td className="text-right">
                    {p.overBy ? (
                      <Button
                        variant="secondary"
                        aria-expanded={levelling === p.userId}
                        onClick={() =>
                          setLevelling(levelling === p.userId ? null : p.userId)
                        }
                      >
                        {levelling === p.userId ? "Close" : "What to move"}
                      </Button>
                    ) : null}
                  </td>
                </Row>
              ))}
            </Table>
          )}
          {/*
            What is causing it, heaviest first — moving the biggest job recovers
            the most for one decision, and the amount it recovers is shown so
            somebody can stop as soon as the week fits.
          */}
          {levelling
            ? (() => {
                const person = data?.people.find((p) => p.userId === levelling);
                if (!person) return null;
                const heaviest = [...person.tasks].sort(
                  (a, b) => (b.estimateMinutes ?? 0) - (a.estimateMinutes ?? 0),
                );
                return (
                  <Card className="flex flex-col gap-(--gap-toolbar)">
                    <SectionHeading>
                      {person.name} is {hours(person.overBy)} over
                    </SectionHeading>
                    <p className="text-sm" style={muted}>
                      Pushing a job out moves everything waiting on it too, the
                      same as dragging its bar on the plan. Nothing is
                      reassigned — who does the work is a decision for a person.
                    </p>
                    <Table
                      headers={["Job", "Starts", "Hours", "Would recover", ""]}
                    >
                      {heaviest.map((t) => (
                        <Row key={t.id}>
                          <td className="py-2">{t.subject}</td>
                          <td style={muted}>
                            {t.startsOn ? formatDate(t.startsOn) : "—"}
                          </td>
                          <td>{hours(t.estimateMinutes ?? 0)}</td>
                          <td style={muted}>
                            {hours(
                              Math.min(person.overBy, t.estimateMinutes ?? 0),
                            )}
                          </td>
                          <td className="text-right">
                            <Button
                              variant="secondary"
                              disabled={!t.startsOn || push.isPending}
                              needs={{ projects: ["update"] }}
                              onClick={() =>
                                t.startsOn &&
                                push.mutate({
                                  id: t.id,
                                  // A week out. Working days are the server's
                                  // business — it reschedules from the
                                  // business's own calendar — so this asks for
                                  // seven days later and lets it decide.
                                  startsOn: plusDays(t.startsOn, 7),
                                })
                              }
                            >
                              Push out a week
                            </Button>
                          </td>
                        </Row>
                      ))}
                    </Table>
                    {push.error ? <ErrorNote error={push.error} /> : null}
                  </Card>
                );
              })()
            : null}

          {data?.unassigned.length ? (
            <p style={muted}>
              {data.unassigned.length} dated task
              {data.unassigned.length > 1 ? "s" : ""} with nobody on{" "}
              {data.unassigned.length > 1 ? "them" : "it"}.
            </p>
          ) : null}
        </div>
      )}
    </Page>
  );
}

// --- time -------------------------------------------------------------------

function TimeScreen() {
  const qc = useQueryClient();
  const [week, setRange] = useWeek();
  const range = week ?? NO_RANGE;
  /**
   * Whose hours, and the answer is "mine" until somebody asks otherwise.
   *
   * A timesheet is a personal screen; everybody's by default is how a business
   * finds out its staff can read each other's days. The manager's half is the
   * one route in this module nothing called — built, gated and answering, with
   * no screen — so a week of your own hours was all this screen could show,
   * and "what did the team log last month, and how much of it is still
   * billable" had no answer anywhere in the product.
   */
  const [everyone, setEveryone] = useState(false);
  const [who, setWho] = useState("");
  const [unbilled, setUnbilled] = useState(false);
  // The team's hours carry the team's cost, which the server opens only to
  // whoever plans the job or sets its budget.
  const canReport = may("projects", "update") || may("projects", "budget");
  /*
   * Whose hours the form books. Your own, unless you may plan the job: the
   * server refuses anybody else's without `projects:update`, so the picker is
   * not offered to somebody it would only refuse.
   */
  const canBookForOthers = may("projects", "update");

  const people = useQuery({
    queryKey: ["projects", "people"],
    enabled: everyone || canBookForOthers,
    queryFn: () =>
      api<{ people: { userId: string; name: string }[] }>(
        "/api/projects/people",
      ),
  });

  const team = useQuery({
    queryKey: ["projects", "time", "all", range.from, range.to, who, unbilled],
    enabled: everyone && canReport && week !== null,
    queryFn: () =>
      api<{
        entries: {
          entry: {
            id: string;
            spentOn: string;
            minutes: number;
            comment: string | null;
            billable: boolean;
            costCents: number | null;
            chargeCents: number | null;
            invoiceLineId: string | null;
          };
          projectKey: string | null;
          taskSubject: string | null;
          personName: string | null;
        }[];
        totals: {
          minutes: number;
          costCents: number;
          chargeCents: number;
          unbilledCents: number;
        };
      }>(
        `/api/projects/time?from=${range.from}&to=${range.to}${
          who ? `&userId=${encodeURIComponent(who)}` : ""
        }${unbilled ? "&unbilled=yes" : ""}`,
      ),
  });

  /*
   * Your own hours are behind the permission to log them. A reader was sent
   * to ask for them anyway, refused, and shown the refusal in red under a form
   * that looked ready to type into.
   */
  const logs = may("projects", "log-time");
  const { data, isLoading, error } = useQuery({
    queryKey: ["projects", "time", "mine", range.from, range.to],
    enabled: logs && !everyone && week !== null,
    queryFn: () =>
      api<{
        entries: {
          entry: {
            id: string;
            spentOn: string;
            minutes: number;
            comment: string | null;
            billable: boolean;
          };
          projectKey: string | null;
          taskSubject: string | null;
        }[];
        totalMinutes: number;
      }>(`/api/projects/time/mine?from=${range.from}&to=${range.to}`),
  });

  /*
   * Today where the business is, not in UTC: the browser's `toISOString()` is
   * tomorrow every American evening, and the From and To above already came
   * from the business's zone — so the box said the 10th under a week that
   * ended on the 9th. Empty until somebody types one means "today".
   */
  const today = ui.businessToday();
  const [form, setForm] = useState({
    projectId: "",
    taskId: "",
    spentOn: "",
    minutes: "",
    comment: "",
    userId: "",
  });

  // The job's open tasks, so an hour can say what it was spent on.
  const jobTasks = useQuery({
    queryKey: ["projects", "tasks", form.projectId, "open"],
    enabled: Boolean(form.projectId) && may("projects", "read"),
    queryFn: () =>
      api<{ tasks: { id: string; subject: string }[] }>(
        `/api/projects/${form.projectId}/tasks?open=yes`,
      ),
  });

  /*
   * What the hour just logged did to the job's budget. The server has always
   * sent it back; this screen used to drop it, so somebody logging the hour
   * that took a job over was never told.
   */
  const [position, setPosition] = useState<BudgetPosition | null>(null);
  // Whether no rate covered the day just logged, so the hour carries no price
  // until one is set; it is priced when a rate covering that day is added.
  const [unpriced, setUnpriced] = useState(false);

  /**
   * Putting an hour right, rather than deleting and retyping it.
   *
   * Removing the entry was the only thing this screen could do to one, so a
   * day typed as 8 instead of 0.8, or an hour ticked billable that should not
   * have been, meant losing the line and writing it again. The server takes a
   * correction and refuses only where it must — an hour already on an invoice
   * is not editable, and says to credit the invoice instead.
   */
  /**
   * The row whose hours could not be read, and why.
   *
   * The hours box on a row saves when it is left and keeps its own text, so
   * it cannot say this itself the way a box on a form does. "1,5" in it was
   * not a number and was dropped without a word.
   */
  const [unread, setUnread] = useState<{ id: string; reason: string } | null>(
    null,
  );

  const amend = useMutation({
    mutationFn: (input: {
      id: string;
      minutes?: number;
      billable?: boolean;
      spentOn?: string;
    }) =>
      api(`/api/projects/time/${input.id}`, {
        method: "PATCH",
        body: JSON.stringify({
          ...(input.minutes === undefined ? {} : { minutes: input.minutes }),
          ...(input.billable === undefined ? {} : { billable: input.billable }),
          ...(input.spentOn === undefined ? {} : { spentOn: input.spentOn }),
        }),
      }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["projects", "time"] }),
  });

  const remove = useMutation({
    mutationFn: (id: string) =>
      api(`/api/projects/time/${id}`, { method: "DELETE" }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["projects", "time"] }),
  });

  const log = useMutation({
    mutationFn: () => {
      // Whole minutes, read strictly: "1e2" was a hundred of them.
      const minutes = money.read(form.minutes, "quantity", 0);
      if ("reason" in minutes) throw new Error(minutes.reason);
      return api<{ budget?: BudgetPosition; unpriced?: boolean }>(
        "/api/projects/time",
        {
          method: "POST",
          body: JSON.stringify({
            projectId: form.projectId,
            ...(form.taskId ? { taskId: form.taskId } : {}),
            spentOn: form.spentOn || today,
            comment: form.comment,
            minutes: minutes.value,
            ...(canBookForOthers && form.userId ? { userId: form.userId } : {}),
          }),
        },
      );
    },
    onSuccess: (result) => {
      setForm({ ...form, minutes: "", comment: "" });
      setPosition(result.budget ?? null);
      setUnpriced(result.unpriced === true);
      qc.invalidateQueries({ queryKey: ["projects", "time"] });
    },
  });

  return (
    <Page>
      <Toolbar className="justify-between">
        <Toolbar>
          <Field label="From">
            <Input
              type="date"
              value={range.from}
              onChange={(e) =>
                setRange({ ...range, from: e.currentTarget.value })
              }
            />
          </Field>
          <Field label="To">
            <Input
              type="date"
              value={range.to}
              onChange={(e) =>
                setRange({ ...range, to: e.currentTarget.value })
              }
            />
          </Field>
        </Toolbar>
        {canReport ? (
          <Toolbar>
            <Select
              aria-label="Whose hours"
              value={everyone ? "everyone" : "mine"}
              onChange={(e) =>
                setEveryone(e.currentTarget.value === "everyone")
              }
            >
              <option value="mine">My hours</option>
              <option value="everyone">Everyone's hours</option>
            </Select>
            {everyone ? (
              <>
                <Select
                  aria-label="Which person"
                  value={who}
                  onChange={(e) => setWho(e.currentTarget.value)}
                >
                  <option value="">Everybody</option>
                  {(people.data?.people ?? []).map((p) => (
                    <option key={p.userId} value={p.userId}>
                      {p.name}
                    </option>
                  ))}
                </Select>
                <Select
                  aria-label="Which hours"
                  value={unbilled ? "unbilled" : "all"}
                  onChange={(e) =>
                    setUnbilled(e.currentTarget.value === "unbilled")
                  }
                >
                  <option value="all">Every hour</option>
                  <option value="unbilled">Still to bill</option>
                </Select>
              </>
            ) : null}
          </Toolbar>
        ) : null}
      </Toolbar>

      <Card className="flex flex-col gap-(--gap-toolbar)">
        <Writable needs={{ projects: ["log-time"] }}>
          <Toolbar>
            <Field label="Job">
              <ProjectPicker
                value={form.projectId || null}
                onChange={(id) =>
                  setForm({ ...form, projectId: id, taskId: "" })
                }
              />
            </Field>
            {jobTasks.data?.tasks.length ? (
              <Field label="Task">
                <Select
                  value={form.taskId}
                  onChange={(e) =>
                    setForm({ ...form, taskId: e.currentTarget.value })
                  }
                >
                  <option value="">The job as a whole</option>
                  {jobTasks.data.tasks.map((t) => (
                    <option key={t.id} value={t.id}>
                      {t.subject}
                    </option>
                  ))}
                </Select>
              </Field>
            ) : null}
            {canBookForOthers ? (
              <Field label="Who">
                <Select
                  value={form.userId}
                  onChange={(e) =>
                    setForm({ ...form, userId: e.currentTarget.value })
                  }
                >
                  <option value="">Me</option>
                  {(people.data?.people ?? []).map((p) => (
                    <option key={p.userId} value={p.userId}>
                      {p.name}
                    </option>
                  ))}
                </Select>
              </Field>
            ) : null}
            <Field label="Day">
              <Input
                type="date"
                value={form.spentOn || today}
                onChange={(e) =>
                  setForm({ ...form, spentOn: e.currentTarget.value })
                }
              />
            </Field>
            <Field label="Minutes">
              <Input
                figure="quantity"
                figureDecimals={0}
                value={form.minutes}
                onChange={(e) =>
                  setForm({ ...form, minutes: e.currentTarget.value })
                }
              />
            </Field>
            <Field label="What you did">
              <Input
                value={form.comment}
                onChange={(e) =>
                  setForm({ ...form, comment: e.currentTarget.value })
                }
              />
            </Field>
            <Button
              needs={{ projects: ["log-time"] }}
              disabled={
                !form.minutes.trim() ||
                money.problem(form.minutes, "quantity", 0) !== undefined
              }
              onClick={() => log.mutate()}
            >
              Log it
            </Button>
          </Toolbar>
        </Writable>
        {log.error ? <ErrorNote error={log.error} /> : null}
        <BudgetNote position={position} />
        {unpriced ? (
          <Warning>
            No hourly rate covers that day, so these hours carry no price yet.
            Add a rate starting on or before it in the Projects settings and
            they are priced from it; billable hours cannot be invoiced until
            then.
          </Warning>
        ) : null}
      </Card>

      {remove.error ? <ErrorNote error={remove.error} /> : null}
      {/* "credit the invoice instead" is the one to read. */}
      {amend.error ? <ErrorNote error={amend.error} /> : null}

      {everyone ? (
        team.isLoading || week === null ? (
          <Loading />
        ) : team.error ? (
          <ErrorNote error={team.error} />
        ) : !team.data?.entries.length ? (
          <Empty title="Nothing logged in that range">
            Widen the dates, or drop the filter — hours only appear here once
            somebody has logged them.
          </Empty>
        ) : (
          <>
            {/* Cost is what the hours cost the business; charge is what they
                are worth to it; the third figure is the one a business acts
                on, because it is money already earned and not yet asked for. */}
            <Toolbar className="mb-(--gap-toolbar)">
              <StatFigure
                label="Logged"
                value={hours(team.data.totals.minutes)}
              />
              <StatFigure
                label="Cost"
                value={formatMoney(team.data.totals.costCents)}
              />
              <StatFigure
                label="Worth"
                value={formatMoney(team.data.totals.chargeCents)}
              />
              <StatFigure
                label="Still to bill"
                value={formatMoney(team.data.totals.unbilledCents)}
              />
            </Toolbar>
            <Table
              headers={[
                "Day",
                "Who",
                "Job",
                "What",
                "Hours",
                "Billable",
                { label: "Worth", money: true },
              ]}
            >
              {team.data.entries.map((r) => (
                <Row key={r.entry.id}>
                  <td>{formatDate(r.entry.spentOn)}</td>
                  {/* A name, or nothing: an id that is no longer a member of
                      this business resolves to nobody on the server rather
                      than printing a stranger. */}
                  <td>{r.personName ?? "—"}</td>
                  <td>{r.projectKey ?? "—"}</td>
                  <td>{r.taskSubject ?? r.entry.comment ?? "—"}</td>
                  <td>{hours(r.entry.minutes)}</td>
                  <td style={muted}>
                    {r.entry.billable
                      ? r.entry.invoiceLineId
                        ? "Invoiced"
                        : "Yes"
                      : "No"}
                  </td>
                  <td className="money">
                    {formatMoney(r.entry.chargeCents ?? 0)}
                  </td>
                </Row>
              ))}
            </Table>
          </>
        )
      ) : !logs ? null : isLoading || week === null ? (
        <Loading />
      ) : error ? (
        <ErrorNote error={error} />
      ) : !data?.entries.length ? (
        <Empty title="Nothing logged in that range">
          Hours logged against a job become invoice lines without being retyped.
        </Empty>
      ) : (
        <>
          <p className="mb-(--gap-toolbar)" style={muted}>
            {hours(data.totalMinutes)} between those dates
          </p>
          <Table headers={["Day", "Job", "Task", "Hours", "Billable", ""]}>
            {data.entries.map((r) => (
              <Row key={r.entry.id}>
                <td>{formatDate(r.entry.spentOn)}</td>
                <td>{r.projectKey ?? "—"}</td>
                <td>{r.taskSubject ?? r.entry.comment ?? "—"}</td>
                <td>
                  <Input
                    className="w-20 text-xs"
                    figure="quantity"
                    figureDecimals={2}
                    aria-label={`Hours on ${formatDate(r.entry.spentOn)}`}
                    aria-invalid={unread?.id === r.entry.id || undefined}
                    defaultValue={(r.entry.minutes / 60).toFixed(2)}
                    disabled={!may("projects", "log-time")}
                    title={may("projects", "log-time") ? undefined : REFUSED}
                    onBlur={(e) => {
                      const typed = e.currentTarget.value;
                      const reason = money.problem(typed, "quantity", 2);
                      setUnread(reason ? { id: r.entry.id, reason } : null);
                      const minutes = typedMinutes(typed);
                      if (
                        minutes !== undefined &&
                        minutes > 0 &&
                        minutes !== r.entry.minutes
                      ) {
                        amend.mutate({ id: r.entry.id, minutes });
                      }
                    }}
                  />
                  {unread?.id === r.entry.id ? (
                    <span
                      role="alert"
                      className="mt-1 block text-xs"
                      style={{ color: "var(--text-danger)" }}
                    >
                      {unread.reason}
                    </span>
                  ) : null}
                </td>
                <td>
                  <Button
                    variant="secondary"
                    aria-label={`Billable on ${formatDate(r.entry.spentOn)}`}
                    needs={{ projects: ["log-time"] }}
                    onClick={() =>
                      amend.mutate({
                        id: r.entry.id,
                        billable: !r.entry.billable,
                      })
                    }
                  >
                    {r.entry.billable ? "Yes" : "No"}
                  </Button>
                </td>
                <td>
                  {/*
                   * A timesheet nobody can correct is a timesheet people stop
                   * filling in. An hour already on an invoice is refused by
                   * the route, and the message says to credit the invoice.
                   */}
                  <ConfirmButton
                    variant="secondary"
                    danger
                    title="Remove this hour?"
                    message="The minutes and what was written against them go, and nothing keeps a copy. An hour already on an invoice is refused — credit the invoice instead."
                    confirmLabel="Remove it"
                    needs={{ projects: ["log-time"] }}
                    onConfirm={() => remove.mutate(r.entry.id)}
                  >
                    Remove
                  </ConfirmButton>
                </td>
              </Row>
            ))}
          </Table>
        </>
      )}
    </Page>
  );
}

// --- budgets ----------------------------------------------------------------

/**
 * Setting what a job is meant to cost.
 *
 * The budgets screen showed "no budget" against every job and offered no way
 * to give one, so the whole planned-against-actual half of this module — the
 * reason it carries an accounting class at all — was unreachable.
 *
 * A line is either hours of somebody's time, priced from the rate card on the
 * date the budget is priced, or a quantity of a cost type. Both are worked out
 * by the server: a budget priced in the browser would disagree with the ledger
 * the moment a rate changed.
 */
function BudgetFor({
  project,
  onClose,
  onSaved,
}: {
  project: { id: string; key: string; name: string } | null;
  onClose: () => void;
  onSaved: () => void;
}) {
  const [name, setName] = useState("Budget");
  const [pricedOn, setPricedOn] = useState(ui.businessToday());
  const [lines, setLines] = useState<
    { kind: string; quantity: string; userId: string; costTypeId: string }[]
  >([{ kind: "labour", quantity: "", userId: "*", costTypeId: "" }]);

  const people = useQuery({
    queryKey: ["projects", "people"],
    queryFn: () =>
      api<{ people: { userId: string; name: string }[] }>(
        "/api/projects/people",
      ),
  });
  const costTypes = useQuery({
    queryKey: ["projects", "cost-types"],
    queryFn: () =>
      api<{ costTypes: { id: string; name: string }[] }>(
        "/api/projects/cost-types",
      ),
  });

  /**
   * The budgets this job already has.
   *
   * The planned figure is their sum, which is right — a build is budgeted in
   * phases — and was unreadable while the screen showed only the total: a job
   * planned at £14,000 gave no way to see it was £4,000 typed once and £10,000
   * typed twice. Listing them is what makes removing the wrong one possible.
   */
  const existing = useQuery({
    queryKey: ["projects", "budgets", project?.id],
    enabled: Boolean(project),
    queryFn: () =>
      api<{
        budgets: {
          id: string;
          name: string;
          pricedOn: string;
          plannedLabourCents: number;
          plannedUnitCents: number;
          lines: {
            kind: string;
            userId: string | null;
            costTypeId: string | null;
            quantity: number;
          }[];
        }[];
      }>(`/api/projects/${project?.id}/budgets`),
  });

  const drop = useMutation({
    mutationFn: (id: string) =>
      api(`/api/projects/budgets/${id}`, { method: "DELETE" }),
    onSuccess: () => {
      existing.refetch();
      onSaved();
    },
  });

  /**
   * Which budget this form is correcting, if any.
   *
   * A correction is the same form with the same fields, so it is the same
   * form — not a second dialog that would drift from this one the first time a
   * field is added to either.
   */
  const [correcting, setCorrecting] = useState<string | null>(null);

  /**
   * What a line's box holds, in what the server counts: minutes of somebody's
   * time, thousandths of a cost. Nothing when it cannot be read.
   */
  const stored = (l: { kind: string; quantity: string }) => {
    if (l.kind === "labour") return typedMinutes(l.quantity);
    const units = money.read(l.quantity, "quantity");
    return "value" in units ? units.value : undefined;
  };
  // Hours are kept to hundredths and a count to thousandths.
  const unreadable = lines.some(
    (l) =>
      money.problem(l.quantity, "quantity", l.kind === "labour" ? 2 : 3) !==
      undefined,
  );

  const body = () =>
    JSON.stringify({
      name,
      pricedOn,
      lines: lines
        .filter((l) => (stored(l) ?? 0) > 0)
        .map((l) =>
          l.kind === "labour"
            ? {
                // Minutes, because that is what the server prices in and
                // what a time entry is stored as. Typed as hours, because
                // that is what somebody costing a job says out loud —
                // sending the typed number straight through priced forty
                // hours of work at twenty-six pounds.
                kind: "labour",
                quantity: stored(l),
                userId: l.userId,
              }
            : {
                // Thousandths, for the same reason: the server stores a
                // count of a cost type to three places so that 2.5 bags is
                // a quantity. The typed count went through as it was, so ten
                // units at fifty dollars budgeted fifty cents and 2.5 was
                // refused as not a whole number.
                kind: "units",
                quantity: stored(l),
                costTypeId: l.costTypeId,
              },
        ),
    });

  const done = () => {
    // Stay open: somebody who has just saved one is often about to look at
    // what the job now adds up to, and closing hides it.
    //
    // But not with the figure still in the form. It stayed, the button stayed
    // live, and a second press added the same budget again, which the planned
    // total then counted twice. The saved one is in the list above; the form
    // goes back to empty, which shuts the button until something is typed.
    setName("Budget");
    setLines([{ kind: "labour", quantity: "", userId: "*", costTypeId: "" }]);
    setCorrecting(null);
    existing.refetch();
    onSaved();
  };

  const save = useMutation({
    mutationFn: () =>
      api(`/api/projects/${project?.id}/budgets`, {
        method: "POST",
        body: body(),
      }),
    onSuccess: done,
  });

  /**
   * Saving a correction: one request, and the old budget goes with it.
   *
   * Doing this as delete-then-save from here would be two requests, and a
   * failure between them would leave the job with no budget and its planned
   * figure quietly wrong. The server does both in one transaction.
   */
  const replace = useMutation({
    mutationFn: (id: string) =>
      api(`/api/projects/budgets/${id}/replace`, {
        method: "POST",
        body: body(),
      }),
    onSuccess: done,
  });

  /** Load a budget back into the form, hours as hours. */
  const correct = (b: {
    id: string;
    name: string;
    pricedOn: string;
    lines: {
      kind: string;
      userId: string | null;
      costTypeId: string | null;
      quantity: number;
    }[];
  }) => {
    setCorrecting(b.id);
    setName(b.name);
    setPricedOn(b.pricedOn.slice(0, 10));
    setLines(
      b.lines.length
        ? b.lines.map((l) => ({
            kind: l.kind,
            // Stored in minutes or thousandths, typed in hours or units —
            // the same conversion the save does, run the other way, and
            // written so the save can read it back: hours to the hundredth,
            // a count the way this business writes a number.
            quantity:
              l.kind === "labour"
                ? money.shown(
                    Math.round((l.quantity * 100) / 60),
                    "quantity",
                    2,
                  )
                : money.shown(l.quantity, "quantity"),
            userId: l.userId ?? "*",
            costTypeId: l.costTypeId ?? "",
          }))
        : [{ kind: "labour", quantity: "", userId: "*", costTypeId: "" }],
    );
  };

  const setLine = (i: number, patch: Record<string, string>) =>
    setLines(lines.map((l, at) => (at === i ? { ...l, ...patch } : l)));

  return (
    <Dialog
      title={project ? `Budget for ${project.key}` : "Budget"}
      open={Boolean(project)}
      onClose={onClose}
      size="lg"
    >
      <div className="flex flex-col gap-(--gap-toolbar)">
        {existing.data?.budgets.length ? (
          <div>
            <SectionHeading level={3}>Already on this job</SectionHeading>
            <Table
              headers={[
                "Budget",
                "Priced on",
                { label: "Planned", money: true },
                "",
              ]}
            >
              {existing.data.budgets.map((b) => (
                <Row key={b.id}>
                  <td className="py-2">{b.name}</td>
                  <td style={muted}>{formatDate(b.pricedOn)}</td>
                  <td className="money">
                    {formatMoney(b.plannedLabourCents + b.plannedUnitCents)}
                  </td>
                  <td className="text-right">
                    {/*
                    A correction is still a replacement, deliberately: the lines
                    are priced by the server from the rate card on the budget's
                    own date, so repricing in place would be a different budget
                    wearing the same id, and a ratio a report showed last week
                    would change with nothing recording that it had.

                    What changed is that it is one action rather than two. This
                    loads the budget back into the form below; saving sends both
                    halves to the server, which does them in one transaction.
                  */}
                    <div className="flex justify-end gap-(--gap-toolbar)">
                      <Button
                        variant="secondary"
                        disabled={drop.isPending || replace.isPending}
                        onClick={() => correct(b)}
                      >
                        {correcting === b.id ? "Correcting…" : "Correct"}
                      </Button>
                      <ConfirmButton
                        variant="secondary"
                        danger
                        disabled={drop.isPending || replace.isPending}
                        title={`Remove the ${b.name} budget?`}
                        message="Its priced lines go with it, and the job is left with nothing to measure what it has spent against. The hours and costs themselves stay. To change the figures rather than lose them, correct it."
                        confirmLabel="Remove the budget"
                        needs={{ projects: ["delete"] }}
                        onConfirm={() => drop.mutate(b.id)}
                      >
                        Remove
                      </ConfirmButton>
                    </div>
                  </td>
                </Row>
              ))}
            </Table>
            {drop.error ? <ErrorNote error={drop.error} /> : null}
          </div>
        ) : existing.error ? (
          /*
           * Said out loud, rather than the nothing this drew before. The
           * section is absent when a job has no budget, so a failed read left
           * the dialog looking like a job that has never been priced — and
           * the next thing somebody does is type the budget it already has,
           * twice into the planned figure.
           */
          <Warning>
            The budgets already on this job did not load. Try again before
            adding one.
          </Warning>
        ) : null}

        <div className="grid gap-(--gap-toolbar) sm:grid-cols-2">
          <Field label="Called">
            <Input
              value={name}
              onChange={(e) => setName(e.currentTarget.value)}
            />
          </Field>
          <Field
            label="Priced on"
            hint="Which rates to use. Last year's budget costs last year's rates."
          >
            <Input
              type="date"
              value={pricedOn}
              onChange={(e) => setPricedOn(e.currentTarget.value)}
            />
          </Field>
        </div>

        {lines.map((line, i) => (
          // Position is the identity here: these are rows in a form, and two
          // identical lines are a thing somebody may legitimately type.
          <div
            // biome-ignore lint/suspicious/noArrayIndexKey: rows have no id yet
            key={i}
            className="grid gap-(--gap-toolbar) sm:grid-cols-[minmax(0,11rem)_minmax(0,1fr)_minmax(0,7rem)]"
          >
            <Select
              value={line.kind}
              aria-label={`Line ${i + 1} kind`}
              onChange={(e) => setLine(i, { kind: e.currentTarget.value })}
            >
              <option value="labour">Somebody's time</option>
              <option value="units">A cost</option>
            </Select>
            {line.kind === "labour" ? (
              <Select
                value={line.userId}
                aria-label={`Line ${i + 1} who`}
                onChange={(e) => setLine(i, { userId: e.currentTarget.value })}
              >
                <option value="*">Anybody, at the standard rate</option>
                {/*
                  A line priced at somebody's rate, where that somebody has
                  since left, matches no option — so the box showed "Anybody, at
                  the standard rate" and saving the estimate moved the line onto
                  that rate. An estimate quietly repriced by opening it.
                */}
                {line.userId !== "*" &&
                !(people.data?.people ?? []).some(
                  (p) => p.userId === line.userId,
                ) ? (
                  <option value={line.userId}>Somebody who has left</option>
                ) : null}
                {(people.data?.people ?? []).map((p) => (
                  <option key={p.userId} value={p.userId}>
                    {p.name}
                  </option>
                ))}
              </Select>
            ) : (
              <Select
                value={line.costTypeId}
                aria-label={`Line ${i + 1} cost`}
                onChange={(e) =>
                  setLine(i, { costTypeId: e.currentTarget.value })
                }
              >
                <option value="">Choose a cost</option>
                {(costTypes.data?.costTypes ?? []).map((t) => (
                  <option key={t.id} value={t.id}>
                    {t.name}
                  </option>
                ))}
              </Select>
            )}
            {/* In one cell, so the reason it prints stays under its own box. */}
            <div>
              <Input
                figure="quantity"
                figureDecimals={line.kind === "labour" ? 2 : 3}
                placeholder={line.kind === "labour" ? "hours" : "how many"}
                title={
                  line.kind === "labour"
                    ? "Hours. Priced from the rate card on the date above."
                    : "How many, at this cost type's own rate."
                }
                aria-label={`Line ${i + 1} quantity`}
                value={line.quantity}
                onChange={(e) =>
                  setLine(i, { quantity: e.currentTarget.value })
                }
              />
            </div>
          </div>
        ))}

        <Toolbar>
          <Button
            variant="secondary"
            onClick={() =>
              setLines([
                ...lines,
                { kind: "labour", quantity: "", userId: "*", costTypeId: "" },
              ])
            }
          >
            Another line
          </Button>
        </Toolbar>

        {save.error ? <ErrorNote error={save.error} /> : null}
        {replace.error ? <ErrorNote error={replace.error} /> : null}
        <Toolbar className="justify-end">
          {/*
          Leaving a correction has to be possible without saving it, or the only
          way out of one started by mistake is to save a budget nobody wanted.
        */}
          <Button
            variant="secondary"
            onClick={() => {
              if (!correcting) return onClose();
              setCorrecting(null);
              setName("Budget");
              setPricedOn(ui.businessToday());
              setLines([
                { kind: "labour", quantity: "", userId: "*", costTypeId: "" },
              ]);
            }}
          >
            {correcting ? "Leave it as it was" : "Cancel"}
          </Button>
          <Button
            disabled={
              save.isPending ||
              replace.isPending ||
              unreadable ||
              !lines.some((l) => (stored(l) ?? 0) > 0)
            }
            needs={{ projects: ["budget"] }}
            onClick={() =>
              correcting ? replace.mutate(correcting) : save.mutate()
            }
          >
            {correcting ? "Save the correction" : "Save the budget"}
          </Button>
        </Toolbar>
      </div>
    </Dialog>
  );
}

function MoneyScreen() {
  // Above the early returns, where every hook has to be: putting these below
  // them made the hook order depend on whether the fetch had finished, and
  // React answered with a blank screen rather than a budgets page.
  const qc = useQueryClient();
  const [budgeting, setBudgeting] = useState<{
    id: string;
    key: string;
    name: string;
  } | null>(null);

  const { data, isLoading, error } = useQuery({
    queryKey: ["projects", "money"],
    queryFn: () =>
      api<{
        projects: {
          id: string;
          name: string;
          key: string;
          labourCents: number;
          unbilledCents: number;
          costCents: number;
          plannedCents: number;
        }[];
      }>("/api/projects/money"),
  });

  if (isLoading) return <Loading />;
  if (error) return <ErrorNote error={error} />;

  const rows = data?.projects ?? [];

  return (
    <Page>
      {!rows.length ? (
        <Empty title="No jobs to cost yet">
          Every job here shows what it was meant to cost and what it has.
        </Empty>
      ) : (
        <Table
          headers={[
            "Job",
            { label: "Planned", money: true },
            { label: "Labour", money: true },
            { label: "Other costs", money: true },
            { label: "Not yet invoiced", money: true },
            "Spent",
          ]}
        >
          {rows.map((r) => {
            const actual = r.labourCents + r.costCents;
            // Null rather than nought when nothing was planned: a job with no
            // budget is not a job nought per cent through one.
            const ratio = r.plannedCents
              ? Math.round((actual / r.plannedCents) * 100)
              : null;
            return (
              <Row key={r.id}>
                <td>
                  <span style={muted}>{r.key}</span> {r.name}
                </td>
                <td>{r.plannedCents ? formatMoney(r.plannedCents) : "—"}</td>
                <td>{formatMoney(r.labourCents)}</td>
                <td>{formatMoney(r.costCents)}</td>
                <td>{formatMoney(r.unbilledCents)}</td>
                <td
                  style={
                    ratio !== null && ratio > 100
                      ? { color: "var(--text-danger)" }
                      : muted
                  }
                >
                  {/*
                    "no budget" used to be the end of it: the figure said one
                    was missing and nothing on the screen could give it one.
                    And only for somebody who may set one: to a reader the
                    button opened an editor whose Save would be refused.
                  */}
                  {!may("projects", "budget") ? (
                    <span className="text-xs">
                      {ratio === null ? "no budget" : `${ratio}%`}
                    </span>
                  ) : (
                    <button
                      type="button"
                      // min-h-6: a 24px touch target. The text is tiny because
                      // the column is a figure, but the thing to press must not
                      // be.
                      className="text-xs underline inline-flex min-h-6 items-center"
                      /*
                      The visible text comes first in the name, then what
                      pressing it does.
                      
                      This said only "Budget for PUP155" while the button showed
                      "0" or "set a budget", on the reasoning that a name should
                      not change every time a number does — which is true and is
                      not the whole rule. Somebody driving the screen by voice
                      says what they can see ("click set a budget"), and a name
                      that does not contain the visible words cannot be reached
                      that way at all. WCAG calls it Label in Name, and the
                      accessibility walk against the demo named this screen.
                    */
                      aria-label={`${ratio === null ? "set a budget" : `${ratio}%`} — budget for ${r.key}`}
                      onClick={() =>
                        setBudgeting({ id: r.id, key: r.key, name: r.name })
                      }
                    >
                      {ratio === null ? "set a budget" : `${ratio}%`}
                    </button>
                  )}
                </td>
              </Row>
            );
          })}
        </Table>
      )}

      <BudgetFor
        project={budgeting}
        onClose={() => setBudgeting(null)}
        onSaved={() => qc.invalidateQueries({ queryKey: ["projects"] })}
      />
    </Page>
  );
}

// --- settings ---------------------------------------------------------------

const DAY_NAMES = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

/**
 * What an hour costs and what it is charged at.
 *
 * Without a rate every money figure in this module is zero — the budgets
 * screen, the unbilled total, the ratio spent. The routes existed from the
 * first commit and nothing could reach them, so the only way to set a rate was
 * to call the API by hand, which is not a way.
 *
 * `*` as the person means the business default, which is what a firm billing
 * one rate for everybody actually wants.
 */
/**
 * Jobs that come round again.
 *
 * The gap the audit named: templates exist and scheduling them does not, so a
 * firm doing the same monthly maintenance visit copies the plan by hand and
 * picks the dates again every time.
 *
 * A schedule is which job to copy and how often. It makes ordinary projects —
 * the moment one exists it is a job somebody is doing, and nothing here owns
 * it — so pausing or deleting a schedule leaves everything it has already made
 * exactly where it is.
 */
function Recurring() {
  const qc = useQueryClient();
  const [form, setForm] = useState({
    templateProjectId: "",
    every: "1m",
    nextOn: ui.businessToday(),
  });

  const projects = useProjects();
  const schedules = useQuery({
    queryKey: ["projects", "schedules"],
    queryFn: () =>
      api<{
        schedules: {
          schedule: {
            id: string;
            everyMonths: number | null;
            everyWeeks: number | null;
            nextOn: string;
            lastRunOn: string | null;
            pausedAt: string | null;
          };
          templateName: string | null;
          templateKey: string | null;
        }[];
      }>("/api/projects/schedules"),
  });

  const settle = () =>
    qc.invalidateQueries({ queryKey: ["projects", "schedules"] });

  const add = useMutation({
    mutationFn: () =>
      api("/api/projects/schedules", {
        method: "POST",
        body: JSON.stringify({
          templateProjectId: form.templateProjectId,
          nextOn: form.nextOn,
          ...(form.every.endsWith("m")
            ? { everyMonths: Number(form.every.slice(0, -1)) }
            : { everyWeeks: Number(form.every.slice(0, -1)) }),
        }),
      }),
    onSuccess: () => {
      setForm({ ...form, templateProjectId: "" });
      settle();
    },
  });

  const change = useMutation({
    mutationFn: (input: { id: string; paused: boolean }) =>
      api(`/api/projects/schedules/${input.id}`, {
        method: "PATCH",
        body: JSON.stringify({ paused: input.paused }),
      }),
    onSuccess: settle,
  });

  const drop = useMutation({
    mutationFn: (id: string) =>
      api(`/api/projects/schedules/${id}`, { method: "DELETE" }),
    onSuccess: settle,
  });

  const howOften = (s: {
    everyMonths: number | null;
    everyWeeks: number | null;
  }) =>
    s.everyMonths
      ? s.everyMonths === 1
        ? "every month"
        : `every ${s.everyMonths} months`
      : s.everyWeeks === 1
        ? "every week"
        : `every ${s.everyWeeks} weeks`;

  return (
    <Card className="flex flex-col gap-(--gap-toolbar)">
      <SectionHeading>Jobs that come round again</SectionHeading>
      <p style={muted}>
        A maintenance visit every month, a quarterly review. Each one is a copy
        of the job you pick, dated from the day it is due — the same copy the
        "start a new job from this one" button makes, so nobody is assigned and
        the plan keeps its shape.
      </p>

      {schedules.data?.schedules.length ? (
        <Table headers={["Job", "How often", "Next", "Last", ""]}>
          {schedules.data.schedules.map(
            ({ schedule: s, templateName, templateKey }) => (
              <Row key={s.id}>
                <td className="py-2">
                  {templateName ? (
                    <>
                      <span style={muted}>{templateKey}</span> {templateName}
                    </>
                  ) : (
                    // Paused by the job itself when this happened.
                    <span style={muted}>
                      the job it copied has been deleted
                    </span>
                  )}
                </td>
                <td style={muted}>{howOften(s)}</td>
                <td style={s.pausedAt ? muted : undefined}>
                  {s.pausedAt ? "paused" : formatDate(s.nextOn)}
                </td>
                <td style={muted}>
                  {s.lastRunOn ? formatDate(s.lastRunOn) : "not yet"}
                </td>
                <td className="text-right">
                  <div className="flex justify-end gap-(--gap-toolbar)">
                    <Button
                      variant="secondary"
                      needs={{ projects: ["update"] }}
                      onClick={() =>
                        change.mutate({ id: s.id, paused: !s.pausedAt })
                      }
                    >
                      {s.pausedAt ? "Start again" : "Pause"}
                    </Button>
                    <ConfirmButton
                      variant="secondary"
                      danger
                      title="Remove this schedule?"
                      message="The jobs it has already made stay, hours and all. Nothing comes round again after this, and putting it back means picking the template and the dates afresh. Pause it instead to skip a while."
                      confirmLabel="Remove it"
                      needs={{ projects: ["delete"] }}
                      onConfirm={() => drop.mutate(s.id)}
                    >
                      Remove
                    </ConfirmButton>
                  </div>
                </td>
              </Row>
            ),
          )}
        </Table>
      ) : schedules.error ? (
        // "Nothing comes round yet" on a read that failed is how a business
        // adds the monthly visit it already has, and then gets two of them.
        <ErrorNote error={schedules.error} />
      ) : (
        <p style={muted}>Nothing comes round yet.</p>
      )}

      {/* A schedule makes projects, so it asks what making one asks. */}
      <Writable needs={{ projects: ["create"] }}>
        <div className="grid gap-(--gap-toolbar) sm:grid-cols-[minmax(0,1fr)_minmax(0,9rem)_minmax(0,10rem)_auto] sm:items-end">
          <Field label="Copy this job">
            <Select
              value={form.templateProjectId}
              onChange={(e) =>
                setForm({ ...form, templateProjectId: e.currentTarget.value })
              }
            >
              <option value="">Choose a job</option>
              {(projects.data?.projects ?? []).map((p) => (
                <option key={p.id} value={p.id}>
                  {p.key} — {p.name}
                </option>
              ))}
            </Select>
          </Field>
          <Field label="How often">
            <Select
              value={form.every}
              onChange={(e) =>
                setForm({ ...form, every: e.currentTarget.value })
              }
            >
              <option value="1w">Every week</option>
              <option value="2w">Every 2 weeks</option>
              <option value="1m">Every month</option>
              <option value="3m">Every quarter</option>
              <option value="6m">Every 6 months</option>
              <option value="12m">Every year</option>
            </Select>
          </Field>
          <Field label="First one starts">
            <Input
              type="date"
              value={form.nextOn}
              onChange={(e) =>
                setForm({ ...form, nextOn: e.currentTarget.value })
              }
            />
          </Field>
          <Button
            disabled={!form.templateProjectId || add.isPending}
            needs={{ projects: ["create"] }}
            onClick={() => add.mutate()}
          >
            Add
          </Button>
        </div>
      </Writable>
      {add.error ? <ErrorNote error={add.error} /> : null}
      {drop.error ? <ErrorNote error={drop.error} /> : null}
      {/*
        Pause is the button somebody presses to stop a job being created
        again. Failing quietly leaves the schedule live, and the next thing
        they hear about it is a job on the board nobody asked for.
      */}
      {change.error ? <ErrorNote error={change.error} /> : null}
    </Card>
  );
}

function RateCard() {
  const qc = useQueryClient();
  const [form, setForm] = useState({
    userId: "*",
    validFrom: ui.businessToday(),
    cost: "",
    charge: "",
  });

  const rates = useQuery({
    queryKey: ["projects", "rates"],
    queryFn: () =>
      api<{
        rates: {
          id: string;
          userId: string;
          validFrom: string;
          costCents: number;
          chargeCents: number;
        }[];
      }>("/api/projects/settings/rates"),
  });

  const people = useQuery({
    queryKey: ["projects", "people"],
    queryFn: () =>
      api<{ people: { userId: string; name: string }[] }>(
        "/api/projects/people",
      ),
  });

  const save = useMutation({
    mutationFn: () =>
      api("/api/projects/settings/rates", {
        method: "POST",
        body: JSON.stringify({
          userId: form.userId,
          validFrom: form.validFrom,
          costCents: money.toCents(form.cost),
          chargeCents: money.toCents(form.charge),
        }),
      }),
    onSuccess: () => {
      setForm({ ...form, cost: "", charge: "" });
      qc.invalidateQueries({ queryKey: ["projects", "rates"] });
    },
  });

  const nameOf = (id: string) =>
    id === "*"
      ? "Everybody"
      : (people.data?.people.find((p) => p.userId === id)?.name ??
        "Somebody who has left");

  return (
    <Card className="flex flex-col gap-(--gap-toolbar)">
      <SectionHeading>What an hour costs</SectionHeading>
      <p style={muted}>
        Hours are priced at the rate in force on the day they were worked, and
        frozen there — a rise next April does not rewrite what last month cost.
      </p>

      {rates.isLoading ? (
        <Loading />
      ) : rates.error ? (
        // "No rates yet" tells a business that every cost and every unbilled
        // figure in this module reads zero. False when the rates simply did
        // not arrive, and alarming in a way that has somebody retyping a rate
        // card that is already there.
        <ErrorNote error={rates.error} />
      ) : rates.data?.rates.length ? (
        <Table
          headers={[
            "Who",
            "From",
            { label: "Cost / hour", money: true },
            { label: "Charged / hour", money: true },
          ]}
        >
          {rates.data.rates.map((r) => (
            <Row key={r.id}>
              <td>{nameOf(r.userId)}</td>
              <td>{formatDate(r.validFrom)}</td>
              <td>{formatMoney(r.costCents)}</td>
              <td>{formatMoney(r.chargeCents)}</td>
            </Row>
          ))}
        </Table>
      ) : (
        <Empty title="No rates yet">
          Until there is one, every cost and every unbilled figure reads zero.
        </Empty>
      )}

      {/* A rate is set by whoever holds the budget; a reader saw the form and was refused. */}
      <Writable needs={{ projects: ["budget"] }}>
        <Toolbar>
          <Field label="Who">
            <Select
              value={form.userId}
              onChange={(e) =>
                setForm({ ...form, userId: e.currentTarget.value })
              }
            >
              <option value="*">Everybody</option>
              {(people.data?.people ?? []).map((p) => (
                <option key={p.userId} value={p.userId}>
                  {p.name}
                </option>
              ))}
            </Select>
          </Field>
          <Field label="From" hint="Earlier hours keep the rate they had.">
            <Input
              type="date"
              value={form.validFrom}
              onChange={(e) =>
                setForm({ ...form, validFrom: e.currentTarget.value })
              }
            />
          </Field>
          <Field label="Cost / hour">
            <Input
              figure="money"
              value={form.cost}
              onChange={(e) =>
                setForm({ ...form, cost: e.currentTarget.value })
              }
            />
          </Field>
          <Field label="Charged / hour">
            <Input
              figure="money"
              value={form.charge}
              onChange={(e) =>
                setForm({ ...form, charge: e.currentTarget.value })
              }
            />
          </Field>
          <Button
            needs={{ projects: ["budget"] }}
            disabled={money.anyProblem(form.cost, form.charge) !== undefined}
            onClick={() => save.mutate()}
          >
            Set the rate
          </Button>
        </Toolbar>
      </Writable>
      {save.error ? <ErrorNote error={save.error} /> : null}
    </Card>
  );
}

/**
 * What a business buys for a job that is not somebody's time.
 *
 * Skip hire, a scaffold, counsel's fee. Recording one posts a balanced journal
 * entry carrying the project's accounting class, which is how "did this job
 * make money" becomes a question the ledger answers.
 */
function CostTypes() {
  const qc = useQueryClient();
  const [form, setForm] = useState({
    name: "",
    unit: "unit",
    cost: "",
    charge: "",
    accountId: "",
  });

  /**
   * The ledger account a cost lands in.
   *
   * The column and the route have always accepted it and no field ever sent
   * one, so every cost this module posted went to the default account — which
   * makes a profit and loss that cannot tell skip hire from scaffolding, on a
   * module whose whole argument is that the ledger answers "did this job pay".
   *
   * Optional on purpose, as the route's own comment says: a business that has
   * not thought about its chart should still be able to record a skip hire.
   */
  const accounts = useQuery({
    queryKey: ["projects", "accounts"],
    queryFn: () =>
      api<{ accounts: { id: string; name: string; code: string | null }[] }>(
        "/api/accounts",
      ),
  });

  const types = useQuery({
    queryKey: ["projects", "cost-types"],
    queryFn: () =>
      api<{
        costTypes: {
          id: string;
          name: string;
          unit: string;
          unitCostCents: number;
          unitChargeCents: number;
        }[];
      }>("/api/projects/cost-types"),
  });

  const save = useMutation({
    mutationFn: () =>
      api("/api/projects/cost-types", {
        method: "POST",
        body: JSON.stringify({
          name: form.name,
          unit: form.unit,
          unitCostCents: money.toCents(form.cost),
          unitChargeCents: money.toCents(form.charge),
          ...(form.accountId ? { accountId: form.accountId } : {}),
        }),
      }),
    onSuccess: () => {
      setForm({
        name: "",
        unit: "unit",
        cost: "",
        charge: "",
        accountId: "",
      });
      qc.invalidateQueries({ queryKey: ["projects", "cost-types"] });
    },
  });

  return (
    <Card className="flex flex-col gap-(--gap-toolbar)">
      <SectionHeading>Things a job costs, other than time</SectionHeading>
      <p style={muted}>
        Recording one of these puts it in the books against the job it was for.
      </p>

      {types.isLoading ? (
        <Loading />
      ) : types.error ? (
        <ErrorNote error={types.error} />
      ) : types.data?.costTypes.length ? (
        <Table
          headers={[
            "What",
            "One of it is",
            { label: "Cost", money: true },
            { label: "Charged", money: true },
          ]}
        >
          {types.data.costTypes.map((t) => (
            <Row key={t.id}>
              <td>{t.name}</td>
              <td style={muted}>{t.unit}</td>
              <td>{formatMoney(t.unitCostCents)}</td>
              <td>{formatMoney(t.unitChargeCents)}</td>
            </Row>
          ))}
        </Table>
      ) : (
        <Empty title="Nothing set up yet">
          Skip hire, a scaffold, a search fee — whatever this business buys for
          a job.
        </Empty>
      )}

      {/* Adding a cost type asks for the budget permission, as its route does. */}
      <Writable needs={{ projects: ["budget"] }}>
        <Toolbar>
          <Field
            label="Goes to"
            hint="Which account in the books. Leave it if you are not sure."
          >
            <Select
              value={form.accountId}
              onChange={(e) =>
                setForm({ ...form, accountId: e.currentTarget.value })
              }
            >
              <option value="">The default expense account</option>
              {(accounts.data?.accounts ?? []).map((a) => (
                <option key={a.id} value={a.id}>
                  {a.code ? `${a.code} — ` : ""}
                  {a.name}
                </option>
              ))}
            </Select>
          </Field>
          <Field label="What">
            <Input
              value={form.name}
              onChange={(e) =>
                setForm({ ...form, name: e.currentTarget.value })
              }
              placeholder="Skip hire"
            />
          </Field>
          <Field label="One of it is" hint="day, load, m²…">
            <Input
              value={form.unit}
              onChange={(e) =>
                setForm({ ...form, unit: e.currentTarget.value })
              }
            />
          </Field>
          <Field label="Cost">
            <Input
              figure="money"
              value={form.cost}
              onChange={(e) =>
                setForm({ ...form, cost: e.currentTarget.value })
              }
            />
          </Field>
          <Field label="Charged">
            <Input
              figure="money"
              value={form.charge}
              onChange={(e) =>
                setForm({ ...form, charge: e.currentTarget.value })
              }
            />
          </Field>
          <Button
            needs={{ projects: ["budget"] }}
            disabled={money.anyProblem(form.cost, form.charge) !== undefined}
            onClick={() => save.mutate()}
          >
            Add it
          </Button>
        </Toolbar>
      </Writable>
      {save.error ? <ErrorNote error={save.error} /> : null}
    </Card>
  );
}

function SettingsScreen() {
  const qc = useQueryClient();
  const { data, isLoading, error } = useQuery({
    queryKey: ["projects", "calendar"],
    queryFn: () =>
      api<{ calendar: { weekdays: number[]; holidays: string[] } }>(
        "/api/projects/settings/calendar",
      ),
  });

  const save = useMutation({
    mutationFn: (calendar: { weekdays: number[]; holidays: string[] }) =>
      api("/api/projects/settings/calendar", {
        method: "PUT",
        body: JSON.stringify(calendar),
      }),
    onSuccess: () =>
      qc.invalidateQueries({ queryKey: ["projects", "calendar"] }),
  });

  const unshut = useMutation({
    mutationFn: (day: string) =>
      api(`/api/projects/settings/calendar/holidays/${day}`, {
        method: "DELETE",
      }),
    onSuccess: () =>
      qc.invalidateQueries({ queryKey: ["projects", "calendar"] }),
  });

  if (isLoading) return <Loading />;
  if (error) return <ErrorNote error={error} />;

  const cal = data?.calendar ?? { weekdays: [1, 2, 3, 4, 5], holidays: [] };

  return (
    <Page width="prose">
      <Card className="flex flex-col gap-(--gap-toolbar)">
        <SectionHeading>The working week</SectionHeading>
        <p style={muted}>
          Every date in a plan is counted in working days, so a three-day job
          starting Thursday finishes on Monday.
        </p>
        <Toolbar>
          {DAY_NAMES.map((name, i) => {
            const on = cal.weekdays.includes(i);
            return (
              <Button
                key={name}
                variant={on ? "primary" : "secondary"}
                aria-pressed={on}
                needs={{ projects: ["update"] }}
                onClick={() =>
                  save.mutate({
                    ...cal,
                    weekdays: on
                      ? cal.weekdays.filter((d) => d !== i)
                      : [...cal.weekdays, i].sort(),
                  })
                }
              >
                {name}
              </Button>
            );
          })}
        </Toolbar>
        {save.error ? <ErrorNote error={save.error} /> : null}
      </Card>

      <Card className="flex flex-col gap-(--gap-toolbar)">
        <SectionHeading>Days the business is shut</SectionHeading>
        {/* Each day with its own way back off. Adding was the only thing this
            card could do, so a day typed into the wrong year stayed in every
            plan for good. */}
        {cal.holidays.length ? (
          <ul className="flex flex-col gap-(--gap-toolbar)">
            {cal.holidays.map((d) => (
              <li key={d} className="flex items-center justify-between gap-2">
                <span>{formatDate(d)}</span>
                <Button
                  variant="secondary"
                  needs={{ projects: ["update"] }}
                  disabled={unshut.isPending}
                  aria-label={`Remove ${formatDate(d)}`}
                  onClick={() => unshut.mutate(d)}
                >
                  Remove
                </Button>
              </li>
            ))}
          </ul>
        ) : (
          <p style={muted}>
            None set. A bank holiday here pushes every plan that crosses it.
          </p>
        )}
        {unshut.error ? <ErrorNote error={unshut.error} /> : null}
        <Field label="Add a day off">
          <Input
            type="date"
            disabled={!may("projects", "update")}
            title={may("projects", "update") ? undefined : REFUSED}
            onChange={(e) => {
              const day = e.currentTarget.value;
              if (day && !cal.holidays.includes(day)) {
                save.mutate({
                  ...cal,
                  holidays: [...cal.holidays, day].sort(),
                });
              }
            }}
          />
        </Field>
      </Card>

      <RateCard />
      <CostTypes />
      <Recurring />
    </Page>
  );
}

type CalendarTask = {
  id: string;
  subject: string;
  type: string;
  projectKey: string | null;
  startsOn: string;
  endsOn: string;
  percentComplete: number;
};

/** Monday of the week `date` falls in, and the day `n` days after `date`. */
function mondayOf(date: string): string {
  const d = new Date(`${date}T00:00:00Z`);
  const back = (d.getUTCDay() + 6) % 7;
  d.setUTCDate(d.getUTCDate() - back);
  return d.toISOString().slice(0, 10);
}
function plusDays(date: string, n: number): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

/**
 * Every job's dates in one month, which the plan cannot show.
 *
 * The Gantt is one project read left to right; this is every project read by
 * day, and it is the screen somebody opens to answer "what is on next week"
 * without picking a job first. A task appears on every day it runs, because a
 * three-day fit that only showed on its start date is invisible on the two
 * days somebody is actually doing it.
 *
 * Weeks start on Monday: the working week is what this module schedules
 * against everywhere else, and a calendar that disagreed with the scheduler
 * would put a Saturday in the middle of a job.
 */
function CalendarScreen() {
  const today = ui.businessToday();
  const [start, setStart] = useState(() => mondayOf(today));
  const end = plusDays(start, 27);

  const { data, isLoading, error } = useQuery({
    queryKey: ["projects", "calendar", start],
    queryFn: () =>
      api<{ tasks: CalendarTask[] }>(
        `/api/projects/calendar?from=${start}&to=${end}`,
      ),
  });

  const days = Array.from({ length: 28 }, (_, i) => plusDays(start, i));
  const onDay = (day: string) =>
    (data?.tasks ?? []).filter((t) => t.startsOn <= day && t.endsOn >= day);

  return (
    <Page>
      <Toolbar>
        <Button
          variant="secondary"
          onClick={() => setStart(plusDays(start, -28))}
        >
          Back four weeks
        </Button>
        <Button variant="secondary" onClick={() => setStart(mondayOf(today))}>
          This week
        </Button>
        <Button
          variant="secondary"
          onClick={() => setStart(plusDays(start, 28))}
        >
          On four weeks
        </Button>
        <span style={muted}>
          {formatDate(start)} — {formatDate(end)}
        </span>
      </Toolbar>

      {isLoading ? (
        <Loading />
      ) : error ? (
        <ErrorNote error={error} />
      ) : (
        <div className="grid grid-cols-7">
          {["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"].map((d) => (
            <p key={d} className="text-xs uppercase px-1 pb-1" style={muted}>
              {d}
            </p>
          ))}
          {days.map((day) => {
            const here = onDay(day);
            const weekend = [5, 6].includes(
              (new Date(`${day}T00:00:00Z`).getUTCDay() + 6) % 7,
            );
            return (
              <div
                key={day}
                // `border-line` is the colour and `border` the width: the
                // colour on its own drew nothing, and the month was one
                // undivided block with a Tuesday indistinguishable from the
                // Wednesday beside it.
                className="-ml-px -mt-px min-h-24 border border-line p-1"
                /*
                 * A weekend is tinted, not faded.
                 *
                 * `opacity: 0.55` multiplies against every child, so muted
                 * text measured at 4.64:1 arrived on screen at 2.13:1 — a
                 * compliant token made non-compliant by its container, which
                 * is the way this defect usually happens and the way it is
                 * hardest to find by reading a stylesheet. The background does
                 * the same job to the eye and leaves the text alone.
                 */
                style={weekend ? { background: "var(--surface)" } : undefined}
              >
                <p
                  className={`mb-(--gap-tight) text-xs ${day === today ? "font-medium" : ""}`}
                  style={day === today ? undefined : muted}
                >
                  {day.slice(8)}
                  {day === today ? " · today" : ""}
                </p>
                {here.map((t) => (
                  <p
                    key={t.id}
                    className="mb-(--gap-tight) truncate text-xs"
                    // A day cell is narrow and a task name is not; the whole
                    // of it on hover beats a name cut to three words.
                    title={`${t.projectKey ?? ""} ${t.subject}`.trim()}
                  >
                    {t.type === "milestone" ? "◆ " : ""}
                    {t.projectKey ? (
                      <span style={muted}>{t.projectKey} </span>
                    ) : null}
                    {t.subject}
                  </p>
                ))}
              </div>
            );
          })}
        </div>
      )}

      {!isLoading && !error && !(data?.tasks ?? []).length ? (
        <Empty title="Nothing dated in these four weeks">
          Tasks appear here once they have a start and a finish.
        </Empty>
      ) : null}
    </Page>
  );
}

registerScreen("projects-list", ProjectsScreen);
registerScreen("projects-board", BoardScreen);
registerScreen("projects-plan", PlanScreen);
registerScreen("projects-calendar", CalendarScreen);
registerScreen("projects-planner", TeamScreen);
registerScreen("projects-time", TimeScreen);
registerScreen("projects-money", MoneyScreen);
registerScreen("projects-settings", SettingsScreen);
