import {
  normalizeProviderManifest,
  resolveProviderManifest,
  type GameProviderManifest,
  type ResolvedProviderManifestEntry,
} from "@influence/engine";
import { assertCurrentGameModelRouting, gameModelPolicy } from "@influence/engine/game-model-routing";
import type { DrizzleDB } from "../db/index.js";
import { lifecycleDefaultManifest, readModelLifecycle } from "./model-lifecycle-settings.js";
import { getActiveSeason } from "./seasons.js";

export async function dailyFreeModelRouting(
  db: Pick<DrizzleDB, "select">,
  seasonModelManifest?: GameProviderManifest | null,
) {
  const settings = await readModelLifecycle(db);
  const sharedPolicy = gameModelPolicy({ providerManifest: lifecycleDefaultManifest(settings) });
  const policy = seasonModelManifest
    ? { ...sharedPolicy, defaultManifest: normalizeProviderManifest(seasonModelManifest) }
    : sharedPolicy;
  assertCurrentGameModelRouting(policy, settings.cutoffs);
  return policy;
}

export async function resolveDailyFreeProviderManifest(db: Pick<DrizzleDB, "select">): Promise<ResolvedProviderManifestEntry[]> {
  const activeSeason = await getActiveSeason(db);
  return resolveProviderManifest((await dailyFreeModelRouting(db, activeSeason?.modelManifest)).defaultManifest);
}
