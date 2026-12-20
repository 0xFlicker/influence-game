import type { CanonicalPresentationCueIR } from "@influence/engine/presentation-ir";
import { withCanonicalIR } from "./presentation-ir";
import { buildPuzzlerExportCues } from "../../components/games/puzzler/puzzler-cues";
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
  FormatPresentationRosterPlayer,
  PresentationCue,
} from "../../app/games/[slug]/components/types";
import type { AcceptedVisualScene } from "@influence/engine/visual-mode";
import type { SceneMoment } from "@influence/engine/competitions/scene";
import type { PuzzlerCastMember } from "../puzzler-api";
import type { MusicSection } from "../../components/watch/watch-music";
import { compileSafetyBounceLobbyLookup } from "../../app/games/[slug]/components/safety-bounce-scene-model";
import type { ReplaySource } from "./source";
import type { TimingInput } from "./timing";
import {composeInfluencePresentation, influenceCastArt} from "../../app/games/[slug]/components/influence-presentation";
import {influenceMusic} from "../../app/games/[slug]/components/influence-music";
import type {InfluenceOpeningCue} from "../../app/games/[slug]/components/types";

export type PuzzlerBoardMode = "auto" | "show" | "hide";

export type ExportPicture =
  | {
      kind: "thinking";
      gameKind: "influence" | "werewolf" | "puzzler";
      actor: Extract<VisualPresentationBeat, {kind: "portrait"}>["player"];
      roleLabel?: string;
      scene: AcceptedVisualScene | null;
      sceneRoomLabel?: string;
      sourceElapsedMs: number;
      transformation?: {durationMs: number; wolves: ReturnType<typeof werewolfTransformationCast>};
      backgroundUrl?: string;
      /** Reserve the response's ledger geometry without including its votes. */
      ballotFraming?: boolean;
      /** Match the centered Standard-mode Diary Room character geometry during Thinking. */
      diaryFraming?: boolean;
      chain?: import("../../app/games/[slug]/components/safety-chain").SafetyChainThinkingBeat;
      nomineeSelection?: Pick<import("../../app/games/[slug]/components/nominee-selection").NomineeSelectionBeat, "kind" | "chooser" | "nominees"> & {selectedId: null};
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
    }
  | {
      kind: "puzzler";
      gameId: string;
      moment: SceneMoment;
      seats: PuzzlerCastMember[];
      backgroundUrl?: string;
      boardMode: PuzzlerBoardMode;
      thoughtOnly?: boolean;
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
    | { kind: "puzzler"; momentId: string; ordinal: number }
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
  /** Canonical Presentation & Cue IR shared across Viewer, Studio, and Exports. */
  ir?: CanonicalPresentationCueIR;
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
    })].map(withCanonicalIR);
  }
  if (source.kind === "puzzler") {
    return buildPuzzlerExportCues(source.puzzlerSource, { thinking: false });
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
  const cues = composeInfluencePresentation(game.id,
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
      label: message?.diaryHighlight
        ? `Round ${cue.round} · Diary Room · ${game.players.find(player => player.id === message.diaryHighlight!.playerId)?.name ?? "Player"} (${message.diaryHighlight.role === "question" ? "Question" : "Answer"})`
        : `Round ${cue.round} · ${message?.allianceIntroduction?.allianceName ?? message?.allianceSession?.allianceName ?? (cue.phase === "FORMAT_MINGLE" ? "Mingle" : cue.phase)}`,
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
  return result.map(withCanonicalIR);
}
