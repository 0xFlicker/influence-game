import type { VisualPresentationBeat } from "@/app/games/[slug]/components/visual-presentation";
import type { VoteLedgerState } from "@/app/games/[slug]/components/vote-ledger-model";
import { werewolfPortraitRoom } from "@/components/games/werewolf/werewolf-room-presentation";
import { werewolfCueMoment, type WerewolfWatchCue } from "@/components/games/werewolf/werewolf-watch-model";

export const STAGE_DISSOLVE_MS = 450;

/** Smooth sampled cross-dissolve progress driven strictly by elapsedMs (0 -> 1 over 450ms). */
export function stageDissolveProgress(elapsedMs: number, paused: boolean, reducedMotion: boolean): number {
  if (reducedMotion || (paused && elapsedMs <= 0)) return 1;
  const t = Math.max(0, Math.min(1, elapsedMs / STAGE_DISSOLVE_MS));
  return t * t * (3 - 2 * t);
}

function portraitRoomIdentity(beat: VisualPresentationBeat | null | undefined): string | null {
  if (!beat || beat.kind !== "portrait-room") return null;
  return JSON.stringify([beat.roomNumber, beat.roomLabel ?? null, beat.participants.map((p) => p.id)]);
}

function empoweredTallyId(beat: VisualPresentationBeat | null | undefined): string | null {
  if (!beat) return null;
  const target = beat.kind === "house-result" ? beat.result : beat;
  if (target.kind !== "format-result") return null;
  if (target.cue.kind === "empowered_tally" && target.cue.compactEmpower) return target.cue.empoweredId;
  return null;
}

function unifiedFormatStageActorId(beat: VisualPresentationBeat | null | undefined): string | null {
  if (!beat) return null;
  if (beat.kind === "portrait" && beat.formatOffer) return beat.player.id;
  const target = beat.kind === "house-result" ? beat.result : beat;
  if (target.kind !== "format-result") return null;
  const cue = target.cue;
  if (!cue.resultsPresentation || !cue.compactEmpower) return null;
  if (cue.kind === "format_menu") return cue.empoweredId;
  if (cue.kind === "format_selected" && cue.stage === "choice_legible" && cue.before.offeredFormatIds) return cue.empoweredId;
  return null;
}

/**
 * True when transitioning directly from the Empowered tally reveal into the unified
 * Format Selection stage for the SAME player: animate the single player from their
 * centered tally position into their full-size format-selection position while
 * cross-dissolving only the surrounding UI (never cross-dissolving the same player).
 */
export function isEmpowerToFormatHandoff(
  previous: VisualPresentationBeat | null | undefined,
  current: VisualPresentationBeat | null | undefined,
): boolean {
  const prevId = empoweredTallyId(previous);
  const currId = unifiedFormatStageActorId(current);
  return Boolean(prevId && currId && prevId === currId);
}

/** Player ID when this beat renders the full-body single-player EliminationStage. */
export function eliminationStageActorId(beat: VisualPresentationBeat | null | undefined): string | null {
  if (!beat) return null;
  if (beat.kind === "house-result") return eliminationStageActorId(beat.result);
  if (beat.kind === "elimination-result") return beat.player.id;
  if (beat.kind === "canonical-result" && beat.elimination && beat.players.length === 1) {
    return beat.players[0]!.id;
  }
  if (
    beat.kind === "format-result"
    && beat.cue.resultsPresentation
    && beat.cue.kind === "format_elimination"
    && beat.cue.after.activeFormatId !== "two_names"
  ) {
    return beat.cue.eliminatedId;
  }
  return null;
}

function farewellActorId(beat: VisualPresentationBeat | null | undefined): string | null {
  if (!beat || beat.kind !== "portrait" || beat.purpose !== "Farewell") return null;
  return beat.player.id;
}

/** True when transitioning from a player's exit announcement directly into their Farewell beat. */
export function isEliminationToFarewellHandoff(
  previous: VisualPresentationBeat | null | undefined,
  current: VisualPresentationBeat | null | undefined,
): boolean {
  const prevId = eliminationStageActorId(previous);
  const currId = farewellActorId(current);
  return Boolean(prevId && currId && prevId === currId);
}

/** True when transitioning from a player's Farewell speech directly into their post-farewell House results beat. */
export function isFarewellToEliminationHandoff(
  previous: VisualPresentationBeat | null | undefined,
  current: VisualPresentationBeat | null | undefined,
): boolean {
  const prevId = farewellActorId(previous);
  const currId = eliminationStageActorId(current);
  return Boolean(prevId && currId && prevId === currId);
}

/** Sampled opacity (1 -> 0) for fading away the outgoing voting results card over the exiting player's feet. */
export function eliminationHandoffOpacity(
  elapsedMs: number,
  paused: boolean,
  reducedMotion: boolean,
  thought: { focus: number; elapsedMs: number; opacity: number } | null,
  thoughtStartsAtCueStart = false,
): number {
  if (reducedMotion) return 0;
  if (thoughtStartsAtCueStart && thought) {
    if (thought.elapsedMs > 0 || thought.opacity > 0) return 0;
    return Math.max(0, 1 - thought.focus * 3);
  }
  return 1 - stageDissolveProgress(elapsedMs, paused, reducedMotion);
}
function unifiedFormatStageIdentity(beat: VisualPresentationBeat | null | undefined): string | null {
  if (!beat) return null;
  if (beat.kind === "portrait" && beat.formatOffer) {
    return `format-selection:${beat.player.id}:${beat.formatOffer.join(",")}`;
  }
  const target = beat.kind === "house-result" ? beat.result : beat;
  if (target.kind !== "format-result") return null;
  const cue = target.cue;
  if (!cue.resultsPresentation || !cue.compactEmpower) return null;
  if (cue.kind === "format_menu") {
    return `format-selection:${cue.empoweredId}:${cue.offeredFormatIds.join(",")}`;
  }
  if (cue.kind === "format_selected" && cue.stage === "choice_legible" && cue.before.offeredFormatIds) {
    return `format-selection:${cue.empoweredId}:${cue.before.offeredFormatIds.join(",")}`;
  }
  return null;
}

/**
 * True when transitioning between two Influence beats should cross-dissolve
 * rather than cutting hard (phase changes, Mingle room changes, Introductions,
 * Farewells, Retrospectives, Diary subject switches).
 * Continuous same-stage sequences (same room pan, same diary Q->A, same ballot
 * roll-call, same safety chain, same Two Names handoff, same Empowered format
 * selection stage) stay in-place without cross-dissolving.
 */
export function shouldCrossDissolveInfluence(
  previous: VisualPresentationBeat | null | undefined,
  current: VisualPresentationBeat | null | undefined,
  previousVoteLedger?: VoteLedgerState | null,
  currentVoteLedger?: VoteLedgerState | null,
): boolean {
  if (!previous || !current) return false;

  // Same composed room (Lobby / Mingle / Alliance huddle): camera glides in-place.
  const prevRoom = portraitRoomIdentity(previous);
  const currRoom = portraitRoomIdentity(current);
  if (prevRoom && currRoom && prevRoom === currRoom) return false;

  // Same Visual Mode scene: VisualSceneView already handles camera/panel transitions.
  if (previous.kind === "scene" && current.kind === "scene" && previous.sceneId === current.sceneId) {
    return false;
  }

  // Same Diary Room highlight Q -> A: contestant stays planted on floor.
  if (
    previous.kind === "diary-highlight"
    && current.kind === "diary-highlight"
    && previous.highlightId === current.highlightId
    && previous.player.id === current.player.id
  ) {
    return false;
  }

  // Same Empowered Format Selection stage (Beat 1 offer -> Beat 2 speech -> Beat 3 selected).
  const prevFormat = unifiedFormatStageIdentity(previous);
  const currFormat = unifiedFormatStageIdentity(current);
  if (prevFormat && currFormat && prevFormat === currFormat) return false;

  // Empowered tally -> Format Selection for the same player animates the single player
  // directly in FormatMenuStage while cross-dissolving only the UI chrome.
  if (isEmpowerToFormatHandoff(previous, current)) return false;

  // Exit announcement -> Farewell -> Post-farewell House results for the same player keep the
  // full-body character rock-steady at identical SoloPresentation coordinates while cards fade.
  if (
    isEliminationToFarewellHandoff(previous, current)
    || isFarewellToEliminationHandoff(previous, current)
  ) {
    return false;
  }
  const prevElim = eliminationStageActorId(previous);
  const currElim = eliminationStageActorId(current);
  if (prevElim && currElim && prevElim === currElim) return false;

  // Same ballot roll-call vote ledger: ledger stays pinned while voters change.
  if (
    previousVoteLedger
    && currentVoteLedger
    && previousVoteLedger.title === currentVoteLedger.title
    && previousVoteLedger.total === currentVoteLedger.total
  ) {
    return false;
  }

  // Same Safety Chain round: chain arrows animate in place.
  if (
    previous.kind === "safety-chain"
    && current.kind === "safety-chain"
    && previous.cue.round === current.cue.round
  ) {
    return false;
  }

  // Two Names nominee -> override handoff and aggregate -> elimination result stay in place.
  if (
    previous.kind === "two-names-stage"
    && current.kind === "two-names-stage"
    && (
      (previous.cue.kind === "two_names_initial_names" && current.cue.kind === "two_names_override_draw")
      || (previous.cue.kind === "format_aggregate" && current.cue.kind === "format_elimination" && previous.cue.round === current.cue.round)
    )
  ) {
    return false;
  }

  // Same Empowered tiebreak chooser -> deciding vote keeps the chooser and pool steady.
  if (
    previous.kind === "nominee-selection"
    && current.kind === "nominee-selection"
    && previous.chooser.id === current.chooser.id
  ) {
    return false;
  }

  // Same Safety Bounce visual scene in the same round.
  if (
    previous.kind === "safety-bounce"
    && current.kind === "safety-bounce"
    && previous.scene.id === current.scene.id
  ) {
    return false;
  }

  // Avoid cross-dissolving the same solo player across adjacent solo beats.
  if (
    previous.kind === "portrait"
    && current.kind === "portrait"
    && previous.player.id === current.player.id
  ) {
    return false;
  }

  return true;
}

function werewolfSoloActorId(cue?: WerewolfWatchCue | null): string | null {
  if (!cue || cue.ballot || cue.transformation || cue.moment.mediaKey || (cue.nightAction && !cue.nightDecision)) {
    return null;
  }
  const moment = werewolfCueMoment(cue);
  if (!cue.nightDecision && !(cue.moment.entry.kind === "speech" && !moment.pack)) return null;
  return moment.actor?.fullBodyReferenceUrl ? moment.actor.id : null;
}

function werewolfRoomIdentity(cue?: WerewolfWatchCue | null): string | null {
  if (!cue || cue.moment.mediaKey) return null;
  const room = werewolfPortraitRoom(cue);
  if (!room) return null;
  const moment = werewolfCueMoment(cue);
  return JSON.stringify([
    cue.moment.snapshot.day,
    Boolean(moment.pack),
    room.roomLabel ?? null,
    room.participants.map((p) => p.id),
  ]);
}

/**
 * True when transitioning between two Werewolf cues should cross-dissolve across
 * phases or rooms (excluding same room, same ballot roll-call, transformation
 * lead-in, and adjacent solo shots already handled by WerewolfSoloShot).
 */
export function shouldCrossDissolveWerewolf(
  previous: WerewolfWatchCue | null | undefined,
  current: WerewolfWatchCue | null | undefined,
): boolean {
  if (!previous || !current) return false;
  if (previous.key === current.key) return false;

  // Same composed room (Village Hall / Pack Lair): camera glides in-place.
  const prevRoom = werewolfRoomIdentity(previous);
  const currRoom = werewolfRoomIdentity(current);
  if (prevRoom && currRoom && prevRoom === currRoom) return false;

  // Same Visual Mode scene mediaKey: VisualSceneView handles camera/panel transitions.
  if (previous.moment.mediaKey && current.moment.mediaKey && previous.moment.mediaKey === current.moment.mediaKey) {
    return false;
  }

  // Same ballot roll-call ledger.
  if (previous.ballot && current.ballot && previous.moment.cursor === current.moment.cursor) {
    return false;
  }

  // Transformation cue already owns its own entrance.
  if (current.transformation) return false;

  // Adjacent solo shots already cross-dissolve inside WerewolfSoloShot.
  if (werewolfSoloActorId(previous) && werewolfSoloActorId(current)) {
    return false;
  }

  return true;
}
