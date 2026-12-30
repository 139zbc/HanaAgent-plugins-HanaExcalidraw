/**
 * Export configuration for `@excalidraw/excalidraw@0.18.0-6917251`.
 *
 * The pinned package removed `exportToBlob` / `exportToSvg` and exposes
 * `exportScene({ type, data, config })` instead. Rendering options that used to
 * ride inside `appState` (`exportEmbedScene`, `exportBackground`,
 * `exportWithDarkMode`, `exportScale`) now belong to `config`; `data.appState`
 * only carries the scene settings the package keeps for exports.
 *
 * Two things here are not cosmetic:
 *
 * 1. **`embedScene: true`.** Without it, Excalidraw writes a picture: a PNG
 *    whose only chunks are IHDR/IDAT/IEND, and an SVG whose only comment is the
 *    always-present `svg-source:excalidraw` marker. Both open fine, but they open
 *    as *an image*, not as the diagram — nothing to edit. With it, the scene JSON
 *    rides along inside the file (a `tEXt` chunk for PNG, a comment for SVG) and
 *    the file re-imports as elements.
 *
 * 2. **An explicit 1× scale and explicit background.** Old `exportToBlob` used
 *    `appState.exportScale` (default 1) and forced `exportBackground: true`;
 *    the new package defaults `exportScale` to the device pixel ratio, so
 *    leaving it unset would silently change output dimensions on HiDPI
 *    screens. `scale` is therefore fixed here, and `canvasBackgroundColor` is
 *    passed explicitly (or `false` when transparency is requested).
 *
 * Pure and exported so flags and sizes can be asserted without a canvas.
 */

/** Largest side for an agent-render preview PNG. */
export const RENDER_MAX_SIDE = 4096;

/**
 * The `config` object `exportScene` expects.
 *
 * `appState` is the live editor state; only the scene fields survive into the
 * export because `exportScene` cleans `data.appState` itself. Theme follows the
 * old `exportWithDarkMode` flag (default light), not host UI appearance: a
 * board drawn in dark mode is a light document rendered through a CSS filter,
 * so exporting with the dark filter would bake the filter into the file.
 */
export function exportSceneConfig(appState, {
  embedScene = false,
  padding = 16,
  scale = 1,
  background = true,
  onProgress,
  allowLargeScene,
} = {}) {
  const source = appState && typeof appState === "object" ? appState : {};
  const backgroundValue = typeof source.viewBackgroundColor === "string" && source.viewBackgroundColor.trim()
    ? source.viewBackgroundColor
    : "#ffffff";
  const config = {
    theme: source.exportWithDarkMode === true ? "dark" : "light",
    canvasBackgroundColor: background === false ? false : backgroundValue,
    padding,
    scale,
  };
  if (embedScene === true) config.embedScene = true;
  if (typeof onProgress === "function") config.onProgress = onProgress;
  if (allowLargeScene === true) config.allowLargeScene = true;
  return config;
}

/**
 * Scale multiplier for a bounded agent-render preview.
 *
 * `exportScene`'s `scale` callback receives the export dimensions at scale 1,
 * padding included, and returns the multiplier. Capping the longest side keeps
 * the PNG useful to read without producing a 20000px image.
 */
export function renderScale(width, height, { limit = RENDER_MAX_SIDE, scale = 1 } = {}) {
  const w = Number.isFinite(width) && width > 0 ? width : 1;
  const h = Number.isFinite(height) && height > 0 ? height : 1;
  const requested = Number.isFinite(scale) && scale > 0 ? scale : 1;
  const maxSide = Math.max(w, h) || 1;
  // Never exceed either the requested scale or the longest-side budget:
  // 3000px at 2× is 6000px, and 5000px at 0.5× must stay at 0.5× rather than
  // being forced up to the 4096px ceiling.
  const applied = Math.min(requested, limit / maxSide);
  return {
    scale: applied,
    width: Math.max(1, Math.round(w * applied)),
    height: Math.max(1, Math.round(h * applied)),
  };
}

/**
 * Empty default retained for callers exporting scenes without images.
 * Image exports must pass the referenced scene's files instead.
 */
export const EXPORT_FILES = Object.freeze({});
