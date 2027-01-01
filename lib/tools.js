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
import { suggestTitle, validateMermaid } from "./mermaid.js";
import { ACTIVE_BOARD_KEY, isDebugEnabled } from "./storageKeys.js";
import { getTaskQueue, normalizeCardInstanceId, wakeTask } from "./boardTasks.js";
import { putPreviewBinding } from "./previewBindings.js";
import { putPreviewFocus } from "./previewFocus.js";
import { resolveAgentName } from "./agentIdentity.js";

// Render and Mermaid tools enqueue backend tasks. Open pages claim them via boardTasks.js.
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
    `board ${board.id}  rev=${board.rev}  命中 ${total} 个图元，本页 ${matches.length} 个${nextOffset === null ? "" : `，下一页 offset=${nextOffset}`}\n` +
      `${summary}\n` +
      (nextOffset === null ? "" : `下一页使用 expectedRev=${board.rev}，版本冲突时从第一页重查。\n`) +
      `仅供定位。修改前用 board_get(ids) 读取选中的目标并取 readToken，禁止把本结果传给 board_write。`,
    { ok: true, query: true, boardId: board.id, rev: board.rev, total, matches, nextOffset },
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

function normalizeArgs(args) {
  if (args == null) return {};
  if (typeof args === "object" && !Array.isArray(args)) return args;
  if (typeof args === "string") {
    const text = args.trim();
    if (!text) return {};
    try {
      const parsed = JSON.parse(text);
      return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
    } catch {
      return {};
    }
  }
  return {};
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

async function resolveId(sdk, args) {
  // Numeric-looking file IDs are strings too. Never fall back to another board.
  const raw = args.boardId;
  if (typeof raw === "string" && raw.trim()) return raw.trim();
  // Only ids are needed here, so the summary scan is enough: the full list would
  // read and parse every board file, embedded images included.
  const boards = await listBoardSummaries(sdk);
  if (boards.length === 1) return boards[0].id;
  throw new Error(boards.length ? "存在多张画板，请先 board_list 并明确指定 boardId。" : "当前没有画板，请先 board_create。");
}

/* ------------------------------------------------------------------ *
 * Preview cards and the 1.4.1 task queue
 * ------------------------------------------------------------------ */

/**
 * The route a dynamic preview card opens.
 *
 * `details.card.route` may carry a query string (宿主把 route 拼成
 * `/api/apps/<id>/ui<route>`，iframe 取票端点只解析 pathname、把查询串复制进
 * iframe 地址 — docs/开发笔记.md). Only a verified-safe board id goes in, and only
 * the board: no taskId, no lease, no board content. The query string is a
 * convenience hint for which board to show, never identity or authorisation —
 * the card's task pairing still goes through `board_task_status` /
 * `/tasks/claim`'s `binding`.
 *
 * 1.4.6：这个纯函数保持原契约（只拼 pathname + `board`）不动；每张卡独立的 `pc`
 * 由 previewCard 追加，见下。
 */
export function previewCardRoute(boardId) {
  return isSafeBoardId(boardId) ? `/preview.html?board=${encodeURIComponent(boardId)}` : "/preview.html";
}

/**
 * 一张预览卡自己的 32 位小写 hex 标识（`pc`），只当持久绑定键，不是授权凭据。
 *
 * 1.4.6：每张卡的 route 因此带上自己的 `pc`（同板两张卡也不相同）。它是 UUID 去掉连字符
 * 后的 32 位 hex 标识，不声称 128-bit 随机熵；知道它不授予任何权限，任务配对仍走
 * `board_task_status` / `/tasks/claim` 的 `binding`。
 *
 * 优先用宿主全局 `crypto.randomUUID()`（与 boardFiles.js 同一取法，不新增 node import）；
 * 去掉连字符即 32 位小写 hex。宿主没有 randomUUID 时退回 `getRandomValues` 取 16 字节。
 */
function previewCardToken() {
  const c = globalThis.crypto;
  if (c && typeof c.randomUUID === "function") return c.randomUUID().replaceAll("-", "");
  const bytes = new Uint8Array(16);
  if (c && typeof c.getRandomValues === "function") c.getRandomValues(bytes);
  else for (let i = 0; i < bytes.length; i += 1) bytes[i] = Math.floor(Math.random() * 256);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * 1.4.7：生成预览卡。带着有效画板时，先把这张卡的初始 auto 绑定（baseRev 0、
 * rev 1 auto）写到后端预览绑定存储（lib/previewBindings.js），失败只在回复里
 * 诚实告警：卡片仍按原 route 返回，已建的任务不受影响。
 *
 * 返回 `{ card, warning, pc }`；`warning` 为 null 表示绑定已保存或没有画板可绑。
 * `pc` 是这张卡自己的绑定键，1.5.1 的改动定位记录按它存（lib/previewFocus.js）。
 */
async function previewCard(sdk, boardId) {
  // 有效画板：`/preview.html?board=<id>&pc=<hex>`；没有/不合法画板：`/preview.html?pc=<hex>`。
  // 只带画板 id 与本次 `pc` 标识，不带 taskId、lease 或任何画板内容。
  const pc = previewCardToken();
  const validBoard = isSafeBoardId(boardId);
  const route = validBoard ? `${previewCardRoute(boardId)}&pc=${pc}` : `/preview.html?pc=${pc}`;
  const card = {
    // Must equal this App's id: the host drops a card whose pluginId is not the
    // tool's owner (`dropping plugin card: claimed pluginId ... !== tool owner`).
    pluginId: "hana-excalidraw",
    type: "iframe",
    route,
    title: "白板预览",
  };
  if (!validBoard) return { card, warning: null, pc };
  let warning = null;
  try {
    const result = await putPreviewBinding(sdk, "pc", pc, { baseRev: 0, boardId, source: "auto" });
    if (result.status !== 200) {
      warning =
        result.body?.error ||
        (result.status === 409 ? "这张卡在后端已有绑定记录，未覆盖" : "后端未接受初始绑定");
    }
  } catch (err) {
    console.warn("[excalidraw] initial preview binding failed:", err?.message || err);
    warning = "后端预览绑定暂不可用";
  }
  return { card, warning, pc };
}

/** 预览卡初始绑定失败时的诚实告警行；成功或无画板时为空串。 */
function previewBindingWarningLine(warning) {
  if (!warning) return "";
  return `\n⚠ 预览卡初始绑定未写入后端（${warning}）；卡片仍按原路由打开，任务不受影响。`;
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
  x: { type: NUM, description: "number，左上角坐标，用 .5 结尾像素对齐。新建形状、便签与独立 text 必填；写了 from/to 的箭头与线可省略（后端按绑定算）。" },
  y: { type: NUM, description: "number，同 x。" },
  w: { type: NUM, description: "number，宽度。新建形状与便签必填；独立 text 可省略（按字数估算）；写了 from/to 的箭头与线可省略或填 0。" },
  h: { type: NUM, description: "number，高度，同 w。便签最小 75×75。" },
  s: { type: STR, description: "string，可选。描边色。" },
  bg: { type: STR, description: "string，可选。填充色。便签不接受 transparent（会自动换成默认实底）。" },
  text: { type: STR, description: "string，仅 text 元素必填。" },
  fs: { type: NUM, description: "number，可选。字号，默认 20。" },
  ff: { type: NUM, description: "number，可选。仅 text 元素：字体族 id。回写时沿用 board_get 给的值，不要自己造。" },
  label: { type: STR, description: "string，可选。写在形状/箭头/线/便签里的文字：会生成真绑定文字，双击可改字，拖动图形时跟着走。独立 text 元素用 text，不要用 label。" },
  labelElementId: { type: STR, description: "string，可选。board_get 带回的标签文字元素 id；原样回写即可，不要自己造。" },
  lc: { type: STR, description: "string，可选。仅带 label 时：label 文字色，默认 #334155。便签上写 lc 会同时改便签墨色。" },
  lfs: { type: NUM, description: "number，可选。仅带 label 时：label 字号。形状内默认 20（新建时没写 lfs 则沿用 fs）；箭头/线上默认 16；便签上表示用户选的字号上限（自动适配只往下缩，1-512）。" },
  lff: { type: NUM, description: "number，可选。仅带 label 时：label 的字体族 id。回写时沿用 board_get 给的值。" },
  pts: { type: ["array", "string"], description: "array，仅 arrow/line。形如 [[0,0],[dx,dy]]，首点需在 [0,0] 一个像素内（偏移会被自动归一到原点）。多段折线就写多个点；写了 from/to 且写 pts 时，pts 是多段路线的形状（两端绑定仍由 from/to 决定）。不想保留旧绑定、改成自由折线时，只写 pts 不写 from/to。" },
  from: { type: STR, description: "string，可选。起点绑定的元素 id。写了 from/to 就不用再写 pts 和坐标，后端自己算并绑定。" },
  to: { type: STR, description: "string，可选。终点绑定的元素 id。" },
  dash: { type: STR, description: 'string，可选。"dashed" 表示返回/异步/回环。' },
  head: { type: STR, description: 'string，可选。终点箭头头部：none 表示不带箭头（仍是可绑定的 arrow，或固定线段 line）；默认 arrow。基数标记（ER 图）：cardinality_one / cardinality_many / cardinality_one_or_many / cardinality_exactly_one / cardinality_zero_or_one / cardinality_zero_or_many（旧名 crowfoot_one / crowfoot_many / crowfoot_one_or_many 自动改写）。其它可选：bar、circle、circle_outline、triangle、triangle_outline、diamond、diamond_outline。' },
  startHead: { type: STR, description: "string，可选。起点箭头头部，取值同 head；基数箭头常用起点 cardinality_one、终点 cardinality_many。" },
  lp: { type: NUM, description: "number，可选。仅带 label 的 arrow/line：文字在整条路径上的位置，按弧长归一化，0 是起点、0.5 是中间、1 是终点。不写就停在中间。" },
  bh: { type: NUM, description: "number，可选。仅 stickynote：便签的基准高度 baseHeight（内容变多时高度会在它之上增长）。新建时默认等于 h；回写时沿用 board_get 给的值。" },
  op: { type: NUM, description: "number，可选。透明度 0-100。" },
  clean: { type: ["boolean", "string"], description: "boolean，可选。true 表示直线（roughness 0）；false 或不写都保持原样。" },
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
      async execute(args) {
        const input = normalizeArgs(args);
        const id = await resolveId(sdk, input);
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
          outcome: "card-returned",
          boardId: id,
          rev: board.rev,
          count: s.count,
          cardRoute: card.route,
        });
        // 1.4.6 以前还顺带写 `ui:sharedBoard` 作旧客户端兼容；当前 bundle 已没有读者，
        // 且它可能在 host 存储上挂起，阻塞 board_share 返回，1.4.7 起不再写这个键。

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
  ].map((tool) => ({
    ...tool,
    /**
     * Ask for the host convention that mints a `callToken`.
     *
     * The host picks a calling convention from this field, defaulting to
     * `sdk_tool` when it is absent (host source: `(t.invocationStyle ||
     * t.metadata?.hanaInvocationStyle) === "pi_tool" ? "pi_tool" : "sdk_tool"`).
     *
     * That default is what broke `board_share`: the context the tool received
     * carried `sessionPath` but no `callToken`, and `session:send-custom` refuses a
     * bare path — a path *identifies* a session, it does not authorise this app to
     * write into somebody else's conversation ("does not belong to app"). The
     * token is minted on the model-facing convention, which is `pi_tool`.
     */
    invocationStyle: "pi_tool",
    /**
     * Tolerate either argument shape.
     *
     * The v2 door joins tool arguments and the invocation context into one object,
     * which is what these tools are written against. A convention that instead
     * passes positional arguments would hand a tool-call id where arguments are
     * expected — so rather than assume, find the object that is actually ours.
     * Existing behaviour is preserved when the joined object is passed.
     */
    // A named parameter rather than `...args`: keeping `execute.length === 1` leaves
    // the arity signal intact for any dispatcher that reads it, while `arguments`
    // still allows a positional call to be normalised.
    execute: function (args) {
      return tool.execute(normalizeCall(Array.from(arguments)));
    },
  }));
}

/**
 * Pick the argument object out of however this invocation was dispatched.
 *
 * Order matters: the context-bearing object wins, then one carrying any of our
 * own keys, and only then a positional fallback. Returns `{}` rather than
 * throwing, so a malformed call still reaches the tool's own validation and
 * produces a message the model can act on.
 */
function normalizeCall(argsList) {
  const objects = argsList.filter((a) => a && typeof a === "object" && !Array.isArray(a));
  const withContext = objects.find((a) => a.context && typeof a.context === "object");
  if (withContext) return withContext;
  const ourKeys = ["boardId", "note", "id", "title", "elements", "baseRev", "appState", "taskId", "waitMs", "cardInstanceId"];
  const withOurs = objects.find((a) => ourKeys.some((k) => k in a));
  if (withOurs) return withOurs;
  return objects[0] ?? {};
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
 * The conversion runs in the open card page, not here; see lib/mermaid.js for why
 * that is forced rather than chosen.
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
      async execute(args) {
        const input = normalizeArgs(args);
        const checked = validateMermaid(coerce(input.mermaid));
        if (!checked.ok) return reply(checked.error, { ok: false, reason: "invalid-mermaid" });

        const requested = coerce(input.boardId);
        const targetId = typeof requested === "string" && requested.trim() ? requested.trim() : null;
        const mode = coerce(input.mode) === "replace" ? "replace" : "append";

        // Where the diagram goes is the whole point of this shape.
        //
        // Defaulting to `main` meant an agent's diagram landed in whatever the user
        // was working on, and with `mode: replace` it deleted that work (observed,
        // on the first live run — it replaced 36 elements). Drawing a new picture
        // and editing an existing one are different requests, so the tool now does
        // the safe one unless the user named a file.
        let boardId = targetId;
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
      async execute(args) {
        const input = normalizeArgs(args);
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
          [warning, ...lines].filter(Boolean).join("\n") || "还没有任何场景。用 board_write 画第一个吧。",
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
      async execute(args) {
        const input = normalizeArgs(args);
        const id = await resolveId(sdk, input);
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
      async execute(args) {
        const input = normalizeArgs(args);
        const requested = coerce(input.boardId);
        const wanted = typeof requested === "string" && requested.trim() ? requested.trim() : null;
        const queue = getTaskQueue(sdk);
        // No boardId → the board the canvas is showing (`ui:activeBoard`), else
        // the default board.
        const boardId = wanted ?? (await resolveActiveBoardId(sdk));
        if (!isSafeBoardId(boardId)) {
          return reply(`boardId "${boardId}" 不合法，只允许 [a-z0-9][a-z0-9_-]{0,63}。`, {
            ok: false,
            reason: "invalid-board",
            boardId,
          });
        }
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
      async execute(args) {
        const input = normalizeArgs(args);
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
      async execute(args) {
        const input = normalizeArgs(args);
        const id = await resolveId(sdk, input);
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
      async execute(args) {
        const input = normalizeArgs(args);
        const id = await resolveId(sdk, input);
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
            properties: { text: { type: "string" }, types: { type: ["array", "string"], items: { type: "string" } },
              limit: { type: "integer" }, offset: { type: "integer" }, expectedRev: { type: "integer", minimum: 0 } } },
          scope: { type: ["object", "string"], description: "检查群组或框架，仅供 translate 预演，与 ids/query 互斥",
            properties: { kind: { type: "string", enum: ["group", "frame"] }, id: { type: "string" } },
            required: ["kind", "id"], additionalProperties: false } },
        additionalProperties: false,
      },
      async execute(args) {
        const input = normalizeArgs(args);
        const board = await readBoard(sdk, await resolveId(sdk, input));
        if (!board) {
          return reply("该场景还不存在，请先 board_create。", { board: null });
        }
        if ([input.ids, input.query, input.scope].filter(value => value !== undefined).length > 1) {
          return reply("ids、query、scope 互斥。", { ok: false, code: "INVALID_ARGUMENT" });
        }
        if (input.scope !== undefined) {
          try {
            const info = inspectScope(board.scene.elements, coerce(input.scope));
            const details = { ok: true, boardId: board.id, rev: board.rev, ...info };
            return reply("范围摘要，仅供 translate 预演，不可用于 board_write。\n" + JSON.stringify(details), details);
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
        "元素格式：id 与 t 必填；新建形状、便签与独立 text 还要 x/y/w/h（text 的 w/h 可省），写了 from/to 的箭头与线不用坐标。" +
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
      async execute(args) {
        const input = normalizeArgs(args);
        const id = await resolveId(sdk, input);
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
