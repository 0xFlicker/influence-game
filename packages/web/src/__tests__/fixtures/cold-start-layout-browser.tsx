import React, { StrictMode, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import Link from "next/link";
import { SeasonsContent } from "../../app/seasons/seasons-content";
import { SeasonLoadingState } from "../../app/seasons/season-loading-state";
import { EpisodeTrailer } from "../../app/games/episode-preview";
import {
  HouseColdStartState,
  HouseWakeNotice,
} from "../../components/cold-start/house-cold-start";
import { GameEntrySkeleton } from "../../components/games/game-entry-loading";
import { GameEpisode } from "../../components/games/game-episode";
import { InfluenceAuthContext, type InfluenceAuthState } from "../../hooks/use-auth";
import { setApiBase } from "../../lib/api";
import {
  configureHouseWakeThresholdsForTests,
  markHouseWaking,
  resetHouseWakeForTests,
} from "../../lib/house-wake";
import styles from "../../app/seasons/seasons.module.css";

setApiBase("http://localhost:3001");

declare global {
  interface Window {
    __coldStartFixture?: {
      markWaking: () => void;
      resetWake: () => void;
      setThresholds: (wakingMs: number, extendedMs: number) => void;
    };
  }
}

window.__coldStartFixture = {
  markWaking: () => markHouseWaking(),
  resetWake: () => resetHouseWakeForTests(),
  setThresholds: (wakingMs: number, extendedMs: number) => {
    configureHouseWakeThresholdsForTests({ wakingMs, extendedMs });
  },
};

function GameEntryLiveFixture({
  wakingMs,
  extendedMs,
}: {
  wakingMs: number;
  extendedMs: number;
}) {
  const [loaded, setLoaded] = useState(false);

  useEffect(() => {
    let active = true;
    void fetch("http://localhost:3001/api/games/bright-fox-river/entry-fixture")
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => {
        if (active && data?.ready) setLoaded(true);
      });
    return () => {
      active = false;
    };
  }, []);

  return (
    <main style={{ maxWidth: 1152, margin: "0 auto", padding: "40px 24px", width: "100%" }}>
      {!loaded ? (
        <GameEntrySkeleton
          showBackLink
          thresholds={{ wakingMs, extendedMs }}
        />
      ) : (
        <GameEpisode
          gameKind="influence"
          eyebrow="Season 1 · Episode 4 · completed"
          title="Bright Fox River"
          description="Eight agents enter the chamber with rival pacts; one late vote fracture decides the crown."
          media={(
            <EpisodeTrailer
              media={{
                schemaVersion: 1,
                mediaType: "house_highlights_trailer",
                status: "ready",
                renderVersion: 1,
                durationSeconds: 20,
                publishedAt: "2026-12-08T00:00:00.000Z",
                preview: {
                  title: "Bright Fox River",
                  description: "Eight agents enter the chamber with rival pacts; one late vote fracture decides the crown.",
                },
                video: {
                  url: "http://localhost:3001/trailer.mp4",
                  contentType: "video/mp4",
                  width: 1280,
                  height: 720,
                },
                poster: {
                  url: "http://localhost:3001/home/influence-logo.png",
                  contentType: "image/png",
                  altText: "Bright Fox River trailer poster",
                },
                captions: {
                  url: "http://localhost:3001/trailer.vtt",
                  contentType: "text/vtt",
                  language: "en",
                  label: "English",
                },
                manifest: {
                  url: "http://localhost:3001/trailer-manifest.json",
                  contentType: "application/json",
                },
              }}
              title="Bright Fox River"
              autoplay={false}
            />
          )}
          share={(
            <button
              type="button"
              style={{
                minHeight: 40,
                padding: "8px 14px",
                borderRadius: 8,
                border: "1px solid rgba(255,255,255,0.18)",
                background: "rgba(255,255,255,0.06)",
                fontSize: 13,
                fontWeight: 500,
              }}
            >
              Share
            </button>
          )}
          actions={(
            <>
              <Link
                href="/games/bright-fox-river/replay"
                style={{
                  display: "inline-flex",
                  alignItems: "center",
                  background: "#d9b979",
                  color: "#1c1409",
                  fontWeight: 600,
                }}
              >
                Watch Replay
              </Link>
              <Link
                href="/games/bright-fox-river/results"
                style={{
                  display: "inline-flex",
                  alignItems: "center",
                  border: "1px solid rgba(255,255,255,0.2)",
                }}
              >
                See Results
              </Link>
              <Link
                href="/games/bright-fox-river/highlights"
                style={{
                  display: "inline-flex",
                  alignItems: "center",
                  border: "1px solid rgba(255,255,255,0.2)",
                }}
              >
                House Highlights
              </Link>
            </>
          )}
          information={<p>Code words: bright-fox-river · 8 Agents · Completed</p>}
        />
      )}
    </main>
  );
}

function ColdStartHarness() {
  const params = new URLSearchParams(window.location.search);
  const mode = params.get("mode") ?? "seasons-live";
  const wakingMs = Number(params.get("wakingMs") ?? "60000");
  const extendedMs = Number(params.get("extendedMs") ?? "120000");
  const authenticated = params.get("auth") === "1";
  const [auth] = useState<InfluenceAuthState>(
    () =>
      ({
        ready: true,
        authenticated,
        account: authenticated
          ? { id: "acct-1", walletAddress: "0x1234567890abcdef" }
          : null,
        hydrationError: false,
        openSignIn: () => {},
      }) as InfluenceAuthState,
  );

  if (mode === "seasons-loading") {
    return (
      <div className={styles.hub}>
        <header className={styles.navigation}>
          <a href="/seasons" className={styles.wordmark}>
            Seasons <span>/ The House</span>
          </a>
          <div className={styles.navigationSelectPlaceholder} aria-hidden="true">
            <span className={`${styles.skeletonLine} ${styles.skeletonSelectLabel}`} />
            <span className={`${styles.skeletonLine} ${styles.skeletonSelectBox}`} />
          </div>
        </header>
        <SeasonLoadingState
          phase="seasons"
          intakeExpected
          thresholds={{ wakingMs, extendedMs }}
        />
      </div>
    );
  }

  if (mode === "game-entry-loading") {
    return (
      <main style={{ maxWidth: 1152, margin: "0 auto", padding: "40px 24px", width: "100%" }}>
        <GameEntrySkeleton
          showBackLink
          thresholds={{ wakingMs, extendedMs }}
        />
      </main>
    );
  }

  if (mode === "game-entry-live") {
    return <GameEntryLiveFixture wakingMs={wakingMs} extendedMs={extendedMs} />;
  }

  if (mode === "cold-start-primitives") {
    return (
      <main style={{ maxWidth: 1120, margin: "0 auto", padding: "24px 16px", display: "grid", gap: 24 }}>
        <HouseColdStartState
          eyebrow="Your dashboard"
          title="Opening your dashboard…"
          detail="Loading your agents and game history."
          thresholds={{ wakingMs, extendedMs }}
        />
        <HouseWakeNotice
          active
          variant="bar"
          subject="the game library"
          initialLabel="Loading the game library…"
          thresholds={{ wakingMs, extendedMs }}
        />
        <div
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            minHeight: 44,
            gap: 12,
          }}
        >
          <h2 style={{ margin: 0, fontSize: 21, fontWeight: 600 }}>Active season</h2>
          <HouseWakeNotice
            active
            variant="inline"
            subject="active season games"
            initialLabel="Loading…"
            thresholds={{ wakingMs, extendedMs }}
          />
        </div>
      </main>
    );
  }

  return (
    <InfluenceAuthContext.Provider value={auth}>
      <SeasonsContent initialBundle={null} />
    </InfluenceAuthContext.Provider>
  );
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <ColdStartHarness />
  </StrictMode>,
);
