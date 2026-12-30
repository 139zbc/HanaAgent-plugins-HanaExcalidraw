import { createRoot } from "react-dom/client";
import { hana } from "@hana/plugin-sdk";
import { parseMermaidToExcalidraw } from "@excalidraw/mermaid-to-excalidraw";
import { convertToExcalidrawElements } from "@excalidraw/excalidraw";
import ExcalidrawBoard from "./ExcalidrawBoard.jsx";
import { loadBoard, loadBoardSummary, uploadExport } from "./boardClient.js";
import {
  bindingBoardId,
  cardInstanceIdFromContext,
  isSafePreviewBoardId,
  previewBoardIdFromQuery,
  previewChoiceKey,
  resolvePreviewStart,
  waitForCardInstanceId,
} from "./previewChoice.js";
import { installTaskExecutor, subscribeTaskWake } from "./taskBridge.js";
import { createViewStateKeeper } from "./viewStateBridge.js";
import { renderScenePng, waitForDocumentFonts } from "./exportRender.js";

const CONTEXT_WAIT_MS = 1500;
const VIEW_STATE_WAIT_MS = 1000;

/**
 * The board's name, drawn inside the card.
 *
 * The card's own title — 「白板预览」— belongs to the host: it is stamped from
 * the `details.card` literal at creation and there is no author-side API to
 * change it afterwards (the whole `hana.*` surface is state / storage / panel /
 * emit / track / ui.action / toast / cards.open; none of them touches a title).
 * `titleMode` is a manifest constant for the same reason.
 *
 * So the name goes where it can still be written: in the card's own surface,
 * over the canvas, where it answers the question the title cannot — *which*
 * board is this. The host draws the chrome above it either way.
 *
 * Absolutely positioned and non-interactive on purpose: it must not take a row
 * from the canvas, and a pointer that lands on it should reach the drawing.
 */
const PLATE_STYLE = {
  position: "absolute",
  top: 10,
  left: 10,
  zIndex: 5,
  maxWidth: "min(72%, 460px)",
  padding: "3px 10px",
  borderRadius: 6,
  border: "1px solid var(--border, #e2e8f0)",
  background: "var(--bg-card, #ffffff)",
  color: "var(--text, #1e293b)",
  font: "500 12px/1.6 var(--font-ui, system-ui, -apple-system, sans-serif)",
  overflow: "hidden",
  textOverflow: "ellipsis",
  whiteSpace: "nowrap",
  pointerEvents: "none",
  opacity: 0.9,
};

/**
 * A stream card has no verified initial board payload. Never infer its identity
 * from global "last shared" state: delayed mounts would display the wrong board.
 *
 * Sources for the display choice, in order:
 *   1. an explicit manual choice (remembered storage/state);
 *   2. a single safe `?board=` route parameter (display hint only — never task
 *      authority or card identity);
 *   3. the same-view `hana.viewState` slot (`compact` / `detached`);
 *   4. an automatically remembered association (route parameter or task binding);
 *   5. a task binding on a new card that has not chosen anything yet;
 *   6. the board picker.
 *
 * The chosen id is written twice, as before: `hana.state` covers this process
 * (scroll-away, page reload) and `hana.storage` covers exiting HanaAgent, keyed
 * by this card's own instance id so two preview cards do not share a choice.
 */
async function main() {
  const root = document.getElementById("root");
  if (!root) return;
  if (window.__boardDiag) window.__boardDiag.module = true;
  hana.ready();
  const reactRoot = createRoot(root);
  // The plate is absolutely positioned, and the only ancestor that can anchor
  // it is this root — without `relative` it measures against the iframe's
  // initial containing block and drifts when the host resizes the card.
  root.style.position = "relative";

  const renderBoard = (id, title) =>
    reactRoot.render(
      <>
        {title ? <span style={PLATE_STYLE}>{title}</span> : null}
        <ExcalidrawBoard boardId={id} readOnly />
      </>,
    );

  /**
   * The one read this needs a name for. Best-effort: a summary that fails leaves
   * the plate off, which is a missing label and not a broken card.
   */
  const titleOf = async (id) => {
    try {
      const boards = await loadBoardSummary();
      return boards.find((b) => b.id === id)?.title ?? null;
    } catch (err) {
      console.warn("[excalidraw] could not read the board name for the plate:", err);
      return null;
    }
  };

  const instanceId = await waitForCardInstanceId(hana.surface, CONTEXT_WAIT_MS);
  const storageKey = previewChoiceKey(instanceId);

  let currentBoardId = null;
  let mounted = false;
  let manualChosen = false;
  let startupDone = false;
  let pendingBinding = null;

  const viewStateKeeper = createViewStateKeeper({
    viewState: hana.viewState,
    onError: ({ phase, error }) => {
      console.warn(`[excalidraw] preview view-state ${phase} failed:`, error?.message || error);
    },
  });

  /**
   * Preview render tasks always read the saved board (read-only preview), and
   * deliver through the same export route as the board page.
   */
  const resolvePreviewScene = async (want) => {
    const id = want || currentBoardId;
    if (!id) return { ok: false, reason: "missing", error: "没有指定要渲染哪一块画板。" };
    const board = await loadBoard(id);
    if (!board) return { ok: false, reason: "missing", error: `画板「${id}」不存在。` };
    const scene = board.scene ?? {};
    return {
      ok: true,
      boardId: id,
      elements: scene.elements ?? [],
      appState: scene.appState ?? {},
      files: scene.files ?? {},
      source: "disk",
    };
  };

  const applyBinding = async (binding) => {
    const boardId = bindingBoardId(binding, {
      manualChosen,
      chosenBoardId: mounted ? currentBoardId : null,
    });
    if (!boardId) return false;
    await selectBoard(boardId, { source: "binding", manual: false, remember: true });
    return true;
  };

  const handleBinding = async (binding) => {
    if (!startupDone) {
      pendingBinding = binding;
      return false;
    }
    return applyBinding(binding);
  };

  /**
   * Installed before any board is chosen, so a binding for a new card can be
   * answered while the picker is still on screen. Once a board is mounted the
   * executor stays here — ExcalidrawBoard does not install a second one for a
   * read-only preview.
   */
  const disposeExecutor = installTaskExecutor({
    role: "preview",
    apiFetch: (path, init) => hana.api.fetch(path, init),
    getCardInstanceId: () => cardInstanceIdFromContext(hana.surface?.getContext?.()) || instanceId,
    getHeldBoardId: () => currentBoardId,
    subscribeWake: (cb) => subscribeTaskWake(hana, cb),
    resolveScene: resolvePreviewScene,
    exportPng: (elements, appState, scale, files) => renderScenePng(elements, appState, scale, files),
    deliver: ({ boardId, format, dataUrl }) => uploadExport(boardId, { format, dataUrl }),
    waitUntilReady: waitForDocumentFonts,
    converters: { parse: parseMermaidToExcalidraw, toElements: convertToExcalidrawElements },
    loadBoard,
    onBinding: handleBinding,
    log: console,
  });

  const cleanup = () => {
    disposeExecutor?.();
    viewStateKeeper.dispose();
  };
  window.addEventListener("pagehide", cleanup, { once: true });

  const readState = async () => {
    try {
      return await hana.state.get("previewBoardId");
    } catch (err) {
      console.warn("[excalidraw] preview instance state unavailable:", err);
      return null;
    }
  };
  const readStorage = async () => {
    if (!storageKey) return null;
    try {
      return await hana.storage.global.get(storageKey);
    } catch (err) {
      console.warn("[excalidraw] preview choice storage unavailable:", err);
      return null;
    }
  };

  async function selectBoard(boardId, { source = "manual", manual = false, remember = false } = {}) {
    if (!isSafePreviewBoardId(boardId)) return false;
    if (manual) manualChosen = true;
    if (!manual && manualChosen) return false;
    if (mounted && currentBoardId === boardId) return true;
    if (manual && remember) {
      // A failed durable write must not leave the card showing a choice it will
      // forget; the picker shows that error instead of mounting.
      await rememberChoice(instanceId, boardId, "manual");
    } else if (remember) {
      void rememberChoice(instanceId, boardId, "auto").catch((err) => {
        console.warn("[excalidraw] could not remember automatic preview choice:", err);
      });
    }
    if (!manual && manualChosen) return false;
    currentBoardId = boardId;
    mounted = true;
    renderBoard(boardId, null);
    void titleOf(boardId).then((title) => {
      if (mounted && currentBoardId === boardId) renderBoard(boardId, title);
    });
    if (source !== "viewState") void viewStateKeeper.remember(boardId);
    return true;
  }

  const showPicker = async () => {
    try {
      const boards = await loadBoardSummary();
      const hint = storageKey
        ? "选择这张预览卡要展示的画板。选一次就记在这张卡上，退出 HanaAgent 再进来还是这一张。"
        : "选择这张预览卡要展示的画板。这张卡没有稳定的实例编号，选择只能留在本次运行里。";
      reactRoot.render(<div style={{ padding: 24, fontFamily: "sans-serif" }}>
        <p>{hint}</p>
        {boards.map((board) => <button key={board.id} style={{ display: "block", margin: "8px 0" }}
          onClick={async () => {
            if (manualChosen) return;
            try {
              await selectBoard(board.id, { source: "manual", manual: true, remember: true });
            } catch (err) {
              console.warn("[excalidraw] could not remember preview choice:", err);
              reactRoot.render(<div style={{ padding: 24 }}>这次选择没能留下。请重开预览后再选一次。</div>);
            }
          }}>{board.title}</button>)}
        {!boards.length && <p>还没有可预览的画板。</p>}
      </div>);
    } catch (err) {
      reactRoot.render(<div style={{ padding: 24 }}><p>画板列表读取失败。</p><button onClick={showPicker}>重试</button></div>);
    }
  };

  const [stateRaw, storageRaw, viewStart] = await Promise.all([
    readState(),
    readStorage(),
    viewStateKeeper.start({ timeoutMs: VIEW_STATE_WAIT_MS }).catch((err) => ({
      ok: false,
      reason: "unavailable",
      error: String(err?.message || err),
    })),
  ]);

  const queryBoardId = previewBoardIdFromQuery(window.location?.search ?? "");
  const viewStateBoardId = viewStart?.ok ? viewStart.boardId : null;
  const chosen = resolvePreviewStart({ stateRaw, storageRaw, queryBoardId, viewStateBoardId });

  startupDone = true;
  if (chosen) {
    const shouldRemember = chosen.source === "query" || chosen.source === "viewState";
    try {
      await selectBoard(chosen.boardId, {
        source: chosen.source,
        manual: chosen.source === "manual",
        remember: shouldRemember,
      });
    } catch (err) {
      console.warn("[excalidraw] could not open remembered preview board:", err);
    }
  } else if (pendingBinding) {
    const binding = pendingBinding;
    pendingBinding = null;
    try {
      await applyBinding(binding);
    } catch (err) {
      console.warn("[excalidraw] could not apply preview binding:", err);
    }
  }
  if (!mounted) await showPicker();
}

/**
 * Storage is the write that has to succeed when this card has an instance id:
 * that is the copy which is still there after HanaAgent exits. Instance state
 * is best-effort beside it. Without an instance id there is nowhere durable
 * to put a per-card choice, so state is the only write and its failure matters.
 */
async function rememberChoice(instanceId, boardId, source = "manual") {
  const key = previewChoiceKey(instanceId);
  // Storage first. A failed durable write must not leave instance state
  // behind, or the next mount in this process would open the board and hide
  // the failure until the next exit.
  if (key) {
    const record = source === "auto"
      ? { boardId, at: Date.now(), source: "auto" }
      : { boardId, at: Date.now() };
    await hana.storage.global.set(key, record);
  }
  try {
    await hana.state.set("previewBoardId", boardId);
  } catch (error) {
    if (!key) throw error;
    console.warn("[excalidraw] preview choice is stored, but instance state was not updated:", error);
  }
}

main();
