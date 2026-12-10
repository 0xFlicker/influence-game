"use client";

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ComponentProps, type ComponentType } from "react";
import type { HouseCutsResponse, PublishedHouseCut } from "@influence/engine/house-cuts/publication";
import type { WerewolfAudience } from "@influence/engine/werewolf/observation";
import { anonymousApiFetch } from "@/lib/api";
import type { PlayerCardGame } from "@/lib/player-card";
import {
  buildCanonicalReplayUrl,
  buildEmbedReadyMessage,
  buildEmbedStateMessage,
  isAllowedEmbedParentOrigin,
  parseCutReplayTarget,
  parseEmbedConfigMessage,
  type EmbedAudience,
  type EmbedChromeMode,
  type EmbedCutsMode,
  type EmbedSurface,
  type EmbedTheme,
  type EmbedView,
} from "@/lib/embed-contract";
import { EmbeddedReplay, type EmbeddedReplayJump, type EmbeddedReplayPosition, type ExternalMuteState } from "./embedded-replay";
import styles from "./embed-replay-shell.module.css";

export interface EmbedReplayShellProps {
  game: Pick<PlayerCardGame, "id" | "slug" | "gameKind" | "status" | "title">;
  initialAudience: EmbedAudience;
  initialTheme: EmbedTheme;
  initialView: EmbedView;
  chromeMode?: EmbedChromeMode;
  cutsMode: EmbedCutsMode;
  initialCutId?: string;
  initialCuts: PublishedHouseCut[];
  startSequence?: number;
  startCursor?: number;
  startStep?: number;
  startCue?: string;
  canonicalOrigin: string;
  extraAllowedOrigins: string[];
  embedSurface?: EmbedSurface;
  onBack?: () => void;
  backLabel?: string;
  externalThemeOverride?: EmbedTheme;
  externalMutedOverride?: ExternalMuteState;
  /** Optional player component override for deterministic unit testing without global module mocks. */
  playerComponent?: ComponentType<ComponentProps<typeof EmbeddedReplay>>;
}

function resolvePostMessageTargetOrigin(extraAllowedOrigins: readonly string[]): string {
  if (typeof window === "undefined") return "*";
  try {
    if (document.referrer) {
      const refOrigin = new URL(document.referrer).origin;
      if (isAllowedEmbedParentOrigin(refOrigin, window.location.origin, extraAllowedOrigins)) {
        return refOrigin;
      }
    }
  } catch {
    // Malformed referrer falls back to non-sensitive broadcast.
  }
  return "*";
}

export function EmbedReplayShell({
  game,
  initialAudience,
  initialTheme,
  initialView,
  chromeMode = "default",
  cutsMode,
  initialCutId,
  initialCuts,
  startSequence,
  startCursor,
  startStep,
  startCue,
  canonicalOrigin,
  extraAllowedOrigins,
  embedSurface = "web",
  onBack,
  backLabel = "Featured replays",
  externalThemeOverride,
  externalMutedOverride,
  playerComponent: PlayerComponent = EmbeddedReplay,
}: EmbedReplayShellProps) {
  const rootRef = useRef<HTMLDivElement>(null);
  const cutsTriggerRef = useRef<HTMLButtonElement>(null);
  const [localTheme, setLocalTheme] = useState<EmbedTheme>(initialTheme);
  const [localExternalMuted, setLocalExternalMuted] = useState<ExternalMuteState | undefined>(undefined);
  const theme = externalThemeOverride ?? localTheme;
  const externalMuted = externalMutedOverride ?? localExternalMuted;
  const [containerSize, setContainerSize] = useState<{ width: number; height: number }>(() => ({
    width: initialView === "compact" ? 375 : 860,
    height: initialView === "compact" ? 640 : 560,
  }));
  const [audience, setAudience] = useState<EmbedAudience>(initialAudience);
  const [cutsState, setCutsState] = useState<{ audience: EmbedAudience; cuts: PublishedHouseCut[] }>({
    audience: initialAudience,
    cuts: initialCuts,
  });
  const [activeCutId, setActiveCutId] = useState<string | undefined>(initialCutId);
  const [livePosition, setLivePosition] = useState<EmbeddedReplayPosition>({});
  const [cutsPage, setCutsPage] = useState<number>(0);
  const [jumpRequest, setJumpRequest] = useState<EmbeddedReplayJump | undefined>(undefined);
  const jumpCounterRef = useRef(0);
  const cutsAbortRef = useRef<AbortController | null>(null);
  const cutsRequestIdRef = useRef(0);
  const readySentRef = useRef(false);
  const lastStateSignatureRef = useRef<string | null>(null);

  const jumpableCuts = useMemo(() => {
    const activeCuts = cutsState.audience === audience ? cutsState.cuts : [];
    return activeCuts
      .map(cut => ({ cut, target: parseCutReplayTarget(cut.replayHref, game.gameKind) }))
      .filter((entry): entry is { cut: PublishedHouseCut; target: NonNullable<ReturnType<typeof parseCutReplayTarget>> } => {
        if (entry.target === null) return false;
        if (game.gameKind === "werewolf" && entry.target.audience && entry.target.audience !== audience) {
          return false;
        }
        return true;
      });
  }, [cutsState, audience, game.gameKind]);

  const [cutsOpen, setCutsOpen] = useState<boolean>(
    () => cutsMode === "open" && jumpableCuts.length > 0,
  );

  useLayoutEffect(() => {
    const node = rootRef.current;
    if (!node) return;
    const measure = () => {
      if (node.clientWidth > 0 && node.clientHeight > 0) {
        setContainerSize({ width: node.clientWidth, height: node.clientHeight });
      }
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  }, []);

  const containerWidth = containerSize.width;
  const containerHeight = containerSize.height;
  const isCompact = initialView === "compact" || containerWidth <= 440;
  const showFullWatchLabel = !isCompact && containerWidth >= 520;
  const hideTopBar = chromeMode === "minimal" && !onBack;
  const showCutsSwitcher = cutsMode !== "hidden" && jumpableCuts.length > 0;

  // Non-scroll pagination sized to available viewport height below the top bar.
  const availableCutsHeight = Math.max(108, containerHeight - (hideTopBar ? 96 : 144));
  const singlePageCapacity = Math.max(1, Math.floor(availableCutsHeight / 106));
  const needsCutsPaging = jumpableCuts.length > singlePageCapacity;
  const cutsPerPage = needsCutsPaging
    ? Math.max(1, Math.floor(Math.max(108, availableCutsHeight - 54) / 106))
    : Math.max(1, jumpableCuts.length);
  const totalCutsPages = Math.max(1, Math.ceil(jumpableCuts.length / cutsPerPage));
  const safeCutsPage = Math.min(cutsPage, totalCutsPages - 1);
  const pagedCuts = jumpableCuts.slice(
    safeCutsPage * cutsPerPage,
    (safeCutsPage + 1) * cutsPerPage,
  );

  const activeCutEntry = useMemo(
    () => jumpableCuts.find(entry => entry.cut.id === activeCutId),
    [jumpableCuts, activeCutId],
  );

  const effectiveSequence = livePosition.sequence ?? activeCutEntry?.target.sequence ?? startSequence;
  const effectiveCursor = livePosition.cursor ?? activeCutEntry?.target.cursor ?? startCursor;

  const canonicalUrl = useMemo(() => {
    const target = activeCutEntry?.target;
    return buildCanonicalReplayUrl(canonicalOrigin, game.slug, game.gameKind, {
      audience,
      sequence: effectiveSequence,
      cursor: effectiveCursor,
      cue: livePosition.sequence === undefined && livePosition.cursor === undefined
        ? (target?.cue ?? startCue)
        : undefined,
    });
  }, [canonicalOrigin, game.slug, game.gameKind, audience, activeCutEntry, effectiveSequence, effectiveCursor, livePosition.sequence, livePosition.cursor, startCue]);

  const handlePositionChange = useCallback((next: EmbeddedReplayPosition) => {
    setLivePosition(prev => {
      if (
        prev.sequence === next.sequence
        && prev.cursor === next.cursor
        && prev.round === next.round
        && prev.day === next.day
        && prev.phase === next.phase
      ) {
        return prev;
      }
      return next;
    });
  }, []);

  useEffect(() => {
    if (typeof window === "undefined" || !window.parent || window.parent === window) return;
    const message = buildEmbedStateMessage({
      slug: game.slug,
      gameKind: game.gameKind,
      audience,
      sequence: effectiveSequence,
      cursor: effectiveCursor,
      round: livePosition.round,
      day: livePosition.day,
      phase: livePosition.phase,
      activeCutId,
      ...(chromeMode === "minimal"
        ? {
            cutsCount: showCutsSwitcher ? jumpableCuts.length : 0,
            cutsOpen: cutsOpen && showCutsSwitcher,
          }
        : {}),
      canonicalUrl,
    });
    const signature = JSON.stringify(message);
    if (signature === lastStateSignatureRef.current) return;
    lastStateSignatureRef.current = signature;
    const targetOrigin =
      embedSurface === "mcp" ? "*" : resolvePostMessageTargetOrigin(extraAllowedOrigins);
    try {
      window.parent.postMessage(message, targetOrigin);
    } catch {
      // Never break playback if parent frame rejects messaging.
    }
  }, [
    game.slug,
    game.gameKind,
    audience,
    effectiveSequence,
    effectiveCursor,
    livePosition.round,
    livePosition.day,
    livePosition.phase,
    activeCutId,
    chromeMode,
    showCutsSwitcher,
    jumpableCuts.length,
    cutsOpen,
    canonicalUrl,
    embedSurface,
    extraAllowedOrigins,
  ]);

  const emitReady = useCallback(() => {
    if (readySentRef.current) return;
    readySentRef.current = true;
    if (typeof window === "undefined" || !window.parent || window.parent === window) return;
    const payload = buildEmbedReadyMessage({
      slug: game.slug,
      gameKind: game.gameKind,
      title: game.title,
      canonicalUrl,
    });
    const targetOrigin =
      embedSurface === "mcp" ? "*" : resolvePostMessageTargetOrigin(extraAllowedOrigins);
    try {
      window.parent.postMessage(payload, targetOrigin);
    } catch {
      // Never break playback if parent frame rejects messaging.
    }
  }, [game.slug, game.gameKind, game.title, canonicalUrl, extraAllowedOrigins, embedSurface]);

  // Listen for live theme / Silent Mode / jump sync from allowed parent origins
  // (or the immediate parent frame on read-only `/embed/mcp/*` routes).
  useEffect(() => {
    if (typeof window === "undefined") return;
    const handleMessage = (event: MessageEvent) => {
      if (window.parent && window.parent !== window && event.source !== window.parent) return;
      if (
        embedSurface !== "mcp"
        && !isAllowedEmbedParentOrigin(event.origin, window.location.origin, extraAllowedOrigins)
      ) {
        return;
      }
      const config = parseEmbedConfigMessage(event.data);
      if (!config) return;
      if (config.theme !== undefined) setLocalTheme(config.theme);
      if (config.muted !== undefined) {
        setLocalExternalMuted(prev => ({ muted: config.muted!, version: (prev?.version ?? 0) + 1 }));
      }
      if (config.cutsOpen !== undefined) {
        if (!showCutsSwitcher) {
          setCutsOpen(false);
        } else if (config.cutsOpen === "toggle") {
          setCutsPage(0);
          setCutsOpen(open => !open);
        } else {
          if (config.cutsOpen) setCutsPage(0);
          setCutsOpen(config.cutsOpen);
        }
      }
      if (config.jump) {
        const requestedJump = config.jump;
        if (requestedJump.cutId) {
          const match = jumpableCuts.find(entry => entry.cut.id === requestedJump.cutId);
          if (match) {
            const id = ++jumpCounterRef.current;
            setLivePosition({});
            setActiveCutId(match.cut.id);
            setJumpRequest({
              id,
              sequence: match.target.sequence,
              cursor: match.target.cursor,
              cue: match.target.cue,
            });
            setCutsOpen(false);
            return;
          }
        }
        if (
          requestedJump.sequence !== undefined
          || requestedJump.cursor !== undefined
          || requestedJump.step !== undefined
          || requestedJump.cue !== undefined
        ) {
          const id = ++jumpCounterRef.current;
          setLivePosition({
            sequence: requestedJump.sequence,
            cursor: requestedJump.cursor,
          });
          setActiveCutId(undefined);
          setJumpRequest({
            id,
            sequence: requestedJump.sequence,
            cursor: requestedJump.cursor,
            step: requestedJump.step,
            cue: requestedJump.cue,
          });
          setCutsOpen(false);
        }
      }
    };
    window.addEventListener("message", handleMessage);
    return () => window.removeEventListener("message", handleMessage);
  }, [extraAllowedOrigins, embedSurface, jumpableCuts, showCutsSwitcher]);

  // Close House Cuts drawer on Escape and return focus to trigger.
  useEffect(() => {
    if (!cutsOpen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      setCutsOpen(false);
      cutsTriggerRef.current?.focus();
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [cutsOpen]);

  useEffect(() => () => {
    cutsAbortRef.current?.abort();
    cutsAbortRef.current = null;
  }, []);

  // When Werewolf audience switches inside the embed, clear stale cuts immediately
  // and abort/fence any older in-flight fetch before committing the new audience's cuts.
  const handleWerewolfAudienceChange = useCallback(
    (nextAudience: WerewolfAudience) => {
      cutsAbortRef.current?.abort();
      const requestId = ++cutsRequestIdRef.current;
      const controller = new AbortController();
      cutsAbortRef.current = controller;

      setAudience(nextAudience);
      setLivePosition({});
      setActiveCutId(undefined);
      setCutsPage(0);
      setCutsOpen(false);
      setCutsState({ audience: nextAudience, cuts: [] });

      void anonymousApiFetch<HouseCutsResponse>(
        `/api/games/${encodeURIComponent(game.slug)}/cuts?audience=${encodeURIComponent(nextAudience)}`,
        { signal: AbortSignal.any([controller.signal, AbortSignal.timeout(10_000)]), cache: "no-store" },
      )
        .then(response => {
          if (controller.signal.aborted || cutsRequestIdRef.current !== requestId) return;
          if (response.audience !== nextAudience) return;
          setCutsState({ audience: nextAudience, cuts: response.publication?.cuts ?? [] });
        })
        .catch(() => {
          if (!controller.signal.aborted && cutsRequestIdRef.current === requestId) {
            setCutsState({ audience: nextAudience, cuts: [] });
          }
        });
    },
    [game.slug],
  );

  const handleSelectCut = useCallback(
    (cut: PublishedHouseCut) => {
      const target = parseCutReplayTarget(cut.replayHref, game.gameKind);
      if (!target) return;
      if (game.gameKind === "werewolf" && target.audience && target.audience !== audience) return;
      const id = ++jumpCounterRef.current;
      setLivePosition({});
      setActiveCutId(cut.id);
      setJumpRequest({
        id,
        sequence: target.sequence,
        cursor: target.cursor,
        cue: target.cue,
      });
      setCutsOpen(false);
      cutsTriggerRef.current?.focus();
    },
    [game.gameKind, audience],
  );

  const handleJumpToStart = useCallback(() => {
    const id = ++jumpCounterRef.current;
    setLivePosition({});
    setActiveCutId(undefined);
    setJumpRequest(
      game.gameKind === "werewolf"
        ? { id, cursor: 0 }
        : { id, sequence: undefined, cue: undefined },
    );
    setCutsOpen(false);
    cutsTriggerRef.current?.focus();
  }, [game.gameKind]);

  const werewolfAudience: WerewolfAudience = audience === "omniscient" ? "omniscient" : "mystery";

  return (
    <div
      ref={rootRef}
      className={styles.root}
      data-embed-root="replay"
      data-embed-theme={theme}
      data-embed-view={isCompact ? "compact" : "default"}
      data-embed-chrome={hideTopBar ? "minimal" : "default"}
      data-embed-game-kind={game.gameKind}
    >
      {!hideTopBar ? (
        <header className={styles.topBar} data-embed-topbar>
        <div className={styles.identity}>
          {onBack ? (
            <button
              type="button"
              onClick={onBack}
              aria-label={`Back to ${backLabel}`}
              title={`Back to ${backLabel}`}
              className={styles.backButton}
            >
              <svg aria-hidden="true" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                <path d="m15 18-6-6 6-6" />
              </svg>
            </button>
          ) : null}
          <span
            className={`${styles.badge} ${
              game.gameKind === "werewolf" ? styles.badgeWerewolf : styles.badgeInfluence
            }`}
          >
            {game.gameKind === "werewolf" ? "Werewolf" : "Influence"}
          </span>
          {game.gameKind === "werewolf" && werewolfAudience === "omniscient" && !isCompact ? (
            <span className={`${styles.badge} ${styles.badgeSpoiler}`}>Spoilers</span>
          ) : null}
          <h1 className={styles.title} title={game.title}>
            {game.title}
          </h1>
        </div>

        <div className={styles.actions}>
          {showCutsSwitcher ? (
            <button
              ref={cutsTriggerRef}
              type="button"
              className={styles.cutsTrigger}
              aria-expanded={cutsOpen}
              aria-haspopup="dialog"
              aria-controls="embed-house-cuts-drawer"
              aria-label={`House Cuts (${jumpableCuts.length} moments)`}
              onClick={() => {
                setCutsPage(0);
                setCutsOpen(open => !open);
              }}
            >
              {activeCutId ? <span className={styles.activeDot} aria-hidden="true" /> : null}
              <span>Cuts</span>
              <span className={styles.cutsCount}>{jumpableCuts.length}</span>
            </button>
          ) : null}

          <a
            href={canonicalUrl}
            target="_blank"
            rel="noopener noreferrer"
            className={styles.watchLink}
            aria-label="Watch on The House (opens in new tab)"
            title="Watch on The House"
          >
            <span>{showFullWatchLabel ? "Watch on The House" : "The House"}</span>
            <span aria-hidden="true">↗</span>
          </a>
        </div>
      </header>
      ) : null}

      <div className={styles.stageArea} data-embed-stage>
        <PlayerComponent
          game={game}
          audience={werewolfAudience}
          onAudienceChange={game.gameKind === "werewolf" ? handleWerewolfAudienceChange : undefined}
          startCursor={startCursor}
          startStep={startStep}
          startSequence={startSequence}
          startCue={startCue}
          jumpRequest={jumpRequest}
          chromeTheme={theme}
          readOnlyEmbed
          externalMuted={externalMuted}
          onReady={emitReady}
          onPositionChange={handlePositionChange}
          contained
        />
      </div>

      {cutsOpen && showCutsSwitcher ? (
        <div
          className={styles.drawerBackdrop}
          data-embed-cuts-overlay
          onClick={() => {
            setCutsOpen(false);
            cutsTriggerRef.current?.focus();
          }}
        >
          <div
            id="embed-house-cuts-drawer"
            role="dialog"
            aria-modal="true"
            aria-label="House Cuts moments"
            className={styles.drawer}
            onClick={event => event.stopPropagation()}
          >
            <div className={styles.drawerHeader}>
              <div className={styles.drawerTitleGroup}>
                <h2 className={styles.drawerHeading}>House Cuts</h2>
                <p className={styles.drawerSubheading}>
                  Jump to a standout moment inside this replay
                </p>
              </div>
              <div className={styles.drawerHeaderActions}>
                <button
                  type="button"
                  className={styles.drawerAction}
                  onClick={handleJumpToStart}
                >
                  Start
                </button>
                <button
                  type="button"
                  aria-label="Close House Cuts"
                  className={styles.drawerAction}
                  onClick={() => {
                    setCutsOpen(false);
                    cutsTriggerRef.current?.focus();
                  }}
                >
                  ✕
                </button>
              </div>
            </div>
            <div className={styles.drawerList}>
              {pagedCuts.map(({ cut }, index) => {
                const cutNumber = safeCutsPage * cutsPerPage + index + 1;
                return (
                  <button
                    key={cut.id}
                    type="button"
                    className={styles.cutOption}
                    aria-current={activeCutId === cut.id ? "true" : undefined}
                    data-embed-cut-id={cut.id}
                    onClick={() => handleSelectCut(cut)}
                  >
                    <span className={styles.cutIndex} aria-hidden="true">
                      {String(cutNumber).padStart(2, "0")}
                    </span>
                    <span className={styles.cutBody}>
                      <span className={styles.cutTitle}>{cut.title}</span>
                      {cut.context ? <span className={styles.cutContext}>{cut.context}</span> : null}
                      {cut.participants.length > 0 ? (
                        <span className={styles.cutMeta}>
                          {cut.participants.map(p => p.name).join(" · ")}
                        </span>
                      ) : null}
                    </span>
                  </button>
                );
              })}
            </div>
            {needsCutsPaging ? (
              <div className={styles.drawerPager}>
                <button
                  type="button"
                  className={styles.drawerAction}
                  disabled={safeCutsPage === 0}
                  onClick={() => setCutsPage(page => Math.max(0, page - 1))}
                >
                  Prev
                </button>
                <span className={styles.drawerPageLabel} aria-live="polite">
                  {safeCutsPage + 1} / {totalCutsPages}
                </span>
                <button
                  type="button"
                  className={styles.drawerAction}
                  disabled={safeCutsPage >= totalCutsPages - 1}
                  onClick={() => setCutsPage(page => Math.min(totalCutsPages - 1, page + 1))}
                >
                  Next
                </button>
              </div>
            ) : null}
          </div>
        </div>
      ) : null}
    </div>
  );
}
