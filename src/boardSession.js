import { sceneFiles, filesSnapshot, sameFilesSnapshot, COMPLETE_RESOURCES } from '../lib/boardFiles.js';

// Bookkeeping Excalidraw rewrites on its own; a difference in these alone is not
// an edit to the drawing.
const IGNORED_FIELDS = new Set(['version', 'versionNonce', 'updated', 'index']);

function stable(value) {
  if (Array.isArray(value)) return value.map(stable);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.keys(value).sort().map((key) => [key, stable(value[key])]));
}

/**
 * The part of a scene's fingerprint that does not include image bytes.
 *
 * Cheap by construction: elements and the three persisted appState fields, with
 * the editor's own bookkeeping keys dropped and object keys sorted so that the
 * same scene read from a file and from the live editor produces the same string.
 */
export function elementsSignature(elements = [], appState = {}) {
  return JSON.stringify(stable({
    elements: elements.filter((e) => !e.isDeleted).map((el) => Object.fromEntries(
      Object.entries(el).filter(([key]) => !IGNORED_FIELDS.has(key)),
    )),
    appState: Object.fromEntries(['viewBackgroundColor', 'gridSize', 'gridStep']
      .filter((key) => appState[key] !== undefined).map((key) => [key, appState[key]])),
  }));
}

/**
 * A scene's fingerprint, split in two so the expensive half can be reused.
 *
 * `elements` is a short string. `files` is a `filesSnapshot` array that only
 * references the data URL strings, so building it copies nothing.
 *
 * The split is the whole fix for issue #1. A single combined string forced every
 * change check to serialise all image bytes: on a board with ~40 MiB of embedded
 * images, typing one character cost ~60 ms on the synchronous `onChange` path,
 * and so did handing back an unchanged scene.
 */
function takeSnapshot(elements, appState, files) {
  const scoped = sceneFiles(elements, files);
  return {
    scoped,
    snapshot: { elements: elementsSignature(elements, appState), files: filesSnapshot(scoped) },
  };
}

/** Field-by-field, because a fresh object is never `===` an equal one. */
function sameSnapshot(a, b) {
  if (!a || !b) return false;
  return a.elements === b.elements && sameFilesSnapshot(a.files, b.files);
}

/**
 * Whether a remote board read for "take theirs" may still be adopted.
 *
 * `takeRemote` records `lease` and `draft` (the draft object, by identity) before
 * it awaits the read, and asks this on return. That read is a round trip the user
 * keeps drawing during; a draft captured since the click is newer than the
 * conflict being resolved, and adopting the remote scene now would repaint over
 * those strokes and delete the stored copy that was their only backup. A save in
 * flight is the other half: adopting while it lands would leave two writes racing
 * for one revision. Conflict cleared in the meantime means this click has already
 * been answered.
 */
export function canTakeRemote(state, lease, draft) {
  return state.conflict === true
    && state.saving === null
    && state.draft === draft
    && lease.boardId === state.boardId
    && lease.generation === state.generation;
}

export function createBoardSession(save) {
  const state = {
    boardId: null, rev: 0, generation: 0, draft: null, conflict: false,
    saving: null, baseline: null, sequence: 0, stamp: null,
  };
  const session = {
    state,
    lease() { return { boardId: state.boardId, generation: state.generation }; },
    valid(lease) { return lease.boardId === state.boardId && lease.generation === state.generation; },
    invalidate() { state.generation++; },
    detach() {
      state.generation++;
      state.boardId = null;
      state.rev = 0;
      state.draft = null;
      state.conflict = false;
      state.baseline = null;
      state.stamp = null;
    },
    dirty() { return Boolean(state.draft || state.saving || state.conflict); },
    /**
     * Take a board read from disk as the one on the canvas.
     *
     * `stamp` (1.5.5) is the file stamp that came with that exact board object.
     * It only certifies a file version while the revision on the canvas is
     * unchanged: a save bumps the revision and the old stamp stops matching, so
     * a later conditional pull refreshes it instead of claiming the wrong file.
     */
    adopt(board, stamp = null) {
      state.generation++;
      state.boardId = board.id;
      state.rev = board.rev;
      state.stamp = typeof stamp === 'string' && stamp ? stamp : null;
      state.baseline = takeSnapshot(board.scene.elements, board.scene.appState, board.scene.files).snapshot;
      state.draft = null;
      state.conflict = false;
    },
    /** Replace the held stamp without touching the canvas (same content, new file). */
    refreshStamp(stamp) {
      if (typeof stamp !== 'string' || !stamp) return false;
      state.stamp = stamp;
      return true;
    },
    /** Whether a board read from disk says exactly what the canvas is based on. */
    sameAsBaseline(board) {
      if (!board?.scene || !state.baseline) return false;
      const { snapshot } = takeSnapshot(board.scene.elements ?? [], board.scene.appState ?? {}, board.scene.files ?? {});
      return sameSnapshot(snapshot, state.baseline);
    },
    // Called after Excalidraw normalizes a programmatically applied scene.
    setBaseline(elements, appState, files) {
      state.baseline = takeSnapshot(elements, appState, files).snapshot;
    },
    /**
     * Re-adopt a draft that came back from storage.
     *
     * A persisted draft carries no fingerprint — `signature` used to be written
     * into IndexedDB alongside the image bytes, which doubled what every draft
     * write stored for a value that is purely a comparison baseline. So the
     * fingerprint is rebuilt here from the draft's own content.
     *
     * A `signature` left over from an older version is ignored rather than
     * compared: it is a string, and the baseline is now an object, so mixing the
     * two representations would make every comparison answer wrongly.
     */
    restoreDraft(draft) {
      const { snapshot } = takeSnapshot(draft.elements, draft.appState, draft.files);
      // A stored draft keeps the sequence it was written with (`removeSnapshot`
      // matches on it), but the session counter may still be behind it after a
      // reload. Lift the counter to the restored value so the next edit captured
      // gets a strictly later sequence rather than restarting from 1.
      const sequence = Number.isFinite(draft.sequence) ? draft.sequence : ++state.sequence;
      state.sequence = Math.max(state.sequence, sequence);
      state.draft = {
        boardId: draft.boardId ?? state.boardId,
        baseRev: draft.baseRev ?? state.rev,
        elements: draft.elements,
        appState: draft.appState,
        files: draft.files,
        snapshot,
        sequence,
      };
      return state.draft;
    },
    recoverConflict(draft) {
      if (draft.boardId !== state.boardId || session.dirty()) throw new Error('画板已切换或存在待保存编辑');
      const restored = session.restoreDraft(draft);
      state.conflict = true;
      return restored;
    },
    // Advance only the draft that was actually sent, never later edits.
    finishSave(draft, rev) {
      if (!Number.isSafeInteger(rev) || rev < 0) throw new Error('保存响应缺少有效的修订号');
      if (draft.boardId !== state.boardId) return false;
      state.generation++;
      state.rev = rev;
      state.conflict = false;
      state.baseline = draft.snapshot;
      if (state.draft === draft) state.draft = null;
      else if (state.draft) state.draft = { ...state.draft, baseRev: rev };
      return true;
    },
    capture(elements, appState, files = {}) {
      if (!state.boardId) return false;
      const { scoped, snapshot } = takeSnapshot(elements, appState, files);
      // A draft with no fingerprint cannot be compared against, so it counts as a
      // change. Wrong in the direction of one extra save, never a lost one.
      const current = state.draft ? state.draft.snapshot : state.baseline;
      if (current && sameSnapshot(snapshot, current)) return false;
      state.draft = { boardId: state.boardId, baseRev: state.draft?.baseRev ?? state.rev,
        elements, appState,
        // Keep captured image values stable if the editor mutates a file before save.
        files: Object.fromEntries(Object.entries(scoped).map(([id, file]) => [id, { ...file }])),
        snapshot, sequence: ++state.sequence };
      return true;
    },
    remote(board, lease, { sameRev = false } = {}) {
      if (!session.valid(lease)) return 'stale';
      if (board.rev < state.rev) return 'stale';
      // Same revision normally means "what we already show". `sameRev` says the
      // caller has proof of a different file under that revision (1.5.5), so the
      // board goes on to the conflict gate instead of being dropped here.
      if (board.rev === state.rev && state.boardId !== null && !sameRev) return 'unchanged';
      if (session.dirty()) { state.conflict = true; return 'conflict'; }
      return 'accepted';
    },
    async flush() {
      if (state.saving) {
        const result = await state.saving;
        if (!result.ok) return result;
        return session.flush();
      }
      if (state.conflict) return { ok: false, kind: 'conflict' };
      const draft = state.draft;
      if (!draft) return { ok: true, kind: 'clean' };
      const operation = (async () => {
        try {
          // The editor's `files` is its whole resource set, and it says so
          // explicitly: a referenced image absent from it must not be refilled
          // from the board on disk.
          const result = await save({ elements: draft.elements, appState: draft.appState, files: draft.files },
            draft.boardId, 'user', draft.baseRev, { resources: COMPLETE_RESOURCES });
          if (state.boardId !== draft.boardId) return { ok: true, kind: 'detached' };
          const rev = result?.rev;
          session.finishSave(draft, rev);
          return { ok: true, kind: 'saved', rev, boardId: draft.boardId };
        } catch (error) {
          if (state.boardId === draft.boardId && error?.status === 409) state.conflict = true;
          return { ok: false, kind: error?.status === 409 ? 'conflict' : 'failed', error };
        }
      })();
      state.saving = operation;
      try { return await operation; }
      finally { state.saving = null; }
    },
  };
  return session;
}
