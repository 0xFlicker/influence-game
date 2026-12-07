"use client";

import Link from "next/link";
import {
  HouseWakeCadence,
  HouseWakeEmblem,
  useColdStartStage,
} from "@/components/cold-start/house-cold-start";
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
  intakeExpected = true,
  thresholds = DEFAULT_SEASON_WAIT_THRESHOLDS,
}: {
  phase: "seasons" | "details";
  seasonName?: string | null;
  intakeExpected?: boolean;
  thresholds?: SeasonWaitThresholds;
}) {
  const waitStage = useColdStartStage(true, thresholds);

  const initialCopy = seasonLoadingCopy("initial", phase, seasonName);
  const wakingCopy = seasonLoadingCopy("waking", phase, seasonName);
  const extendedCopy = seasonLoadingCopy("extended", phase, seasonName);
  const copy = waitStage === "extended" ? extendedCopy : waitStage === "waking" ? wakingCopy : initialCopy;
  const reserveHeadings =
    waitStage === "extended"
      ? [initialCopy.heading, wakingCopy.heading]
      : waitStage === "waking"
        ? [initialCopy.heading, extendedCopy.heading]
        : [wakingCopy.heading, extendedCopy.heading];
  const reserveDetails =
    waitStage === "extended"
      ? [initialCopy.detail, wakingCopy.detail]
      : waitStage === "waking"
        ? [initialCopy.detail, extendedCopy.detail]
        : [wakingCopy.detail, extendedCopy.detail];

  return (
    <div
      className={styles.loadingShell}
      data-testid="season-loading-state"
      data-wait-stage={waitStage}
      data-load-phase={phase}
      data-intake-expected={intakeExpected}
    >
      <section
        className={styles.loadingMasthead}
        data-intake-expected={intakeExpected}
        aria-busy="true"
      >
        <div className={styles.mastheadColumn}>
          <div
            className={styles.loadingStatus}
            data-testid="season-loading-status"
            role="status"
            aria-live="polite"
          >
            <div className={styles.loadingStatusRow}>
              <HouseWakeEmblem size="md" stage={waitStage} />
              <div className={styles.loadingStatusBody}>
                <p className={styles.loadingEyebrow}>The House · Season Ledger</p>
                <div
                  className={styles.loadingHeadingSlot}
                  data-reserve-a={reserveHeadings[0]}
                  data-reserve-b={reserveHeadings[1]}
                >
                  <h1>{copy.heading}</h1>
                </div>
                <div
                  className={styles.loadingDetailSlot}
                  data-reserve-a={reserveDetails[0]}
                  data-reserve-b={reserveDetails[1]}
                >
                  <p className={styles.loadingDetail}>{copy.detail}</p>
                </div>
                <HouseWakeCadence
                  stage={waitStage}
                  labels={["Season archive", "Roster & standings", "Opening room"]}
                />
              </div>
            </div>
          </div>

          {intakeExpected && (
            <div
              className={styles.loadingPreviewCard}
              data-testid="season-loading-enrollment"
              aria-hidden="true"
            >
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
          )}
        </div>

        {intakeExpected && (
          <div className={styles.mastheadArt} aria-hidden="true">
            <div className={styles.agentArtLoading}>
              <span className={styles.agentSilhouette} />
            </div>
          </div>
        )}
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
