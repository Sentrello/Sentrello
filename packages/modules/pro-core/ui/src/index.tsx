import "./index.css";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { api, listUi, registerScreen, ui } from "./runtime";
/*
 * The mailbox screens, registered by being imported: the bundle has one
 * entry point and every screen in it has to be reachable from that file.
 */
import "./formulas";
import "./mailbox";
import "./notes";
import "./trash";

const {
  Button,
  Card,
  ConfirmButton,
  Empty,
  ErrorNote,
  Field,
  Input,
  Loading,
  Page,
  Row,
  SectionHeading,
  Select,
  StatusBadge,
  Table,
  Toolbar,
  Warning,
  formatDate,
  muted,
  Writable,
} = ui;

const { useListState, useListQuery, Pagination, SortMenu } = listUi;

/**
 * Automations: the rules a business writes about its own records.
 *
 * Built as a form rather than a canvas, on purpose. A drag-and-drop graph is
 * the thing everybody pictures and the thing nobody can read back six months
 * later; "when a deal's stage becomes won, wait two days, put a task on
 * somebody's list" reads as a sentence either way. A canvas earns its keep when
 * there are branches to draw, and there are not yet.
 *
 * Three things the screen has to make obvious, because they are the three
 * things that frighten people about automation:
 *
 * - **what it will act on**, before it is turned on
 * - **that editing does not change what is running**
 * - **what it actually did**, afterwards, step by step
 */

interface Workflow {
  id: string;
  name: string;
  status: string;
  liveVersionId: string | null;
  webhookSecret: string | null;
  updatedAt: string;
}

interface Condition {
  field: string;
  is: string;
  value?: unknown;
}

interface Trigger {
  kind?: string;
  entity?: string;
  action?: string;
  fields?: string[];
  when?: Condition[];
  schedule?: {
    every?: "day" | "week" | "month";
    at?: string;
    weekday?: number;
    day?: number;
  };
}

interface Step {
  name?: string;
  kind?: string;
  settings?: Record<string, unknown>;
  onlyIf?: Condition[];
  /** A branch's two roads. */
  holds?: Step[];
  otherwise?: Step[];
  /** An approval's two answers. */
  approved?: Step[];
  rejected?: Step[];
  /** What a for-each does per record. */
  steps?: Step[];
}

interface Version {
  id: string;
  version: number;
  trigger: Trigger;
  steps: Step[];
  publishedAt: string | null;
}

interface Run {
  id: string;
  status: string;
  detail: string | null;
  startedAt: string;
}

/** The records a rule can watch, in the words somebody would say. */
const ENTITIES = [
  { value: "deal", label: "Deal" },
  { value: "contact", label: "Contact" },
  { value: "company", label: "Company" },
  { value: "task", label: "Task" },
];

const ACTIONS = [
  { value: "any", label: "is created or changed" },
  { value: "created", label: "is created" },
  { value: "updated", label: "is changed" },
  { value: "deleted", label: "is deleted" },
];

const TESTS = [
  { value: "changed-to", label: "changes to" },
  { value: "changed-from", label: "changes from" },
  { value: "equals", label: "is" },
  { value: "not", label: "is not" },
  { value: "contains", label: "contains" },
  { value: "empty", label: "is empty" },
  { value: "not-empty", label: "is not empty" },
  { value: "greater", label: "is more than" },
  { value: "less", label: "is less than" },
];

const STEP_KINDS = [
  { value: "filter", label: "Only carry on if…" },
  { value: "wait", label: "Wait" },
  { value: "create-task", label: "Put a task on somebody's list" },
  { value: "send-email", label: "Send an email" },
  { value: "update-record", label: "Change a field" },
  { value: "call-out", label: "Tell another system" },
  { value: "branch", label: "Take one path or another" },
  { value: "approval", label: "Ask a person first" },
  { value: "for-each", label: "For each matching record…" },
];

interface RetentionSettings {
  detailDays: number;
  summaryDays: number;
  defaults: { detailDays: number; summaryDays: number };
  backlog: number;
}

/**
 * How long this business keeps what its automations did.
 *
 * On this screen and not in a settings menu somewhere else, because the person
 * who wonders why a run from last winter has no detail left is looking at the
 * runs, and the answer belongs where the question gets asked.
 *
 * Two boxes, because there are two questions. The detail — the record the run
 * was working on, what each step was given and produced — answers "it did not
 * fire, why", which is asked within days. The run itself answers "what did
 * your software do in March", which is asked a year later by somebody who does
 * not care what was in the payload. Keeping the second long and the first
 * short is most of the disk saved and none of the history lost.
 *
 * The backlog is here rather than buried, and it is the only way anybody finds
 * out the nightly sweep has stopped. Zero is the answer on a healthy instance;
 * a number that goes down over a night or two is a window somebody shortened;
 * a number that sits there is the job not running.
 */
function LogRetention() {
  const client = useQueryClient();
  const seen = useQuery({
    queryKey: ["workflow-retention"],
    queryFn: () => api<RetentionSettings>("/api/workflows/settings/retention"),
  });
  const [detail, setDetail] = useState<string | null>(null);
  const [summary, setSummary] = useState<string | null>(null);

  const save = useMutation({
    mutationFn: () =>
      api<RetentionSettings>("/api/workflows/settings/retention", {
        method: "PUT",
        body: JSON.stringify({
          detailDays: Number(detail ?? seen.data?.detailDays ?? 0),
          summaryDays: Number(summary ?? seen.data?.summaryDays ?? 0),
        }),
      }),
    onSuccess: () => {
      setDetail(null);
      setSummary(null);
      // list-invalidation-ignore: a retention window is not a list of records
      client.invalidateQueries({ queryKey: ["workflow-retention"] });
    },
  });

  if (seen.isLoading) return <Loading />;
  if (seen.error) return <ErrorNote error={seen.error} />;
  const now = seen.data;
  if (!now) return null;

  return (
    <Card className="flex flex-col gap-(--gap-toolbar)">
      <SectionHeading>How long run logs are kept</SectionHeading>
      <p style={muted}>
        Every time an automation fires it writes down what it did. Nothing here
        touches invoices, payments or your books — those are kept for good.
      </p>
      <Field
        label="Keep the detail for"
        hint={`Days. What the automation was working on, and what each step was given and produced. 0 keeps it forever. We suggest ${now.defaults.detailDays}.`}
      >
        <Input
          type="number"
          min={0}
          value={detail ?? String(now.detailDays)}
          onChange={(e) => setDetail(e.target.value)}
        />
      </Field>
      <Field
        label="Keep runs for"
        hint={`Days. That a run happened, which automation, when, and how it ended — a line, not a copy. 0 keeps it forever. We suggest ${now.defaults.summaryDays}.`}
      >
        <Input
          type="number"
          min={0}
          value={summary ?? String(now.summaryDays)}
          onChange={(e) => setSummary(e.target.value)}
        />
      </Field>
      <Toolbar>
        <Button
          disabled={save.isPending || (detail === null && summary === null)}
          needs={{ crm: ["manage"] }}
          onClick={() => save.mutate()}
        >
          Save
        </Button>
      </Toolbar>
      {save.error ? <ErrorNote error={save.error} /> : null}
      <p style={muted}>
        {now.backlog === 0
          ? "Everything older than that has been tidied away."
          : `${now.backlog} runs are past that and are still here. They are tidied a batch at a time overnight; if this number does not fall, the nightly job has stopped.`}
      </p>
    </Card>
  );
}

function Workflows() {
  const client = useQueryClient();
  const [open, setOpen] = useState<string | null>(null);
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");

  // Matches the server's own default when no sort is sent at all — the old
  // screen ordered by last change, newest first, with nothing to change it.
  const state = useListState({ sort: "updatedAt", order: "desc" });
  const { rows, total, paginated, isLoading, error } = useListQuery<Workflow>(
    "workflows",
    state,
  );

  const create = useMutation({
    mutationFn: () =>
      api<{ workflow: Workflow }>("/api/workflows", {
        method: "POST",
        body: JSON.stringify({
          name,
          description,
          trigger: { kind: "record", entity: "deal", action: "updated" },
          steps: [],
        }),
      }),
    onSuccess: (made) => {
      setName("");
      setDescription("");
      setOpen(made.workflow.id);
      // list-invalidation-ignore: a new automation has never fired, so it has no runs list to refresh
      client.invalidateQueries({ queryKey: ["workflows"] });
    },
  });

  if (open) return <OneWorkflow id={open} onBack={() => setOpen(null)} />;
  if (isLoading) return <Loading />;
  if (error) return <ErrorNote error={error} />;

  return (
    <Page>
      {/* Making one asks crm manage, as the button and its route do; the
          fields above it were live for a reader. */}
      <Writable needs={{ crm: ["manage"] }}>
        <Card className="flex flex-col gap-(--gap-toolbar)">
          <SectionHeading>New automation</SectionHeading>
          <Field
            label="What is it called?"
            hint="Something you will recognize in a list. 'Chase a won deal' beats 'Workflow 3'."
          >
            <Input
              value={name}
              placeholder="Chase a won deal"
              onChange={(e) => setName(e.target.value)}
            />
          </Field>
          <Field
            label="What is it for?"
            hint="Optional, and worth writing: the person who inherits this will thank you."
          >
            <Input
              value={description}
              placeholder="Chases the paperwork so nobody has to remember"
              onChange={(e) => setDescription(e.target.value)}
            />
          </Field>
          <Toolbar>
            <Button
              disabled={!name.trim() || create.isPending}
              needs={{ crm: ["manage"] }}
              onClick={() => create.mutate()}
            >
              Start one
            </Button>
          </Toolbar>
          {create.error ? <ErrorNote error={create.error} /> : null}
        </Card>
      </Writable>

      <Toolbar>
        <Input
          value={state.q}
          className="max-w-sm"
          placeholder="Search automations"
          aria-label="Search automations"
          onChange={(e) => state.setQ(e.target.value)}
        />
        <SortMenu
          state={state}
          fields={[
            { field: "updatedAt", label: "Last changed", order: "desc" },
            { field: "name", label: "Name", order: "asc" },
            { field: "status", label: "State", order: "asc" },
          ]}
        />
      </Toolbar>

      <Card>
        {rows.length === 0 ? (
          <Empty title={state.q ? "Nothing matches" : "No automations yet"}>
            {state.q
              ? "Try a different search."
              : "An automation watches your records and does something when one changes — puts a task on a list, sends an email, moves a field. Nothing runs until you turn it on."}
          </Empty>
        ) : (
          <Table headers={["Name", "State", "Last changed", ""]}>
            {rows.map((workflow) => (
              <Row key={workflow.id}>
                <td className="py-2">{workflow.name}</td>
                <td className="py-2">
                  <StatusBadge status={workflow.status} />
                </td>
                <td className="py-2" style={muted}>
                  {formatDate(workflow.updatedAt)}
                </td>
                <td className="py-2 text-right">
                  <Button
                    variant="secondary"
                    onClick={() => setOpen(workflow.id)}
                  >
                    Open
                  </Button>
                </td>
              </Row>
            ))}
          </Table>
        )}
        {paginated ? <Pagination state={state} total={total} /> : null}
      </Card>

      <LogRetention />
    </Page>
  );
}

function OneWorkflow({ id, onBack }: { id: string; onBack: () => void }) {
  const client = useQueryClient();
  const [draft, setDraft] = useState<{
    trigger: Trigger;
    steps: Step[];
  } | null>(null);
  const [openRun, setOpenRun] = useState<string | null>(null);
  const [tryEntity, setTryEntity] = useState("deal");
  const [tryId, setTryId] = useState("");

  const seen = useQuery({
    queryKey: ["workflows", id],
    queryFn: () =>
      api<{ workflow: Workflow; versions: Version[] }>(`/api/workflows/${id}`),
  });

  /*
   * Every firing, paged, rather than the newest twenty and nothing else.
   * "Why did this customer get that email in March" needs March reachable.
   */
  const runsList = useListState({ sort: "startedAt", order: "desc" });
  const recent = useListQuery<Run>(`workflows/${id}/runs`, runsList);

  const save = useMutation({
    mutationFn: (body: { trigger: Trigger; steps: Step[] }) =>
      api(`/api/workflows/${id}/draft`, {
        method: "PUT",
        body: JSON.stringify(body),
      }),
    onSuccess: () => client.invalidateQueries({ queryKey: ["workflows", id] }),
  });

  const publish = useMutation({
    /*
     * With a version when somebody is going back to one, without when they are
     * publishing what they have just written.
     */
    mutationFn: (versionId?: string) =>
      api(`/api/workflows/${id}/publish`, {
        method: "POST",
        body: JSON.stringify(versionId ? { versionId } : {}),
      }),
    onSuccess: () => {
      setDraft(null);
      client.invalidateQueries({ queryKey: ["workflows", id] });
    },
  });

  const pause = useMutation({
    mutationFn: () =>
      api(`/api/workflows/${id}/pause`, {
        method: "POST",
        body: JSON.stringify({}),
      }),
    onSuccess: () => client.invalidateQueries({ queryKey: ["workflows", id] }),
  });

  /*
   * A new webhook address. The old one stops answering the moment this lands,
   * so whatever was calling it has to be given the new one — which is the
   * point when an address has got somewhere it should not be.
   */
  const newAddress = useMutation({
    mutationFn: () =>
      api(`/api/workflows/${id}/webhook-address`, {
        method: "POST",
        body: JSON.stringify({}),
      }),
    onSuccess: () => client.invalidateQueries({ queryKey: ["workflows", id] }),
  });

  const tryIt = useMutation({
    mutationFn: (on: { entity: string; recordId: string }) =>
      api<{ status: string; detail?: string }>(`/api/workflows/${id}/run`, {
        method: "POST",
        body: JSON.stringify(on),
      }),
    onSuccess: () => {
      client.invalidateQueries({ queryKey: ["workflows", id] });
      client.invalidateQueries({ queryKey: [`workflows/${id}/runs`] });
    },
  });

  const remove = useMutation({
    mutationFn: () => api(`/api/workflows/${id}`, { method: "DELETE" }),
    onSuccess: () => {
      // list-invalidation-ignore: the deleted automation's runs list goes with the screen showing it; nothing is left to refresh
      client.invalidateQueries({ queryKey: ["workflows"] });
      onBack();
    },
  });

  if (openRun)
    return (
      <OneRun
        id={openRun}
        onBack={() => setOpenRun(null)}
        onOpenRun={setOpenRun}
      />
    );
  if (seen.isLoading) return <Loading />;
  if (seen.error) return <ErrorNote error={seen.error} />;

  const workflow = seen.data?.workflow;
  const versions = seen.data?.versions ?? [];
  const newest = versions[0];
  const live = versions.find((v) => v.id === workflow?.liveVersionId);
  if (!workflow || !newest)
    /*
     * Said out loud rather than through `ErrorNote`, which reads its sentence
     * off an error object's `serverMessage`. Handed a plain string it finds
     * none and falls back to "Something went wrong. Try again." — so the one
     * screen that knows the automation has been deleted said only that
     * something, somewhere, had gone wrong.
     */
    return <Warning>That automation is gone.</Warning>;

  const editing = draft ?? { trigger: newest.trigger, steps: newest.steps };
  const change = (next: Partial<{ trigger: Trigger; steps: Step[] }>) =>
    setDraft({ ...editing, ...next });

  return (
    <Page>
      <Toolbar className="justify-between">
        <Button variant="secondary" onClick={onBack}>
          All automations
        </Button>
        <StatusBadge status={workflow.status} />
      </Toolbar>

      <Card className="flex flex-col gap-(--gap-toolbar)">
        <SectionHeading>When this happens</SectionHeading>
        <div className="grid gap-(--gap-toolbar) sm:grid-cols-2">
          <Field
            label="What sets it off"
            hint="A record changing, or the clock."
          >
            <Select
              value={editing.trigger.kind ?? "record"}
              onChange={(e) =>
                change({
                  trigger: { ...editing.trigger, kind: e.target.value },
                })
              }
            >
              <option value="record">Something changes</option>
              <option value="schedule">A time comes round</option>
              <option value="webhook">An outside system calls</option>
            </Select>
          </Field>
          <Field label="Record">
            <Select
              value={editing.trigger.entity ?? "deal"}
              onChange={(e) =>
                change({
                  trigger: { ...editing.trigger, entity: e.target.value },
                })
              }
            >
              {ENTITIES.map((entity) => (
                <option key={entity.value} value={entity.value}>
                  {entity.label}
                </option>
              ))}
            </Select>
          </Field>
        </div>

        {editing.trigger.kind === "schedule" ? (
          <Schedule
            schedule={editing.trigger.schedule ?? {}}
            onChange={(schedule) =>
              change({ trigger: { ...editing.trigger, schedule } })
            }
          />
        ) : editing.trigger.kind === "webhook" ? (
          <div className="flex flex-col gap-(--gap-toolbar)">
            <p className="text-sm" style={muted}>
              {seen.data?.workflow.webhookSecret
                ? `Send a POST to ${location.origin}/api/workflows/hooks/${id}/${seen.data.workflow.webhookSecret} — what it posts becomes the record the steps read. The address is the credential: share it only with the system that should call it.`
                : "The address to call appears here once this is published."}
            </p>
            {seen.data?.workflow.webhookSecret ? (
              <Toolbar>
                <ConfirmButton
                  variant="secondary"
                  title="Give it a new address?"
                  message="The current address stops working straight away. Anything still calling it gets nothing until you give it the new one."
                  confirmLabel="New address"
                  needs={{ crm: ["manage"] }}
                  onConfirm={() => newAddress.mutate()}
                >
                  New address
                </ConfirmButton>
              </Toolbar>
            ) : null}
            {newAddress.error ? <ErrorNote error={newAddress.error} /> : null}
          </div>
        ) : (
          <div className="grid gap-(--gap-toolbar) sm:grid-cols-2">
            <Field label="What happens to it">
              <Select
                value={editing.trigger.action ?? "any"}
                onChange={(e) =>
                  change({
                    trigger: { ...editing.trigger, action: e.target.value },
                  })
                }
              >
                {ACTIONS.map((action) => (
                  <option key={action.value} value={action.value}>
                    {action.label}
                  </option>
                ))}
              </Select>
            </Field>
            <Field
              label="Only when this field changes"
              hint="Leave blank for any change. 'stage' is the usual one."
            >
              <Input
                value={(editing.trigger.fields ?? []).join(", ")}
                placeholder="stage"
                onChange={(e) =>
                  change({
                    trigger: {
                      ...editing.trigger,
                      fields: e.target.value
                        .split(",")
                        .map((field) => field.trim())
                        .filter(Boolean),
                    },
                  })
                }
              />
            </Field>
          </div>
        )}

        <Conditions
          when={editing.trigger.when ?? []}
          onChange={(when) => change({ trigger: { ...editing.trigger, when } })}
        />
      </Card>

      <Card>
        <SectionHeading>Do this</SectionHeading>
        <Steps steps={editing.steps} onChange={(steps) => change({ steps })} />
      </Card>

      <Card className="flex flex-col gap-(--gap-toolbar)">
        <Toolbar>
          <Button
            disabled={save.isPending}
            needs={{ crm: ["manage"] }}
            onClick={() => save.mutate(editing)}
          >
            Save draft
          </Button>
          <Button
            variant="secondary"
            disabled={publish.isPending}
            needs={{ crm: ["manage"] }}
            onClick={() => publish.mutate(undefined)}
          >
            {workflow.status === "live" ? "Publish changes" : "Turn it on"}
          </Button>
          {workflow.status === "live" ? (
            <Button
              variant="secondary"
              disabled={pause.isPending}
              needs={{ crm: ["manage"] }}
              onClick={() => pause.mutate()}
            >
              Pause it
            </Button>
          ) : null}
          {/*
            The runs are the part nobody pictures. A rule deleted while an
            approval is still sitting with somebody takes that approval with
            it, and the question is the only place that gets said.
          */}
          <ConfirmButton
            variant="danger"
            danger
            title="Delete this automation?"
            message="Every version goes, and so does every run still waiting — an approval nobody has answered, a step due in three days. What those runs already did stays done. To stop it without losing it, pause it."
            confirmLabel="Delete it"
            needs={{ crm: ["manage"] }}
            onConfirm={() => remove.mutate()}
          >
            Delete
          </ConfirmButton>
        </Toolbar>
        {/*
          Said plainly, because it is the thing people get wrong about
          automation: what is on the screen is not what is running.
        */}
        <p className="text-sm" style={muted}>
          {live
            ? `Version ${live.version} is running. Editing here changes a draft — nothing you type takes effect until you publish.`
            : "Nothing is running yet. Saving keeps a draft; turning it on publishes what you have."}
        </p>
        {save.error ? <ErrorNote error={save.error} /> : null}
        {publish.error ? <ErrorNote error={publish.error} /> : null}
        {/*
          Pausing is what somebody reaches for when a live rule is doing
          something wrong to real customers. A pause that failed in silence
          looks exactly like one that worked, and the rule keeps firing while
          they watch the screen and believe it has stopped.
        */}
        {pause.error ? <ErrorNote error={pause.error} /> : null}
        {remove.error ? <ErrorNote error={remove.error} /> : null}
      </Card>

      {/*
        Trying it on one record is how somebody decides whether to trust an
        automation, and afterwards it is how a rule gets used for the cases a
        rule cannot describe. It is not a preview: it does everything the rule
        does, which the button says.
      */}
      <Card className="flex flex-col gap-(--gap-toolbar)">
        <SectionHeading>Run it on one record</SectionHeading>
        <p className="text-sm" style={muted}>
          It does everything it would do on its own — sends the emails, writes
          the tasks. Not a rehearsal.
        </p>
        <div className="grid gap-(--gap-toolbar) sm:grid-cols-[minmax(0,1fr)_2fr_auto] sm:items-end">
          <Field label="Record">
            <Select
              value={tryEntity}
              onChange={(e) => setTryEntity(e.target.value)}
            >
              {ENTITIES.map((entity) => (
                <option key={entity.value} value={entity.value}>
                  {entity.label}
                </option>
              ))}
            </Select>
          </Field>
          <Field
            label="Its id"
            hint="From the address bar of the record's page."
          >
            <Input value={tryId} onChange={(e) => setTryId(e.target.value)} />
          </Field>
          <Button
            variant="secondary"
            disabled={!tryId.trim() || tryIt.isPending}
            needs={{ crm: ["manage"] }}
            onClick={() =>
              tryIt.mutate({ entity: tryEntity, recordId: tryId.trim() })
            }
          >
            Run it
          </Button>
        </div>
        {tryIt.error ? <ErrorNote error={tryIt.error} /> : null}
        {tryIt.data ? (
          <p className="text-sm">
            It finished as <strong>{tryIt.data.status}</strong>
            {tryIt.data.detail ? ` — ${tryIt.data.detail}` : ""}.
          </p>
        ) : null}
      </Card>

      {/*
        Going back to a version that worked.
        
        The worst moment anybody will have with this feature is a rule they have
        just published doing something wrong to real customers. Pausing stops
        it; going back is what they actually want, and rewriting the rule from
        memory under that pressure is how the second mistake happens.
      */}
      <Card className="flex flex-col gap-(--gap-toolbar)">
        <SectionHeading>Versions</SectionHeading>
        <Table headers={["Version", "Published", "", ""]}>
          {versions.map((version) => (
            <Row key={version.id}>
              <td className="py-2">{version.version}</td>
              <td className="py-2" style={muted}>
                {version.publishedAt
                  ? formatDate(version.publishedAt)
                  : "never — a draft"}
              </td>
              <td className="py-2">
                {version.id === workflow.liveVersionId ? (
                  <StatusBadge status="running" />
                ) : null}
              </td>
              <td className="py-2 text-right">
                {version.id === workflow.liveVersionId ? null : (
                  <Button
                    variant="secondary"
                    disabled={publish.isPending}
                    needs={{ crm: ["manage"] }}
                    onClick={() => publish.mutate(version.id)}
                  >
                    {version.publishedAt ? "Go back to this" : "Publish this"}
                  </Button>
                )}
              </td>
            </Row>
          ))}
        </Table>
      </Card>

      <Card className="flex flex-col gap-(--gap-toolbar)">
        <SectionHeading>What it has done</SectionHeading>
        {recent.isLoading ? (
          <Loading />
        ) : recent.error ? (
          <ErrorNote error={recent.error} />
        ) : recent.rows.length === 0 ? (
          <Empty title="It has not run yet">
            Every firing is kept here, with what each step did and why anything
            stopped.
          </Empty>
        ) : (
          <Table headers={["When", "Outcome", "Why", ""]}>
            {recent.rows.map((run) => (
              <Row key={run.id}>
                <td className="py-2">{formatDate(run.startedAt)}</td>
                <td className="py-2">
                  <StatusBadge status={run.status} />
                </td>
                <td className="py-2" style={muted}>
                  {run.detail ?? ""}
                </td>
                <td className="py-2 text-right">
                  <Button
                    variant="secondary"
                    onClick={() => setOpenRun(run.id)}
                  >
                    Steps
                  </Button>
                </td>
              </Row>
            ))}
          </Table>
        )}
        {recent.paginated ? (
          <Pagination state={runsList} total={recent.total} />
        ) : null}
      </Card>
    </Page>
  );
}

const WEEKDAYS = [
  "Sunday",
  "Monday",
  "Tuesday",
  "Wednesday",
  "Thursday",
  "Friday",
  "Saturday",
];

/**
 * How often, in the words somebody would use.
 *
 * Not a cron expression. `0 9 * * 1` is a fine way to say Monday at nine to
 * somebody who already knows and a wall to everybody else, and the person
 * writing the rule here is usually the person who owns the business.
 */
function Schedule({
  schedule,
  onChange,
}: {
  schedule: NonNullable<Trigger["schedule"]>;
  onChange: (schedule: NonNullable<Trigger["schedule"]>) => void;
}) {
  const every = schedule.every ?? "day";
  return (
    <div className="grid gap-(--gap-toolbar) sm:grid-cols-3">
      <Field label="How often">
        <Select
          value={every}
          onChange={(e) =>
            onChange({
              ...schedule,
              every: e.target.value as "day" | "week" | "month",
            })
          }
        >
          <option value="day">Every day</option>
          <option value="week">Every week</option>
          <option value="month">Every month</option>
        </Select>
      </Field>

      {every === "week" ? (
        <Field label="Which day">
          <Select
            value={String(schedule.weekday ?? 1)}
            onChange={(e) =>
              onChange({ ...schedule, weekday: Number(e.target.value) })
            }
          >
            {WEEKDAYS.map((day, at) => (
              <option key={day} value={at}>
                {day}
              </option>
            ))}
          </Select>
        </Field>
      ) : null}

      {every === "month" ? (
        <Field
          label="Which date"
          hint="A month too short runs on its last day, so 31 means month-end."
        >
          <Input
            inputMode="numeric"
            value={String(schedule.day ?? 1)}
            onChange={(e) =>
              onChange({ ...schedule, day: Number(e.target.value) || 1 })
            }
          />
        </Field>
      ) : null}

      <Field label="What time" hint="This server's own time.">
        <Input
          type="time"
          value={schedule.at ?? "09:00"}
          onChange={(e) => onChange({ ...schedule, at: e.target.value })}
        />
      </Field>
    </div>
  );
}

function Conditions({
  when,
  onChange,
}: {
  when: Condition[];
  onChange: (when: Condition[]) => void;
}) {
  const set = (at: number, part: Partial<Condition>) =>
    onChange(when.map((c, i) => (i === at ? { ...c, ...part } : c)));

  return (
    <div className="mt-(--gap-toolbar) flex flex-col gap-(--gap-toolbar)">
      {when.map((condition, at) => (
        <div
          // biome-ignore lint/suspicious/noArrayIndexKey: a condition has no id
          key={at}
          className="grid gap-(--gap-toolbar) sm:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_minmax(0,1fr)_auto] sm:items-end"
        >
          <Input
            value={condition.field}
            placeholder="stage"
            aria-label="Field"
            onChange={(e) => set(at, { field: e.target.value })}
          />
          <Select
            value={condition.is}
            aria-label="Test"
            onChange={(e) => set(at, { is: e.target.value })}
          >
            {TESTS.map((test) => (
              <option key={test.value} value={test.value}>
                {test.label}
              </option>
            ))}
          </Select>
          <Input
            value={String(condition.value ?? "")}
            placeholder="won"
            aria-label="Value"
            onChange={(e) => set(at, { value: e.target.value })}
          />
          <Button
            variant="secondary"
            onClick={() => onChange(when.filter((_, i) => i !== at))}
          >
            Remove
          </Button>
        </div>
      ))}
      <Button
        variant="secondary"
        onClick={() => onChange([...when, { field: "", is: "changed-to" }])}
      >
        Add a condition
      </Button>
    </div>
  );
}

/**
 * The steps a step carries inside it: a branch's two roads, an approval's
 * two answers, a for-each's work per record. Rendered as nested lists of the
 * same editor, because they are the same steps.
 */
const NESTED: Record<
  string,
  {
    key: "holds" | "otherwise" | "approved" | "rejected" | "steps";
    label: string;
  }[]
> = {
  branch: [
    { key: "holds", label: "If it holds" },
    { key: "otherwise", label: "Otherwise" },
  ],
  approval: [
    { key: "approved", label: "If approved" },
    { key: "rejected", label: "If rejected — or nobody answers in time" },
  ],
  "for-each": [{ key: "steps", label: "For each record" }],
};

function Steps({
  steps,
  onChange,
  plain,
}: {
  steps: Step[];
  onChange: (steps: Step[]) => void;
  /**
   * Inside a for-each: no waiting and no further nesting. The engine
   * refuses those by name, so the editor does not offer them.
   */
  plain?: boolean;
}) {
  const set = (at: number, part: Partial<Step>) =>
    onChange(steps.map((s, i) => (i === at ? { ...s, ...part } : s)));
  const kinds = plain
    ? STEP_KINDS.filter((k) => !NESTED[k.value] && k.value !== "wait")
    : STEP_KINDS;

  return (
    <div className="flex flex-col gap-(--gap-toolbar)">
      {steps.map((step, at) => (
        <div
          // biome-ignore lint/suspicious/noArrayIndexKey: a step has no id
          key={at}
          className="rounded-md border border-line p-(--pad-panel)"
        >
          <div className="grid gap-(--gap-toolbar) sm:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_auto] sm:items-end">
            <Field label="What it does">
              <Select
                value={step.kind ?? "create-task"}
                onChange={(e) => set(at, { kind: e.target.value })}
              >
                {kinds.map((kind) => (
                  <option key={kind.value} value={kind.value}>
                    {kind.label}
                  </option>
                ))}
              </Select>
            </Field>
            <Field
              label="Name"
              hint="How later steps refer to what this one produced."
            >
              <Input
                value={step.name ?? ""}
                placeholder="chase"
                onChange={(e) => set(at, { name: e.target.value })}
              />
            </Field>
            <Button
              variant="secondary"
              onClick={() => onChange(steps.filter((_, i) => i !== at))}
            >
              Remove
            </Button>
          </div>

          <StepSettings
            step={step}
            onSet={(key, value) =>
              set(at, { settings: { ...(step.settings ?? {}), [key]: value } })
            }
          />

          {(NESTED[step.kind ?? ""] ?? []).map((path) => (
            <div key={path.key} className="mt-(--gap-stack)">
              <SectionHeading level={3}>{path.label}</SectionHeading>
              <Steps
                steps={step[path.key] ?? []}
                plain={step.kind === "for-each"}
                onChange={(next) => set(at, { [path.key]: next })}
              />
            </div>
          ))}

          {/*
            One step for some records and not others, which is how a rule does
            two things without becoming two rules. Different from a filter: a
            filter stops everything after it, this skips one step and carries
            on, because the next step is for the records this one was not for.
          */}
          <details className="mt-2">
            <summary className="cursor-pointer text-sm" style={muted}>
              Only do this step for some records
            </summary>
            <Conditions
              when={step.onlyIf ?? []}
              onChange={(onlyIf) => set(at, { onlyIf })}
            />
          </details>
        </div>
      ))}
      <Button
        variant="secondary"
        onClick={() =>
          onChange([...steps, { kind: "create-task", name: "", settings: {} }])
        }
      >
        Add a step
      </Button>
    </div>
  );
}

function StepSettings({
  step,
  onSet,
}: {
  step: Step;
  onSet: (key: string, value: unknown) => void;
}) {
  const settings = step.settings ?? {};
  const text = (key: string) => String(settings[key] ?? "");

  if (step.kind === "wait") {
    return (
      <div className="grid gap-(--gap-toolbar) sm:grid-cols-3">
        {(["days", "hours", "minutes"] as const).map((unit) => (
          <Field key={unit} label={`${unit[0]?.toUpperCase()}${unit.slice(1)}`}>
            <Input
              inputMode="numeric"
              value={text(unit)}
              placeholder="0"
              onChange={(e) => onSet(unit, Number(e.target.value) || 0)}
            />
          </Field>
        ))}
      </div>
    );
  }

  if (step.kind === "create-task") {
    return (
      <div className="grid gap-(--gap-toolbar) sm:grid-cols-[2fr_minmax(0,1fr)]">
        <Field
          label="Title"
          hint="Put the record in it: Send the paperwork for {{record.name}}"
        >
          <Input
            value={text("title")}
            onChange={(e) => onSet("title", e.target.value)}
          />
        </Field>
        <Field label="Due in days">
          <Input
            inputMode="numeric"
            value={text("dueInDays")}
            placeholder="0"
            onChange={(e) => onSet("dueInDays", Number(e.target.value) || 0)}
          />
        </Field>
      </div>
    );
  }

  if (step.kind === "send-email") {
    return (
      <div className="flex flex-col gap-(--gap-toolbar)">
        <div className="grid gap-(--gap-toolbar) sm:grid-cols-2">
          <Field
            label="To"
            hint="An address, or leave blank to write to the record's contact."
          >
            <Input
              value={text("to")}
              placeholder="sales@yourbusiness.com"
              onChange={(e) => onSet("to", e.target.value)}
            />
          </Field>
          <Field
            label="What kind of message"
            hint="Marketing only reaches people who have agreed to it."
          >
            <Select
              value={text("purpose") || "marketing"}
              onChange={(e) => onSet("purpose", e.target.value)}
            >
              <option value="marketing">Marketing</option>
              <option value="service">About something they bought</option>
            </Select>
          </Field>
        </div>
        <Field label="Subject">
          <Input
            value={text("subject")}
            onChange={(e) => onSet("subject", e.target.value)}
          />
        </Field>
        <Field label="Message">
          <Input
            value={text("body")}
            onChange={(e) => onSet("body", e.target.value)}
          />
        </Field>
      </div>
    );
  }

  if (step.kind === "update-record") {
    const fields = (settings.set ?? {}) as Record<string, unknown>;
    const [field] = Object.keys(fields);
    return (
      <div className="grid gap-(--gap-toolbar) sm:grid-cols-3">
        <Field label="Record">
          <Select
            value={text("entity") || "deal"}
            onChange={(e) => onSet("entity", e.target.value)}
          >
            {ENTITIES.map((entity) => (
              <option key={entity.value} value={entity.value}>
                {entity.label}
              </option>
            ))}
          </Select>
        </Field>
        <Field label="Field">
          <Input
            value={field ?? ""}
            placeholder="stage"
            onChange={(e) =>
              onSet("set", { [e.target.value]: field ? fields[field] : "" })
            }
          />
        </Field>
        <Field label="New value">
          <Input
            value={String(field ? (fields[field] ?? "") : "")}
            onChange={(e) => onSet("set", { [field ?? ""]: e.target.value })}
          />
        </Field>
      </div>
    );
  }

  if (step.kind === "call-out") {
    return (
      <div className="flex flex-col gap-(--gap-toolbar)">
        <div className="grid gap-(--gap-toolbar) sm:grid-cols-[2fr_minmax(0,1fr)]">
          <Field
            label="Address"
            hint="Must be https, and must be on the internet rather than inside your own network."
          >
            <Input
              value={text("url")}
              placeholder="https://hooks.example.com/deal-won"
              onChange={(e) => onSet("url", e.target.value)}
            />
          </Field>
          <Field label="Method">
            <Select
              value={text("method") || "POST"}
              onChange={(e) => onSet("method", e.target.value)}
            >
              {["POST", "PUT", "PATCH", "GET"].map((verb) => (
                <option key={verb} value={verb}>
                  {verb}
                </option>
              ))}
            </Select>
          </Field>
        </div>
        <Field
          label="What to send"
          hint='JSON, with the record in it: {"deal": "{{record.name}}"}'
        >
          <Input
            value={text("body")}
            onChange={(e) => onSet("body", e.target.value)}
          />
        </Field>
      </div>
    );
  }

  if (step.kind === "filter" || step.kind === "branch") {
    const when = (settings.when ?? []) as Condition[];
    return <Conditions when={when} onChange={(next) => onSet("when", next)} />;
  }

  if (step.kind === "approval") {
    return (
      <div className="grid gap-(--gap-toolbar) sm:grid-cols-[2fr_minmax(0,1fr)]">
        <Field
          label="The question"
          hint="What the person is being asked to allow."
        >
          <Input
            value={text("title")}
            placeholder="OK to send this?"
            onChange={(e) => onSet("title", e.target.value)}
          />
        </Field>
        <Field
          label="Days to answer"
          hint="Silence counts as a no when they run out."
        >
          <Input
            inputMode="numeric"
            value={text("days")}
            placeholder="7"
            onChange={(e) => onSet("days", Number(e.target.value) || 0)}
          />
        </Field>
      </div>
    );
  }

  if (step.kind === "for-each") {
    return (
      <div className="flex flex-col gap-(--gap-toolbar)">
        <Field label="Record" hint="Acts on the first 200 that match.">
          <Select
            value={String(settings.entity ?? "deal")}
            onChange={(e) => onSet("entity", e.target.value)}
          >
            {ENTITIES.map((entity) => (
              <option key={entity.value} value={entity.value}>
                {entity.label}
              </option>
            ))}
          </Select>
        </Field>
        <Conditions
          when={(settings.when ?? []) as Condition[]}
          onChange={(next) => onSet("when", next)}
        />
      </div>
    );
  }

  return null;
}

/**
 * What a step gave back, in one readable line.
 *
 * Deliberately not a JSON blob: a call-out keeps up to eight thousand
 * characters of somebody else's response body, and pasting that into a table
 * cell makes the one row that failed impossible to find. Names and values,
 * trimmed, and the rest is in the API for anybody who needs it.
 */
function said(output: Record<string, unknown> | null | undefined): string {
  if (!output) return "";
  return Object.entries(output)
    .map(([key, value]) => `${key}: ${String(value).slice(0, 80)}`)
    .join(" · ")
    .slice(0, 200);
}

function OneRun({
  id,
  onBack,
  onOpenRun,
}: {
  id: string;
  onBack: () => void;
  onOpenRun: (runId: string) => void;
}) {
  const client = useQueryClient();
  const seen = useQuery({
    queryKey: ["workflow-run", id],
    queryFn: () =>
      api<{
        run: Run;
        steps: {
          id: string;
          name: string;
          kind: string;
          status: string;
          detail: string | null;
          output: Record<string, unknown> | null;
        }[];
      }>(`/api/workflows/runs/${id}`),
  });

  /*
   * Answering the approval this run is waiting on. Anyone who can see this
   * button holds `crm: manage` — the same trust that publishes an
   * automation — and the server refuses a run that is not waiting, so two
   * people answering costs the second a message, not the run a repeat.
   */
  const decide = useMutation({
    mutationFn: (decision: "approved" | "rejected") =>
      api(`/api/workflows/runs/${id}/decision`, {
        method: "POST",
        body: JSON.stringify({ decision }),
      }),
    onSuccess: () =>
      client.invalidateQueries({ queryKey: ["workflow-run", id] }),
  });

  /*
   * Doing it again, from what this run was looking at.
   *
   * Not "run it by hand on the same record": that reads the record as it is
   * now, and by the time anybody is on this screen the deal has been renamed
   * and moved on. The server replays the captured state through the frozen
   * version, so what runs is the thing that failed.
   *
   * It lands on the new run, because the only reason to press this is to find
   * out whether it worked this time.
   */
  const replay = useMutation({
    mutationFn: () =>
      api<{ runId: string }>(`/api/workflows/runs/${id}/replay`, {
        method: "POST",
      }),
    onSuccess: (made) => {
      client.invalidateQueries({ queryKey: ["workflow-run", id] });
      onOpenRun(made.runId);
    },
  });

  if (seen.isLoading) return <Loading />;
  if (seen.error) return <ErrorNote error={seen.error} />;

  // Only once it has stopped. A run still going is one the server refuses to
  // replay, and offering a button that answers with a message is worse than
  // not offering it.
  const finished =
    seen.data?.run.status !== undefined &&
    !["running", "waiting"].includes(seen.data.run.status);

  const awaiting =
    seen.data?.run.status === "waiting" &&
    (seen.data?.steps ?? []).some(
      (step) => step.kind === "approval" && step.status === "waiting",
    );

  return (
    <Page>
      <Toolbar>
        <Button variant="secondary" onClick={onBack}>
          Back to the automation
        </Button>
      </Toolbar>
      <Card className="flex flex-col gap-(--gap-toolbar)">
        <SectionHeading
          hint={<StatusBadge status={seen.data?.run.status ?? ""} />}
        >
          {formatDate(seen.data?.run.startedAt)}
        </SectionHeading>
        {seen.data?.run.detail ? (
          <p style={muted}>{seen.data.run.detail}</p>
        ) : null}
        {awaiting ? (
          <Toolbar>
            <Button
              disabled={decide.isPending}
              needs={{ crm: ["manage"] }}
              onClick={() => decide.mutate("approved")}
            >
              Approve and carry on
            </Button>
            <Button
              variant="secondary"
              disabled={decide.isPending}
              needs={{ crm: ["manage"] }}
              onClick={() => decide.mutate("rejected")}
            >
              Reject
            </Button>
            {decide.error ? <ErrorNote error={decide.error} /> : null}
          </Toolbar>
        ) : null}
        {finished ? (
          <Toolbar>
            <Button
              variant="secondary"
              disabled={replay.isPending}
              needs={{ crm: ["manage"] }}
              onClick={() => replay.mutate()}
            >
              Run it again
            </Button>
            <span style={muted}>
              from what it was looking at, through the version it ran
            </span>
            {replay.error ? <ErrorNote error={replay.error} /> : null}
          </Toolbar>
        ) : null}
        <Table headers={["Step", "What it is", "Outcome", "Why"]}>
          {(seen.data?.steps ?? []).map((step) => (
            <Row key={step.id}>
              <td className="py-2">{step.name}</td>
              <td className="py-2" style={muted}>
                {STEP_KINDS.find((k) => k.value === step.kind)?.label ??
                  step.kind}
              </td>
              <td className="py-2">
                <StatusBadge status={step.status} />
              </td>
              <td className="py-2" style={muted}>
                {step.detail ?? ""}
                {/*
                 * What the step produced, under the reason it gives.
                 *
                 * The server has kept this since the feature was built and no
                 * screen ever showed it, so the page that exists to answer "so
                 * why did nothing happen" could say a step was done and not
                 * what it did. It is the id of the task, the address the email
                 * went to, the answer the other system gave — the line
                 * somebody needs before they decide to run it again.
                 */}
                {said(step.output) ? (
                  <div className="mt-1 text-xs">{said(step.output)}</div>
                ) : null}
              </td>
            </Row>
          ))}
        </Table>
      </Card>
    </Page>
  );
}

registerScreen("workflows", Workflows);
