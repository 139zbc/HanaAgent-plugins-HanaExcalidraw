// IndexedDB stores image-bearing drafts without localStorage's small quota.

const DB_NAME = 'hana-excalidraw-drafts';
// Version 1 had only the `drafts` store; version 2 adds the `boardId` index so
// `list` can query one board through the index instead of scanning every draft.
const DB_VERSION = 2;
const STORE_NAME = 'drafts';
const BOARD_INDEX = 'boardId';

/**
 * What a draft record actually persists.
 *
 * `snapshot` is a comparison baseline that only ever matters to a live session,
 * and it references every image's data URL. Storing it would clone a second full
 * copy of the board's image bytes into every draft write — on a 40 MiB board
 * that roughly doubled what a keystroke wrote. `restoreDraft` rebuilds it.
 *
 * A `signature` string from an older version is dropped for the same reason.
 */
function persistable(draft) {
  const { snapshot, signature, ...rest } = draft;
  return rest;
}

export function createDraftStore(indexedDB = globalThis.indexedDB) {
  let database;
  let tail = Promise.resolve();
  /**
   * The newest queued `put`, while it has not begun executing.
   *
   * Typing fires `put` faster than a large transaction finishes, and every one of
   * those queued writes would store the whole draft while only the last one is
   * ever read back. So a `put` for the same record (`boardId:owner`) that lands
   * while the previous one is still waiting behind the queue replaces that
   * waiting write's payload instead of adding a transaction — no debounce, the
   * write still starts as soon as the queue reaches it.
   *
   * Only a trailing, not-yet-started `put` is ever replaced. Once it starts
   * executing its payload is fixed; and any read, delete or write for another
   * record is a boundary that closes the window, so ordering is exactly the one
   * callers made.
   */
  let trailingPut = null;

  /**
   * Opens (and upgrades, if needed) the drafts database and caches the handle.
   *
   * Upgrade 1 → 2 creates the `boardId` index on the existing store (or on a
   * freshly created store) without touching stored drafts.
   *
   * Nothing is cached on failure: `database` is cleared again so the next call
   * retries. A `versionchange` (another window upgrading the database) closes the
   * connection and clears the cache the same way. `blocked` rejects the pending
   * open so the caller can retry; if that blocked request still succeeds later,
   * its late connection is closed instead of being handed out.
   */
  const open = () => {
    if (database) return database;
    if (!indexedDB) return Promise.reject(new Error('当前页面不支持本地草稿存储'));
    let request;
    try {
      request = indexedDB.open(DB_NAME, DB_VERSION);
    } catch (err) {
      return Promise.reject(err);
    }
    let entry = null;
    const promise = new Promise((resolve, reject) => {
      let settled = false;
      const forget = (db) => {
        try { db?.close?.(); } catch {}
        if (entry && database === entry.promise) database = undefined;
      };
      const fail = (err) => {
        if (settled) return;
        settled = true;
        if (entry && database === entry.promise) database = undefined;
        reject(err ?? new Error('打开本地草稿数据库失败'));
      };
      request.onupgradeneeded = () => {
        try {
          const db = request.result;
          const store = db.objectStoreNames.contains(STORE_NAME)
            ? request.transaction.objectStore(STORE_NAME)
            : db.createObjectStore(STORE_NAME, { keyPath: 'key' });
          if (!store.indexNames.contains(BOARD_INDEX)) {
            store.createIndex(BOARD_INDEX, BOARD_INDEX, { unique: false });
          }
        } catch (err) {
          // Rejecting alone could commit version 2 without its index.
          try { request.transaction?.abort(); } catch { /* already aborted */ }
          fail(err);
        }
      };
      request.onsuccess = () => {
        const db = request.result;
        if (settled) {
          forget(db);
          return;
        }
        settled = true;
        db.onversionchange = () => { forget(db); };
        db.onclose = () => {
          if (entry && database === entry.promise) database = undefined;
        };
        resolve(db);
      };
      request.onerror = () => fail(request.error);
      request.onblocked = () => fail(new Error('本地草稿数据库被其他窗口占用，稍后重试'));
    });
    entry = { promise };
    database = promise;
    return promise;
  };

  const schedule = (mode, action, onStart) => {
    const operation = tail.catch(() => {}).then(async () => {
      // The operation has started: a later `put` must not replace this payload,
      // and a failure below must not leave a dead entry reachable as `trailingPut`.
      onStart?.();
      const opening = open();
      const db = await opening;
      return new Promise((resolve, reject) => {
        let tx;
        try {
          tx = db.transaction(STORE_NAME, mode);
        } catch (err) {
          // The cached connection was closed from under us (versionchange, browser
          // close): drop it so the next call opens a fresh one.
          if ((err?.name === 'InvalidStateError' || err?.name === 'NotFoundError')
            && database === opening) database = undefined;
          reject(err);
          return;
        }
        const request = action(tx.objectStore(STORE_NAME));
        tx.oncomplete = () => resolve(request.result);
        tx.onerror = () => reject(tx.error);
        tx.onabort = () => reject(tx.error ?? new Error('草稿事务中止'));
      });
    });
    tail = operation;
    return operation;
  };

  return {
    put(draft, owner) {
      const key = `${draft.boardId}:${owner}`;
      if (trailingPut && trailingPut.key === key) {
        // Same record, previous write still waiting: it writes this draft instead,
        // and both calls settle with the one real transaction's result.
        trailingPut.latest = draft;
        return trailingPut.operation;
      }
      const entry = { key, latest: draft, operation: null };
      trailingPut = entry;
      entry.operation = schedule('readwrite', (store) => (
        // The transaction is being created with `entry.latest` read here, at
        // execution time — so `at` is when the write really happens, and nothing
        // can swap the payload underneath a running transaction.
        store.put({ ...persistable(entry.latest), owner, key, at: Date.now() })
      ), () => {
        if (trailingPut === entry) trailingPut = null;
      });
      return entry.operation;
    },
    remove(boardId, owner) {
      trailingPut = null;
      return schedule('readwrite', (store) => store.delete(`${boardId}:${owner}`));
    },
    removeSnapshot(draft) {
      trailingPut = null;
      return schedule('readwrite', (store) => {
        const request = store.get(draft.key);
        request.onsuccess = () => {
          const current = request.result;
          if (current?.at === draft.at && current?.sequence === draft.sequence) store.delete(draft.key);
        };
        return request;
      });
    },
    async list(boardId) {
      trailingPut = null;
      const drafts = await schedule('readonly', (store) => store.index(BOARD_INDEX).getAll(boardId));
      return drafts.sort((a,b) => b.at-a.at);
    },
  };
}
