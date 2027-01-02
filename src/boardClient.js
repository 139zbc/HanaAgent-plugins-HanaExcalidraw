import { hana } from "@hana/plugin-sdk";
import { unwrapStored } from "./storageValue.js";
import { ACTIVE_BOARD_KEY, isDebugEnabled } from "../lib/storageKeys.js";
import { PARTIAL_RESOURCES } from "../lib/boardFiles.js";

/**
 * Board API, called from the card page.
 *
 * `hana.api.fetch(path)` resolves against `/api/apps/hana-excalidraw/routes/…` and
 * attaches the surface credential, so the backend decides record shape — the
 * page never writes storage keys itself.
 */

export const DEFAULT_BOARD_ID = "main";

const EMPTY_SCENE = { appState: { viewBackgroundColor: "#ffffff" }, elements: [] };

/**
 * The file stamp that came with each board object this window received (1.5.5).
 *
 * A revision alone cannot tell a replaced file from the one this window holds:
 * the same `rev` can be written by an external editor, and the backend then
 * answers a conditional pull with the whole board. A stamp names the exact file
 * that was read (identity, size, times, revision), so naming it back is what
 * lets the backend say which of the two it holds. It is kept per received board
 * object, in this window only — never in storage, which other windows share,
 * and never as a write credential (the backend rejects it as one too).
 *
 * Nothing here is required for the board to work: a window without a stamp (an
 * older backend, or a response without one) falls back to the revision-only
 * conditional pull it has always made.
 */
const boardStamps = new WeakMap();

/** The stamp received with this exact board object, or null when there was none. */
export function stampOfBoard(board) {
  return board && typeof board === "object" ? (boardStamps.get(board) ?? null) : null;
}

/**
 * The query string of a conditional pull.
 *
 * `knownStamp` is only added when this window actually holds one (an empty
 * string included: that is the first pull, asking for the current stamp).
 * Omitting it keeps the 1.5.4 contract — an older backend ignores an unknown
 * parameter, and a newer one answers without a stamp and without the ambiguous
 * same-revision shortcut.
 */
export function pullQuery(knownRev, knownStamp) {
  const parts = [];
  if (knownRev !== undefined && knownRev !== null) parts.push(`knownRev=${encodeURIComponent(String(knownRev))}`);
  if (typeof knownStamp === "string") parts.push(`knownStamp=${encodeURIComponent(knownStamp)}`);
  return parts.length ? `?${parts.join("&")}` : "";
}

/**
 * Turn a backend error response into something a person can read.
 *
 * The routes answer `{ error }` with the real reason (for example an ambiguous
 * board id naming both files, or 画板文件格式无效). Showing only `sync failed`
 * hid that. A raw JSON.parse message is prefixed so it is still recognisable
 * as a board-format problem rather than an opaque HTTP error.
 *
 * Pure and exported so the wording can be tested without a host.
 */
export function readableBoardError({ status = 0, detail = "" } = {}) {
  const text = typeof detail === "string" ? detail.trim() : "";
  let message = "";
  if (text) {
    try {
      const parsed = JSON.parse(text);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        const raw = parsed.error ?? parsed.message ?? parsed.reason;
        if (typeof raw === "string") message = raw.trim();
      }
    } catch {
      message = text;
    }
  }
  if (!message) {
    if (status === 409) message = "保存冲突：画板已在别处被修改";
    else if (status === 404) message = "画板不存在或已被删除";
    else if (status) message = `请求失败（HTTP ${status}）`;
    else message = "无法连接应用后端";
  }
  if (status >= 500
      && /JSON|Unexpected token|Expected property|Expected ','|position \d+|Unexpected end/i.test(message)
      && !/画板文件/.test(message)) {
    message = `画板文件格式无效：${message}`;
  }
  return message.length > 400 ? `${message.slice(0, 400)}…` : message;
}

async function request(path, init) {
  const res = await hana.api.fetch(path, init);
  if (!res.ok) {
    const detail = await res.text().catch(() => "");
    const error = new Error(readableBoardError({ status: res.status, detail }));
    error.status = res.status;
    error.path = path;
    error.detail = detail.slice(0, 500);
    throw error;
  }
  return res.json();
}

export async function loadBoard(boardId = DEFAULT_BOARD_ID, signal, { stamp = false } = {}) {
  // `stamp: true` asks the backend to name the file it is handing over, so the
  // caller can hold it for the next conditional pull. One extra empty parameter;
  // an older backend ignores it and the response simply has no stamp.
  const query = stamp ? "?knownStamp=" : "";
  const data = await request(`/boards/${encodeURIComponent(boardId)}${query}`, { signal });
  return interpretPullResponse(data, boardId).board;
}

/**
 * Interpret a `GET /boards/:id` answer for a pull.
 *
 * `{ unchanged: true }` is the small conditional answer: the board is still at the
 * revision the caller named, so there is nothing to paint. `{ board }` is the
 * whole board, and `board` may be null — no such board, which the caller handles
 * as a deletion and must never confuse with "unchanged". A response without the
 * flag (an older backend that ignores `knownRev`) is a whole board, exactly what
 * an unconditional pull always returned.
 *
 * Pure, so the three answers can be tested without a host to fetch from. A
 * stamped answer (1.5.5) also carries the `stamp` of the file that was read; it
 * is registered against that exact board object and returned alongside it.
 * Answers without a stamp return the same shape as before.
 */
export function interpretPullResponse(data, boardId, knownRev) {
  const invalid = () => new Error('读取画板失败：响应格式无效');
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw invalid();
  if (data.unchanged === true) {
    if (!Number.isSafeInteger(knownRev) || knownRev < 0 || data.rev !== knownRev || Object.hasOwn(data, 'board')) throw invalid();
    return { unchanged: true };
  }
  if (!Object.hasOwn(data, 'board')) throw invalid();
  const { board } = data;
  if (board === null) return { board: null };
  if (!board || board.id !== boardId || !Number.isSafeInteger(board.rev) || board.rev < 0
      || !Array.isArray(board.scene?.elements)) throw invalid();
  // `stamp` is only present when the request named one (1.5.5). Absent or
  // unusable — an older backend, or a file whose identity could not be read —
  // means no credential, never an error: the pull itself is still valid.
  const stamp = typeof data.stamp === "string" && data.stamp ? data.stamp : null;
  if (!stamp) return { board };
  boardStamps.set(board, stamp);
  return { board, stamp };
}

/**
 * Read one board for a pull, naming the revision already on the canvas.
 *
 * With `knownRev` the backend answers `{ unchanged: true }` instead of the whole
 * scene when the stored board is still at that revision. The backend still reads
 * and parses the file to find out; what this saves is the transfer and the
 * client-side parse of every element and image. Without `knownRev` (a forced
 * pull) this is an ordinary `GET /boards/:id`.
 *
 * `knownStamp` (1.5.5) names the exact file this window received: passing it is
 * what lets the backend distinguish a file replaced under the same revision from
 * the one on the canvas. Omit it (undefined) for the revision-only contract.
 */
export async function loadBoardIfChanged(boardId, knownRev, signal, knownStamp) {
  const query = pullQuery(knownRev, knownStamp);
  return interpretPullResponse(await request(`/boards/${encodeURIComponent(boardId)}${query}`, { signal }), boardId, knownRev);
}

/** Load a board for `initialData`. Must never reject: Excalidraw would sit on its loading state forever. */
export async function loadBoardScene(boardId = DEFAULT_BOARD_ID, { onError } = {}) {
  try {
    const board = await loadBoard(boardId);
    return board?.scene ?? { ...EMPTY_SCENE };
  } catch (err) {
    console.warn("[excalidraw] board load failed, starting empty:", err?.message || err);
    window.__boardDiag?.errors?.push("load: " + (err?.message || err));
    try {
      onError?.(err);
    } catch {
      /* an error reporter must not take the page down */
    }
    return { ...EMPTY_SCENE };
  }
}

/**
 * The panel's feed. Deliberately not `loadBoard()`: that returns a whole scene,
 * and the panel only needs counts and titles. Shipping 36 elements per board to
 * render five rows is waste the 400px panel does not need.
 *
 * The shape is asserted rather than coerced. Returning `[]` on anything
 * unexpected is what made a swallowed route look like an empty feature list, and
 * an empty list is a plausible-looking answer — it does not look like an error.
 */
export async function loadBoardSummary(onWarning) {
  const data = await request("/boards/summary");
  if (!Array.isArray(data?.boards)) {
    throw new Error(
      `/boards/summary returned ${JSON.stringify(data)?.slice(0, 120)} — expected { boards: [...] }. ` +
        "If a param route such as /boards/:id is registered before it, the static path is shadowed.",
    );
  }
  onWarning?.(typeof data.warning === "string" ? data.warning : "");
  return data.boards;
}

export async function deleteBoard(boardId) {
  return request(`/boards/${encodeURIComponent(boardId)}`, { method: "DELETE" });
}

/** Create a new empty file. The id is minted by the backend. */
export async function createBoard({ title, id } = {}) {
  return request(`/boards`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ title, id }),
  });
}

/** Rename a file. Does not move the scene revision. */
export async function renameBoard(boardId, title) {
  return request(`/boards/${encodeURIComponent(boardId)}/meta`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ title }),
  });
}

/**
 * Where a board's file lives — and, unless asked not to, opens it.
 *
 * The opening is the backend's. `hana.external.open` looks like the right
 * capability for this, and it is, but the host grants it through a ledger with
 * no manifest fallback (`ledger.query(...)?.decision === "allowed"`), so an app
 * cannot obtain it by declaring it — the host answers `Plugin UI capability
 * "external.open" has not been granted`. `app/process.spawn` *is* granted by a
 * manifest line.
 *
 * Pass `{ launch: false }` for the locations without the side effect, which is
 * how a test can check this route without opening a window on someone's desktop.
 */
export async function revealBoard(boardId, options = {}) {
  return request(`/boards/${encodeURIComponent(boardId)}/reveal`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ launch: options.launch !== false }),
  });
}

/**
 * Move a file to an absolute slot, in one request.
 *
 * `to` is a *request* for a position, not an order — the backend resolves it
 * against the list it just read and clamps it. This exists for drag-to-reorder:
 * crossing a six-slot gap with one-step moves is six locked, order-rewriting
 * round trips, any of which can be interrupted, and there is no undo.
 */
export async function moveBoardTo(boardId, to) {
  return request(`/boards/${encodeURIComponent(boardId)}/move`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ to }),
  });
}

/**
 * POST one export body. The only place that talks to `/boards/:id/export`.
 *
 * `purpose` is what separates the two kinds of file written there (1.4.3 · WB-109):
 * `"render"` is a picture made for a task (an agent's look at the board) and lands
 * in `exports/renders/`, where the backend keeps only the newest 20; a body without
 * it is a file the user asked for and lands in `exports/` root, which is never
 * cleaned. The backend reads the field, not the caller, so each caller has to say
 * which one it is.
 */
async function postExport(boardId, payload, signal) {
  return request(`/boards/${encodeURIComponent(boardId)}/export`, {
    signal,
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload),
  });
}

/**
 * Hand a rasterized scene to the backend so it can write it under `dataDir`.
 *
 * Lives here, not in the card component, because this is the module that already
 * holds the `hana` handle. Calling `hana.api.fetch` from a component that never
 * imported `hana` throws a ReferenceError the surrounding try/catch swallows —
 * the button then appears to do nothing at all, which is how this bug presented.
 *
 * This is the render-task path (`deliver` on the main card and on the preview
 * card), so it always says `purpose: "render"`. The signature stays exactly
 * `{ format, dataUrl, count }` because both call sites — and the tests that pin
 * them — spell it that way.
 */
export async function uploadExport(boardId, { format, dataUrl, count }, signal) {
  return postExport(boardId, { format, dataUrl, count, purpose: "render" }, signal);
}

/** Strip the `data:...;base64,` prefix, leaving only the encoded bytes. */
export function base64FromDataUrl(dataUrl) {
  const match = /^data:(?:[^;,]+)?(;base64)?,(.*)$/s.exec(String(dataUrl ?? ""));
  if (!match) throw new Error("not a data URL");
  if (!match[1]) throw new Error("data URL is not base64");
  return match[2] || "";
}

/** A filename safe on Windows and readable: illegal characters become spaces. */
function safeStem(text, fallback) {
  const stem = String(text ?? "")
    .replace(/[<>:"/\\|?*\u0000-\u001f]/g, " ")
    .replace(/\s+/g, " ")
    .replace(/[. ]+$/, "")
    .trim()
    .slice(0, 60);
  return stem || fallback;
}

function stampForName() {
  const d = new Date();
  const p = (n, w = 2) => String(n).padStart(w, "0");
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

/**
 * Deliver an exported file, preferring a real save dialog.
 *
 * The user picks the place when the host can ask (`hana.resources.saveFile` opens
 * the platform dialog). Otherwise the file lands in the app's own `exports/`
 * folder, which is the behaviour this had before — an honest fallback rather than
 * a silent failure.
 *
 * Lives here, not in the component, because this module already holds the `hana`
 * handle. Calling `hana.*` from a component that never imported it is a
 * ReferenceError that a surrounding try/catch turns into a dead button (R21).
 *
 * Outcomes are returned distinctly: `saved` / `canceled` / `conflict` /
 * `download` / `folder`, because "the user pressed cancel" and "the write failed"
 * are not the same event and must not share a status message.
 *
 * `deps` exists so those outcomes can be tested without a live host: the two
 * effects this function performs — asking for a save location, and writing to the
 * app folder — are injectable. Defaults are the real implementations.
 */
export async function deliverExport({ boardId, format, dataUrl, title, deps = {} }) {
  const mimeType = format === "svg" ? "image/svg+xml" : "image/png";
  const suggestedName = `${safeStem(title, boardId)}-${stampForName()}.${format}`;
  const saveFile = deps.saveFile !== undefined ? deps.saveFile : defaultSaveFile();
  const fallback = deps.writeToAppFolder ?? writeToAppFolder;

  if (typeof saveFile === "function") {
    let result;
    try {
      result = await saveFile({
        suggestedName,
        mimeType,
        contentBase64: base64FromDataUrl(dataUrl),
      });
    } catch (err) {
      // A revoked capability or an unsupported surface arrives as an exception.
      // Report it and fall back rather than leaving the button dead.
      const message = String(err?.message || err);
      const written = await fallback(boardId, format, dataUrl);
      return { ...written, dialogError: message };
    }
    switch (result?.kind) {
      case "saved":
        return {
          outcome: "saved",
          path: result.resource?.path ?? null,
          overwritten: Boolean(result.overwritten),
          name: suggestedName,
        };
      case "canceled":
        return { outcome: "canceled" };
      case "conflict":
        return {
          outcome: "conflict",
          path: result.resource?.path ?? null,
          mayHaveWritten: Boolean(result.mayHaveWritten),
        };
      case "download-started":
        // The contract says this is not evidence bytes reached disk, so it is
        // reported as its own outcome instead of being called a success.
        return { outcome: "download", name: suggestedName };
      default:
        return { outcome: "unknown", detail: result?.kind ?? "no result" };
    }
  }

  return fallback(boardId, format, dataUrl);
}

/** The host's save-dialog call, or null when this surface cannot offer one. */
function defaultSaveFile() {
  if (typeof hana?.resources?.saveFile !== "function") return null;
  return (input) => hana.resources.saveFile(input);
}

/**
 * Fallback destination: the app's own `exports/`, written by the backend.
 *
 * No `purpose` on purpose: this is a file the user asked to export, so it must
 * land in `exports/` root next to the other user exports rather than in the
 * rolling `exports/renders/` window that keeps only 20 files.
 */
async function writeToAppFolder(boardId, format, dataUrl) {
  const res = await postExport(boardId, { format, dataUrl });
  if (!res?.ok) return { outcome: "failed", detail: res?.error ?? "unknown" };
  return { outcome: "folder", path: res.file, name: res.file, bytes: res.bytes };
}

/**
 * Which board the card is showing.
 *
 * Named `ui:activeBoard`, not `board:active`: the board listeners match any key
 * starting with `board:`, so a key named `board:active` made every "switch board"
 * write look like a scene change. That fired a remote pull, which wrote again,
 * and the revision counter ran away (observed: rev 107 -> 127 in a few minutes).
 * Keeping the two key families apart is the whole fix.
 *
 * This key is also the cross-document channel: the Function Panel is a separate
 * page, so it cannot dispatch an event into the canvas document. It writes here
 * and the card picks it up.
 */
export const ACTIVE_KEY = ACTIVE_BOARD_KEY;

export async function switchBoard(boardId) {
  try {
    await hana.storage.global.set(ACTIVE_KEY, { boardId, at: Date.now() });
  } catch (err) {
    console.warn("[excalidraw] could not remember board choice:", err?.message || err);
  }
  return boardId;
}

/**
 * Record preview state where it can be read from disk.
 *
 * The page cannot prove its own behaviour through the chat: `track` needs a
 * completed handshake and has silently dropped records before, and `read_state`
 * reports an empty object for this card. Storage is the channel that has worked
 * every time (`ui:panelProbe`, `ui:shareProbe`), so preview facts go there too.
 *
 * `key` exists because two different measurements (the active tool, and whether
 * the editor chrome is hidden) happen on different timers. Sharing one key meant
 * the later write replaced the earlier one, so each gets its own.
 */
export async function probePreview(payload, key = "ui:previewProbe") {
  // 探针是调试证据，不是功能（1.4.3 · WB-109）：`ui:debug` 没被设成严格的 `true`
  // 就不写存储。没有这一层，每次场景应用都会往存储里落一条记录，用户的白板上
  // 平白多出 `ui:previewProbe` / `ui:chromeProbe` 这类键。
  // 判定放在这儿而不是调用点：两个调用点都照旧调用，开关语义只此一份。
  // `isDebugEnabled` 按 storage 对象缓存一次读，所以这里不会每 120ms 读一次存储。
  if (!(await isDebugEnabled(hana?.storage?.global))) return;
  try {
    await hana.storage.global.set(key, { at: Date.now(), ...payload });
  } catch (err) {
    console.warn("[excalidraw] preview probe write failed:", err?.message || err);
  }
}

export async function readActiveBoard() {
  try {
    // The unwrap is load-bearing. Without it this reads `undefined` off the
    // host's `{key, value}` envelope on every call, so the function returned
    // null every time — and the "remember the board you were on" behaviour it
    // exists for silently did nothing. See storageValue.js and 开发记录 R57.
    const value = unwrapStored(await hana.storage.global.get(ACTIVE_KEY));
    const id = typeof value === "string" ? value : value?.boardId;
    return typeof id === "string" && id ? id : null;
  } catch {
    return null;
  }
}

/**
 * The request body of a scene save. Pure, so a test can check what the card sends
 * without a host to fetch from.
 *
 * `resources` says how the backend must read `scene.files`: `PARTIAL_RESOURCES`
 * by default (a caller that omits files keeps the stored board's images), or
 * `COMPLETE_RESOURCES` when the sender's files pool is its whole set and a
 * missing referenced image must stay missing.
 */
export function sceneSavePayload(scene, boardId = DEFAULT_BOARD_ID, updatedBy = "user", baseRev, { resources = PARTIAL_RESOURCES } = {}) {
  if (baseRev !== null && (!Number.isSafeInteger(baseRev) || baseRev < 0)) {
    throw new TypeError('保存需要有效的 baseRev，确认覆盖时须显式传 null');
  }
  return { scene, updatedBy, baseRev, boardId, resources };
}

/**
 * Persist the scene through the CAS route.
 *
 * The card autosaves, and Excalidraw fires onChange for reasons that are not the
 * user editing anything — font loading reflows text, focus changes repaint. A
 * last-writer-wins save therefore lets an open card silently overwrite whatever
 * anyone else wrote, which is exactly how an agent's diagram disappears.
 * Compare-and-set turns that into a visible conflict instead.
 *
 * `options.resources` is forwarded to the backend: the editor's own saves pass
 * `COMPLETE_RESOURCES` because their `files` is the whole files pool, while the
 * Mermaid bridge (which sends no files) leaves the default in place.
 */
export async function saveBoardScene(scene, boardId = DEFAULT_BOARD_ID, updatedBy = "user", baseRev, options = {}) {
  const res = await hana.api.fetch(`/boards/${encodeURIComponent(boardId)}/scene/cas`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    // `boardId` is echoed in the body on purpose. The backend refuses when it
    // disagrees with the path, so content that belongs to one board cannot be
    // written into another even if the page gets its ids crossed.
    body: JSON.stringify(sceneSavePayload(scene, boardId, updatedBy, baseRev, options)),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(data.error || `save -> ${res.status}`);
    err.status = res.status;
    err.payload = data;
    throw err;
  }
  // A 200 is not proof the write landed: the body must say `ok: true` and name
  // the revision it produced. Anything else is a contract failure — treating it
  // as success let callers adopt an undefined rev and report "saved".
  if (data?.ok !== true || !Number.isSafeInteger(data.rev) || data.rev < 0) {
    const err = new Error(`save returned an invalid result: ${JSON.stringify(data)?.slice(0, 200)}`);
    err.status = res.status;
    err.payload = data;
    throw err;
  }
  return data;
}

/**
 * Watch for a write to any board, from anywhere.
 *
 * Scenes live in files, and a file write fires nothing on the host's change
 * channel. So the backend writes a small `boardpulse` signal through storage
 * after **every** write, and this is what pages listen to. The signal carries no
 * content: the receiver re-reads the board it cares about and compares
 * revisions, which stays correct even when the host coalesces several signals
 * into one.
 *
 * It is sent for the page's own saves too, not only the agent's. A page is
 * immune to its own signal — `pullRemote` returns early when the revision has
 * not moved — while a *second* open window is not, and that is the case this
 * exists for.
 *
 * The callback receives the signal, which carries the revision it belongs to.
 * `onChanged` reports only which keys moved, so the value is read back: a few
 * bytes, against the full scene a pull would otherwise fetch. That is the whole
 * reason it is worth a second round trip — the scene is the expensive part.
 */
export const BOARD_PULSE_KEY = "boardpulse";

export function subscribeBoardPulse(callback) {
  return hana.storage.global.onChanged((keys) => {
    if (!Array.isArray(keys) || !keys.includes(BOARD_PULSE_KEY)) return;
    hana.storage.global
      .get(BOARD_PULSE_KEY)
      // Unwrapped on purpose: `onChanged` reports which keys moved, so the value
      // has to be read back, and that read comes back in the host's `{key, value}`
      // envelope. Handing the envelope to the callback would compare
      // `envelope.boardId` — `undefined` — against a real id and never match.
      .then((raw) => callback(unwrapStored(raw)))
      .catch(() => callback(null));
  });
}

/* ------------------------------------------------------------------ *
 * Panel <-> card channel
 *
 * The Function Panel is its own document. Declaring `functionPanel.route` makes
 * the host render an iframe instead of drawing `panel.set` primitives, and the
 * two documents share no JavaScript objects — so everything they need to tell
 * each other goes through App storage, which is what the host documentation
 * points at for exactly this.
 *
 * Three keys, and the split is by who writes:
 *
 *   ui:boardCommand   panel -> card.  "switch to this board", "export png".
 *                      Only two verbs, because only two things need the canvas.
 *   ui:boardStatus    card  -> panel.  Export progress and the one-line outcome.
 *                      One key rather than two: they change together, and a panel
 *                      that has to reconcile two clocks is a panel that can
 *                      briefly disagree with itself.
 *   ui:activeBoard    both.          Written by whoever last chose a board.
 *
 * Every command carries `at`, and readers ignore one that is older than what
 * they already have. Storage is last-writer-wins, but a panel that mounts half a
 * second after the card wrote must not replay a command that has already been
 * carried out — "switch" is idempotent, "export" is not.
 */

/** Panel -> card. See the note above for why these are the only two verbs. */
export const COMMAND_KEY = "ui:boardCommand";

/** Card -> panel. `{ exporting, notice, at }`. */
export const STATUS_KEY = "ui:boardStatus";

const now = () => Date.now();

/**
 * Hand a command to the card.
 *
 * `export` is the reason a timestamp guard exists at all: the sidebar re-reads
 * the key when it mounts, and without `at` a fresh panel would fire the last
 * export again on open.
 */
export async function sendBoardCommand(command) {
  try {
    await hana.storage.global.set(COMMAND_KEY, { ...command, at: now() });
    return true;
  } catch (err) {
    console.warn("[excalidraw] could not deliver panel command:", err?.message || err);
    return false;
  }
}

/** Card side: run `handler(command)` for each command newer than `sinceAt`. */
export function subscribeBoardCommand(handler, sinceAt = 0) {
  let last = sinceAt;
  return hana.storage.global.onChanged((keys) => {
    if (!Array.isArray(keys) || !keys.includes(COMMAND_KEY)) return;
    hana.storage.global
      .get(COMMAND_KEY)
      .then((raw) => {
        const command = unwrapStored(raw);
        if (!command || typeof command !== "object") return;
        const at = Number(command.at) || 0;
        if (at <= last) return;
        last = at;
        handler(command);
      })
      .catch(() => {});
  });
}

/** Panel side: repaint on a new status. `notice` may be null, which clears it. */
export async function publishBoardStatus({ exporting = "", notice = null } = {}) {
  try {
    await hana.storage.global.set(STATUS_KEY, { exporting, notice, at: now() });
  } catch (err) {
    console.warn("[excalidraw] could not publish panel status:", err?.message || err);
  }
}

export function subscribeBoardStatus(handler) {
  let last = 0;
  return hana.storage.global.onChanged((keys) => {
    if (!Array.isArray(keys) || !keys.includes(STATUS_KEY)) return;
    hana.storage.global
      .get(STATUS_KEY)
      .then((raw) => {
        const status = unwrapStored(raw);
        if (!status || typeof status !== "object") return;
        const at = Number(status.at) || 0;
        if (at <= last) return;
        last = at;
        handler({ exporting: status.exporting || "", notice: status.notice ?? null });
      })
      .catch(() => {});
  });
}
