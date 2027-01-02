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

import {
  bindArrows,
  bindLabel,
  bindLineLabel,
  boundPoint,
  fixedPointPoint,
  isBindable,
  labelWidth,
} from "./binding.js";

const center = (el) => ({ x: el.x + el.width / 2, y: el.y + el.height / 2 });

/* ---- upstream 0.18.0-6917251 constants this format mirrors ------------- */

/** Excalidraw's `DEFAULT_STICKY_NOTE_BG` (a note is always filled). */
const STICKY_NOTE_BG = "#ffdf6b";
export const STICKY_NOTE_MIN_SIZE = 75;
const STICKY_NOTE_DEFAULT_SIZE = 250;
const STICKY_NOTE_MAX_FONT_SIZE = 512;
const STICKY_NOTE_FALLBACK_FONT_SIZE = 28;
const STICKY_NOTE_MIN_FONT_SIZE = 16;
const STICKY_NOTE_FONT_STEP = 2;
/** Upstream sticky-note text viewport = 16px padding on both sides + 20px header. */
const STICKY_NOTE_TEXT_PAD = 52;

/** Sticky-note label font ceiling (`baseFontSize` clamp), for the patch layer. */
export function stickyNoteFontCeiling(value) {
  return stickyFontSize(value);
}

/** Arrowhead names upstream accepts, plus the legacy aliases its restore maps. */
export const ARROWHEADS = new Set([
  "arrow",
  "bar",
  "circle",
  "circle_outline",
  "triangle",
  "triangle_outline",
  "diamond",
  "diamond_outline",
  "cardinality_one",
  "cardinality_many",
  "cardinality_one_or_many",
  "cardinality_exactly_one",
  "cardinality_zero_or_one",
  "cardinality_zero_or_many",
]);

/** Legacy names upstream `normalizeArrowhead` rewrites (`dot`→`circle`, `crowfoot_*`→`cardinality_*`). */
export const ARROWHEAD_ALIASES = Object.freeze({
  dot: "circle",
  crowfoot_one: "cardinality_one",
  crowfoot_many: "cardinality_many",
  crowfoot_one_or_many: "cardinality_one_or_many",
});

export const ARROWHEAD_NAMES = ["none", ...ARROWHEADS];

/**
 * `head` / `startHead` on a compact arrow or line. `none` and `null` both mean
 * "no arrowhead". Legacy names are normalised the way upstream restore does,
 * so what lands in the scene is always a name the new build understands.
 */
export function arrowheadFromSpec(value, id, field) {
  if (value === "none" || value === null) return null;
  if (typeof value !== "string") {
    throw new Error(`${id}: ${field} 必须是字符串（收到 ${JSON.stringify(value)}）`);
  }
  const name = ARROWHEAD_ALIASES[value] ?? value;
  if (!ARROWHEADS.has(name)) {
    throw new Error(
      `${id}: 不认识的箭头头部「${value}」（${field}）。可用：${ARROWHEAD_NAMES.join("、")}`,
    );
  }
  return name;
}

/** `lp`: labelPosition on an arrow/line label, 0 (start) to 1 (end). */
function labelPositionFromSpec(value, id) {
  if (value === undefined || value === null) return null;
  const n = typeof value === "string" && value.trim() !== "" ? Number(value) : value;
  if (typeof n !== "number" || !Number.isFinite(n) || n < 0 || n > 1) {
    throw new Error(`${id}: lp（labelPosition）必须是 0 到 1 之间的数字（收到 ${JSON.stringify(value)}）`);
  }
  return n;
}

/** Sticky-note label font ceiling, clamped the way upstream `normalizeStickyNoteFontSize` does. */
function stickyFontSize(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return STICKY_NOTE_FALLBACK_FONT_SIZE;
  return Math.min(STICKY_NOTE_MAX_FONT_SIZE, Math.max(1, n));
}

/**
 * A finite number, or `null` when the value cannot be one.
 *
 * Numeric strings count: some call channels hand the model loop's JSON over as
 * text, and the tool schema has to accept that shape. `NaN`, `Infinity`, an
 * empty string and a non-numeric string are all `null`.
 */
function toFiniteNumber(value) {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "string" && value.trim() !== "") {
    const n = Number(value);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

/** What an error message says it received. `JSON.stringify` turns `NaN` into `null`. */
function showValue(value) {
  if (typeof value === "number" || typeof value === "bigint") return String(value);
  if (value === undefined) return "undefined";
  return JSON.stringify(value);
}

/**
 * A numeric compact field: the coerced number, or `undefined` when the payload
 * said nothing about it, so the caller keeps whatever the live element has.
 *
 * A value that is present but unusable throws. The old `typeof === "number"`
 * tests dropped it instead, which is how a rectangle written with `"x": "100"`
 * reached the board with no coordinates at all, and how `NaN` reached it as a
 * number.
 */
function numField(spec, key, id) {
  const raw = spec[key];
  if (raw === undefined || raw === null) return undefined;
  const n = toFiniteNumber(raw);
  if (n === null) {
    throw new Error(`${id}: ${key} 必须是有限数字（收到 ${showValue(raw)}）`);
  }
  return n;
}

/** A boolean compact field, accepting the `"true"` / `"false"` a text channel produces. */
function boolField(spec, key, id) {
  const raw = spec[key];
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw === "boolean") return raw;
  if (typeof raw === "string") {
    const text = raw.trim().toLowerCase();
    if (text === "true") return true;
    if (text === "false") return false;
  }
  throw new Error(`${id}: ${key} 必须是布尔值（收到 ${showValue(raw)}）`);
}

/**
 * `pts` as a list of finite `[dx, dy]` pairs, or `null` when the payload has none.
 *
 * Every point is checked, not just the first: a malformed one used to reach
 * `const [ox, oy] = points[0]` as a raw `TypeError`, and a non-numeric one
 * produced `NaN` geometry that was then written to the board.
 */
function pointsFromSpec(raw, id) {
  if (raw === undefined || raw === null) return null;
  let value = raw;
  if (typeof value === "string") {
    const text = value.trim();
    if (!text) throw new Error(`${id}: pts 不能是空字符串`);
    try {
      value = JSON.parse(text);
    } catch {
      throw new Error(`${id}: pts 不是合法的 JSON 数组（收到 ${showValue(raw)}）`);
    }
  }
  if (!Array.isArray(value)) {
    throw new Error(`${id}: pts 必须是 [[0,0],[dx,dy]] 形式的数组（收到 ${showValue(raw)}）`);
  }
  return value.map((point, i) => {
    if (!Array.isArray(point) || point.length !== 2) {
      throw new Error(`${id}: pts[${i}] 必须是 [dx, dy] 两个数字（收到 ${showValue(point)}）`);
    }
    const px = toFiniteNumber(point[0]);
    const py = toFiniteNumber(point[1]);
    if (px === null || py === null) {
      throw new Error(`${id}: pts[${i}] 必须是两个有限数字（收到 ${showValue(point)}）`);
    }
    return [px, py];
  });
}

/* ---- fractional layer order (mirrors @excalidraw/fractional-indexing) ----- */

/**
 * Z-order in Excalidraw is the element's `index`, a base-62 fractional order
 * key. Layers are ordered by **string** comparison of that key
 * (`orderByFractionalIndex` in the shipped bundle is `a.index < b.index`), and
 * restore validates every key with `validateOrderKey` — one that ends in the
 * zero digit, or whose integer part has the wrong length for its head, is
 * invalid (`a00000010` is one such key: the zero-padded counter this module
 * used to emit made every tenth element invalid, and an invalid key next to a
 * run of bound elements took a whole 73-element board down with
 * `invalid order key: a00000050`).
 *
 * So a full rewrite must not renumber the scene from zero. Doing that ignored
 * which elements already existed: editing one label lifted every shape above
 * the arrows that had been drawn over it, and every element's key changed
 * underneath the editor. What a full rewrite does now (WB005 图层保真):
 *
 *   - an element whose id already exists keeps its old key when that key is
 *     legal, and keeps its place in the old layer order;
 *   - elements whose key is missing, illegal, duplicated or out of order get a
 *     fresh key in the same slot, between the nearest good keys around them;
 *   - new elements are appended after every existing one;
 *   - a bound text label sits directly above its container with
 *     `text.index > container.index` (the invariant Excalidraw's restore
 *     checks), keeping its old key when it already occupied that slot.
 *
 * The helpers below port the three pieces of key maths this needs
 * (`validateOrderKey`, `generateKeyBetween`, `generateNKeysBetween`) so the
 * backend keeps its zero-dependency surface.
 */
const ORDER_DIGITS = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";

/** Integer-part length encoded by a key's head character. */
function orderIntegerLength(head) {
  if (head >= "a" && head <= "z") return head.charCodeAt(0) - "a".charCodeAt(0) + 2;
  if (head >= "A" && head <= "Z") return "Z".charCodeAt(0) - head.charCodeAt(0) + 2;
  throw new Error(`invalid order key head: ${head}`);
}

/** Same rules as upstream `validateOrderKey`: base-62, integer length, no trailing zero. */
export function isLegalOrderKey(key) {
  if (typeof key !== "string" || key.length === 0) return false;
  if (key === `A${"0".repeat(26)}`) return false;
  for (const ch of key) if (!ORDER_DIGITS.includes(ch)) return false;
  let integerLength;
  try {
    integerLength = orderIntegerLength(key[0]);
  } catch {
    return false;
  }
  if (integerLength > key.length) return false;
  return !key.slice(integerLength).endsWith("0");
}

/** Upstream `midpoint`: the shortest string strictly between `a` and `b`. */
function orderMidpoint(a, b) {
  const zero = ORDER_DIGITS[0];
  if (b != null && a >= b) throw new Error(`${a} >= ${b}`);
  if (a.slice(-1) === zero || (b && b.slice(-1) === zero)) throw new Error("trailing zero");
  if (b) {
    let n = 0;
    while ((a[n] || zero) === b[n]) n += 1;
    if (n > 0) return b.slice(0, n) + orderMidpoint(a.slice(n), b.slice(n));
  }
  const digitA = a ? ORDER_DIGITS.indexOf(a[0]) : 0;
  const digitB = b != null ? ORDER_DIGITS.indexOf(b[0]) : ORDER_DIGITS.length;
  if (digitB - digitA > 1) {
    const mid = Math.round(0.5 * (digitA + digitB));
    return ORDER_DIGITS[mid];
  }
  if (b && b.length > 1) return b.slice(0, 1);
  return ORDER_DIGITS[digitA] + orderMidpoint(a.slice(1), null);
}

function orderIncrementInteger(integer) {
  if (integer.length !== orderIntegerLength(integer[0])) {
    throw new Error(`invalid integer part of order key: ${integer}`);
  }
  const [head, ...digs] = integer.split("");
  let carry = true;
  for (let i = digs.length - 1; carry && i >= 0; i -= 1) {
    const d = ORDER_DIGITS.indexOf(digs[i]) + 1;
    if (d === ORDER_DIGITS.length) digs[i] = ORDER_DIGITS[0];
    else {
      digs[i] = ORDER_DIGITS[d];
      carry = false;
    }
  }
  if (!carry) return head + digs.join("");
  if (head === "Z") return `a${ORDER_DIGITS[0]}`;
  if (head === "z") return null;
  const next = String.fromCharCode(head.charCodeAt(0) + 1);
  if (next > "a") digs.push(ORDER_DIGITS[0]);
  else digs.pop();
  return next + digs.join("");
}

function orderDecrementInteger(integer) {
  if (integer.length !== orderIntegerLength(integer[0])) {
    throw new Error(`invalid integer part of order key: ${integer}`);
  }
  const [head, ...digs] = integer.split("");
  let borrow = true;
  for (let i = digs.length - 1; borrow && i >= 0; i -= 1) {
    const d = ORDER_DIGITS.indexOf(digs[i]) - 1;
    if (d === -1) digs[i] = ORDER_DIGITS[ORDER_DIGITS.length - 1];
    else {
      digs[i] = ORDER_DIGITS[d];
      borrow = false;
    }
  }
  if (!borrow) return head + digs.join("");
  if (head === "a") return `Z${ORDER_DIGITS[ORDER_DIGITS.length - 1]}`;
  if (head === "A") return null;
  const next = String.fromCharCode(head.charCodeAt(0) - 1);
  if (next < "Z") digs.push(ORDER_DIGITS[ORDER_DIGITS.length - 1]);
  else digs.pop();
  return next + digs.join("");
}

function orderIntegerPart(key) {
  const integerLength = orderIntegerLength(key[0]);
  if (integerLength > key.length) throw new Error(`invalid order key: ${key}`);
  return key.slice(0, integerLength);
}

/** Upstream `generateKeyBetween`: a legal key strictly between `a` and `b` (`null` = open end). */
function orderKeyBetween(a, b) {
  if (a != null && !isLegalOrderKey(a)) throw new Error(`invalid order key: ${a}`);
  if (b != null && !isLegalOrderKey(b)) throw new Error(`invalid order key: ${b}`);
  if (a != null && b != null && a >= b) throw new Error(`${a} >= ${b}`);
  if (a == null) {
    if (b == null) return `a${ORDER_DIGITS[0]}`;
    const ib = orderIntegerPart(b);
    const fb = b.slice(ib.length);
    if (ib === `A${"0".repeat(26)}`) return ib + orderMidpoint("", fb);
    if (ib < b) return ib;
    const res = orderDecrementInteger(ib);
    if (res == null) throw new Error("cannot decrement any more");
    return res;
  }
  if (b == null) {
    const ia = orderIntegerPart(a);
    const fa = a.slice(ia.length);
    const i = orderIncrementInteger(ia);
    return i == null ? ia + orderMidpoint(fa, null) : i;
  }
  const ia = orderIntegerPart(a);
  const fa = a.slice(ia.length);
  const ib = orderIntegerPart(b);
  const fb = b.slice(ib.length);
  if (ia === ib) return ia + orderMidpoint(fa, fb);
  const i = orderIncrementInteger(ia);
  if (i == null) throw new Error("cannot increment any more");
  if (i < b) return i;
  return ia + orderMidpoint(fa, null);
}

/** Upstream `generateKeyBetween`, for one layer key (the patch layer's reorder). */
export function layerKeyBetween(a, b) {
  return orderKeyBetween(a, b);
}

/** Upstream `generateNKeysBetween`: `n` ascending keys between `a` and `b`. */
export function layerKeysBetween(a, b, n) {
  return orderKeysBetween(a, b, n);
}

/** Upstream `generateNKeysBetween`: `n` legal keys in ascending order between `a` and `b`. */
function orderKeysBetween(a, b, n) {
  if (n === 0) return [];
  if (n === 1) return [orderKeyBetween(a, b)];
  if (b == null) {
    let c = orderKeyBetween(a, b);
    const result = [c];
    for (let i = 0; i < n - 1; i += 1) {
      c = orderKeyBetween(c, b);
      result.push(c);
    }
    return result;
  }
  if (a == null) {
    let c = orderKeyBetween(a, b);
    const result = [c];
    for (let i = 0; i < n - 1; i += 1) {
      c = orderKeyBetween(a, c);
      result.push(c);
    }
    return result.reverse();
  }
  const mid = Math.floor(n / 2);
  const c = orderKeyBetween(a, b);
  return [
    ...orderKeysBetween(a, c, mid),
    c,
    ...orderKeysBetween(c, b, n - mid - 1),
  ];
}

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
function wrapTextLines(text, maxWidth, fontSize) {
  const capacity = Math.max(1, Math.floor(maxWidth / fontSize));
  const lines = [];
  for (const line of String(text).split("\n")) {
    if (!line) {
      lines.push("");
      continue;
    }
    let current = "";
    let columns = 0;
    for (const ch of line) {
      const width = /[\x00-\x7f]/.test(ch) ? 0.5 : 1;
      if (current && columns + width > capacity) {
        lines.push(current);
        current = "";
        columns = 0;
      }
      current += ch;
      columns += width;
    }
    lines.push(current);
  }
  return lines;
}

function textRows(text, maxWidth, fontSize) {
  return Math.max(1, wrapTextLines(text, maxWidth, fontSize).length);
}

/**
 * How tall a text's line budget has to be: rows × fontSize × lineHeight, the
 * same arithmetic `makeLabel` and `makeLineLabel` use. `maxWidth` of `Infinity`
 * counts only the explicit newlines, which is what a standalone text carries.
 */
export function textBlockHeight(text, maxWidth, fontSize, lineHeight = LINE_HEIGHT) {
  return Math.round(textRows(text, maxWidth, fontSize) * fontSize * lineHeight);
}

/** Rendered columns of one line: ASCII glyphs are about half, CJK about full. */
function lineColumns(line) {
  let columns = 0;
  for (const ch of line) columns += /[\x00-\x7f]/.test(ch) ? 0.5 : 1;
  return columns;
}

/** Smallest box a standalone text gets, so a one-glyph label is still clickable. */
const TEXT_MIN_WIDTH = 24;

/**
 * Size of a standalone (unbound) text element, for the string it carries.
 *
 * Creation (`expandElement`) and the 1.5.0 patch layer both go through here, so
 * a text box means the same thing whichever entry wrote it:
 *
 *   - a stated `width` is a fixed box: explicit `\n` splits first, then lines
 *     wider than the box wrap, `text` carries those renderer breaks and
 *     `originalText` keeps the unwrapped source;
 *   - without one the box grows to its longest line and only explicit `\n`
 *     makes rows;
 *   - `height` is rows × fontSize × lineHeight, unless the caller stated a
 *     height of its own, which is kept as given.
 *
 * The old creation estimate counted one line and measured `string.length`
 * (newlines included), so "A\nB" came out one row tall and wide enough for the
 * break character; the patch layer counted newlines but never wrapped and never
 * re-measured width, so changing the text or font left a stale box.
 */
export function layoutStandaloneText(
  source,
  { fontSize = 20, lineHeight = LINE_HEIGHT, width, height } = {},
) {
  const text = typeof source === "string" ? source : String(source ?? "");
  const size = Number.isFinite(fontSize) && fontSize > 0 ? fontSize : 20;
  const lh = Number.isFinite(lineHeight) && lineHeight > 0 ? lineHeight : LINE_HEIGHT;
  const fixed = Number.isFinite(width) && width > 0;
  const lines = fixed ? wrapTextLines(text, width, size) : text.split("\n");
  // A loop rather than `Math.max(...lines.map(…))`: spreading one argument per
  // row throws a RangeError on a text with thousands of lines, and a fixed box
  // has no width to measure at all.
  let maxColumns = 0;
  if (!fixed) {
    for (const line of lines) {
      const columns = lineColumns(line);
      if (columns > maxColumns) maxColumns = columns;
    }
  }
  const measuredWidth = Math.max(TEXT_MIN_WIDTH, Math.ceil(maxColumns * size));
  const measuredHeight = Math.max(1, lines.length) * size * lh;
  return {
    text: lines.join("\n"),
    originalText: text,
    width: fixed ? width : measuredWidth,
    height: Number.isFinite(height) ? height : Math.round(measuredHeight),
    rows: lines.length,
    fixedWidth: fixed,
  };
}

function stickyTextHeight(text, shape, fontSize, lineHeight = LINE_HEIGHT) {
  return Math.round(textRows(text, labelWidth(shape), fontSize) * fontSize * lineHeight);
}

function stickyAutoHeight(text, shape, fontSize, lineHeight = LINE_HEIGHT) {
  const baseHeight = Math.max(Number(shape.baseHeight) || STICKY_NOTE_MIN_SIZE, STICKY_NOTE_MIN_SIZE);
  return Math.max(baseHeight, stickyTextHeight(text, shape, fontSize, lineHeight) + STICKY_NOTE_TEXT_PAD);
}

/**
 * Upstream sticky-note font fitting (`getStickyNoteLayout` in 0.18.0-6917251):
 * start at the ceiling (`baseFontSize`), step down by 2px until the text fits
 * the note's base height, never below 16px. If even 16px does not fit, keep
 * 16px and let the note grow.
 */
function fitStickyText(text, shape, ceiling) {
  const minFont = Math.min(STICKY_NOTE_MIN_FONT_SIZE, ceiling);
  const baseHeight = Math.max(Number(shape.baseHeight) || STICKY_NOTE_MIN_SIZE, STICKY_NOTE_MIN_SIZE);
  const maxTextHeight = Math.max(baseHeight - STICKY_NOTE_TEXT_PAD, 0);
  const innerWidth = labelWidth(shape);
  const measure = (fontSize) => {
    const lines = wrapTextLines(text, innerWidth, fontSize);
    const height = Math.round(lines.length * fontSize * LINE_HEIGHT);
    return { fontSize, height, text: lines.join("\n") };
  };
  if (!String(text).trim()) {
    const m = { fontSize: ceiling, height: 0, text: "" };
    return { ...m, noteHeight: baseHeight };
  }
  const candidates = [];
  for (let s = ceiling; s > minFont; s -= STICKY_NOTE_FONT_STEP) candidates.push(s);
  candidates.push(minFont);
  let chosen = measure(candidates[candidates.length - 1]);
  for (const size of candidates) {
    const m = measure(size);
    if (m.height <= maxTextHeight) {
      chosen = m;
      break;
    }
    chosen = m;
  }
  return { ...chosen, noteHeight: Math.max(baseHeight, chosen.height + STICKY_NOTE_TEXT_PAD) };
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
  created: null,
};

let nonce = 1000000;
const nextNonce = () => ++nonce;

/** Full Excalidraw element -> short form. */
export function compactElement(el, labels) {
  const out = {
    id: el.id,
    t: el.type,
    x: el.x,
    y: el.y,
    w: el.width,
    h: el.height,
  };
  if (labels && labels[el.id]) {
    const label = labels[el.id];
    // `originalText` is the unwrapped source; `text` carries renderer-inserted
    // line breaks. Emitting `text` would turn the line breaks into permanent
    // content on the next write.
    out.label = typeof label.originalText === "string" ? label.originalText : label.text;
    out.labelElementId = label.id;
    // On a sticky note the user-picked size (`baseFontSize`, the ceiling) is
    // what `lfs` means; the live `fontSize` is the fitted value, which upstream
    // recomputes from the note and its label anyway.
    out.lfs =
      el.type === "stickynote" && typeof label.baseFontSize === "number" && Number.isFinite(label.baseFontSize)
        ? label.baseFontSize
        : label.fontSize;
    out.lff = label.fontFamily;
    out.lc = label.strokeColor;
    // Where the label sits along its arrow/line (upstream `labelPosition`).
    if (
      (el.type === "arrow" || el.type === "line") &&
      typeof label.labelPosition === "number" &&
      Number.isFinite(label.labelPosition)
    ) {
      out.lp = label.labelPosition;
    }
  }
  if (el.type === "stickynote" && typeof el.baseHeight === "number" && Number.isFinite(el.baseHeight)) {
    // A note grows above `baseHeight` to fit its text; the two must travel
    // separately or a round trip would either flatten the growth into the base
    // height or shrink the note back down.
    out.bh = el.baseHeight;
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
    // Points travel when the element is free (no from/to), or when it is a
    // multi-segment route: a 2-point bound arrow derives its endpoints from
    // its bindings, but a polyline's bends cannot be re-derived and were being
    // lost on every read/write round trip.
    if (
      Array.isArray(el.points) &&
      el.points.length >= 2 &&
      ((!out.from && !out.to) || el.points.length > 2)
    ) {
      out.pts = el.points.map(([x, y]) => [x, y]);
    }
    // `head` states the end arrowhead, `startHead` the start one. The default
    // for an arrow's end is `arrow`; `null` (headless) must be stated as
    // `"none"` or the next expansion would not know the difference.
    const endHead = el.endArrowhead ?? null;
    if (endHead === null) {
      if (el.type === "arrow") out.head = "none";
    } else if (!(el.type === "arrow" && endHead === "arrow")) {
      out.head = endHead;
    }
    if (el.startArrowhead) out.startHead = el.startArrowhead;
  }
  if (el.backgroundColor && el.backgroundColor !== "transparent") out.bg = el.backgroundColor;
  if (el.strokeColor && el.strokeColor !== "#1e1e1e") out.s = el.strokeColor;
  if (el.opacity && el.opacity !== 100) out.op = el.opacity;
  if (el.roughness === 0) out.clean = true;
  return out;
}

export function compactScene(elements) {
  const live = elements.filter((e) => !e.isDeleted);
  // Bound text must not be emitted as an element of its own.
  //
  // It has already ridden along as the host's `label`, and `expandScene`
  // regenerates it under the same id on the way back in. Emitting it twice
  // means the round trip throws `duplicate id in payload` — and the round trip
  // is not an edge case, it is the documented way to edit a board.
  //
  // Only text whose container actually exists is a label. An orphan (its
  // containerId points at nothing) would otherwise be filtered out of the
  // compact form entirely and silently vanish on the next write; it is emitted
  // as the standalone text it effectively is.
  const hosts = new Set(live.filter((e) => e.type !== "text").map((e) => e.id));
  const labels = {};
  for (const e of live) {
    if (e.type === "text" && e.containerId && hosts.has(e.containerId)) labels[e.containerId] = e;
  }
  return live
    .filter((e) => !(e.type === "text" && e.containerId && hosts.has(e.containerId)))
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
        // A legal base key. `expandScene` replaces it with the slot the layer
        // assignment chose; a direct caller of `expandElement` gets a key that
        // passes Excalidraw's validateOrderKey (the old `a00000000` default did
        // not — its fraction ends in the zero digit).
        index: index || "a0",
        updated: Date.now(),
        created: Date.now(),
        roundness: type === "ellipse" || type === "text" || type === "line" ? null : { type: 3 },
      };

  // The z-order slot, when the caller has one. `expandScene` passes none and
  // assigns every layer key in one pass at the end (`assignLayerIndices`), so an
  // existing element keeps its old legal key instead of being renumbered; a
  // direct caller without an index keeps the existing key or gets the base "a0".
  const next = { ...base, type, index: index || base.index || "a0" };
  const x = numField(spec, "x", spec.id);
  const y = numField(spec, "y", spec.id);
  const w = numField(spec, "w", spec.id);
  const h = numField(spec, "h", spec.id);
  const op = numField(spec, "op", spec.id);
  if (x !== undefined) next.x = x;
  if (y !== undefined) next.y = y;
  if (w !== undefined) next.width = w;
  if (h !== undefined) next.height = h;
  if (spec.s) next.strokeColor = spec.s;
  if (spec.bg !== undefined) next.backgroundColor = spec.bg;
  if (op !== undefined) next.opacity = op;
  // Only a true `clean` restyles. An explicit `false` has always meant "leave the
  // roughness alone", and the string "false" used to be read as true.
  if (boolField(spec, "clean", spec.id) === true) next.roughness = 0;

  // A brand-new shape inherits nothing, so its geometry has to be stated. The
  // tool schema no longer marks x/y/w/h required — a bound arrow legitimately
  // omits them — which moves the guarantee here. Without it, narrowing the
  // schema would trade "rejected up front" for "written with no coordinates".
  if (!existing && type !== "arrow" && type !== "line") {
    if (x === undefined || y === undefined) {
      throw new Error(`${spec.id}: 新建 ${type} 必须给出有限的 x 与 y`);
    }
    // Standalone text derives its box from the string it carries.
    if (type !== "text" && (w === undefined || h === undefined)) {
      throw new Error(`${spec.id}: 新建 ${type} 必须给出有限的 w 与 h`);
    }
  }

  if (type === "text") {
    // `originalText` is the unwrapped source; `text` may carry the line breaks a
    // fixed-width box inserted. Reading the source from `originalText` first is
    // what keeps a font-size change from wrapping already-wrapped text again —
    // and a payload that restates the rendered `text` verbatim is a round trip,
    // not a new source.
    const prevRendered = typeof existing?.text === "string" ? existing.text : "";
    const prevSource = typeof existing?.originalText === "string" ? existing.originalText : prevRendered;
    const stated = typeof spec.text === "string" ? spec.text : null;
    const source = stated === null ? prevSource : existing && stated === prevRendered ? prevSource : stated;
    const fontSize = numField(spec, "fs", spec.id) ?? existing?.fontSize ?? 20;
    next.fontSize = fontSize;
    next.fontFamily = numField(spec, "ff", spec.id) ?? existing?.fontFamily ?? 5;
    next.lineHeight = existing?.lineHeight ?? LINE_HEIGHT;
    next.textAlign = existing?.textAlign ?? "center";
    next.verticalAlign = existing?.verticalAlign ?? "middle";
    if (!existing) next.containerId = null;
    // A stated width that differs from the stored one (or any stated width on a
    // new element) makes this a fixed box; an element that already was one keeps
    // its own width. Restating the stored width is not a change.
    const fixedWidth =
      w !== undefined && w > 0 && (!existing || w !== existing.width)
        ? w
        : existing?.autoResize === false && Number.isFinite(existing?.width) && existing.width > 0
          ? existing.width
          : undefined;
    const sourceChanged = !existing || (stated !== null && stated !== prevRendered);
    const sizeChanged = !!existing && fontSize !== (existing.fontSize ?? 20);
    const widthChanged = !!existing && w !== undefined && w > 0 && w !== existing.width;
    // An explicitly stated height is kept as given, but only when it is new: the
    // compact form always restates the stored height, and honouring that would
    // leave the line budget of an edited text at its old row count.
    const explicitHeight = !existing || (h !== undefined && h !== existing.height) ? h : undefined;
    if (!existing || sourceChanged || sizeChanged || widthChanged) {
      const layout = layoutStandaloneText(source, {
        fontSize,
        lineHeight: next.lineHeight,
        width: fixedWidth,
        height: explicitHeight,
      });
      next.text = layout.text;
      next.originalText = layout.originalText;
      next.width = layout.width;
      next.height = layout.height;
      next.autoResize = layout.fixedWidth ? false : (existing?.autoResize ?? true);
    } else if (typeof spec.text === "string") {
      // Unchanged layout: keep the stored box, the rendered breaks and the source.
      next.text = prevRendered;
      next.originalText = prevSource;
    }
  }

  if (type === "stickynote") {
    // Native sticky note (upstream `stickynote`): a filled card with a
    // `baseHeight` it grows above to fit its bound label. Style invariants
    // mirror upstream `normalizeStickyNote`: solid fill, never-transparent
    // colours, width/baseHeight at least 75 and baseHeight <= height.
    const bh = numField(spec, "bh", spec.id);
    if (!existing) {
      if (bh !== undefined) next.baseHeight = bh;
      else if (h !== undefined) next.baseHeight = h;
      else next.baseHeight = STICKY_NOTE_DEFAULT_SIZE;
    } else if (bh !== undefined) {
      next.baseHeight = bh;
    } else if (h !== undefined) {
      // No `bh` in the request: the height asked for is the base height.
      next.baseHeight = h;
    } else if (typeof next.baseHeight !== "number") {
      next.baseHeight = typeof next.height === "number" ? next.height : STICKY_NOTE_DEFAULT_SIZE;
    }
    next.fillStyle = "solid";
    if (typeof next.backgroundColor !== "string" || next.backgroundColor === "transparent") {
      next.backgroundColor = STICKY_NOTE_BG;
    }
    if (typeof next.strokeColor !== "string" || next.strokeColor === "transparent") {
      next.strokeColor = "#1e1e1e";
    }
    const width = Number(next.width);
    const baseHeight = Number(next.baseHeight);
    const height = Number(next.height);
    next.width = Math.max(Number.isFinite(width) ? width : 0, STICKY_NOTE_MIN_SIZE);
    next.baseHeight = Math.max(Number.isFinite(baseHeight) ? baseHeight : STICKY_NOTE_DEFAULT_SIZE, STICKY_NOTE_MIN_SIZE);
    next.height = Math.max(Number.isFinite(height) ? height : 0, next.baseHeight);
  }

  if (type === "arrow" || type === "line") {
    // Geometry arrives one of two ways: `from`/`to` ask for it to be derived from
    // the two shapes (resolved in a later pass), `pts` states it outright.
    const fromEnd = typeof spec.from === "string" && spec.from.trim() ? spec.from.trim() : null;
    const toEnd = typeof spec.to === "string" && spec.to.trim() ? spec.to.trim() : null;
    const deferred = Boolean(fromEnd || toEnd);
    // `board_write` replaces the whole scene, so a caller editing one coordinate of
    // a free segment has no reason to restate its geometry: when the payload omits
    // `pts`, the element's stored points are the answer.
    const statedPoints = pointsFromSpec(spec.pts, spec.id);
    const given = statedPoints && statedPoints.length >= 2 ? statedPoints : null;
    // A brand-new segment with one end bound has nothing to derive its other end
    // from. It used to fall through to `[[0, 0], [w, h]]` built from undefined
    // w/h — an arrow from the shape to the world origin — so a single-ended
    // request has to state where it lands. An existing arrow rewritten without
    // coordinates keeps its stored points below; a two-ended one is resolved
    // from its bindings.
    if (!existing && Boolean(fromEnd) !== Boolean(toEnd)) {
      if (x === undefined || y === undefined) {
        throw new Error(`${spec.id}: 新建单端 ${type} 必须给出有限的 x 与 y（另一端没有绑定目标，落点要写明白）`);
      }
      if (!given) {
        throw new Error(`${spec.id}: 新建单端 ${type} 必须给出有效的 pts（至少两个 [dx, dy] 有限数字点）`);
      }
    }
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
    {
      // `startHead` is the start arrowhead; `head` the end one, where `"none"`
      // asks for no arrowhead while staying an `arrow` — the only kind
      // Excalidraw binds, so the only kind that can follow the shapes it joins
      // (see binding.js). `null` is a real choice (headless), so an omitted
      // field keeps whatever the element had instead of falling through `??`
      // to the `arrow` default.
      const defaultEnd = type === "arrow" ? "arrow" : null;
      next.startArrowhead =
        spec.startHead !== undefined
          ? arrowheadFromSpec(spec.startHead, spec.id, "startHead")
          : existing?.startArrowhead !== undefined
            ? existing.startArrowhead
            : null;
      next.endArrowhead =
        spec.head !== undefined
          ? arrowheadFromSpec(spec.head, spec.id, "head")
          : existing?.endArrowhead !== undefined
            ? existing.endArrowhead
            : defaultEnd;
    }
    next.lastCommittedPoint = existing?.lastCommittedPoint ?? null;
    // Only a brand-new segment gets the default roundness. An existing arrow or
    // line with `roundness: null` keeps it — restyling an element the writer only
    // named, never edited, is geometry/style drift (WB005).
    next.roundness = existing ? existing.roundness : { type: 2 };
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

  // Same rule as above for the rounded default: new shapes get it, existing
  // elements keep whatever roundness they were stored with (an image, freedraw
  // or standalone text has `null` there, and inventing `{ type: 3 }` for them
  // changed the stored style of every untouched picture on a full rewrite).
  if (!existing && type !== "arrow" && type !== "line" && !next.roundness) {
    next.roundness = { type: 3 };
  }
  return next;
}

/** Expand a whole scene against the live one, keeping untouched elements. */
export function expandScene(specs, liveElements = []) {
  if (!Array.isArray(specs)) throw new Error("elements must be an array");
  // 逐个元素先判空：`null` / 非对象放进循环会在 `spec.t` 上抛原生 TypeError，
  // 绕过 `expandElement` 那句统一的文案。这里提前给出同一句话。
  for (const spec of specs) {
    if (!spec || typeof spec !== "object") throw new Error("element must be an object");
  }
  // `t` 是正名，`type` 是 `expandElement` 一直支持的别名（`t || type`，`t` 优先）。
  // 分流与两处标签判定必须与它同一口径，否则 `{ type: "arrow", from, to }` 会被
  // 当作形状放进 `shapes`，绑定与几何全丢。
  const typeOf = (s) => s?.t || s?.type;
  // `claimLabel` 原本每个标签扫一遍 `specs`，标签多时是二次项；id 集合预建一次。
  // 入口已判过非空对象，这里仍防御一次：构建 Set 时不能因为异常元素抛错。
  const specIds = new Set();
  for (const spec of specs) {
    if (spec && typeof spec === "object") specIds.add(spec.id);
  }
  const byId = new Map(liveElements.filter((e) => !e.isDeleted).map((e) => [e.id, e]));
  const seen = new Set();
  const liveLabels = new Map(liveElements.filter((e) => !e.isDeleted && e.type === "text" && e.containerId)
    .map((e) => [e.containerId, e]));
  const claimLabel = (text) => {
    if (seen.has(text.id) || specIds.has(text.id)) throw new Error(`duplicate id in payload: ${text.id}`);
    seen.add(text.id);
  };

  // Pass 1: shapes, plus the bound label each one asks for. Shapes come first so
  // arrows can be measured against real geometry in pass 2.
  const shapes = [];
  const labels = [];
  const lines = [];
  const take = (spec) => {
    if (seen.has(spec.id)) throw new Error(`duplicate id in payload: ${spec.id}`);
    seen.add(spec.id);
    const prev = byId.get(spec.id);
    // No layer key yet: `assignLayerIndices` gives every element its slot once
    // the whole scene exists, so an existing element keeps its old legal key.
    const el = expandElement(spec, prev);
    // Kept only for this expansion: `bindArrows` reads the live element to tell
    // an unchanged anchor from a retargeted one. Deleted before the scene is
    // returned, so it never reaches the stored board.
    el.__prev = prev;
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
    const type = typeOf(spec);
    if (spec.label !== undefined && type !== "arrow" && type !== "line") {
      // The label is placed in the slot right after its shape by
      // `assignLayerIndices`, so it rests on top of the box it belongs to.
      const text = makeLabel(spec, el, undefined, liveLabels.get(el.id));
      claimLabel(text);
      labels.push(text);
    }
    if (spec.label !== undefined && (type === "arrow" || type === "line")) {
      // `lp` is the label's position along the line (0–1). Malformed values are
      // refused here rather than silently clamped, so the writer learns why.
      if (spec.lp !== undefined) labelPositionFromSpec(spec.lp, spec.id);
      el.__label = spec.label;
      el.__spec = spec;
    }
    return el;
  };

  for (const spec of specs) {
    const type = typeOf(spec);
    if (type === "arrow" || type === "line") continue;
    shapes.push(take(spec));
  }
  for (const spec of specs) {
    const type = typeOf(spec);
    if (type !== "arrow" && type !== "line") continue;
    const el = take(spec);
    el.__from = typeof spec.from === "string" && spec.from.trim() ? spec.from.trim() : null;
    el.__to = typeof spec.to === "string" && spec.to.trim() ? spec.to.trim() : null;
    // `pts` given outright is geometry the writer chose (a free segment, or a
    // multi-segment route); it must not be replaced by the binding-derived
    // two-point leg.
    const stated = pointsFromSpec(spec.pts, spec.id);
    el.__explicitPts = Boolean(stated && stated.length >= 2);
    lines.push(el);
  }

  const all = [...shapes, ...labels, ...lines];
  const index = new Map(all.map((e) => [e.id, e]));

  // Bindings first: they decide both anchors and (for 2-point arrows) geometry.
  bindArrows(lines, index);
  for (const line of lines) {
    if (line.type !== "arrow") {
      // A line is a static segment: geometry may be resolved from from/to, but
      // upstream restore clears start/endBinding on every non-arrow linear
      // element, so none is ever stored on it.
      line.startBinding = null;
      line.endBinding = null;
    }
    if (line.__from || line.__to) resolveArrow(line, index, byId);
  }

  // Arrow labels are generated after the geometry settles: the label sits on the
  // line (at `lp` when given), so it cannot be placed until the points are final.
  for (const line of lines) {
    if (line.__label === undefined) continue;
    const text = makeLineLabel({ ...line.__spec, label: line.__label }, line, undefined, liveLabels.get(line.id));
    claimLabel(text);
    all.push(text);
    index.set(text.id, text);
  }

  for (const el of all) {
    delete el.__from;
    delete el.__to;
    delete el.__label;
    delete el.__spec;
    delete el.__prev;
    delete el.__explicitPts;
  }

  // Last word on every reference: an end that moved to another shape, a label
  // that was dropped, an arrow rewritten as a free polyline — all of them leave
  // the old target holding a registration for an element that no longer points
  // back. Upstream restore trims the same way; doing it here means what is
  // written is already what loads.
  pruneStaleReferences(all);
  // Finally hand out the z-order keys, preserving what the existing scene
  // already had (WB005 图层保真).
  return assignLayerIndices(all, liveElements);
}

/**
 * The live scene's layer order: elements with a legal key sorted by it, a
 * missing or illegal key keeping its stored place (see `oldLayerOrder`). The
 * patch layer's reorder reads the same sequence `assignLayerIndices` does.
 */
export function layerOrder(elements) {
  return oldLayerOrder(elements);
}

/**
 * Bump the fields that say "this element changed" on a modified copy: `version`
 * + 1, a fresh `versionNonce`, and `updated`. Elements a patch leaves alone never
 * go through here, which is what keeps an unrelated element byte-identical.
 */
export function bumpElementVersion(el, now = Date.now()) {
  const version = Number.isFinite(el?.version) ? el.version : 0;
  return { ...el, version: version + 1, versionNonce: nextNonce(), updated: now };
}

/**
 * The layer order an existing scene already had, before this rewrite.
 *
 * Elements with a legal key are ordered by that key — the same comparison
 * `orderByFractionalIndex` uses to draw them. A missing or illegal key carries
 * no position of its own, so it keeps its stored place: right after the nearest
 * legal element before it in the file (or before everything, when there is
 * none), which is where Excalidraw's own `syncInvalidIndices` puts it.
 */
function oldLayerOrder(live) {
  const legal = [];
  const trailing = new Map();
  let anchor = null;
  live.forEach((el, pos) => {
    if (isLegalOrderKey(el.index)) {
      legal.push({ el, pos });
      anchor = el;
      return;
    }
    const list = trailing.get(anchor) ?? [];
    list.push(el);
    trailing.set(anchor, list);
  });
  legal.sort((a, b) => (a.el.index < b.el.index ? -1 : a.el.index > b.el.index ? 1 : a.pos - b.pos));
  const out = [...(trailing.get(null) ?? [])];
  for (const { el } of legal) {
    out.push(el);
    const extra = trailing.get(el);
    if (extra) out.push(...extra);
  }
  return out;
}

/**
 * Give every element of a full rewrite its z-order `index`, and return the scene
 * sorted the way Excalidraw sorts it (array order == layer order, keys strictly
 * increasing — the invariant `validateFractionalIndices` checks).
 *
 * Existing elements (same id as a live, non-deleted element) keep their old
 * legal key and their old relative order. Keys that are missing, illegal,
 * duplicated or out of order are repaired as a run between the nearest good
 * keys on either side. New elements are appended after every existing element.
 * A bound text label occupies the slot directly after its container (upstream
 * `normalizeBoundElementsOrder` moves it there on load), so its key is minted in
 * that slot — or kept, when its old key was legal and already in that slot.
 */
function assignLayerIndices(elements, liveElements) {
  const sceneById = new Map(elements.map((el) => [el.id, el]));
  const live = (Array.isArray(liveElements) ? liveElements : []).filter(
    (el) => el && typeof el.id === "string" && el.id && !el.isDeleted,
  );
  const oldOrder = oldLayerOrder(live);
  const kept = oldOrder.filter((el) => sceneById.has(el.id));

  // Bound text follows its container; anything else is a layer of its own.
  const containerOf = new Map();
  for (const el of elements) {
    if (el.type !== "text" || !el.containerId) continue;
    const container = sceneById.get(el.containerId);
    if (!container || container === el) continue;
    containerOf.set(el.id, container.id);
  }

  // Kept labels only keep their slot when they already sit directly above their
  // container; one stored elsewhere is moved there, the way restore would move
  // it. Kept non-labels stay in the old layer order.
  const keptPos = new Map(kept.map((el, pos) => [el.id, pos]));
  const main = [];
  for (let pos = 0; pos < kept.length; pos += 1) {
    const oldEl = kept[pos];
    const containerId = containerOf.get(oldEl.id);
    if (containerId !== undefined && keptPos.get(containerId) !== pos - 1) continue;
    main.push(oldEl);
  }
  const mainIds = new Set(main.map((el) => el.id));

  // `attached` collects every label that takes a freshly minted slot right after
  // its container: new labels, and kept labels whose old slot was not there.
  const attached = new Map();
  for (const el of elements) {
    if (mainIds.has(el.id)) continue;
    const containerId = containerOf.get(el.id);
    if (containerId === undefined) continue;
    const list = attached.get(containerId) ?? [];
    list.push(el);
    attached.set(containerId, list);
  }

  /* ---- main sequence: existing elements in their old order ---------------- */
  const keyById = new Map();
  let last = null;
  for (let i = 0; i < main.length; ) {
    const oldIndex = main[i].index;
    if (isLegalOrderKey(oldIndex) && (last === null || oldIndex > last)) {
      keyById.set(main[i].id, oldIndex);
      last = oldIndex;
      i += 1;
      continue;
    }
    // A corrupted run: repair it as a block between the nearest good key before
    // it (`last`) and the next good key after it (the run's upper bound).
    const run = [];
    let end = i;
    while (end < main.length) {
      const candidate = main[end].index;
      if (isLegalOrderKey(candidate) && (last === null || candidate > last)) break;
      run.push(main[end]);
      end += 1;
    }
    const upper = end < main.length ? main[end].index : null;
    const minted = orderKeysBetween(last, upper, run.length);
    run.forEach((el, slot) => keyById.set(el.id, minted[slot]));
    last = minted[minted.length - 1];
    i = end;
  }

  /* ---- assemble: old order, each container followed by its labels -------- */
  const ordered = [];
  const place = (el, key) => {
    keyById.set(el.id, key);
    ordered.push({ el, key });
  };
  for (let pos = 0; pos < main.length; pos += 1) {
    const el = main[pos];
    const key = keyById.get(el.id);
    // `main` holds the live element it was ordered by; what goes into the scene
    // is the freshly expanded element with the same id.
    ordered.push({ el: sceneById.get(el.id), key });
    const followers = attached.get(el.id);
    if (!followers?.length) continue;
    const next = pos + 1 < main.length ? keyById.get(main[pos + 1].id) : null;
    const keys = orderKeysBetween(key, next, followers.length);
    followers.forEach((follower, slot) => place(follower, keys[slot]));
  }

  /* ---- new elements: appended after every existing element ---------------- */
  let tail = ordered.length ? ordered[ordered.length - 1].key : null;
  for (const el of elements) {
    if (mainIds.has(el.id) || containerOf.has(el.id)) continue;
    const key = orderKeyBetween(tail, null);
    place(el, key);
    tail = key;
    for (const follower of attached.get(el.id) ?? []) {
      const followerKey = orderKeyBetween(tail, null);
      place(follower, followerKey);
      tail = followerKey;
    }
  }

  // Belt and braces: whatever happened above, the scene that leaves here has
  // strictly increasing legal keys in array order. A key that is not breaks
  // nothing visible until Excalidraw restores the board; catch it here instead.
  let previous = null;
  for (const item of ordered) {
    if (!isLegalOrderKey(item.key) || (previous !== null && !(item.key > previous))) {
      item.key = orderKeyBetween(previous, null);
    }
    previous = item.key;
  }
  for (const item of ordered) item.el.index = item.key;
  return ordered.map((item) => item.el);
}

/**
 * Drop every boundElements entry that no longer describes a live, two-way
 * relationship, then make sure each bound text is listed by its container.
 * Mutates the expanded elements (which are already fresh copies).
 */
export function pruneStaleReferences(elements) {
  const index = new Map(elements.map((e) => [e.id, e]));
  for (const el of elements) {
    if (!Array.isArray(el.boundElements)) continue;
    const seen = new Set();
    const kept = [];
    for (const ref of el.boundElements) {
      if (!ref || typeof ref.id !== "string" || seen.has(ref.id)) continue;
      const target = index.get(ref.id);
      if (!target || target.id === el.id) continue;
      if (target.type === "text") {
        // Only the shape the text belongs to may keep it.
        if (target.containerId !== el.id) continue;
        seen.add(ref.id);
        kept.push({ id: target.id, type: "text" });
      } else if (target.type === "arrow") {
        // Only an arrow whose binding still names this element keeps it.
        const pointsBack =
          target.startBinding?.elementId === el.id || target.endBinding?.elementId === el.id;
        if (!pointsBack) continue;
        seen.add(ref.id);
        kept.push({ id: target.id, type: "arrow" });
      }
    }
    el.boundElements = kept.length ? kept : null;
  }
  for (const el of elements) {
    if (el.type !== "text" || !el.containerId) continue;
    const container = index.get(el.containerId);
    if (!container || container.id === el.id) {
      el.containerId = null;
      continue;
    }
    const refs = Array.isArray(container.boundElements) ? [...container.boundElements] : [];
    if (!refs.some((ref) => ref?.id === el.id)) {
      container.boundElements = [...refs, { id: el.id, type: "text" }];
    }
  }
  return elements;
}

/** The text that lives inside a shape and moves with it. */
function makeLabel(spec, shape, index, previous, options) {
  // Written as an explicit narrowing rather than a truthiness chain: the chain
  // ended in `&& null`, so the expression evaluated to `null` on every input and
  // `labelElementId` did nothing at all.
  const existing =
    typeof spec.labelElementId === "string" && spec.labelElementId.trim()
      ? spec.labelElementId.trim()
      : null;
  const raw = String(spec.label);
  const lineHeight = previous?.lineHeight ?? LINE_HEIGHT;
  const lfs = numField(spec, "lfs", spec.id);
  const lff = numField(spec, "lff", spec.id);
  const fs = numField(spec, "fs", spec.id);
  const propFontSize = lfs ?? previous?.fontSize ?? (fs ?? 20);
  const prevOriginal = previous ? (previous.originalText ?? previous.text) : null;
  // `relayout` (1.5.0 patch layer): the container was resized, so the stored
  // wrapped text and line budget no longer describe the new width. The label is
  // measured fresh even though its source text did not change.
  const unchanged = !!previous && prevOriginal === raw && options?.relayout !== true;
  let fontSize = propFontSize;
  let renderedText = raw;
  let originalText = raw;
  let height = Math.round(textRows(raw, labelWidth(shape), fontSize) * fontSize * lineHeight);
  let stickyCeiling = null;

  if (shape.type === "stickynote") {
    // A sticky note's label keeps the user-picked font size (`baseFontSize`,
    // the ceiling the fit shrinks from — preserved across relabels) and one
    // ink with the note: `lc` recolours both, otherwise the note's colour wins.
    const ceiling = stickyFontSize(lfs ?? previous?.baseFontSize ?? previous?.fontSize ?? fontSize);
    stickyCeiling = ceiling;
    const minFont = Math.min(STICKY_NOTE_MIN_FONT_SIZE, ceiling);
    const ceilingChanged = !!previous && Number.isFinite(previous.baseFontSize) && ceiling !== previous.baseFontSize;
    if (unchanged && !ceilingChanged && Number.isFinite(previous.fontSize)) {
      // An untouched, already-fitted note keeps its exact layout.
      fontSize = previous.fontSize;
      renderedText = typeof previous.text === "string" ? previous.text : raw;
      originalText = prevOriginal;
      height = Number.isFinite(previous.height)
        ? previous.height
        : stickyTextHeight(raw, shape, fontSize, lineHeight);
    } else {
      const prevFontSize = previous?.fontSize;
      const prevFitted =
        !!previous &&
        Number.isFinite(prevFontSize) &&
        prevFontSize < ceiling &&
        Math.abs(shape.height - stickyAutoHeight(prevOriginal, shape, prevFontSize, lineHeight)) < 0.5;
      const prevHeight = Number.isFinite(shape.height) ? shape.height : 0;
      const fitsAtPrevious =
        !!previous &&
        Number.isFinite(prevFontSize) &&
        prevFontSize > minFont &&
        stickyTextHeight(raw, shape, prevFontSize, lineHeight) <= Math.max(prevHeight - STICKY_NOTE_TEXT_PAD, 0);
      if (prevFitted || ceilingChanged || !fitsAtPrevious) {
        const fit = fitStickyText(raw, shape, ceiling);
        fontSize = fit.fontSize;
        renderedText = fit.text;
        height = fit.height;
        shape.height = fit.noteHeight;
      } else {
        // A manually sized note whose new label still fits at its current font
        // size keeps that size and height (test fixture: grown note, small edit).
        fontSize = prevFontSize;
        renderedText = wrapTextLines(raw, labelWidth(shape), fontSize).join("\n");
        height = stickyTextHeight(raw, shape, fontSize, lineHeight);
      }
    }
  } else if (unchanged) {
    // Unchanged label: keep both the wrapped render text and the unwrapped
    // originalText, so a read/write round trip does not replace the source
    // with renderer-inserted line breaks (nor unwrap the rendered box).
    renderedText = typeof previous.text === "string" ? previous.text : raw;
    originalText = prevOriginal;
    height = Number.isFinite(previous.height) ? previous.height : height;
  }

  const text = {
    ...DEFAULTS,
    type: "text",
    ...previous,
    id: existing || previous?.id || `${shape.id}-t`,
    index,
    // Keep an untouched label's ink seed: it is part of the element's style (and
    // part of what boardStore compares), so re-deriving it turned a no-op rewrite
    // into a change.
    seed: previous?.seed ?? Math.abs(hashString(`${shape.id}#label`)) % 2147483647,
    versionNonce: nextNonce(),
    updated: Date.now(),
    created: previous?.created ?? Date.now(),
    roundness: null,
    text: renderedText,
    originalText,
    fontSize,
    fontFamily: lff ?? previous?.fontFamily ?? 5,
    lineHeight,
    autoResize: previous?.autoResize ?? true,
    // Assigning the full string's length (newlines included) made a four-line
    // label claim four lines of width. `bindLabel` overwrites this with the
    // container's own width, so the value here only has to be sane; the row
    // count below is what has to be right.
    width: Math.max(24, raw.replace(/\n/g, "").length * 18 + 8),
    // The line budget. See `textRows`.
    height,
    strokeColor: spec.lc ?? previous?.strokeColor ?? "#334155",
    angle: previous?.angle ?? 0,
  };
  if (shape.type === "stickynote") {
    text.baseFontSize = stickyCeiling;
    const ink = spec.lc ?? shape.strokeColor ?? previous?.strokeColor ?? "#1e1e1e";
    text.strokeColor = ink;
    shape.strokeColor = ink;
  }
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
  const fontSize = numField(spec, "lfs", spec.id) ?? previous?.fontSize ?? 16;
  const lp = labelPositionFromSpec(spec.lp, arrow.id);
  const prevOriginal = previous ? (previous.originalText ?? previous.text) : null;
  const sameText = !!previous && prevOriginal === str && previous.fontSize === fontSize;
  const text = {
    ...DEFAULTS,
    type: "text",
    ...previous,
    id: spec.labelElementId || previous?.id || `${arrow.id}-t`,
    index,
    seed: previous?.seed ?? Math.abs(hashString(`${arrow.id}#label`)) % 2147483647,
    versionNonce: nextNonce(),
    updated: Date.now(),
    created: previous?.created ?? Date.now(),
    roundness: null,
    text: sameText ? previous.text : str,
    originalText: sameText ? (previous.originalText ?? str) : str,
    fontSize,
    fontFamily: numField(spec, "lff", spec.id) ?? previous?.fontFamily ?? 5,
    lineHeight: previous?.lineHeight ?? LINE_HEIGHT,
    autoResize: previous?.autoResize ?? true,
    // CJK glyphs are square; ASCII is roughly half. A branch label is short, so
    // an exact metric would be noise — this only has to be close enough that the
    // first paint does not shift the box. An unchanged label keeps the box it
    // already had, so a round trip does not nudge it.
    width: sameText && Number.isFinite(previous.width)
      ? previous.width
      : Math.max(16, str.replace(/\n/g, "").length * fontSize + 6),
    // An arrow label rides the line rather than sitting in a container, so
    // nothing wraps it; explicit newlines are the only way it gains rows.
    height: sameText && Number.isFinite(previous.height)
      ? previous.height
      : Math.round(textRows(str, Infinity, fontSize) * fontSize * (previous?.lineHeight ?? LINE_HEIGHT)),
    strokeColor: spec.lc ?? previous?.strokeColor ?? "#334155",
    angle: previous?.angle ?? 0,
    labelPosition: lp,
  };
  return bindLineLabel(arrow, text, lp);
}

/**
 * Bound text for a shape, as a fresh element placed by `bindLabel`.
 *
 * 1.5.0 patch layer: one shape's label is rebuilt from its live previous version
 * instead of re-expanding the whole board. `previous` is the live label (kept
 * id, seed, created and, for unchanged text, its exact layout); `options.relayout`
 * re-measures a label whose container was resized.
 */
export function createShapeLabel(spec, shape, previous, options) {
  return makeLabel(spec, shape, undefined, previous, options);
}

/** Bound text for an arrow/line, placed on the redrawn path by `bindLineLabel`. */
export function createLineLabel(spec, arrow, previous) {
  return makeLineLabel(spec, arrow, undefined, previous);
}

/**
 * Place an arrow between two shapes from its bindings.
 *
 * Endpoints go on the *outline*, not the centres: an arrow drawn from centre to
 * centre is hidden under both boxes and never touches a border, which is exactly
 * the "bound but looks unbound" failure. Each end is resolved from its own
 * anchor (`boundPoint`): a v2 `fixedPoint` + `mode` decides where the arrowhead
 * lands, a legacy v1 anchor falls back to the centre-to-centre approximation,
 * and the gap keeps the head off the outline the way Excalidraw draws it.
 *
 * Geometry given outright as `pts` (a free polyline or a multi-segment route)
 * is left alone: its bends cannot be derived from the anchors.
 */
const TARGET_GEOMETRY_KEYS = ["x", "y", "width", "height", "angle", "strokeWidth", "type"];

function targetGeometryChanged(prevEl, nextEl) {
  if (!prevEl || !nextEl) return true;
  for (const key of TARGET_GEOMETRY_KEYS) {
    const fallback = key === "angle" ? 0 : key === "strokeWidth" ? 2 : null;
    if ((prevEl[key] ?? fallback) !== (nextEl[key] ?? fallback)) return true;
  }
  return false;
}

function arrowWorldPoints(arrow) {
  const pts =
    Array.isArray(arrow.points) && arrow.points.length >= 2
      ? arrow.points
      : [[0, 0], [arrow.width ?? 0, arrow.height ?? 0]];
  const ox = Number.isFinite(arrow.x) ? arrow.x : 0;
  const oy = Number.isFinite(arrow.y) ? arrow.y : 0;
  return pts.map(([x, y]) => ({ x: ox + x, y: oy + y }));
}

function resolveArrow(arrow, index, prevIndex) {
  const isStaticLine = arrow.type === "line";
  const from = arrow.__from ? index.get(arrow.__from) : null;
  const to = arrow.__to ? index.get(arrow.__to) : null;
  if (isStaticLine && arrow.__explicitPts) return;
  resolveArrowGeometry(arrow, arrow.__prev ?? null, from, to, prevIndex);
}

/**
 * Re-derive one arrow's endpoints from its bindings and the current geometry of
 * the shapes it is bound to. `prev` is the arrow as it was stored and
 * `prevIndex` the scene it was stored in, which is how an end that did not
 * change (same target, same geometry) keeps its exact stored coordinates.
 *
 * Exported for the 1.5.0 patch layer: moving, resizing or rebinding one shape
 * has to refresh exactly the arrows that touch it, with the same arithmetic a
 * full rewrite (`expandScene`) uses.
 */
export function resolveArrowGeometry(arrow, prev, from, to, prevIndex) {
  const isStaticLine = arrow.type === "line";
  const startB = arrow.startBinding && arrow.startBinding.elementId === from?.id ? arrow.startBinding : null;
  const endB = arrow.endBinding && arrow.endBinding.elementId === to?.id ? arrow.endBinding : null;
  const startTarget = isBindable(from) && (isStaticLine || startB) ? from : null;
  const endTarget = isBindable(to) && (isStaticLine || endB) ? to : null;

  if (!startTarget && !endTarget) return;

  const prevStartTarget = !isStaticLine && prev?.startBinding?.elementId
    ? prevIndex.get(prev.startBinding.elementId) ?? null
    : null;
  const prevEndTarget = !isStaticLine && prev?.endBinding?.elementId
    ? prevIndex.get(prev.endBinding.elementId) ?? null
    : null;

  const startDirty =
    !!startTarget &&
    (isStaticLine ||
      !prev ||
      !prev.startBinding ||
      prev.startBinding.elementId !== startTarget.id ||
      targetGeometryChanged(prevStartTarget, startTarget));
  const endDirty =
    !!endTarget &&
    (isStaticLine ||
      !prev ||
      !prev.endBinding ||
      prev.endBinding.elementId !== endTarget.id ||
      targetGeometryChanged(prevEndTarget, endTarget));

  // Neither end changed: keep the stored exact geometry and bindings verbatim.
  // Recomputing here is what made rotated shapes' arrows and legacy anchors
  // drift on every unrelated edit.
  if (!startDirty && !endDirty) return;

  const world = arrowWorldPoints(arrow);
  const oldStart = world[0];
  const oldEnd = world[world.length - 1];
  const startFocus = startTarget ? (fixedPointPoint(startTarget, startB) ?? center(startTarget)) : null;
  const endFocus = endTarget ? (fixedPointPoint(endTarget, endB) ?? center(endTarget)) : null;

  let newStart = oldStart;
  if (startDirty) newStart = boundPoint(startTarget, startB, endFocus ?? oldEnd);
  let newEnd = oldEnd;
  if (endDirty) newEnd = boundPoint(endTarget, endB, startFocus ?? oldStart);

  const nextWorld = world.map((p, i) => {
    if (i === 0) return newStart;
    if (i === world.length - 1) return newEnd;
    return p;
  });
  const ox = nextWorld[0].x;
  const oy = nextWorld[0].y;
  arrow.x = ox;
  arrow.y = oy;
  arrow.points = nextWorld.map((p) => [p.x - ox, p.y - oy]);
  const xs = arrow.points.map((p) => p[0]);
  const ys = arrow.points.map((p) => p[1]);
  arrow.width = Math.max(...xs) - Math.min(...xs);
  arrow.height = Math.max(...ys) - Math.min(...ys);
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
