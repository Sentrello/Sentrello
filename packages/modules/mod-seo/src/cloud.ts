import { deadline } from "@sentrello/module-sdk";
import type {
  Audit,
  Backlinks,
  Competitors,
  Cost,
  DomainOverview,
  KeywordIdeas,
  Locale,
  SeoProvider,
  Serp,
} from "./provider";

/**
 * Sentrello SEO Cloud, from the customer's side.
 *
 * The same seven questions, asked of our service instead of the provider's.
 * A business using this has nothing to sign up for and nothing to pay in
 * advance — their usage appears on the bill they already get from us.
 *
 * **This class knows nothing about pricing.** The markup, the meter and the
 * balance all live on the other side, because a figure computed on a
 * customer's own machine is a figure a customer can change. What comes back
 * is what they were charged, and it is recorded here so they can see it.
 *
 * The address is configurable and always has been. Today the service runs
 * inside sentrello.com; when it outgrows that it moves to a machine of its own
 * and only this environment variable changes, on our side, not theirs.
 */
export class SeoCloud implements SeoProvider {
  readonly id = "cloud";

  constructor(
    private readonly licenseKey: string,
    private readonly baseUrl: string,
  ) {}

  capabilities() {
    return {
      name: "Sentrello SEO Cloud",
      aiVisibility: true,
      siteAudit: true,
      // Ours, so it appears on their Sentrello bill.
      billedByUs: true,
    };
  }

  /**
   * One call, with the licence as the credential.
   *
   * The instance already holds a licence key and the control plane already
   * knows what it entitles — so there is nothing extra for a business to
   * configure, which is the entire reason most of them will choose this.
   */
  private async ask<T>(
    path: string,
    body: unknown,
  ): Promise<T & { cost: Cost }> {
    const res = await fetch(`${this.baseUrl}/api/seo-cloud${path}`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${this.licenseKey}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
      // A screen waits on this — the settings page asks for the balance on
      // every load — and `fetch` has no timeout of its own. See `deadline`.
      signal: deadline(),
    });

    const payload = (await res.json().catch(() => ({}))) as Record<
      string,
      unknown
    >;

    if (res.status === 402) {
      /**
       * Out of credit, said as itself.
       *
       * The one failure a business can actually fix, and the one that must
       * never be dressed up as a technical error — somebody whose rank
       * tracking silently stopped for a fortnight has lost the data, not just
       * the afternoon.
       */
      throw new Error(
        String(
          payload.error ??
            "your SEO Cloud balance has run out — top it up to carry on",
        ),
      );
    }
    if (!res.ok) {
      throw new Error(
        String(
          payload.error ?? `SEO Cloud refused the request (${res.status})`,
        ),
      );
    }

    return payload as T & { cost: Cost };
  }

  serp(keyword: string, locale: Locale): Promise<Serp> {
    return this.ask<Serp>("/serp", { keyword, locale }).then(revive);
  }

  keywordIdeas(seed: string, locale: Locale, limit: number) {
    return this.ask<KeywordIdeas>("/keyword-ideas", { seed, locale, limit });
  }

  domainOverview(domain: string, locale: Locale) {
    return this.ask<DomainOverview>("/domain-overview", { domain, locale });
  }

  competitors(domain: string, locale: Locale, limit: number) {
    return this.ask<Competitors>("/competitors", { domain, locale, limit });
  }

  backlinks(target: string, limit: number): Promise<Backlinks> {
    return this.ask<Backlinks>("/backlinks", { target, limit }).then((out) => ({
      ...out,
      links: out.links.map((link) => ({
        ...link,
        firstSeen: link.firstSeen ? new Date(link.firstSeen) : null,
        lostAt: link.lostAt ? new Date(link.lostAt) : null,
      })),
    }));
  }

  startAudit(url: string, maxPages: number) {
    return this.ask<{ reference: string }>("/audit/start", { url, maxPages });
  }

  collectAudit(reference: string): Promise<Audit> {
    return this.ask<Audit>("/audit/collect", { reference });
  }

  aiVisibility(prompts: string[], models: string[]) {
    return this.ask<{ mentions: [] }>("/ai-visibility", { prompts, models });
  }

  /** What a business has left, for the screen. */
  async balance(): Promise<{
    balanceMicros: number;
    spentThisMonthMicros: number;
    includedMicros: number;
  }> {
    const res = await fetch(`${this.baseUrl}/api/seo-cloud/balance`, {
      headers: { authorization: `Bearer ${this.licenseKey}` },
      /*
       * The one that took an instance down, twice.
       *
       * `GET /api/seo/settings` asks for this on every load of the SEO
       * settings screen, and handles the failure properly — "a balance we
       * cannot reach is not a reason for the screen to fail". A call that is
       * accepted and never answered is not a failure: it sits there holding
       * the request's database connection until the socket closes. Ten of
       * those and the pool is gone, and with it every screen of every
       * module. See `deadline`.
       */
      signal: deadline(),
    });
    if (!res.ok) throw new Error("could not read the SEO Cloud balance");
    return res.json() as Promise<{
      balanceMicros: number;
      spentThisMonthMicros: number;
      includedMicros: number;
    }>;
  }
}

/**
 * Dates arrive as strings over HTTP.
 *
 * The direct provider hands back real dates, so without this the same field is
 * a `Date` on one path and a string on the other — and everything downstream
 * would work in testing on whichever half the developer happened to use.
 */
function revive(serp: Serp): Serp {
  return { ...serp, checkedAt: new Date(serp.checkedAt) };
}
