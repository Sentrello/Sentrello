import "./index.css";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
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
  Toolbar,
  Writable,
  formatDate,
  formatMoney,
  muted,
} = ui;
const { toCents } = money;

/**
 * A typed figure as the whole number it is stored as, read as figures and
 * never as a float. Refuses what it cannot read, so no way into a save sends
 * a number nobody typed.
 */
function figureOf(
  typed: string,
  figure: "percent" | "quantity",
  decimals: number,
): number {
  const got = money.read(typed, figure, decimals);
  if ("reason" in got) throw new Error(got.reason);
  return got.value;
}

/** A whole number typed into a box, or null for an empty one. */
const wholeOf = (typed: string): number | null =>
  typed.trim() ? figureOf(typed, "quantity", 0) : null;
const { useListState, Pagination, SortMenu, useColumns, ColumnsMenu } = listUi;

/** The half of a contact this screen shows: who to bill, and what to call them. */
interface Contact {
  id: string;
  name: string;
  email: string | null;
}

/**
 * The people who pay every month.
 *
 * A subscription business spends its time on four questions: who is on which
 * plan, what are we owed each month, whose trial is about to end, and who has
 * given notice. This screen answers all four on sight, and the rest of it is
 * the handful of things anyone ever does to a subscription — pause, resume,
 * change plan, cancel.
 *
 * The billing itself is the recurring machinery Invoicing already had, which
 * is the point: one scheduler, one set of numbers reaching the ledger.
 */

interface Plan {
  id: string;
  name: string;
  description: string | null;
  unitPriceCents: number;
  billingInterval: string | null;
  billingIntervalCount: number;
  active: boolean;
  /** False when every subscription on this plan bills by invoice. */
  autoCollect: boolean;
}

interface Subscription {
  id: string;
  name: string | null;
  contactId: string;
  customerName: string | null;
  customerEmail: string | null;
  planItemId: string | null;
  planName: string | null;
  quantity: number;
  unitPriceCents: number | null;
  currency: string;
  interval: string;
  intervalCount: number;
  status: string;
  active: boolean;
  startedAt: string | null;
  trialEndsAt: string | null;
  nextRunAt: string;
  cancelAt: string | null;
  cancelledAt: string | null;
  generatedCount: number;
  lastGeneratedAt: string | null;
  autoSend: boolean;
  externalRef: string | null;
  discountKind: string | null;
  /** The one that used to stand, when none does now. */
  lastDiscount: {
    kind: string;
    value: number | null;
    perPeriodCents: number | null;
    endedAt: string;
    endReason: string | null;
  } | null;
  discountFollows: string | null;
  discountValue: number | null;
  discountPeriods: number | null;
  discountPerPeriodCents: number | null;
  listUnitPriceCents: number | null;
  /** This one subscription bills by invoice. */
  optedOut: boolean;
  /** Its whole plan bills by invoice. */
  planOptedOut: boolean;
  cardBrand: string | null;
  cardLast4: string | null;
}

/**
 * What the next invoice on one subscription will be, as the server plans it.
 *
 * `outcome` is what the run will do rather than a status: `bill`, `wait` for a
 * trial or a pause, `stop` where the agreement is over, `advance` for a free
 * plan, and `refuse` where somebody has to fix something before it can bill.
 * `says` is one sentence, written to be shown to a customer.
 */
interface NextInvoice {
  profileId: string;
  name: string;
  currency: string;
  period: { from: string; to: string } | null;
  money: {
    subtotalCents: number;
    taxCents: number;
    totalCents: number;
  } | null;
  says: string;
  outcome: "bill" | "wait" | "stop" | "advance" | "refuse";
  /**
   * What has been used so far, per meter. Part of `money.totalCents` already —
   * this is the breakdown, and the part of the figure that is still moving.
   */
  usage: {
    meter: string;
    /** Per meter, because one charge may price several. */
    quantities: { unit: string; label: string; quantity: number }[];
    amountCents: number;
    workings: { tier: number }[];
    from: string;
    to: string;
    /** False where this is carrying rather than being invoiced. */
    billing: boolean;
    says: string;
    /** `subscription`, or the interval this charge settles on. */
    settles: string;
  }[];
}

/** A row of tonight's run: the next invoice, and every one the run raises. */
interface TonightsRow extends NextInvoice {
  /** Oldest first; more than one when the run is catching up after a lapse. */
  invoices: {
    from: string;
    to: string;
    issueDate: string;
    dueDate: string;
    money: { totalCents: number };
  }[];
  /** Still owed past tonight's cap, raised from the next night. */
  more: number;
}

/** Something the business counts. */
interface Meter {
  id: string;
  code: string;
  label: string;
  unit: string;
  archivedAt: string | null;
}

/** What a plan charges for a meter. */
interface PlanCharge {
  id: string;
  /** What it is called on the invoice, and what distinguishes two charges. */
  name: string;
  measure: string;
  pricing: string;
  /**
   * A tier. For a counted charge, `blocks` per meter — and a block limit counts
   * blocks of its own size, not units. For a peak charge, `limits` per meter and
   * one price for the period.
   */
  tiers: {
    blocks?: {
      meterId: string;
      blockSize: number;
      blocks: number | null;
      blockCents: number;
    }[];
    limits?: { meterId: string; max: number | null }[];
    blockCents?: number;
  }[];
  /** Included each period before anything is charged, in millionths. */
  includedMicros: number;
  /** Below this the period carries instead of being invoiced. */
  minimumCents: number;
  /** How many periods it may carry before it bills regardless. */
  carryPeriods: number;
  /** period | monthly */
  billEvery: string;
}

/** One reading: what was used, when, and which batch it arrived in. */
interface Reading {
  id: string;
  quantity: number;
  at: string;
  reference: string;
  label: string;
  unit: string;
}

/** How a subscription's money is collected, as one word for the list. */
function collectionLabel(row: Subscription): string {
  if (row.optedOut || row.planOptedOut) return "by invoice";
  if (row.cardLast4) return `card ····${row.cardLast4}`;
  return "no card yet";
}

const INTERVALS = [
  { id: "weekly", label: "week" },
  { id: "monthly", label: "month" },
  { id: "quarterly", label: "quarter" },
  { id: "yearly", label: "year" },
];

const every = (interval: string, count: number) => {
  const label = INTERVALS.find((i) => i.id === interval)?.label ?? interval;
  return count > 1 ? `every ${count} ${label}s` : `every ${label}`;
};

/**
 * The figures and the rows every page of this module needs.
 *
 * Shared by the five screens rather than fetched five times: they are one
 * list, read four ways, and TanStack Query keeps one copy of it whichever
 * page asked.
 */
function useSubscriptionData() {
  const qc = useQueryClient();
  const subscriptions = useQuery({
    queryKey: ["subscriptions"],
    queryFn: () =>
      api<{ subscriptions: Subscription[]; monthlyRecurringCents: number }>(
        "/api/subscriptions",
      ),
  });
  const plans = useQuery({
    queryKey: ["plans"],
    queryFn: () => api<{ plans: Plan[] }>("/api/subscriptions/plans"),
  });
  /*
   * Whether this business allows pausing at all.
   *
   * Read here rather than on the settings screen alone, because the screens
   * that act on a subscription have to know: the route refuses a pause when
   * the setting is off, so a Pause button offered anyway is a control whose
   * only possible outcome is an error nobody asked for.
   */
  const settings = useQuery({
    queryKey: ["subscription-settings"],
    queryFn: () => api<{ allowPause: boolean }>("/api/subscriptions/settings"),
  });

  const refresh = () => {
    qc.invalidateQueries({ queryKey: ["subscriptions"] });
    qc.invalidateQueries({ queryKey: ["plans"] });
  };

  const rows = subscriptions.data?.subscriptions ?? [];
  const live = rows.filter((r) => r.active && r.status !== "cancelled");
  const trialing = rows.filter((r) => r.status === "trialing");
  const leaving = rows.filter((r) => r.cancelAt && r.status !== "cancelled");
  /*
   * "In trouble" is the two card-failure states together: past_due (being
   * chased) and unpaid (chased, given up, parked). A subscription business
   * loses more to failed cards than to cancellations, so this figure sits
   * beside the notice count rather than behind the tab.
   */
  const troubled = rows.filter(
    (r) => r.status === "past_due" || r.status === "unpaid",
  );

  return {
    subscriptions,
    plans,
    allowPause: settings.data?.allowPause === true,
    refresh,
    rows,
    live,
    trialing,
    leaving,
    troubled,
  };
}

/**
 * The figures, on every page of the module.
 *
 * They were the top of one screen with four tabs under them. The tabs are
 * pages in the sidebar now — James, 2026-09-20 — and the figures stayed
 * where they were, because "how many subscribers, how much a month, how many
 * cards are failing" is the question this module exists to answer and it
 * should not be a page somebody has to go back to.
 */
function Header({ data }: { data: ReturnType<typeof useSubscriptionData> }) {
  const { subscriptions, live, trialing, leaving, troubled } = data;
  return (
    <div className="grid gap-(--gap-toolbar) sm:grid-cols-5">
      <Figure label="Subscribers" value={String(live.length)} />
      <Figure
        label="Every month"
        value={formatMoney(subscriptions.data?.monthlyRecurringCents ?? 0)}
      />
      <Figure label="On trial" value={String(trialing.length)} />
      <Figure
        label="Giving notice"
        value={String(leaving.length)}
        warn={leaving.length > 0}
      />
      <Figure
        label="Payment trouble"
        value={String(troubled.length)}
        warn={troubled.length > 0}
      />
    </div>
  );
}

/**
 * One page of the module: the figures, then whatever that page is.
 *
 * Loading and errors are answered here rather than in each page, so the five
 * screens are the five things and not five copies of the same three lines.
 */
function Screen({
  children,
  width,
}: {
  children: (data: ReturnType<typeof useSubscriptionData>) => React.ReactNode;
  /**
   * How wide the page runs. The lists and the trends want the window; the
   * settings screen is a column of single controls, and a checkbox with a
   * metre of sentence beside it is the thing `prose` exists to stop.
   */
  width?: "full" | "prose";
}) {
  const data = useSubscriptionData();
  if (data.subscriptions.isLoading) return <Loading />;
  if (data.subscriptions.error)
    return <ErrorNote error={data.subscriptions.error} />;
  return (
    <Page width={width}>
      <Header data={data} />
      {children(data)}
    </Page>
  );
}

function Figure({
  label,
  value,
  warn,
}: {
  label: string;
  value: string;
  warn?: boolean;
}) {
  return (
    <Card>
      <p className="text-xs" style={muted}>
        {label}
      </p>
      <p
        className="money mt-1 text-xl font-semibold"
        style={warn ? { color: "var(--text-warning)" } : undefined}
      >
        {value}
      </p>
    </Card>
  );
}

function Subscribers({
  rows,
  plans,
  allowPause,
  onDone,
}: {
  rows: Subscription[];
  plans: Plan[];
  allowPause: boolean;
  onDone: () => void;
}) {
  const [contactId, setContactId] = useState("");
  const [search, setSearch] = useState("");
  const [planItemId, setPlanItemId] = useState("");
  const [trialDays, setTrialDays] = useState("");
  const [startsOn, setStartsOn] = useState("");
  /**
   * How many seats they are buying.
   *
   * The server has taken a seat count since the day this module shipped —
   * validated on the way in, priced in every quote, and a fixed discount
   * refuses one it cannot divide by. Nothing on these screens could set it.
   * The only door that moved a seat count was the Shop's account page, so a
   * business without the Shop had a feature it could not sell.
   */
  const [seats, setSeats] = useState("1");
  const [open, setOpen] = useState<string | null>(null);

  /**
   * Who to bill, asked for by name rather than fetched entire.
   *
   * `/api/contacts` caps an unpaged answer at a thousand rows and says so in
   * the body — `truncated: true`. This screen fetched it that way and put the
   * result straight into a dropdown, so a business past its thousandth
   * customer could not subscribe the ones that sort last: not an error, not a
   * message, simply a name that was never in the list. The only conclusion
   * available to whoever is looking at it is that the customer was never
   * added. Core found the same shape in five of its own pickers.
   *
   * So it searches the server instead — a page of twenty for whatever has
   * been typed, and the count of everything that matched, which is what makes
   * a short list readable as a short list rather than as the whole customer
   * base. Per keystroke, like Core's own lists: the query client caches each
   * term and twenty rows is a small answer.
   */
  const contacts = useQuery({
    queryKey: ["contacts", "subscribe-picker", search],
    queryFn: () =>
      api<{ contacts: Contact[]; total: number }>(
        `/api/contacts?page=1&perPage=20&q=${encodeURIComponent(search)}`,
      ),
  });
  const found = contacts.data?.contacts ?? [];
  const matched = contacts.data?.total ?? 0;

  const subscribe = useMutation({
    mutationFn: () => {
      const days = Number(trialDays);
      const trialEndsAt =
        Number.isFinite(days) && days > 0
          ? new Date(Date.now() + days * 86_400_000).toISOString()
          : null;
      return api("/api/subscriptions", {
        method: "POST",
        // Blank starts today, which is the common case. A subscription that
        // begins on the 1st, agreed on the 20th, is the other one — and the
        // route has always taken it.
        body: JSON.stringify({
          contactId,
          planItemId,
          trialEndsAt,
          startsOn: startsOn || undefined,
          quantity: Number(seats) || 1,
        }),
      });
    },
    onSuccess: () => {
      setTrialDays("");
      setSeats("1");
      onDone();
    },
  });

  const act = useMutation({
    mutationFn: (input: { id: string; body: Record<string, unknown> }) =>
      api(`/api/subscriptions/${input.id}`, {
        method: "PATCH",
        body: JSON.stringify(input.body),
      }),
    onSuccess: onDone,
  });

  const sellable = plans.filter((plan) => plan.active);

  /*
   * The widest list in the module: seven columns before the controls. Who and
   * what they pay stay — a subscriber list without the amount is a list of
   * names. The rest depends on the business: one plan billed one way makes
   * Plan, How often and Collection three columns that never differ between
   * rows.
   */
  const columns = useColumns("subscriptions", [
    { field: "customer", label: "Customer", fixed: true },
    { field: "plan", label: "Plan" },
    { field: "interval", label: "How often" },
    { field: "amount", label: "Each time", fixed: true },
    { field: "collection", label: "Collection" },
    { field: "status", label: "Status" },
    { field: "nextRunAt", label: "Next invoice" },
  ]);

  return (
    <div className="flex flex-col gap-(--gap-stack)">
      <Card>
        {/* The customer, plan, seats, free days and start were all typeable
            for a reader; subscribing posts on `subscriptions:["manage"]`. */}
        <Writable needs={{ subscriptions: ["manage"] }}>
          <div className="grid gap-(--gap-toolbar) sm:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_minmax(0,1fr)_minmax(0,5rem)_minmax(0,8rem)_minmax(0,9rem)_auto]">
            <Field label="Find a customer">
              <Input
                placeholder="Name or email"
                value={search}
                onChange={(e) => {
                  setSearch(e.target.value);
                  // The chosen one may not be in the next twenty, and a hidden
                  // id on a submit button is how somebody subscribes the wrong
                  // person.
                  setContactId("");
                }}
              />
            </Field>
            <Field
              label="Customer"
              hint={
                matched > found.length
                  ? `Showing ${found.length} of ${matched} — type more of the name.`
                  : undefined
              }
            >
              <Select
                value={contactId}
                onChange={(e) => setContactId(e.target.value)}
              >
                <option value="">Choose</option>
                {found.map((contact) => (
                  <option key={contact.id} value={contact.id}>
                    {contact.name}
                  </option>
                ))}
              </Select>
            </Field>
            <Field label="Plan">
              <Select
                value={planItemId}
                onChange={(e) => setPlanItemId(e.target.value)}
              >
                <option value="">Choose</option>
                {sellable.map((plan) => (
                  <option key={plan.id} value={plan.id}>
                    {plan.name} — {formatMoney(plan.unitPriceCents)}{" "}
                    {every(
                      plan.billingInterval ?? "monthly",
                      plan.billingIntervalCount,
                    )}
                  </option>
                ))}
              </Select>
            </Field>
            <Field label="Seats">
              <Input
                type="number"
                min="1"
                step="1"
                value={seats}
                onChange={(e) => setSeats(e.target.value)}
              />
            </Field>
            <Field label="Free days first">
              <Input
                type="number"
                min="0"
                placeholder="0"
                value={trialDays}
                onChange={(e) => setTrialDays(e.target.value)}
              />
            </Field>
            <Field label="Starts" hint="Blank is today.">
              <Input
                type="date"
                value={startsOn}
                onChange={(e) => setStartsOn(e.target.value)}
              />
            </Field>
            <div className="flex items-end">
              <Button
                needs={{ subscriptions: ["manage"] }}
                onClick={() => subscribe.mutate()}
                disabled={subscribe.isPending || !contactId || !planItemId}
              >
                Subscribe
              </Button>
            </div>
          </div>
        </Writable>
        {sellable.length === 0 ? (
          <p className="mt-2 text-xs" style={muted}>
            No plans yet — make one on the Plans tab, and it becomes something
            you can put people on.
          </p>
        ) : null}
        {subscribe.error ? <ErrorNote error={subscribe.error} /> : null}
      </Card>

      {rows.length === 0 ? (
        <Empty title="Nobody is subscribed yet">
          A subscription bills its plan on a schedule and raises a real invoice
          each period, in the same books as everything else.
        </Empty>
      ) : (
        <>
          <Toolbar>
            <ColumnsMenu state={columns} />
          </Toolbar>
          <Table
            headers={[
              "Customer",
              ...(columns.shown("plan") ? ["Plan"] : []),
              ...(columns.shown("interval") ? ["How often"] : []),
              { label: "Each time", money: true },
              ...(columns.shown("collection") ? ["Collection"] : []),
              ...(columns.shown("status") ? ["Status"] : []),
              ...(columns.shown("nextRunAt") ? ["Next invoice"] : []),
              "",
            ]}
          >
            {rows.map((row) => (
              <Row key={row.id}>
                <td className="py-2 font-medium">
                  <button
                    type="button"
                    className="link"
                    onClick={() => setOpen(open === row.id ? null : row.id)}
                  >
                    {row.customerName ?? "—"}
                  </button>
                </td>
                {columns.shown("plan") ? (
                  <td>{row.planName ?? row.name ?? "—"}</td>
                ) : null}
                {columns.shown("interval") ? (
                  <td style={muted}>
                    {every(row.interval, row.intervalCount)}
                  </td>
                ) : null}
                <td className="money">
                  {formatMoney(
                    (row.unitPriceCents ?? 0) * row.quantity,
                    row.currency,
                  )}
                </td>
                {/*
                "no card yet" is the state that must be seen: collection is
                automatic, nothing is on file, so this bills by invoice while
                looking like it should not. The others are calm facts.
              */}
                {columns.shown("collection") ? (
                  <td
                    className="text-xs"
                    style={
                      collectionLabel(row) === "by invoice" ? muted : undefined
                    }
                  >
                    {collectionLabel(row)}
                  </td>
                ) : null}
                {columns.shown("status") ? (
                  <td>
                    <StatusBadge
                      status={
                        row.cancelAt && row.status !== "cancelled"
                          ? "ending"
                          : row.status
                      }
                    />
                  </td>
                ) : null}
                {columns.shown("nextRunAt") ? (
                  <td>
                    {row.status === "cancelled"
                      ? "—"
                      : row.status === "paused"
                        ? "paused"
                        : formatDate(row.nextRunAt)}
                  </td>
                ) : null}
                {/*
                Each control carries the subscriber's name, which the eye does
                not need and a screen reader has nothing without.

                The column is read as "Pause" thirty-two times on a list of
                thirty-two subscribers, and there is no way to tell which one is
                about to stop being billed. The visible word stays short, because
                a table with "Pause Alice Smith" in every row is a table nobody
                can scan.
              */}
                <td className="space-x-2 text-xs">
                  {row.status === "paused" ? (
                    <MenuItem
                      className="link w-auto p-0"
                      needs={{ subscriptions: ["manage"] }}
                      onClick={() =>
                        act.mutate({ id: row.id, body: { action: "resume" } })
                      }
                      aria-label={`Resume ${row.customerName ?? "this subscription"}`}
                    >
                      Resume
                    </MenuItem>
                  ) : null}
                  {allowPause &&
                  (row.status === "active" || row.status === "trialing") ? (
                    <MenuItem
                      className="link w-auto p-0"
                      needs={{ subscriptions: ["manage"] }}
                      onClick={() =>
                        act.mutate({ id: row.id, body: { action: "pause" } })
                      }
                      aria-label={`Pause ${row.customerName ?? "this subscription"}`}
                    >
                      Pause
                    </MenuItem>
                  ) : null}
                  {row.cancelAt && row.status !== "cancelled" ? (
                    <MenuItem
                      className="link w-auto p-0"
                      needs={{ subscriptions: ["manage"] }}
                      onClick={() =>
                        act.mutate({ id: row.id, body: { action: "uncancel" } })
                      }
                      aria-label={`Keep them — ${row.customerName ?? "this subscription"} stays subscribed`}
                    >
                      Keep them
                    </MenuItem>
                  ) : null}
                  {row.status !== "cancelled" && !row.cancelAt ? (
                    <>
                      <MenuItem
                        className="link-muted w-auto p-0"
                        needs={{ subscriptions: ["manage"] }}
                        onClick={() =>
                          act.mutate({ id: row.id, body: { action: "cancel" } })
                        }
                        aria-label={`Cancel ${row.customerName ?? "this subscription"}`}
                      >
                        Cancel
                      </MenuItem>
                      {/*
                      Stopping now, rather than at the end of the period they
                      have already paid for.

                      The route has always taken it and nothing could ask for
                      it, so a disputed or fraudulent subscription kept billing
                      until its period ran out. It refunds nothing either way —
                      the difference is only whether one more invoice is raised.
                    */}
                      <MenuItem
                        className="link-muted w-auto p-0"
                        needs={{ subscriptions: ["manage"] }}
                        onClick={() =>
                          act.mutate({
                            id: row.id,
                            body: { action: "cancel", immediately: true },
                          })
                        }
                      >
                        Stop now
                      </MenuItem>
                    </>
                  ) : null}
                </td>
              </Row>
            ))}
          </Table>
        </>
      )}
      {act.error ? <ErrorNote error={act.error} /> : null}

      {open ? (
        <Detail
          subscription={rows.find((r) => r.id === open) as Subscription}
          plans={sellable}
          onDone={onDone}
          onClose={() => setOpen(null)}
        />
      ) : null}
    </div>
  );
}

/** One subscriber: what they pay, what they have been billed, what to change. */
/** What a mid-period change costs, as the server works it out. */
interface ProrationQuote {
  when: "immediate" | "next_period";
  currency: string;
  period: {
    start: string;
    end: string;
    daysTotal: number;
    daysRemaining: number;
  } | null;
  unusedCents: number;
  newChargeCents: number;
  netCents: number;
  taxCents: number;
  totalCents: number;
  chargeNowCents: number;
  creditNowCents: number;
  renewal: { onDate: string; totalCents: number };
  says: string[];
}

/**
 * The change, in figures and in sentences, before anybody agrees to it.
 *
 * Both, deliberately. The sentences are what a person reads out to a customer
 * on the phone; the figures are what they check against the invoice that
 * arrives. The confirm button carries the total it was shown, so a change
 * whose amount has moved since — a period that rolled over midnight, someone
 * else editing the price — is refused rather than made for a different number.
 */
function PlanChangeQuote({
  quote,
  loading,
  currency,
  pending,
  needs,
  onCancel,
  onConfirm,
}: {
  quote: ProrationQuote | undefined;
  loading: boolean;
  currency: string;
  pending: boolean;
  needs: Record<string, string[]>;
  onCancel: () => void;
  onConfirm: (totalCents: number) => void;
}) {
  if (loading || !quote) return <Loading />;
  return (
    <div className="mt-3 rounded border border-line p-3">
      <p className="text-sm font-medium">
        {quote.chargeNowCents > 0
          ? `${formatMoney(quote.chargeNowCents, currency)} to pay today`
          : quote.creditNowCents > 0
            ? `${formatMoney(quote.creditNowCents, currency)} credited to their account`
            : "Nothing to pay today"}
      </p>
      <ul
        className="mt-2 flex flex-col gap-(--gap-tight) text-xs"
        style={muted}
      >
        {quote.says.map((line) => (
          <li key={line}>{line}</li>
        ))}
      </ul>
      {quote.when === "immediate" && quote.period ? (
        <Table
          headers={["", { label: "Amount", money: true }]}
          /* The arithmetic spelled out, because somebody will check it. */
        >
          <Row>
            <td className="py-2">
              New terms, {quote.period.daysRemaining} of{" "}
              {quote.period.daysTotal} days
            </td>
            <td className="money">
              {formatMoney(quote.newChargeCents, currency)}
            </td>
          </Row>
          <Row>
            <td className="py-2">Less the same days already paid for</td>
            <td className="money">
              −{formatMoney(quote.unusedCents, currency)}
            </td>
          </Row>
          <Row>
            <td className="py-2">Tax</td>
            <td className="money">{formatMoney(quote.taxCents, currency)}</td>
          </Row>
        </Table>
      ) : null}
      <Toolbar className="mt-3">
        <Button
          needs={needs}
          onClick={() => onConfirm(quote.totalCents)}
          disabled={pending}
        >
          {quote.chargeNowCents > 0 ? "Confirm and charge" : "Confirm change"}
        </Button>
        <button type="button" className="text-xs link-muted" onClick={onCancel}>
          leave it as it is
        </button>
      </Toolbar>
    </div>
  );
}

function Detail({
  subscription,
  plans,
  onDone,
  onClose,
}: {
  subscription: Subscription;
  plans: Plan[];
  onDone: () => void;
  onClose: () => void;
}) {
  const [price, setPrice] = useState(
    subscription.unitPriceCents === null
      ? ""
      : (subscription.unitPriceCents / 100).toFixed(2),
  );
  /**
   * Their seat count, which until 28 September could be read here and
   * changed nowhere. `resolveTarget` has always validated it and the quote
   * has always priced it; the only door that could move one was the Shop's
   * account page, so a business without the Shop sold one seat or none.
   *
   * It goes through the quote with the price, because it is the same
   * question — what this subscription bills — and a seat added silently is
   * a bigger invoice nobody read first.
   */
  const [seats, setSeats] = useState(String(subscription.quantity));

  const invoices = useQuery({
    queryKey: ["subscription-invoices", subscription.id],
    queryFn: () =>
      api<{
        invoices: {
          id: string;
          number: string;
          status: string;
          issueDate: string;
          totalCents: number;
          currency: string;
        }[];
        total: number;
      }>(`/api/subscriptions/${subscription.id}/invoices`),
  });

  /**
   * What the next invoice will say, before it is sent.
   *
   * A dry run of the nightly job rather than a description of one: the server
   * answers through the same function the run obeys, so the figure here is the
   * figure that arrives. Worth having on this screen because "what will this
   * customer be charged" was a question nobody could answer without waiting —
   * and the three states that bill nothing, a trial, a pause and a plan
   * somebody has deleted, were invisible until the month went by.
   */
  const next = useQuery({
    queryKey: ["subscription-next-invoice", subscription.id],
    queryFn: () =>
      api<{ next: NextInvoice }>(
        `/api/subscriptions/${subscription.id}/next-invoice`,
      ),
  });

  /**
   * The change somebody has asked for but not yet agreed to.
   *
   * A plan change or a new price is quoted first and made second, always —
   * even when the business bills these at the next renewal, because "nothing
   * is charged today, and from the 14th they pay 80.00" is exactly as much a
   * thing somebody should read before it happens. A change that silently
   * charges a card is the bug, not the feature.
   */
  const [asked, setAsked] = useState<Record<string, unknown> | null>(null);

  const quote = useQuery({
    queryKey: ["plan-change-quote", subscription.id, JSON.stringify(asked)],
    enabled: asked !== null,
    queryFn: () =>
      api<{ quote: ProrationQuote }>(
        `/api/subscriptions/${subscription.id}/plan-change/quote`,
        { method: "POST", body: JSON.stringify(asked) },
      ),
  });

  const change = useMutation({
    mutationFn: (body: Record<string, unknown>) =>
      api(`/api/subscriptions/${subscription.id}`, {
        method: "PATCH",
        body: JSON.stringify(body),
      }),
    onSuccess: () => {
      setAsked(null);
      onDone();
    },
  });

  return (
    <Card>
      <SectionHeading
        hint={subscription.customerEmail ?? undefined}
        trailing={
          <button
            type="button"
            className="text-xs link-muted"
            onClick={onClose}
          >
            close
          </button>
        }
      >
        {subscription.customerName ?? "Subscriber"}
      </SectionHeading>

      <div className="grid gap-(--gap-toolbar) sm:grid-cols-[minmax(0,1fr)_minmax(0,9rem)_minmax(0,5rem)_auto]">
        <Field label="Move to plan">
          <Select
            value={
              (asked?.planItemId as string | undefined) ??
              subscription.planItemId ??
              ""
            }
            onChange={(e) =>
              setAsked({
                planItemId: e.target.value,
                quantity: Number(seats) || 1,
              })
            }
          >
            {plans.map((plan) => (
              <option key={plan.id} value={plan.id}>
                {plan.name}
              </option>
            ))}
          </Select>
        </Field>
        <Field label="Their price">
          <Input
            figure="price"
            value={price}
            onChange={(e) => setPrice(e.target.value)}
          />
        </Field>
        <Field label="Seats">
          <Input
            type="number"
            min="1"
            step="1"
            value={seats}
            onChange={(e) => setSeats(e.target.value)}
          />
        </Field>
        <div className="flex items-end">
          <Button
            onClick={() =>
              setAsked({
                // An empty box leaves the price as it is. It used to read as
                // nought, so changing only the seats made the plan free.
                ...(price.trim() ? { unitPriceCents: toCents(price) } : {}),
                quantity: Number(seats) || 1,
              })
            }
            disabled={
              change.isPending || money.problem(price, "price") !== undefined
            }
          >
            Quote this change
          </Button>
        </div>
      </div>
      {asked ? (
        <PlanChangeQuote
          quote={quote.data?.quote}
          loading={quote.isLoading}
          currency={subscription.currency}
          pending={change.isPending}
          needs={{ subscriptions: ["manage"] }}
          onCancel={() => setAsked(null)}
          onConfirm={(totalCents) =>
            change.mutate({ ...asked, expectTotalCents: totalCents })
          }
        />
      ) : (
        <p className="mt-2 text-xs" style={muted}>
          Change the plan, the price or the number of seats and you will be
          shown what it costs, when it is charged and what the next renewal
          comes to, before anything happens.
          {subscription.cancelAt
            ? ` Billing stops on ${formatDate(subscription.cancelAt)}.`
            : ""}
          {subscription.trialEndsAt
            ? ` Free until ${formatDate(subscription.trialEndsAt)}.`
            : ""}
        </p>
      )}
      {quote.error ? <ErrorNote error={quote.error} /> : null}
      {change.error ? <ErrorNote error={change.error} /> : null}

      <Collection subscription={subscription} onDone={onDone} />

      <Discount subscription={subscription} onDone={onDone} />

      <div className="mt-4">
        <SectionHeading level={3}>Next invoice</SectionHeading>
        {next.isLoading ? <Loading /> : null}
        {next.error ? <ErrorNote error={next.error} /> : null}
        {next.data ? (
          <div className="mt-1">
            {next.data.next.money && next.data.next.period ? (
              <>
                <p className="money text-lg font-semibold">
                  {formatMoney(
                    next.data.next.money.totalCents,
                    next.data.next.currency,
                  )}
                </p>
                <p className="text-sm" style={muted}>
                  {next.data.next.says}
                  {next.data.next.money.taxCents > 0
                    ? ` Including ${formatMoney(next.data.next.money.taxCents, next.data.next.currency)} tax.`
                    : ""}
                </p>
                {/*
                  What is still moving, named apart from what is not.

                  A figure that will be different tomorrow should say so: the
                  subscription's own price is agreed, and the usage is whatever
                  happens for the rest of the period. One total with no
                  breakdown invites the question this answers.
                */}
                {next.data.next.usage.length > 0 ? (
                  <div className="mt-1 text-sm" style={muted}>
                    {next.data.next.usage.map((used) => (
                      <div key={used.meter}>
                        {used.meter} —{" "}
                        {used.quantities
                          .map(
                            (count) =>
                              `${count.quantity} ${
                                count.quantity === 1
                                  ? count.unit
                                  : `${count.unit}s`
                              }`,
                          )
                          .join(", ") || "nothing"}{" "}
                        so far,{" "}
                        {formatMoney(used.amountCents, next.data.next.currency)}
                        {used.workings.length > 1
                          ? ` across ${used.workings.length} tiers`
                          : ""}
                        {/*
                          What is accruing but not yet being invoiced, said
                          rather than left out. A balance under the plan's
                          minimum is money owed on a bill that is not coming
                          this time, and a customer who cannot see it finds out
                          when two periods arrive at once.
                        */}
                        {used.billing ? null : (
                          <span style={{ color: "var(--text-warning)" }}>
                            {" "}
                            — {used.says}
                          </span>
                        )}
                        {used.settles !== "subscription" ? (
                          <span className="text-xs">
                            {" "}
                            settles {used.settles}
                          </span>
                        ) : null}
                      </div>
                    ))}
                    <div className="mt-1 text-xs">
                      Usage keeps counting until{" "}
                      {formatDate(subscription.nextRunAt)}, so this figure will
                      move.
                    </div>
                  </div>
                ) : null}
              </>
            ) : (
              /* Nothing will be billed, and the sentence says why in the words
                 a customer would be given. A blank where a figure goes is the
                 thing this panel exists to stop. */
              <p className="text-sm" style={muted}>
                {next.data.next.says}
              </p>
            )}
          </div>
        ) : null}
      </div>

      <Readings subscription={subscription} onRecorded={onDone} />

      <div className="mt-4">
        {/*
          Counted from the same answer the table below is drawn from.

          It used to read `generatedCount` — the periods the scheduler has
          billed — while the table listed the *contact's* invoices, so the
          heading and the rows under it disagreed on any customer with a
          second subscription or a one-off sale. Two numbers about one
          customer's money, on one screen, both wrong about the other.
        */}
        <SectionHeading level={3}>
          Billed so far — {invoices.data?.total ?? subscription.generatedCount}{" "}
          invoice
          {(invoices.data?.total ?? subscription.generatedCount) === 1
            ? ""
            : "s"}
        </SectionHeading>
        {invoices.isLoading ? <Loading /> : null}
        {invoices.data && invoices.data.invoices.length > 0 ? (
          <Table
            headers={[
              "Date",
              "Invoice",
              "Status",
              { label: "Amount", money: true },
            ]}
          >
            {invoices.data.invoices.map((invoice) => (
              <Row key={invoice.id}>
                <td className="py-2">{formatDate(invoice.issueDate)}</td>
                <td style={muted}>{invoice.number}</td>
                <td>
                  <StatusBadge status={invoice.status} />
                </td>
                <td className="money">
                  {formatMoney(invoice.totalCents, invoice.currency)}
                </td>
              </Row>
            ))}
          </Table>
        ) : null}
      </div>
    </Card>
  );
}

/**
 * How this subscriber's money is collected.
 *
 * Automatic is the default — that is what a subscription is — so the screen
 * leads with the card, or with its absence, which is the state that matters
 * most: collection is on and nothing can be charged, so invoices are waiting
 * to be paid by hand until a card arrives. The opt-out is here for the
 * customer who genuinely pays on invoice — purchase orders, a council — and
 * saying "by invoice" is a setting, not a failure.
 */
function Collection({
  subscription,
  onDone,
}: {
  subscription: Subscription;
  onDone: () => void;
}) {
  const [linkSent, setLinkSent] = useState<{
    url: string;
    emailed: boolean;
  } | null>(null);

  const processor = useQuery({
    queryKey: ["autopay-processor"],
    queryFn: () =>
      api<{
        processor: {
          configured: boolean;
          provider: string | null;
          mode: string | null;
        };
      }>("/api/subscriptions/autopay"),
  });

  const setCollection = useMutation({
    mutationFn: (autoCollect: boolean) =>
      api(`/api/subscriptions/${subscription.id}`, {
        method: "PATCH",
        body: JSON.stringify({ autoCollect }),
      }),
    onSuccess: onDone,
  });
  const askForCard = useMutation({
    mutationFn: () =>
      api<{ url: string; emailed: boolean }>(
        `/api/subscriptions/${subscription.id}/request-card`,
        { method: "POST" },
      ),
    onSuccess: (got) => setLinkSent(got),
  });
  const removeCard = useMutation({
    mutationFn: () =>
      api(`/api/subscriptions/${subscription.id}/card`, { method: "DELETE" }),
    onSuccess: onDone,
  });

  const off = subscription.optedOut || subscription.planOptedOut;
  const configured = processor.data?.processor.configured ?? false;

  return (
    <div className="mt-4">
      <SectionHeading level={3}>Collection</SectionHeading>
      <p className="mt-1 text-sm">
        {off ? (
          <>
            Billed by invoice — each period raises an invoice and waits to be
            paid.
            {subscription.planOptedOut ? (
              <span className="ml-2 text-xs" style={muted}>
                Set on the whole plan, from the Plans tab.
              </span>
            ) : null}
          </>
        ) : subscription.cardLast4 ? (
          <>
            Charged automatically — {subscription.cardBrand ?? "card"} ending{" "}
            {subscription.cardLast4}, saved by the customer.
          </>
        ) : (
          <>
            Set to charge automatically, but <strong>no card is on file</strong>{" "}
            — invoices wait to be paid by hand until the customer saves one.
          </>
        )}
      </p>
      {!configured && !off ? (
        <p className="mt-1 text-xs" style={muted}>
          Automatic collection needs a card processor connected in Settings →
          Connections.
        </p>
      ) : null}
      <div className="mt-2 space-x-3 text-xs">
        {!subscription.planOptedOut ? (
          <MenuItem
            className="link w-auto p-0"
            needs={{ subscriptions: ["manage"] }}
            onClick={() => setCollection.mutate(off)}
            disabled={setCollection.isPending}
          >
            {off ? "Charge automatically" : "Bill by invoice instead"}
          </MenuItem>
        ) : null}
        {!off && configured && !subscription.cardLast4 ? (
          <MenuItem
            className="link w-auto p-0"
            needs={{ subscriptions: ["manage"] }}
            onClick={() => askForCard.mutate()}
            disabled={askForCard.isPending}
          >
            Email a card request
          </MenuItem>
        ) : null}
        {subscription.cardLast4 ? (
          /*
            Asked, because nobody on this side can type it back in. The card
            lives at the processor and only the customer can put another one
            there, which makes this the one press here that needs them.
          */
          <ConfirmButton
            needs={{ subscriptions: ["manage"] }}
            danger
            className="link-muted"
            title={`Remove the card ending ${subscription.cardLast4}?`}
            message="The next invoice will not collect itself. Nobody here can enter a card on the customer's behalf — the way back is to email them a card request and wait for them to fill it in."
            confirmLabel="Remove it"
            disabled={removeCard.isPending}
            onConfirm={() => removeCard.mutate()}
          >
            Remove the card
          </ConfirmButton>
        ) : null}
      </div>
      {linkSent ? (
        <p className="mt-1 text-xs" style={muted}>
          {linkSent.emailed
            ? "Sent. The card is typed into the processor's own page — it never touches this software."
            : "Mail isn't configured, but the link works — copy it to the customer:"}{" "}
          {linkSent.emailed ? null : linkSent.url}
        </p>
      ) : null}
      {setCollection.error ? <ErrorNote error={setCollection.error} /> : null}
      {askForCard.error ? <ErrorNote error={askForCard.error} /> : null}
      {removeCard.error ? <ErrorNote error={removeCard.error} /> : null}
    </div>
  );
}

/**
 * What happens to the money when somebody changes plan mid-period.
 *
 * Said in the business's own words rather than a processor's: the choice is
 * whether a change waits for the next renewal or is settled today, and the
 * default is to wait, because that is the answer that cannot surprise a
 * subscriber.
 */
function ProrationSettings() {
  const qc = useQueryClient();
  const settings = useQuery({
    queryKey: ["proration-settings"],
    queryFn: () =>
      api<{ policy: string }>("/api/subscriptions/proration/settings"),
  });

  const save = useMutation({
    mutationFn: (policy: string) =>
      api("/api/subscriptions/proration/settings", {
        method: "PUT",
        body: JSON.stringify({ policy }),
      }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["proration-settings"] });
    },
  });

  if (!settings.data) return null;

  return (
    <Card>
      <SectionHeading level={3}>Changing plan mid-period</SectionHeading>
      <div className="grid gap-(--gap-toolbar) sm:grid-cols-[minmax(0,22rem)_auto]">
        <Field label="When an upgrade or downgrade takes effect">
          {/*
            Two words each, not a sentence.

            "At their next renewal — nothing is charged today" is 322px and
            this column is 22rem, so the half that explained it was the half
            that got cut off. The paragraph below already explains both, and
            a select is a poor place to explain anything.
          */}
          <Select
            needs={{ subscriptions: ["manage"] }}
            value={settings.data.policy}
            onChange={(e) => save.mutate(e.target.value)}
          >
            <option value="next_period">At their next renewal</option>
            <option value="immediate">Straight away</option>
          </Select>
        </Field>
      </div>
      <p className="mt-2 text-xs" style={muted}>
        At their next renewal means nothing is charged today: the change waits,
        and the new price appears on the next invoice. Straight away settles the
        difference now — the days left of the period are charged at the new
        price, less what was already paid for them. A downgrade goes the other
        way: the unused days become credit on the subscriber&rsquo;s account and
        come off their next invoice. Nothing is refunded to a card.
      </p>
      {save.error ? <ErrorNote error={save.error} /> : null}
    </Card>
  );
}

function Plans({ plans, onDone }: { plans: Plan[]; onDone: () => void }) {
  const [name, setName] = useState("");
  const [price, setPrice] = useState("");
  const [interval, setInterval] = useState("monthly");
  const [taxId, setTaxId] = useState("");
  /*
   * Something already on the price list, rather than a new plan.
   *
   * A business selling "Support, monthly" as an invoice line already has the
   * item, the price and the tax on it. Adding a period is the only thing that
   * makes it a plan, and retyping the rest is how two names for one thing end
   * up on two invoices.
   */
  const [promote, setPromote] = useState("");

  const items = useQuery({
    queryKey: ["invoicing-items"],
    queryFn: () =>
      api<{
        items: { id: string; name: string; billingInterval: string | null }[];
      }>("/api/invoicing/items"),
  });
  const taxes = useQuery({
    queryKey: ["invoicing-taxes"],
    queryFn: () =>
      api<{
        taxes: {
          id: string;
          name: string;
          /** @deprecated Basis points. `ratePpm` is the exact rate when set. */
          rateBp: number;
          ratePpm: number | null;
          active: boolean;
        }[];
      }>("/api/invoicing/taxes"),
  });
  // Only what is not already a plan: promoting one twice does nothing.
  const promotable = (items.data?.items ?? []).filter(
    (i) => !i.billingInterval,
  );
  const rates = (taxes.data?.taxes ?? []).filter((t) => t.active);

  const create = useMutation({
    mutationFn: () =>
      api("/api/subscriptions/plans", {
        method: "POST",
        body: JSON.stringify(
          promote
            ? { itemId: promote, billingInterval: interval }
            : {
                name,
                unitPriceCents: toCents(price),
                billingInterval: interval,
                taxDefinitionId: taxId || null,
              },
        ),
      }),
    onSuccess: () => {
      setName("");
      setPrice("");
      setTaxId("");
      setPromote("");
      items.refetch();
      onDone();
    },
  });

  const withdraw = useMutation({
    mutationFn: (id: string) =>
      api(`/api/subscriptions/plans/${id}`, { method: "DELETE" }),
    onSuccess: onDone,
  });

  /**
   * Whether every subscription on this plan bills by invoice instead of
   * charging the saved card. For the plan sold to customers who pay on
   * purchase orders — one setting here instead of one per subscriber.
   */
  const setCollection = useMutation({
    mutationFn: (input: { id: string; autoCollect: boolean }) =>
      api(`/api/subscriptions/plans/${input.id}`, {
        method: "PATCH",
        body: JSON.stringify({ autoCollect: input.autoCollect }),
      }),
    onSuccess: onDone,
  });

  return (
    <div className="flex flex-col gap-(--gap-stack)">
      {/* The proration policy is not here. It moved to Settings, where it is
          findable, and the copy that stayed behind meant the same control was
          editable in two places — with no sign on either that the other
          existed. */}
      <Card>
        {/* The new-plan boxes were typeable for a reader; a plan posts on
            `subscriptions:["manage"]`. */}
        <Writable needs={{ subscriptions: ["manage"] }}>
          <div className="grid gap-(--gap-toolbar) sm:grid-cols-[minmax(0,1fr)_minmax(0,9rem)_minmax(0,10rem)_auto]">
            <Field label="Plan">
              <Input
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="Support, monthly"
                disabled={Boolean(promote)}
              />
            </Field>
            <Field label="Price">
              <Input
                figure="price"
                placeholder="0.00"
                value={price}
                onChange={(e) => setPrice(e.target.value)}
                disabled={Boolean(promote)}
              />
            </Field>
            <Field label="Billed">
              <Select
                value={interval}
                onChange={(e) => setInterval(e.target.value)}
              >
                {INTERVALS.map((i) => (
                  <option key={i.id} value={i.id}>
                    every {i.label}
                  </option>
                ))}
              </Select>
            </Field>
            <div className="flex items-end">
              <Button
                needs={{ subscriptions: ["manage"] }}
                onClick={() => create.mutate()}
                disabled={
                  create.isPending ||
                  (!promote &&
                    (!name ||
                      !price.trim() ||
                      money.problem(price, "price") !== undefined))
                }
              >
                Add plan
              </Button>
            </div>
            <Field label="Tax" hint="What this is taxed at each time it bills.">
              <Select
                value={taxId}
                onChange={(e) => setTaxId(e.target.value)}
                disabled={Boolean(promote)}
              >
                <option value="">No tax</option>
                {rates.map((tax) => (
                  <option key={tax.id} value={tax.id}>
                    {/*
                    `ratePpm ?? rateBp × 100`, which is what every other
                    screen reads. Basis points cannot hold Quebec's 9.975%:
                    the row stores 99,750 millionths and rounds to 998 basis
                    points, so this dropdown offered "QST (9.98%)" for a tax
                    charged at 9.975% — a wrong number in the one market the
                    finer unit exists for.
                  */}
                    {tax.name} (
                    {((tax.ratePpm ?? tax.rateBp * 100) / 10_000)
                      .toFixed(4)
                      .replace(/0+$/, "")
                      .replace(/\.$/, "")}
                    %)
                  </option>
                ))}
              </Select>
            </Field>
            <Field
              label="Or something you already sell"
              hint="Adds a period to an item on your price list, keeping its price and tax."
            >
              <Select
                value={promote}
                onChange={(e) => setPromote(e.target.value)}
              >
                <option value="">Not this time</option>
                {promotable.map((item) => (
                  <option key={item.id} value={item.id}>
                    {item.name}
                  </option>
                ))}
              </Select>
            </Field>
          </div>
        </Writable>
        <p className="mt-2 text-xs" style={muted}>
          A plan is something you sell with a period attached — priced and taxed
          exactly like any other line on an invoice, because that is what it
          becomes each time it bills.
        </p>
        {create.error ? <ErrorNote error={create.error} /> : null}
      </Card>

      {plans.length === 0 ? (
        <Empty title="No plans yet">
          Make one above. Everybody you put on it is billed on its period, and
          each period raises a real invoice in the same books as everything else
          you sell.
        </Empty>
      ) : (
        <Table
          headers={[
            "Plan",
            { label: "Price", money: true },
            "Billed",
            "Collection",
            "",
          ]}
        >
          {plans.map((plan) => (
            <Row key={plan.id}>
              <td
                className="py-2 font-medium"
                style={plan.active ? undefined : muted}
              >
                {plan.name}
                {plan.active ? "" : " (withdrawn)"}
              </td>
              <td className="money">{formatMoney(plan.unitPriceCents)}</td>
              <td style={muted}>
                {every(
                  plan.billingInterval ?? "monthly",
                  plan.billingIntervalCount,
                )}
              </td>
              <td className="text-xs">
                <MenuItem
                  className={`w-auto p-0 ${plan.autoCollect ? "link" : "link-muted"}`}
                  needs={{ subscriptions: ["manage"] }}
                  title={
                    plan.autoCollect
                      ? "Saved cards are charged when the invoice is raised. Click to bill this plan by invoice instead."
                      : "Every subscription on this plan raises an invoice and waits. Click to charge saved cards automatically."
                  }
                  onClick={() =>
                    setCollection.mutate({
                      id: plan.id,
                      autoCollect: !plan.autoCollect,
                    })
                  }
                  disabled={setCollection.isPending}
                  /*
                    The plan's name, which the column cannot supply.

                    "automatic" four times on a page of four plans is four
                    controls a screen reader cannot tell apart, and pressing the
                    wrong one changes how real subscribers are charged. The word
                    stays one word on screen.
                  */
                  aria-label={`${plan.autoCollect ? "automatic — charge saved cards for" : "by invoice — bill"} ${plan.name}`}
                >
                  {plan.autoCollect ? "automatic" : "by invoice"}
                </MenuItem>
              </td>
              <td>
                {plan.active ? (
                  <MenuItem
                    className="text-xs link-muted w-auto p-0"
                    needs={{ subscriptions: ["manage"] }}
                    onClick={() => withdraw.mutate(plan.id)}
                    aria-label={`Withdraw ${plan.name} from sale`}
                  >
                    Withdraw
                  </MenuItem>
                ) : null}
              </td>
            </Row>
          ))}
        </Table>
      )}
      <Meters plans={plans} />

      <p className="text-xs" style={muted}>
        Withdrawing a plan stops it being sold. Everybody already on it keeps
        their price and their dates.
      </p>
      {withdraw.error ? <ErrorNote error={withdraw.error} /> : null}
      {setCollection.error ? <ErrorNote error={setCollection.error} /> : null}
    </div>
  );
}

interface DunningRow {
  id: string;
  profileId: string;
  /** collecting | recovered | exhausted | cancelled */
  state: string;
  startedAt: string;
  nextAttemptAt: string | null;
  attempts: { kind: string; at: string; emailed: boolean; to?: string }[];
  customerName: string | null;
  customerEmail: string | null;
  planName: string | null;
  subscriptionStatus: string;
  invoiceNumber: string;
  totalCents: number;
  currency: string;
  balanceDueCents: number;
}

const STATE_LABELS: Record<string, string> = {
  collecting: "chasing",
  recovered: "recovered",
  exhausted: "given up",
  cancelled: "cancelled",
};

/**
 * The collections desk: who is in payment trouble, what has been tried, and
 * what happens next.
 *
 * Each row is one cycle — one unpaid invoice being chased. "Chase now"
 * re-sends the ask without moving the schedule; on a parked subscription
 * whose invoice has since been settled, the same button revives it instead,
 * because the engine checks the money before it writes anything.
 */
function Dunning({ onDone }: { onDone: () => void }) {
  const qc = useQueryClient();
  const state = useListState({ sort: "startedAt", order: "desc" });
  const { rows, total, paginated, isLoading, error } =
    listUi.useListQuery<DunningRow>("subscriptions/dunning", state);

  /*
   * Who is behind, how much, and what has been tried: the three that answer
   * "why has nobody paid this". Tried is the widest column in the module — a
   * sentence of attempts per row — so somebody reading this list for the
   * amounts should be able to put it away.
   */
  const columns = useColumns("subscriptions-dunning", [
    { field: "customer", label: "Customer", fixed: true },
    { field: "plan", label: "Plan" },
    { field: "invoiceNumber", label: "Invoice" },
    { field: "balanceDueCents", label: "Owed", fixed: true },
    { field: "state", label: "State" },
    { field: "attempts", label: "Tried" },
    { field: "nextAttemptAt", label: "Next" },
  ]);

  const chase = useMutation({
    mutationFn: (profileId: string) =>
      api<{ outcome: string }>(
        `/api/subscriptions/${profileId}/dunning/retry`,
        { method: "POST" },
      ),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["subscriptions/dunning"] });
      onDone();
    },
  });

  if (isLoading) return <Loading />;
  if (error) return <ErrorNote error={error} />;

  return (
    <div className="flex flex-col gap-(--gap-stack)">
      <Toolbar>
        <Input
          value={state.q}
          className="w-56"
          placeholder="Customer, email or invoice"
          aria-label="Search payment trouble"
          onChange={(e) => state.setQ(e.target.value)}
        />
        <Select
          value={state.filters.state ?? ""}
          className="w-44"
          aria-label="Filter by outcome"
          onChange={(e) =>
            state.setFilter({ state: e.target.value || undefined })
          }
        >
          <option value="">Everything</option>
          <option value="collecting">Still chasing</option>
          <option value="recovered">Recovered</option>
          <option value="exhausted">Given up</option>
          <option value="cancelled">Canceled meanwhile</option>
        </Select>
        <SortMenu
          state={state}
          fields={[
            { field: "startedAt", label: "Started", order: "desc" },
            { field: "nextAttemptAt", label: "Next attempt", order: "asc" },
          ]}
        />
        <ColumnsMenu state={columns} />
      </Toolbar>

      {rows.length === 0 ? (
        <Empty title="Nobody is in payment trouble">
          When a subscription's invoice goes unpaid, it is chased here on a
          schedule — told, retried, and finally paused — instead of quietly
          becoming an overdue invoice.
        </Empty>
      ) : (
        <>
          <Table
            headers={[
              "Customer",
              ...(columns.shown("plan") ? ["Plan"] : []),
              ...(columns.shown("invoiceNumber") ? ["Invoice"] : []),
              { label: "Owed", money: true },
              ...(columns.shown("state") ? ["State"] : []),
              ...(columns.shown("attempts") ? ["Tried"] : []),
              ...(columns.shown("nextAttemptAt") ? ["Next"] : []),
              "",
            ]}
          >
            {rows.map((row) => (
              <Row key={row.id}>
                <td className="py-2 font-medium">
                  {row.customerName ?? "—"}
                  {row.customerEmail ? (
                    <span className="ml-2 text-xs" style={muted}>
                      {row.customerEmail}
                    </span>
                  ) : (
                    <span
                      className="ml-2 text-xs"
                      style={{ color: "var(--text-warning)" }}
                    >
                      no email — nothing can be sent
                    </span>
                  )}
                </td>
                {columns.shown("plan") ? <td>{row.planName ?? "—"}</td> : null}
                {columns.shown("invoiceNumber") ? (
                  <td style={muted}>{row.invoiceNumber}</td>
                ) : null}
                <td className="money">
                  {formatMoney(row.balanceDueCents, row.currency)}
                </td>
                {columns.shown("state") ? (
                  <td>
                    <StatusBadge
                      status={STATE_LABELS[row.state] ?? row.state}
                    />
                  </td>
                ) : null}
                {columns.shown("attempts") ? (
                  <td className="text-xs" style={muted}>
                    {/* the story so far: "notice 3 May, retry 6 May" */}
                    {row.attempts
                      .map(
                        (a) =>
                          `${a.kind}${a.emailed ? "" : " (not sent)"} ${formatDate(a.at)}`,
                      )
                      .join(", ") || "—"}
                  </td>
                ) : null}
                {columns.shown("nextAttemptAt") ? (
                  <td className="text-xs">
                    {row.state === "collecting" && row.nextAttemptAt
                      ? formatDate(row.nextAttemptAt)
                      : row.state === "exhausted"
                        ? row.balanceDueCents === 0
                          ? "paid — can resume"
                          : "paused until paid"
                        : "—"}
                  </td>
                ) : null}
                <td className="text-xs">
                  {row.state === "collecting" || row.state === "exhausted" ? (
                    <MenuItem
                      className="link w-auto p-0"
                      needs={{ subscriptions: ["manage"] }}
                      onClick={() => chase.mutate(row.profileId)}
                      disabled={chase.isPending}
                    >
                      {row.state === "exhausted" && row.balanceDueCents === 0
                        ? "Resume billing"
                        : "Chase now"}
                    </MenuItem>
                  ) : null}
                </td>
              </Row>
            ))}
          </Table>
          {paginated ? <Pagination state={state} total={total} /> : null}
        </>
      )}
      {chase.error ? <ErrorNote error={chase.error} /> : null}
      {/* The cadence is not here either — same move, same reason. */}
    </div>
  );
}

/** The cadence, editable: "3, 7, 14" is a schedule a person can read. */
function DunningSettings() {
  const qc = useQueryClient();
  const settings = useQuery({
    queryKey: ["dunning-settings"],
    queryFn: () =>
      api<{
        settings: { startAfterDays: number; retryDays: number[] };
      }>("/api/subscriptions/dunning/settings"),
  });

  const [grace, setGrace] = useState<string | null>(null);
  const [days, setDays] = useState<string | null>(null);

  const save = useMutation({
    mutationFn: () =>
      api("/api/subscriptions/dunning/settings", {
        method: "PUT",
        body: JSON.stringify({
          startAfterDays: Number(
            grace ?? settings.data?.settings.startAfterDays,
          ),
          retryDays: (days ?? settings.data?.settings.retryDays.join(", "))
            ?.split(",")
            .map((d) => Number(d.trim()))
            .filter((d) => !Number.isNaN(d)),
        }),
      }),
    onSuccess: () => {
      setGrace(null);
      setDays(null);
      qc.invalidateQueries({ queryKey: ["dunning-settings"] });
    },
  });

  if (!settings.data) return null;
  const current = settings.data.settings;

  return (
    <Card>
      <SectionHeading level={3}>The chasing schedule</SectionHeading>
      {/* Both boxes were typeable for a reader; saved on
          `subscriptions:["manage"]`. */}
      <Writable needs={{ subscriptions: ["manage"] }}>
        <div className="grid gap-(--gap-toolbar) sm:grid-cols-[minmax(0,10rem)_minmax(0,1fr)_auto]">
          <Field
            label="Quiet days first"
            hint="How long an invoice may sit unpaid before it counts as failed."
          >
            <Input
              type="number"
              min="0"
              max="30"
              value={grace ?? String(current.startAfterDays)}
              onChange={(e) => setGrace(e.target.value)}
            />
          </Field>
          <Field
            label="Then chase on days"
            hint="Days after the failure. The last one is the final notice — still unpaid there, the subscription pauses."
          >
            <Input
              value={days ?? current.retryDays.join(", ")}
              onChange={(e) => setDays(e.target.value)}
            />
          </Field>
          <div className="flex items-end">
            <Button
              needs={{ subscriptions: ["manage"] }}
              onClick={() => save.mutate()}
              disabled={save.isPending || (grace === null && days === null)}
            >
              Save
            </Button>
          </div>
        </div>
      </Writable>
      <p className="mt-2 text-xs" style={muted}>
        While a subscription is being chased it keeps delivering and keeps
        billing — a failed card is nearly always an accident. Only the final
        notice pauses it.
      </p>
      {save.error ? <ErrorNote error={save.error} /> : null}
    </Card>
  );
}

/**
 * The standing discount, or the form to give one.
 *
 * Two shapes, the ones small businesses actually sell: a percentage off for
 * ever, and an amount off for the first so-many invoices. It lands on the
 * next invoice — the period already billed stays billed — and a fixed amount
 * must divide by the seat count, which the server refuses loudly rather than
 * rounding past.
 */
function Discount({
  subscription,
  onDone,
}: {
  subscription: Subscription;
  onDone: () => void;
}) {
  const [kind, setKind] = useState<"percent" | "fixed">("percent");
  const [value, setValue] = useState("");
  const [periods, setPeriods] = useState("");
  const [follows, setFollows] = useState<"plan" | "customer">("plan");

  const give = useMutation({
    mutationFn: () =>
      api(`/api/subscriptions/${subscription.id}/discount`, {
        method: "POST",
        body: JSON.stringify({
          kind,
          // A percentage typed as "10" is 1,000 basis points; an amount is cents.
          value:
            kind === "percent" ? figureOf(value, "percent", 2) : toCents(value),
          periods: periods === "" ? null : Number(periods),
          follows,
        }),
      }),
    onSuccess: () => {
      setValue("");
      setPeriods("");
      setFollows("plan");
      onDone();
    },
  });
  const remove = useMutation({
    mutationFn: () =>
      api(`/api/subscriptions/${subscription.id}/discount`, {
        method: "DELETE",
      }),
    onSuccess: onDone,
  });

  if (subscription.discountKind) {
    return (
      <div className="mt-4">
        <SectionHeading level={3}>Discount</SectionHeading>
        <p className="mt-1 text-sm">
          {subscription.discountKind === "percent"
            ? `${((subscription.discountValue ?? 0) / 100).toLocaleString()}% off`
            : `${formatMoney(subscription.discountPerPeriodCents ?? 0, subscription.currency)} off each invoice`}
          {subscription.discountPeriods
            ? ` for ${subscription.discountPeriods} invoice${subscription.discountPeriods === 1 ? "" : "s"}`
            : " until removed"}
          {subscription.discountFollows === "customer"
            ? ", carried over if the plan changes"
            : ", ending if the plan changes"}
          {subscription.listUnitPriceCents !== null ? (
            <span className="ml-2 text-xs" style={muted}>
              full price{" "}
              {formatMoney(
                subscription.listUnitPriceCents * subscription.quantity,
                subscription.currency,
              )}
            </span>
          ) : null}
          {/* Asked because the count is not on this line: a discount good
              for six invoices that has run three keeps no record of the
              three, so putting it back is giving six more. */}
          <ConfirmButton
            needs={{ subscriptions: ["manage"] }}
            danger
            className="ml-3 text-xs link-muted"
            title="Remove this discount?"
            message="The next invoice goes out at full price. Adding the same discount back starts its run again from the next invoice rather than resuming where this one had got to."
            confirmLabel="Remove it"
            disabled={remove.isPending}
            onConfirm={() => remove.mutate()}
          >
            Remove
          </ConfirmButton>
        </p>
        {remove.error ? <ErrorNote error={remove.error} /> : null}
      </div>
    );
  }

  return (
    <div className="mt-4">
      <SectionHeading level={3}>Give a discount</SectionHeading>
      {/*
        What happened to the last one, which nothing ever said.

        `endReason` was written at the ending and read by nothing, so a customer
        who had been on ten per cent off showed no trace of it afterwards — on
        the panel where somebody is deciding whether to give it again, and where
        "removed" and "it ran out" are different decisions.
      */}
      {subscription.lastDiscount ? (
        <p className="mt-1 mb-2 text-sm" style={muted}>
          {subscription.lastDiscount.kind === "percent"
            ? `${((subscription.lastDiscount.value ?? 0) / 100).toLocaleString()}% off`
            : `${formatMoney(subscription.lastDiscount.perPeriodCents ?? 0, subscription.currency)} off each invoice`}
          {" ran until "}
          {new Date(subscription.lastDiscount.endedAt).toLocaleDateString()}
          {subscription.lastDiscount.endReason === "expired"
            ? " — it ran out"
            : subscription.lastDiscount.endReason === "removed"
              ? " — somebody took it off"
              : subscription.lastDiscount.endReason === "superseded"
                ? " — replaced by another"
                : ""}
        </p>
      ) : null}
      {/* The discount's boxes were typeable for a reader; applying one posts
          on `subscriptions:["manage"]`. */}
      <Writable needs={{ subscriptions: ["manage"] }}>
        <div className="grid gap-(--gap-toolbar) sm:grid-cols-[minmax(0,9rem)_minmax(0,9rem)_minmax(0,11rem)_minmax(0,13rem)_auto]">
          <Field label="Kind">
            <Select
              value={kind}
              onChange={(e) => setKind(e.target.value as "percent" | "fixed")}
            >
              <option value="percent">Percent off</option>
              <option value="fixed">Amount off</option>
            </Select>
          </Field>
          <Field label={kind === "percent" ? "Percent" : "Amount"}>
            <Input
              figure={kind === "percent" ? "percent" : "money"}
              figureDecimals={2}
              placeholder={kind === "percent" ? "10" : "5.00"}
              value={value}
              onChange={(e) => setValue(e.target.value)}
            />
          </Field>
          <Field label="For how many invoices" hint="Blank is forever.">
            <Input
              type="number"
              min="1"
              placeholder="3"
              value={periods}
              onChange={(e) => setPeriods(e.target.value)}
            />
          </Field>
          <Field
            label="If they change plan"
            hint="An offer on a plan ends with the plan; one given to the customer moves with them."
          >
            <Select
              value={follows}
              onChange={(e) =>
                setFollows(e.target.value as "plan" | "customer")
              }
            >
              <option value="plan">The discount ends</option>
              <option value="customer">It carries over</option>
            </Select>
          </Field>
          <div className="flex items-end">
            <Button
              needs={{ subscriptions: ["manage"] }}
              onClick={() => give.mutate()}
              disabled={
                give.isPending ||
                !value.trim() ||
                money.problem(
                  value,
                  kind === "percent" ? "percent" : "money",
                  2,
                ) !== undefined
              }
            >
              Apply
            </Button>
          </div>
        </div>
      </Writable>
      <p className="mt-2 text-xs" style={muted}>
        Starts on the next invoice, and the books keep the full price and the
        discount as separate figures. A discount that carries over is re-priced
        against the new plan, and the invoices it has already covered still
        count toward its length.
      </p>
      {give.error ? <ErrorNote error={give.error} /> : null}
    </div>
  );
}

interface AnalyticsMonth {
  month: string;
  baseAtStart: number;
  started: number;
  churned: number;
  churnPpm: number | null;
  billedCents: number;
}

interface AnalyticsCohort {
  month: string;
  size: number;
  retained: (number | null)[];
}

const pct = (ppm: number) => `${(ppm / 10_000).toFixed(1)}%`;

/**
 * Direction, not just today: what each month billed, who arrived, who left —
 * and the two figures that need their definitions kept honest, churn and
 * lifetime value. The definitions live with the endpoint; this screen only
 * shows what it is told and never fills an unknowable cell with a flattering
 * guess.
 */
function Trends() {
  const analytics = useQuery({
    queryKey: ["subscription-analytics"],
    queryFn: () =>
      api<{
        months: AnalyticsMonth[];
        cohorts: AnalyticsCohort[];
        ltv: { averageCents: number; endedCount: number } | null;
      }>("/api/subscriptions/analytics"),
  });

  if (analytics.isLoading) return <Loading />;
  if (analytics.error) return <ErrorNote error={analytics.error} />;

  const months = analytics.data?.months ?? [];
  const cohorts = (analytics.data?.cohorts ?? []).filter((c) => c.size > 0);
  const ltv = analytics.data?.ltv ?? null;
  const latest = [...months].reverse().find((m) => m.churnPpm !== null);

  return (
    <div className="flex flex-col gap-(--gap-stack)">
      <div className="grid gap-(--gap-toolbar) sm:grid-cols-3">
        <Figure
          label={latest ? `Churn in ${latest.month}` : "Churn"}
          value={latest?.churnPpm != null ? pct(latest.churnPpm) : "—"}
          warn={(latest?.churnPpm ?? 0) > 0}
        />
        <Figure
          label="Lifetime value"
          value={ltv ? formatMoney(ltv.averageCents) : "—"}
        />
        <Card>
          <p className="text-xs" style={muted}>
            {ltv
              ? `Averaged over ${ltv.endedCount} ended subscription${ltv.endedCount === 1 ? "" : "s"} — what each actually paid, before tax. Projections are deliberately not shown.`
              : "Lifetime value appears once a subscription has ended: only a finished lifetime's takings are a fact rather than a projection."}
          </p>
        </Card>
      </div>

      <Card>
        <SectionHeading>Month by month</SectionHeading>
        {/* Five column headings over nothing is what a business sees here
            until its first subscription has been billed, and the paragraph
            underneath explains a table that is not there. The cohorts table
            below already guards itself. */}
        {months.length === 0 ? (
          <p className="text-sm" style={muted}>
            No month has been billed yet. A row appears here for each month once
            subscriptions start raising invoices.
          </p>
        ) : (
          <Table
            headers={[
              "Month",
              { label: "Billed", money: true },
              "New",
              "Left",
              "Churn",
            ]}
          >
            {months.map((m) => (
              <Row key={m.month}>
                <td className="py-2">{m.month}</td>
                <td className="money">{formatMoney(m.billedCents)}</td>
                <td>{m.started || "—"}</td>
                <td>{m.churned || "—"}</td>
                <td>{m.churnPpm != null ? pct(m.churnPpm) : "—"}</td>
              </Row>
            ))}
          </Table>
        )}
        <p className="mt-2 text-xs" style={muted}>
          Billed is what subscription invoices were raised for, before tax.
          Churn is cancellations over the paying base at the month's start;
          trials that walk away are neither, and a month with nobody to lose
          shows no rate rather than a flattering zero.
        </p>
      </Card>

      {cohorts.length > 0 ? (
        <Card>
          <SectionHeading>Cohorts — still here after</SectionHeading>
          <Table
            headers={[
              "Signed up",
              "Size",
              ...(cohorts[0]?.retained ?? []).map((_, k) => `${k}mo`),
            ]}
          >
            {cohorts.map((c) => (
              <Row key={c.month}>
                <td className="py-2">{c.month}</td>
                <td>{c.size}</td>
                {c.retained.map((r, k) => (
                  <td key={`${c.month}-${String(k)}`} className="text-xs">
                    {r === null ? (
                      <span style={muted}>·</span>
                    ) : (
                      `${Math.round((r / c.size) * 100)}%`
                    )}
                  </td>
                ))}
              </Row>
            ))}
          </Table>
          <p className="mt-2 text-xs" style={muted}>
            Everyone who subscribed in a month, and how many were still
            subscribed after so many months. A dot is a month the cohort has not
            lived through yet.
          </p>
        </Card>
      ) : null}
    </div>
  );
}

/**
 * Five pages, not one screen with four tabs.
 *
 * James, 2026-09-20: subscribers, plans, payment trouble and trends belong in
 * the sidebar. They were a tab strip, which meant the sidebar said this
 * module had one screen and every deep link landed on the same place.
 *
 * `subscriptions` still resolves — it is the entry the rail hangs the module
 * on, and anybody's bookmark of it should still open something — and it
 * opens on the subscribers.
 */
const SubscribersPage = () => (
  <Screen>
    {(d) => (
      <Subscribers
        rows={d.rows}
        plans={d.plans.data?.plans ?? []}
        allowPause={d.allowPause}
        onDone={d.refresh}
      />
    )}
  </Screen>
);

/**
 * What this subscription has used, and a way to correct it by hand.
 *
 * The recording route is built for a script: whatever counts the thing posts a
 * batch with an id of its own, so a retry cannot charge twice. The form here is
 * the other case, and a real one — a month where the collector was down, a
 * reading somebody has to add after a conversation with a customer. It is
 * deliberately small, and it says what it will cost rather than hiding it: the
 * figure above is the invoice as it stands, and this changes it.
 */
function Readings({
  subscription,
  onRecorded,
}: {
  subscription: Subscription;
  onRecorded: () => void;
}) {
  const qc = useQueryClient();
  const [meter, setMeter] = useState("");
  const [quantity, setQuantity] = useState("");
  const [at, setAt] = useState("");

  const meters = useQuery({
    queryKey: ["subscription-meters"],
    queryFn: () => api<{ meters: Meter[] }>("/api/subscriptions/meters"),
  });
  const list = useQuery({
    queryKey: ["subscription-readings", subscription.id],
    queryFn: () =>
      api<{ readings: Reading[]; total: number }>(
        `/api/subscriptions/${subscription.id}/readings?perPage=25`,
      ),
  });

  const record = useMutation({
    mutationFn: () =>
      api(`/api/subscriptions/${subscription.id}/readings`, {
        method: "POST",
        body: JSON.stringify({
          /*
           * An id for this batch, which the route requires and a person has no
           * reason to think about. Made here from the meter, the day and a
           * random tail: a second press is a second reading on purpose, and a
           * double-submitted form is not — a reference that only named the day
           * would silently swallow the second genuine correction of an
           * afternoon.
           */
          reference: `by-hand-${Date.now().toString(36)}`,
          readings: [
            {
              meter,
              quantity: Number(quantity),
              at: at ? new Date(at).toISOString() : undefined,
            },
          ],
        }),
      }),
    onSuccess: () => {
      setQuantity("");
      setAt("");
      qc.invalidateQueries({ queryKey: ["subscription-readings"] });
      qc.invalidateQueries({ queryKey: ["subscription-next-invoice"] });
      onRecorded();
    },
  });

  const live = (meters.data?.meters ?? []).filter((m) => !m.archivedAt);
  const rows = list.data?.readings ?? [];

  if (live.length === 0) return null;

  return (
    <div className="mt-4">
      <SectionHeading level={3}>
        Readings{list.data ? ` — ${list.data.total}` : ""}
      </SectionHeading>
      <p className="mt-1 text-sm" style={muted}>
        What has been recorded against this subscription. Whatever counts it
        posts these itself; add one here when something needs correcting.
      </p>

      {/* The meter, count and date were typeable for a reader; a reading
          posts on `subscriptions:["meter"]`. */}
      <Writable needs={{ subscriptions: ["meter"] }}>
        <Toolbar className="mt-(--gap-toolbar)">
          <Select
            value={meter}
            aria-label="Which meter"
            onChange={(e) => setMeter(e.target.value)}
          >
            <option value="">Choose a meter</option>
            {live.map((m) => (
              <option key={m.id} value={m.code}>
                {m.label}
              </option>
            ))}
          </Select>
          <Input
            className="w-28"
            inputMode="numeric"
            placeholder="How many"
            aria-label="How many units"
            value={quantity}
            onChange={(e) => setQuantity(e.target.value)}
          />
          <Input
            type="date"
            aria-label="When it was used"
            value={at}
            onChange={(e) => setAt(e.target.value)}
          />
          <Button
            needs={{ subscriptions: ["meter"] }}
            onClick={() => record.mutate()}
            disabled={!meter || !quantity.trim() || record.isPending}
          >
            Record it
          </Button>
        </Toolbar>
      </Writable>
      <p className="mt-1 text-xs" style={muted}>
        Leave the date empty for today. A reading dated inside a period already
        invoiced stays on record and is not billed again — the period it
        belonged to is closed.
      </p>
      {record.error ? <ErrorNote error={record.error} /> : null}

      {list.isLoading ? <Loading /> : null}
      {rows.length > 0 ? (
        <Table headers={["When", "Meter", "How many", "Batch"]}>
          {rows.map((row) => (
            <Row key={row.id}>
              <td className="py-2">{formatDate(row.at)}</td>
              <td>{row.label}</td>
              <td className="money">
                {row.quantity} {row.quantity === 1 ? row.unit : `${row.unit}s`}
              </td>
              <td className="text-xs" style={muted}>
                {row.reference}
              </td>
            </Row>
          ))}
        </Table>
      ) : null}
    </div>
  );
}

/**
 * What this business counts, and what a plan charges for counting it.
 *
 * On the Plans page rather than its own, because a meter is a catalogue row
 * like a plan is: both are the price list, both are set up once and left alone,
 * and splitting them would put "what you sell" on two screens.
 */
function Meters({ plans }: { plans: Plan[] }) {
  const qc = useQueryClient();
  const [code, setCode] = useState("");
  const [label, setLabel] = useState("");
  const [unit, setUnit] = useState("");
  const [pricing, setPricing] = useState<string | null>(null);

  const list = useQuery({
    queryKey: ["subscription-meters"],
    queryFn: () => api<{ meters: Meter[] }>("/api/subscriptions/meters"),
  });
  const refresh = () =>
    qc.invalidateQueries({ queryKey: ["subscription-meters"] });

  const add = useMutation({
    mutationFn: () =>
      api("/api/subscriptions/meters", {
        method: "POST",
        body: JSON.stringify({ code, label, unit }),
      }),
    onSuccess: () => {
      setCode("");
      setLabel("");
      setUnit("");
      refresh();
    },
  });

  const archive = useMutation({
    mutationFn: (input: { id: string; archived: boolean }) =>
      api(`/api/subscriptions/meters/${input.id}`, {
        method: "PATCH",
        body: JSON.stringify({ archived: input.archived }),
      }),
    onSuccess: refresh,
  });

  const meters = list.data?.meters ?? [];

  return (
    <>
      <Card>
        <SectionHeading level={3}>Meters</SectionHeading>
        <p className="mt-1 text-sm" style={muted}>
          Something you count and charge for: API calls, gigabytes, seats, text
          messages. Whatever counts them posts readings against a subscription,
          and the period's total goes onto the invoice beside the subscription's
          own price.
        </p>
        {/* The code, name and unit were typeable for a reader; a meter posts
            on `subscriptions:["manage"]`. */}
        <Writable needs={{ subscriptions: ["manage"] }}>
          <div className="mt-(--gap-toolbar) grid gap-(--gap-toolbar) sm:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_minmax(0,1fr)_auto]">
            <Field
              label="Code"
              hint="What your own script sends. Lowercase and dashes."
            >
              <Input
                value={code}
                placeholder="api-calls"
                onChange={(e) => setCode(e.target.value)}
              />
            </Field>
            <Field label="Name" hint="What a customer reads on the invoice.">
              <Input
                value={label}
                placeholder="API calls"
                onChange={(e) => setLabel(e.target.value)}
              />
            </Field>
            <Field
              label="One of them is a"
              hint="Singular: call, gigabyte, seat."
            >
              <Input
                value={unit}
                placeholder="call"
                onChange={(e) => setUnit(e.target.value)}
              />
            </Field>
            <Field label="&nbsp;">
              <Button
                needs={{ subscriptions: ["manage"] }}
                onClick={() => add.mutate()}
                disabled={!code.trim() || !label.trim() || add.isPending}
              >
                Add a meter
              </Button>
            </Field>
          </div>
        </Writable>
        {add.error ? <ErrorNote error={add.error} /> : null}

        {meters.length === 0 ? null : (
          <div className="mt-(--gap-toolbar)">
            <Table headers={["Meter", "Code", "One of them", ""]}>
              {meters.map((meter) => (
                <Row key={meter.id}>
                  <td
                    className="py-2 font-medium"
                    style={meter.archivedAt ? muted : undefined}
                  >
                    {meter.label}
                    {meter.archivedAt ? " (retired)" : ""}
                  </td>
                  <td style={muted}>
                    <code>{meter.code}</code>
                  </td>
                  <td style={muted}>{meter.unit}</td>
                  <td className="text-xs">
                    <MenuItem
                      className="link-muted w-auto p-0"
                      needs={{ subscriptions: ["manage"] }}
                      onClick={() =>
                        archive.mutate({
                          id: meter.id,
                          archived: !meter.archivedAt,
                        })
                      }
                      aria-label={`${meter.archivedAt ? "Bring back" : "Retire"} ${meter.label}`}
                    >
                      {meter.archivedAt ? "Bring it back" : "Retire"}
                    </MenuItem>
                  </td>
                </Row>
              ))}
            </Table>
            {archive.error ? <ErrorNote error={archive.error} /> : null}
            <p className="mt-2 text-xs" style={muted}>
              Retiring a meter stops it being put on new plans. Everything
              already recorded against it still bills, including the period
              running now — a code your scripts have been sending for a year
              never changes, so renaming one here is safe.
            </p>
          </div>
        )}
      </Card>

      {meters.length > 0 && plans.length > 0 ? (
        <Card>
          <SectionHeading level={3}>
            What a plan charges for usage
          </SectionHeading>
          <p className="mt-1 text-sm" style={muted}>
            Pick a plan to price its meters. Usage is billed in arrear — the
            invoice raised on a renewal carries the month ahead for the
            subscription and what was used in the month just gone, because
            nothing can be billed for usage that has not happened.
          </p>
          <Toolbar className="mt-(--gap-toolbar)">
            <Select
              value={pricing ?? ""}
              aria-label="Price the meters on this plan"
              onChange={(e) => setPricing(e.target.value || null)}
            >
              <option value="">Choose a plan</option>
              {plans.map((plan) => (
                <option key={plan.id} value={plan.id}>
                  {plan.name}
                </option>
              ))}
            </Select>
          </Toolbar>
          {pricing ? (
            <PlanCharges
              planId={pricing}
              meters={meters.filter((m) => !m.archivedAt)}
            />
          ) : null}
        </Card>
      ) : null}
    </>
  );
}

/** What a plan charges for usage: a list of named charges. */
function PlanCharges({ planId, meters }: { planId: string; meters: Meter[] }) {
  const qc = useQueryClient();
  const [adding, setAdding] = useState(false);
  const priced = useQuery({
    queryKey: ["plan-usage", planId],
    queryFn: () =>
      api<{ charges: PlanCharge[] }>(
        `/api/subscriptions/plans/${planId}/usage`,
      ),
  });
  const refresh = () => qc.invalidateQueries({ queryKey: ["plan-usage"] });

  const remove = useMutation({
    mutationFn: (name: string) =>
      api(
        `/api/subscriptions/plans/${planId}/usage/${encodeURIComponent(name)}`,
        { method: "DELETE" },
      ),
    onSuccess: refresh,
  });

  if (priced.isLoading) return <Loading />;
  if (priced.error) return <ErrorNote error={priced.error} />;
  const charges = priced.data?.charges ?? [];

  return (
    <div className="mt-(--gap-toolbar) flex flex-col gap-(--gap-stack)">
      {charges.map((charge) => (
        <ChargeEditor
          key={charge.id}
          planId={planId}
          charge={charge}
          meters={meters}
          onSaved={refresh}
          onRemove={() => remove.mutate(charge.name)}
        />
      ))}
      {remove.error ? <ErrorNote error={remove.error} /> : null}

      {adding ? (
        <ChargeEditor
          planId={planId}
          charge={{
            id: "",
            name: "",
            measure: "total",
            pricing: "each_tier",
            tiers: [],
            includedMicros: 0,
            minimumCents: 0,
            carryPeriods: 3,
            billEvery: "subscription",
          }}
          meters={meters}
          onSaved={() => {
            setAdding(false);
            refresh();
          }}
        />
      ) : (
        <Toolbar>
          {/* Opened a blank charge for a reader; saving one asks
              `subscriptions:["manage"]`. */}
          <Button
            needs={{ subscriptions: ["manage"] }}
            variant="secondary"
            onClick={() => setAdding(true)}
          >
            Add a usage charge
          </Button>
        </Toolbar>
      )}
    </div>
  );
}

/**
 * One usage charge: what it is called, how it measures, and its tiers.
 *
 * A charge can price **several meters together**, which is why the meters are
 * chosen here rather than being one per charge. For a peak charge it is the
 * difference between right and wrong rather than a convenience: "up to 100 of
 * bandwidth *and* up to 500 members, £5 a month" is one tier with two limits and
 * one price, and splitting it into two charges bills a business inside both of
 * them twice.
 *
 * The two choices above the table change what a customer pays without changing a
 * single number in it, so they are words rather than toggles. Seven units against
 * tiers of five at £2 then £1 is £12 priced tier by tier and £7 priced all at the
 * tier reached, and nothing in a tier table shows which was meant.
 */
function ChargeEditor({
  planId,
  charge,
  meters,
  onSaved,
  onRemove,
}: {
  planId: string;
  charge: PlanCharge;
  meters: Meter[];
  onSaved: () => void;
  onRemove?: () => void;
}) {
  const live = meters.filter((m) => !m.archivedAt);
  const codeById = new Map(meters.map((m) => [m.id, m.code]));

  const [name, setName] = useState(charge.name);
  const [measure, setMeasure] = useState(charge.measure);
  const [pricing, setPricing] = useState(charge.pricing);
  const [billEvery, setBillEvery] = useState(charge.billEvery);
  /*
   * The allowance is held in millionths and typed in cents, so the box starts
   * from what the screen can show and the save sends the stored figure back
   * unless somebody changed it. Re-reading the rounded box was turning an
   * allowance of a fraction of a cent into nothing on every save.
   */
  const shownIncluded = (charge.includedMicros / 1_000_000).toFixed(2);
  const [included, setIncluded] = useState(shownIncluded);
  const [minimum, setMinimum] = useState(
    (charge.minimumCents / 100).toFixed(2),
  );
  const [carry, setCarry] = useState(String(charge.carryPeriods));

  /** Which meters this charge prices, by code, read out of its own tiers. */
  const [chosen, setChosen] = useState<string[]>(() => {
    const codes = new Set<string>();
    for (const tier of charge.tiers) {
      for (const block of tier.blocks ?? []) {
        const code = codeById.get(block.meterId);
        if (code) codes.add(code);
      }
      for (const limit of tier.limits ?? []) {
        const code = codeById.get(limit.meterId);
        if (code) codes.add(code);
      }
    }
    return [...codes];
  });

  /**
   * The tiers as the screen holds them: strings, because they are being typed
   * into, and one entry per meter per tier.
   */
  const [tiers, setTiers] = useState(() =>
    charge.tiers.length > 0
      ? charge.tiers.map((tier) => ({
          price: ((tier.blockCents ?? 0) / 100).toFixed(2),
          per: Object.fromEntries([
            ...(tier.blocks ?? []).map((block) => [
              codeById.get(block.meterId) ?? "",
              {
                blockSize: String(block.blockSize),
                blocks: block.blocks === null ? "" : String(block.blocks),
                blockCents: (block.blockCents / 100).toFixed(2),
                max: "",
              },
            ]),
            ...(tier.limits ?? []).map((limit) => [
              codeById.get(limit.meterId) ?? "",
              {
                blockSize: "1",
                blocks: "",
                blockCents: "0.00",
                max: limit.max === null ? "" : String(limit.max),
              },
            ]),
          ] as [string, Record<string, string>][]),
        }))
      : [{ price: "0.00", per: {} as Record<string, Record<string, string>> }],
  );

  const field = (at: number, code: string, key: string) =>
    tiers[at]?.per[code]?.[key] ??
    (key === "blockSize" ? "1" : key === "blockCents" ? "0.00" : "");

  const set = (at: number, code: string, key: string, value: string) =>
    setTiers((current) =>
      current.map((tier, i) =>
        i === at
          ? {
              ...tier,
              per: {
                ...tier.per,
                [code]: {
                  blockSize: "1",
                  blocks: "",
                  blockCents: "0.00",
                  max: "",
                  ...tier.per[code],
                  [key]: value,
                },
              },
            }
          : tier,
      ),
    );

  const save = useMutation({
    mutationFn: () =>
      api(
        // Addressed by the name it was saved under, with the new one in the
        // body: a new name in the address made a second, also-billed charge.
        `/api/subscriptions/plans/${planId}/usage/${encodeURIComponent(charge.id ? charge.name : name.trim())}`,
        {
          method: "PUT",
          body: JSON.stringify({
            name: name.trim(),
            measure,
            pricing,
            billEvery,
            // Millionths, from an amount somebody typed in their own currency.
            includedMicros:
              included === shownIncluded
                ? charge.includedMicros
                : money.toCents(included) * 10_000,
            minimumCents: money.toCents(minimum),
            carryPeriods: wholeOf(carry) ?? 0,
            tiers:
              measure === "cost"
                ? []
                : tiers.map((tier) =>
                    measure === "peak"
                      ? {
                          limits: chosen.map((code) => ({
                            meter: code,
                            max: wholeOf(
                              field(tiers.indexOf(tier), code, "max"),
                            ),
                          })),
                          blockCents: money.toCents(tier.price),
                        }
                      : {
                          blocks: chosen.map((code) => {
                            const at = tiers.indexOf(tier);
                            return {
                              meter: code,
                              blockSize:
                                wholeOf(field(at, code, "blockSize")) || 1,
                              blocks: wholeOf(field(at, code, "blocks")),
                              blockCents: money.toCents(
                                field(at, code, "blockCents"),
                              ),
                            };
                          }),
                        },
                  ),
          }),
        },
      ),
    onSuccess: onSaved,
  });

  /*
   * Every box the save is about to read, and the first reason one of them
   * cannot be. A block size of "1,000" used to save as 1, and a limit nobody
   * could read as no limit at all.
   */
  const amounts = [
    included,
    minimum,
    ...(measure === "cost"
      ? []
      : tiers.flatMap((tier, at) =>
          measure === "peak"
            ? [tier.price]
            : chosen.map((code) => field(at, code, "blockCents")),
        )),
  ];
  const counts = [
    carry,
    ...(measure === "cost"
      ? []
      : tiers.flatMap((_, at) =>
          chosen.flatMap((code) =>
            measure === "peak"
              ? [field(at, code, "max")]
              : [field(at, code, "blockSize"), field(at, code, "blocks")],
          ),
        )),
  ];
  const unreadable =
    money.anyProblem(...amounts) ??
    counts
      .map((typed) => money.problem(typed, "quantity", 0))
      .find((why) => why !== undefined);

  return (
    // The only place a plan's usage pricing is shown, so it stays on screen
    // for a reader, dimmed: every box was typeable, and the save asks
    // `subscriptions:["manage"]`.
    <Writable
      needs={{ subscriptions: ["manage"] }}
      className="rounded-lg border border-line p-(--pad-panel)"
    >
      <Toolbar>
        <Field label="Called">
          <Input
            value={name}
            placeholder="Minutes"
            aria-label="What this charge is called on the invoice"
            onChange={(e) => setName(e.target.value)}
          />
        </Field>
        <Field label="Measures">
          <Select
            value={measure}
            aria-label={`What ${name || "this charge"} measures`}
            onChange={(e) => setMeasure(e.target.value)}
          >
            <option value="total">what they used</option>
            <option value="peak">the most they had at once</option>
            <option value="cost">what it cost</option>
          </Select>
        </Field>
        {measure === "total" ? (
          <Field label="Priced">
            <Select
              value={pricing}
              aria-label={`How ${name || "this charge"} is priced across tiers`}
              onChange={(e) => setPricing(e.target.value)}
            >
              <option value="each_tier">tier by tier</option>
              <option value="top_tier">all at the tier they reach</option>
            </Select>
          </Field>
        ) : null}
        <Field label="Settles">
          <Select
            value={billEvery}
            aria-label={`How often ${name || "this charge"} settles`}
            onChange={(e) => setBillEvery(e.target.value)}
          >
            <option value="subscription">with the subscription</option>
            <option value="monthly">every month</option>
            <option value="quarterly">every quarter</option>
            <option value="yearly">every year</option>
            <option value="weekly">every week</option>
          </Select>
        </Field>
        {onRemove ? (
          <MenuItem
            className="text-xs link-muted w-auto p-0"
            needs={{ subscriptions: ["manage"] }}
            onClick={onRemove}
            aria-label={`Stop charging for ${name || "this charge"} on this plan`}
          >
            Stop charging for this
          </MenuItem>
        ) : null}
      </Toolbar>

      {/* Which meters this charge prices. More than one is the point for a peak
          charge: a tier is reached only when every limit in it is satisfied. */}
      <fieldset className="mt-(--gap-toolbar) border-0 p-0">
        <legend className="text-xs" style={muted}>
          What it counts
        </legend>
        <div className="flex flex-wrap gap-(--gap-toolbar)">
          {live.map((meter) => (
            <label key={meter.id} className="flex items-center gap-1 text-sm">
              <input
                type="checkbox"
                checked={chosen.includes(meter.code)}
                aria-label={`Count ${meter.label} towards ${name || "this charge"}`}
                onChange={() =>
                  setChosen((current) =>
                    current.includes(meter.code)
                      ? current.filter((c) => c !== meter.code)
                      : [...current, meter.code],
                  )
                }
              />
              {meter.label}
            </label>
          ))}
        </div>
      </fieldset>

      {measure === "cost" ? (
        <p className="mt-2 text-sm" style={muted}>
          Each reading carries what it cost, so there is nothing to price here.
          Whatever records the usage sends the amount with it.
        </p>
      ) : chosen.length === 0 ? (
        <p className="mt-2 text-sm" style={muted}>
          Choose at least one meter and its tiers appear here.
        </p>
      ) : (
        <div className="mt-(--gap-toolbar) flex flex-col gap-(--gap-toolbar)">
          {tiers.map((tier, at) => (
            // The rows have no identity of their own — they are positions in a
            // list being typed into, and two blank ones are the same row.
            // biome-ignore lint/suspicious/noArrayIndexKey: position is the identity
            <div key={at} className="rounded border border-line p-2">
              <Toolbar>
                <strong className="text-sm">Tier {at + 1}</strong>
                {measure === "peak" ? (
                  <Field label="A period costs">
                    <Input
                      className="w-28"
                      figure="money"
                      aria-label={`Tier ${at + 1} price for the period`}
                      value={tier.price}
                      onChange={(e) =>
                        setTiers((current) =>
                          current.map((t, i) =>
                            i === at ? { ...t, price: e.target.value } : t,
                          ),
                        )
                      }
                    />
                  </Field>
                ) : null}
                {tiers.length > 1 ? (
                  <MenuItem
                    className="text-xs link-muted w-auto p-0"
                    needs={{ subscriptions: ["manage"] }}
                    onClick={() =>
                      setTiers((current) => current.filter((_, i) => i !== at))
                    }
                    aria-label={`Remove tier ${at + 1} from ${name || "this charge"}`}
                  >
                    Remove tier {at + 1}
                  </MenuItem>
                ) : null}
              </Toolbar>

              <Table
                headers={
                  measure === "peak"
                    ? ["Meter", "Up to"]
                    : [
                        "Meter",
                        "In blocks of",
                        "Blocks in this tier",
                        { label: "A block costs", money: true },
                      ]
                }
              >
                {chosen.map((code) => (
                  <Row key={code}>
                    <td className="py-2">
                      {live.find((m) => m.code === code)?.label ?? code}
                    </td>
                    {measure === "peak" ? (
                      <td className="py-2">
                        <Input
                          className="w-24"
                          figure="quantity"
                          figureDecimals={0}
                          placeholder="no limit"
                          aria-label={`Tier ${at + 1}, ${code}, up to`}
                          value={field(at, code, "max")}
                          onChange={(e) => set(at, code, "max", e.target.value)}
                        />
                      </td>
                    ) : (
                      <>
                        <td className="py-2">
                          <Input
                            className="w-20"
                            figure="quantity"
                            figureDecimals={0}
                            aria-label={`Tier ${at + 1}, ${code}, block size`}
                            value={field(at, code, "blockSize")}
                            onChange={(e) =>
                              set(at, code, "blockSize", e.target.value)
                            }
                          />
                        </td>
                        <td className="py-2">
                          <Input
                            className="w-24"
                            figure="quantity"
                            figureDecimals={0}
                            placeholder="no limit"
                            aria-label={`Tier ${at + 1}, ${code}, blocks in this tier`}
                            value={field(at, code, "blocks")}
                            onChange={(e) =>
                              set(at, code, "blocks", e.target.value)
                            }
                          />
                        </td>
                        <td className="py-2">
                          <Input
                            className="w-28"
                            figure="money"
                            aria-label={`Tier ${at + 1}, ${code}, price per block`}
                            value={field(at, code, "blockCents")}
                            onChange={(e) =>
                              set(at, code, "blockCents", e.target.value)
                            }
                          />
                        </td>
                      </>
                    )}
                  </Row>
                ))}
              </Table>
            </div>
          ))}
          <Toolbar>
            <Button
              variant="secondary"
              onClick={() =>
                setTiers((current) => [...current, { price: "0.00", per: {} }])
              }
            >
              Add a tier
            </Button>
          </Toolbar>
          <p className="text-xs" style={muted}>
            A tier&rsquo;s limit counts <strong>blocks</strong>, not units:
            blocks of 10 with 100 blocks is a thousand units at that price.
            Leave the last tier&rsquo;s limit empty — that is the one everything
            above the others is priced at. A part-used block is a whole block.
          </p>
        </div>
      )}

      {/*
        The three that decide whether a period is worth invoicing at all.
        Together rather than scattered, because they only make sense as a set:
        what is free, what is too small to bill, and how long too-small may wait.
      */}
      <div className="mt-(--gap-toolbar) grid gap-(--gap-toolbar) sm:grid-cols-3">
        <Field
          label="Included each period"
          hint={
            measure === "cost"
              ? "Free before anything is charged. Does not roll over."
              : "For a counted charge, make the first tier cost nothing instead."
          }
        >
          <Input
            figure="money"
            aria-label={`What ${name || "this charge"} includes each period`}
            value={included}
            disabled={measure !== "cost"}
            onChange={(e) => setIncluded(e.target.value)}
          />
        </Field>
        <Field
          label="Too small to bill"
          hint="Under this it carries to the next bill instead."
        >
          <Input
            figure="money"
            aria-label={`The smallest ${name || "this charge"} amount worth invoicing`}
            value={minimum}
            onChange={(e) => setMinimum(e.target.value)}
          />
        </Field>
        <Field
          label="Carry for at most"
          hint="Periods. Then it bills whatever it comes to."
        >
          <Input
            figure="quantity"
            figureDecimals={0}
            aria-label={`How long a small ${name || "this charge"} amount may be carried`}
            value={carry}
            onChange={(e) => setCarry(e.target.value)}
          />
        </Field>
      </div>

      <Toolbar className="mt-2">
        <Button
          needs={{ subscriptions: ["manage"] }}
          onClick={() => save.mutate()}
          disabled={!name.trim() || save.isPending || unreadable !== undefined}
        >
          {save.isPending ? "Saving…" : "Save this charge"}
        </Button>
      </Toolbar>
      {save.error ? <ErrorNote error={save.error} /> : null}
    </Writable>
  );
}

/**
 * Tonight's run, before it happens.
 *
 * The billing job goes at two in the morning and leaves a line in a log. Which
 * is fine when it works and nothing at all when it does not: a subscription
 * whose plan has been deleted, or that nobody ever priced, is skipped every
 * single night and the only trace is a log nobody reads. The customer is simply
 * never billed.
 *
 * So this is the same decision the job makes, shown before it is made, for
 * everything due by the end of today. Read down the Outcome column: anything
 * that says somebody has to fix it is money the business is not collecting.
 */
function Tonight() {
  const run = useQuery({
    queryKey: ["subscriptions-tonight"],
    queryFn: () => api<{ run: TonightsRow[] }>("/api/subscriptions/tonight"),
  });

  if (run.isLoading) return <Loading />;
  if (run.error) return <ErrorNote error={run.error} />;
  const rows = run.data?.run ?? [];
  const invoices = rows.flatMap((r) => r.invoices);
  const stuck = rows.filter((r) => r.outcome === "refuse");
  const rowTotal = (r: TonightsRow) =>
    r.invoices.reduce((sum, i) => sum + i.money.totalCents, 0);
  const total = rows.reduce((sum, r) => sum + rowTotal(r), 0);
  const currency = rows.find((r) => r.invoices.length > 0)?.currency;

  if (rows.length === 0) {
    return (
      <Empty title="Nothing is due today">
        Subscriptions are billed the morning their period comes round. When one
        is due, what it will raise appears here first.
      </Empty>
    );
  }

  return (
    <div className="flex flex-col gap-(--gap-stack)">
      <Card>
        <p className="text-sm" style={muted}>
          {invoices.length === 0
            ? "Nothing will be billed tonight."
            : `${invoices.length} invoice${invoices.length === 1 ? "" : "s"} tonight, ${formatMoney(total, currency)} in all.`}
          {stuck.length > 0
            ? ` ${stuck.length} cannot be billed until somebody fixes something.`
            : ""}
        </p>
      </Card>

      <Table
        headers={[
          "Subscription",
          "What happens",
          { label: "Amount", money: true },
        ]}
      >
        {rows.map((row) => (
          <Row key={row.profileId}>
            <td className="py-2 font-medium">{row.name}</td>
            <td
              className="text-sm"
              style={row.outcome === "refuse" ? undefined : muted}
            >
              {row.outcome === "refuse" ? (
                <span style={{ color: "var(--text-warning)" }}>{row.says}</span>
              ) : (
                row.says
              )}
              {row.invoices.length > 1 ? (
                <>
                  <p className="mt-1">
                    It missed {row.invoices.length} periods, so each one gets
                    its own invoice tonight, oldest first:
                  </p>
                  <ul className="mt-1 flex flex-col gap-0.5">
                    {row.invoices.map((invoice) => (
                      <li key={invoice.from}>
                        {formatDate(invoice.from)} to {formatDate(invoice.to)}:
                        dated {formatDate(invoice.issueDate)}, due{" "}
                        {formatDate(invoice.dueDate)},{" "}
                        {formatMoney(invoice.money.totalCents, row.currency)}
                      </li>
                    ))}
                  </ul>
                </>
              ) : null}
              {row.more > 0 ? (
                <p className="mt-1">
                  {row.more} more after these. A night bills twelve periods at
                  most, so the rest go out tomorrow night, oldest first.
                </p>
              ) : null}
            </td>
            <td className="money">
              {row.invoices.length > 0
                ? formatMoney(rowTotal(row), row.currency)
                : ""}
            </td>
          </Row>
        ))}
      </Table>
    </div>
  );
}

registerScreen("subscriptions", SubscribersPage);
registerScreen("subscriptions-list", SubscribersPage);
registerScreen("subscriptions-tonight", () => (
  <Screen>{() => <Tonight />}</Screen>
));
registerScreen("subscriptions-plans", () => (
  <Screen>
    {(d) => <Plans plans={d.plans.data?.plans ?? []} onDone={d.refresh} />}
  </Screen>
));
registerScreen("subscriptions-dunning", () => (
  <Screen>{(d) => <Dunning onDone={d.refresh} />}</Screen>
));
registerScreen("subscriptions-trends", () => (
  <Screen>{() => <Trends />}</Screen>
));
registerScreen("subscriptions-settings", () => (
  <Screen width="prose">{() => <SubscriptionSettings />}</Screen>
));

/**
 * The module's own settings — the ones that are not Stripe's.
 *
 * Worth saying on the screen, because it is the first question anybody asks:
 * cards, payment methods and receipts belong to Stripe and are managed
 * there. What belongs to the business is how it wants to behave, and until
 * now those controls were buried inside the tab that used them — the dunning
 * cadence under "Payment trouble", the proration policy under "Plans" —
 * which is a settings screen nobody could find.
 *
 * They are only here now. The move was made and the originals were left
 * behind, so for a while the same control was editable in two places with
 * nothing on either saying the other existed: change the cadence under
 * "Payment trouble", come to Settings, and it disagrees with what you set
 * until the query refetches.
 */
function SubscriptionSettings() {
  const qc = useQueryClient();
  const settings = useQuery({
    queryKey: ["subscription-settings"],
    queryFn: () => api<{ allowPause: boolean }>("/api/subscriptions/settings"),
  });
  const save = useMutation({
    mutationFn: (allowPause: boolean) =>
      api("/api/subscriptions/settings", {
        method: "PUT",
        body: JSON.stringify({ allowPause }),
      }),
    onSuccess: () =>
      qc.invalidateQueries({ queryKey: ["subscription-settings"] }),
  });

  if (settings.isLoading) return <Loading />;
  if (settings.error) return <ErrorNote error={settings.error} />;
  const allowPause = settings.data?.allowPause === true;

  return (
    <div className="flex flex-col gap-(--gap-stack)">
      <Card>
        <SectionHeading>Pausing</SectionHeading>
        <label className="flex items-start gap-(--gap-tight) text-sm">
          <input
            type="checkbox"
            checked={allowPause}
            disabled={!may("subscriptions", "manage")}
            title={may("subscriptions", "manage") ? undefined : REFUSED}
            onChange={(e) => save.mutate(e.target.checked)}
          />
          <span>
            Let a subscription be paused
            <span className="block text-xs" style={muted}>
              Off by default. A paused subscriber pays nothing and keeps
              everything the subscription carries — including any rate they were
              given for keeping it running. With this off, neither you nor the
              customer can pause one; cancelling still works from both.
            </span>
          </span>
        </label>
        {save.error ? <ErrorNote error={save.error} /> : null}
      </Card>

      <Card>
        <SectionHeading>Chasing a failed payment</SectionHeading>
        <DunningSettings />
      </Card>

      <Card>
        <SectionHeading>Changes made mid-period</SectionHeading>
        <ProrationSettings />
      </Card>

      <Card>
        <SectionHeading>What Stripe holds, and this does not</SectionHeading>
        <p className="text-sm" style={muted}>
          Card details, payment methods and receipts are Stripe's, and are
          managed in Stripe. Everything on this page is how your business
          behaves, and is kept here.
        </p>
      </Card>
    </div>
  );
}
