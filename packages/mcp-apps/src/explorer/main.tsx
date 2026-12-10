import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { ExplorerApp } from "./ExplorerApp.js";

const rootEl = document.getElementById("root");
if (rootEl) {
  createRoot(rootEl).render(
    <StrictMode>
      <ExplorerApp />
    </StrictMode>,
  );
}
