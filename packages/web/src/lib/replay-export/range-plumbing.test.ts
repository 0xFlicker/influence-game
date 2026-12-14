import { expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Phase } from "@influence/engine";
import { assembleProductionCatalog } from "@influence/engine/production-moments";
import { buildInfluenceProductionSources } from "@influence/engine/production-moments/influence-source";
import { stableProductionJson, type ProductionExportDescriptor } from "@influence/engine/production-moments/export";
import type { GameWatchReplayFrame, TranscriptEntry } from "../api";
import { sha256 } from "./assets";
import { audioGain, placeAudioClip, type AudioClip } from "./audio";
import { buildExportCues } from "./cues";
import { orderCloudReplay } from "./cloud";
import { clampPresentationRange, validateManifest, type ReplayManifest } from "./manifest";
import { compilePresentation } from "./presentation";
import { bindInfluenceProductionPresentation } from "./production-presentation";
import { prepareSelectedReplay } from "./prepare-selection";
import { parseTimingProfile, sampleTiming } from "./timing";

test("clampPresentationRange safely bounds cut-level In/Out frames and rejects invalid ranges", () => {
  expect(clampPresentationRange(300)).toEqual({ fromFrame: 0, untilFrame: 300 });
  expect(clampPresentationRange(300, { fromFrame: 30, untilFrame: 120 })).toEqual({ fromFrame: 30, untilFrame: 120 });
  expect(clampPresentationRange(300, { fromFrame: 30, untilFrame: 500 })).toEqual({ fromFrame: 30, untilFrame: 300 });
  expect(clampPresentationRange(300, { fromFrame: 400, untilFrame: 500 })).toEqual({ fromFrame: 299, untilFrame: 300 });
  expect(clampPresentationRange(1, { fromFrame: 0, untilFrame: 99 })).toEqual({ fromFrame: 0, untilFrame: 1 });
  expect(() => clampPresentationRange(0)).toThrow("at least one frame");
  expect(() => clampPresentationRange(300, { fromFrame: -1, untilFrame: 10 })).toThrow("Invalid presentation frame range");
  expect(() => clampPresentationRange(300, { fromFrame: 50, untilFrame: 50 })).toThrow("Invalid presentation frame range");
  expect(() => clampPresentationRange(300, { fromFrame: 60, untilFrame: 50 })).toThrow("Invalid presentation frame range");
});

test("compilePresentation, validateManifest, placeAudioClip, and reverse sampling stay synced across custom frame ranges", async () => {
  const gameId = "range-sync";
  const players = [
    { id: "a", name: "Ada", persona: "", status: "alive" as const, shielded: false },
    { id: "b", name: "Bea", persona: "", status: "alive" as const, shielded: false },
  ];
  const frames: GameWatchReplayFrame[] = [
    { schemaVersion: 3, gameId, slug: gameId, sequence: 1, eventType: "game.phase_entered", timestamp: 10, round: 1, phase: "LOBBY", players, counts: { totalPlayers: 2, alivePlayers: 2, eliminatedPlayers: 0, unknownPlayers: 0 } },
  ];
  const messages: TranscriptEntry[] = [
    { id: 1, entrySequence: 1, firstDurableEventSequence: 1, gameId, round: 1, phase: "LOBBY", scope: "public", speakerPlayerId: "a", fromPlayerId: "a", fromPlayerName: "Ada", toPlayerIds: null, text: "First line with enough words to last several seconds.", timestamp: 11 },
    { id: 2, entrySequence: 2, firstDurableEventSequence: 1, gameId, round: 1, phase: "LOBBY", scope: "public", speakerPlayerId: "b", fromPlayerId: "b", fromPlayerName: "Bea", toPlayerIds: null, text: "Second line continuing after the cut-in point.", timestamp: 12 },
  ];
  const source = { kind: "influence" as const, projectionVersion: 11 as const, game: { id: gameId, slug: gameId, status: "completed" as const, gameKernel: "classic" as const, players }, messages, frames, thoughts: {}, visual: { enabled: false, status: null, portraits: {}, scenes: [] } };
  const catalog = assembleProductionCatalog({ gameId, gameKind: "influence", audience: "public", sources: buildInfluenceProductionSources({ gameId, gameKernel: "classic", transcripts: messages, frames }) });
  const bound = await bindInfluenceProductionPresentation({ source, catalog, thoughts: [] });
  const speechMoments = bound.filter((m) => m.segments[0]?.speech?.speakerId);
  expect(speechMoments).toHaveLength(2);

  const speechAssets = {
    "assets/voice-1": { path: "assets/voice-1", sha256: "a".repeat(64), mediaType: "audio" as const, durationMs: 3000 },
    "assets/voice-2": { path: "assets/voice-2", sha256: "b".repeat(64), mediaType: "audio" as const, durationMs: 2500 },
    "assets/score": { path: "assets/score", sha256: "c".repeat(64), mediaType: "audio" as const, durationMs: 30000 },
  };
  const withMedia = speechMoments.map((m, idx) => ({
    ...m,
    segments: m.segments.map((cue) => ({
      ...cue,
      music: { key: "bed", title: "Bed", src: "assets/score", repeat: true, continueAtEnd: false },
      timing: { ...cue.timing, recording: { assetId: idx === 0 ? "assets/voice-1" : "assets/voice-2", durationMs: idx === 0 ? 3000 : 2500 } },
    })),
  }));
  const selectedIds = withMedia.map((m) => m.id);
  const fps = 30;

  // Without range: compiled.range is omitted for backward compatibility.
  const full = compilePresentation({ source: withMedia, selectedIds, profile: parseTimingProfile({ ending: { holdMs: 0 } }), fps, assets: speechAssets, music: true, volume: 0.3 });
  expect(full.range).toBeUndefined();
  const totalFrames = Math.ceil((full.audio.durationMs * fps) / 1000);

  // Mid-recording range: starts halfway through voice-1 and stops midway through voice-2.
  const voice1 = full.audio.clips.find((c) => c.asset === "assets/voice-1")!;
  const voice2 = full.audio.clips.find((c) => c.asset === "assets/voice-2")!;
  const fromFrame = Math.floor(((voice1.startMs + 1000) * fps) / 1000);
  const untilFrame = Math.ceil(((voice2.startMs + 1200) * fps) / 1000);
  const ranged = compilePresentation({
    source: withMedia,
    selectedIds,
    profile: parseTimingProfile({ ending: { holdMs: 0 } }),
    fps,
    assets: speechAssets,
    music: true,
    volume: 0.3,
    range: { fromFrame, untilFrame },
  });
  expect(ranged.range).toEqual({ fromFrame, untilFrame });

  // Overshooting range clamps cleanly to totalFrames.
  const clamped = compilePresentation({
    source: withMedia,
    selectedIds,
    profile: parseTimingProfile({ ending: { holdMs: 0 } }),
    fps,
    assets: speechAssets,
    music: true,
    volume: 0.3,
    range: { fromFrame, untilFrame: totalFrames + 500 },
  });
  expect(clamped.range).toEqual({ fromFrame, untilFrame: totalFrames });

  // Verify placeAudioClip and audioGain sync on trimmed speech and score.
  const v1Placement = placeAudioClip(voice1, ranged.range!, fps)!;
  expect(v1Placement.fromFrame).toBe(0);
  expect(v1Placement.globalStartFrame).toBe(fromFrame);
  expect(v1Placement.sourceOffsetFrames).toBe(fromFrame - Math.floor((voice1.startMs * fps) / 1000));
  expect(v1Placement.durationInFrames).toBe(Math.ceil((voice1.endMs * fps) / 1000) - fromFrame);

  const v2Placement = placeAudioClip(voice2, ranged.range!, fps)!;
  expect(v2Placement.fromFrame).toBe(Math.floor((voice2.startMs * fps) / 1000) - fromFrame);
  expect(v2Placement.sourceOffsetFrames).toBe(0);
  expect(v2Placement.durationInFrames).toBe(untilFrame - Math.floor((voice2.startMs * fps) / 1000));

  const scoreClip: AudioClip = full.audio.clips.find((c) => c.purpose === "music")!;
  const scorePlacement = placeAudioClip(scoreClip, ranged.range!, fps)!;
  expect(scorePlacement).toEqual({
    fromFrame: 0,
    durationInFrames: untilFrame - fromFrame,
    sourceOffsetFrames: fromFrame,
    globalStartFrame: fromFrame,
  });

  // Forward vs reverse sampling produce identical elapsedMs and audio gain at every frame.
  const localFrames = [0, 15, Math.floor((untilFrame - fromFrame) / 2), untilFrame - fromFrame - 1];
  const sampleAt = (localFrame: number) => {
    const timeMs = ((localFrame + fromFrame) * 1000) / fps;
    const cueIndex = ranged.timeline.findLastIndex((t) => t.startMs <= timeMs);
    return {
      cueIndex,
      timing: sampleTiming(ranged.timeline[cueIndex]!, timeMs),
      gain: audioGain(scoreClip, timeMs, ranged.audio.clips),
    };
  };
  const forward = localFrames.map(sampleAt);
  const reverse = [...localFrames].reverse().map(sampleAt).reverse();
  expect(reverse).toEqual(forward);

  // validateManifest validates manifest.range strictly.
  const manifest: ReplayManifest = {
    schema: "house.replay-export",
    version: 2,
    game: { id: gameId, slug: gameId, kind: "influence" },
    width: 640,
    height: 360,
    fps,
    reducedMotion: false,
    thinking: false,
    profile: parseTimingProfile({ ending: { holdMs: 0 } }),
    cues: ranged.cues.map((c) => ({ ...c, music: c.music ? { ...c.music, src: "assets/score" } : null })),
    timeline: ranged.timeline,
    audio: ranged.audio,
    assets: speechAssets,
    staticFiles: {},
    boundary: {},
    range: ranged.range!,
    revision: "fixture",
    dirty: false,
  };
  expect(() => validateManifest(manifest)).not.toThrow();
  expect(() => validateManifest({ ...manifest, range: { fromFrame: 0, untilFrame: totalFrames + 1 } })).toThrow("frame range");
  expect(() => validateManifest({ ...manifest, range: { fromFrame: 10, untilFrame: 10 } })).toThrow("frame range");
  expect(() => validateManifest({ ...manifest, range: { fromFrame: -1, untilFrame: 10 } })).toThrow("frame range");
});

test("prepareSelectedReplay plumbs and clamps descriptor.settings.range and orderCloudReplay verifies range parity", async () => {
  const gameId = "range-worker-prep";
  const players = [{ id: "a", name: "Ada", persona: "", status: "alive" as const, shielded: false }];
  const frames: GameWatchReplayFrame[] = [
    { schemaVersion: 3, gameId, slug: gameId, sequence: 1, eventType: "game.phase_entered", timestamp: 10, round: 1, phase: "LOBBY", players, counts: { totalPlayers: 1, alivePlayers: 1, eliminatedPlayers: 0, unknownPlayers: 0 } },
  ];
  const messages: TranscriptEntry[] = [
    { id: 1, entrySequence: 1, firstDurableEventSequence: 1, gameId, round: 1, phase: "LOBBY", scope: "public", speakerPlayerId: "a", fromPlayerId: "a", fromPlayerName: "Ada", toPlayerIds: null, text: "Testing cut-level range clamping in prepareSelectedReplay.", timestamp: 11 },
  ];
  const sources = buildInfluenceProductionSources({ gameId, gameKernel: "classic", transcripts: messages, frames });
  const catalog = assembleProductionCatalog({ gameId, gameKind: "influence", audience: "public", sources });
  const speechMoment = catalog.moments.find((m) => m.kind === "speech")!;
  const sourceHash = `sha256:${sha256("fixture-source")}`;
  const snapshot = {
    gameId,
    gameKind: "influence" as const,
    audience: "public" as const,
    thinking: false,
    projectionVersion: 11 as const,
    throughEventSequence: 1,
    publicationCutoff: "2026-12-13T00:00:00Z",
    sourceHash,
  };
  const body = {
    schema: "house.production-selection" as const,
    version: 1 as const,
    gameId,
    gameKind: "influence" as const,
    audience: "public" as const,
    sourceSnapshot: snapshot,
    selection: { mode: "ids" as const, thinking: false, ids: [speechMoment.id] },
    momentIds: [speechMoment.id],
    annotations: [],
    recordings: [],
    settings: {
      width: 640,
      height: 360,
      fps: 30,
      reducedMotion: false,
      music: false,
      volume: 0.3,
      profile: parseTimingProfile({ ending: { holdMs: 0 } }),
      range: { fromFrame: 12, untilFrame: 999_999 },
    },
    copy: {},
  };
  const descriptor: ProductionExportDescriptor = {
    ...body,
    hash: `sha256:${sha256(stableProductionJson(body))}`,
  };
  const page = {
    snapshot,
    status: "completed" as const,
    catalog,
    annotations: [],
    game: { id: gameId, slug: gameId, status: "completed" as const, gameKernel: "classic" as const, players },
    messages,
    frames,
    visual: { enabled: false, status: null, portraits: {}, scenes: [] },
    acceptedThoughts: [],
    nextSequence: null,
    nextMessageOffset: null,
    nextCatalogOffset: null,
    nextThoughtOffset: null,
    nextVisualOffset: null,
    totalFrames: 1,
    totalMessages: 1,
    totalMoments: catalog.moments.length,
    totalThoughts: 0,
    totalScenes: 0,
  };

  const dir = await mkdtemp(join(tmpdir(), "range-prep-"));
  const previousPackaged = process.env.INFLUENCE_RENDER_CONFIG_PACKAGED;
  const previousSha = process.env.GIT_SHA;
  process.env.INFLUENCE_RENDER_CONFIG_PACKAGED = "1";
  process.env.GIT_SHA = "0123456789abcdef0123456789abcdef01234567";
  try {
    const webRoot = join(import.meta.dir, "../../..");
    const manifest = await prepareSelectedReplay(
      { descriptor, source: page, audio: null, requestHash: `sha256:${sha256("request")}` },
      dir,
      webRoot,
      new URL("http://127.0.0.1:3000"),
      new AbortController().signal,
      fetch,
    );
    const totalFrames = Math.ceil((manifest.audio.durationMs * manifest.fps) / 1000);
    expect(manifest.range).toEqual({ fromFrame: 12, untilFrame: totalFrames });
    expect(manifest.range.fromFrame).toBeLessThan(manifest.range.untilFrame);
    expect(() => validateManifest(manifest)).not.toThrow();

    // Tampering manifest.range fails orderCloudReplay before any network call.
    await writeFile(join(dir, "manifest.json"), JSON.stringify({ ...manifest, range: { fromFrame: 0, untilFrame: totalFrames } }));
    await expect(
      orderCloudReplay({
        api: new URL("http://127.0.0.1:3000"),
        token: "test",
        descriptor,
        bundleDir: dir,
        requestKey: "req-1",
        signal: new AbortController().signal,
      }),
    ).rejects.toThrow("frame range");
  } finally {
    if (previousPackaged === undefined) delete process.env.INFLUENCE_RENDER_CONFIG_PACKAGED;
    else process.env.INFLUENCE_RENDER_CONFIG_PACKAGED = previousPackaged;
    if (previousSha === undefined) delete process.env.GIT_SHA;
    else process.env.GIT_SHA = previousSha;
    await rm(dir, { recursive: true, force: true });
  }
});

test("buildExportCues exposes deterministic Diary Room highlight boundaries", () => {
  const cues = buildExportCues({
    kind: "influence",
    projectionVersion: 12,
    game: { id: "g", slug: "g", status: "completed", gameKernel: "classic", players: [{ id: "a", name: "Ada", persona: "", status: "alive", shielded: false }] },
    frames: [],
    messages: [{
      id: 1,
      gameId: "g",
      round: 1,
      phase: "DIARY_ROOM",
      scope: "system",
      dialogueKind: "system_announcement",
      speakerPlayerId: "a",
      fromPlayerId: "a",
      fromPlayerName: "Ada",
      toPlayerIds: null,
      text: "Solo diary line.",
      timestamp: 1,
      diaryHighlight: { highlightId: "diary:1:LOBBY:a:1", role: "answer", playerId: "a", precedingPhase: Phase.LOBBY, exchangeIndex: 1 },
    }],
    thoughts: {},
    visual: { enabled: false, status: null, portraits: {}, scenes: [] },
  });
  expect(cues.some((c) => c.picture.kind === "influence" && c.picture.beat?.kind === "diary-highlight")).toBe(true);
});
