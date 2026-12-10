import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { PlaybackApp } from "./PlaybackApp.js";

const rootEl = document.getElementById("root");
if (rootEl) {
  createRoot(rootEl).render(
    <StrictMode>
      <PlaybackApp />
    </StrictMode>,
  );
}
