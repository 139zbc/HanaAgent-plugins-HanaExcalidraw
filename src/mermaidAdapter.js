/**
 * 1.4.14 应用自有的 Mermaid 浏览器解析适配器。
 *
 * 不改第三方库、不劫持 console、不 monkeypatch。复用锁定版本
 * @excalidraw/mermaid-to-excalidraw 2.2.2 已打包的内部 parser 与
 * graphToExcalidraw，只重排浏览器侧的三件编排：
 *
 * 1. **固定宽度离屏容器**：原库用无宽度的离屏 div 调 `mermaid.render`，gantt 等图按
 *    容器默认 300px 排版，viewBox 自己就变成 300×172，后处理缩不回来。这里固定
 *    1200px 宽容器渲染，再按 viewBox 保存，输出不随页面/iframe 宽度变化。
 * 2. **renderId 前缀对齐**：mermaid 11.17.2 的 render 会给所有 DOM id 加
 *    `<renderId>-` / `<renderId>_` 前缀，而原库先 `getDiagramFromText` 拿到的是
 *    未加前缀的 db。原库直接拿 db 去 SVG 里查 id，于是 subgraph/class/ER/state
 *    全部找不到而误回退成图片。这里 render 后只剥掉**本次** renderId 的精确前缀，
 *    同步 url(#)/href/data-id/style 里的引用（根 svg 的 id 原样保留，CSS 仍生效），
 *    再让原库 parser 跑先前拿到的 diagram db。
 * 3. **诚实回退与尺寸修正**：原生 parser 仍失败时 catch，console.error 原样打印并
 *    在结果上带 `diagnostic`，再回退成 SVG 图片；图片尺寸优先用 viewBox 真实宽高，
 *    同步改写 dataURL 根 width/height 与 image 元素尺寸，最大边超过 8192 按比例
 *    收敛。保留 `files`，不丢 fileId 绑定。
 *
 * 纯尺寸函数由 Node 单测直接测；浏览器内真实图型由
 * tests/mermaid-runtime-1414 的矩阵验证。
 */

export const MAX_IMAGE_EDGE = 8192;
/** 离屏渲染容器固定宽度：gantt 等按容器宽度排版的图不再被默认 300px 压缩。 */
export const RENDER_CONTAINER_WIDTH = 1200;

let renderQueue = Promise.resolve();
function runSequentially(task) {
  const run = renderQueue.then(task, task);
  renderQueue = run.catch(() => {});
  return run;
}

let internalsPromise = null;
function loadInternals() {
  if (!internalsPromise) {
    internalsPromise = Promise.all([
      import("mermaid"),
      import("@excalidraw/mermaid-to-excalidraw/dist/constants.js"),
      import("@excalidraw/mermaid-to-excalidraw/dist/utils.js"),
      import("@excalidraw/mermaid-to-excalidraw/dist/parser/flowchart.js"),
      import("@excalidraw/mermaid-to-excalidraw/dist/parser/sequence.js"),
      import("@excalidraw/mermaid-to-excalidraw/dist/parser/class.js"),
      import("@excalidraw/mermaid-to-excalidraw/dist/parser/er.js"),
      import("@excalidraw/mermaid-to-excalidraw/dist/parser/state.js"),
      import("@excalidraw/mermaid-to-excalidraw/dist/graphToExcalidraw.js"),
    ]).then(
      ([
        mermaidMod,
        constants,
        utils,
        flowchart,
        sequence,
        classParser,
        er,
        state,
        graph,
      ]) => ({
        mermaid: mermaidMod.default ?? mermaidMod,
        MERMAID_CONFIG: constants.MERMAID_CONFIG,
        DEFAULT_FONT_SIZE: constants.DEFAULT_FONT_SIZE,
        encodeEntities: utils.encodeEntities,
        parseMermaidFlowChartDiagram: flowchart.parseMermaidFlowChartDiagram,
        parseMermaidSequenceDiagram: sequence.parseMermaidSequenceDiagram,
        parseMermaidClassDiagram: classParser.parseMermaidClassDiagram,
        parseMermaidERDiagram: er.parseMermaidERDiagram,
        parseMermaidStateDiagram: state.parseMermaidStateDiagram,
        graphToExcalidraw: graph.graphToExcalidraw,
      }),
    );
  }
  return internalsPromise;
}

let lastConfigHash = null;
let renderCounter = 0;

function toPositiveNumber(value) {
  const n = typeof value === "number" ? value : Number.parseFloat(String(value ?? "").trim());
  return Number.isFinite(n) && n > 0 ? n : null;
}

function parseViewBox(value) {
  if (typeof value !== "string") return null;
  const parts = value.trim().split(/[\s,]+/).map(Number);
  if (parts.length !== 4 || !parts.every(Number.isFinite)) return null;
  const [, , width, height] = parts;
  if (!(width > 0) || !(height > 0)) return null;
  return { width, height };
}

function attrValue(tag, name) {
  if (!tag) return null;
  const m = new RegExp(`(?:^|\\s)${name}\\s*=\\s*("([^"]*)"|'([^']*)')`, "i").exec(tag);
  return m ? (m[2] ?? m[3] ?? "") : null;
}

/** 只接受纯数字（可带 px），百分比/auto/em 之类不是真实逻辑尺寸。 */
function numericAttr(value) {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.endsWith("%") || /[a-z]/i.test(trimmed.replace(/px$/i, ""))) return null;
  return toPositiveNumber(trimmed.replace(/px$/i, ""));
}

function setSvgRootAttr(tag, name, value) {
  const re = new RegExp(`(\\s${name}\\s*=\\s*)(?:"[^"]*"|'[^']*')`, "i");
  if (re.test(tag)) return tag.replace(re, (_match, prefix) => `${prefix}"${String(value)}"`);
  return tag.replace(/<svg\b/i, `<svg ${name}="${String(value)}"`);
}

/** 读取 SVG 文本里的逻辑尺寸：viewBox 优先，其次根 width/height 的纯数值。 */
export function readSvgLogicalSize(svgText) {
  if (typeof svgText !== "string") return null;
  const open = /<svg\b[^>]*>/i.exec(svgText);
  if (!open) return null;
  const tag = open[0];
  const viewBox = parseViewBox(attrValue(tag, "viewBox"));
  if (viewBox) return { ...viewBox, source: "viewBox" };
  const width = numericAttr(attrValue(tag, "width"));
  const height = numericAttr(attrValue(tag, "height"));
  if (width && height) return { width, height, source: "root-size" };
  return null;
}

/** 改写 SVG 根节点的 width/height 属性（其它属性与内容原样保留）。 */
export function rewriteSvgRootSize(svgText, width, height) {
  if (typeof svgText !== "string") return svgText;
  const open = /<svg\b[^>]*>/i.exec(svgText);
  if (!open) return svgText;
  let tag = setSvgRootAttr(open[0], "width", width);
  tag = setSvgRootAttr(tag, "height", height);
  return svgText.slice(0, open.index) + tag + svgText.slice(open.index + open[0].length);
}

/** 最大边按比例收敛到 maxEdge，小图保持原尺寸。 */
export function capImageEdge(width, height, maxEdge = MAX_IMAGE_EDGE) {
  if (!(width > 0) || !(height > 0)) return { width, height };
  const max = Math.max(width, height);
  if (max <= maxEdge) return { width, height };
  if (width >= height) {
    return { width: maxEdge, height: (height * maxEdge) / width };
  }
  return { width: (width * maxEdge) / height, height: maxEdge };
}

function encodeBase64SvgDataUrl(text) {
  const bytes = new TextEncoder().encode(text);
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return `data:image/svg+xml;base64,${btoa(binary)}`;
}

/** 解码 dataURL 里的 SVG 文本；非 SVG 或不合法返回 null（原样保留，不猜测）。 */
export function decodeSvgDataUrl(dataUrl) {
  if (typeof dataUrl !== "string") return null;
  const match = /^data:(image\/svg\+xml)((?:;[^,]*)?),(.*)$/is.exec(dataUrl);
  if (!match) return null;
  const isBase64 = /;base64/i.test(match[2] ?? "");
  const payload = match[3] ?? "";
  try {
    if (isBase64) {
      const binary = atob(payload);
      const bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
      return {
        text: new TextDecoder("utf-8").decode(bytes),
        encode: (text) => encodeBase64SvgDataUrl(text),
      };
    }
    return {
      text: decodeURIComponent(payload),
      encode: (text) => `data:image/svg+xml;charset=utf-8,${encodeURIComponent(text)}`,
    };
  } catch {
    return null;
  }
}

function existingElementSize(element) {
  const width = toPositiveNumber(element?.width);
  const height = toPositiveNumber(element?.height);
  return width && height ? { width, height } : null;
}

/**
 * 修正 parse 结果里的 SVG 图片回退尺寸，保留 `files` 与其它返回字段。
 * 幂等：已经写成 viewBox 尺寸的 dataURL 再跑一次结果不变。
 */
export function fixFallbackImageSizes(result, options = {}) {
  if (!result || typeof result !== "object" || !Array.isArray(result.elements)) return result;
  const files = result.files;
  if (!files || typeof files !== "object") return result;
  const maxEdge = toPositiveNumber(options.maxEdge) ?? MAX_IMAGE_EDGE;

  let changed = false;
  const nextFiles = { ...files };
  const nextElements = result.elements.map((element) => {
    if (!element || element.type !== "image" || typeof element.fileId !== "string") return element;
    const file = files[element.fileId];
    if (!file || typeof file !== "object") return element;
    const decoded = decodeSvgDataUrl(file.dataURL);
    if (!decoded) return element;

    const logical = readSvgLogicalSize(decoded.text) ?? existingElementSize(element);
    if (!logical) return element;

    const capped = capImageEdge(logical.width, logical.height, maxEdge);
    const exists = toPositiveNumber(element.width);
    const existsHeight = toPositiveNumber(element.height);
    const sizeAlready =
      exists !== null &&
      existsHeight !== null &&
      Math.abs(exists - capped.width) < 1e-6 &&
      Math.abs(existsHeight - capped.height) < 1e-6;
    const root = /<svg\b[^>]*>/i.exec(decoded.text)?.[0] ?? "";
    const rootWidth = toPositiveNumber(attrValue(root, "width"));
    const rootHeight = toPositiveNumber(attrValue(root, "height"));
    const rootAlready =
      rootWidth !== null &&
      rootHeight !== null &&
      Math.abs(rootWidth - capped.width) < 1e-6 &&
      Math.abs(rootHeight - capped.height) < 1e-6;

    if (sizeAlready && rootAlready) return element;

    const rewritten = rewriteSvgRootSize(decoded.text, capped.width, capped.height);
    nextFiles[element.fileId] = { ...file, dataURL: decoded.encode(rewritten) };
    changed = true;
    return { ...element, width: capped.width, height: capped.height };
  });

  if (!changed) return result;
  return { ...result, elements: nextElements, files: nextFiles };
}

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * 在离屏 DOM 里剥掉本次 renderId 给 SVG 子元素加的前缀（`<renderId>-` / `<renderId>_`），
 * 同步 id 引用（url(#…)、href、data-id、aria-*、style 属性与 `<style>` 规则）。
 * 只按实际 id 映射改属性与样式，不改 textContent 里的用户标签文本；
 * 根 `<svg id="<renderId>">` 后面不是 -/_，不受影响，CSS 的 `#renderId` 规则仍生效。
 */
export function stripRenderIdPrefix(root, renderId) {
  if (!root || typeof root.querySelectorAll !== "function" || !renderId) return root;
  const prefixRe = new RegExp(`^${escapeRegExp(renderId)}[-_]`);
  const map = new Map();
  const allElements = [root, ...root.querySelectorAll("[id]")];
  for (const element of allElements) {
    const id = element.getAttribute?.("id");
    if (typeof id === "string" && prefixRe.test(id)) {
      map.set(id, id.slice(renderId.length + 1));
    }
  }
  if (!map.size) return root;

  for (const element of allElements) {
    const id = element.getAttribute?.("id");
    if (map.has(id)) element.setAttribute("id", map.get(id));
  }

  const oldIds = [...map.keys()].sort((a, b) => b.length - a.length);
  const replaceRefs = (value) => {
    if (typeof value !== "string" || !value) return value;
    let next = value;
    for (const oldId of oldIds) {
      const pattern = new RegExp(`${escapeRegExp(oldId)}(?![\\w-])`, "g");
      next = next.replace(pattern, map.get(oldId));
    }
    return next;
  };

  for (const element of [root, ...root.querySelectorAll("*")]) {
    for (const attr of Array.from(element.attributes ?? [])) {
      if (attr.name.toLowerCase() === "id") continue;
      const next = replaceRefs(attr.value);
      if (next !== attr.value) element.setAttribute(attr.name, next);
    }
  }
  for (const styleEl of root.querySelectorAll("style")) {
    const text = styleEl.textContent;
    const next = replaceRefs(text);
    if (next !== text) styleEl.textContent = next;
  }
  return root;
}

function convertSvgToGraphImage(svgContainer) {
  const svgEl = svgContainer.querySelector("svg");
  if (!svgEl) throw new Error("SVG element not found");
  const markup = svgEl.outerHTML;
  let logical = readSvgLogicalSize(markup);
  if (!logical) {
    // 只有 viewBox 与根数值尺寸都缺失时，才退到实际测量，并要求尺寸确实有效。
    const rect = svgEl.getBoundingClientRect();
    if (rect.width > 0 && rect.height > 0) {
      logical = { width: rect.width, height: rect.height, source: "measured" };
    }
  }
  if (!logical) {
    throw new Error("Mermaid SVG 缺少可用的 viewBox/宽高，无法安全生成图片回退");
  }
  const capped = capImageEdge(logical.width, logical.height, MAX_IMAGE_EDGE);
  svgEl.setAttribute("width", String(capped.width));
  svgEl.setAttribute("height", String(capped.height));
  const dataURL = encodeBase64SvgDataUrl(svgEl.outerHTML);
  return {
    type: "graphImage",
    mimeType: "image/svg+xml",
    dataURL,
    width: capped.width,
    height: capped.height,
  };
}

async function parseWithLibraryInternals(definition, config = {}) {
  const {
    mermaid,
    MERMAID_CONFIG,
    DEFAULT_FONT_SIZE,
    encodeEntities,
    parseMermaidFlowChartDiagram,
    parseMermaidSequenceDiagram,
    parseMermaidClassDiagram,
    parseMermaidERDiagram,
    parseMermaidStateDiagram,
    graphToExcalidraw,
  } = await loadInternals();

  return runSequentially(async () => {
    const mermaidConfig = config || {};
    const fontSize = Number.parseInt(mermaidConfig.themeVariables?.fontSize ?? "") || DEFAULT_FONT_SIZE;
    const resolvedFontSize = mermaidConfig.themeVariables?.fontSize ?? MERMAID_CONFIG.themeVariables.fontSize;
    const mergedConfig = {
      ...MERMAID_CONFIG,
      ...mermaidConfig,
      fontSize: resolvedFontSize,
      themeVariables: {
        ...MERMAID_CONFIG.themeVariables,
        ...mermaidConfig.themeVariables,
        fontSize: resolvedFontSize,
      },
    };
    const configHash = JSON.stringify(mergedConfig);
    if (configHash !== lastConfigHash) {
      mermaid.initialize(mergedConfig);
      lastConfigHash = configHash;
    }

    const diagram = await mermaid.mermaidAPI.getDiagramFromText(encodeEntities(definition));
    const renderId = `excalidraw-mermaid-${renderCounter++}`;
    const svgContainer = document.createElement("div");
    svgContainer.setAttribute(
      "style",
      `opacity: 0; position: fixed; z-index: -1; left: -99999px; top: -99999px; width: ${RENDER_CONTAINER_WIDTH}px;`,
    );
    const containerId = `${renderId}-container`;
    svgContainer.id = containerId;
    document.getElementById(containerId)?.remove();
    document.body.appendChild(svgContainer);

    let parsedData;
    let diagnostic = null;
    let forceImage = false;
    try {
      const { svg } = await mermaid.render(renderId, definition, svgContainer);
      svgContainer.innerHTML = svg;
      stripRenderIdPrefix(svgContainer, renderId);
      try {
        switch (diagram.type) {
          case "flowchart-v2":
          case "graph":
            parsedData = parseMermaidFlowChartDiagram(diagram.db, svgContainer);
            break;
          case "sequence":
            parsedData = parseMermaidSequenceDiagram(diagram, svgContainer);
            break;
          case "class":
          case "classDiagram":
            parsedData = parseMermaidClassDiagram(diagram, svgContainer);
            break;
          case "er":
            parsedData = parseMermaidERDiagram(diagram.db, svgContainer);
            break;
          case "state":
          case "stateDiagram":
            parsedData = parseMermaidStateDiagram(diagram.db, svgContainer);
            break;
          default:
            forceImage = true;
            parsedData = null;
            break;
        }
      } catch (error) {
        // 诚实回退：不吞错，完整打印并附在结果 diagnostic 上；图片仍按 viewBox 保真。
        console.error("Error processing Mermaid diagram:", error);
        diagnostic = {
          kind: "native-parse-error",
          diagramType: diagram.type ?? null,
          name: error?.name ?? "Error",
          message: String(error?.message ?? error),
          stack: error?.stack ? String(error.stack) : null,
        };
        forceImage = true;
      }
      if (forceImage) parsedData = convertSvgToGraphImage(svgContainer);
    } finally {
      svgContainer.remove();
    }

    const result = graphToExcalidraw(parsedData, { fontSize });
    const fixed = fixFallbackImageSizes(result);
    if (diagnostic) return { ...fixed, diagnostic };
    return fixed;
  });
}

/**
 * 与 `parseMermaidToExcalidraw` 同签名的应用入口。
 * 返回 `{ elements, files }`（原生图型没有 files；图片回退保留 files 与 fileId 绑定）；
 * 原生 parser 失败并回退时额外带 `diagnostic`。
 */
export async function parseMermaidToExcalidraw(definition, config) {
  return parseWithLibraryInternals(definition, config);
}
