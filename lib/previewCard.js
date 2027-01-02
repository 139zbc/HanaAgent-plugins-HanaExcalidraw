import { isSafeBoardId } from "./boardStore.js";
import { putPreviewBinding } from "./previewBindings.js";

/**
 * 预览卡的共用实现：路由、自身的 `pc` 标识与初始绑定（1.4.6 / 1.4.7 / 1.5.1）。
 *
 * `lib/tools.js`（board_share、board_render、board_draw_mermaid）与
 * `lib/previewChange.js`（board_patch 的 showPreview）共用这一份。每张卡带自己的
 * `pc`（32 位小写 hex），后端用同一个 `pc` 索引两类记录：这张卡显示哪张画板的绑定
 * （lib/previewBindings.js），以及（改动卡）这次改动要定位的目标（lib/previewFocus.js）。
 *
 * 卡只是视图，不授予任何权限；路由里的任何值都只是提示，不是凭据——任务配对仍走
 * `board_task_status` / `/tasks/claim` 的 `binding`。
 */

/**
 * 预览卡打开的路由：只有 pathname 与通过校验的画板 id，不带 taskId、租约或画板内容。
 * `details.card.route` 可以带查询串（宿主把 route 拼成 `/api/apps/<id>/ui<route>`）。
 * 纯函数契约保持原样（1.4.6）：只拼 `board`，每张卡的 `pc` 由调用方追加。
 */
export function previewCardRoute(boardId) {
  return isSafeBoardId(boardId) ? `/preview.html?board=${encodeURIComponent(boardId)}` : "/preview.html";
}

/**
 * 一张预览卡自己的 32 位小写 hex 标识（`pc`），只当持久绑定键，不是授权凭据。
 *
 * 优先用宿主全局 `crypto.randomUUID()`（与 boardFiles.js 同一取法，不新增 node import），
 * 去掉连字符即 32 位小写 hex；宿主没有 randomUUID 时退回 `getRandomValues` 取 16 字节。
 */
export function previewCardToken() {
  const c = globalThis.crypto;
  if (c && typeof c.randomUUID === "function") return c.randomUUID().replaceAll("-", "");
  const bytes = new Uint8Array(16);
  if (c && typeof c.getRandomValues === "function") c.getRandomValues(bytes);
  else for (let i = 0; i < bytes.length; i += 1) bytes[i] = Math.floor(Math.random() * 256);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * 一张卡的描述：插件 id、iframe、路由与标题。
 *
 * 有效画板：`/preview.html?board=<id>&pc=<hex>`；没有或不合法画板：`/preview.html?pc=<hex>`。
 * `pluginId` 必须等于本 App 的 id：宿主会丢弃 pluginId 与工具归属不符的卡
 * （`dropping plugin card: claimed pluginId ... !== tool owner`）。
 */
export function previewCardDescriptor(boardId, pc) {
  const route = isSafeBoardId(boardId) ? `${previewCardRoute(boardId)}&pc=${pc}` : `/preview.html?pc=${pc}`;
  return { pluginId: "hana-excalidraw", type: "iframe", route, title: "白板预览" };
}

/**
 * 写入一张卡的初始 auto 绑定（baseRev 0 → rev 1 auto，或同值幂等为已有记录）。
 *
 * `conflict`（HTTP 409）表示这个 `pc` 在后端已经指向别的记录：手动绑定，或另一版本号的
 * 记录。那张卡会打开不属于它的画板，所以调用方必须丢掉这张卡，不能把它交出去。
 * 其它失败都只是绑定降级：卡片仍可打开，调用方保留卡片并把 `status` / `error` 如实报出。
 *
 * @returns {Promise<{ ok: boolean, conflict: boolean, status: number | null, error: string | null }>}
 */
export async function bindPreviewCard(sdk, pc, boardId) {
  try {
    const result = await putPreviewBinding(sdk, "pc", pc, { baseRev: 0, boardId, source: "auto" });
    if (result.status === 200) return { ok: true, conflict: false, status: 200, error: null };
    if (result.status === 409) return { ok: false, conflict: true, status: 409, error: null };
    return { ok: false, conflict: false, status: result.status, error: result.body?.error ?? null };
  } catch (err) {
    console.warn("[excalidraw] initial preview binding failed:", err?.message || err);
    return { ok: false, conflict: false, status: null, error: null };
  }
}

/**
 * 生成一张预览卡（board_share、board_render、board_draw_mermaid 用）并写初始绑定。
 *
 * 返回 `{ card, warning, pc }`：`warning` 为 null 表示绑定已保存或没有画板可绑。
 * 绑定 409 时 `card` 与 `pc` 都是 null——这一张不能交出去；其它失败只是降级，
 * 卡片仍按原路由返回并带告警，已建的任务不受影响。
 */
export async function previewCard(sdk, boardId) {
  const pc = previewCardToken();
  const card = previewCardDescriptor(boardId, pc);
  if (!isSafeBoardId(boardId)) return { card, warning: null, pc };
  const bound = await bindPreviewCard(sdk, pc, boardId);
  if (bound.conflict) return { card: null, warning: "这张卡在后端已有绑定记录，未覆盖", pc: null };
  const warning = bound.ok
    ? null
    : bound.status === null
      ? "后端预览绑定暂不可用"
      : bound.error || "后端未接受初始绑定";
  return { card, warning, pc };
}
