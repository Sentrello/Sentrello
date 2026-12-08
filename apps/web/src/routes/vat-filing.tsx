import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { api } from "../lib/api";
import { hmrcClientContext } from "../lib/hmrc-client";
import { read, shown } from "../lib/money";
import {
  Button,
  booksCurrency,
  businessToday,
  Card,
  Empty,
  ErrorNote,
  Field,
  formatDate,
  formatMoney,
  Input,
  Loading,
  muted,
  Page,
  Row,
  SectionHeading,
  Select,
  Table,
  Toolbar,
} from "../lib/ui";

/**
 * Filing a VAT return to HMRC.
 *
 * A VAT return is a legal declaration. The person pressing the button is
 * confirming the figures are true and complete, they are liable for it, and it
 * **cannot be withdrawn**. So this screen is deliberately slower than it could
 * be: the figures are shown before anything can be sent, the declaration is a
 * separate act, and the wording is HMRC's rather than a cheerful paraphrase.
 */
type Status = {
  available: boolean;
  connected: boolean;
  vrn: string | null;
  sandbox: boolean;
  connectedAt: string | null;
};

type Obligation = {
  periodKey: string;
  start: string;
  end: string;
  due: string;
  status: string;
};

type VatScheme = {
  scheme: "standard" | "flat-rate";
  flatRatePpm: number | null;
  basis: "accrual" | "cash";
  /**
   * HMRC's thresholds, and the day somebody last read them off gov.uk.
   *
   * The route has sent these since it was written and this screen restated
   * them as prose, with the date typed in beside them — two places answering
   * one question, agreeing only until gov.uk moves a figure and somebody
   * updates one of the two. The sentence below is built from these now.
   */
  reference?: {
    checked: string;
    source: string;
    flatRate: {
      joinUnderCents: number;
      leaveOverCents: number;
      limitedCostRatePpm: number;
    };
    cash: { joinUnderCents: number; leaveOverCents: number };
  };
};

/** £150,000 from 15_000_000, the way a threshold is written down. */
const threshold = (cents: number) =>
  `£${(cents / 100).toLocaleString("en-GB", { maximumFractionDigits: 0 })}`;

/**
 * Which VAT scheme the return is computed under.
 *
 * Both schemes are elections a business makes with HMRC, so this asks rather
 * than infers — and the flat rate sector percentage in particular is typed in
 * from HMRC's table, because choosing the sector is the business's own call.
 */
function SchemeCard({
  current,
  onSaved,
}: {
  current: VatScheme;
  onSaved: () => void;
}) {
  const [scheme, setScheme] = useState<VatScheme["scheme"]>(current.scheme);
  const [basis, setBasis] = useState<VatScheme["basis"]>(current.basis);
  const [percent, setPercent] = useState(
    current.flatRatePpm === null ? "" : shown(current.flatRatePpm, "percent"),
  );
  // Entered as a percentage, carried in millionths. Null while it is empty
  // or cannot be read, and then Save is shut: "14,5" was fourteen percent.
  const typedRate = read(percent, "percent");
  const flatRatePpm = "value" in typedRate ? typedRate.value : null;

  const save = useMutation({
    mutationFn: () =>
      api("/api/accounting/vat-scheme", {
        method: "PUT",
        body: JSON.stringify({
          scheme,
          basis,
          // Entered as a percentage, carried in millionths: 14.5% is 145000.
          flatRatePpm: scheme === "flat-rate" ? flatRatePpm : null,
        }),
      }),
    onSuccess: onSaved,
  });

  return (
    <Card className="flex flex-col gap-(--gap-toolbar)">
      <div>
        <SectionHeading>Your VAT scheme</SectionHeading>
        <p className="text-sm" style={muted}>
          Set this to match what you have agreed with HMRC — the scheme you are
          on is your election, not something the software can work out.
        </p>
      </div>
      <Toolbar>
        <Field label="Scheme">
          <Select
            value={scheme}
            onChange={(e) =>
              setScheme(e.currentTarget.value as VatScheme["scheme"])
            }
          >
            <option value="standard">Standard</option>
            <option value="flat-rate">Flat Rate Scheme</option>
          </Select>
        </Field>
        <Field label="VAT counts when">
          <Select
            value={basis}
            onChange={(e) =>
              setBasis(e.currentTarget.value as VatScheme["basis"])
            }
          >
            <option value="accrual">The invoice is raised</option>
            <option value="cash">The money moves (cash accounting)</option>
          </Select>
        </Field>
        {scheme === "flat-rate" ? (
          <Field
            label="Your sector's flat rate, %"
            hint="From HMRC's sector table — your accountant will know it."
          >
            <Input
              value={percent}
              figure="percent"
              placeholder="14.5"
              onChange={(e) => setPercent(e.currentTarget.value)}
            />
          </Field>
        ) : null}
        <Button
          needs={{ bookkeeping: ["update"] }}
          onClick={() => save.mutate()}
          disabled={
            save.isPending || (scheme === "flat-rate" && flatRatePpm === null)
          }
        >
          Save
        </Button>
      </Toolbar>
      {current.reference ? (
        <p className="text-xs" style={muted}>
          Eligibility, per {current.reference.source} (checked{" "}
          {formatDate(current.reference.checked)}): the Flat Rate Scheme is open
          under {threshold(current.reference.flatRate.joinUnderCents)} of annual
          turnover excluding VAT and must be left above{" "}
          {threshold(current.reference.flatRate.leaveOverCents)} including VAT —
          and a limited cost business pays{" "}
          {current.reference.flatRate.limitedCostRatePpm / 10_000}% regardless
          of sector. Cash accounting is open up to{" "}
          {threshold(current.reference.cash.joinUnderCents)} and must be left
          above {threshold(current.reference.cash.leaveOverCents)}. Whether
          either applies to you is between you and HMRC.
        </p>
      ) : null}
      {save.error ? <ErrorNote error={save.error} /> : null}
    </Card>
  );
}

/** The nine boxes, in HMRC's order and HMRC's names for the figures. */
const VAT_BOXES: [string, string, string][] = [
  ["1", "VAT due on sales", "vatDueSales"],
  ["2", "VAT due on EU acquisitions", "vatDueAcquisitions"],
  ["3", "Total VAT due", "totalVatDue"],
  ["4", "VAT reclaimed on purchases", "vatReclaimedCurrPeriod"],
  ["5", "Net VAT to pay or reclaim", "netVatDue"],
  ["6", "Total sales, excluding VAT", "totalValueSalesExVAT"],
  ["7", "Total purchases, excluding VAT", "totalValuePurchasesExVAT"],
  ["8", "Supplies to the EU", "totalValueGoodsSuppliedExVAT"],
  ["9", "Acquisitions from the EU", "totalAcquisitionsExVAT"],
];

/** The calendar quarter before this one, as the dates a return covers. */
function lastQuarter(): { from: string; to: string } {
  // The business's today, read through UTC getters as the calendar day it is.
  const now = new Date(`${businessToday()}T00:00:00Z`);
  const q = Math.floor(now.getUTCMonth() / 3);
  const start = new Date(Date.UTC(now.getUTCFullYear(), (q - 1) * 3, 1));
  const end = new Date(Date.UTC(now.getUTCFullYear(), q * 3, 0));
  const day = (d: Date) => d.toISOString().slice(0, 10);
  return { from: day(start), to: day(end) };
}

/**
 * Whether the boxes are in pounds, which is the only thing HMRC takes.
 *
 * No currency named is read as pounds: that is a report still loading, and
 * the server refuses the filing itself whatever this says.
 */
const inPounds = (currency: string | undefined) =>
  currency === undefined || currency === "GBP";

/**
 * Under the boxes of books kept in something else, in place of the line
 * about whole pounds: that line is true of what HMRC receives and was being
 * printed under figures in euros.
 */
function NotInPounds({ currency }: { currency: string }) {
  return (
    <p className="text-xs" style={muted}>
      These figures are in {currency}, the currency your books are kept in, to
      the cent, and nothing here converts them. HMRC takes a return in pounds,
      with boxes 6 to 9 as whole pounds rounded down. Convert each box to pounds
      before you enter it in HMRC's online service, and round those four then.
    </p>
  );
}

type Figures = {
  /** The nine boxes as the books hold them, in the smallest unit. */
  boxes?: Record<string, number>;
  /** The same in the units HMRC takes: boxes 6 to 9 whole, rounded down. */
  asSubmitted: Record<string, number>;
  currency?: string;
};

/**
 * What a box shows, in the smallest unit of the books' currency.
 *
 * In pounds it is what HMRC receives, so boxes 6 to 9 are rounded down. That
 * rule is about pounds. Books kept in euros had €12,345.67 of sales shown as
 * €12,345.00, and a figure rounded before it is converted is converted wrong:
 * those show what the books hold, and are rounded once they are pounds.
 */
const boxCents = (figures: Figures | undefined, key: string): number =>
  inPounds(figures?.currency) || !figures?.boxes
    ? Math.round((figures?.asSubmitted[key] ?? 0) * 100)
    : Math.round(figures.boxes[key] ?? 0);

/**
 * The return itself, for an instance that cannot file it.
 *
 * Filing needs this instance registered with HMRC; working the return out
 * needs nothing but the books, and the accounting module has always computed
 * it. The screen said "you can still see the return under Reports", which is
 * `pro-accounting`'s screen, so a business in the UK without that module
 * never saw its own nine boxes. It sees them here, for whatever period it
 * says, and can copy them into HMRC's own service.
 */
function ReturnWithoutFiling() {
  return (
    <Page>
      <ReturnByHand
        why={
          "This instance is not registered with HMRC, so it cannot file the return for you: copy these figures into HMRC's online service, or ask whoever runs this server to register it."
        }
      />
    </Page>
  );
}

/**
 * The nine boxes for a period somebody chooses, to copy by hand.
 *
 * Also shown on an instance that could file and is not connected yet. That
 * state had the scheme and a "Sign in at HMRC" button and no figures at all:
 * the return was behind a connection that books kept in euros have no use
 * for, and that anybody else may not have made yet.
 */
function ReturnByHand({ why }: { why: string }) {
  const [period, setPeriod] = useState(lastQuarter);
  const figures = useQuery({
    queryKey: ["vat-return", period.from, period.to],
    enabled: Boolean(period.from && period.to),
    queryFn: () =>
      api<Figures & { notCovered: string[] }>(
        `/api/accounting/vat-return?from=${period.from}&to=${period.to}`,
      ),
  });
  return (
    <Card>
      <SectionHeading>Your VAT return</SectionHeading>
      <p className="text-sm" style={muted}>
        Worked out from your books for the period you choose. {why}
      </p>
      <Toolbar>
        <Field label="From">
          <Input
            type="date"
            value={period.from}
            onChange={(e) => setPeriod({ ...period, from: e.target.value })}
          />
        </Field>
        <Field label="To">
          <Input
            type="date"
            value={period.to}
            onChange={(e) => setPeriod({ ...period, to: e.target.value })}
          />
        </Field>
      </Toolbar>
      {figures.isLoading ? <Loading /> : null}
      {figures.error ? <ErrorNote error={figures.error} /> : null}
      {figures.data ? (
        <>
          <Table
            headers={["Box", "What it is", { label: "Amount", money: true }]}
          >
            {VAT_BOXES.map(([box, label, key]) => (
              <Row key={box}>
                <td style={muted}>{box}</td>
                <td>{label}</td>
                <td className="money">
                  {formatMoney(
                    boxCents(figures.data, key),
                    figures.data?.currency,
                  )}
                </td>
              </Row>
            ))}
          </Table>
          {inPounds(figures.data.currency) ? (
            <p className="text-xs" style={muted}>
              Boxes 6 to 9 are whole pounds, rounded down, as HMRC takes them.
            </p>
          ) : (
            <NotInPounds currency={figures.data.currency ?? ""} />
          )}
          {figures.data.notCovered.map((note) => (
            <p key={note} className="text-xs" style={muted}>
              {note}
            </p>
          ))}
        </>
      ) : null}
    </Card>
  );
}

/** Holding HMRC's tokens is an administrator's call; the server says so too. */
const CONNECTS_HMRC = { bookkeeping: ["update"], settings: ["update"] };

export function VatFiling() {
  const qc = useQueryClient();
  const [code, setCode] = useState("");
  const [vrn, setVrn] = useState("");
  const [chosen, setChosen] = useState<Obligation | null>(null);
  const [declared, setDeclared] = useState(false);

  const status = useQuery({
    queryKey: ["mtd"],
    queryFn: () => api<Status>("/api/accounting/mtd"),
  });

  const scheme = useQuery({
    queryKey: ["vat-scheme"],
    queryFn: () => api<VatScheme>("/api/accounting/vat-scheme"),
  });

  const authorise = useMutation({
    mutationFn: () =>
      api<{ url: string }>("/api/accounting/mtd/authorise", { method: "POST" }),
    onSuccess: (data) => window.open(data.url, "_blank", "noopener"),
  });

  const finish = useMutation({
    mutationFn: () =>
      api("/api/accounting/mtd/finish", {
        method: "POST",
        body: JSON.stringify({ code: code.trim(), vrn: vrn.trim() }),
      }),
    onSuccess: () => {
      setCode("");
      qc.invalidateQueries({ queryKey: ["mtd"] });
    },
  });

  /**
   * Forgetting the connection.
   *
   * Worth having for its own sake: a business selling up, changing accountant,
   * or simply uneasy about a stored authorisation should be able to end it from
   * here rather than only from HMRC's side. It removes the tokens and nothing
   * else — the returns already filed are HMRC's records now.
   */
  const disconnect = useMutation({
    mutationFn: () => api("/api/accounting/mtd", { method: "DELETE" }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["mtd"] }),
  });

  const obligations = useMutation({
    mutationFn: () =>
      api<{ obligations: Obligation[] }>("/api/accounting/mtd/obligations", {
        method: "POST",
        body: JSON.stringify({ client: hmrcClientContext() }),
      }),
  });

  /** The figures for the period HMRC named, computed from the books. */
  const preview = useQuery({
    queryKey: ["vat-return", chosen?.start, chosen?.end],
    enabled: Boolean(chosen),
    queryFn: () =>
      api<{
        boxes: Record<string, number>;
        /**
         * The same nine boxes in the units HMRC accepts, which is what is
         * actually sent: boxes 1–5 to the penny, boxes 6–9 as whole pounds
         * rounded down. This is what the screen shows, because a person is
         * attesting to what gets submitted rather than to what it was before
         * it was rounded.
         */
        asSubmitted: Record<string, number>;
        /** The books' currency, which the boxes are in. */
        currency?: string;
        notCovered: string[];
      }>(`/api/accounting/vat-return?from=${chosen?.start}&to=${chosen?.end}`),
  });

  /*
   * Filing is for books kept in pounds. Anything else would go to HMRC
   * unconverted, so the button is off and says why; the server refuses too.
   */
  const sterling = inPounds(preview.data?.currency);
  const notSterling = `This return cannot be filed from here: HMRC takes it in pounds, and your books are kept in ${preview.data?.currency}.`;

  const submit = useMutation({
    mutationFn: () =>
      api<{ receipt: { formBundleNumber: string; processingDate: string } }>(
        "/api/accounting/mtd/submit",
        {
          method: "POST",
          body: JSON.stringify({
            periodKey: chosen?.periodKey,
            from: chosen?.start,
            to: chosen?.end,
            finalised: true,
            client: hmrcClientContext(),
          }),
        },
      ),
    onSuccess: () => {
      setChosen(null);
      setDeclared(false);
      obligations.mutate();
    },
  });

  if (status.isLoading) return <Loading />;
  // As above: the whole screen is behind this one query, so a failure here has
  // to be said rather than left as a spinner nobody can read.
  if (status.error) return <ErrorNote error={status.error} />;

  /*
   * Said rather than shown as a dead button. An instance without HMRC
   * credentials cannot file, and a business pressing a button that does nothing
   * is worse off than one told so.
   */
  if (!status.data?.available) return <ReturnWithoutFiling />;

  return (
    <Page>
      {status.data.sandbox ? (
        /*
         * Impossible to miss, and it should be. A business that thinks it has
         * filed when it has filed into a test system will find out from a
         * penalty notice.
         */
        <Card>
          <p
            className="text-sm font-medium"
            style={{ color: "var(--text-warning)" }}
          >
            Test mode — nothing filed here reaches HMRC's real systems
          </p>
          <p className="text-sm" style={muted}>
            Returns submitted go to HMRC's sandbox. Your actual VAT obligations
            are unaffected and still need filing.
          </p>
        </Card>
      ) : null}

      {scheme.data ? (
        <SchemeCard
          // Re-seeded if another session changes the election underneath us.
          key={`${scheme.data.scheme}-${scheme.data.basis}-${scheme.data.flatRatePpm}`}
          current={scheme.data}
          onSaved={() => {
            qc.invalidateQueries({ queryKey: ["vat-scheme"] });
            // The boxes are a different arithmetic now; recompute what is shown.
            qc.invalidateQueries({ queryKey: ["vat-return"] });
          }}
        />
      ) : null}

      <Card className="flex flex-col gap-(--gap-toolbar)">
        <div>
          <SectionHeading>Your HMRC connection</SectionHeading>
          <p className="text-sm" style={muted}>
            {status.data.connected
              ? `Connected for VAT number ${status.data.vrn}.`
              : "Authorize this instance to file on your behalf. You will sign in at HMRC and copy a code back here — the code and the connection stay on this server."}
          </p>
        </div>

        {status.data.connected ? (
          <Toolbar>
            <Button
              variant="secondary"
              onClick={() => obligations.mutate()}
              disabled={obligations.isPending}
            >
              {obligations.isPending ? "Asking HMRC…" : "What is due?"}
            </Button>
            <Button
              variant="secondary"
              needs={CONNECTS_HMRC}
              onClick={() => disconnect.mutate()}
              disabled={disconnect.isPending}
            >
              Disconnect
            </Button>
          </Toolbar>
        ) : (
          <>
            <Button
              needs={CONNECTS_HMRC}
              onClick={() => authorise.mutate()}
              disabled={authorise.isPending}
            >
              Sign in at HMRC
            </Button>
            <Toolbar>
              <Field
                label="Your VAT number"
                hint="Nine digits. Filing against the wrong one cannot be undone."
              >
                <Input
                  value={vrn}
                  placeholder="123456789"
                  onChange={(e) => setVrn(e.currentTarget.value)}
                />
              </Field>
              <Field
                label="The code HMRC showed you"
                hint="It expires after a few minutes — paste it straight away."
              >
                <Input
                  value={code}
                  onChange={(e) => setCode(e.currentTarget.value)}
                />
              </Field>
              <Button
                needs={CONNECTS_HMRC}
                disabled={!code.trim() || !vrn.trim() || finish.isPending}
                onClick={() => finish.mutate()}
              >
                Connect
              </Button>
            </Toolbar>
          </>
        )}
        {authorise.error ? <ErrorNote error={authorise.error} /> : null}
        {finish.error ? <ErrorNote error={finish.error} /> : null}
        {obligations.error ? <ErrorNote error={obligations.error} /> : null}
        {disconnect.error ? <ErrorNote error={disconnect.error} /> : null}
      </Card>

      {/*
        The return, before any connection and wherever one is no use. Not
        connected, this screen was a scheme and a sign-in button. And books
        kept in anything but pounds are never filed from here, so theirs is
        always the one to copy.
      */}
      {!status.data.connected || !inPounds(booksCurrency() || undefined) ? (
        <ReturnByHand
          why={
            inPounds(booksCurrency() || undefined)
              ? "Until this instance is connected to HMRC, copy these figures into HMRC's online service."
              : `Your books are kept in ${booksCurrency()} and HMRC takes a return in pounds, so this one is not filed from here: convert these figures and enter them in HMRC's online service.`
          }
        />
      ) : null}

      {obligations.data ? (
        <Card>
          <SectionHeading>What HMRC says is due</SectionHeading>
          {obligations.data.obligations.length === 0 ? (
            <Empty title="Nothing due in this window">
              HMRC has no open or filed obligations for these dates. Widen the
              dates if a period you expected is outside them.
            </Empty>
          ) : null}
          <Table headers={["Period", "Due", "Status", ""]}>
            {obligations.data.obligations.map((o) => (
              <Row key={o.periodKey}>
                <td>
                  {o.start} to {o.end}
                </td>
                <td>{o.due}</td>
                <td>{o.status === "O" ? "Open" : "Filed"}</td>
                <td className="text-right">
                  {o.status === "O" ? (
                    <Button variant="secondary" onClick={() => setChosen(o)}>
                      Prepare it
                    </Button>
                  ) : (
                    <span style={muted}>done</span>
                  )}
                </td>
              </Row>
            ))}
          </Table>
        </Card>
      ) : null}

      {chosen ? (
        <Card className="flex flex-col gap-(--gap-toolbar)">
          <SectionHeading>
            The return for {chosen.start} to {chosen.end}
          </SectionHeading>
          {preview.isLoading ? <Loading /> : null}
          {preview.error ? <ErrorNote error={preview.error} /> : null}
          {preview.data ? (
            <>
              <Table
                headers={[
                  "Box",
                  "What it is",
                  { label: "Amount", money: true },
                ]}
              >
                {VAT_BOXES.map(([box, label, key]) => (
                  <Row key={String(box)}>
                    <td style={muted}>{box}</td>
                    <td>{label}</td>
                    <td className="money">
                      {/*
                        From `asSubmitted`, not `boxes`.

                        The two differ on 6 to 9: HMRC takes those as whole
                        pounds, rounded down, and the screen was drawing the
                        unrounded figure. So a business checked £12,345.67 and
                        declared 12,345 — up to 99p out on four boxes of a
                        legal declaration, with nothing saying so. The
                        arithmetic already rounds once, deliberately; this is
                        the screen reading the rounded answer rather than the
                        one before it.
                      */}
                      {formatMoney(
                        // Exact where the books are not in pounds: that
                        // return is not sent, and HMRC's rounding is for
                        // pounds.
                        boxCents(preview.data, String(key)),
                        // The currency the report names, which is the
                        // books': the boxes are ledger figures and nothing
                        // converts them, so "GBP" here printed £ on the euros
                        // of a business that keeps its books in euros.
                        preview.data?.currency,
                      )}
                    </td>
                  </Row>
                ))}
              </Table>

              {sterling ? (
                <p className="text-xs" style={muted}>
                  Boxes 6 to 9 are whole pounds, rounded down — HMRC's rule, not
                  ours. These are the figures that will be sent.
                </p>
              ) : (
                <>
                  <NotInPounds currency={preview.data.currency ?? ""} />
                  <p className="text-sm">{notSterling}</p>
                </>
              )}

              {preview.data.notCovered.map((note) => (
                <p key={note} className="text-xs" style={muted}>
                  {note}
                </p>
              ))}

              {/*
                HMRC's own wording, not a paraphrase. The person is making a
                declaration they are liable for, and softening it would be
                doing them a disservice on the one screen where the words are
                the product.
              */}
              <label className="flex items-start gap-(--gap-toolbar) text-sm">
                <input
                  type="checkbox"
                  className="mt-(--gap-tight)"
                  checked={declared}
                  onChange={(e) => setDeclared(e.target.checked)}
                />
                <span>
                  When you submit this VAT information you are making a legal
                  declaration that the information is true and complete. A false
                  declaration can result in prosecution.
                </span>
              </label>

              <Toolbar>
                <Button
                  variant="danger"
                  needs={{ bookkeeping: ["update"] }}
                  disabled={!declared || submit.isPending || !sterling}
                  title={sterling ? undefined : notSterling}
                  onClick={() => submit.mutate()}
                >
                  {submit.isPending ? "Filing…" : "File this return"}
                </Button>
                <Button variant="secondary" onClick={() => setChosen(null)}>
                  Not yet
                </Button>
              </Toolbar>
              <p className="text-xs" style={muted}>
                A filed return cannot be withdrawn. Corrections are made on a
                later return, or by contacting HMRC.
              </p>
              {submit.error ? <ErrorNote error={submit.error} /> : null}
            </>
          ) : null}
        </Card>
      ) : null}

      {submit.data ? (
        <Card>
          <SectionHeading>Filed</SectionHeading>
          <p className="text-sm" style={muted}>
            HMRC's receipt number is{" "}
            <strong>{submit.data.receipt.formBundleNumber}</strong>, at{" "}
            {new Date(submit.data.receipt.processingDate).toLocaleString()}.
            Keep it — it is what HMRC asks for if there is ever a question about
            this return.
          </p>
        </Card>
      ) : null}
    </Page>
  );
}
