import { randomUUID } from "node:crypto";
import {
  WATCH_MAX_REACTED_CUES_PER_VIEWER_PER_GAME,
  WATCH_MAX_TAPS_PER_CUE,
  parseReactionSessionsJson,
  reconcileReactionSessionWrite,
  serializeReactionSessionsJson,
  type WatchAudience,
  type WatchGameKind,
  type WatchMomentActivePart,
  type WatchMomentSentiment,
  type WatchPlaybackMode,
  type WatchProgressCardSummary,
  type WatchProgressRecord,
} from "@influence/engine/watch-tracking";
import {
  resolveAwsRuntimeCredentials,
  signAwsV4Request,
  type AwsCredentialResolver,
} from "./aws-sigv4.js";

export interface WatchStateTableConfig {
  region: string;
  tableName: string;
}

export interface CloudWatchGameStats {
  gameId: string;
  viewCount: number;
  upReactionCount: number;
  downReactionCount: number;
  statsVersion: number;
  updatedAtMs: number;
  statsDirtyToken?: string | null;
}

export interface CloudDirtyStatsGame {
  gameId: string;
  dirtyAtMs: number;
  dirtyToken: string;
}

export interface CloudMomentReactionWrite {
  gameId: string;
  gameKind: WatchGameKind;
  cueHash: string;
  viewerKeyHash: string;
  userId: string | null;
  cueKey: string;
  previousCueKey: string | null;
  sentiment: WatchMomentSentiment;
  tapCount: number;
  elapsedMs: number;
  cueDurationMs: number | null;
  boundaryDistanceMs: number;
  activePart: WatchMomentActivePart;
  audience: WatchAudience | null;
  playbackMode: WatchPlaybackMode;
  nowMs: number;
  clientSessionId?: string | null;
  clientSeq?: number | null;
  clientRunId?: number | null;
  clientRunTapCount?: number | null;
}

export interface CloudMomentReactionRecord {
  gameId: string;
  gameKind: WatchGameKind;
  cueHash: string;
  viewerKeyHash: string;
  userId: string | null;
  cueKey: string;
  previousCueKey: string | null;
  sentiment: WatchMomentSentiment;
  tapCount: number;
  elapsedMs: number;
  cueDurationMs: number | null;
  boundaryDistanceMs: number;
  activePart: WatchMomentActivePart;
  audience: WatchAudience | null;
  playbackMode: WatchPlaybackMode;
  firstReactedAtMs: number;
  updatedAtMs: number;
  version: number;
  clientSessionsJson?: string | null;
}

export interface CloudDirtyWatchGame {
  gameId: string;
  dirtyAtMs: number;
  dirtyRevision: number;
  dirtyToken: string | null;
  hasViews: boolean;
  hasReactions: boolean;
}

export interface WatchTransportRequestOptions {
  /** Absolute epoch-ms deadline; requests and retries abort cleanly once reached. */
  deadlineMs?: number;
}

export interface CloudWatchStateTransport {
  readUserProgress(userId: string, gameId: string): Promise<WatchProgressRecord | null>;
  readUserProgressBatch(
    userId: string,
    gameIds: readonly string[],
  ): Promise<Record<string, WatchProgressCardSummary>>;
  putUserProgress(userId: string, progress: WatchProgressRecord): Promise<{ saved: boolean }>;
  recordUniqueView(
    gameId: string,
    dedupeKey: string,
    ttlEpochSeconds: number,
    nowMs: number,
  ): Promise<{ counted: boolean }>;
  recordMomentReaction(record: CloudMomentReactionWrite): Promise<{
    sentiment: WatchMomentSentiment;
    tapCount: number;
  }>;
  listDirtyGames(limit?: number, afterGameId?: string): Promise<CloudDirtyWatchGame[]>;
  listDirtyStatsGames?(
    limit?: number,
    afterGameId?: string,
    options?: WatchTransportRequestOptions,
  ): Promise<CloudDirtyStatsGame[]>;
  clearDirtyStatsGameIfUnchanged?(
    gameId: string,
    flushedDirtyToken: string,
    options?: WatchTransportRequestOptions,
  ): Promise<boolean>;
  readGameStats(
    gameId: string,
    options?: WatchTransportRequestOptions,
  ): Promise<CloudWatchGameStats | null>;
  readGameStatsBatch?(
    gameIds: readonly string[],
    options?: WatchTransportRequestOptions,
  ): Promise<Map<string, CloudWatchGameStats>>;
  listGameReactions(gameId: string): Promise<CloudMomentReactionRecord[]>;
  listDirtyGameReactionsPage(
    gameId: string,
    limit?: number,
  ): Promise<{ items: CloudMomentReactionRecord[]; hasMore: boolean }>;
  clearDirtyGameReactionIfUnchanged(
    gameId: string,
    cueHash: string,
    viewerKeyHash: string,
    flushedVersion: number,
  ): Promise<boolean>;
  clearDirtyGameIfUnchanged(
    gameId: string,
    flushedDirtyAtMs: number,
    flushedDirtyRevision?: number,
    flushedDirtyToken?: string | null,
  ): Promise<boolean>;
  deleteOrphanGameWatchData(gameId: string): Promise<void>;
  markWatchableGame?(gameId: string, gameKind: WatchGameKind, nowMs?: number): Promise<void>;
  isWatchableGameMarked?(gameId: string, gameKind: WatchGameKind): Promise<boolean>;
  isUserDeleted(userId: string): Promise<boolean>;
  deleteUserWatchData(userId: string): Promise<{
    deletedProgressCount: number;
    anonymizedReactionCount: number;
  }>;
}

export class WatchBatchReadIncompleteError extends Error {
  constructor(readonly unprocessedCount: number) {
    super(`Watch progress batch read left ${unprocessedCount} unprocessed key(s) after retries`);
    this.name = "WatchBatchReadIncompleteError";
  }
}

export class WatchBudgetExceededError extends Error {
  constructor(message = "Watch flush wall-clock budget exceeded") {
    super(message);
    this.name = "WatchBudgetExceededError";
  }
}

export class WatchUserDeletedError extends Error {
  constructor(readonly userId: string) {
    super("Account has been deleted");
    this.name = "WatchUserDeletedError";
  }
}

export class WatchReactionCapExceededError extends Error {
  constructor(readonly gameId: string) {
    super("Reaction limit reached for this game");
    this.name = "WatchReactionCapExceededError";
  }
}

let customWatchStateTransport: CloudWatchStateTransport | null = null;

export function setCloudWatchStateTransportForTests(
  transport: CloudWatchStateTransport | null,
): void {
  customWatchStateTransport = transport;
}

export function configuredWatchStateEnv(
  env: NodeJS.ProcessEnv = process.env,
): WatchStateTableConfig | null {
  const tableName = env.HOUSE_WATCH_STATE_TABLE?.trim();
  if (!tableName) return null;
  const region = (env.AWS_REGION ?? env.AWS_DEFAULT_REGION ?? "us-west-1").trim();
  return { region, tableName };
}

export function isCloudWatchStateActive(env: NodeJS.ProcessEnv = process.env): boolean {
  return Boolean(customWatchStateTransport || configuredWatchStateEnv(env));
}

export function resolveCloudWatchStateTransport(
  env: NodeJS.ProcessEnv = process.env,
): CloudWatchStateTransport | null {
  if (customWatchStateTransport) return customWatchStateTransport;
  const config = configuredWatchStateEnv(env);
  if (!config) return null;
  return createAwsSigV4WatchStateTransport(config);
}

type DdbAttr =
  | { S: string }
  | { N: string }
  | { BOOL: boolean }
  | { NULL: true };

type DdbItem = Record<string, DdbAttr>;

interface DynamoErrorPayload {
  __type?: string;
  message?: string;
  Message?: string;
  CancellationReasons?: Array<{ Code?: string; Message?: string }>;
}

class DynamoWatchError extends Error {
  constructor(
    readonly action: string,
    readonly status: number,
    readonly errorType: string,
    readonly cancellationReasons: Array<{ Code?: string; Message?: string }>,
    detail: string,
  ) {
    super(`DynamoDB ${action} failed (${status} ${errorType}): ${detail.slice(0, 240)}`);
    this.name = "DynamoWatchError";
  }

  get isConditionalCheckFailed(): boolean {
    return this.errorType.endsWith("ConditionalCheckFailedException");
  }

  isTransactionConditionalFailureAt(index: number): boolean {
    return (
      this.errorType.endsWith("TransactionCanceledException")
      && this.cancellationReasons[index]?.Code === "ConditionalCheckFailed"
    );
  }

  get isTransactionConflict(): boolean {
    return (
      this.errorType.endsWith("TransactionCanceledException")
      && this.cancellationReasons.some((reason) => reason.Code === "TransactionConflict")
    );
  }
}

function readStr(item: DdbItem | undefined, key: string): string | null {
  const attr = item?.[key];
  return attr && "S" in attr ? attr.S : null;
}

function readNum(item: DdbItem | undefined, key: string): number | null {
  const attr = item?.[key];
  if (!attr || !("N" in attr)) return null;
  const parsed = Number(attr.N);
  return Number.isFinite(parsed) ? parsed : null;
}

function readBool(item: DdbItem | undefined, key: string): boolean {
  const attr = item?.[key];
  return Boolean(attr && "BOOL" in attr && attr.BOOL);
}

function decodeGameStatsItem(
  item: DdbItem | undefined,
  fallbackGameId?: string,
): CloudWatchGameStats | null {
  if (!item) return null;
  const pk = readStr(item, "pk");
  const gameId =
    readStr(item, "gameId")
    ?? (pk?.startsWith("GAME#") ? pk.slice("GAME#".length) : null)
    ?? fallbackGameId
    ?? null;
  if (!gameId) return null;
  const statsDirtyToken = readStr(item, "statsDirtyToken");
  return {
    gameId,
    viewCount: Math.max(0, Math.round(readNum(item, "viewCount") ?? 0)),
    upReactionCount: Math.max(0, Math.round(readNum(item, "upReactionCount") ?? 0)),
    downReactionCount: Math.max(0, Math.round(readNum(item, "downReactionCount") ?? 0)),
    statsVersion: Math.max(0, Math.round(readNum(item, "statsVersion") ?? 0)),
    updatedAtMs: Math.max(0, Math.round(readNum(item, "updatedAtMs") ?? 0)),
    ...(statsDirtyToken !== null ? { statsDirtyToken } : {}),
  };
}

function decodeProgressItem(item: DdbItem | undefined): WatchProgressRecord | null {
  if (!item) return null;
  const gameId = readStr(item, "gameId");
  const gameKind = readStr(item, "gameKind");
  const updatedAtMs = readNum(item, "updatedAtMs");
  if (!gameId || (gameKind !== "influence" && gameKind !== "werewolf") || updatedAtMs === null) {
    return null;
  }
  const audienceRaw = readStr(item, "audience");
  const audience: WatchAudience | null =
    audienceRaw === "mystery" || audienceRaw === "omniscient" ? audienceRaw : null;
  const completed = readBool(item, "completed");
  return {
    gameId,
    gameKind,
    cueKey: completed ? null : readStr(item, "cueKey"),
    elapsedMs: completed ? 0 : Math.max(0, Math.round(readNum(item, "elapsedMs") ?? 0)),
    canonicalSequence: completed ? null : readNum(item, "canonicalSequence"),
    cursor: completed ? null : readNum(item, "cursor"),
    audience,
    progressRatio: completed ? 1 : Math.max(0, Math.min(1, readNum(item, "progressRatio") ?? 0)),
    completed,
    followingLive: completed ? false : readBool(item, "followingLive"),
    updatedAtMs,
  };
}

function decodeReactionItem(item: DdbItem | undefined): CloudMomentReactionRecord | null {
  if (!item) return null;
  const gameId = readStr(item, "gameId");
  const gameKind = readStr(item, "gameKind");
  const cueHash = readStr(item, "cueHash");
  const viewerKeyHash = readStr(item, "viewerKeyHash");
  const cueKey = readStr(item, "cueKey");
  const sentiment = readStr(item, "sentiment");
  const activePart = readStr(item, "activePart");
  const playbackMode = readStr(item, "playbackMode");
  const firstReactedAtMs = readNum(item, "firstReactedAtMs");
  const updatedAtMs = readNum(item, "updatedAtMs");
  if (
    !gameId
    || (gameKind !== "influence" && gameKind !== "werewolf")
    || !cueHash
    || !viewerKeyHash
    || !cueKey
    || (sentiment !== "up" && sentiment !== "down")
    || (activePart !== "opening" && activePart !== "thinking" && activePart !== "speech" && activePart !== "scene")
    || (playbackMode !== "live" && playbackMode !== "replay")
    || firstReactedAtMs === null
    || updatedAtMs === null
  ) {
    return null;
  }
  const audienceRaw = readStr(item, "audience");
  const audience: WatchAudience | null =
    audienceRaw === "mystery" || audienceRaw === "omniscient" ? audienceRaw : null;
  return {
    gameId,
    gameKind,
    cueHash,
    viewerKeyHash,
    userId: readStr(item, "userId"),
    cueKey,
    previousCueKey: readStr(item, "previousCueKey"),
    sentiment,
    tapCount: Math.max(1, Math.min(WATCH_MAX_TAPS_PER_CUE, Math.round(readNum(item, "tapCount") ?? 1))),
    elapsedMs: Math.max(0, Math.round(readNum(item, "elapsedMs") ?? 0)),
    cueDurationMs: readNum(item, "cueDurationMs"),
    boundaryDistanceMs: Math.max(0, Math.round(readNum(item, "boundaryDistanceMs") ?? 0)),
    activePart,
    audience,
    playbackMode,
    firstReactedAtMs,
    updatedAtMs,
    version: Math.max(0, Math.round(readNum(item, "version") ?? 0)),
    ...(readStr(item, "clientSessionsJson") !== null
      ? { clientSessionsJson: readStr(item, "clientSessionsJson") }
      : {}),
  };
}

export function createAwsSigV4WatchStateTransport(
  config: WatchStateTableConfig,
  options: {
    fetchFn?: typeof fetch;
    resolveCredentials?: AwsCredentialResolver;
    sleepMs?: (ms: number) => Promise<void>;
  } = {},
): CloudWatchStateTransport {
  const fetchFn = options.fetchFn ?? fetch;
  const resolveCredentials = options.resolveCredentials ?? resolveAwsRuntimeCredentials;
  const sleepMs = options.sleepMs ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const ddbEndpoint = `https://dynamodb.${config.region}.amazonaws.com/`;

  async function ddbRequest<T>(
    targetAction: string,
    bodyObj: Record<string, unknown>,
    deadlineMs?: number,
  ): Promise<T> {
    const checkRemainingMs = (): number => {
      if (deadlineMs === undefined) return 5_000;
      const remaining = Math.floor(deadlineMs - Date.now());
      if (remaining <= 0) throw new WatchBudgetExceededError();
      return Math.min(5_000, remaining);
    };
    checkRemainingMs();
    const body = JSON.stringify(bodyObj);
    const credentials = await resolveCredentials(config.region);
    const timeoutMs = checkRemainingMs();
    const signed = signAwsV4Request({
      method: "POST",
      url: ddbEndpoint,
      region: config.region,
      service: "dynamodb",
      headers: {
        "content-type": "application/x-amz-json-1.0",
        "x-amz-target": `DynamoDB_20120810.${targetAction}`,
      },
      body,
      credentials,
    });
    let response: Response;
    try {
      response = await fetchFn(signed.url, {
        method: "POST",
        headers: signed.headers,
        body,
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      if (deadlineMs !== undefined && Date.now() >= deadlineMs) {
        throw new WatchBudgetExceededError();
      }
      throw error;
    }
    if (!response.ok) {
      const text = await response.text().catch(() => "");
      let parsed: DynamoErrorPayload = {};
      try {
        parsed = JSON.parse(text) as DynamoErrorPayload;
      } catch {
        // Non-JSON response
      }
      throw new DynamoWatchError(
        targetAction,
        response.status,
        parsed.__type ?? "UnknownDynamoError",
        Array.isArray(parsed.CancellationReasons) ? parsed.CancellationReasons : [],
        parsed.message ?? parsed.Message ?? text,
      );
    }
    return (await response.json()) as T;
  }

  return {
    async readUserProgress(userId, gameId) {
      const result = await ddbRequest<{ Item?: DdbItem }>("GetItem", {
        TableName: config.tableName,
        Key: {
          pk: { S: `USER#${userId}` },
          sk: { S: `EPISODE#${gameId}` },
        },
      });
      return decodeProgressItem(result.Item);
    },

    async readUserProgressBatch(userId, gameIds) {
      const uniqueIds = [...new Set(gameIds)];
      const output: Record<string, WatchProgressCardSummary> = {};
      if (uniqueIds.length === 0) return output;

      for (let offset = 0; offset < uniqueIds.length; offset += 100) {
        let pendingKeys: DdbItem[] = uniqueIds.slice(offset, offset + 100).map((gameId) => ({
          pk: { S: `USER#${userId}` },
          sk: { S: `EPISODE#${gameId}` },
        }));

        const maxBatchAttempts = 5;
        for (let attempt = 0; attempt < maxBatchAttempts && pendingKeys.length > 0; attempt++) {
          if (attempt > 0) {
            await sleepMs(25 * 2 ** (attempt - 1));
          }
          const response = await ddbRequest<{
            Responses?: Record<string, DdbItem[]>;
            UnprocessedKeys?: Record<string, { Keys?: DdbItem[] }>;
          }>("BatchGetItem", {
            RequestItems: {
              [config.tableName]: {
                Keys: pendingKeys,
              },
            },
          });
          const rows = response.Responses?.[config.tableName] ?? [];
          for (const row of rows) {
            const decoded = decodeProgressItem(row);
            if (!decoded) continue;
            output[decoded.gameId] = {
              gameId: decoded.gameId,
              progressRatio: decoded.progressRatio,
              completed: decoded.completed,
              audience: decoded.audience,
              updatedAtMs: decoded.updatedAtMs,
            };
          }
          pendingKeys = response.UnprocessedKeys?.[config.tableName]?.Keys ?? [];
        }
        if (pendingKeys.length > 0) {
          throw new WatchBatchReadIncompleteError(pendingKeys.length);
        }
      }
      return output;
    },

    async putUserProgress(userId, progress) {
      const userPk = `USER#${userId}`;
      const item: DdbItem = {
        pk: { S: userPk },
        sk: { S: `EPISODE#${progress.gameId}` },
        gameId: { S: progress.gameId },
        gameKind: { S: progress.gameKind },
        elapsedMs: { N: String(progress.elapsedMs) },
        progressRatio: { N: String(progress.progressRatio) },
        completed: { BOOL: progress.completed },
        followingLive: { BOOL: progress.followingLive },
        updatedAtMs: { N: String(progress.updatedAtMs) },
      };
      if (progress.cueKey !== null) item.cueKey = { S: progress.cueKey };
      if (progress.canonicalSequence !== null) item.canonicalSequence = { N: String(progress.canonicalSequence) };
      if (progress.cursor !== null) item.cursor = { N: String(progress.cursor) };
      if (progress.audience !== null) item.audience = { S: progress.audience };

      const maxAttempts = 4;
      for (let attempt = 0; attempt < maxAttempts; attempt++) {
        try {
          await ddbRequest("TransactWriteItems", {
            TransactItems: [
              {
                ConditionCheck: {
                  TableName: config.tableName,
                  Key: {
                    pk: { S: userPk },
                    sk: { S: "DELETED" },
                  },
                  ConditionExpression: "attribute_not_exists(pk)",
                },
              },
              {
                Put: {
                  TableName: config.tableName,
                  Item: item,
                  ConditionExpression: "attribute_not_exists(updatedAtMs) OR updatedAtMs <= :updatedAtMs",
                  ExpressionAttributeValues: {
                    ":updatedAtMs": { N: String(progress.updatedAtMs) },
                  },
                },
              },
            ],
          });
          return { saved: true };
        } catch (error) {
          if (error instanceof DynamoWatchError && error.isTransactionConditionalFailureAt(0)) {
            throw new WatchUserDeletedError(userId);
          }
          if (error instanceof DynamoWatchError && error.isTransactionConditionalFailureAt(1)) {
            return { saved: false };
          }
          if (error instanceof DynamoWatchError && error.isTransactionConflict && attempt < maxAttempts - 1) {
            await new Promise((resolve) => setTimeout(resolve, 15 + attempt * 20));
            continue;
          }
          throw error;
        }
      }
      throw new Error("Failed to save user watch progress after transaction conflict retries");
    },

    async recordUniqueView(gameId, dedupeKey, ttlEpochSeconds, nowMs) {
      // Commit dedupe key, viewCount/statsVersion increment, and DIRTY_GAME marker
      // with a non-reusable dirtyToken atomically so concurrent flushes can never
      // observe DIRTY_GAME before STATS commits or clear a recreated marker via ABA.
      // Condition the STATS updatedAtMs monotonically so delayed older requests never
      // move aggregate updatedAtMs backwards.
      const maxAttempts = 5;
      let statsUpdatedAtMs = nowMs;
      for (let attempt = 0; attempt < maxAttempts; attempt++) {
        const dirtyToken = randomUUID();
        try {
          await ddbRequest("TransactWriteItems", {
            TransactItems: [
              {
                Put: {
                  TableName: config.tableName,
                  Item: {
                    pk: { S: `VIEW_DEDUPE#${gameId}` },
                    sk: { S: dedupeKey },
                    ttl: { N: String(ttlEpochSeconds) },
                  },
                  ConditionExpression: "attribute_not_exists(pk)",
                },
              },
              {
                Update: {
                  TableName: config.tableName,
                  Key: {
                    pk: { S: `GAME#${gameId}` },
                    sk: { S: "STATS" },
                  },
                  UpdateExpression:
                    "ADD viewCount :one, statsVersion :one SET gameId = :gameId, updatedAtMs = :updatedAtMs, statsDirtyToken = :dirtyToken",
                  ConditionExpression: "attribute_not_exists(updatedAtMs) OR updatedAtMs <= :updatedAtMs",
                  ExpressionAttributeValues: {
                    ":one": { N: "1" },
                    ":gameId": { S: gameId },
                    ":updatedAtMs": { N: String(statsUpdatedAtMs) },
                    ":dirtyToken": { S: dirtyToken },
                  },
                },
              },
              {
                Update: {
                  TableName: config.tableName,
                  Key: {
                    pk: { S: "DIRTY_GAME" },
                    sk: { S: gameId },
                  },
                  UpdateExpression:
                    "ADD dirtyRevision :one SET dirtyAtMs = :nowMs, dirtyToken = :dirtyToken, hasViews = :true",
                  ExpressionAttributeValues: {
                    ":one": { N: "1" },
                    ":nowMs": { N: String(statsUpdatedAtMs) },
                    ":dirtyToken": { S: dirtyToken },
                    ":true": { BOOL: true },
                  },
                },
              },
              {
                Update: {
                  TableName: config.tableName,
                  Key: {
                    pk: { S: "DIRTY_STATS" },
                    sk: { S: gameId },
                  },
                  UpdateExpression: "SET dirtyAtMs = :nowMs, dirtyToken = :dirtyToken",
                  ExpressionAttributeValues: {
                    ":nowMs": { N: String(statsUpdatedAtMs) },
                    ":dirtyToken": { S: dirtyToken },
                  },
                },
              },
            ],
          });
          return { counted: true };
        } catch (error) {
          if (error instanceof DynamoWatchError && error.isTransactionConditionalFailureAt(0)) {
            return { counted: false };
          }
          if (
            error instanceof DynamoWatchError
            && error.isTransactionConditionalFailureAt(1)
            && attempt < maxAttempts - 1
          ) {
            const currentStats = await ddbRequest<{ Item?: DdbItem }>("GetItem", {
              TableName: config.tableName,
              Key: { pk: { S: `GAME#${gameId}` }, sk: { S: "STATS" } },
              ConsistentRead: true,
            });
            const existingStatsTs = readNum(currentStats.Item, "updatedAtMs") ?? 0;
            statsUpdatedAtMs = Math.max(statsUpdatedAtMs, existingStatsTs);
            continue;
          }
          if (error instanceof DynamoWatchError && error.isTransactionConflict && attempt < maxAttempts - 1) {
            await sleepMs(15 + attempt * 20);
            continue;
          }
          throw error;
        }
      }
      throw new Error("Failed to record unique view after transaction conflict retries");
    },

    async recordMomentReaction(record) {
      const reactionPk = `GAME_REACTIONS#${record.gameId}`;
      const dirtyReactionPk = `DIRTY_REACTIONS#${record.gameId}`;
      const reactionSk = `${record.cueHash}#${record.viewerKeyHash}`;
      const maxAttempts = 6;
      let statsUpdatedAtFloorMs = record.nowMs;

      for (let attempt = 0; attempt < maxAttempts; attempt++) {
        const existingResult = await ddbRequest<{ Item?: DdbItem }>("GetItem", {
          TableName: config.tableName,
          Key: {
            pk: { S: reactionPk },
            sk: { S: reactionSk },
          },
          ConsistentRead: true,
        });
        const existing = decodeReactionItem(existingResult.Item);
        const reconciled = reconcileReactionSessionWrite(
          existing
            ? {
                sentiment: existing.sentiment,
                tapCount: existing.tapCount,
                sessions: parseReactionSessionsJson(existing.clientSessionsJson),
              }
            : null,
          {
            sentiment: record.sentiment,
            tapCount: record.tapCount,
            clientSessionId: record.clientSessionId ?? null,
            clientSeq: typeof record.clientSeq === "number" ? record.clientSeq : null,
            clientRunId: typeof record.clientRunId === "number" ? record.clientRunId : null,
            clientRunTapCount: typeof record.clientRunTapCount === "number" ? record.clientRunTapCount : null,
          },
        );
        if (reconciled.ignored) {
          return {
            sentiment: reconciled.sentiment,
            tapCount: reconciled.tapCount,
          };
        }
        const hasExistingRow = Boolean(existingResult.Item);
        const existingVersion = readNum(existingResult.Item, "version");
        const nextVersion = (existingVersion ?? 0) + 1;
        const previousSentiment = existing?.sentiment ?? null;
        const nextTapCount = reconciled.tapCount;
        const nextSessionsJson = serializeReactionSessionsJson(reconciled.sessions);
        const firstReactedAtMs = existing?.firstReactedAtMs ?? record.nowMs;
        // Never regress updatedAtMs across optimistic retries of an older wall-clock request.
        const effectiveUpdatedAtMs = Math.max(record.nowMs, existing?.updatedAtMs ?? 0);
        const statsUpdatedAtMs = Math.max(statsUpdatedAtFloorMs, effectiveUpdatedAtMs);
        const dirtyToken = randomUUID();

        const item: DdbItem = {
          pk: { S: reactionPk },
          sk: { S: reactionSk },
          gameId: { S: record.gameId },
          gameKind: { S: record.gameKind },
          cueHash: { S: record.cueHash },
          viewerKeyHash: { S: record.viewerKeyHash },
          cueKey: { S: record.cueKey },
          sentiment: { S: record.sentiment },
          tapCount: { N: String(nextTapCount) },
          elapsedMs: { N: String(record.elapsedMs) },
          boundaryDistanceMs: { N: String(record.boundaryDistanceMs) },
          activePart: { S: record.activePart },
          playbackMode: { S: record.playbackMode },
          firstReactedAtMs: { N: String(firstReactedAtMs) },
          updatedAtMs: { N: String(effectiveUpdatedAtMs) },
          version: { N: String(nextVersion) },
        };
        if (record.userId) {
          item.userId = { S: record.userId };
        } else {
          // Anonymous viewerKeyHash rotates every UTC day, so a 7-day TTL outlives
          // the day bucket + daily PostgreSQL flush while preventing permanent
          // unbounded accumulation of anonymous canonical DynamoDB reaction rows.
          item.ttl = { N: String(Math.floor(effectiveUpdatedAtMs / 1000) + 7 * 86_400) };
        }
        if (record.previousCueKey) item.previousCueKey = { S: record.previousCueKey };
        if (record.cueDurationMs !== null) item.cueDurationMs = { N: String(record.cueDurationMs) };
        if (record.audience) item.audience = { S: record.audience };
        if (nextSessionsJson !== null) {
          item.clientSessionsJson = { S: nextSessionsJson };
        }

        // Pending dirty reaction deltas MUST NOT inherit anonymous TTL so a prolonged
        // flush outage never drops uncommitted reaction detail before durable PG ack.
        const { ttl: _omitTtl, clientSessionsJson: _omitSessions, ...dirtyReactionBase } = item;
        const dirtyReactionItem: DdbItem = {
          ...dirtyReactionBase,
          pk: { S: dirtyReactionPk },
          sk: { S: reactionSk },
        };

        const upDelta =
          previousSentiment === record.sentiment
            ? 0
            : record.sentiment === "up"
              ? 1
              : previousSentiment === "up"
                ? -1
                : 0;
        const downDelta =
          previousSentiment === record.sentiment
            ? 0
            : record.sentiment === "down"
              ? 1
              : previousSentiment === "down"
                ? -1
                : 0;

        const putReaction: Record<string, unknown> = {
          TableName: config.tableName,
          Item: item,
        };
        if (!hasExistingRow) {
          putReaction.ConditionExpression = "attribute_not_exists(pk)";
        } else if (existingVersion !== null) {
          putReaction.ConditionExpression = "#version = :expectedVersion";
          putReaction.ExpressionAttributeNames = { "#version": "version" };
          putReaction.ExpressionAttributeValues = { ":expectedVersion": { N: String(existingVersion) } };
        } else {
          putReaction.ConditionExpression = "attribute_exists(pk) AND attribute_not_exists(#version)";
          putReaction.ExpressionAttributeNames = { "#version": "version" };
        }

        const transactItems: Array<Record<string, unknown>> = [
          { Put: putReaction },
          {
            Put: {
              TableName: config.tableName,
              Item: dirtyReactionItem,
            },
          },
          {
            Update: {
              TableName: config.tableName,
              Key: {
                pk: { S: "DIRTY_GAME" },
                sk: { S: record.gameId },
              },
              UpdateExpression:
                "ADD dirtyRevision :one SET dirtyAtMs = :nowMs, dirtyToken = :dirtyToken, hasReactions = :true",
              ExpressionAttributeValues: {
                ":one": { N: "1" },
                ":nowMs": { N: String(statsUpdatedAtMs) },
                ":dirtyToken": { S: dirtyToken },
                ":true": { BOOL: true },
              },
            },
          },
        ];

        let statsUpdateIndex = -1;
        if (upDelta !== 0 || downDelta !== 0) {
          statsUpdateIndex = transactItems.length;
          transactItems.push(
            {
              Update: {
                TableName: config.tableName,
                Key: {
                  pk: { S: `GAME#${record.gameId}` },
                  sk: { S: "STATS" },
                },
                UpdateExpression:
                  "ADD upReactionCount :upDelta, downReactionCount :downDelta, statsVersion :one SET gameId = :gameId, updatedAtMs = :updatedAtMs, statsDirtyToken = :dirtyToken",
                ConditionExpression: "attribute_not_exists(updatedAtMs) OR updatedAtMs <= :updatedAtMs",
                ExpressionAttributeValues: {
                  ":upDelta": { N: String(upDelta) },
                  ":downDelta": { N: String(downDelta) },
                  ":one": { N: "1" },
                  ":gameId": { S: record.gameId },
                  ":updatedAtMs": { N: String(statsUpdatedAtMs) },
                  ":dirtyToken": { S: dirtyToken },
                },
              },
            },
            {
              Update: {
                TableName: config.tableName,
                Key: {
                  pk: { S: "DIRTY_STATS" },
                  sk: { S: record.gameId },
                },
                UpdateExpression: "SET dirtyAtMs = :nowMs, dirtyToken = :dirtyToken",
                ExpressionAttributeValues: {
                  ":nowMs": { N: String(statsUpdatedAtMs) },
                  ":dirtyToken": { S: dirtyToken },
                },
              },
            },
          );
        }

        let capCheckIndex = -1;
        if (!hasExistingRow) {
          capCheckIndex = transactItems.length;
          const capUpdate: Record<string, unknown> = {
            TableName: config.tableName,
            Key: {
              pk: { S: `REACTION_CAP#${record.gameId}` },
              sk: { S: record.viewerKeyHash },
            },
            ConditionExpression: "attribute_not_exists(uniqueCueCount) OR uniqueCueCount < :maxCues",
          };
          if (!record.userId) {
            capUpdate.UpdateExpression = "ADD uniqueCueCount :one SET updatedAtMs = :nowMs, #ttl = :capTtl";
            capUpdate.ExpressionAttributeNames = { "#ttl": "ttl" };
            capUpdate.ExpressionAttributeValues = {
              ":one": { N: "1" },
              ":nowMs": { N: String(record.nowMs) },
              ":maxCues": { N: String(WATCH_MAX_REACTED_CUES_PER_VIEWER_PER_GAME) },
              ":capTtl": { N: String(Math.floor(record.nowMs / 1000) + 48 * 3_600) },
            };
          } else {
            capUpdate.UpdateExpression = "ADD uniqueCueCount :one SET updatedAtMs = :nowMs";
            capUpdate.ExpressionAttributeValues = {
              ":one": { N: "1" },
              ":nowMs": { N: String(record.nowMs) },
              ":maxCues": { N: String(WATCH_MAX_REACTED_CUES_PER_VIEWER_PER_GAME) },
            };
          }
          transactItems.push({ Update: capUpdate });
        }

        let deletedCheckIndex = -1;
        if (record.userId) {
          deletedCheckIndex = transactItems.length;
          transactItems.push({
            ConditionCheck: {
              TableName: config.tableName,
              Key: {
                pk: { S: `USER#${record.userId}` },
                sk: { S: "DELETED" },
              },
              ConditionExpression: "attribute_not_exists(pk)",
            },
          });
          transactItems.push({
            Put: {
              TableName: config.tableName,
              Item: {
                pk: { S: `USER#${record.userId}` },
                sk: { S: `REACTION_REF#${record.gameId}#${record.cueHash}#${record.viewerKeyHash}` },
                gameId: { S: record.gameId },
                cueHash: { S: record.cueHash },
                viewerKeyHash: { S: record.viewerKeyHash },
                updatedAtMs: { N: String(record.nowMs) },
              },
            },
          });
        }

        try {
          await ddbRequest("TransactWriteItems", { TransactItems: transactItems });
          return { sentiment: record.sentiment, tapCount: nextTapCount };
        } catch (error) {
          if (
            deletedCheckIndex >= 0
            && error instanceof DynamoWatchError
            && error.isTransactionConditionalFailureAt(deletedCheckIndex)
          ) {
            throw new WatchUserDeletedError(record.userId!);
          }
          if (
            capCheckIndex >= 0
            && error instanceof DynamoWatchError
            && error.isTransactionConditionalFailureAt(capCheckIndex)
          ) {
            throw new WatchReactionCapExceededError(record.gameId);
          }
          if (
            statsUpdateIndex >= 0
            && error instanceof DynamoWatchError
            && error.isTransactionConditionalFailureAt(statsUpdateIndex)
            && attempt < maxAttempts - 1
          ) {
            const currentStats = await ddbRequest<{ Item?: DdbItem }>("GetItem", {
              TableName: config.tableName,
              Key: { pk: { S: `GAME#${record.gameId}` }, sk: { S: "STATS" } },
              ConsistentRead: true,
            });
            const existingStatsTs = readNum(currentStats.Item, "updatedAtMs") ?? 0;
            statsUpdatedAtFloorMs = Math.max(statsUpdatedAtFloorMs, existingStatsTs);
            continue;
          }
          if (
            error instanceof DynamoWatchError
            && (error.isTransactionConditionalFailureAt(0) || error.isTransactionConflict)
            && attempt < maxAttempts - 1
          ) {
            if (error.isTransactionConflict) {
              await sleepMs(15 + attempt * 20);
            }
            continue;
          }
          throw error;
        }
      }

      throw new Error("Failed to commit moment reaction after optimistic concurrency retries");
    },

    async listDirtyGames(limit = 50, afterGameId) {
      const response = await ddbRequest<{ Items?: DdbItem[] }>("Query", {
        TableName: config.tableName,
        KeyConditionExpression: "pk = :pk",
        ExpressionAttributeValues: {
          ":pk": { S: "DIRTY_GAME" },
        },
        ConsistentRead: true,
        Limit: Math.max(1, Math.min(200, limit)),
        ...(afterGameId
          ? {
              ExclusiveStartKey: {
                pk: { S: "DIRTY_GAME" },
                sk: { S: afterGameId },
              },
            }
          : {}),
      });
      const out: CloudDirtyWatchGame[] = [];
      for (const item of response.Items ?? []) {
        const gameId = readStr(item, "sk");
        const dirtyAtMs = readNum(item, "dirtyAtMs");
        if (!gameId || dirtyAtMs === null) continue;
        out.push({
          gameId,
          dirtyAtMs,
          dirtyRevision: Math.max(0, Math.round(readNum(item, "dirtyRevision") ?? 0)),
          dirtyToken: readStr(item, "dirtyToken"),
          hasViews: readBool(item, "hasViews"),
          hasReactions: readBool(item, "hasReactions"),
        });
      }
      return out;
    },

    async listDirtyStatsGames(limit = 100, afterGameId, reqOptions) {
      const response = await ddbRequest<{ Items?: DdbItem[] }>(
        "Query",
        {
          TableName: config.tableName,
          KeyConditionExpression: "pk = :pk",
          ExpressionAttributeValues: {
            ":pk": { S: "DIRTY_STATS" },
          },
          ConsistentRead: true,
          Limit: Math.max(1, Math.min(200, limit)),
          ...(afterGameId
            ? {
                ExclusiveStartKey: {
                  pk: { S: "DIRTY_STATS" },
                  sk: { S: afterGameId },
                },
              }
            : {}),
        },
        reqOptions?.deadlineMs,
      );
      const out: CloudDirtyStatsGame[] = [];
      for (const item of response.Items ?? []) {
        const gameId = readStr(item, "sk");
        const dirtyAtMs = readNum(item, "dirtyAtMs");
        const dirtyToken = readStr(item, "dirtyToken");
        if (!gameId || dirtyAtMs === null || !dirtyToken) continue;
        out.push({ gameId, dirtyAtMs, dirtyToken });
      }
      return out;
    },

    async clearDirtyStatsGameIfUnchanged(gameId, flushedDirtyToken, reqOptions) {
      try {
        await ddbRequest(
          "DeleteItem",
          {
            TableName: config.tableName,
            Key: {
              pk: { S: "DIRTY_STATS" },
              sk: { S: gameId },
            },
            ConditionExpression: "dirtyToken = :flushedDirtyToken",
            ExpressionAttributeValues: {
              ":flushedDirtyToken": { S: flushedDirtyToken },
            },
          },
          reqOptions?.deadlineMs,
        );
        return true;
      } catch (error) {
        if (error instanceof DynamoWatchError && error.isConditionalCheckFailed) {
          return false;
        }
        throw error;
      }
    },

    async readGameStats(gameId, reqOptions) {
      const response = await ddbRequest<{ Item?: DdbItem }>(
        "GetItem",
        {
          TableName: config.tableName,
          Key: {
            pk: { S: `GAME#${gameId}` },
            sk: { S: "STATS" },
          },
          ConsistentRead: true,
        },
        reqOptions?.deadlineMs,
      );
      return decodeGameStatsItem(response.Item, gameId);
    },

    async readGameStatsBatch(gameIds, reqOptions) {
      const uniqueIds = [...new Set(gameIds)];
      const output = new Map<string, CloudWatchGameStats>();
      if (uniqueIds.length === 0) return output;
      const deadlineMs = reqOptions?.deadlineMs;

      for (let offset = 0; offset < uniqueIds.length; offset += 100) {
        let pendingKeys: DdbItem[] = uniqueIds.slice(offset, offset + 100).map((gameId) => ({
          pk: { S: `GAME#${gameId}` },
          sk: { S: "STATS" },
        }));

        const maxBatchAttempts = 5;
        for (let attempt = 0; attempt < maxBatchAttempts && pendingKeys.length > 0; attempt++) {
          if (deadlineMs !== undefined && Date.now() >= deadlineMs) {
            throw new WatchBudgetExceededError();
          }
          if (attempt > 0) {
            const backoffMs = 25 * 2 ** (attempt - 1);
            if (deadlineMs !== undefined) {
              const remainingMs = deadlineMs - Date.now();
              if (remainingMs <= 0) throw new WatchBudgetExceededError();
              await sleepMs(Math.min(backoffMs, remainingMs));
              if (Date.now() >= deadlineMs) throw new WatchBudgetExceededError();
            } else {
              await sleepMs(backoffMs);
            }
          }
          const response = await ddbRequest<{
            Responses?: Record<string, DdbItem[]>;
            UnprocessedKeys?: Record<string, { Keys?: DdbItem[] }>;
          }>(
            "BatchGetItem",
            {
              RequestItems: {
                [config.tableName]: {
                  Keys: pendingKeys,
                  ConsistentRead: true,
                },
              },
            },
            deadlineMs,
          );
          const rows = response.Responses?.[config.tableName] ?? [];
          for (const row of rows) {
            const decoded = decodeGameStatsItem(row);
            if (!decoded) continue;
            output.set(decoded.gameId, decoded);
          }
          pendingKeys = response.UnprocessedKeys?.[config.tableName]?.Keys ?? [];
        }
        if (pendingKeys.length > 0) {
          throw new WatchBatchReadIncompleteError(pendingKeys.length);
        }
      }
      return output;
    },

    async listGameReactions(gameId) {
      const results: CloudMomentReactionRecord[] = [];
      let exclusiveStartKey: DdbItem | undefined;
      const maxPages = 1_000;
      for (let page = 0; page < maxPages; page++) {
        const response = await ddbRequest<{
          Items?: DdbItem[];
          LastEvaluatedKey?: DdbItem;
        }>("Query", {
          TableName: config.tableName,
          KeyConditionExpression: "pk = :pk",
          ExpressionAttributeValues: {
            ":pk": { S: `GAME_REACTIONS#${gameId}` },
          },
          ConsistentRead: true,
          ...(exclusiveStartKey ? { ExclusiveStartKey: exclusiveStartKey } : {}),
        });
        for (const item of response.Items ?? []) {
          const decoded = decodeReactionItem(item);
          if (decoded) results.push(decoded);
        }
        if (!response.LastEvaluatedKey) {
          return results;
        }
        exclusiveStartKey = response.LastEvaluatedKey;
      }
      throw new Error(`Reaction pagination for game ${gameId} exceeded ${maxPages} pages; keeping game dirty`);
    },

    async listDirtyGameReactionsPage(gameId, limit = 200) {
      const response = await ddbRequest<{
        Items?: DdbItem[];
        LastEvaluatedKey?: DdbItem;
      }>("Query", {
        TableName: config.tableName,
        KeyConditionExpression: "pk = :pk",
        ExpressionAttributeValues: {
          ":pk": { S: `DIRTY_REACTIONS#${gameId}` },
        },
        ConsistentRead: true,
        Limit: Math.max(1, Math.min(200, limit)),
      });
      const items: CloudMomentReactionRecord[] = [];
      for (const item of response.Items ?? []) {
        const decoded = decodeReactionItem(item);
        if (decoded) items.push(decoded);
      }
      return {
        items,
        hasMore: Boolean(response.LastEvaluatedKey),
      };
    },

    async clearDirtyGameReactionIfUnchanged(gameId, cueHash, viewerKeyHash, flushedVersion) {
      try {
        await ddbRequest("DeleteItem", {
          TableName: config.tableName,
          Key: {
            pk: { S: `DIRTY_REACTIONS#${gameId}` },
            sk: { S: `${cueHash}#${viewerKeyHash}` },
          },
          ConditionExpression: "attribute_not_exists(#version) OR #version <= :flushedVersion",
          ExpressionAttributeNames: { "#version": "version" },
          ExpressionAttributeValues: {
            ":flushedVersion": { N: String(flushedVersion) },
          },
        });
        return true;
      } catch (error) {
        if (error instanceof DynamoWatchError && error.isConditionalCheckFailed) {
          return false;
        }
        throw error;
      }
    },

    async clearDirtyGameIfUnchanged(gameId, flushedDirtyAtMs, flushedDirtyRevision, flushedDirtyToken) {
      const hasToken = typeof flushedDirtyToken === "string" && flushedDirtyToken.length > 0;
      const hasRevision = typeof flushedDirtyRevision === "number" && flushedDirtyRevision > 0;
      try {
        await ddbRequest("DeleteItem", {
          TableName: config.tableName,
          Key: {
            pk: { S: "DIRTY_GAME" },
            sk: { S: gameId },
          },
          ConditionExpression: hasToken
            ? "dirtyToken = :flushedDirtyToken"
            : hasRevision
              ? "attribute_not_exists(dirtyToken) AND dirtyRevision = :flushedDirtyRevision"
              : "attribute_not_exists(dirtyToken) AND attribute_not_exists(dirtyRevision) AND dirtyAtMs <= :flushedDirtyAtMs",
          ExpressionAttributeValues: hasToken
            ? { ":flushedDirtyToken": { S: flushedDirtyToken } }
            : hasRevision
              ? { ":flushedDirtyRevision": { N: String(flushedDirtyRevision) } }
              : { ":flushedDirtyAtMs": { N: String(flushedDirtyAtMs) } },
        });
        return true;
      } catch (error) {
        if (error instanceof DynamoWatchError && error.isConditionalCheckFailed) {
          return false;
        }
        throw error;
      }
    },

    async deleteOrphanGameWatchData(gameId) {
      await ddbRequest("DeleteItem", {
        TableName: config.tableName,
        Key: {
          pk: { S: `GAME#${gameId}` },
          sk: { S: "STATS" },
        },
      });
      await ddbRequest("DeleteItem", {
        TableName: config.tableName,
        Key: {
          pk: { S: "DIRTY_STATS" },
          sk: { S: gameId },
        },
      });
      await ddbRequest("DeleteItem", {
        TableName: config.tableName,
        Key: {
          pk: { S: `GAME_ELIGIBLE#${gameId}` },
          sk: { S: "META" },
        },
      });

      const deletePartition = async (pk: string, onItem?: (item: DdbItem) => Promise<void>) => {
        let exclusiveStartKey: DdbItem | undefined;
        const maxPages = 1_000;
        for (let page = 0; page < maxPages; page++) {
          const response = await ddbRequest<{
            Items?: DdbItem[];
            LastEvaluatedKey?: DdbItem;
          }>("Query", {
            TableName: config.tableName,
            KeyConditionExpression: "pk = :pk",
            ExpressionAttributeValues: {
              ":pk": { S: pk },
            },
            ConsistentRead: true,
            ...(exclusiveStartKey ? { ExclusiveStartKey: exclusiveStartKey } : {}),
          });
          for (const item of response.Items ?? []) {
            const sk = readStr(item, "sk");
            if (!sk) continue;
            if (onItem) await onItem(item);
            await ddbRequest("DeleteItem", {
              TableName: config.tableName,
              Key: {
                pk: { S: pk },
                sk: { S: sk },
              },
            });
          }
          if (!response.LastEvaluatedKey) return;
          exclusiveStartKey = response.LastEvaluatedKey;
        }
        throw new Error(`Orphan watch-state cleanup for partition ${pk} exceeded ${maxPages} pages`);
      };

      await deletePartition(`GAME_REACTIONS#${gameId}`, async (item) => {
        const userId = readStr(item, "userId");
        const cueHash = readStr(item, "cueHash");
        const viewerKeyHash = readStr(item, "viewerKeyHash");
        if (userId && cueHash && viewerKeyHash) {
          await ddbRequest("DeleteItem", {
            TableName: config.tableName,
            Key: {
              pk: { S: `USER#${userId}` },
              sk: { S: `REACTION_REF#${gameId}#${cueHash}#${viewerKeyHash}` },
            },
          });
        }
      });
      await deletePartition(`DIRTY_REACTIONS#${gameId}`);
      await deletePartition(`REACTION_CAP#${gameId}`);
    },

    async markWatchableGame(gameId, gameKind, nowMs = Date.now()) {
      await ddbRequest("PutItem", {
        TableName: config.tableName,
        Item: {
          pk: { S: `GAME_ELIGIBLE#${gameId}` },
          sk: { S: "META" },
          gameId: { S: gameId },
          gameKind: { S: gameKind },
          updatedAtMs: { N: String(nowMs) },
          ttl: { N: String(Math.floor(nowMs / 1000) + 30 * 86_400) },
        },
      });
    },

    async isWatchableGameMarked(gameId, gameKind) {
      const response = await ddbRequest<{ Item?: DdbItem }>("GetItem", {
        TableName: config.tableName,
        Key: {
          pk: { S: `GAME_ELIGIBLE#${gameId}` },
          sk: { S: "META" },
        },
        ConsistentRead: true,
      });
      return readStr(response.Item, "gameKind") === gameKind;
    },

    async isUserDeleted(userId) {
      const response = await ddbRequest<{ Item?: DdbItem }>("GetItem", {
        TableName: config.tableName,
        Key: {
          pk: { S: `USER#${userId}` },
          sk: { S: "DELETED" },
        },
        ConsistentRead: true,
      });
      return Boolean(response.Item);
    },

    async deleteUserWatchData(userId) {
      // Write a zero-DB deletion tombstone first (14-day TTL outlives the 7-day JWT max lifetime)
      // so stale tokens cannot resurrect USER# progress or REACTION_REF rows during or after purge.
      const nowMs = Date.now();
      const tombstoneTtl = Math.floor(nowMs / 1000) + 14 * 86_400;
      await ddbRequest("PutItem", {
        TableName: config.tableName,
        Item: {
          pk: { S: `USER#${userId}` },
          sk: { S: "DELETED" },
          deletedAtMs: { N: String(nowMs) },
          ttl: { N: String(tombstoneTtl) },
        },
      });

      let deletedProgressCount = 0;
      let anonymizedReactionCount = 0;
      let exclusiveStartKey: DdbItem | undefined;
      const maxPages = 1_000;

      for (let page = 0; page < maxPages; page++) {
        const response = await ddbRequest<{
          Items?: DdbItem[];
          LastEvaluatedKey?: DdbItem;
        }>("Query", {
          TableName: config.tableName,
          KeyConditionExpression: "pk = :pk",
          ExpressionAttributeValues: {
            ":pk": { S: `USER#${userId}` },
          },
          ConsistentRead: true,
          ...(exclusiveStartKey ? { ExclusiveStartKey: exclusiveStartKey } : {}),
        });

        for (const item of response.Items ?? []) {
          const sk = readStr(item, "sk");
          if (!sk) continue;
          if (sk.startsWith("EPISODE#")) {
            await ddbRequest("DeleteItem", {
              TableName: config.tableName,
              Key: {
                pk: { S: `USER#${userId}` },
                sk: { S: sk },
              },
            });
            deletedProgressCount++;
          } else if (sk.startsWith("REACTION_REF#")) {
            const gameId = readStr(item, "gameId");
            const cueHash = readStr(item, "cueHash");
            const viewerKeyHash = readStr(item, "viewerKeyHash");
            if (gameId && cueHash && viewerKeyHash) {
              try {
                await ddbRequest("UpdateItem", {
                  TableName: config.tableName,
                  Key: {
                    pk: { S: `GAME_REACTIONS#${gameId}` },
                    sk: { S: `${cueHash}#${viewerKeyHash}` },
                  },
                  UpdateExpression: "REMOVE userId",
                  ConditionExpression: "attribute_exists(pk)",
                });
                anonymizedReactionCount++;
              } catch (error) {
                // Only treat a genuinely absent reaction item as safe to clean up.
                // Propagate throttling/timeouts/transient failures so REACTION_REF
                // stays intact for durable worker retries.
                if (!(error instanceof DynamoWatchError && error.isConditionalCheckFailed)) {
                  throw error;
                }
              }
              try {
                await ddbRequest("UpdateItem", {
                  TableName: config.tableName,
                  Key: {
                    pk: { S: `DIRTY_REACTIONS#${gameId}` },
                    sk: { S: `${cueHash}#${viewerKeyHash}` },
                  },
                  UpdateExpression: "REMOVE userId",
                  ConditionExpression: "attribute_exists(pk)",
                });
              } catch (error) {
                if (!(error instanceof DynamoWatchError && error.isConditionalCheckFailed)) {
                  throw error;
                }
              }
            }
            await ddbRequest("DeleteItem", {
              TableName: config.tableName,
              Key: {
                pk: { S: `USER#${userId}` },
                sk: { S: sk },
              },
            });
          }
        }

        if (!response.LastEvaluatedKey) {
          return { deletedProgressCount, anonymizedReactionCount };
        }
        exclusiveStartKey = response.LastEvaluatedKey;
      }

      throw new Error(`Account watch-state erasure for ${userId} exceeded ${maxPages} pages; retry cleanup`);
    },
  };
}
