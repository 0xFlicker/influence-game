import { isInfluenceProductionDiaryDialogue } from "@influence/engine/production-moments/influence-source";
import {werewolfOpening, type WerewolfOpeningCue} from "../../components/games/werewolf/werewolf-opening";
import {
  werewolfCues,
  werewolfWatchPolicy,
  type werewolfTransformationCast,
  type WerewolfWatchCue,
} from "../../components/games/werewolf/werewolf-watch-model";
import { werewolfCueMoment } from "../../components/games/werewolf/werewolf-watch-model";
import { werewolfMusic } from "../../components/games/werewolf/werewolf-music";
import {
  buildClassicPresentationCues,
  mergeFormatAndSocialCues,
  comparePresentationCues,
  compileReplayFrameLookup,
  classicEliminatedPlayerIds,
  formatSnapshotForPresentationCursor,
} from "../../app/games/[slug]/components/influence-replay-cues";
import {
  buildStoryScenes,
} from "../../app/games/[slug]/components/house-story";
import {
  buildEndgamePresentationCues,
  compileRevealedWinnerCues,
} from "../../app/games/[slug]/components/endgame-presentation";
import {
  compileFormatPresentationPrefix,
  formatPresentationDecisionsFromFrames,
  formatPresentationEligibilityFromFrames,
} from "../../app/games/[slug]/components/format-presentation-model";
import {
  previousPortraitRoomSpeaker,
  visualWatchPresentation,
} from "../../app/games/[slug]/components/visual-watch-model";
import { influencePresentationPolicy } from "../../app/games/[slug]/components/influence-presentation-director";
import {
  compileVoteLedgers,
  type VoteLedgerState,
} from "../../app/games/[slug]/components/vote-ledger-model";
import type { VisualPresentationBeat } from "../../app/games/[slug]/components/visual-presentation";
import type {
  ClassicPresentationCue,
  FormatPresentationRosterPlayer,
  PresentationCue,
} from "../../app/games/[slug]/components/types";
import {
  diaryPresentationBeat,
  diaryPresentationContextLabel,
  diaryPresentationDurationMs,
  diarySpeechBoundaries,
} from "../../components/watch/diary-presentation";
import { influenceOpening } from "../../app/games/[slug]/components/influence-opening";
import type { AcceptedVisualScene } from "@influence/engine/visual-mode";
import type { MusicSection } from "../../components/watch/watch-music";
import { compileSafetyBounceLobbyLookup } from "../../app/games/[slug]/components/safety-bounce-scene-model";
import type { ReplaySource } from "./source";
import type { TimingInput } from "./timing";
import {composeInfluencePresentation, influenceCastArt} from "../../app/games/[slug]/components/influence-presentation";
import {influenceMusic} from "../../app/games/[slug]/components/influence-music";
import type {InfluenceOpeningCue} from "../../app/games/[slug]/components/types";

export type ExportPicture =
  | {
      kind: "thinking";
      gameKind: "influence" | "werewolf";
      actor: Extract<VisualPresentationBeat, {kind: "portrait"}>["player"];
      roleLabel?: string;
      scene: AcceptedVisualScene | null;
      sceneRoomLabel?: string;
      sourceElapsedMs: number;
      transformation?: {durationMs: number; wolves: ReturnType<typeof werewolfTransformationCast>};
      backgroundUrl?: string;
      /** Reserve the response's ledger geometry without including its votes. */
      ballotFraming?: boolean;
      /** Preserve Diary Room solo confessional framing on isolated thoughts. */
      diaryFraming?: boolean;
      chain?: import("../../app/games/[slug]/components/safety-chain").SafetyChainThinkingBeat;
      room?: {number: number | null; label?: string; backgroundUrl?: string; floorPerspective?: boolean; paginateLargeCast?: true; players: Extract<VisualPresentationBeat, {kind:"portrait-room"}>["participants"]};
    }
  | {kind: "werewolf-opening"; cue: WerewolfOpeningCue}
  | ({kind: "influence-opening"; cue: InfluenceOpeningCue} & ReturnType<typeof influenceCastArt>)
  | {
      kind: "werewolf";
      cue: WerewolfWatchCue;
      scene: AcceptedVisualScene | null;
    }
  | {
      kind: "influence";
      cue: PresentationCue;
      beat: VisualPresentationBeat | null;
      rooms: AcceptedVisualScene[];
      roster: (FormatPresentationRosterPlayer & {fullBodyReferenceUrl?:string;headRectangle?:import("@influence/engine/character-portrait").HeadRectangle})[];
      ledger: VoteLedgerState | null;
    };
export interface ExportCue {
  /** Canonical room framing survives an editorial cut without omitted dialogue. */
  previousRoomSpeakerId?: string | null;
  /** Stable editorial identity; multiple authored shots may belong to one moment. */
  momentId?: string;
  /** Audience-safe selected-format context at this social moment. */
  activeFormatId?: import("@influence/engine/format-presentation-metadata").LaunchFormatId;
  timing: TimingInput;
  picture: ExportPicture;
  label: string;
  source:
    | {kind: "opening"}
    | { kind: "werewolf"; cursor: number }
    | {
        kind: "influence";
        eventSequence: number | null;
        transcriptId?: number;
        transcriptSequence?: number;
        huddleSessionId?: string;
      };
  speech: {
    messageId: string;
    speakerId: string | null;
    speaker: string;
    text: string;
    /** Preserve generated audio binding to the accepted transcript. */
    recordingText?: string;
  } | null;
  music: MusicSection | null;
  alignment?: import("./speech").SpeechAlignment[];
}

export function buildExportCues(source: ReplaySource, options: {werewolfCatalogVersion?: 1 | 2 | 3} = {}): ExportCue[] {
  if (source.kind === "werewolf") {
    const media = Object.assign(
      {},
      ...source.windows.map((w) => w.media),
    ) as Record<string, AcceptedVisualScene>;
    const opening: ExportCue[] = source.windows[0] ? werewolfOpening(source.windows[0], source.title).map(cue => ({
      timing:{key:cue.key, baseDurationMs:cue.baseDurationMs, kind:"opening", speech:null, thinking:null},
      picture:{kind:"werewolf-opening",cue}, source:{kind:"opening"}, label:"Opening", speech:null, music:null,
    })) : [];
    return [...opening, ...werewolfCues(source.windows,options.werewolfCatalogVersion !== 1).map((cue): ExportCue => {
      const line = werewolfCueMoment(cue);
      const spoken = line.spoken && (!cue.ballot || cue.moment.entry.kind === "ballot");
      return {
        timing: {
          key: cue.key,
          baseDurationMs: cue.baseDurationMs,
          kind: cue.ballot
            ? cue.ballot.complete
              ? "tally"
              : "ballot"
            : cue.moment.entry.kind === "result"
              ? "result"
              : spoken
                ? "speech"
                : "scene",
          speech: werewolfWatchPolicy.speech(cue),
          thinking: null,
        },
        picture: {
          kind: "werewolf",
          cue,
          scene: cue.moment.mediaKey
            ? (media[cue.moment.mediaKey] ?? null)
            : null,
        },
        source: { kind: "werewolf", cursor: cue.moment.cursor },
        label: cue.nightAction?.kind === "snipe" ? `Night ${cue.moment.snapshot.day} · Hunter · Snipe` : line.title,
        speech: spoken
          ? {
              messageId: cue.key,
              speakerId: line.house ? null : line.actor?.id ?? null,
              speaker: line.speaker,
              text: line.text,
            }
          : null,
        music: werewolfMusic(cue.moment),
      };
    })];
  }
  const { game, messages, frames, visual } = source;
  const scenes = buildStoryScenes(messages);
  const classic = buildClassicPresentationCues(scenes, frames, game.players,{composeRooms:game.players.length>0 && game.players.every(player=>visual.fullBodies?.[player.id]),gameKernel:game.gameKernel ?? "classic",messages});
  const roster = game.players.map((player) => ({
    id: player.id,
    name: player.name,
    persona: player.persona,
    personaKey: player.personaKey,
    avatarUrl: visual.portraits[player.id] ?? player.avatarUrl,
    fullBodyReferenceUrl:visual.fullBodies?.[player.id],
    headRectangle:visual.fullBodyHeads?.[player.id],
  }));
  const compilation = compileFormatPresentationPrefix({
    gameId: game.id,
    gameKernel: game.gameKernel ?? "classic",
    formatManifest: game.formatManifest,
    empowerRevoteVersion: game.empowerRevoteVersion,
    gameSchemaVersion: game.gameSchemaVersion,
    roster,
    decisions: formatPresentationDecisionsFromFrames(frames, game.gameSchemaVersion),
    eligiblePlayerIdsByRound: formatPresentationEligibilityFromFrames(frames),
    keepRepeatedWalkthroughs: source.projectionVersion !== undefined && source.projectionVersion < 9,
  });
  if (game.gameKernel === "format" && compilation.diagnostic)
    throw new Error(
      `Incomplete format presentation: ${JSON.stringify(compilation.diagnostic)}`,
    );
  const includeDiary = source.projectionVersion === undefined || source.projectionVersion >= 11;
  const diaryMessages = includeDiary
    ? [...messages]
        .filter(isInfluenceProductionDiaryDialogue)
        .sort((a, b) => a.timestamp - b.timestamp || a.id - b.id)
    : [];
  const composed = composeInfluencePresentation(game.id,
      [
        ...(game.gameKernel === "format"
          ? mergeFormatAndSocialCues(compilation.cues, classic, scenes)
          : classic),
        ...buildEndgamePresentationCues(frames),
      ].sort(comparePresentationCues),
      game.players,
    scenes,
    game.gameSchemaVersion,
    {attachDecisionSpeech: source.projectionVersion !== 3, attachTwoNamesSpeech: source.projectionVersion === undefined || source.projectionVersion >= 5,
      // Frozen source versions pin facts and media, not an obsolete visual layout.
      compactEmpower: true,
      resultsPresentation: source.projectionVersion === undefined || source.projectionVersion >= 6},
  );
  const cues = composed.length === 0 && diaryMessages.length > 0
    ? influenceOpening(game.id, game.players)
    : composed;
  const frameForSequence = compileReplayFrameLookup(frames);
  const lobbyMessages = compileSafetyBounceLobbyLookup(classic, scenes);
  const winners = compileRevealedWinnerCues(cues);
  const ledgers = compileVoteLedgers(cues);
  const result: ExportCue[] = [];
  for (const [index, cue] of cues.entries()) {
    if (cue.source === "opening") {
      result.push({timing: {key:cue.key, baseDurationMs:cue.baseDurationMs, kind:"opening", speech:null, thinking:null},
        picture: {kind:"influence-opening", cue, ...influenceCastArt(game.players.find(player => player.id === cue.opening.player?.id), visual)},
        source:{kind:"opening"}, label:"Opening", speech:null, music:null});
      continue;
    }
    const message = cue.decisionSpeechEntry ?? (
      cue.source === "classic"
        ? (scenes[cue.sceneIndex]?.messages[cue.messageIndex] ?? null)
        : null);
    const prior =
      cue.source === "format"
        ? lobbyMessages(cue.round, cue.canonicalSequence)
        : [];
    const state = frameForSequence(cue.canonicalSequence);
    const playersById = new Map(state?.players.map(player => [player.id, player]));
    const classicExits = game.gameKernel !== "format" && !state && message
      ? classicEliminatedPlayerIds(messages.slice(0, messages.indexOf(message) + 1), game.players)
      : new Set<string>();
    const activePlayers = game.players.map((player) => ({
      ...player,
      status: playersById.get(player.id)?.status ?? (classicExits.has(player.id) ? "eliminated" as const : "alive" as const),
      shielded: playersById.get(player.id)?.shielded ?? false,
    }));
    const picture = visualWatchPresentation(
      visual,
      winners[index] ?? cue,
      message,
      activePlayers,
      prior,
      frames,
    );
    const spoken =
      picture.beat && "speech" in picture.beat ? picture.beat.speech : null;
    const ledger = ledgers[index] ?? null;
    const activeFormatId = cue.source === "classic" && cue.phase === "FORMAT_MINGLE" && game.gameKernel === "format"
      ? formatSnapshotForPresentationCursor(cues, index, cue.round)?.activeFormatId : null;
    const previous = result.at(-1)?.picture;
    result.push({
      ...(picture.beat?.kind === "portrait-room" && picture.beat.participants.length>0 && picture.beat.participants.every(player=>player.fullBodyReferenceUrl) ? {previousRoomSpeakerId:previousPortraitRoomSpeaker(picture.beat,previous?.kind === "influence" ? previous.beat : null)} : {}),
      ...(activeFormatId ? {activeFormatId} : {}),
      timing: {
        key: cue.key,
        baseDurationMs: cue.baseDurationMs,
        minimumDurationMs:cue.minimumDurationMs,
        readingHold:cue.readingHold,
        minimumThinkingMs:cue.minimumThinkingMs,
        kind: ledger
          ? ledger.complete
            ? "tally"
            : "ballot"
          : spoken
            ? "speech"
            : (winners[index] ?? cue).kind === "endgame_winner"
              ? "result"
              : "scene",
        speech: influencePresentationPolicy.speech(cue),
        thinking: null,
      },
      picture: { kind: "influence", cue, ...picture,
        rooms:picture.beat?.kind === "scene" ? picture.rooms.filter(room => picture.beat?.kind === "scene" && room.id === picture.beat.sceneId) : [],
        roster, ledger },
      source: {
        kind: "influence",
        eventSequence: cue.canonicalSequence,
        ...(message && {transcriptId: message.id}),
        ...(message?.entrySequence !== undefined && {
          transcriptSequence: message.entrySequence,
        }),
        ...(message?.scope === "huddle" && message.allianceSession && {huddleSessionId:message.allianceSession.sessionId}),
      },
      label: `Round ${cue.round} · ${message?.allianceIntroduction?.allianceName ?? message?.allianceSession?.allianceName ?? (cue.phase === "FORMAT_MINGLE" ? "Mingle" : cue.phase)}`,
      speech:
        message?.dialogueKind === "house_summary"
          ? {
              messageId: String(message.id),
              speakerId: null,
              speaker: "The House",
              text: message.text,
            }
          : spoken && (!ledger || !ledger.complete && !!cue.spokenMessage)
          ? {
              messageId: message ? String(message.id) : cue.key,
              speakerId: spoken.playerId,
              speaker: spoken.speaker,
              text: spoken.text,
              ...(message?.formalSpeech && { recordingText: message.text }),
            }
          : null,
      music: influenceMusic(game.id, winners[index] ?? cue, message),
    });
  }
  if (!diaryMessages.length) return result;
  const framesByRound = new Map<number, typeof frames>();
  for (const frame of frames) {
    const roundFrames = framesByRound.get(frame.round) ?? [];
    roundFrames.push(frame);
    framesByRound.set(frame.round, roundFrames);
  }
  const diaryCues: ExportCue[] = diaryMessages.map((message) => {
    const roundFrames = framesByRound.get(message.round) ?? [];
    let fallbackSequence: number | null = null;
    for (let i = roundFrames.length - 1; i >= 0; i -= 1) {
      if (roundFrames[i]!.timestamp <= message.timestamp) {
        fallbackSequence = roundFrames[i]!.sequence;
        break;
      }
    }
    const canonicalSequence = message.firstDurableEventSequence ?? fallbackSequence;
    const state = frameForSequence(canonicalSequence);
    const playersById = new Map(state?.players.map(player => [player.id, player]));
    const messageIndex = messages.indexOf(message);
    const classicExits = game.gameKernel !== "format" && !state && messageIndex >= 0
      ? classicEliminatedPlayerIds(messages.slice(0, messageIndex + 1), game.players)
      : new Set<string>();
    const activePlayers = game.players.map((player) => ({
      ...player,
      status: playersById.get(player.id)?.status ?? (classicExits.has(player.id) ? "eliminated" as const : "alive" as const),
      shielded: playersById.get(player.id)?.shielded ?? false,
    }));
    const baseDurationMs = diaryPresentationDurationMs(message);
    const cueKey = `diary:${message.id}:done`;
    const presented = diaryPresentationBeat({ message, cueKey, players: activePlayers, visual });
    const diaryCue: ClassicPresentationCue = {
      source: "classic",
      liveCatchUp: message.liveCatchUp,
      key: cueKey,
      canonicalSequence,
      round: message.round,
      phase: message.phase,
      kind: "classic_transcript",
      stage: "done",
      baseDurationMs,
      compactEmpower: true,
      ...(source.projectionVersion === undefined || source.projectionVersion >= 6 ? { resultsPresentation: true as const } : {}),
      ...(presented.isHousePrompt ? {} : { speechPresentation: "solo" as const }),
      sceneIndex: -1,
      messageIndex: -1,
    };
    return {
      timing: {
        key: diaryCue.key,
        baseDurationMs,
        kind: "diary",
        speech: diarySpeechBoundaries(message, baseDurationMs),
        thinking: null,
      },
      picture: {
        kind: "influence",
        cue: diaryCue,
        rooms: presented.rooms,
        beat: presented.beat,
        roster,
        ledger: null,
      },
      source: {
        kind: "influence",
        eventSequence: diaryCue.canonicalSequence,
        transcriptId: message.id,
        ...(message.entrySequence !== undefined && { transcriptSequence: message.entrySequence }),
      },
      label: diaryPresentationContextLabel(message.round),
      speech: {
        messageId: String(message.id),
        speakerId: presented.speakerId,
        speaker: presented.speakerName,
        text: message.text,
      },
      music: influenceMusic(game.id, diaryCue, message),
    };
  });
  const openingCues = result.filter(cue => cue.picture.kind === "influence-opening");
  const storyCues = result.filter(cue => cue.picture.kind !== "influence-opening");
  const merged: ExportCue[] = [...openingCues];
  let storyIndex = 0;
  let diaryIndex = 0;
  while (storyIndex < storyCues.length && diaryIndex < diaryCues.length) {
    const storyItem = storyCues[storyIndex]!;
    const diaryItem = diaryCues[diaryIndex]!;
    const order = storyItem.picture.kind === "influence" && diaryItem.picture.kind === "influence"
      ? comparePresentationCues(storyItem.picture.cue, diaryItem.picture.cue)
      : -1;
    if (order <= 0) {
      merged.push(storyItem);
      storyIndex += 1;
    } else {
      merged.push(diaryItem);
      diaryIndex += 1;
    }
  }
  while (storyIndex < storyCues.length) merged.push(storyCues[storyIndex++]!);
  while (diaryIndex < diaryCues.length) merged.push(diaryCues[diaryIndex++]!);
  return merged;
}
