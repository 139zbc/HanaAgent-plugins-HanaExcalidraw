import { createRoot } from "react-dom/client";
import { hana } from "@hana/plugin-sdk";
import { parseMermaidToExcalidraw } from "./mermaidAdapter.js";
import { convertToExcalidrawElements } from "@excalidraw/excalidraw";
import ExcalidrawBoard from "./ExcalidrawBoard.jsx";
import { loadBoard, loadBoardSummary, uploadExport } from "./boardClient.js";
import {
  bindingBoardId,
  cardInstanceIdFromContext,
  isSafePreviewBoardId,
  previewBoardIdFromQuery,
  previewPcFromQuery,
  previewRememberPlan,
  resolvePcScopedStart,
  waitForCardInstanceId,
  watchCardInstanceId,
} from "./previewChoice.js";
import { installTaskExecutor, subscribeTaskWake } from "./taskBridge.js";
import { createViewStateKeeper } from "./viewStateBridge.js";
import { renderScenePng, waitForDocumentFonts } from "./exportRender.js";
import { createPreviewAliasIndex, createPreviewPersistence, previewWarningKind } from "./previewPersistence.js";
import { createPreviewBackend } from "./previewBackend.js";
import {
  PreviewPickerError,
  PreviewPickerScreen,
  SwitchBoardButton,
  previewPickerHint,
} from "./previewPicker.jsx";
import { resolveLegacyStart, resolvePcStart, safeStoredChoice, viewStateBoardOf } from "./previewStartup.js";
import { bounded } from "./bounded.js";
import { evaluateFocusOwnership } from "./changeFocus.js";

const CONTEXT_WAIT_MS = 1500;
const VIEW_STATE_WAIT_MS = 1000;
// A card without a stable identity still writes only the session `hana.state`
// slot: keep its 1.4.5 1 s bound.
const CHOICE_TIMEOUT_MS = 1000;
// 1.4.7: the durable record lives behind the preview binding API, which answers
// (or rejects an ordinary failure) inside its own 3 s bound. The outer bound only
// catches a stuck bridge so a pending confirmation can never hang the card.
const BACKEND_TIMEOUT_MS = 3000;
const STORAGE_TIMEOUT_MS = 4500;

/**
 * The card's board is already on screen when this appears. It is a strip on the
 * board, not a full-page error: the choice was shown, only remembering it could
 * not be confirmed. `role="status"` so assistive tech announces it without
 * stealing focus from the canvas.
 */
const WARNING_TEXT = "当前画板已显示，未能确认记住选择";

/**
 * 1.4.7: the unconfirmed strip is keyed by what actually happened, not by a
 * bare boolean. A blocked write (the host may already have executed it), a card
 * without a stable identity and an expired authorization are dead ends for a
 * retry: they get an explicit recovery action and NO retry button. Only an
 * ordinary failure / busier channel offers a real 「重试记住选择」. While a write
 * is being confirmed the strip says 「正在确认…」 and offers no button at all, so
 * a repeated click can never fire a second request.
 */
const WARNING_COPY = {
  pending: {
    text: "正在确认…",
    detail: "正在确认这次选择是否已记在这张预览卡上，请稍候。",
    retry: false,
    pick: false,
  },
  blocked: {
    text: WARNING_TEXT,
    detail: "这次写入可能已在宿主执行，重试不会生效。",
    action: "请重开这张预览卡后再确认。",
    retry: false,
    pick: false,
  },
  "no-identity": {
    text: WARNING_TEXT,
    detail: "这张预览卡没有稳定的实例编号，选择无法保存到这张卡。",
    action: "请重新打开这张预览卡后再选择。",
    retry: false,
    pick: false,
  },
  auth: {
    text: WARNING_TEXT,
    detail: "授权已过期，选择无法保存。",
    action: "请重新打开这张预览卡或在宿主重新授权后再试。",
    retry: false,
    pick: false,
  },
  busy: {
    text: "正在确认…",
    detail: "上一次保存仍在确认中，确认完成后会自动重试这次选择。",
    retry: false,
    pick: false,
  },
  conflict: {
    text: "这张卡的选择已在别处更新，请重新选择",
    detail: "这次选择没有保存，也没有覆盖别处的更新。",
    retry: false,
    pick: true,
  },
  failed: {
    text: WARNING_TEXT,
    retry: true,
    pick: true,
  },
};

/** Whether this warning offers a retry that can actually change the outcome. */
function warningRetryable(warn) {
  if (!warn) return false;
  return Boolean((WARNING_COPY[warn.kind] ?? WARNING_COPY.failed).retry);
}
const WARNING_STYLE = {
  position: "absolute",
  left: 10,
  bottom: 10,
  zIndex: 6,
  display: "flex",
  alignItems: "center",
  gap: 8,
  flexWrap: "wrap",
  maxWidth: "min(92%, 560px)",
  padding: "6px 10px",
  borderRadius: 8,
  border: "1px solid var(--border, #e2e8f0)",
  background: "var(--bg-card, #ffffff)",
  color: "var(--text, #1e293b)",
  font: "500 12px/1.6 var(--font-ui, system-ui, -apple-system, sans-serif)",
};
const WARNING_BUTTON_STYLE = {
  padding: "2px 8px",
  borderRadius: 6,
  border: "1px solid var(--border, #cbd5e1)",
  background: "transparent",
  color: "inherit",
  font: "inherit",
  cursor: "pointer",
};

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
 * 1.4.6: a preview card's route carries its own `pc` (`?board=<id>&pc=<32 hex>`,
 * or `?pc=<32 hex>`). That `pc` is the card's durable binding key
 * (`ui:previewBinding.<pc>`): it survives reopening with a new host instance id,
 * detaching and an app restart, and it beats the instance id when both exist.
 * `pc` is only ever read from the route (or the card's own alias record) — it
 * is never passed where a host card instance id belongs (task claims), and a
 * card without a usable `pc` keeps the 1.4.5 per-instance key / session rule.
 *
 * Sources for the display choice, in order:
 *   1. an explicit manual choice (remembered storage/state);
 *   2. a single safe `?board=` route parameter (display hint only — never task
 *      authority or card identity);
 *   3. for a card with a `pc`: its durable automatic association (task binding),
 *      which beats a possibly stale same-view slot; for a card without one the
 *      1.4.5 order applies (same-view slot, then auto record);
 *   4. the original route board recorded in the card's own alias (only when the
 *      host stripped the whole query on reopen);
 *   5. a task binding on a new card that has not chosen anything yet;
 *   6. the board picker.
 *
 * Remembering the choice is bounded and never gates the display: a card with a
 * `pc` or a reliable instance id writes only `hana.storage` under its own key;
 * a card without one writes only `hana.state`. An unconfirmed write shows the
 * board with a `role="status"` strip and offers retry / pick again.
 */
async function main() {
  // Module evaluated — separate from `mounted`, which is set once a root exists
  // and rendering has started.
  if (window.__boardDiag) window.__boardDiag.module = true;
  const root = document.getElementById("root");
  if (!root) return;
  hana.ready();
  const reactRoot = createRoot(root);
  if (window.__boardDiag) window.__boardDiag.mounted = true;
  // The plate is absolutely positioned, and the only ancestor that can anchor
  // it is this root — without `relative` it measures against the iframe's
  // initial containing block and drifts when the host resizes the card.
  root.style.position = "relative";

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

  const search = window.location?.search ?? "";
  const routeBoardId = previewBoardIdFromQuery(search);
  // Strict: one `pc` value, exactly 32 lowercase hex. Anything else is absent.
  const routePc = previewPcFromQuery(search);

  /**
   * The change this card was created for (1.5.1, ownership-checked in 1.5.2).
   *
   * Read from the card's own `pc` record (route `?pc=`, or the `pc` recovered
   * from the instance alias when the host stripped the query). The record is
   * not enough on its own: before the strip is offered, the card also checks
   * that its own `pc` is known, that its durable binding record answers and
   * agrees with the record's board, and that the board loaded here is that
   * same board. Unknown or mismatched identity only disables locating — the
   * board keeps rendering normally. The reads are bounded like every other
   * read on this page so a stuck bridge can never hold the card.
   */
  let changeFocus = null;
  /** The pc this card's focus record was read for (route or alias-recovered). */
  let focusPc = routePc;
  let focusBinding = null;
  let focusBindingState = "unknown";
  let focusSerial = 0;
  let focusDenyReason = null;

  let currentBoardId = null;
  let mounted = false;
  let manualChosen = false;
  let startupDone = false;
  let pendingBinding = null;
  let disposed = false;
  // Bumped whenever the board on screen changes (another board, a re-pick), so
  // a late title or warning update cannot paint over it.
  let viewSerial = 0;
  // Bumped whenever the displayed view (board view / picker) changes, so a late
  // board list, binding or cancel cannot paint over a newer screen.
  let pickerSerial = 0;
  let pickerOpen = false;
  let currentTitle = null;
  let warning = null;
  let currentSource = "manual";
  // True only after a hand pick clicked in the picker during THIS page life. A
  // choice merely restored from the old session slot (`hana.state`) is not a
  // pick: on a late identity it must never override a durable manual record.
  let manualPicked = false;
  // Bumped on every hand pick, so a late handler can tell that the person
  // already picked while its bounded read was in flight (no second write).
  let pickSerial = 0;
  // The newest remember request this screen cares about: { seq, viewSerial, boardId }.
  let latestChoice = null;
  // Identity facts learned while this page runs.
  let instanceId = null;
  let pcScoped = Boolean(routePc);
  let originalRouteBoardId = routeBoardId;
  let aliasRecovered = false;
  let aliasWriteStarted = false;
  // The stored record could not be read (deadline / rejection). Automatic
  // associations must then never be written back: they could overwrite an older
  // manual pick that this page simply failed to read.
  let readUnknown = false;
  // The instance alias lookup is in flight (`aliasChecking`) or could not be
  // completed (`aliasUnknown`: deadline / rejection / no storage). Until the
  // alias is definitely absent, this card may belong to a pc key, so nothing
  // may be written to the legacy instance / session key.
  let aliasChecking = false;
  let aliasUnknown = false;
  let stopLateWatch = null;
  // 1.4.7: a write is being confirmed right now (the strip shows 「正在确认…」 and
  // the retry button is not rendered). `pendingCall` names the request, so an
  // identical click cannot send a second write; `lastWrite` remembers which
  // identity key the newest write addressed, so a hand pick made while startup
  // reads were in flight is mirrored once only when the identity changed.
  let choicePending = false;
  let pendingCall = null;
  let lastWrite = null;
  // The board a view-state write was actually attempted for (the keeper only
  // accepts a write once its handle is ready).
  let viewStateRememberedFor = null;
  // Bumped when an earlier write settles, so a busy answer can tell whether the
  // channel has already been freed since that busy call was sent.
  let settleSerial = 0;

  // Every durable record now goes through the App's own preview binding API:
  // `hana.api.fetch` reaches GET/PUT /preview-bindings and /preview-aliases, the
  // same permission the page already has. No extra capability is requested.
  const previewStorage = createPreviewBackend({
    apiFetch: (path, init) => hana.api.fetch(path, init),
    legacyStorage: hana.storage?.global,
    timeoutMs: BACKEND_TIMEOUT_MS,
  });

  const aliasIndex = createPreviewAliasIndex({
    storage: previewStorage,
    timeoutMs: STORAGE_TIMEOUT_MS,
    log: console,
  });

  const persistence = createPreviewPersistence({
    pc: routePc,
    instanceId: null,
    state: hana.state,
    storage: previewStorage,
    timeoutMs: CHOICE_TIMEOUT_MS,
    storageTimeoutMs: STORAGE_TIMEOUT_MS,
    onResult: (result) => reportChoiceResult(result),
    log: console,
  });

  const viewStateKeeper = createViewStateKeeper({
    viewState: hana.viewState,
    onError: ({ phase, error }) => {
      console.warn(`[excalidraw] preview view-state ${phase} failed:`, error?.message || error);
    },
  });

  const renderBoard = (id, title, warn = null) => {
    const copy = warn ? (WARNING_COPY[warn.kind] ?? WARNING_COPY.failed) : null;
    return reactRoot.render(
      <>
        {title ? <span style={PLATE_STYLE}>{title}</span> : null}
        <SwitchBoardButton onSwitch={() => { void showPicker(); }} />
        <ExcalidrawBoard key={id} boardId={id} readOnly focusRecord={focusRecordFor(id)} verifyFocus={verifyFocus} />
        {copy ? (
          <div role="status" style={WARNING_STYLE}>
            <span>{copy.text}</span>
            {copy.detail ? <span>{copy.detail}</span> : null}
            {copy.action ? <span>{copy.action}</span> : null}
            {copy.retry ? (
              <button
                type="button"
                style={WARNING_BUTTON_STYLE}
                disabled={choicePending}
                onClick={() => retryChoice()}
              >重试记住选择</button>
            ) : null}
            {copy.pick ? (
              <button
                type="button"
                style={WARNING_BUTTON_STYLE}
                disabled={choicePending}
                onClick={() => { void showPicker(); }}
              >重新选择</button>
            ) : null}
          </div>
        ) : null}
      </>,
    );
  };

  /**
   * The focus record this board may show, or null when ownership is unknown or
   * inconsistent. Fail-closed: only the locate strip is affected.
   */
  function focusRecordFor(boardId) {
    if (!changeFocus) return null;
    const verdict = evaluateFocusOwnership({
      record: changeFocus,
      pc: persistence.pc,
      recordPc: focusPc,
      bindingState: focusBindingState,
      binding: focusBinding,
      boardOnCard: boardId,
    });
    if (!verdict.allowed) {
      if (verdict.reason !== "no-record" && verdict.reason !== focusDenyReason) {
        focusDenyReason = verdict.reason;
        console.warn("[excalidraw] preview locate disabled:", verdict.reason);
      }
      return null;
    }
    focusDenyReason = null;
    return changeFocus;
  }

  // The binding may have been changed by a different instance since mount.
  async function verifyFocus(record) {
    if (disposed || pickerOpen || !record || record !== changeFocus) return false;
    await refreshFocusBinding();
    return !disposed && !pickerOpen && record === focusRecordFor(currentBoardId);
  }

  function renderFocusIfMounted() {
    if (disposed || !mounted || !currentBoardId || pickerOpen) return;
    renderBoard(currentBoardId, currentTitle, warning);
  }

  /** Read both the focus record and the card's own binding record, bounded. */
  function readFocusPayload(pc) {
    const get = (path) => bounded(null, 2500, () => hana.api.fetch(path));
    const focus = get(`/preview-focus/${encodeURIComponent(pc)}`)
      .then(async (res) => {
        const data = res?.ok ? await res.json().catch(() => null) : null;
        return data?.ok === true && data.record ? data.record : null;
      })
      .catch((err) => {
        console.warn("[excalidraw] preview change focus unavailable:", err?.message || err);
        return null;
      });
    const binding = get(`/preview-bindings/pc/${encodeURIComponent(pc)}`)
      .then(async (res) => {
        const data = res?.ok ? await res.json().catch(() => null) : null;
        if (data?.ok !== true) return { state: "unknown", record: null };
        return { state: "ok", record: data.record ?? null };
      })
      .catch((err) => {
        console.warn("[excalidraw] preview binding check unavailable:", err?.message || err);
        return { state: "unknown", record: null };
      });
    return Promise.all([focus, binding]).then(([record, bindingResult]) => ({
      record,
      bindingState: bindingResult.state,
      binding: bindingResult.record,
    }));
  }

  /**
   * Read the focus record for this card's `pc`. Used for the route `pc` and
   * after the instance alias recovers the `pc` on a stripped reopen.
   */
  async function adoptFocusFor(pc) {
    if (!pc) return;
    if (focusPc === pc && changeFocus) return;
    const serial = ++focusSerial;
    focusPc = pc;
    changeFocus = null;
    focusBinding = null;
    focusBindingState = "unknown";
    focusDenyReason = null;
    renderFocusIfMounted();
    const loaded = await readFocusPayload(pc);
    if (disposed || serial !== focusSerial || focusPc !== pc) return;
    if (persistence.pc !== pc) return;
    changeFocus = loaded.record;
    focusBinding = loaded.binding;
    focusBindingState = loaded.bindingState;
    renderFocusIfMounted();
  }

  /**
   * Re-read the binding after this card's board changed (a pick or a confirmed
   * choice). A binding that later names another board disables locating again;
   * a binding read that fails is unknown, not "absent".
   */
  function refreshFocusBinding() {
    const pc = focusPc;
    if (disposed || !pc || !changeFocus) return Promise.resolve();
    const serial = ++focusSerial;
    focusBindingState = "unknown";
    return bounded(null, 2500, () => hana.api.fetch(`/preview-bindings/pc/${encodeURIComponent(pc)}`))
      .then(async (res) => {
        const data = res?.ok ? await res.json().catch(() => null) : null;
        if (disposed || focusPc !== pc || serial !== focusSerial) return;
        if (data?.ok !== true) {
          focusBindingState = "unknown";
          focusBinding = null;
        } else {
          focusBindingState = "ok";
          focusBinding = data.record ?? null;
        }
        renderFocusIfMounted();
      })
      .catch((err) => {
        console.warn("[excalidraw] preview binding check unavailable:", err?.message || err);
        if (disposed || focusPc !== pc || serial !== focusSerial) return;
        focusBindingState = "unknown";
        focusBinding = null;
        renderFocusIfMounted();
      });
  }

  void adoptFocusFor(routePc);

  /**
   * Preview render tasks always read the saved board (read-only preview), and
   * deliver through the same export route as the board page.
   */
  const resolvePreviewScene = async (want, signal) => {
    const id = want || currentBoardId;
    if (!id) return { ok: false, reason: "missing", error: "没有指定要渲染哪一块画板。" };
    const board = await loadBoard(id, signal);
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

  async function applyBinding(binding) {
    const boardId = bindingBoardId(binding, {
      manualChosen,
      chosenBoardId: mounted ? currentBoardId : null,
    });
    if (!boardId) return false;
    await selectBoard(boardId, { source: "binding", manual: false, remember: true });
    return true;
  }

  async function handleBinding(binding) {
    if (!startupDone) {
      pendingBinding = binding;
      return false;
    }
    return applyBinding(binding);
  }

  /**
   * Installed before any board is chosen, so a binding for a new card can be
   * answered while the picker is still on screen. Once a board is mounted the
   * executor stays here — ExcalidrawBoard does not install a second one for a
   * read-only preview.
   *
   * `getCardInstanceId` reads the host-stamped id from the surface context (or
   * the id this page waited for from that same context). The card's `pc` is a
   * binding key and is never reported here as an instance id.
   */
  const disposeExecutor = installTaskExecutor({
    role: "preview",
    apiFetch: (path, init) => hana.api.fetch(path, init),
    getCardInstanceId: () => cardInstanceIdFromContext(hana.surface?.getContext?.()) || instanceId,
    getHeldBoardId: () => currentBoardId,
    subscribeWake: (cb) => subscribeTaskWake(hana, cb),
    resolveScene: resolvePreviewScene,
    exportPng: (elements, appState, scale, files) => renderScenePng(elements, appState, scale, files),
    deliver: ({ boardId, format, dataUrl }, signal) => uploadExport(boardId, { format, dataUrl }, signal),
    waitUntilReady: waitForDocumentFonts,
    converters: { parse: parseMermaidToExcalidraw, toElements: convertToExcalidrawElements },
    loadBoard,
    onBinding: handleBinding,
    log: console,
  });

  function cleanup(event) {
    if (event?.persisted) return;
    window.removeEventListener("pagehide", cleanup);
    disposed = true;
    stopLateWatch?.();
    stopLateWatch = null;
    persistence.dispose();
    aliasIndex.dispose();
    disposeExecutor?.();
    viewStateKeeper.dispose();
  }
  window.addEventListener("pagehide", cleanup);

  /**
   * Fire a busy follow-up once the write that held the channel has settled:
   * the busy strip has no clickable retry (a click while the channel is still
   * busy could only answer busy again), so recovery is a real retry here.
   */
  function followUpBusy() {
    if (disposed || !mounted || !currentBoardId) return;
    if (warning?.kind !== "busy" || choicePending) return;
    if (!pcScoped && (aliasChecking || aliasUnknown)) return;
    persistChoice(currentBoardId, currentSource);
  }

  /**
   * Only the newest remember request for the board still on screen may change
   * the warning. A late result for an older request (or another board/view) is
   * dropped, so an old write's success is never shown as a newer choice's.
   * While the picker is over the board the warning is kept in state only — the
   * cancel path paints it; nothing paints over the picker. A confirmed write
   * clears the strip. The kind decides whether a retry button is offered at all
   * (previewWarningKind): blocked / no-identity / auth / conflict / busy have
   * none. An older write settling is what frees a busy channel: bump
   * `settleSerial` and let a waiting busy strip try again for real.
   */
  function reportChoiceResult(result) {
    if (disposed || !result) return;
    const latest = latestChoice;
    if (!latest || latest.seq !== result.seq) {
      // A previous write just settled (its late result): a busy strip waiting on
      // that channel may now retry the newest choice for real.
      if (result.level === "durable" || result.level === "session" || result.level === "none") {
        settleSerial += 1;
        followUpBusy();
      }
      return;
    }
    if (!mounted || latest.viewSerial !== viewSerial || currentBoardId !== result.boardId) return;
    const confirmed = result.level === "durable" || result.level === "session";
    warning = confirmed ? null : { kind: previewWarningKind(result) };
    if (!confirmed) {
      const why = result.blocked ? "blocked (host may still apply it; reopen to confirm)"
        : result.busy ? "previous write still pending"
          : result.failure === "conflict" ? "conflict (updated elsewhere; pick again, never overwrite)"
            : result.failure === "auth" ? "authorization expired"
              : result.failure === "identity" ? "identity refused"
                : result.level === "unknown" ? "still pending"
                  : result.error || "not stored";
      console.warn("[excalidraw] preview choice was not confirmed:", why);
    }
    if (!pickerOpen) renderBoard(result.boardId, currentTitle, warning);
    // The confirmed choice may have moved this card's binding record; re-check
    // so a matching board can restore the locate action and a mismatch keeps it off.
    if (confirmed) void refreshFocusBinding();
    // The channel freed between this busy call being sent and its answer: the
    // busy strip is already on screen, so try the choice again right away.
    if (warning?.kind === "busy" && latest.settleMark !== settleSerial) followUpBusy();
  }

  /**
   * Fire a remember request for the board on screen; the UI follows its seq.
   * previewRememberPlan decides whether this source is stored at all: a manual
   * pick always is; an automatic association is skipped when the stored record
   * is unknown, and a pc-scoped card never writes its route board or the
   * same-view slot back as auto.
   */
  function persistChoice(boardId, source) {
    const plan = previewRememberPlan({ source, pcScoped, readUnknown });
    if (!plan.remember) return false;
    if (!pcScoped && (aliasChecking || aliasUnknown)) {
      // Identity not settled: the card may belong to a pc key, so nothing is
      // written to the legacy key. A hand pick stays on screen with the
      // unconfirmed strip; its retry re-resolves the alias first. While the
      // alias lookup is in flight its own outcome follows up — say 「正在确认…」
      // (no clickable retry); only a failed/unknown lookup offers the retry.
      if (plan.storedSource === "manual") {
        currentSource = "manual";
        warning = { kind: aliasChecking ? "pending" : "failed" };
        if (!disposed && mounted && currentBoardId && !pickerOpen) {
          renderBoard(currentBoardId, currentTitle, warning);
        }
      }
      return false;
    }
    const identityKey = persistence.choiceKey ?? null;
    // The same choice, for the same identity key, is already being confirmed:
    // no second write (no duplicate PUT) and the strip keeps showing 「正在确认…」
    // without a button. A late instance id that rebinds the same board to a
    // new key is NOT a duplicate — it is its own first write on that key.
    if (choicePending && pendingCall && pendingCall.boardId === boardId && pendingCall.source === plan.storedSource
      && pendingCall.key === identityKey) {
      warning = { kind: "pending" };
      if (!disposed && mounted && currentBoardId && !pickerOpen) {
        renderBoard(currentBoardId, currentTitle, warning);
      }
      return true;
    }
    currentSource = plan.storedSource;
    // Say so immediately: the confirmation now goes through a bounded API call,
    // so the strip announces 「正在确认…」 instead of looking dead, and it has no
    // clickable retry until the answer arrives.
    warning = { kind: "pending" };
    if (!disposed && mounted && currentBoardId && !pickerOpen) {
      renderBoard(currentBoardId, currentTitle, warning);
    }
    const call = persistence.rememberChoice(boardId, plan.storedSource);
    latestChoice = { seq: call.seq, viewSerial, boardId, settleMark: settleSerial };
    lastWrite = { seq: call.seq, boardId, source: plan.storedSource, key: identityKey };
    choicePending = true;
    pendingCall = { seq: call.seq, boardId, source: plan.storedSource, key: identityKey };
    const settled = () => {
      if (pendingCall && pendingCall.seq === call.seq) {
        choicePending = false;
        pendingCall = null;
      }
    };
    call.then((result) => {
      settled();
      reportChoiceResult(result);
    }, (err) => {
      settled();
      console.warn("[excalidraw] preview choice persistence failed:", err);
      reportChoiceResult({ seq: call.seq, boardId, level: "none", blocked: false });
    });
    return true;
  }

  function retryChoice() {
    if (disposed || !mounted || !currentBoardId) return;
    // blocked / no-identity / auth / pending: a retry could not change the
    // outcome (or a write is already being confirmed) — never send it.
    if (warning && !warningRetryable(warning)) return;
    if (choicePending) return;
    if (!pcScoped && (aliasChecking || aliasUnknown)) {
      // While a lookup is already in flight its own outcome follows up; a retry
      // after an unknown read resolves the alias again before saving anything.
      if (!aliasChecking) void retryThroughAlias();
      return;
    }
    persistChoice(currentBoardId, currentSource);
  }

  /**
   * Retry after the instance alias could not be read: resolve the alias again
   * (bounded), then save to the right key — the pc key when the alias finally
   * answers, the legacy instance key only once the alias is definitely absent.
   * Still unknown: write nothing and keep the unconfirmed strip.
   */
  async function retryThroughAlias() {
    if (disposed || !instanceId || pcScoped) return;
    aliasChecking = true;
    // The alias re-read is itself a bounded API request: say 「正在确认…」 at once
    // and render no button while it runs, instead of leaving a dead retry.
    warning = { kind: "pending" };
    if (!disposed && mounted && currentBoardId && !pickerOpen) {
      renderBoard(currentBoardId, currentTitle, warning);
    }
    const state = await aliasIndex.readAliasState(instanceId);
    aliasChecking = false;
    if (disposed) return;
    if (!state.ok) {
      aliasUnknown = true;
      warning = { kind: "failed" };
      if (mounted && currentBoardId && !pickerOpen) renderBoard(currentBoardId, currentTitle, warning);
      return;
    }
    aliasUnknown = false;
    if (state.alias) {
      aliasRecovered = true;
      pcScoped = true;
      originalRouteBoardId = state.alias.boardId;
      persistence.rebind({ pc: state.alias.pc });
      void adoptFocusFor(state.alias.pc);
      if (mounted && currentBoardId && manualPicked) persistChoice(currentBoardId, "manual");
      else if (mounted && currentBoardId && !pickerOpen) {
        // Nothing to mirror under this path: end the pending strip with a real
        // retry (which now writes to the pc key) instead of leaving it spinning.
        warning = { kind: "failed" };
        renderBoard(currentBoardId, currentTitle, warning);
      }
      return;
    }
    // Alias is definitely absent: this card is not pc-scoped.
    if (mounted && currentBoardId) persistChoice(currentBoardId, manualPicked ? "manual" : "auto");
  }

  function selectBoard(boardId, { source = "manual", manual = false, remember = false } = {}) {
    if (disposed) return false;
    if (!isSafePreviewBoardId(boardId)) return false;
    if (manual) manualChosen = true;
    if (!manual && manualChosen) return false;
    const wasPicker = pickerOpen;
    if (pickerOpen) {
      pickerOpen = false;
      pickerSerial += 1;
    }
    if (mounted && currentBoardId === boardId) {
      if (wasPicker) renderBoard(boardId, currentTitle, warning);
      if (remember) persistChoice(boardId, source);
      return true;
    }
    // Display first and synchronously: the board is on screen before any write
    // is attempted, so a slow or dead state bridge cannot hide the board.
    currentBoardId = boardId;
    mounted = true;
    currentTitle = null;
    warning = null;
    viewSerial += 1;
    const serial = viewSerial;
    renderBoard(boardId, null, null);
    // A new board on this card: the binding may name another board now.
    if (changeFocus) void refreshFocusBinding();
    void titleOf(boardId).then((title) => {
      if (disposed || !mounted || viewSerial !== serial || currentBoardId !== boardId) return;
      currentTitle = title;
      if (!pickerOpen) renderBoard(boardId, title, warning);
    });
    // A view-state write is best-effort; the keeper normally swallows its own
    // errors, but the call must never leave a floating rejection here.
    if (source !== "viewState") {
      try {
        if (viewStateKeeper.supported) viewStateRememberedFor = boardId;
        void Promise.resolve(viewStateKeeper.remember(boardId)).catch((err) => {
          console.warn("[excalidraw] preview view-state remember failed:", err?.message || err);
        });
      } catch (err) {
        console.warn("[excalidraw] preview view-state remember failed:", err?.message || err);
      }
    }
    if (remember) persistChoice(boardId, source);
    return true;
  }

  /**
   * Board picker. Opened over a displayed board (「换板」/「重新选择」) it keeps
   * that board as the return target: 「取消」 puts the same board back untouched,
   * and because `mounted` / `currentBoardId` stay set, a task binding arriving
   * while the picker is open is refused instead of hijacking the card. Opened at
   * startup (nothing displayed yet) it still lets a binding for a new card
   * through, exactly as before.
   *
   * The screen itself (styles, rows, cancel / retry) is previewPicker.jsx; the
   * page keeps the state and the guards: a row click is only a hand pick when
   * this picker is still the one on screen.
   */
  async function showPicker() {
    if (disposed) return;
    const returning = mounted && Boolean(currentBoardId);
    pickerOpen = true;
    pickerSerial += 1;
    const serial = pickerSerial;
    const pickBoard = (board) => {
      if (!pickerOpen || pickerSerial !== serial) return;
      // An explicit hand pick: the only thing allowed to override a
      // durable manual record or to be backfilled as manual later.
      pickSerial += 1;
      manualPicked = true;
      // An unconfirmed write only adds the warning strip; the picker stays
      // a fallback you can reopen from there.
      selectBoard(board.id, { source: "manual", manual: true, remember: true });
    };
    try {
      let warning = "";
      const boards = await loadBoardSummary(value => { warning = value; });
      // A board chosen (or another picker shown) while the list was loading wins.
      if (disposed || !pickerOpen || pickerSerial !== serial) return;
      reactRoot.render(<PreviewPickerScreen
        boards={boards}
        warning={warning}
        returning={returning}
        serial={serial}
        hint={previewPickerHint({ pcScoped, instanceId })}
        currentBoardId={mounted ? currentBoardId : null}
        cancelPicker={cancelPicker}
        onPick={pickBoard}
        onRetry={() => { void showPicker(); }}
      />);
    } catch (err) {
      if (disposed || !pickerOpen || pickerSerial !== serial) return;
      reactRoot.render(<PreviewPickerError
        returning={returning}
        serial={serial}
        cancelPicker={cancelPicker}
        onRetry={() => { void showPicker(); }}
      />);
    }
  }

  /** Close the picker without changing anything: the original board returns. */
  function cancelPicker(serial) {
    if (disposed) return;
    if (!pickerOpen || pickerSerial !== serial) return;
    pickerOpen = false;
    pickerSerial += 1;
    if (mounted && currentBoardId) renderBoard(currentBoardId, currentTitle, warning);
  }

  /**
   * Index only: `ui:previewAlias.<instanceId>` → `{ pc, boardId }` with the pc
   * and the ORIGINAL route board. Never the manual pick, never the legacy
   * per-instance choice key. Best-effort: failure is logged and dropped.
   */
  function maybeWriteAlias(id) {
    if (disposed || aliasWriteStarted || aliasRecovered) return;
    if (!pcScoped || !id) return;
    const pc = persistence.pc;
    if (!pc) return;
    aliasWriteStarted = true;
    // One best-effort write per page: an `ok: false` answer is logged briefly
    // (fixed labels only, no ids) and never retried.
    void aliasIndex.writeAlias(id, { pc, boardId: originalRouteBoardId }).then((result) => {
      if (!result?.ok) {
        console.warn("[excalidraw] preview alias index not saved:", result?.timedOut ? "timeout" : (result?.reason || "failed"));
      }
    }, () => {
      console.warn("[excalidraw] preview alias index not saved:", "failed");
    });
  }

  /** Take the host-stamped instance id for tasks / alias; never for the pc key. */
  function adoptInstanceId(id) {
    if (disposed || !id) return;
    instanceId = id;
    maybeWriteAlias(id);
  }

  /**
   * 1.4.5 cards have no pc, and a 1.4.6 card may have had its whole query
   * stripped on reopen. The host-stamped instance id may arrive after the
   * startup wait gave up. When it does, this card's own durable key becomes
   * usable for the first time:
   *   - no route board: read this instance's own alias first (same as startup),
   *     recover the pc, then the latest pc record (manual / auto) or the
   *     original route board it was created with;
   *   - otherwise: restore this card's own instance-key record, or backfill the
   *     hand pick already made in this session.
   * A choice restored from the old session slot is not a hand pick: only a
   * click in this page life (`manualPicked`) may override a stored manual pick
   * or be written back as manual. Only this surface's id is used, so two old
   * cards never read or write each other's key.
   */
  async function onLateInstanceId(id) {
    if (disposed) return;
    if (pcScoped) {
      adoptInstanceId(id);
      return;
    }
    instanceId = id;
    if (!persistence.rebind({ instanceId: id })) return;
    const pickedAt = pickSerial;

    // No route board: this may be a 1.4.6 card whose query was stripped. Its
    // own alias recovers the pc exactly like the synchronous startup path. The
    // alias state is three-way: found / definitely absent / unknown — while it
    // is unknown the legacy instance key must not be written.
    let aliasState = { ok: true, alias: null };
    if (!routeBoardId) {
      aliasChecking = true;
      aliasState = await aliasIndex.readAliasState(id);
      aliasChecking = false;
      if (disposed) return;
      aliasUnknown = !aliasState.ok;
    }
    const alias = aliasState.ok ? aliasState.alias : null;
    if (alias) {
      aliasRecovered = true;
      pcScoped = true;
      originalRouteBoardId = alias.boardId;
      persistence.rebind({ pc: alias.pc });
      if (manualPicked && mounted && currentBoardId) {
        // A hand pick made in this page life always wins over the pc record —
        // whether it was clicked before the late id arrived or while the alias
        // read was in flight. Keep it on screen and mirror it once to the pc
        // key (a different key → a fresh channel, never reported busy).
        void adoptFocusFor(alias.pc);
        persistChoice(currentBoardId, "manual");
        return;
      }
      void adoptFocusFor(alias.pc);
      if (pickSerial !== pickedAt) return;
      const pickedAtPc = pickSerial;
      const read = await persistence.readChoiceState();
      if (disposed) return;
      readUnknown = !read.ok;
      if (pickSerial !== pickedAtPc) return; // the click already wrote to the pc key
      const viewStart = await viewStartPromise;
      if (disposed || pickSerial !== pickedAtPc) return;
      const pcChosen = resolvePcScopedStart({
        storageRaw: read.storageRaw,
        aliasBoardId: alias.boardId,
        viewStateBoardId: viewStateBoardOf(viewStart),
      });
      if (pcChosen) {
        // A choice merely restored from the old session slot is not a hand pick
        // and must not block the recovered pc choice (manual, binding auto or
        // the original route board) from being selected.
        if (!manualPicked) manualChosen = false;
        selectBoard(pcChosen.boardId, {
          source: pcChosen.source,
          manual: pcChosen.source === "manual",
          remember: false,
        });
      }
      return;
    }
    if (!aliasState.ok) {
      // Aliases unknown (deadline / rejection): the card may still be a pc card.
      // Nothing is written to the legacy instance key; a hand pick stays on
      // screen with the unconfirmed strip, and retry re-resolves the alias first.
      if (manualPicked && mounted && currentBoardId) {
        currentSource = "manual";
        warning = { kind: "failed" };
        if (!pickerOpen) renderBoard(currentBoardId, currentTitle, warning);
      }
      return;
    }
    if (pickSerial !== pickedAt) {
      // A hand pick landed while the alias was being checked and was held back
      // (written to no key). The alias is now definitely absent, so the legacy
      // instance key is the right place for it — once.
      if (manualPicked && mounted && currentBoardId) persistChoice(currentBoardId, "manual");
      return;
    }
    const pickedAtLegacy = pickSerial;
    const read = await persistence.readChoiceState();
    if (disposed) return;
    // A successful late read clears an earlier failed / timed-out startup read,
    // so the automatic mirror below is allowed again.
    readUnknown = !read.ok;
    if (pickSerial !== pickedAtLegacy) return; // the click already wrote to this key
    if (!read.ok) {
      // Record unknown: never write an automatic association back. A hand pick
      // made in this session is explicit and may still be backfilled.
      if (manualPicked && mounted && currentBoardId) persistChoice(currentBoardId, "manual");
      return;
    }
    const stored = safeStoredChoice(read.storageRaw);
    if (stored && stored.source === "manual") {
      if (manualPicked && mounted && currentBoardId) {
        // A hand pick was already made in this session: keep it and save it to
        // this card's durable key.
        persistChoice(currentBoardId, "manual");
      } else {
        // A choice restored from the old session slot is not a hand pick: the
        // stored manual record wins here and is never overwritten by it.
        selectBoard(stored.boardId, { source: "manual", manual: true, remember: false });
      }
      return;
    }
    if (mounted && currentBoardId) {
      // Something is already on screen (binding / route / view-state / session
      // restore): keep it and mirror it to this card's own durable key. Only a
      // hand pick made in this session is stored as manual; a merely restored
      // old session choice is an automatic association here.
      persistChoice(currentBoardId, manualPicked ? "manual" : "auto");
      return;
    }
    if (stored) {
      // Nothing on screen yet (picker): restore this card's own record.
      selectBoard(stored.boardId, { source: stored.source, manual: false, remember: false });
    }
  }

  const instanceWait = waitForCardInstanceId(hana.surface, CONTEXT_WAIT_MS);
  const viewStartPromise = viewStateKeeper.start({ timeoutMs: VIEW_STATE_WAIT_MS }).catch((err) => ({
    ok: false,
    reason: "unavailable",
    error: String(err?.message || err),
  }));

  let chosen = null;
  // 1.4.7: a safe `?board=` route is shown as soon as the page boots. The
  // durable record now lives behind a bounded API read (seconds, not a local
  // slot), and the original board must not stay blank while that is in flight.
  // A stored manual pick still wins once it arrives (see the apply block
  // below) — but it never overrides a hand pick or an open picker.
  const routeShown = routeBoardId
    ? selectBoard(routeBoardId, { source: "query", manual: false, remember: false })
    : false;
  if (routePc) {
    // A card with its own pc does not wait for the host instance id to show a
    // board: the pc key is already known, so read it immediately (bounded).
    const read = await persistence.readChoiceState();
    if (!read.ok) readUnknown = true;
    chosen = await resolvePcStart(resolvePcScopedStart, { storageRaw: read.storageRaw, queryBoardId: routeBoardId }, viewStartPromise);
  } else {
    instanceId = await instanceWait;
    if (instanceId) persistence.rebind({ instanceId });
    // Host stripped the whole query on reopen (no pc, no board): this card's own
    // alias index recovers its pc, then its latest pc record (manual or auto)
    // or the original route board it was created with. The alias state is
    // three-way: found / definitely absent / unknown (`!ok`). Unknown is not
    // "absent": nothing may be written to the legacy key until it resolves.
    let aliasState = { ok: true, alias: null };
    if (!routeBoardId && instanceId) {
      aliasChecking = true;
      aliasState = await aliasIndex.readAliasState(instanceId);
      aliasChecking = false;
      if (disposed) return;
      aliasUnknown = !aliasState.ok;
    }
    const alias = aliasState.ok ? aliasState.alias : null;
    if (alias) {
      aliasRecovered = true;
      pcScoped = true;
      originalRouteBoardId = alias.boardId;
      persistence.rebind({ pc: alias.pc });
      void adoptFocusFor(alias.pc);
      const read = await persistence.readChoiceState();
      if (!read.ok) readUnknown = true;
      chosen = await resolvePcStart(resolvePcScopedStart, { storageRaw: read.storageRaw, aliasBoardId: alias.boardId }, viewStartPromise);
    } else {
      const read = await persistence.readChoiceState();
      if (!read.ok) readUnknown = true;
      chosen = await resolveLegacyStart({ stateRaw: read.stateRaw, storageRaw: read.storageRaw, queryBoardId: routeBoardId }, viewStartPromise);
    }
  }

  startupDone = true;

  // Late-instance watchers are registered before anything else is awaited: a
  // slow board list must not delay them, and nothing is registered once this
  // page is disposed. A surface that already carries the id delivers it
  // synchronously from watchCardInstanceId.
  if (!disposed) {
    if (routePc) {
      // The instance id is still wanted for task claims and the alias index, but
      // it never decides the pc key and a late one is still taken (not awaited
      // before the board was shown).
      void instanceWait.then((id) => {
        if (disposed) return;
        if (id) {
          adoptInstanceId(id);
          return;
        }
        stopLateWatch = watchCardInstanceId(hana.surface, (lateId) => adoptInstanceId(lateId));
        if (disposed) {
          stopLateWatch?.();
          stopLateWatch = null;
        }
      });
    } else if (!instanceId) {
      // No id within the wait: keep watching this card's own surface for a late one.
      stopLateWatch = watchCardInstanceId(hana.surface, (lateId) => { void onLateInstanceId(lateId); });
      if (disposed) {
        stopLateWatch?.();
        stopLateWatch = null;
      }
    }
  }

  if (chosen) {
    const remember = chosen.source === "query" || chosen.source === "viewState";
    // The fast-painted route board may have been selected before the view-state
    // handle was ready (selectBoard's write is then refused as unsupported);
    // remember it once the handle exists, as 1.4.6 did after awaiting enable().
    if (routeShown && mounted && currentBoardId === routeBoardId && !manualPicked
      && viewStateRememberedFor !== routeBoardId && viewStateKeeper.supported) {
      try {
        void Promise.resolve(viewStateKeeper.remember(routeBoardId)).catch((err) => {
          console.warn("[excalidraw] preview view-state remember failed:", err?.message || err);
        });
        viewStateRememberedFor = routeBoardId;
      } catch (err) {
        console.warn("[excalidraw] preview view-state remember failed:", err?.message || err);
      }
    }
    if (manualPicked && mounted && currentBoardId) {
      // A hand pick clicked while the startup reads were in flight wins over what
      // they returned. Mirror it once only if the identity key changed under it
      // (a pick already written to that key is not sent a second time).
      const identityKey = persistence.choiceKey ?? null;
      if (!lastWrite || lastWrite.boardId !== currentBoardId || lastWrite.key !== identityKey) {
        persistChoice(currentBoardId, "manual");
      }
    } else if (!pickerOpen) {
      // routeShown already put the route board on screen: selecting the same board
      // again is a no-op (only `remember` fires), a stored manual pick for another
      // board replaces it.
      try {
        await selectBoard(chosen.boardId, {
          source: chosen.source,
          manual: chosen.source === "manual",
          remember,
        });
      } catch (err) {
        console.warn("[excalidraw] could not open remembered preview board:", err);
      }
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

  // The focus record is read by `adoptFocusFor` (route pc, or alias-recovered
  // pc) and re-renders whenever ownership checks pass; nothing is awaited here.
}

main();
