import { exportScene } from "@excalidraw/excalidraw";
import { exportSceneConfig, renderScale } from "./exportOptions.js";
import { requireImageFiles } from "../lib/boardFiles.js";

/**
 * Rasterize a scene for a preview-card task.
 *
 * The preview page owns its task executor before the Excalidraw component is
 * mounted (and before it knows which board it will show), so it cannot borrow
 * the board component's `renderToDataUrl` callback. Both paths use the same
 * `exportScene({ type: "png" })` entry point and the same bounded scale config
 * as the board page.
 */
function blobToDataUrl(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error || new Error("blob read failed"));
    reader.readAsDataURL(blob);
  });
}

export async function renderScenePng(elements, appState, scale = 1, files = {}) {
  requireImageFiles(elements, files);
  let dims = { width: 0, height: 0, scale };
  const config = exportSceneConfig(appState, {
    embedScene: false,
    padding: 16,
    scale: (width, height) => {
      dims = renderScale(width, height, { limit: 4096, scale });
      return dims.scale;
    },
  });
  const blob = await exportScene({
    type: "png",
    data: { elements, appState: appState ?? {}, files },
    config,
  });
  const dataUrl = await blobToDataUrl(blob);
  return { dataUrl, width: dims.width, height: dims.height };
}

/** A preview rasterizes fetched elements; fonts are the part that must settle. */
export async function waitForDocumentFonts() {
  try {
    await document.fonts?.ready;
  } catch {
    /* best-effort: a missing FontFaceSet must not block the render */
  }
}
