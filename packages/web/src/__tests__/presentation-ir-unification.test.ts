import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { createFormatKernelViewerScenario } from "@influence/engine/fixtures/format-kernel-viewer";
import { completedCurrentWerewolfFixture } from "@influence/engine/fixtures/werewolf-results";
import { projectWerewolfWatch } from "@influence/engine/werewolf/watch";
import { assembleProductionCatalog } from "@influence/engine/production-moments";
import {
  PRESENTATION_IR_VERSION,
  resolveCanonicalCueBodyText,
  resolveCanonicalCueSpeaker,
  validateCanonicalPresentationCueIR,
} from "@influence/engine/presentation-ir";
import type { GameWatchReplayFrame } from "../lib/api";
import type { PuzzlerSource } from "../lib/puzzler-api";
import { bindPuzzlerProductionPresentation } from "../lib/production-studio";
import {
  buildPuzzlerExportCues,
  buildPuzzlerReplayManifest,
} from "../components/games/puzzler/puzzler-cues";
import type { CachedAsset } from "../lib/replay-export/assets";
import { compileAudio } from "../lib/replay-export/audio";
import { buildExportCues, type ExportCue } from "../lib/replay-export/cues";
import { attachCueRecording, recordingIdentity } from "../lib/replay-export/generated-audio";
import { validateManifest, type ReplayManifest } from "../lib/replay-export/manifest";
import { compilePresentation, thinkingSegment } from "../lib/replay-export/presentation";
import {
  compileExportCueIR,
  hasPuzzlerPublicPrivateEvidence,
  hasWerewolfCueMysteryPrivateEvidence,
  resolveExportCueIR,
  withCanonicalIR,
} from "../lib/replay-export/presentation-ir";
import {
  assertMysteryWindow,
  hasWerewolfMysteryPrivateEvidence,
} from "../lib/replay-export/source";
import {
  compileTiming,
  parseTimingProfile,
  sampleTiming,
} from "../lib/replay-export/timing";

const FROZEN_ROOM_ASSETS: Record<string, CachedAsset> = {
  "assets/room.png": {
    path: "assets/room.png",
    sha256: "a".repeat(64),
    mediaType: "image",
    width: 1280,
    height: 720,
  },
};

function freezeCueUrls<T>(value: T): T {
  const walk = (item: unknown, key = "", parent = ""): unknown => {
    if (
      typeof item === "string" &&
      (/url$|^src$/i.test(key) ||
        /wolfForms|portraits|fullBodies|fullBodyReferences/.test(parent)) &&
      item &&
      !item.startsWith("assets/")
    ) {
      return "assets/room.png";
    }
    if (Array.isArray(item)) return item.map((child) => walk(child, key, parent));
    if (item && typeof item === "object") {
      return Object.fromEntries(
        Object.entries(item).map(([name, child]) => [name, walk(child, name, key)]),
      );
    }
    return item;
  };
  return walk(value) as T;
}

function buildTestManifest(input: {
  game: ReplayManifest["game"];
  cues: ExportCue[];
  thinking?: boolean;
  stripIr?: boolean;
}): ReplayManifest {
  const frozenCues = freezeCueUrls(input.cues).map((cue) => {
    const base = { ...cue, music: null };
    if (input.stripIr) {
      const stripped = { ...base };
      delete stripped.ir;
      return stripped;
    }
    return withCanonicalIR(base);
  });
  const profile = parseTimingProfile(undefined);
  const fps = 30;
  const timeline = compileTiming(
    frozenCues.map((cue) => cue.timing),
    profile,
    fps,
  );
  const audio = compileAudio(frozenCues, timeline, FROZEN_ROOM_ASSETS, profile, false, 0.25);
  const totalFrames = Math.max(1, Math.ceil((audio.durationMs * fps) / 1000));
  return {
    schema: "house.replay-export",
    version: 2,
    game: input.game,
    width: 1280,
    height: 720,
    fps,
    reducedMotion: false,
    thinking: input.thinking ?? false,
    profile,
    cues: frozenCues,
    timeline,
    assets: { ...FROZEN_ROOM_ASSETS },
    staticFiles: {},
    boundary: {},
    audio,
    range: { fromFrame: 0, untilFrame: totalFrames },
    revision: "test-rev",
    dirty: false,
  };
}

function createPuzzlerSource(
  audience: "public" | "combined",
  options?: { restrictedConversation?: boolean; includePlay?: boolean },
): PuzzlerSource {
  const convParticipants = options?.restrictedConversation ? ["p1"] : ["p1", "p2"];
  return {
    gameId: `puzzler-ir-${audience}`,
    versionDigest: `sha256:${"1".repeat(64)}`,
    rendererDigest: `sha256:${"2".repeat(64)}`,
    sourceDigest: `sha256:${"3".repeat(64)}`,
    status: "completed",
    audience: { kind: audience },
    seats: [
      { id: "p1", name: "Aria", avatarUrl: null, fullBodyReferenceUrl: null, headPosition: null, portraitCrop: null },
      { id: "p2", name: "Bram", avatarUrl: null, fullBodyReferenceUrl: null, headPosition: null, portraitCrop: null },
    ],
    assets: [],
    moments: [
      {
        id: "event-1-1",
        ordinal: 1,
        scene: {
          kind: "rules",
          title: "Signal Auction",
          rules: ["Bid secretly for priority."],
        },
      },
      {
        id: "event-2-1",
        ordinal: 2,
        scene: { kind: "conversation", title: "Opening Table" },
        speech: {
          speakerId: "p1",
          previousSpeakerId: null,
          channelKind: options?.restrictedConversation ? "whisper" : "lobby",
          participants: convParticipants,
          text: "I am committing a measured opening bid.",
          addressedPlayerId: null,
          replyToPlayerId: null,
        },
        ...(audience === "combined"
          ? {
              thinking: {
                actorId: "p1",
                text: "Keep reserve tokens hidden for round two.",
              },
            }
          : {}),
      },
      ...(options?.includePlay
        ? [
            {
              id: "event-2-5",
              ordinal: 3,
              scene: {
                kind: "play" as const,
                title: "Turn 1",
                actorId: "p2",
                action: "Bid 3",
                text: "Bram commits 3 tokens.",
              },
              ...(audience === "combined"
                ? {
                    thinking: {
                      actorId: "p2",
                      text: "Force Aria to overpay on the second round.",
                    },
                  }
                : {}),
            },
          ]
        : []),
      {
        id: "event-3-1",
        ordinal: options?.includePlay ? 4 : 3,
        scene: { kind: "results", title: "Final Standings" },
        result: {
          orderedPlayerIds: ["p1", "p2"],
          outcome: { kind: "ranking", orderedPlayerIds: ["p1", "p2"] },
        },
      },
    ],
  };
}

function createInfluenceFormatCues() {
  const formatFixture = createFormatKernelViewerScenario("safety_bounce_tie");
  const players = formatFixture.roster.map((player) => ({
    ...player,
    persona: "",
    status: "alive" as const,
    shielded: false,
    avatarUrl: "/avatars/personas/strategic.png",
  }));
  const frames: GameWatchReplayFrame[] = formatFixture.decisions.map((event) => ({
    schemaVersion: 3,
    gameId: "inf-ir-1",
    slug: "inf-ir-1",
    sequence: event.sequence,
    eventType: event.type,
    timestamp: Date.parse(event.timestamp),
    round: event.round,
    phase: event.phase ?? "INIT",
    players,
    viewerDecisionEvent: event,
    counts: {
      totalPlayers: players.length,
      alivePlayers: players.length,
      eliminatedPlayers: 0,
      unknownPlayers: 0,
    },
  }));
  return {
    players,
    cues: buildExportCues({
      kind: "influence",
      game: { id: "inf-ir-1", slug: "inf-ir-1", status: "completed", gameKernel: "format", players },
      messages: [
        {
          id: 101,
          gameId: "inf-ir-1",
          entrySequence: (formatFixture.decisions[0]?.sequence ?? 1) + 1,
          round: 1,
          phase: "FORMAT_MINGLE",
          scope: "public",
          fromPlayerId: players[0]!.id,
          fromPlayerName: players[0]!.name,
          toPlayerIds: null,
          text: "Let us compare notes before the vote.",
          timestamp: Date.parse(formatFixture.decisions[0]?.timestamp ?? "2026-01-01T00:00:00Z") + 500,
        },
      ],
      frames,
      thoughts: {},
      visual: { enabled: false, status: null, portraits: {}, scenes: [] },
    }),
  };
}

function createInfluenceClassicCues() {
  const { players } = createInfluenceFormatCues();
  return buildExportCues({
    kind: "influence",
    game: { id: "inf-classic-1", slug: "inf-classic-1", status: "completed", gameKernel: "classic", players },
    messages: [
      {
        id: 1,
        gameId: "inf-classic-1",
        entrySequence: 1,
        round: 1,
        phase: "INTRODUCTION",
        scope: "public",
        fromPlayerId: players[0]!.id,
        fromPlayerName: players[0]!.name,
        toPlayerIds: null,
        text: "Glad to be in the House.",
        timestamp: 1_700_000_000_000,
      },
    ],
    frames: [],
    thoughts: {},
    visual: { enabled: false, status: null, portraits: {}, scenes: [] },
  });
}

async function createWerewolfData(audience: "mystery" | "omniscient") {
  const wwEvents = await completedCurrentWerewolfFixture("ww-ir-1", 11);
  const windows = [];
  let fromCursor = 1;
  while (true) {
    const projected = projectWerewolfWatch(wwEvents, audience, fromCursor, 64);
    windows.push({
      ...projected,
      moments: projected.moments.map(({ staging: _staging, ...moment }) => {
        void _staging;
        return moment;
      }),
      slug: `ww-ir-${audience}`,
      status: "completed",
      audience,
      publicationCutoff: "fixture",
      media: {},
    });
    if (projected.throughCursor >= projected.latestCursor || projected.moments.length === 0) break;
    fromCursor = projected.throughCursor + 1;
  }
  const cues = buildExportCues({
    kind: "werewolf",
    title: `Werewolf ${audience}`,
    windows,
    thoughts: [],
  });
  return { window: windows[0]!, cues };
}

function collectSourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    const stat = statSync(full);
    if (stat.isDirectory()) {
      out.push(...collectSourceFiles(full));
    } else if (/\.(ts|tsx)$/.test(entry) && !entry.includes(".test.")) {
      out.push(full);
    }
  }
  return out;
}

describe("Canonical Presentation & Cue IR unification", () => {
  test("compiles Influence (classic + format), Werewolf (Mystery & Omniscient), and Puzzler (public & combined) to one valid IR contract", async () => {
    const { cues: influenceCues } = createInfluenceFormatCues();
    expect(influenceCues.length).toBeGreaterThan(0);
    for (const cue of influenceCues) {
      expect(cue.ir?.version).toBe(PRESENTATION_IR_VERSION);
      const ir = resolveExportCueIR(cue);
      validateCanonicalPresentationCueIR(ir, { gameKind: "influence", disallowPrivate: false });
      expect(ir.anchor.canonicalKey.startsWith("influence:")).toBe(true);
      expect(ir.chrome.showHeaderBar).toBe(ir.stageKind !== "opening");
    }

    const classicCues = createInfluenceClassicCues();
    expect(classicCues.length).toBeGreaterThan(0);
    for (const cue of classicCues) {
      expect(cue.ir?.version).toBe(PRESENTATION_IR_VERSION);
      validateCanonicalPresentationCueIR(resolveExportCueIR(cue), {
        gameKind: "influence",
        disallowPrivate: false,
      });
    }

    for (const audience of ["mystery", "omniscient"] as const) {
      const { cues: wwCues } = await createWerewolfData(audience);
      expect(wwCues.length).toBeGreaterThan(0);
      for (const cue of wwCues) {
        expect(cue.ir?.version).toBe(PRESENTATION_IR_VERSION);
        const ir = resolveExportCueIR(cue);
        validateCanonicalPresentationCueIR(ir, {
          gameKind: "werewolf",
          disallowPrivate: audience === "mystery",
        });
        expect(ir.anchor.canonicalKey.startsWith("werewolf:")).toBe(true);
      }
    }

    for (const audience of ["public", "combined"] as const) {
      const source = createPuzzlerSource(audience);
      const built = buildPuzzlerReplayManifest(source, {
        width: 1280,
        height: 720,
        fps: 30,
        thinking: audience === "combined",
        music: false,
        fallbackBackgroundUrl: "assets/room.png",
        assets: FROZEN_ROOM_ASSETS,
      });
      expect(() => validateManifest(built.manifest)).not.toThrow();
      for (const cue of built.manifest.cues) {
        expect(cue.ir?.version).toBe(PRESENTATION_IR_VERSION);
        const ir = resolveExportCueIR(cue);
        validateCanonicalPresentationCueIR(ir, {
          gameKind: "puzzler",
          disallowPrivate: audience === "public",
        });
        expect(ir.anchor.canonicalKey.startsWith("puzzler:")).toBe(true);
      }
    }

    // Studio Puzzler binding unifies speaker, body, and recordingIdentity across narrator/thinking/speech
    const combinedSource = createPuzzlerSource("combined");
    const catalog = assembleProductionCatalog({
      gameId: combinedSource.gameId,
      gameKind: "puzzler",
      audience: "omniscient",
      sources: [
        { kind: "puzzler-moment", momentId: "event-1-1", eventSequence: 1, momentKind: "rules", order: { anchor: 1, offset: 1 } },
        {
          kind: "puzzler-moment",
          momentId: "event-2-1",
          eventSequence: 2,
          momentKind: "conversation",
          order: { anchor: 2, offset: 2 },
          actorId: "p1",
          thinking: "Keep reserve tokens hidden for round two.",
          defaultThinking: true,
        },
        { kind: "puzzler-moment", momentId: "event-3-1", eventSequence: 3, momentKind: "results", order: { anchor: 3, offset: 3 } },
      ],
    });
    const bound = bindPuzzlerProductionPresentation(combinedSource, catalog, "auto");
    const speakers = bound.map((m) => resolveCanonicalCueSpeaker(resolveExportCueIR(m.segments[0]!)));
    expect(speakers).toEqual(["The House", "Aria", "Aria", "The House"]);
    const bodies = bound.map((m) => resolveCanonicalCueBodyText(resolveExportCueIR(m.segments[0]!)));
    expect(bodies[1]).toBe("Keep reserve tokens hidden for round two.");
    expect(bodies[2]).toBe("I am committing a measured opening bid.");
    expect(recordingIdentity(bound[0]!.segments[0]!)?.speakerId).toBeNull();
    expect(recordingIdentity(bound[1]!.segments[0]!)?.speakerId).toBe("p1");
    expect(recordingIdentity(bound[2]!.segments[0]!)?.speakerId).toBe("p1");
  });

  test("C-1: rejects private compiled timeline thoughts, thinking segments, and thinking recordings on clean Public Puzzler and Mystery Werewolf cues", async () => {
    // 1) Public Puzzler manifest with clean cues & clean IR, but polluted timeline
    const publicBuilt = buildPuzzlerReplayManifest(createPuzzlerSource("public"), {
      width: 640,
      height: 360,
      fps: 30,
      thinking: false,
      music: false,
      fallbackBackgroundUrl: "assets/room.png",
      assets: FROZEN_ROOM_ASSETS,
    });
    expect(() => validateManifest(publicBuilt.manifest)).not.toThrow();

    const combinedBuilt = buildPuzzlerReplayManifest(createPuzzlerSource("combined"), {
      width: 640,
      height: 360,
      fps: 30,
      thinking: true,
      music: false,
      fallbackBackgroundUrl: "assets/room.png",
      assets: FROZEN_ROOM_ASSETS,
    });
    const leakedThought = combinedBuilt.manifest.timeline[1]!.thought!;
    expect(leakedThought.text).toContain("Keep reserve tokens");

    // 1a) Polluted timeline.thought alone
    const withLeakedThought: ReplayManifest = {
      ...publicBuilt.manifest,
      timeline: publicBuilt.manifest.timeline.map((t, i) =>
        i === 1 ? { ...t, thought: leakedThought } : t,
      ),
    };
    expect(() => validateManifest(withLeakedThought)).toThrow("timeline contains private thinking");

    // 1b) Polluted timeline.thinkingRecording alone
    const withLeakedRec: ReplayManifest = {
      ...publicBuilt.manifest,
      timeline: publicBuilt.manifest.timeline.map((t, i) =>
        i === 1
          ? {
              ...t,
              thinkingRecording: { assetId: "assets/room.png", durationMs: 1200, startMs: t.startMs },
            }
          : t,
      ),
    };
    expect(() => validateManifest(withLeakedRec)).toThrow("timeline contains private thinking");

    // 1c) Polluted timeline.segments containing kind === "thinking" alone
    const withThinkingSegment: ReplayManifest = {
      ...publicBuilt.manifest,
      timeline: publicBuilt.manifest.timeline.map((t, i) =>
        i === 1
          ? {
              ...t,
              segments: [
                { kind: "thinking", startMs: 0, endMs: 100, sourceStartMs: 0, sourceEndMs: 0 },
                ...t.segments,
              ],
            }
          : t,
      ),
    };
    expect(() => validateManifest(withThinkingSegment)).toThrow("timeline contains private thinking");

    // 2) Mystery Werewolf manifest with clean werewolf cues & clean IR, but polluted timeline
    const { cues: mysteryCues } = await createWerewolfData("mystery");
    const firstWerewolfIdx = mysteryCues.findIndex((c) => c.picture.kind === "werewolf");
    expect(firstWerewolfIdx).toBeGreaterThanOrEqual(0);
    const wwManifest = buildTestManifest({
      game: { id: "ww-ir-mystery", slug: "ww-ir-mystery", kind: "werewolf", audience: "mystery" },
      cues: mysteryCues.slice(firstWerewolfIdx, firstWerewolfIdx + 3),
      thinking: false,
    });
    expect(() => validateManifest(wwManifest)).not.toThrow();

    const wwLeakedThought: ReplayManifest = {
      ...wwManifest,
      timeline: wwManifest.timeline.map((t, i) =>
        i === 1 ? { ...t, thought: leakedThought } : t,
      ),
    };
    expect(() => validateManifest(wwLeakedThought)).toThrow("timeline contains private thinking");

    const wwLeakedRec: ReplayManifest = {
      ...wwManifest,
      timeline: wwManifest.timeline.map((t, i) =>
        i === 1
          ? {
              ...t,
              thinkingRecording: { assetId: "assets/room.png", durationMs: 900, startMs: t.startMs },
            }
          : t,
      ),
    };
    expect(() => validateManifest(wwLeakedRec)).toThrow("timeline contains private thinking");

    const wwLeakedSeg: ReplayManifest = {
      ...wwManifest,
      timeline: wwManifest.timeline.map((t, i) =>
        i === 1
          ? {
              ...t,
              segments: [
                { kind: "thinking", startMs: 0, endMs: 50, sourceStartMs: 0, sourceEndMs: 0 },
                ...t.segments,
              ],
            }
          : t,
      ),
    };
    expect(() => validateManifest(wwLeakedSeg)).toThrow("timeline contains private thinking");

    // 3) Independent audio.clips private thought recording injection on clean Public Puzzler & Mystery Werewolf
    const thoughtVoiceAsset: CachedAsset = {
      path: "assets/private-thought.mp3",
      sha256: "b".repeat(64),
      mediaType: "audio",
      durationMs: 1400,
    };
    const publicVoiceAsset: CachedAsset = {
      path: "assets/public-speech.mp3",
      sha256: "c".repeat(64),
      mediaType: "audio",
      durationMs: 1500,
    };
    const combinedThoughtOnly = buildPuzzlerReplayManifest(createPuzzlerSource("combined"), {
      selectedIds: ["event-2-1:thinking"],
      thinking: false,
      width: 640,
      height: 360,
      fps: 30,
      music: false,
      fallbackBackgroundUrl: "assets/room.png",
      assets: { ...FROZEN_ROOM_ASSETS, "assets/private-thought.mp3": thoughtVoiceAsset },
      audioManifest: {
        clips: {
          "event-2-1:thinking": { assetId: "assets/private-thought.mp3", durationMs: 1400 },
        },
      },
    });
    const privateThoughtAudioClip = combinedThoughtOnly.manifest.audio.clips[0]!;
    expect(privateThoughtAudioClip.purpose).toBe("speech");
    expect(privateThoughtAudioClip.asset).toBe("assets/private-thought.mp3");

    // 3a) Public Puzzler: smuggled thought clip in audio.clips (purpose "speech", "effects", "music", or invalid purpose)
    const publicWithSmuggledSpeech: ReplayManifest = {
      ...publicBuilt.manifest,
      assets: { ...publicBuilt.manifest.assets, "assets/private-thought.mp3": thoughtVoiceAsset },
      audio: {
        ...publicBuilt.manifest.audio,
        clips: [privateThoughtAudioClip],
      },
    };
    expect(() => validateManifest(publicWithSmuggledSpeech)).toThrow("unauthorized speech clip");

    const publicWithSmuggledEffects: ReplayManifest = {
      ...publicWithSmuggledSpeech,
      audio: {
        ...publicBuilt.manifest.audio,
        clips: [{ ...privateThoughtAudioClip, purpose: "effects" }],
      },
    };
    expect(() => validateManifest(publicWithSmuggledEffects)).toThrow("unauthorized effects clip");

    const publicWithSmuggledMusic: ReplayManifest = {
      ...publicWithSmuggledSpeech,
      audio: {
        ...publicBuilt.manifest.audio,
        clips: [{ ...privateThoughtAudioClip, purpose: "music" }],
      },
    };
    expect(() => validateManifest(publicWithSmuggledMusic)).toThrow("unauthorized music clip");

    // 3b) Public Puzzler: unauthorized timeline.recording without matching cue.timing.recording
    const publicWithForgedTimelineRec: ReplayManifest = {
      ...publicBuilt.manifest,
      assets: { ...publicBuilt.manifest.assets, "assets/private-thought.mp3": thoughtVoiceAsset },
      timeline: publicBuilt.manifest.timeline.map((t, i) =>
        i === 1
          ? {
              ...t,
              recording: { assetId: "assets/private-thought.mp3", durationMs: 1400, startMs: t.startMs },
            }
          : t,
      ),
      audio: {
        ...publicBuilt.manifest.audio,
        clips: [
          {
            ...privateThoughtAudioClip,
            startMs: publicBuilt.manifest.timeline[1]!.startMs,
            endMs: publicBuilt.manifest.timeline[1]!.startMs + 1400,
          },
        ],
      },
    };
    expect(() => validateManifest(publicWithForgedTimelineRec)).toThrow("unauthorized recording");

    // 3c) Public Puzzler: legitimate voiced speech clip passes, while shifted/swapped/extra clips fail
    const frozenMusicPaths = {
      rules: "assets/music-rules.mp3",
      conversation: "assets/music-conversation.mp3",
      play: "assets/music-play.mp3",
      results: "assets/music-results.mp3",
    };
    const voicedPublicBuilt = buildPuzzlerReplayManifest(createPuzzlerSource("public"), {
      width: 640,
      height: 360,
      fps: 30,
      thinking: false,
      music: true,
      musicAssetPaths: frozenMusicPaths,
      fallbackBackgroundUrl: "assets/room.png",
      assets: { ...FROZEN_ROOM_ASSETS, "assets/public-speech.mp3": publicVoiceAsset },
      audioManifest: {
        clips: {
          "event-2-1": { assetId: "assets/public-speech.mp3", durationMs: 1500 },
        },
      },
    });
    expect(() => validateManifest(voicedPublicBuilt.manifest)).not.toThrow();

    const voicedPublicShifted: ReplayManifest = {
      ...voicedPublicBuilt.manifest,
      audio: {
        ...voicedPublicBuilt.manifest.audio,
        clips: voicedPublicBuilt.manifest.audio.clips.map((c) =>
          c.purpose === "speech" ? { ...c, startMs: c.startMs + 10, endMs: c.endMs + 10 } : c,
        ),
      },
    };
    expect(() => validateManifest(voicedPublicShifted)).toThrow("does not match authorized speech timeline");

    const voicedPublicSwappedAsset: ReplayManifest = {
      ...voicedPublicBuilt.manifest,
      assets: { ...voicedPublicBuilt.manifest.assets, "assets/private-thought.mp3": thoughtVoiceAsset },
      audio: {
        ...voicedPublicBuilt.manifest.audio,
        clips: voicedPublicBuilt.manifest.audio.clips.map((c) =>
          c.purpose === "speech" ? { ...c, asset: "assets/private-thought.mp3" } : c,
        ),
      },
    };
    expect(() => validateManifest(voicedPublicSwappedAsset)).toThrow("does not match authorized speech timeline");

    const voicedPublicExtraClip: ReplayManifest = {
      ...voicedPublicBuilt.manifest,
      assets: { ...voicedPublicBuilt.manifest.assets, "assets/private-thought.mp3": thoughtVoiceAsset },
      audio: {
        ...voicedPublicBuilt.manifest.audio,
        clips: [...voicedPublicBuilt.manifest.audio.clips, privateThoughtAudioClip],
      },
    };
    expect(() => validateManifest(voicedPublicExtraClip)).toThrow("unauthorized speech clip");

    // 3d) Mystery Werewolf: smuggled thought clip in audio.clips & forged timeline.recording are rejected;
    // legitimate voiced Mystery Werewolf speech clip passes
    const wwWithSmuggledSpeech: ReplayManifest = {
      ...wwManifest,
      assets: { ...wwManifest.assets, "assets/private-thought.mp3": thoughtVoiceAsset },
      audio: {
        ...wwManifest.audio,
        clips: [privateThoughtAudioClip],
      },
    };
    expect(() => validateManifest(wwWithSmuggledSpeech)).toThrow("unauthorized speech clip");

    const wwWithSmuggledEffects: ReplayManifest = {
      ...wwWithSmuggledSpeech,
      audio: {
        ...wwManifest.audio,
        clips: [{ ...privateThoughtAudioClip, purpose: "effects" }],
      },
    };
    expect(() => validateManifest(wwWithSmuggledEffects)).toThrow("unauthorized effects clip");

    const wwSpokenCue = mysteryCues.find(
      (c) => c.picture.kind === "werewolf" && Boolean(c.timing.speech),
    );
    expect(wwSpokenCue).toBeDefined();
    const wwVoicedCue: ExportCue = withCanonicalIR({
      ...wwSpokenCue!,
      timing: {
        ...wwSpokenCue!.timing,
        recording: { assetId: "assets/public-speech.mp3", durationMs: 1500 },
      },
    });
    const wwVoicedManifest = buildTestManifest({
      game: { id: "ww-ir-mystery-voiced", slug: "ww-ir-mystery-voiced", kind: "werewolf", audience: "mystery" },
      cues: [wwVoicedCue],
      thinking: false,
    });
    wwVoicedManifest.assets["assets/public-speech.mp3"] = publicVoiceAsset;
    expect(() => validateManifest(wwVoicedManifest)).not.toThrow();

    const wwVoicedSwapped: ReplayManifest = {
      ...wwVoicedManifest,
      assets: { ...wwVoicedManifest.assets, "assets/private-thought.mp3": thoughtVoiceAsset },
      audio: {
        ...wwVoicedManifest.audio,
        clips: wwVoicedManifest.audio.clips.map((c) =>
          c.purpose === "speech" ? { ...c, asset: "assets/private-thought.mp3" } : c,
        ),
      },
    };
    expect(() => validateManifest(wwVoicedSwapped)).toThrow("does not match authorized speech timeline");
  });

  test("C-2: Werewolf Mystery privacy predicate rejects every restricted night/role/inventory/cue field independently while preserving post-outcome role reveals", async () => {
    const { window: mysteryWindow, cues: mysteryCues } = await createWerewolfData("mystery");
    const dayCueIndex = mysteryCues.findIndex(
      (cue) =>
        cue.picture.kind === "werewolf" &&
        !cue.picture.cue.moment.snapshot.outcome,
    );
    expect(dayCueIndex).toBeGreaterThanOrEqual(0);
    type WerewolfExportCue = ExportCue & {
      picture: Extract<ExportCue["picture"], { kind: "werewolf" }>;
    };
    const baseCue = mysteryCues[dayCueIndex]! as WerewolfExportCue;
    const baseMoment = baseCue.picture.cue.moment;

    // Confirm clean baseline passes all 3 boundaries
    expect(hasWerewolfMysteryPrivateEvidence(baseMoment)).toBe(false);
    expect(compileExportCueIR(baseCue).containsPrivateEvidence).toBe(false);
    const cleanManifest = buildTestManifest({
      game: { id: "ww-c2", slug: "ww-c2", kind: "werewolf", audience: "mystery" },
      cues: [baseCue],
    });
    expect(() => validateManifest(cleanManifest)).not.toThrow();

    type MomentMutator = (
      moment: typeof baseMoment,
    ) => typeof baseMoment;
    const momentCases: Array<[string, MomentMutator]> = [
      [
        "moment.night",
        (m) => ({ ...m, night: { actions: [], before: m.snapshot } }),
      ],
      [
        "moment.wolfForms",
        (m) => ({ ...m, wolfForms: { [m.snapshot.players[0]!.id]: "assets/room.png" } }),
      ],
      [
        "moment.transformWolfIds",
        (m) => ({ ...m, transformWolfIds: [m.snapshot.players[0]!.id] }),
      ],
      [
        "pack_vote entry",
        (m) => ({
          ...m,
          entry: {
            kind: "pack_vote",
            day: 1,
            result: {
              attempt: 1,
              ballots: [{ voterId: m.snapshot.players[0]!.id, targetId: m.snapshot.players[1]!.id }],
              targetId: m.snapshot.players[1]!.id,
              endReason: "agreed",
            },
          },
        }),
      ],
      [
        "pack speech entry",
        (m) => ({
          ...m,
          entry: {
            kind: "speech",
            day: 1,
            audience: "pack",
            actorId: m.snapshot.players[0]!.id,
            text: "Let us strike tonight.",
            cue: null,
          },
        }),
      ],
      [
        "night attackTargetId",
        (m) => ({
          ...m,
          entry: { kind: "night", day: 1, killedId: null, attackTargetId: m.snapshot.players[1]!.id },
        }),
      ],
      [
        "night protectedId",
        (m) => ({
          ...m,
          entry: { kind: "night", day: 1, killedId: null, protectedId: m.snapshot.players[1]!.id },
        }),
      ],
      [
        "night investigation",
        (m) => ({
          ...m,
          entry: {
            kind: "night",
            day: 1,
            killedId: null,
            investigation: { seerId: m.snapshot.players[0]!.id, targetId: m.snapshot.players[1]!.id, isWolf: true },
          },
        }),
      ],
      [
        "night snipe",
        (m) => ({
          ...m,
          entry: {
            kind: "night",
            day: 1,
            killedId: null,
            snipe: { actorId: m.snapshot.players[0]!.id, targetId: m.snapshot.players[1]!.id, killedId: null, itemId: "snipe" },
          },
        }),
      ],
      [
        "player items",
        (m) => ({
          ...m,
          snapshot: {
            ...m.snapshot,
            players: m.snapshot.players.map((p, idx) =>
              idx === 0 ? { ...p, items: ["snipe"] } : p,
            ),
          },
        }),
      ],
      [
        "pre-outcome player role",
        (m) => ({
          ...m,
          snapshot: {
            ...m.snapshot,
            outcome: null,
            players: m.snapshot.players.map((p, idx) =>
              idx === 0 ? { ...p, role: "werewolf" as const } : p,
            ),
          },
        }),
      ],
    ];

    for (const [label, mutate] of momentCases) {
      const pollutedMoment = mutate(structuredClone(baseMoment));
      expect(hasWerewolfMysteryPrivateEvidence(pollutedMoment), label).toBe(true);
      expect(
        () => assertMysteryWindow({ ...mysteryWindow, moments: [pollutedMoment] }),
        `assertMysteryWindow:${label}`,
      ).toThrow();
      const pollutedCue: ExportCue = {
        ...baseCue,
        picture: {
          ...baseCue.picture,
          cue: { ...baseCue.picture.cue, moment: pollutedMoment },
        },
      };
      expect(compileExportCueIR(pollutedCue).containsPrivateEvidence, `ir:${label}`).toBe(true);
      // Both current-IR and pre-IR (stripped) Mystery manifests must reject
      for (const stripIr of [false, true]) {
        const manifest = buildTestManifest({
          game: { id: "ww-c2", slug: "ww-c2", kind: "werewolf", audience: "mystery" },
          cues: [pollutedCue],
          stripIr,
        });
        expect(() => validateManifest(manifest), `manifest:${label}:strip=${stripIr}`).toThrow();
      }
    }

    // Cue-level omniscient staging fields without moment.night also fail closed
    const cueLevelCases: Array<[string, Partial<typeof baseCue.picture.cue>]> = [
      ["cue.nightAction", { nightAction: { kind: "hunt", wolfIds: [baseMoment.snapshot.players[0]!.id], targetId: baseMoment.snapshot.players[1]!.id } }],
      ["cue.nightDecision", { nightDecision: true }],
      ["cue.transformation", { transformation: { wolfIds: [baseMoment.snapshot.players[0]!.id], durationMs: 800 } }],
    ];
    for (const [label, patch] of cueLevelCases) {
      const pollutedCue: WerewolfExportCue = {
        ...baseCue,
        picture: {
          ...baseCue.picture,
          cue: { ...baseCue.picture.cue, ...patch },
        },
      };
      expect(hasWerewolfCueMysteryPrivateEvidence(pollutedCue.picture.cue), label).toBe(true);
      expect(compileExportCueIR(pollutedCue).containsPrivateEvidence, `ir:${label}`).toBe(true);
      const manifest = buildTestManifest({
        game: { id: "ww-c2", slug: "ww-c2", kind: "werewolf", audience: "mystery" },
        cues: [pollutedCue],
      });
      expect(() => validateManifest(manifest), `manifest:${label}`).toThrow();
    }

    // Legitimate terminal post-outcome role reveal remains allowed in Mystery
    const terminalCue = mysteryCues.find(
      (cue) =>
        cue.picture.kind === "werewolf" &&
        Boolean(cue.picture.cue.moment.snapshot.outcome) &&
        cue.picture.cue.moment.snapshot.players.some((p) => p.role !== undefined),
    ) as WerewolfExportCue | undefined;
    expect(terminalCue).toBeDefined();
    expect(hasWerewolfMysteryPrivateEvidence(terminalCue!.picture.cue.moment)).toBe(false);
    expect(compileExportCueIR(terminalCue!).containsPrivateEvidence).toBe(false);
    expect(() =>
      assertMysteryWindow({ ...mysteryWindow, moments: [terminalCue!.picture.cue.moment] }),
    ).not.toThrow();
    const terminalManifest = buildTestManifest({
      game: { id: "ww-c2-end", slug: "ww-c2-end", kind: "werewolf", audience: "mystery" },
      cues: [terminalCue!],
    });
    expect(() => validateManifest(terminalManifest)).not.toThrow();
  });

  test("C-3: Public Puzzler rejects restricted conversation audiences even with zero thinking while allowing all-seat public speech", () => {
    const restrictedPublicSource = createPuzzlerSource("public", { restrictedConversation: true });
    const restrictedMoment = restrictedPublicSource.moments[1]!;
    expect(restrictedMoment.thinking).toBeUndefined();
    expect(hasPuzzlerPublicPrivateEvidence(restrictedMoment, restrictedPublicSource.seats)).toBe(true);

    const restrictedCues = buildPuzzlerExportCues(restrictedPublicSource, {
      thinking: false,
      fallbackBackgroundUrl: "assets/room.png",
    });
    expect(compileExportCueIR(restrictedCues[1]!).containsPrivateEvidence).toBe(true);

    // Public manifest rejects the restricted conversation (with or without attached IR)
    const restrictedPublicBuilt = buildPuzzlerReplayManifest(restrictedPublicSource, {
      width: 640,
      height: 360,
      fps: 30,
      thinking: false,
      music: false,
      fallbackBackgroundUrl: "assets/room.png",
      assets: FROZEN_ROOM_ASSETS,
    });
    expect(() => validateManifest(restrictedPublicBuilt.manifest)).toThrow(
      "Public Puzzler bundle contains private evidence",
    );

    const preIrRestrictedManifest = buildTestManifest({
      game: { id: "puz-c3", slug: "puz-c3", kind: "puzzler", audience: "public" },
      cues: restrictedCues,
      stripIr: true,
    });
    expect(() => validateManifest(preIrRestrictedManifest)).toThrow("Public Puzzler bundle contains private evidence");

    // Combined audience allows restricted conversations
    const restrictedCombined = buildPuzzlerReplayManifest(
      createPuzzlerSource("combined", { restrictedConversation: true }),
      {
        width: 640,
        height: 360,
        fps: 30,
        thinking: false,
        music: false,
        fallbackBackgroundUrl: "assets/room.png",
        assets: FROZEN_ROOM_ASSETS,
      },
    );
    expect(() => validateManifest(restrictedCombined.manifest)).not.toThrow();

    // Valid all-seat public conversation passes
    const allSeatPublic = buildPuzzlerReplayManifest(createPuzzlerSource("public"), {
      width: 640,
      height: 360,
      fps: 30,
      thinking: false,
      music: false,
      fallbackBackgroundUrl: "assets/room.png",
      assets: FROZEN_ROOM_ASSETS,
    });
    expect(allSeatPublic.manifest.cues[1]!.ir?.containsPrivateEvidence).toBe(false);
    expect(() => validateManifest(allSeatPublic.manifest)).not.toThrow();
  });

  test("C-4: resolveExportCueIR derives fresh IR on same-ID and undefined-ID mutations, and validateManifest rejects stale attached cue.ir", () => {
    const source = createPuzzlerSource("combined");
    const [convCue] = buildPuzzlerExportCues(source, {
      selectedIds: ["event-2-1"],
      thinking: true,
      fallbackBackgroundUrl: "assets/room.png",
    });
    expect(convCue?.ir).toBeDefined();

    // Mutate every IR input while keeping the SAME momentId (leaving stale convCue.ir attached)
    const clearedSpeech: ExportCue = {
      ...convCue!,
      speech: null,
      label: "Updated Header",
      activeFormatId: "vote_bomb",
      timing: { ...convCue!.timing, thinking: "Updated secret plan." },
    };
    const freshIr = resolveExportCueIR(clearedSpeech);
    expect(freshIr.speech).toBeNull();
    expect(freshIr.chrome.headerLabel).toBe("Updated Header");
    expect(freshIr.chrome.activeFormatId).toBe("vote_bomb");
    expect(freshIr.thinking?.text).toBe("Updated secret plan.");
    expect(recordingIdentity(clearedSpeech)).toBeNull();

    // Mutate picture.thoughtOnly with the same momentId
    const mutatedPicture: ExportCue = {
      ...convCue!,
      speech: null,
      picture: {
        ...(convCue!.picture as Extract<ExportCue["picture"], { kind: "puzzler" }>),
        thoughtOnly: true,
      },
    };
    expect(resolveExportCueIR(mutatedPicture).thinking?.standalone).toBe(true);
    expect(resolveExportCueIR(mutatedPicture).audioBinding?.role).toBe("thinking");

    // Mutate a cue whose momentId is undefined (previously matched undefined === undefined!)
    const noIdOriginal = withCanonicalIR({ ...convCue!, momentId: undefined });
    const noIdMutated: ExportCue = {
      ...noIdOriginal,
      label: "Changed Without MomentId",
      speech: {
        messageId: "event-2-1",
        speakerId: "p2",
        speaker: "Bram",
        text: "New spoken line.",
      },
    };
    const noIdIr = resolveExportCueIR(noIdMutated);
    expect(noIdIr.chrome.headerLabel).toBe("Changed Without MomentId");
    expect(noIdIr.speech?.speakerName).toBe("Bram");
    expect(noIdIr.speech?.text).toBe("New spoken line.");
    expect(recordingIdentity(noIdMutated)?.text).toBe("New spoken line.");

    // Manifest validation rejects stale / tampered cue.ir that disagrees with current cue fields
    const built = buildPuzzlerReplayManifest(createPuzzlerSource("public"), {
      width: 640,
      height: 360,
      fps: 30,
      thinking: false,
      music: false,
      fallbackBackgroundUrl: "assets/room.png",
      assets: FROZEN_ROOM_ASSETS,
    });
    const staleManifest: ReplayManifest = {
      ...built.manifest,
      cues: built.manifest.cues.map((cue, index) =>
        index === 1
          ? {
              ...cue,
              label: "Mutated After IR Compilation",
              // Deliberately preserve old cue.ir
              ir: cue.ir,
            }
          : cue,
      ),
    };
    expect(() => validateManifest(staleManifest)).toThrow(
      "Manifest cue IR does not match current cue fields",
    );
  });

  test("C-5 & C-8: Puzzler Studio Source, Studio Selected Cut, and direct export produce identical cues, speechEstablished, IR, timelines, audio schedules, and reverse-seek samples", () => {
    const source = createPuzzlerSource("combined", { includePlay: true });
    const catalog = assembleProductionCatalog({
      gameId: source.gameId,
      gameKind: "puzzler",
      audience: "omniscient",
      sources: [
        { kind: "puzzler-moment", momentId: "event-1-1", eventSequence: 1, momentKind: "rules", order: { anchor: 1, offset: 1 } },
        {
          kind: "puzzler-moment",
          momentId: "event-2-1",
          eventSequence: 2,
          momentKind: "conversation",
          order: { anchor: 2, offset: 2 },
          actorId: "p1",
          thinking: "Keep reserve tokens hidden for round two.",
          defaultThinking: true,
        },
        {
          kind: "puzzler-moment",
          momentId: "event-2-5",
          eventSequence: 3,
          momentKind: "play",
          order: { anchor: 3, offset: 3 },
          actorId: "p2",
          thinking: "Force Aria to overpay on the second round.",
          defaultThinking: true,
        },
        { kind: "puzzler-moment", momentId: "event-3-1", eventSequence: 4, momentKind: "results", order: { anchor: 4, offset: 4 } },
      ],
    });
    const studioBound = bindPuzzlerProductionPresentation(source, catalog, "auto", "assets/room.png");
    const studioById = new Map(studioBound.map((m) => [m.id, m.segments[0]!]));

    // Unbound Studio presentation segments must never carry pre-baked selection-dependent speechEstablished
    expect(studioById.get("event-2-1")?.timing.speechEstablished).toBeUndefined();

    const voiceAssets: Record<string, CachedAsset> = {
      ...FROZEN_ROOM_ASSETS,
      "assets/thought.mp3": { path: "assets/thought.mp3", sha256: "d".repeat(64), mediaType: "audio", durationMs: 1200 },
      "assets/speech.mp3": { path: "assets/speech.mp3", sha256: "e".repeat(64), mediaType: "audio", durationMs: 1800 },
      "assets/narrator.mp3": { path: "assets/narrator.mp3", sha256: "f".repeat(64), mediaType: "audio", durationMs: 1600 },
    };
    const audioManifest = {
      clips: {
        "event-2-1:thinking": { assetId: "assets/thought.mp3", durationMs: 1200 },
        "event-2-1": { assetId: "assets/speech.mp3", durationMs: 1800 },
        "event-2-5:narrator": { assetId: "assets/narrator.mp3", durationMs: 1600 },
      },
    };
    const voicedStudioBound = studioBound.map((moment) => {
      const clip = audioManifest.clips[moment.id as keyof typeof audioManifest.clips];
      if (!clip) return moment;
      const seg = moment.segments[0]!;
      const identity = recordingIdentity(seg);
      expect(identity, `recordingIdentity:${moment.id}`).not.toBeNull();
      return {
        ...moment,
        segments: [attachCueRecording(seg, identity!, clip.assetId, clip.durationMs)],
      };
    });

    const profile = parseTimingProfile(undefined);
    const allIds = catalog.moments.map((m) => m.id);
    const sourceNoThinkingIds = catalog.moments.filter((m) => m.kind !== "thinking").map((m) => m.id);

    const cutCases: Array<{
      name: string;
      selectedIds: string[];
      withAudio?: boolean;
      expectSpeechEstablishedAt?: Record<number, boolean>;
    }> = [
      { name: "Studio Source (thinking off)", selectedIds: sourceNoThinkingIds, expectSpeechEstablishedAt: { 1: false } },
      { name: "Studio Source (thinking on)", selectedIds: allIds, expectSpeechEstablishedAt: { 2: true } },
      { name: "thought-only", selectedIds: ["event-2-1:thinking"] },
      { name: "response-only (omitted preceding thought)", selectedIds: ["event-2-1"], expectSpeechEstablishedAt: { 0: false } },
      { name: "response-only voiced", selectedIds: ["event-2-1"], withAudio: true, expectSpeechEstablishedAt: { 0: false } },
      { name: "narrator-only", selectedIds: ["event-2-5:narrator"] },
      { name: "narrator-only voiced", selectedIds: ["event-2-5:narrator"], withAudio: true },
      { name: "adjacent thought + response", selectedIds: ["event-2-1:thinking", "event-2-1"], expectSpeechEstablishedAt: { 1: true } },
      { name: "adjacent thought + response voiced", selectedIds: ["event-2-1:thinking", "event-2-1"], withAudio: true, expectSpeechEstablishedAt: { 1: true } },
      { name: "adjacent play thought + narrator", selectedIds: ["event-2-5:thinking", "event-2-5:narrator"] },
    ];

    for (const cut of cutCases) {
      // Every selected ID MUST exist in Studio's bound catalog (no silent skipping)
      for (const id of cut.selectedIds) {
        expect(studioById.get(id), `${cut.name}:studio-has-${id}`).toBeDefined();
      }

      const studioCompiled = compilePresentation({
        source: cut.withAudio ? voicedStudioBound : studioBound,
        selectedIds: cut.selectedIds,
        profile,
        fps: 30,
        assets: voiceAssets,
        music: false,
      });

      const directBuilt = buildPuzzlerReplayManifest(source, {
        selectedIds: cut.selectedIds,
        thinking: false,
        boardMode: "auto",
        width: 1280,
        height: 720,
        fps: 30,
        profile,
        music: false,
        fallbackBackgroundUrl: "assets/room.png",
        assets: voiceAssets,
        audioManifest: cut.withAudio ? audioManifest : null,
      });
      const directManifest = directBuilt.manifest;
      expect(() => validateManifest(directManifest), `${cut.name}:validate-direct`).not.toThrow();

      expect(studioCompiled.cues.length, `${cut.name}:cue-count`).toBe(cut.selectedIds.length);
      expect(directManifest.cues.length, `${cut.name}:direct-cue-count`).toBe(cut.selectedIds.length);

      const anchors = studioCompiled.cues.map((c) => resolveExportCueIR(c).anchor.canonicalKey);
      expect(new Set(anchors).size, `${cut.name}:unique-anchors`).toBe(anchors.length);

      // Exact segment, boundary, duration, and audio schedule parity between Studio compilePresentation and direct export
      expect(studioCompiled.timeline, `${cut.name}:timeline-parity`).toEqual(directManifest.timeline);
      expect(studioCompiled.audio, `${cut.name}:audio-parity`).toEqual(directManifest.audio);

      if (cut.expectSpeechEstablishedAt) {
        for (const [idxStr, expectedEstablished] of Object.entries(cut.expectSpeechEstablishedAt)) {
          const idx = Number(idxStr);
          expect(
            Boolean(studioCompiled.cues[idx]!.timing.speechEstablished),
            `${cut.name}:studio-speechEstablished[${idx}]`,
          ).toBe(expectedEstablished);
          expect(
            Boolean(directManifest.cues[idx]!.timing.speechEstablished),
            `${cut.name}:direct-speechEstablished[${idx}]`,
          ).toBe(expectedEstablished);
          expect(
            studioCompiled.timeline[idx]!.segments[0]!.kind,
            `${cut.name}:first-segment[${idx}]`,
          ).toBe(expectedEstablished ? "entrance" : "establish");
        }
      }

      for (let i = 0; i < cut.selectedIds.length; i += 1) {
        const id = cut.selectedIds[i]!;
        const studioCue = studioCompiled.cues[i]!;
        const directCue = directManifest.cues[i]!;
        const studioIr = resolveExportCueIR(studioCue);
        const directIr = resolveExportCueIR(directCue);

        expect(studioCue.momentId, `${cut.name}:studio-momentId`).toBe(id);
        expect(directCue.momentId, `${cut.name}:direct-momentId`).toBe(id);
        expect(studioCue.timing.key, `${cut.name}:studio-timingKey`).toBe(id);
        expect(directCue.timing.key, `${cut.name}:direct-timingKey`).toBe(id);
        expect(studioIr, `${cut.name}:ir-parity[${i}]`).toEqual(directIr);
        expect(studioIr.anchor.canonicalKey, `${cut.name}:anchorKey`).toBe(`puzzler:moment:${id}`);

        const expectedSceneId = id.replace(/:(thinking|narrator)$/, "");
        expect(studioCue.source.kind === "puzzler" ? studioCue.source.momentId : null).toBe(expectedSceneId);
        expect(directCue.source.kind === "puzzler" ? directCue.source.momentId : null).toBe(expectedSceneId);
        expect(studioIr.audioBinding?.clipKey, `${cut.name}:clipKey`).toBe(id);
        expect(recordingIdentity(studioCue), `${cut.name}:recordingIdentity`).toEqual(recordingIdentity(directCue));
      }

      // Forward and reverse seeks produce identical sampled outputs across BOTH Studio and direct manifests
      const probeTimes = studioCompiled.timeline.flatMap((t) => [
        t.startMs,
        Math.floor((t.startMs + t.endMs) / 2),
        Math.max(t.startMs, t.endMs - 1),
      ]);
      const sampleAll = (tl: typeof studioCompiled.timeline, times: number[]) =>
        times.map((ms) => {
          const idx = tl.findIndex((item) => ms >= item.startMs && ms < item.endMs);
          return sampleTiming(tl[idx === -1 ? tl.length - 1 : idx]!, ms);
        });
      const studioForward = sampleAll(studioCompiled.timeline, probeTimes);
      const studioReverse = sampleAll(studioCompiled.timeline, [...probeTimes].reverse()).reverse();
      const directForward = sampleAll(directManifest.timeline, probeTimes);
      const directReverse = sampleAll(directManifest.timeline, [...probeTimes].reverse()).reverse();
      expect(studioReverse, `${cut.name}:studio-reverse-seek`).toEqual(studioForward);
      expect(directForward, `${cut.name}:studio-vs-direct-samples`).toEqual(studioForward);
      expect(directReverse, `${cut.name}:direct-reverse-seek`).toEqual(directForward);
    }
  });

  test("C-7: serialized pre-IR historical manifests across Influence (classic & format), Werewolf (Mystery & Omniscient), Puzzler (public & combined), and standalone thinking cues remain valid and derive identical IR", async () => {
    const { cues: formatCues } = createInfluenceFormatCues();
    const classicCues = createInfluenceClassicCues();
    const { cues: wwMystery } = await createWerewolfData("mystery");
    const { cues: wwOmniscient } = await createWerewolfData("omniscient");

    const infSpeechCue = formatCues.find(
      (c) => c.picture.kind === "influence" && Boolean(c.speech?.speakerId),
    );
    const wwSpeechCue = wwOmniscient.find(
      (c) => c.picture.kind === "werewolf" && Boolean(c.speech?.speakerId),
    );
    expect(infSpeechCue).toBeDefined();
    expect(wwSpeechCue).toBeDefined();

    const infThinking = thinkingSegment(
      infSpeechCue!,
      "hist-inf-thought",
      "Historical Influence internal monologue.",
      infSpeechCue!.speech!.speakerId!,
    );
    const wwThinking = thinkingSegment(
      wwSpeechCue!,
      "hist-ww-thought",
      "Historical Werewolf internal deduction.",
      wwSpeechCue!.speech!.speakerId!,
    );

    const puzPublic = buildPuzzlerExportCues(createPuzzlerSource("public"), {
      thinking: false,
      fallbackBackgroundUrl: "assets/room.png",
    });
    const puzCombined = buildPuzzlerExportCues(createPuzzlerSource("combined"), {
      selectedIds: ["event-1-1", "event-2-1:thinking", "event-2-1", "event-3-1"],
      thinking: false,
      fallbackBackgroundUrl: "assets/room.png",
    });

    const historicalCases: Array<{
      name: string;
      game: ReplayManifest["game"];
      cues: ExportCue[];
      thinking: boolean;
    }> = [
      {
        name: "Influence classic",
        game: { id: "hist-inf-classic", slug: "hist-inf-classic", kind: "influence" },
        cues: classicCues,
        thinking: false,
      },
      {
        name: "Influence format + standalone thinking",
        game: { id: "hist-inf-format", slug: "hist-inf-format", kind: "influence" },
        cues: [formatCues[0]!, infThinking, infSpeechCue!],
        thinking: true,
      },
      {
        name: "Werewolf Mystery",
        game: { id: "hist-ww-mystery", slug: "hist-ww-mystery", kind: "werewolf", audience: "mystery" },
        cues: wwMystery.filter((c) => c.picture.kind === "werewolf").slice(0, 4),
        thinking: false,
      },
      {
        name: "Werewolf Omniscient + standalone thinking",
        game: { id: "hist-ww-omni", slug: "hist-ww-omni", kind: "werewolf", audience: "omniscient" },
        cues: [wwOmniscient[0]!, wwThinking, wwSpeechCue!],
        thinking: true,
      },
      {
        name: "Puzzler public",
        game: { id: "hist-puz-public", slug: "hist-puz-public", kind: "puzzler", audience: "public" },
        cues: puzPublic,
        thinking: false,
      },
      {
        name: "Puzzler combined + thought-only",
        game: { id: "hist-puz-combined", slug: "hist-puz-combined", kind: "puzzler", audience: "combined" },
        cues: puzCombined,
        thinking: true,
      },
    ];

    for (const item of historicalCases) {
      const fresh = buildTestManifest({
        game: item.game,
        cues: item.cues,
        thinking: item.thinking,
        stripIr: false,
      });
      const serializedLegacy: ReplayManifest = JSON.parse(
        JSON.stringify(
          buildTestManifest({
            game: item.game,
            cues: item.cues,
            thinking: item.thinking,
            stripIr: true,
          }),
        ),
      );
      expect(serializedLegacy.cues.every((cue) => cue.ir === undefined), item.name).toBe(true);
      expect(() => validateManifest(serializedLegacy), item.name).not.toThrow();

      for (let i = 0; i < fresh.cues.length; i += 1) {
        expect(resolveExportCueIR(serializedLegacy.cues[i]!), `${item.name}[${i}]`).toEqual(
          resolveExportCueIR(fresh.cues[i]!),
        );
      }
    }

    // Frozen actual 44319056^ pre-IR Puzzler selected cut shape:
    // bare scene ID in cue.momentId for BOTH :thinking and :narrator while timing.key carries the catalog suffix.
    const preIrPuzzlerCues = buildPuzzlerExportCues(
      createPuzzlerSource("combined", { includePlay: true }),
      {
        selectedIds: ["event-2-1:thinking", "event-2-1", "event-2-5:thinking", "event-2-5:narrator"],
        thinking: false,
        fallbackBackgroundUrl: "assets/room.png",
      },
    ).map((cue): ExportCue => {
      const clone: ExportCue = {
        ...cue,
        momentId: cue.source.kind === "puzzler" ? cue.source.momentId : cue.momentId,
      };
      delete clone.ir;
      return clone;
    });
    // Verify the fixture faithfully reproduces the legacy 44319056^ bare momentId collision
    expect(preIrPuzzlerCues.map((c) => c.momentId)).toEqual([
      "event-2-1",
      "event-2-1",
      "event-2-5",
      "event-2-5",
    ]);
    expect(preIrPuzzlerCues.map((c) => c.timing.key)).toEqual([
      "event-2-1:thinking",
      "event-2-1",
      "event-2-5:thinking",
      "event-2-5:narrator",
    ]);

    const frozenLegacyPuzzlerManifest: ReplayManifest = JSON.parse(
      JSON.stringify(
        buildTestManifest({
          game: { id: "hist-puz-44319056", slug: "hist-puz-44319056", kind: "puzzler", audience: "combined" },
          cues: preIrPuzzlerCues,
          thinking: true,
          stripIr: true,
        }),
      ),
    );
    expect(() => validateManifest(frozenLegacyPuzzlerManifest)).not.toThrow();

    const resolvedPreIr = frozenLegacyPuzzlerManifest.cues.map((cue) => resolveExportCueIR(cue));
    expect(resolvedPreIr.map((ir) => ir.anchor.canonicalKey)).toEqual([
      "puzzler:moment:event-2-1:thinking",
      "puzzler:moment:event-2-1",
      "puzzler:moment:event-2-5:thinking",
      "puzzler:moment:event-2-5:narrator",
    ]);
    expect(resolvedPreIr.map((ir) => ir.anchor.momentId)).toEqual([
      "event-2-1:thinking",
      "event-2-1",
      "event-2-5:thinking",
      "event-2-5:narrator",
    ]);
    expect(resolvedPreIr.map((ir) => ir.anchor.puzzlerMomentId)).toEqual([
      "event-2-1",
      "event-2-1",
      "event-2-5",
      "event-2-5",
    ]);
    expect(resolvedPreIr.map((ir) => ir.audioBinding?.clipKey)).toEqual([
      "event-2-1:thinking",
      "event-2-1",
      "event-2-5:thinking",
      "event-2-5:narrator",
    ]);
    expect(
      frozenLegacyPuzzlerManifest.cues.map((cue) => recordingIdentity(cue)?.messageId),
    ).toEqual([
      "event-2-1:thinking",
      "event-2-1",
      "event-2-5:thinking",
      "event-2-5:narrator",
    ]);
  });

  test("C-6: legacy classic message-parsing.ts is strictly confined to gated historical components across the entire web source tree", () => {
    const webSrc = resolve(import.meta.dir, "..");
    const importers: string[] = [];
    for (const file of collectSourceFiles(webSrc)) {
      const rel = relative(webSrc, file);
      if (rel === "app/games/[slug]/components/message-parsing.ts") continue;
      const sourceText = readFileSync(file, "utf8");
      if (/from\s+["'][^"']*message-parsing["']/.test(sourceText)) {
        importers.push(rel);
      }
    }
    expect(importers.sort()).toEqual([
      "app/games/[slug]/components/chat-feeds.tsx",
      "app/games/[slug]/components/vote-display.tsx",
    ]);

    // Every importing component must explicitly gate through isLegacyClassicTranscriptEligible
    for (const rel of importers) {
      const sourceText = readFileSync(resolve(webSrc, rel), "utf8");
      expect(sourceText, rel).toContain("isLegacyClassicTranscriptEligible");
    }
  });
});
