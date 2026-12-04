import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { api, may, open, ui } from "./runtime";
import { overdueRun } from "./schedule-day";
export { overdueRun };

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
  NeedsPro,
  Page,
  PageActions,
  PageSubtitle,
  REFUSED,
  Row,
  Select,
  Table,
  Toolbar,
  formatCount,
  formatDate,
  formatMoney,
  muted,
} = ui;

/**
 * The invoices that raise themselves.
 *
 * A retainer, a subscription, a monthly service charge — the work a business
 * bills without thinking about it, which is exactly the work it forgets to
 * bill. Each row here is a customer, a schedule and the invoice that will be
 * copied, and the last column is the one that matters: when it next runs.
 *
 * The template is a real invoice, not a form. It is priced and corrected on
 * the ordinary invoice screen, so what the customer will receive is a document
 * somebody can open and read first.
 */

interface Profile {
  id: string;
  name: string | null;
  contactId: string;
  interval: string;
  intervalCount: number;
  nextRunAt: string;
  endsOn: string | null;
  autoSend: boolean;
  active: boolean;
  generatedCount: number;
  lastGeneratedAt: string | null;
  templateInvoiceId: string | null;
  templateNumber: string | null;
  templateTotalCents: number | null;
  currency: string | null;
  contactName: string | null;
}

const INTERVALS = [
  { id: "daily", one: "day", many: "days" },
  { id: "weekly", one: "week", many: "weeks" },
  { id: "monthly", one: "month", many: "months" },
  { id: "quarterly", one: "quarter", many: "quarters" },
  { id: "yearly", one: "year", many: "years" },
];

/** "Every 2 weeks", not "weekly ×2" — it is read by whoever set it up. */
export function scheduleLabel(interval: string, count: number): string {
  const found = INTERVALS.find((i) => i.id === interval);
  if (!found) return interval;
  return count > 1 ? `Every ${count} ${found.many}` : `Every ${found.one}`;
}

export function Recurring() {
  const qc = useQueryClient();
  const [adding, setAdding] = useState(false);
  // Already in the cache from the shell's own fetch, so this costs no request.
  const tier = useQuery({
    queryKey: ["meta"],
    queryFn: () => api<{ tier: string }>("/api/_meta"),
  }).data?.tier;

  const { data, isLoading, error } = useQuery({
    queryKey: ["recurring"],
    queryFn: () => api<{ profiles: Profile[] }>("/api/invoicing/recurring"),
  });

  const refresh = () => qc.invalidateQueries({ queryKey: ["recurring"] });

  const patch = useMutation({
    mutationFn: (args: { id: string; body: Record<string, unknown> }) =>
      api(`/api/invoicing/recurring/${args.id}`, {
        method: "PATCH",
        body: JSON.stringify(args.body),
      }),
    onSuccess: refresh,
  });

  const remove = useMutation({
    mutationFn: (id: string) =>
      api(`/api/invoicing/recurring/${id}`, { method: "DELETE" }),
    onSuccess: refresh,
  });

  // Before the error, because on Free the error IS the gate answering 404 and
  // "something went wrong" is the wrong thing to tell somebody about a feature
  // they have simply not bought.
  if (tier && tier !== "pro") return <NeedsPro what="Recurring invoicing" />;
  if (error) return <ErrorNote error={error} />;
  if (isLoading) return <Loading />;

  const profiles = data?.profiles ?? [];

  return (
    <Page>
      {/*
       * The sentence and the button both belong to the title line the shell
       * already draws, so they are portalled into it rather than rebuilt as a
       * row of their own under it.
       */}
      <PageSubtitle>
        Work you bill on a schedule, raised without anybody remembering to.
      </PageSubtitle>
      <PageActions>
        {/* Opens a form whose save asks `invoicing:["create"]`; it asked
            nothing, so a reader got the whole form to be refused. */}
        <Button
          needs={{ invoicing: ["create"] }}
          aria-expanded={adding}
          onClick={() => setAdding((v) => !v)}
        >
          <span className="flex items-center gap-(--gap-tight)">
            {/* The host's icon set stays with the host; these two glyphs
                are drawn here so the button reads the same as it did. */}
            <svg
              width={15}
              height={15}
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth={1.75}
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden="true"
              className="shrink-0"
            >
              {adding ? (
                <path d="m6 9 6 6 6-6" />
              ) : (
                <>
                  <path d="M5 12h14" />
                  <path d="M12 5v14" />
                </>
              )}
            </svg>
            {adding ? "Close" : "New schedule"}
          </span>
        </Button>
      </PageActions>

      {adding ? (
        <NewProfile
          onDone={() => {
            setAdding(false);
            refresh();
          }}
        />
      ) : null}

      {profiles.length === 0 ? (
        <Empty title="Nothing repeats yet">
          Raise the invoice you want repeated, then set a schedule for it. Every
          period it is copied, posted to the books and — if you ask — sent.
        </Empty>
      ) : (
        <Card className="p-0">
          <Table
            headers={[
              "Customer",
              "Repeats",
              "Next",
              "Template",
              { label: "Amount", money: true },
              "Sends itself",
              "Raised",
              "",
            ]}
          >
            {profiles.map((profile) => (
              <Row key={profile.id}>
                <td className="max-w-44 truncate py-2 font-medium">
                  {profile.name ?? profile.contactName ?? "—"}
                </td>
                <td className="whitespace-nowrap">
                  {scheduleLabel(profile.interval, profile.intervalCount)}
                  {profile.endsOn ? (
                    <span className="ml-1 text-xs" style={muted}>
                      until {formatDate(profile.endsOn)}
                    </span>
                  ) : null}
                </td>
                <td className="whitespace-nowrap">
                  {profile.active ? (
                    <span
                      style={
                        overdueRun(profile.nextRunAt, today())
                          ? { color: "var(--text-warning)" }
                          : undefined
                      }
                      // A next run in the past means the job has not run, which
                      // is a thing to notice rather than a thing to hide.
                      title={
                        overdueRun(profile.nextRunAt, today())
                          ? "Due — it is raised on the next run"
                          : undefined
                      }
                    >
                      {formatDate(profile.nextRunAt)}
                    </span>
                  ) : (
                    <span style={muted}>Paused</span>
                  )}
                </td>
                <td className="whitespace-nowrap">
                  {profile.templateInvoiceId && profile.templateNumber ? (
                    <button
                      type="button"
                      className="link"
                      onClick={() =>
                        open({
                          moduleId: "invoicing",
                          recordId: profile.templateInvoiceId ?? "",
                          title: profile.templateNumber ?? "",
                        })
                      }
                    >
                      {profile.templateNumber}
                    </button>
                  ) : (
                    <span style={muted}>Set up by hand</span>
                  )}
                </td>
                <td className="money">
                  {profile.templateTotalCents === null
                    ? "—"
                    : formatMoney(profile.templateTotalCents)}
                </td>
                <td>
                  <label className="flex items-center gap-(--gap-tight) text-sm">
                    <input
                      type="checkbox"
                      checked={profile.autoSend}
                      disabled={!may("invoicing", "update")}
                      title={may("invoicing", "update") ? undefined : REFUSED}
                      onChange={(e) =>
                        patch.mutate({
                          id: profile.id,
                          body: { autoSend: e.target.checked },
                        })
                      }
                    />
                    {profile.autoSend ? "Yes" : "No"}
                  </label>
                </td>
                <td className="tabular-nums" style={muted}>
                  {profile.generatedCount}
                  {profile.lastGeneratedAt ? (
                    <span className="ml-1 text-xs">
                      last {formatDate(profile.lastGeneratedAt)}
                    </span>
                  ) : null}
                </td>
                <td className="text-right">
                  <div className="flex items-center justify-end gap-(--gap-toolbar)">
                    <MenuItem
                      needs={{ invoicing: ["update"] }}
                      className="link-muted text-sm"
                      onClick={() =>
                        patch.mutate({
                          id: profile.id,
                          body: { active: !profile.active },
                        })
                      }
                    >
                      {profile.active ? "Pause" : "Resume"}
                    </MenuItem>
                    {/*
                      Pause is beside it and does what most people mean. The
                      question names the difference: pausing can be undone,
                      this cannot, and the customer stops being billed either
                      way.
                    */}
                    <ConfirmButton
                      danger
                      className="text-sm"
                      title="Delete this schedule?"
                      message="The invoices it has already raised stay as they are. The schedule itself goes for good — nothing bills this customer again until somebody sets up another. To stop it for a while, pause it instead."
                      confirmLabel="Delete the schedule"
                      needs={{ invoicing: ["delete"] }}
                      onConfirm={() => remove.mutate(profile.id)}
                    >
                      Delete
                    </ConfirmButton>
                  </div>
                </td>
              </Row>
            ))}
          </Table>
        </Card>
      )}

      {patch.error ? <ErrorNote error={patch.error} /> : null}
      {remove.error ? <ErrorNote error={remove.error} /> : null}
    </Page>
  );
}

const today = () => ui.businessToday();

/**
 * Setting one up.
 *
 * The template is chosen from the invoices that already exist rather than
 * written here: a schedule that bills a document nobody has seen is how a
 * customer receives a surprise every month.
 */
function NewProfile({ onDone }: { onDone: () => void }) {
  const [templateInvoiceId, setTemplate] = useState("");
  const [interval, setInterval] = useState("monthly");
  const [intervalCount, setCount] = useState(1);
  const [nextRunAt, setNextRun] = useState(today());
  const [endsOn, setEndsOn] = useState("");
  const [autoSend, setAutoSend] = useState(false);

  /*
   * Searched on the server rather than the newest hundred: the hundred and
   * first invoice could not be chosen to repeat, with nothing on the screen to
   * say it was there. What was picked is remembered beside the id, so it
   * stays in the box when a new search no longer returns it.
   */
  const [find, setFind] = useState("");
  const [picked, setPicked] = useState<{
    id: string;
    label: string;
  } | null>(null);
  const invoices = useQuery({
    queryKey: ["invoices", "for-recurring", find.trim()],
    queryFn: () =>
      api<{
        invoices: {
          id: string;
          number: string;
          totalCents: number;
          contactId: string | null;
        }[];
        total: number;
      }>(
        `/api/invoices?q=${encodeURIComponent(find.trim())}&perPage=100&page=1`,
      ),
    placeholderData: (previous) => previous,
  });
  const found = invoices.data?.invoices ?? [];
  const label = (invoice: { number: string; totalCents: number }) =>
    `${invoice.number} — ${formatMoney(invoice.totalCents)}`;

  const create = useMutation({
    mutationFn: () =>
      api("/api/invoicing/recurring", {
        method: "POST",
        body: JSON.stringify({
          templateInvoiceId,
          interval,
          intervalCount,
          nextRunAt,
          endsOn: endsOn || null,
          autoSend,
        }),
      }),
    onSuccess: onDone,
  });

  return (
    <Card className="flex flex-col gap-(--gap-stack)">
      <div className="grid gap-(--gap-toolbar) sm:grid-cols-2 lg:grid-cols-3">
        <Field
          label="Invoice to repeat"
          hint="It is copied each period, with a new number and date."
        >
          <Select
            value={templateInvoiceId}
            onChange={(e) => {
              const invoice = found.find((i) => i.id === e.target.value);
              setTemplate(e.target.value);
              setPicked(
                invoice ? { id: invoice.id, label: label(invoice) } : null,
              );
            }}
          >
            <option value="">Pick an invoice</option>
            {picked && !found.some((i) => i.id === picked.id) ? (
              <option value={picked.id}>{picked.label}</option>
            ) : null}
            {found.map((invoice) => (
              <option key={invoice.id} value={invoice.id}>
                {label(invoice)}
              </option>
            ))}
          </Select>
        </Field>

        <Field
          label="Find an invoice"
          hint={
            (invoices.data?.total ?? 0) > found.length
              ? `Showing ${formatCount(found.length)} of ${formatCount(invoices.data?.total ?? 0)}. Type its number to narrow it.`
              : undefined
          }
        >
          <Input
            type="search"
            value={find}
            onChange={(e) => setFind(e.target.value)}
          />
        </Field>

        <Field label="How often">
          <div className="flex gap-(--gap-toolbar)">
            <Input
              type="number"
              min={1}
              className="w-20"
              value={intervalCount}
              onChange={(e) => setCount(Number(e.target.value) || 1)}
            />
            {/* The Field's own label belongs to the number beside it, so the
                period carries its own — a label cannot name two controls. */}
            <Select
              aria-label="Period"
              value={interval}
              onChange={(e) => setInterval(e.target.value)}
            >
              {INTERVALS.map((i) => (
                <option key={i.id} value={i.id}>
                  {intervalCount > 1 ? i.many : i.one}
                </option>
              ))}
            </Select>
          </div>
        </Field>

        <Field label="First one" hint="It is raised on or after this date.">
          <Input
            type="date"
            value={nextRunAt}
            onChange={(e) => setNextRun(e.target.value)}
          />
        </Field>

        <Field label="Stop after" hint="Leave empty to run until you stop it.">
          <Input
            type="date"
            value={endsOn}
            onChange={(e) => setEndsOn(e.target.value)}
          />
        </Field>

        <Field label="Send it as well">
          <label className="flex items-center gap-(--gap-tight) text-sm">
            <input
              type="checkbox"
              checked={autoSend}
              onChange={(e) => setAutoSend(e.target.checked)}
            />
            Email it to the customer when it is raised
          </label>
        </Field>
      </div>

      <Toolbar>
        <Button
          needs={{ invoicing: ["create"] }}
          onClick={() => create.mutate()}
          disabled={!templateInvoiceId || create.isPending}
        >
          Set it up
        </Button>
        <Button variant="secondary" onClick={onDone}>
          Cancel
        </Button>
      </Toolbar>
      {create.error ? <ErrorNote error={create.error} /> : null}
    </Card>
  );
}
