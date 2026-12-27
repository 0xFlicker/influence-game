import type { DrizzleDB } from "../../../db/index.js";
import { activePublicProjectionStore } from "../store/active.js";
import type { PublicProjectionStore } from "../store/contract.js";
import type { PublicProjectionTransition, RefreshContext } from "./context.js";
import { refreshLiveSummary, refreshGame } from "./games.js";
import { refreshAgent, refreshPlayer, refreshPlayerVisibility } from "./profiles.js";
import { refreshQueue, refreshCompetitions } from "./seasons.js";
import { refreshAwards, refreshBilling, refreshAuth } from "./settings.js";
import { warmPortraits } from "./warm.js";

export async function refreshPublicProjectionsForTransition(
  db: DrizzleDB,
  transition: PublicProjectionTransition,
  options: { store?: PublicProjectionStore; now?: Date } = {},
): Promise<{ updatedKeys: string[]; deletedKeys: string[] }> {
  const store = options.store ?? activePublicProjectionStore();
  if (store.backend === "disabled") {
    return { updatedKeys: [], deletedKeys: [] };
  }

  const now = options.now ?? new Date();
  const updatedKeys: string[] = [];
  const deletedKeys: string[] = [];

  const put = async (key: string, payload: unknown) => {
    await store.put(key, JSON.stringify(payload));
    updatedKeys.push(key);
  };
  const recordCounts = (counts: { updatedKeys: string[]; deletedKeys: string[] }) => {
    updatedKeys.push(...counts.updatedKeys);
    deletedKeys.push(...counts.deletedKeys);
  };
  const ctx: RefreshContext = { db, store, now, updatedKeys, deletedKeys, put, recordCounts };

  switch (transition.kind) {
    case "queue_changed":
      await refreshQueue(ctx);
      break;
    case "award_definitions_changed":
      await refreshAwards(ctx);
      break;
    case "billing_catalog_changed":
      await refreshBilling(ctx, transition);
      break;
    case "auth_settings_changed":
      await refreshAuth(ctx);
      break;
    case "season_changed":
    case "championship_changed":
    case "all":
      await refreshCompetitions(ctx, transition);
      break;
    case "game_live_summary_changed":
      await refreshLiveSummary(ctx, transition);
      break;
    case "game_changed":
    case "game_completed":
    case "game_hidden":
      await refreshGame(ctx, transition);
      break;
    case "game_card_portraits_warm":
      await warmPortraits(ctx, transition);
      break;
    case "agent_profile_updated":
    case "agent_visibility_changed":
      await refreshAgent(ctx, transition);
      break;
    case "player_profile_updated":
      await refreshPlayer(ctx, transition);
      break;
    case "player_visibility_changed":
      await refreshPlayerVisibility(ctx, transition);
      break;
    default:
      throw new Error(`Unknown public projection transition: ${String(transition satisfies never)}`);
  }
  return { updatedKeys, deletedKeys };
}
