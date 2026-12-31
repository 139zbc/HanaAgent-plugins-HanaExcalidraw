/**
 * Preview card board-picker UI: the corner 「换板」 entry and the picker screen
 * that replaces it (list, read warning/retry, read failure, empty state and the
 * 「取消」 that returns to the board already on screen).
 *
 * Presentation only. The page (preview.jsx) still owns every piece of picker
 * state — `pickerOpen`, `pickerSerial`, the picked-board guard, the return
 * target (`mounted` / `currentBoardId`) — and passes the already-guarded
 * `cancelPicker` plus the `serial` this screen was opened with, so a late list
 * or a late click is dropped by exactly the same page-side checks as before.
 *
 * The look is the panel's, not the browser's: rows, subtitles and buttons are
 * the same language as `sidebar.css` and read the same host tokens, so a board
 * looks like one thing in both lists. `theme-fallback.css` is imported here
 * because this screen can be the first thing on the card, before any board has
 * mounted and injected the host's theme sheet.
 */

import { boardSubtitle, shapeSummary } from "./boardList.js";
import { previewChoiceKey } from "./previewChoice.js";
import "./theme-fallback.css";
import "./previewPicker.css";

/**
 * 1.4.6: a small "换板" entry that is on screen whenever a board is displayed —
 * including the deleted-original-board and load-error states (its z-index sits
 * above those overlays). It is a corner button, not a bar: the canvas keeps
 * every other pixel, and the button is the only interactive thing this overlay
 * adds. The picker it opens can be cancelled to return to this board untouched.
 */
export const SWITCH_BUTTON_STYLE = {
  position: "absolute",
  top: 10,
  right: 10,
  zIndex: 8,
  padding: "2px 8px",
  borderRadius: 6,
  border: "1px solid var(--border, #cbd5e1)",
  background: "var(--bg-card, #ffffff)",
  color: "var(--text, #1e293b)",
  font: "500 12px/1.6 var(--font-ui, system-ui, -apple-system, sans-serif)",
  cursor: "pointer",
  opacity: 0.9,
};

/**
 * What the picker promises: a card with a durable key (its own `pc` or a
 * stable instance id) remembers the pick on this card, a card without one can
 * only keep it for this run.
 */
export function previewPickerHint({ pcScoped, instanceId }) {
  return (pcScoped || previewChoiceKey(instanceId))
    ? "选一次就记在这张卡上，重开这张卡后还是这一张。"
    : "这张卡没有稳定的实例编号，选择只能留在本次运行里。";
}

/** The corner entry that opens the picker over the board on screen. */
export function SwitchBoardButton({ onSwitch }) {
  return (
    <button
      type="button"
      style={SWITCH_BUTTON_STYLE}
      title="换一块画板"
      aria-label="换板"
      onClick={() => { void onSwitch(); }}
    >换板</button>
  );
}

/**
 * Board picker. Opened over a displayed board (「换板」/「重新选择」) it keeps
 * that board as the return target: 「取消」 puts the same board back untouched,
 * and because the page keeps `mounted` / `currentBoardId` set, a task binding
 * arriving while the picker is open is refused instead of hijacking the card.
 * Opened at startup (nothing displayed yet) `returning` is false and no
 * 「取消」 is offered, exactly as before.
 *
 * A row click is only the request: the page re-checks `pickerOpen` and
 * `pickerSerial` before treating it as an explicit hand pick.
 */
export function PreviewPickerScreen({ boards, warning, returning, serial, hint, currentBoardId = null, cancelPicker, onPick, onRetry }) {
  return (
    <div className="pv-screen">
      <div className="pv-head">
        <span className="pv-title">选择画板</span>
        {boards.length ? <span className="pv-count">{boards.length} 张</span> : null}
      </div>
      <p className="pv-hint">{hint}</p>
      {warning ? (
        <p className="pv-text" data-tone="danger">
          {warning}{" "}
          <button type="button" className="pv-action" onClick={() => { void onRetry(); }}>重新读取</button>
        </p>
      ) : null}
      <div className="pv-list">
        {boards.map((board) => {
          const title = board.title || board.id;
          return (
            <button
              key={board.id}
              type="button"
              className="pv-row"
              disabled={board.unavailable}
              data-selected={board.id === currentBoardId || undefined}
              aria-current={board.id === currentBoardId ? "true" : undefined}
              title={`${title} · r${board.rev} · ${shapeSummary(board.types)}`}
              onClick={() => onPick(board)}
            >
              <span className="pv-rowTitle">{title}</span>
              <span className="pv-rowSubtitle">{boardSubtitle(board)}</span>
            </button>
          );
        })}
        {!warning && !boards.length && <p className="pv-text">还没有可预览的画板。</p>}
      </div>
      {returning && (
        <div className="pv-foot">
          <button type="button" className="pv-action" onClick={() => cancelPicker(serial)}>取消</button>
        </div>
      )}
    </div>
  );
}

/** The board list could not be read: retry (a fresh picker) or cancel back. */
export function PreviewPickerError({ returning, serial, cancelPicker, onRetry }) {
  return (
    <div className="pv-screen">
      <div className="pv-head">
        <span className="pv-title">选择画板</span>
      </div>
      <p className="pv-text" data-tone="danger">画板列表读取失败。</p>
      <div className="pv-list" />
      <div className="pv-foot">
        <button type="button" className="pv-action" onClick={() => { void onRetry(); }}>重试</button>
        {returning && (
          <button type="button" className="pv-action" onClick={() => cancelPicker(serial)}>取消</button>
        )}
      </div>
    </div>
  );
}
