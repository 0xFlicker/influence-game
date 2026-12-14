import { compileCompletedRoundDigests } from "./round-digest";
import { huddleSessionId } from "./open-conversation";
import { attachSeatCanonicalToLocalSequence } from "./seat-tool-bridge";
/**
 * Influence Game - Context Builder
 *
 * Builds PhaseContext objects passed to agents during game phases.
 */

import {
  actorAuthorizedForHuddleOutcome,
  toCompactAllianceHuddleOutcome,
} from "./alliance-huddle-outcome";
import {
  buildRecallEvidenceBoundaryKey,
  isActorAuthorizedDialogueCandidate,
  defaultRecallPlanCompiler,
  explainRecallPlanSelectionForPlan,
  type RecallPlanCompiler,
  emptyRecallContinuitySnapshot,
} from "./context-recall-plan";
import type { GameState } from "./game-state";
import type { TranscriptLogger } from "./transcript-logger";
import type { AllianceHuddleOutcome, AllianceProposalLineage, AllianceProposalVersion, AllianceRecord, UUID, RoomAllocation, JuryMember, MingleRoomCount } from "./types";
import { Phase } from "./types";
import type {
  TranscriptEntry,
  EliminationContext,
  JudgmentQuestionHistoryEntry,
  MingleIntentSummary,
  MingleReceivedMessage,
  PhaseContext,
  PlayerAllianceContext,
  PlayerAllianceContextProposal,
  PlayerAllianceContextTerms,
  PublicTranscriptContextEntry,
  RecentDecisionContextEntry,
  RecallContinuitySnapshot,
  RecallPlan,
  RecallPromptClass,
  RevealedVoteLedgerEntry,
} from "./game-runner.types";

export interface PrivateRecallSelectionObservation {
  actorId: UUID;
  promptClass: RecallPromptClass;
  explanation: ReturnType<typeof explainRecallPlanSelectionForPlan>;
  laneSummary: {
    protectedCount: number;
    hotCount: number;
    authorizedHistoryCount: number;
    selectedHistoryCount: number;
  };
  budget: {
    envelopeChars: number;
    historyBudgetChars: number;
    protectedChars: number;
    hotChars: number;
    historyChars: number;
  };
}
import { selectActiveJury } from "./types";
import type { PostVotePressureProjection } from "./post-vote-pressure";
import type { FormatPressureProjection } from "./format-pressure";
import {
  restrictedHistoryLegalTargets,
  restrictedHistoryPriorTargetIds,
  type HistoricalFormatBallot,
} from "./formats/restricted-history";
import type { CanonicalGameEvent } from "./canonical-events";
import { displayNameForFormat } from "./format-presentation-metadata";
import { projectTwoNamesRound } from "./formats/two-names-events";
import { twoNamesOrdinaryVoterIds } from "./formats/two-names";
import { projectFormatBallotPresentation } from "./viewer-decision-events";

export type PhaseContextBuildExtra = {
  twoNamesReplacementRemovedId?: UUID;
  empoweredId?: UUID;
  councilCandidates?: [UUID, UUID];
  postVotePressure?: PostVotePressureProjection | null;
  formatPressure?: FormatPressureProjection | null;
  eliminationContext?: PhaseContext["eliminationContext"];
};

export type PhaseContextRoomInfo = {
  roomCount?: number;
  roomCounts?: MingleRoomCount[];
  currentRoomId?: number;
  roomMates?: string[];
  mingleIntent?: MingleIntentSummary | null;
  includeRoomAllocations?: boolean;
  mingleBeat?: number;
  mingleTotalBeats?: number;
};

export class ContextBuilder {
  /** Room allocations for the current round */
  currentRoomAllocations: RoomAllocation[] = [];
  /** Players excluded from rooms this round */
  currentExcludedPlayerIds: UUID[] = [];
  /** Privacy-safe room counts for the current or most recent Mingle turn */
  currentRoomCounts: MingleRoomCount[] = [];
  /** Vote-derived pressure available after the empowered player is resolved */
  currentPostVotePressure: PostVotePressureProjection | null = null;
  /** Current format menu, locked rules, and public Safety Bounce board. */
  currentFormatPressure: FormatPressureProjection | null = null;
  /** Public named vote record available to players after votes are resolved. */
  revealedVoteLedger: RevealedVoteLedgerEntry[] = [];
  /**
   * Process-local selected-reference cache (KTD4).
   * Keyed by actor + prompt class + deterministic evidence boundary.
   * Cache loss on restart is benign: plan recompiles from hydrated inputs.
   */
  private readonly recallPlanCache = new Map<string, { boundaryKey: string; plan: RecallPlan }>();
  /** Optional dense embeddings indexed by canonical dialogue `entrySequence` (hybrid vector RRF). */
  private readonly memoryEmbeddings = new Map<number, readonly number[]>();
  /** Optional actor-scoped query embeddings for the active turn. */
  private readonly actorQueryEmbeddings = new Map<UUID, readonly number[]>();
  /**
   * Optional per-actor frozen allowlist of canonical `entrySequence` IDs whose document vectors
   * were active when the prior turn committed (`undefined` = legacy unconstrained).
   */
  private readonly actorAllowedEmbeddedSequences = new Map<UUID, ReadonlySet<number>>();

  constructor(
    private readonly gameState: GameState,
    private readonly logger: TranscriptLogger,
    private readonly mingleInbox: Map<UUID, Array<{ from: string; text: string }>>,
    private readonly totalPlayerCount: number,
    private readonly recallPlanCompiler: RecallPlanCompiler = defaultRecallPlanCompiler,
    private readonly privateRecallSelectionSink?: (
      observation: PrivateRecallSelectionObservation,
    ) => void,
  ) {}

  /** Drop process-local recall selection cache (tests / simulated restart). */
  clearRecallPlanCache(): void {
    this.recallPlanCache.clear();
  }

  /** Hydrate or append dense embeddings by canonical `entrySequence` for hybrid recall. */
  setMemoryEmbeddings(embeddingsBySequence: ReadonlyMap<number, readonly number[]>): void {
    for (const [seq, vec] of embeddingsBySequence.entries()) {
      this.memoryEmbeddings.set(seq, vec);
    }
    this.recallPlanCache.clear();
  }

  /** Sorted canonical `entrySequence` IDs currently backed by dense document vectors in memory. */
  getMemoryEmbeddingSequences(): number[] {
    return [...this.memoryEmbeddings.keys()].sort((a, b) => a - b);
  }

  /** Set or clear an actor's frozen document-vector sequence allowlist for deterministic turn replay. */
  setActorAllowedEmbeddedSequences(
    actorId: UUID,
    sequences: readonly number[] | null | undefined,
  ): void {
    if (Array.isArray(sequences)) {
      this.actorAllowedEmbeddedSequences.set(actorId, new Set(sequences));
    } else {
      this.actorAllowedEmbeddedSequences.delete(actorId);
    }
    this.recallPlanCache.delete(`${actorId}::strategic_decision`);
    this.recallPlanCache.delete(`${actorId}::ordinary_speech`);
  }

  /** Set or clear an actor's dense query embedding before compiling their turn's RecallPlan. */
  setActorQueryEmbedding(actorId: UUID, embedding: readonly number[] | null): void {
    if (embedding) this.actorQueryEmbeddings.set(actorId, embedding);
    else this.actorQueryEmbeddings.delete(actorId);
    this.recallPlanCache.delete(`${actorId}::strategic_decision`);
    this.recallPlanCache.delete(`${actorId}::ordinary_speech`);
  }

  /**
   * Get the active jury — the last N eliminated players based on game size.
   * Early eliminations don't earn jury seats.
   */
  getActiveJury(): readonly JuryMember[] {
    return selectActiveJury(this.gameState.jury, this.totalPlayerCount);
  }

  revealVoteLedgerEntries(entries: RevealedVoteLedgerEntry[]): void {
    const retained = this.revealedVoteLedger.filter(
      (entry) => !entries.some((next) => next.round === entry.round && next.voterId === entry.voterId),
    );
    this.revealedVoteLedger = [
      ...retained,
      ...entries.map((entry) => ({ ...entry })),
    ].sort((a, b) => a.round - b.round || a.voterName.localeCompare(b.voterName));
  }

  private name(id: UUID | null | undefined): string {
    return id ? this.gameState.getPlayerName(id) : "none";
  }

  private formatVoteMap(votes: Record<UUID, UUID> | undefined): string {
    if (!votes || Object.keys(votes).length === 0) return "none";
    return Object.entries(votes)
      .map(([voterId, targetId]) => `${this.name(voterId)} -> ${this.name(targetId)}`)
      .join("; ");
  }

  private formatCounts(counts: Record<UUID, number> | undefined): string {
    if (!counts || Object.keys(counts).length === 0) return "none";
    // Tally maps are created in roster order. JSONB does not preserve object
    // key order, so use the canonical roster to break ties after recovery.
    const rosterOrder = new Map(this.gameState.getAllPlayers().map((player, index) => [player.id, index]));
    return Object.entries(counts)
      .sort(([idA, a], [idB, b]) => b - a
        || (rosterOrder.get(idA) ?? Number.MAX_SAFE_INTEGER) - (rosterOrder.get(idB) ?? Number.MAX_SAFE_INTEGER)
        || idA.localeCompare(idB))
      .map(([playerId, count]) => `${this.name(playerId)}=${count}`)
      .join(", ");
  }

  private formatPlayerList(ids: readonly UUID[] | null | undefined): string {
    if (!ids || ids.length === 0) return "none";
    return ids.map((id) => this.name(id)).join(", ");
  }

  private allianceTermsForContext(terms: { name: string; memberIds: UUID[]; purpose: string; timebox: string | null }): PlayerAllianceContextTerms {
    return {
      name: terms.name,
      memberIds: [...terms.memberIds],
      memberNames: terms.memberIds.map((id) => this.name(id)),
      purpose: terms.purpose,
      timebox: terms.timebox,
    };
  }

  private consentMemberIdsForAllianceVersion(version: AllianceProposalVersion): UUID[] {
    return version.requiredConsentMemberIds ?? version.terms.memberIds;
  }

  private agentParticipatedInLineage(lineage: AllianceProposalLineage, agentId: UUID): boolean {
    for (const version of lineage.versions) {
      if (version.proposerId === agentId) return true;
      if (version.terms.memberIds.includes(agentId)) return true;
      if (this.consentMemberIdsForAllianceVersion(version).includes(agentId)) return true;
    }
    return Object.values(lineage.responsesByVersion).some((responses) => agentId in responses);
  }

  private allianceRecordVisibleToAgent(alliance: AllianceRecord, agentId: UUID): boolean {
    if (alliance.memberIds.includes(agentId)) return true;
    return alliance.lineageIds.some((lineageId) => {
      const lineage = this.gameState.getAllianceProposalLineage(lineageId);
      return lineage ? this.agentParticipatedInLineage(lineage, agentId) : false;
    });
  }

  /** Speech is authorized against the accepted session roster, never current membership. */
  private actorAuthorizedRecallEntries(agentId: UUID): TranscriptEntry[] {
    const schedules = this.gameState.getAllianceHuddleSchedules();
    const sessions = Object.values(this.gameState.getDomainProjection().allianceHuddleSessions);
    return this.logger.transcript.filter(entry => {
      if (entry.scope !== "huddle") return true;
      const context = entry.dialogueContext;
      const session = sessions.find(s => s.id === context?.sessionId);
      const schedule = schedules.find(s => s.id === context?.scheduleId && s.decision === "scheduled");
      if (!context || !schedule || context.sessionId !== huddleSessionId(schedule.id)
        || context.allianceId !== schedule.allianceId || context.window !== schedule.window
        || entry.round !== schedule.round || session && (session.scheduleId !== schedule.id || session.allianceId !== schedule.allianceId)) return false;
      const audience = session?.speakerIds ?? schedule.memberIds;
      return Boolean(context?.sessionId && audience?.includes(agentId) && entry.speakerPlayerId && audience.includes(entry.speakerPlayerId)
        && context.sessionAudiencePlayerIds?.length === audience.length
        && new Set(context.sessionAudiencePlayerIds).size === audience.length
        && context.sessionAudiencePlayerIds.every(id => audience.includes(id)));
    }).filter(entry => isActorAuthorizedDialogueCandidate(entry, agentId));
  }

  private actorRecallTranscriptAndEmbeddings(agentId: UUID): {
    transcript: TranscriptEntry[];
    embeddingsByLocalSequence: Map<number, readonly number[]>;
    canonicalToLocalSequence: Map<number, number>;
  } {
    const authorized = this.actorAuthorizedRecallEntries(agentId);
    const allowedEmbedded = this.actorAllowedEmbeddedSequences.get(agentId);
    const embeddingsByLocalSequence = new Map<number, readonly number[]>();
    const canonicalToLocalSequence = new Map<number, number>();
    // Actor-local references cannot reveal gaps caused by a foreign conversation.
    // Remap original canonical entrySequence embeddings onto the contiguous actor-local index.
    const transcript = authorized.map((entry, index) => {
      const localSequence = index + 1;
      if (entry.entrySequence !== undefined) {
        canonicalToLocalSequence.set(entry.entrySequence, localSequence);
        if (!allowedEmbedded || allowedEmbedded.has(entry.entrySequence)) {
          const vec = this.memoryEmbeddings.get(entry.entrySequence);
          if (vec) embeddingsByLocalSequence.set(localSequence, vec);
        }
      }
      return { ...entry, entrySequence: localSequence, timestamp: 0 };
    });
    return { transcript, embeddingsByLocalSequence, canonicalToLocalSequence };
  }

  private actorCanonicalEventsSnapshot(agentId: UUID): CanonicalGameEvent[] {
    const events = this.gameState.getCanonicalEvents();
    const resolvedFormats = new Map(
      events
        .filter(
          (event): event is Extract<CanonicalGameEvent, { type: "format.resolved" }> =>
            event.type === "format.resolved",
        )
        .map((event) => [`${event.round}:${event.payload.formatId}`, event.sequence] as const),
    );
    return events
      .filter((event) => this.canonicalEventVisibleToAgent(event, agentId, resolvedFormats))
      .map((event, index) => {
        if (event.type === "mingle.rooms_allocated") {
          return {
            ...event,
            sequence: index + 1,
            payload: {
              ...event.payload,
              rooms: event.payload.rooms
                .filter((room) => room.playerIds.includes(agentId))
                .map((room) => ({ ...room, playerIds: [...room.playerIds] })),
              excluded: event.payload.excluded.includes(agentId) ? [agentId] : [],
              lastSessionExcluded: event.payload.lastSessionExcluded.includes(agentId)
                ? [agentId]
                : [],
            },
          };
        }
        return { ...event, sequence: index + 1 };
      });
  }

  /**
   * Enrich actor-scoped `mingleInbox` messages with exact beat, room number, and room
   * occupant snapshot from committed transcript allocations so multi-beat room moves
   * never conflate prior-room quotes with the current room's shared history.
   */
  private buildMingleMessagesForAgent(agentId: UUID): MingleReceivedMessage[] {
    const rawInbox = this.mingleInbox.get(agentId) ?? [];
    if (rawInbox.length === 0) return [];

    const selfNameLower = this.name(agentId).trim().toLowerCase();
    const activeBeatByPhaseRound = new Map<
      string,
      { beat: number | undefined; participantsByRoomId: Map<number, string[]> }
    >();
    const candidates: Array<{
      round: number;
      from: string;
      text: string;
      beat?: number;
      roomId?: number;
      roomParticipants?: string[];
    }> = [];

    for (const entry of this.logger.transcript) {
      if (entry.roomMetadata?.rooms) {
        const participantsByRoomId = new Map<number, string[]>();
        let beat: number | undefined;
        for (const room of entry.roomMetadata.rooms) {
          if (beat === undefined && typeof room.beat === "number") beat = room.beat;
          participantsByRoomId.set(
            room.roomId,
            room.playerIds.map((id) => this.name(id)),
          );
        }
        activeBeatByPhaseRound.set(`${entry.round}:${entry.phase}`, {
          beat,
          participantsByRoomId,
        });
        continue;
      }
      if (entry.scope !== "mingle") continue;
      const isSelfSpeaker =
        entry.speakerPlayerId === agentId
        || entry.from.trim().toLowerCase() === selfNameLower;
      if (isSelfSpeaker) continue;
      const isRecipient = Array.isArray(entry.audiencePlayerIds)
        ? entry.audiencePlayerIds.includes(agentId)
        : Array.isArray(entry.to)
          && entry.to.some((recipient) => recipient.trim().toLowerCase() === selfNameLower);
      if (!isRecipient) continue;

      const roomId = entry.roomId ?? entry.dialogueContext?.roomId;
      const alloc = activeBeatByPhaseRound.get(`${entry.round}:${entry.phase}`);
      const roomParticipants =
        (roomId !== undefined ? alloc?.participantsByRoomId.get(roomId) : undefined)
        ?? (entry.speakerPlayerId && Array.isArray(entry.audiencePlayerIds)
          ? [
              this.name(entry.speakerPlayerId),
              ...entry.audiencePlayerIds.map((id) => this.name(id)),
            ]
          : undefined);

      candidates.push({
        round: entry.round,
        from: entry.from,
        text: entry.text,
        ...(alloc?.beat !== undefined && { beat: alloc.beat }),
        ...(roomId !== undefined && { roomId }),
        ...(roomParticipants && roomParticipants.length > 0 && { roomParticipants }),
      });
    }

    if (candidates.length === 0) {
      return rawInbox.map((msg) => ({ from: msg.from, text: msg.text }));
    }

    const latestRound = candidates.at(-1)!.round;
    const roundCandidates = candidates.filter((cand) => cand.round === latestRound);
    let cursor = 0;

    return rawInbox.map((msg) => {
      for (let i = cursor; i < roundCandidates.length; i += 1) {
        const cand = roundCandidates[i]!;
        if (cand.from === msg.from && cand.text === msg.text) {
          cursor = i + 1;
          return {
            from: msg.from,
            text: msg.text,
            ...(cand.beat !== undefined && { beat: cand.beat }),
            ...(cand.roomId !== undefined && { roomId: cand.roomId }),
            ...(cand.roomParticipants !== undefined && {
              roomParticipants: [...cand.roomParticipants],
            }),
          };
        }
      }
      return { from: msg.from, text: msg.text };
    });
  }

  private huddleRecallTranscript(agentId: UUID): TranscriptEntry[] {
    return this.actorRecallTranscriptAndEmbeddings(agentId).transcript;
  }

  private recentHuddleDialogue(agentId: UUID): Array<{ round: number; from: string; text: string }> {
    const attended = this.huddleRecallTranscript(agentId).filter(e => e.scope === "huddle" && e.speakerPlayerId && e.text.trim());
    const round = attended.at(-1)?.round;
    // Keep the latest attended round through subsequent decisions; older rounds remain retrievable.
    return attended.filter(e => e.round === round).map(e => ({ round: e.round, from: e.from, text: e.text }));
  }

  private compactHuddleOutcomesForActor(
    outcomeIds: readonly UUID[],
    outcomesById: Record<UUID, AllianceHuddleOutcome>,
    agentId: UUID,
  ): PlayerAllianceContext["activeAlliances"][number]["huddleOutcomes"] {
    return outcomeIds
      .map((id) => outcomesById[id])
      .filter((outcome): outcome is NonNullable<typeof outcome> => Boolean(outcome))
      // Authorization: immutable session participant snapshot only.
      .filter((outcome) => actorAuthorizedForHuddleOutcome(outcome, agentId))
      .map((outcome) => {
        const compact = toCompactAllianceHuddleOutcome(outcome);
        return {
          id: compact.id,
          round: compact.round,
          facts: structuredClone(compact.facts),
        };
      });
  }

  private buildAllianceContext(agentId: UUID): PlayerAllianceContext {
    const huddleOutcomes = this.gameState.getDomainProjection().allianceHuddleOutcomes;
    // Current members always see their alliance shell; outcomes are snapshot-gated.
    const memberAlliances = this.gameState.getAllianceRecords()
      .filter((alliance) => alliance.memberIds.includes(agentId))
      .map((alliance) => ({
        id: alliance.id,
        status: alliance.status,
        ...this.allianceTermsForContext(alliance),
        huddleOutcomes: this.compactHuddleOutcomesForActor(
          alliance.huddleOutcomeIds,
          huddleOutcomes,
          agentId,
        ),
      }));

    // Former participants (closed/archived/amended-off) still retain authorized
    // compact outcomes without depending on current membership.
    const memberAllianceIds = new Set(memberAlliances.map((alliance) => alliance.id));
    const retainedOutcomeAlliances = this.gameState.getAllianceRecords()
      .filter((alliance) => !memberAllianceIds.has(alliance.id))
      .map((alliance) => {
        const authorized = this.compactHuddleOutcomesForActor(
          alliance.huddleOutcomeIds,
          huddleOutcomes,
          agentId,
        );
        if (authorized.length === 0) return null;
        return {
          id: alliance.id,
          status: alliance.status,
          ...this.allianceTermsForContext(alliance),
          huddleOutcomes: authorized,
        };
      })
      .filter((alliance): alliance is NonNullable<typeof alliance> => alliance !== null);

    const proposals: PlayerAllianceContextProposal[] = [];
    for (const lineage of this.gameState.getAllianceProposalLineages()) {
      const currentVersion = lineage.versions.find((version) => version.versionId === lineage.currentVersionId);
      if (!currentVersion || !this.agentParticipatedInLineage(lineage, agentId)) continue;
      const responses = lineage.responsesByVersion[currentVersion.versionId] ?? {};
      proposals.push({
        lineageId: lineage.id,
        allianceId: lineage.allianceId,
        status: lineage.status,
        currentVersionId: currentVersion.versionId,
        currentTerms: this.allianceTermsForContext(currentVersion.terms),
        yourResponse: responses[agentId] ?? null,
      });
    }

    return {
      activeAlliances: [...memberAlliances, ...retainedOutcomeAlliances],
      openProposals: proposals.filter((proposal) => proposal.status === "open"),
      proposalHistory: proposals.filter((proposal) => proposal.status !== "open"),
    };
  }

  private decisionPhaseOrder(phase: Phase): number {
    switch (phase) {
      case Phase.MINGLE_I:
        return 5;
      case Phase.PRE_VOTE_HUDDLE:
        return 8;
      case Phase.VOTE:
        return 10;
      case Phase.MINGLE:
      case Phase.POST_VOTE_MINGLE:
        return 15;
      case Phase.POWER:
        return 20;
      case Phase.REVEAL:
        return 25;
      case Phase.PRE_COUNCIL_HUDDLE:
        return 28;
      case Phase.COUNCIL:
        return 30;
      case Phase.JURY_QUESTIONS:
        return 40;
      case Phase.JURY_VOTE:
        return 50;
      default:
        return 90;
    }
  }

  private latestResolvedEliminationName(): string | undefined {
    const events = this.gameState.getCanonicalEvents();
    for (let index = events.length - 1; index >= 0; index -= 1) {
      const event = events[index];
      if (!event) continue;
      switch (event.type) {
        case "player.eliminated":
          return event.payload.playerName;
        case "endgame.elimination_resolved":
        case "council.elimination_resolved":
          return this.name(event.payload.eliminated);
        case "power.candidates_resolved":
          if (event.payload.autoEliminated) return this.name(event.payload.autoEliminated);
          break;
        default:
          break;
      }
    }
    return undefined;
  }

  private formatCanonicalEvent(event: CanonicalGameEvent, agentId?: UUID): string {
    const prefix = `R${event.round}${event.phase ? `/${event.phase}` : ""}`;
    switch (event.type) {
      case "game.roster_initialized":
        return `${prefix}: Game roster: ${event.payload.players.map((p) => p.name).join(", ")}`;
      case "retrospective.started":
      case "retrospective.statement_recorded":
      case "retrospective.completed":
        // Dedicated postgame context uses the frozen dossier and exact speech prefix.
        return "";
      case "game.phase_entered":
        return `${prefix}: ${event.payload.phase} began with ${event.payload.remainingPlayers.map((p) => p.name).join(", ")} remaining.`;
      case "round.started":
        return `${prefix}: Round ${event.payload.round} started.`;
      case "shields.expired":
        return `${prefix}: Shields expired: ${this.formatPlayerList(event.payload.expiredPlayerIds)}.`;
      case "mingle.rooms_allocated": {
        if (event.payload.rooms.length === 0) {
          return `${prefix}: Open rooms were skipped.`;
        }
        if (!agentId) {
          return `${prefix}: Mingle rooms allocated (${event.payload.rooms.length} room records).`;
        }
        const beats = new Map<number, RoomAllocation[]>();
        for (const room of event.payload.rooms) {
          const beat = room.beat ?? 1;
          const list = beats.get(beat) ?? [];
          list.push(room);
          beats.set(beat, list);
        }
        const summaries: string[] = [];
        for (const [beat, beatRooms] of beats.entries()) {
          const ownRoom = beatRooms.find((room) => room.playerIds.includes(agentId));
          const otherCounts = beatRooms
            .filter((room) => room !== ownRoom)
            .map((room) => `Room ${room.roomId}=${room.playerIds.length}`)
            .join(", ");
          const beatLabel = beats.size > 1 ? `Beat ${beat} ` : "";
          if (ownRoom) {
            const others = ownRoom.playerIds.filter((id) => id !== agentId);
            const occupants =
              others.length > 0 ? `you, ${this.formatPlayerList(others)}` : "you (solo)";
            summaries.push(
              `${beatLabel}Room ${ownRoom.roomId}: ${occupants}${otherCounts ? ` (other room counts: ${otherCounts})` : ""}`,
            );
          } else if (otherCounts) {
            summaries.push(`${beatLabel}excluded (room counts: ${otherCounts})`);
          }
        }
        return `${prefix}: Your Mingle rooms: ${summaries.join(" | ")}.`;
      }
      case "visual.operation_recorded":
      case "visual.cue_recorded":
      case "mingle.coordination_receipt_recorded":
        // Private audit evidence is intentionally absent from player prompt context.
        return "";
      case "vote.cast":
        return event.payload.exposeTarget
          ? `${prefix}: ${this.name(event.payload.voterId)} voted empower=${this.name(event.payload.empowerTarget)}, expose=${this.name(event.payload.exposeTarget)}.`
          : `${prefix}: ${this.name(event.payload.voterId)} voted empower=${this.name(event.payload.empowerTarget)}.`;
      case "vote.empower_tally_resolved":
        return `${prefix}: Empower tally resolved: ${this.name(event.payload.empowered)} by ${event.payload.method}; counts ${this.formatCounts(event.payload.counts)}${event.payload.tied ? `; tied ${this.formatPlayerList(event.payload.tied)}` : ""}.`;
      case "vote.empower_revote_cast":
        return `${prefix}: ${this.name(event.payload.voterId)} re-voted empower=${this.name(event.payload.target)}.`;
      case "vote.empower_vote_cleared":
        return `${prefix}: ${this.name(event.payload.voterId)}'s initial empower vote was cleared for re-vote.`;
      case "vote.empowered_set":
        return `${prefix}: Empowered player set to ${this.name(event.payload.empowered)} by ${event.payload.method}.`;
      case "format.menu_offered":
        return `${prefix}: ${this.name(event.payload.empoweredId)} was offered ${event.payload.offeredFormatIds.map(displayNameForFormat).join(" vs ")}.`;
      case "format.selected":
        return `${prefix}: ${this.name(event.payload.empoweredId)} locked format ${displayNameForFormat(event.payload.formatId)}.`;
      case "format.two_names_setup":
        return `${prefix}: ${this.name(event.payload.empoweredId)} nominated ${this.formatPlayerList(event.payload.initialNomineeIds)}; Override belongs to ${this.name(event.payload.overrideHolderId)}.`;
      case "format.two_names_mingle_completed":
        return `${prefix}: Two Names ${event.payload.window} Mingle completed with ${this.formatPlayerList(event.payload.finalistPlayerIds)} named.`;
      case "format.two_names_override_declined":
        return `${prefix}: ${this.name(event.payload.overrideHolderId)} declined Override; ${this.formatPlayerList(event.payload.finalistPlayerIds)} remain named.`;
      case "format.two_names_override_used":
        return `${prefix}: ${this.name(event.payload.overrideHolderId)} used Override to remove ${this.name(event.payload.removedNomineeId)}.`;
      case "format.two_names_replacement_named":
        return `${prefix}: ${this.name(event.payload.empoweredId)} named ${this.name(event.payload.replacementNomineeId)} as the replacement; finalists are ${this.formatPlayerList(event.payload.finalistPlayerIds)}.`;
      case "format.two_names_plea_recorded":
        return event.payload.status === "accepted"
          ? `${prefix}: ${this.name(event.payload.speakerId)} made a Two Names plea: "${event.payload.text}"`
          : `${prefix}: ${this.name(event.payload.speakerId)} submitted no Two Names plea.`;
      case "format.ballot_cast": {
        const polarity = event.payload.polarity === "save" ? "SAVE" : "EXIT";
        const target = this.name(event.payload.targetId);
        return `${prefix}: Your format ballot: ${polarity} → ${target} (sealed).`;
      }
      case "format.ballot_forfeited":
        return `${prefix}: ${this.name(event.payload.voterId)} forfeited their Restricted History ballot because no legal target remained.`;
      case "format.safety_bounce_started":
        return `${prefix}: Safety Bounce started by ${this.name(event.payload.starterId)} (SAFE).`;
      case "format.safety_bounce_pointer":
        return `${prefix}: ${this.name(event.payload.actorId)} pointed to ${this.name(event.payload.targetId)} (${event.payload.classification}).`;
      case "format.resolved":
        return `${prefix}: ${displayNameForFormat(event.payload.formatId)} resolved; ${this.name(event.payload.eliminatedId)} exited (${event.payload.resolutionKind}).`;
      case "power.action_set":
        return `${prefix}: Power action: ${event.payload.action.action === "eliminate" ? "exit" : event.payload.action.action}${event.payload.action.action === "pass" ? "" : ` -> ${this.name(event.payload.action.target)}`}.`;
      case "power.candidates_resolved":
        return `${prefix}: Power resolved candidates=${event.payload.candidates ? this.formatPlayerList(event.payload.candidates) : "none"}; shield granted=${this.name(event.payload.shieldGranted)}; automatic exit=${this.name(event.payload.autoEliminated)}; expose scores ${this.formatCounts(event.payload.exposeScores)}.`;
      case "alliance.proposal_submitted":
        return `${prefix}: Alliance proposal submitted for ${event.payload.lineage.versions[0]?.terms.name ?? event.payload.lineage.allianceId}.`;
      case "alliance.response_recorded":
        return `${prefix}: ${this.name(event.payload.playerId)} responded ${event.payload.response} to alliance proposal ${event.payload.lineage.versions.find((version) => version.versionId === event.payload.versionId)?.terms.name ?? event.payload.lineage.allianceId}.`;
      case "alliance.counter_submitted":
        return `${prefix}: Alliance counter submitted for ${event.payload.lineage.versions.find((version) => version.versionId === event.payload.lineage.currentVersionId)?.terms.name ?? event.payload.lineage.allianceId}.`;
      case "alliance.activated":
        return `${prefix}: Alliance activated: ${event.payload.alliance.name} with ${this.formatPlayerList(event.payload.alliance.memberIds)}.`;
      case "alliance.amendment_resolved":
        return `${prefix}: Alliance amended: ${event.payload.alliance.name} with ${this.formatPlayerList(event.payload.alliance.memberIds)}.`;
      case "alliance.proposal_expired":
        return `${prefix}: Alliance proposal expired for ${event.payload.lineage.versions.find((version) => version.versionId === event.payload.lineage.currentVersionId)?.terms.name ?? event.payload.lineage.allianceId}.`;
      case "alliance.closed":
        return `${prefix}: Alliance closed: ${event.payload.alliance.name}${event.payload.alliance.closedReason ? ` (${event.payload.alliance.closedReason})` : ""}.`;
      case "alliance.archived":
        return `${prefix}: Alliance archived: ${event.payload.alliance.name}${event.payload.alliance.archivedReason ? ` (${event.payload.alliance.archivedReason})` : ""}.`;
      case "alliance.huddle_scheduled":
        return `${prefix}: Alliance huddle scheduled for ${event.payload.schedule.allianceId} in ${event.payload.schedule.window}: ${event.payload.schedule.rationale}`;
      case "alliance.huddle_skipped":
        return `${prefix}: Alliance huddle skipped for ${event.payload.schedule.allianceId} in ${event.payload.schedule.window}: ${event.payload.schedule.rationale}`;
      case "alliance.huddle_completed":
        return `${prefix}: Alliance huddle completed for ${event.payload.session.allianceId} in ${event.payload.session.window}.`;
      case "alliance.huddle_outcome_recorded":
        return `${prefix}: Alliance huddle outcome recorded for ${event.payload.alliance?.name ?? event.payload.outcome.allianceId}: ${event.payloadVersion === 2 ? event.payload.outcome.facts.length : 0} structured facts.`;
      case "council.vote_cast":
        return `${prefix}: ${this.name(event.payload.voterId)} voted at Council for ${this.name(event.payload.target)} to exit.`;
      case "council.elimination_resolved":
        return `${prefix}: Council resolved: candidates ${this.formatPlayerList(event.payload.candidates)}; votes ${this.formatVoteMap(event.payload.tally.votes)}; ${this.name(event.payload.eliminated)} exited by ${event.payload.method}.`;
      case "player.last_message_recorded":
      case "player.elimination_message_recorded":
        return `${prefix}: ${this.name(event.payload.playerId)} gave final words: "${event.payload.message}"`;
      case "player.eliminated":
        return `${prefix}: ${event.payload.playerName} exited the game.`;
      case "endgame.stage_set":
        return `${prefix}: Endgame stage set to ${event.payload.stage}; last regular empowered=${this.name(event.payload.lastEmpoweredFromRegularRounds)}.`;
      case "endgame.elimination_vote_cast":
        return `${prefix}: ${this.name(event.payload.voterId)} voted for ${this.name(event.payload.target)} to exit.`;
      case "endgame.elimination_resolved":
        return `${prefix}: ${event.payload.stage ?? "endgame"} exit resolved: votes ${this.formatVoteMap(event.payload.tally.votes)}${event.payload.juryTiebreakerVotes ? `; jury tiebreaker ${this.formatVoteMap(event.payload.juryTiebreakerVotes)}` : ""}; ${this.name(event.payload.eliminated)} exited by ${event.payload.method}.`;
      case "jury.vote_cast":
        return `${prefix}: Juror ${this.name(event.payload.jurorId)} voted for finalist ${this.name(event.payload.finalistId)}.`;
      case "jury.winner_determined":
        return `${prefix}: Jury winner determined: ${this.name(event.payload.winnerId)} by ${event.payload.method}; counts ${event.payload.voteCounts.map((count) => `${count.name}=${count.votes}`).join(", ")}.`;
      case "judgment.speech_recorded": {
        const speaker = this.name(event.payload.playerId);
        const kindLabel = event.payload.speechKind.replaceAll("_", " ");
        const addressee = event.payload.addresseeId
          ? ` to ${this.name(event.payload.addresseeId)}`
          : "";
        return `${prefix}: ${speaker} ${kindLabel}${addressee}: "${event.payload.text}"`;
      }
      case "endgame.speech_recorded": {
        const speaker = this.name(event.payload.playerId);
        const kindLabel = event.payload.speechKind.replaceAll("_", " ");
        const target = event.payload.targetId
          ? ` targeting ${this.name(event.payload.targetId)}`
          : "";
        const counterpart = event.payload.counterpartId
          ? ` re ${this.name(event.payload.counterpartId)}`
          : "";
        return `${prefix}: ${speaker} ${kindLabel}${target}${counterpart}: "${event.payload.text}"`;
      }
      case "round.result_recorded":
        return `${prefix}: Round result recorded: empowered=${this.name(event.payload.result.empoweredId)}, candidates=${this.formatPlayerList(event.payload.result.candidates)}, power=${event.payload.result.powerAction === "eliminate" ? "exit" : event.payload.result.powerAction}, shield granted=${this.name(event.payload.result.shieldGranted)}, exited=${this.name(event.payload.result.eliminated)}.`;
    }
  }

  private canonicalEventVisibleToAgent(
    event: CanonicalGameEvent,
    agentId: UUID,
    resolvedFormats?: ReadonlyMap<string, number>,
  ): boolean {
    switch (event.type) {
      case "format.ballot_cast":
      case "format.ballot_forfeited":
        return event.payload.voterId === agentId
          || this.formatBallotIsResolved(event, resolvedFormats);
      case "alliance.proposal_submitted":
      case "alliance.response_recorded":
      case "alliance.counter_submitted":
      case "alliance.proposal_expired":
        return this.agentParticipatedInLineage(event.payload.lineage, agentId);
      case "alliance.activated":
      case "alliance.amendment_resolved":
        return this.allianceRecordVisibleToAgent(event.payload.alliance, agentId)
          || this.agentParticipatedInLineage(event.payload.lineage, agentId);
      case "alliance.closed":
      case "alliance.archived":
        return this.allianceRecordVisibleToAgent(event.payload.alliance, agentId);
      case "alliance.huddle_scheduled":
      case "alliance.huddle_skipped":
      case "alliance.huddle_completed":
        return false;
      case "alliance.huddle_outcome_recorded": {
        const outcome = this.gameState.getDomainProjection()
          .allianceHuddleOutcomes[event.payload.outcome.id];
        return outcome ? actorAuthorizedForHuddleOutcome(outcome, agentId) : false;
      }
      default:
        return true;
    }
  }

  private buildGameEventRecord(agentId: UUID): string[] {
    const events = this.gameState.getCanonicalEvents();
    const resolvedFormats = new Map(
      events
        .filter(
          (event): event is Extract<CanonicalGameEvent, { type: "format.resolved" }> =>
            event.type === "format.resolved",
        )
        .map((event) => [`${event.round}:${event.payload.formatId}`, event.sequence] as const),
    );
    const records: string[] = [];
    for (const event of events) {
      if (!this.canonicalEventVisibleToAgent(event, agentId, resolvedFormats)) continue;
      if (
        (event.type === "format.ballot_cast" || event.type === "format.ballot_forfeited")
        && this.formatBallotIsResolved(event, resolvedFormats)
      ) {
        continue;
      }
      records.push(this.formatCanonicalEvent(event, agentId));
      if (event.type === "format.resolved") {
        records.push(...this.resolvedFormatBallotRecords(events, event));
      }
    }
    return records;
  }

  private formatBallotIsResolved(
    ballot: Extract<
      CanonicalGameEvent,
      { type: "format.ballot_cast" | "format.ballot_forfeited" }
    >,
    resolvedFormats?: ReadonlyMap<string, number>,
  ): boolean {
    if (resolvedFormats) {
      const resolutionSequence = resolvedFormats.get(
        `${ballot.round}:${ballot.payload.formatId}`,
      );
      return resolutionSequence !== undefined && resolutionSequence > ballot.sequence;
    }
    return this.gameState.getCanonicalEvents().some(
      (event) =>
        event.type === "format.resolved"
        && event.round === ballot.round
        && event.sequence > ballot.sequence
        && event.payload.formatId === ballot.payload.formatId,
    );
  }

  private resolvedFormatBallotRecords(
    events: readonly CanonicalGameEvent[],
    resolved: Extract<CanonicalGameEvent, { type: "format.resolved" }>,
  ): string[] {
    const roster = events.find((event) => event.type === "game.roster_initialized");
    if (!roster || roster.type !== "game.roster_initialized") return [];
    const eliminatedBeforeRound = new Set(
      events
        .filter(
          (event): event is Extract<CanonicalGameEvent, { type: "player.eliminated" }> =>
            event.type === "player.eliminated"
            && event.payload.eliminatedRound < resolved.round,
        )
        .map((event) => event.payload.playerId),
    );
    const presentation = projectFormatBallotPresentation({
      events,
      round: resolved.round,
      eligibleVoterIds: roster.payload.players
        .map((player) => player.id)
        .filter((playerId) => !eliminatedBeforeRound.has(playerId)),
    });
    if (presentation.status !== "revealed") return [];
    const prefix = `R${resolved.round}${resolved.phase ? `/${resolved.phase}` : ""}`;
    return presentation.rollCall.map((entry) => {
      if (entry.targetId === null) {
        return `${prefix}: ${this.name(entry.voterId)} forfeited their Restricted History ballot (no legal target).`;
      }
      const polarity = entry.polarity === "save" ? "SAVE" : "EXIT";
      return `${prefix}: ${this.name(entry.voterId)} format ballot: ${polarity} → ${this.name(entry.targetId)}.`;
    });
  }

  private buildPublicTranscriptContext(): PublicTranscriptContextEntry[] {
    return this.logger.transcript
      .filter((entry) =>
        (entry.scope === "public" || entry.scope === "system")
        && entry.dialogueKind !== "house_summary"
        && !entry.dialogueContext?.diaryHighlight,
      )
      .map((entry) => ({
        round: entry.round,
        phase: entry.phase,
        from: entry.from,
        text: entry.text,
      }));
  }

  private buildJudgmentQuestionHistory(): JudgmentQuestionHistoryEntry[] {
    const history: Array<{
      jurorId: UUID;
      finalistId: UUID;
      entry: JudgmentQuestionHistoryEntry;
    }> = [];

    for (const event of this.gameState.getCanonicalEvents()) {
      if (event.type !== "judgment.speech_recorded") continue;
      const { speechKind, playerId, addresseeId, text } = event.payload;
      if (!addresseeId) continue;

      if (speechKind === "jury_question") {
        history.push({
          jurorId: playerId,
          finalistId: addresseeId,
          entry: {
            jurorName: this.name(playerId),
            finalistName: this.name(addresseeId),
            question: text,
          },
        });
        continue;
      }

      if (speechKind !== "jury_answer") continue;
      for (let index = history.length - 1; index >= 0; index -= 1) {
        const item = history[index];
        if (
          item
          && item.jurorId === addresseeId
          && item.finalistId === playerId
          && item.entry.answer == null
        ) {
          item.entry.answer = text;
          break;
        }
      }
    }

    return history.map(({ entry }) => entry);
  }

  private buildRecentDecisionHistory(agentId: UUID): RecentDecisionContextEntry[] {
    const decisions: RecentDecisionContextEntry[] = [];
    const councilResolvedByRound = new Map<number, Extract<CanonicalGameEvent, { type: "council.elimination_resolved" }>>();

    for (const event of this.gameState.getCanonicalEvents()) {
      if (event.type === "council.elimination_resolved") {
        councilResolvedByRound.set(event.round, event);
      }
    }

    for (const event of this.gameState.getCanonicalEvents()) {
      switch (event.type) {
        case "vote.cast":
          if (event.payload.voterId === agentId) {
            decisions.push({
              round: event.round,
              phase: Phase.VOTE,
              label: "Standard Vote",
              detail: event.payload.exposeTarget
                ? `Your standard Vote in Round ${event.round}: empowered ${this.name(event.payload.empowerTarget)}, exposed ${this.name(event.payload.exposeTarget)}.`
                : `Your standard Vote in Round ${event.round}: empowered ${this.name(event.payload.empowerTarget)}.`,
            });
          }
          break;
        case "vote.empower_revote_cast":
          if (event.payload.voterId === agentId) {
            decisions.push({
              round: event.round,
              phase: Phase.VOTE,
              label: "Empower Revote",
              detail: `Your empower revote in Round ${event.round}: ${this.name(event.payload.target)}.`,
            });
          }
          break;
        case "power.action_set":
          if (event.sourcePointers.some((pointer) => pointer.actorId === agentId)) {
            decisions.push({
              round: event.round,
              phase: Phase.POWER,
              label: "Power Action",
              detail: `Your Power action in Round ${event.round}: ${event.payload.action.action === "eliminate" ? "exit" : event.payload.action.action}${event.payload.action.action === "pass" ? "" : ` -> ${this.name(event.payload.action.target)}`}.`,
            });
          }
          break;
        case "council.vote_cast":
          if (event.payload.voterId === agentId) {
            const resolved = councilResolvedByRound.get(event.round);
            const isEmpoweredTiebreaker = resolved?.payload.empoweredId === agentId
              || (event.round === this.gameState.round && this.gameState.empoweredId === agentId);
            const timing = event.round === this.gameState.round ? "this round" : `in Round ${event.round}`;
            decisions.push({
              round: event.round,
              phase: Phase.COUNCIL,
              label: isEmpoweredTiebreaker ? "Council Tiebreaker" : "Council Vote",
              detail: isEmpoweredTiebreaker
                ? `Your Council tiebreaker ${timing}: ${this.name(event.payload.target)}. You were empowered; this counts only if the Council vote ties.`
                : `Your Council vote ${timing}: ${this.name(event.payload.target)}.`,
            });
          }
          break;
        case "endgame.elimination_vote_cast":
          if (event.payload.voterId === agentId) {
            decisions.push({
              round: event.round,
              phase: event.phase ?? Phase.VOTE,
              label: "Endgame Exit Vote",
              detail: `Your endgame direct exit vote in Round ${event.round}: ${this.name(event.payload.target)}. This was not empower/expose.`,
            });
          }
          break;
        case "jury.vote_cast":
          if (event.payload.jurorId === agentId) {
            decisions.push({
              round: event.round,
              phase: Phase.JURY_VOTE,
              label: "Jury Vote",
              detail: `Your jury vote: ${this.name(event.payload.finalistId)} to win.`,
            });
          }
          break;
        case "judgment.speech_recorded":
          if (
            event.payload.playerId === agentId
            && event.payload.addresseeId
            && event.payload.speechKind === "jury_question"
          ) {
            decisions.push({
              round: event.round,
              phase: Phase.JURY_QUESTIONS,
              label: "Judgment Question",
              detail: `Your Judgment question to ${this.name(event.payload.addresseeId)}: "${event.payload.text}"`,
            });
          } else if (
            event.payload.playerId === agentId
            && event.payload.addresseeId
            && event.payload.speechKind === "jury_answer"
          ) {
            decisions.push({
              round: event.round,
              phase: Phase.JURY_QUESTIONS,
              label: "Judgment Answer",
              detail: `Your Judgment answer to ${this.name(event.payload.addresseeId)}: "${event.payload.text}"`,
            });
          }
          break;
        default:
          break;
      }
    }

    for (const resolved of councilResolvedByRound.values()) {
      if (!resolved.payload.candidates.includes(agentId)) continue;
      decisions.push({
        round: resolved.round,
        phase: Phase.COUNCIL,
        label: "Council Candidate",
        detail: `You were a Council candidate this round and did not cast a Council vote. Candidates: ${this.formatPlayerList(resolved.payload.candidates)}; exited: ${this.name(resolved.payload.eliminated)}.`,
      });
    }

    for (const resolved of councilResolvedByRound.values()) {
      if (
        resolved.payload.empoweredId !== agentId ||
        resolved.payload.method !== "plurality" ||
        resolved.payload.candidates.includes(agentId) ||
        resolved.payload.tally.votes[agentId]
      ) {
        continue;
      }
      decisions.push({
        round: resolved.round,
        phase: Phase.COUNCIL,
        label: "Council Tiebreak Not Needed",
        detail: `You were empowered in Round ${resolved.round}, but the Council vote resolved by plurality. You did not cast a tiebreaker; exited: ${this.name(resolved.payload.eliminated)}.`,
      });
    }

    const currentCandidates = this.gameState.councilCandidates;
    if (
      currentCandidates?.includes(agentId) &&
      !decisions.some((decision) => decision.round === this.gameState.round && decision.label === "Council Candidate")
    ) {
      decisions.push({
        round: this.gameState.round,
        phase: Phase.COUNCIL,
        label: "Council Candidate",
        detail: `You are a Council candidate this round and do not cast a Council vote. Candidates: ${this.formatPlayerList(currentCandidates)}.`,
      });
    }

    return decisions
      .sort((a, b) => a.round - b.round || this.decisionPhaseOrder(a.phase) - this.decisionPhaseOrder(b.phase))
      .slice(-12);
  }

  private buildRestrictedHistoryLegality(
    agentId: UUID,
    formatPressure: FormatPressureProjection | undefined,
  ): PhaseContext["restrictedHistoryLegality"] {
    if (formatPressure?.selectedFormat !== "restricted_history") return undefined;

    const history: HistoricalFormatBallot[] = this.gameState.getCanonicalEvents().flatMap((event) =>
      event.type === "format.ballot_cast"
        ? [{
            round: event.round,
            voterId: event.payload.voterId,
            targetId: event.payload.targetId,
            polarity: event.payload.polarity,
          }]
        : []
    );
    const aliveIds = this.gameState.getAlivePlayers().map((player) => player.id);
    const priorTargetIds = restrictedHistoryPriorTargetIds(
      agentId,
      this.gameState.round,
      history,
    );
    const legalTargetIds = restrictedHistoryLegalTargets(
      agentId,
      aliveIds,
      this.gameState.round,
      history,
    );

    return {
      priorTargetIds,
      priorTargetNames: priorTargetIds.map((id) => this.name(id)),
      legalTargetIds,
      legalTargetNames: legalTargetIds.map((id) => this.name(id)),
    };
  }

  private buildTwoNamesBoard(
    agentId: UUID,
    phase: Phase,
    pendingRemoval?: UUID,
  ): PhaseContext["twoNamesBoard"] {
    if (this.gameState.endgameStage) return undefined;
    const events = this.gameState.getCanonicalEvents();
    const round = this.gameState.round;
    const selection = events.find((event) => event.round === round
      && event.type === "format.selected" && event.payload.formatId === "two_names");
    if (!selection) return undefined;
    const roster = events.find((event) => event.type === "game.roster_initialized");
    if (!roster || roster.type !== "game.roster_initialized") throw new Error("Two Names context requires canonical roster");
    const livingIds = roster.payload.players.map((player) => player.id).filter((id) =>
      !events.some((event) => event.sequence < selection.sequence
        && event.type === "player.eliminated" && event.payload.playerId === id));
    const board = projectTwoNamesRound(events, round, livingIds)!;
    if (board.stage === "resolved") return undefined;
    if (!board.initialNomineeIds && (agentId !== board.empoweredId || phase !== Phase.FORMAT_PICK)) {
      throw new Error("Two Names context requires recorded nominees outside the Empowered initial nomination decision");
    }
    if (pendingRemoval && (!board.initialNomineeIds?.includes(pendingRemoval)
      || board.overrideAction !== null || agentId !== board.empoweredId
      || phase !== Phase.FORMAT_MINGLE || board.stage !== "initial_mingle_complete")) {
      throw new Error("Invalid pending Two Names replacement context");
    }
    const pair = board.finalistPlayerIds ?? board.initialNomineeIds;
    return {
      empoweredId: board.empoweredId,
      initialNomineeIds: board.initialNomineeIds,
      currentNomineeIds: pendingRemoval ? pair!.filter((id) => id !== pendingRemoval) : pair ?? [],
      overrideHolderId: board.overrideHolderId,
      overrideAction: board.overrideAction,
      removedNomineeId: pendingRemoval ?? board.removedNomineeId,
      replacementNomineeId: board.replacementNomineeId,
      replacementPending: pendingRemoval !== undefined,
      pairFinal: board.finalistPlayerIds !== null,
      eligibleVoterIds: pair && !pendingRemoval
        ? twoNamesOrdinaryVoterIds(livingIds, board.empoweredId, pair) : [],
    };
  }

  /**
   * Phase-invariant passive-recall inputs safe to read at any turn boundary
   * (including intermediate format stages such as Two Names before initial nominees).
   */
  buildPassiveRecallContextInputs(agentId: UUID): {
    empoweredId: UUID | undefined;
    councilCandidates: UUID[] | undefined;
    allianceContext: PlayerAllianceContext;
    mingleMessages: MingleReceivedMessage[];
    publicTranscriptContext: PublicTranscriptContextEntry[];
  } {
    return {
      empoweredId: this.gameState.empoweredId ?? undefined,
      councilCandidates: this.gameState.councilCandidates ?? undefined,
      allianceContext: this.buildAllianceContext(agentId),
      mingleMessages: this.buildMingleMessagesForAgent(agentId),
      publicTranscriptContext: this.buildPublicTranscriptContext(),
    };
  }

  buildPhaseContext(
    agentId: UUID,
    phase: Phase,
    extra?: PhaseContextBuildExtra,
    isEliminated?: boolean,
    roomInfo?: PhaseContextRoomInfo,
  ): PhaseContext {
    const player = this.gameState.getPlayer(agentId)!;
    const providerCallBoundaryEventSequence =
      (this.gameState.getCanonicalEvents().at(-1)?.sequence ?? 0) + 1;

    const roomAllocations = roomInfo?.includeRoomAllocations && this.currentRoomAllocations.length > 0
      ? this.currentRoomAllocations.map((r) => ({
          roomId: r.roomId,
          beat: r.beat,
          playerIds: [...r.playerIds],
          playerNames: r.playerIds.map((id) => this.gameState.getPlayerName(id)),
        }))
      : undefined;
    const formatPressure = extra && "formatPressure" in extra
      ? extra.formatPressure ?? undefined
      : this.currentFormatPressure ?? undefined;
    const resolvedFormat = phase === Phase.DIARY_ROOM && !this.gameState.endgameStage
      ? this.gameState.getCanonicalEvents().find((event) => event.type === "format.resolved" && event.round === this.gameState.round)
      : undefined;

    return {
      gameId: this.gameState.gameId,
      round: this.gameState.round,
      phase,
      providerCallBoundaryEventSequence,
      selfId: agentId,
      selfName: player.name,
      alivePlayers: this.gameState.getAlivePlayers().map((p) => ({ id: p.id, name: p.name, shielded: p.shielded })),
      publicMessages: [...this.logger.publicMessages],
      mingleMessages: this.buildMingleMessagesForAgent(agentId),
      recentHuddleDialogue: this.recentHuddleDialogue(agentId),
      empoweredId: extra?.empoweredId ?? this.gameState.empoweredId ?? undefined,
      councilCandidates: extra && "councilCandidates" in extra
        ? extra.councilCandidates
        : this.gameState.councilCandidates ?? undefined,
      postVotePressure: extra && "postVotePressure" in extra
        ? extra.postVotePressure ?? undefined
        : this.currentPostVotePressure ?? undefined,
      formatPressure,
      resolvedRoundFormatId: resolvedFormat?.type === "format.resolved" ? resolvedFormat.payload.formatId : undefined,
      twoNamesBoard: this.buildTwoNamesBoard(agentId, phase, extra?.twoNamesReplacementRemovedId),
      restrictedHistoryLegality: this.buildRestrictedHistoryLegality(agentId, formatPressure),
      revealedVoteLedger: this.revealedVoteLedger.map((entry) => ({ ...entry })),
      completedRoundDigests: compileCompletedRoundDigests({
        events: this.gameState.getCanonicalEvents(),
        transcript: this.logger.transcript,
        selfId: agentId,
        currentRound: this.gameState.round,
      }),
      gameEventRecord: this.buildGameEventRecord(agentId),
      publicTranscriptContext: this.buildPublicTranscriptContext(),
      judgmentQuestionHistory: this.buildJudgmentQuestionHistory(),
      recentDecisions: this.buildRecentDecisionHistory(agentId),
      allianceContext: this.buildAllianceContext(agentId),
      latestEliminatedPlayerName: this.latestResolvedEliminationName(),
      roomCount: roomInfo?.roomCount,
      roomCounts: roomInfo?.roomCounts ?? (this.currentRoomCounts.length > 0 ? [...this.currentRoomCounts] : undefined),
      currentRoomId: roomInfo?.currentRoomId,
      roomAllocations,
      roomMates: roomInfo?.roomMates,
      mingleIntent: roomInfo?.mingleIntent,
      ...(roomInfo?.mingleBeat !== undefined && { mingleBeat: roomInfo.mingleBeat }),
      ...(roomInfo?.mingleTotalBeats !== undefined && {
        mingleTotalBeats: roomInfo.mingleTotalBeats,
      }),
      endgameStage: this.gameState.endgameStage ?? undefined,
      jury: this.gameState.jury.length > 0 ? [...this.getActiveJury()] : undefined,
      finalists: (() => {
        const alivePlayers = this.gameState.getAlivePlayers();
        if (alivePlayers.length !== 2) return undefined;
        const f0 = alivePlayers[0];
        const f1 = alivePlayers[1];
        if (!f0 || !f1) return undefined;
        return [f0.id, f1.id] as [UUID, UUID];
      })(),
      isEliminated: isEliminated ?? false,
      eliminationContext: extra?.eliminationContext,
    };
  }

  buildEliminationMessageContext(
    agentId: UUID,
    phase: Phase,
    eliminationContext: EliminationContext,
  ): PhaseContext {
    const player = this.gameState.getPlayer(agentId);
    if (!player) {
      throw new Error(`Expected eliminated player ${agentId} to exist`);
    }

    return {
      gameId: this.gameState.gameId,
      round: this.gameState.round,
      phase,
      selfId: agentId,
      selfName: player.name,
      alivePlayers: this.gameState.getAlivePlayers().map((alivePlayer) => ({
        id: alivePlayer.id,
        name: alivePlayer.name,
        shielded: alivePlayer.shielded,
      })),
      publicMessages: this.logger.publicMessages.slice(-8).map((entry) => ({ ...entry })),
      mingleMessages: [],
      isEliminated: true,
      eliminationContext,
    };
  }

  /**
   * Build PhaseContext and attach a compiled Recall Plan for one agent call (U3/U4).
   * Defaults to ordinary_speech (no historical archive). Live prompts render from the plan lanes.
   */
  buildPhaseContextForAgentCall(params: {
    agentId: UUID;
    phase: Phase;
    promptClass?: RecallPromptClass;
    continuity?: RecallContinuitySnapshot;
    extra?: PhaseContextBuildExtra;
    isEliminated?: boolean;
    roomInfo?: PhaseContextRoomInfo;
    /** When provided, skip buildPhaseContext and attach plan onto this base. */
    phaseContext?: PhaseContext;
  }): PhaseContext {
    const promptClass = params.promptClass ?? "ordinary_speech";
    const continuity = params.continuity ?? emptyRecallContinuitySnapshot();
    const base =
      params.phaseContext ??
      this.buildPhaseContext(
        params.agentId,
        params.phase,
        params.extra,
        params.isEliminated,
        params.roomInfo,
      );
    const plan = this.compileRecallPlan({
      agentId: params.agentId,
      promptClass,
      continuity,
      phase: params.phase,
      phaseContext: base,
    });
    const { transcript, embeddingsByLocalSequence, canonicalToLocalSequence } =
      this.actorRecallTranscriptAndEmbeddings(params.agentId);
    if (this.privateRecallSelectionSink) {
      this.privateRecallSelectionSink({
        actorId: params.agentId,
        promptClass,
        explanation: explainRecallPlanSelectionForPlan({
          actorId: params.agentId,
          promptClass,
          continuity,
          phaseContext: base,
          transcript,
          ...(embeddingsByLocalSequence.size > 0 && {
            embeddingsBySequence: embeddingsByLocalSequence,
          }),
          ...(this.actorQueryEmbeddings.has(params.agentId) && {
            queryEmbedding: this.actorQueryEmbeddings.get(params.agentId),
          }),
        }, plan),
        laneSummary: {
          protectedCount: plan.receipt.selectedLaneCounts.protected,
          hotCount: plan.receipt.selectedLaneCounts.hot,
          authorizedHistoryCount: plan.receipt.eventBoundary.authorizedCandidateCount,
          selectedHistoryCount: plan.receipt.selectedLaneCounts.history,
        },
        budget: {
          envelopeChars: plan.budget.envelopeChars,
          historyBudgetChars: plan.budget.historyBudgetChars,
          protectedChars: plan.budget.protectedChars,
          hotChars: plan.budget.hotChars,
          historyChars: plan.budget.historyChars,
        },
      });
    }
    if (canonicalToLocalSequence.size > 0) {
      attachSeatCanonicalToLocalSequence(transcript, canonicalToLocalSequence);
    }
    return {
      ...base,
      recallPromptClass: promptClass,
      recallPlan: plan,
      seatAuthorizedTranscript: transcript,
      canonicalEventsSnapshot: this.actorCanonicalEventsSnapshot(params.agentId),
      ...(embeddingsByLocalSequence.size > 0 && {
        seatMemoryEmbeddings: embeddingsByLocalSequence,
      }),
    };
  }

  /**
   * Compile a deterministic authorization-safe Recall Plan for one agent call.
   * Uses process-local selected-reference cache keyed by actor + class + evidence boundary.
   */
  compileRecallPlan(params: {
    agentId: UUID;
    promptClass: RecallPromptClass;
    continuity: RecallContinuitySnapshot;
    phase: Phase;
    extra?: PhaseContextBuildExtra;
    isEliminated?: boolean;
    roomInfo?: PhaseContextRoomInfo;
    /** Optional pre-built phase context; when omitted, built from current state. */
    phaseContext?: PhaseContext;
  }): RecallPlan {
    const phaseContext = params.phaseContext ?? this.buildPhaseContext(
      params.agentId,
      params.phase,
      params.extra,
      params.isEliminated,
      params.roomInfo,
    );
    const { transcript, embeddingsByLocalSequence } =
      this.actorRecallTranscriptAndEmbeddings(params.agentId);
    const boundaryKey = buildRecallEvidenceBoundaryKey({
      actorId: params.agentId,
      promptClass: params.promptClass,
      continuity: params.continuity,
      phaseContext,
      transcript,
    });
    const cacheSlot = `${params.agentId}::${params.promptClass}`;
    const cached = this.recallPlanCache.get(cacheSlot);
    if (cached && cached.boundaryKey === boundaryKey && embeddingsByLocalSequence.size === 0) {
      // Structured clone so callers cannot mutate the process-local cache entry.
      return structuredClone(cached.plan);
    }

    const plan = this.recallPlanCompiler.compile({
      actorId: params.agentId,
      promptClass: params.promptClass,
      continuity: params.continuity,
      phaseContext,
      transcript,
      ...(embeddingsByLocalSequence.size > 0 && {
        embeddingsBySequence: embeddingsByLocalSequence,
      }),
      ...(this.actorQueryEmbeddings.has(params.agentId) && {
        queryEmbedding: this.actorQueryEmbeddings.get(params.agentId),
      }),
    });
    this.recallPlanCache.set(cacheSlot, {
      boundaryKey,
      plan: structuredClone(plan),
    });
    return plan;
  }
}
