/**
 * Pure Mermaid -> native elements merge logic shared by the task executor and
 * the old storage-slot bridge.
 *
 * Kept in its own browser-safe module: `mermaidBridge.js` also imports
 * `../lib/mermaid.js`, which pulls in the server-side board store (node:fs).
 * The task executor only needs this arithmetic, so importing it from here keeps
 * Node-only modules out of the card bundle while the old module stays intact
 * for its own tests.
 */

/** How far below existing content an appended diagram starts. */
const APPEND_GAP = 80;

/**
 * Image resources referenced by the newly produced elements.
 *
 * `parse` returns `{ elements, files }` (graphImage-style diagrams carry an SVG
 * resource); only resources actually referenced by the produced elements are
 * handed to `save`, so unrelated pool entries never travel with the task.
 */
function referencedFiles(elements, rawFiles) {
  const files = {};
  if (!rawFiles || typeof rawFiles !== "object" || Array.isArray(rawFiles)) return files;
  for (const el of elements) {
    if (el?.type !== "image" || typeof el.fileId !== "string") continue;
    if (Object.hasOwn(files, el.fileId)) continue;
    if (!Object.hasOwn(rawFiles, el.fileId)) continue;
    const file = rawFiles[el.fileId];
    if (!file || typeof file !== "object" || Array.isArray(file)) continue;
    Object.defineProperty(files, el.fileId, {
      value: file,
      enumerable: true,
      configurable: true,
      writable: true,
    });
  }
  return files;
}

/** Bounds of the live elements, or null when there are none. */
function sceneBounds(elements) {
  const live = elements.filter((e) => !e.isDeleted);
  if (!live.length) return null;
  let minX = Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  for (const el of live) {
    minX = Math.min(minX, el.x);
    minY = Math.min(minY, el.y);
    maxY = Math.max(maxY, el.y + (el.height ?? 0));
  }
  return { minX, minY, maxY };
}

/**
 * Move every element by the same offset.
 *
 * Uniform translation is why this is done *after* conversion rather than on the
 * skeletons: bindings are by id and relative geometry is unchanged, so bound labels
 * and arrow endpoints stay correct without recomputing any of them.
 */
function translate(elements, dx, dy) {
  if (!dx && !dy) return elements;
  return elements.map((el) => ({ ...el, x: el.x + dx, y: el.y + dy }));
}

/**
 * Convert a request into elements and hand them to the injected save.
 *
 * `load` and `save` are injected rather than imported; the task executor uses
 * this to capture the newly positioned elements without writing the board,
 * while the legacy bridge writes through the CAS route.
 */
export async function runMermaidConversion({ boardId, mermaid, mode = "append", converters, load, save }) {
  if (typeof load !== "function" || typeof save !== "function") {
    throw new Error("runMermaidConversion needs `load` and `save`");
  }
  const { parse, toElements } = converters;
  const parsed = await parse(mermaid);
  const skeletons = parsed?.elements;
  if (!Array.isArray(skeletons) || !skeletons.length) {
    return { ok: false, reason: "empty-diagram", error: "Mermaid 没有产出任何图元" };
  }

  const produced = toElements(skeletons);
  if (!Array.isArray(produced) || !produced.length) {
    return { ok: false, reason: "empty-diagram", error: "转换后没有图元" };
  }

  const board = await load(boardId);
  if (!board) return { ok: false, reason: "no-board", error: `场景 ${boardId} 不存在` };

  const existing = board.scene?.elements ?? [];
  let elements;
  if (mode === "replace") {
    elements = produced;
  } else {
    const bounds = sceneBounds(existing);
    const dx = bounds ? bounds.minX : 0;
    const dy = bounds ? bounds.maxY + APPEND_GAP : 0;
    elements = [...existing, ...translate(produced, dx, dy)];
  }

  const files = referencedFiles(produced, parsed?.files);
  const saved = await save(
    { elements, appState: board.scene?.appState ?? {}, files },
    boardId,
    "agent",
    board.rev,
  );
  return { ok: true, boardId, count: produced.length, rev: saved?.rev ?? null, total: elements.length };
}
