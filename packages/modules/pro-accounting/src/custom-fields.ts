import {
  activeOrganizationId,
  requirePermission,
  requireSession,
} from "@sentrello/auth/hono";
import { db, eq, schema } from "@sentrello/db";
import {
  ACCOUNTING_SUBJECTS,
  accountingFieldsFor,
  accountingValues,
} from "@sentrello/db/ledger";
import type {
  CustomField,
  ModuleContext,
  RouteContext,
} from "@sentrello/module-sdk";
import { parseCustomFields } from "@sentrello/module-sdk";
import type { ProOnly } from "./helpers";

/**
 * The extra things a business keeps on its bills and its money in and out.
 *
 * A purchase-order number, a job reference, which van the fuel went into. None
 * of them is worth a migration and every business wants a different one — and
 * a bookkeeper who cannot record the thing their business is asked about keeps
 * a spreadsheet beside the product, which is the thing this is meant to
 * replace.
 *
 * The rules are the platform's, in the module SDK, and are the same ones the
 * CRM uses. What is here is which records the accounting module has.
 *
 * `accountingFieldsFor` and `accountingValues` live in `@sentrello/db/ledger`
 * now, not here: money in and out is Free and the bill is Pro, so the
 * definitions row and the coercion against it have to be reachable from both
 * packages. Re-exported so this file's own routes keep working, and so
 * `purchases.ts` in this bundle imports the real thing rather than the copy
 * it used to carry while this file had not moved yet.
 */
export { ACCOUNTING_SUBJECTS, accountingFieldsFor, accountingValues };

export function registerAccountingCustomFields(
  ctx: ModuleContext,
  proOnly: ProOnly,
) {
  ctx.app.get(
    "/api/accounting/custom-fields",
    requireSession(),
    requirePermission({ bookkeeping: ["read"] }),
    proOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      return c.json({ customFields: await accountingFieldsFor(orgId) });
    },
  );

  ctx.app.put(
    "/api/accounting/custom-fields",
    requireSession(),
    requirePermission({ bookkeeping: ["update"] }),
    proOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const body = (await c.req.json().catch(() => ({}))) as Record<
        string,
        unknown
      >;

      let customFields: CustomField[];
      try {
        customFields = parseCustomFields(body.customFields, [
          ...ACCOUNTING_SUBJECTS,
        ]);
      } catch (err) {
        // Said back in the words the person used, not "invalid input": these
        // are their own field names and they are the only one who can fix it.
        return c.json({ error: (err as Error).message }, 400);
      }

      await db
        .insert(schema.ledgerSettings)
        .values({ organizationId: orgId, customFields })
        .onConflictDoUpdate({
          target: schema.ledgerSettings.organizationId,
          // Only the fields. The period lock lives on the same row and is not
          // this screen's to change.
          set: { customFields, updatedAt: new Date() },
        });

      return c.json({ customFields });
    },
  );
}
