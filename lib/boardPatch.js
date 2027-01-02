/**
 * boardPatch: the pure computation layer of 1.5.0 partial edits.
 *
 * `board_write` replaces the whole scene; `board_patch` names one element and one
 * field and leaves the other 499 alone. This module is the part of that which
 * needs no disk, no queue and no clock: give it the stored `elements` array and
 * the operation list, get back the next `elements` array plus who changed.
 *
 *   applyPatch(elements, ops) -> { elements, changedIds, affectedIds, removedIds, health }
 *
 * Rules it keeps, in the order they matter:
 *
 *  - the input is never mutated. Untouched elements come back as the *same
 *    object references*; a changed one is a fresh object, so an unrelated image,
 *    sticky note or freehand stroke is byte-identical after any number of
 *    patches (P01/P02). Callers hand this straight to the board file.
 *  - a batch is atomic: the first bad op throws, nothing is returned, and the
 *    caller writes nothing. Errors are `Error`s carrying `code`, `opIndex` (0
 *    based, `null` for a batch-level fault) and `ids`.
 *  - the seven operations of the 1.5.0 plan (`add` `update` `remove` `move`
 *    `resize` `reorder` `bind`) are implemented on the compact field vocabulary
 *    the model already knows, with a strict field/type whitelist: an unknown
 *    key, a numeric string, a `null` write (the one exception is `update` with
 *    `label: null`) or a forbidden field (`id`, `type`, `version`, `index`,
 *    `from`/`to` …) rejects the whole batch.
 *  - `update` with `label: null` clears a shape's or a line's bound label: the
 *    text is tombstoned, the container stops registering it, and no geometry
 *    moves (a grown sticky note keeps its height, bound arrows keep their
 *    endpoints). Clearing an element that carries no label is a no-op;
 *    `label: null` together with `lfs`/`lff`/`lc`/`lp` is refused; a later
 *    `label: "…"` revives the tombstone instead of colliding with its id.
 *  - no patch writes a non-finite number, and geometry is never derived from
 *    stored geometry that is already non-finite: such a relation is refused.
 *  - locked elements, group members and the passthrough types of 1.5.0 (image,
 *    freedraw, frame, iframe, embeddable, unknown) are refused when an op
 *    targets them, and refused again when an op would have to *modify* them as
 *    linkage (a locked arrow bound to the shape you are moving, say).
 *  - linkage is local: one shape's bound text is rebuilt from its live previous
 *    version, one arrow's endpoints are re-derived from its bindings. There is
 *    no whole-scene `expandScene` here (the plan's performance section).
 *  - an op that would write the value the element already has is a no-op: no
 *    copy, no `version` bump, and the id stays out of `changedIds`.
 *  - deletion is a tombstone (`isDeleted: true`), the way the editor records
 *    it, and pre-existing tombstones in the scene are kept verbatim. Removing
 *    the last live element is refused — clearing a board is not a patch.
 *  - the candidate scene is checked against the scene it started from
 *    (`boardCheck.checkScene` plus the layer/binding invariants), and any
 *    *newly introduced* duplicate id, dangling binding, illegal geometry or
 *    layer inversion rejects the batch. Pre-existing findings elsewhere on the
 *    board are neither reported nor repaired.
 *
 * `changedIds` are the op targets that really changed (or were added);
 * `affectedIds` are what moved because of linkage — a label, a re-routed
 * arrow, a shape whose `boundElements` gained or lost an arrow; `removedIds`
 * are the tombstones. The three lists are disjoint.
 *
 * `health` is the uncapped `boardCheck.checkScene` result of the returned scene,
 * so the protocol layer can report warnings without checking the board a second
 * time.
 */

import {
  STICKY_NOTE_MIN_SIZE,
  arrowheadFromSpec,
  bumpElementVersion,
  createLineLabel,
  createShapeLabel,
  expandElement,
  isLegalOrderKey,
  layerKeyBetween,
  layerKeysBetween,
  layerOrder,
  layoutStandaloneText,
  resolveArrowGeometry,
} from "./boardFormat.js";
import {
  bindingFor,
  bindArrows,
  farEndPoint,
  isBindable,
  positionLineLabel,
  registerArrowOnShape,
  unregisterArrowFromShape,
  unregisterTextFromShape,
} from "./binding.js";
import { checkScene } from "./boardCheck.js";

/** Element types a 1.5.0 patch may create, edit, move, remove or reorder. */
export const PATCH_SUPPORTED_TYPES = new Set([
  "rectangle",
  "ellipse",
  "diamond",
  "stickynote",
  "text",
  "arrow",
  "line",
]);

/** Shapes an arrow endpoint may bind to, and an `add`/`bind` may name as a target. */
export const PATCH_BIND_TARGET_TYPES = new Set(["rectangle", "ellipse", "diamond", "stickynote"]);

/** Area shapes `resize` supports (unrotated only). */
const RESIZE_TYPES = new Set(["rectangle", "ellipse", "diamond", "stickynote"]);

/** Every code this module can throw, for the tool layer's message table. */
export const PATCH_ERROR_CODES = Object.freeze([
  "invalid-scene",
  "invalid-ops",
  "invalid-op",
  "missing-target",
  "unsupported-element",
  "unsupported-group",
  "locked",
  "unsupported-relation",
  "id-conflict",
  "invalid-field",
  "invalid-value",
  "invalid-layer",
  "empty-result",
  "self-check-failed",
]);

/* ---- operation field whitelists ----------------------------------------- */

const SHAPE_ADD_FIELDS = ["id", "t", "x", "y", "w", "h", "s", "bg", "op", "clean", "label", "labelElementId", "lfs", "lff", "lc"];
const ADD_FIELDS = {
  shape: new Set(SHAPE_ADD_FIELDS),
  stickynote: new Set([...SHAPE_ADD_FIELDS, "bh"]),
  text: new Set(["id", "t", "x", "y", "w", "h", "s", "bg", "op", "clean", "text", "fs", "ff"]),
  linear: new Set([
    "id", "t", "x", "y", "w", "h", "s", "op", "clean", "pts", "from", "to", "dash",
    "head", "startHead", "label", "labelElementId", "lp", "lfs", "lff", "lc",
  ]),
};

const UPDATE_FIELDS = {
  shape: new Set(["label", "lfs", "lff", "lc", "s", "bg", "op", "clean"]),
  text: new Set(["text", "fs", "ff", "s", "bg", "op", "clean"]),
  linear: new Set(["label", "lp", "lfs", "lff", "lc", "head", "startHead", "dash", "s", "op", "clean"]),
};

/** `rectangle` / `ellipse` / `diamond` / `stickynote` share the shape field set. */
function fieldClass(type) {
  if (type === "text") return "text";
  if (type === "arrow" || type === "line") return "linear";
  return "shape";
}

const LABEL_STYLE_KEYS = ["label", "lp", "lfs", "lff", "lc"];

/** Fields that say "this element changed" and are not part of its content. */
const VOLATILE_KEYS = new Set(["version", "versionNonce", "updated"]);

/* ---- small helpers ------------------------------------------------------ */

const isFiniteNumber = (value) => typeof value === "number" && Number.isFinite(value);
const isPlainObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const isLive = (el) => !!el && !el.isDeleted;
/** What an element is a member of and therefore may not be edited through: a group or a frame. */
const memberOf = (el) => {
  if (Array.isArray(el?.groupIds) && el.groupIds.length > 0) return "群组";
  if (typeof el?.frameId === "string" && el.frameId) return "框架";
  return null;
};
/** A linear element this version cannot reason about: a multi-segment route or an elbowed arrow. */
const isComplexLinear = (el) =>
  (Array.isArray(el?.points) && el.points.length > 2) || el?.elbowed === true;
const center = (el) => ({ x: el.x + (el.width ?? 0) / 2, y: el.y + (el.height ?? 0) / 2 });

/**
 * Geometry this module derives other geometry from has to be finite first: a
 * stored NaN or Infinity cannot be resolved, and writing one back would only
 * turn into `null` in JSON. `points` is checked when present; a shape has none.
 */
const geometryIsFinite = (el) =>
  ["x", "y", "width", "height"].every((key) => isFiniteNumber(el?.[key])) &&
  (!Array.isArray(el?.points) ||
    el.points.every((p) => Array.isArray(p) && isFiniteNumber(p[0]) && isFiniteNumber(p[1])));

/** Does this value hold a number JSON cannot represent (NaN / ±Infinity)? */
function hasNonFinite(value) {
  if (typeof value === "number") return !Number.isFinite(value);
  if (Array.isArray(value)) return value.some(hasNonFinite);
  if (isPlainObject(value)) return Object.values(value).some(hasNonFinite);
  return false;
}

/** A tombstone without its `isDeleted` flag: the shape a revived element is rebuilt from. */
function withoutDeleted(el) {
  const copy = { ...el };
  delete copy.isDeleted;
  return copy;
}

const showValue = (value) => {
  if (typeof value === "number" || typeof value === "bigint") return String(value);
  if (value === undefined) return "undefined";
  return JSON.stringify(value);
};

function patchError(code, opIndex, message, ids = []) {
  const err = new Error(message);
  err.name = "BoardPatchError";
  err.code = code;
  err.opIndex = opIndex;
  err.ids = ids;
  return err;
}

/**
 * Structural equality. `ignoreVolatile` skips `version` / `versionNonce` /
 * `updated` — the fields the label builders mint on every call — so an op that
 * only re-stated an existing value can be recognised as the no-op it is.
 */
function deepEqual(a, b, ignoreVolatile = false) {
  if (Object.is(a, b)) return true;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i += 1) if (!deepEqual(a[i], b[i], ignoreVolatile)) return false;
    return true;
  }
  if (isPlainObject(a) && isPlainObject(b)) {
    for (const key of Object.keys(a)) {
      if (!(key in b)) return false;
      if (ignoreVolatile && VOLATILE_KEYS.has(key)) continue;
      if (!deepEqual(a[key], b[key], ignoreVolatile)) return false;
    }
    for (const key of Object.keys(b)) if (!(key in a)) return false;
    return true;
  }
  return false;
}

/* ---- scene invariants, compared before/after ----------------------------- */

/** Layer problems of a scene: illegal key, duplicate key, array order not by key, label not above its container. */
function layerProblems(elements) {
  const live = elements.filter(isLive);
  const problems = new Set();
  const seen = new Map();
  for (const el of live) {
    if (!isLegalOrderKey(el.index)) {
      problems.add(`illegal:${el.id}`);
      continue;
    }
    if (seen.has(el.index)) problems.add(`duplicate-key:${el.id}`);
    else seen.set(el.index, el.id);
  }
  let prev = null;
  for (const el of live) {
    if (!isLegalOrderKey(el.index)) continue;
    if (prev && !(el.index > prev.index)) problems.add(`order:${prev.id}>${el.id}`);
    prev = el;
  }
  const liveIds = live.map((el) => el.id);
  live.forEach((el, pos) => {
    if (el.type !== "text" || !el.containerId) return;
    const containerPos = liveIds.indexOf(el.containerId);
    if (containerPos === -1) return;
    if (pos !== containerPos + 1) problems.add(`label-slot:${el.id}`);
  });
  return problems;
}

/** Binding problems of a scene: an endpoint whose target is gone, unbindable or not registered back. */
function bindingProblems(elements) {
  const live = elements.filter(isLive);
  const byId = new Map(live.map((el) => [el.id, el]));
  const problems = new Set();
  for (const arrow of live) {
    if (arrow.type !== "arrow") continue;
    for (const [side, binding] of [["start", arrow.startBinding], ["end", arrow.endBinding]]) {
      if (!binding) continue;
      const targetId = isPlainObject(binding) ? binding.elementId : null;
      const target = typeof targetId === "string" ? byId.get(targetId) : null;
      if (!target) {
        problems.add(`dangling:${arrow.id}:${side}`);
        continue;
      }
      if (!isBindable(target)) problems.add(`not-bindable:${arrow.id}:${side}`);
      const back = Array.isArray(target.boundElements) ? target.boundElements : [];
      if (!back.some((ref) => ref?.id === arrow.id)) problems.add(`not-reciprocated:${arrow.id}:${side}`);
    }
  }
  return problems;
}

/** Error-level findings of a `checkScene` result, as comparable signatures. */
function errorSet(result) {
  const out = new Set();
  for (const finding of result.findings ?? []) {
    if (finding.level !== "error") continue;
    out.add(`${finding.code}:${finding.elementId ?? ""}`);
  }
  return out;
}

const newEntries = (after, before) => [...after].filter((key) => !before.has(key));

/* ---- the engine ---------------------------------------------------------- */

/**
 * Apply `ops` to a scene. Pure and synchronous: see the header for the contract.
 *
 * @param {Array<object>} elements stored scene elements (tombstones included)
 * @param {Array<object>} ops      ordered operations (`op` discriminates)
 */
export function applyPatch(elements, ops) {
  if (!Array.isArray(elements)) {
    throw patchError("invalid-scene", null, "elements 必须是图元数组");
  }
  if (!Array.isArray(ops) || ops.length === 0) {
    throw patchError("invalid-ops", null, "ops 必须是非空的操作列表");
  }
  const originals = new Map();
  const arrayOrder = [];
  for (const el of elements) {
    if (!isPlainObject(el) || typeof el.id !== "string" || !el.id) {
      throw patchError("invalid-scene", null, "图元列表里有缺少 id 的对象");
    }
    if (originals.has(el.id)) {
      throw patchError("invalid-scene", null, `图元列表里 id「${el.id}」重复，无法按 id 定位`, [el.id]);
    }
    originals.set(el.id, el);
    arrayOrder.push(el.id);
  }

  /** id -> fresh object. An entry exists only for something an op touched. */
  const work = new Map();
  const addedOrder = [];
  /** Index of the remove op that left no live element (null while none did). */
  let emptiedAt = null;
  /** id -> "direct" | "linked" | "removed", plus the order ids were first named. */
  const marks = new Map();
  const markOrder = [];

  const findElement = (id) => work.get(id) ?? originals.get(id) ?? null;
  const idExists = (id) => originals.has(id) || work.has(id);
  const put = (id, el) => {
    work.set(id, el);
    return el;
  };
  const mark = (id, kind) => {
    const prev = marks.get(id);
    if (prev === undefined) {
      marks.set(id, kind);
      markOrder.push(id);
      return;
    }
    if (prev === "removed") return;
    if (kind === "removed") marks.set(id, "removed");
    else if (kind === "direct") marks.set(id, "direct");
  };

  const allIds = () => [...originals.keys(), ...addedOrder];
  const currentLive = () => allIds().map((id) => findElement(id)).filter(isLive);
  const currentLiveCount = () => currentLive().length;

  /** The live bound text of `hostId` (a shape or an arrow), or null. */
  const findBoundText = (hostId) => {
    for (const id of allIds()) {
      const el = findElement(id);
      if (el && el.type === "text" && !el.isDeleted && el.containerId === hostId) return el;
    }
    return null;
  };

  /** Live arrows whose start or end binding names `hostId`. */
  const currentLiveBoundArrows = (hostId) => {
    const out = [];
    for (const id of allIds()) {
      const el = findElement(id);
      if (!el || el.type !== "arrow" || el.isDeleted) continue;
      if (el.startBinding?.elementId === hostId || el.endBinding?.elementId === hostId) out.push(el);
    }
    return out;
  };

  /** Is this element a bound label (a text living inside a live container)? */
  const isBoundLabel = (el) => {
    if (!el || el.type !== "text" || typeof el.containerId !== "string" || !el.containerId) return false;
    const host = findElement(el.containerId);
    return !!host && !host.isDeleted;
  };

  const assertModifiable = (el, i, opName) => {
    const member = memberOf(el);
    if (member) {
      throw patchError("unsupported-group", i, `${opName}: ${el.id} 是${member}成员，不单独改${member}成员；整体移动请用 scope 检查后预演 translate`, [el.id]);
    }
    if (el.locked === true) {
      throw patchError("locked", i, `${opName}: ${el.id} 已锁定，不修改锁定图元`, [el.id]);
    }
  };

  const requireTarget = (id, i, opName) => {
    if (typeof id !== "string" || !id.trim()) {
      throw patchError("invalid-op", i, `${opName}: 缺少目标 id`);
    }
    const el = findElement(id);
    if (!el || el.isDeleted) {
      throw patchError("missing-target", i, `${opName}: 找不到图元 ${id}（不存在或已删除）`, [id]);
    }
    if (isBoundLabel(el)) {
      const host = findElement(el.containerId);
      throw patchError(
        "unsupported-element",
        i,
        `${opName}: ${id} 是${host?.type === "arrow" ? "箭头" : "形状"}标签的绑定文字，请操作它的容器 ${el.containerId}`,
        [id],
      );
    }
    if (!PATCH_SUPPORTED_TYPES.has(el.type)) {
      throw patchError("unsupported-element", i, `${opName}: ${el.type} 类型不能作为此操作的直接目标`, [id]);
    }
    assertModifiable(el, i, opName);
    return el;
  };

  /**
   * An arrow an op has to re-derive geometry for (or must change the binding of)
   * has to be one this version can reason about end to end: a plain arrow, not a
   * polyline, and bound only to the basic shapes.
   */
  const assertArrowLinkage = (arrow, i, opName, why) => {
    const linked = [arrow.id];
    assertModifiable(arrow, i, opName);
    if (!geometryIsFinite(arrow)) {
      throw patchError("unsupported-relation", i, `${opName}: ${why}涉及几何不是有限数字的箭头 ${arrow.id}，无法保证联动`, linked);
    }
    if (isComplexLinear(arrow)) {
      throw patchError("unsupported-relation", i, `${opName}: ${why}涉及多段折线 ${arrow.id}，首版不重排折线`, linked);
    }
    for (const [side, binding] of [["起点", arrow.startBinding], ["终点", arrow.endBinding]]) {
      if (!binding) continue;
      const targetId = isPlainObject(binding) ? binding.elementId : null;
      const target = typeof targetId === "string" ? findElement(targetId) : null;
      if (!target || target.isDeleted) {
        throw patchError("unsupported-relation", i, `${opName}: ${why}涉及 ${arrow.id} 的${side}绑定，但目标 ${targetId} 不存在，无法保证联动`, linked);
      }
      if (!PATCH_BIND_TARGET_TYPES.has(target.type)) {
        throw patchError(
          "unsupported-relation",
          i,
          `${opName}: ${why}涉及 ${arrow.id} 的${side}绑定，它指向 ${target.type}（首版只联动矩形/椭圆/菱形/便签）`,
          [...linked, target.id],
        );
      }
      if (!geometryIsFinite(target)) {
        throw patchError(
          "unsupported-relation",
          i,
          `${opName}: ${why}涉及 ${arrow.id} 的${side}绑定，目标 ${target.id} 的坐标或尺寸不是有限数字，无法保证联动`,
          [...linked, target.id],
        );
      }
    }
  };

  /** Re-derive the endpoints (and line label position) of every arrow bound to `shapeId`. */
  const refreshArrowsBoundTo = (shapeId, i, opName) => {
    for (const arrow of currentLiveBoundArrows(shapeId)) {
      assertArrowLinkage(arrow, i, opName, `联动到 ${shapeId} 的箭头 `);
      const copy = { ...arrow };
      const fromEl = copy.startBinding ? findElement(copy.startBinding.elementId) : null;
      const toEl = copy.endBinding ? findElement(copy.endBinding.elementId) : null;
      resolveArrowGeometry(copy, arrow, fromEl, toEl, originals);
      put(arrow.id, copy);
      mark(arrow.id, "linked");
      const label = findBoundText(arrow.id);
      if (label) {
        assertModifiable(label, i, opName);
        const labelCopy = { ...label };
        positionLineLabel(copy, labelCopy);
        put(label.id, labelCopy);
        mark(label.id, "linked");
      }
    }
  };

  /** Highest legal layer key among the live scene, or null for an empty board. */
  const topLayerKey = () => {
    let tail = null;
    for (const el of currentLive()) {
      if (isLegalOrderKey(el.index) && (tail === null || el.index > tail)) tail = el.index;
    }
    return tail;
  };

  const layerKeyOrReject = (lower, upper, i, what) => {
    try {
      return layerKeyBetween(lower, upper);
    } catch (err) {
      throw patchError("invalid-layer", i, `${what}: 附近图层的 index 无法在两者之间分配（${err.message}）`);
    }
  };

  /**
   * A label rebuilt from its live previous version gets its stored layer key
   * back. `makeLabel` writes `index: undefined` because a full rewrite
   * (`assignLayerIndices`) hands out every key in its own pass; a partial patch
   * has no such pass, and a label left without an index is an illegal key (the
   * first integration run rejected every title edit as `illegal:<id>-t`).
   */
  const restoreLabelIndex = (text, previous) => {
    if (previous) text.index = previous.index;
    return text;
  };

  /** The key a brand-new label takes: directly above its container, below whatever was next. */
  const freshLabelIndex = (containerId, i, what) => {
    const seq = layerOrder(currentLive());
    const pos = seq.findIndex((x) => x.id === containerId);
    if (pos === -1) throw patchError("invalid-layer", i, `${what}: 容器 ${containerId} 不在图层序列里`, [containerId]);
    const lower = seq[pos].index;
    const above = pos + 1 < seq.length ? seq[pos + 1] : null;
    const upper = above ? above.index : null;
    if (
      !isLegalOrderKey(lower) ||
      (upper !== null && (!isLegalOrderKey(upper) || !(lower < upper)))
    ) {
      throw patchError("invalid-layer", i, `${what}: 容器 ${containerId} 旁边的 index 不合法，无法给新标签分配图层`, [containerId]);
    }
    return layerKeyOrReject(lower, upper, i, what);
  };

  /**
   * Is `key` still a legal layer slot directly above `containerId`? A label
   * cleared and revived later can find its old key overtaken while it was dead
   * (its container was reordered), in which case it takes a fresh one.
   */
  const slotAbove = (containerId, key) => {
    const seq = layerOrder(currentLive());
    const pos = seq.findIndex((x) => x.id === containerId);
    if (pos === -1 || !isLegalOrderKey(key)) return false;
    const lower = seq[pos].index;
    if (!isLegalOrderKey(lower) || !(key > lower)) return false;
    const above = seq[pos + 1];
    return !above || (isLegalOrderKey(above.index) && key < above.index);
  };

  /* ---- add --------------------------------------------------------------- */

  const opAdd = (op, i) => {
    const spec = op.element;
    if (!isPlainObject(spec)) throw patchError("invalid-op", i, "add: 需要 element 对象");
    const type = spec.t ?? spec.type;
    if (typeof type !== "string" || !type) throw patchError("invalid-op", i, "add: element 缺少类型 t");
    const idMaybe = typeof spec.id === "string" && spec.id ? [spec.id] : [];
    if (!PATCH_SUPPORTED_TYPES.has(type)) {
      throw patchError(
        "unsupported-element",
        i,
        `add: 首版不支持新增 ${type}（只支持 rectangle/ellipse/diamond/stickynote/text/arrow/line）`,
        idMaybe,
      );
    }
    const cls = fieldClass(type);
    const allowed = ADD_FIELDS[type] ?? ADD_FIELDS[cls];
    for (const key of Object.keys(spec)) {
      if (key === "type" || allowed.has(key)) continue;
      throw patchError("invalid-field", i, `add: ${type} 不接受字段「${key}」`, idMaybe);
    }

    const id = spec.id;
    if (typeof id !== "string" || !id.trim()) throw patchError("invalid-op", i, "add: element.id 必须是非空字符串");
    if (idExists(id)) throw patchError("id-conflict", i, `add: id「${id}」已经被占用（包括已删除的图元）`, [id]);

    const check = (ok, key, why) => {
      if (!ok) throw patchError("invalid-value", i, `add ${id}: ${key} ${why}（收到 ${showValue(spec[key])}）`, [id]);
    };
    for (const key of ["x", "y", "w", "h"]) if (spec[key] !== undefined) check(isFiniteNumber(spec[key]), key, "必须是有限数字");
    for (const key of ["s", "bg", "lc"]) {
      if (spec[key] !== undefined) check(typeof spec[key] === "string" && spec[key].trim() !== "", key, "必须是非空的颜色字符串");
    }
    if (spec.op !== undefined) check(isFiniteNumber(spec.op) && spec.op >= 0 && spec.op <= 100, "op", "必须是 0–100 的有限数字");
    if (spec.clean !== undefined) check(typeof spec.clean === "boolean", "clean", "必须是布尔值");
    if (spec.text !== undefined) check(typeof spec.text === "string", "text", "必须是字符串");
    if (spec.fs !== undefined) check(isFiniteNumber(spec.fs) && spec.fs > 0 && spec.fs <= 512, "fs", "必须是 0–512 的有限数字");
    if (spec.lfs !== undefined) check(isFiniteNumber(spec.lfs) && spec.lfs > 0 && spec.lfs <= 512, "lfs", "必须是 0–512 的有限数字");
    for (const key of ["ff", "lff"]) {
      if (spec[key] !== undefined) {
        check(isFiniteNumber(spec[key]) && Number.isInteger(spec[key]) && spec[key] >= 1 && spec[key] <= 10, key, "必须是 1–10 的整数字体族 id");
      }
    }
    if (spec.bh !== undefined) check(isFiniteNumber(spec.bh) && spec.bh > 0, "bh", "必须是正有限数字");
    if (spec.label !== undefined) check(typeof spec.label === "string" && spec.label.trim() !== "", "label", "必须是非空字符串");
    if (spec.labelElementId !== undefined) {
      check(typeof spec.labelElementId === "string" && spec.labelElementId.trim() !== "", "labelElementId", "必须是非空字符串");
    }
    if (spec.lp !== undefined) check(isFiniteNumber(spec.lp) && spec.lp >= 0 && spec.lp <= 1, "lp", "必须是 0–1 的有限数字");
    if (spec.dash !== undefined) check(["solid", "dashed", "dotted"].includes(spec.dash), "dash", '必须是 "solid"、"dashed" 或 "dotted"');
    if (type === "stickynote" && spec.bg !== undefined) check(spec.bg !== "transparent", "bg", "便签不能是 transparent（便签始终有实底）");
    if (type === "text" && spec.text === undefined) {
      throw patchError("invalid-value", i, `add ${id}: text 类型必须给出 text 字符串`, [id]);
    }
    if (cls === "linear") {
      for (const key of ["head", "startHead"]) {
        if (spec[key] === undefined) continue;
        check(typeof spec[key] === "string", key, '必须是字符串（无箭头写 "none"）');
        try {
          arrowheadFromSpec(spec[key], id, key);
        } catch (err) {
          throw patchError("invalid-value", i, `add ${id}: ${err.message}`, [id]);
        }
      }
      if (spec.pts !== undefined) {
        check(
          Array.isArray(spec.pts) &&
            spec.pts.length >= 2 &&
            spec.pts.every((p) => Array.isArray(p) && p.length === 2 && p.every(isFiniteNumber)),
          "pts",
          "必须是至少两个 [dx, dy] 有限数字点",
        );
      }
      for (const key of ["from", "to"]) {
        if (spec[key] !== undefined) check(typeof spec[key] === "string" && spec[key].trim() !== "", key, "必须是元素 id 字符串");
      }
    }
    if (cls === "shape" || type === "stickynote") {
      if (spec.x === undefined || spec.y === undefined) {
        throw patchError("invalid-value", i, `add ${id}: 新建 ${type} 必须给出有限的 x 与 y`, [id]);
      }
      if (spec.w === undefined || spec.h === undefined) {
        throw patchError("invalid-value", i, `add ${id}: 新建 ${type} 必须给出有限的 w 与 h`, [id]);
      }
      if (!(spec.w > 0) || !(spec.h > 0)) {
        throw patchError("invalid-value", i, `add ${id}: 新建 ${type} 的 w 与 h 必须是正数`, [id]);
      }
    }
    if (type === "text" && (spec.x === undefined || spec.y === undefined)) {
      throw patchError("invalid-value", i, `add ${id}: 新建 text 必须给出有限的 x 与 y`, [id]);
    }

    // Arrow / line endpoints are checked before the geometry is built: a
    // single-ended request has to state its own landing point, and a bad target
    // id must still be reported as a missing target rather than as missing
    // coordinates.
    const fromId = cls === "linear" && typeof spec.from === "string" && spec.from.trim() ? spec.from.trim() : null;
    const toId = cls === "linear" && typeof spec.to === "string" && spec.to.trim() ? spec.to.trim() : null;
    const checkTarget = (targetId, key) => {
      if (!targetId) return null;
      const target = findElement(targetId);
      if (!target || target.isDeleted) {
        throw patchError("missing-target", i, `add ${id}: ${key} 指向的元素 ${targetId} 不存在`, [targetId]);
      }
      if (isBoundLabel(target)) {
        throw patchError("unsupported-element", i, `add ${id}: ${key} 不能连到绑定文字 ${targetId}，请连到它的容器`, [targetId]);
      }
      const member = memberOf(target);
      if (member) {
        throw patchError("unsupported-group", i, `add ${id}: ${key} 指向${member}成员 ${targetId}，不建立这种联动`, [targetId]);
      }
      if (target.locked === true) {
        throw patchError("locked", i, `add ${id}: ${key} 指向锁定图元 ${targetId}`, [targetId]);
      }
      if (!PATCH_BIND_TARGET_TYPES.has(target.type)) {
        throw patchError(
          "unsupported-element",
          i,
          `add ${id}: ${key} 只能连到矩形/椭圆/菱形/便签（收到 ${target.type}）`,
          [targetId],
        );
      }
      if (!geometryIsFinite(target)) {
        throw patchError(
          "unsupported-relation",
          i,
          `add ${id}: ${key} 指向的 ${targetId} 坐标或尺寸不是有限数字，无法建立端点绑定`,
          [targetId],
        );
      }
      return target;
    };
    const fromTarget = checkTarget(fromId, "from");
    const toTarget = checkTarget(toId, "to");

    let el;
    try {
      el = expandElement(spec, undefined, undefined);
    } catch (err) {
      throw patchError("invalid-value", i, `add ${id}: ${err.message}`, [id]);
    }

    // Arrow / line endpoints: targets must be live, editable basic shapes.
    if (cls === "linear") {
      const bindTarget = (target) => {
        if (!target) return null;
        const copy = { ...target };
        put(target.id, copy);
        mark(target.id, "linked");
        return copy;
      };
      const fromEl = bindTarget(fromTarget);
      const toEl = bindTarget(toTarget);
      if (type === "arrow") {
        if (fromEl || toEl) {
          const index = new Map();
          if (fromEl) index.set(fromEl.id, fromEl);
          if (toEl) index.set(toEl.id, toEl);
          el.__from = fromId;
          el.__to = toId;
          el.__prev = null;
          bindArrows([el], index);
          delete el.__from;
          delete el.__to;
          delete el.__prev;
          resolveArrowGeometry(el, null, fromEl, toEl, originals);
        }
      } else if (!(Array.isArray(spec.pts) && spec.pts.length >= 2) && (fromEl || toEl)) {
        // A line is a static segment: geometry from from/to, no stored binding.
        resolveArrowGeometry(el, null, fromEl, toEl, originals);
      }
    }

    // Bound text, after the geometry it depends on is final.
    let labelEl = null;
    if (spec.label !== undefined) {
      const labelId = typeof spec.labelElementId === "string" ? spec.labelElementId.trim() : `${el.id}-t`;
      if (idExists(labelId)) throw patchError("id-conflict", i, `add ${id}: 标签文字 id「${labelId}」已经被占用`, [labelId]);
      const labelSpec = { id: el.id, label: spec.label, labelElementId: labelId };
      if (spec.lfs !== undefined) labelSpec.lfs = spec.lfs;
      if (spec.lff !== undefined) labelSpec.lff = spec.lff;
      if (spec.lc !== undefined) labelSpec.lc = spec.lc;
      if (cls === "linear") {
        if (spec.lp !== undefined) labelSpec.lp = spec.lp;
        labelEl = createLineLabel(labelSpec, el, undefined);
      } else {
        labelEl = createShapeLabel(labelSpec, el, undefined);
      }
    }

    const tail = topLayerKey();
    el.index = layerKeyOrReject(tail, null, i, `add ${id}`);
    put(el.id, el);
    mark(el.id, "direct");
    addedOrder.push(el.id);
    arrayOrder.push(el.id);
    if (labelEl) {
      labelEl.index = layerKeyOrReject(el.index, null, i, `add ${id} 的标签`);
      put(labelEl.id, labelEl);
      mark(labelEl.id, "linked");
      addedOrder.push(labelEl.id);
      arrayOrder.push(labelEl.id);
    }
  };

  /* ---- update ------------------------------------------------------------ */

  const checkSetValue = (key, value, el, i) => {
    const bad = (why) => patchError("invalid-value", i, `update ${el.id}: ${key} ${why}（收到 ${showValue(value)}）`, [el.id]);
    switch (key) {
      case "label":
        if (value === null) return null;
        if (typeof value !== "string" || !value.trim()) throw bad("必须是非空字符串，或 null 显式清空标签");
        return value;
      case "text":
        if (typeof value !== "string") throw bad("必须是字符串");
        return value;
      case "s":
      case "lc":
      case "bg":
        if (typeof value !== "string" || !value.trim()) throw bad("必须是非空的颜色字符串");
        if (key === "bg" && el.type === "stickynote" && value === "transparent") throw bad("便签不能是 transparent（便签始终有实底）");
        return value;
      case "fs":
      case "lfs":
        if (!isFiniteNumber(value) || value <= 0 || value > 512) throw bad("必须是 0–512 之间（不含 0）的有限数字");
        return value;
      case "ff":
      case "lff":
        if (!isFiniteNumber(value) || !Number.isInteger(value) || value < 1 || value > 10) throw bad("必须是 1–10 的整数字体族 id");
        return value;
      case "op":
        if (!isFiniteNumber(value) || value < 0 || value > 100) throw bad("必须是 0–100 的有限数字");
        return value;
      case "clean":
        if (typeof value !== "boolean") throw bad("必须是布尔值");
        return value;
      case "lp":
        if (!isFiniteNumber(value) || value < 0 || value > 1) throw bad("必须是 0–1 的有限数字");
        return value;
      case "dash":
        if (!["solid", "dashed", "dotted"].includes(value)) throw bad('必须是 "solid"、"dashed" 或 "dotted"');
        return value;
      case "head":
      case "startHead":
        if (typeof value !== "string") throw bad('必须是字符串（无箭头写 "none"）');
        try {
          return arrowheadFromSpec(value, el.id, key);
        } catch (err) {
          throw patchError("invalid-value", i, err.message, [el.id]);
        }
      default:
        throw patchError("invalid-field", i, `update ${el.id}: 字段「${key}」不在可改白名单里`, [el.id]);
    }
  };

  const opUpdate = (op, i) => {
    if (!isPlainObject(op.set)) {
      throw patchError("invalid-op", i, "update: 需要 set 对象", typeof op.id === "string" ? [op.id] : []);
    }
    const el = requireTarget(op.id, i, "update");
    const cls = fieldClass(el.type);
    const allowed = UPDATE_FIELDS[cls];
    const keys = Object.keys(op.set);
    for (const key of keys) {
      if (!allowed.has(key)) {
        throw patchError("invalid-field", i, `update ${el.id}: ${el.type} 不允许改字段「${key}」`, [el.id]);
      }
    }
    const values = {};
    for (const key of keys) values[key] = checkSetValue(key, op.set[key], el, i);

    const label = findBoundText(el.id);
    const clearingLabel = values.label === null;
    const styleKeys = LABEL_STYLE_KEYS.filter((k) => k in values && k !== "label");
    if (clearingLabel && styleKeys.length) {
      throw patchError("invalid-value", i, `update ${el.id}: label:null 清空标签时不能再改 ${styleKeys.join("/")}`, [el.id]);
    }
    if (cls !== "text" && !label && !clearingLabel) {
      if (styleKeys.length && values.label === undefined) {
        throw patchError("invalid-field", i, `update ${el.id}: 这个 ${el.type} 还没有标签，改 ${styleKeys.join("/")} 前先给 label`, [el.id]);
      }
    }

    const next = { ...el };
    const apply = (prop, value) => {
      if (!deepEqual(next[prop], value)) next[prop] = value;
    };
    // Geometry derived from this element (text box, label placement, sticky fit)
    // needs stored coordinates it can actually compute with.
    const assertGeometry = () => {
      if (geometryIsFinite(el)) return;
      throw patchError("unsupported-relation", i, `update ${el.id}: 坐标或尺寸不是有限数字，无法重算尺寸或标签`, [el.id]);
    };
    if (values.s !== undefined) apply("strokeColor", values.s);
    if (values.bg !== undefined) apply("backgroundColor", values.bg);
    if (values.op !== undefined) apply("opacity", values.op);
    if (values.clean === true) apply("roughness", 0);

    if (cls === "text") {
      if (values.fs !== undefined) apply("fontSize", values.fs);
      if (values.ff !== undefined) apply("fontFamily", values.ff);
      // Compact reads may echo rendered line breaks. Only a real edit should
      // replace the unwrapped source or discard a manually sized text box.
      const original = typeof el.originalText === "string" ? el.originalText : (el.text ?? "");
      const textChanged = values.text !== undefined && values.text !== el.text && values.text !== original;
      if (textChanged || (values.fs !== undefined && values.fs !== el.fontSize)) {
        assertGeometry();
        const source = textChanged ? values.text : original;
        const fixedWidth = el.autoResize === false && isFiniteNumber(el.width) && el.width > 0 ? el.width : undefined;
        const layout = layoutStandaloneText(source, {
          fontSize: values.fs ?? (isFiniteNumber(el.fontSize) ? el.fontSize : 20),
          lineHeight: isFiniteNumber(el.lineHeight) ? el.lineHeight : 1.25,
          width: fixedWidth,
        });
        apply("originalText", layout.originalText);
        apply("text", layout.text);
        apply("width", layout.width);
        apply("height", layout.height);
      }
    }
    if (cls === "linear") {
      if (values.dash !== undefined) apply("strokeStyle", values.dash);
      if (values.head !== undefined) apply("endArrowhead", values.head);
      if (values.startHead !== undefined) apply("startArrowhead", values.startHead);
    }
    // Put the copy in first: a brand-new label is slotted above this container,
    // which is read back out of the live layer sequence.
    put(el.id, next);
    mark(el.id, "direct");

    // Clear first: `label: null` releases the bound text without re-deriving any
    // geometry. A grown sticky note keeps its height and bound arrows stay where
    // they are, so nothing that depends on this element can drift.
    if (clearingLabel) {
      if (label) {
        assertModifiable(label, i, "update");
        unregisterTextFromShape(next, label.id);
        put(label.id, { ...label, isDeleted: true });
        mark(label.id, "removed");
      }
      return;
    }
    // Geometry is derived from the container below (label placement, sticky fit).
    const touchesLabel =
      values.label !== undefined ||
      values.lfs !== undefined ||
      values.lff !== undefined ||
      values.lc !== undefined ||
      values.lp !== undefined ||
      (el.type === "stickynote" && values.s !== undefined && !!label);
    if (touchesLabel) {
      assertGeometry();
      if (label) assertModifiable(label, i, "update");
      const source = values.label ?? (label ? (label.originalText ?? label.text) : null);
      if (source === null) {
        throw patchError("invalid-field", i, `update ${el.id}: 这个 ${el.type} 还没有标签`, [el.id]);
      }
      // A label cleared earlier left its tombstone under the conventional id. It
      // is revived rather than reported as an id conflict, so clear → label again
      // works across patches; only a live or foreign holder of that id conflicts.
      const tomb = label ? null : findElement(`${el.id}-t`);
      const revived =
        tomb && tomb.isDeleted === true && tomb.type === "text" && tomb.containerId === el.id ? tomb : null;
      if (!label && !revived && idExists(`${el.id}-t`)) {
        throw patchError("id-conflict", i, `update ${el.id}: 要新建的标签文字 id「${el.id}-t」已经被占用`, [`${el.id}-t`]);
      }
      const previous = label ?? (revived ? withoutDeleted(revived) : undefined);
      const labelSpec = { id: el.id, label: source };
      if (values.lfs !== undefined) labelSpec.lfs = values.lfs;
      if (values.lff !== undefined) labelSpec.lff = values.lff;
      const lcValue = values.lc ?? (el.type === "stickynote" && values.s !== undefined ? values.s : undefined);
      if (lcValue !== undefined) labelSpec.lc = lcValue;
      let labelEl;
      if (cls === "linear") {
        const lp =
          values.lp !== undefined
            ? values.lp
            : previous && isFiniteNumber(previous.labelPosition)
              ? previous.labelPosition
              : undefined;
        if (lp !== undefined) labelSpec.lp = lp;
        labelEl = createLineLabel(labelSpec, next, previous);
      } else {
        labelEl = createShapeLabel(labelSpec, next, previous);
      }
      if (label) restoreLabelIndex(labelEl, label);
      else if (revived && slotAbove(el.id, revived.index)) restoreLabelIndex(labelEl, revived);
      else labelEl.index = freshLabelIndex(el.id, i, `update ${el.id} 的${revived ? "恢复" : "新"}标签`);
      put(labelEl.id, labelEl);
      // A label cleared earlier in this same batch is live again, not removed.
      if (revived && marks.get(labelEl.id) === "removed") marks.set(labelEl.id, "linked");
      else mark(labelEl.id, "linked");
      if (!label) {
        // A label rebuilt over nothing has to join the scene arrays too, or the
        // container's `boundElements` registers a text that is not in the scene at
        // all (`bound-element-missing`). It sits directly above its container —
        // the slot its layer key was just chosen for. A revived tombstone is
        // already in the arrays; it may only need to move to that slot.
        if (!revived) addedOrder.push(labelEl.id);
        const labelPos = arrayOrder.indexOf(labelEl.id);
        if (labelPos === -1) {
          const hostPos = arrayOrder.indexOf(el.id);
          arrayOrder.splice(hostPos === -1 ? arrayOrder.length : hostPos + 1, 0, labelEl.id);
        } else if (labelPos !== arrayOrder.indexOf(el.id) + 1) {
          arrayOrder.splice(labelPos, 1);
          arrayOrder.splice(arrayOrder.indexOf(el.id) + 1, 0, labelEl.id);
        }
      }
    }

    // A sticky note grows to fit a longer label (`fitStickyText` raises its
    // height). Arrows bound to it anchor on its outline, so they are re-derived
    // here the way `resize` does; without this the arrowhead stays where the note
    // used to end and ends up inside the note, while the same edit through a full
    // rewrite already moves it. `Object.is`: a stored NaN size did not change,
    // and it must not drag unrelated arrows into a refresh either.
    if (cls === "shape" && (!Object.is(next.width, el.width) || !Object.is(next.height, el.height))) {
      refreshArrowsBoundTo(el.id, i, `update ${el.id} `);
    }
  };

  /* ---- remove ------------------------------------------------------------ */

  const opRemove = (op, i) => {
    const el = requireTarget(op.id, i, "remove");
    const label = findBoundText(el.id);
    if (label) assertModifiable(label, i, "remove");
    const arrows = currentLiveBoundArrows(el.id);
    for (const arrow of arrows) {
      assertModifiable(arrow, i, "remove");
      if (isComplexLinear(arrow)) {
        throw patchError(
          "unsupported-relation",
          i,
          `remove ${el.id}: 关联箭头 ${arrow.id} 是多段折线，解除端点绑定首版不处理`,
          [arrow.id],
        );
      }
    }

    // The arrows stay; only the endpoints that pointed at the removed element
    // are released, and their geometry is left exactly where it was.
    for (const arrow of arrows) {
      const copy = { ...arrow };
      if (copy.startBinding && copy.startBinding.elementId === el.id) copy.startBinding = null;
      if (copy.endBinding && copy.endBinding.elementId === el.id) copy.endBinding = null;
      put(arrow.id, copy);
      mark(arrow.id, "linked");
    }

    const tombstone = (target) => {
      put(target.id, { ...target, isDeleted: true });
      mark(target.id, "removed");
    };
    tombstone(el);
    if (label) tombstone(label);

    // Clearing the board is not a patch. Remember the op that emptied it; the
    // batch is only refused if nothing later in it puts a live element back.
    if (emptiedAt === null && currentLiveCount() === 0) emptiedAt = i;
  };

  /* ---- move -------------------------------------------------------------- */

  const opMove = (op, i) => {
    if (op.x === undefined || op.y === undefined) {
      throw patchError("invalid-op", i, "move: 需要绝对坐标 x 与 y", typeof op.id === "string" ? [op.id] : []);
    }
    const el = requireTarget(op.id, i, "move");
    if (!isFiniteNumber(op.x) || !isFiniteNumber(op.y)) {
      throw patchError("invalid-value", i, `move ${el.id}: x 与 y 必须是有限数字（收到 ${showValue(op.x)}, ${showValue(op.y)}）`, [el.id]);
    }
    if (el.type === "arrow" && (el.startBinding || el.endBinding)) {
      throw patchError(
        "unsupported-relation",
        i,
        `move ${el.id}: 已绑定端点的箭头，位置由绑定决定；改绑用 bind，移动请移动它连着的形状`,
        [el.id],
      );
    }
    if (!isFiniteNumber(el.x) || !isFiniteNumber(el.y)) {
      throw patchError("invalid-value", i, `move ${el.id}: 目标现有坐标不是有限数字，无法移动`, [el.id]);
    }
    const dx = op.x - el.x;
    const dy = op.y - el.y;
    if (dx === 0 && dy === 0) return;

    put(el.id, { ...el, x: op.x, y: op.y });
    mark(el.id, "direct");

    const label = findBoundText(el.id);
    if (label) {
      assertModifiable(label, i, "move");
      put(label.id, { ...label, x: label.x + dx, y: label.y + dy });
      mark(label.id, "linked");
    }
    if (el.type !== "arrow" && el.type !== "line") refreshArrowsBoundTo(el.id, i, `move ${el.id} `);
  };

  /* ---- resize ------------------------------------------------------------ */

  const opResize = (op, i) => {
    if (op.w === undefined || op.h === undefined) {
      throw patchError("invalid-op", i, "resize: 需要 w 与 h", typeof op.id === "string" ? [op.id] : []);
    }
    const el = requireTarget(op.id, i, "resize");
    if (!RESIZE_TYPES.has(el.type)) {
      throw patchError(
        "unsupported-element",
        i,
        `resize: ${el.type} 不支持缩放（首版只支持矩形/椭圆/菱形/便签，固定左上角）`,
        [el.id],
      );
    }
    if (!isFiniteNumber(op.w) || !isFiniteNumber(op.h) || !(op.w > 0) || !(op.h > 0)) {
      throw patchError("invalid-value", i, `resize ${el.id}: w 与 h 必须是正有限数字（收到 ${showValue(op.w)}, ${showValue(op.h)}）`, [el.id]);
    }
    const angle = isFiniteNumber(el.angle) ? el.angle : 0;
    if (angle !== 0) {
      throw patchError("unsupported-relation", i, `resize ${el.id}: 只支持未旋转的形状（angle=${angle}）`, [el.id]);
    }
    if (!isFiniteNumber(el.width) || !isFiniteNumber(el.height)) {
      throw patchError("invalid-value", i, `resize ${el.id}: 目标现有尺寸不是有限数字，无法缩放`, [el.id]);
    }

    const next = { ...el, width: op.w, height: op.h };
    if (el.type === "stickynote") {
      // Upstream sticky-note invariants: at least 75×75 and baseHeight <= height.
      next.width = Math.max(op.w, STICKY_NOTE_MIN_SIZE);
      next.height = Math.max(op.h, STICKY_NOTE_MIN_SIZE);
      const oldBase = isFiniteNumber(el.baseHeight) ? el.baseHeight : next.height;
      next.baseHeight = Math.min(Math.max(oldBase, STICKY_NOTE_MIN_SIZE), next.height);
    }

    const unchanged = next.width === el.width && next.height === el.height && next.baseHeight === el.baseHeight;
    if (unchanged) {
      put(el.id, next);
      mark(el.id, "direct");
      return;
    }

    const label = findBoundText(el.id);
    if (label) {
      assertModifiable(label, i, "resize");
      const text = createShapeLabel(
        { id: el.id, label: label.originalText ?? label.text },
        next,
        label,
        { relayout: true },
      );
      restoreLabelIndex(text, label);
      put(label.id, text);
      mark(label.id, "linked");
    }
    put(el.id, next);
    mark(el.id, "direct");
    refreshArrowsBoundTo(el.id, i, `resize ${el.id} `);
  };

  /* ---- reorder ----------------------------------------------------------- */

  const opReorder = (op, i) => {
    const hasBefore = op.beforeId !== undefined;
    const hasAfter = op.afterId !== undefined;
    if (hasBefore === hasAfter) {
      throw patchError("invalid-op", i, "reorder: beforeId 与 afterId 必须二选一", typeof op.id === "string" ? [op.id] : []);
    }
    const key = hasBefore ? "beforeId" : "afterId";
    const refId = op[key];
    if (typeof refId !== "string" || !refId.trim()) {
      throw patchError("invalid-op", i, `reorder: ${key} 必须是元素 id 字符串`, typeof op.id === "string" ? [op.id] : []);
    }
    const el = requireTarget(op.id, i, "reorder");
    if (refId === el.id) throw patchError("invalid-op", i, `reorder: 不能相对自己调整图层（${el.id}）`, [el.id]);
    const ref = findElement(refId);
    if (!ref || ref.isDeleted) throw patchError("missing-target", i, `reorder: 找不到参照图元 ${refId}`, [refId]);
    if (isBoundLabel(ref)) {
      throw patchError(
        "unsupported-element",
        i,
        `reorder: 参照图元 ${refId} 是绑定文字，请用它的容器 ${ref.containerId} 作参照`,
        [refId],
      );
    }

    // Layer order is bottom -> top; `beforeId` is the layer directly below it,
    // `afterId` the layer directly above it.
    const seq = layerOrder(currentLive());
    const followers = seq.filter((x) => x.type === "text" && x.containerId === el.id);
    for (const follower of followers) assertModifiable(follower, i, "reorder");
    const moveIds = new Set([el.id, ...followers.map((f) => f.id)]);
    const rest = seq.filter((x) => !moveIds.has(x.id));
    const refPos = rest.findIndex((x) => x.id === refId);
    if (refPos === -1) throw patchError("invalid-op", i, `reorder: 参照图元 ${refId} 不在当前图层序列里`, [refId]);
    let pos = hasBefore ? refPos : refPos + 1;
    if (hasAfter) {
      // The reference's own label sits directly above it; `afterId` means above both.
      while (pos < rest.length && rest[pos].type === "text" && rest[pos].containerId === refId) pos += 1;
    }
    const newSeq = [...rest.slice(0, pos), el, ...followers, ...rest.slice(pos)];
    if (newSeq.length === seq.length && newSeq.every((x, k) => x.id === seq[k].id)) return;

    const groupSize = 1 + followers.length;
    const lowerEl = pos > 0 ? rest[pos - 1] : null;
    const upperEl = pos < rest.length ? rest[pos] : null;
    const lower = lowerEl ? lowerEl.index : null;
    const upper = upperEl ? upperEl.index : null;
    if (lower !== null && !isLegalOrderKey(lower)) {
      throw patchError("invalid-layer", i, `reorder ${el.id}: 下方邻居 ${lowerEl.id} 的 index 不合法，无法定位新图层`, [lowerEl.id]);
    }
    if (upper !== null && !isLegalOrderKey(upper)) {
      throw patchError("invalid-layer", i, `reorder ${el.id}: 上方邻居 ${upperEl.id} 的 index 不合法，无法定位新图层`, [upperEl.id]);
    }
    let keys;
    try {
      keys = layerKeysBetween(lower, upper, groupSize);
    } catch (err) {
      throw patchError("invalid-layer", i, `reorder ${el.id}: 无法在两个图层之间分配 index（${err.message}）`, [el.id]);
    }
    put(el.id, { ...el, index: keys[0] });
    mark(el.id, "direct");
    followers.forEach((follower, k) => {
      put(follower.id, { ...follower, index: keys[k + 1] });
      mark(follower.id, "linked");
    });

    // Keep the output array in layer order too: move the id (and its label) to
    // the same slot `newSeq` put it in.
    const keep = arrayOrder.filter((id) => !moveIds.has(id));
    let insertAt;
    if (hasBefore) {
      insertAt = keep.indexOf(refId);
    } else {
      insertAt = keep.indexOf(refId) + 1;
      while (insertAt < keep.length) {
        const after = findElement(keep[insertAt]);
        if (after && after.type === "text" && after.containerId === refId) insertAt += 1;
        else break;
      }
    }
    arrayOrder.length = 0;
    arrayOrder.push(...keep.slice(0, insertAt), el.id, ...followers.map((f) => f.id), ...keep.slice(insertAt));
  };

  /* ---- bind -------------------------------------------------------------- */

  const opBind = (op, i) => {
    const el = requireTarget(op.id, i, "bind");
    if (el.type !== "arrow") {
      const hint = el.type === "line" ? '；固定线段 line 不能绑定，要跟随节点的连线请用 arrow 加 head: "none"' : "";
      throw patchError("unsupported-element", i, `bind: ${el.type} 不能绑定端点${hint}`, [el.id]);
    }
    if (op.end !== "start" && op.end !== "end") {
      throw patchError("invalid-op", i, `bind ${el.id}: end 必须是 "start" 或 "end"`, [el.id]);
    }
    if (op.targetId !== null && (typeof op.targetId !== "string" || !op.targetId.trim())) {
      throw patchError("invalid-op", i, `bind ${el.id}: targetId 必须是元素 id 字符串，或 null 表示显式解绑`, [el.id]);
    }
    assertArrowLinkage(el, i, "bind", `改绑箭头 ${el.id} `);
    const bindingKey = op.end === "start" ? "startBinding" : "endBinding";
    const current = el[bindingKey];
    const currentId = isPlainObject(current) ? current.elementId : null;

    // Explicit unbind: release the endpoint where it is, geometry untouched.
    if (op.targetId === null) {
      if (!current) return;
      if (currentId) {
        const old = findElement(currentId);
        if (old && !old.isDeleted) {
          assertModifiable(old, i, "bind");
          const oldCopy = { ...old };
          unregisterArrowFromShape(oldCopy, el.id);
          put(old.id, oldCopy);
          mark(old.id, "linked");
        }
      }
      put(el.id, { ...el, [bindingKey]: null });
      mark(el.id, "direct");
      return;
    }

    const targetId = op.targetId;
    const target = findElement(targetId);
    if (!target || target.isDeleted) {
      throw patchError("missing-target", i, `bind ${el.id}: 找不到绑定目标 ${targetId}`, [targetId]);
    }
    if (isBoundLabel(target)) {
      throw patchError("unsupported-element", i, `bind ${el.id}: ${targetId} 是绑定文字，不能作为绑定目标`, [targetId]);
    }
    if (!PATCH_BIND_TARGET_TYPES.has(target.type)) {
      throw patchError(
        "unsupported-element",
        i,
        `bind ${el.id}: ${target.type} 不能作为绑定目标（首版只支持矩形/椭圆/菱形/便签）`,
        [targetId],
      );
    }
    assertModifiable(target, i, "bind");
    if (currentId === targetId) return; // already bound there: keep the stored anchor verbatim
    if (!geometryIsFinite(target)) {
      throw patchError(
        "unsupported-relation",
        i,
        `bind ${el.id}: 绑定目标 ${targetId} 的坐标或尺寸不是有限数字，无法计算端点`,
        [targetId],
      );
    }

    // A new anchor aims at the other end's target centre, or at the arrow's own
    // far endpoint when that end is free — the same rule `bindArrows` uses.
    const otherKey = op.end === "start" ? "endBinding" : "startBinding";
    const otherBinding = el[otherKey];
    const otherTarget = isPlainObject(otherBinding) ? findElement(otherBinding.elementId) : null;
    const otherLive = otherTarget && !otherTarget.isDeleted ? otherTarget : null;
    const aim = otherLive ? center(otherLive) : farEndPoint(el, op.end === "start");
    const newBinding = bindingFor(target, aim);

    if (currentId && currentId !== targetId) {
      const old = findElement(currentId);
      if (old && !old.isDeleted) {
        assertModifiable(old, i, "bind");
        const oldCopy = { ...old };
        unregisterArrowFromShape(oldCopy, el.id);
        put(old.id, oldCopy);
        mark(old.id, "linked");
      }
    }
    const targetCopy = { ...target };
    registerArrowOnShape(targetCopy, el.id);
    put(target.id, targetCopy);
    mark(target.id, "linked");

    const copy = { ...el, [bindingKey]: newBinding };
    const fromEl = copy.startBinding ? findElement(copy.startBinding.elementId) : null;
    const toEl = copy.endBinding ? findElement(copy.endBinding.elementId) : null;
    resolveArrowGeometry(copy, el, fromEl, toEl, originals);
    put(el.id, copy);
    mark(el.id, "direct");

    const label = findBoundText(el.id);
    if (label) {
      assertModifiable(label, i, "bind");
      const labelCopy = { ...label };
      positionLineLabel(copy, labelCopy);
      put(label.id, labelCopy);
      mark(label.id, "linked");
    }
  };

  /* ---- run the batch ------------------------------------------------------ */

  const handlers = {
    add: opAdd,
    update: opUpdate,
    remove: opRemove,
    move: opMove,
    resize: opResize,
    reorder: opReorder,
    bind: opBind,
  };

  ops.forEach((op, i) => {
    if (!isPlainObject(op)) throw patchError("invalid-op", i, "每个操作必须是对象");
    // `Object.hasOwn`: `op.op = "constructor"` or "toString" used to reach a
    // prototype member instead of being refused as an unknown operation.
    if (typeof op.op !== "string" || !Object.hasOwn(handlers, op.op)) {
      throw patchError("invalid-op", i, `不认识的操作 ${showValue(op.op)}（可用：add、update、remove、move、resize、reorder、bind）`);
    }
    handlers[op.op](op, i);
  });

  /* ---- assemble the next scene ------------------------------------------- */

  // What actually changed. A working copy whose content equals the original
  // (only `version`/`versionNonce`/`updated` differ) is not a change: the op
  // restated a value the element already had.
  const changed = new Set();
  for (const [id, el] of work) {
    const original = originals.get(id);
    if (!original) {
      changed.add(id);
      continue;
    }
    if (!deepEqual(original, el, true)) changed.add(id);
  }

  const removedIds = markOrder.filter((id) => marks.get(id) === "removed");
  const removedSet = new Set(removedIds);
  // A title edit leaves the container's own fields exactly as they were: what
  // changed is its bound text. The receipt still names the container the caller
  // addressed (`changedIds`) and the text that really moved (`affectedIds`),
  // while `version` only goes up on objects whose fields changed.
  const reported = new Set(changed);
  for (const id of markOrder) {
    if (marks.get(id) !== "direct" || changed.has(id)) continue;
    const label = findBoundText(id);
    if (label && changed.has(label.id)) reported.add(id);
  }
  const changedIds = [];
  const affectedIds = [];
  for (const id of markOrder) {
    const kind = marks.get(id);
    if (kind === "removed" || removedSet.has(id) || !reported.has(id)) continue;
    if (kind === "direct") changedIds.push(id);
    else affectedIds.push(id);
  }
  for (const id of changed) {
    if (marks.has(id) || removedSet.has(id) || changedIds.includes(id)) continue;
    affectedIds.push(id);
  }

  const finalById = new Map();
  for (const [id, el] of work) {
    const original = originals.get(id);
    // Last line of defence: JSON turns NaN/Infinity into `null`, so a patch that
    // would write one is refused whole. A value the element already stored is
    // not something this batch introduced, and is left alone.
    if (hasNonFinite(el) && !(original && hasNonFinite(original))) {
      throw patchError("self-check-failed", null, `这批补丁会在图元 ${id} 上写入非有限数字（NaN/Infinity），已整批拒绝；先回读核对原图元几何`, [id]);
    }
    if (!original) finalById.set(id, el);
    else if (changed.has(id)) finalById.set(id, bumpElementVersion(el));
    else finalById.set(id, original);
  }
  const nextElements = arrayOrder.map((id) => finalById.get(id) ?? originals.get(id) ?? null).filter(Boolean);

  /* ---- post-conditions: nothing new may be broken -------------------------- */

  if (emptiedAt !== null && !nextElements.some(isLive)) {
    throw patchError("empty-result", emptiedAt, "remove: 这批操作会把画板清空；清空整板不走补丁");
  }

  const newLayer = newEntries(layerProblems(nextElements), layerProblems(elements));
  if (newLayer.length) {
    throw patchError("self-check-failed", null, `这批补丁会引入新的图层问题：${newLayer.join("、")}`, newLayer);
  }
  const newBindings = newEntries(bindingProblems(nextElements), bindingProblems(elements));
  if (newBindings.length) {
    throw patchError("self-check-failed", null, `这批补丁会引入新的绑定问题：${newBindings.join("、")}`, newBindings);
  }
  // One uncapped `checkScene` of the candidate scene; it is also handed back as
  // `health` so the protocol layer can report warnings without running the check
  // again. The scene it replaces is only checked when the candidate has errors
  // at all: with none, nothing can be *newly* broken, and the common case pays
  // for one pass instead of two.
  const health = checkScene(nextElements, { uncapped: true });
  if (health.errors > 0) {
    const newErrors = newEntries(errorSet(health), errorSet(checkScene(elements, { uncapped: true })));
    if (newErrors.length) {
      throw patchError("self-check-failed", null, `这批补丁会引入新的结构错误：${newErrors.join("、")}`, newErrors);
    }
  }

  return { elements: nextElements, changedIds, affectedIds, removedIds, health };
}
