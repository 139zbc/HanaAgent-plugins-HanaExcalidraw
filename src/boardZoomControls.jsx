import { MAX_ZOOM, MIN_ZOOM, zoomPercent } from "./zoom.js";

export function BoardZoomControls({ api, zoom, zoomIn, zoomOut, zoomReset, zoomFit }) {
  return (
    <div className="board-zoom" role="group" aria-label="缩放">
      <button
        type="button"
        className="board-zoom__btn"
        onClick={zoomOut}
        disabled={!api || zoom <= MIN_ZOOM}
        title="缩小"
        aria-label="缩小"
      >
        −
      </button>
      <button
        type="button"
        className="board-zoom__value"
        onClick={zoomReset}
        disabled={!api}
        title="恢复到 100%"
      >
        {zoomPercent(zoom)}
      </button>
      <button
        type="button"
        className="board-zoom__btn"
        onClick={zoomIn}
        disabled={!api || zoom >= MAX_ZOOM}
        title="放大"
        aria-label="放大"
      >
        +
      </button>
      <span className="board-zoom__divider" aria-hidden="true" />
      <button
        type="button"
        className="board-zoom__btn board-zoom__btn--wide"
        onClick={zoomFit}
        disabled={!api}
        title="缩放到适合内容"
      >
        适应
      </button>
    </div>
  );
}
