import { auth, roles } from "@sentrello/auth";
import { and, db, eq, inArray, schema, sql } from "@sentrello/db";

/**
 * The access a business starts with.
 *
 * Learned from other business tools, and from watching what actually happens: a
 * business that has to invent its own permission model before it can add its
 * second employee does not add its second employee. It gives everybody the
 * owner's role and hopes.
 *
 * So there are two default sets, and they answer two different questions.
 *
 * A **user policy** is how senior somebody is — an executive sees everything
 * and changes little; a manager runs the day; staff do the work. It is given
 * to a person directly.
 *
 * A **group policy** is what department somebody is in — Sales, Marketing,
 * Accounting, Customer Service. It arrives through a group, so moving somebody
 * between departments is moving them between groups and nothing else.
 *
 * Both are roles underneath, because that is what the permission checks
 * understand, and a person holds the union of their own and their groups'.
 * Both are data rather than code, which is the point: they can be edited and
 * deleted by the business that owns them.
 *
 * All of them, without exception. Staff and Accounting were once the odd ones
 * out: Better Auth reserves the names of the roles compiled into the product,
 * so those two refused to be stored as the business's own and could only be
 * copied. They are no longer compiled, so they are rows like the rest — a
 * business that wants a Staff who may also send invoices edits Staff, rather
 * than making a near-duplicate of it and remembering which one is assigned.
 *
 * Two names are still reserved and always will be: `admin`, which the instance
 * owner holds before any organization exists to hold a row, and `customer`,
 * which the portal assigns. Neither appears in this list.
 *
 * Role names are stored lower case — Better Auth normalises them — so
 * "Customer Service" is `customer service` in the table and is capitalised
 * again for reading.
 */

type Permissions = Record<string, string[]>;

export interface DefaultPolicy {
  /** As stored. Better Auth lower-cases role names, so these already are. */
  name: string;
  description: string;
  permission: Permissions;
}

/** Every role needs the landing page, or its holder signs in to nothing. */
const LANDS = { dashboard: ["read"] };

/**
 * Projects, for the two seniorities that plan work.
 *
 * Nothing seeded here granted a `projects` permission until 9 October 2026, so
 * on a new business the only person who could open Projects was the instance
 * owner. Administrators get all six. Managers plan the job and book anybody's
 * hours, but neither delete nor set a budget: the first for the reason they
 * delete nothing in the books, the second because a budget is a figure about
 * money, and their bookkeeping is read-only.
 */
const PROJECTS_IN_FULL = [
  "read",
  "create",
  "update",
  "delete",
  "log-time",
  "budget",
];
const PROJECTS_FOR_MANAGERS = ["read", "create", "update", "log-time"];

/**
 * Read on every resource that has a read, and nothing else: what "sees
 * everything" has to mean for Executives to be true.
 *
 * Taken from what the instance owner's compiled `admin` holds rather than
 * written out, because the written list was the bug: it named ten resources,
 * and Projects, the till, the mailing list, links and SEO arrived after it and
 * were never added. A resource granted there now reaches Executives on a new
 * business; the test that pins this set exactly is where somebody decides
 * whether it should.
 *
 * From `admin` and not the whole statement list, because `createOrgRole`
 * refuses to create a role holding anything its caller lacks: one key in here
 * that `admin` does not carry and the seed silently skips Executives
 * altogether, which is how this was found.
 *
 * Two are left out on purpose:
 *
 * - `ac` is Better Auth's own, for reading the access-control roles. Not a
 *   module, and Policies already sits behind `settings`.
 * - `archive` reads, and *downloads*, whole sets of old records written off
 *   the server. Looking at the business is the Executives' job; walking out
 *   with a copy of it is not, and no default but Admins holds any of it.
 */
const NOT_SEEN_BY_EXECUTIVES = new Set(["ac", "archive"]);
const READS_EVERYTHING: Permissions = Object.fromEntries(
  Object.entries(roles.admin.statements as Record<string, readonly string[]>)
    .filter(
      ([resource, actions]) =>
        actions.includes("read") && !NOT_SEEN_BY_EXECUTIVES.has(resource),
    )
    .map(([resource]) => [resource, ["read"]]),
);

/**
 * Better Auth's own half of running the staff list: inviting somebody,
 * changing what they hold, and editing the policies themselves.
 *
 * Every Users route asks for `settings: ["update"]` first and then hands the
 * write to Better Auth, which asks again of these. Admins carried the first
 * and none of these, so the policy described as "who else works here" was
 * refused every invitation and failed every role change. Same as the
 * compiled `admin`, less `organization` and `team`.
 */
const RUNS_PEOPLE: Permissions = {
  member: ["create", "update", "delete"],
  invitation: ["create", "cancel"],
  ac: ["create", "read", "update", "delete"],
};

/** How senior somebody is. Given to a person. */
export const DEFAULT_USER_POLICIES: DefaultPolicy[] = [
  {
    name: "admins",
    description: "Everything, including settings and who else works here.",
    permission: {
      ...LANDS,
      ...RUNS_PEOPLE,
      docs: ["read", "create", "update", "delete"],
      // `manage` is writing the automations. "Everything" left it out, so an
      // Admin could see the rules and not change one.
      crm: ["read", "create", "update", "delete", "manage"],
      invoicing: ["read", "create", "update", "delete", "send"],
      bookkeeping: ["read", "create", "update", "delete"],
      // Administrators can pay suppliers. Every other default role can see
      // that a payment happened and cannot make one.
      payments: ["read", "connect", "send"],
      /**
       * And can take old records off the server.
       *
       * `delete` here is the grant that removes local rows once an archive has
       * been written and read back — the most destructive thing this product
       * can be asked to do. No other default role has any of it, deliberately:
       * a bookkeeper who wants a copy off-site should be given `read` and
       * `create` on purpose, by somebody who thought about it.
       */
      archive: ["read", "create", "delete", "connect"],
      reports: ["read"],
      settings: ["read", "update"],
      scheduling: ["read", "create", "update", "delete"],
      shop: ["read", "create", "update", "delete"],
      // The till and memberships: Executives could read both and Admins could
      // open neither, the gap Projects had until 9 October.
      pos: ["read", "sell", "void", "refund", "supervise", "manage"],
      subscriptions: ["read", "manage", "meter"],
      documents: ["read", "create", "update", "delete"],
      newsletter: ["read", "create", "update", "delete", "send"],
      links: ["read", "create", "update", "delete", "domains"],
      seo: ["read", "create", "update", "delete"],
      projects: PROJECTS_IN_FULL,
    },
  },
  {
    /**
     * Sees everything, changes almost nothing.
     *
     * The role a business actually wants for an owner who is not the one doing
     * the work, and for an accountant's partner. Read on the money, because
     * looking at it is the whole reason for the account.
     */
    name: "executives",
    description: "Sees everything across the business, and changes little.",
    permission: READS_EVERYTHING,
  },
  {
    /**
     * Runs the day without being able to unmake it.
     *
     * Create and update widely; delete nowhere in the books. A manager who can
     * void an invoice can void the record of an argument they lost.
     */
    name: "managers",
    description: "Runs the day: can create and change, but not delete.",
    permission: {
      ...LANDS,
      docs: ["read", "update"],
      crm: ["read", "create", "update"],
      invoicing: ["read", "create", "update", "send"],
      bookkeeping: ["read"],
      reports: ["read"],
      settings: ["read"],
      scheduling: ["read", "create", "update", "delete"],
      shop: ["read", "create", "update"],
      documents: ["read", "create", "update"],
      projects: PROJECTS_FOR_MANAGERS,
    },
  },
  {
    name: "staff",
    description: "Does the work: the diary, the customers, the paperwork.",
    permission: {
      ...LANDS,
      docs: ["read"],
      crm: ["read", "create", "update"],
      invoicing: ["read"],
      scheduling: ["read", "create", "update"],
      shop: ["read"],
      documents: ["read", "create", "update"],
    },
  },
  {
    /**
     * Somebody who buys from this business, not somebody who works in it.
     *
     * Deliberately tiny, and it holds **no invoicing permission at all**.
     *
     * It granted `invoicing: ["read"]` until 2026-09-28, on the reasoning
     * written here — that seeing only your own invoices is row-level and
     * the portal enforces it by resolving the account to a contact. The
     * first half is true and the second described the wrong door. The
     * portal and the account page are reached by a 32-byte token with no
     * session and no permission check, so this grant did nothing for them.
     * What it did do was let anybody holding this policy call
     * `GET /api/invoices`, which scopes by organization and takes
     * `contactId` as a filter the *caller* supplies — so the role three
     * published pages describe as "their own invoices, nothing else" read
     * the whole business's invoice book.
     *
     * Nothing is lost by removing it. A customer's door is the token, and
     * a member who needs to read invoices in the product is a member of
     * staff, which is a different policy.
     */
    name: "customers",
    description:
      "A customer of the business. Their own invoices, through the link they were sent — nothing in the product itself.",
    permission: { ...LANDS },
  },
];

/** What department somebody is in. Attached to a group. */
/**
 * Working a counter, in three tiers.
 *
 * Nothing seeded here granted a single `pos` permission until 7 October 2026, so
 * on a business using the till the only person who could work it was the
 * instance owner. The till's own vocabulary assumed otherwise all along — the
 * drawer screen is written for "a counter shift" who sees the drawer and not its
 * expected total — and the permissions to express that existed; the policies did
 * not. A business that sets up a till and finds it single-user has the wrong
 * thing.
 *
 * Three tiers rather than two, because that is what the till's permissions
 * already describe and what a counter actually needs:
 *
 * - **Till** rings up sales and nothing else. No cancelling, no refunds, and no
 *   sight of what the drawer should hold.
 * - **Till supervisors** cancel a ticket and give money back. These are the two
 *   actions money leaves by, which is why they are a tier of their own rather
 *   than part of selling — the standard answer in this trade, and the reason our
 *   permission list separates them. They also `supervise`: the name a drawer
 *   records against a pay-out, a drop or a count somebody signs off.
 * - **Till managers** set the till up and may see the drawer's expected total,
 *   which is the one figure a blind count depends on nobody seeing.
 *
 * Cumulative, because a supervisor who cannot sell is no use on a counter.
 *
 * **`shop: ["read"]` is not optional.** The till's menu *is* the Shop's
 * catalogue: without it the screen is a refusal rather than a till, which is how
 * this gap was found — a role holding every `pos` permission opened the till and
 * was told it needed something else.
 *
 * Seeded on every instance, including the ones with no till. A permission for a
 * module that is not installed grants nothing, and the alternative — seeding
 * when the module arrives — is a mechanism that does not exist: `seedDefaults`
 * runs once per organization, before anybody buys anything.
 *
 * Which left every organization seeded before these existed without them, and
 * nothing that would ever add them: the marker said "seeded" and meant a list
 * that no longer was the list. `catchUpTill` below is the one catch-up.
 */
const COUNTER = {
  ...LANDS,
  // Reading the catalogue it sells from, and nothing else of the Shop's.
  shop: ["read"],
};

export const DEFAULT_TILL_POLICIES: DefaultPolicy[] = [
  {
    name: "till",
    description: "Rings up sales at the counter.",
    permission: { ...COUNTER, pos: ["read", "sell"] },
  },
  {
    name: "till supervisors",
    description: "Rings up sales, and cancels or refunds one.",
    permission: {
      ...COUNTER,
      pos: ["read", "sell", "void", "refund", "supervise"],
    },
  },
  {
    name: "till managers",
    description:
      "Sets the till up, and may see what the drawer is expected to hold.",
    permission: {
      ...COUNTER,
      pos: ["read", "sell", "void", "refund", "supervise", "manage"],
    },
  },
];

/**
 * Somebody on the job who books their own hours, and nothing more.
 *
 * The commonest person in Projects and the one no default described: they see
 * the work and fill in their timesheet, and plan nothing. Given to a person,
 * like the till's, and with no group of its own, because booking hours is not a
 * department. Seeded on every instance for the same reason the till's are; a
 * permission for a module that is not installed grants nothing.
 */
export const DEFAULT_PROJECTS_POLICIES: DefaultPolicy[] = [
  {
    name: "logs time",
    description: "Sees the jobs, and logs their own hours on them.",
    permission: { ...LANDS, projects: ["read", "log-time"] },
  },
];

export const DEFAULT_GROUP_POLICIES: DefaultPolicy[] = [
  {
    name: "sales",
    description: "Wins the work: the book of customers, quotes and invoices.",
    permission: {
      ...LANDS,
      crm: ["read", "create", "update"],
      invoicing: ["read", "create", "update", "send"],
      scheduling: ["read", "create", "update"],
      shop: ["read"],
      documents: ["read", "create"],
    },
  },
  {
    name: "marketing",
    description:
      "Talks to the market: the mailing list, customers and the shop.",
    permission: {
      ...LANDS,
      docs: ["read", "create", "update"],
      crm: ["read", "create", "update"],
      shop: ["read"],
      documents: ["read", "create"],
      // Writing a campaign and putting it in front of eleven thousand people
      // are different decisions; this department does the first.
      newsletter: ["read", "create", "update"],
      /**
       * Links are marketing's, and the domain is not.
       *
       * Writing a link is this department's daily work; pointing a company
       * domain at this instance is an act with DNS behind it and belongs to
       * whoever owns the domain.
       */
      links: ["read", "create", "update", "delete"],
      // Marketing's daily work, including the half that spends money.
      seo: ["read", "create", "update", "delete"],
    },
  },
  {
    /**
     * Whoever does the books.
     *
     * Read on the CRM, because an unpaid invoice is a conversation with a
     * person. Everything on the books, because that is the job.
     */
    name: "accounting",
    description: "Does the books: invoices, payments and the ledger.",
    permission: {
      ...LANDS,
      crm: ["read"],
      invoicing: ["read", "create", "update", "delete", "send"],
      bookkeeping: ["read", "create", "update", "delete"],
      /**
       * Sees what was paid, and pays nobody.
       *
       * The whole job is the books, and a payment out of the bank belongs on
       * them — so `read`. Sending one is a different decision, and a business
       * that wants its bookkeeper making it grants that deliberately.
       */
      payments: ["read"],
      reports: ["read"],
      settings: ["read"],
      scheduling: ["read"],
      shop: ["read"],
      documents: ["read"],
    },
  },
  {
    /**
     * Answers the phone, and can actually fix what is asked about.
     *
     * The diary in full, because moving an appointment is the commonest thing
     * anybody rings about; and orders they can update without being able to
     * change what one cost.
     */
    name: "customer service",
    description: "Answers the phone: the diary, orders, and who people are.",
    permission: {
      ...LANDS,
      crm: ["read", "create", "update"],
      invoicing: ["read"],
      scheduling: ["read", "create", "update", "delete"],
      shop: ["read", "update"],
      documents: ["read"],
    },
  },
];

/**
 * The groups a business starts with, and the policy each carries.
 *
 * Admins and Customers are a group *and* a user policy — a business puts its
 * owners in a group and hands the same access to one person directly, and
 * seeding two roles that mean the same thing would be two places to edit it.
 */
export const DEFAULT_GROUPS: {
  name: string;
  description: string;
  roles: string[];
}[] = [
  {
    name: "Admins",
    description: "Whoever runs this instance.",
    roles: ["admins"],
  },
  { name: "Sales", description: "Wins the work.", roles: ["sales"] },
  {
    name: "Marketing",
    description: "Talks to the market.",
    roles: ["marketing"],
  },
  { name: "Accounting", description: "Does the books.", roles: ["accounting"] },
  {
    name: "Customer Service",
    description: "Answers the phone.",
    roles: ["customer service"],
  },
  {
    name: "Customers",
    description: "People who buy from this business.",
    roles: ["customers"],
  },
  {
    /*
     * One group for the counter, not three.
     *
     * A group is what department somebody is in and a policy is how senior they
     * are, so the people on a counter are one department and the supervisor
     * standing behind them holds a policy — the same shape as Sales being a
     * group while Managers is a policy. Three groups for one counter would be
     * three places to move somebody between on a Tuesday.
     */
    name: "Till",
    description: "Works the counter.",
    roles: ["till"],
  },
];

/** "customer service" is what is stored; "Customer Service" is what is read. */
export function policyLabel(name: string): string {
  return name.replace(/\b[a-z]/g, (ch) => ch.toUpperCase());
}

/** Which of the seeded roles is meant for a person, and which for a group. */
export function policyKind(name: string): "user" | "group" | "custom" {
  if (DEFAULT_USER_POLICIES.some((p) => p.name === name)) return "user";
  if (DEFAULT_GROUP_POLICIES.some((p) => p.name === name)) return "group";
  // Given to a person, like a seniority: a counter shift and the supervisor
  // standing behind them are the same department.
  if (DEFAULT_TILL_POLICIES.some((p) => p.name === name)) return "user";
  if (DEFAULT_PROJECTS_POLICIES.some((p) => p.name === name)) return "user";
  return "custom";
}

/**
 * Puts the defaults in place, once, for an organization that has none.
 *
 * Once and permanently: the marker on the organization records that seeding
 * happened, so a business that threw away five of the six default groups does
 * not find them back tomorrow, and one that rewrote "Managers" does not have
 * the edit reverted. A "create anything missing" seed would do both, every
 * time it ran.
 */
export async function seedDefaults(
  organizationId: string,
  headers: Headers,
): Promise<{ seeded: boolean }> {
  /**
   * Once per organization, whatever else is happening.
   *
   * Two browser tabs opening the screen at the same moment would otherwise
   * both find nothing and both seed, and the second would collide on every
   * name — nine errors on a screen somebody has just opened.
   */
  return db.transaction(async (tx) => {
    await tx.execute(
      sql`select pg_advisory_xact_lock(hashtext(${`users:seed:${organizationId}`}))`,
    );

    const [org] = await tx
      .select({ seededAt: schema.organizations.accessSeededAt })
      .from(schema.organizations)
      .where(eq(schema.organizations.id, organizationId))
      .limit(1);
    if (!org) return { seeded: false };
    if (org.seededAt) {
      /*
       * Against the stamp as it was read, so a business several catch-ups
       * behind gets all of them on one visit. Stamped once, after all of
       * them, and only when none was refused: a catch-up that could not write
       * (the caller may not create roles) has to find the stamp still behind
       * it next time, and a later one moving it on would lose it for good.
       */
      const at = org.seededAt;
      let done = true;
      if (at < TILL_POLICIES_SHIPPED) {
        done = (await catchUpTill(tx, organizationId, headers)) && done;
      }
      if (at < PROJECTS_POLICIES_SHIPPED) {
        done = (await catchUpProjects(tx, organizationId, headers)) && done;
      }
      if (at < SUPERVISE_SHIPPED) {
        await catchUpSupervise(tx, organizationId);
      }
      // The latest cutoff, so every catch-up above ran inside this.
      if (at < ADMINS_RUN_PEOPLE_SHIPPED) {
        await catchUpAdmins(tx, organizationId);
        if (done) {
          await tx
            .update(schema.organizations)
            .set({ accessSeededAt: new Date() })
            .where(eq(schema.organizations.id, organizationId));
        }
      }
      return { seeded: false };
    }

    await createPolicies(organizationId, headers, [
      ...DEFAULT_USER_POLICIES,
      ...DEFAULT_GROUP_POLICIES,
      ...DEFAULT_TILL_POLICIES,
      ...DEFAULT_PROJECTS_POLICIES,
    ]);

    /**
     * Nothing was written, so nothing is marked as written.
     *
     * `createOrgRole` re-authorises the caller against `ac: ["create"]` on
     * their *own* role before it will write anything, and only the compiled
     * `admin` carries that statement — the seeded `admins` policy does not.
     * Every refusal lands in the `catch` above, which is right for the name
     * that was already taken and silently wrong for the caller who was not
     * allowed: the marker went down regardless, and "once and permanently"
     * meant a business left with no policies at all and no way to ask for
     * them again.
     *
     * Checked by reading rather than by counting the catches, so a partial
     * failure — some names taken, some refused — still counts as seeded and
     * is not re-run over a business's own edits. Zero rows is the only state
     * that can mean nothing happened.
     */
    const [any] = await tx
      .select({ role: schema.organizationRole.role })
      .from(schema.organizationRole)
      .where(eq(schema.organizationRole.organizationId, organizationId))
      .limit(1);
    if (!any) {
      console.error(
        `[users] could not seed the default access policies for ${organizationId} — the caller is not allowed to create roles here`,
      );
      return { seeded: false };
    }

    await createGroups(tx, organizationId, DEFAULT_GROUPS);

    await tx
      .update(schema.organizations)
      .set({ accessSeededAt: new Date() })
      .where(eq(schema.organizations.id, organizationId));

    return { seeded: true };
  });
}

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

/**
 * Each policy, unless the name is already somebody's.
 *
 * A name already taken is a business that got there first, which is the
 * outcome this wants anyway — and it is what keeps a policy an administrator
 * has edited exactly as they left it.
 */
async function createPolicies(
  organizationId: string,
  headers: Headers,
  policies: DefaultPolicy[],
) {
  for (const policy of policies) {
    await auth.api
      .createOrgRole({
        body: {
          organizationId,
          role: policy.name,
          permission: policy.permission,
        },
        headers,
      })
      .catch(() => undefined);
  }
}

/** Each group, unless one of that name is already there. */
async function createGroups(
  tx: Tx,
  organizationId: string,
  groups: typeof DEFAULT_GROUPS,
) {
  for (const group of groups) {
    const [exists] = await tx
      .select({ id: schema.userGroups.id })
      .from(schema.userGroups)
      .where(
        and(
          eq(schema.userGroups.organizationId, organizationId),
          eq(schema.userGroups.name, group.name),
        ),
      )
      .limit(1);
    if (exists) continue;

    await tx.insert(schema.userGroups).values({
      organizationId,
      name: group.name,
      description: group.description,
      roles: group.roles,
    });
  }
}

/**
 * When the till's policies reached a release: v1.12.1, 7 October 2026.
 *
 * An organization stamped before this was seeded from a list that did not
 * have them. One stamped after it was seeded from one that did, and has
 * whatever its administrator has since made of them.
 */
export const TILL_POLICIES_SHIPPED = new Date("2026-10-07T13:32:00Z");

/**
 * The till's policies and its group, for an organization seeded before them.
 *
 * Without this a business that had been using the till since September found
 * the counter single-user for good: the marker said its defaults were in
 * place, so nothing would ever put these three in. They arrive the same way
 * the first seed did, on the next visit to the screen, by name — anything
 * already called `till` or `Till` is the business's and is left alone.
 *
 * Then `seedDefaults` moves the stamp forward, which makes this once as well.
 * A business that deletes these afterwards has decided, and does not find them
 * back tomorrow. False when nothing could be written, which keeps the stamp
 * where it was: the caller was not allowed to create roles, and an
 * administrator opening the screen still can.
 */
async function catchUpTill(
  tx: Tx,
  organizationId: string,
  headers: Headers,
): Promise<boolean> {
  await createPolicies(organizationId, headers, DEFAULT_TILL_POLICIES);

  const names = DEFAULT_TILL_POLICIES.map((p) => p.name);
  const present = await tx
    .select({ role: schema.organizationRole.role })
    .from(schema.organizationRole)
    .where(eq(schema.organizationRole.organizationId, organizationId));
  if (!present.some((row) => names.includes(row.role))) return false;

  await createGroups(
    tx,
    organizationId,
    DEFAULT_GROUPS.filter((g) => g.roles.some((r) => names.includes(r))),
  );
  return true;
}

/**
 * When Projects' defaults were written: 9 October 2026.
 *
 * Not a release time, because it has to be no later than the first moment this
 * code can run anywhere: the catch-up stamps the organization with "now", and a
 * cutoff still in the future would find that stamp behind it and run again on
 * every visit, putting back a policy an administrator had just deleted.
 */
export const PROJECTS_POLICIES_SHIPPED = new Date("2026-10-09T13:30:00Z");

/**
 * Projects' defaults, for an organization seeded before them.
 *
 * Two halves. The "logs time" policy arrives the way the till's did, by name,
 * so one the business already has is left alone. Then Admins and Managers gain
 * their `projects` grant, and Executives read on everything it was missing,
 * but only where it cannot overwrite anybody's decision: a policy still under
 * its seeded name, and a resource it does not mention at all. One an
 * administrator has given or refused any access to is theirs, and a policy
 * they renamed or deleted is not looked for.
 *
 * Gated on the new policy being there afterwards, which is the evidence the
 * caller was allowed to create roles: a visitor who is not leaves the stamp
 * where it was and changes nothing, and an administrator opening the screen
 * still can; false says so. Then `seedDefaults` moves the stamp forward, which
 * makes this once.
 */
async function catchUpProjects(
  tx: Tx,
  organizationId: string,
  headers: Headers,
): Promise<boolean> {
  await createPolicies(organizationId, headers, DEFAULT_PROJECTS_POLICIES);

  const rows = await tx
    .select({
      id: schema.organizationRole.id,
      role: schema.organizationRole.role,
      permission: schema.organizationRole.permission,
    })
    .from(schema.organizationRole)
    .where(eq(schema.organizationRole.organizationId, organizationId));
  const names = DEFAULT_PROJECTS_POLICIES.map((p) => p.name);
  if (!rows.some((row) => names.includes(row.role))) return false;

  const grants: Record<string, Permissions> = {
    admins: { projects: PROJECTS_IN_FULL },
    managers: { projects: PROJECTS_FOR_MANAGERS },
    executives: READS_EVERYTHING,
  };
  for (const row of rows) {
    const grant = grants[row.role];
    if (!grant) continue;
    let permission: Permissions;
    try {
      permission = JSON.parse(row.permission) as Permissions;
    } catch {
      continue; // Not ours to repair, and not worth failing the screen over.
    }
    // Resource by resource: any key already there, even an empty one, is a
    // decision somebody made and stays as they made it.
    const missing = Object.entries(grant).filter(([r]) => !(r in permission));
    if (missing.length === 0) continue;
    await tx
      .update(schema.organizationRole)
      .set({
        permission: JSON.stringify({
          ...permission,
          ...Object.fromEntries(missing),
        }),
      })
      .where(eq(schema.organizationRole.id, row.id));
  }

  return true;
}

/**
 * When the till's `supervise` permission was added: 9 October 2026.
 *
 * Not a release time, for the reason `PROJECTS_POLICIES_SHIPPED` gives: the
 * catch-up stamps "now", and a cutoff still in the future would run it again
 * on every visit.
 */
export const SUPERVISE_SHIPPED = new Date("2026-10-09T14:30:00Z");

/** The seeded policies that supervise a counter. */
const SUPERVISING = ["till supervisors", "till managers"];

/**
 * `supervise` for the till's senior policies, on an organization seeded
 * before it existed.
 *
 * Only on a policy still under its seeded name, and only one that still
 * refunds: the drawer checks a supervisor by `refund` until it checks
 * `supervise`, so a policy that refunds already does everything this grants,
 * and one an administrator took `refund` (or the whole of `pos`) away from
 * has been decided about. A renamed or deleted policy is not looked for.
 *
 * Writes directly, so it needs nothing of the caller, and is safe to run
 * again: a policy that has `supervise` is passed over.
 */
async function catchUpSupervise(tx: Tx, organizationId: string) {
  const rows = await tx
    .select({
      id: schema.organizationRole.id,
      permission: schema.organizationRole.permission,
    })
    .from(schema.organizationRole)
    .where(
      and(
        eq(schema.organizationRole.organizationId, organizationId),
        inArray(schema.organizationRole.role, SUPERVISING),
      ),
    );
  for (const row of rows) {
    let permission: Permissions;
    try {
      permission = JSON.parse(row.permission) as Permissions;
    } catch {
      continue;
    }
    const pos = permission.pos;
    if (!Array.isArray(pos) || pos.includes("supervise")) continue;
    if (!pos.includes("refund")) continue;
    await tx
      .update(schema.organizationRole)
      .set({
        permission: JSON.stringify({
          ...permission,
          pos: [...pos, "supervise"],
        }),
      })
      .where(eq(schema.organizationRole.id, row.id));
  }
}

/**
 * When Admins gained Better Auth's people permissions, the till, memberships
 * and CRM automations: 12 October 2026.
 *
 * Not a release time, for the reason `PROJECTS_POLICIES_SHIPPED` gives.
 */
export const ADMINS_RUN_PEOPLE_SHIPPED = new Date("2026-10-12T17:00:00Z");

/** What the CRM grant on Admins was before it carried `manage`. */
const ADMINS_CRM_BEFORE = ["read", "create", "update", "delete"];

/**
 * What Admins gained, for an organization seeded before it.
 *
 * Only a policy still called `admins` that still changes settings: one an
 * administrator narrowed has been decided about. Resource by resource, as
 * `catchUpProjects` does, so a key already there stays as it was; and CRM's
 * `manage` only onto the grant exactly as it was seeded. Writes directly, so
 * it needs nothing of the caller, and is safe to run again.
 */
async function catchUpAdmins(tx: Tx, organizationId: string) {
  const [row] = await tx
    .select({
      id: schema.organizationRole.id,
      permission: schema.organizationRole.permission,
    })
    .from(schema.organizationRole)
    .where(
      and(
        eq(schema.organizationRole.organizationId, organizationId),
        eq(schema.organizationRole.role, "admins"),
      ),
    )
    .limit(1);
  if (!row) return;
  let permission: Permissions;
  try {
    permission = JSON.parse(row.permission) as Permissions;
  } catch {
    return;
  }
  if (!permission.settings?.includes("update")) return;
  const seeded = DEFAULT_USER_POLICIES.find((p) => p.name === "admins");
  const gained: Permissions = {
    ...RUNS_PEOPLE,
    pos: seeded?.permission.pos ?? [],
    subscriptions: seeded?.permission.subscriptions ?? [],
  };
  const missing = Object.entries(gained).filter(([r]) => !(r in permission));
  const crm = permission.crm;
  const crmAsSeeded =
    Array.isArray(crm) &&
    crm.length === ADMINS_CRM_BEFORE.length &&
    ADMINS_CRM_BEFORE.every((a) => crm.includes(a));
  if (missing.length === 0 && !crmAsSeeded) return;
  await tx
    .update(schema.organizationRole)
    .set({
      permission: JSON.stringify({
        ...permission,
        ...Object.fromEntries(missing),
        ...(crmAsSeeded ? { crm: [...ADMINS_CRM_BEFORE, "manage"] } : {}),
      }),
    })
    .where(eq(schema.organizationRole.id, row.id));
}
