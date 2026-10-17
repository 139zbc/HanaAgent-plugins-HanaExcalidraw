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
    Object.defineProperty(prepared, target, { value: { ...file, id: target }, enumerable: true });
  }
  for (const el of elements) {
    if (el.type === 'image' && el.fileId && !resources[el.fileId] && existing[el.fileId] && !remap.has(el.fileId)) {
      remap.set(el.fileId, newId()); // Missing bytes must never resolve to a previous board's cache.
    }
  }
  return { elements: elements.map((el) => remap.has(el.fileId) ? { ...el, fileId: remap.get(el.fileId) } : el), files: prepared };
}

export function filesSignature(files = {}) {
  return JSON.stringify(Object.keys(files).sort().map((id) => [id, files[id].mimeType, files[id].dataURL]));
}

export function requireImageFiles(elements, files) {
  const missing = elements.filter((e) => e.type === 'image' && !e.isDeleted && !files?.[e.fileId]);
  if (missing.length) throw new Error(`缺少 ${missing.length} 张图片的资源数据，无法完整导出`);
}
