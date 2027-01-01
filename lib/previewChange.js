import { isSafeBoardId } from "./boardStore.js";
import { putPreviewBinding } from "./previewBindings.js";
import { putPreviewFocus } from "./previewFocus.js";

/**
 * A read-only preview card that knows which change it belongs to (1.5.1).
 *
 * `board_patch` may attach a card after a change landed. The card's route
 * carries its own `pc`; the same `pc` keys two backend records: the binding
 * that says which board the card shows (1.4.7) and the focus record that says
 * which edit it was created for (1.5.1). Two patches on one board therefore
 * produce two cards that never point at each other's targets.
 *
 * The card is a *view*. Nothing here authorises anything, and a card that
 * could not be prepared is reported as a warning rather than an error: the
 * patch is already committed, and repeating it to obtain a card is the one
 * outcome that must never happen.
 */

/** 32 lowercase hex, the shape `previewBindings` and the card route both require. */
function cardToken() {
  const c = globalThis.crypto;
  if (c && typeof c.randomUUID === "function") return c.randomUUID().replaceAll("-", "");
  const bytes = new Uint8Array(16);
  if (c && typeof c.getRandomValues === "function") c.getRandomValues(bytes);
  else for (let i = 0; i < bytes.length; i += 1) bytes[i] = Math.floor(Math.random() * 256);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * @param {object} sdk
 * @param {string} boardId
 * @param {{ rev: number, targetIds?: string[], linkedIds?: string[], removedIds?: string[] }} change
 * @returns {Promise<{ card: object | null, pc: string | null, focusSaved: boolean, warning: string | null }>}
 */
export async function previewForChange(sdk, boardId, change) {
  if (!isSafeBoardId(boardId)) {
    return { card: null, pc: null, focusSaved: false, warning: "画板 id 不合法，未附预览卡。" };
  }
  const pc = cardToken();
  const route = `/preview.html?board=${encodeURIComponent(boardId)}&pc=${pc}`;
  const card = { pluginId: "hana-excalidraw", type: "iframe", route, title: "白板预览" };

  let warning = null;
  try {
    const binding = await putPreviewBinding(sdk, "pc", pc, { baseRev: 0, boardId, source: "auto" });
    if (binding.status === 409) return { card: null, pc: null, focusSaved: false, warning: '卡片绑定冲突，未附预览卡。修改已保存，请勿重发。' };
    if (binding.status !== 200) {
      warning = `预览卡初始绑定未写入（${binding.body?.error || `HTTP ${binding.status}`}），卡片仍会打开，但可能显示选择列表。`;
    }
  } catch (err) {
    console.warn("[excalidraw] preview binding failed:", err?.message || err);
    warning = "预览卡初始绑定暂不可用，卡片仍会打开，但可能显示选择列表。";
  }

  // Without the focus record the card would show the board with no way to
  // point at the change, which is the whole reason it was asked for. Say so
  // rather than handing back a card that looks like it lost its target.
  let focusSaved = false;
  try {
    const focus = await putPreviewFocus(sdk, pc, {
      boardId,
      rev: change.rev,
      targetIds: change.targetIds ?? [],
      linkedIds: change.linkedIds ?? [],
      removedIds: change.removedIds ?? [],
    });
    if (focus.status === 409) return { card: null, pc: null, focusSaved: false, warning: '定位记录冲突，未附预览卡。修改已保存，请勿重发。' };
    focusSaved = focus.status === 200;
    if (!focusSaved) {
      warning = `预览卡已生成，但没能记住本次改动（${focus.body?.error || `HTTP ${focus.status}`}），卡上没有定位按钮。`;
    }
  } catch (err) {
    console.warn("[excalidraw] preview focus failed:", err?.message || err);
    warning = "预览卡已生成，但没能记住本次改动，卡上没有定位按钮。";
  }

  return { card, pc, focusSaved, warning };
}
