/**
 * Startup choice recovery for a preview card.
 *
 * Pure decisions only: the page (preview.jsx) still owns every piece of state
 * — `mounted`, `currentBoardId`, `aliasChecking`, `aliasUnknown`, `readUnknown`,
 * `manualPicked`, the picker flags — and passes what the recovery needs as
 * arguments. Nothing here writes page state, storage or the view-state handle;
 * the bounded reads themselves (persistence / alias index / view-state keeper)
 * are started by the page and stay in the page's own order.
 */

import { isSafePreviewBoardId, resolvePreviewChoice, resolvePreviewStart } from "./previewChoice.js";

/** The board id the bounded view-state read restored, if any. */
export function viewStateBoardOf(viewStart) {
  return viewStart?.ok ? viewStart.boardId : null;
}

/**
 * Startup board for a card whose choice is scoped by its own `pc` (route `?pc=`,
 * or the `pc` recovered from the instance alias).
 *
 * The card's own record, route or alias answers at once and never waits for the
 * bounded view-state read (1.4.7 fast display). Only when none of them names a
 * board is the view-state slot consulted, exactly once.
 */
export async function resolvePcStart(resolvePcScoped, input, viewStartPromise) {
  const immediate = resolvePcScoped({ ...input, viewStateBoardId: null });
  if (immediate) return immediate;
  const viewStart = await viewStartPromise;
  return resolvePcScoped({ ...input, viewStateBoardId: viewStateBoardOf(viewStart) });
}

/**
 * Startup board for a 1.4.5 card (no `pc`): the view-state slot ranks above an
 * automatic record, so the bounded view-state read is always awaited before
 * the decision is made.
 */
export async function resolveLegacyStart(input, viewStartPromise) {
  const viewStart = await viewStartPromise;
  return resolvePreviewStart({ ...input, viewStateBoardId: viewStateBoardOf(viewStart) });
}

/**
 * The stored record a late card may restore: a valid board id or nothing. A
 * corrupt record is treated as absent and never shadows anything else.
 */
export function safeStoredChoice(storageRaw) {
  const stored = resolvePreviewChoice({ storageRaw });
  return stored && isSafePreviewBoardId(stored.boardId) ? stored : null;
}
