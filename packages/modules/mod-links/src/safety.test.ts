import { expect, test } from "bun:test";
import {
  readHost,
  readKey,
  safeDestination,
  variantFor,
  withUtm,
} from "./safety";

/**
 * The rules that stand between a business's domain and a phishing page.
 *
 * Every URL in this module is typed by a person and then handed to somebody
 * else's browser. These are pure functions on purpose: the checks that matter
 * most are the ones a test can hammer without a database in the way.
 */

test("only http and https can ever be a destination", () => {
  expect(safeDestination("https://example.com/a")).toBe(
    "https://example.com/a",
  );
  expect(safeDestination("http://example.com/")).toBe("http://example.com/");

  /**
   * The four that turn a shortener into an attack.
   *
   * `javascript:` runs on whatever page the link was opened from; `data:` is a
   * page the business's own domain appears to serve; `file:` and `vbscript:`
   * are the same idea in older clothes.
   */
  expect(safeDestination("javascript:alert(1)")).toBeNull();
  expect(safeDestination("JavaScript:alert(1)")).toBeNull();
  expect(
    safeDestination("data:text/html,<script>alert(1)</script>"),
  ).toBeNull();
  expect(safeDestination("file:///etc/passwd")).toBeNull();
  expect(safeDestination("vbscript:msgbox")).toBeNull();
  /**
   * And a scheme that has a perfectly good host.
   *
   * Every case above is refused by the scheme *and* by having no host, so
   * either check alone would pass this test while the other was deleted. This
   * one has a host and is still not somewhere to send anybody.
   */
  expect(safeDestination("ftp://example.com/x")).toBeNull();
  expect(safeDestination("mailto:someone@example.com")).toBeNull();
  // Not a URL at all, and a URL with no host.
  expect(safeDestination("example.com")).toBeNull();
  expect(safeDestination("https://")).toBeNull();
  expect(safeDestination("")).toBeNull();
  expect(safeDestination(null)).toBeNull();
});

test("a destination longer than an address bar is refused", () => {
  expect(safeDestination(`https://example.com/${"a".repeat(3000)}`)).toBeNull();
});

/**
 * A key is read off a poster and dictated over the phone.
 *
 * Which is why anything needing escaping in an address is refused rather than
 * escaped: a link somebody cannot read out is a link that does not work.
 */
test("a key is refused if it would not survive being written down", () => {
  expect(readKey("spring-sale")).toBe("spring-sale");
  expect(readKey("Spring")).toBe("Spring");
  expect(typeof readKey("two words")).toBe("object");
  expect(typeof readKey("a/b")).toBe("object");
  expect(typeof readKey(".hidden")).toBe("object");
  expect(typeof readKey("")).toBe("object");
  expect(typeof readKey("a?b=1")).toBe("object");
});

/**
 * A link must never shadow the instance itself.
 *
 * On a custom domain the redirect answers the bare path, and the same process
 * serves the application — a link called `api` would take the API away from
 * the business that made it.
 */
test("names the instance needs are refused", () => {
  for (const reserved of ["api", "healthz", "_", "robots.txt", "API"]) {
    expect(typeof readKey(reserved)).toBe("object");
  }
});

test("a domain is read however somebody typed it", () => {
  expect(readHost("  HTTPS://Links.Acme.com/ ")).toBe("links.acme.com");
  expect(readHost("links.acme.com.")).toBe("links.acme.com");
  expect(typeof readHost("acme")).toBe("object");
  expect(typeof readHost("not a domain")).toBe("object");
  expect(typeof readHost("")).toBe("object");
});

/**
 * Campaign tags are set, not appended.
 *
 * A destination that already carries `utm_source` and a link that says
 * something different would otherwise arrive with both, and which one the
 * business's own analytics believes is anybody's guess.
 */
test("campaign tags replace what the destination already had", () => {
  const out = withUtm("https://example.com/?utm_source=old&keep=yes", {
    utmSource: "newsletter",
    utmCampaign: "spring",
  });
  const url = new URL(out);
  expect(url.searchParams.getAll("utm_source")).toEqual(["newsletter"]);
  expect(url.searchParams.get("utm_campaign")).toBe("spring");
  // Everything that was not a campaign tag is left alone.
  expect(url.searchParams.get("keep")).toBe("yes");
  // And a tag the link does not set is not invented.
  expect(url.searchParams.has("utm_medium")).toBe(false);
});

/**
 * The same visitor sees the same arm of a test.
 *
 * A test that reshuffles on every click measures how often people click, not
 * which page works — and a visitor who sees two different pages for one link
 * thinks the business is broken.
 */
test("a visitor always lands in the same arm of a test", () => {
  const variants = [
    { url: "https://example.com/a", percent: 50 },
    { url: "https://example.com/b", percent: 50 },
  ];
  for (const visitor of ["abc", "def", "ghi", "jkl"]) {
    const first = variantFor(variants, visitor);
    expect(variantFor(variants, visitor)).toBe(first);
    expect(variantFor(variants, visitor)).toBe(first);
  }
});

/**
 * And the split is roughly what was asked for.
 *
 * Not exact — it is a hash, not a counter — but a 90/10 test that sends
 * everybody to the same place is a test nobody can act on.
 */
test("the shares are roughly the shares that were asked for", () => {
  const variants = [
    { url: "https://example.com/a", percent: 90 },
    { url: "https://example.com/b", percent: 10 },
  ];
  let a = 0;
  const runs = 4_000;
  for (let i = 0; i < runs; i += 1) {
    if (variantFor(variants, `visitor-${i}`) === "https://example.com/a")
      a += 1;
  }
  const share = a / runs;
  expect(share).toBeGreaterThan(0.85);
  expect(share).toBeLessThan(0.95);
});

/**
 * Percentages are weights, not a promise to add up to a hundred.
 *
 * A business that typed 30 and 30 meant an even split. Treating them as
 * absolute would send the other 40% of traffic off the end of the list.
 */
test("shares that do not add up to a hundred are still a split", () => {
  const variants = [
    { url: "https://example.com/a", percent: 30 },
    { url: "https://example.com/b", percent: 30 },
  ];
  let a = 0;
  for (let i = 0; i < 2_000; i += 1) {
    if (variantFor(variants, `v${i}`) === "https://example.com/a") a += 1;
  }
  expect(a / 2_000).toBeGreaterThan(0.4);
  expect(a / 2_000).toBeLessThan(0.6);
});

test("a test with an unsafe address never sends anybody to it", () => {
  const chosen = new Set<string | null>();
  for (let i = 0; i < 500; i += 1) {
    chosen.add(
      variantFor(
        [
          { url: "javascript:alert(1)", percent: 50 },
          { url: "https://example.com/b", percent: 50 },
        ],
        `v${i}`,
      ),
    );
  }
  expect([...chosen]).toEqual(["https://example.com/b"]);
});
