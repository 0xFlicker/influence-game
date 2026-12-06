"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import styles from "./seasons.module.css";

export type SeasonWaitStage = "initial" | "waking" | "extended";

export interface SeasonWaitThresholds {
  wakingMs: number;
  extendedMs: number;
}

export const DEFAULT_SEASON_WAIT_THRESHOLDS: SeasonWaitThresholds = {
  wakingMs: 3_000,
  extendedMs: 10_000,
};

export function seasonLoadingCopy(
  stage: SeasonWaitStage,
  phase: "seasons" | "details",
  seasonName?: string | null,
): { heading: string; detail: string } {
  if (stage === "extended") {
    return {
      heading: seasonName ? `Opening ${seasonName}…` : "Almost ready…",
      detail:
        "Still opening the doors after quiet hours. The page will appear automatically as soon as it’s ready.",
    };
  }
  if (stage === "waking") {
    return {
      heading: seasonName ? `Opening ${seasonName}…` : "Waking The House…",
      detail:
        "The House rests between visits. Bringing the season archive and roster online — usually ready in about 15 seconds.",
    };
  }
  return {
    heading: seasonName ? `Opening ${seasonName}…` : "Opening the season…",
    detail:
      phase === "details"
        ? "Loading the entry queue, games, and standings."
        : "Loading the active season, entry queue, and standings.",
  };
}

export function SeasonLoadingState({
  phase,
  seasonName,
  thresholds = DEFAULT_SEASON_WAIT_THRESHOLDS,
}: {
  phase: "seasons" | "details";
  seasonName?: string | null;
  thresholds?: SeasonWaitThresholds;
}) {
  const [waitStage, setWaitStage] = useState<SeasonWaitStage>("initial");

  useEffect(() => {
    const wakingTimer = window.setTimeout(() => {
      setWaitStage("waking");
    }, thresholds.wakingMs);
    const extendedTimer = window.setTimeout(() => {
      setWaitStage("extended");
    }, thresholds.extendedMs);

    return () => {
      window.clearTimeout(wakingTimer);
      window.clearTimeout(extendedTimer);
    };
  }, [thresholds.extendedMs, thresholds.wakingMs]);

  const copy = seasonLoadingCopy(waitStage, phase, seasonName);

  return (
    <div
      className={styles.loadingShell}
      data-testid="season-loading-state"
      data-wait-stage={waitStage}
      data-load-phase={phase}
    >
      <section className={styles.loadingMasthead} aria-busy="true">
        <div className={styles.loadingStatus} role="status" aria-live="polite">
          <p className={styles.loadingEyebrow}>The House · Season Ledger</p>
          <h1>{copy.heading}</h1>
          <p className={styles.loadingDetail}>{copy.detail}</p>
          <div className={styles.loadingMeter} aria-hidden="true">
            <span className={styles.loadingMeterSweep} />
          </div>
          <ol className={styles.loadingStages} aria-hidden="true">
            <li data-state={phase === "seasons" ? "active" : "done"}>
              <span className={styles.loadingStageDot} />
              Season archive
            </li>
            <li data-state={phase === "details" ? "active" : "pending"}>
              <span className={styles.loadingStageDot} />
              Roster &amp; standings
            </li>
          </ol>
        </div>

        <div className={styles.loadingPreviewCard} aria-hidden="true">
          <span className={styles.loadingPreviewTitle}>Season enrollment</span>
          <div className={styles.loadingMetricGrid}>
            <div className={styles.loadingMetric}>
              <span className={`${styles.skeletonLine} ${styles.skeletonLabel}`} />
              <span className={`${styles.skeletonLine} ${styles.skeletonValue}`} />
            </div>
            <div className={styles.loadingMetric}>
              <span className={`${styles.skeletonLine} ${styles.skeletonLabel}`} />
              <span className={`${styles.skeletonLine} ${styles.skeletonValue}`} />
            </div>
            <div className={styles.loadingMetricWide}>
              <span className={`${styles.skeletonLine} ${styles.skeletonLabel}`} />
              <span className={`${styles.skeletonLine} ${styles.skeletonValueWide}`} />
            </div>
          </div>
        </div>
      </section>

      <section className={styles.loadingWatch} aria-hidden="true">
        <div className={styles.loadingSectionHeader}>
          <span className={`${styles.skeletonLine} ${styles.skeletonHeading}`} />
          <span className={`${styles.skeletonLine} ${styles.skeletonAction}`} />
        </div>
        <div className={styles.loadingWatchGrid}>
          <div className={styles.loadingStageFrame} />
          <div className={styles.loadingEpisodeRail}>
            <span className={`${styles.skeletonLine} ${styles.skeletonSubheading}`} />
            {[0, 1, 2].map((index) => (
              <div key={index} className={styles.loadingEpisodeRow}>
                <span className={styles.loadingEpisodeThumb} />
                <div className={styles.loadingEpisodeCopy}>
                  <span className={`${styles.skeletonLine} ${styles.skeletonRowTitle}`} />
                  <span className={`${styles.skeletonLine} ${styles.skeletonRowMeta}`} />
                </div>
              </div>
            ))}
          </div>
        </div>
      </section>

      <section className={styles.loadingLedger} aria-hidden="true">
        <div className={styles.loadingSectionHeader}>
          <span className={`${styles.skeletonLine} ${styles.skeletonHeadingShort}`} />
          <div className={styles.loadingTabBar}>
            <span className={`${styles.skeletonLine} ${styles.skeletonTab}`} />
            <span className={`${styles.skeletonLine} ${styles.skeletonTab}`} />
          </div>
        </div>
        <div className={styles.loadingTable}>
          {[0, 1, 2, 3].map((index) => (
            <div key={index} className={styles.loadingTableRow}>
              <span className={`${styles.skeletonLine} ${styles.skeletonRank}`} />
              <div className={styles.loadingTableIdentity}>
                <span className={`${styles.skeletonLine} ${styles.skeletonName}`} />
                <span className={`${styles.skeletonLine} ${styles.skeletonOwner}`} />
              </div>
              <span className={`${styles.skeletonLine} ${styles.skeletonScore}`} />
            </div>
          ))}
        </div>
      </section>
    </div>
  );
}

export function SeasonLoadError({
  message,
  waking,
  onRetry,
}: {
  message: string;
  waking: boolean;
  onRetry: () => void;
}) {
  return (
    <section
      className={styles.loadingErrorCard}
      role="alert"
      data-testid="season-load-error"
      data-waking={waking}
    >
      <p className={styles.loadingEyebrow}>
        {waking ? "Still waking up" : "Temporarily unavailable"}
      </p>
      <h1>{waking ? "The House is still waking up." : "Could not open this season."}</h1>
      <p className={styles.loadingDetail}>
        {waking
          ? "After quiet hours, the season archive can occasionally take a bit longer to come online. Try again to open it now."
          : `${message} Try again in a moment.`}
      </p>
      <div className={styles.loadingErrorActions}>
        <button type="button" className={styles.joinAction} onClick={onRetry}>
          Try again
        </button>
        <Link href="/games" className={styles.loadingSecondaryLink}>
          Explore recent games <span aria-hidden="true">→</span>
        </Link>
      </div>
    </section>
  );
}
