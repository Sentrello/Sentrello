/**
 * The shop, on somebody else's website.
 *
 * The storefront API has been headless from the start, and a business that
 * writes its own front end can already use it. Most cannot. A marketing site
 * built in Astro, WordPress, Next.js or hand-written HTML has a header, a few
 * content sections and somebody who edits it occasionally — and telling that
 * person to write a fetch loop against a JSON API is telling them to hire
 * somebody.
 *
 * So: one script tag, and a handful of custom elements they can drop wherever
 * they want them.
 *
 *   <script src="https://their-instance/shop/embed.js" defer></script>
 *
 *   <sentrello-shop-cart-button></sentrello-shop-cart-button>     in the header
 *   <sentrello-shop-products limit="12"></sentrello-shop-products> in the body
 *   <sentrello-shop-search></sentrello-shop-search>               header, footer, anywhere
 *   <sentrello-shop-product slug="blue-mug"></sentrello-shop-product> anywhere
 *
 * **Custom elements rather than a framework component**, because the list of
 * frameworks a customer's site might use is not a list anybody can finish.
 * Every one of them renders unknown HTML tags and leaves them alone, which
 * means one implementation works in all of them, including no framework at
 * all. A React wrapper is the one thing that may still be worth writing, and
 * only for versions before 19 — earlier React passes objects as attributes and
 * cannot listen to custom events without a ref.
 *
 * **Shadow DOM**, so the site's stylesheet cannot break the shop and the
 * shop's cannot break the site. The parts are exposed for theming so a
 * business is not stuck with our idea of a button.
 *
 * Served as a string rather than a built asset, exactly as the forms embed is:
 * it has to run on any site, in any bundler or none, and it should be short
 * enough that whoever pastes the tag can read what they are pasting.
 *
 * Which shop it talks to is decided by the *origin* of the page it runs on —
 * `publicShop` resolves the business from the site that listed it, so a
 * business adds its domain in Shop settings and nothing here carries a key or
 * an id. A site that has not been listed is answered with a 404 rather than
 * somebody else's catalogue.
 */

const SCRIPT = String.raw`(function () {
  var base = __BASE__;
  var API = base + "/api/shop/storefront";
  var STORE = "sentrello.shop.checkout." + base;

  /* Everything that reaches innerHTML goes through here first. Product names
     and descriptions are written by the business, but they are drawn on the
     customer's own website, where an injection would be theirs to explain. */
  function esc(s) {
    return String(s == null ? "" : s).replace(/[&<>"']/g, function (c) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
    });
  }

  /* The seller's convention, baked in beside the address — the same string
     the hosted storefront prints for the same price. An undefined locale here
     meant the visitor's own machine, so a French customer read a Boston
     shop's prices as 24,00 $US while the shop's own pages said $24.00. */
  var LOCALE = __LOCALE__;

  function money(cents, currency) {
    try {
      return new Intl.NumberFormat(LOCALE, {
        style: "currency",
        // dollar-default: a crash guard, not a currency decision — the
        // shop's currency is notNull and set to the business's own when the
        // shop is opened. See storefront-pages.ts.
        currency: currency || "USD",
      }).format((cents || 0) / 100);
    } catch (e) {
      return ((cents || 0) / 100).toFixed(2);
    }
  }

  function get(path) {
    return fetch(API + path, { credentials: "omit" }).then(function (r) {
      return r.ok ? r.json() : null;
    });
  }

  function send(method, path, body) {
    return fetch(API + path, {
      method: method,
      credentials: "omit",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body || {}),
    }).then(function (r) {
      return r.ok ? r.json() : null;
    });
  }

  /* ---- the basket -------------------------------------------------------
     One per site, shared by every element on the page. The token is the whole
     of it: the server holds the basket, this holds only the string that names
     it, so a customer who returns tomorrow still has what they picked. */
  var cart = {
    token: null,
    view: null,
    load: function () {
      try {
        this.token = window.localStorage.getItem(STORE);
      } catch (e) {
        /* private browsing, or a site that blocks storage: the basket then
           lasts as long as the page, which is worse but still works. */
        this.token = null;
      }
      return this.token
        ? get("/checkout/" + encodeURIComponent(this.token)).then(
            this.receive.bind(this),
          )
        : Promise.resolve(null);
    },
    receive: function (body) {
      /* A basket that has been paid for, expired or cleaned up answers 404.
         Forgetting it here is what stops a returning customer being stuck
         with a dead token and an empty shop that never recovers. */
      if (!body || !body.checkout) {
        this.forget();
        return null;
      }
      this.view = body.checkout;
      this.token = body.checkout.token || this.token;
      try {
        if (this.token) window.localStorage.setItem(STORE, this.token);
      } catch (e) {}
      window.dispatchEvent(
        new CustomEvent("sentrello-shop:cart", { detail: this.view }),
      );
      return this.view;
    },
    forget: function () {
      this.token = null;
      this.view = null;
      try {
        window.localStorage.removeItem(STORE);
      } catch (e) {}
      window.dispatchEvent(
        new CustomEvent("sentrello-shop:cart", { detail: null }),
      );
    },
    /* Quantity in a line request is a *set*, not an increase: the endpoint exists so a
       basket page can type 3 into a box, and zero removes the line. So adding
       one means asking for what is already there plus one — sending 1 every
       time is how a customer clicks Add twice and still has one of them. */
    quantityOf: function (variantId) {
      var lines = (this.view && this.view.lines) || [];
      for (var i = 0; i < lines.length; i += 1) {
        if (lines[i].variantId === variantId) return lines[i].quantity || 0;
      }
      return 0;
    },
    add: function (variantId, quantity) {
      var asked = quantity || 1;
      var qty = asked + this.quantityOf(variantId);
      var self = this;
      if (!this.token) {
        return send("POST", "/checkout", {
          variantId: variantId,
          quantity: qty,
        }).then(self.receive.bind(self));
      }
      return send(
        "POST",
        "/checkout/" + encodeURIComponent(this.token) + "/lines",
        { variantId: variantId, quantity: qty },
      ).then(function (body) {
        /* The token stopped being good between page load and this click. Start
           a fresh basket with the thing they just asked for rather than
           dropping the click on the floor. */
        if (!body) {
          /* The old basket is gone, so what was in it is gone too — the fresh
             one gets what this click asked for, not a count carried over from
             something that no longer exists. */
          self.forget();
          return send("POST", "/checkout", {
            variantId: variantId,
            quantity: asked,
          }).then(self.receive.bind(self));
        }
        return self.receive(body);
      });
    },
    count: function () {
      var lines = (this.view && this.view.lines) || [];
      return lines.reduce(function (n, l) {
        return n + (l.quantity || 0);
      }, 0);
    },
  };

  var shopInfo = null;
  function info() {
    if (shopInfo) return Promise.resolve(shopInfo);
    return get("/shop").then(function (body) {
      shopInfo = body || {};
      return shopInfo;
    });
  }

  var CSS =
    ":host{all:initial;font-family:inherit;color:inherit;display:block}" +
    "*{box-sizing:border-box}" +
    ".grid{display:grid;gap:1rem;grid-template-columns:repeat(auto-fill,minmax(14rem,1fr))}" +
    ".card{display:flex;flex-direction:column;gap:.5rem}" +
    ".card img{width:100%;height:auto;aspect-ratio:1/1;object-fit:cover;border-radius:.5rem}" +
    ".name{font-weight:600}" +
    ".price{opacity:.8}" +
    ".was{opacity:.6;text-decoration:line-through;margin-left:.4rem}" +
    "button{font:inherit;cursor:pointer;border:1px solid currentColor;background:transparent;color:inherit;border-radius:.4rem;padding:.4rem .8rem}" +
    "button[disabled]{opacity:.5;cursor:default}" +
    ".sold{opacity:.7}" +
    ".err{opacity:.8}";

  function shell(root) {
    var style = document.createElement("style");
    style.textContent = CSS;
    root.appendChild(style);
    var body = document.createElement("div");
    root.appendChild(body);
    return body;
  }

  /* A product, as a card. Shared by the grid and the single-product element so
     the two cannot drift apart. */
  function cardHtml(p, currency) {
    var image = p.images && p.images[0];
    var buyable = (p.variants || []).filter(function (v) {
      return v.available !== false;
    });
    var variant = buyable[0] || (p.variants || [])[0];
    var price =
      variant && variant.priceCents != null
        ? money(variant.priceCents, currency)
        : p.priceFromCents != null
          ? money(p.priceFromCents, currency)
          : "";
    var was =
      variant && variant.compareAtCents
        ? '<span class="was">' + esc(money(variant.compareAtCents, currency)) + "</span>"
        : "";

    var action;
    if (p.externalCheckoutUrl) {
      /* Sold somewhere else on purpose. The basket refuses these, so the card
         has to offer the link instead of an Add button that cannot work. */
      action =
        '<a part="button" href="' +
        esc(p.externalCheckoutUrl) +
        '" rel="noopener">View</a>';
    } else if (!variant || buyable.length === 0) {
      action = '<span class="sold">Sold out</span>';
    } else {
      action =
        '<button part="button" data-variant="' +
        esc(variant.id) +
        '">Add to cart</button>';
    }

    return (
      '<div class="card" part="card">' +
      (image
        ? '<img part="image" src="' +
          esc(base + image.url) +
          '" alt="' +
          esc(image.alt || p.name) +
          '">'
        : "") +
      '<div class="name" part="name">' +
      esc(p.name) +
      "</div>" +
      '<div class="price" part="price">' +
      esc(price) +
      was +
      "</div>" +
      action +
      "</div>"
    );
  }

  function wireAdd(root) {
    root.addEventListener("click", function (e) {
      var button = e.target.closest ? e.target.closest("button[data-variant]") : null;
      if (!button) return;
      button.disabled = true;
      var label = button.textContent;
      button.textContent = "Adding…";
      cart.add(button.getAttribute("data-variant"), 1).then(function (view) {
        button.disabled = false;
        button.textContent = view ? "Added" : "Try again";
        setTimeout(function () {
          button.textContent = label;
        }, 2000);
      });
    });
  }

  /** Many products. */
  class ShopProducts extends HTMLElement {
    connectedCallback() {
      var body = shell(this.attachShadow({ mode: "open" }));
      wireAdd(body);
      var self = this;
      var query = [];
      var category = this.getAttribute("category");
      var collection = this.getAttribute("collection");
      var limit = this.getAttribute("limit");
      var currency = this.getAttribute("currency");
      if (category) query.push("category=" + encodeURIComponent(category));
      if (collection) query.push("collection=" + encodeURIComponent(collection));
      if (currency) query.push("currency=" + encodeURIComponent(currency));

      info().then(function (shop) {
        get("/products" + (query.length ? "?" + query.join("&") : "")).then(
          function (data) {
            var products = (data && data.products) || [];
            if (limit) products = products.slice(0, Number(limit) || products.length);
            if (products.length === 0) {
              body.innerHTML = '<p class="err">Nothing here yet.</p>';
              return;
            }
            body.innerHTML =
              '<div class="grid" part="grid">' +
              products
                .map(function (p) {
                  return cardHtml(p, currency || shop.currency);
                })
                .join("") +
              "</div>";
            self.dispatchEvent(
              new CustomEvent("sentrello-shop:loaded", { detail: products }),
            );
          },
        );
      });
    }
  }

  /**
   * A search box, wherever somebody wants one.
   *
   * A shop's search belongs in different places on different sites: a big
   * catalogue puts it in the top navigation, a small one in the footer or a
   * sidebar, and plenty of sites want it only on the shop page. So it is an
   * element like any other rather than something the shop page carries and
   * nowhere else can have.
   *
   * An "action" attribute sends somebody to the site's own results page instead
   * of showing results here, which is what a header search usually wants — the
   * box is in the header of every page and the answers belong on one of them.
   *
   *   <sentrello-shop-search></sentrello-shop-search>
   *   <sentrello-shop-search placeholder="Find a toy"></sentrello-shop-search>
   *   <sentrello-shop-search action="/shop"></sentrello-shop-search>
   */
  class ShopSearch extends HTMLElement {
    connectedCallback() {
      var body = shell(this.attachShadow({ mode: "open" }));
      wireAdd(body);
      var self = this;
      var action = this.getAttribute("action");
      var currency = this.getAttribute("currency");
      var limit = Number(this.getAttribute("limit")) || 8;
      var label = this.getAttribute("label") || "Search the shop";
      var placeholder = this.getAttribute("placeholder") || "What are you after?";

      body.innerHTML =
        '<form part="form" class="search">' +
        '<label part="label" for="sentrello-shop-q">' +
        esc(label) +
        "</label>" +
        '<input part="input" id="sentrello-shop-q" type="search" autocomplete="off" placeholder="' +
        esc(placeholder) +
        '">' +
        "</form>" +
        '<div part="results"></div>';

      var form = body.querySelector("form");
      var input = body.querySelector("input");
      var results = body.querySelector('[part="results"]');

      /*
       * A search with nothing typed shows nothing rather than everything. The
       * whole catalogue arriving because somebody clicked into the box and out
       * again is not a search result.
       */
      function run() {
        var words = (input.value || "").trim();
        if (!words) {
          results.innerHTML = "";
          return;
        }
        if (action) {
          window.location.href =
            action +
            (action.indexOf("?") === -1 ? "?" : "&") +
            "q=" +
            encodeURIComponent(words);
          return;
        }
        info().then(function (shop) {
          var query = "?q=" + encodeURIComponent(words);
          if (currency) query += "&currency=" + encodeURIComponent(currency);
          get("/products" + query).then(function (data) {
            var products = ((data && data.products) || []).slice(0, limit);
            if (products.length === 0) {
              results.innerHTML =
                '<p class="err">Nothing matched “' + esc(words) + '”.</p>';
              return;
            }
            results.innerHTML =
              '<div class="grid" part="grid">' +
              products
                .map(function (p) {
                  return cardHtml(p, currency || shop.currency);
                })
                .join("") +
              "</div>";
            self.dispatchEvent(
              new CustomEvent("sentrello-shop:searched", {
                detail: { words: words, products: products },
              }),
            );
          });
        });
      }

      form.addEventListener("submit", function (e) {
        e.preventDefault();
        run();
      });
      // Typing searches, a beat behind, so one word is one request and not six.
      var timer;
      input.addEventListener("input", function () {
        if (action) return;
        clearTimeout(timer);
        timer = setTimeout(run, 250);
      });
    }
  }

  /** One product, for a featured slot on any page. */
  class ShopProduct extends HTMLElement {
    connectedCallback() {
      var body = shell(this.attachShadow({ mode: "open" }));
      wireAdd(body);
      var slug = this.getAttribute("slug");
      var currency = this.getAttribute("currency");
      if (!slug) {
        body.innerHTML = '<p class="err">No product named.</p>';
        return;
      }
      info().then(function (shop) {
        // Priced in the currency it will be written in, or a euro label
        // went on a dollar figure.
        var query = currency ? "?currency=" + encodeURIComponent(currency) : "";
        get("/products/" + encodeURIComponent(slug) + query).then(function (data) {
          if (!data || !data.product) {
            body.innerHTML = '<p class="err">That product is not for sale.</p>';
            return;
          }
          body.innerHTML = cardHtml(data.product, currency || shop.currency);
        });
      });
    }
  }

  /** The basket count, for a header. */
  class ShopCartButton extends HTMLElement {
    connectedCallback() {
      var body = shell(this.attachShadow({ mode: "open" }));
      var label = this.getAttribute("label") || "Cart";
      var self = this;

      function draw() {
        var n = cart.count();
        body.innerHTML =
          '<button part="button">' +
          esc(label) +
          (n ? " (" + n + ")" : "") +
          "</button>";
      }

      body.addEventListener("click", function () {
        /* The element does not open anything itself: where a basket should
           appear is the site's decision, and a panel that fought their header
           would be worse than none. It says it was clicked and the page
           decides. */
        self.dispatchEvent(
          new CustomEvent("sentrello-shop:open-cart", {
            bubbles: true,
            composed: true,
            detail: cart.view,
          }),
        );
      });

      window.addEventListener("sentrello-shop:cart", draw);
      draw();
      cart.load();
    }
  }

  /** The basket itself, and the way out to checkout. */
  class ShopCart extends HTMLElement {
    connectedCallback() {
      var body = shell(this.attachShadow({ mode: "open" }));
      var self = this;

      /* Whether there is a hosted basket page to send anybody to. The link
         below was hard-coded to one, and the host serves it only while the
         hosted storefront is on — which the documentation tells a business to
         switch off once it has built its own front end. That combination sent
         the Checkout button to a 404. */
      var hosted = true;
      info().then(function (shop) {
        hosted = shop.hostedStorefront !== false;
        draw();
      });

      function draw() {
        var view = cart.view;
        var lines = (view && view.lines) || [];
        if (lines.length === 0) {
          body.innerHTML = '<p class="err">Your cart is empty.</p>';
          return;
        }
        var currency = view.currency;
        body.innerHTML =
          '<div part="lines">' +
          lines
            .map(function (l) {
              return (
                '<div class="card" part="line"><span class="name">' +
                esc(l.name || "") +
                '</span><span class="price">' +
                esc(l.quantity + " × " + money(l.unitPriceCents, currency)) +
                "</span></div>"
              );
            })
            .join("") +
          "</div>" +
          '<p class="price" part="total">' +
          esc(money(view.totals ? view.totals.totalCents : 0, currency)) +
          "</p>" +
          (hosted
            ? '<a part="button" href="' +
              esc(base + "/shop/cart#" + encodeURIComponent(cart.token || "")) +
              '">Checkout</a>'
            : /* No hosted page: the site owns the next step, and a button
                 into a 404 is worse than none. The event carries the basket,
                 which is what a custom checkout needs. */
              '<button part="button" data-checkout>Checkout</button>');
        var go = body.querySelector("[data-checkout]");
        if (go) {
          go.addEventListener("click", function () {
            self.dispatchEvent(
              new CustomEvent("sentrello-shop:checkout", {
                bubbles: true,
                composed: true,
                detail: cart.view,
              }),
            );
          });
        }
        self.dispatchEvent(new CustomEvent("sentrello-shop:cart-drawn"));
      }

      window.addEventListener("sentrello-shop:cart", draw);
      draw();
      cart.load();
    }
  }

  /* Defined once. A site that includes the tag twice — a header partial and a
     layout, which is how it happens — would otherwise throw on the second. */
  function define(name, cls) {
    if (!window.customElements.get(name)) window.customElements.define(name, cls);
  }

  /* ---- what the first embed offered -------------------------------------
     A single Buy button, written as a div carrying data-sentrello-product.
     Sites are already using it, and an embed that stops working when we
     improve it is worse than no improvement — so the old markup keeps its old
     behaviour: straight to the shop's own basket, not the in-page one. */
  function legacy(node) {
    var slug = node.getAttribute("data-sentrello-product");
    if (!slug || node.dataset.sentrelloDrawn) return;
    node.dataset.sentrelloDrawn = "1";
    var currency = node.getAttribute("data-currency");
    var query = currency ? "?currency=" + encodeURIComponent(currency) : "";
    get("/products/" + encodeURIComponent(slug) + query).then(function (data) {
      var product = data && data.product;
      var variant = product && product.variants && product.variants[0];
      if (!variant) return;
      var button = document.createElement("button");
      button.type = "button";
      button.textContent =
        (node.getAttribute("data-label") || "Buy") +
        " — " +
        money(variant.priceCents, currency);
      button.disabled = variant.available === false;
      button.addEventListener("click", function () {
        button.disabled = true;
        send("POST", "/checkout", { variantId: variant.id, quantity: 1 }).then(
          function (body) {
            if (!body || !body.checkout) {
              button.disabled = false;
              return;
            }
            location.href = base + "/shop/cart#" + body.checkout.token;
          },
        );
      });
      node.appendChild(button);
    });
  }

  function startLegacy() {
    var nodes = document.querySelectorAll("[data-sentrello-product]");
    for (var i = 0; i < nodes.length; i += 1) legacy(nodes[i]);
  }
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", startLegacy);
  } else {
    startLegacy();
  }

  define("sentrello-shop-products", ShopProducts);
  define("sentrello-shop-search", ShopSearch);
  define("sentrello-shop-product", ShopProduct);
  define("sentrello-shop-cart-button", ShopCartButton);
  define("sentrello-shop-cart", ShopCart);

  /* A small surface for anybody who wants to build their own. */
  window.SentrelloShop = {
    base: base,
    cart: cart,
    money: money,
    products: function (q) {
      return get("/products" + (q ? "?" + q : ""));
    },
  };
})();
`;

/**
 * The embed script, with this instance's address baked in.
 *
 * Baked rather than read from `document.currentScript`, because the tag is
 * documented with `defer` and a site is free to inline the file or bundle it —
 * in any of those cases `currentScript` is the wrong thing or nothing at all,
 * and the server is the one party that always knows its own address.
 */
export function shopEmbedScript(base: string, locale = "en-US"): string {
  return SCRIPT.replace("__BASE__", JSON.stringify(base)).replace(
    "__LOCALE__",
    JSON.stringify(locale),
  );
}
