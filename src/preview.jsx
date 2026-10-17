import { createRoot } from "react-dom/client";
import { hana } from "@hana/plugin-sdk";
import ExcalidrawBoard from "./ExcalidrawBoard.jsx";
import { loadBoardSummary } from "./boardClient.js";

// A stream card has no verified initial board payload. Never infer its identity
// from global 'last shared' state: delayed mounts would display the wrong board.
async function main() {
  const root = document.getElementById("root");
  if (!root) return;
  if (window.__boardDiag) window.__boardDiag.module = true;
  hana.ready();
  const reactRoot = createRoot(root);
  const mount = (id) => reactRoot.render(<ExcalidrawBoard boardId={id} readOnly />);
  try {
    const result = await hana.state.get("previewBoardId");
    const id = result?.value ?? result?.state?.previewBoardId;
    if (typeof id === "string" && id) { mount(id); return; }
  } catch (err) {
    console.warn("[excalidraw] preview instance state unavailable:", err);
  }
  const showPicker = async () => {
    try {
      const boards = await loadBoardSummary();
      reactRoot.render(<div style={{ padding: 24, fontFamily: "sans-serif" }}>
        <p>选择这张预览卡要展示的画板。选择只属于当前卡片。</p>
        {boards.map((board) => <button key={board.id} style={{ display: "block", margin: "8px 0" }}
          onClick={async () => {
            try {
              await hana.state.set("previewBoardId", board.id);
              mount(board.id);
            } catch (err) {
              reactRoot.render(<div style={{ padding: 24 }}>无法保存卡片的画板选择，请重开预览后重试。</div>);
            }
          }}>{board.title}</button>)}
        {!boards.length && <p>还没有可预览的画板。</p>}
      </div>);
    } catch (err) {
      reactRoot.render(<div style={{ padding: 24 }}><p>画板列表读取失败。</p><button onClick={showPicker}>重试</button></div>);
    }
  };
  await showPicker();
}
main();
