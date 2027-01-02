/**
 * boardScope: 1.5.2 整体平移的范围解析与几何预演（纯计算层）。
 *
 * 这一层不读写磁盘、不占队列、不碰版本号以外的元数据，只做两件事：
 *
 *   inspectScope(elements, scope)  -> 范围摘要、边界、分类与阻断原因
 *   translateScope(elements, op)   -> 与 applyPatch 同形的结果，另加 translation
 *
 * 接受的 scope 是 `{ kind: "group", id }` 或 `{ kind: "frame", id }`；形状不对
 * 抛 `invalid-scope`，同板上找不到对应群组/框架抛 `scope-not-found`。两类错误
 * 都带 `code`（以及 `opIndex`、`ids`）。
 *
 * 几何矩阵（对应 开发计划.md §3）在这里落成规则：
 *
 *  - 单层群组：按 `groupIds` 找全成员，并合并成员的容器绑定文字，按 id 去重。
 *    多层群组（`groupIds.length > 1`）整批拒绝。
 *  - 普通框架：只按 `frameId === frame.id` 认成员，连同框架本体一起移动；矩形
 *    相交不推断成员。群组跨出框架、或群组成员落在框架里，按组框交叉拒绝。
 *    例外（1.5.3）是归属确定的从属标签：框架直接成员（形状或箭头）的绑定文字
 *    自己 frameId 为空、双向登记成立，且群组归属不超出容器（无群组，或与容器
 *    同属唯一单层群组）时，不算跨框成员，随容器平移并计入 affectedIds。
 *  - 图片、手绘：只作为整体成员平移 x/y，其它字段（fileId、裁剪、缩放、点列、
 *    压感等）原样保留，不重建。
 *  - 内部直线/普通多段折线：路径在范围内或绑定端点都在范围内时整体平移原点；
 *    `points`、折点、锚点与标签位置都不改。组外连线若两端都随动，按联动平移。
 *  - 单端跨界：仅允许「范围外的普通双点箭头」有一端绑定在范围内，等所有节点
 *    就位后重算一次；另一端节点不动，绑定与反向登记保持，标签用
 *    positionLineLabel 跟随。直接属于范围的箭头只要绑定组外目标就整批拒绝，
 *    单端随动的多段线/肘形路由同样拒绝。
 *  - 联动标签和箭头不得另行隶属其他群组或框架，否则整批拒绝。上面那种归属
 *    确定的从属标签是唯一例外；真实跨框、额外组、损坏关系与锁定仍然拒绝。
 *  - 锁定对象（含联动标签/箭头）、损坏绑定、未知类型默认拒绝。范围外无关的
 *    复杂对象不检查、不阻塞、不修改。
 *  - 超限或异常时，摘要里的 ID 列表与阻断列表都有上限，不把大范围全量倒给调用方。
 *
 * 首版上限 128 个直接成员（不含联动图元）；超限整批拒绝，不拆批。`dx`、`dy`
 * 必须是有限数字，结果坐标也必须有限；零位移不写盘、不涨版本，直接返回 no-op。
 *
 * 每个物理对象最多平移/重算并升版一次。`changedIds` 是直接移动对象（框架本体
 * 也计入），`affectedIds` 是实际联动且未直接计入的标签与箭头；`removedIds`
 * 恒为空。未被触及的图元返回原对象引用，逐字段保持。
 */

import {
  bumpElementVersion,
  layerOrder,
  resolveArrowGeometry,
} from "./boardFormat.js";
import {
  BIND_MODES,
  isBindable,
  isFixedPoint,
  positionLineLabel,
} from "./binding.js";
import { checkScene } from "./boardCheck.js";

/** 首版单次整体移动的直接成员上限（联动图元单独核算）。 */
export const SCOPE_MAX_DIRECT_MEMBERS = 128;

const MAX_DIRECT_MEMBERS = SCOPE_MAX_DIRECT_MEMBERS;
/** 摘要里各类关联 ID 列表的上限（样本，不代表完整集合）。 */
const MAX_RELATED_ITEMS = 128;
/** 阻断列表与单条阻断 ids 的上限，避免大范围一次吐出成百上千条。 */
const MAX_BLOCKER_ENTRIES = 16;
const MAX_BLOCKER_IDS = 32;

/** 允许作为整体平移直接成员的类型；未知类型与 iframe/embeddable 默认拒绝。 */
const TRANSLATABLE_TYPES = new Set([
  "rectangle",
  "ellipse",
  "diamond",
  "stickynote",
  "text",
  "image",
  "freedraw",
  "arrow",
  "line",
  "frame",
]);

/** 跨界箭头重算时允许作为绑定目标的类型（与 boardPatch 的联动范围一致）。 */
const RECOMPUTE_TARGET_TYPES = new Set(["rectangle", "ellipse", "diamond", "stickynote"]);

/** 能承载绑定文字的元素类型。 */
const TEXT_CONTAINERS = new Set(["rectangle", "ellipse", "diamond", "stickynote", "arrow"]);

const BLOCKER_PRIORITY = Object.freeze({
  "scope-too-large": 1,
  locked: 2,
  "nested-group": 3,
  "cross-frame": 4,
  "group-frame-cross": 5,
  "damaged-binding": 6,
  "unsupported-element": 7,
  "unsupported-relation": 8,
  "invalid-geometry": 9,
  "self-check-failed": 10,
});

const SUGGESTIONS = Object.freeze({
  locked: "先解锁范围或联动对象，或只移动未锁定的范围。",
  "nested-group": "首版只移动单层群组；请先解组嵌套层或人工调整。",
  "cross-frame": "不要跨框架整体移动群组；请先统一框架归属或缩小范围。",
  "group-frame-cross": "群组与框架边界交叉；请先统一归属（整组移入或移出框架）再移动。",
  "damaged-binding": "先用 board_patch bind 修复或解除损坏的绑定，再重试整体移动。",
  "unsupported-element": "首版不支持该类型整体平移；请缩小范围或人工处理。",
  "unsupported-relation": "包含肘形路由、单端随动多段线或范围外端点；请拆分连线或缩小范围后重试。",
  "invalid-geometry": "图元坐标或点列不合法；先修正几何再重试。",
  "scope-too-large": `范围超过 ${MAX_DIRECT_MEMBERS} 个直接成员；请缩小范围，不要拆分批次偷跑。`,
  "self-check-failed": "结果场景检查未通过，本批未写入；请缩小范围或修复场景。",
});

/* ---- small helpers ------------------------------------------------------ */

const isPlainObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const isFiniteNumber = (value) => typeof value === "number" && Number.isFinite(value);
const isLive = (el) => !!el && !el.isDeleted;
const showValue = (value) => (typeof value === "number" ? String(value) : JSON.stringify(value));

function scopeError(code, message, { opIndex = null, ids = [], blockers, hint } = {}) {
  const err = new Error(hint ? `${message} 建议：${hint}` : message);
  err.name = "BoardScopeError";
  err.code = code;
  err.opIndex = opIndex;
  err.ids = Array.isArray(ids) ? [...new Set(ids)] : [];
  if (blockers) err.blockers = blockers;
  if (hint) err.hint = hint;
  return err;
}

/** 与 applyPatch 同口径的场景基本校验：数组、每项对象有唯一非空 id。 */
function validateElements(elements, opIndex) {
  if (!Array.isArray(elements)) {
    throw scopeError("invalid-scene", "elements 必须是图元数组", { opIndex });
  }
  const allById = new Map();
  const liveById = new Map();
  const live = [];
  for (const el of elements) {
    if (!isPlainObject(el) || typeof el.id !== "string" || !el.id) {
      throw scopeError("invalid-scene", "图元列表里有缺少 id 的对象", { opIndex });
    }
    if (allById.has(el.id)) {
      throw scopeError("invalid-scene", `图元列表里 id「${el.id}」重复，无法按 id 定位`, {
        opIndex,
        ids: [el.id],
      });
    }
    allById.set(el.id, el);
    if (isLive(el)) {
      live.push(el);
      liveById.set(el.id, el);
    }
  }
  return { allById, liveById, live };
}

function validateScope(scope, opIndex) {
  if (!isPlainObject(scope)) {
    throw scopeError("invalid-scope", 'scope 必须是对象，形如 {"kind":"group","id":"g1"}', { opIndex });
  }
  for (const key of Object.keys(scope)) {
    if (key !== "kind" && key !== "id") {
      throw scopeError("invalid-scope", `scope 不接受字段「${key}」`, { opIndex });
    }
  }
  if (scope.kind !== "group" && scope.kind !== "frame") {
    throw scopeError(
      "invalid-scope",
      `scope.kind 只能是 "group" 或 "frame"（收到 ${showValue(scope.kind)}）`,
      { opIndex },
    );
  }
  if (typeof scope.id !== "string" || !scope.id.trim()) {
    throw scopeError("invalid-scope", "scope.id 必须是非空字符串", { opIndex });
  }
  return { kind: scope.kind, id: scope.id };
}

function boxOf(el) {
  if (!isFiniteNumber(el?.x) || !isFiniteNumber(el?.y)) return null;
  const w = isFiniteNumber(el.width) ? el.width : 0;
  const h = isFiniteNumber(el.height) ? el.height : 0;
  // Paths can run left/up from their origin. Width/height alone lose the sign.
  let left = Math.min(0, w), right = Math.max(0, w);
  let top = Math.min(0, h), bottom = Math.max(0, h);
  if (Array.isArray(el.points) && el.points.length) {
    left = right = top = bottom = 0;
    for (const p of el.points) {
      if (!isFiniteNumber(p?.[0]) || !isFiniteNumber(p?.[1])) continue;
      left = Math.min(left, p[0]); right = Math.max(right, p[0]);
      top = Math.min(top, p[1]); bottom = Math.max(bottom, p[1]);
    }
  }
  const angle = isFiniteNumber(el.angle) ? el.angle : 0;
  if (!angle) return { minX: el.x + left, minY: el.y + top, maxX: el.x + right, maxY: el.y + bottom };
  // Conservative envelope of the rotated local box; stroke thickness excluded.
  const cx = el.x + (left + right) / 2, cy = el.y + (top + bottom) / 2;
  const c = Math.abs(Math.cos(angle)), s = Math.abs(Math.sin(angle));
  const rx = ((right - left) * c + (bottom - top) * s) / 2;
  const ry = ((right - left) * s + (bottom - top) * c) / 2;
  return { minX: cx - rx, minY: cy - ry, maxX: cx + rx, maxY: cy + ry };
}

function boundsOf(elements) {
  let box = null;
  for (const el of elements) {
    const b = boxOf(el);
    if (!b) continue;
    if (!box) {
      box = { ...b };
      continue;
    }
    box.minX = Math.min(box.minX, b.minX);
    box.minY = Math.min(box.minY, b.minY);
    box.maxX = Math.max(box.maxX, b.maxX);
    box.maxY = Math.max(box.maxY, b.maxY);
  }
  if (!box) return null;
  return {
    x: box.minX,
    y: box.minY,
    width: box.maxX - box.minX,
    height: box.maxY - box.minY,
  };
}

function errorSet(result) {
  const out = new Set();
  for (const finding of result.findings ?? []) {
    if (finding.level !== "error") continue;
    out.add(`${finding.code}:${finding.elementId ?? ""}`);
  }
  return out;
}

function sortBlockers(blockers) {
  return blockers
    .map((blocker, order) => ({ blocker, order }))
    .sort((a, b) => {
      const pa = BLOCKER_PRIORITY[a.blocker.code] ?? 99;
      const pb = BLOCKER_PRIORITY[b.blocker.code] ?? 99;
      return pa - pb || a.order - b.order;
    })
    .map((x) => x.blocker);
}

function pointsOk(arrow) {
  return (
    Array.isArray(arrow.points) &&
    arrow.points.length >= 2 &&
    arrow.points.every((p) => Array.isArray(p) && p.length === 2 && p.every(isFiniteNumber))
  );
}

/**
 * 容器 boundElements 里按 id 找到的回指登记项（找不到返回 null）。
 * 1.5.3：回指是不是文字登记要看它的 `type === "text"`，光有 id 不算。
 */
function textBackRef(container, labelId) {
  const back = Array.isArray(container?.boundElements) ? container.boundElements : [];
  return back.find((ref) => ref?.id === labelId) ?? null;
}

/** 框架归属只有 null、undefined、空串算未登记；非空字符串是真实归属，其它值是畸形。 */
const isFrameIdUnset = (value) => value === null || value === undefined || value === "";

/* ---- scope planning ----------------------------------------------------- */

/**
 * Resolve `scope` against `elements` and classify everything it would move.
 * Pure; never mutates the input. Returns `{ inspection, plan, context }`.
 */
function planScope(elements, scope, opIndex) {
  const { allById, liveById, live } = validateElements(elements, opIndex);
  const { kind, id: scopeId } = validateScope(scope, opIndex);
  const liveOrdered = layerOrder(live);

  const blockers = [];
  const addBlocker = (code, ids, message) => {
    blockers.push({ code, ids: [...new Set(ids)], message });
  };
  const lockedIds = new Set();

  /* ---- 1. resolve direct members ---------------------------------------- */

  const directSet = new Set();
  let frameEl = null;
  if (kind === "frame") {
    frameEl = liveById.get(scopeId) ?? null;
    if (!frameEl || frameEl.type !== "frame") {
      throw scopeError("scope-not-found", `找不到 id 为「${scopeId}」的在线框架`, {
        opIndex,
        ids: [scopeId],
      });
    }
    directSet.add(frameEl.id);
    for (const el of live) {
      if (el.id !== frameEl.id && el.frameId === frameEl.id) directSet.add(el.id);
    }
  } else {
    for (const el of live) {
      if (Array.isArray(el.groupIds) && el.groupIds.includes(scopeId)) directSet.add(el.id);
    }
    if (directSet.size === 0) {
      throw scopeError("scope-not-found", `找不到属于群组「${scopeId}」的在线图元`, {
        opIndex,
        ids: [scopeId],
      });
    }
  }

  const orderedDirectIds = [];
  const orderedDirectSeen = new Set();
  for (const el of liveOrdered) {
    if (!directSet.has(el.id) || orderedDirectSeen.has(el.id)) continue;
    orderedDirectSeen.add(el.id);
    orderedDirectIds.push(el.id);
  }
  for (const el of live) {
    if (!directSet.has(el.id) || orderedDirectSeen.has(el.id)) continue;
    orderedDirectSeen.add(el.id);
    orderedDirectIds.push(el.id);
  }

  const memberCount = orderedDirectIds.length;
  const truncated = memberCount > MAX_DIRECT_MEMBERS;
  if (truncated) {
    addBlocker(
      "scope-too-large",
      [],
      `范围有 ${memberCount} 个直接成员，超过单次上限 ${MAX_DIRECT_MEMBERS}；不拆分批次`,
    );
  }

  /* ---- 1b. subordinate labels with determined ownership ---------------- */

  // 预索引：containerId -> 绑定文字列表，避免每个容器扫一遍整板。
  const labelsByContainer = new Map();
  for (const el of live) {
    if (el.type !== "text" || typeof el.containerId !== "string" || !el.containerId) continue;
    const list = labelsByContainer.get(el.containerId);
    if (list) list.push(el);
    else labelsByContainer.set(el.containerId, [el]);
  }

  // 1.5.3：从属标签的归属是否确定。只有同时满足下面几条，框架内直接成员的绑定
  // 文字才算「归属确定」，随容器平移：
  //   - 容器是本次范围的直接成员，类型能承载文字；
  //   - 双向登记都在（文字 containerId 指容器，容器 boundElements 回指文字且
  //     type === "text"）；
  //   - 文字没有任何框架归属：frameId 必须是 null/undefined/空串，非空字符串是
  //     真实跨框，其它畸形值也算不出归属；
  //   - 群组归属不超出容器：没有群组，或与容器同属唯一单层群组。
  // 锁定、几何异常不在这里判断，仍由后面的 locked / invalid-geometry 阻断。
  const isSubordinateLabel = (label, container) => {
    if (kind !== "frame") return false;
    if (!isLive(label) || label.type !== "text" || !isPlainObject(container)) return false;
    if (typeof label.containerId !== "string" || label.containerId !== container.id) return false;
    if (!directSet.has(container.id) || !TEXT_CONTAINERS.has(container.type)) return false;
    if (!isFrameIdUnset(label.frameId)) return false;
    const backRef = textBackRef(container, label.id);
    if (!backRef || backRef.type !== "text") return false;
    const labelGroups = Array.isArray(label.groupIds) ? label.groupIds : [];
    if (labelGroups.length === 0) return true;
    const containerGroups = Array.isArray(container.groupIds) ? container.groupIds : [];
    return labelGroups.length === 1 && containerGroups.length === 1 && labelGroups[0] === containerGroups[0];
  };

  const subordinateLabelIds = new Set();
  for (const memberId of orderedDirectIds) {
    const labels = labelsByContainer.get(memberId);
    if (!labels) continue;
    const container = liveById.get(memberId);
    for (const label of labels) {
      if (directSet.has(label.id)) continue;
      if (isSubordinateLabel(label, container)) subordinateLabelIds.add(label.id);
    }
  }

  /* ---- 2. direct member boundaries -------------------------------------- */

  for (const memberId of orderedDirectIds) {
    const el = liveById.get(memberId);
    if (Array.isArray(el.groupIds) && el.groupIds.length > 1) {
      addBlocker(
        "nested-group",
        [el.id],
        `成员 ${el.id} 属于多层群组（groupIds=${JSON.stringify(el.groupIds)}），首版只移动单层群组`,
      );
    }
    if (el.locked === true) lockedIds.add(el.id);
    if (!isFiniteNumber(el.x) || !isFiniteNumber(el.y)) {
      addBlocker("invalid-geometry", [el.id], `成员 ${el.id} 现有坐标不是有限数字，无法平移`);
    }
    const isFrameRoot = kind === "frame" && el.id === frameEl.id;
    if (kind === "group") {
      if (typeof el.frameId === "string" && el.frameId) {
        addBlocker(
          "cross-frame",
          [el.id],
          `群组成员 ${el.id} 在框架 ${el.frameId} 内，组框交叉/跨框移动首版拒绝`,
        );
      }
      if (el.type === "frame") {
        addBlocker("group-frame-cross", [el.id], `群组范围内包含框架 ${el.id}，组框交叉首版拒绝`);
      }
    }
    if (!isFrameRoot) {
      if (el.type === "frame") {
        addBlocker("group-frame-cross", [el.id], `框架 ${el.id} 落在其他范围成员里，组框交叉首版拒绝`);
      } else if (!TRANSLATABLE_TYPES.has(el.type)) {
        addBlocker(
          "unsupported-element",
          [el.id],
          `成员 ${el.id} 的类型「${el.type}」首版不支持整体平移`,
        );
      }
    }
  }

  if (frameEl) {
    if (Array.isArray(frameEl.groupIds) && frameEl.groupIds.length > 0) {
      addBlocker(
        "group-frame-cross",
        [frameEl.id],
        `框架 ${frameEl.id} 本身属于群组 ${JSON.stringify(frameEl.groupIds)}，组框交叉首版拒绝`,
      );
    }
    if (typeof frameEl.frameId === "string" && frameEl.frameId) {
      addBlocker(
        "cross-frame",
        [frameEl.id],
        `框架 ${frameEl.id} 自身带 frameId=${frameEl.frameId}，归属不明确`,
      );
    }
  }

  // 框架内某个简单群组只要有一个成员不在框架里，就是组框交叉。
  if (kind === "frame") {
    const groupCache = new Map();
    const membersOfGroup = (gid) => {
      if (!groupCache.has(gid)) {
        groupCache.set(
          gid,
          live.filter((el) => Array.isArray(el.groupIds) && el.groupIds.includes(gid)),
        );
      }
      return groupCache.get(gid);
    };
    for (const memberId of orderedDirectIds) {
      if (memberId === frameEl.id) continue;
      const el = liveById.get(memberId);
      if (!Array.isArray(el.groupIds)) continue;
      for (const gid of el.groupIds) {
        // 归属确定的从属标签随容器移动，不算跨框成员；其余框外同组成员照旧拒绝。
        const outside = membersOfGroup(gid).filter(
          (x) => !directSet.has(x.id) && !subordinateLabelIds.has(x.id),
        );
        if (outside.length) {
          addBlocker(
            "group-frame-cross",
            [el.id, ...outside.map((x) => x.id)],
            `群组 ${gid} 跨越框架 ${scopeId} 边界（成员 ${el.id} 与 ${outside.map((x) => x.id).join("、")}），组框交叉首版拒绝`,
          );
        }
      }
    }
  }

  /* ---- 3. bound labels of direct members -------------------------------- */

  const attachedLabels = []; // { label, container } — 非直接成员，随容器移动
  const attachedLabelIds = new Set();
  const labelToContainer = new Map();

  const collectBoundLabels = (container, { fromDirect }) => {
    if (!isLive(container)) return;
    const labels = labelsByContainer.get(container.id);
    if (!labels) return;
    for (const label of labels) {
      if (directSet.has(label.id)) {
        labelToContainer.set(label.id, container.id);
        continue;
      }
      if (attachedLabelIds.has(label.id)) continue;
      attachedLabelIds.add(label.id);
      attachedLabels.push({ label, container });
      labelToContainer.set(label.id, container.id);
      if (label.locked === true) lockedIds.add(label.id);
      if (!isFiniteNumber(label.x) || !isFiniteNumber(label.y)) {
        addBlocker("invalid-geometry", [label.id], `标签 ${label.id} 现有坐标不是有限数字，无法平移`);
      }
      if (!TEXT_CONTAINERS.has(container.type)) {
        addBlocker(
          "unsupported-relation",
          [label.id, container.id],
          `文字 ${label.id} 挂在 ${container.type}（${container.id}）上，关系不明确`,
        );
      }
      if (Array.isArray(label.groupIds) && label.groupIds.length > 0 && !subordinateLabelIds.has(label.id)) {
        addBlocker(
          "group-frame-cross",
          [label.id],
          `联动标签 ${label.id} 隶属其他群组 ${JSON.stringify(label.groupIds)}，首版不移动`,
        );
      }
      if (!isFrameIdUnset(label.frameId) && typeof label.frameId !== "string") {
        addBlocker(
          "damaged-binding",
          [label.id],
          `联动标签 ${label.id} 的 frameId 格式损坏（${showValue(label.frameId)}），无法确认它属于哪个框架`,
        );
      } else if (typeof label.frameId === "string" && label.frameId) {
        addBlocker(
          "group-frame-cross",
          [label.id],
          `联动标签 ${label.id} 隶属框架 ${label.frameId}，首版不移动`,
        );
      }
      const backRef = textBackRef(container, label.id);
      if (!backRef) {
        addBlocker(
          "damaged-binding",
          [label.id, container.id],
          `文字 ${label.id} 属于 ${container.id}，但容器没有反向登记它`,
        );
      } else if (backRef.type !== "text") {
        addBlocker(
          "damaged-binding",
          [label.id, container.id],
          `容器 ${container.id} 反向登记文字 ${label.id} 的类型是 ${showValue(backRef.type)}，应为 "text"`,
        );
      }
    }
    void fromDirect;
  };

  for (const memberId of orderedDirectIds) collectBoundLabels(liveById.get(memberId), { fromDirect: true });

  /* ---- 4. arrows: touched, rigid, crossing or refused ------------------- */

  const arrowInfo = new Map(); // id -> { el, direct, kind: "rigid" | "recompute" }
  const rigidArrowIds = new Set();
  const crossingArrowIds = new Set();
  const linkedArrowIds = new Set();
  const touchedArrowIds = new Set();

  const inspectBinding = (arrow, side) => {
    const key = side === "start" ? "startBinding" : "endBinding";
    const binding = arrow[key];
    if (binding === null || binding === undefined) return { binding: null, side };
    if (!isPlainObject(binding) || typeof binding.elementId !== "string" || !binding.elementId) {
      return { binding, side, broken: `${side}绑定格式损坏（缺少 elementId）` };
    }
    if (binding.fixedPoint !== undefined && !isFixedPoint(binding.fixedPoint)) {
      return {
        binding,
        side,
        targetId: binding.elementId,
        broken: `${side}绑定 fixedPoint 不合法（${JSON.stringify(binding.fixedPoint)}）`,
      };
    }
    if (binding.mode !== undefined && !BIND_MODES.has(binding.mode)) {
      return {
        binding,
        side,
        targetId: binding.elementId,
        broken: `${side}绑定 mode 不合法（${JSON.stringify(binding.mode)}）`,
      };
    }
    const target = liveById.get(binding.elementId);
    if (!target) {
      return {
        binding,
        side,
        targetId: binding.elementId,
        broken: `${side}绑定目标 ${binding.elementId} 不存在或已删除`,
      };
    }
    if (!isBindable(target)) {
      return {
        binding,
        side,
        targetId: target.id,
        broken: `${side}绑定目标 ${target.id} 的 ${target.type} 不能绑定`,
      };
    }
    if (target.type === "text") {
      return {
        binding,
        side,
        targetId: target.id,
        target,
        unsupported: `${side}绑定指向文字 ${target.id}，首版不重算这种联动`,
      };
    }
    const back = Array.isArray(target.boundElements) ? target.boundElements : [];
    if (!back.some((ref) => ref?.id === arrow.id)) {
      return {
        binding,
        side,
        targetId: target.id,
        broken: `${side}绑定目标 ${target.id} 未反向登记箭头 ${arrow.id}`,
      };
    }
    return { binding, side, targetId: target.id, target };
  };

  for (const el of liveOrdered) {
    if (el.type !== "arrow" && el.type !== "line") continue;
    // A free polyline moves with its origin. Only bound lines require rejection.
    if (el.type === 'line' && el.startBinding == null && el.endBinding == null) {
      if (directSet.has(el.id) && (!pointsOk(el) || el.elbowed === true)) {
        addBlocker('unsupported-relation', [el.id], `折线 ${el.id} 点列异常或带有肘形路由`);
      }
      continue;
    }

    const start = inspectBinding(el, "start");
    const end = inspectBinding(el, "end");
    const targetIds = [start.targetId, end.targetId].filter(Boolean);
    const anyInsideByBinding = targetIds.some((tid) => directSet.has(tid));
    const isDirect = directSet.has(el.id);
    if (!isDirect && !anyInsideByBinding) continue; // 范围外无关连线

    touchedArrowIds.add(el.id);
    if (el.locked === true) lockedIds.add(el.id);
    if (!isDirect) {
      if (Array.isArray(el.groupIds) && el.groupIds.length > 0) {
        addBlocker(
          "group-frame-cross",
          [el.id],
          `联动箭头 ${el.id} 隶属其他群组 ${JSON.stringify(el.groupIds)}，首版不移动`,
        );
      }
      if (typeof el.frameId === "string" && el.frameId) {
        addBlocker(
          "group-frame-cross",
          [el.id],
          `联动箭头 ${el.id} 隶属框架 ${el.frameId}，首版不移动`,
        );
      }
      collectBoundLabels(el, { fromDirect: false });
    }

    if (el.type !== "arrow") {
      addBlocker(
        "damaged-binding",
        [el.id, ...targetIds],
        `${el.type} ${el.id} 不应带端点绑定，关系不明确`,
      );
      continue;
    }
    if (!isFiniteNumber(el.x) || !isFiniteNumber(el.y)) {
      addBlocker("invalid-geometry", [el.id], `箭头 ${el.id} 现有坐标不是有限数字，无法平移`);
      continue;
    }
    if (el.elbowed === true) {
      addBlocker("unsupported-relation", [el.id], `箭头 ${el.id} 是肘形路由，首版不重排`);
      continue;
    }
    let bindingFault = false;
    for (const info of [start, end]) {
      if (info?.broken) {
        addBlocker("damaged-binding", [el.id, ...(info.targetId ? [info.targetId] : [])], `箭头 ${el.id} 的${info.broken}`);
        bindingFault = true;
      } else if (info?.unsupported) {
        addBlocker(
          "unsupported-relation",
          [el.id, ...(info.targetId ? [info.targetId] : [])],
          `箭头 ${el.id} 的${info.unsupported}`,
        );
        bindingFault = true;
      }
    }
    if (bindingFault) continue;
    if (!pointsOk(el)) {
      addBlocker("invalid-geometry", [el.id], `箭头 ${el.id} 的 points 不是至少两个有限数字点，无法保证平移后几何`);
      continue;
    }

    const startBound = !!start.binding;
    const endBound = !!end.binding;
    const startInside = startBound && directSet.has(start.targetId);
    const endInside = endBound && directSet.has(end.targetId);
    const anyOutside = (startBound && !startInside) || (endBound && !endInside);
    const bothBound = startBound && endBound;
    const plain = el.points.length === 2;

    const noteRecomputeTargets = () => {
      const targets = [start, end].filter((info) => info?.binding && info.target).map((info) => info.target);
      const bad = targets.filter((t) => !RECOMPUTE_TARGET_TYPES.has(t.type));
      if (bad.length) {
        addBlocker(
          "unsupported-relation",
          [el.id, ...bad.map((t) => t.id)],
          `跨界箭头 ${el.id} 的绑定目标类型（${bad.map((t) => `${t.id}:${t.type}`).join("、")}）不在可重算范围`,
        );
        return false;
      }
      return true;
    };

    if (isDirect) {
      if (!anyOutside) {
        arrowInfo.set(el.id, { el, direct: true, kind: "rigid" });
        rigidArrowIds.add(el.id);
      } else {
        // 产品决策：直接属于范围（组/框内）的箭头只要绑定组外目标就整批拒绝，
        // 不靠重算偷跑；跨界重算只留给范围外的普通双点箭头。
        addBlocker(
          "unsupported-relation",
          [el.id, ...targetIds],
          `箭头 ${el.id} 属于范围但绑定了范围外目标，无法整条平移，首版拒绝`,
        );
      }
    } else {
      if (bothBound && startInside && endInside) {
        arrowInfo.set(el.id, { el, direct: false, kind: "rigid" });
        rigidArrowIds.add(el.id);
        linkedArrowIds.add(el.id);
      } else if (plain) {
        if (noteRecomputeTargets()) {
          arrowInfo.set(el.id, { el, direct: false, kind: "recompute" });
          crossingArrowIds.add(el.id);
          linkedArrowIds.add(el.id);
        }
      } else {
        addBlocker(
          "unsupported-relation",
          [el.id, ...targetIds],
          `单端随动多段折线 ${el.id} 首版拒绝`,
        );
      }
    }
  }

  /* ---- 5. direct member integrity --------------------------------------- */

  // 直接成员如果是绑定文字，它的容器必须在本次移动里，且双向登记成立。
  for (const memberId of orderedDirectIds) {
    const el = liveById.get(memberId);
    if (el.type !== "text" || typeof el.containerId !== "string" || !el.containerId) continue;
    const host = liveById.get(el.containerId);
    if (!host) {
      addBlocker("damaged-binding", [el.id], `文字 ${el.id} 的容器 ${el.containerId} 不存在或已删除`);
      continue;
    }
    if (!TEXT_CONTAINERS.has(host.type)) {
      addBlocker("unsupported-relation", [el.id, host.id], `文字 ${el.id} 挂在 ${host.type}（${host.id}）上，关系不明确`);
    }
    const hostBackRef = textBackRef(host, el.id);
    if (!hostBackRef) {
      addBlocker("damaged-binding", [el.id, host.id], `文字 ${el.id} 属于 ${host.id}，但容器没有反向登记它`);
    } else if (hostBackRef.type !== "text") {
      addBlocker(
        "damaged-binding",
        [el.id, host.id],
        `容器 ${host.id} 反向登记文字 ${el.id} 的类型是 ${showValue(hostBackRef.type)}，应为 "text"`,
      );
    }
    const hostMoves =
      directSet.has(host.id) || rigidArrowIds.has(host.id) || crossingArrowIds.has(host.id) || touchedArrowIds.has(host.id);
    if (!hostMoves) {
      addBlocker(
        "unsupported-relation",
        [el.id, host.id],
        `范围成员文字 ${el.id} 的容器 ${host.id} 不在移动范围内，单独移动会脱节`,
      );
    }
  }

  // 直接成员登记的 boundElements 必须指向存在的对象并回指它。
  for (const memberId of orderedDirectIds) {
    const el = liveById.get(memberId);
    const bound = Array.isArray(el.boundElements) ? el.boundElements : [];
    for (const ref of bound) {
      if (!ref?.id) continue;
      const target = liveById.get(ref.id);
      if (!target) {
        addBlocker("damaged-binding", [el.id, ref.id], `成员 ${el.id} 登记的 ${ref.id} 不存在或已删除`);
        continue;
      }
      if (ref.type === "text" || target.type === "text") {
        if (target.containerId !== el.id) {
          addBlocker("damaged-binding", [el.id, target.id], `成员 ${el.id} 登记的文字 ${target.id} 没有把容器指回来`);
        }
      } else if (target.type === "arrow") {
        const pointsBack =
          target.startBinding?.elementId === el.id || target.endBinding?.elementId === el.id;
        if (!pointsBack) {
          addBlocker("damaged-binding", [el.id, target.id], `成员 ${el.id} 登记的箭头 ${target.id} 没有绑定它`);
        }
      }
    }
  }

  if (lockedIds.size) {
    addBlocker(
      "locked",
      [...lockedIds],
      `范围或其联动对象已锁定（${[...lockedIds].join("、")}），首版不移动锁定图元`,
    );
  }

  /* ---- 6. classify the movement ----------------------------------------- */

  const rigidMoveSet = new Set(); // 所有整体平移 x/y 的对象（直接 + 联动）
  const repositionLabelSet = new Set(); // 跨界重算箭头上的标签，随后由 positionLineLabel 定位
  const affectedSet = new Set(); // 联动且非直接：标签 + 箭头
  const affectedLabelIds = [];

  for (const memberId of orderedDirectIds) {
    const el = liveById.get(memberId);
    if (el.type === "arrow") {
      const info = arrowInfo.get(memberId);
      if (info?.kind === "rigid") rigidMoveSet.add(memberId);
      // 跨界箭头已在 crossingArrowIds；被阻断的箭头不进入平移计划。
      continue;
    }
    if (
      el.type === "text" &&
      typeof el.containerId === "string" &&
      labelToContainer.has(el.id) &&
      crossingArrowIds.has(labelToContainer.get(el.id))
    ) {
      repositionLabelSet.add(el.id);
      continue;
    }
    rigidMoveSet.add(memberId);
  }

  // 组外箭头若两端都在范围内：按联动整体平移（跨界的在 crossingArrowIds 里重算）。
  for (const [arrowId, info] of arrowInfo) {
    if (!info.direct && info.kind === "rigid") rigidMoveSet.add(arrowId);
  }

  for (const { label, container } of attachedLabels) {
    if (crossingArrowIds.has(container.id)) {
      repositionLabelSet.add(label.id);
      affectedSet.add(label.id);
      affectedLabelIds.push(label.id);
    } else if (rigidMoveSet.has(container.id) || rigidArrowIds.has(container.id)) {
      rigidMoveSet.add(label.id);
      affectedSet.add(label.id);
      affectedLabelIds.push(label.id);
    }
  }
  for (const arrowId of linkedArrowIds) affectedSet.add(arrowId);

  // 仍按图层顺序输出三个列表，保证回执稳定。
  const orderedFromSet = (set) => {
    const out = [];
    const seen = new Set();
    for (const el of liveOrdered) {
      if (!set.has(el.id) || seen.has(el.id)) continue;
      seen.add(el.id);
      out.push(el.id);
    }
    for (const id of set) {
      if (seen.has(id)) continue;
      seen.add(id);
      out.push(id);
    }
    return out;
  };
  const rigidMoveIds = orderedFromSet(rigidMoveSet);
  const repositionLabelIds = orderedFromSet(repositionLabelSet);
  const crossingArrowIdList = orderedFromSet(crossingArrowIds);
  const internalArrowIdList = orderedFromSet(rigidArrowIds);
  const linkedArrowIdList = orderedFromSet(linkedArrowIds);
  const attachedLabelIdList = orderedFromSet(attachedLabelIds);

  const typeCounts = {};
  for (const memberId of orderedDirectIds) {
    const type = liveById.get(memberId).type;
    typeCounts[type] = (typeCounts[type] ?? 0) + 1;
  }

  const bounds = boundsOf(orderedDirectIds.map((memberId) => liveById.get(memberId)));
  const sortedBlockers = sortBlockers(blockers);
  const canTranslate = sortedBlockers.length === 0;

  const memberIds = truncated ? orderedDirectIds.slice(0, MAX_DIRECT_MEMBERS) : orderedDirectIds;
  const capList = (list) => list.slice(0, MAX_RELATED_ITEMS);
  const cappedBlockers = sortedBlockers.slice(0, MAX_BLOCKER_ENTRIES).map((blocker) => ({
    ...blocker,
    ids: blocker.ids.slice(0, MAX_BLOCKER_IDS),
  }));

  const inspection = {
    canTranslate,
    scope: { kind, id: scopeId },
    kind,
    id: scopeId,
    memberCount,
    memberIds,
    truncated,
    typeCounts,
    bounds,
    attachedLabelIds: capList(attachedLabelIdList),
    internalArrowIds: capList(internalArrowIdList),
    crossingArrowIds: capList(crossingArrowIdList),
    linkedArrowIds: capList(linkedArrowIdList),
    blockers: cappedBlockers,
  };

  const plan = {
    directSet,
    directOrdered: orderedDirectIds,
    liveOrdered,
    rigidMoveIds,
    crossingArrowIds: crossingArrowIdList,
    repositionLabelIds,
    affectedSet,
    affectedLabelIds: affectedLabelIds.filter((id, i, arr) => arr.indexOf(id) === i),
    internalArrowIds: internalArrowIdList,
    linkedArrowIds: linkedArrowIdList,
  };

  return { inspection, plan, context: { allById, liveById, liveOrdered } };
}

/* ---- public API --------------------------------------------------------- */

/**
 * 只读检查一个范围：返回边界、成员计数、类型细分、附属标签/连线分类与阻断原因。
 * 非法 scope 抛带 `code` 的错误；范围本身不可解析（找不到群组/框架）抛
 * `scope-not-found`。
 */
export function inspectScope(elements, scope) {
  return planScope(elements, scope, null).inspection;
}

/**
 * 对一个范围做整体平移预演/执行（纯计算）。返回与 `applyPatch` 同形：
 * `{ elements, changedIds, affectedIds, removedIds, health }`，另加 `translation`
 * 汇总预演前后边界与分类。被阻断时抛带 `code`、`opIndex`、`ids` 的错误，不做部分写入。
 */
export function translateScope(elements, op) {
  if (!isPlainObject(op)) {
    throw scopeError("invalid-op", "translate 操作必须是对象", { opIndex: 0, ids: [] });
  }
  for (const key of Object.keys(op)) {
    if (key !== "op" && key !== "scope" && key !== "dx" && key !== "dy") {
      throw scopeError("invalid-field", `translate 不接受字段「${key}」`, { opIndex: 0, ids: [] });
    }
  }
  if (op.op !== "translate") {
    throw scopeError("invalid-op", `translateScope 只接受 op:"translate"（收到 ${showValue(op.op)}）`, {
      opIndex: 0,
      ids: [],
    });
  }
  if (!isFiniteNumber(op.dx) || !isFiniteNumber(op.dy)) {
    throw scopeError(
      "invalid-value",
      `translate: dx 与 dy 必须是有限数字（收到 ${showValue(op.dx)}, ${showValue(op.dy)}）`,
      { opIndex: 0, ids: [] },
    );
  }

  const { inspection, plan, context } = planScope(elements, op.scope, 0);
  if (inspection.blockers.length) {
    const first = inspection.blockers[0];
    throw scopeError(first.code, `translate 被拒绝：${first.message}`, {
      opIndex: 0,
      ids: first.ids,
      blockers: inspection.blockers,
      hint: SUGGESTIONS[first.code],
    });
  }

  const dx = op.dx;
  const dy = op.dy;
  const before = inspection.bounds;
  const baseTranslation = {
    scope: { ...inspection.scope },
    kind: inspection.kind,
    id: inspection.id,
    typeCounts: inspection.typeCounts,
  };

  if (dx === 0 && dy === 0) {
    const health = checkScene(elements, { uncapped: true });
    return {
      elements: elements.slice(),
      changedIds: [],
      affectedIds: [],
      removedIds: [],
      health,
      translation: {
        ...baseTranslation,
        dx: 0,
        dy: 0,
        before,
        after: before ? { ...before } : null,
        directCount: 0,
        linkedCount: 0,
        noop: true,
        categories: {
          movedDirectIds: [],
          affectedIds: [],
          attachedLabelIds: [],
          internalArrowIds: [],
          crossingArrowIds: [],
          linkedArrowIds: [],
          recomputedArrowIds: [],
        },
      },
    };
  }

  const { allById, liveById } = context;
  const work = new Map();
  const getNext = (id) => work.get(id) ?? allById.get(id) ?? null;

  /* ---- rigid translation ------------------------------------------------ */

  for (const id of plan.rigidMoveIds) {
    const orig = liveById.get(id);
    if (!orig) continue;
    const nx = orig.x + dx;
    const ny = orig.y + dy;
    if (!isFiniteNumber(nx) || !isFiniteNumber(ny)) {
      throw scopeError(
        "invalid-value",
        `平移 ${id} 后的坐标不是有限数字（${showValue(nx)}, ${showValue(ny)}），整批拒绝`,
        { opIndex: 0, ids: [id] },
      );
    }
    if ((dx && nx === orig.x) || (dy && ny === orig.y)) {
      throw scopeError('invalid-value', `位移小于 ${id} 当前坐标精度，无法保证整组移动。`, { opIndex: 0, ids: [id] });
    }
    work.set(id, { ...orig, x: nx, y: ny });
  }

  /* ---- recompute crossing arrows once, after nodes are in place --------- */

  for (const id of plan.crossingArrowIds) {
    const arrow = liveById.get(id);
    if (!arrow) continue;
    const copy = { ...arrow };
    const fromEl = arrow.startBinding ? getNext(arrow.startBinding.elementId) : null;
    const toEl = arrow.endBinding ? getNext(arrow.endBinding.elementId) : null;
    resolveArrowGeometry(copy, arrow, fromEl, toEl, allById);
    if (
      !isFiniteNumber(copy.x) ||
      !isFiniteNumber(copy.y) ||
      !isFiniteNumber(copy.width) ||
      !isFiniteNumber(copy.height)
    ) {
      throw scopeError("invalid-value", `重算箭头 ${id} 后的几何不是有限数字，整批拒绝`, {
        opIndex: 0,
        ids: [id],
      });
    }
    work.set(id, copy);
  }

  /* ---- labels riding recomputed crossing arrows ------------------------- */

  for (const labelId of plan.repositionLabelIds) {
    const label = liveById.get(labelId);
    if (!label) continue;
    const arrowNext = getNext(label.containerId);
    if (!arrowNext || arrowNext.type !== "arrow") {
      throw scopeError("self-check-failed", `箭头标签 ${labelId} 的容器 ${label.containerId} 不在结果场景里`, {
        opIndex: 0,
        ids: [labelId],
      });
    }
    const copy = { ...label };
    positionLineLabel(arrowNext, copy);
    if (!isFiniteNumber(copy.x) || !isFiniteNumber(copy.y)) {
      throw scopeError("invalid-value", `箭头标签 ${labelId} 重定位后坐标不是有限数字，整批拒绝`, {
        opIndex: 0,
        ids: [labelId],
      });
    }
    work.set(labelId, copy);
  }

  /* ---- assemble the next scene ------------------------------------------ */

  const changedIds = plan.directOrdered.filter((id) => work.has(id));
  for (const id of plan.directOrdered) {
    if (!work.has(id)) {
      throw scopeError("self-check-failed", `范围成员 ${id} 没有进入平移计划，整批拒绝`, {
        opIndex: 0,
        ids: [id],
      });
    }
  }
  const affectedIds = [];
  for (const el of plan.liveOrdered) {
    if (plan.directSet.has(el.id)) continue;
    if (plan.affectedSet.has(el.id) && work.has(el.id)) affectedIds.push(el.id);
  }

  const nextElements = elements.map((el) =>
    work.has(el.id) ? bumpElementVersion(work.get(el.id)) : el,
  );

  /* ---- post-conditions: nothing new may be broken ----------------------- */

  const health = checkScene(nextElements, { uncapped: true });
  if (health.errors > 0) {
    const beforeErrors = errorSet(checkScene(elements, { uncapped: true }));
    const introduced = [...errorSet(health)].filter((key) => !beforeErrors.has(key));
    if (introduced.length) {
      throw scopeError("self-check-failed", `平移会引入新的结构错误：${introduced.join("、")}`, {
        opIndex: 0,
        ids: introduced,
      });
    }
  }

  const nextById = new Map(nextElements.map((el) => [el.id, el]));
  const after = boundsOf(plan.directOrdered.map((id) => nextById.get(id)));

  return {
    elements: nextElements,
    changedIds,
    affectedIds,
    removedIds: [],
    health,
    translation: {
      ...baseTranslation,
      dx,
      dy,
      before,
      after,
      directCount: changedIds.length,
      linkedCount: affectedIds.length,
      noop: false,
      categories: {
        movedDirectIds: changedIds,
        affectedIds,
        attachedLabelIds: plan.affectedLabelIds,
        internalArrowIds: plan.internalArrowIds,
        crossingArrowIds: plan.crossingArrowIds,
        linkedArrowIds: plan.linkedArrowIds,
        recomputedArrowIds: plan.crossingArrowIds,
      },
    },
  };
}
