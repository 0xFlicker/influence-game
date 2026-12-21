/** Browser fixture uses the same player adapter mounted by watch and both Studio modes. */
import { createRoot } from "react-dom/client";
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { PlayerRef } from "@remotion/player";
import { assembleProductionCatalog, type ProductionSource } from "@influence/engine/production-moments";
import {
  ProductionPreview,
  type ProductionPreviewHandle,
} from "../app/admin/production/production-preview";
import { PuzzlerPlayer, useAuthenticatedPuzzlerAssets } from "../components/games/puzzler/puzzler-player";
import type { PuzzlerBoardMode } from "../components/games/puzzler/puzzler-cues";
import type { PuzzlerSource } from "../lib/puzzler-api";
import { bindPuzzlerProductionPresentation, builtinHouseImageAssets } from "../lib/production-studio";
import { setApiBase } from "../lib/api";
import type { ReplayManifest } from "../lib/replay-export/manifest";
import { compilePresentation } from "../lib/replay-export/presentation";
import { parseTimingProfile } from "../lib/replay-export/timing";
import {
  createPlayerMountProbe,
  type PlayerMountProbe,
  type PlayerMountProbeSnapshot,
} from "./puzzler-mount-probe";

declare global {
  interface Window {
    puzzlerSeek: (frame: number) => void;
    puzzlerReplace: (input: ProofInput) => void;
    puzzlerState: () => {
      frame: number | undefined;
      playing: boolean | undefined;
      visibility: string;
      mount: PlayerMountProbeSnapshot;
    };
  }
}

type ProofMode = "viewer" | "studio-source" | "studio-cut";

type ProofInput = {
  mode?: ProofMode;
  source: PuzzlerSource;
  selectedIds?: string[];
  thinking?: boolean;
  boardMode?: PuzzlerBoardMode;
  width: number;
  height: number;
  apiOrigin: string;
  controls?: boolean;
};

function buildParityCatalog(source: PuzzlerSource) {
  const sources: ProductionSource[] = source.moments.map((moment) => {
    const actorId =
      moment.scene.kind === "conversation"
        ? moment.speech?.speakerId
        : moment.scene.kind === "play"
          ? moment.scene.actorId
          : undefined;
    const thinking = moment.thinking?.text.trim() ? moment.thinking.text : null;
    return {
      kind: "puzzler-moment",
      momentId: moment.id,
      eventSequence: moment.ordinal,
      momentKind: moment.scene.kind,
      order: { anchor: moment.ordinal, offset: moment.ordinal },
      ...(actorId !== undefined ? { actorId } : {}),
      ...(thinking !== null ? { thinking, defaultThinking: true } : {}),
    };
  });
  return assembleProductionCatalog({
    gameId: source.gameId,
    gameKind: "puzzler",
    audience: "omniscient",
    sources,
  });
}

function StudioProofFrame({ input }: { input: ProofInput }) {
  const resolvedSource = useAuthenticatedPuzzlerAssets(input.source);
  const assetsReady = (resolvedSource.assets ?? []).every((asset) => Boolean(asset.url));
  const previewRef = useRef<ProductionPreviewHandle>(null);
  const hostRef = useRef<HTMLDivElement>(null);
  const probeRef = useRef<PlayerMountProbe | null>(null);
  const view = input.mode === "studio-source" ? "source" : "cut";
  const fps = 30;

  useEffect(() => {
    if (!assetsReady || !hostRef.current) return;
    const probe = createPlayerMountProbe(hostRef.current, "[data-preview-frame] > div");
    probeRef.current = probe;
    return () => {
      probe.disconnect();
      if (probeRef.current === probe) probeRef.current = null;
    };
  }, [assetsReady, view]);

  const compiledBundle = useMemo(() => {
    const catalog = buildParityCatalog(resolvedSource);
    const presentation = bindPuzzlerProductionPresentation(
      resolvedSource,
      catalog,
      input.boardMode ?? "auto",
    );
    const selectedIds =
      view === "source"
        ? catalog.moments
            .filter((moment) => Boolean(input.thinking) || moment.kind !== "thinking")
            .map((moment) => moment.id)
        : (input.selectedIds ?? catalog.moments.map((moment) => moment.id));
    const profile = parseTimingProfile({ ending: { holdMs: 1200 } });
    const assets = builtinHouseImageAssets();
    const compiled = compilePresentation({
      source: presentation,
      selectedIds,
      profile,
      fps,
      assets,
      music: false,
    });
    const totalFrames = Math.max(1, Math.ceil((compiled.audio.durationMs * fps) / 1000));
    const base: ReplayManifest = {
      schema: "house.replay-export",
      version: 2,
      game: {
        id: resolvedSource.gameId,
        slug: resolvedSource.gameId,
        kind: "puzzler",
        audience: "omniscient",
      },
      width: input.width,
      height: input.height,
      fps,
      reducedMotion: false,
      thinking: compiled.cues.some(
        (cue) =>
          cue.timing.kind === "thinking" ||
          Boolean(cue.timing.thinking) ||
          (cue.picture.kind === "puzzler" && Boolean(cue.picture.thoughtOnly)),
      ),
      profile,
      cues: compiled.cues.map((cue) => ({ ...cue, music: null })),
      timeline: compiled.timeline,
      assets,
      staticFiles: {},
      boundary: {},
      audio: compiled.audio,
      range: { fromFrame: 0, untilFrame: totalFrames },
      revision: resolvedSource.sourceDigest,
      dirty: false,
    };
    return { presentation, selectedIds, compiled, base };
  }, [resolvedSource, input.boardMode, input.selectedIds, input.thinking, input.width, input.height, view]);

  const readInitialAnchor = useCallback(
    () => ({ momentId: compiledBundle.selectedIds[0]!, offsetMs: 0 }),
    [compiledBundle.selectedIds],
  );
  const noop = useCallback(() => {}, []);
  const keyboardAvailable = useCallback(() => true, []);
  const renderLayout = useCallback((monitor: ReactNode) => monitor, []);
  const playback = useMemo(() => ({ muted: true, volume: 1 }), []);

  useEffect(() => {
    window.puzzlerSeek = (frame: number) => {
      if (!previewRef.current) throw new Error("Studio preview not mounted");
      previewRef.current.seekFrame(frame);
    };
    window.puzzlerState = () => {
      if (!probeRef.current) throw new Error("Studio player mount probe not attached");
      return {
        frame: previewRef.current?.getCurrentFrame(),
        playing: false,
        visibility: document.visibilityState,
        mount: probeRef.current.snapshot(),
      };
    };
  }, []);

  if (!assetsReady) return null;

  const { presentation, selectedIds, compiled, base } = compiledBundle;
  return (
    <div
      ref={hostRef}
      className="puzzler-proof-studio"
      data-puzzler-surface={input.mode}
      data-puzzler-picture="true"
      style={{ width: input.width, height: input.height }}
    >
      <style>{`.puzzler-proof-studio [data-production-preview],.puzzler-proof-studio [aria-label="Playable preview"]{width:100%;height:100%;display:flex;flex-direction:column;min-height:0;padding:0;border:0}
        .puzzler-proof-studio [aria-label="Playable preview"] > :first-child,.puzzler-proof-studio [aria-label="Playable preview"] > :last-child{display:none}
        .puzzler-proof-studio [aria-label="Preview keyboard controls"]{width:100%;height:100%;min-height:0;flex:1;padding:0;border:0;border-radius:0}
        .puzzler-proof-studio [data-preview-frame]{border:0;border-radius:0;box-shadow:none}`}</style>
      <ProductionPreview
        key={view}
        ref={previewRef}
        base={base}
        source={presentation}
        compiled={compiled}
        selectedIds={selectedIds}
        view={view}
        onActiveMomentChange={noop}
        onViewChange={noop}
        emptyLabel="Empty"
        readAnchor={readInitialAnchor}
        onAnchorChange={noop}
        playback={playback}
        onPlaybackChange={noop}
        renderLayout={renderLayout}
        onOpenHints={noop}
        characterShortcuts={false}
        keyboardAvailable={keyboardAvailable}
      />
    </div>
  );
}

function ProofFrame({ initial }: { initial: ProofInput }) {
  const [input, setInput] = useState(initial);
  const ref = useRef<PlayerRef>(null);
  const viewerHostRef = useRef<HTMLDivElement>(null);
  const viewerProbeRef = useRef<PlayerMountProbe | null>(null);
  useEffect(() => {
    window.puzzlerReplace = setInput;
    if (!input.mode || input.mode === "viewer") {
      const host = viewerHostRef.current;
      const probe = host ? createPlayerMountProbe(host, "[data-puzzler-picture] > div") : null;
      viewerProbeRef.current = probe;
      window.puzzlerSeek = (frame) => {
        if (!ref.current) throw new Error("Player not mounted");
        ref.current.seekTo(frame);
      };
      window.puzzlerState = () => {
        if (!viewerProbeRef.current) throw new Error("Viewer player mount probe not attached");
        return {
          frame: ref.current?.getCurrentFrame(),
          playing: ref.current?.isPlaying(),
          visibility: document.visibilityState,
          mount: viewerProbeRef.current.snapshot(),
        };
      };
      return () => {
        probe?.disconnect();
        if (viewerProbeRef.current === probe) viewerProbeRef.current = null;
      };
    }
    return undefined;
  }, [input.mode]);

  if (input.mode === "studio-source" || input.mode === "studio-cut") {
    return <StudioProofFrame input={input} />;
  }

  return (
    <div
      ref={viewerHostRef}
      data-puzzler-surface={new URLSearchParams(location.search).get("surface") ?? "viewer"}
      style={{ width: input.width, height: input.height }}
    >
      <PuzzlerPlayer {...input} audioManifest={null} playerRef={ref} controls={input.controls ?? false} />
    </div>
  );
}

void fetch("/case.json")
  .then((response) => response.json())
  .then((input: ProofInput) => {
    setApiBase(input.apiOrigin);
    localStorage.setItem("influence_session", "synthetic-proof-only");
    createRoot(document.getElementById("root")!).render(<ProofFrame initial={input} />);
  });
