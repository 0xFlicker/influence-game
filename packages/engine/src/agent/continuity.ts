import { compileRecallPlan } from "../context-recall-plan";
import {
  type PhaseContext,
  PLAYER_CONTINUITY_CAPSULE_VERSION,
  type PlayerContinuityCapsule,
  type RecallContinuitySnapshot,
  type RecallPlan,
} from "../game-runner.types";
import {
  applyCognitionTurnUpdate,
  cloneBeliefLedger,
  cloneSceneTacticalNotes,
  type CognitionTurnApplicationResult,
  type CognitionTurnCandidate,
  createOpeningBeliefLedger,
  type PlayerBeliefLedger,
  type SceneTacticalNote,
} from "../player-belief-ledger";
import { Phase, type Player, type UUID } from "../types";
import type { InfluenceAgentOptions } from "./options";
import { AGENT_BACKSTORIES, type Personality } from "./prompts/personalities";

type SeatPlayer = Readonly<Pick<Player, "id" | "name" | "gender">>;
type TurnIdentity = { round: number; phase: Phase; action: string };

/** Accepted actor memory and roster. A seat is scoped to one game and never shared between actors. */
export class AgentSeat {
  readonly backstory: string;
  readonly personalityPrompt?: string;
  readonly strategyInstructions?: string;
  readonly crossGameMemory?: string;
  private currentGameId: UUID = "";
  private roster: readonly SeatPlayer[] = [];
  private beliefLedger: PlayerBeliefLedger = createOpeningBeliefLedger();
  private sceneTacticalNotes: SceneTacticalNote[] = [];
  private passiveQueryText: string | null = null;
  private passiveQueryEmbedding: readonly number[] | null = null;
  private passiveEmbeddedSequences: readonly number[] | null | undefined = undefined;
  private latestTurnMeta: TurnIdentity = {
    round: 1,
    phase: Phase.INIT,
    action: "turn",
  };
  private readonly candidateTurnMeta = new WeakMap<object, TurnIdentity>();

  constructor(
    readonly id: UUID,
    readonly name: string,
    readonly personality: Personality,
    backstory: string | undefined,
    options: InfluenceAgentOptions,
  ) {
    this.backstory = backstory ?? (Object.hasOwn(AGENT_BACKSTORIES, name) ? AGENT_BACKSTORIES[name]! : "");
    this.personalityPrompt = options.personalityPrompt?.trim() || undefined;
    this.strategyInstructions = options.strategyInstructions?.trim() || undefined;
    this.crossGameMemory = options.crossGameMemory?.trim() || undefined;
  }

  get gameId() {
    return this.currentGameId;
  }

  get allPlayers() {
    return this.roster;
  }

  onGameStart(gameId: UUID, players: readonly SeatPlayer[]): void {
    this.currentGameId = gameId;
    // The stable cast prefix must survive later mutation of a caller's player objects.
    this.roster = players.map(({ id, name, gender }) => ({ id, name, gender }));
  }

  /** Retain identity with the returned object even when another decision finishes first. */
  beginTurn(ctx: PhaseContext, action: string) {
    const meta = { round: ctx.round, phase: ctx.phase, action };
    this.latestTurnMeta = meta;
    return (candidate: unknown) => {
      if (candidate && typeof candidate === "object") this.candidateTurnMeta.set(candidate, meta);
    };
  }

  getBeliefLedger(): PlayerBeliefLedger {
    return cloneBeliefLedger(this.beliefLedger);
  }

  getSceneTacticalNotes(): SceneTacticalNote[] {
    return cloneSceneTacticalNotes(this.sceneTacticalNotes);
  }

  commitCognitionCandidate(
    candidate: CognitionTurnCandidate,
    context?: {
      round?: number;
      phase?: Phase;
      action?: string;
      roster?: ReadonlyArray<{ id: UUID; name: string }>;
    },
  ): CognitionTurnApplicationResult {
    const bound = this.candidateTurnMeta.get(candidate);
    const round = context?.round ?? bound?.round ?? this.latestTurnMeta.round;
    const phase = context?.phase ?? bound?.phase ?? this.latestTurnMeta.phase;
    const action = context?.action ?? bound?.action ?? this.latestTurnMeta.action;
    const roster = context?.roster?.length ? context.roster : this.allPlayers;
    const result = applyCognitionTurnUpdate(this.beliefLedger, this.sceneTacticalNotes, {
      selfId: this.id,
      round,
      phase,
      action,
      roster,
      candidate,
    });
    this.beliefLedger = cloneBeliefLedger(result.ledger);
    this.sceneTacticalNotes = cloneSceneTacticalNotes(result.sceneTacticalNotes);
    return result;
  }

  /**
   * Narrow actor continuity for ContextBuilder Recall Plan compilation.
   * Phase runners call this immediately before context build; they never read memory fields.
   */
  getRecallContinuitySnapshot(): RecallContinuitySnapshot {
    return {
      beliefLedger: this.getBeliefLedger(),
      sceneTacticalNotes: this.getSceneTacticalNotes(),
    };
  }

  getContinuityCapsule(): Omit<PlayerContinuityCapsule, "playerId" | "playerName"> | null {
    return {
      version: PLAYER_CONTINUITY_CAPSULE_VERSION,
      beliefLedger: this.getBeliefLedger(),
      sceneTacticalNotes: this.getSceneTacticalNotes(),
      ...(this.passiveQueryText !== null && { passiveQueryText: this.passiveQueryText }),
      ...(this.passiveQueryEmbedding !== null && {
        passiveQueryEmbedding: [...this.passiveQueryEmbedding],
      }),
      ...(this.passiveEmbeddedSequences !== undefined && {
        passiveEmbeddedSequences: this.passiveEmbeddedSequences ? [...this.passiveEmbeddedSequences] : null,
      }),
    };
  }

  getPassiveQueryState(): {
    queryText: string | null;
    embedding: readonly number[] | null;
    embeddedSequences?: readonly number[] | null;
  } {
    return {
      queryText: this.passiveQueryText,
      embedding: this.passiveQueryEmbedding ? [...this.passiveQueryEmbedding] : null,
      ...(this.passiveEmbeddedSequences !== undefined && {
        embeddedSequences: this.passiveEmbeddedSequences ? [...this.passiveEmbeddedSequences] : null,
      }),
    };
  }

  setPassiveQueryState(
    queryText: string | null,
    embedding: readonly number[] | null,
    embeddedSequences?: readonly number[] | null,
  ): void {
    this.passiveQueryText = queryText;
    this.passiveQueryEmbedding = embedding ? [...embedding] : null;
    if (embeddedSequences !== undefined) {
      this.passiveEmbeddedSequences = embeddedSequences ? [...embeddedSequences] : null;
    }
  }

  /**
   * Restore a validated continuity capsule after onGameStart roster setup.
   */
  restoreContinuityCapsule(
    capsule: PlayerContinuityCapsule,
    _options: { livingPlayerNames?: readonly string[] } = {},
  ): void {
    if (capsule.version !== PLAYER_CONTINUITY_CAPSULE_VERSION) {
      throw new Error(`Unsupported player continuity capsule version: ${String(capsule.version)}`);
    }
    if (capsule.playerId !== this.id || capsule.playerName !== this.name) {
      throw new Error(
        `Player continuity identity mismatch for agent ${this.name}: capsule ${capsule.playerName}/${capsule.playerId}`,
      );
    }
    this.beliefLedger = cloneBeliefLedger(capsule.beliefLedger);
    this.sceneTacticalNotes = cloneSceneTacticalNotes(capsule.sceneTacticalNotes);
    this.passiveQueryText = capsule.passiveQueryText ?? null;
    this.passiveQueryEmbedding = capsule.passiveQueryEmbedding ? [...capsule.passiveQueryEmbedding] : null;
    this.passiveEmbeddedSequences =
      capsule.passiveEmbeddedSequences === undefined
        ? undefined
        : capsule.passiveEmbeddedSequences
          ? [...capsule.passiveEmbeddedSequences]
          : null;
  }

  /**
   * Resolve the Recall Plan for prompt rendering.
   * Prefer the plan attached by ContextBuilder / prepareAgentPhaseContext.
   * Legacy/mock paths without a plan compile on the fly with ordinary_speech default
   * and an empty transcript (no archive) — never reintroduce full-history fallback.
   */
  resolveRecallPlan(ctx: PhaseContext): RecallPlan {
    if (ctx.recallPlan) return ctx.recallPlan;
    return compileRecallPlan({
      actorId: this.id,
      promptClass: ctx.recallPromptClass ?? "ordinary_speech",
      continuity: this.getRecallContinuitySnapshot(),
      phaseContext: ctx,
      transcript: [],
    });
  }
}
