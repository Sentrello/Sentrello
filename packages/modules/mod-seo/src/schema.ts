import { organizations } from "@sentrello/db";
import {
  boolean,
  index,
  integer,
  jsonb,
  pgSchema,
  text,
  timestamp,
  unique,
  uuid,
} from "@sentrello/db/orm";

/**
 * The module's own Postgres schema.
 *
 * `seo.keywords` rather than `seo_keywords`, and no argument with any other
 * module about a noun as ordinary as "projects", "issues" or "reports" —
 * three words that already mean something else elsewhere in the product.
 */
export const seo = pgSchema("seo");

/**
 * How this business gets its search data, and what it has spent.
 *
 * One row per business. The credentials are sealed and never returned; what a
 * screen sees is which source is in use and whether it is configured.
 */
export const settings = seo.table("settings", {
  organizationId: text("organization_id")
    .primaryKey()
    .references(() => organizations.id, { onDelete: "cascade" }),
  /**
   * cloud | own
   *
   * `cloud` is Sentrello SEO Cloud: nothing to sign up for, usage on the
   * Sentrello bill. `own` is the business's own provider account: nothing
   * about their work passes through us and they pay the provider directly.
   */
  source: text("source").notNull().default("cloud"),
  /** Sealed. Only meaningful when `source` is `own`. */
  providerLogin: text("provider_login"),
  providerPassword: text("provider_password"),
  /** Confirmed against the provider before it was saved. */
  verifiedAt: timestamp("verified_at"),
  /** Where results are wanted, when nothing more specific is said. */
  defaultLocation: text("default_location").notNull().default("United States"),
  defaultLanguage: text("default_language").notNull().default("en"),
  /**
   * What this business is prepared to spend a month, in micros.
   *
   * Nought is no limit. It is checked before every paid call, because the
   * failure it prevents — a mistyped rank-tracking schedule quietly spending
   * a thousand dollars overnight — is not one anybody notices in time.
   */
  monthlyCapMicros: integer("monthly_cap_micros").notNull().default(0),
  /**
   * The key an AI agent connects with, sealed.
   *
   * A business points its own agent at this instance and the agent reads what
   * the module knows: the projects, the keywords and where they rank, the
   * competitors, the audits, what has been spent. One key per business,
   * issued from the settings screen, shown once and reissued rather than
   * recovered — a key that can be read back is one that leaks from a screen
   * left open.
   *
   * Null means no agent may connect, which is where every instance starts.
   */
  agentKey: text("agent_key"),
  /** When it was issued, so the screen can say how old the live one is. */
  agentKeyIssuedAt: timestamp("agent_key_issued_at"),
  /**
   * Whether an agent may buy anything, as opposed to reading what is here.
   *
   * Off, and off is the default that matters. Everything this module buys is
   * bought from a provider that charges per call, and a screen asks a person
   * before it spends — an agent cannot be asked. With this on, the monthly
   * cap is the only thing between an agent in a loop and a bill, and the cap
   * is enforced in `spend` for every caller alike.
   */
  agentMaySpend: boolean("agent_may_spend").notNull().default(false),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
});

/**
 * A site being worked on.
 *
 * Called a project because for a single business it is "our website" and for
 * an agency it is a client — and the agency case is the one that decides the
 * shape. Everything a business tracks hangs off one of these, so an agency's
 * twenty clients never see each other's keywords and a report is per project
 * without anybody having to filter.
 */
export const projects = seo.table(
  "projects",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    /** The site itself, without a scheme. */
    domain: text("domain").notNull(),
    /** The CRM contact this is for, where an agency has one. */
    contactId: uuid("contact_id"),
    location: text("location"),
    language: text("language"),
    /** desktop | mobile — which rankings this project cares about. */
    device: text("device").notNull().default("desktop"),
    /**
     * Whether the link profile and the AI answers are checked on a schedule.
     *
     * `off`, `monthly` or `weekly`, and off is the default on purpose. Both
     * of these are bought per check from the provider, and everything else
     * here that spends asks a person first; a schedule is a standing
     * instruction to spend, so it has to be given deliberately rather than
     * inherited by every site somebody adds.
     *
     * They are separate because the prices are nothing alike. A link check is
     * pennies and a month apart is often enough to see a trend; asking four
     * models a dozen questions is the dearest thing in the module, and a
     * business may well want the first and not the second.
     *
     * Rank tracking is not here — it already has its own cadence per keyword,
     * which is the right grain for the thing you track two hundred of.
     */
    linkCadence: text("link_cadence").notNull().default("off"),
    aiCadence: text("ai_cadence").notNull().default("off"),
    archivedAt: timestamp("archived_at"),
    createdAt: timestamp("created_at").notNull().defaultNow(),
  },
  (t) => [
    index("projects_org_idx").on(t.organizationId),
    unique("projects_org_domain").on(t.organizationId, t.domain, t.name),
  ],
);

/** A keyword somebody is watching, or has saved to think about. */
export const keywords = seo.table(
  "keywords",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    projectId: uuid("project_id").notNull(),
    keyword: text("keyword").notNull(),
    /**
     * Whether its position is checked on a schedule.
     *
     * Saved and tracked are different things: a business researches two
     * hundred keywords and tracks fifteen, and tracking all of them would cost
     * money every day for a list nobody reads.
     */
    tracked: boolean("tracked").notNull().default(false),
    /** daily | weekly | monthly — how often, when tracked. */
    cadence: text("cadence").notNull().default("weekly"),
    /** What the provider last said it is worth, cached from research. */
    volume: integer("volume"),
    difficulty: integer("difficulty"),
    cpcMicros: integer("cpc_micros"),
    intent: text("intent"),
    /** Where somebody put it while thinking. */
    tag: text("tag"),
    /**
     * Which page this ought to be written for.
     *
     * The name of the group it clustered into — the highest-volume phrase in
     * it, which is what the page would be built around. Null until somebody
     * clusters, and rewritten whenever they do.
     */
    cluster: text("cluster"),
    createdAt: timestamp("created_at").notNull().defaultNow(),
  },
  (t) => [
    index("keywords_project_idx").on(t.projectId),
    index("keywords_tracked_idx").on(t.tracked),
    unique("keywords_project_keyword").on(t.projectId, t.keyword),
  ],
);

/**
 * Where a keyword stood on a day.
 *
 * One row per keyword per check, kept for ever. The whole value of rank
 * tracking is the shape of the line, and a table that rolled up last year
 * would be a product that cannot answer "was this better before the redesign".
 */
export const rankings = seo.table(
  "rankings",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    keywordId: uuid("keyword_id").notNull(),
    checkedAt: timestamp("checked_at").notNull().defaultNow(),
    /** Null means not in the results at all, which is not the same as 100. */
    position: integer("position"),
    url: text("url"),
    /** What kind of result it was — an AI answer is not a blue link. */
    kind: text("kind"),
    /** The top of the page as it stood, so a fall can be explained. */
    topResults:
      jsonb("top_results").$type<
        { position: number; domain: string; url: string; kind: string }[]
      >(),
  },
  (t) => [
    index("rankings_keyword_idx").on(t.keywordId, t.checkedAt),
    index("rankings_org_idx").on(t.organizationId, t.checkedAt),
  ],
);

/** A crawl of a site, and what it found. */
export const audits = seo.table(
  "audits",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    projectId: uuid("project_id").notNull(),
    /** The provider's own id for the crawl, polled until it finishes. */
    reference: text("reference"),
    startedAt: timestamp("started_at").notNull().defaultNow(),
    finishedAt: timestamp("finished_at"),
    maxPages: integer("max_pages").notNull().default(100),
    crawledPages: integer("crawled_pages").notNull().default(0),
    /** Counts by severity, so a list can be sorted without reading it all. */
    errors: integer("errors").notNull().default(0),
    warnings: integer("warnings").notNull().default(0),
    notices: integer("notices").notNull().default(0),
    lastError: text("last_error"),
  },
  (t) => [index("audits_project_idx").on(t.projectId, t.startedAt)],
);

/**
 * One thing wrong with one page, found by one crawl.
 *
 * Keyed to its audit since 2026-09-28. It carries no `organization_id` — it
 * belongs to the audit, and the audit belongs to the business — so the sweep
 * that keyed every business table to `organizations` on the 27th passed it
 * over, and with no key to the audit either, closing a business deleted the
 * crawls and left the findings: rows pointing at an audit id that resolves to
 * nothing, reachable by no query and invisible to any sweep that walks by
 * organization. On a site with real problems that is thousands of rows per
 * crawl.
 */
export const auditIssues = seo.table(
  "audit_issues",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    auditId: uuid("audit_id")
      .notNull()
      .references(() => audits.id, { onDelete: "cascade" }),
    url: text("url").notNull(),
    code: text("code").notNull(),
    severity: text("severity").notNull(),
    detail: text("detail"),
  },
  (t) => [index("audit_issues_audit_idx").on(t.auditId, t.severity)],
);

/**
 * What the backlink profile looked like on a day.
 *
 * A snapshot rather than every link for ever: a site with forty thousand
 * backlinks would be forty thousand rows a week, and the question a business
 * asks is whether the number is going up. Individual links are fetched when
 * somebody opens the screen.
 */
export const backlinkSnapshots = seo.table(
  "backlink_snapshots",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    projectId: uuid("project_id").notNull(),
    takenAt: timestamp("taken_at").notNull().defaultNow(),
    backlinks: integer("backlinks").notNull().default(0),
    referringDomains: integer("referring_domains").notNull().default(0),
    domainRank: integer("domain_rank"),
    /** 0–10000 basis points, because it is a proportion and floats drift. */
    followedShareBp: integer("followed_share_bp"),
  },
  (t) => [index("backlink_snapshots_project_idx").on(t.projectId, t.takenAt)],
);

/**
 * Whether the machines mention you.
 *
 * A newer question than ranking and, for some businesses, already the more
 * important one: a person who asks an assistant for a plumber never sees a
 * results page at all. Kept per prompt per model, because "are we mentioned"
 * has a different answer for each.
 */
export const aiPrompts = seo.table(
  "ai_prompts",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    projectId: uuid("project_id").notNull(),
    prompt: text("prompt").notNull(),
    /** What counts as a mention — usually the business's name. */
    brand: text("brand"),
    active: boolean("active").notNull().default(true),
    createdAt: timestamp("created_at").notNull().defaultNow(),
  },
  (t) => [
    index("ai_prompts_project_idx").on(t.projectId),
    unique("ai_prompts_project_prompt").on(t.projectId, t.prompt),
  ],
);

export const aiMentions = seo.table(
  "ai_mentions",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    promptId: uuid("prompt_id").notNull(),
    model: text("model").notNull(),
    checkedAt: timestamp("checked_at").notNull().defaultNow(),
    mentioned: boolean("mentioned").notNull().default(false),
    position: integer("position"),
    citations: jsonb("citations").$type<string[]>(),
    answer: text("answer"),
  },
  (t) => [index("ai_mentions_prompt_idx").on(t.promptId, t.checkedAt)],
);

/**
 * Every paid call, and what it cost.
 *
 * Written whichever source is in use. On the Cloud it is what a business is
 * billed; on their own account it is what the provider charged them — and
 * either way it is the answer to "what is this module spending", which is the
 * question everybody asks in the second week and no SEO tool answers.
 *
 * It is also what the monthly cap is checked against, so it cannot be a log
 * somebody switches off.
 */
export const usage = seo.table(
  "usage",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    projectId: uuid("project_id"),
    at: timestamp("at").notNull().defaultNow(),
    /** serp | keyword-ideas | domain-overview | competitors | backlinks | audit | ai */
    operation: text("operation").notNull(),
    /** What was charged, in micros. A rank check is 780 of them. */
    costMicros: integer("cost_micros").notNull().default(0),
    /** cloud | own — so a business that switched can see both halves. */
    source: text("source").notNull(),
    detail: text("detail"),
  },
  (t) => [
    index("usage_org_idx").on(t.organizationId, t.at),
    index("usage_project_idx").on(t.projectId, t.at),
  ],
);

/**
 * A report an agency sends a client.
 *
 * Rendered from the data at the moment it is made and then kept, because a
 * report is a statement about a month and must not change when next month's
 * rankings arrive. The token is what lets a client open it without an account.
 */
export const reports = seo.table(
  "reports",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    projectId: uuid("project_id").notNull(),
    title: text("title").notNull(),
    /** The period it covers. */
    fromDate: timestamp("from_date").notNull(),
    toDate: timestamp("to_date").notNull(),
    /** The figures, frozen. */
    content: jsonb("content").$type<Record<string, unknown>>(),
    /**
     * The address a client opens, if it was shared.
     *
     * Null until somebody shares it, so a draft report is not reachable by
     * anybody who guesses a uuid.
     */
    shareToken: text("share_token"),
    createdBy: text("created_by"),
    createdAt: timestamp("created_at").notNull().defaultNow(),
  },
  (t) => [
    index("reports_project_idx").on(t.projectId, t.createdAt),
    unique("reports_share_token").on(t.shareToken),
  ],
);
