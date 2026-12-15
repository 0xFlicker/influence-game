import type { GameProviderManifest } from "@influence/engine/model-catalog";
import type {
  FrontierSeatCreditSchedule,
  ModelPricingTier,
  ModelTierOverride,
} from "@influence/engine/game-model-routing";
import { apiFetch } from "./api";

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
  overrides: {
    defaultManifest: GameProviderManifest | null;
    influenceManifest: GameProviderManifest | null;
    influenceHouseManifest: GameProviderManifest | null;
    werewolfManifest: GameProviderManifest | null;
    werewolfHouseManifest: GameProviderManifest | null;
  };
  tierOverrides: Record<string, ModelTierOverride>;
  models: AdminModelCatalogPolicyEntry[];
  updatedAt: string | null;
  updatedBy: string | null;
}

export interface UpdateAdminModelPolicyParams {
  defaultManifest?: GameProviderManifest | null;
  influenceManifest?: GameProviderManifest | null;
  influenceHouseManifest?: GameProviderManifest | null;
  werewolfManifest?: GameProviderManifest | null;
  werewolfHouseManifest?: GameProviderManifest | null;
  tierOverrides?: Record<string, ModelTierOverride>;
}

export async function getAdminModelPolicy(
  signal?: AbortSignal,
): Promise<AdminModelPolicyView> {
  return apiFetch<AdminModelPolicyView>("/api/admin/model-policy", { signal });
}

export async function updateAdminModelPolicy(
  body: UpdateAdminModelPolicyParams,
): Promise<AdminModelPolicyView> {
  return apiFetch<AdminModelPolicyView>("/api/admin/model-policy", {
    method: "PUT",
    body: JSON.stringify(body),
  });
}

export async function resetAdminModelPolicy(
  scope: "all" | "chains" | "tiers" = "all",
): Promise<AdminModelPolicyView> {
  return apiFetch<AdminModelPolicyView>("/api/admin/model-policy/reset", {
    method: "POST",
    body: JSON.stringify({ scope }),
  });
}
