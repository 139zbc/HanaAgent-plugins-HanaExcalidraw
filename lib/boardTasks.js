/**
 * 1.4.1 task queue: the backend half of "the agent asks, a page executes".
 *
 * Until 1.4.0 the ask lived in two shared storage slots (`ui:renderRequest`,
 * `ui:mermaidRequest`) and every page answered into one shared result slot. That
 * shape could not say *who* was working, could be replayed after a restart, and
 * broke as soon as two requests overlapped: the second write replaced the first.
 *
 * Here the request is a task in an in-memory table owned by this process:
 *
 *   - one table per sdk (a WeakMap key), with a capacity and a TTL;
 *   - the task id is random (`t_` + 128 bits of base64url) and never derived from
 *     the clock, so it cannot be guessed or enumerated;
 *   - only one page can hold a task at a time: `claim` hands out a lease token
 *     together with the task, and `finish` must present that token. A lease that
 *     ran out releases the task back to `pending`; the page that still holds the
 *     old token is refused (`stale-lease` / `lease-expired`) — a second page that
 *     re-claims gets a new token and the old one can never write;
 *   - states are `pending → running → committing → completed | failed`, plus
 *     `expired` when the TTL runs out. Terminal states are idempotent for the
 *     lease that finished them and refuse everyone else;
 *   - nothing about a task is persisted. `ui:taskWake` ({at, taskId}) is only a
 *     doorbell; after a backend restart the table is empty and a claim gets
 *     `{task: null}`, so nothing is ever replayed.
 *
 * Execution and display are separate concerns:
 *
 *   - a task with no paired card is a background task; any page may claim it
 *     (a `main` page holding the same board is preferred);
 *   - a task explicitly paired to a card instance (`bind`, driven by
 *     `board_task_status` with the host-returned `cardInstanceId`, or by a share
 *     task) answers that card with a `binding` record
 *     ({boardId, taskId, status}) so the card can show the result. The binding is
 *     display state only:
 *       • a card that is paired to a finished task (a share, a completed render)
 *         still executes other unpaired work — the binding is returned alongside
 *         whatever it claimed, never in place of it;
 *       • a pending task paired to a card is handed to that card first; if the
 *         card is gone or re-mounted (a new instance id) another page may execute
 *         it after a short grace (`pairGraceMs`, and only while the paired card is
 *         not recently active), but the binding is never transferred;
 *       • an online `main` canvas holding a task's board gets a short grace to
 *         take its own live render (`mainGraceMs`) — for background tasks *and*
 *         for a task paired to another card: a recently-online main page on the
 *         same board is preferred first, and only after the grace falls back to
 *         the paired card or any other page. "Online" is judged by the most
 *         recent claim call from that page (`aliveMs`, 35 s — longer than the
 *         page's 15 s fallback poll, so a live page never looks dead between
 *         polls).
 *   - pairing is one-time in both directions: one task ↔ one card, never
 *     re-bound, never crossed onto another task or another card.
 *
 * `finish` never trusts what the page sends back about the board:
 *
 *   - render: the reported file must sit in this app's `exports/` directory (or the
 *     `exports/renders/` subfolder the render uploads go to), be named for this
 *     board (`<boardId>-<ISO 时间戳>.png`) and exist with the reported size;
 *   - mermaid: the page returns only the newly laid-out native elements (and, when
 *     the diagram produced images, the referenced `files` resources) plus the
 *     `baseRev` it was given. The backend re-checks that rev, re-reads the stored
 *     board itself, validates the resources (plain map, allowed MIME types,
 *     strict base64 and signature, size limits, no overwriting a stored id with
 *     different bytes, no missing referenced resource), appends/replaces with an
 *     explicit resource merge and commits through `commitBoard` with that same
 *     base rev (CAS) and COMPLETE_RESOURCES, keeping the stored board's appState.
 *     A concurrent edit turns into a conflict instead of losing work.
 */

import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { commitBoard, isSafeBoardId, readBoard } from "./boardStore.js";
import { COMPLETE_RESOURCES } from "./boardFiles.js";
import { isLegalOrderKey, layerKeysBetween, layerOrder } from "./boardFormat.js";
import { mergeMermaidResources, validateMermaidResources } from "./mermaidResources.js";
import { TASK_WAKE_KEY } from "./taskKeys.js";
import { cleanAgentName } from "./agentIdentity.js";

export { TASK_WAKE_KEY };

export const TASK_STATUSES = ["pending", "running", "committing", "completed", "failed", "expired"];
export const TASK_TYPES = ["render", "mermaid", "share"];
export const TERMINAL_STATUSES = ["completed", "failed", "expired"];

/** How long a task may wait for a page before it expires. */
export const DEFAULT_TASK_TTL_MS = 10 * 60 * 1000;
/** How long one claim holds a task before another page may take it over. */
export const DEFAULT_LEASE_MS = 45 * 1000;
export const DEFAULT_CAPACITY = 64;
/** An expired entry is kept this long past its TTL so a late finish reads `expired`. */
export const EXPIRED_KEEP_MS = 60 * 1000;
/** Tool-side waiting: ~1.2 s for a page to show up, then a little longer once claimed. */
export const DEFAULT_TIMINGS = Object.freeze({ firstMs: 1200, claimedMs: 8000, pollMs: 100 });
/** A page counts as online this long after its most recent claim call. The pages poll as a fallback every 15 s, so 35 s covers two missed polls. */
export const DEFAULT_ALIVE_MS = 35 * 1000;
/** How long a paired task stays reserved for its paired card before other pages may execute it. */
export const DEFAULT_PAIR_GRACE_MS = 1200;
/** How long an online same-board main canvas is preferred for a background task. */
export const DEFAULT_MAIN_GRACE_MS = 800;
/** Page-reported reasons that mean "the canvas is dirty" for a mermaid task. */
const DIRTY_MERMAID_REASONS = new Set(["unsaved-edits", "dirty", "unsaved", "stale-edits"]);
const MAX_MERMAID_ELEMENTS = 5000;

/** Same alphabet as `previewChoice.js` — host card instance ids are `a_` plus hex. */
const CARD_INSTANCE_ID = /^[A-Za-z0-9_-]{1,128}$/;

export function normalizeCardInstanceId(value) {
  if (typeof value !== "string") return null;
  const id = value.trim();
  return CARD_INSTANCE_ID.test(id) ? id : null;
}

const realSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const positiveInt = (value, fallback) => (Number.isSafeInteger(value) && value > 0 ? value : fallback);
const nonNegInt = (value, fallback) => (Number.isSafeInteger(value) && value >= 0 ? value : fallback);

/** Unguessable, not derived from the clock. */
const newTaskId = () => `t_${crypto.randomBytes(16).toString("base64url")}`;
const newLeaseToken = () => `l_${crypto.randomBytes(18).toString("base64url")}`;

export function exportsDir(sdk) {
  const base = String(sdk?.dataDir ?? "").replace(/[\\/]+$/, "");
  if (!base) throw new Error("sdk.dataDir is required to locate the exports folder");
  return `${base}/exports`;
}

/** 渲染中间产物的目录：`exports/renders`。用户导出仍在 `exports/` 根。 */
export function rendersDir(sdk) {
  return `${exportsDir(sdk)}/renders`;
}

/** `exports/renders` 下保留的最近文件数。 */
export const RENDER_KEEP = 20;

/**
 * 文件名里的碰撞序号：同一毫秒内重名时导出路由会加 ` (n)` 后缀（n 从 2 起），
 * n 越大写得越晚；没有后缀的是那一毫秒的第一份，按 1 算。
 */
const renderSequence = (name) => {
  const m = /\s\((\d+)\)\.[a-z0-9]+$/i.exec(name);
  return m ? Number(m[1]) : 1;
};

/**
 * 只保留 `exports/renders` 里最近的 `keep` 个文件，其余删除。
 *
 * 只动渲染目录：`exports/` 根目录是用户的正式导出，一个都不碰。按 mtime 从新到旧
 * 排，同毫秒按碰撞序号从大到小（序号大的写得晚，优先保留），仍然并列才用文件名倒序
 * 兜底，结果稳定。文件已经写成功了，清理失败只报不抛，不把这次导出判成失败。
 */
export async function pruneRenders(sdk, keep = RENDER_KEEP) {
  const dir = rendersDir(sdk);
  let entries;
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch (err) {
    if (err?.code === "ENOENT") return 0;
    throw err;
  }
  const files = [];
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const full = path.join(dir, entry.name);
    try {
      const stat = await fs.stat(full);
      files.push({ full, at: stat.mtimeMs, name: entry.name, seq: renderSequence(entry.name) });
    } catch {
      /* stat 读不到（例如刚好被外部删掉）就不参与排序 */
    }
  }
  const limit = Number.isSafeInteger(keep) && keep >= 0 ? keep : RENDER_KEEP;
  if (files.length <= limit) return 0;
  // 同毫秒时不能靠文件名字典序：`"…-000 (2).png"` 的空格（0x20）小于 `"…-000.png"`
  // 的点（0x2e），倒序会把较新的 ` (2)` 排到末尾先删掉。序号才是「谁写得晚」。
  files.sort(
    (a, b) =>
      b.at - a.at || b.seq - a.seq || (a.name < b.name ? 1 : a.name > b.name ? -1 : 0),
  );
  let removed = 0;
  for (const file of files.slice(limit)) {
    try {
      await fs.rm(file.full, { force: true });
      removed += 1;
    } catch (err) {
      console.warn("[excalidraw] render retention delete failed:", err?.message || err);
    }
  }
  return removed;
}

/**
 * 导出文件名的归属匹配：`<boardId>-<ISO 时间戳>[ (n)].png`。
 *
 * 旧写法是 `base.startsWith(`${boardId}-`)`：boardId 允许带 `-`，于是画板 `flow`
 * 把 `flow-v2-2026-…png` 当成了自己的产物。id 后面紧跟的时间戳才是边界，所以按
 * 整段匹配，并对 id 做正则转义。时间戳由导出路由生成：
 * `toISOString().replace(/[:.]/g, "-").slice(0, 23)`。
 */
const EXPORT_STAMP = "\\d{4}-\\d{2}-\\d{2}T\\d{2}-\\d{2}-\\d{2}-\\d{3}";
const escapeRegExp = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const isExportOfBoard = (name, boardId) =>
  new RegExp(`^${escapeRegExp(boardId)}-${EXPORT_STAMP}( \\(\\d+\\))?\\.png$`, "i").test(name);

/**
 * Create one task table.
 *
 * Everything that decides behaviour under time is injectable (`now`, `sleep`,
 * `ttlMs`, `leaseMs`, `capacity`, `timings`) so the tests can move the clock
 * instead of waiting for it.
 */
export function createTaskQueue(options = {}) {
  const sdk = options.sdk ?? null;
  const nowFn = typeof options.now === "function" ? options.now : () => Date.now();
  const sleep = typeof options.sleep === "function" ? options.sleep : realSleep;
  const ttlMs = positiveInt(options.ttlMs, DEFAULT_TASK_TTL_MS);
  const leaseMs = positiveInt(options.leaseMs, DEFAULT_LEASE_MS);
  const capacity = positiveInt(options.capacity, DEFAULT_CAPACITY);
  const timings = { ...DEFAULT_TIMINGS, ...(options.timings ?? {}) };
  const aliveMs = positiveInt(options.aliveMs, DEFAULT_ALIVE_MS);
  const pairGraceMs = nonNegInt(options.pairGraceMs, DEFAULT_PAIR_GRACE_MS);
  const mainGraceMs = nonNegInt(options.mainGraceMs, DEFAULT_MAIN_GRACE_MS);

  /** @type {Map<string, any>} */
  const tasks = new Map();
  /** pageId → { pageId, cardInstanceId, role, heldBoardId, at } — who called claim last. */
  const lastSeen = new Map();
  let seq = 0;

  function rememberPage(pageId, cardInstanceId, role, heldBoardId, at) {
    if (typeof pageId !== "string" || !pageId) return;
    lastSeen.delete(pageId);
    lastSeen.set(pageId, {
      pageId,
      cardInstanceId: cardInstanceId ?? null,
      role: role === "main" ? "main" : "preview",
      heldBoardId: heldBoardId ?? null,
      at,
    });
    const limit = Math.max(64, capacity * 4);
    while (lastSeen.size > limit) lastSeen.delete(lastSeen.keys().next().value);
  }

  const seenRecently = (entry, at) => at >= entry.at && at - entry.at <= aliveMs;

  /** Is an online main canvas holding this board? */
  function mainOnlineFor(boardId, at) {
    for (const entry of lastSeen.values()) {
      if (entry.role === "main" && entry.heldBoardId === boardId && seenRecently(entry, at)) return true;
    }
    return false;
  }

  function pairedCardOnline(cardId, at) {
    if (!cardId) return false;
    for (const entry of lastSeen.values()) {
      if (entry.cardInstanceId === cardId && seenRecently(entry, at)) return true;
    }
    return false;
  }

  function viewBinding(task) {
    if (!task.binding) return null;
    return { boardId: task.boardId, taskId: task.taskId, status: task.status };
  }

  function view(task) {
    return {
      found: true,
      taskId: task.taskId,
      type: task.type,
      boardId: task.boardId,
      baseRev: task.baseRev,
      ...(task.type === "mermaid" ? { mermaid: task.mermaid, mode: task.mode } : {}),
      status: task.status,
      createdAt: task.createdAt,
      expiresAt: task.expiresAt,
      rev: task.rev ?? null,
      result: task.result ?? null,
      error: task.error ?? null,
      reason: task.reason ?? null,
      currentRev: task.currentRev ?? null,
      attempts: task.attempts,
      binding: viewBinding(task),
      boundCardInstanceId: task.binding?.cardInstanceId ?? null,
    };
  }

  function terminalize(task, status, at) {
    task.status = status;
    task.terminalAt = at;
    task.lease = null;
    task.finishPromise = null;
  }

  /**
   * Expire by TTL, release leases that ran out, and drop old tombstones.
   *
   * A `committing` task is never expired here: its finish has already been
   * accepted and the board write is in flight. Marking it `expired` mid-write
   * would free it for a second page to execute, and the same diagram could land
   * twice. The TTL check resumes only if the write finishes as a terminal state.
   */
  function sweep() {
    const at = nowFn();
    for (const [id, task] of tasks) {
      if (task.terminalAt === null) {
        if (task.status === "committing") continue;
        if (at >= task.expiresAt) {
          terminalize(task, "expired", at);
          task.error = "expired";
          task.reason = "expired";
        } else if (task.status === "running" && task.lease && at >= task.lease.until) {
          task.lastLease = task.lease;
          task.lease = null;
          task.status = "pending";
          task.claimableSince = at;
        }
      } else if (at >= task.expiresAt + EXPIRED_KEEP_MS) {
        tasks.delete(id);
      }
    }
  }

  function oldestTerminal() {
    let victim = null;
    for (const task of tasks.values()) {
      if (task.terminalAt === null) continue;
      if (!victim || task.terminalAt < victim.terminalAt || (task.terminalAt === victim.terminalAt && task.seq < victim.seq)) {
        victim = task;
      }
    }
    return victim;
  }

  function create(spec = {}) {
    sweep();
    const at = nowFn();
    const type = spec.type;
    if (!TASK_TYPES.includes(type)) return { ok: false, error: "invalid-type" };
    const boardId = spec.boardId;
    if (!isSafeBoardId(boardId)) return { ok: false, error: "invalid-board" };
    const baseRev = spec.baseRev;
    if (!Number.isSafeInteger(baseRev) || baseRev < 0) return { ok: false, error: "invalid-base-rev" };
    let mermaid = null;
    let mode = null;
    if (type === "mermaid") {
      if (typeof spec.mermaid !== "string" || !spec.mermaid.trim()) return { ok: false, error: "invalid-mermaid" };
      mermaid = spec.mermaid;
      mode = spec.mode === "replace" ? "replace" : "append";
    }
    while (tasks.size >= capacity) {
      const victim = oldestTerminal();
      if (!victim) return { ok: false, error: "capacity" };
      tasks.delete(victim.taskId);
    }
    const task = {
      taskId: newTaskId(),
      seq: ++seq,
      type,
      boardId,
      baseRev,
      mermaid,
      mode,
      // Display-only author of a mermaid commit; never handed to the page.
      updatedByName: type === "mermaid" ? cleanAgentName(spec.updatedByName) : null,
      status: "pending",
      createdAt: at,
      claimableSince: at,
      expiresAt: at + ttlMs,
      terminalAt: null,
      lease: null,
      lastLease: null,
      binding: null,
      result: null,
      error: null,
      reason: null,
      rev: null,
      currentRev: null,
      attempts: 0,
      finishPromise: null,
    };
    if (type === "share") {
      // A share has nothing to execute: the board and its rev are already known.
      // It exists so the preview card can be paired to it and read the board id
      // back, instead of guessing from "whichever board was shared last".
      task.status = "completed";
      task.terminalAt = at;
      task.rev = baseRev;
      task.result = { boardId, rev: baseRev };
    }
    tasks.set(task.taskId, task);
    return { ok: true, task: view(task) };
  }

  function claimFor(task, { pageId, cardInstanceId, at }) {
    if (task.lease) task.lastLease = task.lease;
    const lease = newLeaseToken();
    task.lease = { token: lease, pageId, cardInstanceId: cardInstanceId ?? null, at, until: at + leaseMs };
    task.status = "running";
    task.attempts += 1;
    return {
      taskId: task.taskId,
      lease,
      type: task.type,
      boardId: task.boardId,
      ...(task.type === "mermaid" ? { mermaid: task.mermaid, mode: task.mode } : {}),
      baseRev: task.baseRev,
    };
  }

  const claimable = (task) =>
    task.status === "pending" && (task.type === "render" || task.type === "mermaid");

  /**
   * Hand out at most one pending task.
   *
   * The return value has two independent halves:
   *   - `binding`: the task this card is explicitly paired to (display), or null.
   *   - `task`: work to execute now, or null.
   *
   * A card paired to a finished task (a share, a completed render) still gets
   * other unpaired work: the binding is returned *alongside* what it claimed.
   *
   * Selection order for `task`:
   *   1. the card's own paired task, while it is still pending — only that card
   *      gets it;
   *   2. otherwise pending tasks this caller may execute:
   *        • unpaired background tasks — any page, but an online main canvas
   *          holding the task's board is given `mainGraceMs` first;
   *        • a task paired to *another* card — only after `pairGraceMs` since it
   *          became pending (or was paired) and only while that card has not been
   *          active recently. The binding stays with the paired card.
   *      A `main` page holding the task's board is preferred, then oldest first.
   */
  function claim({ pageId, cardInstanceId = null, role, heldBoardId = null } = {}) {
    sweep();
    const at = nowFn();
    const cardId = cardInstanceId ?? null;
    rememberPage(pageId, cardId, role, heldBoardId, at);
    const prefersBoard = role === "main" && typeof heldBoardId === "string" && heldBoardId ? heldBoardId : null;

    let mine = null;
    if (cardId) {
      for (const task of tasks.values()) {
        if (task.binding?.cardInstanceId === cardId) {
          mine = task;
          break;
        }
      }
    }
    if (mine && claimable(mine)) {
      // A recently-online main canvas holding the same board gets the first
      // chance even when the task is paired to a preview card; the paired card
      // falls back to executing it once `mainGraceMs` has passed.
      const reservedForMain =
        prefersBoard !== mine.boardId &&
        mainOnlineFor(mine.boardId, at) &&
        at < mine.claimableSince + mainGraceMs;
      if (!reservedForMain) {
        const claimed = claimFor(mine, { pageId, cardInstanceId: cardId, at });
        return { task: claimed, binding: viewBinding(mine) };
      }
    }
    const binding = mine ? viewBinding(mine) : null;

    const candidates = [];
    for (const task of tasks.values()) {
      if (task === mine) continue;
      if (!claimable(task)) continue;
      const sameBoardMain = prefersBoard !== null && prefersBoard === task.boardId;
      if (task.binding) {
        // Paired to another card. An online main canvas on the same board gets
        // the first shot; otherwise other pages may execute only after a short
        // grace and only while the paired card is not recently active.
        if (!sameBoardMain) {
          if (at < Math.max(task.claimableSince, task.binding.at) + pairGraceMs) continue;
          if (pairedCardOnline(task.binding.cardInstanceId, at)) continue;
        }
      } else if (
        !sameBoardMain &&
        mainOnlineFor(task.boardId, at) &&
        at < task.claimableSince + mainGraceMs
      ) {
        continue;
      }
      candidates.push(task);
    }
    candidates.sort((a, b) => a.seq - b.seq);
    let pick = null;
    if (prefersBoard) pick = candidates.find((t) => t.boardId === prefersBoard) ?? null;
    if (!pick) pick = candidates[0] ?? null;
    if (!pick) return { task: null, binding };
    const claimed = claimFor(pick, { pageId, cardInstanceId: cardId, at });
    return { task: claimed, binding };
  }

  /**
   * Pair a task with one card instance for display. One-time, both ways.
   */
  function bind(taskId, rawCardId) {
    sweep();
    const at = nowFn();
    const task = tasks.get(taskId);
    if (!task) return { ok: false, error: "unknown-task" };
    const cardId = normalizeCardInstanceId(rawCardId);
    if (!cardId) return { ok: false, error: "invalid-card" };
    if (task.status === "expired") return { ok: false, error: "expired" };
    if (task.binding) {
      if (task.binding.cardInstanceId === cardId) {
        return { ok: true, already: true, binding: viewBinding(task) };
      }
      return { ok: false, error: "already-bound", boundTo: task.binding.cardInstanceId };
    }
    for (const other of tasks.values()) {
      if (other.taskId !== task.taskId && other.binding?.cardInstanceId === cardId) {
        return { ok: false, error: "card-busy", taskId: other.taskId };
      }
    }
    task.binding = { cardInstanceId: cardId, at, taskId: task.taskId };
    return { ok: true, already: false, binding: viewBinding(task) };
  }

  function get(taskId) {
    sweep();
    const task = tasks.get(taskId);
    return task ? view(task) : null;
  }

  function raw(taskId) {
    sweep();
    return tasks.get(taskId) ?? null;
  }

  /** `{ok, rev?, error?}` — the finish contract. */
  function complete(task, { rev = null, result = null } = {}) {
    task.status = "completed";
    task.terminalAt = nowFn();
    task.lease = null;
    task.error = null;
    task.reason = null;
    if (rev !== null) task.rev = rev;
    if (result !== null) task.result = result;
    return rev === null ? { ok: true } : { ok: true, rev };
  }

  function fail(task, reason, error, extra = {}) {
    task.status = "failed";
    task.terminalAt = nowFn();
    task.lease = null;
    task.reason = reason;
    task.error = error || reason || "failed";
    if (Number.isSafeInteger(extra.currentRev)) task.currentRev = extra.currentRev;
    return { ok: false, error: task.error };
  }

  function failureResult(task) {
    return { ok: false, error: task.error ?? "failed" };
  }

  async function applyRender(task, result) {
    if (result.ok === false) {
      const reason = typeof result.reason === "string" && result.reason ? result.reason : "page-error";
      const error = typeof result.error === "string" && result.error ? result.error.slice(0, 400) : "页面渲染失败";
      return fail(task, reason, error);
    }
    if (result.ok !== true) return fail(task, "invalid-result", "渲染结果缺少 ok:true");
    const boardId = task.boardId;
    if (typeof result.boardId === "string" && result.boardId !== boardId) {
      return fail(task, "board-mismatch", `渲染结果属于画板 ${result.boardId}，任务要求 ${boardId}`);
    }
    const source = result.source ?? null;
    if (source !== null && source !== "live" && source !== "disk") {
      return fail(task, "invalid-source", `渲染来源不合法：${JSON.stringify(source)}`);
    }
    for (const key of ["bytes", "width", "height"]) {
      const v = result[key];
      if (v !== undefined && v !== null && !(Number.isFinite(v) && v >= 0)) {
        return fail(task, "invalid-result", `渲染结果 ${key} 不是有效数字`);
      }
    }
    if (typeof result.file !== "string" || !result.file.trim()) {
      return fail(task, "invalid-result", "渲染结果缺少导出文件路径");
    }
    // The page's word for the path is not taken: the file must be this app's
    // export of this board, by location and by name. 渲染产物现在落在
    // `exports/renders/`，两条路径都算「本应用的导出目录」，别处一律不认。
    const dir = path.resolve(exportsDir(sdk));
    const renderDir = path.resolve(rendersDir(sdk));
    const resolved = path.resolve(result.file);
    const base = path.basename(resolved);
    const parent = path.dirname(resolved);
    if (parent !== dir && parent !== renderDir) {
      return fail(task, "invalid-file", "渲染结果不在本应用的导出目录里");
    }
    if (!isExportOfBoard(base, boardId)) {
      return fail(task, "invalid-file", `导出文件不属于画板 ${boardId}：${base}`);
    }
    let stat;
    try {
      stat = await fs.stat(resolved);
    } catch {
      return fail(task, "missing-file", `导出文件不存在：${base}`);
    }
    if (!stat.isFile() || stat.size <= 0) return fail(task, "invalid-file", `导出文件为空或不是文件：${base}`);
    if (typeof result.bytes === "number" && result.bytes !== stat.size) {
      return fail(task, "size-mismatch", `渲染结果声明 ${result.bytes} 字节，文件实际 ${stat.size} 字节`);
    }
    const stored = {
      boardId,
      file: resolved,
      name: base,
      bytes: stat.size,
      width: result.width ?? null,
      height: result.height ?? null,
      source,
    };
    task.result = stored;
    task.rev = null;
    return complete(task, { rev: null, result: stored });
  }

  async function applyMermaid(task, result) {
    if (result.ok === false) {
      const reason = typeof result.reason === "string" && result.reason ? result.reason : "page-error";
      // A dirty editor cannot be written against the stored rev: the page reports
      // it, the task ends here as an explicit refusal. It is not re-queued or
      // replayed, and the next call takes a fresh baseRev from the board after
      // the user has saved and read back.
      if (DIRTY_MERMAID_REASONS.has(reason)) {
        return fail(
          task,
          "unsaved-edits",
          "画板有未保存的改动（dirty），不能按当前 rev 写入：先保存并回读最新内容，再重新调用 board_draw_mermaid。任务不会自动重放。",
        );
      }
      const error = typeof result.error === "string" && result.error ? result.error.slice(0, 400) : "页面转换失败";
      return fail(task, reason, error);
    }
    if (result.ok !== true) return fail(task, "invalid-result", "Mermaid 结果缺少 ok:true");
    // The page must have worked against the rev fixed at submission. Anything
    // else means its positions were computed against a different scene.
    if (!Number.isSafeInteger(result.baseRev) || result.baseRev !== task.baseRev) {
      return fail(
        task,
        "base-rev-mismatch",
        `页面基于 rev ${JSON.stringify(result.baseRev)} 生成，任务固定 rev ${task.baseRev}`,
      );
    }
    const fresh = result.elements;
    if (!Array.isArray(fresh)) return fail(task, "invalid-result", "Mermaid 结果缺少 elements 数组");
    if (!fresh.length) return fail(task, "empty-diagram", "Mermaid 没有产出任何图元");
    if (fresh.length > MAX_MERMAID_ELEMENTS) {
      return fail(task, "too-many-elements", `图元太多（${fresh.length}，上限 ${MAX_MERMAID_ELEMENTS}）`);
    }
    const seen = new Set();
    for (const el of fresh) {
      if (!el || typeof el !== "object" || Array.isArray(el)) {
        return fail(task, "invalid-elements", "图元必须是对象");
      }
      if (typeof el.id !== "string" || !el.id) return fail(task, "invalid-elements", "图元缺少 id");
      if (typeof el.type !== "string" || !el.type) return fail(task, "invalid-elements", `图元 ${el.id} 缺少 type`);
      if (![el.x, el.y, el.width, el.height].every((n) => Number.isFinite(n))) {
        return fail(task, "invalid-elements", `图元 ${el.id} 没有已排好的位置和尺寸`);
      }
      if (seen.has(el.id)) return fail(task, "invalid-elements", `图元 id 重复：${el.id}`);
      seen.add(el.id);
    }

    // Never trust a board or scene sent back by the page: re-read the stored board.
    const prev = await readBoard(sdk, task.boardId);
    if (!prev) return fail(task, "missing", `画板 ${task.boardId} 不存在或已删除`);
    const existing = Array.isArray(prev.scene?.elements) ? prev.scene.elements : [];
    const prevFiles = prev.scene?.files && typeof prev.scene.files === "object" && !Array.isArray(prev.scene.files)
      ? prev.scene.files
      : {};

    // Image resources are optional: native-only pages send no `files` at all and
    // keep the old result shape. Anything present is validated here, never trusted.
    // Unreferenced entries are filtered out (not validated/charged/stored): only
    // the fileIds the new image elements actually reference are kept. Rejecting
    // missing referenced resources happens below regardless of which old board
    // resource id they happen to collide with.
    const imageElements = fresh.filter((el) => el.type === "image");
    const referencedIds = new Set(
      imageElements.map((el) => el.fileId).filter((id) => typeof id === "string" && id),
    );
    let incomingFiles = {};
    if (result.files !== undefined) {
      const checked = validateMermaidResources(result.files, {
        existingFiles: prevFiles,
        referencedIds,
      });
      if (!checked.ok) return fail(task, checked.reason, checked.error);
      incomingFiles = checked.files;
    }
    for (const el of imageElements) {
      if (typeof el.fileId !== "string" || !el.fileId) {
        return fail(task, "missing-resource", `图片图元 ${el.id} 缺少 fileId`);
      }
      if (!Object.hasOwn(incomingFiles, el.fileId)) {
        return fail(task, "missing-resource", `缺少图片图元 ${el.id} 引用的图片资源：${el.fileId}`);
      }
    }

    let elements;
    if (task.mode === "replace") {
      elements = fresh;
    } else {
      const taken = new Set(existing.map((e) => e?.id).filter((id) => typeof id === "string"));
      for (const el of fresh) {
        if (taken.has(el.id)) return fail(task, "element-id-conflict", `图元 id 与画板已有图元重复：${el.id}`);
      }
      // The converter indexes a standalone scene. Only mint keys for the new
      // layers, even if the saved scene contains gaps or historical duplicates.
      let tail = null;
      for (const el of existing) {
        if (isLegalOrderKey(el?.index) && (tail === null || el.index > tail)) tail = el.index;
      }
      const keys = layerKeysBetween(tail, null, fresh.length);
      const appended = layerOrder(fresh).map((el, i) => ({ ...el, index: keys[i] }));
      elements = [...existing, ...appended];
    }
    // Explicit merge, then COMPLETE_RESOURCES: the stored file map keeps what the
    // final elements reference only (append keeps old resources, replace drops
    // resources no remaining element uses). appState stays the stored board's.
    const files = mergeMermaidResources({ mode: task.mode, existingFiles: prevFiles, incomingFiles });
    const committed = await commitBoard(
      sdk,
      task.boardId,
      { elements, appState: prev.scene?.appState ?? {}, files },
      "agent",
      task.baseRev,
      {
        updatedByName: task.updatedByName,
        resources: COMPLETE_RESOURCES,
      },
    );
    if (committed.missing) return fail(task, "missing", `画板 ${task.boardId} 不存在或已删除`);
    if (committed.conflict) {
      return fail(
        task,
        "conflict",
        `画板已被改到 rev ${committed.currentRev}，任务固定 rev ${task.baseRev}`,
        { currentRev: committed.currentRev },
      );
    }
    const rev = committed.board.rev;
    // The fallback flag is derived from the actual stored-eligible new elements,
    // never from what the page claimed: only image elements make it 'image'.
    const stored = {
      count: fresh.length,
      mode: task.mode ?? "append",
      ...(imageElements.length ? { fallback: "image" } : {}),
    };
    return complete(task, { rev, result: stored });
  }

  async function apply(task, body) {
    const result = body?.result;
    if (!result || typeof result !== "object" || Array.isArray(result)) {
      return fail(task, "invalid-result", "缺少 result 对象");
    }
    if (task.type === "render") return applyRender(task, result);
    if (task.type === "mermaid") return applyMermaid(task, result);
    return fail(task, "invalid-type", `任务类型 ${task.type} 不接受 finish`);
  }

  /**
   * Who is finishing, compared against the lease that was handed out.
   *
   * The lease token alone is not enough for a replay or a late duplicate: the
   * same call must still come from the page/card that claimed the task and name
   * the task's own board. Checked on the live path and again when a completed or
   * committing task answers a repeat with the same lease.
   */
  function identityError(task, body) {
    // A live/committing task is checked against the lease it currently holds; a
    // terminal one only keeps `lastLease`.
    const lease = task.lease ?? task.lastLease ?? null;
    const pageId = typeof body.pageId === "string" ? body.pageId.trim() : "";
    if (pageId && lease?.pageId && pageId !== lease.pageId) return "page-mismatch";
    if (typeof body.boardId === "string" && body.boardId && body.boardId !== task.boardId) {
      return "board-mismatch";
    }
    const rawCard = body.cardInstanceId;
    const hasCard = rawCard !== undefined && rawCard !== null && rawCard !== "";
    if (hasCard) {
      const cardId = normalizeCardInstanceId(rawCard);
      if (!cardId) return "invalid-card";
      if (lease?.cardInstanceId && cardId !== lease.cardInstanceId) return "card-mismatch";
    } else if (typeof lease?.cardInstanceId === "string" && lease.cardInstanceId) {
      // The claim declared a card; the finish has to come back with the same one.
      return "card-mismatch";
    }
    return null;
  }

  /**
   * Accept a page's outcome. Every check and the move to `committing` happen
   * synchronously, so two finishes racing on the same lease cannot both commit;
   * the second one receives the first one's promise (same answer).
   */
  async function finish(body = {}) {
    sweep();
    const at = nowFn();
    const taskId = body?.taskId;
    const lease = body?.lease;
    if (typeof taskId !== "string" || !taskId || typeof lease !== "string" || !lease) {
      return { ok: false, error: "missing-fields" };
    }
    const task = tasks.get(taskId);
    if (!task) return { ok: false, error: "unknown-task" };
    if (body.cardInstanceId !== undefined && body.cardInstanceId !== null && body.cardInstanceId !== "") {
      if (!normalizeCardInstanceId(body.cardInstanceId)) return { ok: false, error: "invalid-card" };
    }

    if (task.status === "expired") return { ok: false, error: "expired" };
    if (task.status === "completed") {
      if (task.lastLease?.token === lease) {
        const mismatch = identityError(task, body);
        if (mismatch) return { ok: false, error: mismatch };
        return task.rev === null ? { ok: true } : { ok: true, rev: task.rev };
      }
      return { ok: false, error: "already-completed" };
    }
    if (task.status === "failed") {
      if (task.lastLease?.token === lease) {
        const mismatch = identityError(task, body);
        if (mismatch) return { ok: false, error: mismatch };
        return failureResult(task);
      }
      return { ok: false, error: "already-failed" };
    }
    if (task.status === "committing") {
      if (task.lease?.token === lease && task.finishPromise) {
        const mismatch = identityError(task, body);
        if (mismatch) return { ok: false, error: mismatch };
        return task.finishPromise;
      }
      return { ok: false, error: "busy" };
    }
    if (task.status === "pending") {
      if (task.lastLease?.token === lease) return { ok: false, error: "lease-expired" };
      return { ok: false, error: "not-running" };
    }

    // running
    if (!task.lease || task.lease.token !== lease) return { ok: false, error: "stale-lease" };
    if (at >= task.lease.until) {
      task.lastLease = task.lease;
      task.lease = null;
      task.status = "pending";
      task.claimableSince = at;
      return { ok: false, error: "lease-expired" };
    }
    const mismatch = identityError(task, body);
    if (mismatch) return { ok: false, error: mismatch };
    if (task.type === "share") return { ok: false, error: "not-claimable" };

    task.status = "committing";
    task.lastLease = task.lease;
    const run = (async () => {
      try {
        return await apply(task, body);
      } catch (err) {
        return fail(task, "internal", `写回失败：${String(err?.message || err).slice(0, 300)}`);
      } finally {
        task.lease = null;
        task.finishPromise = null;
      }
    })();
    task.finishPromise = run;
    return run;
  }

  /**
   * Wait for a task to finish.
   *
   * Default mode is the tool's budget: wait up to `firstMs` while the task is
   * still `pending` (nobody picked it up), then — once a page has claimed it —
   * up to `claimedMs` more. `budgetMs` is the plain "wait at most this long"
   * used by `board_task_status`.
   */
  async function wait(taskId, opts = {}) {
    const budgetMs = Number.isFinite(opts.budgetMs) && opts.budgetMs >= 0 ? opts.budgetMs : null;
    const firstMs = budgetMs ?? timings.firstMs;
    const claimedMs = budgetMs ?? timings.claimedMs;
    const start = nowFn();
    let claimedDeadline = null;
    for (;;) {
      sweep();
      const task = tasks.get(taskId);
      if (!task) return { found: false, taskId, status: "unknown" };
      if (task.terminalAt !== null) return view(task);
      const cur = nowFn();
      if (budgetMs !== null) {
        if (cur - start >= budgetMs) return view(task);
      } else if (task.status === "pending") {
        if (cur - start >= firstMs) return view(task);
      } else {
        if (claimedDeadline === null) claimedDeadline = cur + claimedMs;
        if (cur >= claimedDeadline) return view(task);
      }
      await sleep(timings.pollMs);
    }
  }

  return {
    create,
    claim,
    bind,
    finish,
    wait,
    get,
    raw,
    sweep,
    view: (taskId) => {
      const task = tasks.get(taskId);
      return task ? view(task) : null;
    },
    get size() {
      sweep();
      return tasks.size;
    },
    get timings() {
      return timings;
    },
    get ttlMs() {
      return ttlMs;
    },
    get leaseMs() {
      return leaseMs;
    },
    get capacity() {
      return capacity;
    },
    now: () => nowFn(),
  };
}

/* ------------------------------------------------------------------ *
 * Per-sdk table and the two helpers routes/tools share
 * ------------------------------------------------------------------ */

const queues = new WeakMap();

/**
 * One table per sdk. `options` is only consulted when the table is created, so
 * a test can hand over a moved clock or small timings before the first call.
 */
export function getTaskQueue(sdk, options) {
  if (!sdk || typeof sdk !== "object") throw new Error("getTaskQueue needs the sdk object");
  let queue = queues.get(sdk);
  if (!queue) {
    queue = createTaskQueue({ ...(options ?? {}), sdk });
    queues.set(sdk, queue);
  }
  return queue;
}

/** Doorbell only: {at, taskId}, no state, no content. */
export async function wakeTask(sdk, taskId) {
  try {
    await sdk.storage.global.set(TASK_WAKE_KEY, { at: Date.now(), taskId });
  } catch (err) {
    console.warn("[excalidraw] task wake failed:", err?.message || err);
  }
}

/**
 * Route-level finish: run the queue's finish and ring the doorbell when the
 * task reached a terminal state, so a paired card can refresh its display.
 */
export async function finishTask(sdk, body) {
  const queue = getTaskQueue(sdk);
  const beforeStatus = typeof body?.taskId === "string" ? queue.raw(body.taskId)?.status ?? null : null;
  const res = await queue.finish(body);
  const afterStatus = typeof body?.taskId === "string" ? queue.raw(body.taskId)?.status ?? null : null;
  if (afterStatus && afterStatus !== beforeStatus && (afterStatus === "completed" || afterStatus === "failed")) {
    await wakeTask(sdk, body.taskId);
  }
  return res;
}
