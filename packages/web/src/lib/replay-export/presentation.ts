import type { ProductionFrameRange } from "@influence/engine/production-moments/settings";
import { werewolfThoughtRetainsScene } from "@influence/engine/production-moments/framing-dependencies";
import {werewolfPortraitRoom, werewolfBackdrop} from "../../components/games/werewolf/werewolf-room-presentation";
import {influenceRoomBackground} from "../../app/games/[slug]/components/influence-rooms";
import type {ExportCue, ExportPicture} from "./cues";
import {withCanonicalIR} from "./presentation-ir";
import {compileTiming, type TimingProfile, type CompiledTiming} from "./timing";
import {compileAudio, type AudioSchedule} from "./audio";
import type {CachedAsset} from "./assets";
import {clampPresentationRange} from "./manifest";
import {SOLO_READ_START_MS} from "../../app/games/[slug]/components/solo-presentation-timing";
import {exportContinuedActor} from "./room-continuity";
import {joinsHouseResult} from "../../app/games/[slug]/components/result-presentation";

export interface PresentationMoment {
  id: string;
  /** One opening may contain several authored shots; no shot is separately selectable. */
  segments: readonly ExportCue[];
}
export interface CompiledPresentation {
  momentIds: string[];
  moments: {id: string; startFrame: number; contentFrame: number; endFrame: number; sourceOrder: number}[];
  joinedResults?: Record<string, string>;
  cues: ExportCue[];
  timeline: CompiledTiming[];
  audio: AudioSchedule;
  range?: ProductionFrameRange;
}

type ThinkingPicture = Extract<ExportPicture, {kind:"thinking"}>;

/** Extract framing context, never an omitted speech response, into a private thought shot. */
export function thinkingPicture(cue: ExportCue, actorId = cue.speech?.speakerId): ThinkingPicture {
  const picture = cue.picture;
  if (!actorId) throw new Error(`Thinking has no accepted actor: ${cue.timing.key}`);
  const sourceElapsedMs = cue.timing.speech?.showAtMs ?? 650;
  if (picture.kind === "werewolf") {
    const actor = picture.cue.moment.snapshot.players.find(player => player.id === actorId);
    if (!actor) throw new Error(`Thinking actor is absent from source roster: ${actorId}`);
    const room = werewolfPortraitRoom(picture.cue);
    return {kind:"thinking",gameKind:"werewolf",actor:{id:actor.id,name:actor.name,persona:"",
      avatarUrl:actor.avatarUrl,fullBodyReferenceUrl:actor.fullBodyReferenceUrl,
      personaKey:actor.personaKey,headRectangle:actor.headRectangle}, roleLabel:picture.cue.moment.snapshot.audience === "omniscient" ? actor.role ?? undefined : undefined,
      // Ballots use the voting set even when their accepted action has village imagery.
      scene:picture.cue.ballot || !werewolfThoughtRetainsScene(picture.cue.moment.entry) ? null : picture.scene,sourceElapsedMs,backgroundUrl:werewolfBackdrop(picture.cue),ballotFraming:Boolean(picture.cue.ballot),
      ...(!picture.scene && room && {room:{number:room.roomNumber,label:room.roomLabel,players:room.participants,backgroundUrl:werewolfBackdrop(picture.cue),floorPerspective:true}})};
  }
  if (picture.kind !== "influence") throw new Error("This presentation cannot own a thought");
  const beat = picture.beat;
  const rosterActor = picture.roster.find(player => player.id === actorId);
  const actor = beat?.kind === "portrait" && beat.player.id === actorId ? beat.player
    : beat?.kind === "diary-highlight" && beat.player.id === actorId ? beat.player
    : beat?.kind === "nominee-selection" && beat.chooser.id === actorId ? beat.chooser
    : beat?.kind === "portrait-room" ? beat.participants.find(player => player.id === actorId) ?? rosterActor : rosterActor;
  if (!actor) throw new Error(`Thinking actor is absent from source roster: ${actorId}`);
  const backgroundUrl = beat ? influenceRoomBackground(beat,picture.ledger) : undefined;
  return {kind:"thinking",gameKind:"influence",actor:{...actor,persona:actor.persona ?? ""},sourceElapsedMs,backgroundUrl,ballotFraming:Boolean(picture.ledger),
    ...(beat?.kind === "diary-highlight" && !beat.scene && {diaryFraming:true}),
    ...(beat?.kind === "nominee-selection" && {
      nomineeSelection:{kind:"nominee-selection" as const,chooser:beat.chooser,nominees:beat.nominees,selectedId:null},
    }),
    ...(beat?.kind === "safety-chain" && beat.cue.kind === "safety_bounce_pointer" && {
      chain:{kind:"safety-chain-thinking" as const,board:beat.cue.before.safetyBounce!,actorId,round:beat.cue.round,
        roster:beat.roster.map(player => ({id:player.id,name:player.name,persona:player.persona,personaKey:player.personaKey,
          avatarUrl:player.avatarUrl,status:player.status,shielded:player.shielded,fullBodyReferenceUrl:player.fullBodyReferenceUrl,headRectangle:player.headRectangle}))},
    }),
    scene:beat?.kind === "scene" ? picture.rooms.find(scene => scene.id === beat.sceneId) ?? null
      : beat?.kind === "diary-highlight" ? beat.scene ?? null : null,
    ...(beat?.kind === "scene" && beat.roomLabel && {sceneRoomLabel:beat.roomLabel}),
    ...(beat?.kind === "portrait-room" && {room:{number:beat.roomNumber,label:beat.roomLabel,players:beat.participants,backgroundUrl,floorPerspective:true,paginateLargeCast:beat.paginateLargeCast}})};
}

export function thinkingSegment(cue: ExportCue, id: string, text: string, actorId?: string,
  transformation?: ThinkingPicture["transformation"]): ExportCue & {picture: ThinkingPicture} {
  if (!text.trim()) throw new Error(`Empty thinking moment: ${id}`);
  const picture = thinkingPicture(cue, actorId);
  if (transformation) picture.transformation = transformation;
  const huddleEntrance = cue.source.kind === "influence" && cue.source.huddleSessionId && (picture.scene || picture.room)
    ? picture.sourceElapsedMs : 0;
  const leadIn = transformation?.durationMs ?? huddleEntrance;
  const establishment = transformation ? picture.sourceElapsedMs - transformation.durationMs : !huddleEntrance && picture.room ? 650 : 0;
  return withCanonicalIR({momentId:id,label:cue.label,source:cue.source,picture,speech:null,music:cue.music,activeFormatId:cue.activeFormatId,previousRoomSpeakerId:cue.previousRoomSpeakerId,
    timing:{key:id,kind:"thinking",baseDurationMs:1,speech:null,thinking:text,sourceElapsedMs:picture.sourceElapsedMs,minimumThinkingMs:cue.timing.minimumThinkingMs,
      ...(leadIn && {thinkingLeadInMs:leadIn}), ...(establishment && {thinkingEstablishMs:establishment})}});
}

/** The complete game-owned source is projected before this presentation-only selection. */
export function compilePresentation(input: {
  source: readonly PresentationMoment[];
  selectedIds: readonly string[];
  profile: TimingProfile;
  fps: number;
  assets: Record<string, CachedAsset>;
  music: boolean;
  volume?: number;
  range?: ProductionFrameRange;
}): CompiledPresentation {
  const byId = new Map(input.source.map((moment,sourceOrder) => [moment.id,{moment,sourceOrder}]));
  if (byId.size !== input.source.length) throw new Error("Duplicate presentation moment");
  const selected = new Set(input.selectedIds);
  if (selected.size !== input.selectedIds.length) throw new Error("Duplicate selected moment");
  for (const id of selected) if (!byId.has(id)) throw new Error(`Unknown selected moment: ${id}`);
  const ordered = [...byId.values()].filter(({moment}) => selected.has(moment.id));
  if (ordered.some(({moment},index) => moment.id !== input.selectedIds[index]))
    throw new Error("Selection must preserve source order");
  if (!ordered.length) return {momentIds:[],moments:[],cues:[],timeline:[],audio:{clips:[],durationMs:0}};
  const joinedResults: Record<string, string> = Object.create(null);
  const reordered: typeof ordered = [];
  const consumedSummary = new Set<number>();
  for (let index = 0; index < ordered.length; index++) {
    if (consumedSummary.has(index)) continue;
    const current = ordered[index]!;
    const next = ordered[index + 1];
    const afterNext = ordered[index + 2];
    const currentPic = current.moment.segments.length === 1 ? current.moment.segments[0]!.picture : null;
    const nextPic = next && next.moment.segments.length === 1 ? next.moment.segments[0]!.picture : null;
    const afterNextPic = afterNext && afterNext.moment.segments.length === 1 ? afterNext.moment.segments[0]!.picture : null;
    // Direct adjacent result + joined House summary: emit only the combined narrated shot.
    if (
      next && next.sourceOrder === current.sourceOrder + 1
      && currentPic?.kind === "influence" && nextPic?.kind === "influence" && nextPic.beat?.kind === "house-result"
      && joinsHouseResult(currentPic.cue, nextPic.cue)
    ) {
      joinedResults[current.moment.id] = next.moment.id;
      continue;
    }
    // choice_legible followed by rules_reveal followed by joined choice_legible House summary:
    // place the combined Empowered selection shot before rules_reveal, never after instructions.
    if (
      next && afterNext
      && next.sourceOrder === current.sourceOrder + 1 && afterNext.sourceOrder === current.sourceOrder + 2
      && currentPic?.kind === "influence" && nextPic?.kind === "influence" && afterNextPic?.kind === "influence"
      && nextPic.cue.kind === "format_selected" && nextPic.cue.stage === "rules_reveal"
      && afterNextPic.beat?.kind === "house-result" && joinsHouseResult(currentPic.cue, afterNextPic.cue)
    ) {
      joinedResults[current.moment.id] = afterNext.moment.id;
      reordered.push(afterNext);
      consumedSummary.add(index + 2);
      continue;
    }
    reordered.push(current);
  }
  const playable = reordered;
  const cues = playable.flatMap(({moment}) => {
    if (!moment.segments.length) throw new Error(`Moment has no presentation: ${moment.id}`);
    return moment.segments.map((cue,index): ExportCue => {
      const { speechEstablished: _staleSpeechEstablished, ...cleanTiming } = cue.timing;
      void _staleSpeechEstablished;
      return withCanonicalIR({
        ...cue,
        momentId: moment.id,
        timing: {
          ...cleanTiming,
          key: moment.segments.length === 1 ? moment.id : `${moment.id}:segment:${index}`,
        },
      });
    });
  });
  // Derive speech establishment strictly from the final selected sequence across all game kinds.
  const establishedWolfCursors = new Set<number>();
  for (const [index, cue] of cues.entries()) {
    if (cue.source.kind === "influence" && cue.source.huddleSessionId && cue.timing.speech) {
      const previous = cues[index - 1];
      if (previous?.timing.thinkingLeadInMs && exportContinuedActor(cue, previous))
        cues[index] = withCanonicalIR({...cue,timing:{...cue.timing,speechEstablished:true}});
      continue;
    }
    if (cue.source.kind === "puzzler" && cue.timing.kind === "speech" && cue.timing.speech) {
      const previous = cues[index - 1];
      if (
        previous?.source.kind === "puzzler" &&
        previous.timing.kind === "thinking" &&
        previous.source.momentId === cue.source.momentId
      ) {
        cues[index] = withCanonicalIR({...cue,timing:{...cue.timing,speechEstablished:true}});
      }
      continue;
    }
    if (cue.source.kind !== "werewolf") continue;
    if (cue.picture.kind === "thinking" && cue.picture.transformation) establishedWolfCursors.add(cue.source.cursor);
    else if (cue.picture.kind === "werewolf" && cue.picture.cue.transformation && establishedWolfCursors.has(cue.source.cursor))
      cues[index] = withCanonicalIR({...cue,timing:{...cue.timing,speechEstablished:true}});
  }
  const segmentKeys = new Set(cues.map(cue => cue.timing.key));
  const sourceIds = new Set(input.source.map(moment => moment.id));
  const keysByMoment = new Map<string,string[]>();
  for (const cue of cues) {
    const keys = keysByMoment.get(cue.momentId!) ?? [];
    keys.push(cue.timing.key);keysByMoment.set(cue.momentId!,keys);
  }
  const overrides = Object.fromEntries(Object.entries(input.profile.overrides).flatMap(([key,value]) => {
    if (!sourceIds.has(key) && !segmentKeys.has(key)) throw new Error(`Unresolved timing override: ${key}`);
    return (keysByMoment.get(key) ?? (segmentKeys.has(key) ? [key] : [])).map(segmentKey => [segmentKey,value]);
  }));
  const profile = {...input.profile,overrides};
  const timeline = compileTiming(cues.map(cue => cue.timing),profile,input.fps);
  const audio = compileAudio(cues,timeline,input.assets,profile,input.music,input.volume);
  let segmentOffset = 0;
  const moments = playable.map(({moment,sourceOrder}) => {
    const first = segmentOffset;
    segmentOffset += moment.segments.length;
    const timing = timeline[first]!;
    // Inspect the first readable page, after camera/text entrance. Silent
    // shots use a settled point; ballots land after the current vote reveals.
    const contentMs = timing.thought ? timing.thought.insertAt + timing.thought.readAtMs
      : timing.speech ? timing.speech.readAtMs
      : (timing.endMs - timing.startMs) * (cues[first]!.timing.kind === "ballot" ? SOLO_READ_START_MS / cues[first]!.timing.baseDurationMs : .5);
    const contentFrame = Math.max(timing.startFrame, Math.min(timing.endFrame - 1, Math.ceil((timing.startMs + contentMs) * input.fps / 1000)));
    return {id:moment.id,startFrame:timing.startFrame,contentFrame,endFrame:timeline[segmentOffset-1]!.endFrame,
      sourceOrder};
  });
  const range = input.range !== undefined
    ? clampPresentationRange(Math.ceil((audio.durationMs * input.fps) / 1000), input.range)
    : undefined;
  return {momentIds:ordered.map(({moment}) => moment.id),moments,cues,timeline,audio,
    ...(Object.keys(joinedResults).length > 0 && {joinedResults}),
    ...(range !== undefined && {range})};
}

/** Navigation survives an edit without storing a mutable array position. */
export function retainPresentationAnchor(source: readonly PresentationMoment[], compiled: CompiledPresentation,
  anchor: {momentId: string; offsetFrames: number} | {momentId: string; at: "content"} | null): number | null {
  if (!compiled.moments.length) return null;
  const joined = anchor && compiled.joinedResults?.[anchor.momentId];
  const surviving = anchor && compiled.moments.find(moment => moment.id === (joined ?? anchor.momentId));
  if (surviving) return "at" in anchor ? surviving.contentFrame : surviving.startFrame + (joined ? 0 : Math.max(0,Math.min(anchor.offsetFrames,surviving.endFrame-surviving.startFrame-1)));
  const oldOrder = anchor ? source.findIndex(moment => moment.id === anchor.momentId) : -1;
  return (compiled.moments.find(moment => moment.sourceOrder > oldOrder) ?? compiled.moments.at(-1))!.startFrame;
}
