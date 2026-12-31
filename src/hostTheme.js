/**
 * Reading the host's light/dark, without assuming the host told us.
 *
 * Why this exists: the plugin iframe URL is stamped by the host with
 * `hana-theme-appearance`, but only conditionally —
 *
 *   ```js
 *   const r = ei(themeId);
 *   if (!r) return;                                  // no appearance, no param
 *   url.searchParams.set("hana-theme-appearance", r);
 * ```
 *
 * A theme that does not declare an appearance gets no parameter, the SDK's
 * snapshot carries `appearance: undefined`, and a card that reads
 * `appearance === "dark" ? "dark" : "light"` is then permanently light. It does
 * not fail visibly, which is the worst part: there is no error, no event, and
 * nothing to retry. The canvas simply never follows.
 *
 * So the declared field is treated as a hint, and the host's actual stylesheet
 * is treated as the truth. The host injects its theme CSS into the plugin frame
 * (`<style data-hana-theme-style>`), and that CSS is what the user is looking
 * at — measuring it cannot disagree with the app the way a missing field can.
 *
 * Precedence, in order:
 *
 *   1. `appearance` from the snapshot, when it is actually present. Cheapest and
 *      authoritative when the host bothers to send it.
 *   2. The luminance of the host's own background token. This is the fallback
 *      that actually carries the feature — but only once
 *      `syncHostThemeAttribute` has made the host's stylesheet match something.
 *   3. Light. What the canvas already was, and a card that repaints itself dark
 *      on a guess is a surprise rather than a match.
 *
 * The attribute is the load-bearing part. Every shipped theme except the default
 * is written as `[data-theme="<id>"]` with no bare `:root` rule — of the ten
 * themes on disk only `warm-paper.css` carries `:root:not([data-theme])`. The
 * SDK reports the active id but never sets the attribute, so in a plugin frame
 * the host's sheet matches **nothing** and the only thing defining `--bg` is
 * this app's own light fallback. Without the attribute, step 2 is a tautology:
 * it reports what this file says, not what the host says.
 */

/** The attribute every host theme selector is written against. */
export const THEME_ATTR = "data-theme";

/** 宿主主题样式表落在哪：`<style data-hana-theme-style>`，SDK 与这里共用同一个元素。 */
export const THEME_STYLE_ATTR = "data-hana-theme-style";

/**
 * Put the host's active theme id on the document element.
 *
 * This is what makes the host stylesheet apply at all. It is also what makes
 * every other host token work in the card — `--text`, `--border-muted`, the
 * spacing and radius scale — so the card's own chrome stops depending on
 * hand-copied light values and starts using the theme the user actually picked.
 *
 * Deliberately never *clears* the attribute. An absent attribute is what lets
 * the default theme's `:root:not([data-theme])` rule apply, so removing it would
 * be a change rather than a no-op. When the host has not given us an id there is
 * nothing to say either way, and leaving the page as it is keeps the last known
 * theme on screen instead of snapping back to the default.
 */
export function syncHostThemeAttribute(themeId, doc) {
  const el = doc?.documentElement;
  if (!el) return;
  const id = typeof themeId === "string" ? themeId.trim() : "";
  if (!id) return;
  if (el.getAttribute(THEME_ATTR) === id) return;
  el.setAttribute(THEME_ATTR, id);
}

/**
 * Background tokens to try, most reliable first.
 *
 * `--bg` is the host's app canvas; `--sidebar-bg` is the left rail. They agree
 * on appearance in every shipped theme, and either one is enough. The raw
 * fallbacks only apply when the host injected no CSS at all.
 */
const BACKGROUND_VARS = ["--bg", "--sidebar-bg", "--bg-card"];

/** Where a background token's value can come from, in the same order. */
const RAW_FALLBACKS = ["--bg", "--sidebar-bg", "--bg-card"];

/**
 * Classify a CSS colour by how much light is in it.
 *
 * Deliberately not a colour library. The input is a host design token, so it is
 * always a hex or an rgb/rgba literal, and the only question is whether it reads
 * as a light or a dark surface to a human. Relative luminance from the sRGB
 * primaries is the standard weighting for that, and the 0.5 cut is the usual
 * mid-grey. The exact value sitting on the cut is `#808080` (128/255 = 0.502);
 * note that CSS's own "mid grey" `#767676` is *below* it at 0.463, and so reads
 * as dark. That is correct, not an off-by-one — a surface at #767676 is darker
 * than the light backgrounds it would have to be confused with.
 *
 * Exported separately from the DOM access so it can be tested without a browser.
 */
export function classifyLuminance(value) {
  const raw = String(value ?? "").trim();
  if (!raw) return null;

  const rgb = parseColor(raw);
  if (!rgb) return null;

  // Rec. 709 luminance, in 0..1.
  const luminance = (0.2126 * rgb[0] + 0.7152 * rgb[1] + 0.0722 * rgb[2]) / 255;
  return luminance >= 0.5 ? "light" : "dark";
}

/** `#rgb`, `#rrggbb`, `#rrggbbaa`, `rgb()`, `rgba()`. Anything else is null. */
function parseColor(value) {
  const text = value.trim().toLowerCase();

  if (text.startsWith("#")) {
    const hex = text.slice(1);
    // Strip an alpha suffix: the canvas ignores it and a theme that sets
    // `#1e1e1eff` is still opaque.
    const body = hex.length === 8 || hex.length === 4 ? hex.slice(0, hex.length === 8 ? 6 : 3) : hex;
    if (body.length === 3) {
      const [r, g, b] = body.split("");
      return [parseInt(r + r, 16), parseInt(g + g, 16), parseInt(b + b, 16)];
    }
    if (body.length === 6 && /^[0-9a-f]{6}$/.test(body)) {
      return [
        parseInt(body.slice(0, 2), 16),
        parseInt(body.slice(2, 4), 16),
        parseInt(body.slice(4, 6), 16),
      ];
    }
    return null;
  }

  const fn = text.match(/^rgba?\(([^)]+)\)$/);
  if (fn) {
    const parts = fn[1].split(/[\s,/]+/).filter(Boolean).slice(0, 3);
    if (parts.length < 3) return null;
    const [r, g, b] = parts.map((p) => (p.endsWith("%") ? (parseFloat(p) / 100) * 255 : parseFloat(p)));
    return [r, g, b].every((n) => Number.isFinite(n)) ? [r, g, b] : null;
  }

  return null;
}

/**
 * The theme snapshot's declared appearance, or null when it did not declare one.
 *
 * The distinction matters. `undefined` means "the host was silent", which sends
 * the caller to the stylesheet; folding it into "light" is what made the canvas
 * stuck.
 */
export function declaredAppearance(snapshot) {
  const raw = snapshot?.appearance;
  return raw === "dark" || raw === "light" ? raw : null;
}

/**
 * Measure the appearance from the host's own CSS, in a document.
 *
 * Pass `null` for `doc` to skip the DOM entirely (tests, or a non-browser host).
 */
export function measureAppearance(doc) {
  if (!doc?.documentElement || typeof getComputedStyle !== "function") return null;

  let style;
  try {
    style = getComputedStyle(doc.documentElement);
  } catch {
    return null;
  }

  for (const name of BACKGROUND_VARS) {
    const declared = classifyLuminance(style.getPropertyValue(name));
    if (declared) return declared;
  }
  return null;
}

/**
 * The whole decision, in one place, so the card and the sidebar cannot drift.
 */
export function resolveAppearance(snapshot, doc) {
  return declaredAppearance(snapshot) ?? measureAppearance(doc) ?? "light";
}

/** Test-only: the raw token names, so a test can assert they are not inlined wrong. */
export const BACKGROUND_VAR_NAMES = Object.freeze([...BACKGROUND_VARS, ...RAW_FALLBACKS]);

export { RAW_FALLBACKS as RAW_BACKGROUND_VARS };

/**
 * 跟随宿主主题（1.4.3 · WB-114）：设属性、注入样式表、退订，卡片与侧栏共用这一份。
 *
 * 为什么收进这里：这两段代码原来各写各异，而且都错在自己那一半。侧栏那份每次
 * `apply` 都无条件 `fetch` 一次，可启动时 `apply` 被调两次（先 `getSnapshot`，再
 * `subscribe` 的立即回调），同一份 CSS 于是被拉两遍；它还丢掉了 `subscribe` 的返回
 * 值，于是永远退订不了。卡片那份根本没注入，全靠 SDK 自己去注入，而 SDK 只在主题
 * *变化* 时注入、首次加载不注入，所以卡片打开时并没有样式表。
 *
 * `doc` 与 `fetchImpl` 都可注入，和本文件其他函数一样：纯函数好测，也照抄它不引用
 * `hana` 的约定（这个文件会被打进卡片 bundle，不能有 Node-only 依赖）。
 *
 * 契约：
 *
 *   - 任何情况都返回一个可调用的 cleanup；没有主题能力时返回空操作。
 *   - 不抛错：订阅或读快照失败就 `console.warn` 并返回空 cleanup。响亮是故意的——
 *     静默 catch 在这个仓里曾把一个缺失的 import 藏了三个版本。
 *   - `data-theme` 仍由 `syncHostThemeAttribute` 落，不在这里另写一份。
 *   - 同一个 `cssUrl` 连续两次只 `fetch` 一次；失败不记进「已注入」，下次快照还会重试。
 *   - 被取代的响应不得覆盖更新的主题：请求带序号，回来的序号不是最新的就丢弃。
 *   - 每个快照都回调 `onSnapshot(snapshot)`，包括启动时那一次；属性在回调之前落下，
 *     否则回调里量到的是这张卡自己的浅色兜底而不是宿主当前的主题。
 *   - 样式表真的落地（`writeSheet` 成功）之后，用最新的快照再回调一次 `onSnapshot`。
 *     为什么要有这一下：样式表是异步落地的（`fetch` 之后才 append 到 `<head>`），
 *     回调那一刻量到的是本卡自己的浅色兜底，不是宿主当前的配色；守着 rAF 再量一次
 *     也只是约一帧后，本地 `fetch` 慢于一帧时仍会停在浅色——而「未声明 `appearance`
 *     的主题」正是靠注入才能量对的那一类，不重量的话注入在首帧等于白做。只在请求
 *     仍是最新且未 `disposed` 时回调：被取代的请求既不写表也不重量；失败（拉不到、
 *     非 ok）不回调；`onSnapshot` 不是函数时保持空操作。回调里不得反过来触发注入，
 *     这条方向是单向的。
 *   - cleanup 退订，并让在途的 `fetch` 失效。
 */
export function followHostTheme(
  themeSurface,
  { onSnapshot, doc = globalThis.document, fetchImpl = globalThis.fetch } = {},
) {
  const noop = () => {};

  if (!themeSurface || typeof themeSurface.subscribe !== "function") {
    // 这个槽位没有主题能力（或整块 `hana.theme` 都不存在）。说出来而不是咽下去：
    // 真出事的时候，日志是唯一能告诉人「为什么卡片没跟上」的地方。
    console.warn("[excalidraw] host theme surface unavailable, keeping the fallback appearance");
    return noop;
  }

  let disposed = false;
  /** 已经写进文档、或正在写的那份样式表地址；同一个地址不重复 fetch。 */
  let activeUrl = null;
  /** 请求序号。回来的不是最新那号，就说明它已经被更新的主题取代了。 */
  let seq = 0;
  /** 最近一次 `apply` 拿到的快照，样式表落地后要用它再量一次。 */
  let lastSnapshot;

  /** 回调 `onSnapshot`；不是函数就空操作，抛错不得把跟随带崩。 */
  const notify = (snapshot) => {
    if (typeof onSnapshot !== "function") return;
    try {
      onSnapshot(snapshot);
    } catch (err) {
      console.warn("[excalidraw] host theme snapshot handler failed:", err);
    }
  };

  /** 把 CSS 写进文档里唯一那个 `<style data-hana-theme-style>`。 */
  const writeSheet = (css) => {
    let el = doc?.querySelector?.(`style[${THEME_STYLE_ATTR}]`);
    if (!el) {
      if (typeof doc?.createElement !== "function" || !doc?.head) {
        throw new Error("no document to put the host stylesheet in");
      }
      el = doc.createElement("style");
      el.setAttribute(THEME_STYLE_ATTR, "");
      doc.head.appendChild(el);
    }
    el.textContent = css;
  };

  const inject = async (cssUrl) => {
    if (typeof cssUrl !== "string" || !cssUrl) return;
    // 启动时 `apply` 会被调两次（主动读一次 + subscribe 的立即回调），同一份地址
    // 只该拉一次。
    if (cssUrl === activeUrl) return;

    const mine = (seq += 1);
    activeUrl = cssUrl;
    try {
      const response = await fetchImpl(cssUrl, { credentials: "same-origin" });
      if (disposed || mine !== seq) return;
      if (!response?.ok) throw new Error(`HTTP ${response?.status ?? "?"}`);
      const css = await response.text();
      if (disposed || mine !== seq) return;
      writeSheet(css);
      // 样式表终于落地了，用最新快照再量一次。此时量到的才是宿主当前的配色；
      // 上面那次回调量到的是本卡的浅色兜底。只在这里回调，不回头触发注入。
      notify(lastSnapshot);
    } catch (err) {
      // 失败不记成「已注入」：下次主题变化还要能重试。只有在自己仍是最新那号时
      // 才清，别把已经被取代的那份的记忆清掉。
      if (mine === seq && activeUrl === cssUrl) activeUrl = null;
      if (disposed || mine !== seq) return;
      console.warn("[excalidraw] host theme stylesheet failed to load:", err);
    }
  };

  const apply = (snapshot) => {
    if (disposed) return;
    lastSnapshot = snapshot;
    // 属性先落，再回调：回调要量宿主样式表，属性没落下时量到的是本卡的浅色兜底。
    try {
      syncHostThemeAttribute(snapshot?.theme, doc);
    } catch (err) {
      console.warn("[excalidraw] host theme attribute failed:", err);
    }
    void inject(snapshot?.cssUrl);
    notify(snapshot);
  };

  let off;
  try {
    // `subscribe` 会立刻用当前快照回调一次；这里再主动读一次，覆盖两次之间发生的
    // 主题切换。重复的那次由上面按 `cssUrl` 去重，不会再 fetch 一遍。
    apply(typeof themeSurface.getSnapshot === "function" ? themeSurface.getSnapshot() : undefined);
    off = themeSurface.subscribe(apply);
  } catch (err) {
    // 没有主题能力就保持种子值和兜底配色。响亮，理由同上。
    console.warn("[excalidraw] host theme subscribe failed, staying on the seeded theme:", err);
    disposed = true;
    seq += 1;
    return noop;
  }

  return () => {
    if (disposed) return;
    disposed = true;
    seq += 1;
    try {
      if (typeof off === "function") off();
    } catch (err) {
      console.warn("[excalidraw] host theme unsubscribe failed:", err);
    }
  };
}
