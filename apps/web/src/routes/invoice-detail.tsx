import { lineAmountCents } from "@sentrello/db/money";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useId, useState } from "react";
import { announce } from "../lib/announce";
import { api, hasModule } from "../lib/api";
import { RelatedLink, useNavigation, useRecordTitle } from "../lib/navigation";
import { type TagChip, TagChips } from "../lib/tags";
import {
  Button,
  border,
  Card,
  ConfirmButton,
  Empty,
  ErrorNote,
  Field,
  formatDate,
  formatMoney,
  Input,
  Loading,
  muted,
  Row,
  SectionHeading,
  Select,
  Table,
  typedMoney,
} from "../lib/ui";

/**
 * One invoice, and everything that has happened to it.
 *
 * Three things on this screen: the document as the customer will see it, the
 * money against it, and the actions that make sense from here. What it does not
 * do is let somebody quietly edit an invoice that has been issued. That is a
 * void or a credit note, because an issued document is a thing that happened.
 */

interface Detail {
  invoice: {
    id: string;
    number: string;
    kind: string;
    status: string;
    currency: string;
    contactId: string | null;
    issueDate: string;
    dueDate: string | null;
    subtotalCents: number;
    discountCents: number;
    discountType: string | null;
    taxCents: number;
    totalCents: number;
    notes: string | null;
    paymentTerms: string | null;
    published: boolean;
    shareToken: string | null;
    viewCount: number;
    firstViewedAt: string | null;
    lastViewedAt: string | null;
    referenceInvoiceId: string | null;
  };
  /** The early-payment offer as the server sees it today, or none. */
  earlyPayment: {
    deadline: string | null;
    savingCents: number;
    discountedTotalCents: number;
    open: boolean;
  };
  earlyDiscountTakenCents: number;
  lines: {
    id: string;
    description: string;
    quantityMilli: number;
    unit: string;
    unitPriceCents: number;
    taxRateBp: number;
  }[];
  payments: {
    id: string;
    amountCents: number;
    method: string;
    receivedAt: string;
  }[];
  bands: { id: string; name: string; rateBp: number; taxCents: number }[];
  contact: { id: string; name: string; email: string | null } | null;
  /** What it has been labelled, for finding it again among four hundred. */
  tags: TagChip[];
  paidCents: number;
  /** Settled by credit note rather than by money. */
  creditedCents: number;
  balanceDue: number;
  computedStatus: string;
  /** What this customer could apply here, if anything. */
  availableCreditCents: number;
}

/** "1.5" reads better than "1.500". Quantity is stored in thousandths. */
function quantity(milli: number): string {
  const value = milli / 1000;
  return Number.isInteger(value) ? String(value) : value.toFixed(2);
}

export function InvoiceDetail() {
  const qc = useQueryClient();
  const { current, go } = useNavigation();
  const id = current.recordId;
  const [copied, setCopied] = useState(false);
  const [portalCopied, setPortalCopied] = useState(false);

  const { data, isLoading, error } = useQuery({
    queryKey: ["invoice", id],
    queryFn: () => api<Detail>(`/api/invoices/${id}`),
    enabled: Boolean(id),
  });

  // The document's own number, so a refreshed page still says INV-0023.
  useRecordTitle(data?.invoice.number);

  const refresh = () => {
    qc.invalidateQueries({ queryKey: ["invoice", id] });
    qc.invalidateQueries({ queryKey: ["invoices"] });
    qc.invalidateQueries({ queryKey: ["invoice-counts"] });
  };

  const act = useMutation({
    mutationFn: (path: string) =>
      api<Record<string, unknown>>(`/api/invoices/${id}/${path}`, {
        method: "POST",
      }),
    onSuccess: refresh,
  });

  /**
   * A credit note, for an amount somebody has looked at.
   *
   * One press raised one for the whole invoice: no question, no figure, and
   * a numbered document in the books that cannot be taken back. It asks now,
   * says how much and to whom, and takes a smaller amount, which the route
   * always could. Blank is everything that is left to credit.
   */
  const [creditAmount, setCreditAmount] = useState("");
  // ui-drift-ignore: awaited by its confirmation, which shows the refusal
  const credit = useMutation({
    mutationFn: (leftCents: number) => {
      const read = creditAmount.trim()
        ? typedMoney(creditAmount)
        : { cents: leftCents };
      const cents = "cents" in read ? read.cents : 0;
      if (!(cents > 0) || cents > leftCents) {
        const said =
          leftCents > 0
            ? `A credit note here is for more than nothing and at most ${formatMoney(leftCents)}.`
            : "This invoice has already been credited in full.";
        throw Object.assign(new Error(said), { serverMessage: said });
      }
      return api(`/api/invoices/${id}/credit`, {
        method: "POST",
        body: JSON.stringify({ amountCents: cents }),
      });
    },
    onSuccess: () => {
      setCreditAmount("");
      refresh();
    },
    // A refusal usually means the invoice moved under the dialog: somebody
    // else credited it. Read it again, so "credit all" names what is left.
    onError: refresh,
  });

  /*
   * The email. The route has sent an invoice since the first packet, and no
   * screen called it: the only invoices that reached a customer by email
   * were the ones a schedule sent.
   */
  // ui-drift-ignore: awaited by its confirmation, which shows the refusal
  const send = useMutation({
    mutationFn: () => api(`/api/invoices/${id}/send`, { method: "POST" }),
    onSuccess: refresh,
  });

  const share = useMutation({
    mutationFn: () =>
      api<{ url: string }>(`/api/invoices/${id}/share`, { method: "POST" }),
    onSuccess: (result) => {
      navigator.clipboard?.writeText(result.url);
      setCopied(true);
      refresh();
    },
  });

  /**
   * Everything this customer owes, on one link.
   *
   * The endpoint has existed since the portal was built and nothing called it,
   * so the portal could only be reached from an emailed invoice. This is where
   * somebody is standing when a customer asks "can you send me everything".
   */
  /**
   * Whether this invoice could be sent as a structured e-invoice, and what is
   * stopping it.
   *
   * Asked before the button is offered rather than discovered by pressing it.
   * In Italy, France, Germany and Poland a PDF is not an invoice any more, and
   * the first a business should hear of a missing country is not a failed
   * download at the moment they need to issue.
   */
  const eInvoice = useQuery({
    queryKey: ["einvoice", id],
    queryFn: async () => {
      /*
       * All three rulebooks at once: the bare norm, the Peppol network's
       * profile, and Germany's. Readiness differs — a document fine as bare
       * EN 16931 may still lack the buyer reference Peppol demands — so each
       * download button answers for itself.
       */
      const check = (profile: string) =>
        api<{
          ready: boolean;
          missing: string[];
          addressedTo: string;
          country: string | null;
          inScope: boolean;
        }>(`/api/invoices/${id}/einvoice?profile=${profile}`);
      const [en16931, peppol, xrechnung] = await Promise.all([
        check("en16931"),
        check("peppol"),
        check("xrechnung"),
      ]);
      return { en16931, peppol, xrechnung };
    },
    // Without it, a screen with no invoice asked about `/invoices/undefined`.
    enabled: Boolean(id),
  });

  /*
   * Whether this business can put an invoice on the network at all.
   *
   * The download buttons above need nobody's permission — the file is ours.
   * Sending needs an access point, which is an account the business holds,
   * so the send button appears only once one is connected. Asked here rather
   * than discovered by pressing, for the same reason the readiness check
   * above is.
   */
  const peppol = useQuery({
    queryKey: ["peppol-connection"],
    queryFn: () =>
      api<{ connection: { sandbox: boolean } | null }>(
        "/api/einvoice/connection",
      ),
  });

  const submissions = useQuery({
    queryKey: ["peppol-submissions", id],
    queryFn: () =>
      api<{
        submissions: {
          id: string;
          status: string;
          recipient: string | null;
          detail: string | null;
          sandbox: boolean;
          createdAt: string;
        }[];
      }>(`/api/invoices/${id}/einvoice/submissions`),
    enabled: Boolean(id),
  });

  const sendOverPeppol = useMutation({
    mutationFn: () =>
      api(`/api/invoices/${id}/einvoice/send`, { method: "POST" }),
    onSuccess: () => {
      announce("Sent over Peppol");
      submissions.refetch();
    },
  });

  const portalLink = useMutation({
    mutationFn: (contactId: string) =>
      api<{ url: string }>(`/api/contacts/${contactId}/portal-link`, {
        method: "POST",
      }),
    onSuccess: (result) => {
      navigator.clipboard?.writeText(result.url);
      setPortalCopied(true);
    },
  });

  if (!id) return <Empty title="No invoice selected" />;
  if (isLoading) return <Loading />;
  if (error) return <ErrorNote error={error} />;
  if (!data) return null;

  const { invoice, lines, payments, bands, contact } = data;
  // What can still be credited: the route caps every note at this.
  const creditLeftCents = invoice.totalCents - data.creditedCents;
  /*
   * What is wrong with the amount typed, said in the dialog it was typed in.
   *
   * The dialog previewed "$300.00" against an invoice with $219.95 left, and
   * "-$5.00", with the button live; pressing it closed the dialog and the
   * refusal turned up on the page behind. The same two limits the route
   * holds: more than nothing, and no more than is left.
   */
  const creditTyped = creditAmount.trim();
  const creditRead = creditTyped
    ? typedMoney(creditTyped)
    : { cents: creditLeftCents };
  const creditCents = "cents" in creditRead ? creditRead.cents : 0;
  const creditRefusal = !creditTyped
    ? undefined
    : "reason" in creditRead
      ? // "1,50" was read as one dollar and raised as one. Nothing is
        // guessed now: what cannot be read is said, and the button waits.
        creditRead.reason
      : !(creditCents > 0)
        ? "A credit note is for an amount above zero."
        : creditCents > creditLeftCents
          ? `That is more than the ${formatMoney(creditLeftCents)} left to credit on ${invoice.number}.`
          : undefined;
  const isDraft = invoice.status === "draft";
  const isVoid = invoice.status === "void";
  const isCredit = invoice.kind === "credit_note";

  return (
    <div className="grid grid-cols-[minmax(0,1fr)] gap-4 lg:grid-cols-[minmax(0,1fr)_minmax(0,20rem)]">
      <div className="flex flex-col gap-(--gap-stack)">
        <Card>
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div>
              <p className="font-semibold text-lg">
                {isCredit ? "Credit note" : "Invoice"} {invoice.number}
              </p>
              <p className="text-sm" style={muted}>
                Issued {formatDate(invoice.issueDate)}
                {invoice.dueDate ? ` · due ${formatDate(invoice.dueDate)}` : ""}
              </p>
              {contact ? (
                <p className="mt-1 text-sm">
                  <span style={muted}>For </span>
                  <RelatedLink
                    to={{
                      moduleId: "contacts",
                      recordId: contact.id,
                      title: contact.name,
                    }}
                  >
                    {contact.name}
                  </RelatedLink>
                  {/* Their whole account, not just this document — the thing
                      asked for on the phone when somebody queries one bill.
                      Answered by `pro-accounting`, so the link is offered
                      only where that is loaded: a link that leads to a 404
                      is just a dead end somebody reports as a bug. */}
                  {hasModule("pro-accounting") ? (
                    <a
                      className="link ml-2 text-xs"
                      href={`/api/invoicing/statements/${contact.id}?format=html`}
                      target="_blank"
                      rel="noreferrer"
                    >
                      Statement of account
                    </a>
                  ) : null}
                  <button
                    type="button"
                    className="link ml-2 text-xs"
                    onClick={() => portalLink.mutate(contact.id)}
                    disabled={portalLink.isPending}
                  >
                    {portalCopied ? "Portal link copied" : "Copy portal link"}
                  </button>
                </p>
              ) : null}
              {portalLink.error ? <ErrorNote error={portalLink.error} /> : null}
              {/* Labels, on the document rather than only on the customer: a
                  business chases "disputed" and "with the accountant", and
                  those are true of one invoice, not of everything they buy. */}
              <div className="mt-2">
                <TagChips
                  path={`/api/invoices/${invoice.id}`}
                  attached={data.tags ?? []}
                  onChanged={refresh}
                />
              </div>
            </div>

            {/*
              Whether the customer has opened it.

              A business chasing an unpaid invoice is in a completely different
              conversation depending on the answer, and "I never received it"
              is the most common thing said on that call.
            */}
            <div className="text-right text-sm" style={muted}>
              {invoice.firstViewedAt ? (
                <>
                  <p>Opened {formatDate(invoice.firstViewedAt)}</p>
                  <p className="text-xs">
                    {invoice.viewCount} time{invoice.viewCount === 1 ? "" : "s"}
                    {/*
                      And when they last did, which is the half that decides the
                      call. "Opened three times, all on the day it was sent" and
                      "opened three times, the last one yesterday" are different
                      conversations, and this was stamped on every view and shown
                      on none of them. Said only when it adds something: on a
                      document opened once, or opened again the same day, the
                      line above already answered it.
                    */}
                    {invoice.lastViewedAt &&
                    formatDate(invoice.lastViewedAt) !==
                      formatDate(invoice.firstViewedAt)
                      ? `, last on ${formatDate(invoice.lastViewedAt)}`
                      : ""}
                  </p>
                </>
              ) : invoice.published && invoice.shareToken ? (
                <p>Not opened yet</p>
              ) : invoice.published ? (
                /*
                 * Emailed by a schedule or a subscription before sending gave
                 * the invoice's page an address: marked shared, with no link
                 * anybody could open. It read "Not opened yet" for ever.
                 */
                <>
                  <p>Sent by email</p>
                  <p className="text-xs">Its own page is not shared</p>
                </>
              ) : (
                <p>No link sent</p>
              )}
            </div>
          </div>
        </Card>

        <Card className="table-inset document-lines p-0">
          <Table
            headers={[
              "Description",
              { label: "Qty", money: true },
              { label: "Unit price", money: true },
              { label: "Amount", money: true },
            ]}
          >
            {lines.map((line) => (
              <Row key={line.id}>
                <td className="py-2">
                  {line.description}
                  {/*
                    The quantity and price again, for a phone: the stylesheet
                    shows this and hides those two columns under 30rem, so
                    only one of the two is ever on the screen or read out.
                  */}
                  <span className="line-sum text-xs" style={muted}>
                    {quantity(line.quantityMilli)}
                    {line.unit && line.unit !== "piece" ? ` ${line.unit}` : ""}
                    {" × "}
                    {formatMoney(line.unitPriceCents)}
                  </span>
                </td>
                <td className="money">
                  {quantity(line.quantityMilli)}
                  {line.unit && line.unit !== "piece" ? (
                    // The space is read aloud and copied; the margin alone
                    // made "4hour".
                    <>
                      {" "}
                      <span className="text-xs" style={muted}>
                        {line.unit}
                      </span>
                    </>
                  ) : null}
                </td>
                <td className="money">{formatMoney(line.unitPriceCents)}</td>
                <td className="money">
                  {formatMoney(
                    lineAmountCents(line.quantityMilli, line.unitPriceCents),
                  )}
                </td>
              </Row>
            ))}
          </Table>
        </Card>

        {invoice.notes || invoice.paymentTerms ? (
          <Card>
            {invoice.paymentTerms ? (
              <p className="text-sm" style={muted}>
                {invoice.paymentTerms}
              </p>
            ) : null}
            {invoice.notes ? (
              <p className="mt-1 whitespace-pre-line text-sm">
                {invoice.notes}
              </p>
            ) : null}
          </Card>
        ) : null}
      </div>

      <div className="flex flex-col gap-(--gap-stack)">
        <Card>
          <table className="w-full text-sm">
            <tbody>
              <tr>
                <td style={muted}>Subtotal</td>
                <td className="money">{formatMoney(invoice.subtotalCents)}</td>
              </tr>
              {invoice.discountCents > 0 ? (
                <tr>
                  <td style={muted}>Discount</td>
                  <td className="money">
                    −{formatMoney(invoice.discountCents)}
                  </td>
                </tr>
              ) : null}
              {/*
                The tax as it was banded when the document was issued. Not
                recomputed: a rate that changed afterwards must not change what
                an invoice already said.
              */}
              {bands
                .filter((b) => b.taxCents !== 0)
                .map((band) => (
                  <tr key={band.id}>
                    <td style={muted}>{band.name}</td>
                    <td className="money">{formatMoney(band.taxCents)}</td>
                  </tr>
                ))}
              <tr className="border-t font-semibold" style={border}>
                <td className="pt-1">Total</td>
                <td className="money pt-1">
                  {formatMoney(invoice.totalCents)}
                </td>
              </tr>
              {data.paidCents > 0 ? (
                <tr>
                  <td style={muted}>Paid</td>
                  <td className="money">−{formatMoney(data.paidCents)}</td>
                </tr>
              ) : null}
              {/* Apart from the payments on purpose: a credit is debt given
                  up, not money that arrived, and the split is the only place
                  a part-paid-then-credited invoice tells its whole story. */}
              {data.creditedCents > 0 && !isCredit ? (
                <tr>
                  <td style={muted}>Credited</td>
                  <td className="money">−{formatMoney(data.creditedCents)}</td>
                </tr>
              ) : null}
              {!isDraft && !isVoid ? (
                <tr className="font-semibold">
                  <td>{data.balanceDue > 0 ? "Still due" : "Settled"}</td>
                  <td className="money">{formatMoney(data.balanceDue)}</td>
                </tr>
              ) : null}
            </tbody>
          </table>

          {/*
            The stored status against what the payments actually say.

            Shown rather than believed: a stored status that has drifted from
            the money is the kind of thing nobody notices until a customer
            asks why they were chased for something they paid.
          */}
          {!isDraft && data.computedStatus !== invoice.status ? (
            <p
              className="mt-2 text-xs"
              style={{ color: "var(--text-warning)" }}
            >
              Stored as “{invoice.status}”, but the payments say “
              {data.computedStatus}”.
            </p>
          ) : null}
        </Card>

        <Card>
          <SectionHeading>What can be done</SectionHeading>
          <div className="flex flex-wrap gap-2">
            {isDraft ? (
              <Button
                needs={{ invoicing: ["update"] }}
                onClick={() => act.mutate("issue")}
                disabled={act.isPending}
              >
                Issue it
              </Button>
            ) : null}
            {/*
              Asked first: it emails a customer. Offered wherever the route
              sends, which is anything issued and not void; a credit note is
              not a bill, and the email is one. A draft is dimmed, and says
              to issue it first. "Send again" once its page is up, which
              is what sending leaves behind.
            */}
            {!isVoid && !isCredit ? (
              <ConfirmButton
                variant="secondary"
                disabled={send.isPending}
                // The route refuses a draft: the email asks to be paid.
                unavailable={
                  isDraft ? "Issue it first, then send it" : undefined
                }
                title={`Send ${invoice.number}?`}
                confirmLabel={invoice.published ? "Send again" : "Send it"}
                message={
                  <>
                    This emails invoice {invoice.number}, for{" "}
                    <strong>
                      {formatMoney(invoice.totalCents, invoice.currency)}
                    </strong>
                    , to {contact?.name ?? "its customer"}
                    {contact?.email ? (
                      <>
                        {" "}
                        at <strong>{contact.email}</strong>
                      </>
                    ) : null}
                    {/* The email asks for nothing when nothing is due. */}
                    {data.balanceDue > 0
                      ? ", with a link to view and pay it."
                      : ", with a link to view it. Nothing is due on it, and the email says so."}
                  </>
                }
                // The route refuses these too; said before the press.
                refusal={
                  !contact
                    ? "This invoice has no customer, so there is nobody to send it to."
                    : !contact.email
                      ? `There is no email address on file for ${contact.name}. Add one to their contact first.`
                      : undefined
                }
                onConfirm={() => send.mutateAsync()}
                // Under the handler, where the permission guard reads it.
                needs={{ invoicing: ["send"] }}
              >
                {invoice.published ? "Send again" : "Send it"}
              </ConfirmButton>
            ) : null}
            <Button
              variant="secondary"
              needs={{ invoicing: ["send"] }}
              onClick={() => share.mutate()}
              disabled={share.isPending}
            >
              {copied ? "Link copied" : "Copy a link"}
            </Button>
            {/*
              Taking it back offline. A document could be published to a link
              anybody holding it can open, and never withdrawn — the route to
              do so has existed since sharing did, called by nothing, and only
              looked reached because a generic action caller beside it matches
              any word in that position.
            */}
            {/* Nothing to stop where the page never had an address. */}
            {invoice.published && invoice.shareToken ? (
              <Button
                variant="secondary"
                needs={{ invoicing: ["send"] }}
                onClick={() => act.mutate("unshare")}
                disabled={act.isPending}
              >
                Stop sharing
              </Button>
            ) : null}
            <Button
              variant="secondary"
              needs={{ invoicing: ["create"] }}
              onClick={() => act.mutate("duplicate")}
              disabled={act.isPending}
            >
              Duplicate
            </Button>
            {!isVoid && data.paidCents === 0 && data.creditedCents === 0 ? (
              <Button
                variant="danger"
                needs={{ invoicing: ["update"] }}
                onClick={() => act.mutate("void")}
                disabled={act.isPending}
              >
                Void it
              </Button>
            ) : null}
            {/*
              Offered on any issued invoice, not only a paid one.
              
              This asked for `paidCents > 0`, so an issued but unpaid
              invoice offered Void and no way to credit — while the PATCH
              route refuses an edit to the same document with the words
              "Raise a credit note rather than changing it". In the UK and
              the EU a canceled issued invoice needs a credit note in the
              series: the number has been used and the customer holds the
              document, so a silent reversal leaves them with a bill the
              business says does not exist.
              
              The condition is now exactly the route's own — anything that
              is not a draft, a void or already a credit note — because a
              screen stricter than its server is a feature nobody can
              reach.
            */}
            {!isDraft && !isVoid && !isCredit ? (
              <ConfirmButton
                variant="secondary"
                disabled={act.isPending || credit.isPending}
                // Nothing left to credit: no question about "the full $0.00".
                unavailable={
                  creditLeftCents > 0
                    ? undefined
                    : `${invoice.number} is credited in full, so there is nothing left to credit.`
                }
                refusal={creditRefusal}
                about={creditAmount}
                title={`Credit ${invoice.number}?`}
                confirmLabel="Raise the credit note"
                message={
                  <>
                    This raises a credit note{" "}
                    {/* An amount it will refuse is not previewed as coming. */}
                    {creditRefusal ? null : (
                      <>
                        for{" "}
                        <strong>
                          {creditTyped
                            ? formatMoney(creditCents)
                            : `the full ${formatMoney(creditLeftCents)}`}
                        </strong>{" "}
                      </>
                    )}
                    against {invoice.number}
                    {contact ? `, to ${contact.name}` : ""}. It goes into your
                    books straight away, tax included, and takes the next number
                    in your series.
                    <span className="mt-3 block">
                      <Field
                        label="Amount to credit"
                        hint={`Leave it blank to credit all ${formatMoney(creditLeftCents)}.`}
                      >
                        <Input
                          inputMode="decimal"
                          value={creditAmount}
                          placeholder={(creditLeftCents / 100).toFixed(2)}
                          onChange={(e) => setCreditAmount(e.target.value)}
                        />
                      </Field>
                    </span>
                  </>
                }
                // Awaited: a refusal from the server stays in the dialog.
                onConfirm={() => credit.mutateAsync(creditLeftCents)}
                needs={{ invoicing: ["create"] }}
              >
                Credit note
              </ConfirmButton>
            ) : null}
            {/*
              A structured e-invoice, where the data allows one. Offered only
              when it would actually validate: a download that fails is worse
              than a button that explains itself.
            */}
            {eInvoice.data?.en16931.ready ? (
              <Button
                variant="secondary"
                onClick={() =>
                  window.open(
                    `/api/invoices/${id}/einvoice.xml`,
                    "_blank",
                    "noopener",
                  )
                }
              >
                E-invoice (XML)
              </Button>
            ) : null}
            {eInvoice.data?.peppol.ready ? (
              <Button
                variant="secondary"
                onClick={() =>
                  window.open(
                    `/api/invoices/${id}/einvoice.xml?profile=peppol`,
                    "_blank",
                    "noopener",
                  )
                }
              >
                Peppol XML
              </Button>
            ) : null}
            {eInvoice.data?.xrechnung.ready ? (
              <Button
                variant="secondary"
                onClick={() =>
                  window.open(
                    `/api/invoices/${id}/einvoice.xml?profile=xrechnung`,
                    "_blank",
                    "noopener",
                  )
                }
              >
                XRechnung
              </Button>
            ) : null}
            {/*
              And putting it on the network, which is a different act from
              downloading it. Offered only when there is an access point to
              send through and a document Peppol would accept — the two
              failures a business would otherwise meet one after the other.
            */}
            {peppol.data?.connection && eInvoice.data?.peppol.ready ? (
              <Button
                needs={{ invoicing: ["send"] }}
                variant="secondary"
                disabled={sendOverPeppol.isPending}
                onClick={() => sendOverPeppol.mutate()}
              >
                {sendOverPeppol.isPending
                  ? "Sending…"
                  : peppol.data.connection.sandbox
                    ? "Send over Peppol (sandbox)"
                    : "Send over Peppol"}
              </Button>
            ) : null}
            {/*
              Why the button above is absent, when it is.

              Silence would be the wrong answer here: a business in the EU that
              needs a structured invoice would never learn the feature exists,
              and would find out from a rejected submission instead. Shown only
              once somebody has set their own country — a business that has
              never engaged with structured invoicing is not nagged about it on
              every invoice. And only where the standard applies: a US or
              Canadian business cannot issue one at all, so "not yet sendable"
              would sit on every invoice it ever raised, about nothing it can
              act on.
            */}
            {eInvoice.data &&
            !eInvoice.data.en16931.ready &&
            eInvoice.data.en16931.inScope &&
            eInvoice.data.en16931.country ? (
              <p className="w-full text-xs" style={muted}>
                Not yet sendable as a structured e-invoice:{" "}
                {eInvoice.data.en16931.missing.join("; ")}.
              </p>
            ) : null}
            {/*
              The stricter rulebooks, once the floor is met. The extra asks —
              a buyer reference, an IBAN — belong to the network or to
              Germany, and saying which spares a business fixing them one
              rejection at a time.
            */}
            {eInvoice.data?.en16931.ready && !eInvoice.data.peppol.ready ? (
              <p className="w-full text-xs" style={muted}>
                For the Peppol network it still needs:{" "}
                {eInvoice.data.peppol.missing.join("; ")}.
              </p>
            ) : null}
            {eInvoice.data?.en16931.ready &&
            !eInvoice.data.xrechnung.ready &&
            eInvoice.data.xrechnung.country === "DE" ? (
              <p className="w-full text-xs" style={muted}>
                As a German XRechnung it still needs:{" "}
                {eInvoice.data.xrechnung.missing.join("; ")}.
              </p>
            ) : null}
            {/* The customer's own page is the copy that prints, and it has
                the Save as PDF button. It answers only while shared. */}
            {invoice.published && invoice.shareToken ? (
              <a
                className="link self-center text-sm"
                href={`/share/invoice/${invoice.shareToken}`}
                target="_blank"
                rel="noreferrer"
              >
                Print or save as PDF
              </a>
            ) : null}
            <button
              type="button"
              className="text-sm link-muted"
              onClick={() => go("invoicing", "Invoices")}
            >
              Back to the list
            </button>
          </div>
          {act.error ? <ErrorNote error={act.error} /> : null}
          {share.error ? <ErrorNote error={share.error} /> : null}
          {sendOverPeppol.error ? (
            <ErrorNote error={sendOverPeppol.error} />
          ) : null}

          {/*
            What has been put on the network, and what came back.
            
            "We never received it" is the conversation this answers, and the
            access point's own reference is what a support desk asks for.
            Failures are listed too — an attempt that was refused is the
            thing somebody most needs to see, and it is the one a status
            column on the invoice would have overwritten.
          */}
          {submissions.data?.submissions.length ? (
            <div className="mt-3 flex flex-col gap-(--gap-tight)">
              {submissions.data.submissions.map((sent) => (
                <p key={sent.id} className="text-xs" style={muted}>
                  {sent.status === "failed"
                    ? "Refused by the access point"
                    : `Sent to ${sent.recipient ?? "the network"}`}
                  {sent.sandbox ? " (sandbox)" : ""} ·{" "}
                  {formatDate(sent.createdAt)}
                  {sent.detail ? ` — ${sent.detail}` : ""}
                </p>
              ))}
            </div>
          ) : null}
        </Card>

        {/* A credit note is owed by the business, so nothing is paid on it. */}
        {!isDraft && !isVoid && !isCredit ? (
          <Payments
            invoiceId={invoice.id}
            payments={payments}
            balanceDue={data.balanceDue}
            earlyPayment={data.earlyPayment}
            alreadyTaken={data.earlyDiscountTakenCents > 0}
            availableCreditCents={data.availableCreditCents}
            onDone={refresh}
          />
        ) : null}
      </div>
    </div>
  );
}

/**
 * The money actually received, and a way to record more of it.
 *
 * Partial payments are the normal case, not the exception — a deposit and a
 * balance is how most trades are paid — so the box is prefilled with what is
 * still owed rather than with the invoice total.
 */
function Payments({
  invoiceId,
  payments,
  balanceDue,
  earlyPayment,
  alreadyTaken,
  availableCreditCents,
  onDone,
}: {
  invoiceId: string;
  payments: Detail["payments"];
  balanceDue: number;
  earlyPayment: Detail["earlyPayment"];
  alreadyTaken: boolean;
  availableCreditCents: number;
  onDone: () => void;
}) {
  const [amount, setAmount] = useState("");
  const [method, setMethod] = useState("manual");
  const [receivedAt, setReceivedAt] = useState("");
  const [takeDiscount, setTakeDiscount] = useState(false);
  const [gatewayRef, setGatewayRef] = useState("");
  // What the last payment held back as credit, said once rather than left
  // silent — silence on exactly this is the bug this whole thing replaces.
  const [creditNotice, setCreditNotice] = useState<number | null>(null);

  /**
   * Whether there is a discount to take right now.
   *
   * The server decides: it computes the same terms this reads, and it refuses
   * a discount whose window has closed rather than settling the invoice for
   * less than it asks. Deciding it here as well would be two clocks.
   */
  const canTakeDiscount =
    Boolean(earlyPayment.deadline) && earlyPayment.open && !alreadyTaken;

  /*
   * Read strictly. This box took the commas out and then read a float, so
   * "1,50" was recorded as a payment of a hundred and fifty, and "1e2" as a
   * hundred. What cannot be read is said under the box and nothing is sent.
   */
  const amountSaysId = useId();
  const read = typedMoney(amount);
  const unreadable =
    amount.trim() && "reason" in read
      ? read.reason
      : amount.trim() && "cents" in read && !(read.cents > 0)
        ? "A payment is an amount above zero."
        : undefined;

  const record = useMutation({
    mutationFn: () =>
      api<{ creditGrantedCents: number }>(
        `/api/invoices/${invoiceId}/payments`,
        {
          method: "POST",
          body: JSON.stringify({
            amountCents: "cents" in read ? read.cents : 0,
            method,
            // Blank means today, which is the common case; a cheque that
            // cleared on Friday and is entered on Monday belongs to Friday.
            receivedAt: receivedAt || null,
            applyEarlyDiscount: takeDiscount,
            gatewayRef: gatewayRef.trim() || null,
          }),
        },
      ),
    onSuccess: (result) => {
      setAmount("");
      setReceivedAt("");
      setTakeDiscount(false);
      setGatewayRef("");
      setCreditNotice(
        result.creditGrantedCents > 0 ? result.creditGrantedCents : null,
      );
      onDone();
    },
  });

  const applyCredit = useMutation({
    mutationFn: () =>
      api(`/api/invoices/${invoiceId}/apply-credit`, { method: "POST" }),
    onSuccess: onDone,
  });

  return (
    <Card>
      <SectionHeading>Payments</SectionHeading>

      {payments.length === 0 ? (
        <p className="text-sm" style={muted}>
          Nothing received yet.
        </p>
      ) : (
        <ul className="mb-3 flex flex-col gap-(--gap-tight) text-sm">
          {payments.map((payment) => (
            <li
              key={payment.id}
              className="flex items-baseline justify-between gap-2"
            >
              <span style={muted}>
                {formatDate(payment.receivedAt)}
                <span className="ml-1.5 text-xs">{payment.method}</span>
              </span>
              <span className="money">{formatMoney(payment.amountCents)}</span>
            </li>
          ))}
        </ul>
      )}

      {creditNotice ? (
        <p className="mb-3 text-sm" style={{ color: "var(--text-success)" }}>
          {formatMoney(creditNotice)} more than owed — held as credit on this
          customer's account.
        </p>
      ) : null}

      {balanceDue > 0 && availableCreditCents > 0 ? (
        <div
          className="mb-3 flex items-center justify-between gap-2 rounded border p-2 text-sm"
          style={border}
        >
          <span>
            This customer has {formatMoney(availableCreditCents)} of credit
            available.
          </span>
          <Button
            variant="secondary"
            needs={{ invoicing: ["update"] }}
            onClick={() => applyCredit.mutate()}
            disabled={applyCredit.isPending}
          >
            {applyCredit.isPending ? "Applying…" : "Apply it"}
          </Button>
        </div>
      ) : null}
      {applyCredit.error ? <ErrorNote error={applyCredit.error} /> : null}

      {balanceDue > 0 ? (
        <div
          className="flex flex-col gap-(--gap-toolbar) border-t pt-3"
          style={border}
        >
          {/*
            Three across while this card has the width, stacked once it does
            not.

            `sm:` asks about the window, and from 1024px up this card is in
            a 20rem column beside the invoice — so the window got wider, the
            card got narrower, and the row went to three columns of about
            ninety pixels: "Bank tra…" in the method picker and "mm/dd/" in
            the date. A person choosing how they were paid could not read
            the choices.
          */}
          <div className="grid gap-2 sm:grid-cols-3 lg:grid-cols-1">
            <Field label="Record a payment">
              <Input
                value={amount}
                inputMode="decimal"
                placeholder={(balanceDue / 100).toFixed(2)}
                aria-label="Amount received"
                aria-invalid={unreadable ? true : undefined}
                aria-describedby={unreadable ? amountSaysId : undefined}
                onChange={(e) => setAmount(e.target.value)}
              />
              {unreadable ? (
                <span
                  id={amountSaysId}
                  role="alert"
                  className="mt-1 block text-xs"
                  style={{ color: "var(--text-danger)" }}
                >
                  {unreadable}
                </span>
              ) : null}
            </Field>
            <Field label="How">
              {/* Recorded because a business reconciling a bank statement
                  needs to know which payments to look for in it. */}
              <Select
                value={method}
                aria-label="Payment method"
                onChange={(e) => setMethod(e.target.value)}
              >
                <option value="manual">Bank transfer</option>
                <option value="cash">Cash</option>
                <option value="card">Card</option>
                <option value="cheque">Cheque</option>
                <option value="other">Something else</option>
              </Select>
            </Field>
            <Field label="When">
              <Input
                type="date"
                value={receivedAt}
                aria-label="Date received"
                onChange={(e) => setReceivedAt(e.target.value)}
              />
            </Field>
          </div>
          <Field
            label="Reference"
            hint="What it says on the statement. Stored, never shown to the customer."
          >
            <Input
              value={gatewayRef}
              placeholder="FT24091200123"
              aria-label="Payment reference"
              onChange={(e) => setGatewayRef(e.target.value)}
            />
          </Field>
          {canTakeDiscount ? (
            <label className="flex items-start gap-2 text-sm">
              <input
                type="checkbox"
                className="mt-0.5"
                checked={takeDiscount}
                onChange={(e) => {
                  setTakeDiscount(e.target.checked);
                  // The discounted total is what they owe if they are taking
                  // it, so offering the old figure would invite a short
                  // payment that leaves a balance nobody owes.
                  if (e.target.checked) {
                    setAmount(
                      (earlyPayment.discountedTotalCents / 100).toFixed(2),
                    );
                  }
                }}
              />
              <span>
                They paid early — take {formatMoney(earlyPayment.savingCents)}{" "}
                off
                {earlyPayment.deadline ? (
                  <span style={muted}>
                    {" "}
                    (offer stands until {formatDate(earlyPayment.deadline)})
                  </span>
                ) : null}
              </span>
            </label>
          ) : null}

          <div className="flex items-center gap-2">
            <Button
              needs={{ invoicing: ["update"] }}
              onClick={() => record.mutate()}
              disabled={record.isPending || !amount.trim() || !!unreadable}
            >
              {record.isPending ? "Recording…" : "Record it"}
            </Button>
            <button
              type="button"
              className="text-sm link-muted"
              onClick={() => setAmount((balanceDue / 100).toFixed(2))}
            >
              Paid in full
            </button>
          </div>
          {record.error ? <ErrorNote error={record.error} /> : null}
        </div>
      ) : null}
    </Card>
  );
}
