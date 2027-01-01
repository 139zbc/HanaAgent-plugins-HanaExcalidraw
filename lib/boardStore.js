import fs from "node:fs/promises";
import { sceneFiles, filesSnapshot, sameFilesSnapshot, COMPLETE_RESOURCES } from "./boardFiles.js";
import {
  fileIdentityKey,
  flushExternalLedger,
  generateExternalId,
  getExternalLedger,
  isSafeBoardIdValue,
  legacyIdFromFilename,
  markExternalLedgerDirty,
} from "./externalIdentity.js";
import { boardsDir, createDirectoryIndexes } from "./boardDirectoryIndex.js";
import { assignBoardIds, mergeRetiredMemory, retirePreviousIdentities } from "./boardIdentityAssign.js";
import { cleanAgentName } from "./agentIdentity.js";

const {
  clearListedNames,
  directoryIndex,
  duplicateIds,
  identityIndex,
  listedNames,
  markListedNames,
  retiredIdSet,
  setDuplicateIds,
} = createDirectoryIndexes();

export { boardsDir };

/**
 * Board persistence: one `.excalidraw` file per board, named after its title.
 *
 *   <dataDir>/boards/插件测试用例.excalidraw
 *
 * The file keeps the standard shape (`type` / `version` / `source` / `elements` /
 * `appState` / `files`) so Excalidraw itself can open it, plus a `hana` key for
 * the metadata this app needs. Excalidraw ignores unknown top-level keys, so the
 * extra key costs nothing in interop.
 *
 * Two identities, deliberately kept apart:
 *
 *   - **`id`** is the stable identity. It is what routes, `ui:activeBoard` and the
 *     save-ownership guard use, and it never changes — a rename must not
 *     invalidate a page that is mid-edit. It lives in `hana.id`.
 *   - **the filename** is a *rendering* of the title, so the file on disk is
 *     recognisable by the name shown in the list. It changes on rename.
 *
 * The filename is a sanitised form of the title, never the raw title: `\ / : * ?
 * " < > |`, control characters, Windows device names and trailing dots/spaces are
 * all illegal in a filename. The full title is preserved in `hana.title`, so the
 * panel still shows exactly what the user typed.
 *
 * `ctx.storage` is NOT the board store. It keeps exactly two things:
 * `ui:activeBoard` (which file the page is showing) and `boardpulse`, a change
 * signal — the host's `storage.global.onChanged` is the only broadcast channel it
 * offers, and files on disk fire nothing. Content goes to files, the signal goes
 * through storage, and neither is a copy of the other.
 *
 * The app process stays the single writer (开发记录 D3): every write goes through
 * this module's serialization queue, and the page reaches it over HTTP.
 */

export const DEFAULT_BOARD_ID = "main";
export const FILE_EXT = ".excalidraw";
/** Metadata namespace inside the file. Excalidraw ignores unknown top-level keys. */
export const HANA_KEY = "hana";
/** Legacy single-blob storage prefix. Read once, at migration. */
export const BOARD_PREFIX = "board:";
/** Change signal, so pages learn about a write without polling. */
export const PULSE_KEY = "boardpulse";

/**
 * Only the appState that still means something in a later session. The rest of
 * Excalidraw's appState is per-session UI state — open sidebar, active tool,
 * selection — and persisting it makes the same file behave differently on a
 * different machine.
 *
 * `zoom` / `scrollX` / `scrollY` are deliberately **not** here.
 *
 * The viewport is not part of the drawing, and storing it made the viewport part
 * of the *revision*. Every pan or zoom fires Excalidraw's `onChange`, which saved;
 * the saved scene then differed from the stored one only in those three fields,
 * and it bumped `rev` regardless. Two consequences, both real: panning around a
 * board silently invalidated the revision every other open window was holding
 * (turning a harmless look-around into a save conflict), and it rewrote a
 * possibly-megabyte file each time.
 *
 * The old behaviour is not replaced in kind: a board now opens fitted to its
 * content, which is what storing the viewport was trying to achieve and did not
 * — a stored position also goes *stale* the moment the drawing changes size, and
 * one board in this workspace opens onto empty space for exactly that reason.
 */
const PERSISTED_APP_STATE = [
  "viewBackgroundColor",
  "gridSize",
  "gridStep",
];

export function pickAppState(appState) {
  const out = {};
  if (!appState || typeof appState !== "object") return out;
  for (const key of PERSISTED_APP_STATE) {
    const value = appState[key];
    if (value !== undefined) out[key] = value;
  }
  return out;
}

/**
 * The fields that make a drawing what it is, in a fixed order.
 *
 * Written out rather than derived from the element's own keys, for two reasons:
 *
 *   - Bookkeeping must not count. Excalidraw rewrites `version`, `versionNonce`
 *     and `updated` on its own, and a difference in those alone is not a change
 *     to the drawing. An open-ended "everything else" list would let a future
 *     field of that kind join silently and make every save look like an edit.
 *   - `index` is left out on purpose: it is z-order, which the element array
 *     already encodes, and it is the field most likely to be renumbered by a
 *     round trip without anything moving.
 *
 * `version` is *not* used as a change signal, which is why the geometry is listed
 * explicitly. `expandElement` (boardFormat.js) preserves an existing element's
 * version when the model edits it, so "the version moved" is not a reliable proxy
 * for "the element moved".
 *
 * The tail of the list covers the persisted element fields added or carried by
 * `@excalidraw/excalidraw@0.18.0-6917251`: ellipse `arc`, sticky-note
 * `baseHeight`, text `baseFontSize`/`labelPosition`, line `polygon`, elbow
 * arrow `elbowed`/`fixedSegments`/`startIsSpecial`/`endIsSpecial`, freedraw
 * `pressures`/`simulatePressure`/`strokeOptions`, and base `created`/`customData`.
 * Transient keys (`lastCommittedPoint`) and the bookkeeping keys above stay out.
 */
const CONTENT_FIELDS = [
  "type",
  "x",
  "y",
  "width",
  "height",
  "angle",
  "strokeColor",
  "backgroundColor",
  "fillStyle",
  "strokeWidth",
  "strokeStyle",
  "roughness",
  "opacity",
  "groupIds",
  "frameId",
  "roundness",
  "seed",
  "isDeleted",
  "boundElements",
  "link",
  "locked",
  "text",
  "originalText",
  "fontSize",
  "fontFamily",
  "textAlign",
  "verticalAlign",
  "lineHeight",
  "autoResize",
  "containerId",
  "points",
  "startBinding",
  "endBinding",
  "startArrowhead",
  "endArrowhead",
  "fileId",
  "crop",
  "scale",
  "status",
  "name",
  "arc",
  "baseHeight",
  "baseFontSize",
  "labelPosition",
  "polygon",
  "elbowed",
  "fixedSegments",
  "startIsSpecial",
  "endIsSpecial",
  "pressures",
  "simulatePressure",
  "strokeOptions",
  "created",
  "customData",
];

/**
 * Defaults Excalidraw's `restore` fills in for a missing value, mirrored here
 * so a file written before a field existed compares equal to the same scene
 * read back from the live editor instead of costing a no-op write.
 *
 * Only fields with a non-null default are special-cased in `FIELD_READERS`:
 * `?? null` already makes a missing null-valued field (arc, baseFontSize,
 * labelPosition, created, ...) agree with an explicit null.
 */
const DEFAULT_STROKE_OPTIONS = Object.freeze({ variability: "variable", streamline: 0.5 });

/**
 * Fixed key order `{ variability, streamline }`. Returns `null` when the value
 * resolves to restore's default (or is absent), so elements without a custom
 * stroke style — every non-freedraw — emit `null` instead of a default object.
 */
function normalizeStrokeOptions(value) {
  if (!value || typeof value !== "object") return null;
  const variability =
    value.variability === "constant" || value.variability === "variable"
      ? value.variability
      : DEFAULT_STROKE_OPTIONS.variability;
  const streamline =
    typeof value.streamline === "number" && Number.isFinite(value.streamline)
      ? value.streamline
      : DEFAULT_STROKE_OPTIONS.streamline;
  if (
    variability === DEFAULT_STROKE_OPTIONS.variability &&
    streamline === DEFAULT_STROKE_OPTIONS.streamline
  ) {
    return null;
  }
  return { variability, streamline };
}

/**
 * Fields whose value can be an object or a list of objects, so their keys must
 * be sorted before stringifying. Numeric lists (`points`, `pressures`, `scale`,
 * `groupIds`) have no key order to normalise and go into the row untouched, so
 * a long freedraw is not rebuilt point by point on every comparison.
 */
const KEY_ORDER_FIELDS = new Set([
  "roundness",
  "boundElements",
  "startBinding",
  "endBinding",
  "crop",
  "fixedSegments",
  "arc",
  "customData",
]);

const isObject = (value) => value !== null && typeof value === "object";

/**
 * What a board file carried that is not part of the board record: unknown
 * top-level keys, the original appState and hana metadata, and unreferenced
 * image resources. Kept in a WeakMap so it never leaks into API responses but
 * still follows the board through buildBoard / rename / reorder.
 */
const boardExtras = new WeakMap();

function copyExtras(from, to) {
  const extras = from ? boardExtras.get(from) : null;
  if (extras) boardExtras.set(to, extras);
  return to;
}

/**
 * Shared empty pressures list for elements that carry none. Deliberately not
 * frozen: V8's JSON.stringify falls off its fast path for non-extensible
 * arrays, which made every element's row ~1µs slower.
 */
const EMPTY_PRESSURES = [];

/** Assign an own enumerable key, including a literal "__proto__" parsed from JSON. */
function setOwn(target, key, value) {
  if (key === "__proto__") {
    Object.defineProperty(target, key, { value, enumerable: true, writable: true, configurable: true });
  } else {
    target[key] = value;
  }
}

/**
 * Sort object keys recursively so nested key order never looks like an edit.
 * Returns the input itself when nothing needed reordering, so a value that is
 * already canonical (`roundness: { type, value }`, `arc: { start, sweep }`, a
 * plain number list) costs no copy at all.
 */
function canonicalValue(value) {
  if (Array.isArray(value)) {
    // A list of primitives is its own canonical order; hand it back as-is.
    if (!value.some(isObject)) return value;
    let changed = false;
    const out = value.map((item) => {
      const next = canonicalValue(item);
      if (next !== item) changed = true;
      return next;
    });
    return changed ? out : value;
  }
  if (!isObject(value)) return value;
  const keys = Object.keys(value);
  let ordered = true;
  for (let i = 1; i < keys.length; i++) {
    if (keys[i - 1] > keys[i]) {
      ordered = false;
      break;
    }
  }
  if (ordered) {
    // Keys are already sorted: only rebuild if some nested value changed.
    let out = null;
    for (let i = 0; i < keys.length; i++) {
      const key = keys[i];
      const item = value[key];
      if (item === undefined) continue;
      const next = isObject(item) ? canonicalValue(item) : item;
      if (out) {
        setOwn(out, key, next);
      } else if (next !== item) {
        out = {};
        for (let j = 0; j < i; j++) {
          const earlier = keys[j];
          if (value[earlier] !== undefined) setOwn(out, earlier, value[earlier]);
        }
        setOwn(out, key, next);
      }
    }
    return out ?? value;
  }
  keys.sort();
  const out = {};
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i];
    const item = value[key];
    if (item === undefined) continue;
    setOwn(out, key, isObject(item) ? canonicalValue(item) : item);
  }
  return out;
}

/**
 * One reader per `CONTENT_FIELDS` entry, built once at module load: the value a
 * field contributes to the signature, with restore defaults folded in and key
 * order normalised only where an object can occur.
 */
const FIELD_READERS = CONTENT_FIELDS.map((field) => {
  switch (field) {
    case "polygon":
    case "elbowed":
    case "startIsSpecial":
    case "endIsSpecial":
      return (el) => el?.[field] ?? false;
    case "pressures":
      return (el) => (Array.isArray(el?.pressures) ? el.pressures : EMPTY_PRESSURES);
    case "strokeOptions":
      return (el) => normalizeStrokeOptions(el?.strokeOptions);
    case "fixedSegments":
      // restore drops an empty segment list to null; the constructor starts it as [].
      return (el) => {
        const value = el?.fixedSegments;
        if (Array.isArray(value) && value.length === 0) return null;
        return canonicalValue(value ?? null);
      };
    case "baseHeight":
      // restore seeds a missing sticky-note baseHeight from its height.
      return (el) => el?.baseHeight ?? (el?.type === "stickynote" ? el?.height ?? null : null);
    default:
      if (KEY_ORDER_FIELDS.has(field)) return (el) => canonicalValue(el?.[field] ?? null);
      return (el) => el?.[field] ?? null;
  }
});

/**
 * A stable fingerprint of the elements and appState a scene would store.
 *
 * Compared against the same function applied to what is already on disk, so that
 * a write which changes nothing is recognised and skipped. Two sources are being
 * compared — a scene that came out of a JSON file and one that came out of the
 * live editor — so the fingerprint is built by **projecting a fixed field list**,
 * never by `JSON.stringify`-ing the objects. The same element read from a file and
 * from Excalidraw can carry its keys in a different order, and a raw stringify
 * would call that a change and write the file again, which is the exact cost this
 * exists to avoid.
 *
 * Image resources are deliberately *not* part of this string. Serialising them
 * meant every comparison rebuilt every data URL, so a board with ~40 MiB of
 * embedded images paid tens of milliseconds twice per write to find out that
 * nothing had changed. `sameSceneContent` compares them separately, by value.
 */
export function sceneContentSignature(elements, appState) {
  const list = Array.isArray(elements) ? elements : [];
  const rows = list.map((el) => {
    // `?? null` normalises a missing key to an explicit null so both sources
    // agree; it leaves `false` and `0` alone, which are real values here.
    const row = [el?.id ?? null];
    for (let i = 0; i < FIELD_READERS.length; i++) row.push(FIELD_READERS[i](el));
    return JSON.stringify(row);
  });
  return `${rows.join("\n")}\u0000${JSON.stringify(pickAppState(appState))}`;
}

/**
 * Whether two scenes would store the same thing.
 *
 * Element and appState fields first, because that string is small and most writes
 * that reach here differ in it. Image resources only when that agrees, and by
 * exact value: a length-plus-sample comparison would call two images of the same
 * size that differ only in the middle equal, and a write that silently dropped a
 * real image change would report success.
 */
export function sameSceneContent(a, b) {
  if (sceneContentSignature(a?.elements, a?.appState) !== sceneContentSignature(b?.elements, b?.appState)) {
    return false;
  }
  return sameFilesSnapshot(
    filesSnapshot(sceneFiles(a?.elements, a?.files)),
    filesSnapshot(sceneFiles(b?.elements, b?.files)),
  );
}

/* ------------------------------------------------------------------ *
 * Where boards live
 * ------------------------------------------------------------------ */

// `boardsDir` lives in `boardDirectoryIndex.js` beside the per-directory index
// state keyed by it, and is re-exported above so the store's interface is unchanged.
const fullPath = (sdk, name) => `${boardsDir(sdk)}/${name}`;

/** Board ids travel in URLs and storage keys: keep them safe ASCII. */
export const isSafeBoardId = (id) => isSafeBoardIdValue(id);

export function newBoardId() {
  return `b${Date.now().toString(36)}${Math.floor(Math.random() * 1296).toString(36)}`;
}

const cleanTitle = (title) => {
  const t = typeof title === "string" ? title.trim() : "";
  return (t || "未命名画板").slice(0, 60);
};

/* ------------------------------------------------------------------ *
 * Filenames
 * ------------------------------------------------------------------ */

/** Characters Windows forbids in a filename, plus control codes. */
const ILLEGAL_IN_NAME = /[<>:"/\\|?*\u0000-\u001f]/g;
/** Device names that mean something special even with an extension. */
const RESERVED_NAMES = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;
const MAX_STEM = 64;

/** Trim illegal characters and length without splitting a surrogate pair. */
function sanitizeStem(title, fallback) {
  let stem = String(title ?? "")
    .replace(ILLEGAL_IN_NAME, " ")
    .replace(/\s+/g, " ")
    .trim();
  // Windows silently strips a trailing dot or space, which would make the file
  // we asked for differ from the file that appears — so strip it ourselves.
  stem = stem.replace(/[. ]+$/, "");
  if (stem && RESERVED_NAMES.test(stem)) stem = `${stem}_`;
  stem = [...stem].slice(0, MAX_STEM).join("").replace(/[. ]+$/, "");
  return stem || fallback;
}

/**
 * The filename a board's title maps to.
 *
 * Falls back to the id when the title has nothing usable left after sanitising —
 * a title of `???` would otherwise produce an empty stem. This only affects the
 * name on disk; the panel keeps showing the original title.
 */
export function filenameForTitle(title, id) {
  return `${sanitizeStem(title, id)}${FILE_EXT}`;
}

/** Case-insensitive because Windows and macOS treat names that way. */
const nameKey = (name) => name.toLowerCase();

/**
 * A name in `desired` that no existing file holds.
 *
 * Two boards may legitimately share a title, so the second becomes
 * `Title (2).excalidraw`. `taken` is passed in when the caller already listed the
 * directory, to avoid a second readdir.
 */
function freeName(desired, taken) {
  if (!taken.has(nameKey(desired))) return desired;
  const stem = desired.slice(0, -FILE_EXT.length);
  for (let n = 2; n < 1000; n++) {
    const candidate = `${stem} (${n})${FILE_EXT}`;
    if (!taken.has(nameKey(candidate))) return candidate;
  }
  // A thousand boards with one title is not a real scenario; refuse to loop.
  throw new Error(`cannot find a free filename for ${desired}`);
}

async function listFilenames(sdk) {
  try {
    return await fs.readdir(boardsDir(sdk));
  } catch (err) {
    if (err?.code === "ENOENT") return [];
    throw err;
  }
}

/* ------------------------------------------------------------------ *
 * File format
 * ------------------------------------------------------------------ */

/** Collect the top-level keys this app does not manage, so a save keeps them. */
function collectTopExtras(raw) {
  const top = {};
  for (const key of Object.keys(raw)) {
    if (key === "elements" || key === "appState" || key === "files" || key === HANA_KEY) continue;
    setOwn(top, key, raw[key]);
  }
  return top;
}

/** Board record -> standard `.excalidraw` document, preserving unknown fields. */
function toFile(board) {
  const extras = boardExtras.get(board) || {};
  const scene = board.scene || {};
  const elements = Array.isArray(scene.elements) ? scene.elements : [];
  const sceneFileMap = sceneFiles(elements, scene.files);

  // Unknown/unreferenced resources from an external document stay in the file;
  // referenced resources follow the scene as before.
  const files = {};
  if (extras.unreferencedFiles && typeof extras.unreferencedFiles === "object") {
    for (const key of Object.keys(extras.unreferencedFiles)) {
      if (!Object.hasOwn(sceneFileMap, key)) setOwn(files, key, extras.unreferencedFiles[key]);
    }
  }
  for (const key of Object.keys(sceneFileMap)) setOwn(files, key, sceneFileMap[key]);

  // Excalidraw's appState carries per-session fields; a file that already had
  // them keeps them, while the managed fields follow the live scene.
  const appState = {};
  if (extras.appState && typeof extras.appState === "object" && !Array.isArray(extras.appState)) {
    for (const key of Object.keys(extras.appState)) setOwn(appState, key, extras.appState[key]);
  }
  const picked = pickAppState(scene.appState);
  for (const key of Object.keys(picked)) setOwn(appState, key, picked[key]);

  const hana = {};
  if (extras.hana && typeof extras.hana === "object" && !Array.isArray(extras.hana)) {
    for (const key of Object.keys(extras.hana)) setOwn(hana, key, extras.hana[key]);
  }
  setOwn(hana, "id", board.id);
  setOwn(hana, "title", board.title);
  if (Number.isFinite(board.order)) setOwn(hana, "order", board.order);
  else delete hana.order;
  setOwn(hana, "rev", board.rev);
  setOwn(hana, "createdAt", board.createdAt);
  setOwn(hana, "updatedAt", board.updatedAt);
  setOwn(hana, "updatedBy", board.updatedBy);
  // Only an agent-written board carries a name; a user edit clears the old one.
  if (board.updatedBy === "agent" && board.updatedByName) setOwn(hana, "updatedByName", board.updatedByName);
  else delete hana.updatedByName;

  const out = {};
  if (extras.top && typeof extras.top === "object") {
    for (const key of Object.keys(extras.top)) setOwn(out, key, extras.top[key]);
  }
  if (out.type === undefined) out.type = "excalidraw";
  if (out.version === undefined) out.version = 2;
  if (out.source === undefined) out.source = "hana-excalidraw";
  out.elements = elements;
  out.appState = appState;
  out.files = files;
  out[HANA_KEY] = hana;
  return out;
}

/** A broken document must be rejected, never read as an empty canvas. */
function assertBoardDocument(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("画板文件格式无效");
  }
  if (!Array.isArray(raw.elements)) throw new Error("画板文件缺少 elements 数组");
  for (const el of raw.elements) {
    if (!el || typeof el !== "object" || Array.isArray(el)) {
      throw new Error("画板文件包含无效图元");
    }
  }
  if (raw.appState != null && (typeof raw.appState !== "object" || Array.isArray(raw.appState))) {
    throw new Error("画板文件 appState 无效");
  }
  if (raw.files != null && (typeof raw.files !== "object" || Array.isArray(raw.files))) {
    throw new Error("画板文件 files 无效");
  }
  if (raw[HANA_KEY] != null && (typeof raw[HANA_KEY] !== "object" || Array.isArray(raw[HANA_KEY]))) {
    throw new Error("画板文件 hana 元数据无效");
  }
}

/**
 * `.excalidraw` document -> candidate board record plus the pieces its identity
 * depends on. The id itself is assigned by the directory pass, because an
 * external file's assigned id may need to avoid ids already owned by others.
 *
 * A file without a valid `hana.id` is legitimate: a diagram made in Excalidraw
 * and dropped into the folder. Its filename stem becomes its title, while its id
 * is stable and independent of the filename.
 *
 * For a file that *does* carry metadata, the title wins: the filename follows it,
 * not the other way round. That is the rule the panel depends on.
 */
function parseBoardCandidate(idFromName, raw, mtimeMs, stat, text) {
  assertBoardDocument(raw);
  const meta =
    raw?.[HANA_KEY] && typeof raw[HANA_KEY] === "object" && !Array.isArray(raw[HANA_KEY])
      ? raw[HANA_KEY]
      : {};
  const num = (v, fallback) => (Number.isFinite(v) ? v : fallback);
  const explicitId = typeof meta.id === "string" && isSafeBoardId(meta.id) ? meta.id : null;
  const legacyId = legacyIdFromFilename(idFromName);
  const fileKey = fileIdentityKey(stat);
  const generatedId =
    generateExternalId(stat, typeof text === "string" ? text : JSON.stringify(raw)) ||
    generateExternalId(null, JSON.stringify(raw));
  const sceneFileMap = sceneFiles(raw?.elements, raw?.files);
  const unreferencedFiles = {};
  if (raw?.files && typeof raw.files === "object" && !Array.isArray(raw.files)) {
    for (const key of Object.keys(raw.files)) {
      if (!Object.hasOwn(sceneFileMap, key)) setOwn(unreferencedFiles, key, raw.files[key]);
    }
  }
  const board = {
    id: explicitId ?? "",
    title: typeof meta.title === "string" && meta.title.trim() ? meta.title : idFromName,
    order: Number.isFinite(meta.order) ? meta.order : undefined,
    rev: num(meta.rev, 0),
    createdAt: num(meta.createdAt, mtimeMs),
    updatedAt: num(meta.updatedAt, mtimeMs),
    updatedBy: meta.updatedBy === "agent" ? "agent" : "user",
    ...(meta.updatedBy === "agent" && cleanAgentName(meta.updatedByName)
      ? { updatedByName: cleanAgentName(meta.updatedByName) }
      : {}),
    scene: {
      type: "excalidraw",
      version: 2,
      source: "hana-excalidraw",
      appState: pickAppState(raw?.appState),
      elements: raw.elements,
      files: sceneFileMap,
    },
  };
  boardExtras.set(board, {
    top: collectTopExtras(raw),
    appState: raw.appState && typeof raw.appState === "object" && !Array.isArray(raw.appState) ? raw.appState : null,
    hana: raw[HANA_KEY] && typeof raw[HANA_KEY] === "object" && !Array.isArray(raw[HANA_KEY]) ? raw[HANA_KEY] : null,
    unreferencedFiles,
    external: !explicitId,
    fileKey,
    legacyId,
    generatedId,
  });
  return { board, explicitId, legacyId, fileKey, generatedId, stem: idFromName };
}

/* ------------------------------------------------------------------ *
 * Single-writer serialization
 * ------------------------------------------------------------------ */

const queues = new Map();

/** Run `task` after any earlier task for the same board, never concurrently. */
export function serialize(boardId, task) {
  const previous = queues.get(boardId) || Promise.resolve();
  const run = previous.then(task, task);
  // The queue tail swallows failures so one rejected write cannot wedge the board.
  const tail = run.then(
    () => {},
    () => {},
  );
  queues.set(boardId, tail);
  // Drop the slot only if it is still this tail: a task queued after us replaces
  // the entry, and must keep its own tail for the next waiter to chain on.
  tail.then(() => {
    if (queues.get(boardId) === tail) queues.delete(boardId);
  });
  return run;
}

/** Test observability for the tail-reference cleanup above. */
export function serializeQueueSize() {
  return queues.size;
}

/**
 * Reserved queue keys. A board id must start with a letter or digit
 * (`isSafeBoardId`), so no real board can collide with one of these.
 *
 * Lock order — never invert it:
 *
 *   ORDER_LOCK -> per-board id -> migrate lock -> NAMESPACE_LOCK
 *
 * `NAMESPACE_LOCK` is a leaf: it guards every directory-wide filename allocation
 * and the write that lands on that name, and nothing inside it waits for another
 * lock. Everything else nests inside it in one direction only: `createBoard`
 * holds ORDER_LOCK and then takes per-board locks through `persistOrder`, while a
 * per-board task may take the migrate lock through `readBoard` -> `ensureNormalized`.
 * Serializing filename allocation per board instead would let those two orders
 * cross.
 */
const ORDER_LOCK = "__order__";
const NAMESPACE_LOCK = "__namespace__";
const migrateLock = (dir) => `__migrate__:${dir}`;

function withNamespaceLock(task) {
  return serialize(NAMESPACE_LOCK, task);
}

/* ------------------------------------------------------------------ *
 * Reading
 * ------------------------------------------------------------------ */

function newestByBoardId(entries, getBoard) {
  const byId = new Map();
  for (const entry of entries) {
    const board = getBoard(entry);
    const previous = byId.get(board.id);
    if (!previous || board.updatedAt > getBoard(previous).updatedAt) byId.set(board.id, entry);
  }
  return byId;
}

/**
 * Identity allocation and retirement (`assignBoardIds`, `retirePreviousIdentities`,
 * `mergeRetiredMemory`) live in `boardIdentityAssign.js`: pure functions over the
 * scan's candidates and the external ledger, with no file, index or lock access.
 */

/** Read every board file. Invalid files are skipped, not fatal. */
// Reads can overlap. Only a still-current scan may publish identities or retire IDs.
// A rename spans two paths, so readers must also wait out its intermediate state.
const scanStates = new Map();
function scanState(sdk) {
  const dir = boardsDir(sdk);
  if (!scanStates.has(dir)) scanStates.set(dir, { epoch: 0, next: 0, published: 0, writers: new Set() });
  return scanStates.get(dir);
}
async function changingDirectory(sdk, operation) {
  const state = scanState(sdk);
  let done;
  const pending = new Promise(resolve => { done = resolve; });
  state.writers.add(pending);
  state.epoch++;
  try { return await operation(); }
  finally { state.epoch++; state.writers.delete(pending); done(); }
}
const retryScan = Symbol('retry scan');
async function stableScan(sdk, collect) {
  const state = scanState(sdk);
  for (let i = 0; i < 8; i++) {
    while (state.writers.size) await Promise.all([...state.writers]);
    const epoch = state.epoch;
    const ticket = ++state.next;
    const result = await collect(sdk, () => {
      if (state.epoch !== epoch || ticket < state.published) return false;
      state.published = ticket;
      return true;
    });
    if (result !== retryScan && state.epoch === epoch && ticket >= state.published) return result;
  }
  throw new Error('画板目录正在连续更新，请刷新重试');
}

const temporaryIO = new Set(['EBUSY', 'EPERM', 'EACCES']);
async function readForScan(operation) {
  for (let attempt = 0; ; attempt++) {
    try { return await operation(); }
    catch (error) {
      if (!temporaryIO.has(error?.code)) throw error;
      if (attempt >= 2) throw Object.assign(new Error('文件暂时无法读取，列表不完整，请刷新重试'), { code: error.code, cause: error });
      await new Promise(resolve => setTimeout(resolve, 20 * (attempt + 1)));
    }
  }
}
function scanBoards(sdk) { return stableScan(sdk, collectBoards); }
async function collectBoards(sdk, publish) {
  const names = await listFilenames(sdk);
  const boardNames = names.filter((name) => name.endsWith(FILE_EXT));
  const ledger = await getExternalLedger(sdk.dataDir);
  const previousIdentities = new Map(identityIndex(sdk));
  const candidates = [];
  for (const name of boardNames) {
    let text;
    let raw;
    let stat;
    try {
      [text, stat] = await readForScan(() => Promise.all([
        fs.readFile(fullPath(sdk, name), "utf8"),
        fs.stat(fullPath(sdk, name), { bigint: true }),
      ]));
      raw = JSON.parse(text);
    } catch (err) {
      if (temporaryIO.has(err?.code)) throw err;
      console.warn(`[excalidraw] skipping unreadable board file ${name}:`, err?.message || err);
      continue;
    }
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
    try {
      const mtimeMs = typeof stat.mtimeNs === "bigint" ? mtimeMsFromNs(stat.mtimeNs) : Number(stat.mtimeMs);
      const candidate = parseBoardCandidate(name.slice(0, -FILE_EXT.length), raw, mtimeMs, stat, text);
      candidate.name = name;
      candidates.push(candidate);
    } catch (err) {
      console.warn(`[excalidraw] skipping invalid board file ${name}:`, err?.message || err);
    }
  }

  if (!publish()) return retryScan;
  const memoryRetired = retiredIdSet(sdk);
  const retiredChanged = retirePreviousIdentities(ledger, previousIdentities, candidates, memoryRetired);
  const memoryChanged = mergeRetiredMemory(ledger, memoryRetired);
  const { ambiguous, changed } = assignBoardIds(candidates, ledger);
  for (const candidate of candidates) {
    candidate.board.id = candidate.assignedId;
    if (!candidate.explicitId && Number.isFinite(ledger.orders[candidate.assignedId])) {
      candidate.board.order = ledger.orders[candidate.assignedId];
    }
  }

  // Deduplicate by id. An interrupted rename can leave two files for one board —
  // the new one is written before the old is removed, on purpose — and both would
  // otherwise list as separate boards. The newer copy wins; duplicate ids remain
  // recorded so a read/save/rename/delete can refuse the ambiguity.
  const found = candidates.map((candidate) => ({ board: candidate.board, name: candidate.name }));
  const byId = newestByBoardId(found, (entry) => entry.board);
  const index = directoryIndex(sdk);
  index.clear();
  for (const [id, entry] of byId) index.set(id, entry.name);
  const identities = identityIndex(sdk);
  identities.clear();
  for (const candidate of candidates) {
    identities.set(candidate.name, { id: candidate.assignedId, fileKey: candidate.fileKey });
  }
  setDuplicateIds(sdk, ambiguous);
  markListedNames(sdk, boardNames);
  if (changed || retiredChanged || memoryChanged) {
    markExternalLedgerDirty(sdk.dataDir);
    await flushExternalLedger(sdk.dataDir);
  }
  return [...byId.values()];
}

/** Rescan when the directory listing changed since the last index build. */
async function refreshDirectoryIfChanged(sdk) {
  const known = listedNames(sdk);
  const names = (await listFilenames(sdk)).filter((name) => name.endsWith(FILE_EXT));
  if (!known || known.size !== names.length) {
    await scanBoards(sdk);
    return;
  }
  for (const name of names) {
    if (!known.has(name)) {
      await scanBoards(sdk);
      return;
    }
  }
}

/** Where a board currently lives, or null. Rescans once when the cache misses. */
async function resolveFilename(sdk, id) {
  const cached = directoryIndex(sdk).get(id);
  if (cached) return cached;
  const entries = await scanBoards(sdk);
  return entries.find((e) => e.board.id === id)?.name ?? null;
}

/**
 * The absolute path of a board's file, or null when it has none yet.
 *
 * For "show me this file in Explorer" — the one feature that cannot be served
 * from inside the app, because the host exposes no shell to a card (verified
 * against the shipped bundle: no `showItemInFolder`, no `openPath`, no
 * `shell.openExternal`). The path is derived from the store's own index, never
 * from the request, so this cannot be pointed at an arbitrary file.
 */
export async function boardFilePath(sdk, id) {
  if (!isSafeBoardId(id)) return null;
  await ensureNormalized(sdk);
  const fromCache = await cachedBoardPath(sdk, id);
  if (fromCache) return fromCache;
  const entry = await readBoardEntry(sdk, id);
  return entry ? fullPath(sdk, entry.name) : null;
}

/**
 * The path proven by a cached summary, or null when the full read must decide.
 *
 * `listBoardSummaries` already parsed every file once and kept only its id,
 * timestamps and a stat fingerprint (directory + filename keyed). For "show me
 * this file" the only question is which file holds board `id`, and a summary
 * whose file still has the same high-resolution fingerprint answers it without
 * reading the scene (which can be tens of MiB of embedded images).
 *
 * The fingerprint is the security boundary, not an optimisation detail: an
 * externally swapped file changes size/time/identity, so a mismatch falls back
 * to the full read, which checks `hana.id` before returning a path. Anything
 * less trustworthy (no cache, no candidate, untrusted stat) also falls back to
 * the previous behaviour. Duplicate ids resolve like `scanBoards`: the newer
 * `updatedAt` wins (first on a tie).
 */
async function cachedBoardPath(sdk, id) {
  const cache = summaryIndex.get(boardsDir(sdk));
  if (!cache || cache.size === 0) return null;
  let bestName = null;
  let bestEntry = null;
  for (const [name, entry] of cache) {
    if (!entry || entry.summary?.id !== id || !entry.fingerprint) continue;
    if (!bestEntry || entry.summary.updatedAt > bestEntry.summary.updatedAt) {
      bestName = name;
      bestEntry = entry;
    }
  }
  if (!bestEntry) return null;
  let stat;
  try {
    stat = await fs.stat(fullPath(sdk, bestName), { bigint: true });
  } catch {
    return null;
  }
  const stamp = summaryFingerprint(stat);
  if (!stamp || !sameFingerprint(bestEntry.fingerprint, stamp)) return null;
  return fullPath(sdk, bestName);
}

/**
 * Read one board. Used internally by the migration, which must not re-enter it.
 *
 * Prefer `readBoard`: a read that skips migration can report "this board does not
 * exist" while its content is still sitting in legacy storage.
 */
function sameFileVersion(a, b) {
  return a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;
}

async function assertFileVersion(sdk, entry) {
  const stat = await fs.stat(fullPath(sdk, entry.name), { bigint: true });
  if (!sameFileVersion(entry.stat, stat)) throw new Error("画板文件已被替换或修改，请重新读取");
}

async function readBoardEntry(sdk, id, includeSource = false) {
  if (!isSafeBoardId(id)) return null;
  await refreshDirectoryIfChanged(sdk);
  const duplicates = duplicateIds(sdk)?.get(id);
  if (duplicates && duplicates.length > 1) {
    throw new Error(`画板 ID "${id}" 对应多个文件（${duplicates.join("、")}），存在歧义，已拒绝操作`);
  }
  const ledger = await getExternalLedger(sdk.dataDir);
  for (let attempt = 0; attempt < 2; attempt++) {
    const name = await resolveFilename(sdk, id);
    if (!name) return null;
    let replaced = false;
    try {
      const file = await fs.open(fullPath(sdk, name), "r");
      try {
        const before = await file.stat({ bigint: true });
        const text = await file.readFile("utf8");
        const raw = JSON.parse(text);
        const stat = await file.stat({ bigint: true });
        if (!sameFileVersion(before, stat)) throw new Error("读取期间画板文件已变化，请重试");
        const mtimeMs = typeof stat.mtimeNs === "bigint" ? mtimeMsFromNs(stat.mtimeNs) : Number(stat.mtimeMs);
        const candidate = parseBoardCandidate(
          name.slice(0, -FILE_EXT.length),
          raw,
          mtimeMs,
          stat,
          text,
        );
        let assignedId = candidate.explicitId;
        if (!assignedId) {
          const remembered = identityIndex(sdk).get(name);
          if (remembered && remembered.fileKey && candidate.fileKey && remembered.fileKey !== candidate.fileKey) {
            // Same path, different file identity: this is a replacement, not the
            // file the cached id belonged to. Rebuild identity (which retires the
            // old id) instead of letting the old id point at new content.
            replaced = true;
          } else if (remembered && remembered.fileKey && remembered.fileKey === candidate.fileKey && isSafeBoardId(remembered.id)) {
            assignedId = remembered.id;
          } else {
            const stored = candidate.fileKey ? ledger.identities[candidate.fileKey] : null;
            const retiredHere = retiredIdSet(sdk);
            const historicalIds = new Set(Object.values(ledger.identities || {}));
            if (stored && isSafeBoardId(stored) && !ledger.retired?.[stored] && !retiredHere.has(stored)) {
              assignedId = stored;
            } else if (
              candidate.legacyId &&
              !ledger.retired?.[candidate.legacyId] &&
              !retiredHere.has(candidate.legacyId) &&
              !historicalIds.has(candidate.legacyId)
            ) {
              assignedId = candidate.legacyId;
            } else assignedId = candidate.generatedId;
          }
        }
        if (!replaced) {
          candidate.board.id = assignedId;
          if (!candidate.explicitId && Number.isFinite(ledger.orders[assignedId])) {
            candidate.board.order = ledger.orders[assignedId];
          }
          if (assignedId === id) {
            identityIndex(sdk).set(name, { id: assignedId, fileKey: candidate.fileKey });
            return { board: candidate.board, name, stat, ...(includeSource ? { source: text } : {}) };
          }
        }
      } finally {
        await file.close();
      }
    } catch (err) {
      if (err?.code !== "ENOENT") throw err;
    }
    if (replaced) {
      directoryIndex(sdk).delete(id);
      await scanBoards(sdk);
      if (!directoryIndex(sdk).get(id)) return null;
      continue;
    }
    directoryIndex(sdk).delete(id);
  }
  return null;
}

async function readBoardRaw(sdk, id) {
  return (await readBoardEntry(sdk, id))?.board ?? null;
}

/**
 * Read one board, migrating legacy storage first.
 *
 * The migration MUST run before the read answers. This is not tidiness — it is
 * the fix for a data-loss bug: the page read its board before the migration had
 * written the file, got "no such board", and painted an empty canvas. It then
 * adopted the post-migration revision from a separate read, and its next
 * autosave wrote that emptiness back over 36 real elements at a perfectly valid
 * base revision. Reading is the first thing that happens, so reading is where the
 * migration has to be guaranteed.
 */
export async function readBoard(sdk, id) {
  await ensureNormalized(sdk);
  return readBoardRaw(sdk, id);
}

/**
 * File order is stored, not derived.
 *
 * Sorting by `updatedAt` means the list rearranges itself every time anything is
 * edited, which fights a user who has arranged their own files. So `order` is
 * authoritative once present, and the fallback chain only exists for files
 * written before this app managed them: `order` -> `createdAt` -> `updatedAt` -> `id`.
 * A deterministic total order matters — an unstable sort makes rows jump.
 */
function compareBoardOrder(a, b) {
  const ao = Number.isFinite(a.order) ? a.order : Number.POSITIVE_INFINITY;
  const bo = Number.isFinite(b.order) ? b.order : Number.POSITIVE_INFINITY;
  if (ao !== bo) return ao - bo;
  const ac = Number.isFinite(a.createdAt) ? a.createdAt : 0;
  const bc = Number.isFinite(b.createdAt) ? b.createdAt : 0;
  if (ac !== bc) return ac - bc;
  const au = Number.isFinite(a.updatedAt) ? a.updatedAt : 0;
  const bu = Number.isFinite(b.updatedAt) ? b.updatedAt : 0;
  if (au !== bu) return au - bu;
  return String(a.id).localeCompare(String(b.id));
}

export async function listBoards(sdk) {
  await ensureNormalized(sdk);
  const entries = await scanBoards(sdk);
  return entries.map((e) => e.board).sort(compareBoardOrder);
}

/**
 * Summaries for the panel list and in-chat preview.
 *
 * A summary is metadata plus element counts by type — no elements and above all
 * no image bytes. Building it from `listBoards` meant reading and parsing every
 * full board file, including every embedded data URL, on every poll. This scan
 * keeps only summaries, keyed by directory and filename, and reuses one while
 * the file's stat fingerprint is unchanged.
 *
 * The fingerprint is the filesystem's high-resolution `mtimeNs`/`ctimeNs`, the
 * byte size and the file identity (`dev` + `ino`). A file rewritten outside the
 * app changes time and/or size; a file replaced atomically changes identity; a
 * deleted or renamed file disappears from the listing, which drops its entry and
 * makes the new name a miss. When a stat cannot give all of those (missing bigint
 * fields, zero timestamp or identity), the cache is not trusted and the original
 * file is read. Full reads (`readBoard`, `listBoards`) and the migration are
 * untouched.
 */
const summaryIndex = new Map();

function summaryFingerprint(stat) {
  if (!stat || typeof stat !== "object") return null;
  const { mtimeNs, ctimeNs, size, dev, ino } = stat;
  if (
    typeof mtimeNs !== "bigint" ||
    typeof ctimeNs !== "bigint" ||
    typeof size !== "bigint" ||
    typeof dev !== "bigint" ||
    typeof ino !== "bigint"
  ) {
    return null;
  }
  if (mtimeNs <= 0n || ctimeNs <= 0n || size < 0n || dev <= 0n || ino <= 0n) return null;
  return { mtimeNs, ctimeNs, size, dev, ino };
}

function sameFingerprint(a, b) {
  return (
    a.mtimeNs === b.mtimeNs &&
    a.ctimeNs === b.ctimeNs &&
    a.size === b.size &&
    a.dev === b.dev &&
    a.ino === b.ino
  );
}

/** The same `mtimeMs` value a plain `fs.Stats` reports, without a second stat. */
function mtimeMsFromNs(ns) {
  return Number(ns / 1_000_000_000n) * 1000 + Number(ns % 1_000_000_000n) / 1e6;
}

function summarizeBoard(board) {
  const els = board?.scene?.elements ?? [];
  const live = els.filter((e) => !e.isDeleted);
  const types = {};
  for (const e of live) types[e.type] = (types[e.type] || 0) + 1;
  return {
    id: board.id,
    title: board.title,
    rev: board.rev,
    updatedAt: board.updatedAt,
    updatedBy: board.updatedBy,
    ...(board.updatedBy === "agent" && board.updatedByName ? { updatedByName: board.updatedByName } : {}),
    count: live.length,
    types,
    // Internal only: sorting and duplicate resolution use these, never the payload.
    order: board.order,
    createdAt: board.createdAt,
  };
}

function publicBoardSummary(summary) {
  return {
    id: summary.id,
    title: summary.title,
    rev: summary.rev,
    updatedAt: summary.updatedAt,
    updatedBy: summary.updatedBy,
    ...(summary.updatedByName ? { updatedByName: summary.updatedByName } : {}),
    count: summary.count,
    types: { ...summary.types },
  };
}

export function boardListWarning(sdk, boards) {
  const stale = boards.some(board => board.unavailable);
  return [migrationWarning(sdk), filenameWarnings.get(boardsDir(sdk)), stale && '部分文件暂时无法读取，当前显示上次的画板摘要。'].filter(Boolean).join(' ');
}

export async function listBoardSummaries(sdk) {
  await ensureNormalized(sdk);
  return stableScan(sdk, collectSummaries);
}
async function collectSummaries(sdk, publish) {
  const dir = boardsDir(sdk);
  let cache = summaryIndex.get(dir);
  if (!cache) {
    cache = new Map();
    summaryIndex.set(dir, cache);
  }
  const ledger = await getExternalLedger(sdk.dataDir);
  const previousIdentities = new Map(identityIndex(sdk));

  const names = await listFilenames(sdk);
  const boardNames = names.filter((name) => name.endsWith(FILE_EXT));
  const candidates = [];
  const present = new Set();
  const invalid = new Set();
  const unavailable = new Set();
  function retainCached(name, err) {
    if (!temporaryIO.has(err?.code)) return false;
    if (!cache.has(name)) throw err;
    unavailable.add(name);
    return true;
  }
  for (const name of boardNames) {
    present.add(name);
    const file = fullPath(sdk, name);

    let before;
    try {
      before = await readForScan(() => fs.stat(file, { bigint: true }));
    } catch (err) {
      if (retainCached(name, err)) continue;
      console.warn(`[excalidraw] skipping unreadable board file ${name}:`, err?.message || err);
      invalid.add(name);
      continue;
    }

    const stamp = summaryFingerprint(before);
    const cached = stamp ? cache.get(name) : null;
    if (cached && cached.identity && sameFingerprint(cached.fingerprint, stamp)) {
      candidates.push({
        name,
        cached: true,
        cacheEntry: cached,
        summary: cached.summary,
        ...cached.identity,
      });
      continue;
    }

    let text;
    let raw;
    let after;
    try {
      text = await readForScan(() => fs.readFile(file, "utf8"));
      raw = JSON.parse(text);
      after = await readForScan(() => fs.stat(file, { bigint: true }));
    } catch (err) {
      if (retainCached(name, err)) continue;
      console.warn(`[excalidraw] skipping unreadable board file ${name}:`, err?.message || err);
      invalid.add(name);
      continue;
    }
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      invalid.add(name);
      continue;
    }

    let candidate;
    try {
      // Keeps the original metadata rules — filename fallback, title preference,
      // default order/rev/timestamps, image validation — and the resulting scene
      // is immediately discarded so no image data enters the summary cache.
      const mtimeMs = typeof after.mtimeNs === "bigint"
        ? mtimeMsFromNs(after.mtimeNs)
        : Number(after.mtimeMs);
      candidate = parseBoardCandidate(name.slice(0, -FILE_EXT.length), raw, mtimeMs, after, text);
      candidate.name = name;
    } catch (err) {
      console.warn(`[excalidraw] skipping invalid board file ${name}:`, err?.message || err);
      invalid.add(name);
      continue;
    }
    // Cache only when both stats were trustworthy and the file did not change
    // while it was being read. Otherwise this answer stands but is not reused.
    const afterStamp = summaryFingerprint(after);
    candidate.beforeStamp = stamp;
    candidate.afterStamp = afterStamp;
    candidate.canCache = Boolean(stamp && afterStamp && sameFingerprint(stamp, afterStamp));
    candidates.push(candidate);
  }

  if (!publish()) return retryScan;
  for (const name of invalid) cache.delete(name);
  if (unavailable.size) {
    // No identity decisions from a partial directory. Only show previous metadata.
    const rows = candidates.map(candidate => {
      if (candidate.cached) return { name: candidate.name, summary: candidate.summary };
      const id = candidate.explicitId || ledger.identities[candidate.fileKey];
      if (!id) throw new Error('部分文件暂时无法读取，列表不完整，请刷新重试');
      return { name: candidate.name, summary: { ...summarizeBoard(candidate.board), id } };
    });
    for (const name of unavailable) rows.push({ name, summary: cache.get(name).summary });
    return [...newestByBoardId(rows, row => row.summary).values()]
      .sort((a,b) => compareBoardOrder(a.summary,b.summary))
      .map(row => ({ ...publicBoardSummary(row.summary), ...(unavailable.has(row.name) ? { unavailable: true } : {}) }));
  }
  const memoryRetired = retiredIdSet(sdk);
  const retiredChanged = retirePreviousIdentities(ledger, previousIdentities, candidates, memoryRetired);
  const memoryChanged = mergeRetiredMemory(ledger, memoryRetired);
  const { ambiguous, changed } = assignBoardIds(candidates, ledger);
  const identities = identityIndex(sdk);
  identities.clear();
  const found = [];
  for (const candidate of candidates) {
    identities.set(candidate.name, { id: candidate.assignedId, fileKey: candidate.fileKey });
    if (candidate.cached) {
      const externalOrder = !candidate.explicitId && Number.isFinite(ledger.orders[candidate.assignedId])
        ? ledger.orders[candidate.assignedId]
        : undefined;
      const summary = { ...candidate.summary, id: candidate.assignedId };
      if (externalOrder !== undefined) summary.order = externalOrder;
      if (candidate.cacheEntry) candidate.cacheEntry.summary = summary;
      found.push({ summary, name: candidate.name });
      continue;
    }
    candidate.board.id = candidate.assignedId;
    if (!candidate.explicitId && Number.isFinite(ledger.orders[candidate.assignedId])) {
      candidate.board.order = ledger.orders[candidate.assignedId];
    }
    const summary = summarizeBoard(candidate.board);
    if (candidate.canCache) {
      cache.set(candidate.name, {
        fingerprint: candidate.afterStamp,
        summary,
        identity: {
          explicitId: candidate.explicitId,
          legacyId: candidate.legacyId,
          fileKey: candidate.fileKey,
          generatedId: candidate.generatedId,
        },
      });
    } else {
      cache.delete(candidate.name);
    }
    found.push({ summary, name: candidate.name });
  }

  for (const key of [...cache.keys()]) {
    if (!present.has(key)) cache.delete(key);
  }
  setDuplicateIds(sdk, ambiguous);
  markListedNames(sdk, boardNames);
  if (changed || retiredChanged || memoryChanged) {
    markExternalLedgerDirty(sdk.dataDir);
    await flushExternalLedger(sdk.dataDir);
  }

  // Same duplicate rule as `scanBoards`: an interrupted rename can leave two
  // files for one board id, and the newer copy wins (first wins on a tie, in the
  // directory's listing order).
  const byId = newestByBoardId(found, (entry) => entry.summary);

  return [...byId.values()]
    .map((e) => e.summary)
    .sort(compareBoardOrder)
    .map(publicBoardSummary);
}

/* ------------------------------------------------------------------ *
 * Writing
 * ------------------------------------------------------------------ */

/**
 * Write atomically: a temp file in the same directory, then a rename.
 *
 * A direct write can be interrupted half way and leave an unparseable board; a
 * rename within one filesystem is atomic, so readers see either the old file or
 * the new one.
 *
 * `filename` is explicit for a create or a rename. Omitted, it is the board's
 * current name — and for a board with no file yet, a free name derived from the
 * title, so `createBoard` and the migration need no special casing.
 *
 * Allocation runs under the namespace lock. Replacing a verified path only
 * requires that board's queue and the file version read before the update.
 */
async function writeBoardFile(sdk, board, filename, expected, publication) {
  const dir = boardsDir(sdk);
  await fs.mkdir(dir, { recursive: true });

  let name = filename;
  if (!name) {
    const taken = new Set((await listFilenames(sdk)).map(nameKey));
    name = freeName(filenameForTitle(board.title, board.id), taken);
  }

  const target = fullPath(sdk, name);
  // Pretty-printed on purpose: these are files the user can open, diff and read.
  const text = `${JSON.stringify(toFile(board), null, 2)}\n`;
  // A monotonic counter on top of pid + time: two writes in the same process and
  // the same millisecond must not share a temp file.
  const tmp = `${target}.${process.pid}.${Date.now().toString(36)}.${(++tmpCounter).toString(36)}.tmp`;
  try {
    await fs.writeFile(tmp, text, "utf8");
    if (expected?.name === name) {
      for (let attempt = 0; ; attempt++) {
        await assertFileVersion(sdk, expected);
        try {
          await fs.rename(tmp, target);
          break;
        } catch (error) {
          if (process.platform !== 'win32' || !['EPERM', 'EBUSY'].includes(error?.code) || attempt >= 2) throw error;
          await new Promise(resolve => setTimeout(resolve, 20 * (attempt + 1)));
        }
      }
    } else {
      if (expected) await assertFileVersion(sdk, expected);
      // Capture identity from the file we own, never from the destination path alone.
      const source = publication && await fs.stat(tmp, { bigint: true });
      try {
        await fs.link(tmp, target);
        if (publication) publication.source = source;
      } catch (error) {
        // A hard link is the one-step "publish or refuse" (EEXIST) move, but not
        // every filesystem has them: exFAT, some network shares and sync folders
        // answer EPERM/ENOTSUP/EOPNOTSUPP instead. Exclusive creation gives the
        // same refusal on the ordinary write path, so the board can still be
        // saved there. Any other error is a real one.
        if (!LINK_UNSUPPORTED.has(error?.code)) throw error;
        await publishExclusive(target, text, publication);
      }
      await fs.rm(tmp, { force: true }).catch(err => console.warn('[excalidraw] temp cleanup failed:', err.message));
    }
  } catch (err) {
    await fs.rm(tmp, { force: true }).catch(() => {});
    throw err;
  }
  if (publication) publication.text = text;
  else directoryIndex(sdk).set(board.id, name);
  return name;
}

let tmpCounter = 0;

/** What `link` answers on a filesystem that has no hard links. */
const LINK_UNSUPPORTED = new Set(['EPERM', 'ENOTSUP', 'EOPNOTSUPP']);

/**
 * Put `text` at `target` only if that name is still free.
 *
 * The no-hard-link counterpart to `link(tmp, target)`: `open(target, 'wx')` fails
 * with EEXIST rather than replacing an externally created file, so the "a new
 * path must not overwrite" rule holds without link support. The bytes are synced
 * before the handle closes (best-effort: a filesystem that refuses fsync still
 * gets its file). If anything fails after the name was created, that file is
 * removed — a half-written board is never left behind at a readable path.
 */
async function publishExclusive(target, text, publication) {
  const handle = await fs.open(target, 'wx');
  try {
    await handle.writeFile(text, 'utf8');
    await handle.sync().catch(() => {});
    if (publication) publication.source = await handle.stat({ bigint: true });
    await handle.close();
  } catch (error) {
    await handle.close().catch(() => {});
    await fs.rm(target, { force: true }).catch(() => {});
    throw error;
  }
}

/** Allocate the filename and write it, serialized across every board. */
async function writeFileAtomic(sdk, board, filename) {
  return withNamespaceLock(() => changingDirectory(sdk, () => writeBoardFile(sdk, board, filename)));
}

/**
 * Tell the pages something changed.
 *
 * Sent for **every** write, the agent's and the user's alike. It used to be sent
 * only for the agent's, to avoid a page repainting itself from disk while the
 * user was mid-stroke. That reason is gone: `pullRemote` returns early when the
 * revision has not moved, so a page's own save comes back and does nothing.
 *
 * The cost of not sending it was real and quiet: board content lives in files,
 * which fire no host event, so with an agent-only signal a second open whiteboard
 * window never learned that the first one had saved. Two windows on the same
 * board drifted apart, and the only way back was a manual Sync button — a
 * control the user has to know to look for, for a failure they cannot see.
 *
 * The signal stays content-free: a receiver re-reads what it needs and compares
 * revisions, which remains correct even if the host coalesces several signals
 * into one. It carries the revision it belongs to, so a receiver can skip its own
 * without fetching the whole scene first.
 */
async function signalChange(sdk, board, extra = {}) {
  try {
    await sdk.storage.global.set(PULSE_KEY, { at: Date.now(), boardId: board.id, rev: board.rev, ...extra });
    return true;
  } catch (err) {
    console.warn("[excalidraw] change signal failed:", err?.message || err);
    // The write has already landed; a failed signal is reported, not thrown.
    return false;
  }
}

/**
 * Assemble the record a write would store.
 *
 * `options.resources === COMPLETE_RESOURCES` says the sender's `files` is its
 * whole resource set (the editor's save): a referenced image the payload does
 * not carry is stored as missing, never refilled from `prev`. Every other
 * caller — the agent's `board_write`, the Mermaid bridge, the legacy route —
 * omits files and keeps the fallback to what the stored board already had.
 */
function buildBoard(id, prev, scene, updatedBy, options = {}) {
  const now = Date.now();
  const board = {
    id,
    title: prev?.title || "白板",
    rev: (prev?.rev || 0) + 1,
    updatedAt: now,
    createdAt: Number.isFinite(prev?.createdAt) ? prev.createdAt : now,
    updatedBy: updatedBy === "agent" ? "agent" : "user",
    scene: {
      type: "excalidraw",
      version: 2,
      source: "hana-excalidraw",
      appState: pickAppState(scene?.appState),
      elements: Array.isArray(scene?.elements) ? scene.elements : [],
      files: options.resources === COMPLETE_RESOURCES
        ? sceneFiles(scene?.elements, scene?.files)
        : sceneFiles(scene?.elements, scene?.files, prev?.scene?.files),
    },
  };
  const agentName = board.updatedBy === "agent" ? cleanAgentName(options.updatedByName) : null;
  if (agentName) board.updatedByName = agentName;
  if (Number.isFinite(prev?.order)) board.order = prev.order;
  if (prev) copyExtras(prev, board);
  return board;
}

/**
 * Put a built board record on disk and tell the pages. Runs inside the board's
 * queue (already held — enqueueing here would wait on itself). The write is
 * checked against the entry this queue read, so a file swapped in between fails
 * before it is overwritten. Returns whether the signal reached storage.
 */
async function persistBoard(sdk, entry, board) {
  // The path is already reserved by this board's queue; no namespace lock here.
  await changingDirectory(sdk, () => writeBoardFile(sdk, board, entry.name, entry));
  return signalChange(sdk, board);
}

/**
 * Compare-and-set write. `baseRev` of `null` means "I know I am stale and I am
 * deliberately overwriting anyway" — that is the explicit user choice, never a
 * default.
 *
 * `options.resources` is passed through to `buildBoard`; see there.
 */
export async function commitBoard(sdk, id, scene, updatedBy, baseRev, options = {}) {
  return serialize(id, async () => {
    await ensureNormalized(sdk);
    const entry = await readBoardEntry(sdk, id);
    if (!entry) return { missing: true, conflict: false, currentRev: 0, board: null };
    const prev = entry.board;
    const currentRev = prev.rev;
    if (baseRev !== null && baseRev !== currentRev) {
      return { conflict: true, currentRev, board: prev };
    }
    const board = buildBoard(id, prev, scene, updatedBy, options);
    // A write that does not change the drawing is not a new revision.
    //
    // The card's autosave fires on *every* Excalidraw change, including ones that
    // do not touch the drawing at all — panning, zooming, selecting. Those arrive
    // here as a scene identical to what is already stored. Writing it anyway cost
    // a revision, a file rewrite and a change signal for nothing, and the revision
    // is what other windows use to decide whether they are behind: a look-around
    // in one window made the other window's carefully-held base revision look
    // stale, and it was told it had lost a race it was never in.
    if (prev && sameSceneContent(prev.scene, board.scene)) {
      return { conflict: false, currentRev, board: prev, unchanged: true };
    }
    await persistBoard(sdk, entry, board);
    return { conflict: false, currentRev, board, created: false };
  });
}

/* ------------------------------------------------------------------ *
 * Patches (1.5.0)
 * ------------------------------------------------------------------ */

/** Element bookkeeping a writer bumps on purpose; never a change to the drawing. */
const PATCH_BOOKKEEPING_FIELDS = new Set(["version", "versionNonce", "updated", "lastCommittedPoint"]);

/**
 * One element as the file would carry it, bookkeeping dropped and keys sorted.
 * `index` is why this is not `sceneContentSignature`: a `reorder` patch that only
 * reassigns fractional z-order still changes what is stored.
 */
function patchElementRow(element) {
  const row = {};
  for (const key of Object.keys(element).sort()) {
    if (PATCH_BOOKKEEPING_FIELDS.has(key)) continue;
    const value = element[key];
    if (value === undefined) continue;
    setOwn(row, key, canonicalValue(value));
  }
  return JSON.stringify(row);
}

/**
 * Elements only: a patch cannot touch appState or the stored files map, so these
 * are the whole comparison — no whole-board signature walk, no image bytes.
 */
function samePatchElements(a, b) {
  if (a === b) return true;
  const left = Array.isArray(a) ? a : [];
  const right = Array.isArray(b) ? b : [];
  if (left.length !== right.length) return false;
  for (let i = 0; i < left.length; i++) {
    if (left[i] === right[i]) continue; // untouched elements keep their identity
    if (patchElementRow(left[i]) !== patchElementRow(right[i])) return false;
  }
  return true;
}

/**
 * The transform's answer, shape-checked. The tool layer owns the patch's meaning
 * and throws its own errors; this refuses only what the store could not persist
 * or hand back, and keeps extra keys (warnings) untouched.
 */
function normalizePatchResult(result) {
  if (!result || typeof result !== "object" || Array.isArray(result)) {
    throw new TypeError("transform 必须返回 { elements, changedIds, affectedIds, removedIds, merged }");
  }
  if (!Array.isArray(result.elements)) {
    throw new TypeError("transform 返回的 elements 必须是数组");
  }
  for (const element of result.elements) {
    if (!element || typeof element !== "object" || Array.isArray(element)) {
      throw new TypeError("transform 返回的 elements 含有无效图元");
    }
  }
  const patch = { ...result };
  for (const key of ["changedIds", "affectedIds", "removedIds"]) {
    if (patch[key] === undefined || patch[key] === null) patch[key] = [];
    else if (!Array.isArray(patch[key])) throw new TypeError(`transform 返回的 ${key} 必须是数组`);
  }
  if (patch.merged === undefined || patch.merged === null) patch.merged = false;
  return patch;
}

function patchRevError(baseRev, currentRev, board) {
  const error = new Error(
    `画板已更新：当前 rev ${currentRev}，本次补丁基于 rev ${baseRev}，已拒绝写入；重新读取后再改`,
  );
  error.code = "REV_CONFLICT";
  error.baseRev = baseRev;
  error.currentRev = currentRev;
  error.board = board;
  return error;
}

/**
 * One patch batch on one board, computed and committed inside that board's queue.
 *
 * `transform(prevBoard)` is synchronous, from the tool layer: it gets the board
 * just read in this queue and returns `{ elements, changedIds, affectedIds,
 * removedIds, merged }`, or throws to reject the whole batch — version checks,
 * safe merge and scene validation live there. Only `elements` can change; the
 * stored image resources, the file's appState and its unknown top-level fields
 * follow the board through `buildBoard`.
 *
 * Returns `{ board, previousRev, patch, unchanged }` (plus `dryRun: true` for a
 * preview, `notificationFailed: true` when the file landed but the signal did
 * not), or `{ missing: true }`. A preview or an identical element list writes
 * nothing: no file, no `rev` bump, no signal.
 *
 * `baseRev` must be a non-negative safe integer. A mismatch is refused with
 * `code: "REV_CONFLICT"` unless the base is strictly older and the transform
 * returned `merged === true`. But a revision is not a content hash: a file
 * replaced by another editor that keeps the same `rev` passes this check; only
 * the transform's own content check and the stat check on the write see it.
 */
export async function commitPatch(sdk, id, options = {}) {
  const { baseRev, dryRun = false, updatedByName, transform } = options || {};
  if (typeof transform !== "function") {
    throw new TypeError("commitPatch 需要同步 transform(prevBoard) 函数");
  }
  if (!Number.isSafeInteger(baseRev) || baseRev < 0) {
    throw new TypeError(`commitPatch 的 baseRev 必须是非负安全整数（收到 ${JSON.stringify(baseRev)}）`);
  }
  return serialize(id, async () => {
    await ensureNormalized(sdk);
    const entry = await readBoardEntry(sdk, id, options.verifySource === true);
    if (!entry) return { missing: true };
    const prev = entry.board;
    const previousRev = prev.rev;
    const patch = normalizePatchResult(transform(prev, entry.source));
    // A stale base counts only as a safe merge: strictly older, and only when the
    // transform says it re-verified and merged. A newer base is never accepted.
    if (baseRev !== previousRev && !(baseRev < previousRev && patch.merged === true)) {
      throw patchRevError(baseRev, previousRev, prev);
    }
    const board = buildBoard(
      id,
      prev,
      { elements: patch.elements, appState: prev.scene.appState },
      "agent",
      { updatedByName },
    );
    const unchanged = samePatchElements(prev.scene.elements, patch.elements);
    if (dryRun) return { board: prev, previousRev, patch, unchanged, dryRun: true };
    if (unchanged) return { board: prev, previousRev, patch, unchanged: true };
    const signaled = await persistBoard(sdk, entry, board);
    return { board, previousRev, patch, unchanged: false, ...(signaled ? {} : { notificationFailed: true }) };
  });
}

/** Last-writer-wins write, used by the card's own debounced autosave. */
export async function writeBoard(sdk, id, scene, updatedBy) {
  return commitBoard(sdk, id, scene, updatedBy, null);
}

/* ------------------------------------------------------------------ *
 * File-level operations: create, rename, delete, reorder
 * ------------------------------------------------------------------ */

const emptyScene = () => ({
  type: "excalidraw",
  version: 2,
  source: "hana-excalidraw",
  appState: pickAppState({ viewBackgroundColor: "#ffffff" }),
  elements: [],
});

/** Create an empty board. Refuses to replace an existing id. */
export async function createBoard(sdk, { id, title } = {}) {
  const boardId = isSafeBoardId(id) ? id : newBoardId();
  // Shares the order queue with moveBoard: both rewrite every board's position.
  return serialize(ORDER_LOCK, async () => {
    await ensureNormalized(sdk);
    const prev = await readBoard(sdk, boardId);
    if (prev) return { created: false, existing: true, board: prev };
    const now = Date.now();
    const board = {
      id: boardId,
      title: cleanTitle(title),
      rev: 1,
      createdAt: now,
      updatedAt: now,
      updatedBy: "user",
      scene: emptyScene(),
    };
    const name = await writeFileAtomic(sdk, board);
    // Pin every position, so the new file lands last and stays there.
    await persistOrder(sdk, await listBoards(sdk));
    // A new file is a change the panel's list has to hear about, and
    // `persistOrder` above rewrites every *other* board without a scene change,
    // so this is the only signal a create produces.
    await signalChange(sdk, board);
    return {
      created: true,
      existing: false,
      filename: name,
      board: (await readBoard(sdk, boardId)) ?? board,
    };
  });
}

/**
 * Rename a board: retitle it and move the file to match.
 *
 * Does not bump `rev`. The revision is the scene version every open card compares
 * against for compare-and-set; moving it on a title change would invalidate the
 * base revision of a card that is mid-edit and turn a rename into a save conflict.
 *
 * The new file is written *before* the old one is removed. An interruption then
 * leaves two files for one board — a duplicate, which `scanBoards` resolves —
 * rather than no file at all.
 */
export async function renameBoard(sdk, id, title) {
  return serialize(id, async () => {
    await ensureNormalized(sdk);
    const entry = await readBoardEntry(sdk, id);
    if (!entry) return { missing: true };
    const board = copyExtras(entry.board, { ...entry.board, title: cleanTitle(title) });
    // The whole check -> choose name -> write sequence runs under the shared
    // namespace lock: another rename of a different board doing the same thing
    // concurrently must not pick the same "Title.excalidraw".
    const outcome = await withNamespaceLock(() => changingDirectory(sdk, () => renameBoardFileLocked(sdk, board, entry)));
    // The panel's list is built from titles, and a rename moves the file, so
    // without this the list keeps showing the old name until something else
    // happens to write. Carries the unchanged `rev` on purpose: the page's
    // pull guard is `rev unchanged -> do not repaint`, which is exactly right
    // here (a rename must not clobber strokes that have not been saved yet).
    await signalChange(sdk, board);
    return { board, ...outcome };
  });
}

/**
 * Check, pick a free filename and write the renamed file. Must be called with
 * `NAMESPACE_LOCK` held — re-entering `withNamespaceLock` would queue behind
 * itself and never resolve, which is why this is a separate unlocked helper.
 */
async function renameBoardFileLocked(sdk, board, entry) {
  const current = entry.name;
  const desired = filenameForTitle(board.title, board.id);

  if (current && nameKey(current) === nameKey(desired)) {
    // Title changed only in characters the filename cannot carry (say, a
    // trailing space). Rewrite the metadata, keep the name.
    await writeBoardFile(sdk, board, current, entry);
    return { board, filename: current, renamed: false };
  }

  const taken = new Set((await listFilenames(sdk)).map(nameKey));
  taken.delete(nameKey(current ?? "")); // freeing itself is not a collision
  const next = freeName(desired, taken);
  await publishRename(sdk, board, next, entry);
  return { board, filename: next, renamed: true, previousFilename: current };
}

// Both user renames and startup normalization use this under the namespace lock.
async function publishRename(sdk, board, next, entry) {
  const published = {};
  await writeBoardFile(sdk, board, next, entry, published);
  const target = fullPath(sdk, next);
  try {
    // Linking and unlinking the temporary name changes ctime. Compare the source
    // identity and exact bytes first, then use the post-link stamp for rollback.
    const stat = await fs.lstat(target, { bigint: true });
    if (!stat.isFile() || stat.dev !== published.source.dev || stat.ino !== published.source.ino ||
        stat.size !== published.source.size || await fs.readFile(target, 'utf8') !== published.text) {
      throw new Error('新文件已发生变化');
    }
    published.entry = { name: next, stat };
    await assertFileVersion(sdk, published.entry);
    await assertFileVersion(sdk, entry);
    await fs.rm(fullPath(sdk, entry.name));
  } catch (cause) {
    try {
      if (!published.entry || !published.entry.stat.ino) throw new Error('无法确认新文件身份');
      await assertFileVersion(sdk, entry);
      const stat = await fs.lstat(target, { bigint: true });
      if (!stat.isFile() || !sameFileVersion(stat, published.entry.stat)) throw new Error('新文件已变化');
      await fs.rm(target);
    } catch (rollbackError) {
      clearListedNames(sdk);
      const dir = `${sdk.dataDir}/rename-recovery`;
      const record = { id: board.id, from: entry.name, to: next, time: Date.now(),
        failure: cause.code || 'verification', rollback: rollbackError.code || 'verification' };
      try {
        await fs.mkdir(dir, { recursive: true });
        await fs.writeFile(`${dir}/${record.time}-${process.pid}-${++tmpCounter}.json`, JSON.stringify(record), { flag: 'wx' });
      } catch (error) { console.warn('[excalidraw] could not record rename recovery', record, error.code); }
      throw new Error(`改名未完成，已保留现有文件。请先备份并核对「${entry.name}」和「${next}」后再操作。`, { cause });
    }
    throw Object.assign(new Error('改名已撤销，原文件未变。请解除文件占用后重试。', { cause }), { code: 'RENAME_REVERTED' });
  }
  directoryIndex(sdk).set(board.id, next);
}

/** Delete any board, including the historical default. */
export async function deleteBoard(sdk, id) {
  if (!isSafeBoardId(id)) return { missing: true };
  return serialize(id, async () => {
    await ensureNormalized(sdk);
    const entry = await readBoardEntry(sdk, id);
    if (!entry) return { missing: true };
    const prev = entry.board;
    await changingDirectory(sdk, () => removeBoardEntry(sdk, id, entry));
    await signalChange(sdk, prev, { deleted: true });
    return { deleted: true, board: prev };
  });
}

async function removeBoardEntry(sdk, id, entry) {
  const prev = entry.board;
  await assertFileVersion(sdk, entry);
  await fs.rm(fullPath(sdk, entry.name), { force: true });
  directoryIndex(sdk).delete(id);
  const ledger = await getExternalLedger(sdk.dataDir);
  let ledgerChanged = false;
  if (Object.hasOwn(ledger.orders, id)) {
    delete ledger.orders[id];
    ledgerChanged = true;
  }
  const fileKey = boardExtras.get(prev)?.fileKey;
  if (fileKey && Object.hasOwn(ledger.identities, fileKey)) {
    delete ledger.identities[fileKey];
    ledgerChanged = true;
  }
  // 删除即退役，不依赖下一次列表刷新：删完到进程退出前一次列表都没跑的话，
  // 重启后往同一文件名（stem 是合法 id）放一份新外部文件，`assignBoardIds` 的
  // `used` 集合里既没有它的 identity 也没有 retired，legacyId 就会被复用。
  // app 自有 id 一并退役：显式 `hana.id` 在 `assignBoardIds` 里优先于 retired，
  // 不会挡住 createBoard / rename / 迁移，只是不让外部文件继承已删画板的 id。
  if (isSafeBoardId(id) && ledger.retired[id] === undefined) {
    ledger.retired[id] = 1;
    ledgerChanged = true;
  }
  retiredIdSet(sdk).add(id);
  // 删掉的文件不再对应任何 id：清掉内存身份索引，同名新文件才会被当成新文件，
  // 而不是命中「同路径同 fileKey」那条记忆分支。
  const identities = identityIndex(sdk);
  for (const [name, info] of identities) {
    if (info?.id === id) identities.delete(name);
  }
  if (ledgerChanged) {
    markExternalLedgerDirty(sdk.dataDir);
    await flushExternalLedger(sdk.dataDir);
  }
}

/**
 * Write a dense position to every board that is not already where it belongs.
 *
 * Assigning positions to *all* of them (not just the one that moved) is what ends
 * the reliance on timestamps: after a single create or move, every file carries
 * an explicit index and the fallbacks never run again. `createdAt` alone cannot
 * do this job — several files created in the same millisecond tie.
 */
async function persistOrder(sdk, boards) {
  const ledger = await getExternalLedger(sdk.dataDir);
  let ledgerChanged = false;
  for (let i = 0; i < boards.length; i++) {
    if (boards[i].order === i) continue;
    const id = boards[i].id;
    if (boardExtras.get(boards[i])?.external) {
      // Sorting must never rewrite an external original; keep its position in
      // the app-side ledger instead.
      if (ledger.orders[id] !== i) {
        ledger.orders[id] = i;
        ledgerChanged = true;
      }
      continue;
    }
    // Per-board queue, deliberately: this is a read-modify-write of a whole file,
    // so a scene save landing in the gap would be erased. Running inside that
    // board's own serialize slot is what stops a reorder from eating a save.
    await serialize(id, async () => {
      const entry = await readBoardEntry(sdk, id);
      if (!entry || entry.board.order === i) return;
      const next = copyExtras(entry.board, { ...entry.board, order: i });
      await changingDirectory(sdk, () => writeBoardFile(sdk, next, entry.name, entry));
    });
  }
  if (ledgerChanged) {
    markExternalLedgerDirty(sdk.dataDir);
    await flushExternalLedger(sdk.dataDir);
  }
}

/**
 * Move a board one position up or down, and persist the resulting order.
 *
 * Order is written as a dense index across every board, so the stored values
 * never drift into an ambiguous state where two files share a position.
 */
export async function moveBoard(sdk, id, direction) {
  const step = direction === "up" ? -1 : direction === "down" ? 1 : 0;
  if (!step) return { refused: true, reason: "direction" };
  return serialize(ORDER_LOCK, async () => {
    const boards = await listBoards(sdk);
    const index = boards.findIndex((b) => b.id === id);
    if (index < 0) return { missing: true };
    const target = index + step;
    if (target < 0 || target >= boards.length) {
      return { moved: false, reason: "edge", index, count: boards.length };
    }
    const next = [...boards];
    [next[index], next[target]] = [next[target], next[index]];
    await persistOrder(sdk, next);
    return { moved: true, index: target, count: next.length, order: next.map((b) => b.id) };
  });
}

/**
 * Move a board to an absolute position.
 *
 * Exists because drag-to-reorder cannot be built on repeated one-step moves.
 * Dragging the first of seven boards to the last slot that way is six sequential
 * requests, each taking the global `__order__` lock and rewriting the order:
 * six chances to stop halfway in a place the user never asked for, no undo, and
 * a sidebar that repaints six times during one gesture. One call that lands
 * where the insertion line was pointing is the whole difference.
 *
 * The `to` is a *request*, not an instruction. It is resolved against the list
 * the backend just read, inside the same lock, and clamped. A stale drag — the
 * list moved under the pointer between the gesture starting and the request
 * landing — therefore lands at the nearest sane slot instead of corrupting the
 * order or writing an id that is not there. What the panel is allowed to say is
 * "around here", never "this is the order".
 *
 * The earlier choice to expose only up/down is not reversed, it is widened: the
 * panel still never sends a full id list, and the backend still owns the order.
 */
export async function moveBoardTo(sdk, id, to) {
  const wanted = Number(to);
  if (!Number.isInteger(wanted)) return { refused: true, reason: "position" };
  return serialize(ORDER_LOCK, async () => {
    const boards = await listBoards(sdk);
    const from = boards.findIndex((b) => b.id === id);
    if (from < 0) return { missing: true };
    // Clamp into range rather than refuse. A drag that overshoots the end of the
    // list should land at the end, not silently do nothing — "nothing happened"
    // is the one outcome the user cannot read.
    const to = Math.max(0, Math.min(wanted, boards.length - 1));
    if (to === from) return { moved: false, reason: "already-there", index: from, count: boards.length };
    const next = [...boards];
    const [moved] = next.splice(from, 1);
    next.splice(to, 0, moved);
    await persistOrder(sdk, next);
    return { moved: true, from, index: to, count: next.length, order: next.map((b) => b.id) };
  });
}

/* ------------------------------------------------------------------ *
 * One-time migration and filename normalization
 * ------------------------------------------------------------------ */

/**
 * Move any `board:<id>` records out of `ctx.storage` into individual files, then
 * make every filename match its title.
 *
 * Runs once per `dataDir`, inside a queue: `listBoards` is called from several
 * routes, and two concurrent scans would both try to write the same files. The
 * flag is keyed by directory rather than being a single process-wide boolean —
 * a boolean silently skips a second store, which is how this was first written.
 *
 * Two safety rules:
 *   - a legacy record is only removed from storage after its file is written, so
 *     an interrupted migration loses nothing and resumes on the next call;
 *   - a file already on disk wins over a leftover record, because it is the newer
 *     medium and overwriting it would lose whatever it holds.
 */
const normalizedDirs = new Set();
const filenamesNormalized = new Set();
const filenameWarnings = new Map();
/** Pending migration problems, keyed by boards directory. */
const migrationWarnings = new Map();
const LEGACY_MIGRATION_RETRIES = 3;
const LEGACY_MIGRATION_BASE_MS = 15;
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** A pending legacy-migration warning for this store, or an empty string. */
export function migrationWarning(sdk) {
  let dir;
  try {
    dir = boardsDir(sdk);
  } catch {
    return "";
  }
  return migrationWarnings.get(dir) || "";
}

function legacyBoardFromRecord(id, record) {
  return {
    id,
    title: typeof record.title === "string" ? record.title : id,
    order: Number.isFinite(record.order) ? record.order : undefined,
    rev: Number.isFinite(record.rev) ? record.rev : 1,
    createdAt: Number.isFinite(record.createdAt) ? record.createdAt : record.updatedAt,
    updatedAt: Number.isFinite(record.updatedAt) ? record.updatedAt : Date.now(),
    updatedBy: record.updatedBy === "agent" ? "agent" : "user",
    ...(record.updatedBy === "agent" && cleanAgentName(record.updatedByName)
      ? { updatedByName: cleanAgentName(record.updatedByName) }
      : {}),
    scene: record.scene,
  };
}

/** Whether an on-disk board proves it came from this legacy record. */
function legacyRecordMatchesBoard(board, id, record) {
  if (!board || board.id !== id) return false;
  const title = typeof record.title === "string" && record.title.trim() ? record.title : id;
  if (board.title !== title) return false;
  if (board.rev !== (Number.isFinite(record.rev) ? record.rev : 1)) return false;
  if (Number.isFinite(record.order) ? board.order !== record.order : board.order !== undefined) return false;
  const createdAt = Number.isFinite(record.createdAt)
    ? record.createdAt
    : Number.isFinite(record.updatedAt)
      ? record.updatedAt
      : null;
  if (createdAt !== null && board.createdAt !== createdAt) return false;
  if (Number.isFinite(record.updatedAt) && board.updatedAt !== record.updatedAt) return false;
  if (board.updatedBy !== (record.updatedBy === "agent" ? "agent" : "user")) return false;
  return sameSceneContent(board.scene, record.scene);
}

/**
 * Move one legacy record to its file, with bounded backoff retry.
 *
 * Each attempt re-reads the board first: after a write followed by a cleanup
 * failure the file already exists (and the user may have edited or deleted it
 * since), so a retry must never rewrite over that state. A differing file keeps
 * the source record instead of guessing which copy is newer.
 */
async function migrateLegacyRecord(sdk, key, id, record) {
  let lastError = null;
  for (let attempt = 0; attempt < LEGACY_MIGRATION_RETRIES; attempt++) {
    try {
      const existing = await readBoardRaw(sdk, id);
      if (existing) {
        if (!legacyRecordMatchesBoard(existing, id, record)) {
          return { status: "kept", reason: "changed" };
        }
        await sdk.storage.global.delete(key);
        return { status: "cleaned" };
      }
      const ledger = await getExternalLedger(sdk.dataDir);
      if (ledger?.unavailable) return { status: "kept", reason: "ledger" };
      // An external file can retire the same ID. Retirement alone cannot prove
      // that the legacy payload was the board the user deleted.
      if (ledger?.retired?.[id] !== undefined || retiredIdSet(sdk).has(id)) {
        return { status: "kept", reason: "retired" };
      }
      await writeFileAtomic(sdk, legacyBoardFromRecord(id, record));
      await sdk.storage.global.delete(key);
      return { status: "migrated" };
    } catch (err) {
      lastError = err;
      if (attempt + 1 < LEGACY_MIGRATION_RETRIES) {
        await wait(LEGACY_MIGRATION_BASE_MS * 2 ** attempt);
      }
    }
  }
  throw lastError;
}

export async function ensureNormalized(sdk) {
  const dir = boardsDir(sdk);
  if (normalizedDirs.has(dir)) return { migrated: false, alreadyDone: true };
  return serialize(migrateLock(dir), async () => {
    if (normalizedDirs.has(dir)) return { migrated: false, alreadyDone: true };

    /* ---- 1. legacy storage records -> files ---- */
    let migrated = 0;
    let legacyComplete = true;
    const legacyIssues = [];
    let storageEntries = null;
    for (let attempt = 0; attempt < LEGACY_MIGRATION_RETRIES; attempt++) {
      try {
        const all = await sdk.storage.global.getAll();
        const entries = all?.entries && typeof all.entries === "object" ? all.entries : all || {};
        storageEntries = Object.entries(entries);
        break;
      } catch (err) {
        if (attempt + 1 < LEGACY_MIGRATION_RETRIES) {
          await wait(LEGACY_MIGRATION_BASE_MS * 2 ** attempt);
        } else {
          console.warn("[excalidraw] legacy storage read failed:", err?.message || err);
          legacyComplete = false;
          legacyIssues.push("旧存储读取失败");
        }
      }
    }
    if (storageEntries) {
      const legacy = storageEntries.filter(
        ([key, value]) =>
          key.startsWith(BOARD_PREFIX) &&
          value &&
          typeof value === "object" &&
          typeof value.id === "string" &&
          value.scene,
      );
      for (const [key, record] of legacy) {
        const id = record.id;
        if (!isSafeBoardId(id)) continue;
        try {
          const outcome = await migrateLegacyRecord(sdk, key, id, record);
          if (outcome.status === "kept") {
            legacyComplete = false;
            legacyIssues.push(id);
            console.warn(
              `[excalidraw] legacy board "${id}" kept in storage:`,
              outcome.reason,
            );
            continue;
          }
          migrated++;
        } catch (err) {
          legacyComplete = false;
          legacyIssues.push(id);
          console.warn(`[excalidraw] legacy board "${id}" migration failed:`, err?.message || err);
        }
      }
    }
    if (migrated) console.info(`[excalidraw] migrated ${migrated} board(s) into ${dir}`);

    /* ---- 2. filenames follow titles ---- */
    const renamed = [];
    // The listing, the `taken` set and every write stay under one namespace
    // lock: a rename or create running between two iteration steps would
    // otherwise pick a name this stale `taken` set already considers free.
    if (!filenamesNormalized.has(dir)) await withNamespaceLock(async () => {
      const entries = await scanBoards(sdk);
      const duplicates = duplicateIds(sdk) || new Map();
      const taken = new Set((await listFilenames(sdk)).map(nameKey));
      for (const { board, name } of entries) {
        // Never rewrite or rename an external original on a scan. Only files
        // this app owns (a valid hana.id) follow their title.
        if (boardExtras.get(board)?.external) continue;
        if (duplicates.has(board.id)) continue;
        const desired = filenameForTitle(board.title, board.id);
        if (nameKey(name) === nameKey(desired)) continue;
        taken.delete(nameKey(name));
        const next = freeName(desired, taken);
        taken.add(nameKey(next));
        const entry = await readBoardEntry(sdk, board.id);
        if (!entry || entry.name !== name) continue;
        try {
          await changingDirectory(sdk, () => publishRename(sdk, entry.board, next, entry));
          renamed.push(`${name} -> ${next}`);
        } catch (err) {
          taken.add(nameKey(name));
          if (err.code === 'RENAME_REVERTED') taken.delete(nameKey(next));
          console.warn('[excalidraw] filename normalization skipped:', err.message);
          if (err.code !== 'RENAME_REVERTED') filenameWarnings.set(dir, err.message);
        }
      }
    });
    filenamesNormalized.add(dir);
    if (renamed.length) console.info(`[excalidraw] renamed ${renamed.length} board file(s):`, renamed.join(", "));

    if (legacyComplete) {
      migrationWarnings.delete(dir);
      normalizedDirs.add(dir);
    } else {
      const detail = legacyIssues.length ? `（${legacyIssues.join("、")}）` : "";
      migrationWarnings.set(
        dir,
        `旧画板迁移未完成${detail}。已保留原数据。请重新读取，若仍有提示，请核对旧记录和画板文件。`,
      );
    }
    return { migrated: migrated > 0, count: migrated, renamed: renamed.length };
  });
}

/** Kept as the old name so callers and tests from the storage era keep working. */
export const ensureMigrated = ensureNormalized;
