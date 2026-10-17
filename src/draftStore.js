// IndexedDB stores image-bearing drafts without localStorage's small quota.
export function createDraftStore(indexedDB = globalThis.indexedDB) {
  let database;
  let tail = Promise.resolve();
  const open = () => database ??= new Promise((resolve, reject) => {
    if (!indexedDB) return reject(new Error('当前页面不支持本地草稿存储'));
    const request = indexedDB.open('hana-excalidraw-drafts', 1);
    request.onupgradeneeded = () => request.result.createObjectStore('drafts', { keyPath: 'key' });
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  const run = (mode, action) => {
    const operation = tail.catch(() => {}).then(async () => {
      const db = await open();
      return new Promise((resolve, reject) => {
        const tx = db.transaction('drafts', mode);
        const request = action(tx.objectStore('drafts'));
        tx.oncomplete = () => resolve(request.result);
        tx.onerror = () => reject(tx.error);
        tx.onabort = () => reject(tx.error ?? new Error('草稿事务中止'));
      });
    });
    tail = operation;
    return operation;
  };
  return {
    put(draft, owner) { return run('readwrite', (store) => store.put({ ...draft, owner, key: `${draft.boardId}:${owner}`, at: Date.now() })); },
    remove(boardId, owner) { return run('readwrite', (store) => store.delete(`${boardId}:${owner}`)); },
    removeSnapshot(draft) {
      return run('readwrite', (store) => {
        const request = store.get(draft.key);
        request.onsuccess = () => {
          const current = request.result;
          if (current?.at === draft.at && current?.sequence === draft.sequence) store.delete(draft.key);
        };
        return request;
      });
    },
    async list(boardId) { return (await run('readonly', (store) => store.getAll())).filter((d) => d.boardId === boardId).sort((a,b) => b.at-a.at); },
  };
}
