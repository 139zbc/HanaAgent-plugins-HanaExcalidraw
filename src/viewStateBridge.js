import { isSafePreviewBoardId } from "./previewChoice.js";

/**
 * Preview view-state recovery (`hana.viewState`, Hana >= 0.1027.0).
 *
 * A card runs in two independent slots — docked (`compact`) and detached — and
 * each remembers its own UI placement. The only thing this module keeps there is
 * which board the preview is showing: a UI selection, never board content,
 * task permission, tokens or credentials.
 *
 * `hana.viewState.enable()` returns a handle bound to the document/namespace
 * captured at that call. Every get/set/release uses that captured target, and
 * `set` is compare-and-set on `expectedRevision`. The SDK gives no cross-slot
 * reader: a handle exposes only its own slot's `initial` snapshot and rejects a
 * namespace change, so this module never attempts to read the other slot.
 *
 * Unsupported surfaces (old hosts, non-verified stream cards, isolated creator
 * surfaces) reject `enable()` or lack the API. That is reported as an ordinary
 * result so the preview keeps its storage/route/binding/picker fallbacks.
 */

/**
 * Pull a safe board id out of a view-state snapshot.
 * Anything else in the UI snapshot is ignored.
 */
export function boardIdFromViewStateSnapshot(snapshot) {
  const state = snapshot?.state;
  if (!state || typeof state !== "object" || Array.isArray(state)) return null;
  return isSafePreviewBoardId(state.boardId) ? state.boardId : null;
}

/**
 * Small lifecycle owner for one view-state handle.
 *
 * `start()` enables once and returns `{ ok, boardId, viewKind, revision }` (or
 * an unsupported/failure result). `remember(boardId)` performs the CAS `set`,
 * `dispose()` releases the handle. A handle that arrives after dispose, or a
 * failed set, is released and stops accepting further writes.
 */
export function createViewStateKeeper({ viewState, onRestore, onError } = {}) {
  let disposed = false;
  let stopped = false;
  let handle = null;
  let revision = 0;
  let started = false;
  let startPromise = null;

  const report = (phase, error, extra = {}) => {
    try {
      onError?.({ phase, error, ...extra });
    } catch {
      /* an error reporter must not take the page down */
    }
  };

  const releaseHandle = async (h, why) => {
    if (!h || typeof h.release !== "function") return;
    try {
      await h.release();
    } catch (error) {
      report("release", error, { why });
    }
  };

  const dropHandle = (why) => {
    const h = handle;
    handle = null;
    if (why !== "dispose" && why !== "late") stopped = true;
    return h;
  };

  const start = (options = {}) => {
    if (startPromise) return startPromise;
    startPromise = (async () => {
      started = true;
      if (typeof viewState?.enable !== "function") {
        return { ok: false, reason: "unsupported" };
      }
      let h;
      try {
        h = await viewState.enable(options);
      } catch (error) {
        if (!disposed) report("enable", error);
        return {
          ok: false,
          reason: "unavailable",
          error: String(error?.message || error),
        };
      }
      if (!h || typeof h.set !== "function" || !h.initial) {
        if (h) await releaseHandle(h, "invalid");
        return { ok: false, reason: "unsupported" };
      }
      if (disposed) {
        await releaseHandle(h, "late");
        return { ok: false, reason: "disposed" };
      }
      handle = h;
      revision = Number.isSafeInteger(h.initial.revision) ? h.initial.revision : 0;
      try {
        h.signal?.addEventListener?.("abort", () => {
          if (handle === h) {
            handle = null;
            stopped = true;
          }
        });
      } catch {
        /* optional signal surface */
      }
      const boardId = boardIdFromViewStateSnapshot(h.initial);
      const viewKind = h.initial.viewKind === "detached" ? "detached"
        : h.initial.viewKind === "compact" ? "compact" : null;
      if (boardId) {
        try {
          await onRestore?.(boardId, { viewKind, revision });
        } catch (error) {
          report("restore", error, { boardId });
        }
      }
      return { ok: true, boardId, viewKind, revision };
    })();
    return startPromise;
  };

  const remember = async (boardId) => {
    if (!isSafePreviewBoardId(boardId)) return { ok: false, reason: "invalid-board" };
    if (disposed || stopped) return { ok: false, reason: "stopped" };
    if (!handle || handle.signal?.aborted) return { ok: false, reason: "unsupported" };
    const h = handle;
    try {
      const saved = await h.set({
        expectedRevision: revision,
        state: { boardId },
      });
      if (disposed || handle !== h || h.signal?.aborted) {
        return { ok: false, reason: "stale" };
      }
      if (Number.isSafeInteger(saved?.revision)) revision = saved.revision;
      return { ok: true, revision };
    } catch (error) {
      // Stop writing through this handle and release it rather than retrying a
      // stale or rejected namespace. Another slot keeps its own handle.
      if (handle === h) dropHandle("error");
      if (!disposed) report("set", error, { boardId });
      await releaseHandle(h, "error");
      return {
        ok: false,
        reason: "error",
        error: String(error?.message || error),
      };
    }
  };

  const dispose = () => {
    if (disposed) return;
    disposed = true;
    const h = dropHandle("dispose");
    if (h) void releaseHandle(h, "dispose");
  };

  return {
    start,
    remember,
    dispose,
    get supported() {
      return started && !disposed && !stopped && Boolean(handle) && !handle.signal?.aborted;
    },
    get revision() {
      return revision;
    },
  };
}
