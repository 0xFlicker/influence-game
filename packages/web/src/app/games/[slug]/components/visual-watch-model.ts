import { decisionSpeechPolicy, twoNamesDecisionSpeechAction } from "@influence/engine/influence-decision-speech";
import {voteSceneIdentity} from "./vote-ledger-model";
import {resultRoom} from "./influence-rooms";
import type { AcceptedVisualScene } from "@influence/engine/visual-mode";
import type { GamePlayer, GameWatchReplayFrame, TranscriptEntry } from "@/lib/api";
import { visualSpeechDurationMs } from "@influence/engine/visual-speech";
import type { PresentationCue } from "./types";
import type { VisualPresentationBeat } from "./visual-presentation";
import { soloPresentationDurationMs } from "./solo-presentation-timing";
import { sceneSpeechDurationMs } from "./scene-speech-timing";
import { isSafetyBounceSceneCue, safetyBounceLobbyScene } from "./safety-bounce-scene-model";
import { allianceIntroductionDurationMs } from "@influence/engine/alliance-introductions";
import {portraitRoomDurationMs, portraitRoomPageCount, PORTRAIT_ROOM_PAGE_HOLD_MS} from "./portrait-room-pagination";

/** Historical speaker/audience fields are seat IDs or exact frozen names, never dialogue prose. */
export function resolveTranscriptPlayer(token: string | null | undefined, players: readonly GamePlayer[]) {
  if (!token) return undefined;
  const seat = players.find(player => player.id === token);
  if (seat) return seat;
  const matches = players.filter(player => player.name === token);
  return matches.length === 1 ? matches[0] : undefined;
}

function isMingleDialogue(message: TranscriptEntry) {
  return message.scope === "mingle" || message.scope === "huddle" || (message.scope === "whisper" && (message.phase === "MINGLE" || message.phase === "FORMAT_MINGLE"));
}

/** Reserve solo staging from committed transcript metadata, never image load timing. */
export function isSoloTranscript(message: TranscriptEntry): boolean {
  if (message.diaryHighlight) return true;
  return Boolean(!message.anonymous && (message.decisionSpeech || message.acceptedBallot || ((message.speakerPlayerId || message.fromPlayerId)
    && (message.phase === "RETROSPECTIVE" || message.presentationPurpose === "farewell" || message.phase === "INTRODUCTION" || message.scope === "diary" || (!message.visualScene && message.phase !== "LOBBY" && !isMingleDialogue(message))))));
}

export function transcriptPresentationDurationMs(message: TranscriptEntry, players: readonly GamePlayer[] = [], frames: readonly GameWatchReplayFrame[] = [], composeRooms = false) {
  if (message.allianceIntroduction) return allianceIntroductionDurationMs(message.text, message.allianceIntroduction.memberIds.length);
  const dialogue = message.formalSpeech?.text ?? message.text;
  const text = message.acceptedBallot ? players.find(player => player.id === message.acceptedBallot!.targetId)?.name ?? dialogue : dialogue;
  const lobbyCount=largeLobbyCastCount(message,players,frames);
  if(composeRooms && lobbyCount>8)return portraitRoomDurationMs(text,lobbyCount);
  return isSoloTranscript(message) ? soloPresentationDurationMs(text)
    : message.anonymous || message.speakerPlayerId || message.fromPlayerId
      ? largeSocialCastCount(message) > 4 ? portraitRoomDurationMs(text, largeSocialCastCount(message)) : sceneSpeechDurationMs(text) : visualSpeechDurationMs(text);
}

export function largeLobbyCastCount(message:TranscriptEntry,players:readonly GamePlayer[],frames:readonly GameWatchReplayFrame[]):number {
  if(message.phase!=="LOBBY" || message.visualScene || !(message.speakerPlayerId || message.fromPlayerId))return 0;
  const sequence=message.firstDurableEventSequence;
  const frame=frames.findLast(frame=>sequence!=null ? frame.sequence<=sequence : frame.round<message.round || frame.round===message.round && frame.phase==="LOBBY");
  return (frame?.players ?? players).filter(player=>player.status==="alive").length;
}

export function largeSocialCastCount(message: TranscriptEntry): number {
  if (!isMingleDialogue(message)) return 0;
  return new Set([message.speakerPlayerId ?? message.fromPlayerId, ...(message.allianceSession?.memberIds ?? message.toPlayerIds ?? [])].filter(Boolean)).size;
}

export function socialCastMinimumThinkingMs(message: TranscriptEntry): number | undefined {
  const count = largeSocialCastCount(message);
  return count > 4 ? portraitRoomPageCount(count) * PORTRAIT_ROOM_PAGE_HOLD_MS : undefined;
}

export interface VisualWatchData {
  publicationSnapshot?: Record<string, number>;
  bindings?: Record<string, string>;
  enabled: boolean;
  status: "preparing" | "recovery" | null;
  portraits: Record<string, string>;
  fullBodyHeads?: Record<string, import("@influence/engine/character-portrait").HeadRectangle>;
  fullBodies?: Record<string, string>;
  scenes: Array<Omit<AcceptedVisualScene, "annotatedImageUrl"> & { afterDialogueSequence: number; mediaVersionId?: string | null; publicationRevision?: number; huddleOnly?: true }>;
}

/** Camera continuity follows adjacent canonical pictures, never navigation history. */
export function previousPortraitRoomSpeaker(current: VisualPresentationBeat | null, previous: VisualPresentationBeat | null): string | null {
  if (current?.kind !== "portrait-room" || previous?.kind !== "portrait-room") return null;
  const key = (room: Extract<VisualPresentationBeat, {kind:"portrait-room"}>) => JSON.stringify([room.roomNumber, room.roomLabel, room.participants.map(player => player.id)]);
  return key(current) === key(previous) ? previous.speech.playerId : null;
}

export function visualWatchPresentation(data: VisualWatchData, cue: PresentationCue | null, message: TranscriptEntry | null, players: readonly GamePlayer[], priorMessages: readonly TranscriptEntry[] = [], frames: readonly GameWatchReplayFrame[] = []): { rooms: AcceptedVisualScene[]; beat: VisualPresentationBeat | null } {
  const rooms: AcceptedVisualScene[] = [];
  if (message?.entrySequence !== undefined) {
    for (const scene of data.scenes) {
      if (scene.huddleOnly || scene.afterDialogueSequence >= message.entrySequence) continue;
      const index = rooms.findIndex((room) => room.roomId === scene.roomId);
      const accepted = { ...scene, annotatedImageUrl: "" };
      if (index < 0) rooms.push(accepted);
      else if (rooms[index]!.version < scene.version) rooms[index] = accepted;
    }
  }
  const composeRooms = players.every(member => data.fullBodies?.[member.id]);
  const roomPlayer = (player: GamePlayer) => ({ ...player, avatarUrl: data.portraits[player.id] ?? player.avatarUrl,
    ...(composeRooms && {
      fullBodyReferenceUrl:data.fullBodies?.[player.id], headRectangle:data.fullBodyHeads?.[player.id]}) });
  let beat: VisualPresentationBeat | null = null;
  if (cue?.source === "classic" && cue.houseResultCue && message) {
    const result = visualWatchPresentation(data, cue.houseResultCue, null, players, priorMessages, frames);
    if (result.beat) return {rooms: result.rooms, beat:{kind:"house-result", result:result.beat, text:message.text}};
  }
  if (cue?.source === "classic" && cue.resultsPresentation && cue.houseSummary && message?.houseResult) {
    const event = frames.find(frame => frame.sequence === message.houseResult!.eventSequence)?.viewerDecisionEvent;
    const named = (id:string) => players.find(player=>player.id===id)?.name ?? "Player";
    if (event?.type === "council.elimination_resolved" || event?.type === "power.candidates_resolved") {
      const ids = event.type === "council.elimination_resolved" ? [event.payload.eliminated] : event.payload.autoEliminated ? [event.payload.autoEliminated] : event.payload.candidates ?? [];
      const headline = event.type === "council.elimination_resolved" ? `${named(event.payload.eliminated)} leaves the game` : event.payload.autoEliminated ? `${named(event.payload.autoEliminated)} leaves automatically` : "Council candidates";
      const detail = event.type === "council.elimination_resolved" ? `${event.payload.method} · ${players.map(player => ({name:player.name,count:Object.values(event.payload.tally.votes).filter(id=>id===player.id).length})).filter(row=>row.count>0).map(row=>`${row.name}: ${row.count}`).join(" · ")}` : event.payload.method;
      return {rooms,beat:{kind:"house-result",text:message.text,result:{kind:"canonical-result",headline,detail,players:players.filter(player=>ids.includes(player.id)).map(player=>({...player,avatarUrl:data.portraits[player.id] ?? player.avatarUrl}))}}};
    }
  }
  const formal = message?.formalSpeech;
  const addressee = formal && "targetId" in formal ? players.find(player => player.id === formal.targetId)?.name : undefined;
  const formalLabel = formal && (
    addressee && formal.kind !== "defense"
      ? `${{ accusation: "Accuses", jury_question: "Question to", jury_answer: "Answer to" }[formal.kind]} ${addressee}`
      : { accusation: "Accusation", defense: "Defense", jury_question: "Jury question", jury_answer: "Jury answer" }[formal.kind]
  );
  const formalDialogue = formal && { text: formal.text, formalLabel };
  const portrait = (id: string, text: string, purpose: Extract<VisualPresentationBeat, {kind: "portrait"}>["purpose"], caption?: string, ballotPurpose?: "empower" | "council") => {
    const player = players.find((entry) => entry.id === id);
    if (player) beat = { kind: "portrait", purpose, caption, ballotPurpose, player: { ...player, avatarUrl: data.portraits[id] ?? player.avatarUrl, fullBodyReferenceUrl: data.fullBodies?.[id], headRectangle: data.fullBodyHeads?.[id] }, speech: { id: cue?.key ?? String(message?.id), playerId: id, speaker: player.name, text, ...formalDialogue } };
  };
  if (cue?.source === "endgame") {
    if (cue.kind === "endgame_winner") {
      const winner = players.find(player => player.id === cue.playerId);
      if (winner) beat = { kind: "winner", ...(cue.resultsPresentation && {backgroundUrl:resultRoom("END"), ...(cue.resultVotes && {counts:players.map(p=>({name:p.name,votes:Object.values(cue.resultVotes!).filter(id=>id===p.id).length})).filter(row=>row.votes>0)})}), winner: { ...winner, avatarUrl: data.portraits[winner.id] ?? winner.avatarUrl, fullBodyReferenceUrl: data.fullBodies?.[winner.id] },
        standings: players.filter(player => player.id !== winner.id).map(player => ({ ...player,
          avatarUrl: data.portraits[player.id] ?? player.avatarUrl,
          placement: cue.standings?.find(entry => entry.playerId === player.id)?.placement ?? null,
          juryMember: cue.juryVoterIds?.includes(player.id) ?? false,
        })).sort((a, b) => (a.placement ?? Infinity) - (b.placement ?? Infinity)) };
    } else if (cue.ballot) {
      const target = players.find((player) => player.id === cue.ballot!.targetId);
      if (target) portrait(cue.ballot.voterId, cue.spokenMessage ?? target.name, "Ballot", cue.ballot.purpose === "winner" ? "Vote for winner" : cue.ballot.juryTiebreaker ? "Jury tiebreak · Vote to eliminate" : "Vote to eliminate");
    } else {
      const name = players.find((player) => player.id === cue.playerId)?.name ?? "Player";
      const player = players.find(player => player.id === cue.playerId);
      beat = cue.resultsPresentation && player
        ? {kind:"elimination-result", player:{...player, avatarUrl:data.portraits[player.id] ?? player.avatarUrl}, ...(cue.resultJuryVotes && Object.keys(cue.resultJuryVotes).length > 0 && {juryCounts:players.map(p=>({name:p.name,votes:Object.values(cue.resultJuryVotes!).filter(id=>id===p.id).length})).filter(row=>row.votes>0)}), ...(cue.resultVotes && {counts:players.map(p => ({name:p.name,votes:Object.values(cue.resultVotes!).filter(id=>id===p.id).length})).filter(row=>row.votes>0)})}
        : { kind: "house", text: `${name} is out.` };
    }
    if (cue.resultsPresentation && beat && message?.dialogueKind === "house_summary") return {rooms,beat:{kind:"house-result",result:beat,text:message.text}};
    return { rooms, beat };
  }
  if (cue?.source === "format") {
    const twoNamesRoster = () => players.map(player => ({...player, avatarUrl:data.portraits[player.id] ?? player.avatarUrl, fullBodyReferenceUrl:data.fullBodies?.[player.id], headRectangle:data.fullBodyHeads?.[player.id]}));
    if (cue.kind === "format_selected" && cue.stage === "rules_reveal") return {rooms, beat:{kind:"format-result",cue,roster:twoNamesRoster()}};
    if (twoNamesDecisionSpeechAction(cue.kind) && cue.decisionSpeechEntry) {
      const actor = players.find(player => player.id === cue.decisionSpeechEntry!.decisionSpeech!.actorId);
      if (actor) return {rooms, beat: {kind:"two-names-decision", cue, roster:twoNamesRoster(),
        player:{...actor, avatarUrl:data.portraits[actor.id] ?? actor.avatarUrl, fullBodyReferenceUrl:data.fullBodies?.[actor.id], headRectangle:data.fullBodyHeads?.[actor.id]},
        speech:{id:cue.key,playerId:actor.id,speaker:actor.name,text:cue.decisionSpeechEntry.text}}};
    }
    if (((cue.kind === "format_aggregate" || cue.kind === "format_elimination") && cue.after.activeFormatId === "two_names") || twoNamesDecisionSpeechAction(cue.kind) || ["two_names_empowered_intro", "two_names_override_draw", "two_names_mingle_complete"].includes(cue.kind)) {
      return {rooms, beat:{kind:"two-names-stage",cue,roster:twoNamesRoster()}};
    }
    if (cue.kind === "format_tiebreak" || cue.kind === "format_deciding_vote") {
      const chooser = players.find(player => player.id === cue.tiebreakerId);
      const ids = cue.kind === "format_tiebreak" ? cue.tiedPlayerIds : cue.after.resolution?.tiedPlayerIds ?? [];
      if (chooser && ids.length) return {rooms, beat: {kind: "nominee-selection",
        chooser: {...chooser, avatarUrl: data.portraits[chooser.id] ?? chooser.avatarUrl, fullBodyReferenceUrl: data.fullBodies?.[chooser.id], headRectangle:data.fullBodyHeads?.[chooser.id]},
        nominees: ids.flatMap(id => {const player = players.find(p => p.id === id);return player ? [{...player, avatarUrl: data.portraits[id] ?? player.avatarUrl}] : []}),
        speech: cue.spokenMessage ? {id: cue.key, playerId: chooser.id, speaker: chooser.name, text: cue.spokenMessage} : undefined,
        selectedId: cue.kind === "format_deciding_vote" ? cue.targetId : null,
      }};
    }
    if (cue.kind === "safety_bounce_started" || cue.kind === "safety_bounce_pointer") {
      const actorId = cue.kind === "safety_bounce_pointer" ? cue.actorId : cue.starterId;
      return {rooms, beat: {kind: "safety-chain", cue,
        roster: players.map(player => ({...player, avatarUrl: data.portraits[player.id] ?? player.avatarUrl, fullBodyReferenceUrl: data.fullBodies?.[player.id], headRectangle:data.fullBodyHeads?.[player.id]})),
        speech: cue.spokenMessage ? {id: cue.key, playerId: actorId, speaker: players.find(p => p.id === actorId)?.name ?? actorId, text: cue.spokenMessage} : undefined}};
    }
    if (isSafetyBounceSceneCue(cue)) {
      const lobby = safetyBounceLobbyScene(data, cue, priorMessages);
      if (lobby) return { rooms: [lobby], beat: { kind: "safety-bounce", scene: lobby, cue, roster: players } };
    }
    if (cue.kind === "format_deciding_vote") {
      const target = players.find(player => player.id === cue.targetId);
      if (target) portrait(cue.tiebreakerId, target.name, "Ballot", "Deciding vote · Vote to eliminate");
    } else if (cue.kind === "two_names_plea" && cue.status === "accepted" && cue.text) {
      portrait(cue.speakerId, cue.text, "Plea", `Final plea · ${cue.ordinal + 1} of 2`);
    } else if (cue.visualBallot) {
      const ballot = cue.visualBallot;
      const target = players.find((player) => player.id === ballot.targetId);
      if (target) portrait(ballot.voterId, cue.spokenMessage ?? target.name, "Ballot", ballot.revote ? "Revote to empower" : "Vote to empower", "empower");
    } else if (cue.kind === "format_roll_call") {
      const ballot = cue.ballot;
      const target = players.find((player) => player.id === ballot.targetId)?.name;
      const text = ballot.forfeited ? "Ballot forfeited." : target ? target : null;
      if (text) portrait(ballot.voterId, cue.spokenMessage ?? text, "Ballot", ballot.polarity === "save" ? "Vote to save" : "Vote to eliminate");
    }
    if (!beat && cue.resultsPresentation) beat = {kind:"format-result", cue, roster:twoNamesRoster()};
    return { rooms, beat };
  }
  if (cue?.source === "house") return { rooms, beat: { kind: "house", text: null, title: cue.title, ...(cue.resultsPresentation && {backgroundUrl:resultRoom(cue.phase)}) } };
  if (!message) return { rooms, beat };
  if (message.allianceIntroduction) {
    const introduction = message.allianceIntroduction;
    return { rooms, beat: { kind: "alliance-introduction", allianceName: introduction.allianceName,
      participants: introduction.memberIds.map(id => {
        const player = players.find(player => player.id === id);
        if (!player) throw new Error("Alliance introduction member is missing from the frozen roster");
        return { ...player, avatarUrl: data.portraits[id] ?? player.avatarUrl };
      }), text: message.text } };
  }
  if (message.diaryHighlight) {
    const highlight = message.diaryHighlight;
    const player = players.find(entry => entry.id === highlight.playerId);
    if (player) {
      const binding = message.entrySequence !== undefined ? data.bindings?.[message.entrySequence] : undefined;
      const diarySceneRow = (binding ? data.scenes.find(scene => scene.id === binding) : undefined)
        ?? data.scenes.find(scene => scene.roomId === "diary"
          && scene.participantIds.length === 1 && scene.participantIds[0] === player.id);
      const diaryScene: AcceptedVisualScene | null = diarySceneRow
        ? { ...diarySceneRow, annotatedImageUrl: "" }
        : null;
      const isAnswer = highlight.role === "answer";
      return {
        rooms,
        beat: {
          kind: "diary-highlight",
          highlightId: highlight.highlightId,
          role: highlight.role,
          ...(highlight.isJuror ? { isJuror: true } : {}),
          player: {
            ...player,
            avatarUrl: data.portraits[player.id] ?? player.avatarUrl,
            fullBodyReferenceUrl: data.fullBodies?.[player.id],
            headRectangle: data.fullBodyHeads?.[player.id],
          },
          scene: diaryScene,
          speech: {
            id: cue?.key ?? String(message.id),
            playerId: isAnswer ? player.id : null,
            speaker: isAnswer ? player.name : "The House",
            text: message.text,
          },
        },
      };
    }
  }
  const speakerToken = message.anonymous ? null : message.speakerPlayerId ?? message.fromPlayerId;
  const speaker = resolveTranscriptPlayer(speakerToken, players);
  const speakerId = speaker?.id ?? speakerToken;
  if (message.decisionSpeech) {
    portrait(message.decisionSpeech.actorId, message.text, "Decision", message.decisionSpeech.action === "format-pick" ? "Format choice" : "Decision", message.decisionSpeech.action === "format-pick" ? "empower" : "council");
    if (beat) {
      const portraitBeat = beat as Extract<VisualPresentationBeat, { kind: "portrait" }>;
      portraitBeat.thinkingAllowed = decisionSpeechPolicy(message.decisionSpeech.action)?.thinking ?? false;
      if (message.decisionSpeech.action === "format-pick") {
        const seq = message.firstDurableEventSequence ?? cue?.canonicalSequence ?? Infinity;
        const menuEvent = frames.findLast((frame) =>
          frame.sequence <= seq
          && frame.round === message.round
          && frame.viewerDecisionEvent?.type === "format.menu_offered"
          && frame.viewerDecisionEvent.payload.empoweredId === message.decisionSpeech!.actorId,
        )?.viewerDecisionEvent;
        if (menuEvent?.type === "format.menu_offered") {
          portraitBeat.formatOffer = [...menuEvent.payload.offeredFormatIds];
        }
      }
    }
  }
  else if (message.acceptedBallot) {
    const ballot = message.acceptedBallot;
    const target = players.find((player) => player.id === ballot.targetId);
    if (target) portrait(ballot.voterId, cue?.spokenMessage ?? target.name, "Ballot", ballot.purpose === "winner" ? "Vote for winner" : `Vote to ${ballot.purpose}`, ballot.purpose === "empower" ? "empower" : "council");
  }
  else if (message.phase === "RETROSPECTIVE" && speakerId) {
    const prefix = frames.filter(frame => frame.sequence <= (message.firstDurableEventSequence ?? cue?.canonicalSequence ?? 0));
    const winner = prefix.findLast(frame => frame.viewerDecisionEvent?.type === "jury.winner_determined")?.viewerDecisionEvent;
    const exit = prefix.find(frame => frame.viewerDecisionEvent?.type === "player.eliminated" && frame.viewerDecisionEvent.payload.playerId === speakerId);
    const part = winner?.type === "jury.winner_determined" && winner.payload.winnerId === speakerId ? "Winner"
      : exit ? `Eliminated · Round ${exit.round}` : winner ? "Finalist" : "Contestant";
    portrait(speakerId, message.text, "Retrospective", `Retrospective · ${part}`);
  }
  else if (message.presentationPurpose === "farewell" && speakerId) portrait(speakerId, message.text, "Farewell");
  else if (message.phase === "INTRODUCTION" && speakerId) portrait(speakerId, message.text, "Introduction");
  else if (message.scope === "diary" && speakerId) portrait(speakerId, message.text, "Diary");
  else {
    const binding = message.entrySequence !== undefined ? data.bindings?.[message.entrySequence] : undefined;
    const target = data.scenes.find(scene => scene.id === (binding ?? message.visualScene?.id)
      && (!scene.huddleOnly || message.scope === "huddle" && binding === scene.id)
      && message.entrySequence !== undefined && scene.afterDialogueSequence < message.entrySequence);
    if (message.phase === "LOBBY" && speaker && !target) {
      const sequence = message.firstDurableEventSequence ?? cue?.canonicalSequence;
      const frame = frames.findLast(frame => sequence != null ? frame.sequence <= sequence
        : frame.round < message.round || (frame.round === message.round && frame.phase === "LOBBY"));
      // Callers supply replay-position status for historical runs without frames.
      const aliveIds = frame ? new Set(frame.players.filter(player => player.status === "alive").map(player => player.id)) : null;
      const participants = players.filter(player => aliveIds ? aliveIds.has(player.id) : player.status === "alive");
      return { rooms, beat: { kind: "portrait-room", roomNumber: null, roomLabel: "Lobby",
        participants: participants.map(roomPlayer),
        speech: { id: String(message.id), playerId: speaker.id, speaker: speaker.name, text: message.text } } };
    }
    if (isMingleDialogue(message) && speaker) {
      const audience = message.allianceSession?.memberIds ?? message.toPlayerIds ?? target?.participantIds ?? [];
      const ids = new Set([speaker.id, ...audience.flatMap(token => {
        const player = resolveTranscriptPlayer(token, players);
        return player ? [player.id] : [];
      })]);
      const participants = players.filter(player => ids.has(player.id));
      // A published image backfilled for this huddle already contains its whole cast.
      if (!target || !target.huddleOnly && participants.some(player => !data.fullBodies?.[player.id])) {
        return { rooms, beat: { kind: "portrait-room", roomNumber: message.roomId ?? null, paginateLargeCast:true,
          roomLabel: message.allianceSession?.allianceName,
          participants: participants.map(roomPlayer),
          speech: { id: String(message.id), playerId: speaker.id, speaker: speaker.name, text: message.text } } };
      }
    }
    if (target) {
      // An explicit canonical binding wins over another version of this room.
      // A newer image may have a different cast, even at the same watch step.
      const index = rooms.findIndex(room => room.roomId === target.roomId);
      if (index >= 0) rooms[index] = { ...target, annotatedImageUrl: "" };
      else rooms.push({ ...target, annotatedImageUrl: "" });
      beat = { kind: "scene", sceneId: target.id, roomId: target.roomId, roomLabel: message.allianceSession?.allianceName ?? (target.huddleOnly ? "Alliance huddle" : undefined),
        ...(largeSocialCastCount(message) > 4 && cue ? {speechDurationMs:cue.baseDurationMs} : {}), speech: speakerId || message.anonymous ? {
        id: String(message.id), playerId: message.anonymous ? null : speakerId,
        portrait: speakerId ? { avatarUrl: data.portraits[speakerId] ?? players.find(p => p.id === speakerId)?.avatarUrl, persona: players.find(p => p.id === speakerId)?.persona ?? "", personaKey: players.find(p => p.id === speakerId)?.personaKey } : undefined,
        speaker: message.anonymous ? "Anonymous" : players.find((player) => player.id === speakerId)?.name ?? message.fromPlayerName ?? "Player", text: message.text, ...formalDialogue,
      } : null };
    }
    if (!beat && message.anonymous) beat = { kind: "anonymous", speech: { id: String(message.id), playerId: null, speaker: "Anonymous", text: message.text } };
    else if (!beat && speakerId) {
      portrait(speakerId, message.text, "Conversation");
    }
    if (!speakerId && !message.anonymous) beat = { kind: "house", text: message.text, ...(cue?.resultsPresentation && {backgroundUrl:resultRoom(cue.phase)}) };
  }
  // Keep unresolved saved attribution readable in every speech phase without assigning it to a seat.
  if (!beat && speakerId) {
    const name = message.fromPlayerName ?? speakerId;
    const purpose = message.phase === "INTRODUCTION" ? "Introduction" : message.presentationPurpose === "farewell" ? "Farewell" : message.scope === "diary" ? "Diary" : "Conversation";
    beat = { kind: "portrait", purpose, player: { id: speakerId, name, persona: "" },
      speech: { id: String(message.id), playerId: null, speaker: name, text: message.text, ...formalDialogue } };
  }
  return { rooms, beat };
}


/** Expand only at the canonical tally reveal, preserving the existing result cue. */
export function paceVisualBallots(cues: readonly PresentationCue[], players: readonly GamePlayer[]): PresentationCue[] {
  const expanded = cues.flatMap((cue): PresentationCue[] => {
    if (cue.source !== "format") return [cue.source === "endgame" && cue.ballot ? { ...cue, speechPresentation: "solo" } : cue];
    if (cue.kind === "empowered_tally" || cue.kind === "empowered_tie") {
      const revote = cue.kind === "empowered_tally" && Boolean(cue.resolutionMethod);
      const receipts = revote
        ? cue.receipts.flatMap(receipt => receipt.revoteTargetId ? [{ voterId: receipt.voterId, targetId: receipt.revoteTargetId, revote: true }] : [])
        : cue.receipts.map(receipt => ({ voterId: receipt.voterId, targetId: receipt.targetId, revote: false }));
      const portraits = receipts.map((receipt, index) => {
        const name = players.find((player) => player.id === receipt.targetId)?.name ?? "Player";
        return { ...cue, key: `${cue.key}:visual-ballot:${index}`, before: cue.before, after: cue.before,
          visualBallot: { ...receipt, purpose: "empower" as const }, speechPresentation: "solo" as const, baseDurationMs: soloPresentationDurationMs(name) };
      });
      return [...portraits, cue];
    }
    if (cue.kind === "format_tiebreak" || cue.kind === "format_deciding_vote") return [{...cue, baseDurationMs: cue.kind === "format_tiebreak" ? 3600 : 4400}];
    if (cue.kind === "format_roll_call" || cue.kind === "two_names_plea") {
      const beat = visualWatchPresentation({ enabled: true, status: null, portraits: {}, scenes: [] }, cue, null, players).beat;
      if (beat?.kind === "portrait") return [{ ...cue, speechPresentation: "solo", baseDurationMs: soloPresentationDurationMs(beat.speech.text) }];
    }
    return [cue];
  });
  return expanded.flatMap((cue, index) => {
    const group = voteSceneIdentity(cue);
    const next = expanded[index + 1];
    return group && (!next || voteSceneIdentity(next) !== group)
      ? [cue, {...cue, key: `${cue.key}:tally`, voteSummary: true, baseDurationMs: 3200}]
      : [cue];
  });
}
