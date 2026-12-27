import { or, eq } from "drizzle-orm";
import type { StripeMode } from "../../../db/billing-schema.js";
import { type DrizzleDB, schema } from "../../../db/index.js";
import type { CompletedGameViewName } from "../games/views.js";
import type { PublicProjectionStore } from "../store/contract.js";

// ---------------------------------------------------------------------------
// Event-driven transition invalidation / rebuild hooks
// ---------------------------------------------------------------------------

export type PublicProjectionTransition =
  | { kind: "queue_changed" }
  | { kind: "season_changed"; seasonId?: string | null; seasonSlug?: string | null }
  | { kind: "championship_changed"; seasonId?: string | null; eventId?: string | null }
  | { kind: "award_definitions_changed" }
  | { kind: "billing_catalog_changed"; stripeMode?: StripeMode | null }
  | { kind: "auth_settings_changed" }
  | { kind: "game_live_summary_changed"; gameId: string; gameSlug?: string | null; seasonId?: string | null }
  | {
      kind: "game_changed";
      gameId?: string | null;
      gameSlug?: string | null;
      seasonId?: string | null;
      /** Optional completed-game views to invalidate and re-warm in place without purging immutable replay views. */
      views?: readonly CompletedGameViewName[];
      /** When true on a full-game invalidation of a completed public game (e.g. postgame audio ready), re-warm all completed views while Aurora is already awake. */
      rewarmCompleted?: boolean;
    }
  | { kind: "game_completed"; gameId?: string | null; gameSlug?: string | null; seasonId?: string | null }
  | { kind: "game_hidden"; gameId?: string | null; gameSlug?: string | null; seasonId?: string | null }
  | { kind: "game_card_portraits_warm"; gameId: string; gameSlug?: string | null }
  | { kind: "agent_profile_updated"; agentId: string; ownerUserId?: string | null }
  | { kind: "agent_visibility_changed"; agentId: string; ownerUserId?: string | null; ownerPublicId?: string | null }
  | { kind: "player_profile_updated"; userId?: string | null; userPublicId?: string | null; previousHandle?: string | null }
  | { kind: "player_visibility_changed"; userId?: string | null; userPublicId?: string | null; previousHandle?: string | null; agentIds?: string[] }
  | { kind: "all" };

export async function resolveGameContext(
  db: DrizzleDB,
  gameId?: string | null,
  gameSlug?: string | null,
  seasonId?: string | null,
): Promise<{ id: string | null; slug: string | null; seasonId: string | null; status: string | null }> {
  if (!gameId && !gameSlug) {
    return { id: null, slug: gameSlug ?? null, seasonId: seasonId ?? null, status: null };
  }
  const [row] = await db
    .select({
      id: schema.games.id,
      slug: schema.games.slug,
      seasonId: schema.games.seasonId,
      status: schema.games.status,
    })
    .from(schema.games)
    .where(
      gameId
        ? or(eq(schema.games.id, gameId), eq(schema.games.slug, gameId))
        : eq(schema.games.slug, gameSlug!),
    )
    .limit(1);
  return {
    id: row?.id ?? gameId ?? null,
    slug: row?.slug ?? gameSlug ?? null,
    seasonId: row?.seasonId ?? seasonId ?? null,
    status: row?.status ?? null,
  };
}

export type TransitionOf<K extends PublicProjectionTransition["kind"]> = Extract<PublicProjectionTransition, { kind: K }>;

export interface RefreshContext {
  db: DrizzleDB;
  store: PublicProjectionStore;
  now: Date;
  updatedKeys: string[];
  deletedKeys: string[];
  put: (key: string, payload: unknown) => Promise<void>;
  recordCounts: (counts: { updatedKeys: string[]; deletedKeys: string[] }) => void;
}

export type GameTransition = TransitionOf<"game_changed" | "game_completed" | "game_hidden">;

export interface InvalidationContext {
  db: DrizzleDB;
  store: PublicProjectionStore;
  keys: Set<string>;
  addAgentKeys: (agentId: string | null | undefined) => void;
  addPlayerPublicId: (publicId: string | null | undefined) => void;
  addPlayerHandle: (handle: string | null | undefined) => void;
}
