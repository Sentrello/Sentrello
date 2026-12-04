/**
 * The signup form, embedded inline on somebody's own website.
 *
 * One tag per list:
 *
 *   <script src="https://their-instance/newsletter/embed.js"
 *           data-sentrello-list="abc123"></script>
 *
 * It renders the form where the tag sits, posts it, and shows the result —
 * without the site owner writing any HTML. Deliberately the same mechanism as
 * the CRM's forms rather than a second one: two kinds of embed on one platform
 * is two things to keep working, two cross-origin policies, and two scripts
 * for somebody to audit before pasting either onto their own page.
 *
 * Served as a string rather than a built asset because it must run on any
 * site, in any bundler or none, with no framework and no imports. It is small
 * enough to read in one sitting, which is the point: anyone can check what
 * they are pasting onto their own page.
 */
const SCRIPT = String.raw`(function () {
  var tag = document.currentScript;
  if (!tag) return;
  var key = tag.getAttribute("data-sentrello-list");
  if (!key) return;
  var base = new URL(tag.src, window.location.href).origin;

  function esc(s) {
    return String(s == null ? "" : s).replace(/[&<>"']/g, function (c) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
    });
  }

  var host = document.createElement("div");
  host.className = "sentrello-subscribe";
  tag.parentNode.insertBefore(host, tag.nextSibling);

  fetch(base + "/api/embed/newsletter/" + encodeURIComponent(key), {
    credentials: "omit",
  })
    .then(function (r) {
      if (!r.ok) throw new Error("list unavailable");
      return r.json();
    })
    .then(function (form) {
      // The brand, for a list that has not chosen its own. Drawn on somebody
      // else's website, so it was the one place the old teal would have
      // outlived the rest of the product.
      var accent = /^#[0-9a-fA-F]{3,8}$/.test(form.accent || "") ? form.accent : "#c4470f";

      var css = document.createElement("style");
      css.textContent =
        ".sentrello-subscribe{font:inherit;max-width:32rem}" +
        ".sentrello-subscribe label{display:block;margin:.6rem 0 .2rem;font-size:.875rem}" +
        ".sentrello-subscribe input{width:100%;padding:.5rem;border:1px solid #cbd5e1;" +
        "border-radius:6px;font:inherit;box-sizing:border-box}" +
        ".sentrello-subscribe button{margin-top:.8rem;padding:.55rem 1.1rem;border:0;cursor:pointer;" +
        "border-radius:6px;background:" + accent + ";color:#fff;font:inherit}" +
        ".sentrello-subscribe .sentrello-msg{margin-top:.6rem;font-size:.9rem}" +
        ".sentrello-hp{position:absolute!important;left:-9999px!important}";
      host.appendChild(css);

      var html = "<form novalidate>";
      if (form.askName) {
        html +=
          '<label for="sn-' + esc(key) + '">Name</label>' +
          '<input id="sn-' + esc(key) + '" name="name" type="text">';
      }
      html +=
        '<label for="se-' + esc(key) + '">Email</label>' +
        '<input id="se-' + esc(key) + '" name="email" type="email" required>';
      // The honeypot the server already checks. Hidden off-screen rather than
      // display:none, which some bots know to skip.
      html +=
        '<input class="sentrello-hp" tabindex="-1" autocomplete="off" name="' +
        esc(form.honeypot) + '">' +
        "<button type=submit>" + esc(form.cta || "Subscribe") + "</button>" +
        '<div class="sentrello-msg" role="status"></div></form>';
      host.insertAdjacentHTML("beforeend", html);

      var el = host.querySelector("form");
      var msg = host.querySelector(".sentrello-msg");
      el.addEventListener("submit", function (e) {
        e.preventDefault();
        var button = el.querySelector("button");
        button.disabled = true;
        msg.textContent = "…";

        var body = {};
        Array.prototype.forEach.call(el.elements, function (f) {
          if (f.name) body[f.name] = f.value;
        });

        fetch(base + "/api/embed/newsletter/" + encodeURIComponent(key), {
          method: "POST",
          headers: { "content-type": "application/json" },
          credentials: "omit",
          body: JSON.stringify(body),
        })
          .then(function (r) {
            return r.json().then(function (d) {
              return { ok: r.ok, data: d };
            });
          })
          .then(function (res) {
            if (!res.ok) throw new Error(res.data && res.data.error);
            el.innerHTML = "";
            // Two different true things, and telling somebody the wrong one is
            // how a double opt-in list looks broken: they are on it, or they
            // have an email waiting that they must click.
            msg.textContent = res.data.confirmationSent
              ? "Nearly there — check your email to confirm."
              : "You are subscribed.";
            host.appendChild(msg);
          })
          .catch(function (err) {
            button.disabled = false;
            msg.textContent = (err && err.message) || "That did not send.";
          });
      });
    })
    .catch(function () {
      // Silent: a broken embed must not put our error on somebody else's page.
    });
})();`;

export function embedScript(): string {
  return SCRIPT;
}
