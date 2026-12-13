import { describe, expect, it } from "bun:test";
import { canonicalJson, hashCanonicalJson } from "@influence/prompt-lab-protocol";
import type { CanonicalGameEvent } from "../canonical-events";
import type {
  GamePublicationV1,
  GameTurnCommitDraftV1,
  GameTurnCommitResultV1,
  GameTurnIntentV1,
} from "../durable-game-turn";
import {
  assertGameTurnCommitDraftV1,
  assertGameTurnIntentV1,
} from "../durable-game-turn";
import { createStagedAgents } from "../durable-game-runner";
import { GameRunner } from "../game-runner";
import { TemplateHouseInterviewer } from "../house-interviewer";
import { durableProviderLogicalCallId, ProviderDeferredError, ProviderUnavailableError } from "../provider-execution";
import type {
  DurableGameTurnCommittedV1,
  DurableGameTurnInitializationV1,
  DurableGameTurnPlanV1,
  DurableGameTurnSnapshotV1,
  DurableGameTurnStore,
  PhaseContext,
  HouseNarrativeTurnContext,
  HouseSummaryAttemptResult,
  TranscriptEntry,
} from "../game-runner.types";
import { createUUID, GameState } from "../game-state";
import { seededRandom } from "../seeded-random";
import { createOpeningBeliefLedger } from "../player-belief-ledger";
import { Phase } from "../types";
import { replayCanonicalEvents } from "../game-projection";
import type { RetrospectiveInputV1 } from "../retrospective";
import { MockAgent } from "./mock-agent";
import { TEST_GAME_CONFIG } from "./full-game-test-support";

const DIALOGUE_SCOPES = new Set<TranscriptEntry["scope"]>([
  "public",
  "mingle",
  "huddle",
  "whisper",
  "system",
]);

class MemoryDurableTurnStore implements DurableGameTurnStore {
  private retrospectiveInput: RetrospectiveInputV1 | null = null;
  async readRetrospectiveSource() {
    const snapshot = this.snapshot!;
    const outcome = replayCanonicalEvents(snapshot.canonicalEvents).retrospectiveOutcomeSource!;
    const turn = [...this.committed.values()].find(item => item.snapshot.execution.heads.eventSequence >= outcome.eventSequence)!;
    const transcriptThroughSequence = turn.snapshot.execution.heads.dialogueSequence;
    const dialogueAnchors = snapshot.transcriptEntries.flatMap(entry => entry.entrySequence !== undefined && entry.entrySequence <= transcriptThroughSequence
      ? [{ entrySequence: entry.entrySequence, eventSequence: Math.min(outcome.eventSequence,
        [...this.committed.values()].find(item => item.snapshot.execution.heads.dialogueSequence >= entry.entrySequence!)!.snapshot.execution.heads.eventSequence) }] : []);
    return { input: structuredClone(this.retrospectiveInput), transcriptThroughSequence, dialogueAnchors };
  }
  snapshot: DurableGameTurnSnapshotV1 | null = null;
  initializeCalls = 0;
  readonly plannedActions: string[] = [];
  readonly committedActions: string[] = [];
  readonly committedDrafts: GameTurnCommitDraftV1[] = [];
  beforeCommit?: (draft: GameTurnCommitDraftV1) => Promise<void>;
  onCommit?: (draft: GameTurnCommitDraftV1, snapshot: DurableGameTurnSnapshotV1) => void;
  throwAfterCommitAction: string | null = null;
  private threwAfterCommit = false;
  private readonly planned = new Map<string, GameTurnIntentV1>();
  private readonly committed = new Map<string, DurableGameTurnCommittedV1>();

  plannedIntentForAction(action: string): GameTurnIntentV1 | undefined {
    return [...this.planned.values()].find((intent) => intent.branch.action === action);
  }

  plannedIntentsForAction(action: string): GameTurnIntentV1[] {
    return [...this.planned.values()].filter(intent => intent.branch.action === action);
  }

  async load(): Promise<DurableGameTurnSnapshotV1 | null> {
    return this.snapshot ? structuredClone(this.snapshot) : null;
  }

  async initialize(input: DurableGameTurnInitializationV1): Promise<DurableGameTurnSnapshotV1> {
    this.initializeCalls += 1;
    if (this.snapshot) return structuredClone(this.snapshot);
    this.snapshot = {
      version: 1,
      execution: {
        version: 1,
        gameId: input.gameId,
        ownerEpoch: "test-owner",
        status: "ready",
        heads: {
          version: 1,
          turnSequence: 0,
          eventSequence: 0,
          eventHash: null,
          dialogueSequence: 0,
          publicationSequence: 0,
        },
        lastPresentationPhase: null,
        nextPublicationAvailableAt: null,
        xstateSnapshot: structuredClone(input.xstateSnapshot),
        cursor: structuredClone(input.cursor),
        playerContinuityCapsules: structuredClone(input.playerContinuityCapsules),
        houseNarrativeContinuity: structuredClone(input.houseNarrativeContinuity),
        retry: null,
      },
      canonicalEvents: structuredClone(input.canonicalEvents),
      transcriptEntries: structuredClone(input.transcriptEntries),
    };
    return structuredClone(this.snapshot);
  }

  async planNextTurn(intent: GameTurnIntentV1): Promise<DurableGameTurnPlanV1> {
    assertGameTurnIntentV1(intent);
    const existingCommit = this.committed.get(intent.turnId);
    if (existingCommit) {
      return {
        status: "committed",
        ...structuredClone(existingCommit),
      };
    }
    const existing = this.planned.get(intent.turnId);
    if (existing && hashCanonicalJson(existing) !== hashCanonicalJson(intent)) {
      throw new Error(`conflicting intent ${intent.turnId}`);
    }
    this.planned.set(intent.turnId, structuredClone(intent));
    this.plannedActions.push(intent.branch.action);
    return { version: 1, status: "execute", intent: structuredClone(intent) };
  }

  async commitTurn(draft: GameTurnCommitDraftV1, retrospectiveInput?: RetrospectiveInputV1): Promise<DurableGameTurnCommittedV1> {
    assertGameTurnCommitDraftV1(draft);
    const existing = this.committed.get(draft.turnId);
    if (existing) return structuredClone(existing);
    await this.beforeCommit?.(draft);
    if (retrospectiveInput) this.retrospectiveInput = structuredClone(retrospectiveInput);
    const base = this.snapshot;
    if (!base) throw new Error("commit before initialization");
    const committedAt = "2026-08-27T00:00:00.000Z";
    const events = draft.canonicalEvents.map((event, index) => ({
      sequence: draft.expectedBaseHeads.eventSequence + index + 1,
      gameId: draft.gameId,
      round: event.round,
      phase: event.phase,
      type: event.type,
      timestamp: committedAt,
      source: event.source,
      visibility: event.visibility,
      payloadVersion: event.payloadVersion,
      sourcePointers: structuredClone(event.sourcePointers),
      payload: structuredClone(event.payload),
    }) as CanonicalGameEvent);
    let nextDialogueSequence = draft.expectedBaseHeads.dialogueSequence + 1;
    const transcriptEntries = draft.transcriptEntries.map((entry, index) => ({
      ...structuredClone(entry),
      timestamp: Date.parse(committedAt) + index,
      ...(DIALOGUE_SCOPES.has(entry.scope)
        ? { entrySequence: nextDialogueSequence++ }
        : {}),
    }) as TranscriptEntry);
    const eventHash = events.at(-1)
      ? hashCanonicalJson(events.at(-1)!)
      : draft.expectedBaseHeads.eventHash;
    const publications: GamePublicationV1[] = draft.publications.map((publication, index) => ({
      version: 1,
      gameId: draft.gameId,
      sequence: draft.expectedBaseHeads.publicationSequence + index + 1,
      turnId: draft.turnId,
      turnSequence: draft.turnSequence,
      turnPublicationOrdinal: index + 1,
      availableAt: publication.availableAt,
      payload: publication.kind === "canonical_event"
        ? {
            version: 1,
            kind: "canonical_event",
            eventSequence: events[publication.eventIndex]!.sequence,
          }
        : publication.kind === "transcript_entry"
          ? {
              version: 1,
              kind: "transcript_entry",
              turnId: draft.turnId,
              transcriptOrdinal: publication.transcriptIndex + 1,
            }
          : {
              version: 1,
              kind: publication.kind,
              eventSequence: publication.eventIndex === null
                ? null
                : events[publication.eventIndex]!.sequence,
            },
    }));
    const nextSnapshot: DurableGameTurnSnapshotV1 = {
      version: 1,
      execution: {
        version: 1,
        gameId: draft.gameId,
        ownerEpoch: base.execution.ownerEpoch,
        status: draft.nextExecution.status,
        heads: {
          version: 1,
          turnSequence: draft.turnSequence,
          eventSequence: draft.expectedBaseHeads.eventSequence + events.length,
          eventHash,
          dialogueSequence: nextDialogueSequence - 1,
          publicationSequence: draft.expectedBaseHeads.publicationSequence + publications.length,
        },
        lastPresentationPhase: draft.nextExecution.lastPresentationPhase,
        nextPublicationAvailableAt: draft.nextExecution.nextPublicationAvailableAt,
        xstateSnapshot: structuredClone(draft.nextExecution.xstateSnapshot),
        cursor: structuredClone(draft.nextExecution.cursor),
        playerContinuityCapsules: structuredClone(draft.nextExecution.playerContinuityCapsules),
        houseNarrativeContinuity: structuredClone(draft.nextExecution.houseNarrativeContinuity),
        retry: structuredClone(draft.nextExecution.retry),
      },
      canonicalEvents: [...base.canonicalEvents, ...events].map((entry) => structuredClone(entry)),
      transcriptEntries: [...base.transcriptEntries, ...transcriptEntries].map((entry) => structuredClone(entry)),
    };
    const result: GameTurnCommitResultV1 = {
      version: 1,
      gameId: draft.gameId,
      turnId: draft.turnId,
      turnSequence: draft.turnSequence,
      intentHash: draft.intentHash,
      effectHash: hashCanonicalJson(draft),
      committedAt,
      state: structuredClone(nextSnapshot.execution),
      canonicalEvents: events.map((event) => ({
        sequence: event.sequence,
        eventHash: hashCanonicalJson(event),
        event: structuredClone(event),
      })),
      dialogueSequences: transcriptEntries.flatMap((entry) => entry.entrySequence ? [entry.entrySequence] : []),
      publications,
      alreadyCommitted: false,
    };
    const committed: DurableGameTurnCommittedV1 = {
      version: 1,
      result,
      snapshot: nextSnapshot,
    };
    this.snapshot = structuredClone(nextSnapshot);
    this.committed.set(draft.turnId, structuredClone(committed));
    this.committedActions.push(this.planned.get(draft.turnId)?.branch.action ?? "unknown");
    this.committedDrafts.push(structuredClone(draft));
    this.onCommit?.(draft, nextSnapshot);
    if (
      !this.threwAfterCommit
      && this.throwAfterCommitAction === this.planned.get(draft.turnId)?.branch.action
    ) {
      this.threwAfterCommit = true;
      throw new Error("simulated ambiguous commit response");
    }
    return structuredClone(committed);
  }
}

class ObservedAgent extends MockAgent {
  introductionCalls = 0;
  lobbyCalls = 0;
  readonly lobbyContexts: PhaseContext[] = [];

  constructor(
    id: string,
    name: string,
    private readonly introductionDelayMs = 0,
  ) {
    super(id, name);
  }

  override async getIntroduction(ctx: PhaseContext) {
    this.introductionCalls += 1;
    if (this.introductionDelayMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, this.introductionDelayMs));
    }
    return super.getIntroduction(ctx);
  }

  override async getLobbyMessage(ctx: PhaseContext) {
    this.lobbyCalls += 1;
    this.lobbyContexts.push(structuredClone(ctx));
    return super.getLobbyMessage(ctx);
  }
}

const DURABLE_HOUSE_PUBLIC_COPY = "  The House clocks Alpha's entrance and Beta's immediate counter-position.  ";
const DURABLE_HOUSE_NOTEBOOK = "PRIVATE DURABILITY CANARY: Beta intends to test Alpha after the opening.";

class DurableNarrativeHouse extends TemplateHouseInterviewer {
  summaryCalls = 0;

  override async generateHouseSummary(
    context: HouseNarrativeTurnContext,
  ): Promise<HouseSummaryAttemptResult> {
    this.summaryCalls += 1;
    if (context.narrationContext.boundary.actorCoordinate !== "introduction") {
      return super.generateHouseSummary(context);
    }
    const boundary = structuredClone(context.narrationContext.boundary);
    return {
      status: "emitted",
      boundary,
      beat: {
        version: 2,
        boundary: structuredClone(boundary),
        publicSummary: DURABLE_HOUSE_PUBLIC_COPY,
      },
      privateNarrativeNotebook: DURABLE_HOUSE_NOTEBOOK,
      providerCalls: 1,
      usage: [],
    };
  }
}

class SelfMutatingLobbyAgent extends ObservedAgent {
  liveAllies: string[] = [];

  getBeliefLedger() {
    return {
      ...createOpeningBeliefLedger(),
      entries: this.liveAllies.map((name) => ({
        targetPlayerId: name.toLowerCase(),
        targetPlayerName: name,
        stance: "trusted_ally" as const,
        trust: 2 as const,
        commitment: null,
        threatRead: null,
        updatedRound: 1,
      })),
    };
  }

  getContinuityCapsule() {
    return {
      version: 3 as const,
      beliefLedger: this.getBeliefLedger(),
      sceneTacticalNotes: [],
    };
  }

  restoreContinuityCapsule(capsule: Parameters<NonNullable<import("../game-runner.types").IAgent["restoreContinuityCapsule"]>>[0]): void {
    this.liveAllies = capsule.beliefLedger.entries.map((entry) => entry.targetPlayerName);
  }

  commitCognitionCandidate(
    ...args: Parameters<NonNullable<import("../game-runner.types").IAgent["commitCognitionCandidate"]>>
  ): ReturnType<NonNullable<import("../game-runner.types").IAgent["commitCognitionCandidate"]>> {
    const [candidate] = args;
    const updates = Array.isArray(candidate.beliefUpdates) ? candidate.beliefUpdates : [];
    for (const u of updates) {
      if (
        u
        && typeof u === "object"
        && "stance" in u
        && "player" in u
        && u.stance === "trusted_ally"
        && typeof u.player === "string"
        && !this.liveAllies.includes(u.player)
      ) {
        this.liveAllies.push(u.player);
      }
    }
    const ledger = this.getBeliefLedger();
    return {
      status: "updated",
      previousRevision: 0,
      resultingRevision: 1,
      updatedPosture: null,
      addedTacticalNote: null,
      appliedBeliefUpdates: ledger.entries,
      ledger,
      sceneTacticalNotes: [],
    };
  }

  override async getLobbyMessage(ctx: PhaseContext) {
    const peerName = this.name === "Beta" ? "Alpha" : "Beta";
    this.commitCognitionCandidate(
      {
        posture: null,
        tacticalNote: null,
        beliefUpdates: [
          {
            player: peerName,
            stance: "trusted_ally",
            trust: 2,
            commitment: null,
            threatRead: null,
          },
        ],
      },
      { round: ctx.round, phase: ctx.phase, action: "lobby", roster: ctx.alivePlayers },
    );
    return super.getLobbyMessage(ctx);
  }
}

class ScriptedVoteAgent extends ObservedAgent {
  constructor(
    id: string,
    name: string,
    private readonly voteTarget: string,
    private readonly voteDelayMs = 0,
    private readonly revoteDelayMs = 0,
  ) {
    super(id, name);
  }

  override async getVotes() {
    if (this.voteDelayMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, this.voteDelayMs));
    }
    return { empowerTarget: this.voteTarget, thinking: "scripted vote" };
  }

  override async getEmpowerRevote(
    _ctx: PhaseContext,
    tiedCandidates: string[],
    _originalVote: { empowerTarget: string },
  ) {
    if (this.revoteDelayMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, this.revoteDelayMs));
    }
    return { empowerTarget: tiedCandidates[0]!, thinking: "scripted revote" };
  }
}

class FormatContextProbeAgent extends ObservedAgent {
  readonly mingleContexts: PhaseContext[] = [];
  readonly ballotContexts: PhaseContext[] = [];

  override async takeMingleTurn(
    ctx: PhaseContext,
    roomMates: string[],
    conversationHistory?: Array<{ from: string; text: string }>,
  ) {
    this.mingleContexts.push(structuredClone(ctx));
    return super.takeMingleTurn(ctx, roomMates, conversationHistory);
  }

  override async getSaveOrEliminateBallot(ctx: PhaseContext, aliveIds: string[]) {
    this.ballotContexts.push(structuredClone(ctx));
    return super.getSaveOrEliminateBallot(ctx, aliveIds);
  }
}

class EndgameProbeAgent extends ObservedAgent {
  pleaCalls = 0;
  endgameVoteCalls = 0;
  accusationCalls = 0;
  defenseCalls = 0;
  openingCalls = 0;
  juryQuestionCalls = 0;
  juryAnswerCalls = 0;
  closingCalls = 0;
  juryVoteCalls = 0;
  diaryCalls = 0;
  readonly defenseInputs: Array<{ accusation: string; accuserName: string }> = [];

  override async getPlea(ctx: PhaseContext) {
    this.pleaCalls += 1;
    return super.getPlea(ctx);
  }

  override async getEndgameEliminationVote(ctx: PhaseContext) {
    this.endgameVoteCalls += 1;
    return super.getEndgameEliminationVote(ctx);
  }

  override async getAccusation(ctx: PhaseContext) {
    this.accusationCalls += 1;
    return super.getAccusation(ctx);
  }

  override async getDefense(ctx: PhaseContext, accusation: string, accuserName: string) {
    this.defenseCalls += 1;
    this.defenseInputs.push({ accusation, accuserName });
    return super.getDefense(ctx, accusation, accuserName);
  }

  override async getOpeningStatement(ctx: PhaseContext) {
    this.openingCalls += 1;
    return super.getOpeningStatement(ctx);
  }

  override async getJuryQuestion(ctx: PhaseContext, finalistIds: [string, string]) {
    this.juryQuestionCalls += 1;
    return super.getJuryQuestion(ctx, finalistIds);
  }

  override async getJuryAnswer(ctx: PhaseContext, question: string, jurorName: string) {
    this.juryAnswerCalls += 1;
    return super.getJuryAnswer(ctx, question, jurorName);
  }

  override async getClosingArgument(ctx: PhaseContext) {
    this.closingCalls += 1;
    return super.getClosingArgument(ctx);
  }

  override async getJuryVote(ctx: PhaseContext, finalistIds: [string, string]) {
    this.juryVoteCalls += 1;
    return super.getJuryVote(ctx, finalistIds);
  }

  override async getDiaryEntry(
    ctx: PhaseContext,
    question: string,
    sessionHistory?: Array<{ question: string; answer: string }>,
  ) {
    this.diaryCalls += 1;
    return super.getDiaryEntry(ctx, question, sessionHistory);
  }
}

const ENDGAME_DURABLE_CONFIG = {
  ...TEST_GAME_CONFIG,
  formatManifest: ["save_or_eliminate" as const],
  mingleSessionsPerRound: 1,
  diaryRoomAfterPhases: [],
};

const ENDGAME_NAMES = ["Alpha", "Beta", "Gamma", "Delta", "Echo"] as const;

function endgameAgents(ids: readonly string[]): EndgameProbeAgent[] {
  return ids.map((id, index) => new EndgameProbeAgent(id, ENDGAME_NAMES[index]!));
}

async function expectAborted(run: Promise<unknown>): Promise<void> {
  await expect(run).rejects.toThrow("Game run aborted");
}

async function waitFor(predicate: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
  throw new Error("Timed out waiting for durable test condition");
}

describe("GameRunner durable logical turns", () => {

  it.each([
    ["judgment_opening", "getOpeningStatement"],
    ["judgment_closing", "getClosingArgument"],
    ["judgment_jury_vote", "getJuryVote"],
  ] as const)("availability defers %s without skipped speeches or engine ballots", async (actor, method) => {
    const store = new MemoryDurableTurnStore();
    const ids = Array.from({ length: 5 }, () => createUUID());
    const initial = new GameRunner(endgameAgents(ids), ENDGAME_DURABLE_CONFIG, undefined, { durableTurnStore: store });
    store.onCommit = draft => { if (draft.nextExecution.cursor.kind === "phase_enter" && draft.nextExecution.cursor.actor === actor) initial.abort(); };
    await expectAborted(initial.run());
    const frozen = structuredClone(store.snapshot!);
    const agents = endgameAgents(ids);
    let dispatches = 0;
    for (const agent of agents) agent[method] = async () => {
      dispatches++;
      throw new ProviderDeferredError(new ProviderUnavailableError("both tiers unavailable", "rate_limit"), {
        gameId: frozen.execution.gameId, actor: { id: agent.id, name: agent.name, role: "player" }, action: method,
        semantic: { version: 1, kind: "phase_call", phase: Phase.JURY_VOTE, round: 10, canonicalEventSequence: frozen.execution.heads.eventSequence, callSlot: 1 },
      });
    };
    store.onCommit = undefined;
    await expect(new GameRunner(agents, ENDGAME_DURABLE_CONFIG, undefined, { gameId: frozen.execution.gameId, durableTurnStore: store }).run()).rejects.toBeInstanceOf(ProviderDeferredError);
    expect(dispatches).toBeGreaterThan(0);
    expect(store.snapshot).toEqual(frozen);
    expect(store.snapshot!.canonicalEvents.some(event => event.type === "jury.winner_determined")).toBe(false);
    // Recreating the runner resumes the unfinished stage and can finish honestly.
    const result = await new GameRunner(endgameAgents(ids), ENDGAME_DURABLE_CONFIG, undefined, { gameId: frozen.execution.gameId, durableTurnStore: store }).run();
    expect(result.winner).toBeDefined();
    expect(store.committedActions.filter(action => action === "judgment-jury-vote")).toHaveLength(1);
  });

  it("keeps an exhausted required statement at its exact unfinished slot", async () => {
    const store = new MemoryDurableTurnStore();
    const ids = [createUUID(), createUUID(), createUUID()];
    const initial = ids.map((id, i) => new ObservedAgent(id, `Player ${i}`));
    const game = new GameRunner(initial, TEST_GAME_CONFIG, undefined, { durableTurnStore: store });
    store.onCommit = draft => { if (draft.nextExecution.cursor.kind === "retrospective" && draft.nextExecution.cursor.stage === "statement") game.abort(); };
    await expectAborted(game.run());
    const frozen = structuredClone(store.snapshot!);
    const next = ids.map((id, i) => new ObservedAgent(id, `Player ${i}`));
    const actorId = replayCanonicalEvents(frozen.canonicalEvents).retrospective!.definition.speakerIds[0]!;
    let calls = 0;
    next.find(agent => agent.id === actorId)!.getRetrospectiveStatement = async () => { calls++; throw new Error("required statement unavailable"); };
    store.onCommit = undefined;
    await expect(new GameRunner(next, TEST_GAME_CONFIG, undefined, { gameId: frozen.execution.gameId, durableTurnStore: store }).run()).rejects.toThrow("required statement unavailable");
    expect(calls).toBe(1);
    expect(store.snapshot).toEqual(frozen);
    expect(store.committedActions.filter(action => action === "retrospective-statement")).toHaveLength(0);
    expect(store.committedDrafts.flatMap(draft => draft.publications).some(publication => publication.kind === "completion")).toBeFalse();
  });

  it("commits the outcome, every exact retrospective prefix, and completion across restarts", async () => {
    const store = new MemoryDurableTurnStore();
    const ids = [createUUID(), createUUID(), createUUID(), createUUID(), createUUID()];
    const agents = endgameAgents(ids);
    const first = new GameRunner(agents, TEST_GAME_CONFIG, undefined, { durableTurnStore: store });
    store.onCommit = (draft) => { if (draft.nextExecution.cursor.kind === "retrospective") first.abort(); };
    await expectAborted(first.run());
    const gameId = store.snapshot!.execution.gameId;
    const outcome = replayCanonicalEvents(store.snapshot!.canonicalEvents).retrospectiveOutcomeSource!;
    expect(outcome).not.toBeNull();
    expect(store.snapshot!.execution.status).toBe("ready");
    expect(store.snapshot!.execution.cursor).toEqual({ version: 1, kind: "retrospective", stage: "initialize" });
    expect(store.committedDrafts.flatMap(draft => draft.publications).some(publication => publication.kind === "completion")).toBeFalse();
    expect(agents.flatMap(agent => agent.retrospective.contexts)).toHaveLength(0);
    const ballotLines = store.snapshot!.canonicalEvents.flatMap(event => event.type === "format.ballot_cast"
      ? [`[event ${event.sequence}] format.ballot_cast ${canonicalJson(event.payload)}`] : []);
    expect(ballotLines.length).toBeGreaterThan(0);

    let frozenOrder: string[] = [];
    let initialized = false;
    for (let accepted = 0; accepted <= ids.length; accepted++) {
      const nextAgents = endgameAgents(ids);
      if (initialized) for (const agent of nextAgents) agent.prepareRetrospectiveSetup = async () => { throw new Error("Frozen context must not read capacity again"); };
      const runner = new GameRunner(nextAgents, TEST_GAME_CONFIG, undefined, { gameId, durableTurnStore: store });
      store.onCommit = (draft, snapshot) => {
        const state = replayCanonicalEvents(snapshot.canonicalEvents).retrospective!;
        if (state && state.statements.length === accepted) runner.abort();
      };
      await expectAborted(runner.run());
      const projection = replayCanonicalEvents(store.snapshot!.canonicalEvents);
      const retrospective = projection.retrospective!;
      expect(projection.retrospectiveOutcomeSource).toEqual(outcome);
      expect(retrospective.statements).toHaveLength(accepted);
      expect(retrospective.completedAtEventSequence).toBeNull();
      if (!initialized) frozenOrder = retrospective.definition.speakerIds;
      expect(retrospective.definition.speakerIds).toEqual(frozenOrder);
      const contexts = nextAgents.flatMap(agent => agent.retrospective.contexts);
      expect(contexts).toHaveLength(accepted === 0 ? 0 : 1);
      if (accepted > 0) {
        const context = contexts[0]!;
        expect(context.self.id).toBe(frozenOrder[accepted - 1]!);
        expect(context.priorStatements).toEqual(retrospective.statements.slice(0, -1).map(({ eventSequence, ordinal, actorId, speech }) => ({ eventSequence, ordinal, actorId, speech })));
        expect(context.game.outcome).toEqual(outcome);
        expect(context.game.sections.flatMap(section => section.summary.split("\n"))
          .filter(line => line.includes("] format.ballot_cast "))).toEqual(ballotLines);
        const speech = retrospective.statements.at(-1)!;
        const event = store.snapshot!.canonicalEvents[speech.eventSequence - 1]!;
        const dialogue = store.snapshot!.transcriptEntries.find(entry => entry.entrySequence === event.sourcePointers[0]?.sequence);
        expect(dialogue).toMatchObject({ phase: Phase.RETROSPECTIVE, speakerPlayerId: context.self.id, text: speech.speech });
      }
      expect(store.committedDrafts.flatMap(draft => draft.publications).some(publication => publication.kind === "completion")).toBeFalse();
      initialized = true;
    }
    const finishAgents = endgameAgents(ids);
    store.onCommit = undefined;
    store.throwAfterCommitAction = "retrospective-complete";
    const result = await new GameRunner(finishAgents, TEST_GAME_CONFIG, undefined, { gameId, durableTurnStore: store }).run();
    const final = replayCanonicalEvents(store.snapshot!.canonicalEvents);
    expect(result.winner).toBe(frozenOrder.at(-1));
    expect(final.retrospectiveOutcomeSource).toEqual(outcome);
    expect(final.retrospective!.completedAtEventSequence).not.toBeNull();
    expect(finishAgents.flatMap(agent => agent.retrospective.contexts)).toHaveLength(0);
    expect(store.committedActions.filter(action => action === "retrospective-initialize")).toHaveLength(1);
    expect(store.committedActions.filter(action => action === "retrospective-statement")).toHaveLength(ids.length);
    expect(store.committedActions.filter(action => action === "retrospective-complete")).toHaveLength(1);
    expect(store.committedDrafts.flatMap(draft => draft.publications).filter(publication => publication.kind === "completion")).toHaveLength(1);
  });

  it("resumes committed Mingle movement without replaying the prior beat", async () => {
    const store = new MemoryDurableTurnStore();
    const ids = Array.from({ length: 5 }, () => createUUID());
    const config = { ...TEST_GAME_CONFIG, formatManifest: ["save_or_eliminate" as const], mingleSessionsPerRound: 2 };
    const agents = () => ids.map((id, index) => {
      const agent = new FormatContextProbeAgent(id, `Player ${index}`);
      const takeTurn = agent.takeMingleTurn.bind(agent);
      agent.takeMingleTurn = async (...args) => ({ ...await takeTurn(...args), gotoRoomId: 3 });
      return agent;
    });
    const firstAgents = agents();
    const first = new GameRunner(firstAgents, config, undefined, { durableTurnStore: store });
    store.onCommit = (draft) => {
      if (draft.nextExecution.cursor.kind === "mingle" && draft.nextExecution.cursor.progress.window?.nextBeat === 2) first.abort();
    };
    await expectAborted(first.run());
    const cursor = store.snapshot!.execution.cursor;
    if (cursor.kind !== "mingle" || !cursor.progress.window) throw new Error("Expected committed Mingle window");
    expect(Object.values(cursor.progress.window.roomByPlayerId)).toEqual(ids.map(() => 3));
    expect(firstAgents.flatMap((agent) => agent.mingleContexts).every((context) => context.mingleBeat === 1)).toBeTrue();
    const resumedAgents = agents();
    let prepared = false;
    const resumed = new GameRunner(resumedAgents, config, undefined, {
      gameId: store.snapshot!.execution.gameId, durableTurnStore: store,
      prepareVisualBoundary: async (snapshot) => {
        if (!prepared && snapshot.execution.cursor.kind === "mingle" && snapshot.execution.cursor.progress.window?.nextBeat === 2) {
          expect(resumedAgents.flatMap((agent) => agent.mingleContexts)).toHaveLength(0);
          prepared = true;
        }
      },
    });
    store.onCommit = (draft) => {
      if (draft.nextExecution.cursor.kind === "phase_enter" && draft.nextExecution.cursor.actor === "format_resolve") resumed.abort();
    };
    await expectAborted(resumed.run());
    expect(prepared).toBeTrue();
    const turns = resumedAgents.flatMap((agent) => agent.mingleContexts);
    expect(turns.length).toBeGreaterThanOrEqual(5);
    expect(turns.every((context) => context.mingleBeat === 2 && context.currentRoomId === 3)).toBeTrue();
    expect(turns.some((context) => context.mingleMessages.length > 0)).toBeTrue();
    expect(store.committedActions.filter((action) => action === "mingle-beat-1").length).toBeGreaterThan(1);
    expect(store.committedActions.filter((action) => action === "mingle-beat-2").length).toBeGreaterThan(1);
    const calls = [1, 2].flatMap(beat => store.plannedIntentsForAction(`mingle-beat-${beat}`).flatMap(intent => intent.providerSubcalls));
    expect(calls).toHaveLength(firstAgents.flatMap(agent => agent.mingleContexts).length + turns.length);
    expect(calls.every(call => call.action === "mingle-turn" && call.semanticCoordinate?.kind === "durable_turn")).toBeTrue();
    expect(new Set(calls.map(call => call.logicalCallId)).size).toBe(calls.length);
  });


  it("prepares visual boundaries before dispatch and aborts without starting a turn", async () => {
    const store = new MemoryDurableTurnStore();
    const agents = ["Alpha", "Beta", "Gamma"].map((name) => new ObservedAgent(createUUID(), name));
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const runner = new GameRunner(agents, TEST_GAME_CONFIG, undefined, {
      durableTurnStore: store,
      prepareVisualBoundary: async (snapshot) => {
        expect(snapshot.execution.cursor).toEqual({ version: 1, kind: "phase_enter", actor: "introduction" });
        snapshot.execution.heads.turnSequence = 999;
        entered.resolve();
        await release.promise;
      },
    });
    const running = runner.run();
    await Promise.race([entered.promise, running.then(() => { throw new Error("Run ended before visual preparation"); })]);
    expect(store.plannedActions).toEqual(["bootstrap-roster"]);
    expect(agents[0]!.introductionCalls).toBe(0);
    expect(store.snapshot!.execution.heads.turnSequence).not.toBe(999);
    runner.abort();
    release.resolve();
    await expectAborted(running);
    expect(store.plannedActions).toEqual(["bootstrap-roster"]);
    expect(agents[0]!.introductionCalls).toBe(0);
  });

  it("finishes gameplay and commits visual fallback evidence once with producer visibility", async () => {
    const store = new MemoryDurableTurnStore();
    const agents = ["Alpha", "Beta", "Gamma"].map((name) => new ObservedAgent(createUUID(), name));
    const diagnostic: import("../visual-mode").VisualOperationEvent = {
      id: "diagnostic-1", occurredAt: "2026-09-21T00:00:00.000Z", boundarySequence: 1,
      sceneId: null, operationId: null, kind: "presentation", outcome: "portraits", message: "Provider unavailable; continue with portraits",
    };
    const runner = new GameRunner(agents, TEST_GAME_CONFIG, undefined, {
      durableTurnStore: store,
      prepareVisualBoundary: async (snapshot) => snapshot.canonicalEvents.some((event) => event.type === "visual.operation_recorded" && event.payload.id === diagnostic.id) ? [] : [diagnostic],
    });
    await runner.run();
    expect(store.snapshot?.execution.cursor.kind).toBe("terminal");
    const events = store.snapshot!.canonicalEvents.filter((event) => event.type === "visual.operation_recorded");
    expect(events).toHaveLength(1);
    expect(events[0]?.visibility).toBe("producer");
    expect(agents.every((agent) => agent.introductionCalls === 1)).toBe(true);
    expect(store.snapshot!.transcriptEntries.some((entry) => entry.text === diagnostic.message)).toBe(false);
  });

  it("does not plan gameplay when visual boundary preparation fails", async () => {
    const store = new MemoryDurableTurnStore();
    const agents = ["Alpha", "Beta", "Gamma"].map((name) => new ObservedAgent(createUUID(), name));
    const runner = new GameRunner(agents, TEST_GAME_CONFIG, undefined, {
      durableTurnStore: store,
      prepareVisualBoundary: async () => { throw new Error("Scene requires recovery"); },
    });
    await expect(runner.run()).rejects.toThrow("Scene requires recovery");
    expect(store.plannedActions).toEqual(["bootstrap-roster"]);
    expect(agents[0]!.introductionCalls).toBe(0);
  });

  it("commits Two Names as restart-safe staged turns with an atomic Override replacement", async () => {
    const store = new MemoryDurableTurnStore();
    const agents = ["A", "B", "C", "D", "E"].map(
      (name) => new MockAgent(createUUID(), name),
    );
    const [empowered, firstNamed, _secondNamed, replacement] = agents;
    if (!empowered || !firstNamed || !replacement) throw new Error("expected agents");
    for (const agent of agents) {
      agent.getTwoNamesOverride = async () => ({
        action: "use",
        removedNomineeId: firstNamed.id,
        decisionSource: "llm",
        fallbackReason: null,
      });
    }
    empowered.getTwoNamesReplacement = async () => ({
      targetId: replacement.id,
      decisionSource: "llm",
      fallbackReason: null,
    });
    const runner = new GameRunner(
      agents,
      {
        ...TEST_GAME_CONFIG,
        maxRounds: 1,
        minPlayers: 5,
        mingleSessionsPerRound: 1,
        formatManifest: ["two_names"],
      },
      undefined,
      {
        durableTurnStore: store,
        maxRoundsMode: "exact",
      },
    );

    await runner.run();

    expect(store.committedActions).toEqual(expect.arrayContaining([
      "two-names-setup",
      "two-names-initial-mingle",
      "two-names-override-transition",
      "two-names-final-mingle",
      "two-names-plea-1",
      "two-names-plea-2",
      "two-names-ballots",
    ]));
    const transitionIndex = store.committedActions.indexOf("two-names-override-transition");
    const transition = store.committedDrafts[transitionIndex];
    const setup = store.snapshot?.canonicalEvents.find(
      (event) => event.type === "format.two_names_setup",
    );
    if (!setup || setup.type !== "format.two_names_setup") throw new Error("expected Two Names setup");
    const transitionIntent = store.plannedIntentForAction("two-names-override-transition");
    expect(transitionIntent?.providerSubcalls.map((subcall) => ({
      slot: subcall.slot,
      actorId: subcall.actorId,
      action: subcall.action,
    }))).toEqual([
      { slot: 1, actorId: setup.payload.overrideHolderId, action: "format-two-names-override" },
      { slot: 2, actorId: empowered.id, action: "format-two-names-replacement" },
    ]);
    expect(transitionIntent?.providerSubcalls).toEqual(expect.arrayContaining([
      expect.objectContaining({
        slot: 1,
        semanticCoordinate: {
          version: 1,
          kind: "durable_turn",
          turnId: transitionIntent?.turnId,
          subcallSlot: 1,
        },
        logicalCallId: durableProviderLogicalCallId({
          gameId: transitionIntent?.gameId ?? "",
          turnId: transitionIntent?.turnId ?? "",
          subcallSlot: 1,
        }),
      }),
      expect.objectContaining({
        slot: 2,
        semanticCoordinate: {
          version: 1,
          kind: "durable_turn",
          turnId: transitionIntent?.turnId,
          subcallSlot: 2,
        },
        logicalCallId: durableProviderLogicalCallId({
          gameId: transitionIntent?.gameId ?? "",
          turnId: transitionIntent?.turnId ?? "",
          subcallSlot: 2,
        }),
      }),
    ]));
    const initialMingleIntent = store.plannedIntentForAction("two-names-initial-mingle");
    const finalMingleIntent = store.plannedIntentForAction("two-names-final-mingle");
    for (const intent of [initialMingleIntent, finalMingleIntent]) {
      expect(intent?.providerSubcalls).toEqual([expect.objectContaining({ actorId: null, action: "house-mingle-assignment" })]);
    }
    for (const action of ["mingle-complete-two_names_override", "mingle-complete-two_names_plea"]) {
      expect(store.plannedIntentForAction(action)?.providerSubcalls).toEqual([
        expect.objectContaining({ actorId: null, action: "house-alliance-proposer-selection" }),
        expect.objectContaining({ actorId: null, action: "house-alliance-huddle-schedule" }),
      ]);
    }
    expect(initialMingleIntent?.providerSubcalls[0]?.semanticCoordinate).not.toEqual(
      finalMingleIntent?.providerSubcalls[0]?.semanticCoordinate,
    );
    expect(transition?.canonicalEvents.map((event) => event.type)).toEqual([
      "format.two_names_override_used",
      "format.two_names_replacement_named",
    ]);
    expect(store.snapshot?.canonicalEvents.filter(
      (event) => event.type === "format.resolved" && event.payload.formatId === "two_names",
    )).toHaveLength(1);
  });

  it.each(["two-names-initial-mingle", "two-names-final-mingle", "mingle-complete-two_names_override", "mingle-complete-two_names_plea"])(
    "reconstructs %s after decisions finish but before canonical commit",
    async (action) => {
      const store = new MemoryDurableTurnStore();
      const ids = Array.from({ length: 5 }, () => createUUID());
      const names = ["Alpha", "Beta", "Gamma", "Delta", "Echo"];
      const config = { ...TEST_GAME_CONFIG, maxRounds: 1, minPlayers: 5,
        mingleSessionsPerRound: 1, formatManifest: ["two_names" as const] };
      const agents = () => ids.map((id, index) => {
        const agent = new MockAgent(id, names[index]!);
        agent.getTwoNamesOverride = async (_ctx, pair) => ({
          action: "use", removedNomineeId: pair[0], decisionSource: "llm", fallbackReason: null,
        });
        agent.getAllianceAction = async (_ctx, opportunity) => opportunity.kind === "response"
          ? { action: "accept", lineageId: opportunity.lineageId, versionId: opportunity.versionId }
          : { action: "propose", name: `${agent.name} pair`,
              memberNames: [agent.name, names[(index + 1) % names.length]!], purpose: "Hold the line." };
        return agent;
      });
      let failedDraft: GameTurnCommitDraftV1 | null = null;
      let failedIntent: GameTurnIntentV1 | null = null;
      store.beforeCommit = async (draft) => {
        const intent = store.plannedIntentForAction(action);
        if (intent?.turnId !== draft.turnId) return;
        failedDraft = structuredClone(draft);
        failedIntent = structuredClone(intent);
        throw new Error("crash after Mingle decisions before commit");
      };
      const failedRunner = new GameRunner(agents(), config, undefined, {
        durableTurnStore: store, maxRoundsMode: "exact",
      });
      await expect(failedRunner.run()).rejects.toThrow("crash after Mingle decisions before commit");
      expect(failedDraft).not.toBeNull();
      expect(store.committedActions).not.toContain(action);
      store.beforeCommit = undefined;
      const resumedRunner = new GameRunner(agents(), config, undefined, {
        gameId: store.snapshot!.execution.gameId, durableTurnStore: store, maxRoundsMode: "exact",
      });
      await resumedRunner.run();
      const committed = store.committedDrafts[store.committedActions.indexOf(action)]!;
      const stableEvents = (draft: GameTurnCommitDraftV1) => JSON.parse(JSON.stringify(
        draft.canonicalEvents,
        (key, value: unknown) => ["timestamp", "createdAt", "completedAt", "updatedAt", "resolvedAt", "startedAt"].includes(key) ? undefined : value,
      ));
      expect(stableEvents(committed)).toEqual(stableEvents(failedDraft!));
      expect(store.plannedIntentForAction(action)).toEqual(failedIntent!);
      expect(store.committedActions.filter((entry) => entry === action)).toHaveLength(1);
      expect(committed.canonicalEvents.some((event) => event.type === (action.startsWith("mingle-complete") ? "alliance.huddle_scheduled" : "mingle.rooms_allocated")))
        .toBeTrue();
    },
  );

  it("uses the durable turn seed for replay-stable endgame random tiebreaks", () => {
    const ids = Array.from({ length: 4 }, () => createUUID());
    const base = new GameState(ids.map((id, index) => ({ id, name: ENDGAME_NAMES[index]! })));
    base.eliminatePlayer(ids[2]!);
    base.eliminatePlayer(ids[3]!);
    base.recordJuryVote(ids[2]!, ids[0]!);
    base.recordJuryVote(ids[3]!, ids[1]!);
    const events = base.getCanonicalEvents();
    const first = GameState.fromCanonicalEvents(events);
    const second = GameState.fromCanonicalEvents(events);
    const seed = hashCanonicalJson({ turnId: "judgment-jury-vote", sequence: 42 });

    const firstResult = first.tallyJuryVotes(seededRandom(seed));
    const secondResult = second.tallyJuryVotes(seededRandom(seed));

    expect(firstResult.method).toBe("random_tiebreaker");
    expect(secondResult).toEqual(firstResult);
    expect(first.getCanonicalEvents().at(-1)?.payload).toEqual(second.getCanonicalEvents().at(-1)?.payload);
  });

  it("freezes gender in the durable roster and restores it before initializing contestants", async () => {
    const store = new MemoryDurableTurnStore();
    const gameId = createUUID();
    const ids = [createUUID(), createUUID(), createUUID()];
    const genders = ["female", "male", "non-binary"] as const;
    const observed: Array<Array<Pick<import("../types").Player, "id" | "name" | "gender">>> = [];
    const agents = ids.map((id, i) => Object.assign(new ObservedAgent(id, `Player ${i}`), {
      gender: genders[i],
      onGameStart: (_gameId: string, roster: Array<Pick<import("../types").Player, "id" | "name" | "gender">>) => { observed.push(structuredClone(roster)); },
    }));
    await new GameRunner(agents, TEST_GAME_CONFIG, undefined, { gameId, durableTurnStore: store }).prepareDurableExecution();
    expect(observed).toHaveLength(3);
    expect(observed[0]?.map(player => player.gender)).toEqual([...genders]);
    observed.length = 0;
    const recovered = agents.map(agent => Object.assign(agent, { gender: "male" as const }));
    await new GameRunner(recovered, TEST_GAME_CONFIG, undefined, { gameId, durableTurnStore: store }).prepareDurableExecution();
    expect(observed).toHaveLength(3);
    for (const roster of observed) expect(roster.map(player => player.gender)).toEqual([...genders]);
    expect(store.committedActions).toEqual(["bootstrap-roster"]);
  });

  it("prepares durable authority and roster bootstrap exactly once before run", async () => {
    const store = new MemoryDurableTurnStore();
    const agents = [
      new ObservedAgent(createUUID(), "Alpha"),
      new ObservedAgent(createUUID(), "Beta"),
      new ObservedAgent(createUUID(), "Gamma"),
    ];
    const runner = new GameRunner(agents, TEST_GAME_CONFIG, undefined, {
      durableTurnStore: store,
    });

    await Promise.all([
      runner.prepareDurableExecution(),
      runner.prepareDurableExecution(),
    ]);

    expect(store.initializeCalls).toBe(1);
    expect(store.committedActions).toEqual(["bootstrap-roster"]);
    expect(store.snapshot!.execution.cursor).toEqual({
      version: 1,
      kind: "phase_enter",
      actor: "introduction",
    });

    store.onCommit = (draft) => {
      if (draft.nextExecution.cursor.kind === "phase_enter"
          && draft.nextExecution.cursor.actor === "lobby") {
        runner.abort();
      }
    };
    await expectAborted(runner.run());
    expect(store.initializeCalls).toBe(1);
    expect(store.committedActions.filter((action) => action === "bootstrap-roster")).toHaveLength(1);
  });

  it("plans before parallel dispatch and commits introductions in stable roster order", async () => {
    const store = new MemoryDurableTurnStore();
    const agents = [
      new ObservedAgent(createUUID(), "Alpha", 20),
      new ObservedAgent(createUUID(), "Beta", 10),
      new ObservedAgent(createUUID(), "Gamma", 1),
    ];
    const runner = new GameRunner(agents, TEST_GAME_CONFIG, undefined, {
      durableTurnStore: store,
    });
    store.onCommit = (draft) => {
      if (draft.nextExecution.cursor.kind === "phase_enter"
          && draft.nextExecution.cursor.actor === "lobby") {
        runner.abort();
      }
    };

    await expectAborted(runner.run());

    expect(store.plannedActions).toEqual(["bootstrap-roster", "introduction", "house-diary-highlights"]);
    expect(agents.every((agent) => agent.introductionCalls === 1)).toBe(true);
    expect(
      runner.transcriptLog
        .filter((entry) => entry.scope === "public")
        .map((entry) => entry.from),
    ).toEqual(["Alpha", "Beta", "Gamma"]);
    const introductionDraft = store.committedDrafts.find((draft) =>
      draft.nextExecution.cursor.kind === "diary_highlights"
      && draft.nextExecution.cursor.nextActor === "lobby"
    );
    expect(introductionDraft).toBeDefined();
    const publicationTimes = introductionDraft!.publications.map((publication) => publication.availableAt);
    expect(publicationTimes.every((availableAt) => availableAt !== null)).toBe(true);
    expect(publicationTimes).toEqual([...publicationTimes].sort());
    expect(new Set(publicationTimes).size).toBe(publicationTimes.length);
    expect(introductionDraft!.nextExecution.nextPublicationAvailableAt).toBe(publicationTimes.at(-1) ?? null);
    expect(introductionDraft!.nextExecution.lastPresentationPhase).toBe(Phase.INTRODUCTION);
    const publishedTranscriptScopes = introductionDraft!.publications.flatMap((publication) =>
      publication.kind === "transcript_entry"
        ? [introductionDraft!.transcriptEntries[publication.transcriptIndex]!.scope]
        : [],
    );
    expect(publishedTranscriptScopes).toContain("system");
    expect(publishedTranscriptScopes).toContain("public");
  });

  it("commits House-authored public copy and its private notebook atomically before release", async () => {
    const store = new MemoryDurableTurnStore();
    store.throwAfterCommitAction = "introduction";
    const house = new DurableNarrativeHouse();
    const agents = ["Alpha", "Beta", "Gamma"].map(
      (name) => new ObservedAgent(createUUID(), name),
    );
    const runner = new GameRunner(agents, TEST_GAME_CONFIG, house, {
      durableTurnStore: store,
    });
    let durableAtRelease = false;
    const streamed: unknown[] = [];
    runner.setStreamListener((event) => {
      streamed.push(structuredClone(event));
      if (
        event.type === "agent_turn"
        && event.action === "house-mc-summary"
        && event.text === DURABLE_HOUSE_PUBLIC_COPY
      ) {
        const continuity = store.snapshot?.execution.houseNarrativeContinuity;
        durableAtRelease = continuity?.privateNarrativeNotebook === DURABLE_HOUSE_NOTEBOOK
          && continuity.recentBeats.some(
            (beat) => beat.publicSummary === DURABLE_HOUSE_PUBLIC_COPY,
          );
      }
    });
    store.onCommit = (draft) => {
      if (
        draft.nextExecution.cursor.kind === "phase_enter"
        && draft.nextExecution.cursor.actor === "lobby"
      ) {
        runner.abort();
      }
    };

    await expectAborted(runner.run());

    expect(house.summaryCalls).toBe(1);
    expect(durableAtRelease).toBe(true);
    expect(store.snapshot!.transcriptEntries.some(
      (entry) => entry.dialogueKind === "house_summary"
        && entry.text === DURABLE_HOUSE_PUBLIC_COPY,
    )).toBe(true);
    expect(store.snapshot!.execution.houseNarrativeContinuity?.privateNarrativeNotebook)
      .toBe(DURABLE_HOUSE_NOTEBOOK);
    expect(JSON.stringify(streamed)).not.toContain(DURABLE_HOUSE_NOTEBOOK);
  });

  it("does not dispatch the next Lobby consumer until the prior speaker commit returns", async () => {
    const store = new MemoryDurableTurnStore();
    const agents = [
      new ObservedAgent(createUUID(), "Alpha"),
      new ObservedAgent(createUUID(), "Beta"),
      new ObservedAgent(createUUID(), "Gamma"),
    ];
    let releaseCommit: (() => void) | undefined;
    const commitGate = new Promise<void>((resolve) => { releaseCommit = resolve; });
    let heldFirstLobbyCommit = false;
    store.beforeCommit = async (_draft) => {
      const action = store.plannedActions.at(-1);
      if (action === "lobby-speech" && !heldFirstLobbyCommit) {
        heldFirstLobbyCommit = true;
        await commitGate;
      }
    };
    const runner = new GameRunner(agents, TEST_GAME_CONFIG, undefined, {
      durableTurnStore: store,
    });
    store.onCommit = (draft) => {
      if (draft.nextExecution.cursor.kind === "lobby_conversation"
          && draft.nextExecution.cursor.conversation.offers === 1) {
        runner.abort();
      }
    };

    const run = runner.run();
    await waitFor(() => heldFirstLobbyCommit && agents.reduce((n,a)=>n+a.lobbyCalls,0) === 1);
    expect(agents.filter(a=>a.lobbyCalls===0)).toHaveLength(2);
    releaseCommit?.();
    await expectAborted(run);
  });

  it("stages provider-method continuity writes without mutating the live agent before commit", async () => {
    const store = new MemoryDurableTurnStore();
    const agents = [
      new SelfMutatingLobbyAgent(createUUID(), "Alpha"),
      new SelfMutatingLobbyAgent(createUUID(), "Beta"),
      new SelfMutatingLobbyAgent(createUUID(), "Gamma"),
    ];
    let releaseCommit: (() => void) | undefined;
    const commitGate = new Promise<void>((resolve) => { releaseCommit = resolve; });
    let held = false;
    store.beforeCommit = async () => {
      if (store.plannedActions.at(-1) === "lobby-speech" && !held) {
        held = true;
        await commitGate;
      }
    };
    const runner = new GameRunner(agents, TEST_GAME_CONFIG, undefined, {
      durableTurnStore: store,
    });
    store.onCommit = (draft) => {
      if (draft.nextExecution.cursor.kind === "lobby_conversation"
          && draft.nextExecution.cursor.conversation.offers === 1) {
        runner.abort();
      }
    };

    const run = runner.run();
    await waitFor(() => held && agents.reduce((n,a)=>n+a.lobbyCalls,0) === 1);
    expect(agents.every(a=>a.liveAllies.length===0)).toBeTrue();
    releaseCommit?.();
    await expectAborted(run);
    expect(agents.some(a=>a.liveAllies.length > 0)).toBeTrue();
  });

  it("commits initial votes and re-votes in stable roster order", async () => {
    const store = new MemoryDurableTurnStore();
    const ids = [createUUID(), createUUID(), createUUID(), createUUID()];
    const agents = [
      new ScriptedVoteAgent(ids[0]!, "Alpha", ids[1]!, 20),
      new ScriptedVoteAgent(ids[1]!, "Beta", ids[0]!, 15),
      new ScriptedVoteAgent(ids[2]!, "Gamma", ids[0]!, 10, 20),
      new ScriptedVoteAgent(ids[3]!, "Delta", ids[1]!, 1, 1),
    ];
    const contexts: HouseNarrativeTurnContext[] = [];
    class RunoffHouse extends TemplateHouseInterviewer {
      override async generateHouseSummary(context: HouseNarrativeTurnContext): Promise<HouseSummaryAttemptResult> {
        contexts.push(structuredClone(context));
        if (context.narrationContext.boundary.actorCoordinate !== "empower_runoff") return super.generateHouseSummary(context);
        return {status:"emitted",providerCalls:1,usage:[],boundary:context.narrationContext.boundary,
          beat:{version:2,boundary:context.narrationContext.boundary,publicSummary:"Alpha and Beta are tied. The others will decide."},privateNarrativeNotebook:null};
      }
    }
    const runner = new GameRunner(agents, TEST_GAME_CONFIG, new RunoffHouse(), {
      durableTurnStore: store,
    });
    store.onCommit = (draft) => {
      if (draft.nextExecution.cursor.kind === "phase_enter"
          && draft.nextExecution.cursor.actor === "format_menu") {
        runner.abort();
      }
    };

    await expectAborted(runner.run());
    const runoff = contexts.find(context => context.narrationContext.boundary.actorCoordinate === "empower_runoff");
    expect(runoff?.narrationContext.resultFocus).toMatchObject({data:{empowered:null,tied:["Alpha","Beta"]}});
    const summary = store.snapshot!.transcriptEntries.find(entry => entry.text === "Alpha and Beta are tied. The others will decide.");
    expect(summary?.dialogueContext?.houseResult?.eventSequence).toBe(runoff?.narrationContext.resultFocus?.sequence);
    const tallyCommit = store.committedDrafts.find(draft => draft.transcriptEntries.some(entry => entry.text === summary?.text));
    expect(tallyCommit).toBeDefined();


    expect(
      store.snapshot!.canonicalEvents
        .filter((event) => event.type === "vote.cast")
        .map((event) => event.type === "vote.cast" ? event.payload.voterId : ""),
    ).toEqual(ids);
    expect(
      store.snapshot!.canonicalEvents
        .filter((event) => event.type === "vote.empower_revote_cast")
        .map((event) => event.type === "vote.empower_revote_cast" ? event.payload.voterId : ""),
    ).toEqual([ids[2]!, ids[3]!]);
  });

  it("commits the format menu and empowered pick before entering durable Mingle", async () => {
    const store = new MemoryDurableTurnStore();
    const agents = [
      new ObservedAgent(createUUID(), "Alpha"),
      new ObservedAgent(createUUID(), "Beta"),
      new ObservedAgent(createUUID(), "Gamma"),
    ];
    const runner = new GameRunner(agents, TEST_GAME_CONFIG, undefined, {
      durableTurnStore: store,
    });
    store.onCommit = (draft) => {
      if (draft.nextExecution.cursor.kind === "phase_enter"
          && draft.nextExecution.cursor.actor === "format_mingle") {
        runner.abort();
      }
    };

    await expectAborted(runner.run());

    expect(store.committedActions).toContain("format-menu");
    expect(store.committedActions).toContain("format-pick");
    expect(
      store.snapshot!.canonicalEvents.some((event) => event.type === "format.selected"),
    ).toBe(true);
    expect(store.snapshot!.execution.cursor).toEqual({
      version: 1,
      kind: "phase_enter",
      actor: "format_mingle",
    });
  });

  it("resumes from committed Format Mingle authority and commits resolution at the Reckoning cursor", async () => {
    const store = new MemoryDurableTurnStore();
    const ids = Array.from({ length: 5 }, () => createUUID());
    const firstAgents = ids.map((id, index) =>
      new ObservedAgent(id, ["Alpha", "Beta", "Gamma", "Delta", "Echo"][index]!),
    );
    const config = {
      ...TEST_GAME_CONFIG,
      formatManifest: ["save_or_eliminate" as const],
      mingleSessionsPerRound: 1,
    };
    const firstRunner = new GameRunner(firstAgents, config, undefined, {
      gameId: createUUID(),
      durableTurnStore: store,
    });
    store.onCommit = (draft) => {
      if (draft.nextExecution.cursor.kind === "phase_enter"
          && draft.nextExecution.cursor.actor === "format_mingle") {
        firstRunner.abort();
      }
    };
    await expectAborted(firstRunner.run());

    const resumedAgents = ids.map((id, index) =>
      new FormatContextProbeAgent(id, ["Alpha", "Beta", "Gamma", "Delta", "Echo"][index]!),
    );
    const resumedRunner = new GameRunner(resumedAgents, config, undefined, {
      gameId: store.snapshot!.execution.gameId,
      durableTurnStore: store,
    });
    store.onCommit = (draft) => {
      if (draft.nextExecution.cursor.kind === "phase_enter"
          && draft.nextExecution.cursor.actor === "reckoning_lobby") {
        resumedRunner.abort();
      }
    };
    await expectAborted(resumedRunner.run());

    expect(resumedAgents.every((agent) => agent.introductionCalls === 0)).toBe(true);
    expect(resumedAgents.every((agent) => agent.lobbyCalls === 0)).toBe(true);
    const mingleContexts = resumedAgents.flatMap((agent) => agent.mingleContexts);
    expect(mingleContexts.length).toBeGreaterThan(0);
    expect(mingleContexts.every((ctx) => ctx.revealedVoteLedger?.length === ids.length)).toBe(true);
    expect(mingleContexts.every((ctx) => ctx.formatPressure?.selectedFormat === "save_or_eliminate")).toBe(true);
    const ballotContexts = resumedAgents.flatMap((agent) => agent.ballotContexts);
    expect(ballotContexts).toHaveLength(ids.length);
    expect(ballotContexts.every((ctx) => ctx.revealedVoteLedger?.length === ids.length)).toBe(true);
    expect(ballotContexts.every((ctx) => ctx.formatPressure?.selectedFormat === "save_or_eliminate")).toBe(true);
    expect(store.committedActions.filter((action) => action === "format-mingle")).toHaveLength(1);
    expect(store.committedActions.filter((action) => action === "format-resolve")).toHaveLength(1);
    expect(store.snapshot!.canonicalEvents.filter((event) => event.type === "mingle.rooms_allocated")).toHaveLength(2);
    expect(store.snapshot!.canonicalEvents.filter((event) => event.type === "format.resolved")).toHaveLength(1);
    expect(store.snapshot!.canonicalEvents.filter((event) => event.type === "player.eliminated")).toHaveLength(1);
    expect(store.snapshot!.execution.cursor).toEqual({
      version: 1,
      kind: "phase_enter",
      actor: "reckoning_lobby",
    });
  });

  it("reproduces the exact Safety Bounce resolution draft after a pre-commit restart", async () => {
    const store = new MemoryDurableTurnStore();
    const ids = Array.from({ length: 5 }, () => createUUID());
    const names = ["Alpha", "Beta", "Gamma", "Delta", "Echo"];
    const config = {
      ...TEST_GAME_CONFIG,
      formatManifest: ["safety_bounce" as const],
      mingleSessionsPerRound: 1,
    };
    const setupRunner = new GameRunner(
      ids.map((id, index) => new ObservedAgent(id, names[index]!)),
      config,
      undefined,
      { gameId: createUUID(), durableTurnStore: store },
    );
    store.onCommit = (draft) => {
      if (draft.nextExecution.cursor.kind === "phase_enter"
          && draft.nextExecution.cursor.actor === "format_resolve") {
        setupRunner.abort();
      }
    };
    await expectAborted(setupRunner.run());

    let failedDraft: GameTurnCommitDraftV1 | null = null;
    store.onCommit = undefined;
    store.beforeCommit = async (draft) => {
      if (draft.canonicalEvents.some((event) => event.type === "format.safety_bounce_started")) {
        failedDraft = structuredClone(draft);
        throw new Error("simulated crash before durable format resolution commit");
      }
    };
    const failedRunner = new GameRunner(
      ids.map((id, index) => new ObservedAgent(id, names[index]!)),
      config,
      undefined,
      { gameId: store.snapshot!.execution.gameId, durableTurnStore: store },
    );
    await expect(failedRunner.run()).rejects.toThrow("simulated crash before durable format resolution commit");
    expect(store.snapshot!.execution.cursor).toEqual({
      version: 1,
      kind: "phase_enter",
      actor: "format_resolve",
    });

    let committedDraft: GameTurnCommitDraftV1 | null = null;
    store.beforeCommit = undefined;
    const resumedRunner = new GameRunner(
      ids.map((id, index) => new ObservedAgent(id, names[index]!)),
      config,
      undefined,
      { gameId: store.snapshot!.execution.gameId, durableTurnStore: store },
    );
    store.onCommit = (draft) => {
      if (draft.canonicalEvents.some((event) => event.type === "format.safety_bounce_started")) {
        committedDraft = structuredClone(draft);
        resumedRunner.abort();
      }
    };
    await expectAborted(resumedRunner.run());

    expect(failedDraft).not.toBeNull();
    expect(committedDraft).not.toBeNull();
    expect(hashCanonicalJson(committedDraft)).toBe(hashCanonicalJson(failedDraft));
    const failedStarter = failedDraft!.canonicalEvents.find(
      (event) => event.type === "format.safety_bounce_started",
    );
    const committedStarter = committedDraft!.canonicalEvents.find(
      (event) => event.type === "format.safety_bounce_started",
    );
    expect(committedStarter?.payload).toEqual(failedStarter?.payload);
  });

  it("commits a terminal execution head and returns when Format Resolve reaches actor end", async () => {
    const store = new MemoryDurableTurnStore();
    const agents = ["Alpha", "Beta", "Gamma", "Delta", "Echo"].map(
      (name) => new ObservedAgent(createUUID(), name),
    );
    const runner = new GameRunner(
      agents,
      {
        ...TEST_GAME_CONFIG,
        maxRounds: 1,
        formatManifest: ["save_or_eliminate"],
        mingleSessionsPerRound: 1,
      },
      undefined,
      {
        durableTurnStore: store,
        maxRoundsMode: "exact",
      },
    );

    const result = await runner.run();

    expect(result.rounds).toBe(1);
    expect(store.snapshot!.execution.status).toBe("terminal");
    expect(store.snapshot!.execution.cursor).toEqual({
      version: 1,
      kind: "terminal",
      stage: "commit_game",
    });
    expect(store.snapshot!.execution.xstateSnapshot.value).toBe("end");
    expect(store.committedActions.at(-1)).toBe("format-resolve");
    const terminalDraft = store.committedDrafts.at(-1)!;
    expect(terminalDraft.publications.filter((publication) => publication.kind === "completion")).toEqual([{
      version: 1,
      kind: "completion",
      eventIndex: null,
      availableAt: null,
    }]);
    expect(terminalDraft.nextExecution.nextPublicationAvailableAt).toBeNull();
  });

  it("resumes at Reckoning vote without repeating committed lobby or plea effects", async () => {
    const store = new MemoryDurableTurnStore();
    const ids = Array.from({ length: 5 }, () => createUUID());
    const firstAgents = endgameAgents(ids);
    const firstRunner = new GameRunner(firstAgents, ENDGAME_DURABLE_CONFIG, undefined, {
      gameId: createUUID(),
      durableTurnStore: store,
    });
    store.onCommit = (draft) => {
      if (draft.nextExecution.cursor.kind === "phase_enter"
          && draft.nextExecution.cursor.actor === "reckoning_vote") {
        firstRunner.abort();
      }
    };
    await expectAborted(firstRunner.run());
    expect(firstAgents.map((agent) => agent.pleaCalls)).toEqual([1, 1, 1, 1, 0]);

    const resumedAgents = endgameAgents(ids);
    const resumedRunner = new GameRunner(resumedAgents, ENDGAME_DURABLE_CONFIG, undefined, {
      gameId: store.snapshot!.execution.gameId,
      durableTurnStore: store,
    });
    store.onCommit = (draft) => {
      if (draft.nextExecution.cursor.kind === "phase_enter"
          && draft.nextExecution.cursor.actor === "tribunal_lobby") {
        resumedRunner.abort();
      }
    };
    await expectAborted(resumedRunner.run());

    expect(resumedAgents.every((agent) => agent.pleaCalls === 0)).toBe(true);
    expect(resumedAgents.reduce((sum, agent) => sum + agent.endgameVoteCalls, 0)).toBe(4);
    expect(store.committedActions.filter((action) => action === "reckoning-lobby")).toHaveLength(1);
    expect(store.committedActions.filter((action) => action === "reckoning-plea")).toHaveLength(1);
    expect(store.committedActions.filter((action) => action === "reckoning-vote")).toHaveLength(1);
    expect(store.snapshot!.canonicalEvents.filter((event) =>
      event.type === "endgame.elimination_resolved" && event.payload.stage === "reckoning"
    )).toHaveLength(1);
  });

  it("rebuilds Tribunal defenses from typed canonical accusations after reload", async () => {
    const store = new MemoryDurableTurnStore();
    const ids = Array.from({ length: 5 }, () => createUUID());
    const setupRunner = new GameRunner(endgameAgents(ids), ENDGAME_DURABLE_CONFIG, undefined, {
      gameId: createUUID(),
      durableTurnStore: store,
    });
    store.onCommit = (draft) => {
      if (draft.nextExecution.cursor.kind === "phase_enter"
          && draft.nextExecution.cursor.actor === "tribunal_defense") {
        setupRunner.abort();
      }
    };
    await expectAborted(setupRunner.run());

    const canonicalAccusations = store.snapshot!.canonicalEvents.filter(
      (event) => event.type === "endgame.speech_recorded"
        && event.payload.speechKind === "accusation",
    );
    expect(canonicalAccusations.length).toBeGreaterThan(0);
    for (const entry of store.snapshot!.transcriptEntries) {
      if (entry.phase === Phase.ACCUSATION && entry.scope === "public") {
        entry.text = "TRANSCRIPT PROSE CANARY — never use as accusation authority";
      }
    }

    const resumedAgents = endgameAgents(ids);
    const resumedRunner = new GameRunner(resumedAgents, ENDGAME_DURABLE_CONFIG, undefined, {
      gameId: store.snapshot!.execution.gameId,
      durableTurnStore: store,
    });
    store.onCommit = (draft) => {
      if (draft.nextExecution.cursor.kind === "phase_enter"
          && draft.nextExecution.cursor.actor === "tribunal_vote") {
        resumedRunner.abort();
      }
    };
    await expectAborted(resumedRunner.run());

    const canonicalByTarget = new Map<string, string>();
    for (const event of canonicalAccusations) {
      if (event.type === "endgame.speech_recorded" && event.payload.targetId) {
        canonicalByTarget.set(event.payload.targetId, event.payload.text);
      }
    }
    const capturedByTarget = new Map(
      resumedAgents.flatMap((agent) => agent.defenseInputs.map((input) => [agent.id, input.accusation] as const)),
    );
    expect(capturedByTarget).toEqual(canonicalByTarget);
    expect([...capturedByTarget.values()]).not.toContain("TRANSCRIPT PROSE CANARY — never use as accusation authority");
    expect(resumedAgents.every((agent) => agent.accusationCalls === 0)).toBe(true);
    expect(store.committedActions.filter((action) => action === "tribunal-accusation")).toHaveLength(1);
    expect(store.committedActions.filter((action) => action === "tribunal-defense")).toHaveLength(1);
  });

  it("resumes Judgment Q&A and jury vote without repeating committed finale turns", async () => {
    const store = new MemoryDurableTurnStore();
    const ids = Array.from({ length: 5 }, () => createUUID());
    const config = {
      ...ENDGAME_DURABLE_CONFIG,
      diaryRoomAfterPhases: [Phase.OPENING_STATEMENTS],
    };
    const setupAgents = endgameAgents(ids);
    const setupRunner = new GameRunner(setupAgents, config, undefined, {
      gameId: createUUID(),
      durableTurnStore: store,
    });
    store.onCommit = (draft) => {
      if (draft.nextExecution.cursor.kind === "phase_enter"
          && draft.nextExecution.cursor.actor === "judgment_jury_questions") {
        setupRunner.abort();
      }
    };
    await expectAborted(setupRunner.run());
    expect(setupAgents.reduce((sum, agent) => sum + agent.openingCalls, 0)).toBe(2);
    expect(setupAgents.reduce((sum, agent) => sum + agent.diaryCalls, 0)).toBe(5);
    const openingDraft = store.committedDrafts.find((draft) =>
      draft.nextExecution.cursor.kind === "diary_highlights"
      && draft.nextExecution.cursor.nextActor === "judgment_jury_questions"
    );
    expect(openingDraft?.transcriptEntries.some((entry) => entry.scope === "diary")).toBe(true);
    const curationDraft = store.committedDrafts.find((draft) =>
      draft.nextExecution.cursor.kind === "phase_enter"
      && draft.nextExecution.cursor.actor === "judgment_jury_questions"
    );
    expect(curationDraft?.transcriptEntries.some((entry) => Boolean(entry.dialogueContext?.diaryHighlight))).toBe(true);

    const questionAgents = endgameAgents(ids);
    const questionRunner = new GameRunner(questionAgents, config, undefined, {
      gameId: store.snapshot!.execution.gameId,
      durableTurnStore: store,
    });
    store.onCommit = (draft) => {
      if (draft.nextExecution.cursor.kind === "phase_enter"
          && draft.nextExecution.cursor.actor === "judgment_jury_vote") {
        questionRunner.abort();
      }
    };
    await expectAborted(questionRunner.run());
    const juryQuestionCalls = questionAgents.reduce((sum, agent) => sum + agent.juryQuestionCalls, 0);
    expect(juryQuestionCalls).toBeGreaterThan(0);
    expect(questionAgents.reduce((sum, agent) => sum + agent.closingCalls, 0)).toBe(2);
    expect(questionAgents.every((agent) => agent.openingCalls === 0)).toBe(true);

    const voteAgents = endgameAgents(ids);
    const voteRunner = new GameRunner(voteAgents, config, undefined, {
      gameId: store.snapshot!.execution.gameId,
      durableTurnStore: store,
    });
    store.onCommit = undefined;
    const result = await voteRunner.run();

    expect(result.winner).toBeDefined();
    expect(voteAgents.every((agent) => agent.juryQuestionCalls === 0)).toBe(true);
    expect(voteAgents.every((agent) => agent.closingCalls === 0)).toBe(true);
    expect(voteAgents.reduce((sum, agent) => sum + agent.juryVoteCalls, 0)).toBeGreaterThan(0);
    expect(store.committedActions.filter((action) => action === "judgment-opening")).toHaveLength(1);
    expect(store.committedActions.filter((action) => action === "judgment-jury-questions")).toHaveLength(1);
    expect(store.committedActions.filter((action) => action === "judgment-closing")).toHaveLength(1);
    expect(store.committedActions.filter((action) => action === "judgment-jury-vote")).toHaveLength(1);
    expect(store.snapshot!.execution.status).toBe("terminal");
    expect(store.committedDrafts.at(-1)!.publications.at(-1)).toEqual({
      version: 1,
      kind: "completion",
      eventIndex: null,
      availableAt: null,
    });
  });

  it("installs an ambiguously committed turn without repeating provider dispatch or effects", async () => {
    const store = new MemoryDurableTurnStore();
    store.throwAfterCommitAction = "introduction";
    const agents = [
      new ObservedAgent(createUUID(), "Alpha"),
      new ObservedAgent(createUUID(), "Beta"),
      new ObservedAgent(createUUID(), "Gamma"),
    ];
    const runner = new GameRunner(agents, TEST_GAME_CONFIG, undefined, {
      durableTurnStore: store,
    });
    store.onCommit = (draft) => {
      if (draft.nextExecution.cursor.kind === "phase_enter"
          && draft.nextExecution.cursor.actor === "lobby") {
        runner.abort();
      }
    };

    await expectAborted(runner.run());

    expect(agents.map((agent) => agent.introductionCalls)).toEqual([1, 1, 1]);
    expect(
      store.snapshot?.transcriptEntries.filter((entry) => entry.scope === "public").length,
    ).toBe(3);
  });

  it("resumes a committed mid-Lobby cursor without duplicate dispatch or effects", async () => {
    const store = new MemoryDurableTurnStore();
    const ids = [createUUID(), createUUID(), createUUID()];
    const firstAgents = [
      new ObservedAgent(ids[0]!, "Alpha"),
      new ObservedAgent(ids[1]!, "Beta"),
      new ObservedAgent(ids[2]!, "Gamma"),
    ];
    const firstRunner = new GameRunner(firstAgents, TEST_GAME_CONFIG, undefined, {
      gameId: createUUID(),
      durableTurnStore: store,
    });
    store.onCommit = (draft) => {
      if (draft.nextExecution.cursor.kind === "lobby_conversation"
          && draft.nextExecution.cursor.conversation.offers === 1) {
        firstRunner.abort();
      }
    };
    await expectAborted(firstRunner.run());

    const gameId = store.snapshot!.execution.gameId;
    const resumedAgents = [
      new ObservedAgent(ids[0]!, "Alpha"),
      new ObservedAgent(ids[1]!, "Beta"),
      new ObservedAgent(ids[2]!, "Gamma"),
    ];
    const resumedRunner = new GameRunner(resumedAgents, TEST_GAME_CONFIG, undefined, {
      gameId,
      durableTurnStore: store,
    });
    store.onCommit = (draft) => {
      if (draft.nextExecution.cursor.kind === "lobby_conversation"
          && draft.nextExecution.cursor.conversation.offers === 2) {
        resumedRunner.abort();
      }
    };
    await expectAborted(resumedRunner.run());

    expect(resumedAgents.map((agent) => agent.introductionCalls)).toEqual([0, 0, 0]);
    expect(resumedAgents.reduce((n,a)=>n+a.lobbyCalls,0)).toBe(1);
    const firstSpeaker = firstAgents.find(a=>a.lobbyCalls===1)!;
    const secondSpeaker = resumedAgents.find(a=>a.lobbyCalls===1)!;
    expect(secondSpeaker.id).not.toBe(firstSpeaker.id);
    expect(secondSpeaker.lobbyContexts[0]!.publicMessages.some(e=>e.from===firstSpeaker.name&&e.phase==="LOBBY")).toBeTrue();
    expect(store.snapshot!.transcriptEntries.filter(e=>e.scope==="public"&&e.phase==="LOBBY").map(e=>e.from)).toEqual([firstSpeaker.name,secondSpeaker.name]);
  });
});

it("restarts every new Safety Bounce chain commit and restores the public board before Mingle", async () => {
  const store = new MemoryDurableTurnStore();
  const ids = Array.from({length: 6}, () => createUUID());
  const config = {...TEST_GAME_CONFIG, gameSchemaVersion: 2 as const, maxRounds: 1, formatManifest: ["safety_bounce" as const], mingleSessionsPerRound: 1};
  const seen: number[] = [];
  class SpeakingChainAgent extends ObservedAgent {
    override async getBouncePointer(...args: Parameters<MockAgent["getBouncePointer"]>) {
      seen.push(args[0].publicMessages.filter(row => row.text.startsWith("CHAIN ")).length);
      return {...await super.getBouncePointer(...args), decisionMessage: `CHAIN ${this.id}`};
    }
    override async getSafetyBounceVote(ctx: PhaseContext, vulnerableIds: string[]) {
      return {...await super.getSafetyBounceVote(ctx, vulnerableIds), targetId: vulnerableIds[ids.indexOf(this.id) % vulnerableIds.length]!, decisionMessage: "A sealed House explanation."};
    }
    override async breakFormatEliminationTie(...args: Parameters<MockAgent["breakFormatEliminationTie"]>) {
      return {...await super.breakFormatEliminationTie(...args), decisionMessage: "My public deciding explanation.", thinking: "My private deciding reason."};
    }
    override async getMingleIntent(...args: Parameters<MockAgent["getMingleIntent"]>) {
      const context = args[0];
      if (context.phase === Phase.FORMAT_MINGLE) {
        expect(context.formatPressure?.bounceBoard?.unclassified).toEqual([]);
        expect(context.formatPressure!.bounceBoard!.safe.length + context.formatPressure!.bounceBoard!.vulnerable.length).toBe(6);
        expect(context.publicMessages.filter(row => row.text.startsWith("CHAIN "))).toHaveLength(5);
      }
      return super.getMingleIntent(...args);
    }
  }
  const gameId = createUUID();
  for (let restart = 0; restart < 12; restart++) {
    const runner = new GameRunner(ids.map((id, index) => new SpeakingChainAgent(id, `Seat ${index}`)), config, undefined, {gameId, durableTurnStore: store, maxRoundsMode: "exact"});
    store.onCommit = draft => {
      if (draft.canonicalEvents.some(event => event.type === "format.safety_bounce_started" || event.type === "format.safety_bounce_pointer" || event.type === "format.ballot_cast" || event.type === "format.resolved")) runner.abort();
    };
    await expectAborted(runner.run());
    if (store.snapshot!.canonicalEvents.some(event => event.type === "format.resolved")) break;
  }
  const events = store.snapshot!.canonicalEvents;
  expect(events.filter(event => event.type === "format.safety_bounce_started")).toHaveLength(1);
  expect(events.filter(event => event.type === "format.safety_bounce_pointer")).toHaveLength(5);
  expect(events.filter(event => event.type === "format.ballot_cast")).toHaveLength(6);
  expect(events.filter(event => event.type === "format.resolved")).toHaveLength(1);
  expect(seen).toEqual([0, 1, 2, 3, 4]);
  expect(store.snapshot!.transcriptEntries.filter(entry => entry.text === "My public deciding explanation.")).toHaveLength(1);
  expect(store.plannedIntentForAction("format-resolve")!.providerSubcalls).toEqual([expect.objectContaining({action:"format-tiebreak"})]);
  expect(store.committedActions.filter(action => action === "safety-bounce-pointer")).toHaveLength(5);
});

it("commits alliance introductions before phase closure and resumes without reauthoring or seeing the next vote", async () => {
  const store = new MemoryDurableTurnStore();
  const ids = Array.from({ length: 6 }, () => createUUID());
  const names = ["Alpha", "Beta", "Gamma", "Delta", "Echo", "Foxtrot"];
  const config = { ...TEST_GAME_CONFIG, maxRounds: 1, minPlayers: 6, formatManifest: ["vote_bomb" as const] };
  const agents = () => ids.map((id, index) => {
    const agent = new MockAgent(id, names[index]!);
    agent.getAllianceAction = async (_ctx, opportunity) => opportunity.kind === "response"
      ? { action: "accept", lineageId: opportunity.lineageId, versionId: opportunity.versionId }
      : { action: "propose", name: `${agent.name} pair`, memberNames: [agent.name, names[(index + 1) % names.length]!], purpose: "Keep our promises." };
    return agent;
  });
  let calls = 0;
  class EditorialHouse extends TemplateHouseInterviewer {
    override async generateAllianceIntroductions(context: Parameters<TemplateHouseInterviewer["generateAllianceIntroductions"]>[0]) {
      calls++;
      expect(context.meetings.length).toBeGreaterThan(0);
      expect(context.meetings.every(meeting => meeting.dialogue.length > 0)).toBeTrue();
      expect(context.canonicalEvents.some(event => event.type === "format.ballot_cast")).toBeFalse();
      return super.generateAllianceIntroductions(context);
    }
  }
  const house = new EditorialHouse();
  const first = new GameRunner(agents(), config, house, { durableTurnStore: store, maxRoundsMode: "exact" });
  store.onCommit = (_draft, snapshot) => {
    if (snapshot.execution.cursor.kind === "alliance_introductions" && snapshot.execution.cursor.authored) first.abort();
  };
  await expectAborted(first.run());
  expect(calls).toBe(1);
  const authorIndex = store.committedActions.indexOf("house-alliance-introductions");
  const draft = store.committedDrafts[authorIndex]!;
  expect(draft.canonicalEvents).toEqual([]);
  expect(draft.transcriptEntries.length).toBeGreaterThan(0);
  expect(store.plannedIntentForAction("house-alliance-introductions")?.providerSubcalls).toEqual([
    expect.objectContaining({ actorId: null, action: "house-alliance-introductions", contractId: "house-alliance-introductions-v1" }),
  ]);
  const saved = store.snapshot!.transcriptEntries.filter(entry => entry.dialogueContext?.allianceIntroduction);
  expect(saved).toHaveLength(draft.transcriptEntries.length);
  expect(store.snapshot!.canonicalEvents.some(event => event.type === "format.ballot_cast")).toBeFalse();
  const resumed = new GameRunner(agents(), config, house, { gameId: store.snapshot!.execution.gameId, durableTurnStore: store, maxRoundsMode: "exact" });
  store.onCommit = next => { if (next.canonicalEvents.some(event => event.type === "format.ballot_cast")) resumed.abort(); };
  await expectAborted(resumed.run());
  expect(calls).toBe(1);
  expect(store.snapshot!.transcriptEntries.filter(entry => entry.dialogueContext?.allianceIntroduction)).toEqual(saved);
  expect(store.committedActions.indexOf("alliance-social-complete")).toBeGreaterThan(authorIndex);
});

it("freezes passiveQueryEmbedding inside playerContinuityCapsules so mid-turn restarts keep identical recallPlan and contextSourceHash", async () => {
  const { parsePlayerContinuityCapsule } = await import("../player-continuity");
  const { InfluenceAgent } = await import("../agent");
  const { ProviderExecutionCoordinator } = await import("../provider-execution");
  const { ContextSourceConflictError } = await import("../context-adaptation");
  const { MEMORY_EMBEDDING_DIMENSIONS } = await import("../seat-memory-index");
  const OpenAICtor = (await import("openai")).default;

  const axisVector = (axis: number): number[] => {
    const out = new Array<number>(MEMORY_EMBEDDING_DIMENSIONS).fill(0);
    out[axis] = 1;
    return out;
  };

  // 1. Validate capsule parser + InfluenceAgent capsule round-trip
  const sampleCapsule = parsePlayerContinuityCapsule({
    version: 3,
    playerId: "seat-0",
    playerName: "Alpha",
    beliefLedger: createOpeningBeliefLedger(),
    sceneTacticalNotes: [],
    passiveQueryText: "protect Alpha at the vote",
    passiveQueryEmbedding: axisVector(17),
  });
  expect(sampleCapsule?.passiveQueryText).toBe("protect Alpha at the vote");
  expect(sampleCapsule?.passiveQueryEmbedding?.[17]).toBe(1);
  expect(
    parsePlayerContinuityCapsule({
      ...sampleCapsule!,
      passiveQueryEmbedding: [Number.NaN],
    }),
  ).toBeNull();

  const dummyClient = new OpenAICtor({ apiKey: "test-key", baseURL: "https://example.invalid/v1" });
  const liveAgentA = new InfluenceAgent("seat-0", "Alpha", "strategic", dummyClient);
  liveAgentA.setPassiveQueryState("protect Alpha at the vote", axisVector(17));
  const exportedCapsule = liveAgentA.getContinuityCapsule();
  if (!exportedCapsule) throw new Error("expected exported capsule");
  expect(exportedCapsule.passiveQueryText).toBe("protect Alpha at the vote");
  expect(exportedCapsule.passiveQueryEmbedding?.[17]).toBe(1);

  const liveAgentB = new InfluenceAgent("seat-0", "Alpha", "strategic", dummyClient);
  liveAgentB.restoreContinuityCapsule({
    playerId: "seat-0",
    playerName: "Alpha",
    ...exportedCapsule,
  });
  expect(liveAgentB.getPassiveQueryState().embedding?.[17]).toBe(1);

  // 2. Full durable GameRunner mid-turn crash & adoption proof
  const store = new MemoryDurableTurnStore();
  const gameId = createUUID();
  const ids = [createUUID(), createUUID(), createUUID(), createUUID(), createUUID()];
  const names = ["Alpha", "Beta", "Gamma", "Delta", "Epsilon"];
  const config = {
    ...TEST_GAME_CONFIG,
    maxRounds: 1,
    minPlayers: 5,
    mingleSessionsPerRound: 1,
    diaryRoomAfterPhases: [],
  };

  const reservedSourceHashesByCall = new Map<string, string>();
  const alphaRecallDialogueCounts: number[] = [];
  let crashAlphaVoteOnce = true;
  let prepareCommitEmbedCalls = 0;

  const createJournaledCoordinator = () =>
    new ProviderExecutionCoordinator({
      wait: async () => {},
      hooks: {
        onReserve: (intent) => {
          if (!intent.context) return;
          const coordKey = canonicalJson(intent.coordinate);
          const previousHash = reservedSourceHashesByCall.get(coordKey);
          if (previousHash !== undefined && previousHash !== intent.context.sourceHash) {
            throw new ContextSourceConflictError(
              [previousHash],
              intent.context.sourceHash,
            );
          }
          reservedSourceHashesByCall.set(coordKey, intent.context.sourceHash);
        },
      },
    });

  class PassiveRecallCrashAgent extends MockAgent {
    constructor(
      id: string,
      name: string,
      private readonly coordinator: InstanceType<typeof ProviderExecutionCoordinator>,
    ) {
      super(id, name);
    }

    override async getIntroduction(ctx: PhaseContext) {
      if (this.id === ids[1]) {
        // Zero lexical overlap with Alpha's posture ("Focus on immunity pact") — retrievable ONLY via axis-17 passiveQueryEmbedding!
        return {
          thinking: "intro",
          message: "LANTERN_PARAPHRASE_ONLY: my iron aegis covers your chair at midnight.",
        };
      }
      if (this.id === ids[0]) {
        this.commitCognitionCandidate({ posture: "Focus on immunity pact" }, { round: 1 });
      }
      return super.getIntroduction(ctx);
    }

    override async getVotes(ctx: PhaseContext) {
      if (this.id === ids[0]) {
        const evidence = ctx.recallPlan?.history.dialogueEvidence ?? [];
        alphaRecallDialogueCounts.push(
          evidence.filter((e) => e.dialogueText.includes("LANTERN_PARAPHRASE_ONLY")).length,
        );
        const sourceHash = hashCanonicalJson(ctx.recallPlan ?? null);
        const call = this.coordinator.startCall({
          actor: { id: this.id, name: this.name, role: "player" },
          action: "vote",
          phase: Phase.VOTE,
          round: ctx.round,
          semantic: {
            version: 1,
            kind: "durable_turn",
            turnId: "vote-r1",
            subcallSlot: 1,
          },
        });
        const result = await call.execute<{ empowerTarget: string }, { empowerTarget: string }>({
          maxAttempts: 1,
          contextIdentity: () => ({ sourceHash, revision: 0, maxAttempts: 1 }),
          preparedRequest: {
            providerProfileId: "katana",
            transport: "chat.completions",
            catalogId: "katana:glm-5-2",
            model: "glm-5",
            body: {},
          },
          dispatch: async () => ({ empowerTarget: ids[1]! }),
          validate: (res) => ({ status: "usable", value: res }),
        });
        if (crashAlphaVoteOnce) {
          crashAlphaVoteOnce = false;
          throw new ProviderDeferredError(
            new ProviderUnavailableError(
              "simulated worker crash mid-HTTP dispatch",
              "transport_error",
            ),
            call.coordinate,
          );
        }
        return result;
      }
      return super.getVotes(ctx);
    }
  }

  const persistedDialogueEmbeddings = new Map<number, readonly number[]>();
  const syncDialogueEmbeddings = (entries: readonly TranscriptEntry[]) => {
    for (const entry of entries) {
      if (entry.entrySequence === undefined || persistedDialogueEmbeddings.has(entry.entrySequence)) continue;
      persistedDialogueEmbeddings.set(
        entry.entrySequence,
        entry.text.includes("LANTERN_PARAPHRASE_ONLY") ? axisVector(17) : axisVector(2),
      );
    }
  };

  // Worker 1: freezes passiveQueryEmbedding(axis 17) into capsules at commit boundaries,
  // reserves Alpha's VOTE contextSourceHash, and crashes mid-turn before VOTE commits!
  const coord1 = createJournaledCoordinator();
  let runner1Ref: GameRunner | undefined;
  const runner1 = new GameRunner(
    ids.map((id, i) => new PassiveRecallCrashAgent(id, names[i]!, coord1)),
    config,
    new TemplateHouseInterviewer(),
    {
      gameId,
      durableTurnStore: store,
      prepareCommitContinuity: async ({ queriesByActor, agents: stagedAgents }) => {
        prepareCommitEmbedCalls += 1;
        for (const [actorId, item] of queriesByActor) {
          const agent = stagedAgents.get(actorId);
          if (!agent) continue;
          const prev = agent.getPassiveQueryState?.();
          if (prev?.queryText === item.queryText && prev.embedding) continue;
          agent.setPassiveQueryState?.(item.queryText, axisVector(17));
        }
      },
    },
  );
  runner1Ref = runner1;
  store.onCommit = (_draft, snapshot) => {
    syncDialogueEmbeddings(snapshot.transcriptEntries);
    runner1Ref?.setMemoryEmbeddings(persistedDialogueEmbeddings);
  };

  await expect(runner1.run()).rejects.toBeInstanceOf(ProviderDeferredError);
  expect(store.committedActions).not.toContain("vote");
  expect(prepareCommitEmbedCalls).toBeGreaterThan(0);

  const alphaSavedCapsule = store.snapshot!.execution.playerContinuityCapsules.find(
    (c) => c.playerId === ids[0],
  );
  expect(alphaSavedCapsule?.passiveQueryText).toContain("Focus on immunity pact");
  expect(alphaSavedCapsule?.passiveQueryEmbedding?.[17]).toBe(1);
  expect(reservedSourceHashesByCall.size).toBe(1);

  // Worker 2: adopts mid-turn from `store` with NO live query-embedding calls (`prepareCommitContinuity` no-op).
  // Restored capsule MUST reproduce the exact same recallPlan + contextSourceHash (zero ContextSourceConflictError)!
  const coord2 = createJournaledCoordinator();
  const runner2 = new GameRunner(
    ids.map((id, i) => new PassiveRecallCrashAgent(id, names[i]!, coord2)),
    config,
    new TemplateHouseInterviewer(),
    {
      gameId,
      durableTurnStore: store,
      prepareCommitContinuity: async () => {},
    },
  );
  await runner2.prepareDurableExecution();
  runner2.setMemoryEmbeddings(persistedDialogueEmbeddings);
  store.onCommit = undefined;

  await runner2.run();
  expect(alphaRecallDialogueCounts).toHaveLength(2);
  expect(alphaRecallDialogueCounts[0]).toBe(alphaRecallDialogueCounts[1]);
});

it("executes Two Names format-pick and staged round cleanly when prepareCommitContinuity is enabled", async () => {
  const store = new MemoryDurableTurnStore();
  const ids = Array.from({ length: 6 }, () => createUUID());
  const config = {
    ...TEST_GAME_CONFIG,
    gameSchemaVersion: 2 as const,
    maxRounds: 1,
    minPlayers: 6,
    formatManifest: ["two_names" as const],
    mingleSessionsPerRound: 1,
    diaryRoomAfterPhases: [],
  };
  let continuityHookCalls = 0;
  const runner = new GameRunner(
    ids.map((id, index) => new MockAgent(id, `Seat ${index}`)),
    config,
    new TemplateHouseInterviewer(),
    {
      gameId: createUUID(),
      durableTurnStore: store,
      maxRoundsMode: "exact",
      prepareCommitContinuity: async ({ queriesByActor, agents }) => {
        continuityHookCalls += 1;
        for (const [actorId, item] of queriesByActor) {
          agents.get(actorId)?.setPassiveQueryState?.(item.queryText, [1, 0, 0, 0]);
        }
      },
    },
  );
  store.onCommit = (draft) => {
    if (draft.canonicalEvents.some((ev) => ev.type === "format.resolved")) {
      runner.abort();
    }
  };
  await expectAborted(runner.run());
  expect(continuityHookCalls).toBeGreaterThan(2);
  expect(store.committedActions).toContain("format-pick");
  expect(store.snapshot!.canonicalEvents.some((ev) => ev.type === "format.resolved")).toBe(true);
});

it("freezes document-side passiveEmbeddedSequences so post-restart embedding enrichment never shifts an unfinished turn's contextSourceHash", async () => {
  const { ProviderExecutionCoordinator } = await import("../provider-execution");
  const { ContextSourceConflictError } = await import("../context-adaptation");
  const { MEMORY_EMBEDDING_DIMENSIONS } = await import("../seat-memory-index");

  const store = new MemoryDurableTurnStore();
  const gameId = createUUID();
  const ids = [createUUID(), createUUID(), createUUID(), createUUID(), createUUID()];
  const names = ["Alpha", "Beta", "Gamma", "Delta", "Epsilon"];
  const config = {
    ...TEST_GAME_CONFIG,
    maxRounds: 1,
    minPlayers: 5,
    mingleSessionsPerRound: 1,
    diaryRoomAfterPhases: [],
  };
  const axisVector = (axis: number): number[] => {
    const v = new Array<number>(MEMORY_EMBEDDING_DIMENSIONS).fill(0);
    v[axis] = 1;
    return v;
  };
  const reservedSourceHashesByCall = new Map<string, string>();
  const alphaRecallCounts: number[] = [];
  let crashOnce = true;

  const createCoordinator = () =>
    new ProviderExecutionCoordinator({
      wait: async () => {},
      hooks: {
        onReserve: (intent) => {
          if (!intent.context) return;
          const key = canonicalJson(intent.coordinate);
          const prev = reservedSourceHashesByCall.get(key);
          if (prev !== undefined && prev !== intent.context.sourceHash) {
            throw new ContextSourceConflictError([prev], intent.context.sourceHash);
          }
          reservedSourceHashesByCall.set(key, intent.context.sourceHash);
        },
      },
    });

  class DocFreezeAgent extends MockAgent {
    constructor(
      id: string,
      name: string,
      private readonly coordinator: InstanceType<typeof ProviderExecutionCoordinator>,
    ) {
      super(id, name);
    }

    override async getIntroduction(ctx: PhaseContext) {
      if (this.id === ids[1]) {
        return {
          thinking: "intro",
          message: "LANTERN_PARAPHRASE_ONLY: my iron aegis covers your chair at midnight.",
        };
      }
      if (this.id === ids[0]) {
        this.commitCognitionCandidate({ posture: "Focus on immunity pact" }, { round: 1 });
      }
      return super.getIntroduction(ctx);
    }

    override async getVotes(ctx: PhaseContext) {
      if (this.id === ids[0]) {
        const evidence = ctx.recallPlan?.history.dialogueEvidence ?? [];
        alphaRecallCounts.push(
          evidence.filter((e) => e.dialogueText.includes("LANTERN_PARAPHRASE_ONLY")).length,
        );
        const sourceHash = hashCanonicalJson(ctx.recallPlan ?? null);
        const call = this.coordinator.startCall({
          actor: { id: this.id, name: this.name, role: "player" },
          action: "vote",
          phase: Phase.VOTE,
          round: ctx.round,
          semantic: { version: 1, kind: "durable_turn", turnId: "vote-r1", subcallSlot: 1 },
        });
        const result = await call.execute<{ empowerTarget: string }, { empowerTarget: string }>({
          maxAttempts: 1,
          contextIdentity: () => ({ sourceHash, revision: 0, maxAttempts: 1 }),
          preparedRequest: {
            providerProfileId: "katana",
            transport: "chat.completions",
            catalogId: "katana:glm-5-2",
            model: "glm-5",
            body: {},
          },
          dispatch: async () => ({ empowerTarget: ids[1]! }),
          validate: (res) => ({ status: "usable", value: res }),
        });
        if (crashOnce) {
          crashOnce = false;
          throw new ProviderDeferredError(
            new ProviderUnavailableError("simulated crash mid-vote", "transport_error"),
            call.coordinate,
          );
        }
        return result;
      }
      return super.getVotes(ctx);
    }
  }

  // Worker 1: document indexing degraded so 0 document vectors were active (`frozenDocSequences = []`)
  // when pre-vote turns committed, even though query vector axis-17 WAS persisted.
  const runner1 = new GameRunner(
    ids.map((id, i) => new DocFreezeAgent(id, names[i]!, createCoordinator())),
    config,
    new TemplateHouseInterviewer(),
    {
      gameId,
      durableTurnStore: store,
      prepareCommitContinuity: async ({ queriesByActor, agents }) => {
        for (const [actorId, agent] of agents) {
          const item = queriesByActor.get(actorId);
          agent.setPassiveQueryState?.(item?.queryText ?? null, axisVector(17), []);
        }
      },
    },
  );
  await expect(runner1.run()).rejects.toBeInstanceOf(ProviderDeferredError);
  expect(alphaRecallCounts).toEqual([0]);

  // Worker 2: even if `setMemoryEmbeddings` now hydrates vectors for every committed dialogue row,
  // restored `passiveEmbeddedSequences: []` keeps the unfinished VOTE turn's recallPlan & contextSourceHash identical!
  const enrichedEmbeddings = new Map<number, readonly number[]>();
  for (const entry of store.snapshot!.transcriptEntries) {
    if (entry.entrySequence !== undefined) {
      enrichedEmbeddings.set(
        entry.entrySequence,
        entry.text.includes("LANTERN_PARAPHRASE_ONLY") ? axisVector(17) : axisVector(2),
      );
    }
  }
  expect(enrichedEmbeddings.size).toBeGreaterThan(0);

  const runner2 = new GameRunner(
    ids.map((id, i) => new DocFreezeAgent(id, names[i]!, createCoordinator())),
    config,
    new TemplateHouseInterviewer(),
    {
      gameId,
      durableTurnStore: store,
      prepareCommitContinuity: async () => {},
    },
  );
  await runner2.prepareDurableExecution();
  expect(runner2.getRequiredPassiveEmbeddedSequences().size).toBe(0);
  runner2.setMemoryEmbeddings(enrichedEmbeddings);

  await runner2.run();
  expect(alphaRecallCounts).toEqual([0, 0]);
});

it("createStagedAgents preserves full cast so finalists can update belief ledger entries for jurors and eliminated players", async () => {
  class FinalistCognitionAgent extends MockAgent {
    getBeliefLedger() {
      return createOpeningBeliefLedger();
    }

    override async getPlea(ctx: PhaseContext) {
      (this as unknown as import("../game-runner.types").IAgent).commitCognitionCandidate?.({
        posture: "Court Vera on the jury while addressing Nyx's early exit.",
        beliefUpdates: [
          {
            player: "Vera",
            stance: "trusted_ally",
            trust: 2,
            commitment: "Promised her jury vote in Round 2",
            threatRead: null,
          },
          {
            player: "Nyx",
            stance: "suspect",
            trust: -1,
            commitment: null,
            threatRead: "Pre-jury boot whose exit framed Round 1",
          },
        ],
      });
      return super.getPlea(ctx);
    }
  }

  const agents = new Map<string, import("../game-runner.types").IAgent>([
    ["atlas-id", new FinalistCognitionAgent("atlas-id", "Atlas")],
    ["mira-id", new FinalistCognitionAgent("mira-id", "Mira")],
    ["vera-id", new FinalistCognitionAgent("vera-id", "Vera")],
    ["nyx-id", new FinalistCognitionAgent("nyx-id", "Nyx")],
  ]);
  const initialContinuity = [
    {
      version: 3 as const,
      playerId: "atlas-id",
      playerName: "Atlas",
      beliefLedger: createOpeningBeliefLedger(),
      sceneTacticalNotes: [],
    },
  ];
  const staged = createStagedAgents(agents, initialContinuity);

  await staged.agents.get("atlas-id")!.getPlea({
    gameId: "staged-finale-cast",
    round: 4,
    phase: Phase.PLEA,
    selfId: "atlas-id",
    selfName: "Atlas",
    alivePlayers: [
      { id: "atlas-id", name: "Atlas" },
      { id: "mira-id", name: "Mira" },
    ],
    finalists: ["atlas-id", "mira-id"],
    jury: [
      { playerId: "vera-id", playerName: "Vera", eliminatedRound: 3 },
    ],
    publicMessages: [],
    mingleMessages: [],
  });

  const atlasCapsule = staged.readContinuity().find((c) => c.playerId === "atlas-id");
  expect(atlasCapsule?.beliefLedger.posture).toBe(
    "Court Vera on the jury while addressing Nyx's early exit.",
  );
  expect(
    atlasCapsule?.beliefLedger.entries.map((e) => ({
      id: e.targetPlayerId,
      name: e.targetPlayerName,
      stance: e.stance,
    })),
  ).toEqual([
    { id: "nyx-id", name: "Nyx", stance: "suspect" },
    { id: "vera-id", name: "Vera", stance: "trusted_ally" },
  ]);
});
