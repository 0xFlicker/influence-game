import { werewolfPortraitRoomParticipantIds } from "@influence/engine/production-moments/framing-dependencies";
import type {VisualPresentationBeat} from "@/app/games/[slug]/components/visual-presentation";
import {werewolfCueMoment, type WerewolfWatchCue} from "./werewolf-watch-model";
import {WEREWOLF_ROOMS} from "./werewolf-rooms";

/** Shared audience-safe room framing for the viewer, Studio and offline exports. */
export function werewolfPortraitRoom(cue: WerewolfWatchCue): Extract<VisualPresentationBeat, {kind:"portrait-room"}> | null {
  const moment = werewolfCueMoment(cue);
  const participantIds = werewolfPortraitRoomParticipantIds({
    entry: cue.moment.entry,
    players: cue.moment.snapshot.players,
    hasBallot: Boolean(cue.ballot),
    hasNightAction: Boolean(cue.nightAction),
  });
  if (!moment.actor || !moment.spoken || !participantIds) return null;
  const participantSet = new Set(participantIds);
  const composeRooms = cue.moment.snapshot.players.every(member => member.fullBodyReferenceUrl);
  return {kind:"portrait-room",roomNumber:null,
    roomLabel:moment.pack ? `Night ${cue.moment.snapshot.day} · Pack conversation` : `Day ${cue.moment.snapshot.day} · Village conversation`,
    participants:cue.moment.snapshot.players.filter(player => participantSet.has(player.id))
      .map(player => ({id:player.id,name:player.name,avatarUrl:player.avatarUrl,personaKey:player.personaKey,persona:"",items:player.items,
        ...(composeRooms && {fullBodyReferenceUrl:player.fullBodyReferenceUrl,headRectangle:player.headRectangle})})),
    speech:{id:cue.key,playerId:moment.actor.id,speaker:moment.speaker,text:moment.text}};
}
export function werewolfBackdrop(cue: WerewolfWatchCue) {
  if (cue.ballot) return WEREWOLF_ROOMS.vote;
  return cue.nightAction?.kind === "protect" ? WEREWOLF_ROOMS.doctor : cue.nightAction?.kind === "investigate" ? WEREWOLF_ROOMS.seer
    : cue.nightAction?.kind === "snipe" ? WEREWOLF_ROOMS.hunter : cue.nightAction?.kind === "hunt" ? WEREWOLF_ROOMS.pack
    : werewolfCueMoment(cue).pack ? WEREWOLF_ROOMS.pack : WEREWOLF_ROOMS.village;
}
