/**
 * What kind of thing clicked.
 *
 * Deliberately small. Every browser string is a lie told for compatibility —
 * Chrome claims to be Safari, which claims to be Gecko, which claims to be
 * Mozilla — and a table of five hundred regular expressions is a table that
 * needs updating for ever and is wrong in between.
 *
 * What a business actually asks is: phone or computer, roughly which browser,
 * and was this a person at all. Three questions, answered from the parts of
 * the string that have not moved in fifteen years.
 */

export interface Agent {
  device: "mobile" | "tablet" | "desktop" | "bot";
  browser: string;
  os: string;
}

const BOTS = [
  "bot",
  "crawler",
  "spider",
  "slurp",
  "curl",
  "wget",
  "python-requests",
  "headlesschrome",
  "preview",
  "facebookexternalhit",
  "whatsapp",
  "telegrambot",
  "slackbot",
];

export function readAgent(raw: string | null): Agent {
  const ua = (raw ?? "").toLowerCase();
  if (!ua) return { device: "bot", browser: "unknown", os: "unknown" };

  /**
   * Anything that says it is a robot, is.
   *
   * Counted rather than dropped, and kept apart in every report: a link pasted
   * into a chat window is fetched by that chat window for a preview, and a
   * business whose figures included those would think a campaign worked.
   */
  if (BOTS.some((name) => ua.includes(name))) {
    return { device: "bot", browser: "unknown", os: osOf(ua) };
  }

  const device = ua.includes("ipad")
    ? "tablet"
    : ua.includes("tablet")
      ? "tablet"
      : ua.includes("mobi") || ua.includes("iphone") || ua.includes("android")
        ? "mobile"
        : "desktop";

  return { device, browser: browserOf(ua), os: osOf(ua) };
}

function browserOf(ua: string): string {
  // Order matters: every one of these also claims to be the ones below it.
  if (ua.includes("edg/")) return "Edge";
  if (ua.includes("opr/") || ua.includes("opera")) return "Opera";
  if (ua.includes("samsungbrowser")) return "Samsung Internet";
  if (ua.includes("firefox")) return "Firefox";
  if (ua.includes("chrome") || ua.includes("crios")) return "Chrome";
  if (ua.includes("safari")) return "Safari";
  return "unknown";
}

function osOf(ua: string): string {
  if (ua.includes("windows")) return "Windows";
  if (ua.includes("iphone") || ua.includes("ipad") || ua.includes("ios")) {
    return "iOS";
  }
  if (ua.includes("android")) return "Android";
  if (ua.includes("mac os") || ua.includes("macintosh")) return "macOS";
  if (ua.includes("cros")) return "ChromeOS";
  if (ua.includes("linux")) return "Linux";
  return "unknown";
}
