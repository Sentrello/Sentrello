import {
  documentTotals,
  nationalFirst,
  printsFirst,
} from "@sentrello/db/money";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { api, type Contact } from "../lib/api";
import { taxWord } from "../lib/country-data";
import { Icon } from "../lib/icons";
import {
  type Figure,
  shown as inBox,
  problem,
  read,
  toCents,
} from "../lib/money";
import { RecordPicker } from "../lib/record-picker";
import {
  Button,
  border,
  businessCountry,
  businessToday,
  Card,
  ErrorNote,
  Field,
  formatMoney,
  Input,
  Loading,
  muted,
  Page,
  SectionHeading,
  Select,
  Textarea,
  Toolbar,
} from "../lib/ui";
import { useUnsaved } from "../lib/unsaved";

/**
 * Writing an invoice.
 *
 * Three cards, in this order: who it is for and when it is due; what is on it;
 * and what it comes to. The middle one is where all the time goes, so it gets
 * the width.
 *
 * The totals are worked out here as somebody types **and** on the server when
 * it saves. That is a deliberate second copy: a form that cannot show a
 * running total is a form people check on a calculator, and a total the
 * browser decides is a total a customer could edit. The screen's figure is a
 * preview; the server's is the invoice.
 */

interface TaxDefinition {
  id: string;
  name: string;
  /** Millionths — null on rows saved before the finer unit. */
  ratePpm: number | null;
  /** Basis points; the exact figure when `ratePpm` is null. */
  rateBp: number;
  categoryCode: string;
  compound: boolean;
  isDefault: boolean;
  active: boolean;
  /** "CA" for GST, "CA-QC" for QST: read here only to order a line's taxes. */
  jurisdiction?: string | null;
}

interface BillableItem {
  id: string;
  name: string;
  description: string | null;
  unitPriceCents: number;
  unit: string;
  taxDefinitionId: string | null;
  active: boolean;
}

/** Only the fields the editor puts back into its boxes. */
interface DocumentShape {
  contactId: string | null;
  /** Fixed when the document was raised, with the rate of that day. */
  currency?: string;
  notes: string | null;
  templateId: string | null;
  discountType: string | null;
  discountValue: number | null;
  dueDate?: string | null;
  paymentTerms?: string | null;
  buyerReference?: string | null;
  validUntil?: string | null;
  exemptionCertificateId?: string | null;
  earlyDiscountType?: string | null;
  earlyDiscountValue?: number | null;
  earlyDiscountDays?: number | null;
  /** The prices on this document already contain the tax. */
  pricesIncludeTax?: boolean;
  /**
   * When the document last changed, which is what Save claims back.
   *
   * Two people editing one draft used to overwrite each other in silence. The
   * editor sends this version with the write and the server refuses one that
   * has moved since — see `movedSince` in the module.
   */
  updatedAt?: string;
}

/** A stored discount (basis points or cents) as its box shows it. */
function boxed(
  type: string | null | undefined,
  value: number | null | undefined,
) {
  if (!type || !value) return "";
  return type === "percent"
    ? inBox(value, "percent", 2)
    : (value / 100).toFixed(2);
}

interface LineDraft {
  /**
   * A client-side identity, so React can tell two blank rows apart.
   *
   * Given at creation rather than using the array index: removing the second
   * of three lines with an index key makes React reuse the third row's DOM
   * for the second, and whatever was half-typed in it moves up a row.
   */
  key: string;
  billableItemId: string | null;
  description: string;
  /** What the box holds, as typed. Parsed on save, not on every keystroke. */
  quantity: string;
  unitPrice: string;
  unit: string;
  /**
   * Every tax on the line, in charging order.
   *
   * A list because Canada needs one: GST beside a provincial PST is two
   * taxes on the same line. One entry is the ordinary case everywhere else.
   */
  taxDefinitionIds: string[];
  /**
   * Whether somebody chose this line's tax, "No tax" included.
   *
   * A line nobody has touched takes the rates suggested for the customer, and
   * follows them when the customer changes. One somebody has set is theirs.
   */
  taxChosen?: boolean;
}

const blankLine = (
  unit = "piece",
  taxDefinitionIds: string[] = [],
): LineDraft => ({
  key: crypto.randomUUID(),
  billableItemId: null,
  description: "",
  quantity: "1",
  unitPrice: "",
  // Whatever the business sells by first, so the common case needs no press.
  unit,
  // The business's default rate, so a VAT business is not typing VAT in on
  // every line. "Make it the default" saved, and nothing here read it.
  taxDefinitionIds,
});

/**
 * A box as the whole number it is stored as, or zero while it cannot be
 * read. Zero only feeds the preview: `unreadable` below keeps the buttons
 * shut until every box reads, so nothing typed is saved as something else.
 *
 * These read a float with the commas taken out, so "1,50" on a line was a
 * hundred and fifty, "1.500" in Berlin was one and a half, and "12abc" was
 * twelve.
 */
function figure(typed: string, as: Figure, decimals?: number): number {
  const got = read(typed, as, decimals);
  return "value" in got ? got.value : 0;
}

/** "1.5" → 1500. Quantity is thousandths, so half a day survives. */
const toMilli = (typed: string) => figure(typed, "units");

/** "12.5" → 1250. A discount's percentage is kept in hundredths. */
const toPercentBp = (typed: string) => figure(typed, "share", 2);

const and = (words: string[]) => words.join(" and ");

/**
 * What the hint under the lines says about rates a province charges.
 *
 * It had one sentence for every case. With two rates absent it read "charges
 * GST 5% and QST 9.975%, and you have no rate for it yet", and to a business
 * looking at its own "TVQ 9,975 %", added with the jurisdiction left blank,
 * it said there was no rate at all. A rate that is absent and a rate that is
 * on file with nowhere to belong are two things to put right, so each is
 * said as what it is. And the line is untaxed until then, the taxes the
 * business does have included: said outright, since a line on No tax beside
 * a GST rate on file looks like a mistake.
 *
 * "Jurisdiction", not "province": the rate with nowhere to belong can be
 * GST, whose jurisdiction is CA, and that was told to set its province. And
 * two of them are "them".
 */
function missingRatesHint(
  names: string[],
  rates: { name: string; jurisdiction: string; unfiled?: string }[],
): { text: string; button: string } {
  const absent = rates.filter((r) => !r.unfiled);
  const unfiled = rates.filter((r) => r.unfiled);
  const many = names.length > 1;
  const places = and(rates.map((r) => r.jurisdiction));
  const where = `the jurisdiction${rates.length > 1 ? "s" : ""} ${places}`;
  const untaxed = "lines you haven't set a tax on carry no tax at all";
  const charges = `This customer's province charges ${and(names)}`;
  if (unfiled.length === 0) {
    return {
      text: `${charges}, and you have no ${many ? "rates for them" : "rate for it"} yet. Until you add ${many ? "them" : "it"}, ${untaxed}. Add ${many ? "them" : "it"} here, or in Invoice settings with ${where}, or choose a tax on each line.`,
      button: `Add ${and(names)}`,
    };
  }
  const own = and(unfiled.map((r) => `"${r.unfiled}"`));
  const one = unfiled.length === 1;
  const onFile = `Your ${own} ${one ? "rate is" : "rates are"} on file with no jurisdiction set, so ${one ? "it" : "they"} can't be matched to this customer`;
  if (absent.length === 0) {
    return {
      text: `${charges}. ${onFile}. Until ${one ? "it has" : "they have"} one, ${untaxed}. Set ${one ? "it" : "them"} here, or in Invoice settings with ${where}, or choose a tax on each line.`,
      button: `Set the jurisdiction on ${and(unfiled.map((r) => r.unfiled ?? ""))}`,
    };
  }
  return {
    text: `${charges}. You have no rate for ${and(absent.map((r) => r.name))} yet. ${onFile}. Until both are put right, ${untaxed}. Do it here, or in Invoice settings with ${where}, or choose a tax on each line.`,
    button: `Add ${and(absent.map((r) => r.name))} and set the jurisdiction`,
  };
}

export function InvoiceForm({
  documentId,
  asQuote = false,
  onDone,
}: {
  /**
   * Absent when raising a new one; the quote's id when `asQuote`.
   *
   * It used to be called `invoiceId`, was accepted, and was then used for
   * nothing but the heading: the form opened blank under "Edit invoice" and
   * saving POSTed, so editing a draft raised a second invoice and left the
   * first alone. It now loads the document and PATCHes it.
   */
  documentId?: string;
  /**
   * Writes a quote instead.
   *
   * One form, because a quote is the same document before it is owed — same
   * lines, same discount, same tax. Two forms would be two places to add a
   * field and one place to forget.
   */
  asQuote?: boolean;
  onDone: (saved?: { id: string; number: string }) => void;
}) {
  /**
   * A half-written document is the most expensive thing to lose in here.
   *
   * This form replaces the list in place, so the rail and the section panel
   * are still beside eight lines of typing and one click threw them away.
   * `useUnsaved` watches this page for a real edit rather than asking the
   * dozen pieces of state below to declare themselves.
   */
  const { settled } = useUnsaved();

  const taxes = useQuery({
    queryKey: ["invoicing-taxes"],
    queryFn: () => api<{ taxes: TaxDefinition[] }>("/api/invoicing/taxes"),
  });
  const items = useQuery({
    queryKey: ["invoicing-items"],
    queryFn: () => api<{ items: BillableItem[] }>("/api/invoicing/items"),
  });
  /**
   * The customer, chosen by searching rather than by scrolling.
   *
   * This was a `<select>` filled from the whole contacts table. That list is
   * capped at a thousand rows, and nothing here read the flag saying so — so a
   * business with more customers than that had some of them simply missing
   * from the picker, always the same ones, with nothing on screen to say why.
   * `RecordPicker` searches the server as somebody types.
   */
  const [customer, setCustomer] = useState<{
    id: string;
    name: string;
    companyId?: string | null;
  } | null>(null);
  /**
   * The rates this customer's own jurisdictions charge, if any.
   *
   * This used to be worked out here: fetch every company, find the one on the
   * chosen contact, read its country and state, and offer the lookup if both
   * looked American. `/api/companies` is capped at a thousand rows and says
   * `truncated: true` when it has cut — which nothing here read, so at a
   * business with more companies than that the customer's address was simply
   * not found. No error, no empty state: the offer just never appeared and
   * the invoice went out with no tax on it. That is worse than a row going
   * missing, because the document looks finished.
   *
   * So the question goes to the server as "who is this for", and the server
   * reads the address. It also answers before anybody clicks, which means the
   * offer appears only when there is something to apply — the old button
   * showed itself on any US address and then quietly did nothing when no rate
   * matched.
   */
  const localRates = useQuery({
    queryKey: ["us-taxes", customer?.id],
    // A quote too: it used to be left out, so the price a customer agreed to
    // had no tax on it and the invoice made from it did not either.
    enabled: Boolean(customer?.id),
    queryFn: () =>
      api<{
        taxes: { id: string }[];
        missing?: string[];
        missingRates?: {
          name: string;
          jurisdiction: string;
          /** The business's own rate for it, on file with no jurisdiction. */
          unfiled?: string;
        }[];
      }>(
        `/api/invoicing/us-taxes?contactId=${encodeURIComponent(customer?.id ?? "")}`,
      ),
  });
  const qc = useQueryClient();
  /**
   * Adds the rates the hint names, filed under the right jurisdiction.
   *
   * The hint sent people to Invoice settings, where the jurisdiction box said
   * it was for US sales tax and to leave it blank elsewhere. They did, and a
   * QST with no jurisdiction matches no province. The server knows which
   * jurisdiction each rate needs, so the hint's own button asks it.
   */
  const addMissing = useMutation({
    mutationFn: () =>
      api("/api/invoicing/us-taxes/missing", {
        method: "POST",
        body: JSON.stringify({ contactId: customer?.id }),
      }),
    onSuccess: async () => {
      // The rate list first, so the line's picker can show what is suggested.
      await qc.invalidateQueries({ queryKey: ["invoicing-taxes"] });
      await qc.invalidateQueries({ queryKey: ["us-taxes"] });
    },
  });
  /**
   * The terms and the units this business offers.
   *
   * Both were free-text boxes, which is how one business ends up with "hour",
   * "hours", "hr" and "Hrs" on four invoices, and with payment terms that say
   * thirty days beside a due date somebody set to next Tuesday.
   */
  const letterheads = useQuery({
    queryKey: ["invoicing-templates"],
    queryFn: () =>
      api<{ templates: { id: string; name: string; isDefault: boolean }[] }>(
        "/api/invoicing/templates",
      ),
  });
  /**
   * The customer's exemption certificates, for the US sales-tax case.
   *
   * Fetched once and filtered to the chosen customer's company: a reseller
   * or a non-profit is invoiced under a recorded certificate, and choosing
   * it here is what makes the sale exempt — and defensible later.
   */
  const exemptions = useQuery({
    queryKey: ["invoicing-exemptions"],
    queryFn: () =>
      api<{
        certificates: {
          id: string;
          companyId: string;
          number: string;
          state: string;
          status: string;
        }[];
      }>("/api/invoicing/exemptions"),
  });
  const billing = useQuery({
    queryKey: ["invoicing-billing"],
    queryFn: () =>
      api<{
        baseCurrency: string;
        /** The business's own, then every one it has recorded a rate for. */
        currencies: string[];
        settings: {
          paymentTermOptions: { label: string; days: number }[];
          units: string[];
          pricesIncludeTax?: boolean;
        };
      }>("/api/invoicing/settings"),
  });

  const [dueDate, setDueDate] = useState("");
  const [validUntil, setValidUntil] = useState("");
  /**
   * What this one is priced in. Empty means the business's own currency.
   *
   * A choice rather than a constant, and only among the currencies a rate has
   * been recorded for — the route refuses the rest, so offering them would be
   * offering a document that cannot be saved.
   */
  const [currency, setCurrency] = useState("");
  const [paymentTerms, setPaymentTerms] = useState("");
  const [buyerReference, setBuyerReference] = useState("");
  const [notes, setNotes] = useState("");
  /** Which letterhead this one goes out on. Empty means the business's own. */
  const [templateId, setTemplateId] = useState("");
  const [discountType, setDiscountType] = useState("");
  const [discountValue, setDiscountValue] = useState("");
  // Pay early, pay less. An invoice thing only — a quote is not owed yet.
  const [earlyType, setEarlyType] = useState("");
  const [earlyValue, setEarlyValue] = useState("");
  const [earlyDays, setEarlyDays] = useState("10");
  // The certificate this sale is exempt under, or nothing. Invoices only.
  const [exemptionCertificateId, setExemptionCertificateId] = useState("");
  const [lines, setLines] = useState<LineDraft[]>([blankLine()]);

  /**
   * What is already on the document, when one is being edited.
   *
   * Fetched rather than passed in: the list rows carry totals and a customer
   * name, not the lines, and an editor opened from a row that only knows the
   * summary is exactly how this came to open blank.
   */
  const existing = useQuery({
    queryKey: [asQuote ? "quote" : "invoice", documentId],
    enabled: Boolean(documentId),
    queryFn: () =>
      api<{
        quote?: DocumentShape;
        invoice?: DocumentShape;
        /** The document's customer, so the picker needs no lookup of its own. */
        contact?: { id: string; name: string; companyId: string | null } | null;
        lines: {
          description: string;
          quantityMilli: number;
          unitPriceCents: number;
          unit: string | null;
          taxDefinitionId: string | null;
          taxes: { taxDefinitionId: string | null }[] | null;
        }[];
      }>(`/api/${asQuote ? "quotes" : "invoices"}/${documentId}`),
  });

  /**
   * Filled in once, when the document arrives.
   *
   * `loaded` rather than an effect on the data: react-query refetches, and a
   * refetch that overwrote the boxes would take back whatever had been typed
   * since.
   */
  const [loaded, setLoaded] = useState(false);
  /** The rate a new line starts with: the one the business made its default. */
  const defaultTaxIds = (taxes.data?.taxes ?? [])
    .filter((t) => t.isDefault && t.active)
    .map((t) => t.id);
  /** The version this screen is editing, claimed back when Save is pressed. */
  const [seenUpdatedAt, setSeenUpdatedAt] = useState<string | null>(null);
  // Once the rates have answered too: a saved line's taxes are put in order
  // by them, and a line loaded before them would keep the order it was
  // saved in.
  if (documentId && !loaded && existing.data && !taxes.isPending) {
    /*
     * A saved line's taxes, the federal one first.
     *
     * A line keeps its taxes in the order they were written, which before
     * 2.0.6 was by rate. The document itself has printed GST above QST since
     * 2.0.7, and the editor went on opening an older quote with QST in the
     * first box. The same rule the totals are banded by. Only the order of
     * the boxes: the taxes are the same taxes, each on the same base, and a
     * save sends the same set.
     */
    const byId = new Map((taxes.data?.taxes ?? []).map((t) => [t.id, t]));
    const asPrinted = nationalFirst<{ id: string; ratePpm: number }>(({ id }) =>
      printsFirst(byId.get(id) ?? {}),
    );
    const ordered = (ids: string[]) =>
      ids
        .map((id) => {
          const t = byId.get(id);
          return { id, ratePpm: t ? (t.ratePpm ?? t.rateBp * 100) : 0 };
        })
        .sort(asPrinted)
        .map(({ id }) => id);
    const doc = existing.data.quote ?? existing.data.invoice;
    if (doc) {
      setLoaded(true);
      setSeenUpdatedAt(doc.updatedAt ?? null);
      setCustomer(existing.data.contact ?? null);
      setCurrency(doc.currency ?? "");
      setNotes(doc.notes ?? "");
      setTemplateId(doc.templateId ?? "");
      /*
       * Stored in basis points or cents, typed in percent or money: put back
       * the way Save reads it. Put back raw, a $5.00 discount came up as 500
       * and was saved as $500.00, and 10% as 1000%.
       */
      setDiscountType(doc.discountType ?? "");
      setDiscountValue(boxed(doc.discountType, doc.discountValue));
      if (asQuote) {
        setValidUntil(doc.validUntil ? doc.validUntil.slice(0, 10) : "");
      } else {
        setDueDate(doc.dueDate ? doc.dueDate.slice(0, 10) : "");
        setPaymentTerms(doc.paymentTerms ?? "");
        setBuyerReference(doc.buyerReference ?? "");
        setExemptionCertificateId(doc.exemptionCertificateId ?? "");
        // The offer as it stands, so an edit keeps it unless it is changed.
        setEarlyType(doc.earlyDiscountType ?? "");
        setEarlyValue(boxed(doc.earlyDiscountType, doc.earlyDiscountValue));
        if (doc.earlyDiscountDays != null) {
          setEarlyDays(String(doc.earlyDiscountDays));
        }
      }
      setLines(
        existing.data.lines.length
          ? existing.data.lines.map((l) => ({
              key: crypto.randomUUID(),
              billableItemId: null,
              description: l.description,
              quantity: inBox(l.quantityMilli, "quantity"),
              unitPrice: (l.unitPriceCents / 100).toFixed(2),
              unit: l.unit ?? "piece",
              taxDefinitionIds: ordered(
                l.taxes?.length
                  ? l.taxes
                      .map((t) => t.taxDefinitionId)
                      .filter((t): t is string => t !== null)
                  : l.taxDefinitionId
                    ? [l.taxDefinitionId]
                    : [],
              ),
              // Saved with these taxes, so nothing suggests over them.
              taxChosen: true,
            }))
          : [blankLine()],
      );
    }
  }

  const rates = (taxes.data?.taxes ?? []).filter((t) => t.active);

  /*
   * The customer's rates, put on every line nobody has set a tax on.
   *
   * Picking an Ontario customer left every line on No tax, and the rates were
   * one button away that nobody pressed. Suggested rather than forced: a line
   * somebody has chosen for stays as they chose it, and a sale exempt under a
   * certificate is suggested nothing.
   */
  const suggestion = exemptionCertificateId
    ? ""
    : (localRates.data?.taxes ?? []).map((t) => t.id).join(",");
  /*
   * With no customer rates to suggest, a line nobody has chosen for takes the
   * business's default rate instead of falling back to No tax. "Make it the
   * default" saved, and nothing here read it.
   */
  /*
   * What the customer's province charges that this business has no rate for.
   *
   * The server suggests nothing when a rate is missing, and the default then
   * filled the line: a Quebec customer, QST absent and GST the default, was
   * invoiced GST alone, $105.00 for $114.98, on a document that looked
   * finished. Half the tax is worse than none, so the line is left untaxed
   * and the hint under the lines says which rate to add.
   */
  const missingRates = exemptionCertificateId
    ? []
    : (localRates.data?.missing ?? []);
  const missingHint = missingRatesHint(
    missingRates,
    localRates.data?.missingRates ?? [],
  );
  // A sale exempt under a certificate takes nothing, the default included.
  const fallbackTaxes =
    exemptionCertificateId || missingRates.length > 0
      ? ""
      : defaultTaxIds.join(",");
  useEffect(() => {
    const ids = (suggestion || fallbackTaxes).split(",").filter(Boolean);
    setLines((current) =>
      current.map((l) => (l.taxChosen ? l : { ...l, taxDefinitionIds: ids })),
    );
  }, [suggestion, fallbackTaxes]);
  const catalogue = (items.data?.items ?? []).filter((i) => i.active);
  const terms = billing.data?.settings.paymentTermOptions ?? [];
  const units = billing.data?.settings.units ?? [];

  /**
   * Choosing terms sets the date they follow from.
   *
   * "Net 30" and a due date three days out is the contradiction the free-text
   * box invited, and the customer reads whichever suits them.
   */
  const chooseTerms = (label: string) => {
    setPaymentTerms(label);
    const found = terms.find((t) => t.label === label);
    if (!found) return;
    // From the business's today, not the UTC one.
    setDueDate(businessToday({ days: found.days }));
  };

  const taxFor = (id: string) => rates.find((r) => r.id === id);

  /**
   * Whether the prices being typed already contain the tax.
   *
   * A document already raised answers for itself; a new one takes the
   * business's setting, which is the same order the server decides it in. The
   * two must agree or the running total on the screen is not the total that
   * gets saved.
   */
  const pricesIncludeTax =
    (existing.data?.quote ?? existing.data?.invoice)?.pricesIncludeTax ??
    billing.data?.settings.pricesIncludeTax ??
    false;

  /**
   * The running total, from the same function the server uses.
   *
   * Not a second implementation. The screen and the invoice have to agree
   * exactly — including how a discount is apportioned across tax rates, which
   * is the part nobody would notice drifting — and the only way to guarantee
   * that is for both to call the same code. `documentTotals` lives in the db
   * package and touches no database, so the browser can have it.
   *
   * A line still being typed is worth nothing rather than throwing: the
   * preview updates on every keystroke, and half a number is not an error.
   */
  let preview = { subtotal: 0, discount: 0, tax: 0, total: 0 };
  try {
    preview = documentTotals(
      lines.map((l) => ({
        quantity: toMilli(l.quantity) / 1000,
        unitPrice: toCents(l.unitPrice),
        taxRateBp: 0,
        taxes: l.taxDefinitionIds.map((id) => ({
          taxDefinitionId: id,
          ratePpm: taxFor(id)?.ratePpm ?? (taxFor(id)?.rateBp ?? 0) * 100,
          compound: taxFor(id)?.compound ?? false,
        })),
      })),
      discountType === "percent"
        ? {
            type: "percent",
            value: toPercentBp(discountValue),
          }
        : discountType === "amount"
          ? { type: "amount", value: toCents(discountValue) }
          : null,
      { pricesIncludeTax },
    );
  } catch {
    // Mid-keystroke. The buttons are disabled until the lines are usable.
  }

  /**
   * The currency the document's own figures are in.
   *
   * Undefined falls back to the instance's formatting default, which is what
   * every screen did before a document could be in anything else. The
   * catalogue's prices are deliberately left alone: those are what the
   * business charges in its own money, and relabelling them with the
   * customer's symbol would be a conversion nobody performed.
   */
  const shown = currency || billing.data?.baseCurrency || undefined;

  const setLine = (index: number, patch: Partial<LineDraft>) =>
    setLines((current) =>
      current.map((l, i) => (i === index ? { ...l, ...patch } : l)),
    );

  /** Picking from the catalogue fills the line in, and stays editable. */
  const pickItem = (index: number, itemId: string) => {
    const item = catalogue.find((i) => i.id === itemId);
    if (!item) return setLine(index, { billableItemId: null });
    setLine(index, {
      billableItemId: item.id,
      description: item.description?.trim() || item.name,
      unitPrice: (item.unitPriceCents / 100).toFixed(2),
      unit: item.unit,
      // An item with its own tax brings it; one without leaves whatever the
      // line already has, a suggestion included.
      ...(item.taxDefinitionId
        ? { taxDefinitionIds: [item.taxDefinitionId], taxChosen: true }
        : {}),
    });
  };

  const save = useMutation({
    mutationFn: async (status: "draft" | "open") => {
      const body = {
        contactId: customer?.id ?? null,
        /*
         * The currency, only when it is not the business's own.
         *
         * This said `"USD"` on every create and every edit, so a business
         * based in the UK or the EU sent an American invoice from its own
         * main screen — and the route then refused it, correctly, because
         * nobody had recorded a dollar rate. Three of our four markets could
         * not raise an invoice at all, and everything underneath it — the
         * stored rate, settlement gain and loss, period-end revaluation —
         * had worked the whole time. The form simply never asked.
         *
         * Left off when it matches the base, so there is one answer to "what
         * currency is this" and it stays on the server. The field only
         * appears once a rate has been recorded for something, which is why
         * the great majority of businesses never see it and every one of
         * them keeps sending invoices in their own money.
         */
        ...(currency && currency !== billing.data?.baseCurrency
          ? { currency }
          : {}),
        status,
        ...(asQuote
          ? { validUntil: validUntil || undefined }
          : {
              dueDate: dueDate || undefined,
              buyerReference: buyerReference.trim() || null,
              paymentTerms: paymentTerms.trim() || null,
            }),
        templateId: templateId || null,
        notes: notes.trim() || null,
        ...(discountType
          ? {
              discountType,
              discountValue:
                discountType === "percent"
                  ? toPercentBp(discountValue)
                  : toCents(discountValue),
            }
          : {}),
        // Null when there is none, so taking an offer off a draft is said
        // rather than left out and kept.
        ...(asQuote
          ? {}
          : earlyType
            ? {
                earlyDiscountType: earlyType,
                earlyDiscountValue:
                  earlyType === "percent"
                    ? toPercentBp(earlyValue)
                    : toCents(earlyValue),
                earlyDiscountDays: Number.parseInt(earlyDays || "0", 10),
              }
            : { earlyDiscountType: null }),
        ...(asQuote
          ? {}
          : { exemptionCertificateId: exemptionCertificateId || null }),
        lines: lines
          .filter((l) => l.description.trim())
          .map((l) => ({
            billableItemId: l.billableItemId,
            description: l.description.trim(),
            quantityMilli: toMilli(l.quantity),
            unitPriceCents: toCents(l.unitPrice),
            unit: l.unit,
            ...(l.taxDefinitionIds.length
              ? { taxDefinitionIds: l.taxDefinitionIds }
              : {}),
          })),
      };
      // PATCH when there is a document, POST when there is not. Sending a
      // POST with an id in hand is what raised a second invoice every time
      // somebody pressed Edit.
      const path = asQuote ? "/api/quotes" : "/api/invoices";
      const url = documentId ? `${path}/${documentId}` : path;
      const method = documentId ? "PATCH" : "POST";
      /*
       * Which version this screen was editing, sent with the write.
       *
       * The server refuses a write against a document that has changed since,
       * rather than quietly putting these boxes on top of somebody else's work.
       * Only on a PATCH: there is nothing to have moved on a document that does
       * not exist yet.
       */
      const claimed =
        method === "PATCH" && seenUpdatedAt
          ? { expectedUpdatedAt: seenUpdatedAt }
          : {};

      if (asQuote) {
        const res = await api<{ quote: { id: string; number: string } }>(url, {
          method,
          body: JSON.stringify({ ...body, ...claimed }),
        });
        return res.quote;
      }
      const res = await api<{ invoice: { id: string; number: string } }>(url, {
        method,
        body: JSON.stringify({ ...body, ...claimed }),
      });
      return res.invoice;
    },
    onSuccess: (saved) => {
      settled();
      onDone(saved);
    },
  });

  /*
   * The rates, and the settings the figures are read under.
   *
   * `billing` was not waited for, and five things below take a default when it
   * is missing — the units, the payment terms, the currency list, the base
   * currency, and whether a price already contains its tax. The last of those
   * is the one that matters: it defaults to **excluding** tax, so a business
   * that prices gross — which is every business in the UK and the EU — saw a
   * preview with the tax added on top of a figure that already held it, until
   * the second request landed. Right on a fast connection, wrong on a slow one,
   * and the figure somebody reads is the one in front of them.
   *
   * A query that fails is not loading, so a refused fetch still draws the form
   * rather than a spinner. Same as the rates below.
   */
  if (taxes.isLoading || billing.isLoading) return <Loading />;
  /*
   * And it says so when the rates cannot be fetched.
   *
   * Everything below this line is behind that one query, including the form
   * itself — so a screen whose calls are refused sat on a spinner and said
   * nothing. On the screen a business raises its invoices from.
   */
  if (taxes.error) return <ErrorNote error={taxes.error} />;
  /*
   * Before the boxes, because a blank one is a statement too.
   *
   * Nothing below tells a document that failed to load apart from a document
   * with nothing on it, so a fetch that broke drew the editor empty — no
   * customer, no notes, one blank row — for an invoice that has all three.
   * Press Save from there and the PATCH makes the screen true.
   */
  if (existing.error) return <ErrorNote error={existing.error} />;

  // A box that cannot be read shuts the buttons, and says why under itself.
  // Every line counts, described or not: a price left unreadable on a line
  // somebody is about to describe is still a price that would be misread.
  const unreadable =
    lines.some(
      (l) => problem(l.quantity, "units") || problem(l.unitPrice, "money"),
    ) ||
    (discountType
      ? problem(
          discountValue,
          discountType === "percent" ? "share" : "price",
          2,
        )
      : undefined) ||
    (!asQuote && earlyType
      ? problem(earlyValue, earlyType === "percent" ? "share" : "price", 2)
      : undefined);
  /*
   * A figure left out of a line that is going on the document.
   *
   * A blank quantity and a blank price were each saved as nought: the line
   * went out at no charge, and nobody had typed a nought. A line with nothing
   * described is not sent, so it is not asked.
   */
  const missing = (l: (typeof lines)[number], box: "quantity" | "unitPrice") =>
    l.description.trim() && !l[box].trim()
      ? box === "quantity"
        ? "Enter a quantity."
        : "Enter a price. Type 0 if there is no charge."
      : undefined;
  const leftOut = lines.some(
    (l) => missing(l, "quantity") || missing(l, "unitPrice"),
  );
  /*
   * A discount of more than there is to take it off.
   *
   * It was capped at the subtotal without a word, so "150" in the box saved
   * as everything, on a screen that still said 150.
   */
  const tooMuchOff =
    discountType === "amount" &&
    !unreadable &&
    toCents(discountValue) > preview.subtotal
      ? `A discount is at most the subtotal, ${formatMoney(preview.subtotal, shown)}.`
      : undefined;
  const described = lines.filter((l) => l.description.trim());
  // Deductions with nothing to deduct from: every described line is under
  // nought. It used to be told there was no line with a description.
  const onlyDeductions =
    described.length > 0 && described.every((l) => toCents(l.unitPrice) < 0);
  const usable =
    !unreadable &&
    !leftOut &&
    !tooMuchOff &&
    described.length > 0 &&
    !onlyDeductions;
  const blocked = unreadable
    ? "One of the figures above cannot be read."
    : leftOut
      ? "A line above is missing its quantity or its price."
      : tooMuchOff
        ? "The discount is more than the subtotal."
        : onlyDeductions
          ? "A line under nought is a deduction, and there has to be a line it comes off."
          : "At least one line with a description.";

  return (
    <Page editor>
      <Toolbar>
        {/* the form's own title, not a section within it — matches invoice-detail.tsx's <p>, not SectionHeading */}
        <p className="font-semibold text-lg">
          {documentId
            ? asQuote
              ? "Edit quote"
              : "Edit invoice"
            : asQuote
              ? "New quote"
              : "New invoice"}
        </p>
        <button
          type="button"
          className="ml-auto text-sm link-muted"
          onClick={() => onDone()}
        >
          Cancel
        </button>
      </Toolbar>

      <Card>
        <SectionHeading>
          {asQuote ? "Quote details" : "Invoice details"}
        </SectionHeading>
        <div className="grid gap-(--gap-toolbar) sm:grid-cols-3">
          <Field label="Customer">
            <RecordPicker<Contact>
              path="/api/contacts"
              resource="contacts"
              value={customer}
              onChange={setCustomer}
              placeholder="Choose a customer"
              clearLabel="No customer"
              noun="customer"
            />
          </Field>
          {!asQuote &&
            (() => {
              const company = customer?.companyId;
              const usable = (exemptions.data?.certificates ?? []).filter(
                (cert) =>
                  cert.companyId === company &&
                  (cert.status === "valid" || cert.status === "expiring-soon"),
              );
              // No certificates, no field: the café never sees this.
              if (!company || usable.length === 0) return null;
              return (
                <Field
                  label="Tax exemption"
                  hint="Charged at nothing, with the certificate recorded on the invoice as evidence."
                >
                  <Select
                    value={exemptionCertificateId}
                    onChange={(e) => setExemptionCertificateId(e.target.value)}
                  >
                    <option value="">Not exempt</option>
                    {usable.map((cert) => (
                      <option key={cert.id} value={cert.id}>
                        {cert.state} · {cert.number}
                        {cert.status === "expiring-soon"
                          ? " (expiring soon)"
                          : ""}
                      </option>
                    ))}
                  </Select>
                </Field>
              );
            })()}
          {asQuote ? (
            <Field
              label="Valid until"
              hint="After this the price is no longer promised."
            >
              <Input
                type="date"
                value={validUntil}
                onChange={(e) => setValidUntil(e.target.value)}
              />
            </Field>
          ) : (
            <Field
              label="Due"
              hint="Left blank, it uses the days to pay in Invoice settings — an invoice with no due date is never chased."
            >
              <Input
                type="date"
                value={dueDate}
                onChange={(e) => setDueDate(e.target.value)}
              />
            </Field>
          )}
          {/* An invoice's only: a quote has nowhere to keep them, and the box
              on a quote was saved into nothing. */}
          {asQuote ? null : (
            <Field
              label="Payment terms"
              hint="Choosing one sets the due date to match."
            >
              <Select
                value={
                  terms.some((t) => t.label === paymentTerms)
                    ? paymentTerms
                    : ""
                }
                onChange={(e) => chooseTerms(e.target.value)}
              >
                <option value="">Something else…</option>
                {terms.map((term) => (
                  <option key={term.label} value={term.label}>
                    {term.label}
                  </option>
                ))}
              </Select>
              {/* A business with an arrangement nobody else has still needs to
                write it down. */}
              {terms.some((t) => t.label === paymentTerms) ? null : (
                <Input
                  className="mt-(--gap-tight)"
                  value={paymentTerms}
                  placeholder="Half on delivery, half in 30 days"
                  aria-label="Payment terms in your own words"
                  onChange={(e) => setPaymentTerms(e.target.value)}
                />
              )}
            </Field>
          )}
          {/* The reference the customer files this under — their PO number,
              or a German public body's Leitweg-ID. A structured e-invoice
              cannot travel the network without one. */}
          {asQuote ? null : (
            <Field
              label="Customer's reference"
              hint="Their PO number or reference. Required on e-invoices."
            >
              <Input
                value={buyerReference}
                onChange={(e) => setBuyerReference(e.target.value)}
              />
            </Field>
          )}
          {/*
           * Which money this one is in.
           *
           * Hidden until there is a second answer. A business that has never
           * recorded a rate sells in one currency, and a picker with one
           * option in it is a question with no question in it.
           *
           * Fixed once the document exists: the rate of the day it was
           * raised is stamped on it, and re-pricing an invoice by changing a
           * dropdown would restate a figure a customer has already been
           * given. Change it by raising another one.
           */}
          {(billing.data?.currencies ?? []).length > 1 ? (
            <Field
              label="Currency"
              hint={
                documentId
                  ? "Fixed at the rate of the day this was raised."
                  : "Converted into the books at today's recorded rate."
              }
            >
              {documentId ? (
                <p className="py-2 font-medium">
                  {currency || billing.data?.baseCurrency}
                </p>
              ) : (
                <Select
                  value={currency || (billing.data?.baseCurrency ?? "")}
                  onChange={(e) => setCurrency(e.target.value)}
                >
                  {(billing.data?.currencies ?? []).map((code) => (
                    <option key={code} value={code}>
                      {code}
                    </option>
                  ))}
                </Select>
              )}
            </Field>
          ) : null}
          {/* One business, usually one letterhead — but a trade that bills
              two names out of one company needs to say which. */}
          {(letterheads.data?.templates ?? []).length > 1 ? (
            <Field label="Letterhead">
              <Select
                value={templateId}
                onChange={(e) => setTemplateId(e.target.value)}
              >
                <option value="">The usual one</option>
                {(letterheads.data?.templates ?? []).map((letterhead) => (
                  <option key={letterhead.id} value={letterhead.id}>
                    {letterhead.name}
                    {letterhead.isDefault ? " (default)" : ""}
                  </option>
                ))}
              </Select>
            </Field>
          ) : null}
        </div>
      </Card>

      <Card>
        <SectionHeading
          trailing={(() => {
            const local = localRates.data?.taxes ?? [];
            // Nothing to apply, or the sale is exempt under a certificate —
            // in which case offering to put tax on it is the wrong suggestion.
            if (local.length === 0 || exemptionCertificateId) return null;
            return (
              <button
                type="button"
                className="text-sm link-muted"
                title="Puts the rates for where this customer is on every line."
                onClick={() =>
                  setLines((current) =>
                    current.map((l) => ({
                      ...l,
                      taxDefinitionIds: local.map((t) => t.id),
                    })),
                  )
                }
              >
                Use the customer's local rates
              </button>
            );
          })()}
        >
          Line items
        </SectionHeading>
        <div className="flex flex-col gap-(--gap-toolbar)">
          {lines.map((line, i) => (
            <div
              key={line.key}
              className="grid gap-(--gap-toolbar) sm:grid-cols-[minmax(0,1fr)_minmax(0,5rem)_minmax(0,6rem)_minmax(0,7rem)_minmax(0,8rem)_minmax(0,2rem)]"
            >
              <span className="flex flex-col gap-(--gap-tight)">
                <Input
                  value={line.description}
                  placeholder="What was done"
                  aria-label={`Line ${i + 1} description`}
                  onChange={(e) => setLine(i, { description: e.target.value })}
                />
                {catalogue.length > 0 ? (
                  <Select
                    value={line.billableItemId ?? ""}
                    aria-label={`Line ${i + 1} from the catalog`}
                    className="w-full text-xs"
                    onChange={(e) => pickItem(i, e.target.value)}
                  >
                    <option value="">Or pick from your list…</option>
                    {catalogue.map((item) => (
                      <option key={item.id} value={item.id}>
                        {item.name} — {formatMoney(item.unitPriceCents)}
                      </option>
                    ))}
                  </Select>
                ) : null}
              </span>
              {/* A span each, so the reason a box cannot be read sits under
                  that box and is not a cell of its own in the row. */}
              <span className="flex flex-col">
                <Input
                  value={line.quantity}
                  figure="units"
                  reason={missing(line, "quantity")}
                  aria-label={`Line ${i + 1} quantity`}
                  onChange={(e) => setLine(i, { quantity: e.target.value })}
                />
              </span>
              {/* The line keeps whatever unit it arrived with, even if the
                  business has since dropped it from the list — an invoice
                  that silently changes "cubic yard" to "piece" is worse than
                  a stale option. */}
              <Select
                value={line.unit}
                aria-label={`Line ${i + 1} unit`}
                onChange={(e) => setLine(i, { unit: e.target.value })}
              >
                {(units.includes(line.unit)
                  ? units
                  : [line.unit, ...units].filter(Boolean)
                ).map((unit) => (
                  <option key={unit} value={unit}>
                    {unit}
                  </option>
                ))}
              </Select>
              <span className="flex flex-col">
                <Input
                  value={line.unitPrice}
                  figure="money"
                  reason={missing(line, "unitPrice")}
                  placeholder="0.00"
                  aria-label={
                    pricesIncludeTax
                      ? `Line ${i + 1} unit price including tax`
                      : `Line ${i + 1} unit price`
                  }
                  onChange={(e) => setLine(i, { unitPrice: e.target.value })}
                />
              </span>
              {/* One select per tax on the line, plus one to add another —
                  Canada charges GST beside a provincial tax on the same
                  line. Clearing a select takes that tax off the line. */}
              <span className="flex flex-col gap-(--gap-tight)">
                {[...line.taxDefinitionIds, ""].map((chosen, at) => (
                  <Select
                    key={`${line.key}-tax-${chosen || "add"}`}
                    value={chosen}
                    className="w-full"
                    aria-label={
                      chosen
                        ? `Line ${i + 1} tax ${at + 1}`
                        : line.taxDefinitionIds.length
                          ? `Line ${i + 1}: add another tax`
                          : `Line ${i + 1} tax`
                    }
                    onChange={(e) => {
                      const next = [...line.taxDefinitionIds];
                      if (e.target.value) next.splice(at, 1, e.target.value);
                      else next.splice(at, 1);
                      setLine(i, {
                        taxDefinitionIds: [...new Set(next)],
                        taxChosen: true,
                      });
                    }}
                  >
                    <option value="">
                      {chosen || !line.taxDefinitionIds.length
                        ? "No tax"
                        : "Add tax…"}
                    </option>
                    {rates
                      .filter(
                        (rate) =>
                          rate.id === chosen ||
                          !line.taxDefinitionIds.includes(rate.id),
                      )
                      .map((rate) => (
                        <option key={rate.id} value={rate.id}>
                          {rate.name}
                        </option>
                      ))}
                  </Select>
                ))}
              </span>
              <button
                type="button"
                className="link-muted"
                aria-label={`Remove line ${i + 1}`}
                disabled={lines.length === 1}
                onClick={() =>
                  setLines((current) => current.filter((_, at) => at !== i))
                }
              >
                <Icon name="close" size={15} />
              </button>
            </div>
          ))}
        </div>
        {missingRates.length > 0 ? (
          <p
            role="status"
            className="mt-(--gap-toolbar) text-sm"
            style={{ color: "var(--text-warning)" }}
          >
            {missingHint.text}{" "}
            <Button
              variant="secondary"
              needs={{ invoicing: ["update"] }}
              disabled={addMissing.isPending}
              onClick={() => addMissing.mutate()}
            >
              {missingHint.button}
            </Button>
          </p>
        ) : null}
        {addMissing.error ? <ErrorNote error={addMissing.error} /> : null}
        <div className="mt-(--gap-toolbar)">
          <Button
            variant="secondary"
            onClick={() =>
              setLines((current) => [
                ...current,
                blankLine(
                  units[0],
                  (suggestion || fallbackTaxes).split(",").filter(Boolean),
                ),
              ])
            }
          >
            Add a line
          </Button>
        </div>
      </Card>

      <div className="grid grid-cols-1 gap-(--gap-stack) lg:grid-cols-2">
        <Card>
          <SectionHeading>Notes</SectionHeading>
          <Textarea
            value={notes}
            rows={5}
            placeholder="Anything the customer should read on the invoice"
            aria-label="Notes"
            onChange={(e) => setNotes(e.target.value)}
          />
        </Card>

        <Card>
          <SectionHeading>Total</SectionHeading>

          <Toolbar className="mb-(--gap-toolbar)">
            <Field label="Discount">
              <Select
                value={discountType}
                onChange={(e) => setDiscountType(e.target.value)}
              >
                <option value="">None</option>
                <option value="percent">A percentage</option>
                <option value="amount">A fixed amount</option>
              </Select>
            </Field>
            {discountType ? (
              <Field label={discountType === "percent" ? "%" : "Amount"}>
                <Input
                  value={discountValue}
                  figure={discountType === "percent" ? "share" : "price"}
                  reason={tooMuchOff}
                  figureDecimals={2}
                  onChange={(e) => setDiscountValue(e.target.value)}
                />
              </Field>
            ) : null}
          </Toolbar>

          {/*
            Pay early, pay less. Not offered on a quote: nothing is owed yet,
            so there is nothing to settle sooner.
          */}
          {!asQuote ? (
            <Toolbar className="mb-(--gap-toolbar)">
              <Field label="Pay early, pay less">
                <Select
                  value={earlyType}
                  onChange={(e) => setEarlyType(e.target.value)}
                >
                  <option value="">Not offered</option>
                  <option value="percent">A percentage off</option>
                  <option value="amount">A fixed amount off</option>
                </Select>
              </Field>
              {earlyType ? (
                <>
                  <Field label={earlyType === "percent" ? "%" : "Amount"}>
                    <Input
                      value={earlyValue}
                      figure={earlyType === "percent" ? "share" : "price"}
                      figureDecimals={2}
                      className="w-24"
                      onChange={(e) => setEarlyValue(e.target.value)}
                    />
                  </Field>
                  <Field label="Within (days)">
                    <Input
                      value={earlyDays}
                      inputMode="numeric"
                      className="w-24"
                      onChange={(e) => setEarlyDays(e.target.value)}
                    />
                  </Field>
                </>
              ) : null}
            </Toolbar>
          ) : null}

          <table className="w-full text-sm">
            <tbody>
              <tr>
                <td style={muted}>Subtotal</td>
                <td className="money">
                  {formatMoney(preview.subtotal, shown)}
                </td>
              </tr>
              {preview.discount > 0 ? (
                <tr>
                  <td style={muted}>Discount</td>
                  <td className="money">
                    −{formatMoney(preview.discount, shown)}
                  </td>
                </tr>
              ) : null}
              <tr>
                <td style={muted}>{taxWord(businessCountry())}</td>
                <td className="money">{formatMoney(preview.tax, shown)}</td>
              </tr>
              <tr className="border-t font-semibold" style={border}>
                <td className="pt-1">Total</td>
                <td className="money pt-1">
                  {formatMoney(preview.total, shown)}
                </td>
              </tr>
            </tbody>
          </table>

          {/*
            Tax on what is left after the discount, not before it — the order
            every tax authority expects, and the one the server uses.
          */}
          <p className="mt-(--gap-toolbar) text-xs" style={muted}>
            {pricesIncludeTax
              ? "Prices include tax, so the total is what you typed. The tax is shown separately above because the document has to state it."
              : "Worked out with the same code the invoice is saved with."}
          </p>
        </Card>
      </div>

      <Toolbar>
        {/* One button when editing, two when raising.
            Editing does not change a document's status — a PATCH that quietly
            issued a draft because somebody pressed the wrong one of two
            buttons would be a surprise with a journal entry behind it — so
            offering "Save as a draft" beside "Raise it" here would be two
            labels for the same thing. */}
        {/*
         * The reason is tied to the button, not printed beside it.
         *
         * A dimmed button is a dead end to anybody who cannot see the
         * sentence next to it: a screen reader announces "Raise it, dimmed"
         * and stops, and the one thing that would fix the invoice is a span
         * further along the toolbar that nothing points at. `describedby`
         * makes the two the same statement.
         */}
        {documentId ? (
          <Button
            needs={{ invoicing: ["update"] }}
            onClick={() => save.mutate("draft")}
            disabled={save.isPending || !usable}
            aria-describedby={usable ? undefined : "save-blocked"}
          >
            {save.isPending ? "Saving…" : "Save changes"}
          </Button>
        ) : (
          <>
            <Button
              needs={{ invoicing: ["create"] }}
              onClick={() => save.mutate("draft")}
              disabled={save.isPending || !usable}
              aria-describedby={usable ? undefined : "save-blocked"}
              variant="secondary"
            >
              {save.isPending ? "Saving…" : "Save as a draft"}
            </Button>
            <Button
              needs={{ invoicing: ["create"] }}
              onClick={() => save.mutate("open")}
              disabled={save.isPending || !usable}
              aria-describedby={usable ? undefined : "save-blocked"}
            >
              {asQuote ? "Save the quote" : "Raise it"}
            </Button>
          </>
        )}
        {!usable ? (
          <span id="save-blocked" className="text-sm" style={muted}>
            {blocked}
          </span>
        ) : null}
      </Toolbar>

      {save.error ? <ErrorNote error={save.error} /> : null}
    </Page>
  );
}
