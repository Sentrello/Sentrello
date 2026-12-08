import type { CustomField } from "@sentrello/module-sdk/ui-runtime";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { regimeOf } from "../../src/regime-of";
import { Receipt } from "./receipt";
import { api, listUi, may, money, ui } from "./runtime";

const {
  Button,
  Card,
  ConfirmButton,
  CustomFieldEditor,
  CustomFields,
  Empty,
  ErrorNote,
  Field,
  Input,
  Loading,
  MenuItem,
  Page,
  REFUSED,
  Row,
  SecretInput,
  SectionHeading,
  Select,
  StatusBadge,
  Table,
  Toolbar,
  Warning,
  Writable,
  formatDate,
  formatMoney,
  muted,
} = ui;
const {
  ColumnsMenu,
  PAGINATION_THRESHOLD,
  Pagination,
  SavedViews,
  SortMenu,
  listQueryString,
  useColumns,
  useListState,
} = listUi;
const { toCents } = money;

/**
 * The chart of accounts as the routes hand it over — the same rows the host's
 * Money screens read, retyped here because a bundle cannot import the host's
 * own source.
 */
type Account = {
  id: string;
  code: string;
  name: string;
  type: string;
  description?: string | null;
  parentId?: string | null;
  archivedAt?: string | null;
  /** Whether the business banks with it, and which bank. */
  isBank?: boolean;
  bankName?: string | null;
  /** Only ever the last four digits — enough to recognise, useless to steal. */
  bankAccountLast4?: string | null;
};

/**
 * The half of Accounting that ships in this bundle.
 *
 * Bills, banking and budgets, on the same nav entry and the same ledger as
 * `money`: more of the screen a business already knows, not a second
 * Accounting somewhere else.
 */

type Bill = {
  id: string;
  number: string | null;
  vendorId: string | null;
  status: string;
  currency: string;
  billDate: string;
  dueDate: string | null;
  totalCents: number;
  paidCents: number;
  balanceDue: number;
  receiptFileKey: string | null;
};

type Vendor = { id: string; name: string };

type BillLine = {
  id: string;
  description: string;
  quantityMilli: number;
  unitPriceCents: number;
  taxRatePpm: number | null;
  taxRateBp: number;
  accountId: string | null;
};

type BillPayment = {
  id: string;
  amountCents: number;
  withheldCents: number;
  paidAt: string;
  method: string | null;
  reference: string | null;
};

type Schedule = {
  id: string;
  name: string | null;
  interval: string;
  intervalCount: number;
  nextRunAt: string;
  generatedCount: number;
  active: boolean;
  templateBillId: string;
  /** Why the next run is held back, when it is. */
  held?: string | null;
};

/**
 * A line's amount, rounded the way the server rounds it.
 *
 * The same arithmetic as the ledger's `lineAmountCents`, which this screen
 * cannot import: that module brings the database layer with it. Multiplied in
 * integers and divided once, halves away from nought. Read through a
 * fraction first, 1.15 × 52.50 showed 60.37 beside a bill that posted 60.38.
 */
function lineAmount(quantityMilli: number, unitPriceCents: number): number {
  const product = quantityMilli * unitPriceCents;
  return Math.sign(product) * Math.round(Math.abs(product) / 1000);
}

/**
 * What a bill is actually made of.
 *
 * The list answers "what do we owe"; this answers "what for, and what have we
 * already paid" — which is the question somebody has open when the supplier
 * telephones.
 */
function BillDetail({ id }: { id: string }) {
  const detail = useQuery({
    queryKey: ["bill", id],
    queryFn: () =>
      api<{ lines: BillLine[]; payments: BillPayment[] }>(`/api/bills/${id}`),
  });

  if (detail.isLoading) return <Loading />;
  if (detail.error) return <ErrorNote error={detail.error} />;
  const { lines = [], payments = [] } = detail.data ?? {};

  return (
    <div className="flex flex-col gap-(--gap-toolbar) px-2 py-3">
      <Table
        headers={[
          "Line",
          "Quantity",
          { label: "Each", money: true },
          "Tax",
          { label: "Line total", money: true },
        ]}
      >
        {lines.map((line) => (
          <Row key={line.id}>
            <td className="py-2">{line.description}</td>
            <td style={muted}>{line.quantityMilli / 1000}</td>
            <td className="money">{formatMoney(line.unitPriceCents)}</td>
            <td style={muted}>
              {(line.taxRatePpm ?? line.taxRateBp * 100)
                ? asPercentPpm(line.taxRatePpm ?? line.taxRateBp * 100)
                : "—"}
            </td>
            <td className="money">
              {formatMoney(lineAmount(line.quantityMilli, line.unitPriceCents))}
            </td>
          </Row>
        ))}
      </Table>

      {payments.length > 0 ? (
        <Table
          headers={[
            "Paid",
            { label: "Amount", money: true },
            { label: "Withheld", money: true },
            "How",
          ]}
        >
          {payments.map((payment) => (
            <Row key={payment.id}>
              <td className="py-2">{formatDate(payment.paidAt)}</td>
              <td className="money">{formatMoney(payment.amountCents)}</td>
              <td className="money">
                {payment.withheldCents
                  ? formatMoney(payment.withheldCents)
                  : "—"}
              </td>
              <td style={muted}>{payment.method ?? "—"}</td>
            </Row>
          ))}
        </Table>
      ) : (
        <p className="text-xs" style={muted}>
          Nothing paid against it yet.
        </p>
      )}
    </div>
  );
}

/**
 * The fields this business keeps on its bills and its money in and out.
 *
 * A purchase-order number, a job reference, which van the fuel went into. The
 * editor and the rules are the platform's, shared with the CRM — what differs
 * is only which records the accounting module has.
 */
function AccountingCustomFields() {
  const qc = useQueryClient();
  const [draft, setDraft] = useState<CustomField[] | null>(null);

  const stored = useQuery({
    queryKey: ["accounting-custom-fields"],
    queryFn: () =>
      api<{ customFields: CustomField[] }>("/api/accounting/custom-fields"),
  });

  const save = useMutation({
    mutationFn: (fields: CustomField[]) =>
      api("/api/accounting/custom-fields", {
        method: "PUT",
        body: JSON.stringify({ customFields: fields }),
      }),
    onSuccess: () => {
      setDraft(null);
      qc.invalidateQueries({ queryKey: ["accounting-custom-fields"] });
    },
  });

  const fields = draft ?? stored.data?.customFields ?? [];

  return (
    <div className="flex flex-col gap-(--gap-toolbar)">
      <CustomFieldEditor
        needs={{ bookkeeping: ["update"] }}
        fields={fields}
        onChange={setDraft}
        subjects={ACCOUNTING_SUBJECTS}
        title="Your own fields"
        hint="Anything your business is asked about that the books do not ship with — a purchase order, a job number, which van. They appear on the form and on the record."
      />
      {draft ? (
        <div className="flex items-center gap-(--gap-toolbar)">
          <Button
            disabled={save.isPending}
            needs={{ bookkeeping: ["update"] }}
            onClick={() => save.mutate(draft)}
          >
            {save.isPending ? "Saving…" : "Save the fields"}
          </Button>
          <Button variant="secondary" onClick={() => setDraft(null)}>
            Cancel
          </Button>
          {save.error ? <ErrorNote error={save.error} /> : null}
        </div>
      ) : null}
    </div>
  );
}

type Dimension = {
  id: string;
  kind: string;
  name: string;
  code: string | null;
  archivedAt: string | null;
};

/**
 * Which part of the business a figure belongs to.
 *
 * A builder wants to know whether the kitchen job made money; a shop with two
 * branches wants each one on its own. A chart of accounts cannot answer either
 * — it says *what* was spent, not *which part of the business* spent it — so a
 * business without these invents "Fuel — Branch A" and "Fuel — Branch B" and
 * doubles its chart every time it opens a shop.
 */
function Dimensions() {
  const qc = useQueryClient();
  const [kind, setKind] = useState("class");
  const [name, setName] = useState("");

  const dimensions = useQuery({
    queryKey: ["dimensions"],
    queryFn: () => api<{ dimensions: Dimension[] }>("/api/dimensions"),
  });

  const refresh = () => qc.invalidateQueries({ queryKey: ["dimensions"] });

  const add = useMutation({
    mutationFn: () =>
      api("/api/dimensions", {
        method: "POST",
        body: JSON.stringify({ kind, name }),
      }),
    onSuccess: () => {
      setName("");
      refresh();
    },
  });

  const archive = useMutation({
    mutationFn: (id: string) =>
      api(`/api/dimensions/${id}/archive`, { method: "POST" }),
    onSuccess: refresh,
  });

  const of = (which: string) =>
    (dimensions.data?.dimensions ?? []).filter((d) => d.kind === which);

  return (
    <Card className="flex flex-col gap-(--gap-toolbar)">
      <div>
        <SectionHeading>Jobs, departments and places</SectionHeading>
        <p className="text-sm" style={muted}>
          Tag what you spend and earn, and every report can be asked for one job
          or one branch at a time — without a second copy of every account.
        </p>
      </div>

      {/* `POST /api/dimensions` asks `bookkeeping:["create"]`; only the
          button did, so a reader could type a job it could never add. */}
      <Writable needs={{ bookkeeping: ["create"] }}>
        <Toolbar>
          <Field label="Kind">
            <Select value={kind} onChange={(e) => setKind(e.target.value)}>
              <option value="class">a job, project or department</option>
              <option value="location">a branch, van or site</option>
            </Select>
          </Field>
          <Field label="Called">
            <Input
              value={name}
              placeholder="Kitchen job"
              onChange={(e) => setName(e.target.value)}
            />
          </Field>
          <Button
            // Two Adds on this screen: this one and the one that records a
            // bill. Each says what it adds.
            aria-label="Add a job, department or place"
            disabled={add.isPending || !name.trim()}
            needs={{ bookkeeping: ["create"] }}
            onClick={() => add.mutate()}
          >
            Add
          </Button>
        </Toolbar>
      </Writable>
      {add.error ? <ErrorNote error={add.error} /> : null}

      <div className="grid gap-(--gap-stack) sm:grid-cols-2">
        {[
          ["class", "Jobs and departments"],
          ["location", "Branches and sites"],
        ].map(([which, title]) => (
          <div key={which}>
            <SectionHeading level={3}>{title}</SectionHeading>
            {of(which as string).length === 0 ? (
              <p className="text-sm" style={muted}>
                None yet.
              </p>
            ) : (
              <ul className="flex flex-col gap-(--gap-tight) text-sm">
                {of(which as string).map((d) => (
                  <li key={d.id} className="flex justify-between">
                    <span>{d.name}</span>
                    {/**
                     * Retired, never deleted: a job that ended still has a
                     * year of figures posted against it.
                     */}
                    <MenuItem
                      needs={{ bookkeeping: ["update"] }}
                      className="text-xs link-muted"
                      disabled={archive.isPending}
                      onClick={() => archive.mutate(d.id)}
                    >
                      finished
                    </MenuItem>
                  </li>
                ))}
              </ul>
            )}
          </div>
        ))}
      </div>
      {dimensions.error ? <ErrorNote error={dimensions.error} /> : null}
      {archive.error ? <ErrorNote error={archive.error} /> : null}
    </Card>
  );
}

/** What an accounting field can be attached to, in the order offered. */
const ACCOUNTING_SUBJECTS = [
  { value: "bill", label: "Bills" },
  { value: "transaction", label: "Money in and out" },
];

type VendorCredit = {
  id: string;
  vendorId: string | null;
  number: string | null;
  issuedAt: string;
  amountCents: number;
  expenseAccountId: string;
  voidedAt: string | null;
  appliedCents: number;
  remainingCents: number;
};

type CreditApplication = {
  id: string;
  creditId: string;
  billId: string;
  amountCents: number;
  /**
   * When the credit went on the bill.
   *
   * Recorded by the column's own default since vendor credits were built, sent
   * by the list route, and left off this type — so the line said what was taken
   * off which bill and never when. On a supplier's credit note that is the fact
   * somebody reconciling a statement is looking for.
   */
  appliedAt: string;
};

/**
 * What the supplier credited, which is not what they were paid.
 *
 * Goods went back or a bill was overcharged: the business owes less and no
 * money moved. Recording it as a payment makes every future bank
 * reconciliation wrong; recording nothing leaves a bill on the payables report
 * that nobody owes. Neither is available from this screen — a credit is its
 * own thing, and it goes on a bill when somebody decides which.
 */
function VendorCredits({
  bills,
  vendors,
  accounts,
  onChange,
}: {
  bills: Bill[];
  vendors: Vendor[];
  accounts: Account[];
  onChange: () => void;
}) {
  const qc = useQueryClient();
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState({
    vendorId: "",
    number: "",
    amount: "",
    expenseAccountId: "",
  });

  const credits = useQuery({
    queryKey: ["vendor-credits"],
    queryFn: () =>
      api<{ credits: VendorCredit[]; applications: CreditApplication[] }>(
        "/api/vendor-credits",
      ),
  });

  const refresh = () => {
    qc.invalidateQueries({ queryKey: ["vendor-credits"] });
    onChange();
  };

  const save = useMutation({
    mutationFn: () =>
      api("/api/vendor-credits", {
        method: "POST",
        body: JSON.stringify({
          vendorId: draft.vendorId || null,
          number: draft.number || null,
          amountCents: toCents(draft.amount),
          expenseAccountId: draft.expenseAccountId,
        }),
      }),
    onSuccess: () => {
      setDraft({ vendorId: "", number: "", amount: "", expenseAccountId: "" });
      setOpen(false);
      refresh();
    },
  });

  const apply = useMutation({
    mutationFn: (input: { creditId: string; billId: string }) =>
      api(`/api/vendor-credits/${input.creditId}/apply`, {
        method: "POST",
        body: JSON.stringify({ billId: input.billId }),
      }),
    onSuccess: refresh,
  });

  const unapply = useMutation({
    mutationFn: (id: string) =>
      api(`/api/vendor-credits/applications/${id}`, { method: "DELETE" }),
    onSuccess: refresh,
  });

  const cancel = useMutation({
    mutationFn: (id: string) =>
      api(`/api/vendor-credits/${id}/void`, { method: "POST" }),
    onSuccess: refresh,
  });

  const rows = credits.data?.credits ?? [];
  const applications = credits.data?.applications ?? [];
  // Only bills somebody still owes money on can take one.
  const owing = bills.filter(
    (bill) =>
      (bill.status === "open" || bill.status === "partial") &&
      bill.balanceDue > 0,
  );

  return (
    <Card>
      {/* `POST /api/vendor-credits` asks for `bookkeeping:["create"]`. */}
      <SectionHeading
        trailing={
          <Button
            variant="secondary"
            needs={{ bookkeeping: ["create"] }}
            onClick={() => setOpen(!open)}
          >
            {open ? "Cancel" : "Record a credit"}
          </Button>
        }
      >
        Credits from suppliers
      </SectionHeading>

      {open ? (
        <Toolbar className="mb-(--gap-toolbar) border-line border-b pb-(--gap-toolbar)">
          <Field label="Supplier">
            <Select
              value={draft.vendorId}
              onChange={(e) => setDraft({ ...draft, vendorId: e.target.value })}
            >
              <option value="">Not recorded</option>
              {vendors.map((v) => (
                <option key={v.id} value={v.id}>
                  {v.name}
                </option>
              ))}
            </Select>
          </Field>
          <Field label="Their reference">
            <Input
              value={draft.number}
              placeholder="CN-204"
              onChange={(e) => setDraft({ ...draft, number: e.target.value })}
            />
          </Field>
          <Field label="Amount">
            <Input
              figure="money"
              value={draft.amount}
              onChange={(e) => setDraft({ ...draft, amount: e.target.value })}
            />
          </Field>
          <Field
            label="Comes back off"
            hint="The expense it was charged to in the first place."
          >
            <Select
              value={draft.expenseAccountId}
              onChange={(e) =>
                setDraft({ ...draft, expenseAccountId: e.target.value })
              }
            >
              <option value="">Choose</option>
              {accounts
                .filter((a) => a.type === "expense")
                .map((a) => (
                  <option key={a.id} value={a.id}>
                    {a.code} {a.name}
                  </option>
                ))}
            </Select>
          </Field>
          <Button
            disabled={
              save.isPending ||
              !draft.amount ||
              !draft.expenseAccountId ||
              money.problem(draft.amount) !== undefined
            }
            needs={{ bookkeeping: ["create"] }}
            onClick={() => save.mutate()}
          >
            {save.isPending ? "Saving…" : "Record it"}
          </Button>
          {save.error ? <ErrorNote error={save.error} /> : null}
        </Toolbar>
      ) : null}

      {rows.length === 0 ? (
        <p className="text-sm" style={muted}>
          None. A credit note reduces what you owe the moment it is recorded,
          and goes on a bill when you decide which.
        </p>
      ) : (
        <ul className="flex flex-col gap-(--gap-toolbar) text-sm">
          {rows.map((credit) => {
            const used = applications.filter((a) => a.creditId === credit.id);
            return (
              <li key={credit.id} className="border-b pb-2 last:border-0">
                <div className="flex flex-wrap items-center justify-between gap-(--gap-toolbar)">
                  <span>
                    {credit.number ?? "Credit"}{" "}
                    <span style={muted}>
                      {formatDate(credit.issuedAt)} ·{" "}
                      {formatMoney(credit.amountCents)}
                      {credit.voidedAt
                        ? " · canceled"
                        : ` · ${formatMoney(credit.remainingCents)} left`}
                    </span>
                  </span>
                  <span className="flex flex-wrap items-center gap-(--gap-toolbar)">
                    {!credit.voidedAt && credit.remainingCents > 0 ? (
                      <Select
                        value=""
                        needs={{ bookkeeping: ["update"] }}
                        aria-label="Put this credit on a bill"
                        onChange={(e) =>
                          e.target.value &&
                          apply.mutate({
                            creditId: credit.id,
                            billId: e.target.value,
                          })
                        }
                      >
                        <option value="">Put it on a bill…</option>
                        {owing.map((bill) => (
                          <option key={bill.id} value={bill.id}>
                            {bill.number ?? bill.id.slice(0, 8)} —{" "}
                            {formatMoney(bill.balanceDue)}
                          </option>
                        ))}
                      </Select>
                    ) : null}
                    {/**
                     * Cancelling is offered only while none of it has been
                     * used: taking back a credit that settled a bill would
                     * make the bill outstanding again with nothing on the
                     * screen to say why.
                     */}
                    {!credit.voidedAt && used.length === 0 ? (
                      <ConfirmButton
                        danger
                        disabled={cancel.isPending}
                        title="Cancel this credit?"
                        message="It stops being money you can put against a bill, and nothing here brings it back — a credit canceled by mistake has to be issued again as a new one."
                        confirmLabel="Yes, cancel it"
                        needs={{ bookkeeping: ["update"] }}
                        onConfirm={() => cancel.mutate(credit.id)}
                      >
                        cancel
                      </ConfirmButton>
                    ) : null}
                  </span>
                </div>
                {used.length > 0 ? (
                  <ul
                    className="mt-1 flex flex-col gap-(--gap-tight) text-xs"
                    style={muted}
                  >
                    {used.map((application) => {
                      const bill = bills.find(
                        (b) => b.id === application.billId,
                      );
                      return (
                        <li key={application.id}>
                          {formatMoney(application.amountCents)} on{" "}
                          {bill?.number ?? application.billId.slice(0, 8)}
                          {application.appliedAt
                            ? `, ${formatDate(application.appliedAt)}`
                            : ""}{" "}
                          <MenuItem
                            needs={{ bookkeeping: ["update"] }}
                            className="link-muted"
                            disabled={unapply.isPending}
                            onClick={() => unapply.mutate(application.id)}
                          >
                            take it off
                          </MenuItem>
                        </li>
                      );
                    })}
                  </ul>
                ) : null}
              </li>
            );
          })}
        </ul>
      )}
      {credits.error ? <ErrorNote error={credits.error} /> : null}
      {apply.error ? <ErrorNote error={apply.error} /> : null}
      {unapply.error ? <ErrorNote error={unapply.error} /> : null}
      {cancel.error ? <ErrorNote error={cancel.error} /> : null}
    </Card>
  );
}

export function Bills() {
  const qc = useQueryClient();
  const [number, setNumber] = useState("");
  const [vendorId, setVendorId] = useState("");
  const [description, setDescription] = useState("");
  const [amount, setAmount] = useState("");
  const [taxId, setTaxId] = useState("");
  const [accountId, setAccountId] = useState("");
  const [dueDate, setDueDate] = useState("");
  const [open, setOpen] = useState<string | null>(null);
  const [custom, setCustom] = useState<
    Record<string, string | number | boolean | null>
  >({});
  const [classId, setClassId] = useState("");
  const [locationId, setLocationId] = useState("");

  /**
   * The list, asked for a page at a time.
   *
   * It used to ask for every bill the business had ever recorded. That is
   * fine at ten and a screen nobody can use at five years of trading, which
   * is the same shape the journal was in before it was paged.
   */
  const state = useListState({ sort: "billDate", order: "desc" });
  const columns = useColumns("bills", [
    { field: "billDate", label: "Date" },
    { field: "vendor", label: "Supplier", fixed: true },
    { field: "number", label: "Reference" },
    { field: "status", label: "Status" },
    { field: "totalCents", label: "Total", fixed: true },
    { field: "balanceDue", label: "Owing" },
    { field: "receipt", label: "Receipt" },
  ]);
  /**
   * Every bill, for the credit card's picker rather than for the table.
   *
   * The table pages; a credit has to be applicable to any unsettled bill,
   * including one four pages back, so this asks the route for the whole list
   * the way the screen always did. The route still answers unpaged when no
   * page is named, which is what keeps that possible.
   *
   * The ceiling this leaves is the one that was always here: a business with
   * thousands of bills fetches thousands of rows to fill one dropdown. The
   * fix when it matters is `RecordPicker`, which searches the server as you
   * type; it is not worth doing before somebody has enough bills to notice.
   */
  const owingBills = useQuery({
    queryKey: ["bills", "all"],
    queryFn: () => api<{ bills: Bill[] }>("/api/bills"),
  });
  const billsQuery = listQueryString(state, true);
  const bills = useQuery({
    queryKey: ["bills", billsQuery],
    queryFn: () =>
      api<{ bills: Bill[]; total: number }>(`/api/bills?${billsQuery}`),
    // The page on screen stays while the next loads, so a keystroke in the
    // search box does not blank the table to a spinner.
    placeholderData: (previous) => previous,
  });
  const customFields = useQuery({
    queryKey: ["accounting-custom-fields"],
    queryFn: () =>
      api<{ customFields: CustomField[] }>("/api/accounting/custom-fields"),
  });
  const dimensions = useQuery({
    queryKey: ["dimensions"],
    queryFn: () => api<{ dimensions: Dimension[] }>("/api/dimensions"),
  });
  const vendors = useQuery({
    queryKey: ["vendors"],
    queryFn: () => api<{ vendors: Vendor[] }>("/api/bills/vendors"),
  });
  const accounts = useQuery({
    queryKey: ["accounts"],
    queryFn: () => api<{ accounts: Account[] }>("/api/accounts"),
  });
  // The rates a purchase can carry. Withholding is a different thing on a
  // bill, kept back from the supplier rather than paid on top.
  const taxes = useQuery({
    queryKey: ["invoicing-taxes"],
    queryFn: () => api<{ taxes: BookTax[] }>("/api/invoicing/taxes"),
  });
  const purchaseTaxes = (taxes.data?.taxes ?? []).filter(
    (t) => t.active && !t.withholding && t.appliesTo !== "sales",
  );
  const tax = purchaseTaxes.find((t) => t.id === taxId);

  const refresh = () => {
    qc.invalidateQueries({ queryKey: ["bills"] });
    qc.invalidateQueries({ queryKey: ["profit-and-loss"] });
    qc.invalidateQueries({ queryKey: ["balance-sheet"] });
    qc.invalidateQueries({ queryKey: ["journal"] });
  };

  const add = useMutation({
    mutationFn: () =>
      api("/api/bills", {
        method: "POST",
        body: JSON.stringify({
          number: number || null,
          vendorId: vendorId || null,
          dueDate: dueDate || null,
          custom,
          lines: [
            {
              description: description || "Bill",
              unitPriceCents: toCents(amount),
              accountId: accountId || null,
              /*
               * The tax on it, named. The form sent none, so no bill entered
               * from a screen carried tax at all: VAT and GST that comes back
               * was never reclaimed, and the route that splits recoverable
               * from sunk — and Canada's credits by authority — was reached by
               * nothing but the API.
               */
              taxDefinitionId: tax?.id ?? null,
              taxRatePpm: tax ? (tax.ratePpm ?? tax.rateBp * 100) : 0,
              // On the line, because a bill can cover two jobs. This form
              // makes one line; the split lives in the bill editor.
              classId: classId || null,
              locationId: locationId || null,
            },
          ],
        }),
      }),
    onSuccess: () => {
      setNumber("");
      setDescription("");
      setAmount("");
      setTaxId("");
      setCustom({});
      setClassId("");
      setLocationId("");
      refresh();
    },
  });

  const approve = useMutation({
    mutationFn: (id: string) =>
      api(`/api/bills/${id}/approve`, { method: "POST" }),
    onSuccess: refresh,
  });

  /*
   * Which account a bill is paid out of. It sent only the amount, so every
   * bill paid from this screen came out of Cash — the till, for the rent.
   * Blank leaves it to the books: the business's bank.
   */
  const [paidFrom, setPaidFrom] = useState("");
  const payingAccounts = (accounts.data?.accounts ?? []).filter(
    (a) =>
      a.type === "asset" &&
      !a.archivedAt &&
      (a.isBank || /^10\d\d$/.test(a.code)),
  );
  const pay = useMutation({
    mutationFn: (input: { id: string; amountCents: number }) =>
      api(`/api/bills/${input.id}/payments`, {
        method: "POST",
        body: JSON.stringify({
          amountCents: input.amountCents,
          ...(paidFrom ? { paidThroughAccountId: paidFrom } : {}),
        }),
      }),
    onSuccess: refresh,
  });

  const voidBill = useMutation({
    mutationFn: (id: string) =>
      api(`/api/bills/${id}/void`, { method: "POST" }),
    onSuccess: refresh,
  });

  const schedules = useQuery({
    queryKey: ["recurring-bills"],
    queryFn: () => api<{ schedules: Schedule[] }>("/api/recurring-bills"),
  });

  /**
   * Repeating a bill means pointing a schedule at the one on the screen.
   *
   * The bill itself is the template — a real draft somebody can open and
   * correct — rather than a form of its own, for the same reason recurring
   * invoices work that way: what arrives each month is a document, and it
   * should be edited with the screen that edits documents.
   */
  const repeat = useMutation({
    mutationFn: (input: { id: string; interval: string }) =>
      api("/api/recurring-bills", {
        method: "POST",
        body: JSON.stringify({
          templateBillId: input.id,
          interval: input.interval,
        }),
      }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["recurring-bills"] });
    },
  });

  const stop = useMutation({
    mutationFn: (input: { id: string; active: boolean }) =>
      api(`/api/recurring-bills/${input.id}`, {
        method: "PATCH",
        body: JSON.stringify({ active: input.active }),
      }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["recurring-bills"] }),
  });

  const vendorName = (id: string | null) =>
    vendors.data?.vendors.find((v) => v.id === id)?.name ?? "—";

  return (
    <Page>
      <Dimensions />

      <AccountingCustomFields />

      <VendorCredits
        bills={owingBills.data?.bills ?? []}
        vendors={vendors.data?.vendors ?? []}
        accounts={accounts.data?.accounts ?? []}
        onChange={refresh}
      />

      <Card>
        {/*
          Every control here gets twelve rems or its own line.

          This row was a hand-written seven-track template, and it was wrong
          twice for the same reason: a track written `minmax(0, 1fr)` can be
          squeezed to nothing, and this row has a lot to fit. Category came
          out at 85 pixels against the 117 that "General expenses" needs, and
          naming Category's width simply moved the squeeze to Supplier, which
          came out at 67 against the 87 "Not recorded" needs. Widening the
          `<Select>` does nothing either way — the track is what is narrow.

          There were never seven controls in any case. A business that has
          defined its classes or its locations gets eight or nine, and those
          fell into implicit tracks the template said nothing about.

          `auto-fit` ends the whole argument: each control is at least twelve
          rems, as many fit on a line as fit, and the rest wrap. Twelve rather
          than eleven because the longest default option on the row is "the
          business as a whole", on the picker that only appears once somebody
          has classes to choose from.
        */}
        {/* `POST /api/bills` asks `bookkeeping:["create"]` and only Add did,
            so a reader could fill in a whole bill to be refused. */}
        <Writable needs={{ bookkeeping: ["create"] }}>
          <div className="grid gap-(--gap-toolbar) sm:grid-cols-[repeat(auto-fit,minmax(12rem,1fr))]">
            <Field label="Their reference">
              <Input
                value={number}
                onChange={(e) => setNumber(e.target.value)}
                placeholder="SUP-1042"
              />
            </Field>
            <Field label="Supplier">
              <Select
                value={vendorId}
                onChange={(e) => setVendorId(e.target.value)}
              >
                <option value="">Not recorded</option>
                {(vendors.data?.vendors ?? []).map((v) => (
                  <option key={v.id} value={v.id}>
                    {v.name}
                  </option>
                ))}
              </Select>
            </Field>
            <Field label="For">
              <Input
                value={description}
                onChange={(e) => setDescription(e.target.value)}
              />
            </Field>
            <Field label="Amount">
              <Input
                figure="money"
                placeholder="0.00"
                value={amount}
                onChange={(e) => setAmount(e.target.value)}
              />
            </Field>
            {purchaseTaxes.length > 0 ? (
              <Field label="Tax" hint="On top of the amount above.">
                <Select
                  value={taxId}
                  onChange={(e) => setTaxId(e.target.value)}
                >
                  <option value="">No tax</option>
                  {purchaseTaxes.map((t) => (
                    <option key={t.id} value={t.id}>
                      {t.name} ({asPercentPpm(t.ratePpm ?? t.rateBp * 100)})
                    </option>
                  ))}
                </Select>
              </Field>
            ) : null}
            <Field label="Category">
              <Select
                value={accountId}
                onChange={(e) => setAccountId(e.target.value)}
              >
                <option value="">General expenses</option>
                {/* And the stock a delivery already counted: a bill for goods
                  coded here clears what the delivery left owing, rather than
                  putting the same debt on the books twice. */}
                {(accounts.data?.accounts ?? [])
                  .filter((a) => a.type === "expense" || a.code === "2050")
                  .map((a) => (
                    <option key={a.id} value={a.id}>
                      {a.code} {a.name}
                    </option>
                  ))}
              </Select>
            </Field>
            <Field label="Due">
              <Input
                type="date"
                value={dueDate}
                onChange={(e) => setDueDate(e.target.value)}
              />
            </Field>
            {/**
             * Whatever this business decided it keeps on a bill.
             *
             * Rendered from the definitions rather than hard-coded, so a field
             * added in the settings appears here without a release.
             */}
            {(dimensions.data?.dimensions ?? []).some(
              (d) => d.kind === "class",
            ) ? (
              <Field label="For">
                <Select
                  value={classId}
                  onChange={(e) => setClassId(e.target.value)}
                >
                  <option value="">the business as a whole</option>
                  {(dimensions.data?.dimensions ?? [])
                    .filter((d) => d.kind === "class")
                    .map((d) => (
                      <option key={d.id} value={d.id}>
                        {d.name}
                      </option>
                    ))}
                </Select>
              </Field>
            ) : null}
            {/*
            The other dimension, which the paragraph above claimed was already
            rendered from the definitions and was not: a business could define
            its sites, shops or vans in the settings and never put a cost
            against one, so every location report came back empty.
          */}
            {(dimensions.data?.dimensions ?? []).some(
              (d) => d.kind === "location",
            ) ? (
              <Field label="Where">
                <Select
                  value={locationId}
                  onChange={(e) => setLocationId(e.target.value)}
                >
                  <option value="">everywhere</option>
                  {(dimensions.data?.dimensions ?? [])
                    .filter((d) => d.kind === "location")
                    .map((d) => (
                      <option key={d.id} value={d.id}>
                        {d.name}
                      </option>
                    ))}
                </Select>
              </Field>
            ) : null}
            <CustomFields
              fields={(customFields.data?.customFields ?? []).filter(
                (field) => field.appliesTo === "bill",
              )}
              values={custom}
              onChange={setCustom}
            />
            <div className="flex items-end">
              <Button
                aria-label="Add the bill"
                needs={{ bookkeeping: ["create"] }}
                onClick={() => add.mutate()}
                disabled={
                  add.isPending ||
                  !amount ||
                  money.problem(amount) !== undefined
                }
              >
                Add
              </Button>
            </div>
          </div>
        </Writable>
        <p className="mt-2 text-xs" style={muted}>
          A bill is a draft until you approve it. Nothing reaches the books
          before that, so a mistyped draft costs nothing to throw away.
        </p>
        {add.error ? <ErrorNote error={add.error} /> : null}
      </Card>

      {/*
       * What the list can be asked.
       *
       * A business looking for a bill has the supplier's own paper in front
       * of it, so search reads its `reference` and the note; the rest is the
       * same rail every other list screen has had for months.
       */}
      <Toolbar>
        <Input
          value={state.q}
          onChange={(e) => state.setQ(e.target.value)}
          placeholder="Search reference or note"
          aria-label="Search bills"
          className="w-56"
        />
        <Select
          aria-label="Filter by status"
          className="w-36"
          value={state.filters.status ?? ""}
          onChange={(e) =>
            state.setFilter({ status: e.target.value || undefined })
          }
        >
          <option value="">Any status</option>
          {["draft", "open", "partial", "paid", "void"].map((value) => (
            <option key={value} value={value}>
              {value}
            </option>
          ))}
        </Select>
        <Select
          aria-label="Filter by supplier"
          className="w-48"
          value={state.filters.vendorId ?? ""}
          onChange={(e) =>
            state.setFilter({ vendorId: e.target.value || undefined })
          }
        >
          <option value="">Any supplier</option>
          {(vendors.data?.vendors ?? []).map((vendor) => (
            <option key={vendor.id} value={vendor.id}>
              {vendor.name}
            </option>
          ))}
        </Select>
        <SortMenu
          state={state}
          fields={[
            { field: "billDate", label: "Bill date", order: "desc" },
            { field: "dueDate", label: "Due date", order: "asc" },
            { field: "number", label: "Reference", order: "asc" },
            { field: "totalCents", label: "Total", order: "desc" },
            { field: "status", label: "Status", order: "asc" },
          ]}
        />
        <SavedViews
          resource="bills"
          state={state}
          defaults={{ sort: "billDate", order: "desc" }}
        />
        <ColumnsMenu state={columns} />
        {/* Only the Pay buttons read it, and they ask
            `bookkeeping:["create"]`; a reader had a choice that fed nothing. */}
        <Select
          aria-label="Pay bills from"
          needs={{ bookkeeping: ["create"] }}
          className="w-48"
          value={paidFrom}
          onChange={(e) => setPaidFrom(e.target.value)}
        >
          <option value="">Pay from the bank</option>
          {payingAccounts.map((a) => (
            <option key={a.id} value={a.id}>
              Pay from {a.code} {a.name}
            </option>
          ))}
        </Select>
        <span className="ml-auto text-sm" style={muted}>
          {bills.data?.total ?? 0} bills
        </span>
      </Toolbar>

      {bills.isLoading ? <Loading /> : null}
      {bills.error ? <ErrorNote error={bills.error} /> : null}
      {bills.data && bills.data.bills.length === 0 ? (
        state.hasFilters || state.q ? (
          <Empty title="Nothing matches that">
            Clear the search, or the filters beside it, to see every bill again.
          </Empty>
        ) : (
          <Empty title="No bills yet">
            What your suppliers ask you for goes here, and into Accounts Payable
            once you approve it.
          </Empty>
        )
      ) : null}
      {bills.data && bills.data.bills.length > 0 ? (
        <Table
          headers={[
            ...(columns.shown("billDate") ? ["Date"] : []),
            "Supplier",
            ...(columns.shown("number") ? ["Reference"] : []),
            ...(columns.shown("status") ? ["Status"] : []),
            { label: "Total", money: true },
            ...(columns.shown("balanceDue")
              ? [{ label: "Owing", money: true }]
              : []),
            ...(columns.shown("receipt") ? ["Receipt"] : []),
            "",
          ]}
        >
          {bills.data.bills.map((bill) => (
            <Row key={bill.id}>
              {columns.shown("billDate") ? (
                <td className="py-2">{formatDate(bill.billDate)}</td>
              ) : null}
              <td>
                {/*
                  A bill with no supplier on it still needs a name.

                  The cell shows the supplier, and `vendorName` answers with an
                  em dash when there is none — so the row that opens the bill
                  was a control called "—", which axe reports as named by a
                  picture and a voice user cannot ask for at all. The visible
                  text is unchanged; the name falls back to the bill itself.
                */}
                <button
                  type="button"
                  className="text-left link"
                  aria-label={`Open the bill ${
                    bill.number ? `${bill.number} ` : ""
                  }from ${
                    vendorName(bill.vendorId) === "—"
                      ? "a supplier nobody has named"
                      : vendorName(bill.vendorId)
                  }`}
                  onClick={() => setOpen(open === bill.id ? null : bill.id)}
                >
                  {vendorName(bill.vendorId)}
                </button>
              </td>
              {columns.shown("number") ? (
                <td style={muted}>{bill.number ?? "—"}</td>
              ) : null}
              {columns.shown("status") ? (
                <td>
                  <StatusBadge status={bill.status} />
                </td>
              ) : null}
              <td className="money">
                {formatMoney(bill.totalCents, bill.currency)}
              </td>
              {columns.shown("balanceDue") ? (
                <td className="money">
                  {formatMoney(bill.balanceDue, bill.currency)}
                </td>
              ) : null}
              {columns.shown("receipt") ? (
                <td>
                  <Receipt
                    id={bill.id}
                    has={Boolean(bill.receiptFileKey)}
                    onDone={refresh}
                  />
                </td>
              ) : null}
              <td className="space-x-2 text-xs">
                {bill.status === "draft" ? (
                  <MenuItem
                    needs={{ bookkeeping: ["update"] }}
                    className="link-muted"
                    onClick={() => approve.mutate(bill.id)}
                  >
                    Approve
                  </MenuItem>
                ) : null}
                {bill.balanceDue > 0 && bill.status !== "draft" ? (
                  <ConfirmButton
                    className="link-muted"
                    needs={{ bookkeeping: ["create"] }}
                    title={`Pay ${formatMoney(bill.balanceDue)} to ${vendorName(bill.vendorId)}?`}
                    message="This records the payment against the bill and posts it to the ledger. It does not move any money — do that from the bank, or from Payments if this business sends them from here."
                    confirmLabel="Record it as paid"
                    onConfirm={() =>
                      pay.mutate({ id: bill.id, amountCents: bill.balanceDue })
                    }
                  >
                    Pay in full
                  </ConfirmButton>
                ) : null}
                {schedules.data?.schedules.some(
                  (s) => s.templateBillId === bill.id,
                ) ? null : (
                  <ConfirmButton
                    className="link-muted"
                    needs={{ bookkeeping: ["create"] }}
                    title="Repeat this bill every month?"
                    message="A copy is drafted on the same day each month from now on, until the schedule is stopped. Nothing is sent and nothing is paid — each copy arrives as a draft bill."
                    confirmLabel="Repeat it monthly"
                    onConfirm={() =>
                      repeat.mutate({ id: bill.id, interval: "monthly" })
                    }
                  >
                    Repeat monthly
                  </ConfirmButton>
                )}
                {bill.status !== "void" && bill.paidCents === 0 ? (
                  <ConfirmButton
                    danger
                    className="link-muted"
                    needs={{ bookkeeping: ["delete"] }}
                    title="Void this bill?"
                    message="It stays in the books as a voided document, which is what an auditor expects, and stops counting toward what this business owes. There is no way back to an open bill."
                    confirmLabel="Void it"
                    onConfirm={() => voidBill.mutate(bill.id)}
                  >
                    Void
                  </ConfirmButton>
                ) : null}
              </td>
            </Row>
          ))}
        </Table>
      ) : null}
      {(bills.data?.total ?? 0) > PAGINATION_THRESHOLD ? (
        <Pagination state={state} total={bills.data?.total ?? 0} />
      ) : null}
      {open ? (
        <Card>
          <SectionHeading
            trailing={
              <button
                type="button"
                className="text-xs link-muted"
                onClick={() => setOpen(null)}
              >
                close
              </button>
            }
          >
            {bills.data?.bills.find((b) => b.id === open)?.number ??
              "This bill"}
          </SectionHeading>
          <BillDetail id={open} />
        </Card>
      ) : null}

      {schedules.data && schedules.data.schedules.length > 0 ? (
        <Card>
          <SectionHeading>Bills that repeat</SectionHeading>
          <Table headers={["What", "How often", "Next", "Raised so far", ""]}>
            {schedules.data.schedules.map((s) => (
              <Row key={s.id}>
                <td className="py-2">{s.name ?? "Repeating bill"}</td>
                <td style={muted}>
                  {s.intervalCount > 1
                    ? `every ${s.intervalCount} ${s.interval}`
                    : s.interval}
                </td>
                <td>
                  {s.active ? formatDate(s.nextRunAt) : "stopped"}
                  {s.held ? (
                    <div className="text-xs" style={muted}>
                      Held: {s.held}
                    </div>
                  ) : null}
                </td>
                <td style={muted}>{s.generatedCount}</td>
                <td>
                  <MenuItem
                    needs={{ bookkeeping: ["update"] }}
                    className="text-xs link-muted"
                    onClick={() => stop.mutate({ id: s.id, active: !s.active })}
                  >
                    {s.active ? "Stop" : "Start again"}
                  </MenuItem>
                </td>
              </Row>
            ))}
          </Table>
          <p className="mt-2 text-xs" style={muted}>
            Each run copies the bill it points at into a new draft. Nothing is
            approved for you — a bill is somebody else's claim, and the figure
            is often not last month's.
          </p>
          {stop.error ? <ErrorNote error={stop.error} /> : null}
        </Card>
      ) : null}

      {approve.error ? <ErrorNote error={approve.error} /> : null}
      {pay.error ? <ErrorNote error={pay.error} /> : null}
      {repeat.error ? <ErrorNote error={repeat.error} /> : null}
      {voidBill.error ? <ErrorNote error={voidBill.error} /> : null}
    </Page>
  );
}

type BankTransaction = {
  id: string;
  date: string;
  description: string | null;
  amountCents: number;
  matchedEntryId: string | null;
  pending: boolean;
  /** Which account it left, where the statement or the feed said so. */
  bankAccountId: string | null;
  /** Posted by a rule or a categorisation, so this screen may undo it. */
  undoable: boolean;
  /**
   * Which statement it arrived on, and when.
   *
   * `importId` said of itself that the screen already worked in terms of an
   * import, and nothing read it — so two identical lines from a statement
   * imported twice had nothing to tell them apart. Null on a line older than
   * the import table, which reads as "we cannot say" rather than as a file with
   * no name.
   */
  importedFrom: string | null;
  importedAt: string | null;
};

type BankRule = {
  id: string;
  name: string;
  matchType: string;
  matchText: string;
  direction: string;
  minCents: number | null;
  maxCents: number | null;
  accountId: string;
  priority: number;
  enabled: boolean;
  timesApplied: number;
  lastAppliedAt: string | null;
};

type Suggestion = {
  bankTransactionId: string;
  amountCents: number;
  date: string;
  candidates: {
    /** `recorded`: a payment the books already have, of which this line is the bank's record. */
    kind: "invoice" | "bill" | "recorded" | "payout";
    id: string;
    number: string | null;
    balanceDue: number;
  }[];
};

/**
 * The bank, and making it agree with the books.
 *
 * Every match is confirmed by a person. A wrong automatic match is a wrong
 * ledger, and a wrong ledger found six months later costs far more than the
 * typing it saved.
 */
/** What a provider can do, as it describes itself. */
type BankProviderInfo = {
  id: string;
  name: string;
  countries: string[];
  payments: boolean;
  rails: string[];
  recurringPayments: boolean;
  onboarding: string;
  /** Whether this screen can open its connection flow at all. */
  hostedConnection: boolean;
  connected: boolean;
  clientId: string | null;
  testMode: boolean;
  verifiedAt: string | null;
};

type BankConnection = {
  id: string;
  provider: string;
  institutionName: string | null;
  testMode: boolean;
  lastSyncedAt: string | null;
  lastError: string | null;
};

/**
 * Connecting a bank, for somebody who has never heard of a bank aggregator.
 *
 * The hard part of this feature is not the API. It is that a business owner
 * who wants their statement to appear has to understand that a third company
 * sits between them and their bank, choose which one, sign up for it, and
 * paste two strings — none of which they came here to do.
 *
 * So the screen answers, in this order: what this is for, which of the two to
 * pick and why, what each cannot do, and only then asks for anything. What a
 * provider cannot do comes from the provider itself, so the page and the code
 * cannot drift apart and quietly offer somebody a payment their choice will
 * refuse.
 */
function BankFeeds() {
  const qc = useQueryClient();
  const [opening, setOpening] = useState<string | null>(null);

  const providers = useQuery({
    queryKey: ["bank-providers"],
    queryFn: () =>
      api<{ mayConnect: boolean; providers: BankProviderInfo[] }>(
        "/api/bank-feeds/providers",
      ),
  });
  const connections = useQuery({
    queryKey: ["bank-feeds"],
    queryFn: () => api<{ connections: BankConnection[] }>("/api/bank-feeds"),
  });

  const refresh = () => {
    qc.invalidateQueries({ queryKey: ["bank-feeds"] });
    qc.invalidateQueries({ queryKey: ["bank-providers"] });
    // A sync writes bank transactions, which is what the rest of this screen
    // is about.
    qc.invalidateQueries({ queryKey: ["bank-transactions"] });
  };

  /**
   * Coming back from the provider's own page.
   *
   * The address carries the token the session started with and nothing else —
   * no public token, because the browser was never given one. The instance
   * asks the provider what happened.
   */
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const startToken = params.get("bank_start");
    const provider = params.get("bank_provider");
    if (!startToken || !provider) return;

    // Taken out of the address before anything else, so a refresh does not
    // try to finish the same session twice.
    window.history.replaceState({}, "", window.location.pathname);

    api("/api/bank-feeds/connect/finish", {
      method: "POST",
      body: JSON.stringify({ provider, startToken }),
    })
      .then(() => qc.invalidateQueries())
      .catch(() => qc.invalidateQueries());
    // Once, on the way back from the provider. `refresh` is rebuilt every
    // render and listing it here would finish the same session repeatedly;
    // the query client is stable, so it is the one thing this depends on.
  }, [qc]);

  const connect = useMutation({
    mutationFn: async (provider: string) => {
      const start = await api<{ token: string; url?: string }>(
        "/api/bank-feeds/connect/start",
        { method: "POST", body: JSON.stringify({ provider }) },
      );
      if (!start.url) {
        const said =
          "That provider needs its own window, which this screen cannot open yet.";
        throw Object.assign(new Error(said), { serverMessage: said });
      }
      /*
        Their page, in this tab.

        Where the person comes back to is decided by the instance when the
        session is created, so the token can be handed back without ever
        being in a link somebody might share.
      */
      const back = new URL(window.location.href);
      back.searchParams.set("bank_start", start.token);
      back.searchParams.set("bank_provider", provider);
      window.sessionStorage.setItem("bank_return", back.toString());
      window.location.href = start.url;
    },
  });

  const syncNow = useMutation({
    mutationFn: (id: string) =>
      api(`/api/bank-feeds/${id}/sync`, { method: "POST" }),
    onSuccess: refresh,
  });

  const disconnect = useMutation({
    mutationFn: (id: string) =>
      api(`/api/bank-feeds/${id}`, { method: "DELETE" }),
    onSuccess: refresh,
  });

  const found = providers.data?.providers ?? [];
  const live = connections.data?.connections ?? [];
  const anyCredentials = found.some((p) => p.connected);
  /**
   * Whether this person may link a bank at all.
   *
   * The server decides, because the server is where the rule is. A bookkeeper
   * sees the connections and can fetch a statement — that is the job — and is
   * not offered a button that would answer 403.
   */
  const mayConnect = providers.data?.mayConnect ?? false;

  return (
    <Card>
      <SectionHeading>Your bank, brought in automatically</SectionHeading>
      <p className="mb-3 text-sm" style={muted}>
        Instead of downloading a statement and uploading it here, your bank can
        send its transactions in on its own. Banks do not do that directly — one
        of the two companies below sits in between, and you sign up with
        whichever suits you. Sentrello never sees your bank login, and the
        connection belongs to you.
      </p>

      {live.length > 0 ? (
        <ul className="mb-4 flex flex-col gap-(--gap-toolbar)">
          {live.map((connection) => (
            <li
              key={connection.id}
              className="flex flex-wrap items-center justify-between gap-(--gap-toolbar) rounded border border-line p-3"
            >
              <div className="min-w-0">
                <p className="font-medium">
                  {connection.institutionName ?? "Your bank"}
                  {connection.testMode ? (
                    <span className="ml-2 text-xs" style={muted}>
                      test mode
                    </span>
                  ) : null}
                </p>
                {connection.lastError ? (
                  /*
                    A feed that has quietly stopped is worse than one that
                    never worked: the figures look right and are a month old.
                    The bank's own words, because they usually say what to do.
                  */
                  <p
                    className="text-sm"
                    style={{ color: "var(--text-warning)" }}
                  >
                    {connection.lastError}
                  </p>
                ) : (
                  <p className="text-xs" style={muted}>
                    {connection.lastSyncedAt
                      ? `Last brought in ${formatDate(connection.lastSyncedAt)}`
                      : // Not a failure: a bank spends a few seconds preparing
                        // its history, and a blank list with no explanation
                        // reads as something that did not work.
                        "Your bank is preparing its history — this can take a minute"}
                  </p>
                )}
              </div>
              <Toolbar>
                <Button
                  variant="secondary"
                  needs={{ bookkeeping: ["update"] }}
                  onClick={() => syncNow.mutate(connection.id)}
                  disabled={syncNow.isPending}
                >
                  {syncNow.isPending ? "Fetching…" : "Fetch now"}
                </Button>
                {/*
                  Asked because getting back is not a button: reconnecting
                  means the bank's own consent screens again, and on a shared
                  screen this sits one place along from "Fetch now".
                */}
                <ConfirmButton
                  variant="secondary"
                  danger
                  disabled={disconnect.isPending}
                  title={`Disconnect ${connection.institutionName ?? "your bank"}?`}
                  message="Everything already brought in stays, including anything you have reconciled against. Nothing new arrives after this, and connecting again means going through the bank's consent screens from the start."
                  confirmLabel="Disconnect"
                  needs={{ payments: ["connect"] }}
                  onConfirm={() => disconnect.mutate(connection.id)}
                >
                  Disconnect
                </ConfirmButton>
              </Toolbar>
            </li>
          ))}
        </ul>
      ) : null}

      {syncNow.error ? <ErrorNote error={syncNow.error} /> : null}
      {connect.error ? <ErrorNote error={connect.error} /> : null}
      {/*
        A refused disconnect is the one failure here that leaves the wrong
        thing running. The row stays in the list looking connected — which it
        is — and somebody who meant to cut a bank off walks away believing
        they have.
      */}
      {disconnect.error ? <ErrorNote error={disconnect.error} /> : null}

      {!mayConnect ? (
        <p className="text-sm" style={muted}>
          {live.length > 0
            ? "Connecting or disconnecting a bank is done by an administrator. You can fetch a statement whenever you need one."
            : "No bank is connected yet. An administrator can connect one — it is kept apart from the books on purpose, because it decides who can reach the account."}
        </p>
      ) : null}

      <div
        className={
          mayConnect ? "grid gap-(--gap-toolbar) sm:grid-cols-2" : "hidden"
        }
      >
        {found.map((provider) => (
          <div key={provider.id} className="rounded border border-line p-3">
            <p className="font-medium">{provider.name}</p>
            <ul
              className="mt-1 mb-2 flex flex-col gap-(--gap-tight) text-xs"
              style={muted}
            >
              <li>Banks in {provider.countries.join(", ")}</li>
              <li>
                {provider.payments
                  ? `Can pay suppliers by ${provider.rails.join(", ")}`
                  : "Reads your accounts only"}
              </li>
              <li>
                {provider.recurringPayments
                  ? "Can set up a payment that repeats"
                  : "Cannot set up a repeating payment"}
              </li>
            </ul>
            <p className="mb-2 text-xs" style={muted}>
              {provider.onboarding}
            </p>

            {provider.connected ? (
              <Toolbar>
                <span className="text-xs" style={muted}>
                  {provider.verifiedAt
                    ? "Details checked"
                    : "Details saved, not checked yet"}
                </span>
                {provider.hostedConnection ? (
                  <Button
                    needs={{ payments: ["connect"] }}
                    onClick={() => connect.mutate(provider.id)}
                    disabled={connect.isPending}
                  >
                    Connect a bank
                  </Button>
                ) : (
                  /* Said here rather than thrown after the click. This one
                     connects through a window we deliberately do not open —
                     loading somebody else's script into the books would give
                     it the run of every page. */
                  <span className="text-xs" style={muted}>
                    Its details are saved, and connecting a bank through it
                    needs a window Sentrello does not open. Use the other
                    provider for now.
                  </span>
                )}
                <button
                  type="button"
                  className="text-xs link-muted"
                  onClick={() =>
                    setOpening(opening === provider.id ? null : provider.id)
                  }
                >
                  Change details
                </button>
              </Toolbar>
            ) : (
              <Button
                variant="secondary"
                onClick={() => setOpening(provider.id)}
              >
                Set {provider.name} up
              </Button>
            )}

            {opening === provider.id ? (
              <ProviderDetails
                provider={provider}
                onDone={() => {
                  setOpening(null);
                  refresh();
                }}
              />
            ) : null}
          </div>
        ))}
      </div>

      {mayConnect && !anyCredentials ? (
        <p className="mt-3 text-xs" style={muted}>
          Pick the first. It works with banks in every country Sentrello
          supports, can pay a supplier every month on its own, and is the one
          that can connect a bank today. The second is cheaper and United States
          only, and its own window is not something this application opens yet —
          so its details can be saved and no bank connected.
        </p>
      ) : null}
    </Card>
  );
}

/** Pasting in the two strings a provider gives you, and proving they work. */
function ProviderDetails({
  provider,
  onDone,
}: {
  provider: BankProviderInfo;
  onDone: () => void;
}) {
  const [clientId, setClientId] = useState(provider.clientId ?? "");
  const [secret, setSecret] = useState("");
  const [testMode, setTestMode] = useState(provider.testMode);
  const [checked, setChecked] = useState<string | null>(null);

  const save = useMutation({
    mutationFn: () =>
      api(`/api/bank-feeds/providers/${provider.id}`, {
        method: "PUT",
        body: JSON.stringify({ clientId, secret, testMode }),
      }),
    onSuccess: () => {
      // Never held in the browser longer than the request needs it.
      setSecret("");
      setChecked(null);
    },
  });

  /**
   * Save, then check, then use — the same order as the payment settings.
   *
   * Somebody who mistypes a secret finds out here rather than when a bank
   * connection fails days later with a message about tokens.
   */
  const check = useMutation({
    mutationFn: () =>
      api<{ ok: boolean; error?: string }>(
        `/api/bank-feeds/providers/${provider.id}/test`,
        { method: "POST" },
      ),
    onSuccess: (result) => {
      setChecked(result.ok ? "These details work." : (result.error ?? "No."));
      if (result.ok) onDone();
    },
  });

  return (
    <div className="mt-3 flex flex-col gap-(--gap-toolbar) border-t pt-3">
      <Field label="Client ID" hint="From your account with them. Not secret.">
        <Input value={clientId} onChange={(e) => setClientId(e.target.value)} />
      </Field>
      <Field
        label="Secret"
        hint="Stored encrypted and never shown again, like a password."
      >
        <SecretInput
          value={secret}
          placeholder={provider.connected ? "•••••• (unchanged)" : ""}
          onChange={(e) => setSecret(e.target.value)}
        />
      </Field>
      <label className="flex items-center gap-(--gap-toolbar) text-sm">
        <input
          type="checkbox"
          checked={testMode}
          onChange={(e) => setTestMode(e.target.checked)}
        />
        These are test details, not my real bank
      </label>
      <Toolbar>
        <Button
          needs={{ payments: ["connect"] }}
          onClick={() => save.mutate()}
          disabled={save.isPending || !secret.trim()}
        >
          {save.isPending ? "Saving…" : "Save"}
        </Button>
        <Button
          variant="secondary"
          needs={{ payments: ["connect"] }}
          onClick={() => check.mutate()}
          disabled={check.isPending || !provider.connected}
        >
          {check.isPending ? "Checking…" : "Check they work"}
        </Button>
        {checked ? (
          <span className="text-sm" style={muted}>
            {checked}
          </span>
        ) : null}
      </Toolbar>
      {save.error ? <ErrorNote error={save.error} /> : null}
      {check.error ? <ErrorNote error={check.error} /> : null}
    </div>
  );
}

export function Banking() {
  const qc = useQueryClient();
  const [file, setFile] = useState<File | null>(null);
  const [importAccountId, setImportAccountId] = useState("");
  const [fromAccountId, setFrom] = useState("");
  const [toAccountId, setTo] = useState("");
  const [amount, setAmount] = useState("");
  const [markAccountId, setMarkAccountId] = useState("");
  const [bankName, setBankName] = useState("");
  const [accountNumber, setAccountNumber] = useState("");

  /**
   * The feed, a page at a time.
   *
   * A bank feed brings lines in every day whether anybody looks or not, so
   * this is the one list that grows without a person adding anything to it —
   * and it used to ask for every line the account had ever imported.
   */
  const feed = useListState({ sort: "date", order: "desc" });
  const feedQuery = listQueryString(feed, true);
  const rows = useQuery({
    queryKey: ["bank-transactions", feedQuery],
    queryFn: () =>
      api<{
        bankTransactions: BankTransaction[];
        unmatchedCount: number;
        total: number;
      }>(`/api/bank-transactions?${feedQuery}`),
    placeholderData: (previous) => previous,
  });
  const suggestions = useQuery({
    queryKey: ["bank-suggestions"],
    queryFn: () =>
      api<{ suggestions: Suggestion[]; olderLinesWaiting?: boolean }>(
        "/api/bank-transactions/suggestions",
      ),
  });
  const accounts = useQuery({
    queryKey: ["accounts"],
    queryFn: () => api<{ accounts: Account[] }>("/api/accounts"),
  });
  /**
   * Which accounts are actually bank accounts.
   *
   * Statements could be imported and transactions matched, and nothing could
   * say *which* accounts the business banks with — the route for it has
   * existed with nothing calling it. A business that had not seeded one was
   * reconciling against a list it could not add to.
   */
  const bankAccounts = useQuery({
    queryKey: ["bank-accounts"],
    queryFn: () => api<{ bankAccounts: Account[] }>("/api/bank-accounts"),
  });

  const markAsBank = useMutation({
    mutationFn: () =>
      api("/api/bank-accounts", {
        method: "POST",
        body: JSON.stringify({
          accountId: markAccountId,
          bankName: bankName || null,
          accountNumber,
        }),
      }),
    onSuccess: () => {
      setMarkAccountId("");
      setBankName("");
      setAccountNumber("");
      qc.invalidateQueries({ queryKey: ["bank-accounts"] });
      qc.invalidateQueries({ queryKey: ["accounts"] });
    },
  });

  const refresh = () => {
    qc.invalidateQueries({ queryKey: ["bank-transactions"] });
    qc.invalidateQueries({ queryKey: ["bank-suggestions"] });
    qc.invalidateQueries({ queryKey: ["journal"] });
    qc.invalidateQueries({ queryKey: ["balance-sheet"] });
  };

  const importCsv = useMutation({
    mutationFn: async () => {
      if (!file) {
        const said = "Choose a file first.";
        throw Object.assign(new Error(said), { serverMessage: said });
      }
      const account = importAccountId
        ? `&bankAccountId=${encodeURIComponent(importAccountId)}`
        : "";
      return api(
        `/api/bank-imports?filename=${encodeURIComponent(file.name)}${account}`,
        // The bytes as saved, for the server to decode: read as text here, a
        // statement saved as UTF-16 or Windows-1252 arrived already mangled.
        {
          method: "POST",
          body: await file.arrayBuffer(),
          headers: { "content-type": "text/csv" },
        },
      );
    },
    onSuccess: () => {
      setFile(null);
      refresh();
    },
  });

  const match = useMutation({
    mutationFn: (input: {
      id: string;
      kind: "invoice" | "bill" | "recorded" | "payout";
      refId: string;
    }) =>
      api(`/api/bank-transactions/${input.id}/match`, {
        method: "POST",
        body: JSON.stringify(
          input.kind === "payout"
            ? { payout: true }
            : input.kind === "recorded"
              ? { entryId: input.refId }
              : input.kind === "invoice"
                ? { invoiceId: input.refId }
                : { billId: input.refId },
        ),
      }),
    onSuccess: () => {
      refresh();
      qc.invalidateQueries({ queryKey: ["bills"] });
    },
  });

  const transfer = useMutation({
    mutationFn: () =>
      api("/api/transfers", {
        method: "POST",
        body: JSON.stringify({
          fromAccountId,
          toAccountId,
          amountCents: toCents(amount),
        }),
      }),
    onSuccess: () => {
      setAmount("");
      refresh();
    },
  });

  const assets = (accounts.data?.accounts ?? []).filter(
    (a) => a.type === "asset",
  );

  return (
    <Page>
      <BankFeeds />

      <BankRules onApplied={refresh} />

      <Reconcile onDone={refresh} />

      <Card>
        <SectionHeading>Import a statement</SectionHeading>
        {/* `POST /api/bank-imports` asks `bookkeeping:["create"]`; the file
            and the account were live for a reader who could not import. */}
        <Writable needs={{ bookkeeping: ["create"] }}>
          <Toolbar>
            {/* A file input with no label is announced as "button" and nothing
              else, so somebody using a screen reader cannot tell what it takes.
              Critical under WCAG 4.1.2. */}
            <input
              type="file"
              accept=".csv,text/csv"
              aria-label="The statement file to import, as CSV"
              // A file input is as wide as "Choose file" plus whatever the file
              // is called, and it does not shrink for anybody. On a 390px phone
              // this one was 412 and took the whole page sideways with it.
              className="max-w-full text-sm"
              onChange={(e) => setFile(e.target.files?.[0] ?? null)}
            />
            {/**
             * Which account the file is a statement of.
             *
             * Only asked when there is more than one to choose between: with a
             * single bank account there is nothing to say, and with two, a line
             * categorised without knowing which account it left is money taken
             * out of the wrong one.
             */}
            {(bankAccounts.data?.bankAccounts ?? []).length > 1 ? (
              <Field label="Statement for">
                <Select
                  value={importAccountId}
                  onChange={(e) => setImportAccountId(e.target.value)}
                >
                  <option value="">Choose</option>
                  {(bankAccounts.data?.bankAccounts ?? []).map((a) => (
                    <option key={a.id} value={a.id}>
                      {a.code} {a.name}
                    </option>
                  ))}
                </Select>
              </Field>
            ) : null}
            <Button
              needs={{ bookkeeping: ["create"] }}
              onClick={() => importCsv.mutate()}
              disabled={!file || importCsv.isPending}
            >
              Import
            </Button>
          </Toolbar>
        </Writable>
        <p className="mt-2 text-xs" style={muted}>
          Rows whose date or amount cannot be read are reported back rather than
          imported as nothing.
        </p>
        {importCsv.error ? <ErrorNote error={importCsv.error} /> : null}
      </Card>

      <Card>
        <SectionHeading>The accounts you bank with</SectionHeading>
        {/*
          Above "None yet", because that sentence is only true once the list
          has arrived. A fetch that failed has no accounts in it either, and
          being told a business banks with nobody is a statement about its
          money that this screen has no way of making — somebody marks the
          same asset account as a bank account a second time, or concludes
          the one they set up last week has gone.
        */}
        {bankAccounts.error ? (
          <div className="mb-3">
            <Warning>
              The accounts you bank with did not load. Try again in a moment.
            </Warning>
          </div>
        ) : (bankAccounts.data?.bankAccounts ?? []).length === 0 ? (
          <p className="mb-3 text-sm" style={muted}>
            None yet. Say which of your asset accounts is a bank account and
            imported statements can be reconciled against it.
          </p>
        ) : (
          <ul className="mb-3 flex flex-col gap-(--gap-tight) text-sm">
            {(bankAccounts.data?.bankAccounts ?? []).map((account) => (
              <li key={account.id}>
                {account.code} {account.name}
                {account.bankName ? (
                  <span style={muted}> · {account.bankName}</span>
                ) : null}
                {account.bankAccountLast4 ? (
                  <span style={muted}> ····{account.bankAccountLast4}</span>
                ) : null}
              </li>
            ))}
          </ul>
        )}
        {/* `POST /api/bank-accounts` asks `bookkeeping:["create"]`, and only
            the button did. */}
        <Writable needs={{ bookkeeping: ["create"] }}>
          <div className="grid gap-(--gap-toolbar) sm:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_minmax(0,8rem)_auto]">
            <Field label="Account">
              <Select
                value={markAccountId}
                onChange={(e) => setMarkAccountId(e.target.value)}
              >
                <option value="">Choose</option>
                {assets
                  .filter((a) => !a.isBank)
                  .map((a) => (
                    <option key={a.id} value={a.id}>
                      {a.code} {a.name}
                    </option>
                  ))}
              </Select>
            </Field>
            <Field label="Bank">
              <Input
                value={bankName}
                placeholder="Barclays"
                onChange={(e) => setBankName(e.target.value)}
              />
            </Field>
            <Field label="Account number" hint="Only the last four are kept.">
              <Input
                value={accountNumber}
                onChange={(e) => setAccountNumber(e.target.value)}
              />
            </Field>
            <div className="flex items-end">
              <Button
                needs={{ bookkeeping: ["create"] }}
                onClick={() => markAsBank.mutate()}
                disabled={!markAccountId || markAsBank.isPending}
              >
                {markAsBank.isPending ? "Saving…" : "It is a bank account"}
              </Button>
            </div>
          </div>
        </Writable>
        {markAsBank.error ? <ErrorNote error={markAsBank.error} /> : null}
      </Card>

      <Card>
        <SectionHeading>Move money between accounts</SectionHeading>
        {/* `POST /api/transfers` asks `bookkeeping:["create"]`, and only the
            button did. */}
        <Writable needs={{ bookkeeping: ["create"] }}>
          <div className="grid gap-(--gap-toolbar) sm:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_minmax(0,8rem)_auto]">
            <Field label="From">
              <Select
                value={fromAccountId}
                onChange={(e) => setFrom(e.target.value)}
              >
                <option value="">Choose</option>
                {assets.map((a) => (
                  <option key={a.id} value={a.id}>
                    {a.code} {a.name}
                  </option>
                ))}
              </Select>
            </Field>
            <Field label="To">
              <Select
                value={toAccountId}
                onChange={(e) => setTo(e.target.value)}
              >
                <option value="">Choose</option>
                {assets.map((a) => (
                  <option key={a.id} value={a.id}>
                    {a.code} {a.name}
                  </option>
                ))}
              </Select>
            </Field>
            <Field label="Amount">
              <Input
                figure="money"
                placeholder="0.00"
                value={amount}
                onChange={(e) => setAmount(e.target.value)}
              />
            </Field>
            <div className="flex items-end">
              <Button
                needs={{ bookkeeping: ["create"] }}
                onClick={() => transfer.mutate()}
                disabled={
                  transfer.isPending ||
                  !amount ||
                  money.problem(amount) !== undefined ||
                  !fromAccountId ||
                  !toAccountId
                }
              >
                Transfer
              </Button>
            </div>
          </div>
        </Writable>
        {transfer.error ? <ErrorNote error={transfer.error} /> : null}
      </Card>

      {suggestions.data && suggestions.data.suggestions.length > 0 ? (
        <Card>
          <SectionHeading>These look like they settle something</SectionHeading>
          {suggestions.data.olderLinesWaiting ? (
            <p className="text-sm" style={muted}>
              Looking at your newest 500 unmatched lines. Older ones get
              suggestions once these are cleared.
            </p>
          ) : null}
          {suggestions.data.suggestions.map((s) => (
            <div
              key={s.bankTransactionId}
              className="flex items-center justify-between border-b py-2 text-sm last:border-0"
            >
              <span>
                {formatDate(s.date)} &middot;{" "}
                <span className="money">{formatMoney(s.amountCents)}</span>
              </span>
              <span className="space-x-2">
                {s.candidates.map((candidate) => (
                  <MenuItem
                    key={candidate.id}
                    needs={{ bookkeeping: ["update"] }}
                    className="text-xs link-muted"
                    onClick={() =>
                      match.mutate({
                        id: s.bankTransactionId,
                        kind: candidate.kind,
                        refId: candidate.id,
                      })
                    }
                  >
                    {/* Already in the books: confirming marks this line as
                        its record and posts nothing again. */}
                    {candidate.kind === "recorded"
                      ? `Already recorded: ${candidate.number || "a payment"}`
                      : (candidate.number ?? candidate.id.slice(0, 8))}
                  </MenuItem>
                ))}
              </span>
            </div>
          ))}
          {match.error ? <ErrorNote error={match.error} /> : null}
        </Card>
      ) : null}

      {rows.isLoading ? <Loading /> : null}
      {rows.error ? <ErrorNote error={rows.error} /> : null}
      {/*
       * What the feed can be asked.
       *
       * Somebody arrives here with a statement in front of them looking for
       * one payment, or wanting to see only what is still unmatched — which
       * is the whole job of this screen.
       */}
      <Toolbar>
        <Input
          value={feed.q}
          onChange={(e) => feed.setQ(e.target.value)}
          placeholder="Search the statement"
          aria-label="Search bank lines"
          className="w-56"
        />
        <Select
          aria-label="Matched or waiting"
          className="w-44"
          value={feed.filters.state ?? ""}
          onChange={(e) =>
            feed.setFilter({ state: e.target.value || undefined })
          }
        >
          <option value="">Everything</option>
          <option value="unmatched">Still waiting</option>
          <option value="matched">Already posted</option>
        </Select>
        <SortMenu
          state={feed}
          fields={[
            { field: "date", label: "Date", order: "desc" },
            { field: "amountCents", label: "Amount", order: "desc" },
          ]}
        />
        {/*
         * Reconciling is the same two choices every morning — this account,
         * still waiting — and typing them again each time is the part people
         * give up on.
         */}
        <SavedViews
          resource="banking"
          state={feed}
          defaults={{ sort: "date", order: "desc" }}
        />
        <span className="ml-auto text-sm" style={muted}>
          {rows.data?.unmatchedCount ?? 0} waiting of {rows.data?.total ?? 0}
        </span>
      </Toolbar>

      {rows.data && rows.data.bankTransactions.length === 0 ? (
        <Empty
          title={
            feed.hasFilters || feed.q
              ? "Nothing matches that"
              : "No statement imported yet"
          }
        />
      ) : null}
      {rows.data && rows.data.bankTransactions.length > 0 ? (
        <Table
          headers={[
            "Date",
            "Detail",
            { label: "Amount", money: true },
            "Account",
          ]}
        >
          {rows.data.bankTransactions.map((row) => (
            <Row key={row.id}>
              <td className="py-2">{formatDate(row.date)}</td>
              <td>
                {row.description ?? "—"}
                {row.pending ? (
                  <span className="ml-2 text-xs" style={muted}>
                    the bank still calls this provisional
                  </span>
                ) : null}
                {/*
                  Where it came from, under the description rather than beside
                  it: it is the answer to "have I imported this twice", which is
                  a question somebody asks of a line that already looks wrong.
                */}
                {row.importedFrom ? (
                  <div className="text-xs" style={muted}>
                    {row.importedFrom}
                    {row.importedAt ? `, ${formatDate(row.importedAt)}` : ""}
                  </div>
                ) : null}
              </td>
              <td className="money">{formatMoney(row.amountCents)}</td>
              <td>
                <StatementLine
                  row={row}
                  accounts={accounts.data?.accounts ?? []}
                  onDone={refresh}
                />
              </td>
            </Row>
          ))}
        </Table>
      ) : null}
      {(rows.data?.total ?? 0) > PAGINATION_THRESHOLD ? (
        <Pagination state={feed} total={rows.data?.total ?? 0} />
      ) : null}
    </Page>
  );
}

/**
 * One statement line, given an account.
 *
 * The thing a bookkeeper does hundreds of times a month, so it is one picker
 * in the row rather than a screen to open: choose where it belongs and it is
 * in the books. A line already posted shows what it cost to undo instead —
 * offered only where this screen is allowed to undo it, because a line
 * reconciled against an invoice belongs to that invoice.
 */
function StatementLine({
  row,
  accounts,
  onDone,
}: {
  row: BankTransaction;
  accounts: Account[];
  onDone: () => void;
}) {
  const [accountId, setAccountId] = useState("");

  /**
   * Which bank account this line left, when the row does not say.
   *
   * A statement import and a live feed both record it, and a feed row whose
   * reference did not map to an account does not — and neither does anything
   * imported before a second bank account was opened. With one bank account
   * the route works it out; with two it refuses, in those words, and until
   * now there was no way to answer it. Every such line was stuck for good.
   */
  const banks = accounts.filter((a) => a.isBank);
  const mustSay = !row.bankAccountId && banks.length > 1;
  const [bankAccountId, setBankAccountId] = useState("");

  const categorise = useMutation({
    mutationFn: () =>
      api(`/api/bank-transactions/${row.id}/categorise`, {
        method: "POST",
        body: JSON.stringify({
          accountId,
          ...(mustSay ? { bankAccountId } : {}),
        }),
      }),
    onSuccess: onDone,
  });
  const undo = useMutation({
    mutationFn: () =>
      api(`/api/bank-transactions/${row.id}/uncategorise`, {
        method: "POST",
        body: JSON.stringify({}),
      }),
    onSuccess: onDone,
  });

  if (row.matchedEntryId) {
    return (
      <span
        className="flex items-center gap-(--gap-toolbar) text-sm"
        style={muted}
      >
        posted
        {row.undoable ? (
          <MenuItem
            needs={{ bookkeeping: ["update"] }}
            className="text-xs link-muted"
            disabled={undo.isPending}
            onClick={() => undo.mutate()}
          >
            {undo.isPending ? "undoing…" : "undo"}
          </MenuItem>
        ) : null}
        {undo.error ? <ErrorNote error={undo.error} /> : null}
      </span>
    );
  }

  return (
    <span className="flex items-center gap-(--gap-toolbar)">
      {/* Both pickers feed Post, which asks `bookkeeping:["update"]`; a
          Writable per row would print its sentence once a line. */}
      <Select
        value={accountId}
        needs={{ bookkeeping: ["update"] }}
        onChange={(e) => setAccountId(e.target.value)}
        // One of these per statement line, and the column heading is not a
        // label — every one of them was announced as "combo box" and nothing
        // else, on the screen where a bookkeeper works down a page of them.
        aria-label={`Where to put ${row.description ?? "this line"}`}
        // The bank side of the entry is the account the statement is of, so
        // offering it here would be both sides of one line.
      >
        <option value="">Put it in…</option>
        {accounts
          .filter((a) => !a.isBank)
          .map((a) => (
            <option key={a.id} value={a.id}>
              {a.code} {a.name}
            </option>
          ))}
      </Select>
      {mustSay ? (
        <Select
          value={bankAccountId}
          needs={{ bookkeeping: ["update"] }}
          aria-label="Which bank account it came out of"
          onChange={(e) => setBankAccountId(e.target.value)}
        >
          <option value="">out of…</option>
          {banks.map((a) => (
            <option key={a.id} value={a.id}>
              {a.code} {a.name}
            </option>
          ))}
        </Select>
      ) : null}
      {accountId && (!mustSay || bankAccountId) ? (
        <Button
          variant="secondary"
          disabled={categorise.isPending}
          needs={{ bookkeeping: ["update"] }}
          onClick={() => categorise.mutate()}
        >
          {categorise.isPending ? "Posting…" : "Post"}
        </Button>
      ) : null}
      {categorise.error ? <ErrorNote error={categorise.error} /> : null}
    </span>
  );
}

const MATCH_LABELS: Record<string, string> = {
  contains: "contains",
  starts: "starts with",
  equals: "is exactly",
};

/**
 * Rules, so nobody categorises the same coffee shop twice.
 *
 * The statement brings in the same words every month — the connection, the
 * fuel, the software — and typing the account against each one is the work
 * that makes people give up on their books. A rule says where those belong and
 * the next statement arrives already posted.
 *
 * It is the only thing in the product that writes to the ledger while nobody
 * is watching, so it is written in front of a count of what it will take. A
 * rule matching on "a" would otherwise be discovered by way of a hundred
 * journal entries.
 */
function BankRules({ onApplied }: { onApplied: () => void }) {
  const qc = useQueryClient();
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState({
    name: "",
    matchType: "contains",
    matchText: "",
    direction: "any",
    accountId: "",
  });

  const rules = useQuery({
    queryKey: ["bank-rules"],
    queryFn: () => api<{ rules: BankRule[] }>("/api/bank-rules"),
  });
  const accounts = useQuery({
    queryKey: ["accounts"],
    queryFn: () => api<{ accounts: Account[] }>("/api/accounts"),
  });

  /**
   * What it would take, asked as it is typed.
   *
   * Of the rule in the form rather than the rule as saved, which is the whole
   * point: the answer has to arrive before the decision does.
   */
  const preview = useQuery({
    queryKey: ["bank-rule-preview", draft],
    enabled:
      open && draft.matchText.trim().length > 0 && Boolean(draft.accountId),
    queryFn: () =>
      api<{
        matched: number;
        wouldPost: number;
        examples: {
          id: string;
          date: string;
          description: string | null;
          amountCents: number;
          reconciled: boolean;
        }[];
      }>("/api/bank-rules/preview", {
        method: "POST",
        body: JSON.stringify({ ...draft, name: draft.name || "Preview" }),
      }),
  });

  const refresh = () => {
    qc.invalidateQueries({ queryKey: ["bank-rules"] });
    onApplied();
  };

  const save = useMutation({
    mutationFn: () =>
      api("/api/bank-rules", { method: "POST", body: JSON.stringify(draft) }),
    onSuccess: () => {
      setDraft({
        name: "",
        matchType: "contains",
        matchText: "",
        direction: "any",
        accountId: "",
      });
      setOpen(false);
      refresh();
    },
  });
  const remove = useMutation({
    mutationFn: (id: string) =>
      api(`/api/bank-rules/${id}`, { method: "DELETE" }),
    onSuccess: refresh,
  });
  /**
   * Off, rather than gone.
   *
   * A rule that is wrong for a month — a supplier changed, a subscription
   * paused — is turned off and back on. Deleting it loses the count of what it
   * has already done, which is the only record of how much of the business's
   * bookkeeping it was doing.
   */
  const toggle = useMutation({
    mutationFn: (rule: BankRule) =>
      api(`/api/bank-rules/${rule.id}`, {
        method: "PUT",
        body: JSON.stringify({ ...rule, enabled: !rule.enabled }),
      }),
    onSuccess: refresh,
  });
  const runNow = useMutation({
    mutationFn: () =>
      api<{
        applied: number;
        skipped: number;
        held?: { ruleId: string; name: string; reason: string }[];
      }>("/api/bank-rules/apply", {
        method: "POST",
      }),
    onSuccess: refresh,
  });

  const named = (id: string) => {
    const account = (accounts.data?.accounts ?? []).find((a) => a.id === id);
    return account ? `${account.code} ${account.name}` : "an account";
  };

  return (
    <Card>
      <SectionHeading
        trailing={
          <Toolbar>
            <Button
              variant="secondary"
              disabled={runNow.isPending}
              needs={{ bookkeeping: ["update"] }}
              onClick={() => runNow.mutate()}
            >
              {runNow.isPending ? "Running…" : "Run them now"}
            </Button>
            {/* `POST /api/bank-rules` asks for `bookkeeping:["create"]`. */}
            <Button
              variant="secondary"
              needs={{ bookkeeping: ["create"] }}
              onClick={() => setOpen(!open)}
            >
              {open ? "Cancel" : "New rule"}
            </Button>
          </Toolbar>
        }
      >
        Rules
      </SectionHeading>

      {runNow.data ? (
        <p className="mb-2 text-sm" style={muted}>
          {runNow.data.applied} posted
          {runNow.data.skipped > 0
            ? `, ${runNow.data.skipped} left alone — say which bank account those came out of, or the period is closed`
            : ""}
          .
        </p>
      ) : null}
      {runNow.data?.held?.length ? (
        <ul className="mb-2 text-sm" style={muted}>
          {runNow.data.held.map((rule) => (
            <li key={rule.ruleId}>
              {rule.name} posted nothing: {rule.reason}
            </li>
          ))}
        </ul>
      ) : null}

      {open ? (
        <div className="mb-3 flex flex-col gap-(--gap-toolbar) border-b pb-3">
          <Toolbar>
            <Field label="Name">
              <Input
                value={draft.name}
                placeholder="Fuel"
                onChange={(e) => setDraft({ ...draft, name: e.target.value })}
              />
            </Field>
            <Field label="When the line">
              <Select
                value={draft.matchType}
                onChange={(e) =>
                  setDraft({ ...draft, matchType: e.target.value })
                }
              >
                {Object.entries(MATCH_LABELS).map(([value, label]) => (
                  <option key={value} value={value}>
                    {label}
                  </option>
                ))}
              </Select>
            </Field>
            <Field label="These words">
              <Input
                value={draft.matchText}
                placeholder="ACME FUEL"
                onChange={(e) =>
                  setDraft({ ...draft, matchText: e.target.value })
                }
              />
            </Field>
            <Field label="And the money">
              <Select
                value={draft.direction}
                onChange={(e) =>
                  setDraft({ ...draft, direction: e.target.value })
                }
              >
                <option value="any">either way</option>
                <option value="out">went out</option>
                <option value="in">came in</option>
              </Select>
            </Field>
            <Field label="Put it in">
              <Select
                value={draft.accountId}
                onChange={(e) =>
                  setDraft({ ...draft, accountId: e.target.value })
                }
              >
                <option value="">Choose</option>
                {(accounts.data?.accounts ?? [])
                  .filter((a) => !a.isBank)
                  .map((a) => (
                    <option key={a.id} value={a.id}>
                      {a.code} {a.name}
                    </option>
                  ))}
              </Select>
            </Field>
          </Toolbar>

          {/*
            A count is not a check. "12 lines say this" reads as agreement
            whichever twelve they are, and a rule matching the wrong twelve
            posts them before anybody looks. The route has returned the first
            ten since it was written; they belong here, where the decision is.
          */}
          {preview.data && preview.data.examples.length > 0 ? (
            <ul className="flex flex-col gap-(--gap-tight) text-sm">
              {preview.data.examples.map((line) => (
                <li key={line.id} className="flex justify-between gap-4">
                  <span className="truncate">
                    <span style={muted}>{formatDate(line.date)}</span>{" "}
                    {line.description ?? "no description"}
                  </span>
                  <span className="shrink-0 tabular-nums">
                    {formatMoney(line.amountCents)}
                    {line.reconciled ? (
                      <span style={muted}> · already posted</span>
                    ) : null}
                  </span>
                </li>
              ))}
              {preview.data.matched > preview.data.examples.length ? (
                <li style={muted}>
                  and {preview.data.matched - preview.data.examples.length}{" "}
                  more.
                </li>
              ) : null}
            </ul>
          ) : null}

          <div className="flex flex-wrap items-center justify-between gap-(--gap-toolbar)">
            <span style={muted}>
              {preview.data
                ? `${preview.data.matched} lines on your statements say this — ${preview.data.wouldPost} of them would be posted now.`
                : "Say what the line has to contain and where it goes."}
            </span>
            <Button
              disabled={
                save.isPending ||
                !draft.name.trim() ||
                !draft.matchText.trim() ||
                !draft.accountId
              }
              needs={{ bookkeeping: ["create"] }}
              onClick={() => save.mutate()}
            >
              {save.isPending ? "Saving…" : "Save the rule"}
            </Button>
          </div>
          {save.error ? <ErrorNote error={save.error} /> : null}
        </div>
      ) : null}

      {(rules.data?.rules ?? []).length === 0 ? (
        <p className="text-sm" style={muted}>
          None yet. A rule reads the words your bank sends and puts the line
          straight into an account, so next month's statement arrives posted.
        </p>
      ) : (
        <ul className="flex flex-col gap-(--gap-tight) text-sm">
          {(rules.data?.rules ?? []).map((rule) => (
            <li key={rule.id} className="flex items-center justify-between">
              <span>
                <span className="font-medium">{rule.name}</span>{" "}
                <span style={muted}>
                  {MATCH_LABELS[rule.matchType] ?? rule.matchType} “
                  {rule.matchText}”
                  {rule.direction === "out"
                    ? ", going out"
                    : rule.direction === "in"
                      ? ", coming in"
                      : ""}{" "}
                  → {named(rule.accountId)}
                  {rule.timesApplied > 0
                    ? ` · used ${rule.timesApplied} times${
                        rule.lastAppliedAt
                          ? `, last ${formatDate(rule.lastAppliedAt)}`
                          : ""
                      }`
                    : ""}
                  {rule.enabled ? "" : " · off"}
                </span>
              </span>
              <span className="flex gap-(--gap-toolbar)">
                <MenuItem
                  needs={{ bookkeeping: ["update"] }}
                  className="text-xs link-muted"
                  disabled={toggle.isPending}
                  onClick={() => toggle.mutate(rule)}
                >
                  {rule.enabled ? "turn off" : "turn on"}
                </MenuItem>
                {/*
                  The question is worth asking for the sentence inside it:
                  what a rule already filed stays filed, and somebody deleting
                  one is usually afraid it does not.
                */}
                <ConfirmButton
                  danger
                  disabled={remove.isPending}
                  title={`Delete the ${rule.name} rule?`}
                  message="What it has already filed stays where it is. This only stops it claiming anything new — and nothing else keeps the words it matches on, so putting it back means writing it again."
                  confirmLabel="Delete the rule"
                  needs={{ bookkeeping: ["delete"] }}
                  onConfirm={() => remove.mutate(rule.id)}
                >
                  delete
                </ConfirmButton>
              </span>
            </li>
          ))}
        </ul>
      )}
      {rules.error ? <ErrorNote error={rules.error} /> : null}
      {remove.error ? <ErrorNote error={remove.error} /> : null}
      {toggle.error ? <ErrorNote error={toggle.error} /> : null}
      {runNow.error ? <ErrorNote error={runNow.error} /> : null}
    </Card>
  );
}

type Reconciliation = {
  id: string;
  accountId: string;
  statementDate: string;
  statementBalanceCents: number;
  openingBalanceCents: number;
  completedAt: string | null;
  /** Who signed it off. Null while it is still on the go. */
  completedByName: string | null;
};

type ReconcileLine = {
  id: string;
  date: string;
  description: string | null;
  amountCents: number;
  cleared: boolean;
  posted: boolean;
  /** Still provisional at the bank, which refuses a tick until it posts. */
  pending: boolean;
};

/**
 * The month the bank and the books agreed, and somebody said so.
 *
 * Matching a line against an invoice says the money has been recorded; it does
 * not say the account is right. A payment that never arrived, a fee nobody
 * recorded, a transaction entered twice — the only thing that catches all
 * three is adding up what the bank says, adding up what the books say, and
 * refusing a difference.
 *
 * So this screen has one number on it that matters, and it will not let
 * anybody past while it is not zero.
 */
function Reconcile({ onDone }: { onDone: () => void }) {
  const qc = useQueryClient();
  const [openId, setOpenId] = useState<string | null>(null);
  const [draft, setDraft] = useState({
    accountId: "",
    statementDate: "",
    balance: "",
  });

  const list = useQuery({
    queryKey: ["reconciliations"],
    queryFn: () =>
      api<{ reconciliations: Reconciliation[] }>("/api/reconciliations"),
  });
  /*
   * No error branch below, deliberately: this one only fills the "Account"
   * dropdown on the start form, and a picker with nothing in it claims
   * nothing about the books. The screen's own failure is already said once,
   * by the `list` note at the foot of the card.
   */
  const bankAccounts = useQuery({
    queryKey: ["bank-accounts"],
    queryFn: () => api<{ bankAccounts: Account[] }>("/api/bank-accounts"),
  });

  const current =
    openId ??
    (list.data?.reconciliations ?? []).find((r) => !r.completedAt)?.id ??
    null;

  const progress = useQuery({
    queryKey: ["reconciliation", current],
    enabled: Boolean(current),
    queryFn: () =>
      api<{
        reconciliation: Reconciliation;
        lines: ReconcileLine[];
        clearedCents: number;
        differenceCents: number;
      }>(`/api/reconciliations/${current}`),
  });

  const refresh = () => {
    qc.invalidateQueries({ queryKey: ["reconciliations"] });
    qc.invalidateQueries({ queryKey: ["reconciliation"] });
    onDone();
  };

  const begin = useMutation({
    mutationFn: () =>
      api<{ reconciliation: Reconciliation }>("/api/reconciliations", {
        method: "POST",
        body: JSON.stringify({
          accountId: draft.accountId,
          statementDate: draft.statementDate
            ? new Date(draft.statementDate).toISOString()
            : "",
          statementBalanceCents: toCents(draft.balance),
        }),
      }),
    onSuccess: (made) => {
      setOpenId(made.reconciliation.id);
      setDraft({ accountId: "", statementDate: "", balance: "" });
      refresh();
    },
  });

  const toggle = useMutation({
    mutationFn: (line: ReconcileLine) =>
      api(`/api/reconciliations/${current}/lines/${line.id}`, {
        method: "POST",
        body: JSON.stringify({ cleared: !line.cleared }),
      }),
    onSuccess: refresh,
  });

  const finish = useMutation({
    mutationFn: () =>
      api(`/api/reconciliations/${current}/finish`, { method: "POST" }),
    onSuccess: () => {
      setOpenId(null);
      refresh();
    },
  });

  const abandon = useMutation({
    mutationFn: () =>
      api(`/api/reconciliations/${current}`, { method: "DELETE" }),
    onSuccess: () => {
      setOpenId(null);
      refresh();
    },
  });

  const state = progress.data;
  const difference = state?.differenceCents ?? 0;

  return (
    <Card className="flex flex-col gap-(--gap-toolbar)">
      <SectionHeading>Reconcile against a statement</SectionHeading>

      {state && !state.reconciliation.completedAt ? (
        <>
          <p className="text-sm" style={muted}>
            Statement to {formatDate(state.reconciliation.statementDate)},
            closing at{" "}
            <span className="money">
              {formatMoney(state.reconciliation.statementBalanceCents)}
            </span>
            , opening from{" "}
            <span className="money">
              {formatMoney(state.reconciliation.openingBalanceCents)}
            </span>
            . Tick everything the statement shows.
          </p>

          {state.lines.length === 0 ? (
            <p className="text-sm" style={muted}>
              Nothing on this account up to that date. Import the statement or
              connect the bank first.
            </p>
          ) : (
            <Table
              headers={[
                "",
                "Date",
                "Detail",
                { label: "Amount", money: true },
                "In the books",
              ]}
            >
              {state.lines.map((line) => (
                <Row key={line.id}>
                  <td className="py-2">
                    {/* A checkbox, so there is no prop to carry the
                        permission — it asks directly. Clearing a line is a
                        write to the reconciliation. */}
                    <input
                      type="checkbox"
                      checked={line.cleared}
                      aria-label={`Clear ${line.description ?? "line"}`}
                      disabled={
                        toggle.isPending ||
                        !may("bookkeeping", "update") ||
                        (line.pending && !line.cleared)
                      }
                      title={
                        !may("bookkeeping", "update")
                          ? REFUSED
                          : line.pending && !line.cleared
                            ? "Still pending at the bank. It can be ticked once the bank has posted it."
                            : undefined
                      }
                      onChange={() => toggle.mutate(line)}
                    />
                  </td>
                  <td>{formatDate(line.date)}</td>
                  <td>
                    {line.description ?? "—"}
                    {line.pending ? (
                      <span style={muted}> · pending at the bank</span>
                    ) : null}
                  </td>
                  <td className="money">{formatMoney(line.amountCents)}</td>
                  {/**
                   * A line the bank shows that the books have not recorded is
                   * the commonest reason a reconciliation will not come to
                   * zero, and saying so here saves somebody hunting for it.
                   */}
                  <td style={muted}>{line.posted ? "yes" : "not yet"}</td>
                </Row>
              ))}
            </Table>
          )}

          <div className="flex flex-wrap items-center justify-between gap-(--gap-toolbar)">
            <span style={muted}>
              {difference === 0
                ? "The bank and your books agree."
                : `Out by ${formatMoney(Math.abs(difference))} — something the statement shows is missing from your books, or something in your books is not on it.`}
            </span>
            <Toolbar>
              <Button
                variant="secondary"
                disabled={abandon.isPending}
                needs={{ bookkeeping: ["delete"] }}
                onClick={() => abandon.mutate()}
              >
                Abandon
              </Button>
              <Button
                disabled={difference !== 0 || finish.isPending}
                needs={{ bookkeeping: ["update"] }}
                onClick={() => finish.mutate()}
              >
                {finish.isPending ? "Finishing…" : "It agrees"}
              </Button>
            </Toolbar>
          </div>
          {finish.error ? <ErrorNote error={finish.error} /> : null}
          {toggle.error ? <ErrorNote error={toggle.error} /> : null}
          {abandon.error ? <ErrorNote error={abandon.error} /> : null}
        </>
      ) : (
        <>
          {/* `POST /api/reconciliations` asks `bookkeeping:["create"]`, and
              only Start did. */}
          <Writable needs={{ bookkeeping: ["create"] }}>
            <Toolbar>
              <Field label="Account">
                <Select
                  value={draft.accountId}
                  onChange={(e) =>
                    setDraft({ ...draft, accountId: e.target.value })
                  }
                >
                  <option value="">Choose</option>
                  {(bankAccounts.data?.bankAccounts ?? []).map((a) => (
                    <option key={a.id} value={a.id}>
                      {a.code} {a.name}
                    </option>
                  ))}
                </Select>
              </Field>
              <Field label="Statement closes">
                <Input
                  type="date"
                  value={draft.statementDate}
                  onChange={(e) =>
                    setDraft({ ...draft, statementDate: e.target.value })
                  }
                />
              </Field>
              <Field label="Closing balance" hint="As the statement prints it.">
                <Input
                  figure="money"
                  value={draft.balance}
                  onChange={(e) =>
                    setDraft({ ...draft, balance: e.target.value })
                  }
                />
              </Field>
              <Button
                disabled={
                  begin.isPending ||
                  !draft.accountId ||
                  !draft.statementDate ||
                  money.problem(draft.balance) !== undefined
                }
                needs={{ bookkeeping: ["create"] }}
                onClick={() => begin.mutate()}
              >
                Start
              </Button>
            </Toolbar>
          </Writable>
          {begin.error ? <ErrorNote error={begin.error} /> : null}
        </>
      )}

      {(list.data?.reconciliations ?? []).filter((r) => r.completedAt).length >
      0 ? (
        <ul className="flex flex-col gap-(--gap-tight) text-sm">
          {(list.data?.reconciliations ?? [])
            .filter((r) => r.completedAt)
            .slice(0, 6)
            .map((r) => (
              <li key={r.id} style={muted}>
                Agreed to {formatDate(r.statementDate)} at{" "}
                <span className="money">
                  {formatMoney(r.statementBalanceCents)}
                </span>
                {/* And by whom, which is the one fact a signed-off statement is
                    for: somebody asking why March was agreed at a figure that
                    cannot be right needs a person to ask. */}
                {r.completedByName ? ` · ${r.completedByName}` : ""}
              </li>
            ))}
        </ul>
      ) : null}
      {list.error ? <ErrorNote error={list.error} /> : null}
    </Card>
  );
}

type FixedAsset = {
  id: string;
  name: string;
  description: string | null;
  costCents: number;
  salvageCents: number;
  acquiredOn: string;
  method: string;
  lifeMonths: number;
  rateBp: number | null;
  assetAccountId: string;
  expenseAccountId: string;
  accumulatedAccountId: string;
  disposedOn: string | null;
  /** What it fetched, where it was sold rather than scrapped. */
  disposalProceedsCents: number | null;
  takenCents: number;
  bookValueCents: number;
  /** The last month the books have a slice for, as `YYYY-MM`. */
  depreciatedThroughMonth: string | null;
};

/**
 * The van, and the fact that it wears out.
 *
 * A business that buys a £30,000 van has not spent £30,000 this year: it has
 * swapped cash for something that will be worth nothing in six years. Putting
 * the whole cost through as an expense makes this year look terrible and the
 * next five look better than they were — so the cost sits here and a slice of
 * it becomes an expense every month, on its own.
 *
 * What each is worth now is read from the ledger rather than from the
 * schedule, because the accumulated account is exactly the one an accountant
 * adjusts, and after an adjustment the books are the truth and the schedule is
 * not.
 */
export function Assets() {
  const qc = useQueryClient();
  const [open, setOpen] = useState(false);
  const [disposing, setDisposing] = useState<FixedAsset | null>(null);
  const [disposed, setDisposed] = useState<string | null>(null);

  const assets = useQuery({
    queryKey: ["fixed-assets"],
    queryFn: () => api<{ assets: FixedAsset[] }>("/api/fixed-assets"),
  });
  const accounts = useQuery({
    queryKey: ["accounts"],
    queryFn: () => api<{ accounts: Account[] }>("/api/accounts"),
  });

  const refresh = () => {
    qc.invalidateQueries({ queryKey: ["fixed-assets"] });
    qc.invalidateQueries({ queryKey: ["journal"] });
    qc.invalidateQueries({ queryKey: ["balance-sheet"] });
    qc.invalidateQueries({ queryKey: ["profit-and-loss"] });
  };

  const catchUp = useMutation({
    mutationFn: () =>
      api<{ posted: number; skipped: number }>("/api/fixed-assets/depreciate", {
        method: "POST",
      }),
    onSuccess: refresh,
  });

  if (assets.isLoading) return <Loading />;
  if (assets.error) return <ErrorNote error={assets.error} />;
  const rows = assets.data?.assets ?? [];

  return (
    <Page>
      <div className="flex flex-wrap items-center justify-between gap-(--gap-toolbar)">
        <Toolbar>
          {/* `POST /api/fixed-assets` asks for `bookkeeping:["create"]`, and
              this asked for nothing — so somebody who may read the books was
              offered the form and refused at the save. */}
          <Button
            needs={{ bookkeeping: ["create"] }}
            onClick={() => setOpen(!open)}
          >
            {open ? "Cancel" : "Add an asset"}
          </Button>
          {/**
           * Depreciation posts itself on the first of every month. This is for
           * the business that started keeping its books in September for a van
           * it bought in January, and would otherwise be owed eight months it
           * has to work out by hand.
           */}
          <Button
            variant="secondary"
            disabled={catchUp.isPending}
            needs={{ bookkeeping: ["update"] }}
            onClick={() => catchUp.mutate()}
          >
            {catchUp.isPending ? "Posting…" : "Catch up on depreciation"}
          </Button>
        </Toolbar>
        {/*
          Said after the fact, and in the ledger's words. The panel that asked
          the question has gone by now, taking its estimate with it.
        */}
        {disposed ? <span style={muted}>{disposed}</span> : null}
        {catchUp.data ? (
          <span style={muted}>
            {catchUp.data.posted} months posted
            {catchUp.data.skipped > 0
              ? `, ${catchUp.data.skipped} left — the period is closed`
              : ""}
            .
          </span>
        ) : null}
      </div>
      {catchUp.error ? <ErrorNote error={catchUp.error} /> : null}

      {open ? (
        <NewAsset
          accounts={accounts.data?.accounts ?? []}
          onDone={() => {
            setOpen(false);
            refresh();
          }}
        />
      ) : null}

      {disposing ? (
        <DisposeAsset
          asset={disposing}
          accounts={accounts.data?.accounts ?? []}
          onDone={(posted) => {
            if (posted) {
              setDisposed(
                posted.gainCents > 0
                  ? `${disposing.name} is gone — a gain of ${formatMoney(posted.gainCents)} posted.`
                  : posted.lossCents > 0
                    ? `${disposing.name} is gone — a loss of ${formatMoney(posted.lossCents)} posted.`
                    : `${disposing.name} is gone — it went for exactly what the books said.`,
              );
            }
            setDisposing(null);
            refresh();
          }}
        />
      ) : null}

      {rows.length === 0 ? (
        <Empty title="Nothing on the books yet">
          A van, a laptop, a coffee machine — anything the business bought that
          it will still have next year.
        </Empty>
      ) : (
        <Table
          headers={[
            "Asset",
            "Bought",
            { label: "Cost", money: true },
            { label: "Taken so far", money: true },
            { label: "Worth now", money: true },
            "",
          ]}
        >
          {rows.map((row) => (
            <Row key={row.id}>
              <td className="py-2">
                {row.name}
                <span style={muted}>
                  {" "}
                  ·{" "}
                  {row.method === "reducing-balance"
                    ? `reducing balance, ${asPercent(row.rateBp ?? 0)} a year`
                    : `straight line over ${row.lifeMonths} months`}
                </span>
              </td>
              <td>{formatDate(row.acquiredOn)}</td>
              <td className="money">{formatMoney(row.costCents)}</td>
              <td className="money">
                {formatMoney(row.takenCents)}
                {/* How far through, which the register never said. "Taken so
                    far" with no month beside it cannot answer the question an
                    accountant opens this screen with — is it up to date? */}
                {row.depreciatedThroughMonth ? (
                  <span className="block text-xs" style={muted}>
                    to{" "}
                    {new Date(
                      `${row.depreciatedThroughMonth}-01T00:00:00Z`,
                    ).toLocaleDateString(undefined, {
                      month: "short",
                      year: "numeric",
                      timeZone: "UTC",
                    })}
                  </span>
                ) : null}
              </td>
              <td className="money">{formatMoney(row.bookValueCents)}</td>
              <td>
                {row.disposedOn ? (
                  <span style={muted}>
                    gone {formatDate(row.disposedOn)}
                    {/* And what it fetched. The figure was collected on the
                        disposal form, posted to the books, and then shown
                        nowhere — so the register could not tell a van sold for
                        four thousand from one taken to the tip. */}
                    {row.disposalProceedsCents ? (
                      <span className="block text-xs">
                        for {formatMoney(row.disposalProceedsCents)}
                      </span>
                    ) : null}
                  </span>
                ) : (
                  // Opens a form whose save asks `bookkeeping:["update"]`.
                  <MenuItem
                    needs={{ bookkeeping: ["update"] }}
                    className="text-xs link-muted"
                    onClick={() => setDisposing(row)}
                  >
                    sold or scrapped
                  </MenuItem>
                )}
              </td>
            </Row>
          ))}
        </Table>
      )}
    </Page>
  );
}

/**
 * Adding one, with the schedule shown before it is saved.
 *
 * "What does this do to my profit and loss" is the question somebody has while
 * they are typing, and it is answered from the same function that will post
 * it — a preview computed a second way is a preview that will eventually
 * disagree with the books.
 */
function NewAsset({
  accounts,
  onDone,
}: {
  accounts: Account[];
  onDone: () => void;
}) {
  const [draft, setDraft] = useState({
    name: "",
    cost: "",
    salvage: "",
    acquiredOn: "",
    method: "straight-line",
    lifeMonths: "60",
    ratePercent: "25",
    assetAccountId: "",
    expenseAccountId: "",
    accumulatedAccountId: "",
    paidFromAccountId: "",
  });

  // Read strictly, like the amounts: a rate to two decimals is basis points,
  // and a life is whole months.
  const rate = money.read(draft.ratePercent, "percent", 2);
  const life = money.read(draft.lifeMonths, "quantity", 0);
  const terms = {
    costCents: toCents(draft.cost),
    salvageCents: toCents(draft.salvage),
    acquiredOn: draft.acquiredOn
      ? new Date(draft.acquiredOn).toISOString()
      : "",
    method: draft.method,
    lifeMonths: "value" in life ? life.value : 0,
    // Basis points, the same as every other rate in the module.
    rateBp: "value" in rate ? rate.value : 0,
  };
  // The rate box is only on screen for a reducing balance, so only then can
  // what it holds stop a save.
  const unreadable =
    money.anyProblem(draft.cost, draft.salvage) ??
    money.problem(draft.lifeMonths, "quantity", 0) ??
    (draft.method === "reducing-balance"
      ? money.problem(draft.ratePercent, "percent", 2)
      : undefined);

  const schedule = useQuery({
    queryKey: ["asset-schedule", terms],
    enabled:
      terms.costCents > 0 && terms.lifeMonths > 0 && Boolean(terms.acquiredOn),
    queryFn: () =>
      api<{
        slices: { month: string; amountCents: number }[];
        totalCents: number;
      }>("/api/fixed-assets/schedule", {
        method: "POST",
        body: JSON.stringify(terms),
      }),
  });

  const save = useMutation({
    mutationFn: () =>
      api("/api/fixed-assets", {
        method: "POST",
        body: JSON.stringify({
          name: draft.name,
          ...terms,
          assetAccountId: draft.assetAccountId,
          expenseAccountId: draft.expenseAccountId,
          accumulatedAccountId: draft.accumulatedAccountId,
          ...(draft.paidFromAccountId
            ? { paidFromAccountId: draft.paidFromAccountId }
            : {}),
        }),
      }),
    onSuccess: onDone,
  });

  const picker = (
    label: string,
    key: keyof typeof draft,
    hint?: string,
    only?: (account: Account) => boolean,
  ) => (
    <Field label={label} hint={hint}>
      <Select
        value={draft[key]}
        onChange={(e) => setDraft({ ...draft, [key]: e.target.value })}
      >
        <option value="">Choose</option>
        {accounts.filter(only ?? (() => true)).map((a) => (
          <option key={a.id} value={a.id}>
            {a.code} {a.name}
          </option>
        ))}
      </Select>
    </Field>
  );

  const first = schedule.data?.slices[0]?.amountCents ?? 0;

  return (
    <Card className="flex flex-col gap-(--gap-toolbar)">
      <Toolbar>
        <Field label="What it is">
          <Input
            value={draft.name}
            placeholder="Transit van"
            onChange={(e) => setDraft({ ...draft, name: e.target.value })}
          />
        </Field>
        <Field label="What it cost">
          <Input
            figure="money"
            value={draft.cost}
            onChange={(e) => setDraft({ ...draft, cost: e.target.value })}
          />
        </Field>
        <Field
          label="Worth at the end"
          hint="Leave blank if it will be worth nothing."
        >
          <Input
            figure="money"
            value={draft.salvage}
            onChange={(e) => setDraft({ ...draft, salvage: e.target.value })}
          />
        </Field>
        <Field label="Bought on">
          <Input
            type="date"
            value={draft.acquiredOn}
            onChange={(e) => setDraft({ ...draft, acquiredOn: e.target.value })}
          />
        </Field>
        <Field label="How it wears out">
          <Select
            value={draft.method}
            onChange={(e) => setDraft({ ...draft, method: e.target.value })}
          >
            <option value="straight-line">the same every month</option>
            <option value="reducing-balance">
              faster at first (reducing balance)
            </option>
          </Select>
        </Field>
        {draft.method === "reducing-balance" ? (
          <Field label="Rate a year" hint="25 means 25%.">
            <Input
              figure="percent"
              figureDecimals={2}
              value={draft.ratePercent}
              onChange={(e) =>
                setDraft({ ...draft, ratePercent: e.target.value })
              }
            />
          </Field>
        ) : null}
        <Field label="How many months it lasts">
          <Input
            figure="quantity"
            figureDecimals={0}
            value={draft.lifeMonths}
            onChange={(e) => setDraft({ ...draft, lifeMonths: e.target.value })}
          />
        </Field>
      </Toolbar>

      <Toolbar>
        {picker(
          "The asset account",
          "assetAccountId",
          undefined,
          (a) => a.type === "asset",
        )}
        {picker(
          "Accumulated depreciation",
          "accumulatedAccountId",
          "A second asset account, which holds what has been taken.",
          (a) => a.type === "asset",
        )}
        {picker(
          "The expense",
          "expenseAccountId",
          undefined,
          (a) => a.type === "expense",
        )}
        {picker(
          "Paid from",
          "paidFromAccountId",
          "Leave blank if the purchase is already in your books on a bill.",
          (a) => a.type === "asset" || a.type === "liability",
        )}
      </Toolbar>

      <div className="flex flex-wrap items-center justify-between gap-(--gap-toolbar)">
        <span style={muted}>
          {schedule.data
            ? `About ${formatMoney(first)} a month, ${schedule.data.slices.length} months, ${formatMoney(schedule.data.totalCents)} in all.`
            : "Fill in the cost, the date and the life to see what it costs a month."}
        </span>
        <Toolbar>
          <Button variant="secondary" onClick={onDone}>
            Cancel
          </Button>
          <Button
            disabled={
              save.isPending ||
              !draft.name.trim() ||
              !draft.assetAccountId ||
              !draft.expenseAccountId ||
              !draft.accumulatedAccountId ||
              unreadable !== undefined
            }
            needs={{ bookkeeping: ["create"] }}
            onClick={() => save.mutate()}
          >
            {save.isPending ? "Saving…" : "Add it"}
          </Button>
        </Toolbar>
      </div>
      {save.error ? <ErrorNote error={save.error} /> : null}
    </Card>
  );
}

/**
 * Selling it, scrapping it, or writing it off.
 *
 * Three things have to happen at once: the cost comes off, everything taken so
 * far comes off with it, and the difference between what is left and what was
 * received is this year's gain or loss. Doing half of it leaves an asset the
 * business no longer owns on its balance sheet forever, which is the commonest
 * thing wrong with a small business's books.
 */
function DisposeAsset({
  asset,
  accounts,
  onDone,
}: {
  asset: FixedAsset;
  accounts: Account[];
  /** The figure the ledger took, when there was one — the panel closes either way. */
  onDone: (posted?: { gainCents: number; lossCents: number }) => void;
}) {
  const [proceeds, setProceeds] = useState("");
  const [receivedIntoAccountId, setReceived] = useState("");
  const [gainLossAccountId, setGainLoss] = useState("");

  const proceedsCents = toCents(proceeds);
  const difference = proceedsCents - asset.bookValueCents;

  /*
   * The figure below the form is this screen's arithmetic on the book value it
   * was handed; the figure that reaches the books is the server's, taken from
   * the ledger at the moment of posting. They agree almost always — and "almost
   * always" is not a thing to tell somebody about a disposal, so what gets
   * reported afterwards is the posted one.
   */
  const dispose = useMutation({
    mutationFn: () =>
      api<{ gainCents: number; lossCents: number }>(
        `/api/fixed-assets/${asset.id}/dispose`,
        {
          method: "POST",
          body: JSON.stringify({
            proceedsCents,
            ...(proceedsCents > 0 ? { receivedIntoAccountId } : {}),
            gainLossAccountId,
          }),
        },
      ),
    onSuccess: (posted) => onDone(posted),
  });

  return (
    <Card className="flex flex-col gap-(--gap-toolbar)">
      <SectionHeading>
        {asset.name} — worth {formatMoney(asset.bookValueCents)} on the books
      </SectionHeading>
      <Toolbar>
        <Field label="Sold for" hint="Nothing, if it was scrapped.">
          <Input
            figure="money"
            value={proceeds}
            onChange={(e) => setProceeds(e.target.value)}
          />
        </Field>
        {proceedsCents > 0 ? (
          <Field label="Money went into">
            <Select
              value={receivedIntoAccountId}
              onChange={(e) => setReceived(e.target.value)}
            >
              <option value="">Choose</option>
              {accounts
                .filter((a) => a.type === "asset")
                .map((a) => (
                  <option key={a.id} value={a.id}>
                    {a.code} {a.name}
                  </option>
                ))}
            </Select>
          </Field>
        ) : null}
        <Field
          label={difference >= 0 ? "Gain goes to" : "Loss goes to"}
          hint="An income or expense account for gains on disposal."
        >
          <Select
            value={gainLossAccountId}
            onChange={(e) => setGainLoss(e.target.value)}
          >
            <option value="">Choose</option>
            {accounts
              .filter((a) => a.type === "income" || a.type === "expense")
              .map((a) => (
                <option key={a.id} value={a.id}>
                  {a.code} {a.name}
                </option>
              ))}
          </Select>
        </Field>
      </Toolbar>
      <div className="flex flex-wrap items-center justify-between gap-(--gap-toolbar)">
        <span style={muted}>
          {difference === 0
            ? "Sold for exactly what it is worth on the books."
            : difference > 0
              ? `A gain of ${formatMoney(difference)}.`
              : `A loss of ${formatMoney(-difference)}.`}
        </span>
        <Toolbar>
          <Button variant="secondary" onClick={() => onDone()}>
            Cancel
          </Button>
          <Button
            disabled={
              dispose.isPending ||
              !gainLossAccountId ||
              money.problem(proceeds) !== undefined ||
              (proceedsCents > 0 && !receivedIntoAccountId)
            }
            needs={{ bookkeeping: ["update"] }}
            onClick={() => dispose.mutate()}
          >
            {dispose.isPending ? "Posting…" : "It has gone"}
          </Button>
        </Toolbar>
      </div>
      {dispose.error ? <ErrorNote error={dispose.error} /> : null}
    </Card>
  );
}

type Budget = { id: string; name: string; year: number };

type StoredBudgetLine = {
  accountId: string;
  month: number;
  amountCents: number;
};

type BudgetRow = {
  accountId: string;
  code: string;
  name: string;
  budgetedCents: number;
  actualCents: number;
  varianceCents: number;
};

const MONTHS = [
  "January",
  "February",
  "March",
  "April",
  "May",
  "June",
  "July",
  "August",
  "September",
  "October",
  "November",
  "December",
];

export function Budgets() {
  const qc = useQueryClient();
  const [name, setName] = useState("");
  const [year, setYear] = useState(ui.businessToday().slice(0, 4));
  const [chosen, setChosen] = useState("");
  /** 0 is the whole year, which is how most small businesses budget. */
  const [month, setMonth] = useState(0);
  /** What has been typed but not yet saved, in whole currency units. */
  const [edits, setEdits] = useState<Record<string, string>>({});

  const budgets = useQuery({
    queryKey: ["budgets"],
    queryFn: () => api<{ budgets: Budget[] }>("/api/budgets"),
  });
  const accounts = useQuery({
    queryKey: ["accounts"],
    queryFn: () => api<{ accounts: Account[] }>("/api/accounts"),
  });

  const create = useMutation({
    mutationFn: () =>
      api("/api/budgets", {
        method: "POST",
        body: JSON.stringify({ name, year: Number(year) }),
      }),
    onSuccess: () => {
      setName("");
      qc.invalidateQueries({ queryKey: ["budgets"] });
    },
  });

  const id = chosen || budgets.data?.budgets[0]?.id || "";
  const actuals = useQuery({
    queryKey: ["budget-actuals", id, month],
    queryFn: () =>
      api<{
        budget: Budget;
        month: number | null;
        lines: StoredBudgetLine[];
        rows: BudgetRow[];
      }>(`/api/budgets/${id}/actuals${month ? `?month=${month}` : ""}`),
    enabled: Boolean(id),
  });

  /**
   * The whole grid is sent, not the row that changed.
   *
   * A budget is read as a set of figures that add up to a plan, and a
   * half-applied grid is a plan nobody typed — so the server replaces the lot.
   * Which means the screen has to send back the months it is not showing:
   * editing March must not quietly delete the figure somebody set for the
   * year, or for April.
   */
  const save = useMutation({
    mutationFn: () => {
      const untouched = (actuals.data?.lines ?? []).filter(
        (line) => line.month !== month || !(line.accountId in edits),
      );
      const changed = Object.entries(edits)
        .map(([accountId, value]) => ({
          accountId,
          month,
          amountCents: toCents(value),
        }))
        .filter((line) => line.amountCents > 0);
      return api(`/api/budgets/${id}/lines`, {
        method: "PUT",
        body: JSON.stringify({ lines: [...untouched, ...changed] }),
      });
    },
    onSuccess: () => {
      setEdits({});
      qc.invalidateQueries({ queryKey: ["budget-actuals", id] });
    },
  });

  /** Every account worth budgeting for, with whatever is already set on it. */
  const budgetable = (accounts.data?.accounts ?? []).filter(
    (account) => account.type === "expense" || account.type === "income",
  );
  /** What is stored against the period on screen, not what is derived for it. */
  const storedFor = (accountId: string) =>
    (actuals.data?.lines ?? [])
      .filter((line) => line.accountId === accountId && line.month === month)
      .reduce((sum, line) => sum + line.amountCents, 0);
  const budgetedFor = (accountId: string) =>
    actuals.data?.rows.find((row) => row.accountId === accountId)
      ?.budgetedCents ?? 0;
  const actualFor = (accountId: string) =>
    actuals.data?.rows.find((row) => row.accountId === accountId)
      ?.actualCents ?? 0;
  const valueFor = (accountId: string) =>
    edits[accountId] ??
    (storedFor(accountId) ? (storedFor(accountId) / 100).toFixed(2) : "");

  return (
    <Page>
      <Card>
        {/* `POST /api/budgets` asks `bookkeeping:["create"]`, and only
            Create did. */}
        <Writable needs={{ bookkeeping: ["create"] }}>
          <div className="grid gap-(--gap-toolbar) sm:grid-cols-[minmax(0,1fr)_minmax(0,7rem)_auto]">
            <Field label="Name">
              <Input
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="Operating budget"
              />
            </Field>
            <Field label="Year">
              <Input value={year} onChange={(e) => setYear(e.target.value)} />
            </Field>
            <div className="flex items-end">
              <Button
                needs={{ bookkeeping: ["create"] }}
                onClick={() => create.mutate()}
                disabled={create.isPending || !name}
              >
                Create
              </Button>
            </div>
          </div>
        </Writable>
        {create.error ? <ErrorNote error={create.error} /> : null}
      </Card>

      {id ? (
        <Card>
          <div className="grid gap-(--gap-toolbar) sm:grid-cols-2">
            {budgets.data && budgets.data.budgets.length > 1 ? (
              <Field label="Budget">
                <Select
                  value={id}
                  onChange={(e) => {
                    setChosen(e.target.value);
                    setEdits({});
                  }}
                >
                  {budgets.data.budgets.map((budget) => (
                    <option key={budget.id} value={budget.id}>
                      {budget.name} ({budget.year})
                    </option>
                  ))}
                </Select>
              </Field>
            ) : null}
            <Field label="Period">
              <Select
                value={String(month)}
                onChange={(e) => {
                  setMonth(Number(e.target.value));
                  setEdits({});
                }}
              >
                <option value="0">The whole year</option>
                {MONTHS.map((label, i) => (
                  <option key={label} value={i + 1}>
                    {label}
                  </option>
                ))}
              </Select>
            </Field>
          </div>
        </Card>
      ) : null}

      {/*
        A call that failed is not a business with no budget.

        `id` falls back to the first budget in the list, so a list that never
        arrived reads as an empty one and this told somebody with a budget to
        go and create one. The list's own error comes first, and while it is
        still loading neither is said.
      */}
      {budgets.error ? <ErrorNote error={budgets.error} /> : null}
      {!id && !budgets.isLoading && !budgets.error ? (
        <Empty title="No budget yet">
          Create one, then set a figure against the accounts you plan by.
        </Empty>
      ) : null}
      {actuals.isLoading && id ? <Loading /> : null}
      {actuals.error ? <ErrorNote error={actuals.error} /> : null}

      {id && budgetable.length > 0 ? (
        <Card>
          {/* `PUT /api/budgets/:id/lines` asks `bookkeeping:["update"]`; every
              figure box was live for a reader who could not save one. */}
          <Writable needs={{ bookkeeping: ["update"] }}>
            <SectionHeading
              trailing={
                <Button
                  needs={{ bookkeeping: ["update"] }}
                  onClick={() => save.mutate()}
                  disabled={
                    save.isPending ||
                    Object.keys(edits).length === 0 ||
                    // A figure that cannot be read would be sent as nothing,
                    // and the server would take that as the line removed.
                    money.anyProblem(...Object.values(edits)) !== undefined
                  }
                >
                  Save figures
                </Button>
              }
            >
              {actuals.data?.budget.name ?? "Budget"} —{" "}
              {month ? `${MONTHS[month - 1]} ` : ""}
              {actuals.data?.budget.year ?? year}
            </SectionHeading>
            <Table
              headers={[
                "Code",
                "Account",
                {
                  label: month
                    ? `Budget for ${MONTHS[month - 1]}`
                    : "Budget for the year",
                  money: true,
                },
                { label: "Allowed", money: true },
                { label: "Actual", money: true },
                { label: "Left", money: true },
              ]}
            >
              {budgetable.map((account) => {
                const spent = actualFor(account.id);
                const allowed = edits[account.id]
                  ? budgetedFor(account.id) -
                    storedFor(account.id) +
                    toCents(edits[account.id] as string)
                  : budgetedFor(account.id);
                return (
                  <Row key={account.id}>
                    <td className="py-2 font-medium">{account.code}</td>
                    <td>{account.name}</td>
                    <td>
                      <Input
                        figure="money"
                        placeholder="0.00"
                        aria-label={`Budget for ${account.name}`}
                        value={valueFor(account.id)}
                        onChange={(e) =>
                          setEdits({ ...edits, [account.id]: e.target.value })
                        }
                      />
                    </td>
                    <td className="money">{formatMoney(allowed)}</td>
                    <td className="money">{formatMoney(spent)}</td>
                    <td
                      className="money"
                      style={
                        allowed > 0 && allowed - spent < 0
                          ? { color: "var(--text-danger)" }
                          : undefined
                      }
                    >
                      {allowed > 0 ? formatMoney(allowed - spent) : "—"}
                    </td>
                  </Row>
                );
              })}
            </Table>
            <p className="mt-2 text-xs" style={muted}>
              {month
                ? `A figure here is for ${MONTHS[month - 1]} alone. "Allowed" adds a twelfth of anything set for the whole year, because that is what a yearly figure means for one month of it.`
                : "A figure here is for the whole year. The actuals beside it are what the ledger says happened in it."}
            </p>
          </Writable>
          {save.error ? <ErrorNote error={save.error} /> : null}
        </Card>
      ) : null}
    </Page>
  );
}
type BookTax = {
  id: string;
  name: string;
  ratePpm: number | null;
  rateBp: number;
  categoryCode: string;
  active: boolean;
  appliesTo: string;
  compound: boolean;
  withholding: boolean;
  recoverable: boolean;
  regime: string | null;
  jurisdiction: string | null;
};

type Rate = { id: string; code: string; rateMicro: number; asOf: string };

/**
 * What a regime's rates are called where a person reads them.
 *
 * The regimes themselves come from the server — it holds the presets, and a
 * second list here was a second list to remember: adding one there and not
 * here would have left it unofferable, and the route that serves them was
 * fetched by nothing at all.
 */
const REGIME_LABELS: Record<string, string> = {
  us: "United States",
  ca: "Canada",
  uk: "United Kingdom",
  eu: "European Union",
};

/**
 * One rate a regime would add, as the server describes it.
 *
 * Only the name, the rate and the tax category are on every preset. The rest
 * are set where they say something — a US sales tax rate is not reclaimable
 * and says so; UK VAT carries no such field, and rendering its absence as
 * "no" told a business it could not reclaim its VAT, which is both wrong and
 * exactly the kind of wrong a screen should never invent.
 */
type TaxPreset = {
  name: string;
  ratePpm: number;
  rateBp: number;
  categoryCode: string;
  description?: string;
  appliesTo?: string;
  recoverable?: boolean;
};

/** 875 → "8.75%". Depreciation rates are basis points. */
function asPercent(rateBp: number): string {
  return `${(rateBp / 100).toFixed(2).replace(/\.00$/, "")}%`;
}

/** 99,750 → "9.975%". Tax rates are millionths, fine enough for QST. */
function asPercentPpm(ratePpm: number): string {
  return `${(ratePpm / 10_000)
    .toFixed(4)
    .replace(/0+$/, "")
    .replace(/\.$/, "")}%`;
}

/**
 * Tax and currency — the parts of both that only the books care about.
 *
 * The rate itself, its name and its category belong to Invoicing, because they
 * appear on a document. Whether a rate compounds, is withheld, or comes back on
 * a purchase changes the journal entry rather than the document, so it is set
 * here. One list of rates either way: two would be two answers to what the
 * standard rate is.
 */
/**
 * Closing the books to a date.
 *
 * Its own card on this screen rather than a hidden setting, because the thing
 * it prevents is invisible: until now anybody with invoicing permission could
 * post into a month that had already been reported on, and nothing anywhere
 * said so. A business that has filed a return needs those figures to stay
 * filed.
 */
/**
 * Drawing a line under a year.
 *
 * Until a year is closed, "what the business has kept" is a subtraction done
 * on the spot — every penny of profit it has ever made, recomputed on every
 * request — and a profit and loss for this year has to be read by taking last
 * year's off the total. Closing posts one entry that empties every income and
 * expense account into equity, so the new year starts at zero because its
 * accounts do.
 *
 * The figure is shown before the button is pressed, from the same code that
 * posts it. An accountant checks it against their own working, and finding out
 * by posting is the wrong order.
 */
type Payee = {
  id: string;
  name: string;
  kind: string;
  accountLast4: string | null;
  /** Only ever true on the list that asks for retired ones. */
  retired?: boolean;
};

type BankPayment = {
  id: string;
  payeeId: string;
  amountCents: number;
  description: string | null;
  status: string;
  expectedAt: string | null;
  lastError: string | null;
  createdAt: string;
};

type PaymentSchedule = {
  id: string;
  payeeId: string;
  amountCents: number;
  description: string | null;
  every: string;
  startsOn: string;
  active: boolean;
};

/**
 * Sending money, which is the one thing here that cannot be taken back.
 *
 * Everything else on these screens can be corrected. A payment that has left
 * the bank has left the bank — so this screen asks for confirmation of the
 * name and the last four digits before the button does anything, offers
 * nothing the connected bank cannot actually do, and is hidden entirely from
 * somebody who keeps the books but is not trusted to move money.
 */
function BankPaymentsCard() {
  const qc = useQueryClient();
  const [adding, setAdding] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [draft, setDraft] = useState({
    payeeId: "",
    connectionId: "",
    fromAccountReference: "",
    fromLedgerAccountId: "",
    amount: "",
    description: "",
    every: "",
    startsOn: "",
    billId: "",
  });
  /*
   * The bills a payment can settle. The route has always taken one and
   * settled it, and this form never sent it: a supplier paid from here was an
   * expense in the books and their bill stayed open, to be paid again.
   *
   * Asked for by status rather than as the newest two hundred filtered here:
   * a bill still owing from two hundred bills ago could not be chosen, and
   * that is the oldest debt, the one most likely to be paid next.
   */
  const owed = useQuery({
    queryKey: ["bills", "owed"],
    queryFn: () =>
      Promise.all(
        ["open", "partial"].map((status) =>
          api<{ bills: Bill[] }>(`/api/bills?status=${status}`),
        ),
      ).then((answers) => answers.flatMap((r) => r.bills)),
  });
  const [payee, setPayee] = useState({
    name: "",
    accountNumber: "",
    routingNumber: "",
    kind: "business",
  });

  const payees = useQuery({
    queryKey: ["payees"],
    queryFn: () => api<{ payees: Payee[]; maySend: boolean }>("/api/payees"),
  });
  const payments = useQuery({
    queryKey: ["bank-payments"],
    queryFn: () =>
      api<{ payments: BankPayment[]; schedules: PaymentSchedule[] }>(
        "/api/bank-payments",
      ),
  });
  const connections = useQuery({
    queryKey: ["bank-feeds"],
    queryFn: () => api<{ connections: BankConnection[] }>("/api/bank-feeds"),
  });
  const providers = useQuery({
    queryKey: ["bank-providers"],
    queryFn: () =>
      api<{ providers: BankProviderInfo[] }>("/api/bank-feeds/providers"),
  });
  const accounts = useQuery({
    queryKey: ["bank-accounts"],
    queryFn: () => api<{ bankAccounts: Account[] }>("/api/bank-accounts"),
  });

  const refresh = () => {
    qc.invalidateQueries({ queryKey: ["payees"] });
    qc.invalidateQueries({ queryKey: ["bank-payments"] });
    qc.invalidateQueries({ queryKey: ["journal"] });
    qc.invalidateQueries({ queryKey: ["balance-sheet"] });
  };

  const addPayee = useMutation({
    mutationFn: () =>
      api("/api/payees", { method: "POST", body: JSON.stringify(payee) }),
    onSuccess: () => {
      setPayee({
        name: "",
        accountNumber: "",
        routingNumber: "",
        kind: "business",
      });
      setAdding(false);
      refresh();
    },
  });

  const send = useMutation({
    mutationFn: () =>
      api("/api/bank-payments", {
        method: "POST",
        body: JSON.stringify({
          payeeId: draft.payeeId,
          connectionId: draft.connectionId,
          fromAccountReference: draft.fromAccountReference,
          fromLedgerAccountId: draft.fromLedgerAccountId || null,
          amountCents: toCents(draft.amount),
          description: draft.description,
          billId: draft.billId || null,
          /**
           * One key per attempt, made when the form is submitted.
           *
           * Two presses of a slow button are one payment: the second finds the
           * first rather than sending again.
           */
          idempotencyKey: crypto.randomUUID(),
        }),
      }),
    onSuccess: () => {
      setConfirming(false);
      setDraft({ ...draft, amount: "", description: "", billId: "" });
      refresh();
    },
  });

  const schedule = useMutation({
    mutationFn: () =>
      api("/api/bank-payments/recurring", {
        method: "POST",
        body: JSON.stringify({
          payeeId: draft.payeeId,
          connectionId: draft.connectionId,
          fromAccountReference: draft.fromAccountReference,
          fromLedgerAccountId: draft.fromLedgerAccountId || null,
          amountCents: toCents(draft.amount),
          description: draft.description,
          every: draft.every,
          startsOn: draft.startsOn
            ? new Date(draft.startsOn).toISOString()
            : "",
        }),
      }),
    onSuccess: () => {
      setConfirming(false);
      refresh();
    },
  });

  const stop = useMutation({
    mutationFn: (id: string) =>
      api(`/api/bank-payments/recurring/${id}/stop`, { method: "POST" }),
    onSuccess: refresh,
  });

  /**
   * Taking somebody off the list.
   *
   * Retired rather than deleted: payments already sent point at them, and a
   * payment whose payee has vanished cannot be explained to anybody.
   */
  const removePayee = useMutation({
    mutationFn: (id: string) => api(`/api/payees/${id}`, { method: "DELETE" }),
    onSuccess: () => {
      retired.refetch();
      refresh();
    },
  });

  /**
   * The retired ones, and the way back off that list.
   *
   * "Retired rather than deleted" was a promise the product did not keep: the
   * row survived with the account number sealed inside it and nothing could
   * read either, so somebody who retired a supplier by mistake had to find a
   * bank statement and type the number again. Fetched separately and only
   * when asked for, because the list above is the one people use.
   */
  const [showRetired, setShowRetired] = useState(false);
  const retired = useQuery({
    queryKey: ["payees", "retired"],
    queryFn: () => api<{ payees: Payee[] }>("/api/payees?archived=1"),
    enabled: showRetired,
  });
  const restorePayee = useMutation({
    mutationFn: (id: string) =>
      api(`/api/payees/${id}`, {
        method: "PATCH",
        body: JSON.stringify({ archived: false }),
      }),
    onSuccess: () => {
      retired.refetch();
      refresh();
    },
  });

  /**
   * Hidden entirely, not disabled.
   *
   * Somebody who keeps the books and is not trusted to move money should not
   * be looking at a payment form all day wondering why it refuses.
   */
  if (payees.data && !payees.data.maySend) {
    return (
      <Card>
        <SectionHeading>Paying from the bank</SectionHeading>
        <p className="text-sm" style={muted}>
          An administrator sends payments. It is kept separate from keeping the
          books on purpose — it is the one thing here that cannot be undone.
        </p>
      </Card>
    );
  }

  const linked = connections.data?.connections ?? [];
  const chosenConnection = linked.find((c) => c.id === draft.connectionId);
  const capability = (providers.data?.providers ?? []).find(
    (p) => p.id === chosenConnection?.provider,
  );
  const chosenPayee = (payees.data?.payees ?? []).find(
    (p) => p.id === draft.payeeId,
  );
  const nameOf = (id: string) =>
    (payees.data?.payees ?? []).find((p) => p.id === id)?.name ?? "—";

  const ready =
    Boolean(draft.payeeId) &&
    Boolean(draft.connectionId) &&
    Boolean(draft.fromAccountReference) &&
    money.problem(draft.amount) === undefined &&
    toCents(draft.amount) > 0;

  return (
    <Card className="flex flex-col gap-(--gap-toolbar)">
      <div>
        {/* `POST /api/payees` asks for `payments:["connect"]` — paying somebody
            is a different judgement from reading the books, and the button
            below asked for nothing. */}
        <SectionHeading
          trailing={
            <Button
              variant="secondary"
              needs={{ payments: ["connect"] }}
              onClick={() => setAdding(!adding)}
            >
              {adding ? "Cancel" : "Add somebody to pay"}
            </Button>
          }
        >
          Paying from the bank
        </SectionHeading>
        <p className="text-sm" style={muted}>
          Money leaves the account you choose. Nothing here can be undone once
          the bank has it.
        </p>
      </div>

      {adding ? (
        <Toolbar className="border-line border-b pb-(--gap-toolbar)">
          <Field label="Their name">
            <Input
              value={payee.name}
              onChange={(e) => setPayee({ ...payee, name: e.target.value })}
            />
          </Field>
          <Field label="They are a">
            <Select
              value={payee.kind}
              onChange={(e) => setPayee({ ...payee, kind: e.target.value })}
            >
              <option value="business">business</option>
              <option value="personal">person</option>
            </Select>
          </Field>
          <Field label="Routing number" hint="Nine digits.">
            <Input
              value={payee.routingNumber}
              onChange={(e) =>
                setPayee({ ...payee, routingNumber: e.target.value })
              }
            />
          </Field>
          <Field
            label="Account number"
            hint="Stored sealed. Only the last four are ever shown again."
          >
            <Input
              value={payee.accountNumber}
              onChange={(e) =>
                setPayee({ ...payee, accountNumber: e.target.value })
              }
            />
          </Field>
          <Button
            disabled={addPayee.isPending || !payee.name.trim()}
            needs={{ payments: ["connect"] }}
            onClick={() => addPayee.mutate()}
          >
            {addPayee.isPending ? "Saving…" : "Save"}
          </Button>
          {addPayee.error ? <ErrorNote error={addPayee.error} /> : null}
        </Toolbar>
      ) : null}

      {(payees.data?.payees ?? []).length > 0 ? (
        <ul className="flex flex-col gap-(--gap-tight) text-sm">
          {(payees.data?.payees ?? []).map((p) => (
            <li key={p.id} className="flex justify-between">
              <span>
                {p.name}
                {p.accountLast4 ? (
                  <span style={muted}> ····{p.accountLast4}</span>
                ) : null}
              </span>
              {/*
                Retiring a payee, and the account number is the reason to ask:
                it is sealed, only the last four ever come back, and nobody
                has the rest of it to hand a second time.
              */}
              <ConfirmButton
                danger
                disabled={removePayee.isPending}
                title={`Remove ${p.name}?`}
                message="Payments already sent keep their record and still name them. The account number is stored sealed, so adding them back means typing it in again."
                confirmLabel="Remove them"
                needs={{ payments: ["connect"] }}
                onConfirm={() => removePayee.mutate(p.id)}
              >
                remove
              </ConfirmButton>
            </li>
          ))}
        </ul>
      ) : null}
      {removePayee.error ? <ErrorNote error={removePayee.error} /> : null}

      <div>
        <button
          type="button"
          className="text-sm link-muted"
          onClick={() => setShowRetired((on) => !on)}
        >
          {showRetired ? "Hide retired" : "Show retired"}
        </button>
      </div>
      {showRetired ? (
        <>
          {retired.isLoading ? <Loading /> : null}
          {retired.error ? <ErrorNote error={retired.error} /> : null}
          {retired.data ? (
            retired.data.payees.filter((p) => p.retired).length === 0 ? (
              <p className="text-sm" style={muted}>
                Nobody has been retired.
              </p>
            ) : (
              <ul className="flex flex-col gap-(--gap-tight) text-sm">
                {retired.data.payees
                  .filter((p) => p.retired)
                  .map((p) => (
                    <li key={p.id} className="flex justify-between">
                      <span style={muted}>
                        {p.name}
                        {p.accountLast4 ? <> ····{p.accountLast4}</> : null}
                      </span>
                      {/* The account number is still sealed inside the row,
                          so this is the difference between one click and a
                          bank statement. */}
                      <MenuItem
                        needs={{ payments: ["connect"] }}
                        className="text-sm link-muted"
                        disabled={restorePayee.isPending}
                        onClick={() => restorePayee.mutate(p.id)}
                      >
                        put back
                      </MenuItem>
                    </li>
                  ))}
              </ul>
            )
          ) : null}
          {restorePayee.error ? <ErrorNote error={restorePayee.error} /> : null}
        </>
      ) : null}

      {linked.length === 0 ? (
        <p className="text-sm" style={muted}>
          Connect a bank first — payments leave one of its accounts.
        </p>
      ) : (
        <Toolbar>
          <Field label="Pay">
            <Select
              value={draft.payeeId}
              onChange={(e) => setDraft({ ...draft, payeeId: e.target.value })}
            >
              <option value="">Choose</option>
              {(payees.data?.payees ?? []).map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                  {p.accountLast4 ? ` ····${p.accountLast4}` : ""}
                </option>
              ))}
            </Select>
          </Field>
          <Field label="From">
            <Select
              value={draft.connectionId}
              onChange={(e) =>
                setDraft({ ...draft, connectionId: e.target.value })
              }
            >
              <option value="">Choose a bank</option>
              {linked.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.institutionName ?? c.provider}
                </option>
              ))}
            </Select>
          </Field>
          <Field label="Account" hint="The bank's own reference for it.">
            <Input
              value={draft.fromAccountReference}
              onChange={(e) =>
                setDraft({ ...draft, fromAccountReference: e.target.value })
              }
            />
          </Field>
          <Field label="In the books">
            <Select
              value={draft.fromLedgerAccountId}
              onChange={(e) =>
                setDraft({ ...draft, fromLedgerAccountId: e.target.value })
              }
            >
              <option value="">do not post it</option>
              {(accounts.data?.bankAccounts ?? []).map((a) => (
                <option key={a.id} value={a.id}>
                  {a.code} {a.name}
                </option>
              ))}
            </Select>
          </Field>
          <Field label="For a bill" hint="Settles it, as well as paying.">
            <Select
              value={draft.billId}
              onChange={(e) => {
                const bill = (owed.data ?? []).find(
                  (b) => b.id === e.target.value,
                );
                setDraft({
                  ...draft,
                  billId: e.target.value,
                  // What is still owed on it, which is nearly always the
                  // payment. Typed over for a part payment.
                  amount: bill
                    ? (bill.balanceDue / 100).toFixed(2)
                    : draft.amount,
                });
              }}
            >
              <option value="">Not for a bill</option>
              {(owed.data ?? []).map((b) => (
                <option key={b.id} value={b.id}>
                  {b.number ?? b.id.slice(0, 8)} — {formatMoney(b.balanceDue)}{" "}
                  owed
                </option>
              ))}
            </Select>
          </Field>
          <Field label="Amount">
            <Input
              figure="money"
              value={draft.amount}
              onChange={(e) => setDraft({ ...draft, amount: e.target.value })}
            />
          </Field>
          <Field label="What it is for">
            <Input
              value={draft.description}
              onChange={(e) =>
                setDraft({ ...draft, description: e.target.value })
              }
            />
          </Field>
          <Button disabled={!ready} onClick={() => setConfirming(true)}>
            Continue
          </Button>
        </Toolbar>
      )}

      {/**
       * The last thing before the money goes.
       *
       * The name and the last four digits, said back, because the commonest
       * way money reaches the wrong account is a right-looking form filled in
       * against the wrong person.
       */}
      {confirming && chosenPayee ? (
        <div className="flex flex-col gap-(--gap-toolbar) rounded border p-3">
          <p className="text-sm">
            Send <strong>{formatMoney(toCents(draft.amount))}</strong> to{" "}
            <strong>{chosenPayee.name}</strong>
            {chosenPayee.accountLast4
              ? `, account ending ${chosenPayee.accountLast4}`
              : ""}
            . This cannot be undone once the bank has it.
          </p>
          <Toolbar>
            <Button
              disabled={send.isPending || !ready}
              needs={{ payments: ["send"] }}
              onClick={() => send.mutate()}
            >
              {send.isPending ? "Sending…" : "Send it"}
            </Button>
            {/**
             * Only where the provider schedules them itself. Running our own
             * timer would make a business's rent depend on this server being
             * awake at the right minute.
             */}
            {capability?.recurringPayments ? (
              <>
                <Field label="Repeat">
                  <Select
                    value={draft.every}
                    onChange={(e) =>
                      setDraft({ ...draft, every: e.target.value })
                    }
                  >
                    <option value="">just this once</option>
                    <option value="week">every week</option>
                    <option value="month">every month</option>
                    <option value="quarter">every quarter</option>
                    <option value="year">every year</option>
                  </Select>
                </Field>
                {draft.every ? (
                  <>
                    <Field label="Starting">
                      <Input
                        type="date"
                        value={draft.startsOn}
                        onChange={(e) =>
                          setDraft({ ...draft, startsOn: e.target.value })
                        }
                      />
                    </Field>
                    <Button
                      variant="secondary"
                      disabled={schedule.isPending || !draft.startsOn || !ready}
                      needs={{ payments: ["send"] }}
                      onClick={() => schedule.mutate()}
                    >
                      {schedule.isPending ? "Setting up…" : "Set it up"}
                    </Button>
                  </>
                ) : null}
              </>
            ) : (
              <span style={muted}>
                {chosenConnection?.institutionName ?? "This bank"} cannot
                schedule repeating payments.
              </span>
            )}
            <Button variant="secondary" onClick={() => setConfirming(false)}>
              Cancel
            </Button>
          </Toolbar>
          {send.error ? <ErrorNote error={send.error} /> : null}
          {schedule.error ? <ErrorNote error={schedule.error} /> : null}
        </div>
      ) : null}

      {(payments.data?.schedules ?? []).length > 0 ? (
        <div>
          <SectionHeading level={3}>Repeating</SectionHeading>
          <ul className="flex flex-col gap-(--gap-tight) text-sm">
            {(payments.data?.schedules ?? []).map((s) => (
              <li key={s.id} className="flex justify-between">
                <span>
                  {formatMoney(s.amountCents)} to {nameOf(s.payeeId)}{" "}
                  <span style={muted}>
                    every {s.every} from {formatDate(s.startsOn)}
                    {s.active ? "" : " · stopped"}
                  </span>
                </span>
                {s.active ? (
                  <MenuItem
                    needs={{ payments: ["send"] }}
                    className="text-xs link-muted"
                    disabled={stop.isPending}
                    onClick={() => stop.mutate(s.id)}
                  >
                    stop
                  </MenuItem>
                ) : null}
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      {(payments.data?.payments ?? []).length > 0 ? (
        <Table
          headers={[
            "Sent",
            "To",
            "For",
            { label: "Amount", money: true },
            "State",
          ]}
        >
          {(payments.data?.payments ?? []).slice(0, 20).map((p) => (
            <Row key={p.id}>
              <td className="py-2">{formatDate(p.createdAt)}</td>
              <td>{nameOf(p.payeeId)}</td>
              <td>{p.description ?? "—"}</td>
              <td className="money">{formatMoney(p.amountCents)}</td>
              <td style={muted}>
                {p.status}
                {p.lastError ? ` — ${p.lastError}` : ""}
              </td>
            </Row>
          ))}
        </Table>
      ) : null}
      {payments.error ? <ErrorNote error={payments.error} /> : null}
      {stop.error ? <ErrorNote error={stop.error} /> : null}
    </Card>
  );
}

type Contractor = {
  contactId: string;
  reportable: boolean;
  legalName: string | null;
  entityType: string | null;
  hasTaxId: boolean;
  taxIdLast4: string | null;
  addressLine1: string | null;
  addressLine2: string | null;
  city: string | null;
  region: string | null;
  postalCode: string | null;
};

type Form1099Row = {
  contactId: string;
  legalName: string | null;
  taxIdLast4: string | null;
  totalCents: number;
  withheldCents: number;
  excludedCents: number;
  reportable: boolean;
  missing: string[];
};

/**
 * The form a US business files in January about who it paid.
 *
 * Pay an unincorporated contractor $600 or more in a calendar year and a
 * 1099-NEC is due. The point of showing it here in December rather than
 * producing it in January is the "still needed" column: a taxpayer number that
 * was never collected means chasing somebody who has moved on.
 *
 * Nothing here files anything. It is the figures the form is filled in from,
 * with what each is made of, so a bookkeeper can check them rather than trust
 * them.
 */
function Contractors() {
  const qc = useQueryClient();
  const [year, setYear] = useState(ui.businessToday().slice(0, 4));
  const [editing, setEditing] = useState<string | null>(null);

  const vendors = useQuery({
    queryKey: ["vendors"],
    queryFn: () => api<{ vendors: Vendor[] }>("/api/bills/vendors"),
  });
  const contractors = useQuery({
    queryKey: ["contractors"],
    queryFn: () => api<{ contractors: Contractor[] }>("/api/contractors"),
  });
  const report = useQuery({
    queryKey: ["1099", year],
    queryFn: () =>
      api<{ thresholdCents: number; rows: Form1099Row[] }>(
        `/api/reports/1099?year=${year}`,
      ),
  });

  const nameOf = (id: string) =>
    vendors.data?.vendors.find((v) => v.id === id)?.name ?? id.slice(0, 8);

  const rows = report.data?.rows ?? [];

  return (
    <Card className="flex flex-col gap-(--gap-toolbar)">
      <div>
        <SectionHeading
          trailing={
            <Field label="Year">
              <Input
                inputMode="numeric"
                className="w-24"
                value={year}
                onChange={(e) => setYear(e.target.value)}
              />
            </Field>
          }
        >
          Contractors and 1099s
        </SectionHeading>
        <p className="text-sm" style={muted}>
          What each contractor was actually paid in the year, and what is still
          needed before a form can be filed.
        </p>
      </div>

      {editing ? (
        <ContractorDetails
          contactId={editing}
          name={nameOf(editing)}
          existing={(contractors.data?.contractors ?? []).find(
            (c) => c.contactId === editing,
          )}
          onDone={() => {
            setEditing(null);
            qc.invalidateQueries({ queryKey: ["contractors"] });
            qc.invalidateQueries({ queryKey: ["1099"] });
          }}
        />
      ) : (
        <Writable needs={{ bookkeeping: ["update"] }}>
          {/* Marking somebody a contractor asks `bookkeeping:["update"]`, and
              the select asked for nothing — so a reader could pick a supplier
              and be refused. One fieldset, because this whole thing is the
              form. */}
          <Toolbar>
            <Field label="Set up a contractor">
              <Select
                value=""
                onChange={(e) => e.target.value && setEditing(e.target.value)}
              >
                <option value="">Choose a supplier…</option>
                {(vendors.data?.vendors ?? []).map((v) => (
                  <option key={v.id} value={v.id}>
                    {v.name}
                  </option>
                ))}
              </Select>
            </Field>
          </Toolbar>
        </Writable>
      )}

      {rows.length === 0 ? (
        <p className="text-sm" style={muted}>
          Nothing to report for {year}. Only suppliers you have set up as
          contractors appear here.
        </p>
      ) : (
        <Table
          headers={[
            "Contractor",
            "Number",
            { label: "Box 1 paid", money: true },
            { label: "Box 4 withheld", money: true },
            { label: "On a card", money: true },
            "Still needed",
            "",
          ]}
        >
          {rows.map((row) => (
            <Row key={row.contactId}>
              <td className="py-2">
                {row.legalName ?? nameOf(row.contactId)}
                {row.reportable ? null : (
                  <span className="ml-2 text-xs" style={muted}>
                    under the threshold
                  </span>
                )}
              </td>
              <td style={muted}>
                {row.taxIdLast4 ? `••• ${row.taxIdLast4}` : "—"}
              </td>
              <td className="money">{formatMoney(row.totalCents)}</td>
              {/**
               * Tax kept back and sent to the authority on the contractor's
               * behalf. It is reported beside box 1 rather than taken off it,
               * and a business filling the form in needs both figures.
               */}
              <td className="money" style={muted}>
                {row.withheldCents ? formatMoney(row.withheldCents) : ""}
              </td>
              {/**
               * Card and network payments are the processor's 1099-K, not
               * this business's form. Shown rather than hidden: somebody who
               * knows what they paid needs to see why the figure differs.
               */}
              <td className="money" style={muted}>
                {row.excludedCents ? formatMoney(row.excludedCents) : ""}
              </td>
              <td style={row.missing.length > 0 ? undefined : muted}>
                {row.missing.length > 0 ? row.missing.join(", ") : "nothing"}
              </td>
              <td>
                <button
                  type="button"
                  className="text-xs link-muted"
                  onClick={() => setEditing(row.contactId)}
                >
                  details
                </button>
              </td>
            </Row>
          ))}
        </Table>
      )}
      {report.error ? <ErrorNote error={report.error} /> : null}
      {contractors.error ? <ErrorNote error={contractors.error} /> : null}
    </Card>
  );
}

/**
 * A contractor's details, including the number that is never shown again.
 *
 * For most sole traders a taxpayer number is their social security number, so
 * it is sealed in the database and the screen only ever sees its last four.
 * Which means an address change cannot send the number back — and the server
 * treats an absent one as "leave it alone" rather than "clear it".
 */
function ContractorDetails({
  contactId,
  name,
  existing,
  onDone,
}: {
  contactId: string;
  name: string;
  existing?: Contractor;
  onDone: () => void;
}) {
  const [draft, setDraft] = useState({
    legalName: existing?.legalName ?? name,
    entityType: existing?.entityType ?? "individual",
    taxId: "",
    addressLine1: existing?.addressLine1 ?? "",
    addressLine2: existing?.addressLine2 ?? "",
    city: existing?.city ?? "",
    region: existing?.region ?? "",
    postalCode: existing?.postalCode ?? "",
    reportable: existing?.reportable ?? true,
  });
  /**
   * Taking the number off, said out loud.
   *
   * The box can only ever start empty, so an empty box has to mean "keep it"
   * — and with that the number on file could never be removed at all, not
   * even one put on the wrong contractor. The server clears on an empty
   * string; this is the only way the screen sends one.
   */
  const [removeTaxId, setRemoveTaxId] = useState(false);

  const save = useMutation({
    mutationFn: () =>
      api(`/api/contractors/${contactId}`, {
        method: "PUT",
        body: JSON.stringify({
          ...draft,
          // Absent rather than empty, so saving an address change does not
          // wipe a number this screen was never shown.
          ...(removeTaxId
            ? { taxId: "" }
            : draft.taxId
              ? { taxId: draft.taxId }
              : { taxId: undefined }),
        }),
      }),
    onSuccess: onDone,
  });

  return (
    <div className="flex flex-col gap-(--gap-toolbar) border-b pb-3">
      {/* "details" opens this for a reader too, and Save asks
          `bookkeeping:["update"]`; Cancel stays outside so they can close it. */}
      <Writable needs={{ bookkeeping: ["update"] }}>
        <Toolbar>
          <Field label="Legal name" hint="The name on the form.">
            <Input
              value={draft.legalName}
              onChange={(e) =>
                setDraft({ ...draft, legalName: e.target.value })
              }
            />
          </Field>
          <Field label="They are a">
            <Select
              value={draft.entityType}
              onChange={(e) =>
                setDraft({ ...draft, entityType: e.target.value })
              }
            >
              <option value="individual">person</option>
              <option value="sole-proprietor">sole proprietor</option>
              <option value="partnership">partnership</option>
              <option value="llc">LLC</option>
              <option value="corporation">corporation</option>
            </Select>
          </Field>
          <Field
            label="Taxpayer number"
            hint={
              existing?.hasTaxId
                ? `Ending ${existing.taxIdLast4}. Leave blank to keep it.`
                : "Nine digits. Stored sealed; only the last four are ever shown."
            }
          >
            <Input
              value={draft.taxId}
              disabled={removeTaxId}
              placeholder={existing?.hasTaxId ? "•••••••••" : "123-45-6789"}
              onChange={(e) => setDraft({ ...draft, taxId: e.target.value })}
            />
          </Field>
          {existing?.hasTaxId ? (
            <label className="flex items-center gap-(--gap-toolbar) self-end text-sm">
              <input
                type="checkbox"
                checked={removeTaxId}
                onChange={(e) => setRemoveTaxId(e.target.checked)}
              />
              Remove the number on file
            </label>
          ) : null}
        </Toolbar>
        <Toolbar>
          <Field label="Address">
            <Input
              value={draft.addressLine1}
              onChange={(e) =>
                setDraft({ ...draft, addressLine1: e.target.value })
              }
            />
          </Field>
          {/* Apartment, suite, unit — the second line the 1099-NEC has a box
            for, and a form filed with an incomplete address is a form the
            IRS may bounce back. */}
          <Field label="Apartment or suite" hint="Optional.">
            <Input
              value={draft.addressLine2}
              onChange={(e) =>
                setDraft({ ...draft, addressLine2: e.target.value })
              }
            />
          </Field>
          <Field label="City">
            <Input
              value={draft.city}
              onChange={(e) => setDraft({ ...draft, city: e.target.value })}
            />
          </Field>
          <Field label="State">
            <Input
              className="w-20"
              value={draft.region}
              onChange={(e) => setDraft({ ...draft, region: e.target.value })}
            />
          </Field>
          <Field label="ZIP">
            <Input
              className="w-28"
              value={draft.postalCode}
              onChange={(e) =>
                setDraft({ ...draft, postalCode: e.target.value })
              }
            />
          </Field>
          <label className="flex items-center gap-(--gap-toolbar) self-end text-sm">
            <input
              type="checkbox"
              checked={draft.reportable}
              onChange={(e) =>
                setDraft({ ...draft, reportable: e.target.checked })
              }
            />
            File a 1099 for them
          </label>
        </Toolbar>
      </Writable>
      <Toolbar>
        <Button
          disabled={save.isPending}
          needs={{ bookkeeping: ["update"] }}
          onClick={() => save.mutate()}
        >
          {save.isPending ? "Saving…" : "Save"}
        </Button>
        <Button variant="secondary" onClick={onDone}>
          Cancel
        </Button>
      </Toolbar>
      {save.error ? <ErrorNote error={save.error} /> : null}
    </div>
  );
}

function YearEnd() {
  const qc = useQueryClient();
  const [endsOn, setEndsOn] = useState("");

  const years = useQuery({
    queryKey: ["year-end"],
    queryFn: () =>
      api<{
        closes: { id: string; endsOn: string }[];
        lastClosedOn: string | null;
      }>("/api/year-end"),
  });

  const preview = useQuery({
    queryKey: ["year-end-preview", endsOn],
    enabled: /^\d{4}-\d{2}-\d{2}$/.test(endsOn),
    // A year that cannot be closed answers 400, and that is the answer the
    // screen wants to show rather than retry.
    retry: false,
    queryFn: () =>
      api<{ retainedCents: number }>("/api/year-end/preview", {
        method: "POST",
        body: JSON.stringify({ endsOn }),
      }),
  });

  const refresh = () => {
    qc.invalidateQueries({ queryKey: ["year-end"] });
    qc.invalidateQueries({ queryKey: ["journal"] });
    qc.invalidateQueries({ queryKey: ["balance-sheet"] });
    qc.invalidateQueries({ queryKey: ["profit-and-loss"] });
    qc.invalidateQueries({ queryKey: ["period"] });
  };

  const close = useMutation({
    mutationFn: () =>
      api("/api/year-end/close", {
        method: "POST",
        body: JSON.stringify({ endsOn }),
      }),
    onSuccess: () => {
      setEndsOn("");
      refresh();
    },
  });

  const reopen = useMutation({
    mutationFn: (year: string) =>
      api("/api/year-end/reopen", {
        method: "POST",
        body: JSON.stringify({ endsOn: year }),
      }),
    onSuccess: refresh,
  });

  const closed = years.data?.closes ?? [];

  return (
    <Card className="flex flex-col gap-(--gap-toolbar)">
      <div>
        <SectionHeading>The end of a year</SectionHeading>
        <p className="text-sm" style={muted}>
          Empties this year's income and expenses into what the business has
          kept, and locks the year so the figures stay what they were.
        </p>
      </div>

      <Toolbar>
        <Field label="Last day of the year">
          <Input
            type="date"
            value={endsOn}
            onChange={(e) => setEndsOn(e.target.value)}
          />
        </Field>
        <Button
          disabled={close.isPending || !preview.data}
          needs={{ bookkeeping: ["update"] }}
          onClick={() => close.mutate()}
        >
          {close.isPending ? "Closing…" : "Close the year"}
        </Button>
        <span style={muted}>
          {preview.data
            ? preview.data.retainedCents >= 0
              ? `${formatMoney(preview.data.retainedCents)} would go to what the business has kept.`
              : `${formatMoney(-preview.data.retainedCents)} would come off what the business has kept.`
            : preview.error
              ? ""
              : "Pick the last day of the year to see what it comes to."}
        </span>
      </Toolbar>
      {preview.error ? <ErrorNote error={preview.error} /> : null}
      {close.error ? <ErrorNote error={close.error} /> : null}

      {closed.length > 0 ? (
        <ul className="flex flex-col gap-(--gap-tight) text-sm">
          {closed.map((year) => (
            <li key={year.id} className="flex justify-between">
              <span style={muted}>Closed to {formatDate(year.endsOn)}</span>
              {/**
               * An accountant coming back with a change is ordinary. Reopening
               * reverses the closing entry rather than deleting it, so the
               * balance sheet that was printed and signed still has something
               * behind it.
               */}
              <MenuItem
                className="text-xs link-muted w-auto p-0"
                needs={{ bookkeeping: ["update"] }}
                disabled={reopen.isPending}
                onClick={() => reopen.mutate(year.endsOn)}
              >
                reopen
              </MenuItem>
            </li>
          ))}
        </ul>
      ) : null}
      {reopen.error ? <ErrorNote error={reopen.error} /> : null}
      {years.error ? <ErrorNote error={years.error} /> : null}
    </Card>
  );
}

function ClosingTheBooks() {
  const qc = useQueryClient();
  const [draft, setDraft] = useState<string | null>(null);

  const period = useQuery({
    queryKey: ["accounting-period"],
    queryFn: () =>
      api<{ closedThrough: string | null }>("/api/accounting/period"),
  });

  const save = useMutation({
    mutationFn: (closedThrough: string | null) =>
      api("/api/accounting/period", {
        method: "PUT",
        body: JSON.stringify({ closedThrough }),
      }),
    onSuccess: () => {
      setDraft(null);
      qc.invalidateQueries({ queryKey: ["accounting-period"] });
    },
  });

  const closed = period.data?.closedThrough ?? null;
  const value = draft ?? closed ?? "";

  return (
    <Card>
      <SectionHeading>Closing the books</SectionHeading>
      <p className="mb-3 text-sm" style={muted}>
        {closed
          ? `Everything on or before ${formatDate(closed)} is closed. Nothing can be posted into it — no invoice, no payment, no expense — until the date is moved.`
          : "Nothing is closed. Anybody who can raise an invoice can post into a month you have already reported on, and nothing will say so."}
      </p>
      {/* `PUT /api/accounting/period` asks `bookkeeping:["update"]`; the
          date was live for a reader who could not move it. */}
      <Writable needs={{ bookkeeping: ["update"] }}>
        <Toolbar>
          <Field label="Closed through">
            <Input
              type="date"
              max={ui.businessToday()}
              value={value}
              onChange={(e) => setDraft(e.target.value)}
            />
          </Field>
          <Button
            needs={{ bookkeeping: ["update"] }}
            onClick={() => save.mutate(value || null)}
            disabled={save.isPending || value === (closed ?? "")}
          >
            {save.isPending ? "Saving…" : "Close to this date"}
          </Button>
          {closed ? (
            <Button
              variant="secondary"
              needs={{ bookkeeping: ["update"] }}
              onClick={() => save.mutate(null)}
              disabled={save.isPending}
            >
              Reopen
            </Button>
          ) : null}
        </Toolbar>
      </Writable>
      {/*
        Reopening is offered rather than hidden. An accountant asking for a
        correction in a closed month has to be possible, or the lock becomes
        something people avoid setting in the first place.
      */}
      {save.error ? <ErrorNote error={save.error} /> : null}
    </Card>
  );
}

/**
 * The reports that nothing could open.
 *
 * Seven further reports are built. Three reached a screen — cash flow, trial
 * balance and who owes us, all on the dashboard — and four did not: what tax
 * is owed, where the money goes by category, who this business owes, and the
 * ledger as a file. Every one of them was written and tested against its
 * numbers.
 *
 * The tax summary is the one that matters most. It is what a return is filed
 * from, and a business could not open it.
 */
type TaxSummary = {
  chargedCents: number;
  reclaimedCents: number;
  dueCents: number;
};

/**
 * What the report actually returns.
 *
 * `balanceCents`, not `cents`. Getting the name wrong put "$NaN" beside every
 * account on the screen — the route was right, the arithmetic was right, and
 * the only thing wrong was what this file expected to read. No test could see
 * it: a wrong property name on a correctly typed `unknown` response is
 * invisible until somebody looks at the page.
 */
type CategoryTotals = {
  income: AccountTotal[];
  expenses: AccountTotal[];
};

type AccountTotal = {
  accountId: string;
  code: string;
  name: string;
  balanceCents: number;
};

type Payable = {
  bills: {
    id: string;
    number: string | null;
    vendorName: string | null;
    dueDate: string | null;
    balanceDue: number;
    ageDays: number;
  }[];
  aging: {
    current: number;
    days30: number;
    days60: number;
    days90plus: number;
  };
  totalCents: number;
  /**
   * What was left off, in a sentence the screen prints as it stands.
   *
   * The report answers with a page of rows now — six thousand outstanding
   * bills is a megabyte and a half of JSON for a table nobody scrolls — and a
   * cap nobody is told about is the same thing as a wrong answer. The figures
   * above it still cover every bill.
   */
  notice: string | null;
};

/**
 * The three no screen fetched.
 *
 * `/api/reports/cash-flow`, `/api/reports/trial-balance` and
 * `/api/reports/accounts-receivable` have existed, tested and permission-
 * guarded, since these reports went in. Nothing in this bundle called any of
 * them, so a business had three reports it could not open — and aged
 * *payables* had a table on this very screen while aged receivables, the one a
 * business chases money with, did not. Found 2026-09-28.
 */
type CashFlow = { inCents: number; outCents: number; netCents: number };

type TrialBalance = {
  accounts: {
    code: string;
    name: string;
    type: string;
    debitCents: number;
    creditCents: number;
    netCents: number;
  }[];
  debitCents: number;
  creditCents: number;
  balanced: boolean;
};

/** The mirror of `Payable`, for money owed *to* the business. */
type Receivable = {
  invoices: {
    invoiceId: string;
    number: string;
    customerName: string | null;
    currency: string;
    dueDate: string | null;
    balanceDue: number;
    ageDays: number;
  }[];
  aging: Payable["aging"];
  totalCents: number;
  notice: string | null;
};

const AGE_BUCKETS: [keyof Payable["aging"], string][] = [
  ["current", "Not yet due"],
  ["days30", "1–30 days"],
  ["days60", "31–60 days"],
  ["days90plus", "Over 60 days"],
];

export function Reports() {
  const [from, setFrom] = useState(`${ui.businessToday().slice(0, 4)}-01-01`);
  const [to, setTo] = useState(ui.businessToday());
  const range = `from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`;

  const tax = useQuery({
    queryKey: ["tax-summary", from, to],
    queryFn: () => api<TaxSummary>(`/api/reports/tax-summary?${range}`),
  });
  /**
   * The nine boxes of a UK VAT return.
   *
   * Beside the tax summary rather than instead of it: the summary answers "what
   * is owed", and this is the form somebody signs. A business wants to see the
   * boxes it is going to attest to, in a form it can disagree with, before
   * anything is filed.
   */
  const vat = useQuery({
    queryKey: ["vat-return", from, to],
    queryFn: () =>
      api<{
        boxes: Record<string, number>;
        asSubmitted: Record<string, number>;
        notCovered: string[];
      }>(`/api/reports/vat-return?${range}`),
  });
  const categories = useQuery({
    queryKey: ["by-category", from, to],
    queryFn: () => api<CategoryTotals>(`/api/reports/by-category?${range}`),
  });
  const payable = useQuery({
    queryKey: ["accounts-payable"],
    queryFn: () => api<Payable>("/api/reports/accounts-payable"),
  });
  const receivable = useQuery({
    queryKey: ["accounts-receivable"],
    queryFn: () => api<Receivable>("/api/reports/accounts-receivable"),
  });
  const cash = useQuery({
    queryKey: ["cash-flow", from, to],
    queryFn: () => api<CashFlow>(`/api/reports/cash-flow?${range}`),
  });
  const trial = useQuery({
    queryKey: ["trial-balance", from, to],
    queryFn: () => api<TrialBalance>(`/api/reports/trial-balance?${range}`),
  });

  return (
    <Page>
      <Card>
        <div className="grid gap-(--gap-toolbar) sm:grid-cols-[minmax(0,10rem)_minmax(0,10rem)_auto] sm:items-end">
          <Field label="From">
            <Input
              type="date"
              value={from}
              onChange={(e) => setFrom(e.target.value)}
            />
          </Field>
          <Field label="To">
            <Input
              type="date"
              value={to}
              onChange={(e) => setTo(e.target.value)}
            />
          </Field>
          {/* A plain link, not a fetch: the response is a file with its own
              filename, and the browser already knows how to save one. */}
          <a className="link text-sm" href={`/api/reports/export.csv?${range}`}>
            Download the ledger as a spreadsheet
          </a>
        </div>
        <p className="mt-2 text-xs" style={muted}>
          Every entry between those dates, with its account and its side. What
          an accountant asks for when the answer cannot be “log in to our
          thing”.
        </p>
      </Card>

      <Card>
        <SectionHeading>Tax</SectionHeading>
        {tax.isLoading ? <Loading /> : null}
        {tax.error ? <ErrorNote error={tax.error} /> : null}
        {tax.data ? (
          <>
            <div className="grid gap-(--gap-toolbar) sm:grid-cols-3">
              <Figure label="Charged on sales" cents={tax.data.chargedCents} />
              <Figure
                label="Reclaimed on purchases"
                cents={tax.data.reclaimedCents}
              />
              <Figure label="Owed" cents={tax.data.dueCents} emphasise />
            </div>
            <p className="mt-2 text-xs" style={muted}>
              Read from the tax account in the ledger over the dates above, not
              recomputed from invoices — so it agrees with the books rather than
              with a second opinion about them. Check it against the return
              before filing.
            </p>
          </>
        ) : null}
      </Card>

      <Card>
        <SectionHeading>VAT return</SectionHeading>
        {vat.isLoading ? <Loading /> : null}
        {vat.error ? <ErrorNote error={vat.error} /> : null}
        {vat.data ? (
          <>
            <p className="mb-2 text-xs" style={muted}>
              The nine boxes for the dates above, as HMRC numbers them. Check
              them before you file — this is a declaration you are liable for.
            </p>
            <Table
              headers={["Box", "What it is", { label: "Amount", money: true }]}
            >
              {[
                ["1", "VAT due on sales", vat.data.boxes.vatDueSales],
                [
                  "2",
                  "VAT due on EU acquisitions",
                  vat.data.boxes.vatDueAcquisitions,
                ],
                ["3", "Total VAT due", vat.data.boxes.totalVatDue],
                [
                  "4",
                  "VAT reclaimed on purchases",
                  vat.data.boxes.vatReclaimedCurrPeriod,
                ],
                ["5", "Net VAT to pay or reclaim", vat.data.boxes.netVatDue],
                [
                  "6",
                  "Total sales, excluding VAT",
                  vat.data.boxes.totalValueSalesExVAT,
                ],
                [
                  "7",
                  "Total purchases, excluding VAT",
                  vat.data.boxes.totalValuePurchasesExVAT,
                ],
                [
                  "8",
                  "Supplies to the EU",
                  vat.data.boxes.totalValueGoodsSuppliedExVAT,
                ],
                [
                  "9",
                  "Acquisitions from the EU",
                  vat.data.boxes.totalAcquisitionsExVAT,
                ],
              ].map(([box, label, cents]) => (
                <Row key={String(box)}>
                  <td style={muted}>{box}</td>
                  <td>{label}</td>
                  <td className="money">{formatMoney(Number(cents))}</td>
                </Row>
              ))}
            </Table>
            {/*
              Said with the numbers rather than in documentation nobody opens.
              A business that needs boxes 2, 8 or 9 has to know these are zero
              because nothing filled them in — not because the answer is nought.
            */}
            {vat.data.notCovered.map((note) => (
              <p key={note} className="mt-2 text-xs" style={muted}>
                {note}
              </p>
            ))}
          </>
        ) : null}
      </Card>

      <Card>
        <SectionHeading>Where the money goes</SectionHeading>
        {categories.isLoading ? <Loading /> : null}
        {categories.error ? <ErrorNote error={categories.error} /> : null}
        {categories.data ? (
          <>
            <Breakdown title="Income" rows={categories.data.income} />
            <Breakdown title="Expenses" rows={categories.data.expenses} />
          </>
        ) : null}
      </Card>

      {/*
       * Money in, money out, and the difference.
       *
       * Beside the P&L rather than instead of it: profit is what was earned
       * and this is what moved. A business is solvent or not on the second
       * one, and a profitable month with nothing in the bank is exactly the
       * month somebody needs to see both figures on one screen.
       */}
      <Card>
        <SectionHeading>Cash in and out</SectionHeading>
        {cash.isLoading ? <Loading /> : null}
        {cash.error ? <ErrorNote error={cash.error} /> : null}
        {cash.data ? (
          <div className="grid gap-(--gap-toolbar) sm:grid-cols-3">
            <Figure label="In" cents={cash.data.inCents} />
            <Figure label="Out" cents={cash.data.outCents} />
            <Figure label="Net" cents={cash.data.netCents} />
          </div>
        ) : null}
        <p className="mt-2 text-xs" style={muted}>
          Every cash and bank account, over the dates above. Not the same
          question as profit: an invoice raised in March and paid in May is
          March's profit and May's cash.
        </p>
      </Card>

      {/*
       * The check an accountant runs first.
       *
       * Every account with what it was debited and credited, and the two
       * totals underneath. They agree or the books are wrong, and a business
       * that can see that for itself does not have to take our word for it.
       */}
      <Card>
        <SectionHeading>Trial balance</SectionHeading>
        {trial.isLoading ? <Loading /> : null}
        {trial.error ? <ErrorNote error={trial.error} /> : null}
        {trial.data ? (
          trial.data.accounts.length === 0 ? (
            <Empty title="Nothing posted in these dates">
              Every account that moved between the dates above appears here.
            </Empty>
          ) : (
            <>
              <Table
                headers={[
                  "Code",
                  "Account",
                  { label: "Debit", money: true },
                  { label: "Credit", money: true },
                ]}
              >
                {trial.data.accounts.map((account) => (
                  <Row key={account.code}>
                    <td className="px-3 py-2 tabular-nums">{account.code}</td>
                    <td className="px-3 py-2">{account.name}</td>
                    <td className="px-3 py-2 text-right tabular-nums">
                      {account.debitCents
                        ? formatMoney(account.debitCents)
                        : "—"}
                    </td>
                    <td className="px-3 py-2 text-right tabular-nums">
                      {account.creditCents
                        ? formatMoney(account.creditCents)
                        : "—"}
                    </td>
                  </Row>
                ))}
              </Table>
              <div className="mt-3 grid gap-(--gap-toolbar) sm:grid-cols-3">
                <Figure label="Total debits" cents={trial.data.debitCents} />
                <Figure label="Total credits" cents={trial.data.creditCents} />
                <div className="flex flex-col justify-end">
                  <p className="text-sm" style={muted}>
                    {trial.data.balanced
                      ? "The two sides agree, which is what they have to do."
                      : "The two sides do not agree. Something was posted unbalanced — tell us, because this should not be possible."}
                  </p>
                </div>
              </div>
            </>
          )
        ) : null}
      </Card>

      {/*
       * What is owed to this business, and how long it has been owed.
       *
       * The mirror of the panel below it, which has been here all along —
       * aged payables had a table and aged receivables, the one a business
       * chases money with, had a route and no screen.
       */}
      <Card>
        <SectionHeading>What is owed to this business</SectionHeading>
        {receivable.isLoading ? <Loading /> : null}
        {receivable.error ? <ErrorNote error={receivable.error} /> : null}
        {receivable.data ? (
          receivable.data.invoices.length === 0 ? (
            <Empty title="Nothing outstanding">
              Invoices with a balance appear here, oldest first.
            </Empty>
          ) : (
            <>
              <div className="mb-3 grid gap-(--gap-toolbar) sm:grid-cols-4">
                {AGE_BUCKETS.map(([key, label]) => (
                  <Figure
                    key={key}
                    label={label}
                    cents={receivable.data.aging[key]}
                  />
                ))}
              </div>
              <Table
                headers={[
                  "Invoice",
                  "Customer",
                  "Due",
                  { label: "Outstanding", money: true },
                  "Age",
                ]}
              >
                {receivable.data.invoices.map((invoice) => (
                  <Row key={invoice.invoiceId}>
                    <td className="px-3 py-2">{invoice.number}</td>
                    <td className="px-3 py-2">{invoice.customerName ?? "—"}</td>
                    <td className="px-3 py-2">
                      {invoice.dueDate ? formatDate(invoice.dueDate) : "—"}
                    </td>
                    <td className="px-3 py-2 text-right tabular-nums">
                      {formatMoney(invoice.balanceDue, invoice.currency)}
                    </td>
                    <td className="px-3 py-2">
                      {invoice.ageDays > 0 ? `${invoice.ageDays} days` : "—"}
                    </td>
                  </Row>
                ))}
              </Table>
              {receivable.data.notice ? (
                <p className="mt-2 text-xs" style={muted}>
                  {receivable.data.notice}
                </p>
              ) : null}
            </>
          )
        ) : null}
      </Card>

      <Card>
        <SectionHeading>What this business owes</SectionHeading>
        {payable.isLoading ? <Loading /> : null}
        {payable.error ? <ErrorNote error={payable.error} /> : null}
        {payable.data ? (
          payable.data.bills.length === 0 ? (
            <Empty title="Nothing outstanding">
              Approved bills with a balance appear here, oldest first.
            </Empty>
          ) : (
            <>
              <div className="mb-3 grid gap-(--gap-toolbar) sm:grid-cols-4">
                {AGE_BUCKETS.map(([key, label]) => (
                  <Figure
                    key={key}
                    label={label}
                    cents={payable.data.aging[key]}
                  />
                ))}
              </div>
              <Table
                headers={[
                  "Bill",
                  "Supplier",
                  "Due",
                  { label: "Outstanding", money: true },
                  "Age",
                ]}
              >
                {payable.data.bills.map((bill) => (
                  <Row key={bill.id}>
                    <td className="px-3 py-2">{bill.number ?? "—"}</td>
                    <td className="px-3 py-2">{bill.vendorName ?? "—"}</td>
                    <td className="px-3 py-2">
                      {bill.dueDate ? formatDate(bill.dueDate) : "—"}
                    </td>
                    <td className="px-3 py-2 text-right tabular-nums">
                      {formatMoney(bill.balanceDue)}
                    </td>
                    <td className="px-3 py-2">
                      {bill.ageDays > 0 ? `${bill.ageDays} days` : "—"}
                    </td>
                  </Row>
                ))}
              </Table>
              {payable.data.notice ? (
                <p className="mt-2 text-xs" style={muted}>
                  {payable.data.notice}
                </p>
              ) : null}
            </>
          )
        ) : null}
      </Card>
    </Page>
  );
}

/** One figure, in the shape the summary screen uses. */
function Figure({
  label,
  cents,
  emphasise,
}: {
  label: string;
  cents: number;
  emphasise?: boolean;
}) {
  return (
    <Card>
      <p className="text-xs" style={muted}>
        {label}
      </p>
      <p
        className={
          emphasise
            ? "font-semibold text-xl tabular-nums"
            : "text-lg tabular-nums"
        }
      >
        {formatMoney(cents)}
      </p>
    </Card>
  );
}

function Breakdown({ title, rows }: { title: string; rows: AccountTotal[] }) {
  if (rows.length === 0) {
    return (
      <p className="mb-2 text-sm" style={muted}>
        No {title.toLowerCase()} in this period.
      </p>
    );
  }
  return (
    <div className="mb-3">
      <SectionHeading level={3}>{title}</SectionHeading>
      <Table headers={["Account", { label: "Total", money: true }]}>
        {rows.map((row) => (
          <Row key={row.code}>
            <td className="px-3 py-2">
              <span style={muted}>{row.code}</span> {row.name}
            </td>
            <td className="px-3 py-2 text-right tabular-nums">
              {formatMoney(row.balanceCents)}
            </td>
          </Row>
        ))}
      </Table>
    </div>
  );
}

export function TaxAndCurrency() {
  const qc = useQueryClient();
  // Null until somebody picks one; until then it follows the business.
  const [picked, setRegime] = useState<string | null>(null);
  const [code, setCode] = useState("");
  const [rate, setRate] = useState("");
  const [base, setBaseDraft] = useState("");

  const taxes = useQuery({
    queryKey: ["invoicing-taxes"],
    queryFn: () => api<{ taxes: BookTax[] }>("/api/invoicing/taxes"),
  });
  const currencies = useQuery({
    queryKey: ["currencies"],
    queryFn: () =>
      api<{ baseCurrency: string; rates: Rate[] }>(
        "/api/accounting/currencies",
      ),
  });

  /**
   * The regimes on offer, and what each of them would add.
   *
   * Pressing "Add these rates" used to be blind: a business chose a country
   * and found out what it had bought afterwards, on another screen. The route
   * that answers both questions has always existed and nothing called it.
   *
   * No error branch for it, though: the regimes fill a dropdown and the table
   * below previews what the button would add. Both are rates we ship, not
   * anything this business has recorded, so an empty one states nothing about
   * them — and the button disables itself while there is no answer.
   */
  const presets = useQuery({
    queryKey: ["tax-presets"],
    queryFn: () =>
      api<{ regimes: string[]; presets: Record<string, TaxPreset[]> }>(
        "/api/accounting/taxes/presets",
      ),
  });

  const install = useMutation({
    mutationFn: () =>
      api("/api/accounting/taxes/presets", {
        method: "POST",
        body: JSON.stringify({ regime }),
      }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["invoicing-taxes"] }),
  });

  const setFlag = useMutation({
    mutationFn: (input: { id: string; patch: Record<string, unknown> }) =>
      api(`/api/accounting/taxes/${input.id}`, {
        method: "PATCH",
        body: JSON.stringify(input.patch),
      }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["invoicing-taxes"] }),
  });

  /**
   * A retired rate, back in use.
   *
   * This screen listed only the rates in use and nothing else here said a
   * retired one existed, so a rate retired by mistake looked deleted. The
   * switch is invoicing's — it decides what a line may pick — so this asks
   * its route and its permission.
   */
  const bringBack = useMutation({
    mutationFn: (id: string) =>
      api(`/api/invoicing/taxes/${id}`, {
        method: "PATCH",
        body: JSON.stringify({ active: true }),
      }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["invoicing-taxes"] }),
  });

  const addRate = useMutation({
    mutationFn: () => {
      // Typed as a rate, stored in millionths: 1.0925 → 1_092_500. Read as
      // that whole number, and refused here too rather than sent as nothing.
      const typed = money.read(rate, "rate");
      if ("reason" in typed) throw new Error(typed.reason);
      return api("/api/accounting/currencies", {
        method: "POST",
        body: JSON.stringify({
          code: code.trim().toUpperCase(),
          rateMicro: typed.value,
        }),
      });
    },
    onSuccess: () => {
      setCode("");
      setRate("");
      qc.invalidateQueries({ queryKey: ["currencies"] });
    },
  });

  /**
   * What the books are kept in.
   *
   * The screen has always *shown* the base currency and never let anybody set
   * it, so an instance kept its books in whatever it was created with. The
   * route refuses the change once anything is posted — reinterpreting entries
   * converted into the old currency would restate every report the business
   * has ever run — and that refusal is worth showing rather than hiding the
   * field, because "why can I not change this" has an answer.
   */
  const setBase = useMutation({
    mutationFn: () =>
      api("/api/accounting/currencies/base", {
        method: "PUT",
        body: JSON.stringify({ code: base.trim().toUpperCase() }),
      }),
    onSuccess: () => {
      setBaseDraft("");
      // Every figure on every report is denominated in it.
      qc.invalidateQueries();
    },
  });

  const meta = useQuery({
    queryKey: ["accounting", "business-regimes"],
    queryFn: () =>
      api<{ countryCode?: string; taxRegimes?: string[] }>("/api/_meta"),
  });
  /*
   * The 1099s are US paperwork: for a business in the US, or one filing US
   * sales tax from elsewhere. A business in York was offered them beside its
   * VAT. Nothing is shown until the answer comes back.
   */
  const usBusiness =
    meta.data?.countryCode === "US" ||
    Boolean(meta.data?.taxRegimes?.includes("us-sales-tax"));
  /*
   * Where you trade, from where the business is. It started on the United
   * Kingdom for everybody, so a business in Montreal that pressed Add without
   * reading the select got VAT at 20%.
   */
  const regime = picked ?? regimeOf(meta.data?.countryCode);

  const rows = (taxes.data?.taxes ?? []).filter((tax) => tax.active);
  const retired = (taxes.data?.taxes ?? []).filter((tax) => !tax.active);

  return (
    <Page>
      <BankPaymentsCard />

      {usBusiness ? <Contractors /> : null}

      <YearEnd />

      <ClosingTheBooks />

      <Card>
        <SectionHeading>Start from a regime's rates</SectionHeading>
        {/* The regime is only a choice for Add, which asks
            `bookkeeping:["create"]` — and only the button did. */}
        <Writable needs={{ bookkeeping: ["create"] }}>
          <Toolbar>
            <Field label="Where you trade">
              <Select
                value={regime}
                onChange={(e) => setRegime(e.target.value)}
              >
                {(presets.data?.regimes ?? []).map((code) => (
                  <option key={code} value={code}>
                    {REGIME_LABELS[code] ?? code}
                  </option>
                ))}
              </Select>
            </Field>
            <Button
              needs={{ bookkeeping: ["create"] }}
              onClick={() => install.mutate()}
              disabled={install.isPending || !presets.data}
            >
              Add these rates
            </Button>
          </Toolbar>
        </Writable>

        {/* What pressing that button will actually add. */}
        {presets.data?.presets[regime]?.length ? (
          <Table
            headers={["Rate", { label: "Percent", money: true }, "Category"]}
          >
            {(presets.data.presets[regime] ?? []).map((preset) => (
              <Row key={preset.name}>
                <td className="py-2">
                  {preset.name}
                  {preset.description ? (
                    <span className="block text-xs" style={muted}>
                      {preset.description}
                    </span>
                  ) : null}
                  {preset.appliesTo || preset.recoverable !== undefined ? (
                    <span className="block text-xs" style={muted}>
                      {[
                        preset.appliesTo
                          ? `charged on ${preset.appliesTo}`
                          : "",
                        preset.recoverable === undefined
                          ? ""
                          : preset.recoverable
                            ? "reclaimable"
                            : "not reclaimable",
                      ]
                        .filter(Boolean)
                        .join(" · ")}
                    </span>
                  ) : null}
                </td>
                <td className="money">{asPercentPpm(preset.ratePpm)}</td>
                <td style={muted}>{preset.categoryCode}</td>
              </Row>
            ))}
          </Table>
        ) : null}

        <p className="mt-2 text-xs" style={muted}>
          Rates move, so these are a starting point you edit — nothing is ever
          added twice, one you retired comes back, and US sales tax has no
          national figure to ship.
        </p>
        {install.error ? <ErrorNote error={install.error} /> : null}
      </Card>

      {taxes.isLoading ? <Loading /> : null}
      {taxes.error ? <ErrorNote error={taxes.error} /> : null}
      {rows.length === 0 ? (
        <Empty title="No tax rates yet">
          Add a regime's rates above, or write your own on the invoice settings
          screen.
        </Empty>
      ) : (
        <Table
          headers={[
            "Rate",
            "Charged on",
            "Comes back",
            "Compound",
            "Withheld",
            "Where",
          ]}
        >
          {rows.map((tax) => (
            <Row key={tax.id}>
              <td className="py-2">
                <span className="font-medium">{tax.name}</span>{" "}
                <span style={muted}>
                  {asPercentPpm(tax.ratePpm ?? tax.rateBp * 100)}
                </span>
              </td>
              <td>
                <Select
                  value={tax.appliesTo}
                  needs={{ bookkeeping: ["update"] }}
                  aria-label={`What ${tax.name} applies to`}
                  onChange={(e) =>
                    setFlag.mutate({
                      id: tax.id,
                      patch: { appliesTo: e.target.value },
                    })
                  }
                >
                  <option value="both">sales and purchases</option>
                  <option value="sales">sales</option>
                  <option value="purchases">purchases</option>
                </Select>
              </td>
              <td>
                <input
                  type="checkbox"
                  aria-label={`${tax.name} comes back`}
                  disabled={!may("bookkeeping", "update")}
                  title={may("bookkeeping", "update") ? undefined : REFUSED}
                  checked={tax.recoverable}
                  onChange={(e) =>
                    setFlag.mutate({
                      id: tax.id,
                      patch: { recoverable: e.target.checked },
                    })
                  }
                />
              </td>
              <td>
                <input
                  type="checkbox"
                  aria-label={`${tax.name} is compound`}
                  disabled={!may("bookkeeping", "update")}
                  title={may("bookkeeping", "update") ? undefined : REFUSED}
                  checked={tax.compound}
                  onChange={(e) =>
                    setFlag.mutate({
                      id: tax.id,
                      patch: { compound: e.target.checked },
                    })
                  }
                />
              </td>
              <td>
                <input
                  type="checkbox"
                  aria-label={`${tax.name} is withheld`}
                  disabled={!may("bookkeeping", "update")}
                  title={may("bookkeeping", "update") ? undefined : REFUSED}
                  checked={tax.withholding}
                  onChange={(e) =>
                    setFlag.mutate({
                      id: tax.id,
                      patch: { withholding: e.target.checked },
                    })
                  }
                />
              </td>
              <td style={muted}>{tax.jurisdiction ?? "—"}</td>
            </Row>
          ))}
        </Table>
      )}
      {retired.length > 0 ? (
        <Card>
          <SectionHeading>Retired rates</SectionHeading>
          <p className="mb-2 text-sm" style={muted}>
            Off the line editor, kept for the documents that used them. Bring
            one back and it is offered again.
          </p>
          <ul className="text-sm">
            {retired.map((tax) => (
              <li key={tax.id} className="flex items-center gap-3 py-1">
                <span>
                  {tax.name}{" "}
                  <span style={muted}>
                    {asPercentPpm(tax.ratePpm ?? tax.rateBp * 100)}
                  </span>
                </span>
                <MenuItem
                  needs={{ invoicing: ["update"] }}
                  className="text-sm link-muted"
                  aria-label={`Bring back the ${tax.name} rate`}
                  onClick={() => bringBack.mutate(tax.id)}
                >
                  Bring back
                </MenuItem>
              </li>
            ))}
          </ul>
          {bringBack.error ? <ErrorNote error={bringBack.error} /> : null}
        </Card>
      ) : null}
      <p className="text-xs" style={muted}>
        "Comes back" is what separates VAT and GST from US sales tax: tax you
        reclaim on a purchase is a debit against what you owe, and tax you
        cannot is part of what the thing cost.
      </p>
      {setFlag.error ? <ErrorNote error={setFlag.error} /> : null}

      <Card>
        <SectionHeading>
          Currency — the books are kept in{" "}
          {currencies.data?.baseCurrency ?? "…"}
        </SectionHeading>
        {/* `PUT /api/accounting/currencies/base` asks `bookkeeping:["update"]`
            and recording a rate `["create"]`; both boxes asked nothing. */}
        <Writable needs={{ bookkeeping: ["update"] }}>
          <div className="mb-3 grid gap-(--gap-toolbar) sm:grid-cols-[minmax(0,8rem)_auto] sm:items-end">
            <Field
              label="Keep the books in"
              hint="Three letters, and only before anything is posted."
            >
              <Input
                value={base}
                onChange={(e) => setBaseDraft(e.target.value)}
                placeholder={currencies.data?.baseCurrency ?? "GBP"}
                maxLength={3}
              />
            </Field>
            <div className="flex items-end">
              <Button
                needs={{ bookkeeping: ["update"] }}
                onClick={() => setBase.mutate()}
                disabled={setBase.isPending || base.trim().length !== 3}
              >
                {setBase.isPending ? "Changing…" : "Change"}
              </Button>
            </div>
          </div>
        </Writable>
        {setBase.error ? <ErrorNote error={setBase.error} /> : null}
        <Writable needs={{ bookkeeping: ["create"] }}>
          <div className="grid gap-(--gap-toolbar) sm:grid-cols-[minmax(0,8rem)_minmax(0,10rem)_auto]">
            <Field label="Currency">
              <Input
                value={code}
                onChange={(e) => setCode(e.target.value)}
                placeholder="EUR"
                maxLength={3}
              />
            </Field>
            <Field
              label={`1 unit is worth (${currencies.data?.baseCurrency ?? ""})`}
            >
              <Input
                figure="rate"
                placeholder="1.085000"
                value={rate}
                onChange={(e) => setRate(e.target.value)}
              />
            </Field>
            <div className="flex items-end">
              <Button
                needs={{ bookkeeping: ["create"] }}
                onClick={() => addRate.mutate()}
                disabled={
                  addRate.isPending ||
                  !code ||
                  !rate ||
                  money.problem(rate, "rate") !== undefined
                }
              >
                Record rate
              </Button>
            </div>
          </div>
        </Writable>
        <p className="mt-2 text-xs" style={muted}>
          A document is converted at the rate recorded on or before its own
          date, so last year's accounts do not change when a rate does.
        </p>
        {addRate.error ? <ErrorNote error={addRate.error} /> : null}
      </Card>

      {currencies.data && currencies.data.rates.length > 0 ? (
        <Table headers={["Currency", { label: "Rate", money: false }, "As at"]}>
          {currencies.data.rates.map((r) => (
            <Row key={r.id}>
              <td className="py-2 font-medium">{r.code}</td>
              <td>{(r.rateMicro / 1_000_000).toFixed(6)}</td>
              <td style={muted}>{formatDate(r.asOf)}</td>
            </Row>
          ))}
        </Table>
      ) : null}
    </Page>
  );
}
