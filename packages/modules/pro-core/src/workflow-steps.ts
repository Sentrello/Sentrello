import { createHash } from "node:crypto";
import { and, asc, db, eq, gt, schema, sql } from "@sentrello/db";
import { dayIn } from "@sentrello/db/day";
import { organizationMember } from "@sentrello/db/membership";
import { ownedIdOrNothing } from "@sentrello/db/owned";
import { recordChanged } from "@sentrello/db/record-events";
import { knownTimezone } from "@sentrello/db/timezone";
import { contactUnsubscribeUrl } from "@sentrello/db/unsubscribe";
import { emailAdapter, mailConfigured } from "@sentrello/email";
import { escapeHtml } from "@sentrello/email/templates";
import { moneyLocale } from "@sentrello/module-sdk/money-locale";
import { callOut } from "./workflow-http";
import { daysLater } from "./workflow-schedule";
import {
  fillAll,
  type RunContext,
  withoutCredentials,
} from "./workflow-template";
import type { Condition } from "./workflow-triggers";
import { holds } from "./workflow-triggers";

/**
 * The things an automation can actually do.
 *
 * Each one is small, says plainly what it did, and refuses rather than guesses.
 * A step that half-worked is worse than one that stopped: the business believes
 * the automation ran, and the run log is the only place that disagrees.
 *
 * **What is deliberately not here.** No step that runs code. Other automation
 * tools have one, sandboxed, and inside somebody's self-hosted instance that is a security
 * surface bought for a CRM feature. Calling out over HTTP covers the real need —
 * tell your own thing — without putting a language in a text box.
 */

/**
 * What a step did, and what should happen next.
 *
 * The distinction that matters is between **stopped** and **skipped**, and it
 * was one word doing both jobs until branching needed them apart.
 *
 * `stopped` is the run deciding not to go on: a filter that did not pass, a
 * contact who has not agreed to be emailed. Carrying on past one of those would
 * do the rest of the automation to somebody it had just decided not to do the
 * first part to.
 *
 * `skipped` is one step that did not apply to this record while the rest still
 * does — "congratulate them, but only if they won". The run carries on.
 */
export type StepResult =
  | { status: "done"; output: Record<string, unknown> }
  | { status: "stopped"; detail: string }
  | { status: "skipped"; detail: string }
  /**
   * `retry` marks a failure that may not happen next time: another server
   * that was down, slow or busy. The run tries the step again twice before it
   * gives up; a failure without it is the same answer however often it is
   * asked, so it fails at once.
   */
  | { status: "failed"; detail: string; retry?: true }
  /**
   * A wait: the run pauses here and is picked up again when it is due.
   *
   * `rerun` is for a step that pauses on a question rather than a clock: an
   * approval resumes onto *itself*, re-reads what it knows, and only then
   * decides. A plain wait must never set it — a wait that resumed onto
   * itself would wait for ever, one minute at a time.
   */
  | { status: "waiting"; until: Date; rerun?: boolean };

export interface StepEnvironment {
  organizationId: string;
  /** The run, so anything it writes can be told apart from a person's work. */
  runId: string;
  context: RunContext;
}

/**
 * The tables an automation may address, by the word somebody would say.
 *
 * **All four are CRM records, and the published page depends on that.** It tells
 * a reader that an automation "acts as the person who published it… so writing a
 * rule is not a way around your own permissions", and publishing needs `manage`
 * on the CRM. Nothing checks a permission while a step runs: the claim holds
 * because everything reachable from here is inside what that permission already
 * grants.
 *
 * So adding a fifth word to this map is a change to a security promise, not a
 * convenience. An `invoice` here would let somebody with `crm:manage` edit the
 * books through a rule, and the page would be wrong without a line of it
 * changing. `workflow-steps-stay-in-the-crm.test.ts` fails on a new one.
 */
const ENTITIES: Record<string, typeof schema.contacts | typeof schema.deals> = {
  contact: schema.contacts,
  deal: schema.deals,
  company: schema.companies as unknown as typeof schema.contacts,
  task: schema.tasks as unknown as typeof schema.contacts,
};

export function entityTable(name: string) {
  return (Object.hasOwn(ENTITIES, name) ? ENTITIES[name] : undefined) ?? null;
}

/**
 * The records a for-each or a scheduled automation is about: up to `limit`,
 * and one more, so the caller knows to say it was trimmed.
 *
 * Filtered here rather than in SQL: the conditions are the trigger's, in
 * JavaScript, and a second implementation in SQL would be a rule that behaved
 * differently depending on where it ran. Read a thousand at a time in id
 * order until enough have matched. Both callers used to read the first five
 * thousand rows, in no order, and filter those, so the five thousand and first
 * contact was beyond every rule, and which contact that was depended on where
 * the database happened to keep it.
 */
export async function matchingRecords(
  organizationId: string,
  entity: string,
  when: Condition[],
  limit: number,
): Promise<Record<string, unknown>[]> {
  const table = entityTable(entity);
  if (!table) return [];
  const found: Record<string, unknown>[] = [];
  let after: string | null = null;
  for (;;) {
    const rows: (typeof table.$inferSelect)[] = await db
      .select()
      .from(table)
      .where(
        and(
          eq(table.organizationId, organizationId),
          after ? gt(table.id, after) : undefined,
        ),
      )
      .orderBy(asc(table.id))
      .limit(1000);
    for (const row of rows) {
      const record = withoutCredentials(row as Record<string, unknown>);
      const passes = when.every((condition) =>
        holds(condition, {
          entity,
          action: "updated",
          changed: [],
          before: null,
          after: record,
        }),
      );
      if (passes) found.push(record);
      if (found.length > limit) return found;
    }
    const last = rows.at(-1);
    if (!last || rows.length < 1000) return found;
    after = last.id;
  }
}

/**
 * Stop unless this holds.
 *
 * The difference between a filter and a condition on the trigger is *when*: a
 * trigger condition is about the change, a filter is about anything an earlier
 * step found out. "Only if the contact we just looked up has an email."
 */
async function filterStep(
  settings: { when?: Condition[] },
  env: StepEnvironment,
): Promise<StepResult> {
  const record = (env.context.record ?? {}) as Record<string, unknown>;
  const passes = (settings.when ?? []).every((condition) =>
    holds(condition, {
      entity: "",
      action: "updated",
      changed: [],
      before: (env.context.before ?? null) as Record<string, unknown> | null,
      after: record,
    }),
  );
  return passes
    ? { status: "done", output: { passed: true } }
    : { status: "stopped", detail: "the filter did not pass" };
}

/**
 * Wait, and survive being restarted.
 *
 * State rather than a timer: an automation that waits three days has to live
 * through a deploy, a reboot and a power cut, and a `setTimeout` lives through
 * none of them.
 */
async function waitStep(
  settings: { days?: number; hours?: number; minutes?: number },
  _env: StepEnvironment,
  now: Date,
  zone: string | null,
): Promise<StepResult> {
  const days = Number(settings.days ?? 0) || 0;
  const elapsed =
    (Number(settings.hours ?? 0) || 0) * 3_600_000 +
    (Number(settings.minutes ?? 0) || 0) * 60_000;
  const ms = days * 86_400_000 + elapsed;
  if (ms <= 0) return { status: "done", output: { waited: 0 } };
  /*
   * A wait past the year 9999 is a typo, and it has to fail here. A billion
   * days is not a date at all, and five million is one the database will not
   * take in the form it is sent; either way the run threw on writing its wake
   * time, outside the step's own catch, and was left running for ever.
   * Written as "not at most" so that an invalid date, whose year is NaN, fails
   * too.
   */
  if (!(new Date(now.getTime() + ms).getUTCFullYear() <= 9999)) {
    return {
      status: "failed",
      detail: "that wait is longer than a calendar holds",
    };
  }
  // Days on the business's calendar, hours and minutes on the stopwatch: a
  // day's wait from nine is nine tomorrow, whatever the clocks did overnight.
  const until = new Date(daysLater(now, days, zone).getTime() + elapsed);
  return { status: "waiting", until };
}

/**
 * The contact a record is about, by the word the CRM files that record under.
 *
 * "Leave it blank and it goes to the record's contact" is what the editor
 * promises, and `record.contactId` on its own keeps that promise for a task
 * and breaks it for the two records this feature is mostly about. A contact
 * *is* the contact — its id is `id`, and there is no `contactId` on it. A deal
 * names everybody on it in `contactIds` and has no `contactId` either. So the
 * first two automations anybody writes — when a contact is added, when a deal
 * is won — found nobody to write to, and the run failed outright saying there
 * was nobody to send it to.
 *
 * The first of a deal's contacts rather than all of them: a step sends one
 * message and the editor offers one address. A rule that means all three says
 * so with a for-each.
 */
function contactOn(
  record: Record<string, unknown>,
  entity: string | undefined,
): string | null {
  if (entity === "contact" && typeof record.id === "string") return record.id;
  if (typeof record.contactId === "string" && record.contactId) {
    return record.contactId;
  }
  const many = record.contactIds;
  const first = Array.isArray(many)
    ? many.find((id) => typeof id === "string" && id)
    : null;
  return typeof first === "string" ? first : null;
}

/** Put a follow-up on somebody's list. */
async function createTaskStep(
  settings: { title?: string; dueInDays?: number; assignTo?: string },
  env: StepEnvironment,
  now: Date,
  zone: string | null,
): Promise<StepResult> {
  const title = String(settings.title ?? "").trim();
  if (!title) return { status: "failed", detail: "a task needs a title" };

  const record = (env.context.record ?? {}) as Record<string, unknown>;
  const entity = env.context.entity;
  const days = Number(settings.dueInDays ?? 0) || 0;

  /*
   * Somebody who works here, or the step fails. `assignTo` can be filled from
   * a webhook's payload, and an id from outside put this business's task on
   * the list of a person in another one.
   */
  let assigneeId = env.context.actor?.id ?? null;
  if (
    settings.assignTo !== undefined &&
    settings.assignTo !== null &&
    settings.assignTo !== ""
  ) {
    assigneeId = await organizationMember(
      env.organizationId,
      settings.assignTo,
    );
    if (!assigneeId) {
      return { status: "failed", detail: "nobody by that id works here" };
    }
  }

  const [task] = await db
    .insert(schema.tasks)
    .values({
      organizationId: env.organizationId,
      title,
      /*
       * A due date names a day: the business's today plus that many, at noon
       * UTC as the task form writes it. This was `now` plus that many lots of
       * 24 hours, and the task list reads the UTC day of whatever is stored —
       * so a rule that fired at eight in the evening in New York filed a task
       * "due tomorrow" for the day after.
       */
      dueAt:
        days > 0
          ? new Date(
              dayIn(now, zone).getTime() +
                Math.trunc(days) * 86_400_000 +
                43_200_000,
            )
          : null,
      /*
       * Filed against whatever the automation was about — in the column that
       * record's id actually belongs in. This once wrote `record.id` into
       * `dealId` unconditionally, so a contact automation's task pointed at a
       * "deal" that was really a contact id: a deal that does not exist, or
       * worse, somebody else's that happens to share the id. A task nobody
       * can find from the record is a task nobody does.
       */
      contactId: contactOn(record, entity),
      dealId:
        entity === "deal" && typeof record.id === "string" ? record.id : null,
      assigneeId,
    })
    .returning();
  if (!task) return { status: "failed", detail: "the task was not written" };
  return { status: "done", output: { id: task.id, title: task.title } };
}

/**
 * What a step may point a record at: this business's own, and nothing else.
 *
 * `set` can be templated from an inbound webhook, so every id in it is a
 * stranger's claim. One naming another business's contact, company or person
 * is refused exactly as one naming nobody, and an id column this map does not
 * know is refused rather than written unchecked. The picture paths and the
 * portal credentials are never a step's to write: a path is read back off the
 * disk, and a credential is minted, not chosen.
 */
const REFERENCES: Record<string, typeof schema.contacts | "member"> = {
  contactId: schema.contacts,
  contactIds: schema.contacts,
  companyId: schema.companies as unknown as typeof schema.contacts,
  dealId: schema.deals as unknown as typeof schema.contacts,
  ownerId: "member",
  assigneeId: "member",
};
const NEVER = new Set([
  "avatarPath",
  "logoPath",
  "portalToken",
  "portalTokenHash",
  "portalUserId",
  "createdAt",
]);

async function foreignReference(
  values: Record<string, unknown>,
  organizationId: string,
): Promise<string | null> {
  for (const [field, value] of Object.entries(values)) {
    if (NEVER.has(field)) return `${field} cannot be set by an automation`;
    if (!/(Id|Ids)$/.test(field) || value === null || value === "") continue;
    const target = REFERENCES[field];
    if (!target) return `${field} cannot be set by an automation`;
    const ids = field.endsWith("Ids")
      ? Array.isArray(value)
        ? value
        : [value]
      : [value];
    for (const id of ids) {
      const ours =
        target === "member"
          ? await organizationMember(organizationId, id)
          : await ownedIdOrNothing(target, organizationId, id, field).catch(
              () => null,
            );
      if (!ours) return `${field} does not name anything in this business.`;
    }
  }
  return null;
}

/**
 * Change a field on the record the automation is about.
 *
 * The change is announced as the automation's work, which is what stops two
 * rules that watch each other running until the database fills.
 */
async function updateRecordStep(
  settings: { entity?: string; id?: string; set?: Record<string, unknown> },
  env: StepEnvironment,
): Promise<StepResult> {
  const record = (env.context.record ?? {}) as Record<string, unknown>;
  const entity = String(settings.entity ?? "");
  const table = entityTable(entity);
  if (!table) return { status: "failed", detail: `${entity} cannot be edited` };

  const id = String(settings.id ?? record.id ?? "");
  if (!id) return { status: "failed", detail: "nothing to edit" };

  /*
   * The caller's fields, minus the ones that say whose row this is.
   *
   * `organizationId` written from a step would move the record into another
   * business — past every read filter that trusts that column — and `id`
   * would turn the edit into a different row. The crud PATCH discards both
   * before writing; a step gets no more say than a screen does.
   */
  const {
    organizationId: _organizationId,
    id: _id,
    ...values
  } = settings.set ?? {};
  if (Object.keys(values).length === 0) {
    return { status: "skipped", detail: "nothing to change" };
  }
  const refused = await foreignReference(values, env.organizationId);
  if (refused) return { status: "failed", detail: refused };

  const [before] = await db
    .select()
    .from(table)
    .where(and(eq(table.id, id), eq(table.organizationId, env.organizationId)))
    .limit(1);
  if (!before) return { status: "failed", detail: "that record is gone" };

  const [after] = await db
    .update(table)
    .set(values)
    .where(and(eq(table.id, id), eq(table.organizationId, env.organizationId)))
    .returning();
  if (!after) return { status: "failed", detail: "that record is gone" };

  await recordChanged({
    organizationId: env.organizationId,
    entity,
    entityId: id,
    action: "updated",
    before: before as Record<string, unknown>,
    after: after as Record<string, unknown>,
    causedByRunId: env.runId,
  });

  return { status: "done", output: { id, changed: Object.keys(values) } };
}

/**
 * Send an email, to staff or to a customer.
 *
 * **A customer is asked differently from a colleague.** Sending marketing to
 * somebody who has not agreed to it is unlawful in every market this product is
 * sold in, and the business running the instance carries that, not us. So a
 * message to a contact is checked against the consent this platform already
 * records — the newsletter module writes it, the contact screen shows it — and
 * refused with a reason rather than sent hopefully.
 *
 * `purpose: "service"` is the exception, and a real one: "your invoice is
 * attached" and "your order has shipped" are not marketing and do not need
 * consent. It has to be said explicitly, so nobody reaches it by accident.
 */
async function sendEmailStep(
  settings: {
    to?: string;
    contactId?: string;
    subject?: string;
    body?: string;
    purpose?: "marketing" | "service";
  },
  env: StepEnvironment,
): Promise<StepResult> {
  const subject = String(settings.subject ?? "").trim();
  const body = String(settings.body ?? "").trim();
  if (!subject) return { status: "failed", detail: "an email needs a subject" };

  const record = (env.context.record ?? {}) as Record<string, unknown>;
  const purpose = settings.purpose ?? "marketing";

  let to = String(settings.to ?? "").trim();
  // Who the unsubscribe link in a marketing message names.
  let recipientId: string | null = null;
  const contactId = String(
    settings.contactId ?? contactOn(record, env.context.entity) ?? "",
  );

  if (!to && contactId) {
    const [contact] = await db
      .select()
      .from(schema.contacts)
      .where(
        and(
          eq(schema.contacts.id, contactId),
          eq(schema.contacts.organizationId, env.organizationId),
        ),
      )
      .limit(1);
    if (!contact?.email) {
      return { status: "stopped", detail: "that contact has no address" };
    }
    if (purpose === "marketing" && !contact.hasNewsletter) {
      /*
       * Skipped rather than failed, and this is the important distinction.
       *
       * A failure says the automation is broken and asks somebody to fix it.
       * This one worked exactly as it should: the person has not agreed to be
       * marketed to, so the automation did the right thing by not writing to
       * them, and the run log says so in those words.
       */
      return {
        status: "stopped",
        detail: "that contact has not agreed to marketing email",
      };
    }
    to = contact.email;
    recipientId = contact.id;
  }

  if (!to) return { status: "failed", detail: "nobody to send it to" };

  /*
   * The consent rule applies to a typed address too.
   *
   * It was inside the branch above, which only runs when the step has no
   * address of its own — so "Marketing only reaches people who have agreed to
   * it", which is what the hint under that control says and what the manual
   * promises, was true of the look-up-the-contact path and of nothing else.
   * Typing an address in, or interpolating one, sent marketing with no check at
   * all.
   *
   * So the address is looked up among this organisation's own contacts and the
   * same rule is applied. No contact at that address means no record of consent
   * anywhere, which for marketing is the answer rather than an absence: a
   * business sending to a list it keeps elsewhere is sending marketing this
   * instance cannot account for. Stopped rather than failed, with the sentence
   * naming the control to change — nothing is broken, the automation did the
   * right thing.
   */
  if (purpose === "marketing") {
    /*
     * Every record at the address, not the first one found.
     *
     * Two contacts can share an address until somebody merges them, and an
     * unsubscribe takes the tick off the one whose link was pressed. Reading
     * one row at random, or only the contact the step names, went on marketing
     * to a person who had said no on the other record. Consent is the
     * address's: one withdrawal anywhere stops it.
     */
    const [consenting] = await db
      .select({
        id: sql<string>`min(${schema.contacts.id}::text)`,
        hasNewsletter: sql<boolean>`bool_and(${schema.contacts.hasNewsletter})`,
      })
      .from(schema.contacts)
      .where(
        and(
          eq(schema.contacts.organizationId, env.organizationId),
          sql`lower(${schema.contacts.email}) = lower(${to})`,
        ),
      )
      .having(sql`count(*) > 0`);
    if (!consenting) {
      return {
        status: "stopped",
        detail: `nobody here is recorded at ${to}, so there is no agreement to market to it — set "What kind of message" to about something they bought, or add the contact`,
      };
    }
    if (!consenting.hasNewsletter) {
      return {
        status: "stopped",
        detail: "that contact has not agreed to marketing email",
      };
    }
    recipientId ??= consenting.id;
  }
  if (!mailConfigured()) {
    return { status: "failed", detail: "no email is set up on this instance" };
  }

  /*
   * Marketing carries a way out, or it does not go.
   *
   * A link in the body for the person, and List-Unsubscribe with the one-click
   * POST for their mail client — CAN-SPAM and PECR ask for the first, Gmail and
   * Yahoo refuse bulk mail without the second. An instance with no address of
   * its own (or no secret) cannot make a link that works, and marketing with
   * no way out is worse than none, so the step fails and says what to set.
   */
  let unsubscribeUrl: string | null = null;
  if (purpose === "marketing") {
    unsubscribeUrl = recipientId
      ? contactUnsubscribeUrl(env.organizationId, recipientId)
      : null;
    if (!unsubscribeUrl) {
      return {
        status: "failed",
        detail:
          "this instance has no address set (SENTRELLO_BASE_URL), so marketing email could not carry an unsubscribe link",
      };
    }
  }

  /*
   * As plain text inside minimal markup, rather than as a body somebody can
   * write HTML into.
   *
   * An automation's message is typed into a box by a person, and letting that
   * reach a mail client as markup is letting whoever can edit an automation
   * write HTML into other people's inboxes. Escaped, and the line breaks they
   * typed are kept, which is the only formatting anybody expects from a box.
   */
  const html = `<p>${escapeHtml(body).replace(/\n/g, "<br>")}</p>`;
  await emailAdapter().send(
    unsubscribeUrl
      ? {
          to,
          subject,
          html: `${html}<p style="color:#666;font-size:12px"><a href="${escapeHtml(unsubscribeUrl)}">Unsubscribe</a> from marketing email</p>`,
          headers: {
            "List-Unsubscribe": `<${unsubscribeUrl}>`,
            "List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
          },
        }
      : { to, subject, html },
  );
  return { status: "done", output: { to, subject } };
}

/**
 * Take one road or the other.
 *
 * The step itself only answers which; the steps on each path are laid out
 * flat behind it by the engine, each carrying a guard naming the path it
 * belongs to. That is what lets a wait — or another approval — live inside a
 * branch: the run's one resume pointer still walks one flat list.
 */
async function branchStep(
  settings: { when?: Condition[] },
  env: StepEnvironment,
): Promise<StepResult> {
  const record = (env.context.record ?? {}) as Record<string, unknown>;
  const passes = (settings.when ?? []).every((condition) =>
    holds(condition, {
      entity: "",
      action: "updated",
      changed: [],
      before: (env.context.before ?? null) as Record<string, unknown> | null,
      after: record,
    }),
  );
  return {
    status: "done",
    output: { took: passes ? "holds" : "otherwise" },
  };
}

/**
 * Ask a person, and wait for their answer.
 *
 * Two product decisions live here, deliberately:
 *
 * **Who may answer:** anyone with `crm: manage` in the organization — the
 * same permission that publishes an automation or runs one by hand. Judging
 * a run is the same kind of trust as writing one, and a separate notion of
 * "approver" would be a second permission system for the Users module to
 * not know about.
 *
 * **What silence means:** no. When the days run out (a week unless the step
 * says otherwise) the run takes the rejected path and the log says nobody
 * answered. An automation must never act as though a person said yes when
 * nobody said anything, and a run waiting for ever is a queue nobody is
 * watching.
 */
async function approvalStep(
  name: string,
  settings: { title?: string; days?: number },
  env: StepEnvironment,
  now: Date,
  zone: string | null,
): Promise<StepResult> {
  if (!env.context.approvals) env.context.approvals = {};
  const approvals = env.context.approvals;
  const asked = approvals[name];

  if (!asked) {
    const days = Number(settings.days ?? 0) || 7;
    const expiresAt = daysLater(now, days, zone);
    approvals[name] = {
      title: String(settings.title ?? "").trim() || name,
      askedAt: now.toISOString(),
      expiresAt: expiresAt.toISOString(),
    };
    // The clock only matters if nobody answers: the sweep leaves this run
    // alone until the deadline, and an answer resumes it straight away.
    return { status: "waiting", until: expiresAt, rerun: true };
  }

  if (asked.decision) {
    return {
      status: "done",
      output: {
        took: asked.decision,
        by: asked.decidedBy ?? null,
        ...(asked.expired ? { expired: true } : {}),
      },
    };
  }

  if (now.getTime() >= new Date(asked.expiresAt).getTime()) {
    asked.decision = "rejected";
    asked.expired = true;
    return {
      status: "done",
      output: { took: "rejected", expired: true },
    };
  }

  return { status: "waiting", until: new Date(asked.expiresAt), rerun: true };
}

/**
 * How many records one for-each will act on, and the same number the
 * schedule holds itself to. Trimmed out loud rather than quietly: a business
 * that means to touch four hundred records should know it touched two
 * hundred.
 */
export const MAX_ITEMS = 200;

/**
 * Do these steps once for each matching record.
 *
 * The children run inline, one item at a time, with the item as their
 * record. Control flow stays outside: a wait, an approval, a branch or
 * another for-each inside the loop would need the run's one resume pointer
 * to remember a place inside a place, so they are refused by name rather
 * than half-supported.
 *
 * A child that stops or skips ends that *item* and the loop moves on — one
 * contact with no address must not cost the other hundred and ninety-nine
 * their chase. A child that fails ends the run, because a half-done loop the
 * business believes ran is worse than one that stopped and said so.
 */
async function forEachStep(
  step: {
    settings?: Record<string, unknown>;
    steps?: Record<string, unknown>[];
  },
  settings: { entity?: string; when?: Condition[] },
  env: StepEnvironment,
  now: Date,
): Promise<StepResult> {
  const entity = String(settings.entity ?? "");
  const table = entityTable(entity);
  if (!table) {
    return { status: "failed", detail: `${entity} cannot be looped over` };
  }

  const children = Array.isArray(step.steps) ? step.steps : [];
  if (children.length === 0) {
    return { status: "skipped", detail: "nothing to do per record" };
  }
  for (const child of children) {
    const kind = String((child as { kind?: string }).kind ?? "");
    if (["wait", "approval", "branch", "for-each"].includes(kind)) {
      return {
        status: "failed",
        detail: `a ${kind} step cannot live inside a for-each`,
      };
    }
  }

  // Read once, before anything is done: a child that creates records must
  // not feed the loop that is creating them.
  const matching = await matchingRecords(
    env.organizationId,
    entity,
    settings.when ?? [],
    MAX_ITEMS,
  );
  const items = matching.slice(0, MAX_ITEMS);

  const log: Record<string, unknown>[] = [];
  for (const item of items) {
    const itemContext = {
      ...env.context,
      record: item,
      before: null,
      entity,
      steps: { ...env.context.steps },
    };
    const itemLog: Record<string, unknown>[] = [];
    for (const child of children) {
      const childName = String(
        (child as { name?: string; kind?: string }).name ??
          (child as { kind?: string }).kind ??
          "step",
      );
      const result = await runStep(
        child,
        {
          organizationId: env.organizationId,
          runId: env.runId,
          context: itemContext,
        },
        now,
      );
      itemLog.push({
        name: childName,
        status: result.status,
        ...("detail" in result ? { detail: result.detail } : {}),
      });
      if (result.status === "failed") {
        return {
          status: "failed",
          detail: `on ${String(item.name ?? item.title ?? item.id)}: ${result.detail}`,
        };
      }
      if (result.status === "waiting") {
        // Refused by kind above; this catches a future step that pauses.
        return {
          status: "failed",
          detail: "a step that pauses cannot live inside a for-each",
        };
      }
      if (result.status === "stopped" || result.status === "skipped") break;
      itemContext.steps[childName] = result.output;
    }
    if (log.length < 50) {
      log.push({
        record: String(item.name ?? item.title ?? item.id ?? "?"),
        steps: itemLog,
      });
    }
  }

  return {
    status: "done",
    output: {
      items: items.length,
      ...(matching.length > items.length ? { trimmed: true } : {}),
      log,
    },
  };
}

/** Every step this instance knows how to run. */
/**
 * Every step this release knows how to run.
 *
 * Exported so the check that happens when somebody turns an automation on
 * reads the same list the dispatcher below switches on. Two lists would
 * drift, and the way they would drift is a step that publishes and then
 * fails on its first run.
 */
export const KNOWN_STEP_KINDS = [
  "filter",
  "wait",
  "create-task",
  "update-record",
  "send-email",
  "branch",
  "approval",
  "for-each",
  "call-out",
] as const;

export async function runStep(
  step: {
    kind?: string;
    name?: string;
    settings?: Record<string, unknown>;
    /**
     * This step, but only for some records.
     *
     * The cheap half of branching, and the half a business actually reaches
     * for: "when a deal changes stage — congratulate them if they won, ask what
     * happened if they lost" is one rule, read as a sentence, with a condition
     * on each of two steps.
     *
     * Different from a filter, which stops everything after it. This skips one
     * step and carries on, because the next step is for the records this one
     * was not for.
     */
    onlyIf?: Condition[];
  },
  env: StepEnvironment,
  now = new Date(),
): Promise<StepResult> {
  /*
   * The engine lays a branch's paths out flat behind it, each step carrying
   * a guard naming the branch and the path it belongs to. A step on the
   * path this run did not take is skipped, in the log, the same way a step
   * whose `onlyIf` did not hold is — visible, never missing.
   */
  const guards =
    (step as { guards?: { of: string; path: string }[] }).guards ?? [];
  for (const guard of guards) {
    const took = (env.context.steps[guard.of] as { took?: string } | undefined)
      ?.took;
    if (took !== guard.path) {
      return { status: "skipped", detail: "on a path this run did not take" };
    }
  }

  const record = (env.context.record ?? {}) as Record<string, unknown>;
  const applies = (step.onlyIf ?? []).every((condition) =>
    holds(condition, {
      entity: "",
      action: "updated",
      changed: [],
      before: (env.context.before ?? null) as Record<string, unknown> | null,
      after: record,
    }),
  );
  if (!applies) {
    return { status: "skipped", detail: "not for this one" };
  }

  // Every string in the settings is filled from the record before the step
  // sees them, so no step has to remember to do it.
  const [org] = await db
    .select({
      countryCode: schema.organizations.countryCode,
      timezone: schema.organizations.timezone,
    })
    .from(schema.organizations)
    .where(eq(schema.organizations.id, env.organizationId))
    .limit(1);
  // The same reading as `timezoneFor`: a name the runtime cannot resolve is UTC.
  const zone =
    org?.timezone && knownTimezone(org.timezone) ? org.timezone : null;
  const settings = fillAll(
    step.settings ?? {},
    env.context,
    moneyLocale(org?.countryCode),
  );

  switch (step.kind) {
    case "filter":
      return filterStep(settings, env);
    case "wait":
      return waitStep(settings, env, now, zone);
    case "create-task":
      return createTaskStep(settings, env, now, zone);
    case "update-record":
      return updateRecordStep(settings, env);
    case "send-email":
      return sendEmailStep(settings, env);
    case "branch":
      return branchStep(settings, env);
    case "approval":
      return approvalStep(step.name ?? step.kind, settings, env, now, zone);
    case "for-each":
      return forEachStep(step, settings, env, now);
    case "call-out":
      /*
       * The only step that leaves the building, and the only one whose
       * destination is checked before anything is sent. See workflow-http.ts:
       * a server that will call any address somebody types is a server that
       * will read its own network out loud for them.
       */
      return callOut({
        ...settings,
        headers: {
          /*
           * The same on every try of this call and different for anything
           * else. A call that timed out may have arrived, and a retry would
           * then deliver it twice; a receiver that keeps this header can
           * tell. Taken from the run, the step, the record and what is sent,
           * so each record of a for-each has its own. Their own header of
           * the same name wins.
           */
          "Idempotency-Key": createHash("sha256")
            .update(
              JSON.stringify([
                env.runId,
                step.name ?? step.kind,
                (env.context.record as { id?: unknown } | null)?.id ?? null,
                settings.url ?? null,
                settings.body ?? null,
              ]),
            )
            .digest("hex"),
          ...((settings.headers as Record<string, string>) ?? {}),
        },
      });
    default:
      /*
       * An unknown step stops the run rather than being skipped.
       *
       * A version written by a newer release and running on an older one is the
       * case, and carrying on without the step somebody wrote is doing
       * something they did not ask for while telling them it succeeded.
       */
      return {
        status: "failed",
        detail: `this instance does not know the step "${step.kind}"`,
      };
  }
}
