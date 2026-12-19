import { afterEach, describe, expect, test } from "bun:test";
import { WATCH_MAX_REACTED_CUES_PER_VIEWER_PER_GAME } from "@influence/engine/watch-tracking";
import {
  createAwsSigV4WatchStateTransport,
  isCloudWatchStateActive,
  setCloudWatchStateTransportForTests,
  WatchBatchReadIncompleteError,
  WatchReactionCapExceededError,
  WatchUserDeletedError,
} from "../lib/aws-dynamodb-watch-state.js";

const MOCK_CREDS = async () => ({
  accessKeyId: "AKIAIOSFODNN7EXAMPLE",
  secretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
  sessionToken: "session-token",
});

type DdbAttr = { S?: string; N?: string; BOOL?: boolean };
type DdbItem = Record<string, DdbAttr>;

function createFakeDynamoFetch(
  options: {
    failFirstBatchOnce?: boolean;
    alwaysLeaveUnprocessedBatchKey?: boolean;
    injectConflictOnFirstTransact?: boolean;
    onBeforeFirstTransact?: (store: Map<string, DdbItem>) => void;
    failFirstReactionAnonymizeOnce?: boolean;
    queryPageSize?: number;
  } = {},
) {
  const store = new Map<string, DdbItem>();
  const calls: Array<{ target: string; body: Record<string, unknown> }> = [];
  let failedBatchOnce = false;
  let injectedConflict = false;
  let ranBeforeFirstTransact = false;
  let failedReactionAnonymizeOnce = false;

  const keyOf = (item: DdbItem) => `${item.pk?.S ?? ""}::${item.sk?.S ?? ""}`;

  const evaluateCondition = (
    cond: string,
    existing: DdbItem | undefined,
    vals: Record<string, DdbAttr>,
  ): boolean => {
    if (!cond) return true;
    if (cond.includes("attribute_not_exists(pk)")) {
      return !existing;
    }
    if (cond.includes("attribute_exists(pk) AND attribute_not_exists(#version)")) {
      return Boolean(existing) && existing?.version === undefined;
    }
    if (cond.includes("attribute_exists(pk)")) {
      return Boolean(existing);
    }
    if (cond.includes("#version = :expectedVersion")) {
      if (!existing) return false;
      return Number(existing.version?.N ?? NaN) === Number(vals[":expectedVersion"]?.N ?? NaN);
    }
    if (cond.includes("#version <= :flushedVersion")) {
      if (!existing) return true;
      if (existing.version === undefined) return true;
      return Number(existing.version.N ?? NaN) <= Number(vals[":flushedVersion"]?.N ?? NaN);
    }
    if (cond.includes("updatedAtMs <= :updatedAtMs") && existing) {
      const existingTs = Number(existing.updatedAtMs?.N ?? 0);
      const incomingTs = Number(vals[":updatedAtMs"]?.N ?? 0);
      return existingTs <= incomingTs;
    }
    if (cond.includes("uniqueCueCount < :maxCues")) {
      const current = Number(existing?.uniqueCueCount?.N ?? 0);
      const maxCues = Number(vals[":maxCues"]?.N ?? 0);
      return current < maxCues;
    }
    if (cond.includes("dirtyToken = :flushedDirtyToken")) {
      if (!existing) return false;
      return existing.dirtyToken?.S === vals[":flushedDirtyToken"]?.S;
    }
    if (cond.includes("dirtyRevision = :flushedDirtyRevision")) {
      if (!existing) return false;
      if (cond.includes("attribute_not_exists(dirtyToken)") && existing.dirtyToken !== undefined) {
        return false;
      }
      return Number(existing.dirtyRevision?.N ?? NaN) === Number(vals[":flushedDirtyRevision"]?.N ?? NaN);
    }
    if (cond.includes("dirtyAtMs <= :flushedDirtyAtMs") && existing) {
      if (cond.includes("attribute_not_exists(dirtyToken)") && existing.dirtyToken !== undefined) {
        return false;
      }
      if (cond.includes("attribute_not_exists(dirtyRevision)") && existing.dirtyRevision !== undefined) {
        return false;
      }
      const currentDirty = Number(existing.dirtyAtMs?.N ?? 0);
      const flushed = Number(vals[":flushedDirtyAtMs"]?.N ?? 0);
      return currentDirty <= flushed;
    }
    return true;
  };

  const applyUpdate = (
    targetStore: Map<string, DdbItem>,
    keyItem: DdbItem,
    expr: string,
    vals: Record<string, DdbAttr>,
  ) => {
    const key = keyOf(keyItem);
    const existing: DdbItem = structuredClone(targetStore.get(key) ?? { ...keyItem });
    if (expr.includes("ADD viewCount :one")) {
      existing.viewCount = { N: String(Number(existing.viewCount?.N ?? 0) + Number(vals[":one"]?.N ?? 0)) };
    }
    if (expr.includes("statsVersion :one")) {
      existing.statsVersion = {
        N: String(Number(existing.statsVersion?.N ?? 0) + Number(vals[":one"]?.N ?? 0)),
      };
    }
    if (expr.includes("ADD dirtyRevision :one")) {
      existing.dirtyRevision = {
        N: String(Number(existing.dirtyRevision?.N ?? 0) + Number(vals[":one"]?.N ?? 0)),
      };
    }
    if (expr.includes("ADD uniqueCueCount :one")) {
      existing.uniqueCueCount = {
        N: String(Number(existing.uniqueCueCount?.N ?? 0) + Number(vals[":one"]?.N ?? 0)),
      };
    }
    if (vals[":capTtl"]) existing.ttl = vals[":capTtl"];
    if (vals[":dirtyToken"]) existing.dirtyToken = vals[":dirtyToken"];
    if (expr.includes("ADD upReactionCount :upDelta, downReactionCount :downDelta")) {
      existing.upReactionCount = {
        N: String(Number(existing.upReactionCount?.N ?? 0) + Number(vals[":upDelta"]?.N ?? 0)),
      };
      existing.downReactionCount = {
        N: String(Number(existing.downReactionCount?.N ?? 0) + Number(vals[":downDelta"]?.N ?? 0)),
      };
    }
    if (vals[":gameId"]) existing.gameId = vals[":gameId"];
    if (vals[":nowMs"]) {
      if (expr.includes("dirtyAtMs = :nowMs")) existing.dirtyAtMs = vals[":nowMs"];
      else existing.updatedAtMs = vals[":nowMs"];
    }
    if (expr.includes("hasViews = :true")) existing.hasViews = { BOOL: true };
    if (expr.includes("hasReactions = :true")) existing.hasReactions = { BOOL: true };
    if (expr.includes("REMOVE userId")) delete existing.userId;
    targetStore.set(key, existing);
  };

  const fetchFn = (async (_url: string | URL | Request, init?: RequestInit) => {
    const headers = (init?.headers ?? {}) as Record<string, string>;
    const target = headers["x-amz-target"] ?? "";
    const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
    calls.push({ target, body });

    if (target === "DynamoDB_20120810.PutItem") {
      const item = body.Item as DdbItem;
      const cond = String(body.ConditionExpression ?? "");
      const vals = (body.ExpressionAttributeValues ?? {}) as Record<string, DdbAttr>;
      const key = keyOf(item);
      const existing = store.get(key);
      if (!evaluateCondition(cond, existing, vals)) {
        return new Response(
          JSON.stringify({ __type: "com.amazonaws.dynamodb.v20120810#ConditionalCheckFailedException" }),
          { status: 400 },
        );
      }
      store.set(key, structuredClone(item));
      return new Response(JSON.stringify({}), { status: 200 });
    }

    if (target === "DynamoDB_20120810.TransactWriteItems") {
      const transactItems = (body.TransactItems ?? []) as Array<{
        ConditionCheck?: {
          Key: DdbItem;
          ConditionExpression?: string;
          ExpressionAttributeValues?: Record<string, DdbAttr>;
        };
        Put?: { Item: DdbItem; ConditionExpression?: string; ExpressionAttributeValues?: Record<string, DdbAttr> };
        Update?: {
          Key: DdbItem;
          UpdateExpression?: string;
          ConditionExpression?: string;
          ExpressionAttributeValues?: Record<string, DdbAttr>;
        };
      }>;
      if (options.onBeforeFirstTransact && !ranBeforeFirstTransact) {
        ranBeforeFirstTransact = true;
        options.onBeforeFirstTransact(store);
      }
      if (options.injectConflictOnFirstTransact && !injectedConflict) {
        injectedConflict = true;
        return new Response(
          JSON.stringify({
            __type: "com.amazonaws.dynamodb.v20120810#TransactionCanceledException",
            CancellationReasons: transactItems.map((_, idx) => ({
              Code: idx === transactItems.length - 1 ? "TransactionConflict" : "None",
            })),
          }),
          { status: 400 },
        );
      }

      const reasons: Array<{ Code: string }> = [];
      let failed = false;
      for (const entry of transactItems) {
        if (entry.ConditionCheck) {
          const ok = evaluateCondition(
            String(entry.ConditionCheck.ConditionExpression ?? ""),
            store.get(keyOf(entry.ConditionCheck.Key)),
            entry.ConditionCheck.ExpressionAttributeValues ?? {},
          );
          reasons.push({ Code: ok ? "None" : "ConditionalCheckFailed" });
          if (!ok) failed = true;
        } else if (entry.Put) {
          const ok = evaluateCondition(
            String(entry.Put.ConditionExpression ?? ""),
            store.get(keyOf(entry.Put.Item)),
            entry.Put.ExpressionAttributeValues ?? {},
          );
          reasons.push({ Code: ok ? "None" : "ConditionalCheckFailed" });
          if (!ok) failed = true;
        } else if (entry.Update) {
          const ok = evaluateCondition(
            String(entry.Update.ConditionExpression ?? ""),
            store.get(keyOf(entry.Update.Key)),
            entry.Update.ExpressionAttributeValues ?? {},
          );
          reasons.push({ Code: ok ? "None" : "ConditionalCheckFailed" });
          if (!ok) failed = true;
        } else {
          reasons.push({ Code: "None" });
        }
      }
      if (failed) {
        return new Response(
          JSON.stringify({
            __type: "com.amazonaws.dynamodb.v20120810#TransactionCanceledException",
            CancellationReasons: reasons,
          }),
          { status: 400 },
        );
      }

      for (const entry of transactItems) {
        if (entry.Put) {
          store.set(keyOf(entry.Put.Item), structuredClone(entry.Put.Item));
        } else if (entry.Update) {
          applyUpdate(
            store,
            entry.Update.Key,
            String(entry.Update.UpdateExpression ?? ""),
            entry.Update.ExpressionAttributeValues ?? {},
          );
        }
      }
      return new Response(JSON.stringify({}), { status: 200 });
    }

    if (target === "DynamoDB_20120810.GetItem") {
      const key = keyOf(body.Key as DdbItem);
      const existing = store.get(key);
      return new Response(JSON.stringify(existing ? { Item: existing } : {}), { status: 200 });
    }

    if (target === "DynamoDB_20120810.BatchGetItem") {
      const reqItems = body.RequestItems as Record<string, { Keys: DdbItem[] }>;
      const tableName = Object.keys(reqItems)[0]!;
      const keys = reqItems[tableName]!.Keys;
      if (options.alwaysLeaveUnprocessedBatchKey) {
        return new Response(
          JSON.stringify({
            Responses: { [tableName]: [] },
            UnprocessedKeys: { [tableName]: { Keys: keys } },
          }),
          { status: 200 },
        );
      }
      if (options.failFirstBatchOnce && !failedBatchOnce && keys.length > 1) {
        failedBatchOnce = true;
        const first = store.get(keyOf(keys[0]!));
        return new Response(
          JSON.stringify({
            Responses: { [tableName]: first ? [first] : [] },
            UnprocessedKeys: { [tableName]: { Keys: keys.slice(1) } },
          }),
          { status: 200 },
        );
      }
      const found = keys.map((k) => store.get(keyOf(k))).filter((v): v is DdbItem => Boolean(v));
      return new Response(JSON.stringify({ Responses: { [tableName]: found } }), { status: 200 });
    }

    if (target === "DynamoDB_20120810.UpdateItem") {
      const keyItem = body.Key as DdbItem;
      const expr = String(body.UpdateExpression ?? "");
      if (
        options.failFirstReactionAnonymizeOnce
        && !failedReactionAnonymizeOnce
        && expr.includes("REMOVE userId")
      ) {
        failedReactionAnonymizeOnce = true;
        return new Response(
          JSON.stringify({ __type: "com.amazonaws.dynamodb.v20120810#ProvisionedThroughputExceededException" }),
          { status: 400 },
        );
      }
      const cond = String(body.ConditionExpression ?? "");
      const vals = (body.ExpressionAttributeValues ?? {}) as Record<string, DdbAttr>;
      if (!evaluateCondition(cond, store.get(keyOf(keyItem)), vals)) {
        return new Response(
          JSON.stringify({ __type: "com.amazonaws.dynamodb.v20120810#ConditionalCheckFailedException" }),
          { status: 400 },
        );
      }
      applyUpdate(store, keyItem, expr, vals);
      return new Response(JSON.stringify({}), { status: 200 });
    }

    if (target === "DynamoDB_20120810.Query") {
      const pk = (body.ExpressionAttributeValues as Record<string, DdbAttr>)[":pk"]?.S ?? "";
      const allItems = [...store.values()]
        .filter((item) => item.pk?.S === pk)
        .sort((a, b) => (a.sk?.S ?? "").localeCompare(b.sk?.S ?? ""));
      const startKey = body.ExclusiveStartKey as DdbItem | undefined;
      const startIndex = startKey
        ? allItems.findIndex((item) => (item.sk?.S ?? "") > (startKey.sk?.S ?? ""))
        : 0;
      const effectiveStart = startIndex === -1 ? allItems.length : startIndex;
      const reqLimit = typeof body.Limit === "number" ? body.Limit : allItems.length;
      const pageSize = Math.min(options.queryPageSize ?? allItems.length, reqLimit);
      const pageItems = allItems.slice(effectiveStart, effectiveStart + Math.max(1, pageSize));
      const hasMore = effectiveStart + pageItems.length < allItems.length;
      const lastItem = pageItems.at(-1);
      return new Response(
        JSON.stringify({
          Items: pageItems,
          ...(hasMore && lastItem ? { LastEvaluatedKey: { pk: lastItem.pk, sk: lastItem.sk } } : {}),
        }),
        { status: 200 },
      );
    }

    if (target === "DynamoDB_20120810.DeleteItem") {
      const key = keyOf(body.Key as DdbItem);
      const existing = store.get(key);
      const cond = String(body.ConditionExpression ?? "");
      const vals = (body.ExpressionAttributeValues ?? {}) as Record<string, DdbAttr>;
      if (!evaluateCondition(cond, existing, vals)) {
        return new Response(
          JSON.stringify({ __type: "com.amazonaws.dynamodb.v20120810#ConditionalCheckFailedException" }),
          { status: 400 },
        );
      }
      store.delete(key);
      return new Response(JSON.stringify({}), { status: 200 });
    }

    return new Response(JSON.stringify({}), { status: 200 });
  }) as typeof fetch;

  return { fetchFn, store, calls };
}

afterEach(() => {
  setCloudWatchStateTransportForTests(null);
});

describe("DynamoDB watch state transport", () => {
  test("enforces LWW progress writes, batches reads with UnprocessedKeys retry, and deletes user data on closure", async () => {
    const fake = createFakeDynamoFetch({ failFirstBatchOnce: true });
    const transport = createAwsSigV4WatchStateTransport(
      { region: "us-west-1", tableName: "HouseWatchState-test" },
      { resolveCredentials: MOCK_CREDS, fetchFn: fake.fetchFn },
    );
    setCloudWatchStateTransportForTests(transport);
    expect(isCloudWatchStateActive({})).toBe(true);

    expect(
      await transport.putUserProgress("u1", {
        gameId: "g1",
        gameKind: "influence",
        cueKey: "cue-2",
        elapsedMs: 1200,
        canonicalSequence: 12,
        cursor: null,
        audience: null,
        progressRatio: 0.4,
        completed: false,
        followingLive: false,
        updatedAtMs: 2_000,
      }),
    ).toEqual({ saved: true });

    // Stale write from an older tab must not overwrite newer progress.
    expect(
      await transport.putUserProgress("u1", {
        gameId: "g1",
        gameKind: "influence",
        cueKey: "cue-1",
        elapsedMs: 300,
        canonicalSequence: 5,
        cursor: null,
        audience: null,
        progressRatio: 0.1,
        completed: false,
        followingLive: false,
        updatedAtMs: 1_500,
      }),
    ).toEqual({ saved: false });

    expect(
      await transport.putUserProgress("u1", {
        gameId: "g2",
        gameKind: "werewolf",
        cueKey: null,
        elapsedMs: 0,
        canonicalSequence: null,
        cursor: null,
        audience: "omniscient",
        progressRatio: 1,
        completed: true,
        followingLive: false,
        updatedAtMs: 3_000,
      }),
    ).toEqual({ saved: true });

    const single = await transport.readUserProgress("u1", "g1");
    expect(single?.cueKey).toBe("cue-2");
    expect(single?.elapsedMs).toBe(1200);

    const batch = await transport.readUserProgressBatch("u1", ["g1", "g2"]);
    expect(batch.g1?.progressRatio).toBe(0.4);
    expect(batch.g2?.completed).toBe(true);
    expect(batch.g2?.audience).toBe("omniscient");

    // Record a signed-in moment reaction so account deletion verifies anonymization too.
    await transport.recordMomentReaction({
      gameId: "g1",
      gameKind: "influence",
      cueHash: "ch1",
      viewerKeyHash: "vh1",
      userId: "u1",
      cueKey: "cue-2",
      previousCueKey: "cue-1",
      sentiment: "up",
      tapCount: 3,
      elapsedMs: 600,
      cueDurationMs: 5000,
      boundaryDistanceMs: 600,
      activePart: "speech",
      audience: null,
      playbackMode: "replay",
      nowMs: 4_000,
    });

    const deleted = await transport.deleteUserWatchData("u1");
    expect(deleted).toEqual({ deletedProgressCount: 2, anonymizedReactionCount: 1 });
    const erasureQueries = fake.calls.filter(
      (c) =>
        c.target === "DynamoDB_20120810.Query"
        && (c.body.ExpressionAttributeValues as Record<string, DdbAttr>)[":pk"]?.S === "USER#u1",
    );
    expect(erasureQueries.length).toBeGreaterThanOrEqual(1);
    expect(erasureQueries.every((c) => c.body.ConsistentRead === true)).toBe(true);
    expect(await transport.isUserDeleted("u1")).toBe(true);
    expect(await transport.isUserDeleted("u-active")).toBe(false);
    expect(await transport.readUserProgress("u1", "g1")).toBeNull();
    const reactions = await transport.listGameReactions("g1");
    expect(reactions).toHaveLength(1);
    expect(reactions[0]?.userId).toBeNull();

    // Tombstone atomically rejects post-deletion progress and reaction writes for u1.
    await expect(
      transport.putUserProgress("u1", {
        gameId: "g1",
        gameKind: "influence",
        cueKey: "cue-3",
        elapsedMs: 1000,
        canonicalSequence: 20,
        cursor: null,
        audience: null,
        progressRatio: 0.5,
        completed: false,
        followingLive: false,
        updatedAtMs: 9_000,
      }),
    ).rejects.toBeInstanceOf(WatchUserDeletedError);
    await expect(
      transport.recordMomentReaction({
        gameId: "g1",
        gameKind: "influence",
        cueHash: "ch2",
        viewerKeyHash: "vh1",
        userId: "u1",
        cueKey: "cue-3",
        previousCueKey: null,
        sentiment: "up",
        tapCount: 1,
        elapsedMs: 200,
        cueDurationMs: 4000,
        boundaryDistanceMs: 200,
        activePart: "speech",
        audience: null,
        playbackMode: "replay",
        nowMs: 9_500,
      }),
    ).rejects.toBeInstanceOf(WatchUserDeletedError);
    expect(await transport.readUserProgress("u1", "g1")).toBeNull();
    expect(fake.store.has("USER#u1::REACTION_REF#g1#ch2#vh1")).toBe(false);
    expect(fake.store.has("USER#u1::DELETED")).toBe(true);
  });

  test("dedupes unique views, tracks reaction flips & tap caps, and clears dirty markers conditionally", async () => {
    const fake = createFakeDynamoFetch();
    const transport = createAwsSigV4WatchStateTransport(
      { region: "us-west-1", tableName: "HouseWatchState-test" },
      { resolveCredentials: MOCK_CREDS, fetchFn: fake.fetchFn },
    );

    expect(await transport.recordUniqueView("g1", "dedupe-a", 9999999, 1_000)).toEqual({ counted: true });
    expect(await transport.recordUniqueView("g1", "dedupe-a", 9999999, 1_100)).toEqual({ counted: false });
    expect(await transport.recordUniqueView("g1", "dedupe-b", 9999999, 1_200)).toEqual({ counted: true });

    expect(
      await transport.recordMomentReaction({
        gameId: "g1",
        gameKind: "influence",
        cueHash: "ch1",
        viewerKeyHash: "vh1",
        userId: null,
        cueKey: "cue-1",
        previousCueKey: null,
        sentiment: "up",
        tapCount: 6,
        elapsedMs: 400,
        cueDurationMs: 4000,
        boundaryDistanceMs: 400,
        activePart: "speech",
        audience: null,
        playbackMode: "replay",
        nowMs: 2_000,
      }),
    ).toEqual({ sentiment: "up", tapCount: 6 });

    // Accumulate taps up to cap 10 without double-counting unique upReactionCount.
    expect(
      await transport.recordMomentReaction({
        gameId: "g1",
        gameKind: "influence",
        cueHash: "ch1",
        viewerKeyHash: "vh1",
        userId: null,
        cueKey: "cue-1",
        previousCueKey: null,
        sentiment: "up",
        tapCount: 7,
        elapsedMs: 900,
        cueDurationMs: 4000,
        boundaryDistanceMs: 900,
        activePart: "speech",
        audience: null,
        playbackMode: "replay",
        nowMs: 2_500,
      }),
    ).toEqual({ sentiment: "up", tapCount: 10 });

    // Flipping sentiment adjusts up -> down cleanly.
    expect(
      await transport.recordMomentReaction({
        gameId: "g1",
        gameKind: "influence",
        cueHash: "ch1",
        viewerKeyHash: "vh1",
        userId: null,
        cueKey: "cue-1",
        previousCueKey: null,
        sentiment: "down",
        tapCount: 2,
        elapsedMs: 1200,
        cueDurationMs: 4000,
        boundaryDistanceMs: 1200,
        activePart: "speech",
        audience: null,
        playbackMode: "replay",
        nowMs: 3_000,
      }),
    ).toEqual({ sentiment: "down", tapCount: 2 });

    const stats = await transport.readGameStats("g1");
    expect(stats).toEqual({
      gameId: "g1",
      viewCount: 2,
      upReactionCount: 0,
      downReactionCount: 1,
      statsVersion: 4,
      updatedAtMs: 3_000,
    });

    const dirty = await transport.listDirtyGames();
    expect(dirty).toHaveLength(1);
    expect(dirty[0]).toMatchObject({
      gameId: "g1",
      dirtyAtMs: 3_000,
      dirtyRevision: 5,
      hasViews: true,
      hasReactions: true,
    });
    const tokenAt5 = dirty[0]!.dirtyToken;
    expect(typeof tokenAt5).toBe("string");
    expect(tokenAt5!.length).toBeGreaterThan(8);

    // Stale token fails conditional delete even when a later write commits with an older/equal timestamp!
    expect(await transport.clearDirtyGameIfUnchanged("g1", 3_000, 4, "stale-token")).toBe(false);
    // Out-of-order late write with smaller timestamp (2_500 < 3_000) rotates dirtyToken and bumps dirtyRevision -> 6.
    expect(await transport.recordUniqueView("g1", "dedupe-late", 9999999, 2_500)).toEqual({ counted: true });
    expect(await transport.clearDirtyGameIfUnchanged("g1", 3_000, 5, tokenAt5)).toBe(false);
    const dirtyAt6 = (await transport.listDirtyGames())[0]!;
    expect(dirtyAt6.dirtyRevision).toBe(6);
    expect(dirtyAt6.dirtyToken).not.toBe(tokenAt5);
    expect(await transport.clearDirtyGameIfUnchanged("g1", 2_500, 6, dirtyAt6.dirtyToken)).toBe(true);
    expect(await transport.listDirtyGames()).toEqual([]);

    // ABA protection: after clearing DIRTY_GAME, a new view recreates dirtyRevision=1 with a fresh token;
    // a slow overlapping flusher holding the old token MUST NOT clear the recreated marker.
    expect(await transport.recordUniqueView("g1", "dedupe-aba-1", 9999999, 4_000)).toEqual({ counted: true });
    const firstMarker = (await transport.listDirtyGames())[0]!;
    expect(firstMarker.dirtyRevision).toBe(1);
    // Flush A clears it cleanly.
    expect(await transport.clearDirtyGameIfUnchanged("g1", firstMarker.dirtyAtMs, firstMarker.dirtyRevision, firstMarker.dirtyToken)).toBe(true);
    // New view recreates DIRTY_GAME with dirtyRevision=1 again, but a fresh non-reusable dirtyToken.
    expect(await transport.recordUniqueView("g1", "dedupe-aba-2", 9999999, 5_000)).toEqual({ counted: true });
    const recreatedMarker = (await transport.listDirtyGames())[0]!;
    expect(recreatedMarker.dirtyRevision).toBe(1);
    expect(recreatedMarker.dirtyToken).not.toBe(firstMarker.dirtyToken);
    // Stale Flush B holding firstMarker's revision=1 and token MUST fail conditional delete.
    expect(await transport.clearDirtyGameIfUnchanged("g1", firstMarker.dirtyAtMs, firstMarker.dirtyRevision, firstMarker.dirtyToken)).toBe(false);
    expect(await transport.listDirtyGames()).toHaveLength(1);
    // Current Flush C holding recreatedMarker's token succeeds.
    expect(await transport.clearDirtyGameIfUnchanged("g1", recreatedMarker.dirtyAtMs, recreatedMarker.dirtyRevision, recreatedMarker.dirtyToken)).toBe(true);
    expect(await transport.listDirtyGames()).toEqual([]);

    // All view and reaction commits happen atomically via TransactWriteItems (never split Put+Update).
    const transactCalls = fake.calls.filter((c) => c.target === "DynamoDB_20120810.TransactWriteItems");
    expect(transactCalls.length).toBe(9);
  });

  test("retries optimistic concurrency conflicts on moment reactions and TransactionConflict on views without double-counting", async () => {
    const viewFake = createFakeDynamoFetch({ injectConflictOnFirstTransact: true });
    const viewTransport = createAwsSigV4WatchStateTransport(
      { region: "us-west-1", tableName: "HouseWatchState-test" },
      { resolveCredentials: MOCK_CREDS, fetchFn: viewFake.fetchFn },
    );
    expect(await viewTransport.recordUniqueView("g-race", "dedupe-1", 9999999, 5_000)).toEqual({ counted: true });
    expect((await viewTransport.readGameStats("g-race"))?.viewCount).toBe(1);

    // Simulate a concurrent overlapping writer committing version 1 of the same (game, cue, viewer)
    // right between GetItem and TransactWriteItems. Retry must re-read version 1 (with ConsistentRead)
    // and merge taps WITHOUT double-incrementing upReactionCount.
    const reactFake = createFakeDynamoFetch({
      onBeforeFirstTransact: (store) => {
        store.set("GAME_REACTIONS#g-race::ch1#vh1", {
          pk: { S: "GAME_REACTIONS#g-race" },
          sk: { S: "ch1#vh1" },
          gameId: { S: "g-race" },
          gameKind: { S: "influence" },
          cueHash: { S: "ch1" },
          viewerKeyHash: { S: "vh1" },
          cueKey: { S: "cue-1" },
          sentiment: { S: "up" },
          tapCount: { N: "2" },
          elapsedMs: { N: "100" },
          boundaryDistanceMs: { N: "100" },
          activePart: { S: "speech" },
          playbackMode: { S: "replay" },
          firstReactedAtMs: { N: "4900" },
          updatedAtMs: { N: "4950" },
          version: { N: "1" },
        });
        store.set("GAME#g-race::STATS", {
          pk: { S: "GAME#g-race" },
          sk: { S: "STATS" },
          gameId: { S: "g-race" },
          upReactionCount: { N: "1" },
          downReactionCount: { N: "0" },
          updatedAtMs: { N: "4950" },
        });
      },
    });
    const reactTransport = createAwsSigV4WatchStateTransport(
      { region: "us-west-1", tableName: "HouseWatchState-test" },
      { resolveCredentials: MOCK_CREDS, fetchFn: reactFake.fetchFn },
    );

    const res = await reactTransport.recordMomentReaction({
      gameId: "g-race",
      gameKind: "influence",
      cueHash: "ch1",
      viewerKeyHash: "vh1",
      userId: null,
      cueKey: "cue-1",
      previousCueKey: null,
      sentiment: "up",
      tapCount: 3,
      elapsedMs: 500,
      cueDurationMs: 4000,
      boundaryDistanceMs: 500,
      activePart: "speech",
      audience: null,
      playbackMode: "replay",
      nowMs: 5_000,
    });
    expect(res).toEqual({ sentiment: "up", tapCount: 5 });

    const stats = await reactTransport.readGameStats("g-race");
    expect(stats?.upReactionCount).toBe(1);
    expect(stats?.downReactionCount).toBe(0);

    const getCalls = reactFake.calls.filter((c) => c.target === "DynamoDB_20120810.GetItem" && (c.body.Key as DdbItem).pk?.S === "GAME_REACTIONS#g-race");
    expect(getCalls.length).toBe(2);
    expect(getCalls.every((c) => c.body.ConsistentRead === true)).toBe(true);
  });

  test("preserves REACTION_REF when anonymization fails transiently and cleans up genuinely absent reaction refs", async () => {
    const fake = createFakeDynamoFetch({ failFirstReactionAnonymizeOnce: true });
    const transport = createAwsSigV4WatchStateTransport(
      { region: "us-west-1", tableName: "HouseWatchState-test" },
      { resolveCredentials: MOCK_CREDS, fetchFn: fake.fetchFn },
    );

    await transport.recordMomentReaction({
      gameId: "g-del",
      gameKind: "influence",
      cueHash: "ch-live",
      viewerKeyHash: "vh-live",
      userId: "u-del",
      cueKey: "cue-1",
      previousCueKey: null,
      sentiment: "up",
      tapCount: 1,
      elapsedMs: 400,
      cueDurationMs: 4000,
      boundaryDistanceMs: 400,
      activePart: "speech",
      audience: null,
      playbackMode: "replay",
      nowMs: 1_000,
    });
    // Add an orphan REACTION_REF whose reaction item no longer exists.
    fake.store.set("USER#u-del::REACTION_REF#g-del#ch-missing#vh-missing", {
      pk: { S: "USER#u-del" },
      sk: { S: "REACTION_REF#g-del#ch-missing#vh-missing" },
      gameId: { S: "g-del" },
      cueHash: { S: "ch-missing" },
      viewerKeyHash: { S: "vh-missing" },
    });

    // First deletion attempt hits simulated throttling on REMOVE userId -> must throw
    // AND keep the REACTION_REF intact so a retry can discover and anonymize it.
    await expect(transport.deleteUserWatchData("u-del")).rejects.toThrow("ProvisionedThroughputExceededException");
    expect(fake.store.has("USER#u-del::REACTION_REF#g-del#ch-live#vh-live")).toBe(true);
    expect((await transport.listGameReactions("g-del"))[0]?.userId).toBe("u-del");

    // Retry succeeds: anonymizes the live reaction, removes both refs, and does not create a stub for the missing reaction.
    expect(await transport.deleteUserWatchData("u-del")).toEqual({
      deletedProgressCount: 0,
      anonymizedReactionCount: 1,
    });
    expect(fake.store.has("USER#u-del::REACTION_REF#g-del#ch-live#vh-live")).toBe(false);
    expect(fake.store.has("USER#u-del::REACTION_REF#g-del#ch-missing#vh-missing")).toBe(false);
    expect(fake.store.has("GAME_REACTIONS#g-del::ch-missing#vh-missing")).toBe(false);
    expect((await transport.listGameReactions("g-del"))[0]?.userId).toBeNull();
  });

  test("enforces durable per-viewer/game unique-cue cap with anonymous TTL while allowing updates to already-reacted cues", async () => {
    const fake = createFakeDynamoFetch();
    const transport = createAwsSigV4WatchStateTransport(
      { region: "us-west-1", tableName: "HouseWatchState-test" },
      { resolveCredentials: MOCK_CREDS, fetchFn: fake.fetchFn },
    );

    const baseNow = 1_797_700_000_000;
    for (let i = 0; i < WATCH_MAX_REACTED_CUES_PER_VIEWER_PER_GAME; i++) {
      await transport.recordMomentReaction({
        gameId: "g-cap",
        gameKind: "influence",
        cueHash: `ch-${i}`,
        viewerKeyHash: "vh-anon",
        userId: null,
        cueKey: `cue-${i}`,
        previousCueKey: null,
        sentiment: "up",
        tapCount: 1,
        elapsedMs: 300,
        cueDurationMs: 4000,
        boundaryDistanceMs: 300,
        activePart: "speech",
        audience: null,
        playbackMode: "replay",
        nowMs: baseNow + i,
      });
    }

    // Anonymous reaction items carry a 7-day TTL and the cap counter carries a 48h TTL.
    const firstReactionItem = fake.store.get("GAME_REACTIONS#g-cap::ch-0#vh-anon");
    expect(Number(firstReactionItem?.ttl?.N)).toBe(Math.floor(baseNow / 1000) + 7 * 86_400);
    const capItem = fake.store.get("REACTION_CAP#g-cap::vh-anon");
    expect(Number(capItem?.uniqueCueCount?.N)).toBe(WATCH_MAX_REACTED_CUES_PER_VIEWER_PER_GAME);
    expect(Number(capItem?.ttl?.N)).toBeGreaterThanOrEqual(Math.floor(baseNow / 1000) + 48 * 3_600);

    // 51st distinct cue for the same (game, viewer) is rejected atomically.
    await expect(
      transport.recordMomentReaction({
        gameId: "g-cap",
        gameKind: "influence",
        cueHash: "ch-overflow",
        viewerKeyHash: "vh-anon",
        userId: null,
        cueKey: "cue-overflow",
        previousCueKey: null,
        sentiment: "up",
        tapCount: 1,
        elapsedMs: 300,
        cueDurationMs: 4000,
        boundaryDistanceMs: 300,
        activePart: "speech",
        audience: null,
        playbackMode: "replay",
        nowMs: baseNow + 999,
      }),
    ).rejects.toBeInstanceOf(WatchReactionCapExceededError);
    expect(fake.store.has("GAME_REACTIONS#g-cap::ch-overflow#vh-anon")).toBe(false);

    // Updating or flipping sentiment on an ALREADY reacted cue still succeeds.
    expect(
      await transport.recordMomentReaction({
        gameId: "g-cap",
        gameKind: "influence",
        cueHash: "ch-0",
        viewerKeyHash: "vh-anon",
        userId: null,
        cueKey: "cue-0",
        previousCueKey: null,
        sentiment: "down",
        tapCount: 2,
        elapsedMs: 400,
        cueDurationMs: 4000,
        boundaryDistanceMs: 400,
        activePart: "speech",
        audience: null,
        playbackMode: "replay",
        nowMs: baseNow + 1_500,
      }),
    ).toEqual({ sentiment: "down", tapCount: 2 });
  });

  test("exhausts reaction pagination beyond 50 Query pages so dirty flushes never truncate rows", async () => {
    const fake = createFakeDynamoFetch({ queryPageSize: 1 });
    const transport = createAwsSigV4WatchStateTransport(
      { region: "us-west-1", tableName: "HouseWatchState-test" },
      { resolveCredentials: MOCK_CREDS, fetchFn: fake.fetchFn },
    );

    // Seed 55 reactions across two viewers -> 55 paginated Query pages.
    for (let i = 0; i < 55; i++) {
      await transport.recordMomentReaction({
        gameId: "g-pages",
        gameKind: "influence",
        cueHash: `ch-${String(i).padStart(3, "0")}`,
        viewerKeyHash: i < 30 ? "vh-a" : "vh-b",
        userId: null,
        cueKey: `cue-${i}`,
        previousCueKey: null,
        sentiment: "up",
        tapCount: 1,
        elapsedMs: 100,
        cueDurationMs: 4000,
        boundaryDistanceMs: 100,
        activePart: "speech",
        audience: null,
        playbackMode: "replay",
        nowMs: 10_000 + i,
      });
    }

    const reactions = await transport.listGameReactions("g-pages");
    expect(reactions).toHaveLength(55);
  });

  test("deleteOrphanGameWatchData removes STATS, GAME_ELIGIBLE, GAME_REACTIONS, DIRTY_REACTIONS, REACTION_CAP, and user REACTION_REF rows", async () => {
    const fake = createFakeDynamoFetch();
    const transport = createAwsSigV4WatchStateTransport(
      { region: "us-west-1", tableName: "HouseWatchState-test" },
      { resolveCredentials: MOCK_CREDS, fetchFn: fake.fetchFn },
    );

    await transport.markWatchableGame?.("g-orphan", "influence", 900);
    await transport.recordUniqueView("g-orphan", "dedupe-1", 9999999, 1_000);
    await transport.recordMomentReaction({
      gameId: "g-orphan",
      gameKind: "influence",
      cueHash: "ch-1",
      viewerKeyHash: "vh-1",
      userId: "u-orphan",
      cueKey: "cue-1",
      previousCueKey: null,
      sentiment: "up",
      tapCount: 1,
      elapsedMs: 100,
      cueDurationMs: 4000,
      boundaryDistanceMs: 100,
      activePart: "speech",
      audience: null,
      playbackMode: "replay",
      nowMs: 2_000,
    });
    expect(await transport.isWatchableGameMarked?.("g-orphan", "influence")).toBe(true);
    expect(await transport.readGameStats("g-orphan")).not.toBeNull();
    expect(await transport.listGameReactions("g-orphan")).toHaveLength(1);
    expect((await transport.listDirtyGameReactionsPage("g-orphan")).items).toHaveLength(1);
    expect(fake.store.has("USER#u-orphan::REACTION_REF#g-orphan#ch-1#vh-1")).toBe(true);
    expect(fake.store.has("REACTION_CAP#g-orphan::vh-1")).toBe(true);

    await transport.deleteOrphanGameWatchData("g-orphan");

    expect(await transport.isWatchableGameMarked?.("g-orphan", "influence")).toBe(false);
    expect(await transport.readGameStats("g-orphan")).toBeNull();
    expect(await transport.listGameReactions("g-orphan")).toEqual([]);
    expect((await transport.listDirtyGameReactionsPage("g-orphan")).items).toEqual([]);
    expect(fake.store.has("USER#u-orphan::REACTION_REF#g-orphan#ch-1#vh-1")).toBe(false);
    expect(fake.store.has("REACTION_CAP#g-orphan::vh-1")).toBe(false);
  });

  test("readUserWatchProgressBatch backs off and throws WatchBatchReadIncompleteError after exhausting unprocessed key retries", async () => {
    const fake = createFakeDynamoFetch({ alwaysLeaveUnprocessedBatchKey: true });
    const sleepCalls: number[] = [];
    const transport = createAwsSigV4WatchStateTransport(
      { region: "us-west-1", tableName: "HouseWatchState-test" },
      {
        resolveCredentials: MOCK_CREDS,
        fetchFn: fake.fetchFn,
        sleepMs: async (ms) => {
          sleepCalls.push(ms);
        },
      },
    );

    await expect(transport.readUserProgressBatch("u1", ["g1", "g2"])).rejects.toBeInstanceOf(
      WatchBatchReadIncompleteError,
    );
    expect(sleepCalls).toEqual([25, 50, 100, 200]);
  });

  test("putUserProgress omits unused GSI attributes and delayed reaction retries never regress updatedAtMs or lose dirty deltas", async () => {
    const fake = createFakeDynamoFetch();
    const transport = createAwsSigV4WatchStateTransport(
      { region: "us-west-1", tableName: "HouseWatchState-test" },
      { resolveCredentials: MOCK_CREDS, fetchFn: fake.fetchFn, sleepMs: async () => {} },
    );

    await transport.putUserProgress("u1", {
      gameId: "g-gsi",
      gameKind: "influence",
      cueKey: "r1:1",
      elapsedMs: 500,
      canonicalSequence: 2,
      cursor: null,
      audience: null,
      progressRatio: 0.2,
      completed: false,
      followingLive: false,
      updatedAtMs: 10_000,
    });
    const storedProgress = fake.store.get("USER#u1::EPISODE#g-gsi");
    expect(storedProgress).toBeDefined();
    expect(storedProgress?.userPk).toBeUndefined();
    expect(storedProgress?.updatedAtIso).toBeUndefined();

    // Commit version 1 at ts=5_000, then a delayed write with older nowMs=4_000 commits version 2:
    // updatedAtMs must not regress below 5_000 and version must increment to 2 in DIRTY_REACTIONS.
    await transport.recordMomentReaction({
      gameId: "g-retry",
      gameKind: "influence",
      cueHash: "ch-1",
      viewerKeyHash: "vh-1",
      userId: "u1",
      cueKey: "r1:1",
      previousCueKey: null,
      sentiment: "up",
      tapCount: 1,
      elapsedMs: 200,
      cueDurationMs: 4000,
      boundaryDistanceMs: 200,
      activePart: "speech",
      audience: null,
      playbackMode: "replay",
      nowMs: 5_000,
    });
    await transport.recordMomentReaction({
      gameId: "g-retry",
      gameKind: "influence",
      cueHash: "ch-1",
      viewerKeyHash: "vh-1",
      userId: "u1",
      cueKey: "r1:1",
      previousCueKey: null,
      sentiment: "down",
      tapCount: 2,
      elapsedMs: 300,
      cueDurationMs: 4000,
      boundaryDistanceMs: 300,
      activePart: "speech",
      audience: null,
      playbackMode: "replay",
      nowMs: 4_000,
    });

    const page = await transport.listDirtyGameReactionsPage("g-retry");
    expect(page.items).toHaveLength(1);
    expect(page.items[0]?.version).toBe(2);
    expect(page.items[0]?.sentiment).toBe("down");
    expect(page.items[0]?.updatedAtMs).toBe(5_000);

    // Clearing version 1 does NOT remove version 2; clearing version 2 drains it.
    expect(await transport.clearDirtyGameReactionIfUnchanged("g-retry", "ch-1", "vh-1", 1)).toBe(false);
    expect(await transport.clearDirtyGameReactionIfUnchanged("g-retry", "ch-1", "vh-1", 2)).toBe(true);
    expect((await transport.listDirtyGameReactionsPage("g-retry")).items).toEqual([]);
  });

  test("recordMomentReaction ignores stale out-of-order bursts from the same clientSessionId while allowing new sessions", async () => {
    const fake = createFakeDynamoFetch();
    const transport = createAwsSigV4WatchStateTransport(
      { region: "us-west-1", tableName: "HouseWatchState-test" },
      { resolveCredentials: MOCK_CREDS, fetchFn: fake.fetchFn, sleepMs: async () => {} },
    );

    // Newer keepalive teardown burst (seq=2, down) arrives first.
    const newer = await transport.recordMomentReaction({
      gameId: "g-order",
      gameKind: "influence",
      cueHash: "ch-order",
      viewerKeyHash: "vh-order",
      userId: "u1",
      cueKey: "r1:1",
      previousCueKey: null,
      sentiment: "down",
      tapCount: 1,
      elapsedMs: 500,
      cueDurationMs: 4000,
      boundaryDistanceMs: 500,
      activePart: "speech",
      audience: null,
      playbackMode: "replay",
      nowMs: 10_000,
      clientSessionId: "sess-mount-1",
      clientSeq: 2,
    });
    expect(newer).toEqual({ sentiment: "down", tapCount: 1 });

    // Delayed earlier in-flight burst (seq=1, up) from the SAME mount arrives late -> ignored.
    const stale = await transport.recordMomentReaction({
      gameId: "g-order",
      gameKind: "influence",
      cueHash: "ch-order",
      viewerKeyHash: "vh-order",
      userId: "u1",
      cueKey: "r1:1",
      previousCueKey: null,
      sentiment: "up",
      tapCount: 3,
      elapsedMs: 200,
      cueDurationMs: 4000,
      boundaryDistanceMs: 200,
      activePart: "speech",
      audience: null,
      playbackMode: "replay",
      nowMs: 10_500,
      clientSessionId: "sess-mount-1",
      clientSeq: 1,
    });
    expect(stale).toEqual({ sentiment: "down", tapCount: 1 });

    const statsAfterStale = await transport.readGameStats("g-order");
    expect(statsAfterStale?.downReactionCount).toBe(1);
    expect(statsAfterStale?.upReactionCount).toBe(0);

    // A fresh browser mount (different clientSessionId, seq=1) CAN change sentiment normally.
    const nextMount = await transport.recordMomentReaction({
      gameId: "g-order",
      gameKind: "influence",
      cueHash: "ch-order",
      viewerKeyHash: "vh-order",
      userId: "u1",
      cueKey: "r1:1",
      previousCueKey: null,
      sentiment: "up",
      tapCount: 2,
      elapsedMs: 600,
      cueDurationMs: 4000,
      boundaryDistanceMs: 600,
      activePart: "speech",
      audience: null,
      playbackMode: "replay",
      nowMs: 11_000,
      clientSessionId: "sess-mount-2",
      clientSeq: 1,
    });
    expect(nextMount).toEqual({ sentiment: "up", tapCount: 2 });
    const statsAfterNewMount = await transport.readGameStats("g-order");
    expect(statsAfterNewMount?.upReactionCount).toBe(1);
    expect(statsAfterNewMount?.downReactionCount).toBe(0);
  });
});
