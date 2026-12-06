"use client";

import { useSyncExternalStore } from "react";

export type HouseWakePhase = "idle" | "loading" | "waking" | "extended";

export interface HouseWakeSnapshot {
  phase: HouseWakePhase;
  waking: boolean;
  explicitWaking: boolean;
  inFlightCount: number;
}

export const DEFAULT_HOUSE_WAKE_THRESHOLD_MS = 2_500;
export const DEFAULT_HOUSE_EXTENDED_WAKE_THRESHOLD_MS = 10_000;

const ZERO_DB_PATHS = new Set([
  "/",
  "/health",
  "/api/health",
  "/api/config",
  "/api/wake-status",
  "/runtime-config",
  "/analytics-region",
]);

const SERVER_SNAPSHOT: HouseWakeSnapshot = Object.freeze({
  phase: "idle",
  waking: false,
  explicitWaking: false,
  inFlightCount: 0,
});

let wakingThresholdMs = DEFAULT_HOUSE_WAKE_THRESHOLD_MS;
let extendedThresholdMs = DEFAULT_HOUSE_EXTENDED_WAKE_THRESHOLD_MS;

let inFlightCount = 0;
let explicitWaking = false;
let phase: HouseWakePhase = "idle";
let wakingTimer: ReturnType<typeof setTimeout> | null = null;
let extendedTimer: ReturnType<typeof setTimeout> | null = null;
let snapshot: HouseWakeSnapshot = SERVER_SNAPSHOT;
const listeners = new Set<() => void>();

function normalizePath(pathOrUrl?: string): string {
  if (!pathOrUrl) return "";
  try {
    return new URL(pathOrUrl, "http://house.local").pathname;
  } catch {
    return pathOrUrl.split("?")[0] ?? "";
  }
}

function isZeroDbPath(pathOrUrl?: string): boolean {
  return ZERO_DB_PATHS.has(normalizePath(pathOrUrl));
}

function clearTimers(): void {
  if (wakingTimer !== null) {
    clearTimeout(wakingTimer);
    wakingTimer = null;
  }
  if (extendedTimer !== null) {
    clearTimeout(extendedTimer);
    extendedTimer = null;
  }
}

function emit(): void {
  const next: HouseWakeSnapshot = {
    phase,
    waking: phase === "waking" || phase === "extended" || explicitWaking,
    explicitWaking,
    inFlightCount,
  };
  if (
    snapshot.phase === next.phase
    && snapshot.waking === next.waking
    && snapshot.explicitWaking === next.explicitWaking
    && snapshot.inFlightCount === next.inFlightCount
  ) {
    return;
  }
  snapshot = Object.freeze(next);
  for (const listener of listeners) {
    listener();
  }
}

function scheduleTimers(): void {
  if (typeof window === "undefined") return;
  if (wakingTimer === null && phase === "loading") {
    wakingTimer = setTimeout(() => {
      wakingTimer = null;
      if (inFlightCount > 0 && phase === "loading") {
        phase = "waking";
        emit();
      }
    }, wakingThresholdMs);
  }
  if (extendedTimer === null && phase !== "extended") {
    extendedTimer = setTimeout(() => {
      extendedTimer = null;
      if (inFlightCount > 0) {
        phase = "extended";
        emit();
      }
    }, extendedThresholdMs);
  }
}

/**
 * Registers an in-flight DB-backed browser API request with the shared cold-start
 * wake tracker. Returns an idempotent completion callback.
 */
export function beginHouseRequest(pathOrUrl?: string): () => void {
  if (typeof window === "undefined" || isZeroDbPath(pathOrUrl)) {
    return () => {};
  }
  inFlightCount += 1;
  if (phase === "idle") {
    phase = explicitWaking ? "waking" : "loading";
  }
  scheduleTimers();
  emit();

  let done = false;
  return () => {
    if (done) return;
    done = true;
    inFlightCount = Math.max(0, inFlightCount - 1);
    if (inFlightCount === 0) {
      clearTimers();
      explicitWaking = false;
      phase = "idle";
    }
    emit();
  };
}

/**
 * Immediately marks the shared wake state as explicitly waking (e.g. when the
 * API returns HTTP 503 `database_waking` or `X-House-Db-State: waking`).
 */
export function markHouseWaking(): void {
  if (typeof window === "undefined") return;
  explicitWaking = true;
  if (phase === "idle" || phase === "loading") {
    phase = "waking";
  }
  if (wakingTimer !== null) {
    clearTimeout(wakingTimer);
    wakingTimer = null;
  }
  if (inFlightCount > 0) {
    scheduleTimers();
  }
  emit();
}

export function getHouseWakeSnapshot(): HouseWakeSnapshot {
  return snapshot;
}

export function subscribeHouseWake(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useHouseWake(): HouseWakeSnapshot {
  return useSyncExternalStore(
    subscribeHouseWake,
    getHouseWakeSnapshot,
    () => SERVER_SNAPSHOT,
  );
}

export function configureHouseWakeThresholdsForTests(thresholds: {
  wakingMs?: number;
  extendedMs?: number;
}): void {
  wakingThresholdMs = thresholds.wakingMs ?? DEFAULT_HOUSE_WAKE_THRESHOLD_MS;
  extendedThresholdMs = thresholds.extendedMs ?? DEFAULT_HOUSE_EXTENDED_WAKE_THRESHOLD_MS;
}

export function resetHouseWakeForTests(): void {
  clearTimers();
  inFlightCount = 0;
  explicitWaking = false;
  phase = "idle";
  wakingThresholdMs = DEFAULT_HOUSE_WAKE_THRESHOLD_MS;
  extendedThresholdMs = DEFAULT_HOUSE_EXTENDED_WAKE_THRESHOLD_MS;
  snapshot = SERVER_SNAPSHOT;
  for (const listener of listeners) {
    listener();
  }
}
