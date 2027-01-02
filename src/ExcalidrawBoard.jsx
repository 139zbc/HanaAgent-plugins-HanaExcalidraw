import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Excalidraw,
  CaptureUpdateAction,
  convertToExcalidrawElements,
  restoreAppState,
  restoreElements,
} from "@excalidraw/excalidraw";
import { parseMermaidToExcalidraw } from "./mermaidAdapter.js";
import "@excalidraw/excalidraw/index.css";
import "./board.css";
import {
  connectHost,
  onHostReady,
  regionReport,
  syncInteractiveRegions,
  track,
} from "./hostBridge.js";
import {
  DEFAULT_BOARD_ID,
  deleteBoard,
  createBoard,
  loadBoard,
  loadBoardIfChanged,
  loadBoardSummary,
  loadBoardScene,
  probePreview,
  publishBoardStatus,
  readActiveBoard,
  saveBoardScene,
  subscribeBoardCommand,
  subscribeBoardPulse,
  switchBoard,
  stampOfBoard,
  uploadExport,
} from "./boardClient.js";
import {
  mergeRefreshedElements,
  stickyNoteCluster,
  stickyNotesNeedingLayout,
  syncStickyNoteResizeIntent,
} from "./stickyNotes.js";
import { sceneFiles, prepareEditorImages, COMPLETE_RESOURCES } from "../lib/boardFiles.js";
import { cardInstanceIdFromContext, waitForCardInstanceId } from "./previewChoice.js";
import { installTaskExecutor, subscribeTaskWake, waitForTaskBoardReady } from "./taskBridge.js";
import { followHostTheme, resolveAppearance, syncHostThemeAttribute } from "./hostTheme.js";
import { hana } from "@hana/plugin-sdk";
import { createBoardSession, canTakeRemote } from "./boardSession.js";
import { createRemoteGate, editing } from "./remoteGate.js";
import { applyBoardHistory } from "./boardHistory.js";
import { resolveFocusTargets, describeFocus } from "./changeFocus.js";
import { createDraftStore } from "./draftStore.js";
import { classifySaveFailure } from "./saveFailure.js";
import { useBoardExport } from "./boardExport.js";
import { useBoardZoom } from "./boardZoom.js";
import { BoardZoomControls } from "./boardZoomControls.jsx";
import { ChangeFocusBar } from "./changeFocusBar.jsx";

/**
 * The whiteboard surface.
 *
 * Step 0 proved Excalidraw renders and stays interactive inside a Hana card.
 * Step 1 made the drawing survive a reload. Steps 2–3 made the same board
 * writable by the agent: this page listens for changes to its board key and
 * paints them, which is the whole "agent draws, you keep drawing" loop.
 * Step 4 added the Function Panel, the in-chat preview, and export.
 *
 * Everything below is verified against the installed 0.18.0-6917251 type
 * definitions rather than the docs site: the published prop table lags the
 * source, and it both lists props that do not exist and omits behaviour we rely on.
 *
 * NOTE: keep this filename distinct from the entry files in every case. A
 * `Board.jsx` / `board.jsx` pair collided on case-insensitive filesystems —
 * Vite normalized the import back onto the entry itself, the component was
 * silently replaced, and the card rendered a permanently blank canvas.
 */

const SAVE_DEBOUNCE_MS = 1200;

/** How long a one-line outcome stays up before the panel takes it back. */
const NOTICE_MS = 8000;

/**
 * How long "someone else wrote to this board" stays on the canvas.
 *
 * It asks nothing and offers nothing, so unlike the conflict banner — which
 * holds two buttons and must wait for a decision — it is allowed to leave on
 * its own. Without this it never left at all: `remoteRev` had no path that ever
 * cleared it, so one remote write turned a line of text into permanent
 * furniture sitting over the drawing.
 */
const REMOTE_BANNER_MS = 6000;

/**
 * Excalidraw 0.18.0-6917251 filters the entire canvas in dark mode with
 * `invert(93%) hue-rotate(180deg)`. The stored background is the *unfiltered*
 * pixel colour: white becomes the official near-black on screen. Setting the
 * stored colour to #1e1e1e instead made the visible canvas light grey.
 * #1e1e1e is recognized only to migrate that earlier mistaken default.
 */
const DEFAULT_CANVAS_BACKGROUND = "#ffffff";
const LEGACY_DARK_BACKGROUND = "#1e1e1e";

/** The host's current light/dark, or light when it cannot say. */
function readHostAppearance() {
  try {
    const snapshot = hana.theme?.getSnapshot?.();
    // Set the attribute *before* measuring. Every host theme is written against
    // `[data-theme="<id>"]` and matches nothing until this runs, so measuring
    // first reads this app's own light fallback and answers "light" every time.
    syncHostThemeAttribute(snapshot?.theme, document);
    return resolveAppearance(snapshot, document);
  } catch (err) {
    // No theme surface on this slot, or the snapshot could not be read. Light is
    // the safer default: it is what the canvas already was, and a card that
    // silently repaints itself dark would be a surprise rather than a match.
    // Said out loud on purpose — a silent catch here hid a missing import for
    // three releases, because the failure is a ReferenceError, not a wrong
    // value, and there is nothing in the UI to point at it.
    console.warn("[excalidraw] host theme unavailable, falling back to light:", err);
    return "light";
  }
}

/**
 * In-chat preview: read-only, no dock, no toolbar, no panel.
 *
 * Chosen two ways, because there are two ways to arrive here:
 *   - `?preview=1`, for a card opened directly with that query; and
 *   - the `readOnly` prop, used by the dedicated `preview.html` entry.
 *
 * The prop is the one that matters for the in-chat card. The host does not hand a
 * messageRenderer card any payload or query (its contract says so explicitly),
 * so a card pointed at `/board.html` would arrive fully editable -- which is the
 * wrong affordance for "here is a picture of what the agent drew". `preview.html`
 * is its own card declaration with this flag baked in.
 */
function isPreviewQuery() {
  return new URLSearchParams(window.location.search).get("preview") === "1";
}

/** A readable sentence for a failed board read, never just "sync failed". */
function describeLoadError(err) {
  const raw = String(err?.message || err || "").trim();
  if (!raw) return "读取画板失败";
  return raw.length > 400 ? `${raw.slice(0, 400)}…` : raw;
}

export default function ExcalidrawBoard({ boardId = DEFAULT_BOARD_ID, readOnly = false, focusRecord = null, verifyFocus = null }) {
  const preview = useMemo(() => readOnly || isPreviewQuery(), [readOnly]);
  const shellRef = useRef(null);
  const [api, setApi] = useState(null);
  const [count, setCount] = useState(0);
  const [host, setHost] = useState(false);
  const [loadingScene, setLoadingScene] = useState(true);
  const [remoteRev, setRemoteRev] = useState(null);
  const [conflictDraft, setConflictDraft] = useState(null);
  const [recoverableDraft, setRecoverableDraft] = useState(null);
  const [saveState, setSaveState] = useState("saved");
  const [saveFailure, setSaveFailure] = useState(null);
  const draftStore = useRef(null);
  if (!draftStore.current) draftStore.current = createDraftStore();
  const draftOwner = useRef(crypto.randomUUID());
  const resolvingConflict = useRef(false);
  const [activeId, setActiveId] = useState(boardId);
  const [deletedTarget, setDeletedTarget] = useState(null);
  const [loadError, setLoadError] = useState(null);
  const switchToRef = useRef(null);
  const taskKickRef = useRef(null);
  /**
   * Light or dark, taken from the host.
   *
   * The app has a theme and the whiteboard lives inside it, so a canvas that
   * follows something else is a white sheet in a dark window. Seeded from the
   * host's own snapshot rather than from the system, because those are two
   * different things: a light app on a dark OS is a real combination, and
   * following the OS is what produces a bright canvas nobody asked for.
   */
  const [theme, setTheme] = useState(readHostAppearance);
  /**
   * One line of user-facing outcome, shown at the top of the panel.
   *
   * This exists because the debug line it replaces was the only feedback an
   * action had: the status strings it carried ("saved r191", "export failed", "file op
   * failed") were technical diagnostics, and the only surface painting them was
   * a step-0 probe over the canvas. Four carefully separated export outcomes
   * (开发记录 R41) went there and reached nobody.
   *
   * That status state is gone as of 1.4.3 (WB-106): nothing ever read it — not
   * JSX, not a dependency array, not props, not storage — so its 21 writers only
   * re-rendered the whole component while the failures they described stayed
   * silent. Every outcome it used to carry that a user can act on now arrives
   * here instead.
   */
  const [notice, setNotice] = useState(null);

  const apiRef = useRef(null);
  const themeCheckTimer = useRef(0);
  const saveTimer = useRef(0);
  /**
   * What this card was created to point at (1.5.1), and what it resolved to.
   *
   * `focusRecord` is the backend's description of one committed change. It is
   * resolved against the scene on the canvas *now*, so a target that has since
   * been deleted drops out and the rest still frames. Nothing here selects
   * anything: the highlight is a view-state field the editor paints and the
   * board never stores.
   */
  const [focusState, setFocusState] = useState(null);
  const focusHighlightTimer = useRef(0);
  /**
   * Bumped every time a scene is painted onto the canvas from outside.
   *
   * `count` cannot stand in for this: it counts what `onChange` hands over,
   * which includes tombstones, so deleting an element leaves it unchanged and
   * a locate strip resolved from it would keep offering to point at something
   * that is gone. A repaint is the moment the scene really changed.
   */
  const [sceneEpoch, setSceneEpoch] = useState(0);
  const remoteGate = useRef(null);
  if (!remoteGate.current) remoteGate.current = createRemoteGate();
  const session = useRef(null);
  if (!session.current) session.current = createBoardSession(saveBoardScene);
  const readyToEdit = useRef(false);
  const deletionNeighbour = useRef(null);
  const initializationStarted = useRef(false);
  const applyingScene = useRef(false);
  const retryTimer = useRef(0);
  const retryCount = useRef(0);
  /**
   * `flush`, forwarded.
   *
   * The retry scheduler below has to call `flush`, and `flush` is declared after
   * it — a direct reference would be the temporal-dead-zone shape of R23, and a
   * dependency array would make the two callbacks chase each other. A ref
   * assigned once per render breaks the cycle without either moving.
   */
  const flushRef = useRef(null);
  /**
   * The board whose scene is actually on the canvas.
   *
   * This is NOT the same as the requested `activeId`, and the difference is what
   * corrupted four boards: `initialData` always painted `main`, Excalidraw's own
   * async `initializeScene` could land after an `updateScene`, and the autosave
   * then wrote whatever was on the canvas into whatever `activeId` said. Four
   * boards ended up with `main`'s 36 elements.
   *
   * So the canvas content carries its owner, and every save targets that owner.
   * A scene captured for one board can never be written to another.
   */
  const loadedBoardId = useRef(null);
  /**
   * The board the editor's undo/redo stacks describe.
   *
   * Not the same thing as `loadedBoardId`: deleting a board nulls that id while
   * the stacks are still full of its deltas, and a stack that outlives its board
   * is exactly what applied a foreign image to the next board (1.5.1). Kept in
   * its own ref so the two can disagree on purpose.
   */
  const historyOwner = useRef(null);
  /**
   * Set once the editor refused to drop another board's undo stacks (1.5.2).
   *
   * A failed clear means the stacks may still describe the board that left, so
   * the canvas stops being editable and saveable until the page is reloaded:
   * the reload entry rebuilds the editor from the saved board (and the local
   * draft backup) with empty history. The ref is read synchronously by
   * `onChange` / `flush` / late async completions; the state drives the banner
   * and `viewModeEnabled`.
   */
  const historyBlockedRef = useRef(null);
  const [historyBlocked, setHistoryBlocked] = useState(null);
  /**
   * The title of the board on the canvas, for the save dialog's suggested name.
   *
   * Declared up here with the other ownership refs rather than next to the
   * export code that reads it: it is written by `pullRemote` and `applyBoard`,
   * both of which are declared above that point, and a ref touched from a
   * closure below its declaration is the same temporal-dead-zone shape as R23.
   *
   * It has to be a ref, not state. Nothing on screen depends on the title — it
   * only ever reaches a filename — so a re-render per rename would be cost
   * without a reader.
   */
  const currentTitleRef = useRef("");
  /** Monotonic token so a slow board load cannot paint over a newer one. */
  const loadToken = useRef(0);
  const { zoom, onScrollChange, zoomIn, zoomOut, zoomReset, zoomFit } = useBoardZoom(apiRef);
  const { exporting, handleExport, renderToDataUrl, waitForExportFonts } =
    useBoardExport({ apiRef, loadedBoardId, activeId, currentTitleRef, setNotice });
  // Content signatures distinguish programmatic echoes from real edits.

  /**
   * `initialData` is read exactly once, during Excalidraw's own async
   * `initializeScene` (开发记录 R13). It used to resolve the *prop* board — always
   * `main` — and leave the real active board to a later `updateScene`. Those two
   * async paths raced, and when `initializeScene` won, the canvas kept `main`
   * while the app believed a different board was active.
   *
   * Resolving the real active board here removes the race at its source: the
   * first paint is already the right scene, so there is nothing to be overtaken
   * by. A preview card stays pinned to the board it was shared from.
   */
  const [initialData] = useState(() => {
    const resolve = preview
      ? Promise.resolve(boardId)
      : Promise.all([readActiveBoard(), loadBoardSummary()]).then(([remembered, boards]) =>
          boards.find((b) => b.id === remembered)?.id ?? boards[0]?.id ?? null);
    return resolve.then(async (id) => {
      loadedBoardId.current = id;
      setActiveId(id);
      if (!id) { setLoadingScene(false); return { elements: [], appState: { viewBackgroundColor: "#ffffff" } }; }
      const scene = await loadBoardScene(id);
      return scene;
    });
  });

  // 0.17+ dropped ref support; this callback is the only way in. Assigning it
  // must stay idempotent because React may invoke it more than once.
  const onApi = useCallback((instance) => {
    apiRef.current = instance ?? null;
    setApi(instance ?? null);
  }, []);

  /**
   * Push the host's theme into Excalidraw.
   *
   * `theme` is part of Excalidraw's appState, so this is an `updateScene` rather
   * than a remount — which matters, because remounting would re-run
   * `initializeScene` and repaint from `initialData`, i.e. throw away the
   * viewport and any unsaved strokes on a theme change.
   *
   * Two details that are easy to get wrong:
   *
   *   - **The canvas colour follows only if it was a default.** A board whose
   *     background is `#fef9ef` was given that on purpose; repainting it because
   *     the app went dark would be the app overruling a choice the user made in
   *     the one place they can make it.
   *   - Theme is transient UI state and excluded from the content signature.
   *     No interval of user input is suppressed after a theme update.
   *
   * A function rather than an effect body, because **running it once is not
   * enough**. `applyRemoteScene` ends in `restoreAppState(scene.appState)`,
   * which merges the *file's* appState over the current one: `viewBackgroundColor`
   * is in that file, so every paint — the initial one, a board switch, an agent
   * edit — put the stored background straight back. `theme` is not persisted, so
   * it survived, and the result was a dark toolbar over a white canvas: the half
   * state that made this look like a theme bug in the first place. Whatever
   * repaints has to be followed by another reconcile.
   */
  const reconcileTheme = useCallback(
    (editor) => {
      const target = editor ?? apiRef.current;
      if (!target?.updateScene) return;

      const current = target.getAppState?.();
      const currentBg = current?.viewBackgroundColor;
      const isDefault = !currentBg || currentBg === DEFAULT_CANVAS_BACKGROUND || currentBg === LEGACY_DARK_BACKGROUND;
      const next = isDefault ? DEFAULT_CANVAS_BACKGROUND : currentBg;

      // Nothing to do. Re-pushing an identical appState is not free: it fires
      // `onChange` and re-renders the canvas, and this runs after every paint.
      if (current?.theme === theme && currentBg === next) return;

      // Scene updates are compared by content, including any real user edits.
      target.updateScene({
        appState: { theme, viewBackgroundColor: next },
        // Same reasoning as `applyRemoteScene`: this is not the user editing, and
        // it must not land in their undo stack.
        collaborators: undefined,
        captureUpdate: CaptureUpdateAction.NEVER,
      });
    },
    [theme],
  );

  useEffect(() => {
    reconcileTheme();
    // `api` is a dep and not an afterthought: Excalidraw hands over its API
    // during an async initialize, so on the first render `apiRef.current` is
    // still null and this would run against nothing. Watching only `theme` left
    // the first paint in the wrong theme until the user toggled the app's theme
    // twice — the subscribe fires immediately on mount and the set is a no-op
    // the second time, so nothing ever re-ran it.
  }, [api, reconcileTheme]);

  /**
   * Paint a scene that somebody else wrote. Two things make this safe:
   * `restoreElements` because `updateScene` documents that it expects already
   * normalized elements, and `NEVER` so the agent's work never lands in the
   * user's undo stack — otherwise one Ctrl+Z silently deletes a diagram.
   */
  const applyRemoteScene = useCallback((scene, options = {}) => {
    const editor = apiRef.current;
    if (!editor || !scene) return;
    let restored = restoreElements(scene.elements ?? [], null, { repairBindings: true });
    // Only sticky notes that are new or whose text/size changed are refitted.
    // Passing `refreshDimensions: true` to the whole restore would re-layout
    // every old note in a saved board whenever the scene repainted; this keeps
    // archived geometry intact while an Agent-inserted or -edited note fits.
    // The subset restore can drop bindings outside the cluster, so the merge
    // copies layout fields only and keeps the full scene's bindings/frameId.
    if (options.refreshStickyNotes) {
      const previous = editor.getSceneElements?.() ?? [];
      const changed = stickyNotesNeedingLayout(previous, restored);
      if (changed.length) {
        const candidates = syncStickyNoteResizeIntent(previous, restored, changed);
        const cluster = stickyNoteCluster(candidates, changed);
        if (cluster.length) {
          const refreshed = restoreElements(cluster, null, {
            repairBindings: true,
            refreshDimensions: true,
          });
          restored = mergeRefreshedElements(restored, refreshed);
        }
      }
    }
    const { elements, files } = prepareEditorImages(restored, scene.files, editor.getFiles());
    const appState = restoreAppState(scene.appState ?? {}, null);
    // updateScene re-enters through onChange; swallow exactly that echo so the
    // autosave does not write the agent's own scene straight back (开发记录 R10).
    applyingScene.current = true;
    try {
      editor.addFiles(Object.values(files));
      // addFiles may normalize SVG data or reuse an existing file.
      session.current.setBaseline(elements, appState, editor.getFiles());
      editor.updateScene({ elements, appState, captureUpdate: CaptureUpdateAction.NEVER });
    } finally {
      applyingScene.current = false;
    }
    // The canvas now shows this scene, so anything resolved against the previous
    // one — the locate strip's targets, most of all — has to be resolved again.
    setSceneEpoch((epoch) => epoch + 1);

    // Put the theme back after the paint, not before it.
    //
    // `restoreAppState` merged the file's appState over the live one, and the
    // file carries `viewBackgroundColor` — so this line is what puts a stored
    // light canvas back on screen. It is the same shape as the `activeTool`
    // re-assertion below and for the same reason: an ordering fix, because
    // setting it once when the API arrived lost the race against the first
    // paint. Setting it after every paint also covers an agent edit repainting
    // the board.
    //
    // It is deliberately *not* awaited before the `activeTool` line: both are
    // idempotent `updateScene` calls, and neither reads what the other wrote.
    reconcileTheme(editor);
    // Re-assert the preview's tool *after* the paint.
    //
    // `restoreAppState` returns a complete appState, including its
    // `activeTool: { type: "selection" }` default, so every paint resets the tool.
    // Setting it once when the API arrived was not enough: the initial paint ran
    // afterwards and put it back (observed, via `ui:previewProbe`: requested
    // `hand`, settled on `selection`). Doing it here covers the initial paint and
    // every later one, which matters because an agent edit repaints too.
    //
    // `setActiveTool` does apply — its body ends in `setState({ activeTool })` —
    // so this is an ordering fix, not a workaround.
    if (preview && typeof editor.setActiveTool === "function") {
      editor.setActiveTool({ type: "hand" });
      // Read the *settled* value: `setState` is asynchronous, so reading straight
      // after the call reports the previous tool and says nothing about whether it
      // worked.
      setTimeout(() => {
        const applied = apiRef.current?.getAppState?.()?.activeTool?.type ?? null;
        probePreview({ outcome: "hand-tool", requested: "hand", activeTool: applied });
      }, 120);
    }
    // `reconcileTheme` closes over the current theme, so it belongs here: without
    // it this callback keeps the theme it was created with, and keeps
    // re-asserting a stale background long after the app has gone dark.
  }, [preview, reconcileTheme]);

  /**
   * Close the editable canvas after a failed history clear (1.5.2).
   *
   * Fail closed: no new edits are captured, no pending/future save may write,
   * readyToEdit is dropped, and the local draft backup is written out so a
   * reload can offer it back. The reload entry is the only way out; rebuilding
   * the editor from the saved scene is what a reload does.
   */
  const blockEditingForHistory = useCallback((next, reason, previousDraft) => {
    if (preview) return;
    if (!historyBlockedRef.current) {
      historyBlockedRef.current = { boardId: next, reason, draft: previousDraft };
    }
    readyToEdit.current = false;
    clearTimeout(saveTimer.current);
    clearTimeout(retryTimer.current);
    // Keep whatever is on the canvas recoverable: the draft backup is the one
    // copy a reload can put back.
    const draft = historyBlockedRef.current.draft;
    if (draft) {
      void draftStore.current.put(draft, draftOwner.current).catch(() => {});
    }
    setHistoryBlocked((current) => current ?? { boardId: next, reason });
    track("board:history-blocked", { boardId: next, reason });
  }, [preview]);

  /**
   * Leave the blocked page through a real reload.
   *
   * A page reload is the safe rebuild: `initialData` is a promise resolved once
   * for the original board, so remounting <Excalidraw> in place could repaint a
   * stale board. A reload reads the saved scene fresh, instantiates a new
   * editor whose history is empty, and the local draft backup (written above)
   * stays available for recovery.
   */
  const reloadAfterHistoryBlock = useCallback(async () => {
    const draft = historyBlockedRef.current?.draft;
    if (draft) {
      try { await draftStore.current.put(draft, draftOwner.current); } catch {
        setHistoryBlocked(current => ({ ...current, backupFailed: true }));
        return;
      }
    }
    window.location.reload();
  }, []);

  /**
   * Make the editor's history describe `nextBoardId`, or close the canvas.
   *
   * Called at every moment a board becomes the one on the canvas. A *different*
   * board means the stacks belong to a board the user has left, and applying one
   * of its deltas here would write that board's elements — images and file bytes
   * included — into this board's file. The same board leaves the stacks alone:
   * they are the user's own work on this board, and a remote edit must stay
   * undoable.
   *
   * 1.5.2: `same` and `failed` are distinguished. A failed clear blocks editing
   * and saving (`blocked`); once blocked, every later call — including a late
   * request for the old owner board — answers `blocked`, never `same`.
   *
   * Returns "same" | "cleared" | "blocked".
   */
  const syncHistoryOwner = useCallback((nextBoardId, previousDraft) => {
    const next = typeof nextBoardId === "string" && nextBoardId ? nextBoardId : null;
    const state = { owner: historyOwner.current, blocked: Boolean(historyBlockedRef.current) };
    const result = applyBoardHistory(state, next, apiRef.current);
    if (result.status === "same") return "same";
    if (result.status === "blocked") {
      if (result.reason !== "already-blocked") {
        console.warn("[excalidraw] board history could not be cleared; closing the editable canvas:", result.reason);
      }
      blockEditingForHistory(next, result.reason, previousDraft);
      return "blocked";
    }
    historyOwner.current = result.owner;
    track("board:history-cleared", { boardId: next });
    return "cleared";
  }, [blockEditingForHistory]);

  /**
   * Fit a freshly loaded board to the card.
   *
   * The board no longer stores where the viewport was (see `PERSISTED_APP_STATE`
   * in boardStore.js), so opening one has to decide where to look. Content is the
   * answer: a board opens showing its drawing, whole.
   *
   * Called from the two places a board *arrives* — the initial load and a switch —
   * and deliberately from nowhere else. An agent editing the board repaints through
   * `pullRemote` too, and fitting there would yank the viewport out from under
   * whatever the user was reading; the point of the feature is to not do that.
   *
   * Two guards, both about "there is nothing to fit":
   *   - an empty scene (or one with only deleted elements) has no bounds, and
   *     asking Excalidraw to fit a degenerate box zooms to nonsense;
   *   - a card that is not on screen yet reports a zero-sized container, so the
   *     fit would be computed against nothing. Skipping it means a hidden card
   *     simply keeps the default view until it is shown and reloaded.
   *
   * `animate: false` because this is the *initial* framing of a board, not a
   * response to a click: a slow pan-zoom on arrival reads as a glitch, and it
   * would also make the result depend on when an animation happens to finish.
   */
  const fitSceneToContent = useCallback((sceneElements) => {
    const elements = (Array.isArray(sceneElements) ? sceneElements : []).filter((e) => !e?.isDeleted);
    if (!elements.length) return;
    const attempt = (retriesLeft) => {
      const editor = apiRef.current;
      if (!editor || typeof editor.setViewport !== "function") return;
      const { width = 0, height = 0 } = editor.getAppState?.() ?? {};
      if (width <= 0 || height <= 0) {
        // The card is open but has not been laid out yet (a background tab, the
        // first mount tick). A couple of short retries are worth it: without them a
        // long board silently stays parked at its top-left corner, which looks
        // exactly like the bug this feature is fixing.
        if (retriesLeft > 0) setTimeout(() => attempt(retriesLeft - 1), 80);
        return;
      }
      editor.setViewport({ target: elements, fit: "scale-down", animation: false });
    };
    // Five tries ≈ 400 ms. A preview card is the case that needs them: it has no
    // second paint to fall back on, and its API can arrive after `initialData`.
    attempt(5);
  }, []);

  /**
   * The live canvas, as `{ elements, appState }`.
   *
   * Deliberately the *canvas* and not the stored board: the agent is asking what its
   * drawing looks like, and the canvas is the only thing that has ever been rendered.
   */
  const snapshotCanvas = useCallback(() => {
    const editor = apiRef.current;
    if (!editor) return { elements: [], appState: {} };
    return {
      elements: editor.getSceneElements?.() ?? [],
      appState: editor.getAppState?.() ?? {},
      files: sceneFiles(editor.getSceneElements?.() ?? [], editor.getFiles?.() ?? {}),
    };
  }, []);

  /**
   * Wait until the canvas is safe to photograph.
   *
   * Wait for the API and require content and revision to have loaded together.
   */
  const waitUntilRenderable = useCallback(async () => {
    for (let i = 0; i < 40 && !apiRef.current; i++) {
      await new Promise((r) => setTimeout(r, 50));
    }
    if (!preview && !readyToEdit.current) throw new Error("画板正在加载，请稍后重试");
  }, [preview]);

  /**
   * Pull the authoritative board and paint it. Used on conflict and on remote
   * writes.
   *
   * An unchanged revision means there is nothing new to paint, and painting
   * anyway would clobber whatever the user has in flight. That matters because
   * a rename touches the same storage record without moving `rev` — without this
   * guard, renaming a file from the panel would repaint the canvas from the last
   * save and silently drop the strokes drawn since.
   */
  const offerRecovery = useCallback(async (id) => {
    try {
      const drafts = await draftStore.current.list(id);
      if (loadedBoardId.current === id && !session.current.dirty()) setRecoverableDraft(drafts[0] ?? null);
    } catch (err) {
      setNotice({ label: "草稿", value: "本地备份不可用", delta: String(err?.message || err).slice(0, 80), tone: "warning" });
    }
  }, []);

  // Missing-file reads also handle coalesced or missed deletion notifications.
  const detachDeletedBoard = useCallback((id) => {
    if (!id || loadedBoardId.current !== id) return;
    const token = ++loadToken.current;
    clearTimeout(saveTimer.current);
    clearTimeout(retryTimer.current);
    readyToEdit.current = false;
    const previousDraft = session.current.state.draft;
    session.current.detach();
    loadedBoardId.current = null;
    setActiveId(null);
    setLoadingScene(false);
    setConflictDraft(null);
    setRecoverableDraft(null);
    setSaveFailure(null);
    setSaveState("saved");
    setCount(0);
    applyRemoteScene({ elements: [], appState: { viewBackgroundColor: "#ffffff" }, files: {} });
    // The board that was just deleted still owns the stacks. Leaving them here
    // would let an undo on the *next* board apply a delta for a board whose
    // file no longer exists.
    syncHistoryOwner(null, previousDraft);
    if (preview) {
      setDeletedTarget(id);
      return;
    }
    const neighbour = deletionNeighbour.current;
    deletionNeighbour.current = null;
    void loadBoardSummary().then((boards) => {
      const next = boards.find((b) => b.id === neighbour) ?? boards[0];
      if (token === loadToken.current && !loadedBoardId.current && next) void switchToRef.current?.(next.id);
    }).catch(() => setNotice({ label: "画板列表", value: "读取失败", delta: "删除后没能取得其他画板", tone: "danger" }));
    track("board:deleted-elsewhere", { boardId: id });
  }, [preview, applyRemoteScene, syncHistoryOwner]);

  const pullRemote = useCallback(
    async (reason, opts = {}) => {
      // Always the board on the canvas, never the requested one: pulling for a
      // board that is not loaded would paint content the autosave must not trust.
      const target = loadedBoardId.current;
      if (!target) return;
      const lease = session.current.lease();
      try {
        // A non-forced pull names the revision already on the canvas, so a board
        // that has not moved is answered with a tiny `{ unchanged: true }`
        // instead of the whole scene. Forced pulls (first paint, after a Mermaid
        // commit) always ask for the scene: they are about to paint it.
        //
        // Along with the revision this window names the file stamp it received
        // (1.5.5): a file replaced under the same revision cannot be told apart by
        // the number alone. A forced pull carries `knownStamp=` (empty) so the
        // next conditional pull has a stamp to name.
        const knownRev = opts.force ? undefined : session.current.state.rev;
        const knownStamp = opts.force ? "" : (session.current.state.stamp ?? undefined);
        const pulled = await loadBoardIfChanged(target, knownRev, opts.signal, knownStamp);
        if (opts.signal?.aborted) return;
        if (!session.current.valid(lease)) return;
        if (pulled.unchanged) return;
        const board = pulled.board;
        if (!board) {
          detachDeletedBoard(target);
          return;
        }
        const stamp = typeof pulled.stamp === "string" && pulled.stamp ? pulled.stamp : null;
        const state = session.current.state;
        // A whole board at the revision already on the canvas is normally the
        // echo of a backend that ignores `knownRev` — drop it, or every save
        // signal would repaint the canvas. It is only known to be a *different
        // file* when the backend answers the stamp this window named with another
        // one (1.5.5): the file under this revision was replaced.
        let sameRevChange = false;
        if (!opts.force && board.rev === state.rev) {
          const held = state.stamp;
          if (!stamp || !held || stamp === held) return;
          // Same bytes, new file identity (this window's own save, or a backend
          // that just started): refresh the stamp without repainting. Anything
          // else is a real change at an unchanged revision and goes on to the
          // conflict gate below, where an unsaved draft is never overwritten.
          if (session.current.sameAsBaseline(board)) {
            session.current.refreshStamp(stamp);
            return;
          }
          sameRevChange = true;
        }
        // Text composition and pointer drags can precede onChange. Discard this
        // response and re-read after editing so an old scene cannot land later.
        if (!preview && reason !== "initial" && lease.boardId === target && remoteGate.current.defer(
          () => loadedBoardId.current === target && session.current.valid(lease),
          () => session.current.state.saving || editing(apiRef.current?.getAppState?.()),
          () => void pullRemote("deferred"),
        )) return;
        if (session.current.state.saving) return;
        const decision = session.current.remote(board, lease, { sameRev: sameRevChange });
        if (decision === "stale" || decision === "unchanged") return;
        if (decision === "conflict") {
          clearTimeout(saveTimer.current);
          setConflictDraft(session.current.state.draft);
          return;
        }
        const previousDraft = session.current.state.draft;
        session.current.adopt(board, stamp);
        // Read once per board that lands, and only here: these two are the only
        // moments a board becomes the one on the canvas.
        currentTitleRef.current = board.title || target;
        applyRemoteScene(board.scene, { refreshStickyNotes: reason !== "initial" });
        // On the first paint nothing has been drawn yet, so the stacks are empty
        // and the owner only has to be recorded. A later pull is the same board
        // again — `applyBoardHistory` keeps the user's own undo steps there.
        const history = syncHistoryOwner(target, previousDraft);
        // A failed history clear closes the editable canvas: a late pull that
        // lands after the block must not flip readyToEdit back on.
        readyToEdit.current = history !== "blocked" && !historyBlockedRef.current;
        setLoadingScene(false);
        setLoadError(null);
        setDeletedTarget(null);
        if (reason === "initial") void taskKickRef.current?.({ source: "board-loaded" });
        setCount(board.scene.elements.length);
        // Frame the board only when it is *arriving*: first open, or the user
        // switched to it. A `pulse`/agent repaint falls through untouched, so the
        // viewport stays where the reader left it.
        if (reason === "initial") {
          fitSceneToContent(board.scene.elements);
          if (!preview) void offerRecovery(target);
        }
        // The initial load is not an update, and saying it was is the one thing
        // this line must never do: it fires on *every* card open, so a banner
        // that lies there teaches the user to ignore the one time it is true.
        // The revision it used to print now lives on the row in the panel, where
        // it can be compared against the other boards instead of being read once
        // and forgotten.
        if (reason !== "initial") setRemoteRev({ rev: board.rev, by: board.updatedBy });
        track("board:synced", { rev: board.rev, by: board.updatedBy, reason: reason || "updated" });
      } catch (err) {
        if (opts.signal?.aborted) return;
        console.warn("[excalidraw] remote pull failed:", err);
        const message = describeLoadError(err);
        // Initial load has no adopted board yet: keep the canvas non-editable and
        // show the real reason (ambiguous id / malformed file / missing route)
        // instead of leaving a blank canvas plus "sync failed". Never turn a
        // failed read into an editable empty scene: session.boardId stays null
        // and readyToEdit stays false until a read actually succeeds.
        const blocking = reason === "initial" || session.current.state.boardId === null;
        if (blocking) {
          if (session.current.state.boardId === null && !preview) readyToEdit.current = false;
          setLoadError({ boardId: target, message });
        } else if (!preview) {
          setNotice({ label: "同步", value: "读取失败", delta: message.slice(0, 90), tone: "danger" });
        }
        if (!preview) track("board:load-failed", { boardId: target, reason: reason || "updated", error: message.slice(0, 200) });
      }
    },
    [applyRemoteScene, fitSceneToContent, offerRecovery, detachDeletedBoard, preview, syncHistoryOwner],
  );

  /**
   * The manual Sync button is gone; this is what took over its job.
   *
   * It had exactly two jobs the automatic paths did not cover, and both are
   * "this page is showing something that is no longer what is on disk":
   *
   *   - a *second* whiteboard window saved. Board content lives in files now,
   *     and the signal was only sent for the agent's writes, precisely so a page
   *     would not repaint itself mid-stroke (开发记录 D7). That left two open
   *     windows silently diverging. The backend now signals every write, and
   *     this page is immune to its own signal because `pullRemote` returns early
   *     when the revision has not moved.
   *   - the card was hidden or restored from a snapshot — switched to another
   *     tab, or a window that had been sitting in the background long enough for
   *     the board to change underneath it.
   *
   * Both are "come back to this page" moments, which is when this runs. A button
   * asked the user to know that something had changed and to go looking for it;
   * this notices the return instead. The guard on the API matters: pulling before
   * Excalidraw has mounted would paint into nothing.
   */
  useEffect(() => {
    let timer = 0;
    const onReturn = () => {
      if (document.visibilityState === "hidden") return;
      if (!apiRef.current) return;
      clearTimeout(timer);
      // Focus and visibility can both fire for one tab switch.
      timer = setTimeout(() => pullRemote("returned"), 150);
    };
    document.addEventListener("visibilitychange", onReturn);
    window.addEventListener("focus", onReturn);
    return () => {
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", onReturn);
      window.removeEventListener("focus", onReturn);
    };
  }, [preview, pullRemote]);

  /**
   * Try a failed save again, a few times, then stop and say so.
   *
   * The draft is still sitting on the canvas and Excalidraw will not fire
   * another `onChange` until the user draws again, so without this a transient
   * failure costs those strokes permanently — and silently, since the only
   * status line that mentioned it stopped being drawn anywhere when the dock went
   * away (and its state was removed outright in 1.4.3 · WB-106).
   */
  const scheduleRetry = useCallback(() => {
    clearTimeout(retryTimer.current);
    if (retryCount.current >= 3) {
      setNotice({
        label: "自动保存",
        value: "没存上",
        delta: "内容还在画布上，但你得再落一笔才会重试",
        tone: "danger",
      });
      return;
    }
    retryCount.current += 1;
    retryTimer.current = setTimeout(() => {
      void flushRef.current?.();
    }, 2500);
  }, []);

  const flush = useCallback(async () => {
    // Fail closed: once the editor history could not be isolated, nothing on
    // this canvas may be written to any board file.
    if (historyBlockedRef.current) return { ok: false, kind: "blocked" };
    setSaveState("saving");
    const savingBoard = loadedBoardId.current;
    const result = await session.current.flush();
    // A stale completion must not change the replacement board's save status.
    if (savingBoard !== loadedBoardId.current) return result;
    if (result.error?.status === 404) {
      detachDeletedBoard(savingBoard);
      return result;
    }
    if (result.ok) {
      retryCount.current = 0;
      setSaveFailure(null);
      setSaveState(session.current.dirty() ? "pending" : "saved");
      if (!session.current.dirty()) void draftStore.current.remove(savingBoard, draftOwner.current).catch(() => {});
    } else if (result.kind === "conflict") {
      setSaveState("conflict");
      setConflictDraft(session.current.state.draft);
    } else {
      const failure = classifySaveFailure(result.error);
      setSaveFailure({ ...failure, boardId: savingBoard });
      setSaveState("failed");
      setNotice({
        label: "自动保存",
        value: "保存失败",
        delta: `${failure.message}，修改尚未保存，内容仍在画布上`,
        tone: "danger",
      });
      if (failure.retryable) scheduleRetry();
      else clearTimeout(retryTimer.current);
    }
    return result;
  }, [scheduleRetry, detachDeletedBoard]);

  flushRef.current = flush;

  useEffect(() => {
    if (preview) return;
    const beforeLeave = (event) => {
      if (!session.current.dirty()) return;
      event.preventDefault();
      event.returnValue = "";
    };
    const checkpoint = () => {
      const draft = session.current.state.draft;
      if (draft) void draftStore.current.put(draft, draftOwner.current).catch(() => {});
    };
    window.addEventListener("beforeunload", beforeLeave);
    window.addEventListener("pagehide", checkpoint);
    return () => {
      checkpoint();
      window.removeEventListener("beforeunload", beforeLeave);
      window.removeEventListener("pagehide", checkpoint);
    };
  }, [preview]);

  /** Conflict resolution: take the other writer's version. */
  const takeRemote = useCallback(async () => {
    if (resolvingConflict.current) return;
    clearTimeout(saveTimer.current);
    clearTimeout(retryTimer.current);
    const lease = session.current.lease();
    // What the click was made against. The read below is a round trip the user
    // keeps drawing during, and a draft captured since is newer than the conflict
    // being resolved: adopting the remote scene then would repaint over those
    // strokes and delete the stored copy that was their only backup. Checked on
    // return, before adopt / apply / remove.
    const draft = session.current.state.draft;
    try {
      const board = await loadBoard(loadedBoardId.current, undefined, { stamp: true });
      if (!board || resolvingConflict.current || !canTakeRemote(session.current.state, lease, draft)) return;
      session.current.adopt(board, stampOfBoard(board));
      applyRemoteScene(board.scene, { refreshStickyNotes: true });
      setConflictDraft(null);
      setSaveFailure(null);
      setSaveState("saved");
      void draftStore.current.remove(board.id, draftOwner.current).catch(() => {});
    } catch (err) {
      setNotice({ label: "同步", value: "读取失败", delta: "修改尚未保存，内容仍在画布上", tone: "danger" });
    }
  }, [applyRemoteScene]);

  /** Conflict resolution: keep ours and overwrite, deliberately. */
  const takeLocal = useCallback(async () => {
    // Fail closed: a forced overwrite is still a save and must not bypass the
    // history-isolation block.
    if (historyBlockedRef.current) return;
    if (session.current.state.saving || resolvingConflict.current) return;
    const draft = session.current.state.draft ?? conflictDraft;
    if (!draft) return;
    // The canvas has moved to another board since this conflict was raised, so
    // there is nowhere safe to put these strokes: not here (they belong to the
    // other board) and not there (the other writer's version is now current).
    // Say so instead of dropping them in silence.
    if (draft.boardId && draft.boardId !== loadedBoardId.current) {
      setNotice({ label: "冲突", value: "草稿已失效", delta: "已切到别的画板，这份草稿没有写回", tone: "warning" });
      track("board:conflict-abandoned", { boardId: draft.boardId, current: loadedBoardId.current });
      return;
    }
    const lease = session.current.lease();
    const scene = { elements: draft.elements, appState: draft.appState, files: draft.files };
    resolvingConflict.current = true;
    try {
      // No pre-read here: the CAS save refuses a missing board itself (404
      // `{ missing: true }`) and never recreates it, so the write is the check.
      // The draft is the editor's whole files pool, and the save says so: a
      // referenced image it no longer holds must not be refilled from disk.
      const { rev } = await saveBoardScene(scene, draft.boardId, "user", null, { resources: COMPLETE_RESOURCES });
      // A response that arrives after the user switched boards belongs to the
      // board that is no longer on the canvas: leave the new board's revision,
      // generation and status untouched.
      if (!session.current.valid(lease)) return;
      if (!session.current.finishSave(draft, rev)) return;
      if (session.current.state.draft) {
        saveTimer.current = setTimeout(() => flushRef.current?.(), SAVE_DEBOUNCE_MS);
      }
      setConflictDraft(null);
      setSaveFailure(null);
      setSaveState(session.current.dirty() ? "pending" : "saved");
      if (!session.current.dirty()) void draftStore.current.remove(draft.boardId, draftOwner.current).catch(() => {});
      retryCount.current = 0;
      track("board:conflict-forced", { rev, elements: scene.elements.length });
    } catch (err) {
      // Same rule for failures: a late error must not paint a notice onto a board
      // the user has already switched to.
      if (!session.current.valid(lease)) return;
      if (err?.status === 404) {
        // The board was deleted in another window or by the agent. Keep the
        // draft and say so; the server refused the write, nothing was created.
        setNotice({
          label: "保存",
          value: "画板已被删除",
          delta: "内容还在画布上，没有写回",
          tone: "danger",
        });
        track("board:conflict-vanished", { boardId: draft.boardId });
        return;
      }
      const failure = classifySaveFailure(err);
      setNotice({
        label: "保存",
        value: "保存失败",
        delta: `${failure.message}，修改尚未保存，内容仍在画布上`,
        tone: "danger",
      });
      console.warn("[excalidraw] forced save failed:", { status: failure.status, code: failure.code });
    } finally {
      resolvingConflict.current = false;
    }
  }, [conflictDraft]);

  const onChange = useCallback(
    (elements, appState, files) => {
      setCount(elements.length);
      // initializeScene is async and can settle after the first theme effect.
      // Recheck its final state on the next turn, after React has committed it.
      if (!preview && !appState?.isLoading) {
        const bg = appState?.viewBackgroundColor;
        const defaultBg = !bg || bg === DEFAULT_CANVAS_BACKGROUND || bg === LEGACY_DARK_BACKGROUND;
        if (appState?.theme !== theme || (defaultBg && bg !== DEFAULT_CANVAS_BACKGROUND)) {
          clearTimeout(themeCheckTimer.current);
          themeCheckTimer.current = setTimeout(() => reconcileTheme(), 0);
        }
      }
      if (preview) return; // a read-only preview never writes
      // Fail closed after a history-clear failure: no capture, no draft from
      // this canvas, no save.
      if (historyBlockedRef.current) return;
      if (applyingScene.current || !readyToEdit.current || appState?.isLoading) return;
      // Tag the draft with the board it came from, so a switch between capture
      // and flush can never reassign it. See `loadedBoardId`.
      if (!loadedBoardId.current) return; // canvas has no owner yet: not saveable
      if (!session.current.capture(elements, appState, files)) return;
      setSaveState("pending");
      void draftStore.current.put(session.current.state.draft, draftOwner.current).catch((err) => {
        setNotice({ label: "草稿", value: "本地备份失败", delta: String(err?.message || err).slice(0, 80), tone: "danger" });
      });
      if (session.current.state.conflict) {
        setConflictDraft(session.current.state.draft);
        return;
      }
      // A new stroke re-arms the retry budget: whatever was pending is being
      // superseded by something that definitely has a save attempt in front of
      // it now.
      retryCount.current = 0;
      clearTimeout(saveTimer.current);
      saveTimer.current = setTimeout(flush, SAVE_DEBOUNCE_MS);
    },
    [flush, preview, reconcileTheme, theme],
  );

  /**
   * Load a specific board and paint it.
   *
   * Declared *before* the effects that reference it. `const` is not hoisted, and
   * a dependency array is evaluated during render — so an effect at the top of
   * the component listing a callback declared further down throws a temporal-dead
   * -zone ReferenceError mid-render. React then unmounts the whole tree and the
   * card is a blank white page. It is valid syntax, so the build says nothing.
   *
   * Takes the id as an argument rather than reading `activeId`, so a caller that
   * captured an earlier value still switches to the board it asked for.
   */
  const applyBoard = useCallback(
    async (next) => {
      // A failed switch must not invalidate a forced save that is still in flight.
      if (!next || resolvingConflict.current) return false;
      // Blocked after a failed history clear: switching boards is not a way
      // around the closed canvas; the reload entry is.
      if (historyBlockedRef.current) {
        setNotice({ label: "切换", value: "已暂停编辑", delta: "无法隔离撤销历史，请先重新加载", tone: "warning" });
        return false;
      }
      const token = ++loadToken.current;
      session.current.invalidate();
      // Persist whatever the board being left has pending before walking away.
      // Safe because `flush` checks ownership: the draft is tagged with the board
      // that is still on the canvas, so it goes to its own file.
      let saved;
      do {
        saved = await flush();
        if (!saved.ok || token !== loadToken.current) return false;
      } while (session.current.dirty());
      readyToEdit.current = false;
      setLoadingScene(true);
      let historyStatus = "same";
      try {
        const board = await loadBoard(next, undefined, { stamp: true });
        // A newer switch started while this one was loading: abandon this result
        // rather than painting a board the user already left.
        if (token !== loadToken.current) {
          track("board:switch-superseded", { boardId: next });
          return;
        }
        if (!board) {
          // Ownership is NOT claimed here. A failed load leaves the previous
          // board on the canvas, and claiming the new id would let the next
          // autosave write that content into a board the user never opened.
          // 目标画板不存在也要说一声：这块分支没有任何其他提示（同文件的 catch 分支有）。
          setNotice({ label: "切换画板", value: "画板不存在", delta: "目标画板可能已被删除", tone: "warning" });
          return;
        }
        clearTimeout(saveTimer.current);
        clearTimeout(retryTimer.current);
        // A different board is a different save history; inheriting the other
        // one's retry count would silence this board's retries for no reason.
        retryCount.current = 0;
        const previousDraft = session.current.state.draft;
        session.current.adopt(board, stampOfBoard(board));
        setConflictDraft(null);
        setRecoverableDraft(null);
        setSaveFailure(null);
        setSaveState("saved");
        setLoadError(null);
        // Claim the canvas only now that there is a scene to put on it.
        loadedBoardId.current = next;
        currentTitleRef.current = board.title || next;
        setActiveId(next);
        applyRemoteScene(board.scene);
        // The editor is reused across boards, so the stacks still hold the
        // previous board's deltas — including a pasted image and its file
        // bytes. Drop them now that a different board owns the canvas, before
        // the user can press Ctrl+Z (1.5.1). If that fails the canvas is closed
        // (1.5.2): the scene stays visible read-only with the reload banner.
        historyStatus = syncHistoryOwner(next, previousDraft);
        if (historyStatus === "blocked") return false;
        setCount(board.scene.elements.length);
        // A switch is a new board, so it gets framed; see `fitSceneToContent` for
        // why this is not done on every repaint.
        fitSceneToContent(board.scene.elements);
        track("board:switched", { boardId: next, rev: board.rev });
        // Update the claim heldBoardId right away so the backend can prefer this
        // main canvas for the new board.
        void taskKickRef.current?.({ source: "board-switch" });
        void offerRecovery(next);
        return true;
      } catch (err) {
        if (token !== loadToken.current) return;
        const message = describeLoadError(err);
        setLoadError({ boardId: next, message });
        if (!preview) setNotice({ label: "读取画板", value: "失败", delta: message.slice(0, 90), tone: "danger" });
        if (!preview) track("board:load-failed", { boardId: next, error: message.slice(0, 200) });
        console.warn("[excalidraw] switch failed:", err);
      } finally {
        if (token === loadToken.current) {
          // Only a board this session actually adopted may be editable. A failed
          // load must not flip readyToEdit on: that was how an empty scene could
          // look saveable, and it also lost the "still loading" guard after a
          // failed switch before any board had been adopted.
          const hasAdoptedBoard = session.current.state.boardId !== null
            && loadedBoardId.current === session.current.state.boardId;
          readyToEdit.current = hasAdoptedBoard;
          // 1.5.2 fail-closed: a failed history clear keeps the canvas read-only.
          if (historyStatus === "blocked" || historyBlockedRef.current) readyToEdit.current = false;
          setLoadingScene(Boolean(loadedBoardId.current) && !hasAdoptedBoard);
        }
      }
    },
    [applyRemoteScene, fitSceneToContent, flush, offerRecovery, syncHistoryOwner],
  );

  const activeIdRef = useRef(activeId);
  activeIdRef.current = activeId;

  /**
   * Hand the keyboard back to the canvas.
   *
   * A dialog owns the focus while it is open and, on close, its input is
   * unmounted — so focus falls to `<body>`, where Excalidraw sees no key events
   * at all. The next thing a user does after "new board" is draw, and without
   * this the first stroke has to be preceded by a click on empty canvas.
   *
   * There is no API for it: `ExcalidrawImperativeAPI` in 0.18.0-6917251 exposes
   * `updateScene` / `setActiveTool` / `setViewport` and no `focus`, while the
   * App class has `focusContainer()` but does not publish it. The container is
   * the element that method focuses — `.excalidraw.excalidraw-container` with
   * `tabIndex: 0`, verified in the shipped bundle, not inferred from a class
   * name. Every call is optional-chained, so a rename upstream degrades to
   * "no focus" rather than a thrown TypeError.
   */
  const focusCanvas = useCallback(() => {
    const canvas = document.querySelector(".excalidraw.excalidraw-container");
    if (canvas && typeof canvas.focus === "function") canvas.focus();
  }, []);

  /** Switch boards from the panel: remember the choice, then paint it. */
  const switchTo = useCallback(
    async (next) => {
      if (!next || (next === loadedBoardId.current && readyToEdit.current)) return;
      if (await applyBoard(next)) {
        // 切板成功后把键盘焦点交还画布（1.4.3 · WB-106）：见 `focusCanvas` 的注释，
        // 用户下一步就是在新画板上落笔，不该先点一下空白画布才认键。
        focusCanvas();
        await switchBoard(next);
      }
    },
    [applyBoard, focusCanvas],
  );

  switchToRef.current = switchTo;

  /** Retry the last failed board read without discarding the current selection. */
  const retryLoad = useCallback(async () => {
    const target = loadError?.boardId || loadedBoardId.current || activeId;
    if (!target) return;
    setLoadError(null);
    if (preview) {
      await pullRemote("initial", { force: true });
      return;
    }
    if (session.current.state.boardId === target) {
      await pullRemote("retry", { force: true });
      return;
    }
    await applyBoard(target);
  }, [loadError, loadedBoardId, activeId, preview, pullRemote, applyBoard]);

  useEffect(() => {
    connectHost();
    return onHostReady(setHost);
  }, []);

  /**
   * Follow the host's theme for as long as the card is open.
   *
   * `subscribe` fires immediately with the current value, so this both adopts the
   * theme the card opened under and picks up every change after it. Without the
   * immediate call the first change would arrive with nothing to compare against
   * and the canvas would sit in the old theme until the user toggled twice.
   */
  useEffect(() => {
    // 跟随宿主主题（1.4.3 · WB-114）：设属性、注入样式表、同一个 cssUrl 不重复 fetch、
    // 以及退订，全部归 hostTheme.js 的共享实现；这里只把快照翻成本卡的明暗。
    // 预览卡也走这条路：预览要跟宿主主题，但不写盘（onChange 里还有写盘守卫）。
    const measure = (snapshot) => setTheme(resolveAppearance(snapshot, document));
    const off = followHostTheme(hana.theme, { onSnapshot: measure });
    // One more pass on the next frame. The host's stylesheet is injected
    // asynchronously (`fetch`, then a `<style>` append to `<head>`), so at
    // subscribe time the sheet for the new theme may not be in the document
    // yet, and the measurement answers with the old theme's colours.
    // 只重量一次，不重新注入：注入与去重都已在共享实现里。
    const raf = requestAnimationFrame(() => measure(hana.theme?.getSnapshot?.()));
    return () => {
      cancelAnimationFrame(raf);
      off();
    };
  }, []);

  // A remembered choice wins over the default, so reopening the card lands on
  // the scene the user was last looking at. A preview card overrides both: it
  // belongs to the board that was shared.
  //
  // `initialData` already resolved and painted this board, so repaint only when
  // the answer differs — otherwise every open would repaint a scene that is
  // already on the canvas.
  // initialData resolves the remembered board before first paint; no second
  // competing active-board load is needed here.

  useEffect(() => {
    if (!api || initializationStarted.current) return;
    initializationStarted.current = true;
    initialData
      .then((scene) => {
        setCount(scene?.elements?.length ?? 0);
        const painted = loadedBoardId.current;
        if (!painted) {
          return;
        }
        // Paint from a read taken *now*, rather than adopting the revision from
        // one read while the canvas still holds another's scene.
        //
        // That mismatch is exactly how an empty canvas legally overwrote 36 real
        // elements: `initialData` resolved before the store had the scene, the
        // canvas stayed empty, a later read handed over a valid current revision,
        // and the next autosave was accepted. Content and revision now come from
        // the same read; if the board is missing, `session.rev` stays 0 and a save is
        // refused as a conflict instead of silently erasing anything.
        // A preview card is a board arriving too, and it has no autosave and no
        // switch: it paints once. It used to inherit the stored viewport, so
        // dropping that would park a shared diagram at its top-left corner. Fit it
        // here instead — same rule, same helper.
        if (preview) return pullRemote("initial", { force: true });
        return pullRemote("initial", { force: true }).then(async () => {
          // Publish only the board whose scene was successfully adopted. The
          // sidebar uses this record to route active deletion through flush.
          const adopted = session.current.state.boardId;
          if (adopted && adopted === loadedBoardId.current) await switchBoard(adopted);
        }).finally(() => {
          // A failed history clear closes the canvas: a late initial load must
          // not re-open editing after the block (1.5.2).
          readyToEdit.current = session.current.state.boardId !== null && !historyBlockedRef.current;
          setLoadingScene(Boolean(loadedBoardId.current) && !readyToEdit.current);
        });
      })
      // 初始化失败不得再说成已保存（1.4.3 · WB-106）：这一支以前写的是 "saved"。
      // 这条链几乎不会抛错（`loadBoardScene` 自吞异常、`pullRemote` 自己 catch），
      // 所以保留 warn 便于定位，同时给用户一句实话。
      .catch((err) => {
        console.warn("[excalidraw] initial board load failed:", err);
        setNotice({ label: "读取画板", value: "初始化失败", delta: String(err?.message || err).slice(0, 90), tone: "danger" });
      });
  }, [api, initialData, pullRemote, preview, fitSceneToContent]);

  // Someone else wrote a board — the agent through its tool, or another
  // window. The scene lives in a file now, so the signal is the `boardpulse` key
  // the backend writes after an agent write; a page pulls and repaints only if
  // its own board's revision actually moved.
  useEffect(() => {
    if (!host) return;
    return subscribeBoardPulse((pulse) => {
      // A deletion is a different event from an edit, and it needs different
      // handling: there is nothing to pull, so the generic path would find no
      // board, return quietly, and leave the user drawing on a canvas whose
      // file no longer exists — the next stroke would then write it back.
      if (pulse?.deleted && pulse.boardId === loadedBoardId.current) {
        detachDeletedBoard(pulse.boardId);
        return;
      }
      // A pulse for a board this page is not showing says nothing about what is on
      // the canvas. Pulling anyway made every open card re-read its own board — a
      // full read and parse on the backend — for an answer it already had. `pulse`
      // is null when the signal read failed, and that fallback must still pull.
      if (pulse?.boardId && pulse.boardId !== loadedBoardId.current) return;
      // A concurrent patch may land after the save commits but before its
      // response arrives. Let pullRemote recheck the revision after the save.
      // Skip our own write without pulling. The signal carries the revision it
      // belongs to, so the comparison costs one small storage read — while
      // `pullRemote` would fetch the entire scene only to discover the revision
      // has not moved and return. That trade is worth it on every autosave, which
      // is to say: constantly.
      if (pulse && pulse.boardId === loadedBoardId.current && pulse.rev === session.current.state.rev) {
        return;
      }
      pullRemote("pulse");
    });
  }, [host, pullRemote, detachDeletedBoard]);

  /**
   * Timer cleanup, registered unconditionally.
   *
   * The effect that also owns these returns early when the host handshake has
   * not completed, so on a page that never completes it — a plain dev server, an
   * exported card — the cleanup is never installed and a save scheduled just
   * before unmount still fires at a component that is gone. Timers outlive the
   * thing that scheduled them, so the registration cannot depend on a runtime
   * condition.
   */
  useEffect(() => {
    return () => {
      remoteGate.current.clear();
      clearTimeout(saveTimer.current);
      clearTimeout(themeCheckTimer.current);
      clearTimeout(retryTimer.current);
    };
  }, []);

  /**
   * File operations live in the panel now.
   *
   * They used to live here, behind a dialog, because the panel vocabulary has no
   * text field and a rename with nowhere to type a name is not a rename. The
   * panel is its own document as of 0.12.0 (`functionPanel.route`), so it has a
   * text field, and the three file operations moved there with it — the panel
   * already holds the list, so it can name a board the canvas is not showing
   * without the card ever loading it. What stayed here is what genuinely needs
   * the Excalidraw instance: switching boards, and exporting.
   */
  const handleCommand = useCallback(
    async (command) => {
      const kind = command?.kind;
      // Blocked after a failed history clear: the canvas is closed, so panel
      // commands that would save, delete or switch must not bypass it.
      if (historyBlockedRef.current) {
        if (kind === "export") await handleExport(command.format);
        else if (!preview) setNotice({ label: "操作", value: "已暂停编辑", delta: "无法隔离撤销历史，请先重新加载", tone: "warning" });
        return;
      }
      if (kind === "delete") {
        const id = command.boardId;
        if (id !== loadedBoardId.current) return;
        readyToEdit.current = false;
        setLoadingScene(true);
        try {
          let result;
          do { result = await flush(); if (!result.ok) return; } while (session.current.dirty());
          deletionNeighbour.current = command.nextBoardId ?? null;
          await deleteBoard(id);
          detachDeletedBoard(id);
        } catch (error) {
          setNotice({ label: "删除", value: "未完成", delta: String(error.message), tone: "danger" });
        } finally {
          if (loadedBoardId.current === id) {
            readyToEdit.current = !historyBlockedRef.current;
            setLoadingScene(false);
          }
        }
        return;
      }
      if (kind === "switch") {
        const id = command.boardId;
        if (typeof id !== "string" || !id) return;
        // Same as a row click, including handing the canvas the keyboard back:
        // the user is about to draw on whatever this just swapped in.
        await switchTo(id);
        // 面板是一个独立文档，点完行之后键盘焦点留在面板里，不会自己回到画布；
        // `switchTo` 的成功路径已经调过一次，这里再调是为了覆盖「点了当前这块板」：
        // 那时 `switchTo` 提前返回，不会聚焦。`focusCanvas` 是幂等的。
        focusCanvas();
        return;
      }
      if (kind === "export") {
        if (command.format !== "png" && command.format !== "svg") return;
        await handleExport(command.format);
      }
    },
    [switchTo, handleExport, flush, detachDeletedBoard, focusCanvas, preview],
  );

  /**
   * Take commands from the panel.
   *
   * `sinceAt` is the moment this effect is set up, not zero. The panel writes a
   * command and the card may mount a second later — or the panel may remount
   * while the card stays put — and replaying the last one would re-run the
   * export the user just watched finish. A command is a thing that happened, not
   * a thing that is true, so it is read once and then left behind.
   */
  useEffect(() => {
    if (preview) return;
    return subscribeBoardCommand(handleCommand, Date.now());
  }, [preview, handleCommand]);

  /**
   * Answer "what does this board look like?" from the canvas on screen.
   *
   * Used when the requested board *is* the one loaded here, which is the only case
   * where this page has an advantage: the canvas includes strokes the user has made
   * since the last save. Anything else comes from disk (below), because guessing from
   * a canvas that shows a different board would attach the wrong picture to the name.
   */
  const resolveLiveScene = useCallback(
    (want, signal) => {
      const held = loadedBoardId.current;
      if (want && want !== held) return loadBoard(want, signal).then((board) => board
        ? { ok: true, boardId: want, ...board.scene, source: "disk" }
        : { ok: false, reason: "missing", error: `画板「${want}」不存在` });
      const { elements, appState, files } = snapshotCanvas();
      return { ok: true, boardId: held, elements, appState, files, source: "live" };
    },
    [snapshotCanvas],
  );

  /**
   * Wait (bounded) for a render task to be safe on this page.
   *
   * A cold main page showing this task's board waits a few seconds for the API
   * and the adopt to finish so the render uses the live canvas. A page showing
   * another board does not wait for it and never paints it: that render comes
   * from disk. Timeout on the same board is an explicit readable error.
   */
  const waitUntilTaskReady = useCallback(async (task, signal) => {
    const taskBoardId = typeof task?.boardId === "string" && task.boardId ? task.boardId : null;
    if (taskBoardId) {
      await waitForTaskBoardReady({
        signal,
        taskBoardId,
        getHeldBoardId: () => loadedBoardId.current,
        isApiReady: () => Boolean(apiRef.current),
        isEditable: () => readyToEdit.current,
        timeoutMs: 6000,
        pollMs: 50,
      });
    } else {
      await waitUntilRenderable();
    }
    await waitForExportFonts();
  }, [waitUntilRenderable, waitForExportFonts]);

  /**
   * Task executor for the main board page (1.4.1).
   *
   * The old public storage-slot listeners are retired at runtime: one executor
   * claims from the backend queue (`POST /tasks/claim`), runs render/Mermaid via
   * the existing pure runners, and reports through `/tasks/finish`. A preview
   * page owns its own executor (installed by `preview.jsx` before board choice),
   * so this one is only for the editable board.
   *
   * Callbacks are read through `taskRuntimeRef` so the effect installs exactly
   * once per mount; re-installing on every render would create duplicate claim
   * loops. Nothing here switches the active board, even for a task naming a
   * different board: render reads it from disk, Mermaid converts from disk and
   * lets the backend CAS/refresh it.
   */
  const taskRuntimeRef = useRef(null);
  taskRuntimeRef.current = {
    resolveScene: resolveLiveScene,
    exportPng: renderToDataUrl,
    waitUntilRenderable,
    waitUntilTaskReady,
    waitForFonts: waitForExportFonts,
    refreshSameBoard: signal => pullRemote("task", { force: true, signal }),
  };

  useEffect(() => {
    if (preview) return;
    let disposed = false;
    let disposeExecutor = null;
    void waitForCardInstanceId(hana.surface, 1500).then((instanceId) => {
      if (disposed) return;
      disposeExecutor = installTaskExecutor({
        role: "main",
        apiFetch: (path, init) => hana.api.fetch(path, init),
        getCardInstanceId: () => cardInstanceIdFromContext(hana.surface?.getContext?.()) || instanceId,
        getHeldBoardId: () => loadedBoardId.current,
        subscribeWake: (cb) => subscribeTaskWake(hana, cb),
        resolveScene: (want, signal) => taskRuntimeRef.current.resolveScene(want, signal),
        exportPng: (elements, appState, scale, files) =>
          taskRuntimeRef.current.exportPng(elements, appState, scale, files),
        deliver: ({ boardId, format, dataUrl }, signal) => uploadExport(boardId, { format, dataUrl }, signal),
        waitUntilReady: (task, signal) => taskRuntimeRef.current.waitUntilTaskReady(task, signal),
        converters: { parse: parseMermaidToExcalidraw, toElements: convertToExcalidrawElements },
        loadBoard,
        // Protect unsaved strokes on the board currently on this canvas: a
        // Mermaid conversion is applied by the backend at the task's baseRev,
        // so a dirty same board must refuse rather than race the user's draft.
        guardMermaid: async (task) => {
          if (task?.boardId && task.boardId === loadedBoardId.current
              && (session.current.dirty() || session.current.state.saving)) {
            return {
              ok: false,
              reason: "unsaved-edits",
              error: "画布有未保存的修改，请先保存，再重新发起或回读",
            };
          }
          return { ok: true };
        },
        onFinished: ({ task, outcome, signal }) => {
          // Backend does the CAS and signals refresh; for a same-board Mermaid
          // task we also pull once here, still without switching boards.
          if (outcome.ok && task?.type === "mermaid" && task.boardId === loadedBoardId.current
              && !session.current.dirty() && !session.current.state.saving) {
            return taskRuntimeRef.current.refreshSameBoard(signal);
          }
        },
        track,
        log: console,
      });
      taskKickRef.current = disposeExecutor.kick;
    }).catch((err) => {
      console.warn("[excalidraw] task executor could not start:", err);
    });
    const stop = (event) => {
      if (event?.persisted) return;
      disposed = true;
      if (taskKickRef.current === disposeExecutor?.kick) taskKickRef.current = null;
      disposeExecutor?.();
    };
    window.addEventListener("pagehide", stop);
    return () => {
      window.removeEventListener("pagehide", stop);
      stop();
    };
  }, [preview]);

  /**
   * The remote-update banner takes itself back.
   *
   * The conflict banner deliberately does not: it is asking a question, and a
   * question that vanishes is a question with no answer. This one is only
   * reporting, so a timer is the honest treatment.
   */
  useEffect(() => {
    if (!remoteRev) return;
    const timer = setTimeout(() => setRemoteRev(null), REMOTE_BANNER_MS);
    return () => clearTimeout(timer);
  }, [remoteRev]);

  /**
   * The notice takes itself back.
   *
   * A panel repushed every 4s with the same line in it would read as a permanent
   * status bar; a line that vanishes on its own reads as something that happened.
   * Cleared by effect rather than by a timer inside `setNotice` so a burst of
   * outcomes restarts one window instead of stacking several.
   */
  useEffect(() => {
    if (!notice) return;
    const timer = setTimeout(() => setNotice(null), NOTICE_MS);
    return () => clearTimeout(timer);
  }, [notice]);

  /**
   * Tell the panel about the export.
   *
   * The notice and the "导出中…" state used to be pushed by the card and drawn
   * by the host's `status` primitive. The panel is a separate document now, so
   * the same two facts go out as one storage write — one key, because they
   * change together and a panel reconciling two clocks can briefly disagree
   * with itself about whether an export finished.
   */
  useEffect(() => {
    if (preview) return;
    void publishBoardStatus({ exporting, notice });
  }, [preview, exporting, notice]);

  // The host titlebar floats over the card's top strip, which is where
  // Excalidraw keeps its own library / palette / menu controls. Declare those
  // rectangles so the host yields the space instead of eating the clicks.
  useEffect(() => {
    if (!host) return;
    let frame = 0;
    const remeasure = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => syncInteractiveRegions());
    };
    remeasure();
    const observer = new ResizeObserver(remeasure);
    if (shellRef.current) observer.observe(shellRef.current);
    window.addEventListener("resize", remeasure);
    const timer = setInterval(remeasure, 2000);
    return () => {
      clearInterval(timer);
      observer.disconnect();
      window.removeEventListener("resize", remeasure);
      cancelAnimationFrame(frame);
    };
  }, [host, api]);

  useEffect(() => {
    if (!preview || !api) return;
    // Late enough that fonts have settled and the layout has stopped changing.
    const timer = setTimeout(() => {
      // Its own key: this measurement lands later than the hand-tool one, and a
      // shared key would have had them overwrite each other.
      probePreview({ outcome: "chrome", chrome: measureChrome() }, "ui:chromeProbe");
    }, 1800);
    return () => clearTimeout(timer);
  }, [preview, api]);

  useEffect(() => {
    if (!api) return;
    // One record that tells the agent everything it cannot see from outside:
    // whether the host handshake landed, whether the interactive regions were
    // accepted, and how big the stored scene is.
    const timer = setTimeout(() => {
      track("board:ready", {
        api: true,
        host,
        preview,
        elements: count,
        regionsApplied: regionReport.applied,
        regionsRefused: regionReport.refused,
        regionCount: regionReport.last ? regionReport.last.length : 0,
      });
    }, 800);
    return () => clearTimeout(timer);
  }, [api, host, preview, count]);

  /**
   * Resolve what this card points at, against the scene that is on the canvas.
   *
   * Re-resolved whenever the canvas repaints, because the board can move on
   * after the change this card was created for: a target can be deleted, or
   * the card can be switched to another board entirely, in which case the
   * record describes a board that is not on screen and the strip goes away
   * rather than pointing at the wrong thing.
   */
  useEffect(() => {
    if (!preview || !api || !focusRecord) {
      setFocusState(null);
      return;
    }
    const editor = apiRef.current;
    if (!editor) return;
    if (focusRecord.boardId !== loadedBoardId.current) {
      setFocusState(null);
      return;
    }
    const resolved = resolveFocusTargets(
      editor.getSceneElements?.() ?? [],
      focusRecord,
      session.current.state.rev,
    );
    setFocusState({ ...resolved, summary: describeFocus(resolved, focusRecord) });
  }, [api, preview, focusRecord, sceneEpoch]);

  /**
   * Frame the change and mark it, on this card only.
   *
   * The highlight is `appState.elementsToHighlight`, which the editor paints
   * and never stores: no element is created, no revision moves, nothing enters
   * an undo stack. It clears itself, so a card left open does not keep a stale
   * outline over a board that has moved on.
   */
  const locateChange = useCallback(async () => {
    const editor = apiRef.current;
    if (!editor || !focusState?.ok || !focusRecord || !verifyFocus) return;
    if (!await verifyFocus(focusRecord) || editor !== apiRef.current ||
        focusRecord.boardId !== loadedBoardId.current) return;
    // Viewport range is the direct targets plus their bound labels only. Linked
    // elements are reported as a count; one far-away linked arrow must not
    // shrink the framing of the actual edit (1.5.2).
    const current = resolveFocusTargets(editor.getSceneElements?.() ?? [], focusRecord, session.current.state.rev);
    const live = current.targets;
    if (!current.ok || !live.length) return;
    if (typeof editor.setViewport === "function") {
      // `scale-down` centres the target without zooming past 100%, so pointing
      // at one node never turns into an extreme close-up of a corner.
      editor.setViewport({ target: live, fit: "scale-down", animation: true });
    }
    clearTimeout(focusHighlightTimer.current);
    editor.updateScene({
      appState: { elementsToHighlight: live },
      captureUpdate: CaptureUpdateAction.NEVER,
    });
    focusHighlightTimer.current = setTimeout(() => {
      apiRef.current?.updateScene?.({
        appState: { elementsToHighlight: null },
        captureUpdate: CaptureUpdateAction.NEVER,
      });
    }, 6000);
  }, [focusState, focusRecord, verifyFocus]);

  useEffect(() => () => clearTimeout(focusHighlightTimer.current), []);

  // `data-preview` lets CSS strip Excalidraw's editor chrome in the read-only
  // preview only. A data attribute rather than a class, so it cannot collide with
  // a class Excalidraw sets on this same node.
  return (
    <div
      className="board-shell"
      ref={shellRef}
      data-api-ready={api ? "yes" : "no"}
      data-preview={preview ? "true" : undefined}
      data-theme={theme}
    >
      <Excalidraw
        theme={theme}
        onExcalidrawAPI={onApi}
        onChange={onChange}
        initialData={initialData}
        /* the card page has no outbound network, and embeddable/iframe elements
           are the one element type that loads remote URLs by design */
        validateEmbeddable={[]}
        aiEnabled={false}
        /* Excalidraw ships its own locale bundles; zh-CN is present in the build */
        langCode="zh-CN"
        /* Excalidraw listens on window by default; inside a card iframe the
           canvas is often not the focused element, so keep it explicit */
        handleKeyboardGlobally
        /* An in-chat preview must not accept edits: the user drew nothing here,
           and a card that looks editable but silently discards input is worse
           than one that is visibly read-only. */
        viewModeEnabled={preview || loadingScene || !activeId || Boolean(historyBlocked)}
        /* The preview hides the editor's default UI outright: its toolbar,
           menus, footer and sidebars are editing affordances a read-only card
           should not offer. The canvas still renders and stays navigable. */
        ui={preview ? false : undefined}
        zenModeEnabled={false}
        /* Keeps the zoom readout honest: pinch/scroll zooming by the user arrives
           by the same route as our own button presses. */
        onScrollChange={onScrollChange}
        UIOptions={{
          canvasActions: {
            export: false,
            saveAsImage: false,
            loadScene: false,
            saveToActiveFile: false,
            toggleTheme: false,
          },
        }}
      />
      {preview && focusState && (
        <ChangeFocusBar
          summary={focusState.summary}
          canLocate={focusState.ok}
          note={focusState.ok ? null : "目标已不在画板上"}
          onLocate={locateChange}
          onFit={zoomFit}
        />
      )}
      {!preview && historyBlocked && (
        <div className="board-banner board-banner--warn" role="alert" data-history-blocked={historyBlocked.reason || "cleared-failed"}>
          <span>无法清空撤销历史，已暂停编辑与保存，避免把上一块画板的内容写进当前画板。{historyBlocked.backupFailed ? "本地草稿备份失败，已取消重新加载。请保留页面并重试。" : ""}</span>
          <button type="button" className="board-banner__btn" onClick={() => { void reloadAfterHistoryBlock(); }}>重新加载</button>
        </div>
      )}
      {preview && deletedTarget && (
        <div role="status" style={{ position: "absolute", inset: 0, display: "grid", placeContent: "center", textAlign: "center", background: "var(--color-background, #fff)", zIndex: 5 }}>
          <p>原画板已删除</p>
          <small>这张预览保留原来的画板选择。</small>
        </div>
      )}
      {preview && loadError && !deletedTarget && (
        <div role="alert" style={{ position: "absolute", inset: 0, display: "grid", placeContent: "center", justifyItems: "center", gap: 10, padding: 24, textAlign: "center", background: "var(--color-background, #fff)", zIndex: 6 }}>
          <p>画板读取失败</p>
          <small>{loadError.message}</small>
          <button type="button" onClick={() => void retryLoad()}>重试</button>
        </div>
      )}
      {!preview && loadError && (
        <div role="alert" style={{ position: "absolute", top: 0, left: 0, right: 0, zIndex: 6, display: "flex", gap: 10, alignItems: "center", justifyContent: "center", padding: "8px 12px", background: "var(--bg-card, #fff)", color: "var(--text, #1e293b)", borderBottom: "1px solid var(--border, #e2e8f0)", font: "500 12px/1.5 var(--font-ui, system-ui, sans-serif)" }}>
          <span>读取画板失败：{loadError.message}</span>
          <button type="button" onClick={() => void retryLoad()}>重试</button>
        </div>
      )}
      {!preview && !activeId && !loadingScene && (
        <div style={{ position: "absolute", inset: 0, display: "grid", placeContent: "center", gap: 12, textAlign: "center", background: "var(--color-background, #fff)", zIndex: 5 }}>
          <p>当前没有打开的画板</p>
          <button type="button" onClick={async () => {
            try { const result = await createBoard({ title: "白板（1）" }); await switchTo(result.board.id); }
            catch (error) { setNotice({ label: "新建", value: "失败", delta: error.message, tone: "danger" }); }
          }}>新建白板</button>
          <small>也可以从侧栏选择画板</small>
        </div>
      )}
      {preview && (
        <BoardZoomControls
          api={api}
          zoom={zoom}
          zoomIn={zoomIn}
          zoomOut={zoomOut}
          zoomReset={zoomReset}
          zoomFit={zoomFit}
        />
      )}
      {!preview && saveState === "failed" && !conflictDraft && saveFailure && saveFailure.boardId === activeId && (
        <div className="board-save-status board-save-status--failed" role="alert">
          <span className="board-save-status__dot" aria-hidden="true" />
          <span>{`保存失败：${saveFailure.message}。修改尚未保存，内容仍在画布上`}</span>
          <button type="button" className="board-save-status__retry" onClick={flush}>重试保存</button>
        </div>
      )}
      {!preview && recoverableDraft && (
        <div className="board-banner board-banner--warn" role="alert">
          <span>发现未提交的本地草稿。</span>
          <button type="button" className="board-banner__btn" onClick={async () => {
            const draft = recoverableDraft;
            if (draft.boardId !== loadedBoardId.current) return;
            if (session.current.dirty()) {
              setNotice({ label: "恢复", value: "请先保存当前修改", delta: "原草稿仍保留", tone: "warning" });
              return;
            }
            // Recovery copies the selected snapshot; another window owns its
            // original and may still be editing it. Never delete that record.
            applyRemoteScene(draft);
            // A stored draft carries no fingerprint — it is rebuilt here rather
            // than persisted, because it references every image's data URL. The
            // rebuilt draft is the one to keep everywhere, so that `takeLocal`
            // still sees `state.draft === conflictDraft`.
            const restored = session.current.recoverConflict(draft);
            setConflictDraft(restored);
            setRecoverableDraft(null);
            setSaveState("conflict");
            void draftStore.current.put(restored, draftOwner.current).catch(() => {
              setNotice({ label: "恢复", value: "草稿已恢复到画布", delta: "本地备份失败，原副本仍保留", tone: "warning" });
            });
          }}>恢复草稿</button>
          <button type="button" className="board-banner__btn" onClick={async () => {
            await draftStore.current.removeSnapshot(recoverableDraft);
            setRecoverableDraft(null);
          }}>丢弃草稿</button>
        </div>
      )}
      {!preview && conflictDraft && (
        <div className="board-banner board-banner--warn" role="alert">
          <span>画板在别处被修改过，你这笔还没保存。</span>
          <button type="button" className="board-banner__btn" onClick={takeRemote}>
            用对方的
          </button>
          <button type="button" className="board-banner__btn" onClick={takeLocal}>
            用我的（覆盖）
          </button>
        </div>
      )}
      {!preview && remoteRev && !conflictDraft && (
        <div className="board-banner" role="status">
          {remoteRev.by === "agent" ? "Agent 刚改了这块画板" : "这块画板刚在别处更新"}
        </div>
      )}
    </div>
  );
}

/**
 * Measure whether the editor chrome is actually hidden.
 *
 * `describe_dom` cannot answer this. It is a structural outline, and its filtering
 * looks at each element's own `display` — so the descendants of a `display: none`
 * container are still listed, and a hidden toolbar reads as present. Two readings
 * of the same DOM contradicted each other because of exactly that.
 *
 * So the page measures itself. For each container: does it exist, what is its
 * computed `display`, and does it produce boxes (`offsetParent`/rect). Reported
 * through storage, where it can be read off disk.
 */
function measureChrome() {
  const selectors = [
    ".exc-regions",
    ".App-toolbar-container",
    ".App-bottom-bar",
    ".exc-region-top-left-content",
    ".exc-region-top-right-content",
    ".sidebar-trigger",
  ];
  const out = {};
  for (const sel of selectors) {
    const el = document.querySelector(`.board-shell ${sel}`);
    if (!el) {
      out[sel] = "absent";
      continue;
    }
    const display = getComputedStyle(el).display;
    const rect = el.getBoundingClientRect();
    // `display: none` is the rule we set; a zero-area box is the corroborating
    // signal, since it means the element takes no space even if display differs.
    out[sel] = display === "none" || rect.width === 0 || rect.height === 0
      ? `hidden(${display})`
      : `visible(${display},${Math.round(rect.width)}x${Math.round(rect.height)})`;
  }
  return out;
}