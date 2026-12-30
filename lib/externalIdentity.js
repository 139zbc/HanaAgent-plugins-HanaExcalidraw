import crypto from "node:crypto";
import fs from "node:fs/promises";

/**
 * Stable internal identity for `.excalidraw` files that were not created by the
 * app (no valid `hana.id`).
 *
 * The id has to be safe to travel in URLs and storage keys (`isSafeBoardId`), and
 * it must not be derived from the title or the filename: a file dropped into the
 * boards folder gets an identity of its own, and an external rename must not turn
 * it into a different board.
 *
 * `dev:ino` is the filesystem's own identity for a file. It survives restarts and
 * in-place edits, it survives renames, and a copy gets a different one, so two
 * copies never collapse into one board. `birthtimeNs` is mixed into the key too:
 * an inode number can be reused after a file is deleted, while the new file's
 * birth time is different — so a recycled inode cannot inherit the old identity.
 * When the filesystem cannot provide a trustworthy identity (some network shares
 * and virtual filesystems answer 0), the content itself is hashed instead; that
 * still survives a restart and an external rename, which is what "stable" means
 * here.
 */

const SAFE_ID = /^[a-z0-9][a-z0-9_-]{0,63}$/;
export const isSafeBoardIdValue = (id) => typeof id === "string" && SAFE_ID.test(id);

/** The legacy id a filename used to provide, when it is still a legal board id. */
export function legacyIdFromFilename(stem) {
  return isSafeBoardIdValue(stem) ? stem : null;
}

/** High-resolution stat identity, or null when the stat is not trustworthy. */
export function fileIdentityKey(stat) {
  if (!stat || typeof stat !== "object") return null;
  let dev;
  let ino;
  try {
    dev = stat.dev;
    ino = stat.ino;
  } catch {
    return null;
  }
  if (typeof dev === "bigint" && typeof ino === "bigint") {
    if (dev <= 0n || ino <= 0n) return null;
    const born = stat.birthtimeNs;
    return typeof born === "bigint" && born > 0n ? `${dev}:${ino}:${born}` : `${dev}:${ino}`;
  }
  if (
    typeof dev === "number" &&
    typeof ino === "number" &&
    Number.isSafeInteger(dev) &&
    Number.isSafeInteger(ino) &&
    dev > 0 &&
    ino > 0
  ) {
    const bornNs = stat.birthtimeNs;
    const bornMs = stat.birthtimeMs;
    if (typeof bornNs === "number" && Number.isSafeInteger(bornNs) && bornNs > 0) {
      return `${dev}:${ino}:${bornNs}`;
    }
    if (typeof bornMs === "number" && Number.isFinite(bornMs) && bornMs > 0) {
      return `${dev}:${ino}:b${Math.round(bornMs * 1e6)}`;
    }
    return `${dev}:${ino}`;
  }
  return null;
}

/**
 * The generated id for an external file. Deterministic for the same file
 * identity; never depends on the title.
 */
export function generateExternalId(stat, content) {
  const key = fileIdentityKey(stat);
  let seed = key ? `stat:${key}` : null;
  if (!seed) {
    if (typeof content !== "string") return null;
    seed = `content:${content}`;
  }
  return `ext-${crypto.createHash("sha256").update(seed).digest("hex").slice(0, 24)}`;
}

/**
 * Remembered identities and app-side ordering for external files.
 *
 * Stored beside `boards/`, never inside an external `.excalidraw` file: browsing
 * and sorting must leave the original bytes alone. Only the legacy-safe-filename
 * mapping and external ordering need persistence — generated ids come from the
 * file identity itself.
 */
const EXTERNAL_LEDGER_FILE = "board-external-identities.json";
const ledgerStates = new Map();
const ledgerLoads = new Map();
const ledgerWrites = new Map();
let tmpCounter = 0;

const dirKey = (dataDir) => String(dataDir ?? "").replace(/[\\/]+$/, "");

export function externalLedgerPath(dataDir) {
  return `${dirKey(dataDir)}/${EXTERNAL_LEDGER_FILE}`;
}

const isPlainObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);

function blankLedger() {
  return { version: 1, identities: {}, orders: {}, retired: {}, dirty: false };
}

function unreadableLedger() {
  // A failed read is never cached and never written back: an ephemeral working
  // copy keeps callers functioning without risking an overwrite of the damaged
  // file; the next call retries once the file has been repaired.
  return { ...blankLedger(), unavailable: true };
}

async function readLedger(dataDir) {
  let text;
  try {
    text = await fs.readFile(externalLedgerPath(dataDir), "utf8");
  } catch (err) {
    if (err?.code === "ENOENT") return { ok: true, state: blankLedger() };
    console.warn("[excalidraw] external identity ledger read failed:", err?.message || err);
    return { ok: false, state: unreadableLedger() };
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    console.warn("[excalidraw] external identity ledger is corrupt, leaving it untouched:", err?.message || err);
    return { ok: false, state: unreadableLedger() };
  }
  if (
    !isPlainObject(parsed) ||
    (parsed.identities !== undefined && !isPlainObject(parsed.identities)) ||
    (parsed.orders !== undefined && !isPlainObject(parsed.orders)) ||
    (parsed.retired !== undefined && !isPlainObject(parsed.retired) && !Array.isArray(parsed.retired))
  ) {
    console.warn("[excalidraw] external identity ledger has invalid shape, leaving it untouched");
    return { ok: false, state: unreadableLedger() };
  }
  const state = blankLedger();
  for (const [key, id] of Object.entries(parsed.identities || {})) {
    if (typeof key === "string" && isSafeBoardIdValue(id)) state.identities[key] = id;
  }
  for (const [id, order] of Object.entries(parsed.orders || {})) {
    if (isSafeBoardIdValue(id) && Number.isFinite(order)) state.orders[id] = order;
  }
  const retired = Array.isArray(parsed.retired)
    ? parsed.retired.map((id) => [id, 1])
    : Object.entries(parsed.retired || {});
  for (const [id] of retired) {
    if (isSafeBoardIdValue(id)) state.retired[id] = 1;
  }
  return { ok: true, state };
}

export async function getExternalLedger(dataDir) {
  const key = dirKey(dataDir);
  if (!key) return unreadableLedger();
  const existing = ledgerStates.get(key);
  if (existing) return existing;
  let loading = ledgerLoads.get(key);
  if (!loading) {
    loading = (async () => {
      const result = await readLedger(key);
      if (result.ok) ledgerStates.set(key, result.state);
      return result.state;
    })().finally(() => {
      if (ledgerLoads.get(key) === loading) ledgerLoads.delete(key);
    });
    ledgerLoads.set(key, loading);
  }
  return loading;
}

export function markExternalLedgerDirty(dataDir) {
  const state = ledgerStates.get(dirKey(dataDir));
  if (state) state.dirty = true;
}

export async function flushExternalLedger(dataDir) {
  const key = dirKey(dataDir);
  const state = ledgerStates.get(key);
  if (!state) return;
  if (!state.dirty) {
    await ledgerWrites.get(key)?.catch(() => {});
    return;
  }
  state.dirty = false;
  const payload = `${JSON.stringify(
    { version: 1, identities: state.identities, orders: state.orders, retired: state.retired },
    null,
    2,
  )}\n`;
  const previous = ledgerWrites.get(key) || Promise.resolve();
  const write = previous
    .catch(() => {})
    .then(async () => {
      await fs.mkdir(key, { recursive: true });
      const target = externalLedgerPath(key);
      const tmp = `${target}.${process.pid}.${Date.now().toString(36)}.${(++tmpCounter).toString(36)}.tmp`;
      await fs.writeFile(tmp, payload, "utf8");
      try {
        await fs.rename(tmp, target);
      } catch (err) {
        if (process.platform === "win32" && ["EPERM", "EBUSY"].includes(err?.code)) {
          await new Promise((resolve) => setTimeout(resolve, 15));
          await fs.rename(tmp, target);
        } else {
          await fs.rm(tmp, { force: true }).catch(() => {});
          throw err;
        }
      }
    })
    .catch((err) => {
      state.dirty = true;
      console.warn("[excalidraw] external identity ledger write failed:", err?.message || err);
    });
  ledgerWrites.set(key, write);
  await write;
  if (ledgerWrites.get(key) === write) ledgerWrites.delete(key);
}
