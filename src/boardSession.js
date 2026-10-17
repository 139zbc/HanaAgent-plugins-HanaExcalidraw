import { sceneFiles, filesSignature } from '../lib/boardFiles.js';

// Owns one editable canvas. Drafts retain the revision they were captured from.
export function sceneSignature(elements, appState = {}, files = {}) {
  const ignored = new Set(['version', 'versionNonce', 'updated', 'index']);
  const stable = (value) => {
    if (Array.isArray(value)) return value.map(stable);
    if (!value || typeof value !== 'object') return value;
    return Object.fromEntries(Object.keys(value).sort().map((key) => [key, stable(value[key])]));
  };
  return JSON.stringify(stable({
    files: filesSignature(sceneFiles(elements, files)),
    elements: elements.filter((e) => !e.isDeleted).map((el) => Object.fromEntries(
      Object.entries(el).filter(([key]) => !ignored.has(key)),
    )),
    appState: Object.fromEntries(['viewBackgroundColor', 'gridSize', 'gridStep']
      .filter((key) => appState[key] !== undefined).map((key) => [key, appState[key]])),
  }));
}

export function createBoardSession(save) {
  const state = {
    boardId: null, rev: 0, generation: 0, draft: null, conflict: false,
    saving: null, baseline: null, sequence: 0,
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
    },
    dirty() { return Boolean(state.draft || state.saving || state.conflict); },
    adopt(board) {
      state.generation++;
      state.boardId = board.id;
      state.rev = board.rev;
      state.baseline = sceneSignature(board.scene.elements, board.scene.appState, board.scene.files);
      state.draft = null;
      state.conflict = false;
    },
    // Called after Excalidraw normalizes a programmatically applied scene.
    baseline(elements, appState, files) { state.baseline = sceneSignature(elements, appState, files); },
    capture(elements, appState, files = {}) {
      if (!state.boardId) return false;
      files = sceneFiles(elements, files);
      const signature = sceneSignature(elements, appState, files);
      if (signature === (state.draft?.signature ?? state.baseline)) return false;
      state.draft = { boardId: state.boardId, baseRev: state.draft?.baseRev ?? state.rev,
        elements, appState, files, signature, sequence: ++state.sequence };
      return true;
    },
    remote(board, lease) {
      if (!session.valid(lease)) return 'stale';
      if (board.rev < state.rev) return 'stale';
      if (board.rev === state.rev && state.boardId !== null) return 'unchanged';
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
          const result = await save({ elements: draft.elements, appState: draft.appState, files: draft.files },
            draft.boardId, 'user', draft.baseRev);
          if (state.boardId !== draft.boardId) return { ok: true, kind: 'detached' };
          state.generation++;
          state.rev = result.rev;
          state.baseline = draft.signature;
          if (state.draft === draft) state.draft = null;
          else if (state.draft) state.draft = { ...state.draft, baseRev: result.rev };
          return { ok: true, kind: 'saved', rev: result.rev, boardId: draft.boardId };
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
