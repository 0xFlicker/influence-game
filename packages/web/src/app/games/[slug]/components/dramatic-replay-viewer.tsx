"use client";

import {twoNamesDecisionSpeechAction} from "@influence/engine/influence-decision-speech";
import type {PresentationCue} from "./types";
import type {AudioWatchCoordinate} from "@influence/engine/audio-watch";
import {HouseNarration} from "@/components/watch/house-narration";
import {WatchPageContext} from "@/components/watch/watch-page-context";
import {RoomBackdrop} from "./stage-backdrop";
import {resultRoom} from "./influence-rooms";
import {influencePresentationPolicy} from "./influence-presentation-director";
import {influenceProductionReference} from "@/lib/replay-export/influence-production-reference";
import {useGamePlayback,useIsFollowPlayer} from "@/components/watch/game-playback";
import {useWatchVoice} from "@/components/watch/use-watch-voice";
import {influenceTranscriptAudioIdentity} from "@/components/watch/audio-watch-coordinate";
import {sampleWatch} from "@/components/watch/watch-sampling";
import {soloPresentationDurationMs} from "./solo-presentation-timing";
import {WatchClock} from "@/components/watch/watch-clock";
import {useWatchTimeline} from "@/components/watch/use-watch-timeline";
import {isFormatSocialTranscriptMessage, buildClassicPresentationCues, buildReplayPlayersForCue, classicEliminatedPlayerIds, comparePresentationCues, findCueForAdjacentScene, formatCueScene, formatSnapshotForPresentationCursor, mergeFormatAndSocialCues} from "./influence-replay-cues";
export {isFormatSocialTranscriptMessage, buildClassicPresentationCues, buildReplayPlayersForCue, comparePresentationCues, findCueForAdjacentScene, formatSnapshotForPresentationCursor} from "./influence-replay-cues";

import { Component, type ReactNode, useState, useEffect, useLayoutEffect, useRef, useMemo, useCallback } from "react";
import { FitPresentation } from "./fit-presentation";
import { usePlayerFullscreen } from "@/components/watch/use-player-fullscreen";
import {WatchThinking} from "@/components/watch/watch-thinking";
import {influenceThinkingActor, influenceThinkingText} from "./influence-thinking";
import {useWatchPreferences, type WatchPreferenceScope} from "@/components/watch/use-watch-preferences";
import {WatchWaiting} from "@/components/watch/watch-waiting";
import {getPublicWatchIntelligence} from "@/lib/api";
import { gameReplaySequenceHref } from "@/lib/game-links";
import { WatchTransport } from "@/components/watch/watch-transport";
import { useWatchKeyboard } from "@/components/watch/use-watch-keyboard";
import { VisualPresentation, presentationBeatOwnsBackdrop } from "./visual-presentation";
import { compileVoteLedgers } from "./vote-ledger-model";
import { useVisualWatchSnapshot,useVisualWatchChoice } from "./use-visual-watch";
import { previousPortraitRoomSpeaker, visualWatchPresentation } from "./visual-watch-model";
import { MotionConfig } from "motion/react";
import type {
  TranscriptEntry,
  GamePlayer,
  GameDetail,
  GameWatchReplayFrame,
} from "@/lib/api";
import type {
} from "./types";
import {
  PHASE_TRANSITION_LABELS,
  phaseColor,
  setPhaseAttr,
  setEndgameAttr,
  ENDGAME_PHASES,
  ROOM_TYPE_COLORS,
} from "./constants";
import { ConnectionBadge, GameStateHUD } from "./game-info";
import { buildStoryScenes } from "./house-story";
import { buildEndgamePresentationCues, compileRevealedWinnerCues } from "./endgame-presentation";
import { compileSafetyBounceLobbyLookup } from "./safety-bounce-scene-model";
import { shouldSuppressDramaticAdvance } from "./dramatic-interaction";
import {
  type MatchWatchPlaybackState,
  type PresentationHydrationState,
} from "./match-watch-model";
import type { WatchConnStatus } from "./types";
import {
  compileFormatPresentationPrefix,
  formatPresentationDecisionsFromFrames,
  formatPresentationEligibilityFromFrames,
} from "./format-presentation-model";
import { useWatchAnalytics } from "@/components/watch/use-watch-analytics";
import { usePresentationDirector } from "./influence-presentation-director";
import { FormatPresentation, formatPresentationOwnsBackdrop } from "./format-presentation";
import { ActiveFormatOverlay } from "./active-format-label";
import { FormatRulesDialog } from "./format-rules-dialog";
import { findPresentationCueIndexForSequence } from "./presentation-sequence";
import {composeInfluencePresentation, influenceCastArt} from "./influence-presentation";
import {joinsHouseResult} from "./result-presentation";
import {InfluenceOpeningFrame} from "./influence-opening-frame";
import {influenceMusic, influenceOpeningAudio} from "./influence-music";
import {speechMusicVolume} from "@/components/watch/watch-music";
import {useWatchMusic} from "@/components/watch/use-watch-music";
import {WatchBuffering} from "@/components/watch/watch-waiting";
import {useOpeningAudio} from "@/components/watch/use-opening-audio";

import {useReplayShare} from "@/components/watch/use-replay-share";
import {replayShareHref, type ReplayShareState} from "@/lib/replay-share";
import {gameReplayHref} from "@/lib/game-links";
import {
  useInitialWatchProgress,
  useMomentReactionBatcher,
  useWatchProgressTracking,
  useWatchViewerScope,
} from "@/components/watch/use-watch-tracking";
import type { InitialWatchResumeDecision } from "@/lib/watch-progress";

interface DramaticReplayViewerProps {
  anonymous?: boolean;
  preferenceScope?: WatchPreferenceScope;
  game: GameDetail;
  messages: TranscriptEntry[];
  players: GamePlayer[];
  replayFrames?: GameWatchReplayFrame[];
  live?: boolean;
  connStatus?: WatchConnStatus;
  presentationHydrationStatus?: PresentationHydrationState["status"];
  embedded?: boolean;
  /** Canonical event sequence to seek to on first load (completed replay deep-links). */
  startSequence?: number;
  /** Exact canonical presentation cue key to seek to on first load (e.g. House Cut deep-link). */
  startCue?: string;
  /** In-frame seek trigger (e.g. switching House Cuts inside an embed without remounting). */
  jumpRequest?: { id: number; sequence?: number; cue?: string };
  /** Chrome theme for surrounding transport controls only (never alters the stage picture). */
  chromeTheme?: "dark" | "light";
  /** Strictly read-only embed surface: omits mutating Share button and redundant Theater toggle. */
  readOnlyEmbed?: boolean;
  /** External mute sync from host embed config (e.g. Pocket OS Silent Mode). Never autoplays audio. */
  externalMuted?: { muted: boolean; version: number };
  /** Fires once the replay cues are loaded and ready for playback. */
  onReady?: () => void;
  onPlaybackStateChange?: (state: MatchWatchPlaybackState) => void;
}

export function DramaticReplayViewer(props: DramaticReplayViewerProps) {
  const shared = useReplayShare(props.preferenceScope !== "production");
  const preferences = useWatchPreferences(props.preferenceScope, shared.preferences, props.anonymous);
  // MatchWatchShell passes `embedded` for normal in-page layout; external embeds pass `anonymous`/`readOnlyEmbed`.
  const trackingEnabled = !props.anonymous && !props.readOnlyEmbed && props.preferenceScope !== "production";
  const explicitLink = Boolean(shared.state || props.startCue || props.startSequence !== undefined);
  const viewerScope = useWatchViewerScope();
  const initialWatch = useInitialWatchProgress(props.game.id, trackingEnabled, Boolean(props.live), explicitLink);
  if (shared.error) return <p role="alert">{shared.error}</p>;
  if (!shared.ready || !preferences.ready || !initialWatch.ready) return <WatchWaiting label="Preparing the player…" />;
  const sessionKey = trackingEnabled ? `${props.game.id}:${viewerScope}` : props.game.id;
  return (
    <MotionConfig reducedMotion="user">
      <PlaybackContractBoundary key={sessionKey}><DramaticReplayTheater {...props} shared={shared.state} preferences={preferences} initialWatchDecision={initialWatch.decision} /></PlaybackContractBoundary>
    </MotionConfig>
  );
}

class PlaybackContractBoundary extends Component<{children: ReactNode}, {error: Error | null}> {
  state: {error: Error | null} = {error: null};
  static getDerivedStateFromError(error: Error) { return {error}; }
  render() {
    if (this.state.error) return <section role="alert" className="rounded-xl border border-amber-400/40 bg-black/80 p-6 text-white"><h2 className="text-lg font-semibold">Playback stopped</h2><p>{this.state.error.name === "PresentationContractError" ? this.state.error.message : "This recording could not be presented. The game is unaffected."}</p></section>;
    return this.props.children;
  }
}

const EMPTY_REPLAY_FRAMES: GameWatchReplayFrame[] = [];

function DramaticReplayTheater({
  game,
  messages,
  players,
  replayFrames = EMPTY_REPLAY_FRAMES,
  live = false,
  connStatus,
  presentationHydrationStatus,
  embedded = false,
  startSequence,
  startCue,
  jumpRequest,
  chromeTheme = "dark",
  readOnlyEmbed = false,
  externalMuted,
  onReady,
  onPlaybackStateChange,
  preferences,
  anonymous = false,
  preferenceScope = "viewer",
  shared,
  initialWatchDecision,
}: DramaticReplayViewerProps & {shared?:ReplayShareState; preferences: ReturnType<typeof useWatchPreferences>; initialWatchDecision: InitialWatchResumeDecision}) {
  const visualSnapshot=useVisualWatchSnapshot(game.id,true,live,anonymous);
  const composeRooms=players.length>0 && players.every(player=>visualSnapshot?.fullBodies?.[player.id]);
  const initialSequenceSeekAppliedRef = useRef(false);
  // Backward compat: always filter out old scope='thinking' entries (they lack per-message association)
  const filteredMessages = useMemo(
    () => messages.filter((m) => m.scope !== "thinking"),
    [messages],
  );
  const isFormatGame =
    (game.gameKernel ?? game.watchState?.gameKernel) === "format";
  const formatRoster = useMemo(
    () => players.map((player) => ({
      id: player.id,
      name: player.name,
      persona: player.persona,
      personaKey: player.personaKey,
      avatarUrl: player.avatarUrl,
      currentAgent: player.currentAgent,
      modelPreference: player.modelPreference,
    })),
    [players],
  );
  const scenes = useMemo(() => buildStoryScenes(filteredMessages), [filteredMessages]);
  const classicCues = useMemo(
    () => buildClassicPresentationCues(scenes, replayFrames, players,{composeRooms,gameKernel:isFormatGame ? "format" : "classic",messages:filteredMessages}),
    [replayFrames, scenes, players,composeRooms,isFormatGame,filteredMessages],
  );
  const formatCompilation = useMemo(
    () => compileFormatPresentationPrefix({
      gameId: game.id,
      gameKernel: game.gameKernel ?? game.watchState?.gameKernel ?? "classic",
      formatManifest: game.formatManifest,
      empowerRevoteVersion: game.empowerRevoteVersion,
      gameSchemaVersion: game.gameSchemaVersion,
      roster: formatRoster,
      decisions: formatPresentationDecisionsFromFrames(replayFrames, game.gameSchemaVersion),
      eligiblePlayerIdsByRound: formatPresentationEligibilityFromFrames(replayFrames),
    }),
    [
      formatRoster,
      game.gameKernel,
      game.formatManifest,
      game.empowerRevoteVersion,
      game.gameSchemaVersion,
      game.id,
      game.watchState?.gameKernel,
      replayFrames,
    ],
  );
  const canonicalPresentationCues = useMemo(
    () => [...(isFormatGame
      ? mergeFormatAndSocialCues(formatCompilation.cues, classicCues, scenes)
      : classicCues), ...buildEndgamePresentationCues(replayFrames)].sort(comparePresentationCues),
    [
      classicCues,
      formatCompilation.cues,
      isFormatGame,
      scenes,
      replayFrames,
    ],
  );
  // Live-tail waiting follows the game lifecycle, including after navigation.
  const {director, snapshot: directorSnapshot, scope: animationScope, reducedMotion} = usePresentationDirector({followTail:live});
  const sourceCues = useMemo(() => composeInfluencePresentation(game.id, canonicalPresentationCues, players, scenes, game.gameSchemaVersion, {speechPrefixComplete: isFormatGame || !live || game.status === "completed" || game.status === "cancelled"}), [canonicalPresentationCues, game.id, players, scenes, game.gameSchemaVersion, isFormatGame, live, game.status]);
  // A summary arriving while a result is already on air cannot interrupt it.
  const activeKey = directorSnapshot.cueKeys[directorSnapshot.cursor];
  const activeSourceIndex = activeKey ? sourceCues.findIndex(cue => cue.key === activeKey) : -1;
  const onAirResult = activeSourceIndex >= 0 && joinsHouseResult(sourceCues[activeSourceIndex]!, sourceCues[activeSourceIndex + 1]) ? activeKey : undefined;
  const presentationCues = useMemo(() => sourceCues.filter((cue, index) => cue.key === onAirResult || !joinsHouseResult(cue, sourceCues[index + 1])), [sourceCues, onAirResult]);
  const effectiveStartCue = shared?.cue ?? startCue;
  const sharedCueIndex = effectiveStartCue ? presentationCues.findIndex(cue => cue.key === effectiveStartCue ||
    cue.source === "classic" && cue.joinsPreviousResult && cue.houseResultCue?.key === effectiveStartCue) : -1;
  const latestFrame = replayFrames.at(-1);
  const latestPhaseStart = replayFrames.findLast(frame => frame.eventType === "game.phase_entered")?.sequence
    ?? replayFrames.find(frame => frame.round === latestFrame?.round && frame.phase === latestFrame.phase)?.sequence ?? 0;
  const phaseCueIndex = presentationCues.findIndex(cue => cue.source !== "opening" && (cue.canonicalSequence ?? 0) >= latestPhaseStart);
  const latestPhaseIndex = phaseCueIndex >= 0 ? phaseCueIndex : Math.max(0, presentationCues.length - 1);
  const voteLedgers = useMemo(() => compileVoteLedgers(presentationCues), [presentationCues]);
  const revealedWinners = useMemo(() => compileRevealedWinnerCues(presentationCues), [presentationCues]);
  const lobbyMessages = useMemo(() => compileSafetyBounceLobbyLookup(classicCues, scenes), [classicCues, scenes]);
  const followed=useIsFollowPlayer();
  const getWatchId = useWatchAnalytics(director, game.id, "influence", anonymous ? null : live ? "live" : "replay");
  const { fullscreen: nativeFullscreen, theater, theaterButton, toggleTheater, expanded, button: fullscreenButton, error: fullscreenError, toggle: toggleFullscreen } = usePlayerFullscreen(animationScope,followed);
  const {thinking:showThinking, setThinking:setShowThinking} = preferences;
  const timeline = useWatchTimeline(director, presentationCues, showThinking);
  const trackingEnabled = !anonymous && !readOnlyEmbed && preferenceScope !== "production";
  const reactionsEnabled = !anonymous && !readOnlyEmbed && preferenceScope !== "production";
  const presentationCueCountRef = useRef(presentationCues.length);
  useEffect(() => {
    presentationCueCountRef.current = presentationCues.length;
  }, [presentationCues.length]);
  const canCompleteInfluence = !live && game.status !== "in_progress" && game.status !== "suspended";
  const canCompleteInfluenceRef = useRef(canCompleteInfluence);
  useEffect(() => {
    canCompleteInfluenceRef.current = canCompleteInfluence;
  }, [canCompleteInfluence]);
  useWatchProgressTracking({
    enabled: trackingEnabled,
    director,
    timeline,
    gameId: game.id,
    gameKind: "influence",
    live,
    audience: null,
    getCueMetadata: (cue) => {
      const snap = director.getSnapshot();
      const terminal = canCompleteInfluenceRef.current;
      return {
        canonicalSequence: cue?.canonicalSequence ?? null,
        cursor: null,
        followingLive:
          live
          && (snap.waitingAtTail || snap.cursor >= Math.max(0, presentationCueCountRef.current - 1)),
        canComplete: terminal,
        atEpisodeEnd:
          terminal
          && (snap.endedNaturally || snap.waitingAtTail)
          && snap.cueKeys.length > 0
          && snap.cursor >= Math.max(0, presentationCueCountRef.current - 1),
      };
    },
  });
  const handleMomentReaction = useMomentReactionBatcher({
    enabled: reactionsEnabled,
    director,
    gameId: game.id,
    analyticsGameId: game.id,
    getWatchId,
    gameKind: "influence",
    playbackMode: live ? "live" : "replay",
    audience: null,
    getActivePart: (cue, isThinking) => {
      if (cue?.source === "opening") return "opening";
      if (isThinking) return "thinking";
      if (cue && influencePresentationPolicy.speech(cue)) return "speech";
      return "scene";
    },
  });
  const controlsRef = useRef<HTMLDivElement>(null);
  const controlsHovered = useRef(false);
  const [controlsVisible, setControlsVisible] = useState(true);
  const [expandedControlsInset, setExpandedControlsInset] = useState(140);
  useLayoutEffect(() => {
    const node = controlsRef.current;
    if (!expanded || !node) return;
    const measure = () => {
      const measured = Math.ceil(node.offsetHeight);
      if (measured > 0) setExpandedControlsInset(prev => prev === measured ? prev : measured);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  }, [expanded]);
  const controlsVisibleRef = useRef(true);
  const controlsRevealedByMoveAtRef = useRef<number | null>(null);
  const controlsTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const reconnectHydrationPendingRef = useRef(false);
  // Scroll ref for stacked diary/mingle content (INF-93)

  const savedResumeCueIndex = useMemo(() => {
    if (
      shared
      || startCue
      || startSequence !== undefined
      || (initialWatchDecision.kind !== "session" && initialWatchDecision.kind !== "singleton")
    ) {
      return -1;
    }
    const saved = initialWatchDecision.record;
    const keyIndex = saved.cueKey
      ? presentationCues.findIndex(
          (cue) =>
            cue.key === saved.cueKey
            || (cue.source === "classic" && cue.joinsPreviousResult && cue.houseResultCue?.key === saved.cueKey),
        )
      : -1;
    if (keyIndex >= 0) return keyIndex;
    if (saved.canonicalSequence !== null) {
      return findPresentationCueIndexForSequence(presentationCues, saved.canonicalSequence);
    }
    return -1;
  }, [shared, startCue, startSequence, initialWatchDecision, presentationCues]);
  const hasBehindLiveSavedTarget =
    !shared
    && !startCue
    && startSequence === undefined
    && (initialWatchDecision.kind === "session" || initialWatchDecision.kind === "singleton");
  const fallbackCueIndex =
    shared || startCue
      ? (effectiveStartCue
          ? (sharedCueIndex >= 0 ? sharedCueIndex : (!shared?.cue && startSequence !== undefined ? findPresentationCueIndexForSequence(presentationCues, startSequence) : -1))
          : startSequence === undefined ? 0 : findPresentationCueIndexForSequence(presentationCues, startSequence))
      : startSequence !== undefined
        ? findPresentationCueIndexForSequence(presentationCues, startSequence)
        : savedResumeCueIndex >= 0
          ? savedResumeCueIndex
          : hasBehindLiveSavedTarget && live && presentationHydrationStatus !== "ready"
            ? -1
            : live
              ? (isFormatGame ? latestPhaseIndex : presentationCues.length - 1)
              : 0;
  const fallbackCue = fallbackCueIndex >= 0 ? presentationCues[fallbackCueIndex] ?? null : null;
  const activeCue = director.getActiveCue() ?? fallbackCue;
  const effectivePresentationCursor =
    directorSnapshot.cueKeys.length > 0
      ? directorSnapshot.cursor
      : Math.max(0, fallbackCueIndex);
  const openingCue = activeCue?.source === "opening" ? activeCue : null;
  const openingPlayer = openingCue?.opening.player ? players.find(player => player.id === openingCue.opening.player?.id) : undefined;
  const classicCue = activeCue?.source === "classic" ? activeCue : null;
  const formatCue = activeCue?.source === "format" ? activeCue : null;
  const [chainReveal, setChainReveal] = useState<{key: string; revealed: boolean} | null>(null);
  useEffect(() => {
    if (!activeCue || (activeCue.kind !== "safety_bounce_pointer" && !twoNamesDecisionSpeechAction(activeCue.kind)) || !activeCue.spokenMessage) return;
    return sampleWatch(director, () => {
      const revealed = !director.getThinkingFrame() && director.getElapsedBaseMs() >= soloPresentationDurationMs(activeCue.spokenMessage!);
      setChainReveal(previous => previous?.key === activeCue.key && previous.revealed === revealed ? previous : {key:activeCue.key,revealed});
    });
  }, [activeCue, director]);
  const presentedFormatSnapshot = useMemo(() => {
    if (!isFormatGame || !activeCue) return null;
    if (activeCue.source === "format" && (activeCue.kind === "safety_bounce_pointer" || twoNamesDecisionSpeechAction(activeCue.kind)) && activeCue.spokenMessage
      && !(chainReveal?.key === activeCue.key && chainReveal.revealed)
      && !(live && directorSnapshot.hydrationWatermark !== null && activeCue.canonicalSequence <= directorSnapshot.hydrationWatermark)) return activeCue.before;
    return formatSnapshotForPresentationCursor(
      presentationCues,
      effectivePresentationCursor,
      activeCue.round,
    );
  }, [activeCue, isFormatGame, effectivePresentationCursor, directorSnapshot.hydrationWatermark, presentationCues, chainReveal, live]);
  const activeFormatIdForSocialScene = classicCue?.phase === "FORMAT_MINGLE" ? presentedFormatSnapshot?.activeFormatId ?? null : null;
  const [rulesFormatId, setRulesFormatId] = useState<typeof activeFormatIdForSocialScene>(null);
  const messageIndex = classicCue?.messageIndex ?? 0;
  const scene = classicCue
    ? scenes[classicCue.sceneIndex]
    : activeCue && activeCue.source !== "classic"
      ? formatCueScene(activeCue)
      : undefined;
  const currentMessage = scene?.messages[messageIndex] ?? null;
  const allVisibleMessages = useMemo(() => {
    const msgs: TranscriptEntry[] = [];
    const seenMessages = new Set<string>();
    const visibleCues = presentationCues.slice(0, effectivePresentationCursor + 1);
    for (const cue of visibleCues) {
      if (cue.source !== "classic") continue;
      const message = scenes[cue.sceneIndex]?.messages[cue.messageIndex];
      if (!message || (isFormatGame && !isFormatSocialTranscriptMessage(message))) {
        continue;
      }
      const messageKey = `${cue.sceneIndex}:${cue.messageIndex}`;
      if (seenMessages.has(messageKey)) continue;
      seenMessages.add(messageKey);
      msgs.push(message);
    }
    return msgs;
  }, [effectivePresentationCursor, isFormatGame, presentationCues, scenes]);

  const canonicalReplayFrame = useMemo(() => {
    if (openingCue) return null;
    if (!isFormatGame || replayFrames.length === 0) return null;
    const canonicalSequence = activeCue?.canonicalSequence;
    if (canonicalSequence === null || canonicalSequence === undefined) {
      return replayFrames[0] ?? null;
    }
    // A committed resolution expands into votes, pool and choice before the exit.
    // Keep the cast on its preceding canonical frame until that exit is presented.
    const beforeExit = activeCue?.source === "format" && ["format_roll_call", "format_aggregate", "format_tiebreak", "format_deciding_vote"].includes(activeCue.kind);
    for (let index = replayFrames.length - 1; index >= 0; index -= 1) {
      const frame = replayFrames[index]!;
      if (beforeExit ? frame.sequence < canonicalSequence : frame.sequence <= canonicalSequence) return frame;
    }
    return replayFrames[0] ?? null;
  }, [activeCue, openingCue, isFormatGame, replayFrames]);

  // Classic replay retains its frozen transcript parser. Format replay status
  // comes only from the canonical replay-frame snapshot at the active cue.
  const eliminatedIds = useMemo(() => {
    if (isFormatGame) {
      return new Set(
        canonicalReplayFrame?.players
          .filter((player) => player.status === "eliminated")
          .map((player) => player.id) ?? [],
      );
    }
    const lastMessage = allVisibleMessages.at(-1);
    const prefix = lastMessage ? filteredMessages.slice(0, filteredMessages.indexOf(lastMessage) + 1) : [];
    return classicEliminatedPlayerIds(prefix, players);
  }, [allVisibleMessages, filteredMessages, canonicalReplayFrame, isFormatGame, players]);

  const aliveCount = isFormatGame && canonicalReplayFrame
    ? canonicalReplayFrame.counts.alivePlayers
    : players.length - eliminatedIds.size;

  // Build players with correct alive/eliminated status for current replay position
  const replayPlayers = useMemo(
    () => openingCue ? players.map(player => ({...player, status: "alive" as const, shielded: false, pressureStatus: undefined, exposeScore: undefined})) : buildReplayPlayersForCue({
      players,
      isFormatGame,
      canonicalFrame: canonicalReplayFrame,
      classicEliminatedIds: eliminatedIds,
      live,
    }),
    [canonicalReplayFrame, eliminatedIds, isFormatGame, players, live, openingCue],
  );

  const visualData = useVisualWatchChoice(game.id,activeCue?.key,visualSnapshot);
  const priorLobbyMessages = formatCue ? lobbyMessages(formatCue.round, formatCue.canonicalSequence) : [];
  const visual = visualWatchPresentation(
    visualData ?? { enabled: true, status: null, portraits: {}, scenes: [] }, revealedWinners[Math.min(directorSnapshot.cursor, presentationCues.length - 1)] ?? activeCue, currentMessage, replayPlayers, priorLobbyMessages, replayFrames,
  );
  const previousIndex = presentationCues.findIndex(cue => cue.key === activeCue?.key) - 1;
  const previousCue = previousIndex >= 0 ? presentationCues[previousIndex] : undefined;
  const previousMessage = previousCue?.source === "classic" ? scenes[previousCue.sceneIndex]?.messages[previousCue.messageIndex] ?? null : previousCue?.decisionSpeechEntry ?? null;
  const previousVisual = previousCue && previousCue.source !== "opening"
    ? visualWatchPresentation(visualData ?? {enabled:true,status:null,portraits:{},scenes:[]}, revealedWinners[previousIndex] ?? previousCue, previousMessage, replayPlayers, [], replayFrames)
    : null;
  const previousBeat = previousVisual?.beat ?? null;
  const previousVoteLedger = previousIndex >= 0 ? voteLedgers[previousIndex] ?? null : null;
  const previousSpeakerId = visual.beat?.kind === "diary-highlight"
    ? (previousBeat?.kind === "diary-highlight" && previousBeat.player.id === visual.beat.player.id ? previousBeat.player.id : null)
    : previousPortraitRoomSpeaker(visual.beat, previousBeat);
  // Self-painting scenes own the sole stage backdrop; the fallback room in
  // the stage must not render a second copy inset behind them. Computed
  // before the memoized callbacks below as a pure read of the current beat.
  const ownsCurrentStateEntry = Boolean(live && formatCue && directorSnapshot.hydrationWatermark !== null
    && formatCue.canonicalSequence <= directorSnapshot.hydrationWatermark);
  const ownsStageBackdrop = visual.beat
    ? presentationBeatOwnsBackdrop(visual.beat, ownsCurrentStateEntry)
    : formatCue ? formatPresentationOwnsBackdrop(formatCue, ownsCurrentStateEntry) : false;
  const thinkingActor = influenceThinkingActor(activeCue, visual.beat);
  const thinkingSpeaker = players.find(player => player.id === thinkingActor)?.name ?? "Player";
  const thoughtSequence = activeCue?.canonicalSequence;
  const thoughtMessage = activeCue?.decisionSpeechEntry ?? currentMessage;
  const messageThought = thoughtMessage?.thinking;
  const messageId = thoughtMessage?.id;
  const entrySequence = thoughtMessage?.entrySequence;
  const thoughtRound = activeCue?.round, thoughtPhase = activeCue?.phase;
  const classicThought = activeCue?.source === "classic" || Boolean(activeCue?.decisionSpeechEntry);
  const loadThinking = useCallback(async (signal: AbortSignal) => {
    if (!thinkingActor || thoughtRound === undefined || !thoughtPhase) return null;
    if (classicThought && messageThought) return messageThought;
    if (thoughtSequence == null) return null;
    const result = await getPublicWatchIntelligence(game.slug, {actorPlayerId:thinkingActor, round:thoughtRound, phase:thoughtPhase, throughEventSequence:thoughtSequence, throughTranscriptSequence:entrySequence ?? 0, limit:4}, signal, anonymous);
    if (!result.ok) return null;
    return activeCue ? influenceThinkingText(result.intelligence.thinking.cards, activeCue, thinkingActor, messageId) : null;
  }, [anonymous, game.slug, thinkingActor, thoughtSequence, thoughtRound, thoughtPhase, messageThought, messageId, entrySequence, classicThought, activeCue]);
  const coordinateForCue=useCallback((candidate:PresentationCue):AudioWatchCoordinate|null=>{
    if (candidate.source === "opening" || candidate.source === "house" || candidate.voteSummary) return null;
    const message=candidate.decisionSpeechEntry ?? (candidate.source === "classic" ? scenes[candidate.sceneIndex]?.messages[candidate.messageIndex] : formatCueScene(candidate)?.messages[0]);
    const transcriptIdentity=(candidate.source === "classic" || candidate.decisionSpeechEntry) && message ? influenceTranscriptAudioIdentity(message) : null;
    if (candidate.source === "classic" && !transcriptIdentity) return null;
    const ballot=candidate.source === "format" ? candidate.visualBallot ?? (candidate.kind === "format_roll_call" ? candidate.ballot : null) : candidate.source === "endgame" ? candidate.ballot : null;
    const actorId=ballot?.voterId ?? (candidate.source === "format" && candidate.kind === "two_names_plea" ? candidate.speakerId : message?.speakerPlayerId ?? message?.fromPlayerId ?? null);
    return {kind:"influence",...transcriptIdentity,eventSequence:candidate.canonicalSequence ?? message?.firstDurableEventSequence ?? 0,actorId,part:"speech"};
  },[scenes]);
  const [playRequested, setPlayRequested] = useState(!followed);
  const followPosition = () => activeCue ? {kind:"influence" as const,...influenceProductionReference(activeCue,
    key=>presentationCues.find(candidate=>candidate.key===key),candidate=>candidate.source==="classic"?scenes[candidate.sceneIndex]?.messages[candidate.messageIndex]:undefined)} : null;
  const concluded=useCallback(()=>{
    const current=director.getActiveCue();
    return current?.source==='endgame'&&current.kind==='endgame_winner'&&current.phase==='RETROSPECTIVE';
  },[director]);
  const {onSpeech:onHouseSpeech,houseSpeaking,houseHolding} = useGamePlayback({id:game.id,slug:game.slug,kind:"influence"},followPosition,players,{director,concluded,revealAtMs:activeCue?influencePresentationPolicy.scrubAtMs?.(activeCue)??0:0});
  const [userMuted, setUserMuted] = useState(true);
  const [muteOverride, setMuteOverride] = useState<{ version: number; muted: boolean } | null>(null);
  const externalMuteVersion = externalMuted?.version ?? 0;
  const masterMuted = muteOverride !== null && muteOverride.version === externalMuteVersion
    ? muteOverride.muted
    : externalMuted?.muted === true
      ? true
      : userMuted;
  const voice = useWatchVoice({allowTextFallback:true,suspended:houseHolding,masterMuted,director,gameId:game.id,audience:"public",thinking:preferences.thinking,live,onPause:() => setPlayRequested(false),
    coordinate:activeCue ? coordinateForCue(activeCue) : null,coordinateForCue,onSpeech:onHouseSpeech});
  const currentStateEntry = ownsCurrentStateEntry;
  const isPlaying = directorSnapshot.isPlaying;
  const speed = directorSnapshot.speed;
  const musicSection = influenceMusic(game.id, revealedWinners[Math.min(directorSnapshot.cursor, presentationCues.length - 1)] ?? activeCue, currentMessage);
  const closingMusic = !live && musicSection?.continueAtEnd === true && activeCue !== null
    && directorSnapshot.cursor === presentationCues.length - 1
    && director.getElapsedBaseMs() >= activeCue.baseDurationMs && playRequested && !masterMuted && !preferences.musicMuted;
  const preparing = live && presentationHydrationStatus !== "ready";
  const ambient = useWatchMusic({
    section:musicSection, playing:(isPlaying || closingMusic) && !openingCue,
    muted:masterMuted || preferences.musicMuted, volume:speechMusicVolume(preferences.musicVolume, voice.speaking && !voice.muted && voice.volume > 0, houseSpeaking), preparing,
    holding:directorSnapshot.waitingAtTail, live, navigationRevision:director.getNavigationRevision(),
  });
  const transportPlaying = isPlaying || closingMusic && (ambient.status === "playing" || ambient.status === "loading");
  const openingAudio = useOpeningAudio({
    tracks:() => influenceOpeningAudio(openingCue, director.getElapsedBaseMs()),
    playing:isPlaying && !preparing, muted:masterMuted || preferences.musicMuted, volume:speechMusicVolume(preferences.musicVolume, voice.speaking && !voice.muted && voice.volume > 0, houseSpeaking), speed,
  }, director);
  const {suspend: suspendMusic} = openingCue ? openingAudio : ambient;
  const {unlock: unlockAmbient, restart: restartAmbient} = ambient;
  const {unlock: unlockOpening, restart: restartOpening} = openingAudio;
  const unlockMusic = useCallback((muted?: boolean) => {
    // Prepare the ambient AudioContext in the same gesture as opening playback.
    unlockAmbient(muted); unlockOpening(muted);
  }, [unlockAmbient, unlockOpening]);

  useEffect(() => {
    if (masterMuted) suspendMusic();
  }, [masterMuted, suspendMusic]);

  const readyNotifiedRef = useRef(false);
  useEffect(() => {
    if (!onReady || readyNotifiedRef.current || presentationCues.length === 0) return;
    if (directorSnapshot.cueKeys.length === 0) return;
    readyNotifiedRef.current = true;
    onReady();
  }, [onReady, presentationCues.length, directorSnapshot.cueKeys.length]);

  const lastJumpIdRef = useRef<number | null>(null);
  useEffect(() => {
    if (!jumpRequest || jumpRequest.id === lastJumpIdRef.current || presentationCues.length === 0) return;
    if (director.getSnapshot().cueKeys.length === 0) return;
    lastJumpIdRef.current = jumpRequest.id;
    let targetIndex = 0;
    if (jumpRequest.cue) {
      const exact = presentationCues.findIndex(cue => cue.key === jumpRequest.cue ||
        cue.source === "classic" && cue.joinsPreviousResult && cue.houseResultCue?.key === jumpRequest.cue);
      if (exact >= 0) targetIndex = exact;
      else if (jumpRequest.sequence !== undefined) targetIndex = findPresentationCueIndexForSequence(presentationCues, jumpRequest.sequence);
    } else if (jumpRequest.sequence !== undefined) {
      targetIndex = findPresentationCueIndexForSequence(presentationCues, jumpRequest.sequence);
    }
    suspendMusic();
    director.seek(Math.max(0, targetIndex), 0);
    director.play();
  }, [jumpRequest, presentationCues, director, suspendMusic]);


  // Set data-phase on root for cinematic CSS cascade
  const scenePhase = scene?.phase;
  useEffect(() => {
    if (scenePhase) {
      setPhaseAttr(scenePhase);
      setEndgameAttr(scenePhase);
    }
    return () => {
      if (typeof document !== "undefined") {
        document.documentElement.removeAttribute("data-phase");
        document.documentElement.removeAttribute("data-endgame");
      }
    };
  }, [scenePhase]);

  useEffect(() => {
    if (presentationCues.length === 0) return;
    if (
      live
      && (
        presentationHydrationStatus !== "ready"
        || (!isFormatGame && reconnectHydrationPendingRef.current)
      )
    ) {
      return;
    }
    if ((shared || startCue) && !initialSequenceSeekAppliedRef.current && director.getSnapshot().cueKeys.length === 0) {
      const index = effectiveStartCue
        ? (sharedCueIndex >= 0 ? sharedCueIndex : (!shared?.cue && startSequence !== undefined ? findPresentationCueIndexForSequence(presentationCues, startSequence) : -1))
        : startSequence === undefined ? 0 : findPresentationCueIndexForSequence(presentationCues, startSequence);
      if (index < 0) return;
      if (shared) director.setSpeed(shared.speed);
      director.setThinkingEnabled(showThinking);
      director.load(presentationCues, index);
      if (shared) {
        director.seekTimeline(index, presentationCues[index]?.key === shared.cue || !shared.cue ? shared.time * 1000 : 0, showThinking);
      } else {
        director.seek(index, 0);
      }
      initialSequenceSeekAppliedRef.current = true;
      if (!followed) director.play();
      return;
    }
    if (startSequence !== undefined && !initialSequenceSeekAppliedRef.current && director.getSnapshot().cueKeys.length === 0) {
      const seekIndex = findPresentationCueIndexForSequence(presentationCues, startSequence);
      director.load(presentationCues, Math.max(0,seekIndex));
      initialSequenceSeekAppliedRef.current = true;
      if (!followed) director.play();
      return;
    }
    if (
      !initialSequenceSeekAppliedRef.current
      && director.getSnapshot().cueKeys.length === 0
      && (initialWatchDecision.kind === "session" || initialWatchDecision.kind === "singleton")
    ) {
      const saved = initialWatchDecision.record;
      const keyIndex = saved.cueKey
        ? presentationCues.findIndex(
            (cue) =>
              cue.key === saved.cueKey
              || (cue.source === "classic" && cue.joinsPreviousResult && cue.houseResultCue?.key === saved.cueKey),
          )
        : -1;
      const seqIndex =
        keyIndex < 0 && saved.canonicalSequence !== null
          ? findPresentationCueIndexForSequence(presentationCues, saved.canonicalSequence)
          : -1;
      const targetIndex = keyIndex >= 0 ? keyIndex : seqIndex;
      if (targetIndex >= 0) {
        director.setThinkingEnabled(showThinking);
        director.load(presentationCues, targetIndex);
        if (keyIndex >= 0 && saved.elapsedMs > 0) {
          director.seekTimeline(targetIndex, saved.elapsedMs, showThinking);
        } else {
          director.seek(targetIndex, 0);
        }
        initialSequenceSeekAppliedRef.current = true;
        if (!followed) director.play();
        return;
      }
      initialSequenceSeekAppliedRef.current = true;
    }
    if (live && director.getSnapshot().cueKeys.length === 0) {
      if (isFormatGame) {
        director.load(presentationCues, latestPhaseIndex);
        if (!followed) director.play();
        return;
      }
      const latest = presentationCues.at(-1);
      if (latest?.source === "classic" && !latest.liveCatchUp) {
        // A newly published first speech needs its full reading time. Historical
        // catch-up uses hydration so old introductions are not replayed.
        director.load(presentationCues, presentationCues.length - 1);
      } else {
        director.reconnect(presentationCues);
      }
      if (!followed) director.play();
      return;
    }
    if (director.getSnapshot().cueKeys.length === 0) {
      director.load(presentationCues);
      director.seek(0, 0);
      if (!followed) director.play();
      return;
    }
    // Late visual/timing metadata must retain the selected source and local time,
    // including on completed replays.
    director.append(presentationCues);
  }, [
    followed,
    isFormatGame,
    latestPhaseIndex,
    director,
    directorSnapshot.cueKeys.length,
    live,
    presentationCues,
    presentationHydrationStatus,
    startSequence,
    startCue,
    effectiveStartCue,
    shared,
    sharedCueIndex,
    showThinking,
    initialWatchDecision,
  ]);

  useEffect(() => {
    if (!live || isFormatGame) return;
    if (presentationHydrationStatus === "reconnecting") {
      reconnectHydrationPendingRef.current = true;
      return;
    }
    if (
      presentationHydrationStatus !== "ready"
      || !reconnectHydrationPendingRef.current
      || presentationCues.length === 0
    ) {
      return;
    }

    const shouldResume =
      directorSnapshot.isPlaying;
    reconnectHydrationPendingRef.current = false;
    director.reconnect(presentationCues);
    if (shouldResume) director.play();
  }, [
    director,
    directorSnapshot.isPlaying,
    live,
    isFormatGame,
    presentationCues,
    presentationHydrationStatus,
  ]);
  const isTwoNamesPresentation = formatCue?.after.activeFormatId === "two_names";
  const isEmpowerPresentation = formatCue?.kind === "empowered_tally" || formatCue?.kind === "empowered_tie";
  const usesFullHeightContent = Boolean(openingCue) || expanded || isEmpowerPresentation || Boolean(formatCue) || visual.beat !== null;
  const isSoloPresentation = visual.beat?.kind === "portrait" || visual.beat?.kind === "diary-highlight" || visual.beat?.kind === "nominee-selection";
  const isHousePresentation = visual.beat?.kind === "house" && (visual.beat.text !== null || Boolean(visual.beat.backgroundUrl));
  useEffect(() => {
    if (!scene || !onPlaybackStateChange) return;
    onPlaybackStateChange({
      round: scene.round,
      phase: scene.phase,
      canonicalSequence: canonicalReplayFrame?.sequence ?? activeCue?.canonicalSequence ?? null,
      formatSnapshot: presentedFormatSnapshot,
      players: replayPlayers,
      visibleMessages: allVisibleMessages,
    });
  }, [activeCue?.canonicalSequence, canonicalReplayFrame, allVisibleMessages, onPlaybackStateChange, presentedFormatSnapshot, replayPlayers, scene]);

  const advanceMessage = useCallback(() => {
    if (!masterMuted && !preferences.musicMuted) unlockMusic();
    director.manualAdvance();
  }, [director, unlockMusic, preferences.musicMuted, masterMuted]);

  const stepBackOneCue = useCallback(() => {
    director.seek(directorSnapshot.cursor - 1);
  }, [director, directorSnapshot.cursor]);

  const pausePresentation = useCallback(() => {
    suspendMusic(); setPlayRequested(false);
    director.pause();
  }, [director, suspendMusic]);
  const closeFormatRules = useCallback(() => setRulesFormatId(null), []);

  const togglePlay = () => {
    if (transportPlaying) pausePresentation();
    else {
      voice.resume();
      if (!masterMuted && !preferences.musicMuted) unlockMusic();
      setPlayRequested(true); director.play();
    }
  };

  const goToNextScene = useCallback(() => {
    const nextIndex = findCueForAdjacentScene(
      presentationCues,
      directorSnapshot.cursor,
      1,
    );
    if (nextIndex !== null) director.seek(nextIndex);
  }, [director, directorSnapshot.cursor, presentationCues]);

  const goToEnd = useCallback(() => {
    if (presentationCues.length > 0) {
      pausePresentation();
      director.setFollowTail(live);
      director.seek(live && isFormatGame ? latestPhaseIndex : presentationCues.length - 1);
      if (live) {setPlayRequested(true); director.play();}
    }
  }, [director, pausePresentation, presentationCues.length, live, isFormatGame, latestPhaseIndex]);

  const goToBeginning = useCallback(() => {
    restartAmbient(); restartOpening();
    setPlayRequested(false); director.pause(); director.seek(0, 0);
  }, [director, restartAmbient, restartOpening]);

  const goToPrevScene = useCallback(() => {
    const previousIndex = findCueForAdjacentScene(presentationCues, directorSnapshot.cursor, -1);
    if (previousIndex !== null) director.seek(previousIndex);
  }, [director, directorSnapshot.cursor, presentationCues]);

  const showControls = useCallback((fromMouseMove = false) => {
    if (fromMouseMove && !controlsVisibleRef.current) {
      controlsRevealedByMoveAtRef.current = performance.now();
    } else if (!fromMouseMove) {
      controlsRevealedByMoveAtRef.current = null;
    }
    controlsVisibleRef.current = true;
    setControlsVisible(true);
  }, []);

  const hideControls = useCallback(() => {
    controlsVisibleRef.current = false;
    controlsRevealedByMoveAtRef.current = null;
    setControlsVisible(false);
  }, []);

  // Reset auto-hide timer helper
  const resetControlsTimer = useCallback(() => {
    if (embedded && !expanded) {
      showControls();
      return;
    }
    if (controlsTimer.current) clearTimeout(controlsTimer.current);
    controlsTimer.current = setTimeout(() => {
      if (!controlsHovered.current && !controlsRef.current?.querySelector(":focus-visible")) hideControls();
    }, 3000);
  }, [embedded, expanded, hideControls, showControls]);

  useEffect(() => {
    const frame = requestAnimationFrame(() => {
      showControls();
      if (isPlaying || expanded) resetControlsTimer();
    });
    return () => { cancelAnimationFrame(frame); if (controlsTimer.current) clearTimeout(controlsTimer.current); };
  }, [expanded, isPlaying, resetControlsTimer, showControls]);

  // Click/tap handler — if controls are hidden (or were just revealed by pointer movement
  // on the same gesture), show them first without advancing the replay.
  // If controls are already visible, advance the message.
  const handleClick = useCallback((e: React.MouseEvent) => {
    if (shouldSuppressDramaticAdvance(e.target)) return;
    if (isPlaying || expanded) {
      if (!controlsVisibleRef.current) {
        showControls();
        resetControlsTimer();
        return;
      }
      if (controlsRevealedByMoveAtRef.current !== null) {
        const elapsed = performance.now() - controlsRevealedByMoveAtRef.current;
        controlsRevealedByMoveAtRef.current = null;
        if (elapsed < 350) {
          resetControlsTimer();
          return;
        }
      }
    }
    advanceMessage();
  }, [advanceMessage, expanded, isPlaying, resetControlsTimer, showControls]);

  // Auto-hide controls (mouse for desktop)
  const handleMouseMove = useCallback(() => {
    if (embedded && !expanded) return;
    showControls(true);
    resetControlsTimer();
  }, [embedded, expanded, resetControlsTimer, showControls]);

  // Auto-hide controls (touch for mobile)
  const handleTouchStart = useCallback(() => {
    if (embedded && !expanded) return;
    if (controlsVisibleRef.current) {
      resetControlsTimer();
    }
  }, [embedded, expanded, resetControlsTimer]);

  useWatchKeyboard({
    toggle: togglePlay,
    advance: advanceMessage, back: stepBackOneCue,
    previousChapter: goToPrevScene,
    nextChapter: goToNextScene,
    speed: value => {showControls(); resetControlsTimer(); director.setSpeed(value);},
    interact: () => { showControls(); resetControlsTimer(); },
  });

  const formatCompilationNotice =
    isFormatGame && formatCompilation.status === "incomplete" ? (
      <div
        data-format-presentation="incomplete"
        role="status"
        className="rounded-lg border border-amber-200/15 bg-amber-200/[0.04] px-3 py-2 text-xs text-amber-100/75"
      >
        <span className="font-semibold text-amber-100">
          Presentation incomplete.
        </span>{" "}
        {formatCompilation.diagnostic?.message
          ?? "The last trustworthy format state remains visible."}
      </div>
    ) : null;

  if (!scene || presentationCues.length === 0) {
    return (
      <div
        ref={animationScope}
        data-presentation-animation-boundary="true"
        data-reduced-motion={reducedMotion ? "reduce" : "no-preference"}
        className={`${embedded ? (readOnlyEmbed ? "relative h-full min-h-0 flex-1" : "relative h-full min-h-[24rem]") : "fixed inset-0"} bg-black flex flex-col items-center justify-center gap-4`}
      >
        {formatCompilationNotice}
        {live ? (
          <>
            <div className="flex items-center gap-1.5">
              <span className="w-2.5 h-2.5 rounded-full bg-green-400 animate-pulse" />
              <span className="text-xs font-medium text-green-400">Live</span>
            </div>
            <p className="text-white/30 text-sm">Waiting for the game to begin…</p>
          </>
        ) : (
          <p className="text-white/20 text-sm">No replay data available.</p>
        )}
      </div>
    );
  }

  const isRoomPresentation = isHousePresentation || ownsStageBackdrop || visual.beat?.kind === "alliance-introduction" || visual.beat?.kind === "house-result" || visual.beat?.kind === "scene" || visual.beat?.kind === "portrait-room" || visual.beat?.kind === "safety-bounce" || visual.beat?.kind === "winner" || visual.beat?.kind === "two-names-stage" || visual.beat?.kind === "two-names-decision";

  return (
    <div
      ref={animationScope}
      data-presentation-animation-boundary="true"
      data-reduced-motion={reducedMotion ? "reduce" : "no-preference"}
      className={`flex flex-col cursor-pointer select-none text-white [color-scheme:dark] ${
        embedded
          ? "relative h-full min-h-0 overflow-hidden"
          : "fixed inset-0 z-30 influence-shell"
      }`}
      data-player-fullscreen={nativeFullscreen || undefined}
      data-player-theater={theater || undefined}
      style={expanded ? { position: "fixed", inset: 0, width: "100vw", height: "100dvh", maxWidth: "none", maxHeight: "none", margin: 0, padding: 0, border: 0, zIndex: 1000, background: "black" } : undefined}
      onClick={handleClick}
      onMouseMove={handleMouseMove}
      onTouchStart={handleTouchStart}
    >
      {!embedded && !expanded && (
        <>
          <div className="influence-phase-atmosphere" />
          <div className="influence-phase-vignette" />
          {ENDGAME_PHASES.has(scene.phase) && <div className="influence-endgame-atmosphere" />}
        </>
      )}

      {/* Exit button — top-left, auto-hides with controls */}
      {!embedded && !expanded && (
        <button
          type="button"
          data-replay-controls
          onClick={(e) => {
            e.stopPropagation();
            window.history.back();
          }}
          className={`fixed top-[max(1rem,env(safe-area-inset-top))] left-4 z-[70] w-9 h-9 flex items-center justify-center rounded-full border border-white/10 bg-black/50 text-white/50 hover:text-white hover:border-white/25 transition-all duration-500 ${
            controlsVisible || !isPlaying ? "opacity-100" : "opacity-0 pointer-events-none"
          }`}
          title="Exit"
        >
          <svg width="14" height="14" viewBox="0 0 14 14" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round">
            <path d="M1 1l12 12M13 1L1 13" />
          </svg>
        </button>
      )}

      {/* Top bar — phase context */}
      {!openingCue && !embedded && !expanded && (
        <div className={`flex-shrink-0 px-4 md:px-6 pt-4 md:pt-5 pb-2 md:pb-3 flex items-center justify-between z-[60] pointer-events-none transition-opacity duration-500 ${
          controlsVisible || !isPlaying ? "opacity-100" : "opacity-0"
        }`}>
          <div className="flex items-center gap-2 md:gap-3 pl-10 min-w-0">
            <span className={`w-2 h-2 rounded-full flex-shrink-0 ${ROOM_TYPE_COLORS[scene.roomType]}`} />
            <span className={`text-xs font-semibold uppercase tracking-[0.25em] ${phaseColor(scene.phase)} truncate`}>
              {PHASE_TRANSITION_LABELS[scene.phase] ?? scene.phase}
            </span>
            {scene.round > 0 && (
              <span className="text-xs text-white/25 uppercase tracking-wider hidden md:inline">
                Round {scene.round}
              </span>
            )}
          </div>
          <div className="flex items-center gap-2 md:gap-3 flex-shrink-0">
            {/* Compact mobile HUD: round + player counts */}
            <span className="text-[10px] text-white/30 md:hidden">
              R{scene.round} · {aliveCount} alive
            </span>
            <ConnectionBadge status={connStatus ?? "replay"} />
          </div>
        </div>
      )}

      {/* Game state HUD — top-right corner, auto-hides with controls, hidden on mobile */}
      {!openingCue && !embedded && !expanded && (
        <div
          data-replay-controls
        ref={controlsRef}
        onFocusCapture={() => showControls()}
        onBlurCapture={event => {if (!event.currentTarget.contains(event.relatedTarget)) {controlsHovered.current = false;resetControlsTimer();}}}
        onPointerEnter={(event) => { if (event.pointerType === "mouse") controlsHovered.current = true; }}
        onPointerLeave={() => { controlsHovered.current = false; resetControlsTimer(); }}
          className={`fixed top-14 right-4 z-[60] transition-opacity duration-500 hidden md:block ${
            controlsVisible || !isPlaying ? "opacity-100" : "opacity-0 pointer-events-none"
          }`}
        >
          <GameStateHUD
            players={replayPlayers}
            currentRound={scene.round}
            maxRounds={game.maxRounds}
            phase={scene.phase}
            empoweredPlayerId={null}
          />
        </div>
      )}

      {/* Scene progress bar */}
      <div className={`shrink-0 px-6 z-[60] ${expanded ? "hidden" : ""}`}>
        <div className="flex h-0.5 rounded-full overflow-hidden bg-white/5 gap-px">
          {presentationCues.map((cue, i) => (
            <div
              key={cue.key}
              className={`flex-1 min-w-[2px] ${
                cue.source === "classic"
                  ? ROOM_TYPE_COLORS[scenes[cue.sceneIndex]?.roomType ?? "lobby"]
                  : ROOM_TYPE_COLORS.tribunal
              } ${
                i <= directorSnapshot.cursor ? "opacity-80" : "opacity-10"
              }`}
            />
          ))}
        </div>
      </div>

      {/* Center — bounded presentation; transport stays outside the picture. */}
      <div
        data-influence-stage
        className={`relative isolate flex-1 min-h-0 flex flex-col ${
          usesFullHeightContent
            ? "items-stretch overflow-hidden"
            : "items-stretch"
        } justify-center ${openingCue ? "" : expanded ? isRoomPresentation || isSoloPresentation ? "pt-[env(safe-area-inset-top)] pl-[env(safe-area-inset-left)] pr-[env(safe-area-inset-right)]" : "pb-[140px] pt-[env(safe-area-inset-top)]" : isSoloPresentation || isRoomPresentation ? "" : isTwoNamesPresentation ? "p-3" : "px-4 md:px-8 py-4 md:py-8"}`}
      >
        {activeFormatIdForSocialScene && <ActiveFormatOverlay formatId={activeFormatIdForSocialScene} onOpen={() => {pausePresentation(); setRulesFormatId(activeFormatIdForSocialScene);}} />}
        {!openingCue && !isHousePresentation && !ownsStageBackdrop && <div className="pointer-events-none absolute inset-0 -z-10"><RoomBackdrop source={resultRoom(activeCue?.phase ?? scene.phase)} resilient /></div>}
        {openingCue ? <>
          <WatchClock director={director}>{elapsed => <InfluenceOpeningFrame cue={openingCue} elapsedMs={elapsed} navigationRevision={director.getNavigationRevision()} reduced={reducedMotion} playing={isPlaying} speed={speed}
            {...influenceCastArt(openingPlayer, visualData)} />}</WatchClock>
          <button type="button" data-replay-controls className="absolute right-4 top-4 z-20 rounded-full border border-white/20 bg-black/60 px-4 py-2 text-xs text-white/80 hover:bg-black/90 focus-visible:outline focus-visible:outline-2 focus-visible:outline-amber-200"
            onClick={event => {
              event.stopPropagation();
              const firstGameCue = presentationCues.findIndex(cue => cue.source !== "opening");
              suspendMusic();
              // Normal navigation lands paused ballots on their readable frame.
              if (firstGameCue >= 0) director.seek(firstGameCue);
            }}>Skip intro</button>
        </> : <WatchThinking director={director} cueKey={activeCue?.key ?? null} enabled={showThinking} speaker={thinkingSpeaker} load={loadThinking}>
        <div className={`mx-auto w-full min-h-0 ${!usesFullHeightContent ? "my-auto" : ""} ${usesFullHeightContent ? "flex flex-1 flex-col" : ""} ${expanded || isSoloPresentation || isRoomPresentation ? "" : "max-w-3xl"}`}>
          {formatCompilationNotice ? (
            <div className="mb-3 shrink-0">{formatCompilationNotice}</div>
          ) : null}
          {visual?.beat ? <VisualPresentation previousSpeakerId={previousSpeakerId} previousBeat={previousBeat} previousRooms={previousVisual?.rooms ?? []} previousVoteLedger={previousVoteLedger} hideHouseNarration={voice.houseNarrationAvailable} fullscreen={expanded} controlsInset={expanded ? expandedControlsInset : 0} director={director} currentStateEntry={currentStateEntry} beat={visual.beat} rooms={visual.rooms} reducedMotion={reducedMotion}
            voteLedger={voteLedgers[directorSnapshot.cursor] ?? null} roster={formatRoster.map(player => ({ ...player, avatarUrl: visualData?.portraits[player.id] ?? player.avatarUrl }))} /> : <>
          {formatCue && (
            <div className={`min-h-0 flex-1 ${formatCue.kind === "two_names_plea" ? "h-full" : ""}`}>
              <FitPresentation enabled={expanded || isEmpowerPresentation}><WatchClock director={director}>{elapsed => <FormatPresentation
                cue={formatCue}
                elapsedMs={elapsed}
                roster={formatRoster.map(player => ({...player, avatarUrl: visualData?.portraits[player.id] ?? player.avatarUrl, fullBodyReferenceUrl: visualData?.fullBodies?.[player.id]}))}
                currentStateEntry={Boolean(
                  live
                  && directorSnapshot.hydrationWatermark !== null
                  && formatCue.canonicalSequence
                    <= directorSnapshot.hydrationWatermark,
                )}
              />}</WatchClock></FitPresentation>
            </div>
          )}

          </>}

        </div>
        </WatchThinking>}
        {voice.houseNarrationAvailable && !(visual?.beat?.kind === "alliance-introduction" || (visual?.beat?.kind === "diary-highlight" && visual.beat.role === "question") || visual?.beat?.kind === "house-result" || visual?.beat?.kind === "house" && visual.beat.text !== null) && <WatchPageContext.Provider value={director}><WatchClock director={director}>{() => <HouseNarration readable text={currentMessage?.text ?? ""} window={voice.getHouseNarration()} bottom={expanded ? expandedControlsInset : 16} />}</WatchClock></WatchPageContext.Provider>}
        {live && isPlaying && directorSnapshot.waitingAtTail && activeCue && <WatchBuffering />}
      </div>

      {/* Bottom scrub controls — pinned under the scrollable content region */}
      <div
        data-replay-controls
        ref={controlsRef}
        onFocusCapture={() => showControls()}
        onBlurCapture={event => {if (!event.currentTarget.contains(event.relatedTarget)) {controlsHovered.current = false;resetControlsTimer();}}}
        onPointerEnter={(event) => { if (event.pointerType === "mouse") controlsHovered.current = true; }}
        onPointerLeave={() => { controlsHovered.current = false; resetControlsTimer(); }}
        className={`${expanded ? "absolute inset-x-0 bottom-0 bg-gradient-to-t from-black via-black/85 to-transparent" : chromeTheme === "light" ? "shrink-0 border-t border-black/10 bg-[#f7f6f3] text-zinc-900 [color-scheme:light]" : "shrink-0 border-t border-white/5 bg-black/70"} ${readOnlyEmbed ? "px-2 sm:px-3 py-1.5" : "px-3 md:px-6 pl-[max(0.75rem,env(safe-area-inset-left))] pr-[max(0.75rem,env(safe-area-inset-right))] pb-[max(0.75rem,env(safe-area-inset-bottom))] pt-2 md:py-2"} transition-opacity duration-500 z-[60] backdrop-blur-sm ${
          controlsVisible || !isPlaying && !expanded ? "opacity-100" : "opacity-0 pointer-events-none"
        }`}
      >
        {shared?.cue && presentationCues.length > 0 && sharedCueIndex < 0 && <p role="alert">This replay moment is no longer available.</p>}
        {voice.error && <div role="alert">{voice.error}<button type="button" className="ml-3 underline" onClick={() => {voice.resume();setPlayRequested(true);director.play();}}>Retry voice</button><button type="button" className="ml-3 underline" onClick={() => {voice.continueWithText();setPlayRequested(true);director.play();}}>Continue with text</button></div>}

        <WatchTransport getShareHref={readOnlyEmbed ? undefined : () => {
          const cue = director.getActiveCue();
          const href = cue?.canonicalSequence != null ? gameReplaySequenceHref(game.slug, cue.canonicalSequence) : gameReplayHref(game.slug);
          return cue ? replayShareHref(href, cue.key, director.getTimelineElapsedBaseMs(), director.getSnapshot().speed, preferences) : href;
        }} theme={expanded ? "dark" : chromeTheme} hideTheater={readOnlyEmbed} touchTargets={readOnlyEmbed} fullscreen={nativeFullscreen} theater={theater} theaterButton={theaterButton} toggleTheater={toggleTheater} fullscreenButton={fullscreenButton} toggleFullscreen={toggleFullscreen} fullscreenError={fullscreenError}
          isPlaying={transportPlaying} togglePlay={togglePlay} speed={speed} onSpeed={value => director.setSpeed(value)}
          audio={{muted:masterMuted,onMute:() => {const nextMuted = !masterMuted; setUserMuted(nextMuted); setMuteOverride({version:externalMuteVersion, muted:nextMuted}); if (isPlaying && !nextMuted) voice.resume(); unlockMusic(nextMuted || preferences.musicMuted);}}}
          voice={voice.available ? {muted:voice.muted,volume:voice.volume,onMute:() => voice.setMuted(!voice.muted),onVolume:voice.setVolume} : undefined}
          music={{muted:preferences.musicMuted,volume:preferences.musicVolume,status:openingCue ? openingAudio.status : ambient.status,
            onMute:() => {if (isPlaying) voice.resume();preferences.setMusicMuted(!preferences.musicMuted);unlockMusic(masterMuted || !preferences.musicMuted);},
            onVolume:preferences.setMusicVolume,retry:() => unlockMusic(masterMuted || preferences.musicMuted)}}
          onScrubStart={() => {ambient.beginScrub(); openingAudio.beginScrub();}}
          onScrubEnd={() => {ambient.endScrub(); openingAudio.endScrub();}}
          goToBeginning={goToBeginning} goToPrevScene={goToPrevScene} onSeek={frame => {const target = timeline.target(frame); if (target) {suspendMusic(); director.seekTimeline(target.index, target.elapsedMs);}}} timeline={timeline} goToNextScene={goToNextScene} goToEnd={goToEnd}
          live={live} cursor={directorSnapshot.cursor} count={presentationCues.length}
          thinking={{enabled:showThinking,onChange:setShowThinking}}
          onMomentReaction={reactionsEnabled ? handleMomentReaction : undefined} />
      </div>
      {rulesFormatId && <FormatRulesDialog formatId={rulesFormatId} onClose={closeFormatRules} />}
    </div>
  );
}
