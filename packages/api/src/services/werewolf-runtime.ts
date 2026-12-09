import {generateWerewolfHouseNarration} from "@influence/engine/werewolf/house-narration";
import { sanitizeOwnerLearningFailureExceptionForLog } from "./owner-learning-failure-evidence.js";
import { notifyChampionshipGameCompletion } from "./championship-runtime.js";
import { providerRequestTimeoutMs } from "./provider-request-timeout.js";
import { MemoryReceiptPersistenceError, ProviderDeferredError, type PrivateDecisionTrace } from "@influence/engine";
import { deferProviderGame } from "./provider-game-retry.js";
import { freezeLiveAudio, ensureLiveAudio, pauseLiveAudio, LiveAudioBlocked } from "./audio-live.js";
import { actorProviderManifest, type GameModelRouting } from "@influence/engine";
import { fixtureWerewolfRetrospective, fixtureRetrospectiveCapacity, RetrospectiveExecutionError, ProviderUnavailableError } from "@influence/engine";
import { pauseRetrospectiveExecution } from "./game-retrospective-recovery.js";
import { WerewolfVisualBlocked } from "./werewolf-visual-policy.js";
import { createWerewolfVisualPreparation } from "./werewolf-visual-runtime.js";
import { and, eq, isNotNull } from "drizzle-orm";
import { createLlmProviderRuntimesFromEnv, gameSafetyIdentifier, normalizeOpenAIRequestServiceTier, resolveProviderManifestFromGameConfig } from "@influence/engine";
import {
  applyWerewolfCognitionUpdate,
  createInitialWerewolfSeatContinuity,
  extractOptionalWerewolfCognition,
  runWerewolf,
  replayWerewolf,
  WerewolfModelAgent,
  werewolfExecutionFinished,
  withEvaluationBudget,
  type WerewolfAgent,
  type WerewolfEvent,
  type WerewolfSeatContinuityState,
} from "@influence/engine/werewolf";
import { schema, type DrizzleDB } from "../db/index.js";
import { createApiProviderExecutionHooks } from "./provider-call-journal.js";
import { renewGameRunOwner } from "./game-ownership.js";
import {
  lockWerewolfOwner,
  createWerewolfStore,
  completeWerewolfAudioGame,
  readWerewolfEvents,
  releaseWerewolfOwner,
} from "./werewolf-games.js";
import { loadPayloads } from "./payload-storage.js";
import {
  COGNITIVE_ARTIFACT_CAPTURE_VERSION,
  writeCognitiveArtifactsForTrace,
} from "./cognitive-artifact-writer.js";
import { writePrivateDecisionTrace } from "./private-trace-writer.js";
import { recordPromptReuseForTrace } from "./prompt-reuse-accounting.js";
import {
  createHouseGameMemoryEmbedder,
  indexWerewolfDialogueEvents,
  loadIndexedGameMemorySequences,
  resolveWerewolfTurnRecall,
  searchWerewolfMemoryIndex,
} from "./game-memory-index.js";

/**
 * Rebuild each seat's durable V2 Belief Ledger & Tactical Notes from accepted
 * provider logical calls through the committed `werewolf_events` frontier.
 */
export async function loadWerewolfSeatContinuity(
  db: DrizzleDB,
  gameId: string,
  committedEvents: readonly WerewolfEvent[],
): Promise<Map<string, WerewolfSeatContinuityState>> {
  const result = new Map<string, WerewolfSeatContinuityState>();
  const start = committedEvents.find((e) => e.type === "werewolf.started");
  if (!start || start.type !== "werewolf.started") return result;

  const maxCommittedSequence = committedEvents.at(-1)?.sequence ?? 0;
  const roster = start.payload.players.map((p) => ({ id: p.id, name: p.name }));

  const callRows = await loadPayloads(
    db
      .select({
        actorId: schema.providerLogicalCalls.actorId,
        action: schema.providerLogicalCalls.action,
        round: schema.providerLogicalCalls.round,
        semanticCoordinate: schema.providerLogicalCalls.semanticCoordinate,
        acceptedValue: schema.providerLogicalCalls.acceptedValue,
      })
      .from(schema.providerLogicalCalls)
      .where(
        and(
          eq(schema.providerLogicalCalls.gameId, gameId),
          eq(schema.providerLogicalCalls.actorRole, "player"),
          isNotNull(schema.providerLogicalCalls.acceptedAttemptId),
        ),
      ),
  );

  // Map event sequence -> phase from committed event stream
  const phaseBySequence = new Map<number, string>();
  let phase = "introduction";
  for (const ev of committedEvents) {
    if (ev.type === "werewolf.phase_started") phase = ev.payload.phase;
    phaseBySequence.set(ev.sequence, phase);
  }

  const orderedCalls = callRows
    .flatMap((row) => {
      const coord = row.semanticCoordinate;
      if (
        !row.actorId
        || !row.acceptedValue
        || typeof row.acceptedValue !== "object"
        || Array.isArray(row.acceptedValue)
        || !coord
        || typeof coord !== "object"
        || !("kind" in coord)
        || coord.kind !== "werewolf_action"
        || !("eventSequence" in coord)
        || typeof coord.eventSequence !== "number"
        || coord.eventSequence > maxCommittedSequence
      ) {
        return [];
      }
      return [{ ...row, actorId: row.actorId, eventSequence: coord.eventSequence }];
    })
    .sort((a, b) => a.eventSequence - b.eventSequence);

  for (const row of orderedCalls) {
    const extracted = extractOptionalWerewolfCognition(
      row.acceptedValue as Record<string, unknown>,
    );
    if (extracted.status !== "valid") continue;
    const prev = result.get(row.actorId) ?? createInitialWerewolfSeatContinuity();
    const cleanAction = row.action.startsWith("werewolf.")
      ? row.action.slice("werewolf.".length)
      : row.action;
    const rawPhase = phaseBySequence.get(row.eventSequence) ?? "day";
    const observationPhase = rawPhase === "pack" ? "night" : rawPhase;
    const updated = applyWerewolfCognitionUpdate({
      current: prev,
      candidate: extracted.candidate,
      selfId: row.actorId,
      roster,
      day: row.round ?? 0,
      phase: observationPhase,
      action: cleanAction,
      eventSequence: row.eventSequence,
    });
    result.set(row.actorId, updated);
  }

  return result;
}

function createWerewolfPrivateTraceSink(
  db: DrizzleDB,
  gameId: string,
  ownerEpoch: string,
): (trace: PrivateDecisionTrace) => Promise<void> {
  return async (trace: PrivateDecisionTrace) => {
    const enrichedTrace: PrivateDecisionTrace = {
      ...trace,
      gameId,
      ownerEpoch,
    };
    const werewolfEventSequence = trace.boundary?.finalEventSequence;

    try {
      const artifactResult = await writeCognitiveArtifactsForTrace(db, {
        gameId,
        trace: enrichedTrace,
        captureVersion: COGNITIVE_ARTIFACT_CAPTURE_VERSION,
      });
      if (!artifactResult.ok) {
        console.warn(`[werewolf] Cognitive artifact capture degraded for ${gameId}: ${artifactResult.error}`);
      }
    } catch (error) {
      console.warn(`[werewolf] Cognitive artifact capture failed for ${gameId}:`, error);
    }

    try {
      const traceResult = await writePrivateDecisionTrace(db, {
        gameId,
        ownerEpoch,
        trace: enrichedTrace,
      });
      if (!traceResult.ok) {
        console.warn(`[werewolf] Private trace degraded for ${gameId}: ${traceResult.error}`);
      }
    } catch (error) {
      console.warn(`[werewolf] Private trace sink failed for ${gameId}:`, error);
    }

    try {
      await recordPromptReuseForTrace(db, {
        gameId,
        ownerEpoch,
        trace: enrichedTrace,
        eventSequence: werewolfEventSequence,
      });
    } catch (error) {
      console.warn(`[werewolf] Prompt reuse capture failed for ${gameId}:`, error);
    }
  };
}

const active = new Map<string, { controller: AbortController; promise: Promise<void> }>();
export const isWerewolfRunning = (gameId: string) => active.has(gameId);
export const activeWerewolfCount = () => active.size;
export function abortWerewolf(gameId: string) {
  const game = active.get(gameId);
  game?.controller.abort();
  return Boolean(game);
}
export async function abortAllWerewolf() {
  const games = [...active.values()];
  for (const game of games) game.controller.abort();
  await Promise.all(games.map((game) => game.promise));
}

export async function waitForWerewolfCompletion(gameId: string): Promise<void> {
  const running = active.get(gameId);
  if (running) {
    await running.promise;
  }
}

export async function startWerewolfRuntime(db: DrizzleDB, gameId: string, ownerEpoch: string, agentOverride?: WerewolfAgent) {
  if (active.has(gameId)) throw new Error("Werewolf is already running");
  const [game] = await db.select().from(schema.games).where(eq(schema.games.id, gameId));
  if (!game || game.gameKind !== "werewolf" || game.status !== "in_progress") throw new Error("Werewolf is not running");
  const controller = new AbortController();
  const config = JSON.parse(game.config) as Record<string, unknown>;
  const mockAgent: WerewolfAgent = { prepareRetrospectiveCapacity: fixtureRetrospectiveCapacity, getRetrospectiveStatement: fixtureWerewolfRetrospective, async decide({ request, observation }) {
    if (request.action === "snipe") return {kind: "item_use", itemId: null, targetId: null, text: "I am holding my shot tonight for better information.", cue: null};
    if ("solo" in request && request.solo) return {kind: "solo_target", targetId: request.legalTargetIds[0]!, text: "I choose this player for tonight.", cue: null};
    if (request.action === "speaking_priority") return { kind: "speaking_priority", priority: 50 };
    if (request.action === "conversation") return { kind: "conversation", text: null, cue: null, recipientId: null, replyToContributionId: null };
    if (request.action === "public_vote" || request.action === "pack_propose") return { kind: "spoken_target", targetId: request.legalTargetIds[0]!, text: "I will follow this choice.", cue: null, thinking: "Fixture choice" };
    if (request.action === "open_thread") return { kind: "opening", text: "Who changed their mind?", cue: null, recipientIds: request.legalRecipientIds.slice(0, 3) };
    if (request.action === "discuss" && observation.turnReminder?.stage === "reply"
      && request.actorId !== observation.turnReminder.respondentIds[0]) return { kind: "speech", cue: null, text: null };
    return request.legalTargetIds.length ? { kind: "target", targetId: request.legalTargetIds[0]!, thinking: "Fixture choice" }
      : { kind: "speech", cue: null, text: "I will compare the claims with today's vote." };
  } };
  const runtimeOptions = {
    openAIServiceTier: normalizeOpenAIRequestServiceTier(config.serviceTier) ?? "flex",
    timeout: providerRequestTimeoutMs(process.env),
    safetyIdentifier: gameSafetyIdentifier(gameId),
  };
  const contestantRuntimes = new Map(Object.keys((config.modelRouting as GameModelRouting | undefined)?.contestants ?? {}).map(id => [id,
    createLlmProviderRuntimesFromEnv(actorProviderManifest(config, { id, role: "player" }), process.env, runtimeOptions) ?? []]));

  const isRealModelRun = !agentOverride && process.env.INFLUENCE_API_TEST_MOCK_RUNNER !== "true";
  const initialEvents = isRealModelRun ? await readWerewolfEvents(db, gameId) : [];
  const startEvent = initialEvents.find((e) => e.type === "werewolf.started");
  const roster = startEvent?.type === "werewolf.started"
    ? startEvent.payload.players.map((p) => ({ id: p.id, name: p.name }))
    : [];
  const initialSeatContinuity = isRealModelRun
    ? await loadWerewolfSeatContinuity(db, gameId, initialEvents)
    : undefined;
  let memorySearchOrdinal = 0;

  const agent = agentOverride ?? (process.env.INFLUENCE_API_TEST_MOCK_RUNNER === "true" ? mockAgent : new WerewolfModelAgent({
    runtimes: contestantRuntimes.size ? [...new Map([...contestantRuntimes.values()].flat().map(runtime => [runtime.catalogId, runtime])).values()] : createLlmProviderRuntimesFromEnv(resolveProviderManifestFromGameConfig(config), process.env, runtimeOptions) ?? [],
    runtimesForActor: actorId => contestantRuntimes.get(actorId) ?? createLlmProviderRuntimesFromEnv(actorProviderManifest(config, { id: actorId, role: "player" }), process.env, runtimeOptions) ?? [],
    hooks: withEvaluationBudget(createApiProviderExecutionHooks(db, { gameId, ownerEpoch }), process.env), ownerEpoch,
    v2Engine: {
      enabled: true,
      initialSeatContinuity,
      resolveTurnRecall: async ({ actionSlot, actorId, currentDay, query, signal }) => {
        const recallKey = `werewolf-turn-recall:slot-${actionSlot}:${actorId}`;
        return resolveWerewolfTurnRecall({
          db,
          gameId,
          ownerEpoch,
          roster,
          actionSlot,
          actorId,
          currentDay,
          query,
          coordinateKey: recallKey,
          embedder: createHouseGameMemoryEmbedder({
            db,
            gameId,
            ownerEpoch,
            round: currentDay,
            phase: "TURN_RECALL",
            coordinateKey: recallKey,
            evaluationGameKind: "WEREWOLF",
          }),
          signal,
        });
      },
      externalMemorySearch: async (actorId, query, signal) => {
        const searchKey = `werewolf-search:${++memorySearchOrdinal}:${actorId}`;
        return searchWerewolfMemoryIndex({
          db,
          gameId,
          ownerEpoch,
          roster,
          query,
          coordinateKey: searchKey,
          embedder: createHouseGameMemoryEmbedder({
            db,
            gameId,
            ownerEpoch,
            round: query.filterRound ?? null,
            phase: "SEARCH",
            coordinateKey: searchKey,
            evaluationGameKind: "WEREWOLF",
          }),
          signal,
        });
      },
      privateTraceSink: createWerewolfPrivateTraceSink(db, gameId, ownerEpoch),
    },
  }));
  let heartbeatFailure = false;
  const heartbeat = setInterval(() => {
    void renewGameRunOwner(db, gameId, ownerEpoch).catch((error) => {
      console.error(`[werewolf] Lease renewal failed for ${gameId}`, error);
      heartbeatFailure = true;
      controller.abort();
    });
  }, 30_000);
  heartbeat.unref();
  const store = createWerewolfStore(db, gameId, ownerEpoch, config.audioMode === true);
  let prepareIntroduction = async () => {};
  if (isRealModelRun) {
    const append = store.append;
    const houseRuntimes = createLlmProviderRuntimesFromEnv(actorProviderManifest(config, {role: "house"}), process.env, runtimeOptions) ?? [];
    const hooks = withEvaluationBudget(createApiProviderExecutionHooks(db, {gameId, ownerEpoch}), process.env);
    prepareIntroduction = async () => {
      const events = await store.read();
      if (events.length > 1 && !werewolfExecutionFinished(replayWerewolf(events))) {
        const indexedSequences = await loadIndexedGameMemorySequences(db, gameId);
        const unindexedSequences = new Set(
          events
            .filter((ev) => ev.type === "werewolf.action_accepted" && !indexedSequences.has(ev.sequence))
            .map((ev) => ev.sequence),
        );
        if (unindexedSequences.size > 0) {
          await indexWerewolfDialogueEvents({
            db,
            gameId,
            ownerEpoch,
            events,
            onlyEventSequences: unindexedSequences,
            signal: controller.signal,
          }).catch((err) => {
            if (err instanceof MemoryReceiptPersistenceError) throw err;
            console.warn(`[werewolf] Memory index recovery backfill degraded for ${gameId}:`, err);
          });
        }
      }
      const event = events[0];
      // Only newly created games author an opening; never backfill accepted replay history.
      if (config.houseNarrationVersion !== 1 || events.length !== 1 || !event || event.houseNarrationCallIds) return;
      const ids: import("@influence/engine/werewolf/house-narration").WerewolfHouseCallIds = {};
      for (const audience of ["mystery", "omniscient"] as const) {
        const generated = await generateWerewolfHouseNarration({events, audience, runtimes: houseRuntimes, hooks, ownerEpoch, signal: controller.signal});
        if (generated) ids[audience] = generated.callIds;
      }
      await db.transaction(async tx => {
        await lockWerewolfOwner(tx, gameId, ownerEpoch);
        await tx.update(schema.werewolfEvents).set({event: {...event, houseNarrationCallIds: ids}})
          .where(and(eq(schema.werewolfEvents.gameId, gameId), eq(schema.werewolfEvents.sequence, 1)));
      });
    };
    store.append = async (event, retrospectiveInput) => {
      const events = [...await store.read(), event];
      for (const audience of ["mystery", "omniscient"] as const) {
        const generated = await generateWerewolfHouseNarration({events, audience, runtimes: houseRuntimes, hooks, ownerEpoch, signal: controller.signal});
        if (generated) event.houseNarrationCallIds = {...event.houseNarrationCallIds, [audience]: generated.callIds};
      }
      await append(event, retrospectiveInput);
      if (event.type === "werewolf.action_accepted") {
        await indexWerewolfDialogueEvents({
          db,
          gameId,
          ownerEpoch,
          events,
          onlyEventSequences: new Set([event.sequence]),
          signal: controller.signal,
        }).catch((err) => {
          if (err instanceof MemoryReceiptPersistenceError) throw err;
          console.warn(`[werewolf] Memory index append degraded for ${gameId}:`, err);
        });
      }
    };
  }
  let recoverVisuals = async () => {};
  if (config.visualMode === true) {
    const prepareTurn = store.prepare!;
    const prepareScene = createWerewolfVisualPreparation(db, gameId, ownerEpoch, controller.signal);
    recoverVisuals = async () => {
      const events = await store.read();
      const last = events.at(-1);
      // A reload after committing night resolution must still prepare its scene.
      if (last?.type === "werewolf.night_resolved")
        await prepareScene.night(replayWerewolf(events.slice(0, -1)), last, replayWerewolf(events));
    };
    const append = store.append;
    store.append = async (event, retrospectiveInput) => {
      const before = event.type === "werewolf.night_resolved" ? replayWerewolf(await store.read()) : null;
      await append(event, retrospectiveInput);
      if (before) await prepareScene.night(before, event, replayWerewolf(await store.read()));
    };
    store.prepare = async (state, request, sequence) => {
      await prepareTurn(state, request, sequence);
      await prepareScene(state, request);
    };
  }
  if (config.audioMode === true) {
    await freezeLiveAudio(db, gameId);
    const append = store.append;
    store.append = async (event, retrospectiveInput) => {
      await append(event, retrospectiveInput);
      await ensureLiveAudio(db, gameId, ownerEpoch, controller.signal);
    };
  }
  const promise = prepareIntroduction().then(recoverVisuals).then(async () => {
    if (config.audioMode === true && (await store.read()).length) await ensureLiveAudio(db, gameId, ownerEpoch, controller.signal);
    return runWerewolf(store, agent, controller.signal);
  })
    .then(async () => { if (config.audioMode === true) await completeWerewolfAudioGame(db,gameId,ownerEpoch); })
    .then(() => notifyChampionshipGameCompletion(db, gameId))
    .catch(async (error) => {
      if (error instanceof ProviderDeferredError && !controller.signal.aborted && !heartbeatFailure) { await deferProviderGame(db, gameId, ownerEpoch, error); return; }
      if (error instanceof LiveAudioBlocked) { await pauseLiveAudio(db, gameId, ownerEpoch); return; }
      if (error instanceof RetrospectiveExecutionError && !controller.signal.aborted && !heartbeatFailure) {
        await pauseRetrospectiveExecution(db, gameId, ownerEpoch, error);
        return;
      }
      if (error instanceof WerewolfVisualBlocked) return;
      // A circuit cooldown is recoverable. Release ownership without advancing the
      // frozen turn or suspending the game; the worker can reclaim after health recovery.
      const circuitOpen = error instanceof ProviderUnavailableError && error.outcome.kind === "circuit_open";
      if (!controller.signal.aborted) {
        if (circuitOpen) console.warn(`[werewolf] Waiting for provider health recovery for ${gameId}; frozen turn preserved`);
        else console.error(`[werewolf] Execution failed for ${gameId}`, error);
      }
      let diagnostic = sanitizeOwnerLearningFailureExceptionForLog(error);
      while (diagnostic.cause) diagnostic = diagnostic.cause;
      try { await releaseWerewolfOwner(db, gameId, ownerEpoch, !circuitOpen && !controller.signal.aborted && !heartbeatFailure,
        { message: diagnostic.message.slice(0, 2048), code: diagnostic.code ?? null }); }
      catch (releaseError) { console.error(`[werewolf] Owner release failed for ${gameId}; lease expiry will fence recovery`, releaseError); }
    })
    .finally(() => { clearInterval(heartbeat); active.delete(gameId); });
  active.set(gameId, { controller, promise });
}
