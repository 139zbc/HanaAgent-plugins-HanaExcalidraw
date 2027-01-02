import { isSafeBoardId } from "./boardStore.js";
import { bindPreviewCard, previewCardDescriptor, previewCardToken } from "./previewCard.js";
import { putPreviewFocus } from "./previewFocus.js";

/**
 * A read-only preview card that knows which change it belongs to (1.5.1).
 *
 * `board_patch` may attach a card after a change landed. Route, `pc` token and
 * the initial binding come from lib/previewCard.js, shared with the cards
 * `lib/tools.js` hands out. The same `pc` keys two backend records: the binding
 * that says which board the card shows (1.4.7) and the focus record that says
 * which edit it was created for (1.5.1). Two patches on one board therefore
 * produce two cards that never point at each other's targets.
 *
 * The card is a *view*. Nothing here authorises anything, and a card that
 * could not be prepared is reported as a warning rather than an error: the
 * patch is already committed, and repeating it to obtain a card is the one
 * outcome that must never happen. Only a 409 — the card's own `pc` already
 * naming another record — withholds the card entirely, because that card would
 * open someone else's board.
 */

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
  const pc = previewCardToken();
  const card = previewCardDescriptor(boardId, pc);

  const binding = await bindPreviewCard(sdk, pc, boardId);
  if (binding.conflict) {
    return { card: null, pc: null, focusSaved: false, warning: "卡片绑定冲突，未附预览卡。修改已保存，请勿重发。" };
  }
  let warning = null;
  if (!binding.ok) {
    warning =
      binding.status === null
        ? "预览卡初始绑定暂不可用，卡片仍会打开，但可能显示选择列表。"
        : `预览卡初始绑定未写入（${binding.error || `HTTP ${binding.status}`}），卡片仍会打开，但可能显示选择列表。`;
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
    if (focus.status === 409) return { card: null, pc: null, focusSaved: false, warning: "定位记录冲突，未附预览卡。修改已保存，请勿重发。" };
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
