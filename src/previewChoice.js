/**
 * Which board one preview card is bound to.
 *
 * `hana.state` keeps the choice for this process: scrolling the card away,
 * reloading the page, and an app reload all read it back. Exiting HanaAgent
 * drops that memory. The durable copy is one storage key per card instance,
 * so two preview cards in the same conversation do not overwrite each other,
 * and a late-mounting card does not inherit whichever board was shared last.
 *
 * The key is derived only from the host-stamped card instance id. A missing
 * or odd id is refused rather than folded into a shared key.
 */

import { unwrapStored } from "./storageValue.js";

export const PREVIEW_CHOICE_PREFIX = "ui:previewChoice.";

/** Host card instance ids observed in chat are `a_` plus hex. Keep the alphabet tight. */
const INSTANCE_ID = /^[A-Za-z0-9_-]{1,128}$/;

/**
 * Board ids travel in routes, storage keys and URLs. Same rule as the backend
 * (`lib/boardStore.js` `isSafeBoardId`), kept pure here so the preview choice
 * module can load without node-only modules.
 */
export function isSafePreviewBoardId(boardId) {
  return typeof boardId === "string" && /^[a-z0-9][a-z0-9_-]{0,63}$/.test(boardId);
}

/**
 * Read the display-only `?board=` parameter from a preview route.
 *
 * The host copies the card route's query string into the iframe address, so a
 * stream card can arrive as `/preview.html?board=<id>`. That is a hint for what
 * to show, never an identity or an authorization: only one `board` value is
 * accepted and it must match the safe board-id alphabet. Anything else is
 * ignored so the existing remembered/binding/picker fallbacks still apply.
 */
export function previewBoardIdFromQuery(search) {
  if (typeof search !== "string" || !search) return null;
  let params;
  try {
    params = new URLSearchParams(search);
  } catch {
    return null;
  }
  const values = params.getAll("board");
  if (values.length !== 1) return null;
  return isSafePreviewBoardId(values[0]) ? values[0] : null;
}

/**
 * @param {unknown} cardInstanceId
 * @returns {string | null}
 */
export function previewChoiceKey(cardInstanceId) {
  const id = normalizeInstanceId(cardInstanceId);
  return id ? PREVIEW_CHOICE_PREFIX + id : null;
}

/**
 * @param {unknown} cardInstanceId
 * @returns {string | null}
 */
export function normalizeInstanceId(cardInstanceId) {
  if (typeof cardInstanceId !== "string") return null;
  const id = cardInstanceId.trim();
  return INSTANCE_ID.test(id) ? id : null;
}

/**
 * @param {unknown} context `hana.surface.getContext()` snapshot.
 * @returns {string | null}
 */
export function cardInstanceIdFromContext(context) {
  if (!context || typeof context !== "object") return null;
  return normalizeInstanceId(context.cardInstanceId);
}

/**
 * Read a board id out of either store.
 *
 * `hana.state.get` has been seen as `{ value }` and as `{ state: { previewBoardId } }`.
 * `hana.storage.global.get` arrives as `{ key, value }`, and the stored value is
 * `{ boardId, at }` (or, tolerated, a bare id string). `unwrapStored` already
 * accepts the envelope and a future bare value; this adds the state shape.
 *
 * @param {unknown} raw
 * @returns {string | null}
 */
export function boardIdFromRecord(raw) {
  const value = unwrapStored(raw);
  if (typeof value === "string") return value.trim() || null;
  if (!value || typeof value !== "object") return null;
  const direct = value.boardId ?? value.previewBoardId;
  if (typeof direct === "string" && direct.trim()) return direct.trim();
  const nested = value.state?.previewBoardId;
  return typeof nested === "string" && nested.trim() ? nested.trim() : null;
}

/**
 * Where a stored preview choice came from. Records written before 1.4.1 have no
 * `source` and were always a person picking a board, so they count as manual.
 * Automatic associations (route parameter or task binding) are marked `auto` so
 * a later explicit selection or route parameter can still supersede them.
 */
export function previewChoiceSource(raw) {
  const value = unwrapStored(raw);
  if (value && typeof value === "object" && !Array.isArray(value)) {
    return value.source === "auto" ? "auto" : "manual";
  }
  return "manual";
}

/**
 * Same-process state wins when it has an id. After a restart that slot is
 * empty, and the per-card storage record is the one that remains.
 * Neither record is allowed to fall through to a global "last shared" board.
 *
 * @param {{ stateRaw?: unknown, storageRaw?: unknown }} sources
 * @returns {{ boardId: string, source: "manual" | "auto" } | null}
 */
export function resolvePreviewChoice({ stateRaw = null, storageRaw = null } = {}) {
  const stateId = boardIdFromRecord(stateRaw);
  const storageId = boardIdFromRecord(storageRaw);
  if (stateId) {
    return {
      boardId: stateId,
      source: storageId === stateId ? previewChoiceSource(storageRaw) : "manual",
    };
  }
  if (storageId) return { boardId: storageId, source: previewChoiceSource(storageRaw) };
  return null;
}

/**
 * Same-process state wins when it has an id. After a restart that slot is
 * empty, and the per-card storage record is the one that remains.
 * Neither record is allowed to fall through to a global "last shared" board.
 *
 * @param {{ stateRaw?: unknown, storageRaw?: unknown }} sources
 * @returns {string | null}
 */
export function resolvePreviewBoardId({ stateRaw = null, storageRaw = null } = {}) {
  return resolvePreviewChoice({ stateRaw, storageRaw })?.boardId ?? null;
}

/**
 * Which board a preview document shows at startup.
 *
 * Priority: an explicit/manual remembered choice, then the route's display
 * parameter, then the same-view view-state slot, then an automatically stored
 * association. Only when none of them answers does the card wait for a task
 * binding or show the picker. There is deliberately no "last shared board"
 * fallback.
 *
 * @param {{ stateRaw?: unknown, storageRaw?: unknown, queryBoardId?: unknown, viewStateBoardId?: unknown }} sources
 * @returns {{ boardId: string, source: "manual" | "query" | "viewState" | "auto" } | null}
 */
export function resolvePreviewStart({
  stateRaw = null,
  storageRaw = null,
  queryBoardId = null,
  viewStateBoardId = null,
} = {}) {
  const remembered = resolvePreviewChoice({ stateRaw, storageRaw });
  if (remembered && remembered.source !== "auto") {
    return { boardId: remembered.boardId, source: "manual" };
  }
  if (isSafePreviewBoardId(queryBoardId)) {
    return { boardId: queryBoardId, source: "query" };
  }
  if (isSafePreviewBoardId(viewStateBoardId)) {
    return { boardId: viewStateBoardId, source: "viewState" };
  }
  if (remembered) return { boardId: remembered.boardId, source: "auto" };
  return null;
}

/**
 * Whether a returned task binding may name this card's board.
 *
 * Only a card that has not chosen anything and has not been picked by hand may
 * be associated automatically. A manual pick always wins, and an existing
 * displayed choice is not replaced by a later binding.
 */
export function bindingBoardId(binding, { manualChosen = false, chosenBoardId = null } = {}) {
  if (manualChosen || chosenBoardId) return null;
  if (!binding || typeof binding !== "object") return null;
  return isSafePreviewBoardId(binding.boardId) ? binding.boardId : null;
}

/**
 * Wait briefly for the host-stamped card instance id.
 *
 * The host stamps it during the surface handshake. The snapshot is usually
 * already there by the time a page module runs; wait briefly when it is not,
 * then proceed without an id rather than blocking the UI forever.
 *
 * @param {any} surface `hana.surface`
 * @param {number} timeoutMs
 * @returns {Promise<string | null>}
 */
export function waitForCardInstanceId(surface, timeoutMs = 1500) {
  const current = surface?.getContext?.() ?? null;
  const currentId = cardInstanceIdFromContext(current);
  if (currentId || typeof surface?.onContextChanged !== "function") {
    return Promise.resolve(currentId);
  }
  return new Promise((resolve) => {
    let settled = false;
    let stop = () => {};
    let timer = 0;
    const finish = (context) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      stop();
      resolve(cardInstanceIdFromContext(context));
    };
    stop = surface.onContextChanged((next) => {
      if (!cardInstanceIdFromContext(next)) return;
      finish(next);
    });
    timer = setTimeout(() => finish(surface.getContext?.() ?? null), timeoutMs);
  });
}
