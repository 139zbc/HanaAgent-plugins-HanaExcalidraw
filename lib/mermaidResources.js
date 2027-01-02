/**
 * 1.4.14 Mermaid 任务的图片资源校验与合并。
 *
 * Mermaid 解析器在多数图里只产出原生图元，但某些图（例如 fallback 到 SVG
 * graphImage 的类型）会同时产出 `files`：{ [id]: { id, mimeType, dataURL } }。
 * 页面把新图元和新资源一起送回，后端在写盘前必须自己把住这一层：
 *
 *   - `files` 是普通自有属性映射（不是数组/Map/带原型的对象），file.id 与键一致；
 *   - 只接受 image/svg+xml、image/png、image/jpeg、image/webp；
 *   - dataURL 必须严格 base64（SVG 允许合法的百分号编码/utf8 形式，统一规范成 base64），
 *     且 MIME 与文件签名一致；单文件 4 MiB、合计 16 MiB、最多 64 个；
 *   - 新图元引用的资源必须随结果携带；与画板已有资源同 id 但内容不同一律拒绝覆盖；
 *   - SVG 里允许 Mermaid 正常使用的 foreignObject / xhtml / style，但 script、on* 事件、
 *     javascript:、外部 href/url、@import、XML 实体等主动或外部内容明确拒绝，
 *     不做“删掉就算安全”的静默改写。
 *
 * 最终写入用 COMPLETE_RESOURCES：调用方显式合并 files（append 保留旧资源，replace
 * 只带新资源），committed scene 只保留最终图元引用的资源。
 */

export const MERMAID_RESOURCE_LIMITS = Object.freeze({
  maxFiles: 64,
  maxBytesPerFile: 4 * 1024 * 1024,
  maxTotalBytes: 16 * 1024 * 1024,
});

export const MERMAID_RESOURCE_MIME_TYPES = Object.freeze([
  "image/svg+xml",
  "image/png",
  "image/jpeg",
  "image/webp",
]);

const ALLOWED_MIME = new Set(MERMAID_RESOURCE_MIME_TYPES);
const RESOURCE_ID = /^[A-Za-z0-9_-]{1,128}$/;
const MAX_DATA_URL_CHARS = MERMAID_RESOURCE_LIMITS.maxBytesPerFile * 4 + 4096;
const MAX_BASE64_CHARS = Math.ceil(MERMAID_RESOURCE_LIMITS.maxBytesPerFile / 3) * 4;
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

const fail = (reason, error) => ({ ok: false, reason, error });

/** Plain own-property map: `{}` or a null-prototype object, never an array/class instance. */
export function isPlainOwnMap(value) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function setOwn(target, key, value) {
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    configurable: true,
    writable: true,
  });
  return target;
}

/** Metadata fields kept verbatim; any other page-supplied field is dropped. */
const KEPT_RESOURCE_META = ["created", "lastRetrieved"];

/** `data:<mime>;<params>,<payload>` -> pieces, or null when the shape is unusable. */
function parseDataUrl(dataURL) {
  if (typeof dataURL !== "string") return null;
  const m = /^data:([^;,]*)((?:;[^;,]*)*),([\s\S]*)$/.exec(dataURL);
  if (!m) return null;
  const mime = m[1].trim().toLowerCase();
  if (!/^[a-z0-9.+-]+\/[a-z0-9.+-]+$/.test(mime)) return null;
  const params = m[2]
    .split(";")
    .slice(1)
    .map((p) => p.trim().toLowerCase())
    .filter(Boolean);
  return { mime, params, payload: m[3] };
}

function isStrictBase64Chars(payload) {
  if (typeof payload !== "string" || !payload || payload.length % 4 !== 0) return false;
  let pad = 0;
  if (payload.endsWith("==")) pad = 2;
  else if (payload.endsWith("=")) pad = 1;
  const end = payload.length - pad;
  if (end <= 0) return false;
  for (let i = 0; i < end; i += 1) {
    const code = payload.charCodeAt(i);
    const ok =
      (code >= 65 && code <= 90) ||
      (code >= 97 && code <= 122) ||
      (code >= 48 && code <= 57) ||
      code === 43 ||
      code === 47;
    if (!ok) return false;
  }
  return true;
}

export function decodeStrictBase64(payload) {
  if (!isStrictBase64Chars(payload)) return null;
  const bytes = Buffer.from(payload, "base64");
  // Canonical bits only: re-encoding must reproduce the exact payload.
  if (bytes.toString("base64") !== payload) return null;
  return bytes;
}

function decodeXmlEntities(value) {
  return String(value)
    .replace(/&#(x[0-9a-f]+|\d+);?/gi, (match, code) => {
      const cp =
        code[0] === "x" || code[0] === "X" ? parseInt(code.slice(1), 16) : parseInt(code, 10);
      if (!Number.isFinite(cp) || cp < 0 || cp > 0x10ffff) return match;
      try {
        return String.fromCodePoint(cp);
      } catch {
        return match;
      }
    })
    .replace(/&(amp|lt|gt|quot|apos|nbsp);/gi, (match, name) => {
      const named = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };
      return named[name.toLowerCase()] ?? match;
    });
}

const compactForProtocol = (value) =>
  decodeXmlEntities(value).replace(/[\u0000-\u0020\u007f-\u009f]+/g, "").toLowerCase();

function isAllowedDataImage(value) {
  return /^data:image\/(?:png|jpe?g|webp|gif);base64,/i.test(value.trim());
}

const BLOCKED_SVG_ELEMENTS = new Set([
  "script",
  "iframe",
  "embed",
  "object",
  "applet",
  "base",
  "link",
  "meta",
  "frame",
  "frameset",
  "audio",
  "video",
  "source",
  "track",
  "handler",
  "listener",
  "animate",
  "animatecolor",
  "animatemotion",
  "animatetransform",
  "set",
  "discard",
]);

const REFERENCE_ATTRS = new Set([
  "href",
  "xlink:href",
  "src",
  "srcset",
  "action",
  "formaction",
  "poster",
  "data",
  "codebase",
  "archive",
  "background",
  "cite",
  "longdesc",
  "usemap",
  "manifest",
  "ping",
  "srcdoc",
  "xml:base",
]);

/** Paint/server URL-bearing presentation attributes (fill="url(#g)" etc). */
const URL_ATTRS = new Set([
  "fill",
  "stroke",
  "filter",
  "clip-path",
  "mask",
  "marker-start",
  "marker-mid",
  "marker-end",
  "cursor",
  "offset-path",
  "color-profile",
]);

function paintUrlIssue(rawValue) {
  const value = decodeXmlEntities(rawValue).replace(/\/\*[\s\S]*?\*\//g, "");
  if (value.includes("\\")) return "CSS 反斜线转义不受支持";
  return urlScanIssue(value);
}

/** Local name without an XML namespace prefix: `svg:script` -> `script`. */
const localName = (name) => {
  const lower = String(name).toLowerCase();
  const at = lower.lastIndexOf(":");
  return at === -1 ? lower : lower.slice(at + 1);
};

const AMBIGUOUS_SVG = (detail) => `不明确的结构不受支持：${detail}`;

/**
 * Read the body of a `<style>` element starting right after its start tag.
 *
 * XML comments are not CSS text, so their content is skipped; both comments and
 * CDATA sections can contain a literal `</style>` without closing the element.
 * CDATA content is CSS text and is appended verbatim. Text and CDATA are
 * concatenated without separators, matching the element's text content, so a
 * token split across nodes (`@im<![CDATA[port]]>`) still validates as one piece.
 *
 * Unterminated comments/CDATA, nested or mismatched tags, stray `<`, and a
 * missing closing tag all count as ambiguous structure and are refused.
 *
 * @returns {{ css: string, next: number } | { issue: string }}
 */
function readStyleElementBody(text, start, openName) {
  let i = start;
  let css = "";
  for (;;) {
    if (i >= text.length) return { issue: AMBIGUOUS_SVG("<style> 元素未闭合") };
    if (text.startsWith("<!--", i)) {
      const end = text.indexOf("-->", i + 4);
      if (end === -1) return { issue: AMBIGUOUS_SVG("style 内注释未闭合") };
      i = end + 3;
      continue;
    }
    if (text.startsWith("<![CDATA[", i)) {
      const end = text.indexOf("]]>", i + 9);
      if (end === -1) return { issue: AMBIGUOUS_SVG("style 内 CDATA 未闭合") };
      css += text.slice(i + 9, end);
      i = end + 3;
      continue;
    }
    if (text[i] === "<") {
      const close = /^<\/([A-Za-z][\w:.-]*)\s*>/.exec(text.slice(i, i + 256));
      if (!close) return { issue: AMBIGUOUS_SVG("style 内出现无法识别的标签结构") };
      if (close[1].toLowerCase() !== openName) {
        return { issue: AMBIGUOUS_SVG(`style 内出现不匹配的结束标签 </${close[1]}>`) };
      }
      return { css, next: i + close[0].length };
    }
    const lt = text.indexOf("<", i);
    if (lt === -1) return { issue: AMBIGUOUS_SVG("<style> 元素未闭合") };
    css += text.slice(i, lt);
    i = lt;
  }
}

function urlScanIssue(css) {
  // image()/-webkit-image-set()/image-set() can carry external URL strings without url().
  if (/(?:^|[^a-z0-9_-])(?:-webkit-)?image(?:-set)?\s*\(/i.test(css)) {
    return "不支持的 CSS 图片函数 image()/image-set()";
  }
  const opener = /(?:^|[^A-Za-z0-9_-])url\s*\(/gi;
  for (const open of css.matchAll(opener)) {
    let i = open.index + open[0].length;
    while (i < css.length && /\s/.test(css[i])) i += 1;
    const quote = css[i] === '"' || css[i] === "'" ? css[i] : null;
    if (quote) i += 1;
    let end;
    let next;
    if (quote) {
      end = css.indexOf(quote, i);
      if (end === -1) return "无法识别的 url() 引用";
      let j = end + 1;
      while (j < css.length && /\s/.test(css[j])) j += 1;
      if (css[j] !== ")") return "无法识别的 url() 引用";
      next = j + 1;
    } else {
      end = css.indexOf(")", i);
      if (end === -1) return "无法识别的 url() 引用";
      if (/['"()]/.test(css.slice(i, end))) return "无法识别的 url() 引用";
      next = end + 1;
    }
    const raw = css.slice(i, end).trim();
    if (!raw) return "无法识别的 url() 引用";
    if (!raw.startsWith("#") && !isAllowedDataImage(raw)) {
      return `外部或不允许的 url() 引用 ${raw.slice(0, 60)}`;
    }
    opener.lastIndex = next;
  }
  return null;
}

function cssIssue(rawCss) {
  const css = decodeXmlEntities(rawCss).replace(/\/\*[\s\S]*?\*\//g, "");
  // Without a real CSS parser, backslash escapes (u\\72l, @im\\70ort) would let
  // active/external constructs slip past plain matching: refuse them outright.
  if (css.includes("\\")) return "CSS 反斜线转义不受支持";
  const lower = css.toLowerCase();
  if (lower.includes("@import")) return "CSS @import";
  if (/expression\s*\(/i.test(css)) return "CSS expression()";
  if (lower.includes("javascript:") || lower.includes("vbscript:")) return "CSS 脚本协议";
  if (lower.includes("-moz-binding") || lower.includes("behavior:")) return "CSS behavior 绑定";
  return urlScanIssue(css);
}

/**
 * Quote-aware end of a tag/declaration starting at `from`.
 * Returns the `>` index, -1 when unterminated, or -2 when a bare `<` appears
 * inside the tag (outside or inside a quoted value), which XML forbids.
 */
function findTagEnd(text, from) {
  let j = from;
  let quote = null;
  while (j < text.length) {
    const ch = text[j];
    if (quote) {
      if (ch === quote) quote = null;
      else if (ch === "<") return -2;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === "<") {
      return -2;
    } else if (ch === ">") {
      return j;
    }
    j += 1;
  }
  return -1;
}

/**
 * Find active or external content in an SVG document.
 * Returns a short human-readable reason, or null when nothing matched.
 * foreignObject / xhtml text and ordinary <style> are deliberately allowed;
 * each <style> body is parsed with comment/CDATA awareness and its complete CSS
 * text goes through cssIssue, refusing ambiguous or unterminated structures.
 */
export function findSvgActiveContent(text) {
  let i = 0;
  while (i < text.length) {
    const lt = text.indexOf("<", i);
    if (lt === -1) break;
    i = lt;
    if (text.startsWith("<!--", i)) {
      const end = text.indexOf("-->", i + 4);
      if (end === -1) return AMBIGUOUS_SVG("SVG 注释未闭合");
      i = end + 3;
      continue;
    }
    if (text.startsWith("<![CDATA[", i)) {
      const end = text.indexOf("]]>", i + 9);
      if (end === -1) return AMBIGUOUS_SVG("SVG CDATA 未闭合");
      i = end + 3;
      continue;
    }
    if (text.startsWith("<?", i)) {
      const end = text.indexOf("?>", i + 2);
      if (end === -1) return AMBIGUOUS_SVG("处理指令未闭合");
      const pi = text.slice(i, end + 2);
      if (/^<\?xml-stylesheet/i.test(pi)) return "外部样式表处理指令";
      i = end + 2;
      continue;
    }
    if (text.startsWith("<!", i)) {
      const head = text.slice(i, i + 32);
      if (/^<!doctype\b/i.test(head)) return "DOCTYPE 声明不受支持";
      if (/^<!entity\b/i.test(head)) return "ENTITY 声明不受支持";
      const end = findTagEnd(text, i + 2);
      if (end === -1) return AMBIGUOUS_SVG("声明未闭合");
      if (end === -2) return AMBIGUOUS_SVG("声明内出现裸 `<`");
      i = end + 1;
      continue;
    }

    const j = findTagEnd(text, i + 1);
    if (j === -1) return AMBIGUOUS_SVG("SVG 标签未闭合");
    if (j === -2) return AMBIGUOUS_SVG("SVG 标签内出现裸 `<`");
    const raw = text.slice(i, j + 1);
    i = j + 1;
    const m = /^<\s*(\/?)\s*([a-zA-Z][\w:.-]*)/.exec(raw);
    if (!m) return AMBIGUOUS_SVG("无法识别的标签结构");
    const name = m[2].toLowerCase();
    const local = localName(name);
    if (m[1] === "/") {
      if (local === "style") return AMBIGUOUS_SVG("出现未配对的 </style>");
      continue;
    }
    if (BLOCKED_SVG_ELEMENTS.has(local)) return `主动或不受支持的元素 <${name}>`;

    const attrText = raw.slice(m[0].length);
    const attrRe = /([^\s=\/>"'<]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g;
    for (const attr of attrText.matchAll(attrRe)) {
      const attrName = attr[1].toLowerCase();
      const attrLocal = localName(attrName);
      const rawValue = attr[2] ?? attr[3] ?? attr[4] ?? "";
      if ((attrName.length > 2 && attrName.startsWith("on")) || (attrLocal.length > 2 && attrLocal.startsWith("on"))) {
        return `事件属性 ${attr[1]}`;
      }
      const compact = compactForProtocol(rawValue);
      if (/^(?:javascript|vbscript|data:text\/html):?/i.test(compact)) return "脚本或 HTML 数据协议";
      const value = decodeXmlEntities(rawValue).trim();
      const valueLower = value.toLowerCase();
      if ((REFERENCE_ATTRS.has(attrName) || REFERENCE_ATTRS.has(attrLocal)) && valueLower) {
        if (!valueLower.startsWith("#") && !isAllowedDataImage(valueLower)) {
          return `外部或不允许的引用 ${attr[1]}="${value.slice(0, 60)}"`;
        }
      }
      if (attrName === "style" || attrLocal === "style") {
        const issue = cssIssue(rawValue);
        if (issue) return issue;
      } else if (URL_ATTRS.has(attrLocal)) {
        const issue = paintUrlIssue(decodeXmlEntities(rawValue));
        if (issue) return issue;
      }
    }

    if (local === "style" && !/\/\s*>$/.test(raw)) {
      const body = readStyleElementBody(text, i, name);
      if (body.issue) return body.issue;
      const issue = cssIssue(body.css);
      if (issue) return issue;
      i = body.next;
    }
  }
  return null;
}

function skipDoctype(text) {
  let depth = 0;
  let quote = null;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (quote) {
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; continue; }
    if (text.startsWith('<!--', i)) {
      const end = text.indexOf('-->', i + 4);
      if (end < 0) return -1;
      i = end + 2;
      continue;
    }
    if (ch === "[") depth += 1;
    else if (ch === "]") depth = Math.max(0, depth - 1);
    else if (ch === ">" && depth === 0) return i + 1;
  }
  return -1;
}

/** True when the document's first element is `<svg>` (after BOM/XML prolog/comments/doctype). */
export function hasSvgRoot(text) {
  let rest = text;
  if (rest.charCodeAt(0) === 0xfeff) rest = rest.slice(1);
  for (;;) {
    rest = rest.replace(/^\s+/, "");
    if (rest.startsWith("<?")) {
      const end = rest.indexOf("?>");
      if (end === -1) return false;
      rest = rest.slice(end + 2);
      continue;
    }
    if (rest.startsWith("<!--")) {
      const end = rest.indexOf("-->");
      if (end === -1) return false;
      rest = rest.slice(end + 3);
      continue;
    }
    if (/^<!doctype\s+svg(?=\s|>|\[)/i.test(rest)) {
      const end = skipDoctype(rest);
      if (end === -1) return false;
      rest = rest.slice(end);
      continue;
    }
    break;
  }
  return /^<svg(?=\s|>|\/>)/i.test(rest) && findTagEnd(rest, 4) >= 0;
}

function inspectSvg(bytes) {
  let text;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return fail("invalid-resource", "SVG 不是有效的 UTF-8 文本");
  }
  if (!hasSvgRoot(text)) return fail("invalid-resource", "图片签名与 SVG 不符");
  const issue = findSvgActiveContent(text);
  if (issue) return fail("unsafe-svg", `SVG 包含不支持的活动或外部内容：${issue}`);
  return { ok: true };
}

function checkSignature(mime, bytes) {
  if (mime === "image/png") {
    if (bytes.length < 8 || !bytes.subarray(0, 8).equals(PNG_SIGNATURE)) {
      return fail("invalid-resource", "图片签名与 image/png 不符");
    }
    return { ok: true };
  }
  if (mime === "image/jpeg") {
    if (bytes.length < 3 || bytes[0] !== 0xff || bytes[1] !== 0xd8 || bytes[2] !== 0xff) {
      return fail("invalid-resource", "图片签名与 image/jpeg 不符");
    }
    return { ok: true };
  }
  if (mime === "image/webp") {
    if (
      bytes.length < 12 ||
      bytes.toString("latin1", 0, 4) !== "RIFF" ||
      bytes.toString("latin1", 8, 12) !== "WEBP"
    ) {
      return fail("invalid-resource", "图片签名与 image/webp 不符");
    }
    return { ok: true };
  }
  if (mime === "image/svg+xml") return inspectSvg(bytes);
  return fail("unsupported-resource-type", `不支持的图片类型：${mime}`);
}

/**
 * Decode a resource dataURL into canonical base64 form with security checks.
 * Returns `{ ok: true, mimeType, dataURL, size }` or `{ ok:false, reason, error }`.
 */
function normalizeResourceData(mime, dataURL, id) {
  if (typeof dataURL !== "string") return fail("invalid-resource", `图片资源 ${id} 缺少 dataURL 字符串`);
  if (dataURL.length > MAX_DATA_URL_CHARS) {
    return fail("resource-too-large", `图片资源 ${id} 超过 4 MiB 上限`);
  }
  const parsed = parseDataUrl(dataURL);
  if (!parsed) return fail("invalid-resource", `图片资源 ${id} 的 dataURL 无效`);
  if (parsed.mime !== mime) {
    return fail("invalid-resource", `图片资源 ${id} 的 dataURL 类型 ${parsed.mime} 与 mimeType ${mime} 不一致`);
  }
  const isBase64 = parsed.params.includes("base64");
  const extras = parsed.params.filter((p) => p !== "base64");
  const allowedExtras = mime === "image/svg+xml" ? new Set(["utf8", "charset=utf-8", "charset=utf8"]) : new Set();
  if (extras.some((p) => !allowedExtras.has(p))) {
    return fail("invalid-resource", `图片资源 ${id} 的 dataURL 参数不受支持`);
  }

  let bytes;
  if (isBase64) {
    if (parsed.payload.length > MAX_BASE64_CHARS) {
      return fail("resource-too-large", `图片资源 ${id} 超过 4 MiB 上限`);
    }
    bytes = decodeStrictBase64(parsed.payload);
    if (!bytes) return fail("invalid-resource", `图片资源 ${id} 的 dataURL 不是严格合法的 base64`);
  } else if (mime === "image/svg+xml") {
    let text;
    try {
      text = decodeURIComponent(parsed.payload);
    } catch {
      return fail("invalid-resource", `图片资源 ${id} 的 SVG dataURL 百分号编码无效`);
    }
    bytes = Buffer.from(text, "utf8");
  } else {
    return fail("invalid-resource", `图片资源 ${id}（${mime}）必须使用 base64 dataURL`);
  }

  if (bytes.length === 0) return fail("invalid-resource", `图片资源 ${id} 内容为空`);
  if (bytes.length > MERMAID_RESOURCE_LIMITS.maxBytesPerFile) {
    return fail("resource-too-large", `图片资源 ${id} 超过 4 MiB 上限`);
  }
  const signature = checkSignature(mime, bytes);
  if (!signature.ok) return signature;
  return {
    ok: true,
    mimeType: mime,
    dataURL: `data:${mime};base64,${bytes.toString("base64")}`,
    size: bytes.length,
  };
}

/** Lenient canonical form used only to compare a stored resource with a new one. */
function canonicalExisting(mime, dataURL) {
  const parsed = parseDataUrl(dataURL);
  if (!parsed || parsed.mime !== mime) return null;
  const isBase64 = parsed.params.includes("base64");
  let bytes;
  if (isBase64) {
    bytes = decodeStrictBase64(parsed.payload);
  } else if (mime === "image/svg+xml") {
    try {
      bytes = Buffer.from(decodeURIComponent(parsed.payload), "utf8");
    } catch {
      bytes = null;
    }
  }
  if (!bytes) return null;
  return `data:${mime};base64,${bytes.toString("base64")}`;
}

function sameResourceContent(existing, mime, canonicalNew) {
  if (!existing || typeof existing !== "object" || Array.isArray(existing)) return false;
  const existingMime =
    typeof existing.mimeType === "string" ? existing.mimeType.trim().toLowerCase() : "";
  if (existingMime !== mime) return false;
  if (existing.dataURL === canonicalNew) return true;
  const canonicalOld = canonicalExisting(existingMime, existing.dataURL);
  return canonicalOld !== null && canonicalOld === canonicalNew;
}

/**
 * Validate a page-reported resource map.
 *
 * Strategy for unreferenced entries: when `referencedIds` is given (the backend
 * always passes the fileIds its new image elements really reference), only those
 * keys are read, validated, counted against the limits and stored; everything
 * else the page sent is silently dropped as unused data. This also means a huge
 * or junk unreferenced entry can neither consume the resource budget nor reach
 * the board. Returned records are reconstructed from a whitelist (id, mimeType,
 * dataURL, created, lastRetrieved), so extra page metadata is dropped rather
 * than stored.
 *
 * @param {unknown} rawFiles
 * @param {{ existingFiles?: Record<string, any>, referencedIds?: Iterable<string>|Set<string> }} [options]
 * @returns {{ok:true, files: Record<string, any>, count: number, totalBytes: number}
 *   | {ok:false, reason:string, error:string}}
 */
export function validateMermaidResources(rawFiles, options = {}) {
  const existingFiles = isPlainOwnMap(options?.existingFiles) ? options.existingFiles : {};
  if (!isPlainOwnMap(rawFiles)) {
    return fail("invalid-resources", "图片资源 files 必须是普通对象映射");
  }
  const referenced = options?.referencedIds === undefined || options?.referencedIds === null
    ? null
    : new Set(options.referencedIds);
  const ids = Object.keys(rawFiles).filter((id) => referenced === null || referenced.has(id));
  if (ids.length > MERMAID_RESOURCE_LIMITS.maxFiles) {
    return fail("too-many-resources", `图片资源太多（${ids.length}，上限 ${MERMAID_RESOURCE_LIMITS.maxFiles}）`);
  }
  const files = {};
  let totalBytes = 0;
  for (const id of ids) {
    if (!RESOURCE_ID.test(id)) return fail("invalid-resources", `图片资源 id 不合法：${JSON.stringify(id)}`);
    const file = rawFiles[id];
    if (!isPlainOwnMap(file)) return fail("invalid-resource", `图片资源 ${id} 必须是普通对象`);
    if (file.id !== id) return fail("invalid-resource", `图片资源 ${id} 的 id 字段与键不一致`);
    const mime = typeof file.mimeType === "string" ? file.mimeType.trim().toLowerCase() : "";
    if (!ALLOWED_MIME.has(mime)) {
      return fail("unsupported-resource-type", `不支持的图片类型：${JSON.stringify(file.mimeType)}`);
    }
    const normalized = normalizeResourceData(mime, file.dataURL, id);
    if (!normalized.ok) return normalized;
    totalBytes += normalized.size;
    if (totalBytes > MERMAID_RESOURCE_LIMITS.maxTotalBytes) {
      return fail("total-too-large", `图片资源合计超过 16 MiB 上限`);
    }
    if (Object.hasOwn(existingFiles, id) && !sameResourceContent(existingFiles[id], mime, normalized.dataURL)) {
      return fail("resource-conflict", `图片资源 ${id} 与画板已有资源内容不同，拒绝覆盖`);
    }
    const copy = {};
    setOwn(copy, "id", id);
    setOwn(copy, "mimeType", mime);
    setOwn(copy, "dataURL", normalized.dataURL);
    for (const key of KEPT_RESOURCE_META) {
      if (!Object.hasOwn(file, key) || file[key] === undefined) continue;
      if (typeof file[key] !== "number" || !Number.isFinite(file[key])) {
        return fail("invalid-resource", `图片资源 ${id} 的 ${key} 不是有效数字`);
      }
      setOwn(copy, key, file[key]);
    }
    setOwn(files, id, copy);
  }
  return { ok: true, files, count: ids.length, totalBytes };
}

/**
 * Explicit merge for the final commit. Append keeps every stored resource; replace
 * starts from the new ones only. Callers commit with COMPLETE_RESOURCES so the
 * stored file map is filtered down to what the final elements reference.
 */
export function mergeMermaidResources({ mode = "append", existingFiles = {}, incomingFiles = {} } = {}) {
  const merged = {};
  if (mode !== "replace" && isPlainOwnMap(existingFiles)) {
    for (const id of Object.keys(existingFiles)) setOwn(merged, id, existingFiles[id]);
  }
  if (isPlainOwnMap(incomingFiles)) {
    for (const id of Object.keys(incomingFiles)) setOwn(merged, id, incomingFiles[id]);
  }
  return merged;
}
