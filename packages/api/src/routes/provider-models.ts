import { GameModelRoutingError, readGameModelRouting, saveModelPreference } from "../services/game-model-routing.js";
import { Hono } from "hono";
import {
  createLlmClientFromEnv,
  isAnthropicAuthConfigured,
  isGeminiAuthConfigured,
  isOpenAIAuthConfigured,
  listLlmClientModelIds,
  MODEL_REASONING_POLICIES,
  MODEL_CATALOG, PROVIDER_PROFILES,
  modelCatalogEntryById,
  preferredClaudeCatalogId,
  isKatanaGrokSelection,
  modelPricingTier,
  frontierAnchorCredits,
  frontierSeatCreditSchedule,
  isModelEntitled,
  type ProviderProfileId,
} from "@influence/engine";
import {
  isValidAuthorizedFrontierCredits,
  MAX_AUTHORIZED_FRONTIER_CREDITS,
} from "../services/frontier-seat-billing.js";
import type { DrizzleDB } from "../db/index.js";
import { requireAuth, type AuthEnv } from "../middleware/auth.js";
import { readModelLifecycle } from "../services/model-lifecycle-settings.js";
import { readModelPolicy } from "../services/model-policy-settings.js";
import { hasActiveGameMasterSubscription } from "../services/stripe-billing.js";

function providerConfigured(
  providerProfileId: string,
  env: NodeJS.ProcessEnv,
): boolean {
  if (providerProfileId === "openai") return isOpenAIAuthConfigured(env);
  if (providerProfileId === "anthropic") return isAnthropicAuthConfigured(env);
  if (providerProfileId === "google") return isGeminiAuthConfigured(env);
  if (providerProfileId === "xai") return Boolean(env.XAI_API_KEY?.trim());
  if (providerProfileId === "katana") {
    return Boolean(
      env.API_KAT_IMGNAI_KEY?.trim()
      && env.API_KAT_IMGNAI_SECRET?.trim(),
    );
  }
  if (providerProfileId === "meta-muse") return Boolean(env.META_MUSE_API_KEY?.trim());
  if (providerProfileId === "lm-studio" || providerProfileId === "custom-openai-compatible") {
    return Boolean(env.INFLUENCE_LLM_BASE_URL?.trim());
  }
  return false;
}

export function createProviderModelRoutes(
  db: DrizzleDB,
  env: NodeJS.ProcessEnv = process.env,
  dependencies: {
    listModelIds?: (
      providerProfileId: ProviderProfileId,
      env: NodeJS.ProcessEnv,
    ) => Promise<readonly string[]>;
  } = {},
) {
  const app = new Hono<AuthEnv>();
  const listModelIds = dependencies.listModelIds ?? listConfiguredProviderModelIds;

  app.get("/api/provider-models", requireAuth(db), async (c) => {
    const privileged = c.get("userRoles").some(role => role === "admin" || role === "sysop");
    const hasGameMasterPass = privileged || (await hasActiveGameMasterSubscription(db, c.get("user").id));
    const inventory = await providerModelInventory(env, { privileged, hasGameMasterPass }, listModelIds, db);
    c.header("Cache-Control", "no-store");
    return c.json(inventory);
  });

  app.patch("/api/agent-profiles/:id/model-preference", requireAuth(db), async c => {
    const body = await c.req.json().catch(() => null);
    if (
      !body ||
      typeof body !== "object" ||
      Array.isArray(body) ||
      Object.keys(body).some(key => key !== "modelPreference" && key !== "acceptedMaxFrontierAnchor") ||
      !Object.hasOwn(body, "modelPreference")
    ) {
      return c.json({ error: "Provide modelPreference" }, 400);
    }
    let acceptedMaxFrontierAnchor: number | undefined;
    if (body.acceptedMaxFrontierAnchor !== undefined) {
      if (!isValidAuthorizedFrontierCredits(body.acceptedMaxFrontierAnchor)) {
        return c.json(
          { error: `acceptedMaxFrontierAnchor must be an integer between 0 and ${MAX_AUTHORIZED_FRONTIER_CREDITS}` },
          400,
        );
      }
      acceptedMaxFrontierAnchor = body.acceptedMaxFrontierAnchor;
    }
    try {
      return c.json(
        await saveModelPreference(db, c.get("user").id, c.req.param("id"), body.modelPreference, {
          acceptedMaxFrontierAnchor,
        }),
      );
    } catch (error) {
      return c.json(
        { error: error instanceof Error ? error.message : "Invalid preference" },
        error instanceof GameModelRoutingError ? error.status : 400,
      );
    }
  });
  app.get("/api/model-routing/games/:id", requireAuth(db), async c => {
    try { return c.json(await readGameModelRouting(db, c.get("user").id, c.req.param("id"))); }
    catch (error) { return c.json({ error: error instanceof Error ? error.message : "Model settings unavailable" }, error instanceof GameModelRoutingError ? error.status : 400); }
  });
  app.put("/api/model-routing/games/:id", requireAuth(db), async c => {
    const body = await c.req.json().catch(() => null);
    try { return c.json(await readGameModelRouting(db, c.get("user").id, c.req.param("id"), body)); }
    catch (error) { return c.json({ error: error instanceof Error ? error.message : "Invalid model settings" }, error instanceof GameModelRoutingError ? error.status : 400); }
  });
  return app;
}

async function listConfiguredProviderModelIds(
  providerProfileId: ProviderProfileId,
  env: NodeJS.ProcessEnv,
): Promise<readonly string[]> {
  const llm = createLlmClientFromEnv(env, {
    providerProfileId,
    maxRetries: 0,
    timeout: 5_000,
  });
  if (!llm) throw new Error("Provider is not configured");
  return await listLlmClientModelIds(llm.client);
}

export async function providerModelInventory(
  env: NodeJS.ProcessEnv,
  access: boolean | { privileged: boolean; hasGameMasterPass?: boolean },
  listModelIds = listConfiguredProviderModelIds,
  db?: Pick<DrizzleDB, "select">,
) {
    const privileged = typeof access === "boolean" ? access : access.privileged;
    const hasGameMasterPass = typeof access === "boolean" ? access : (privileged || Boolean(access.hasGameMasterPass));
    const staticCatalog = MODEL_CATALOG;
    const configuredProviderIds = Object.values(PROVIDER_PROFILES).map(profile => profile.id).filter(id => providerConfigured(id, env));
    const listings = await Promise.all(configuredProviderIds.map(async (providerProfileId) => {
      try {
        return {
          providerProfileId,
          modelIds: new Set(await listModelIds(providerProfileId, env)),
          available: true as const,
        };
      } catch {
        return {
          providerProfileId,
          modelIds: null,
          available: false as const,
        };
      }
    }));
    const listingByProvider = new Map(
      listings.map((listing) => [listing.providerProfileId, listing]),
    );
    const failedCount = listings.filter(listing => !listing.available).length;
    const status = failedCount === 0 ? "complete" as const
      : failedCount === listings.length ? "unavailable" as const : "partial" as const;
    const providers = listings.map(listing => ({
      providerProfileId: listing.providerProfileId,
      displayName: listing.providerProfileId === "lm-studio" ? "LM Studio" : PROVIDER_PROFILES[listing.providerProfileId].label,
      status: listing.available ? "complete" as const : "unavailable" as const,
    }));
    const catalogById = new Map(staticCatalog.map((entry) => [entry.id, entry]));
    for (const listing of listings) {
      if (!listing.available || !listing.modelIds) continue;
      for (const modelId of listing.modelIds) {
        const catalogId = `${listing.providerProfileId}:${modelId}`;
        const entry = modelCatalogEntryById(catalogId);
        // Experimental text models remain selectable for operators; inferred
        // capabilities are labelled rather than treated as paid qualification.
        if (entry) {
          catalogById.set(catalogId, entry);
        }
      }
    }
    const [settings, modelPolicy] = db
      ? await Promise.all([readModelLifecycle(db), readModelPolicy(db)])
      : [{ cutoffs: {}, defaultManifest: undefined }, null];
    const tierOverrides = modelPolicy?.tierOverrides;
    const catalog = [...catalogById.values()].filter(entry => entry.capabilities.supportsStructuredOutput
      && preferredClaudeCatalogId(entry.id) === entry.id
      && !isKatanaGrokSelection(entry.id)
      && (privileged || modelPricingTier(entry.id, tierOverrides) !== "operator"));
    const models = catalog.map((entry) => {
      const configured = providerConfigured(entry.providerProfileId, env);
      const listing = listingByProvider.get(entry.providerProfileId);
      const pricingTier = modelPricingTier(entry.id, tierOverrides);
      const entitled = isModelEntitled({ catalogId: entry.id }, { privileged, hasGameMasterPass, allowFrontier: true }, tierOverrides);
      const anchorCredits = frontierAnchorCredits(entry.id, tierOverrides);
      const frontierSeatCredits = frontierSeatCreditSchedule(entry.id, tierOverrides);
      return {
      catalogId: entry.id,
      providerProfileId: entry.providerProfileId,
      modelId: entry.modelId,
      displayName: entry.displayName,
      configured,
      available: !configured || !listing?.available
        ? null
        : listing.modelIds.has(entry.modelId),
      defaultReasoningPolicy: entry.defaultReasoningPolicy,
      allowedReasoningPolicies: MODEL_REASONING_POLICIES.filter(
        (policy) => policy === "action-policy" || entry.allowedReasoningEfforts.includes(policy),
      ),
      capabilities: entry.capabilities,
      notes: entry.notes ?? null,
      experimental: entry.evaluationStatus !== "game-ready",
      capabilityEvidence: entry.capabilityEvidence,
      metadata: entry.metadata,
      pricingTier,
      entitled,
      frontierAnchorCredits: anchorCredits,
      frontierSeatCredits,
    };
    });
  const cutoffs = Object.fromEntries(Object.entries(settings.cutoffs).map(([id, { cutoffDate, replacementCatalogId }]) => [id, { cutoffDate, replacementCatalogId }]));
  return {
    status,
    providers,
    models,
    cutoffs,
    defaultManifest: modelPolicy?.globalDefault ?? settings.defaultManifest,
    ...(modelPolicy
      ? {
          gameDefaults: {
            influence: modelPolicy.influenceDefault,
            influenceHouse: modelPolicy.influenceHouse,
            werewolf: modelPolicy.werewolfDefault,
            werewolfHouse: modelPolicy.werewolfHouse,
          },
        }
      : {}),
    entitlements: { privileged, hasGameMasterPass },
  };
}
