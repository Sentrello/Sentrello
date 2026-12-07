import { randomBytes } from "node:crypto";
import {
  activeOrganizationId,
  requirePermission,
  requireSession,
} from "@sentrello/auth/hono";
import { and, asc, at, db, eq, isUuid, lt, schema, sql } from "@sentrello/db";
import { configuredBaseUrl } from "@sentrello/db/base-url";
import { MOVED, UNUSABLE_CLAIM, versionClaim } from "@sentrello/db/concurrency";
import { creditFor } from "@sentrello/db/credit";
import { contactIdByEmail } from "@sentrello/db/crm";
import { baseCurrency } from "@sentrello/db/currency";
import { dayIn } from "@sentrello/db/day";
import { quotesGross } from "@sentrello/db/documents";
import { lineTotals } from "@sentrello/db/money";
import { nextDocumentNumber } from "@sentrello/db/numbering";
import {
  asFlag,
  asList,
  asTextOrNothing,
  RequestFieldError,
} from "@sentrello/db/request-values";
import { asText } from "@sentrello/db/text-columns";
import { timezoneFor } from "@sentrello/db/timezone";
import { emailAdapter, systemFrom } from "@sentrello/email";
import type { ModuleContext } from "@sentrello/module-sdk";
import {
  attachmentFile,
  attachmentHeaders,
  callerKey,
  checkUpload,
  corsHeaders,
  csvDownload,
  displayFilename,
  HONEYPOT_FIELD,
  looksAutomated,
  MAX_ATTACHMENT_BYTES,
  normalizeOrigin,
  originAllowed,
  rateLimit,
  readCapped as readCappedTo,
  removeAttachment,
  scannerAddress,
  storeAttachment,
  toCsv,
} from "@sentrello/module-sdk";
import { embedScript } from "./forms-loader";
import { html, problemPage, thanksPage, wantsHtml } from "./forms-reply";

/** Per-form limit for public submissions. Generous for humans, hostile to bots. */
const SUBMIT_LIMIT = 5;
const SUBMIT_WINDOW_MS = 60_000;

const KIND = ["contact", "quote"] as const;

function newFormKey(): string {
  return `frm_${randomBytes(12).toString("base64url")}`;
}

/**
 * Where a visitor is sent after a form goes through, if anywhere.
 *
 * The embed assigns this to `window.location.href` on the business's own
 * website, so a `javascript:` address saved here ran as script on that site,
 * in every visitor's browser who sent the form, and a bare `//host` went
 * wherever the reader's scheme took it. A web address, http or https, and
 * nothing else. Found 13 October 2026.
 */
export function cleanRedirect(value: unknown): string | null {
  const text = asTextOrNothing(value, "redirectUrl")?.trim();
  if (!text) return null;
  let protocol: string | undefined;
  try {
    protocol = new URL(text).protocol;
  } catch {
    // Not an address at all: refused below with the same sentence.
  }
  if (protocol !== "http:" && protocol !== "https:") {
    throw new RangeError(
      "the page to send people to must be a full web address, starting https://",
    );
  }
  return text;
}

/**
 * A stored address as a visitor may be sent to it: one saved before the
 * check above reads as none.
 */
function sendOnTo(value: string | null): string | null {
  try {
    return cleanRedirect(value);
  } catch {
    return null;
  }
}

/** More sites than any small business embeds a single form on. */
const MAX_ORIGINS = 50;

/**
 * The sites a form may be embedded on, as the check will compare them.
 *
 * Throws rather than dropping a bad entry: somebody who typed one wrong needs
 * to be told, because the failure they would otherwise meet is their own site
 * showing nothing at all.
 */
function cleanOrigins(value: unknown): string[] {
  if (!Array.isArray(value)) {
    throw new RangeError("allowed sites must be a list");
  }
  if (value.length > MAX_ORIGINS) {
    throw new RangeError(`a form can list at most ${MAX_ORIGINS} sites`);
  }

  const out: string[] = [];
  for (const entry of value) {
    if (typeof entry !== "string") throw new RangeError("that is not a site");
    if (!entry.trim()) continue;
    const host = normalizeOrigin(entry);
    if (!host) {
      throw new RangeError(
        `"${entry.trim().slice(0, 60)}" is not a site. Use example.com, https://example.com or *.example.com`,
      );
    }
    if (!out.includes(host)) out.push(host);
  }
  return out;
}

/**
 * Forms: the website end of the CRM.
 *
 * A form somebody embeds on their own site, and every submission arriving as a
 * CRM contact with the enquiry attached. It lived in its own module until the
 * shape of the thing became clear — it has no data of its own, no permissions
 * of its own, and nothing it produces means anything outside the CRM. A module
 * that cannot be switched off independently is a feature, so it is one now.
 */
/**
 * How long a file sent through a public form is kept.
 *
 * A year, then it goes. These are other people's documents — a CV, a scanned
 * invoice, a photograph of somebody's meter — sent to a business by a
 * stranger, and keeping them forever is a decision nobody made. The
 * submission stays: it is the record of the enquiry, and it is what the
 * business answered. Only the file leaves.
 *
 * Set `SENTRELLO_FORM_UPLOAD_DAYS` to something else where the law or the
 * business says something else. Zero turns the sweep off, which is a choice
 * an instance is allowed to make and must make deliberately.
 */
export function uploadRetentionDays(): number {
  const set = Number(process.env.SENTRELLO_FORM_UPLOAD_DAYS ?? 365);
  return Number.isFinite(set) && set >= 0 ? set : 365;
}

/**
 * Throws away the files that have aged out, and says how many.
 *
 * The row keeps its shape — `attachments` becomes an empty list rather than
 * disappearing — so a submission that once had a file still reads as one that
 * had a file, and nobody goes looking for a bug.
 */
export async function sweepExpiredUploads(now = new Date()): Promise<number> {
  const days = uploadRetentionDays();
  if (days === 0) return 0;

  const cutoff = new Date(now.getTime() - days * 24 * 60 * 60 * 1000);
  /*
   * Five hundred at a time, until none are left. It took one batch of five
   * hundred a night and stopped, so the night retention was first switched on
   * over a year of uploads, or any day a busy form took more than that, left
   * files on the disk past the date this promises they are gone — and each
   * night's backlog was still there for the next.
   */
  const BATCH = 500;
  let gone = 0;
  for (;;) {
    const rows = await db
      .select({
        id: schema.formSubmissions.id,
        attachments: schema.formSubmissions.attachments,
      })
      .from(schema.formSubmissions)
      .where(
        and(
          lt(schema.formSubmissions.createdAt, cutoff),
          sql`jsonb_array_length(${schema.formSubmissions.attachments}) > 0`,
        ),
      )
      .limit(BATCH);

    for (const row of rows) {
      for (const held of row.attachments ?? []) {
        await removeAttachment(held.path, UPLOAD_FOLDER);
        gone += 1;
      }
      await db
        .update(schema.formSubmissions)
        .set({ attachments: [] })
        .where(eq(schema.formSubmissions.id, row.id));
    }
    // Every row taken was emptied, so the next query cannot see it again.
    if (rows.length < BATCH) return gone;
  }
}

export function registerForms(ctx: ModuleContext) {
  // Once a night. Nothing here is urgent, and a sweep that runs while
  // somebody is filling in a form is a sweep competing for the same disk.
  ctx.registerJob({
    name: "form-uploads-retention",
    cron: "17 3 * * *",
    handler: () => sweepExpiredUploads(),
  });

  ctx.registerNav({
    id: "forms",
    icon: "clipboard",
    label: "Forms",
    // Under CRM, after the records it feeds and above Settings, which is
    // configuration and belongs last.
    //
    // **The section is what puts it there.** Without one the panel drew it
    // at the top, above the "Records" heading and next to the dashboard —
    // pages with no section lead, deliberately, so that a page nobody has
    // filed is visible rather than lost. This one was filed in a comment
    // and nowhere the sidebar reads, so a lead-capture screen outranked
    // Contacts in a CRM.
    order: 4.5,
    section: "Records",
    parent: "crm",
    // Forms feed the CRM, and its routes are guarded by the CRM's own
    // permissions — so the menu follows the same rule.
    requires: { crm: ["update"] },
  });

  // --- management (authenticated) ---

  ctx.app.get(
    "/api/forms",
    requireSession(),
    requirePermission({ crm: ["read"] }),
    async (c) => {
      const orgId = activeOrganizationId(c.get("session"));
      const rows = await db
        .select()
        .from(schema.forms)
        .where(eq(schema.forms.organizationId, orgId));

      /**
       * How many have come in, per form.
       *
       * One grouped query rather than one per row. Without it the list said
       * nothing about whether a form was working — which is the only
       * question anybody has about an embed on somebody else's website.
       */
      const counts = await db
        .select({
          formId: schema.formSubmissions.formId,
          total: sql<number>`count(*)::int`,
        })
        .from(schema.formSubmissions)
        .where(eq(schema.formSubmissions.organizationId, orgId))
        .groupBy(schema.formSubmissions.formId);
      const seen = new Map(counts.map((c) => [c.formId, c.total]));

      return c.json({
        forms: rows.map((form) => ({
          ...form,
          submissionCount: seen.get(form.id) ?? 0,
        })),
      });
    },
  );

  ctx.app.post(
    "/api/forms",
    requireSession(),
    requirePermission({ crm: ["create"] }),
    async (c) => {
      const orgId = activeOrganizationId(c.get("session"));
      const body = await c.req.json();
      const kind = asTextOrNothing(body.kind, "kind") || "contact";
      if (!KIND.includes(kind as (typeof KIND)[number])) {
        return c.json({ error: `kind must be one of ${KIND.join("|")}` }, 400);
      }
      let allowedOrigins: string[];
      let redirectUrl: string | null;
      try {
        allowedOrigins = cleanOrigins(body.allowedOrigins ?? []);
        redirectUrl = cleanRedirect(body.redirectUrl);
      } catch (err) {
        return c.json({ error: (err as Error).message }, 400);
      }

      const [row] = await db
        .insert(schema.forms)
        .values({
          organizationId: orgId,
          key: newFormKey(),
          name: asTextOrNothing(body.name, "name") ?? "Contact form",
          kind,
          allowedOrigins,
          fields:
            body.fields === undefined || body.fields === null
              ? defaultFields(kind)
              : readFields(body.fields),
          redirectUrl,
          notifyEmail: asTextOrNothing(body.notifyEmail, "notifyEmail"),
        })
        .returning();
      return c.json({ form: row }, 201);
    },
  );

  ctx.app.patch(
    "/api/forms/:id",
    requireSession(),
    requirePermission({ crm: ["update"] }),
    async (c) => {
      const orgId = activeOrganizationId(c.get("session"));
      const body = await c.req.json();

      /**
       * What may be changed, named rather than inferred.
       *
       * This spread the whole body into the SET clause with three fields
       * picked back out — which covers the three somebody thought of, and
       * nothing added to the table since. `createdAt` was writable, and so
       * would be any column added tomorrow by anybody not reading this
       * route.
       */
      const patch: Record<string, unknown> = {};
      if (body.name !== undefined) patch.name = asText(body.name, "name");
      if (body.kind !== undefined) patch.kind = asText(body.kind, "kind");
      if (body.tag !== undefined) patch.tag = asTextOrNothing(body.tag, "tag");
      if (body.style !== undefined) patch.style = readStyle(body.style);
      if (body.fields !== undefined) patch.fields = readFields(body.fields);
      // The one field on a form that decides whether it works at all, so it
      // is cleaned here as well as on the screen: a form is also editable by
      // anything holding a session, not only by our own page.
      try {
        if (body.allowedOrigins !== undefined) {
          patch.allowedOrigins = cleanOrigins(body.allowedOrigins);
        }
        if (body.redirectUrl !== undefined) {
          patch.redirectUrl = cleanRedirect(body.redirectUrl);
        }
      } catch (err) {
        return c.json({ error: (err as Error).message }, 400);
      }
      if (body.notifyEmail !== undefined) {
        patch.notifyEmail = asTextOrNothing(body.notifyEmail, "notifyEmail");
      }
      if (body.active !== undefined)
        patch.active = asFlag(body.active, "active");

      // Checked as the create checks it: an edit was the way round that.
      if (
        "kind" in patch &&
        !KIND.includes(patch.kind as (typeof KIND)[number])
      ) {
        return c.json({ error: `kind must be one of ${KIND.join("|")}` }, 400);
      }
      /*
       * The builder saves the fields and the look whole, from the form as it
       * was opened, so a colleague's question added in the meantime was
       * written over with nothing said. The builder sends the version it
       * loaded, and a form that has moved since is refused rather than
       * replaced. A caller that sends no version keeps the behaviour it had.
       */
      // Before the version lookup, so an empty edit is still the same 400
      // whether or not the form exists.
      if (Object.keys(patch).length === 0) {
        return c.json(
          { error: "there is nothing in that request to change" },
          400,
        );
      }
      const id = c.req.param("id");
      if (!isUuid(id)) return c.json({ error: "not found" }, 404);
      const [current] = await db
        .select({ updatedAt: schema.forms.updatedAt })
        .from(schema.forms)
        .where(
          and(eq(schema.forms.id, id), eq(schema.forms.organizationId, orgId)),
        )
        .limit(1);
      if (!current) return c.json({ error: "not found" }, 404);
      const claim = versionClaim(current, body);
      if (claim === "moved") return c.json({ error: MOVED }, 409);
      if (claim === "unusable") return c.json({ error: UNUSABLE_CLAIM }, 400);

      const [row] = await db
        .update(schema.forms)
        .set(patch)
        .where(
          and(
            eq(schema.forms.id, id),
            eq(schema.forms.organizationId, orgId),
            // And again in the statement that writes, to the millisecond as
            // it was read: two saves of one version must not both pass.
            claim === "current"
              ? sql`date_trunc('milliseconds', ${schema.forms.updatedAt}) = ${at(current.updatedAt)}`
              : undefined,
          ),
        )
        .returning();
      if (!row) {
        return claim === "current"
          ? c.json({ error: MOVED }, 409)
          : c.json({ error: "not found" }, 404);
      }
      return c.json({ form: row });
    },
  );

  /**
   * Taking a form down.
   *
   * Its submissions go with it — they are answers to questions that no
   * longer exist, and keeping them would leave rows nobody can read. Anyone
   * who was promoted to a contact stays in the CRM, which is the part a
   * business would actually miss.
   */
  ctx.app.delete(
    "/api/forms/:id",
    requireSession(),
    requirePermission({ crm: ["delete"] }),
    async (c) => {
      const orgId = activeOrganizationId(c.get("session"));
      const id = c.req.param("id");

      const [mine] = await db
        .select({ id: schema.forms.id })
        .from(schema.forms)
        .where(
          and(eq(schema.forms.id, id), eq(schema.forms.organizationId, orgId)),
        )
        .limit(1);
      if (!mine) return c.json({ error: "not found" }, 404);

      await db
        .delete(schema.formSubmissions)
        .where(
          and(
            eq(schema.formSubmissions.formId, id),
            eq(schema.formSubmissions.organizationId, orgId),
          ),
        );
      await db
        .delete(schema.forms)
        .where(
          and(eq(schema.forms.id, id), eq(schema.forms.organizationId, orgId)),
        );
      return c.json({ ok: true });
    },
  );

  /**
   * Throwing away one submission, and the file it came with.
   *
   * There was no way to do this at all. A form could be deleted, which takes
   * every submission with it, and that is the wrong instrument for the case
   * that actually comes up: a job application, after the role is filled, on a
   * form that is still taking applications for the next one. The only options
   * were keep every CV for ever or delete the form people are applying through.
   *
   * **The file goes with the row**, which is the half that matters and the half
   * that would have been easy to leave out. A submission is a line of text; its
   * attachment is somebody's CV, and a row removed while the PDF stays on the
   * disk is the deletion a business would report as done and a candidate would
   * be entitled to complain about. `removeAttachment` is the same call the
   * retention sweep makes.
   *
   * The contact it was promoted to stays. That is a person in the CRM now,
   * with a history of their own, and they are not an attachment of the form
   * they arrived through — the same reasoning as deleting a whole form.
   */
  ctx.app.delete(
    "/api/forms/submissions/:submissionId",
    requireSession(),
    requirePermission({ crm: ["delete"] }),
    async (c) => {
      const orgId = activeOrganizationId(c.get("session"));
      const id = c.req.param("submissionId");

      /*
       * Found and scoped in one query, so an id belonging to another business
       * cannot be deleted and cannot be told apart from one that never existed.
       */
      const [row] = await db
        .select({
          id: schema.formSubmissions.id,
          attachments: schema.formSubmissions.attachments,
        })
        .from(schema.formSubmissions)
        .where(
          and(
            eq(schema.formSubmissions.id, id),
            eq(schema.formSubmissions.organizationId, orgId),
          ),
        )
        .limit(1);
      if (!row) return c.json({ error: "not found" }, 404);

      /*
       * Files first, then the row. The other order loses the paths: with the
       * row gone there is nothing left that says which files belonged to it, and
       * they sit on the disk for ever with nobody able to name them.
       */
      let files = 0;
      for (const held of row.attachments ?? []) {
        await removeAttachment(held.path, UPLOAD_FOLDER);
        files += 1;
      }

      await db
        .delete(schema.formSubmissions)
        .where(
          and(
            eq(schema.formSubmissions.id, id),
            eq(schema.formSubmissions.organizationId, orgId),
          ),
        );

      return c.json({ ok: true, files });
    },
  );

  ctx.app.get(
    "/api/forms/:id/submissions",
    requireSession(),
    requirePermission({ crm: ["read"] }),
    async (c) => {
      const orgId = activeOrganizationId(c.get("session"));
      const rows = await db
        .select()
        .from(schema.formSubmissions)
        .where(
          and(
            eq(schema.formSubmissions.formId, c.req.param("id")),
            eq(schema.formSubmissions.organizationId, orgId),
          ),
        );
      return c.json({ submissions: rows });
    },
  );

  /**
   * The file somebody attached, handed back to whoever may read the form.
   *
   * The path is read off the row rather than taken from the request, so
   * there is nothing here to point at another organization's folder — and the
   * SDK checks it against the uploads directory anyway, because a row is data
   * and data that was edited once can be edited again. It comes back as a
   * download with a neutral content type: a file that arrived from the open
   * internet must never be served as something this origin will run.
   */
  ctx.app.get(
    "/api/forms/submissions/:submissionId/files/:index",
    /*
     * A refusal a person can act on.
     *
     * This link is in an email. Somebody reads "a new enquiry", clicks the
     * CV, and — if they are not signed in on that device, which is most
     * devices — the guard behind it answers `{"error":"unauthorized"}` in the
     * browser window. That is a dead end: it does not say whether to sign in,
     * whether the file is gone, or whether the thing is broken.
     *
     * The guard is right and stays exactly as it is. This only rewrites what
     * a browser is shown, and only when the answer was a refusal.
     */
    async (c, next) => {
      await next();
      if ((c.res.status === 401 || c.res.status === 403) && wantsHtml(c)) {
        c.res = new Response(
          problemPage(
            "You need to be signed in to open this file. Sign in, then follow the link again.",
          ),
          {
            status: c.res.status,
            headers: { "content-type": "text/html; charset=utf-8" },
          },
        );
      }
    },
    requireSession(),
    requirePermission({ crm: ["read"] }),
    async (c) => {
      const orgId = activeOrganizationId(c.get("session"));
      const [row] = await db
        .select()
        .from(schema.formSubmissions)
        .where(
          and(
            eq(schema.formSubmissions.id, c.req.param("submissionId")),
            eq(schema.formSubmissions.organizationId, orgId),
          ),
        )
        .limit(1);
      const at = Number(c.req.param("index"));
      const held = row?.attachments?.[Number.isFinite(at) ? at : -1];
      if (!held) return c.json({ error: "not found" }, 404);

      const file = attachmentFile(held.path, UPLOAD_FOLDER);
      if (!file || !(await file.exists())) {
        return c.json({ error: "not found" }, 404);
      }
      return new Response(file.stream(), {
        headers: attachmentHeaders(held.name),
      });
    },
  );

  /**
   * The same submissions as a spreadsheet.
   *
   * The columns come from the **form's own field list**, not from the keys
   * of whichever row happens to be first. A form that gained a question last
   * week has older submissions with nothing under it, and deriving headers
   * from row one would drop that column entirely — or worse, shift every
   * value in the rows that do have it one place to the left.
   *
   * A field that was later deleted from the form still has answers sitting
   * in old submissions, so anything the payload holds that the form no
   * longer asks is appended after the known columns rather than discarded.
   * An export that silently loses what somebody typed is not an export.
   */
  ctx.app.get(
    "/api/forms/:id/submissions.csv",
    requireSession(),
    requirePermission({ crm: ["read"] }),
    async (c) => {
      const orgId = activeOrganizationId(c.get("session"));
      const formId = c.req.param("id");

      const [form] = await db
        .select()
        .from(schema.forms)
        .where(
          and(
            eq(schema.forms.id, formId),
            eq(schema.forms.organizationId, orgId),
          ),
        )
        .limit(1);
      if (!form) return c.json({ error: "not found" }, 404);

      const rows = await db
        .select()
        .from(schema.formSubmissions)
        .where(
          and(
            eq(schema.formSubmissions.formId, formId),
            eq(schema.formSubmissions.organizationId, orgId),
          ),
        )
        .orderBy(asc(schema.formSubmissions.createdAt));

      const defined = (form.fields ?? []) as {
        name: string;
        label?: string;
      }[];
      const keys = defined.map((f) => f.name);
      const labels = defined.map((f) => f.label || f.name);

      for (const row of rows) {
        for (const key of Object.keys(row.payload ?? {})) {
          if (!keys.includes(key)) {
            keys.push(key);
            labels.push(key);
          }
        }
      }

      const csv = toCsv(
        ["Received", ...labels],
        rows.map((row) => [
          row.createdAt.toISOString(),
          ...keys.map((key) => row.payload?.[key] ?? ""),
        ]),
      );

      const safe = (form.name || "submissions")
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-+|-+$/g, "");
      return c.body(csv, 200, csvDownload(`${safe || "submissions"}.csv`));
    },
  );

  // --- public embed endpoints (no session, by design) ---

  /** Preflight for cross-site posts. */
  /**
   * The forms a business would otherwise have to invent.
   *
   * A new instance opens the Forms screen to nothing at all and has to guess
   * what a form is for and which fields belong on it. These are the two
   * every small business needs — somebody asking a question, and somebody
   * asking what a job would cost.
   *
   * Offered as a button in the empty state rather than created silently at
   * first run: a business that has deliberately deleted its forms should not
   * find them back tomorrow, and a screen that fills itself is harder to
   * understand than one that asks.
   */
  ctx.app.post(
    "/api/forms/defaults",
    requireSession(),
    // The same as "New form", since all it does is make two of them.
    requirePermission({ crm: ["create"] }),
    async (c) => {
      const orgId = activeOrganizationId(c.get("session"));

      const wanted = [
        {
          name: "Contact us",
          kind: "contact",
          tag: "contact",
          fields: [
            {
              name: "name",
              label: "Your name",
              type: "text",
              required: true,
            },
            { name: "email", label: "Email", type: "email", required: true },
            { name: "phone", label: "Phone", type: "tel" },
            { name: "message", label: "How can we help?", type: "textarea" },
          ],
        },
        {
          name: "Request a quote",
          kind: "quote",
          tag: "quote",
          fields: [
            {
              name: "name",
              label: "Your name",
              type: "text",
              required: true,
            },
            { name: "email", label: "Email", type: "email", required: true },
            { name: "phone", label: "Phone", type: "tel" },
            {
              name: "details",
              label: "What needs doing?",
              type: "textarea",
              required: true,
            },
          ],
        },
      ];

      const existing = await db
        .select({ name: schema.forms.name })
        .from(schema.forms)
        .where(eq(schema.forms.organizationId, orgId));
      const have = new Set(existing.map((f) => f.name.toLowerCase()));

      const made: string[] = [];
      for (const def of wanted) {
        if (have.has(def.name.toLowerCase())) continue;
        await db.insert(schema.forms).values({
          organizationId: orgId,
          key: crypto.randomUUID().replaceAll("-", "").slice(0, 20),
          name: def.name,
          kind: def.kind,
          tag: def.tag,
          fields: def.fields,
          // No origins listed means this site only, which is the safe
          // default for a form nobody has decided where to put yet.
          allowedOrigins: [],
        });
        made.push(def.name);
      }

      return c.json({ created: made });
    },
  );

  /**
   * Turn a submission into a deal.
   *
   * The submission already made a contact — that happens on the way in. What
   * it cannot do by itself is decide the enquiry is worth pursuing, which is
   * a judgement and therefore a button rather than an automatic step. A
   * pipeline that fills itself with every newsletter sign-up stops being
   * looked at.
   *
   * The form's tag becomes the deal's category, so "where did this come
   * from" survives into the pipeline rather than stopping at the contact.
   */
  ctx.app.post(
    "/api/forms/submissions/:id/promote",
    requireSession(),
    requirePermission({ crm: ["create"] }),
    async (c) => {
      const orgId = activeOrganizationId(c.get("session"));
      const id = c.req.param("id");

      const [submission] = await db
        .select()
        .from(schema.formSubmissions)
        .where(
          and(
            eq(schema.formSubmissions.id, id),
            eq(schema.formSubmissions.organizationId, orgId),
          ),
        )
        .limit(1);
      if (!submission) return c.json({ error: "not found" }, 404);
      if (!submission.contactId) {
        return c.json({ error: "this submission has no contact" }, 409);
      }

      const [form] = await db
        .select()
        .from(schema.forms)
        .where(eq(schema.forms.id, submission.formId))
        .limit(1);

      // Already promoted: return the deal rather than making a second one.
      // Somebody clicking twice should not end up with two identical deals
      // in the same column.
      const existing = await db
        .select()
        .from(schema.deals)
        .where(
          and(
            eq(schema.deals.organizationId, orgId),
            eq(schema.deals.sourceSubmissionId, id),
          ),
        )
        .limit(1);
      if (existing[0]) return c.json({ deal: existing[0], already: true });

      const payload = submission.payload ?? {};
      const summary =
        [payload.subject, payload.message, payload.details]
          .find((v) => typeof v === "string" && v.trim())
          ?.slice(0, 80) ??
        form?.name ??
        "Enquiry";

      const [deal] = await db
        .insert(schema.deals)
        .values({
          organizationId: orgId,
          name: summary,
          contactIds: [submission.contactId],
          stage: "opportunity",
          category: form?.tag ?? form?.name ?? null,
          description: Object.entries(payload)
            .map(([k, v]) => `${k}: ${v}`)
            .join("\n"),
          sourceSubmissionId: id,
        })
        .returning();

      return c.json({ deal }, 201);
    },
  );

  /**
   * The embed script itself.
   *
   * Public and unauthenticated by necessity — it runs on somebody else's
   * website, before anybody has filled anything in. It contains no data: the
   * form it renders is named by the tag that loaded it, and fetched at run
   * time, so one script serves every form on every instance.
   */
  ctx.app.get("/embed.js", (c) =>
    c.body(embedScript(), 200, {
      "content-type": "application/javascript; charset=utf-8",
      /*
       * Cached briefly, and the edge told separately.
       *
       * It changes when the product does, and a site holding an old copy misses
       * a fix to the thing collecting their leads — which is not hypothetical:
       * the script spent a day posting an empty body, and when the fix shipped,
       * the proxy in front of this instance went on serving the broken one.
       *
       * `s-maxage` is why both are here. A shared cache takes that in preference
       * to `max-age`, so the edge rechecks every five minutes whatever a browser
       * has been told, and `stale-while-revalidate` means the recheck costs
       * nobody a wait.
       *
       * **A proxy may still lengthen the browser's figure.** Cloudflare's
       * Browser Cache TTL overrides a `max-age` lower than its own and defaults
       * to four hours on every plan, so this header asked for an hour and
       * arrived as four until that zone setting was put on "Respect Existing
       * Headers". Nothing here can enforce it; `finish-release.sh` asks the
       * public hostname what it actually serves, which is the only way to know.
       */
      "cache-control":
        "public, max-age=300, s-maxage=300, stale-while-revalidate=60",
      "access-control-allow-origin": "*",
    }),
  );

  ctx.app.options("/api/embed/forms/:key", async (c) => {
    const form = await formByKey(c.req.param("key"));
    // A preflight is the browser asking about the POST that follows, and a
    // preflight always carries an Origin — so this is the strict question
    // whichever way you read it. Said out loud because the next person to add
    // a public route should have to decide, not inherit.
    const decision = originAllowed(
      c.req.header("origin"),
      form?.allowedOrigins ?? [],
      "write",
      c.req.url,
    );
    if (!form || !decision.allowed) return c.body(null, 403);
    return c.body(null, 204, corsHeaders(decision.echo));
  });

  /** The form definition, so a snippet can render fields it did not hardcode. */
  ctx.app.get("/api/embed/forms/:key", async (c) => {
    const form = await formByKey(c.req.param("key"));
    /*
     * A read, so a caller with no `Origin` is not an unlisted one.
     *
     * This is what the snippet fetches to draw itself. A browser sends no
     * `Origin` on a same-origin GET, and a site that renders its pages at
     * build time sends none at all — so once a form named the website it
     * lives on, the snippet on that website could no longer read its own
     * fields. Nothing is protected by refusing those: this answers what the
     * form shows anybody who loads the page.
     *
     * The POST below stays strict, and that is the one the list is for: it
     * writes a contact, with a key that is visible in page source.
     *
     * Fourth copy of this. Booking found it on 2026-09-29 and `kind` exists
     * because of it; the shop's storefront, the newsletter's embed and this
     * one all kept passing the default.
     */
    const decision = originAllowed(
      c.req.header("origin"),
      form?.allowedOrigins ?? [],
      "read",
      c.req.url,
    );
    if (!form || !form.active || !decision.allowed) {
      return c.json({ error: "not found" }, 404);
    }
    return c.json(
      {
        key: form.key,
        name: form.name,
        kind: form.kind,
        fields: form.fields,
        honeypot: HONEYPOT_FIELD,
        redirectUrl: sendOnTo(form.redirectUrl),
        style: form.style ?? null,
      },
      200,
      corsHeaders(decision.echo),
    );
  });

  ctx.app.post("/api/embed/forms/:key", async (c) => {
    const key = c.req.param("key");
    const form = await formByKey(key);
    const origin = c.req.header("origin");
    // The write the list exists for: a contact, from a key anybody can read
    // off the page the form is on.
    const decision = originAllowed(
      origin,
      form?.allowedOrigins ?? [],
      "write",
      c.req.url,
    );

    // One 404 for "no such form", "inactive" and "origin not allowed": a
    // public endpoint should not help someone map which keys are real.
    if (!form || !form.active || !decision.allowed) {
      return wantsHtml(c)
        ? c.html(
            problemPage(
              "This form is no longer accepting messages. Try contacting the business another way.",
            ),
            404,
          )
        : c.json({ error: "not found" }, 404);
    }

    const limited = rateLimit(
      `${key}:${callerKey(c)}`,
      SUBMIT_LIMIT,
      SUBMIT_WINDOW_MS,
    );
    if (!limited.allowed) {
      const retry = { "retry-after": String(limited.retryAfterSeconds) };
      return wantsHtml(c)
        ? c.html(
            problemPage(
              "That is a lot of messages in a short time. Wait a minute and try again.",
            ),
            429,
            retry,
          )
        : c.json({ error: "too_many_requests" }, 429, {
            ...corsHeaders(decision.echo),
            ...retry,
          });
    }

    /*
     * Two ways in, decided by what the form asks for.
     *
     * A form with no file field keeps the 64KB text leash it has always had.
     * One that asks for a file reads the multipart body whole, because the
     * text path decodes before it parses and a PDF does not survive that.
     */
    const accepts = fileFieldNames(form.fields);
    const multipart = (c.req.header("content-type") ?? "").includes(
      "multipart/form-data",
    );
    let uploads: [string, File][] = [];
    let payload: Record<string, string> | null;
    if (accepts.length > 0 && multipart) {
      const read = await readSubmissionWithFiles(c.req.raw);
      payload = read?.payload ?? null;
      // Anything sent under a name the form never asked for is dropped: a
      // public endpoint should not write a file nobody requested.
      uploads = (read?.files ?? []).filter(([field]) =>
        accepts.includes(field),
      );
    } else {
      payload = await readSubmission(c.req.raw);
    }
    if (payload === null) {
      return wantsHtml(c)
        ? c.html(
            problemPage(
              "That message is too long to send through this form. Shorten it, or contact the business directly.",
            ),
            413,
          )
        : c.json({ error: "too_large" }, 413, corsHeaders(decision.echo));
    }

    // Silent success for the honeypot: telling a bot it was detected only
    // teaches it to stop filling the trap.
    if (looksAutomated(payload)) {
      // The same reply a person gets, so a bot learns nothing from it.
      return wantsHtml(c)
        ? c.html(
            thanksPage(
              form.name,
              await businessName(form.organizationId),
              await creditFor(form.organizationId),
            ),
          )
        : c.json({ ok: true }, 202, corsHeaders(decision.echo));
    }

    const email = (payload.email ?? "").trim().toLowerCase();
    const name = (payload.name ?? "").trim();
    if (!name && !email) {
      return wantsHtml(c)
        ? c.html(
            problemPage(
              "Add your name or an email address so the business can reply, then send it again.",
            ),
            400,
          )
        : c.json(
            { error: "name or email is required" },
            400,
            corsHeaders(decision.echo),
          );
    }

    const orgId = form.organizationId;

    /*
     * Checked before it is written, and refused rather than quarantined.
     *
     * The bytes are in memory at this point and nowhere else, so a file that
     * fails never becomes a file at all. The reason is given back: somebody
     * sending a CV deserves to know it was the document and not the form.
     */
    const kept: (typeof schema.formSubmissions.$inferInsert)["attachments"] =
      [];
    for (const [field, file] of uploads) {
      if (file.size > MAX_ATTACHMENT_BYTES) {
        return wantsHtml(c)
          ? c.html(
              problemPage("That file is too large. 10MB is the limit."),
              413,
            )
          : c.json({ error: "too_large" }, 413, corsHeaders(decision.echo));
      }
      const bytes = new Uint8Array(await file.arrayBuffer());
      const verdict = await checkUpload(bytes);
      if (!verdict.ok) {
        const reason = `That file was not accepted: ${verdict.reason}. Send it as a PDF.`;
        return wantsHtml(c)
          ? c.html(problemPage(reason), 400)
          : c.json(
              { error: "file_rejected", message: reason },
              400,
              corsHeaders(decision.echo),
            );
      }
      const stored = await storeAttachment(orgId, file, UPLOAD_FOLDER);
      kept.push({
        field,
        ...stored,
        checkedBy: scannerAddress() ? "shape+scanner" : "shape",
      });
    }

    /*
     * The click that brought them, taken out of the answers.
     *
     * The Links module's redirect puts `sr_id` on the destination URL and the
     * embed carries it back. It is lifted into its own column rather than
     * left among the payload for two reasons: it is not something the visitor
     * said, so it has no business on the submission a salesperson reads, and
     * a column is what a report can join on.
     *
     * Core knows nothing about Links and must not — this stores an opaque
     * string, and the module that minted it is the one that can resolve it.
     */
    const clickId =
      (asText(payload.sr_id, "sr_id") || asText(payload.clickId, "clickId"))
        .trim()
        .slice(0, 64) || null;
    for (const key of ["sr_id", "clickId"]) delete payload[key];

    const contactId = await upsertContact(orgId, name, email, payload);

    let quoteId: string | undefined;
    if (form.kind === "quote") {
      quoteId = await draftQuote(orgId, contactId, payload);
    }

    const [submission] = await db
      .insert(schema.formSubmissions)
      .values({
        organizationId: orgId,
        formId: form.id,
        contactId,
        quoteId,
        payload,
        attachments: kept,
        origin,
        userAgent: c.req.header("user-agent"),
        clickId,
      })
      .returning();

    // The submission itself is the record; an activity puts it on the
    // contact's timeline where a salesperson will actually see it.
    await db.insert(schema.activities).values({
      organizationId: orgId,
      contactId,
      type: "note",
      body: `${form.name}: ${summarise(payload)}`,
    });

    await tellSomebody(form, payload, submission?.id, kept);

    /**
     * A browser is sent somewhere; a script is told what happened.
     *
     * 303 rather than 302 so the visitor's browser follows with GET and a
     * refresh cannot post the message a second time.
     */
    const onTo = sendOnTo(form.redirectUrl);
    if (wantsHtml(c)) {
      return onTo
        ? c.redirect(onTo, 303)
        : c.html(
            thanksPage(
              form.name,
              await businessName(form.organizationId),
              await creditFor(form.organizationId),
            ),
            201,
          );
    }

    return c.json(
      {
        ok: true,
        submissionId: submission?.id,
        redirectUrl: onTo,
        /*
         * The same credit the HTML reply carries, for the snippet that draws
         * its own thank-you. Without this the two paths disagree: a visitor who
         * arrived with JavaScript saw no credit and one without it did, on the
         * same form, on the same site.
         */
        credit: await creditFor(form.organizationId),
      },
      201,
      corsHeaders(decision.echo),
    );
  });
}

/** The name on the thank-you page is the business's own, not Sentrello's. */
async function businessName(orgId: string): Promise<string> {
  const [org] = await db
    .select({ name: schema.organizations.name })
    .from(schema.organizations)
    .where(eq(schema.organizations.id, orgId))
    .limit(1);
  return org?.name ?? "the business";
}

async function formByKey(key: string) {
  const [form] = await db
    .select()
    .from(schema.forms)
    .where(eq(schema.forms.key, key))
    .limit(1);
  return form;
}

/**
 * The largest submission this endpoint will read.
 *
 * A contact form is a name, an address and a few sentences; 64KB is a long
 * message and a generous allowance for the field names around it. The inbound
 * email endpoint — the other thing on this product's public surface that a
 * stranger may post to — has had a cap since it was written, and this had
 * none: `/api/embed/forms/:key` is reachable by anybody on the internet, by
 * design, and read whatever was sent.
 *
 * The rate limit above bounds how *often* somebody may post. It does nothing
 * about how much they may post at once.
 */
export const MAX_SUBMISSION_BYTES = 64 * 1024;

/**
 * The folder uploads land in, under the instance's data directory.
 *
 * Its own, not the CRM's general attachments folder. These arrived from the
 * open internet rather than from somebody signed in, they age out on a
 * schedule nothing else has, and keeping them apart means a retention sweep
 * can never reach a file a person attached to a contact by hand.
 */
export const UPLOAD_FOLDER = "form-uploads";

/**
 * The largest body this endpoint will read when the form asks for a file.
 *
 * The file's own ceiling is the SDK's, which nginx is already configured
 * around; this is that plus room for the answers travelling beside it.
 */
export const MAX_UPLOAD_BODY_BYTES = MAX_ATTACHMENT_BYTES + 256 * 1024;

/** The fields on this form that expect a file rather than an answer. */
export function fileFieldNames(
  fields: { name: string; type: string }[] | null | undefined,
): string[] {
  return (fields ?? []).filter((f) => f.type === "file").map((f) => f.name);
}

/**
 * A submission that brought files with it.
 *
 * Read straight from the request rather than through `readSubmission`, which
 * decodes the body as text first: a PDF put through a text decoder comes out
 * the other side as replacement characters and is no longer a PDF. Two paths,
 * because the text one is the leash every other form is on and moving all of
 * them onto this would raise the ceiling for forms that ask for nothing.
 */
async function readSubmissionWithFiles(req: Request): Promise<{
  payload: Record<string, string>;
  files: [string, File][];
} | null> {
  const declared = Number(req.headers.get("content-length") ?? "");
  if (Number.isFinite(declared) && declared > MAX_UPLOAD_BODY_BYTES) {
    return null;
  }

  const body = await req.formData().catch(() => null);
  if (!body) return { payload: {}, files: [] };

  const payload: Record<string, string> = {};
  const files: [string, File][] = [];
  let seen = 0;
  for (const [key, entry] of body.entries()) {
    if (seen >= MAX_SUBMISSION_FIELDS) break;
    seen += 1;
    // The ambient type of a form entry is a string; a multipart body also
    // yields files, and the runtime is the authority on which this is.
    const value = entry as unknown as string | File;
    if (!(value instanceof File)) {
      payload[key] = value;
      continue;
    }
    // The name is shown; it is never a path, and never what the file is
    // stored as.
    payload[key] = displayFilename(value.name);
    if (value.size > 0) files.push([key, value]);
  }
  return { payload, files };
}

/** Too many boxes to be a form somebody filled in. */
const MAX_SUBMISSION_FIELDS = 100;

/** The body, capped at what a contact form could possibly need. */
const readCapped = (req: Request) => readCappedTo(req, MAX_SUBMISSION_BYTES);

/**
 * Accepts JSON or a plain HTML form post, so a snippet needs no JavaScript.
 *
 * Returns `null` when the submission is too large, which the route answers
 * with a 413 rather than treating as an empty form.
 */
async function readSubmission(
  req: Request,
): Promise<Record<string, string> | null> {
  const text = await readCapped(req);
  if (text === null) return null;

  const type = req.headers.get("content-type") ?? "";
  const capped = (entries: [string, unknown][]) =>
    Object.fromEntries(
      entries
        // A form with more boxes than this was not filled in by a person.
        .slice(0, MAX_SUBMISSION_FIELDS)
        .map(([k, v]) => [k, String(v ?? "")]),
    );

  if (type.includes("application/json")) {
    try {
      const body = JSON.parse(text) as Record<string, unknown>;
      if (!body || typeof body !== "object") return {};
      return capped(Object.entries(body));
    } catch {
      return {};
    }
  }

  /*
   * Rebuilt from the text already read, rather than parsed from the request a
   * second time: the body has been consumed by the cap, and this keeps
   * multipart and url-encoded posts on exactly the same leash as JSON.
   */
  const form = await new Request("http://form.invalid", {
    method: "POST",
    headers: { "content-type": type },
    body: text,
  })
    .formData()
    .catch(() => new FormData());
  return capped([...form.entries()]);
}

/**
 * A typed name, split the way the CRM stores one.
 *
 * A form asks for "your name" in one box, because asking a stranger on a
 * website for two is a box more than they will fill in. The CRM keeps first
 * and last separately, so a lead arriving from the website opened with both
 * fields blank while the list showed its name — the same person recorded two
 * different ways depending on which screen you were looking at.
 *
 * First word, then the rest. A single word stays a first name rather than
 * being forced into a surname nobody gave: plenty of people have one name.
 */
export function splitName(full: string): {
  firstName: string | null;
  lastName: string | null;
} {
  const parts = full.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return { firstName: null, lastName: null };
  const [first, ...rest] = parts;
  return {
    firstName: first ?? null,
    lastName: rest.length > 0 ? rest.join(" ") : null,
  };
}

/** One contact per email address: a repeat enquiry should not create a duplicate. */
async function upsertContact(
  orgId: string,
  name: string,
  email: string,
  payload: Record<string, string>,
): Promise<string> {
  /*
   * One enquirer, one contact, however many times Send was pressed.
   *
   * The look-up and the insert were two statements, so a double press on the
   * form that works without JavaScript — or the same form open in two tabs —
   * had both requests find nobody and both create somebody. The lock is on the
   * address within this business and lasts the transaction, so the second
   * request looks only once the first has written.
   */
  return db.transaction(async (tx) => {
    if (email) {
      await tx.execute(
        sql`select pg_advisory_xact_lock(hashtext(${`form-contact:${orgId}:${email}`}))`,
      );
      /*
       * Any address this person is known by, not the primary column compared
       * exactly. `Jane@Example.com` used to make a second contact beside
       * `jane@example.com`, and an enquiry from somebody's work address made
       * one beside the record that already held it.
       */
      const existing = await contactIdByEmail(orgId, [email], tx);
      if (existing) return existing;
    }

    const [created] = await tx
      .insert(schema.contacts)
      .values({
        organizationId: orgId,
        // Both: `name` is what quotes, invoices and the portal read, and the
        // split is what the CRM's own screens edit.
        name: name || email || "Website enquiry",
        ...splitName(name),
        email: email || null,
        phone: asTextOrNothing(payload.phone, "phone"),
        kind: "lead",
      })
      .returning();
    if (!created) throw new Error("contact insert returned no row");
    return created.id;
  });
}

/** A quote request becomes a draft quote for someone to price up. */
async function draftQuote(
  orgId: string,
  contactId: string,
  payload: Record<string, string>,
): Promise<string> {
  const totals = lineTotals([]);
  /*
   * Everything read on the pool is read before the transaction, which holds the
   * quote counter from its first statement. Read inside it, ten enquiries at
   * once had nine transactions waiting on the counter and the tenth waiting on
   * a connection, and the pool froze for everyone, from a public form.
   */
  // The business's day, not the instant the form was submitted: a quote
  // sent at eight in the evening in New York is dated that evening.
  const issueDate = dayIn(new Date(), await timezoneFor(orgId));
  const currency = await baseCurrency(orgId);
  const pricesIncludeTax = await quotesGross(orgId);
  const quote = await db.transaction(async (tx) => {
    const [q] = await tx
      .insert(schema.quotes)
      .values({
        organizationId: orgId,
        contactId,
        number: await nextDocumentNumber(tx, orgId, "quote"),
        issueDate,
        status: "draft",
        /*
         * This business's own money, and its own convention about tax.
         *
         * Both columns default to the American answer — dollars, and prices
         * with tax added on top — so a website enquiry on a London instance
         * became a draft quote in USD, quoted net. The lines are at zero, so
         * nothing is wrong until somebody prices it up and sends it, which is
         * exactly when nobody is looking at the currency beside the total.
         */
        currency,
        pricesIncludeTax,
        subtotalCents: totals.subtotal,
        taxCents: totals.tax,
        totalCents: totals.total,
      })
      .returning();
    if (!q) throw new Error("quote insert returned no row");

    // Whatever they described becomes the first line, at zero, for pricing.
    const description = payload.message ?? payload.details ?? "Quote request";
    await tx.insert(schema.quoteLines).values({
      quoteId: q.id,
      description: description.slice(0, 500),
      quantity: 1,
      unitPriceCents: 0,
      taxRateBp: 0,
    });
    return q;
  });
  return quote.id;
}

/**
 * Telling the business somebody filled the form in.
 *
 * `notifyEmail` has been stored on a form since forms existed and read by
 * nothing, so the answer to "who gets told" was nobody. A contact form whose
 * submissions only appear if somebody thinks to look is a contact form that
 * loses enquiries, which is the one thing it exists not to do.
 *
 * After the record, and never in front of it: the submission and the activity
 * are already committed when this runs, so a mail server that is down or
 * misconfigured cannot lose an enquiry. It is logged and swallowed for the
 * same reason — the visitor has already been told it went through, and
 * failing their request now would be a lie in the other direction.
 */
/**
 * The files on a submission, as links somebody can actually open.
 *
 * Its own function so it can be tested: the mail adapter is chosen from the
 * environment at the moment of sending, so there is no seam to assert through,
 * and the thing worth asserting is this — that a notification about a CV
 * carries a way to reach the CV. It did not, for its first day.
 */
/**
 * Who a form's notification comes from, and who a reply reaches.
 *
 * It came from the instance's system sender, which on this business is
 * `billing@`. A job application arriving from the billing address is wrong in
 * a way anybody notices: the address on a message is a claim about what the
 * message is.
 *
 * **Not the address it is going to, though.** That was the first attempt and
 * it is a trap: a form notification is sent *to* the notify address, so using
 * it as the sender makes a message from an address to itself. A mailbox does
 * not mind. A Google Group treats mail appearing to come from the group as a
 * loop and drops it — silently, which is the failure mode we were already
 * chasing when this was written.
 *
 * So: `no-reply` on the domain the instance already sends as, carrying the
 * form's name. It reads as what it is, it is authenticated, and it cannot be
 * mistaken for the recipient talking to itself. The reply address is the
 * person who filled the form in, which is where a reply should have gone all
 * along.
 */
export function notificationSender(
  formName: string,
  systemSender: string | undefined,
): string | undefined {
  // The system sender may be "Name <addr@domain>"; the domain is what matters.
  const domain = systemSender?.split("@").pop()?.replace(/>.*$/, "").trim();
  if (!domain || !domain.includes(".")) return undefined;
  /*
   * Quoted, because an ordinary form name is not an ordinary display name.
   * Bare, "Quote: request" parsed as an address group called Quote and
   * "Contact (web)" lost its "(web)" as a comment. A quote or a backslash
   * would end the quoting, and an angle bracket confuses lesser parsers, so
   * those go, with the line breaks.
   */
  const name = formName
    .replace(/["\\<>\r\n]/g, "")
    .trim()
    .slice(0, 60);
  return name ? `"${name}" <no-reply@${domain}>` : `no-reply@${domain}`;
}

export function attachmentLinks(
  submissionId: string | undefined,
  attachments: (typeof schema.formSubmissions.$inferInsert)["attachments"],
): string[] {
  const base = configuredBaseUrl();
  // No address that works from an inbox means no link worth writing: a bare
  // path in an email is a line somebody tries to click and cannot.
  if (!base || !submissionId) return [];
  return (attachments ?? []).map(
    (file, at) =>
      `<p><a href="${base}/api/forms/submissions/${submissionId}/files/${at}">${html(file.name)}</a> (${Math.ceil(file.size / 1024)}KB)</p>`,
  );
}

async function tellSomebody(
  form: { name: string; notifyEmail: string | null },
  payload: Record<string, string>,
  submissionId: string | undefined,
  attachments: (typeof schema.formSubmissions.$inferInsert)["attachments"] = [],
): Promise<void> {
  if (!form.notifyEmail) return;

  /*
   * A link to the file, not just its name.
   *
   * The payload carries what the file was called, which tells the reader a CV
   * arrived and gives them no way to open it — so the notification about an
   * application was a notification you had to go and find the application
   * from. The link needs a session, which is correct: the file is somebody
   * else's document and reading it is a thing staff do signed in.
   *
   * Without SENTRELLO_BASE_URL there is no address that works from an inbox,
   * so the line is left out rather than written as a path nobody can click.
   */
  const files = attachmentLinks(submissionId, attachments);

  try {
    /*
     * A reply goes to whoever filled the form in.
     *
     * Without it, hitting reply on an application writes back to the address
     * that sent the notification — which is the business itself. Every reply
     * would go nowhere, and the person who applied would hear nothing.
     */
    /*
     * An address, or nothing. Not "contains an @".
     *
     * Whatever a visitor typed goes into a mail header, and a header value
     * with a line break in it ends that header and begins another — so
     * `me@example.com\r\nBcc: everyone@…` passed the old check. The sender
     * drops a header like that now, which is the guard that matters; this is
     * the other half of it, so a malformed address is refused here where it
     * can be seen rather than silently dropped two layers down.
     */
    const typed = (payload.email ?? "").trim();
    const replyTo = /^[^\s<>@,;:"\\]+@[^\s<>@,;:"\\]+\.[^\s<>@,;:"\\]+$/.test(
      typed,
    )
      ? typed
      : "";
    await emailAdapter().send({
      to: form.notifyEmail,
      from: notificationSender(form.name, systemFrom()),
      ...(replyTo ? { headers: { "Reply-To": replyTo } } : {}),
      subject: `${form.name}: a new enquiry`,
      // Everything here was typed by a stranger on the internet, so every
      // part of it is escaped before it becomes markup in somebody's inbox.
      html: [
        `<p>${html(form.name)} was filled in.</p>`,
        "<dl>",
        ...Object.entries(payload)
          .filter(([key]) => key !== HONEYPOT_FIELD)
          .map(
            ([key, value]) =>
              // A message typed over several lines keeps them.
              `<dt><strong>${html(key)}</strong></dt><dd>${html(value).replace(/\r?\n/g, "<br>")}</dd>`,
          ),
        "</dl>",
        ...files,
        submissionId ? `<p>Reference ${html(submissionId)}</p>` : "",
      ]
        .filter(Boolean)
        .join("\n"),
    });
  } catch (err) {
    console.error("[crm] telling somebody about a form submission failed", err);
  }
}

function summarise(payload: Record<string, string>): string {
  return Object.entries(payload)
    .filter(([k]) => k !== HONEYPOT_FIELD)
    .map(([k, v]) => `${k}: ${v}`)
    .join(" · ")
    .slice(0, 1000);
}

/**
 * The look, as the embed reads it: a few words of text or nothing. The column
 * is jsonb, so neither floor sees a list stored here, and a list of one or an
 * accent that is an object was saved as sent.
 */
function readStyle(value: unknown): Record<string, string | null> | null {
  if (value === null) return null;
  const plain =
    typeof value === "object" &&
    !Array.isArray(value) &&
    Object.values(value).every((v) => v === null || typeof v === "string");
  if (!plain) {
    throw new RequestFieldError(
      "style",
      "style is an accent, a radius and a font, each as text",
    );
  }
  return value as Record<string, string | null>;
}

/**
 * A form's questions: a list of objects, each with a name and a type as text.
 * The column is jsonb, so nothing below this stopped `"fields": "x"` being
 * saved, and every reader of a form takes its questions as that list.
 */
function readFields(value: unknown): FormFields {
  return asList(value, "fields").map((field, i) => {
    if (typeof field !== "object" || field === null || Array.isArray(field)) {
      throw new RequestFieldError(
        `fields[${i}]`,
        `fields[${i}] has to be a question with a name and a type`,
      );
    }
    const entry = field as Record<string, unknown>;
    // Known limit: only name and type are checked, the keys every reader uses;
    // check options and the rest if a reader ever trusts their shape.
    asText(entry.name, `fields[${i}].name`);
    asText(entry.type, `fields[${i}].type`);
    return entry as FormFields[number];
  });
}

/** The form's questions as the column holds them. */
type FormFields = NonNullable<(typeof schema.forms.$inferInsert)["fields"]>;

function defaultFields(kind: string) {
  const base = [
    { name: "name", label: "Name", type: "text", required: true },
    { name: "email", label: "Email", type: "email", required: true },
    { name: "phone", label: "Phone", type: "tel" },
  ];
  return kind === "quote"
    ? [
        ...base,
        {
          name: "message",
          label: "What do you need a quote for?",
          type: "textarea",
          required: true,
        },
      ]
    : [...base, { name: "message", label: "Message", type: "textarea" }];
}
