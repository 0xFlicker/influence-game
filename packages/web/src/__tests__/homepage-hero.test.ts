import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const heroSource = readFileSync(
  join(import.meta.dir, "../components/home/homepage-hero.tsx"),
  "utf8",
);
const stageSource = readFileSync(
  join(import.meta.dir, "../components/home/homepage-broadcast-stage.tsx"),
  "utf8",
);
const aiBarSource = readFileSync(
  join(import.meta.dir, "../components/home/homepage-ai-bar.tsx"),
  "utf8",
);
const homePageSource = readFileSync(
  join(import.meta.dir, "../app/(site)/page.tsx"),
  "utf8",
);
const homeCssSource = readFileSync(
  join(import.meta.dir, "../components/home/homepage.module.css"),
  "utf8",
);
const nextActionCssSource = readFileSync(
  join(import.meta.dir, "../components/cta/house-next-action.module.css"),
  "utf8",
);

describe("homepage broadcast revamp contract", () => {
  it("preserves approved minimal copy and MCP link without exposing raw protocol paths", () => {
    expect(stageSource).toContain("AI social games.");
    expect(stageSource).toContain("Play free.");
    expect(stageSource).toContain("The stage is set.");
    expect(aiBarSource).toContain("Make your contestant");
    expect(heroSource).toContain('href="/games/type/influence"');
    expect(heroSource).toContain('href="/games/type/werewolf"');
    expect(heroSource).toContain("Make allies. Vote them out.");
    expect(heroSource).toContain("Find the wolves. Or bluff.");
    expect(heroSource).toContain('href="/get-mcp"');
    expect(heroSource).toContain("Connect MCP");
    expect(heroSource).not.toContain('href="/mcp"');
    expect(heroSource).not.toContain("/mcp/producer");
  });

  it("loads environment-specific SSR scenes and recent Updates posts", () => {
    expect(homePageSource).toContain("getServerHomepageScenes");
    expect(homePageSource).toContain("getAllPosts");
    expect(homePageSource).toContain("recentUpdates");
    expect(heroSource).toContain("Updates");
    expect(heroSource).toContain('href="/updates"');
  });

  it("keeps the outer homepage shell a server component with focused client islands", () => {
    expect(heroSource).not.toMatch(/^["']use client["']/m);
    expect(heroSource).toContain("HomepageHeroInteractive");
  });

  it("fits full scene dialogue and thinking without line-clamping or clipping", () => {
    const thoughtRule = homeCssSource.match(/\.thoughtBubbleText\s*\{[^}]*\}/)?.[0] ?? "";
    const speechRule = homeCssSource.match(/\.speechBubbleQuote p\s*\{[^}]*\}/)?.[0] ?? "";
    expect(thoughtRule).not.toContain("-webkit-line-clamp");
    expect(thoughtRule).not.toContain("overflow: hidden");
    expect(speechRule).not.toContain("-webkit-line-clamp");
    expect(speechRule).not.toContain("overflow: hidden");
    expect(homeCssSource).not.toMatch(/\.thoughtBubbleText,\s*\.speechBubbleQuote p\s*\{[^}]*-webkit-line-clamp/);
  });

  it("docks the AI assistant bar to the bottom of the viewport with consent-banner awareness, live dock-height HUD clearance, and scrollable bounded Ideas popover", () => {
    const dockRule = homeCssSource.match(/\.aiDockBand\s*\{[^}]*\}/)?.[0] ?? "";
    expect(dockRule).toContain("position: sticky");
    expect(dockRule).toContain("bottom: var(--consent-banner-height, 0px)");
    expect(dockRule).toContain("--ai-dock-height");

    const stageRule = homeCssSource.match(/\.broadcastStage\s*\{[^}]*\}/)?.[0] ?? "";
    expect(stageRule).toContain("--stage-min-hud-h");
    expect(stageRule).toContain("--stage-max-overshoot");
    expect(stageRule).toContain("--stage-bottom-overshoot: min(");
    expect(stageRule).toContain("--ai-dock-height");
    expect(stageRule).toContain("safe-area-inset-bottom");

    const hudPaddingRules = (homeCssSource.match(/\.stageHud\s*\{[^}]*\}/g) ?? []).filter(
      (rule) => /\bpadding\s*:|\bpadding-bottom\s*:/.test(rule),
    );
    expect(hudPaddingRules.length).toBeGreaterThanOrEqual(2);
    for (const rule of hudPaddingRules) {
      expect(rule).toContain("--stage-dock-h");
      expect(rule).toContain("--stage-bottom-overshoot");
    }

    const belowActorRule =
      homeCssSource.match(/\.broadcastStage\[data-bubble-below="true"\]\s+\.stageActor\s*\{[^}]*\}/)?.[0] ?? "";
    expect(belowActorRule).toContain("transform-origin: center center");
    expect(belowActorRule).toContain("translate3d(-50%, 0, 0)");

    const belowActiveZoomRule =
      homeCssSource.match(/\.broadcastStage\[data-bubble-below="true"\]\s+\.stageActor\[data-active="true"\]\s*\{[^}]*\}/)?.[0] ?? "";
    expect(belowActiveZoomRule).toContain("transform 240ms");

    const belowAwaitZoomRule =
      homeCssSource.match(/\.headBubbleSlot\[data-side="below"\]\[data-await-zoom="true"\]\s*\{[^}]*\}/)?.[0] ?? "";
    expect(belowAwaitZoomRule).toContain("opacity: 0");
    expect(belowAwaitZoomRule).toContain("visibility: hidden");

    // Below-head scene entrances zero vertical offset & scale via CSS variables on the SAME
    // entrance keyframes so opening speech bubbles clear faces AND toggling beside <-> below
    // never swaps animation-name or replays completed entrances from opacity 0 (F-003, F-004).
    const belowCastLayerRule =
      homeCssSource.match(/\.broadcastStage\[data-bubble-below="true"\]\s+\.stageCastLayer\s*\{[^}]*\}/)?.[0] ?? "";
    expect(belowCastLayerRule).toContain("--actor-enter-y: 0px");
    expect(belowCastLayerRule).toContain("--actor-enter-center-y: 0px");
    expect(belowCastLayerRule).toContain("--actor-enter-scale: 1");
    expect(homeCssSource).not.toContain("actorEnterBelowLeft");
    expect(homeCssSource).not.toContain("actorEnterBelowRight");
    expect(homeCssSource).not.toContain("actorEnterBelowCenter");
    for (const keyframeName of ["actorEnterLeft", "actorEnterRight", "actorEnterCenter"]) {
      const kfBlock = homeCssSource.match(new RegExp(`@keyframes\\s+${keyframeName}\\s*\\{[\\s\\S]*?\\n\\}`))?.[0] ?? "";
      expect(kfBlock).toContain("--actor-enter-scale");
    }

    const belowPinTopActiveRule =
      homeCssSource.match(
        /\.broadcastStage\[data-bubble-below="true"\]\s+\.stageActor\[data-active="true"\]\[data-below-pin-top="true"\]\s*\{[^}]*\}/,
      )?.[0] ?? "";
    expect(belowPinTopActiveRule).toContain("--below-actor-translate-y");
    expect(belowPinTopActiveRule).toContain("--below-actor-scale");
    expect(belowPinTopActiveRule).not.toContain("transform-origin: center top");
    expect(belowPinTopActiveRule).toContain("transition:");
    expect(belowPinTopActiveRule).not.toContain("transform 640ms");
    expect(belowPinTopActiveRule).not.toContain("transform 240ms");
    // Ensure top-pinning is never applied stage-wide onto background cast members and never flips image origin (F-002, F-006)
    expect(homeCssSource).not.toContain('.broadcastStage[data-bubble-below="true"][data-below-pin-top="true"]');
    expect(homeCssSource).not.toContain("object-position: center top");

    const popoverRule = homeCssSource.match(/\.ideasPopover\s*\{[^}]*\}/)?.[0] ?? "";
    expect(popoverRule).toContain("display: flex");
    expect(popoverRule).toContain("max-height:");
    expect(popoverRule).not.toContain("max(\n    140px");
    expect(popoverRule).toContain("--consent-banner-height");
    expect(popoverRule).toContain("--ai-dock-height");

    expect(homeCssSource).toContain('.home[data-dock-flow="static"] .aiDockBand');
    expect(homeCssSource).toContain('.home[data-dock-flow="static"] .ideasPopover');
    expect(homeCssSource).toContain("scroll-margin-bottom:");
    expect(homeCssSource).toContain("@media (max-height: 520px)");

    const popoverHeadRule = homeCssSource.match(/\.ideasPopoverHead\s*\{[^}]*\}/)?.[0] ?? "";
    expect(popoverHeadRule).toContain("flex: none");

    const ideasGridRule = homeCssSource.match(/\.ideasGrid\s*\{[^}]*\}/)?.[0] ?? "";
    expect(ideasGridRule).toContain("overflow-y: auto");
    expect(ideasGridRule).toContain("min-height: 0");
  });

  it("shows full-body characters down to their feet with center-origin zoom and no mask fade", () => {
    const actorFrameRules = homeCssSource.match(/[^\n]*\.stageActorFrame\s*\{[^}]*\}/g) ?? [];
    expect(actorFrameRules.length).toBeGreaterThan(0);
    for (const rule of actorFrameRules) {
      expect(rule).not.toContain("mask-image");
    }
    const stageActorRule = homeCssSource.match(/^\.stageActor\s*\{[^}]*\}/m)?.[0] ?? "";
    expect(stageActorRule).toContain("transform-origin: center center");

    const actorImgRule = homeCssSource.match(/^\.stageActorImg\s*\{[^}]*\}/m)?.[0] ?? "";
    expect(actorImgRule).toContain("height: 100%");
    expect(actorImgRule).toContain("object-position: center center");
    expect(actorImgRule).not.toContain("mask-image");

    const portraitFallbackImgRule =
      homeCssSource.match(/\.stageActorFrame\[data-portrait-fallback="true"\]\s+\.stageActorImg\s*\{[^}]*\}/)?.[0] ?? "";
    expect(portraitFallbackImgRule).toContain("height: auto");
    expect(portraitFallbackImgRule).toContain("mask-image: linear-gradient(");

    const actorDriftRule = homeCssSource.match(/^\.stageActorDrift\s*\{[^}]*\}/m)?.[0] ?? "";
    expect(actorDriftRule).toContain("transform-origin: center center");
  });

  it("keeps the homepage hero compositor-only at idle with zero offscreen filter/backdrop-filter render passes and sync preloaded paint", () => {
    // Avoid Chromium/Metal offscreen RenderPass thrashing and disappearing-layer glitches on macOS:
    // no backdrop-filter readback passes over the hero stage or overlapping fixed/sticky docks,
    // and no CSS filter blur/drop-shadow passes on stage layers or actors.
    expect(homeCssSource).not.toContain("backdrop-filter:");
    expect(homeCssSource).not.toMatch(/^\s*filter\s*:/m);
    expect(homeCssSource).not.toContain("drop-shadow(");
    expect(homeCssSource).not.toContain("actorIdleA");
    expect(homeCssSource).not.toContain("actorIdleB");
    expect(homeCssSource).not.toContain("actorIdleC");
    expect(homeCssSource).not.toContain("stageDrift");

    const nextActionDockRule = nextActionCssSource.match(/^\.dock\s*\{[^}]*\}/m)?.[0] ?? "";
    expect(nextActionDockRule.length).toBeGreaterThan(0);
    expect(nextActionDockRule).not.toContain("backdrop-filter:");

    // Scene/beat entrance animations release their promoted layers on completion (`backwards`)
    // and never blank the cast to opacity 0 on scene switches.
    for (const keyframeName of ["actorEnterLeft", "actorEnterRight", "actorEnterCenter"]) {
      const kfBlock = homeCssSource.match(new RegExp(`@keyframes\\s+${keyframeName}\\s*\\{[\\s\\S]*?\\n\\}`))?.[0] ?? "";
      expect(kfBlock.length).toBeGreaterThan(0);
      expect(kfBlock).not.toMatch(/opacity:\s*0\s*;/);
      expect(homeCssSource).toMatch(new RegExp(`animation:\\s*${keyframeName}\\s+[^;]+\\bbackwards\\s*;`));
    }
    expect(homeCssSource).toMatch(/animation:\s*bubblePopIn\s+[^;]+\bbackwards\s*;/);
    expect(homeCssSource).toMatch(/animation:\s*beatFadeIn\s+[^;]+\bbackwards\s*;/);

    // Live stage backdrop and cast <img> elements decode synchronously so pre-decoded bitmaps paint
    // without an async-decode blank frame on swap.
    expect(stageSource).not.toContain('decoding="async"');
    const syncMatches = stageSource.match(/decoding="sync"/g) ?? [];
    expect(syncMatches.length).toBe(2);
  });
});
