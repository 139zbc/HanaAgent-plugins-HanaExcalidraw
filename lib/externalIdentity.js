import crypto from "node:crypto";
import fs from "node:fs/promises";
import { writeFileReplace } from "./atomicFs.js";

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
 *
 * Durability (1.5.4): an unreadable ledger is never cached or written back; the
 * file is replaced through `writeFileReplace` (temp file + rename, temp removed on
 * failure); a failed write keeps `dirty` and is reported, never retried in a loop;
 * the next `getExternalLedger` retries a pending dirty state once, merging
 * concurrent readers and writers into that single attempt.
 */
const EXTERNAL_LEDGER_FILE = "board-external-identities.json";
const ledgerStates = new Map();
const ledgerLoads = new Map();
const ledgerWrites = new Map();
const ledgerMeta = new Map();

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

/** Per-directory bookkeeping for the ledger's persistence state. */
function metaFor(key) {
  let meta = ledgerMeta.get(key);
  if (!meta) {
    meta = {
      readError: null,
      writeError: null,
      lastAttemptAt: null,
      lastSavedAt: null,
      writeAttempts: 0,
      writeFailures: 0,
    };
    ledgerMeta.set(key, meta);
  }
  return meta;
}

async function readLedger(dataDir) {
  const meta = metaFor(dataDir);
  let text;
  try {
    text = await fs.readFile(externalLedgerPath(dataDir), "utf8");
  } catch (err) {
    if (err?.code === "ENOENT") {
      meta.readError = null;
      return { ok: true, state: blankLedger() };
    }
    console.warn("[excalidraw] external identity ledger read failed:", err?.message || err);
    meta.readError = err?.message || String(err);
    return { ok: false, state: unreadableLedger() };
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    console.warn("[excalidraw] external identity ledger is corrupt, leaving it untouched:", err?.message || err);
    meta.readError = `corrupt ledger: ${err?.message || err}`;
    return { ok: false, state: unreadableLedger() };
  }
  if (
    !isPlainObject(parsed) ||
    (parsed.identities !== undefined && !isPlainObject(parsed.identities)) ||
    (parsed.orders !== undefined && !isPlainObject(parsed.orders)) ||
    (parsed.retired !== undefined && !isPlainObject(parsed.retired) && !Array.isArray(parsed.retired))
  ) {
    console.warn("[excalidraw] external identity ledger has invalid shape, leaving it untouched");
    meta.readError = "invalid ledger shape";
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
  meta.readError = null;
  return { ok: true, state };
}

/* ------------------------------------------------------------------ *
 * Ledger state, writes and status
 * ------------------------------------------------------------------ */

function serializeLedger(state) {
  return `${JSON.stringify(
    { version: 1, identities: state.identities, orders: state.orders, retired: state.retired },
    null,
    2,
  )}\n`;
}

/**
 * Write the ledger now, or join the attempt already in flight. Never rejects;
 * `reason` is `saved` | `write-failed` | `unavailable` | `not-loaded` |
 * `up-to-date`.
 *
 * A caller that arrives during an in-flight write never receives that write's
 * success for edits made afterwards: it waits for it, then writes the newer
 * snapshot itself and waits for that. A failed write never loops — `dirty` stays
 * set for the next `getExternalLedger` to retry.
 */
async function writeLedger(key) {
  for (;;) {
    const inFlight = ledgerWrites.get(key);
    if (!inFlight) return startLedgerWriteAttempt(key);
    const result = await inFlight;
    if (result?.ok === false) return result;
    if (ledgerStates.get(key)?.dirty || ledgerWrites.has(key)) continue;
    return result;
  }
}

/** Start one attempt for `key` with the current snapshot (see `writeLedger`). */
async function startLedgerWriteAttempt(key) {
  const meta = metaFor(key);
  const state = ledgerStates.get(key);
  if (!state) {
    return meta.readError !== null
      ? { ok: false, saved: false, reason: "unavailable", error: meta.readError }
      : { ok: true, saved: false, reason: "not-loaded", error: null };
  }
  if (state.unavailable) return { ok: false, saved: false, reason: "unavailable", error: meta.readError };
  if (!state.dirty) return { ok: true, saved: false, reason: "up-to-date", error: null };

  // Snapshot first, then clear `dirty`: edits made while the write is in flight set
  // it again, so they are never mistaken for already-saved bytes.
  const payload = serializeLedger(state);
  state.dirty = false;
  meta.lastAttemptAt = Date.now();
  meta.writeAttempts += 1;

  const write = (async () => {
    try {
      await writeFileReplace(externalLedgerPath(key), payload);
      meta.lastSavedAt = Date.now();
      meta.writeError = null;
      return { ok: true, saved: true, reason: "saved", error: null };
    } catch (err) {
      state.dirty = true;
      meta.writeFailures += 1;
      meta.writeError = err?.message || String(err);
      console.warn("[excalidraw] external identity ledger write failed:", meta.writeError);
      return { ok: false, saved: false, reason: "write-failed", error: meta.writeError };
    }
  })();

  const tracked = write.finally(() => {
    if (ledgerWrites.get(key) === tracked) ledgerWrites.delete(key);
  });
  ledgerWrites.set(key, tracked);
  return tracked;
}

export async function getExternalLedger(dataDir) {
  const key = dirKey(dataDir);
  if (!key) return unreadableLedger();
  const existing = ledgerStates.get(key);
  if (existing) {
    // 挂起的 dirty（上次写失败，或在途写入期间的新改动）在这里重试；
    // 并发调用合并到同一次写入，并等到包含自己改动的那次落盘为止。
    if (existing.dirty || ledgerWrites.has(key)) await writeLedger(key);
    return existing;
  }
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

/**
 * Write the ledger now. Never rejects; returns `{ ok, saved, dirty, reason, error,
 * status }` so a failed write (`ok: false`, `reason: "write-failed"`) is visible
 * to the caller while `dirty` stays set for the next retry.
 */
export async function flushExternalLedger(dataDir) {
  const key = dirKey(dataDir);
  if (!key) {
    return {
      ok: false,
      saved: false,
      dirty: false,
      reason: "unavailable",
      error: "invalid dataDir",
      status: externalLedgerStatus(dataDir),
    };
  }
  const result = await writeLedger(key);
  const state = ledgerStates.get(key);
  return { ...result, dirty: state?.dirty === true, status: externalLedgerStatus(key) };
}

/**
 * Snapshot of ledger availability and disk state for callers (e.g. sorting):
 * `available` — not known to be unreadable (an unreadable ledger is never
 * overwritten); `loaded` — parsed state held in this process; `dirty` — changes
 * not on disk (also true after a failed write); `persisted` — loaded, clean and no
 * write in flight; `writing` — a write attempt is in flight; `lastError` — last
 * read/write failure message; plus attempt/save counters and timestamps.
 */
export function externalLedgerStatus(dataDir) {
  const key = dirKey(dataDir);
  if (!key) {
    return {
      path: "",
      loaded: false,
      available: false,
      dirty: false,
      persisted: false,
      writing: false,
      lastError: "invalid dataDir",
      lastAttemptAt: null,
      lastSavedAt: null,
      writeAttempts: 0,
      writeFailures: 0,
    };
  }
  const state = ledgerStates.get(key);
  const meta = ledgerMeta.get(key);
  const writing = ledgerWrites.has(key);
  const loaded = state !== undefined;
  const readError = meta?.readError ?? null;
  const writeError = meta?.writeError ?? null;
  const dirty = state?.dirty === true;
  return {
    path: externalLedgerPath(key),
    loaded,
    available: loaded || readError === null,
    dirty,
    persisted: loaded && !dirty && !writing,
    writing,
    lastError: writeError ?? readError ?? null,
    lastAttemptAt: meta?.lastAttemptAt ?? null,
    lastSavedAt: meta?.lastSavedAt ?? null,
    writeAttempts: meta?.writeAttempts ?? 0,
    writeFailures: meta?.writeFailures ?? 0,
  };
}
