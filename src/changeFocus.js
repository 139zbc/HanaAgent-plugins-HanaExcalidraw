/**
 * Which elements a preview card should point at for one committed change
 * (1.5.1, scope/ownership hardened in 1.5.2).
 *
 * The backend stores, per card, the ids a `board_patch` reported and the
 * revision it produced. The card reads the board itself and resolves those ids
 * against what is on the canvas *now*: the board may have moved on since the
 * patch, the target may have been deleted, and an id is only ever a name.
 *
 * Pure, so every case can be tested without a browser:
 *
 *   - the viewport range is the *direct* targets plus their bound labels.
 *     Linked elements (e.g. a distant arrow end) are reported as a count only:
 *     one far-away linked node must not shrink the framing of the actual edit;
 *   - a target that is gone is dropped, and if all direct targets are gone —
 *     or the change was a pure deletion — the card offers no locate action and
 *     never frames other elements instead;
 *   - a bound label travels with its container, because a title edit changed
 *     the label and framing the shape alone would leave the change off-screen;
 *   - a board that has moved past the recorded revision is reported as `stale`,
 *     which is information for the reader, not a refusal to point;
 *   - a record over the supported limit degrades explicitly (first N targets,
 *     `degraded: true`) rather than failing a patch that already committed;
 *   - `evaluateFocusOwnership` checks the card's own `pc`, the read the record
 *     belongs to, the card's binding record and the board on screen. Unknown or
 *     inconsistent identity only disables locating; it never blocks viewing.
 *
 * Nothing here selects anything: a highlight is drawn by the caller as view
 * state and never becomes an element, a revision or an undo step.
 */

const MAX_LABEL_DEPTH = 4;

/** Same ceiling as the backend focus record (`lib/previewFocus.js` MAX_IDS). */
export const MAX_FOCUS_IDS = 128;

/** Ceiling for the viewport target set (direct containers + bound labels). */
export const MAX_FOCUS_TARGETS = 128;

const PC_ID = /^[0-9a-f]{32}$/;
const BOARD_ID = /^[a-z0-9][a-z0-9_-]{0,63}$/;

const isPlainObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);

function idListOf(value) {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) return null;
  const out = [];
  for (const id of value) {
    if (typeof id !== "string" || !id) return null;
    out.push(id);
  }
  return out;
}

/**
 * Whether a stored focus record has the shape the card can use.
 * Records read from the backend already passed `parseFocusRecord`; this is the
 * card's own guard for a damaged / foreign payload.
 */
export function isUsableFocusRecord(record) {
  if (!isPlainObject(record)) return false;
  if (typeof record.boardId !== "string" || !BOARD_ID.test(record.boardId)) return false;
  if (!Number.isSafeInteger(record.rev) || record.rev < 0) return false;
  const targetIds = idListOf(record.targetIds);
  const linkedIds = idListOf(record.linkedIds);
  const removedIds = idListOf(record.removedIds);
  if (!targetIds || !linkedIds || !removedIds) return false;
  // A pure deletion has nothing left to point at, so it names only removals.
  if (!targetIds.length && !removedIds.length) return false;
  return true;
}

/**
 * @param {Array<object>} elements live scene elements (deleted ones may be present)
 * @param {{ rev?: number, targetIds?: string[], linkedIds?: string[], removedIds?: string[] } | null} record
 * @param {number} [currentRev]
 * @returns {{
 *   ok: boolean,
 *   reason: "no-record" | "all-gone" | "ok",
 *   targets: Array<object>,
 *   linked: Array<object>,
 *   missingIds: string[],
 *   removedCount: number,
 *   linkedCount: number,
 *   stale: boolean,
 *   degraded: boolean,
 * }}
 */
export function resolveFocusTargets(elements, record, currentRev) {
  const empty = {
    ok: false,
    reason: "no-record",
    targets: [],
    linked: [],
    missingIds: [],
    removedCount: 0,
    linkedCount: 0,
    stale: false,
    degraded: false,
  };
  if (!record || typeof record !== "object" || Array.isArray(record)) return empty;

  const scene = Array.isArray(elements) ? elements : [];
  const byId = new Map();
  for (const element of scene) {
    if (element && typeof element.id === "string" && !element.isDeleted) byId.set(element.id, element);
  }

  const targetIds = Array.isArray(record.targetIds) ? record.targetIds.filter((id) => typeof id === "string" && id) : [];
  const linkedIds = Array.isArray(record.linkedIds) ? record.linkedIds.filter((id) => typeof id === "string" && id) : [];
  let degraded = targetIds.length > MAX_FOCUS_IDS || linkedIds.length > MAX_FOCUS_IDS;

  const targets = [];
  const linked = [];
  const missingIds = [];
  const seen = new Set();

  const addWithLabels = (id, into, cap) => {
    const element = byId.get(id);
    if (!element) {
      if (!missingIds.includes(id)) missingIds.push(id);
      return;
    }
    if (seen.has(element.id)) return;
    if (cap && into.length + 1 > cap) {
      // Over the supported range: say so and keep the first targets instead of
      // turning a committed patch into a failure.
      degraded = true;
      return;
    }
    seen.add(element.id);
    into.push(element);
    // A bound label rides along: the change a reader wants to see is often the
    // text on the shape, not the shape's outline.
    if (Array.isArray(element.boundElements)) {
      for (const ref of element.boundElements) {
        if (!ref || ref.type !== "text" || typeof ref.id !== "string") continue;
        const label = byId.get(ref.id);
        if (!label || seen.has(label.id)) continue;
        if (cap && into.length + 1 > cap) {
          degraded = true;
          continue;
        }
        seen.add(label.id);
        into.push(label);
      }
    }
  };

  for (const id of targetIds) {
    if (targets.length >= MAX_FOCUS_TARGETS) {
      degraded = true;
      break;
    }
    addWithLabels(id, targets, MAX_FOCUS_TARGETS);
  }
  // Linked elements keep being resolved so the caller can count them, but they
  // are deliberately NOT part of the viewport range (targets only).
  for (const id of linkedIds) {
    if (linked.length >= MAX_FOCUS_TARGETS) break;
    const owner = ownerOfId(byId, id);
    if (owner && seen.has(owner)) continue;
    addWithLabels(id, linked, MAX_FOCUS_TARGETS);
  }

  const removedCount = (Array.isArray(record.removedIds) ? record.removedIds : []).filter((id) => typeof id === "string" && id).length;
  const stale = Number.isSafeInteger(currentRev) && Number.isSafeInteger(record.rev) && currentRev !== record.rev;
  const linkedCount = linkedIds.length;

  // Only direct targets can be framed. A pure deletion, or a change whose
  // direct targets are all gone, must not jump to unrelated linked elements.
  if (!targets.length) {
    return {
      ok: false,
      reason: "all-gone",
      targets: [],
      linked,
      missingIds,
      removedCount,
      linkedCount,
      stale,
      degraded,
    };
  }
  return {
    ok: true,
    reason: "ok",
    targets,
    linked,
    missingIds,
    removedCount,
    linkedCount,
    stale,
    degraded,
  };
}

/** The container a bound label belongs to, when it is still on the canvas. */
function ownerOfId(byId, id) {
  const element = byId.get(id);
  if (!element || element.type !== "text" || typeof element.containerId !== "string") return null;
  let owner = byId.get(element.containerId);
  let depth = 0;
  while (owner && owner.type === "text" && typeof owner.containerId === "string" && depth < MAX_LABEL_DEPTH) {
    owner = byId.get(owner.containerId);
    depth += 1;
  }
  return owner ? owner.id : null;
}

/**
 * One line describing what the card is pointing at.
 *
 * Linked work is a count only: the card frames the direct edit, and mentioning
 * a distant arrow in the summary must not pull the viewport toward it.
 *
 * @param {{
 *   targets: Array<object>,
 *   linked?: Array<object>,
 *   linkedCount?: number,
 *   missingIds: string[],
 *   removedCount: number,
 *   stale: boolean,
 *   degraded?: boolean,
 * }} resolved
 * @param {{ targetIds?: string[], linkedIds?: string[] }} record
 * @returns {string}
 */
export function describeFocus(resolved, record) {
  const direct = (Array.isArray(record?.targetIds) ? record.targetIds : []).length;
  const parts = [];
  if (direct) parts.push(`修改 ${direct} 个图元`);
  const linkedCount = Number.isSafeInteger(resolved?.linkedCount)
    ? resolved.linkedCount
    : (Array.isArray(record?.linkedIds) ? record.linkedIds.length : 0);
  if (linkedCount) parts.push(`联动 ${linkedCount} 个`);
  if (resolved.removedCount) parts.push(`删除 ${resolved.removedCount} 个`);
  const summary = parts.join(" · ") || "本次改动";
  const notes = [];
  if (resolved.missingIds.length) notes.push(`${resolved.missingIds.length} 个目标已不存在`);
  if (resolved.stale) notes.push("画板在此之后又被改过");
  if (resolved.degraded) notes.push(`记录超出上限，仅定位前 ${MAX_FOCUS_TARGETS} 个目标`);
  return notes.length ? `${summary}（${notes.join("，")}）` : summary;
}

/**
 * Whether *this* card may offer 「定位本次修改」 for `record`.
 *
 * Fail-closed: an unknown or inconsistent identity only turns the locate action
 * off. The board keeps rendering and the rest of the card is unaffected.
 *
 * Checks, in order:
 *   1. the record itself is a usable shape;
 *   2. this card has its own `pc` (route `?pc=` or recovered from the alias) —
 *      a card whose identity is unknown cannot prove the record is its own;
 *   3. the record was read for that same `pc` (a late read for an older
 *      identity must not leak onto a newer one);
 *   4. the card's binding record was read successfully (`bindingState: "ok"`);
 *      an unreadable/corrupt binding is unknown, not "absent";
 *   5. a binding must exist and identify the board in the focus record;
 *   6. the board loaded on this card must be the record's board — the same
 *      element id on another board is still another board.
 *
 * @param {{
 *   record: any,
 *   pc?: string | null,
 *   recordPc?: string | null,
 *   bindingState?: "ok" | "unknown" | string,
 *   binding?: { boardId?: string, rev?: number, source?: string } | null,
 *   boardOnCard?: string | null,
 * }} [input]
 * @returns {{ allowed: boolean, reason:
 *   "ok" | "no-record" | "record-invalid" | "no-identity" | "card-mismatch" |
 *   "binding-unknown" | "binding-invalid" | "binding-mismatch" | "board-mismatch" }}
 */
export function evaluateFocusOwnership(input) {
  const { record, pc, recordPc, bindingState, binding, boardOnCard } = input ?? {};
  if (!record) return { allowed: false, reason: "no-record" };
  if (!isUsableFocusRecord(record)) return { allowed: false, reason: "record-invalid" };
  if (typeof pc !== "string" || !PC_ID.test(pc)) return { allowed: false, reason: "no-identity" };
  if (recordPc !== pc) return { allowed: false, reason: "card-mismatch" };
  if (bindingState !== "ok") return { allowed: false, reason: "binding-unknown" };
  if (!isPlainObject(binding) || typeof binding.boardId !== "string" || !BOARD_ID.test(binding.boardId)) {
    return { allowed: false, reason: "binding-invalid" };
  }
  if (binding.boardId !== record.boardId) return { allowed: false, reason: "binding-mismatch" };
  if (typeof boardOnCard !== "string" || boardOnCard !== record.boardId) {
    return { allowed: false, reason: "board-mismatch" };
  }
  return { allowed: true, reason: "ok" };
}
