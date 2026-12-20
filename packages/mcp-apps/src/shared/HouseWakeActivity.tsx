import { useEffect, useState } from "react";

export type HouseWakeStage = "initial" | "waking" | "extended";

export interface HouseWakeThresholds {
  wakingMs: number;
  extendedMs: number;
}

export const DEFAULT_HOUSE_WAKE_THRESHOLDS: HouseWakeThresholds = {
  wakingMs: 3_000,
  extendedMs: 11_000,
};

const WAKE_BEATS: ReadonlyArray<{ id: HouseWakeStage; label: string }> = [
  { id: "initial", label: "Opening" },
  { id: "waking", label: "Waking" },
  { id: "extended", label: "Setting room" },
];

const STAGE_ORDER: Record<HouseWakeStage, number> = {
  initial: 0,
  waking: 1,
  extended: 2,
};

function beatState(beat: HouseWakeStage, current: HouseWakeStage): "done" | "active" | "pending" {
  if (STAGE_ORDER[beat] < STAGE_ORDER[current]) return "done";
  if (STAGE_ORDER[beat] === STAGE_ORDER[current]) return "active";
  return "pending";
}

export function useHouseWakeStage(
  active: boolean,
  thresholds: HouseWakeThresholds = DEFAULT_HOUSE_WAKE_THRESHOLDS,
): HouseWakeStage {
  const cycleKey = `${active}:${thresholds.wakingMs}:${thresholds.extendedMs}`;
  const [prevCycleKey, setPrevCycleKey] = useState(cycleKey);
  const [stage, setStage] = useState<HouseWakeStage>("initial");

  if (cycleKey !== prevCycleKey) {
    setPrevCycleKey(cycleKey);
    if (stage !== "initial") {
      setStage("initial");
    }
  }

  useEffect(() => {
    if (!active) return;

    const wakingTimer = globalThis.setTimeout(() => {
      setStage(prev => (prev === "initial" ? "waking" : prev));
    }, thresholds.wakingMs);

    const extendedTimer = globalThis.setTimeout(() => {
      setStage("extended");
    }, thresholds.extendedMs);

    return () => {
      globalThis.clearTimeout(wakingTimer);
      globalThis.clearTimeout(extendedTimer);
    };
  }, [active, thresholds.wakingMs, thresholds.extendedMs]);

  return active ? stage : "initial";
}

export function HouseWakeEmblem({
  size = "md",
  stage = "initial",
}: {
  size?: "sm" | "md";
  stage?: HouseWakeStage;
}) {
  const isSmall = size === "sm";
  return (
    <span
      className={isSmall ? "house-wake-emblem house-wake-emblem-sm" : "house-wake-emblem"}
      data-stage={stage}
      aria-hidden="true"
    >
      <svg viewBox="0 0 56 56" fill="none" className="house-wake-svg" focusable="false">
        <g className="house-wake-ring-outer">
          <circle
            cx="28"
            cy="28"
            r="24"
            className="house-wake-ring-track"
            strokeWidth={isSmall ? "2.4" : "1.5"}
          />
          <path
            d="M 28 4 A 24 24 0 0 1 52 28"
            className="house-wake-ring-arc"
            strokeWidth={isSmall ? "2.8" : "2"}
            strokeLinecap="round"
          />
          <path
            d="M 28 52 A 24 24 0 0 1 9.5 43.4"
            className="house-wake-ring-arc-soft"
            strokeWidth={isSmall ? "2.2" : "1.4"}
            strokeLinecap="round"
          />
        </g>

        <g className="house-wake-ring-inner">
          <polygon
            points="28,11 40,16 45,28 40,40 28,45 16,40 11,28 16,16"
            className="house-wake-crest"
            strokeWidth={isSmall ? "2" : "1.3"}
            strokeLinejoin="round"
          />
        </g>

        <circle cx="28" cy="11" r={isSmall ? "2.8" : "2.2"} className="house-wake-point house-wake-point-1" />
        <circle cx="45" cy="28" r={isSmall ? "2.8" : "2.2"} className="house-wake-point house-wake-point-2" />
        <circle cx="28" cy="45" r={isSmall ? "2.8" : "2.2"} className="house-wake-point house-wake-point-3" />
        <circle cx="11" cy="28" r={isSmall ? "2.8" : "2.2"} className="house-wake-point house-wake-point-4" />

        <path d="M 28 19 L 34 28 L 28 37 L 22 28 Z" className="house-wake-core" />
        <circle cx="28" cy="28" r={isSmall ? "2.5" : "2.1"} className="house-wake-spark" />
      </svg>
    </span>
  );
}

export interface HouseWakeActivityProps {
  label: string;
  variant: "panel" | "inline";
  active?: boolean;
  thresholds?: HouseWakeThresholds;
  initialSubtext?: string;
  wakingTitle?: string;
  wakingSubtext?: string;
  extendedTitle?: string;
  extendedSubtext?: string;
}

/**
 * Staged activity indicator cohesive with The House cold-start wake UX.
 * Starts calm with the active action label, then escalates to cold-start
 * messaging when a first load after idle takes longer than a few seconds.
 */
export function HouseWakeActivity({
  label,
  variant,
  active = true,
  thresholds = DEFAULT_HOUSE_WAKE_THRESHOLDS,
  initialSubtext = "Opening the chamber and syncing live House data.",
  wakingTitle = "Waking The House…",
  wakingSubtext = "First load after idle takes ~10–15s while The House comes back online.",
  extendedTitle = "Almost ready…",
  extendedSubtext = "Still opening the doors after idle — your view will appear automatically.",
}: HouseWakeActivityProps) {
  const stage = useHouseWakeStage(active, thresholds);
  if (!active) return null;

  const isWaking = stage !== "initial";
  const isExtended = stage === "extended";
  const title = isExtended ? extendedTitle : isWaking ? wakingTitle : label;
  const subtext = isExtended
    ? extendedSubtext
    : isWaking
      ? wakingSubtext
      : variant === "panel"
        ? initialSubtext
        : null;

  if (variant === "inline") {
    return (
      <div
        className={`house-wake-inline${isWaking ? " house-wake-waking" : ""}`}
        role="status"
        aria-live="polite"
        aria-busy="true"
        data-testid="house-mcp-loading"
        data-wake-variant="inline"
        data-wake-stage={stage}
      >
        <HouseWakeEmblem size="sm" stage={stage} />
        <div className="house-wake-inline-copy">
          <span className="house-wake-inline-title">{title}</span>
          {subtext ? <span className="house-wake-inline-subtext">{subtext}</span> : null}
        </div>
        {isWaking ? (
          <span className="house-wake-badge">
            <span className="house-wake-dot" aria-hidden="true" />
            Cold start
          </span>
        ) : null}
      </div>
    );
  }

  return (
    <div
      className={`house-wake-panel${isWaking ? " house-wake-waking" : ""}`}
      role="status"
      aria-live="polite"
      aria-busy="true"
      data-testid="house-mcp-loading"
      data-wake-variant="panel"
      data-wake-stage={stage}
    >
      <div className="house-wake-panel-layout">
        <HouseWakeEmblem size="md" stage={stage} />
        <div className="house-wake-panel-body">
          <div className="house-wake-panel-top">
            <span className="brand-mark">The House</span>
            {isWaking ? (
              <span className="house-wake-badge">
                <span className="house-wake-dot" aria-hidden="true" />
                Cold start
              </span>
            ) : null}
          </div>
          <p className="house-wake-title">{title}</p>
          {subtext ? <p className="house-wake-subtext">{subtext}</p> : null}
          <ol className="house-wake-cadence" aria-hidden="true">
            {WAKE_BEATS.map(beat => (
              <li
                key={beat.id}
                className="house-wake-cadence-item"
                data-state={beatState(beat.id, stage)}
              >
                <span className="house-wake-cadence-diamond" />
                <span>{beat.label}</span>
              </li>
            ))}
          </ol>
        </div>
      </div>
    </div>
  );
}
