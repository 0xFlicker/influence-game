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
import { isCloudWsPushActive, pushToGameWsConnections } from "../lib/aws-dynamodb-ws.js";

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

function deliver(gameId: string, send: () => void): void {
  const available = viewerAvailable;
  if (!available) { send(); return; }
  const pending = (pendingDeliveries.get(gameId) ?? Promise.resolve()).then(async () => {
    if (await available(gameId)) { send(); return; }
    for (const ws of connections.get(gameId) ?? []) ws.close(1008, "Game unavailable");
  }).catch(error => {
    console.error(`[ws] Outbound delivery failed for ${gameId}:`, error);
    for (const ws of connections.get(gameId) ?? []) ws.close(1011, "Game unavailable");
  });
  pendingDeliveries.set(gameId, pending);
  void pending.finally(() => {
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
  if (isCloudWsPushActive()) {
    void pushToGameWsConnections(event.gameId, encoded).catch((error) => {
      console.warn(`[ws] Cloud publication push failed for ${event.gameId}:`, error);
    });
  }
  if (!_server) return;
  deliver(event.gameId, () => _server?.publish(gameTopic(event.gameId), encoded));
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
  if (isCloudWsPushActive()) {
    void pushToGameWsConnections(gameId, encoded).catch((error) => {
      console.warn(`[ws] Cloud raw event push failed for ${gameId}:`, error);
    });
  }
  if (!_server) return;
  deliver(gameId, () => _server?.publish(gameTopic(gameId), encoded));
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
  const event: WsRawOutboundEvent = {
    type: "watch_state",
    state,
    throughPublicationSequence,
  };
  const encoded = JSON.stringify(event);
  if (_server) {
    deliver(gameId, () => _server?.publish(gameTopic(gameId), encoded));
  }
  if (isCloudWsPushActive()) {
    await pushToGameWsConnections(gameId, encoded).catch((error) => {
      console.warn(`[ws] Cloud watch_state push failed for ${gameId}:`, error);
    });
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
