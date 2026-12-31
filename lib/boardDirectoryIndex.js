/**
 * Per-directory, process-local index state for the board store.
 *
 * Every map here is keyed by the boards directory (`boardsDir`), so two stores
 * pointing at different data directories never share a cache. The state is an
 * optimisation and a memory of the last scan only: the directory listing and the
 * external ledger stay authoritative.
 *
 * This module sits below `boardStore.js` and must not import it — the store
 * imports these accessors, never the other way round.
 */

/* ------------------------------------------------------------------ *
 * Where boards live
 * ------------------------------------------------------------------ */

export function boardsDir(sdk) {
  const base = String(sdk?.dataDir ?? "").replace(/[\\/]+$/, "");
  if (!base) throw new Error("sdk.dataDir is required to locate the boards folder");
  return `${base}/boards`;
}

/* ------------------------------------------------------------------ *
 * Directory index state
 * ------------------------------------------------------------------ */

// The store owns the cache lifetime, including when a new store is loaded
// against the same directory during recovery.
export function createDirectoryIndexes() {
  /**
   * `id -> filename`, a cache.
   *
   * Purely an optimisation: a miss re-scans the directory, so a stale entry (the
   * file was renamed outside the app) costs one extra scan rather than a wrong
   * answer. Nothing but the directory listing is authoritative.
   */
  const fileIndexes = new Map();
  function directoryIndex(sdk) {
    const dir = boardsDir(sdk);
    if (!fileIndexes.has(dir)) fileIndexes.set(dir, new Map());
    return fileIndexes.get(dir);
  }

  /** filename -> assigned internal id + the file identity it was assigned to. */
  const identityIndexes = new Map();
  function identityIndex(sdk) {
    const dir = boardsDir(sdk);
    if (!identityIndexes.has(dir)) identityIndexes.set(dir, new Map());
    return identityIndexes.get(dir);
  }

  /** ids that currently correspond to more than one file on disk. */
  const duplicateIdsIndex = new Map();
  /** The ambiguous ids recorded by the last scan of this directory, or undefined. */
  function duplicateIds(sdk) {
    return duplicateIdsIndex.get(boardsDir(sdk));
  }
  function setDuplicateIds(sdk, ambiguous) {
    duplicateIdsIndex.set(boardsDir(sdk), ambiguous);
  }

  /** Process-local retired ids: keeps replacements from reusing old ids even when
   * the ledger is temporarily unreadable and cannot persist this scan. */
  const retiredIdsIndex = new Map();
  function retiredIdSet(sdk) {
    const dir = boardsDir(sdk);
    if (!retiredIdsIndex.has(dir)) retiredIdsIndex.set(dir, new Set());
    return retiredIdsIndex.get(dir);
  }

  /** The `.excalidraw` names the last scan listed, or undefined before any scan. */
  const listedNamesIndex = new Map();
  function listedNames(sdk) {
    return listedNamesIndex.get(boardsDir(sdk));
  }
  function markListedNames(sdk, names) {
    listedNamesIndex.set(boardsDir(sdk), new Set(names));
  }
  function clearListedNames(sdk) {
    listedNamesIndex.delete(boardsDir(sdk));
  }

  return { clearListedNames, directoryIndex, duplicateIds, identityIndex,
    listedNames, markListedNames, retiredIdSet, setDuplicateIds };
}
