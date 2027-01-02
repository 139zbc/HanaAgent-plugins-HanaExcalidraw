import fs from "node:fs/promises";
import { hasSvgRoot, decodeStrictBase64 } from './mermaidResources.js';
import { spawn } from "node:child_process";
import path from "node:path";
import { pathToFileURL } from "node:url";
import {
  DEFAULT_BOARD_ID,
  boardFilePath,
  commitBoard,
  createBoard,
  deleteBoard,
  listBoardSummaries,
  boardListWarning,
  listBoards,
  moveBoard,
  moveBoardTo,
  readBoardIfChanged,
  renameBoard,
  writeBoard,
  isSafeBoardId,
} from "./boardStore.js";
import { respondJson } from "./jsonResponse.js";
import {
  getPreviewAlias,
  getPreviewBinding,
  putPreviewAlias,
  putPreviewBinding,
} from "./previewBindings.js";
import { getPreviewFocus, putPreviewFocus } from "./previewFocus.js";
import {
  finishTask,
  getTaskQueue,
  normalizeCardInstanceId,
  exportsDir,
  rendersDir,
  pruneRenders,
} from "./boardTasks.js";

/**
 * Backend HTTP surface for the board card.
 *
 * Public URL: /api/apps/hana-excalidraw/routes/boards...
 * The page reaches this through `hana.api.fetch(path)`, which resolves against
 * that base and carries the surface credential.
 *
 * Every writer — the card's autosave and the agent alike — goes through the CAS
 * route `PUT /boards/:id/scene/cas` with an explicit `baseRev`, so a save can be
 * refused as a conflict instead of erasing someone else's work. A human who
 * chooses to overwrite sends `baseRev: null`; an omitted field is never read as
 * "overwrite". `PUT /boards/:id/scene` is the remaining unconditional
 * (last-writer-wins) write — see `writeBoard` — and the page no longer calls it.
 */

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/**
 * What these bytes are, by signature rather than by declaration.
 *
 * `unknown` is a real answer and is never accepted as a match, so a format this
 * function has not been taught cannot slip through by defaulting to success.
 */
function sniff(bytes) {
  if (bytes.subarray(0, PNG_MAGIC.length).equals(PNG_MAGIC)) return "png";
  try {
    if (hasSvgRoot(new TextDecoder('utf-8', { fatal: true }).decode(bytes))) return "svg";
  } catch { /* Binary content cannot be a UTF-8 SVG. */ }
  return "unknown";
}

// Data URL params: `base64`, `charset=utf-8` / `utf8`, and a bare `;utf8`. Anything
// else is refused: a non-base64 payload is only ever decoded as UTF-8, so accepting
// `utf-16` would write wrong bytes silently.
const DATA_URL = /^data:([^;,]*)((?:;[^;,]*)*),(.*)$/s;
const UTF8_CHARSET = /^utf-?8$/i;

/** Split a data URL: `{ isBase64, payload }`, or `{ error }` to answer as a 400. */
function parseDataUrl(dataUrl) {
  const match = DATA_URL.exec(dataUrl);
  if (!match) return { error: "dataUrl 格式不对" };
  let isBase64 = false;
  for (const raw of (match[2] || "").split(";").slice(1)) {
    const param = raw.trim();
    if (!param) continue;
    if (param.toLowerCase() === "base64") {
      if (isBase64) return { error: "dataUrl 重复声明 base64" };
      isBase64 = true;
      continue;
    }
    if (UTF8_CHARSET.test(param)) continue; // bare `;utf8`
    if (/^charset\s*=\s*(?:"utf-?8"|utf-?8)$/i.test(param)) continue;
    return { error: `dataUrl 参数不支持：${param}` };
  }
  return { isBase64, payload: match[3] || "" };
}

// Older clients may omit boardId. When supplied, it must match the path.
function ownerMismatch(body, pathId) {
  const declared = body?.boardId;
  return typeof declared === "string" && declared !== pathId;
}

/**
 * The board id a route was called with, or a 400.
 *
 * Every `:id` route goes through this. The store already refuses an unsafe id
 * when it *reads* one, which is what kept this out of path-traversal territory
 * — but the write routes had no equivalent check, so a request carrying
 * `../` or a space wrote a file whose `hana.id` could then never be read back
 * through the API that wrote it. `fromFile` falls back to the filename in that
 * case, so the board reappears under a different name than the one it was
 * created with. Accepting an id you will not read back is the bug; refusing it
 * at the door turns it into a clear 400.
 *
 * The refusal is *returned*, never left on the context: `c.json` only builds a
 * Response (Hono's `Context#json` returns it without writing `c.res`), so a
 * handler that answers with a bare `return` never finalizes the request and
 * Hono falls through to its not-found handler — the 400 went out as a plain-text
 * 404 "404 Not Found". A string is the usable id; anything else is the 400
 * Response the route must return as is.
 */
function boardIdOrError(c) {
  const id = c.req.param("id");
  if (!isSafeBoardId(id)) {
    return c.json({ error: `boardId "${id}" 不合法，只允许 [a-z0-9][a-z0-9_-]{0,63}` }, 400);
  }
  return id;
}

/**
 * 读 JSON 请求体，畸形 JSON 一律按 400 处理。
 *
 * 有三处直接 `await c.req.json()`，畸形 JSON 抛出的 SyntaxError 落到外层 catch，
 * 于是一个写坏的请求被报成 500（服务器出故障）。同文件其它路由早已用 `.catch`
 * 兜住，这里把那三处统一成同一个入口：解不出来就直接 400，调用方只看 `error`。
 *
 * 返回 `{ body }`，或 `{ error }`——已经构造好的 400 响应。
 */
async function readJsonBody(c) {
  try {
    return { body: await c.req.json() };
  } catch {
    return { error: c.json({ error: "请求体不是有效 JSON" }, 400) };
  }
}

/**
 * A path in the shape the *outside* expects.
 *
 * `boardStore` joins with `/` because Node's `fs` accepts either separator on
 * Windows — reads, writes, renames and exports all work that way and always
 * have. The trap is at the boundary: an external program is a different program
 * with a different opinion, and the one this used to reach for (`explorer.exe`)
 * does not accept forward slashes — when it cannot parse its argument it does
 * not fail, it opens the user's default folder and reports success. So a path
 * this app has read a thousand times correctly sent the file manager to the
 * Documents library. Node's tolerance hid the fault: nothing upstream was wrong,
 * so nothing upstream complained.
 *
 * A `file://` URL is the form the host's own opener takes, and `pathToFileURL`
 * is also the part hand-rolling gets wrong: a board named
 * `HanaAgent Cordis + Pi 关系图` carries spaces and Chinese, and the URL form
 * encodes both. Feeding it a bare path is the same mistake one level up.
 */
function nativePath(p) {
  return process.platform === "win32" ? path.win32.normalize(p) : path.normalize(p);
}

function asFileUrl(p) {
  return pathToFileURL(nativePath(p)).href;
}

/**
 * Launch the file manager, reporting what actually happened.
 *
 * The verdict is the real event, never a timeout. The first version waited 600 ms
 * and called that a success, which is how a launch that opened nothing came back
 * as a menu item that silently did nothing. `explorer.exe` hands its request to a
 * running Explorer and exits, so the exit code is not the verdict either — a
 * non-zero code there is normal, and treating it as failure would report every
 * working launch as broken.
 *
 * `opened` therefore means "the process exists", not "a window appeared", and
 * the panel is worded to match: it says it asked, never that it is done.
 */
export function launchReveal(file, timeoutMs = 2500, start = spawn) {
  const dir = nativePath(path.dirname(file));
  const cmd = process.platform === "win32" ? "explorer.exe" : process.platform === "darwin" ? "open" : "xdg-open";
  return new Promise((resolve) => {
    let settled = false;
    let timer;
    const done = (opened, detail) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ opened, detail });
    };
    let child;
    try {
      child = start(cmd, [dir], { detached: true, stdio: "ignore" });
    } catch (err) {
      return done(false, `spawn 抛错: ${err?.code || err?.message || err}`);
    }
    timer = setTimeout(() => done(false, `${timeoutMs}ms 内没有任何事件`), timeoutMs);
    child.once("spawn", () => done(true, "进程已创建"));
    child.once("error", (err) => done(false, `error 事件: ${err?.code || err?.message || err}`));
    child.once("exit", (code) => done(true, `进程已退出 code=${code}`));
    child.unref();
  });
}

export function registerBoardRoutes(app, sdk) {
  /* ------------------------------------------------------------------ *
   * 1.4.1 task queue: pages claim work and report outcomes here.
   *
   * The contract is fixed (backend and pages agree on it):
   *   POST /tasks/claim  {pageId, cardInstanceId, role, heldBoardId}
   *     → {task: null | {taskId, lease, type, boardId, mermaid?, mode?, baseRev?},
   *        binding: null | {boardId, taskId, status}}
   *   POST /tasks/finish {taskId, lease, pageId, cardInstanceId, boardId, result}
   *     → {ok, rev?, error?}
   *
   * Both routes live on the same app as the board routes, so the host's existing
   * registration and the older page contracts are untouched. Failures the queue
   * decides (stale lease, expired, conflict) answer 200 with ok:false — the page
   * reads the body, not the status. Only a malformed request is a 400.
   * ------------------------------------------------------------------ */
  app.post("/tasks/claim", async (c) => {
    try {
      const body = await c.req.json().catch(() => null);
      if (!body || typeof body !== "object" || Array.isArray(body)) {
        return c.json({ error: "需要 JSON 对象" }, 400);
      }
      const pageId = typeof body.pageId === "string" ? body.pageId.trim() : "";
      if (!pageId || pageId.length > 128) return c.json({ error: "pageId 必填（非空字符串）" }, 400);
      const role = body.role === "main" || body.role === "preview" ? body.role : null;
      if (!role) return c.json({ error: "role 必须是 main 或 preview" }, 400);
      let cardInstanceId = null;
      if (body.cardInstanceId !== undefined && body.cardInstanceId !== null && body.cardInstanceId !== "") {
        cardInstanceId = normalizeCardInstanceId(body.cardInstanceId);
        if (!cardInstanceId) return c.json({ error: "cardInstanceId 不合法，只允许 [A-Za-z0-9_-]{1,128}" }, 400);
      }
      // heldBoardId only ranks candidates (same-board main canvas first); an odd
      // value is ignored rather than refused.
      const heldBoardId =
        typeof body.heldBoardId === "string" && isSafeBoardId(body.heldBoardId) ? body.heldBoardId : null;
      const queue = getTaskQueue(sdk);
      return c.json(queue.claim({ pageId, cardInstanceId, role, heldBoardId }));
    } catch (err) {
      return c.json({ error: String(err?.message || err) }, 500);
    }
  });

  app.post("/tasks/finish", async (c) => {
    try {
      const body = await c.req.json().catch(() => null);
      if (!body || typeof body !== "object" || Array.isArray(body)) {
        return c.json({ ok: false, error: "需要 JSON 对象" }, 400);
      }
      if (typeof body.taskId !== "string" || !body.taskId.trim() || typeof body.lease !== "string" || !body.lease) {
        return c.json({ ok: false, error: "taskId 与 lease 必填" }, 400);
      }
      return c.json(await finishTask(sdk, body));
    } catch (err) {
      return c.json({ ok: false, error: String(err?.message || err) }, 500);
    }
  });

  /* ------------------------------------------------------------------ *
   * 1.4.7 preview-card bindings and instance aliases (lib/previewBindings.js).
   *
   *   GET /preview-bindings/:kind/:id
   *     → 200 { ok: true, record: null | { rev, boardId, source } }
   *   PUT /preview-bindings/:kind/:id  { baseRev, boardId, source }
   *     → 200 { ok: true, record } | 409 { ok: false, record }
   *   GET /preview-aliases/:id
   *     → 200 { ok: true, alias: null | { pc, boardId } }
   *   PUT /preview-aliases/:id  { pc, boardId }
   *     → 200 { ok: true, alias } | 409 { ok: false, alias }
   *
   * Metadata only: these routes never touch board files, and answers never
   * carry a filesystem path. Malformed or corrupt storage is reported as
   * ok:false without being rewritten.
   * ------------------------------------------------------------------ */
  app.get("/preview-bindings/:kind/:id", async (c) => {
    try {
      const result = await getPreviewBinding(sdk, c.req.param("kind"), c.req.param("id"));
      return c.json(result.body, result.status);
    } catch (err) {
      return c.json({ ok: false, error: "预览绑定读取失败" }, 500);
    }
  });

  app.put("/preview-bindings/:kind/:id", async (c) => {
    try {
      const { body, error } = await readJsonBody(c);
      if (error) return c.json({ ok: false, error: "请求体不是有效 JSON" }, 400);
      const result = await putPreviewBinding(sdk, c.req.param("kind"), c.req.param("id"), body);
      return c.json(result.body, result.status);
    } catch (err) {
      return c.json({ ok: false, error: "预览绑定写入失败" }, 500);
    }
  });

  app.get("/preview-aliases/:id", async (c) => {
    try {
      const result = await getPreviewAlias(sdk, c.req.param("id"));
      return c.json(result.body, result.status);
    } catch (err) {
      return c.json({ ok: false, error: "预览别名读取失败" }, 500);
    }
  });

  app.put("/preview-aliases/:id", async (c) => {
    try {
      const { body, error } = await readJsonBody(c);
      if (error) return c.json({ ok: false, error: "请求体不是有效 JSON" }, 400);
      const result = await putPreviewAlias(sdk, c.req.param("id"), body);
      return c.json(result.body, result.status);
    } catch (err) {
      return c.json({ ok: false, error: "预览别名写入失败" }, 500);
    }
  });

  // Which change one preview card was created to show (1.5.1, lib/previewFocus.js).
  // Metadata only: no board file is touched, and the record is a description
  // of an edit, never an authorisation to do anything.
  app.get("/preview-focus/:pc", async (c) => {
    try {
      const result = await getPreviewFocus(sdk, c.req.param("pc"));
      return c.json(result.body, result.status);
    } catch (err) {
      return c.json({ ok: false, error: "预览定位读取失败" }, 500);
    }
  });

  app.put("/preview-focus/:pc", async (c) => {
    try {
      const { body, error } = await readJsonBody(c);
      if (error) return c.json({ ok: false, error: "请求体不是有效 JSON" }, 400);
      const result = await putPreviewFocus(sdk, c.req.param("pc"), body);
      return c.json(result.body, result.status);
    } catch (err) {
      return c.json({ ok: false, error: "预览定位写入失败" }, 500);
    }
  });

  app.get("/boards", async (c) => {
    try {
      // Full list: every board with its whole scene. Can exceed the host's 32 MiB
      // source-chunk limit, so it goes through the streamed JSON responder.
      return respondJson(c, { boards: await listBoards(sdk) });
    } catch (err) {
      return c.json({ error: String(err?.message || err) }, 500);
    }
  });

  // Panel feed and the in-chat preview both need a list that is cheap enough to
  // poll. Summaries are built and cached in the store from metadata only, with
  // stat-based invalidation; images never enter the cache.
  //
  // MUST stay above `/boards/:id`. A parameter route registered first swallows
  // this one — `GET /boards/summary` matches with id="summary", readBoard returns
  // null, and the panel renders its own empty-state text. The symptom reads like
  // "the feature was never built", which is exactly how this cost an hour.
  app.get("/boards/summary", async (c) => {
    try {
      const boards = await listBoardSummaries(sdk);
      const warning = boardListWarning(sdk, boards);
      return c.json(warning ? { boards, warning } : { boards });
    } catch (err) {
      return c.json({ error: String(err?.message || err) }, 500);
    }
  });

  // Where a board's file lives, and — unless asked otherwise — put it in front of
  // the user.
  //
  // This route used nothing but `hana.ui.external.open`, which is the obvious
  // choice, and it does not work here: that capability is authorised per-ledger
  // (`ledger.query(...)?.decision === "allowed"`, with **no** manifest fallback,
  // unlike `app/process.spawn`), so an app has no way to obtain it by declaring
  // it. The host answered with the blunt version — `Plugin UI capability
  // "external.open" has not been granted` — and the only route to it is a manual
  // grant in settings, which is not something a menu item should require.
  //
  // `app/process.spawn` is granted by declaring it in the manifest, so the app
  // asks once rather than every click. The URLs come back too: they are what the
  // panel shows when this fails, and what a future `external.open` grant would
  // use instead.
  app.post("/boards/:id/reveal", async (c) => {
    const id = boardIdOrError(c);
    if (typeof id !== "string") return id;
    try {
      const file = await boardFilePath(sdk, id);
      if (!file) return c.json({ error: "这块画板还没有文件" }, 404);
      const dir = path.dirname(file);
      const where = { dirUrl: asFileUrl(dir), fileUrl: asFileUrl(file), dir: nativePath(dir) };
      // `launch: false` is the dry run: the same answer without the side effect,
      // so the route can be checked without opening a window on someone's desktop.
      const body = await c.req.json().catch(() => ({}));
      if (body?.launch === false) return c.json({ ok: true, ...where, detail: "dry run" });
      const { opened, detail } = await launchReveal(file);
      await sdk.logger.info("[excalidraw-board] reveal", { boardId: id, opened, detail, dir: where.dir });
      if (!opened) {
        return c.json({ error: `没能打开文件管理器（${detail}）。文件位置：`, ...where }, 501);
      }
      return c.json({ ok: true, ...where, detail });
    } catch (err) {
      return c.json({ error: String(err?.message || err) }, 500);
    }
  });

  // Create. The id is minted here, from the clock and a random suffix, so two
  // tabs creating at the same moment cannot collide on one "next" name. A caller
  // that wants a specific id may pass one; it is checked against the same rule
  // every other route uses.
  app.post("/boards", async (c) => {
    try {
      const { body, error } = await readJsonBody(c);
      if (error) return error;
      // 建板会真的写一个文件：正文不是 JSON 对象（数组、字符串、数字、null）时没有
      // 任何字段可读，旧写法 `body?.id` 会静静建出一块随机 id 的板。
      if (!body || typeof body !== "object" || Array.isArray(body)) {
        return c.json({ error: "需要 JSON 对象" }, 400);
      }
      // 仅缺省或 null 时生成 id。
      const wanted = body.id ?? undefined;
      if (wanted !== undefined && (typeof wanted !== "string" || !isSafeBoardId(wanted))) {
        return c.json({ error: "id 只能是 [a-z0-9][a-z0-9_-]{0,63}" }, 400);
      }
      const result = await createBoard(sdk, { id: wanted, title: body.title });
      // Both outcomes carry a whole board: the existing one on 409, the new one on
      // success. Either can be large, so both use the streamed responder.
      if (!result.created) return respondJson(c, { error: "这个 id 已存在", board: result.board }, 409);
      return respondJson(c, { ok: true, board: result.board });
    } catch (err) {
      return c.json({ error: String(err?.message || err) }, 500);
    }
  });

  /**
   * Optional `?knownRev=<n>`: the caller names the revision it already has and a
   * board still at that revision is answered with the small `{ unchanged: true }`
   * instead of the whole scene only when both revision and file fingerprint
   * match. Missing or changed files always go through the normal read path.
   */
  app.get("/boards/:id", async (c) => {
    try {
      const id = boardIdOrError(c);
      if (typeof id !== "string") return id;
      const result = await readBoardIfChanged(sdk, id, c.req.query("knownRev"), c.req.query("knownStamp"));
      if (result.unchanged) return c.json(result);
      const { board } = result;
      if (!board) return c.json({ board: null, defaultBoardId: DEFAULT_BOARD_ID });
      // The whole scene. Small boards still go through `c.json` inside; a board
      // over 64 KiB is streamed in chunks instead of one oversized source chunk.
      return respondJson(c, result);
    } catch (err) {
      return c.json({ error: String(err?.message || err) }, 500);
    }
  });

  // Both save routes update existing boards only. Keep created for legacy
  // clients, including no-op saves. Deleted boards return 404 with missing:true.
  function savedScene(c, board) {
    return c.json({ ok: true, rev: board.rev, updatedAt: board.updatedAt, created: false });
  }

  app.put("/boards/:id/scene", async (c) => {
    try {
      const id = boardIdOrError(c);
      if (typeof id !== "string") return id;
      const { body, error } = await readJsonBody(c);
      if (error) return error;
      if (!body || typeof body !== "object" || !Array.isArray(body.scene?.elements)) {
        return c.json({ error: "scene.elements must be an array" }, 400);
      }
      if (ownerMismatch(body, id)) {
        return c.json({ error: `boardId "${body.boardId}" does not match the path "${id}"` }, 409);
      }
      const result = await writeBoard(sdk, id, body.scene, body.updatedBy);
      if (result.missing) return c.json({ error: "画板已删除，请新建画板后再写入", missing: true }, 404);
      return savedScene(c, result.board);
    } catch (err) {
      return c.json({ error: String(err?.message || err) }, 500);
    }
  });

  /**
   * Export sink. The page holds the only canvas in this app, so it rasterizes
   * and hands over a data URL; the backend's job is to put bytes on disk under
   * the app's own dataDir. `data:` parsing is done by hand because a string split
   * at the first comma is the whole format — base64 or otherwise.
   *
   * The declared format is checked against the payload's own signature before
   * anything is written. A `.svg` file whose bytes were a PNG shipped once, and a
   * mislabelled file is worse than a refused export: the user finds out later,
   * when the file will not open. This is the boundary, so the check lives here as
   * well as in the page.
   */
  app.post("/boards/:id/export", async (c) => {
    try {
      // 非法 id 在入口就拒掉：导出文件名直接由 id 拼出，一个非法 id 以前会被
      // `.replace` 悄悄改成下划线再写盘，超长的还会去撞文件系统上限变成 500。
      const id = boardIdOrError(c);
      if (typeof id !== "string") return id;
      const { body, error } = await readJsonBody(c);
      if (error) return error;
      // 旧客户端可省略 format，显式提供时严格校验。
      const format = body?.format === undefined ? "png" : body.format;
      if (format !== "svg" && format !== "png") {
        return c.json({ error: "format 只支持 svg 或 png" }, 400);
      }
      const dataUrl = typeof body?.dataUrl === "string" ? body.dataUrl : "";
      const parsed = parseDataUrl(dataUrl);
      if (parsed.error) return c.json({ error: parsed.error }, 400);
      const { isBase64, payload } = parsed;
      let bytes;
      if (isBase64) {
        bytes = decodeStrictBase64(payload);
        if (!bytes) return c.json({ error: "dataUrl 的 base64 编码无效" }, 400);
      } else {
        // 坏百分号编码（例如孤立的 `%`）会让 decodeURIComponent 抛 URIError，
        // 落到外层 catch 就是 500；那是请求体写坏了，按 400 答。
        try {
          bytes = Buffer.from(decodeURIComponent(payload), "utf8");
        } catch {
          return c.json({ error: "dataUrl 的百分号编码无效" }, 400);
        }
      }
      if (!bytes.length) return c.json({ error: "导出的文件是空的" }, 400);

      const actual = sniff(bytes);
      if (actual !== format) {
        return c.json(
          {
            error: `导出内容与格式不符：声明 ${format}，实际是 ${actual}`,
            format,
            actual,
            bytes: bytes.length,
          },
          415,
        );
      }

      // 渲染中间产物与用户导出分流：`purpose: "render"` 写进 exports/renders/，
      // 那里按最近 20 个滚动保留；其它情况（含不带 purpose）仍写 exports/ 根，
      // 根目录是用户的正式导出，绝不做任何清理。
      const render = body?.purpose === "render";
      const dir = render ? rendersDir(sdk) : exportsDir(sdk);
      await fs.mkdir(dir, { recursive: true });
      // Millisecond resolution, plus a collision check.
      //
      // Second resolution silently overwrote: exporting twice within one second
      // (very easy — PNG then SVG) produced one file. An export must never
      // destroy an earlier export, so a taken name gets a numeric suffix.
      const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 23);
      // Exclusive create, not check-then-write. `access` followed by `writeFile`
      // let two exports of the same board in the same millisecond both see the
      // name as free and then overwrite each other — an export must never destroy
      // an earlier export. `wx` fails with EEXIST instead, and the next candidate
      // is tried; the name that comes back is the one this call actually created.
      for (let n = 1; n < 1000; n++) {
        const file = n === 1 ? `${dir}/${id}-${stamp}.${format}` : `${dir}/${id}-${stamp} (${n}).${format}`;
        try {
          await fs.writeFile(file, bytes, { flag: "wx" });
        } catch (err) {
          if (err?.code === "EEXIST") continue;
          throw err;
        }
        if (render) {
          // 文件已经落盘，清理失败不该把这次导出判成失败。
          try {
            await pruneRenders(sdk);
          } catch (pruneErr) {
            console.warn("[excalidraw] render retention failed:", pruneErr?.message || pruneErr);
          }
        }
        return c.json({ ok: true, file, format, bytes: bytes.length });
      }
      return c.json({ error: "导出文件名已用尽（同一毫秒内同名文件过多）" }, 500);
    } catch (err) {
      return c.json({ error: String(err?.message || err) }, 500);
    }
  });

  // Rename. Deliberately does not touch `rev`: the revision is the scene
  // version a card compares against for compare-and-set, and moving it on a
  // title change would turn a rename into a save conflict (see boardStore.js).
  app.put("/boards/:id/meta", async (c) => {
    try {
      const id = boardIdOrError(c);
      if (typeof id !== "string") return id;
      const { body, error } = await readJsonBody(c);
      if (error) return error;
      if (typeof body?.title !== "string") {
        return c.json({ error: "title must be a string" }, 400);
      }
      const result = await renameBoard(sdk, id, body.title);
      if (result.missing) return c.json({ error: "没有这个场景" }, 404);
      // The answer carries the renamed board's whole scene, which may be large.
      return respondJson(c, { ok: true, board: result.board });
    } catch (err) {
      return c.json({ error: String(err?.message || err) }, 500);
    }
  });

  // Reorder. Either one step (`up` / `down`) or an absolute slot (`to`).
  //
  // `to` is a *request* for a position, not an order: the backend resolves it
  // against the list it just read, inside the order lock, and clamps. A drag
  // whose list moved under the pointer lands at the nearest sane slot instead of
  // writing something impossible. `up`/`down` is kept because the context menu's
  // 上移 / 下移 are one keystroke cheaper than a drag and the only path that
  // works from the keyboard.
  app.post("/boards/:id/move", async (c) => {
    try {
      // 非法 id 在入口就拒掉：store 的 moveBoard / moveBoardTo 都不校验 id，
      // 直接放行会先做一次全目录扫描再答 404，而它本该是 400。
      const id = boardIdOrError(c);
      if (typeof id !== "string") return id;
      const { body, error } = await readJsonBody(c);
      if (error) return error;
      if (body?.to !== undefined && body?.to !== null) {
        const result = await moveBoardTo(sdk, id, body.to);
        if (result.missing) return c.json({ error: "没有这个场景" }, 404);
        // refused 是「没做」，不是「做成了」：以前它带着 ok:true 一起返回，
        // 调用方读 ok 就以为排序成功。to 不是整数是请求本身写错了，按 400 答，
        // ok 明确为 false。
        if (result.refused) return c.json({ ok: false, error: "to 需要整数位置", ...result }, 400);
        return c.json({ ok: true, ...result });
      }
      const direction = body?.direction === "up" ? "up" : body?.direction === "down" ? "down" : null;
      if (!direction) return c.json({ error: "需要 direction（up|down）或 to（位置）" }, 400);
      const result = await moveBoard(sdk, id, direction);
      if (result.missing) return c.json({ error: "没有这个场景" }, 404);
      return c.json({ ok: true, ...result });
    } catch (err) {
      return c.json({ error: String(err?.message || err) }, 500);
    }
  });

  app.delete("/boards/:id", async (c) => {
    try {
      // A missing or invalid ID is an idempotent delete, including the historical default.
      const id = c.req.param("id");
      const result = await deleteBoard(sdk, id);
      if (result.missing) return c.json({ ok: true, alreadyGone: true });
      return c.json({ ok: true, id });
    } catch (err) {
      return c.json({ error: String(err?.message || err) }, 500);
    }
  });

  // Agent-facing CAS write. A stale baseRev is refused with the current board
  // so the model can rebase or ask, rather than silently erasing a drawing.
  app.put("/boards/:id/scene/cas", async (c) => {
    try {
      const id = boardIdOrError(c);
      if (typeof id !== "string") return id;
      const { body, error } = await readJsonBody(c);
      if (error) return error;
      if (!body || !Array.isArray(body.scene?.elements)) {
        return c.json({ error: "scene.elements must be an array" }, 400);
      }
      if (ownerMismatch(body, id)) {
        return c.json({ error: `boardId "${body.boardId}" does not match the path "${id}"` }, 409);
      }
      // A missing or malformed baseRev is refused rather than read as "overwrite".
      // `null` is the one explicit way to say "I know I am stale, overwrite";
      // turning an omitted field into that made every forgotten baseRev erase
      // whatever had been drawn since the caller last read.
      if (!Object.prototype.hasOwnProperty.call(body, "baseRev")) {
        return c.json({ error: "baseRev 必填：传读取到的 rev；确认要覆盖请显式传 null" }, 400);
      }
      const baseRev = body.baseRev;
      if (baseRev !== null && !(Number.isSafeInteger(baseRev) && baseRev >= 0)) {
        return c.json(
          { error: `baseRev 无效：需要非负整数，或显式 null 覆盖（收到 ${JSON.stringify(baseRev)}）` },
          400,
        );
      }
      const result = await commitBoard(
        sdk,
        id,
        body.scene,
        body.updatedBy || "agent",
        baseRev,
        // Only the caller that says its files are the whole set loses the
        // fallback to the stored board's images; absent or anything else keeps it.
        { resources: body.resources },
      );
      if (result.missing) return c.json({ error: "画板已删除，请新建画板后再写入", missing: true }, 404);
      if (result.conflict) {
        // 409 hands back the current board so the caller can rebase; that board
        // can be as large as any read, so the conflict answer is streamed too.
        return respondJson(
          c,
          {
            conflict: true,
            error: `board is at rev ${result.currentRev}, you wrote against ${body.baseRev}`,
            currentRev: result.currentRev,
            board: result.board,
          },
          409,
        );
      }
      return savedScene(c, result.board);
    } catch (err) {
      return c.json({ error: String(err?.message || err) }, 500);
    }
  });
}
