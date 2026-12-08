import {
  activeOrganizationId,
  requirePermission,
  requireSession,
} from "@sentrello/auth/hono";
import { type CaReturns, caReturnsFor } from "@sentrello/db/ca-tax";
import { timezoneFor } from "@sentrello/db/timezone";
import type { ModuleContext, RouteContext } from "@sentrello/module-sdk";
import { periodFrom } from "./reports";

/**
 * The Canadian returns for a period, on one screen, computed from the
 * ledger the moment they are asked for — the same property the UK return
 * has, and for the same reason: a figure a business attests to has to be
 * the books' own answer, not a tally kept beside them.
 *
 * A business sees only the returns its tax rates call for. One rate for GST
 * gets the federal return and nothing else; a BC business gets that plus a
 * BC PST return; a Quebec business gets the federal figures and the QST
 * ones beside them, the way Revenu Québec's combined form presents them.
 * The machinery for filing in four provinces never appears in front of a
 * business that trades in one.
 */

/**
 * What the screen says under the figures — the limits and the obligations
 * the ledger cannot see, in words, because the reader is a person deciding
 * whether to copy these numbers onto a legal declaration. Every threshold
 * and form fact below was checked against the named source on
 * 15 September 2026; they change, so the date travels with them.
 */
export function caReturnNotes(out: CaReturns): string[] {
  const notes: string[] = [];

  /*
   * "instalments" below is not a spelling this repository missed.
   *
   * The product is written in American English, so `licence`, `colour` and
   * `organisation` are all spelled the American way wherever a customer reads
   * them. Line 110 is different: it is the CRA's own label on the GST/HST
   * return, and the person reading this note is holding that form. A line
   * named "installments" here and "instalments" on the paper is a reader
   * checking whether they are looking at the same line. Accuracy to the form
   * wins. Leave it.
   */
  if (out.gstHst) {
    notes.push(
      "GST/HST is computed on the accrual basis — tax counts when an invoice is issued, which is the CRA's collectible rule. Lines 110 (instalments paid), 111 (rebates), 205 (tax on taxable real property purchases) and 405 (other self-assessed GST/HST) are shown as zero because the ledger cannot know them; if any applies to you, account for it before filing. A negative line 109 is a refund position, claimed on line 114. Form lines per the CRA's GST/HST return guidance (canada.ca), checked 15 September 2026.",
      "One federal return covers GST and every harmonised province's HST — the provinces differ in the rate each sale carried, never in the form.",
    );
  }

  if (out.qst) {
    notes.push(
      "QST is a separate tax with its own net, administered by Revenu Québec — a Quebec business files GST and QST together on the combined FPZ-500-V, but the QST side never nets against the GST side. Input tax refunds (ITRs) are to QST what input tax credits are to GST. Form lines per revenuquebec.ca, checked 15 September 2026.",
    );
  }

  if (out.pst.length > 0) {
    notes.push(
      "PST and RST are filed to the province, separately from GST/HST, and recover nothing: tax paid on your own purchases is part of what they cost and never nets against what you collected. If you bought something taxable without paying the tax, the provinces require you to self-assess it — that figure is not computed here.",
      "The provinces pay small on-time filing commissions — British Columbia up to $198 a period, Manitoba 15% of the first $200 collected and 1% of the rest to a maximum of $58 — conditional on filing and paying by the due date, which is conduct this software cannot attest to. The figures here are before commission; take it on the form. Per gov.bc.ca (FIN 400 guide), gov.mb.ca (bulletin RST 004) and sets.saskatchewan.ca, checked 15 September 2026.",
    );
  }

  /*
   * Tax these returns cannot place, named before anything else.
   *
   * Every figure above is read from a tax definition's own account, because
   * Canada is three returns and a cent has to know which one it belongs on.
   * The Shop has no tax definitions — one blended rate per place — so its tax
   * posts to the shared account and none of these returns can see it. Found
   * 2026-09-28. First in the list on purpose: it changes what somebody signs.
   */
  if (out.unbandedCents !== 0) {
    // As money, the way the line above it on the screen writes the same
    // figure: "9.98 of sales tax" read as a count of something.
    const money = new Intl.NumberFormat("en-CA", {
      style: "currency",
      currency: out.currency,
    });
    /*
     * What can be named, is: an invoice whose only tax was a rate with no
     * jurisdiction posted to the shared account, and stays there once the
     * rate has one. And a till sale at the Canada-wide 5% posted there until
     * 2.0.8. This said "usually a shop or till sale" of an invoice's $19.95.
     */
    const named = out.unbandedRates
      .map(
        (r) =>
          ` ${money.format(r.collectedCents / 100)} of it is from invoices whose only tax was "${r.name}", raised before that rate had a jurisdiction: it belongs on that rate's return, so add it there by hand.`,
      )
      .join("");
    const rest =
      out.unbandedCents -
      out.unbandedRates.reduce((n, r) => n + r.collectedCents, 0);
    notes.unshift(
      `${money.format(out.unbandedCents / 100)} of sales tax was collected in this period against no named tax, and is in none of the figures above.${named}${
        rest === 0
          ? ""
          : ` ${named ? "The rest is" : "It is"} usually one of three things. A till or shop sale at the Canada-wide 5% made before version 2.0.8: that is GST, and belongs on line 105. An invoice whose only tax was a rate with no jurisdiction. Or a shop or till sale whose rate is not what its province charges, so it could not be split into GST and the province's own tax. Work out which, and add it by hand before you file.`
      }`,
    );
  }

  /*
   * And tax taken under a rate that names no jurisdiction, rate by rate. It
   * is on its own account, so the figure above never counted it, and a return
   * is found by jurisdiction, so no return did either. Above everything else:
   * it is the one note that says a return is short.
   */
  if (out.unplacedRates.length > 0) {
    const money = new Intl.NumberFormat("en-CA", {
      style: "currency",
      currency: out.currency,
    });
    const each = out.unplacedRates
      .map((r) => `${money.format(r.collectedCents / 100)} under "${r.name}"`)
      .join(", ");
    notes.unshift(
      `${each}: collected in this period under a tax rate with no jurisdiction, and in none of the figures above. If it is a Canadian tax, give the rate its jurisdiction in Invoice settings (CA for GST, CA-QC for QST, CA-ON for Ontario's HST, CA-BC for BC's PST) and everything it has collected moves onto the right return.`,
    );
  }

  notes.push(
    "Which province's tax a sale should carry is decided by the place-of-supply rules, not by where you sit: goods take the province they are delivered to, and services generally take the customer's address (CRA technical bulletin B-103, checked 15 September 2026). These returns report the tax your documents actually charged; the right rate is chosen on the document.",
    // Till and shop sales are on the documents side since they began counting
    // there; this still said invoices and credit notes alone.
    "Beside each ledger figure is the same period's total from your documents: the tax bands frozen on your invoices and credit notes, and your till and shop sales. The two agreeing is the check to run before filing; if they disagree, something was posted by hand or outside the documents, and it deserves a look first. An invoice whose tax is in the no-named-tax figure is in neither column.",
  );
  return notes;
}

export function registerCaReturns(ctx: ModuleContext) {
  ctx.app.get(
    "/api/accounting/ca-returns",
    requireSession(),
    requirePermission({ bookkeeping: ["read"] }),
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const period = periodFrom(
        (name) => c.req.query(name),
        await timezoneFor(orgId),
      );
      const out = await caReturnsFor(orgId, period);
      return c.json({ ...out, notes: caReturnNotes(out) });
    },
  );
}
