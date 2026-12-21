import {BUILTIN_HOUSE_IMAGE_DIMENSIONS} from "../../lib/builtin-house-images";
import {usePreviewAssetSnapshot} from "./preview-asset-context";
import {RoomBackdrop} from "../../app/games/[slug]/components/stage-backdrop";
import {publicMediaDeliveryView} from "../../lib/public-media-delivery";
import {usePublicMediaDelivery} from "../../lib/public-media-delivery-context";
import {resultRoom} from "../../app/games/[slug]/components/influence-rooms";
import {exportContinuedActor,exportPreviousSpeaker} from "../../lib/replay-export/room-continuity";
import {HouseNarration, narrationWindow} from "../../components/watch/house-narration";
import {SafetyChain} from "../../app/games/[slug]/components/safety-chain";
import {NomineeSelection} from "../../app/games/[slug]/components/nominee-selection";
import {WerewolfOpeningFrame} from "../../components/games/werewolf/werewolf-opening-frame";
import {InfluenceOpeningFrame} from "../../app/games/[slug]/components/influence-opening-frame";
import type {OpeningVideoProps} from "../../components/watch/opening-browser-video";
import { useLayoutEffect, useState, useMemo, useRef, type RefObject } from "react";
import {
  AbsoluteFill,
  Freeze, OffthreadVideo, useVideoConfig,
  Audio,
  Sequence,
  Artifact,
  cancelRender,
  continueRender,
  delayRender,
  staticFile,
  useCurrentFrame,
  useBufferState,
} from "remotion";
import { WerewolfContentFrame, WerewolfHouseLayout } from "../../components/games/werewolf/werewolf-watch-stage";
import {WerewolfTransformationStage} from "../../components/games/werewolf/werewolf-transformation-stage";
import { PuzzlerStage } from "../../components/games/puzzler/puzzler-stage";
import { resolveExportCueIR } from "../../lib/replay-export/presentation-ir";
import { VisualPresentationFrame, extractEliminationCardSpec, hasInlineHouseMessage, presentationBeatOwnsBackdrop } from "../../app/games/[slug]/components/visual-presentation";
import { EliminationOverlayCard } from "../../app/games/[slug]/components/elimination-stage";
import { eliminationHandoffOpacity } from "../../components/watch/stage-dissolve";
import { FormatPresentation, formatPresentationOwnsBackdrop } from "../../app/games/[slug]/components/format-presentation";
import { FitPresentation } from "../../app/games/[slug]/components/fit-presentation";
import { SceneThinkingProvider, useSceneThinking } from "../../components/watch/watch-thinking";
import { SampledStageProvider } from "../../components/watch/sampled-stage";
import { sampleTiming } from "../../lib/replay-export/timing";
import {
  cueIndexAt,
  type ReplayManifest,
} from "../../lib/replay-export/manifest";
import { audioGain, placeAudioClip } from "../../lib/replay-export/audio";
import { samplePresentationEntrances } from "../../app/games/[slug]/components/presentation-entrances";
import type { ExportCue } from "../../lib/replay-export/cues";
import { VisualSceneView } from "../../app/games/[slug]/components/visual-scene-view";
import { StandardDiaryThinkingStage } from "../../app/games/[slug]/components/diary-room-stage";
import { SoloPresentation } from "../../app/games/[slug]/components/solo-presentation";
import { PortraitRoom } from "../../app/games/[slug]/components/portrait-room";
import {voteLedgerInset} from "../../app/games/[slug]/components/vote-presentation-timing";
import {ActiveFormatOverlay} from "../../app/games/[slug]/components/active-format-label";

function sceneFor(cue?: ExportCue) {
  if (!cue) return null;
  const picture = cue.picture;
  if (picture.kind === "thinking") return picture.scene;
  if (picture.kind === "werewolf") return picture.scene;
  const beat = picture.kind === "influence" ? picture.beat : null;
  return beat?.kind === "scene"
    ? ((picture.kind === "influence" ? picture.rooms : []).find((room) => room.id === beat.sceneId) ?? null)
    : beat?.kind === "diary-highlight"
      ? beat.scene ?? null
      : null;
}
function isPrivateProductionMediaUrl(url: string): boolean {
  if (!url || url.startsWith("blob:") || url.startsWith("data:") || url.startsWith("assets/")) return false;
  try {
    const origin = typeof window !== "undefined" && window.location?.origin ? window.location.origin : "http://localhost";
    const pathname = new URL(url, origin).pathname;
    return pathname.startsWith("/api/admin/production/") || pathname.startsWith("/api/puzzler/");
  } catch {
    return false;
  }
}

function buildPreviewUrlLookup(assets: ReplayManifest["assets"]): Map<string, string> {
  const lookup = new Map<string, string>();
  const origin = typeof window !== "undefined" && window.location?.origin ? window.location.origin : "http://localhost";
  for (const [key, asset] of Object.entries(assets)) {
    if (!asset?.path || asset.path === key || isPrivateProductionMediaUrl(asset.path)) continue;
    lookup.set(key, asset.path);
    if (isPrivateProductionMediaUrl(key)) {
      try {
        const parsed = new URL(key, origin);
        lookup.set(`${parsed.pathname}${parsed.search}`, asset.path);
      } catch {
        // Ignore unparseable keys; exact match still applies.
      }
    }
  }
  return lookup;
}

function substitutePreviewUrls<T>(value: T, lookup: ReadonlyMap<string, string>): T {
  if (!lookup.size) return value;
  const origin = typeof window !== "undefined" && window.location?.origin ? window.location.origin : "http://localhost";
  const walk = (item: unknown): unknown => {
    if (typeof item === "string") {
      const direct = lookup.get(item);
      if (direct) return direct;
      if (isPrivateProductionMediaUrl(item)) {
        try {
          const parsed = new URL(item, origin);
          return lookup.get(`${parsed.pathname}${parsed.search}`) ?? item;
        } catch {
          return item;
        }
      }
      return item;
    }
    if (Array.isArray(item)) return item.map(walk);
    if (item && typeof item === "object") {
      return Object.fromEntries(Object.entries(item).map(([k, v]) => [k, walk(v)]));
    }
    return item;
  };
  return walk(value) as T;
}

function hasUnresolvedPrivateMedia(value: unknown, key = "", parent = ""): boolean {
  if (typeof value === "string") {
    if ((/url$|^src$/i.test(key) || /wolfForms|portraits|fullBodies|fullBodyReferences/.test(parent)) && isPrivateProductionMediaUrl(value)) {
      return true;
    }
    return false;
  }
  if (Array.isArray(value)) return value.some((child) => hasUnresolvedPrivateMedia(child, key, parent));
  if (value && typeof value === "object") {
    return Object.entries(value).some(([name, child]) => hasUnresolvedPrivateMedia(child, name, key));
  }
  return false;
}

/** All URL-bearing data is local to the verified bundle before Chromium starts. */
function localize<T>(value: T): T {
  return JSON.parse(JSON.stringify(value), (_key, item: unknown) =>
    typeof item === "string" && item.startsWith("assets/")
      ? staticFile(item)
      : item,
  ) as T;
}
export function ReplayFrame({
  manifest,
  prepare = false,
  preview = false,
}: {
  manifest: ReplayManifest;
  prepare?: boolean;
  preview?: boolean;
}) {
  const frame = useCurrentFrame();
  // Studio Source/Selected cut can contain original remote URLs. Prepared
  // export bundles remain local; neither path changes the pinned manifest.
  const publicDelivery = usePublicMediaDelivery();
  const data = useMemo(() => localize(publicMediaDeliveryView(manifest, publicDelivery)), [manifest, publicDelivery]);
  const measurementCue = prepare ? data.timeline[Math.floor(frame / 2)]! : null;
  const measuredSegment =
    measurementCue?.segments.find(
      (segment) => segment.kind === (frame % 2 === 0 ? "reading" : "thinking"),
    ) ?? measurementCue?.segments.find((segment) => segment.kind === "hold");
  const timeMs = measurementCue
    ? measurementCue.startMs +
      (measuredSegment
        ? (measuredSegment.startMs + measuredSegment.endMs) / 2
        : 0)
    : ((frame + data.range.fromFrame) * 1000) / data.fps;
  const capture = useMemo(
    () => ({
      frame,
      values: {
        layouts: {} as NonNullable<ReplayManifest["layouts"]>,
        pages: {} as NonNullable<ReplayManifest["pages"]>,
      },
      add(key: string, value: NonNullable<ReplayManifest["layouts"]>[string]) {
        this.values.layouts[key] = value;
      },
    }),
    [frame],
  );
  const capturePages = useMemo(
    () => (key: string, pages: string[]) => {
      capture.values.pages[key] = pages;
    },
    [capture],
  );
  const captureLayout = useMemo(() => capture.add.bind(capture), [capture]);
  const livePreviewAssets = usePreviewAssetSnapshot(preview);
  const effectivePreviewAssets = useMemo(() => {
    if (!preview || livePreviewAssets.version === 0) return data.assets;
    return { ...data.assets, ...livePreviewAssets.assets };
  }, [preview, data.assets, livePreviewAssets]);
  const previewUrls = useMemo(
    () => (preview ? buildPreviewUrlLookup(effectivePreviewAssets) : new Map<string, string>()),
    [preview, effectivePreviewAssets],
  );
  const index = cueIndexAt(data.timeline, timeMs);
  const rawCue = data.cues[index]!;
  const rawPrevious = data.cues[index - 1];
  const cue = useMemo(() => (preview ? substitutePreviewUrls(rawCue, previewUrls) : rawCue), [preview, rawCue, previewUrls]);
  const previous = useMemo(() => (preview && rawPrevious ? substitutePreviewUrls(rawPrevious, previewUrls) : rawPrevious), [preview, rawPrevious, previewUrls]);
  const effectivePrevious = useMemo(
    () => (preview && previous && hasUnresolvedPrivateMedia(previous.picture) ? undefined : previous),
    [preview, previous],
  );
  const pendingPrivateMedia = preview && hasUnresolvedPrivateMedia(cue.picture);
  const sample = sampleTiming(data.timeline[index]!, timeMs);
  const nextPicture = data.cues[index + 1]?.picture;
  const scene = sceneFor(cue),
    previousScene = sceneFor(effectivePrevious);
  const [retainedStage, setRetainedStage] = useState<{
    data: ReplayManifest;
    cueKey: string;
    cue: ExportCue;
    previous: ExportCue | undefined;
    nextPicture: ExportCue["picture"] | undefined;
    sample: ReturnType<typeof sampleTiming>;
    scene: ReturnType<typeof sceneFor>;
    previousScene: ReturnType<typeof sceneFor>;
    recording: ReplayManifest["timeline"][number]["recording"];
    timeMs: number;
    cueStartMs: number;
  } | null>(null);
  const recording = data.timeline[index]!.recording;
  const cueStartMs = data.timeline[index]!.startMs;
  if (
    preview &&
    !pendingPrivateMedia &&
    (retainedStage?.data !== data || retainedStage.cueKey !== cue.timing.key)
  ) {
    setRetainedStage({
      data,
      cueKey: cue.timing.key,
      cue,
      previous: effectivePrevious,
      nextPicture,
      sample,
      scene,
      previousScene,
      recording,
      timeMs,
      cueStartMs,
    });
  }
  const holdingPreviousStage = Boolean(
    preview && pendingPrivateMedia && retainedStage && retainedStage.data === data,
  );
  const displayCue = holdingPreviousStage ? retainedStage!.cue : cue;
  const displayPrevious = holdingPreviousStage ? retainedStage!.previous : effectivePrevious;
  const displayNextPicture = holdingPreviousStage ? retainedStage!.nextPicture : nextPicture;
  const displaySample = holdingPreviousStage ? retainedStage!.sample : sample;
  const displayScene = holdingPreviousStage ? retainedStage!.scene : scene;
  const displayPreviousScene = holdingPreviousStage ? retainedStage!.previousScene : previousScene;
  const displayRecording = holdingPreviousStage ? retainedStage!.recording : recording;
  const displayTimeMs = holdingPreviousStage ? retainedStage!.timeMs : timeMs;
  const displayCueStartMs = holdingPreviousStage ? retainedStage!.cueStartMs : cueStartMs;
  const images = useMemo(() => {
    const result: Record<string, { width: number; height: number }> = {
      ...BUILTIN_HOUSE_IMAGE_DIMENSIONS,
    };
    const sourceAssets = preview ? effectivePreviewAssets : data.assets;
    for (const [key, asset] of Object.entries(sourceAssets)) {
      if (asset.mediaType !== "image" || asset.width === undefined || asset.height === undefined) continue;
      const dimensions = { width: asset.width, height: asset.height };
      result[asset.path] = dimensions;
      if (key !== asset.path) result[key] = dimensions;
    }
    return result;
  }, [data.assets, preview, effectivePreviewAssets]);
  const picture = displayCue.picture;
  const displayIr = resolveExportCueIR(displayCue);
  const cueMomentId = resolveExportCueIR(cue).anchor.momentId ?? cue.momentId;
  const houseAudio = Boolean(displayIr.speech?.isNarrator && displayRecording);
  const houseWindow = houseAudio ? narrationWindow(displayTimeMs - displayRecording!.startMs, displayRecording!.durationMs) : null;
  const stage = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (stage.current && picture.kind === "influence")
      samplePresentationEntrances(
        stage.current,
        picture.cue,
        displaySample.elapsedMs,
        data.reducedMotion,
      );
  }, [picture, displaySample.elapsedMs, data.reducedMotion]);
  return (
    <AbsoluteFill style={{ background: "black", color: "white" }}>
      <SceneThinkingProvider
        thought={
          displaySample.thought
            ? {
                ...displaySample.thought,
                speaker: displayIr.thinking?.speakerName ?? displayIr.speech?.speakerName ?? "",
                roleLabel: displayIr.thinking?.roleLabel,
                itemLabels: displayIr.thinking?.itemLabels ? [...displayIr.thinking.itemLabels] : undefined,
              }
            : null
        }
      >
        <SampledStageProvider
          value={{
            images,
            previousScene: displayPreviousScene,
            pages: data.pages,
            capturePages: prepare ? capturePages : undefined,
            layouts: data.layouts,
            captureLayout: prepare ? captureLayout : undefined,
            ...(displayCue.alignment && displayCue.speech
              ? {
                  speech: {
                    text: displayCue.speech.text,
                    alignment: displayCue.alignment,
                    elapsedMs:
                      displayTimeMs - (displayRecording?.startMs ?? 0),
                  },
                }
              : {}),
            previousSpeaker: exportPreviousSpeaker(displayCue, displayPrevious),
            continuedActorId: exportContinuedActor(displayCue, displayPrevious),
            firstInScene:
              !displayScene ||
              displayScene.id !== displayPreviousScene?.id ||
              displayScene.version !== displayPreviousScene.version,
          }}
        >
          <div className="flex h-full min-h-0 flex-col overflow-hidden bg-black" data-composition-frame={preview ? frame : undefined} data-composition-moment={preview ? cueMomentId : undefined} data-presentation-anchor={displayIr.anchor.canonicalKey}>
            {displayIr.chrome.showHeaderBar && <div className="z-20 shrink-0 truncate border-b border-white/10 bg-black/80 px-4 py-2 text-xs text-white/60">
              {displayIr.chrome.headerLabel}
            </div>}
            <div
              ref={stage}
              data-influence-stage
              data-scene-loading={pendingPrivateMedia || undefined}
              className="relative isolate flex min-h-0 flex-1 flex-col overflow-hidden"
            >
              {displayCue.activeFormatId && <ActiveFormatOverlay formatId={displayCue.activeFormatId} />}
              {picture.kind === "influence" && picture.cue.resultsPresentation && !(picture.beat ? presentationBeatOwnsBackdrop(picture.beat) : picture.cue.source === "format" ? formatPresentationOwnsBackdrop(picture.cue, false) : false) && <div className="absolute inset-0 -z-10"><RoomBackdrop source={resultRoom(picture.cue.phase)} resilient /></div>}
              {(!pendingPrivateMedia || holdingPreviousStage) && (picture.kind === "influence-opening" ? <InfluenceOpeningFrame {...picture} elapsedMs={displaySample.elapsedMs} reduced={data.reducedMotion} video={renderOpeningVideo} /> : picture.kind === "thinking" ? <ThinkingFrame picture={picture} previous={displayPrevious} elapsedMs={displaySample.elapsedMs} reduced={data.reducedMotion} /> : picture.kind === "werewolf-opening" ? <WerewolfOpeningFrame cue={picture.cue} elapsedMs={displaySample.elapsedMs} reduced={data.reducedMotion} video={renderOpeningVideo} /> : picture.kind === "puzzler" ? (
                <PuzzlerStage
                  picture={picture}
                  previousPicture={displayPrevious?.picture.kind === "puzzler" ? displayPrevious.picture : null}
                  elapsedMs={displaySample.elapsedMs}
                  cueElapsedMs={Math.max(0, displayTimeMs - displayCueStartMs)}
                  durationMs={Math.max(1, displayCue.timing.baseDurationMs)}
                  reducedMotion={data.reducedMotion}
                  viewport={{ width: data.width, height: Math.max(200, data.height - 34) }}
                />
              ) : picture.kind === "werewolf" ? (
                <WerewolfHouseLayout cue={picture.cue} previousCue={displayPrevious?.picture.kind === "werewolf" ? displayPrevious.picture.cue : undefined} previousScene={displayPrevious?.picture.kind === "werewolf" ? displayPrevious.picture.scene : null} elapsed={displaySample.elapsedMs} reduced={data.reducedMotion} narration={houseWindow} logoUrl={staticFile("logo.png")}>
                <WerewolfContentFrame
                  compactResults
                  hideHouseCaption
                  cue={picture.cue}
                  previousCue={displayPrevious?.picture.kind === "werewolf" && !displayPrevious.picture.scene ? displayPrevious.picture.cue : undefined}
                  nextCue={displayNextPicture?.kind === "werewolf" && !displayNextPicture.scene ? displayNextPicture.cue : undefined}
                  scene={picture.scene}
                  elapsed={displaySample.elapsedMs}
                  reduced={data.reducedMotion}
                />
                </WerewolfHouseLayout>
              ) : picture.beat ? (
                <VisualPresentationFrame
                  naturalHouseMessages={picture.cue.compactEmpower === true}
                  houseLogoUrl={staticFile("logo.png")}
                  hideHouseNarration={Boolean(houseAudio)}
                  beat={picture.beat}
                  rooms={picture.rooms}
                  previousBeat={displayPrevious?.picture.kind === "influence" ? displayPrevious.picture.beat ?? null : null}
                  previousRooms={displayPrevious?.picture.kind === "influence" ? displayPrevious.picture.rooms : []}
                  previousVoteLedger={displayPrevious?.picture.kind === "influence" ? displayPrevious.picture.ledger ?? null : null}
                  elapsedMs={displaySample.elapsedMs}
                  reducedMotion={data.reducedMotion}
                  fullscreen
                  controlsInset={0}
                  voteLedger={picture.ledger}
                  roster={picture.roster}
                  speechPresentation={picture.cue.speechPresentation}
                />
              ) : picture.cue.source === "format" ? (
                <FitPresentation enabled>
                  <FormatPresentation
                    cue={picture.cue}
                    roster={picture.roster}
                    currentStateEntry={false}
                    elapsedMs={displaySample.elapsedMs}
                  />
                </FitPresentation>
              ) : null)}
              {picture.kind !== "werewolf" && picture.kind !== "puzzler" && !(picture.kind === "influence" && (picture.beat?.kind === "alliance-introduction" || picture.beat?.kind === "diary-highlight" || picture.cue.compactEmpower && hasInlineHouseMessage(picture.beat))) && <HouseNarration readable={picture.kind === "influence" && picture.cue.resultsPresentation} text={displayCue.speech?.text ?? ""} window={houseWindow} logoUrl={staticFile("logo.png")} />}
            </div>
          </div>
        </SampledStageProvider>
      </SceneThinkingProvider>
      {!prepare &&
        data.audio.clips.map((clip, index) => {
          const placement = placeAudioClip(clip, data.range, data.fps);
          if (!placement) return null;
          const audioSrc = preview ? (previewUrls.get(clip.asset) ?? effectivePreviewAssets[clip.asset]?.path ?? clip.asset) : clip.asset;
          if (preview && isPrivateProductionMediaUrl(audioSrc)) return null;
          return (
            <Sequence
              key={index}
              from={placement.fromFrame}
              durationInFrames={placement.durationInFrames}
              layout="none"
            >
              <Audio
                key={preview ? audioSrc : undefined}
                src={audioSrc}
                startFrom={placement.sourceOffsetFrames}
                volume={
                  clip.purpose === "speech"
                    ? clip.gain
                    : (f) =>
                        audioGain(
                          clip,
                          ((f + placement.globalStartFrame) * 1000) / data.fps,
                          data.audio.clips,
                        )
                }
              />
            </Sequence>
          );
        })}
      {preview && <PreviewFrameReady frame={frame} stage={stage} content={data} pendingPrivateMedia={pendingPrivateMedia} />}
      {!preview && <PreparedFrame
        frame={frame}
        capture={prepare ? capture.values : undefined}
      />}
    </AbsoluteFill>
  );
}

/** Actor and scene context contain no omitted response payload. */
function ThinkingFrame({picture, previous, elapsedMs: sourceElapsedMs, reduced}: {
  picture: Extract<ExportCue["picture"], {kind: "thinking"}>;
  previous?: ExportCue;
  elapsedMs: number;
  reduced: boolean;
}) {
  const actor = picture.actor;
  const thought = useSceneThinking();
  const soloStage = useRef<HTMLDivElement>(null);
  const [soloHeight,setSoloHeight] = useState(0);
  useLayoutEffect(() => {
    const element = soloStage.current;
    if (!element || !picture.ballotFraming) return;
    const measure = () => setSoloHeight(element.clientHeight);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [picture]);
  const transformation = picture.transformation;
  if (transformation && sourceElapsedMs < transformation.durationMs)
    return <WerewolfTransformationStage wolves={transformation.wolves} elapsed={sourceElapsedMs} reduced={reduced} />;
  const elapsedMs = sourceElapsedMs - (transformation?.durationMs ?? 0);
  if (picture.chain) return <SafetyChain beat={picture.chain} elapsedMs={elapsedMs} reducedMotion={reduced} />;
  if (picture.nomineeSelection) return <NomineeSelection beat={picture.nomineeSelection} elapsedMs={elapsedMs} reducedMotion={reduced} controlsInset={0} />;
  if (picture.room) return <PortraitRoom paginateLargeCast={picture.room.paginateLargeCast} beat={{kind:"portrait-room",roomNumber:picture.room.number,roomLabel:picture.room.label,
    participants:picture.room.players,speech:{id:actor.id,playerId:actor.id,speaker:actor.name,text:""}}}
    backgroundUrl={picture.room.backgroundUrl} floorPerspective={picture.room.floorPerspective}
    hideSpeech elapsedMs={elapsedMs} readingElapsedMs={elapsedMs} reducedMotion={reduced} controlsInset={0} />;
  if (picture.scene && picture.sceneRoomLabel) return <VisualPresentationFrame fullscreen controlsInset={0}
    beat={{kind:"scene",sceneId:picture.scene.id,roomId:picture.scene.roomId,roomLabel:picture.sceneRoomLabel,speech:null}}
    rooms={[picture.scene]} focusActor={actor} elapsedMs={elapsedMs} reducedMotion={reduced} />;
  if (picture.scene) return <VisualSceneView scene={picture.scene} speech={null}
    focusPlayerId={actor.id} focusActor={actor} elapsedMs={elapsedMs} reducedMotion={reduced} controlsInset={0} fitShortThought={Boolean(transformation)} />;
  if (picture.diaryFraming) return <StandardDiaryThinkingStage actor={actor} elapsedMs={elapsedMs} reducedMotion={reduced} controlsInset={0} />;
  const previousElimination = previous?.picture.kind === "influence" ? extractEliminationCardSpec(previous.picture.beat) : null;
  const outgoingElimination = previousElimination && previousElimination.player.id === actor.id ? previousElimination : null;
  const outgoingEliminationOpacity = outgoingElimination
    ? eliminationHandoffOpacity(0, false, reduced, thought, true)
    : 0;
  return <div ref={soloStage} className="relative flex min-h-0 flex-1 flex-col"><SoloPresentation beat={{kind:"portrait", purpose:"Conversation", player:actor,
    roleLabel:picture.roleLabel, speech:{id:actor.id, playerId:actor.id, speaker:actor.name, text:""}}}
    backgroundUrl={picture.backgroundUrl} reserveSpeechSpace
    hideSpeech elapsedMs={elapsedMs} imageOpacity={1} reducedMotion={reduced} controlsInset={0} topInset={picture.ballotFraming ? voteLedgerInset(soloHeight) : 0}
    renderOverlay={outgoingElimination && outgoingEliminationOpacity > 0 ? (stageHeight) => (
      <EliminationOverlayCard
        eyebrow={outgoingElimination.eyebrow}
        headline={outgoingElimination.headline}
        facts={outgoingElimination.facts}
        controlsInset={0}
        opacity={outgoingEliminationOpacity}
        stageHeight={stageHeight}
        pointerEventsNone
      />
    ) : undefined} /></div>;
}

/** Collect images that contribute visible pixels (plus preload markers only while a scene is still loading). */
function previewStageImages(root: HTMLDivElement | null, includePreloads: boolean): HTMLImageElement[] {
  return Array.from(root?.querySelectorAll("img") ?? []).filter((image) => {
    if (
      !includePreloads &&
      (image.hasAttribute("data-composed-preload") ||
        image.hasAttribute("data-scene-preload") ||
        image.classList.contains("hidden"))
    ) {
      return false;
    }
    return true;
  });
}

/** Cancels pending animation frames on unmount and guards against post-teardown missing globals. */
export function createAnimationFrameWaiter() {
  let cancelled = false;
  let pendingId: number | null = null;
  let settle: (() => void) | null = null;

  const cancel = () => {
    cancelled = true;
    const id = pendingId;
    pendingId = null;
    if (id !== null && typeof globalThis.cancelAnimationFrame === "function") {
      globalThis.cancelAnimationFrame(id);
    }
    const resolve = settle;
    settle = null;
    resolve?.();
  };

  const waitTwoFrames = () =>
    new Promise<void>((resolve) => {
      if (cancelled || typeof globalThis.requestAnimationFrame !== "function") {
        resolve();
        return;
      }
      settle = resolve;
      pendingId = globalThis.requestAnimationFrame(() => {
        pendingId = null;
        if (cancelled || typeof globalThis.requestAnimationFrame !== "function") {
          settle = null;
          resolve();
          return;
        }
        pendingId = globalThis.requestAnimationFrame(() => {
          pendingId = null;
          settle = null;
          resolve();
        });
      });
    });

  return { cancel, waitTwoFrames };
}

/** Player buffers at the requested frame. Stale media completion cannot resume a newer seek. */
function PreviewFrameReady({frame, stage, content, pendingPrivateMedia = false}: {frame: number; stage: RefObject<HTMLDivElement | null>; content: ReplayManifest; pendingPrivateMedia?: boolean}) {
  const {delayPlayback} = useBufferState();
  const [failure, setFailure] = useState<{frame: number; content: ReplayManifest; error: Error} | null>(null);
  useLayoutEffect(() => {
    if (pendingPrivateMedia) {
      const waiting = delayPlayback();
      return () => {waiting.unblock();};
    }
    const hasSceneLoading = Boolean(stage.current?.querySelector("[data-scene-loading]"));
    const currentPictures = previewStageImages(stage.current, hasSceneLoading);
    // Ready frames are sampled immediately so smooth playback never stalls between beats,
    // while scenes still settling preload dimensions (`data-scene-loading`) or undecoded images buffer cleanly.
    if (document.fonts.status === "loaded" && !hasSceneLoading && currentPictures.every(image => image.complete && image.naturalWidth > 0)) return;
    const waiting = delayPlayback();
    const frameWaiter = createAnimationFrameWaiter();
    let active = true;
    void (async () => {
      await document.fonts.ready;
      if (!active) return;
      for (let pass = 0; pass < 2; pass++) {
        const sceneLoading = Boolean(stage.current?.querySelector("[data-scene-loading]"));
        const pictures = previewStageImages(stage.current, sceneLoading);
        await Promise.all(pictures.map(async image => {
          if (image.complete && image.naturalWidth > 0) return;
          image.loading = "eager";
          try {await image.decode();}
          catch (cause) {throw new Error(`Preview image could not load: ${image.currentSrc || image.src}`, {cause});}
        }));
        if (!active) return;
        const stillLoading = Boolean(stage.current?.querySelector("[data-scene-loading]"));
        const visibleReady = previewStageImages(stage.current, stillLoading).every(image => image.complete && image.naturalWidth > 0);
        if (!sceneLoading && !stillLoading && visibleReady) break;
        await frameWaiter.waitTwoFrames();
        if (!active) return;
      }
      if (active) waiting.unblock();
    })().catch(cause => {
      if (!active) return;
      setFailure({frame, content, error: cause instanceof Error ? cause : new Error(String(cause))});
      waiting.unblock();
    });
    return () => {active = false; frameWaiter.cancel(); waiting.unblock();};
  }, [frame, stage, content, delayPlayback, pendingPrivateMedia]);
  if (failure?.frame === frame && failure.content === content) throw failure.error;
  return null;
}
/** Wait for real layout/fonts/images, never for game loading timers. */
function PreparedFrame({
  frame,
  capture,
}: {
  frame: number;
  capture?: {
    layouts: NonNullable<ReplayManifest["layouts"]>;
    pages: NonNullable<ReplayManifest["pages"]>;
  };
}) {
  const [initial] = useState(() => delayRender("Preparing replay stage"));
  const [ready, setReady] = useState<{
    frame: number;
    handle: number;
    json: string;
  } | null>(null);
  useLayoutEffect(() => {
    const handle = delayRender(`Replay layout ${frame}`);
    const frameWaiter = createAnimationFrameWaiter();
    let active = true;
    void (async () => {
      await document.fonts.ready;
      if (!active) return;
      for (let pass = 0; pass < 2; pass++) {
        await Promise.all(
          Array.from(document.images).map((image) => {
            // Responsive scenes keep lazy portraits in hidden fallbacks. Their
            // decode can otherwise wait forever for viewport-driven loading.
            image.loading = "eager";
            return image.decode();
          }),
        );
        if (!active) return;
        await frameWaiter.waitTwoFrames();
        if (!active) return;
      }
      if (active)
        setReady({ frame, handle, json: JSON.stringify(capture ?? {}) });
    })().catch((error) => {
      if (active) cancelRender(error);
    });
    return () => {
      active = false;
      frameWaiter.cancel();
      continueRender(handle);
    };
  }, [frame, capture]);
  useLayoutEffect(() => {
    if (ready?.frame === frame) {
      continueRender(ready.handle);
      continueRender(initial);
    }
  }, [ready, frame, initial]);
  return capture && ready?.frame === frame ? (
    <Artifact filename={`layout-${frame}.json`} content={ready.json} />
  ) : null;
}

function renderOpeningVideo(props: OpeningVideoProps) {return <OpeningExportVideo {...props} />;}
function OpeningExportVideo({src,timeMs}: OpeningVideoProps) {
  const {fps} = useVideoConfig();
  return <Freeze frame={Math.floor(timeMs * fps / 1000)}><OffthreadVideo src={src} muted style={{position:"absolute",inset:0,width:"100%",height:"100%",objectFit:"cover"}} /></Freeze>;
}
