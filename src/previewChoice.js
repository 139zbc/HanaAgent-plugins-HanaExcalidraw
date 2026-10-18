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
 * Same-process state wins when it has an id. After a restart that slot is
 * empty, and the per-card storage record is the one that remains.
 * Neither record is allowed to fall through to a global "last shared" board.
 *
 * @param {{ stateRaw?: unknown, storageRaw?: unknown }} sources
 * @returns {string | null}
 */
export function resolvePreviewBoardId({ stateRaw = null, storageRaw = null } = {}) {
  return boardIdFromRecord(stateRaw) || boardIdFromRecord(storageRaw) || null;
}
