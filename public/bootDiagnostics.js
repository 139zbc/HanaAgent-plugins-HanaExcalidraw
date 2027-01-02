/* Boot diagnostics shared by the four pages (board / preview / standalone / sidebar).
 *
 * A blank card carries zero evidence on its own. A module script that is
 * silently refused never fires window.onerror, and a resource that fails to
 * load (`<script src>`, `<link href>`, an image) is dispatched at the element
 * itself, so it never reaches a bubble listener on `window` either. So each
 * page pre-registers `window.__boardDiag` inline (that has to work when nothing
 * else does) and loads this classic script right after it, before the module
 * graph is requested. Four copies of the same bookkeeping drifted apart once
 * already: the sidebar had no `resources` field and reported `module` as its
 * mount truth, which its own entry never set. One implementation instead.
 *
 * Classic script on purpose — no `import`, no `export`: Vite copies `public/`
 * verbatim and rewrites the `/bootDiagnostics.js` reference in the built HTML to
 * a relative one (the app is served under /api/apps/<id>/ui/).
 */
(function () {
  var doc = document;
  var body = doc.body;
  var view = (body && body.getAttribute("data-view")) || "unknown";
  var diag = window.__boardDiag;
  if (!diag || typeof diag !== "object" || Array.isArray(diag)) {
    diag = { inline: false };
    window.__boardDiag = diag;
  }
  diag.view = view;
  if (typeof diag.inline !== "boolean") diag.inline = false;
  if (typeof diag.module !== "boolean") diag.module = false;
  if (typeof diag.mounted !== "boolean") diag.mounted = false;
  if (!Array.isArray(diag.csp)) diag.csp = [];
  if (!Array.isArray(diag.errors)) diag.errors = [];
  if (!Array.isArray(diag.resources)) diag.resources = [];

  doc.addEventListener("securitypolicyviolation", function (e) {
    diag.csp.push((e.violatedDirective || "?") + " :: " + (e.blockedURI || e.sourceFile || "?"));
  });

  // Capture phase: a failed resource has no message, only a target element.
  window.addEventListener("error", function (e) {
    var target = e && e.target;
    if (target && target !== window && (target.tagName || target.nodeName)) {
      var tag = String(target.tagName || target.nodeName).toLowerCase();
      var url = target.src || target.href || "";
      diag.errors.push("resource: " + tag + (url ? " @ " + url : ""));
      return;
    }
    diag.errors.push(
      String((e && (e.message || e.type)) || "unknown") +
      (e && e.filename ? " @ " + e.filename : "") +
      (e && e.lineno ? ":" + e.lineno : "")
    );
  }, true);

  window.addEventListener("unhandledrejection", function (e) {
    var r = e && e.reason;
    diag.errors.push("rejection: " + ((r && (r.message || r)) || r));
  });

  var bootEl = doc.getElementById("boot-diag");
  var hintEl = doc.getElementById("boot-hint");

  function readResources() {
    try {
      diag.resources = performance.getEntriesByType("resource").map(function (r) {
        return r.name.split("/").pop() + "=" + (r.responseStatus === undefined ? "?" : r.responseStatus);
      });
    } catch (err) { diag.resources = ["<unreadable>"]; }
  }

  function render() {
    if (!bootEl) return;
    readResources();
    var root = doc.getElementById("root");
    bootEl.textContent =
      "view=" + diag.view +
      " inline=" + diag.inline +
      " module=" + diag.module +
      " mounted=" + diag.mounted +
      " bootStillThere=" + (root && root.querySelector(".boot") ? "yes" : "no") +
      "\nerrors=" + (diag.errors.length ? diag.errors.join(" | ") : "(none)") +
      "\ncsp=" + (diag.csp.length ? diag.csp.join(" | ") : "(none)") +
      "\nresources=" + (diag.resources.length ? diag.resources.join(" ") : "(none)");
    if (diag.errors.length && hintEl) {
      hintEl.className = "boot-hint err";
      hintEl.textContent = "脚本报错，详情见下方。";
    }
  }

  if (bootEl) {
    render();
    setTimeout(render, 1500);
    setTimeout(render, 4000);
  } else {
    // No room for a boot screen (the panel is a 200px column): the console is
    // the only place left. `mounted` is the mount truth, not `module`.
    setTimeout(function () {
      readResources();
      console.info(
        "[excalidraw] " + (diag.view === "board-sidebar" ? "sidebar" : diag.view) + " diagnostics:",
        "mounted=" + (diag.mounted ? "yes" : "no"),
        "module=" + (diag.module ? "yes" : "no"),
        "errors=" + (diag.errors.length ? diag.errors.join(" | ") : "(none)"),
        "csp=" + (diag.csp.length ? diag.csp.join(" | ") : "(none)"),
        "resources=" + (diag.resources.length ? diag.resources.join(" ") : "(none)")
      );
    }, 1200);
  }
})();
