import {
  activeOrganizationId,
  requirePermission,
  requireSession,
} from "@sentrello/auth/hono";
import { and, asc, db, eq, ne } from "@sentrello/db";
import { baseUrl } from "@sentrello/db/base-url";
import { asChoice } from "@sentrello/db/request-values";
import { asText } from "@sentrello/db/text-columns";
import type { ModuleContext, RouteContext } from "@sentrello/module-sdk";
import { DEFAULT_TEMPLATE, DEFAULT_TEMPLATE_NAME } from "./default-template";
import { type ModuleOnly, refuseUnwritable } from "./helpers";
import { contentSlots, fill, wrap } from "./render";
import { campaigns, templates } from "./schema";
import { settingsFor } from "./sending";

/**
 * Templates: the page a campaign is sent inside.
 *
 * A template is a whole HTML document with `{{ content }}` where the message
 * goes. It used to be three fields — header, footer, colour — which is a
 * letterhead, and no real email design is a letterhead. This is the same shape
 * a designer already knows how to hand over.
 *
 * Two kinds. A **campaign** template wraps a campaign, so it must have exactly
 * one place for the message. A **transactional** one is the whole message
 * itself — a receipt, a confirmation — so it carries its own subject and needs
 * no slot.
 */

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const idFrom = (c: RouteContext) => {
  const value = c.req.param("id");
  return value && UUID.test(value) ? value : null;
};

export type TemplateKind = "campaign" | "transactional";

const kindFrom = (value: unknown): TemplateKind =>
  asChoice(value, "kind", ["campaign", "transactional"], "campaign");

/**
 * What is wrong with this template, or nothing.
 *
 * Checked on the way in rather than at send time. A campaign template with no
 * `{{ content }}` sends an empty letter to everybody at once, and finding that
 * out afterwards is not a recoverable position.
 */
export function templateProblem(args: {
  kind: TemplateKind;
  name: string;
  body: string;
}): string | null {
  if (!args.name.trim()) return "give it a name";
  if (!args.body.trim()) return "a template needs some HTML in it";
  const slots = contentSlots(args.body);
  if (args.kind === "transactional") {
    // Nothing would ever be substituted, so it would arrive as braces in
    // somebody's receipt.
    return slots > 0
      ? "a transactional template is the whole message — there is nothing to put where {{ content }} is"
      : null;
  }

  if (slots === 0) {
    return "put {{ content }} where the campaign's message should go";
  }
  if (slots > 1) {
    return `{{ content }} appears ${slots} times — the message would arrive ${slots} times`;
  }
  return null;
}

/**
 * The template an instance starts with, made the first time anybody looks.
 *
 * A business that opens Campaigns on day one and finds no template has to
 * write HTML before it can write a newsletter. Created lazily rather than by
 * migration because a module is installed per organization, and the migration
 * runs once for the database.
 */
export async function ensureDefaultTemplate(
  organizationId: string,
): Promise<void> {
  const [existing] = await db
    .select({ id: templates.id })
    .from(templates)
    .where(eq(templates.organizationId, organizationId))
    .limit(1);
  if (existing) return;

  await db.insert(templates).values({
    organizationId,
    name: DEFAULT_TEMPLATE_NAME,
    kind: "campaign",
    body: DEFAULT_TEMPLATE,
    isDefault: true,
  });
}

/**
 * The template a new campaign starts with, or null if this instance has none.
 *
 * `ensureDefaultTemplate` first, so a business whose very first action is
 * creating a campaign still gets the shipped template rather than a bare page.
 */
export async function defaultTemplateId(
  organizationId: string,
): Promise<string | null> {
  await ensureDefaultTemplate(organizationId);
  const [chosen] = await db
    .select({ id: templates.id })
    .from(templates)
    .where(
      and(
        eq(templates.organizationId, organizationId),
        eq(templates.isDefault, true),
        eq(templates.kind, "campaign"),
      ),
    )
    .limit(1);
  return chosen?.id ?? null;
}

/** A template id the caller supplied, confirmed to belong to this business. */
export async function ownedTemplate(
  organizationId: string,
  id: string,
): Promise<boolean> {
  const [row] = await db
    .select({ id: templates.id })
    .from(templates)
    .where(
      and(eq(templates.id, id), eq(templates.organizationId, organizationId)),
    )
    .limit(1);
  return Boolean(row);
}

/** One template is the default; making one default makes the others not. */
async function makeDefault(
  organizationId: string,
  id: string,
): Promise<boolean> {
  const [chosen] = await db
    .select({ id: templates.id, kind: templates.kind })
    .from(templates)
    .where(
      and(eq(templates.id, id), eq(templates.organizationId, organizationId)),
    )
    .limit(1);
  if (!chosen) return false;

  await db
    .update(templates)
    .set({ isDefault: false })
    .where(
      and(eq(templates.organizationId, organizationId), ne(templates.id, id)),
    );
  await db
    .update(templates)
    .set({ isDefault: true, updatedAt: new Date() })
    .where(
      and(eq(templates.id, id), eq(templates.organizationId, organizationId)),
    );
  return true;
}

/**
 * A template as it would arrive, filled with a stand-in subscriber.
 *
 * Rendered through the same `wrap` the sender uses. A preview built its own
 * way is a preview that lies the moment the two drift apart.
 */
export function previewHtml(args: {
  body: string;
  kind: string;
  businessName: string;
  baseUrl: string;
  businessAddress: string | null;
}): string {
  const ctx = {
    recipient: {
      email: "somebody@example.com",
      name: "Sam Example",
      token: "preview",
      attribs: {},
    },
    campaignName: "A campaign",
    subject: "What this month looks like",
    businessName: args.businessName,
    baseUrl: args.baseUrl,
    archiveUrl: `${args.baseUrl}/newsletter/archive/preview`,
    businessAddress: args.businessAddress,
  };

  const message = `<p>Hello ${ctx.recipient.name.split(" ")[0]},</p>
<p>This is where the campaign's own message goes. The template around it is
what you are looking at — the width, the colors, the footer.</p>
<p>Yours,<br>${args.businessName}</p>`;

  // A transactional template is the whole message, so there is nothing to put
  // inside it — it is shown exactly as it will be sent.
  return args.kind === "transactional"
    ? fill(args.body, ctx)
    : wrap({ body: message, template: args.body, ctx });
}

export function registerTemplates(
  ctx: ModuleContext,
  businessName: (organizationId: string) => Promise<string>,
  moduleOnly: ModuleOnly,
) {
  ctx.app.get(
    "/api/newsletter/templates",
    requireSession(),
    requirePermission({ newsletter: ["read"] }),
    moduleOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      await ensureDefaultTemplate(orgId);
      const rows = await db
        .select()
        .from(templates)
        .where(eq(templates.organizationId, orgId))
        .orderBy(asc(templates.name));
      return c.json({ templates: rows });
    },
  );

  ctx.app.post(
    "/api/newsletter/templates",
    requireSession(),
    requirePermission({ newsletter: ["create"] }),
    moduleOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const body = (await c.req.json().catch(() => ({}))) as Record<
        string,
        unknown
      >;
      const kind = kindFrom(body.kind);
      const name = asText(body.name, "name").trim();
      const html = asText(body.body, "body");

      const problem = templateProblem({ kind, name, body: html });
      if (problem) return c.json({ error: problem }, 400);

      const [made] = await db
        .insert(templates)
        .values({
          organizationId: orgId,
          name,
          kind,
          body: html,
          subject:
            kind === "transactional"
              ? asText(body.subject, "subject").trim() || null
              : null,
        })
        .returning();
      return c.json({ template: made }, 201);
    },
  );

  ctx.app.patch(
    "/api/newsletter/templates/:id",
    requireSession(),
    requirePermission({ newsletter: ["update"] }),
    moduleOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const id = idFrom(c);
      if (!id) return c.json({ error: "not found" }, 404);

      const [current] = await db
        .select()
        .from(templates)
        .where(and(eq(templates.id, id), eq(templates.organizationId, orgId)))
        .limit(1);
      if (!current) return c.json({ error: "not found" }, 404);

      const body = (await c.req.json().catch(() => ({}))) as Record<
        string,
        unknown
      >;
      // Which template is the default has its own route, which moves it from
      // the old one; sent here it was answered 200 and changed nothing.
      refuseUnwritable(body, {
        isDefault: "is set at POST /api/newsletter/templates/:id/default",
      });
      const kind =
        body.kind === undefined
          ? (current.kind as TemplateKind)
          : kindFrom(body.kind);
      const name =
        body.name === undefined
          ? current.name
          : asText(body.name, "name").trim();
      const html =
        body.body === undefined ? current.body : asText(body.body, "body");

      const problem = templateProblem({ kind, name, body: html });
      if (problem) return c.json({ error: problem }, 400);

      const [updated] = await db
        .update(templates)
        .set({
          name,
          kind,
          body: html,
          subject:
            kind === "transactional"
              ? body.subject === undefined
                ? current.subject
                : asText(body.subject, "subject").trim() || null
              : null,
          updatedAt: new Date(),
        })
        .where(and(eq(templates.id, id), eq(templates.organizationId, orgId)))
        .returning();
      return c.json({ template: updated });
    },
  );

  /** A copy to work on, so nobody edits the one that is sending tomorrow. */
  ctx.app.post(
    "/api/newsletter/templates/:id/copy",
    requireSession(),
    requirePermission({ newsletter: ["create"] }),
    moduleOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const id = idFrom(c);
      if (!id) return c.json({ error: "not found" }, 404);

      const [source] = await db
        .select()
        .from(templates)
        .where(and(eq(templates.id, id), eq(templates.organizationId, orgId)))
        .limit(1);
      if (!source) return c.json({ error: "not found" }, 404);

      const [made] = await db
        .insert(templates)
        .values({
          organizationId: orgId,
          name: `${source.name} (copy)`,
          kind: source.kind,
          body: source.body,
          subject: source.subject,
          // A copy is never the default: two defaults is not a state.
          isDefault: false,
        })
        .returning();
      return c.json({ template: made }, 201);
    },
  );

  /** Which template a new campaign starts with. */
  ctx.app.post(
    "/api/newsletter/templates/:id/default",
    requireSession(),
    requirePermission({ newsletter: ["update"] }),
    moduleOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const id = idFrom(c);
      if (!id) return c.json({ error: "not found" }, 404);
      const ok = await makeDefault(orgId, id);
      return ok ? c.json({ ok: true }) : c.json({ error: "not found" }, 404);
    },
  );

  /**
   * What it looks like, before it is anybody's newsletter.
   *
   * Takes the HTML in the body rather than reading the stored row, so the
   * editor can preview what is on screen — including changes not saved yet,
   * which is the only moment a preview is worth anything.
   */
  ctx.app.post(
    "/api/newsletter/templates/preview",
    requireSession(),
    requirePermission({ newsletter: ["read"] }),
    moduleOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const body = (await c.req.json().catch(() => ({}))) as Record<
        string,
        unknown
      >;
      const html = previewHtml({
        body: asText(body.body, "body"),
        kind: kindFrom(body.kind),
        businessName: await businessName(orgId),
        baseUrl: baseUrl(),
        businessAddress: (await settingsFor(orgId)).businessAddress,
      });
      // JSON rather than a page: the editor previews HTML that has not been
      // saved, so there is nothing to point an iframe's `src` at.
      return c.json({ html });
    },
  );

  ctx.app.delete(
    "/api/newsletter/templates/:id",
    requireSession(),
    requirePermission({ newsletter: ["delete"] }),
    moduleOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const id = idFrom(c);
      if (!id) return c.json({ error: "not found" }, 404);

      const [target] = await db
        .select({ isDefault: templates.isDefault })
        .from(templates)
        .where(and(eq(templates.id, id), eq(templates.organizationId, orgId)))
        .limit(1);
      if (!target) return c.json({ error: "not found" }, 404);
      if (target.isDefault) {
        // Otherwise the next campaign is created pointing at nothing, and
        // nobody connects the plain email they sent to a deletion last month.
        return c.json({ error: "make another one the default first" }, 409);
      }

      // A campaign already sent with it keeps pointing at nothing, which
      // renders plain — better than refusing to let a business tidy up.
      await db
        .update(campaigns)
        .set({ templateId: null })
        .where(
          and(
            eq(campaigns.templateId, id),
            eq(campaigns.organizationId, orgId),
          ),
        );
      await db
        .delete(templates)
        .where(and(eq(templates.id, id), eq(templates.organizationId, orgId)));
      return c.json({ ok: true });
    },
  );
}
