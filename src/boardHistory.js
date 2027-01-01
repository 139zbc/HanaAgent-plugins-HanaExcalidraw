/**
 * Undo/redo isolation between boards (1.5.1, fail-closed in 1.5.2).
 *
 * The editor instance is reused when the user switches boards: `applyBoard`
 * repaints the next scene through `updateScene` with
 * `CaptureUpdateAction.NEVER`, which keeps an agent's edit out of the undo
 * stack but says nothing about the deltas the *previous* board already
 * recorded. Those deltas describe another board's elements — including a
 * pasted image and its file bytes. Pressing Ctrl+Z on the board that is now on
 * screen therefore applied a foreign delta: a deleted image element and its
 * 240 KB data URL landed in the current board's file (observed on
 * 2026-12-31, main board 47,568 → 289,165 bytes).
 *
 * The rule is narrow on purpose:
 *
 *   - a *different* board takes over the canvas → the history belongs to the
 *     board that left, so it is cleared;
 *   - a board leaves and nothing replaces it yet (the board was deleted) → the
 *     canvas is empty and the stacks still describe the board that is gone, so
 *     they are cleared too;
 *   - the *same* board is repainted (a remote edit, a theme change, a forced
 *     refresh, a failed switch that leaves the old board in place) → the
 *     history is the user's own work on this board and must survive.
 *
 * 1.5.2 distinction: "the same board needs no clear" and "the clear failed" are
 * no longer one boolean. `applyBoardHistory` returns one of `same`, `cleared`
 * or `blocked`; `blocked` means the old stacks may still be there and the
 * caller has to stop offering an editable/saveable canvas (with a reload
 * entry) instead of merely logging a warning. Once blocked, the state stays
 * blocked — a late request for the board that *owns* the stale stacks answers
 * `blocked`, not `same`, so it cannot flip editing back on.
 *
 * `owner` is what the stacks describe, which is not always what
 * `loadedBoardId` says: a deleted board nulls that id while the stacks are
 * still full of its deltas. The caller keeps the owner in its own ref for
 * exactly that reason.
 *
 * All decisions are exported as pure functions so they can be tested without a
 * browser; `clearBoardHistory` degrades to a no-op when a future editor build
 * stops exposing `history.clear`.
 */

function owners(value) {
  return typeof value === "string" && value ? value : null;
}

/**
 * Whether taking `nextBoardId` onto the canvas must drop the undo/redo stacks.
 *
 * @param {string | null | undefined} owner board the stacks currently describe
 * @param {string | null | undefined} nextBoardId board about to be on the canvas, or null for none
 * @returns {boolean}
 */
export function shouldClearHistory(owner, nextBoardId) {
  return owners(owner) !== owners(nextBoardId);
}

/**
 * Drop the editor's undo and redo stacks, reporting why it did or did not.
 *
 * `history.clear()` empties both stacks in Excalidraw 0.18.0-6917251
 * (`resetHistory` → `this.history.clear()`), so an undo right after a switch
 * has nothing to apply and writes nothing.
 *
 * @param {{ history?: { clear?: () => unknown } } | null | undefined} editor
 * @returns {{ ok: boolean, reason: "cleared" | "missing-api" | "threw" }}
 */
export function clearBoardHistoryResult(editor) {
  const clear = editor?.history?.clear;
  if (typeof clear !== "function") return { ok: false, reason: "missing-api" };
  try {
    clear.call(editor.history);
    return { ok: true, reason: "cleared" };
  } catch (err) {
    // A failed clear must never take a board switch down with it; the caller
    // reads `ok: false` and closes the editable canvas instead.
    console.warn("[excalidraw] could not clear the editor history:", err?.message || err);
    return { ok: false, reason: "threw" };
  }
}

/**
 * Boolean view kept for callers from 1.5.1.
 *
 * @param {{ history?: { clear?: () => unknown } } | null | undefined} editor
 * @returns {boolean} true when the stacks were cleared
 */
export function clearBoardHistory(editor) {
  return clearBoardHistoryResult(editor).ok;
}

/**
 * Decide and perform the history hand-off for one board change.
 *
 * `blocked` is sticky: once the caller recorded a failed clear, every later
 * call (including an old board's late request, whose id still equals `owner`)
 * answers `blocked` until the page is reloaded and a fresh editor exists.
 *
 * @param {{ owner?: string | null, blocked?: boolean } | null | undefined} state
 * @param {string | null | undefined} nextBoardId
 * @param {{ history?: { clear?: () => unknown } } | null | undefined} editor
 * @returns {{
 *   status: "same" | "cleared" | "blocked",
 *   owner: string | null,
 *   reason: "same-board" | "already-blocked" | "no-editor" | "cleared" | "missing-api" | "threw",
 * }}
 */
export function applyBoardHistory(state, nextBoardId, editor) {
  const from = owners(state?.owner);
  const to = owners(nextBoardId);
  if (state?.blocked) return { status: "blocked", owner: from, reason: "already-blocked" };
  if (from === to) return { status: "same", owner: from, reason: "same-board" };
  // No editor yet means no stacks exist: the canvas has not mounted, so there
  // is nothing that could belong to another board. Record the owner and move
  // on rather than retrying this on every later repaint.
  if (!editor) return { status: "cleared", owner: to, reason: "no-editor" };
  const cleared = clearBoardHistoryResult(editor);
  if (!cleared.ok) return { status: "blocked", owner: from, reason: cleared.reason };
  return { status: "cleared", owner: to, reason: "cleared" };
}
