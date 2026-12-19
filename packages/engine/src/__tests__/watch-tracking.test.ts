import { describe, expect, test } from "bun:test";
import {
  WATCH_MAX_TAPS_PER_CUE,
  WATCH_VIEW_MIN_ACTIVE_SECONDS,
  parseWatchMomentReactionPayload,
  parseWatchProgressPayload,
  parseWatchViewPayload,
  requiredActiveSecondsForView,
} from "../watch-tracking";

describe("watch-tracking contract", () => {
  test("parses watch progress, clamps clock skew, and clears position on completion", () => {
    const now = 1_797_500_000_000;
    const active = parseWatchProgressPayload(
      "game-123",
      {
        gameKind: "influence",
        cueKey: "round:2:speech:5",
        elapsedMs: 4321.4,
        canonicalSequence: 42,
        cursor: null,
        audience: null,
        progressRatio: 0.45,
        completed: false,
        followingLive: false,
        updatedAtMs: now + 99_999_999,
      },
      now,
    );
    expect(active).toEqual({
      gameId: "game-123",
      gameKind: "influence",
      cueKey: "round:2:speech:5",
      elapsedMs: 4321,
      canonicalSequence: 42,
      cursor: null,
      audience: null,
      progressRatio: 0.45,
      completed: false,
      followingLive: false,
      updatedAtMs: now + 5 * 60 * 1000,
    });

    const completed = parseWatchProgressPayload(
      "game-123",
      {
        gameKind: "werewolf",
        cueKey: "wolf:end",
        elapsedMs: 9000,
        cursor: 99,
        audience: "mystery",
        progressRatio: 0.98,
        completed: true,
        followingLive: true,
        updatedAtMs: now,
      },
      now,
    );
    expect(completed).toEqual({
      gameId: "game-123",
      gameKind: "werewolf",
      cueKey: null,
      elapsedMs: 0,
      canonicalSequence: null,
      cursor: null,
      audience: "mystery",
      progressRatio: 1,
      completed: true,
      followingLive: false,
      updatedAtMs: now,
    });
  });

  test("rejects malformed identifiers, cue keys, and audiences", () => {
    const now = 1_797_500_000_000;
    expect(parseWatchProgressPayload("bad#id", { gameKind: "influence" }, now)).toBeNull();
    expect(parseWatchProgressPayload("game-1", { gameKind: "puzzler" }, now)).toBeNull();
    expect(parseWatchProgressPayload("game-1", { gameKind: "werewolf", audience: "public" }, now)).toBeNull();
    expect(parseWatchProgressPayload("game-1", { gameKind: "influence", cueKey: "bad\nkey" }, now)).toBeNull();
  });

  test("computes active watch time view threshold for standard and short clips", () => {
    expect(requiredActiveSecondsForView(180)).toBe(WATCH_VIEW_MIN_ACTIVE_SECONDS);
    expect(requiredActiveSecondsForView(null)).toBe(WATCH_VIEW_MIN_ACTIVE_SECONDS);
    expect(requiredActiveSecondsForView(20)).toBe(10);
    expect(requiredActiveSecondsForView(4)).toBe(3);

    expect(
      parseWatchViewPayload({
        gameId: "game-1",
        gameKind: "influence",
        activeSeconds: 15.2,
        totalDurationSeconds: 120,
        playbackMode: "replay",
      }),
    ).toEqual({
      gameId: "game-1",
      gameKind: "influence",
      activeSeconds: 15.2,
      totalDurationSeconds: 120,
      playbackMode: "replay",
    });
    expect(parseWatchViewPayload({ gameId: "game-1", gameKind: "influence", activeSeconds: -1, playbackMode: "replay" })).toBeNull();
  });

  test("parses moment reactions and caps burst tap count", () => {
    const parsed = parseWatchMomentReactionPayload({
      gameId: "game-1",
      gameKind: "werewolf",
      cueKey: "day-2-accusation",
      previousCueKey: "day-2-defense",
      sentiment: "up",
      tapCount: 99,
      elapsedMs: 850,
      cueDurationMs: 6000,
      activePart: "speech",
      audience: "omniscient",
      playbackMode: "live",
    });
    expect(parsed).toEqual({
      gameId: "game-1",
      gameKind: "werewolf",
      cueKey: "day-2-accusation",
      previousCueKey: "day-2-defense",
      sentiment: "up",
      tapCount: WATCH_MAX_TAPS_PER_CUE,
      elapsedMs: 850,
      cueDurationMs: 6000,
      activePart: "speech",
      audience: "omniscient",
      playbackMode: "live",
    });
    expect(
      parseWatchMomentReactionPayload({
        gameId: "game-1",
        gameKind: "werewolf",
        cueKey: "day-2",
        sentiment: "meh",
        tapCount: 1,
        elapsedMs: 100,
        activePart: "speech",
        playbackMode: "replay",
      }),
    ).toBeNull();
  });
});
