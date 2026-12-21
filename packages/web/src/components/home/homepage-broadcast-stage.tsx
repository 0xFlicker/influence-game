"use client";

import Link from "next/link";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  getHomepageScenes,
  type HomepageCuratedScene,
  type HomepageSceneActor,
  type PublicHomepageScenesSnapshot,
} from "@/lib/api";
import styles from "./homepage.module.css";

const BEAT_DURATION_MS = 4400;
const REFRESH_STALE_MS = 60_000;

type StageKind = "influence" | "werewolf";

function initialKindFor(snapshot: PublicHomepageScenesSnapshot | null): StageKind {
  if (!snapshot) return "influence";
  if (snapshot.influence.length > 0) return "influence";
  if (snapshot.werewolf.length > 0) return "werewolf";
  return "influence";
}

function actorInitials(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return "?";
  if (parts.length === 1) return parts[0]!.slice(0, 2).toUpperCase();
  return `${parts[0]![0] ?? ""}${parts[1]![0] ?? ""}`.toUpperCase();
}

function actorSlotPercent(index: number, total: number): number {
  if (total <= 1) return 50;
  if (total === 2) return index === 0 ? 32 : 68;
  if (total === 3) return index === 0 ? 24 : index === 1 ? 50 : 76;
  const slots = [18, 40, 62, 82];
  return slots[index] ?? 50;
}

function StageActorFigure({
  actor,
  active,
  slotIndex,
  totalActors,
  sceneKey,
}: {
  actor: HomepageSceneActor;
  active: boolean;
  slotIndex: number;
  totalActors: number;
  sceneKey: string;
}) {
  const candidates = useMemo(() => {
    const urls: string[] = [];
    if (actor.cutoutUrl) urls.push(actor.cutoutUrl);
    if (actor.avatarUrl && !urls.includes(actor.avatarUrl)) urls.push(actor.avatarUrl);
    return urls;
  }, [actor.avatarUrl, actor.cutoutUrl]);

  const candidateKey = candidates.join("\0");
  const [attemptState, setAttemptState] = useState<{ key: string; index: number }>({
    key: candidateKey,
    index: 0,
  });
  const candidateIndex = attemptState.key === candidateKey ? attemptState.index : 0;
  const src = candidateIndex < candidates.length ? candidates[candidateIndex]! : null;

  const enterSide =
    totalActors <= 1
      ? "center"
      : slotIndex < totalActors / 2
        ? "left"
        : slotIndex >= Math.ceil(totalActors / 2)
          ? "right"
          : "center";

  return (
    <div
      key={`${sceneKey}:${actor.playerId}`}
      className={styles.stageActor}
      data-active={active}
      data-enter={enterSide}
      style={{ ["--actor-x" as string]: `${actorSlotPercent(slotIndex, totalActors)}%` }}
    >
      <div className={styles.stageActorFrame}>
        {src ? (
          // Dynamic API/S3 character cutouts and portraits bypass static Next image domain allowlists.
          // eslint-disable-next-line @next/next/no-img-element
          <img
            src={src}
            alt={actor.name}
            decoding="async"
            className={styles.stageActorImg}
            onError={() =>
              setAttemptState((current) => ({
                key: candidateKey,
                index: (current.key === candidateKey ? current.index : 0) + 1,
              }))
            }
          />
        ) : (
          <div className={styles.stageActorMonogram} aria-hidden="true">
            <span>{actorInitials(actor.name)}</span>
          </div>
        )}
      </div>
      <span className={styles.stageActorName}>{actor.name}</span>
    </div>
  );
}

export function HomepageBroadcastStage({
  initialScenes,
  transitioning = false,
}: {
  initialScenes: PublicHomepageScenesSnapshot | null;
  transitioning?: boolean;
}) {
  const [snapshot, setSnapshot] = useState<PublicHomepageScenesSnapshot | null>(initialScenes);
  const [kind, setKind] = useState<StageKind>(() => initialKindFor(initialScenes));
  const [sceneIndex, setSceneIndex] = useState(0);
  const [beatIndex, setBeatIndex] = useState(0);
  const [paused, setPaused] = useState(false);
  const [hovered, setHovered] = useState(false);
  const [docHidden, setDocHidden] = useState(false);
  const [reducedMotion, setReducedMotion] = useState(false);
  const [audioEnabled, setAudioEnabled] = useState(false);

  const lastFetchedRef = useRef<number>(initialScenes ? Date.now() : 0);
  const fetchInFlightRef = useRef(false);
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const audioPlayTokenRef = useRef(0);

  const refreshScenesIfStale = useCallback(async (force = false) => {
    if (fetchInFlightRef.current) return;
    const now = Date.now();
    if (!force && lastFetchedRef.current > 0 && now - lastFetchedRef.current < REFRESH_STALE_MS) {
      return;
    }
    fetchInFlightRef.current = true;
    try {
      const fresh = await getHomepageScenes();
      lastFetchedRef.current = Date.now();
      setSnapshot(fresh);
    } catch {
      // Keep current rendered scenes when network refresh is unavailable.
    } finally {
      fetchInFlightRef.current = false;
    }
  }, []);

  // Only fetch on mount if SSR returned null (cold miss or offline build).
  useEffect(() => {
    if (initialScenes !== null) return;
    let active = true;
    const controller = new AbortController();
    void getHomepageScenes(controller.signal)
      .then((fresh) => {
        if (!active) return;
        lastFetchedRef.current = Date.now();
        setSnapshot(fresh);
        setKind((current) => {
          if (fresh[current].length > 0) return current;
          return initialKindFor(fresh);
        });
      })
      .catch(() => {
        // Leave clean empty stage on failure.
      });
    return () => {
      active = false;
      controller.abort();
    };
  }, [initialScenes]);

  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
    const query = window.matchMedia("(prefers-reduced-motion: reduce)");
    const sync = () => setReducedMotion(query.matches);
    sync();
    query.addEventListener("change", sync);
    return () => query.removeEventListener("change", sync);
  }, []);

  // Track document visibility so returning from a hidden tab re-arms progression cleanly.
  useEffect(() => {
    if (typeof document === "undefined") return;
    const syncVisibility = () => setDocHidden(Boolean(document.hidden));
    syncVisibility();
    document.addEventListener("visibilitychange", syncVisibility);
    return () => document.removeEventListener("visibilitychange", syncVisibility);
  }, []);

  const scenes: readonly HomepageCuratedScene[] = useMemo(() => {
    if (!snapshot) return [];
    return kind === "werewolf" ? snapshot.werewolf : snapshot.influence;
  }, [snapshot, kind]);

  const safeSceneIndex = scenes.length > 0 ? sceneIndex % scenes.length : 0;
  const activeScene = scenes[safeSceneIndex] ?? null;
  const beats = activeScene?.beats ?? [];
  const safeBeatIndex = beats.length > 0 ? beatIndex % beats.length : 0;
  const activeBeat = beats[safeBeatIndex] ?? null;

  const hasMultipleSteps = scenes.length > 1 || beats.length > 1;

  const advanceBeatOrScene = useCallback(() => {
    if (!activeScene || scenes.length === 0) return;
    if (safeBeatIndex + 1 < activeScene.beats.length) {
      setBeatIndex(safeBeatIndex + 1);
      return;
    }
    const nextSceneIdx = (safeSceneIndex + 1) % scenes.length;
    setSceneIndex(nextSceneIdx);
    setBeatIndex(0);
    if (nextSceneIdx === 0) {
      void refreshScenesIfStale();
    }
  }, [activeScene, refreshScenesIfStale, safeBeatIndex, safeSceneIndex, scenes.length]);

  const stepPrevious = useCallback(() => {
    if (!activeScene || scenes.length === 0) return;
    setPaused(true);
    if (safeBeatIndex > 0) {
      setBeatIndex(safeBeatIndex - 1);
      return;
    }
    const prevSceneIdx = (safeSceneIndex + scenes.length - 1) % scenes.length;
    setSceneIndex(prevSceneIdx);
    setBeatIndex(0);
  }, [activeScene, safeBeatIndex, safeSceneIndex, scenes.length]);

  const stepNext = useCallback(() => {
    if (!activeScene || scenes.length === 0) return;
    setPaused(true);
    advanceBeatOrScene();
  }, [activeScene, advanceBeatOrScene, scenes.length]);

  // Step through beats automatically while active and visible.
  useEffect(() => {
    if (!activeScene || !hasMultipleSteps || paused || hovered || docHidden || reducedMotion || transitioning) {
      return;
    }
    if (audioEnabled && activeBeat?.audioUrl) return;
    const timer = window.setTimeout(() => {
      advanceBeatOrScene();
    }, BEAT_DURATION_MS);
    return () => window.clearTimeout(timer);
  }, [
    activeBeat?.audioUrl,
    activeScene,
    advanceBeatOrScene,
    audioEnabled,
    docHidden,
    hasMultipleSteps,
    hovered,
    paused,
    reducedMotion,
    transitioning,
  ]);

  // Play real beat voice clip only when the visitor explicitly enables audio.
  useEffect(() => {
    const audio = audioRef.current;
    if (!audio) return;
    const token = ++audioPlayTokenRef.current;
    let cancelled = false;

    if (!audioEnabled || !activeBeat?.audioUrl || paused || docHidden) {
      audio.pause();
      return;
    }

    const resolvedHref = new URL(activeBeat.audioUrl, window.location.origin).href;
    if (audio.src !== resolvedHref) {
      audio.src = activeBeat.audioUrl;
    }

    const playPromise = audio.play();
    if (playPromise && typeof playPromise.catch === "function") {
      void playPromise.catch((err: unknown) => {
        if (cancelled || audioPlayTokenRef.current !== token) return;
        const name = err && typeof err === "object" && "name" in err ? String((err as { name: unknown }).name) : "";
        if (name === "AbortError") return;
        setAudioEnabled(false);
      });
    }

    return () => {
      cancelled = true;
      audio.pause();
    };
  }, [activeBeat?.audioUrl, audioEnabled, docHidden, paused]);

  const handleSwitchKind = (nextKind: StageKind) => {
    if (nextKind === kind) return;
    setKind(nextKind);
    setSceneIndex(0);
    setBeatIndex(0);
    setPaused(false);
    void refreshScenesIfStale();
  };

  const selectScene = (nextIndex: number) => {
    setSceneIndex(nextIndex);
    setBeatIndex(0);
    setPaused(true);
  };

  const activeActorIndex = useMemo(() => {
    if (!activeScene || !activeBeat) return 0;
    const idx = activeScene.actors.findIndex((actor) => actor.playerId === activeBeat.speakerId);
    return idx >= 0 ? idx : 0;
  }, [activeBeat, activeScene]);

  const spotX = activeScene
    ? actorSlotPercent(activeActorIndex, Math.max(1, activeScene.actors.length))
    : 50;

  const sceneHasAudio = Boolean(activeScene?.beats.some((beat) => Boolean(beat.audioUrl)));
  const backdropUrl =
    activeScene?.backdropUrl
    ?? (kind === "werewolf"
      ? "/visual/werewolf/rooms-v1/village-hall.webp"
      : "/home/influence-home-background.png");

  return (
    <section
      className={styles.broadcastStage}
      data-game={kind}
      data-transitioning={transitioning || undefined}
      aria-labelledby="house-home-title"
      aria-roledescription={scenes.length > 0 ? "carousel" : undefined}
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
    >
      {/* Layer 0: Cross-fading backdrop */}
      <div className={styles.stageBackdropLayer} aria-hidden="true">
        {/* Dynamic API/S3 visual-mode backdrops bypass static Next image domain allowlists. */}
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img
          key={activeScene ? activeScene.id : `empty:${kind}`}
          src={backdropUrl}
          alt=""
          decoding="async"
          className={styles.stageBackdropImg}
        />
      </div>

      {/* Layer 1: 2.5D Lighting, Spotlight Cone & Floor Mist */}
      <div
        className={styles.stageAtmosphere}
        style={{ ["--spot-x" as string]: `${spotX}%` }}
        aria-hidden="true"
      />

      {/* Layer 2: 2.5D Sliding & Scaling Waist-Up Cast */}
      {activeScene && activeScene.actors.length > 0 && (
        <div className={styles.stageCastLayer} aria-hidden="true">
          {activeScene.actors.map((actor, idx) => (
            <StageActorFigure
              key={`${activeScene.id}:${actor.playerId}`}
              actor={actor}
              active={activeBeat ? actor.playerId === activeBeat.speakerId : idx === 0}
              slotIndex={idx}
              totalActors={activeScene.actors.length}
              sceneKey={activeScene.id}
            />
          ))}
        </div>
      )}

      {/* Layer 3: Broadcast HUD in normal flex flow (zero peer-block overlap) */}
      <div className={styles.stageHud}>
        <div className={styles.stageTopBar}>
          <h1 id="house-home-title" className={styles.stageHeadline}>
            AI social games. <em>Play free.</em>
          </h1>

          <div className={styles.kindSwitcher} role="group" aria-label="Game type">
            <button
              type="button"
              aria-pressed={kind === "influence"}
              className={styles.kindTab}
              data-active={kind === "influence"}
              onClick={() => handleSwitchKind("influence")}
            >
              Influence
            </button>
            <button
              type="button"
              aria-pressed={kind === "werewolf"}
              className={styles.kindTab}
              data-active={kind === "werewolf"}
              onClick={() => handleSwitchKind("werewolf")}
            >
              Werewolf
            </button>
          </div>
        </div>

        <div className={styles.stageSpacer} />

        {activeScene && activeBeat ? (
          <div className={styles.stageBottomGrid}>
            <div
              key={`${activeScene.id}:${activeBeat.id}`}
              className={styles.stageBeats}
              aria-live={paused || reducedMotion ? "polite" : "off"}
            >
              <div className={styles.stageMetaRow}>
                <span className={styles.stagePhasePill}>{activeScene.phaseLabel}</span>
                <span className={styles.stageGameTitle}>{activeScene.gameTitle}</span>
              </div>

              {activeBeat.thinking && (
                <div className={styles.stageThoughtCard}>
                  <div className={styles.stageThoughtLabel}>
                    <span className={styles.stageThoughtDot} aria-hidden="true" />
                    <span>Thinking · {activeBeat.speakerName}</span>
                  </div>
                  <p>“{activeBeat.thinking}”</p>
                </div>
              )}

              <div className={styles.stageSpeechCard}>
                <div className={styles.stageSpeechLabel}>
                  {activeBeat.thinking ? "Said" : `Said · ${activeBeat.speakerName}`}
                </div>
                <p>“{activeBeat.speech}”</p>
              </div>
            </div>

            <div className={styles.stageActionsCol}>
              <div className={styles.stagePrimaryLinks}>
                <Link href={activeScene.replayHref} className={styles.stageWatchBtn}>
                  Watch <span aria-hidden="true">↗</span>
                </Link>
                {sceneHasAudio && (
                  <button
                    type="button"
                    className={styles.stageIconBtn}
                    aria-pressed={audioEnabled}
                    aria-label={audioEnabled ? "Mute scene audio" : "Unmute scene audio"}
                    title={audioEnabled ? "Mute" : "Unmute"}
                    onClick={() => setAudioEnabled((value) => !value)}
                  >
                    {audioEnabled ? (
                      <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                        <polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5" />
                        <path d="M15.54 8.46a5 5 0 0 1 0 7.07" />
                        <path d="M19.07 4.93a10 10 0 0 1 0 14.14" />
                      </svg>
                    ) : (
                      <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                        <polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5" />
                        <line x1="23" y1="9" x2="17" y2="15" />
                        <line x1="17" y1="9" x2="23" y2="15" />
                      </svg>
                    )}
                  </button>
                )}
              </div>

              <div className={styles.stageControlsRow}>
                {scenes.length > 1 && (
                  <div className={styles.stageDots} role="group" aria-label="Scenes">
                    {scenes.slice(0, 8).map((scene, idx) => (
                      <button
                        key={scene.id}
                        type="button"
                        aria-label={`Show scene ${idx + 1}: ${scene.gameTitle}`}
                        aria-pressed={idx === safeSceneIndex}
                        onClick={() => selectScene(idx)}
                      >
                        <span />
                      </button>
                    ))}
                  </div>
                )}

                {hasMultipleSteps && (
                  <div className={styles.stageNavButtons}>
                    {!reducedMotion && (
                      <button
                        type="button"
                        className={styles.stageCtrlBtn}
                        aria-label={paused ? "Play scenes" : "Pause scenes"}
                        onClick={() => setPaused((value) => !value)}
                      >
                        {paused ? "▶" : "❚❚"}
                      </button>
                    )}
                    <button
                      type="button"
                      className={styles.stageCtrlBtn}
                      aria-label="Previous moment"
                      onClick={stepPrevious}
                    >
                      ←
                    </button>
                    <button
                      type="button"
                      className={styles.stageCtrlBtn}
                      aria-label="Next moment"
                      onClick={stepNext}
                    >
                      →
                    </button>
                  </div>
                )}

                <Link href="/games" className={styles.stageAllGamesLink}>
                  All games <span aria-hidden="true">→</span>
                </Link>
              </div>
            </div>
          </div>
        ) : (
          <div className={styles.stageEmptyState}>
            <p className={styles.stageEmptyTitle}>The stage is set.</p>
            <Link href="/games" className={styles.stageWatchBtn}>
              All games <span aria-hidden="true">→</span>
            </Link>
          </div>
        )}
      </div>

      <audio
        ref={audioRef}
        preload="none"
        onEnded={() => {
          if (audioEnabled && !paused) {
            advanceBeatOrScene();
          }
        }}
        onError={() => setAudioEnabled(false)}
      />
    </section>
  );
}
