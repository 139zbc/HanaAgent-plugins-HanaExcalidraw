/**
 * App-storage keys that the app process and the page have to agree on.
 *
 * They live here rather than in either side's own file because they cross the
 * boundary: one side writes, the other reads. A key spelled in two places is a
 * key that eventually gets spelled two ways, and a key that does not match is
 * not an error — it is a listener that never fires, which is the exact shape
 * every bug in this family has taken (开发记录 R21, R57).
 *
 * Keys live under `ui:` on purpose. The `board:` family used to be scene
 * records in storage and is now only a migration source, and one panel bug ago a
 * key named `board:active` was picked up by every listener matching `board:`,
 * which made "switch board" look like a scene change and ran the revision
 * counter from 107 to 127 in a few minutes. The prefix families must not meet.
 */

/** Which board the canvas is showing. Written by whoever last chose one. */
export const ACTIVE_BOARD_KEY = "ui:activeBoard";

/**
 * 旧版（≤ 1.4.6）最近分享画板记录键：历史遗留，仅保留常量导出作兼容说明。
 * 1.4.7 起后端不再写它，当前 bundle 也没有任何页面读它（每张预览卡的 route
 * 自带 `board=<id>` 与本卡的 `pc`）；新代码不要依赖、也不要重新写入这个键。
 */
export const SHARED_BOARD_KEY = "ui:sharedBoard";

/**
 * 调试开关（1.4.3 · WB-109）。
 *
 * 探针（`ui:shareProbe`、`ui:previewProbe`、`ui:chromeProbe`）写的是存储里的证据，
 * 不该在白板上留下。键不存在、或值不严格等于 `true` 时一律不写：字符串 `"true"`、
 * `1`、`{ on: true }` 都不算开启。
 */
export const DEBUG_KEY = "ui:debug";

/**
 * 解包一次存储读结果。宿主的读接口有两种形状：卡片的 `{ key, value }` 信封和
 * 后端的裸值，两种都要认；信封套信封也顺手拆开（与 src/storageValue.js 同口径）。
 */
function unwrapDebugValue(raw) {
  let value = raw;
  for (let i = 0; i < 2; i += 1) {
    if (value !== null && typeof value === "object" && !Array.isArray(value) && "value" in value) {
      value = value.value;
    }
  }
  return value;
}

/**
 * 一次读到的原始值是不是「开启」。同步判定，只认严格 `true`。
 *
 * @param {unknown} raw `storage.global.get(DEBUG_KEY)` 的返回值（信封或裸值）。
 * @returns {boolean}
 */
export function isDebugValue(raw) {
  return unwrapDebugValue(raw) === true;
}

/** 每个 storage 对象读一次的结果；探针频率低，不必每次都问存储。 */
const debugFlagCache = new WeakMap();

/**
 * `ui:debug` 是否开启。这是后端与页面共用的那一份判定。
 *
 * `storage` 传 `sdk.storage.global` / `hana.storage.global`（任何带 `get(key)` 的对象）。
 * 读一次并缓存；读不到、没有 `get`、或读抛错都当作关闭（读抛错不缓存，下次重试）。
 *
 * @param {{ get?: (key: string) => Promise<unknown> } | null | undefined} storage
 * @returns {Promise<boolean>}
 */
export async function isDebugEnabled(storage) {
  if (!storage || typeof storage !== "object" || typeof storage.get !== "function") return false;
  if (debugFlagCache.has(storage)) return debugFlagCache.get(storage);
  try {
    const on = isDebugValue(await storage.get(DEBUG_KEY));
    debugFlagCache.set(storage, on);
    return on;
  } catch {
    return false;
  }
}
