import { TASK_WAKE_KEY } from "../lib/taskKeys.js";
import { bounded } from "./bounded.js";
import { runRender } from "./renderBridge.js";
import { runMermaidConversion } from "./mermaidTask.js";

/**
 * Page-side task executor (1.4.1).
 *
 * The agent's tools no longer leave requests on public storage slots for every
 * page to race over. A small backend queue hands one task at a time to a page
 * over HTTP:
 *
 *   POST /tasks/claim  { pageId, cardInstanceId, role, heldBoardId }
 *   -> { task: null | { taskId, lease, type, boardId, mermaid?, mode?, baseRev? },
 *        binding: null | { boardId, taskId, status } }
 *   POST /tasks/finish { taskId, lease, pageId, cardInstanceId, boardId, result }
 *   -> { ok, rev?, error? }
 *
 * One page has one unique `pageId`; `cardInstanceId` comes from the host
 * context. A page claims immediately on mount, on each `ui:taskWake` storage
 * signal, and on a low-frequency poll as a fallback. A single in-flight guard
 * makes sure two claims never overlap, and cleanup clears both the timer and the
 * wake subscription.
 *
 * Execution reuses the existing pure runners:
 *   - render  -> `runRender` (result passed straight back as finish.result)
 *   - mermaid -> `runMermaidConversion` with an injected `save` that *captures*
 *                the newly positioned elements instead of writing the board;
 *                the backend owns CAS and refresh. `load` verifies `baseRev` and
 *                the caller may refuse a dirty same-board canvas.
 *
 * Nothing here switches the active board: a main page can render or convert for
 * another board without leaving the one the user is looking at.
 */

export { TASK_WAKE_KEY };
/** Low-frequency fallback when no wake signal arrives. */
export const DEFAULT_TASK_POLL_MS = 15_000;
/** One delayed re-claim after a wake loses the main-canvas priority window. */
export const DEFAULT_WAKE_RETRY_MS = 1000;

const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Wait (bounded) for the page's own canvas to become ready for this task's
 * board. A main page already showing another board does not wait — that render
 * reads from disk, so it must neither wait for nor paint the current board.
 * If the page is showing the task's board but it is still loading after the
 * budget, fail with a readable error instead of rendering/capturing half a
 * state.
 */
export async function waitForTaskBoardReady({
  taskBoardId,
  getHeldBoardId,
  isApiReady,
  isEditable,
  signal,
  timeoutMs = 6000,
  pollMs = 50,
  sleep = defaultSleep,
  now = () => Date.now(),
} = {}) {
  if (!taskBoardId) return { waited: false, reason: "no-task-board" };
  const deadline = now() + timeoutMs;
  while (now() < deadline) {
    signal?.throwIfAborted();
    const held = typeof getHeldBoardId === "function" ? getHeldBoardId() : null;
    if (held && held !== taskBoardId) {
      // Another board is on the canvas: render/convert reads this board from disk.
      return { waited: true, reason: "other-board" };
    }
    if (held === taskBoardId
        && (typeof isApiReady !== "function" || isApiReady())
        && (typeof isEditable !== "function" || isEditable())) {
      return { waited: true, reason: "ready" };
    }
    await sleep(pollMs);
    signal?.throwIfAborted();
  }
  const held = typeof getHeldBoardId === "function" ? getHeldBoardId() : null;
  if (held === taskBoardId
      && ((typeof isApiReady === "function" && !isApiReady())
        || (typeof isEditable === "function" && !isEditable()))) {
    throw new Error(`画板「${taskBoardId}」还在加载或读取失败，未能及时渲染，请稍后重试`);
  }
  return { waited: true, reason: held === taskBoardId ? "ready" : "no-held-board" };
}

function defaultPageId() {
  try {
    if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
      return `p${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
    }
  } catch {
    /* fall through */
  }
  return `p${Math.random().toString(36).slice(2, 10)}${Date.now().toString(36)}`;
}

/**
 * Subscribe to `ui:taskWake` through the host's storage change channel.
 * Returns a disposer, or a no-op when the surface has no storage hook.
 */
export function subscribeTaskWake(hanaLike, callback) {
  const onChanged = hanaLike?.storage?.global?.onChanged;
  if (typeof onChanged !== "function") return () => {};
  const off = onChanged((keys) => {
    if (!Array.isArray(keys) || !keys.includes(TASK_WAKE_KEY)) return;
    try {
      callback?.();
    } catch {
      /* a wake listener must not break the host channel */
    }
  });
  return () => {
    try {
      off?.();
    } catch {
      /* best-effort */
    }
  };
}



export function taskOutcome(result, response) {
  if (response?.ok !== true && response?.ok !== false) {
    return { ok: false, status: "unconfirmed", reason: "finish-unconfirmed" };
  }
  if (response.ok && result?.ok === true) return { ok: true, status: "completed", reason: null };
  const rejected = response.rejected === true || ["lease-expired", "stale-lease", "already-completed", "not-running", "busy", "unknown-task",
    "board-mismatch", "card-mismatch", "page-mismatch", "invalid-card", "missing-fields"].includes(response.error);
  const status = rejected ? "rejected" : response.error === "expired" ? "expired" : "failed";
  const reason = response.reason || (status === "failed" && result?.reason) || response.error || "finish-rejected";
  return { ok: false, status, reason };
}

async function postJson(apiFetch, path, payload, signal) {
  if (typeof apiFetch !== "function") throw new Error("hana.api.fetch is unavailable");
  const res = await apiFetch(path, {
    method: "POST",
    signal,
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload),
  });
  if (!res || res.ok !== true) {
    let detail = "";
    try {
      detail = typeof res?.text === "function" ? await res.text() : "";
    } catch {
      /* ignore body read failure */
    }
    const error = new Error(`POST ${path} -> ${res?.status ?? "?"} ${String(detail).slice(0, 200)}`);
    error.status = res?.status;
    throw error;
  }
  let data;
  try {
    data = await res.json();
  } catch {
    throw new Error(`POST ${path} returned invalid JSON`);
  }
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    throw new Error(`POST ${path} returned an unexpected body`);
  }
  return data;
}

/**
 * Execute a render task through the existing `runRender` logic.
 * The returned value is the finish `result` verbatim.
 */
export async function executeRenderTask(task, deps = {}) {
  const { resolveScene, exportPng, deliver, heldBoardId, waitUntilReady } = deps;
  try {
    // Fonts and canvas readiness: rasterizing before they settle produces a
    // fallback face or a half-painted board. The task is passed so a cold main
    // page can wait for its own board without waiting for an unrelated one.
    await waitUntilReady?.(task);
    return await runRender({
      boardId: task?.boardId ?? null,
      scale: task?.scale ?? 1,
      ctx: { heldBoardId, resolveScene, exportPng, deliver },
    });
  } catch (error) {
    return {
      ok: false,
      reason: "page-error",
      error: String(error?.message || error).slice(0, 300),
    };
  }
}

/**
 * Execute a Mermaid task through the existing `runMermaidConversion`.
 *
 * The injected `save` never touches the backend: it captures only the elements
 * that conversion added (already positioned by `runMermaidConversion`) and
 * returns them with the verified `baseRev`. The backend performs the CAS and
 * refresh after `/tasks/finish`.
 */
export async function executeMermaidTask(task, deps = {}) {
  const { converters, loadBoard, guardMermaid } = deps;
  try {
    if (typeof guardMermaid === "function") {
      const guard = await guardMermaid(task);
      if (guard && guard.ok === false) {
        return {
          ok: false,
          reason: guard.reason || "blocked",
          error: guard.error || "画布当前状态不允许修改这块画板",
        };
      }
    }

    let existing = null;
    let loadedRev = null;
    let captured = null;
    let capturedFiles = null;
    let loaded = false;

    const load = async (boardId) => {
      const board = await loadBoard(boardId);
      if (!board) return null;
      if (task?.baseRev !== undefined && task?.baseRev !== null) {
        if (!Number.isSafeInteger(task.baseRev) || board.rev !== task.baseRev) {
          const error = new Error(
            `画板「${boardId}」版本已变化（任务基于 r${task.baseRev}，当前 r${board.rev}）`,
          );
          error.reason = "base-rev-mismatch";
          throw error;
        }
      }
      existing = Array.isArray(board.scene?.elements) ? board.scene.elements : [];
      loadedRev = board.rev;
      loaded = true;
      return board;
    };

    const save = async (scene) => {
      // Capture only the newly added elements. `runMermaidConversion` keeps
      // existing element references and appends translated produced elements
      // (or replaces with produced elements), so identity separates the two.
      const before = new Set(existing ?? []);
      captured = (Array.isArray(scene?.elements) ? scene.elements : [])
        .filter((element) => !before.has(element));
      const files = scene?.files;
      capturedFiles = files && typeof files === "object" && !Array.isArray(files) && Object.keys(files).length
        ? files
        : null;
      return { rev: loadedRev };
    };

    const outcome = await runMermaidConversion({
      boardId: task?.boardId,
      mermaid: task?.mermaid,
      mode: task?.mode,
      converters,
      load,
      save,
    });
    if (!outcome?.ok) {
      return {
        ok: false,
        reason: outcome?.reason || "mermaid-error",
        error: outcome?.error || "Mermaid 转换失败",
      };
    }
    if (!loaded) {
      return { ok: false, reason: "no-board", error: `场景 ${task?.boardId} 不存在` };
    }
    const elements = captured ?? [];
    const result = {
      ok: true,
      elements,
      baseRev: loadedRev,
    };
    // Optional keys only when they carry something: a native-only diagram keeps
    // the exact `{ ok, elements, baseRev }` shape earlier pages/tests rely on.
    if (capturedFiles) result.files = capturedFiles;
    if (elements.some((element) => element?.type === "image")) result.fallback = "image";
    return result;
  } catch (error) {
    return {
      ok: false,
      reason: error?.reason || "mermaid-error",
      error: String(error?.message || error).slice(0, 400),
    };
  }
}

/**
 * Install one page's task executor.
 *
 * Returns a disposer with `.kick()` and `.pageId` attached for tests/hosts that
 * want an explicit nudge. Callbacks read from `deps` at call time so a React
 * page can pass stable closures backed by refs without re-installing.
 */
export function installTaskExecutor(deps = {}) {
  const {
    role,
    apiFetch,
    getCardInstanceId = () => null,
    getHeldBoardId = () => null,
    subscribeWake,
    pollIntervalMs = DEFAULT_TASK_POLL_MS,
    pageIdFactory,
    loadBoard,
    converters,
    guardMermaid,
    waitUntilReady,
    resolveScene,
    exportPng,
    deliver,
    heldBoardId,
    onBinding,
    onFinished,
    onError,
    track,
    log = console,
    wakeRetryMs = DEFAULT_WAKE_RETRY_MS,
    requestTimeoutMs = 5000,
    executionTimeoutMs = 25000,
  } = deps;

  if (role !== "main" && role !== "preview") {
    throw new TypeError(`task executor role must be "main" or "preview"`);
  }
  const pageId = typeof deps.pageId === "string" && deps.pageId
    ? deps.pageId
    : (typeof pageIdFactory === "function" ? pageIdFactory() : defaultPageId());

  for (const ms of [requestTimeoutMs, executionTimeoutMs]) {
    if (!Number.isSafeInteger(ms) || ms < 1 || ms > 2147483647) throw new RangeError("invalid task timeout");
  }
  const lifetime = new AbortController();
  const post = (path, payload) => bounded(lifetime.signal, requestTimeoutMs,
    signal => postJson(apiFetch, path, payload, signal));
  let disposed = false;
  let busy = false;
  let rerun = false;
  let rerunOpts = null;
  let timer = null;
  let offWake = null;
  let wakeRetryTimer = null;

  const clearWakeRetry = () => {
    if (wakeRetryTimer !== null) {
      clearTimeout(wakeRetryTimer);
      wakeRetryTimer = null;
    }
  };
  const scheduleWakeRetry = () => {
    if (disposed || wakeRetryTimer !== null) return;
    wakeRetryTimer = setTimeout(() => {
      wakeRetryTimer = null;
      if (!disposed) void kick({ source: "wake-retry" });
    }, wakeRetryMs);
    wakeRetryTimer?.unref?.();
  };

  const report = (phase, error, extra = {}) => {
    if (disposed) return;
    try {
      log?.warn?.(`[excalidraw] task ${phase} failed:`, error?.message || error);
    } catch {
      /* logging must not break the loop */
    }
    try {
      onError?.({ phase, error, ...extra });
    } catch {
      /* reporter failure is non-fatal */
    }
  };

  const read = (fn, fallback = null) => {
    try {
      return typeof fn === "function" ? fn() : fallback;
    } catch {
      return fallback;
    }
  };

  const effectiveHeldBoardId = typeof heldBoardId === "function"
    ? heldBoardId
    : () => read(getHeldBoardId, null);

  const execute = (task, signal) => {
    const guard = (fn, withSignal = false) => typeof fn !== "function" ? fn : (...args) => {
      signal.throwIfAborted();
      return withSignal ? fn(...args, signal) : fn(...args);
    };
    if (task?.type === "render") {
      return executeRenderTask(task, {
        resolveScene: guard(resolveScene, true),
        exportPng: guard(exportPng),
        deliver: guard(deliver, true),
        heldBoardId: guard(effectiveHeldBoardId),
        waitUntilReady: guard(waitUntilReady, true),
      });
    }
    if (task?.type === "mermaid") {
      return executeMermaidTask(task, {
        converters: { parse: guard(converters?.parse), toElements: guard(converters?.toElements) },
        loadBoard: guard(loadBoard, true),
        guardMermaid: guard(guardMermaid),
      });
    }
    return Promise.resolve({
      ok: false,
      reason: "unknown-task",
      error: `未知任务类型：${String(task?.type)}`,
    });
  };

  const runCycle = async (options = {}) => {
    if (disposed || busy) return;
    busy = true;
    try {
      const cardInstanceId = read(getCardInstanceId, null);
      const heldBoardIdAtClaim = read(getHeldBoardId, null);
      let claim;
      try {
        claim = await post("/tasks/claim", {
          pageId,
          cardInstanceId,
          role,
          heldBoardId: heldBoardIdAtClaim,
        });
      } catch (error) {
        report("claim", error);
        return;
      }
      if (disposed) return;

      const binding = claim.binding ?? null;
      if (binding) {
        try {
          await bounded(lifetime.signal, requestTimeoutMs,
            signal => onBinding?.(binding, { role, pageId, cardInstanceId, signal }));
        } catch (error) {
          report("binding", error);
        }
      }

      if (disposed) return;
      const task = claim.task;
      if (!task || typeof task !== "object" || !task.taskId) {
        // A wake that lost the backend's short main-canvas priority window gets
        // exactly one delayed re-claim. A retry that still finds nothing is not
        // re-armed; only a new wake (or the low-frequency poll) tries again.
        if (options.source === "wake") scheduleWakeRetry();
        return;
      }

      let result;
      try {
        result = await bounded(lifetime.signal, executionTimeoutMs, signal => execute(task, signal));
      } catch (error) {
        if (disposed) return;
        if (error?.name === "TimeoutError") {
          // Do not terminalize a hung runner. Lease expiry allows a fresh claim.
          report("execute", error, { taskId: task.taskId });
          return;
        }
        result = {
          ok: false,
          reason: "page-error",
          error: String(error?.message || error).slice(0, 300),
        };
      }

      if (disposed) return;
      const payload = { taskId: task.taskId, lease: task.lease, pageId, cardInstanceId, boardId: task.boardId, result };
      let response = null;
      // Only finish is idempotent for this lease. Never repeat execution on a lost acknowledgement.
      for (let attempt = 0; attempt < 2 && !disposed; attempt++) {
        try {
          response = await post("/tasks/finish", payload);
          if (typeof response.ok !== "boolean") throw new Error("无效任务确认");
          break;
        } catch (error) {
          if (attempt === 0 && error?.name === "TimeoutError") continue;
          if (error?.status >= 400 && error.status < 500 && error.status !== 408) {
            response = { ok: false, error: `http-${error.status}`, rejected: true };
          }
          report("finish", error, { taskId: task.taskId });
          break;
        }
      }
      if (disposed) return;
      const outcome = taskOutcome(result, response);
      const event = {
        completed: "board:task-finished", failed: "board:task-failed", expired: "board:task-expired",
        rejected: "board:task-rejected", unconfirmed: "board:task-unconfirmed",
      }[outcome.status];
      try {
        const tracked = track?.(event, { taskId: task.taskId, type: task.type, boardId: task.boardId, ...outcome });
        Promise.resolve(tracked).catch(error => report("track", error, { taskId: task.taskId }));
      } catch (error) {
        report("track", error, { taskId: task.taskId });
      }
      if (!disposed && onFinished) {
        try {
          await bounded(lifetime.signal, requestTimeoutMs, signal =>
            onFinished({ task, result, response, outcome, pageId, cardInstanceId, signal }));
        } catch (error) {
          report("finished", error, { taskId: task.taskId });
        }
      }
    } finally {
      busy = false;
      if (!disposed && rerun) {
        rerun = false;
        const nextOpts = rerunOpts;
        rerunOpts = null;
        Promise.resolve().then(() => { void kick(nextOpts ?? {}); });
      }
    }
  };

  const kick = (options = {}) => {
    if (disposed) return Promise.resolve();
    if (busy) {
      rerun = true;
      rerunOpts = options;
      return Promise.resolve();
    }
    return runCycle(options);
  };

  // Wake signal first, then the low-frequency fallback poll.
  try {
    offWake = subscribeWake?.(() => { void kick({ source: "wake" }); }) ?? null;
  } catch (error) {
    report("wake", error);
  }
  if (Number.isFinite(pollIntervalMs) && pollIntervalMs > 0) {
    timer = setInterval(() => { void kick({ source: "poll" }); }, pollIntervalMs);
    timer?.unref?.();
  }
  // Common case: a task is already waiting when the page mounts.
  void kick({ source: "mount" });

  const dispose = () => {
    if (disposed) return;
    disposed = true;
    lifetime.abort();
    rerun = false;
    rerunOpts = null;
    clearWakeRetry();
    if (timer !== null) {
      clearInterval(timer);
      timer = null;
    }
    try {
      offWake?.();
    } catch {
      /* best-effort */
    }
    offWake = null;
  };
  dispose.kick = kick;
  dispose.pageId = pageId;
  dispose.isBusy = () => busy;
  return dispose;
}
