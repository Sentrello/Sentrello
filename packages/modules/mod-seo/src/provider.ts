/**
 * Where the numbers come from.
 *
 * Everything this module shows — what a keyword is worth, where a site ranks,
 * who links to it — is bought from a search-data provider. There is no way
 * around that: nobody self-hosts Google's index.
 *
 * A business runs this one of two ways, and the module cannot tell which:
 *
 *  - **Sentrello SEO Cloud.** Nothing to sign up for, nothing to pay up
 *    front. Their instance asks ours, ours asks the provider, and the usage
 *    appears on their bill.
 *  - **Their own provider account.** They paste their credentials and the
 *    instance talks to the provider directly. Nothing about their work passes
 *    through us, and they pay the provider at cost.
 *
 * One contract, two implementations, chosen in the module's settings — the
 * same shape as the payment and banking providers, and for the same reason:
 * every screen and every job above this line works without knowing.
 *
 * **Every call reports what it cost.** On the Cloud that is how the meter
 * works. On a business's own account it is how they see what this module is
 * spending for them, which is the question anybody asks by the second week.
 */

export interface Cost {
  /**
   * What the provider charged, in millionths of a currency unit.
   *
   * Not cents. A single rank check costs $0.0006, and a product whose
   * smallest unit is a penny would record every one of them as zero and
   * present a business with a bill it cannot reconcile against anything.
   */
  micros: number;
}

/** Where and how a question is being asked. */
export interface Locale {
  /** A location code the provider understands, or a country code. */
  location: string;
  /** "en", "en-GB" — the language of the results wanted. */
  language: string;
  /** desktop | mobile — rankings differ, sometimes wildly. */
  device: "desktop" | "mobile";
}

export interface SerpResult {
  position: number;
  url: string;
  title: string | null;
  description: string | null;
  domain: string;
  /**
   * organic | featured-snippet | local-pack | video | ai-overview …
   *
   * Kept, because "position 1" means something different when the thing above
   * it is an AI answer that nobody scrolls past.
   */
  kind: string;
}

export interface Serp {
  keyword: string;
  checkedAt: Date;
  results: SerpResult[];
  /** Total results the engine claimed, where it said. */
  totalResults: number | null;
  cost: Cost;
}

export interface KeywordIdea {
  keyword: string;
  /** Searches a month, as the provider estimates it. */
  volume: number | null;
  /** 0–100. How hard the first page looks. */
  difficulty: number | null;
  /** What a click costs on ads, in micros — the honest proxy for value. */
  cpcMicros: number | null;
  /** informational | commercial | transactional | navigational */
  intent: string | null;
}

export interface KeywordIdeas {
  ideas: KeywordIdea[];
  cost: Cost;
}

export interface RankedKeyword {
  keyword: string;
  position: number;
  url: string;
  volume: number | null;
  /** Visits a month this ranking is estimated to bring. */
  trafficEstimate: number | null;
}

export interface DomainOverview {
  domain: string;
  organicKeywords: number | null;
  organicTrafficEstimate: number | null;
  topKeywords: RankedKeyword[];
  cost: Cost;
}

export interface Competitor {
  domain: string;
  /** How many keywords both sites rank for. */
  sharedKeywords: number;
  organicKeywords: number | null;
  organicTrafficEstimate: number | null;
}

export interface Competitors {
  competitors: Competitor[];
  cost: Cost;
}

export interface Backlink {
  fromUrl: string;
  toUrl: string;
  anchor: string | null;
  /** Whether it passes authority, which is most of what a link is worth. */
  followed: boolean;
  firstSeen: Date | null;
  lostAt: Date | null;
  /** The linking domain's own authority, 0–100. */
  domainRank: number | null;
}

export interface Backlinks {
  summary: {
    backlinks: number;
    referringDomains: number;
    domainRank: number | null;
    followedShare: number | null;
  };
  links: Backlink[];
  cost: Cost;
}

export interface AuditIssue {
  url: string;
  /** A stable code, so the same problem is the same row next week. */
  code: string;
  /** error | warning | notice — what it costs to ignore. */
  severity: string;
  detail: string | null;
}

export interface AuditPage {
  url: string;
  statusCode: number | null;
  title: string | null;
  /** How long the page took, in milliseconds. */
  loadMs: number | null;
  wordCount: number | null;
}

export interface Audit {
  /** Given back by the provider; polled until it finishes. */
  reference: string;
  finished: boolean;
  crawledPages: number;
  pages: AuditPage[];
  issues: AuditIssue[];
  cost: Cost;
}

export interface AiMention {
  /** The model that was asked. */
  model: string;
  prompt: string;
  /** Whether the business was mentioned in the answer at all. */
  mentioned: boolean;
  /** Where in the answer, if it was — first is worth more than fifth. */
  position: number | null;
  /** Pages the model cited, which is where the mention came from. */
  citations: string[];
  answer: string | null;
}

export interface AiVisibility {
  mentions: AiMention[];
  cost: Cost;
}

/**
 * What every source of search data has to do.
 *
 * Deliberately narrow. Each of these is a question a business asks in words —
 * "where do I rank", "who links to me", "what should I write about" — rather
 * than a wrapper around one vendor's endpoint list. A second provider, if one
 * is ever added, implements these seven and nothing above this line changes.
 */
export interface SeoProvider {
  readonly id: string;
  /** For the screen: what this source can and cannot do. */
  capabilities(): {
    name: string;
    aiVisibility: boolean;
    siteAudit: boolean;
    /** Whether usage is billed by us or by the provider directly. */
    billedByUs: boolean;
  };

  serp(keyword: string, locale: Locale): Promise<Serp>;
  keywordIdeas(
    seed: string,
    locale: Locale,
    limit: number,
  ): Promise<KeywordIdeas>;
  domainOverview(domain: string, locale: Locale): Promise<DomainOverview>;
  competitors(
    domain: string,
    locale: Locale,
    limit: number,
  ): Promise<Competitors>;
  backlinks(target: string, limit: number): Promise<Backlinks>;

  /** Site audits are slow, so they are started and then collected. */
  startAudit(
    url: string,
    maxPages: number,
  ): Promise<{ reference: string; cost: Cost }>;
  collectAudit(reference: string): Promise<Audit>;

  aiVisibility?(prompts: string[], models: string[]): Promise<AiVisibility>;

  /**
   * Who the account belongs to, what is in it, and what it is subscribed to.
   *
   * Optional because it is a provider-account question and Sentrello SEO
   * Cloud answers a different one — there is no customer account on the other
   * side of it, only ours.
   */
  account?(): Promise<Account>;
}

/**
 * What an account looks like from outside.
 *
 * Two of these matter beyond "the password is right": backlinks and AI
 * visibility are sold as subscriptions rather than per call, so credentials
 * can be perfectly valid and half this module still fail — later, in a
 * nightly job, on a screen nobody is looking at. Asked at the moment somebody
 * connects, it is a sentence on the settings screen instead.
 */
export interface Account {
  login: string;
  balanceMicros: number;
  /** ISO dates, or null where there is no subscription. */
  backlinksUntil: string | null;
  aiVisibilityUntil: string | null;
}

/** A currency figure in micros, from a provider's decimal string or number. */
export function micros(value: unknown): number {
  const amount = typeof value === "number" ? value : Number(value ?? 0);
  if (!Number.isFinite(amount)) return 0;
  return Math.round(amount * 1_000_000);
}

/**
 * The domain part of a URL, for grouping results.
 *
 * `www.` is dropped: a business ranking at `www.acme.com` and `acme.com` is
 * ranking once, and a competitor list that shows both is a list somebody has
 * to clean up by hand every time they read it.
 */
export function domainOf(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./, "").toLowerCase();
  } catch {
    return "";
  }
}
