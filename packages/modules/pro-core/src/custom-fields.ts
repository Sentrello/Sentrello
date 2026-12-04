import {
  activeOrganizationId,
  requirePermission,
  requireSession,
} from "@sentrello/auth/hono";
import { db, schema } from "@sentrello/db";
import { CRM_SUBJECTS } from "@sentrello/db/crm";
import type {
  CustomField,
  ModuleContext,
  RouteContext,
} from "@sentrello/module-sdk";
import { parseCustomFields } from "@sentrello/module-sdk";
import type { ProOnly } from "./helpers";

/**
 * Defining the extra fields a business keeps on its contacts, companies and
 * deals.
 *
 * The boiler model on a contact, the framework a company buys through, the
 * site access on a deal — none of them worth a migration, every business
 * wanting a different one. Defining them is the paid half of the feature;
 * the Free half stores and returns the values against whatever is already
 * defined, which is why a lapsed licence keeps every field readable and
 * every record intact.
 *
 * The rules are the platform's, in the module SDK, and the subject list is
 * shared with the Free half through `@sentrello/db/crm` — the coercion that
 * guards every record write must agree with the parser here about what a
 * field can attach to, and two lists would drift.
 */
export function registerCrmCustomFields(ctx: ModuleContext, proOnly: ProOnly) {
  ctx.app.put(
    "/api/crm/custom-fields",
    requireSession(),
    requirePermission({ crm: ["update"] }),
    proOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const body = (await c.req.json().catch(() => ({}))) as Record<
        string,
        unknown
      >;

      let customFields: CustomField[];
      try {
        customFields = parseCustomFields(body.customFields, [...CRM_SUBJECTS]);
      } catch (err) {
        // Said back in the words the person used, not "invalid input": these
        // are their own field names and they are the only one who can fix it.
        return c.json({ error: (err as Error).message }, 400);
      }

      await db
        .insert(schema.crmSettings)
        .values({ organizationId: orgId, customFields })
        .onConflictDoUpdate({
          target: schema.crmSettings.organizationId,
          // Only the fields. The pipeline and the labels live on the same row
          // and are the Free settings route's to change.
          set: { customFields, updatedAt: new Date() },
        });

      return c.json({ customFields });
    },
  );
}
