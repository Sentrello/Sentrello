import { timingSafeEqual } from "node:crypto";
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
  inArray,
  or,
  schema,
  sql,
} from "@sentrello/db";
import { baseUrl } from "@sentrello/db/base-url";
import {
  asChoice,
  asFlag,
  asTextOrNothing,
} from "@sentrello/db/request-values";
import type {
  DataSubject,
  EraseOutcome,
  ModuleContext,
  PersonalRecord,
  RouteContext,
} from "@sentrello/module-sdk";
import { secrets } from "@sentrello/module-sdk";
import { refuseUnwritable } from "./helpers";
import {
  type AppCredentials,
  addressOf,
  MailboxAuthError,
  type MailProvider,
  providerFor,
} from "./mailbox-providers";
import { apps, connections, entries } from "./mailbox-schema";

/**
 * A person connects their work mailbox and calendar, and the CRM stops being a
 * database of names.
 *
 * Four decisions hold this feature up, and each of them is the conservative
 * answer to a question that has a tempting answer:
 *
 * **Only two providers.** Microsoft 365 and Google Workspace — see
 * `mailbox-providers.ts` for why, and why generic IMAP is not a strategy.
 *
 * **No bodies, and only what matched.** What is stored is who, when, which way
 * round, and a subject line; the message itself stays with the provider and a
 * link opens it there. A message that matches no contact is discarded in
 * memory and never reaches a table — so a colleague's note, an accountant's
 * letter and a doctor's appointment are not in this database, not in its
 * backups, and not in whatever a support engineer is looking at.
 *
 * **A mailbox is private until its owner says otherwise.** A connection
 * belongs to one person; only that person can make, change or break it; and
 * the default is that colleagues see *that* mail was exchanged with a customer
 * and not one word of what it said. Sharing subject lines is a deliberate
 * choice made on the connection by the person whose correspondence it is.
 * Getting this wrong is not a bug, it is a privacy incident with an
 * employment-law edge on it.
 *
 * **A broken connection says so.** A CRM quietly not syncing looks exactly
 * like a CRM with nothing to sync. Anything that stops the sync is written to
 * the connection in words a person can act on, shown on the screen, and
 * counted on the dashboard where somebody will see it without going looking.
 */

const CRM = { crm: ["read"] };
/**
 * Reading the business's correspondence is not the same as deciding where it
 * comes from.
 *
 * Every route here was `crm: ["read"]`, including connecting a mailbox,
 * reconfiguring one and disconnecting one. The seeded read-only policy —
 * described on its own screen as "Sees everything across the business, and
 * changes little" — could therefore disconnect the mail the CRM runs on, and
 * whoever noticed would be looking at a CRM that had quietly stopped syncing,
 * which this file's own opening comment calls out as indistinguishable from a
 * CRM with nothing to sync.
 *
 * `update` rather than `manage`: the seeded **admins** policy grants
 * read/create/update/delete on `crm` and *not* `manage` — only the compiled
 * `admin` role has that — so requiring `manage` would take mailbox setup away
 * from the business's own administrators, which is the opposite of the point.
 *
 * Test and sync are writes here too. Both use the stored credentials to reach
 * somebody else's server, and sync writes correspondence into the CRM.
 */
const CRM_WRITE = { crm: ["update"] };
const MANAGE = { crm: ["manage"] };
/**
 * Storing a mail credential is an administrator's call as well.
 *
 * A connected mailbox holds a token for somebody's mail and writes what it
 * reads into the CRM, and the application behind it holds the secret every
 * one of those tokens is issued against. Neither is a CRM preference, so both
 * ask for `settings: update` on top of the CRM verb they already needed.
 * Test and sync use what is stored and change nothing, so they stay as they
 * were.
 */
const CONNECT = { ...CRM_WRITE, settings: ["update"] };
const MANAGE_APPS = { ...MANAGE, settings: ["update"] };

/** How far back a connection reads the first time it is switched on. */
const FIRST_WINDOW_DAYS = 30;
/**
 * How far back every sync afterwards reads.
 *
 * A day of overlap rather than exactly where it left off: a provider that
 * indexes a message a few seconds after we asked would otherwise drop it for
 * ever, and re-reading a day costs nothing because the unique index makes the
 * second write a no-op.
 */
const OVERLAP_HOURS = 24;
/** How far forward the calendar is read — the meetings a business is about to have. */
const AHEAD_DAYS = 30;

const MODES = new Set(["test", "live"]);
const VISIBILITIES = new Set(["metadata", "subject"]);

type Connection = typeof connections.$inferSelect;

/**
 * Where the provider sends somebody back to. Registered with the provider.
 *
 * From the configured address and never from the request: the Host header is
 * the caller's to choose, and an authorisation code sent to an address of
 * their choosing is a mailbox handed to them. Unset, it is the address sign-in
 * already assumes.
 */
function redirectUri(provider: string): string {
  return `${baseUrl()}/api/mailbox/callback/${provider}`;
}

/**
 * The registration new connections are made against: whichever mode is on.
 *
 * Exactly one, the same rule Core applies to a card processor, and for the
 * same reason — with two there is no answer to "which application did this
 * authorise against", and the answer matters when somebody revokes one.
 */
async function appFor(
  organizationId: string,
  provider: string,
): Promise<AppCredentials | null> {
  const [row] = await db
    .select()
    .from(apps)
    .where(
      and(
        eq(apps.organizationId, organizationId),
        eq(apps.provider, provider),
        eq(apps.enabled, true),
      ),
    )
    .limit(1);
  if (!row?.clientId || !row.clientSecret) return null;
  return {
    clientId: row.clientId,
    clientSecret: secrets.open(row.clientSecret),
    tenant: row.tenant,
  };
}

/** What a settings screen may see of an application: everything but the secret. */
function appForDisplay(row: typeof apps.$inferSelect) {
  return {
    id: row.id,
    provider: row.provider,
    mode: row.mode,
    clientId: row.clientId,
    tenant: row.tenant,
    secretHint: row.secretHint,
    enabled: row.enabled,
    lastTestedAt: row.lastTestedAt,
    lastTestOk: row.lastTestOk,
    lastTestMessage: row.lastTestMessage,
  };
}

/** What a screen may see of a connection. Never a token, in any shape. */
function connectionForDisplay(row: Connection) {
  return {
    id: row.id,
    provider: row.provider,
    address: row.address,
    label: row.label,
    visibility: row.visibility,
    enabled: row.enabled,
    status: row.status,
    lastError: row.lastError,
    lastErrorAt: row.lastErrorAt,
    lastSyncedAt: row.lastSyncedAt,
  };
}

/** Written the moment anything stops the sync, so nothing fails in silence. */
async function markBroken(id: string, why: string): Promise<void> {
  await db
    .update(connections)
    .set({
      status: "broken",
      lastError: why.slice(0, 500),
      lastErrorAt: new Date(),
      updatedAt: new Date(),
    })
    .where(eq(connections.id, id));
}

/**
 * A usable access token, refreshing first if the old one has run out.
 *
 * A refresh that is refused is the revoked case, and it arrives as a
 * `MailboxAuthError` from the provider rather than as an ordinary failure —
 * the caller turns that into a broken connection with something to read.
 */
async function accessTokenFor(
  row: Connection,
  app: AppCredentials,
  provider: MailProvider,
): Promise<string> {
  const valid =
    row.accessToken && row.expiresAt && row.expiresAt.getTime() > Date.now();
  if (valid && row.accessToken) return secrets.open(row.accessToken);

  if (!row.refreshToken) {
    throw new MailboxAuthError(
      "this connection has no refresh token left. Reconnect the mailbox to start syncing again.",
    );
  }
  const fresh = await provider.refresh(app, secrets.open(row.refreshToken));
  await db
    .update(connections)
    .set({
      accessToken: secrets.seal(fresh.accessToken),
      ...(fresh.refreshToken
        ? { refreshToken: secrets.seal(fresh.refreshToken) }
        : {}),
      expiresAt: fresh.expiresAt,
      updatedAt: new Date(),
    })
    .where(eq(connections.id, row.id));
  return fresh.accessToken;
}

export interface SyncResult {
  /** Rows written, or that would have been written on a dry run. */
  stored: number;
  /** Messages and meetings that matched a contact. */
  matched: number;
  /** Matched nobody, and were therefore discarded rather than stored. */
  skipped: number;
}

/**
 * One mailbox, one pass.
 *
 * `write: false` is what the Test button runs. It reads exactly what a real
 * sync would read and reports what it would file, without writing a row —
 * which is the sandbox this integration actually needs. The frightening
 * question about mailbox sync is not "will the credentials work", it is "what
 * of mine is about to appear on a screen my colleagues can read", and this is
 * the screen that answers it before anything is stored.
 */
export async function syncConnection(
  row: Connection,
  options: { write?: boolean } = {},
): Promise<SyncResult> {
  const write = options.write !== false;
  const provider = providerFor(row.provider);
  if (!provider) throw new Error(`no such provider: ${row.provider}`);
  const app = await appFor(row.organizationId, row.provider);
  if (!app) {
    throw new MailboxAuthError(
      `no ${row.provider} application is switched on for this business, so this mailbox cannot be read. Someone with CRM settings access has to connect one.`,
    );
  }

  const token = await accessTokenFor(row, app, provider);
  const since = new Date(
    row.lastSyncedAt
      ? row.lastSyncedAt.getTime() - OVERLAP_HOURS * 3_600_000
      : Date.now() - FIRST_WINDOW_DAYS * 86_400_000,
  );

  const [messages, meetings] = await Promise.all([
    provider.messagesSince(token, since),
    provider.meetingsBetween(
      token,
      since,
      new Date(Date.now() + AHEAD_DAYS * 86_400_000),
    ),
  ]);

  const own = row.address?.toLowerCase() ?? null;

  /*
   * The contacts this window could match, by address.
   *
   * Only the contacts holding one of the window's addresses are read, not the
   * whole table: the sweep runs every mailbox every fifteen minutes, and a
   * business with a long customer list paid for that list once per mailbox
   * per sweep. The addresses go over as one JSON parameter, so a busy window
   * cannot run past the driver's bind-parameter ceiling. The filter on the
   * other addresses is a containment test, deliberately looser than the exact
   * match below: `addressOf` reads "Name <a@b.c>" as well, and what is
   * matched is still decided here, by the same two passes as before.
   */
  const wanted = new Set<string>();
  for (const message of messages) {
    for (const a of [message.from, ...message.to]) if (a) wanted.add(a);
  }
  for (const meeting of meetings) {
    for (const a of meeting.addresses) wanted.add(a);
  }
  if (own) wanted.delete(own);
  const listed = JSON.stringify([...wanted]);
  const contacts = wanted.size
    ? await db
        .select({
          id: schema.contacts.id,
          email: schema.contacts.email,
          emails: schema.contacts.emails,
        })
        .from(schema.contacts)
        .where(
          and(
            eq(schema.contacts.organizationId, row.organizationId),
            sql`(
              lower(${schema.contacts.email}) in (
                select jsonb_array_elements_text(${listed}::jsonb)
              )
              or exists (
                select 1
                  from jsonb_array_elements(coalesce(${schema.contacts.emails}, '[]'::jsonb)) e,
                       jsonb_array_elements_text(${listed}::jsonb) w(address)
                 where jsonb_typeof(e) = 'object'
                   and strpos(lower(e->>'value'), w.address) > 0
              )
            )`,
          ),
        )
    : [];
  const byAddress = new Map<string, string>();
  for (const contact of contacts) {
    if (contact.email) byAddress.set(contact.email.toLowerCase(), contact.id);
  }
  /*
   * Every other address the business holds for them, in a second pass so the
   * primary one always wins where two contacts overlap.
   *
   * A contact has one `email` and a list of the others — work and personal, or
   * the address a folded-in duplicate was known by, since a merge puts the
   * one it kept first and the rest in this list. Matching on the primary alone
   * meant mail to any of the others matched nobody and was counted as skipped:
   * indistinguishable, on the screen, from mail to somebody who is not a
   * customer. The commonest way to hit it is to merge two contacts and watch
   * a live conversation stop appearing.
   */
  for (const contact of contacts) {
    for (const other of contact.emails ?? []) {
      const address = addressOf(other?.value);
      if (address && !byAddress.has(address))
        byAddress.set(address, contact.id);
    }
  }

  const pending: (typeof entries.$inferInsert)[] = [];
  let skipped = 0;

  for (const message of messages) {
    const out = own !== null && message.from === own;
    // Whoever was at the other end. A message from me to me is nobody's
    // business but mine, and matches nothing here.
    const others = (out ? message.to : [message.from]).filter(
      (a): a is string => a !== null && a !== own,
    );
    const matched = [...new Set(others.flatMap((a) => byAddress.get(a) ?? []))];
    if (matched.length === 0) {
      skipped += 1;
      continue;
    }
    for (const contactId of matched) {
      pending.push({
        organizationId: row.organizationId,
        connectionId: row.id,
        userId: row.userId,
        contactId,
        kind: "email",
        externalId: message.externalId,
        threadId: message.threadId,
        direction: out ? "out" : "in",
        address: others[0] ?? null,
        subject: message.subject,
        occurredAt: message.occurredAt,
      });
    }
  }

  for (const meeting of meetings) {
    const others = meeting.addresses.filter((a) => a !== own);
    const matched = [...new Set(others.flatMap((a) => byAddress.get(a) ?? []))];
    if (matched.length === 0) {
      skipped += 1;
      continue;
    }
    for (const contactId of matched) {
      pending.push({
        organizationId: row.organizationId,
        connectionId: row.id,
        userId: row.userId,
        contactId,
        kind: "meeting",
        externalId: meeting.externalId,
        threadId: null,
        direction: null,
        address: others[0] ?? null,
        subject: meeting.title,
        occurredAt: meeting.startsAt,
        endsAt: meeting.endsAt,
      });
    }
  }

  if (write && pending.length) {
    // The unique index is what makes the second sync of an overlapping window
    // write nothing, rather than a second copy of every message in it.
    await db.insert(entries).values(pending).onConflictDoNothing();
  }
  if (write) {
    await db
      .update(connections)
      .set({
        status: "ok",
        lastError: null,
        lastErrorAt: null,
        lastSyncedAt: new Date(),
        updatedAt: new Date(),
      })
      .where(eq(connections.id, row.id));
  }

  return {
    stored: pending.length,
    matched: messages.length + meetings.length - skipped,
    skipped,
  };
}

/** Every enabled mailbox on the instance, swept on a schedule. */
export async function sweepMailboxes(): Promise<{
  swept: number;
  broken: number;
}> {
  /*
   * Only the mailboxes of people who still work here.
   *
   * A connection is somebody's own inbox, authorised by them. Removing them
   * from the business left it enabled, so the sweep went on reading a former
   * employee's mail into the CRM every few minutes, with nobody left who could
   * see the switch to stop it. Joined rather than cleaned up on the way out,
   * so it holds however they were removed; the row and its token stay, and
   * come back to life only if they are added again.
   */
  const due = (
    await db
      .select({ connection: connections })
      .from(connections)
      .innerJoin(
        schema.member,
        and(
          eq(schema.member.userId, connections.userId),
          eq(schema.member.organizationId, connections.organizationId),
        ),
      )
      .where(eq(connections.enabled, true))
      .orderBy(asc(connections.lastSyncedAt))
  ).map((row) => row.connection);

  let broken = 0;
  for (const row of due) {
    try {
      await syncConnection(row);
    } catch (error) {
      broken += 1;
      await markBroken(
        row.id,
        error instanceof Error ? error.message : String(error),
      );
    }
  }
  return { swept: due.length, broken };
}

/**
 * What one contact's correspondence looks like to one reader.
 *
 * The visibility rule is applied here, once, rather than at each of the two
 * screens that ask — a second copy is a second place to forget it. Read by the
 * mailbox screen and by the contact timeline.
 */
export async function contactMailbox(
  organizationId: string,
  contactId: string,
  viewerId: string,
) {
  const rows = await db
    .select({
      entry: entries,
      visibility: connections.visibility,
      provider: connections.provider,
      by: schema.user.name,
    })
    .from(entries)
    .innerJoin(connections, eq(entries.connectionId, connections.id))
    .leftJoin(schema.user, eq(entries.userId, schema.user.id))
    .where(
      and(
        eq(entries.organizationId, organizationId),
        eq(entries.contactId, contactId),
      ),
    )
    .orderBy(desc(entries.occurredAt))
    .limit(200);

  return rows.map(({ entry, visibility, provider, by }) => {
    const mine = entry.userId === viewerId;
    /*
     * Somebody else's mailbox, shared as metadata only. The colleague learns
     * that a conversation happened and with whom — which is the thing a CRM is
     * for — and nothing about what was said.
     */
    const withheld = !mine && visibility !== "subject";
    return {
      id: entry.id,
      kind: entry.kind,
      at: entry.occurredAt,
      endsAt: entry.endsAt,
      direction: entry.direction,
      address: entry.address,
      subject: withheld ? null : entry.subject,
      withheld,
      mine,
      by: by ?? null,
      // Only the person whose mailbox it is gets a link into it. A deep link
      // handed to a colleague is the body, one click away.
      openUrl: mine
        ? (providerFor(provider)?.open({
            externalId: entry.externalId,
            threadId: entry.threadId,
          }) ?? null)
        : null,
    };
  });
}

/** The caller's own connection, or nothing. Ownership is the privacy boundary. */
async function ownConnection(
  c: RouteContext,
  id: string,
): Promise<Connection | null> {
  const session = c.get("session");
  const [row] = await db
    .select()
    .from(connections)
    .where(
      and(
        eq(connections.id, id),
        eq(connections.organizationId, activeOrganizationId(session)),
        eq(connections.userId, session.user.id),
      ),
    )
    .limit(1);
  return row ?? null;
}

/**
 * The mail and meetings belonging to one person, however they are named.
 *
 * By the address as well as by the contact id, because by the time an erasure
 * reaches this module the contact row it would have looked the id up from has
 * usually already gone — the CRM erased it — and correspondence left behind
 * under an address nobody can resolve is exactly the copy an erasure was
 * supposed to remove.
 */
async function correspondence(orgId: string, subject: DataSubject) {
  const tests = [
    subject.id ? eq(entries.contactId, subject.id) : null,
    subject.email
      ? sql`lower(${entries.address}) = lower(${subject.email})`
      : null,
  ].filter((test) => test !== null);
  if (!tests.length) return [];

  return db
    .select()
    .from(entries)
    .where(and(eq(entries.organizationId, orgId), or(...tests)));
}

export function registerMailbox(ctx: ModuleContext) {
  // An email filed against a contact goes with them, follows a merge, and is
  // kept once where it was filed against both.
  ctx.registerContactLink?.({
    id: "mailbox-entries",
    table: entries,
    contact: entries.contactId,
    organization: entries.organizationId,
    one: "filed email",
    onDelete: "remove",
    dedupeOn: [entries.connectionId, entries.externalId],
  });
  /**
   * What the mailbox holds about a person, and what an erasure does to it.
   *
   * It is their correspondence, so it is theirs to ask about — the visibility
   * rule that decides what a *colleague* may read of a mailbox is not a reason
   * to withhold somebody's own subject lines from them. And it is deleted on
   * request: a subject line is not a statutory record, and nothing in the
   * business depends on keeping one.
   */
  ctx.registerPersonalData({
    id: "pro-mailbox",
    label: "Emails and meetings matched to a contact",
    retention:
      "Kept while the contact is on the CRM and deleted with them. An erasure request deletes them at once.",

    export: async (orgId, subject) => {
      const rows = await correspondence(orgId, subject);
      return rows.map(
        (row): PersonalRecord => ({
          kind: row.kind === "meeting" ? "Meeting" : "Email",
          reference: String(row.occurredAt),
          data: {
            direction: row.direction,
            address: row.address,
            subject: row.subject,
            occurredAt: row.occurredAt,
          },
        }),
      );
    },

    erase: async (orgId, subject): Promise<EraseOutcome> => {
      const rows = await correspondence(orgId, subject);
      if (!rows.length) return { removed: [], kept: [] };
      await db.delete(entries).where(
        inArray(
          entries.id,
          rows.map((row) => row.id),
        ),
      );
      return {
        removed: [
          `${rows.length} email${rows.length === 1 ? "" : "s"} and meetings`,
        ],
        kept: [
          {
            what: "The messages themselves, in the mailbox they came from",
            why: "they are the staff member's own mail and the provider's copy; this only held who, when and the subject line",
          },
        ],
      };
    },
  });

  ctx.registerNav({
    id: "mailbox",
    label: "Mailbox",
    icon: "mail",
    // Beside the CRM's own pages: it is a thing you set up about your
    // customers, not a platform setting.
    order: 5,
    group: "Sales",
    parent: "crm",
    section: "Correspondence",
    requires: { crm: ["read"] },
  });

  /**
   * On the dashboard, because the person who has to act is not necessarily the
   * person who would think to open a settings screen.
   *
   * A count rather than a name or an address: whose mailbox has stopped
   * syncing is operational information the business needs, what was in it is
   * not, and this panel is shown to everybody who can read the CRM.
   */
  ctx.registerSummary({
    id: "mailbox",
    label: "Mailbox sync",
    icon: "mail",
    opens: "mailbox",
    requires: { crm: ["read"] },
    load: async (organizationId) => {
      const rows = await db
        .select({ status: connections.status, enabled: connections.enabled })
        .from(connections)
        .where(eq(connections.organizationId, organizationId));
      const brokenCount = rows.filter((r) => r.status === "broken").length;
      return [
        {
          label: "Mailboxes syncing",
          value: rows.filter((r) => r.enabled && r.status !== "broken").length,
          kind: "count" as const,
        },
        {
          label: "Need reconnecting",
          value: brokenCount,
          kind: "count" as const,
          tone: brokenCount ? ("bad" as const) : ("plain" as const),
        },
      ];
    },
  });

  // --- the provider application, connected from a screen ---

  ctx.app.get(
    "/api/mailbox/apps",
    requireSession(),
    requirePermission(MANAGE),
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const rows = await db
        .select()
        .from(apps)
        .where(eq(apps.organizationId, orgId))
        .orderBy(asc(apps.provider));
      return c.json({
        apps: rows.map(appForDisplay),
        // An instance with no secret at all cannot store credentials, and
        // saying so here is better than a crypto error on save.
        canStoreSecrets: secrets.secretsAvailable(),
        // The address to paste into the provider's console. Getting this wrong
        // is the commonest way an OAuth setup fails, and it is not guessable.
        redirectUris: {
          microsoft: redirectUri("microsoft"),
          google: redirectUri("google"),
        },
      });
    },
  );

  /**
   * Saving an application, and switching a mode on.
   *
   * A blank secret keeps what is stored, so somebody changing a tenant does not
   * have to paste the secret again — they cannot read it back to check it.
   * Enabling one mode switches the other off in the same statement, so there is
   * never a moment with two.
   */
  ctx.app.put(
    "/api/mailbox/apps/:provider/:mode",
    requireSession(),
    requirePermission(MANAGE_APPS),
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      const provider = c.req.param("provider") ?? "";
      const mode = c.req.param("mode") ?? "";
      if (!providerFor(provider) || !MODES.has(mode)) {
        return c.json({ error: "no such connection" }, 404);
      }
      if (!secrets.secretsAvailable()) {
        return c.json(
          {
            error:
              "this instance has no secret configured, so credentials cannot be stored",
          },
          409,
        );
      }

      const body = (await c.req.json().catch(() => ({}))) as Record<
        string,
        unknown
      >;
      const [existing] = await db
        .select()
        .from(apps)
        .where(
          and(
            eq(apps.organizationId, orgId),
            eq(apps.provider, provider),
            eq(apps.mode, mode),
          ),
        )
        .limit(1);

      const fromTheTest = "is set by testing the application";
      refuseUnwritable(body, {
        secretHint: "follows clientSecret — send that",
        lastTestedAt: fromTheTest,
        lastTestOk: fromTheTest,
        lastTestMessage: fromTheTest,
      });
      const clientSecret =
        asTextOrNothing(body.clientSecret, "clientSecret")?.trim() || null;
      const clientId = asTextOrNothing(body.clientId, "clientId");
      const tenant = asTextOrNothing(body.tenant, "tenant");
      const enabled = asFlag(body.enabled, "enabled", false);
      const values = {
        organizationId: orgId,
        provider,
        mode,
        clientId:
          clientId === null
            ? (existing?.clientId ?? null)
            : clientId.trim() || null,
        clientSecret: clientSecret
          ? secrets.seal(clientSecret)
          : (existing?.clientSecret ?? null),
        secretHint: clientSecret
          ? secrets.hint(clientSecret)
          : (existing?.secretHint ?? null),
        tenant:
          tenant === null ? (existing?.tenant ?? null) : tenant.trim() || null,
        enabled,
        updatedAt: new Date(),
      };

      const [saved] = await db
        .insert(apps)
        .values(values)
        .onConflictDoUpdate({
          target: [apps.organizationId, apps.provider, apps.mode],
          set: values,
        })
        .returning();

      if (enabled && saved) {
        await db
          .update(apps)
          .set({ enabled: false, updatedAt: new Date() })
          .where(
            and(
              eq(apps.organizationId, orgId),
              eq(apps.provider, provider),
              eq(apps.enabled, true),
              // Everything except the one just saved: the flip to live and the
              // flip back are one statement either way round.
              eq(apps.mode, mode === "live" ? "test" : "live"),
            ),
          );
      }

      return c.json({ app: saved ? appForDisplay(saved) : null });
    },
  );

  // --- one person's mailbox ---

  ctx.app.get(
    "/api/mailbox/connections",
    requireSession(),
    requirePermission(CRM),
    async (c: RouteContext) => {
      const session = c.get("session");
      const orgId = activeOrganizationId(session);
      const rows = await db
        .select()
        .from(connections)
        .where(
          and(
            eq(connections.organizationId, orgId),
            // Your own, and only your own. A list of whose mailbox is
            // connected is not a thing a colleague needs from this screen.
            eq(connections.userId, session.user.id),
          ),
        )
        .orderBy(asc(connections.provider));

      const available = await db
        .select({ provider: apps.provider })
        .from(apps)
        .where(and(eq(apps.organizationId, orgId), eq(apps.enabled, true)));

      return c.json({
        connections: rows.map(connectionForDisplay),
        /** Which providers this business has an application switched on for. */
        available: available.map((a) => a.provider),
      });
    },
  );

  /**
   * Step one: where to send the person to authorise.
   *
   * A pending connection is written here with a random `state`, which is what
   * the callback checks — a browser arriving with somebody else's code has
   * nothing to match.
   */
  ctx.app.post(
    "/api/mailbox/connect/:provider",
    requireSession(),
    requirePermission(CONNECT),
    async (c: RouteContext) => {
      const session = c.get("session");
      const orgId = activeOrganizationId(session);
      const name = c.req.param("provider") ?? "";
      const provider = providerFor(name);
      if (!provider) return c.json({ error: "no such provider" }, 404);

      const app = await appFor(orgId, name);
      if (!app) {
        return c.json(
          {
            error: `no ${provider.label} application is switched on for this business yet`,
          },
          409,
        );
      }

      const state = crypto.randomUUID().replaceAll("-", "");
      const [pending] = await db
        .select({ id: connections.id })
        .from(connections)
        .where(
          and(
            eq(connections.organizationId, orgId),
            eq(connections.userId, session.user.id),
            eq(connections.provider, name),
          ),
        )
        .limit(1);

      if (pending) {
        await db
          .update(connections)
          .set({ state, updatedAt: new Date() })
          .where(eq(connections.id, pending.id));
      } else {
        await db.insert(connections).values({
          organizationId: orgId,
          userId: session.user.id,
          provider: name,
          state,
        });
      }

      return c.json({
        authorizeUrl: provider.authorizeUrl(app, redirectUri(name), state),
      });
    },
  );

  /**
   * Step two: the provider sends the person back here.
   *
   * The session is what authenticates this — it is the same browser that
   * started — and `state` is what stops a code from somewhere else being
   * exchanged against it. Compared in constant time, because the alternative
   * is a value somebody can walk a byte at a time.
   */
  ctx.app.get(
    "/api/mailbox/callback/:provider",
    requireSession(),
    requirePermission(CRM),
    async (c: RouteContext) => {
      const session = c.get("session");
      const orgId = activeOrganizationId(session);
      const name = c.req.param("provider") ?? "";
      const provider = providerFor(name);
      if (!provider) return c.json({ error: "no such provider" }, 404);

      const [pending] = await db
        .select()
        .from(connections)
        .where(
          and(
            eq(connections.organizationId, orgId),
            eq(connections.userId, session.user.id),
            eq(connections.provider, name),
          ),
        )
        .limit(1);

      const given = Buffer.from(c.req.query("state") ?? "");
      const held = Buffer.from(pending?.state ?? "");
      if (
        !pending?.state ||
        given.length !== held.length ||
        !timingSafeEqual(given, held)
      ) {
        return c.json({ error: "that authorisation did not match" }, 400);
      }

      /*
       * Spent the moment it matches, whatever happens next.
       *
       * It was cleared only when the exchange succeeded, so a cancelled or
       * failed attempt left the same `state` standing for ever, and two
       * arrivals with one state both went on to exchange a code. Taken under
       * the row's own value, so of two at once exactly one gets it.
       */
      const [claimed] = await db
        .update(connections)
        .set({ state: null, updatedAt: new Date() })
        .where(
          and(
            eq(connections.id, pending.id),
            eq(connections.state, pending.state),
          ),
        )
        .returning({ id: connections.id });
      if (!claimed) {
        return c.json({ error: "that authorisation did not match" }, 400);
      }

      const code = c.req.query("code");
      if (!code) {
        // The person pressed Cancel, or the provider refused. Say so on the
        // connection rather than leaving a row that looks half-made.
        await markBroken(
          pending.id,
          c.req.query("error_description") ??
            `${provider.label} did not authorise this mailbox.`,
        );
        return c.redirect("/mailbox?connected=0");
      }

      const app = await appFor(orgId, name);
      if (!app) return c.json({ error: "no application is switched on" }, 409);

      try {
        const tokens = await provider.exchange(app, code, redirectUri(name));
        const who = await provider.identify(tokens.accessToken);
        await db
          .update(connections)
          .set({
            address: who.address,
            label: who.label,
            accessToken: secrets.seal(tokens.accessToken),
            refreshToken: tokens.refreshToken
              ? secrets.seal(tokens.refreshToken)
              : null,
            expiresAt: tokens.expiresAt,
            state: null,
            status: "ok",
            lastError: null,
            lastErrorAt: null,
            updatedAt: new Date(),
          })
          .where(eq(connections.id, pending.id));
      } catch (error) {
        await markBroken(
          pending.id,
          error instanceof Error ? error.message : String(error),
        );
        return c.redirect("/mailbox?connected=0");
      }

      // Authorised, and still switched off. Nothing is read until somebody has
      // seen which address it is and pressed the button.
      return c.redirect("/mailbox?connected=1");
    },
  );

  /**
   * Step three, and the one this integration turns on: a dry run.
   *
   * Reads exactly what a sync reads and writes nothing, so the person can see
   * the address, how much of the last month matches a customer, and how much
   * is discarded — before any of it is on a screen a colleague can open.
   */
  ctx.app.post(
    "/api/mailbox/connections/:id/test",
    requireSession(),
    requirePermission(CRM_WRITE),
    async (c: RouteContext) => {
      const row = await ownConnection(c, c.req.param("id") ?? "");
      if (!row) return c.json({ error: "not found" }, 404);

      try {
        const result = await syncConnection(row, { write: false });
        await db
          .update(connections)
          .set({
            status: "ok",
            lastError: null,
            lastErrorAt: null,
            updatedAt: new Date(),
          })
          .where(eq(connections.id, row.id));
        return c.json({ ok: true, address: row.address, ...result });
      } catch (error) {
        const why = error instanceof Error ? error.message : String(error);
        await markBroken(row.id, why);
        return c.json({ ok: false, error: why }, 200);
      }
    },
  );

  /** Switching it on, and deciding what colleagues may read. */
  ctx.app.patch(
    "/api/mailbox/connections/:id",
    requireSession(),
    requirePermission(CONNECT),
    async (c: RouteContext) => {
      const row = await ownConnection(c, c.req.param("id") ?? "");
      if (!row) return c.json({ error: "not found" }, 404);

      const body = (await c.req.json().catch(() => ({}))) as Record<
        string,
        unknown
      >;
      // The rest of what the read shows is the provider's or the sync's, and
      // was answered 200 and left as it was.
      const fromTheProvider =
        "comes from the provider when the connection is tested";
      const fromTheSync = "is set by the sync";
      refuseUnwritable(body, {
        provider: "is chosen when the mailbox is connected",
        address: fromTheProvider,
        label: fromTheProvider,
        status: fromTheSync,
        lastError: fromTheSync,
        lastErrorAt: fromTheSync,
        lastSyncedAt: fromTheSync,
      });
      const visibility =
        body.visibility === undefined
          ? row.visibility
          : asChoice(body.visibility, "visibility", [...VISIBILITIES]);
      const enabled =
        body.enabled === undefined
          ? row.enabled
          : asFlag(body.enabled, "enabled");

      if (enabled && !row.address) {
        return c.json(
          { error: "test the connection before switching it on" },
          409,
        );
      }

      const [saved] = await db
        .update(connections)
        .set({ visibility, enabled, updatedAt: new Date() })
        .where(eq(connections.id, row.id))
        .returning();
      return c.json({ connection: saved ? connectionForDisplay(saved) : null });
    },
  );

  /** Sync now, rather than waiting for the sweep. */
  ctx.app.post(
    "/api/mailbox/connections/:id/sync",
    requireSession(),
    requirePermission(CRM_WRITE),
    async (c: RouteContext) => {
      const row = await ownConnection(c, c.req.param("id") ?? "");
      if (!row) return c.json({ error: "not found" }, 404);
      if (!row.enabled) {
        return c.json({ error: "this connection is switched off" }, 409);
      }
      try {
        return c.json(await syncConnection(row));
      } catch (error) {
        const why = error instanceof Error ? error.message : String(error);
        await markBroken(row.id, why);
        return c.json({ error: why }, 502);
      }
    },
  );

  /**
   * Disconnecting, which takes everything with it.
   *
   * The correspondence came out of somebody's private mailbox on their
   * authority; withdrawing that authority has to remove what it produced, or
   * "disconnect" means "stop adding to the copy you already have".
   */
  ctx.app.delete(
    "/api/mailbox/connections/:id",
    requireSession(),
    requirePermission(CONNECT),
    async (c: RouteContext) => {
      const row = await ownConnection(c, c.req.param("id") ?? "");
      if (!row) return c.json({ error: "not found" }, 404);
      // Together: a mailbox half removed keeps its messages on the contact
      // with no connection left to remove them by.
      await db.transaction(async (tx) => {
        await tx.delete(entries).where(eq(entries.connectionId, row.id));
        await tx.delete(connections).where(eq(connections.id, row.id));
      });
      return c.json({ disconnected: true });
    },
  );

  /** What has gone on with these people, from the mail and the calendar. */
  ctx.app.get(
    "/api/mailbox/contacts/:id",
    requireSession(),
    requirePermission(CRM),
    async (c: RouteContext) => {
      const session = c.get("session");
      const orgId = activeOrganizationId(session);
      const contactId = c.req.param("id") ?? "";

      // The contact is looked up in this organization, so a well-formed id
      // from another business is a 404 rather than somebody's correspondence.
      const [contact] = await db
        .select({ id: schema.contacts.id })
        .from(schema.contacts)
        .where(
          and(
            eq(schema.contacts.id, contactId),
            eq(schema.contacts.organizationId, orgId),
          ),
        )
        .limit(1);
      if (!contact) return c.json({ error: "not found" }, 404);

      return c.json({
        entries: await contactMailbox(orgId, contactId, session.user.id),
      });
    },
  );

  /**
   * The contacts with something to show, so the screen opens on the people
   * somebody has actually been talking to rather than on an empty box.
   */
  ctx.app.get(
    "/api/mailbox/recent",
    requireSession(),
    requirePermission(CRM),
    async (c: RouteContext) => {
      const orgId = activeOrganizationId(c.get("session"));
      /*
       * The latest entry per person, then the two hundred most recent people.
       *
       * It was the newest two hundred entries, de-duplicated afterwards, so one
       * correspondent with two hundred messages this week was the only person
       * on the screen. Known limit: two hundred people; anybody further back
       * is still reached from their own record, which opens this screen on
       * them.
       */
      const latestAt = sql<Date>`max(${entries.occurredAt})`;
      const rows = await db
        .select({ contactId: entries.contactId, at: latestAt })
        .from(entries)
        .where(eq(entries.organizationId, orgId))
        .groupBy(entries.contactId)
        .orderBy(desc(latestAt))
        .limit(200);

      const latest = new Map<string, Date>(
        rows.map((row) => [row.contactId, new Date(row.at)]),
      );
      if (latest.size === 0) return c.json({ contacts: [] });

      const people = await db
        .select({ id: schema.contacts.id, name: schema.contacts.name })
        .from(schema.contacts)
        .where(
          and(
            eq(schema.contacts.organizationId, orgId),
            inArray(schema.contacts.id, [...latest.keys()]),
          ),
        );

      return c.json({
        contacts: people
          .map((p) => ({ id: p.id, name: p.name, at: latest.get(p.id) }))
          .sort((a, b) => (b.at?.getTime() ?? 0) - (a.at?.getTime() ?? 0)),
      });
    },
  );

  /**
   * Every quarter of an hour.
   *
   * Not every minute: a mailbox is not a queue, the providers rate-limit, and
   * "within a quarter of an hour" is the promise a person can actually feel.
   * Sync now is on the screen for when they cannot wait.
   */
  ctx.registerJob({
    name: "sweep-mailboxes",
    cron: "*/15 * * * *",
    handler: async () => {
      return sweepMailboxes();
    },
  });
}
