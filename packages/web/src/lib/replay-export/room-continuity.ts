import type {ExportCue} from "./cues";
import {werewolfPortraitRoom} from "../../components/games/werewolf/werewolf-room-presentation";
import {eliminationStageActorId} from "../../components/watch/stage-dissolve";

/** Context is computed from selected pictures, never mutable React render history. */
export function exportRoomContext(cue: ExportCue | undefined) {
  if (!cue) return null;
  const p = cue.picture;
  const room = p.kind === "thinking" ? p.room && {roomNumber:p.room.number,roomLabel:p.room.label,participants:p.room.players}
    : p.kind === "werewolf" && !p.scene ? werewolfPortraitRoom(p.cue)
    : p.kind === "influence" && p.beat?.kind === "portrait-room" ? p.beat : null;
  if (!room) return null;
  return {key:JSON.stringify([room.roomNumber,room.roomLabel,room.participants.map(player => player.id)]),
    actorId:p.kind === "thinking" ? p.actor.id : cue.speech?.speakerId ?? null};
}
export function exportPreviousSpeaker(current: ExportCue, previous?: ExportCue): string | null {
  if(current.previousRoomSpeakerId !== undefined) return current.previousRoomSpeakerId;
  const room = exportRoomContext(current), before = exportRoomContext(previous);
  if (room) return before?.key === room.key ? before.actorId : null;
  return previous?.picture.kind === "thinking" ? previous.picture.actor.id : previous?.speech?.speakerId ?? null;
}

function unifiedFormatSelectionActor(cue?: ExportCue): string | null {
  if (!cue || cue.picture.kind !== "influence") return null;
  const beat = cue.picture.beat;
  if (!beat) return null;
  if (beat.kind === "portrait" && beat.formatOffer) return beat.player.id;
  const target = beat.kind === "house-result" ? beat.result : beat;
  if (target.kind !== "format-result") return null;
  if (target.cue.kind === "format_menu" && target.cue.resultsPresentation && target.cue.compactEmpower) {
    return target.cue.empoweredId;
  }
  if (
    target.cue.kind === "format_selected"
    && target.cue.stage === "choice_legible"
    && target.cue.resultsPresentation
    && target.cue.compactEmpower
    && target.cue.before.offeredFormatIds
  ) {
    return target.cue.empoweredId;
  }
  return null;
}

/** Only the thought's own response, paired Diary Q→A, or continuous Empowered format selection continues its portrait. */
export function exportContinuedActor(current: ExportCue, previous?: ExportCue): string | null {
  if (
    previous?.picture.kind === "influence" && previous.picture.beat?.kind === "diary-highlight"
    && current.picture.kind === "influence" && current.picture.beat?.kind === "diary-highlight"
    && previous.picture.beat.highlightId === current.picture.beat.highlightId
    && previous.picture.beat.player.id === current.picture.beat.player.id
  ) {
    return current.picture.beat.player.id;
  }
  const formatActor = unifiedFormatSelectionActor(current);
  if (formatActor && formatActor === unifiedFormatSelectionActor(previous)) {
    return formatActor;
  }
  const prevEliminationActor = previous?.picture.kind === "influence" ? eliminationStageActorId(previous.picture.beat) : null;
  if (
    prevEliminationActor
    && current.picture.kind === "influence"
    && current.picture.beat?.kind === "portrait"
    && current.picture.beat.purpose === "Farewell"
    && current.picture.beat.player.id === prevEliminationActor
  ) {
    return prevEliminationActor;
  }
  if (previous?.picture.kind !== "thinking" || current.picture.kind === "thinking"
    || JSON.stringify(current.source) !== JSON.stringify(previous.source)) return null;
  const actorId = current.picture.kind === "werewolf" ? current.picture.cue.ballot?.current.voterId ?? current.speech?.speakerId
    : current.picture.kind === "influence" && (current.picture.beat?.kind === "portrait" || current.picture.beat?.kind === "diary-highlight") ? current.picture.beat.player.id : current.speech?.speakerId;
  return actorId === previous.picture.actor.id ? actorId : null;
}
