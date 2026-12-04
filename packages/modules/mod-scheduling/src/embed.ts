/**
 * Putting the booking page on somebody else's website.
 *
 * A business with a website wants the calendar on it, not a link that sends a
 * customer somewhere else and hopes they come back. Two shapes cover what
 * people actually ask for: the calendar sitting in the page, and a button that
 * opens it over the page.
 *
 * It is an iframe of the page we already serve, deliberately. The booking page
 * is server-rendered, works with scripts blocked and has the whole
 * availability calculation behind it — reimplementing any of that as a widget
 * would be a second booking flow to keep correct.
 */

/**
 * Which sites may frame this instance.
 *
 * The same list that decides cross-origin API calls decides framing, because
 * they are the same question asked twice: whose website is allowed to show
 * this business's booking page. An empty list means nobody but us, which is
 * the safe default an instance starts on.
 */
export function frameAncestors(allowedOrigins: string[]): string {
  const sources: string[] = ["'self'"];
  for (const entry of allowedOrigins) {
    const pattern = entry.trim().toLowerCase();
    if (!pattern) continue;
    if (pattern.includes("://")) {
      // Already an origin; take it as written rather than guessing a scheme.
      try {
        sources.push(new URL(pattern).origin);
      } catch {
        // Unparseable: better to leave it out than to widen the header.
      }
      continue;
    }
    const host = pattern.replace(/\/.*$/, "");
    if (!host) continue;
    // A host with no scheme means either, because a business testing on
    // http://localhost and shipping on https:// is one site to them.
    sources.push(`https://${host}`, `http://${host}`);
  }
  return `frame-ancestors ${sources.join(" ")}`;
}

/**
 * The script a business pastes into its website.
 *
 * No build step, no dependency, no framework: one file that reads the tag it
 * was loaded with and puts an iframe where it was told to. Served from the
 * instance so its own address is the one thing it never has to be told.
 */
export const EMBED_SCRIPT = `(function () {
  var tag = document.currentScript ||
    document.querySelector('script[src*="/booking/embed.js"]');
  if (!tag) return;
  var origin = new URL(tag.src, location.href).origin;

  /* The div may be written after this tag, and body may not exist yet if the
     tag was put in the head. Either way, wait for a document to work on. */
  function ready(fn) {
    if (document.readyState === "loading") {
      document.addEventListener("DOMContentLoaded", fn);
    } else {
      fn();
    }
  }

  function frame(serviceId, height) {
    var f = document.createElement("iframe");
    f.src = origin + "/book/" + encodeURIComponent(serviceId) + "?embed=1";
    f.title = "Book an appointment";
    f.loading = "lazy";
    f.style.cssText =
      "width:100%;border:0;height:" + height + ";display:block;color-scheme:normal";
    return f;
  }

  /* The calendar sitting in the page, wherever the div was put. */
  ready(function () {
    var slots = document.querySelectorAll("[data-sentrello-booking]");
    for (var i = 0; i < slots.length; i += 1) {
      var host = slots[i];
      if (host.getAttribute("data-ready")) continue;
      host.setAttribute("data-ready", "1");
      host.appendChild(
        frame(host.getAttribute("data-sentrello-booking"),
              host.getAttribute("data-height") || "720px"),
      );
    }
  });

  /* Or a button, and the calendar over the page when it is pressed. */
  var service = tag.getAttribute("data-service");
  if (!service || tag.getAttribute("data-mode") !== "button") return;

  /* Black or white, whichever reads on the colour the site owner pasted in.
     It was always white, and a pale brand colour then gave white-on-pale on a
     button the general public is asked to press — a WCAG failure nobody here
     can see, because the colour belongs to somebody else's site. The browser
     resolves whatever was written (a name, a hex, an hsl()) back to rgb, so
     the luminance is measured rather than guessed, and of pure black and pure
     white one of the two always clears 4.5:1 whatever the background is. */
  function ink(el) {
    /* Spelled [0-9] because the shorthand for it needs a backslash, and this
       whole script is a template literal: a backslash in one is eaten before
       the browser ever sees it, and the class then matched the letter d and
       nothing else. Silently — every label came out white again. */
    var rgb = getComputedStyle(el).backgroundColor.match(/[0-9.]+/g) || [];
    var weight = [0.2126, 0.7152, 0.0722];
    var lum = 0;
    for (var c = 0; c < 3; c += 1) {
      var v = (Number(rgb[c]) || 0) / 255;
      lum += weight[c] *
        (v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4));
    }
    return lum > 0.179 ? "#000" : "#fff";
  }

  var button = document.createElement("button");
  button.type = "button";
  button.textContent = tag.getAttribute("data-label") || "Book now";
  button.style.cssText =
    "position:fixed;right:1.25rem;bottom:1.25rem;z-index:2147483000;" +
    "font:600 15px/1 system-ui,sans-serif;padding:.85rem 1.25rem;border:0;" +
    /* ui-drift-ignore: injected into a site we do not own, no theme to inherit */
    "border-radius:999px;cursor:pointer;box-shadow:0 6px 24px rgba(0,0,0,.25);" +
    "background:" + (tag.getAttribute("data-color") || "#2a807b");

  var panel = null;
  function close() {
    if (!panel) return;
    panel.remove();
    panel = null;
    document.removeEventListener("keydown", onKey);
    button.focus();
  }
  function onKey(e) {
    if (e.key === "Escape") close();
  }
  button.addEventListener("click", function () {
    if (panel) return close();
    panel = document.createElement("div");
    panel.setAttribute("role", "dialog");
    panel.setAttribute("aria-modal", "true");
    panel.setAttribute("aria-label", "Book an appointment");
    /* Core's elevation tokens are deliberately not used anywhere in this
       script, and it is the one place in the repository where that is right.
       This runs in the customer's document, not ours: a var(--scrim) there
       resolves to nothing, and there is no theme to follow either, since the
       site it lands on may be light, dark, or change under the reader. So the
       widget commits to one look and isolates itself from the page — which is
       what color-scheme:normal on the iframe above is already doing — and a
       neutral black veil is correct against any background precisely because
       it is not trying to match one. Anything with two themes gets tokens;
       this has none. */
    panel.style.cssText =
      /* ui-drift-ignore: a scrim over a page whose palette we cannot know */
      "position:fixed;inset:0;z-index:2147483001;background:rgba(0,0,0,.5);" +
      "display:flex;align-items:center;justify-content:center;padding:1rem";
    /* Pressing the darkened page closes it, the way every panel does. */
    panel.addEventListener("click", function (e) {
      if (e.target === panel) close();
    });
    var box = document.createElement("div");
    box.style.cssText =
      "background:#fff;border-radius:.75rem;overflow:hidden;width:100%;" +
      "max-width:64rem;height:min(90vh,780px);position:relative";
    var shut = document.createElement("button");
    shut.type = "button";
    shut.setAttribute("aria-label", "Close");
    shut.textContent = "\\u00d7";
    shut.style.cssText =
      "position:absolute;top:.4rem;right:.6rem;font:400 26px/1 system-ui,sans-serif;" +
      "background:transparent;border:0;cursor:pointer;color:#666;z-index:1";
    shut.addEventListener("click", close);
    box.appendChild(shut);
    box.appendChild(frame(service, "100%"));
    panel.appendChild(box);
    document.body.appendChild(panel);
    document.addEventListener("keydown", onKey);
    shut.focus();
  });
  ready(function () {
    document.body.appendChild(button);
    button.style.color = ink(button);
  });
})();
`;

/**
 * The attribute names the script above reads.
 *
 * The panel that builds the snippet lives in the module's UI bundle, which is
 * compiled separately and cannot import from here. These are exported so a
 * test can hold the two ends together: rename one without the other and the
 * pasted code stops working on every website that already has it.
 */
export const EMBED_ATTRIBUTES = [
  "data-sentrello-booking",
  "data-height",
  "data-mode",
  "data-service",
  "data-label",
  "data-color",
] as const;
