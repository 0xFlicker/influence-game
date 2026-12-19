"use client";
import { publicMediaDeliveryView } from "@/lib/public-media-delivery";
import { usePublicMediaDelivery } from "@/lib/public-media-delivery-context";
import {RoomBackdrop} from "./stage-backdrop";
import {HouseResultLayout} from "@/components/watch/house-result-layout";
import {HouseMessage} from "@/components/watch/house-message";

import { useMemo, useCallback, useEffect, useLayoutEffect, useState, type ComponentProps } from "react";
import {useSceneThinking} from "@/components/watch/watch-thinking";
import {FormatPresentation, formatPresentationOwnsBackdrop, isFullBodyFormatEliminationCue, isGroundedFormatResult, isUnifiedFormatSelectionCue} from "./format-presentation";
import {FormatMenuStage, type FormatMenuHandoff} from "./format-menu-stage";
import {EliminationOverlayCard, EliminationStage, formatEliminationFactLines} from "./elimination-stage";
import {StageCrossDissolve} from "@/components/watch/stage-cross-dissolve";
import {eliminationHandoffOpacity, isEliminationToFarewellHandoff, isEmpowerToFormatHandoff, isFarewellToEliminationHandoff, shouldCrossDissolveInfluence, stageDissolveProgress} from "@/components/watch/stage-dissolve";
import {SceneThinkingProvider} from "@/components/watch/watch-thinking";
import type {FormatPresentationCue} from "./types";
import {sampleWatch} from "@/components/watch/watch-sampling";
import { VISUAL_ROOMS, type AcceptedVisualScene, type VisualRoomId } from "@influence/engine/visual-mode";
import {NomineeSelection, type NomineeSelectionBeat} from "./nominee-selection";
import { influenceRoomBackground, INFLUENCE_ROOMS, resultRoom } from "./influence-rooms";
import { SoloPresentation } from "./solo-presentation";
import type { PresentationDirector } from "./influence-presentation-director";
import { TimedSpeech } from "./timed-speech";
import { HouseSegment } from "./house-segment";
import {ResultStage} from "./result-stage";
import { VisualSceneView, type VisualSpeech } from "./visual-scene-view";
import { SCENE_SPEECH_START_MS, sceneSpeechOpacity } from "./scene-speech-timing";
import { SafetyChain, type SafetyChainBeat } from "./safety-chain";
import { SafetyBounceScene } from "./safety-bounce-scene";
import type { SafetyBounceSceneBeat } from "./safety-bounce-scene-model";
import { WinnerScene, type WinnerSceneBeat } from "./winner-scene";
import { PortraitRoom } from "./portrait-room";
import { AllianceIntroductionStage } from "./alliance-introduction-stage";
import { DiaryRoomStage } from "./diary-room-stage";
import { soloPresentationDurationMs, SOLO_EXIT_MS } from "./solo-presentation-timing";
import { visualSpeechDurationMs, VISUAL_SPEECH_FADE_MS } from "@influence/engine/visual-speech";
import { VotePresentation } from "./vote-presentation";
import type { VoteLedgerState } from "./vote-ledger-model";
import type { FormatPresentationRosterPlayer } from "./types";

/** Constructed from accepted dialogue or structured ballot facts at their reveal cue. */
export type VisualPresentationBeat =
  | {kind:"alliance-introduction"; allianceName:string; participants:FormatPresentationRosterPlayer[]; text:string}
  | {
      kind: "diary-highlight";
      highlightId: string;
      role: "question" | "answer";
      isJuror?: boolean;
      player: {
        headRectangle?: import("@influence/engine/character-portrait").HeadRectangle;
        fullBodyReferenceUrl?: string | null;
        id: string;
        name: string;
        avatarUrl?: string | null;
        persona: string;
        personaKey?: string | null;
        items?: readonly string[];
      };
      scene?: AcceptedVisualScene | null;
      speech: VisualSpeech;
    }
  | {kind:"house-result"; result: VisualPresentationBeat; text:string}
  | {kind:"canonical-result"; headline:string; detail:string; elimination?:boolean; players:Array<FormatPresentationRosterPlayer & {headRectangle?: import("@influence/engine/character-portrait").HeadRectangle}>}
  | {kind:"format-result"; cue:FormatPresentationCue; roster:SafetyChainBeat["roster"]}
  | {kind:"elimination-result"; player:FormatPresentationRosterPlayer & {headRectangle?: import("@influence/engine/character-portrait").HeadRectangle}; counts?:Array<{name:string;votes:number}>; juryCounts?:Array<{name:string;votes:number}>}
  | {kind:"two-names-stage"; cue:FormatPresentationCue; roster:SafetyChainBeat["roster"]}
  | {kind:"two-names-decision"; cue:FormatPresentationCue; roster:SafetyChainBeat["roster"]; player:SafetyChainBeat["roster"][number] & {headRectangle?: import("@influence/engine/character-portrait").HeadRectangle}; speech:VisualSpeech}
  | SafetyChainBeat
  | NomineeSelectionBeat
  | SafetyBounceSceneBeat
  | WinnerSceneBeat
  | { kind: "portrait-room"; roomNumber: number | null; roomLabel?: string; paginateLargeCast?: true; participants: Array<{fullBodyReferenceUrl?: string | null; headRectangle?: import("@influence/engine/character-portrait").HeadRectangle; id: string; name: string; persona: string; personaKey?: string | null; avatarUrl?: string | null; items?: readonly string[]}>; speech: VisualSpeech }
  | { kind: "scene"; sceneId: string; roomId: VisualRoomId; roomLabel?: string; speechDurationMs?: number; speech: VisualSpeech | null }
  | { kind: "portrait"; thinkingAllowed?: boolean; purpose: "Decision" | "Night decision" | "Introduction" | "Retrospective" | "Ballot" | "Diary" | "Farewell" | "Conversation" | "Plea"; ballotPurpose?: "empower" | "council"; caption?: string; roleLabel?: string; formatOffer?: readonly [import("@influence/engine/format-presentation-metadata").LaunchFormatId, import("@influence/engine/format-presentation-metadata").LaunchFormatId]; player: { headRectangle?: import("@influence/engine/character-portrait").HeadRectangle; fullBodyReferenceUrl?: string | null; id: string; name: string; avatarUrl?: string | null; persona: string; personaKey?: string | null; items?: readonly string[] }; speech: VisualSpeech }
  | { kind: "house"; text: string | null; title?: string; backgroundUrl?:string }
  | { kind: "anonymous"; speech: VisualSpeech };

export function extractEliminationCardSpec(beat: VisualPresentationBeat | null | undefined): {
  player: FormatPresentationRosterPlayer & { headRectangle?: import("@influence/engine/character-portrait").HeadRectangle };
  eyebrow: string;
  headline: string;
  facts: string[];
  dataFormatCue?: string;
  dataResolutionKind?: string;
} | null {
  if (!beat) return null;
  if (beat.kind === "house-result") return extractEliminationCardSpec(beat.result);
  if (beat.kind === "elimination-result") {
    return {
      player: beat.player,
      eyebrow: "Eliminated",
      headline: `${beat.player.name} leaves the game`,
      facts: [
        ...(beat.counts ? [beat.counts.map(row => `${row.name}: ${row.votes}`).join(" · ")] : []),
        ...(beat.juryCounts ? [`Jury tiebreak · ${beat.juryCounts.map(row => `${row.name}: ${row.votes}`).join(" · ")}`] : []),
      ],
    };
  }
  if (beat.kind === "canonical-result" && beat.elimination && beat.players.length === 1) {
    return {
      player: beat.players[0]!,
      eyebrow: "Eliminated",
      headline: beat.headline,
      facts: beat.detail ? [beat.detail] : [],
    };
  }
  if (beat.kind === "format-result" && isFullBodyFormatEliminationCue(beat.cue) && beat.cue.kind === "format_elimination") {
    const { cue } = beat;
    const eliminated = beat.roster.find(entry => entry.id === cue.eliminatedId)
      ?? { id: cue.eliminatedId, name: cue.eliminatedId, persona: "" };
    return {
      player: eliminated,
      eyebrow: "Format resolved",
      headline: `${eliminated.name} is eliminated`,
      facts: formatEliminationFactLines(cue.after.resolution, cue.eliminatedId),
      dataFormatCue: "format_elimination",
      dataResolutionKind: cue.resolutionKind,
    };
  }
  return null;
}

/**
 * True when the beat paints its own stage background, so a stage root must
 * not paint fallback room scenery behind it. Transparent cards, labels and
 * anonymous speech return false and keep the root's room.
 */
export function presentationBeatOwnsBackdrop(beat: VisualPresentationBeat, currentStateEntry = false): boolean {
  switch (beat.kind) {
    case "alliance-introduction":
    case "diary-highlight":
    case "canonical-result":
    case "elimination-result":
    case "two-names-decision":
    case "safety-chain":
    case "nominee-selection":
    case "safety-bounce":
    case "portrait-room":
    case "portrait":
    case "scene":
      return true;
    case "house-result":
      return presentationBeatOwnsBackdrop(beat.result, currentStateEntry);
    case "format-result":
    case "two-names-stage":
      return formatPresentationOwnsBackdrop(beat.cue, currentStateEntry);
    case "winner":
      return Boolean(beat.backgroundUrl);
    case "house":
      return beat.text !== null || Boolean(beat.backgroundUrl);
    case "anonymous":
      return false;
  }
}

/** Observe the director instead of creating an independent wall-clock speech timer. */
export function VisualPresentation({ director, retainTail = true, ...props }: Omit<Parameters<typeof VisualPresentationFrame>[0], "elapsedMs"> & {
  director: PresentationDirector;
  retainTail?: boolean;
}) {
  const cueKey = director.getSnapshot().activeKey;
  const onSceneReadyChange = useCallback((ready: boolean) => {
    if (cueKey) director.setReady(cueKey, ready);
  }, [director, cueKey]);
  const waitsForFormatMenu = (beat: VisualPresentationBeat): boolean => {
    if (beat.kind === "format-result") return isUnifiedFormatSelectionCue(beat.cue, props.currentStateEntry);
    if (beat.kind === "house-result") return waitsForFormatMenu(beat.result);
    return false;
  };
  const waitsForMedia = props.beat.kind === "scene" || props.beat.kind === "portrait" || props.beat.kind === "diary-highlight" || waitsForFormatMenu(props.beat) || Boolean(extractEliminationCardSpec(props.beat)) || props.beat.kind === "portrait-room" && props.beat.participants.length > 0 && props.beat.participants.every(player => player.fullBodyReferenceUrl);
  useLayoutEffect(() => {
    if (!waitsForMedia) onSceneReadyChange(true);
    return () => onSceneReadyChange(true);
  }, [waitsForMedia, onSceneReadyChange]);
  const [clock, setClock] = useState(() => ({ elapsedMs: director.getElapsedBaseMs(), paused: !director.getSnapshot().isPlaying }));
  useEffect(() => {
    return sampleWatch(director, () => {
      const state = director.getSnapshot();
      setClock({ elapsedMs: director.getElapsedBaseMs(), paused: !state.isPlaying });
    });
  }, [director]);
  const state = director.getSnapshot();
  const elapsedMs = director.getElapsedBaseMs();
  const holdAtTail = retainTail && state.cursor === state.cueKeys.length - 1 && !director.isAnimating()
    && elapsedMs >= (director.getActiveCue()?.baseDurationMs ?? Infinity);
  return <VisualPresentationFrame {...props} {...clock} onSceneReadyChange={onSceneReadyChange} holdAtTail={holdAtTail} elapsedMs={elapsedMs} readingElapsedMs={director.getSpeechElapsedBaseMs()} paused={!state.isPlaying && !director.isAnimating()} speechPresentation={director.getActiveCue()?.speechPresentation} navigationRevision={director.getNavigationRevision()} />;
}

export function VisualPresentationFrame({ beat: sourceBeat, rooms: sourceRooms, retainedScene: sourceRetainedScene, previousSpeakerId = null, previousBeat: sourcePreviousBeat = null, previousRooms: sourcePreviousRooms = [], previousVoteLedger = null, elapsedMs, readingElapsedMs: readingTime = elapsedMs, holdAtTail = false, outgoingDissolve = false, thoughtStartsAtCueStart = false, paused = false, reducedMotion = false, status, fullscreen = false, controlsInset = fullscreen ? 140 : 0, navigationRevision = 0, speechPresentation, currentStateEntry = false, voteLedger, roster: sourceRoster = [], onSceneReadyChange, hideHouseNarration = false, naturalHouseMessages = true, houseLogoUrl, focusActor: sourceFocusActor }: {
  beat: VisualPresentationBeat;
  hideHouseNarration?: boolean;
  naturalHouseMessages?: boolean;
  houseLogoUrl?: string;
  /** Only saved scene versions applicable at the current replay/presentation sequence. */
  rooms: readonly AcceptedVisualScene[];
  focusActor?: ComponentProps<typeof VisualSceneView>["focusActor"];
  retainedScene?: AcceptedVisualScene | null;
  previousSpeakerId?: string | null;
  previousBeat?: VisualPresentationBeat | null;
  previousRooms?: readonly AcceptedVisualScene[];
  previousVoteLedger?: VoteLedgerState | null;
  elapsedMs: number;
  readingElapsedMs?: number;
  holdAtTail?: boolean;
  /** Internal outgoing cross-dissolve layer: keep the settled stage visible without resurrecting faded speech. */
  outgoingDissolve?: boolean;
  /** Standalone thinking cues begin their focus zoom at frame 0 rather than after speech lead-in. */
  thoughtStartsAtCueStart?: boolean;
  paused?: boolean;
  currentStateEntry?: boolean;
  reducedMotion?: boolean;
  fullscreen?: boolean;
  controlsInset?: number;
  navigationRevision?: number;
  speechPresentation?: "solo" | "scene";
  status?: "preparing" | "recovery" | null;
  voteLedger?: VoteLedgerState | null;
  roster?: readonly FormatPresentationRosterPlayer[];
  onSceneReadyChange?: (ready: boolean) => void;
}) {
  const publicDelivery = usePublicMediaDelivery();
  const {beat, rooms, retainedScene, roster, focusActor} = useMemo(() => publicMediaDeliveryView({beat:sourceBeat, rooms:sourceRooms, retainedScene:sourceRetainedScene, roster:sourceRoster, focusActor:sourceFocusActor}, publicDelivery), [sourceBeat, sourceRooms, sourceRetainedScene, sourceRoster, sourceFocusActor, publicDelivery]);
  const [pinnedRoom, setPinnedRoom] = useState<VisualRoomId | null>(null);
  // Older runs without a final tableau still leave a readable last frame.
  const tailTime = beat.kind === "portrait" || beat.kind === "diary-highlight" ? soloPresentationDurationMs(beat.speech.text) - SOLO_EXIT_MS - 1
    : beat.kind === "house" ? (beat.text === null ? 2000 : visualSpeechDurationMs(beat.text)) - VISUAL_SPEECH_FADE_MS - 1 : elapsedMs;
  const clockElapsedMs = holdAtTail ? Math.min(elapsedMs, tailTime) : elapsedMs;
  const readingElapsedMs = holdAtTail ? Math.min(readingTime, tailTime) : readingTime;
  const mingleRooms = rooms.filter((room) => room.roomId.startsWith("mingle-"));
  const backgroundUrl = influenceRoomBackground(beat, voteLedger);
  const empowerHandoff: FormatMenuHandoff | null = (() => {
    if (!isEmpowerToFormatHandoff(sourcePreviousBeat, sourceBeat) || !sourcePreviousBeat) return null;
    const prevTarget = sourcePreviousBeat.kind === "house-result" ? sourcePreviousBeat.result : sourcePreviousBeat;
    if (prevTarget.kind !== "format-result") return null;
    const outgoingStage = <FormatPresentation cue={prevTarget.cue} roster={prevTarget.roster} currentStateEntry sharedBackdrop hideArt />;
    const outgoingUi = sourcePreviousBeat.kind === "house-result" && naturalHouseMessages
      ? <HouseResultLayout text={sourcePreviousBeat.text} elapsedMs={999_999} logoUrl={houseLogoUrl} controlsInset={fullscreen ? controlsInset : 0} grounded>{outgoingStage}</HouseResultLayout>
      : outgoingStage;
    return { elapsedMs: clockElapsedMs, paused, reducedMotion, outgoingUi };
  })();
  const thought = useSceneThinking();
  const canDissolve = !outgoingDissolve && !thought && shouldCrossDissolveInfluence(sourcePreviousBeat, sourceBeat, previousVoteLedger, voteLedger);
  let content;
  if (beat.kind === "alliance-introduction") {
    content = <AllianceIntroductionStage {...beat} logoUrl={houseLogoUrl} elapsedMs={clockElapsedMs} readingElapsedMs={readingElapsedMs} paused={paused} reducedMotion={reducedMotion} controlsInset={controlsInset} />;
  } else if (beat.kind === "diary-highlight") {
    content = <DiaryRoomStage beat={beat} logoUrl={houseLogoUrl} elapsedMs={clockElapsedMs} readingElapsedMs={readingElapsedMs} paused={paused} reducedMotion={reducedMotion} controlsInset={controlsInset} speechPresentation={speechPresentation} navigationRevision={navigationRevision} previousActorId={previousSpeakerId} hideSpeech={outgoingDissolve} skipEntranceFade={canDissolve} onReadyChange={onSceneReadyChange} />;
  } else if (beat.kind === "house-result") {
    const unifiedFormat = naturalHouseMessages && beat.result.kind === "format-result" && isUnifiedFormatSelectionCue(beat.result.cue, currentStateEntry) ? beat.result : null;
    const eliminationHouse = naturalHouseMessages ? extractEliminationCardSpec(beat.result) : null;
    if (unifiedFormat) {
      content = <FormatPresentation cue={unifiedFormat.cue} roster={unifiedFormat.roster} currentStateEntry={currentStateEntry} controlsInset={fullscreen ? controlsInset : 0} onReadyChange={onSceneReadyChange} handoff={empowerHandoff}
        houseMessage={{text: beat.text, elapsedMs: readingElapsedMs, logoUrl: houseLogoUrl}} />;
    } else if (eliminationHouse) {
      content = <EliminationStage
        player={eliminationHouse.player}
        eyebrow={eliminationHouse.eyebrow}
        headline={eliminationHouse.headline}
        facts={eliminationHouse.facts}
        houseMessage={{text: beat.text, elapsedMs: readingElapsedMs, logoUrl: houseLogoUrl}}
        exited
        animateExitFromColor={isFarewellToEliminationHandoff(sourcePreviousBeat, sourceBeat)}
        elapsedMs={clockElapsedMs}
        paused={paused}
        reducedMotion={reducedMotion}
        controlsInset={fullscreen ? controlsInset : 0}
        dataFormatCue={eliminationHouse.dataFormatCue}
        dataResolutionKind={eliminationHouse.dataResolutionKind}
        onReadyChange={onSceneReadyChange}
      />;
    } else {
      const groundedResult = naturalHouseMessages
        && (beat.result.kind === "format-result" || beat.result.kind === "two-names-stage")
        && isGroundedFormatResult(beat.result.cue) ? beat.result : null;
      const result = groundedResult
        ? <FormatPresentation cue={groundedResult.cue} roster={groundedResult.roster} currentStateEntry sharedBackdrop />
        : <VisualPresentationFrame beat={beat.result} naturalHouseMessages={naturalHouseMessages} houseLogoUrl={houseLogoUrl} rooms={rooms}
          elapsedMs={beat.result.kind === "winner" ? clockElapsedMs : 0} currentStateEntry paused reducedMotion={reducedMotion} fullscreen={fullscreen} controlsInset={0} roster={roster} />;
      content = naturalHouseMessages ? <HouseResultLayout text={beat.text} elapsedMs={readingElapsedMs} logoUrl={houseLogoUrl} controlsInset={fullscreen ? controlsInset : 0} winner={beat.result.kind === "winner"} grounded={Boolean(groundedResult)}
        backdrop={groundedResult && <RoomBackdrop source={resultRoom(groundedResult.cue.phase)} resilient />}>{result}</HouseResultLayout>
        : <div className="flex min-h-0 flex-1 flex-col gap-3" style={{paddingBottom:fullscreen ? controlsInset : 0}} data-house-result>
          {result}
          {hideHouseNarration ? <div className="shrink-0" style={{height:"clamp(56px, 20vh, 120px)"}} aria-hidden="true" />
            : <div className="relative flex shrink-0 flex-col rounded-xl border border-white/20 bg-black/85 p-3" style={{height:"clamp(56px, 20vh, 120px)"}} aria-label="House summary"><TimedSpeech advancePart="speech" text={beat.text} elapsedMs={readingElapsedMs} className="text-base leading-relaxed sm:text-lg" /></div>}
        </div>;
    }
  } else if (beat.kind === "canonical-result") {
    const eliminationSpec = extractEliminationCardSpec(beat);
    content = eliminationSpec
      ? <EliminationStage player={eliminationSpec.player} eyebrow={eliminationSpec.eyebrow} headline={eliminationSpec.headline} facts={eliminationSpec.facts} controlsInset={controlsInset} elapsedMs={clockElapsedMs} paused={paused} reducedMotion={reducedMotion} onReadyChange={onSceneReadyChange} />
      : <ResultStage compactCast={naturalHouseMessages} players={beat.players}><h2 className="text-center text-2xl">{beat.headline}</h2><p className="mt-3 text-center text-sm">{beat.detail}</p></ResultStage>;
  } else if (beat.kind === "elimination-result") {
    const eliminationSpec = extractEliminationCardSpec(beat)!;
    content = <EliminationStage player={eliminationSpec.player} eyebrow={eliminationSpec.eyebrow} headline={eliminationSpec.headline} facts={eliminationSpec.facts} controlsInset={controlsInset} elapsedMs={clockElapsedMs} paused={paused} reducedMotion={reducedMotion} onReadyChange={onSceneReadyChange} />;
  } else if (beat.kind === "two-names-stage" || beat.kind === "format-result") {
    content = <FormatPresentation elapsedMs={clockElapsedMs} paused={paused} reducedMotion={reducedMotion} cue={beat.cue} roster={beat.roster} currentStateEntry={currentStateEntry} controlsInset={controlsInset} handoff={empowerHandoff} onReadyChange={onSceneReadyChange} />;
  } else if (beat.kind === "two-names-decision") {
    content = <TwoNamesDecision beat={beat} elapsedMs={clockElapsedMs} reducedMotion={reducedMotion} currentStateEntry={currentStateEntry} controlsInset={controlsInset} />;
  } else if (beat.kind === "safety-chain") {
    content = <SafetyChain beat={beat} elapsedMs={clockElapsedMs} reducedMotion={reducedMotion} currentStateEntry={currentStateEntry} controlsInset={controlsInset} />;
  } else if (beat.kind === "nominee-selection") {
    content = <NomineeSelection beat={beat} elapsedMs={clockElapsedMs} reducedMotion={reducedMotion} controlsInset={controlsInset} />;
  } else if (beat.kind === "winner") {
    content = <WinnerScene beat={beat} elapsedMs={clockElapsedMs} />;
  } else if (beat.kind === "safety-bounce") {
    content = <SafetyBounceScene beat={beat} elapsedMs={clockElapsedMs} paused={paused} reducedMotion={reducedMotion} currentStateEntry={currentStateEntry} fullscreen={fullscreen} controlsInset={controlsInset} />;
  } else if (beat.kind === "portrait-room") {
    content = <PortraitRoom previousSpeakerId={beat.participants.length>0 && beat.participants.every(player=>player.fullBodyReferenceUrl) ? previousSpeakerId : undefined} navigationRevision={navigationRevision} paused={paused} onReadyChange={onSceneReadyChange} paginateLargeCast={beat.paginateLargeCast} floorPerspective backgroundUrl={backgroundUrl} beat={beat} controlsInset={controlsInset} elapsedMs={clockElapsedMs} readingElapsedMs={readingElapsedMs} reducedMotion={reducedMotion} speechPresentation={speechPresentation} hideSpeech={outgoingDissolve} />;
  } else if (beat.kind === "portrait") {
    const outgoingElimination = !outgoingDissolve && isEliminationToFarewellHandoff(sourcePreviousBeat, sourceBeat)
      ? extractEliminationCardSpec(sourcePreviousBeat)
      : null;
    const outgoingEliminationOpacity = outgoingElimination
      ? eliminationHandoffOpacity(clockElapsedMs, paused, reducedMotion, thought, thoughtStartsAtCueStart)
      : 0;
    content = voteLedger ? <VotePresentation backgroundUrl={backgroundUrl} beat={beat} ledger={voteLedger} roster={roster} controlsInset={controlsInset} onReadyChange={onSceneReadyChange} continuousImage
      hideSpeech={outgoingDissolve} paused={paused} reducedMotion={reducedMotion} elapsedMs={clockElapsedMs} readingElapsedMs={readingElapsedMs} />
      : beat.formatOffer ? <FormatMenuStage player={beat.player} offeredFormatIds={beat.formatOffer} backgroundUrl={backgroundUrl} controlsInset={controlsInset} handoff={empowerHandoff}
          speech={outgoingDissolve ? null : {text: beat.speech.text, elapsedMs: clockElapsedMs, readingElapsedMs, paused, reducedMotion, speechPresentation, continuousImage: true, holdTailImage: true, onReadyChange: onSceneReadyChange}} />
      : <SoloPresentation backgroundUrl={backgroundUrl} beat={beat} controlsInset={controlsInset} paused={paused} reducedMotion={reducedMotion} elapsedMs={clockElapsedMs} readingElapsedMs={readingElapsedMs} speechPresentation={speechPresentation} hideSpeech={outgoingDissolve} reserveSpeechSpace imageOpacity={outgoingDissolve ? 1 : undefined} onReadyChange={onSceneReadyChange} continuousImage
          renderOverlay={outgoingElimination && outgoingEliminationOpacity > 0 ? (stageHeight) => (
            <EliminationOverlayCard
              eyebrow={outgoingElimination.eyebrow}
              headline={outgoingElimination.headline}
              facts={outgoingElimination.facts}
              controlsInset={controlsInset}
              opacity={outgoingEliminationOpacity}
              stageHeight={stageHeight}
              pointerEventsNone
            />
          ) : undefined} />;
  } else if (beat.kind === "anonymous") {
    const opacity = sceneSpeechOpacity(beat.speech.text, clockElapsedMs, reducedMotion);
    content = <section aria-label="Anonymous speech" className={`mx-auto w-full max-w-2xl py-10 ${fullscreen ? "flex min-h-0 flex-1 flex-col px-4" : ""}`}><p className="mb-4 text-xs text-white/50">Anonymous</p>{opacity > 0 && <blockquote data-speech-bubble style={{ opacity }} className={`rounded-2xl border-2 border-white/60 bg-black/85 p-5 ${fullscreen ? "flex min-h-0 flex-1 flex-col" : ""}`}>{fullscreen ? <TimedSpeech advancePart="speech" text={beat.speech.text} elapsedMs={readingElapsedMs - SCENE_SPEECH_START_MS} /> : beat.speech.text}</blockquote>}</section>;
  } else if (beat.kind === "house") {
    const segment = hideHouseNarration && beat.text !== null ? null : <HouseSegment logoUrl={houseLogoUrl} fullscreen={fullscreen} text={beat.text} title={beat.title} elapsedMs={clockElapsedMs} paused={paused} reducedMotion={reducedMotion} />;
    content = naturalHouseMessages && beat.text !== null ? <div style={{paddingBottom:fullscreen ? controlsInset + 8 : 8}} className="relative isolate flex min-h-0 flex-1 flex-col justify-end overflow-hidden p-2"><RoomBackdrop source={beat.backgroundUrl ?? INFLUENCE_ROOMS.lobby} resilient /><div className="h-1/3 min-h-[90px] shrink-0"><HouseMessage text={beat.text} elapsedMs={readingElapsedMs} logoUrl={houseLogoUrl} /></div></div> : beat.backgroundUrl ? <div className="relative isolate flex min-h-0 flex-1 flex-col overflow-hidden"><RoomBackdrop source={beat.backgroundUrl} resilient />{segment}</div> : segment;
  } else if (beat.kind === "scene") {
    const isMingle = beat.roomId.startsWith("mingle-");
    const selectedRoom = isMingle && !beat.roomLabel && !fullscreen && pinnedRoom && mingleRooms.some((room) => room.roomId === pinnedRoom) ? pinnedRoom : beat.roomId;
    const selectedScene = rooms.find((room) => room.roomId === selectedRoom);
    const scene = selectedScene ?? retainedScene;
    // Never anchor new-scene dialogue to an old scene, including while a room is pinned.
    // On outgoing dissolves, hide the speech bubble while retaining the speaker's shot/camera focus.
    const sceneSpeech = selectedScene?.id === beat.sceneId && selectedRoom === beat.roomId ? beat.speech : null;
    const speech = outgoingDissolve ? null : sceneSpeech;
    const sceneFocusPlayerId = focusActor?.id ?? sceneSpeech?.playerId ?? undefined;
    content = <div className="flex min-h-0 flex-1 flex-col gap-3">
      {beat.roomLabel && <p data-room-context-label className="shrink-0 text-center text-sm font-medium tracking-wide text-[#e6ce9a]">{beat.roomLabel}</p>}
      {isMingle && !beat.roomLabel && !fullscreen && <nav aria-label="Mingle rooms" className="flex shrink-0 flex-wrap justify-center gap-2">
        <button type="button" aria-pressed={pinnedRoom === null} onClick={() => setPinnedRoom(null)} className="rounded-full border border-white/20 px-3 py-1.5 text-sm aria-pressed:bg-white aria-pressed:text-black">Follow speaker</button>
        {mingleRooms.map((room) => <button key={room.roomId} type="button" aria-pressed={pinnedRoom === room.roomId} onClick={() => setPinnedRoom(room.roomId)} className="rounded-full border border-white/20 px-3 py-1.5 text-sm aria-pressed:bg-white aria-pressed:text-black">{VISUAL_ROOMS[room.roomId].name}</button>)}
      </nav>}
      <div className="relative flex min-h-0 flex-1 flex-col">
        {scene && <VisualSceneView onReadyChange={onSceneReadyChange} controlsInset={controlsInset} scene={scene} speech={speech} focusPlayerId={sceneFocusPlayerId} focusActor={focusActor} elapsedMs={clockElapsedMs} readingElapsedMs={readingElapsedMs} speechPresentation={speechPresentation} speechDurationMs={beat.speechDurationMs} navigationRevision={navigationRevision} reducedMotion={reducedMotion} />}
      </div>
    </div>;
  } else {
    const unsupported: never = beat;
    throw new Error(`Unsupported visual presentation: ${JSON.stringify(unsupported)}`);
  }
  const dissolveProgress = canDissolve ? stageDissolveProgress(clockElapsedMs, paused, reducedMotion) : 1;
  const incomingNode = <div data-presentation-current-entry={currentStateEntry || undefined} className={`w-full text-white ${(beat.kind !== "anonymous" || fullscreen) ? "flex min-h-0 flex-1 flex-col" : ""}`}>
    {content}
    {status && <p role="status" className="mt-3 shrink-0 text-center text-sm text-white/60">{status === "preparing" ? "Preparing the next scene…" : "Using portraits for this scene."}</p>}
  </div>;
  if (outgoingDissolve || (beat.kind === "anonymous" && !fullscreen)) {
    return incomingNode;
  }
  const outgoingNode = canDissolve && dissolveProgress < 1 && sourcePreviousBeat ? (
    <SceneThinkingProvider thought={null}>
      <VisualPresentationFrame
        beat={sourcePreviousBeat}
        rooms={sourcePreviousRooms}
        elapsedMs={999_999}
        readingElapsedMs={999_999}
        outgoingDissolve
        paused
        reducedMotion
        fullscreen={fullscreen}
        controlsInset={controlsInset}
        voteLedger={previousVoteLedger}
        roster={sourceRoster}
        hideHouseNarration={hideHouseNarration}
        naturalHouseMessages={naturalHouseMessages}
        houseLogoUrl={houseLogoUrl}
      />
    </SceneThinkingProvider>
  ) : null;
  return <StageCrossDissolve progress={dissolveProgress} outgoing={outgoingNode} incoming={incomingNode} />;
}


function TwoNamesDecision({beat, elapsedMs, currentStateEntry, reducedMotion, controlsInset}: {
  beat:Extract<VisualPresentationBeat,{kind:"two-names-decision"}>;elapsedMs:number;currentStateEntry:boolean;reducedMotion:boolean;controlsInset:number;
}) {
  const thought = useSceneThinking();
  if (currentStateEntry || (!thought && elapsedMs >= soloPresentationDurationMs(beat.speech.text))) {
    return <div className="flex min-h-0 flex-1 flex-col" data-two-names-decision-reveal={beat.cue.kind}><FormatPresentation cue={beat.cue} roster={beat.roster} currentStateEntry={currentStateEntry} controlsInset={controlsInset} /></div>;
  }
  return <div data-two-names-decision-speech={beat.cue.kind} className="flex min-h-0 flex-1 flex-col">
    <SoloPresentation backgroundUrl={influenceRoomBackground(beat)} beat={{kind:"portrait",purpose:"Decision",caption:"Two Names",player:beat.player,speech:beat.speech}} elapsedMs={elapsedMs} reducedMotion={reducedMotion} controlsInset={controlsInset} />
  </div>;
}

/** Natural House copy lives with its scenery/result, including when audio is present. */
export function hasInlineHouseMessage(beat: VisualPresentationBeat | null | undefined): boolean {
  return beat?.kind === "alliance-introduction"
    || (beat?.kind === "diary-highlight" && beat.role === "question")
    || beat?.kind === "house-result"
    || beat?.kind === "house" && beat.text !== null;
}
