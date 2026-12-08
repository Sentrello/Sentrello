import { canadianTaxNamed } from "@sentrello/db/money";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { api } from "../lib/api";
import {
  AlsoListed,
  type OtherScreen,
  SharedAlso,
  TaxOnOtherScreens,
} from "../lib/tax-screens";
import {
  businessToday,
  Card,
  Empty,
  ErrorNote,
  Field,
  formatMoney,
  Input,
  Loading,
  muted,
  Row,
  SectionHeading,
  Table,
  Warning,
} from "../lib/ui";

/**
 * Canadian sales tax, on one page — and only the returns this business's
 * own tax rates call for. Canada is not one return: GST/HST goes to the
 * CRA, Quebec's QST to Revenu Québec, and a PST province's tax to that
 * province, separately. A business in one province sees its one or two
 * returns and never meets the machinery for the others.
 *
 * Like the VAT return and the US page, this computes and never files —
 * NETFILE and the provincial portals are typed into by a person, after the
 * person has checked the numbers.
 */

interface ReturnLine {
  definitionId: string;
  name: string;
  jurisdiction: string | null;
  collectedCents: number;
  paidOnPurchasesCents: number;
  documentTaxCents: number;
  documentTaxableCents: number;
}

interface CaReturnsPayload {
  /** The books' currency: every figure here is in it. */
  currency?: string;
  gstHst: {
    line101SalesCents: number;
    line105CollectedCents: number;
    line108ItcsCents: number;
    line109NetTaxCents: number;
    taxes: ReturnLine[];
  } | null;
  qst: {
    line201SalesCents: number;
    line205CollectedCents: number;
    line208ItrsCents: number;
    line209NetTaxCents: number;
    taxes: ReturnLine[];
  } | null;
  /** Collected tax that belongs to no named Canadian tax — the Shop's. */
  unbandedCents: number;
  /** Collected under a rate that names no jurisdiction, so on no return. */
  unplacedRates?: {
    definitionId: string;
    name: string;
    collectedCents: number;
    /** The US screen lists this same amount. */
    alsoOn?: "us";
  }[];
  /** Tax under rates another screen files, and the accounts' total. */
  otherScreens?: OtherScreen[];
  /** The part of `unbandedCents` the other screen shows too. */
  unbandedAlsoOn?: OtherScreen;
  taxAccountsCents?: number;
  /** The part of `unbandedCents` a since-placed rate collected alone. */
  unbandedRates?: {
    definitionId: string;
    name: string;
    collectedCents: number;
  }[];
  pst: {
    jurisdiction: string;
    salesCents: number;
    collectedCents: number;
    dueCents: number;
    taxes: ReturnLine[];
  }[];
  notes: string[];
}

/** The quarter we are in, as the period a filing usually covers. */
function currentQuarter(): { from: string; to: string } {
  // The business's today, read through UTC getters as the calendar day it is.
  const now = new Date(`${businessToday()}T00:00:00Z`);
  const q = Math.floor(now.getUTCMonth() / 3);
  const from = new Date(Date.UTC(now.getUTCFullYear(), q * 3, 1));
  const to = new Date(Date.UTC(now.getUTCFullYear(), q * 3 + 3, 0));
  return {
    from: from.toISOString().slice(0, 10),
    to: to.toISOString().slice(0, 10),
  };
}

/**
 * The line a tax goes on, from what a rate with no jurisdiction is called.
 *
 * "If it is", because a name is not a jurisdiction: the rate goes on no
 * return until it is given one, and this says which that would be.
 */
const LINE_IF_NAMED: Record<string, string> = {
  GST: "Line 105 of the GST/HST return, if it is GST.",
  HST: "Line 105 of the GST/HST return, if it is HST.",
  QST: "Line 205 of the QST return, if it is QST.",
  PST: "Tax collected on sales, on the province's own return, if it is PST.",
  RST: "Tax collected on sales, on the province's own return, if it is RST.",
};

/** The line a placed rate's tax is on: the return its row is drawn in. */
function lineOf(data: CaReturnsPayload, definitionId: string): string {
  const has = (taxes: ReturnLine[]) =>
    taxes.some((t) => t.definitionId === definitionId);
  if (data.gstHst && has(data.gstHst.taxes)) {
    return "line 105 of the GST/HST return";
  }
  if (data.qst && has(data.qst.taxes)) return "line 205 of the QST return";
  const province = data.pst.find((p) => has(p.taxes));
  return province
    ? `the ${province.jurisdiction.replace("CA-", "")} return, under tax collected on sales`
    : "that rate's return";
}

/** A return's lines as the form shows them: label, then the figure. */
function FormLines({
  lines,
  currency,
}: {
  lines: [string, number][];
  currency?: string;
}) {
  return (
    <Table headers={["Line", "Amount"]}>
      {lines.map(([label, cents]) => (
        <Row key={label}>
          <td className="py-2">{label}</td>
          <td className="whitespace-nowrap">{formatMoney(cents, currency)}</td>
        </Row>
      ))}
    </Table>
  );
}

/**
 * Each rate's ledger figure with the documents' answer beside it. The two
 * agreeing is the check to run before typing anything into a portal.
 */
function Reconciliation({
  taxes,
  currency,
}: {
  taxes: ReturnLine[];
  currency?: string;
}) {
  if (taxes.length === 0) {
    return (
      <div className="mt-3">
        <SectionHeading level={3}>Rate by rate</SectionHeading>
        <Empty title="No tax in this period">
          Nothing was charged at any rate between these dates, so there is
          nothing to reconcile against the documents.
        </Empty>
      </div>
    );
  }
  return (
    <div className="mt-3">
      <SectionHeading level={3}>Rate by rate</SectionHeading>
      <Table headers={["Rate", "Taxable", "Collected", "On the documents"]}>
        {taxes.map((t) => (
          <Row key={t.definitionId}>
            <td className="py-2">{t.name}</td>
            <td className="whitespace-nowrap" style={muted}>
              {formatMoney(t.documentTaxableCents, currency)}
            </td>
            <td className="whitespace-nowrap">
              {formatMoney(t.collectedCents, currency)}
            </td>
            <td
              className="whitespace-nowrap"
              style={
                t.documentTaxCents === t.collectedCents
                  ? muted
                  : { color: "var(--text-danger)" }
              }
              title={
                t.documentTaxCents === t.collectedCents
                  ? "The documents and the ledger agree."
                  : "The documents and the ledger disagree — check before filing."
              }
            >
              {formatMoney(t.documentTaxCents, currency)}
            </td>
          </Row>
        ))}
      </Table>
    </div>
  );
}

export function CanadianTax() {
  const [{ from, to }, setPeriod] = useState(currentQuarter());
  const report = useQuery({
    queryKey: ["accounting", "ca-returns", from, to],
    enabled: Boolean(from && to),
    queryFn: () =>
      api<CaReturnsPayload>(`/api/accounting/ca-returns?from=${from}&to=${to}`),
  });

  const data = report.data;
  // The books' currency: a business here with US-dollar books was shown C$.
  const currency = data?.currency;
  const named = data?.unbandedRates ?? [];
  const unnamedCents =
    (data?.unbandedCents ?? 0) -
    named.reduce((n, r) => n + r.collectedCents, 0);
  const nothing = data && !data.gstHst && !data.qst && data.pst.length === 0;

  return (
    <div className="flex flex-col gap-(--gap-stack)">
      <Card>
        <SectionHeading>Canadian returns for a period</SectionHeading>
        <p className="mb-3 text-sm" style={muted}>
          Computed from your books the moment you ask, never kept as a running
          tally. Each figure lands on the return of the government it is owed
          to: GST/HST federally, QST to Revenu Québec, a province's PST to the
          province.
        </p>
        <div className="flex flex-wrap items-end gap-2">
          <Field label="From">
            <Input
              type="date"
              value={from}
              onChange={(e) => setPeriod({ from: e.target.value, to })}
            />
          </Field>
          <Field label="To">
            <Input
              type="date"
              value={to}
              onChange={(e) => setPeriod({ from, to: e.target.value })}
            />
          </Field>
        </div>
        {report.isLoading ? <Loading /> : null}
        {report.error ? <ErrorNote error={report.error} /> : null}
        {nothing ? (
          <p className="mt-3 text-sm" style={muted}>
            {/* No return at all, the federal one included: a business with
                no Canadian rate collects no GST, and a nil return drawn for
                one that is not registered is a return it does not have. */}
            No Canadian tax rates yet, so there is no return to show. Give a
            rate a Canadian jurisdiction in invoice settings: CA for GST, CA-ON
            for Ontario's HST, CA-QC for QST, CA-BC for BC's PST. The federal
            return appears with your first Canadian rate. The QST return and a
            province's appear once you've used their rate.
          </p>
        ) : null}
      </Card>

      {data?.gstHst ? (
        <Card>
          <SectionHeading>GST/HST return — CRA</SectionHeading>
          <p className="mb-3 text-sm" style={muted}>
            One federal return covers GST and every harmonised province's HST.
            The line numbers are the CRA's own.
          </p>
          <FormLines
            currency={currency}
            lines={[
              [
                "101 — Sales and other revenue, excluding tax",
                data.gstHst.line101SalesCents,
              ],
              [
                "105 — GST/HST collected or collectible",
                data.gstHst.line105CollectedCents,
              ],
              ["108 — Input tax credits", data.gstHst.line108ItcsCents],
              ["109 — Net tax", data.gstHst.line109NetTaxCents],
            ]}
          />
          <Reconciliation currency={currency} taxes={data.gstHst.taxes} />
        </Card>
      ) : null}

      {data?.qst ? (
        <Card>
          <SectionHeading>QST return — Revenu Québec</SectionHeading>
          <p className="mb-3 text-sm" style={muted}>
            Filed together with your GST on the combined form, but a separate
            tax with a separate net — the QST side never nets against the GST
            side.
          </p>
          <FormLines
            currency={currency}
            lines={[
              [
                "201 — Sales and other revenue, excluding tax",
                data.qst.line201SalesCents,
              ],
              [
                "205 — QST collected or collectible",
                data.qst.line205CollectedCents,
              ],
              ["208 — Input tax refunds", data.qst.line208ItrsCents],
              ["209 — Net tax", data.qst.line209NetTaxCents],
            ]}
          />
          <Reconciliation currency={currency} taxes={data.qst.taxes} />
        </Card>
      ) : null}

      {(data?.pst ?? []).map((p) => (
        <Card key={p.jurisdiction}>
          <SectionHeading>
            {p.jurisdiction.replace("CA-", "")} provincial sales tax return
          </SectionHeading>
          <p className="mb-3 text-sm" style={muted}>
            Filed to the province, separately from GST/HST. Nothing you paid on
            your own purchases nets against this — provincial sales tax is not
            recoverable.
          </p>
          <FormLines
            currency={currency}
            lines={[
              ["Total sales and leases, excluding tax", p.salesCents],
              ["Tax collected on sales", p.collectedCents],
              ["Due before the province's own reductions", p.dueCents],
            ]}
          />
          <Reconciliation currency={currency} taxes={p.taxes} />
        </Card>
      ))}

      {/*
        Tax these returns cannot place, said before the notes rather than in
        them. Canada is three returns and a cent has to know which it is on;
        the Shop's blended rate names none, so it posts to the shared account
        and appears in no figure above.
      */}
      {data && data.unbandedCents !== 0 ? (
        <Warning>
          {/* Spans, not paragraphs: Warning is itself a <p>. */}
          <span className="block">
            <strong>{formatMoney(data.unbandedCents, currency)}</strong> of
            sales tax was collected in this period against no named tax. It is
            in none of the figures above.
          </span>
          {/*
            What can be named, is. An invoice whose only tax was a rate with
            no jurisdiction posted here, and stays here once the rate has one:
            it is in neither column of that rate's row, and said here instead.
          */}
          {named.map((r) => (
            <span key={r.definitionId} className="mt-2 block">
              {formatMoney(r.collectedCents, currency)} of it is from invoices
              whose only tax was {r.name}, raised before that rate had a
              jurisdiction. It belongs on {lineOf(data, r.definitionId)}: add it
              there by hand.
            </span>
          ))}
          {/*
            A till sale at the Canada-wide 5% posted here until 2.0.8, and a
            posted entry is not rewritten: said, so it is filed as the GST it
            is.
          */}
          {unnamedCents !== 0 ? (
            <span className="mt-2 block">
              {named.length > 0 ? "The rest is" : "It is"} usually one of three
              things. A till or shop sale at the Canada-wide 5% made before
              version 2.0.8: that is GST, and belongs on line 105. An invoice
              whose only tax was a rate with no jurisdiction. Or a shop or till
              sale whose rate is not what its province charges, so it could not
              be split into GST and the province's own tax. Work out which, and
              add it by hand before you file.
            </span>
          ) : null}
          <SharedAlso also={data.unbandedAlsoOn} currency={currency} />
        </Warning>
      ) : null}

      {/*
        And tax taken under a rate with no jurisdiction. It is on that rate's
        own account, not the shared one, and a return is found by jurisdiction:
        so it was in no figure and no warning. Shown even when there is no
        return at all, which is exactly when it is everything collected.
      */}
      {data?.unplacedRates?.length ? (
        <Warning>
          <span className="block">
            <strong>
              {formatMoney(
                data.unplacedRates.reduce((n, r) => n + r.collectedCents, 0),
                currency,
              )}
            </strong>{" "}
            of sales tax was collected in this period under a rate with no
            jurisdiction. It is in none of the figures above:
          </span>
          {data.unplacedRates.map((r) => (
            <span key={r.definitionId} className="block">
              {r.name}: {formatMoney(r.collectedCents, currency)}
              {/* Which line, where the name says which tax it is. */}
              {LINE_IF_NAMED[canadianTaxNamed(r.name) ?? ""]
                ? `. ${LINE_IF_NAMED[canadianTaxNamed(r.name) ?? ""]}`
                : null}
            </span>
          ))}
          <span className="mt-2 block">
            A return is found by the rate's jurisdiction, and{" "}
            {data.unplacedRates.length === 1 ? "this rate has" : "these have"}{" "}
            none. If it is a Canadian tax, open Invoice settings and give the
            rate its jurisdiction: CA for GST, CA-QC for QST, CA-ON for
            Ontario's HST, CA-BC for BC's PST. Everything it has collected then
            moves onto the right return.
          </span>
          <AlsoListed rates={data.unplacedRates} />
        </Warning>
      ) : null}

      <TaxOnOtherScreens
        otherScreens={data?.otherScreens}
        accountsCents={data?.taxAccountsCents}
        currency={currency}
      />

      {data && !nothing ? (
        <Card>
          <SectionHeading>Before you file</SectionHeading>
          <ul
            className="list-disc flex flex-col gap-(--gap-toolbar) pl-5 text-sm"
            style={muted}
          >
            {data.notes.map((note) => (
              <li key={note}>{note}</li>
            ))}
          </ul>
        </Card>
      ) : null}
    </div>
  );
}
