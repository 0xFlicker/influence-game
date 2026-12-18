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
  const cycleKey = `${active}:${thresholds.wakingMs}:${thresholds.extendedMs}`;
  const [prevCycleKey, setPrevCycleKey] = useState(cycleKey);
  const [localStage, setLocalStage] = useState<ColdStartWaitStage>("initial");

  if (cycleKey !== prevCycleKey) {
    setPrevCycleKey(cycleKey);
    if (localStage !== "initial") {
      setLocalStage("initial");
    }
  }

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

/**
 * Bespoke House chamber-lantern beacon used in place of a generic progress bar.
 * Counter-rotating gilded rings + sequentially lit chamber points convey active
 * readiness with calm theatrical motion and clean reduced-motion fallback.
 */
export function HouseWakeEmblem({
  size = "md",
  stage = "initial",
}: {
  size?: "sm" | "md";
  stage?: ColdStartWaitStage;
}) {
  const isSmall = size === "sm";
  return (
    <span
      className={isSmall ? `${styles.emblem} ${styles.emblemSm}` : styles.emblem}
      data-stage={stage}
      aria-hidden="true"
    >
      <svg
        viewBox="0 0 56 56"
        fill="none"
        className={styles.emblemSvg}
        focusable="false"
      >
        {/* Outer compass ring + warm gold sweep arc */}
        <g className={styles.ringOuter}>
          <circle
            cx="28"
            cy="28"
            r="24"
            stroke="rgba(226, 189, 126, 0.22)"
            strokeWidth={isSmall ? "2" : "1.25"}
          />
          <path
            d="M 28 4 A 24 24 0 0 1 52 28"
            stroke="#e2bd7e"
            strokeWidth={isSmall ? "2.4" : "1.6"}
            strokeLinecap="round"
          />
          <path
            d="M 28 52 A 24 24 0 0 1 9.5 43.4"
            stroke="rgba(245, 226, 186, 0.52)"
            strokeWidth={isSmall ? "2" : "1.25"}
            strokeLinecap="round"
          />
        </g>

        {/* Counter-rotating octagonal House chamber crest */}
        <g className={styles.ringInner}>
          <polygon
            points="28,11 40,16 45,28 40,40 28,45 16,40 11,28 16,16"
            stroke="rgba(226, 189, 126, 0.42)"
            strokeWidth={isSmall ? "1.8" : "1.15"}
            strokeLinejoin="round"
          />
        </g>

        {/* Four cardinal chamber lanterns lighting in sequence */}
        <circle cx="28" cy="11" r={isSmall ? "2.6" : "2.1"} className={`${styles.beaconPoint} ${styles.beaconPoint1}`} />
        <circle cx="45" cy="28" r={isSmall ? "2.6" : "2.1"} className={`${styles.beaconPoint} ${styles.beaconPoint2}`} />
        <circle cx="28" cy="45" r={isSmall ? "2.6" : "2.1"} className={`${styles.beaconPoint} ${styles.beaconPoint3}`} />
        <circle cx="11" cy="28" r={isSmall ? "2.6" : "2.1"} className={`${styles.beaconPoint} ${styles.beaconPoint4}`} />

        {/* Central House key/flame diamond */}
        <path
          d="M 28 19 L 34 28 L 28 37 L 22 28 Z"
          className={styles.emblemCore}
        />
        <circle cx="28" cy="28" r={isSmall ? "2.4" : "2"} className={styles.emblemSpark} />
      </svg>
    </span>
  );
}

const HOUSE_BEATS: ReadonlyArray<{ id: ColdStartWaitStage; label: string }> = [
  { id: "initial", label: "Opening doors" },
  { id: "waking", label: "Waking archive" },
  { id: "extended", label: "Setting the room" },
];

function beatState(
  beat: ColdStartWaitStage,
  current: ColdStartWaitStage,
): "done" | "active" | "pending" {
  const order: Record<ColdStartWaitStage, number> = {
    initial: 0,
    waking: 1,
    extended: 2,
  };
  if (order[beat] < order[current]) return "done";
  if (order[beat] === order[current]) return "active";
  return "pending";
}

export function HouseWakeCadence({
  stage,
  labels,
}: {
  stage: ColdStartWaitStage;
  labels?: readonly [string, string, string];
}) {
  const items = labels
    ? HOUSE_BEATS.map((beat, index) => ({ ...beat, label: labels[index] }))
    : HOUSE_BEATS;

  return (
    <ol className={styles.cadence} aria-hidden="true">
      {items.map((beat) => {
        const state = beatState(beat.id, stage);
        return (
          <li key={beat.id} className={styles.cadenceItem} data-state={state}>
            <span className={styles.cadenceDiamond} />
            <span>{beat.label}</span>
          </li>
        );
      })}
    </ol>
  );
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
 * First-class page/section waiting experience. Keeps a stable footprint across
 * `initial -> waking -> extended` so no content below shifts when a cold start
 * promotes. Uses the House chamber-lantern beacon and 3-beat readiness cadence.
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
  const reserveTitles =
    stage === "extended"
      ? [title, wakingTitle]
      : stage === "waking"
        ? [title, extendedTitle]
        : [wakingTitle, extendedTitle];
  const reserveDetails =
    stage === "extended"
      ? [detail, wakingDetail]
      : stage === "waking"
        ? [detail, extendedDetail]
        : [wakingDetail, extendedDetail];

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
        <div className={styles.panelLayout}>
          <div className={styles.emblemFrame}>
            <HouseWakeEmblem size="md" stage={stage} />
          </div>
          <div className={styles.panelBody}>
            <div className={styles.headerRow}>
              <p className={styles.eyebrow}>{eyebrow}</p>
              {isWaking ? (
                <span className={styles.wakeBadge} data-testid="house-cold-start-badge">
                  <span className={styles.wakeDot} aria-hidden="true" />
                  Cold start · Waking archive
                </span>
              ) : (
                <span
                  className={styles.wakeBadgeReserve}
                  aria-hidden="true"
                  data-reserve="Cold start · Waking archive"
                />
              )}
            </div>
            <div
              className={styles.headingSlot}
              data-reserve-a={reserveTitles[0]}
              data-reserve-b={reserveTitles[1]}
            >
              <h1 className={styles.heading}>{heading}</h1>
            </div>
            <div
              className={styles.detailSlot}
              data-reserve-a={reserveDetails[0]}
              data-reserve-b={reserveDetails[1]}
            >
              <p className={styles.detail}>{copy}</p>
            </div>
            <HouseWakeCadence stage={stage} />
          </div>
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
  /**
   * - `"banner"` (default): renders only when waking; zero footprint on warm loads.
   * - `"bar"`: reserved fixed-height status strip for loading skeletons so
   *   promoting from initial load to cold-start waking causes 0px vertical reflow.
   * - `"slot"`: ultra-compact fixed-height inline notice for tight pre-reserved
   *   grid tracks (such as `/seasons` direct entry).
   * - `"inline"`: single-line fixed-footprint pill for shelf headers so secondary
   *   shelves keep wake feedback without stacking banners or shifting headings.
   */
  variant?: "banner" | "bar" | "slot" | "inline";
  initialLabel?: string;
}

/**
 * Compact inline notice shown inside loading skeletons or personalized slots.
 * Prefer `variant="bar"` on dedicated loading skeletons and `variant="slot"`
 * inside fixed CSS grid slots so promoting to cold-start causes zero reflow.
 */
export function HouseWakeNotice({
  active = true,
  subject = "the archive",
  thresholds = DEFAULT_COLD_START_THRESHOLDS,
  variant = "banner",
  initialLabel,
}: HouseWakeNoticeProps) {
  if (!active) return null;
  return (
    <ActiveHouseWakeNotice
      subject={subject}
      thresholds={thresholds}
      variant={variant}
      initialLabel={initialLabel}
    />
  );
}

function ActiveHouseWakeNotice({
  subject,
  thresholds,
  variant,
  initialLabel,
}: {
  subject: string;
  thresholds: ColdStartThresholds;
  variant: "banner" | "bar" | "slot" | "inline";
  initialLabel?: string;
}) {
  const stage = useColdStartStage(true, thresholds);
  const isWaking = stage !== "initial";
  const isExtended = stage === "extended";

  if (variant === "inline") {
    const initialInlineLabel = initialLabel ?? "Loading…";
    const wakingInlineLabel = "Waking The House…";
    const extendedInlineLabel = "Almost ready…";
    const activeInlineLabel = isExtended
      ? extendedInlineLabel
      : isWaking
        ? wakingInlineLabel
        : initialInlineLabel;
    const reserveInlineLabels = isExtended
      ? [initialInlineLabel, wakingInlineLabel]
      : isWaking
        ? [initialInlineLabel, extendedInlineLabel]
        : [wakingInlineLabel, extendedInlineLabel];
    const srContext = isExtended
      ? `Still opening the doors after quiet hours — ${subject} will appear automatically.`
      : isWaking
        ? `The House rests between visits. Bringing ${subject} online (~15s).`
        : undefined;

    return (
      <span
        className={isWaking ? `${styles.inlinePill} ${styles.inlinePillWaking}` : styles.inlinePill}
        role="status"
        aria-live="polite"
        title={srContext}
        data-testid={isWaking ? "house-wake-notice" : "house-inline-status"}
        data-wait-stage={stage}
      >
        <HouseWakeEmblem size="sm" stage={stage} />
        <span
          className={styles.inlinePillLabelSlot}
          data-reserve-a={reserveInlineLabels[0]}
          data-reserve-b={reserveInlineLabels[1]}
        >
          <span className={styles.inlinePillLabel}>{activeInlineLabel}</span>
        </span>
        {srContext ? <span className={styles.srOnly}>{srContext}</span> : null}
      </span>
    );
  }

  if (variant === "slot") {
    return (
      <div
        className={styles.slotNotice}
        role="status"
        aria-live="polite"
        data-testid={isWaking ? "house-wake-notice" : "house-slot-status"}
        data-wait-stage={stage}
      >
        <HouseWakeEmblem size="sm" stage={stage} />
        <div className={styles.slotCopy}>
          <span className={styles.slotTitle}>
            {isExtended
              ? "Almost ready…"
              : isWaking
                ? "Waking The House…"
                : initialLabel ?? `Loading ${subject}…`}
          </span>
          <span className={styles.slotDetail}>
            {isExtended
              ? `Still opening the doors — ${subject} will appear shortly.`
              : isWaking
                ? `Bringing ${subject} online (~15s).`
                : `Checking your account for this season.`}
          </span>
        </div>
      </div>
    );
  }

  if (variant === "bar") {
    const initialBarTitle = initialLabel ?? `Loading ${subject}…`;
    const wakingBarTitle = "Waking The House…";
    const extendedBarTitle = "Almost ready…";
    const initialBarDetail = "Preparing the room.";
    const wakingBarDetail = `The House rests between visits. Bringing ${subject} online (~15s).`;
    const extendedBarDetail = `Still opening the doors after quiet hours — ${subject} will appear automatically.`;
    const activeBarTitle = isExtended ? extendedBarTitle : isWaking ? wakingBarTitle : initialBarTitle;
    const activeBarDetail = isExtended ? extendedBarDetail : isWaking ? wakingBarDetail : initialBarDetail;
    const reserveBarTitles = isExtended
      ? [initialBarTitle, wakingBarTitle]
      : isWaking
        ? [initialBarTitle, extendedBarTitle]
        : [wakingBarTitle, extendedBarTitle];
    const reserveBarDetails = isExtended
      ? [initialBarDetail, wakingBarDetail]
      : isWaking
        ? [initialBarDetail, extendedBarDetail]
        : [wakingBarDetail, extendedBarDetail];

    return (
      <div
        className={isWaking ? `${styles.reservedBar} ${styles.reservedBarWaking}` : styles.reservedBar}
        role="status"
        aria-live="polite"
        data-testid={isWaking ? "house-wake-notice" : "house-loading-bar"}
        data-wait-stage={stage}
      >
        <HouseWakeEmblem size="sm" stage={stage} />
        <div className={styles.reservedBarText}>
          <span
            className={styles.reservedBarTitleSlot}
            data-reserve-a={reserveBarTitles[0]}
            data-reserve-b={reserveBarTitles[1]}
          >
            <span className={styles.reservedBarTitle}>{activeBarTitle}</span>
          </span>
          <span
            className={styles.reservedBarDetailSlot}
            data-reserve-a={reserveBarDetails[0]}
            data-reserve-b={reserveBarDetails[1]}
          >
            <span className={styles.reservedBarDetail}>{activeBarDetail}</span>
          </span>
        </div>
        {isWaking ? (
          <span className={styles.wakeBadge}>
            <span className={styles.wakeDot} aria-hidden="true" />
            Cold start
          </span>
        ) : (
          <span className={styles.wakeBadgeReserve} aria-hidden="true" data-reserve="Cold start" />
        )}
      </div>
    );
  }

  if (!isWaking) return null;

  return (
    <div
      className={styles.inlineNotice}
      role="status"
      aria-live="polite"
      data-testid="house-wake-notice"
      data-wait-stage={stage}
    >
      <div className={styles.inlineRow}>
        <HouseWakeEmblem size="sm" stage={stage} />
        <div className={styles.inlineBody}>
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
        </div>
      </div>
    </div>
  );
}

export interface HouseActionWakeStatusProps {
  active: boolean;
  steps: readonly [string, string, string];
  initialTitle: string;
  initialDetail: string;
  wakingTitle?: string;
  wakingDetail?: string;
  extendedTitle?: string;
  extendedDetail?: string;
  thresholds?: ColdStartThresholds;
  /**
   * Compact single-band treatment (~72px) for tight auth modals where the status
   * bar shares a fixed-height dock with Cloudflare Turnstile and errors.
   */
  compact?: boolean;
  /**
   * Keeps a geometry-matched CSS Grid slot mounted while `active` is false so
   * toggling between idle/error and in-flight saving produces 0px layout shift.
   */
  reserveSpace?: boolean;
  /** Optional idle or error content rendered inside the reserved slot when inactive. */
  idleContent?: ReactNode;
}

/**
 * Classy compact multi-step activity panel for in-flight account creation,
 * public-profile setup, and handle/display-name edits. Keeps a stable footprint
 * across `initial -> waking -> extended` and promotes immediately when Aurora
 * reports `database_waking`.
 */
export function HouseActionWakeStatus({
  active,
  steps,
  initialTitle,
  initialDetail,
  wakingTitle = "Waking The House…",
  wakingDetail = "The House rests between visits. Waking the ledger — usually ready in about 15 seconds.",
  extendedTitle = "Almost ready…",
  extendedDetail = "Still opening the doors after quiet hours. This will finish automatically once online.",
  thresholds = DEFAULT_COLD_START_THRESHOLDS,
  compact = false,
  reserveSpace = false,
  idleContent,
}: HouseActionWakeStatusProps) {
  const activeCard = active ? (
    <ActiveHouseActionWakeStatus
      steps={steps}
      initialTitle={initialTitle}
      initialDetail={initialDetail}
      wakingTitle={wakingTitle}
      wakingDetail={wakingDetail}
      extendedTitle={extendedTitle}
      extendedDetail={extendedDetail}
      thresholds={thresholds}
      compact={compact}
    />
  ) : null;

  if (!reserveSpace) {
    return activeCard;
  }

  return (
    <div
      className={styles.actionWakeReservedSlot}
      data-testid="house-action-wake-slot"
      data-active={active ? "true" : "false"}
      data-compact={compact ? "true" : "false"}
    >
      <div
        className={`${styles.actionWakeCard} ${compact ? styles.actionWakeCardCompact : ""} ${styles.actionWakeReserveGhost}`}
        aria-hidden="true"
      >
        <div className={compact ? styles.actionWakeCompactLayout : styles.actionWakeLayout}>
          <HouseWakeEmblem size="sm" stage="initial" />
          <div className={styles.actionWakeBody}>
            <div className={styles.actionWakeTop}>
              <span
                className={styles.actionWakeTitleSlot}
                data-reserve-a={wakingTitle}
                data-reserve-b={extendedTitle}
              >
                <span className={styles.actionWakeTitle}>{initialTitle}</span>
              </span>
              <span className={styles.wakeBadgeReserve} data-reserve="Cold start" />
            </div>
            <div
              className={styles.actionWakeDetailSlot}
              data-reserve-a={wakingDetail}
              data-reserve-b={extendedDetail}
            >
              <p className={styles.actionWakeDetail}>{initialDetail}</p>
            </div>
            {!compact && (
              <div className={styles.actionWakeCadence}>
                <HouseWakeCadence stage="initial" labels={steps} />
              </div>
            )}
          </div>
        </div>
      </div>
      {activeCard ?? (idleContent ? <div className="min-w-0">{idleContent}</div> : null)}
    </div>
  );
}

function ActiveHouseActionWakeStatus({
  steps,
  initialTitle,
  initialDetail,
  wakingTitle,
  wakingDetail,
  extendedTitle,
  extendedDetail,
  thresholds,
  compact,
}: Omit<HouseActionWakeStatusProps, "active" | "reserveSpace" | "idleContent"> & {
  wakingTitle: string;
  wakingDetail: string;
  extendedTitle: string;
  extendedDetail: string;
  thresholds: ColdStartThresholds;
  compact: boolean;
}) {
  const stage = useColdStartStage(true, thresholds);
  const isWaking = stage !== "initial";
  const isExtended = stage === "extended";
  const title = isExtended ? extendedTitle : isWaking ? wakingTitle : initialTitle;
  const detail = isExtended ? extendedDetail : isWaking ? wakingDetail : initialDetail;
  const reserveTitles = isExtended
    ? [initialTitle, wakingTitle]
    : isWaking
      ? [initialTitle, extendedTitle]
      : [wakingTitle, extendedTitle];
  const reserveDetails = isExtended
    ? [initialDetail, wakingDetail]
    : isWaking
      ? [initialDetail, extendedDetail]
      : [wakingDetail, extendedDetail];

  return (
    <div
      className={`${styles.actionWakeCard} ${compact ? styles.actionWakeCardCompact : ""} ${isWaking ? styles.actionWakeCardWaking : ""}`}
      role="status"
      aria-live="polite"
      aria-busy="true"
      data-testid="house-action-wake-status"
      data-wait-stage={stage}
      data-compact={compact ? "true" : "false"}
    >
      <div className={compact ? styles.actionWakeCompactLayout : styles.actionWakeLayout}>
        <HouseWakeEmblem size="sm" stage={stage} />
        <div className={styles.actionWakeBody}>
          <div className={styles.actionWakeTop}>
            <span
              className={styles.actionWakeTitleSlot}
              data-reserve-a={reserveTitles[0]}
              data-reserve-b={reserveTitles[1]}
            >
              <span className={styles.actionWakeTitle}>{title}</span>
            </span>
            {isWaking ? (
              <span className={styles.wakeBadge}>
                <span className={styles.wakeDot} aria-hidden="true" />
                Cold start
              </span>
            ) : (
              <span className={styles.wakeBadgeReserve} aria-hidden="true" data-reserve="Cold start" />
            )}
          </div>
          <div
            className={styles.actionWakeDetailSlot}
            data-reserve-a={reserveDetails[0]}
            data-reserve-b={reserveDetails[1]}
          >
            <p className={styles.actionWakeDetail}>{detail}</p>
          </div>
          {!compact && (
            <div className={styles.actionWakeCadence}>
              <HouseWakeCadence stage={stage} labels={steps} />
            </div>
          )}
        </div>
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
