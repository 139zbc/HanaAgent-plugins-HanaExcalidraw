import { useCallback, useState } from "react";
import { exportScene } from "@excalidraw/excalidraw";
import { hana } from "@hana/plugin-sdk";
import { deliverExport } from "./boardClient.js";
import { exportSceneConfig, renderScale } from "./exportOptions.js";
import { sceneFiles, requireImageFiles } from "../lib/boardFiles.js";
import { track } from "./hostBridge.js";

/**
 * Say an outcome where the person is looking, not only in the panel's status line.
 *
 * The line alone is not enough: the panel is a separate document that may be
 * closed or scrolled past the line, and an export that produces no file dialog
 * (an empty board, a refused write) then looks like the button did nothing.
 * Only outcomes without another visible signal are announced — a save dialog the
 * person just confirmed, a cancel and a browser download already speak for
 * themselves. A host without the capability is not an error.
 */
async function announce(message, type) {
  try {
    if (typeof hana?.toast?.show !== "function") return false;
    const result = await hana.toast.show({ message, type });
    return result?.shown === true;
  } catch (err) {
    console.warn("[excalidraw] export toast refused:", err?.message || err);
    return false;
  }
}

/** Last path segment, for either separator: what the user sees as the filename. */
export function basename(filePath) {
  if (typeof filePath !== "string" || !filePath) return "";
  const parts = filePath.split(/[\\/]/);
  return parts[parts.length - 1] || "";
}

export function blobToDataUrl(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error || new Error("blob read failed"));
    reader.readAsDataURL(blob);
  });
}

/**
 * Real vector SVG.
 *
 * `exportScene({ type: "svg" })` resolves to a detached SVG element, not a
 * Blob. Its markup is HTML-serialised, where `outerHTML` writes a non-breaking
 * space as `&nbsp;` — an entity XML does not define, so it fails to parse as a
 * standalone `.svg`. The package's own `serializeSvg` fixes exactly that
 * replacement; it is not re-exported from the package root, so the same
 * one-entity fix is applied here.
 */
export async function svgBlob(data, config) {
  const svg = await exportScene({ type: "svg", data, config });
  const markup = svg?.outerHTML;
  if (typeof markup !== "string" || !markup.includes("<svg")) {
    throw new Error("exportScene did not return an SVG element");
  }
  return new Blob([markup.replace(/&nbsp;/g, "&#160;")], { type: "image/svg+xml" });
}

/**
 * What a blob actually is, decided by its bytes rather than by its label.
 *
 * Every one of these is a real signature: PNG's 8-byte magic, and SVG's first
 * non-whitespace character being `<` (an XML declaration or the root element).
 * Anything unrecognised reports `unknown` rather than being trusted.
 */
export async function sniffBlob(blob) {
  const head = new Uint8Array(await blob.slice(0, 64).arrayBuffer());
  const PNG_MAGIC = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  if (PNG_MAGIC.every((b, i) => head[i] === b)) return "png";
  const text = new TextDecoder().decode(head).replace(/^\uFEFF/, "").trimStart();
  if (text.startsWith("<")) return "svg";
  return "unknown";
}

/**
 * Export handling for the board page.
 *
 * This has to run here, in the page, and nowhere else: both export paths need
 * the browser. `exportScene({ type: "png" })` rasterises through a real
 * `<canvas>`, which does not exist in the app process, and `type: "svg"` builds
 * a DOM node. The file is handed to the backend as a data URL and written under
 * the app's dataDir, so the user gets a path they can open rather than a
 * download prompt inside an iframe that may block it.
 *
 * The two formats take genuinely different paths through `exportScene`:
 *
 *   - PNG goes through `type: "png"`, which rasterises — and tiles large
 *     drawings internally.
 *   - SVG goes through `type: "svg"`, which resolves to a detached SVG
 *     *element*, wrapped into a Blob via its markup.
 *
 * Asking the old blob helper for `image/svg+xml` did not fail; it handed back
 * a PNG. That shipped once: a `.svg` file whose bytes were byte-identical to
 * the `.png`. So the produced blob is still checked against the format before
 * anything is written.
 */
export function useBoardExport({ apiRef, loadedBoardId, activeId, currentTitleRef, setNotice }) {
  const [exporting, setExporting] = useState("");

  /**
   * Rasterize for the agent's own eyes, not for a human's file.
   *
   * Two differences from `handleExport`. No `exportEmbedScene`: the scene JSON would
   * ride along inside the PNG for no benefit here, since the purpose is to look at
   * the picture and the diagram is already on disk. And the scale is capped, because
   * a render the agent reads is bounded by what an image can usefully convey — a
   * 20000px PNG is not more informative, just slower to make and heavier to read.
   */
  const renderToDataUrl = useCallback(async (elements, appState, scale = 1, files = {}) => {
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
  }, []);

  /**
   * A preview rasterizes elements it fetched, not a canvas it painted, so "the repaint
   * has settled" means nothing here. Fonts do: the text is rendered by the export, and
   * a font still loading would be drawn in a fallback face.
   */
  const waitForExportFonts = useCallback(async () => {
    try {
      await document.fonts?.ready;
    } catch {
      /* best-effort: a missing FontFaceSet must not block the render */
    }
  }, []);

  const handleExport = useCallback(
    async (format) => {
      const editor = apiRef.current;
      if (!editor || exporting) return;
      setExporting(format);
      try {
        const { elements, appState } = editor.getSceneElements
          ? { elements: editor.getSceneElements(), appState: editor.getAppState() }
          : { elements: [], appState: {} };
        const live = elements.filter((e) => !e.isDeleted);
        if (!live.length) {
          // 空画板也能点到导出（侧栏只在 `exporting` 为真时禁用按钮），所以这里
          // 必须给出一句用户能看见的话，而不是点了什么都不发生。
          setNotice({ label: `导出 ${format.toUpperCase()}`, value: "空画板", delta: "画布上没有可导出的内容", tone: "warning" });
          await announce(`导出 ${format.toUpperCase()}：空画板，画布上没有可导出的内容`, "warning");
          return;
        }

        // `embedScene` is what makes the file re-openable as elements instead of
        // as a picture. Verified by inspecting the bytes of an earlier export:
        // without it, the PNG carried only IHDR/IDAT/IEND and the SVG carried
        // only the always-present `svg-source:excalidraw` marker.
        const config = exportSceneConfig(appState, { embedScene: true, padding: 16, scale: 1 });
        const files = sceneFiles(live, editor.getFiles());
        requireImageFiles(live, files);
        const data = { elements: live, appState: appState ?? {}, files };

        // Both formats go through the one public `exportScene` entry point.
        // `type: "png"` also renders in tiles when a drawing exceeds the
        // single-canvas edge limit, while keeping the embedded scene and the
        // requested background/size. SVG returns a detached element.
        const blob =
          format === "svg"
            ? await svgBlob(data, config)
            : await exportScene({ type: "png", data, config });

        // Refuse to write a mislabelled file. A silent mismatch is how a PNG ended
        // up named `.svg` once, and a wrong file is worse than a failed export.
        const kind = await sniffBlob(blob);
        if (kind !== format) {
          setNotice({ label: `导出 ${format.toUpperCase()}`, value: "导出内容与格式不符", delta: `生成的是 ${kind}，不是 ${format}`, tone: "danger" });
          await announce(`导出 ${format.toUpperCase()}失败：生成的是 ${kind}，不是 ${format}`, "error");
          track("board:export-mismatch", { format, produced: kind, bytes: blob.size });
          return;
        }

        const dataUrl = await blobToDataUrl(blob);
        const boardId = loadedBoardId.current || activeId;
        const result = await deliverExport({
          boardId,
          format,
          dataUrl,
          // Suggested filename in the save dialog, so the user sees a name they
          // recognise instead of an id.
          title: currentTitleRef.current || boardId,
        });

        // Each outcome gets its own message. "The user pressed cancel" and "the
        // write failed" are different events; collapsing them into one status is
        // how a real failure gets read as a user action.
        //
        // They go to the panel now, not to a debug line painted over the canvas
        // (that line was removed with the unused status state in 1.4.3 · WB-106).
        // It only ever reached a step-0 probe, so these four carefully separated
        // outcomes were written where nobody reads them — and the export buttons
        // have just moved to the panel, which makes the panel the surface the
        // user is looking at while one of these happens.
        const label = `导出 ${format.toUpperCase()}`;
        switch (result.outcome) {
          case "saved":
            setNotice({
              label,
              value: basename(result.path) || result.name || "",
              delta: result.overwritten ? "已覆盖保存" : "已保存",
              tone: "success",
            });
            track("board:exported", { format, via: "dialog", path: result.path, overwritten: result.overwritten });
            break;
          case "canceled":
            setNotice({ label, value: "已取消", delta: "", tone: "neutral" });
            track("board:export-canceled", { format });
            break;
          case "conflict":
            setNotice({ label, value: basename(result.path) || "目标已存在", delta: "未写入", tone: "warning" });
            await announce(`${label}未写入：目标文件已存在`, "warning");
            track("board:export-conflict", { format, path: result.path, mayHaveWritten: result.mayHaveWritten });
            break;
          case "download":
            setNotice({ label, value: result.name || "", delta: "已交给浏览器下载", tone: "neutral" });
            track("board:exported", { format, via: "download", verified: false });
            break;
          case "folder":
            // Fallback path: no dialog available on this surface.
            setNotice({ label, value: basename(result.path) || result.name || "", delta: "已存到应用目录", tone: "success" });
            await announce(`${label}已存到应用目录：${basename(result.path) || result.name || ""}`, "success");
            track("board:exported", {
              format,
              via: "app-folder",
              path: result.path,
              dialogError: result.dialogError,
            });
            break;
          default:
            setNotice({ label, value: "导出失败", delta: result.detail || "", tone: "danger" });
            await announce(`${label}失败：${result.detail || "未知原因"}`, "error");
            track("board:export-error", { format, detail: result.detail });
        }
      } catch (err) {
        setNotice({ label: `导出 ${format.toUpperCase()}`, value: "导出失败", delta: String(err?.message || err).slice(0, 90), tone: "danger" });
        await announce(`导出 ${format.toUpperCase()}失败：${String(err?.message || err).slice(0, 90)}`, "error");
        console.warn("[excalidraw] export failed:", err);
        track("board:export-error", { format, message: String(err?.message || err) });
      } finally {
        setExporting("");
      }
    },
    [activeId, exporting, setNotice],
  );

  return { exporting, setExporting, handleExport, renderToDataUrl, waitForExportFonts };
}
