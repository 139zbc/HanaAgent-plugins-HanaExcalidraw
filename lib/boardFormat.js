/**
 * Compact wire format for scenes.
 *
 * A full Excalidraw element is ~530 bytes across 26 fields, almost all of which
 * are paint and bookkeeping the model has no reason to touch. Handing that to a
 * model burns context for nothing and invites it to "helpfully" rewrite a seed.
 *
 * So the model reads and writes a short form, and this module does the
 * translation. Two rules matter:
 *   - expanding an element that already exists must preserve every field the
 *     compact form does not mention (seed, index, version, bindings) — that is
 *     what keeps an edit looking like the same pen stroke instead of a redraw;
 *   - compacting is lossless enough to round-trip what we show the model.
 */

import { bindArrows, bindLabel, bindLineLabel, edgeAnchor, labelWidth } from "./binding.js";

const center = (el) => ({ x: el.x + el.width / 2, y: el.y + el.height / 2 });

/**
 * The z-order index for the n-th element of a full rewrite.
 *
 * Zero-padded because Excalidraw orders layers by **string** comparison of the
 * fractional index — `orderByFractionalIndex` in the shipped bundle is
 * `a.index < b.index` on strings, not on numbers. So the obvious counter
 * produces `a0 … a9 a10 a11`, which sorts as `a0 a1 a10 a11 a2 a3 …`: every
 * element from the eleventh onwards lands *underneath* the third one. A diagram
 * of eleven nodes is an ordinary diagram, and it renders with its layers
 * scrambled.
 *
 * A full rewrite renumbers from zero every time, so padding the counter is
 * enough to make string order agree with numeric order. There is no insertion
 * in the middle to serve, which is the only thing true fractional indexing is
 * for.
 *
 * Padding alone is not enough, because the key also has to be *legal*.
 * `fractional-indexing` splits a key into an integer part and a fraction, and it
 * rejects a fraction whose last character is the zero digit — `a00000010` fails
 * `validateOrderKey` with "invalid order key". Counting 0, 1, 2, … therefore
 * made every tenth element of a diagram invalid at birth. Excalidraw repairs bad
 * keys on load, and the repair reads the element just outside a run of bound
 * elements as a boundary; when that boundary was one of the invalid keys the
 * throw took the whole board down, so an ordinary 73-element mind map rendered
 * as nothing but `invalid order key: a00000050`.
 *
 * Odd numbering fixes it at the source: `2n+1` never ends in the zero digit, and
 * the padded strings still sort numerically (…09 < …11).
 */
const zIndex = (n) => `a${String(n * 2 + 1).padStart(8, "0")}`;

/** Excalidraw's own bound-text line height multiplier; the divisor in its renderer. */
const LINE_HEIGHT = 1.25;

/**
 * How many rendered lines a text occupies when laid out at `maxWidth`.
 *
 * This number is the whole reason a multi-line label works. Excalidraw renders a
 * text element as `height / (fontSize * lineHeight)` lines — **`height` is a line
 * budget, not a measurement of the ink**. Deriving it from the font size alone
 * (the bug) budgets exactly one line, so a label written as "A\nB\nC\nD" keeps
 * saying it holds four lines while drawing one; the element is not malformed,
 * it is simply short of budget, and nothing in the file marks it as wrong.
 *
 * Explicit `\n` splits first. A line wider than the container then wraps, which
 * is the other way the budget can run out, so it is counted too. CJK glyphs are
 * full width and ASCII about half, hence measuring columns rather than
 * characters.
 */
function textRows(text, maxWidth, fontSize) {
  const capacity = Math.max(1, Math.floor(maxWidth / fontSize));
  let rows = 0;
  for (const line of String(text).split("\n")) {
    let columns = 0;
    for (const ch of line) columns += /[\x00-\x7f]/.test(ch) ? 0.5 : 1;
    rows += Math.max(1, Math.ceil(columns / capacity));
  }
  return Math.max(1, rows);
}

const DEFAULTS = {
  angle: 0,
  strokeColor: "#1e1e1e",
  backgroundColor: "transparent",
  fillStyle: "solid",
  strokeWidth: 2,
  strokeStyle: "solid",
  roughness: 1,
  opacity: 100,
  groupIds: [],
  frameId: null,
  isDeleted: false,
  boundElements: null,
  link: null,
  locked: false,
  version: 1,
};

let nonce = 1000000;
const nextNonce = () => ++nonce;

/** Full Excalidraw element -> short form. */
export function compactElement(el, labels) {
  const out = {
    id: el.id,
    t: el.type,
    x: Math.round(el.x * 2) / 2,
    y: Math.round(el.y * 2) / 2,
    w: el.width,
    h: el.height,
  };
  if (labels && labels[el.id]) {
    const label = labels[el.id];
    out.label = label.text;
    out.labelElementId = label.id;
    out.lfs = label.fontSize;
    out.lff = label.fontFamily;
    out.lc = label.strokeColor;
  }
  if (el.type === "text") {
    out.text = el.text;
    if (el.fontSize && el.fontSize !== 20) out.fs = el.fontSize;
    if (el.fontFamily && el.fontFamily !== 5) out.ff = el.fontFamily;
  }
  if (el.type === "arrow" || el.type === "line") {
    if (el.startBinding) out.from = el.startBinding.elementId;
    if (el.endBinding) out.to = el.endBinding.elementId;
    if (el.strokeStyle && el.strokeStyle !== "solid") out.dash = el.strokeStyle;
    // A free segment declares no from/to, so its geometry has to travel as points.
    // Leaving them out made `board_get` → `board_write` impossible for any board
    // holding a hand-drawn segment: the write came back "pts must be
    // [[0,0],[dx,dy]]", because `expandElement` rejects a segment it cannot place.
    // A bound segment is excluded on purpose — its points are derived from the two
    // shapes on the way back in, and restating them would be a second opinion.
    if (!out.from && !out.to && Array.isArray(el.points) && el.points.length >= 2) {
      out.pts = el.points.map(([x, y]) => [x, y]);
    }
    // An arrow with `endArrowhead: null` is a headless connector, and which of the
    // two it is has to survive the round trip: without this line the compact form
    // says nothing, `expandElement` re-applies its `arrow` default, and a connector
    // quietly grows an arrowhead the first time someone edits the board.
    if (el.type === "arrow" && (el.endArrowhead ?? null) === null) out.head = "none";
  }
  if (el.backgroundColor && el.backgroundColor !== "transparent") out.bg = el.backgroundColor;
  if (el.strokeColor && el.strokeColor !== "#1e1e1e") out.s = el.strokeColor;
  if (el.opacity && el.opacity !== 100) out.op = el.opacity;
  if (el.roughness === 0) out.clean = true;
  return out;
}

export function compactScene(elements) {
  const live = elements.filter((e) => !e.isDeleted);
  const labels = {};
  for (const e of live) {
    if (e.type === "text" && e.containerId) labels[e.containerId] = e;
  }
  // Bound text must not be emitted as an element of its own.
  //
  // It has already ridden along as the host shape's `label`, and `expandScene`
  // regenerates it under the id `${shape.id}-t` on the way back in. Emitting it
  // twice means the round trip throws `duplicate id in payload` — and the round
  // trip is not an edge case, it is the documented way to edit a board: read it,
  // change one coordinate, write it back with everything else still there.
  // Everything downstream reads `label`; the standalone copy only ever confused
  // the writer.
  return live
    .filter((e) => !(e.type === "text" && e.containerId))
    .map((el) => compactElement(el, labels));
}

/**
 * Short form -> full element.
 *
 * `existing` is the live element with that id, when there is one. Everything it
 * already carries is kept unless the compact form explicitly overrides it.
 */
export function expandElement(spec, existing, index) {
  if (!spec || typeof spec !== "object") throw new Error("element must be an object");
  const type = spec.t || spec.type;
  if (!type) throw new Error(`element ${spec.id} has no type`);
  if (!spec.id) throw new Error(`a ${type} element has no id`);

  const base = existing
    ? { ...existing }
    : {
        ...DEFAULTS,
        type,
        id: spec.id,
        seed: Math.abs(hashString(spec.id)) % 2147483647,
        versionNonce: nextNonce(),
        // Same padded form as `zIndex` above: whichever number lands here, the
        // only thing that matters is that string order equals numeric order.
        index: index || "a00000000",
        updated: Date.now(),
        roundness: type === "ellipse" || type === "text" || type === "line" ? null : { type: 3 },
      };

  // The z-order slot is assigned here, never inherited.
  //
  // `expandScene` renumbers the whole scene on every write, and the base above
  // comes from the live element when there is one — whose `index` is whatever it
  // was last saved with, or missing entirely for a scene object that was never
  // written by this module. Either way the element would sort nowhere in
  // particular, and an element with no `index` at all is skipped by
  // `orderByFractionalIndex` rather than placed.
  const next = { ...base, type, index: index || base.index || "a00000000" };
  if (typeof spec.x === "number") next.x = spec.x;
  if (typeof spec.y === "number") next.y = spec.y;
  if (typeof spec.w === "number") next.width = spec.w;
  if (typeof spec.h === "number") next.height = spec.h;
  if (spec.s) next.strokeColor = spec.s;
  if (spec.bg !== undefined) next.backgroundColor = spec.bg;
  if (typeof spec.op === "number") next.opacity = spec.op;
  if (spec.clean) next.roughness = 0;

  if (type === "text") {
    if (spec.text !== undefined) {
      next.text = spec.text;
      next.originalText = spec.text;
    }
    next.fontSize = spec.fs ?? existing?.fontSize ?? 20;
    next.fontFamily = spec.ff ?? existing?.fontFamily ?? 5;
    next.lineHeight = existing?.lineHeight ?? 1.25;
    next.textAlign = existing?.textAlign ?? "center";
    next.verticalAlign = existing?.verticalAlign ?? "middle";
    next.autoResize = existing?.autoResize ?? true;
    if (!existing) {
      next.containerId = null;
      // rough estimate so a fresh text element is clickable at the right size
      const per = (spec.text || "").length;
      next.width = next.width || Math.max(24, per * 18);
      next.height = next.height || Math.round(next.fontSize * 1.25);
    }
  }

  if (type === "arrow" || type === "line") {
    // Geometry arrives one of two ways: `from`/`to` ask for it to be derived from
    // the two shapes (resolved in a later pass), `pts` states it outright.
    const deferred = Boolean(spec.from || spec.to);
    // `board_write` replaces the whole scene, so a caller editing one coordinate of
    // a free segment has no reason to restate its geometry: when the payload omits
    // `pts`, the element's stored points are the answer.
    const given = Array.isArray(spec.pts) && spec.pts.length >= 2 ? spec.pts : null;
    let points = given;
    if (!deferred && !points) {
      points = Array.isArray(existing?.points) && existing.points.length >= 2 ? existing.points : null;
      if (!points) {
        throw new Error(`${spec.id}: pts must be [[0,0],[dx,dy]]（或改用 from/to 声明两端）`);
      }
    }    if (points) {
      // The first point must be the origin — but only to within a pixel.
      //
      // Excalidraw stores points relative to the element origin and its own
      // converter emits sub-pixel origins ([0, 0.5] on nearly every Mermaid arrow),
      // so demanding exactly [0,0] refused a board the converter itself had just
      // produced: `board_get` → `board_write` is the documented way to edit a board,
      // and it threw on the first Mermaid diagram. Shifting the origin by that
      // offset is exactly equivalent, because the renderer adds the two together
      // (`x + points[i]`). A larger offset is a different thing — the segment was
      // authored somewhere other than where it was placed — and stays an error.
      // `boardCheck` draws the line in the same place: a pixel is alignment, more
      // than a pixel is a mistake.
      const [ox, oy] = points[0];
      if (ox !== 0 || oy !== 0) {
        if (Math.abs(ox) > 1 || Math.abs(oy) > 1) {
          throw new Error(
            `${spec.id}: the first point must be [0,0]（收到 [${ox}, ${oy}]，偏差超过一个像素）`,
          );
        }
        next.x = (typeof next.x === "number" ? next.x : 0) + ox;
        next.y = (typeof next.y === "number" ? next.y : 0) + oy;
      }
      next.points = points.map(([x, y]) => [x - ox, y - oy]);
      const xs = next.points.map((p) => p[0]);
      const ys = next.points.map((p) => p[1]);
      next.width = Math.max(...xs) - Math.min(...xs);
      next.height = Math.abs(Math.max(...ys) - Math.min(...ys));
    }
    next.startArrowhead = existing?.startArrowhead ?? null;
    // `head: "none"` is how a connector asks for no arrowhead while staying an
    // `arrow` element — the only kind Excalidraw binds, so the only kind that can
    // follow the shapes it joins (see binding.js).
    next.endArrowhead =
      spec.head === "none"
        ? null
        : spec.head ?? existing?.endArrowhead ?? (type === "arrow" ? "arrow" : null);
    next.lastCommittedPoint = existing?.lastCommittedPoint ?? null;
    next.roundness = existing?.roundness ?? { type: 2 };
    if (spec.dash) next.strokeStyle = spec.dash;

    // Whatever route the geometry took, the element has to end up with points:
    // Excalidraw draws a linear element by walking them, and `points: undefined`
    // is the kind of thing that takes a whole board down rather than one arrow.
    // A one-ended request (`from` and nothing else) is a supported shape of call,
    // so it gets the leg its `w`/`h` describe instead of no leg at all.
    if (!Array.isArray(next.points) || next.points.length < 2) {
      const w = typeof next.width === "number" ? next.width : 0;
      const h = typeof next.height === "number" ? next.height : 0;
      next.points = [
        [0, 0],
        [w, h],
      ];
      next.width = Math.abs(w);
      next.height = Math.abs(h);
    }
  }

  if (type !== "arrow" && type !== "line" && !next.roundness) {
    next.roundness = { type: 3 };
  }
  return next;
}

/** Expand a whole scene against the live one, keeping untouched elements. */
export function expandScene(specs, liveElements = []) {
  if (!Array.isArray(specs)) throw new Error("elements must be an array");
  const byId = new Map(liveElements.filter((e) => !e.isDeleted).map((e) => [e.id, e]));
  const seen = new Set();
  const liveLabels = new Map(liveElements.filter((e) => !e.isDeleted && e.type === "text" && e.containerId)
    .map((e) => [e.containerId, e]));
  const claimLabel = (text) => {
    if (seen.has(text.id) || specs.some((s) => s.id === text.id)) throw new Error(`duplicate id in payload: ${text.id}`);
    seen.add(text.id);
  };

  // Pass 1: shapes, plus the bound label each one asks for. Shapes come first so
  // arrows can be measured against real geometry in pass 2.
  const shapes = [];
  const labels = [];
  const lines = [];
  let n = 0;
  const take = (spec) => {
    if (seen.has(spec.id)) throw new Error(`duplicate id in payload: ${spec.id}`);
    seen.add(spec.id);
    const el = expandElement(spec, byId.get(spec.id), zIndex(n++));
    // A label that is no longer asked for has to actually go away.
    //
    // The live element keeps the old text's id in `boundElements`, and nothing
    // else removes it, so a payload that simply omits `label` left a reference to
    // an element that is not in the scene at all — the arrow registered a label
    // that no longer exists, which `board_check` reports as a structural error.
    // There was no way to un-label a shape or an arrow. Removing the stale
    // registration here is what makes "write it back without the label" mean
    // what it says; the text element itself is dropped with the rest of the
    // elements the payload did not mention.
    if (spec.label === undefined) {
      const refs = Array.isArray(el.boundElements) ? el.boundElements : [];
      if (refs.some((b) => b?.type === "text")) {
        const kept = refs.filter((b) => b?.type !== "text");
        el.boundElements = kept.length ? kept : null;
      }
    }
    if (spec.label !== undefined && spec.t !== "arrow" && spec.t !== "line") {
      // The label takes the slot right after its shape, so it rests on top of
      // the box it belongs to rather than wherever the sort happens to leave it.
      const text = makeLabel(spec, el, zIndex(n++), liveLabels.get(el.id));
      claimLabel(text);
      labels.push(text);
    }
    if (spec.label !== undefined && (spec.t === "arrow" || spec.t === "line")) {
      el.__label = spec.label;
      el.__spec = spec;
    }
    return el;
  };

  for (const spec of specs) {
    if (spec.t === "arrow" || spec.t === "line") continue;
    shapes.push(take(spec));
  }
  for (const spec of specs) {
    if (spec.t !== "arrow" && spec.t !== "line") continue;
    const el = take(spec);
    el.__from = spec.from;
    el.__to = spec.to;
    lines.push(el);
  }

  const all = [...shapes, ...labels, ...lines];
  const index = new Map(all.map((e) => [e.id, e]));
  for (const line of lines) {
    if (line.__from || line.__to) resolveArrow(line, index);
  }
  bindArrows(lines, index);

  // Arrow labels are generated after the geometry settles: the label sits at the
  // line's midpoint, so it cannot be placed until the points are final.
  for (const line of lines) {
    if (line.__label === undefined) continue;
    const text = makeLineLabel({ ...line.__spec, label: line.__label }, line, zIndex(n++), liveLabels.get(line.id));
    claimLabel(text);
    all.push(text);
    index.set(text.id, text);
  }
  for (const line of lines) {
    delete line.__from;
    delete line.__to;
    delete line.__label;
    delete line.__spec;
  }
  return all;
}

/** The text that lives inside a shape and moves with it. */
function makeLabel(spec, shape, index, previous) {
  // Written as an explicit narrowing rather than a truthiness chain: the chain
  // ended in `&& null`, so the expression evaluated to `null` on every input and
  // `labelElementId` did nothing at all.
  const existing =
    typeof spec.labelElementId === "string" && spec.labelElementId.trim()
      ? spec.labelElementId.trim()
      : null;
  const raw = String(spec.label);
  const fontSize = spec.lfs ?? previous?.fontSize ?? (spec.fs ?? 20);
  const text = {
    ...DEFAULTS,
    type: "text",
    ...previous,
    id: existing || previous?.id || `${shape.id}-t`,
    index,
    seed: Math.abs(hashString(`${shape.id}#label`)) % 2147483647,
    versionNonce: nextNonce(),
    updated: Date.now(),
    roundness: null,
    text: raw,
    originalText: raw,
    fontSize,
    fontFamily: spec.lff ?? previous?.fontFamily ?? 5,
    lineHeight: previous?.lineHeight ?? LINE_HEIGHT,
    autoResize: previous?.autoResize ?? true,
    // Assigning the full string's length (newlines included) made a four-line
    // label claim four lines of width. `bindLabel` overwrites this with the
    // container's own width, so the value here only has to be sane; the row
    // count below is what has to be right.
    width: Math.max(24, raw.replace(/\n/g, "").length * 18 + 8),
    // The line budget. See `textRows`.
    height: Math.round(textRows(raw, labelWidth(shape), fontSize) * fontSize * (previous?.lineHeight ?? LINE_HEIGHT)),
    strokeColor: spec.lc ?? previous?.strokeColor ?? "#334155",
    angle: previous?.angle ?? 0,
  };
  return bindLabel(shape, text);
}

/**
 * The text that rides an arrow, used for "是" / "否" on a decision branch.
 *
 * `lb` (label background) and `lfs` exist because a branch label sits on top of
 * a line, and the default sizes in `makeLabel` are tuned for text inside a box.
 */
function makeLineLabel(spec, arrow, index, previous) {
  const str = String(spec.label);
  const fontSize = spec.lfs ?? previous?.fontSize ?? 16;
  const text = {
    ...DEFAULTS,
    type: "text",
    ...previous,
    id: spec.labelElementId || previous?.id || `${arrow.id}-t`,
    index,
    seed: Math.abs(hashString(`${arrow.id}#label`)) % 2147483647,
    versionNonce: nextNonce(),
    updated: Date.now(),
    roundness: null,
    text: str,
    originalText: str,
    fontSize,
    fontFamily: spec.lff ?? previous?.fontFamily ?? 5,
    lineHeight: previous?.lineHeight ?? LINE_HEIGHT,
    autoResize: previous?.autoResize ?? true,
    // CJK glyphs are square; ASCII is roughly half. A branch label is short, so
    // an exact metric would be noise — this only has to be close enough that the
    // first paint does not shift the box.
    width: Math.max(16, str.replace(/\n/g, "").length * fontSize + 6),
    // An arrow label rides the line rather than sitting in a container, so
    // nothing wraps it; explicit newlines are the only way it gains rows.
    height: Math.round(textRows(str, Infinity, fontSize) * fontSize * (previous?.lineHeight ?? LINE_HEIGHT)),
    strokeColor: spec.lc ?? previous?.strokeColor ?? "#334155",
    angle: previous?.angle ?? 0,
  };
  return bindLineLabel(arrow, text);
}

/**
 * Place an arrow between two shapes before the bindings are measured.
 *
 * Endpoints go on the *edges*, not the centres: an arrow drawn from centre to
 * centre is hidden under both boxes and never touches a border, which is exactly
 * the "bound but looks unbound" failure. `edgeAnchor` offsets by the same gap
 * the binding declares, so the geometry and the focus agree.
 */
function resolveArrow(arrow, index) {
  const from = arrow.__from ? index.get(arrow.__from) : null;
  const to = arrow.__to ? index.get(arrow.__to) : null;
  if (!from || !to) return; // one end free: keep the coordinates the model gave
  const a = edgeAnchor(from, center(to));
  const b = edgeAnchor(to, center(from));
  arrow.x = a.x;
  arrow.y = a.y;
  arrow.points = [
    [0, 0],
    [b.x - a.x, b.y - a.y],
  ];
  arrow.width = Math.abs(b.x - a.x);
  arrow.height = Math.abs(b.y - a.y);
}

function hashString(s) {
  let h = 0;
  for (let i = 0; i < s.length; i++) h = (Math.imul(31, h) + s.charCodeAt(i)) | 0;
  return h;
}

export function sceneStats(elements) {
  const live = elements.filter((e) => !e.isDeleted);
  return {
    count: live.length,
    types: live.reduce((acc, e) => ((acc[e.type] = (acc[e.type] || 0) + 1), acc), {}),
    bytes: JSON.stringify(compactScene(live)).length,
  };
}
