import { operationalError } from "@influence/engine/operational-errors";
import { notifyChampionshipGameCompletion } from "./championship-runtime.js";
import { providerRequestTimeoutMs } from "./provider-request-timeout.js";
import { readModelLifecycle } from "./model-lifecycle-settings.js";
import type { HouseModelCutoffs } from "@influence/engine/model-route-metadata";
import { ProviderDeferredError } from "@influence/engine";
import { DurableShutdownError, type OwnerLeaseHeartbeatHandle } from "@influence/engine/durable-kernel";

import { resolveInfluenceGameDecisionVersion, resolveInfluenceGameSchemaVersion } from "@influence/engine/influence-game-schema";
import { freezeLiveAudio, ensureLiveAudio, pauseLiveAudio, LiveAudioBlocked } from "./audio-live.js";
import { resolveEmpowerRevoteVersion } from "@influence/engine/empower-revote-rules";
import { actorProviderManifest, gameModelPolicy, sealGameModelRouting } from "@influence/engine";
import { conversationPolicy } from "@influence/engine";
import { withEvaluationBudget } from "@influence/engine";
import { fixtureInfluenceRetrospective, fixtureInfluenceRetrospectiveSetup, fixtureInfluenceRetrospectiveSpeaker } from "@influence/engine";
import { RetrospectiveExecutionError } from "@influence/engine";
import { pauseRetrospectiveExecution } from "./game-retrospective-recovery.js";
import { ContextSourceConflictError } from "@influence/engine";
import { markDurableContextConflict } from "./durable-game-runner-store.js";
import { startWerewolfRuntime } from "./werewolf-runtime.js";
import { createPuzzlerShutdownError, startPuzzlerRuntime } from "./puzzler/controller";
import {
  createDurablePrivateTraceSink,
  handleDurableProviderDeferral,
  houseGameRunRegistry,
  startDurableOwnerLeaseHeartbeat,
  type StartingDurableGameReservation,
} from "./durable-kernel/index.js";
import { VisualPreparationBlocked, pauseForVisualRepair } from "./visual-policy.js";
import { createVisualGameRuntime } from "./visual-game-runtime.js";
/**
 * Game Lifecycle Service
 *
 * Bridges the API server with the engine's GameRunner.
 * Handles constructing agents from DB records, running games asynchronously,
 * and persisting transcripts + results back to the database.
 */

import { and, eq } from "drizzle-orm";
import {
  GameRunner,
  GeminiMemoryEmbedder,
  InfluenceAgent,
  LEGACY_FORMAT_MANIFEST,
  LegacyEngineDrainedCutoverError,
  LLMHouseInterviewer,
  MemoryReceiptPersistenceError,
  PLAYER_CONTINUITY_CAPSULE_VERSION,
  Phase,
  TokenTracker,
  createLlmClientFromEnv,
  createLlmProviderRuntimesFromEnv,
  createOpeningBeliefLedger,
  gameSafetyIdentifier,
  normalizeOpenAIRequestServiceTier,
  resolveProviderManifestFromGameConfig,
  resolveFormatManifest,
} from "@influence/engine";
import type {
  AgentResponse,
  CanonicalGameEvent,
  ExternalSeatMemorySearch,
  IAgent,
  MingleIntentAction,
  Personality,
  GameConfig,
  GameRunnerOptions,
  PhaseContext,
  PlayerContinuityCapsule,
  ProviderProfileId,
  ResolvedProviderManifestEntry,
  PowerAction,
  TargetDecision,
  UUID,
} from "@influence/engine";
import type { DrizzleDB } from "../db/index.js";
import { schema } from "../db/index.js";
import {
  broadcastRaw,
  broadcastViewerDecisionEvent,
  broadcastWatchStateAndFlush,
  getObserverCount,
} from "./ws-manager.js";
import { hasCloudWsConnections } from "../lib/aws-dynamodb-ws.js";
import { viewerGameAvailable } from "./game-visibility.js";
import { appendGameEvents } from "./game-events.js";
import { getGameWatchState, type GameWatchState } from "./game-watch-state.js";
import { tryRefreshGameWatchStateSummary } from "./game-watch-state-summary.js";
import { refreshPublicProjectionsBestEffort } from "./public-read-projections.js";
import { registerWatchableGameBestEffort } from "./watch-tracking.js";
import {
  assertOwnerActive,
  GameOwnerTransitionError,
  markOwnerStartupFailed,
  relinquishDurableGameRunOwner,
  type OwnerStartupFailureResult,
} from "./game-ownership.js";
import { recordGameDecisionRepair } from "./decision-repair-ledger.js";
import { isUserSelectableAgentArchetype } from "./agent-archetypes.js";
import { reconcilePostgameMediaForGame } from "./postgame-media-coordinator.js";
import { CompetitionSettlementRepairRequiredError } from "./competition-completion.js";
import {
  checkGameStartAdmission,
} from "./deployment-admission.js";
import {
  GameCompletionSettlementError,
  getGameCompletionSettlementSummary,
} from "./game-completion-settlement.js";
import { tryReconcileAcceptedActionCorrelations } from "./accepted-action-correlation.js";
import { createApiProviderExecutionHooks } from "./provider-call-journal.js";
import { checkDailyProviderAdmission } from "./provider-health.js";
import { createDurableGameRunnerStore } from "./durable-game-runner-store.js";
import {
  createHouseGameMemoryEmbedder,
  indexGameDialogueEntries,
  loadGameMemoryEmbeddingsBySequence,
  loadIndexedGameMemorySequences,
  searchGameMemoryIndex,
} from "./game-memory-index.js";
import { isDialogueTranscriptScope } from "./transcript-capture.js";
import { settleDurableTerminalGame } from "./durable-game-terminal.js";
import { getDueGamePublicationHead } from "./game-publications.js";

export { serializeTranscriptEntry } from "./transcript-serialization.js";

// ---------------------------------------------------------------------------
// Active game tracking (backed by unified DurableGameRunRegistry)
// ---------------------------------------------------------------------------

const OWNER_LEASE_MS = 10 * 60 * 1000;
const OWNER_HEARTBEAT_MS = 2 * 60 * 1000;

function startOwnerHeartbeat(
  db: DrizzleDB,
  gameId: string,
  ownerEpoch: string,
  runner: GameRunner,
): OwnerLeaseHeartbeatHandle {
  return startDurableOwnerLeaseHeartbeat(db, {
    gameId,
    ownerEpoch,
    gameKind: "influence",
    leaseMs: OWNER_LEASE_MS,
    intervalMs: OWNER_HEARTBEAT_MS,
    onLeaseLost: async (error) => {
      const message = error instanceof Error ? error.message : String(error);
      console.error(`[game-lifecycle] Owner heartbeat failed for game ${gameId}:`, message);
      runner.abort();
      await relinquishDurableGameRunOwner(
        db,
        gameId,
        ownerEpoch,
        "owner_heartbeat_failed",
      ).catch(() => false);
      await tryRefreshGameWatchStateSummary(db, gameId, "owner_heartbeat_failed");
      broadcastRaw(gameId, {
        type: "error",
        message: "The game runner disconnected; committed play remains available for restart.",
      });
    },
  });
}

export function isGameRunning(gameId: string): boolean {
  return houseGameRunRegistry.isRunning(gameId);
}

export function getActiveGameCount(): number {
  return houseGameRunRegistry.count();
}

export function abortGame(gameId: string): boolean {
  return houseGameRunRegistry.abort(gameId);
}

/** Abort and await all active and starting games synchronously in one pass. */
export async function abortAllGames(): Promise<void> {
  await houseGameRunRegistry.abortAll({
    reason: ({ gameKind }) =>
      gameKind === "puzzler"
        ? createPuzzlerShutdownError()
        : new DurableShutdownError("House host shutdown; accepted state retained"),
  });
}

/** Await natural completion or deferral of a single running House game. */
export async function waitForGameCompletion(gameId: string): Promise<void> {
  await houseGameRunRegistry.waitForCompletion(gameId);
}

export async function appendDurableEventsAndPublishWatchState(
  db: DrizzleDB,
  params: {
    gameId: string;
    ownerEpoch: string;
    events: readonly CanonicalGameEvent[];
  },
): Promise<void> {
  const insertedEvents = await appendGameEvents(db, params);
  for (const event of insertedEvents) {
    broadcastViewerDecisionEvent(params.gameId, event);
  }
  await reconcileAcceptedActionsForLifecycle(db, {
    gameId: params.gameId,
    ownerEpoch: params.ownerEpoch,
    ...(insertedEvents.length > 0 && { events: insertedEvents }),
  });
  if (params.events.some((event) => event.type === "jury.winner_determined")) {
    return;
  }
  const refresh = await tryRefreshGameWatchStateSummary(db, params.gameId, "durable_append");
  await publishCurrentWatchState(db, params.gameId, "durable append", refresh?.watchState);
}

export async function reconcileAcceptedActionsForLifecycle(
  db: DrizzleDB,
  params: {
    gameId: string;
    ownerEpoch: string;
    events?: readonly CanonicalGameEvent[];
  },
): Promise<void> {
  const correlation = await tryReconcileAcceptedActionCorrelations(db, params);
  if (!correlation.ok) {
    console.warn(
      `[game-lifecycle] Accepted-action correlation degraded for game ${params.gameId}: ${correlation.error}`,
    );
  } else if (correlation.result.diagnostics.length > 0) {
    console.warn(
      `[game-lifecycle] Accepted-action correlation incomplete for game ${params.gameId}: `
      + `${correlation.result.missingCaptureDecisionCount} missing capture, `
      + `${correlation.result.conflictDecisionCount} conflict`,
    );
  }
}

export async function publishCurrentWatchState(
  db: DrizzleDB,
  gameId: string,
  reason: string,
  prebuiltWatchState?: GameWatchState,
): Promise<void> {
  try {
    if (getObserverCount(gameId) === 0 && !(await hasCloudWsConnections(gameId))) return;
    if (!(await viewerGameAvailable(db, gameId))) return;
    const watchState = prebuiltWatchState ?? await getGameWatchState(db, gameId);
    if (watchState) {
      await broadcastWatchStateAndFlush(
        gameId,
        watchState,
        await getDueGamePublicationHead(db, gameId),
      );
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.warn(`[game-lifecycle] Watch-state publish failed after ${reason} for game ${gameId}: ${message}`);
  }
}

function resolvePersonality(key: string | null | undefined): Personality {
  if (isUserSelectableAgentArchetype(key)) {
    return key as Personality;
  }
  return "strategic";
}

function mockResponse(message: string): AgentResponse {
  return { thinking: "", message };
}

export class ApiTestMockAgent implements IAgent {
  getRetrospectiveStatement: IAgent["getRetrospectiveStatement"] = fixtureInfluenceRetrospective;
  prepareRetrospectiveSetup: IAgent["prepareRetrospectiveSetup"] = fixtureInfluenceRetrospectiveSetup;
  getRetrospectiveSpeaker: IAgent["getRetrospectiveSpeaker"] = fixtureInfluenceRetrospectiveSpeaker;
  readonly id: UUID;
  readonly name: string;

  constructor(id: UUID, name: string, readonly gender?: import("@influence/engine").AgentGender | null) {
    this.id = id;
    this.name = name;
  }

  onGameStart() {}
  async onPhaseStart() {}
  getContinuityCapsule(): Omit<PlayerContinuityCapsule, "playerId" | "playerName"> {
    return {
      version: PLAYER_CONTINUITY_CAPSULE_VERSION,
      beliefLedger: createOpeningBeliefLedger(),
      sceneTacticalNotes: [],
    };
  }
  restoreContinuityCapsule(_capsule: PlayerContinuityCapsule): void {
    // Test mock has no private strategy state to hydrate.
  }
  async getIntroduction() { return mockResponse(`Hi, I'm ${this.name}`); }
  async getLobbyMessage(ctx: PhaseContext) { return mockResponse(`${this.name} round ${ctx.round}`); }
  async getWhispers(ctx: PhaseContext) {
    const others = ctx.alivePlayers.filter((p) => p.id !== this.id);
    if (others.length === 0) return [];
    return [{ to: [others[0]!.id], text: "secret" }];
  }
  async getMingleIntent(ctx: PhaseContext): Promise<MingleIntentAction> {
    const other = ctx.alivePlayers.find((p) => p.id !== this.id)?.name ?? null;
    return {
      seekPlayers: other ? [other] : [],
      avoidPlayers: [],
      preferredRoomSize: "any",
      purpose: "api route test Mingle intent",
      provisionalTarget: null,
      noTargetReason: "api route test mock does not pick a target",
      openingAsk: "compare notes",
      strategicLens: "room_traffic",
      strategicLensRationale: "api route test mock watches room traffic",
      thinking: "api route test Mingle intent",
    };
  }
  async sendRoomMessage(
    _ctx: PhaseContext,
    roomMates: string[],
    conversationHistory?: Array<{ from: string; text: string }>,
  ) {
    const alreadySpoke = conversationHistory?.some((m) => m.from === this.name) ?? false;
    if (alreadySpoke) return null;
    const others = roomMates.filter((name) => name !== this.name);
    return others.length > 0 ? mockResponse(`whisper to ${others.join(", ")}`) : null;
  }
  async getRumorMessage() { return mockResponse("rumor"); }
  async getVotes(ctx: PhaseContext) {
    const others = ctx.alivePlayers.filter((p) => p.id !== this.id);
    return {
      empowerTarget: others[0]?.id ?? this.id,
      exposeTarget: others[others.length - 1]?.id ?? this.id,
    };
  }
  async getEmpowerRevote(ctx: PhaseContext, tiedCandidates: UUID[]) {
    return {
      empowerTarget: tiedCandidates[0] ?? ctx.alivePlayers.find((p) => p.id !== this.id)?.id ?? this.id,
      thinking: "api route test empower revote",
    };
  }
  async getPowerAction(_ctx: PhaseContext, candidates: [UUID, UUID]): Promise<PowerAction> {
    return { action: "protect", target: candidates[0] };
  }
  async getCouncilVote(_ctx: PhaseContext, candidates: [UUID, UUID]): Promise<{ target: UUID }> {
    return { target: candidates[0] };
  }
  async getEliminationMessage() { return mockResponse("goodbye"); }
  async getDiaryEntry() { return mockResponse("diary entry"); }
  async getPlea() { return mockResponse("please keep me"); }
  async getEndgameEliminationVote(ctx: PhaseContext): Promise<TargetDecision> {
    const others = ctx.alivePlayers.filter((p) => p.id !== this.id);
    return { target: others[0]?.id ?? this.id, thinking: "api route test endgame vote" };
  }
  async getAccusation(ctx: PhaseContext) {
    const others = ctx.alivePlayers.filter((p) => p.id !== this.id);
    return { targetId: others[0]?.id ?? this.id, text: "accusation" };
  }
  async getDefense(_ctx: PhaseContext, accusationText?: string, accuserName?: string) {
    return mockResponse(`defense against ${accuserName ?? "unknown"}: ${accusationText ?? "unknown accusation"}`);
  }
  async getOpeningStatement() { return mockResponse("opening"); }
  async getJuryQuestion(_ctx: PhaseContext, finalistIds: [UUID, UUID]) {
    return { targetFinalistId: finalistIds[0], question: "why?" };
  }
  async getJuryAnswer() { return mockResponse("because"); }
  async getClosingArgument() { return mockResponse("closing"); }
  async getJuryVote(_ctx: PhaseContext, finalistIds: [UUID, UUID]): Promise<TargetDecision> {
    return { target: finalistIds[0], thinking: "api route test jury vote" };
  }
}

// ---------------------------------------------------------------------------
// Start a game
// ---------------------------------------------------------------------------

export function buildEngineConfigFromGameRecord(
  gameConfig: Record<string, unknown>,
  minPlayers: number,
  maxPlayers: number,
): GameConfig {
  return {
    conversationPolicy: conversationPolicy(gameConfig.conversationPolicy as GameConfig["conversationPolicy"]),
    ...(typeof gameConfig.mingleSessionsPerRound === "number" && {
      mingleSessionsPerRound: gameConfig.mingleSessionsPerRound,
    }),
    maxRounds: (gameConfig.maxRounds as number) ?? 10,
    minPlayers,
    maxPlayers,
    empowerRevoteVersion: resolveEmpowerRevoteVersion(gameConfig.empowerRevoteVersion),
    decisionContractVersion: resolveInfluenceGameDecisionVersion(gameConfig.gameSchemaVersion, gameConfig.decisionContractVersion),
    gameSchemaVersion: resolveInfluenceGameSchemaVersion(gameConfig.gameSchemaVersion),
    formatManifest: resolveFormatManifest(
      gameConfig.formatManifest ?? LEGACY_FORMAT_MANIFEST,
    ),
    diaryRoomAfterPhases: [Phase.FORMAT_RESOLVE, Phase.COUNCIL],
    // Preserve House narration configuration sealed into the game record.
    ...(typeof gameConfig.enableHouseRoundSummaries === "boolean" && {
      enableHouseRoundSummaries: gameConfig.enableHouseRoundSummaries,
    }),
    ...(typeof gameConfig.enableHouseLongFormSummaries === "boolean" && {
      enableHouseLongFormSummaries: gameConfig.enableHouseLongFormSummaries,
    }),
  };
}

function providerPreflightEnabled(env: NodeJS.ProcessEnv): boolean {
  const value = env.INFLUENCE_LLM_PREFLIGHT?.trim().toLowerCase();
  return value !== "off" && value !== "false" && value !== "0";
}

function providerPreflightTimeoutMs(env: NodeJS.ProcessEnv): number {
  const configured = Number(env.INFLUENCE_LLM_PREFLIGHT_TIMEOUT_MS);
  return Number.isFinite(configured) && configured > 0 ? configured : 10_000;
}

export { providerRequestTimeoutMs } from "./provider-request-timeout.js";

function publicProviderStartupError(error: unknown): string {
  if (error instanceof Error && error.message.trim()) {
    return error.message;
  }
  return String(error);
}

export interface ModelPreflightClient {
  providerLabel: string;
  client: {
    models: {
      list: () => Promise<{ data?: Array<{ id: string }> } | AsyncIterable<{ id?: string; name?: string }>>;
      retrieve?: (modelId: string) => Promise<unknown>;
      get?: (params: { model: string }) => Promise<unknown>;
    };
  };
}

export async function preflightSelectedModel(
  llmConfig: ModelPreflightClient,
  modelId: string,
  providerProfileId: ProviderProfileId,
): Promise<void> {
  if (providerProfileId === "katana") {
    const models = await llmConfig.client.models.list();
    const modelIds = "data" in models && Array.isArray(models.data)
      ? models.data.map((model) => model.id)
      : [];
    if (!modelIds.includes(modelId)) {
      throw new Error(`Model ${modelId} is not available from ${llmConfig.providerLabel}`);
    }
    return;
  }
  if (providerProfileId === "google") {
    if (!llmConfig.client.models.get) {
      throw new Error(`Model preflight is unavailable for ${llmConfig.providerLabel}`);
    }
    await llmConfig.client.models.get({ model: modelId });
    return;
  }

  if (!llmConfig.client.models.retrieve) {
    throw new Error(`Model preflight is unavailable for ${llmConfig.providerLabel}`);
  }
  await llmConfig.client.models.retrieve(modelId);
}

export async function preflightProviderManifest(
  manifest: readonly ResolvedProviderManifestEntry[],
  createClient: (providerProfileId: ProviderProfileId) => ModelPreflightClient | null,
): Promise<void> {
  const providerEntries = new Map<
    ProviderProfileId,
    { client: ModelPreflightClient; modelIds: string[] }
  >();
  for (const entry of manifest) {
    const providerProfileId = entry.providerProfile.id;
    let provider = providerEntries.get(providerProfileId);
    if (!provider) {
      const client = createClient(providerProfileId);
      if (!client) {
        throw new Error("LLM provider not configured");
      }
      provider = { client, modelIds: [] };
      providerEntries.set(providerProfileId, provider);
    }
    provider.modelIds.push(entry.modelId);
  }

  await Promise.all([...providerEntries].map(async ([providerProfileId, provider]) => {
    if (providerProfileId === "katana") {
      const models = await provider.client.client.models.list();
      const availableModelIds = new Set(
        "data" in models && Array.isArray(models.data)
          ? models.data.map((model) => model.id)
          : [],
      );
      const unavailableModelId = provider.modelIds.find(
        (modelId) => !availableModelIds.has(modelId),
      );
      if (unavailableModelId) {
        throw new Error(
          `Model ${unavailableModelId} is not available from ${provider.client.providerLabel}`,
        );
      }
      return;
    }

    await Promise.all(provider.modelIds.map(
      (modelId) => preflightSelectedModel(provider.client, modelId, providerProfileId),
    ));
  }));
}

export async function validateGameStartReadiness(
  db: DrizzleDB,
  gameId: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<{
  error?: string;
  code?:
    | "deployment_admission_closed"
    | "deployment_admission_unavailable"
    | "provider_admission_closed"
    | "provider_admission_unavailable";
  retryable?: boolean;
}> {
  const admission = await checkGameStartAdmission(db);
  if (!admission.ok) return admission;

  const game = (await db
    .select()
    .from(schema.games)
    .where(eq(schema.games.id, gameId)))[0];

  if (!game) {
    return { error: "Game not found" };
  }

  let gameConfig: Record<string, unknown>;
  try {
    gameConfig = JSON.parse(game.config) as Record<string, unknown>;
  } catch {
    return { error: "Invalid game configuration" };
  }

  let resolvedProviderManifest;
  let cutoffs: HouseModelCutoffs | undefined;
  try {
    resolvedProviderManifest = resolveProviderManifestFromGameConfig(gameConfig);
    if (gameConfig.modelRouting !== undefined) {
      const policy = gameModelPolicy(gameConfig);
      if (!policy.contestants) {
        ({ cutoffs } = await readModelLifecycle(db));
        const seats = game.gameKind === "werewolf"
          ? await db.select().from(schema.werewolfLobbySeats).where(eq(schema.werewolfLobbySeats.gameId, gameId))
          : await db.select().from(schema.gamePlayers).where(eq(schema.gamePlayers.gameId, gameId));
        sealGameModelRouting(policy, seats.map(seat => ({ id: seat.id, preference: seat.modelPreference })), game.gameKind !== "werewolf" && gameConfig.visualMode === true, cutoffs);
      }
    }
  } catch (error) {
    return { error: publicProviderStartupError(error) };
  }

  if (game.trackType === "free") {
    const providerAdmission = await checkDailyProviderAdmission(db, resolvedProviderManifest);
    if (!providerAdmission.ok) return providerAdmission;
  }

  if (env.INFLUENCE_API_TEST_MOCK_RUNNER === "true") {
    return {};
  }

  if (gameConfig.modelRouting !== undefined) {
    const policy = gameModelPolicy(gameConfig);
    const seats = game.gameKind === "werewolf"
      ? await db.select().from(schema.werewolfLobbySeats).where(eq(schema.werewolfLobbySeats.gameId, gameId))
      : await db.select().from(schema.gamePlayers).where(eq(schema.gamePlayers.gameId, gameId));
    const sealed = policy.contestants ? gameConfig : { modelRouting: sealGameModelRouting(policy,
      seats.map(seat => ({ id: seat.id, preference: seat.modelPreference })), game.gameKind !== "werewolf" && gameConfig.visualMode === true, cutoffs) };
    const actors = [{ role: "house", id: null }, ...seats.map(seat => ({ role: "player", id: seat.id }))];
    for (const actor of actors) {
      const route = actorProviderManifest(sealed, actor);
      if (!route.some(entry => createLlmClientFromEnv(env, { providerProfileId: entry.providerProfile.id, coordinated: true }))) return { error: "LLM provider not configured" };
    }
    // Discovery is advisory; no remote listing gate for experimental/manual IDs.
    return {};
  }
  if (!providerPreflightEnabled(env)) {
    return {};
  }

  try {
    await preflightProviderManifest(
      resolvedProviderManifest,
      (providerProfileId) => createLlmClientFromEnv(env, {
        maxRetries: 0,
        providerProfileId,
        timeout: providerPreflightTimeoutMs(env),
        openAIServiceTier: normalizeOpenAIRequestServiceTier(gameConfig.serviceTier) ?? "flex",
      }),
    );
  } catch (error) {
    const message = publicProviderStartupError(error);
    if (message === "LLM provider not configured") {
      return { error: message };
    }
    return {
      error: `LLM provider preflight failed: ${message}`,
    };
  }

  return {};
}

export type StartGameOptions = Pick<GameRunnerOptions, "durableUpgradeFrom"> & {
  signal?: AbortSignal;
  /** Optional seam for deterministic tests verifying startup cancellation before provider work. */
  freezeLiveAudioFn?: typeof freezeLiveAudio;
  indexGameDialogueEntriesFn?: typeof indexGameDialogueEntries;
};

export async function startGame(
  db: DrizzleDB,
  gameId: string,
  ownerEpoch?: string,
  options: StartGameOptions = {},
): Promise<{ error?: string }> {
  if (isGameRunning(gameId)) {
    return { error: "Game is already running" };
  }
  const reservation = houseGameRunRegistry.beginStarting(gameId, "influence", {
    signal: options.signal,
  });
  try {
    return await startGameWithOwner(db, gameId, ownerEpoch, options, reservation);
  } finally {
    reservation.finish();
  }
}

async function cancelStartingGameBeforeRun(
  db: DrizzleDB,
  gameId: string,
  ownerEpoch: string | undefined,
  signal: AbortSignal,
): Promise<never> {
  if (ownerEpoch) {
    await relinquishDurableGameRunOwner(
      db,
      gameId,
      ownerEpoch,
      "startup_cancelled_before_run",
    ).catch(() => false);
  }
  throw signal.reason instanceof Error
    ? signal.reason
    : new DurableShutdownError("Game startup cancelled before execution");
}

async function startGameWithOwner(
  db: DrizzleDB,
  gameId: string,
  ownerEpoch: string | undefined,
  options: StartGameOptions,
  reservation: StartingDurableGameReservation,
): Promise<{ error?: string }> {
  if (!ownerEpoch) {
    return { error: "Durable game owner is required" };
  }
  if (reservation.signal.aborted) {
    await cancelStartingGameBeforeRun(db, gameId, ownerEpoch, reservation.signal);
  }
  // Load game record
  const game = (await db
    .select()
    .from(schema.games)
    .where(eq(schema.games.id, gameId)))[0];

  if (!game) {
    return { error: "Game not found" };
  }

  if (game.status !== "in_progress") {
    return { error: "Game must be in_progress to run" };
  }

  if (game.gameKind === "puzzler") {
    reservation.setGameKind("puzzler");
    if (reservation.signal.aborted) {
      await cancelStartingGameBeforeRun(db, gameId, ownerEpoch, reservation.signal);
    }
    startPuzzlerRuntime(db, gameId, ownerEpoch, { signal: reservation.signal });
    return {};
  }
  if (game.gameKind === "werewolf") {
    reservation.setGameKind("werewolf");
    if (reservation.signal.aborted) {
      await cancelStartingGameBeforeRun(db, gameId, ownerEpoch, reservation.signal);
    }
    void registerWatchableGameBestEffort(gameId, "werewolf");
    await startWerewolfRuntime(db, gameId, ownerEpoch, undefined, {
      signal: reservation.signal,
      reservation,
    });
    return {};
  }
  if (game.gameKind !== "influence") return { error: "Unsupported game kind" };
  void registerWatchableGameBestEffort(gameId, "influence");

  // Load players
  const players = await db
    .select()
    .from(schema.gamePlayers)
    .where(eq(schema.gamePlayers.gameId, gameId));

  if (players.length < game.minPlayers) {
    return { error: `Not enough players: ${players.length} < ${game.minPlayers}` };
  }

  // Parse game config
  const gameConfig = JSON.parse(game.config) as Record<string, unknown>;

  const useTestMockRunner = process.env.INFLUENCE_API_TEST_MOCK_RUNNER === "true";
  const runtimesForActor = (id: string | null, role: string) => createLlmProviderRuntimesFromEnv(
    actorProviderManifest(gameConfig, { id, role }), process.env, {
      openAIServiceTier: normalizeOpenAIRequestServiceTier(gameConfig.serviceTier) ?? "flex",
      timeout: providerRequestTimeoutMs(process.env),
      safetyIdentifier: gameSafetyIdentifier(gameId),
    });
  const providerRuntimes = useTestMockRunner ? null : runtimesForActor(null, "house");
  const primaryRuntime = providerRuntimes?.[0];
  const resolvedModelSelection = actorProviderManifest(gameConfig, { role: "house" })[0]!;
  if (!primaryRuntime && !useTestMockRunner) return { error: "House LLM provider not configured" };

  // Create token tracker
  const tokenTracker = new TokenTracker();
  const privateTraceSink = ownerEpoch
    ? createDurablePrivateTraceSink(db, {
        gameId,
        ownerEpoch,
        gameKind: "influence",
        cognitiveArtifactCaptureVersion: game.cognitiveArtifactCaptureVersion,
        logPrefix: "[game-lifecycle]",
        includeEventSequenceInCognitiveWrite: true,
      })
    : undefined;
  const providerExecutionHooks = ownerEpoch
    ? withEvaluationBudget(createApiProviderExecutionHooks(db, { gameId, ownerEpoch }), process.env, "INFLUENCE")
    : undefined;

  const seatMemoryRoster = players.map((player) => {
    const persona = JSON.parse(player.persona) as { name: string };
    return { id: player.id, name: persona.name };
  });
  let influenceSearchOrdinal = 0;
  const externalMemorySearch: ExternalSeatMemorySearch | undefined = !useTestMockRunner
    ? async (actorId, query, signal) => {
        const searchKey = `influence-search:${++influenceSearchOrdinal}:${actorId}`;
        return searchGameMemoryIndex({
          db,
          gameId,
          ownerEpoch: ownerEpoch ?? null,
          roster: seatMemoryRoster,
          query,
          coordinateKey: searchKey,
          embedder: createHouseGameMemoryEmbedder({
            db,
            gameId,
            ownerEpoch: ownerEpoch ?? null,
            round: query.filterRound ?? query.currentRound ?? null,
            phase: "SEARCH",
            coordinateKey: searchKey,
          }),
          signal,
        });
      }
    : undefined;

  // Construct agents from player records
  const agents: IAgent[] = players.map((player) => {
    const persona = JSON.parse(player.persona) as {
      name: string;
      gender?: import("@influence/engine").AgentGender | null;
      personality?: string;
      strategyHints?: string;
      personaKey?: string;
      backstory?: string;
    };
    if (useTestMockRunner) {
      return new ApiTestMockAgent(player.id, persona.name, persona.gender);
    }

    const providerRuntimes = runtimesForActor(player.id, "player");
    const primaryRuntime = providerRuntimes?.[0];
    const resolvedModelSelection = actorProviderManifest(gameConfig, { id: player.id, role: "player" })[0]!;
    if (!primaryRuntime || !providerRuntimes) {
      throw new Error("LLM provider not configured");
    }

    const agentCfg = JSON.parse(player.agentConfig) as {
      model?: string;
      temperature?: number;
      crossGameMemory?: string;
    };

    const personality = resolvePersonality(
      persona.personaKey ?? persona.personality,
    );
    const model = resolvedModelSelection.modelId;

    const agent = new InfluenceAgent(
      player.id,
      persona.name,
      personality,
      primaryRuntime.adapter,
      model,
      persona.backstory,
      {
        gender: persona.gender,
        ...(primaryRuntime.openAIReasoningSummary && { openAIReasoningSummary: primaryRuntime.openAIReasoningSummary }),
        providerProfileId: resolvedModelSelection.providerProfile.id,
        catalogId: resolvedModelSelection.catalogId,
        modelCapabilities: resolvedModelSelection.model.capabilities,
        reasoningPolicy: resolvedModelSelection.reasoningPolicy,
        ...(player.agentProfileId && persona.personality && { personalityPrompt: persona.personality }),
        ...(player.agentProfileId && persona.strategyHints && { strategyInstructions: persona.strategyHints }),
        ...(player.agentProfileId && typeof agentCfg.crossGameMemory === "string" && agentCfg.crossGameMemory.trim()
          && { crossGameMemory: agentCfg.crossGameMemory }),
        ...(agentCfg.temperature !== undefined && { temperature: agentCfg.temperature }),
        ...(privateTraceSink && { privateTraceSink }),
        ...(providerExecutionHooks && { providerExecutionHooks }),
        ...(externalMemorySearch && { externalMemorySearch }),
        providerManifest: providerRuntimes,
        decisionContractVersion: resolveInfluenceGameDecisionVersion(gameConfig.gameSchemaVersion, gameConfig.decisionContractVersion),
      },
    );
    agent.setTokenTracker(tokenTracker);
    return agent;
  });

  const engineConfig = buildEngineConfigFromGameRecord(gameConfig, game.minPlayers, game.maxPlayers);

  const houseInterviewer = !useTestMockRunner && primaryRuntime && providerRuntimes
    ? new LLMHouseInterviewer(
        primaryRuntime.adapter,
        resolvedModelSelection.modelId,
        {
          gameId,
          providerProfileId: resolvedModelSelection.providerProfile.id,
          catalogId: resolvedModelSelection.catalogId,
          modelCapabilities: resolvedModelSelection.model.capabilities,
          reasoningPolicy: resolvedModelSelection.reasoningPolicy,
          ...(ownerEpoch && { ownerEpoch }),
          ...(privateTraceSink && { privateTraceSink }),
          ...(providerExecutionHooks && { providerExecutionHooks }),
          providerManifest: providerRuntimes,
          structuredOutputTimeoutMs: providerRequestTimeoutMs(process.env),
          houseSummaryTimeoutMs: providerRequestTimeoutMs(process.env),
        },
      )
    : undefined;
  houseInterviewer?.setTokenTracker(tokenTracker);

  // Create runner
  let runnerRef: GameRunner | undefined;
  let hydratedEmbeddingsThroughHead: number | null = null;
  const runner = new GameRunner(agents, engineConfig, houseInterviewer, {
    gameId,
    ...(gameConfig.visualMode === true && createVisualGameRuntime(db, gameId, ownerEpoch)),
    ...(options.durableUpgradeFrom && {
      durableUpgradeFrom: options.durableUpgradeFrom,
    }),
    ...(privateTraceSink && { privateTraceSink }),
    tokenTracker,
    ...(!useTestMockRunner && {
      prepareCommitContinuity: async ({
        turnSequence,
        baseDialogueSequence,
        committedTranscriptEntries,
        stagedTranscriptEntries,
        queriesByActor,
        agents: stagedAgents,
      }) => {
        // 1. Index newly staged (and any previously skipped) dialogue entries BEFORE freezing
        //    the turn's continuity capsules so `passiveEmbeddedSequences` captures the exact
        //    document-vector set that the next turn will see.
        let nextDialogueSeq = baseDialogueSequence + 1;
        const materializedStagedDialogue: import("@influence/engine").TranscriptEntry[] = [];
        for (const entry of stagedTranscriptEntries) {
          if (!isDialogueTranscriptScope(entry.scope)) continue;
          materializedStagedDialogue.push({
            ...entry,
            entrySequence: nextDialogueSeq++,
          });
        }
        const nextDialogueHead = nextDialogueSeq - 1;
        if (nextDialogueHead > 0) {
          try {
            const indexedSequences = await loadIndexedGameMemorySequences(db, gameId);
            const unindexedCommitted = committedTranscriptEntries.filter(
              (entry) =>
                entry.entrySequence !== undefined
                && entry.entrySequence <= baseDialogueSequence
                && !indexedSequences.has(entry.entrySequence),
            );
            const unindexedStaged = materializedStagedDialogue.filter(
              (entry) =>
                entry.entrySequence !== undefined
                && !indexedSequences.has(entry.entrySequence),
            );
            const entriesToIndex = [...unindexedCommitted, ...unindexedStaged];
            if (entriesToIndex.length > 0) {
              await indexGameDialogueEntries({
                db,
                gameId,
                ownerEpoch,
                entries: entriesToIndex,
                roster: seatMemoryRoster,
              });
            }
            const needsEmbeddingHydration =
              entriesToIndex.length > 0
              || hydratedEmbeddingsThroughHead !== nextDialogueHead;
            if (needsEmbeddingHydration) {
              const refreshedEmbeddings = await loadGameMemoryEmbeddingsBySequence(
                db,
                gameId,
                nextDialogueHead,
              );
              if (refreshedEmbeddings.size > 0 && runnerRef) {
                runnerRef.setMemoryEmbeddings(refreshedEmbeddings);
              }
              if (runnerRef) {
                hydratedEmbeddingsThroughHead = nextDialogueHead;
              }
            }
          } catch (indexError) {
            if (indexError instanceof MemoryReceiptPersistenceError) throw indexError;
            console.warn(
              `[game-memory-index] Pre-commit dialogue indexing degraded on turn ${turnSequence} for ${gameId}:`,
              indexError instanceof Error ? indexError.message : String(indexError),
            );
          }
        }

        const frozenDocSequences = runnerRef ? runnerRef.getMemoryEmbeddingSequences() : [];

        // 2. Embed changed actor passive queries and freeze both query vectors and
        //    `frozenDocSequences` into every staged continuity capsule.
        const pending: Array<{
          actorId: UUID;
          round: number;
          phase: Phase;
          queryText: string;
        }> = [];
        for (const [actorId, item] of queriesByActor) {
          const prior = stagedAgents.get(actorId)?.getPassiveQueryState?.();
          if (prior?.queryText === item.queryText && prior.embedding !== null) continue;
          pending.push({ actorId, ...item });
        }
        const newlyEmbeddedByActor = new Map<UUID, readonly number[] | null>();
        if (pending.length > 0) {
          try {
            const latest = pending.at(-1)!;
            const embedder = createHouseGameMemoryEmbedder({
              db,
              gameId,
              ownerEpoch: ownerEpoch ?? null,
              round: latest.round,
              phase: "PASSIVE_RECALL",
              coordinateKey: `passive-recall:turn-${turnSequence}`,
            });
            const batch = await embedder.embedBatch(
              pending.map((item) => item.queryText),
              "query",
            );
            for (let i = 0; i < pending.length; i++) {
              const item = pending[i]!;
              newlyEmbeddedByActor.set(item.actorId, batch.vectors[i] ?? null);
            }
          } catch (err) {
            if (err instanceof MemoryReceiptPersistenceError) throw err;
            console.warn(
              `[game-memory-index] Passive query embedding degraded on turn ${turnSequence} for ${gameId}:`,
              err instanceof Error ? err.message : String(err),
            );
          }
        }

        for (const [actorId, agent] of stagedAgents) {
          const prior = agent.getPassiveQueryState?.();
          const queryItem = queriesByActor.get(actorId);
          const resolvedQueryText = queryItem?.queryText ?? prior?.queryText ?? null;
          const resolvedEmbedding = newlyEmbeddedByActor.has(actorId)
            ? (newlyEmbeddedByActor.get(actorId) ?? null)
            : queryItem && prior?.queryText === queryItem.queryText
              ? (prior.embedding ?? null)
              : !queryItem
                ? (prior?.embedding ?? null)
                : null;
          agent.setPassiveQueryState?.(
            resolvedQueryText,
            resolvedEmbedding,
            frozenDocSequences,
          );
        }
      },
    }),
    durableTurnStore: createDurableGameRunnerStore(db, { gameId, ownerEpoch }, {
      ...(gameConfig.audioMode === true && { requiredAfterCommit: () => ensureLiveAudio(db, gameId, ownerEpoch) }),
      onCommitted: async (result, snapshot) => {
        const shouldIndexPostCommit =
          useTestMockRunner
          || result.state.cursor.kind === "retrospective"
          || result.state.cursor.kind === "terminal";
        if (shouldIndexPostCommit) {
          try {
            if (result.dialogueSequences.length > 0 && snapshot) {
              const committedSequences = new Set(result.dialogueSequences);
              const newEntries = snapshot.transcriptEntries.filter(
                (entry) =>
                  entry.entrySequence !== undefined
                  && committedSequences.has(entry.entrySequence),
              );
              if (newEntries.length > 0) {
                await indexGameDialogueEntries({
                  db,
                  gameId,
                  ownerEpoch,
                  entries: newEntries,
                  roster: seatMemoryRoster,
                  ...(useTestMockRunner && {
                    embedder: new GeminiMemoryEmbedder({ apiKey: "" }),
                  }),
                });
              }
            }
          } catch (indexError) {
            if (indexError instanceof MemoryReceiptPersistenceError) throw indexError;
            console.warn(
              `[game-memory-index] Post-commit terminal dialogue indexing skipped for ${gameId}:`,
              indexError instanceof Error ? indexError.message : String(indexError),
            );
          }
        }
        await reconcileAcceptedActionsForLifecycle(db, {
          gameId,
          ownerEpoch,
          ...(result.canonicalEvents.length > 0 && {
            events: result.canonicalEvents.map((entry) => entry.event),
          }),
        });
        const refresh = await tryRefreshGameWatchStateSummary(
          db,
          gameId,
          "durable_turn_committed",
        );
        await publishCurrentWatchState(
          db,
          gameId,
          "durable turn commit",
          refresh?.watchState,
        );
        if (refresh) {
          await refreshPublicProjectionsBestEffort(db, {
            kind: "game_live_summary_changed",
            gameId,
          });
        }
      },
    }),
    beforeAcceptedCommit: () => assertOwnerActive(db, gameId, ownerEpoch),
    onDecisionRepair: async (repair) => {
      await recordGameDecisionRepair(db, { gameId, ownerEpoch, repair });
    },
  });
  runnerRef = runner;

  // Close the owner-claim-to-runner-init crash window before returning to the
  // request or startup reconciler. This is idempotent for adopted games and
  // commits the explicit roster bootstrap for a new game.
  if (reservation.signal.aborted) {
    await cancelStartingGameBeforeRun(db, gameId, ownerEpoch, reservation.signal);
  }
  if (gameConfig.audioMode === true) {
    await (options.freezeLiveAudioFn ?? freezeLiveAudio)(db, gameId);
  }
  if (reservation.signal.aborted) {
    await cancelStartingGameBeforeRun(db, gameId, ownerEpoch, reservation.signal);
  }
  await runner.prepareDurableExecution();
  if (reservation.signal.aborted) {
    await cancelStartingGameBeforeRun(db, gameId, ownerEpoch, reservation.signal);
  }
  const committedDialogueHead = runner.transcriptLog.reduce(
    (max, entry) => Math.max(max, entry.entrySequence ?? 0),
    0,
  );
  const requiredDocSequences = runner.getRequiredPassiveEmbeddedSequences();
  const plannedTurnRow = !useTestMockRunner
    ? (
        await db
          .select({ id: schema.gameTurns.id })
          .from(schema.gameTurns)
          .where(and(eq(schema.gameTurns.gameId, gameId), eq(schema.gameTurns.status, "planned")))
          .limit(1)
      )[0]
    : undefined;
  const hasPlannedTurn = Boolean(plannedTurnRow);

  // Defer backfilling unindexed rows when an unfinished turn (`status = "planned"`) is
  // already in flight so legacy unfrozen turns cannot observe newly enriched vectors mid-turn.
  if (!useTestMockRunner && !hasPlannedTurn && committedDialogueHead > 0) {
    if (reservation.signal.aborted) {
      await cancelStartingGameBeforeRun(db, gameId, ownerEpoch, reservation.signal);
    }
    try {
      const indexedSequences = await loadIndexedGameMemorySequences(db, gameId);
      if (reservation.signal.aborted) {
        await cancelStartingGameBeforeRun(db, gameId, ownerEpoch, reservation.signal);
      }
      const unindexedEntries = runner.transcriptLog.filter(
        (entry) =>
          entry.entrySequence !== undefined
          && entry.entrySequence <= committedDialogueHead
          && !indexedSequences.has(entry.entrySequence),
      );
      if (unindexedEntries.length > 0) {
        await (options.indexGameDialogueEntriesFn ?? indexGameDialogueEntries)({
          db,
          gameId,
          ownerEpoch,
          entries: unindexedEntries,
          roster: seatMemoryRoster,
          signal: reservation.signal,
        });
      }
    } catch (indexError) {
      if (reservation.signal.aborted) {
        await cancelStartingGameBeforeRun(db, gameId, ownerEpoch, reservation.signal);
      }
      if (indexError instanceof MemoryReceiptPersistenceError) {
        await markDurableContextConflict(db, gameId, ownerEpoch).catch(() => false);
        throw indexError;
      }
      console.warn(
        `[game-memory-index] Initial dialogue backfill skipped for ${gameId}:`,
        indexError instanceof Error ? indexError.message : String(indexError),
      );
    }
  }

  if (committedDialogueHead > 0 || requiredDocSequences.size > 0) {
    if (reservation.signal.aborted) {
      await cancelStartingGameBeforeRun(db, gameId, ownerEpoch, reservation.signal);
    }
    try {
      const initialEmbeddings = await loadGameMemoryEmbeddingsBySequence(
        db,
        gameId,
        committedDialogueHead,
      );
      for (const requiredSeq of requiredDocSequences) {
        if (requiredSeq <= committedDialogueHead && !initialEmbeddings.has(requiredSeq)) {
          throw new Error(
            `Frozen passive recall requires document embedding sequence ${requiredSeq} for ${gameId}, but it was missing from game_memory_index`,
          );
        }
      }
      if (initialEmbeddings.size > 0) {
        runner.setMemoryEmbeddings(initialEmbeddings);
      }
    } catch (loadError) {
      if (reservation.signal.aborted) {
        await cancelStartingGameBeforeRun(db, gameId, ownerEpoch, reservation.signal);
      }
      if (loadError instanceof MemoryReceiptPersistenceError) {
        await markDurableContextConflict(db, gameId, ownerEpoch).catch(() => false);
        throw loadError;
      }
      if (requiredDocSequences.size > 0) {
        throw loadError;
      }
      console.warn(
        `[game-memory-index] Initial embedding hydration skipped for ${gameId}:`,
        loadError instanceof Error ? loadError.message : String(loadError),
      );
    }
  }

  if (reservation.signal.aborted) {
    await cancelStartingGameBeforeRun(db, gameId, ownerEpoch, reservation.signal);
  }

  // Run game asynchronously
  const heartbeat = ownerEpoch
    ? startOwnerHeartbeat(db, gameId, ownerEpoch, runner)
    : undefined;
  let promise!: Promise<void>;
  try {
    promise = runGameAsync(db, gameId, runner, tokenTracker, gameConfig, ownerEpoch, heartbeat)
      .finally(() => {
        houseGameRunRegistry.unregister(gameId, promise);
      });

    houseGameRunRegistry.register({
      gameId,
      gameKind: "influence",
      ...(ownerEpoch && { ownerEpoch }),
      startedAt: new Date(),
      promise,
      abort: () => runner.abort(),
    });
  } catch (error) {
    heartbeat?.stop();
    throw error;
  }

  return {};
}

export function classifyGameRunFailure(error: unknown): {
  failureReason: string;
  failureDetails: Record<string, unknown>;
} {
  const message = error instanceof Error ? error.message : String(error);
  if (error instanceof LegacyEngineDrainedCutoverError) {
    return {
      failureReason: error.code,
      failureDetails: { message },
    };
  }
  if (error instanceof CompetitionSettlementRepairRequiredError) {
    return {
      failureReason: error.code,
      failureDetails: { reason: error.reason, message },
    };
  }
  if (error instanceof GameCompletionSettlementError) {
    return {
      failureReason: error.code,
      failureDetails: { safeFailureCode: error.safeFailureCode, message },
    };
  }
  return { failureReason: "runner_failed", failureDetails: { message } };
}

export async function tryReturnZeroEventOwnerFailureToWaiting(
  db: DrizzleDB,
  gameId: string,
  ownerEpoch: string,
  errorMessage: string,
): Promise<
  | { outcome: "returned_to_waiting"; cleanup: OwnerStartupFailureResult }
  | { outcome: "retained_for_resume" }
  | {
      outcome: "not_returned";
      cleanupFailure: { code: "stale_owner" | "invalid_state" | "unknown"; message: string };
    }
> {
  try {
    return {
      outcome: "returned_to_waiting",
      cleanup: await markOwnerStartupFailed(db, gameId, ownerEpoch, errorMessage),
    };
  } catch (error) {
    if (
      error instanceof GameOwnerTransitionError
      && error.code === "stale_owner"
      && await relinquishDurableGameRunOwner(
        db,
        gameId,
        ownerEpoch,
        "startup_failed_after_durable_initialization",
      )
    ) {
      return { outcome: "retained_for_resume" };
    }
    return {
      outcome: "not_returned",
      cleanupFailure: {
        code: error instanceof GameOwnerTransitionError ? error.code : "unknown",
        message: error instanceof Error ? error.message : String(error),
      },
    };
  }
}

export async function reconcilePostgameMediaAfterCompletion(
  db: DrizzleDB,
  gameId: string,
  reconcile: typeof reconcilePostgameMediaForGame = reconcilePostgameMediaForGame,
): Promise<boolean> {
  try {
    await reconcile(db, gameId);
    return true;
  } catch {
    console.warn("[postgame-media] Completion reconciliation deferred");
    return false;
  }
}

// ---------------------------------------------------------------------------
// Async game execution
// ---------------------------------------------------------------------------

async function relinquishInterruptedGame(
  db: DrizzleDB,
  gameId: string,
  ownerEpoch: string,
): Promise<void> {
  await relinquishDurableGameRunOwner(
    db,
    gameId,
    ownerEpoch,
    "runner_interrupted",
  ).catch(() => false);
  await tryRefreshGameWatchStateSummary(db, gameId, "runner_interrupted");
}

async function runGameAsync(
  db: DrizzleDB,
  gameId: string,
  runner: GameRunner,
  tokenTracker: TokenTracker,
  gameConfig: Record<string, unknown>,
  ownerEpoch?: string,
  heartbeat?: OwnerLeaseHeartbeatHandle,
): Promise<void> {
  try {
    if (gameConfig.audioMode === true && ownerEpoch) await ensureLiveAudio(db, gameId, ownerEpoch);
    await runner.run();
    if (!ownerEpoch) {
      throw new Error(`Durable completion owner is required for game ${gameId}`);
    }
    await reconcileAcceptedActionsForLifecycle(db, { gameId, ownerEpoch });
    await settleDurableTerminalGame(db, { gameId, ownerEpoch });
    await notifyChampionshipGameCompletion(db, gameId);
    const refresh = await tryRefreshGameWatchStateSummary(db, gameId, "completion");
    await publishCurrentWatchState(db, gameId, "completion", refresh?.watchState);
    await refreshPublicProjectionsBestEffort(db, { kind: "game_completed", gameId });
    await reconcilePostgameMediaAfterCompletion(db, gameId);
  } catch (err) {
    if (err instanceof ProviderDeferredError) {
      const outcome = await handleDurableProviderDeferral(db, {
        gameId,
        ownerEpoch,
        error: err,
        aborted: runner.aborted,
        leaseLost: heartbeat?.leaseLost,
      });
      if (outcome !== "skipped") return;
    }
    if (err instanceof LiveAudioBlocked && ownerEpoch) { await pauseLiveAudio(db, gameId, ownerEpoch); return; }
    if (err instanceof ContextSourceConflictError && ownerEpoch && !runner.aborted) {
      console.error("[worker-error]", operationalError("game-worker", "context_source_conflict",
        "Saved context changed and game execution needs repair.", err, { game_id: gameId }));
      if (await markDurableContextConflict(db, gameId, ownerEpoch)) {
        await relinquishDurableGameRunOwner(db, gameId, ownerEpoch, "context_source_conflict");
        await tryRefreshGameWatchStateSummary(db, gameId, "context_source_conflict");
        broadcastRaw(gameId, { type: "error", message: "Game execution needs repair because a saved call's context changed. Committed play is preserved." });
      }
      return;
    }
    if (err instanceof MemoryReceiptPersistenceError && ownerEpoch && !runner.aborted) {
      console.error("[worker-error]", operationalError("game-worker", "memory_receipt_persistence_failed",
        "Provider receipt persistence failed and game execution was fenced.", err, { game_id: gameId }));
      if (await markDurableContextConflict(db, gameId, ownerEpoch)) {
        await relinquishDurableGameRunOwner(db, gameId, ownerEpoch, "memory_receipt_persistence_failed");
        await tryRefreshGameWatchStateSummary(db, gameId, "memory_receipt_persistence_failed");
        broadcastRaw(gameId, { type: "error", message: "Game execution needs repair because provider spend accounting could not be persisted. Committed play is preserved." });
      }
      return;
    }
    if (err instanceof RetrospectiveExecutionError && ownerEpoch && !runner.aborted) {
      const paused = await pauseRetrospectiveExecution(db, gameId, ownerEpoch, err);
      if (paused) {
        await tryRefreshGameWatchStateSummary(db, gameId, "retrospective_failure");
        broadcastRaw(gameId, { type: "game_status", gameId, status: "suspended", terminal: false, reasonCode: "retrospective_failed",
          message: "Retrospective paused after a required step failed. The competitive result is unchanged." });
      }
      return;
    }
    if (err instanceof VisualPreparationBlocked) {
      await pauseForVisualRepair(db, err);
      await tryRefreshGameWatchStateSummary(db, gameId, "visual_preparation");
      // If policy changed during the attempt, release for ordinary worker adoption.
      const [current] = await db.select({ status: schema.games.status }).from(schema.games).where(eq(schema.games.id, gameId));
      if (current?.status === "in_progress" && ownerEpoch) await relinquishInterruptedGame(db, gameId, ownerEpoch);
      return;
    }
    if (!runner.aborted) {
      console.error("[worker-error]", operationalError("game-worker", "durable_runner_failed",
        "The durable game runner stopped.", err, { game_id: gameId }));
    }


    if (ownerEpoch) {
      try {
        const settlement = await getGameCompletionSettlementSummary(db, gameId);
        if (settlement.state === "completed") {
          await notifyChampionshipGameCompletion(db, gameId);
          const refresh = await tryRefreshGameWatchStateSummary(db, gameId, "completion_confirmed");
          await publishCurrentWatchState(db, gameId, "completion confirmed", refresh?.watchState);
          await refreshPublicProjectionsBestEffort(db, { kind: "game_completed", gameId });
          await reconcilePostgameMediaAfterCompletion(db, gameId);
          return;
        }
        if (settlement.state === "repair_required") {
          await db.update(schema.gameExecutionStates).set({
            status: "repair_required",
            updatedAt: new Date().toISOString(),
          }).where(and(
            eq(schema.gameExecutionStates.gameId, gameId),
            eq(schema.gameExecutionStates.ownerEpoch, ownerEpoch),
          ));
        }
      } catch (transitionError) {
        console.error("[worker-error]", operationalError("game-worker", "settlement_check_failed",
          "The game completion settlement could not be checked.", transitionError, { game_id: gameId }));
      }
    }

    if (ownerEpoch && runner.aborted) {
      const currentGame = (await db
        .select({ status: schema.games.status })
        .from(schema.games)
        .where(eq(schema.games.id, gameId)))[0];
      // The admin stop route commits `cancelled` before aborting the local
      // runner. Every other abort is process/ownership lifecycle: preserve the
      // committed game and let a current or replacement runtime adopt it.
      if (currentGame?.status === "in_progress") {
        await relinquishInterruptedGame(db, gameId, ownerEpoch);
      }
      return;
    }
    if (ownerEpoch) {
      await relinquishInterruptedGame(db, gameId, ownerEpoch);
      broadcastRaw(gameId, {
        type: "error",
        message: "The game runner disconnected; committed play remains available for restart.",
      });
    }
  } finally {
    heartbeat?.stop();
  }
}
