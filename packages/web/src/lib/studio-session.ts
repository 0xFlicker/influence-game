import {
  MILLICREDITS_PER_CREDIT,
  STUDIO_SESSION_ID_HEADER,
  decodeStudioSessionSpendSummary,
  emptyStudioSessionSpendSummary,
  isValidStudioSessionId,
  type StudioSessionSpendSummary,
} from "@influence/engine/credit-metering";

export const STUDIO_SESSION_ID_STORAGE_KEY = "house.studio.session-id.v1";
export const STUDIO_SESSION_WARNING_STORAGE_KEY = "house.studio.session-warning-credits.v1";

export interface StudioSessionSpendSnapshot {
  readonly sessionId: string;
  readonly summary: StudioSessionSpendSummary;
  readonly warningCredits: number | null;
  readonly lastUpdatedAt: number | null;
}

const STUDIO_READ_PATH_PREFIXES = [
  "/api/admin/production/tasks",
  "/api/admin/production/session-spend",
] as const;

const STUDIO_MUTATION_PATH_PREFIXES = [
  "/api/admin/production/",
  "/api/admin/renders",
  "/api/admin/games/",
  "/api/admin/werewolf/",
  "/api/games/",
] as const;

let cachedSessionId: string | null = null;
let cachedSummary: StudioSessionSpendSummary | null = null;
let cachedWarningCredits: number | null | undefined = undefined;
let cachedLastUpdatedAt: number | null = null;
let cachedSnapshot: StudioSessionSpendSnapshot | null = null;
const listeners = new Set<() => void>();

function readSessionStorage(key: string): string | null {
  try {
    if (typeof window === "undefined" || typeof window.sessionStorage === "undefined") {
      return null;
    }
    return window.sessionStorage.getItem(key);
  } catch {
    return null;
  }
}

function writeSessionStorage(key: string, value: string): void {
  try {
    if (typeof window === "undefined" || typeof window.sessionStorage === "undefined") {
      return;
    }
    window.sessionStorage.setItem(key, value);
  } catch {
    // Ignore storage quota / privacy-mode errors; in-memory session ID still holds.
  }
}

function readLocalStorage(key: string): string | null {
  try {
    if (typeof window === "undefined" || typeof window.localStorage === "undefined") {
      return null;
    }
    return window.localStorage.getItem(key);
  } catch {
    return null;
  }
}

function writeLocalStorage(key: string, value: string | null): void {
  try {
    if (typeof window === "undefined" || typeof window.localStorage === "undefined") {
      return;
    }
    if (value === null) window.localStorage.removeItem(key);
    else window.localStorage.setItem(key, value);
  } catch {
    // Ignore storage quota / privacy-mode errors.
  }
}

function parseWarningCredits(raw: string | null): number | null {
  if (!raw) return null;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed <= 0) return null;
  return parsed;
}

function emit(): void {
  cachedSnapshot = null;
  for (const listener of listeners) {
    listener();
  }
}

/**
 * Returns the active browser-tab Studio Session UUID (persisted in sessionStorage).
 * Generates a strict RFC 4122/9562 UUID on first access.
 */
export function getStudioSessionId(): string {
  const stored = readSessionStorage(STUDIO_SESSION_ID_STORAGE_KEY);
  if (stored && isValidStudioSessionId(stored)) {
    if (cachedSessionId !== stored) {
      cachedSessionId = stored;
      if (cachedSummary && cachedSummary.sessionId !== stored) {
        cachedSummary = emptyStudioSessionSpendSummary(stored);
        cachedLastUpdatedAt = null;
      }
      cachedSnapshot = null;
    }
    return stored;
  }
  if (cachedSessionId && isValidStudioSessionId(cachedSessionId)) {
    writeSessionStorage(STUDIO_SESSION_ID_STORAGE_KEY, cachedSessionId);
    return cachedSessionId;
  }
  const next = crypto.randomUUID();
  cachedSessionId = next;
  cachedSummary = emptyStudioSessionSpendSummary(next);
  cachedLastUpdatedAt = null;
  cachedSnapshot = null;
  writeSessionStorage(STUDIO_SESSION_ID_STORAGE_KEY, next);
  return next;
}

/**
 * Rotates the browser-tab Studio Session UUID and clears the cached spend summary immediately.
 */
export function resetStudioSessionId(): string {
  const next = crypto.randomUUID();
  cachedSessionId = next;
  cachedSummary = emptyStudioSessionSpendSummary(next);
  cachedLastUpdatedAt = null;
  writeSessionStorage(STUDIO_SESSION_ID_STORAGE_KEY, next);
  emit();
  return next;
}

export function getStudioSpendWarningCredits(): number | null {
  if (cachedWarningCredits !== undefined) return cachedWarningCredits;
  const parsed = parseWarningCredits(readLocalStorage(STUDIO_SESSION_WARNING_STORAGE_KEY));
  cachedWarningCredits = parsed;
  return parsed;
}

export function setStudioSpendWarningCredits(credits: number | null): void {
  const normalized =
    credits !== null && Number.isFinite(credits) && credits > 0
      ? Math.round(credits * 100) / 100
      : null;
  cachedWarningCredits = normalized;
  writeLocalStorage(
    STUDIO_SESSION_WARNING_STORAGE_KEY,
    normalized === null ? null : String(normalized),
  );
  emit();
}

export function studioSpendExceedsWarningThreshold(
  summary: Pick<StudioSessionSpendSummary, "settledMillicredits" | "heldMillicredits">,
  warningCredits: number | null,
): boolean {
  if (warningCredits === null || !Number.isFinite(warningCredits) || warningCredits <= 0) {
    return false;
  }
  const totalMillicredits = summary.settledMillicredits + summary.heldMillicredits;
  return totalMillicredits >= warningCredits * MILLICREDITS_PER_CREDIT;
}

export function studioSessionHeaders(sessionId?: string): Record<string, string> {
  return {
    [STUDIO_SESSION_ID_HEADER]: sessionId ?? getStudioSessionId(),
  };
}

function pathnameOf(url: string): string {
  const queryStart = url.indexOf("?");
  return queryStart >= 0 ? url.slice(0, queryStart) : url;
}

export function isStudioSessionReadUrl(url: string): boolean {
  const path = pathnameOf(url);
  return STUDIO_READ_PATH_PREFIXES.some((prefix) => path === prefix || path.startsWith(`${prefix}/`));
}

export function isStudioSessionMutationUrl(url: string): boolean {
  const path = pathnameOf(url);
  return STUDIO_MUTATION_PATH_PREFIXES.some((prefix) => path === prefix || path.startsWith(prefix));
}

export function buildStudioSessionSpendUrl(sessionId: string): string {
  return `/api/admin/production/session-spend?sessionId=${encodeURIComponent(sessionId)}`;
}

export function subscribeStudioSessionSpend(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function getStudioSessionSpendSnapshot(): StudioSessionSpendSnapshot {
  const sessionId = getStudioSessionId();
  const warningCredits = getStudioSpendWarningCredits();
  if (
    cachedSnapshot &&
    cachedSnapshot.sessionId === sessionId &&
    cachedSnapshot.warningCredits === warningCredits
  ) {
    return cachedSnapshot;
  }
  const summary =
    cachedSummary && cachedSummary.sessionId === sessionId
      ? cachedSummary
      : emptyStudioSessionSpendSummary(sessionId);
  cachedSummary = summary;
  cachedSnapshot = {
    sessionId,
    summary,
    warningCredits,
    lastUpdatedAt: cachedLastUpdatedAt,
  };
  return cachedSnapshot;
}

/**
 * Updates the cached session spend summary when it belongs to the currently active Studio session.
 * Stale responses from before a Reset are ignored cleanly.
 */
export function updateStudioSessionSpend(summary: StudioSessionSpendSummary): boolean {
  const activeId = getStudioSessionId();
  if (summary.sessionId !== activeId) {
    return false;
  }
  cachedSummary = summary;
  cachedLastUpdatedAt = Date.now();
  emit();
  return true;
}

/**
 * Extracts and ingests a piggybacked `sessionSpend` payload from any Studio mutation or task poll response.
 * Never throws on unrelated or malformed payloads so Studio workflows stay resilient.
 */
export function ingestStudioSessionSpend(
  payload: unknown,
  options?: { allowDirect?: boolean },
): StudioSessionSpendSummary | null {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return null;
  }
  const record = payload as Record<string, unknown>;
  const candidate = Object.hasOwn(record, "sessionSpend")
    ? record.sessionSpend
    : options?.allowDirect
      ? record
      : undefined;
  if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) {
    return null;
  }
  try {
    const decoded = decodeStudioSessionSpendSummary(candidate);
    updateStudioSessionSpend(decoded);
    return decoded;
  } catch {
    return null;
  }
}

export async function fetchStudioSessionSpend(
  read: <T>(url: string, signal?: AbortSignal) => Promise<T>,
  sessionId: string,
  signal?: AbortSignal,
): Promise<StudioSessionSpendSummary> {
  const url = buildStudioSessionSpendUrl(sessionId);
  const raw = await read<unknown>(url, signal);
  const decoded = decodeStudioSessionSpendSummary(raw);
  if (!signal?.aborted) {
    updateStudioSessionSpend(decoded);
  }
  return decoded;
}

/** Test-only helper to reset module-level session spend caches cleanly between isolated test cases. */
export function resetStudioSessionStateForTests(): void {
  cachedSessionId = null;
  cachedSummary = null;
  cachedWarningCredits = undefined;
  cachedLastUpdatedAt = null;
  cachedSnapshot = null;
  listeners.clear();
}
