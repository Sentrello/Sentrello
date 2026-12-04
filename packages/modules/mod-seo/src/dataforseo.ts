import {
  type Account,
  type Audit,
  type Backlinks,
  type Competitors,
  type Cost,
  type DomainOverview,
  type KeywordIdeas,
  type Locale,
  type SeoProvider,
  type Serp,
  domainOf,
  micros,
} from "./provider";

/**
 * The provider, spoken to directly.
 *
 * Used when a business has its own account with them. Their instance calls the
 * provider, the provider bills them, and nothing about what they are looking
 * up passes through us — which is the whole reason this half exists.
 *
 * The same class is what Sentrello SEO Cloud runs behind its own door, so
 * there is one implementation of every endpoint rather than two that drift.
 */
export interface Credentials {
  login: string;
  password: string;
}

const BASE = () =>
  process.env.DATAFORSEO_API_BASE ?? "https://api.dataforseo.com";

export class DataForSeo implements SeoProvider {
  readonly id = "dataforseo";

  constructor(private readonly credentials: Credentials) {}

  capabilities() {
    return {
      name: "DataForSEO",
      aiVisibility: true,
      siteAudit: true,
      // Their own account, their own bill.
      billedByUs: false,
    };
  }

  /**
   * One request, with the cost read off the reply.
   *
   * Every endpoint returns `cost` at the top level, and it is the actual money
   * spent rather than a rate card — which matters, because the same call costs
   * different amounts depending on how many rows came back.
   */
  private async call(
    path: string,
    body: unknown,
  ): Promise<{
    task: Record<string, unknown>;
    cost: Cost;
  }> {
    const auth = Buffer.from(
      `${this.credentials.login}:${this.credentials.password}`,
    ).toString("base64");

    const res = await fetch(`${BASE()}${path}`, {
      method: "POST",
      headers: {
        authorization: `Basic ${auth}`,
        "content-type": "application/json",
      },
      body: JSON.stringify([body]),
      // Thirty seconds: this asks a search engine for real work, and the
      // slowest of these genuinely takes that long. A deadline all the
      // same — a call that is accepted and never answered waits for ever,
      // and a request is waiting on this one.
      signal: AbortSignal.timeout(30_000),
    });

    const payload = (await res.json().catch(() => ({}))) as {
      status_code?: number;
      status_message?: string;
      cost?: number;
      tasks?: {
        status_code?: number;
        status_message?: string;
        cost?: number;
        result?: unknown;
      }[];
    };

    if (!res.ok || (payload.status_code ?? 0) >= 40000) {
      /**
       * Their words, not ours.
       *
       * "Invalid location" is something a person can act on; "the search data
       * provider returned an error" sends them to support. The status code is
       * kept on the front so it can be looked up.
       */
      throw new Error(
        `${payload.status_code ?? res.status}: ${payload.status_message ?? "the search data provider refused the request"}`,
      );
    }

    const task = payload.tasks?.[0];
    if (!task || (task.status_code ?? 0) >= 40000) {
      throw new Error(
        `${task?.status_code ?? "no task"}: ${task?.status_message ?? "the search data provider returned nothing"}`,
      );
    }

    return {
      task: task as Record<string, unknown>,
      // The task's own cost where it has one, else the envelope's.
      cost: { micros: micros(task.cost ?? payload.cost ?? 0) },
    };
  }

  /**
   * The account itself, which costs nothing to ask about.
   *
   * The one free endpoint the provider sells, and the right way to check a
   * password: verifying by asking for real data charges a business for the
   * privilege of typing their credentials correctly. It also answers the
   * question that actually bites — backlinks and AI visibility are sold as
   * subscriptions, so credentials can be valid while half this module cannot
   * work, and a business deserves to be told that while they are looking at
   * the screen rather than a fortnight later.
   *
   * A GET, alone among everything here, which is why it does not go through
   * `call`.
   */
  async account(): Promise<Account> {
    const auth = Buffer.from(
      `${this.credentials.login}:${this.credentials.password}`,
    ).toString("base64");

    const res = await fetch(`${BASE()}/v3/appendix/user_data`, {
      headers: { authorization: `Basic ${auth}` },
      signal: AbortSignal.timeout(15_000),
    });

    const payload = (await res.json().catch(() => ({}))) as {
      status_code?: number;
      status_message?: string;
      tasks?: {
        status_code?: number;
        status_message?: string;
        result?: {
          login?: string;
          money?: { balance?: number };
          backlinks_subscription_expiry_date?: string | null;
          llm_mentions_subscription_expiry_date?: string | null;
        }[];
      }[];
    };

    if (!res.ok || (payload.status_code ?? 0) >= 40000) {
      // Their words, not ours: "invalid credentials" is something a person
      // can act on.
      throw new Error(
        `${payload.status_code ?? res.status}: ${payload.status_message ?? "the search data provider refused the credentials"}`,
      );
    }

    const task = payload.tasks?.[0];
    if (!task || (task.status_code ?? 0) >= 40000) {
      throw new Error(
        `${task?.status_code ?? "no task"}: ${task?.status_message ?? "the search data provider returned nothing"}`,
      );
    }

    const found = task.result?.[0];
    return {
      login: String(found?.login ?? this.credentials.login),
      balanceMicros: micros(found?.money?.balance ?? 0),
      backlinksUntil: found?.backlinks_subscription_expiry_date ?? null,
      aiVisibilityUntil: found?.llm_mentions_subscription_expiry_date ?? null,
    };
  }

  async serp(keyword: string, locale: Locale): Promise<Serp> {
    const { task, cost } = await this.call(
      "/v3/serp/google/organic/live/advanced",
      {
        keyword,
        location_name: locale.location,
        language_code: locale.language,
        device: locale.device,
      },
    );

    const first = (
      task.result as { items?: unknown[]; se_results_count?: number }[]
    )?.[0];
    const items = (first?.items ?? []) as Record<string, unknown>[];

    return {
      keyword,
      checkedAt: new Date(),
      totalResults: first?.se_results_count ?? null,
      results: items
        .filter((item) => typeof item.url === "string")
        .map((item) => ({
          position: Number(item.rank_absolute ?? item.rank_group ?? 0),
          url: String(item.url),
          title: text(item.title),
          description: text(item.description),
          domain: domainOf(String(item.url)),
          /**
           * The kind of result, kept as the provider names it.
           *
           * "Position 1" means something different when the thing above it is
           * an AI answer nobody scrolls past, and a table that flattened them
           * all to "organic" would hide the change everybody is worried about.
           */
          kind: String(item.type ?? "organic"),
        })),
      cost,
    };
  }

  async keywordIdeas(
    seed: string,
    locale: Locale,
    limit: number,
  ): Promise<KeywordIdeas> {
    const { task, cost } = await this.call(
      "/v3/dataforseo_labs/google/keyword_ideas/live",
      {
        keywords: [seed],
        location_name: locale.location,
        language_code: locale.language,
        limit,
      },
    );

    const first = (task.result as { items?: unknown[] }[])?.[0];
    const items = (first?.items ?? []) as Record<string, unknown>[];

    return {
      ideas: items.map((item) => {
        const info = (item.keyword_info ?? {}) as Record<string, unknown>;
        const properties = (item.keyword_properties ?? {}) as Record<
          string,
          unknown
        >;
        const intent = (item.search_intent_info ?? {}) as Record<
          string,
          unknown
        >;
        return {
          keyword: String(item.keyword ?? ""),
          volume: number(info.search_volume),
          difficulty: number(properties.keyword_difficulty),
          cpcMicros:
            info.cpc === null || info.cpc === undefined
              ? null
              : micros(info.cpc),
          intent: text(intent.main_intent),
        };
      }),
      cost,
    };
  }

  async domainOverview(
    domain: string,
    locale: Locale,
  ): Promise<DomainOverview> {
    const { task, cost } = await this.call(
      "/v3/dataforseo_labs/google/ranked_keywords/live",
      {
        target: domain,
        location_name: locale.location,
        language_code: locale.language,
        limit: 100,
        order_by: ["ranked_serp_element.serp_item.etv,desc"],
      },
    );

    const first = (
      task.result as {
        items?: unknown[];
        total_count?: number;
        metrics?: Record<string, unknown>;
      }[]
    )?.[0];
    const items = (first?.items ?? []) as Record<string, unknown>[];

    return {
      domain,
      organicKeywords: first?.total_count ?? null,
      organicTrafficEstimate: number(
        (first?.metrics as Record<string, Record<string, unknown>> | undefined)
          ?.organic?.etv,
      ),
      topKeywords: items.map((item) => {
        const element = (item.ranked_serp_element ?? {}) as Record<
          string,
          unknown
        >;
        const serpItem = (element.serp_item ?? {}) as Record<string, unknown>;
        const info = ((item.keyword_data ?? {}) as Record<string, unknown>)
          .keyword_info as Record<string, unknown> | undefined;
        return {
          keyword: String(
            ((item.keyword_data ?? {}) as Record<string, unknown>).keyword ??
              "",
          ),
          position: Number(serpItem.rank_absolute ?? 0),
          url: String(serpItem.url ?? ""),
          volume: number(info?.search_volume),
          trafficEstimate: number(serpItem.etv),
        };
      }),
      cost,
    };
  }

  async competitors(
    domain: string,
    locale: Locale,
    limit: number,
  ): Promise<Competitors> {
    const { task, cost } = await this.call(
      "/v3/dataforseo_labs/google/competitors_domain/live",
      {
        target: domain,
        location_name: locale.location,
        language_code: locale.language,
        limit,
      },
    );

    const first = (task.result as { items?: unknown[] }[])?.[0];
    const items = (first?.items ?? []) as Record<string, unknown>[];

    return {
      competitors: items
        // The site itself always comes back first in its own competitor list.
        .filter(
          (item) =>
            domainOf(`https://${item.domain}`) !==
            domainOf(`https://${domain}`),
        )
        .map((item) => {
          const metrics = ((item.metrics ?? {}) as Record<string, unknown>)
            .organic as Record<string, unknown> | undefined;
          return {
            domain: String(item.domain ?? ""),
            sharedKeywords: Number(item.intersections ?? 0),
            organicKeywords: number(metrics?.count),
            organicTrafficEstimate: number(metrics?.etv),
          };
        }),
      cost,
    };
  }

  async backlinks(target: string, limit: number): Promise<Backlinks> {
    const [summary, list] = await Promise.all([
      this.call("/v3/backlinks/summary/live", { target }),
      this.call("/v3/backlinks/backlinks/live", { target, limit }),
    ]);

    const overview =
      (summary.task.result as Record<string, unknown>[])?.[0] ?? {};
    const first = (list.task.result as { items?: unknown[] }[])?.[0];
    const items = (first?.items ?? []) as Record<string, unknown>[];

    const backlinkCount = Number(overview.backlinks ?? 0);
    const nofollow = Number(overview.backlinks_nofollow ?? 0);

    return {
      summary: {
        backlinks: backlinkCount,
        referringDomains: Number(overview.referring_domains ?? 0),
        domainRank: number(overview.rank),
        /**
         * The share that passes authority.
         *
         * Null rather than 1 when the provider did not say: a business shown
         * "100% followed" for a site whose links are mostly nofollow would
         * make a decision on a number nobody produced.
         */
        followedShare:
          backlinkCount > 0 && overview.backlinks_nofollow !== undefined
            ? Math.max(0, 1 - nofollow / backlinkCount)
            : null,
      },
      links: items.map((item) => ({
        fromUrl: String(item.url_from ?? ""),
        toUrl: String(item.url_to ?? ""),
        anchor: text(item.anchor),
        // A nofollow link still counts as a mention and still sends people;
        // it just does not pass authority, which is most of its value.
        followed: item.dofollow === true,
        firstSeen: date(item.first_seen),
        lostAt: date(item.lost_date),
        domainRank: number(item.domain_from_rank),
      })),
      // Two calls, so two costs.
      cost: { micros: summary.cost.micros + list.cost.micros },
    };
  }

  async startAudit(
    url: string,
    maxPages: number,
  ): Promise<{ reference: string; cost: Cost }> {
    const { task, cost } = await this.call("/v3/on_page/task_post", {
      target: domainOf(url) || url,
      max_crawl_pages: maxPages,
      // Off: rendering every page costs thirty-four times as much, and the
      // problems this finds are in the HTML.
      enable_javascript: false,
      load_resources: false,
    });
    return { reference: String(task.id ?? ""), cost };
  }

  async collectAudit(reference: string): Promise<Audit> {
    const summary = await this.call("/v3/on_page/summary/task_get", {
      id: reference,
    });
    const first = (summary.task.result as Record<string, unknown>[])?.[0] ?? {};
    const crawl = (first.crawl_progress ?? "") as string;
    const finished = crawl === "finished";

    if (!finished) {
      return {
        reference,
        finished: false,
        crawledPages: Number(
          first.crawl_status
            ? ((first.crawl_status as Record<string, unknown>).pages_crawled ??
                0)
            : 0,
        ),
        pages: [],
        issues: [],
        cost: summary.cost,
      };
    }

    const pages = await this.call("/v3/on_page/pages", {
      id: reference,
      limit: 1000,
    });
    const pageResult = (pages.task.result as { items?: unknown[] }[])?.[0];
    const items = (pageResult?.items ?? []) as Record<string, unknown>[];

    const issues: Audit["issues"] = [];
    const crawled: Audit["pages"] = [];

    for (const item of items) {
      const url = String(item.url ?? "");
      const meta = (item.meta ?? {}) as Record<string, unknown>;
      const timing = (item.page_timing ?? {}) as Record<string, unknown>;
      crawled.push({
        url,
        statusCode: number(item.status_code),
        title: text(meta.title),
        loadMs: number(timing.dom_complete),
        wordCount: number(
          meta.content
            ? (meta.content as Record<string, unknown>).plain_text_word_count
            : null,
        ),
      });

      /**
       * The checks the provider already ran, turned into rows.
       *
       * Their `checks` object is a map of name to boolean where true means the
       * problem is present. Reading it rather than re-deriving anything keeps
       * this from becoming a second, worse crawler.
       */
      const checks = (item.checks ?? {}) as Record<string, unknown>;
      for (const [code, present] of Object.entries(checks)) {
        if (present !== true) continue;
        const severity = SEVERITY[code];
        if (!severity) continue;
        issues.push({ url, code, severity, detail: null });
      }
    }

    return {
      reference,
      finished: true,
      crawledPages: crawled.length,
      pages: crawled,
      issues,
      cost: { micros: summary.cost.micros + pages.cost.micros },
    };
  }

  async aiVisibility(prompts: string[], models: string[]) {
    const mentions: Awaited<
      ReturnType<NonNullable<SeoProvider["aiVisibility"]>>
    >["mentions"] = [];
    let total = 0;

    /**
     * One call per prompt per model, because that is what is being measured.
     *
     * Asking one model five questions and asking five models one question are
     * different facts about a business, and batching them would lose which
     * answer came from where.
     */
    for (const model of models) {
      for (const prompt of prompts) {
        const { task, cost } = await this.call(
          "/v3/ai_optimization/chat_gpt/llm_responses/live",
          { user_prompt: prompt, model_name: model, web_search: true },
        );
        total += cost.micros;

        const first = (task.result as { items?: unknown[] }[])?.[0];
        const items = (first?.items ?? []) as Record<string, unknown>[];
        const answer = items
          .map((item) =>
            text(
              ((item.sections ?? []) as Record<string, unknown>[])
                .map((section) => text(section.text) ?? "")
                .join("\n"),
            ),
          )
          .filter(Boolean)
          .join("\n");

        const citations = items.flatMap((item) =>
          (((item.sections ?? []) as Record<string, unknown>[]) ?? []).flatMap(
            (section) =>
              (((section.annotations ?? []) as Record<string, unknown>[]) ?? [])
                .map((annotation) => text(annotation.url))
                .filter((url): url is string => Boolean(url)),
          ),
        );

        mentions.push({
          model,
          prompt,
          // Filled in by the caller, which knows the brand being looked for.
          mentioned: false,
          position: null,
          citations,
          answer: answer || null,
        });
      }
    }

    return { mentions, cost: { micros: total } };
  }
}

/**
 * Which crawl findings are worth telling somebody about, and how loudly.
 *
 * The provider reports well over a hundred checks. Most are notices nobody
 * acts on, and a list of a hundred problems is a list that gets closed. These
 * are the ones that change whether a page ranks or whether a person can read
 * it.
 */
const SEVERITY: Record<string, string> = {
  no_title: "error",
  no_description: "warning",
  duplicate_title_tag: "error",
  duplicate_meta_tags: "warning",
  title_too_long: "notice",
  title_too_short: "notice",
  no_h1_tag: "warning",
  is_broken: "error",
  is_4xx_code: "error",
  is_5xx_code: "error",
  is_redirect: "notice",
  redirect_chain: "warning",
  canonical_to_broken: "error",
  canonical_chain: "warning",
  no_image_alt: "warning",
  low_content_rate: "warning",
  large_page_size: "warning",
  high_loading_time: "warning",
  no_favicon: "notice",
  https_to_http_links: "error",
  is_orphan_page: "warning",
  irrelevant_description: "notice",
  deprecated_html_tags: "notice",
  no_content_encoding: "notice",
  small_page_size: "notice",
};

function text(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  const out = String(value).trim();
  return out === "" ? null : out;
}

function number(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  const out = Number(value);
  return Number.isFinite(out) ? out : null;
}

function date(value: unknown): Date | null {
  if (!value) return null;
  const out = new Date(String(value));
  return Number.isNaN(out.getTime()) ? null : out;
}
