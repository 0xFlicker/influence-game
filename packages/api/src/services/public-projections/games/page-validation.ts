import { isOrdinaryGameKind } from "@influence/engine/game-availability";
import type { PublicGamesPageResult } from "../../../routes/public-games-page.js";
import type { PublicGamesOverviewSnapshot } from "../snapshots.js";
import type { PublicGamesCollectionSnapshot } from "./collections.js";

// A page containing a retired kind must be rebuilt as a whole. Removing its rows
// after pagination would return the wrong limits and continuation cursor.
export function isPublicSummary(kind: unknown, summary: unknown): boolean {
  return isOrdinaryGameKind(kind)
    && summary !== null && typeof summary === "object"
    && (!("gameKind" in summary) || summary.gameKind === kind);
}

function isPublicGamesPage(page: unknown): page is PublicGamesPageResult {
  return page !== null && typeof page === "object" && "items" in page
    && Array.isArray(page.items)
    && page.items.every((item) => isPublicSummary(item?.kind, item?.game));
}

export function isGamesCollectionSnapshot(value: unknown): value is PublicGamesCollectionSnapshot {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const r = value as Record<string, unknown>;
  return (
    r.schemaVersion === 1
    && typeof r.collectionKey === "string"
    && isPublicGamesPage(r.page)
  );
}

export function isGamesOverviewSnapshot(value: unknown): value is PublicGamesOverviewSnapshot {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const r = value as Record<string, unknown>;
  return (
    r.schemaVersion === 1
    && Array.isArray(r.seasons)
    && r.pages !== null && typeof r.pages === "object" && !Array.isArray(r.pages)
    && Object.entries(r.pages).every(([query, page]) => {
      const kind = new URLSearchParams(query).get("kind");
      return (kind === "all" || isOrdinaryGameKind(kind)) && isPublicGamesPage(page);
    })
  );
}
