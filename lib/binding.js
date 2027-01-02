/**
 * Binding: arrows to shapes, labels inside shapes, and labels riding lines.
 *
 * The compact format the model writes never mentions anchors or bindings at all:
 *   - a shape carries `label: "输入手机号"` and gets a bound text element;
 *   - an arrow carries `from: "a", to: "b"` and gets both endpoints bound.
 *
 * ## Two binding schemas
 *
 * `@excalidraw/excalidraw@0.18.0-6917251` stores a bound arrow endpoint as a
 * *fixed point* anchor (upstream `FixedPointBinding`):
 *
 *   { elementId, fixedPoint: [ratioX, ratioY], mode: "inside" | "orbit" | "skip" }
 *
 * `fixedPoint` is a ratio of the target's box (0.5,1 = bottom centre). `orbit`
 * keeps the endpoint on the target's outline (offset by the binding gap),
 * `inside` puts it on the fixed point itself. The old schema
 * (`{ elementId, focus, gap }`) is still accepted by upstream `restoreElements`,
 * which migrates it to v2 using the arrow's current endpoint geometry. This
 * module therefore:
 *   - creates **v2** anchors for every new or retargeted end;
 *   - keeps an end's existing anchor verbatim when the end did not change —
 *     including v2 `fixedPoint`/`mode`, fields this version does not know, and
 *     legacy `focus`/`gap` (left for Excalidraw's own migration);
 *   - computes the arrow's coordinates from those anchors so the stored
 *     geometry and the anchor agree.
 *
 * The geometry here is still an approximation of upstream's intersection
 * math, but it is derived from the same quantities (fixed point, direction to
 * the other end, binding gap = 5 + strokeWidth / 2).
 */

/** Excalidraw's `getBindingGap`: the gap between arrowhead and outline. */
export function bindingGap(shape) {
  const sw = Number(shape?.strokeWidth);
  return 5 + (Number.isFinite(sw) ? sw : 2) / 2;
}

/**
 * Element types Excalidraw lets an arrow bind to (`ExcalidrawBindableElement`).
 * `arrow` and `line` are not on the list — a line is a static segment and an
 * arrow that points at another arrow has nothing to follow.
 */
export const BINDABLE_TYPES = new Set([
  "rectangle",
  "stickynote",
  "diamond",
  "ellipse",
  "text",
  "image",
  "iframe",
  "embeddable",
  "frame",
  "magicframe",
]);

export const isBindable = (el) => !!el && BINDABLE_TYPES.has(el.type);

/** `BindMode` values a v2 binding may carry. */
export const BIND_MODES = new Set(["inside", "orbit", "skip"]);

const pt = (x, y) => ({ x, y });

/**
 * A finite number, or `fallback`. Stored scene data can carry NaN/Infinity from
 * an outside write; every coordinate below is built through this, so no anchor,
 * endpoint or label position comes back non-finite (JSON turns NaN into `null`).
 */
const num = (value, fallback = 0) => (typeof value === "number" && Number.isFinite(value) ? value : fallback);
const isPoint = (p) => Number.isFinite(p?.x) && Number.isFinite(p?.y);

/** A shape's box with finite fields plus the centre and half-extents the math needs. */
function boxOf(shape) {
  const x = num(shape?.x);
  const y = num(shape?.y);
  const w = num(shape?.width);
  const h = num(shape?.height);
  return { x, y, w, h, a: w / 2, b: h / 2, cx: x + w / 2, cy: y + h / 2 };
}

function center(el) {
  const box = boxOf(el);
  return pt(box.cx, box.cy);
}

function shapeAngle(el) {
  const angle = Number(el?.angle);
  return Number.isFinite(angle) ? angle : 0;
}

function rotateAround(cx, cy, x, y, angle) {
  const cos = Math.cos(angle);
  const sin = Math.sin(angle);
  const dx = x - cx;
  const dy = y - cy;
  return pt(cx + dx * cos - dy * sin, cy + dx * sin + dy * cos);
}

/** World point -> the shape's own axis-aligned frame (rotated around its centre). */
function worldToLocal(box, angle, p) {
  if (!angle) return pt(p.x, p.y);
  return rotateAround(box.cx, box.cy, p.x, p.y, -angle);
}

/** Shape-local point -> world coordinates. */
function localToWorld(box, angle, p) {
  if (!angle) return pt(p.x, p.y);
  return rotateAround(box.cx, box.cy, p.x, p.y, angle);
}

/**
 * Upstream `isFixedPoint`: a two-element array of finite numbers.
 */
export function isFixedPoint(value) {
  return (
    Array.isArray(value) &&
    value.length === 2 &&
    value.every((coord) => typeof coord === "number" && Number.isFinite(coord))
  );
}

const FIXED_POINT_BOUND = 10;
const FIXED_POINT_EPSILON = 0.0001;

/**
 * Upstream `normalizeFixedPoint`: clamp to ±10 and never return a precise 0.5
 * (0.5 makes the arrow-heading calculation jump on floating-point noise).
 */
export function normalizeFixedPoint(value) {
  if (!isFixedPoint(value)) return [0.5001, 0.5001];
  const clamped = value.map((ratio) =>
    Math.max(-FIXED_POINT_BOUND, Math.min(FIXED_POINT_BOUND, ratio)),
  );
  if (
    Math.abs(clamped[0] - 0.5) < FIXED_POINT_EPSILON ||
    Math.abs(clamped[1] - 0.5) < FIXED_POINT_EPSILON
  ) {
    return clamped.map((ratio) =>
      Math.abs(ratio - 0.5) < FIXED_POINT_EPSILON ? 0.5001 : ratio,
    );
  }
  return clamped;
}


/**
 * The unit direction from a shape's centre toward a local point, or null when
 * that point is the centre itself (nothing to aim at).
 */
function unitFromCentre(box, localPoint) {
  const dx = localPoint.x - box.cx;
  const dy = localPoint.y - box.cy;
  const len = Math.hypot(dx, dy);
  if (len < 1e-6) return null;
  return pt(dx / len, dy / len);
}

/** Where an aim point sits in the shape's local frame; a non-finite point aims at the centre. */
function localAim(box, angle, toward) {
  return worldToLocal(box, angle, isPoint(toward) ? toward : pt(box.cx, box.cy));
}

/**
 * Exported: the point where an arrow visually meets a shape, offset by the gap.
 *
 * Solved per shape type, because the bounding-box shortcut overshoots badly on an
 * ellipse: aiming straight down a 180x66 ellipse, the box edge sits ~19px beyond
 * the curve, which reads as a detached arrow with a visible gap.
 */
export function edgeAnchor(shape, toward) {
  const box = boxOf(shape);
  const angle = shapeAngle(shape);
  const d = unitFromCentre(box, localAim(box, angle, toward));
  if (!d) return localToWorld(box, angle, pt(box.cx, box.cy));
  const reach = outlineReach(box, shape.type, d) + bindingGap(shape);
  return localToWorld(box, angle, pt(box.cx + d.x * reach, box.cy + d.y * reach));
}

/**
 * The `fixedPoint` ratio for an arrow that aims at `toward` from `shape`'s
 * centre: where that ray leaves the shape's box, expressed as the ratio
 * upstream multiplies width/height by. Always normalised, so it is a valid
 * anchor as-is.
 */
export function fixedPointFor(shape, toward) {
  const box = boxOf(shape);
  if (!(box.w > 0) || !(box.h > 0)) return normalizeFixedPoint([0.5, 0.5]);
  const d = unitFromCentre(box, localAim(box, shapeAngle(shape), toward));
  if (!d) return normalizeFixedPoint([0.5, 0.5]);
  const t = outlineReach(box, shape.type, d);
  return normalizeFixedPoint([0.5 + (d.x * t) / (2 * box.a), 0.5 + (d.y * t) / (2 * box.b)]);
}

/** A brand-new v2 anchor: orbit from the fixed point, arrowhead on the outline. */
export function bindingFor(shape, toward) {
  return { elementId: shape.id, fixedPoint: fixedPointFor(shape, toward), mode: "orbit" };
}

/**
 * A binding's fixed point in global (unrotated) coordinates, or `null` when
 * the binding is legacy v1 / malformed and carries no usable ratio.
 */
export function fixedPointPoint(shape, binding) {
  if (!binding || typeof binding !== "object") return null;
  // A truthy `mode` is what upstream's restore reads as a v2 anchor.
  if (!binding.mode) return null;
  if (!isFixedPoint(binding.fixedPoint)) return null;
  const [fx, fy] = normalizeFixedPoint(binding.fixedPoint);
  const box = boxOf(shape);
  const local = pt(box.x + box.w * fx, box.y + box.h * fy);
  return localToWorld(box, shapeAngle(shape), local);
}

function insideShape(box, type, p) {
  if (!(box.a > 0) || !(box.b > 0)) return false;
  const u = (p.x - box.cx) / box.a;
  const v = (p.y - box.cy) / box.b;
  if (type === "ellipse") return u * u + v * v <= 1 + 1e-9;
  if (type === "diamond") return Math.abs(u) + Math.abs(v) <= 1 + 1e-9;
  return Math.abs(u) <= 1 + 1e-9 && Math.abs(v) <= 1 + 1e-9;
}

/**
 * The one ray/shape intersection this module uses. Where the ray from `from`
 * along direction `d` — both in the shape's own axis-aligned frame — leaves the
 * shape, as a non-negative distance from `from` (0 when it starts on the
 * outline heading out). Per type: an ellipse solved as a quadratic, a diamond
 * and a box as the nearest face hit.
 */
function rayExit(box, type, from, d) {
  if (!(box.a > 0) || !(box.b > 0)) return 0;
  const { a, b, cx, cy } = box;

  if (type === "ellipse") {
    // From the centre (B = 0) the positive root is the closed form 1/sqrt(A).
    if (from.x === cx && from.y === cy) return 1 / Math.sqrt((d.x / a) ** 2 + (d.y / b) ** 2);
    const ux = (from.x - cx) / a;
    const uy = (from.y - cy) / b;
    const dx = d.x / a;
    const dy = d.y / b;
    const A = dx * dx + dy * dy;
    const B = 2 * (ux * dx + uy * dy);
    const C = ux * ux + uy * uy - 1;
    if (!(A > 0)) return 0;
    const disc = Math.max(0, B * B - 4 * A * C);
    const s = (-B + Math.sqrt(disc)) / (2 * A);
    return Number.isFinite(s) && s > 0 ? s : 0;
  }

  if (type === "diamond") {
    const u0 = (from.x - cx) / a;
    const v0 = (from.y - cy) / b;
    const du = d.x / a;
    const dv = d.y / b;
    let best = 0;
    for (const su of [-1, 1]) {
      for (const sv of [-1, 1]) {
        const denom = su * du + sv * dv;
        if (denom <= 1e-12) continue;
        const s = (1 - su * u0 - sv * v0) / denom;
        if (!(s > best)) continue;
        const u = u0 + s * du;
        const v = v0 + s * dv;
        if (su * u >= -1e-9 && sv * v >= -1e-9) best = s;
      }
    }
    return best;
  }

  // rectangle / stickynote / text / any other box-like target
  let s = Infinity;
  if (d.x > 1e-12) s = Math.min(s, (box.x + box.w - from.x) / d.x);
  else if (d.x < -1e-12) s = Math.min(s, (box.x - from.x) / d.x);
  if (d.y > 1e-12) s = Math.min(s, (box.y + box.h - from.y) / d.y);
  else if (d.y < -1e-12) s = Math.min(s, (box.y - from.y) / d.y);
  return Number.isFinite(s) && s > 0 ? s : 0;
}

/** Centre to outline along a local unit direction: the fixed point and edge anchor both need it. */
function outlineReach(box, type, d) {
  const s = rayExit(box, type, pt(box.cx, box.cy), d);
  if (s > 0) return s;
  // A diamond direction too small to normalise keeps the old diagonal fallback.
  return type === "diamond" ? Math.hypot(box.a, box.b) : 0;
}

/**
 * Where a bound endpoint lands for `binding` on `shape`, aiming at `toward`
 * (the other end's focus point, or its centre).
 *
 * Mirrors upstream `updateBoundPoint`: `inside` sits on the fixed point;
 * `orbit`/`skip` sit on the outline along the ray from the fixed point toward
 * the other end, plus the binding gap. A fixed point already outside the shape
 * (which is where a migrated legacy anchor lands) is used as-is — upstream
 * falls back to it when the outline intersection is not available.
 * Legacy v1 bindings carry no ratio and fall back to the centre-to-centre
 * approximation.
 */
export function boundPoint(shape, binding, toward) {
  const fp = fixedPointPoint(shape, binding);
  if (!fp) return edgeAnchor(shape, toward);
  if (binding.mode === "inside") return fp;
  const box = boxOf(shape);
  const angle = shapeAngle(shape);
  const aim = isPoint(toward) ? toward : fp;
  const dx = aim.x - fp.x;
  const dy = aim.y - fp.y;
  const len = Math.hypot(dx, dy);
  const gap = bindingGap(shape);
  if (len < 1e-6) return pt(fp.x, fp.y);
  const d = { x: dx / len, y: dy / len };
  // Intersect in the shape's local (unrotated) frame, then apply the offset in
  // world space: rotation preserves length, so the local ray-exit distance is
  // also the world distance from the fixed point to the outline.
  const fpLocal = worldToLocal(box, angle, fp);
  const towardLocal = worldToLocal(box, angle, aim);
  let ldx = towardLocal.x - fpLocal.x;
  let ldy = towardLocal.y - fpLocal.y;
  const llen = Math.hypot(ldx, ldy);
  if (llen < 1e-6) return pt(fp.x, fp.y);
  ldx /= llen;
  ldy /= llen;
  const s = rayExit(box, shape.type, fpLocal, { x: ldx, y: ldy });
  if (!(s > 1e-6)) {
    return insideShape(box, shape.type, fpLocal)
      ? pt(fp.x + d.x * gap, fp.y + d.y * gap)
      : pt(fp.x, fp.y);
  }
  return pt(fp.x + d.x * (s + gap), fp.y + d.y * (s + gap));
}

const link = (el, ref) => {
  const list = Array.isArray(el.boundElements) ? [...el.boundElements] : [];
  if (!list.some((b) => b.id === ref.id)) list.push(ref);
  el.boundElements = list;
};

/**
 * Record `arrowId` on the shape it is bound to (`boundElements`), 1.5.0 patch
 * layer. `link` was module-private; a partial patch that retargets one end has
 * to write the same reverse registration a full rewrite writes, without
 * touching the rest of the shape.
 */
export function registerArrowOnShape(shape, arrowId) {
  link(shape, { id: arrowId, type: "arrow" });
  return shape;
}

/**
 * Drop a reference from a container's `boundElements`, leaving every other entry
 * in its stored order. An empty list becomes `null`, which is what upstream
 * stores for "registers nothing" and what `pruneStaleReferences` leaves behind.
 */
function dropReference(shape, id) {
  if (!Array.isArray(shape?.boundElements)) return shape;
  const kept = shape.boundElements.filter((ref) => ref?.id !== id);
  shape.boundElements = kept.length ? kept : null;
  return shape;
}

export const unregisterArrowFromShape = (shape, arrowId) => dropReference(shape, arrowId);

/** The text side of the same drop: `update label: null` releases its bound text. */
export const unregisterTextFromShape = (shape, textId) => dropReference(shape, textId);

/**
 * Register the container's bound text, keeping the slot the previous text
 * registration already had.
 *
 * Filtering every text entry out and appending the new one put the label last on
 * every rewrite, so a shape the editor saved as `[label, arrow]` came back as
 * `[arrow, label]` and the next no-op write looked like a change of the element
 * (boundElements is part of what boardStore compares). Replacing the text entry
 * in place makes a full rewrite idempotent (WB005).
 */
const linkText = (el, ref) => {
  const refs = Array.isArray(el.boundElements) ? el.boundElements : [];
  const slot = refs.findIndex((b) => b?.type === "text");
  const kept = refs.filter((b) => b?.type !== "text" && b?.id !== ref.id);
  if (slot === -1) kept.push(ref);
  else kept.splice(Math.min(slot, kept.length), 0, ref);
  el.boundElements = kept;
  return kept;
};

/** The far end of an arrow in global coordinates, for one-ended requests. */
export function farEndPoint(arrow, atStart) {
  const points = Array.isArray(arrow.points) ? arrow.points : [];
  const q = atStart ? points[points.length - 1] : points[0];
  const ox = num(arrow?.x);
  const oy = num(arrow?.y);
  if (q) return pt(ox + num(q[0]), oy + num(q[1]));
  const w = num(arrow?.width);
  const h = num(arrow?.height);
  return atStart ? pt(ox + w, oy + h / 2) : pt(ox, oy + h / 2);
}

/**
 * Decide one end's binding.
 *
 * Unchanged ends keep the stored binding object verbatim: a v2 anchor
 * (`fixedPoint` + `mode`, plus any fields a newer build added) survives a
 * read/write round trip, and a legacy `focus`/`gap` anchor is left for
 * Excalidraw's own restore to migrate. Changed or new ends get a fresh v2
 * anchor. Missing or non-bindable targets clear the binding.
 */
function chooseBinding(prevBinding, target, aim) {
  if (!target || !isBindable(target)) return null;
  if (prevBinding && typeof prevBinding === "object" && prevBinding.elementId === target.id) {
    return { ...prevBinding };
  }
  return bindingFor(target, aim);
}

/**
 * Turn `from`/`to` on arrows into bindings.
 *
 * Runs as a second pass, after every shape exists, so the arrow can be measured
 * against real geometry instead of the model's guesses. Each arrow carries the
 * compact request on `__from`/`__to` and the live element it replaces on
 * `__prev` (set by `expandScene`).
 */
export function bindArrows(arrows, byId) {
  for (const arrow of arrows) {
    // `arrow` only, and that is Excalidraw's rule rather than our simplification.
    // Its restore clears start/endBinding on every non-arrow linear element, so
    // a `line` that declared from/to would come back unbound: the record would
    // be written once, dropped on the next load, and the shape would be left
    // holding a stale entry in `boundElements` that a reader reports as a
    // one-sided registration.
    //
    // A line is therefore a static segment — which is exactly what the line tool
    // draws in Excalidraw itself. It still gets its *geometry* resolved from
    // from/to (`resolveArrow` in boardFormat.js), so an author can describe a
    // tree connector that way and have it land correctly; it simply will not
    // follow a shape when that shape is dragged. A connector that has to follow
    // is an `arrow` with `head: "none"` — no arrowhead, same look, bindable.
    if (arrow.type !== "arrow") continue;
    const prev = arrow.__prev ?? null;
    const fromId = typeof arrow.__from === "string" ? arrow.__from : null;
    const toId = typeof arrow.__to === "string" ? arrow.__to : null;
    const from = fromId ? byId.get(fromId) : null;
    const to = toId ? byId.get(toId) : null;

    // A new anchor aims at the other shape's centre when both ends are known;
    // a one-ended request aims at the arrow's own far endpoint.
    const aimStart = isBindable(to) ? center(to) : farEndPoint(arrow, true);
    const aimEnd = isBindable(from) ? center(from) : farEndPoint(arrow, false);

    const start = chooseBinding(prev?.startBinding ?? null, from, aimStart);
    const end = chooseBinding(prev?.endBinding ?? null, to, aimEnd);
    arrow.startBinding = start;
    arrow.endBinding = end;
    if (start) link(from, { id: arrow.id, type: "arrow" });
    if (end) link(to, { id: arrow.id, type: "arrow" });
  }
  return arrows;
}

/**
 * The width a shape's bound text is laid out in.
 *
 * `bindLabel` assigns it and the scene builder must budget line breaks against
 * exactly the same number, so it lives here rather than being written twice
 * (two copies of one formula drift, and the symptom shows up as text wrapping
 * differently from the height the writer predicted). A sticky note keeps its
 * 16px padding on both sides.
 */
export function labelWidth(shape) {
  const pad = shape?.type === "stickynote" ? 32 : 10;
  return Math.max(20, num(shape?.width) - pad);
}

const STICKY_PADDING = 16;

/**
 * A shape's `label` becomes a real bound text element, so double-clicking the
 * shape edits the text inside it and dragging the shape takes the text along.
 */
export function bindLabel(shape, text) {
  linkText(shape, { id: text.id, type: "text" });
  const box = boxOf(shape);
  const textHeight = num(text.height);
  text.containerId = shape.id;
  text.width = labelWidth(shape);
  if (shape.type === "stickynote") {
    // A note's text sits inside its padding, and the note's ink and its
    // label's ink are one colour (upstream restore enforces the same rule).
    const top = box.y + STICKY_PADDING;
    const body = Math.max(0, box.h - STICKY_PADDING * 2);
    text.x = box.x + STICKY_PADDING;
    text.y =
      text.verticalAlign === "top"
        ? top
        : text.verticalAlign === "bottom"
          ? box.y + box.h - STICKY_PADDING - textHeight
          : top + (body - textHeight) / 2;
    text.strokeColor = shape.strokeColor;
  } else {
    text.x = box.x + 5;
    text.y =
      text.verticalAlign === "top"
        ? box.y + 5
        : text.verticalAlign === "bottom"
          ? box.y + box.h - textHeight - 5
          : box.y + (box.h - textHeight) / 2;
  }
  text.textAlign ??= "center";
  text.verticalAlign ??= "middle";
  text.backgroundColor ??= "transparent";
  text.strokeWidth = 1;
  text.roundness = null;
  return text;
}

/**
 * The point at a normalised arc-length position along an arrow's path.
 * `labelPosition` is defined upstream as exactly that: 0 is the start, 1 the
 * end, 0.5 the middle of the whole path (not of the first/last points).
 */
export function pointAlong(arrow, position) {
  const ox = num(arrow?.x);
  const oy = num(arrow?.y);
  const pts = (Array.isArray(arrow?.points) ? arrow.points : []).map((p) => pt(num(p?.[0]), num(p?.[1])));
  if (!pts.length) {
    return pt(ox + num(arrow?.width) / 2, oy + num(arrow?.height) / 2);
  }
  if (pts.length === 1) return pt(ox + pts[0].x, oy + pts[0].y);
  const segments = [];
  let total = 0;
  for (let i = 1; i < pts.length; i++) {
    const dx = pts[i].x - pts[i - 1].x;
    const dy = pts[i].y - pts[i - 1].y;
    const len = Math.hypot(dx, dy);
    segments.push({ x: pts[i - 1].x, y: pts[i - 1].y, dx, dy, len });
    total += len;
  }
  if (!(total > 0)) return pt(ox + pts[0].x, oy + pts[0].y);
  let left = Math.max(0, Math.min(1, num(position, 0.5))) * total;
  for (let i = 0; i < segments.length; i++) {
    const s = segments[i];
    if (left <= s.len || i === segments.length - 1) {
      const ratio = s.len > 0 ? Math.min(1, left / s.len) : 0;
      return pt(ox + s.x + s.dx * ratio, oy + s.y + s.dy * ratio);
    }
    left -= s.len;
  }
  const last = pts[pts.length - 1];
  return pt(ox + last.x, oy + last.y);
}

/**
 * An arrow's `label` rides the line: "是" / "否" on a decision branch.
 *
 * Excalidraw has native support for this — the text gets a `containerId`
 * pointing at the arrow and is registered in `boundElements`. Its optional
 * `labelPosition` (0–1, normalised arc length along the whole path) survives
 * as-is; without one the text is centred on the line's midpoint, which is
 * where Excalidraw's own `getBoundTextElementPosition` would put a short
 * arrow's label, so it does not jump on the first frame.
 */
/**
 * Put a line label where it rides the arrow: centred on the path point at its
 * stored `labelPosition` (0.5 when it carries none). Only the two coordinates
 * move — the 1.5.0 patch layer reuses this after an arrow's geometry changed so
 * a label keeps its ink and box instead of being rebuilt.
 */
export function positionLineLabel(arrow, text) {
  const lp =
    typeof text.labelPosition === "number" && Number.isFinite(text.labelPosition)
      ? Math.max(0, Math.min(1, text.labelPosition))
      : null;
  const at = pointAlong(arrow, lp === null ? 0.5 : lp);
  text.x = at.x - num(text.width) / 2;
  text.y = at.y - num(text.height) / 2;
  return text;
}

export function bindLineLabel(arrow, text, labelPosition) {
  linkText(arrow, { id: text.id, type: "text" });
  text.containerId = arrow.id;
  const lp =
    typeof labelPosition === "number" && Number.isFinite(labelPosition)
      ? Math.max(0, Math.min(1, labelPosition))
      : null;
  text.labelPosition = lp;
  positionLineLabel(arrow, text);
  text.textAlign ??= "center";
  text.verticalAlign ??= "middle";
  // A line passes straight through its own label, so an opaque backing keeps the
  // glyphs readable instead of letting the stroke cut them in half. A label that
  // already carries a colour of its own keeps it: a full rewrite that only names
  // the arrow must not restyle its label (WB005).
  if (typeof text.backgroundColor !== "string" || text.backgroundColor === "transparent") {
    text.backgroundColor = "#ffffff";
  }
  text.strokeWidth = 1;
  text.roundness = null;
  return text;
}
