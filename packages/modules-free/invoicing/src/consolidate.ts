import {
  activeOrganizationId,
  requirePermission,
  requireSession,
} from "@sentrello/auth/hono";
import { and, db, eq, inArray, isNull, schema } from "@sentrello/db";
import { baseCurrency, rateOn } from "@sentrello/db/currency";
import { dayIn } from "@sentrello/db/day";
import { invoiceDefaultsFor } from "@sentrello/db/documents";
import { ownedContact } from "@sentrello/db/ledger";
import { MoneyError } from "@sentrello/db/money";
import { nextDocumentNumber } from "@sentrello/db/numbering";
import { asList, asTextOrNothing } from "@sentrello/db/request-values";
import { timezoneFor } from "@sentrello/db/timezone";
import type { ModuleContext, RouteContext } from "@sentrello/module-sdk";
import {
  type IncomingLine,
  parseDiscount,
  prepareDocument,
  taxesOnLines,
  writeTaxBands,
} from "./documents";

/**
 * Several drafts for one customer, sent as one invoice.
 *
 * A business that raises a draft per job at the end of each visit has five
 * drafts for the same customer by Friday, and one of two bad options: send
 * five invoices, or retype the lot into a sixth. The reference product merges
 * them, and it is the right shape — the work was billed correctly, it is only
 * the envelope that should be one.
 *
 * The constraints are the whole feature, because each of them is a way to
 * produce a document that cannot be reconciled:
 *
 *  - **Drafts only.** An invoice that has been sent is a claim the customer
 *    already has. Folding it into another leaves two documents asking for the
 *    same money, and no way to tell which one a payment settled.
 *  - **One customer.** Obvious, and worth refusing rather than trusting the
 *    screen to have filtered properly.
 *  - **One currency.** Adding 400 EUR to 400 USD gives 800 of nothing.
 *
 * The lines keep the number of the invoice they came from, so the customer's
 * copy reads as the several jobs it actually was, with a subtotal each. The
 * sources' own discounts are not carried over — a discount is a decision about
 * one document — but a single discount may be applied to the merged one.
 */

interface ConsolidateBody {
  contactId?: unknown;
  invoiceIds?: unknown;
  discountType?: unknown;
  discountValue?: unknown;
}

export function registerConsolidate(ctx: ModuleContext) {
  ctx.app.post(
    "/api/invoices/consolidate",
    requireSession(),
    requirePermission({ invoicing: ["create"] }),
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const body = (await c.req.json().catch(() => ({}))) as ConsolidateBody;

      const ids =
        body.invoiceIds === undefined || body.invoiceIds === null
          ? []
          : asList(body.invoiceIds, "invoiceIds").filter(
              (id): id is string => typeof id === "string" && id.length > 0,
            );
      if (ids.length < 2) {
        return c.json({ error: "pick at least two drafts to merge" }, 400);
      }

      const sources = await db
        .select()
        .from(schema.invoices)
        .where(
          and(
            eq(schema.invoices.organizationId, orgId),
            inArray(schema.invoices.id, ids),
            // A draft already merged is in the trash; merging it again made
            // a second live invoice from the same two drafts.
            isNull(schema.invoices.deletedAt),
          ),
        );
      if (sources.length !== ids.length) {
        return c.json({ error: "one of those does not exist" }, 404);
      }

      const notDraft = sources.find((s) => s.status !== "draft");
      if (notDraft) {
        return c.json(
          {
            error: `${notDraft.number} has already been issued — only drafts can be merged`,
          },
          409,
        );
      }

      const currencies = new Set(sources.map((s) => s.currency));
      if (currencies.size > 1) {
        return c.json(
          { error: "those drafts are not all in the same currency" },
          409,
        );
      }

      /*
       * One way of quoting, too.
       *
       * A gross-quoted draft and a net-quoted one hold their unit prices in
       * different units — £120 meaning £120 and £120 meaning £144. Merging
       * them would add the two together and produce a document that asks for
       * a figure neither draft ever said. Only possible where the setting was
       * changed between the two drafts, and refusing beats guessing.
       */
      const bases = new Set(sources.map((s) => s.pricesIncludeTax));
      if (bases.size > 1) {
        return c.json(
          {
            error:
              "some of those drafts include tax in their prices and some do not",
          },
          409,
        );
      }
      const pricesIncludeTax = sources[0]?.pricesIncludeTax ?? false;

      const contacts = new Set(sources.map((s) => s.contactId ?? ""));
      if (contacts.size > 1) {
        return c.json(
          { error: "those drafts are for different customers" },
          409,
        );
      }
      // The sources are already this organisation's; a customer named in the
      // body has to be too, or the merged invoice would go to a stranger.
      const asked = asTextOrNothing(body.contactId, "contactId") || null;
      if (asked && !(await ownedContact(orgId, asked))) {
        return c.json({ error: "no such customer" }, 404);
      }
      const contactId = asked ?? sources[0]?.contactId ?? null;

      /**
       * In the order they were raised, so the merged document reads
       * chronologically rather than in whatever order the ids arrived.
       *
       * An issue date is a day, so every draft raised today ties on it — and
       * the tie is broken by when it was written, not by whichever order the
       * rows came back in.
       */
      const ordered = [...sources].sort(
        (a, b) =>
          a.issueDate.getTime() - b.issueDate.getTime() ||
          a.createdAt.getTime() - b.createdAt.getTime(),
      );

      const lines = await db
        .select()
        .from(schema.invoiceLines)
        .where(
          inArray(
            schema.invoiceLines.invoiceId,
            ordered.map((s) => s.id),
          ),
        );
      const byInvoice = new Map<string, typeof lines>();
      for (const line of lines) {
        const list = byInvoice.get(line.invoiceId) ?? [];
        list.push(line);
        byInvoice.set(line.invoiceId, list);
      }

      const incoming: IncomingLine[] = [];
      for (const source of ordered) {
        const own = (byInvoice.get(source.id) ?? []).sort(
          (a, b) => a.sortOrder - b.sortOrder,
        );
        for (const line of own) {
          incoming.push({
            billableItemId: line.billableItemId,
            description: line.description,
            quantityMilli: line.quantityMilli,
            unitPriceCents: line.unitPriceCents,
            unit: line.unit,
            taxDefinitionId: line.taxDefinitionId,
            sourceNumber: source.number,
          });
        }
      }
      if (incoming.length === 0) {
        return c.json({ error: "those drafts have no lines" }, 400);
      }

      let prepared: Awaited<ReturnType<typeof prepareDocument>>;
      try {
        prepared = await prepareDocument(
          orgId,
          incoming,
          parseDiscount(body),
          pricesIncludeTax,
          // The drafts' own rates, retired or not: merging is not new work.
          taxesOnLines(lines),
        );
      } catch (err) {
        if (err instanceof MoneyError) {
          return c.json({ error: err.message }, 400);
        }
        throw err;
      }

      /**
       * What the merged document's currency is worth, fixed onto it.
       *
       * It was never set, so the column default stood and every merged
       * invoice was 1:1 — a euro merge posted euro cents into dollar books
       * the moment somebody issued it, which is the same defect `copyInvoice`
       * was carrying and for the same reason: a field nobody remembered.
       *
       * Re-derived at this document's own date rather than inherited from the
       * drafts, because the merged invoice is the sale now. Refused rather
       * than guessed where the business has never priced the currency — the
       * refusal the create route, the copy and the purchase side all make.
       */
      const currency = sources[0]?.currency ?? (await baseCurrency(orgId));
      const zone = await timezoneFor(orgId);
      const rateMicro = await rateOn(orgId, currency, new Date());
      if (rateMicro === null) {
        return c.json(
          {
            error: `no exchange rate recorded for ${currency} — record one under Money, in Tax and currency, first`,
          },
          400,
        );
      }

      const fromSettings = await invoiceDefaultsFor(orgId);

      const discount = parseDiscount(body);
      const merged = await db
        .transaction(async (tx) => {
          /*
           * The drafts are claimed before anything is made from them. Ten
           * presses at once all read the same two live drafts and each made
           * its own merged invoice; only the request that takes every one of
           * them out of play goes on, and the rest are told it is done.
           */
          const claimed = await tx
            .update(schema.invoices)
            .set({ deletedAt: new Date(), updatedAt: new Date() })
            .where(
              and(
                eq(schema.invoices.organizationId, orgId),
                inArray(
                  schema.invoices.id,
                  ordered.map((s) => s.id),
                ),
                eq(schema.invoices.status, "draft"),
                isNull(schema.invoices.deletedAt),
              ),
            )
            .returning({ id: schema.invoices.id });
          if (claimed.length !== ordered.length) throw new AlreadyMerged();

          const [invoice] = await tx
            .insert(schema.invoices)
            .values({
              organizationId: orgId,
              contactId,
              currency,
              rateMicro,
              pricesIncludeTax,
              number: await nextDocumentNumber(tx, orgId, "invoice"),
              status: "draft",
              // A day, like every other issue date.
              issueDate: dayIn(new Date(), zone),
              dueDate: fromSettings.dueDate,
              paymentTerms: fromSettings.paymentTerms,
              discountType: discount?.type ?? null,
              discountValue: discount?.value ?? 0,
              discountCents: prepared.discountCents,
              subtotalCents: prepared.subtotalCents,
              taxCents: prepared.taxCents,
              totalCents: prepared.totalCents,
              notes: `Merged from ${ordered.map((s) => s.number).join(", ")}.`,
            })
            .returning();
          if (!invoice) throw new Error("invoice insert returned no row");

          await tx.insert(schema.invoiceLines).values(
            prepared.lines.map((line) => ({
              ...line,
              invoiceId: invoice.id,
            })),
          );
          await writeTaxBands(tx, orgId, "invoice", invoice.id, prepared.bands);

          // The sources went to the trash above, not to nothing: they are
          // drafts nobody has seen, but somebody merged the wrong five and will
          // want to look, and soft-deleted is what Restore reads.
          return invoice;
        })
        .catch((err) => {
          if (err instanceof AlreadyMerged) return null;
          throw err;
        });
      if (!merged) {
        return c.json({ error: "those drafts have already been merged" }, 409);
      }

      return c.json(
        { invoice: merged, mergedFrom: ordered.map((s) => s.number) },
        201,
      );
    },
  );
}

/** Another request took one of the drafts first. */
class AlreadyMerged extends Error {}
