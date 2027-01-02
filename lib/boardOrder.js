import { flushExternalLedger, markExternalLedgerDirty } from './externalIdentity.js';

// Explicit positions survive edits. Older documents fall back to timestamps and ID.
export function compareBoardOrder(a, b) {
  for (const key of ['order', 'createdAt', 'updatedAt']) {
    const fallback = key === 'order' ? Infinity : 0;
    const x = Number.isFinite(a[key]) ? a[key] : fallback;
    const y = Number.isFinite(b[key]) ? b[key] : fallback;
    if (x !== y) return x - y;
  }
  return a.id === b.id ? 0 : a.id < b.id ? -1 : 1;
}

export function newestByBoardId(entries, getBoard) {
  const byId = new Map();
  for (const entry of entries) {
    const board = getBoard(entry);
    const previous = byId.get(board.id);
    const time = previous && getBoard(previous).updatedAt;
    if (!previous || board.updatedAt > time || (board.updatedAt === time && entry.name < previous.name)) {
      byId.set(board.id, entry);
    }
  }
  return byId;
}

// Roll back just our order values. Other pending identity changes must survive.
export async function saveExternalOrder(dataDir, ledger, changes) {
  const previous = changes.map(({ row }) => Object.hasOwn(ledger.orders, row.id) ? ledger.orders[row.id] : undefined);
  for (const { row, i } of changes) ledger.orders[row.id] = i;
  markExternalLedgerDirty(dataDir);
  const saved = await flushExternalLedger(dataDir);
  if (saved.ok) return;
  for (const [index, { row, i }] of changes.entries()) {
    if (ledger.orders[row.id] !== i) continue;
    if (previous[index] === undefined) delete ledger.orders[row.id];
    else ledger.orders[row.id] = previous[index];
  }
  markExternalLedgerDirty(dataDir);
  throw new Error('外部画板排序未保存，请刷新重试');
}

// Caller holds ORDER_LOCK. Each native update re-reads the latest file inside
// its board queue. Compensation only restores order, never an old scene.
export async function applyOrder(boards, checkId, writeNative, writeExternal) {
  const changes = boards.map((row, i) => ({ row, i })).filter(({ row, i }) => row.order !== i);
  for (const { row } of changes) checkId(row.id);
  const applied = [];
  try {
    for (const { row, i } of changes) {
      if (row.external) continue;
      await writeNative(row, row.order, i);
      applied.push({ row, i });
    }
    const external = changes.filter(({ row }) => row.external);
    if (external.length) await writeExternal(external);
  } catch (cause) {
    const failed = [];
    for (const { row, i } of applied.reverse()) {
      try { await writeNative(row, i, row.order); }
      catch { failed.push(row.id); }
    }
    if (failed.length) throw new Error(`排序中断，以下画板顺序未能恢复，请刷新核对：${failed.join('、')}`, { cause });
    throw cause;
  }
}
