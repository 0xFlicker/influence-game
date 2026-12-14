import { isSpectatorHuddleSpeech, allianceSessionPresentation } from "@influence/engine";
/**
 * WebSocket Manager
 *
 * Manages WebSocket connections for live game observation.
 * Uses Bun's native pub/sub for efficient per-game broadcasting.
 */

import type { ServerWebSocket } from "bun";
import {
  projectViewerDecisionEvent,
  type CanonicalGameEvent,
  type GameStreamEvent,
  type TranscriptEntry,
  type ViewerDecisionEvent,
} from "@influence/engine";
import type { GameWatchState } from "./game-watch-state.js";
import {
  closeCloudWsSocket,
  isCloudWsPushActive,
  pushToGameWsConnections,
} from "../lib/aws-dynamodb-ws.js";
import {
  resolveAwsRuntimeCredentials,
  signAwsV4Request,
  type AwsCredentialResolver,
} from "../lib/aws-sigv4.js";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface WsConnectionData {
  gameId: string;
  releaseProbe?: boolean;
  /** Last publication the client has applied; used for durable reconnect catch-up. */
  afterPublicationSequence?: number;
}

type PublicWsRoomMetadata = {
  rooms: Array<{
    roomId: number;
    round: number;
    beat: number;
    playerIds: string[];
  }>;
  excluded: string[];
};

/** Public transcript entry sent to WebSocket clients (matches WsTranscriptEntry in web/lib/api.ts). */
export interface PublicWsTranscriptEntry {
  formalSpeech?: import("@influence/engine").FormalSpeechPresentation;
  allianceIntroduction?: import("@influence/engine").AllianceIntroduction;
  diaryHighlight?: import("@influence/engine").DiaryHighlightPresentation;
  allianceSession?: import("@influence/engine").AllianceSessionPresentation;
  decisionSpeech?: { action: string; actorId: string; receiptEntrySequence?: number };
  dialogueKind?: TranscriptEntry["dialogueKind"] | null;
  firstDurableEventSequence?: number | null;
  speakerPlayerId?: string | null;
  presentationPurpose?: "farewell";
  acceptedBallot?: import("@influence/engine").TranscriptDialogueContext["acceptedBallot"];
  houseResult?: import("@influence/engine").TranscriptDialogueContext["houseResult"];
  visualScene?: import("@influence/engine").TranscriptDialogueContext["visualScene"];
  /** Durable game-local transcript identity. Present on current-capture dialogue. */
  entrySequence?: number;
  round: TranscriptEntry["round"];
  phase: TranscriptEntry["phase"];
  from: TranscriptEntry["from"];
  scope: TranscriptEntry["scope"];
  to?: TranscriptEntry["to"];
  roomId?: TranscriptEntry["roomId"];
  roomMetadata?: PublicWsRoomMetadata;
  text: TranscriptEntry["text"];
  thinking?: TranscriptEntry["thinking"];
  anonymous?: TranscriptEntry["anonymous"];
  displayOrder?: TranscriptEntry["displayOrder"];
  timestamp: TranscriptEntry["timestamp"];
}

/** Choreography payload carried inside one durable publication envelope. */
export type WsPublicationPayload =
  | { type: "viewer_decision_event"; gameId: string; event: ViewerDecisionEvent }
  | { type: "phase_change"; phase: string; round: number; alivePlayers: string[] }
  | { type: "message"; entry: PublicWsTranscriptEntry }
  | { type: "player_eliminated"; playerId: string; playerName: string; round: number }
  | { type: "game_over"; winner?: string; winnerName?: string; totalRounds: number }
  | { type: "game_status"; gameId: string; status: "suspended" | "cancelled"; terminal: boolean; reasonCode: string; message?: string };

/** Sequenced durable frame. Catch-up and live delivery may overlap safely. */
export interface WsPublicationEvent {
  type: "publication";
  gameId: string;
  publicationSequence: number;
  turnSequence: number;
  payload: WsPublicationPayload;
}

/** Event shape sent to WebSocket clients (matches WsGameEvent in web/lib/api.ts). */
export type WsOutboundEvent =
  | {
      type: "watch_state";
      state: GameWatchState;
      /** Highest due publication reflected by this point-in-time snapshot. */
      throughPublicationSequence: number;
    }
  | WsPublicationEvent
  | { type: "error"; message: string };

/** Temporary lifecycle-only direct frames; removed when its emitters cut over. */
type WsRawOutboundEvent =
  | Exclude<WsPublicationPayload, { type: "message" } | { type: "viewer_decision_event" }>
  | Exclude<WsOutboundEvent, WsPublicationEvent>;

// ---------------------------------------------------------------------------
// Module state
// ---------------------------------------------------------------------------

/** Minimal interface for Bun server's publish method. */
interface WsPublisher {
  publish(topic: string, data: string | ArrayBufferView | ArrayBuffer | SharedArrayBuffer): void;
}

let _server: WsPublisher | null = null;
let viewerAvailable: ((gameId: string) => Promise<boolean>) | undefined;
const connections = new Map<string, Set<ServerWebSocket<WsConnectionData>>>();

// Visibility reads are asynchronous; retain publication/snapshot delivery order per game.
const pendingDeliveries = new Map<string, Promise<void>>();

// Track all in-flight asynchronous cloud WebSocket push/disconnect operations so
// serverless handlers and single-game Fargate tasks can flush before freezing/exiting.
const inflightCloudWsPushes = new Set<Promise<unknown>>();

export interface CloudWsAdminHooks {
  fetchFn?: typeof fetch;
  resolveCredentials?: AwsCredentialResolver;
}

let customCloudWsAdminHooks: CloudWsAdminHooks | null = null;

export function setCloudWsAdminHooksForTests(hooks: CloudWsAdminHooks | null): void {
  customCloudWsAdminHooks = hooks;
}

export function setViewerAvailableForTests(
  available: ((gameId: string) => Promise<boolean>) | undefined,
): void {
  viewerAvailable = available;
}

function trackCloudWsPush<T>(promise: Promise<T>): Promise<T> {
  inflightCloudWsPushes.add(promise);
  void promise.finally(() => {
    inflightCloudWsPushes.delete(promise);
  });
  return promise;
}

export async function flushPendingCloudWsPushes(): Promise<void> {
  while (inflightCloudWsPushes.size > 0) {
    await Promise.allSettled([...inflightCloudWsPushes]);
  }
}

export async function disconnectCloudGameSockets(
  gameId: string,
  options: {
    env?: NodeJS.ProcessEnv;
    fetchFn?: typeof fetch;
    resolveCredentials?: AwsCredentialResolver;
  } = {},
): Promise<void> {
  const env = options.env ?? process.env;
  const tableName = (
    env.HOUSE_WS_CONNECTIONS_TABLE
    ?? env.WS_CONNECTIONS_TABLE_NAME
    ?? ""
  ).trim();
  if (!tableName) return;

  const region = (env.AWS_REGION ?? env.AWS_DEFAULT_REGION ?? "us-west-1").trim();
  const managementEndpoint = (
    env.HOUSE_WS_MANAGEMENT_ENDPOINT
    ?? env.WS_MANAGEMENT_ENDPOINT
    ?? ""
  )
    .trim()
    .replace(/\/+$/, "");
  const fetchFn = options.fetchFn ?? customCloudWsAdminHooks?.fetchFn ?? fetch;
  const resolveCredentials =
    options.resolveCredentials
    ?? customCloudWsAdminHooks?.resolveCredentials
    ?? resolveAwsRuntimeCredentials;
  const ddbUrl = `https://dynamodb.${region}.amazonaws.com/`;

  const ddbRequest = async <T>(
    targetAction: string,
    payloadObj: Record<string, unknown>,
  ): Promise<T> => {
    const body = JSON.stringify(payloadObj);
    const credentials = await resolveCredentials(region);
    const signed = signAwsV4Request({
      method: "POST",
      url: ddbUrl,
      region,
      service: "dynamodb",
      headers: {
        "content-type": "application/x-amz-json-1.0",
        "x-amz-target": `DynamoDB_20120810.${targetAction}`,
      },
      body,
      credentials,
    });
    const response = await fetchFn(signed.url, {
      method: "POST",
      headers: signed.headers,
      body,
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) {
      const detail = await response.text().catch(() => "");
      throw new Error(
        `DynamoDB ${targetAction} failed (${response.status}): ${detail.slice(0, 240)}`,
      );
    }
    return (await response.json()) as T;
  };

  const connectionIds: string[] = [];
  let exclusiveStartKey: Record<string, unknown> | undefined;
  do {
    const page = await ddbRequest<{
      Items?: Array<{ connectionId?: { S?: string } }>;
      LastEvaluatedKey?: Record<string, unknown>;
    }>("Query", {
      TableName: tableName,
      KeyConditionExpression: "gameId = :g",
      ExpressionAttributeValues: {
        ":g": { S: gameId },
      },
      ProjectionExpression: "connectionId",
      ...(exclusiveStartKey ? { ExclusiveStartKey: exclusiveStartKey } : {}),
    });
    for (const item of page.Items ?? []) {
      const cid = item.connectionId?.S;
      if (typeof cid === "string" && cid) {
        connectionIds.push(cid);
      }
    }
    exclusiveStartKey = page.LastEvaluatedKey;
  } while (exclusiveStartKey);

  if (connectionIds.length === 0) return;

  await Promise.all(
    connectionIds.map(async (connectionId) => {
      if (managementEndpoint) {
        try {
          const credentials = await resolveCredentials(region);
          const targetUrl = `${managementEndpoint}/@connections/${encodeURIComponent(connectionId)}`;
          const signed = signAwsV4Request({
            method: "DELETE",
            url: targetUrl,
            region,
            service: "execute-api",
            credentials,
          });
          const res = await fetchFn(signed.url, {
            method: "DELETE",
            headers: signed.headers,
            signal: AbortSignal.timeout(5_000),
          });
          if (!res.ok && res.status !== 410 && res.status !== 404) {
            console.warn(
              `[ws] DeleteConnection returned ${res.status} for ${gameId}/${connectionId}`,
            );
          }
        } catch (error) {
          console.warn(
            `[ws] DeleteConnection failed for ${gameId}/${connectionId}:`,
            error,
          );
        }
      } else {
        await closeCloudWsSocket(connectionId, { env }).catch(() => {});
      }

      await ddbRequest("DeleteItem", {
        TableName: tableName,
        Key: {
          gameId: { S: gameId },
          connectionId: { S: connectionId },
        },
      }).catch((error) => {
        console.warn(
          `[ws] Failed deleting stale WS item for ${gameId}/${connectionId}:`,
          error,
        );
      });
    }),
  );
}

function closeLocalGameSockets(gameId: string, code: number, reason: string): void {
  for (const ws of connections.get(gameId) ?? []) {
    ws.close(code, reason);
  }
}

function deliver(
  gameId: string,
  sendLocal?: () => void,
  cloudPayload?: string,
): void {
  const available = viewerAvailable;
  const cloudActive = cloudPayload !== undefined && isCloudWsPushActive();
  if (!available) {
    sendLocal?.();
    if (cloudActive) {
      void trackCloudWsPush(
        pushToGameWsConnections(gameId, cloudPayload).catch((error) => {
          console.warn(`[ws] Cloud outbound push failed for ${gameId}:`, error);
        }),
      );
    }
    return;
  }

  const pending = (pendingDeliveries.get(gameId) ?? Promise.resolve())
    .then(async () => {
      if (await available(gameId)) {
        sendLocal?.();
        if (cloudActive) {
          await pushToGameWsConnections(gameId, cloudPayload).catch((error) => {
            console.warn(`[ws] Cloud outbound push failed for ${gameId}:`, error);
          });
        }
        return;
      }
      closeLocalGameSockets(gameId, 1008, "Game unavailable");
      await disconnectCloudGameSockets(gameId).catch((error) => {
        console.warn(`[ws] Failed disconnecting hidden game cloud sockets for ${gameId}:`, error);
      });
    })
    .catch((error) => {
      console.error(`[ws] Outbound delivery failed for ${gameId}:`, error);
      closeLocalGameSockets(gameId, 1011, "Game unavailable");
    });

  pendingDeliveries.set(gameId, pending);
  const tracked = cloudActive || Boolean(available) ? trackCloudWsPush(pending) : pending;
  void tracked.finally(() => {
    if (pendingDeliveries.get(gameId) === pending) pendingDeliveries.delete(gameId);
  });
}

/** Track observer count per game for diagnostics. */
const gameObserverCount = new Map<string, number>();

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/** Bind the Bun Server instance so we can call server.publish(). */
export function setServer(server: WsPublisher, available?: (gameId: string) => Promise<boolean>): void {
  _server = server;
  viewerAvailable = available;
}

/** Parse the optional reconnect cursor without accepting coercive number syntax. */
export function parseAfterPublicationSequence(value: string | null): number {
  const encoded = value ?? "0";
  if (!/^(0|[1-9]\d*)$/.test(encoded)) {
    throw new Error("afterPublicationSequence must be a non-negative safe integer");
  }
  const sequence = Number(encoded);
  if (!Number.isSafeInteger(sequence)) {
    throw new Error("afterPublicationSequence must be a non-negative safe integer");
  }
  return sequence;
}

/** Topic name for a game's WebSocket channel. */
function gameTopic(gameId: string): string {
  return `game:${gameId}`;
}

function buildPublicRoomMetadata(
  roomMetadata: TranscriptEntry["roomMetadata"] | undefined,
): PublicWsRoomMetadata | undefined {
  if (!roomMetadata) return undefined;

  return {
    rooms: roomMetadata.rooms.map((room) => ({
      roomId: room.roomId,
      round: room.round,
      beat: room.beat,
      playerIds: [...room.playerIds],
    })),
    excluded: [...roomMetadata.excluded],
  };
}

function buildPublicTranscriptEntry(entry: TranscriptEntry): PublicWsTranscriptEntry {
  return {
    dialogueKind: entry.dialogueKind,
    allianceIntroduction: entry.dialogueContext?.allianceIntroduction,
    ...(entry.dialogueContext?.diaryHighlight && { diaryHighlight: entry.dialogueContext.diaryHighlight }),
    allianceSession: allianceSessionPresentation(entry.dialogueContext),
    ...(!entry.anonymous && entry.speakerPlayerId && { speakerPlayerId: entry.speakerPlayerId }),
    ...(entry.entrySequence !== undefined && { entrySequence: entry.entrySequence }),
    ...(entry.dialogueContext?.acceptedBallot && { acceptedBallot: entry.dialogueContext.acceptedBallot }),
    ...(entry.dialogueContext?.houseResult && { houseResult: entry.dialogueContext.houseResult }),
    ...(entry.dialogueContext?.visualScene && { visualScene: entry.dialogueContext.visualScene }),
    ...(entry.dialogueContext?.presentationPurpose && { presentationPurpose: entry.dialogueContext.presentationPurpose }),
    round: entry.round,
    phase: entry.phase,
    timestamp: entry.timestamp,
    from: entry.anonymous ? "Anonymous" : entry.from,
    scope: entry.scope,
    to: entry.to,
    roomId: entry.roomId,
    roomMetadata: buildPublicRoomMetadata(entry.roomMetadata),
    text: entry.text,
    thinking: entry.thinking,
    anonymous: entry.anonymous,
    displayOrder: entry.displayOrder,
  };
}

/** Map a committed engine stream event into its viewer-safe choreography payload. */
export function buildWsPublicationPayload(
  event: GameStreamEvent,
): WsPublicationPayload | null {
  switch (event.type) {
    case "agent_turn":
      return null;
    case "transcript_entry":
      if (!shouldBroadcastTranscriptEntry(event.entry)) return null;
      return { type: "message", entry: buildPublicTranscriptEntry(event.entry) };
    case "phase_change":
      return {
        type: "phase_change",
        phase: event.phase,
        round: event.round,
        alivePlayers: event.alivePlayers.map((player) => player.id),
      };
    case "player_eliminated":
      return {
        type: "player_eliminated",
        playerId: event.playerId,
        playerName: event.playerName,
        round: event.round,
      };
    case "game_over":
      return {
        type: "game_over",
        winner: event.winner,
        winnerName: event.winnerName,
        totalRounds: event.totalRounds,
      };
  }
}

function shouldBroadcastTranscriptEntry(entry: TranscriptEntry): boolean {
  return entry.scope !== "huddle" || isSpectatorHuddleSpeech(entry);
}

/** Called when a new WebSocket connection opens. */
export function handleOpen(ws: ServerWebSocket<WsConnectionData>): void {
  const { gameId } = ws.data;
  const peers = connections.get(gameId) ?? new Set();
  peers.add(ws); connections.set(gameId, peers);
  ws.subscribe(gameTopic(gameId));
  gameObserverCount.set(gameId, (gameObserverCount.get(gameId) ?? 0) + 1);
}

/** Called when a WebSocket connection closes. */
export function handleClose(ws: ServerWebSocket<WsConnectionData>): void {
  const { gameId } = ws.data;
  connections.get(gameId)?.delete(ws);
  if (!connections.get(gameId)?.size) connections.delete(gameId);
  ws.unsubscribe(gameTopic(gameId));
  const count = (gameObserverCount.get(gameId) ?? 1) - 1;
  if (count <= 0) {
    gameObserverCount.delete(gameId);
  } else {
    gameObserverCount.set(gameId, count);
  }
}

/** Broadcast a GameStreamEvent from the engine to all observers of a game. */
export function broadcastGameEvent(gameId: string, event: GameStreamEvent): void {
  if (!_server) return;
  const outbound = buildWsPublicationPayload(event);
  if (!outbound) return;
  deliver(gameId, () => _server?.publish(gameTopic(gameId), JSON.stringify(outbound)));
}

/** Broadcast one already-materialized durable publication. */
export function broadcastGamePublication(event: WsPublicationEvent): void {
  const encoded = JSON.stringify(event);
  if (!_server && !isCloudWsPushActive() && !viewerAvailable) return;
  deliver(
    event.gameId,
    _server ? () => _server?.publish(gameTopic(event.gameId), encoded) : undefined,
    encoded,
  );
}

/** Send one durable publication directly during reconnect catch-up. */
export function sendGamePublication(
  ws: ServerWebSocket<WsConnectionData>,
  event: WsPublicationEvent,
): void {
  deliver(ws.data.gameId, () => { ws.send(JSON.stringify(event)); });
}

/** Broadcast a non-message WsOutboundEvent to all observers of a game. */
export function broadcastRaw(gameId: string, event: WsRawOutboundEvent): void {
  const encoded = JSON.stringify(event);
  if (!_server && !isCloudWsPushActive() && !viewerAvailable) return;
  deliver(
    gameId,
    _server ? () => _server?.publish(gameTopic(gameId), encoded) : undefined,
    encoded,
  );
}

/** Broadcast viewer-safe watch state to all observers of a game. */
export function broadcastWatchState(
  gameId: string,
  state: GameWatchState,
  throughPublicationSequence = 0,
): void {
  broadcastRaw(gameId, {
    type: "watch_state",
    state,
    throughPublicationSequence,
  });
}

/**
 * Broadcast viewer-safe watch state to local Bun sockets and await delivery to
 * any subscribed cloud API Gateway WebSocket spectators before returning.
 */
export async function broadcastWatchStateAndFlush(
  gameId: string,
  state: GameWatchState,
  throughPublicationSequence = 0,
): Promise<void> {
  const available = viewerAvailable;
  if (available) {
    let isAvailable = false;
    try {
      isAvailable = await available(gameId);
    } catch (error) {
      console.error(`[ws] Visibility check failed for ${gameId}:`, error);
      closeLocalGameSockets(gameId, 1011, "Game unavailable");
      return;
    }
    if (!isAvailable) {
      closeLocalGameSockets(gameId, 1008, "Game unavailable");
      await trackCloudWsPush(
        disconnectCloudGameSockets(gameId).catch((error) => {
          console.warn(
            `[ws] Failed disconnecting hidden game cloud sockets for ${gameId}:`,
            error,
          );
        }),
      );
      return;
    }
  }

  const event: WsRawOutboundEvent = {
    type: "watch_state",
    state,
    throughPublicationSequence,
  };
  const encoded = JSON.stringify(event);
  if (_server) {
    _server.publish(gameTopic(gameId), encoded);
  }
  if (isCloudWsPushActive()) {
    await trackCloudWsPush(
      pushToGameWsConnections(gameId, encoded).catch((error) => {
        console.warn(`[ws] Cloud watch_state push failed for ${gameId}:`, error);
      }),
    );
  }
}

/**
 * Broadcast one durable canonical decision through the shared viewer projector.
 * The client key is `gameId + event.sequence`; raw event envelopes never cross
 * this boundary. Accepted format ballots cross immediately in sanitized form;
 * their later roll-call presentation is browser pacing, not transport secrecy.
 */
export function broadcastViewerDecisionEvent(gameId: string, event: CanonicalGameEvent): void {
  if (!_server) return;
  const viewerDecision = projectViewerDecisionEvent(event);
  if (!viewerDecision) return;
  deliver(gameId, () => _server?.publish(gameTopic(gameId), JSON.stringify({
    type: "viewer_decision_event",
    gameId,
    event: viewerDecision,
  } satisfies WsPublicationPayload)));
}

/** Send viewer-safe watch state to a single client (for catch-up on connect). */
export function sendWatchState(
  ws: ServerWebSocket<WsConnectionData>,
  state: GameWatchState,
  throughPublicationSequence = 0,
): void {
  const outbound: WsOutboundEvent = {
    type: "watch_state",
    state,
    throughPublicationSequence,
  };
  deliver(ws.data.gameId, () => { ws.send(JSON.stringify(outbound)); });
}

/** Get the number of active observers for a game. */
export function getObserverCount(gameId: string): number {
  return gameObserverCount.get(gameId) ?? 0;
}
