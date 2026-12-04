import { isSpectatorHuddleSpeech } from "./open-conversation";
import { optionalPerformanceCue } from "./performance-cue";
import { hashCanonicalJson } from "@influence/prompt-lab-protocol";
import type { CanonicalGameEvent } from "./canonical-events";
import {
  durableProviderSemanticCoordinateForSubcall,
} from "./durable-game-turn";
import type {
  DurableJsonObject,
  GameExecutionCursorV1,
  GameExecutionStateV1,
  GameTurnBranchKindV1,
  GameTurnCommitDraftV1,
  GameTurnIntentV1,
  GameTurnNextExecutionV1,
  GamePublicationDraftV1,
  GameTurnTranscriptDraftV1,
} from "./durable-game-turn";
import type {
  DurableGameTurnSnapshotV1,
  GameStreamEvent,
  GameRunnerOptions,
  PhaseContext,
  IAgent,
  PlayerContinuityCapsule,
  TranscriptEntry,
} from "./game-runner.types";
import { PLAYER_CONTINUITY_CAPSULE_VERSION } from "./game-runner.types";
import {
  applyCognitionTurnUpdate,
  cloneBeliefLedger,
  cloneSceneTacticalNotes,
} from "./player-belief-ledger";
import type { UUID } from "./types";
import { Phase } from "./types";
import { projectViewerDecisionEvent } from "./viewer-decision-events";
import { durableProviderLogicalCallId } from "./provider-execution";

export interface DurableTurnIntentInput {
  branch: GameTurnBranchKindV1;
  action: string;
  actorIds?: string[];
  targetIds?: string[];
  handles?: string[];
  participantIds?: string[];
  providerActions?: Array<{ actorId: string | null; action: string; contractId: string }>;
}

export interface StagedTurnEffects {
  canonicalEvents: CanonicalGameEvent[];
  transcriptEntries: TranscriptEntry[];
  streamEvents: GameStreamEvent[];
  playerContinuityCapsules: PlayerContinuityCapsule[];
  acceptedProviderCallIds: string[];
}

const STAGED_AGENT_METHODS = new Set<PropertyKey>([
  "getRetrospectiveStatement",
  "getIntroduction",
  "getLobbyMessage",
  "getVotes",
  "getEmpowerRevote",
  "pickRoundFormat",
  "getMingleIntent",
  "sendRoomMessage",
  "takeMingleTurn",
  "getAllianceAction",
  "getAllianceHuddleTurn",
  "getSaveOrEliminateBallot",
  "getVoteBombBallot",
  "getMajorityEliminationBallot",
  "getEvenVotesBallot",
  "getRestrictedHistoryBallot",
  "getTwoNamesInitialNames",
  "getTwoNamesOverride",
  "getTwoNamesReplacement",
  "getTwoNamesBallot",
  "breakTwoNamesTie",
  "getTwoNamesPlea",
  "getBouncePointer",
  "getSafetyBounceVote",
  "breakFormatEliminationTie",
  "getEliminationMessage",
  "getLastMessage",
  "getDiaryEntry",
  "getPlea",
  "getEndgameEliminationVote",
  "getAccusation",
  "getDefense",
  "getOpeningStatement",
  "getJuryQuestion",
  "getJuryAnswer",
  "getClosingArgument",
  "getJuryVote",
]);

const VIEWER_SAFE_TRANSCRIPT_SCOPES = new Set<TranscriptEntry["scope"]>([
  "public",
  "system",
  "mingle",
  "whisper",
  "diary",
]);

export function toDurableJsonObject(value: unknown): DurableJsonObject {
  const encoded = JSON.stringify(value);
  if (encoded === undefined) throw new Error("Native XState snapshot is not JSON serializable");
  const parsed: unknown = JSON.parse(encoded);
  if (parsed === null || Array.isArray(parsed) || typeof parsed !== "object") {
    throw new Error("Native XState snapshot must serialize to an object");
  }
  return parsed as DurableJsonObject;
}

export function createDurableTurnIntent(
  execution: GameExecutionStateV1,
  input: DurableTurnIntentInput,
): GameTurnIntentV1 {
  const turnSequence = execution.heads.turnSequence + 1;
  const turnId = `${execution.gameId}:turn:${turnSequence}`;
  const actorIds = [...(input.actorIds ?? [])];
  const seed = hashCanonicalJson({
    gameId: execution.gameId,
    turnSequence,
    cursor: execution.cursor,
    action: input.action,
  });
  return {
    version: 1,
    gameId: execution.gameId,
    turnId,
    turnSequence,
    seed,
    baseHeads: structuredClone(execution.heads),
    branch: { version: 1, kind: input.branch, action: input.action },
    actorIds,
    targetIds: [...(input.targetIds ?? [])],
    handles: [...(input.handles ?? [])],
    participantIds: [...(input.participantIds ?? actorIds)],
    providerSubcalls: (input.providerActions ?? []).map((call, index) => {
      const slot = index + 1;
      const semanticCoordinate = {
        version: 1 as const,
        kind: "durable_turn" as const,
        turnId,
        subcallSlot: slot,
      };
      return {
        version: 1 as const,
        slot,
        logicalCallId: durableProviderLogicalCallId({
          gameId: execution.gameId,
          turnId,
          subcallSlot: slot,
        }),
        semanticCoordinate,
        actorId: call.actorId,
        action: call.action,
        contractId: call.contractId,
      };
    }),
  };
}

export function capturePlayerContinuity(
  agents: ReadonlyMap<UUID, IAgent>,
): PlayerContinuityCapsule[] {
  const result: PlayerContinuityCapsule[] = [];
  for (const agent of agents.values()) {
    const capsule = agent.getContinuityCapsule?.();
    if (!capsule) continue;
    result.push(structuredClone({
      ...capsule,
      playerId: agent.id,
      playerName: agent.name,
    }));
  }
  return result;
}

function stagedAgent(
  agent: IAgent,
  initial: PlayerContinuityCapsule | null,
  fullRoster: ReadonlyArray<{ id: UUID; name: string }>,
  providerBindings: readonly GameTurnIntentV1["providerSubcalls"][number][],
  providerTurnId: string | null,
  acceptedProviderCallIds: Set<string>,
  isActive: () => boolean,
  visual?: { prepare: NonNullable<GameRunnerOptions["prepareVisualTurn"]>; committed: DurableGameTurnSnapshotV1; recordVisualContext?: (context: PhaseContext) => void; recordCue?: (context: PhaseContext, turnId: string, cue: import("./visual-mode").PerformanceCue) => void },
): { agent: IAgent; readCapsule: () => PlayerContinuityCapsule | null } {
  let capsule = initial ? structuredClone(initial) : null;
  let beliefLedger = capsule
    ? cloneBeliefLedger(capsule.beliefLedger)
    : agent.getBeliefLedger?.();
  let sceneTacticalNotes = capsule
    ? cloneSceneTacticalNotes(capsule.sceneTacticalNotes)
    : agent.getSceneTacticalNotes?.();
  let lastTurnContext: { round: number; phase: Phase; roster: Array<{ id: UUID; name: string }> } | null = null;
  const overrides: Partial<IAgent> = {
    getContinuityCapsule: () => capsule ? structuredClone({
      version: PLAYER_CONTINUITY_CAPSULE_VERSION,
      beliefLedger: capsule.beliefLedger,
      sceneTacticalNotes: capsule.sceneTacticalNotes,
      ...(capsule.passiveQueryText !== undefined && {
        passiveQueryText: capsule.passiveQueryText,
      }),
      ...(capsule.passiveQueryEmbedding !== undefined && {
        passiveQueryEmbedding: capsule.passiveQueryEmbedding
          ? [...capsule.passiveQueryEmbedding]
          : null,
      }),
      ...(capsule.passiveEmbeddedSequences !== undefined && {
        passiveEmbeddedSequences: capsule.passiveEmbeddedSequences
          ? [...capsule.passiveEmbeddedSequences]
          : null,
      }),
    }) : null,
    getPassiveQueryState: () => {
      const baseState = agent.getPassiveQueryState?.();
      const embeddedSeqs =
        capsule?.passiveEmbeddedSequences !== undefined
          ? capsule.passiveEmbeddedSequences
          : baseState?.embeddedSequences;
      return {
        queryText: capsule?.passiveQueryText ?? baseState?.queryText ?? null,
        embedding: capsule?.passiveQueryEmbedding
          ? [...capsule.passiveQueryEmbedding]
          : (baseState?.embedding ?? null),
        ...(embeddedSeqs !== undefined && {
          embeddedSequences: embeddedSeqs ? [...embeddedSeqs] : null,
        }),
      };
    },
    setPassiveQueryState: (queryText, embedding, embeddedSequences) => {
      if (capsule) {
        capsule.passiveQueryText = queryText;
        capsule.passiveQueryEmbedding = embedding ? [...embedding] : null;
        if (embeddedSequences !== undefined) {
          capsule.passiveEmbeddedSequences = embeddedSequences ? [...embeddedSequences] : null;
        }
      } else {
        agent.setPassiveQueryState?.(queryText, embedding, embeddedSequences);
      }
    },
  };
  if (beliefLedger) {
    overrides.getBeliefLedger = () => {
      if (!beliefLedger) throw new Error(`Agent ${agent.id} lost staged belief ledger`);
      return cloneBeliefLedger(beliefLedger);
    };
    overrides.getSceneTacticalNotes = () => cloneSceneTacticalNotes(sceneTacticalNotes ?? []);
    overrides.commitCognitionCandidate = (candidate, context) => {
      if (!beliefLedger) throw new Error(`Agent ${agent.id} lost staged belief ledger`);
      const round = context?.round ?? lastTurnContext?.round ?? 1;
      const phase = context?.phase ?? lastTurnContext?.phase ?? Phase.INIT;
      const action = context?.action ?? "turn";
      const roster = context?.roster ?? lastTurnContext?.roster ?? [...fullRoster];
      const result = applyCognitionTurnUpdate(beliefLedger, sceneTacticalNotes ?? [], {
        selfId: agent.id,
        round,
        phase,
        action,
        roster,
        candidate,
      });
      beliefLedger = cloneBeliefLedger(result.ledger);
      sceneTacticalNotes = cloneSceneTacticalNotes(result.sceneTacticalNotes);
      if (capsule) {
        capsule.beliefLedger = cloneBeliefLedger(result.ledger);
        capsule.sceneTacticalNotes = cloneSceneTacticalNotes(result.sceneTacticalNotes);
      }
      return result;
    };
    overrides.getRecallContinuitySnapshot = () => ({
      beliefLedger: cloneBeliefLedger(beliefLedger!),
      sceneTacticalNotes: cloneSceneTacticalNotes(sceneTacticalNotes ?? []),
    });
  }
  let providerBindingIndex = 0;
  let proxy: IAgent;
  proxy = new Proxy(agent, {
    get(target, property) {
      const override = Reflect.get(overrides, property);
      if (override !== undefined) return override;
      const value: unknown = Reflect.get(target, property);
      if (typeof value !== "function") return value;
      if (!STAGED_AGENT_METHODS.has(property)) return value.bind(target);
      return async (...args: unknown[]) => {
        if (!isActive()) throw new Error("Durable scratch turn is no longer active");
        const maybeCtx = args[0] as PhaseContext | undefined;
        if (maybeCtx && typeof maybeCtx.round === "number" && Array.isArray(maybeCtx.alivePlayers)) {
          const rosterById = new Map<UUID, string>();
          for (const p of fullRoster) rosterById.set(p.id, p.name);
          for (const p of maybeCtx.alivePlayers) rosterById.set(p.id, p.name);
          for (const j of maybeCtx.jury ?? []) rosterById.set(j.playerId, j.playerName);
          lastTurnContext = {
            round: maybeCtx.round,
            phase: maybeCtx.phase,
            roster: Array.from(rosterById, ([id, name]) => ({ id, name })),
          };
        }
        const providerBinding = providerBindings[providerBindingIndex++] ?? null;
        if (visual && property !== "getRetrospectiveStatement") {
          const context = args[0] as PhaseContext | undefined;
          if (!providerTurnId || !context || context.selfId !== agent.id || context.gameId !== visual.committed.execution.gameId) {
            throw new Error("Visual agent turn does not match its durable game boundary");
          }
          const prepared = await visual.prepare({
            context: structuredClone(context), method: String(property), turnId: providerTurnId,
            committedHeads: structuredClone(visual.committed.execution.heads),
            committedCursor: structuredClone(visual.committed.execution.cursor),
          });
          if (!isActive()) throw new Error("Durable scratch turn ended during scene preparation");
          args[0] = { ...context, visual: structuredClone(prepared) };
          visual.recordVisualContext?.(args[0] as PhaseContext);
        }
        const semanticCoordinate = providerBinding && providerTurnId
          ? durableProviderSemanticCoordinateForSubcall(providerTurnId, providerBinding)
          : null;
        target.setDurableProviderTurnBinding?.(providerBinding ? {
          turnId: semanticCoordinate!.turnId,
          subcallSlot: providerBinding.slot,
          semanticCoordinate: structuredClone(semanticCoordinate!),
        } : null);
        return Promise.resolve(Reflect.apply(value, proxy, args)).then((result: unknown) => {
          if (providerBinding && providerResultWasAccepted(result)) {
            acceptedProviderCallIds.add(providerBinding.logicalCallId);
          }
          if (visual && providerTurnId && providerResultWasAccepted(result) && result && typeof result === "object" && "cue" in result) {
            const cue = optionalPerformanceCue(result.cue);
            if (cue !== null && cue !== undefined) {
              if (!isActive()) throw new Error("Durable scratch ended before cue acceptance");
              visual.recordCue?.(args[0] as PhaseContext, providerTurnId, cue);
            }
          }
          return result;
        });
      };
    },
  });
  return {
    agent: proxy,
    readCapsule: () => capsule ? structuredClone(capsule) : null,
  };
}

export function createStagedAgents(
  agents: ReadonlyMap<UUID, IAgent>,
  continuity: readonly PlayerContinuityCapsule[],
  providerSubcalls: readonly GameTurnIntentV1["providerSubcalls"][number][] = [],
  providerTurnId: string | null = null,
  visual?: { prepare: NonNullable<GameRunnerOptions["prepareVisualTurn"]>; committed: DurableGameTurnSnapshotV1; recordVisualContext?: (context: PhaseContext) => void; recordCue?: (context: PhaseContext, turnId: string, cue: import("./visual-mode").PerformanceCue) => void },
): {
  agents: Map<UUID, IAgent>;
  readContinuity: () => PlayerContinuityCapsule[];
  readAcceptedProviderCallIds: () => string[];
  stop: () => void;
} {
  let active = true;
  const capsules = new Map(continuity.map((entry) => [entry.playerId, entry]));
  const providerBindingsByActor = new Map<string, GameTurnIntentV1["providerSubcalls"][number][]>();
  for (const entry of providerSubcalls) {
    if (!entry.actorId) continue;
    const bindings = providerBindingsByActor.get(entry.actorId) ?? [];
    bindings.push(entry);
    providerBindingsByActor.set(entry.actorId, bindings);
  }
  const acceptedProviderCallIds = new Set<string>();
  const readers: Array<() => PlayerContinuityCapsule | null> = [];
  const staged = new Map<UUID, IAgent>();
  const fullRoster = Array.from(agents.values(), (entry) => ({
    id: entry.id,
    name: entry.name,
  }));
  for (const [id, agent] of agents) {
    const wrapped = stagedAgent(
      agent,
      capsules.get(id) ?? null,
      fullRoster,
      providerBindingsByActor.get(id) ?? [],
      providerTurnId,
      acceptedProviderCallIds,
      () => active,
      visual,
    );
    staged.set(id, wrapped.agent);
    readers.push(wrapped.readCapsule);
  }
  return {
    agents: staged,
    readContinuity: () => readers.flatMap((read) => {
      const value = read();
      return value ? [value] : [];
    }),
    readAcceptedProviderCallIds: () => [...acceptedProviderCallIds],
    stop: () => { active = false; },
  };
}

function providerResultWasAccepted(result: unknown): boolean {
  if (result === null || result === undefined || typeof result !== "object") return false;
  const record = result as Record<string, unknown>;
  if (record.providerAbsence !== undefined || record.engineFallback !== undefined) return false;
  if (record.decisionSource === "fallback") return false;
  return true;
}

export function collectStagedEffects(input: {
  base: DurableGameTurnSnapshotV1;
  canonicalEvents: readonly CanonicalGameEvent[];
  transcriptEntries: readonly TranscriptEntry[];
  streamEvents: readonly GameStreamEvent[];
  playerContinuityCapsules: readonly PlayerContinuityCapsule[];
  acceptedProviderCallIds?: readonly string[];
}): StagedTurnEffects {
  return {
    canonicalEvents: input.canonicalEvents.slice(input.base.canonicalEvents.length).map((entry) => structuredClone(entry)),
    transcriptEntries: input.transcriptEntries.slice(input.base.transcriptEntries.length).map((entry) => structuredClone(entry)),
    streamEvents: input.streamEvents.map((entry) => structuredClone(entry)),
    playerContinuityCapsules: input.playerContinuityCapsules.map((entry) => structuredClone(entry)),
    acceptedProviderCallIds: [...(input.acceptedProviderCallIds ?? [])],
  };
}

export function buildTurnCommitDraft(input: {
  base: DurableGameTurnSnapshotV1;
  intent: GameTurnIntentV1;
  nextCursor: GameExecutionCursorV1;
  xstateSnapshot: DurableJsonObject;
  houseNarrativeContinuity: GameTurnNextExecutionV1["houseNarrativeContinuity"];
  effects: StagedTurnEffects;
}): GameTurnCommitDraftV1 {
  const eventDrafts = input.effects.canonicalEvents.map((event) => ({
    version: 1 as const,
    round: event.round,
    phase: event.phase,
    type: event.type,
    source: event.source,
    visibility: event.visibility,
    payloadVersion: event.payloadVersion,
    sourcePointers: structuredClone(event.sourcePointers),
    payload: structuredClone(event.payload) as unknown as DurableJsonObject,
  }));
  const transcriptDrafts = input.effects.transcriptEntries.map((entry) => Object.fromEntries(
    Object.entries(structuredClone(entry)).filter(([key]) => key !== "timestamp" && key !== "entrySequence"),
  ) as GameTurnTranscriptDraftV1);
  const publicationDrafts: GamePublicationDraftV1[] = [
    ...input.effects.canonicalEvents.flatMap((event, index) => projectViewerDecisionEvent(event)
      ? [{
          version: 1 as const,
          kind: "canonical_event" as const,
          eventIndex: index,
          availableAt: null,
        }]
      : []),
    ...input.effects.transcriptEntries.flatMap((entry, index) => (VIEWER_SAFE_TRANSCRIPT_SCOPES.has(entry.scope) || isSpectatorHuddleSpeech(entry))
      ? [{
          version: 1 as const,
          kind: "transcript_entry" as const,
          transcriptIndex: index,
          availableAt: null,
      }]
      : []),
  ];
  let pacingHead = input.base.execution.nextPublicationAvailableAt;
  let lastPresentationPhase = input.base.execution.lastPresentationPhase;
  const scheduledPublications = publicationDrafts.map((publication) => {
    pacingHead = nextDeterministicPublicationTime(pacingHead);
    if (
      publication.kind === "canonical_event"
      && input.effects.canonicalEvents[publication.eventIndex]?.type === "game.phase_entered"
    ) {
      lastPresentationPhase = input.effects.canonicalEvents[publication.eventIndex]!.phase;
    }
    return { ...publication, availableAt: pacingHead };
  });
  const terminalPublication: GamePublicationDraftV1[] = input.nextCursor.kind === "terminal"
    ? [{
        version: 1,
        kind: "completion",
        eventIndex: null,
        availableAt: null,
      }]
    : [];
  const publications = [...scheduledPublications, ...terminalPublication];
  return {
    version: 1,
    gameId: input.intent.gameId,
    turnId: input.intent.turnId,
    turnSequence: input.intent.turnSequence,
    intentHash: hashCanonicalJson(input.intent),
    expectedBaseHeads: structuredClone(input.intent.baseHeads),
    nextExecution: {
      version: 1,
      status: input.nextCursor.kind === "terminal"
        ? "terminal"
        : "ready",
      lastPresentationPhase,
      nextPublicationAvailableAt: input.nextCursor.kind === "terminal" ? null : pacingHead,
      xstateSnapshot: structuredClone(input.xstateSnapshot),
      cursor: structuredClone(input.nextCursor),
      playerContinuityCapsules: input.effects.playerContinuityCapsules.map((entry) => structuredClone(entry)),
      houseNarrativeContinuity: input.houseNarrativeContinuity
        ? structuredClone(input.houseNarrativeContinuity)
        : null,
      retry: null,
    },
    canonicalEvents: eventDrafts,
    transcriptEntries: transcriptDrafts,
    publications,
    acceptedProviderCallIds: [...input.effects.acceptedProviderCallIds],
  };
}

function nextDeterministicPublicationTime(previous: string | null): string {
  const previousMs = previous === null ? 0 : Date.parse(previous);
  if (!Number.isFinite(previousMs)) {
    throw new Error("Durable publication pacing head is not a canonical timestamp");
  }
  return new Date(previousMs + 1).toISOString();
}
