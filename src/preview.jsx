import { createRoot } from "react-dom/client";
import { hana } from "@hana/plugin-sdk";
import ExcalidrawBoard from "./ExcalidrawBoard.jsx";
import { loadBoardSummary } from "./boardClient.js";
import {
  boardIdFromRecord,
  cardInstanceIdFromContext,
  previewChoiceKey,
  resolvePreviewBoardId,
} from "./previewChoice.js";

const CONTEXT_WAIT_MS = 1500;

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
 * The chosen id is written twice. `hana.state` covers this process (scroll-away,
 * page reload). `hana.storage` covers exiting HanaAgent, keyed by this card's
 * own instance id so two preview cards do not share a choice.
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
  const mount = (id, title) =>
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

  const instanceId = cardInstanceIdFromContext(await readSurfaceContext());
  let stateRaw = null;
  try {
    stateRaw = await hana.state.get("previewBoardId");
  } catch (err) {
    console.warn("[excalidraw] preview instance state unavailable:", err);
  }
  let storageRaw = null;
  const storageKey = previewChoiceKey(instanceId);
  if (storageKey) {
    try {
      storageRaw = await hana.storage.global.get(storageKey);
    } catch (err) {
      console.warn("[excalidraw] preview choice storage unavailable:", err);
    }
  }
  const remembered = resolvePreviewBoardId({ stateRaw, storageRaw });
  if (remembered) {
    if (!boardIdFromRecord(stateRaw)) {
      try {
        await hana.state.set("previewBoardId", remembered);
      } catch (err) {
        console.warn("[excalidraw] could not mirror preview choice into instance state:", err);
      }
    }
    mount(remembered, await titleOf(remembered));
    return;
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
            try {
              await rememberChoice(instanceId, board.id);
              mount(board.id, board.title);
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
  await showPicker();
}

/**
 * The host stamps the card instance during the surface handshake. The snapshot
 * is usually already there by the time this module runs; wait briefly when it
 * is not, then proceed without an id rather than blocking the picker.
 */
function readSurfaceContext() {
  const current = hana.surface?.getContext?.() ?? null;
  if (cardInstanceIdFromContext(current) || typeof hana.surface?.onContextChanged !== "function") {
    return Promise.resolve(current);
  }
  return new Promise((resolve) => {
    let settled = false;
    let stop = () => {};
    let timer = 0;
    const finish = (ctx) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      stop();
      resolve(ctx);
    };
    stop = hana.surface.onContextChanged((next) => {
      if (!cardInstanceIdFromContext(next)) return;
      finish(next);
    });
    timer = setTimeout(() => finish(hana.surface.getContext()), CONTEXT_WAIT_MS);
  });
}

/**
 * Storage is the write that has to succeed when this card has an instance id:
 * that is the copy which is still there after HanaAgent exits. Instance state
 * is best-effort beside it. Without an instance id there is nowhere durable
 * to put a per-card choice, so state is the only write and its failure matters.
 */
async function rememberChoice(instanceId, boardId) {
  const key = previewChoiceKey(instanceId);
  // Storage first. A failed durable write must not leave instance state
  // behind, or the next mount in this process would open the board and hide
  // the failure until the next exit.
  if (key) {
    await hana.storage.global.set(key, { boardId, at: Date.now() });
  }
  try {
    await hana.state.set("previewBoardId", boardId);
  } catch (error) {
    if (!key) throw error;
    console.warn("[excalidraw] preview choice is stored, but instance state was not updated:", error);
  }
}

main();
