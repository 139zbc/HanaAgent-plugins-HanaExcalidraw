/**
 * How a scene save's `files` must be read.
 *
 * `COMPLETE_RESOURCES` — the payload's resources are the sender's whole set. The
 * editor sends its full files pool, so an image the scene references but the
 * payload does not carry is one the sender no longer holds. Refilling it from the
 * board on disk would put an image back that the save was meant to drop, and
 * would make a real change compare as unchanged.
 *
 * `PARTIAL_RESOURCES` (the default, and what an absent field means) — the scene is
 * elements only. `board_write` and the Mermaid bridge send no files at all, and
 * an image the scene references but the payload omits is carried over from the
 * board already on disk.
 */
export const COMPLETE_RESOURCES = "complete";
export const PARTIAL_RESOURCES = "partial";

// Keep only resources referenced by this scene, including deleted elements for undo.
export function sceneFiles(elements = [], files = {}, fallback = {}) {
  const result = {};
  for (const element of elements) {
    if (element?.type !== 'image' || typeof element.fileId !== 'string') continue;
    const id = element.fileId;
    const file = Object.hasOwn(files ?? {}, id) ? files[id]
      : Object.hasOwn(fallback ?? {}, id) ? fallback[id] : null;
    if (!file) continue; // Legacy boards may already have missing image bytes.
    if (file.id !== id || typeof file.dataURL !== 'string' || !file.dataURL.startsWith('data:image/')
        || typeof file.mimeType !== 'string' || !file.mimeType.startsWith('image/')) {
      throw new Error(`图片资源 ${id} 格式不正确`);
    }
    Object.defineProperty(result, id, { value: file, enumerable: true, configurable: true, writable: true });
  }
  return result;
}

// Excalidraw addFiles() ignores existing ids. Imported boards can reuse an id
// for different bytes, so give only collisions a fresh editor identity.
export function prepareEditorImages(elements, files, existing = {}, newId = () => crypto.randomUUID()) {
  const remap = new Map();
  const resources = sceneFiles(elements, files);
  const prepared = {};
  for (const [id, file] of Object.entries(resources)) {
    let target = id;
    if (existing[id] && (existing[id].dataURL !== file.dataURL || existing[id].mimeType !== file.mimeType)) {
      target = Object.keys(existing).find((key) => existing[key].dataURL === file.dataURL && existing[key].mimeType === file.mimeType) ?? newId();
      remap.set(id, target);
    }
    // Two source ids can land on the same target: an incoming file whose content
    // matches an existing resource is remapped onto that resource's id, and the
    // incoming id that already equals the target stays where it is. The property
    // must therefore be redefinable — a non-configurable one throws
    // `TypeError: Cannot redefine property` on the second definition and takes
    // the whole board load down.
    //
    // Redefining is safe: a target is either a brand new `newId()`, or an
    // existing id chosen because its `dataURL` and `mimeType` both match, so two
    // writers of `prepared[target]` are writing the same content.
    Object.defineProperty(prepared, target, {
      value: { ...file, id: target },
      enumerable: true,
      configurable: true,
      writable: true,
    });
  }
  for (const el of elements) {
    if (el.type === 'image' && el.fileId && !resources[el.fileId] && existing[el.fileId] && !remap.has(el.fileId)) {
      remap.set(el.fileId, newId()); // Missing bytes must never resolve to a previous board's cache.
    }
  }
  return { elements: elements.map((el) => remap.has(el.fileId) ? { ...el, fileId: remap.get(el.fileId) } : el), files: prepared };
}

/**
 * A snapshot of the image resources a scene would store, for change detection.
 *
 * Holds the *values* it saw, never the file objects. `addFiles` in Excalidraw
 * 0.18.1 rewrites `fileData.dataURL` in place when it normalises an SVG, so a
 * file object kept across a capture can change underneath us while its identity
 * stays the same. Strings cannot change in place, so a snapshot taken from them
 * is safe to compare later.
 *
 * Nothing here copies the bytes. A board with 40 MiB of embedded images produces
 * an array of a few small objects that merely reference the same strings, which
 * is the whole point: comparing two snapshots costs a few pointer checks instead
 * of building a 40 MiB JSON string on every keystroke.
 */
export function filesSnapshot(files = {}) {
  const snapshot = [];
  for (const id of Object.keys(files).sort()) {
    const file = files[id];
    snapshot.push({ id, mimeType: file.mimeType, dataURL: file.dataURL });
  }
  return snapshot;
}

/**
 * Exact equality of two snapshots from `filesSnapshot`.
 *
 * Deliberately not a hash, and deliberately not a length-plus-head-and-tail
 * sample: two data URLs of the same length that differ only in the middle are
 * different images, and calling them equal means a real edit never reaches disk
 * while the caller is told the write succeeded.
 *
 * A short-circuit on `dataURL ===` covers the common case — the editor hands back
 * the same string it was given — and a full comparison of two equal-but-distinct
 * 40 MiB strings still costs milliseconds rather than tens of them.
 */
export function sameFilesSnapshot(a = [], b = []) {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i].id !== b[i].id || a[i].mimeType !== b[i].mimeType || a[i].dataURL !== b[i].dataURL) {
      return false;
    }
  }
  return true;
}

export function requireImageFiles(elements, files) {
  const missing = elements.filter((e) => e.type === 'image' && !e.isDeleted && !files?.[e.fileId]);
  if (missing.length) throw new Error(`缺少 ${missing.length} 张图片的资源数据，无法完整导出`);
}
