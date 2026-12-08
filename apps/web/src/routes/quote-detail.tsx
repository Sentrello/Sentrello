import { lineAmountCents } from "@sentrello/db/money";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { api } from "../lib/api";
import { RelatedLink, useNavigation } from "../lib/navigation";
import {
  Button,
  border,
  Card,
  ErrorNote,
  formatDate,
  formatMoney,
  Loading,
  muted,
  Row,
  SectionHeading,
  Table,
} from "../lib/ui";

/**
 * One quote, to be looked at.
 *
 * Pressing a quote's number opened the editor, because the editor was the only
 * screen a quote had. So checking what was offered meant opening something
 * that could change it, a quote that had become an invoice opened an editor
 * the server then refused to save, and a quote from before 2.0.6 listed its
 * taxes in the order they were stored. This is the document as the customer's
 * copy reads, with what can be done from here beside it; the editor is one of
 * those things, offered while the server would still take the edit.
 */

interface Detail {
  quote: {
    id: string;
    number: string;
    status: string;
    currency: string;
    issueDate: string;
    validUntil: string | null;
    subtotalCents: number;
    discountCents: number;
    taxCents: number;
    totalCents: number;
    notes: string | null;
    published: boolean;
    shareToken: string | null;
    firstViewedAt: string | null;
    viewCount: number;
    convertedInvoiceId: string | null;
    deletedAt: string | null;
  };
  lines: {
    id: string;
    description: string;
    quantityMilli: number;
    unit: string | null;
    unitPriceCents: number;
  }[];
  /** Already in printing order: the server puts the federal tax first. */
  bands: { id: string; name: string; taxCents: number }[];
  contact: { id: string; name: string } | null;
  /** Who it is made out to, as the customer's own copy prints them. */
  buyer: {
    name: string;
    company: string | null;
    address: string | null;
  } | null;
  /** What it became, once it has. */
  invoice: { id: string; number: string } | null;
  /** Decided by the server, on the business's own day. */
  expired: boolean;
}

/**
 * What a quote is, in a word. One reading for the list and for this screen,
 * so the two cannot call the same quote different things.
 */
export function statusOf(quote: {
  status: string;
  expired: boolean;
  convertedInvoiceId: string | null;
  deletedAt: string | null;
}): { label: string; tone: string } {
  if (quote.deletedAt) return { label: "Deleted", tone: "var(--text-muted)" };
  if (quote.convertedInvoiceId) {
    return { label: "Invoiced", tone: "var(--text-success)" };
  }
  switch (quote.status) {
    case "accepted":
      return { label: "Accepted", tone: "var(--text-success)" };
    case "declined":
      return { label: "Declined", tone: "var(--text-danger)" };
    case "draft":
      return { label: "Draft", tone: "var(--text-muted)" };
    default:
      // Expired is about today, not about the column.
      return quote.expired
        ? { label: "Expired", tone: "var(--text-warning)" }
        : { label: "Sent", tone: "var(--text-info)" };
  }
}

/** "1.5" reads better than "1.500". Quantity is stored in thousandths. */
function quantity(milli: number): string {
  const value = milli / 1000;
  return Number.isInteger(value) ? String(value) : value.toFixed(2);
}

export function QuoteDetail({
  quoteId,
  onEdit,
  onBack,
  onChanged,
}: {
  quoteId: string;
  onEdit: () => void;
  onBack: () => void;
  /** Something about it changed that the list behind this shows. */
  onChanged: () => void;
}) {
  const qc = useQueryClient();
  const { open } = useNavigation();
  const [copied, setCopied] = useState(false);

  // The editor's own key and address, so opening it from here starts from
  // what is on screen rather than from a second fetch.
  const { data, isLoading, error } = useQuery({
    queryKey: ["quote", quoteId],
    queryFn: () => api<Detail>(`/api/quotes/${quoteId}`),
  });

  const refresh = () => {
    qc.invalidateQueries({ queryKey: ["quote", quoteId] });
    onChanged();
  };

  const act = useMutation({
    mutationFn: (path: "send" | "unshare") =>
      api(`/api/quotes/${quoteId}/${path}`, { method: "POST" }),
    onSuccess: refresh,
  });

  const share = useMutation({
    mutationFn: () =>
      api<{ url: string }>(`/api/quotes/${quoteId}/share`, { method: "POST" }),
    onSuccess: (result) => {
      navigator.clipboard?.writeText(result.url);
      setCopied(true);
      refresh();
    },
  });

  const convert = useMutation({
    mutationFn: () =>
      api<{ invoice: { id: string; number: string } }>(
        `/api/quotes/${quoteId}/convert`,
        { method: "POST" },
      ),
    onSuccess: ({ invoice }) => {
      refresh();
      open({
        moduleId: "invoicing",
        recordId: invoice.id,
        title: invoice.number,
      });
    },
  });

  if (isLoading) return <Loading />;
  if (error) return <ErrorNote error={error} />;
  if (!data) return null;

  const { quote, lines, bands, contact, buyer, invoice } = data;
  const shown = statusOf({ ...quote, expired: data.expired });
  const money = (cents: number) => formatMoney(cents, quote.currency);
  /*
   * The server's own conditions, not stricter ones. It takes an edit and a
   * conversion until the quote has become an invoice, and sends a quote that
   * is still a draft; a quote in the bin is brought back from the list first.
   */
  const onOffer = !quote.convertedInvoiceId && !quote.deletedAt;

  return (
    <div className="grid grid-cols-[minmax(0,1fr)] gap-4 lg:grid-cols-[minmax(0,1fr)_minmax(0,20rem)]">
      <div className="flex flex-col gap-(--gap-stack)">
        <Card>
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div className="min-w-0">
              <p className="font-semibold text-lg">
                Quote {quote.number}{" "}
                <span
                  className="font-normal text-sm"
                  style={{ color: shown.tone }}
                >
                  {shown.label}
                </span>
              </p>
              <p className="text-sm" style={muted}>
                Issued {formatDate(quote.issueDate)}
                {quote.validUntil
                  ? ` · valid until ${formatDate(quote.validUntil)}`
                  : ""}
              </p>
              {contact ? (
                <div className="mt-1 text-sm">
                  <p>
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
                  </p>
                  {buyer?.company ? <p>{buyer.company}</p> : null}
                  {buyer?.address ? (
                    <p className="whitespace-pre-line" style={muted}>
                      {buyer.address}
                    </p>
                  ) : null}
                </div>
              ) : null}
              {/* What it became. The invoice is the document that posted to
                  the books, so from here on it is the one to open. */}
              {invoice ? (
                <p className="mt-1 text-sm">
                  <span style={muted}>Invoiced as </span>
                  <RelatedLink
                    to={{
                      moduleId: "invoicing",
                      recordId: invoice.id,
                      title: invoice.number,
                    }}
                  >
                    {invoice.number}
                  </RelatedLink>
                </p>
              ) : null}
            </div>

            <div className="text-right text-sm" style={muted}>
              {quote.firstViewedAt ? (
                <>
                  <p>Opened {formatDate(quote.firstViewedAt)}</p>
                  <p className="text-xs">
                    {quote.viewCount} time{quote.viewCount === 1 ? "" : "s"}
                  </p>
                </>
              ) : quote.published ? (
                <p>Not opened yet</p>
              ) : (
                <p>No link sent</p>
              )}
            </div>
          </div>
        </Card>

        <Card className="table-inset p-0">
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
                <td className="py-2">{line.description}</td>
                <td className="money">
                  {quantity(line.quantityMilli)}
                  {line.unit && line.unit !== "piece" ? (
                    <>
                      {" "}
                      <span className="text-xs" style={muted}>
                        {line.unit}
                      </span>
                    </>
                  ) : null}
                </td>
                <td className="money">{money(line.unitPriceCents)}</td>
                <td className="money">
                  {money(
                    lineAmountCents(line.quantityMilli, line.unitPriceCents),
                  )}
                </td>
              </Row>
            ))}
          </Table>
        </Card>

        {quote.notes ? (
          <Card>
            <p className="whitespace-pre-line text-sm">{quote.notes}</p>
          </Card>
        ) : null}
      </div>

      <div className="flex flex-col gap-(--gap-stack)">
        <Card>
          <table className="w-full text-sm">
            <tbody>
              <tr>
                <td style={muted}>Subtotal</td>
                <td className="money">{money(quote.subtotalCents)}</td>
              </tr>
              {quote.discountCents > 0 ? (
                <tr>
                  <td style={muted}>Discount</td>
                  <td className="money">−{money(quote.discountCents)}</td>
                </tr>
              ) : null}
              {/* As banded when the quote was written, in the order the
                  server hands them over: the federal tax first. */}
              {bands
                .filter((band) => band.taxCents !== 0)
                .map((band) => (
                  <tr key={band.id} data-band>
                    <td style={muted}>{band.name}</td>
                    <td className="money">{money(band.taxCents)}</td>
                  </tr>
                ))}
              <tr className="border-t font-semibold" style={border}>
                <td className="pt-1">Total</td>
                <td className="money pt-1">{money(quote.totalCents)}</td>
              </tr>
            </tbody>
          </table>
        </Card>

        <Card>
          <SectionHeading>What can be done</SectionHeading>
          <div className="flex flex-wrap gap-2">
            {onOffer ? (
              <Button needs={{ invoicing: ["update"] }} onClick={onEdit}>
                Edit
              </Button>
            ) : null}
            {onOffer && quote.status === "draft" ? (
              <Button
                variant="secondary"
                needs={{ invoicing: ["send"] }}
                onClick={() => act.mutate("send")}
                disabled={act.isPending}
              >
                Send it
              </Button>
            ) : null}
            {!quote.deletedAt ? (
              <Button
                variant="secondary"
                needs={{ invoicing: ["send"] }}
                onClick={() => share.mutate()}
                disabled={share.isPending}
              >
                {copied ? "Link copied" : "Copy a link"}
              </Button>
            ) : null}
            {quote.published ? (
              <Button
                variant="secondary"
                needs={{ invoicing: ["send"] }}
                onClick={() => act.mutate("unshare")}
                disabled={act.isPending}
              >
                Stop sharing
              </Button>
            ) : null}
            {/* Once, and only once: a second conversion is a second bill. */}
            {onOffer ? (
              <Button
                variant="secondary"
                needs={{ invoicing: ["create"] }}
                onClick={() => convert.mutate()}
                disabled={convert.isPending}
              >
                Turn into an invoice
              </Button>
            ) : null}
            {/* The customer's own page is the copy that prints, and it has
                the Save as PDF button. It answers only while shared. */}
            {quote.published && quote.shareToken ? (
              <a
                className="link self-center text-sm"
                href={`/share/quote/${quote.shareToken}`}
                target="_blank"
                rel="noreferrer"
              >
                Print or save as PDF
              </a>
            ) : null}
            <button
              type="button"
              className="text-sm link-muted"
              onClick={onBack}
            >
              Back to the list
            </button>
          </div>
          {act.error ? <ErrorNote error={act.error} /> : null}
          {share.error ? <ErrorNote error={share.error} /> : null}
          {convert.error ? <ErrorNote error={convert.error} /> : null}
        </Card>
      </div>
    </div>
  );
}
