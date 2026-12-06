"use client";

import { useEffect, useState, type ReactNode } from "react";
import Link from "next/link";
import {
  DEFAULT_HOUSE_EXTENDED_WAKE_THRESHOLD_MS,
  DEFAULT_HOUSE_WAKE_THRESHOLD_MS,
  useHouseWake,
  type HouseWakePhase,
} from "@/lib/house-wake";
import styles from "./house-cold-start.module.css";

export type ColdStartWaitStage = "initial" | "waking" | "extended";

export interface ColdStartThresholds {
  wakingMs: number;
  extendedMs: number;
}

export const DEFAULT_COLD_START_THRESHOLDS: ColdStartThresholds = {
  wakingMs: DEFAULT_HOUSE_WAKE_THRESHOLD_MS,
  extendedMs: DEFAULT_HOUSE_EXTENDED_WAKE_THRESHOLD_MS,
};

function mergeWakeStage(
  localStage: ColdStartWaitStage,
  globalPhase: HouseWakePhase,
  explicitWaking: boolean,
): ColdStartWaitStage {
  if (localStage === "extended" || globalPhase === "extended") return "extended";
  if (localStage === "waking" || globalPhase === "waking" || explicitWaking) return "waking";
  return "initial";
}

export function useColdStartStage(
  active = true,
  thresholds: ColdStartThresholds = DEFAULT_COLD_START_THRESHOLDS,
): ColdStartWaitStage {
  const globalWake = useHouseWake();
  const [localStage, setLocalStage] = useState<ColdStartWaitStage>("initial");

  useEffect(() => {
    if (!active) return;
    const wakingTimer = window.setTimeout(() => {
      setLocalStage("waking");
    }, thresholds.wakingMs);
    const extendedTimer = window.setTimeout(() => {
      setLocalStage("extended");
    }, thresholds.extendedMs);

    return () => {
      window.clearTimeout(wakingTimer);
      window.clearTimeout(extendedTimer);
    };
  }, [active, thresholds.extendedMs, thresholds.wakingMs]);

  if (!active) return "initial";
  return mergeWakeStage(localStage, globalWake.phase, globalWake.explicitWaking);
}

export interface HouseColdStartStateProps {
  eyebrow?: string;
  title: string;
  detail: string;
  wakingTitle?: string;
  wakingDetail?: string;
  extendedTitle?: string;
  extendedDetail?: string;
  compact?: boolean;
  thresholds?: ColdStartThresholds;
  children?: ReactNode;
}

/**
 * First-class page/section waiting experience. Stays calm and minimal on warm
 * loads, then promotes to an explicit cold-start state whenever the server
 * signals `database_waking` or loading crosses the wake threshold.
 */
export function HouseColdStartState({
  eyebrow = "The House",
  title,
  detail,
  wakingTitle = "Waking The House…",
  wakingDetail = "The House rests between visits. Bringing the archive online — usually ready in about 15 seconds.",
  extendedTitle = "Almost ready…",
  extendedDetail = "Still opening the doors after quiet hours. This page will appear automatically as soon as it’s ready.",
  compact = false,
  thresholds = DEFAULT_COLD_START_THRESHOLDS,
  children,
}: HouseColdStartStateProps) {
  const stage = useColdStartStage(true, thresholds);
  const heading = stage === "extended" ? extendedTitle : stage === "waking" ? wakingTitle : title;
  const copy = stage === "extended" ? extendedDetail : stage === "waking" ? wakingDetail : detail;
  const isWaking = stage !== "initial";

  return (
    <div
      data-testid="house-cold-start-state"
      data-wait-stage={stage}
      aria-busy="true"
    >
      <section
        className={compact ? `${styles.panel} ${styles.panelCompact}` : styles.panel}
        role="status"
        aria-live="polite"
      >
        <div className={styles.headerRow}>
          <p className={styles.eyebrow}>{eyebrow}</p>
          {isWaking && (
            <span className={styles.wakeBadge} data-testid="house-cold-start-badge">
              <span className={styles.wakeDot} aria-hidden="true" />
              Cold start · Waking archive
            </span>
          )}
        </div>
        <h1 className={styles.heading}>{heading}</h1>
        <p className={styles.detail}>{copy}</p>
        <div className={styles.meter} aria-hidden="true">
          <span className={styles.meterSweep} />
        </div>
      </section>
      {children ? <div className={styles.childrenSlot}>{children}</div> : null}
    </div>
  );
}

export interface HouseWakeNoticeProps {
  active?: boolean;
  subject?: string;
  thresholds?: ColdStartThresholds;
}

/**
 * Compact inline notice shown above page skeletons or inside personalized slots
 * only when a cold start is actually in progress (zero noise on warm loads).
 */
export function HouseWakeNotice({
  active = true,
  subject = "the archive",
  thresholds = DEFAULT_COLD_START_THRESHOLDS,
}: HouseWakeNoticeProps) {
  if (!active) return null;
  return <ActiveHouseWakeNotice subject={subject} thresholds={thresholds} />;
}

function ActiveHouseWakeNotice({
  subject,
  thresholds,
}: {
  subject: string;
  thresholds: ColdStartThresholds;
}) {
  const stage = useColdStartStage(true, thresholds);
  if (stage === "initial") return null;

  const isExtended = stage === "extended";
  return (
    <div
      className={styles.inlineNotice}
      role="status"
      aria-live="polite"
      data-testid="house-wake-notice"
      data-wait-stage={stage}
    >
      <div className={styles.inlineTop}>
        <span className={styles.wakeBadge}>
          <span className={styles.wakeDot} aria-hidden="true" />
          Cold start
        </span>
        <span className={styles.inlineTitle}>
          {isExtended ? "Almost ready…" : "Waking The House…"}
        </span>
      </div>
      <p className={styles.inlineDetail}>
        {isExtended
          ? `Still opening the doors after quiet hours. ${subject[0]!.toUpperCase()}${subject.slice(1)} will appear automatically once online.`
          : `The House rests between visits. Bringing ${subject} online — usually ready in about 15 seconds.`}
      </p>
      <div className={styles.inlineMeter} aria-hidden="true">
        <span className={styles.meterSweep} />
      </div>
    </div>
  );
}

export interface HouseColdStartErrorProps {
  eyebrow?: string;
  title?: string;
  message?: string;
  waking?: boolean;
  missing?: boolean;
  onRetry?: () => void;
  secondaryHref?: string;
  secondaryLabel?: string;
}

export function HouseColdStartError({
  eyebrow,
  title,
  message,
  waking = false,
  missing = false,
  onRetry,
  secondaryHref = "/games",
  secondaryLabel = "Explore recent games",
}: HouseColdStartErrorProps) {
  const resolvedEyebrow = eyebrow ?? (missing ? "Not found" : waking ? "Still waking up" : "Temporarily unavailable");
  const resolvedTitle = title ?? (missing ? "Page not found." : waking ? "The House is still waking up." : "Could not load this page.");
  const resolvedMessage = message ?? (
    missing
      ? "This item could not be found in the archive."
      : waking
        ? "After quiet hours, the archive can occasionally take a bit longer to come online. Try again to open it now."
        : "The House hit a temporary problem. Try again in a moment."
  );

  return (
    <section
      className={styles.errorCard}
      role="alert"
      data-testid="house-cold-start-error"
      data-waking={waking}
    >
      <p className={styles.eyebrow}>{resolvedEyebrow}</p>
      <h1 className={styles.heading}>{resolvedTitle}</h1>
      <p className={styles.detail}>{resolvedMessage}</p>
      <div className={styles.actions}>
        {onRetry && !missing && (
          <button type="button" className={styles.primaryAction} onClick={onRetry}>
            Try again
          </button>
        )}
        <Link href={secondaryHref} className={styles.secondaryLink}>
          {secondaryLabel} <span aria-hidden="true">→</span>
        </Link>
      </div>
    </section>
  );
}
