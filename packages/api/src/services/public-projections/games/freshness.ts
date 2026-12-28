import type { PublicGamesPageResult } from "../../../routes/public-games-page.js";
import type { PublicGamesOverviewSnapshot } from "../snapshots.js";
import type { PublicGamesCatalogSnapshot } from "./catalog.js";

export const ACTIVE_INFLUENCE_SUMMARY_MAX_AGE_MS = 15_000;

function isGeneratedAtOlderThan(generatedAt: string | undefined, nowMs: number, maxAgeMs: number): boolean {
  if (!generatedAt) return true;
  const generatedMs = Date.parse(generatedAt);
  if (!Number.isFinite(generatedMs)) return true;
  return nowMs - generatedMs >= maxAgeMs;
}

export function isPublicGamesCatalogStaleForActiveInfluence(
  catalog: PublicGamesCatalogSnapshot,
  nowMs: number,
): boolean {
  const hasActiveInfluence = catalog.entries.some(
    (entry) => entry.kind === "influence" && entry.status === "in_progress",
  );
  if (!hasActiveInfluence) return false;
  return isGeneratedAtOlderThan(catalog.generatedAt, nowMs, ACTIVE_INFLUENCE_SUMMARY_MAX_AGE_MS);
}

export function isPublicGamesPageStaleForActiveInfluence(
  generatedAt: string | undefined,
  page: PublicGamesPageResult,
  nowMs: number,
): boolean {
  const hasActiveInfluence = page.items.some(
    (item) => item.kind === "influence" && item.game.status === "in_progress",
  );
  if (!hasActiveInfluence) return false;
  return isGeneratedAtOlderThan(generatedAt, nowMs, ACTIVE_INFLUENCE_SUMMARY_MAX_AGE_MS);
}

export function isPublicGamesOverviewStaleForActiveInfluence(
  overview: PublicGamesOverviewSnapshot,
  nowMs: number,
): boolean {
  const hasActiveInfluence = Object.values(overview.pages).some((page) =>
    page.items.some((item) => item.kind === "influence" && item.game.status === "in_progress"),
  );
  if (!hasActiveInfluence) return false;
  return isGeneratedAtOlderThan(overview.generatedAt, nowMs, ACTIVE_INFLUENCE_SUMMARY_MAX_AGE_MS);
}
