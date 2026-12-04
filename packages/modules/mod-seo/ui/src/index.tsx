import "./index.css";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { api, listUi, open, registerScreen, ui } from "./runtime";

const {
  Button,
  Card,
  ConfirmButton,
  Empty,
  ErrorNote,
  Field,
  Input,
  Loading,
  MenuItem,
  Page,
  Row,
  SectionHeading,
  Select,
  StatFigure,
  Table,
  Toolbar,
  Writable,
  formatDate,
  muted,
} = ui;
const { useListState, Pagination, SortMenu, useColumns, ColumnsMenu } = listUi;

/*
 * What a call is about to cost, and what it did cost.
 *
 * Five buttons on these screens buy something from the provider. Every one of
 * their routes returns `cost` in the reply, and every screen dropped it on
 * the floor — in the module whose stated differentiator is answering "what is
 * this spending". Worse at the other end: "Ask now" is the module's most
 * expensive call by a wide margin, the server caps a batch at twenty
 * combinations, and a single unconfirmed click bought all twenty.
 *
 * So both halves, on all five. An estimate and a question before, the real
 * figure after, and nobody has to go to Source and spend to find out what
 * they just did.
 */

/**
 * What this kind of call has actually cost this business, this month.
 *
 * A rate card would be a second place for a price to be wrong, and the
 * provider's prices are not ours to publish. The instance's own usage rows
 * are already grouped by kind for the spend screen, so the honest estimate is
 * the average of what these calls have really billed here — and the query key
 * is the spend screen's, so this costs no extra request.
 */
function useTypicalCost(): (operation: string) => string | null {
  const { data } = useQuery({
    queryKey: ["seo-settings"],
    queryFn: () =>
      api<{
        byOperation: { operation: string; costMicros: number; calls: number }[];
      }>("/api/seo/settings"),
  });

  return (operation: string) => {
    const row = data?.byOperation?.find((r) => r.operation === operation);
    if (!row?.calls) return null;
    return `$${(row.costMicros / row.calls / 1_000_000).toFixed(2)}`;
  };
}

/**
 * The body of a "this spends money" question.
 *
 * A function rather than a component, and called rather than written as a
 * tag, because `message={<SpendMessage …/>}` hides the `needs` prop above it
 * from `control-permissions`: that guard walks back to the nearest line
 * opening an element, and a `<Tag>` nested inside a prop is the nearest one.
 * It reported all five of these buttons as ungated while every one of them
 * carried its permission. Flat props keep the guard honest.
 */
function spendMessage(buying: string, typical: string | null) {
  return (
    <>
      <p>{buying}</p>
      <p className="mt-2 text-sm" style={muted}>
        {typical
          ? `Calls of this kind have averaged ${typical} each here this month.`
          : "Nothing of this kind has been bought on this instance yet, so there is no figure to go on. The real one appears the moment it comes back."}
      </p>
    </>
  );
}

/**
 * The figure the reply carried, said where the answer landed.
 *
 * Sub-penny amounts read as "less than $0.01" rather than "$0.00", which is
 * `money()`'s doing on the server — a call that spent something should never
 * report nothing.
 */
function Spent({ cost }: { cost?: string }) {
  return cost ? (
    <p className="text-xs" style={muted}>
      That cost {cost}. The running total is on Source and spend.
    </p>
  ) : null;
}

/**
 * Where these numbers come from, said on every screen that shows one.
 *
 * Nothing here is measured on the business's own site. Searches, difficulty
 * and traffic are the provider's models; a position is one check, from one
 * place, on one day. Every screen drew them as though they were readings off
 * an instrument, and a business that reads "1,200 searches a month" as a fact
 * will plan a quarter around it. Search Console is the measured version and
 * is not built yet; until it is, the honest thing is one line.
 */
function Estimates() {
  return (
    <p className="text-xs" style={muted}>
      These are the data provider's estimates, not measurements of your own
      site. Searches, difficulty and traffic are modelled; a position is one
      check from one place on one day.
    </p>
  );
}

/**
 * Search visibility, for one business or for an agency running twenty.
 *
 * Every screen here is scoped to a project, which is "our website" for a
 * business and "a client" for an agency. Choosing one is the first thing on
 * every page, because for an agency it is the only question that matters and
 * for a business there is exactly one and it is chosen for them.
 */

interface Project {
  id: string;
  name: string;
  domain: string;
  location: string | null;
  language: string | null;
  device: string;
  /** "off" | "monthly" | "weekly" — what runs without anyone asking. */
  linkCadence: string;
  aiCadence: string;
  keywords: number;
  tracked: number;
  averagePosition: number | null;
  topThree: number;
  topTen: number;
}

interface Keyword {
  id: string;
  keyword: string;
  tracked: boolean;
  cadence: string;
  volume: number | null;
  difficulty: number | null;
  intent: string | null;
  /** Where somebody put it while thinking. Their own word, not the tool's. */
  tag: string | null;
  position: number | null;
  previousPosition: number | null;
  movement: number | null;
  url: string | null;
  checkedAt: string | null;
}

/** The picker every screen starts with, and the memory of what was picked. */
function useProjects() {
  const [projectId, setProjectId] = useState("");
  const projects = useQuery({
    queryKey: ["seo-projects"],
    queryFn: () => api<{ projects: Project[] }>("/api/seo/projects"),
  });
  const list = projects.data?.projects ?? [];
  // The first one, until somebody says otherwise: a business with one site
  // should never have to choose it.
  const chosen = list.find((p) => p.id === projectId) ?? list[0] ?? null;
  /**
   * What the four screens draw instead of themselves, when they cannot draw
   * themselves yet.
   *
   * Each of them said `if (!chosen) return <NoSiteYet />`, and `!chosen` is
   * three different situations wearing one coat. While the list is loading
   * it flashed "Nothing to measure yet — add your site"; when the call
   * *failed* it said the same thing and stayed there, telling somebody who
   * has a site to go and add one. Only the third case is the one that
   * message is for.
   */
  const blocked = projects.isLoading ? (
    <Loading />
  ) : projects.error ? (
    <ErrorNote error={projects.error} />
  ) : !chosen ? (
    <NoSiteYet />
  ) : null;
  return { projects, list, chosen, setProjectId, blocked };
}

function ProjectPicker({
  list,
  chosen,
  onChange,
}: {
  list: Project[];
  chosen: Project | null;
  onChange: (id: string) => void;
}) {
  if (list.length <= 1) return null;
  return (
    <Field label="Site">
      <Select
        value={chosen?.id ?? ""}
        onChange={(e) => onChange(e.target.value)}
      >
        {list.map((project) => (
          <option key={project.id} value={project.id}>
            {project.name}
          </option>
        ))}
      </Select>
    </Field>
  );
}

/**
 * Four screens in this module are about one website, and there is not one
 * yet.
 *
 * They used to say "Add a site first" and nothing else — true, and a dead
 * end: the button that adds one is on the Overview screen, which this did
 * not mention and did not offer. Somebody paying for this module opened
 * Keywords on their first morning and had to guess.
 */
function NoSiteYet() {
  return (
    <Empty title="Nothing to measure yet">
      This module works one website at a time. Add yours on the overview and its
      keywords, audit, visibility and reports fill in from there.
      <div className="mt-3">
        <Button
          onClick={() => open({ moduleId: "seo-overview", title: "Overview" })}
        >
          Go to the overview
        </Button>
      </div>
    </Empty>
  );
}

function Overview() {
  const qc = useQueryClient();
  const { projects, list, chosen, setProjectId } = useProjects();
  /** "new" while adding one, a project while editing that one, else closed. */
  const [editing, setEditing] = useState<Project | "new" | null>(null);
  const [rivals, setRivals] = useState(20);
  /**
   * Whose site the two lookups are about.
   *
   * Empty means this one, which is what almost everybody wants almost every
   * time. Typing a rival's address asks the same two questions of them — the
   * route has always taken any domain and no screen ever sent one, so the
   * "any domain, not only your own" line on the published page was true of
   * the API and false of the product.
   */
  const [lookAt, setLookAt] = useState("");
  const site = lookAt.trim() || chosen?.domain || "";
  const typical = useTypicalCost();

  /**
   * Archived, never deleted.
   *
   * An agency that stops working for a client still has to be able to answer
   * what happened while they did.
   */
  const archive = useMutation({
    mutationFn: (id: string) =>
      api(`/api/seo/projects/${id}`, {
        method: "PUT",
        body: JSON.stringify({ archived: true }),
      }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["seo-projects"] }),
  });

  /** What the site is estimated to be getting, and who it is up against. */
  const overview = useMutation({
    mutationFn: (projectId: string) =>
      api<{
        domain: string;
        overview: {
          organicKeywords: number | null;
          organicTrafficEstimate: number | null;
        };
        cost: string;
      }>("/api/seo/overview", {
        method: "POST",
        body: JSON.stringify({ projectId, domain: site }),
      }),
  });

  const competitors = useMutation({
    mutationFn: (projectId: string) =>
      api<{
        domain: string;
        competitors: {
          domain: string;
          sharedKeywords: number;
          organicTrafficEstimate: number | null;
        }[];
        cost: string;
      }>("/api/seo/competitors", {
        method: "POST",
        body: JSON.stringify({ projectId, limit: rivals, domain: site }),
      }),
  });

  if (projects.isLoading) return <Loading />;
  if (projects.error) return <ErrorNote error={projects.error} />;

  return (
    <Page>
      <Toolbar className="justify-between">
        <ProjectPicker list={list} chosen={chosen} onChange={setProjectId} />
        {/* Opened the new-site form for a reader; a site posts on
            `seo:["create"]`. */}
        <Button
          needs={{ seo: ["create"] }}
          onClick={() => setEditing(editing ? null : "new")}
        >
          {editing ? "Cancel" : "Add a site"}
        </Button>
      </Toolbar>

      {editing ? (
        <SiteForm
          key={editing === "new" ? "new" : editing.id}
          project={editing === "new" ? null : editing}
          onDone={() => setEditing(null)}
        />
      ) : null}

      {list.length === 0 ? (
        <Empty title="No sites yet">
          Add the website you want to be found for. If you look after several,
          add one for each — everything is kept apart per site, including what
          it costs.
        </Empty>
      ) : (
        <Table
          headers={[
            "Site",
            { label: "Tracked", money: true },
            { label: "Average", money: true },
            { label: "Top 3", money: true },
            { label: "Top 10", money: true },
            "",
          ]}
        >
          {list.map((project) => (
            <Row key={project.id}>
              <td className="py-2">
                {project.name}
                {/* The domain and the market, because for an agency two
                    clients with similar names and different countries looked
                    identical here — and getting those the wrong way round is
                    a report sent to the wrong client. */}
                <div className="text-xs" style={muted}>
                  {project.domain}
                  {project.location ? ` · ${project.location}` : ""}
                  {project.language ? ` · ${project.language}` : ""}
                  {project.device === "mobile" ? " · mobile" : ""}
                </div>
              </td>
              <td className="money">
                {project.tracked} of {project.keywords}
              </td>
              {/**
               * Average position, of the keywords being tracked.
               *
               * A dash rather than a zero where nothing has been checked yet:
               * zero would read as the best possible result.
               */}
              <td className="money">
                {project.averagePosition
                  ? project.averagePosition.toFixed(1)
                  : "—"}
              </td>
              <td className="money">{project.topThree}</td>
              <td className="money">{project.topTen}</td>
              <td>
                <MenuItem
                  className="link-muted text-xs w-auto p-0"
                  needs={{ seo: ["update"] }}
                  onClick={() => setEditing(project)}
                >
                  edit
                </MenuItem>
                <MenuItem
                  className="link-muted ml-3 text-xs w-auto p-0"
                  needs={{ seo: ["update"] }}
                  disabled={archive.isPending}
                  onClick={() => archive.mutate(project.id)}
                >
                  archive
                </MenuItem>
              </td>
            </Row>
          ))}
        </Table>
      )}
      {archive.error ? <ErrorNote error={archive.error} /> : null}

      {chosen ? (
        <Card className="flex flex-col gap-(--gap-stack)">
          <SectionHeading
            level={3}
            trailing={
              <Toolbar>
                {/* Both only shape a paid lookup, which posts on
                    `seo:["create"]`; they were typeable for a reader. */}
                <Input
                  needs={{ seo: ["create"] }}
                  className="w-56"
                  aria-label="Which site to look up"
                  placeholder={chosen.domain}
                  value={lookAt}
                  onChange={(e) => setLookAt(e.target.value)}
                />
                <ConfirmButton
                  needs={{ seo: ["create"] }}
                  variant="secondary"
                  title={`Look up ${site}?`}
                  message={spendMessage(
                    `One domain lookup from the provider: how many keywords ${site} ranks for, and the traffic that is estimated to be worth.`,
                    typical("domain-overview"),
                  )}
                  confirmLabel="Look it up"
                  disabled={overview.isPending}
                  onConfirm={() => overview.mutate(chosen.id)}
                >
                  {overview.isPending ? "Looking…" : "Estimate traffic"}
                </ConfirmButton>
                {/* Twenty is enough to see the shape of a market; a hundred is
                    for the afternoon somebody works through them. Each one is
                    paid for. */}
                <Select
                  needs={{ seo: ["create"] }}
                  value={String(rivals)}
                  aria-label="How many rivals to fetch"
                  onChange={(e) => setRivals(Number(e.target.value))}
                >
                  <option value="20">the top 20</option>
                  <option value="50">the top 50</option>
                  <option value="100">the top 100</option>
                </Select>
                <ConfirmButton
                  needs={{ seo: ["create"] }}
                  variant="secondary"
                  title={`Find who else ranks against ${site}?`}
                  message={spendMessage(
                    `One lookup covering the top ${rivals} sites competing for the same words. Asking for more costs more.`,
                    typical("competitors"),
                  )}
                  confirmLabel="Find them"
                  disabled={competitors.isPending}
                  onConfirm={() => competitors.mutate(chosen.id)}
                >
                  {competitors.isPending ? "Looking…" : "Who else ranks"}
                </ConfirmButton>
              </Toolbar>
            }
          >
            How {site === chosen.domain ? chosen.name : site} is doing overall
          </SectionHeading>

          {/* Both lookups work on any address, which is the whole of how a
              rival is sized up: the same two questions, asked about them. */}
          <p className="text-sm" style={muted}>
            Leave the box alone for {chosen.domain}, or type a rival's address
            to ask the same two questions about theirs. Either way it is charged
            to {chosen.name}.
          </p>

          {overview.data ? (
            <>
              <p className="text-sm" style={muted}>
                {overview.data.domain}
              </p>
              <div className="grid gap-(--gap-stack) sm:grid-cols-2">
                <Figure
                  label="Keywords it ranks for"
                  value={String(overview.data.overview.organicKeywords ?? "—")}
                />
                <Figure
                  label="Visits a month, estimated"
                  value={String(
                    Math.round(
                      overview.data.overview.organicTrafficEstimate ?? 0,
                    ) || "—",
                  )}
                />
              </div>
              <Spent cost={overview.data.cost} />
            </>
          ) : null}

          {competitors.data ? (
            <>
              <p className="text-sm" style={muted}>
                Competing with {competitors.data.domain}
              </p>
              <Table
                headers={[
                  "Also ranking",
                  { label: "Shared keywords", money: true },
                  { label: "Their traffic", money: true },
                ]}
              >
                {competitors.data.competitors.slice(0, 15).map((rival) => (
                  <Row key={rival.domain}>
                    <td className="py-2">{rival.domain}</td>
                    <td className="money">{rival.sharedKeywords}</td>
                    <td className="money">
                      {Math.round(rival.organicTrafficEstimate ?? 0) || "—"}
                    </td>
                  </Row>
                ))}
              </Table>
            </>
          ) : null}
          {competitors.data ? <Spent cost={competitors.data.cost} /> : null}
          <Estimates />
          {overview.error ? <ErrorNote error={overview.error} /> : null}
          {competitors.error ? <ErrorNote error={competitors.error} /> : null}
        </Card>
      ) : null}
    </Page>
  );
}

/**
 * A site, and the market its rankings are measured in.
 *
 * `location`, `language` and `device` have been columns since the module was
 * written, and every paying route already reads them — research, rankings,
 * competitors and the domain overview each fall back to the instance default
 * only when the project has none. Nothing could ever set them, so an agency
 * with a London client and a Chicago client measured both in whatever the one
 * box on the settings screen said, silently and wrongly for one of them.
 *
 * One form for adding and for editing, because two would be two places for
 * the fields to disagree about what a blank means. Blank still means the
 * instance default; the difference is that it no longer has to be.
 */
function SiteForm({
  project,
  onDone,
}: {
  project: Project | null;
  onDone: () => void;
}) {
  const qc = useQueryClient();
  const [draft, setDraft] = useState({
    name: project?.name ?? "",
    domain: project?.domain ?? "",
    contactId: "",
    location: project?.location ?? "",
    language: project?.language ?? "",
    device: project?.device ?? "desktop",
    linkCadence: project?.linkCadence ?? "off",
    aiCadence: project?.aiCadence ?? "off",
  });

  // Who the site is for, where an agency looks after several. Asked for only
  // while a new one is being added — the route that changes a site does not
  // take it, and a business with one website never needs the list at all.
  const [clientQuery, setClientQuery] = useState("");
  const contacts = useQuery({
    queryKey: ["seo-contacts", clientQuery],
    enabled: !project,
    queryFn: () =>
      api<{ contacts: { id: string; name: string }[]; more: boolean }>(
        `/api/seo/contacts${
          clientQuery ? `?q=${encodeURIComponent(clientQuery)}` : ""
        }`,
      ),
  });

  const save = useMutation({
    mutationFn: () =>
      project
        ? api(`/api/seo/projects/${project.id}`, {
            method: "PUT",
            body: JSON.stringify({
              name: draft.name,
              location: draft.location,
              language: draft.language,
              device: draft.device,
              linkCadence: draft.linkCadence,
              aiCadence: draft.aiCadence,
            }),
          })
        : api("/api/seo/projects", {
            method: "POST",
            body: JSON.stringify({
              ...draft,
              contactId: draft.contactId || undefined,
            }),
          }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["seo-projects"] });
      onDone();
    },
  });

  return (
    <Card className="flex flex-col gap-(--gap-stack)">
      <Toolbar>
        <Field label="Website">
          <Input
            value={draft.domain}
            placeholder="acme.com"
            // A site's address is what every stored ranking was measured
            // against. Changing it would relabel a year of history rather
            // than move it, so the route does not take one.
            disabled={Boolean(project)}
            onChange={(e) => setDraft({ ...draft, domain: e.target.value })}
          />
        </Field>
        <Field label="Called" hint="For an agency, the client's name.">
          <Input
            value={draft.name}
            onChange={(e) => setDraft({ ...draft, name: e.target.value })}
          />
        </Field>
        {project ? null : (
          <Field
            label="Who it is for"
            hint="Links it to the contact, so an erasure request reaches it."
          >
            <div className="flex flex-col gap-(--gap-tight)">
              <Select
                value={draft.contactId}
                onChange={(e) =>
                  setDraft({ ...draft, contactId: e.target.value })
                }
              >
                <option value="">Our own site</option>
                {(contacts.data?.contacts ?? []).map((contact) => (
                  <option key={contact.id} value={contact.id}>
                    {contact.name}
                  </option>
                ))}
              </Select>
              {/* Offered only once there are more clients than the list holds.
                  An agency with nine of them does not need a search box, and one
                  with six hundred cannot pick without it — the list stops at
                  five hundred names, alphabetically. */}
              {contacts.data?.more || clientQuery ? (
                <Input
                  value={clientQuery}
                  placeholder="Search by name"
                  onChange={(e) => setClientQuery(e.target.value)}
                />
              ) : null}
            </div>
          </Field>
        )}
      </Toolbar>

      <div>
        <SectionHeading level={3}>Where it is measured</SectionHeading>
        <p className="text-sm" style={muted}>
          The same page sits at 3 in London and 40 in Chicago. Leave these blank
          and the site uses whatever Source and spend is set to, which is the
          right answer until two of your sites want different countries.
        </p>
      </div>
      <Toolbar>
        <Field
          label="Where"
          hint="“United Kingdom”, “Canada”, “London,England,United Kingdom”. Spelt as the data provider spells it."
        >
          <Input
            value={draft.location}
            placeholder="the instance default"
            onChange={(e) => setDraft({ ...draft, location: e.target.value })}
          />
        </Field>
        <Field label="Language" hint="Two letters — en, fr, de, es.">
          <Input
            className="w-24"
            value={draft.language}
            placeholder="default"
            onChange={(e) => setDraft({ ...draft, language: e.target.value })}
          />
        </Field>
        <Field label="On" hint="Rankings differ, sometimes wildly.">
          <Select
            value={draft.device}
            onChange={(e) => setDraft({ ...draft, device: e.target.value })}
          >
            <option value="desktop">a desktop</option>
            <option value="mobile">a phone</option>
          </Select>
        </Field>
        <Button
          needs={{ seo: project ? ["update"] : ["create"] }}
          disabled={save.isPending || !draft.domain.trim()}
          onClick={() => save.mutate()}
        >
          {project ? "Save it" : "Add it"}
        </Button>
        <Button variant="secondary" onClick={onDone}>
          Close
        </Button>
      </Toolbar>
      <div>
        <SectionHeading level={3}>
          What to check without being asked
        </SectionHeading>
        <p className="text-sm" style={muted}>
          Positions are already checked overnight, at whatever rhythm each
          keyword is set to. These two are not, and both cost money every time —
          so they are off until you say otherwise, and your monthly limit still
          stops them the same way it stops a button.
        </p>
      </div>
      <Toolbar>
        <Field
          label="Links to the site"
          hint="A few pennies a check. Monthly is enough to see a trend."
        >
          <Select
            value={draft.linkCadence}
            onChange={(e) =>
              setDraft({ ...draft, linkCadence: e.target.value })
            }
          >
            <option value="off">only when I ask</option>
            <option value="monthly">every month</option>
            <option value="weekly">every week</option>
          </Select>
        </Field>
        <Field
          label="Whether AI mentions you"
          hint="The dearest call here. On a schedule it asks one model, not four."
        >
          <Select
            value={draft.aiCadence}
            onChange={(e) => setDraft({ ...draft, aiCadence: e.target.value })}
          >
            <option value="off">only when I ask</option>
            <option value="monthly">every month</option>
            <option value="weekly">every week</option>
          </Select>
        </Field>
      </Toolbar>

      {project ? (
        <p className="text-xs" style={muted}>
          Changing these changes what future checks measure. Positions already
          recorded were measured where they were measured, and stay as they are.
        </p>
      ) : null}
      {save.error ? <ErrorNote error={save.error} /> : null}
    </Card>
  );
}

/**
 * Keywords: what to write for, and where the site stands on the ones it has.
 *
 * Research and tracking on one screen because they are one job — somebody
 * looks for ideas, keeps a few, and watches those. Two screens would mean
 * copying words between them.
 */
function Keywords() {
  const qc = useQueryClient();
  const typical = useTypicalCost();
  const { list, chosen, setProjectId, blocked } = useProjects();
  const [seed, setSeed] = useState("");
  const [threshold, setThreshold] = useState(3);
  const [ideaCount, setIdeaCount] = useState(100);
  /**
   * How far back the chart goes.
   *
   * Ninety days was hard-coded with no control, while the module kept three
   * years and the published page sold three years. A business a year into
   * this has a year of evidence and could see a quarter of it.
   */
  const [span, setSpan] = useState(90);

  const research = useMutation({
    mutationFn: () =>
      api<{
        ideas: {
          keyword: string;
          volume: number | null;
          difficulty: number | null;
          intent: string | null;
        }[];
        cost: string;
      }>("/api/seo/keywords/research", {
        method: "POST",
        body: JSON.stringify({ seed, projectId: chosen?.id, limit: ideaCount }),
      }),
  });

  // The joined resource string, exactly as the list keys its cache —
  // ["seo-keywords"] stopped matching anything the moment the list moved
  // onto the shared machinery.
  const refresh = () => qc.invalidateQueries({ queryKey: ["seo/keywords"] });

  const save = useMutation({
    mutationFn: (idea: Record<string, unknown>) =>
      api("/api/seo/keywords", {
        method: "POST",
        body: JSON.stringify({
          projectId: chosen?.id,
          keywords: [idea],
          tracked: true,
        }),
      }),
    onSuccess: refresh,
  });

  /**
   * Which of these belong on one page.
   *
   * Costs nothing: it compares the results already bought for rank tracking.
   * Said on the button, because every other tool charges for this.
   */
  const group = useMutation({
    mutationFn: (threshold: number) =>
      api<{
        clusters: { label: string; keywords: string[]; volume: number }[];
        unchecked: number;
      }>("/api/seo/keywords/cluster", {
        method: "POST",
        body: JSON.stringify({ projectId: chosen?.id, threshold }),
      }),
    onSuccess: refresh,
  });

  const check = useMutation({
    mutationFn: () =>
      api<{ checked: number; cost: string }>("/api/seo/rankings/check", {
        method: "POST",
        body: JSON.stringify({ projectId: chosen?.id }),
      }),
    onSuccess: refresh,
  });

  const history = useQuery({
    queryKey: ["seo-rankings", chosen?.id, span],
    enabled: Boolean(chosen),
    queryFn: () =>
      api<{
        rankings: {
          keywordId: string;
          keyword: string;
          checkedAt: string;
          position: number | null;
        }[];
      }>(`/api/seo/rankings?projectId=${chosen?.id ?? ""}&days=${span}`),
  });

  if (blocked) return blocked;
  // `blocked` has already covered this; the compiler cannot see that, and a
  // non-null assertion would be a claim where a check costs one line.
  if (!chosen) return <NoSiteYet />;

  return (
    <Page>
      <Toolbar className="justify-between">
        <ProjectPicker list={list} chosen={chosen} onChange={setProjectId} />
        <Toolbar>
          {check.data ? (
            <span style={muted}>
              {check.data.checked} checked, {check.data.cost}
            </span>
          ) : null}
          {/*
            How much two phrases must have in common before they share a page.
            Three was the only answer the screen could give; a shop selling one
            narrow thing wants four or five, and a broad catalogue wants two.
          */}
          {/* Only feeds "Group into pages", on `seo:["update"]`. */}
          <Select
            needs={{ seo: ["update"] }}
            value={String(threshold)}
            aria-label="How alike the phrases must be"
            onChange={(e) => setThreshold(Number(e.target.value))}
          >
            <option value="2">Group loosely</option>
            <option value="3">Group normally</option>
            <option value="5">Group tightly</option>
          </Select>
          <Button
            needs={{ seo: ["update"] }}
            variant="secondary"
            disabled={group.isPending || chosen.keywords === 0}
            onClick={() => group.mutate(threshold)}
          >
            {group.isPending ? "Grouping…" : "Group into pages"}
          </Button>
          {/*
            One paid lookup per tracked keyword, so the bill is a multiple the
            screen knows and the person pressing it has not worked out — the
            same shape as "Ask now", and the same fix. A site tracking two
            hundred words bought two hundred lookups on one click.
          */}
          <ConfirmButton
            needs={{ seo: ["create"] }}
            variant="secondary"
            title={`Check ${chosen.tracked === 1 ? "one position" : `${chosen.tracked} positions`} now?`}
            message={spendMessage(
              `One paid lookup for every tracked keyword on this site — ${chosen.tracked} ${chosen.tracked === 1 ? "lookup" : "lookups"}. Tracking already buys these overnight, so this is worth it when you need today's answer before tomorrow.`,
              typical("serp"),
            )}
            confirmLabel={`Check ${chosen.tracked} ${chosen.tracked === 1 ? "position" : "positions"}`}
            disabled={check.isPending || chosen.tracked === 0}
            onConfirm={() => check.mutate()}
          >
            {check.isPending ? "Checking…" : "Check positions now"}
          </ConfirmButton>
        </Toolbar>
      </Toolbar>
      {check.error ? <ErrorNote error={check.error} /> : null}

      <Card>
        {/* The phrase and the count were typeable for a reader; they feed a
            paid lookup that posts on `seo:["create"]`. */}
        <Writable needs={{ seo: ["create"] }}>
          <Toolbar>
            <Field
              label="What could this site rank for?"
              hint="A word or a phrase. This one is a paid lookup."
            >
              <Input
                className="w-96"
                value={seed}
                placeholder="emergency plumber leeds"
                onChange={(e) => setSeed(e.target.value)}
              />
            </Field>
            {/* The provider charges per row returned, and this used to fetch a
              hundred and show fifty — half of them paid for and never seen. */}
            <Select
              value={String(ideaCount)}
              aria-label="How many ideas to fetch"
              onChange={(e) => setIdeaCount(Number(e.target.value))}
            >
              <option value="50">50 ideas</option>
              <option value="100">100 ideas</option>
              <option value="250">250 ideas</option>
            </Select>
            <ConfirmButton
              needs={{ seo: ["create"] }}
              title={`Find ${ideaCount} ideas from “${seed.trim()}”?`}
              message={spendMessage(
                `One keyword lookup returning ${ideaCount} ideas. The provider charges per row it returns, so asking for more costs more.`,
                typical("keyword-ideas"),
              )}
              confirmLabel={`Find ${ideaCount} ideas`}
              disabled={research.isPending || !seed.trim()}
              onConfirm={() => research.mutate()}
            >
              {research.isPending ? "Looking…" : "Find ideas"}
            </ConfirmButton>
            {research.data ? (
              <span style={muted}>that cost {research.data.cost}</span>
            ) : null}
          </Toolbar>
        </Writable>
        {research.error ? <ErrorNote error={research.error} /> : null}

        {research.data ? (
          <Table
            headers={[
              "Keyword",
              { label: "Searches", money: true },
              { label: "Difficulty", money: true },
              "Intent",
              "",
            ]}
          >
            {research.data.ideas.map((idea) => (
              <Row key={idea.keyword}>
                <td className="py-2">{idea.keyword}</td>
                <td className="money">{idea.volume ?? "—"}</td>
                <td className="money">{idea.difficulty ?? "—"}</td>
                <td style={muted}>{idea.intent ?? "—"}</td>
                <td>
                  <MenuItem
                    className="link-muted text-xs w-auto p-0"
                    needs={{ seo: ["create"] }}
                    disabled={save.isPending}
                    onClick={() => save.mutate(idea)}
                  >
                    track it
                  </MenuItem>
                </td>
              </Row>
            ))}
          </Table>
        ) : null}
      </Card>

      <SavedKeywords key={chosen.id} project={chosen} />
      {group.data ? (
        <Card>
          <SectionHeading level={3}>
            One page each, in order of what they are worth
          </SectionHeading>
          <p className="mb-2 text-sm" style={muted}>
            Grouped by what already ranks for them, not by the words — the
            search engine has already decided which phrases are the same job.
            {group.data.unchecked > 0
              ? ` ${group.data.unchecked} could not be grouped because nothing has been checked for them yet.`
              : ""}
          </p>
          <ul className="flex flex-col gap-(--gap-toolbar) text-sm">
            {group.data.clusters.slice(0, 30).map((one) => (
              <li key={one.label}>
                <div className="flex justify-between">
                  <span className="font-medium">{one.label}</span>
                  <span style={muted}>
                    {one.volume.toLocaleString()} searches a month
                  </span>
                </div>
                <div className="text-xs" style={muted}>
                  {one.keywords.join(" · ")}
                </div>
              </li>
            ))}
          </ul>
        </Card>
      ) : null}
      {group.error ? <ErrorNote error={group.error} /> : null}

      {(history.data?.rankings ?? []).length > 0 ? (
        <Card>
          <SectionHeading
            level={3}
            trailing={
              <Select
                value={String(span)}
                aria-label="How far back to draw"
                onChange={(e) => setSpan(Number(e.target.value))}
              >
                <option value="30">the last month</option>
                <option value="90">the last three months</option>
                <option value="365">the last year</option>
                <option value="1095">everything kept</option>
              </Select>
            }
          >
            Where it has ranked
          </SectionHeading>
          <History rankings={history.data?.rankings ?? []} />
          {/* Three years is what retention keeps, and now what can be asked
              for. Older than that is gone, so the chart says so rather than
              drawing a line that starts out of nowhere. */}
          <p className="text-xs" style={muted}>
            Checks are kept for three years.
          </p>
        </Card>
      ) : null}
    </Page>
  );
}

/**
 * The saved keywords themselves, on the shared list machinery.
 *
 * Its own component and keyed by the project, so switching site starts the
 * list over — page one, an empty search — rather than asking for page four
 * of a list that no longer exists. The project rides along as a fixed
 * filter: part of the query string and the cache key, without being a
 * toggle anybody can unset.
 */
function SavedKeywords({ project }: { project: Project }) {
  const qc = useQueryClient();
  const listState = useListState({ sort: "keyword", order: "asc" });
  const filters: Record<string, string> = {
    ...listState.filters,
    projectId: project.id,
  };
  const state = { ...listState, filters };
  /*
   * Eight columns is the widest table in the product, and most of them answer a
   * question somebody asks occasionally. An agency watching positions has no use
   * for search volume on every row; a business that files nothing under anything
   * has a column of dashes. The keyword stays, and so does the row's own menu.
   */
  const columns = useColumns("seo-keywords", [
    { field: "keyword", label: "Keyword", fixed: true },
    { field: "tag", label: "Filed under" },
    { field: "cadence", label: "Checked how often" },
    { field: "position", label: "Position" },
    { field: "movement", label: "Moved" },
    { field: "volume", label: "Searches" },
    { field: "checked", label: "Checked" },
  ]);
  const { rows, total, paginated, isLoading, error } =
    listUi.useListQuery<Keyword>("seo/keywords", state);

  const refresh = () => qc.invalidateQueries({ queryKey: ["seo/keywords"] });

  const toggle = useMutation({
    mutationFn: (keyword: Keyword) =>
      api(`/api/seo/keywords/${keyword.id}`, {
        method: "PUT",
        body: JSON.stringify({ tracked: !keyword.tracked }),
      }),
    onSuccess: refresh,
  });

  /**
   * Filing a keyword under somebody's own word.
   *
   * Clustering answers "which of these belong on one page" from what already
   * ranks. This is the other half and the machine cannot do it: which of these
   * are for the shop, which are the blog, which are the thing being launched
   * in March. The column has been there since the module was written.
   */
  const retag = useMutation({
    mutationFn: (args: { id: string; tag: string }) =>
      api(`/api/seo/keywords/${args.id}`, {
        method: "PUT",
        body: JSON.stringify({ tag: args.tag || null }),
      }),
    onSuccess: refresh,
  });

  /**
   * How often a tracked keyword is checked.
   *
   * Daily, weekly and monthly have been in the column, in `PUT
   * /api/seo/keywords/:id` and in the nightly job's interval arithmetic since
   * the module was written, and no screen ever sent one — so every keyword in
   * the product was weekly, including the one phrase a shop watches every
   * morning. It is also money: daily is thirty checks a month against four,
   * which is why it belongs on the row rather than in a setting somebody sets
   * once for everything.
   */
  const recadence = useMutation({
    mutationFn: (args: { id: string; cadence: string }) =>
      api(`/api/seo/keywords/${args.id}`, {
        method: "PUT",
        body: JSON.stringify({ cadence: args.cadence }),
      }),
    onSuccess: refresh,
  });

  /**
   * Taking one off the list for good.
   *
   * "Stop tracking" leaves the keyword and its rank history in place, which is
   * right for something being paused and wrong for one added by a typo or a
   * research run that returned rubbish — those stayed on the screen for ever,
   * because the route that removes them was never called by anything.
   */
  const remove = useMutation({
    mutationFn: (id: string) =>
      api(`/api/seo/keywords/${id}`, { method: "DELETE" }),
    onSuccess: refresh,
  });

  if (isLoading) return <Loading />;
  if (error) return <ErrorNote error={error} />;

  return (
    <div className="flex flex-col gap-(--gap-stack)">
      <Toolbar>
        <Input
          value={state.q}
          className="w-64"
          placeholder="A keyword, or what it is filed under"
          aria-label="Search saved keywords"
          onChange={(e) => state.setQ(e.target.value)}
        />
        <Select
          value={state.filters.tracked ?? ""}
          className="w-40"
          aria-label="Tracked or everything"
          onChange={(e) =>
            state.setFilter({ tracked: e.target.value || undefined })
          }
        >
          <option value="">Everything saved</option>
          <option value="yes">Only tracked</option>
        </Select>
        <SortMenu
          state={state}
          fields={[
            { field: "keyword", label: "Keyword", order: "asc" },
            { field: "volume", label: "Searches", order: "desc" },
            { field: "difficulty", label: "Difficulty", order: "asc" },
          ]}
        />
        <ColumnsMenu state={columns} />
      </Toolbar>

      {rows.length === 0 ? (
        <Empty
          title={
            state.q || state.hasFilters
              ? "Nothing matches"
              : "Nothing saved yet"
          }
        >
          {state.q || state.hasFilters
            ? "Try a different search, or clear the filter."
            : "Find some ideas above and keep the ones worth watching."}
        </Empty>
      ) : (
        <Table
          headers={[
            "Keyword",
            ...(columns.shown("tag") ? ["Filed under"] : []),
            ...(columns.shown("cadence") ? ["Checked how often"] : []),
            ...(columns.shown("position")
              ? [{ label: "Position", money: true }]
              : []),
            ...(columns.shown("movement")
              ? [{ label: "Moved", money: true }]
              : []),
            ...(columns.shown("volume")
              ? [{ label: "Searches", money: true }]
              : []),
            ...(columns.shown("checked") ? ["Checked"] : []),
            "",
          ]}
        >
          {rows.map((keyword) => (
            <Row key={keyword.id}>
              <td className="py-2">
                {keyword.keyword}
                {keyword.url ? (
                  <div className="max-w-sm truncate text-xs" style={muted}>
                    {keyword.url}
                  </div>
                ) : null}
              </td>
              {columns.shown("tag") ? (
                <td>
                  <Input
                    className="text-xs"
                    needs={{ seo: ["update"] }}
                    defaultValue={keyword.tag ?? ""}
                    placeholder="—"
                    aria-label={`What “${keyword.keyword}” is filed under`}
                    onBlur={(e) => {
                      const value = e.currentTarget.value.trim();
                      if (value !== (keyword.tag ?? "")) {
                        retag.mutate({ id: keyword.id, tag: value });
                      }
                    }}
                  />
                </td>
              ) : null}
              {/**
               * How often it is checked, and what that costs.
               *
               * Only for a tracked keyword: cadence decides nothing for one
               * that is merely saved, and a control that changes nothing is
               * a control somebody sets and then wonders about.
               */}
              {columns.shown("cadence") ? (
                <td>
                  {keyword.tracked ? (
                    <Select
                      className="text-xs"
                      needs={{ seo: ["update"] }}
                      value={keyword.cadence}
                      aria-label={`How often “${keyword.keyword}” is checked`}
                      disabled={recadence.isPending}
                      onChange={(e) =>
                        recadence.mutate({
                          id: keyword.id,
                          cadence: e.target.value,
                        })
                      }
                    >
                      <option value="daily">every day</option>
                      <option value="weekly">every week</option>
                      <option value="monthly">every month</option>
                    </Select>
                  ) : (
                    <span style={muted}>not tracked</span>
                  )}
                </td>
              ) : null}
              {/**
               * Not ranking is a dash, never a hundred.
               *
               * A sentinel would go into every average and make a business
               * that added fifty new keywords look like it had collapsed.
               */}
              {columns.shown("position") ? (
                <td className="money">{keyword.position ?? "—"}</td>
              ) : null}
              {/**
               * Movement the way a person reads it: 21 to 14 is up seven.
               *
               * The number in the table got smaller and the business is doing
               * better, and a minus sign there would be read wrong every time.
               */}
              {columns.shown("movement") ? (
                <td
                  className="money"
                  style={
                    keyword.movement && keyword.movement !== 0
                      ? {
                          color:
                            keyword.movement > 0
                              ? "var(--text-success)"
                              : "var(--text-danger)",
                        }
                      : muted
                  }
                >
                  {keyword.movement
                    ? `${keyword.movement > 0 ? "+" : ""}${keyword.movement}`
                    : "—"}
                </td>
              ) : null}
              {columns.shown("volume") ? (
                <td className="money">{keyword.volume ?? "—"}</td>
              ) : null}
              {columns.shown("checked") ? (
                <td style={muted}>
                  {keyword.checkedAt
                    ? formatDate(keyword.checkedAt)
                    : "not yet"}
                </td>
              ) : null}
              <td>
                <MenuItem
                  className="link-muted text-xs w-auto p-0"
                  needs={{ seo: ["update"] }}
                  disabled={toggle.isPending}
                  onClick={() => toggle.mutate(keyword)}
                >
                  {keyword.tracked ? "stop tracking" : "track it"}
                </MenuItem>
                {/* Its history goes with it; stop tracking is the other one,
                    and the question is what puts the two side by side. */}
                <ConfirmButton
                  needs={{ seo: ["delete"] }}
                  danger
                  className="link-danger ml-3 text-xs"
                  title={`Remove "${keyword.keyword}"?`}
                  message="Every position ever recorded for it goes too, so the movement and the chart start again from nothing if it is added back. Stop tracking leaves the history where it is and simply stops checking."
                  confirmLabel="Remove it"
                  /* Fifteen keywords on this screen, fifteen controls called
                     "remove", and read aloud they are the same control fifteen
                     times. The visible word stays first so somebody driving by
                     voice can say what they can see. */
                  label={`remove ${keyword.keyword}`}
                  disabled={remove.isPending}
                  onConfirm={() => remove.mutate(keyword.id)}
                >
                  remove
                </ConfirmButton>
              </td>
            </Row>
          ))}
        </Table>
      )}
      {paginated ? <Pagination state={state} total={total} /> : null}
      <p className="text-xs" style={muted}>
        Every check is paid for, so a keyword on “every day” costs about seven
        times one on “every week”. Watch the handful that move; glance at the
        rest monthly.
      </p>
      <Estimates />
      {toggle.error ? <ErrorNote error={toggle.error} /> : null}
      {retag.error ? <ErrorNote error={retag.error} /> : null}
      {recadence.error ? <ErrorNote error={recadence.error} /> : null}
      {remove.error ? <ErrorNote error={remove.error} /> : null}
    </div>
  );
}

/**
 * Every tracked keyword's line, on one small chart.
 *
 * Drawn as an SVG rather than with a charting library: this is a polyline, and
 * a dependency that ships a hundred kilobytes into a customer's browser to
 * draw one is a dependency somebody has to keep patched for ever.
 *
 * The y axis is upside down on purpose — position 1 is the top of the chart,
 * because that is where being first belongs.
 */
function History({
  rankings,
}: {
  rankings: {
    keywordId: string;
    keyword: string;
    checkedAt: string;
    position: number | null;
  }[];
}) {
  const byKeyword = new Map<
    string,
    { keyword: string; points: { at: number; position: number }[] }
  >();
  for (const row of rankings) {
    if (row.position === null) continue;
    const found = byKeyword.get(row.keywordId);
    const point = {
      at: new Date(row.checkedAt).getTime(),
      position: row.position,
    };
    if (found) found.points.push(point);
    else
      byKeyword.set(row.keywordId, { keyword: row.keyword, points: [point] });
  }

  const all = [...byKeyword.values()].filter((line) => line.points.length > 1);
  if (all.length === 0) {
    return (
      <p className="text-sm" style={muted}>
        One check so far. A line needs two.
      </p>
    );
  }

  const times = rankings.map((row) => new Date(row.checkedAt).getTime());
  const from = Math.min(...times);
  const to = Math.max(...times);
  const worst = Math.max(
    ...all.flatMap((line) => line.points.map((point) => point.position)),
    10,
  );

  const x = (at: number) =>
    to === from ? 0 : ((at - from) / (to - from)) * 100;
  // Position 1 at the top: the number is smallest where the site is doing best.
  const y = (position: number) => ((position - 1) / worst) * 100;

  return (
    <div className="flex flex-col gap-(--gap-tight)">
      <svg
        viewBox="0 0 100 100"
        preserveAspectRatio="none"
        className="h-40 w-full"
        role="img"
        aria-label="Keyword positions over the last ninety days"
      >
        {all.slice(0, 20).map((line, index) => (
          <polyline
            key={line.keyword}
            fill="none"
            stroke="var(--color-brand-500)"
            strokeWidth="0.6"
            opacity={0.3 + (0.7 * (index + 1)) / Math.min(all.length, 20)}
            points={line.points
              .sort((a, b) => a.at - b.at)
              .map((point) => `${x(point.at)},${y(point.position)}`)
              .join(" ")}
          />
        ))}
      </svg>
      <p className="text-xs" style={muted}>
        {all.length} {all.length === 1 ? "keyword" : "keywords"}, best at the
        top. Positions worse than {worst} are off the chart.
      </p>
    </div>
  );
}

interface Audit {
  id: string;
  startedAt: string;
  finishedAt: string | null;
  crawledPages: number;
  errors: number;
  warnings: number;
  notices: number;
  lastError: string | null;
}

/**
 * How much of the site one crawl reads.
 *
 * Buried as a bare `200` in the request body, which made it invisible to the
 * person paying for it — a crawl is charged by the page. Named here so the
 * question asked before the money goes can say the same number the request
 * sends.
 */
const PAGES = 200;

/** What is wrong with the site, grouped by problem rather than by page. */
function SiteAudit() {
  const qc = useQueryClient();
  const { list, chosen, setProjectId, blocked } = useProjects();
  const [openId, setOpenId] = useState<string | null>(null);

  const audits = useQuery({
    queryKey: ["seo-audits", chosen?.id],
    enabled: Boolean(chosen),
    queryFn: () =>
      api<{ audits: Audit[] }>(`/api/seo/audits?projectId=${chosen?.id ?? ""}`),
    // A crawl finishes in the background; without this the page says
    // "running" until somebody reloads it.
    refetchInterval: 30_000,
  });

  const detail = useQuery({
    queryKey: ["seo-audit", openId],
    enabled: Boolean(openId),
    queryFn: () =>
      api<{
        issues: { code: string; severity: string; pages: string[] }[];
      }>(`/api/seo/audits/${openId}`),
  });

  const start = useMutation({
    mutationFn: () =>
      api<{ cost: string }>("/api/seo/audits", {
        method: "POST",
        body: JSON.stringify({ projectId: chosen?.id, maxPages: PAGES }),
      }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["seo-audits"] }),
  });
  const typical = useTypicalCost();

  if (blocked) return blocked;
  // `blocked` has already covered this; the compiler cannot see that, and a
  // non-null assertion would be a claim where a check costs one line.
  if (!chosen) return <NoSiteYet />;

  return (
    <Page>
      <Toolbar className="justify-between">
        <ProjectPicker list={list} chosen={chosen} onChange={setProjectId} />
        <ConfirmButton
          needs={{ seo: ["create"] }}
          variant="primary"
          title={`Crawl ${chosen.domain}?`}
          message={spendMessage(
            `Up to ${PAGES} pages read the way a search engine reads them, charged by the page — once to start the crawl and again when its results are collected. It runs in the background and takes a few minutes.`,
            typical("audit"),
          )}
          confirmLabel="Crawl it"
          disabled={start.isPending}
          onConfirm={() => start.mutate()}
        >
          {start.isPending ? "Starting…" : "Crawl the site"}
        </ConfirmButton>
      </Toolbar>
      {/* Not the shared `Spent` line: a crawl is billed twice, and reporting
          the starting fee as though it were the whole of it would understate
          what this button costs. */}
      {start.data ? (
        <p className="text-xs" style={muted}>
          Starting it cost {start.data.cost}. Collecting the results costs again
          when the crawl finishes; both land on Source and spend.
        </p>
      ) : null}
      {start.error ? <ErrorNote error={start.error} /> : null}

      {(audits.data?.audits ?? []).length === 0 ? (
        <Empty title="Not crawled yet">
          A crawl reads the site the way a search engine does and lists what
          would stop a page ranking. A few hundred pages takes a few minutes.
        </Empty>
      ) : (
        <Table
          headers={[
            "Started",
            { label: "Pages", money: true },
            { label: "Errors", money: true },
            { label: "Warnings", money: true },
            // Counted by the crawl, stored on the row, and shown nowhere —
            // so a third of what each crawl found was paid for and thrown
            // away before anybody could read it.
            { label: "Notices", money: true },
            "",
          ]}
        >
          {(audits.data?.audits ?? []).map((audit) => (
            <Row key={audit.id}>
              <td className="py-2">
                {formatDate(audit.startedAt)}
                {audit.finishedAt ? null : (
                  <span className="ml-2 text-xs" style={muted}>
                    still running
                  </span>
                )}
                {audit.lastError ? (
                  <div className="text-xs" style={muted}>
                    {audit.lastError}
                  </div>
                ) : null}
              </td>
              <td className="money">{audit.crawledPages}</td>
              <td className="money">{audit.errors}</td>
              <td className="money">{audit.warnings}</td>
              <td className="money">{audit.notices}</td>
              <td>
                <button
                  type="button"
                  className="link-muted text-xs"
                  onClick={() =>
                    setOpenId(audit.id === openId ? null : audit.id)
                  }
                >
                  {audit.id === openId ? "hide" : "what it found"}
                </button>
              </td>
            </Row>
          ))}
        </Table>
      )}

      {openId && detail.data ? (
        <Card>
          <SectionHeading level={3}>What it found</SectionHeading>
          {/**
           * Grouped by problem, and now openable to the pages themselves.
           *
           * "Forty pages have no description" is one thing to fix rather than
           * forty rows to scroll past — that part was right. What was wrong is
           * that the forty addresses came down the wire on every open and the
           * screen counted them and dropped them, so the one thing a person
           * needs in order to act on the line was the one thing the crawl they
           * paid for could not tell them.
           */}
          <ul className="flex flex-col gap-(--gap-tight) text-sm">
            {detail.data.issues.map((issue) => (
              <li key={issue.code}>
                <details>
                  <summary className="flex cursor-pointer justify-between gap-(--gap-toolbar)">
                    <span>
                      {READABLE[issue.code] ?? issue.code}{" "}
                      <span style={muted}>({issue.severity})</span>
                    </span>
                    <span style={muted}>
                      {issue.pages.length}{" "}
                      {issue.pages.length === 1 ? "page" : "pages"}
                    </span>
                  </summary>
                  <ul className="mt-1 mb-2 flex flex-col gap-0.5 pl-4 text-xs">
                    {/* A hundred addresses is a page nobody reads and a list
                        that stops the browser; the rest are in the crawl and
                        the count above says how many there are. */}
                    {issue.pages.slice(0, 100).map((url) => (
                      <li key={url}>
                        <a
                          href={url}
                          target="_blank"
                          rel="noreferrer noopener"
                          className="link-muted break-all"
                        >
                          {url}
                        </a>
                      </li>
                    ))}
                    {issue.pages.length > 100 ? (
                      <li style={muted}>and {issue.pages.length - 100} more</li>
                    ) : null}
                  </ul>
                </details>
              </li>
            ))}
          </ul>
        </Card>
      ) : null}
      {audits.error ? <ErrorNote error={audits.error} /> : null}
    </Page>
  );
}

/** The provider's check names, as a person would say them. */
const READABLE: Record<string, string> = {
  no_title: "No title",
  no_description: "No description",
  duplicate_title_tag: "The same title on more than one page",
  duplicate_meta_tags: "The same description on more than one page",
  no_h1_tag: "No main heading",
  is_broken: "Broken link",
  is_4xx_code: "Page not found",
  is_5xx_code: "The server returned an error",
  redirect_chain: "Redirects through more than one address",
  canonical_to_broken: "Points at a page that does not exist",
  no_image_alt: "Images with no description",
  low_content_rate: "Very little text",
  large_page_size: "Very large page",
  high_loading_time: "Slow to load",
  https_to_http_links: "Links to an insecure address",
  is_orphan_page: "Nothing links to this page",
  title_too_long: "Title too long to show in full",
  title_too_short: "Title very short",
};

/** Who links to the site, and whether the machines mention it. */
function Visibility() {
  const qc = useQueryClient();
  const { list, chosen, setProjectId, blocked } = useProjects();
  const [prompt, setPrompt] = useState("");
  const [brand, setBrand] = useState("");
  const [models, setModels] = useState(["gpt-4o-mini"]);
  const [linkDepth, setLinkDepth] = useState(100);
  /** Whose links to check. Empty is this site's, which is the usual answer. */
  const [linksFor, setLinksFor] = useState("");
  const typical = useTypicalCost();

  const backlinks = useQuery({
    queryKey: ["seo-backlinks", chosen?.id],
    enabled: Boolean(chosen),
    queryFn: () =>
      api<{
        history: {
          id: string;
          takenAt: string;
          backlinks: number;
          referringDomains: number;
          domainRank: number | null;
          followedShareBp: number | null;
        }[];
      }>(`/api/seo/backlinks?projectId=${chosen?.id ?? ""}`),
  });

  const prompts = useQuery({
    queryKey: ["seo-ai", chosen?.id],
    enabled: Boolean(chosen),
    queryFn: () =>
      api<{
        prompts: {
          id: string;
          prompt: string;
          brand: string | null;
          /**
           * Every answer ever bought for this question, newest first — one
           * per model per check. The screen read `mentions[0]` and called it
           * the answer, so asking two models showed one of them and asking
           * the same question next month hid what it said last month.
           */
          mentions: {
            id: string;
            model: string;
            mentioned: boolean;
            position: number | null;
            citations: string[] | null;
            answer: string | null;
            checkedAt: string;
          }[];
        }[];
      }>(`/api/seo/ai-prompts?projectId=${chosen?.id ?? ""}`),
  });

  const refresh = () => {
    qc.invalidateQueries({ queryKey: ["seo-backlinks"] });
    qc.invalidateQueries({ queryKey: ["seo-ai"] });
  };

  /**
   * The links themselves, not only how many of them there are.
   *
   * The reply has always carried every link it was asked for — who links,
   * what the anchor says, whether it is followed, when it first appeared and
   * how strong the linking domain is. The screen read three integers out of
   * it and dropped the rest, which made "the top 1000" a choice between
   * three prices for the same three numbers.
   */
  const checkLinks = useMutation({
    mutationFn: () =>
      api<{
        // Whose links these are, and whether they went into this site's own
        // history. A rival's profile is answered and not filed.
        domain: string;
        recorded: boolean;
        summary: {
          backlinks: number;
          referringDomains: number;
          domainRank: number | null;
          followedShare: number | null;
        };
        links: {
          fromUrl: string;
          toUrl: string;
          anchor: string | null;
          followed: boolean;
          firstSeen: string | null;
          domainRank: number | null;
        }[];
        // Last, and deliberately: `spending-ui.test.ts` looks for it in the
        // few hundred characters before the path, which is how it catches a
        // sixth paying button that forgets to read one.
        cost: string;
      }>("/api/seo/backlinks/check", {
        method: "POST",
        body: JSON.stringify({
          projectId: chosen?.id,
          limit: linkDepth,
          domain: linksFor.trim() || undefined,
        }),
      }),
    onSuccess: refresh,
  });

  const addPrompt = useMutation({
    mutationFn: () =>
      api("/api/seo/ai-prompts", {
        method: "POST",
        // Blank means the site's own name, which is what the route does with
        // it — a business trading as "Acme" from acme-tools.co.uk needs to say
        // which of the two an assistant would actually mention.
        body: JSON.stringify({
          projectId: chosen?.id,
          prompt,
          brand: brand.trim() || undefined,
        }),
      }),
    onSuccess: () => {
      setPrompt("");
      refresh();
    },
  });

  const checkAi = useMutation({
    mutationFn: () =>
      api<{ cost: string }>("/api/seo/ai-prompts/check", {
        method: "POST",
        body: JSON.stringify({ projectId: chosen?.id, models }),
      }),
    onSuccess: refresh,
  });

  if (blocked) return blocked;
  // `blocked` has already covered this; the compiler cannot see that, and a
  // non-null assertion would be a claim where a check costs one line.
  if (!chosen) return <NoSiteYet />;
  const history = backlinks.data?.history ?? [];
  const latest = history[0];
  // The check before this one, so a figure can say which way it is going.
  // The route has always returned up to a hundred and twenty of these and
  // the screen read exactly one.
  const before = history[1];
  const move = (now: number, then: number | undefined) =>
    then === undefined || now === then ? null : now - then;

  // Every watched question, asked of every chosen model: the product is what
  // the bill is, and it is the number the confirmation below leads with.
  const watched = (prompts.data?.prompts ?? []).length;
  const asking = watched * models.length;

  return (
    <Page>
      <ProjectPicker list={list} chosen={chosen} onChange={setProjectId} />

      <Card className="flex flex-col gap-(--gap-stack)">
        <SectionHeading
          level={3}
          trailing={
            <Toolbar>
              {/* How many to fetch, which is what the call costs. A hundred
                  answers "is this improving"; a thousand is for the afternoon
                  somebody actually goes through them. */}
              {/* Both only shape a paid lookup on `seo:["create"]`; they
                  were typeable for a reader. */}
              <Input
                needs={{ seo: ["create"] }}
                className="w-56"
                aria-label="Whose links to check"
                placeholder={chosen.domain}
                value={linksFor}
                onChange={(e) => setLinksFor(e.target.value)}
              />
              <Select
                needs={{ seo: ["create"] }}
                value={String(linkDepth)}
                aria-label="How many links to fetch"
                onChange={(e) => setLinkDepth(Number(e.target.value))}
              >
                <option value="100">the top 100</option>
                <option value="500">the top 500</option>
                <option value="1000">the top 1000</option>
              </Select>
              <ConfirmButton
                needs={{ seo: ["create"] }}
                variant="secondary"
                title={`Check who links to ${linksFor.trim() || chosen.domain}?`}
                message={spendMessage(
                  `One backlink lookup, the top ${linkDepth} links. A deeper one costs more.${
                    linksFor.trim() && linksFor.trim() !== chosen.domain
                      ? " Somebody else's profile is answered but not kept: the trend below is this site's own."
                      : ""
                  }`,
                  typical("backlinks"),
                )}
                confirmLabel="Check now"
                disabled={checkLinks.isPending}
                onConfirm={() => checkLinks.mutate()}
              >
                {checkLinks.isPending ? "Looking…" : "Check now"}
              </ConfirmButton>
            </Toolbar>
          }
        >
          Who links to this site
        </SectionHeading>
        {/* Any address, not only this one — sizing up a rival's links is the
            same question asked about them. */}
        <p className="text-sm" style={muted}>
          Leave the box alone for {chosen.domain}, or type a rival's address.
          Only this site's own checks are kept as the trend below.
        </p>
        {latest ? (
          <>
            <div className="grid gap-(--gap-stack) sm:grid-cols-3">
              <Figure
                label="Links"
                value={String(latest.backlinks)}
                since={move(latest.backlinks, before?.backlinks)}
              />
              <Figure
                label="Sites"
                value={String(latest.referringDomains)}
                since={move(latest.referringDomains, before?.referringDomains)}
              />
              <Figure
                label="Authority"
                value={
                  latest.domainRank === null ? "—" : String(latest.domainRank)
                }
              />
            </div>
            <p className="text-xs" style={muted}>
              As of {formatDate(latest.takenAt)}.
              {before ? ` Last checked ${formatDate(before.takenAt)}.` : ""}
            </p>
            {/* A hundred and twenty checks have always come down the wire and
                the screen read the first one. A link profile is a direction,
                and one number cannot show a direction. */}
            {history.length > 1 ? (
              <details>
                <summary className="cursor-pointer text-sm" style={muted}>
                  {/* The route sends the newest 120 and keeps every one, so
                      "every check" stopped being true at the 121st. */}
                  The last {history.length} checks
                </summary>
                <Table
                  headers={[
                    "Checked",
                    { label: "Links", money: true },
                    { label: "Sites", money: true },
                    { label: "Authority", money: true },
                    { label: "Followed", money: true },
                  ]}
                >
                  {history.map((row) => (
                    <Row key={row.id}>
                      <td className="py-2">{formatDate(row.takenAt)}</td>
                      <td className="money">{row.backlinks}</td>
                      <td className="money">{row.referringDomains}</td>
                      <td className="money">{row.domainRank ?? "—"}</td>
                      <td className="money">
                        {row.followedShareBp === null
                          ? "—"
                          : `${(row.followedShareBp / 100).toFixed(1)}%`}
                      </td>
                    </Row>
                  ))}
                </Table>
              </details>
            ) : null}
          </>
        ) : (
          <p className="text-sm" style={muted}>
            Not checked yet. Looking costs a few pennies; reading what was found
            is free.
          </p>
        )}
        {checkLinks.data ? <Spent cost={checkLinks.data.cost} /> : null}
        {/**
         * What the money actually bought, on the screen that bought it.
         *
         * Snapshots are all that is kept — forty thousand links a week would
         * be forty thousand rows a week — so this is the one moment the
         * individual links exist to be read. Dropping them made "the top
         * 1000" three prices for the same three integers.
         */}
        {checkLinks.data?.links?.length ? (
          <details open>
            <summary className="cursor-pointer text-sm" style={muted}>
              The {checkLinks.data.links.length} links this check returned for{" "}
              {checkLinks.data.domain}
              {checkLinks.data.recorded ? "" : " — answered, not kept"}
            </summary>
            <Table
              headers={[
                "Who links to it",
                "What the link says",
                "Passes authority",
                { label: "Their authority", money: true },
                "First seen",
              ]}
            >
              {checkLinks.data.links.map((link) => (
                <Row key={`${link.fromUrl}-${link.toUrl}`}>
                  <td className="py-2">
                    <a
                      href={link.fromUrl}
                      target="_blank"
                      rel="noreferrer noopener"
                      className="link-muted break-all text-xs"
                    >
                      {link.fromUrl}
                    </a>
                    <div className="break-all text-xs" style={muted}>
                      → {link.toUrl}
                    </div>
                  </td>
                  <td className="text-xs">{link.anchor || "—"}</td>
                  {/* Most of what a link is worth. A nofollow from a national
                      newspaper and a followed one from a directory are not
                      the same thing and were the same row. */}
                  <td className="text-xs" style={link.followed ? {} : muted}>
                    {link.followed ? "yes" : "no"}
                  </td>
                  <td className="money">{link.domainRank ?? "—"}</td>
                  <td className="text-xs" style={muted}>
                    {link.firstSeen ? formatDate(link.firstSeen) : "—"}
                  </td>
                </Row>
              ))}
            </Table>
            <p className="mt-1 text-xs" style={muted}>
              Only the totals are kept. These are the links as the provider
              returned them just now; check again to see them again.
            </p>
          </details>
        ) : null}
        {checkLinks.error ? <ErrorNote error={checkLinks.error} /> : null}
        <Estimates />
      </Card>

      <Card className="flex flex-col gap-(--gap-stack)">
        <div>
          <SectionHeading level={3}>
            Whether the machines mention you
          </SectionHeading>
          <p className="text-sm" style={muted}>
            Somebody who asks an assistant for a plumber never sees a results
            page. Add the questions your customers would ask.
          </p>
          {/*
            Said plainly, because it is the whole of the transparency
            obligation this feature carries under the EU AI Act — and because
            somebody reading "you were not mentioned" deserves to know it is
            one model's answer on one day rather than a measurement.
          */}
          <p className="text-sm" style={muted}>
            These answers come from asking an AI model the question, and are
            that model's own words. It is not a measurement: ask again tomorrow
            and it may answer differently, and a different model will answer
            differently again.
          </p>
        </div>
        {/* The question, the name and the model choice were typeable for a
            reader; watching and asking both post on `seo:["create"]`. */}
        <Writable needs={{ seo: ["create"] }}>
          <Toolbar>
            <Field label="A question somebody would ask">
              <Input
                className="w-96"
                value={prompt}
                placeholder="who is the best emergency plumber in Leeds?"
                onChange={(e) => setPrompt(e.target.value)}
              />
            </Field>
            <Field
              label="The name to look for"
              hint="Blank uses the site's name."
            >
              <Input
                value={brand}
                placeholder={chosen.name}
                onChange={(e) => setBrand(e.target.value)}
              />
            </Field>
            <Button
              needs={{ seo: ["create"] }}
              disabled={addPrompt.isPending || !prompt.trim()}
              onClick={() => addPrompt.mutate()}
            >
              Watch it
            </Button>
            {(prompts.data?.prompts ?? []).length > 0 ? (
              <>
                {/* Every model asked multiplies the bill, so this is a choice
                  rather than a setting. The cheap one is the default. */}
                <Select
                  value={models.join(",")}
                  aria-label="Which assistants to ask"
                  onChange={(e) => setModels(e.target.value.split(","))}
                >
                  <option value="gpt-4o-mini">the cheaper model</option>
                  <option value="gpt-4o">the better model</option>
                  <option value="gpt-4o-mini,gpt-4o">both</option>
                </Select>
                {/*
                 * The one button on this platform that buys twenty of the
                 * dearest thing it sells, on one press.
                 *
                 * Every watched question is asked of every chosen model, so the
                 * bill is the product of two numbers the screen knows and the
                 * person pressing it has not multiplied. It went straight
                 * through on one click, with the server's cap of twenty
                 * combinations as the only thing standing between a business
                 * and a surprise. The arithmetic is done here now, and it is
                 * asked before it is spent.
                 */}
                <ConfirmButton
                  needs={{ seo: ["create"] }}
                  variant="secondary"
                  title={`Ask ${asking === 1 ? "one question" : `${asking} questions`}?`}
                  /*
                   * What it costs is what the provider charged, not a figure
                   * from here.
                   *
                   * This said "roughly a dollar each" and "about $N in total",
                   * as confidently as if it had been measured — and the price
                   * list on the marketing site says seven cents for the same
                   * call. One of those was going to be wrong in front of a
                   * customer and neither had a source. What this instance has
                   * actually been charged is a fact, and `typical` is it; where
                   * there is none yet, saying the cost varies by model is the
                   * honest answer and a number is not. Found 2026-09-28.
                   */
                  message={spendMessage(
                    `${watched} ${watched === 1 ? "question" : "questions"} × ${models.length} ${models.length === 1 ? "model" : "models"} — ${asking} ${asking === 1 ? "answer" : "answers"}. This is the most expensive thing the module buys, and what one answer costs depends on the model.`,
                    typical("ai"),
                  )}
                  confirmLabel={`Ask for ${asking} ${asking === 1 ? "answer" : "answers"}`}
                  disabled={checkAi.isPending}
                  onConfirm={() => checkAi.mutate()}
                >
                  {checkAi.isPending ? "Asking…" : "Ask now"}
                </ConfirmButton>
              </>
            ) : null}
          </Toolbar>
        </Writable>
        {/**
         * The one expensive call, said before it is made rather than after.
         *
         * Orders of magnitude above a rank check, which is the thing worth
         * saying; how many is the provider's business and varies by model,
         * and this screen reports what was actually charged once it knows.
         */}
        <p className="text-xs" style={muted}>
          Asking an AI model is the most expensive call this module makes, by a
          wide margin — everything else here is pennies. What one answer costs
          depends on the model; the figure comes back with it and this month's
          average is on the Spending screen.
        </p>
        {checkAi.data ? <Spent cost={checkAi.data.cost} /> : null}
        {addPrompt.error ? <ErrorNote error={addPrompt.error} /> : null}
        {checkAi.error ? <ErrorNote error={checkAi.error} /> : null}

        {/**
         * One line per model, and the answer itself underneath.
         *
         * "Are we mentioned" has a different answer for every model — that is
         * why the rows are kept per model — and the screen showed the newest
         * one of them as though it were the answer. A business that paid for
         * two models saw one, with nothing saying which, and the paragraph it
         * was all decided from was never shown at all.
         */}
        {(prompts.data?.prompts ?? []).map((row) => (
          <div
            key={row.id}
            className="border-line border-t pt-(--gap-toolbar) text-sm"
          >
            <div className="flex flex-wrap justify-between gap-(--gap-toolbar)">
              <span>{row.prompt}</span>
              <span style={muted}>looking for {row.brand || chosen.name}</span>
            </div>
            {row.mentions.length === 0 ? (
              <p className="mt-1 text-xs" style={muted}>
                Not asked yet.
              </p>
            ) : (
              <div className="mt-1 flex flex-col gap-(--gap-tight)">
                {latestPerModel(row.mentions).map((answer) => (
                  <details key={answer.id}>
                    <summary className="flex cursor-pointer flex-wrap justify-between gap-(--gap-toolbar) text-xs">
                      <span>
                        <span style={muted}>{answer.model}</span>{" "}
                        {answer.mentioned
                          ? "mentioned you"
                          : "did not mention you"}
                      </span>
                      <span style={muted}>{formatDate(answer.checkedAt)}</span>
                    </summary>
                    {answer.answer ? (
                      <p
                        className="mt-1 whitespace-pre-wrap text-xs"
                        style={muted}
                      >
                        {answer.answer}
                      </p>
                    ) : (
                      <p className="mt-1 text-xs" style={muted}>
                        The model returned no text.
                      </p>
                    )}
                    {answer.citations?.length ? (
                      <ul className="mt-1 flex flex-col gap-0.5 pl-4 text-xs">
                        {answer.citations.map((url) => (
                          <li key={url}>
                            <a
                              href={url}
                              target="_blank"
                              rel="noreferrer noopener"
                              className="link-muted break-all"
                            >
                              {url}
                            </a>
                          </li>
                        ))}
                      </ul>
                    ) : null}
                  </details>
                ))}
              </div>
            )}
          </div>
        ))}
      </Card>
    </Page>
  );
}

/**
 * The newest answer from each model, out of every answer ever bought.
 *
 * The route returns them newest first and all of them together, because the
 * history is worth keeping — what an assistant said about a business in March
 * is a fact about March. What a person opening the screen wants is where each
 * model stands now.
 */
function latestPerModel<T extends { model: string }>(mentions: T[]): T[] {
  const newest = new Map<string, T>();
  for (const mention of mentions) {
    if (!newest.has(mention.model)) newest.set(mention.model, mention);
  }
  return [...newest.values()];
}

/** The shared figure, on a card — the platform's dashboard tile. */
function Figure({
  label,
  value,
  since,
}: {
  label: string;
  value: string;
  /** Movement since the previous check, where there is a previous check. */
  since?: number | null;
}) {
  return (
    <Card>
      <StatFigure
        label={label}
        value={value}
        hint={
          since
            ? `${since > 0 ? "+" : ""}${since} since the check before`
            : undefined
        }
      />
    </Card>
  );
}

/**
 * Where the data comes from, and what it has cost.
 *
 * The second half is the one every SEO tool ducks. A business that cannot see
 * what a tool is spending on its behalf stops trusting it, and the answer
 * "rank tracking is ninety per cent of this" is one they can act on.
 */
/**
 * What this business has left to spend, which is not one number.
 *
 * There are two pots. The monthly allowance that comes with the module
 * resets; a top-up does not. The screen used to print the top-up alone and
 * label it "Balance", so somebody on their first day — full allowance, no
 * top-up — read `$0.00` and reasonably concluded the module could not do
 * anything. Both are shown now, the allowance first because it is the one
 * almost everybody is spending.
 */
function CloudBalance({
  balance,
}: {
  balance: {
    balanceMicros: number;
    spentThisMonthMicros: number;
    includedMicros: number;
  };
}) {
  const money = (micros: number) => `$${(micros / 1_000_000).toFixed(2)}`;
  // Spending can overrun the allowance by the cost of the call in flight, so
  // this floors at nothing rather than printing a negative amount left.
  const leftThisMonth = Math.max(
    0,
    balance.includedMicros - balance.spentThisMonthMicros,
  );

  return (
    <div className="text-sm" style={muted}>
      <p>
        {money(leftThisMonth)} left of the {money(balance.includedMicros)}{" "}
        included this month.
      </p>
      {balance.balanceMicros > 0 ? (
        <p>{money(balance.balanceMicros)} of top-up on top of that.</p>
      ) : null}
    </div>
  );
}

function Settings() {
  const qc = useQueryClient();
  const [account, setAccount] = useState({ login: "", password: "" });

  const settings = useQuery({
    queryKey: ["seo-settings"],
    queryFn: () =>
      api<{
        source: string;
        hasOwnAccount: boolean;
        ownAccountLogin: string | null;
        /** When those details were last proved against the provider. */
        verifiedAt: string | null;
        defaultLocation: string;
        defaultLanguage: string;
        monthlyCapMicros: number;
        hasAgentKey: boolean;
        agentKeyIssuedAt: string | null;
        agentMaySpend: boolean;
        spentThisMonth: string;
        byOperation: { operation: string; costMicros: number; calls: number }[];
        /*
         * All three figures, because one of them alone is a wrong number.
         *
         * The screen read `balanceMicros` — the top-up balance — and called
         * it "Balance". A business on the monthly allowance and no top-up has
         * a top-up balance of nothing, so the screen told a customer holding
         * their full allowance that they had $0.00 and could do nothing. The
         * server has always sent all three.
         */
        cloudBalance: {
          balanceMicros: number;
          spentThisMonthMicros: number;
          includedMicros: number;
        } | null;
        /**
         * The same three facts for a business on its own account: what is in
         * it, and whether the two subscriptions half this module needs are
         * bought. Null when the provider could not be reached, which is not a
         * reason for this screen to fail.
         */
        ownAccount: {
          balanceMicros: number;
          balance: string;
          missing: string[];
        } | null;
      }>("/api/seo/settings"),
  });

  const refresh = () => qc.invalidateQueries({ queryKey: ["seo-settings"] });

  const save = useMutation({
    mutationFn: (patch: Record<string, unknown>) =>
      api("/api/seo/settings", {
        method: "PUT",
        body: JSON.stringify(patch),
      }),
    onSuccess: refresh,
  });

  const connect = useMutation({
    mutationFn: () =>
      api("/api/seo/settings/account", {
        method: "PUT",
        body: JSON.stringify(account),
      }),
    onSuccess: () => {
      setAccount({ login: "", password: "" });
      refresh();
    },
  });

  const disconnect = useMutation({
    mutationFn: () => api("/api/seo/settings/account", { method: "DELETE" }),
    onSuccess: refresh,
  });

  if (settings.isLoading) return <Loading />;
  if (settings.error) return <ErrorNote error={settings.error} />;
  const data = settings.data;
  if (!data) return null;

  return (
    <Page width="prose">
      <Card className="flex flex-col gap-(--gap-stack)">
        <div>
          <SectionHeading level={3}>Where the data comes from</SectionHeading>
          <p className="text-sm" style={muted}>
            Search data is bought from an outside provider — nobody self-hosts a
            search index. Either we buy it for you and it appears on your
            Sentrello bill, or you use your own account and pay them directly.
          </p>
        </div>
        <Field label="Source">
          <Select
            needs={{ seo: ["update"] }}
            value={data.source}
            onChange={(e) => save.mutate({ source: e.target.value })}
          >
            <option value="cloud">Sentrello SEO Cloud</option>
            <option value="own" disabled={!data.hasOwnAccount}>
              our own provider account
            </option>
          </Select>
        </Field>

        {data.source === "cloud" && data.cloudBalance ? (
          <CloudBalance balance={data.cloudBalance} />
        ) : null}

        {data.ownAccount ? (
          <div className="text-sm" style={muted}>
            <p>{data.ownAccount.balance} left in your provider account.</p>
            {data.ownAccount.missing.length ? (
              /* Valid credentials and an unusable half of the module is the
                 failure this catches — those two are sold as subscriptions,
                 and without them the nightly job is where you find out. */
              <p>
                Your account has no {data.ownAccount.missing.join(" and no ")}{" "}
                subscription, so{" "}
                {data.ownAccount.missing.length > 1 ? "those" : "that"} part of
                this module cannot fetch anything. Add it with the provider and
                it starts working.
              </p>
            ) : null}
          </div>
        ) : null}

        {data.hasOwnAccount ? (
          <p className="text-sm" style={muted}>
            {/* And when it was last proved to work. The route has always
                sent the date and the screen never drew it, so "connected"
                could as easily mean "connected in March and broken since
                April" — which is exactly the failure the check exists to
                prevent. */}
            Your own account is connected as {data.ownAccountLogin}
            {data.verifiedAt
              ? `, checked against the provider on ${formatDate(data.verifiedAt)}`
              : ""}
            .{" "}
            <MenuItem
              className="link w-auto p-0"
              needs={{ seo: ["update"] }}
              disabled={disconnect.isPending}
              onClick={() => disconnect.mutate()}
            >
              remove it
            </MenuItem>
          </p>
        ) : (
          /* A login and password were typeable for a reader; connecting is
             a put on `seo:["update"]`. */
          <Writable needs={{ seo: ["update"] }}>
            <Toolbar>
              <Field label="Provider login">
                <Input
                  value={account.login}
                  onChange={(e) =>
                    setAccount({ ...account, login: e.target.value })
                  }
                />
              </Field>
              <Field
                label="Password"
                hint="Checked against the provider before it is saved."
              >
                <Input
                  type="password"
                  value={account.password}
                  onChange={(e) =>
                    setAccount({ ...account, password: e.target.value })
                  }
                />
              </Field>
              <Button
                needs={{ seo: ["update"] }}
                disabled={connect.isPending || !account.login.trim()}
                onClick={() => connect.mutate()}
              >
                {connect.isPending ? "Checking…" : "Connect it"}
              </Button>
            </Toolbar>
          </Writable>
        )}
        {connect.error ? <ErrorNote error={connect.error} /> : null}
        {disconnect.error ? <ErrorNote error={disconnect.error} /> : null}
        {save.error ? <ErrorNote error={save.error} /> : null}
      </Card>

      <Card className="flex flex-col gap-(--gap-stack)">
        <SectionHeading
          level={3}
          trailing={<span className="text-xl">{data.spentThisMonth}</span>}
        >
          What it has cost this month
        </SectionHeading>

        {data.byOperation.length === 0 ? (
          <p className="text-sm" style={muted}>
            Nothing yet this month.
          </p>
        ) : (
          <Table
            headers={[
              "What",
              { label: "Times", money: true },
              { label: "Cost", money: true },
            ]}
          >
            {data.byOperation.map((row) => (
              <Row key={row.operation}>
                <td className="py-2">
                  {SPEND[row.operation] ?? row.operation}
                </td>
                <td className="money">{row.calls}</td>
                <td className="money">
                  {`$${(row.costMicros / 1_000_000).toFixed(2)}`}
                </td>
              </Row>
            ))}
          </Table>
        )}

        <details>
          <summary className="cursor-pointer text-sm" style={muted}>
            Every call, line by line
          </summary>
          <UsageList />
        </details>

        {/*
          Where and in what language every lookup is measured.

          A ranking is meaningless without them: the same page sits at 3 in
          London and 40 in Chicago. Both have always been read on every call
          and neither could be set, so every instance measured the United
          States in English however far that was from its customers.
        */}
        <div className="grid gap-(--gap-stack) sm:grid-cols-2">
          <Field
            label="Where to measure"
            hint="A country, or a place inside one — “United Kingdom”, “Canada”, “London,England,United Kingdom”. Spelt as the data provider spells it."
          >
            <Input
              needs={{ seo: ["update"] }}
              defaultValue={data.defaultLocation}
              onBlur={(e) => {
                const value = e.currentTarget.value.trim();
                if (value && value !== data.defaultLocation) {
                  save.mutate({ defaultLocation: value });
                }
              }}
            />
          </Field>
          <Field
            label="Language"
            hint="Two letters — en, fr, de, es. The language the search is made in, which is not always the country's."
          >
            <Input
              needs={{ seo: ["update"] }}
              defaultValue={data.defaultLanguage}
              onBlur={(e) => {
                const value = e.currentTarget.value.trim();
                if (value && value !== data.defaultLanguage) {
                  save.mutate({ defaultLanguage: value });
                }
              }}
            />
          </Field>
        </div>

        <Field
          label="Stop spending after"
          hint="Nothing means no limit. Reached, paid features refuse rather than carry on."
        >
          <Select
            value={String(data.monthlyCapMicros)}
            needs={{ seo: ["update"] }}
            onChange={(e) =>
              save.mutate({ monthlyCapMicros: Number(e.target.value) })
            }
          >
            <option value="0">no limit</option>
            {[10, 25, 50, 100, 250, 500].map((dollars) => (
              <option key={dollars} value={dollars * 1_000_000}>
                ${dollars} a month
              </option>
            ))}
          </Select>
        </Field>
      </Card>

      <AgentAccess
        hasKey={data.hasAgentKey}
        issuedAt={data.agentKeyIssuedAt}
        maySpend={data.agentMaySpend}
        onChange={refresh}
      />
    </Page>
  );
}

/**
 * Handing your own AI agent a key to this data.
 *
 * The whole feature, on one card: make a key, decide whether an agent holding
 * it may spend money, take it back. The address and the key are all anybody
 * needs to paste into an agent that speaks the protocol.
 *
 * The key is shown once and then it is gone — there is nowhere to read it
 * back from, on purpose. So the moment it exists is the only moment it can be
 * copied, and the card says so before the button is pressed rather than
 * after.
 */
function AgentAccess({
  hasKey,
  issuedAt,
  maySpend,
  onChange,
}: {
  hasKey: boolean;
  issuedAt: string | null;
  maySpend: boolean;
  onChange: () => void;
}) {
  const [fresh, setFresh] = useState<string | null>(null);

  const issue = useMutation({
    mutationFn: () =>
      api<{ agentKey: string }>("/api/seo/agent-key", {
        method: "POST",
      }),
    onSuccess: (result) => {
      setFresh(result.agentKey);
      onChange();
    },
  });

  const revoke = useMutation({
    mutationFn: () => api("/api/seo/agent-key", { method: "DELETE" }),
    onSuccess: () => {
      setFresh(null);
      onChange();
    },
  });

  const spending = useMutation({
    mutationFn: (agentMaySpend: boolean) =>
      api("/api/seo/settings", {
        method: "PUT",
        body: JSON.stringify({ agentMaySpend }),
      }),
    onSuccess: onChange,
  });

  return (
    <Card className="flex flex-col gap-(--gap-stack)">
      <div>
        <SectionHeading level={3}>Your own AI agent</SectionHeading>
        <p className="text-sm" style={muted}>
          Give an AI agent a key and it can read everything on these screens —
          your keywords and where they rank, what the last crawl found, whether
          the models mention you, and what it has all cost. Ask it for a post
          about the three keywords that slipped last week and it has the three
          keywords.
        </p>
      </div>

      <Field
        label="Address"
        hint="Paste this and the key into any agent that speaks the Model Context Protocol."
      >
        <Input readOnly value={`${location.origin}/api/seo/mcp`} />
      </Field>

      {fresh ? (
        <Field
          label="The key"
          hint="Copy it now. This is the only time it is shown — lose it and you make another."
        >
          <Input readOnly value={fresh} />
        </Field>
      ) : null}

      <Toolbar>
        <Button
          needs={{ seo: ["update"] }}
          disabled={issue.isPending}
          onClick={() => issue.mutate()}
        >
          {hasKey ? "Replace the key" : "Make a key"}
        </Button>
        {hasKey ? (
          <ConfirmButton
            needs={{ seo: ["update"] }}
            variant="secondary"
            danger
            disabled={revoke.isPending}
            title="Revoke this key?"
            message="Any agent still using it stops at its next request. Nothing else changes, and you can make another whenever you like."
            confirmLabel="Revoke it"
            onConfirm={() => revoke.mutate()}
          >
            Revoke
          </ConfirmButton>
        ) : null}
      </Toolbar>

      {hasKey ? (
        <p className="text-sm" style={muted}>
          A key has been in use since {formatDate(issuedAt)}. Replacing it stops
          the old one immediately.
        </p>
      ) : null}

      {issue.error ? <ErrorNote error={issue.error} /> : null}
      {revoke.error ? <ErrorNote error={revoke.error} /> : null}

      <Field
        label="Let an agent spend"
        hint="Reading costs nothing. Looking up new keywords or checking positions today buys data from the provider, and an agent does not stop to ask. Your monthly limit still applies."
      >
        <Select
          needs={{ seo: ["update"] }}
          value={maySpend ? "yes" : "no"}
          onChange={(e) => spending.mutate(e.target.value === "yes")}
        >
          <option value="no">reading only</option>
          <option value="yes">reading, and paid lookups</option>
        </Select>
      </Field>
      {spending.error ? <ErrorNote error={spending.error} /> : null}
    </Card>
  );
}

/**
 * The individual calls, for somebody checking a bill.
 *
 * Loaded only when opened: a business that never asks should not pay for the
 * query, and five hundred rows is not what the settings screen is for.
 */
function UsageList() {
  /**
   * An audit feed, so its filters are a date range and an operation rather
   * than a search box — "what did rank checking cost in March" is the
   * question a bill raises. No date set means the route's own thirty days.
   */
  const state = useListState({ sort: "at", order: "desc" });
  const { rows, total, paginated, isLoading, error } = listUi.useListQuery<{
    id: string;
    at: string;
    operation: string;
    costMicros: number;
    source: string;
    detail: string | null;
  }>("seo/usage", state);

  if (isLoading) return <Loading />;
  if (error) return <ErrorNote error={error} />;

  return (
    <div className="mt-2 flex flex-col gap-(--gap-stack)">
      <Toolbar>
        <Input
          type="date"
          value={state.filters.from ?? ""}
          aria-label="From this day"
          onChange={(e) =>
            state.setFilter({ from: e.target.value || undefined })
          }
        />
        <Input
          type="date"
          value={state.filters.to ?? ""}
          aria-label="Up to this day"
          onChange={(e) => state.setFilter({ to: e.target.value || undefined })}
        />
        <Select
          value={state.filters.operation ?? ""}
          className="w-44"
          aria-label="Only this kind of call"
          onChange={(e) =>
            state.setFilter({ operation: e.target.value || undefined })
          }
        >
          <option value="">Every kind of call</option>
          {Object.entries(SPEND).map(([operation, label]) => (
            <option key={operation} value={operation}>
              {label}
            </option>
          ))}
        </Select>
      </Toolbar>

      {rows.length === 0 ? (
        <p className="text-sm" style={muted}>
          {state.hasFilters
            ? "Nothing in that range."
            : "Nothing in the last thirty days."}
        </p>
      ) : (
        <Table
          headers={["When", "What", "For", { label: "Cost", money: true }]}
        >
          {rows.map((row) => (
            <Row key={row.id}>
              <td className="py-2">{formatDate(row.at)}</td>
              <td>{SPEND[row.operation] ?? row.operation}</td>
              <td className="max-w-xs truncate" style={muted}>
                {row.detail ?? "—"}
              </td>
              <td className="money">
                {`$${(row.costMicros / 1_000_000).toFixed(4)}`}
              </td>
            </Row>
          ))}
        </Table>
      )}
      {paginated ? <Pagination state={state} total={total} /> : null}
    </div>
  );
}

/** What each kind of call is, in words somebody recognises. */
const SPEND: Record<string, string> = {
  serp: "Checking positions",
  "keyword-ideas": "Keyword research",
  "domain-overview": "Looking a site up",
  competitors: "Finding competitors",
  backlinks: "Checking links",
  audit: "Crawling a site",
  ai: "Asking AI models",
};

/**
 * What an agency sends a client.
 *
 * Made once and frozen: a report is a statement about a month, and one that
 * changed when next month's rankings arrived would be a document nobody could
 * refer back to.
 */
function Reports() {
  const qc = useQueryClient();
  const { list, chosen, setProjectId, blocked } = useProjects();
  const [copied, setCopied] = useState<string | null>(null);

  const reports = useQuery({
    queryKey: ["seo-reports", chosen?.id],
    enabled: Boolean(chosen),
    queryFn: () =>
      api<{
        reports: {
          id: string;
          title: string;
          fromDate: string;
          toDate: string;
          createdAt: string;
          shared: boolean;
          shareToken: string | null;
        }[];
      }>(`/api/seo/reports?projectId=${chosen?.id ?? ""}`),
  });

  const refresh = () => qc.invalidateQueries({ queryKey: ["seo-reports"] });

  const make = useMutation({
    mutationFn: () =>
      api("/api/seo/reports", {
        method: "POST",
        body: JSON.stringify({ projectId: chosen?.id }),
      }),
    onSuccess: refresh,
  });

  const share = useMutation({
    mutationFn: (input: { id: string; shared: boolean }) =>
      api(`/api/seo/reports/${input.id}/share`, {
        method: "POST",
        body: JSON.stringify({ shared: input.shared }),
      }),
    onSuccess: refresh,
  });

  const remove = useMutation({
    mutationFn: (id: string) =>
      api(`/api/seo/reports/${id}`, { method: "DELETE" }),
    onSuccess: refresh,
  });

  if (blocked) return blocked;
  // `blocked` has already covered this; the compiler cannot see that, and a
  // non-null assertion would be a claim where a check costs one line.
  if (!chosen) return <NoSiteYet />;

  return (
    <Page>
      <Toolbar className="justify-between">
        <ProjectPicker list={list} chosen={chosen} onChange={setProjectId} />
        <Button
          needs={{ seo: ["create"] }}
          disabled={make.isPending}
          onClick={() => make.mutate()}
        >
          {make.isPending ? "Preparing…" : "Report on the last month"}
        </Button>
      </Toolbar>
      {make.error ? <ErrorNote error={make.error} /> : null}

      {(reports.data?.reports ?? []).length === 0 ? (
        <Empty title="No reports yet">
          A report freezes this month's figures into a page you can send. Your
          client opens a link — no account, nothing to install, and your name on
          it rather than ours.
        </Empty>
      ) : (
        <Table headers={["Report", "Covering", "Link", ""]}>
          {(reports.data?.reports ?? []).map((report) => {
            const link = report.shareToken
              ? `${window.location.origin}/seo-report/${report.shareToken}`
              : null;
            return (
              <Row key={report.id}>
                <td className="py-2">{report.title}</td>
                <td style={muted}>
                  {formatDate(report.fromDate)} – {formatDate(report.toDate)}
                </td>
                <td>
                  {link ? (
                    <button
                      type="button"
                      className="link-muted text-xs"
                      onClick={() => {
                        navigator.clipboard?.writeText(link);
                        setCopied(report.id);
                      }}
                    >
                      {copied === report.id ? "copied" : "copy the link"}
                    </button>
                  ) : (
                    <span style={muted}>not shared</span>
                  )}
                </td>
                <td className="space-x-3">
                  {/**
                   * Sharing is a separate act from making, because a report is
                   * written and read before it is sent — and un-sharing sets
                   * the token back to nothing, so a link that got forwarded
                   * stops working.
                   */}
                  <MenuItem
                    className="link-muted w-auto p-0 text-xs"
                    needs={{ seo: ["update"] }}
                    disabled={share.isPending}
                    onClick={() =>
                      share.mutate({ id: report.id, shared: !report.shared })
                    }
                  >
                    {report.shared ? "stop sharing" : "share it"}
                  </MenuItem>
                  {/* A report is a reading of one window of time, and that
                      window has passed — there is no making it again. */}
                  <ConfirmButton
                    needs={{ seo: ["delete"] }}
                    danger
                    className="link-danger text-xs"
                    title={`Delete "${report.title}"?`}
                    message="It covers dates that have gone by and cannot be built a second time. Anyone holding its link — a client, most likely — finds nothing there."
                    confirmLabel="Delete it"
                    label={`delete ${report.title}`}
                    disabled={remove.isPending}
                    onConfirm={() => remove.mutate(report.id)}
                  >
                    delete
                  </ConfirmButton>
                </td>
              </Row>
            );
          })}
        </Table>
      )}
      {reports.error ? <ErrorNote error={reports.error} /> : null}
      {share.error ? <ErrorNote error={share.error} /> : null}
    </Page>
  );
}

registerScreen("seo", Overview);
registerScreen("seo-overview", Overview);
registerScreen("seo-keywords", Keywords);
registerScreen("seo-audit", SiteAudit);
registerScreen("seo-visibility", Visibility);
registerScreen("seo-reports", Reports);
registerScreen("seo-settings", Settings);
