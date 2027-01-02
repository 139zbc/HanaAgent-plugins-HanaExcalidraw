import { wrapBoardTool } from './boardToolCall.js';
import {
  createBoard,
  DEFAULT_BOARD_ID,
  commitBoard,
  deleteBoard,
  isSafeBoardId,
  listBoardSummaries,
  boardListWarning,
  readBoard,
  renameBoard,
} from "./boardStore.js";
import { partialRead, patchTool } from "./patchProtocol.js";
import { inspectScope } from "./boardScope.js";
import { queryElements } from "./boardQuery.js";
import { compactScene, expandScene, sceneStats } from "./boardFormat.js";
import { checkScene, summarizeCheck } from "./boardCheck.js";
import { suggestTitle, validateMermaid } from "./mermaidSource.js";
import { ACTIVE_BOARD_KEY, isDebugEnabled } from "./storageKeys.js";
import { getTaskQueue, normalizeCardInstanceId, wakeTask } from "./boardTasks.js";
import { previewCard, previewCardRoute } from "./previewCard.js";
import { resolveAgentName } from "./agentIdentity.js";

// Render and Mermaid tools enqueue backend tasks; open pages claim them via boardTasks.js.
// 预览卡的路由、pc 标识与初始绑定在 previewCard.js（与 previewChange.js 共用）；
// previewCardRoute 仍从这里导出，旧调用方不变。
export { previewCardRoute };
/**
 * Agent-facing tools.
 *
 * Two contracts learned the hard way and now written into the code:
 *
 * 1. A tool's return value must carry `content` as a block array, e.g.
 *    `{ content: [{ type: "text", text: "..." }] }`. Returning a bare object
 *    works fine in a test and comes back to the model as literally nothing —
 *    "Tool ran without output or errors". `details` is optional and never
 *    shown to the model.
 *
 * 2. The model reads and writes the compact form from boardFormat.js. A full
 *    scene is ~530 bytes per element of paint and bookkeeping; the short form is
 *    roughly a third of that, and it makes the model far less likely to rewrite
 *    a `seed` it should have left alone.
 */

const reply = (text, details) => ({ content: [{ type: "text", text }], details });

/**
 * `board_get({ query })`: locate elements without reading the board.
 *
 * The reply carries ids, types, an excerpt and a box, and deliberately no
 * `readToken`: a query result is a list of candidates, not a verified read.
 * Before patching, the caller still has to `board_get(ids)` on the one target
 * it picked, which is what proves the target still says what the query found.
 * The `rev` travels with the answer so a later page can be compared against
 * the revision the first page was taken at.
 */
function queryReply(board, query) {
  if (query?.expectedRev !== undefined) {
    if (!Number.isSafeInteger(query.expectedRev) || query.expectedRev < 0)
      return reply("expectedRev 必须是非负安全整数。", { ok: false, code: "INVALID_QUERY" });
    if (query.expectedRev !== board.rev)
      return reply(`REV_CONFLICT：画板已变化（当前 rev=${board.rev}），请从第一页重新查询。`, { ok: false, code: "REV_CONFLICT", boardId: board.id, currentRev: board.rev });
  }
  const found = queryElements(board.scene.elements, query);
  if (!found.ok) {
    return reply(`查询参数不合法：${found.message}`, { ok: false, code: found.code });
  }
  const { total, matches, nextOffset } = found;
  const summary = matches.length
    ? matches.map((m) => `${m.id}  ${m.t}  ${JSON.stringify(m.text)}${m.groupIds ? ` groups=${JSON.stringify(m.groupIds)}` : ""}${m.frameId ? ` frame=${m.frameId}` : ""}  (${Math.round(m.x)},${Math.round(m.y)}) ${Math.round(m.w)}×${Math.round(m.h)}`).join("\n")
    : "（没有匹配的图元）";
  return reply(
    `board ${board.id}  「${board.title}」  rev=${board.rev}  命中 ${total} 个图元，本页 ${matches.length} 个${nextOffset === null ? "" : `，下一页 offset=${nextOffset}`}\n` +
      `${summary}\n` +
      (nextOffset === null ? "" : `下一页使用 expectedRev=${board.rev}，版本冲突时从第一页重查。\n`) +
      `仅供定位。修改前用 board_get(ids) 读取选中的目标并取 readToken，禁止把本结果传给 board_write。`,
    { ok: true, query: true, boardId: board.id, title: board.title, rev: board.rev, total, matches, nextOffset },
  );
}

/**
 * Record what the invocation actually carried, to a key that can be read off disk.
 *
 * The tool's reply already reports this, but a reply can be missed or truncated,
 * and this is the question that decides whether a design is viable at all. Storage
 * is the same evidence channel the panel probe uses (开发记录: `ui:panelProbe`).
 *
 * Values are never written — only key names and string lengths. A callToken is a
 * credential.
 *
 * 1.4.3（WB-109）：探针默认不写。只有 `ui:debug` 严格为 `true` 时才落盘，判定用的是
 * storageKeys.js 里那一份（后端与页面共用）。
 * 1.4.7：探针是证据通道，不是分享的前置条件。宿主存储的读取或写入可能永不返回，
 * 所以这里每一拍都限时（bounded best effort），卡住时跳过并告警；debug 为 true 时仍照写。
 */
const PROBE_TIMEOUT_MS = 300;
const PROBE_TIMED_OUT = Symbol("probe-timeout");

function withProbeTimeout(promise, ms = PROBE_TIMEOUT_MS) {
  let timer;
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => resolve(PROBE_TIMED_OUT), ms);
  });
  return Promise.race([Promise.resolve(promise), timeout]).finally(() => clearTimeout(timer));
}

async function recordProbe(sdk, record) {
  try {
    const enabled = await withProbeTimeout(isDebugEnabled(sdk?.storage?.global));
    if (enabled !== true) {
      if (enabled === PROBE_TIMED_OUT) {
        console.warn("[excalidraw] ui:debug read timed out; probe skipped");
      }
      return;
    }
    const storage = sdk?.storage?.global;
    if (!storage || typeof storage.set !== "function") return;
    const written = await withProbeTimeout(storage.set("ui:shareProbe", { at: Date.now(), ...record }));
    if (written === PROBE_TIMED_OUT) {
      console.warn("[excalidraw] share probe write timed out; skipped");
    }
  } catch (err) {
    console.warn("[excalidraw] share probe write failed:", err?.message || err);
  }
}


/**
 * Agent arguments reach `execute` in more than one shape depending on the
 * channel. The model loop hands over real JSON; the agent-facing `tool_call`
 * bridge serializes the whole argument object and flattens arrays into
 * columnar objects on the way. Observed, not theorized:
 *   - a JSON array of elements arrived as `{t:[...], x:[...], s:[...]}`;
 *   - a number arrived as the string "66";
 *   - a plain string always survived intact.
 * So the schema accepts both forms and the payload is normalized here. A tool
 * that only accepts the tidy shape works in exactly one of two places.
 */
function coerce(value) {
  if (typeof value !== "string") return value;
  const text = value.trim();
  if (!text) return value;
  if (text[0] === "[" || text[0] === "{") {
    try {
      return JSON.parse(text);
    } catch {
      return value;
    }
  }
  const n = Number(text);
  return Number.isFinite(n) ? n : value;
}

/** boardId 的合法形状，与 boardStore 的 isSafeBoardId 同一口径。 */
const BOARD_ID_RULE = "[a-z0-9][a-z0-9_-]{0,63}";

/**
 * 显式给出的 boardId 不合法：结构化拒绝。
 *
 * 不退回自动选板，也不新建画板：调用方点名了一块板，答案只能是“这个 id 不合法”。
 */
function invalidBoardIdReply(boardId) {
  return reply(`boardId ${JSON.stringify(boardId)} 不合法，只允许 ${BOARD_ID_RULE}。请先用 board_list 查询 id，勿传画板标题。`, {
    ok: false,
    code: "INVALID_BOARD_ID",
    reason: "invalid-board",
    boardId,
  });
}

/**
 * 取出调用显式给出的 boardId。
 *
 * 只有 `undefined` / `null` 算没给。其它任何值都是显式指定：不是字符串、空白或者
 * 不符合 id 规则都返回 `{ failure }`。这里不再静默退回“自动选板”：显式写错 id
 * 的调用以前会落到另一块板（board_draw_mermaid 甚至会新建一块板），
 * 并把问题掩盖成“场景不存在”。
 */
function explicitBoardId(raw) {
  if (raw === undefined || raw === null) return { omitted: true };
  // Numeric-looking file IDs are strings too; "123" is a legal id, the number 123 is not.
  const id = typeof raw === "string" ? raw.trim() : "";
  return id && isSafeBoardId(id) ? { id } : { failure: invalidBoardIdReply(raw) };
}

/**
 * 这次调用作用于哪张画板：`{ id }`，或 `{ failure }`（做好的回执，调用方直接返回）。
 *
 * 没给 boardId 时只有一张画板才可以代选。没有画板或多张画板都不再抛异常：抛出去
 * 模型看到的是“工具没有输出”，而这里给的是可执行的下一步。文案与 1.5.2 的异常
 * 文案逐字相同。
 */
async function resolveBoardId(sdk, args) {
  const explicit = explicitBoardId(args?.boardId);
  if (explicit.failure) return { failure: explicit.failure };
  if (!explicit.omitted) return { id: explicit.id };
  // Only ids are needed here, so the summary scan is enough: the full list would
  // read and parse every board file, embedded images included.
  const boards = await listBoardSummaries(sdk);
  if (boards.length === 1) return { id: boards[0].id };
  if (!boards.length) {
    return {
      failure: reply("当前没有画板，请先 board_create。", { ok: false, code: "NO_BOARDS", reason: "no-boards" }),
    };
  }
  return {
    failure: reply("存在多张画板，请先 board_list 并明确指定 boardId。", {
      ok: false,
      code: "BOARD_ID_REQUIRED",
      reason: "board-id-required",
      boards: boards.map(({ id, title }) => ({ id, title })),
    }),
  };
}

/* ------------------------------------------------------------------ *
 * Preview cards and the 1.4.1 task queue
 *
 * 卡的路由、自身 `pc` 与初始绑定都在 lib/previewCard.js：1.4.6 起每张卡带自己的
 * `pc`，1.4.7 起先写初始 auto 绑定（lib/previewBindings.js），1.5.1 的改动定位
 * 记录也按它存（lib/previewFocus.js）。这里只用它的结果拼回执。
 * ------------------------------------------------------------------ */

/** 预览卡初始绑定失败时的诚实告警行；成功或无画板时为空串。 */
function previewBindingWarningLine(warning) {
  if (!warning) return "";
  return `\n⚠ 预览卡初始绑定未写入后端（${warning}）；卡片仍按原路由打开，任务不受影响。`;
}

/** 卡片因绑定冲突被拒时的提醒：任务还在，重新调用才能拿到新卡。 */
function cardConflictLine(warning, retryTool) {
  return `\n⚠ 预览卡未附上（${warning}）：这个卡片标识在后端已经指向别的记录，交给你会打开别的画板。重新调用 ${retryTool} 会换一个新标识。`;
}

/** `ui:activeBoard` is written as `{ boardId, at }`; tolerate a bare id or a wrapper. */
function boardIdFromStored(raw) {
  if (typeof raw === "string") return raw.trim() || null;
  if (!raw || typeof raw !== "object") return null;
  const direct = raw.boardId ?? raw.value?.boardId;
  return typeof direct === "string" && direct.trim() ? direct.trim() : null;
}

async function resolveActiveBoardId(sdk) {
  try {
    const raw = await sdk.storage.global.get(ACTIVE_BOARD_KEY);
    const id = boardIdFromStored(raw);
    if (isSafeBoardId(id)) return id;
  } catch (err) {
    console.warn("[excalidraw] could not read the active board:", err?.message || err);
  }
  return DEFAULT_BOARD_ID;
}

/**
 * 冷启动没有页面可执行时的首句，render 与 Mermaid 共用。
 * 预览卡的路由带画板 id，卡片加载后会自行领取任务，所以这里不再让用户去“打开那张卡”。
 */
const NO_PAGE_PENDING_TEXT = "任务已创建，正在等待预览卡加载。加载完成后将自动执行，无需重复提交。";

const STATUS_TEXT = {
  pending: "等待页面领取",
  running: "页面已领取，等待回执。若页面关闭或失联，租约到期后可重新领取",
  committing: "正在写回",
  completed: "已完成",
  failed: "失败",
  expired: "已过期",
};

function clampWaitMs(value) {
  const n = Number(value);
  if (value === undefined || value === null || !Number.isFinite(n)) return 1500;
  return Math.min(10000, Math.max(0, Math.floor(n)));
}

/**
 * Turn a finished (or still waiting) mermaid task into the tool reply.
 *
 * The success text is the one 1.4.0 produced, word for word: callers (and the
 * model's habits) already match on `已用 Mermaid 把图写进…：N 个图元，rev X（…）。`
 * `taskId` is added to `details` only.
 */
async function replyMermaidOutcome({ sdk, outcome, boardId, created, mode, taskId }) {
  const title = created?.title ?? null;
  if (outcome.status === "completed") {
    const count = outcome.result?.count ?? 0;
    const rev = outcome.rev ?? null;
    const where = created ? `新画板「${created.title}」` : `已有画板「${boardId}」`;
    const how = created ? "内容是新画的" : mode === "replace" ? "已清空原有内容" : "接在已有内容下方";
    const hasImages = outcome.result?.fallback === "image";
    const line = `已用 Mermaid 把图写进${where}：${count} 个图元` + (rev === null ? "" : `，rev ${rev}`) + `（${how}）。` +
      (hasImages
        ? `\n注意：结果里有图片，图片是嵌入的图像资源，不能在白板上像原生图形那样直接编辑，只能移动、缩放或替换。`
        : "");
    return reply(line, {
      ok: true,
      boardId,
      title,
      createdNewBoard: Boolean(created),
      count,
      rev,
      mode,
      taskId,
      ...(hasImages ? { fallback: "image" } : {}),
      // Stated so the model does not assume the ids are its own.
      note: "图元 id 由 Mermaid 生成，不是 board_write 里的 id。",
    });
  }
  if (outcome.status === "failed") {
    // A dirty editor is an explicit refusal, not something to retry blindly: the
    // page must save and read back first, and a new call fixes its own baseRev.
    const dirty = outcome.reason === "unsaved-edits";
    // A board created for this diagram is kept on failure: 1.4.0 deleted it, but
    // deleting a board is the user's call, not a cleanup side effect of a retry.
    return reply(
      `Mermaid 画图未完成：${outcome.error ?? "未知原因"}` +
        (dirty
          ? `\n（画板有未保存的改动：先保存并回读最新内容，再重新调用 board_draw_mermaid；失败的任务不会自动重放，新调用会按当时的 rev 固定新的 baseRev。）`
          : "") +
        (created
          ? `\n（新画板「${created.title}」已保留，没有自动删除；可以重试，或确认不需要后手动 board_delete。）`
          : ""),
      {
        ok: false,
        reason: outcome.reason ?? "failed",
        boardId,
        title,
        createdNewBoard: Boolean(created),
        taskId,
        ...(dirty ? { retry: "save-and-read-back-first" } : {}),
      },
    );
  }
  if (outcome.status === "expired" || outcome.status === "unknown") {
    return reply(
      `Mermaid 任务已过期或已不存在（taskId ${taskId}）。重新调用 board_draw_mermaid 即可。` +
        (created ? `\n（新画板「${created.title}」已保留。）` : ""),
      { ok: false, reason: "expired", boardId, title, createdNewBoard: Boolean(created), taskId },
    );
  }
  const where = created ? `新画板「${created.title}」` : `画板「${boardId}」`;
  if (outcome.status === "pending") {
    const { card, warning } = await previewCard(sdk, boardId);
    if (!card) {
      return reply(
        `Mermaid 转换已排队（taskId ${taskId}，${where}），但没有附上预览卡。\n` +
          `稍后用 board_task_status 查：{ taskId: "${taskId}" }。` +
          cardConflictLine(warning, "board_draw_mermaid"),
        {
          ok: false,
          pending: true,
          reason: "card-conflict",
          status: outcome.status,
          taskId,
          boardId,
          title,
          createdNewBoard: Boolean(created),
          previewBindingWarning: warning,
        },
      );
    }
    return reply(
      `${NO_PAGE_PENDING_TEXT}\n` +
        `Mermaid 转换已排队（taskId ${taskId}，${where}）。\n` +
        `稍后用 board_task_status 查：{ taskId: "${taskId}" }；把宿主给的卡片实例 ID 作为 cardInstanceId 传入，可把结果显示在那张卡上。` +
        previewBindingWarningLine(warning),
      {
        ok: false,
        pending: true,
        reason: "no-page",
        status: outcome.status,
        taskId,
        boardId,
        title,
        createdNewBoard: Boolean(created),
        card,
        ...(warning ? { previewBindingWarning: warning } : {}),
      },
    );
  }
  return reply(
    `Mermaid 转换已由页面领取（taskId ${taskId}，${where}），但还没等到完成（当前：${STATUS_TEXT[outcome.status] ?? outcome.status}）。\n` +
      `稍后用 board_task_status 查：{ taskId: "${taskId}" }。`,
    {
      ok: false,
      pending: true,
      reason: "running",
      status: outcome.status,
      taskId,
      boardId,
      title,
      createdNewBoard: Boolean(created),
    },
  );
}

/** Same for `board_render`; the success text is again the 1.4.0 wording. */
async function replyRenderOutcome({ sdk, outcome, boardId, taskId }) {
  if (outcome.status === "completed") {
    const r = outcome.result ?? {};
    const renderedBoard = outcome.boardId ?? boardId;
    return reply(
      `已渲染「${renderedBoard}」：${r.file}` +
        (r.bytes ? `（${Math.round(r.bytes / 1024)} KB）` : "") +
        (r.source === "disk" ? "\n（取自保存的文件，可能不含尚未保存的改动）" : "") +
        `\n用读文件的工具打开这个路径，就能看到图。`,
      {
        ok: true,
        boardId: renderedBoard,
        file: r.file,
        bytes: r.bytes ?? null,
        width: r.width ?? null,
        height: r.height ?? null,
        source: r.source ?? null,
        taskId,
      },
    );
  }
  if (outcome.status === "failed") {
    return reply(`渲染未完成：${outcome.error ?? "未知原因"}`, {
      ok: false,
      reason: outcome.reason ?? "failed",
      boardId,
      taskId,
    });
  }
  if (outcome.status === "expired" || outcome.status === "unknown") {
    return reply(`渲染任务已过期或已不存在（taskId ${taskId}）。重新调用 board_render 即可。`, {
      ok: false,
      reason: "expired",
      boardId,
      taskId,
    });
  }
  if (outcome.status === "pending") {
    const { card, warning } = await previewCard(sdk, boardId);
    if (!card) {
      return reply(
        `渲染已排队（taskId ${taskId}，画板「${boardId}」），但没有附上预览卡。\n` +
          `稍后用 board_task_status 查：{ taskId: "${taskId}" }。` +
          cardConflictLine(warning, "board_render"),
        { ok: false, pending: true, reason: "card-conflict", status: outcome.status, taskId, boardId, previewBindingWarning: warning },
      );
    }
    return reply(
      `${NO_PAGE_PENDING_TEXT}\n` +
        `渲染已排队（taskId ${taskId}，画板「${boardId}」）。\n` +
        `稍后用 board_task_status 查结果：{ taskId: "${taskId}" }；把宿主给的卡片实例 ID 作为 cardInstanceId 传入，可以把结果显示在那张卡上。` +
        previewBindingWarningLine(warning),
      {
        ok: false,
        pending: true,
        reason: "no-page",
        status: outcome.status,
        taskId,
        boardId,
        card,
        ...(warning ? { previewBindingWarning: warning } : {}),
      },
    );
  }
  return reply(
    `渲染已由页面领取（taskId ${taskId}，画板「${boardId}」），但还没等到完成（当前：${STATUS_TEXT[outcome.status] ?? outcome.status}）。\n` +
      `稍后用 board_task_status 查：{ taskId: "${taskId}" }。`,
    { ok: false, pending: true, reason: "running", status: outcome.status, taskId, boardId },
  );
}

// The schema carries real JSON Schema types.
//
// It used to map every field to `{ type: "string" }` while the descriptions asked
// for numbers, booleans and arrays, so a model that obeyed the schema sent
// `"x": "100"` — and `expandElement` only accepted `typeof === "number"`, which
// dropped the coordinate silently and wrote a shape with none at all. Numeric
// fields accept the string form too, because some call channels hand the model
// loop's JSON over as text.
const NUM = ["number", "string"];
const STR = "string";
const COMPACT_SCHEMA = {
  id: { type: STR, description: "string，必填且唯一。修改已有元素时沿用原 id，这样笔迹和图层才会保持不变。" },
  t: { type: STR, description: "string，必填。type：rectangle | ellipse | diamond | stickynote | arrow | line | text。stickynote 是 Excalidraw 原生便签（实底卡片，靠 label 写内容）。" },
  x: { type: NUM, description: "number，左上角坐标，用 .5 结尾像素对齐。新建形状、便签与独立 text 必填；仅同时指定 from 和 to 时可省略箭头或线的坐标。" },
  y: { type: NUM, description: "number，同 x。" },
  w: { type: NUM, description: "number，宽度。新建形状与便签必填；新建独立 text 省略时按最长行估算，给出正宽度时按定宽折行。箭头与线可以省略宽度。" },
  h: { type: NUM, description: "number，高度，同 w。便签最小 75×75。" },
  s: { type: STR, description: "string，可选。描边色。" },
  bg: { type: STR, description: "string，可选。填充色。便签不接受 transparent（会自动换成默认实底）。" },
  text: { type: STR, description: "string，仅 text 元素必填。" },
  fs: { type: NUM, description: "number，可选。字号，默认 20。" },
  ff: { type: NUM, description: "number，可选。仅 text 元素：字体族 id。回写时沿用 board_get 给的值，不要自己造。" },
  label: { type: STR, description: "string，可选。写在形状/箭头/线/便签里的文字：会生成真绑定文字，双击可改字，拖动图形时跟着走。独立 text 元素用 text，不要用 label。已绑定标签要清掉用 board_patch 的 update 传 label:null（图元保留、绑定文字移除）；board_write 里是不写 label 才去掉。" },
  labelElementId: { type: STR, description: "string，可选。board_get 带回的标签文字元素 id；原样回写即可，不要自己造。" },
  lc: { type: STR, description: "string，可选。仅带 label 时：label 文字色，默认 #334155。便签上写 lc 会同时改便签墨色。" },
  lfs: { type: NUM, description: "number，可选。仅带 label 时：label 字号。形状内默认 20（新建时没写 lfs 则沿用 fs）；箭头/线上默认 16；便签上表示用户选的字号上限（自动适配只往下缩，1-512）。" },
  lff: { type: NUM, description: "number，可选。仅带 label 时：label 的字体族 id。回写时沿用 board_get 给的值。" },
  pts: { type: ["array", "string"], description: "array，仅 arrow/line。形如 [[0,0],[dx,dy]]，首点需在 [0,0] 一个像素内（偏移会被自动归一到原点）。多段折线就写多个点；写了 from/to 且写 pts 时，pts 是多段路线的形状（两端绑定仍由 from/to 决定）。不想保留旧绑定、改成自由折线时，只写 pts 不写 from/to。" },
  from: { type: STR, description: "string，可选。起点绑定的元素 id。同时给出 from 和 to 时可省略坐标和 pts。新建单端箭头或线时必须提供 x、y 和至少两个点的 pts。" },
  to: { type: STR, description: "string，可选。终点绑定的元素 id。" },
  dash: { type: STR, description: 'string，可选。"dashed" 表示返回/异步/回环。' },
  head: { type: STR, description: 'string，可选。终点箭头头部：none 表示不带箭头（仍是可绑定的 arrow，或固定线段 line）；默认 arrow。基数标记（ER 图）：cardinality_one / cardinality_many / cardinality_one_or_many / cardinality_exactly_one / cardinality_zero_or_one / cardinality_zero_or_many（旧名 crowfoot_one / crowfoot_many / crowfoot_one_or_many 自动改写）。其它可选：bar、circle、circle_outline、triangle、triangle_outline、diamond、diamond_outline。' },
  startHead: { type: STR, description: "string，可选。起点箭头头部，取值同 head；基数箭头常用起点 cardinality_one、终点 cardinality_many。" },
  lp: { type: NUM, description: "number，可选。仅带 label 的 arrow/line：文字在整条路径上的位置，按弧长归一化，0 是起点、0.5 是中间、1 是终点。不写就停在中间。" },
  bh: { type: NUM, description: "number，可选。仅 stickynote：便签的基准高度 baseHeight（内容变多时高度会在它之上增长）。新建时默认等于 h；回写时沿用 board_get 给的值。" },
  op: { type: NUM, description: "number，可选。透明度 0-100。" },
  clean: { type: ["boolean", "string"], description: "boolean，可选。true 表示直线（roughness 0）；clean:false 不复位，仍保持现有笔画风格（不写也一样）。" },
};

/**
 * Post the board into the conversation as an in-flow preview card.
 *
 * `session:send-custom` is the door; `contributes.messageRenderers` maps the
 * customType onto our own routed card. Two deliberate choices:
 *
 *   - `triggerTurn: false`. The preview is something the user reads, not an
 *     instruction to the model. The capability doc says an idle session with an
 *     explicit false never consults `app/session.start-turn`, so this does not
 *     need a new grant and cannot spend the user's quota.
 *   - `display: true`, so the host projects it into an ordinary plugin_card
 *     instead of burying it in the raw protocol stream.
 *
 * The host does not forward the payload into the card iframe: the card reads the
 * same backend route on its own, which is why the preview needs no extra state.
 */
export function registerBoardShare(sdk) {
  return [
    {
      name: "board_share",
      description:
        "把当前白板投影成聊天里的一张只读预览卡，让用户在不离开对话的情况下看到你画的图。" +
        "画完之后调用，用户想看图时才用。卡片路由带着画板 id，打开后会自动加载这张画板，不需要在卡片里手动选择（只有解析不到时才退回选择列表）。",
      parameters: {
        type: "object",
        properties: {
          boardId: { type: "string", description: "场景 id；仅有一张画板时可省略，多张时必须指定。" },
          note: { type: "string", description: "可选，卡片上显示的一句话说明。" },
        },
        additionalProperties: false,
      },
      async execute(input) {
        const target = await resolveBoardId(sdk, input);
        if (target.failure) return target.failure;
        const id = target.id;
        const board = await readBoard(sdk, id);
        if (!board) {
          return reply(`场景 ${id} 还不存在，先 board_create 创建画板再分享。`, { ok: false });
        }
        const s = sceneStats(board.scene.elements);
        if (!s.count) {
          return reply(`场景 ${id} 是空的，画完再分享吧。`, { ok: false });
        }

        const note = typeof input.note === "string" ? input.note.trim() : "";

        /**
         * Hand back a card, rather than writing into the conversation.
         *
         * An in-chat stream card is declared **in the tool's own return value**:
         * `details.card`. Three independent sources agree, and the host's own
         * implementation registry states it outright:
         *
         *   "hana/chat.stream.card ... 契约=工具返回值 details.card，不经本 registry"
         *
         * and APPS.md: "聊天流卡走工具调用字面量 details.card：运行时透传".
         *
         * The host then builds a `plugin_card` from it, validating that
         * `pluginId` matches the calling tool's owner — which is us, so it holds.
         * It stamps `sourceStatus`/`cardInstanceId` itself; an author value for
         * those is ignored, so there is nothing to set here.
         *
         * This replaced a `session:send-custom` call, which was the wrong door:
         * that verb exists to put content *into a conversation* (and, mid-stream,
         * to feed it to the model next turn). Showing a picture needs neither, and
         * asking for `app/session.start-turn` to satisfy it would have made
         * "share" mean "make the model talk about what it just shared".
         */
        const { card, warning } = await previewCard(sdk, id);

        // 1.4.1: a share also issues its own independent, already-completed task
        // (`type: "share"`). It exists so the card can be paired to *this* share
        // — `board_task_status` binds the task to the host-returned card instance
        // id, and `/tasks/claim` answers that card with a `binding` naming this
        // board. A second share never re-points an earlier card at the newest
        // board: there is no "last share wins" fallback here.
        const shared = getTaskQueue(sdk).create({ type: "share", boardId: id, baseRev: board.rev });
        const taskId = shared.ok ? shared.task.taskId : null;

        await recordProbe(sdk, {
          outcome: card ? "card-returned" : "card-conflict",
          boardId: id,
          rev: board.rev,
          count: s.count,
          ...(card ? { cardRoute: card.route } : {}),
        });
        // 1.4.6 以前还顺带写 `ui:sharedBoard` 作旧客户端兼容；当前 bundle 已没有读者，
        // 且它可能在 host 存储上挂起，阻塞 board_share 返回，1.4.7 起不再写这个键。

        // 409 时卡不能交出去：它带着的 pc 在后端已指向别的记录，所以不作分享成功回报。
        if (!card) {
          return reply(
            `画板「${board.title}」的预览卡没有附上。（rev ${board.rev}，${s.count} 个图元）` +
              cardConflictLine(warning, "board_share"),
            { ok: false, reason: "card-conflict", boardId: id, rev: board.rev, taskId, previewBindingWarning: warning },
          );
        }
        return reply(
          `已分享画板「${board.title}」，预览卡将自动加载该画板。（rev ${board.rev}，${s.count} 个图元）` +
            previewBindingWarningLine(warning),
          {
            ok: true,
            via: "details.card",
            boardId: id,
            rev: board.rev,
            taskId,
            card,
            ...(warning ? { previewBindingWarning: warning } : {}),
            ...(note ? { note } : {}),
          },
        );
      },
    },
  ];
}

export function registerBoardTools(sdk) {
  return [
    ...registerBoardShare(sdk),
    ...registerMermaidTool(sdk),
    ...registerTaskTools(sdk),
    ...registerBoardDataTools(sdk),
  ].map(wrapBoardTool);
}
/**
 * Mermaid → Excalidraw elements, as a single tool.
 *
 * This exists because hand-writing element coordinates is the least reliable
 * thing the model does. A flowchart expressed in Mermaid is one short block of
 * text with its own grammar, and Mermaid then produces the geometry — correct
 * spacing, correct edge routing, arrows bound to their shapes, labels bound to
 * both. The alternative, which the other tools still support, is the model
 * computing every x/y and every arrow endpoint itself.
 *
 * The conversion runs in the open card page, not here: the tool only queues a task
 * through boardTasks.js and the page that claims it does the layout; validation and
 * title suggestions come from lib/mermaidSource.js.
 */
function registerMermaidTool(sdk) {
  return [
    {
      name: "board_draw_mermaid",
      description:
        "用 Mermaid 画图。**画流程图、时序图、类图、状态图、ER 图、甘特图等时优先用它**，" +
        "不要手算坐标——Mermaid 会自己排好版，箭头和文字也自动绑定在图形上。" +
        "把图写成 Mermaid 文本即可，例如：flowchart TD 里 A[开始] --> B{对吗}。\n" +
        "**默认会新建一个画板文件**（名字取自 title，没给就按图的内容推一个），**不会动用户已有的任何文件**。" +
        "只有当用户**明确点名**要改哪个画板时（“改一下 xx”、“加到 xx 里”），才传 boardId 写进那个已有画板。" +
        "注意：转换需要浏览器排版，得由开着的页面完成：工具会把它排成一个任务（有 taskId），约 1.2 秒内有页面领走就等到写出；" +
        "没人领会返回一张白板预览卡（details.card），卡片加载后自动排版并写入，无需重复提交；之后用 board_task_status 查 taskId。" +
        "画完可以用 board_get 看结果（id 由 Mermaid 生成，也可继续用 board_write 手动改）。",
      parameters: {
        type: "object",
        properties: {
          mermaid: {
            type: "string",
            description:
              "Mermaid 图定义。第一行必须是图的类型，如 `flowchart TD` 或 `sequenceDiagram`。" +
              "换行用 \\n。",
          },
          title: {
            type: "string",
            description:
              "新建画板的名字，也是文件名（如“用户注册流程”）。**强烈建议给**：你比语法更清楚这张图在讲什么。" +
              "只在新建时生效。",
          },
          boardId: {
            type: "string",
            description:
              "**只在用户明确要求修改某个已有画板时才传**。省略 = 新建一个文件。" +
              "不确定时不要传——写错文件比多一个文件麻烦得多。",
          },
          mode: {
            type: "string",
            enum: ["append", "replace"],
            description:
              "只在传了 boardId 时才有意义：append（默认）接在已有内容下方；replace 清空后只留这张图。" +
              "新建画板时忽略。",
          },
        },
        required: ["mermaid"],
        additionalProperties: false,
      },
      async execute(input) {
        const checked = validateMermaid(coerce(input.mermaid));
        if (!checked.ok) return reply(checked.error, { ok: false, reason: "invalid-mermaid" });

        // 省略 boardId = 新建画板；显式给出时不走 coerce：`"123"` 这样的纯数字 id
        // 一旦被当成数字就成了“没给”，点名要写的板会变成一块新建的板。
        const explicit = explicitBoardId(input.boardId);
        if (explicit.failure) return explicit.failure;
        const mode = coerce(input.mode) === "replace" ? "replace" : "append";

        // Where the diagram goes is the whole point of this shape.
        //
        // Defaulting to `main` meant an agent's diagram landed in whatever the user
        // was working on, and with `mode: replace` it deleted that work (observed,
        // on the first live run — it replaced 36 elements). Drawing a new picture
        // and editing an existing one are different requests, so the tool now does
        // the safe one unless the user named a file.
        let boardId = explicit.omitted ? null : explicit.id;
        let created = null;
        if (!boardId) {
          const title = typeof input.title === "string" ? input.title.trim() : "";
          const result = await createBoard(sdk, { title: title || suggestTitle(checked.source) });
          if (!result.created) {
            return reply(
              `新建画板失败（${result.board?.id ?? "未知原因"}）。换一个 title 再试。`,
              { ok: false, reason: "create-failed" },
            );
          }
          boardId = result.board.id;
          created = result.board;
        }

        // 1.4.1: 排版由页面完成，但请求不再写公共 `ui:mermaidRequest` 槽——它在后端
        // 建一个任务，任何开着的页面都可以领。指定已有画板时，baseRev 在提交这一刻
        // 定下且绝不为 null；页面必须按这个 rev 排版，后端写回前再核一次。
        const board = created ?? (await readBoard(sdk, boardId));
        if (!board) {
          return reply(`场景 ${boardId} 还不存在，先 board_create 创建画板再画。`, {
            ok: false,
            reason: "missing",
            boardId,
          });
        }
        const baseRev = board.rev;
        if (!Number.isSafeInteger(baseRev) || baseRev < 0) {
          return reply(`画板 ${boardId} 的 rev 无效（${JSON.stringify(baseRev)}），没有创建任务。`, {
            ok: false,
            reason: "invalid-rev",
            boardId,
          });
        }
        // A brand-new board is empty, so "replace" is the honest description of
        // what happens; for an existing one the caller's choice stands.
        const effectiveMode = created ? "replace" : mode;
        const queue = getTaskQueue(sdk);
        const issued = queue.create({
          type: "mermaid",
          boardId,
          baseRev,
          mermaid: checked.source,
          mode: effectiveMode,
          // The page writes the scene; this is the agent that asked for it, so
          // the board's row can name its author instead of a generic "AI".
          updatedByName: await resolveAgentName(sdk, input.context),
        });
        if (!issued.ok) {
          return reply(
            `Mermaid 画图未完成：任务没能创建（${issued.error}）。` +
              (created ? `\n（新画板「${created.title}」已保留，没有自动删除。）` : ""),
            {
              ok: false,
              reason: issued.error,
              boardId,
              title: created?.title ?? null,
              createdNewBoard: Boolean(created),
            },
          );
        }
        const taskId = issued.task.taskId;
        await wakeTask(sdk, taskId);
        const outcome = await queue.wait(taskId);
        return replyMermaidOutcome({
          sdk,
          outcome,
          boardId,
          created,
          mode: effectiveMode,
          taskId,
        });
      },
    },
  ];
}

function statusReply(task, { boundCard = null } = {}) {
  if (!task || task.found === false) {
    return reply(`找不到任务 ${task?.taskId ?? ""}：可能已过期，或后端重启过（任务只在内存里，不会重放）。`, {
      ok: false,
      reason: "unknown-task",
      taskId: task?.taskId ?? null,
    });
  }
  const status = task.status;
  const lines = [`任务 ${task.taskId}（${task.type}，画板「${task.boardId}」）：${STATUS_TEXT[status] ?? status}。`];
  if (task.type === "render" && status === "completed" && task.result) {
    const r = task.result;
    lines.push(
      `文件：${r.file}` +
        (r.bytes ? `（${Math.round(r.bytes / 1024)} KB）` : "") +
        (r.source === "disk" ? "（取自保存的文件，可能不含尚未保存的改动）" : ""),
    );
  }
  if (task.type === "mermaid" && status === "completed" && task.result) {
    lines.push(
      `写入 ${task.result.count} 个图元，rev ${task.rev}（${task.result.mode === "replace" ? "已清空原有内容" : "接在已有内容下方"}）。` +
        (task.result.fallback === "image"
          ? `\n注意：结果里有图片，图片是嵌入的图像资源，不能在白板上像原生图形那样直接编辑，只能移动、缩放或替换。`
          : ""),
    );
  }
  if (task.type === "share" && status === "completed") {
    lines.push(`分享的是画板「${task.boardId}」。`);
  }
  if (status === "failed") {
    lines.push(
      `原因：${task.error ?? task.reason ?? "未知"}` +
        (task.currentRev !== null && task.currentRev !== undefined ? `（画板当前 rev ${task.currentRev}）` : ""),
    );
  }
  if (status === "pending" || status === "running" || status === "committing") {
    lines.push("还没有结果：稍后再查 board_task_status，或等开着的页面把任务领走。");
  }
  if (boundCard) lines.push(`已绑定到卡片 ${boundCard}，这张卡会显示任务状态。`);
  else if (task.boundCardInstanceId) lines.push(`已绑定卡片 ${task.boundCardInstanceId}。`);
  return reply(lines.join("\n"), {
    ok: status === "completed",
    found: true,
    taskId: task.taskId,
    type: task.type,
    status,
    boardId: task.boardId,
    baseRev: task.baseRev,
    rev: task.rev ?? null,
    pending: status === "pending" || status === "running" || status === "committing",
    error: task.error ?? null,
    reason: task.reason ?? null,
    currentRev: task.currentRev ?? null,
    cardInstanceId: task.boundCardInstanceId ?? null,
    ...(task.type === "render" && task.result
      ? {
          file: task.result.file,
          bytes: task.result.bytes ?? null,
          width: task.result.width ?? null,
          height: task.result.height ?? null,
          source: task.result.source ?? null,
        }
      : {}),
    ...(task.type === "mermaid" && task.result
      ? {
          count: task.result.count,
          mode: task.result.mode,
          ...(task.result.fallback === "image" ? { fallback: "image" } : {}),
        }
      : {}),
  });
}

/**
 * `board_task_status`: check one task, wait a little, optionally pair it to a card.
 *
 * The card instance id comes from the host (it stamps it when the card renders),
 * so it is only ever passed explicitly. Binding is one-time in both directions and
 * wakes the pages through `ui:taskWake` so the paired card can pick its binding up.
 */
function registerTaskTools(sdk) {
  return [
    {
      name: "board_task_status",
      description:
        "查一个白板任务的状态，可限时等结果。taskId 来自 board_render / board_draw_mermaid / board_share。\n" +
        "任务只在后端内存里：过期或后端重启后就查不到，也不会重放旧请求。\n" +
        "可选 waitMs（0–10000，默认 1500）等任务完成。可选 cardInstanceId（宿主给那张卡的实例 ID）：" +
        "明确传入时把任务绑定到那张卡上展示；一张任务只配一张卡，一次性、不能改绑，也不能把一张卡绑到两个任务上。\n" +
        "绑定只作用展示，不是授权；执行后台任务的页面不需要配对。",
      parameters: {
        type: "object",
        properties: {
          taskId: { type: "string", description: "任务 id（形如 t_...），来自 board_render / board_draw_mermaid / board_share。" },
          waitMs: { type: ["number", "string"], description: "可选，最多等多少毫秒（0–10000，默认 1500）。" },
          cardInstanceId: {
            type: "string",
            description: "可选，宿主返回的卡片实例 ID；明确传入时把任务绑定到这张卡上展示（一次性，不可改绑或串用）。",
          },
        },
        required: ["taskId"],
        additionalProperties: false,
      },
      async execute(input) {
        const rawTaskId = coerce(input.taskId);
        if (typeof rawTaskId !== "string" || !rawTaskId.trim()) {
          return reply("taskId 必填。", { ok: false, reason: "missing-taskId" });
        }
        const taskId = rawTaskId.trim();
        const queue = getTaskQueue(sdk);
        let boundCard = null;
        const rawCard = input.cardInstanceId;
        if (rawCard !== undefined && rawCard !== null && String(rawCard).trim() !== "") {
          const cardId = normalizeCardInstanceId(String(rawCard));
          if (!cardId) {
            return reply("cardInstanceId 不合法，只允许 [A-Za-z0-9_-]{1,128}。", {
              ok: false,
              reason: "invalid-card",
              taskId,
            });
          }
          const bound = queue.bind(taskId, cardId);
          if (!bound.ok) {
            if (bound.error === "unknown-task") {
              return reply(`找不到任务 ${taskId}：可能已过期，或后端重启过（任务只在内存里，不会重放）。`, {
                ok: false,
                reason: "unknown-task",
                taskId,
              });
            }
            if (bound.error === "expired") {
              return reply(`任务 ${taskId} 已过期，不能再绑定卡片。`, { ok: false, reason: "expired", taskId });
            }
            if (bound.error === "already-bound") {
              return reply(
                `任务 ${taskId} 已绑定到另一张卡片（${bound.boundTo}）。一张任务只能配一张卡，不能改绑或串用。`,
                { ok: false, reason: "already-bound", taskId, cardInstanceId: bound.boundTo },
              );
            }
            if (bound.error === "card-busy") {
              return reply(
                `这张卡片已经绑定了别的任务（${bound.taskId}）。一张卡只能配一个任务，不能串用。`,
                { ok: false, reason: "card-busy", taskId, boundTaskId: bound.taskId },
              );
            }
            return reply(`绑定失败：${bound.error}`, { ok: false, reason: bound.error, taskId });
          }
          boundCard = cardId;
          // Binding is a wake-up: a mounted card listening on ui:taskWake calls
          // /tasks/claim and receives its binding back.
          await wakeTask(sdk, taskId);
        }
        const waitMs = clampWaitMs(coerce(input.waitMs));
        let task = queue.get(taskId);
        if (!task) {
          return reply(`找不到任务 ${taskId}：可能已过期，或后端重启过（任务只在内存里，不会重放）。`, {
            ok: false,
            reason: "unknown-task",
            taskId,
          });
        }
        if (waitMs > 0 && !["completed", "failed", "expired"].includes(task.status)) {
          task = await queue.wait(taskId, { budgetMs: waitMs });
        }
        return statusReply(task, { boundCard });
      },
    },
  ];
}

function registerBoardDataTools(sdk) {
  return [
    {
      name: "board_list",
      description: "列出白板里所有已保存的场景，带标题，方便把用户说的画板名对到 id。只读，不返回图元内容。",
      parameters: { type: "object", properties: {}, additionalProperties: false },
      async execute() {
        // Summaries, not full boards. The old path read and parsed every board
        // file — embedded images included — and then ran `sceneStats` twice per
        // board, each of which serialised the whole compact scene again.
        const boards = await listBoardSummaries(sdk);
        const warning = boardListWarning(sdk, boards);
        const lines = boards.map(
          (b) =>
            `${b.id}  「${b.title}」${b.unavailable ? "（暂不可用）" : ""}  rev ${b.rev}  ${b.count} 个图元  ${JSON.stringify(b.types)}  ${b.updatedBy}  ${new Date(b.updatedAt).toLocaleString("zh-CN")}`,
        );
        return reply(
          [warning, ...lines].filter(Boolean).join("\n") || "还没有画板。请先用 board_create 新建，或用 board_draw_mermaid 直接生成图表。",
          {
            ...(warning ? { warning } : {}),
            boards: boards.map((b) => ({
              ...(b.unavailable ? { unavailable: true } : {}),
              id: b.id,
              title: b.title,
              rev: b.rev,
              count: b.count,
              types: b.types,
            })),
          },
        );
      },
    },

    {
      name: "board_check",
      description:
        "检查一个画板的结构是否真的对：箭头是否两端都吸在图形上、标签是否真的绑在框里、绑定有没有指向不存在的元素。" +
        "**纯静态检查，不需要打开白板卡片**，也不花钱渲染。\n" +
        "board_write 会自带一次检查；这里是你想单独细看、或别人改过之后复查时用。\n" +
        "它只能判断“结构对不对”，判断不了“好不好看”（挤不挤、文字有没有被裁）—— 后者用 board_render 出图来看。",
      parameters: {
        type: "object",
        properties: {
          boardId: { type: "string", description: "要检查的画板 id；仅有一张画板时可省略。" },
        },
        additionalProperties: false,
      },
      async execute(input) {
        const target = await resolveBoardId(sdk, input);
        if (target.failure) return target.failure;
        const id = target.id;
        const board = await readBoard(sdk, id);
        if (!board) return reply(`场景 ${id} 不存在。`, { ok: false, boardId: id });

        const result = checkScene(board.scene.elements);
        const s = sceneStats(board.scene.elements);
        const head =
          `「${board.title}」（${id}） ${s.count} 个图元 ${JSON.stringify(s.types)}：` +
          (result.ok
            ? result.warnings
              ? `${result.warnings} 处可疑（结构没错）`
              : "结构完好"
            : `${result.errors} 处结构错误` + (result.warnings ? `，${result.warnings} 处可疑` : ""));
        const lines = result.findings.map(
          (f, i) => `${i + 1}. [${f.level === "error" ? "错误" : "可疑"}] ${f.message}`,
        );
        return reply([head, ...lines].join("\n"), {
          ok: result.ok,
          boardId: id,
          title: board.title,
          errors: result.errors,
          warnings: result.warnings,
          // The ids come along so a follow-up `board_write` knows what to touch
          // without re-deriving them from the messages.
          issues: result.findings,
          stats: s,
        });
      },
    },

    {
      name: "board_render",
      description:
        "把画板渲染成一张 PNG 并返回文件路径，供你**真正看一眼自己的图**。\n" +
        "结构对不对用 board_check 就够了；挤不挤、文字有没有被裁、排版好不好看，只能看图。\n" +
        "拿到路径后用普通读文件的工具把那张 PNG 读进来就能看到。\n" +
        "**这一步必须由页面完成**（后端没有画布）：工具会把渲染排成一个任务（有 taskId），任何开着的页面都能领。\n" +
        "约 1.2 秒内有页面领走就等到结果；没人领会返回一张白板预览卡（details.card），卡片加载后自动执行这次渲染，无需重复提交；之后用 board_task_status 查 taskId。\n" +
        "省略 boardId 就渲染白板上当前打开的那张（实时画布 live），找不到时用默认画板；指定了别的板则读保存的文件（disk），来源会在结果里告诉你。\n" +
        "一次往返比 board_get 贵得多，画完确认一次就好，不要每笔都跑。",
      parameters: {
        type: "object",
        properties: {
          boardId: {
            type: "string",
            description:
              "要渲染的画板。省略 = 白板上当前打开的那张（实时画布，最省事）。" +
              "要渲染别的板：直接传它的 id 即可，任何开着的页面都能领这个任务。",
          },
        },
        additionalProperties: false,
      },
      async execute(input) {
        // 显式 boardId 原样校验，不做 coerce：纯数字 id 不能因为变成数字就被当成没给。
        const explicit = explicitBoardId(input.boardId);
        if (explicit.failure) return explicit.failure;
        const wanted = explicit.omitted ? null : explicit.id;
        const queue = getTaskQueue(sdk);
        // No boardId → the board the canvas is showing (`ui:activeBoard`), else
        // the default board.
        const boardId = wanted ?? (await resolveActiveBoardId(sdk));
        if (!isSafeBoardId(boardId)) return invalidBoardIdReply(boardId);
        const board = await readBoard(sdk, boardId);
        if (!board) {
          return reply(`场景 ${boardId} 还不存在，先 board_create 创建画板再渲染。`, {
            ok: false,
            reason: "missing",
            boardId,
          });
        }
        // baseRev is fixed at submission and is never null: the task records the
        // revision it was asked about, for a named board as well as the active one.
        const issued = queue.create({ type: "render", boardId, baseRev: board.rev });
        if (!issued.ok) {
          return reply(`渲染任务没能创建（${issued.error}）。稍后再试。`, {
            ok: false,
            reason: issued.error,
            boardId,
          });
        }
        const taskId = issued.task.taskId;
        await wakeTask(sdk, taskId);
        const outcome = await queue.wait(taskId);
        return replyRenderOutcome({ sdk, outcome, boardId, taskId });
      },
    },

    {
      name: "board_create",
      description:
        "新建一个空白画板（新的文件）。返回新的 boardId，之后用它读写。" +
        "同一个话题拆成多张图时用它，而不是把不相干的内容塞进一张。",
      parameters: {
        type: "object",
        properties: {
          title: { type: "string", description: "画板名字，会显示在用户的文件列表里。" },
        },
        required: ["title"],
        additionalProperties: false,
      },
      async execute(input) {
        const title = typeof input.title === "string" ? input.title.trim() : "";
        if (!title) return reply("title 必填，它是用户在文件列表里看到的名字。", { ok: false });
        const result = await createBoard(sdk, { title });
        if (!result.created) return reply("这个 id 已经被占用了，换一个名字。", { ok: false });
        return reply(`已新建画板 ${result.board.id}（${result.board.title}）。`, {
          ok: true,
          boardId: result.board.id,
          title: result.board.title,
        });
      },
    },

    {
      name: "board_rename",
      description: "重命名一个已有画板。只改显示名，不影响图元内容。",
      parameters: {
        type: "object",
        properties: {
          boardId: { type: "string", description: "要改名的场景 id。" },
          title: { type: "string", description: "新名字。" },
        },
        required: ["boardId", "title"],
        additionalProperties: false,
      },
      async execute(input) {
        const target = await resolveBoardId(sdk, input);
        if (target.failure) return target.failure;
        const id = target.id;
        const title = typeof input.title === "string" ? input.title.trim() : "";
        if (!title) return reply("title 必填。", { ok: false });
        const result = await renameBoard(sdk, id, title);
        if (result.missing) return reply(`场景 ${id} 不存在。`, { ok: false });
        return reply(`已把 ${id} 改名为「${result.board.title}」。`, {
          ok: true,
          boardId: id,
          title: result.board.title,
        });
      },
    },

    {
      name: "board_delete",
      description:
        "删除一个白板场景。所有画板均可删除。删除前先用 board_list 确认它确实是多余的，" +
        "删掉的内容无法恢复。",
      parameters: {
        type: "object",
        properties: { boardId: { type: "string", description: "要删除的场景 id。" } },
        required: ["boardId"],
        additionalProperties: false,
      },
      async execute(input) {
        const target = await resolveBoardId(sdk, input);
        if (target.failure) return target.failure;
        const id = target.id;
        const board = await readBoard(sdk, id);
        if (!board) return reply(`场景 ${id} 本来就不存在。`, { ok: true, alreadyGone: true });
        // Goes through boardStore, never the on-disk file: writing app-data by
        // hand is silently rolled back by the host's in-memory copy (开发记录 B2).
        await deleteBoard(sdk, id);
        const s = sceneStats(board.scene.elements);
        return reply(`已删除场景 ${id}（${s.count} 个图元）。`, { ok: true, boardId: id });
      },
    },

    patchTool(sdk, coerce),
    {
      name: "board_get",
      description:
        "读取白板图元和 rev。四种用法：传 scope 查看组或框架的移动范围和阻断原因；省略 scope、ids、query 读取全部；传 ids 局部读取并返回 readToken（供 board_patch 使用，局部列表禁止用于 board_write）；" +
        "传 query 按文字或类型查找目标，只返回摘要列表，不带图片数据。修改前必须先调用。" +
        "元素字段：id 与 t 必填，x/y/w/h 是坐标与尺寸（写回时原样带上）；s 描边、bg 填充、text 文字、pts 连线点、dash 虚线、fs 字号可选。" +
        "可能带回 image/freedraw/frame 等你不能新建的图元——回写时原样带上它们（保留 id 与字段）。" +
        "便签是 t: stickynote（带 bh 与 label）；箭头 label 可带 lp（0–1）；箭头头部可为基数（cardinality_*）。",
      parameters: {
        type: "object",
        properties: { boardId: { type: "string", description: "场景 id；仅有一张画板时可省略，多张时必须指定。" },
          ids: { type: ["array", "string"], items: { type: "string" }, description: "局部读取 1 到 128 个图元 ID，支持 JSON 数组文本" },
          query: { type: ["object", "string"], description: "按文字或类型查找，与 ids 互斥。text 按原文子串匹配（忽略英文大小写），types 按图元类型（如 rectangle/arrow/text/stickynote）；可只给一项，同时给出取交集。limit 1–50（默认 20），offset 翻页，翻页应传首屏 expectedRev，版本变化从头重查",
            properties: { text: { type: "string" }, types: { type: "array", minItems: 1, items: { type: "string", pattern: "\\S" }, description: "图元类型名的非空字符串数组，例如 [\"rectangle\"]；单个字符串会被拒绝" },
              limit: { type: "integer" }, offset: { type: "integer" }, expectedRev: { type: "integer", minimum: 0 } } },
          scope: { type: ["object", "string"], description: "检查群组或框架，仅供 translate 预演，与 ids/query 互斥",
            properties: { kind: { type: "string", enum: ["group", "frame"] }, id: { type: "string" } },
            required: ["kind", "id"], additionalProperties: false } },
        additionalProperties: false,
      },
      async execute(input) {
        const target = await resolveBoardId(sdk, input);
        if (target.failure) return target.failure;
        const board = await readBoard(sdk, target.id);
        if (!board) {
          return reply("该场景还不存在，请先 board_create。", { board: null });
        }
        if ([input.ids, input.query, input.scope].filter(value => value !== undefined).length > 1) {
          return reply("ids、query、scope 互斥。", { ok: false, code: "INVALID_ARGUMENT" });
        }
        if (input.scope !== undefined) {
          try {
            const info = inspectScope(board.scene.elements, coerce(input.scope));
            const details = { ok: true, boardId: board.id, title: board.title, rev: board.rev, ...info };
            return reply(
              `范围摘要（board ${board.id}  「${board.title}」），仅供 translate 预演，不可用于 board_write。\n` +
                JSON.stringify(details),
              details,
            );
          } catch (err) {
            return reply(err.message, { ok: false, code: err.code || "INVALID_SCOPE", ids: err.ids });
          }
        }
        if (input.ids !== undefined) return partialRead(sdk, board, coerce(input.ids));
        if (input.query !== undefined) return queryReply(board, coerce(input.query));
        const compact = compactScene(board.scene.elements);
        const stats = sceneStats(board.scene.elements);
        return reply(
          `board ${board.id}  「${board.title}」  rev=${board.rev}  ${stats.count} 个图元  ${JSON.stringify(stats.types)}\n` +
            `appState: ${JSON.stringify(board.scene.appState)}\n\n` +
            `elements:\n${JSON.stringify(compact)}`,
          { boardId: board.id, title: board.title, rev: board.rev, stats },
        );
      },
    },

    {
      name: "board_write",
      description:
        "局部修改优先 board_patch，禁止将局部读取结果传入本工具。写入一个白板场景的完整图元列表（紧凑格式），会替换该场景的全部图元。" +
        "要保留用户已经画的内容，必须先 board_get 取回现有 elements，再在列表里带上它们。" +
        "baseRev 必填，设成 board_get 读到的 rev；期间若有人改过会被拒绝并返回当前 rev，届时重新读取再改。" +
        "只有明确要覆盖别人的修改时才显式传 null。" +
        "元素格式：id 与 t 必填；新建形状、便签与独立 text 还要 x/y/w/h（text 的 w/h 可省），同时给出 from 和 to 时可省略坐标。新建单端箭头或线必须给出 x、y 和 pts。" +
        "s 描边、bg 填充、text 文字、pts 连线点、dash 虚线、fs 字号可选。数值字段传数字或数字字符串都行。" +
        "便签写 t: stickynote + label（改 label 就是改便签文字）；箭头 label 可加 lp（0 到 1）定位，head/startHead 可写基数箭头。" +
        "board_get 带回的其它类型图元（image/freedraw/frame 等）请原样回写，后端保留它们的原始属性。" +
        "沿用已有元素的 id 可以保持笔迹与图层不变；同 id 重复会被拒绝。" +
        "若调用通道把数组压扁，把整个 elements 列表序列化成 JSON 字符串传进来即可。",
      parameters: {
        type: "object",
        properties: {
          boardId: { type: "string", description: "场景 id；仅有一张画板时可省略，多张时必须指定。" },
          elements: {
            type: ["array", "string"],
            description:
              "完整图元列表（不是增量补丁）。某些调用通道会把参数序列化成字符串，" +
              "所以也可以直接传这个列表的 JSON 文本。",
            items: {
              type: "object",
              properties: Object.fromEntries(
                Object.entries(COMPACT_SCHEMA).map(([k, v]) => [k, { type: v.type, description: v.description }]),
              ),
              // Only id and type. A bound arrow legitimately omits x/y/w/h (the
              // backend derives them from from/to), and the skill teaches exactly
              // that; requiring them rejected the documented way to draw an arrow.
              // `expandElement` now enforces geometry for new shapes instead.
              required: ["id", "t"],
            },
          },
          appState: { type: ["object", "string"], description: "可选，背景色等。" },
          baseRev: {
            type: ["number", "string", "null"],
            description: "必填。来自 board_get 的 rev（数字或字符串皆可）；只有确认要覆盖别人的修改时才传 null。",
          },
        },
        required: ["elements", "baseRev"],
        additionalProperties: false,
      },
      async execute(input) {
        const target = await resolveBoardId(sdk, input);
        if (target.failure) return target.failure;
        const id = target.id;
        const elements = coerce(input.elements);
        if (!Array.isArray(elements)) {
          return reply(
            `elements 必须是数组或它的 JSON 文本（收到 ${typeof input.elements}）。` +
              "如果调用通道把数组压扁了，请把整个列表序列化成 JSON 字符串再传。",
            { ok: false, receivedType: typeof input.elements },
          );
        }

        // baseRev is required: omission used to mean "force overwrite", which
        // turned a forgotten read into silent data loss. Only an explicit null
        // asks for that now; a malformed value is refused instead of coerced.
        if (input.baseRev === undefined) {
          return reply(
            "缺少 baseRev：先 board_get 读当前 rev，再把它作为 baseRev 写回；" +
              "只有确认要覆盖别人的修改时才显式传 null。",
            { ok: false, error: "baseRev required" },
          );
        }
        const coercedBaseRev = coerce(input.baseRev);
        let baseRev;
        if (coercedBaseRev === null) {
          baseRev = null;
        } else if (Number.isSafeInteger(coercedBaseRev) && coercedBaseRev >= 0) {
          baseRev = coercedBaseRev;
        } else {
          return reply(
            `baseRev 必须是来自 board_get 的非负整数 rev（收到 ${JSON.stringify(input.baseRev)}）；` +
              "只有显式传 null 才能强制覆盖。",
            { ok: false, error: "invalid baseRev" },
          );
        }

        const current = await readBoard(sdk, id);
        const live = current?.scene?.elements ?? [];
        let expanded;
        try {
          expanded = expandScene(elements, live);
        } catch (err) {
          return reply(`图元格式有问题，已拒绝写入：${err.message}`, { ok: false, error: err.message });
        }

        const result = await commitBoard(
          sdk,
          id,
          { elements: expanded, appState: coerce(input.appState) },
          "agent",
          baseRev,
          { updatedByName: await resolveAgentName(sdk, input.context) },
        );
        if (result.missing) return reply("画板不存在或已删除，请先 board_create。", { ok: false, missing: true });
        if (result.conflict) {
          const s = sceneStats(result.board.scene.elements);
          return reply(
            `写入被拒绝：${id} 当前是 rev ${result.currentRev}，你基于 rev ${baseRev} 修改。\n` +
              `当前有 ${s.count} 个图元。重新 board_get 读最新内容，在它基础上重做修改，然后再写。`,
            { ok: false, conflict: true, currentRev: result.currentRev },
          );
        }
        const s = sceneStats(result.board.scene.elements);
        // 1.4.3（WB-105）：把有内容的画板写空是一次破坏性写入。此前只报「已写入 … 0 个图元」，
        // 用户的内容没了，回复里却一个句子都没有。成功/失败判定不变，只是把这件事说出来。
        // 写空一块本来就空的画板不算（`liveBefore` 为 0）。
        const liveBefore = live.filter((e) => e && !e.isDeleted).length;
        const liveAfter = expanded.filter((e) => e && !e.isDeleted).length;
        const wiped = liveBefore > 0 && liveAfter === 0;
        // Report the scene's own health on the way out.
        //
        // The agent is drawing blind, and the failure that keeps happening is not
        // "the write failed" but "the write succeeded and the picture is wrong" —
        // an arrow whose binding dangles, a label that is not attached to its shape.
        // Checking here costs one pass over elements that are already in memory and
        // turns "画坏了才发现" into "写完就知道".
        const health = checkScene(result.board.scene.elements);
        const summary = summarizeCheck(health);
        // 有意写空时不自检：空画板的「没有任何图元」是这次写入本身的结果，报出来是
        // 假警报，还会把 Agent 引去白跑一趟 board_check。details 里的 findings 不变。
        return reply(
          `已写入 ${id}  rev ${result.board.rev}  ${s.count} 个图元  ${JSON.stringify(s.types)}` +
            (wiped
              ? `\n⚠ 破坏性写入：画板原有 ${liveBefore} 个图元，这次写入后一个未删除的图元都不剩 —— 用户已有的内容被写空了。` +
                "如果不是有意清空，先用 board_get 核对，或先问过用户再重画。"
              : "") +
            (summary && !wiped ? `\n⚠ 自检：${summary}。用 board_check 看详情。` : ""),
          {
            ok: true,
            boardId: id,
            rev: result.board.rev,
            stats: s,
            errors: health.errors,
            warnings: health.warnings,
            issues: health.findings,
            wiped,
          },
        );
      },
    },
  ];
}
