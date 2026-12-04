/**
 * Everything the documentation site does in the browser.
 *
 * Plain script, no framework, no build step — the public site is server
 * rendered and this is the only JavaScript on the page. It is small on purpose:
 * documentation has to work on a phone on a train, and every one of these
 * behaviours degrades to something usable if the script never arrives. The
 * sidebar is real links, the tabs are real content, the page is readable.
 */

/**
 * Chosen theme, applied before the first paint.
 *
 * Separate from the rest and inlined in <head>, because a page that renders
 * white and then turns dark is the flash every dark-mode implementation is
 * judged by. This runs before the body exists, so it cannot touch it.
 */
export const COLOR_MODE_SCRIPT = `
(function () {
  try {
    var stored = localStorage.getItem('doc-theme');
    var respect = document.documentElement.dataset.respectSystem === 'true';
    var fallback = document.documentElement.dataset.defaultTheme || 'light';
    var system = window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
    document.documentElement.dataset.theme = stored || (respect ? system : fallback);
  } catch (e) {}
})();
`;

export const THEME_SCRIPT = `
(function () {
  var doc = document;
  var root = doc.documentElement;

  function on(el, event, handler) { if (el) el.addEventListener(event, handler); }
  function all(selector, ctx) { return Array.prototype.slice.call((ctx || doc).querySelectorAll(selector)); }

  /* --- light and dark ---------------------------------------------------- */
  on(doc.querySelector('.doc-theme-toggle'), 'click', function () {
    var next = root.dataset.theme === 'dark' ? 'light' : 'dark';
    root.dataset.theme = next;
    try { localStorage.setItem('doc-theme', next); } catch (e) {}
  });

  /* --- announcement bar --------------------------------------------------- */
  var announcement = doc.querySelector('.doc-announcement');
  if (announcement) {
    var id = announcement.dataset.id || '';
    try {
      if (localStorage.getItem('doc-announcement-' + id) === 'closed') announcement.remove();
    } catch (e) {}
    on(announcement.querySelector('.doc-announcement-close'), 'click', function () {
      announcement.remove();
      try { localStorage.setItem('doc-announcement-' + id, 'closed'); } catch (e) {}
    });
  }

  /* --- dropdowns ---------------------------------------------------------- */
  all('.doc-dropdown').forEach(function (dropdown) {
    on(dropdown.querySelector('button'), 'click', function (event) {
      event.stopPropagation();
      var open = dropdown.dataset.open === 'true';
      all('.doc-dropdown').forEach(function (d) { d.dataset.open = 'false'; });
      dropdown.dataset.open = open ? 'false' : 'true';
    });
  });
  on(doc, 'click', function () {
    all('.doc-dropdown').forEach(function (d) { d.dataset.open = 'false'; });
  });

  /* --- sidebar ------------------------------------------------------------ */
  all('.doc-sidebar-category > button').forEach(function (button) {
    on(button, 'click', function () {
      var category = button.parentElement;
      var collapsed = category.dataset.collapsed === 'true';
      category.dataset.collapsed = collapsed ? 'false' : 'true';
      button.setAttribute('aria-expanded', collapsed ? 'true' : 'false');
      // Auto-collapse: opening one section closes its siblings, for a sidebar
      // long enough that two open sections push the third off the screen.
      if (collapsed && doc.body.dataset.autoCollapse === 'true') {
        Array.prototype.forEach.call(category.parentElement.children, function (sibling) {
          if (sibling !== category && sibling.classList.contains('doc-sidebar-category')) {
            sibling.dataset.collapsed = 'true';
          }
        });
      }
    });
  });

  var sidebar = doc.querySelector('.doc-sidebar');
  var shower = doc.querySelector('.doc-sidebar-show');
  function setSidebar(hidden) {
    if (!sidebar) return;
    sidebar.dataset.hidden = hidden ? 'true' : 'false';
    if (shower) shower.dataset.visible = hidden ? 'true' : 'false';
    try { localStorage.setItem('doc-sidebar-hidden', hidden ? 'true' : 'false'); } catch (e) {}
  }
  on(doc.querySelector('.doc-sidebar-hide'), 'click', function () { setSidebar(true); });
  on(shower, 'click', function () { setSidebar(false); });
  try {
    if (localStorage.getItem('doc-sidebar-hidden') === 'true') setSidebar(true);
  } catch (e) {}

  /* --- the sidebar on a phone --------------------------------------------- */
  var backdrop = doc.querySelector('.doc-backdrop');
  function setDrawer(open) {
    if (sidebar) sidebar.dataset.mobileOpen = open ? 'true' : 'false';
    if (backdrop) backdrop.dataset.open = open ? 'true' : 'false';
    doc.body.style.overflow = open ? 'hidden' : '';
  }
  on(doc.querySelector('.doc-menu-toggle'), 'click', function () {
    setDrawer(!(sidebar && sidebar.dataset.mobileOpen === 'true'));
  });
  on(backdrop, 'click', function () { setDrawer(false); });

  /* --- copy a snippet ------------------------------------------------------ */
  all('.doc-code-copy').forEach(function (button) {
    on(button, 'click', function () {
      var code = button.parentElement.querySelector('code');
      var text = code ? code.innerText : '';
      var done = function () {
        button.textContent = 'Copied';
        setTimeout(function () { button.textContent = 'Copy'; }, 1600);
      };
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(text).then(done, function () {});
        return;
      }
      // Older browsers, and any page not served over TLS, where the clipboard
      // API is not available at all.
      var area = doc.createElement('textarea');
      area.value = text;
      area.style.position = 'fixed';
      area.style.opacity = '0';
      doc.body.appendChild(area);
      area.select();
      try { doc.execCommand('copy'); done(); } catch (e) {}
      doc.body.removeChild(area);
    });
  });

  /* --- tabs ---------------------------------------------------------------- */
  // The row of buttons is built here, from the panels the server rendered.
  // Without this script every panel is visible with its own heading, which is
  // a worse page but never a wrong one.
  all('.doc-tabs').forEach(function (tabs, tabsIndex) {
    var panels = all('.doc-tab-panel', tabs);
    if (!panels.length) return;
    var list = doc.createElement('div');
    list.className = 'doc-tabs-list';
    list.setAttribute('role', 'tablist');
    panels.forEach(function (panel, i) {
      var value = panel.dataset.label;
      var id = 'doc-tab-' + tabsIndex + '-' + i;
      panel.id = id;
      panel.setAttribute('role', 'tabpanel');
      panel.hidden = i !== 0;
      var fallback = panel.querySelector('.doc-tab-fallback');
      if (fallback) fallback.remove();

      var button = doc.createElement('button');
      button.type = 'button';
      button.className = 'doc-tab';
      button.textContent = value;
      button.dataset.value = value;
      button.setAttribute('role', 'tab');
      button.setAttribute('aria-controls', id);
      button.setAttribute('aria-selected', i === 0 ? 'true' : 'false');
      list.appendChild(button);
    });
    tabs.insertBefore(list, tabs.firstChild);
  });

  function selectTab(group, value) {
    all('.doc-tabs').forEach(function (tabs) {
      if (group && tabs.dataset.group !== group) return;
      var buttons = all('.doc-tab', tabs);
      var chosen = buttons.filter(function (b) { return b.dataset.value === value; })[0];
      if (!chosen) return;
      buttons.forEach(function (button) {
        var selected = button === chosen;
        button.setAttribute('aria-selected', selected ? 'true' : 'false');
        var panel = doc.getElementById(button.getAttribute('aria-controls'));
        if (panel) panel.hidden = !selected;
      });
    });
  }
  all('.doc-tab').forEach(function (button) {
    on(button, 'click', function () {
      var tabs = button.closest('.doc-tabs');
      var group = tabs ? tabs.dataset.group : '';
      selectTab(group, button.dataset.value);
      // Remembered across pages, so choosing "bun" on the install page does not
      // have to be chosen again on every page after it.
      if (group) { try { localStorage.setItem('doc-tab-' + group, button.dataset.value); } catch (e) {} }
    });
  });
  all('.doc-tabs').forEach(function (tabs) {
    var group = tabs.dataset.group;
    if (!group) return;
    try {
      var saved = localStorage.getItem('doc-tab-' + group);
      if (saved) selectTab(group, saved);
    } catch (e) {}
  });

  /* --- which heading am I reading ------------------------------------------ */
  var links = all('.doc-toc a');
  if (links.length && 'IntersectionObserver' in window) {
    var byId = {};
    links.forEach(function (link) { byId[link.getAttribute('href').slice(1)] = link; });
    var visible = [];
    var observer = new IntersectionObserver(function (entries) {
      entries.forEach(function (entry) {
        var id = entry.target.id;
        var at = visible.indexOf(id);
        if (entry.isIntersecting && at === -1) visible.push(id);
        if (!entry.isIntersecting && at !== -1) visible.splice(at, 1);
      });
      // The topmost heading currently on screen, in document order — not the
      // most recently crossed, which jumps backwards when scrolling up.
      var order = Object.keys(byId);
      var active = order.filter(function (id) { return visible.indexOf(id) !== -1; })[0];
      links.forEach(function (link) {
        link.dataset.active = byId[active] === link ? 'true' : 'false';
      });
    }, { rootMargin: '-80px 0px -70% 0px' });
    Object.keys(byId).forEach(function (id) {
      var heading = doc.getElementById(id);
      if (heading) observer.observe(heading);
    });
  }

  /* --- search --------------------------------------------------------------- */
  var search = doc.querySelector('.doc-search input');
  var results = doc.querySelector('.doc-search-results');
  if (search && results) {
    var timer = null;
    var cursor = -1;
    function close() { results.dataset.open = 'false'; cursor = -1; }
    function run() {
      var query = search.value.trim();
      if (query.length < 2) { close(); return; }
      fetch(search.dataset.endpoint + '?q=' + encodeURIComponent(query))
        .then(function (r) { return r.json(); })
        .then(function (data) {
          var hits = (data && data.results) || [];
          if (!hits.length) {
            results.innerHTML = '<div class="doc-search-empty">No documents matched.</div>';
          } else {
            results.innerHTML = hits.map(function (hit) {
              return '<a class="doc-search-result" href="' + hit.href + '">' +
                '<strong></strong><span></span></a>';
            }).join('');
            // Text set as text, never as markup: a page title is content and
            // the search box is the one place a reader's own words come back
            // to them.
            all('.doc-search-result', results).forEach(function (node, i) {
              node.querySelector('strong').textContent = hits[i].title;
              node.querySelector('span').textContent = hits[i].excerpt || '';
            });
          }
          results.dataset.open = 'true';
          cursor = -1;
        })
        .catch(function () { close(); });
    }
    on(search, 'input', function () { clearTimeout(timer); timer = setTimeout(run, 180); });
    on(search, 'focus', function () { if (search.value.trim().length >= 2) run(); });
    on(search, 'keydown', function (event) {
      var hits = all('.doc-search-result', results);
      if (event.key === 'Escape') { close(); search.blur(); return; }
      if (!hits.length) return;
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault();
        cursor = (cursor + (event.key === 'ArrowDown' ? 1 : -1) + hits.length) % hits.length;
        hits.forEach(function (hit, i) { hit.dataset.active = i === cursor ? 'true' : 'false'; });
      }
      if (event.key === 'Enter' && cursor >= 0) { window.location.href = hits[cursor].href; }
    });
    on(doc, 'click', function (event) {
      if (!event.target.closest('.doc-search')) close();
    });
    // The shortcut every documentation site has, so it is where hands expect.
    on(doc, 'keydown', function (event) {
      if (event.key === '/' && doc.activeElement !== search &&
          !/^(INPUT|TEXTAREA)$/.test(doc.activeElement.tagName)) {
        event.preventDefault();
        search.focus();
      }
    });
  }
})();
`;
