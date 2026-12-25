import { eq, sql } from "drizzle-orm";
import { isModelRetired } from "@influence/engine/model-route-metadata";
import {
  DEFAULT_GAME_FALLBACKS,
  DEFAULT_MODEL_CATALOG_ID,
} from "@influence/engine/model-defaults";
import {
  MODEL_CATALOG,
  isKatanaGrokSelection,
  modelCatalogEntryById,
  normalizeProviderManifest,
  preferredClaudeCatalogId,
  type GameProviderManifest,
} from "@influence/engine";
import {
  MODEL_PRICING_TIERS,
  assertCurrentGameModelRouting,
  defaultFrontierAnchorCredits,
  defaultModelPricingTier,
  frontierAnchorCredits,
  frontierSeatCreditSchedule,
  modelPricingTier,
  type FrontierSeatCreditSchedule,
  type ModelPricingTier,
  type ModelTierOverride,
  type ModelTierOverrides,
} from "@influence/engine/game-model-routing";
import type { DrizzleDB } from "../db/index.js";
import { schema } from "../db/index.js";
import { userHasAnyRole } from "../db/rbac.js";
import {
  MODEL_LIFECYCLE_KEY,
  readModelLifecycle,
} from "./model-lifecycle-settings.js";

export const MODEL_POLICY_SETTINGS_KEY = "model_policy";

export class ModelPolicyError extends Error {
  constructor(
    message: string,
    readonly status: 400 | 403 = 400,
  ) {
    super(message);
    this.name = "ModelPolicyError";
  }
}

export interface StoredModelPolicySettings {
  defaultManifest?: GameProviderManifest;
  influenceManifest?: GameProviderManifest | null;
  influenceHouseManifest?: GameProviderManifest | null;
  werewolfManifest?: GameProviderManifest | null;
  werewolfHouseManifest?: GameProviderManifest | null;
  tierOverrides: Record<string, ModelTierOverride>;
  updatedAt?: string;
  updatedBy?: string;
}

export interface ResolvedModelPolicy {
  globalDefault: GameProviderManifest;
  influenceDefault: GameProviderManifest;
  influenceHouse: GameProviderManifest;
  werewolfDefault: GameProviderManifest;
  werewolfHouse: GameProviderManifest;
  overrides: {
    defaultManifest: GameProviderManifest | null;
    influenceManifest: GameProviderManifest | null;
    influenceHouseManifest: GameProviderManifest | null;
    werewolfManifest: GameProviderManifest | null;
    werewolfHouseManifest: GameProviderManifest | null;
  };
  tierOverrides: Record<string, ModelTierOverride>;
  updatedAt: string | null;
  updatedBy: string | null;
}

export interface AdminModelCatalogPolicyEntry {
  catalogId: string;
  providerProfileId: string;
  modelId: string;
  displayName: string;
  defaultTier: ModelPricingTier;
  effectiveTier: ModelPricingTier;
  defaultFrontierAnchorCredits: number | null;
  effectiveFrontierAnchorCredits: number | null;
  isOverridden: boolean;
  frontierSeatCredits: FrontierSeatCreditSchedule | null;
}

export interface AdminModelPolicyView {
  codeDefaultManifest: GameProviderManifest;
  effective: {
    globalDefault: GameProviderManifest;
    influenceDefault: GameProviderManifest;
    influenceHouse: GameProviderManifest;
    werewolfDefault: GameProviderManifest;
    werewolfHouse: GameProviderManifest;
  };
  overrides: ResolvedModelPolicy["overrides"];
  tierOverrides: Record<string, ModelTierOverride>;
  models: AdminModelCatalogPolicyEntry[];
  updatedAt: string | null;
  updatedBy: string | null;
}

type SelectDb = Pick<DrizzleDB, "select">;

export function codeDefaultManifest(): GameProviderManifest {
  return normalizeProviderManifest([
    { catalogId: DEFAULT_MODEL_CATALOG_ID },
    ...DEFAULT_GAME_FALLBACKS,
  ]);
}

function parseStoredPolicy(raw: string | undefined): StoredModelPolicySettings {
  if (!raw) return { tierOverrides: {} };
  try {
    const parsed = JSON.parse(raw) as Partial<StoredModelPolicySettings>;
    return {
      ...(parsed.defaultManifest ? { defaultManifest: parsed.defaultManifest } : {}),
      ...(parsed.influenceManifest !== undefined
        ? { influenceManifest: parsed.influenceManifest }
        : {}),
      ...(parsed.influenceHouseManifest !== undefined
        ? { influenceHouseManifest: parsed.influenceHouseManifest }
        : {}),
      ...(parsed.werewolfManifest !== undefined
        ? { werewolfManifest: parsed.werewolfManifest }
        : {}),
      ...(parsed.werewolfHouseManifest !== undefined
        ? { werewolfHouseManifest: parsed.werewolfHouseManifest }
        : {}),
      tierOverrides:
        parsed.tierOverrides && typeof parsed.tierOverrides === "object"
          ? parsed.tierOverrides
          : {},
      ...(parsed.updatedAt ? { updatedAt: parsed.updatedAt } : {}),
      ...(parsed.updatedBy ? { updatedBy: parsed.updatedBy } : {}),
    };
  } catch {
    return { tierOverrides: {} };
  }
}

function safeNormalizeStoredManifest(
  raw: unknown,
  label: string,
): GameProviderManifest | null {
  if (!raw) return null;
  try {
    return normalizeProviderManifest(raw);
  } catch (error) {
    console.warn(`[model-policy] Ignoring invalid stored ${label}; falling back to default`, {
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
}

export async function readModelPolicy(db: SelectDb): Promise<ResolvedModelPolicy> {
  const [lifecycle, rows] = await Promise.all([
    readModelLifecycle(db),
    db
      .select({ value: schema.appSettings.value })
      .from(schema.appSettings)
      .where(eq(schema.appSettings.key, MODEL_POLICY_SETTINGS_KEY))
      .limit(1),
  ]);

  const stored = parseStoredPolicy(rows[0]?.value);
  const overrideDefault = safeNormalizeStoredManifest(stored.defaultManifest, "defaultManifest");
  const overrideInfluence = safeNormalizeStoredManifest(stored.influenceManifest, "influenceManifest");
  const overrideInfluenceHouse = safeNormalizeStoredManifest(
    stored.influenceHouseManifest,
    "influenceHouseManifest",
  );
  const overrideWerewolf = safeNormalizeStoredManifest(stored.werewolfManifest, "werewolfManifest");
  const overrideWerewolfHouse = safeNormalizeStoredManifest(
    stored.werewolfHouseManifest,
    "werewolfHouseManifest",
  );
  const fallbackGlobal =
    safeNormalizeStoredManifest(lifecycle.defaultManifest, "lifecycle.defaultManifest")
    ?? codeDefaultManifest();
  const globalDefault = overrideDefault ?? fallbackGlobal;
  const influenceDefault = overrideInfluence ?? globalDefault;
  const influenceHouse = overrideInfluenceHouse ?? influenceDefault;
  const werewolfDefault = overrideWerewolf ?? globalDefault;
  const werewolfHouse = overrideWerewolfHouse ?? werewolfDefault;

  return {
    globalDefault,
    influenceDefault,
    influenceHouse,
    werewolfDefault,
    werewolfHouse,
    overrides: {
      defaultManifest: overrideDefault,
      influenceManifest: overrideInfluence,
      influenceHouseManifest: overrideInfluenceHouse,
      werewolfManifest: overrideWerewolf,
      werewolfHouseManifest: overrideWerewolfHouse,
    },
    tierOverrides: stored.tierOverrides,
    updatedAt: stored.updatedAt ?? null,
    updatedBy: stored.updatedBy ?? null,
  };
}

export interface EffectiveGameDefaultRouting {
  defaultManifest: GameProviderManifest;
  houseManifest: GameProviderManifest;
  primaryCatalogId: string;
  primaryDisplayName: string;
  isCustomOverride: boolean;
  tierOverrides: ModelTierOverrides;
}

export async function resolveEffectiveGameDefaultRouting(
  db: SelectDb,
  gameKind: "influence" | "werewolf",
): Promise<EffectiveGameDefaultRouting> {
  const policy = await readModelPolicy(db);
  const defaultManifest =
    gameKind === "werewolf" ? policy.werewolfDefault : policy.influenceDefault;
  const houseManifest =
    gameKind === "werewolf" ? policy.werewolfHouse : policy.influenceHouse;
  const primaryCatalogId = defaultManifest[0]?.catalogId ?? DEFAULT_MODEL_CATALOG_ID;
  const entry = modelCatalogEntryById(primaryCatalogId);
  const isCustomOverride =
    gameKind === "werewolf"
      ? policy.overrides.werewolfManifest !== null
      : policy.overrides.influenceManifest !== null;

  return {
    defaultManifest,
    houseManifest,
    primaryCatalogId,
    primaryDisplayName: entry?.displayName ?? primaryCatalogId,
    isCustomOverride,
    tierOverrides: policy.tierOverrides,
  };
}

/**
 * Computes `excludedCatalogIds` for a `standard_only` custom lobby:
 * excludes every documented playable non-Free model EXCEPT models present in
 * the room's own default or house manifests (so promo-week defaults always work).
 */
export function buildStandardOnlyExcludedCatalogIds(input: {
  defaultManifest: GameProviderManifest;
  houseManifest: GameProviderManifest;
  tierOverrides?: ModelTierOverrides;
}): string[] {
  const protectedIds = new Set<string>([
    ...input.defaultManifest.map((entry) => entry.catalogId),
    ...input.houseManifest.map((entry) => entry.catalogId),
  ]);
  const excluded: string[] = [];
  for (const model of MODEL_CATALOG) {
    if (!model.capabilities.supportsStructuredOutput) continue;
    if (preferredClaudeCatalogId(model.id) !== model.id) continue;
    if (isKatanaGrokSelection(model.id)) continue;
    if (protectedIds.has(model.id)) continue;
    if (modelPricingTier(model.id, input.tierOverrides) !== "free") {
      excluded.push(model.id);
    }
  }
  return excluded;
}

async function requireModelPolicyAdmin(db: SelectDb, userId: string): Promise<void> {
  if (!(await userHasAnyRole(db, userId, ["admin", "sysop"]))) {
    throw new ModelPolicyError("Model policy settings require admin access.", 403);
  }
}

/**
 * Shared eligibility predicate used by both the admin model-policy catalog projection
 * and tier-override write validation so the editor never offers overrides the API rejects (F-022).
 */
export function isPolicyTierEditableModel(catalogId: string): boolean {
  if (
    catalogId.startsWith("katana:gpt-6-luna")
    || isKatanaGrokSelection(catalogId)
    || preferredClaudeCatalogId(catalogId) !== catalogId
  ) {
    return false;
  }
  const model = modelCatalogEntryById(catalogId);
  return Boolean(
    model
    && model.capabilities.supportsStructuredOutput
    && model.metadata.documented
    && !isModelRetired(model.metadata.documented),
  );
}

function buildAdminCatalogEntries(
  tierOverrides: ModelTierOverrides,
): AdminModelCatalogPolicyEntry[] {
  return MODEL_CATALOG.filter((entry) => isPolicyTierEditableModel(entry.id)).map((entry) => {
    const defaultTier = defaultModelPricingTier(entry.id);
    const effectiveTier = modelPricingTier(entry.id, tierOverrides);
    const defaultAnchor = defaultFrontierAnchorCredits(entry.id);
    const effectiveAnchor = frontierAnchorCredits(entry.id, tierOverrides);
    const isOverridden = Object.hasOwn(tierOverrides, entry.id);
    return {
      catalogId: entry.id,
      providerProfileId: entry.providerProfileId,
      modelId: entry.modelId,
      displayName: entry.displayName,
      defaultTier,
      effectiveTier,
      defaultFrontierAnchorCredits: defaultAnchor,
      effectiveFrontierAnchorCredits: effectiveAnchor,
      isOverridden,
      frontierSeatCredits: frontierSeatCreditSchedule(entry.id, tierOverrides),
    };
  });
}

export async function readAdminModelPolicyView(
  db: SelectDb,
  actorUserId: string,
): Promise<AdminModelPolicyView> {
  await requireModelPolicyAdmin(db, actorUserId);
  const policy = await readModelPolicy(db);
  // Filter obsolete/retired stored overrides out of the editable map so submitting
  // changes for active models is never blocked by previously retired entries (F-022).
  const editableTierOverrides: Record<string, ModelTierOverride> = {};
  for (const [catalogId, override] of Object.entries(policy.tierOverrides)) {
    if (isPolicyTierEditableModel(catalogId)) {
      editableTierOverrides[catalogId] = override;
    }
  }
  return {
    codeDefaultManifest: codeDefaultManifest(),
    effective: {
      globalDefault: policy.globalDefault,
      influenceDefault: policy.influenceDefault,
      influenceHouse: policy.influenceHouse,
      werewolfDefault: policy.werewolfDefault,
      werewolfHouse: policy.werewolfHouse,
    },
    overrides: policy.overrides,
    tierOverrides: editableTierOverrides,
    models: buildAdminCatalogEntries(editableTierOverrides),
    updatedAt: policy.updatedAt,
    updatedBy: policy.updatedBy,
  };
}

function validateOptionalManifest(
  raw: unknown,
  label: string,
  cutoffs: Awaited<ReturnType<typeof readModelLifecycle>>["cutoffs"],
): GameProviderManifest | null | undefined {
  if (raw === undefined) return undefined;
  if (raw === null) return null;
  let normalized: GameProviderManifest;
  try {
    normalized = normalizeProviderManifest(raw);
  } catch (error) {
    throw new ModelPolicyError(
      `${label}: ${error instanceof Error ? error.message : "Invalid manifest"}`,
      400,
    );
  }
  for (const entry of normalized) {
    if (entry.catalogId.startsWith("katana:gpt-6-luna")) {
      throw new ModelPolicyError(`${label}: Luna must use the OpenAI Flex route.`, 400);
    }
    const model = modelCatalogEntryById(entry.catalogId);
    if (!model?.metadata.documented || !model.capabilities.supportsStructuredOutput) {
      throw new ModelPolicyError(
        `${label}: ${entry.catalogId} is not a documented gameplay-capable model.`,
        400,
      );
    }
  }
  try {
    assertCurrentGameModelRouting(
      {
        version: 1,
        defaultManifest: normalized,
        houseManifest: normalized,
        excludedCatalogIds: [],
        overrides: {},
      },
      cutoffs,
    );
  } catch (error) {
    throw new ModelPolicyError(
      `${label}: ${error instanceof Error ? error.message : "Model cutoff active"}`,
      400,
    );
  }
  return normalized;
}

function validateTierOverrides(raw: unknown): Record<string, ModelTierOverride> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new ModelPolicyError("tierOverrides must be an object keyed by catalogId.", 400);
  }
  const result: Record<string, ModelTierOverride> = {};
  for (const [catalogId, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!isPolicyTierEditableModel(catalogId)) {
      throw new ModelPolicyError(`Unknown, retired, or unsupported model "${catalogId}".`, 400);
    }
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      throw new ModelPolicyError(`Invalid tier override for "${catalogId}".`, 400);
    }
    const rec = value as Record<string, unknown>;
    const tier = rec.tier;
    if (
      typeof tier !== "string"
      || !(MODEL_PRICING_TIERS as readonly string[]).includes(tier)
    ) {
      throw new ModelPolicyError(`Invalid tier "${String(tier)}" for "${catalogId}".`, 400);
    }
    const typedTier = tier as ModelPricingTier;
    let anchor: number | undefined;
    if (typedTier === "frontier") {
      const rawAnchor = rec.frontierAnchorCredits;
      if (
        typeof rawAnchor !== "number"
        || !Number.isSafeInteger(rawAnchor)
        || rawAnchor < 5
        || rawAnchor > 2_000
      ) {
        throw new ModelPolicyError(
          `Frontier anchor credits for "${catalogId}" must be an integer between 5 and 2,000.`,
          400,
        );
      }
      anchor = rawAnchor;
    }

    // Keep stored overrides sparse: drop entries matching code defaults
    const defaultTier = defaultModelPricingTier(catalogId);
    const defaultAnchor = defaultFrontierAnchorCredits(catalogId);
    if (typedTier === defaultTier && (typedTier !== "frontier" || anchor === defaultAnchor)) {
      continue;
    }
    result[catalogId] =
      typedTier === "frontier"
        ? { tier: typedTier, frontierAnchorCredits: anchor }
        : { tier: typedTier };
  }
  return result;
}

export interface UpdateModelPolicyInput {
  defaultManifest?: GameProviderManifest | null;
  influenceManifest?: GameProviderManifest | null;
  influenceHouseManifest?: GameProviderManifest | null;
  werewolfManifest?: GameProviderManifest | null;
  werewolfHouseManifest?: GameProviderManifest | null;
  tierOverrides?: Record<string, ModelTierOverride>;
}

export async function updateAdminModelPolicy(
  db: DrizzleDB,
  actorUserId: string,
  input: UpdateModelPolicyInput,
): Promise<AdminModelPolicyView> {
  await requireModelPolicyAdmin(db, actorUserId);

  const validatedTiers =
    input.tierOverrides !== undefined
      ? validateTierOverrides(input.tierOverrides)
      : undefined;

  const nowIso = new Date().toISOString();

  await db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${MODEL_LIFECYCLE_KEY}))`);
    await requireModelPolicyAdmin(tx, actorUserId);
    const lifecycle = await readModelLifecycle(tx);
    const validatedDefault = validateOptionalManifest(
      input.defaultManifest,
      "Global default route",
      lifecycle.cutoffs,
    );
    const validatedInfluence = validateOptionalManifest(
      input.influenceManifest,
      "Influence default route",
      lifecycle.cutoffs,
    );
    const validatedInfluenceHouse = validateOptionalManifest(
      input.influenceHouseManifest,
      "Influence House route",
      lifecycle.cutoffs,
    );
    const validatedWerewolf = validateOptionalManifest(
      input.werewolfManifest,
      "Werewolf default route",
      lifecycle.cutoffs,
    );
    const validatedWerewolfHouse = validateOptionalManifest(
      input.werewolfHouseManifest,
      "Werewolf House route",
      lifecycle.cutoffs,
    );

    const [existingRow] = await tx
      .select({ value: schema.appSettings.value })
      .from(schema.appSettings)
      .where(eq(schema.appSettings.key, MODEL_POLICY_SETTINGS_KEY))
      .limit(1);
    const prev = parseStoredPolicy(existingRow?.value);

    const next: StoredModelPolicySettings = {
      tierOverrides: validatedTiers ?? prev.tierOverrides,
      updatedAt: nowIso,
      updatedBy: actorUserId,
    };

    const nextDefault =
      validatedDefault !== undefined ? validatedDefault : prev.defaultManifest ?? null;
    if (nextDefault) next.defaultManifest = nextDefault;

    const nextInfluence =
      validatedInfluence !== undefined ? validatedInfluence : prev.influenceManifest ?? null;
    if (nextInfluence) next.influenceManifest = nextInfluence;

    const nextInfluenceHouse =
      validatedInfluenceHouse !== undefined
        ? validatedInfluenceHouse
        : prev.influenceHouseManifest ?? null;
    if (nextInfluenceHouse) next.influenceHouseManifest = nextInfluenceHouse;

    const nextWerewolf =
      validatedWerewolf !== undefined ? validatedWerewolf : prev.werewolfManifest ?? null;
    if (nextWerewolf) next.werewolfManifest = nextWerewolf;

    const nextWerewolfHouse =
      validatedWerewolfHouse !== undefined
        ? validatedWerewolfHouse
        : prev.werewolfHouseManifest ?? null;
    if (nextWerewolfHouse) next.werewolfHouseManifest = nextWerewolfHouse;

    await tx
      .insert(schema.appSettings)
      .values({
        key: MODEL_POLICY_SETTINGS_KEY,
        value: JSON.stringify(next),
        updatedAt: nowIso,
      })
      .onConflictDoUpdate({
        target: schema.appSettings.key,
        set: { value: JSON.stringify(next), updatedAt: nowIso },
      });

    // Keep model_lifecycle.defaultManifest synced when Global Default is explicitly edited
    if (validatedDefault !== undefined) {
      const updatedLifecycle = {
        ...lifecycle,
        ...(validatedDefault ? { defaultManifest: validatedDefault } : { defaultManifest: undefined }),
      };
      await tx
        .insert(schema.appSettings)
        .values({
          key: MODEL_LIFECYCLE_KEY,
          value: JSON.stringify(updatedLifecycle),
          updatedAt: nowIso,
        })
        .onConflictDoUpdate({
          target: schema.appSettings.key,
          set: { value: JSON.stringify(updatedLifecycle), updatedAt: nowIso },
        });
    }
  });

  return readAdminModelPolicyView(db, actorUserId);
}

export type StoredPolicyManifestField =
  | "defaultManifest"
  | "influenceManifest"
  | "influenceHouseManifest"
  | "werewolfManifest"
  | "werewolfHouseManifest";

/**
 * Reads all stored `model_policy` override manifests so lifecycle migration previews
 * and stale-preview hashes include affected policy overrides (F-021).
 */
export async function readStoredModelPolicyManifests(
  db: SelectDb,
): Promise<Array<{ field: StoredPolicyManifestField; manifest: GameProviderManifest }>> {
  const [row] = await db
    .select({ value: schema.appSettings.value })
    .from(schema.appSettings)
    .where(eq(schema.appSettings.key, MODEL_POLICY_SETTINGS_KEY))
    .limit(1);
  if (!row) return [];
  const stored = parseStoredPolicy(row.value);
  const fields: StoredPolicyManifestField[] = [
    "defaultManifest",
    "influenceManifest",
    "influenceHouseManifest",
    "werewolfManifest",
    "werewolfHouseManifest",
  ];
  const result: Array<{ field: StoredPolicyManifestField; manifest: GameProviderManifest }> = [];
  for (const field of fields) {
    const normalized = safeNormalizeStoredManifest(stored[field], field);
    if (normalized) {
      result.push({ field, manifest: normalized });
    }
  }
  return result;
}

/**
 * Rewrites any stored `model_policy` override manifests referencing a cut-off source
 * model inside the `applyModelMigration` transaction so overrides stay aligned with
 * `model_lifecycle` cutoffs and never break new game creation (G-MEM-004).
 */
export async function migrateModelPolicyManifestsInTransaction(
  tx: Parameters<Parameters<DrizzleDB["transaction"]>[0]>[0],
  input: {
    sourceCatalogId: string;
    replaceManifest: (manifest: GameProviderManifest) => GameProviderManifest;
    updatedAt: string;
    updatedBy: string;
  },
): Promise<boolean> {
  const [existingRow] = await tx
    .select({ value: schema.appSettings.value })
    .from(schema.appSettings)
    .where(eq(schema.appSettings.key, MODEL_POLICY_SETTINGS_KEY))
    .limit(1);
  if (!existingRow) return false;

  const prev = parseStoredPolicy(existingRow.value);
  let changed = false;
  const migrateField = (
    raw: GameProviderManifest | null | undefined,
  ): GameProviderManifest | undefined => {
    if (!raw) return undefined;
    const normalized = safeNormalizeStoredManifest(raw, "migration_manifest");
    if (!normalized) {
      changed = true;
      return undefined;
    }
    if (!normalized.some((entry) => entry.catalogId === input.sourceCatalogId)) {
      return normalized;
    }
    changed = true;
    return input.replaceManifest(normalized);
  };

  const nextDefault = migrateField(prev.defaultManifest);
  const nextInfluence = migrateField(prev.influenceManifest);
  const nextInfluenceHouse = migrateField(prev.influenceHouseManifest);
  const nextWerewolf = migrateField(prev.werewolfManifest);
  const nextWerewolfHouse = migrateField(prev.werewolfHouseManifest);
  if (!changed) return false;

  const next: StoredModelPolicySettings = {
    ...(nextDefault ? { defaultManifest: nextDefault } : {}),
    ...(nextInfluence ? { influenceManifest: nextInfluence } : {}),
    ...(nextInfluenceHouse ? { influenceHouseManifest: nextInfluenceHouse } : {}),
    ...(nextWerewolf ? { werewolfManifest: nextWerewolf } : {}),
    ...(nextWerewolfHouse ? { werewolfHouseManifest: nextWerewolfHouse } : {}),
    tierOverrides: prev.tierOverrides,
    updatedAt: input.updatedAt,
    updatedBy: input.updatedBy,
  };

  await tx
    .insert(schema.appSettings)
    .values({
      key: MODEL_POLICY_SETTINGS_KEY,
      value: JSON.stringify(next),
      updatedAt: input.updatedAt,
    })
    .onConflictDoUpdate({
      target: schema.appSettings.key,
      set: { value: JSON.stringify(next), updatedAt: input.updatedAt },
    });
  return true;
}

export async function resetAdminModelPolicy(
  db: DrizzleDB,
  actorUserId: string,
  scope: "all" | "chains" | "tiers" = "all",
): Promise<AdminModelPolicyView> {
  await requireModelPolicyAdmin(db, actorUserId);
  const nowIso = new Date().toISOString();

  await db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${MODEL_LIFECYCLE_KEY}))`);
    await requireModelPolicyAdmin(tx, actorUserId);
    const [existingRow] = await tx
      .select({ value: schema.appSettings.value })
      .from(schema.appSettings)
      .where(eq(schema.appSettings.key, MODEL_POLICY_SETTINGS_KEY))
      .limit(1);
    const prev = parseStoredPolicy(existingRow?.value);

    const next: StoredModelPolicySettings = {
      ...(scope === "tiers"
        ? {
            ...(prev.defaultManifest ? { defaultManifest: prev.defaultManifest } : {}),
            ...(prev.influenceManifest ? { influenceManifest: prev.influenceManifest } : {}),
            ...(prev.influenceHouseManifest ? { influenceHouseManifest: prev.influenceHouseManifest } : {}),
            ...(prev.werewolfManifest ? { werewolfManifest: prev.werewolfManifest } : {}),
            ...(prev.werewolfHouseManifest ? { werewolfHouseManifest: prev.werewolfHouseManifest } : {}),
          }
        : {}),
      tierOverrides: scope === "chains" ? prev.tierOverrides : {},
      updatedAt: nowIso,
      updatedBy: actorUserId,
    };

    await tx
      .insert(schema.appSettings)
      .values({
        key: MODEL_POLICY_SETTINGS_KEY,
        value: JSON.stringify(next),
        updatedAt: nowIso,
      })
      .onConflictDoUpdate({
        target: schema.appSettings.key,
        set: { value: JSON.stringify(next), updatedAt: nowIso },
      });

    if (scope === "all" || scope === "chains") {
      const currentLifecycle = await readModelLifecycle(tx);
      const { defaultManifest: _drop, ...restLifecycle } = currentLifecycle;
      await tx
        .insert(schema.appSettings)
        .values({
          key: MODEL_LIFECYCLE_KEY,
          value: JSON.stringify(restLifecycle),
          updatedAt: nowIso,
        })
        .onConflictDoUpdate({
          target: schema.appSettings.key,
          set: { value: JSON.stringify(restLifecycle), updatedAt: nowIso },
        });
    }
  });

  return readAdminModelPolicyView(db, actorUserId);
}
