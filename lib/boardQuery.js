/**
 * Find elements on a board by text or type (1.5.1).
 *
 * `board_get(ids)` answers "what does this element look like"; this answers
 * "which element is it" without reading the whole board. A 2,000-element
 * board is ~232 KB in the compact form, and every byte of it enters the
 * model's context just to locate one node whose title the user already
 * quoted.
 *
 * Pure and synchronous over the stored scene, like `applyPatch`: no file
 * access, no board identity, so it can be tested without a store.
 *
 * Rules, all of them observable in the returned matches:
 *
 *   - a bound label belongs to its container. The caller addresses a shape,
 *     not the text object riding on it, so a match reports the container and
 *     the container is reported once however many of its labels matched.
 *   - deleted elements never match. They are tombstones kept for undo.
 *   - text is matched against the *original* text, so a label the renderer
 *     wrapped across lines still matches what the user typed.
 *   - results are in layer order, bottom to top, which is the order the
 *     reader sees them in.
 *
 * A match carries no image bytes and no full element: id, type, a text
 * excerpt and a box are enough to disambiguate, and the caller still has to
 * `board_get(ids)` before patching.
 */

import { layerOrder } from "./boardFormat.js";

const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 50;
const EXCERPT = 120;

/** Lowercase the ASCII letters only; every other character is left alone. */
function asciiLower(value) {
  let out = "";
  for (const ch of value) out += ch >= "A" && ch <= "Z" ? ch.toLowerCase() : ch;
  return out;
}

/** The text a user would say they wrote: unwrapped source when there is one. */
function sourceText(element) {
  if (element?.type === "frame" && typeof element.name === "string") return element.name;
  const raw = typeof element?.originalText === "string" ? element.originalText : element?.text;
  return typeof raw === "string" ? raw.replace(/\r\n?/g, "\n") : "";
}

function excerpt(text) {
  return text.length > EXCERPT ? `${text.slice(0, EXCERPT)}…` : text;
}

/**
 * The element a match is reported as: a bound label's container, or itself.
 *
 * A label whose container is gone from the scene is reported as the standalone
 * text it effectively is, which is the same rule `compactScene` follows.
 */
function ownerOf(element, byId) {
  if (element.type !== "text" || typeof element.containerId !== "string") return element;
  const container = byId.get(element.containerId);
  return container && !container.isDeleted ? container : element;
}

/**
 * Search one scene.
 *
 * @param {Array<object>} elements the board's full element list
 * @param {{ text?: string, types?: string[], limit?: number, offset?: number }} query
 * @returns {{ ok: true, total: number, matches: Array<object>, nextOffset: number | null }
 *          | { ok: false, code: string, message: string }}
 */
export function queryElements(elements, query) {
  if (!query || typeof query !== "object" || Array.isArray(query)) {
    return { ok: false, code: "INVALID_QUERY", message: "query 必须是对象。" };
  }
  const { text, types } = query;
  const hasText = text !== undefined && text !== null;
  const hasTypes = types !== undefined && types !== null;
  if (!hasText && !hasTypes) {
    return { ok: false, code: "INVALID_QUERY", message: "query 至少要给出 text 或 types。" };
  }
  if (hasText && (typeof text !== "string" || !text.trim())) {
    return { ok: false, code: "INVALID_QUERY", message: "text 必须是非空字符串。" };
  }
  if (hasTypes && (!Array.isArray(types) || !types.length || types.some((t) => typeof t !== "string" || !t.trim()))) {
    return { ok: false, code: "INVALID_QUERY", message: "types 必须是非空的类型名数组。" };
  }
  const limit = query.limit === undefined ? DEFAULT_LIMIT : query.limit;
  const offset = query.offset === undefined ? 0 : query.offset;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_LIMIT) {
    return { ok: false, code: "INVALID_QUERY", message: `limit 必须是 1 到 ${MAX_LIMIT} 的整数。` };
  }
  if (!Number.isSafeInteger(offset) || offset < 0) {
    return { ok: false, code: "INVALID_QUERY", message: "offset 必须是非负整数。" };
  }

  const needle = hasText ? asciiLower(text.trim()) : null;
  const wanted = hasTypes ? new Set(types.map((t) => t.trim())) : null;
  const scene = Array.isArray(elements) ? elements : [];
  const byId = new Map();
  for (const element of scene) {
    if (element && typeof element.id === "string" && !element.isDeleted) byId.set(element.id, element);
  }

  // Layer order, so `offset`/`limit` page through what the reader sees.
  const ordered = layerOrder(scene.filter((element) => element && !element.isDeleted));
  const hits = new Map();
  for (const element of ordered) {
    const owner = ownerOf(element, byId);
    if (wanted && !wanted.has(owner.type)) continue;
    if (needle !== null) {
      const haystack = sourceText(element);
      if (!haystack || !asciiLower(haystack).includes(needle)) continue;
    }
    const existing = hits.get(owner.id);
    if (existing) {
      // The container is reported once; remember every label that matched.
      if (existing.text === null) existing.text = excerpt(sourceText(element));
      continue;
    }
    const label = sourceText(owner) || sourceText(element);
    hits.set(owner.id, {
      id: owner.id,
      t: owner.type,
      ...(Array.isArray(owner.groupIds) && owner.groupIds.length ? { groupIds: owner.groupIds } : {}),
      ...(owner.frameId ? { frameId: owner.frameId } : {}),
      text: label ? excerpt(label) : null,
      x: owner.x,
      y: owner.y,
      w: owner.width,
      h: owner.height,
    });
  }

  const all = [...hits.values()];
  const matches = all.slice(offset, offset + limit);
  const nextOffset = offset + matches.length < all.length ? offset + matches.length : null;
  return { ok: true, total: all.length, matches, nextOffset };
}

export const QUERY_LIMIT = { DEFAULT_LIMIT, MAX_LIMIT };
