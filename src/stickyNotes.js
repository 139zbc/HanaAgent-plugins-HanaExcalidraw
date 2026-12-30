/**
 * Targeted sticky-note layout refresh for remote scene updates.
 *
 * `restoreElements(..., { refreshDimensions: true })` refits text and sticky
 * notes, which is right for fresh elements but rewrites layout of every old
 * note on a board. The frontend only needs that for notes that are new or whose
 * text/size changed in this update, so the refresh is applied to a small
 * cluster (note + its bound label) and only layout fields are merged back.
 * Old notes keep the geometry they were saved with.
 *
 * `repairBindings` on that subset can drop references to elements outside the
 * cluster (e.g. arrows bound to a note, the note's frameId, its own bound
 * arrows). The merge therefore copies only the fields `getStickyNoteLayout`
 * produces and leaves every other field from the full-scene restore intact.
 */

/** Fields `getStickyNoteLayout` returns for a note container. */
export const STICKY_NOTE_CONTAINER_LAYOUT_FIELDS = Object.freeze([
  "x", "y", "width", "height", "baseHeight",
]);

/** Fields `getStickyNoteLayout` returns for its bound label. */
export const STICKY_NOTE_TEXT_LAYOUT_FIELDS = Object.freeze([
  "text", "fontSize", "baseFontSize", "width", "height", "x", "y", "angle",
]);

const isLiveSticky = (el) => el && !el.isDeleted && el.type === "stickynote" && el.id;
const isBoundLabel = (el) => el?.type === "text" && !el.isDeleted && el.containerId;

function boundLabelOf(elements, stickyId) {
  for (const el of Array.isArray(elements) ? elements : []) {
    if (isBoundLabel(el) && el.containerId === stickyId) return el;
  }
  return null;
}

const baseHeightOf = (el) => el?.baseHeight ?? el?.height ?? null;

function layoutChanged(previous, next, previousElements, nextElements) {
  if (!previous) return true;
  for (const key of ["width", "height"]) {
    if ((previous[key] ?? null) !== (next[key] ?? null)) return true;
  }
  if (baseHeightOf(previous) !== baseHeightOf(next)) return true;
  const prevText = boundLabelOf(previousElements, next.id);
  const nextText = boundLabelOf(nextElements, next.id);
  if (!prevText && !nextText) return false;
  if (!prevText || !nextText) return true;
  for (const key of ["text", "originalText", "fontSize", "baseFontSize", "fontFamily", "lineHeight", "textAlign", "verticalAlign"]) {
    if ((prevText[key] ?? null) !== (nextText[key] ?? null)) return true;
  }
  return false;
}

/**
 * Ids of sticky notes that are new or whose text/size-related inputs changed
 * compared with the scene currently on the canvas.
 */
export function stickyNotesNeedingLayout(previousElements, nextElements) {
  const previousById = new Map();
  for (const element of Array.isArray(previousElements) ? previousElements : []) {
    if (element?.id && !element.isDeleted) previousById.set(element.id, element);
  }
  const ids = [];
  for (const element of Array.isArray(nextElements) ? nextElements : []) {
    if (!isLiveSticky(element)) continue;
    const previous = previousById.get(element.id);
    if (layoutChanged(previous, element, previousElements, nextElements)) ids.push(element.id);
  }
  return ids;
}

/**
 * The subset `restoreElements` needs to lay out the given sticky notes: each
 * note plus the bound text element whose `containerId` points at it.
 */
export function stickyNoteCluster(elements, stickyIds) {
  const notes = new Set(Array.isArray(stickyIds) ? stickyIds : []);
  if (!notes.size) return [];
  const keep = new Set(notes);
  for (const element of Array.isArray(elements) ? elements : []) {
    if (isBoundLabel(element) && notes.has(element.containerId)) keep.add(element.id);
  }
  return (Array.isArray(elements) ? elements : []).filter((element) => keep.has(element?.id));
}

/**
 * If an existing note's height changed while its persisted `baseHeight` did
 * not, treat the new height as the resize intent before refitting; otherwise
 * the layout would clamp back to the old base height.
 */
export function syncStickyNoteResizeIntent(previousElements, elements, stickyIds) {
  const previousById = new Map();
  for (const element of Array.isArray(previousElements) ? previousElements : []) {
    if (element?.id && !element.isDeleted) previousById.set(element.id, element);
  }
  const notes = new Set(Array.isArray(stickyIds) ? stickyIds : []);
  return (Array.isArray(elements) ? elements : []).map((element) => {
    if (!notes.has(element?.id) || element.type !== "stickynote") return element;
    const previous = previousById.get(element.id);
    if (!previous) return element;
    const heightChanged = previous.height !== element.height;
    const baseHeightUnchanged = baseHeightOf(previous) === baseHeightOf(element);
    if (!heightChanged || !baseHeightUnchanged) return element;
    return { ...element, baseHeight: element.height };
  });
}

/** Copy only layout fields from reflowed elements onto the full-scene elements. */
export function mergeRefreshedElements(elements, refreshed) {
  if (!Array.isArray(refreshed) || !refreshed.length) return elements;
  const byId = new Map();
  for (const element of refreshed) {
    if (element?.id) byId.set(element.id, element);
  }
  if (!byId.size) return elements;
  return elements.map((element) => {
    const update = byId.get(element?.id);
    if (!update) return element;
    const fields = element.type === "stickynote"
      ? STICKY_NOTE_CONTAINER_LAYOUT_FIELDS
      : element.type === "text"
        ? STICKY_NOTE_TEXT_LAYOUT_FIELDS
        : null;
    if (!fields) return element;
    let next = element;
    for (const field of fields) {
      if (update[field] === undefined) continue;
      if (next[field] === update[field]) continue;
      if (next === element) next = { ...element };
      next[field] = update[field];
    }
    return next;
  });
}
