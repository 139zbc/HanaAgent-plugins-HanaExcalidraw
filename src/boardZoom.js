import { useCallback, useState } from "react";
import { steppedZoom, zoomPatch } from "./zoom.js";

/**
 * Zoom controls for the in-chat preview.
 *
 * These are view operations, so read-only does not forbid them: nothing touches
 * the elements, nothing is saved (a preview never writes), and the shared scene
 * is unaffected. They exist because the preview is a narrow column — Excalidraw
 * puts a full toolbar there that the reader did not ask for, and at unzoomed
 * scale a whole flowchart does not fit.
 */
export function useBoardZoom(apiRef) {
  // The preview's live zoom, fed by Excalidraw's own scroll/zoom notifications so
  // a pinch or wheel gesture updates the readout too.
  const [zoom, setZoom] = useState(1);

  const onScrollChange = useCallback((_scrollX, _scrollY, next) => {
    const value = Number.isFinite(next?.value) && next.value > 0 ? next.value : 1;
    setZoom((prev) => (Math.abs(prev - value) < 1e-6 ? prev : value));
  }, []);

  const applyZoom = useCallback((next) => {
    const editor = apiRef.current;
    if (!editor) return;
    // `updateScene` needs the current appState to compute the compensating scroll;
    // guessing it would anchor the zoom at the corner instead of the centre.
    editor.updateScene({ appState: zoomPatch(editor.getAppState(), next) });
    setZoom(Number.isFinite(next) ? next : 1);
  }, []);

  const zoomIn = useCallback(() => {
    const editor = apiRef.current;
    if (!editor) return;
    applyZoom(steppedZoom(editor.getAppState()?.zoom?.value, 1));
  }, [applyZoom]);

  const zoomOut = useCallback(() => {
    const editor = apiRef.current;
    if (!editor) return;
    applyZoom(steppedZoom(editor.getAppState()?.zoom?.value, -1));
  }, [applyZoom]);

  const zoomReset = useCallback(() => applyZoom(1), [applyZoom]);

  /**
   * Fit the drawing to the card.
   *
   * `setViewport` is Excalidraw's own navigation routine, so it accounts for
   * element bounds properly; hand-rolling the arithmetic here would be a worse
   * copy of it. An empty scene has nothing to fit, so the call is skipped — the
   * alternative is Excalidraw zooming to a degenerate box.
   */
  const zoomFit = useCallback(() => {
    const editor = apiRef.current;
    if (!editor || typeof editor.setViewport !== "function") return;
    const elements = (editor.getSceneElements?.() ?? []).filter((e) => !e.isDeleted);
    if (!elements.length) return;
    editor.setViewport({ target: elements, fit: "scale-down", animation: true });
  }, []);

  return { zoom, onScrollChange, zoomIn, zoomOut, zoomReset, zoomFit };
}
