import type { HouseCutsResponse } from "@influence/engine/house-cuts/publication";
import { fetchServerGameCard, isServerDatabaseWakingError, serverApiFetch, ServerApiError } from "@/lib/server-api";
import { isOrdinaryGameKind } from "@influence/engine/game-availability";
import type { PlayerCardGame } from "@/lib/player-card";
import { decodePagedGamesPage, type PagedGameItem } from "@/lib/paged-games";
import type { EmbedAudience, EmbedGameKind } from "@/lib/embed-contract";
import type { FeaturedEmbedMatch } from "@/components/watch/embed-featured-shell";

export interface FeaturedLoadResult {
  status: "ready" | "empty" | "waking" | "error";
  matches: FeaturedEmbedMatch[];
}

export interface FeaturedLoaderDeps {
  fetchPublicCard: (slug: string) => Promise<PlayerCardGame | null>;
  fetchPublicCompletedByKind: (kind: EmbedGameKind, limit: number) => Promise<PagedGameItem[]>;
  fetchCutsForMatch: (slug: string, audience: EmbedAudience) => Promise<HouseCutsResponse["publication"]>;
}

const defaultDeps: FeaturedLoaderDeps = {
  async fetchPublicCard(slug) {
    try {
      const card = await fetchServerGameCard(slug, AbortSignal.timeout(12_000));
      if (card.visibility !== "public" || card.status !== "completed") return null;
      return card;
    } catch (error) {
      if (error instanceof ServerApiError && [401, 403, 404].includes(error.status)) {
        return null;
      }
      throw error;
    }
  },
  async fetchPublicCompletedByKind(kind, limit) {
    // Prefer the canonical S3-projected collection (`type-influence` / `type-werewolf`)
    // so `/embed/featured` and `/embed/mcp/featured` avoid waking 0-ACU Aurora.
    // Fall back to the DB-filtered `status=completed` query only if the first 20
    // items contain fewer than `limit` completed games and more pages exist.
    const canonicalRaw = await serverApiFetch<unknown>(
      `/api/public-games/page?kind=${kind}&collection=all&status=all&category=all&limit=20`,
      { cache: "no-store", signal: AbortSignal.timeout(12_000) },
    );
    const canonicalPage = decodePagedGamesPage(canonicalRaw);
    const completed = canonicalPage.items.filter(item => item.game.status === "completed");
    if (completed.length >= limit || !canonicalPage.nextCursor) {
      return completed.slice(0, limit);
    }
    const raw = await serverApiFetch<unknown>(
      `/api/public-games/page?kind=${kind}&status=completed&limit=${limit}`,
      { cache: "no-store", signal: AbortSignal.timeout(12_000) },
    );
    return decodePagedGamesPage(raw).items;
  },
  async fetchCutsForMatch(slug, audience) {
    try {
      const res = await serverApiFetch<HouseCutsResponse>(
        `/api/games/${encodeURIComponent(slug)}/cuts?audience=${encodeURIComponent(audience)}`,
        { cache: "no-store", signal: AbortSignal.timeout(4000) },
      );
      return res.publication ?? null;
    } catch {
      return null;
    }
  },
};

/**
 * Load public completed matches for `/embed/featured`, preserving the
 * distinction between genuine empty results, Aurora cold-start waking, and
 * transient load failures so failed reads never misreport an empty showcase.
 */
export async function loadFeaturedEmbedMatches(
  options: {
    requestedSlugs: string[];
    gameFilter: "all" | EmbedGameKind;
    werewolfAudience: "mystery" | "omniscient";
  },
  deps: FeaturedLoaderDeps = defaultDeps,
): Promise<FeaturedLoadResult> {
  const { requestedSlugs, gameFilter, werewolfAudience } = options;

  let candidates: Array<{
    game: Pick<PlayerCardGame, "id" | "slug" | "gameKind" | "status" | "title">;
    castNames: string[];
  }> = [];
  let hadFailure = false;
  let hadWaking = false;

  if (requestedSlugs.length > 0) {
    const settled = await Promise.allSettled(
      requestedSlugs.map(slug => deps.fetchPublicCard(slug)),
    );
    for (const outcome of settled) {
      if (outcome.status === "fulfilled") {
        if (outcome.value && isOrdinaryGameKind(outcome.value.gameKind)) {
          candidates.push({
            game: outcome.value,
            castNames: outcome.value.cast.map(member => member.name),
          });
        }
      } else {
        hadFailure = true;
        if (isServerDatabaseWakingError(outcome.reason)) hadWaking = true;
      }
    }
  } else {
    const kinds: EmbedGameKind[] =
      gameFilter === "all" ? ["influence", "werewolf"] : [gameFilter];
    const settled = await Promise.allSettled(
      kinds.map(kind => deps.fetchPublicCompletedByKind(kind, 3)),
    );
    const byKind: PagedGameItem[][] = [];
    for (const outcome of settled) {
      if (outcome.status === "fulfilled") {
        byKind.push(outcome.value);
      } else {
        hadFailure = true;
        if (isServerDatabaseWakingError(outcome.reason)) hadWaking = true;
        byKind.push([]);
      }
    }
    const interleaved: PagedGameItem[] = [];
    const maxLen = Math.max(0, ...byKind.map(list => list.length));
    for (let i = 0; i < maxLen; i++) {
      for (const list of byKind) {
        if (list[i]) interleaved.push(list[i]!);
      }
    }
    candidates = interleaved
      .filter(item => isOrdinaryGameKind(item.kind))
      .filter(item => item.game.status === "completed")
      .slice(0, 6)
      .map(item => ({
        game: {
          id: item.game.id,
          slug: item.game.slug,
          gameKind: item.kind,
          status: item.game.status,
          title: item.game.episode?.title ?? item.game.slug,
        },
        castNames: (item.game.episode?.cast ?? []).map(member => member.name),
      }));
  }

  if (candidates.length === 0) {
    if (hadWaking) return { status: "waking", matches: [] };
    if (hadFailure) return { status: "error", matches: [] };
    return { status: "empty", matches: [] };
  }

  const matches: FeaturedEmbedMatch[] = await Promise.all(
    candidates.map(async candidate => {
      const audience: EmbedAudience =
        candidate.game.gameKind === "werewolf" ? werewolfAudience : "public";
      const publication = await deps.fetchCutsForMatch(candidate.game.slug, audience);
      return {
        game: candidate.game,
        castNames: candidate.castNames,
        audience,
        cuts: publication?.cuts ?? [],
      };
    }),
  );

  return { status: "ready", matches };
}
