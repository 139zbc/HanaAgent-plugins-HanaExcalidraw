import fs from "node:fs/promises";
import path from "node:path";

/** Same-directory staging for boards, ledger and previews. Replacement uses
 * rename. New files use a hard link or an exclusive handle. Only the latter
 * exposes the target to other readers while bytes are being written. */

/** What `link` answers on a filesystem that has no hard links. */
export const LINK_UNSUPPORTED = new Set(["EPERM", "ENOTSUP", "EOPNOTSUPP"]);

/** Windows-only rename errors that are worth a short retry. */
const RENAME_RETRY_CODES = new Set(["EPERM", "EBUSY"]);
/** Backoff before retry 1 and retry 2; attempt 3 fails with the original error. */
const RENAME_BACKOFF_MS = [20, 40];

let tmpCounter = 0;

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Same-directory short temp name: unique per process, time and monotonic counter. */
function tempPath(dir) {
  return path.join(
    dir,
    `.tmp-${process.pid.toString(36)}-${Date.now().toString(36)}-${(++tmpCounter).toString(36)}`,
  );
}

// Unsupported sync can be tolerated. Disk-full and I/O errors must reach the caller.
async function syncFile(handle) {
  try { await handle.sync(); }
  catch (err) {
    // Node's permission model can disable fsync even on an authorized handle.
    // Do not suppress a denial for a path or any other operation.
    if (err?.code === 'ERR_ACCESS_DENIED' && /^fsync API is disabled when Permission Model is enabled\.?$/.test(err.message)) return;
    if (!['EINVAL', 'ENOTSUP', 'EOPNOTSUPP', 'ENOSYS'].includes(err?.code)) throw err;
  }
}

async function checkStage(tmp, source) {
  const stat = await fs.lstat(tmp, { bigint: true });
  if (!stat.isFile() || stat.dev !== source.dev || stat.ino !== source.ino ||
      stat.size !== source.size || stat.mtimeNs !== source.mtimeNs) {
    throw new Error('暂存文件已被替换或修改，已取消写入');
  }
}

async function createTempFile(dir, content) {
  for (let attempt = 0; ; attempt += 1) {
    const tmp = tempPath(dir);
    let handle;
    try {
      handle = await fs.open(tmp, "wx");
    } catch (err) {
      // A name collision is only possible with a leftover from a crashed writer
      // that happened to share pid and time; take a new name, never the old file.
      if (err?.code === "EEXIST" && attempt < 3) continue;
      throw err;
    }
    let source;
    try {
      await handle.writeFile(content, "utf8");
      await syncFile(handle);
      source = await handle.stat({ bigint: true });
      await handle.close();
      return { tmp, source };
    } catch (err) {
      source ??= await handle.stat({ bigint: true }).catch(() => null);
      await handle.close().catch(() => {});
      await removeOwnedFile(tmp, source);
      throw err;
    }
  }
}

// Windows may deny overlapping renames even when all handles allow deletion.
// Stage in parallel, then queue only verification and replacement for this path.
const replacements = new Map();
async function reserveReplacement(file) {
  const key = path.resolve(file);
  const previous = replacements.get(key);
  let release;
  const slot = new Promise(resolve => { release = resolve; });
  replacements.set(key, slot);
  if (previous) await previous;
  return () => {
    if (replacements.get(key) === slot) replacements.delete(key);
    release();
  };
}

/** Recheck the destination version before every replacement, including retries. */
export async function writeFileReplace(file, content, options = {}) {
  const { beforeReplace } = options;
  const dir = path.dirname(file);
  await fs.mkdir(dir, { recursive: true });
  const { tmp, source } = await createTempFile(dir, content);
  const release = await reserveReplacement(file);
  try {
    for (let attempt = 0; ; attempt += 1) {
      if (beforeReplace) await beforeReplace();
      await checkStage(tmp, source);
      try {
        await fs.rename(tmp, file);
        return;
      } catch (err) {
        const retryable = process.platform === "win32" && RENAME_RETRY_CODES.has(err?.code);
        if (!retryable || attempt >= RENAME_BACKOFF_MS.length) throw err;
        await delay(RENAME_BACKOFF_MS[attempt]);
      }
    }
  } catch (err) {
    await removeOwnedFile(tmp, source);
    throw err;
  } finally {
    release();
  }
}

/** Publish without overwriting. The returned stat identifies the new file for
 * rename verification. A conflicting destination propagates EEXIST. */
export async function publishFileExclusive(target, content, options = {}) {
  const { beforePublish } = options;
  const dir = path.dirname(target);
  await fs.mkdir(dir, { recursive: true });
  const { tmp, source } = await createTempFile(dir, content);
  try {
    if (beforePublish) await beforePublish();
    await checkStage(tmp, source);
    try {
      await fs.link(tmp, target);
      return { source, via: "link" };
    } catch (err) {
      // A hard link is the one-step "publish or refuse" (EEXIST) move, but not
      // every filesystem has them: exFAT, some network shares and sync folders
      // answer EPERM/ENOTSUP/EOPNOTSUPP instead. Exclusive creation gives the
      // same refusal on the ordinary write path, so the record can still be
      // written there. Any other error (including EEXIST) is propagated as is.
      if (!LINK_UNSUPPORTED.has(err?.code)) throw err;
    }
    return await createExclusiveFile(target, content);
  } finally {
    await removeOwnedFile(tmp, source);
  }
}

/** Exclusive creation for callers that do not need the published identity. */
export async function writeFileExclusive(file, content, options) {
  await publishFileExclusive(file, content, options);
}

/** Direct exclusive fallback. Clean up only when the original handle can be identified. */
async function createExclusiveFile(target, content) {
  const handle = await fs.open(target, "wx");
  // Capture the handle's identity before writing: a later failure or close error
  // must be able to prove the path still names this call's file before removing
  // it. Without that proof nothing is deleted.
  let identity = null;
  try {
    identity = await handle.stat({ bigint: true });
  } catch {
    /* unknown identity: failure cleanup keeps its hands off the path */
  }
  try {
    await handle.writeFile(content, "utf8");
    await syncFile(handle);
    const source = await handle.stat({ bigint: true });
    await handle.close();
    return { source, via: "exclusive" };
  } catch (err) {
    if (!identity) {
      try {
        if (typeof handle.stat === "function") identity = await handle.stat({ bigint: true });
      } catch {
        /* still unknown: do not remove */
      }
    }
    await handle.close().catch(() => {});
    await removeOwnedFile(target, identity);
    throw err;
  }
}

/** Remove `target` only when its dev/ino still match this call's handle. */
async function removeOwnedFile(target, identity) {
  if (!identity?.ino || identity.dev == null) return;
  for (let attempt = 0; ; attempt++) {
    try {
      const stat = await fs.lstat(target, { bigint: true });
      if (!stat.isFile() || stat.dev !== identity.dev || stat.ino !== identity.ino) return;
      await fs.rm(target, { force: true });
      return;
    } catch (err) {
      if (err?.code === 'ENOENT') return;
      if (!RENAME_RETRY_CODES.has(err?.code) || attempt >= RENAME_BACKOFF_MS.length) {
        console.warn('[excalidraw] cleanup deferred:', path.basename(target), err?.code);
        return;
      }
      await delay(RENAME_BACKOFF_MS[attempt]);
    }
  }
}
