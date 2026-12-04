import {
  activeOrganizationId,
  requirePermission,
  requireSession,
} from "@sentrello/auth/hono";
import {
  and,
  asc,
  db,
  desc,
  eq,
  gte,
  inArray,
  isNotNull,
  isNull,
  lte,
  schema,
  sql,
} from "@sentrello/db";
import { redactPayloads } from "@sentrello/db/erasure";
import {
  countExpression,
  listParams,
  pageWindow,
} from "@sentrello/db/list-query";
import {
  RECORD_EVENT_PAYLOADS,
  onRecordChanged,
  recordChanged,
} from "@sentrello/db/record-events";
import { asText } from "@sentrello/db/text-columns";
import type {
  DataSubject,
  EraseOutcome,
  ModuleContext,
  PersonalRecord,
  RouteContext,
} from "@sentrello/module-sdk";
import {
  CONTACT_LINKS_RESTORE,
  type ContactLinksRestore,
  type ReleasedLinks,
  deletionsCanBeRestored,
  hasService,
  moduleService,
  removeAttachment,
} from "@sentrello/module-sdk";
import type { ProOnly } from "./helpers";
import { records } from "./trash-schema";

/**
 * Deleting, restoring and erasing, which are three things and not two.
 *
 * **Delete** is the everyday action, and it is a real delete: the row goes,
 * and with it every list, count, report, export, search result and timeline
 * that showed it, because there is nothing left for any of them to find. What
 * is kept is a copy, here, for thirty days — so the contact deleted at five on
 * a Friday comes back on Monday.
 *
 * **Erase** is the answer to somebody exercising their right to be forgotten,
 * and it is not a delete at all. It goes through the platform's own privacy
 * screen — one request, every module that holds anything — and it takes the
 * copy with it, at once, whether or not the thirty days have run. **Erasure
 * always beats restore.** A record erased during another record's window does
 * not come back, and this module is why: the copy it was going to come back
 * from is gone.
 *
 * The distinction is not decoration. A restore window is why soft delete
 * exists; it is also exactly what "we deleted your data" must not mean when a
 * person in the UK or the EU has asked. Making them different operations, with
 * different buttons, on different screens, is how the product can honour both
 * without either one quietly undoing the other.
 */

/** How long a deletion can be undone. */
const WINDOW_DAYS = 30;
const WINDOW_MS = WINDOW_DAYS * 24 * 60 * 60 * 1000;

/** At most this many deletions are lifted out of the feed in one pass. */
const BATCH = 500;

/**
 * One table, under one name, the way `workflow-steps` already does it: the CRM
 * tables differ in their columns and not in anything this file does to them,
 * and one pretend type beats four unions and a cast at every call.
 */
type CrmTable = typeof schema.contacts;
const as = (table: unknown) => table as CrmTable;

/** The table a row in `related` came out of, by the schema's own export name. */
const tableNamed = (name: string): CrmTable | undefined => {
  const table = (schema as unknown as Record<string, unknown>)[name];
  return table ? as(table) : undefined;
};

/**
 * What can be deleted and put back, by the name the change feed uses.
 *
 * One spelling per record, because the feed now has one: Core writes the word
 * down per resource rather than computing it, so the word an automation
 * subscribes to, the word a webhook goes out under and the word filed here are
 * the same word by construction. This file used to read two spellings of
 * "company" to cover a feed that announced the wrong one; keeping the second
 * now would only leave the next reader unable to tell which one is real.
 *
 * Nothing here lists what hangs off a record any more. Core's delete takes the
 * notes, calls, follow-ups and tag links in the same transaction as the record
 * and says what it took, on the event; a second list on this side had to agree
 * with that one and could only be checked by deleting the trail again — which,
 * once Core started taking it, found nothing and put contacts back bare.
 */
const KINDS: Record<string, CrmTable> = {
  contact: as(schema.contacts),
  company: as(schema.companies),
  deal: as(schema.deals),
  task: as(schema.tasks),
};

type Row = Record<string, unknown>;

/**
 * A stored row, ready to go back into its table.
 *
 * Timestamps come out of JSON as strings and Drizzle wants Dates; everything
 * else is already what it was. The column list is the table's own, so a column
 * added to a CRM table in Core needs nothing here.
 */
function forInsert(table: CrmTable, stored: Row): Row {
  const out: Row = {};
  for (const [key, column] of Object.entries(table) as [
    string,
    { dataType?: string },
  ][]) {
    if (!column?.dataType) continue;
    const value = stored[key];
    if (value === undefined) continue;
    out[key] =
      column.dataType === "date" && typeof value === "string"
        ? new Date(value)
        : value;
  }
  return out;
}

/**
 * Take a copy of everything deleted since the last look.
 *
 * Read from the change feed rather than from a listener, because Core says in
 * so many words that the listener is a nicety and the table is the promise: a
 * process that dies between the delete and the callback must cost a minute,
 * not the ability to undo. The feed row is written before anything is told, so
 * this finds the deletion either way.
 *
 * Idempotent on `eventId`, so the sweep, the nudge and two web processes all
 * offering the same deletion write it exactly once.
 */
export async function captureDeletions(orgId: string): Promise<number> {
  // And any merge taken before the rule below existed.
  await db.execute(
    sql`delete from ${records} where ${records.organizationId} = ${orgId} and ${records.entity} = 'contact' and ${records.restoredAt} is null and ${records.entityId} in (select merged_id from ${schema.contactMerges} where organization_id = ${orgId})`,
  );
  const since = new Date(Date.now() - WINDOW_MS);
  const events = await db
    .select()
    .from(schema.recordEvents)
    .where(
      and(
        eq(schema.recordEvents.organizationId, orgId),
        eq(schema.recordEvents.action, "deleted"),
        gte(schema.recordEvents.at, since),
        isNotNull(schema.recordEvents.before),
        inArray(schema.recordEvents.entity, Object.keys(KINDS)),
        sql`not exists (select 1 from trash.records r where r.event_id = ${schema.recordEvents.id})`,
        /*
         * Not a merge. A merge announces the folded-in contact as deleted, so
         * automations hear it is gone, and this took it for a delete: the
         * Trash offered it back as a second record claiming the kept one's
         * address, with nothing on it, because the merge had moved it all.
         * Undoing a merge is not putting a deleted record back.
         */
        sql`not exists (select 1 from ${schema.contactMerges} m where m.organization_id = ${orgId} and m.merged_id::text = ${schema.recordEvents.entityId})`,
      ),
    )
    .orderBy(asc(schema.recordEvents.at))
    .limit(BATCH);

  let taken = 0;
  for (const event of events) {
    const payload = event.before as Row | null;
    if (!KINDS[event.entity] || !payload) continue;

    const [claimed] = await db
      .insert(records)
      .values({
        organizationId: orgId,
        entity: event.entity,
        entityId: event.entityId,
        eventId: event.id,
        label: asText(payload.name, "name") || asText(payload.title, "title"),
        payload,
        /*
         * What went with it, taken from the event rather than looked up.
         *
         * Core's delete removes a record's notes, calls, follow-ups and tag
         * links inside its own transaction, and that transaction commits
         * before this feed row exists. There is no moment afterwards in which
         * the trail can be found, so this used to delete a second trail of its
         * own devising — and once Core started taking the first, found nothing
         * and put every contact back bare. The delete says what it took.
         */
        related: event.related ?? null,
        deletedAt: event.at,
        deletedBy: event.actorId,
        expiresAt: new Date(event.at.getTime() + WINDOW_MS),
      })
      .onConflictDoNothing({ target: records.eventId })
      .returning({ id: records.id });
    if (!claimed) continue;
    taken += 1;
  }
  return taken;
}

/**
 * The end of the window, and the end of the copy.
 *
 * Thirty days is a promise in two directions: that a mistake can be undone for
 * a month, and that it stops being recoverable afterwards. The second half is
 * the one nobody notices when it breaks, which is why what remains overdue is
 * counted and said out loud rather than left for a monitoring system nobody
 * has installed.
 */
export async function purgeExpired(): Promise<{
  purged: number;
  overdue: number;
}> {
  const now = new Date();
  const due = await db
    .select()
    .from(records)
    .where(and(isNotNull(records.payload), lte(records.expiresAt, now)))
    .limit(BATCH);

  for (const row of due) {
    await forget(row.id, row.organizationId, row.entityId, "window");
  }

  const [stuck] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(records)
    .where(and(isNotNull(records.payload), lte(records.expiresAt, now)));
  const overdue = stuck?.n ?? 0;
  if (overdue) {
    console.error(
      `[trash] ${overdue} deleted records are past their ${WINDOW_DAYS}-day purge date and are still here`,
    );
  }
  return { purged: due.length, overdue };
}

/**
 * Lose the copy, and the copies the change feed kept.
 *
 * The feed holds the whole record in `before`, and on an update it holds it
 * twice — so a purge that emptied this table and left the feed alone would
 * have moved the personal data rather than removed it. The event rows stay:
 * that something was created, changed and deleted, and by whom, is the audit
 * trail. What they carried is what goes.
 *
 * Which columns those are is the platform's list rather than one written here.
 * A delete now carries the record's notes and activities on the event as well,
 * and a purge that emptied two of three would have moved the personal data a
 * second time while reporting the thirty days honoured.
 */
const EMPTIED = Object.fromEntries(
  Object.entries(schema.recordEvents)
    .filter(([, column]) =>
      RECORD_EVENT_PAYLOADS.some((payload) => payload === column),
    )
    .map(([key]) => [key, null]),
) as Partial<typeof schema.recordEvents.$inferInsert>;

async function forget(
  id: string,
  orgId: string,
  entityId: string,
  why: "window" | "erasure",
): Promise<void> {
  /*
   * The files on the record's notes, read before the copy that names them is
   * emptied. A delete leaves them on the disk so a restore can bring the notes
   * back whole; once the copy is gone nothing can, and nothing else says whose
   * files they were. Left here they stayed under the data directory for good,
   * in every backup, after the screen said the record was purged.
   */
  const [held] = await db
    .select({ payload: records.payload, related: records.related })
    .from(records)
    .where(eq(records.id, id));
  // A contact's face or a company's logo, kept for the same reason.
  const pictured = (held?.payload ?? {}) as {
    avatarPath?: string | null;
    logoPath?: string | null;
  };
  const picture = pictured.avatarPath ?? pictured.logoPath;
  if (picture) await removeAttachment(picture, "crm-images");
  for (const note of (held?.related?.notes ?? []) as {
    attachments?: { path: string }[] | null;
  }[]) {
    for (const file of note.attachments ?? [])
      await removeAttachment(file.path);
  }

  await db
    .update(records)
    .set({
      payload: null,
      related: null,
      label: null,
      purgedAt: new Date(),
      purgedFor: why,
    })
    .where(eq(records.id, id));

  await db
    .update(schema.recordEvents)
    .set(EMPTIED)
    .where(
      and(
        eq(schema.recordEvents.organizationId, orgId),
        eq(schema.recordEvents.entityId, entityId),
      ),
    );
}

/** Which of the three things happened to a deletion, for the screen. */
function state(row: typeof records.$inferSelect): string {
  if (row.restoredAt) return "restored";
  if (row.purgedFor === "erasure") return "erased";
  if (row.purgedAt) return "purged";
  return "deleted";
}

export function registerTrash(ctx: ModuleContext, proOnly: ProOnly) {
  // A delete leaves the record's files for the purge below, which removes them
  // once the copy can no longer be restored.
  deletionsCanBeRestored();

  ctx.registerNav({
    id: "crm-trash",
    label: "Deleted records",
    icon: "trash",
    /*
     * With the records, at the end of them.
     *
     * It was filed under Settings, which is where it went when "last in the
     * module" was the only requirement — somebody comes here after something
     * has gone wrong rather than on the way through the work. But a deleted
     * contact is a contact, and the panel then ended "Settings" over
     * "Settings" and "Deleted records": the word twice, one indent apart,
     * over two pages that have nothing to do with each other.
     *
     * Under Records it is where a person looks for the thing they lost, and
     * the CRM's Settings heading goes back to holding settings — one page,
     * which the panel draws as a plain row rather than a heading repeating
     * itself.
     */
    order: 4.9,
    group: "Sales",
    parent: "crm",
    section: "Records",
    requires: { crm: ["delete"] },
  });

  /**
   * On the dashboard, because a purge that has stopped is invisible everywhere
   * else. A count, never a name: what was deleted is exactly the thing that
   * should not be on a screen anybody can see.
   */
  ctx.registerSummary({
    id: "crm-trash",
    label: "Deleted records",
    icon: "trash",
    opens: "crm-trash",
    requires: { crm: ["delete"] },
    load: async (organizationId) => {
      const rows = await db
        .select({ expiresAt: records.expiresAt })
        .from(records)
        .where(
          and(
            eq(records.organizationId, organizationId),
            isNotNull(records.payload),
          ),
        );
      const now = Date.now();
      const overdue = rows.filter((r) => r.expiresAt.getTime() <= now).length;
      return [
        {
          label: "Restorable",
          value: rows.length - overdue,
          kind: "count" as const,
        },
        {
          label: "Overdue for purge",
          value: overdue,
          kind: "count" as const,
          tone: overdue ? ("bad" as const) : ("plain" as const),
        },
      ];
    },
  });

  /**
   * What can still be brought back, and what became of everything else.
   *
   * The capture runs first so the screen is right the moment it opens rather
   * than a minute after the deletion, and because it is the durable path: a
   * restart between a delete and its copy is made up here.
   */
  ctx.app.get(
    "/api/crm/trash",
    requireSession(),
    requirePermission({ crm: ["delete"] }),
    proOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      await captureDeletions(orgId);

      /*
       * A page of the bin, and its counts from the whole of it.
       *
       * It used to read the newest two hundred and count the overdue ones
       * among them. An overdue copy is the oldest there is, so the warning that
       * the purge has stopped read nothing for any business that had deleted
       * two hundred things since, and a bulk delete of three hundred contacts
       * left a hundred nobody could find to restore. Unpaged, a caller still
       * gets the newest two hundred.
       */
      const window = pageWindow(listParams(c.req.query())) ?? {
        limit: 200,
        offset: 0,
      };
      const now = new Date();
      const [rows, [counted]] = await Promise.all([
        db
          .select()
          .from(records)
          .where(eq(records.organizationId, orgId))
          .orderBy(desc(records.deletedAt), desc(records.id))
          .limit(window.limit)
          .offset(window.offset),
        db
          .select({
            total: countExpression,
            overdue: sql<number>`(count(*) filter (where ${records.payload} is not null and ${records.restoredAt} is null and ${lte(records.expiresAt, now)}))::int`,
          })
          .from(records)
          .where(eq(records.organizationId, orgId)),
      ]);

      return c.json({
        windowDays: WINDOW_DAYS,
        deleted: rows.map((r) => ({
          id: r.id,
          entity: r.entity,
          entityId: r.entityId,
          label: r.label,
          state: state(r),
          deletedAt: r.deletedAt,
          deletedBy: r.deletedBy,
          expiresAt: r.expiresAt,
          restoredAt: r.restoredAt,
          restoredBy: r.restoredBy,
          purgedAt: r.purgedAt,
          purgedFor: r.purgedFor,
          canRestore:
            Boolean(r.payload) && r.expiresAt.getTime() > now.getTime(),
        })),
        /*
         * The broken promise, counted where somebody will see it. A copy still
         * here after thirty days means the purge is not running, and the
         * business has told people something that is no longer true.
         */
        overdue: counted?.overdue ?? 0,
        total: counted?.total ?? 0,
      });
    },
  );

  /**
   * Putting it back, with everything that went with it.
   *
   * Announced to the change feed as a creation, so automations, webhooks and
   * the history screen see the record return rather than having it reappear
   * behind their backs.
   */
  ctx.app.post(
    "/api/crm/trash/:id/restore",
    requireSession(),
    requirePermission({ crm: ["delete"] }),
    proOnly,
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const session = c.get("session");

      const [row] = await db
        .select()
        .from(records)
        .where(
          and(
            eq(records.id, c.req.param("id") ?? ""),
            // The organisation filter is the whole of this route's safety:
            // without it a deletion in one business could be restored into it
            // by another, from an id that is not hard to guess.
            eq(records.organizationId, orgId),
          ),
        )
        .limit(1);
      if (!row) return c.json({ error: "not found" }, 404);

      if (!row.payload) {
        return c.json(
          {
            error:
              row.purgedFor === "erasure"
                ? "this record was erased at the person's request and cannot be restored"
                : row.restoredAt
                  ? "this record has already been restored"
                  : `deleted records are kept for ${WINDOW_DAYS} days; this one has been purged`,
          },
          409,
        );
      }
      if (row.expiresAt.getTime() <= Date.now()) {
        return c.json(
          {
            error: `the ${WINDOW_DAYS} days are up; this record is being purged`,
          },
          409,
        );
      }

      const table = KINDS[row.entity];
      if (!table) return c.json({ error: "unknown kind of record" }, 409);

      try {
        await db.insert(table).values(forInsert(table, row.payload) as never);
      } catch {
        return c.json(
          { error: "something with that id exists again; nothing was changed" },
          409,
        );
      }

      for (const [name, rows] of Object.entries(row.related ?? {})) {
        const into = tableNamed(name);
        if (!into || !rows.length) continue;
        await db
          .insert(into)
          .values(rows.map((r) => forInsert(into, r)) as never[])
          .onConflictDoNothing();
      }

      /*
       * And the modules' rows. The delete cleared the link on a document or
       * a subscriber and removed an email filed against the contact, and
       * said which under `contactLinks`; the CRM knows how to put them back.
       */
      const released = row.related?.contactLinks as ReleasedLinks | undefined;
      if (released?.length && hasService(CONTACT_LINKS_RESTORE)) {
        await moduleService<ContactLinksRestore>(CONTACT_LINKS_RESTORE)(
          orgId,
          row.entityId,
          released,
        );
      }

      await db
        .update(records)
        .set({
          restoredAt: new Date(),
          restoredBy: session.user.id,
          payload: null,
          related: null,
        })
        .where(eq(records.id, row.id));

      await recordChanged({
        organizationId: orgId,
        entity: row.entity,
        entityId: row.entityId,
        action: "created",
        after: row.payload,
      });

      return c.json({ restored: row.entityId, entity: row.entity });
    },
  );

  /**
   * What a person would be told this module holds about them, and what an
   * erasure does to it.
   *
   * A deleted contact is still held — for thirty days, in a form that can be
   * put back — and a subject access request that did not say so would be a
   * false answer. So the copy is disclosed, with the date it goes.
   */
  ctx.registerPersonalData({
    id: "pro-crm-trash",
    label: "Deleted records waiting to be purged",
    retention: `A deleted record is kept for ${WINDOW_DAYS} days so a mistake can be undone, then purged. An erasure request purges it at once instead.`,

    export: async (orgId, subject) => {
      const rows = await matching(orgId, subject);
      return rows.map(
        (r): PersonalRecord => ({
          kind: `Deleted ${r.entity}`,
          reference: r.label ?? r.entityId,
          data: {
            deletedAt: r.deletedAt,
            purgedOn: r.expiresAt,
            record: r.payload,
          },
        }),
      );
    },

    erase: async (orgId, subject): Promise<EraseOutcome> => {
      const rows = await matching(orgId, subject);
      for (const row of rows) {
        await forget(
          row.id,
          orgId,
          row.entityId,
          // Named, and kept: "purged because the thirty days ran out" and
          // "purged because a person asked" are different facts about the
          // business, and only one of them is evidence it answered a request.
          "erasure",
        );
      }

      /*
       * The change feed's own copies, whether or not anything was in the bin.
       *
       * A contact erased while they still existed never passed through here,
       * and their name, address and telephone number are sitting in `before`
       * and `after` on every event the record ever raised. Matched on the
       * payload rather than on an id, because by the time this runs the
       * contact row it would have looked the id up from has already gone.
       *
       * Through the platform's one function, which is the whole reason it is
       * one function: this file used to compare `before->>'email'` itself, and
       * a second store forgetting somebody to a second standard while one
       * screen reports both as done is how a gap becomes a false statement.
       */
      const feed = await redactPayloads({
        table: schema.recordEvents,
        organizationId: orgId,
        subject,
        /*
         * The platform's list, never a literal one. A delete now carries the
         * record's notes and activities on the event as well — correspondence
         * about a person, and what was said to them — so naming two columns
         * here would leave the third full while the privacy screen reported
         * the erasure done.
         */
        payloads: [...RECORD_EVENT_PAYLOADS],
      });

      return {
        removed: [
          ...(rows.length
            ? [
                `${rows.length} deleted record${rows.length === 1 ? "" : "s"} that could have been restored`,
              ]
            : []),
          ...(feed ? [`${feed} change-log entries naming them`] : []),
        ],
        kept: rows.length
          ? [
              {
                what: "That a record was deleted, when, and by whom",
                why: "the audit trail of the erasure itself; it names the staff who acted, not the person",
              },
            ]
          : [],
      };
    },
  });

  /**
   * Every minute, alongside the automations sweep, for one reason each: the
   * copy has to appear promptly enough that a restore screen opened straight
   * after a delete is right, and the purge has to happen without anybody
   * asking.
   *
   * It re-reads a month of deletions every minute, which for a business that
   * deletes a handful of records a week is one index scan finding nothing. An
   * instance deleting thousands a day should be given a cursor — the same one
   * the outbound webhooks keep — rather than a longer interval, since the
   * interval is the promise about how soon a restore screen is right.
   */
  ctx.registerJob({
    name: "purge-deleted-crm",
    cron: "* * * * *",
    handler: async () => {
      if (!ctx.entitled({ tier: "pro" })) return { skipped: "not entitled" };
      const orgs = await db
        .selectDistinct({ organizationId: schema.recordEvents.organizationId })
        .from(schema.recordEvents)
        .where(
          and(
            eq(schema.recordEvents.action, "deleted"),
            gte(schema.recordEvents.at, new Date(Date.now() - WINDOW_MS)),
            isNotNull(schema.recordEvents.before),
          ),
        );
      let taken = 0;
      for (const { organizationId } of orgs) {
        taken += await captureDeletions(organizationId);
      }
      return { taken, ...(await purgeExpired()) };
    },
  });

  /*
   * The nudge, so a delete is restorable by the time the screen redraws. The
   * sweep above is the promise; nothing here may be depended on, which is why
   * a failure is swallowed and nothing waits for it.
   */
  onRecordChanged((event) => {
    if (event.action !== "deleted" || !KINDS[event.entity]) return;
    void captureDeletions(event.organizationId).catch(() => {});
  });
}

/** Deletions in this organisation whose copy is of the person asking. */
async function matching(orgId: string, subject: DataSubject) {
  const tests = [
    subject.id ? sql`${records.payload}->>'id' = ${subject.id}` : null,
    subject.email
      ? sql`(lower(${records.payload}->>'email') = lower(${subject.email})
             or exists (select 1 from jsonb_array_elements(coalesce(${records.payload}->'emails', '[]'::jsonb)) e
                        where lower(e->>'value') = lower(${subject.email})))`
      : null,
    subject.phone ? sql`${records.payload}->>'phone' = ${subject.phone}` : null,
  ].filter((test) => test !== null);
  if (!tests.length) return [];

  return db
    .select()
    .from(records)
    .where(
      and(
        eq(records.organizationId, orgId),
        isNotNull(records.payload),
        isNull(records.restoredAt),
        sql`(${sql.join(tests, sql` or `)})`,
      ),
    );
}
