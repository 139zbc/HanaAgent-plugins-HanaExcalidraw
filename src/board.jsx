import { createRoot } from "react-dom/client";
import ExcalidrawBoard from "./ExcalidrawBoard.jsx";

// Report back to the shared boot diagnostics: reaching this line means the
// module graph loaded and evaluated. `mounted` is set separately, after the
// root exists and render has been called.
if (window.__boardDiag) window.__boardDiag.module = true;

createRoot(document.getElementById("root")).render(<ExcalidrawBoard />);
if (window.__boardDiag) window.__boardDiag.mounted = true;
