import { projectPlayerCurrentSeason } from "../../public-player-profile.js";
import type { PublicSeasonBundleSnapshot, PublicSeasonsIndexSnapshot } from "../snapshots.js";
import type { PublicPlayerProfileSnapshot } from "./contracts.js";
import { assertPublicPlayerProfileSnapshot } from "./validation.js";

export function isSeasonDefaultBundleSnapshot(value: unknown): value is PublicSeasonBundleSnapshot {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  if (
    record.schemaVersion !== 2
    || typeof record.generatedAt !== "string"
    || !Array.isArray(record.seasons)
  ) {
    return false;
  }
  if (record.dashboard === null) return true;
  if (!record.dashboard || typeof record.dashboard !== "object" || Array.isArray(record.dashboard)) {
    return false;
  }
  const dashboard = record.dashboard as Record<string, unknown>;
  return (
    Boolean(dashboard.season && typeof dashboard.season === "object" && !Array.isArray(dashboard.season))
    && Array.isArray(dashboard.architectStandings)
  );
}

function expectedCurrentSeasonFromSeasons(
  seasons: PublicSeasonsIndexSnapshot["seasons"],
): { slug: string; name: string; status: "active" | "closing" | "final" } | null {
  const selected =
    seasons.find((s) => s.status === "active")
    ?? seasons.find((s) => s.status === "closing")
    ?? seasons.find((s) => s.status === "final")
    ?? null;
  if (!selected) return null;
  return {
    slug: selected.slug,
    name: selected.name,
    status: selected.status,
  };
}

function isPlayerSnapshotStaleForSeasonIndex(
  snapshot: PublicPlayerProfileSnapshot,
  seasonsIndex: PublicSeasonsIndexSnapshot | null,
): boolean {
  if (!seasonsIndex) return false;
  const expected = expectedCurrentSeasonFromSeasons(seasonsIndex.seasons);
  const actual = snapshot.profile.currentSeason?.season ?? null;
  if (expected === null && actual === null) return false;
  if (expected === null || actual === null) return true;
  return (
    expected.slug !== actual.slug
    || expected.name !== actual.name
    || expected.status !== actual.status
  );
}

export function resolvePlayerSnapshotWithSeasonFreshness(
  cached: PublicPlayerProfileSnapshot,
  defaultBundle: PublicSeasonBundleSnapshot | null,
  seasonsIndex: PublicSeasonsIndexSnapshot | null,
): { status: "hit"; snapshot: PublicPlayerProfileSnapshot } | { status: "stale" } {
  if (defaultBundle) {
    const expectedSeason = expectedCurrentSeasonFromSeasons(defaultBundle.seasons);
    const bundleDashboard =
      expectedSeason
      && defaultBundle.dashboard
      && defaultBundle.dashboard.season.slug === expectedSeason.slug
      && defaultBundle.dashboard.season.status === expectedSeason.status
        ? defaultBundle.dashboard
        : null;

    if (expectedSeason && !bundleDashboard) {
      return { status: "stale" };
    }

    const projectedCurrentSeason = projectPlayerCurrentSeason(cached.publicId, bundleDashboard);
    if (
      JSON.stringify(cached.profile.currentSeason) === JSON.stringify(projectedCurrentSeason)
    ) {
      return { status: "hit", snapshot: cached };
    }

    const bundleMs = Date.parse(defaultBundle.generatedAt);
    const cachedMs = Date.parse(cached.generatedAt);
    if (Number.isFinite(bundleMs) && Number.isFinite(cachedMs) && bundleMs >= cachedMs) {
      const overlaid: PublicPlayerProfileSnapshot = {
        ...cached,
        profile: {
          ...cached.profile,
          currentSeason: projectedCurrentSeason,
        },
      };
      try {
        assertPublicPlayerProfileSnapshot(overlaid);
        return { status: "hit", snapshot: overlaid };
      } catch {
        return { status: "stale" };
      }
    }

    return { status: "stale" };
  }

  if (isPlayerSnapshotStaleForSeasonIndex(cached, seasonsIndex)) {
    return { status: "stale" };
  }
  return { status: "hit", snapshot: cached };
}
