import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { SceneMoment } from "@influence/engine/competitions/scene";
import { compileAudio, MUSIC_FADE_MS } from "../../../lib/replay-export/audio";
import type { CachedAsset } from "../../../lib/replay-export/assets";
import { parseTimingProfile, type CompiledTiming } from "../../../lib/replay-export/timing";
import { PUZZLER_MUSIC, puzzlerMusic } from "./puzzler-music";

const rulesMoment: SceneMoment = {
  id: "m-rules-1",
  ordinal: 1,
  scene: { kind: "rules", title: "Match Briefing", rules: ["Claim tiles to score."] },
};

const conversationLobby: SceneMoment = {
  id: "m-conv-1",
  ordinal: 2,
  scene: { kind: "conversation", title: "Opening Parlor" },
  speech: {
    speakerId: "p1",
    previousSpeakerId: null,
    channelKind: "lobby",
    participants: ["p1", "p2", "p3"],
    text: "Let us agree on the northern border.",
    addressedPlayerId: null,
    replyToPlayerId: null,
  },
};

const conversationWhisper: SceneMoment = {
  id: "m-conv-2",
  ordinal: 3,
  scene: { kind: "conversation", title: "Side Whisper" },
  speech: {
    speakerId: "p2",
    previousSpeakerId: "p1",
    channelKind: "whisper",
    participants: ["p1", "p2"],
    text: "Hold your reserve for round two.",
    addressedPlayerId: "p1",
    replyToPlayerId: "p1",
  },
};

const playMomentOne: SceneMoment = {
  id: "m-play-1",
  ordinal: 4,
  scene: { kind: "play", title: "Round 1", action: "claim", actorId: "p1", text: "P1 claims A1." },
};

const playMomentTwo: SceneMoment = {
  id: "m-play-2",
  ordinal: 5,
  scene: { kind: "play", title: "Round 1", action: "claim", actorId: "p2", text: "P2 claims B2." },
};

const resultsMoment: SceneMoment = {
  id: "m-results-1",
  ordinal: 6,
  scene: { kind: "results", title: "Final Standings" },
  result: {
    orderedPlayerIds: ["p1", "p2", "p3"],
    outcome: { kind: "ranking", orderedPlayerIds: ["p1", "p2", "p3"] },
  },
};

test("maps each Puzzler SceneMoment kind to its House music cue", () => {
  expect(puzzlerMusic("game-1", rulesMoment)).toEqual({
    key: "game-1:rules",
    src: "/music/puzzler/v1/rules-intro-v1.mp3",
    title: "House Briefing",
    repeat: true,
    continueAtEnd: false,
  });

  expect(puzzlerMusic("game-1", conversationLobby)).toEqual({
    key: "game-1:conversation",
    src: "/music/puzzler/v1/conversation-v1.mp3",
    title: "Parlor Gambit",
    repeat: true,
    continueAtEnd: false,
  });

  expect(puzzlerMusic("game-1", playMomentOne)).toEqual({
    key: "game-1:play",
    src: "/music/puzzler/v1/strategy-play-v2.mp3",
    title: "Calculated Move",
    repeat: true,
    continueAtEnd: false,
  });

  expect(puzzlerMusic("game-1", resultsMoment)).toEqual({
    key: "game-1:results",
    src: "/music/puzzler/v1/results-v1.mp3",
    title: "Final Standing",
    repeat: false,
    continueAtEnd: true,
  });

  expect(puzzlerMusic("game-1", null)).toBeNull();
  expect(puzzlerMusic("game-1", undefined)).toBeNull();
});

test("keeps section keys stable across consecutive beats of the same category and distinct across games or categories", () => {
  // Consecutive rules beats share one continuous bed.
  const secondRules: SceneMoment = {
    ...rulesMoment,
    id: "m-rules-2",
    ordinal: 2,
    scene: { kind: "rules", title: "Scoring Rules", rules: ["Highest score wins."] },
  };
  expect(puzzlerMusic("game-1", secondRules)).toEqual(puzzlerMusic("game-1", rulesMoment));

  // Consecutive conversation beats (lobby, group, whisper, different speakers) share one continuous bed.
  expect(puzzlerMusic("game-1", conversationWhisper)).toEqual(puzzlerMusic("game-1", conversationLobby));

  // Consecutive play beats across different actors share one continuous bed.
  expect(puzzlerMusic("game-1", playMomentTwo)).toEqual(puzzlerMusic("game-1", playMomentOne));

  // Switching categories changes the section key so WatchMusic / compileAudio crossfade cleanly.
  const keys = [
    puzzlerMusic("game-1", rulesMoment)?.key,
    puzzlerMusic("game-1", conversationLobby)?.key,
    puzzlerMusic("game-1", playMomentOne)?.key,
    puzzlerMusic("game-1", resultsMoment)?.key,
  ];
  expect(new Set(keys).size).toBe(4);

  // Different games always produce distinct section keys.
  expect(puzzlerMusic("game-2", conversationLobby)?.key).not.toBe(puzzlerMusic("game-1", conversationLobby)?.key);
  expect(puzzlerMusic("game-2", resultsMoment)?.key).not.toBe(puzzlerMusic("game-1", resultsMoment)?.key);
});

test("only results uses non-repeating continueAtEnd playback", () => {
  for (const moment of [rulesMoment, conversationLobby, playMomentOne]) {
    const section = puzzlerMusic("game-1", moment)!;
    expect(section.repeat).toBe(true);
    expect(section.continueAtEnd).toBe(false);
  }
  const closing = puzzlerMusic("game-1", resultsMoment)!;
  expect(closing.repeat).toBe(false);
  expect(closing.continueAtEnd).toBe(true);
});

test("all four Puzzler music assets exist on disk and match the v1 manifest", () => {
  const publicDir = resolve(import.meta.dir, "../../../../public");
  const manifestPath = resolve(publicDir, "music/puzzler/v1/manifest.json");
  expect(existsSync(manifestPath)).toBe(true);
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as {
    tracks: { file: string; sha256: string; sourceSha256: string; durationSeconds: number }[];
  };
  expect(manifest.tracks).toHaveLength(4);

  for (const track of Object.values(PUZZLER_MUSIC)) {
    const filePath = resolve(publicDir, track.src.replace(/^\//, ""));
    expect(existsSync(filePath)).toBe(true);
    const entry = manifest.tracks.find((item) => `/music/puzzler/v1/${item.file}` === track.src);
    expect(entry).toBeDefined();
    expect(entry!.sourceSha256).toMatch(/^[a-f0-9]{64}$/);
    expect(entry!.durationSeconds).toBeGreaterThan(60);
    const bytes = readFileSync(filePath);
    expect(bytes.length).toBeGreaterThan(500_000);
    expect(createHash("sha256").update(bytes).digest("hex")).toBe(entry!.sha256);
  }
});

test("compileAudio merges consecutive same-category beats, crossfades category changes, and lets results finish", () => {
  const sequence: { moment: SceneMoment; kind: "scene" | "speech" | "result"; startMs: number; endMs: number }[] = [
    { moment: rulesMoment, kind: "scene", startMs: 0, endMs: 4000 },
    { moment: conversationLobby, kind: "speech", startMs: 4000, endMs: 9000 },
    { moment: conversationWhisper, kind: "speech", startMs: 9000, endMs: 14000 },
    { moment: playMomentOne, kind: "scene", startMs: 14000, endMs: 18000 },
    { moment: playMomentTwo, kind: "scene", startMs: 18000, endMs: 22000 },
    { moment: resultsMoment, kind: "result", startMs: 22000, endMs: 26000 },
  ];

  const cues = sequence.map((item) => ({
    timing: {
      key: item.moment.id,
      baseDurationMs: item.endMs - item.startMs,
      kind: item.kind,
      speech: null,
      thinking: null,
    },
    music: puzzlerMusic("game-1", item.moment),
  }));

  const timeline: CompiledTiming[] = sequence.map((item) => ({
    key: item.moment.id,
    startMs: item.startMs,
    endMs: item.endMs,
    startFrame: Math.round((item.startMs / 1000) * 30),
    endFrame: Math.round((item.endMs / 1000) * 30),
    segments: [],
    thought: null,
    speech: null,
  }));

  const assets: Record<string, CachedAsset> = {
    [PUZZLER_MUSIC.rules.src]: { path: PUZZLER_MUSIC.rules.src, sha256: "a", mediaType: "audio", durationMs: 149_880 },
    [PUZZLER_MUSIC.conversation.src]: { path: PUZZLER_MUSIC.conversation.src, sha256: "b", mediaType: "audio", durationMs: 149_040 },
    [PUZZLER_MUSIC.play.src]: { path: PUZZLER_MUSIC.play.src, sha256: "c", mediaType: "audio", durationMs: 149_800 },
    [PUZZLER_MUSIC.results.src]: { path: PUZZLER_MUSIC.results.src, sha256: "d", mediaType: "audio", durationMs: 94_520 },
  };

  const schedule = compileAudio(cues, timeline, assets, parseTimingProfile({ ending: "finish-score" }), true, 0.3);
  expect(schedule.durationMs).toBe(22_000 + 94_520);
  expect(schedule.clips.map((clip) => clip.asset)).toEqual([
    PUZZLER_MUSIC.rules.src,
    PUZZLER_MUSIC.conversation.src,
    PUZZLER_MUSIC.play.src,
    PUZZLER_MUSIC.results.src,
  ]);
  expect(schedule.clips[0]).toMatchObject({ startMs: 0, endMs: 4000 + MUSIC_FADE_MS });
  expect(schedule.clips[1]).toMatchObject({ startMs: 4000, endMs: 14000 + MUSIC_FADE_MS });
  expect(schedule.clips[2]).toMatchObject({ startMs: 14000, endMs: 22000 + MUSIC_FADE_MS });
  expect(schedule.clips[3]).toMatchObject({ startMs: 22000, endMs: 22_000 + 94_520 });
});
