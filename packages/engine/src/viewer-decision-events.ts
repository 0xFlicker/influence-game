import type {
  CanonicalGameEvent,
  FormatResolutionAggregate,
} from "./canonical-events";
import {
  computeSaveOrEliminateNets,
  formatResolutionAggregate,
  getFormatRegistration,
  formatsAvailableForSelection,
  LEGACY_FORMAT_MANIFEST,
  restrictedHistoryLegalTargets,
  type FormatEliminationResolution,
  type LaunchFormatId,
} from "./formats";
import { projectTwoNamesRound } from "./formats/two-names-events";
import { TWO_NAMES_PUBLIC_DECISION_ACTIONS } from "./influence-decision-speech";
import type { Phase, PowerAction, UUID } from "./types";

/**
 * Viewer-safe accepted decisions. This is deliberately narrower than a
 * canonical envelope: raw source pointers, visibility, producer evidence, and
 * decision/cognition metadata stay on the canonical event only.
 */
export interface ViewerDecisionEventBase<
  TType extends ViewerDecisionEventType,
  TPayload extends object,
> {
  sequence: number;
  timestamp: string;
  round: number;
  phase: Phase | null;
  type: TType;
  publicDecisionSpeech?: Array<{actorId: string; action: string}>;
  payload: TPayload;
}

export type ViewerDecisionEventType =
  | "game.phase_entered"
  | "player.eliminated"
  | "endgame.elimination_resolved"
  | "jury.winner_determined"
  | "vote.cast"
  | "vote.empower_tally_resolved"
  | "vote.empower_revote_cast"
  | "vote.empower_vote_cleared"
  | "vote.empowered_set"
  | "format.menu_offered"
  | "format.selected"
  | "format.two_names_setup"
  | "format.two_names_mingle_completed"
  | "format.two_names_override_declined"
  | "format.two_names_override_used"
  | "format.two_names_replacement_named"
  | "format.two_names_plea_recorded"
  | "format.ballot_cast"
  | "format.ballot_forfeited"
  | "format.safety_bounce_started"
  | "format.safety_bounce_pointer"
  | "format.resolved"
  | "power.action_set"
  | "power.candidates_resolved"
  | "council.vote_cast"
  | "council.elimination_resolved";

export type ViewerDecisionEvent =
  | ViewerDecisionEventBase<"endgame.elimination_resolved", {
      stage: "reckoning" | "tribunal" | "judgment" | null;
      votes: Record<UUID, UUID>;
      juryTiebreakerVotes: Record<UUID, UUID>;
      eliminatedId: UUID;
    }>
  | ViewerDecisionEventBase<"jury.winner_determined", { votes: Record<UUID, UUID>; winnerId: UUID }>
  | ViewerDecisionEventBase<
      "game.phase_entered",
      { phase: Phase; remainingPlayers: Array<{ id: UUID; name: string }> }
    >
  | ViewerDecisionEventBase<
      "player.eliminated",
      { playerId: UUID; playerName: string }
    >
  | ViewerDecisionEventBase<
      "vote.cast",
      { voterId: UUID; empowerTarget: UUID; exposeTarget?: UUID | null }
    >
  | ViewerDecisionEventBase<
      "vote.empower_tally_resolved",
      {
        counts: Record<UUID, number>;
        empowered: UUID;
        tied: UUID[] | null;
        method: "plurality" | "tie_pending" | "wheel";
        cumulativeEmpowerVotes: Record<UUID, number>;
      }
    >
  | ViewerDecisionEventBase<"vote.empower_revote_cast", { voterId: UUID; target: UUID }>
  | ViewerDecisionEventBase<"vote.empower_vote_cleared", { voterId: UUID }>
  | ViewerDecisionEventBase<
      "vote.empowered_set",
      { empowered: UUID; method: "initial" | "revote" | "wheel" | "manual" }
    >
  | ViewerDecisionEventBase<
      "format.menu_offered",
      { empoweredId: UUID; offeredFormatIds: [LaunchFormatId, LaunchFormatId] }
    >
  | ViewerDecisionEventBase<"format.selected", { empoweredId: UUID; formatId: LaunchFormatId }>
  | ViewerDecisionEventBase<
      "format.two_names_setup",
      { empoweredId: UUID; initialNomineeIds: [UUID, UUID]; overrideHolderId: UUID }
    >
  | ViewerDecisionEventBase<
      "format.two_names_mingle_completed",
      { window: "initial_names" | "final_names"; finalistPlayerIds: [UUID, UUID] }
    >
  | ViewerDecisionEventBase<
      "format.two_names_override_declined",
      { overrideHolderId: UUID; finalistPlayerIds: [UUID, UUID] }
    >
  | ViewerDecisionEventBase<
      "format.two_names_override_used",
      { overrideHolderId: UUID; removedNomineeId: UUID }
    >
  | ViewerDecisionEventBase<
      "format.two_names_replacement_named",
      { empoweredId: UUID; replacementNomineeId: UUID; finalistPlayerIds: [UUID, UUID] }
    >
  | ViewerDecisionEventBase<
      "format.two_names_plea_recorded",
      {
        speakerId: UUID;
        ordinal: 0 | 1;
        status: "accepted" | "absent";
        text: string | null;
        absenceReason: "provider_unavailable" | null;
      }
    >
  | ViewerDecisionEventBase<
      "format.ballot_cast",
      { formatId: LaunchFormatId; voterId: UUID; targetId: UUID; polarity: "save" | "eliminate" | null }
    >
  | ViewerDecisionEventBase<
      "format.ballot_forfeited",
      { formatId: "restricted_history"; voterId: UUID; reason: "history_exhausted" }
    >
  | ViewerDecisionEventBase<"format.safety_bounce_started", { starterId: UUID }>
  | ViewerDecisionEventBase<
      "format.safety_bounce_pointer",
      { actorId: UUID; targetId: UUID; classification: "safe" | "vulnerable" }
    >
  | ViewerDecisionEventBase<"format.resolved", ViewerFormatResolutionPayload>
  | ViewerDecisionEventBase<"power.action_set", { action: PowerAction }>
  | ViewerDecisionEventBase<
      "power.candidates_resolved",
      {
        exposeScores: Record<UUID, number>;
        candidates: [UUID, UUID] | null;
        autoEliminated: UUID | null;
        shieldGranted: UUID | null;
        method:
          | "two_player"
          | "auto_eliminate"
          | "expose_scores"
          | "exposure_bench"
          | "exposure_bench_protect"
          | "insufficient_candidates";
      }
    >
  | ViewerDecisionEventBase<"council.vote_cast", { voterId: UUID; target: UUID }>
  | ViewerDecisionEventBase<
      "council.elimination_resolved",
      {
        empoweredId: UUID;
        candidates: [UUID, UUID];
        tally: { votes: Record<UUID, UUID> };
        eliminated: UUID;
        method: "plurality" | "empowered_tiebreaker" | "random_tiebreaker";
      }
    >;

/** Exhaustive canonical ownership: new event types cannot silently disappear from playback.
 * Non-viewer facts remain in their existing authorized state, media, or dialogue lane. */
export const CANONICAL_PRESENTATION_OWNERS = {
  "retrospective.started": "transcript: retrospective",
  "retrospective.statement_recorded": "transcript: retrospective",
  "retrospective.completed": "transcript: retrospective",
  "game.roster_initialized": "state: frozen roster",
  "game.phase_entered": "viewer decision",
  "round.started": "state: round results and boundary",
  "shields.expired": "state: shield expiry",
  "visual.operation_recorded": "media: accepted visual cue",
  "visual.cue_recorded": "media: accepted visual cue",
  "mingle.rooms_allocated": "state: room allocation and coordination",
  "mingle.coordination_receipt_recorded": "state: room allocation and coordination",
  "vote.cast": "viewer decision",
  "vote.empower_tally_resolved": "viewer decision",
  "vote.empower_revote_cast": "viewer decision",
  "vote.empower_vote_cleared": "viewer decision",
  "vote.empowered_set": "viewer decision",
  "format.menu_offered": "viewer decision",
  "format.selected": "viewer decision",
  "format.two_names_setup": "viewer decision",
  "format.two_names_mingle_completed": "viewer decision",
  "format.two_names_override_declined": "viewer decision",
  "format.two_names_override_used": "viewer decision",
  "format.two_names_replacement_named": "viewer decision",
  "format.two_names_plea_recorded": "viewer decision",
  "format.ballot_cast": "viewer decision",
  "format.ballot_forfeited": "viewer decision",
  "format.safety_bounce_started": "viewer decision",
  "format.safety_bounce_pointer": "viewer decision",
  "format.resolved": "viewer decision",
  "power.action_set": "viewer decision",
  "power.candidates_resolved": "viewer decision",
  "alliance.proposal_submitted": "authorized alliance state and dialogue",
  "alliance.response_recorded": "authorized alliance state and dialogue",
  "alliance.counter_submitted": "authorized alliance state and dialogue",
  "alliance.activated": "authorized alliance state and dialogue",
  "alliance.amendment_resolved": "authorized alliance state and dialogue",
  "alliance.proposal_expired": "authorized alliance state and dialogue",
  "alliance.closed": "authorized alliance state and dialogue",
  "alliance.archived": "authorized alliance state and dialogue",
  "alliance.huddle_scheduled": "authorized alliance state and dialogue",
  "alliance.huddle_skipped": "authorized alliance state and dialogue",
  "alliance.huddle_completed": "authorized alliance state and dialogue",
  "alliance.huddle_outcome_recorded": "authorized alliance state and dialogue",
  "council.vote_cast": "viewer decision",
  "council.elimination_resolved": "viewer decision",
  "player.last_message_recorded": "transcript: accepted farewell",
  "player.eliminated": "viewer decision",
  "player.elimination_message_recorded": "transcript: accepted farewell",
  "endgame.stage_set": "state: endgame stage and sealed receipts",
  "endgame.elimination_vote_cast": "state: endgame stage and sealed receipts",
  "endgame.elimination_resolved": "viewer decision",
  "jury.vote_cast": "sealed receipt: jury reveal at result",
  "jury.winner_determined": "viewer decision",
  "judgment.speech_recorded": "transcript: judgment speech",
  "endgame.speech_recorded": "state: endgame stage and sealed receipts",
  "round.result_recorded": "state: round results and boundary",
} satisfies Record<CanonicalGameEvent["type"], string>;



export type ViewerFormatResolutionPayload = {
  formatId: LaunchFormatId;
  empoweredId: UUID;
  eliminatedId: UUID;
  resolutionKind: "clear" | "auto";
  tiedPlayerIds: UUID[];
  tiebreakerId: UUID | null;
  /** Capability-shaped aggregate normalized from canonical v1 or v2 exactly once. */
  aggregate: FormatResolutionAggregate;
};

export type FormatBallotPresentationStatus =
  | "sealed"
  | "revealed"
  | "not_applicable"
  | "unavailable";

export type ProjectedFormatBallotEntry =
  | {
      voterId: UUID;
      targetId: UUID;
      polarity: "save" | "eliminate" | null;
      forfeited?: never;
    }
  | {
      voterId: UUID;
      targetId: null;
      polarity: null;
      forfeited: true;
    };

export interface ProjectedFormatBallotPresentation {
  status: FormatBallotPresentationStatus;
  rollCall: ProjectedFormatBallotEntry[];
}

export interface ProjectFormatBallotPresentationOptions {
  events: readonly CanonicalGameEvent[];
  round: number;
  /** Canonical roster order, narrowed to agents eligible to vote in this round. */
  eligibleVoterIds: readonly UUID[];
  /** Frozen manifest when the caller projects a round-only event slice. */
  formatManifest?: readonly LaunchFormatId[];
}

/**
 * Projects one canonical event into an allowlisted viewer decision, or null
 * when the event is not a decision the watch/replay contract publishes.
 */
export function projectViewerDecisionEvent(
  event: CanonicalGameEvent,
): ViewerDecisionEvent | null {
  if (CANONICAL_PRESENTATION_OWNERS[event.type] !== "viewer decision") return null;
  const base = viewerEventBase(event);

  switch (event.type) {
    case "endgame.elimination_resolved":
      return { ...base, type: event.type, payload: {
        stage: event.payload.stage, votes: copyRecord(event.payload.tally.votes),
        juryTiebreakerVotes: copyRecord(event.payload.juryTiebreakerVotes ?? {}), eliminatedId: event.payload.eliminated,
      } };
    case "jury.winner_determined":
      return { ...base, type: event.type, payload: { votes: copyRecord(event.payload.tally.votes), winnerId: event.payload.winnerId } };
    case "game.phase_entered":
      return {
        ...base,
        type: event.type,
        payload: {
          phase: event.payload.phase,
          remainingPlayers: event.payload.remainingPlayers.map((player) => ({ ...player })),
        },
      };
    case "player.eliminated":
      return {
        ...base,
        type: event.type,
        payload: {
          playerId: event.payload.playerId,
          playerName: event.payload.playerName,
        },
      };
    case "vote.cast":
      return {
        ...base,
        type: event.type,
        payload: {
          voterId: event.payload.voterId,
          empowerTarget: event.payload.empowerTarget,
          ...(event.payload.exposeTarget !== undefined ? { exposeTarget: event.payload.exposeTarget } : {}),
        },
      };
    case "vote.empower_tally_resolved":
      return {
        ...base,
        type: event.type,
        payload: {
          counts: copyRecord(event.payload.counts),
          empowered: event.payload.empowered,
          tied: event.payload.tied ? [...event.payload.tied] : null,
          method: event.payload.method,
          cumulativeEmpowerVotes: copyRecord(event.payload.cumulativeEmpowerVotes),
        },
      };
    case "vote.empower_revote_cast":
      return {
        ...base,
        type: event.type,
        payload: { voterId: event.payload.voterId, target: event.payload.target },
      };
    case "vote.empower_vote_cleared":
      return { ...base, type: event.type, payload: { voterId: event.payload.voterId } };
    case "vote.empowered_set":
      return {
        ...base,
        type: event.type,
        payload: { empowered: event.payload.empowered, method: event.payload.method },
      };
    case "format.menu_offered":
      return {
        ...base,
        type: event.type,
        payload: {
          empoweredId: event.payload.empoweredId,
          offeredFormatIds: [...event.payload.offeredFormatIds] as [LaunchFormatId, LaunchFormatId],
        },
      };
    case "format.selected":
      return {
        ...base,
        type: event.type,
        payload: { empoweredId: event.payload.empoweredId, formatId: event.payload.formatId },
      };
    case "format.two_names_setup":
      return {
        ...base,
        type: event.type,
        payload: {
          empoweredId: event.payload.empoweredId,
          initialNomineeIds: [...event.payload.initialNomineeIds],
          overrideHolderId: event.payload.overrideHolderId,
        },
      };
    case "format.two_names_mingle_completed":
      return {
        ...base,
        type: event.type,
        payload: {
          window: event.payload.window,
          finalistPlayerIds: [...event.payload.finalistPlayerIds],
        },
      };
    case "format.two_names_override_declined":
      return {
        ...base,
        type: event.type,
        payload: {
          overrideHolderId: event.payload.overrideHolderId,
          finalistPlayerIds: [...event.payload.finalistPlayerIds],
        },
      };
    case "format.two_names_override_used":
      return {
        ...base,
        type: event.type,
        payload: {
          overrideHolderId: event.payload.overrideHolderId,
          removedNomineeId: event.payload.removedNomineeId,
        },
      };
    case "format.two_names_replacement_named":
      return {
        ...base,
        type: event.type,
        payload: {
          empoweredId: event.payload.empoweredId,
          replacementNomineeId: event.payload.replacementNomineeId,
          finalistPlayerIds: [...event.payload.finalistPlayerIds],
        },
      };
    case "format.two_names_plea_recorded":
      return {
        ...base,
        type: event.type,
        payload: { ...event.payload },
      };
    case "format.ballot_cast":
      return {
        ...base,
        type: event.type,
        payload: {
          formatId: event.payload.formatId,
          voterId: event.payload.voterId,
          targetId: event.payload.targetId,
          polarity: event.payload.polarity,
        },
      };
    case "format.ballot_forfeited":
      return {
        ...base,
        type: event.type,
        payload: {
          formatId: event.payload.formatId,
          voterId: event.payload.voterId,
          reason: event.payload.reason,
        },
      };
    case "format.safety_bounce_started":
      return { ...base, type: event.type, payload: { starterId: event.payload.starterId } };
    case "format.safety_bounce_pointer":
      return {
        ...base,
        type: event.type,
        payload: {
          actorId: event.payload.actorId,
          targetId: event.payload.targetId,
          classification: event.payload.classification,
        },
      };
    case "format.resolved":
      return { ...base, type: event.type, payload: projectFormatResolution(event) };
    case "power.action_set":
      return {
        ...base,
        type: event.type,
        payload: {
          action: {
            action: event.payload.action.action,
            target: event.payload.action.target,
          },
        },
      };
    case "power.candidates_resolved":
      return {
        ...base,
        type: event.type,
        payload: {
          exposeScores: copyRecord(event.payload.exposeScores),
          candidates: event.payload.candidates ? [...event.payload.candidates] as [UUID, UUID] : null,
          autoEliminated: event.payload.autoEliminated,
          shieldGranted: event.payload.shieldGranted,
          method: event.payload.method,
        },
      };
    case "council.vote_cast":
      return {
        ...base,
        type: event.type,
        payload: { voterId: event.payload.voterId, target: event.payload.target },
      };
    case "council.elimination_resolved":
      return {
        ...base,
        type: event.type,
        payload: {
          empoweredId: event.payload.empoweredId,
          candidates: [...event.payload.candidates] as [UUID, UUID],
          tally: { votes: copyRecord(event.payload.tally.votes) },
          eliminated: event.payload.eliminated,
          method: event.payload.method,
        },
      };
    default:
      throw new Error(`Viewer decision has no projector: ${event.type}`);
  }
}

const PUBLIC_DECISION_SPEECH_ACTIONS = new Set<string>([
  "bounce-pointer",
  "format-tiebreak",
  "format-two-names-tiebreak",
  ...TWO_NAMES_PUBLIC_DECISION_ACTIONS,
]);

function viewerEventBase(event: CanonicalGameEvent): Omit<ViewerDecisionEvent, "type" | "payload"> {
  let publicDecisionSpeech: Array<{actorId: string; action: string}> | undefined;
  let hasSpeech = false;
  for (let i = 0; i < event.sourcePointers.length; i++) {
    const pointer = event.sourcePointers[i]!;
    if (
      pointer.kind === "agent_turn"
      && pointer.speechRequired
      && !pointer.engineFallback
      && pointer.action !== undefined
      && PUBLIC_DECISION_SPEECH_ACTIONS.has(pointer.action)
    ) {
      hasSpeech = true;
      if (pointer.actorId) {
        if (!publicDecisionSpeech) publicDecisionSpeech = [];
        publicDecisionSpeech.push({ actorId: pointer.actorId, action: pointer.action });
      }
    }
  }
  return {
    sequence: event.sequence,
    timestamp: event.timestamp,
    round: event.round,
    phase: event.phase,
    ...(hasSpeech ? { publicDecisionSpeech: publicDecisionSpeech ?? [] } : {}),
  };
}

function projectFormatResolution(
  event: Extract<CanonicalGameEvent, { type: "format.resolved" }>,
): ViewerFormatResolutionPayload {
  const payload = event.payload;
  const aggregate = formatResolutionAggregate(event);
  return {
    formatId: payload.formatId,
    empoweredId: payload.empoweredId,
    eliminatedId: payload.eliminatedId,
    resolutionKind: payload.resolutionKind,
    tiedPlayerIds: [...payload.tiedPlayerIds],
    tiebreakerId: payload.tiebreakerId,
    aggregate,
  };
}

function copyRecord<T>(record: Record<UUID, T>): Record<UUID, T> {
  return { ...record };
}

/**
 * Builds the phase-end ballot presentation from the existing accepted ballot
 * events. Accepted ballot transport remains independent: this projection gates
 * only the roster-ordered roll call drawn after a trusted resolution.
 */
export function projectFormatBallotPresentation(
  options: ProjectFormatBallotPresentationOptions,
): ProjectedFormatBallotPresentation {
  const events: CanonicalGameEvent[] = [];
  const menus: Array<Extract<CanonicalGameEvent, { type: "format.menu_offered" }>> = [];
  const selections: Array<Extract<CanonicalGameEvent, { type: "format.selected" }>> = [];
  const ballots: Array<Extract<CanonicalGameEvent, { type: "format.ballot_cast" }>> = [];
  const forfeitures: Array<Extract<CanonicalGameEvent, { type: "format.ballot_forfeited" }>> = [];
  const resolutions: Array<Extract<CanonicalGameEvent, { type: "format.resolved" }>> = [];
  let rosterManifest = options.formatManifest;
  for (let i = 0; i < options.events.length; i++) {
    const event = options.events[i]!;
    if (rosterManifest === undefined && event.type === "game.roster_initialized") {
      rosterManifest = event.payload.formatManifest;
    }
    if (event.round !== options.round) continue;
    events.push(event);
    if (event.type === "format.menu_offered") menus.push(event);
    else if (event.type === "format.selected") selections.push(event);
    else if (event.type === "format.ballot_cast") ballots.push(event);
    else if (event.type === "format.ballot_forfeited") forfeitures.push(event);
    else if (event.type === "format.resolved") resolutions.push(event);
  }
  const selected = selections.at(-1) ?? null;
  const resolved = resolutions.at(-1) ?? null;

  if (!selected && !resolved && ballots.length === 0 && forfeitures.length === 0) {
    return ballotPresentation("not_applicable");
  }
  if (
    selections.length !== 1
    || !selected
    || !selectionMatchesMenuOrManifest(
      menus,
      selected,
      rosterManifest,
      options.round,
      options.eligibleVoterIds,
    )
  ) {
    return ballotPresentation("unavailable");
  }
  if (!validAcceptedBallots(
    ballots,
    selected.payload.formatId,
    options.eligibleVoterIds,
    options.round,
    options.events,
  )) {
    return ballotPresentation("unavailable");
  }
  if (!validRestrictedHistoryForfeitures({
    forfeitures,
    ballots,
    selectedFormatId: selected.payload.formatId,
    eligibleVoterIds: options.eligibleVoterIds,
    round: options.round,
    allEvents: options.events,
  })) {
    return ballotPresentation("unavailable");
  }
  if (!resolved) {
    return ballotPresentation("sealed");
  }
  if (
    resolutions.length !== 1
    || resolved.payload.formatId !== selected.payload.formatId
    || resolved.payload.empoweredId !== selected.payload.empoweredId
    || !validResolutionShape(resolved)
  ) {
    return ballotPresentation("unavailable");
  }

  const bouncePrefix = resolved.payload.formatId === "safety_bounce"
    ? reconstructSafetyBouncePrefix({
        roster: options.eligibleVoterIds.map((id) => ({ id })),
        events,
      })
    : null;
  if (bouncePrefix?.diagnostics.length) {
    return ballotPresentation("unavailable");
  }
  if (soleVulnerableSafetyBounce(resolved, ballots)) {
    return ballotPresentation("not_applicable");
  }

  if (
    ballots.length + forfeitures.length !== options.eligibleVoterIds.length
    || !aggregateMatchesBallots(resolved, ballots, options.eligibleVoterIds)
  ) {
    return ballotPresentation("unavailable");
  }

  const byVoter = new Map(ballots.map((event) => [event.payload.voterId, event.payload]));
  const forfeited = new Set(forfeitures.map((event) => event.payload.voterId));
  return {
    status: "revealed",
    rollCall: options.eligibleVoterIds.map((voterId) => {
      if (forfeited.has(voterId)) {
        return { voterId, targetId: null, polarity: null, forfeited: true };
      }
      const ballot = byVoter.get(voterId)!;
      return {
        voterId,
        targetId: ballot.targetId,
        polarity: ballot.polarity,
      };
    }),
  };
}

function selectionMatchesMenuOrManifest(
  menus: readonly Extract<CanonicalGameEvent, { type: "format.menu_offered" }>[],
  selected: Extract<CanonicalGameEvent, { type: "format.selected" }>,
  formatManifest: readonly LaunchFormatId[] | undefined,
  round: number,
  livingIds: readonly UUID[],
): boolean {
  if (menus.length === 1) {
    const available = formatsAvailableForSelection(
      formatManifest ?? LEGACY_FORMAT_MANIFEST,
      { round, livingIds },
    );
    return menus[0]!.payload.offeredFormatIds.every((formatId) =>
      available.includes(formatId)
    ) && menuMatchesSelection(menus[0]!, selected);
  }
  if (menus.length !== 0 || !formatManifest) return false;
  const available = formatsAvailableForSelection(formatManifest, {
    round,
    livingIds,
  });
  return available.length === 1 && available[0] === selected.payload.formatId;
}

/** Reveal the validated Two Names roll call from a single round's event prefix. */
export function projectTwoNamesBallotPresentation(
  roundEvents: readonly CanonicalGameEvent[],
  round: number,
  livingIds: readonly UUID[],
  formatManifest: readonly LaunchFormatId[] | undefined,
): ProjectedFormatBallotPresentation {
  const selections = eventsOfType(roundEvents, "format.selected");
  const selected = selections[0];
  const resolutions = eventsOfType(roundEvents, "format.resolved");
  const ballots = eventsOfType(roundEvents, "format.ballot_cast");
  if (
    selections.length !== 1
    || selected?.payload.formatId !== "two_names"
    || !selectionMatchesMenuOrManifest(
      eventsOfType(roundEvents, "format.menu_offered"), selected, formatManifest, round, livingIds,
    )
    || resolutions.length > 1
    || resolutions.some((event) => event.payload.formatId !== "two_names"
      || event.payload.empoweredId !== selected.payload.empoweredId)
    || ballots.some((event) => event.payload.formatId !== "two_names" || event.payload.polarity !== null)
    || eventsOfType(roundEvents, "format.ballot_forfeited").length > 0
  ) {
    return ballotPresentation("unavailable");
  }

  try {
    const projected = projectTwoNamesRound(roundEvents, round, livingIds);
    if (!projected) return ballotPresentation("unavailable");
    if (projected.stage !== "resolved") return ballotPresentation("sealed");

    const targetsByVoter = new Map(projected.ballots.map(({ voterId, targetId }) => [voterId, targetId]));
    return {
      status: "revealed",
      rollCall: projected.eligibleVoterIds.map((voterId) => ({
        voterId, targetId: targetsByVoter.get(voterId)!, polarity: null,
      })),
    };
  } catch {
    return ballotPresentation("unavailable");
  }
}

function validRestrictedHistoryForfeitures(options: {
  forfeitures: readonly Extract<CanonicalGameEvent, { type: "format.ballot_forfeited" }>[];
  ballots: readonly Extract<CanonicalGameEvent, { type: "format.ballot_cast" }>[];
  selectedFormatId: LaunchFormatId;
  eligibleVoterIds: readonly UUID[];
  round: number;
  allEvents: readonly CanonicalGameEvent[];
}): boolean {
  if (options.forfeitures.length === 0) return true;
  if (options.selectedFormatId !== "restricted_history") return false;
  const eligible = new Set(options.eligibleVoterIds);
  const ballotVoters = new Set(options.ballots.map((event) => event.payload.voterId));
  const forfeitedVoters = new Set<UUID>();
  const history = options.allEvents.flatMap((event) =>
    event.type === "format.ballot_cast"
      ? [{
          round: event.round,
          voterId: event.payload.voterId,
          targetId: event.payload.targetId,
          polarity: event.payload.polarity,
        }]
      : []
  );
  return options.forfeitures.every((event) => {
    const voterId = event.payload.voterId;
    if (
      !eligible.has(voterId)
      || ballotVoters.has(voterId)
      || forfeitedVoters.has(voterId)
      || event.payload.reason !== "history_exhausted"
    ) {
      return false;
    }
    forfeitedVoters.add(voterId);
    return restrictedHistoryLegalTargets(
      voterId,
      options.eligibleVoterIds,
      options.round,
      history,
    ).length === 0;
  });
}

function ballotPresentation(
  status: Exclude<FormatBallotPresentationStatus, "revealed">,
): ProjectedFormatBallotPresentation {
  return { status, rollCall: [] };
}

function menuMatchesSelection(
  menu: Extract<CanonicalGameEvent, { type: "format.menu_offered" }>,
  selected: Extract<CanonicalGameEvent, { type: "format.selected" }>,
): boolean {
  return menu.payload.empoweredId === selected.payload.empoweredId
    && menu.payload.offeredFormatIds.includes(selected.payload.formatId);
}

function validAcceptedBallots(
  ballots: readonly Extract<CanonicalGameEvent, { type: "format.ballot_cast" }>[],
  formatId: LaunchFormatId,
  eligibleVoterIds: readonly UUID[],
  round: number,
  allEvents: readonly CanonicalGameEvent[],
): boolean {
  const eligible = new Set(eligibleVoterIds);
  const voters = new Set<UUID>();
  const restrictedHistory = formatId === "restricted_history"
    ? allEvents.flatMap((event) =>
        event.type === "format.ballot_cast"
          ? [{
              round: event.round,
              voterId: event.payload.voterId,
              targetId: event.payload.targetId,
              polarity: event.payload.polarity,
            }]
          : []
      )
    : null;
  for (const ballot of ballots) {
    const payload = ballot.payload;
    if (
      payload.formatId !== formatId
      || !eligible.has(payload.voterId)
      || !eligible.has(payload.targetId)
      || voters.has(payload.voterId)
    ) {
      return false;
    }
    if (
      restrictedHistory !== null
      && !restrictedHistoryLegalTargets(
        payload.voterId,
        eligibleVoterIds,
        round,
        restrictedHistory,
      ).includes(payload.targetId)
    ) {
      return false;
    }
    if (
      (formatId === "save_or_eliminate" && payload.polarity === null)
      || (formatId !== "save_or_eliminate" && payload.polarity !== null)
    ) {
      return false;
    }
    voters.add(payload.voterId);
  }
  return true;
}

function validResolutionShape(
  resolved: Extract<CanonicalGameEvent, { type: "format.resolved" }>,
): boolean {
  return getFormatRegistration(resolved.payload.formatId).capability
    === formatResolutionAggregate(resolved).capability;
}

function soleVulnerableSafetyBounce(
  resolved: Extract<CanonicalGameEvent, { type: "format.resolved" }>,
  ballots: readonly Extract<CanonicalGameEvent, { type: "format.ballot_cast" }>[],
): boolean {
  const aggregate = formatResolutionAggregate(resolved);
  return resolved.payload.formatId === "safety_bounce"
    && aggregate.capability === "public_chain"
    && resolved.payload.resolutionKind === "auto"
    && aggregate.vulnerablePlayerIds.length === 1
    && aggregate.vulnerablePlayerIds[0] === resolved.payload.eliminatedId
    && Object.keys(aggregate.voteTotals).length === 0
    && ballots.length === 0;
}

function aggregateMatchesBallots(
  resolved: Extract<CanonicalGameEvent, { type: "format.resolved" }>,
  ballots: readonly Extract<CanonicalGameEvent, { type: "format.ballot_cast" }>[],
  eligibleVoterIds: readonly UUID[],
): boolean {
  const eligible = new Set(eligibleVoterIds);
  const aggregate = formatResolutionAggregate(resolved);
  if (resolved.payload.formatId === "save_or_eliminate") {
    if (aggregate.capability !== "sealed_polarity") return false;
    const computed = computeSaveOrEliminateNets(
      eligibleVoterIds,
      ballots.map((ballot) => ({
        voterId: ballot.payload.voterId,
        targetId: ballot.payload.targetId,
        polarity: ballot.payload.polarity as "save" | "eliminate",
      })),
    );
    return countRecordMatches(aggregate.savesReceived, computed.savesReceived, eligible)
      && countRecordMatches(
        aggregate.eliminateReceived,
        computed.eliminateReceived,
        eligible,
      )
      && countRecordMatches(aggregate.nets, computed.nets, eligible);
  }
  if (aggregate.capability === "sealed_elim") {
    const registration = getFormatRegistration(resolved.payload.formatId);
    if (registration.capability !== "sealed_elim") return false;
    const sealedBallots = ballots.map((ballot) => ({
      voterId: ballot.payload.voterId,
      targetId: ballot.payload.targetId,
    }));
    const computed = registration.score(eligibleVoterIds, sealedBallots);
    return countRecordMatches(aggregate.totals, computed.totals, eligible)
      && samePlayerSet(aggregate.eligiblePlayerIds, computed.eligibleIds)
      && sealedElimOutcomeMatches(
        resolved,
        registration.resolve(eligibleVoterIds, sealedBallots),
      );
  }

  if (aggregate.capability !== "public_chain") return false;
  const bounce = aggregate;
  const vulnerable = new Set(bounce.vulnerablePlayerIds);
  if (
    bounce.vulnerablePlayerIds.some((id) => !eligible.has(id))
    || ballots.some((ballot) => !vulnerable.has(ballot.payload.targetId))
  ) {
    return false;
  }
  const totals = zeroCounts(bounce.vulnerablePlayerIds);
  for (const ballot of ballots) {
    totals[ballot.payload.targetId] = (totals[ballot.payload.targetId] ?? 0) + 1;
  }
  return countRecordMatches(bounce.voteTotals, totals, vulnerable);
}

function sealedElimOutcomeMatches(
  resolved: Extract<CanonicalGameEvent, { type: "format.resolved" }>,
  expected: FormatEliminationResolution,
): boolean {
  const payload = resolved.payload;
  if (!samePlayerSet(payload.tiedPlayerIds, expected.tiedSet)) return false;
  if (expected.kind === "tie") {
    return payload.resolutionKind === "clear"
      && payload.tiebreakerId === payload.empoweredId
      && expected.tiedSet.includes(payload.eliminatedId);
  }
  return payload.resolutionKind === expected.kind
    && payload.eliminatedId === expected.eliminatedId
    && payload.tiebreakerId === null;
}

function zeroCounts(ids: readonly UUID[]): Record<UUID, number> {
  return Object.fromEntries(ids.map((id) => [id, 0]));
}

function countRecordMatches(
  actual: Record<UUID, number>,
  expected: Record<UUID, number>,
  expectedIds: ReadonlySet<UUID>,
): boolean {
  const actualIds = Object.keys(actual);
  return actualIds.length === expectedIds.size
    && actualIds.every((id) => expectedIds.has(id))
    && actualIds.every((id) => actual[id] === expected[id]);
}

function eventsOfType<TType extends CanonicalGameEvent["type"]>(
  events: readonly CanonicalGameEvent[],
  type: TType,
): Array<Extract<CanonicalGameEvent, { type: TType }>> {
  return events.filter(
    (event): event is Extract<CanonicalGameEvent, { type: TType }> => event.type === type,
  );
}

export interface SafetyBounceRosterPlayer {
  id: UUID;
}

export type SafetyBouncePrefixDiagnosticCode =
  | "safety_bounce_event_gap"
  | "safety_bounce_missing_start"
  | "safety_bounce_duplicate_start"
  | "safety_bounce_missing_roster_player"
  | "safety_bounce_invalid_actor"
  | "safety_bounce_classification_mismatch"
  | "safety_bounce_duplicate_target"
  | "safety_bounce_resolution_mismatch"
  | "safety_bounce_incomplete_at_resolution";

export interface SafetyBouncePrefixDiagnostic {
  code: SafetyBouncePrefixDiagnosticCode;
  message: string;
  sequence?: number;
}

export type SafetyBounceCompletion =
  | "in_progress"
  | "sole_vulnerable_auto_elimination"
  | "resolved_with_final_ballot"
  | "resolved_without_final_ballot";

/**
 * The event-derived state needed to stage a Safety Bounce at any trusted
 * canonical prefix. It intentionally has no transcript fallback or animation
 * details: sequence order is the decision order; clients own the choreography.
 */
export interface SafetyBouncePrefix {
  starterId: UUID | null;
  currentActorId: UUID | null;
  benchPlayerIds: UUID[];
  safePlayerIds: UUID[];
  vulnerablePlayerIds: UUID[];
  acceptedPointers: Array<{
    actorId: UUID;
    targetId: UUID;
    classification: "safe" | "vulnerable";
  }>;
  finalBallotCount: number;
  completion: SafetyBounceCompletion;
  diagnostics: SafetyBouncePrefixDiagnostic[];
}

export interface ReconstructSafetyBouncePrefixOptions {
  roster: readonly SafetyBounceRosterPlayer[];
  /** Complete ordered canonical prefix, not transcript or a best-effort subset. */
  events: readonly CanonicalGameEvent[];
}

/**
 * Reconstructs a Safety Bounce only from a trusted ordered event prefix. On an
 * invalid transition the affected event is not applied; no prose or resolution
 * aggregate is used to fill missing choices.
 */
export function reconstructSafetyBouncePrefix(
  options: ReconstructSafetyBouncePrefixOptions,
): SafetyBouncePrefix {
  const rosterIds = options.roster.map((player) => player.id);
  const roster = new Set(rosterIds);
  const diagnostics: SafetyBouncePrefixDiagnostic[] = [];
  const safePlayerIds: UUID[] = [];
  const vulnerablePlayerIds: UUID[] = [];
  const acceptedPointers: SafetyBouncePrefix["acceptedPointers"] = [];
  const classified = new Set<UUID>();
  let starterId: UUID | null = null;
  let currentActorId: UUID | null = null;
  let finalBallotCount = 0;
  let resolved: Extract<CanonicalGameEvent, { type: "format.resolved" }> | null = null;
  let previousSequence: number | null = null;

  const addDiagnostic = (diagnostic: SafetyBouncePrefixDiagnostic): void => {
    diagnostics.push(diagnostic);
  };

  for (const event of options.events) {
    if (previousSequence !== null && event.sequence !== previousSequence + 1) {
      addDiagnostic({
        code: "safety_bounce_event_gap",
        sequence: event.sequence,
        message: `Expected canonical sequence ${previousSequence + 1}, received ${event.sequence}.`,
      });
      break;
    }
    previousSequence = event.sequence;

    if (event.type === "format.ballot_cast" && event.payload.formatId === "safety_bounce") {
      finalBallotCount += 1;
      continue;
    }

    if (event.type === "format.safety_bounce_started") {
      if (starterId !== null) {
        addDiagnostic({
          code: "safety_bounce_duplicate_start",
          sequence: event.sequence,
          message: "Safety Bounce started more than once in the same canonical prefix.",
        });
        continue;
      }
      if (!roster.has(event.payload.starterId)) {
        addDiagnostic({
          code: "safety_bounce_missing_roster_player",
          sequence: event.sequence,
          message: `Safety Bounce starter ${event.payload.starterId} is not in the canonical roster.`,
        });
        continue;
      }
      starterId = event.payload.starterId;
      currentActorId = starterId;
      safePlayerIds.push(starterId);
      classified.add(starterId);
      continue;
    }

    if (event.type === "format.safety_bounce_pointer") {
      if (starterId === null || currentActorId === null) {
        addDiagnostic({
          code: "safety_bounce_missing_start",
          sequence: event.sequence,
          message: "Safety Bounce pointer has no accepted starter to establish the current actor.",
        });
        continue;
      }
      if (!roster.has(event.payload.actorId) || !roster.has(event.payload.targetId)) {
        const missingId = !roster.has(event.payload.actorId)
          ? event.payload.actorId
          : event.payload.targetId;
        addDiagnostic({
          code: "safety_bounce_missing_roster_player",
          sequence: event.sequence,
          message: `Safety Bounce player ${missingId} is not in the canonical roster.`,
        });
        continue;
      }
      if (event.payload.actorId !== currentActorId) {
        addDiagnostic({
          code: "safety_bounce_invalid_actor",
          sequence: event.sequence,
          message: `Safety Bounce expected ${currentActorId} to choose, received ${event.payload.actorId}.`,
        });
        continue;
      }
      if (classified.has(event.payload.targetId)) {
        addDiagnostic({
          code: "safety_bounce_duplicate_target",
          sequence: event.sequence,
          message: `Safety Bounce target ${event.payload.targetId} was already classified.`,
        });
        continue;
      }
      const expectedClassification = safePlayerIds.includes(event.payload.actorId)
        ? "vulnerable"
        : "safe";
      if (event.payload.classification !== expectedClassification) {
        addDiagnostic({
          code: "safety_bounce_classification_mismatch",
          sequence: event.sequence,
          message:
            `Safety Bounce ${event.payload.actorId} is ${
              expectedClassification === "vulnerable" ? "SAFE" : "VULNERABLE"
            } and must make the target ${expectedClassification.toUpperCase()}.`,
        });
        continue;
      }

      classified.add(event.payload.targetId);
      if (event.payload.classification === "safe") {
        safePlayerIds.push(event.payload.targetId);
      } else {
        vulnerablePlayerIds.push(event.payload.targetId);
      }
      acceptedPointers.push({ ...event.payload });
      currentActorId = event.payload.targetId;
      continue;
    }

    if (event.type === "format.resolved" && event.payload.formatId === "safety_bounce") {
      if (formatResolutionAggregate(event).capability === "public_chain") {
        resolved = event;
      }
    }
  }

  const benchPlayerIds = rosterIds.filter((playerId) => !classified.has(playerId));
  if (resolved) {
    validateSafetyBounceResolution({
      resolved,
      starterId,
      safePlayerIds,
      vulnerablePlayerIds,
      benchPlayerIds,
      diagnostics,
    });
  }

  return {
    starterId,
    currentActorId,
    benchPlayerIds,
    safePlayerIds,
    vulnerablePlayerIds,
    acceptedPointers,
    finalBallotCount,
    completion: safetyBounceCompletion(resolved, vulnerablePlayerIds, finalBallotCount),
    diagnostics,
  };
}

export interface SafetyBouncePresentationCycleOptions {
  gameId: string;
  round: number;
  canonicalSequence: number;
  /** Stable canonical roster order; included in the deterministic seed. */
  rosterPlayerIds: readonly UUID[];
  /** Currently legal unclassified pointer targets. */
  eligibleCandidateIds: readonly UUID[];
  /** Accepted canonical target. Always the final returned candidate. */
  acceptedTargetId: UUID;
}

/**
 * Pure presentation-only pointer cycle. These candidates are never persisted,
 * projected as facts, or exposed as agent reasoning. The accepted canonical
 * target is withheld from intermediate positions and is always the landing.
 */
export function buildSafetyBouncePresentationCycle(
  options: SafetyBouncePresentationCycleOptions,
): UUID[] {
  const eligible = uniqueIds(options.eligibleCandidateIds).filter((id) =>
    options.rosterPlayerIds.includes(id)
  );
  if (!eligible.includes(options.acceptedTargetId)) {
    return [];
  }
  const intermediate = eligible.filter((id) => id !== options.acceptedTargetId);
  if (intermediate.length === 0) return [options.acceptedTargetId];

  let state = hashSeed([
    options.gameId,
    String(options.round),
    String(options.canonicalSequence),
    options.rosterPlayerIds.join(","),
    options.acceptedTargetId,
  ].join("|"));
  const count = Math.min(4, Math.max(2, intermediate.length));
  const cycle: UUID[] = [];
  for (let index = 0; index < count; index += 1) {
    state = xorshift32(state);
    const candidate = intermediate[state % intermediate.length]!;
    if (cycle.at(-1) !== candidate) cycle.push(candidate);
  }
  if (cycle.length === 0) cycle.push(intermediate[0]!);
  cycle.push(options.acceptedTargetId);
  return cycle;
}

function uniqueIds(ids: readonly UUID[]): UUID[] {
  return [...new Set(ids)];
}

function hashSeed(value: string): number {
  let hash = 0x811c9dc5;
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0 || 0x9e3779b9;
}

function xorshift32(value: number): number {
  let next = value >>> 0;
  next ^= next << 13;
  next ^= next >>> 17;
  next ^= next << 5;
  return next >>> 0;
}

function validateSafetyBounceResolution(input: {
  resolved: Extract<CanonicalGameEvent, { type: "format.resolved" }>;
  starterId: UUID | null;
  safePlayerIds: readonly UUID[];
  vulnerablePlayerIds: readonly UUID[];
  benchPlayerIds: readonly UUID[];
  diagnostics: SafetyBouncePrefixDiagnostic[];
}): void {
  const payload = formatResolutionAggregate(input.resolved);
  if (payload.capability !== "public_chain") return;

  if (input.benchPlayerIds.length > 0) {
    input.diagnostics.push({
      code: "safety_bounce_incomplete_at_resolution",
      sequence: input.resolved.sequence,
      message: "Safety Bounce resolved before every roster player was classified.",
    });
  }
  if (
    input.starterId !== payload.starterId
    || !samePlayerSet(input.safePlayerIds, payload.safePlayerIds)
    || !samePlayerSet(input.vulnerablePlayerIds, payload.vulnerablePlayerIds)
  ) {
    input.diagnostics.push({
      code: "safety_bounce_resolution_mismatch",
      sequence: input.resolved.sequence,
      message: "Safety Bounce resolution pools do not match the accepted pointer prefix.",
    });
  }
}

function samePlayerSet(left: readonly UUID[], right: readonly UUID[]): boolean {
  return left.length === right.length && left.every((id) => right.includes(id));
}

function safetyBounceCompletion(
  resolved: Extract<CanonicalGameEvent, { type: "format.resolved" }> | null,
  vulnerablePlayerIds: readonly UUID[],
  finalBallotCount: number,
): SafetyBounceCompletion {
  if (!resolved) return "in_progress";
  if (
    resolved.payload.resolutionKind === "auto"
    && vulnerablePlayerIds.length === 1
    && finalBallotCount === 0
  ) {
    return "sole_vulnerable_auto_elimination";
  }
  return finalBallotCount > 0 ? "resolved_with_final_ballot" : "resolved_without_final_ballot";
}
/** Only a resolution in an earlier round can teach a later format pick. */
export function formatWalkthroughPolicy(decisions: Iterable<ViewerDecisionEvent>) {
  const firstResolutions = new Map<LaunchFormatId, {sequence: number; round: number}>();
  for (const event of decisions) {
    if (event.type !== "format.resolved") continue;
    const first = firstResolutions.get(event.payload.formatId);
    if (!first || event.sequence < first.sequence) firstResolutions.set(event.payload.formatId, event);
  }
  return (selection: Extract<ViewerDecisionEvent, {type: "format.selected"}>) => {
    const first = firstResolutions.get(selection.payload.formatId);
    return !first || first.sequence >= selection.sequence || first.round >= selection.round;
  };
}
