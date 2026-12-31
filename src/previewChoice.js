/**
 * Which board one preview card is bound to.
 *
 * 1.4.6: every preview card route carries its own `pc` (`?board=<id>&pc=<32 hex>`,
 * or `?pc=<32 hex>`). The durable copy of a card's choice is one storage key per
 * `pc` (`ui:previewBinding.<pc>`), so the card survives reopen with a new host
 * instance id, detaching, and an app restart. A card opened without a usable
 * `pc` keeps the 1.4.5 rule: one storage key per host-stamped card instance id,
 * and without one only the per-instance `hana.state` slot (session). Neither is
 * ever shared between cards and neither falls back to a global "last shared"
 * board.
 *
 * `pc` is a binding key, never an identity: it is only ever read from the card
 * route / alias record. The host-stamped instance id comes from
 * `hana.surface.getContext()` only (never from `pc`), and the two are kept
 * apart by source — task claims read the host id, durable keys read `pc` first.
 * A host instance id that happens to look like 32 hex is still a valid
 * instance id; the shape alone never decides what a value is.
 *
 * The alias index (`ui:previewAlias.<instanceId>` → `{ pc, boardId }`) only
 * points at the pc key and the original route board when the host strips the
 * route query on reopen. It never copies a manual choice and never writes the
 * legacy `ui:previewChoice.<instanceId>` key.
 */

import { unwrapStored } from "./storageValue.js";

export const PREVIEW_CHOICE_PREFIX = "ui:previewChoice.";
export const PREVIEW_BINDING_PREFIX = "ui:previewBinding.";
export const PREVIEW_ALIAS_PREFIX = "ui:previewAlias.";

/** Host card instance ids observed in chat are `a_` plus hex. Keep the alphabet tight. */
const INSTANCE_ID = /^[A-Za-z0-9_-]{1,128}$/;

/** A preview card's own route token: 32 lowercase hex. Binding key only. */
const PREVIEW_PC = /^[0-9a-f]{32}$/;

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
 * `pc` from a card route: exactly one `pc` value and it must be 32 lowercase
 * hex, character for character. Duplicates, other values or other cases are
 * refused as if absent (the card then behaves like a 1.4.5 card).
 *
 * @param {unknown} pc
 * @returns {string | null}
 */
export function normalizePreviewPc(pc) {
  return typeof pc === "string" && PREVIEW_PC.test(pc) ? pc : null;
}

/**
 * Read the card's own `?pc=` token from a preview route. Same strictness as
 * the board parameter: one value only, exact 32 lowercase hex.
 *
 * @param {unknown} search
 * @returns {string | null}
 */
export function previewPcFromQuery(search) {
  if (typeof search !== "string" || !search) return null;
  let params;
  try {
    params = new URLSearchParams(search);
  } catch {
    return null;
  }
  const values = params.getAll("pc");
  if (values.length !== 1) return null;
  return normalizePreviewPc(values[0]);
}

/**
 * Both display hints a preview route may carry.
 * @param {unknown} search
 * @returns {{ boardId: string | null, pc: string | null }}
 */
export function previewRouteFromQuery(search) {
  return { boardId: previewBoardIdFromQuery(search), pc: previewPcFromQuery(search) };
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
 * Durable per-card key for a card that carries its own route token.
 * @param {unknown} pc
 * @returns {string | null}
 */
export function previewBindingKey(pc) {
  const id = normalizePreviewPc(pc);
  return id ? PREVIEW_BINDING_PREFIX + id : null;
}

/**
 * Index key: host card instance id → the card's `pc` and original route board.
 * @param {unknown} cardInstanceId
 * @returns {string | null}
 */
export function previewAliasKey(cardInstanceId) {
  const id = normalizeInstanceId(cardInstanceId);
  return id ? PREVIEW_ALIAS_PREFIX + id : null;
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
 * Validate an alias record read back from `ui:previewAlias.<instanceId>`.
 * Only `{ pc, boardId }` is meaningful; anything without a strict `pc` is
 * ignored, and the board must be a safe id (or null).
 *
 * @param {unknown} raw
 * @returns {{ pc: string, boardId: string | null } | null}
 */
export function previewAliasRecord(raw) {
  const value = unwrapStored(raw);
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const pc = normalizePreviewPc(value.pc);
  if (!pc) return null;
  return {
    pc,
    boardId: isSafePreviewBoardId(value.boardId) ? value.boardId : null,
  };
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
  pcScoped = false,
} = {}) {
  if (pcScoped) return resolvePcScopedStart({ storageRaw, queryBoardId, viewStateBoardId });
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
 * Startup decision for a card whose choice is scoped by its own `pc`
 * (route `?pc=`, or the `pc` recovered from the instance alias).
 *
 * Priority: a manual pick > the route's own `?board=` (original board opens
 * automatically) > the durable automatic association (task binding) > the
 * original route board recorded in the alias > the same-view slot. A durable
 * `auto` beats `viewState` on purpose: `viewState` belongs to the view and can
 * be left over from whatever else that view showed, while the `auto` record is
 * this card's own binding.
 *
 * @param {{ storageRaw?: unknown, queryBoardId?: unknown, aliasBoardId?: unknown, viewStateBoardId?: unknown }} [sources]
 * @returns {{ boardId: string, source: "manual" | "query" | "auto" | "alias" | "viewState" } | null}
 */
export function resolvePcScopedStart({
  storageRaw = null,
  queryBoardId = null,
  aliasBoardId = null,
  viewStateBoardId = null,
} = {}) {
  // A stored board that is not a safe board id is treated as absent, so a
  // corrupt record can never shadow a valid route board.
  const rememberedRaw = resolvePreviewChoice({ storageRaw });
  const remembered = rememberedRaw && isSafePreviewBoardId(rememberedRaw.boardId) ? rememberedRaw : null;
  if (remembered && remembered.source !== "auto") {
    return { boardId: remembered.boardId, source: "manual" };
  }
  if (isSafePreviewBoardId(queryBoardId)) {
    return { boardId: queryBoardId, source: "query" };
  }
  if (remembered) return { boardId: remembered.boardId, source: "auto" };
  if (isSafePreviewBoardId(aliasBoardId)) {
    return { boardId: aliasBoardId, source: "alias" };
  }
  if (isSafePreviewBoardId(viewStateBoardId)) {
    return { boardId: viewStateBoardId, source: "viewState" };
  }
  return null;
}

/**
 * Whether a choice should be written to this card's durable record, and as
 * which source.
 *
 * - A manual pick is always explicit and is always written (even when the
 *   earlier read was unknown: the person just chose it).
 * - When the stored record could not be read (timeout, rejection), an
 *   automatic association must NOT be written back: it could overwrite an
 *   older manual pick that this page simply failed to read.
 * - A `pc`-scoped card never writes the route's own board or the view-state
 *   slot back as `auto`: the route board is already in the route, and a
 *   view-state slot is not this card's record.
 * - Without a `pc`, the 1.4.5 meaning is kept: query / viewState / binding
 *   associations are stored as `auto` so a later explicit pick still wins.
 *
 * @param {{ source?: string, pcScoped?: boolean, readUnknown?: boolean }} [options]
 * @returns {{ remember: boolean, storedSource: "manual" | "auto" }}
 */
export function previewRememberPlan({ source = "manual", pcScoped = false, readUnknown = false } = {}) {
  if (source === "manual") return { remember: true, storedSource: "manual" };
  if (readUnknown) return { remember: false, storedSource: "auto" };
  if (pcScoped && (source === "query" || source === "viewState" || source === "alias")) {
    return { remember: false, storedSource: "auto" };
  }
  return { remember: true, storedSource: "auto" };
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

/**
 * Keep watching for the host-stamped card instance id after the startup wait
 * gave up. Calls `onId` once with the first valid id and then stops watching.
 * Returns a stop function; a surface without `onContextChanged` (or one that
 * already carries an id) simply never calls back.
 *
 * Only this card's own surface is watched, so a late id can never be borrowed
 * from another card.
 *
 * @param {any} surface `hana.surface`
 * @param {(id: string) => void} onId
 * @returns {() => void}
 */
export function watchCardInstanceId(surface, onId) {
  if (!surface || typeof surface.onContextChanged !== "function") return () => {};
  let settled = false;
  let off = null;
  const stop = () => {
    if (!off) return;
    const undo = off;
    off = null;
    try {
      undo();
    } catch {
      /* best-effort unsubscribe */
    }
  };
  const finish = (context) => {
    if (settled) return;
    const id = cardInstanceIdFromContext(context);
    if (!id) return;
    settled = true;
    stop();
    try {
      onId?.(id);
    } catch (error) {
      console.warn("[excalidraw] preview late instance id handler failed:", error?.message || error);
    }
  };
  try {
    off = surface.onContextChanged((next) => finish(next)) || null;
  } catch {
    return () => {};
  }
  // The id may have landed between the wait's deadline and this subscription.
  finish(surface.getContext?.() ?? null);
  return () => {
    settled = true;
    stop();
  };
}
