import { expect, test } from "bun:test";
import { readAgent } from "./agent";

/**
 * What kind of thing clicked.
 *
 * The one thing that must not be wrong is the robot answer: a link pasted into
 * a chat window is fetched by that window to draw a preview, and a business
 * whose click count included those would believe a campaign worked.
 */
test("the things that fetch a link to draw a preview are robots", () => {
  const previewers = [
    "facebookexternalhit/1.1",
    "WhatsApp/2.23",
    "TelegramBot (like TwitterBot)",
    "Slackbot-LinkExpanding 1.0",
    "Mozilla/5.0 (compatible; Googlebot/2.1)",
    "curl/8.4.0",
    "python-requests/2.31.0",
  ];
  for (const ua of previewers) {
    expect(readAgent(ua).device).toBe("bot");
  }
});

test("a request with no browser string is not counted as a person", () => {
  expect(readAgent(null).device).toBe("bot");
  expect(readAgent("").device).toBe("bot");
});

test("a phone is a phone and a laptop is not", () => {
  const iphone =
    "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1";
  expect(readAgent(iphone)).toMatchObject({
    device: "mobile",
    os: "iOS",
    browser: "Safari",
  });

  const ipad =
    "Mozilla/5.0 (iPad; CPU OS 17_0 like Mac OS X) AppleWebKit/605.1.15 Version/17.0 Safari/604.1";
  expect(readAgent(ipad).device).toBe("tablet");

  const mac =
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36";
  expect(readAgent(mac)).toMatchObject({
    device: "desktop",
    os: "macOS",
    browser: "Chrome",
  });
});

/**
 * Every browser string is a lie told for compatibility.
 *
 * Edge says it is Chrome, which says it is Safari, which says it is Gecko.
 * Order is the whole of the logic and this is what pins it.
 */
test("the browsers that claim to be other browsers are told apart", () => {
  const edge =
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36 Edg/120.0";
  expect(readAgent(edge).browser).toBe("Edge");

  const opera =
    "Mozilla/5.0 (Windows NT 10.0) AppleWebKit/537.36 Chrome/120.0 Safari/537.36 OPR/106.0";
  expect(readAgent(opera).browser).toBe("Opera");

  const chrome =
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120.0 Safari/537.36";
  expect(readAgent(chrome).browser).toBe("Chrome");

  const safari =
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Version/17.0 Safari/605.1.15";
  expect(readAgent(safari).browser).toBe("Safari");

  const android =
    "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 Chrome/120.0 Mobile Safari/537.36";
  // Android says Linux as well, and the phone is the answer that matters.
  expect(readAgent(android)).toMatchObject({ os: "Android", device: "mobile" });
});
