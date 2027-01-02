import fs from "node:fs/promises";
import { isSafeBoardId } from "./boardStore.js";
import { writeFileExclusive } from "./atomicFs.js";

/**
 * What one preview card was created to show (1.5.1).
 *
 * `board_patch` can return a read-only preview card after a change. The card
 * needs to know *which* change it belongs to, and that fact has to belong to
 * the card rather than to the app: two patches in the same conversation
 * produce two cards, and a card reopened days later must still point at its own
 * edit. So it is one small file per card, keyed by the card's own `pc`.
 *
 * A record is a description, never an authorisation: it names ids and a
 * revision. The card still has to read the board itself to find those ids, and
 * everything it does with them is a view operation.
 *
 * Contract (mirrored by lib/boardRoutes.js):
 *
 *   GET /preview-focus/:pc
 *     200 { ok: true, record: null | { boardId, rev, targetIds, linkedIds, removedIds, at } }
 *   PUT /preview-focus/:pc  { boardId, rev, targetIds, linkedIds?, removedIds?, at? }
 *     200 { ok: true, record } | 400/409/500 { ok: false, error }
 *
 * A malformed request is refused and nothing is written. A file that cannot be
 * parsed is reported as an error and left byte-for-byte untouched.
 */

export const PREVIEW_FOCUS_DIR = "preview-focus-v1";

const PC_ID = /^[0-9a-f]{32}$/;
const MAX_IDS = 128;
const MAX_ID_LENGTH = 256;

const isPlainObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);

function idList(value, { required }) {
  if (value === undefined || value === null) return required ? null : [];
  if (!Array.isArray(value) || value.length > MAX_IDS) return null;
  const out = [];
  for (const id of value) {
    if (typeof id !== "string" || !id.trim() || id.length > MAX_ID_LENGTH) return null;
    if (!out.includes(id)) out.push(id);
  }
  return out;
}

/** A stored record, or null when the shape is wrong. */
export function parseFocusRecord(value) {
  if (!isPlainObject(value)) return null;
  if (!isSafeBoardId(value.boardId)) return null;
  if (!Number.isSafeInteger(value.rev) || value.rev < 0) return null;
  const targetIds = idList(value.targetIds, { required: true });
  const linkedIds = idList(value.linkedIds, { required: false });
  const removedIds = idList(value.removedIds, { required: false });
  if (!targetIds || !linkedIds || !removedIds) return null;
  // A pure deletion has nothing left to point at, so it names only removals.
  if (!targetIds.length && !removedIds.length) return null;
  if (!Number.isFinite(value.at)) return null;
  return { boardId: value.boardId, rev: value.rev, targetIds, linkedIds, removedIds, at: value.at };
}

function focusDir(sdk) {
  const base = String(sdk?.dataDir ?? "").replace(/[\\/]+$/, "");
  return base ? `${base}/${PREVIEW_FOCUS_DIR}` : null;
}

/** `pc` is already 32 lowercase hex, so the file name needs no further encoding. */
function focusFile(sdk, pc) {
  const dir = focusDir(sdk);
  return dir ? `${dir}/pc-${pc}.json` : null;
}

export async function getPreviewFocus(sdk, rawPc) {
  if (typeof rawPc !== "string" || !PC_ID.test(rawPc)) {
    return { status: 400, body: { ok: false, error: "pc 必须是 32 位小写 hex" } };
  }
  const file = focusFile(sdk, rawPc);
  if (!file) return { status: 500, body: { ok: false, error: "数据目录不可用" } };
  let text;
  try {
    text = await fs.readFile(file, "utf8");
  } catch (err) {
    if (err?.code === "ENOENT") return { status: 200, body: { ok: true, record: null } };
    console.warn("[excalidraw] preview focus read failed:", err?.message || err);
    return { status: 500, body: { ok: false, error: "预览定位记录读取失败" } };
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    console.warn("[excalidraw] preview focus record is corrupt, leaving it untouched:", err?.message || err);
    return { status: 500, body: { ok: false, error: "预览定位记录损坏，未改动原始文件" } };
  }
  const record = parseFocusRecord(parsed?.record ?? parsed);
  if (!record) return { status: 500, body: { ok: false, error: "预览定位记录格式无效，未改动原始文件" } };
  return { status: 200, body: { ok: true, record } };
}

export async function putPreviewFocus(sdk, rawPc, rawBody) {
  if (typeof rawPc !== "string" || !PC_ID.test(rawPc)) {
    return { status: 400, body: { ok: false, error: "pc 必须是 32 位小写 hex" } };
  }
  if (!isPlainObject(rawBody)) return { status: 400, body: { ok: false, error: "需要 JSON 对象" } };
  const record = parseFocusRecord({ at: Date.now(), ...rawBody });
  if (!record) {
    return {
      status: 400,
      body: { ok: false, error: "需要 boardId、非负整数 rev，以及 targetIds 或 removedIds（最多 128 个图元 ID）" },
    };
  }
  const file = focusFile(sdk, rawPc);
  if (!file) return { status: 500, body: { ok: false, error: "数据目录不可用" } };
  const dir = focusDir(sdk);
  // A blocked directory is a write failure (500), not an existing record (409).
  try {
    await fs.mkdir(dir, { recursive: true });
  } catch (err) {
    console.warn("[excalidraw] preview focus write failed:", err?.message || err);
    return { status: 500, body: { ok: false, error: "预览定位记录写入失败" } };
  }
  try {
    // Publish a complete record without overwriting another writer's card
    // (hard link, or wx-exclusive where the filesystem has no hard links).
    await writeFileExclusive(file, `${JSON.stringify({ version: 1, record }, null, 2)}\n`);
  } catch (err) {
    if (err?.code === 'EEXIST') return { status: 409, body: { ok: false, error: '定位记录已存在，未覆盖' } };
    console.warn("[excalidraw] preview focus write failed:", err?.message || err);
    return { status: 500, body: { ok: false, error: "预览定位记录写入失败" } };
  }
  return { status: 200, body: { ok: true, record } };
}
