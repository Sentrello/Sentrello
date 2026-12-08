import "./index.css";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useRef, useState } from "react";
import { areaCodesLabel } from "../../src/area-label";
import { api, listUi, may, money, registerScreen, ui } from "./runtime";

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
  REFUSED,
  Row,
  SectionHeading,
  Select,
  StatusBadge,
  Table,
  Tabs,
  Toolbar,
  Writable,
  formatDate,
  formatMoney,
  muted,
} = ui;
const { useListState, Pagination, SortMenu, useColumns, ColumnsMenu } = listUi;

/**
 * A wall-clock time, so many minutes later.
 *
 * Clamped to the same day: a stretch that would end tomorrow is not a break,
 * it is a mistake, and the route refuses it anyway.
 */
function after(time: string, minutes: number): string {
  const [h = 0, m = 0] = time.split(":").map(Number);
  const total = Math.min(h * 60 + m + minutes, 23 * 60 + 59);
  return `${String(Math.floor(total / 60)).padStart(2, "0")}:${String(total % 60).padStart(2, "0")}`;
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

interface Service {
  id: string;
  name: string;
  description: string | null;
  durationMinutes: number;
  /** Time needed afterwards, and before: travel, cleanup, the walk in. */
  bufferMinutes: number;
  bufferBeforeMinutes: number;
  /** How far apart start times are offered. Null means back-to-back. */
  stepMinutes: number | null;
  priceCents: number;
  /** One is an appointment; more is a class with that many places. */
  seats: number;
  /** none | invoice — whether booking it raises a bill. */
  paymentMode: string;
  active: boolean;
  publicBookable: boolean;
  /** Whether it happens at the customer's address, and is checked against the area. */
  checkServiceArea: boolean;
  /** in_person | phone | video | customer */
  locationKind: string;
  locationDetail: string | null;
  /** Its own notice and window, or null for the business's own. */
  minimumNoticeMinutes: number | null;
  rollingDays: number | null;
  windowStartsOn: string | null;
  windowEndsOn: string | null;
  requiresConfirmation: boolean;
  /** How many of a course can be taken in one press. 0 or 1 is none. */
  recurringMax: number;
  recurringInterval: string;
  /** Which named week it uses, or null for the business's opening hours. */
  scheduleId: string | null;
  /** single | round_robin | collective */
  assignment: string;
  /** What it is taxed at when the booking raises an invoice. */
  taxDefinitionId: string | null;
}

interface Booking {
  id: string;
  startsAt: string;
  endsAt: string;
  status: string;
  customerName: string;
  customerEmail: string | null;
  /** Where to go, for the services that go somewhere. */
  customerAddress: string | null;
  customerPostcode: string | null;
  serviceId: string;
  /**
   * What they answered, already matched to the question that was asked.
   *
   * The raw answers are keyed by question id and have been on every row
   * since questions were built; no screen ever printed one, and the dog's
   * breed was collected and thrown away. Labelled by the endpoint rather
   * than here, because a page of twenty-five would otherwise be
   * twenty-five lookups.
   */
  answered: { label: string; value: string }[];
  /** Who is doing it. Null until somebody is put on it. */
  staffUserId: string | null;
  /** Their name, for somebody who cannot open the list of people. */
  staffName: string | null;
  /** Why the invoice it owed was not raised. Null when nothing went wrong. */
  invoiceError: string | null;
}

interface Hour {
  weekday: number;
  opensAt: string;
  closesAt: string;
}

interface Interval {
  id?: string;
  weekday: number;
  startsAt: string;
  endsAt: string;
}

interface Override {
  id: string;
  onDate: string;
  closed: boolean;
  startsAt: string | null;
  endsAt: string | null;
}

interface Schedule {
  id: string;
  name: string;
  timeZone: string | null;
  /** Whose it is. Null is the business's own. */
  ownerUserId: string | null;
  isDefault: boolean;
  intervals: Interval[];
  overrides: Override[];
}

interface Person {
  userId: string;
  name: string | null;
  email: string | null;
}

interface Host {
  userId: string;
  priority: number;
  /**
   * This person's own hours, when they do not keep the business's.
   *
   * Honoured by the slot engine everywhere it should be, and the editor sent
   * a list of user ids and nothing else — so it was always null and a round
   * robin ran every host against the same week. Found on 2026-09-27.
   */
  scheduleId: string | null;
  name: string | null;
  email: string | null;
}

interface Question {
  id: string;
  label: string;
  kind: string;
  options: string[] | null;
  required: boolean;
  position: number;
}

interface TimeOff {
  id: string;
  userId: string | null;
  name: string | null;
  startsAt: string;
  endsAt: string;
  reason: string | null;
}

interface CalendarFeed {
  id: string;
  name: string;
  host: string | null;
  userId: string | null;
  lastFetchedAt: string | null;
  lastError: string | null;
}

interface Settings {
  /** The zone Booking works in, resolved by the server. */
  timeZone: string;
  /** Booking's own zone, or null when it follows the business's. */
  ownTimeZone: string | null;
  /** The business's zone, UTC when it has not set one. */
  businessTimeZone: string;
  leadTimeMinutes: number;
  horizonDays: number;
  reminderHoursBefore: number;
  notifyEmail: string | null;
  allowedOrigins: string[];
  /** Postcodes the business travels to. Empty is everywhere. */
  serviceAreaCodes: string[];
}

/**
 * The diary, in the four states a business actually asks about.
 *
 * Split that way because "upcoming" and "needs confirming" are different jobs:
 * one is what to prepare for, the other is a queue of things waiting on
 * somebody. One list sorted by date answers neither without reading every row.
 */
const DIARY_TABS = [
  { id: "upcoming", label: "Upcoming" },
  { id: "unconfirmed", label: "Unconfirmed" },
  { id: "past", label: "Past" },
  { id: "cancelled", label: "Canceled" },
] as const;

/**
 * A booking's day and time, in the zone Booking keeps its hours in.
 *
 * The list showed the day alone, so a morning with four bookings read as four
 * identical rows. The month is spelled out, so no reader mistakes the order.
 */
function dayAndTime(value: string, zone: string): string {
  return new Intl.DateTimeFormat(undefined, {
    dateStyle: "medium",
    timeStyle: "short",
    timeZone: zone,
  }).format(new Date(value));
}

function Bookings() {
  const qc = useQueryClient();
  const [openHistory, setOpenHistory] = useState<string | null>(null);
  // For the zone the times in the list are read in.
  const settings = useQuery({
    queryKey: ["scheduling", "settings"],
    queryFn: () => api<{ settings: Settings }>("/api/scheduling/settings"),
  });
  const zone = settings.data?.settings.timeZone;

  /**
   * The shared list machinery, the same one every converted list uses.
   *
   * The tab rides in `filters`, so switching it goes back to page one the
   * same way a search does — the endpoint splits the diary into its four
   * states and answers `{ bookings, total, counts }`, with the counts for
   * the tab badges read off the same response as the rows.
   */
  const state = useListState({ sort: "startsAt", order: "asc" });
  /*
   * A one-person business has nobody to assign work to and a business offering
   * one service has a column that says the same thing on every row. When and who
   * it is for stay: a diary with no time on it is not a diary.
   */
  const columns = useColumns("scheduling-bookings", [
    { field: "when", label: "When", fixed: true },
    { field: "service", label: "Service" },
    { field: "customer", label: "Customer", fixed: true },
    { field: "who", label: "Who" },
    { field: "status", label: "Status" },
  ]);
  const tab = state.filters.tab ?? "upcoming";
  const { rows, total, paginated, isLoading, error, response } =
    listUi.useListQuery<Booking>("scheduling/bookings", state);
  const counts = (response?.counts as Record<string, number> | undefined) ?? {};

  const services = useQuery({
    queryKey: ["scheduling", "services"],
    queryFn: () => api<{ services: Service[] }>("/api/scheduling/services"),
  });
  /*
   * Deliberately unguarded, here and at every other picker in this file.
   *
   * The same lookup runs on six screens, and on five of them it fills a
   * <Select> that already offers "Nobody yet" or "The whole business". A
   * dropdown that came up short states nothing about the business, so a note
   * beside each one would be five notes for one fault — and notes that fire
   * that easily are the ones people stop reading. The two places where the
   * list is turned into a sentence about who works here are guarded: the
   * hosts editor, and the history trail's names.
   */
  const people = useQuery({
    queryKey: ["scheduling", "people"],
    // The picker's list, asked by somebody who may pick. A reader was refused
    // it on every visit; the rows name who is on them for that reader.
    enabled: may("scheduling", "update"),
    queryFn: () => api<{ people: Person[] }>("/api/scheduling/people"),
  });

  /**
   * Who is doing it.
   *
   * A service with hosts picks one when the booking is taken, and until now
   * that was final: somebody off sick, a job that suits the other engineer, a
   * booking that arrived before anybody was on the service at all — none of it
   * could be answered, on the one screen the business looks at every morning.
   */
  // The joined resource string, exactly as the list keys its cache —
  // ["scheduling", "bookings"] would never match ["scheduling/bookings", …].
  const refresh = () =>
    qc.invalidateQueries({ queryKey: ["scheduling/bookings"] });

  const assign = useMutation({
    mutationFn: (args: { id: string; staffUserId: string | null }) =>
      api(`/api/scheduling/bookings/${args.id}`, {
        method: "PATCH",
        body: JSON.stringify({ staffUserId: args.staffUserId }),
      }),
    onSuccess: refresh,
  });

  /**
   * The status changes a business actually makes, from the screen it makes
   * them on.
   *
   * Cancel was the only one of these that existed, and it was drawn only
   * when the booking was already `confirmed` — so the Unconfirmed tab, which
   * the dashboard's "Waiting on you" tile links to, offered a staff dropdown
   * and nothing else. A request could not be agreed to and could not even be
   * turned down. `PATCH` has taken `status: "confirmed"` since the day it
   * was written and nothing called it.
   *
   * No-show and completed are the same story from the other end: both are
   * valid statuses, the dashboard publishes a "No-shows, 30 days" figure,
   * and nothing anywhere set either, so that tile read zero for ever.
   */
  const setStatus = useMutation({
    mutationFn: (args: { id: string; status: string }) =>
      api(`/api/scheduling/bookings/${args.id}`, {
        method: "PATCH",
        body: JSON.stringify({ status: args.status }),
      }),
    onSuccess: refresh,
  });

  /** The bill again, once whatever refused it has been put right. */
  const retryInvoice = useMutation({
    mutationFn: (id: string) =>
      api(`/api/scheduling/bookings/${id}/invoice`, { method: "POST" }),
    onSuccess: refresh,
  });

  if (isLoading) return <Loading />;
  if (error) return <ErrorNote error={error} />;

  const serviceName = (id: string) =>
    services.data?.services.find((s) => s.id === id)?.name ?? "—";

  return (
    <Page>
      <Tabs
        tabs={DIARY_TABS.map((t) => ({
          id: t.id,
          label: t.label,
          badge: counts[t.id],
        }))}
        active={tab}
        onChange={(id) =>
          state.setFilter({ tab: id === "upcoming" ? undefined : id })
        }
      />

      <Toolbar>
        <Input
          value={state.q}
          className="w-56"
          placeholder="Customer or email"
          aria-label="Search bookings"
          onChange={(e) => state.setQ(e.target.value)}
        />
        <SortMenu
          state={state}
          fields={[
            { field: "startsAt", label: "When", order: "asc" },
            { field: "customerName", label: "Customer", order: "asc" },
          ]}
        />
        <ColumnsMenu state={columns} />
      </Toolbar>

      {rows.length === 0 ? (
        <Empty title={state.q ? "Nothing matches" : "Nothing here"}>
          {state.q
            ? "Try a different search, or another tab."
            : "Bookings taken from your public page appear here, and on the customer's timeline in Contacts."}
        </Empty>
      ) : (
        <Table
          headers={[
            "When",
            ...(columns.shown("service") ? ["Service"] : []),
            "Customer",
            ...(columns.shown("who") ? ["Who"] : []),
            ...(columns.shown("status") ? ["Status"] : []),
            "",
          ]}
        >
          {rows.map((b) => (
            <Row key={b.id}>
              <td className="py-2">
                {zone ? dayAndTime(b.startsAt, zone) : formatDate(b.startsAt)}
              </td>
              {columns.shown("service") ? (
                <td>{serviceName(b.serviceId)}</td>
              ) : null}
              <td>
                {b.customerName}
                {b.customerEmail ? (
                  <span className="block text-xs" style={muted}>
                    {b.customerEmail}
                  </span>
                ) : null}
                {/* Where to go. The whole point of asking for it. */}
                {b.customerAddress ? (
                  <span className="block text-xs" style={muted}>
                    {b.customerAddress.replace(/\s*\n\s*/g, ", ")}
                    {b.customerPostcode ? ` ${b.customerPostcode}` : ""}
                  </span>
                ) : null}
                {/* And what they told us. Asked on the form, stored on the
                    row, and printed nowhere until now — the breed of the dog
                    and the registration of the car, collected and lost. */}
                {b.answered.map((a) => (
                  <span key={a.label} className="block text-xs" style={muted}>
                    {a.label}: {a.value}
                  </span>
                ))}
                {/* A bill that was owed and refused. On the customer's
                    column because that one is never hidden, and with the
                    reason, because "try again" without it is a guess. */}
                {b.invoiceError &&
                b.status !== "cancelled" &&
                b.status !== "pending" ? (
                  <span
                    className="mt-1 flex flex-wrap items-center gap-(--gap-toolbar) text-xs"
                    style={{ color: "var(--text-danger)" }}
                  >
                    Invoice not raised: {b.invoiceError}
                    <Button
                      needs={{ scheduling: ["update"] }}
                      variant="secondary"
                      disabled={retryInvoice.isPending}
                      onClick={() => retryInvoice.mutate(b.id)}
                      aria-label={`Retry the invoice for ${b.customerName}'s booking`}
                    >
                      Retry
                    </Button>
                  </span>
                ) : null}
              </td>
              {columns.shown("who") ? (
                <td>
                  {/* Cancelled work needs nobody; offering to move it reads as
                    though it were still going ahead. */}
                  {b.status === "cancelled" ? (
                    <span style={muted}>—</span>
                  ) : (
                    <Select
                      value={b.staffUserId ?? ""}
                      /*
                      Named, because a column heading is not a name.
                      
                      "Who" above the column tells somebody looking at the table
                      which column this is. A screen reader reads the control
                      alone — "combo box, Nobody yet" — on a page with one per
                      row, and axe calls that critical because it is: there is no
                      way to tell which booking is being reassigned. The
                      customer's name is what a person would say out loud.
                    */
                      aria-label={`Who is doing ${b.customerName}'s booking`}
                      // A floor, or a long customer beside it squeezes the
                      // column until the box shows one letter of a name.
                      className="min-w-32"
                      needs={{ scheduling: ["update"] }}
                      disabled={assign.isPending}
                      onChange={(e) =>
                        assign.mutate({
                          id: b.id,
                          staffUserId: e.target.value || null,
                        })
                      }
                    >
                      <option value="">Nobody yet</option>
                      {(
                        people.data?.people ??
                        (b.staffUserId
                          ? [
                              {
                                userId: b.staffUserId,
                                name: b.staffName,
                                email: null,
                              },
                            ]
                          : [])
                      ).map((p) => (
                        <option key={p.userId} value={p.userId}>
                          {p.name || p.email || "Somebody"}
                        </option>
                      ))}
                    </Select>
                  )}
                </td>
              ) : null}
              {columns.shown("status") ? (
                <td>
                  {/* The column is read, not parsed: `no_show` is a database
                      value and "no-show" is the word. */}
                  <StatusBadge
                    status={b.status === "no_show" ? "no-show" : b.status}
                  />
                </td>
              ) : null}
              <td className="text-right">
                <div className="flex items-center justify-end gap-(--gap-toolbar)">
                  {/* What happened to it, which the row cannot say: it is
                      overwritten every time somebody changes their mind. */}
                  {/*
                    Every control here carries the customer's name. The eye
                    reads the row it is on; a screen reader hears "History,
                    History, History" twenty-five times and cannot tell which
                    booking it is about to open or cancel. The visible word
                    stays one word, because a column of "Cancel Alice Smith" is
                    a column nobody can scan.
                  */}
                  <button
                    type="button"
                    className="link-muted text-xs"
                    aria-label={`History of ${b.customerName}'s booking`}
                    onClick={() =>
                      setOpenHistory(openHistory === b.id ? null : b.id)
                    }
                  >
                    History
                  </button>
                  {b.status === "pending" ? (
                    <>
                      <Button
                        needs={{ scheduling: ["update"] }}
                        disabled={setStatus.isPending}
                        onClick={() =>
                          setStatus.mutate({ id: b.id, status: "confirmed" })
                        }
                        aria-label={`Confirm: ${b.customerName}'s booking`}
                      >
                        Confirm
                      </Button>
                      <ConfirmButton
                        needs={{ scheduling: ["update"] }}
                        variant="secondary"
                        title="Turn this request down"
                        message="The time goes back on the booking page and the customer is emailed to say you could not take it."
                        confirmLabel="Decline it"
                        /* `label`, not `aria-label`: this component already has
                           a prop for naming a trigger whose word repeats. */
                        label={`Decline ${b.customerName}'s booking`}
                        disabled={setStatus.isPending}
                        onConfirm={() =>
                          setStatus.mutate({ id: b.id, status: "cancelled" })
                        }
                      >
                        Decline
                      </ConfirmButton>
                    </>
                  ) : null}
                  {/* Only once it has been and gone. "Did they come" is not a
                      question about tomorrow, and a no-show recorded against
                      an appointment that has not happened is a mistake
                      nobody would make deliberately. */}
                  {b.status === "confirmed" &&
                  new Date(b.startsAt).getTime() < Date.now() ? (
                    <>
                      <Button
                        needs={{ scheduling: ["update"] }}
                        variant="secondary"
                        disabled={setStatus.isPending}
                        onClick={() =>
                          setStatus.mutate({ id: b.id, status: "completed" })
                        }
                        aria-label={`Done: ${b.customerName}'s booking`}
                      >
                        Done
                      </Button>
                      <Button
                        needs={{ scheduling: ["update"] }}
                        variant="secondary"
                        disabled={setStatus.isPending}
                        onClick={() =>
                          setStatus.mutate({ id: b.id, status: "no_show" })
                        }
                        aria-label={`No-show: ${b.customerName}'s booking`}
                      >
                        No-show
                      </Button>
                    </>
                  ) : null}
                  {/* Asked first, as Decline is: one click emailed the
                      customer and gave the hour away, with no way back. */}
                  {b.status === "confirmed" ? (
                    <ConfirmButton
                      needs={{ scheduling: ["update"] }}
                      variant="secondary"
                      title="Cancel this booking"
                      message="The time goes back on the booking page and the customer is emailed to say it is cancelled."
                      confirmLabel="Cancel it"
                      label={`Cancel ${b.customerName}'s booking`}
                      disabled={setStatus.isPending}
                      onConfirm={() =>
                        setStatus.mutate({ id: b.id, status: "cancelled" })
                      }
                    >
                      Cancel
                    </ConfirmButton>
                  ) : null}
                </div>
              </td>
            </Row>
          ))}
        </Table>
      )}
      {paginated ? <Pagination state={state} total={total} /> : null}
      {/* A refused reassignment — the wrong person for the service, a booking
          somebody else has already moved — used to leave the row showing the
          name it always had, which reads as the change having gone through. */}
      {assign.error ? <ErrorNote error={assign.error} /> : null}
      {/* A refusal here is usually the useful kind: somebody else confirmed
          or declined the same request a moment ago, and the row in front of
          you is out of date. */}
      {setStatus.error ? <ErrorNote error={setStatus.error} /> : null}
      {retryInvoice.error ? <ErrorNote error={retryInvoice.error} /> : null}

      {openHistory ? <History bookingId={openHistory} /> : null}
    </Page>
  );
}

interface HistoryEntry {
  id: string;
  action: string;
  actor: string;
  at: string;
  detail: Record<string, unknown> | null;
}

/** Who did what to one booking, oldest first. */
function History({ bookingId }: { bookingId: string }) {
  const history = useQuery({
    queryKey: ["scheduling", "history", bookingId],
    queryFn: () =>
      api<{ history: HistoryEntry[]; names?: Record<string, string> }>(
        `/api/scheduling/bookings/${bookingId}/history`,
      ),
  });
  const people = useQuery({
    queryKey: ["scheduling", "people"],
    enabled: may("scheduling", "update"),
    queryFn: () => api<{ people: Person[] }>("/api/scheduling/people"),
  });

  if (history.isLoading) return <Loading />;
  if (history.error) return <ErrorNote error={history.error} />;
  const rows = history.data?.history ?? [];

  // Ids in a trail are unreadable, and "Moved to a4f1…" is worse than nothing.
  // Shared cache key with the diary, so this costs no second request.
  const whoIs = (id: unknown): string => {
    if (typeof id !== "string" || !id) return "nobody";
    // Named by the trail itself, which a reader can open and the list of
    // people they cannot.
    const named = history.data?.names?.[id];
    if (named) return named;
    // Without the list, nobody is findable in it — and the fallback below
    // then wrote "somebody no longer here" against every line of the trail,
    // which reads as a staff list that has been emptied. A lookup that never
    // answered cannot say who has left.
    if (!people.data) return "somebody";
    const p = people.data.people.find((x) => x.userId === id);
    return p?.name || p?.email || "somebody no longer here";
  };

  const said = (entry: HistoryEntry): string => {
    const d = entry.detail ?? {};
    switch (entry.action) {
      case "booked":
        return d.via ? `Booked through a ${String(d.via)}` : "Booked";
      case "rescheduled":
        return `Moved to ${formatDate(String(d.to))}`;
      case "cancelled":
        return d.series ? "Canceled the whole course" : "Canceled";
      case "status":
        return `${String(d.from ?? "?")} → ${String(d.to ?? "?")}`;
      case "assigned":
        return `${whoIs(d.from)} → ${whoIs(d.to)}`;
      case "reminded":
        return `Reminder sent to ${String(d.to ?? "the customer")}`;
      case "invoiced":
        return `Invoice ${String(d.number ?? "")} raised`;
      default:
        return entry.action;
    }
  };

  return (
    <Card>
      <SectionHeading level={3}>What happened</SectionHeading>
      {rows.length === 0 ? (
        <p className="text-sm" style={muted}>
          Nothing recorded. Bookings made before this was added have no trail.
        </p>
      ) : (
        <ol className="flex flex-col gap-(--gap-tight) text-sm">
          {rows.map((entry) => (
            <li key={entry.id} className="flex flex-wrap gap-(--gap-toolbar)">
              <span style={muted}>{formatDate(entry.at)}</span>
              <span>{said(entry)}</span>
              <span className="text-xs" style={muted}>
                — {entry.actor}
              </span>
            </li>
          ))}
        </ol>
      )}
    </Card>
  );
}

/**
 * Everything about one service, on one panel.
 *
 * The screen could add a service and nothing else: a business that mistyped a
 * duration had a service it could not correct, and every field past the four
 * on the add row was reachable only through the API. The PATCH route has had
 * the whole allow-list since it was written; nothing was calling it.
 */
/**
 * What the business needs to know before the appointment.
 *
 * The breed of the dog, the registration of the car, what hurts. Every route
 * behind this existed and none of them was called by anything: the questions
 * were askable and unaskable at once.
 */
function ServiceQuestions({ serviceId }: { serviceId: string }) {
  const qc = useQueryClient();
  const [label, setLabel] = useState("");
  const [kind, setKind] = useState("text");
  const [options, setOptions] = useState("");
  const [required, setRequired] = useState(false);

  const questions = useQuery({
    queryKey: ["scheduling", "questions", serviceId],
    queryFn: () =>
      api<{ questions: Question[] }>(
        `/api/scheduling/services/${serviceId}/questions`,
      ),
  });

  const refresh = () =>
    qc.invalidateQueries({ queryKey: ["scheduling", "questions", serviceId] });

  const add = useMutation({
    mutationFn: () =>
      api(`/api/scheduling/services/${serviceId}/questions`, {
        method: "POST",
        body: JSON.stringify({
          label,
          kind,
          required,
          options:
            kind === "select"
              ? options
                  .split("\n")
                  .map((o) => o.trim())
                  .filter(Boolean)
              : undefined,
        }),
      }),
    onSuccess: () => {
      setLabel("");
      setOptions("");
      setRequired(false);
      refresh();
    },
  });

  const remove = useMutation({
    mutationFn: (id: string) =>
      api(`/api/scheduling/questions/${id}`, { method: "DELETE" }),
    onSuccess: refresh,
  });

  const rows = questions.data?.questions ?? [];

  return (
    <div className="flex flex-col gap-(--gap-toolbar)">
      {rows.length > 0 ? (
        <Table headers={["Question", "Answer", "", ""]}>
          {rows.map((q) => (
            <Row key={q.id}>
              <td className="px-3 py-2">{q.label}</td>
              <td className="px-3 py-2">
                {q.kind === "select"
                  ? (q.options ?? []).join(", ")
                  : QUESTION_KINDS.find((k) => k.id === q.kind)?.label}
              </td>
              <td className="px-3 py-2">
                {q.required ? "Must be answered" : ""}
              </td>
              <td className="px-3 py-2 text-right">
                {/* Not asked: answers already given stay on their bookings,
                    so what goes is the question on the booking page. */}
                <Button
                  needs={{ scheduling: ["update"] }}
                  variant="secondary"
                  onClick={() => remove.mutate(q.id)}
                >
                  Remove
                </Button>
              </td>
            </Row>
          ))}
        </Table>
      ) : (
        <p className="text-sm" style={muted}>
          Nothing is asked beyond a name and an address. Add a question and it
          appears on the booking page, and the answer arrives with the booking.
        </p>
      )}

      <div className="grid gap-(--gap-toolbar) sm:grid-cols-[minmax(0,1fr)_minmax(0,10rem)_auto] sm:items-end">
        <Field label="Question">
          <Input
            value={label}
            placeholder="What breed is your dog?"
            onChange={(e) => setLabel(e.target.value)}
          />
        </Field>
        <Field label="Answered with">
          <Select value={kind} onChange={(e) => setKind(e.target.value)}>
            {QUESTION_KINDS.map((k) => (
              <option key={k.id} value={k.id}>
                {k.label}
              </option>
            ))}
          </Select>
        </Field>
        <Button
          needs={{ scheduling: ["update"] }}
          onClick={() => add.mutate()}
          disabled={!label.trim() || add.isPending}
        >
          Add
        </Button>
      </div>
      {kind === "select" ? (
        <Field label="Choices" hint="One per line.">
          <textarea
            className="w-full rounded border border-line px-3 py-2 text-sm"
            rows={3}
            value={options}
            onChange={(e) => setOptions(e.target.value)}
          />
        </Field>
      ) : null}
      <label className="flex items-center gap-(--gap-toolbar) text-sm">
        <input
          type="checkbox"
          checked={required}
          onChange={(e) => setRequired(e.target.checked)}
        />
        It has to be answered before the booking can be made
      </label>
      {add.error ? <ErrorNote error={add.error} /> : null}
      {remove.error ? <ErrorNote error={remove.error} /> : null}
    </div>
  );
}

const QUESTION_KINDS = [
  { id: "text", label: "A line of text" },
  { id: "textarea", label: "A paragraph" },
  { id: "select", label: "One of a list" },
  { id: "checkbox", label: "Yes or no" },
  { id: "phone", label: "A phone number" },
] as const;

const ASSIGNMENTS = [
  {
    id: "single",
    label: "Whoever runs the business",
    hint: "One person takes them all. Nobody needs listing.",
  },
  {
    id: "round_robin",
    label: "Whoever is free",
    hint: "A time is offered if any of them can take it, and the one with the least on gets it.",
  },
  {
    id: "collective",
    label: "All of them together",
    hint: "A time is offered only when everybody is free. A meeting somebody cannot attend is not a meeting.",
  },
] as const;

/**
 * Who takes the booking, when more than one person can.
 *
 * Round robin is a clinic; collective is a meeting. Both were built, tested as
 * functions, and reachable from nothing — so every service in every instance
 * has been `single` since the module shipped.
 */
function ServiceHosts({
  serviceId,
  assignment,
  onAssignment,
}: {
  serviceId: string;
  assignment: string;
  onAssignment: (next: string) => void;
}) {
  const qc = useQueryClient();

  const hosts = useQuery({
    queryKey: ["scheduling", "hosts", serviceId],
    queryFn: () =>
      api<{ hosts: (Host & Person)[] }>(
        `/api/scheduling/services/${serviceId}/hosts`,
      ),
  });
  /*
   * Everybody who could take it, for somebody who may choose. A reader was
   * refused the list and shown that refusal where the hosts belong; the hosts
   * come back named, so a reader is shown those.
   */
  const mayChoose = may("scheduling", "update");
  const everybody = useQuery({
    queryKey: ["scheduling", "people"],
    enabled: mayChoose,
    queryFn: () => api<{ people: Person[] }>("/api/scheduling/people"),
  });
  const people = mayChoose
    ? everybody
    : {
        data: hosts.data ? { people: hosts.data.hosts } : undefined,
        error: hosts.error,
      };
  // The named weeks, so a host can keep their own rather than the business's.
  const schedules = useQuery({
    queryKey: ["scheduling", "schedules"],
    queryFn: () => api<{ schedules: Schedule[] }>("/api/scheduling/schedules"),
  });

  const save = useMutation({
    mutationFn: (args: {
      hosts: { userId: string; scheduleId: string | null }[];
      assignment: string;
    }) =>
      api(`/api/scheduling/services/${serviceId}/hosts`, {
        method: "PUT",
        body: JSON.stringify({
          hosts: args.hosts.map((host, priority) => ({
            ...host,
            priority,
          })),
          assignment: args.assignment,
        }),
      }),
    onSuccess: (_result, args) => {
      // The service's own row carries the assignment, so the editor's draft
      // has to hear about it or a later Save would put the old one back.
      onAssignment(args.assignment);
      qc.invalidateQueries({ queryKey: ["scheduling", "hosts", serviceId] });
      qc.invalidateQueries({ queryKey: ["scheduling", "services"] });
    },
  });

  const chosen = (hosts.data?.hosts ?? []).map((h) => ({
    userId: h.userId,
    scheduleId: h.scheduleId,
  }));
  const on = (userId: string) => chosen.some((h) => h.userId === userId);

  const toggle = (userId: string) =>
    save.mutate({
      hosts: on(userId)
        ? chosen.filter((h) => h.userId !== userId)
        : [...chosen, { userId, scheduleId: null }],
      assignment,
    });

  /** One person's own week, leaving everybody else's alone. */
  const keepHours = (userId: string, scheduleId: string | null) =>
    save.mutate({
      hosts: chosen.map((h) =>
        h.userId === userId ? { ...h, scheduleId } : h,
      ),
      assignment,
    });

  return (
    <div className="flex flex-col gap-(--gap-toolbar)">
      <Field label="Who takes it">
        <Select
          value={assignment}
          needs={{ scheduling: ["update"] }}
          onChange={(e) =>
            save.mutate({ hosts: chosen, assignment: e.target.value })
          }
        >
          {ASSIGNMENTS.map((a) => (
            <option key={a.id} value={a.id}>
              {a.label}
            </option>
          ))}
        </Select>
      </Field>
      <p className="text-xs" style={muted}>
        {ASSIGNMENTS.find((a) => a.id === assignment)?.hint}
      </p>

      {assignment === "single" ? null : (
        <div className="flex flex-col gap-(--gap-tight)">
          {(people.data?.people ?? []).map((person) => (
            <div
              key={person.userId}
              className="flex flex-wrap items-center gap-(--gap-toolbar) text-sm"
            >
              <label className="flex items-center gap-(--gap-toolbar)">
                <input
                  type="checkbox"
                  checked={on(person.userId)}
                  onChange={() => toggle(person.userId)}
                  disabled={save.isPending}
                />
                {person.name || person.email}
              </label>
              {/*
               * Their own hours, which the engine has honoured all along and
               * nothing could set — so a round robin ran three people
               * against one week, and the person who works Thursdays was
               * offered every Monday.
               */}
              {on(person.userId) ? (
                <Select
                  className="w-56"
                  aria-label={`Hours for ${person.name || person.email}`}
                  needs={{ scheduling: ["update"] }}
                  disabled={save.isPending}
                  value={
                    chosen.find((h) => h.userId === person.userId)
                      ?.scheduleId ?? ""
                  }
                  onChange={(e) =>
                    keepHours(person.userId, e.target.value || null)
                  }
                >
                  <option value="">The service's own hours</option>
                  {(schedules.data?.schedules ?? []).map((s) => (
                    <option key={s.id} value={s.id}>
                      {s.name}
                    </option>
                  ))}
                </Select>
              ) : null}
            </div>
          ))}
          {/* The failure before the emptiness: a list that never arrived is
              not a business with one member of staff, and sending somebody to
              Users to invite the colleague sitting next to them is worse than
              saying nothing. */}
          {people.error ? (
            <ErrorNote error={people.error} />
          ) : (people.data?.people ?? []).length === 0 ? (
            <p className="text-sm" style={muted}>
              {mayChoose
                ? "Nobody else works here yet. Invite them in Users first."
                : "Nobody is listed for it yet."}
            </p>
          ) : null}
        </div>
      )}
      {save.error ? <ErrorNote error={save.error} /> : null}
    </div>
  );
}

function ServiceEditor({
  service,
  onDone,
}: {
  service: Service;
  onDone: () => void;
}) {
  const [draft, setDraft] = useState<Service>(service);
  const [price, setPrice] = useState((service.priceCents / 100).toFixed(2));

  const save = useMutation({
    mutationFn: () =>
      api(`/api/scheduling/services/${service.id}`, {
        method: "PATCH",
        body: JSON.stringify({
          ...draft,
          priceCents: money.toCents(price),
        }),
      }),
    onSuccess: onDone,
  });

  const set = (patch: Partial<Service>) => setDraft({ ...draft, ...patch });

  /**
   * The named weeks, and the rates.
   *
   * Both of these are columns the service has always had and no screen has
   * ever set: `scheduleId` meant every service used the business's opening
   * hours whatever schedules existed, and `taxDefinitionId` meant every
   * booking that raised an invoice raised it at nought tax.
   */
  const schedules = useQuery({
    queryKey: ["scheduling", "schedules"],
    queryFn: () => api<{ schedules: Schedule[] }>("/api/scheduling/schedules"),
  });
  const taxes = useQuery({
    queryKey: ["scheduling", "taxes"],
    queryFn: () =>
      api<{
        taxes: {
          id: string;
          name: string;
          rateBp: number;
          ratePpm: number | null;
        }[];
      }>("/api/scheduling/taxes"),
  });
  /** A number field that is allowed to be empty, meaning "the business's own". */
  const orNull = (value: string) =>
    value.trim() === "" ? null : Number(value);

  return (
    /*
      Open to a reader, who can see what is asked, where and for how much —
      most of it is on no row — and dimmed for one: every save in here,
      the hosts and the questions included, asks `scheduling:["update"]`.
    */
    <Writable
      needs={{ scheduling: ["update"] }}
      className="flex flex-col gap-(--gap-stack) border-line border-t pt-4"
    >
      <div className="grid gap-(--gap-toolbar) sm:grid-cols-[minmax(0,1fr)_minmax(0,7rem)_minmax(0,7rem)_minmax(0,7rem)]">
        <Field label="Name">
          <Input
            value={draft.name}
            onChange={(e) => set({ name: e.target.value })}
          />
        </Field>
        <Field label="Minutes">
          <Input
            type="number"
            min="1"
            value={draft.durationMinutes}
            onChange={(e) => set({ durationMinutes: Number(e.target.value) })}
          />
        </Field>
        <Field label="Price">
          <Input
            figure="money"
            value={price}
            onChange={(e) => setPrice(e.target.value)}
          />
        </Field>
        <Field label="Places">
          <Input
            type="number"
            min="1"
            value={draft.seats}
            onChange={(e) => set({ seats: Number(e.target.value) })}
          />
        </Field>
      </div>

      <Field
        label="Description"
        hint="Shown to the customer under the name, on the booking page."
      >
        <textarea
          className="w-full rounded border border-line px-3 py-2 text-sm"
          rows={2}
          value={draft.description ?? ""}
          onChange={(e) => set({ description: e.target.value || null })}
        />
      </Field>

      <div className="grid gap-(--gap-toolbar) sm:grid-cols-2">
        <Field label="Where it happens">
          <Select
            value={draft.locationKind}
            onChange={(e) => set({ locationKind: e.target.value })}
          >
            <option value="in_person">In person, at you</option>
            <option value="customer">At the customer's address</option>
            <option value="phone">Phone call</option>
            <option value="video">Video call</option>
          </Select>
        </Field>
        <Field
          label="Where exactly"
          hint="An address, a meeting link, or how you will ring."
        >
          <Input
            value={draft.locationDetail ?? ""}
            onChange={(e) => set({ locationDetail: e.target.value || null })}
          />
        </Field>
      </div>

      {/* Travel is the reason to ask for an address, so it sits with location. */}
      <label className="flex items-center gap-(--gap-toolbar) text-sm">
        <input
          type="checkbox"
          checked={draft.checkServiceArea}
          onChange={(e) => set({ checkServiceArea: e.target.checked })}
        />
        We come to the customer — ask for an address, and check the postal code
        against your area
      </label>

      <div className="grid gap-(--gap-toolbar) sm:grid-cols-4">
        <Field label="Gap before" hint="Minutes">
          <Input
            type="number"
            min="0"
            value={draft.bufferBeforeMinutes}
            onChange={(e) =>
              set({ bufferBeforeMinutes: Number(e.target.value) })
            }
          />
        </Field>
        <Field label="Gap after" hint="Minutes">
          <Input
            type="number"
            min="0"
            value={draft.bufferMinutes}
            onChange={(e) => set({ bufferMinutes: Number(e.target.value) })}
          />
        </Field>
        <Field
          label="Times offered every"
          hint="Minutes. Empty is back-to-back."
        >
          <Input
            type="number"
            min="1"
            value={draft.stepMinutes ?? ""}
            onChange={(e) => set({ stepMinutes: orNull(e.target.value) })}
          />
        </Field>
        <Field
          label="Notice needed"
          hint="Minutes. Empty follows your own lead time."
        >
          <Input
            type="number"
            min="0"
            value={draft.minimumNoticeMinutes ?? ""}
            onChange={(e) =>
              set({ minimumNoticeMinutes: orNull(e.target.value) })
            }
          />
        </Field>
      </div>

      <div className="grid gap-(--gap-toolbar) sm:grid-cols-3">
        {/* A rolling window is what most businesses mean; a fixed range is for
            a course or a season that ends on a date.

            The hint said "Empty is no limit", which was true of this field and
            false of the question somebody is asking it. Leaving all three empty
            hands the service to `horizonDays` on the instance — sixty days on a
            fresh one — so "no limit" named a limit the reader could not see and
            would go looking for in the wrong place. */}
        <Field
          label="Bookable this far ahead"
          hint="Days. Empty uses the instance setting."
        >
          <Input
            type="number"
            min="1"
            value={draft.rollingDays ?? ""}
            onChange={(e) => set({ rollingDays: orNull(e.target.value) })}
          />
        </Field>
        <Field label="Or from" hint="A fixed season instead">
          <Input
            type="date"
            value={draft.windowStartsOn ?? ""}
            onChange={(e) => set({ windowStartsOn: e.target.value || null })}
          />
        </Field>
        <Field label="Until">
          <Input
            type="date"
            value={draft.windowEndsOn ?? ""}
            onChange={(e) => set({ windowEndsOn: e.target.value || null })}
          />
        </Field>
      </div>

      <div className="grid gap-(--gap-toolbar) sm:grid-cols-2">
        <Field
          label="Bookable as a course of"
          hint="How many in a row a customer may take at once. 1 is a single appointment."
        >
          <Input
            type="number"
            min="1"
            max="52"
            value={draft.recurringMax || 1}
            onChange={(e) =>
              set({ recurringMax: Math.max(1, Number(e.target.value)) })
            }
          />
        </Field>
        <Field label="One every">
          <Select
            value={draft.recurringInterval}
            onChange={(e) => set({ recurringInterval: e.target.value })}
          >
            <option value="weekly">Week</option>
            <option value="fortnightly">Two weeks</option>
            <option value="monthly">Month</option>
          </Select>
        </Field>
      </div>

      <div className="grid gap-(--gap-toolbar) sm:grid-cols-2">
        <Field
          label="Availability"
          hint="Which week it is bookable in. The business's opening hours if none."
        >
          <Select
            value={draft.scheduleId ?? ""}
            onChange={(e) => set({ scheduleId: e.target.value || null })}
          >
            <option value="">The business's opening hours</option>
            {(schedules.data?.schedules ?? []).map((schedule) => (
              <option key={schedule.id} value={schedule.id}>
                {schedule.name}
              </option>
            ))}
          </Select>
        </Field>
        <Field
          label="Tax"
          hint="Used when booking it raises an invoice. Nothing means no tax."
        >
          <Select
            value={draft.taxDefinitionId ?? ""}
            onChange={(e) => set({ taxDefinitionId: e.target.value || null })}
          >
            <option value="">No tax</option>
            {(taxes.data?.taxes ?? []).map((tax) => (
              <option key={tax.id} value={tax.id}>
                {tax.name} (
                {((tax.ratePpm ?? tax.rateBp * 100) / 10_000).toString()}%)
              </option>
            ))}
          </Select>
        </Field>
      </div>

      <div className="border-line border-t pt-4">
        <SectionHeading level={3}>Who takes it</SectionHeading>
        <div className="mt-2">
          <ServiceHosts
            serviceId={service.id}
            assignment={draft.assignment}
            onAssignment={(assignment) => set({ assignment })}
          />
        </div>
      </div>

      <div className="border-line border-t pt-4">
        <SectionHeading level={3}>What to ask the customer</SectionHeading>
        <div className="mt-2">
          <ServiceQuestions serviceId={service.id} />
        </div>
      </div>

      <div className="flex flex-col gap-(--gap-toolbar) text-sm">
        {/* The column every public route has always checked, and that no
            screen could set: the only way to stop selling something was to
            delete it, which a service with bookings refuses. Off keeps it
            and its history, and takes it off every page and private link. */}
        <label className="flex items-center gap-(--gap-toolbar)">
          <input
            type="checkbox"
            checked={draft.active !== false}
            onChange={(e) => set({ active: e.target.checked })}
          />
          Taking bookings
          <span className="text-xs" style={muted}>
            Off stops new bookings, public and private. Existing ones stay.
          </span>
        </label>
        <label className="flex items-center gap-(--gap-toolbar)">
          <input
            type="checkbox"
            checked={draft.publicBookable}
            onChange={(e) => set({ publicBookable: e.target.checked })}
          />
          On the public booking page
        </label>
        <label className="flex items-center gap-(--gap-toolbar)">
          <input
            type="checkbox"
            checked={draft.requiresConfirmation}
            onChange={(e) => set({ requiresConfirmation: e.target.checked })}
          />
          Booked but not agreed until somebody says yes
        </label>
        <label className="flex items-center gap-(--gap-toolbar)">
          <input
            type="checkbox"
            checked={draft.paymentMode === "invoice"}
            disabled={money.toCents(price) <= 0}
            title={
              money.toCents(price) <= 0
                ? "Give it a price first: there is nothing to invoice."
                : undefined
            }
            onChange={(e) =>
              set({ paymentMode: e.target.checked ? "invoice" : "none" })
            }
          />
          Raise an invoice when it is booked
        </label>
      </div>

      {save.error ? <ErrorNote error={save.error} /> : null}
      <Toolbar>
        <Button
          needs={{ scheduling: ["update"] }}
          onClick={() => save.mutate()}
          disabled={save.isPending || money.problem(price) !== undefined}
        >
          Save
        </Button>
        <Button variant="secondary" onClick={onDone}>
          Cancel
        </Button>
      </Toolbar>
    </Writable>
  );
}

function Services() {
  const qc = useQueryClient();
  const [name, setName] = useState("");
  const [duration, setDuration] = useState("60");
  const [price, setPrice] = useState("");
  const [seats, setSeats] = useState("1");
  const [charges, setCharges] = useState(false);
  const [travels, setTravels] = useState(false);
  const [editing, setEditing] = useState<string | null>(null);
  /** Asked twice, because deleting is the one press that cannot be undone. */
  const [confirming, setConfirming] = useState<string | null>(null);

  const services = useQuery({
    queryKey: ["scheduling", "services"],
    queryFn: () => api<{ services: Service[] }>("/api/scheduling/services"),
  });

  const refresh = () =>
    qc.invalidateQueries({ queryKey: ["scheduling", "services"] });

  const add = useMutation({
    mutationFn: () =>
      api("/api/scheduling/services", {
        method: "POST",
        body: JSON.stringify({
          name,
          durationMinutes: Number(duration) || 0,
          priceCents: money.toCents(price),
          seats: Math.max(1, Number(seats) || 1),
          paymentMode: charges ? "invoice" : "none",
          checkServiceArea: travels,
        }),
      }),
    onSuccess: () => {
      setName("");
      setPrice("");
      setSeats("1");
      setCharges(false);
      setTravels(false);
      refresh();
    },
  });

  /** On or off the page, in one press, without opening anything. */
  const toggle = useMutation({
    mutationFn: (service: Service) =>
      api(`/api/scheduling/services/${service.id}`, {
        method: "PATCH",
        body: JSON.stringify({ publicBookable: !service.publicBookable }),
      }),
    onSuccess: refresh,
  });

  const duplicate = useMutation({
    mutationFn: (id: string) =>
      api(`/api/scheduling/services/${id}/duplicate`, { method: "POST" }),
    onSuccess: refresh,
  });

  /**
   * Refused while anything has been booked, and the message says what to do
   * instead. The server decides that; this only reports it.
   */
  const remove = useMutation({
    mutationFn: (id: string) =>
      api(`/api/scheduling/services/${id}`, { method: "DELETE" }),
    onSuccess: refresh,
  });

  if (services.isLoading) return <Loading />;
  if (services.error) return <ErrorNote error={services.error} />;
  const rows = services.data?.services ?? [];
  const origin = typeof window === "undefined" ? "" : window.location.origin;

  return (
    <Page>
      <Card>
        {/* The boxes and both ticks only feed "Add", which posts on
            `scheduling:["create"]`. */}
        <Writable needs={{ scheduling: ["create"] }}>
          <div className="grid gap-(--gap-toolbar) sm:grid-cols-[minmax(0,1fr)_minmax(0,7rem)_minmax(0,7rem)_minmax(0,7rem)_auto]">
            <Field label="Name">
              <Input
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="Consultation"
              />
            </Field>
            <Field label="Minutes">
              <Input
                type="number"
                min="1"
                value={duration}
                onChange={(e) => setDuration(e.target.value)}
              />
            </Field>
            <Field label="Price">
              <Input
                figure="money"
                placeholder="0.00"
                value={price}
                onChange={(e) => setPrice(e.target.value)}
              />
            </Field>
            {/* One is an appointment: the hour is theirs. More is a class, and
              the time stays on the page until the last place goes. */}
            <Field label="Places">
              <Input
                type="number"
                min="1"
                value={seats}
                onChange={(e) => setSeats(e.target.value)}
              />
            </Field>
            <Toolbar>
              <Button
                needs={{ scheduling: ["create"] }}
                onClick={() => add.mutate()}
                disabled={
                  add.isPending ||
                  !name.trim() ||
                  money.problem(price) !== undefined
                }
              >
                Add
              </Button>
            </Toolbar>
          </div>
          {/* Invoicing owns money here, so this raises a document the customer
            recognises rather than taking a card in a second place. */}
          <label className="mt-3 flex items-center gap-(--gap-toolbar) text-sm">
            <input
              type="checkbox"
              checked={charges}
              disabled={!(money.toCents(price) > 0)}
              // Dimmed until there is a price, which it never said.
              title={
                money.toCents(price) > 0
                  ? undefined
                  : "Give it a price first: there is nothing to invoice."
              }
              onChange={(e) => setCharges(e.target.checked)}
            />
            Raise an invoice when it is booked
          </label>
          {charges ? (
            <p className="mt-1 text-xs" style={muted}>
              The customer gets an invoice for {price || "0.00"} the moment they
              book, and it goes straight into the books.
            </p>
          ) : null}
          {/* A job outside the patch is refused when it is asked for, rather
            than at eight the next morning. */}
          <label className="mt-2 flex items-center gap-(--gap-toolbar) text-sm">
            <input
              type="checkbox"
              checked={travels}
              onChange={(e) => setTravels(e.target.checked)}
            />
            We come to the customer — ask for an address, and check the postal
            code
          </label>
        </Writable>
        {add.error ? <ErrorNote error={add.error} /> : null}
      </Card>

      {remove.error ? <ErrorNote error={remove.error} /> : null}
      {/* Both change the list under the person's hands, so a failure that says
          nothing leaves the row looking like it simply refused to move. */}
      {toggle.error ? <ErrorNote error={toggle.error} /> : null}
      {duplicate.error ? <ErrorNote error={duplicate.error} /> : null}

      {rows.length === 0 ? (
        <Empty title="No services yet">
          A service is what a customer books: a name, how long it takes, and
          what it costs.
        </Empty>
      ) : (
        rows.map((service) => (
          <Card key={service.id}>
            <div className="flex flex-wrap items-start justify-between gap-(--gap-toolbar)">
              <div>
                <p className="font-medium">
                  {service.name}
                  {service.active === false ? (
                    <span className="ml-2 text-xs" style={muted}>
                      Inactive
                    </span>
                  ) : null}
                  <span className="ml-2 text-xs" style={muted}>
                    /book/{service.id.slice(0, 8)}
                  </span>
                </p>
                <p className="mt-1 text-xs" style={muted}>
                  {service.durationMinutes} min
                  {service.priceCents > 0
                    ? ` · ${formatMoney(service.priceCents)}`
                    : ""}
                  {service.seats > 1 ? ` · ${service.seats} places` : ""}
                  {service.checkServiceArea ? " · at the customer" : ""}
                  {service.paymentMode === "invoice"
                    ? " · invoices on booking"
                    : ""}
                </p>
              </div>
              <div className="flex flex-wrap items-center gap-(--gap-toolbar) text-xs">
                {/* On or off the public page, which is the switch a business
                    reaches for most, so it sits on the row. */}
                <label className="flex items-center gap-(--gap-toolbar)">
                  <input
                    type="checkbox"
                    checked={service.publicBookable}
                    disabled={!may("scheduling", "update")}
                    title={may("scheduling", "update") ? undefined : REFUSED}
                    onChange={() => toggle.mutate(service)}
                  />
                  Public
                </label>
                {/*
                  Each of these says which service it belongs to.

                  Seven services is seven rows of "Open", "Copy", "Edit",
                  "Duplicate", "Delete" — five words, each one repeated seven
                  times, and nothing in the accessible name to say whether this
                  Delete is the one for the puppy class or the grooming. The
                  words on screen stay as they are: the row is the context for
                  anybody who can see it.
                */}
                <a
                  className="link-muted"
                  href={`/book/${service.id}`}
                  target="_blank"
                  rel="noreferrer"
                  aria-label={`Open the booking page for ${service.name}`}
                >
                  Open
                </a>
                <Copy
                  text={`${origin}/book/${service.id}`}
                  name={`Copy the link to ${service.name}`}
                />
                {/* "View" to somebody who may not change it: the editor opens
                    dimmed for them, and an "Edit" that cannot edit is a
                    promise the next press breaks. */}
                <button
                  type="button"
                  className="link-muted"
                  aria-label={`${editing === service.id ? "Close" : may("scheduling", "update") ? "Edit" : "View"} ${service.name}`}
                  onClick={() =>
                    setEditing(editing === service.id ? null : service.id)
                  }
                >
                  {editing === service.id
                    ? "Close"
                    : may("scheduling", "update")
                      ? "Edit"
                      : "View"}
                </button>
                <MenuItem
                  className="link-muted w-auto p-0"
                  needs={{ scheduling: ["create"] }}
                  aria-label={`Duplicate ${service.name}`}
                  onClick={() => duplicate.mutate(service.id)}
                >
                  Duplicate
                </MenuItem>
                <MenuItem
                  className="link-danger w-auto p-0"
                  needs={{ scheduling: ["delete"] }}
                  aria-label={`Delete ${service.name}`}
                  onClick={() => {
                    if (confirming === service.id) {
                      remove.mutate(service.id);
                      setConfirming(null);
                    } else {
                      setConfirming(service.id);
                    }
                  }}
                >
                  {confirming === service.id ? "Really delete?" : "Delete"}
                </MenuItem>
              </div>
            </div>
            {editing === service.id ? (
              <ServiceEditor
                service={service}
                onDone={() => {
                  setEditing(null);
                  refresh();
                }}
              />
            ) : null}
          </Card>
        ))
      )}
    </Page>
  );
}

function Hours() {
  const qc = useQueryClient();
  const settings = useQuery({
    queryKey: ["scheduling", "settings"],
    queryFn: () =>
      api<{ settings: Settings; hours: Hour[] }>("/api/scheduling/settings"),
  });
  const [draft, setDraft] = useState<Hour[] | null>(null);

  const save = useMutation({
    mutationFn: (hours: Hour[]) =>
      api("/api/scheduling/hours", {
        method: "PUT",
        body: JSON.stringify({ hours }),
      }),
    onSuccess: () =>
      qc.invalidateQueries({ queryKey: ["scheduling", "settings"] }),
  });

  if (settings.isLoading) return <Loading />;
  if (settings.error) return <ErrorNote error={settings.error} />;

  const hours = draft ?? settings.data?.hours ?? [];
  /**
   * Every stretch of a day, not the first one.
   *
   * "Nine to twelve and two to five" is a lunch break, and both the table and
   * the slot generator have always handled several rows a weekday — the
   * generator loops over them. This screen held one pair per day and threw
   * the rest away on every edit, so the published line offering breaks was
   * true of the server and impossible in the product.
   */
  const forDay = (weekday: number) =>
    hours
      .filter((h) => h.weekday === weekday)
      .sort((a, b) => a.opensAt.localeCompare(b.opensAt));

  const replaceDay = (weekday: number, stretches: Hour[]) => {
    const next = [...hours.filter((h) => h.weekday !== weekday), ...stretches];
    setDraft(
      next.sort(
        (a, b) => a.weekday - b.weekday || a.opensAt.localeCompare(b.opensAt),
      ),
    );
  };

  const setStretch = (weekday: number, index: number, patch: Partial<Hour>) => {
    const day = forDay(weekday);
    replaceDay(
      weekday,
      day.map((h, i) => (i === index ? { ...h, ...patch } : h)),
    );
  };

  /*
   * A new stretch starts where the last one ended, which is what a break
   * means: the gap is the bit between them. An hour long by default, because
   * that is what a lunch break is until somebody says otherwise.
   */
  const addStretch = (weekday: number) => {
    const day = forDay(weekday);
    const last = day[day.length - 1];
    const from = last ? after(last.closesAt, 60) : "09:00";
    replaceDay(weekday, [
      ...day,
      { weekday, opensAt: from, closesAt: after(from, 180) },
    ]);
  };

  return (
    <div className="flex flex-col gap-(--gap-stack)">
      <Card>
        {/* Saved whole on `scheduling:["update"]`. The times, the breaks and
            the open and close presses only change the draft, so none of them
            carried a `needs`; the fieldset holds all of them. */}
        <Writable needs={{ scheduling: ["update"] }}>
          <div className="flex flex-col gap-(--gap-toolbar)">
            {WEEKDAYS.map((label, weekday) => {
              const day = forDay(weekday);
              return (
                <div
                  key={label}
                  /*
                   * Wide enough for the whole time control.
                   *
                   * At 6rem a browser showing a 12-hour clock clipped the am/pm
                   * off the end, so a business could not tell whether it closed
                   * at half past five in the morning or the evening — on the one
                   * screen where that is the entire question.
                   */
                  className="grid items-center gap-(--gap-toolbar) sm:grid-cols-[minmax(0,9rem)_minmax(0,9rem)_minmax(0,9rem)_auto]"
                >
                  <span className="font-medium text-sm">{label}</span>
                  {day.length > 0 ? (
                    <>
                      <div className="flex flex-col gap-(--gap-tight) sm:col-span-2">
                        {day.map((stretch, index) => (
                          <div
                            /*
                             * The stretch itself, not its position. Removing
                             * the first of three would otherwise hand the
                             * second one the first one's key and React would
                             * keep the old input's value under the new row.
                             */
                            key={`${label}-${stretch.opensAt}-${stretch.closesAt}`}
                            className="flex items-center gap-(--gap-toolbar)"
                          >
                            <Input
                              type="time"
                              aria-label={
                                index === 0
                                  ? `${label} opens at`
                                  : `${label} opens again at`
                              }
                              value={stretch.opensAt}
                              onChange={(e) =>
                                setStretch(weekday, index, {
                                  opensAt: e.target.value,
                                })
                              }
                            />
                            <Input
                              type="time"
                              aria-label={
                                index === 0 && day.length > 1
                                  ? `${label} breaks at`
                                  : `${label} closes at`
                              }
                              value={stretch.closesAt}
                              onChange={(e) =>
                                setStretch(weekday, index, {
                                  closesAt: e.target.value,
                                })
                              }
                            />
                            {day.length > 1 ? (
                              <MenuItem
                                className="link-muted text-xs w-auto p-0"
                                onClick={() =>
                                  replaceDay(
                                    weekday,
                                    day.filter((_, i) => i !== index),
                                  )
                                }
                              >
                                remove
                              </MenuItem>
                            ) : null}
                          </div>
                        ))}
                        <MenuItem
                          className="link text-xs w-auto p-0"
                          onClick={() => addStretch(weekday)}
                        >
                          {day.length > 1 ? "another stretch" : "add a break"}
                        </MenuItem>
                      </div>
                      {/*
                      A verb, because the button is an action.
                      It read "Closed" beside a day's opening times, which is
                      the state it would produce rather than the state it is
                      in — so an open Monday looked shut and a shut Sunday
                      said "Open". The word only ever describes now; the
                      button only ever says what pressing it does.
                    */}
                      <Button
                        variant="secondary"
                        onClick={() => replaceDay(weekday, [])}
                      >
                        Close {label}
                      </Button>
                    </>
                  ) : (
                    <>
                      <span className="text-sm sm:col-span-2" style={muted}>
                        Closed
                      </span>
                      <Button
                        variant="secondary"
                        onClick={() =>
                          replaceDay(weekday, [
                            { weekday, opensAt: "09:00", closesAt: "17:00" },
                          ])
                        }
                      >
                        Open {label}
                      </Button>
                    </>
                  )}
                </div>
              );
            })}
          </div>
          <Toolbar className="mt-3">
            <Button
              needs={{ scheduling: ["update"] }}
              onClick={() => save.mutate(hours)}
              disabled={save.isPending || draft === null}
            >
              {save.isPending ? "Saving…" : "Save hours"}
            </Button>
            <span className="text-xs" style={muted}>
              Times are in {settings.data?.settings.timeZone ?? "UTC"}
              {settings.data?.settings.ownTimeZone
                ? ", set for Booking under Settings."
                : ", the business's own timezone."}
            </span>
          </Toolbar>
        </Writable>
        {save.error ? <ErrorNote error={save.error} /> : null}
      </Card>
    </div>
  );
}

/**
 * When the business is open, in the four ways it can be said.
 *
 * The screen was one grid: the business's own opening hours, and nothing else.
 * Everything beside it was built and had no way in — named schedules, the days
 * that are exceptions to them, time off, and the calendars the business
 * already keeps. Four questions about availability, so four tabs rather than
 * four sidebar entries nobody would connect.
 */
const AVAILABILITY_TABS = [
  { id: "hours", label: "Opening hours" },
  { id: "schedules", label: "Schedules" },
  { id: "time-off", label: "Time off" },
  { id: "calendars", label: "Calendars" },
] as const;

function Availability() {
  const [tab, setTab] =
    useState<(typeof AVAILABILITY_TABS)[number]["id"]>("hours");

  return (
    <Page>
      <Tabs
        tabs={[...AVAILABILITY_TABS]}
        active={tab}
        onChange={(id) =>
          setTab(id as (typeof AVAILABILITY_TABS)[number]["id"])
        }
      />

      {tab === "hours" ? <Hours /> : null}
      {tab === "schedules" ? <Schedules /> : null}
      {tab === "time-off" ? <TimeOffPanel /> : null}
      {tab === "calendars" ? <Calendars /> : null}
    </Page>
  );
}

/**
 * A week, editable.
 *
 * Shared by the business's own hours and by every named schedule, because they
 * are the same question asked about a different owner and two grids that drift
 * apart is how one of them ends up missing the fix the other got.
 */
function WeekGrid({
  intervals,
  onChange,
}: {
  intervals: Interval[];
  onChange: (next: Interval[]) => void;
}) {
  const forDay = (weekday: number) =>
    intervals.filter((i) => i.weekday === weekday);

  const replace = (weekday: number, rows: Interval[]) =>
    onChange(
      [...intervals.filter((i) => i.weekday !== weekday), ...rows].sort(
        (a, b) => a.weekday - b.weekday || a.startsAt.localeCompare(b.startsAt),
      ),
    );

  return (
    <div className="flex flex-col gap-(--gap-toolbar)">
      {WEEKDAYS.map((label, weekday) => {
        const rows = forDay(weekday);
        return (
          <div
            key={label}
            className="grid gap-(--gap-toolbar) sm:grid-cols-[minmax(0,9rem)_minmax(0,1fr)] items-start"
          >
            <span className="pt-2 text-sm font-medium">{label}</span>
            <div className="flex flex-col gap-(--gap-tight)">
              {rows.length === 0 ? (
                <div className="flex items-center gap-(--gap-toolbar)">
                  <span className="text-sm" style={muted}>
                    Closed
                  </span>
                  <Button
                    variant="secondary"
                    onClick={() =>
                      replace(weekday, [
                        {
                          id: crypto.randomUUID(),
                          weekday,
                          startsAt: "09:00",
                          endsAt: "17:00",
                        },
                      ])
                    }
                    aria-label={`Open ${WEEKDAYS[weekday]}`}
                  >
                    Open
                  </Button>
                </div>
              ) : null}
              {rows.map((row, index) => {
                /*
                 * Which window this is, in words. A lunch break makes two on
                 * one day, and both read "Monday opens at" to a screen reader.
                 */
                const nth =
                  ["first", "second", "third", "fourth"][index] ??
                  `number ${index + 1}`;
                const which =
                  index === 0
                    ? WEEKDAYS[weekday]
                    : `${WEEKDAYS[weekday]}, ${nth} window,`;
                return (
                  <div
                    // Its own id, given here when the window is added: keying by
                    // position would remount the field somebody is typing in the
                    // moment a row above it is removed.
                    key={row.id}
                    className="flex flex-wrap items-center gap-(--gap-toolbar)"
                  >
                    {/*
                    Held to a width, because the field is full-width by
                    default and a day then took three lines: the opening time,
                    the word "to", and the closing time, each on its own row.
                    Wide enough for a 12-hour clock with its am/pm.
                  */}
                    <div className="w-32">
                      <Input
                        type="time"
                        aria-label={`${which} opens at`}
                        value={row.startsAt}
                        onChange={(e) =>
                          replace(
                            weekday,
                            rows.map((r, i) =>
                              i === index
                                ? { ...r, startsAt: e.target.value }
                                : r,
                            ),
                          )
                        }
                      />
                    </div>
                    <span className="text-sm" style={muted}>
                      to
                    </span>
                    <div className="w-32">
                      <Input
                        type="time"
                        aria-label={`${which} closes at`}
                        value={row.endsAt}
                        onChange={(e) =>
                          replace(
                            weekday,
                            rows.map((r, i) =>
                              i === index
                                ? { ...r, endsAt: e.target.value }
                                : r,
                            ),
                          )
                        }
                      />
                    </div>
                    <Button
                      variant="secondary"
                      onClick={() =>
                        replace(
                          weekday,
                          rows.filter((_, i) => i !== index),
                        )
                      }
                      aria-label={`Remove ${WEEKDAYS[weekday]}, ${nth} window`}
                    >
                      Remove
                    </Button>
                    {/* A lunch break is two windows on one day, which is the
                      whole reason a day is a list rather than a pair. */}
                    {index === rows.length - 1 ? (
                      <Button
                        variant="secondary"
                        onClick={() =>
                          replace(weekday, [
                            ...rows,
                            {
                              id: crypto.randomUUID(),
                              weekday,
                              startsAt: "14:00",
                              endsAt: "17:00",
                            },
                          ])
                        }
                        aria-label={`Add another window on ${WEEKDAYS[weekday]}`}
                      >
                        Add another
                      </Button>
                    ) : null}
                  </div>
                );
              })}
            </div>
          </div>
        );
      })}
    </div>
  );
}

/**
 * Named, reusable weeks.
 *
 * A business does not have one set of hours: consultations are Tuesday
 * mornings, site visits are all day Friday. Every one of these routes existed
 * and none of them had a screen, so the module could only ever say one thing
 * about when it was open.
 */
function Schedules() {
  const qc = useQueryClient();
  const [name, setName] = useState("");
  const [owner, setOwner] = useState("");
  const [renaming, setRenaming] = useState<string | null>(null);
  /*
   * The schedule whose name was being edited, so focus can go back to its
   * name when the box closes. The box and its buttons unmount on Save and
   * Cancel, and focus fell to the top of the page.
   */
  const renamedFrom = useRef<string | null>(null);
  const [renameTo, setRenameTo] = useState("");
  const [open, setOpen] = useState<string | null>(null);
  const [draft, setDraft] = useState<Interval[] | null>(null);
  const [confirming, setConfirming] = useState<string | null>(null);
  const [onDate, setOnDate] = useState("");
  const [closed, setClosed] = useState(true);
  const [from, setFrom] = useState("09:00");
  const [to, setTo] = useState("13:00");

  const schedules = useQuery({
    queryKey: ["scheduling", "schedules"],
    queryFn: () => api<{ schedules: Schedule[] }>("/api/scheduling/schedules"),
  });
  // A picker only; see the diary's note on this lookup.
  const people = useQuery({
    queryKey: ["scheduling", "people"],
    queryFn: () => api<{ people: Person[] }>("/api/scheduling/people"),
  });

  const refresh = () => {
    qc.invalidateQueries({ queryKey: ["scheduling", "schedules"] });
    // A service's schedule is named on the Services screen, so its list is
    // stale the moment one is renamed or removed.
    qc.invalidateQueries({ queryKey: ["scheduling", "services"] });
  };

  const create = useMutation({
    mutationFn: (body: {
      name: string;
      isDefault: boolean;
      ownerUserId: string | null;
    }) =>
      api("/api/scheduling/schedules", {
        method: "POST",
        body: JSON.stringify(body),
      }),
    onSuccess: () => {
      setName("");
      setOwner("");
      refresh();
    },
  });

  /**
   * Correcting one, which nothing could do.
   *
   * A schedule kept the name it was given and belonged to nobody, and the
   * business that made its first schedule the default was stuck with that
   * answer once it had four. Rebuilding to change a name loses the week and
   * every exception on it.
   */
  const correct = useMutation({
    mutationFn: (args: {
      id: string;
      body: Partial<{
        name: string;
        ownerUserId: string | null;
        isDefault: boolean;
        /** Empty means it follows the business's own. */
        timeZone: string;
      }>;
    }) =>
      api(`/api/scheduling/schedules/${args.id}`, {
        method: "PATCH",
        body: JSON.stringify(args.body),
      }),
    onSuccess: () => {
      setRenaming(null);
      refresh();
    },
  });

  const saveWeek = useMutation({
    mutationFn: (args: { id: string; intervals: Interval[] }) =>
      api(`/api/scheduling/schedules/${args.id}/hours`, {
        method: "PUT",
        body: JSON.stringify({ intervals: args.intervals }),
      }),
    onSuccess: () => {
      setDraft(null);
      refresh();
    },
  });

  const addOverride = useMutation({
    mutationFn: (args: { id: string }) =>
      api(`/api/scheduling/schedules/${args.id}/overrides`, {
        method: "POST",
        body: JSON.stringify({
          onDate,
          closed,
          startsAt: closed ? null : from,
          endsAt: closed ? null : to,
        }),
      }),
    onSuccess: () => {
      setOnDate("");
      refresh();
    },
  });

  const dropOverride = useMutation({
    mutationFn: (args: { id: string; overrideId: string }) =>
      api(`/api/scheduling/schedules/${args.id}/overrides/${args.overrideId}`, {
        method: "DELETE",
      }),
    onSuccess: refresh,
  });

  const remove = useMutation({
    mutationFn: (id: string) =>
      api(`/api/scheduling/schedules/${id}`, { method: "DELETE" }),
    onSuccess: () => {
      setConfirming(null);
      setOpen(null);
      refresh();
    },
  });

  if (schedules.isLoading) return <Loading />;
  if (schedules.error) return <ErrorNote error={schedules.error} />;

  const rows = schedules.data?.schedules ?? [];

  return (
    <div className="flex flex-col gap-(--gap-stack)">
      <Card>
        {/* A new schedule is a post on `scheduling:["create"]`. */}
        <Writable needs={{ scheduling: ["create"] }}>
          <Toolbar>
            <Field
              label="New schedule"
              hint="What it is for — “Consultations”, “Site visits”."
            >
              <Input
                value={name}
                placeholder="Consultations"
                onChange={(e) => setName(e.target.value)}
              />
            </Field>
            <Field label="Whose" hint="Leave as the business for shared hours.">
              <Select value={owner} onChange={(e) => setOwner(e.target.value)}>
                <option value="">The whole business</option>
                {(people.data?.people ?? []).map((p) => (
                  <option key={p.userId} value={p.userId}>
                    {p.name || p.email}
                  </option>
                ))}
              </Select>
            </Field>
            <Button
              needs={{ scheduling: ["create"] }}
              onClick={() =>
                create.mutate({
                  name,
                  isDefault: rows.length === 0,
                  ownerUserId: owner || null,
                })
              }
              disabled={!name.trim() || create.isPending}
            >
              {create.isPending ? "Adding…" : "Add"}
            </Button>
          </Toolbar>
        </Writable>
        {create.error ? <ErrorNote error={create.error} /> : null}
      </Card>

      {rows.length === 0 ? (
        <Empty title="No schedules yet">
          Without one, every service uses the opening hours above. A schedule
          lets a service keep its own week — Tuesday mornings for consultations,
          all day Friday for site visits.
        </Empty>
      ) : null}

      {rows.map((schedule) => {
        const showing = open === schedule.id;
        const intervals = showing
          ? (draft ?? schedule.intervals)
          : schedule.intervals;
        return (
          <Card key={schedule.id}>
            <div className="flex flex-wrap items-center justify-between gap-(--gap-toolbar)">
              <div>
                {renaming === schedule.id ? (
                  <span className="flex items-center gap-(--gap-toolbar)">
                    <Input
                      aria-label={`New name for ${schedule.name}`}
                      autoFocus
                      value={renameTo}
                      onChange={(e) => setRenameTo(e.target.value)}
                    />
                    <Button
                      needs={{ scheduling: ["update"] }}
                      onClick={() =>
                        correct.mutate({
                          id: schedule.id,
                          body: { name: renameTo },
                        })
                      }
                      disabled={!renameTo.trim() || correct.isPending}
                    >
                      Save
                    </Button>
                    <Button
                      variant="secondary"
                      onClick={() => setRenaming(null)}
                    >
                      Cancel
                    </Button>
                  </span>
                ) : (
                  // The name is the rename control, so it is dimmed like the
                  // save it opens — still readable, and saying why.
                  <button
                    type="button"
                    className="font-medium underline decoration-dotted"
                    disabled={!may("scheduling", "update")}
                    title={may("scheduling", "update") ? "Rename" : REFUSED}
                    ref={(el) => {
                      if (el && renamedFrom.current === schedule.id) {
                        renamedFrom.current = null;
                        el.focus();
                      }
                    }}
                    onClick={() => {
                      renamedFrom.current = schedule.id;
                      setRenameTo(schedule.name);
                      setRenaming(schedule.id);
                    }}
                  >
                    {schedule.name}
                  </button>
                )}
                {schedule.isDefault ? (
                  <span className="ml-2 text-xs" style={muted}>
                    Used when a service names none
                  </span>
                ) : (
                  <MenuItem
                    className="link-muted ml-2 w-auto p-0 text-xs"
                    needs={{ scheduling: ["update"] }}
                    onClick={() =>
                      correct.mutate({
                        id: schedule.id,
                        body: { isDefault: true },
                      })
                    }
                  >
                    Make this the default
                  </MenuItem>
                )}
                <div className="mt-1 flex items-center gap-(--gap-toolbar) text-xs">
                  <span style={muted}>Whose</span>
                  <Select
                    aria-label={`Whose ${schedule.name} is`}
                    value={schedule.ownerUserId ?? ""}
                    needs={{ scheduling: ["update"] }}
                    disabled={correct.isPending}
                    onChange={(e) =>
                      correct.mutate({
                        id: schedule.id,
                        body: { ownerUserId: e.target.value || null },
                      })
                    }
                  >
                    <option value="">The whole business</option>
                    {(people.data?.people ?? []).map((p) => (
                      <option key={p.userId} value={p.userId}>
                        {p.name || p.email}
                      </option>
                    ))}
                  </Select>
                </div>
                {/*
                 * The schedule's own timezone.
                 *
                 * Read by the slot engine since schedules were built and
                 * settable by both of its routes, with no field anywhere —
                 * so a business could not say the one thing the feature
                 * exists for: that this person keeps these hours somewhere
                 * else. Saved on leaving the box rather than per keystroke,
                 * since half a zone name is not a zone.
                 */}
                <div className="mt-1 flex items-center gap-(--gap-toolbar) text-xs">
                  <span style={muted}>Timezone</span>
                  <Input
                    className="w-48"
                    aria-label={`Timezone for ${schedule.name}`}
                    placeholder="Follows the business"
                    defaultValue={schedule.timeZone ?? ""}
                    needs={{ scheduling: ["update"] }}
                    disabled={correct.isPending}
                    onBlur={(e) => {
                      const zone = e.target.value.trim();
                      if (zone === (schedule.timeZone ?? "")) return;
                      correct.mutate({
                        id: schedule.id,
                        body: { timeZone: zone },
                      });
                    }}
                  />
                </div>
                <div className="text-xs" style={muted}>
                  {schedule.intervals.length === 0
                    ? "No hours — nothing on it can be booked"
                    : `${new Set(schedule.intervals.map((i) => i.weekday)).size} days a week`}
                  {schedule.overrides.length > 0
                    ? `, ${schedule.overrides.length} exception${schedule.overrides.length === 1 ? "" : "s"}`
                    : null}
                </div>
              </div>
              <Toolbar>
                {/* Live for a reader, as "View": it is the only place the
                    week's hours are shown, and what opens is dimmed. */}
                <Button
                  variant="secondary"
                  onClick={() => {
                    setDraft(null);
                    setOpen(showing ? null : schedule.id);
                  }}
                >
                  {showing
                    ? "Close"
                    : may("scheduling", "update")
                      ? "Edit"
                      : "View"}
                </Button>
                {confirming === schedule.id ? (
                  <>
                    <Button
                      needs={{ scheduling: ["delete"] }}
                      variant="danger"
                      onClick={() => remove.mutate(schedule.id)}
                      disabled={remove.isPending}
                    >
                      Really delete
                    </Button>
                    <Button
                      variant="secondary"
                      onClick={() => setConfirming(null)}
                    >
                      Keep
                    </Button>
                  </>
                ) : (
                  // Gated like the press it opens.
                  <Button
                    needs={{ scheduling: ["delete"] }}
                    variant="secondary"
                    onClick={() => setConfirming(schedule.id)}
                  >
                    Delete
                  </Button>
                )}
              </Toolbar>
            </div>
            {remove.error && confirming === null ? (
              <ErrorNote error={remove.error} />
            ) : null}
            {/* Renaming, handing a schedule to somebody, making it the default
                — all three go through `correct`, and all three failed in
                silence: the box closed, the name stayed, and only the next
                reload said otherwise. Keyed to the row that asked, since one
                mutation serves every card on the page. */}
            {correct.error && correct.variables?.id === schedule.id ? (
              <ErrorNote error={correct.error} />
            ) : null}

            {/* The week and its exceptions are saved on
                `scheduling:["update"]`, and the grid's own buttons only
                change the draft, so the fieldset holds them all. */}
            {showing ? (
              <Writable
                needs={{ scheduling: ["update"] }}
                className="mt-4 flex flex-col gap-(--gap-stack) border-line border-t pt-4"
              >
                <WeekGrid intervals={intervals} onChange={setDraft} />
                <Toolbar>
                  <Button
                    needs={{ scheduling: ["update"] }}
                    onClick={() =>
                      saveWeek.mutate({ id: schedule.id, intervals })
                    }
                    disabled={saveWeek.isPending || draft === null}
                  >
                    {saveWeek.isPending ? "Saving…" : "Save week"}
                  </Button>
                  {draft !== null ? (
                    <Button variant="secondary" onClick={() => setDraft(null)}>
                      Discard
                    </Button>
                  ) : null}
                </Toolbar>
                {saveWeek.error ? <ErrorNote error={saveWeek.error} /> : null}

                <div className="border-line border-t pt-4">
                  <SectionHeading level={3}>
                    Days that are different
                  </SectionHeading>
                  <p className="mb-2 text-xs" style={muted}>
                    Christmas Eve, a half day, the Saturday somebody is opening
                    specially. An exception beats the week above.
                  </p>
                  {schedule.overrides.length > 0 ? (
                    <Table headers={["Date", "Hours", ""]}>
                      {schedule.overrides.map((o) => (
                        <Row key={o.id}>
                          <td className="px-3 py-2">{o.onDate}</td>
                          <td className="px-3 py-2">
                            {o.closed
                              ? "Closed"
                              : `${o.startsAt ?? ""}–${o.endsAt ?? ""}`}
                          </td>
                          <td className="px-3 py-2 text-right">
                            {/* Not asked: a date and two times, both on the
                                row, typed back in as fast as read. */}
                            <Button
                              needs={{ scheduling: ["update"] }}
                              variant="secondary"
                              onClick={() =>
                                dropOverride.mutate({
                                  id: schedule.id,
                                  overrideId: o.id,
                                })
                              }
                            >
                              Remove
                            </Button>
                          </td>
                        </Row>
                      ))}
                    </Table>
                  ) : null}

                  <Toolbar className="mt-2">
                    <Field label="Date">
                      <Input
                        type="date"
                        value={onDate}
                        onChange={(e) => setOnDate(e.target.value)}
                      />
                    </Field>
                    <label className="flex items-center gap-(--gap-toolbar) pb-2 text-sm">
                      <input
                        type="checkbox"
                        checked={closed}
                        onChange={(e) => setClosed(e.target.checked)}
                      />
                      Closed all day
                    </label>
                    {closed ? null : (
                      <>
                        <Field label="From">
                          <Input
                            type="time"
                            value={from}
                            onChange={(e) => setFrom(e.target.value)}
                          />
                        </Field>
                        <Field label="To">
                          <Input
                            type="time"
                            value={to}
                            onChange={(e) => setTo(e.target.value)}
                          />
                        </Field>
                      </>
                    )}
                    <Button
                      needs={{ scheduling: ["update"] }}
                      onClick={() => addOverride.mutate({ id: schedule.id })}
                      disabled={!onDate || addOverride.isPending}
                    >
                      Add
                    </Button>
                  </Toolbar>
                  {addOverride.error ? (
                    <ErrorNote error={addOverride.error} />
                  ) : null}
                  {dropOverride.error ? (
                    <ErrorNote error={dropOverride.error} />
                  ) : null}
                </div>
              </Writable>
            ) : null}
          </Card>
        );
      })}
    </div>
  );
}

/**
 * Holidays, sickness, the blocked afternoon.
 *
 * The engine has always honoured these. Nothing could list them and nothing
 * could take one back, so a fortnight entered by mistake was a fortnight the
 * business could not sell.
 */
function TimeOffPanel() {
  const qc = useQueryClient();
  const [startsAt, setStartsAt] = useState("");
  const [endsAt, setEndsAt] = useState("");
  const [reason, setReason] = useState("");
  const [userId, setUserId] = useState("");

  const timeOff = useQuery({
    queryKey: ["scheduling", "time-off"],
    queryFn: () => api<{ timeOff: TimeOff[] }>("/api/scheduling/time-off"),
  });
  // A picker only; see the diary's note on this lookup.
  const people = useQuery({
    queryKey: ["scheduling", "people"],
    queryFn: () => api<{ people: Person[] }>("/api/scheduling/people"),
  });

  const refresh = () =>
    qc.invalidateQueries({ queryKey: ["scheduling", "time-off"] });

  const add = useMutation({
    mutationFn: () =>
      api("/api/scheduling/time-off", {
        method: "POST",
        /*
         * The typed strings, not `new Date` of them.
         *
         * `new Date("2026-10-12T09:00")` parses in the *browser's* zone, so a
         * receptionist on a laptop in another country blocked out hours the
         * business does not keep. The server reads a zone-less time as a wall
         * clock belonging to the organization, which is where the hours this is
         * compared against live — see `demandMomentTyped`.
         */
        body: JSON.stringify({
          startsAt,
          endsAt,
          reason: reason || null,
          userId: userId || null,
        }),
      }),
    onSuccess: () => {
      setStartsAt("");
      setEndsAt("");
      setReason("");
      refresh();
    },
  });

  const remove = useMutation({
    mutationFn: (id: string) =>
      api(`/api/scheduling/time-off/${id}`, { method: "DELETE" }),
    onSuccess: refresh,
  });

  if (timeOff.isLoading) return <Loading />;
  if (timeOff.error) return <ErrorNote error={timeOff.error} />;

  const rows = timeOff.data?.timeOff ?? [];

  return (
    <div className="flex flex-col gap-(--gap-stack)">
      <Card>
        {/* Blocking time out is a post on `scheduling:["create"]`. */}
        <Writable needs={{ scheduling: ["create"] }}>
          <div className="grid gap-(--gap-toolbar) sm:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_minmax(0,1fr)_minmax(0,1fr)_auto] sm:items-end">
            <Field label="From">
              <Input
                type="datetime-local"
                value={startsAt}
                onChange={(e) => setStartsAt(e.target.value)}
              />
            </Field>
            <Field label="Until">
              <Input
                type="datetime-local"
                value={endsAt}
                onChange={(e) => setEndsAt(e.target.value)}
              />
            </Field>
            {/*
            The hint lives under the row, not under this field.

            A hint on one cell of a grid makes that cell taller, and with the
            row aligned to its end the control above it rides up out of line
            with its neighbours. Same defect as the newsletter's maintenance
            screen, and the same fix: the note goes below the whole row.
          */}
            <Field label="Whose">
              <Select
                value={userId}
                onChange={(e) => setUserId(e.target.value)}
              >
                <option value="">The whole business</option>
                {(people.data?.people ?? []).map((p) => (
                  <option key={p.userId} value={p.userId}>
                    {p.name || p.email}
                  </option>
                ))}
              </Select>
            </Field>
            <Field label="Reason">
              <Input
                value={reason}
                placeholder="Half term"
                onChange={(e) => setReason(e.target.value)}
              />
            </Field>
            <Button
              needs={{ scheduling: ["create"] }}
              onClick={() => add.mutate()}
              disabled={!startsAt || !endsAt || add.isPending}
            >
              {add.isPending ? "Adding…" : "Block it out"}
            </Button>
          </div>
        </Writable>
        <p className="mt-2 text-xs" style={muted}>
          Nobody in particular blocks the whole business. Time blocked out is
          never offered on the booking page.
        </p>
        {add.error ? <ErrorNote error={add.error} /> : null}
      </Card>

      {rows.length === 0 ? (
        <Empty title="Nothing blocked out">
          Time blocked out here is never offered on the booking page. Past dates
          drop off this list on their own.
        </Empty>
      ) : (
        <Card>
          <Table headers={["From", "Until", "Whose", "Reason", ""]}>
            {rows.map((row) => (
              <Row key={row.id}>
                <td className="px-3 py-2">{formatDate(row.startsAt)}</td>
                <td className="px-3 py-2">{formatDate(row.endsAt)}</td>
                <td className="px-3 py-2">
                  {row.userId ? (row.name ?? "Someone") : "Everybody"}
                </td>
                <td className="px-3 py-2">{row.reason ?? ""}</td>
                <td className="px-3 py-2 text-right">
                  {/* Not asked: the row holds its own dates and reason, and
                      the form above puts it back. */}
                  <Button
                    needs={{ scheduling: ["delete"] }}
                    variant="secondary"
                    onClick={() => remove.mutate(row.id)}
                    disabled={remove.isPending}
                  >
                    Remove
                  </Button>
                </td>
              </Row>
            ))}
          </Table>
          {remove.error ? <ErrorNote error={remove.error} /> : null}
        </Card>
      )}
    </div>
  );
}

/**
 * The calendars the business already keeps.
 *
 * An hour in somebody's own Google, Outlook or Apple calendar is never offered
 * to a customer. What is stored is that they are busy and nothing else — no
 * titles, no attendees — and the address is a credential, so it is written
 * once and never shown again.
 */
/**
 * A diary's secret address is a credential. Your own is yours to connect; the
 * business's, a colleague's, and the bookings feed are gated on settings as
 * well, by the server and so here.
 */
const OWN = { scheduling: ["update"] };
const CONNECTS = { scheduling: ["update"], settings: ["update"] };

function Calendars() {
  const qc = useQueryClient();
  const [name, setName] = useState("");
  const [url, setUrl] = useState("");
  const [userId, setUserId] = useState("");
  const calendars = useQuery({
    queryKey: ["scheduling", "calendars"],
    queryFn: () =>
      api<{ calendars: CalendarFeed[]; you: string }>(
        "/api/scheduling/calendars",
      ),
  });
  const needsFor = (owner: string | null | undefined) =>
    owner && owner === calendars.data?.you ? OWN : CONNECTS;
  // A picker only; see the diary's note on this lookup.
  const people = useQuery({
    queryKey: ["scheduling", "people"],
    queryFn: () => api<{ people: Person[] }>("/api/scheduling/people"),
  });

  const refresh = () =>
    qc.invalidateQueries({ queryKey: ["scheduling", "calendars"] });

  const connect = useMutation({
    mutationFn: () =>
      api("/api/scheduling/calendars", {
        method: "POST",
        body: JSON.stringify({ name, url, userId: userId || null }),
      }),
    onSuccess: () => {
      setName("");
      setUrl("");
      refresh();
    },
  });

  const refetch = useMutation({
    mutationFn: (id: string) =>
      api(`/api/scheduling/calendars/${id}/refresh`, { method: "POST" }),
    onSuccess: refresh,
  });

  const remove = useMutation({
    mutationFn: (id: string) =>
      api(`/api/scheduling/calendars/${id}`, { method: "DELETE" }),
    onSuccess: refresh,
  });

  if (calendars.isLoading) return <Loading />;
  if (calendars.error) return <ErrorNote error={calendars.error} />;

  const rows = calendars.data?.calendars ?? [];

  return (
    <div className="flex flex-col gap-(--gap-stack)">
      <Card>
        {/* Connecting a calendar asks `scheduling:["update"]`. */}
        <Writable needs={OWN}>
          <div className="grid gap-(--gap-toolbar) sm:grid-cols-[minmax(0,1fr)_2fr_minmax(0,1fr)_auto] sm:items-end">
            <Field label="Name">
              <Input
                value={name}
                placeholder="Sam's diary"
                onChange={(e) => setName(e.target.value)}
              />
            </Field>
            {/* The hint is under the row: see the note on the time-off form. */}
            <Field label="Secret address">
              <Input
                type="url"
                value={url}
                placeholder="https://calendar.google.com/…/basic.ics"
                onChange={(e) => setUrl(e.target.value)}
              />
            </Field>
            <Field label="Whose">
              <Select
                value={userId}
                onChange={(e) => setUserId(e.target.value)}
              >
                <option value="">The whole business</option>
                {(people.data?.people ?? []).map((p) => (
                  <option key={p.userId} value={p.userId}>
                    {p.name || p.email}
                  </option>
                ))}
              </Select>
            </Field>
            <Button
              needs={needsFor(userId)}
              onClick={() => connect.mutate()}
              disabled={!name.trim() || !url.trim() || connect.isPending}
            >
              {connect.isPending ? "Connecting…" : "Connect"}
            </Button>
          </div>
        </Writable>
        <p className="mt-2 text-xs" style={muted}>
          The secret address is the private .ics link from Google, Outlook or
          Apple. It is stored and never shown again.
        </p>
        {connect.error ? <ErrorNote error={connect.error} /> : null}
      </Card>

      {rows.length === 0 ? (
        <Empty title="No calendars connected">
          Connect one and the hours already in it stop being offered to
          customers. Nothing is written back, and nothing but “busy” is read.
        </Empty>
      ) : (
        <Card>
          <Table headers={["Name", "From", "Whose", "Last checked", ""]}>
            {rows.map((feed) => (
              <Row key={feed.id}>
                <td className="px-3 py-2">{feed.name}</td>
                <td className="px-3 py-2">{feed.host ?? ""}</td>
                <td className="px-3 py-2">
                  {feed.userId
                    ? ((people.data?.people ?? []).find(
                        (p) => p.userId === feed.userId,
                      )?.name ?? "Someone")
                    : "Everybody"}
                </td>
                <td className="px-3 py-2">
                  {feed.lastError ? (
                    // A feed that stopped working is a diary nobody is
                    // reading, and every hour in it silently looks free.
                    <span style={{ color: "var(--text-danger)" }}>
                      {feed.lastError}
                    </span>
                  ) : feed.lastFetchedAt ? (
                    formatDate(feed.lastFetchedAt)
                  ) : (
                    <span style={muted}>Not yet</span>
                  )}
                </td>
                <td className="px-3 py-2 text-right">
                  <Toolbar className="justify-end">
                    <Button
                      needs={{ scheduling: ["update"] }}
                      variant="secondary"
                      onClick={() => refetch.mutate(feed.id)}
                      disabled={refetch.isPending}
                    >
                      Check now
                    </Button>
                    {/*
                      Asked, because nothing here can put it back. The address
                      is a credential and is never sent to this screen, so
                      whoever removes it needs the original link again — and
                      the hours it was blocking go on sale the moment it does.
                    */}
                    <ConfirmButton
                      needs={needsFor(feed.userId)}
                      variant="secondary"
                      danger
                      title={`Remove ${feed.name}?`}
                      message="Every hour this calendar was blocking becomes bookable at once. The address it reads is never shown here, so connecting it again means finding that link a second time."
                      confirmLabel="Remove it"
                      disabled={remove.isPending}
                      onConfirm={() => remove.mutate(feed.id)}
                    >
                      Remove
                    </ConfirmButton>
                  </Toolbar>
                </td>
              </Row>
            ))}
          </Table>
          {refetch.error ? <ErrorNote error={refetch.error} /> : null}
          {remove.error ? <ErrorNote error={remove.error} /> : null}
        </Card>
      )}
    </div>
  );
}

function SettingsPanel() {
  const qc = useQueryClient();
  const settings = useQuery({
    queryKey: ["scheduling", "settings"],
    queryFn: () =>
      api<{ settings: Settings; hours: Hour[]; country: string | null }>(
        "/api/scheduling/settings",
      ),
  });
  const [patch, setPatch] = useState<Partial<Settings>>({});
  const [feedUrl, setFeedUrl] = useState<string | null>(null);

  const save = useMutation({
    mutationFn: () =>
      api("/api/scheduling/settings", {
        method: "PUT",
        body: JSON.stringify(patch),
      }),
    onSuccess: () => {
      setPatch({});
      qc.invalidateQueries({ queryKey: ["scheduling", "settings"] });
    },
  });

  const calendar = useMutation({
    mutationFn: (rotate: boolean) =>
      api<{ url: string }>(
        `/api/scheduling/calendar${rotate ? "?rotate=1" : ""}`,
        { method: "POST" },
      ),
    onSuccess: (data) => setFeedUrl(data.url),
  });

  if (settings.isLoading) return <Loading />;
  if (settings.error) return <ErrorNote error={settings.error} />;
  const current = { ...settings.data?.settings, ...patch } as Settings;
  const area = areaCodesLabel(settings.data?.country);

  return (
    <Page width="prose">
      <Card>
        {/* Saved on `scheduling:["update"]`; a reader sees the settings and
            is told once why none of them will take. */}
        <Writable needs={{ scheduling: ["update"] }}>
          <div className="grid gap-(--gap-toolbar) sm:grid-cols-2">
            <Field
              label="Timezone"
              hint="Opening hours are wall-clock times in this zone. Leave it empty to use the business's own."
            >
              {/* The box holds Booking's own zone only; empty follows the
                  business, whose zone is shown so the default is visible. */}
              <Input
                value={
                  patch.timeZone !== undefined
                    ? patch.timeZone
                    : (current.ownTimeZone ?? "")
                }
                onChange={(e) =>
                  setPatch({ ...patch, timeZone: e.target.value })
                }
                placeholder={`The business's: ${current.businessTimeZone ?? "UTC"}`}
              />
            </Field>
            <Field label="Notify this address of new bookings">
              <Input
                type="email"
                value={current.notifyEmail ?? ""}
                onChange={(e) =>
                  setPatch({ ...patch, notifyEmail: e.target.value })
                }
              />
            </Field>
            <Field label="Least notice (minutes)">
              <Input
                type="number"
                min="0"
                value={current.leadTimeMinutes ?? 0}
                onChange={(e) =>
                  setPatch({
                    ...patch,
                    leadTimeMinutes: Number(e.target.value),
                  })
                }
              />
            </Field>
            {/* The far end of the same question, and the half that had no control.
              `horizonDays` has been on the settings row since the module was
              written and reached no screen, which did not matter while nothing
              read it either. Now that it bounds every public booking page, a
              business that wants three months instead of two has to be able to
              say so. */}
            <Field
              label="How far ahead the page offers (days)"
              hint="0 means no limit. A service can set its own window, which wins."
            >
              <Input
                type="number"
                min="0"
                value={current.horizonDays ?? 60}
                onChange={(e) =>
                  setPatch({ ...patch, horizonDays: Number(e.target.value) })
                }
              />
            </Field>
            <Field
              label="Remind customers (hours before)"
              hint="0 turns reminders off."
            >
              <Input
                type="number"
                min="0"
                value={current.reminderHoursBefore ?? 24}
                onChange={(e) =>
                  setPatch({
                    ...patch,
                    reminderHoursBefore: Number(e.target.value),
                  })
                }
              />
            </Field>
            {/* Codes rather than a radius: no map service to sign up for,
              and it is how a trade already describes its patch. Named the way
              the business's own country names them. */}
            <Field
              label={`${area.label} you travel to`}
              hint={`Comma separated, and a prefix covers everything under it — ${area.example}. Empty means anywhere.`}
            >
              <Input
                value={(current.serviceAreaCodes ?? []).join(", ")}
                onChange={(e) =>
                  setPatch({
                    ...patch,
                    serviceAreaCodes: e.target.value
                      .split(",")
                      .map((code) => code.trim())
                      .filter(Boolean),
                  })
                }
              />
            </Field>
            <Field
              label="Sites allowed to embed booking"
              hint="Comma separated. Empty means this site only."
            >
              <Input
                value={(current.allowedOrigins ?? []).join(", ")}
                onChange={(e) =>
                  setPatch({
                    ...patch,
                    allowedOrigins: e.target.value
                      .split(",")
                      .map((o) => o.trim())
                      .filter(Boolean),
                  })
                }
              />
            </Field>
          </div>
          <Toolbar className="mt-3">
            <Button
              needs={{ scheduling: ["update"] }}
              onClick={() => save.mutate()}
              disabled={save.isPending || Object.keys(patch).length === 0}
            >
              {save.isPending ? "Saving…" : "Save settings"}
            </Button>
          </Toolbar>
        </Writable>
        {save.error ? <ErrorNote error={save.error} /> : null}
      </Card>

      <Card>
        <SectionHeading level={3}>Calendar subscription</SectionHeading>
        <p className="mt-1 text-sm" style={muted}>
          Add this address to Google Calendar, Outlook or Apple Calendar and
          your bookings appear alongside everything else. Anyone with the link
          can read your bookings, so treat it as a password — rotating it
          disconnects every calendar already subscribed.
        </p>
        <Toolbar className="mt-3">
          <Button needs={CONNECTS} onClick={() => calendar.mutate(false)}>
            {feedUrl ? "Show address" : "Get address"}
          </Button>
          <Button
            needs={CONNECTS}
            variant="secondary"
            onClick={() => calendar.mutate(true)}
          >
            Rotate
          </Button>
        </Toolbar>
        {feedUrl ? (
          <pre className="mt-3 overflow-x-auto rounded-md border border-line p-(--pad-panel) text-xs">
            <code>{feedUrl}</code>
          </pre>
        ) : null}
        {calendar.error ? <ErrorNote error={calendar.error} /> : null}
      </Card>
    </Page>
  );
}

interface PrivateLink {
  id: string;
  serviceId: string;
  token: string;
  label: string | null;
  expiresAt: string | null;
  maxUses: number | null;
  usedCount: number;
}

/**
 * Links that book what the page does not offer.
 *
 * The service stays off the booking page and one customer still has to be able
 * to book it. A link expires on a date *or* after so many uses, never both —
 * "ten uses or the fifteenth, whichever" is a rule nobody can hold in their
 * head, so the form offers one or the other.
 */
/**
 * The code a business pastes into its website.
 *
 * It lives here rather than beside the script it drives because this bundle
 * is compiled on its own and cannot reach into the module's server code. The
 * attribute names are pinned by a test on that side.
 */
/**
 * The three calls that put booking on a website properly.
 *
 * This is the way to do it and the way the product's own documentation shows:
 * the calendar is the site's own markup, styled by the site, indexable, and not
 * a page inside a page. Anybody who can run a build step should use this.
 *
 * The script tag below it stays for the website somebody cannot rebuild — a
 * hosted site builder where pasting HTML is the only thing on offer. That is a
 * real business with a real shop, and "use the API" is not a path for them.
 */
function apiSnippet(base: string, serviceId: string): string {
  return [
    "// What can be booked, and the times free on a day",
    `GET  ${base}/api/booking/services`,
    `GET  ${base}/api/booking/slots?serviceId=${serviceId}&date=YYYY-MM-DD`,
    "",
    "// And the booking itself",
    `POST ${base}/api/booking`,
    "     { serviceId, startsAt, name, email, notes }",
  ].join("\n");
}

function embedSnippet(args: {
  base: string;
  serviceId: string;
  mode: "inline" | "button";
  label: string;
  height: string;
}): string {
  const src = `${args.base}/booking/embed.js`;
  if (args.mode === "inline") {
    return `<div data-sentrello-booking="${args.serviceId}" data-height="${args.height}"></div>\n<script src="${src}"></script>`;
  }
  return `<script src="${src}" data-mode="button" data-service="${args.serviceId}" data-label="${args.label}"></script>`;
}

/**
 * One button that puts something on the clipboard.
 *
 * A link nobody can copy is a link nobody uses, and asking somebody to select
 * a two-line script tag by hand is how the embed goes unused.
 */
/**
 * `label` is what the button says; `name` is what it is called.
 *
 * Seven services on a page means seven buttons saying "Copy", which is right on
 * the row and useless to anybody who cannot see the row. The word stays short
 * and the name says which link it copies.
 */
function Copy({
  text,
  label = "Copy",
  name,
}: {
  text: string;
  label?: string;
  name?: string;
}) {
  const [done, setDone] = useState(false);
  return (
    <button
      type="button"
      className="link-muted text-xs"
      aria-label={name}
      onClick={() => {
        navigator.clipboard?.writeText(text).then(
          () => {
            setDone(true);
            setTimeout(() => setDone(false), 1500);
          },
          // A denied clipboard is not worth an error banner; the text is on
          // the screen and can still be selected.
          () => undefined,
        );
      }}
    >
      {done ? "Copied" : label}
    </button>
  );
}

/**
 * Share — the public address of each service, and the code to put it on a
 * website.
 *
 * Two shapes, because those are the two things a business asks for: the
 * calendar sitting in the page, and a button that opens it over the page.
 * Both are an iframe of the booking page itself, so what they get on their
 * website is what they see when they open the link.
 */
function Share() {
  const [serviceId, setServiceId] = useState("");
  const [mode, setMode] = useState<"inline" | "button">("inline");
  const [label, setLabel] = useState("Book now");
  const [height, setHeight] = useState("720px");

  const services = useQuery({
    queryKey: ["scheduling", "services"],
    queryFn: () => api<{ services: Service[] }>("/api/scheduling/services"),
  });

  if (services.isLoading) return <Loading />;
  if (services.error) return <ErrorNote error={services.error} />;

  const all = services.data?.services ?? [];
  const bookable = all.filter((s) => s.publicBookable && s.active !== false);
  const origin = typeof window === "undefined" ? "" : window.location.origin;
  const chosen = serviceId || bookable[0]?.id || "";
  const snippet = chosen
    ? embedSnippet({ base: origin, serviceId: chosen, mode, label, height })
    : "";

  return (
    <Page>
      <Card>
        <SectionHeading level={3}>Your booking page</SectionHeading>
        <p className="mb-3 text-sm" style={muted}>
          Everything marked public is on it. Send the address, or put one
          service straight on your website below.
        </p>
        <Toolbar className="text-sm">
          <code className="text-xs">{`${origin}/book`}</code>
          <Copy text={`${origin}/book`} label="Copy link" />
          {/* One Open for the whole diary and one per service below, all
              of them called "Open". The address is beside each for anybody
              reading it. */}
          <a
            className="link-muted text-xs"
            aria-label="Open the booking page"
            href="/book"
            target="_blank"
            rel="noreferrer"
          >
            Open
          </a>
        </Toolbar>
      </Card>

      {bookable.length === 0 ? (
        <Empty title="Nothing is public yet">
          A service has to be bookable by the public before it has an address
          worth sharing.
        </Empty>
      ) : (
        <Table headers={["Service", "Address", ""]}>
          {bookable.map((service) => (
            <Row key={service.id}>
              <td className="py-2 font-medium">{service.name}</td>
              <td className="text-xs">
                <code>{`${origin}/book/${service.id}`}</code>
              </td>
              <td className="space-x-3 text-right">
                <Copy
                  text={`${origin}/book/${service.id}`}
                  name={`Copy the link to ${service.name}`}
                />
                <a
                  className="link-muted text-xs"
                  aria-label={`Open the booking page for ${service.name}`}
                  href={`/book/${service.id}`}
                  target="_blank"
                  rel="noreferrer"
                >
                  Open
                </a>
              </td>
            </Row>
          ))}
        </Table>
      )}

      <Card>
        <SectionHeading level={3}>Put it on your website</SectionHeading>
        <p className="mb-3 text-sm" style={muted}>
          If whoever looks after your website can change its code, use the API
          below — the calendar is then part of your site, styled like the rest
          of it, and search engines can read it. If you can only paste HTML into
          a page, the script tag underneath does the same job.
        </p>
        <div className="grid gap-(--gap-toolbar) sm:grid-cols-[minmax(0,1fr)_minmax(0,1fr)]">
          <Field label="Service">
            <Select
              value={chosen}
              onChange={(e) => setServiceId(e.target.value)}
            >
              {bookable.map((service) => (
                <option key={service.id} value={service.id}>
                  {service.name}
                </option>
              ))}
            </Select>
          </Field>
          <Field label="How it appears">
            <Select
              value={mode}
              onChange={(e) => setMode(e.target.value as "inline" | "button")}
            >
              <option value="inline">The calendar, in the page</option>
              <option value="button">A button that opens it</option>
            </Select>
          </Field>
          {mode === "inline" ? (
            <Field label="How tall">
              <Input
                value={height}
                onChange={(e) => setHeight(e.target.value)}
                placeholder="720px"
              />
            </Field>
          ) : (
            <Field label="What the button says">
              <Input
                value={label}
                onChange={(e) => setLabel(e.target.value)}
                placeholder="Book now"
              />
            </Field>
          )}
        </div>
        <div className="mt-4">
          <SectionHeading level={3}>The API</SectionHeading>
        </div>
        <pre className="overflow-x-auto rounded-md border border-line p-(--pad-panel) text-xs">
          <code>{apiSnippet(origin, chosen)}</code>
        </pre>
        <div className="mt-2">
          <Copy text={apiSnippet(origin, chosen)} label="Copy the calls" />
        </div>

        <div className="mt-5">
          <SectionHeading level={3}>
            Or paste this, if you cannot change your site's code
          </SectionHeading>
        </div>
        <pre className="overflow-x-auto rounded-md border border-line p-(--pad-panel) text-xs">
          <code>{snippet}</code>
        </pre>
        <div className="mt-2">
          <Copy text={snippet} label="Copy the code" />
        </div>
        {/* Framing is refused unless the site is on the list, so a business
            that pastes this and sees nothing knows exactly why. */}
        <p className="mt-3 text-xs" style={muted}>
          Add your website to <strong>Sites allowed to embed booking</strong>
          in Settings first. A browser will not show this on a site that is not
          on the list.
        </p>
      </Card>

      <PrivateLinks />
    </Page>
  );
}

function PrivateLinks() {
  const qc = useQueryClient();
  const [serviceId, setServiceId] = useState("");
  const [label, setLabel] = useState("");
  const [limit, setLimit] = useState<"none" | "date" | "uses">("none");
  const [expires, setExpires] = useState("");
  const [maxUses, setMaxUses] = useState("1");

  const services = useQuery({
    queryKey: ["scheduling", "services"],
    queryFn: () => api<{ services: Service[] }>("/api/scheduling/services"),
  });
  const chosen = serviceId || services.data?.services[0]?.id || "";

  const links = useQuery({
    queryKey: ["scheduling", "links", chosen],
    queryFn: () =>
      api<{ links: PrivateLink[] }>(`/api/scheduling/services/${chosen}/links`),
    enabled: Boolean(chosen),
  });

  const refresh = () =>
    qc.invalidateQueries({ queryKey: ["scheduling", "links"] });

  const make = useMutation({
    mutationFn: () =>
      api(`/api/scheduling/services/${chosen}/links`, {
        method: "POST",
        body: JSON.stringify({
          label: label || null,
          expiresAt: limit === "date" ? expires || null : null,
          maxUses: limit === "uses" ? Number(maxUses) || 1 : null,
        }),
      }),
    onSuccess: () => {
      setLabel("");
      setExpires("");
      setMaxUses("1");
      refresh();
    },
  });

  const revoke = useMutation({
    mutationFn: (id: string) =>
      api(`/api/scheduling/links/${id}`, { method: "DELETE" }),
    onSuccess: refresh,
  });

  if (services.isLoading) return <Loading />;
  const all = services.data?.services ?? [];
  if (all.length === 0) {
    return (
      <Empty title="No services yet">
        A link books one service. Add one first.
      </Empty>
    );
  }

  const rows = links.data?.links ?? [];
  const origin = typeof window === "undefined" ? "" : window.location.origin;

  return (
    <div className="flex flex-col gap-(--gap-stack)">
      <Card>
        <SectionHeading level={3}>A link for one person</SectionHeading>
        <p className="mb-3 text-sm" style={muted}>
          Whoever holds it can book, whether or not the service is on your
          public page. Send it to them and nobody else.
        </p>
        <div className="grid gap-(--gap-toolbar) sm:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_minmax(0,10rem)_auto]">
          <Field label="Service">
            <Select
              value={chosen}
              onChange={(e) => setServiceId(e.target.value)}
            >
              {all.map((service) => (
                <option key={service.id} value={service.id}>
                  {service.name}
                  {service.publicBookable ? "" : " (internal)"}
                </option>
              ))}
            </Select>
          </Field>
          {/*
            The service box stays live: it also chooses whose links are listed
            below, which is reading. The rest only shape a link that "Make one"
            stores on `scheduling:["update"]`, so each carries that `needs`.
          */}
          <Field label="What it is for">
            <Input
              value={label}
              needs={{ scheduling: ["update"] }}
              placeholder="Mrs Achterberg, site visit"
              onChange={(e) => setLabel(e.target.value)}
            />
          </Field>
          <Field label="Good for">
            <Select
              value={limit}
              needs={{ scheduling: ["update"] }}
              onChange={(e) =>
                setLimit(e.target.value as "none" | "date" | "uses")
              }
            >
              <option value="none">As long as it exists</option>
              <option value="date">Until a date</option>
              <option value="uses">A number of bookings</option>
            </Select>
          </Field>
          <Toolbar>
            <Button
              needs={{ scheduling: ["update"] }}
              onClick={() => make.mutate()}
              disabled={make.isPending}
            >
              Make one
            </Button>
          </Toolbar>
        </div>
        {limit === "date" ? (
          <Field label="Until">
            <Input
              type="date"
              className="mt-3 w-48"
              needs={{ scheduling: ["update"] }}
              value={expires}
              onChange={(e) => setExpires(e.target.value)}
            />
          </Field>
        ) : null}
        {limit === "uses" ? (
          <Field label="How many bookings">
            <Input
              type="number"
              min="1"
              className="mt-3 w-28"
              needs={{ scheduling: ["update"] }}
              value={maxUses}
              onChange={(e) => setMaxUses(e.target.value)}
            />
          </Field>
        ) : null}
        {make.error ? <ErrorNote error={make.error} /> : null}
      </Card>

      {rows.length === 0 ? (
        <Empty title="No links for that service">
          A link books one service at a time. Make one above and it is an
          address you can put in an email, on a card, or beside a name on your
          own website.
        </Empty>
      ) : (
        <Table headers={["For", "Link", "Good for", "Used", ""]}>
          {rows.map((row) => (
            <Row key={row.id}>
              <td className="py-2">{row.label ?? "—"}</td>
              <td className="text-xs">
                <code>{`${origin}/book/link/${row.token}`}</code>
              </td>
              <td style={muted}>
                {row.expiresAt
                  ? `until ${formatDate(row.expiresAt)}`
                  : row.maxUses
                    ? `${row.maxUses} booking(s)`
                    : "no limit"}
              </td>
              <td style={muted}>{row.usedCount}</td>
              <td className="text-right">
                {/* Not asked: no booking already made is touched, and a
                    fresh link is one press away above. */}
                <MenuItem
                  className="link-muted text-xs w-auto p-0"
                  needs={{ scheduling: ["update"] }}
                  onClick={() => revoke.mutate(row.id)}
                >
                  Revoke
                </MenuItem>
              </td>
            </Row>
          ))}
        </Table>
      )}
      {revoke.error ? <ErrorNote error={revoke.error} /> : null}
    </div>
  );
}

interface Troubleshooting {
  date: string;
  timeZone: string;
  slots: string[];
  hoursThatDay: { opensAt: string; closesAt: string }[];
  overrides: {
    closed: boolean;
    startsAt?: string | null;
    endsAt?: string | null;
  }[];
  busy: { startsAt: string; endsAt: string; source: string }[];
  leadTimeMinutes: number;
  notes: string[];
}

/**
 * Why a day has nothing on it.
 *
 * "Tuesday shows nothing" is the question this module gets, and the answer is
 * always one of a handful of things. This says which, from what availability
 * actually used rather than a second guess at it.
 */
function Troubleshoot() {
  const [serviceId, setServiceId] = useState("");
  /*
   * Today where the business is, not today in Greenwich.
   *
   * `toISOString().slice(0, 10)` is the UTC date, so from four in the
   * afternoon in Denver this screen opened on tomorrow — and the whole point
   * of it is answering "why did nothing show for today". The reader's own
   * clock was the first fix, and is wrong for whoever runs the diary from
   * another zone. Empty asks the server, which answers with today in the
   * zone the diary is kept in — the one every slot is worked out in.
   */
  const [date, setDate] = useState("");

  const services = useQuery({
    queryKey: ["scheduling", "services"],
    queryFn: () => api<{ services: Service[] }>("/api/scheduling/services"),
  });
  const chosen = serviceId || services.data?.services[0]?.id || "";

  const answer = useQuery({
    queryKey: ["scheduling", "troubleshoot", chosen, date],
    queryFn: () =>
      api<Troubleshooting>(
        `/api/scheduling/troubleshoot?serviceId=${chosen}&date=${date}`,
      ),
    enabled: Boolean(chosen),
  });

  if (services.isLoading) return <Loading />;
  // A call that failed is not a diary with no services in it, and telling
  // somebody to add one they already have is worse than saying nothing.
  if (services.error) return <ErrorNote error={services.error} />;
  const all = services.data?.services ?? [];
  if (all.length === 0) {
    return (
      <Empty title="No services yet">Add one, then ask about a day.</Empty>
    );
  }

  return (
    <Page>
      <Card>
        <div className="grid gap-(--gap-toolbar) sm:grid-cols-[minmax(0,1fr)_minmax(0,12rem)]">
          <Field label="Service">
            <Select
              value={chosen}
              onChange={(e) => setServiceId(e.target.value)}
            >
              {all.map((service) => (
                <option key={service.id} value={service.id}>
                  {service.name}
                </option>
              ))}
            </Select>
          </Field>
          <Field label="Day">
            <Input
              type="date"
              value={date || answer.data?.date || ""}
              onChange={(e) => setDate(e.target.value)}
            />
          </Field>
        </div>
      </Card>

      {answer.isLoading ? <Loading /> : null}
      {answer.error ? <ErrorNote error={answer.error} /> : null}
      {answer.data ? (
        <>
          <Card>
            <SectionHeading level={3}>
              {answer.data.slots.length} time(s) on offer
            </SectionHeading>
            <ul className="flex flex-col gap-(--gap-tight) text-sm">
              {answer.data.notes.map((note) => (
                <li key={note}>{note}</li>
              ))}
            </ul>
          </Card>

          <Card>
            <SectionHeading level={3}>What it looked at</SectionHeading>
            <p className="text-sm" style={muted}>
              Hours that day:{" "}
              {answer.data.hoursThatDay.length === 0
                ? "none set"
                : answer.data.hoursThatDay
                    .map((h) => `${h.opensAt}–${h.closesAt}`)
                    .join(", ")}
              {" · "}
              Notice required: {answer.data.leadTimeMinutes} min
              {" · "}
              Times shown in {answer.data.timeZone}
            </p>
            {answer.data.busy.length > 0 ? (
              <Table headers={["From", "Until", "What"]}>
                {answer.data.busy.map((b) => (
                  <Row key={`${b.startsAt}-${b.source}`}>
                    <td className="py-2">{formatDate(b.startsAt)}</td>
                    <td>{formatDate(b.endsAt)}</td>
                    <td style={muted}>{b.source}</td>
                  </Row>
                ))}
              </Table>
            ) : (
              <p className="mt-2 text-sm" style={muted}>
                Nothing is in the way that day.
              </p>
            )}
          </Card>
        </>
      ) : null}
    </Page>
  );
}

/**
 * Opening Booking opens the diary.
 *
 * A parent is not a screen — the host opens the first page under it — but the
 * id is registered too, so an older host that treats it as one still lands
 * somewhere useful rather than on nothing.
 */
registerScreen("scheduling", Bookings);
registerScreen("booking-diary", Bookings);
registerScreen("booking-services", Services);
registerScreen("booking-availability", Availability);
registerScreen("booking-share", Share);
// The page moved and grew; an older host still finds it under the old id.
registerScreen("booking-links", Share);
registerScreen("booking-troubleshoot", Troubleshoot);
registerScreen("booking-settings", SettingsPanel);
