import { DEFAULT_MODEL_CATALOG_ID, MAX_PROVIDER_ENTRY_CALLS_PER_GAME, modelCatalogEntryById, normalizeProviderManifest, resolveProviderManifest, resolveProviderManifestFromGameConfig, type GameModelSelection, type GameProviderManifest, type ResolvedProviderManifestEntry } from "./model-catalog";
import { assertCurrentClaudeSelection } from "./claude-routing";
import { assertCurrentGrokSelection } from "./grok-routing";
import { isHouseModelCutoffActive, isModelRetired, type HouseModelCutoffs } from "./model-route-metadata";

function assertCurrentSelection(catalogId: string, cutoffs: HouseModelCutoffs = {}): void {
  const cutoff = cutoffs[catalogId];
  if (cutoff && isHouseModelCutoffActive(cutoff)) {
    throw new Error(`The House stopped accepting ${catalogId} for new games on ${cutoff.cutoffDate} (UTC). Choose ${cutoff.replacementCatalogId} or another eligible model.`);
  }
  const model = modelCatalogEntryById(catalogId);
  const documented = model?.metadata.documented;
  if (model && isModelRetired(documented)) {
    const notice = documented?.deprecation;
    const date = notice ? ` on ${notice.retirementDate}` : "";
    const replacement = notice
      ? ` Provider-recommended replacement is ${model.providerProfileId}:${notice.replacementModelId}${notice.replacementRequirement ? ` (${notice.replacementRequirement})` : ""}.`
      : "";
    throw new Error(`Model ${catalogId} retired${date} and cannot be used for a new game.${replacement}`);
  }
  assertCurrentClaudeSelection(catalogId);
  assertCurrentGrokSelection(catalogId);
}

export const DEFAULT_CONTESTANT_RECOVERY_CALLS = 24;

export const FREE_MODEL_CATALOG_IDS = ["openai:gpt-6-luna", "katana:deepseek-v4-flash", "meta-muse:muse-spark-1.3-contributor", "anthropic:claude-haiku-5-5", "meta-muse:muse-ember-1.1", "google:gemini-3.5-flash-lite", "google:gemini-3.1-flash-lite"] as const;

/** Models included at 0 extra credits for Game Master Pass subscribers. */
export const PRO_INCLUDED_MODEL_CATALOG_IDS = [
  "xai:grok-4.3",
  "openai:gpt-6.1-terra",
  "google:gemini-4-hydrogen",
  "katana:deepseek-v4-1-flash-1017",
  "katana:glm-5-3-flash",
  "katana:glm-5-3",
  "katana:glm-5-3-flashx",
  "katana:minimax-m3-1-flash",
  "katana:mimo-v2-6-flash",
  "katana:qwen3-8-flash",
  "katana:mistral-large-4-0",
] as const;

/**
 * Frontier models priced per completed seat in House Credits (open to every tier,
 * never gated behind a subscription). Values are the 10-player Influence anchor
 * before player-count and game-kind scaling.
 */
export const FRONTIER_MODEL_ANCHOR_CREDITS: Readonly<Record<string, number>> = {
  "xai:grok-4.5": 25,
  "xai:grok-4.6": 25,
  "xai:grok-4.7": 25,
  "openai:gpt-6.1-sol": 35,
  "openai:gpt-6.2-sol": 35,
  "anthropic:claude-sonnet-5-5": 35,
  "google:gemini-4-neon": 50,
  "meta-muse:muse-wonder-1.0": 75,
  "anthropic:claude-opus-5-5": 75,
  "google:gemini-4-carbon": 75,
  "google:gemini-4-argon": 75,
  "anthropic:claude-fable-5-2": 150,
  "openai:gpt-6.2-astra": 150,
  "openai:gpt-6.3-astra": 150,
  "anthropic:claude-fable-5-1": 175,
};

export const FRONTIER_MODEL_CATALOG_IDS = Object.keys(FRONTIER_MODEL_ANCHOR_CREDITS) as readonly string[];

export type ModelPricingTier = "free" | "pro_included" | "frontier" | "operator";

export const MODEL_PRICING_TIERS = ["free", "pro_included", "frontier", "operator"] as const;

export interface ModelTierOverride {
  tier: ModelPricingTier;
  frontierAnchorCredits?: number;
}

export type ModelTierOverrides = Readonly<Record<string, ModelTierOverride>>;

export interface ModelEntitlementAccess {
  privileged?: boolean;
  hasGameMasterPass?: boolean;
  allowFrontier?: boolean;
}

export interface FrontierSeatCreditSchedule {
  influence6p: number;
  influence8p: number;
  influence10p: number;
  influence12p: number;
  werewolf8p: number;
  werewolf10p: number;
  werewolf12p: number;
}

const FREE_MODEL_SET = new Set<string>(FREE_MODEL_CATALOG_IDS);
const PRO_INCLUDED_MODEL_SET = new Set<string>(PRO_INCLUDED_MODEL_CATALOG_IDS);

export function defaultModelPricingTier(catalogId: string): ModelPricingTier {
  if (FREE_MODEL_SET.has(catalogId)) return "free";
  if (PRO_INCLUDED_MODEL_SET.has(catalogId)) return "pro_included";
  if (Object.hasOwn(FRONTIER_MODEL_ANCHOR_CREDITS, catalogId)) return "frontier";
  return "operator";
}

export function defaultFrontierAnchorCredits(catalogId: string): number | null {
  return Object.hasOwn(FRONTIER_MODEL_ANCHOR_CREDITS, catalogId)
    ? FRONTIER_MODEL_ANCHOR_CREDITS[catalogId]!
    : null;
}

export function modelPricingTier(
  catalogId: string,
  overrides?: ModelTierOverrides,
): ModelPricingTier {
  const override = overrides && Object.hasOwn(overrides, catalogId) ? overrides[catalogId] : undefined;
  if (override) return override.tier;
  return defaultModelPricingTier(catalogId);
}

export function frontierAnchorCredits(
  catalogId: string,
  overrides?: ModelTierOverrides,
): number | null {
  const tier = modelPricingTier(catalogId, overrides);
  if (tier !== "frontier") return null;
  const override = overrides && Object.hasOwn(overrides, catalogId) ? overrides[catalogId] : undefined;
  if (override && typeof override.frontierAnchorCredits === "number" && override.frontierAnchorCredits > 0) {
    return override.frontierAnchorCredits;
  }
  return defaultFrontierAnchorCredits(catalogId) ?? 50;
}

export function frontierSeatPlayerCountMultiplier(playerCount: number): number {
  const count = Number.isFinite(playerCount) ? Math.max(2, Math.round(playerCount)) : 10;
  if (count <= 6) return 0.6;
  if (count <= 8) return 0.8;
  if (count <= 10) return 1.0;
  if (count <= 12) return 1.3;
  return 1.3 + 0.12 * (count - 12);
}

export function quoteFrontierSeatCredits(input: {
  catalogId: string;
  gameKind: "influence" | "werewolf";
  playerCount: number;
  overrides?: ModelTierOverrides;
}): number {
  const anchor = frontierAnchorCredits(input.catalogId, input.overrides);
  if (anchor === null) return 0;
  const castMultiplier = frontierSeatPlayerCountMultiplier(input.playerCount);
  const kindMultiplier = input.gameKind === "werewolf" ? 0.65 : 1.0;
  const raw = anchor * castMultiplier * kindMultiplier;
  return Math.max(10, Math.round(raw / 5) * 5);
}

export function frontierSeatCreditSchedule(
  catalogId: string,
  overrides?: ModelTierOverrides,
): FrontierSeatCreditSchedule | null {
  if (frontierAnchorCredits(catalogId, overrides) === null) return null;
  return {
    influence6p: quoteFrontierSeatCredits({ catalogId, gameKind: "influence", playerCount: 6, overrides }),
    influence8p: quoteFrontierSeatCredits({ catalogId, gameKind: "influence", playerCount: 8, overrides }),
    influence10p: quoteFrontierSeatCredits({ catalogId, gameKind: "influence", playerCount: 10, overrides }),
    influence12p: quoteFrontierSeatCredits({ catalogId, gameKind: "influence", playerCount: 12, overrides }),
    werewolf8p: quoteFrontierSeatCredits({ catalogId, gameKind: "werewolf", playerCount: 8, overrides }),
    werewolf10p: quoteFrontierSeatCredits({ catalogId, gameKind: "werewolf", playerCount: 10, overrides }),
    werewolf12p: quoteFrontierSeatCredits({ catalogId, gameKind: "werewolf", playerCount: 12, overrides }),
  };
}

/** 50% Early-Exit Rebate for Round-1 Influence eliminations and Night-1 Werewolf kills. */
export function computeEarlyExitRebateCredits(reservedCredits: number): number {
  if (!Number.isSafeInteger(reservedCredits) || reservedCredits <= 0) return 0;
  return Math.floor(reservedCredits / 2);
}

/** Hours a suspended game's credits remain locked for operator recovery before automatic refund eligibility. */
export const CUSTOM_GAME_RECOVERY_GRACE_HOURS = 24 as const;

/**
 * Fixed upfront House Credits quote to host a text-only custom game, scaled by
 * game kind and player count.
 *
 * - Influence: 6p = 150 cr, 8p = 200 cr, 10p = 250 cr, 12p = 325 cr.
 * - Werewolf:  6p = 100 cr, 7p = 115 cr, 8p = 130 cr (scales cleanly if >8p added later).
 */
export function quoteCustomGameHostCredits(input: {
  gameKind: "influence" | "werewolf";
  playerCount: number;
}): number {
  const count = Number.isFinite(input.playerCount)
    ? Math.max(6, Math.round(input.playerCount))
    : input.gameKind === "werewolf"
      ? 8
      : 10;

  if (input.gameKind === "werewolf") {
    if (count <= 6) return 100;
    if (count === 7) return 115;
    if (count === 8) return 130;
    if (count === 9) return 150;
    if (count === 10) return 165;
    if (count === 11) return 185;
    if (count === 12) return 210;
    return 210 + (count - 12) * 20;
  }

  if (count <= 6) return 150;
  if (count === 7) return 175;
  if (count === 8) return 200;
  if (count === 9) return 225;
  if (count === 10) return 250;
  if (count === 11) return 285;
  if (count === 12) return 325;
  return 325 + (count - 12) * 35;
}

function normalizeEntitlementAccess(access: boolean | ModelEntitlementAccess): Required<ModelEntitlementAccess> {
  if (typeof access === "boolean") {
    return {
      privileged: access,
      hasGameMasterPass: access,
      allowFrontier: access,
    };
  }
  const privileged = Boolean(access.privileged);
  return {
    privileged,
    hasGameMasterPass: privileged || Boolean(access.hasGameMasterPass),
    allowFrontier: privileged || Boolean(access.allowFrontier),
  };
}

export function isModelEntitled(
  preference: ModelPreference,
  access: boolean | ModelEntitlementAccess,
  overrides?: ModelTierOverrides,
): boolean {
  if (preference === "default") return true;
  const resolved = normalizeEntitlementAccess(access);
  if (resolved.privileged) return true;
  const tier = modelPricingTier(preference.catalogId, overrides);
  if (tier === "free") return true;
  if (tier === "pro_included") return resolved.hasGameMasterPass;
  if (tier === "frontier") return resolved.allowFrontier;
  return false;
}

export type ModelPreference = "default" | GameModelSelection;

/** Small game configuration only. Provider evidence and contexts remain in object storage. */
export interface GameModelRouting {
  version: 1;
  defaultManifest: GameProviderManifest;
  /** Shared contestant allowance when the default model follows an explicit preference. */
  defaultModelMaxFallbackCalls?: number;
  houseManifest: GameProviderManifest;
  excludedCatalogIds: string[];
  overrides: Record<string, ModelPreference>;
  /** Actor IDs, not profile IDs. Written once at the atomic game-start boundary. */
  contestants?: Record<string, GameProviderManifest>;
  /** Runtime metadata is frozen with assignments, never re-inferred on resume. */
  frozenRoutes?: { default: ResolvedProviderManifestEntry[]; house: ResolvedProviderManifestEntry[]; contestants: Record<string, ResolvedProviderManifestEntry[]> };
}

export function normalizeModelPreference(value: unknown): ModelPreference {
  if (value === "default" || value === undefined || value === null) return "default";
  return normalizeProviderManifest([value])[0]!;
}

export function assertModelEntitlement(
  preference: ModelPreference,
  access: boolean | ModelEntitlementAccess,
  cutoffs?: HouseModelCutoffs,
  overrides?: ModelTierOverrides,
): void {
  if (preference === "default") return;
  assertCurrentSelection(preference.catalogId, cutoffs);
  if (isModelEntitled(preference, access, overrides)) return;
  const tier = modelPricingTier(preference.catalogId, overrides);
  if (tier === "pro_included") {
    throw new Error("This model requires Game Master Pass");
  }
  if (tier === "frontier") {
    throw new Error("This model requires House Credits");
  }
  throw new Error("This model is available to admins and sysops only");
}

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid model routing object");
  return value as Record<string, unknown>;
}

export function normalizeGameModelRouting(value: unknown): GameModelRouting {
  const input = record(value);
  if (input.version !== 1 || Object.keys(input).some(key => !["version", "defaultManifest", "defaultModelMaxFallbackCalls", "houseManifest", "excludedCatalogIds", "overrides", "contestants", "frozenRoutes"].includes(key))) throw new Error("Invalid model routing version or field");
  const defaultModelMaxFallbackCalls = input.defaultModelMaxFallbackCalls ?? DEFAULT_CONTESTANT_RECOVERY_CALLS;
  if (typeof defaultModelMaxFallbackCalls !== "number" || !Number.isSafeInteger(defaultModelMaxFallbackCalls)
    || defaultModelMaxFallbackCalls < 1 || defaultModelMaxFallbackCalls > MAX_PROVIDER_ENTRY_CALLS_PER_GAME) {
    throw new Error(`Default model fallback calls must be between 1 and ${MAX_PROVIDER_ENTRY_CALLS_PER_GAME}`);
  }
  const excluded = input.excludedCatalogIds ?? [];
  if (!Array.isArray(excluded) || excluded.some(id => typeof id !== "string") || new Set(excluded).size !== excluded.length) throw new Error("Choose distinct model exclusions");
  const normalize = (manifest: unknown) => {
    const result = normalizeProviderManifest(manifest);
    if (result.some(entry => excluded.includes(entry.catalogId))) throw new Error("An excluded model is selected in a route");
    if (result.some(entry => entry.catalogId.startsWith("katana:gpt-6-luna"))) throw new Error("Luna must use the OpenAI Flex route");
    return result;
  };
  const overrides = Object.fromEntries(Object.entries(record(input.overrides ?? {})).map(([id, preference]) => {
    if (!id || id.length > 100) throw new Error("Invalid cast override ID");
    const selected = normalizeModelPreference(preference);
    if (selected !== "default" && excluded.includes(selected.catalogId)) throw new Error("An excluded model is selected for a contestant");
    return [id, selected];
  }));
  return { version: 1, defaultManifest: normalize(input.defaultManifest), defaultModelMaxFallbackCalls, houseManifest: normalize(input.houseManifest),
    excludedCatalogIds: excluded, overrides,
    ...(input.contestants !== undefined && { contestants: Object.fromEntries(Object.entries(record(input.contestants)).map(([id, route]) => [id, normalize(route)])) }) };
}

export function contestantManifest(policy: GameModelRouting, preference: ModelPreference, _visualMode = false): GameProviderManifest {
  const primary = preference === "default" ? policy.defaultManifest[0]! : preference;
  if (primary.catalogId.startsWith("katana:gpt-6-luna")) throw new Error("Luna must use the OpenAI Flex route");
  if (policy.excludedCatalogIds.includes(primary.catalogId)) throw new Error(`Model ${primary.catalogId} is excluded from this game`);
  const recovery = policy.defaultManifest.filter(entry => entry.catalogId !== primary.catalogId).map(entry =>
    entry.catalogId === policy.defaultManifest[0]!.catalogId
      ? { ...entry, maxCallsPerGame: policy.defaultModelMaxFallbackCalls ?? DEFAULT_CONTESTANT_RECOVERY_CALLS } : entry);
  const route = normalizeProviderManifest([primary, ...recovery]);
  return route;
}

export function sealGameModelRouting(policy: GameModelRouting, seats: Array<{ id: string; preference?: ModelPreference }>, visualMode = false, cutoffs?: HouseModelCutoffs): GameModelRouting {
  if (policy.contestants) throw new Error("Game model assignments are already sealed");
  assertCurrentGameModelRouting(policy, cutoffs);
  for (const seat of seats) {
    const preference = policy.overrides[seat.id] ?? seat.preference;
    if (preference && preference !== "default") assertCurrentSelection(preference.catalogId, cutoffs);
  }
  if (new Set(seats.map(seat => seat.id)).size !== seats.length) throw new Error("Duplicate contestant ID");
  if (Object.keys(policy.overrides).some(id => !seats.some(seat => seat.id === id))) throw new Error("A model override references a missing cast member");
  const contestants = Object.fromEntries(seats.map(seat => [seat.id,
    contestantManifest(policy, policy.overrides[seat.id] ?? seat.preference ?? "default", visualMode)]));
  return { ...policy, contestants, frozenRoutes: { default: resolveProviderManifest(policy.defaultManifest), house: resolveProviderManifest(policy.houseManifest),
    contestants: Object.fromEntries(Object.entries(contestants).map(([id, route]) => [id, resolveProviderManifest(route)])) } };
}

/** Validate new settings without rewriting frozen runtimes or historical manifests. */
export function assertCurrentGameModelRouting(policy: GameModelRouting, cutoffs?: HouseModelCutoffs): void {
  for (const entry of [...policy.defaultManifest, ...policy.houseManifest, ...Object.values(policy.overrides)]) {
    if (entry !== "default") assertCurrentSelection(entry.catalogId, cutoffs);
  }
  for (const id of policy.excludedCatalogIds) assertCurrentGrokSelection(id);
}

export function actorProviderManifest(config: Record<string, unknown>, actor: { id?: string | null; role: string }): ResolvedProviderManifestEntry[] {
  if (config.modelRouting === undefined) return resolveProviderManifestFromGameConfig(config);
  const stored = config.modelRouting as GameModelRouting;
  const house = actor.role === "house" || actor.role === "system" || actor.role === "producer";
  if (stored.contestants) {
    const route = house ? stored.frozenRoutes?.house : stored.frozenRoutes?.contestants[actor.id ?? ""];
    if (!route?.length || route.some((entry, i) => entry.position !== i || entry.catalogId !== `${entry.providerProfile.id}:${entry.modelId}` || entry.model.id !== entry.catalogId)) throw new Error("Corrupt frozen model runtime");
    return route;
  }
  const policy = normalizeGameModelRouting(config.modelRouting);
  if (house) return resolveProviderManifest(policy.houseManifest);
  const manifest = actor.id ? policy.contestants?.[actor.id] : undefined;
  if (!manifest) throw new Error(`No sealed model assignment for actor ${actor.id ?? "unknown"}`);
  return resolveProviderManifest(manifest);
}

/** Read sealed authority unchanged; normalize new templates and waiting lobbies. */
export function gameModelPolicy(config: Record<string, unknown>): GameModelRouting {
  if (config.modelRouting !== undefined) {
    const stored = config.modelRouting as GameModelRouting;
    if (stored.contestants) {
      if (stored.version !== 1) throw new Error("Invalid frozen model routing version");
      actorProviderManifest(config, { role: "house" });
      for (const id of Object.keys(stored.contestants)) actorProviderManifest(config, { id, role: "player" });
      return stored;
    }
    return normalizeGameModelRouting(stored);
  }
  const manifest = resolveProviderManifestFromGameConfig(config.providerManifest === undefined && config.modelSelection === undefined ? { providerManifest: [{ catalogId: DEFAULT_MODEL_CATALOG_ID }] } : config).map(({ catalogId, reasoningPolicy, maxCallsPerGame }) => ({ catalogId, reasoningPolicy, ...(maxCallsPerGame !== undefined && { maxCallsPerGame }) }));
  return normalizeGameModelRouting({ version: 1, defaultManifest: manifest, houseManifest: manifest, excludedCatalogIds: [], overrides: {} });
}
