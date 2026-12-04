import "./index.css";
import { decodeSpreadsheet } from "@sentrello/module-sdk/csv-read";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { useRef, useState } from "react";
import { everyPage } from "./every-page";
import { api, listUi, may, registerScreen, ui } from "./runtime";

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
  MenuItem,
  Page,
  PageActions,
  REFUSED,
  Row,
  SectionHeading,
  Select,
  StatFigure,
  StatusBadge,
  Table,
  Tabs,
  Toolbar,
  Writable,
  Warning,
  border,
  formatDate,
  muted,
} = ui;
const { useListState, Pagination, SortMenu, useColumns, ColumnsMenu } = listUi;

/**
 * Newsletter, from the business's side.
 *
 * Five screens, which is what the reference has and it is right about them: a
 * dashboard, campaigns, lists, subscribers and templates are five different
 * jobs. Putting a campaign editor and a list of forty thousand addresses
 * behind the same door is how a screen becomes unusable at the size a
 * newsletter actually reaches.
 */

interface List {
  id: string;
  name: string;
  description: string | null;
  visibility: string;
  optin: string;
  tags: string[] | null;
  archived: boolean;
  createContact: boolean;
  /** Whether this list's forms ask for a name as well as an address. */
  askName: boolean;
  confirmed: number;
  unconfirmed: number;
  unsubscribed: number;
}

interface Subscriber {
  id: string;
  email: string;
  name: string | null;
  status: string;
  /** What they said on the way out, when they said anything. */
  unsubscribedReason: string | null;
  attribs: Record<string, unknown>;
  createdAt: string;
  lists: { listId: string; name: string; status: string }[];
}

interface Campaign {
  id: string;
  name: string;
  subject: string;
  status: string;
  /** Why the sender stopped it, when it stopped itself. Null when a person did. */
  pausedReason: string | null;
  sent: number;
  toSend: number;
  views: number;
  clicks: number;
  createdAt: string;
  startedAt: string | null;
  sendAt: string | null;
  finishedAt: string | null;
  archive: boolean;
  archiveSlug: string | null;
  /** Who it comes from, where this one differs from the business's usual. */
  fromName: string | null;
  fromEmail: string | null;
  templateId: string | null;
  segmentId: string | null;
  bodyHtml: string;
  lists: { id: string; name: string }[];
}

interface Template {
  id: string;
  name: string;
  kind: string;
  /** The whole HTML document, with `{{ content }}` where the message goes. */
  body: string;
  /** Transactional templates only: a campaign carries its own. */
  subject: string | null;
  isDefault: boolean;
  createdAt: string;
  updatedAt: string;
}

interface Settings {
  fromName: string | null;
  fromEmail: string | null;
  businessAddress: string | null;
  trackViews: boolean;
  trackClicks: boolean;
  identifyTracking: boolean;
  archiveEnabled: boolean;
  subscribePageEnabled: boolean;
  listUnsubscribeHeader: boolean;
  allowPreferences: boolean;
  allowBlocklisting: boolean;
  allowExport: boolean;
  allowWipe: boolean;
  recordOptinIp: boolean;
  domainBlocklist: string[];
  domainAllowlist: string[];
  notifyEmails: string[];
  bounceProcessing: boolean;
  softBounceCount: number;
  softBounceAction: string;
  hardBounceCount: number;
  hardBounceAction: string;
  complaintCount: number;
  complaintAction: string;
  messageRate: number;
  maxErrors: number;
  vacuumEnabled: boolean;
  vacuumInterval: string;
  batchSize: number;
  /** The credentials themselves never travel; only whether one is set. */
  transactionalKeySet: boolean;
  bounceWebhookKeySet: boolean;
}

// --- dashboard ---------------------------------------------------------------

/**
 * The module's front page: how many, and what the last send did.
 *
 * Growth by month is the one number a business running a newsletter watches,
 * and the reason it keeps running one.
 */
/**
 * The four numbers a business running a mailing list checks, and the two
 * shapes behind them.
 *
 * Each figure carries its own breakdown, because the total on its own does not
 * say anything actionable: seven lists is a number, four public and three
 * double opt-in is a description of what can actually be done with them.
 */
/**
 * "2026-06" as somebody would say it.
 *
 * The axis showed `06`, which is the month with its name and its year taken
 * off — a number a reader has to decode, on a chart whose whole job is to be
 * glanced at. The year comes along only in January, where the run of months
 * turns over and the label is the one thing saying so.
 */
function monthName(month: string): string {
  const at = new Date(`${month}-01T00:00:00Z`);
  if (Number.isNaN(at.getTime())) return month;
  const name = at.toLocaleString(undefined, {
    month: "short",
    timeZone: "UTC",
  });
  return at.getUTCMonth() === 0 ? `${name} ${at.getUTCFullYear()}` : name;
}

function Dashboard() {
  const { data, isLoading, error } = useQuery({
    queryKey: ["newsletter", "dashboard"],
    queryFn: () =>
      api<{
        subscribers: {
          total: number;
          enabled: number;
          blocklisted: number;
          orphans: number;
        };
        lists: {
          total: number;
          public: number;
          private: number;
          single: number;
          double: number;
        };
        campaignCounts: {
          total: number;
          draft: number;
          scheduled: number;
          running: number;
          finished: number;
          cancelled: number;
          sent: number;
        };
        campaigns: Campaign[];
        growth: { month: string; total: number }[];
        views: { day: string; total: number }[];
        clicks: { day: string; total: number }[];
      }>("/api/newsletter/dashboard"),
  });

  if (isLoading) return <Loading />;
  if (error) return <ErrorNote error={error} />;
  if (!data) return null;

  const peak = Math.max(1, ...data.growth.map((g) => g.total));

  const figure = (label: string, value: number, lines2: [string, number][]) => (
    <Card>
      <div className="flex items-start justify-between gap-(--gap-stack)">
        <span>
          <p className="font-semibold text-2xl">{value}</p>
          <p className="text-sm" style={muted}>
            {label}
          </p>
        </span>
        <span className="text-right text-sm" style={muted}>
          {lines2.map(([l, n]) => (
            <span key={l} className="block">
              <strong>{n}</strong> {l}
            </span>
          ))}
        </span>
      </div>
    </Card>
  );

  const series = (label: string, rows: { day: string; total: number }[]) => {
    const high = Math.max(1, ...rows.map((r) => r.total));
    return (
      <Card>
        <SectionHeading>{label}</SectionHeading>
        {rows.length === 0 ? (
          <p className="text-sm" style={muted}>
            Nothing in the last thirty days.
          </p>
        ) : (
          <div className="flex h-24 items-end gap-1 overflow-x-auto">
            {rows.map((r) => (
              <span
                key={r.day}
                title={`${r.day}: ${r.total}`}
                className="w-2 shrink-0 rounded-t"
                style={{
                  height: `${Math.max(4, (r.total / high) * 96)}px`,
                  background: "var(--color-brand-500)",
                }}
              />
            ))}
          </div>
        )}
      </Card>
    );
  };

  return (
    <Page>
      <div className="grid grid-cols-1 gap-(--gap-stack) lg:grid-cols-2">
        {figure("Lists", data.lists.total, [
          ["Public", data.lists.public],
          ["Private", data.lists.private],
          ["Single opt-in", data.lists.single],
          ["Double opt-in", data.lists.double],
        ])}
        {figure("Subscribers", data.subscribers.total, [
          ["Blocklisted", data.subscribers.blocklisted],
          // Somebody on no list receives nothing, and a business that
          // imported a spreadsheet without choosing one has a book full of
          // them and no other way to notice.
          ["On no list", data.subscribers.orphans],
        ])}
        {figure("Campaigns", data.campaignCounts.total, [
          ["Draft", data.campaignCounts.draft],
          ["Scheduled", data.campaignCounts.scheduled],
          ["Finished", data.campaignCounts.finished],
          ["Canceled", data.campaignCounts.cancelled],
        ])}
        {figure("Messages sent", data.campaignCounts.sent, [])}
      </div>

      <div className="grid grid-cols-1 gap-(--gap-stack) lg:grid-cols-2">
        {series("Campaign views", data.views)}
        {series("Link clicks", data.clicks)}
      </div>

      {data.growth.length > 0 ? (
        <Card>
          <SectionHeading>New subscribers by month</SectionHeading>
          {/*
            Started from the left rather than stretched across.

            Each column was `flex-1`, so a business with one month of history
            got a single bar the width of the card — a solid rectangle rather
            than a chart, and nothing to compare it against. A column has a
            width now and the row fills up as the months accumulate.
          */}
          <div className="flex h-28 items-end gap-2">
            {data.growth.map((month) => (
              <div
                key={month.month}
                className="flex w-14 flex-col items-center justify-end"
              >
                <div
                  className="w-full rounded-t"
                  style={{
                    height: `${Math.max(4, (month.total / peak) * 100)}px`,
                    background: "var(--color-brand-500)",
                  }}
                  title={`${monthName(month.month)}: ${month.total}`}
                />
                <span className="mt-1 text-xs" style={muted}>
                  {monthName(month.month)}
                </span>
              </div>
            ))}
          </div>
        </Card>
      ) : null}
    </Page>
  );
}

// --- lists -------------------------------------------------------------------

/**
 * The lists, and everything a business asks about one.
 *
 * The reference's shape, because it is the right one: how many people this
 * would reach, split by whether they confirmed, and the two facts that decide
 * whether it can be put on a website — public or private, single or double
 * opt-in. Archived lists are out of the way rather than deleted.
 */
function Lists() {
  const qc = useQueryClient();
  const [editing, setEditing] = useState<List | null>(null);
  const [adding, setAdding] = useState(false);

  // Matches the server's own default when no sort is sent at all — the old
  // screen ordered by name ascending with nothing to change it.
  const state = useListState({ sort: "name", order: "asc" });
  const { rows, total, paginated, isLoading, error } =
    listUi.useListQuery<List>("newsletter/lists", state);
  const showArchived = state.filters.archived === "1";

  const refresh = () => {
    qc.invalidateQueries({ queryKey: ["newsletter/lists"] });
    // The two plain useQuery dropdowns — the Subscribers filter and the
    // campaign editor's "Who gets it" picker — key themselves the split way,
    // which the joined key above cannot reach. Named explicitly so creating,
    // renaming, archiving or deleting a list refreshes them too.
    qc.invalidateQueries({ queryKey: ["newsletter", "lists"] });
    // Deleting a list deletes its subscriptions, and renaming one changes
    // what the Subscribers rows display — they carry their lists' names.
    qc.invalidateQueries({ queryKey: ["newsletter/subscribers"] });
  };

  const remove = useMutation({
    mutationFn: (id: string) =>
      api(`/api/newsletter/lists/${id}`, { method: "DELETE" }),
    onSuccess: refresh,
  });

  const setArchived = useMutation({
    mutationFn: ({ id, archived }: { id: string; archived: boolean }) =>
      api(`/api/newsletter/lists/${id}`, {
        method: "PATCH",
        body: JSON.stringify({ archived }),
      }),
    onSuccess: refresh,
  });

  /**
   * The opt-in email, to everybody on this list still waiting.
   *
   * The first thing a business does with a double opt-in list is import its
   * spreadsheet onto it, and every one of those people landed unconfirmed
   * with no mail sent and nothing anywhere that could send one. They were
   * permanently unmailable on the list that had just been paid for, and the
   * screen showing the count was the screen that could not act on it.
   */
  const [askedAgain, setAskedAgain] = useState<string | null>(null);
  const resend = useMutation({
    mutationFn: (id: string) =>
      api<{ sent: number; remaining: number }>(
        `/api/newsletter/lists/${id}/confirmations`,
        { method: "POST" },
      ),
    onSuccess: (result) =>
      setAskedAgain(
        `${result.sent} asked again${
          result.remaining > 0
            ? `, ${result.remaining} still waiting — press it again`
            : ""
        }.`,
      ),
  });

  if (isLoading) return <Loading />;
  if (error) return <ErrorNote error={error} />;

  return (
    <Page>
      <PageActions>
        {/* Opened the new-list form for a reader; a list posts on
            `newsletter:["create"]`. */}
        <Button
          needs={{ newsletter: ["create"] }}
          onClick={() => setAdding(true)}
        >
          + New
        </Button>
      </PageActions>

      <SectionHeading
        trailing={
          <Button
            variant="secondary"
            onClick={() =>
              state.setFilter({ archived: showArchived ? undefined : "1" })
            }
          >
            {showArchived ? "← Back to lists" : "View archived →"}
          </Button>
        }
      >
        {showArchived ? "Archived lists" : "Lists"} ({total})
      </SectionHeading>

      <Toolbar>
        <Input
          value={state.q}
          placeholder="Search lists"
          aria-label="Search lists"
          onChange={(e) => state.setQ(e.target.value)}
          className="max-w-sm"
        />
        <SortMenu
          state={state}
          fields={[
            { field: "name", label: "Name", order: "asc" },
            { field: "createdAt", label: "Created", order: "desc" },
            { field: "visibility", label: "Visibility", order: "asc" },
          ]}
        />
      </Toolbar>

      {rows.length === 0 ? (
        <Empty
          title={
            state.q
              ? "Nothing matches"
              : showArchived
                ? "Nothing archived"
                : "No lists yet"
          }
        >
          {state.q
            ? "Try a different search."
            : "A list is who a campaign goes to. Make one, then put a form on your website so people can join it."}
        </Empty>
      ) : (
        <>
          <Table headers={["Name", "Type", "Subscribers", "Standing", "", ""]}>
            {rows.map((l) => (
              <Row key={l.id}>
                <td>
                  <span className="font-medium">{l.name}</span>
                  {l.tags?.length ? (
                    <span className="mt-1 flex flex-wrap gap-(--gap-tight)">
                      {l.tags.map((t) => (
                        <span
                          key={t}
                          className="rounded border px-1.5 py-0.5 text-xs"
                          style={{ ...border, ...muted }}
                        >
                          {t}
                        </span>
                      ))}
                    </span>
                  ) : null}
                  {l.description ? (
                    <span className="block text-xs" style={muted}>
                      {l.description}
                    </span>
                  ) : null}
                </td>
                <td>
                  <StatusBadge
                    status={l.visibility === "public" ? "Public" : "Private"}
                  />
                  <span className="block text-xs" style={muted}>
                    {l.optin === "double" ? "Double opt-in" : "Single opt-in"}
                  </span>
                  {l.createContact ? (
                    <span className="block text-xs" style={muted}>
                      feeds the CRM
                    </span>
                  ) : null}
                </td>
                <td>{l.confirmed + l.unconfirmed}</td>
                <td className="text-xs" style={muted}>
                  {/* Split out rather than totalled: on a double opt-in list the
                    difference between confirmed and unconfirmed is the
                    difference between who can be written to and who cannot. */}
                  <span className="block">Confirmed {l.confirmed}</span>
                  {l.optin === "double" ? (
                    <span className="block">
                      Unconfirmed {l.unconfirmed}
                      {l.unconfirmed > 0 ? (
                        <ConfirmButton
                          needs={{ newsletter: ["send"] }}
                          className="ml-2 link-muted text-xs"
                          title={`Ask ${l.unconfirmed} ${l.unconfirmed === 1 ? "person" : "people"} again?`}
                          message={`They joined “${l.name}” and never clicked the confirmation link, so nothing has ever been sent to them and nothing can be. This sends that first email again, a hundred at a time. Anybody blocklisted is left alone.`}
                          confirmLabel="Send it again"
                          disabled={resend.isPending}
                          label={`ask again — the unconfirmed on ${l.name}`}
                          onConfirm={() => resend.mutate(l.id)}
                        >
                          ask again
                        </ConfirmButton>
                      ) : null}
                    </span>
                  ) : null}
                  <span className="block">Unsubscribed {l.unsubscribed}</span>
                </td>
                <td>
                  {/* Named by list, like every other control on this row. */}
                  <button
                    type="button"
                    className="link-muted text-sm"
                    aria-label={`${may("newsletter", "update") ? "Edit" : "View"} ${l.name}`}
                    onClick={() => setEditing(l)}
                  >
                    {/* "View" to a reader: the form opens dimmed, and it is
                        the only place a list's settings are shown. */}
                    {may("newsletter", "update") ? "Edit" : "View"}
                  </button>
                </td>
                <td>
                  <MenuItem
                    className="link-muted w-auto p-0 text-sm"
                    needs={{ newsletter: ["update"] }}
                    aria-label={`${l.archived ? "Unarchive" : "Archive"} ${l.name}`}
                    onClick={() =>
                      setArchived.mutate({ id: l.id, archived: !l.archived })
                    }
                  >
                    {l.archived ? "Unarchive" : "Archive"}
                  </MenuItem>
                  {/* Asked, because the count beside it is the thing that
                      goes: the people stay, the list they were on does not. */}
                  <ConfirmButton
                    needs={{ newsletter: ["delete"] }}
                    danger
                    className="ml-2 link-danger text-sm"
                    title={`Delete "${l.name}"?`}
                    message={`${l.confirmed + l.unconfirmed} subscription${l.confirmed + l.unconfirmed === 1 ? "" : "s"} come off with it, and who was on it is not recorded anywhere else. The people themselves stay, along with anything they are on elsewhere. Archiving hides the list and keeps all of it.`}
                    confirmLabel="Delete the list"
                    label={`Delete the list ${l.name}`}
                    onConfirm={() => remove.mutate(l.id)}
                  >
                    Delete
                  </ConfirmButton>
                </td>
              </Row>
            ))}
          </Table>
          {paginated ? <Pagination state={state} total={total} /> : null}
        </>
      )}
      {askedAgain ? (
        <p className="text-sm" style={muted}>
          {askedAgain}
        </p>
      ) : null}
      {remove.error ? <ErrorNote error={remove.error} /> : null}
      {setArchived.error ? <ErrorNote error={setArchived.error} /> : null}
      {resend.error ? <ErrorNote error={resend.error} /> : null}

      {adding || editing ? (
        <ListForm
          list={editing ?? undefined}
          onDone={() => {
            setAdding(false);
            setEditing(null);
            refresh();
          }}
        />
      ) : null}
    </Page>
  );
}

/**
 * Making a list, or changing one.
 *
 * Every field carries the line of explanation the reference puts under it.
 * "Public" and "double opt-in" are decisions with consequences a business
 * cannot see from the words alone — one puts the list's name on the open
 * internet, the other stops campaigns reaching anybody who has not clicked a
 * link in an email.
 */
function ListForm({ list, onDone }: { list?: List; onDone: () => void }) {
  const [name, setName] = useState(list?.name ?? "");
  const [visibility, setVisibility] = useState(list?.visibility ?? "private");
  const [optin, setOptin] = useState(list?.optin ?? "single");
  const [tags, setTags] = useState((list?.tags ?? []).join(", "));
  const [description, setDescription] = useState(list?.description ?? "");
  const [archived, setArchived] = useState(list?.archived ?? false);
  const [createContact, setCreateContact] = useState(
    list?.createContact ?? false,
  );
  const [askName, setAskName] = useState(list?.askName ?? true);

  const save = useMutation({
    mutationFn: () =>
      api(list ? `/api/newsletter/lists/${list.id}` : "/api/newsletter/lists", {
        method: list ? "PATCH" : "POST",
        body: JSON.stringify({
          name,
          visibility,
          optin,
          description,
          archived,
          createContact,
          askName,
          tags: tags
            .split(",")
            .map((t) => t.trim())
            .filter(Boolean),
        }),
      }),
    onSuccess: onDone,
  });

  return (
    <Card>
      <SectionHeading>{list ? list.name : "New list"}</SectionHeading>
      <div className="flex flex-col gap-(--gap-stack)">
        {/* Every box was typeable for a reader; saved on
            `newsletter:["update"]`, or `["create"]` for a new list. Close
            stays outside, so a reader can put the view away. */}
        <Writable
          needs={list ? { newsletter: ["update"] } : { newsletter: ["create"] }}
          className="flex flex-col gap-(--gap-stack)"
        >
          <Field label="Name">
            <Input value={name} onChange={(e) => setName(e.target.value)} />
          </Field>

          <Field
            label="Type"
            hint="Public lists are open to the world to subscribe, and their names may appear on public pages such as the subscription page."
          >
            <Select
              value={visibility}
              onChange={(e) => setVisibility(e.target.value)}
            >
              <option value="private">Private</option>
              <option value="public">Public</option>
            </Select>
          </Field>

          <Field
            label="Opt-in"
            hint="Double opt-in emails the subscriber asking them to confirm. On a double opt-in list, campaigns only reach confirmed subscribers."
          >
            <Select value={optin} onChange={(e) => setOptin(e.target.value)}>
              <option value="single">Single opt-in</option>
              <option value="double">Double opt-in</option>
            </Select>
          </Field>

          <Field label="Tags" hint="Comma separated. For your own filing.">
            <Input value={tags} onChange={(e) => setTags(e.target.value)} />
          </Field>

          <Field label="Description">
            <Input
              value={description}
              onChange={(e) => setDescription(e.target.value)}
            />
          </Field>

          <label className="flex items-center gap-(--gap-tight) text-sm">
            <input
              type="checkbox"
              checked={archived}
              onChange={(e) => setArchived(e.target.checked)}
            />
            Archived
          </label>
          <p className="text-xs" style={muted}>
            Archiving hides a list from this screen, from campaigns and from
            public forms. Nobody is removed and it can be unarchived at any
            time.
          </p>

          <label className="flex items-center gap-(--gap-tight) text-sm">
            <input
              type="checkbox"
              checked={createContact}
              onChange={(e) => setCreateContact(e.target.checked)}
            />
            Add everyone who joins this list to the CRM
          </label>
          <p className="text-xs" style={muted}>
            Off by default. Worth turning on where the form asks for a name as
            well as an address — an address on its own makes a contact with
            nothing to identify it by. Does nothing if the CRM is not installed.
          </p>

          <label className="flex items-center gap-(--gap-tight) text-sm">
            <input
              type="checkbox"
              checked={createContact || askName}
              disabled={createContact}
              onChange={(e) => setAskName(e.target.checked)}
            />
            Ask for a name on this list&rsquo;s forms
          </label>
          <p className="text-xs" style={muted}>
            {createContact
              ? "Asked for either way while this list feeds the CRM, because a contact with only an address is a contact with nothing to identify it by."
              : "A one-field form is the one people finish."}
          </p>
        </Writable>

        {save.error ? <ErrorNote error={save.error} /> : null}
        <Toolbar className="justify-end">
          <Button variant="secondary" onClick={onDone}>
            Close
          </Button>
          <Button
            needs={
              list ? { newsletter: ["update"] } : { newsletter: ["create"] }
            }
            onClick={() => save.mutate()}
            disabled={!name.trim() || save.isPending}
          >
            {save.isPending ? "Saving…" : "Save"}
          </Button>
        </Toolbar>
      </div>
    </Card>
  );
}

// --- subscribers -------------------------------------------------------------

function Subscribers() {
  const qc = useQueryClient();
  const [adding, setAdding] = useState(false);
  const [importing, setImporting] = useState(false);
  const [editing, setEditing] = useState<Subscriber | null>(null);
  const [email, setEmail] = useState("");
  const [name, setName] = useState("");

  // Matches the server's own default when no sort is sent at all — the old
  // screen sent no `sort` or `order` at its starting state, and email
  // ascending is what it opened to.
  const state = useListState({ sort: "email", order: "asc" });
  /*
   * A business running one list has no use for a count of lists, and one that
   * never collected names has a column of dashes. The address and the controls
   * stay: an address is the only thing that identifies a subscriber, and a list
   * with no way to act on a row is a list nobody can use.
   */
  const columns = useColumns("newsletter-subscribers", [
    { field: "email", label: "Email", fixed: true },
    { field: "name", label: "Name" },
    { field: "lists", label: "Lists" },
    { field: "status", label: "Status" },
    { field: "since", label: "Since" },
  ]);
  const { rows, total, paginated, isLoading, error } =
    listUi.useListQuery<Subscriber>("newsletter/subscribers", state);
  const lists = useQuery({
    queryKey: ["newsletter", "lists"],
    // Every page: this is the filter dropdown and the import checkboxes, which
    // need every unarchived list, not the first hundred by name.
    queryFn: async () => ({
      lists: await everyPage(
        async (page) =>
          (
            await api<{ lists: List[] }>(
              `/api/newsletter/lists?perPage=100&page=${page}`,
            )
          ).lists,
      ),
    }),
  });

  const listId = state.filters.listId ?? "";

  const refresh = () =>
    qc.invalidateQueries({ queryKey: ["newsletter/subscribers"] });

  // Adding somebody to a list, or deleting them, changes that list's own
  // confirmed and unconfirmed counts — blocklisting does not, since it
  // marks the subscriber, not the subscription.
  const refreshLists = () =>
    qc.invalidateQueries({ queryKey: ["newsletter/lists"] });

  const add = useMutation({
    mutationFn: () =>
      api("/api/newsletter/subscribers", {
        method: "POST",
        body: JSON.stringify({
          email,
          name,
          listIds: listId ? [listId] : [],
        }),
      }),
    onSuccess: () => {
      setEmail("");
      setName("");
      setAdding(false);
      refresh();
      refreshLists();
    },
  });

  const block = useMutation({
    mutationFn: (person: Subscriber) =>
      api(`/api/newsletter/subscribers/${person.id}`, {
        method: "PATCH",
        body: JSON.stringify({
          status: person.status === "blocklisted" ? "enabled" : "blocklisted",
        }),
      }),
    onSuccess: refresh,
  });

  const remove = useMutation({
    mutationFn: (id: string) =>
      api(`/api/newsletter/subscribers/${id}`, { method: "DELETE" }),
    onSuccess: () => {
      refresh();
      refreshLists();
    },
  });

  /**
   * One person's opt-in email, sent again.
   *
   * Somebody added here by a member of staff, or imported onto a double
   * opt-in list, lands unconfirmed and no mail goes — `sendConfirmation` was
   * reachable from the public subscribe page and the embedded form and from
   * nowhere else. So the row showing "unconfirmed" beside their name was the
   * end of it, and the address was unmailable for good.
   */
  const [askedAgain, setAskedAgain] = useState<string | null>(null);
  const resend = useMutation({
    mutationFn: (person: Subscriber) =>
      api(`/api/newsletter/subscribers/${person.id}/confirmation`, {
        method: "POST",
      }),
    onSuccess: (_result, person) =>
      setAskedAgain(`The confirmation has gone to ${person.email} again.`),
  });

  if (isLoading) return <Loading />;
  if (error) return <ErrorNote error={error} />;

  return (
    <Page>
      <PageActions>
        {/* A mailing list a customer cannot export is a customer who cannot
            leave, and that is not how this is sold. */}
        <a
          className="inline-flex items-center rounded-md border px-3 py-1.5 text-sm"
          style={border}
          href={`/api/newsletter/export.csv${listId ? `?listId=${listId}` : ""}`}
        >
          Export
        </a>
        {/* Both opened forms for a reader; importing and adding post on
            `newsletter:["create"]`. Export stays: it is a read. */}
        <Button
          needs={{ newsletter: ["create"] }}
          variant="secondary"
          onClick={() => setImporting((v) => !v)}
        >
          {importing ? "Cancel" : "Import"}
        </Button>
        <Button
          needs={{ newsletter: ["create"] }}
          onClick={() => setAdding((v) => !v)}
        >
          {adding ? "Cancel" : "Add somebody"}
        </Button>
      </PageActions>

      <SectionHeading>Subscribers ({total})</SectionHeading>

      <Toolbar>
        <Input
          value={state.q}
          className="w-56"
          placeholder="Email or name"
          aria-label="Search subscribers"
          onChange={(e) => state.setQ(e.target.value)}
        />
        <Select
          value={listId}
          className="w-48"
          aria-label="Filter by list"
          onChange={(e) =>
            state.setFilter({ listId: e.target.value || undefined })
          }
        >
          <option value="">Any list</option>
          {(lists.data?.lists ?? []).map((list) => (
            <option key={list.id} value={list.id}>
              {list.name}
            </option>
          ))}
        </Select>
        <Select
          value={state.filters.status ?? ""}
          className="w-40"
          aria-label="Filter by status"
          onChange={(e) =>
            state.setFilter({ status: e.target.value || undefined })
          }
        >
          <option value="">Any status</option>
          <option value="enabled">Subscribed</option>
          <option value="blocklisted">Blocklisted</option>
        </Select>
        <SortMenu
          state={state}
          fields={[
            { field: "email", label: "Email", order: "asc" },
            { field: "name", label: "Name", order: "asc" },
            { field: "createdAt", label: "Joined", order: "desc" },
            { field: "status", label: "Status", order: "asc" },
          ]}
        />
        <ColumnsMenu state={columns} />
      </Toolbar>

      {adding ? (
        <Card>
          <div className="grid gap-(--gap-toolbar) sm:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_auto]">
            <Field label="Email">
              <Input
                type="email"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
              />
            </Field>
            <Field label="Name">
              <Input value={name} onChange={(e) => setName(e.target.value)} />
            </Field>
            <div className="flex items-end">
              <Button
                needs={{ newsletter: ["create"] }}
                onClick={() => add.mutate()}
                disabled={!email.includes("@") || add.isPending}
              >
                Add
              </Button>
            </div>
          </div>
          <p className="mt-1 text-xs" style={muted}>
            {listId
              ? "They go onto the list you are filtering by."
              : "Choose a list above to put them on one."}
          </p>
          {add.error ? <ErrorNote error={add.error} /> : null}
        </Card>
      ) : null}

      {editing ? (
        <SubscriberForm
          person={editing}
          lists={lists.data?.lists ?? []}
          onDone={() => setEditing(null)}
        />
      ) : null}

      {importing ? (
        <ImportPanel
          lists={lists.data?.lists ?? []}
          onDone={() => {
            setImporting(false);
            refresh();
          }}
        />
      ) : null}

      {rows.length === 0 ? (
        <Empty
          title={state.q || state.hasFilters ? "Nothing matches" : "Nobody yet"}
        >
          {state.q || state.hasFilters
            ? "Try a different search, or another list."
            : "Import a spreadsheet, or put your subscribe page on your website."}
        </Empty>
      ) : (
        <>
          <Table
            headers={[
              "Email",
              ...(columns.shown("name") ? ["Name"] : []),
              ...(columns.shown("lists") ? ["Lists"] : []),
              ...(columns.shown("status") ? ["Status"] : []),
              ...(columns.shown("since") ? ["Since"] : []),
              "",
            ]}
          >
            {rows.map((person) => (
              <Row key={person.id}>
                <td className="py-2">
                  <span className="font-medium">{person.email}</span>
                  {/*
                    Every list this person is on, each carrying its own
                    standing. Comma-joined text was unreadable at four lists
                    and hid the thing that matters: on a double opt-in list,
                    confirmed and unconfirmed are the difference between
                    somebody who can be written to and somebody who cannot.
                  */}
                  {person.lists.length ? (
                    <span className="mt-1 flex flex-wrap gap-(--gap-tight)">
                      {person.lists.map((l) => (
                        <span
                          key={l.listId}
                          className="rounded border px-1.5 py-0.5 text-xs"
                          style={{ ...border, ...muted }}
                        >
                          {l.name}
                          {l.status === "confirmed" ? null : (
                            <sup
                              className="ml-1"
                              style={{
                                color:
                                  l.status === "unsubscribed"
                                    ? "var(--text-danger)"
                                    : "var(--text-warning)",
                              }}
                            >
                              {l.status}
                            </sup>
                          )}
                        </span>
                      ))}
                    </span>
                  ) : null}
                </td>
                {columns.shown("name") ? (
                  <td style={muted}>{person.name ?? "—"}</td>
                ) : null}
                {columns.shown("lists") ? (
                  <td style={muted}>{person.lists.length}</td>
                ) : null}
                {columns.shown("status") ? (
                  <td>
                    <StatusBadge status={person.status} />
                    {/*
                    What they said on the way out. The column has existed
                    since the module was written and nothing asked, so the
                    one thing a business can act on after somebody leaves was
                    never collected — and when it is, it belongs beside the
                    status rather than on a screen nobody opens.
                  */}
                    {person.unsubscribedReason ? (
                      <span
                        className="mt-1 block text-xs"
                        style={muted}
                        title={person.unsubscribedReason}
                      >
                        &ldquo;{person.unsubscribedReason}&rdquo;
                      </span>
                    ) : null}
                  </td>
                ) : null}
                {columns.shown("since") ? (
                  <td style={muted}>{formatDate(person.createdAt)}</td>
                ) : null}
                {/*
                  Each name *contains* the word on the control, which is the
                  half the first attempt got wrong: "Ask abel@… to confirm
                  again" on a control reading "Ask again" fails Label in Name,
                  because somebody driving by voice says the words they see and
                  the name has to hold them. Visible text first, record after.

                  Each of these says whose address it is about. Twenty-five
                  subscribers means twenty-five controls called "Edit" and
                  twenty-five called "Delete", and the address is the only thing
                  that tells them apart.
                */}
                <td className="space-x-3 text-right">
                  <button
                    type="button"
                    className="link-muted text-sm"
                    aria-label={`${may("newsletter", "update") ? "Edit" : "View"} ${person.email}`}
                    onClick={() => setEditing(person)}
                  >
                    {/* "View" to a reader: it is where their lists, details
                        and bounces are shown, and the boxes open dimmed. */}
                    {may("newsletter", "update") ? "Edit" : "View"}
                  </button>
                  {/* Only where there is something to confirm, and never
                      for a blocklisted address: both are what the route
                      itself refuses, and a button that always errs is worse
                      than no button. */}
                  {person.status === "enabled" &&
                  person.lists.some((l) => l.status === "unconfirmed") ? (
                    <MenuItem
                      className="link-muted text-sm w-auto p-0"
                      needs={{ newsletter: ["send"] }}
                      disabled={resend.isPending}
                      aria-label={`Ask again — ${person.email}`}
                      onClick={() => resend.mutate(person)}
                    >
                      Ask again
                    </MenuItem>
                  ) : null}
                  <MenuItem
                    className="link-muted text-sm w-auto p-0"
                    needs={{ newsletter: ["update"] }}
                    aria-label={`${person.status === "blocklisted" ? "Allow" : "Blocklist"} ${person.email}`}
                    onClick={() => block.mutate(person)}
                  >
                    {person.status === "blocklisted" ? "Allow" : "Blocklist"}
                  </MenuItem>
                  {/* Asked, and it names the other answer. Deleting somebody
                      is the right-to-be-forgotten route; it also clears the
                      one record that would stop a re-import writing to them
                      again, which is rarely what the press meant. */}
                  <ConfirmButton
                    needs={{ newsletter: ["delete"] }}
                    danger
                    className="link-danger text-sm"
                    title={`Delete ${person.email}?`}
                    message="Their consent record and every list they are on go with them, and nothing here remembers the address — so the next import can add them back and write to them. Blocklisting keeps the address on file and never mails it."
                    confirmLabel="Delete them"
                    label={`Delete ${person.email}`}
                    onConfirm={() => remove.mutate(person.id)}
                  >
                    Delete
                  </ConfirmButton>
                </td>
              </Row>
            ))}
          </Table>

          {paginated ? <Pagination state={state} total={total} /> : null}
        </>
      )}
      {askedAgain ? (
        <p className="text-sm" style={muted}>
          {askedAgain}
        </p>
      ) : null}
      {block.error ? <ErrorNote error={block.error} /> : null}
      {remove.error ? <ErrorNote error={remove.error} /> : null}
      {resend.error ? <ErrorNote error={resend.error} /> : null}
    </Page>
  );
}

/**
 * A spreadsheet in, from a file or from the clipboard.
 *
 * Pasting was the whole of it for a long time, on the argument that a
 * business arriving here has the spreadsheet open. Half of them do. The
 * other half exported a file from whatever they are leaving, and being met
 * by a paste box is where somebody decides the product is a toy — it is also
 * the first screen a new customer meets. The file is read in the browser and
 * sent as the same text the box holds, so there is one import route, one set
 * of rules, and nothing new on the server to get wrong.
 */
function ImportPanel({
  lists,
  onDone,
}: {
  lists: List[];
  onDone: () => void;
}) {
  const qc = useQueryClient();
  const [csv, setCsv] = useState("");
  const [chosenFile, setChosenFile] = useState<string | null>(null);
  const [tooBig, setTooBig] = useState<string | null>(null);
  const [listIds, setListIds] = useState<string[]>([]);

  const run = useMutation({
    mutationFn: () =>
      api<{ added: number; skipped: number }>("/api/newsletter/import", {
        method: "POST",
        body: JSON.stringify({ csv, listIds }),
      }),
    // An import writes subscribers and, for every list checked above, their
    // subscriptions — refreshed here, when the rows actually land, rather
    // than left to whenever somebody happens to close the panel.
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["newsletter/subscribers"] });
      qc.invalidateQueries({ queryKey: ["newsletter/lists"] });
      qc.invalidateQueries({ queryKey: ["newsletter", "lists"] });
    },
  });

  return (
    <Card>
      <SectionHeading>Import subscribers</SectionHeading>
      <p className="mb-2 text-sm" style={muted}>
        A CSV file, or paste one in. Either way it needs a header row: a column
        called email is required, name is used if it is there, and everything
        else is kept against the person and can be segmented on.
      </p>
      <div className="mb-2 flex flex-wrap items-center gap-(--gap-toolbar)">
        <input
          type="file"
          accept=".csv,text/csv"
          aria-label="A CSV file to import"
          className="text-sm"
          disabled={!may("newsletter", "create")}
          title={may("newsletter", "create") ? undefined : REFUSED}
          onChange={async (e) => {
            const file = e.target.files?.[0];
            if (!file) return;
            /*
             * Read here and sent as text, because the route takes text. The
             * ceiling is the body the server will accept rather than
             * anything about the file: eight megabytes of addresses is
             * something like a hundred thousand people, which wants a
             * streaming import and not a bigger number.
             */
            if (file.size > 8_000_000) {
              setTooBig(
                `${file.name} is larger than 8 MB. Split it, or export it in parts.`,
              );
              return;
            }
            setTooBig(null);
            // As bytes, so a list Excel saved as UTF-16 or Windows-1252
            // reads as written rather than as headings full of NULs.
            setCsv(decodeSpreadsheet(await file.arrayBuffer()));
            setChosenFile(file.name);
          }}
        />
        {chosenFile ? (
          <span className="text-xs" style={muted}>
            {chosenFile} — check it below, then import.
          </span>
        ) : null}
      </div>
      {tooBig ? (
        <div role="alert">
          <Warning>{tooBig}</Warning>
        </div>
      ) : null}
      <textarea
        className="w-full rounded border px-2 py-1.5 font-mono text-xs"
        rows={6}
        value={csv}
        placeholder={"email,name,town\nmarta@example.com,Marta,Leeds"}
        aria-label="The spreadsheet to import"
        onChange={(e) => {
          setCsv(e.target.value);
          setChosenFile(null);
        }}
      />
      <div className="mt-2 flex flex-wrap items-center gap-(--gap-toolbar)">
        {lists.map((list) => (
          <label
            key={list.id}
            className="flex items-center gap-(--gap-tight) text-sm"
          >
            <input
              type="checkbox"
              checked={listIds.includes(list.id)}
              onChange={() =>
                setListIds((current) =>
                  current.includes(list.id)
                    ? current.filter((x) => x !== list.id)
                    : [...current, list.id],
                )
              }
            />
            {list.name}
          </label>
        ))}
      </div>
      <Toolbar className="mt-3">
        <Button
          needs={{ newsletter: ["create"] }}
          onClick={() => run.mutate()}
          disabled={!csv.trim() || run.isPending}
        >
          {run.isPending ? "Importing…" : "Import"}
        </Button>
        <Button variant="secondary" onClick={onDone}>
          Close
        </Button>
        {run.data ? (
          <span className="text-sm" style={muted}>
            {run.data.added} added
            {run.data.skipped > 0 ? `, ${run.data.skipped} skipped` : ""}
          </span>
        ) : null}
      </Toolbar>
      {/* Somebody who unsubscribed stays unsubscribed through an import. It is
          the business speaking, not the person. */}
      <p className="mt-2 text-xs" style={muted}>
        Anyone who previously unsubscribed stays unsubscribed.
      </p>
      {run.error ? <ErrorNote error={run.error} /> : null}
    </Card>
  );
}

// --- campaigns ---------------------------------------------------------------

const CAMPAIGN_TABS = [
  { id: "", label: "All" },
  { id: "draft", label: "Drafts" },
  { id: "scheduled", label: "Scheduled" },
  { id: "running", label: "Going out" },
  { id: "finished", label: "Sent" },
];

/**
 * One subscriber: who they are, and which lists they are on.
 *
 * The list membership is the half that was unreachable. Every route existed —
 * changing somebody's lists has been possible over the API since the module
 * shipped — and no screen called it, so the only way to move a person between
 * lists was to unsubscribe them and have them sign up again.
 */
function SubscriberForm({
  person,
  lists,
  onDone,
}: {
  person: Subscriber;
  lists: List[];
  onDone: () => void;
}) {
  const qc = useQueryClient();
  const [email, setEmail] = useState(person.email);
  const [name, setName] = useState(person.name ?? "");
  /**
   * What else is known about them, as pairs rather than as a blob.
   *
   * `attribs` is what makes the segment builder work — the fields it offers
   * come straight out of it, an import writes it, and `PATCH` has always
   * taken it. No screen ever showed one, so the one page about a person hid
   * every fact being segmented on, and the builder asked somebody to filter
   * on data they had no way of looking at.
   *
   * Kept as an array while it is being edited, because a map cannot hold a
   * half-typed key and a row that vanished as its name was cleared is a row
   * nobody could rename.
   */
  const shown = (value: unknown) =>
    value === null || value === undefined
      ? ""
      : typeof value === "object"
        ? JSON.stringify(value)
        : String(value);
  const [attribs, setAttribs] = useState<[string, string][]>(() =>
    Object.entries(person.attribs ?? {}).map(([key, value]) => [
      key,
      shown(value),
    ]),
  );

  /**
   * Why this address stopped being written to.
   *
   * Recording bounces and acting on them were both built and both tested,
   * and nothing could read the table back — so a business whose customer
   * asked "why did you stop emailing me?" had the answer in its own
   * database and no way to reach it.
   */
  const bounced = useQuery({
    queryKey: ["newsletter", "bounces", person.id],
    queryFn: () =>
      api<{
        bounces: {
          id: string;
          at: string;
          kind: string;
          source: string;
          detail: string | null;
          campaign: string | null;
        }[];
        total: number;
      }>(`/api/newsletter/bounces?subscriberId=${person.id}`),
  });

  const refresh = () => {
    qc.invalidateQueries({ queryKey: ["newsletter/subscribers"] });
    // Moving somebody on or off a list changes what that list's own row
    // shows — its confirmed and unconfirmed counts come straight from the
    // subscriptions table this writes to.
    qc.invalidateQueries({ queryKey: ["newsletter/lists"] });
  };

  const save = useMutation({
    mutationFn: () =>
      api(`/api/newsletter/subscribers/${person.id}`, {
        method: "PATCH",
        body: JSON.stringify({
          email,
          name: name || null,
          // Rows with no name are dropped on the way out, so clearing a key
          // is how somebody removes an attribute. The route replaces rather
          // than merges, which is what makes that work.
          //
          // A value nobody changed goes back as it came. The boxes hold text,
          // so saving a name used to turn every number an import wrote into a
          // string and every true into "true" — and a segment asking for
          // "orders greater than 3" stopped finding anybody.
          attribs: Object.fromEntries(
            attribs
              .map(([key, value]): [string, unknown] => {
                const name = key.trim();
                const had = Object.hasOwn(person.attribs ?? {}, name);
                const before = had ? person.attribs[name] : undefined;
                return [name, had && shown(before) === value ? before : value];
              })
              .filter(([key]) => key.length > 0),
          ),
        }),
      }),
    onSuccess: () => {
      refresh();
      onDone();
    },
  });

  const setList = useMutation({
    mutationFn: ({ listId, status }: { listId: string; status: string }) =>
      api(`/api/newsletter/subscribers/${person.id}/lists`, {
        method: "POST",
        body: JSON.stringify({ listId, status }),
      }),
    onSuccess: refresh,
  });

  const on = (listId: string) =>
    person.lists.find((l) => l.listId === listId)?.status;

  return (
    <Card>
      <SectionHeading>{person.email}</SectionHeading>

      <div className="grid gap-(--gap-toolbar) sm:grid-cols-2">
        {/* Both were typeable for a reader; saved on `newsletter:["update"]`
            like everything else below. */}
        <Field label="Email">
          <Input
            needs={{ newsletter: ["update"] }}
            value={email}
            onChange={(e) => setEmail(e.target.value)}
          />
        </Field>
        <Field label="Name">
          <Input
            needs={{ newsletter: ["update"] }}
            value={name}
            onChange={(e) => setName(e.target.value)}
          />
        </Field>
      </div>

      <div className="mt-4">
        <SectionHeading level={3}>Lists</SectionHeading>
      </div>
      <p className="mb-2 text-xs" style={muted}>
        Adding somebody to a double opt-in list here marks them confirmed: you
        are saying they asked. Removing them records an unsubscribe rather than
        deleting the row, so the list remembers they left and a later import
        cannot quietly put them back.
      </p>
      <div className="flex flex-col gap-(--gap-tight)">
        {lists.map((l) => {
          const status = on(l.id);
          return (
            <label
              key={l.id}
              className="flex items-center gap-(--gap-tight) text-sm"
            >
              <input
                type="checkbox"
                checked={status === "confirmed" || status === "unconfirmed"}
                disabled={!may("newsletter", "update")}
                title={may("newsletter", "update") ? undefined : REFUSED}
                onChange={(e) =>
                  setList.mutate({
                    listId: l.id,
                    status: e.target.checked ? "confirmed" : "unsubscribed",
                  })
                }
              />
              {l.name}
              {status && status !== "confirmed" ? (
                <span className="text-xs" style={muted}>
                  {status}
                </span>
              ) : null}
            </label>
          );
        })}
      </div>

      <div className="mt-4">
        <SectionHeading level={3}>What else we know about them</SectionHeading>
      </div>
      <p className="mb-2 text-xs" style={muted}>
        Whatever came in with them — the extra columns of an import, the fields
        a form collected. These are what the segment builder filters on, so this
        is where you check that “town” really says Leeds before building a
        segment around it. Clear a name to drop that one.
      </p>
      <div className="flex flex-col gap-(--gap-tight)">
        {attribs.map(([key, value], at) => (
          <div
            // The position, because the name is what is being edited and a
            // row keyed by it loses focus on every keystroke.
            // biome-ignore lint/suspicious/noArrayIndexKey: the key is the field being typed
            key={at}
            className="grid gap-(--gap-tight) sm:grid-cols-[minmax(0,14rem)_minmax(0,1fr)]"
          >
            <Input
              value={key}
              needs={{ newsletter: ["update"] }}
              aria-label={`Attribute ${at + 1} name`}
              placeholder="town"
              onChange={(e) =>
                setAttribs(
                  attribs.map((row, i) =>
                    i === at ? [e.target.value, row[1]] : row,
                  ),
                )
              }
            />
            <Input
              value={value}
              needs={{ newsletter: ["update"] }}
              aria-label={`Attribute ${at + 1} value`}
              placeholder="Leeds"
              onChange={(e) =>
                setAttribs(
                  attribs.map((row, i) =>
                    i === at ? [row[0], e.target.value] : row,
                  ),
                )
              }
            />
          </div>
        ))}
      </div>
      <div className="mt-2">
        <Button
          variant="secondary"
          needs={{ newsletter: ["update"] }}
          onClick={() => setAttribs([...attribs, ["", ""]])}
        >
          Add something
        </Button>
      </div>

      <div className="mt-4">
        <SectionHeading level={3}>Mail that came back</SectionHeading>
      </div>
      {bounced.isLoading ? (
        <Loading />
      ) : (bounced.data?.bounces ?? []).length === 0 ? (
        <p className="text-xs" style={muted}>
          Nothing has bounced for this address.
        </p>
      ) : (
        <>
          <p className="mb-2 text-xs" style={muted}>
            {/* The answer to "why did you stop emailing me?", which a
                business is asked and could not answer from any screen. */}
            The rules under Settings → Bounces decide what happens after enough
            of these. This is what they acted on.
          </p>
          <Table headers={["When", "What happened", "Campaign", "Reported by"]}>
            {(bounced.data?.bounces ?? []).map((row) => (
              <Row key={row.id}>
                <td className="py-2">{formatDate(row.at)}</td>
                <td>
                  <StatusBadge status={row.kind} />
                  {row.detail ? (
                    <span className="block text-xs" style={muted}>
                      {row.detail}
                    </span>
                  ) : null}
                </td>
                <td style={muted}>{row.campaign ?? "—"}</td>
                <td style={muted}>{row.source}</td>
              </Row>
            ))}
          </Table>
        </>
      )}
      {bounced.error ? <ErrorNote error={bounced.error} /> : null}

      {save.error ? <ErrorNote error={save.error} /> : null}
      {setList.error ? <ErrorNote error={setList.error} /> : null}

      <Toolbar className="mt-4 justify-end">
        <Button variant="secondary" onClick={onDone}>
          Close
        </Button>
        <Button
          needs={{ newsletter: ["update"] }}
          onClick={() => save.mutate()}
          disabled={!email.includes("@") || save.isPending}
        >
          {save.isPending ? "Saving…" : "Save"}
        </Button>
      </Toolbar>
    </Card>
  );
}

// --- segments ----------------------------------------------------------------

/**
 * The segment builder: "who, among the people who can be written to".
 *
 * The reference offers a SQL box here. Ours is a rule tree over the fields
 * the module actually stores — the server validates it against a closed set
 * of fields and operators and compiles it itself, so nothing typed on this
 * screen is ever part of a query. The fields on offer come from the
 * subscribers' own `attribs`, so the person building a segment picks from
 * what their data really holds rather than remembering what they imported.
 */
interface SegmentRule {
  field: string;
  op: string;
  value?: string;
}
interface SegmentGroup {
  match: "all" | "any";
  rules: (SegmentRule | SegmentGroup)[];
}
interface Segment {
  id: string;
  name: string;
  definition: SegmentGroup;
  createdAt: string;
}
interface SegmentField {
  field: string;
  label: string;
  kind: string;
}

const isRuleGroup = (node: SegmentRule | SegmentGroup): node is SegmentGroup =>
  "rules" in node;

/** What each kind of field can be asked. */
const STRING_CHOICES = [
  { op: "is", label: "is" },
  { op: "is_not", label: "is not" },
  { op: "contains", label: "contains" },
  { op: "starts_with", label: "starts with" },
];
const NUMBER_CHOICES = [
  { op: "is", label: "is" },
  { op: "is_not", label: "is not" },
  { op: "gt", label: "is more than" },
  { op: "gte", label: "is at least" },
  { op: "lt", label: "is less than" },
  { op: "lte", label: "is at most" },
];
const PRESENCE_CHOICES = [
  { op: "exists", label: "is set" },
  { op: "missing", label: "is not set" },
];

/** Whether every rule is finished enough to ask the server to count. */
function segmentComplete(group: SegmentGroup): boolean {
  return (
    group.rules.length > 0 &&
    group.rules.every((rule) =>
      isRuleGroup(rule)
        ? segmentComplete(rule)
        : rule.op === "exists" ||
          rule.op === "missing" ||
          Boolean(rule.value?.length),
    )
  );
}

/**
 * One group of rules, editable, nesting into itself.
 *
 * Depth is capped at what the server accepts; in practice one nested group
 * — "in Sheffield, and either spent over 100 or on the pro plan" — is as
 * deep as a real mailing goes.
 */
function RuleGroupEditor({
  group,
  fields,
  depth,
  onChange,
  onRemove,
}: {
  group: SegmentGroup;
  fields: SegmentField[];
  depth: number;
  onChange: (next: SegmentGroup) => void;
  onRemove?: () => void;
}) {
  const setRule = (i: number, next: SegmentRule | SegmentGroup) =>
    onChange({
      ...group,
      rules: group.rules.map((rule, at) => (at === i ? next : rule)),
    });
  const dropRule = (i: number) =>
    onChange({ ...group, rules: group.rules.filter((_, at) => at !== i) });

  const kindOf = (field: string) =>
    fields.find((f) => f.field === field)?.kind ?? "string";
  const choicesFor = (field: string) => [
    ...(kindOf(field) === "number" ? NUMBER_CHOICES : STRING_CHOICES),
    ...(field.startsWith("attribs.") ? PRESENCE_CHOICES : []),
  ];

  const firstField = fields[0]?.field ?? "email";

  return (
    <div
      className={depth > 0 ? "rounded border p-2" : ""}
      style={depth > 0 ? { borderColor: "var(--border)" } : undefined}
    >
      <div className="mb-2 flex items-center gap-(--gap-toolbar) text-sm">
        <Select
          value={group.match}
          className="w-auto"
          aria-label="Match"
          onChange={(e) =>
            onChange({ ...group, match: e.target.value as "all" | "any" })
          }
        >
          <option value="all">All of these</option>
          <option value="any">Any of these</option>
        </Select>
        {onRemove ? (
          <button
            type="button"
            className="link-muted ml-auto text-sm"
            onClick={onRemove}
          >
            Remove group
          </button>
        ) : null}
      </div>

      <div className="flex flex-col gap-(--gap-toolbar)">
        {group.rules.map((rule, i) =>
          isRuleGroup(rule) ? (
            <RuleGroupEditor
              // Index keys: rules have no ids, and the list is small and
              // edited in place, never reordered.
              key={`group-${String(i)}`}
              group={rule}
              fields={fields}
              depth={depth + 1}
              onChange={(next) => setRule(i, next)}
              onRemove={() => dropRule(i)}
            />
          ) : (
            <Toolbar key={`rule-${String(i)}`}>
              <Select
                value={rule.field}
                className="w-auto"
                aria-label="Field"
                onChange={(e) => {
                  const field = e.target.value;
                  const ops = choicesFor(field);
                  const op = ops.some((o) => o.op === rule.op)
                    ? rule.op
                    : (ops[0]?.op ?? "is");
                  setRule(i, { ...rule, field, op });
                }}
              >
                {fields.map((f) => (
                  <option key={f.field} value={f.field}>
                    {f.label}
                  </option>
                ))}
              </Select>
              <Select
                value={rule.op}
                className="w-auto"
                aria-label="Comparison"
                onChange={(e) => setRule(i, { ...rule, op: e.target.value })}
              >
                {choicesFor(rule.field).map((choice) => (
                  <option key={choice.op} value={choice.op}>
                    {choice.label}
                  </option>
                ))}
              </Select>
              {rule.op === "exists" || rule.op === "missing" ? null : (
                <Input
                  value={rule.value ?? ""}
                  className="w-40"
                  aria-label="Value"
                  placeholder={
                    kindOf(rule.field) === "number" ? "100" : "Sheffield"
                  }
                  onChange={(e) =>
                    setRule(i, { ...rule, value: e.target.value })
                  }
                />
              )}
              <button
                type="button"
                className="link-muted text-sm"
                onClick={() => dropRule(i)}
              >
                Remove
              </button>
            </Toolbar>
          ),
        )}
      </div>

      <div className="mt-2 flex gap-(--gap-toolbar) text-sm">
        <button
          type="button"
          className="link-muted"
          onClick={() =>
            onChange({
              ...group,
              rules: [
                ...group.rules,
                { field: firstField, op: "is", value: "" },
              ],
            })
          }
        >
          + Rule
        </button>
        {depth < 2 ? (
          <button
            type="button"
            className="link-muted"
            onClick={() =>
              onChange({
                ...group,
                rules: [
                  ...group.rules,
                  {
                    match: "all",
                    rules: [{ field: firstField, op: "is", value: "" }],
                  },
                ],
              })
            }
          >
            + Group
          </button>
        ) : null}
      </div>
    </div>
  );
}

function SegmentForm({
  segment,
  onDone,
}: {
  segment?: Segment;
  onDone: () => void;
}) {
  const [name, setName] = useState(segment?.name ?? "");
  const [definition, setDefinition] = useState<SegmentGroup>(
    segment?.definition ?? {
      match: "all",
      rules: [{ field: "email", op: "contains", value: "" }],
    },
  );

  const fields = useQuery({
    queryKey: ["newsletter", "segment-fields"],
    queryFn: () =>
      api<{ fields: SegmentField[] }>("/api/newsletter/segments/fields"),
  });

  const complete = segmentComplete(definition);
  /**
   * The number that makes the builder trustworthy: how many people this
   * would actually reach — counted by the same query a send selects with,
   * consent applied, so it is the send's number and not an estimate.
   */
  const count = useQuery({
    queryKey: ["newsletter", "segment-preview", JSON.stringify(definition)],
    queryFn: () =>
      api<{ total: number }>("/api/newsletter/segments/preview", {
        method: "POST",
        body: JSON.stringify({ definition }),
      }),
    enabled: complete,
  });

  const save = useMutation({
    mutationFn: () =>
      api(
        segment
          ? `/api/newsletter/segments/${segment.id}`
          : "/api/newsletter/segments",
        {
          method: segment ? "PATCH" : "POST",
          body: JSON.stringify({ name, definition }),
        },
      ),
    onSuccess: onDone,
  });

  return (
    <Card>
      <SectionHeading>{segment ? segment.name : "New segment"}</SectionHeading>
      <div className="flex flex-col gap-(--gap-stack) mt-2">
        {/* The name and every rule were typeable for a reader; saved on
            `newsletter:["update"]`, or `["create"]` for a new one. The
            count below is a read and stays live. */}
        <Writable
          needs={
            segment ? { newsletter: ["update"] } : { newsletter: ["create"] }
          }
          className="flex flex-col gap-(--gap-stack)"
        >
          <Field label="Name" hint="How campaigns will refer to it.">
            <Input
              value={name}
              className="max-w-sm"
              onChange={(e) => setName(e.target.value)}
            />
          </Field>

          {fields.isLoading ? (
            <Loading />
          ) : (
            <RuleGroupEditor
              group={definition}
              fields={fields.data?.fields ?? []}
              depth={0}
              onChange={setDefinition}
            />
          )}
        </Writable>

        <p className="text-sm" style={muted}>
          {complete
            ? count.isFetching
              ? "Counting…"
              : count.data
                ? `This would reach ${count.data.total} ${
                    count.data.total === 1 ? "person" : "people"
                  } right now. Anyone who unsubscribed, bounced away or never confirmed is already left out.`
                : ""
            : "Finish the rules to see how many people this reaches."}
        </p>
        {count.error ? <ErrorNote error={count.error} /> : null}
        {save.error ? <ErrorNote error={save.error} /> : null}

        <Toolbar className="justify-end">
          <Button variant="secondary" onClick={onDone}>
            Close
          </Button>
          <Button
            needs={
              segment ? { newsletter: ["update"] } : { newsletter: ["create"] }
            }
            onClick={() => save.mutate()}
            disabled={!name.trim() || !complete || save.isPending}
          >
            {save.isPending ? "Saving…" : "Save"}
          </Button>
        </Toolbar>
      </div>
    </Card>
  );
}

/** A rule tree said back in words, for the list screen. */
function describeSegment(group: SegmentGroup): string {
  const parts = group.rules.map((rule) =>
    isRuleGroup(rule)
      ? `(${describeSegment(rule)})`
      : `${rule.field.replace(/^attribs\./, "")} ${rule.op.replace(/_/g, " ")}${
          rule.value !== undefined &&
          rule.op !== "exists" &&
          rule.op !== "missing"
            ? ` ${rule.value}`
            : ""
        }`,
  );
  return parts.join(group.match === "any" ? " or " : " and ");
}

function Segments() {
  const qc = useQueryClient();
  const [editing, setEditing] = useState<Segment | null>(null);
  const [adding, setAdding] = useState(false);

  const state = useListState({ sort: "name", order: "asc" });
  const { rows, total, paginated, isLoading, error } =
    listUi.useListQuery<Segment>("newsletter/segments", state);

  const refresh = () => {
    qc.invalidateQueries({ queryKey: ["newsletter/segments"] });
    // The campaign editor's "only those matching" picker keys itself the
    // split way, which the joined key above cannot reach.
    qc.invalidateQueries({ queryKey: ["newsletter", "segments"] });
  };

  const remove = useMutation({
    mutationFn: (id: string) =>
      api(`/api/newsletter/segments/${id}`, { method: "DELETE" }),
    onSuccess: refresh,
  });

  if (isLoading) return <Loading />;
  if (error) return <ErrorNote error={error} />;

  return (
    <Page>
      <PageActions>
        {/* Opened the rule builder for a reader; a segment posts on
            `newsletter:["create"]`. */}
        <Button
          needs={{ newsletter: ["create"] }}
          onClick={() => setAdding(true)}
        >
          + New
        </Button>
      </PageActions>

      <SectionHeading>Segments ({total})</SectionHeading>
      <p className="text-sm" style={muted}>
        A segment narrows a campaign to the people who match its rules. It only
        ever chooses among people who can be written to — nobody who
        unsubscribed or bounced away can be reached through one.
      </p>

      <Toolbar>
        <Input
          value={state.q}
          placeholder="Search segments"
          aria-label="Search segments"
          onChange={(e) => state.setQ(e.target.value)}
          className="max-w-sm"
        />
        <SortMenu
          state={state}
          fields={[
            { field: "name", label: "Name", order: "asc" },
            { field: "createdAt", label: "Created", order: "desc" },
          ]}
        />
      </Toolbar>

      {rows.length === 0 ? (
        <Empty title={state.q ? "Nothing matches" : "No segments yet"}>
          {state.q
            ? "Try a different search."
            : "A segment picks who a campaign goes to — customers in one city, everyone who spent over a figure — using what you already know about your subscribers."}
        </Empty>
      ) : (
        <>
          <Table headers={["Name", "Rules", "Created", ""]}>
            {rows.map((segment) => (
              <Row key={segment.id}>
                <td className="font-medium">{segment.name}</td>
                <td className="text-sm" style={muted}>
                  {describeSegment(segment.definition)}
                </td>
                <td className="text-sm" style={muted}>
                  {formatDate(segment.createdAt)}
                </td>
                <td>
                  <button
                    type="button"
                    className="link-muted text-sm"
                    onClick={() => setEditing(segment)}
                  >
                    {/* "View" to a reader: the rules open dimmed. */}
                    {may("newsletter", "update") ? "Edit" : "View"}
                  </button>
                  {/* Not asked: a segment owns nothing, and the server
                      refuses while any campaign still means to use it. What
                      goes is the rule printed beside it. */}
                  <MenuItem
                    className="ml-2 link-danger text-sm w-auto p-0"
                    needs={{ newsletter: ["delete"] }}
                    onClick={() => remove.mutate(segment.id)}
                  >
                    Delete
                  </MenuItem>
                </td>
              </Row>
            ))}
          </Table>
          {paginated ? <Pagination state={state} total={total} /> : null}
        </>
      )}
      {remove.error ? <ErrorNote error={remove.error} /> : null}

      {adding || editing ? (
        <SegmentForm
          segment={editing ?? undefined}
          onDone={() => {
            setAdding(false);
            setEditing(null);
            refresh();
          }}
        />
      ) : null}
    </Page>
  );
}

function Campaigns() {
  const qc = useQueryClient();
  const [openId, setOpenId] = useState<string | null>(null);
  const [name, setName] = useState("");

  // Matches the server's own default when no sort is sent at all: no status
  // filter and newest-created first, which is what the old screen opened to.
  const state = useListState({ sort: "createdAt", order: "desc" });
  const { rows, total, paginated, isLoading, error } =
    listUi.useListQuery<Campaign>("newsletter/campaigns", state, {
      // A campaign is flipped to "finished" by the send job, not by
      // anything done on this screen, so nothing here would otherwise ask
      // again to find out it happened — the status would sit stale on
      // whichever tab it was showing on when the send ended. Conditional on
      // the page's own last-fetched rows, the same status this screen
      // already reads to badge and tab each one, so watching costs nothing
      // extra once nothing is actually sending.
      //
      // Only this page's rows, now that the list is paginated — the "Going
      // out" tab is safe regardless, since the server already filters it to
      // running campaigns and any row on page one is a match, but on the
      // default tab a business with more than twenty-five campaigns could
      // have a running send sorted past page one, and it would go unpolled.
      refetchInterval: (query) => {
        const campaigns = query.state.data?.campaigns as Campaign[] | undefined;
        return campaigns?.some((c) => c.status === "running") ? 5_000 : false;
      },
    });
  const status = state.filters.status ?? "";

  const refresh = () =>
    qc.invalidateQueries({ queryKey: ["newsletter/campaigns"] });

  const create = useMutation({
    mutationFn: () =>
      api<{ campaign: Campaign }>("/api/newsletter/campaigns", {
        method: "POST",
        body: JSON.stringify({ name, subject: name }),
      }),
    onSuccess: (made) => {
      setName("");
      refresh();
      setOpenId(made.campaign.id);
    },
  });

  /**
   * What can be done to a campaign from the row it is on.
   *
   * Written out rather than generated from a list of paths: a helper that
   * calls useMutation is a hook called from a function, which is stable only
   * as long as nobody puts a condition around it. Four lines of repetition
   * beats a rule that holds by accident.
   */
  const start = useMutation({
    mutationFn: (id: string) =>
      api(`/api/newsletter/campaigns/${id}/send`, { method: "POST" }),
    onSuccess: refresh,
  });
  const pause = useMutation({
    mutationFn: (id: string) =>
      api(`/api/newsletter/campaigns/${id}/pause`, { method: "POST" }),
    onSuccess: refresh,
  });
  const cancel = useMutation({
    mutationFn: (id: string) =>
      api(`/api/newsletter/campaigns/${id}/cancel`, { method: "POST" }),
    onSuccess: refresh,
  });
  const clone = useMutation({
    mutationFn: (id: string) =>
      api(`/api/newsletter/campaigns/${id}/duplicate`, { method: "POST" }),
    onSuccess: refresh,
  });
  /**
   * Removing one, which is not the same as cancelling it.
   *
   * Cancel stops a send and leaves the campaign and its figures behind, which
   * is right for something that went out. A draft written by mistake is the
   * other case, and there was no way to get rid of one — the route has always
   * been there, refusing only to delete a campaign that is mid-send.
   */
  const remove = useMutation({
    mutationFn: (id: string) =>
      api(`/api/newsletter/campaigns/${id}`, { method: "DELETE" }),
    onSuccess: refresh,
  });

  if (isLoading) return <Loading />;
  if (error) return <ErrorNote error={error} />;

  const open = rows.find((c) => c.id === openId);
  if (open) {
    return (
      <CampaignEditor
        campaign={open}
        onDone={() => {
          setOpenId(null);
          refresh();
        }}
      />
    );
  }

  return (
    <Page>
      <Tabs
        tabs={CAMPAIGN_TABS}
        active={status}
        onChange={(id) => state.setFilter({ status: id || undefined })}
      />

      <Toolbar>
        <Input
          value={state.q}
          className="w-56"
          placeholder="Name or subject"
          aria-label="Search campaigns"
          onChange={(e) => state.setQ(e.target.value)}
        />
        <SortMenu
          state={state}
          fields={[
            { field: "createdAt", label: "Created", order: "desc" },
            { field: "name", label: "Name", order: "asc" },
            { field: "status", label: "Status", order: "asc" },
            { field: "sendAt", label: "Send date", order: "desc" },
          ]}
        />
      </Toolbar>

      <Toolbar>
        <Field label="New campaign">
          {/* Typeable for a reader; it only feeds "Write it", on
              `newsletter:["create"]`. */}
          <Input
            needs={{ newsletter: ["create"] }}
            value={name}
            className="w-64"
            placeholder="March news"
            onChange={(e) => setName(e.target.value)}
          />
        </Field>
        <Button
          needs={{ newsletter: ["create"] }}
          onClick={() => create.mutate()}
          disabled={!name.trim() || create.isPending}
        >
          Write it
        </Button>
      </Toolbar>
      {create.error ? <ErrorNote error={create.error} /> : null}

      {rows.length === 0 ? (
        <Empty
          title={
            state.q || state.hasFilters
              ? "Nothing matches"
              : "Nothing written yet"
          }
        >
          {state.q || state.hasFilters
            ? "Try a different search, or another status."
            : "A campaign is one letter to one or more lists. Nothing goes out until you send it."}
        </Empty>
      ) : (
        // The reference's column order, and it is the right one: status
        // first, because "what is this campaign doing" is the question the
        // screen is opened to answer. Name, who it goes to, when things
        // happened, and what came of it.
        <>
          <Table
            headers={["Status", "Name", "Lists", "Timestamps", "Stats", ""]}
          >
            {rows.map((campaign) => (
              <Row key={campaign.id}>
                <td className="py-2 align-top">
                  <StatusBadge status={campaign.status} />
                  {/* When it is going out, or when it went. A scheduled
                    campaign whose date is not on the row is a campaign
                    somebody has to open to find out about. */}
                  {campaign.status === "scheduled" && campaign.sendAt ? (
                    <span className="mt-1 block text-xs" style={muted}>
                      {formatDate(campaign.sendAt)}
                    </span>
                  ) : null}
                  {campaign.finishedAt ? (
                    <span className="mt-1 block text-xs" style={muted}>
                      {formatDate(campaign.finishedAt)}
                    </span>
                  ) : null}
                  {/* A campaign that stopped itself says so here. "Paused"
                      alone sends somebody hunting through logs for a mail
                      server that stopped answering an hour ago. */}
                  {campaign.pausedReason ? (
                    <span
                      className="mt-1 block text-xs"
                      style={{ color: "var(--text-danger)" }}
                    >
                      {campaign.pausedReason}
                    </span>
                  ) : null}
                </td>
                <td className="align-top">
                  <button
                    type="button"
                    className="link font-medium"
                    onClick={() => setOpenId(campaign.id)}
                  >
                    {campaign.name}
                  </button>
                  <span className="block text-xs" style={muted}>
                    {campaign.subject}
                  </span>
                </td>
                <td className="align-top" style={muted}>
                  {campaign.lists.length === 0 ? (
                    "none yet"
                  ) : (
                    <span className="flex flex-col gap-(--gap-tight)">
                      {campaign.lists.map((l) => (
                        <span key={l.id} className="block text-sm">
                          {l.name}
                        </span>
                      ))}
                    </span>
                  )}
                </td>
                <td className="align-top text-xs" style={muted}>
                  <span className="block">
                    <strong>Created</strong> {formatDate(campaign.createdAt)}
                  </span>
                  {campaign.startedAt ? (
                    <span className="block">
                      <strong>Started</strong> {formatDate(campaign.startedAt)}
                    </span>
                  ) : null}
                  {campaign.finishedAt ? (
                    <span className="block">
                      <strong>Ended</strong> {formatDate(campaign.finishedAt)}
                    </span>
                  ) : null}
                </td>
                <td className="align-top text-xs" style={muted}>
                  {/* Sent as a fraction while it runs: "305 of 348" is progress,
                    and 305 alone is a number nobody can place. */}
                  <span className="block">
                    <strong>Sent</strong>{" "}
                    {campaign.status === "running"
                      ? `${campaign.sent} of ${campaign.toSend}`
                      : campaign.sent || "—"}
                  </span>
                  <span className="block">
                    <strong>Views</strong> {campaign.views}
                  </span>
                  <span className="block">
                    <strong>Clicks</strong> {campaign.clicks}
                  </span>
                </td>
                <td className="text-right align-top">
                  <span className="flex flex-col items-end gap-(--gap-tight)">
                    {/*
                    Every one of these carries the campaign's name, because the
                    word on it is the same on every row: eight campaigns means
                    eight controls called "Cancel" and eight called "Delete",
                    and the one thing a reader needs is which campaign.

                    The reference's row actions, and the reason they belong on
                    the row: starting, stopping and checking a campaign are the
                    things somebody does from the overview, and putting them
                    behind the editor meant opening a record to press one button.
                  */}
                    <span className="flex flex-wrap justify-end gap-(--gap-toolbar) text-sm">
                      {campaign.status === "draft" ||
                      campaign.status === "scheduled" ? (
                        <MenuItem
                          className="link-muted w-auto p-0"
                          needs={{ newsletter: ["send"] }}
                          aria-label={`Start sending ${campaign.name}`}
                          onClick={() => start.mutate(campaign.id)}
                        >
                          Start
                        </MenuItem>
                      ) : null}
                      {campaign.status === "running" ? (
                        <MenuItem
                          className="link-muted w-auto p-0"
                          needs={{ newsletter: ["send"] }}
                          aria-label={`Pause ${campaign.name}`}
                          onClick={() => pause.mutate(campaign.id)}
                        >
                          Pause
                        </MenuItem>
                      ) : null}
                      {campaign.status !== "finished" &&
                      campaign.status !== "cancelled" ? (
                        <MenuItem
                          className="link-muted w-auto p-0"
                          needs={{ newsletter: ["send"] }}
                          aria-label={`Cancel ${campaign.name}`}
                          onClick={() => cancel.mutate(campaign.id)}
                        >
                          Cancel
                        </MenuItem>
                      ) : null}
                      <a
                        className="link-muted"
                        href={`/api/newsletter/campaigns/${campaign.id}/preview`}
                        target="_blank"
                        rel="noreferrer"
                        aria-label={`Preview ${campaign.name}`}
                      >
                        Preview
                      </a>
                      <MenuItem
                        className="link-muted w-auto p-0"
                        needs={{ newsletter: ["create"] }}
                        aria-label={`Copy ${campaign.name}`}
                        onClick={() => clone.mutate(campaign.id)}
                      >
                        Copy
                      </MenuItem>
                      {/*
                      Not while it is going out: the server refuses that, and
                      "pause it before deleting it" is the answer either way.
                    */}
                      {campaign.status !== "running" ? (
                        <ConfirmButton
                          needs={{ newsletter: ["delete"] }}
                          danger
                          className="link-muted"
                          title={`Delete "${campaign.name}"?`}
                          message="Everything it sent goes with it: who it went to, who opened it and what they clicked. A campaign already out is the only record of that send, and no report anywhere will show it again."
                          confirmLabel="Delete it"
                          label={`Delete ${campaign.name}`}
                          onConfirm={() => remove.mutate(campaign.id)}
                        >
                          Delete
                        </ConfirmButton>
                      ) : null}
                    </span>
                    <Button
                      variant="secondary"
                      aria-label={`Open ${campaign.name}`}
                      onClick={() => setOpenId(campaign.id)}
                    >
                      Open
                    </Button>
                  </span>
                </td>
              </Row>
            ))}
          </Table>
          {paginated ? <Pagination state={state} total={total} /> : null}
        </>
      )}
      {/* "pause it before deleting it" is the one worth reading. */}
      {remove.error ? <ErrorNote error={remove.error} /> : null}
      {/* A refused send is the one a row cannot show by itself: the status
          stays "draft" either way, so without this the button looks ignored. */}
      {start.error ? <ErrorNote error={start.error} /> : null}
      {pause.error ? <ErrorNote error={pause.error} /> : null}
      {cancel.error ? <ErrorNote error={cancel.error} /> : null}
      {clone.error ? <ErrorNote error={clone.error} /> : null}
    </Page>
  );
}

/**
 * A stored moment as the Send-at box writes it: `2026-10-12T09:00`, on the
 * business's wall clock, because that is the clock the server reads a typed
 * time against. No zone, or one this browser cannot resolve, is UTC — as it is
 * on the server, and never the reader's own clock.
 */
function wallClockIn(moment: string, zone: string | null | undefined): string {
  const at = new Date(moment);
  if (Number.isNaN(at.getTime())) return "";
  const parts = (timeZone: string) =>
    new Intl.DateTimeFormat("en-US", {
      timeZone,
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
    }).formatToParts(at);
  let found: Intl.DateTimeFormatPart[];
  try {
    found = parts(zone || "UTC");
  } catch {
    found = parts("UTC");
  }
  const get = (type: string) => found.find((p) => p.type === type)?.value;
  return `${get("year")}-${get("month")}-${get("day")}T${get("hour")}:${get("minute")}`;
}

/**
 * Writing one, and sending it.
 *
 * The order is the order somebody does it in: who it is from and what it says,
 * then who gets it, then a test to one address, then send. The audience count
 * sits beside the list picker because it is the number that stops a business
 * sending to eleven thousand people when it meant eleven.
 */
function CampaignEditor({
  campaign,
  onDone,
}: {
  campaign: Campaign;
  onDone: () => void;
}) {
  const qc = useQueryClient();
  const [draft, setDraft] = useState(campaign);
  const [testTo, setTestTo] = useState("");
  /*
   * Null until somebody types. A campaign already scheduled opened with this
   * box empty and the button reading "Send it now", so opening one to fix a
   * typo and pressing it sent the campaign hours early. The box now shows the
   * time it is set for, on the business's clock.
   */
  const [typedSendAt, setSendAt] = useState<string | null>(null);
  const zone = useQuery({
    queryKey: ["newsletter", "business-zone"],
    enabled: Boolean(campaign.sendAt),
    queryFn: () => api<{ timezone?: string | null }>("/api/_meta"),
  });
  const sendAt =
    typedSendAt ??
    // Once the zone has answered, or failed to: a failed answer is UTC, as
    // it is on the server, rather than an empty box that reads "Send it now".
    (campaign.status === "scheduled" && campaign.sendAt && !zone.isLoading
      ? wallClockIn(campaign.sendAt, zone.data?.timezone)
      : "");

  const lists = useQuery({
    queryKey: ["newsletter", "lists"],
    // Same reason as the Subscribers filter: "Who gets it" needs every
    // unarchived list to choose from, not the first page of them.
    queryFn: async () => ({
      lists: await everyPage(
        async (page) =>
          (
            await api<{ lists: List[] }>(
              `/api/newsletter/lists?perPage=100&page=${page}`,
            )
          ).lists,
      ),
    }),
  });
  /**
   * The business's usual sender, so the two fields below can show it as the
   * thing they are overriding rather than as an empty box.
   */
  const settings = useQuery({
    queryKey: ["newsletter", "settings"],
    queryFn: () => api<{ settings: Settings }>("/api/newsletter/settings"),
  });
  const templates = useQuery({
    queryKey: ["newsletter", "templates"],
    queryFn: () => api<{ templates: Template[] }>("/api/newsletter/templates"),
  });
  const segments = useQuery({
    queryKey: ["newsletter", "segments"],
    // Every segment to choose from, the same way the list picker takes
    // every unarchived list rather than the first page of them.
    queryFn: async () => ({
      segments: await everyPage(
        async (page) =>
          (
            await api<{ segments: Segment[] }>(
              `/api/newsletter/segments?perPage=100&page=${page}`,
            )
          ).segments,
      ),
    }),
  });
  const audience = useQuery({
    queryKey: [
      "newsletter",
      "audience",
      campaign.id,
      draft.lists,
      draft.segmentId,
    ],
    queryFn: () =>
      api<{ total: number }>(
        `/api/newsletter/campaigns/${campaign.id}/audience`,
      ),
  });
  const stats = useQuery({
    queryKey: ["newsletter", "stats", campaign.id],
    queryFn: () =>
      api<{
        counts: {
          total: number;
          sent: number;
          pending: number;
          failed: number;
          bounced: number;
        };
        views: { total: number; people: number };
        clicks: { url: string; total: number }[];
        failures: (string | null)[];
      }>(`/api/newsletter/campaigns/${campaign.id}/stats`),
    enabled: campaign.status !== "draft",
    refetchInterval: campaign.status === "running" ? 5_000 : false,
  });

  const refresh = () => {
    // list-invalidation-ignore: campaign save, send and pause never write a subscriber or subscription row, so "newsletter/subscribers" has nothing to refresh here
    // list-invalidation-ignore: "who gets it" edits which lists a campaign targets, not who is on them, so "newsletter/lists" has nothing to refresh here either
    qc.invalidateQueries({ queryKey: ["newsletter"] });
    // Saving, sending and pausing a campaign never write to a subscriber or
    // a subscription, so the subscribers list has nothing to refresh here.
    // The campaigns list does — its cache key is the joined string
    // "newsletter/campaigns", which the broad key above no longer
    // prefix-matches now that it is on the shared list machinery.
    qc.invalidateQueries({ queryKey: ["newsletter/campaigns"] });
  };

  const save = useMutation({
    mutationFn: (patch: Record<string, unknown>) =>
      api(`/api/newsletter/campaigns/${campaign.id}`, {
        method: "PATCH",
        body: JSON.stringify(patch),
      }),
    onSuccess: refresh,
  });

  const test = useMutation({
    mutationFn: () =>
      api(`/api/newsletter/campaigns/${campaign.id}/test`, {
        method: "POST",
        body: JSON.stringify({ email: testTo }),
      }),
  });

  const send = useMutation({
    mutationFn: () =>
      api(`/api/newsletter/campaigns/${campaign.id}/send`, {
        method: "POST",
        body: JSON.stringify(sendAt ? { sendAt } : {}),
      }),
    onSuccess: () => {
      refresh();
      onDone();
    },
  });

  const pause = useMutation({
    mutationFn: () =>
      api(`/api/newsletter/campaigns/${campaign.id}/pause`, { method: "POST" }),
    onSuccess: () => {
      refresh();
      onDone();
    },
  });

  const editable = ["draft", "scheduled", "paused"].includes(campaign.status);

  return (
    <Page>
      <SectionHeading
        hint={<StatusBadge status={campaign.status} />}
        trailing={
          <Button variant="secondary" onClick={onDone}>
            Back to campaigns
          </Button>
        }
      >
        {campaign.name}
      </SectionHeading>

      {!editable ? (
        <Card>
          <p className="text-sm" style={muted}>
            {/* A campaign that has gone is a thing that happened. Editing the
                body of a running one means half the recipients received one
                letter and half received another. */}
            This campaign has been sent, so it can no longer be changed.
          </p>
        </Card>
      ) : null}

      <Card>
        <div className="grid gap-(--gap-toolbar) sm:grid-cols-2">
          <Field label="Name" hint="Only you see this.">
            <Input
              value={draft.name}
              needs={{ newsletter: ["update"] }}
              disabled={!editable}
              onChange={(e) => setDraft({ ...draft, name: e.target.value })}
              onBlur={() => save.mutate({ name: draft.name })}
            />
          </Field>
          <Field label="Subject" hint="What they see in their inbox.">
            <Input
              value={draft.subject}
              needs={{ newsletter: ["update"] }}
              disabled={!editable}
              onChange={(e) => setDraft({ ...draft, subject: e.target.value })}
              onBlur={() => save.mutate({ subject: draft.subject })}
            />
          </Field>
          <Field label="Letterhead">
            <Select
              value={draft.templateId ?? ""}
              needs={{ newsletter: ["update"] }}
              disabled={!editable}
              onChange={(e) => {
                setDraft({ ...draft, templateId: e.target.value || null });
                save.mutate({ templateId: e.target.value || null });
              }}
            >
              <option value="">Plain</option>
              {(templates.data?.templates ?? []).map((t) => (
                <option key={t.id} value={t.id}>
                  {t.name}
                </option>
              ))}
            </Select>
          </Field>
          {/**
           * Who it comes from, for this one campaign.
           *
           * Both columns have existed since the module was written, `PATCH`
           * has always taken them, `sending.ts` has always preferred the
           * address — and nothing could set either, which left the SMTP
           * round-robin by from-address decorative: a business with a server
           * per brand had one brand. The name half was worse than
           * unreachable. Nothing read it at all, so every message went out
           * as a bare address until the header was fixed alongside this.
           */}
          <Field
            label="From name"
            hint={`Leave it blank for ${settings.data?.settings.fromName || "the business's usual"}.`}
          >
            <Input
              value={draft.fromName ?? ""}
              needs={{ newsletter: ["update"] }}
              disabled={!editable}
              placeholder={settings.data?.settings.fromName ?? ""}
              onChange={(e) => setDraft({ ...draft, fromName: e.target.value })}
              onBlur={() => save.mutate({ fromName: draft.fromName })}
            />
          </Field>
          <Field
            label="From address"
            hint={`Leave it blank for ${settings.data?.settings.fromEmail || "the business's usual"}. Which mail server carries it is chosen from this.`}
          >
            <Input
              type="email"
              value={draft.fromEmail ?? ""}
              needs={{ newsletter: ["update"] }}
              disabled={!editable}
              placeholder={settings.data?.settings.fromEmail ?? ""}
              onChange={(e) =>
                setDraft({ ...draft, fromEmail: e.target.value })
              }
              onBlur={() => save.mutate({ fromEmail: draft.fromEmail })}
            />
          </Field>
          <Field
            label="On the public archive"
            hint="Readable without an inbox."
          >
            <Select
              value={draft.archive ? "yes" : "no"}
              needs={{ newsletter: ["update"] }}
              disabled={!editable}
              onChange={(e) => {
                const archive = e.target.value === "yes";
                setDraft({ ...draft, archive });
                save.mutate({ archive });
              }}
            >
              <option value="no">No</option>
              <option value="yes">Yes</option>
            </Select>
          </Field>
        </div>
      </Card>

      <Card>
        <SectionHeading>What it says</SectionHeading>
        <p className="mb-2 text-xs" style={muted}>
          {/* A placeholder somebody cannot discover is a placeholder nobody
              uses. */}
          You can use <code>{"{{ first_name }}"}</code>,{" "}
          <code>{"{{ name }}"}</code>, <code>{"{{ email }}"}</code>,{" "}
          <code>{"{{ business }}"}</code> and{" "}
          <code>{"{{ unsubscribe_url }}"}</code>. Anything else is left as you
          typed it.
        </p>
        <textarea
          className="w-full rounded border px-2 py-1.5 font-mono text-sm"
          rows={14}
          aria-label="What it says"
          disabled={!editable || !may("newsletter", "update")}
          title={may("newsletter", "update") ? undefined : REFUSED}
          value={draft.bodyHtml}
          onChange={(e) => setDraft({ ...draft, bodyHtml: e.target.value })}
          onBlur={() => save.mutate({ bodyHtml: draft.bodyHtml })}
        />
        {save.error ? <ErrorNote error={save.error} /> : null}
      </Card>

      <Card>
        <SectionHeading>Who gets it</SectionHeading>
        <div className="flex flex-wrap items-center gap-(--gap-toolbar)">
          {(lists.data?.lists ?? []).map((list) => (
            <label
              key={list.id}
              className="flex items-center gap-(--gap-tight) text-sm"
            >
              {/* Ticked for a reader with nothing to say why; the draft is
                  saved on `newsletter:["update"]`. */}
              <input
                type="checkbox"
                disabled={!editable || !may("newsletter", "update")}
                title={may("newsletter", "update") ? undefined : REFUSED}
                checked={draft.lists.some((l) => l.id === list.id)}
                onChange={() => {
                  const next = draft.lists.some((l) => l.id === list.id)
                    ? draft.lists.filter((l) => l.id !== list.id)
                    : [...draft.lists, { id: list.id, name: list.name }];
                  setDraft({ ...draft, lists: next });
                  save.mutate({ listIds: next.map((l) => l.id) });
                }}
              />
              {list.name}
              <span style={muted}>({list.confirmed})</span>
            </label>
          ))}
        </div>
        <div className="mt-3 max-w-sm">
          <Field
            label="Only those matching"
            hint="A segment narrows the send to the people its rules match."
          >
            <Select
              value={draft.segmentId ?? ""}
              needs={{ newsletter: ["update"] }}
              disabled={!editable}
              onChange={(e) => {
                const segmentId = e.target.value || null;
                setDraft({ ...draft, segmentId });
                save.mutate({ segmentId });
              }}
            >
              <option value="">Everyone on those lists</option>
              {(segments.data?.segments ?? []).map((segment) => (
                <option key={segment.id} value={segment.id}>
                  {segment.name}
                </option>
              ))}
            </Select>
          </Field>
        </div>
        {/* The number that stops a business sending to eleven thousand people
            when it meant eleven. */}
        <p className="mt-2 text-sm" style={muted}>
          This would reach {audience.data?.total ?? 0}{" "}
          {audience.data?.total === 1 ? "person" : "people"}.
        </p>
      </Card>

      {editable ? (
        <Card>
          <SectionHeading>Before it goes</SectionHeading>
          <Toolbar>
            <Field label="Send one copy to">
              {/* Typeable for a reader; a test send asks
                  `newsletter:["update"]`. */}
              <Input
                needs={{ newsletter: ["update"] }}
                type="email"
                className="w-64"
                value={testTo}
                placeholder="you@yourbusiness.com"
                onChange={(e) => setTestTo(e.target.value)}
              />
            </Field>
            <Button
              needs={{ newsletter: ["update"] }}
              variant="secondary"
              onClick={() => test.mutate()}
              disabled={!testTo.includes("@") || test.isPending}
            >
              {test.isPending ? "Sending…" : "Send a test"}
            </Button>
            {test.isSuccess ? (
              <span className="text-sm" style={muted}>
                sent
              </span>
            ) : null}
          </Toolbar>
          {test.error ? <ErrorNote error={test.error} /> : null}

          <Toolbar className="mt-4">
            <Field label="Send at" hint="Leave blank to send now.">
              {/* Typeable for a reader; sending asks `newsletter:["send"]`. */}
              <Input
                needs={{ newsletter: ["send"] }}
                type="datetime-local"
                className="w-56"
                value={sendAt}
                onChange={(e) => setSendAt(e.target.value)}
              />
            </Field>
            <Button
              needs={{ newsletter: ["send"] }}
              onClick={() => send.mutate()}
              disabled={
                send.isPending ||
                (audience.data?.total ?? 0) === 0 ||
                (typedSendAt === null && zone.isLoading)
              }
            >
              {sendAt ? "Schedule it" : "Send it now"}
            </Button>
          </Toolbar>
          {send.error ? <ErrorNote error={send.error} /> : null}
        </Card>
      ) : null}

      {campaign.status === "running" ? (
        <Card>
          <SectionHeading>Going out now</SectionHeading>
          <p className="text-sm" style={muted}>
            {campaign.sent} of {campaign.toSend} sent.
          </p>
          {/* A campaign going out with the wrong link has to be stoppable, and
              resumable once it is fixed. */}
          <div className="mt-2">
            <Button
              needs={{ newsletter: ["send"] }}
              variant="secondary"
              onClick={() => pause.mutate()}
            >
              Pause it
            </Button>
          </div>
          {pause.error ? <ErrorNote error={pause.error} /> : null}
        </Card>
      ) : null}

      {stats.data ? (
        <Card>
          <SectionHeading>What happened</SectionHeading>
          <div className="grid gap-(--gap-toolbar) sm:grid-cols-5">
            {[
              { label: "Sent", value: stats.data.counts.sent },
              { label: "Waiting", value: stats.data.counts.pending },
              { label: "Failed", value: stats.data.counts.failed },
              { label: "Bounced", value: stats.data.counts.bounced },
              { label: "Opened by", value: stats.data.views.people },
            ].map((figure) => (
              <StatFigure
                key={figure.label}
                label={figure.label}
                value={figure.value}
                size="sm"
              />
            ))}
          </div>

          {stats.data.clicks.length > 0 ? (
            <>
              <div className="mt-3">
                <SectionHeading level={3}>Links followed</SectionHeading>
              </div>
              <ul className="flex flex-col gap-(--gap-tight) text-sm">
                {stats.data.clicks.map((click) => (
                  <li key={click.url} className="flex gap-(--gap-toolbar)">
                    <span className="truncate">{click.url}</span>
                    <span className="ml-auto" style={muted}>
                      {click.total}
                    </span>
                  </li>
                ))}
              </ul>
            </>
          ) : null}

          {stats.data.failures.length > 0 ? (
            <>
              <div className="mt-3">
                <SectionHeading level={3}>Why some failed</SectionHeading>
              </div>
              <ul
                className="flex flex-col gap-(--gap-tight) text-xs"
                style={muted}
              >
                {stats.data.failures.map((failure) => (
                  <li key={failure}>{failure}</li>
                ))}
              </ul>
            </>
          ) : null}

          <Recipients campaignId={campaign.id} />
        </Card>
      ) : null}
    </Page>
  );
}

/**
 * Who it actually reached, one row per person.
 *
 * The figures above say four hundred sent and three failed. The question that
 * follows is always "which three", and the route answering it has existed
 * since the module was written with nothing calling it — so the answer was in
 * the database and nowhere a person could look.
 *
 * Closed by default: a campaign to four hundred people is four hundred rows,
 * and the summary is what somebody opens this screen for.
 */
function Recipients({ campaignId }: { campaignId: string }) {
  const [open, setOpen] = useState(false);
  const [status, setStatus] = useState("");
  // This feed's own endpoint deliberately has no total — counting every
  // message of every campaign was judged not worth the query — and both
  // listUi.useListQuery and listUi.Pagination require one. A plain counter
  // is the whole of what a totalless page can offer.
  // ui-drift-ignore: no total to page against, see above
  const [page, setPage] = useState(1);

  const messages = useQuery({
    queryKey: ["newsletter", "messages", campaignId, status, page],
    queryFn: () =>
      api<{
        messages: {
          id: string;
          status: string;
          sentAt: string | null;
          error: string | null;
          email: string;
          name: string | null;
        }[];
        page: number;
      }>(
        `/api/newsletter/campaigns/${campaignId}/messages?status=${encodeURIComponent(status)}&page=${page}`,
      ),
    enabled: open,
  });

  const rows = messages.data?.messages ?? [];

  return (
    <div className="mt-3 border-t pt-3" style={border}>
      <Toolbar>
        <Button
          variant="secondary"
          aria-expanded={open}
          onClick={() => setOpen(!open)}
        >
          {open ? "Hide who it went to" : "Who it went to"}
        </Button>
        {open ? (
          <Select
            aria-label="Who it went to, by status"
            value={status}
            onChange={(e) => {
              setStatus(e.target.value);
              // A filter that keeps the old page number lands on an empty
              // page and reads as "nothing matched".
              setPage(1);
            }}
          >
            <option value="">Everyone</option>
            <option value="sent">Sent</option>
            <option value="pending">Waiting</option>
            <option value="failed">Failed</option>
            <option value="bounced">Bounced</option>
          </Select>
        ) : null}
      </Toolbar>

      {open ? (
        messages.isLoading ? (
          <Loading />
        ) : messages.error ? (
          <ErrorNote error={messages.error} />
        ) : rows.length === 0 ? (
          <p className="mt-2 text-sm" style={muted}>
            Nobody on this page.
          </p>
        ) : (
          <div className="mt-2">
            <Table headers={["Who", "What happened", "When", "Why"]}>
              {rows.map((row) => (
                <Row key={row.id}>
                  <td className="px-3 py-2">
                    {row.name ? `${row.name} <${row.email}>` : row.email}
                  </td>
                  <td className="px-3 py-2">
                    <StatusBadge status={row.status} />
                  </td>
                  <td className="px-3 py-2">
                    {row.sentAt ? formatDate(row.sentAt) : ""}
                  </td>
                  <td className="px-3 py-2 text-xs" style={muted}>
                    {row.error ?? ""}
                  </td>
                </Row>
              ))}
            </Table>
            <Toolbar className="mt-2 items-center">
              <Button
                variant="secondary"
                onClick={() => setPage(Math.max(1, page - 1))}
                disabled={page === 1}
              >
                Back
              </Button>
              <span className="text-xs" style={muted}>
                Page {page}
              </span>
              {/* A hundred to a page, so a full page means there is another.
                  The route reports no total, and counting every message of
                  every campaign to draw one button is not worth the query. */}
              <Button
                variant="secondary"
                onClick={() => setPage(page + 1)}
                disabled={rows.length < 100}
              >
                Next
              </Button>
            </Toolbar>
          </div>
        )
      ) : null}
    </div>
  );
}

// --- templates ---------------------------------------------------------------

/** What each kind is called on screen. */
const TEMPLATE_KINDS: [string, string][] = [
  ["campaign", "Campaign / HTML"],
  ["transactional", "Transactional"],
];

const kindLabel = (kind: string) =>
  TEMPLATE_KINDS.find(([value]) => value === kind)?.[1] ?? kind;

/**
 * An HTML box with the line numbers beside it.
 *
 * Not a code editor — no colouring, no folding. The numbers are the part that
 * earns its place: when a preview comes out wrong the browser names a line,
 * and counting them by hand in a 200-line template is nobody's afternoon.
 */
function CodeBox({
  value,
  onChange,
}: {
  value: string;
  onChange: (next: string) => void;
}) {
  const gutter = useRef<HTMLDivElement>(null);
  const lines = value.split("\n").length;
  // The gutter and the text have to agree on this or the numbers drift down
  // the file — one shared value rather than two that look similar.
  const leading = { lineHeight: "1.5rem" };

  return (
    /*
     * The height lives on the box, not on the textarea. The gutter is as tall
     * as the file — thirty-three numbers is 800px — so a container sized by
     * its children stretched past the textarea and left the last eight numbers
     * counting empty space below it.
     */
    /*
     * The ring goes on the box because the textarea cannot carry one: it has
     * no border of its own and `outline-none` keeps the browser's off the
     * gutter's edge. Without this, Tab landed in the editor and nothing moved.
     */
    <div
      className="flex h-[52vh] overflow-hidden rounded border font-mono text-xs focus-within:outline-2 focus-within:outline-offset-2 focus-within:outline-(--brand-on-white-text)"
      style={border}
    >
      <div
        ref={gutter}
        aria-hidden
        className="h-full shrink-0 select-none overflow-hidden py-2 pr-2 pl-3 text-right"
        style={{ ...muted, ...leading }}
      >
        {Array.from({ length: lines }, (_, i) => (
          // Line numbers have no identity beyond their position, which is
          // exactly what the index is.
          // biome-ignore lint/suspicious/noArrayIndexKey: the index is the line
          <div key={i}>{i + 1}</div>
        ))}
      </div>
      <textarea
        spellCheck={false}
        className="h-full w-full resize-none bg-transparent py-2 pr-3 pl-2 outline-none"
        style={leading}
        value={value}
        aria-label="Raw HTML"
        onScroll={(e) => {
          if (gutter.current)
            gutter.current.scrollTop = e.currentTarget.scrollTop;
        }}
        onChange={(e) => onChange(e.target.value)}
      />
    </div>
  );
}

/**
 * The glyphs the template rows are drawn with.
 *
 * Core has an icon registry, but a module names an icon there in a string and
 * only the sidebar reads it — it is not on the runtime a module screen is
 * handed. Five outlines drawn here is smaller than either shipping an icon
 * library in this bundle or waiting for a Core release to reach every
 * instance. Same geometry as Core's: a 24 box, 1.75 stroke, currentColor, so
 * they sit beside the sidebar's without looking borrowed.
 */
const GLYPHS: Record<string, ReactNode> = {
  preview: (
    <>
      <path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7-10-7-10-7Z" />
      <circle cx="12" cy="12" r="3" />
    </>
  ),
  edit: (
    <>
      <path d="M12 20h9" />
      <path d="M16.5 3.5a2.121 2.121 0 0 1 3 3L7 19l-4 1 1-4Z" />
    </>
  ),
  copy: (
    <>
      <rect x="9" y="9" width="13" height="13" rx="2" />
      <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />
    </>
  ),
  default: (
    <>
      <circle cx="12" cy="12" r="10" />
      <path d="m9 12 2 2 4-4" />
    </>
  ),
  delete: (
    <>
      <path d="M3 6h18" />
      <path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6" />
      <path d="M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2" />
    </>
  ),
};

/**
 * One action on a row, as a picture.
 *
 * `title` is not decoration: an icon on its own says nothing to somebody who
 * has not met it before, and nothing at all to a screen reader.
 *
 * A disabled action stays on the row greyed out rather than disappearing. The
 * default template's Delete is the case that matters — a row that quietly has
 * one fewer button than the row above reads as a rendering fault, where a
 * greyed one reads as a rule.
 */
function IconButton({
  glyph,
  title,
  danger,
  disabled,
  needs,
  onClick,
}: {
  glyph: keyof typeof GLYPHS;
  title: string;
  danger?: boolean;
  disabled?: boolean;
  /**
   * The permission this button's route asks for, the way Core's `Button`
   * takes it.
   *
   * This is the module's own icon button rather than one from the kit, so it
   * did not get `needs` when every other control did — which left this row
   * half gated: the Delete beside these is a `ConfirmButton` and was, and the
   * two writes next to it were not.
   */
  needs?: Record<string, string[]>;
  onClick?: () => void;
}) {
  const blocked =
    needs &&
    !Object.entries(needs).every(([resource, actions]) =>
      actions.every((action) => may(resource, action)),
    )
      ? REFUSED
      : undefined;
  return (
    <button
      type="button"
      title={blocked ?? title}
      aria-label={title}
      disabled={disabled || blocked !== undefined}
      onClick={onClick}
      className="rounded p-1 disabled:cursor-not-allowed disabled:opacity-40"
      style={danger ? { color: "var(--text-danger)" } : muted}
    >
      <svg
        width="18"
        height="18"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.75"
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
      >
        {GLYPHS[glyph]}
      </svg>
    </button>
  );
}

/** The picture out of `IconButton`, for a trigger that is not one. */
function Glyph({ glyph }: { glyph: keyof typeof GLYPHS }) {
  return (
    <svg
      width="18"
      height="18"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.75"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      {GLYPHS[glyph]}
    </svg>
  );
}

/** What a template may say, listed on the editor so somebody can find them. */
const PLACEHOLDERS = [
  "business",
  "first_name",
  "name",
  "email",
  "subject",
  "unsubscribe_url",
  "preferences_url",
  "privacy_url",
  "archive_url",
];

/** What a template looks like as an email, rendered by the server. */
function TemplatePreview({
  draft,
  onClose,
}: {
  draft: { body: string; kind: string };
  onClose: () => void;
}) {
  const [html, setHtml] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);

  const load = useMutation({
    mutationFn: () =>
      api<{ html: string }>("/api/newsletter/templates/preview", {
        method: "POST",
        body: JSON.stringify(draft),
      }),
    onSuccess: (result) => setHtml(result.html),
    onError: () => setFailed(true),
  });

  // Rendered on the server through the same code the sender uses, so what is
  // in this frame is what arrives.
  if (!html && !failed && !load.isPending) load.mutate();

  return (
    <Dialog title="Preview" open onClose={onClose} size="xl">
      <div className="newsletter-wide" />
      {failed ? (
        <ErrorNote error={load.error} />
      ) : (
        <iframe
          title="Preview"
          className="h-[70vh] w-full rounded border bg-white"
          style={border}
          // No scripts, no forms, no navigation: this is somebody's HTML and
          // it is being rendered inside their own admin session.
          sandbox=""
          srcDoc={html ?? ""}
        />
      )}
      <Toolbar className="mt-3 justify-end">
        <Button variant="secondary" onClick={onClose}>
          Close
        </Button>
      </Toolbar>
    </Dialog>
  );
}

/**
 * Templates: the page a campaign is sent inside.
 *
 * One list, one editor. A template is a whole HTML document with
 * `{{ content }}` where the message goes — the shape a designer already knows
 * how to hand over, rather than a header box and a footer box that can only
 * ever produce a letterhead.
 */
function Templates() {
  const qc = useQueryClient();
  const [editing, setEditing] = useState<Template | "new" | null>(null);
  const [previewing, setPreviewing] = useState<Template | null>(null);

  const list = useQuery({
    queryKey: ["newsletter", "templates"],
    queryFn: () => api<{ templates: Template[] }>("/api/newsletter/templates"),
  });
  const refresh = () =>
    qc.invalidateQueries({ queryKey: ["newsletter", "templates"] });

  const copy = useMutation({
    mutationFn: (id: string) =>
      api(`/api/newsletter/templates/${id}/copy`, { method: "POST" }),
    onSuccess: refresh,
  });
  const makeDefault = useMutation({
    mutationFn: (id: string) =>
      api(`/api/newsletter/templates/${id}/default`, { method: "POST" }),
    onSuccess: refresh,
  });
  const remove = useMutation({
    mutationFn: (id: string) =>
      api(`/api/newsletter/templates/${id}`, { method: "DELETE" }),
    onSuccess: refresh,
  });

  if (list.isLoading) return <Loading />;
  // A call that failed is not a business with no templates. `?? []` says the
  // second when it means the first, and this screen then states it outright.
  if (list.error) return <ErrorNote error={list.error} />;
  const rows = list.data?.templates ?? [];

  return (
    <Page>
      <PageActions>
        {/* Opened a blank editor for a reader; a template posts on
            `newsletter:["create"]`. */}
        <Button
          needs={{ newsletter: ["create"] }}
          onClick={() => setEditing("new")}
        >
          New
        </Button>
      </PageActions>

      <SectionHeading>Templates ({rows.length})</SectionHeading>

      {/* The answer was already here and it was underneath the table, so a
          business with no templates got five column headings over a gap and
          then the sentence explaining the gap. */}
      {rows.length === 0 ? (
        <Empty title="No templates yet">
          A template is the page your campaigns are sent inside.
        </Empty>
      ) : (
        <Card className="p-0">
          <Table headers={["Name", "Type", "Created", "Updated", ""]}>
            {rows.map((template) => (
              <Row key={template.id}>
                <td className="py-2">
                  <button
                    type="button"
                    className="link text-left"
                    onClick={() => setEditing(template)}
                  >
                    {template.name}
                  </button>
                  {template.isDefault ? (
                    <span
                      className="ml-2 rounded border px-1.5 py-0.5 align-middle text-xs"
                      style={{ ...border, ...muted }}
                    >
                      Default
                    </span>
                  ) : null}
                  {template.subject ? (
                    <p className="text-xs" style={muted}>
                      {template.subject}
                    </p>
                  ) : null}
                </td>
                <td className="py-2">{kindLabel(template.kind)}</td>
                <td className="py-2">{formatDate(template.createdAt)}</td>
                <td className="py-2">{formatDate(template.updatedAt)}</td>
                <td className="py-2">
                  <span className="flex justify-end gap-(--gap-tight)">
                    <IconButton
                      glyph="preview"
                      title={`Preview ${template.name}`}
                      onClick={() => setPreviewing(template)}
                    />
                    {/* "View" to a reader: the editor is the only place the
                        HTML is shown, so it opens dimmed rather than shut. */}
                    <IconButton
                      glyph="edit"
                      title={`${may("newsletter", "update") ? "Edit" : "View"} ${template.name}`}
                      onClick={() => setEditing(template)}
                    />
                    <IconButton
                      glyph="copy"
                      title={`Make a copy of ${template.name}`}
                      needs={{ newsletter: ["create"] }}
                      onClick={() => copy.mutate(template.id)}
                    />
                    <IconButton
                      glyph="default"
                      title={
                        template.isDefault
                          ? `${template.name} is already the default`
                          : `Make ${template.name} the default`
                      }
                      disabled={template.isDefault}
                      needs={{ newsletter: ["update"] }}
                      onClick={() => makeDefault.mutate(template.id)}
                    />
                    <ConfirmButton
                      needs={{ newsletter: ["delete"] }}
                      danger
                      className="rounded p-1"
                      label={
                        template.isDefault
                          ? "The default cannot be deleted — hand the badge to another one first"
                          : `Delete ${template.name}`
                      }
                      disabled={template.isDefault}
                      title={`Delete "${template.name}"?`}
                      message="Campaigns already sent with it are unaffected. Drafts using it will send plain."
                      confirmLabel="Delete it"
                      onConfirm={() => remove.mutate(template.id)}
                    >
                      <Glyph glyph="delete" />
                    </ConfirmButton>
                  </span>
                </td>
              </Row>
            ))}
          </Table>
        </Card>
      )}

      {remove.error ? <ErrorNote error={remove.error} /> : null}
      {copy.error ? <ErrorNote error={copy.error} /> : null}
      {makeDefault.error ? <ErrorNote error={makeDefault.error} /> : null}

      {editing ? (
        <TemplateEditor
          template={editing === "new" ? null : editing}
          onClose={() => setEditing(null)}
          onSaved={() => {
            setEditing(null);
            refresh();
          }}
        />
      ) : null}

      {previewing ? (
        <TemplatePreview
          draft={{ body: previewing.body, kind: previewing.kind }}
          onClose={() => setPreviewing(null)}
        />
      ) : null}
    </Page>
  );
}

/** A starting point, so a new template is never an empty box. */
const STARTER = `<!doctype html>
<html>
  <head>
    <meta charset="utf-8">
    <title>{{ subject }}</title>
  </head>
  <body style="margin:0; padding:24px; background:#f0f1f3;">
    <table width="100%" cellpadding="0" cellspacing="0" border="0">
      <tr>
        <td align="center">
          <table width="560" cellpadding="0" cellspacing="0" border="0"
                 bgcolor="#ffffff" style="width:560px; max-width:560px;">
            <tr>
              <td style="padding:32px 6.25%;
                  font-family:Helvetica,Arial,sans-serif; font-size:16px;
                  line-height:26px; color:#000000;">
                {{ content }}
              </td>
            </tr>
            <tr>
              <td align="center" style="padding:0 6.25% 32px 6.25%;
                  font-family:Helvetica,Arial,sans-serif; font-size:12px;
                  color:#999999;">
                {{ business }} &nbsp;·&nbsp;
                <a href="{{ unsubscribe_url }}" style="color:#999999;">Unsubscribe</a> &nbsp;·&nbsp;
                <a href="{{ privacy_url }}" style="color:#999999;">Your data</a>
              </td>
            </tr>
          </table>
        </td>
      </tr>
    </table>
  </body>
</html>`;

/** The same, for a template that is the whole message rather than a wrapper. */
const TX_STARTER = `<!doctype html>
<html>
  <head>
    <meta charset="utf-8">
    <title>{{ subject }}</title>
  </head>
  <body style="margin:0; padding:24px; background:#ffffff;
        font-family:Helvetica,Arial,sans-serif; font-size:16px;
        line-height:26px; color:#000000;">
    <p>Hello {{ first_name }},</p>
    <p>Write the message here.</p>
    <p>{{ business }}</p>
  </body>
</html>`;

/**
 * Writing a template.
 *
 * A dialog rather than a page, because a template is edited against the list
 * it belongs to and comparing two of them means closing one.
 */
function TemplateEditor({
  template,
  onClose,
  onSaved,
}: {
  template: Template | null;
  onClose: () => void;
  onSaved: () => void;
}) {
  const [name, setName] = useState(template?.name ?? "");
  const [kind, setKind] = useState(template?.kind ?? "campaign");
  const [subject, setSubject] = useState(template?.subject ?? "");
  const [body, setBody] = useState(template?.body ?? STARTER);
  const [previewing, setPreviewing] = useState(false);

  const save = useMutation({
    mutationFn: () =>
      api(
        template
          ? `/api/newsletter/templates/${template.id}`
          : "/api/newsletter/templates",
        {
          method: template ? "PATCH" : "POST",
          body: JSON.stringify({ name, kind, subject, body }),
        },
      ),
    onSuccess: onSaved,
  });

  return (
    <>
      <Dialog
        title={template ? template.name : "New template"}
        open
        onClose={onClose}
        size="xl"
      >
        {/* `newsletter-wide` is read by this module's own stylesheet — see
            index.css — so the editor is wide on a host whose Dialog has no
            size prop yet. */}
        <div className="newsletter-wide flex flex-col gap-(--gap-stack)">
          {/* The name, type, subject and HTML were typeable for a reader;
              saved on `newsletter:["update"]`, or `["create"]` when new.
              Preview and Close stay outside, and live. */}
          <Writable
            needs={
              template ? { newsletter: ["update"] } : { newsletter: ["create"] }
            }
            className="flex flex-col gap-(--gap-stack)"
          >
            <div className="grid gap-(--gap-toolbar) sm:grid-cols-[minmax(0,1fr)_minmax(0,14rem)]">
              <Field label="Name">
                <Input value={name} onChange={(e) => setName(e.target.value)} />
              </Field>
              <Field label="Type">
                <Select
                  value={kind}
                  onChange={(e) => {
                    const next = e.target.value;
                    setKind(next);
                    /*
                     * The two kinds start from different HTML — one wraps a
                     * message, one is the message — and a transactional
                     * template carrying {{ content }} is refused on save. Only
                     * swapped while the starter is untouched: somebody's own
                     * work is never thrown away by a dropdown.
                     */
                    if (body === STARTER && next === "transactional") {
                      setBody(TX_STARTER);
                    }
                    if (body === TX_STARTER && next === "campaign") {
                      setBody(STARTER);
                    }
                  }}
                  disabled={Boolean(template)}
                >
                  {TEMPLATE_KINDS.map(([value, label]) => (
                    <option key={value} value={value}>
                      {label}
                    </option>
                  ))}
                </Select>
              </Field>
            </div>

            {kind === "transactional" ? (
              <Field
                label="Subject"
                hint="A campaign brings its own. This kind is sent by name, so it carries one."
              >
                <Input
                  value={subject}
                  onChange={(e) => setSubject(e.target.value)}
                />
              </Field>
            ) : null}

            <Field label="Raw HTML">
              <CodeBox value={body} onChange={setBody} />
            </Field>

            <p className="text-xs" style={muted}>
              {kind === "campaign" ? (
                <>
                  <code>{"{{ content }}"}</code> is where the campaign's message
                  goes, and it has to appear exactly once. Everything else can
                  go anywhere:{" "}
                </>
              ) : (
                <>You can use: </>
              )}
              {/*
              Joined rather than written out one after another: JSX swallows
              the whitespace between two elements on separate lines, and the
              list ran together into one word on the screen.
            */}
              {PLACEHOLDERS.map((name, i) => (
                <span key={name}>
                  {i > 0 ? ", " : ""}
                  <code>{`{{ ${name} }}`}</code>
                </span>
              ))}
              .
            </p>
          </Writable>

          {save.error ? <ErrorNote error={save.error} /> : null}

          <Toolbar className="justify-end">
            <Button variant="secondary" onClick={() => setPreviewing(true)}>
              Preview
            </Button>
            <Button variant="secondary" onClick={onClose}>
              Close
            </Button>
            <Button
              needs={
                template
                  ? { newsletter: ["update"] }
                  : { newsletter: ["create"] }
              }
              onClick={() => save.mutate()}
              disabled={!name.trim() || save.isPending}
            >
              {save.isPending ? "Saving…" : "Save"}
            </Button>
          </Toolbar>
        </div>
      </Dialog>

      {previewing ? (
        <TemplatePreview
          draft={{ body, kind }}
          onClose={() => setPreviewing(false)}
        />
      ) : null}
    </>
  );
}

// --- settings ----------------------------------------------------------------

/**
 * Every setting this module owns, grouped the way the reference groups them.
 *
 * Tabs rather than one long scroll, because these are five unrelated jobs: who
 * mail comes from, how hard it sends, what is recorded about people, what to
 * do about mail that comes back, and what the public can reach.
 *
 * What is deliberately absent is named rather than left out. The mail server,
 * sign-in and appearance are the platform's, and a screen that silently omits
 * them reads as one missing features rather than one drawing a boundary.
 */

interface SmtpServer {
  id: string;
  enabled: boolean;
  name: string | null;
  host: string;
  port: number;
  authProtocol: string;
  username: string | null;
  hasPassword: boolean;
  passwordHint: string | null;
  heloHost: string | null;
  tls: string;
  skipTlsVerify: boolean;
  maxConnections: number;
  idleTimeoutSeconds: number;
  waitTimeoutSeconds: number;
  retries: number;
  retryDelaySeconds: number;
  fromAddresses: string[];
  /** Added to every message this server carries. */
  customHeaders: Record<string, string>;
}

/** Ports and encryption the big providers actually want. */
const PROVIDERS: [string, Partial<SmtpServer>][] = [
  ["Gmail", { host: "smtp.gmail.com", port: 587, tls: "starttls" }],
  [
    "Amazon SES",
    { host: "email-smtp.us-east-1.amazonaws.com", port: 587, tls: "starttls" },
  ],
  ["Mailgun", { host: "smtp.mailgun.org", port: 587, tls: "starttls" }],
  ["Mailjet", { host: "in-v3.mailjet.com", port: 587, tls: "starttls" }],
  ["SendGrid", { host: "smtp.sendgrid.net", port: 587, tls: "starttls" }],
  ["Postmark", { host: "smtp.postmarkapp.com", port: 587, tls: "starttls" }],
];

/**
 * The mail servers campaigns go out through.
 *
 * Separate from the platform's mail on purpose, and the screen says why: a
 * campaign that draws complaints must not be able to take down the reputation
 * that carries password resets and invoices.
 */
function SmtpServers() {
  const qc = useQueryClient();
  const [adding, setAdding] = useState(false);
  const [tested, setTested] = useState<Record<string, string>>({});

  const data = useQuery({
    queryKey: ["newsletter", "smtp"],
    queryFn: () =>
      api<{ servers: SmtpServer[]; canStoreSecrets: boolean }>(
        "/api/newsletter/smtp",
      ),
  });
  const refresh = () =>
    qc.invalidateQueries({ queryKey: ["newsletter", "smtp"] });

  const remove = useMutation({
    mutationFn: (id: string) =>
      api(`/api/newsletter/smtp/${id}`, { method: "DELETE" }),
    onSuccess: refresh,
  });

  const test = useMutation({
    mutationFn: (id: string) =>
      api<{ ok: boolean }>(`/api/newsletter/smtp/${id}/test`, {
        method: "POST",
      }),
    onSuccess: (_r, id) =>
      setTested((was) => ({ ...was, [id]: "It answered." })),
    onError: (err, id) =>
      setTested((was) => ({
        ...was,
        [id]: err instanceof Error ? err.message : "It did not answer.",
      })),
  });

  if (data.isLoading) return <Loading />;
  if (data.error) return <ErrorNote error={data.error} />;

  const servers = data.data?.servers ?? [];

  return (
    <div className="flex flex-col gap-(--gap-stack)">
      <Card>
        <SectionHeading>Why this is not the platform's mail</SectionHeading>
        <p className="text-sm" style={muted}>
          Campaigns go out through these; password resets, invoices and every
          other message go through the platform's. Keeping them apart is the
          point — a campaign that draws complaints must not be able to damage
          the reputation carrying the mail a business cannot afford to lose, and
          bulk and transactional sending are usually bought from different
          providers with different limits anyway.
        </p>
        <p className="mt-2 text-sm" style={muted}>
          Leave this empty and campaigns use the platform's mail, which is the
          right answer for a business sending to a few hundred people.
        </p>
      </Card>

      {data.data?.canStoreSecrets === false ? (
        <Card>
          <Warning>
            This instance has no key to seal secrets with, so a mail password
            cannot be stored safely and will be refused. Set
            SENTRELLO_SECRET_KEY, or check BETTER_AUTH_SECRET is present.
          </Warning>
        </Card>
      ) : null}

      {servers.map((server) => (
        <Card key={server.id}>
          <SectionHeading
            hint={
              <>
                {server.host}:{server.port} · {server.tls}
                {server.enabled ? "" : " · disabled"}
              </>
            }
            trailing={
              <span className="flex gap-(--gap-toolbar) text-sm">
                <MenuItem
                  className="link-muted w-auto p-0"
                  needs={{ newsletter: ["update"] }}
                  disabled={test.isPending}
                  onClick={() => test.mutate(server.id)}
                >
                  Test connection
                </MenuItem>
                {/* Asked: the password is sealed and never shown, so there
                    is no putting this back from what is on screen. */}
                <ConfirmButton
                  needs={{ newsletter: ["update"] }}
                  danger
                  className="link-danger"
                  title={`Delete ${server.name || server.host}?`}
                  message="Campaigns sent from its addresses stop going out. The password was sealed when it was saved and cannot be read back, so setting this up again means having it to hand."
                  confirmLabel="Delete it"
                  onConfirm={() => remove.mutate(server.id)}
                >
                  Delete
                </ConfirmButton>
              </span>
            }
          >
            {server.name || server.host}
          </SectionHeading>

          {server.fromAddresses.length ? (
            <p className="mt-1 text-xs" style={muted}>
              Carries: {server.fromAddresses.join(", ")}
            </p>
          ) : (
            <p className="mt-1 text-xs" style={muted}>
              Carries anything not claimed by another server.
            </p>
          )}
          {server.hasPassword ? (
            <p className="mt-1 text-xs" style={muted}>
              Password set
              {server.passwordHint ? ` (${server.passwordHint})` : ""}
            </p>
          ) : null}
          {tested[server.id] ? (
            <p className="mt-2 text-sm">{tested[server.id]}</p>
          ) : null}

          <div className="mt-3">
            <SmtpForm server={server} onDone={refresh} />
          </div>
        </Card>
      ))}

      {adding ? (
        <Card>
          <SmtpForm
            onDone={() => {
              setAdding(false);
              refresh();
            }}
          />
        </Card>
      ) : (
        // Opened a blank server form for a reader; saving asks
        // `newsletter:["update"]`.
        <Button
          needs={{ newsletter: ["update"] }}
          onClick={() => setAdding(true)}
        >
          Add a mail server
        </Button>
      )}
      {remove.error ? <ErrorNote error={remove.error} /> : null}
    </div>
  );
}

/** One server's settings, new or existing. */
function SmtpForm({
  server,
  onDone,
}: {
  server?: SmtpServer;
  onDone: () => void;
}) {
  const [open2, setOpen2] = useState(!server);
  const [form, setForm] = useState<Record<string, unknown>>({
    enabled: server?.enabled ?? true,
    name: server?.name ?? "",
    host: server?.host ?? "",
    port: server?.port ?? 587,
    authProtocol: server?.authProtocol ?? "plain",
    username: server?.username ?? "",
    password: "",
    heloHost: server?.heloHost ?? "",
    tls: server?.tls ?? "starttls",
    skipTlsVerify: server?.skipTlsVerify ?? false,
    maxConnections: server?.maxConnections ?? 10,
    idleTimeoutSeconds: server?.idleTimeoutSeconds ?? 15,
    waitTimeoutSeconds: server?.waitTimeoutSeconds ?? 5,
    retries: server?.retries ?? 2,
    retryDelaySeconds: server?.retryDelaySeconds ?? 5,
    fromAddresses: (server?.fromAddresses ?? []).join("\n"),
    customHeaders: Object.entries(server?.customHeaders ?? {})
      .map(([k, v]) => `${k}: ${v}`)
      .join("\n"),
  });
  const set = (patch: Record<string, unknown>) =>
    setForm((was) => ({ ...was, ...patch }));

  const save = useMutation({
    mutationFn: () =>
      api(
        server ? `/api/newsletter/smtp/${server.id}` : "/api/newsletter/smtp",
        {
          method: server ? "PATCH" : "POST",
          body: JSON.stringify({
            ...form,
            fromAddresses: String(form.fromAddresses)
              .split(/[\n,]/)
              .map((x) => x.trim())
              .filter(Boolean),
            // `Name: value` a line, which is how a provider writes them down
            // and how anybody reading the box expects to type them. Split on
            // the first colon only: a header value may well contain one.
            customHeaders: Object.fromEntries(
              String(form.customHeaders)
                .split("\n")
                .map((line) => {
                  const at = line.indexOf(":");
                  return at === -1
                    ? null
                    : [line.slice(0, at).trim(), line.slice(at + 1).trim()];
                })
                .filter((pair): pair is [string, string] =>
                  Boolean(pair?.[0] && pair[1]),
                ),
            ),
          }),
        },
      ),
    onSuccess: onDone,
  });

  if (!open2) {
    return (
      <button
        type="button"
        className="link-muted text-sm"
        onClick={() => setOpen2(true)}
      >
        {/* "View" to a reader: the form opens dimmed. */}
        {may("newsletter", "update") ? "Edit settings" : "View settings"}
      </button>
    );
  }

  const num = (key: string, label: string, hint2: string) => (
    <Field label={label} hint={hint2}>
      <Input
        type="number"
        value={String(form[key])}
        onChange={(e) => set({ [key]: Number(e.target.value) || 0 })}
      />
    </Field>
  );

  return (
    <div className="flex flex-col gap-(--gap-stack)">
      {/* Every box, tick and preset was live for a reader; a server is saved
          on `newsletter:["update"]`. Close stays outside. */}
      <Writable
        needs={{ newsletter: ["update"] }}
        className="flex flex-col gap-(--gap-stack)"
      >
        {!server ? (
          <Toolbar>
            {PROVIDERS.map(([label, preset]) => (
              <Button
                key={label}
                variant="secondary"
                className="text-xs"
                onClick={() => set(preset as Record<string, unknown>)}
              >
                {label}
              </Button>
            ))}
          </Toolbar>
        ) : null}

        <div className="grid gap-(--gap-toolbar) sm:grid-cols-2">
          <Field label="Host" hint="The mail server's address.">
            <Input
              value={String(form.host)}
              placeholder="smtp.example.com"
              onChange={(e) => set({ host: e.target.value })}
            />
          </Field>
          <Field label="Port" hint="587 for STARTTLS, 465 for SSL/TLS.">
            <Input
              type="number"
              value={String(form.port)}
              onChange={(e) => set({ port: Number(e.target.value) || 587 })}
            />
          </Field>
          <Field label="Authentication">
            <Select
              value={String(form.authProtocol)}
              onChange={(e) => set({ authProtocol: e.target.value })}
            >
              <option value="plain">PLAIN</option>
              <option value="login">LOGIN</option>
              <option value="cram">CRAM-MD5</option>
              <option value="none">None</option>
            </Select>
          </Field>
          <Field label="Encryption" hint="STARTTLS is the usual answer.">
            <Select
              value={String(form.tls)}
              onChange={(e) => set({ tls: e.target.value })}
            >
              <option value="starttls">STARTTLS</option>
              <option value="tls">SSL/TLS</option>
              <option value="off">Off</option>
            </Select>
          </Field>
          <Field label="Username">
            <Input
              value={String(form.username)}
              onChange={(e) => set({ username: e.target.value })}
            />
          </Field>
          <Field
            label="Password"
            hint={
              server?.hasPassword
                ? "Leave empty to keep the one already stored."
                : "Sealed before it is written down."
            }
          >
            <Input
              type="password"
              value={String(form.password)}
              onChange={(e) => set({ password: e.target.value })}
            />
          </Field>
          <Field
            label="HELO hostname"
            hint="Optional. Some servers insist on a fully qualified name."
          >
            <Input
              value={String(form.heloHost)}
              onChange={(e) => set({ heloHost: e.target.value })}
            />
          </Field>
          <Field
            label="Name"
            hint="Optional. Lets a campaign ask for this server by name."
          >
            <Input
              value={String(form.name)}
              onChange={(e) => set({ name: e.target.value })}
            />
          </Field>
        </div>

        <Field
          label="From addresses or domains"
          hint="One per line. Only mail from these goes through this server. Leave empty and it carries anything. Two servers naming the same entry take turns."
        >
          <textarea
            rows={3}
            value={String(form.fromAddresses)}
            onChange={(e) => set({ fromAddresses: e.target.value })}
            className="w-full rounded border px-2 py-1.5 text-sm"
            style={{
              background: "var(--surface-raised)",
              borderColor: "var(--border)",
              color: "var(--text)",
            }}
          />
        </Field>

        <Field
          label="Extra headers"
          hint="One per line, as “Name: value”. Some providers need one to route or bill correctly — X-PM-Message-Stream for Postmark, X-SES-CONFIGURATION-SET for SES. Left empty, nothing is added."
        >
          <textarea
            rows={2}
            value={String(form.customHeaders)}
            placeholder="X-PM-Message-Stream: broadcast"
            onChange={(e) => set({ customHeaders: e.target.value })}
            className="w-full rounded border px-2 py-1.5 text-sm"
            style={{
              background: "var(--surface-raised)",
              borderColor: "var(--border)",
              color: "var(--text)",
            }}
          />
        </Field>

        <div className="grid gap-(--gap-toolbar) sm:grid-cols-3">
          {num("maxConnections", "Max connections", "At once, to this server.")}
          {num("retries", "Retries", "Per message, when one fails.")}
          {num("retryDelaySeconds", "Retry delay", "Seconds between tries.")}
          {num("waitTimeoutSeconds", "Connect timeout", "Seconds.")}
          {num("idleTimeoutSeconds", "Idle timeout", "Seconds.")}
        </div>

        <label className="flex items-center gap-(--gap-tight) text-sm">
          <input
            type="checkbox"
            checked={Boolean(form.enabled)}
            onChange={(e) => set({ enabled: e.target.checked })}
          />
          Enabled
        </label>
        <label className="flex items-center gap-(--gap-tight) text-sm">
          <input
            type="checkbox"
            checked={Boolean(form.skipTlsVerify)}
            onChange={(e) => set({ skipTlsVerify: e.target.checked })}
          />
          Skip TLS certificate check
        </label>
        <p className="text-xs" style={muted}>
          Leave that off. Skipping the check turns TLS into an encrypted
          conversation with somebody who may not be the mail server. It exists
          because a real provider will have a broken certificate one day.
        </p>
      </Writable>

      {save.error ? <ErrorNote error={save.error} /> : null}
      <Toolbar className="justify-end">
        {server ? (
          <Button variant="secondary" onClick={() => setOpen2(false)}>
            Close
          </Button>
        ) : null}
        <Button
          needs={{ newsletter: ["update"] }}
          onClick={() => save.mutate()}
          disabled={!String(form.host).trim() || save.isPending}
        >
          {save.isPending ? "Saving…" : "Save"}
        </Button>
      </Toolbar>
    </div>
  );
}

/**
 * Tidying up, with the numbers in front of somebody before they delete.
 *
 * Every button here destroys records. So each says how many rows it will
 * touch, each asks once, and the two that cannot be undone offer the export
 * first — "delete views older than a year" is otherwise a decision nobody can
 * check afterwards.
 */
function Maintenance() {
  const qc = useQueryClient();
  // The business's day, not the UTC one.
  const today = ui.businessToday();
  const monthsBack = (n: number) => ui.businessToday({ months: -n });

  const [who, setWho] = useState("orphans");
  const [subBefore, setSubBefore] = useState(monthsBack(1));
  const [statWhat, setStatWhat] = useState("all");
  const [statBefore, setStatBefore] = useState(monthsBack(12));
  const [exportWhat, setExportWhat] = useState("views");
  const [exportFrom, setExportFrom] = useState(monthsBack(12));
  const [said, setSaid] = useState<string | null>(null);

  const counts = useQuery({
    queryKey: ["newsletter", "maintenance"],
    queryFn: () =>
      api<{
        orphans: number;
        blocklisted: number;
        unconfirmed: number;
        views: number;
        clicks: number;
      }>("/api/newsletter/maintenance"),
  });
  const settings = useQuery({
    queryKey: ["newsletter", "settings"],
    queryFn: () => api<{ settings: Settings }>("/api/newsletter/settings"),
  });
  const refresh = () => {
    qc.invalidateQueries({ queryKey: ["newsletter", "maintenance"] });
    qc.invalidateQueries({ queryKey: ["newsletter", "dashboard"] });
    // Deleting orphaned or blocklisted subscribers, or stale unconfirmed
    // subscriptions, changes both of these — harmless to ask for on the
    // other panels' runs too, since nothing here can tell which button was
    // pressed from the response alone.
    qc.invalidateQueries({ queryKey: ["newsletter/subscribers"] });
    qc.invalidateQueries({ queryKey: ["newsletter/lists"] });
  };

  const run = useMutation({
    mutationFn: ({ path, body }: { path: string; body: unknown }) =>
      api<{ deleted?: number; ok?: boolean }>(
        `/api/newsletter/maintenance/${path}`,
        { method: "POST", body: JSON.stringify(body) },
      ),
    onSuccess: (res) => {
      setSaid(
        typeof res.deleted === "number"
          ? `${res.deleted} ${res.deleted === 1 ? "row" : "rows"} removed.`
          : "Done.",
      );
      refresh();
    },
    onError: (err) =>
      setSaid(err instanceof Error ? err.message : "That did not run."),
  });

  /**
   * A purge button and the question it asks before running.
   *
   * The question carries the count. A destructive button with no number
   * beside it asks somebody to guess whether they are removing four rows or
   * four hundred thousand.
   *
   * In the app's own dialog rather than the browser's. `window.confirm` reads
   * as the page having gone wrong, cannot say a word about what is about to
   * happen beyond one line of plain text, and looks like nothing else in the
   * product — which is the whole argument for having a kit.
   */
  const purge = (
    asks: string,
    warns: ReactNode,
    path: string,
    body: unknown,
  ) => (
    <ConfirmButton
      needs={{ newsletter: ["delete"] }}
      variant="secondary"
      danger
      // Three of these on the maintenance tab, all of them "Delete". The
      // question each one asks is what tells them apart.
      label={asks.replace(/\?$/, "")}
      title={asks}
      message={warns}
      confirmLabel="Delete them"
      disabled={run.isPending}
      onConfirm={() => run.mutate({ path, body })}
    >
      Delete
    </ConfirmButton>
  );

  if (counts.isLoading || settings.isLoading) return <Loading />;
  if (counts.error) return <ErrorNote error={counts.error} />;
  const n = counts.data;
  const vacuumOn = settings.data?.settings.vacuumEnabled ?? false;

  /**
   * A date, never in the future — there is nothing older than tomorrow.
   *
   * No hint under the control. A hint on one field in a row and not the next
   * makes the two different heights, and `items-end` then staggers the labels,
   * the boxes and the button onto three different lines. The explanation for
   * the whole row goes underneath it instead, where it reads as one sentence
   * rather than three fragments.
   */
  const dateField = (
    label: string,
    value: string,
    onChange: (v: string) => void,
  ) => (
    <Field label={label}>
      <Input
        type="date"
        max={today}
        value={value}
        onChange={(e) => onChange(e.target.value)}
      />
    </Field>
  );

  /**
   * The shape every panel here uses: pick what, pick when, do it.
   *
   * A grid rather than a wrapping flex row, so the columns line up across all
   * four panels — the eye reads down the "Data" column once instead of finding
   * it in a different place each time. The last track is empty on purpose: a
   * grid with no fraction anywhere gives its spare width to the button, and a
   * Delete stretched across half a card looks like a mistake. The spare width
   * goes there instead.
   */
  const row = (children: ReactNode) => (
    <div className="grid items-end gap-(--gap-toolbar) sm:grid-cols-[minmax(0,16rem)_minmax(0,12rem)_max-content_minmax(0,1fr)]">
      {children}
    </div>
  );

  /** Subscribers has no date, and its button still belongs in the third column. */
  const noDate = <div className="hidden sm:block" />;

  return (
    <div className="flex flex-col gap-(--gap-stack)">
      <p className="text-sm" style={muted}>
        Some of this takes a while on a large list, and none of it can be
        undone. The counts are what is there now.
      </p>

      <Card>
        <SectionHeading>Subscribers</SectionHeading>
        {row(
          <>
            <Field label="Data">
              <Select value={who} onChange={(e) => setWho(e.target.value)}>
                <option value="orphans">
                  Orphans — on no list ({n?.orphans ?? 0})
                </option>
                <option value="blocklisted">
                  Blocklisted ({n?.blocklisted ?? 0})
                </option>
              </Select>
            </Field>
            {noDate}
            {purge(
              who === "orphans"
                ? `Delete ${n?.orphans ?? 0} subscribers who are on no list?`
                : `Delete ${n?.blocklisted ?? 0} blocklisted subscribers?`,
              who === "orphans"
                ? "This cannot be undone."
                : "The record that they asked to stop goes with them, so a later import can put them back on the list.",
              "subscribers",
              { what: who },
            )}
          </>,
        )}
        <p className="mt-2 text-xs" style={muted}>
          {who === "orphans"
            ? "Somebody on no list receives nothing, because a campaign goes to lists."
            : "Removing these also removes the record that they asked to stop, so a later import can put them back. Usually worth keeping."}
        </p>
      </Card>

      <Card>
        <SectionHeading>Subscriptions</SectionHeading>
        {row(
          <>
            <Field label="Data">
              <Select value="unconfirmed" disabled>
                <option value="unconfirmed">
                  Unconfirmed opt-ins ({n?.unconfirmed ?? 0})
                </option>
              </Select>
            </Field>
            {dateField("Older than", subBefore, setSubBefore)}
            {purge(
              `Delete unconfirmed opt-ins from ${subBefore} or earlier?`,
              "The person stays — only the subscription goes, because they may be confirmed on another list.",
              "subscriptions",
              { before: subBefore },
            )}
          </>,
        )}
        <p className="mt-2 text-xs" style={muted}>
          Everything from that day or earlier. Somebody asked to join a double
          opt-in list and never clicked the email. The person stays — only the
          subscription goes, because they may be confirmed on another list.
        </p>
      </Card>

      <Card>
        <SectionHeading>Analytics</SectionHeading>
        {row(
          <>
            <Field label="Data">
              <Select
                value={statWhat}
                onChange={(e) => setStatWhat(e.target.value)}
              >
                <option value="all">All</option>
                <option value="views">Campaign views ({n?.views ?? 0})</option>
                <option value="clicks">Link clicks ({n?.clicks ?? 0})</option>
              </Select>
            </Field>
            {dateField("Older than", statBefore, setStatBefore)}
            {purge(
              `Delete ${statWhat === "all" ? "views and clicks" : statWhat} from ${statBefore} or earlier?`,
              "Past open rates will change, because the opens they were counted from are going.",
              "analytics",
              { what: statWhat, before: statBefore },
            )}
          </>,
        )}
        <p className="mt-2 text-xs" style={muted}>
          Everything from that day or earlier. These grow without limit — a few
          rows per message per campaign, kept forever. Take a copy first: the
          numbers on the dashboard and in Analytics come from these rows and
          will change.
        </p>
      </Card>

      <Card>
        <SectionHeading>Export</SectionHeading>
        {row(
          <>
            <Field label="Data">
              <Select
                value={exportWhat}
                onChange={(e) => setExportWhat(e.target.value)}
              >
                <option value="views">Campaign views</option>
                <option value="clicks">Link clicks</option>
              </Select>
            </Field>
            {dateField("From", exportFrom, setExportFrom)}
            <a
              className="inline-flex items-center rounded-md border px-3 py-1.5 text-sm"
              style={border}
              href={`/api/newsletter/maintenance/export.csv?what=${encodeURIComponent(exportWhat)}&from=${encodeURIComponent(exportFrom)}`}
            >
              Export
            </a>
          </>,
        )}
        <p className="mt-2 text-xs" style={muted}>
          Everything from that day onwards, as a CSV. Worth taking before
          deleting any of it.
        </p>
      </Card>

      <Card>
        <SectionHeading>Database</SectionHeading>
        <p className="mb-2 text-sm" style={muted}>
          Vacuuming reclaims the space deleted rows were using and refreshes the
          query planner's statistics for this module's tables. This is VACUUM
          ANALYZE, which readers and writers carry on through — not VACUUM FULL,
          which rewrites and locks the tables and is deliberately not offered.
        </p>
        <p className="mb-3 text-sm" style={{ color: "var(--text-warning)" }}>
          On a large database this is slow. Schedule it for a quiet hour, and
          expect a busy instance to feel it while it runs.
        </p>

        {vacuumOn ? (
          <>
            <p className="mb-2 text-sm" style={muted}>
              Scheduled {settings.data?.settings.vacuumInterval ?? "weekly"},
              and it can be run now.
            </p>
            <ConfirmButton
              needs={{ newsletter: ["update"] }}
              variant="secondary"
              title="Vacuum the newsletter tables now?"
              message="Nothing is deleted. Postgres reclaims the space rows already deleted were holding, which can take a while on a large table and makes the module slower while it runs."
              confirmLabel="Run it now"
              disabled={run.isPending}
              onConfirm={() => run.mutate({ path: "vacuum", body: {} })}
            >
              {run.isPending ? "Working…" : "Vacuum now"}
            </ConfirmButton>
          </>
        ) : (
          <p className="text-sm" style={muted}>
            Turn it on under <strong>Settings → Performance</strong> first, and
            choose how often. Off is the default on purpose: a button that
            vacuums without anybody having agreed to what it costs is a button
            pressed at the worst moment.
          </p>
        )}
      </Card>

      {said ? <p className="text-sm">{said}</p> : null}
    </div>
  );
}

/** What each section is called — for the strip, and for the heading when one
 * section is asked for by name. Two lists said this, in the same order, and a
 * section added to one and not the other is a tab with no name or a name with
 * no tab. */
const TAB_LABELS: Record<string, string> = {
  general: "General",
  performance: "Performance",
  privacy: "Privacy",
  smtp: "SMTP",
  bounces: "Bounces",
  maintenance: "Maintenance",
  public: "Public pages",
};

const SETTINGS_TABS = Object.entries(TAB_LABELS).map(([id, label]) => ({
  id,
  label,
}));

/**
 * The bounce table, readable at last.
 *
 * `newsletter.bounces` has been written on every bounce since the module
 * shipped and read back by nothing but a daily count on the dashboard. The
 * rules that blocklist and unsubscribe from it worked perfectly and
 * invisibly, which is the worst combination: a business could see that a
 * customer had stopped receiving mail and had no screen anywhere that could
 * say why.
 */
function BounceLog() {
  const state = useListState({ sort: "at", order: "desc" });
  const { rows, total, paginated, isLoading, error } = listUi.useListQuery<{
    id: string;
    at: string;
    kind: string;
    source: string;
    detail: string | null;
    email: string;
    status: string;
    campaign: string | null;
  }>("newsletter/bounces", state);

  if (isLoading) return <Loading />;
  if (error) return <ErrorNote error={error} />;

  return (
    <div className="flex flex-col gap-(--gap-stack)">
      <Toolbar>
        <Select
          value={state.filters.kind ?? ""}
          className="w-56"
          aria-label="Which kind of bounce"
          onChange={(e) =>
            state.setFilter({ kind: e.target.value || undefined })
          }
        >
          <option value="">Every kind</option>
          <option value="hard">Does not exist</option>
          <option value="soft">Temporary</option>
          <option value="complaint">Marked as spam</option>
        </Select>
      </Toolbar>
      {rows.length === 0 ? (
        <Empty title={state.hasFilters ? "None of that kind" : "Nothing yet"}>
          {state.hasFilters
            ? "Try another kind, or clear the filter."
            : "No mail has come back. Either nothing has been sent or every address is good."}
        </Empty>
      ) : (
        <>
          <Table
            headers={[
              "When",
              "Address",
              "What happened",
              "Campaign",
              "Reported by",
            ]}
          >
            {rows.map((row) => (
              <Row key={row.id}>
                <td className="py-2">{formatDate(row.at)}</td>
                <td>
                  {row.email}
                  {row.status === "blocklisted" ? (
                    <span className="block text-xs" style={muted}>
                      now blocklisted
                    </span>
                  ) : null}
                </td>
                <td>
                  <StatusBadge status={row.kind} />
                  {row.detail ? (
                    <span className="block text-xs" style={muted}>
                      {row.detail}
                    </span>
                  ) : null}
                </td>
                <td style={muted}>{row.campaign ?? "—"}</td>
                <td style={muted}>{row.source}</td>
              </Row>
            ))}
          </Table>
          {paginated ? <Pagination state={state} total={total} /> : null}
        </>
      )}
    </div>
  );
}

function SettingsPanel({ only }: { only?: string }) {
  const qc = useQueryClient();
  const [chosen, setChosen] = useState("general");
  const tab = only ?? chosen;
  const setTab = setChosen;
  const { data, isLoading, error } = useQuery({
    queryKey: ["newsletter", "settings"],
    queryFn: () => api<{ settings: Settings }>("/api/newsletter/settings"),
  });
  const [draft, setDraft] = useState<Settings | null>(null);

  const save = useMutation({
    mutationFn: (patch: Partial<Settings>) =>
      api("/api/newsletter/settings", {
        method: "PUT",
        body: JSON.stringify({ ...data?.settings, ...patch }),
      }),
    onSuccess: () => {
      setDraft(null);
      qc.invalidateQueries({ queryKey: ["newsletter", "settings"] });
    },
  });

  /**
   * Recording a bounce by hand.
   *
   * A business sending through its own SMTP server gets the bounce as an email
   * in somebody's inbox, and nothing tells this module about it. Every rule on
   * this tab then applies to a list that never learns an address is dead, and
   * a hard bounce sent to for ever is what gets a sending domain blocked.
   *
   * The route has always taken one, and nothing called it, so the only way to
   * mark an address was to have a provider that sends webhooks.
   */
  const [bounce, setBounce] = useState({ email: "", kind: "hard", detail: "" });

  /**
   * The provider's signing key, and the machine sending key.
   *
   * Both are write-only: the server stores one sealed and the other hashed,
   * and answers only with whether a key is set. The field here is always
   * empty, and the sending key is shown exactly once, when it is made.
   */
  const [webhookKey, setWebhookKey] = useState("");
  const saveWebhookKey = useMutation({
    mutationFn: () =>
      api("/api/newsletter/settings", {
        method: "PUT",
        body: JSON.stringify({ bounceWebhookKey: webhookKey.trim() }),
      }),
    onSuccess: () => {
      setWebhookKey("");
      qc.invalidateQueries({ queryKey: ["newsletter", "settings"] });
    },
  });

  const [madeKey, setMadeKey] = useState<string | null>(null);
  const makeKey = useMutation({
    mutationFn: () =>
      api("/api/newsletter/transactional-key", { method: "POST" }) as Promise<{
        key: string;
      }>,
    onSuccess: (data) => {
      setMadeKey(data.key);
      qc.invalidateQueries({ queryKey: ["newsletter", "settings"] });
    },
  });

  const record = useMutation({
    mutationFn: () =>
      api("/api/newsletter/bounces", {
        method: "POST",
        body: JSON.stringify({ ...bounce, source: "typed in by hand" }),
      }),
    onSuccess: () => {
      setBounce({ email: "", kind: "hard", detail: "" });
      // list-invalidation-ignore: recording a bounce never writes a campaign row, so "newsletter/campaigns" has nothing to refresh here
      qc.invalidateQueries({ queryKey: ["newsletter"] });
      // Same reason as the campaign save above: the subscribers and lists
      // screens' cache keys are the joined strings "newsletter/subscribers"
      // and "newsletter/lists", which the broad key above no longer
      // prefix-matches. A bounce changes a subscriber's status, and — when
      // the bounce rule unsubscribes or deletes them — every list's counts
      // too, so both have to be explicit or the screens look unchanged.
      qc.invalidateQueries({ queryKey: ["newsletter/subscribers"] });
      qc.invalidateQueries({ queryKey: ["newsletter/lists"] });
    },
  });

  /*
   * `!data` was doing two jobs and got one of them wrong.
   *
   * A call that failed leaves no data and is not loading, so all six of
   * these tabs — General, Performance, Privacy, SMTP, Bounces, Maintenance —
   * sat on `Loading…` for as long as the tab was open, with nothing to press
   * and nothing said. The error is the answer; the missing data is only how
   * it looks from here.
   */
  if (error) return <ErrorNote error={error} />;
  if (isLoading || !data) return <Loading />;
  const settings = draft ?? data.settings;
  const set = (patch: Partial<Settings>) => setDraft({ ...settings, ...patch });

  const toggle = (key: keyof Settings, label: string, hint: string) => (
    <div key={key}>
      <label className="flex items-center gap-(--gap-tight) text-sm">
        <input
          type="checkbox"
          checked={Boolean(settings[key])}
          onChange={(e) =>
            set({ [key]: e.target.checked } as Partial<Settings>)
          }
        />
        {label}
      </label>
      <p className="mt-0.5 text-xs" style={muted}>
        {hint}
      </p>
    </div>
  );

  const lines = (key: "domainBlocklist" | "domainAllowlist" | "notifyEmails") =>
    (settings[key] ?? []).join("\n");

  const bounceRule = (
    kind: "soft" | "hard" | "complaint",
    label: string,
    hint: string,
  ) => {
    const countKey = (
      kind === "complaint" ? "complaintCount" : `${kind}BounceCount`
    ) as keyof Settings;
    const actionKey = (
      kind === "complaint" ? "complaintAction" : `${kind}BounceAction`
    ) as keyof Settings;
    return (
      // A fieldset so its legend names the group, or the three "After how
      // many" boxes on this page are indistinguishable to a screen reader.
      <fieldset key={kind}>
        <legend className="font-medium text-sm">{label}</legend>
        <p className="mb-2 text-xs" style={muted}>
          {hint}
        </p>
        <div className="grid gap-(--gap-toolbar) sm:grid-cols-2">
          <Field label="After how many">
            <Input
              type="number"
              min={1}
              value={String(settings[countKey])}
              onChange={(e) =>
                set({
                  [countKey]: Number(e.target.value) || 1,
                } as Partial<Settings>)
              }
            />
          </Field>
          <Field label="Do this">
            <Select
              value={String(settings[actionKey])}
              onChange={(e) =>
                set({ [actionKey]: e.target.value } as Partial<Settings>)
              }
            >
              <option value="none">Nothing</option>
              <option value="unsubscribe">Unsubscribe them</option>
              <option value="blocklist">Blocklist them</option>
              <option value="delete">Delete them</option>
            </Select>
          </Field>
        </div>
      </fieldset>
    );
  };

  return (
    <Page width="prose">
      <SectionHeading
        /*
          Maintenance has no settings to save — its buttons act immediately.
          A greyed-out Save sitting above them invites somebody to look for the
          thing that would enable it.
        */
        trailing={
          tab === "maintenance" ? null : (
            <Button
              needs={{ newsletter: ["update"] }}
              onClick={() => save.mutate(settings)}
              disabled={!draft || save.isPending}
            >
              {save.isPending ? "Saving…" : "Save"}
            </Button>
          )
        }
      >
        Settings
        {only ? (
          <span style={muted}>
            {" · "}
            {TAB_LABELS[only] ?? only}
          </span>
        ) : null}
      </SectionHeading>

      {/* The sidebar is the navigation when a section was asked for by name;
          the tabs are the fallback for anyone landing on Settings itself. */}
      {only ? null : (
        <Tabs tabs={SETTINGS_TABS} active={tab} onChange={setTab} />
      )}

      {/* Each tab's boxes were typeable for a reader; all of them are saved
          on `newsletter:["update"]`. One fieldset per tab, so the reason is
          said only where there is something to change. */}
      {tab === "general" ? (
        <Writable
          needs={{ newsletter: ["update"] }}
          className="flex flex-col gap-(--gap-stack)"
        >
          <Card>
            <SectionHeading>Who it comes from</SectionHeading>
            <div className="grid gap-(--gap-toolbar) sm:grid-cols-2">
              <Field label="Name">
                <Input
                  value={settings.fromName ?? ""}
                  onChange={(e) => set({ fromName: e.target.value })}
                />
              </Field>
              <Field
                label="Address"
                hint="Must be one your mail provider allows."
              >
                <Input
                  value={settings.fromEmail ?? ""}
                  onChange={(e) => set({ fromEmail: e.target.value })}
                />
              </Field>
            </div>
            <div className="mt-3">
              <Field
                label="Postal address"
                hint="Goes at the foot of every message. Required by law in the US, and expected everywhere else this is sold."
              >
                <Input
                  value={settings.businessAddress ?? ""}
                  onChange={(e) => set({ businessAddress: e.target.value })}
                />
              </Field>
            </div>
          </Card>

          <Card>
            <Field
              label="Tell these addresses"
              hint="One per line. Told when an import finishes, a campaign lands, or sending fails."
            >
              <textarea
                rows={3}
                value={lines("notifyEmails")}
                onChange={(e) =>
                  set({
                    notifyEmails: e.target.value
                      .split("\n")
                      .map((x) => x.trim())
                      .filter(Boolean),
                  })
                }
                className="w-full rounded border px-2 py-1.5 text-sm"
                style={{
                  background: "var(--surface-raised)",
                  borderColor: "var(--border)",
                  color: "var(--text)",
                }}
              />
            </Field>
          </Card>

          <Card>
            <SectionHeading>Receipts sent by machine</SectionHeading>
            <p className="mb-3 text-sm" style={muted}>
              Your own systems — a till, a website, another module — can send a
              transactional template by name:{" "}
              <code>POST /api/newsletter/transactional</code> with this key as a
              bearer token, an address, and the values the template fills in.
              One person per call, transactional templates only: a send to a
              list is a campaign, and campaigns check consent.
            </p>
            {madeKey ? (
              <p className="mb-3 text-sm">
                <code>{madeKey}</code>
                <span className="ml-2" style={muted}>
                  Copy it now — it is shown this once.
                </span>
              </p>
            ) : null}
            <Button
              needs={{ newsletter: ["update"] }}
              disabled={makeKey.isPending}
              onClick={() => makeKey.mutate()}
            >
              {settings.transactionalKeySet || madeKey
                ? "Replace the key"
                : "Make a key"}
            </Button>
            {settings.transactionalKeySet && !madeKey ? (
              <p className="mt-2 text-xs" style={muted}>
                A key is in use. Making another puts it down everywhere it is
                deployed.
              </p>
            ) : null}
            {makeKey.error ? <ErrorNote error={makeKey.error} /> : null}
          </Card>

          <Card>
            <SectionHeading>Set elsewhere, on purpose</SectionHeading>
            <p className="text-sm" style={muted}>
              The mail server, who may sign in, and how the application looks
              are the platform's rather than this module's. A module with its
              own mail server is a second place for a business's mail to break,
              and a second thing to configure before the first campaign goes
              out.
            </p>
          </Card>
        </Writable>
      ) : null}

      {tab === "performance" ? (
        <Writable
          needs={{ newsletter: ["update"] }}
          className="flex flex-col gap-(--gap-stack)"
        >
          <Card>
            <SectionHeading>How hard it sends</SectionHeading>
            <div className="grid gap-(--gap-toolbar) sm:grid-cols-3">
              <Field
                label="Each batch"
                hint="How many are taken from the database at a time. A batch of ten thousand on a small droplet is an outage."
              >
                <Input
                  type="number"
                  min={10}
                  value={String(settings.batchSize)}
                  onChange={(e) =>
                    set({ batchSize: Number(e.target.value) || 100 })
                  }
                />
              </Field>
              <Field
                label="Messages a second"
                hint="Keep this under whatever your mail provider allows, or the provider does the limiting and your reputation pays for it."
              >
                <Input
                  type="number"
                  min={1}
                  value={String(settings.messageRate)}
                  onChange={(e) =>
                    set({ messageRate: Number(e.target.value) || 10 })
                  }
                />
              </Field>
              <Field
                label="Stop after this many errors"
                hint="A campaign failing against a dead mail server should stop, not burn through the whole list. Zero never stops."
              >
                <Input
                  type="number"
                  min={0}
                  value={String(settings.maxErrors)}
                  onChange={(e) =>
                    set({ maxErrors: Number(e.target.value) || 0 })
                  }
                />
              </Field>
            </div>
          </Card>
          <Card>
            <SectionHeading>Vacuuming the database</SectionHeading>
            <p className="mb-2 text-sm" style={muted}>
              Reclaims the space deleted rows were using and refreshes the query
              planner's statistics for this module's tables. Off until you turn
              it on, because a job that vacuums without anybody having agreed to
              what it costs is a job that runs at the worst moment.
            </p>
            <p
              className="mb-3 text-sm"
              style={{ color: "var(--text-warning)" }}
            >
              On a large database this is slow. It runs at 4am, and a busy
              instance will feel it while it does.
            </p>
            <label className="flex items-center gap-(--gap-tight) text-sm">
              <input
                type="checkbox"
                checked={settings.vacuumEnabled}
                onChange={(e) => set({ vacuumEnabled: e.target.checked })}
              />
              Vacuum on a schedule
            </label>
            {settings.vacuumEnabled ? (
              <div className="mt-3 max-w-xs">
                <Field
                  label="How often"
                  hint="Weekly suits most lists. Daily is for one that changes a great deal."
                >
                  <Select
                    value={settings.vacuumInterval}
                    onChange={(e) => set({ vacuumInterval: e.target.value })}
                  >
                    <option value="daily">Daily</option>
                    <option value="weekly">Weekly</option>
                    <option value="monthly">Monthly</option>
                  </Select>
                </Field>
              </div>
            ) : null}
          </Card>
        </Writable>
      ) : null}

      {tab === "privacy" ? (
        <Writable
          needs={{ newsletter: ["update"] }}
          className="flex flex-col gap-(--gap-stack)"
        >
          <Card>
            <SectionHeading>What is counted</SectionHeading>
            <div className="flex flex-col gap-(--gap-stack)">
              {toggle(
                "trackViews",
                "Count opens",
                "A one-pixel image in the message. Turning this off means no open rate at all.",
              )}
              {toggle(
                "trackClicks",
                "Count link clicks",
                "Links are rewritten to pass through this instance before going where they say.",
              )}
              {toggle(
                "identifyTracking",
                "Record which subscriber did it",
                "Off keeps the counts and not the identity. The same person opening twice then counts twice, which is the trade.",
              )}
              {toggle(
                "recordOptinIp",
                "Record the IP address of a double opt-in",
                "Evidence that the person really asked, kept against their record. Useful in a dispute; personal data the rest of the time.",
              )}
            </div>
          </Card>

          <Card>
            <SectionHeading>What a subscriber may do</SectionHeading>
            <p className="mb-3 text-sm" style={muted}>
              These are data-protection positions rather than preferences. Every
              market this is sold into gives people a right to see what is held
              about them and to have it deleted, so turning one off should be a
              decision somebody makes deliberately.
            </p>
            <div className="flex flex-col gap-(--gap-stack)">
              {toggle(
                "allowPreferences",
                "Change their own name and lists",
                "From the link at the foot of any message, with no account.",
              )}
              {toggle(
                "allowBlocklisting",
                "Stop everything at once",
                "One button that takes them off every list rather than one at a time.",
              )}
              {toggle(
                "allowExport",
                "Export what is held about them",
                "Everything recorded against their address, as a file.",
              )}
              {toggle(
                "allowWipe",
                "Delete themselves entirely",
                "Their record and their subscriptions go. Campaign counts stay, with nobody attached, so past reports do not change.",
              )}
            </div>
          </Card>

          <Card>
            <SectionHeading>Who may subscribe</SectionHeading>
            <div className="grid gap-(--gap-toolbar) sm:grid-cols-2">
              <Field
                label="Refuse these domains"
                hint="One per line, eg example.com."
              >
                <textarea
                  rows={4}
                  value={lines("domainBlocklist")}
                  onChange={(e) =>
                    set({
                      domainBlocklist: e.target.value
                        .split("\n")
                        .map((x) => x.trim())
                        .filter(Boolean),
                    })
                  }
                  className="w-full rounded border px-2 py-1.5 text-sm"
                  style={{
                    background: "var(--surface-raised)",
                    borderColor: "var(--border)",
                    color: "var(--text)",
                  }}
                />
              </Field>
              <Field
                label="Or allow only these"
                hint="Leave empty for anyone. Anything here beats the list beside it: only these domains may subscribe."
              >
                <textarea
                  rows={4}
                  value={lines("domainAllowlist")}
                  onChange={(e) =>
                    set({
                      domainAllowlist: e.target.value
                        .split("\n")
                        .map((x) => x.trim())
                        .filter(Boolean),
                    })
                  }
                  className="w-full rounded border px-2 py-1.5 text-sm"
                  style={{
                    background: "var(--surface-raised)",
                    borderColor: "var(--border)",
                    color: "var(--text)",
                  }}
                />
              </Field>
            </div>
          </Card>
        </Writable>
      ) : null}

      {tab === "bounces" ? (
        <Card>
          <SectionHeading>Mail that comes back</SectionHeading>
          <p className="mb-3 text-sm" style={muted}>
            Each kind judged on its own terms, because they are not the same
            thing.
          </p>
          {/* The rules, the address and the key; the log of what came back
              stays outside, with its filter live. */}
          <Writable needs={{ newsletter: ["update"] }}>
            <div className="flex flex-col gap-(--gap-stack)">
              {toggle(
                "bounceProcessing",
                "Act on bounces at all",
                "Off records them and does nothing about them.",
              )}
              {bounceRule(
                "soft",
                "Soft — a full mailbox, a server having a bad day",
                "Usually temporary. Worth being patient about.",
              )}
              {bounceRule(
                "hard",
                "Hard — the address does not exist",
                "Nothing to wait for; it will not start working.",
              )}
              {bounceRule(
                "complaint",
                "Complaint — they pressed “this is spam”",
                "A legal signal in every market this is sold into, and the one to act on first time.",
              )}
            </div>

            <div className="mt-5 border-t pt-4" style={border}>
              <SectionHeading level={3}>
                Mark an address yourself
              </SectionHeading>
              <p className="mb-3 text-sm" style={muted}>
                If you send through your own mail server, the bounce arrives in
                somebody's inbox and nothing here hears about it. Put the
                address in and the rules above apply to it as though a provider
                had told us.
              </p>
              <div className="grid gap-(--gap-toolbar) sm:grid-cols-[minmax(0,1fr)_minmax(0,10rem)_auto] items-end">
                <Field label="Address">
                  <Input
                    value={bounce.email}
                    placeholder="name@example.com"
                    onChange={(e) =>
                      setBounce({ ...bounce, email: e.currentTarget.value })
                    }
                  />
                </Field>
                <Field label="What happened">
                  <Select
                    value={bounce.kind}
                    onChange={(e) =>
                      setBounce({ ...bounce, kind: e.currentTarget.value })
                    }
                  >
                    <option value="hard">Does not exist</option>
                    <option value="soft">Temporary</option>
                    <option value="complaint">Marked as spam</option>
                  </Select>
                </Field>
                <Button
                  needs={{ newsletter: ["update"] }}
                  disabled={!bounce.email.trim() || record.isPending}
                  onClick={() => record.mutate()}
                >
                  Record it
                </Button>
              </div>
              {/* "not on any list" is the one somebody needs to see. */}
              {record.error ? <ErrorNote error={record.error} /> : null}
            </div>

            <div className="mt-5 border-t pt-4" style={border}>
              <SectionHeading level={3}>
                Or let your provider tell us
              </SectionHeading>
              <p className="mb-3 text-sm" style={muted}>
                Point your provider's bounce webhook at{" "}
                <code>{`${window.location.origin}/newsletter/bounces/webhook`}</code>{" "}
                and paste its signing key here. Every event arrives signed;
                anything unsigned is turned away without acknowledging the
                endpoint exists, and the rules above run as each one lands. The
                shape is Mailgun's — on another provider, a small relay in front
                can send the same three signature fields and an event.
              </p>
              <div className="grid items-end gap-(--gap-toolbar) sm:grid-cols-[minmax(0,1fr)_auto]">
                <Field
                  label="Signing key"
                  hint={
                    settings.bounceWebhookKeySet
                      ? "One is set. Saving another replaces it; it is never shown back."
                      : "From the provider's webhook settings. Stored sealed, never shown back."
                  }
                >
                  <Input
                    value={webhookKey}
                    onChange={(e) => setWebhookKey(e.currentTarget.value)}
                  />
                </Field>
                <Button
                  needs={{ newsletter: ["update"] }}
                  disabled={!webhookKey.trim() || saveWebhookKey.isPending}
                  onClick={() => saveWebhookKey.mutate()}
                >
                  Save the key
                </Button>
              </div>
              {saveWebhookKey.error ? (
                <ErrorNote error={saveWebhookKey.error} />
              ) : null}
            </div>
          </Writable>

          <div className="mt-5 border-t pt-4" style={border}>
            <SectionHeading level={3}>What has come back</SectionHeading>
            <p className="mb-3 text-sm" style={muted}>
              {/* The rules above blocklisted people correctly for months with
                  nothing able to read the table they were written to, so the
                  one question a business is asked — why did you stop mailing
                  this customer — had no answer on any screen. */}
              Every bounce recorded here, newest first, whoever reported it. The
              rules above decide what happens after enough of them; this is what
              they acted on.
            </p>
            <BounceLog />
          </div>
        </Card>
      ) : null}

      {tab === "public" ? (
        <Card>
          <SectionHeading>What the public can reach</SectionHeading>
          <Writable
            needs={{ newsletter: ["update"] }}
            className="flex flex-col gap-(--gap-stack)"
          >
            {toggle(
              "subscribePageEnabled",
              "Host a subscribe page listing every public list",
              "Turn it off if you embed a form per list on your own site and would rather not have a second page on our domain listing everything you run.",
            )}
            {toggle(
              "archiveEnabled",
              "Publish sent campaigns to a public archive",
              "Each sent campaign gets a readable page. Useful as a link; it also means anybody can read what you sent.",
            )}
            {toggle(
              "listUnsubscribeHeader",
              "Include the one-click unsubscribe header",
              "Gmail and Outlook show an unsubscribe button when this is present, and weigh its absence against a sender. Leave it on unless you have a reason.",
            )}
          </Writable>
        </Card>
      ) : null}

      {tab === "smtp" ? <SmtpServers /> : null}

      {tab === "maintenance" ? <Maintenance /> : null}

      {save.error ? <ErrorNote error={save.error} /> : null}
    </Page>
  );
}

/**
 * One form, several lists.
 *
 * The embed is a script tag per list, which is right for a site nobody can
 * rebuild. This is the other half: markup somebody pastes into their own
 * template, styled by their own stylesheet, joining whichever lists they tick.
 * The generator has existed since the module was written and nothing called
 * it, so "choose the lists a signup joins" was true of a function and of no
 * screen.
 */
function OneFormManyLists({ lists }: { lists: EmbedList[] }) {
  const [chosen, setChosen] = useState<string[]>([]);
  const [askName, setAskName] = useState(true);
  const [copied, setCopied] = useState(false);

  const snippet = useQuery({
    queryKey: ["newsletter", "forms", "html", chosen, askName],
    enabled: chosen.length > 0,
    queryFn: () => {
      // `URLSearchParams` rather than joining by hand: an id is opaque, and
      // the guard that watches for CSV built by hand is right to look twice
      // at anything assembling a comma-separated list.
      const query = new URLSearchParams({
        lists: chosen.join(),
        askName: String(askName),
      });
      return api<{ html: string; askName: boolean }>(
        `/api/newsletter/forms/html?${query}`,
      );
    },
  });

  const feedsCrm = lists.some((l) => chosen.includes(l.id) && l.createContact);

  return (
    <Card className="flex flex-col gap-(--gap-stack)">
      <SectionHeading level={3}>One form, several lists</SectionHeading>
      <p className="text-sm" style={muted}>
        Tick the lists a signup should join and paste the markup into your own
        page. No script, no stylesheet — it posts to the same address the
        subscription page uses.
      </p>

      <div className="flex flex-wrap gap-(--gap-toolbar)">
        {lists.map((l) => (
          <label key={l.id} className="flex items-center gap-2 text-sm">
            <input
              type="checkbox"
              checked={chosen.includes(l.id)}
              onChange={(e) =>
                setChosen(
                  e.target.checked
                    ? [...chosen, l.id]
                    : chosen.filter((id) => id !== l.id),
                )
              }
            />
            {l.name}
          </label>
        ))}
      </div>

      <label className="flex items-center gap-2 text-sm">
        <input
          type="checkbox"
          checked={askName}
          disabled={feedsCrm}
          onChange={(e) => setAskName(e.target.checked)}
        />
        Ask for a name as well as an address
      </label>
      {feedsCrm ? (
        <p className="text-xs" style={muted}>
          One of the ticked lists feeds the CRM, so the name is asked for either
          way — a contact with only an address is the thin row the CRM warns
          about.
        </p>
      ) : (
        <p className="text-xs" style={muted}>
          A one-field form is the one people finish.
        </p>
      )}

      {chosen.length === 0 ? (
        <p className="text-sm" style={muted}>
          Tick a list to see the markup.
        </p>
      ) : snippet.data ? (
        <>
          <pre className="overflow-x-auto rounded border p-3 text-xs">
            {snippet.data.html}
          </pre>
          <div>
            <Button
              variant="secondary"
              onClick={() => {
                navigator.clipboard?.writeText(snippet.data?.html ?? "");
                setCopied(true);
              }}
            >
              {copied ? "Copied" : "Copy the markup"}
            </Button>
          </div>
        </>
      ) : null}
      {snippet.error ? <ErrorNote error={snippet.error} /> : null}
    </Card>
  );
}

interface EmbedList {
  id: string;
  name: string;
  optin: string;
  createContact: boolean;
  /** Whether this list's form asks for a name as well as an address. */
  askName: boolean;
  publicKey: string;
  allowedOrigins: string[];
}

/**
 * One embed per list, to paste inline on any site the business allows.
 *
 * The same mechanism as the CRM's forms — a script tag that renders the form
 * where it sits — rather than a second one. Two kinds of embed on one platform
 * is two things to keep working and two scripts for somebody to audit before
 * pasting either onto their own page.
 *
 * The snippet is a view of the list, so it cannot drift from it: change the
 * list's name or its opt-in mode and every site showing it follows on the next
 * load, with nobody editing any HTML.
 */
function Forms() {
  const qc = useQueryClient();
  const [open, setOpen] = useState<string | null>(null);
  const [origins, setOrigins] = useState<Record<string, string>>({});
  const [copied, setCopied] = useState<string | null>(null);

  const data = useQuery({
    queryKey: ["newsletter", "forms"],
    queryFn: () =>
      api<{
        lists: EmbedList[];
        subscriptionPage: string;
        baseUrl: string;
        crmInstalled: boolean;
      }>("/api/newsletter/forms"),
  });

  const saveOrigins = useMutation({
    mutationFn: ({ id, value }: { id: string; value: string }) =>
      api(`/api/newsletter/lists/${id}`, {
        method: "PATCH",
        body: JSON.stringify({
          allowedOrigins: value
            .split(/[\n,]/)
            .map((o) => o.trim())
            .filter(Boolean),
        }),
      }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["newsletter", "forms"] });
      // The joined string, not the split array: the lists screen's cache key
      // is "newsletter/lists" now that it is on the shared list machinery,
      // and the split form never matched it.
      qc.invalidateQueries({ queryKey: ["newsletter/lists"] });
    },
  });

  if (data.isLoading) return <Loading />;
  if (data.error) return <ErrorNote error={data.error} />;

  const available = data.data?.lists ?? [];
  const base = (data.data?.baseUrl ?? "").replace(/\/$/, "");
  const snippet = (l: EmbedList) =>
    `<script src="${base}/newsletter/embed.js"\n        data-sentrello-list="${l.publicKey}"></script>`;

  /**
   * The one call a website needs, for anybody who can change their site's code.
   *
   * Better than the script tag in every way that matters: the form is the
   * site's own markup, styled like the rest of the page, and there is no second
   * stylesheet arriving from somewhere else to argue with it. The script tag
   * stays underneath for a website nobody can rebuild.
   */
  const call = (l: EmbedList) =>
    [
      `POST ${base}/api/embed/newsletter/${l.publicKey}`,
      '     { "email": "them@example.com" }',
      "",
      "// Send the hidden honeypot field too, empty:",
      '     { "email": "…", "_sentrello_hp": "" }',
    ].join("\n");

  return (
    <Page width="prose">
      <SectionHeading>Forms</SectionHeading>
      <p className="text-sm" style={muted}>
        Every public list can be subscribed to from your own website. If whoever
        looks after it can change its code, post to the address below and the
        form stays yours — your markup, your styling. If you can only paste HTML
        into a page, the script tag does the same job without any of that.
      </p>

      {available.length > 1 ? <OneFormManyLists lists={available} /> : null}

      {available.length === 0 ? (
        <Empty title="No public lists yet">
          A list has to be public before it can be offered on a website. Private
          lists are deliberately not subscribable from outside.
        </Empty>
      ) : (
        available.map((l) => (
          <Card key={l.id}>
            <SectionHeading
              hint={
                <>
                  {l.optin === "double" ? "double opt-in" : "single opt-in"}
                  {l.createContact ? " · feeds the CRM" : ""}
                  {l.createContact || l.askName
                    ? " · asks for a name"
                    : " · address only"}
                </>
              }
              trailing={
                <button
                  type="button"
                  className="link-muted text-sm"
                  aria-expanded={open === l.id}
                  onClick={() => setOpen(open === l.id ? null : l.id)}
                >
                  {open === l.id ? "Hide" : "Get the code"}
                </button>
              }
            >
              {l.name}
            </SectionHeading>

            {open === l.id ? (
              <div className="flex flex-col gap-(--gap-stack) mt-3">
                <SectionHeading level={3}>Post to this</SectionHeading>
                <pre
                  className="overflow-x-auto rounded border p-3 text-xs"
                  style={border}
                >
                  {call(l)}
                </pre>
                <Button
                  onClick={() => {
                    navigator.clipboard?.writeText(call(l));
                    setCopied(l.id);
                  }}
                >
                  {copied === l.id ? "Copied" : "Copy the call"}
                </Button>

                <div className="pt-2">
                  <SectionHeading level={3}>
                    Or paste this, if you cannot change your site's code
                  </SectionHeading>
                </div>
                <pre
                  className="overflow-x-auto rounded border p-3 text-xs"
                  style={border}
                >
                  {snippet(l)}
                </pre>
                <Button
                  variant="secondary"
                  onClick={() => {
                    navigator.clipboard?.writeText(snippet(l));
                    setCopied(l.id);
                  }}
                >
                  {copied === l.id ? "Copied" : "Copy the code"}
                </Button>

                <Field
                  label="Sites allowed to show this form"
                  hint="One per line. example.com, https://example.com or *.example.com. Leave empty and the form is refused from any other site — set the sites before you paste the snippet."
                >
                  {/* Typeable for a reader; saved on `newsletter:["update"]`. */}
                  <Input
                    needs={{ newsletter: ["update"] }}
                    value={origins[l.id] ?? (l.allowedOrigins ?? []).join("\n")}
                    placeholder="example.com"
                    onChange={(e) =>
                      setOrigins((was) => ({ ...was, [l.id]: e.target.value }))
                    }
                  />
                </Field>
                <Button
                  needs={{ newsletter: ["update"] }}
                  variant="secondary"
                  disabled={saveOrigins.isPending}
                  onClick={() =>
                    saveOrigins.mutate({
                      id: l.id,
                      value:
                        origins[l.id] ?? (l.allowedOrigins ?? []).join("\n"),
                    })
                  }
                >
                  {saveOrigins.isPending ? "Saving…" : "Save sites"}
                </Button>
                {saveOrigins.error ? (
                  <ErrorNote error={saveOrigins.error} />
                ) : null}

                {l.optin === "double" ? (
                  <p className="text-xs" style={muted}>
                    This list is double opt-in, so whoever signs up is emailed
                    to confirm before any campaign reaches them. The form says
                    so when they submit it.
                  </p>
                ) : null}
              </div>
            ) : null}
          </Card>
        ))
      )}

      <Card>
        <SectionHeading>Public subscription page</SectionHeading>
        <a
          href={data.data?.subscriptionPage}
          target="_blank"
          rel="noreferrer"
          className="link text-sm"
        >
          {data.data?.subscriptionPage}
        </a>
        <p className="mt-1 text-xs" style={muted}>
          A page we host listing every public list, for where you would rather
          link than embed.
        </p>
      </Card>

      {data.data?.crmInstalled ? (
        <p className="text-sm" style={muted}>
          Whether a signup also becomes a CRM contact is set on each list, under
          Lists → Edit.
        </p>
      ) : null}
    </Page>
  );
}

/**
 * What campaigns actually did, over time.
 *
 * Totals answer "did it work"; the shape answers "when", which is the question
 * that tells a business what hour to send at. Both, because either alone is
 * half an answer.
 *
 * Drawn as bars rather than a smoothed line: a line through daily counts
 * invents values between the days it has, and a campaign sent on a Tuesday did
 * not trail off gently through Wednesday.
 */
function Analytics() {
  const [days, setDays] = useState("30");
  const [only, setOnly] = useState("");

  const data = useQuery({
    queryKey: ["newsletter", "analytics", days, only],
    queryFn: () =>
      api<{
        campaigns: { id: string; name: string }[];
        views: { day: string; total: number }[];
        clicks: { day: string; total: number }[];
        bounces: { day: string; total: number }[];
        totals: { views: number; clicks: number; bounces: number };
        identified: boolean;
      }>(`/api/newsletter/analytics?days=${days}${only ? `&ids=${only}` : ""}`),
  });

  if (data.isLoading) return <Loading />;
  if (data.error) return <ErrorNote error={data.error} />;

  const series = (rows: { day: string; total: number }[]) => {
    const peak = Math.max(1, ...rows.map((r) => r.total));
    return (
      <div className="flex h-24 items-end gap-1 overflow-x-auto">
        {rows.length === 0 ? (
          <span className="text-sm" style={muted}>
            Nothing in this window.
          </span>
        ) : (
          rows.map((r) => (
            <span
              key={r.day}
              title={`${r.day}: ${r.total}`}
              className="w-3 shrink-0 rounded-t"
              style={{
                height: `${Math.max(4, (r.total / peak) * 96)}px`,
                background: "var(--color-brand-500)",
              }}
            />
          ))
        )}
      </div>
    );
  };

  const panel = (
    label: string,
    total: number,
    rows: { day: string; total: number }[],
  ) => (
    <Card>
      <SectionHeading hint={`(${total})`}>{label}</SectionHeading>
      <div className="mt-3">{series(rows)}</div>
    </Card>
  );

  return (
    <Page>
      <SectionHeading>Analytics</SectionHeading>

      {!data.data?.identified ? (
        <Card>
          <p className="text-sm" style={muted}>
            The counts are non-unique, because individual subscriber tracking is
            turned off. The same person opening twice is two views — which is
            the trade for not keeping a record of who opened what.
          </p>
        </Card>
      ) : null}

      <Toolbar>
        <Field label="Campaign">
          <Select value={only} onChange={(e) => setOnly(e.target.value)}>
            <option value="">All campaigns</option>
            {(data.data?.campaigns ?? []).map((c2) => (
              <option key={c2.id} value={c2.id}>
                {c2.name}
              </option>
            ))}
          </Select>
        </Field>
        <Field label="Window">
          <Select value={days} onChange={(e) => setDays(e.target.value)}>
            <option value="7">Last 7 days</option>
            <option value="30">Last 30 days</option>
            <option value="90">Last 90 days</option>
            <option value="365">Last year</option>
          </Select>
        </Field>
      </Toolbar>

      {panel("Views", data.data?.totals.views ?? 0, data.data?.views ?? [])}
      {panel("Clicks", data.data?.totals.clicks ?? 0, data.data?.clicks ?? [])}
      {panel(
        "Bounces",
        data.data?.totals.bounces ?? 0,
        data.data?.bounces ?? [],
      )}
    </Page>
  );
}

// Opening Newsletter opens its dashboard, the way the CRM and the Shop do.
registerScreen("newsletter", Dashboard);
registerScreen("newsletter-dashboard", Dashboard);
registerScreen("newsletter-campaigns", Campaigns);
registerScreen("newsletter-lists", Lists);
registerScreen("newsletter-forms", Forms);
registerScreen("newsletter-subscribers", Subscribers);
registerScreen("newsletter-segments", Segments);
registerScreen("newsletter-templates", Templates);
registerScreen("newsletter-analytics", Analytics);
registerScreen("newsletter-settings", () => <SettingsPanel />);
/*
 * One screen per tab, from the tab list itself.
 *
 * This was a third hand-written list of the same six names, and the third
 * list is where a seventh tab goes missing: `TAB_LABELS` grew **Public
 * pages** and neither this loop nor the nav in `src/index.ts` grew with it,
 * so the public archive, the subscribe page and the `List-Unsubscribe`
 * header — all three built, all three switchable by the API — had no door in
 * the product. Reading the labels means this half can no longer drift; the
 * nav half is a different artefact and `settings-tabs.test.ts` guards it.
 */
for (const id of Object.keys(TAB_LABELS)) {
  registerScreen(`newsletter-settings-${id}`, () => (
    <SettingsPanel only={id} />
  ));
}
