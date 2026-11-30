// Bottom-left dock for the Synthigy tools (@synthigy/tooling), loaded straight
// from a CDN — see ./README.md. Config: window.SYNTHIGY_TOOLS = { endpoint,
// xsql, dataset, demoLogin, position, bundle, bundleCss }. No dependency, no
// build step; safe to include on any page.
//
// The bundle registers one element, <synthigy-tools>: Model, Data, Files and
// Logs behind one header, full-viewport and fixed. It presents itself: the
// host sets `open` (and picks a tool with showTool), the element clears
// `open` itself when the visitor closes it and dispatches `close`. So this
// file has no overlay or close button of its own; it sets the attribute and
// listens.
//
// Sign-in is the element's own: a popup on the engine that returns to
// /synthigy-callback.html at this page's origin (each demo serves
// examples/shared/synthigy-callback.html there, and the Synthigy Tools app
// lists that URL among its redirects). The page never navigates, and the
// element renews its tokens and restores the session after a reload in a
// hidden frame on the engine, so nothing here survives a reload on purpose.
(function () {
  "use strict";

  var TOOLING_VERSION = "0.3.4";
  var CDN = "https://cdn.jsdelivr.net/npm/@synthigy/tooling@" + TOOLING_VERSION + "/dist/";
  var cfg = window.SYNTHIGY_TOOLS || {};
  var endpoint = cfg.endpoint || window.location.origin;
  var LAST_OPEN_KEY = "syn-tools-last-open";

  // Published CDN bundle by default — that IS the pitch. A demo overrides
  // with `bundle`/`bundleCss` when a locally built copy exists (each BFF
  // injects those only if examples/shared/vendor/tooling/ is on disk; see
  // examples/scripts/build-tooling.sh), which is how a component change is
  // tested live before @synthigy/tooling is republished.
  var bundleJs = cfg.bundle || (CDN + "tooling.js");
  var bundleCss = cfg.bundleCss || (CDN + "tooling.css");
  var isLocalBundle = !!cfg.bundle;

  // `.xsql` sources to open Data with — the very files the demo's codegen
  // reads, so the console shows the queries behind the page instead of a
  // blank buffer. Fetched once and handed to the element as `xsql`.
  // Data names a workspace by its flush-left `@workspace "name"` header; a
  // source without one gets one here, from its file name, rather than in the
  // file itself, which is a codegen input.
  var xsqlUrls = cfg.xsql || [];
  var xsqlTexts = null;
  function hasWorkspace(text) {
    var lines = text.split("\n");
    for (var i = 0; i < lines.length; i++) {
      if (!lines[i].trim()) continue;
      if (/^@workspace\s+"/.test(lines[i])) return true;
      if (/^\S/.test(lines[i])) return false;   // an op line ends the header
    }
    return false;
  }
  function withWorkspace(text, url) {
    if (hasWorkspace(text)) return text;
    var base = (url.split("?")[0].split("/").pop() || "queries").replace(/\.xsql$/, "");
    var name = base.replace(/[-_]+/g, " ").replace(/\b\w/g, function (c) {
      return c.toUpperCase();
    });
    return '@workspace "' + name + '"\n\n' + text;
  }
  function loadXsql() {
    if (!xsqlUrls.length) return Promise.resolve([]);
    if (xsqlTexts) return Promise.resolve(xsqlTexts);
    return Promise.all(xsqlUrls.map(function (u) {
      return fetch(u, { credentials: "same-origin" })
        .then(function (r) { return r.ok ? r.text() : null; })
        .then(function (t) { return t == null ? null : withWorkspace(t, u); })
        .catch(function () { return null; });
    })).then(function (texts) {
      xsqlTexts = texts.filter(Boolean);
      return xsqlTexts;
    });
  }

  // The dock's keys are the ones pages, tours and tour.json files already use
  // ("console" for Data); `tool` is the element's own name for each.
  var TOOLS = [
    { key: "model", tool: "model", label: "Model", glyph: "▦", accent: "#7c8cff", tour: true },
    { key: "console", tool: "data", label: "Data", glyph: "⌘", accent: "#38d6b0", tour: true },
    { key: "files", tool: "files", label: "Files", glyph: "▤", accent: "#e58bd8", tour: false },
    { key: "logs", tool: "logs", label: "Logs", glyph: "≡", accent: "#f0b429", tour: true }
  ];
  function byKey(key) {
    for (var i = 0; i < TOOLS.length; i++) {
      if (TOOLS[i].key === key || TOOLS[i].tool === key) return TOOLS[i];
    }
    return null;
  }

  // Bottom-LEFT by default: two of the four demos already own the
  // bottom-right corner (movies' debug ribbon at z-index 9999 — which simply
  // covered this dock — and music's toasts, which this dock covered in turn).
  // Bottom-left is clear in all of them. `position: "right"` overrides.
  var SIDE = cfg.position === "right" ? "right" : "left";

  // `admin`/`admin` is the seeded superuser on every demo instance
  // (bootstrap-instance.sh). The dock names it; the engine's sign-in page
  // names it too (shared/login-page). Override with
  // window.SYNTHIGY_TOOLS.demoLogin = "user / pw", or false to hide it.
  var DEMO_LOGIN = cfg.demoLogin !== undefined ? cfg.demoLogin : "admin / admin";

  function rememberOpen(key) {
    try { window.sessionStorage.setItem(LAST_OPEN_KEY, key); } catch (e) { /* private mode */ }
  }
  function openedBefore() {
    try { return !!window.sessionStorage.getItem(LAST_OPEN_KEY); } catch (e) { return false; }
  }

  var STYLE = [
    // Colours are variables, so a page can dress the dock in its own theme
    // (shared/theme.css does, for the footer); the fallbacks are the dark
    // floating dock.
    ".syn-tools-dock{position:fixed;bottom:16px;z-index:9997;display:flex;",
    "flex-direction:column;gap:8px;font-family:var(--syn-dock-font,system-ui,sans-serif)}",
    ".syn-tools-dock[data-side=left]{left:16px;align-items:flex-start}",
    ".syn-tools-dock[data-side=right]{right:16px;align-items:flex-end}",
    ".syn-tools-btn{display:flex;align-items:center;gap:9px;padding:9px 15px 9px 12px;",
    "border-radius:999px;border:1px solid var(--syn-dock-border,rgba(255,255,255,.12));cursor:pointer;",
    "background:var(--syn-dock-bg,#14151b);color:var(--syn-dock-fg,#e7e9ee);font-size:13px;font-weight:600;font-family:inherit;",
    "letter-spacing:.01em;box-shadow:var(--syn-dock-shadow,0 4px 14px rgba(0,0,0,.35));",
    "transition:transform .16s,background .16s,border-color .16s,box-shadow .16s}",
    ".syn-tools-btn:hover{background:var(--syn-dock-bg-hover,#1b1d26);transform:translateY(-1px);",
    "border-color:color-mix(in srgb,var(--a) 55%,transparent);",
    "box-shadow:0 6px 18px rgba(0,0,0,.4),0 0 0 3px color-mix(in srgb,var(--a) 16%,transparent)}",
    ".syn-tools-btn:active{transform:translateY(0)}",
    ".syn-tools-chip{display:flex;align-items:stretch}",
    ".syn-tools-chip--tour .syn-tools-btn{border-top-right-radius:0;border-bottom-right-radius:0;padding-right:12px}",
    ".syn-tools-tour{display:flex;align-items:center;gap:5px;padding:0 13px 0 10px;cursor:pointer;",
    "border-radius:0 999px 999px 0;border:1px solid var(--syn-dock-border,rgba(255,255,255,.12));border-left-color:var(--syn-dock-divider,rgba(255,255,255,.06));",
    "background:var(--syn-dock-bg,#14151b);color:var(--syn-dock-muted,#8b8f99);font-weight:600;font-size:11px;font-family:inherit;letter-spacing:.04em;",
    "box-shadow:var(--syn-dock-shadow,0 4px 14px rgba(0,0,0,.35));transition:color .16s,background .16s,border-color .16s}",
    ".syn-tools-tour:hover{color:var(--a);background:var(--syn-dock-bg-hover,#1b1d26);border-color:color-mix(in srgb,var(--a) 55%,transparent)}",
    ".syn-tools-tour[aria-busy=true]{cursor:progress;color:var(--a)}",
    ".syn-tools-btn[aria-busy=true]{cursor:progress}",
    ".syn-tools-btn[aria-busy=true] .g{animation:syn-tools-spin .9s linear infinite}",
    "@keyframes syn-tools-spin{to{transform:rotate(360deg)}}",
    ".syn-tools-btn .g{display:grid;place-items:center;width:20px;height:20px;",
    "border-radius:6px;font-size:13px;line-height:1;color:var(--a);",
    "background:color-mix(in srgb,var(--a) 15%,transparent)}",
    ".syn-tools-hint{display:inline-flex;align-items:center;gap:6px;font-size:10.5px;",
    "color:#8b8f99;background:rgba(20,21,27,.9);padding:3px 9px;border-radius:999px;",
    "border:1px solid rgba(255,255,255,.08);line-height:1.5;white-space:nowrap;",
    "max-width:100%;cursor:default}",
    ".syn-tools-hint b{color:#c9ccd3;font-weight:600;font-family:ui-monospace,monospace}",
    ".syn-tools-hint i{font-style:normal;color:#6f7480}",
    "@media (prefers-reduced-motion:no-preference){",
    ".syn-tools-dock--invite .syn-tools-btn{animation:syn-tools-breathe 2.6s ease-in-out 3}",
    ".syn-tools-dock--invite .syn-tools-chip:nth-child(3) .syn-tools-btn{animation-delay:.12s}",
    ".syn-tools-dock--invite .syn-tools-chip:nth-child(4) .syn-tools-btn{animation-delay:.24s}",
    ".syn-tools-dock--invite .syn-tools-chip:nth-child(5) .syn-tools-btn{animation-delay:.36s}}",
    "@keyframes syn-tools-breathe{0%,100%{box-shadow:0 4px 14px rgba(0,0,0,.35)}",
    "50%{box-shadow:0 4px 14px rgba(0,0,0,.35),0 0 0 6px color-mix(in srgb,var(--a) 13%,transparent)}}",
    /* driver.js turns pointer events off outside the spotlit element, which
       lives in the tools' shadow root: keep them live during a tour. */
    ".driver-active synthigy-tools{pointer-events:auto}"
  ].join("");

  var styled = false;
  function ensureStyle() {
    if (styled) return;
    styled = true;
    var el = document.createElement("style");
    el.textContent = STYLE;
    document.head.appendChild(el);
  }

  var loading = null;
  function loadBundle() {
    if (loading) return loading;
    loading = new Promise(function (resolve, reject) {
      var css = document.createElement("link");
      css.rel = "stylesheet";
      css.href = bundleCss;
      document.head.appendChild(css);

      var script = document.createElement("script");
      script.src = bundleJs;
      script.onload = function () {
        customElements.whenDefined("synthigy-tools").then(resolve);
      };
      script.onerror = function () { loading = null; reject(new Error("tooling bundle failed to load")); };
      document.head.appendChild(script);
    });
    return loading;
  }

  var dockEl = null;
  var toolsEl = null;
  var current = null;   // the dock key last opened, for the close event

  // A page can react to a tool opening or closing without knowing anything
  // about the element — the movies tour uses `synthigy-tools:close` to pick
  // its guided tour back up where the visitor left it.
  function notify(kind, key) {
    try {
      document.dispatchEvent(new CustomEvent("synthigy-tools:" + kind, { detail: { tool: key } }));
    } catch (e) { /* ancient browser — the dock still works */ }
  }

  // Created once and left in the DOM: closed, it is hidden, and its session
  // stays. `endpoint` is the engine's BASE url. `xsql` is set before the
  // first `open`, when the element reads it.
  function element(xsql) {
    if (toolsEl) return toolsEl;
    var el = document.createElement("synthigy-tools");
    el.setAttribute("endpoint", endpoint);
    if (xsql && xsql.length) el.xsql = xsql;
    el.addEventListener("close", function () {
      el.removeAttribute("open");
      notify("close", current);
    });
    document.body.appendChild(el);
    toolsEl = el;
    return el;
  }

  // The tools keep their theme in localStorage (light unless toggled). They
  // open over the page, so they open in the page's theme: dark demos get a
  // dark modeler, a light brand a light one. `theme: "light"|"dark"` in
  // SYNTHIGY_TOOLS overrides.
  var THEME_KEY = "synthigy-modeling-theme";
  function pageTheme() {
    if (cfg.theme === "light" || cfg.theme === "dark") return cfg.theme;
    var h = document.documentElement;
    var t = h.getAttribute("data-theme");
    if (t === "light" || t === "dark") return t;
    return h.classList.contains("dark") ? "dark" : "light";
  }
  function matchTheme(el) {
    var t = pageTheme();
    try { window.localStorage.setItem(THEME_KEY, t); } catch (e) { /* private mode */ }
    if (el) { if (t === "dark") el.setAttribute("data-theme", "dark"); else el.removeAttribute("data-theme"); }
  }

  function openTool(tool) {
    ensureStyle();
    matchTheme(null);
    rememberOpen(tool.key);
    if (dockEl) dockEl.classList.remove("syn-tools-dock--invite");
    var btn = dockEl && dockEl.querySelector('[data-tour="rail:' + tool.key + '"]');
    if (btn) btn.setAttribute("aria-busy", "true");
    Promise.all([loadBundle(), loadXsql()]).then(function (r) {
      if (btn) btn.removeAttribute("aria-busy");
      var el = element(r[1]);
      if (!el.hasAttribute("open")) matchTheme(el);
      // showTool switches an open element, or sets the tool a closed one
      // opens on.
      el.showTool(tool.tool);
      el.setAttribute("open", "");
      current = tool.key;
      notify("open", tool.key);
      if (tool.key === "model") openDataset(el);
    }, function (err) {
      if (btn) btn.removeAttribute("aria-busy");
      window.alert("Couldn't load Synthigy tooling: " + err.message);
    });
  }

  // `dataset`: the modeler starts on "No dataset open" until a dataset is
  // picked, which a first-time visitor (and a tour step anchored on an
  // entity) never gets past. Name the demo's dataset and the rail picks it
  // through the modeler's own Open dataset list — only while nothing is open,
  // so a dataset the visitor opened is never replaced. Behind Sign In there
  // is nothing to click yet; the poll waits it out.
  function openDataset(el) {
    var name = cfg.dataset;
    if (!name) return;
    var tries = 0, asked = false;
    (function poll() {
      if (!el.hasAttribute("open") || ++tries > 600) return;
      var outer = el.shadowRoot;
      var host = outer && outer.querySelector("synthigy-tools-model");
      var root = host && host.shadowRoot;
      var gate = outer && outer.querySelector(".sy-gate");
      if (root && !gate) {
        if (!root.querySelector(".empty-canvas") && !root.querySelector("dialog.sy-switcher[open]")) return;
        var rows = root.querySelectorAll("dialog.sy-switcher[open] .sw-row");
        for (var i = 0; i < rows.length; i++) {
          var label = rows[i].querySelector(".sw-row-name");
          if (label && label.textContent.trim() === name) { rows[i].click(); return; }
        }
        // Listed, and not there (movies before its guide deploys): close the
        // list the way the visitor would (Escape), back to "No dataset open".
        if (asked && rows.length) {
          var dialog = root.querySelector("dialog.sy-switcher[open]");
          if (dialog) dialog.dispatchEvent(new KeyboardEvent("keydown",
            { key: "Escape", code: "Escape", bubbles: true, composed: true, cancelable: true }));
          return;
        }
        var openBtn = !asked && root.querySelector(".empty-canvas-actions .sy-btn--primary");
        if (openBtn) { openBtn.click(); asked = true; }
      }
      setTimeout(poll, 100);
    })();
  }

  function buildDock() {
    ensureStyle();
    var dock = document.createElement("div");
    dockEl = dock;
    dock.className = "syn-tools-dock" + (openedBefore() ? "" : " syn-tools-dock--invite");
    dock.setAttribute("data-side", SIDE);

    // One short line — it sits over page content, so it stays out of the way;
    // the full sentence is the tooltip.
    var hint = document.createElement("div");
    hint.className = "syn-tools-hint";
    hint.title = (isLocalBundle
      ? "Locally built @synthigy/tooling (not the CDN) — examples/scripts/build-tooling.sh"
      : "The published @synthigy/tooling " + TOOLING_VERSION + ", loaded from a CDN — not demo code") +
      (DEMO_LOGIN ? ". Sign in with " + DEMO_LOGIN : "");
    hint.innerHTML = (DEMO_LOGIN ? "sign in <b>" + DEMO_LOGIN + "</b>" : "@synthigy/tooling") +
      (isLocalBundle ? " <i>· local build</i>" : "");
    dock.appendChild(hint);

    TOOLS.forEach(function (tool) {
      var chip = document.createElement("div");
      chip.className = "syn-tools-chip" + (tool.tour ? " syn-tools-chip--tour" : "");
      chip.style.setProperty("--a", tool.accent);

      var btn = document.createElement("button");
      btn.type = "button";
      btn.className = "syn-tools-btn";
      btn.setAttribute("data-tour", "rail:" + tool.key);
      btn.innerHTML = '<span class="g">' + tool.glyph + "</span><span>" + tool.label + "</span>";
      btn.addEventListener("click", function () { openTool(tool); });
      chip.appendChild(btn);

      if (tool.tour) {
        var tourBtn = document.createElement("button");
        tourBtn.type = "button";
        tourBtn.className = "syn-tools-tour";
        tourBtn.title = "Take the " + tool.label.toLowerCase() + " tour";
        tourBtn.setAttribute("data-tour", "rail-tour:" + tool.key);
        tourBtn.textContent = "tour";
        tourBtn.addEventListener("click", function () {
          dock.classList.remove("syn-tools-dock--invite");
          runToolTour(tool.key, tourBtn);
        });
        chip.appendChild(tourBtn);
      }
      dock.appendChild(chip);
    });
    document.body.appendChild(dock);
  }

  // Programmatic open — same effect as a dock click, for a page that wants to
  // hand the visitor straight to a tool (e.g. the movies guide's "Open it in
  // the modeler" callout after a deploy). key is "model" | "console" (or
  // "data") | "files" | "logs"; returns false for an unknown key.
  function openByKey(key) {
    var tool = byKey(key);
    if (!tool) return false;
    openTool(tool);
    return true;
  }

  // What the tours read: the element, which tool it shows, and that tool's
  // shadow root.
  function shown() {
    if (!toolsEl || !toolsEl.hasAttribute("open") || !toolsEl.shadowRoot) return null;
    var pane = toolsEl.shadowRoot.querySelector(".sy-tools-pane:not(.hidden)");
    var tool = pane && byKey(pane.getAttribute("data-tool"));
    return tool ? tool.key : null;
  }
  function close() { if (toolsEl) toolsEl.removeAttribute("open"); }

  cfg.open = openByKey;
  cfg.close = close;
  cfg.shown = shown;
  cfg.element = function () { return toolsEl; };
  cfg.tool = function (key) { var t = byKey(key); return t ? t.tool : null; };
  window.SYNTHIGY_TOOLS = cfg;

  // Tool tours run on shared/scenario.js, which a demo page normally loads
  // itself; fetched here only when it is missing.
  var scenarioLoad = null;
  function loadScenario() {
    if (window.SynthigyScenario) return Promise.resolve();
    if (scenarioLoad) return scenarioLoad;
    scenarioLoad = new Promise(function (resolve, reject) {
      var el = document.createElement("script");
      el.src = (window.SYNTHIGY_BASE || "") + "/scenario.js";
      el.onload = resolve;
      el.onerror = function () { scenarioLoad = null; reject(new Error("/scenario.js failed to load")); };
      document.head.appendChild(el);
    });
    return scenarioLoad;
  }
  function runToolTour(key, btn) {
    if (btn) btn.setAttribute("aria-busy", "true");
    loadScenario().then(function () { return window.SynthigyScenario.tool(key); })
      .then(function () { if (btn) btn.removeAttribute("aria-busy"); },
            function (err) {
              if (btn) btn.removeAttribute("aria-busy");
              window.alert("Couldn't load the tour: " + err.message);
            });
  }
  cfg.tour = runToolTour;

  function init() {
    // The dock is for the visitor, and the visitor is in the top window.
    if (window.self === window.top) buildDock();
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init);
  } else {
    init();
  }
})();
