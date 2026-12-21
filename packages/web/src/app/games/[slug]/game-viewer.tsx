"use client";

import { useEffect, useRef, useState, useCallback } from "react";
import { useRouter } from "next/navigation";
import Link from "next/link";
import {
  getGame,
  getGamePresentation,
  getGameReplayWatchFrames,
  getGameTranscript,
  type GameDetail,
  type GameStatus,
  type GameWatchReplayFrame,
  type TranscriptEntry,
  type WsViewerEvent,
  type PhaseKey,
} from "@/lib/api";
import { WatchWaiting } from "@/components/watch/watch-waiting";
import { useAuth } from "@/hooks/use-auth";
import { audioCue } from "@/lib/audio-cues";
import { completedGameModeHref } from "@/lib/game-links";
import { GamePreShow, gamePreShowJoinState } from "./components/game-pre-show";
import { GameSiteEntry } from "@/components/games/game-site-entry";

import type {
  SpectacleMessagePhase,
  GameViewerProps,
} from "./components/types";
import {
  setPhaseAttr,
  setEndgameAttr,
  TYPING_HOLD_MS,
  POST_REVEAL_BASE_MS,
  POST_REVEAL_PER_CHAR_MS,
} from "./components/constants";
import { wsEntryToTranscriptEntry } from "./components/transcript-entry-adapter";
import { useGameWebSocket } from "./components/use-game-websocket";
import {
  advancePresentationHydrationFailure,
  applyWatchStateToGameDetail,
  getGamePresentationRouteDecision,
  getMatchWatchRouteDecision,
  mergeGameWatchReplayFrames,
  shouldApplyWatchStateUpdate,
  withPresentationHydrationDeadline,
  type PresentationHydrationState,
} from "./components/match-watch-model";
import { ReplayControls } from "./components/replay-controls";
import { MessageBubble } from "./components/message-bubble";
import {
  ConnectionBadge,
  PhaseHeader,
  GameStateHUD,
  PlayerRoster,
} from "./components/game-info";
import { GroupChatFeed, JuryDMView } from "./components/chat-feeds";
import { WhisperPhaseView } from "./components/whisper-phase";
import {
  DiaryRoomPanel,
  DiaryRoomGridView,
  groupMessages,
} from "./components/diary-room";
import { RevealModeView } from "./components/reveal-choreography";
import { SpectacleMessageSpotlight } from "./components/spectacle-viewer";
import { MatchWatchShell } from "./components/match-watch-shell";
import { CompletedGameEntry } from "./components/completed-game-entry";
import { CompletedResultsReview } from "./components/completed-results-review";
import { FormatTerminalSnapshot } from "./components/format-terminal-snapshot";
import {
  formatPresentationDecisionsFromFrames,
  formatPresentationEligibilityFromFrames,
} from "./components/format-presentation-model";

export function GameViewer({
  contained = false,
  gameId,
  completedMode = null,
  initialGame,
  initialMessages,
  initialReplayFrames,
  initialPostgameMedia,
  startSequence,
}: GameViewerProps) {
  const bufferedInitial = initialGame && getGamePresentationRouteDecision(initialGame).route === "format";
  const { authenticated, account } = useAuth();
  const router = useRouter();
  const [game, setGame] = useState<GameDetail | null>(initialGame ?? null);
  const [messages, setMessages] = useState<TranscriptEntry[]>(
    bufferedInitial ? [] : initialMessages ?? [],
  );
  const [replayFrames, setReplayFrames] = useState<GameWatchReplayFrame[]>(
    bufferedInitial ? [] : initialReplayFrames ?? [],
  );
  const replayFramesRef = useRef<GameWatchReplayFrame[]>(
    bufferedInitial ? [] : initialReplayFrames ?? [],
  );
  const initialPresentationSequence = (bufferedInitial ? [] : initialReplayFrames ?? []).reduce(
    (sequence, frame) => Math.max(sequence, frame.sequence),
    0,
  );
  const presentationRequestVersionRef = useRef(0);
  const presentationSequenceRef = useRef(0);
  const presentationSnapshotGameIdRef = useRef<string | null>(null);
  const presentationLiveGameIdRef = useRef<string | null>(null);
  const presentationHydrationRequestRef = useRef<{
    afterSequence: number;
    controller: AbortController;
    promise: Promise<boolean>;
  } | null>(null);
  const [presentationHydration, setPresentationHydration] =
    useState<PresentationHydrationState>({
      status: initialPresentationSequence > 0 ? "ready" : "idle",
      retryCount: 0,
    });
  const [loadError, setLoadError] = useState<string | null>(null);
  const [replayLoading, setReplayLoading] = useState(false);
  const [replayIndex, setReplayIndex] = useState<number>(0);
  // Negative IDs for live WS messages (avoids collision with positive DB ids)
  const msgIdRef = useRef(-1);
  const watchCursorRef = useRef<number>(
    initialGame?.watchState?.eventCursor.sequence ?? 0,
  );
  const gameStatusRef = useRef<GameStatus>(initialGame?.status ?? "waiting");
  const watchFinalStatusRef = useRef<"not_final" | "final" | undefined>(
    initialGame?.watchState?.final.status,
  );
  const gameRef = useRef<GameDetail | null>(initialGame ?? null);
  // Track players whose next public message is their elimination last words.
  // Map: playerId → true (present = awaiting last words)
  const awaitingLastWordsRef = useRef<Set<string>>(new Set());
  // Set of message IDs that should render as last-words choreography
  const [, setLastWordsIds] = useState<ReadonlySet<number>>(
    new Set(),
  );
  // Reveal choreography queue (REVEAL + COUNCIL phases, live mode only)
  const [revealQueue, setRevealQueue] = useState<TranscriptEntry[]>([]);
  const [revealShown, setRevealShown] = useState<TranscriptEntry[]>([]);
  // Track phase in a ref so handleWsEvent (useCallback) can access it without stale closure
  const currentPhaseRef = useRef<PhaseKey>(
    (initialGame?.watchState?.currentPhase ?? initialGame?.currentPhase ?? "INIT") as PhaseKey,
  );
  // Diary Room tab state (desktop toggle)
  const [activeTab, setActiveTab] = useState<"stage" | "diary">("stage");
  const [newDiaryCount, setNewDiaryCount] = useState(0);
  const activeTabRef = useRef<"stage" | "diary">("stage");
  // Mobile 4-tab state
  type MobileTab = "chat" | "players" | "diary" | "votes";
  const [mobileTab, setMobileTab] = useState<MobileTab>("chat");
  const [newChatCount, setNewChatCount] = useState(0);
  const [newEliminationsCount, setNewEliminationsCount] = useState(0);
  const mobileTabRef = useRef<MobileTab>("chat");
  useEffect(() => {
    activeTabRef.current = activeTab;
  }, [activeTab]);
  useEffect(() => {
    mobileTabRef.current = mobileTab;
  }, [mobileTab]);
  // Player card badges
  // empoweredPlayerId is set by the reveal choreography (INF-76) — null until then
  const [empoweredPlayerId] = useState<string | null>(null);
  const [eliminatedRounds, setEliminatedRounds] = useState<
    ReadonlyMap<string, number>
  >(new Map());
  const eliminatedRoundsRef = useRef<Map<string, number>>(new Map());
  const [recentlyUnshielded, setRecentlyUnshielded] = useState<
    ReadonlySet<string>
  >(new Set());
  // Track previous shield states to detect expiry
  const prevShieldedRef = useRef<Map<string, boolean>>(new Map());
  // Spectacle mode — queue-based single-message display for live non-whisper, non-reveal phases
  const [spectacleQueue, setSpectacleQueue] = useState<TranscriptEntry[]>([]);
  const [spectacleCurrent, setSpectacleCurrent] =
    useState<TranscriptEntry | null>(null);
  const [spectaclePhase, setSpectaclePhase] =
    useState<SpectacleMessagePhase>("done");

  useEffect(() => {
    gameRef.current = game;
  }, [game]);

  const retainReplayFrames = useCallback(
    (incoming: readonly GameWatchReplayFrame[], expectedGameId?: string) => {
      const canonicalGameId = expectedGameId
        ?? incoming[0]?.gameId
        ?? gameRef.current?.id
        ?? gameId;
      const frames = mergeGameWatchReplayFrames(replayFramesRef.current, incoming, canonicalGameId);
      replayFramesRef.current = frames;
      setReplayFrames(frames);
    },
    [gameId],
  );

  const hydratePresentationFrames = useCallback(
    ({
      afterSequence,
      preserveScreen,
    }: {
      afterSequence: number;
      preserveScreen: boolean;
    }): Promise<boolean> => {
      presentationRequestVersionRef.current += 1;
      const activeRequest = presentationHydrationRequestRef.current;
      if (activeRequest && !activeRequest.controller.signal.aborted) return activeRequest.promise;

      const controller = new AbortController();
      let hydrationState: PresentationHydrationState = {
        status: preserveScreen ? "reconnecting" : "loading",
        retryCount: 0,
      };
      if (!preserveScreen) setPresentationHydration(hydrationState);

      const promise = (async (): Promise<boolean> => {
        let cursor = afterSequence;
        while (!controller.signal.aborted) {
          const requestVersion = presentationRequestVersionRef.current;
          try {
            if (gameRef.current && getGamePresentationRouteDecision(gameRef.current).route !== "format") {
              const frames = await withPresentationHydrationDeadline(controller.signal, signal => getGameReplayWatchFrames(gameId, {afterSequence:replayFramesRef.current.at(-1)?.sequence ?? cursor, presentationOnly:true, signal}));
              if (controller.signal.aborted) return false;
              retainReplayFrames(frames, gameRef.current.id);
              cursor = frames.at(-1)?.sequence ?? cursor;
              if (requestVersion !== presentationRequestVersionRef.current) continue;
              setPresentationHydration({status:"ready",retryCount:hydrationState.retryCount});
              return true;
            }
            const incoming = await withPresentationHydrationDeadline(
              controller.signal,
              (signal) => getGamePresentation(gameId, cursor, signal),
            );
            if (controller.signal.aborted) return false;
            // Both lanes come from one repeatable-read, closed-phase prefix.
            // React batches these updates; no render sees a farewell without its votes.
            const entries = incoming.messages.map(row => wsEntryToTranscriptEntry(row.entry, incoming.gameId, row.id));
            const replaceMessages = cursor === 0;
            setMessages(current => replaceMessages ? entries : [...current, ...entries.filter(entry => !current.some(existing => existing.id === entry.id))]);
            presentationSequenceRef.current = incoming.throughSequence;
            presentationSnapshotGameIdRef.current = incoming.gameId;
            if (incoming.status === "in_progress" || incoming.status === "suspended") presentationLiveGameIdRef.current = incoming.gameId;
            setGame(current => current ? { ...applyWatchStateToGameDetail(current, incoming.watchState), status: incoming.status === "completed" && !incoming.finished ? "in_progress" : incoming.status } : current);
            retainReplayFrames(
              incoming.frames,
              incoming.gameId,
            );
            cursor = incoming.throughSequence;
            if (requestVersion !== presentationRequestVersionRef.current) continue;
            setPresentationHydration({
              status: "ready",
              retryCount: hydrationState.retryCount,
            });
            return true;
          } catch {
            if (controller.signal.aborted) return false;
            const failure = advancePresentationHydrationFailure(hydrationState);
            hydrationState = failure.state;
            setPresentationHydration(hydrationState);
            if (!failure.shouldRetry) return false;
          }
        }
        return false;
      })();

      presentationHydrationRequestRef.current = {
        afterSequence,
        controller,
        promise,
      };
      void promise.finally(() => {
        if (presentationHydrationRequestRef.current?.promise === promise) {
          presentationHydrationRequestRef.current = null;
        }
      });
      return promise;
    },
    [gameId, retainReplayFrames],
  );

  useEffect(() => {
    presentationSequenceRef.current = 0;
    presentationSnapshotGameIdRef.current = null;
    presentationLiveGameIdRef.current = null;
    return () => {
      const request = presentationHydrationRequestRef.current;
      presentationHydrationRequestRef.current = null;
      request?.controller.abort();
    };
  }, [gameId]);

  // Set data-phase on root for cinematic CSS cascade (live mode)
  useEffect(() => {
    if (game?.currentPhase) {
      setPhaseAttr(game.currentPhase);
      setEndgameAttr(game.currentPhase);
    }
    return () => {
      if (typeof document !== "undefined") {
        document.documentElement.removeAttribute("data-phase");
        document.documentElement.removeAttribute("data-endgame");
      }
    };
  }, [game?.currentPhase]);

  // Fetch game data client-side if not provided via props. Completed replay and
  // results live on route-owned pages, so keep props synced and explicitly load
  // replay transcript when entering replay mode.
  useEffect(() => {
    let cancelled = false;

    async function loadReplayData(id: string, replayGame: GameDetail) {
      setReplayLoading(true);
      const isFormat =
        getGamePresentationRouteDecision(replayGame).route === "format";
      if (isFormat) {
        presentationSequenceRef.current = 0;
        await hydratePresentationFrames({
            afterSequence: 0,
            preserveScreen: replayFramesRef.current.length > 0,
          });
        if (!cancelled) {
          setReplayIndex(0);
          setLoadError(null);
          setReplayLoading(false);
        }
        return;
      }

      try {
        const [transcript, frames] = await Promise.all([
          getGameTranscript(id),
          getGameReplayWatchFrames(id),
        ]);
        if (cancelled) return;
        setMessages(transcript);
        retainReplayFrames(frames, replayGame.id);
        setReplayIndex(0);
        setLoadError(null);
      } catch (err) {
        if (!cancelled) {
          setLoadError(
            err instanceof Error ? err.message : "Failed to load replay.",
          );
        }
      } finally {
        if (!cancelled) setReplayLoading(false);
      }
    }

    if (initialGame) {
      // Already have game data; completed replays start unspoiled from the first message.
      setGame(initialGame);
      gameRef.current = initialGame;
      setLoadError(null);
      watchCursorRef.current = initialGame.watchState?.eventCursor.sequence ?? 0;
      gameStatusRef.current = initialGame.status;
      watchFinalStatusRef.current = initialGame.watchState?.final.status;
      currentPhaseRef.current = (initialGame.watchState?.currentPhase ??
        initialGame.currentPhase) as PhaseKey;
      if (initialMessages && !bufferedInitial) {
        setMessages(initialMessages);
        if (!bufferedInitial) retainReplayFrames(initialReplayFrames ?? [], initialGame.id);
        setReplayIndex(0);
        setReplayLoading(false);
      } else if (
        (initialGame.status === "completed" || initialGame.status === "cancelled") &&
        completedMode === "replay"
      ) {
        void loadReplayData(gameId, initialGame);
      } else {
        if (!bufferedInitial) retainReplayFrames(initialReplayFrames ?? [], initialGame.id);
        setReplayLoading(false);
      }
      const initialRoute = getGamePresentationRouteDecision(initialGame);
      const replayLoadRequested =
        (!initialMessages || bufferedInitial)
        && (initialGame.status === "completed" || initialGame.status === "cancelled")
        && completedMode === "replay";
      const needsCurrentFormatPrefix =
        initialRoute.route === "format"
        && (
          initialGame.status === "in_progress"
          || initialGame.status === "suspended"
          || initialGame.status === "cancelled"
          || (
            initialGame.status === "completed"
            && completedMode === "replay"
          )
        );
      if (
        needsCurrentFormatPrefix
        && !replayLoadRequested
        && (bufferedInitial || (initialReplayFrames?.length ?? 0) === 0)
      ) {
        void hydratePresentationFrames({
          afterSequence: 0,
          preserveScreen: false,
        });
      }
      return () => {
        cancelled = true;
      };
    }

    if (!gameId) {
      return () => {
        cancelled = true;
      };
    }

    async function load() {
      try {
        const gameData = await getGame(gameId);
        if (cancelled) return;
        setGame(gameData);
        gameRef.current = gameData;
        watchCursorRef.current = gameData.watchState?.eventCursor.sequence ?? 0;
        gameStatusRef.current = gameData.status;
        watchFinalStatusRef.current = gameData.watchState?.final.status;
        currentPhaseRef.current = (gameData.watchState?.currentPhase ??
          gameData.currentPhase) as PhaseKey;
        if (
          (gameData.status === "completed" || gameData.status === "cancelled") &&
          completedMode === "replay"
        ) {
          await loadReplayData(gameId, gameData);
        } else if (
          getGamePresentationRouteDecision(gameData).route === "format"
          && (
            gameData.status === "in_progress"
            || gameData.status === "suspended"
            || gameData.status === "cancelled"
          )
        ) {
          await hydratePresentationFrames({
            afterSequence: 0,
            preserveScreen: false,
          });
        }
      } catch (err) {
        if (!cancelled) {
          setLoadError(
            err instanceof Error ? err.message : "Failed to load game.",
          );
        }
      }
    }

    void load();
    return () => {
      cancelled = true;
    };
  }, [
    gameId,
    completedMode,
    hydratePresentationFrames,
    initialGame,
    bufferedInitial,
    initialMessages,
    initialReplayFrames,
    retainReplayFrames,
  ]);

  const feedRef = useRef<HTMLDivElement>(null);

  const isReplay =
    !!game && (game.status === "completed" || game.status === "cancelled");

  // Auto-scroll: live view on new messages, replay on index change
  useEffect(() => {
    if (!isReplay && feedRef.current) {
      feedRef.current.scrollTop = feedRef.current.scrollHeight;
    }
  }, [messages, isReplay]);

  useEffect(() => {
    if (isReplay && feedRef.current) {
      feedRef.current.scrollTop = feedRef.current.scrollHeight;
    }
  }, [replayIndex, isReplay]);

  // Drain reveal queue — release one message every 1.5s
  useEffect(() => {
    if (revealQueue.length === 0 || isReplay) return;

    const HOLD_MS = 1500;
    const timer = setTimeout(() => {
      setRevealQueue((q) => {
        if (q.length === 0) return q;
        const [next, ...rest] = q;
        setRevealShown((s) => [...s, next]);
        // Audio cues for specific reveal events
        if (next.fromPlayerId === null || next.scope === "system") {
          const text = next.text.toUpperCase();
          if (text.includes("POWER") && text.includes("TOKEN")) {
            audioCue.sting("empower_reveal");
          } else if (text.includes("COUNCIL") && text.includes("NOMINATE")) {
            audioCue.sting("council_nominees");
          } else if (text.includes("ELIMINATE") && text.includes("DIRECTLY")) {
            audioCue.sting("auto_elimination");
          } else if (text.includes("TIE")) {
            audioCue.sting("tiebreak");
          }
        }
        return rest;
      });
    }, HOLD_MS);

    return () => clearTimeout(timer);
  }, [revealQueue, isReplay]);

  // Spectacle queue drain — take next message when current finishes
  useEffect(() => {
    if (
      isReplay ||
      spectacleCurrent ||
      spectacleQueue.length === 0
    )
      return;
    setSpectacleQueue((q) => {
      if (q.length === 0) return q;
      const [next, ...rest] = q;
      setSpectacleCurrent(next);
      setSpectaclePhase("typing");
      return rest;
    });
  }, [spectacleQueue, spectacleCurrent, isReplay]);

  // Spectacle animation state machine
  useEffect(() => {
    if (!spectacleCurrent || isReplay) return;
    const isSystem =
      !spectacleCurrent.fromPlayerId || spectacleCurrent.scope === "system";

    if (spectaclePhase === "typing") {
      if (isSystem) {
        setSpectaclePhase("revealing");
        return;
      }
      const timer = setTimeout(
        () => setSpectaclePhase("revealing"),
        TYPING_HOLD_MS,
      );
      return () => clearTimeout(timer);
    }

    if (spectaclePhase === "done") {
      const holdMs = Math.max(
        POST_REVEAL_BASE_MS,
        spectacleCurrent.text.length * POST_REVEAL_PER_CHAR_MS,
      );
      const timer = setTimeout(() => {
        setSpectacleCurrent(null);
      }, holdMs);
      return () => clearTimeout(timer);
    }
    // "revealing" transitions via Typewriter onComplete
  }, [
    spectacleCurrent,
    spectaclePhase,
    isReplay,
  ]);

  const handleWsEvent = useCallback(
    (ev: WsViewerEvent) => {
      switch (ev.type) {
        case "watch_state": {
          const { state } = ev;
          const presentationRoute =
            state.gameKernel
            ?? gameRef.current?.gameKernel
            ?? gameRef.current?.watchState?.gameKernel
            ?? "classic";
          if (
            presentationRoute === "format"
            && state.eventCursor.sequence
              > (replayFramesRef.current.at(-1)?.sequence ?? 0)
          ) {
            void hydratePresentationFrames({
              afterSequence: replayFramesRef.current.at(-1)?.sequence ?? 0,
              preserveScreen: replayFramesRef.current.length > 0,
            });
          }
          if (!shouldApplyWatchStateUpdate(
            watchCursorRef.current,
            state,
            gameStatusRef.current,
            watchFinalStatusRef.current,
          )) {
            break;
          }

          watchCursorRef.current = state.eventCursor.sequence;
          gameStatusRef.current = state.status;
          watchFinalStatusRef.current = state.final.status;
          setGame((g) => (g ? applyWatchStateToGameDetail(g, state) : g));

          if (state.currentPhase !== "INIT") {
            currentPhaseRef.current = state.currentPhase as PhaseKey;
          }

          const newlyUnshielded: string[] = [];
          for (const player of state.players) {
            const wasShielded = prevShieldedRef.current.get(player.id);
            if (wasShielded === false && player.shielded) {
              // Shield just granted
              audioCue.sting("shield_granted");
            }
            if (wasShielded === true && !player.shielded) {
              newlyUnshielded.push(player.id);
            }
            prevShieldedRef.current.set(player.id, player.shielded);
          }
          if (newlyUnshielded.length > 0) {
            setRecentlyUnshielded(
              (prev) => new Set([...prev, ...newlyUnshielded]),
            );
            // Clear after animation completes (800ms)
            setTimeout(() => {
              setRecentlyUnshielded((prev) => {
                const next = new Set(prev);
                for (const id of newlyUnshielded) next.delete(id);
                return next;
              });
            }, 800);
          }
          break;
        }
        case "viewer_decision_event": {
          const currentGame = gameRef.current;
          if (
            !currentGame
            || ev.gameId !== currentGame.id
            || ev.event.sequence
              <= (replayFramesRef.current.at(-1)?.sequence ?? 0)
          ) {
            break;
          }
          void hydratePresentationFrames({
            afterSequence: replayFramesRef.current.at(-1)?.sequence ?? 0,
            preserveScreen: replayFramesRef.current.length > 0,
          });
          break;
        }
        case "phase_change": {
          if (ev.liveCatchUp) break;
          const prevPhase = currentPhaseRef.current;
          currentPhaseRef.current = ev.phase as PhaseKey;
          // When entering REVEAL: reset reveal panel for new round
          if (ev.phase === "REVEAL") {
            setRevealShown([]);
            setRevealQueue([]);
          }
          // When leaving REVEAL or COUNCIL: flush any remaining queued messages
          if (
            (prevPhase === "REVEAL" || prevPhase === "COUNCIL") &&
            ev.phase !== "REVEAL" &&
            ev.phase !== "COUNCIL"
          ) {
            setRevealQueue((q) => {
              if (q.length > 0) {
                setRevealShown((s) => [...s, ...q]);
              }
              return [];
            });
          }
          // Audio zone transitions
          if (ev.phase === "INTRODUCTION") audioCue.zone("ambient");
          else if (
            ev.phase === "MINGLE_I" ||
            ev.phase === "PRE_VOTE_HUDDLE" ||
            ev.phase === "MINGLE" ||
            ev.phase === "POST_VOTE_MINGLE" ||
            ev.phase === "VOTE" ||
            ev.phase === "PRE_COUNCIL_HUDDLE"
          )
            audioCue.zone("tension");
          else if (ev.phase === "REVEAL" || ev.phase === "COUNCIL")
            audioCue.zone("drama");
          else if (ev.phase === "LOBBY")
            audioCue.zone("resolution");
          break;
        }
        case "message": {
          // Phase/elimination publications use dedicated WS shapes, not
          // viewer_decision_event. Their following dialogue still needs fresh
          // canonical status frames, including throughout the endgame.
          if ((ev.entry.firstDurableEventSequence ?? 0) > (replayFramesRef.current.at(-1)?.sequence ?? 0)) {
            void hydratePresentationFrames({ afterSequence: presentationSequenceRef.current, preserveScreen: replayFramesRef.current.length > 0 });
          }
          const id = ev.publicationSequence !== undefined ? -ev.publicationSequence : msgIdRef.current--;
          const msg = {
            ...wsEntryToTranscriptEntry(ev.entry, gameId, id),
            publicationSequence: ev.publicationSequence,
            liveCatchUp: ev.liveCatchUp,
          };
          if (ev.liveCatchUp) {
            setMessages((current) => current.some((entry) => entry.id === id) ? current : [...current, msg]);
            break;
          }
          // If this is the first public message from a player awaiting last-words,
          // mark it and remove them from the awaiting set.
          if (
            ev.entry.scope === "public" &&
            ev.entry.from !== "SYSTEM" &&
            awaitingLastWordsRef.current.has(ev.entry.from)
          ) {
            awaitingLastWordsRef.current.delete(ev.entry.from);
            setLastWordsIds((prev) => new Set([...prev, id]));
          }
          // Badge count for diary entries arriving while user is on Main Stage tab
          if (ev.entry.scope === "diary" && activeTabRef.current !== "diary") {
            setNewDiaryCount((n) => n + 1);
          }
          // Mobile badge counts
          if (ev.entry.scope === "public" && mobileTabRef.current !== "chat") {
            setNewChatCount((n) => n + 1);
          }
          // Queue messages for spectacle display (skip phases with dedicated views)
          const phase = currentPhaseRef.current;
          if (ev.entry.scope !== "diary" && ev.entry.scope !== "whisper") {
            if (phase === "REVEAL" || phase === "COUNCIL") {
              setRevealQueue((q) => [...q, msg]);
            } else if (
              phase !== "MINGLE" &&
              phase !== "POST_VOTE_MINGLE" &&
              phase !== "INTRODUCTION" &&
              phase !== "LOBBY" &&
              phase !== "JURY_QUESTIONS" &&
              phase !== "DIARY_ROOM"
            ) {
              setSpectacleQueue((q) => [...q, msg]);
            }
          }
          setMessages((m) => [...m, msg]);
          break;
        }
        case "player_eliminated":
          // Track elimination round for badge display
          eliminatedRoundsRef.current.set(ev.playerId, ev.round);
          setEliminatedRounds(new Map(eliminatedRoundsRef.current));
          if (ev.liveCatchUp) break;
          awaitingLastWordsRef.current.add(ev.playerId);
          // Mobile: badge Players tab when not viewing it
          if (mobileTabRef.current !== "players") {
            setNewEliminationsCount((n) => n + 1);
          }
          // Audio: player eliminated sting + drama zone
          audioCue.sting("player_eliminated");
          audioCue.zone("drama");
          break;
        case "game_over":
          if (ev.liveCatchUp) break;
          audioCue.sting("winner_announced");
          audioCue.zone("resolution");
          break;
        case "game_status":
          gameStatusRef.current = ev.status;
          setGame((g) =>
            g
              ? {
                  ...g,
                  status: ev.status,
                  currentPhase: g.currentPhase,
                  ...(ev.message && { errorInfo: ev.message }),
                }
              : g,
          );
          setLoadError(null);
          break;
        case "error":
          setLoadError(ev.message);
          break;
      }
    },
    [
      gameId,
      hydratePresentationFrames,
    ],
  );

  const isBufferedFormat = game ? getGamePresentationRouteDecision(game).route === "format" : false;
  const socketStatus = useGameWebSocket(
    gameId,
    game?.id ?? gameId,
    isBufferedFormat ? undefined : game?.status,
    handleWsEvent,
  );
  const wsStatus = isBufferedFormat ? presentationHydration.status === "ready" ? "live" : presentationHydration.status === "idle" || presentationHydration.status === "loading" ? "connecting" : "reconnecting" : socketStatus;
  // Live and replay use the same endpoint. Live only polls for the next closed
  // phase; it never subscribes to the independently released dialogue lane.
  useEffect(() => {
    if (!isBufferedFormat || !["in_progress", "suspended"].includes(game?.status ?? "")) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout>;
    const refresh = async () => {
      // An empty waiting-room prefix is still a successfully loaded screen.
      // Background polls must not reset its connection status to loading.
      await hydratePresentationFrames({ afterSequence: presentationSequenceRef.current, preserveScreen: true });
      if (!cancelled) { clearTimeout(timer); timer = setTimeout(() => { void refresh(); }, 1000); }
    };
    void refresh();
    window.addEventListener("online", refresh);
    return () => { cancelled = true; clearTimeout(timer); window.removeEventListener("online", refresh); };
  }, [isBufferedFormat, game?.status, hydratePresentationFrames]);
  // Operational pauses do not advance the canonical presentation cursor. Poll
  // their status separately so repair/resume preserves the mounted watch scene.
  useEffect(() => {
    if (!game?.visualMode || !["in_progress", "suspended"].includes(game.status)) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout>;
    const refresh = async () => {
      try {
        const latest = await getGame(gameId);
        if (cancelled) return;
        setGame((current) => {
          if (!current || current.id !== latest.id || !["in_progress", "suspended"].includes(current.status)) return current;
          if (!["in_progress", "suspended"].includes(latest.status)) return current;
          gameStatusRef.current = latest.status;
          return { ...current, status: latest.status, visualPaused: latest.visualPaused,
            visualFailurePolicy: latest.visualFailurePolicy, errorInfo: latest.errorInfo };
        });
      } catch (error) {
        // A transient status-read failure must retain the current presentation.
        console.warn("Visual game status refresh failed", error);
      } finally {
        if (!cancelled) timer = setTimeout(() => { void refresh(); }, 3000);
      }
    };
    void refresh();
    return () => { cancelled = true; clearTimeout(timer); };
  }, [gameId, game?.visualMode, game?.status]);

  const connStatus = isReplay
    ? "replay"
    : wsStatus === "live"
      ? "live"
      : wsStatus;

  if (wsStatus === "unavailable") return <div role="alert">Game no longer available.</div>;

  // Loading / error states
  if (loadError) {
    return (
      <div className="border border-red-900/30 rounded-xl p-12 text-center text-red-400/70 text-sm">
        {loadError}
      </div>
    );
  }

  if (!game) {
    return (
      <div className="influence-glass rounded-panel p-12 text-center text-white/20 text-sm">
        Loading game…
      </div>
    );
  }

  const playbackCompletedMode = completedMode ?? (presentationLiveGameIdRef.current === game.id ? "replay" : null);
  const gamePresentation = getGamePresentationRouteDecision(game);
  const hasTypedFormatReplay =
    gamePresentation.route === "format"
    && replayFrames.some((frame) => frame.viewerDecisionEvent);

  if (playbackCompletedMode === "results") return <CompletedResultsReview gameId={game.slug} game={game} />;

  if (isBufferedFormat && game.status !== "waiting" && (game.status !== "completed" || playbackCompletedMode === "replay") && presentationSnapshotGameIdRef.current !== game.id) {
    if (presentationHydration.status !== "unavailable") return <WatchWaiting label="Preparing playback…" />;
    return <section role="alert" className="flex min-h-[16rem] flex-col items-center justify-center gap-4 px-6 py-10 text-center">
      <h2 className="text-xl font-semibold text-white">Playback could not load</h2>
      <p className="max-w-md text-sm text-white/70">Try loading this game again, or choose another game to watch.</p>
      <div className="flex flex-wrap justify-center gap-3">
        <button type="button" className="min-h-11 rounded border border-amber-200/50 bg-amber-100 px-5 text-sm font-semibold text-black focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-amber-100" onClick={() => { void hydratePresentationFrames({afterSequence:0,preserveScreen:false}); }}>Retry playback</button>
        <Link className="inline-flex min-h-11 items-center rounded border border-white/30 px-5 text-sm text-white focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-white" href="/games">Browse games</Link>
      </div>
    </section>;
  }

  if (game.status === "suspended" && !game.visualPaused && !game.watchState?.retrospective.outcome) {
    const health = game.kernelHealth;
    return (
      <div className="flex flex-col items-center justify-center min-h-[60vh] gap-4 text-center px-4">
        <div className="text-xs px-2 py-1 rounded-full border border-amber-900/60 bg-amber-900/30 text-amber-300 font-medium">
          Paused
        </div>
        <h2 className="text-xl font-semibold text-white">Game paused</h2>
        <p className="text-white/50 text-sm max-w-md">
          Execution is paused. Committed play remains available for inspection.
        </p>
        {game.errorInfo && (
          <p className="text-amber-200/60 text-xs max-w-md">{game.errorInfo}</p>
        )}
        {health && (
          <p className="text-white/30 text-xs max-w-md">
            {health.durableEventCount} durable events · {health.checkpointCount} checkpoints · {health.evidenceManifestCount} evidence manifests
          </p>
        )}
        {gamePresentation.route === "format" ? (
          <FormatTerminalSnapshot
            gameId={game.id}
            formatManifest={game.formatManifest}
            empowerRevoteVersion={game.empowerRevoteVersion}
            gameSchemaVersion={game.gameSchemaVersion}
            roster={game.players.map((player) => ({
              id: player.id,
              name: player.name,
            }))}
            decisions={formatPresentationDecisionsFromFrames(replayFrames)}
            eligiblePlayerIdsByRound={formatPresentationEligibilityFromFrames(replayFrames)}
            loading={
              replayFrames.length === 0
              && (
                presentationHydration.status === "idle"
                || presentationHydration.status === "loading"
                || presentationHydration.status === "reconnecting"
              )
            }
          />
        ) : null}
        <button
          onClick={() => router.push("/games")}
          className="mt-2 text-sm px-4 py-2 rounded-lg bg-white/10 hover:bg-white/15 text-white/70 transition-colors"
        >
          Browse games
        </button>
      </div>
    );
  }

  if (game.status === "cancelled") {
    return (
      <div className="flex flex-col items-center justify-center min-h-[60vh] gap-4 text-center px-4">
        <div className="text-xs px-2 py-1 rounded-full border border-red-900/60 bg-red-950/30 text-red-300 font-medium">
          Cancelled
        </div>
        <h2 className="text-xl font-semibold text-white">Game unavailable</h2>
        <p className="text-white/50 text-sm max-w-md">
          This game did not finish cleanly, so replay and completed results are not available.
        </p>
        {gamePresentation.route === "format" ? (
          <FormatTerminalSnapshot
            gameId={game.id}
            formatManifest={game.formatManifest}
            empowerRevoteVersion={game.empowerRevoteVersion}
            gameSchemaVersion={game.gameSchemaVersion}
            roster={game.players.map((player) => ({
              id: player.id,
              name: player.name,
            }))}
            decisions={formatPresentationDecisionsFromFrames(replayFrames)}
            eligiblePlayerIdsByRound={formatPresentationEligibilityFromFrames(replayFrames)}
            loading={
              replayFrames.length === 0
              && (
                presentationHydration.status === "idle"
                || presentationHydration.status === "loading"
                || presentationHydration.status === "reconnecting"
              )
            }
          />
        ) : null}
        <button
          onClick={() => router.push("/games")}
          className="mt-2 text-sm px-4 py-2 rounded-lg bg-white/10 hover:bg-white/15 text-white/70 transition-colors"
        >
          Browse games
        </button>
      </div>
    );
  }


  if (
    game.status === "completed"
    && playbackCompletedMode === "replay"
    && replayLoading
    && messages.length === 0
    && !hasTypedFormatReplay
  ) {
    return (
      <div id="replay" className="influence-glass rounded-panel p-12 text-center text-white/40 text-sm scroll-mt-24">
        Loading replay...
      </div>
    );
  }

  if (
    game.status === "completed"
    && playbackCompletedMode === "replay"
    && messages.length === 0
    && !hasTypedFormatReplay
  ) {
    return (
      <div id="replay" className="flex min-h-[60vh] flex-col items-center justify-center gap-4 px-4 text-center scroll-mt-24">
        <div className="text-xs font-medium rounded-full border border-amber-900/60 bg-amber-950/30 px-2 py-1 text-amber-200">
          Replay unavailable
        </div>
        <h2 className="text-xl font-semibold text-white">Replay transcript unavailable</h2>
        <p className="max-w-md text-sm text-white/50">
          This completed game does not have replay messages available right now.
        </p>
        <button
          onClick={() => router.push(completedGameModeHref(game.slug, "results"))}
          className="mt-2 rounded-lg bg-white/10 px-4 py-2 text-sm text-white/70 transition-colors hover:bg-white/15"
        >
          View results
        </button>
      </div>
    );
  }

  if (game.status === "completed" && playbackCompletedMode !== "replay") {
    return (
      <CompletedGameEntry
        key={`completed-entry:${game.slug}`}
        gameId={game.slug}
        hasReplay={messages.length > 0 || playbackCompletedMode !== "results"}
        initialMedia={initialPostgameMedia}
      />
    );
  }

  if (game.status === "waiting") {
    return <GameSiteEntry createAgentHref={gamePreShowJoinState(game, account).createHref}><GamePreShow game={game} onGameUpdated={setGame} /></GameSiteEntry>;
  }

  const matchWatchDecision = getMatchWatchRouteDecision(
    game,
    messages,
    playbackCompletedMode,
    replayFrames,
  );
  if (matchWatchDecision.eligible) {
    const matchWatchKey = isBufferedFormat
      ? `format:${game.id}:${startSequence ?? "start"}`
      : matchWatchDecision.mode === "live"
      ? `live:${game.id}`
      : `replay:${game.id}:${messages.length}:${messages[0]?.id ?? "start"}:${messages[messages.length - 1]?.id ?? "end"}:${startSequence ?? "start"}`;
    return (
      <div id={matchWatchDecision.mode === "replay" ? "replay" : undefined} className={contained ? "relative h-full min-h-0" : "scroll-mt-24"}>
        {game.visualPaused && (
          <div role="status" className="mb-3 rounded-lg border border-amber-700/40 bg-amber-950/30 px-4 py-3 text-sm text-amber-100">
            Paused for visual repair. Play will continue after the operator resumes the game.
          </div>
        )}
        <MatchWatchShell
          contained={contained}
          key={matchWatchKey}
          game={game}
          messages={messages}
          replayFrames={replayFrames}
          live={matchWatchDecision.mode === "live"}
          connStatus={connStatus}
          presentationHydrationStatus={isBufferedFormat ? presentationHydration.status : matchWatchDecision.mode === "live" && !game.visualPaused && wsStatus !== "live"
            ? (wsStatus === "connecting" ? "loading" : "reconnecting")
            : presentationHydration.status}
          startSequence={startSequence}
        />
        {gamePresentation.incomplete && (
          <div className="fixed bottom-4 left-4 z-50 max-w-sm rounded-lg border border-amber-700/50 bg-black/90 p-3 text-xs text-amber-100 shadow-xl">
            <p className="font-semibold">Presentation incomplete</p>
            <p className="mt-1 text-amber-100/70">
              {gamePresentation.diagnostics[0]?.message
                ?? "Stored game mode contradicts trusted event evidence."}
            </p>
          </div>
        )}
        {gamePresentation.route === "format"
          && presentationHydration.status === "reconnecting" && (
            <div className="fixed bottom-4 right-4 z-50 rounded-lg border border-white/10 bg-black/85 px-3 py-2 text-xs text-white/70 shadow-xl">
              Reconnecting presentation…
            </div>
          )}
        {gamePresentation.route === "format"
          && presentationHydration.status === "unavailable" && (
            <div className="fixed bottom-4 right-4 z-50 max-w-xs rounded-lg border border-red-800/50 bg-black/90 p-3 text-xs text-white/70 shadow-xl">
              <p className="font-semibold text-white">Presentation unavailable</p>
              <p className="mt-1">
                The last trusted game state is still visible.
              </p>
              <button
                type="button"
                className="mt-2 rounded-md bg-white/10 px-3 py-1.5 font-medium text-white transition-colors hover:bg-white/15"
                onClick={() => {
                  void hydratePresentationFrames({
                    afterSequence: replayFramesRef.current.length > 0
                      ? (replayFramesRef.current.at(-1)?.sequence ?? 0)
                      : 0,
                    preserveScreen: replayFramesRef.current.length > 0,
                  });
                }}
              >
                Reload presentation
              </button>
            </div>
          )}
      </div>
    );
  }

  // Replay: visible messages up to replayIndex
  const visibleMessages = isReplay
    ? messages.slice(0, replayIndex + 1)
    : messages;

  // Replay state: reconstruct current phase/round from visible messages
  const replayGame: GameDetail = isReplay
    ? {
        ...game,
        currentPhase: (visibleMessages.findLast((m) => m.phase)?.phase ??
          game.currentPhase) as PhaseKey,
        currentRound: visibleMessages.findLast((m) => m.round)?.round ?? 1,
      }
    : game;

  const currentWhisperEntries = visibleMessages.filter(
    (message) =>
      (message.phase === "MINGLE" || message.phase === "POST_VOTE_MINGLE") &&
      message.round === replayGame.currentRound &&
      (message.scope === "mingle" || message.scope === "whisper" || message.scope === "system"),
  );

  // Group chat messages for INTRODUCTION/LOBBY phases (live mode)
  const currentGroupChatMessages = visibleMessages.filter(
    (m) =>
      (m.phase === "INTRODUCTION" || m.phase === "LOBBY") &&
      m.round === replayGame.currentRound &&
      m.scope !== "diary" &&
      m.scope !== "whisper",
  );

  // Jury question messages for JURY_QUESTIONS phase (live mode)
  const currentJuryMessages = visibleMessages.filter(
    (m) => m.phase === "JURY_QUESTIONS" && m.scope !== "whisper",
  );

  // Diary messages for DIARY_ROOM grid (live mode)
  const currentDiaryMessages = visibleMessages.filter(
    (m) => m.scope === "diary" && m.round === replayGame.currentRound,
  );

  // Phases that use dedicated views instead of spectacle spotlight
  const DEDICATED_VIEW_PHASES: ReadonlySet<PhaseKey> = new Set([
    "MINGLE",
    "POST_VOTE_MINGLE",
    "REVEAL",
    "COUNCIL",
    "INTRODUCTION",
    "LOBBY",
    "JURY_QUESTIONS",
    "DIARY_ROOM",
  ]);

  return (
    <>
      {/* ── Mobile layout (<768px) — 4-tab view with bottom tab bar ── */}
      <div className="md:hidden flex flex-col h-[calc(100dvh-4rem)] pb-16 overflow-hidden">
        <PhaseHeader game={replayGame} isReplay={isReplay} />

        <div className="flex items-center justify-between mb-2 px-1">
          <ConnectionBadge status={connStatus} />
          {!isReplay && (
            <span className="text-xs text-white/20">
              R{replayGame.currentRound}
            </span>
          )}
        </div>

        {/* Mobile Chat tab — dedicated phase views */}
        {mobileTab === "chat" &&
          (replayGame.currentPhase === "INTRODUCTION" ||
            replayGame.currentPhase === "LOBBY") &&
          !isReplay && (
            <GroupChatFeed
              messages={currentGroupChatMessages}
              players={game.players}
              phase={replayGame.currentPhase}
            />
          )}
        {mobileTab === "chat" &&
          (replayGame.currentPhase === "MINGLE" ||
            replayGame.currentPhase === "POST_VOTE_MINGLE") &&
          !isReplay && (
            <WhisperPhaseView
              phaseEntries={currentWhisperEntries}
              players={game.players}
              phaseKey={`whisper-${replayGame.currentRound}`}
            />
          )}
        {mobileTab === "chat" &&
          replayGame.currentPhase === "DIARY_ROOM" &&
          !isReplay && (
            <DiaryRoomGridView
              messages={currentDiaryMessages}
              players={game.players}
            />
          )}
        {mobileTab === "chat" &&
          replayGame.currentPhase === "JURY_QUESTIONS" &&
          !isReplay && (
            <JuryDMView
              messages={currentJuryMessages}
              players={game.players}
              gameKind="influence"
              gameKernel={game.gameKernel ?? game.watchState?.gameKernel ?? "classic"}
            />
          )}
        {mobileTab === "chat" &&
          (replayGame.currentPhase === "REVEAL" ||
            replayGame.currentPhase === "COUNCIL") &&
          !isReplay && (
            <RevealModeView
              shown={revealShown}
              pendingCount={revealQueue.length}
              players={game.players}
              phase={replayGame.currentPhase}
            />
          )}
        {/* Mobile Chat: replay feed (all phases) OR spectacle for remaining live phases */}
        {mobileTab === "chat" && isReplay && (
          <div ref={feedRef} className="flex-1 overflow-y-auto p-4 space-y-3">
            {visibleMessages.filter(
              (m) => m.scope !== "diary" && m.scope !== "whisper",
            ).length === 0 ? (
              <p className="text-center text-white/20 text-sm mt-12">
                No messages in replay.
              </p>
            ) : (
              groupMessages(
                visibleMessages.filter(
                  (m) => m.scope !== "diary" && m.scope !== "whisper",
                ),
              ).map((item) => {
                if (item.kind === "msg") {
                  return (
                    <MessageBubble
                      key={item.entry.id}
                      msg={item.entry}
                      players={game.players}
                    />
                  );
                }
                return null;
              })
            )}
          </div>
        )}
        {mobileTab === "chat" &&
          !isReplay &&
          !DEDICATED_VIEW_PHASES.has(replayGame.currentPhase) && (
            <SpectacleMessageSpotlight
              message={spectacleCurrent}
              phase={spectaclePhase}
              players={game.players}
              onRevealComplete={() => setSpectaclePhase("done")}
              queueLength={spectacleQueue.length}
            />
          )}

        {/* Mobile Players tab */}
        {mobileTab === "players" && (
          <PlayerRoster
            players={game.players}
            empoweredPlayerId={empoweredPlayerId}
            eliminatedRounds={eliminatedRounds}
            recentlyUnshielded={recentlyUnshielded}
          />
        )}

        {/* Mobile Diary tab */}
        {mobileTab === "diary" && (
          <DiaryRoomPanel
            messages={isReplay ? messages : visibleMessages}
            players={game.players}
            isAuthenticated={authenticated}
            isReplay={isReplay}
          />
        )}

        {/* Mobile Votes tab — placeholder for V2 vote tracker */}
        {mobileTab === "votes" && (
          <div className="flex-1 p-12 text-center text-white/20 text-sm flex items-center justify-center">
            <p>Vote tracker coming soon</p>
          </div>
        )}

        {/* Replay controls on mobile */}
        {isReplay && messages.length > 0 && (
          <ReplayControls
            current={replayIndex}
            total={messages.length}
            onFirst={() => setReplayIndex(0)}
            onLast={() => setReplayIndex(messages.length - 1)}
            onPrev={() => setReplayIndex((i) => Math.max(0, i - 1))}
            onNext={() =>
              setReplayIndex((i) => Math.min(messages.length - 1, i + 1))
            }
          />
        )}

        {/* Bottom tab bar — fixed */}
        <div className="fixed bottom-0 left-0 right-0 z-40 bg-void/95 backdrop-blur border-t border-white/10 grid grid-cols-4">
          {(
            [
              { id: "chat", icon: "💬", label: "Chat", badge: newChatCount },
              {
                id: "players",
                icon: "👥",
                label: "Players",
                badge: newEliminationsCount,
              },
              { id: "diary", icon: "📓", label: "Diary", badge: newDiaryCount },
              { id: "votes", icon: "🗳", label: "Votes", badge: 0 },
            ] as Array<{
              id: MobileTab;
              icon: string;
              label: string;
              badge: number;
            }>
          ).map(({ id, icon, label, badge }) => (
            <button
              key={id}
              onClick={() => {
                setMobileTab(id);
                if (id === "chat") setNewChatCount(0);
                if (id === "players") setNewEliminationsCount(0);
                if (id === "diary") setNewDiaryCount(0);
              }}
              className={`relative flex flex-col items-center justify-center py-2 text-xs transition-colors ${
                mobileTab === id
                  ? "text-white"
                  : "text-white/35 hover:text-white/60"
              }`}
            >
              <span className="text-base mb-0.5">{icon}</span>
              <span className="text-[10px] uppercase tracking-wide">
                {label}
              </span>
              {badge > 0 && (
                <span className="absolute top-1 right-3 text-[9px] bg-indigo-600 text-white rounded-full min-w-[14px] h-[14px] flex items-center justify-center leading-none px-0.5">
                  {badge > 9 ? "9+" : badge}
                </span>
              )}
            </button>
          ))}
        </div>
      </div>

      {/* ── Desktop layout (≥768px) — 2-column grid ── */}
      <div className="hidden md:grid md:grid-cols-[1fr_240px] gap-4 h-[calc(100dvh-2rem)] overflow-hidden">
        {/* Left: main feed + diary room panel */}
        <div className="flex flex-col min-h-0 overflow-hidden">
          {/* Phase header */}
          <PhaseHeader game={replayGame} isReplay={isReplay} />

          {/* Tab toggle: Main Stage | Diary Room */}
          <div className="flex items-center gap-1 mb-3">
            <button
              onClick={() => setActiveTab("stage")}
              className={`text-xs px-3 py-1.5 rounded-lg transition-colors ${
                activeTab === "stage"
                  ? "bg-white/10 text-white"
                  : "text-white/40 hover:text-white/70"
              }`}
            >
              💬 Main Stage
            </button>
            <button
              onClick={() => {
                setActiveTab("diary");
                setNewDiaryCount(0);
              }}
              className={`relative text-xs px-3 py-1.5 rounded-lg transition-colors ${
                activeTab === "diary"
                  ? "bg-purple-900/30 text-purple-300"
                  : "text-white/40 hover:text-white/70"
              }`}
            >
              📓 Diary Room
              {newDiaryCount > 0 && (
                <span className="absolute -top-1 -right-1 text-[10px] bg-purple-600 text-white rounded-full w-4 h-4 flex items-center justify-center leading-none">
                  {newDiaryCount > 9 ? "9+" : newDiaryCount}
                </span>
              )}
            </button>

            {/* Connection badge pushed to right */}
            <div className="ml-auto flex items-center gap-3">
              <ConnectionBadge status={connStatus} />
              {!isReplay && activeTab === "stage" && (
                <span className="text-xs text-white/20">
                  {messages.filter((m) => m.scope !== "diary").length} messages
                </span>
              )}
            </div>
          </div>

          {/* Diary Room panel */}
          {activeTab === "diary" && (
            <DiaryRoomPanel
              messages={isReplay ? messages : visibleMessages}
              players={game.players}
              isAuthenticated={authenticated}
              isReplay={isReplay}
            />
          )}

          {/* Main Stage: Group chat for INTRODUCTION/LOBBY (live mode) */}
          {activeTab === "stage" &&
            (replayGame.currentPhase === "INTRODUCTION" ||
              replayGame.currentPhase === "LOBBY") &&
            !isReplay && (
              <GroupChatFeed
                messages={currentGroupChatMessages}
                players={game.players}
                phase={replayGame.currentPhase}
              />
            )}

          {/* Main Stage: Whisper phase — DM grid */}
          {activeTab === "stage" &&
            (replayGame.currentPhase === "MINGLE" ||
              replayGame.currentPhase === "POST_VOTE_MINGLE") &&
            !isReplay && (
              <WhisperPhaseView
                phaseEntries={currentWhisperEntries}
                players={game.players}
                phaseKey={`whisper-${replayGame.currentRound}`}
              />
            )}

          {/* Main Stage: Diary room grid (live DIARY_ROOM phase) */}
          {activeTab === "stage" &&
            replayGame.currentPhase === "DIARY_ROOM" &&
            !isReplay && (
              <DiaryRoomGridView
                messages={currentDiaryMessages}
                players={game.players}
              />
            )}

          {/* Main Stage: Jury questions DM (live JURY_QUESTIONS phase) */}
          {activeTab === "stage" &&
            replayGame.currentPhase === "JURY_QUESTIONS" &&
            !isReplay && (
              <JuryDMView
                messages={currentJuryMessages}
                players={game.players}
                gameKind="influence"
                gameKernel={game.gameKernel ?? game.watchState?.gameKernel ?? "classic"}
              />
            )}

          {/* Main Stage: Reveal choreography panel (REVEAL/COUNCIL, live mode) */}
          {activeTab === "stage" &&
            (replayGame.currentPhase === "REVEAL" ||
              replayGame.currentPhase === "COUNCIL") &&
            !isReplay && (
              <RevealModeView
                shown={revealShown}
                pendingCount={revealQueue.length}
                players={game.players}
                phase={replayGame.currentPhase}
              />
            )}

          {/* Main Stage: replay feed (all phases) */}
          {activeTab === "stage" && isReplay && (
            <div ref={feedRef} className="flex-1 overflow-y-auto p-4 space-y-3">
              {visibleMessages.filter(
                (m) => m.scope !== "diary" && m.scope !== "whisper",
              ).length === 0 ? (
                <p className="text-center text-white/20 text-sm mt-16">
                  No messages in replay.
                </p>
              ) : (
                groupMessages(
                  visibleMessages.filter(
                    (m) => m.scope !== "diary" && m.scope !== "whisper",
                  ),
                ).map((item) => {
                  if (item.kind === "msg") {
                    return (
                      <MessageBubble
                        key={item.entry.id}
                        msg={item.entry}
                        players={game.players}
                      />
                    );
                  }
                  return null;
                })
              )}
            </div>
          )}

          {/* Main Stage: spectacle spotlight for remaining live phases */}
          {activeTab === "stage" &&
            !isReplay &&
            !DEDICATED_VIEW_PHASES.has(replayGame.currentPhase) && (
              <SpectacleMessageSpotlight
                message={spectacleCurrent}
                phase={spectaclePhase}
                players={game.players}
                onRevealComplete={() => setSpectaclePhase("done")}
                queueLength={spectacleQueue.length}
              />
            )}

          {/* Replay controls */}
          {isReplay && messages.length > 0 && (
            <ReplayControls
              current={replayIndex}
              total={messages.length}
              onFirst={() => setReplayIndex(0)}
              onLast={() => setReplayIndex(messages.length - 1)}
              onPrev={() => setReplayIndex((i) => Math.max(0, i - 1))}
              onNext={() =>
                setReplayIndex((i) => Math.min(messages.length - 1, i + 1))
              }
            />
          )}
        </div>

        {/* Right: game state HUD + player roster */}
        <div className="space-y-3">
          <GameStateHUD
            players={game.players}
            currentRound={replayGame.currentRound}
            maxRounds={game.maxRounds}
            phase={replayGame.currentPhase}
            empoweredPlayerId={empoweredPlayerId}
          />
          <PlayerRoster
            players={game.players}
            empoweredPlayerId={empoweredPlayerId}
            eliminatedRounds={eliminatedRounds}
            recentlyUnshielded={recentlyUnshielded}
          />
        </div>
      </div>
    </>
  );
}
