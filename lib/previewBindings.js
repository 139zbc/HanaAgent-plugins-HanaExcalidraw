import fs from "node:fs/promises";
import { isSafeBoardId } from "./boardStore.js";

/**
 * 1.4.7 preview-card bindings and instance aliases.
 *
 * One small JSON file per key under `<dataDir>/preview-bindings-v1/`, never
 * inside the boards folder: this store only remembers which board a preview
 * card is bound to. It never reads or writes a board file, and no response
 * carries a filesystem path.
 *
 * Contracts (mirrored by lib/boardRoutes.js):
 *
 *   GET /preview-bindings/:kind/:id
 *     200 { ok: true, record: null | { rev, boardId, source } }
 *   PUT /preview-bindings/:kind/:id  { baseRev, boardId, source }
 *     200 { ok: true, record } | 409 { ok: false, record }
 *   GET /preview-aliases/:id
 *     200 { ok: true, alias: null | { pc, boardId } }
 *   PUT /preview-aliases/:id  { pc, boardId }
 *     200 { ok: true, alias } | 409 { ok: false, alias }
 *
 * `kind=pc`: 32 lowercase hex, the card's own binding key.
 * `kind=instance`: the host card instance id, `[A-Za-z0-9_-]{1,128}`, case-sensitive.
 * `boardId` follows the board store's `isSafeBoardId`.
 *
 * A binding record has a positive `rev` and `source` "manual" | "auto".
 * Writes are compare-and-set against `baseRev` (0 when nothing is stored yet):
 *   - the same (boardId, source) is idempotent and answers 200 with the stored record;
 *   - a different value on a stale `baseRev` is a 409 conflict carrying the record;
 *   - "auto" never replaces "manual" — refused with 409 and the manual record;
 *   - a corrupted file is reported as an error and left byte-for-byte untouched.
 *
 * File names are `<kind>-<key>.json` / `alias-<key>.json`: a fixed safe prefix
 * plus `lowercase(id)~<case-bitmask hex>`. The id alphabet has no `~`, so the
 * separator is unambiguous; the bitmask records which original characters were
 * uppercase (a lowercase-only id still carries its fixed-width all-zero mask).
 * The result is injective and all lowercase, so two case-different instance ids
 * (case-sensitive by contract) cannot collide on a case-insensitive filesystem,
 * and even a 128-char id stays short (≤ 128 + 1 + 32 chars). Writes go through
 * a short-named temp file in the same directory + rename, serialized per key;
 * a failed write removes that temp file.
 */

export const PREVIEW_BINDINGS_DIR = "preview-bindings-v1";

const PC_ID = /^[0-9a-f]{32}$/;
const INSTANCE_ID = /^[A-Za-z0-9_-]{1,128}$/;
const BINDING_KINDS = ["pc", "instance"];

const isPlainObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);

const dirKey = (dataDir) => String(dataDir ?? "").replace(/[\\/]+$/, "");

function bindingsDir(sdk) {
  const base = dirKey(sdk?.dataDir);
  return base ? `${base}/${PREVIEW_BINDINGS_DIR}` : null;
}

/** Validate a binding key id for its kind; returns the exact id or null. */
export function previewBindingId(kind, rawId) {
  if (typeof rawId !== "string") return null;
  if (kind === "pc") return PC_ID.test(rawId) ? rawId : null;
  if (kind === "instance") return INSTANCE_ID.test(rawId) ? rawId : null;
  return null;
}

/** Validate a host card instance id used by the alias routes. */
export function previewAliasId(rawId) {
  return typeof rawId === "string" && INSTANCE_ID.test(rawId) ? rawId : null;
}

/**
 * Case-insensitive-safe, injective filename encoding of a validated id.
 *
 * `lowercase(id)~<bitmask hex>`: one bit per id position, set when that
 * character was uppercase, hex-encoded at fixed width ceil(n/4) so lengths
 * differing only in case can never share a name. A 128-char id yields at most
 * 161 chars (well under a 255-byte filename).
 */
function fileKey(id) {
  const lower = id.toLowerCase();
  let mask = 0n;
  for (let i = 0; i < id.length; i += 1) {
    const ch = id[i];
    if (ch >= "A" && ch <= "Z") mask |= 1n << BigInt(id.length - 1 - i);
  }
  const width = Math.ceil(id.length / 4);
  return `${lower}~${mask.toString(16).padStart(width, "0")}`;
}

export function previewBindingFileName(kind, id) {
  return `${kind === "pc" ? "pc" : "instance"}-${fileKey(id)}.json`;
}

export function previewAliasFileName(id) {
  return `alias-${fileKey(id)}.json`;
}

const BINDING_CORRUPT = "预览绑定记录损坏，未改动原始文件";
const ALIAS_CORRUPT = "预览别名记录损坏，未改动原始文件";

function parseBindingRecord(value) {
  if (!isPlainObject(value)) return null;
  if (!Number.isSafeInteger(value.rev) || value.rev < 1) return null;
  if (!isSafeBoardId(value.boardId)) return null;
  if (value.source !== "manual" && value.source !== "auto") return null;
  return { rev: value.rev, boardId: value.boardId, source: value.source };
}

function parseAliasRecord(value) {
  if (!isPlainObject(value)) return null;
  if (typeof value.pc !== "string" || !PC_ID.test(value.pc)) return null;
  if (!(value.boardId === null || isSafeBoardId(value.boardId))) return null;
  return { pc: value.pc, boardId: value.boardId };
}

async function readStoredFile(file, label) {
  let text;
  try {
    text = await fs.readFile(file, "utf8");
  } catch (err) {
    if (err?.code === "ENOENT") return { ok: true, exists: false, value: null };
    console.warn(`[excalidraw] ${label} read failed:`, err?.message || err);
    return { ok: false, error: `${label}读取失败` };
  }
  try {
    return { ok: true, exists: true, value: JSON.parse(text) };
  } catch (err) {
    console.warn(`[excalidraw] ${label} is corrupt, leaving it untouched:`, err?.message || err);
    return { ok: false, error: `${label}损坏，未改动原始文件` };
  }
}

let tmpCounter = 0;

/** Atomic write: short temp name in the same directory, then rename over the target. */
async function writeAtomic(dir, file, payload) {
  await fs.mkdir(dir, { recursive: true });
  // Independent short name (never derived from the target file name, which can
  // be ~175 chars already); still unique within the process and across time.
  const tmp = `${dir}/.tmp-${process.pid.toString(36)}-${Date.now().toString(36)}-${(++tmpCounter).toString(36)}`;
  try {
    await fs.writeFile(tmp, payload, "utf8");
    try {
      await fs.rename(tmp, file);
    } catch (err) {
      if (process.platform === "win32" && ["EPERM", "EBUSY"].includes(err?.code)) {
        await new Promise((resolve) => setTimeout(resolve, 15));
        await fs.rename(tmp, file);
        return;
      }
      throw err;
    }
  } catch (err) {
    // Any failure (write or rename) removes only this call's temp file.
    await fs.rm(tmp, { force: true }).catch(() => {});
    throw err;
  }
}

/** Per-key serialization so read-modify-write CAS cannot interleave. */
const keyTails = new Map();

function withKeyLock(key, fn) {
  const previous = keyTails.get(key) || Promise.resolve();
  const run = previous.catch(() => {}).then(fn);
  const settled = run.catch(() => {});
  keyTails.set(key, settled);
  return run.finally(() => {
    if (keyTails.get(key) === settled) keyTails.delete(key);
  });
}

const noDataDir = (action) => ({
  status: 500,
  body: { ok: false, error: `无法${action}：数据目录不可用` },
});

export async function getPreviewBinding(sdk, kind, rawId) {
  if (!BINDING_KINDS.includes(kind)) {
    return { status: 400, body: { ok: false, error: "kind 只能是 pc 或 instance" } };
  }
  const id = previewBindingId(kind, rawId);
  if (!id) {
    return {
      status: 400,
      body: {
        ok: false,
        error: kind === "pc" ? "pc 必须是 32 位小写 hex" : "实例 id 只允许 [A-Za-z0-9_-]{1,128}",
      },
    };
  }
  const dir = bindingsDir(sdk);
  if (!dir) return noDataDir("读取预览绑定");
  const file = `${dir}/${previewBindingFileName(kind, id)}`;
  const read = await readStoredFile(file, "预览绑定记录");
  if (!read.ok) return { status: 500, body: { ok: false, error: read.error } };
  if (!read.exists) return { status: 200, body: { ok: true, record: null } };
  const record = parseBindingRecord(read.value);
  if (!record) {
    console.warn("[excalidraw] preview binding record has invalid shape, leaving it untouched");
    return { status: 500, body: { ok: false, error: BINDING_CORRUPT } };
  }
  return { status: 200, body: { ok: true, record } };
}

export async function putPreviewBinding(sdk, kind, rawId, rawBody) {
  if (!BINDING_KINDS.includes(kind)) {
    return { status: 400, body: { ok: false, error: "kind 只能是 pc 或 instance" } };
  }
  const id = previewBindingId(kind, rawId);
  if (!id) {
    return {
      status: 400,
      body: {
        ok: false,
        error: kind === "pc" ? "pc 必须是 32 位小写 hex" : "实例 id 只允许 [A-Za-z0-9_-]{1,128}",
      },
    };
  }
  if (!isPlainObject(rawBody)) {
    return { status: 400, body: { ok: false, error: "需要 JSON 对象" } };
  }
  const { baseRev, boardId, source } = rawBody;
  if (!Number.isSafeInteger(baseRev) || baseRev < 0) {
    return { status: 400, body: { ok: false, error: "baseRev 需要非负整数" } };
  }
  if (!isSafeBoardId(boardId)) {
    return { status: 400, body: { ok: false, error: "boardId 不合法，只允许 [a-z0-9][a-z0-9_-]{0,63}" } };
  }
  if (source !== "manual" && source !== "auto") {
    return { status: 400, body: { ok: false, error: "source 只能是 manual 或 auto" } };
  }
  const dir = bindingsDir(sdk);
  if (!dir) return noDataDir("写入预览绑定");
  const file = `${dir}/${previewBindingFileName(kind, id)}`;

  return withKeyLock(`${dir}\u0000${file}`, async () => {
    const read = await readStoredFile(file, "预览绑定记录");
    if (!read.ok) return { status: 500, body: { ok: false, error: read.error } };
    let current = null;
    if (read.exists) {
      current = parseBindingRecord(read.value);
      if (!current) {
        console.warn("[excalidraw] preview binding record has invalid shape, leaving it untouched");
        return { status: 500, body: { ok: false, error: BINDING_CORRUPT } };
      }
    }
    // Same value is idempotent: an old baseRev is fine when nothing would change.
    if (current && current.boardId === boardId && current.source === source) {
      return { status: 200, body: { ok: true, record: current } };
    }
    // An automatic binding never replaces a manual one.
    if (current && current.source === "manual" && source === "auto") {
      return { status: 409, body: { ok: false, record: current } };
    }
    const currentRev = current ? current.rev : 0;
    if (baseRev !== currentRev) {
      return { status: 409, body: { ok: false, record: current } };
    }
    if (currentRev >= Number.MAX_SAFE_INTEGER) {
      return { status: 500, body: { ok: false, error: "预览绑定 rev 已达上限" } };
    }
    const next = { rev: currentRev + 1, boardId, source };
    try {
      await writeAtomic(dir, file, `${JSON.stringify({ version: 1, ...next }, null, 2)}\n`);
    } catch (err) {
      console.warn("[excalidraw] preview binding write failed:", err?.message || err);
      return { status: 500, body: { ok: false, error: "预览绑定写入失败" } };
    }
    return { status: 200, body: { ok: true, record: next } };
  });
}

export async function getPreviewAlias(sdk, rawId) {
  const id = previewAliasId(rawId);
  if (!id) {
    return { status: 400, body: { ok: false, error: "实例 id 只允许 [A-Za-z0-9_-]{1,128}" } };
  }
  const dir = bindingsDir(sdk);
  if (!dir) return noDataDir("读取预览别名");
  const file = `${dir}/${previewAliasFileName(id)}`;
  const read = await readStoredFile(file, "预览别名记录");
  if (!read.ok) return { status: 500, body: { ok: false, error: read.error } };
  if (!read.exists) return { status: 200, body: { ok: true, alias: null } };
  const alias = parseAliasRecord(read.value);
  if (!alias) {
    console.warn("[excalidraw] preview alias record has invalid shape, leaving it untouched");
    return { status: 500, body: { ok: false, error: ALIAS_CORRUPT } };
  }
  return { status: 200, body: { ok: true, alias } };
}

export async function putPreviewAlias(sdk, rawId, rawBody) {
  const id = previewAliasId(rawId);
  if (!id) {
    return { status: 400, body: { ok: false, error: "实例 id 只允许 [A-Za-z0-9_-]{1,128}" } };
  }
  if (!isPlainObject(rawBody)) {
    return { status: 400, body: { ok: false, error: "需要 JSON 对象" } };
  }
  const { pc, boardId } = rawBody;
  if (typeof pc !== "string" || !PC_ID.test(pc)) {
    return { status: 400, body: { ok: false, error: "pc 必须是 32 位小写 hex" } };
  }
  if (!(boardId === null || isSafeBoardId(boardId))) {
    return { status: 400, body: { ok: false, error: "boardId 必须是合法画板 id 或 null" } };
  }
  const dir = bindingsDir(sdk);
  if (!dir) return noDataDir("写入预览别名");
  const file = `${dir}/${previewAliasFileName(id)}`;

  return withKeyLock(`${dir}\u0000${file}`, async () => {
    const read = await readStoredFile(file, "预览别名记录");
    if (!read.ok) return { status: 500, body: { ok: false, error: read.error } };
    if (!read.exists) {
      try {
        await writeAtomic(dir, file, `${JSON.stringify({ version: 1, pc, boardId }, null, 2)}\n`);
      } catch (err) {
        console.warn("[excalidraw] preview alias write failed:", err?.message || err);
        return { status: 500, body: { ok: false, error: "预览别名写入失败" } };
      }
      return { status: 200, body: { ok: true, alias: { pc, boardId } } };
    }
    const current = parseAliasRecord(read.value);
    if (!current) {
      console.warn("[excalidraw] preview alias record has invalid shape, leaving it untouched");
      return { status: 500, body: { ok: false, error: ALIAS_CORRUPT } };
    }
    if (current.pc !== pc) {
      return { status: 409, body: { ok: false, alias: current } };
    }
    if (current.boardId === boardId) {
      return { status: 200, body: { ok: true, alias: current } };
    }
    // Same pc: idempotent, except a missing original-board hint may be filled in once.
    if (current.boardId === null && boardId !== null) {
      try {
        await writeAtomic(dir, file, `${JSON.stringify({ version: 1, pc, boardId }, null, 2)}\n`);
      } catch (err) {
        console.warn("[excalidraw] preview alias write failed:", err?.message || err);
        return { status: 500, body: { ok: false, error: "预览别名写入失败" } };
      }
      return { status: 200, body: { ok: true, alias: { pc, boardId } } };
    }
    return { status: 200, body: { ok: true, alias: current } };
  });
}
