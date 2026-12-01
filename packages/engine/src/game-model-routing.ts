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

export const FREE_MODEL_CATALOG_IDS = ["openai:gpt-6-luna", "katana:deepseek-v4-flash", "meta-muse:muse-spark-1.3-contributor", "anthropic:claude-haiku-5-5", "meta-muse:muse-ember-1.0", "google:gemini-3.5-flash-lite", "google:gemini-3.1-flash-lite"] as const;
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

export function assertModelEntitlement(preference: ModelPreference, privileged: boolean, cutoffs?: HouseModelCutoffs): void {
  if (preference !== "default") assertCurrentSelection(preference.catalogId, cutoffs);
  if (!privileged && preference !== "default" && !FREE_MODEL_CATALOG_IDS.some(id => id === preference.catalogId)) {
    throw new Error("This model is available to admins and sysops only");
  }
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
