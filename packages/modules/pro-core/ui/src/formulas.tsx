import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { api, registerScreen, ui } from "./runtime";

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
  PageSubtitle,
  Row,
  SectionHeading,
  Select,
  Table,
  Toolbar,
  Warning,
  formatMoney,
  muted,
} = ui;

/**
 * Fields a business works out instead of typing.
 *
 * Built out of dropdowns, and that is the security design rather than a
 * limitation of the screen: nothing anybody types here is ever an expression.
 * A formula is a small tree of choices — a number, a field, another formula,
 * one of four operations, or the days since a date — and the server accepts
 * only that shape. There is no text to evaluate, on a machine holding other
 * businesses' books.
 *
 * Three things the page has to make plain, because they are what people get
 * wrong about computed fields:
 *
 * - **Everything is a whole number.** Money is cents, so a weighted value is
 *   written as "× 30 ÷ 100" rather than "× 0.3", and comes back exact.
 * - **Division rounds**, to the nearest whole number, at the step it happens.
 * - **A formula that cannot be worked out says so.** The preview below is the
 *   honest answer to "what will this show" — a dash and a reason, against real
 *   records, before anybody else sees it on a screen.
 */

type Kind = "money" | "whole" | "days";

interface Expr {
  op: string;
  value?: number;
  name?: string;
  field?: string;
  left?: Expr;
  right?: Expr;
}

interface Formula {
  id?: string;
  subject: string;
  key: string;
  label: string;
  result: Kind;
  expression: Expr;
}

interface Choice {
  name: string;
  label: string;
  kind?: string;
}

interface Available {
  [subject: string]: { fields: Choice[]; custom: Choice[] };
}

interface Computed {
  value: number | null;
  kind: Kind;
  reason?: string;
}

const SUBJECTS = [
  { value: "deal", label: "Deals" },
  { value: "contact", label: "Contacts" },
  { value: "company", label: "Companies" },
];

const OPS: Record<string, string> = {
  add: "+",
  subtract: "−",
  multiply: "×",
  divide: "÷",
};

const RESULTS = [
  { value: "money", label: "Money" },
  { value: "whole", label: "A number" },
  { value: "days", label: "Days" },
];

/** What one answer looks like once it is a number rather than a calculation. */
function shown(computed: Computed | undefined): string {
  if (!computed || computed.value === null) return "—";
  if (computed.kind === "money") return formatMoney(computed.value);
  if (computed.kind === "days") {
    return computed.value === 1 ? "1 day" : `${computed.value} days`;
  }
  return String(computed.value);
}

/**
 * One operand, as the token the dropdown carries.
 *
 * `field:amountCents`, `custom:probability`, `formula:weighted`,
 * `days:lastSeenAt`, or `number` with the box beside it. One string rather
 * than three pieces of state, because the whole of this editor is choosing
 * from a list the server sent.
 */
function operandChoices(
  available: Available,
  subject: string,
  formulas: Formula[],
): { value: string; label: string }[] {
  const here = available[subject] ?? { fields: [], custom: [] };
  return [
    { value: "number", label: "A number I type" },
    ...here.fields
      .filter((f) => f.kind !== "date")
      .map((f) => ({ value: `field:${f.name}`, label: f.label })),
    ...here.fields
      .filter((f) => f.kind === "date")
      .map((f) => ({
        value: `days:${f.name}`,
        label: `Days since ${f.label.toLowerCase()}`,
      })),
    ...here.custom.map((f) => ({
      value: `custom:${f.name}`,
      label: `${f.label} (your field)`,
    })),
    ...formulas
      .filter((f) => f.subject === subject)
      .map((f) => ({
        value: `formula:${f.key}`,
        label: `${f.label} (formula)`,
      })),
  ];
}

function operandOf(token: string, typed: string): Expr {
  const [kind, name] = token.split(":");
  if (kind === "field") return { op: "field", name };
  if (kind === "custom") return { op: "custom", name };
  if (kind === "formula") return { op: "formula", name };
  if (kind === "days") return { op: "daysSince", field: name };
  return { op: "number", value: Number(typed) || 0 };
}

/** The tree read back as something somebody can check at a glance. */
function asWords(expr: Expr | undefined, labels: Map<string, string>): string {
  if (!expr) return "";
  if (expr.op === "number") return String(expr.value ?? 0);
  if (expr.op === "field")
    return labels.get(`field:${expr.name}`) ?? expr.name ?? "";
  if (expr.op === "custom")
    return labels.get(`custom:${expr.name}`) ?? expr.name ?? "";
  if (expr.op === "formula")
    return labels.get(`formula:${expr.name}`) ?? expr.name ?? "";
  if (expr.op === "daysSince") {
    return `days since ${(labels.get(`field:${expr.field}`) ?? expr.field ?? "").toLowerCase()}`;
  }
  return `(${asWords(expr.left, labels)} ${OPS[expr.op] ?? expr.op} ${asWords(expr.right, labels)})`;
}

function Formulas() {
  const client = useQueryClient();
  const [subject, setSubject] = useState("deal");
  const [label, setLabel] = useState("");
  const [result, setResult] = useState<Kind>("money");
  const [first, setFirst] = useState("number");
  const [firstNumber, setFirstNumber] = useState("0");
  const [op, setOp] = useState("");
  const [second, setSecond] = useState("number");
  const [secondNumber, setSecondNumber] = useState("0");
  const [op2, setOp2] = useState("");
  const [third, setThird] = useState("number");
  const [thirdNumber, setThirdNumber] = useState("0");
  const [said, setSaid] = useState<string | null>(null);

  const defined = useQuery({
    queryKey: ["crm-formulas"],
    queryFn: () =>
      api<{ formulas: Formula[]; available: Available }>("/api/crm/formulas"),
  });

  const values = useQuery({
    queryKey: ["crm-formula-values", subject],
    queryFn: () =>
      api<{
        formulas: { key: string; label: string; result: Kind }[];
        rows: { id: string; name: string; values: Record<string, Computed> }[];
        showing: number;
      }>(`/api/crm/formulas/values?subject=${subject}`),
  });

  const save = useMutation({
    mutationFn: (formulas: Formula[]) =>
      api<{ formulas: Formula[] }>("/api/crm/formulas", {
        method: "PUT",
        body: JSON.stringify({ formulas }),
      }),
    onSuccess: () => {
      setSaid(null);
      setLabel("");
      void client.invalidateQueries({ queryKey: ["crm-formulas"] });
      void client.invalidateQueries({ queryKey: ["crm-formula-values"] });
    },
    // The route's own sentence. `message` on a refused request is the
    // request line ("PUT /api/... failed"), which reached the screen.
    onError: (error: Error & { serverMessage?: string }) =>
      setSaid(error.serverMessage ?? "That did not work. Try again."),
  });

  if (defined.isLoading) return <Loading />;
  if (defined.error) return <ErrorNote error={defined.error} />;

  const all = defined.data?.formulas ?? [];
  const available = defined.data?.available ?? {};
  const choices = operandChoices(available, subject, all);
  const labels = new Map<string, string>([
    ...(available[subject]?.fields ?? []).map(
      (f) => [`field:${f.name}`, f.label] as [string, string],
    ),
    ...(available[subject]?.custom ?? []).map(
      (f) => [`custom:${f.name}`, f.label] as [string, string],
    ),
    ...all
      .filter((f) => f.subject === subject)
      .map((f) => [`formula:${f.key}`, f.label] as [string, string]),
  ]);

  const building = (): Expr => {
    let expr = operandOf(first, firstNumber);
    if (op) {
      expr = { op, left: expr, right: operandOf(second, secondNumber) };
      if (op2)
        expr = { op: op2, left: expr, right: operandOf(third, thirdNumber) };
    }
    return expr;
  };

  const add = () => {
    if (!label.trim()) {
      setSaid("Give the formula a name first.");
      return;
    }
    save.mutate([
      ...all,
      { subject, label: label.trim(), key: "", result, expression: building() },
    ]);
  };

  return (
    <Page>
      <PageSubtitle>
        A field worked out from the others — a deal's weighted value, the days
        since anybody last spoke to a contact. Worked out when it is read, so it
        is never a day out of date, and always a whole number: money in cents,
        so write "× 30 ÷ 100" rather than "× 0.3". Division rounds to the
        nearest whole number, and days are counted in UTC.
      </PageSubtitle>

      <Card className="flex flex-col gap-(--gap-toolbar)">
        <SectionHeading hint="Only somebody who can change the CRM's settings sees this page.">
          Add a formula
        </SectionHeading>
        <div className="grid gap-(--gap-toolbar) sm:grid-cols-4">
          <Field label="On">
            <Select
              value={subject}
              onChange={(e) => setSubject(e.currentTarget.value)}
            >
              {SUBJECTS.map((s) => (
                <option key={s.value} value={s.value}>
                  {s.label}
                </option>
              ))}
            </Select>
          </Field>
          <Field label="Called">
            <Input
              value={label}
              placeholder="Weighted value"
              onChange={(e) => setLabel(e.currentTarget.value)}
            />
          </Field>
          <Field label="Reads as">
            <Select
              value={result}
              onChange={(e) => setResult(e.currentTarget.value as Kind)}
            >
              {RESULTS.map((r) => (
                <option key={r.value} value={r.value}>
                  {r.label}
                </option>
              ))}
            </Select>
          </Field>
        </div>

        <div className="grid gap-(--gap-toolbar) sm:grid-cols-6 sm:items-end">
          <Field label="Take">
            <Select
              value={first}
              onChange={(e) => setFirst(e.currentTarget.value)}
            >
              {choices.map((choice) => (
                <option key={choice.value} value={choice.value}>
                  {choice.label}
                </option>
              ))}
            </Select>
          </Field>
          {first === "number" ? (
            <Field label="which is">
              <Input
                value={firstNumber}
                inputMode="numeric"
                onChange={(e) => setFirstNumber(e.currentTarget.value)}
              />
            </Field>
          ) : null}
          <Field label="then">
            <Select value={op} onChange={(e) => setOp(e.currentTarget.value)}>
              <option value="">nothing else</option>
              {Object.entries(OPS).map(([value, sign]) => (
                <option key={value} value={value}>
                  {sign}
                </option>
              ))}
            </Select>
          </Field>
          {op ? (
            <Field label="this">
              <Select
                value={second}
                onChange={(e) => setSecond(e.currentTarget.value)}
              >
                {choices.map((choice) => (
                  <option key={choice.value} value={choice.value}>
                    {choice.label}
                  </option>
                ))}
              </Select>
            </Field>
          ) : null}
          {op && second === "number" ? (
            <Field label="which is">
              <Input
                value={secondNumber}
                inputMode="numeric"
                onChange={(e) => setSecondNumber(e.currentTarget.value)}
              />
            </Field>
          ) : null}
          {op ? (
            <Field label="and then">
              <Select
                value={op2}
                onChange={(e) => setOp2(e.currentTarget.value)}
              >
                <option value="">nothing else</option>
                {Object.entries(OPS).map(([value, sign]) => (
                  <option key={value} value={value}>
                    {sign}
                  </option>
                ))}
              </Select>
            </Field>
          ) : null}
          {op2 ? (
            <Field label="this">
              <Select
                value={third}
                onChange={(e) => setThird(e.currentTarget.value)}
              >
                {choices.map((choice) => (
                  <option key={choice.value} value={choice.value}>
                    {choice.label}
                  </option>
                ))}
              </Select>
            </Field>
          ) : null}
          {op2 && third === "number" ? (
            <Field label="which is">
              <Input
                value={thirdNumber}
                inputMode="numeric"
                onChange={(e) => setThirdNumber(e.currentTarget.value)}
              />
            </Field>
          ) : null}
        </div>

        <p className="text-sm" style={muted}>
          {label.trim() || "This formula"} = {asWords(building(), labels)}
        </p>

        {/* `said` is already the sentence — the server's, or this screen's own
            "Give the formula a name first." Wrapping it in an `Error` for
            `ErrorNote` threw it away: that component reads `serverMessage`,
            finds none on a hand-made error, and prints "Something went wrong."
            over the top of the one instruction that would have helped. */}
        {said ? <Warning>{said}</Warning> : null}
        <Toolbar>
          <Button disabled={save.isPending} onClick={add}>
            {save.isPending ? "Saving…" : "Add it"}
          </Button>
        </Toolbar>
      </Card>

      <div className="flex flex-col gap-(--gap-toolbar)">
        <SectionHeading>What is defined</SectionHeading>
        {all.length === 0 ? (
          <Empty title="No formulas yet">
            Add one above and it appears against every record of that kind.
          </Empty>
        ) : (
          <Table headers={["On", "Called", "Works out", ""]}>
            {all.map((formula) => (
              <Row key={`${formula.subject}:${formula.key}`}>
                <td>{formula.subject}</td>
                <td>{formula.label}</td>
                <td>{asWords(formula.expression, labels)}</td>
                <td>
                  <ConfirmButton
                    title="Remove this formula"
                    message={`"${formula.label}" stops being worked out. Nothing else changes — a formula has never been stored against a record.`}
                    confirmLabel="Remove it"
                    danger
                    needs={{ crm: ["update"] }}
                    onConfirm={() =>
                      save.mutate(
                        all.filter(
                          (other) =>
                            !(
                              other.subject === formula.subject &&
                              other.key === formula.key
                            ),
                        ),
                      )
                    }
                  >
                    Remove
                  </ConfirmButton>
                </td>
              </Row>
            ))}
          </Table>
        )}
      </div>

      <div className="flex flex-col gap-(--gap-toolbar)">
        <SectionHeading
          hint={`The most recent ${values.data?.showing ?? 50} records, worked out now.`}
        >
          Against real records
        </SectionHeading>
        {values.isLoading ? <Loading /> : null}
        {values.error ? <ErrorNote error={values.error} /> : null}
        {values.data && values.data.formulas.length === 0 ? (
          <Empty title="Nothing to show yet">
            A formula on {subject}s will be worked out here against real
            records.
          </Empty>
        ) : null}
        {values.data && values.data.formulas.length > 0 ? (
          <Table
            headers={[
              "Record",
              ...values.data.formulas.map((f) => ({
                label: f.label,
                money: f.result === "money",
              })),
            ]}
          >
            {values.data.rows.map((row) => (
              <Row key={row.id}>
                <td>{row.name}</td>
                {(values.data?.formulas ?? []).map((formula) => (
                  <td key={formula.key}>
                    {shown(row.values[formula.key])}
                    {row.values[formula.key]?.reason ? (
                      <span className="ml-1 text-xs" style={muted}>
                        {row.values[formula.key]?.reason}
                      </span>
                    ) : null}
                  </td>
                ))}
              </Row>
            ))}
          </Table>
        ) : null}
      </div>
    </Page>
  );
}

registerScreen("crm-formulas", Formulas);
