import { describe, expect, test } from "bun:test";
import type { SceneBlock, SceneMoment } from "@influence/engine/competitions/scene";
import { visualSpeechReadingMs } from "@influence/engine/visual-speech";
import type { PuzzlerCastMember, PuzzlerSource } from "../../../lib/puzzler-api";
import { audioGain, MUSIC_FADE_MS } from "../../../lib/replay-export/audio";
import { validateManifest } from "../../../lib/replay-export/manifest";
import { sampleTiming } from "../../../lib/replay-export/timing";
import {
  buildPuzzlerExportCues,
  buildPuzzlerReplayManifest,
  PUZZLER_MUSIC_DURATIONS_MS,
  puzzlerNarratorClipKey,
  puzzlerSpeechClipKey,
  puzzlerThinkingClipKey,
} from "./puzzler-cues";
import { PUZZLER_MUSIC } from "./puzzler-music";

function makeSeats(count: number, longNames = false): PuzzlerCastMember[] {
  return Array.from({ length: count }, (_, idx) => ({
    id: `p${idx + 1}`,
    name: longNames ? `Contestant Number ${idx + 1} Of The Grand Parlor Crossing` : `Player ${idx + 1}`,
    avatarUrl: `assets/avatar-p${idx + 1}.png`,
    fullBodyReferenceUrl: `assets/body-p${idx + 1}.png`,
  }));
}

function makeSource(overrides: Partial<PuzzlerSource> = {}): PuzzlerSource {
  const seats = overrides.seats ?? makeSeats(4);
  const moments: SceneMoment[] = overrides.moments ?? [
    {
      id: "m-rules",
      ordinal: 1,
      scene: { kind: "rules", title: "Vault Gambit", rules: ["Bid secretly.", "Highest valid bid wins."] },
    },
    {
      id: "m-conv",
      ordinal: 2,
      scene: {
        kind: "conversation",
        title: "Parlor",
        context: { kind: "text", text: "Current pot is 12 gold." },
      },
      speech: {
        speakerId: "p1",
        previousSpeakerId: null,
        channelKind: "lobby",
        participants: seats.map((s) => s.id),
        text: "Hold your bid for round two.",
        addressedPlayerId: null,
        replyToPlayerId: null,
      },
      thinking: {
        actorId: "p1",
        text: "If everyone holds back, my low bid steals the vault.",
      },
    },
    {
      id: "m-play",
      ordinal: 3,
      scene: {
        kind: "play",
        title: "Round 1",
        action: "Place Bid",
        actorId: "p2",
        text: "Player 2 placed a sealed bid of 5.",
        main: { kind: "grid", width: 4, height: 4, cells: [{ column: 1, row: 1, ownerId: "p2", highlight: true }] },
      },
      thinking: {
        actorId: "p2",
        text: "Five beats a conservative opening without draining my reserve.",
      },
    },
    {
      id: "m-results",
      ordinal: 4,
      scene: { kind: "results", title: "Final Standings" },
      result: {
        orderedPlayerIds: seats.map((s) => s.id),
        outcome: { kind: "ranking", orderedPlayerIds: seats.map((s) => s.id) },
      },
    },
  ];
  return {
    gameId: "puzzler-game-1",
    versionDigest: `sha256:${"1".repeat(64)}`,
    rendererDigest: `sha256:${"0".repeat(64)}`,
    sourceDigest: `sha256:${"a".repeat(64)}`,
    audience: { kind: "combined" },
    status: "completed",
    seats,
    assets: [
      {
        id: "main_arena",
        role: "background",
        sha256: `sha256:${"b".repeat(64)}`,
        byteLength: 1024,
        mimeType: "image/jpeg",
        width: 1600,
        height: 900,
        provenance: { kind: "library", libraryId: "influence/rooms-v1/lobby" },
        url: "assets/main_arena.jpg",
      },
    ],
    moments,
    ...overrides,
  };
}

describe("puzzler-cues and HouseReplay manifest compilation", () => {
  test("strict spoken message timing depends ONLY on spoken text, never cast size, names, context, or inventory", () => {
    const shortSpeech = "I agree with that plan.";
    const smallSource = makeSource({
      seats: makeSeats(2, false),
      moments: [
        {
          id: "conv-small",
          ordinal: 1,
          scene: { kind: "conversation", title: "Lobby" },
          speech: {
            speakerId: "p1",
            previousSpeakerId: null,
            channelKind: "lobby",
            participants: ["p1", "p2"],
            text: shortSpeech,
            addressedPlayerId: null,
            replyToPlayerId: null,
          },
        },
      ],
    });

    const largeTable: SceneBlock = {
      kind: "table",
      columns: ["Seat", "Tokens", "Route", "Notes"],
      rows: Array.from({ length: 16 }, (_, idx) => [`Row ${idx + 1}`, idx * 3, "North -> East -> South", "Long commentary text"]),
    };
    const bigSeats = makeSeats(8, true);
    const largeSource = makeSource({
      seats: bigSeats,
      moments: [
        {
          id: "conv-large",
          ordinal: 1,
          scene: {
            kind: "conversation",
            title: "Extremely Long Title That Should Never Inflate Spoken Duration",
            context: largeTable,
            inventory: {
              kind: "inventory",
              owners: bigSeats.map((seat) => ({
                playerId: seat.id,
                items: [
                  { label: "Gold Coin", count: 7 },
                  { label: "Red Card", count: 3, appearance: { kind: "card", suit: "red" } },
                ],
              })),
            },
          },
          speech: {
            speakerId: "p1",
            previousSpeakerId: null,
            channelKind: "lobby",
            participants: bigSeats.map((s) => s.id),
            text: shortSpeech,
            addressedPlayerId: "p2",
            replyToPlayerId: "p3",
          },
        },
      ],
    });

    const smallCompiled = buildPuzzlerReplayManifest(smallSource, { width: 1280, height: 720, thinking: false });
    const largeCompiled = buildPuzzlerReplayManifest(largeSource, { width: 1280, height: 720, thinking: false });

    const expectedReadingMs = visualSpeechReadingMs(shortSpeech);
    const smallSpeech = smallCompiled.timeline[0]!.speech!;
    const largeSpeech = largeCompiled.timeline[0]!.speech!;
    expect(smallSpeech.hideAtMs - smallSpeech.readAtMs).toBe(expectedReadingMs);
    expect(largeSpeech.hideAtMs - largeSpeech.readAtMs).toBe(expectedReadingMs);
    expect(smallCompiled.timeline[0]!.endMs).toBe(largeCompiled.timeline[0]!.endMs);
  });

  test("attaches TTS recordings + word alignment, replacing text reading duration and ducking music", () => {
    const source = makeSource();
    const alignment = [
      { textStart: 0, textEnd: 14, startMs: 0, endMs: 1100 },
      { textStart: 15, textEnd: 29, startMs: 1100, endMs: 2450 },
    ];
    const compiled = buildPuzzlerReplayManifest(source, {
      width: 1280,
      height: 720,
      thinking: true,
      music: true,
      musicVolume: 0.4,
      audioManifest: {
        clips: {
          [puzzlerSpeechClipKey("m-conv")]: { assetId: "assets/conv.mp3", durationMs: 2450, alignment },
          [puzzlerThinkingClipKey("m-conv")]: { assetId: "assets/conv-think.mp3", durationMs: 1900 },
          [puzzlerThinkingClipKey("m-play")]: { assetId: "assets/play-think.mp3", durationMs: 2100 },
          [puzzlerNarratorClipKey("m-play")]: { assetId: "assets/play-narr.mp3", durationMs: 3600 },
        },
      },
    });

    const convCue = compiled.cues.find((c) => c.timing.key === "m-conv")!;
    const convTime = compiled.timeline.find((t) => t.key === "m-conv")!;
    expect(convCue.alignment).toEqual(alignment);
    expect(convTime.speech!.hideAtMs - convTime.speech!.readAtMs).toBe(2450);
    expect(convTime.thought!.hideAtMs - convTime.thought!.readAtMs).toBe(1900);
    expect(convTime.recording?.assetId).toBe("assets/conv.mp3");
    expect(convTime.thinkingRecording?.assetId).toBe("assets/conv-think.mp3");

    const playTime = compiled.timeline.find((t) => t.key === "m-play")!;
    expect(playTime.thought!.hideAtMs - playTime.thought!.readAtMs).toBe(2100);
    expect(playTime.thinkingRecording?.assetId).toBe("assets/play-think.mp3");
    expect(playTime.recording?.assetId).toBe("assets/play-narr.mp3");

    // Music tracks crossfade cleanly by 700ms and duck under both speech & thinking voice clips.
    const musicClips = compiled.audio.clips.filter((c) => c.purpose === "music");
    const speechClips = compiled.audio.clips.filter((c) => c.purpose === "speech");
    expect(musicClips.map((c) => c.asset)).toEqual([
      PUZZLER_MUSIC.rules.src,
      PUZZLER_MUSIC.conversation.src,
      PUZZLER_MUSIC.play.src,
      PUZZLER_MUSIC.results.src,
    ]);
    expect(musicClips[0]!.fadeOutMs).toBe(MUSIC_FADE_MS);
    expect(speechClips.map((c) => c.asset)).toEqual([
      "assets/conv-think.mp3",
      "assets/conv.mp3",
      "assets/play-think.mp3",
      "assets/play-narr.mp3",
    ]);

    const convMusic = musicClips[1]!;
    const duringSpeech = convTime.recording!.startMs + 500;
    const gainDuringSpeech = audioGain(convMusic, duringSpeech, compiled.audio.clips);
    expect(gainDuringSpeech).toBeLessThan(convMusic.gain * 0.5);
  });

  test("wires ThinkingFocus on conversation + play moments, excludes public audience, and supports thought-only cuts", () => {
    const combined = makeSource({ audience: { kind: "combined" } });
    const withThinking = buildPuzzlerExportCues(combined, { thinking: true });
    expect(withThinking.find((c) => c.timing.key === "m-conv")?.timing.thinking).toContain("steals the vault");
    expect(withThinking.find((c) => c.timing.key === "m-play")?.timing.thinking).toContain("draining my reserve");
    expect(withThinking.find((c) => c.timing.key === "m-rules")?.timing.thinking).toBeNull();
    expect(withThinking.find((c) => c.timing.key === "m-results")?.timing.thinking).toBeNull();

    // Public audience must strictly exclude thinking AND strip picture.moment.thinking even when thinking: true is requested.
    const publicWithRawThinking = makeSource({ audience: { kind: "public" } });
    const publicCues = buildPuzzlerExportCues(publicWithRawThinking, { thinking: true });
    expect(publicCues.every((c) => c.timing.thinking === null)).toBe(true);
    expect(publicCues.every((c) => c.picture.kind === "puzzler" && c.picture.moment.thinking === undefined)).toBe(true);

    // Combined audience with thinking: false also strips picture.moment.thinking so private thoughts are never serialized.
    const thinkingOffCues = buildPuzzlerExportCues(combined, { thinking: false });
    expect(thinkingOffCues.every((c) => c.timing.thinking === null)).toBe(true);
    expect(thinkingOffCues.every((c) => c.picture.kind === "puzzler" && c.picture.moment.thinking === undefined)).toBe(true);

    // Isolated thought-only cut for conversation and play moments.
    const thoughtOnly = buildPuzzlerReplayManifest(combined, {
      width: 1280,
      height: 720,
      selectedIds: ["m-conv:thinking", "m-play:thinking"],
      thinking: true,
    });
    expect(thoughtOnly.cues).toHaveLength(2);
    expect(thoughtOnly.cues[0]!.timing.kind).toBe("thinking");
    expect(thoughtOnly.cues[0]!.speech).toBeNull();
    expect(thoughtOnly.cues[0]!.picture.kind === "puzzler" && thoughtOnly.cues[0]!.picture.thoughtOnly).toBe(true);
    expect(thoughtOnly.cues[1]!.timing.kind).toBe("thinking");

    // Arbitrary direct/reverse sampling is strictly deterministic.
    const t0 = thoughtOnly.timeline[0]!;
    const mid = t0.startMs + t0.thought!.readAtMs + 200;
    const forward = sampleTiming(t0, mid);
    sampleTiming(t0, t0.endMs);
    sampleTiming(t0, 0);
    const reverse = sampleTiming(t0, mid);
    expect(reverse).toEqual(forward);
    expect(forward.thought?.opacity).toBeGreaterThan(0.9);

    // Public manifest carrying a stray raw moment.thinking strips it defensively and passes validateManifest,
    // while rejecting tampered thinking: true on Puzzler public manifests.
    const publicManifest = buildPuzzlerReplayManifest(publicWithRawThinking, {
      width: 1280,
      height: 720,
      thinking: true,
      music: false,
      fallbackBackgroundUrl: "assets/main_arena.jpg",
    }).manifest;
    expect(publicManifest.thinking).toBe(false);
    expect(() => validateManifest(publicManifest)).not.toThrow();
    expect(() => validateManifest({ ...publicManifest, thinking: true })).toThrow("Mystery cannot enable thinking");
  });

  test("validateManifest scopes public thinking rejection strictly to Puzzler without blocking non-Puzzler public manifests", () => {
    const source = makeSource({ audience: { kind: "combined" } });
    const compiled = buildPuzzlerReplayManifest(source, {
      width: 1280,
      height: 720,
      thinking: true,
      music: false,
      fallbackBackgroundUrl: "assets/main_arena.jpg",
    });
    // Non-Puzzler thinking cue with audience: "public" is not blocked by Puzzler's public rule.
    const influencePublicManifest = {
      ...compiled.manifest,
      game: { id: "inf-1", slug: "inf-1", kind: "influence" as const, audience: "public" as const },
      thinking: true,
      cues: [
        {
          timing: {
            key: "inf-think",
            baseDurationMs: 1,
            kind: "thinking" as const,
            speech: null,
            thinking: "Influence public thought",
          },
          picture: {
            kind: "thinking" as const,
            gameKind: "influence" as const,
            actor: { id: "a1", name: "Alice", avatarUrl: "assets/a1.png", persona: "strategic" },
            scene: null,
            sourceElapsedMs: 0,
          },
          label: "Thinking",
          source: { kind: "influence" as const, eventSequence: 1 },
          speech: null,
          music: null,
        },
      ],
      timeline: compiled.timeline.slice(0, 1).map((t) => ({ ...t, key: "inf-think" })),
      audio: { clips: [], durationMs: compiled.timeline[0]!.endMs },
      range: {
        fromFrame: 0,
        untilFrame: Math.max(1, Math.ceil((compiled.timeline[0]!.endMs * compiled.manifest.fps) / 1000)),
      },
    };
    expect(() => validateManifest(influencePublicManifest)).not.toThrow();
    // Puzzler public manifest with thinking IS rejected.
    expect(() =>
      validateManifest({
        ...compiled.manifest,
        game: { ...compiled.manifest.game, audience: "public" },
      }),
    ).toThrow("Mystery cannot enable thinking");
  });

  test("propagates boardMode auto/show/hide into every puzzler ExportPicture", () => {
    const source = makeSource();
    for (const boardMode of ["auto", "show", "hide"] as const) {
      const cues = buildPuzzlerExportCues(source, { boardMode });
      expect(cues.every((c) => c.picture.kind === "puzzler" && c.picture.boardMode === boardMode)).toBe(true);
    }
  });

  test("supports Studio :narrator momentIds alongside bare speech and :thinking IDs", () => {
    const source = makeSource();
    const compiled = buildPuzzlerReplayManifest(source, {
      width: 1280,
      height: 720,
      thinking: false,
      music: true,
      selectedIds: [
        "m-rules:narrator",
        "m-conv:thinking",
        "m-conv",
        "m-play:thinking",
        "m-play:narrator",
        "m-results:narrator",
      ],
      audioManifest: {
        clips: {
          "m-rules:narrator": { assetId: "assets/rules-narr.mp3", durationMs: 2200 },
          "m-conv:thinking": { assetId: "assets/conv-think.mp3", durationMs: 1800 },
          "m-conv": { assetId: "assets/conv.mp3", durationMs: 2400 },
          "m-play:thinking": { assetId: "assets/play-think.mp3", durationMs: 1900 },
          "m-play:narrator": { assetId: "assets/play-narr.mp3", durationMs: 2600 },
          "m-results:narrator": { assetId: "assets/results-narr.mp3", durationMs: 3100 },
        },
      },
      musicAssetPaths: {
        rules: "assets/rules-music.mp3",
        conversation: "assets/conv-music.mp3",
        play: "assets/play-music.mp3",
        results: "assets/results-music.mp3",
      },
    });

    expect(compiled.cues.map((c) => c.timing.key)).toEqual([
      "m-rules:narrator",
      "m-conv:thinking",
      "m-conv",
      "m-play:thinking",
      "m-play:narrator",
      "m-results:narrator",
    ]);
    expect(compiled.cues.map((c) => c.momentId)).toEqual([
      "m-rules:narrator",
      "m-conv:thinking",
      "m-conv",
      "m-play:thinking",
      "m-play:narrator",
      "m-results:narrator",
    ]);
    expect(
      compiled.cues.map((c) => (c.source.kind === "puzzler" ? c.source.momentId : null)),
    ).toEqual(["m-rules", "m-conv", "m-conv", "m-play", "m-play", "m-results"]);
    expect(new Set(compiled.cues.map((c) => c.ir?.anchor.canonicalKey)).size).toBe(
      compiled.cues.length,
    );
    // Play narrator preceded by its own thought cue does not duplicate inline thinking.
    expect(compiled.cues[4]!.timing.thinking).toBeNull();
    expect(compiled.cues[4]!.timing.recording?.assetId).toBe("assets/play-narr.mp3");
    expect(compiled.cues[0]!.timing.recording?.assetId).toBe("assets/rules-narr.mp3");
    expect(compiled.cues[5]!.timing.recording?.assetId).toBe("assets/results-narr.mp3");
    expect(() => validateManifest(compiled.manifest)).not.toThrow();

    // Conversation moments do not have :narrator IDs; duplicate or unknown narrator IDs fail closed.
    expect(() => buildPuzzlerExportCues(source, { selectedIds: ["m-conv:narrator"] })).toThrow(
      "not a narrated scene",
    );
    expect(() => buildPuzzlerExportCues(source, { selectedIds: ["m-play", "m-play:narrator"] })).toThrow(
      "duplicate moment id",
    );
    expect(() => buildPuzzlerExportCues(source, { selectedIds: ["missing:narrator"] })).toThrow(
      "unknown moment",
    );
  });

  test("PUZZLER_MUSIC_DURATIONS_MS.play matches strategy-play-v2.mp3 (149.8s)", () => {
    expect(PUZZLER_MUSIC_DURATIONS_MS.play).toBe(149_800);
  });
});
