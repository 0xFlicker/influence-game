import { enabledGameKinds } from "@influence/engine/game-availability";
import type { GameStatus } from "../../../db/schema.js";
import {
  type PublicGamesPageResult,
  parsePublicGamesPageQuery,
  InvalidPublicGamesQueryError,
  type PublicGamesPageItem,
} from "../../../routes/public-games-page.js";
import { decodePublicGamesCursor, encodePublicGamesCursor } from "../../public-games-page.js";
import {
  type PublicGamesCatalogSnapshot,
  type PublicCatalogEntry,
  compareNullableIsoDesc,
  compareAscC,
  stripEpisodeNumber,
  type PublicWerewolfListSummary,
  type PublicInfluenceListSummary,
} from "./catalog.js";

export function slicePublicGamesCatalogForPage(
  catalog: PublicGamesCatalogSnapshot,
  searchParams: URLSearchParams,
): PublicGamesPageResult {
  let request: ReturnType<typeof parsePublicGamesPageQuery>;
  let position: ReturnType<typeof decodePublicGamesCursor>;
  try {
    request = parsePublicGamesPageQuery(searchParams);
    position = request.cursor ? decodePublicGamesCursor(request.filter, request.cursor) : null;
    if (request.cursor && !position) throw new Error("Invalid cursor");
  } catch {
    throw new InvalidPublicGamesQueryError();
  }
  const { filter, limit: budget } = request;
  const kinds = new Set(
    enabledGameKinds().filter((kind) => filter.kind === "all" || filter.kind === kind),
  );
  if (kinds.size === 0) return { items: [], nextCursor: null };

  const matched: PublicCatalogEntry[] = [];
  for (const entry of catalog.entries) {
    if (!kinds.has(entry.kind)) continue;
    if (filter.status === "nonwaiting") {
      if (entry.status === "waiting") continue;
    } else if (filter.status !== "all" && entry.status !== filter.status) {
      continue;
    }
    if (filter.collection === "public") {
      if (entry.kind !== "werewolf" && entry.seasonId !== null) continue;
    } else if (filter.collection === "season") {
      if (entry.kind !== "influence" || entry.seasonId !== filter.season) continue;
    }
    if (filter.category === "free") {
      if (entry.kind !== "influence" || entry.seasonId !== null || entry.trackType !== "free") continue;
    } else if (filter.category === "custom") {
      if (
        entry.kind !== "werewolf"
        && !(entry.kind === "influence" && entry.seasonId === null && entry.trackType === "custom")
      ) {
        continue;
      }
    } else if (filter.category.startsWith("season:")) {
      if (entry.kind !== "influence" || entry.seasonId !== filter.category.slice(7)) continue;
    }
    if (filter.excludeSeason && entry.seasonId === filter.excludeSeason) continue;

    if (position) {
      // Exact tuple comparison matching `(rank, sort, id COLLATE "C") < (pos.rank, pos.sort, pos.id)`
      let isStrictlyBefore = false;
      if (entry.rank !== position.rank) {
        isStrictlyBefore = entry.rank < position.rank;
      } else {
        const timeCmp = compareNullableIsoDesc(entry.sortTime, position.time);
        if (timeCmp !== 0) {
          // compareNullableIsoDesc > 0 means entry.sortTime < position.time
          isStrictlyBefore = timeCmp > 0;
        } else {
          isStrictlyBefore = compareAscC(entry.id, position.id) < 0;
        }
      }
      if (!isStrictlyBefore) continue;
    }

    matched.push(entry);
    if (matched.length > budget) break;
  }

  const pageEntries = matched.slice(0, budget);
  const items: PublicGamesPageItem[] = pageEntries.map((entry) =>
    entry.kind === "werewolf"
      ? {
          kind: "werewolf",
          game: stripEpisodeNumber(entry.summary as PublicWerewolfListSummary, false),
        }
      : {
          kind: "influence",
          game: stripEpisodeNumber(entry.summary as PublicInfluenceListSummary, true),
        },
  );
  const last = pageEntries.at(-1);
  const nextCursor = last && matched.length > budget
    ? encodePublicGamesCursor(filter, { rank: last.rank, time: last.sortTime, id: last.id })
    : null;
  return { items, nextCursor };
}

export function slicePublicGamesCatalogForInfluenceList(
  catalog: PublicGamesCatalogSnapshot,
  options: { statuses?: readonly GameStatus[]; limit?: number } = {},
): PublicInfluenceListSummary[] {
  if (!enabledGameKinds().includes("influence")) return [];
  const statusSet = options.statuses ? new Set<string>(options.statuses) : null;
  const filtered = catalog.entries.filter(
    (entry) => entry.kind === "influence" && (!statusSet || statusSet.has(entry.status)),
  );
  if (options.limit !== undefined) {
    const sorted = [...filtered].sort((a, b) => {
      const timeCmp = compareNullableIsoDesc(a.createdSortTime, b.createdSortTime);
      if (timeCmp !== 0) return timeCmp;
      return compareAscC(b.id, a.id);
    });
    return sorted
      .slice(0, options.limit)
      .map((entry) => stripEpisodeNumber(entry.summary as PublicInfluenceListSummary, false));
  }
  return filtered.map((entry) => entry.summary as PublicInfluenceListSummary);
}

export function slicePublicGamesCatalogForWerewolfList(
  catalog: PublicGamesCatalogSnapshot,
  options: { limit?: number } = {},
): PublicWerewolfListSummary[] {
  if (!enabledGameKinds().includes("werewolf")) return [];
  const filtered = catalog.entries.filter((entry) => entry.kind === "werewolf");
  const sorted = [...filtered].sort((a, b) => compareAscC(b.rawCreatedAt, a.rawCreatedAt));
  const sliced = options.limit !== undefined ? sorted.slice(0, options.limit) : sorted;
  return sliced.map((entry) => entry.summary as PublicWerewolfListSummary);
}
