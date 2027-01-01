/**
 * The strip a preview card shows when it was created for one committed change
 * (1.5.1).
 *
 * Presentation only. The page owns the record, the resolved targets and every
 * guard; this draws the summary and the two actions, and reports a click.
 *
 * The strip never moves the viewport by itself. A card that arrives and
 * immediately yanks the reader somewhere else is worse than one that waits to
 * be asked, so 「定位本次修改」 is the only thing that navigates.
 */

const BAR_STYLE = {
  position: "absolute",
  left: 10,
  bottom: 10,
  zIndex: 8,
  display: "flex",
  alignItems: "center",
  gap: 8,
  flexWrap: "wrap",
  maxWidth: "min(92%, 620px)",
  padding: "6px 10px",
  borderRadius: 8,
  border: "1px solid var(--border, #e2e8f0)",
  background: "var(--bg-card, #ffffff)",
  color: "var(--text, #1e293b)",
  font: "500 12px/1.6 var(--font-ui, system-ui, -apple-system, sans-serif)",
};

const BUTTON_STYLE = {
  padding: "2px 8px",
  borderRadius: 6,
  border: "1px solid var(--border, #cbd5e1)",
  background: "transparent",
  color: "inherit",
  font: "inherit",
  cursor: "pointer",
};

const PRIMARY_BUTTON_STYLE = {
  ...BUTTON_STYLE,
  borderColor: "var(--accent, #537d96)",
  color: "var(--accent, #537d96)",
};

/**
 * @param {{
 *   summary: string,
 *   canLocate: boolean,
 *   note?: string | null,
 *   onLocate: () => void,
 *   onFit: () => void,
 * }} props
 */
export function ChangeFocusBar({ summary, canLocate, note = null, onLocate, onFit }) {
  return (
    <div role="group" aria-label="本次改动" style={BAR_STYLE} data-change-focus="yes">
      <span>{summary}</span>
      {note ? <span style={{ opacity: 0.75 }}>{note}</span> : null}
      {canLocate ? (
        <button type="button" style={PRIMARY_BUTTON_STYLE} onClick={onLocate}>定位本次修改</button>
      ) : null}
      <button type="button" style={BUTTON_STYLE} onClick={onFit}>查看全图</button>
    </div>
  );
}
