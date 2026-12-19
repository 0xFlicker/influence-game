import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { preview, type RenderFrame } from "../../../../../api/src/competition-authoring/preview/cli";
import type { PuzzlerSource } from "../../../lib/puzzler-api";
import type { PuzzlerRenderer } from "./load-renderer";

// Standalone authoring command. Only the installed House renderer executes.
const assets = join(import.meta.dir, "puzzler");
const renderer: PuzzlerRenderer = await import(pathToFileURL(join(assets, "renderer.js")).href);
if (renderer.rendererProtocolVersion !== 1) throw new Error("Unsupported Puzzler renderer");
export const renderFrame: RenderFrame = (source, width, height, pageNumber) => {
  // A local sample has no match, publication or storage metadata.
  const timeline = renderer.preparePuzzlerTimeline(source as PuzzlerSource, width, height);
  const page = timeline.pages[pageNumber - 1];
  if (!page) throw new Error(`Choose a page between 1 and ${timeline.pages.length}`);
  const elapsedMs = (page.startMs + page.endMs) / 2;
  if (typeof renderer.renderPuzzlerFrameHtml !== "function") {
    throw new Error("Trusted Puzzler renderer does not expose renderPuzzlerFrameHtml");
  }
  const picture = renderer.renderPuzzlerFrameHtml(timeline, elapsedMs);
  if (!picture) throw new Error("No picture for this page");
  const html = `<!doctype html><meta charset="utf-8">
    <meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; font-src data:; style-src 'unsafe-inline'">
    <style>${renderer.stylesheetCss ?? ""}
    @font-face{font-family:"${renderer.fontFamily}";src:url("${renderer.fontData}")}
    *{box-sizing:border-box}body{margin:0;background:#090911;color:#f7f4ee}</style><body>${picture}</body>`;
  return { html, pages: timeline.pages.length, momentId: page.momentId };
};

if (import.meta.main) {
  try {
    await preview(process.argv.slice(2), assets, renderFrame);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
