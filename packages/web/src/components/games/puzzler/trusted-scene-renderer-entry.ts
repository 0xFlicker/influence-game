/** House-built unified Puzzler stage for offline previews and visual critics. */
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { PuzzlerSource } from "../../../lib/puzzler-api";
import { cueIndexAt, type ReplayManifest } from "../../../lib/replay-export/manifest";
import { sampleTiming } from "../../../lib/replay-export/timing";
import { SampledStageProvider } from "../../watch/sampled-stage";
import { SceneThinkingProvider } from "../../watch/watch-thinking";
import { buildPuzzlerReplayManifest } from "./puzzler-cues";
import { PuzzlerStage as UnifiedPuzzlerStage } from "./puzzler-stage";
import { prepareSceneTimeline } from "./scene-timing";

export interface UnifiedPreviewPage {
  momentId: string;
  cueIndex: number;
  startMs: number;
  endMs: number;
}

export interface UnifiedPreviewTimeline {
  width: number;
  height: number;
  durationMs: number;
  manifest: ReplayManifest;
  pages: UnifiedPreviewPage[];
}

export function preparePuzzlerTimeline(
  source: PuzzlerSource,
  width: number,
  height: number,
  selectedIds?: string[],
): UnifiedPreviewTimeline {
  const normalized: PuzzlerSource = {
    ...source,
    gameId: source.gameId ?? "preview",
    sourceDigest: source.sourceDigest ?? "sha256:preview",
    rendererDigest: source.rendererDigest ?? "sha256:preview",
    audience: source.audience ?? { kind: "operator" },
  };
  const compiled = buildPuzzlerReplayManifest(normalized, {
    width,
    height,
    fps: 30,
    music: false,
    thinking: false,
    boardMode: "auto",
    selectedIds,
  });
  const legacyPageCounts = new Map<string, number>();
  for (const legacyPage of prepareSceneTimeline(normalized, width, height, selectedIds).pages) {
    legacyPageCounts.set(legacyPage.momentId, (legacyPageCounts.get(legacyPage.momentId) ?? 0) + 1);
  }

  const pages: UnifiedPreviewPage[] = [];
  for (let cueIndex = 0; cueIndex < compiled.manifest.cues.length; cueIndex++) {
    const cue = compiled.manifest.cues[cueIndex]!;
    const item = compiled.manifest.timeline[cueIndex]!;
    const momentId = cue.source.kind === "puzzler" ? cue.source.momentId : (cue.momentId ?? `cue-${cueIndex}`);
    const count = Math.max(1, legacyPageCounts.get(momentId) ?? 1);
    const span = Math.max(1, item.endMs - item.startMs);
    for (let pageIndex = 0; pageIndex < count; pageIndex++) {
      pages.push({
        momentId,
        cueIndex,
        startMs: item.startMs + (span * pageIndex) / count,
        endMs: item.startMs + (span * (pageIndex + 1)) / count,
      });
    }
  }

  return {
    width,
    height,
    durationMs: Math.max(1, compiled.audio.durationMs),
    manifest: compiled.manifest,
    pages,
  };
}

export function samplePuzzler(timeline: UnifiedPreviewTimeline, elapsedMs: number) {
  const index = cueIndexAt(timeline.manifest.timeline, elapsedMs);
  const item = timeline.manifest.timeline[index];
  const cue = timeline.manifest.cues[index];
  if (!item || !cue) return { index: -1, cue: null, item: null, sampled: null, page: null };
  const sampled = sampleTiming(item, elapsedMs);
  const momentId = cue.source.kind === "puzzler" ? cue.source.momentId : (cue.momentId ?? `cue-${index}`);
  return { index, cue, item, sampled, page: { momentId } };
}

export function PuzzlerStage({
  timeline,
  elapsedMs,
}: {
  timeline: UnifiedPreviewTimeline;
  elapsedMs: number;
}) {
  const hit = samplePuzzler(timeline, elapsedMs);
  if (!hit.cue || !hit.sampled) return null;
  const { index, cue, sampled } = hit;
  const picture = cue.picture;
  if (picture.kind !== "puzzler") return null;
  const previous = index > 0 ? timeline.manifest.cues[index - 1] : null;
  const actorId =
    picture.moment.thinking?.actorId ??
    picture.moment.speech?.speakerId ??
    (picture.moment.scene.kind === "play" ? picture.moment.scene.actorId : undefined);
  const actor = actorId ? picture.seats.find((seat) => seat.id === actorId) ?? null : null;
  const roleLabel = actorId
    ? picture.moment.scene.playerLabels?.find((entry) => entry.playerId === actorId)?.label
    : undefined;

  const frameNode = createElement(
    "div",
    {
      className: "flex flex-col overflow-hidden bg-black text-white",
      style: {
        width: timeline.width,
        height: timeline.height,
        fontFamily: `"${fontFamily}", system-ui, -apple-system, sans-serif`,
      },
    },
    createElement(
      "div",
      {
        className:
          "z-20 shrink-0 truncate border-b border-white/10 bg-black/80 px-4 py-2 text-xs text-white/60",
      },
      cue.label,
    ),
    createElement(
      "div",
      {
        "data-influence-stage": "true",
        className: "relative isolate flex min-h-0 flex-1 flex-col overflow-hidden",
      },
      createElement(UnifiedPuzzlerStage, {
        picture,
        previousPicture: previous?.picture.kind === "puzzler" ? previous.picture : null,
        elapsedMs: sampled.elapsedMs,
        durationMs: Math.max(1, cue.timing.baseDurationMs),
        reducedMotion: true,
        viewport: {
          width: timeline.width,
          height: Math.max(200, timeline.height - 34),
        },
      }),
    ),
  );

  const stageNode = createElement(
    SampledStageProvider,
    {
      value: {
        images: {},
        previousScene: null,
        pages: {},
        layouts: {},
        previousSpeaker: previous?.speech?.speakerId ?? null,
        firstInScene: !previous,
      },
    },
    frameNode,
  );

  return createElement(
    SceneThinkingProvider,
    {
      thought: sampled.thought
        ? {
            ...sampled.thought,
            speaker: actor?.name ?? cue.speech?.speaker ?? "",
            roleLabel,
          }
        : null,
    },
    stageNode,
  );
}

export function renderPuzzlerFrameHtml(timeline: UnifiedPreviewTimeline, elapsedMs: number): string {
  return renderToStaticMarkup(createElement(PuzzlerStage, { timeline, elapsedMs }));
}

export const rendererProtocolVersion = 1;
declare const PUZZLER_FONT_DATA: string;
declare const PUZZLER_FONT_LICENSE: string;
declare const PUZZLER_STYLESHEET_CSS: string;
declare const PUZZLER_MODULE_CSS: string;
export const fontData = PUZZLER_FONT_DATA;
export const fontLicense = PUZZLER_FONT_LICENSE;
export const stylesheetCss = `${PUZZLER_STYLESHEET_CSS}\n${PUZZLER_MODULE_CSS}`;
export const fontFamily = "HousePuzzlerInterV2";
