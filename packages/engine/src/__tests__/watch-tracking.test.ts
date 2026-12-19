import { describe, expect, test } from "bun:test";
import {
  WATCH_MAX_TAPS_PER_CUE,
  WATCH_VIEW_MIN_ACTIVE_SECONDS,
  parseWatchMomentReactionPayload,
  parseWatchProgressPayload,
  parseWatchViewPayload,
  reconcileReactionSessionWrite,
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

    // Malformed tapCount values must be rejected rather than defaulting to 1.
    for (const badTapCount of [undefined, null, "oops", "2", 0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(
        parseWatchMomentReactionPayload({
          gameId: "game-1",
          gameKind: "influence",
          cueKey: "r1:cue:1",
          sentiment: "up",
          tapCount: badTapCount,
          elapsedMs: 100,
          activePart: "speech",
          playbackMode: "replay",
        }),
      ).toBeNull();
    }

    // Valid cue keys including literal "__invalid__" round-trip cleanly without sentinel collision.
    const sentinelProgress = parseWatchProgressPayload(
      "game-1",
      { gameKind: "influence", cueKey: "__invalid__", updatedAtMs: 1_797_500_000_000 },
      1_797_500_000_000,
    );
    expect(sentinelProgress?.cueKey).toBe("__invalid__");
    const sentinelReaction = parseWatchMomentReactionPayload({
      gameId: "game-1",
      gameKind: "influence",
      cueKey: "__invalid__",
      previousCueKey: "__invalid__",
      sentiment: "down",
      tapCount: 2,
      elapsedMs: 50,
      activePart: "scene",
      playbackMode: "replay",
    });
    expect(sentinelReaction?.cueKey).toBe("__invalid__");
    expect(sentinelReaction?.previousCueKey).toBe("__invalid__");

    // Optional (clientSessionId, clientSeq) must be paired and strictly validated.
    const orderedReaction = parseWatchMomentReactionPayload({
      gameId: "game-1",
      gameKind: "influence",
      cueKey: "r1:cue:1",
      sentiment: "down",
      tapCount: 2,
      elapsedMs: 120,
      activePart: "speech",
      playbackMode: "replay",
      clientSessionId: "sess_abc-123",
      clientSeq: 4,
    });
    expect(orderedReaction?.clientSessionId).toBe("sess_abc-123");
    expect(orderedReaction?.clientSeq).toBe(4);
    expect(
      parseWatchMomentReactionPayload({
        gameId: "game-1",
        gameKind: "influence",
        cueKey: "r1:cue:1",
        sentiment: "up",
        tapCount: 1,
        elapsedMs: 120,
        activePart: "speech",
        playbackMode: "replay",
        clientSessionId: "sess_only",
      }),
    ).toBeNull();
    expect(
      parseWatchMomentReactionPayload({
        gameId: "game-1",
        gameKind: "influence",
        cueKey: "r1:cue:1",
        sentiment: "up",
        tapCount: 1,
        elapsedMs: 120,
        activePart: "speech",
        playbackMode: "replay",
        clientSeq: 1,
      }),
    ).toBeNull();
    expect(
      parseWatchMomentReactionPayload({
        gameId: "game-1",
        gameKind: "influence",
        cueKey: "r1:cue:1",
        sentiment: "up",
        tapCount: 1,
        elapsedMs: 120,
        activePart: "speech",
        playbackMode: "replay",
        clientSessionId: "bad session!",
        clientSeq: 1,
      }),
    ).toBeNull();
    expect(
      parseWatchMomentReactionPayload({
        gameId: "game-1",
        gameKind: "influence",
        cueKey: "r1:cue:1",
        sentiment: "up",
        tapCount: 1,
        elapsedMs: 120,
        activePart: "speech",
        playbackMode: "replay",
        clientSessionId: "sess_ok",
        clientSeq: 0,
      }),
    ).toBeNull();

    // Paired (clientRunId, clientRunTapCount) requires session+seq and runTapCount >= tapCount.
    const withRun = parseWatchMomentReactionPayload({
      gameId: "game-1",
      gameKind: "influence",
      cueKey: "r1:cue:1",
      sentiment: "up",
      tapCount: 2,
      elapsedMs: 120,
      activePart: "speech",
      playbackMode: "replay",
      clientSessionId: "sess_ok",
      clientSeq: 2,
      clientRunId: 1,
      clientRunTapCount: 5,
    });
    expect(withRun?.clientRunId).toBe(1);
    expect(withRun?.clientRunTapCount).toBe(5);
    expect(
      parseWatchMomentReactionPayload({
        gameId: "game-1",
        gameKind: "influence",
        cueKey: "r1:cue:1",
        sentiment: "up",
        tapCount: 3,
        elapsedMs: 120,
        activePart: "speech",
        playbackMode: "replay",
        clientSessionId: "sess_ok",
        clientSeq: 2,
        clientRunId: 1,
        clientRunTapCount: 2,
      }),
    ).toBeNull();
    expect(
      parseWatchMomentReactionPayload({
        gameId: "game-1",
        gameKind: "influence",
        cueKey: "r1:cue:1",
        sentiment: "up",
        tapCount: 1,
        elapsedMs: 120,
        activePart: "speech",
        playbackMode: "replay",
        clientRunId: 1,
        clientRunTapCount: 1,
      }),
    ).toBeNull();
  });

  test("reconciles cross-session sentiment flips in forward/reverse order and prevents post-flip tap resurrection", () => {
    // SF-16 / UC-11: Pre-existing session A up x4; session B flips down (run 1) -> up (run 2, 1 tap).
    const initialA = reconcileReactionSessionWrite(null, {
      sentiment: "up",
      tapCount: 4,
      clientSessionId: "sess-A",
      clientSeq: 1,
      clientRunId: 1,
      clientRunTapCount: 4,
    });
    expect(initialA).toMatchObject({ ignored: false, sentiment: "up", tapCount: 4 });

    // Forward order: B seq 1 (down, run 1) -> B seq 2 (up, run 2, 1 tap) => up x1
    const fwdB1 = reconcileReactionSessionWrite(initialA, {
      sentiment: "down",
      tapCount: 1,
      clientSessionId: "sess-B",
      clientSeq: 1,
      clientRunId: 1,
      clientRunTapCount: 1,
    });
    const fwdB2 = reconcileReactionSessionWrite(fwdB1, {
      sentiment: "up",
      tapCount: 1,
      clientSessionId: "sess-B",
      clientSeq: 2,
      clientRunId: 2,
      clientRunTapCount: 1,
    });
    expect(fwdB2).toMatchObject({ ignored: false, sentiment: "up", tapCount: 1 });

    // Reverse order: B seq 2 (up, run 2, 1 tap) arrives first, then delayed B seq 1 => MUST ALSO be up x1!
    const revB2 = reconcileReactionSessionWrite(initialA, {
      sentiment: "up",
      tapCount: 1,
      clientSessionId: "sess-B",
      clientSeq: 2,
      clientRunId: 2,
      clientRunTapCount: 1,
    });
    expect(revB2).toMatchObject({ ignored: false, sentiment: "up", tapCount: 1 });
    const revB1 = reconcileReactionSessionWrite(revB2, {
      sentiment: "down",
      tapCount: 1,
      clientSessionId: "sess-B",
      clientSeq: 1,
      clientRunId: 1,
      clientRunTapCount: 1,
    });
    expect(revB1).toMatchObject({ ignored: true, sentiment: "up", tapCount: 1 });

    // SF-17 / UC-12 / AC-05: A up x4 (run 1, seq 1) -> B down x1 (run 1, seq 1) -> A +1 up (run 1, runTapCount 5, seq 2)
    // MUST result in up x1 (only the unseen delta after B's flip, never restoring A's pre-flip 4 taps).
    const afterBFlip = reconcileReactionSessionWrite(initialA, {
      sentiment: "down",
      tapCount: 1,
      clientSessionId: "sess-B",
      clientSeq: 1,
      clientRunId: 1,
      clientRunTapCount: 1,
    });
    const afterAContinue = reconcileReactionSessionWrite(afterBFlip, {
      sentiment: "up",
      tapCount: 1,
      clientSessionId: "sess-A",
      clientSeq: 2,
      clientRunId: 1,
      clientRunTapCount: 5,
    });
    expect(afterAContinue).toMatchObject({ ignored: false, sentiment: "up", tapCount: 1 });
  });
});
