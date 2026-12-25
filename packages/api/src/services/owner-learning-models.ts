export type OwnerLearningModelTier = "balanced" | "high_craft" | "flagship";

export type OwnerLearningReasoningEffort = "low" | "medium" | "high";
export type OwnerLearningServiceTier = "auto" | "flex" | "default";

export interface OwnerLearningModelTierSpec {
  tier: OwnerLearningModelTier;
  catalogId: string;
  modelId: string;
  reasoningEffort: OwnerLearningReasoningEffort;
  serviceTier: OwnerLearningServiceTier;
  label: string;
  tagline: string;
  description: string;
}

export const OWNER_LEARNING_DEFAULT_MODEL_TIER: OwnerLearningModelTier = "balanced";

export const OWNER_LEARNING_MODEL_TIER_ORDER: readonly OwnerLearningModelTier[] = [
  "balanced",
  "high_craft",
  "flagship",
] as const;

export const OWNER_LEARNING_MODEL_TIERS: Readonly<
  Record<OwnerLearningModelTier, OwnerLearningModelTierSpec>
> = {
  balanced: {
    tier: "balanced",
    catalogId: "openai:gpt-6.1-terra",
    modelId: "gpt-6.1-terra",
    reasoningEffort: "medium",
    serviceTier: "auto",
    label: "Balanced",
    tagline: "Standard coaching",
    description: "Fast, thorough coaching across recent games on standard latency.",
  },
  high_craft: {
    tier: "high_craft",
    catalogId: "openai:gpt-6.2-sol",
    modelId: "gpt-6.2-sol",
    reasoningEffort: "medium",
    serviceTier: "auto",
    label: "High-Craft",
    tagline: "Sharper synthesis",
    description: "Deeper social-strategy reads and surgical guidance rewrites.",
  },
  flagship: {
    tier: "flagship",
    catalogId: "openai:gpt-6.2-astra",
    modelId: "gpt-6.2-astra",
    reasoningEffort: "high",
    serviceTier: "auto",
    label: "Flagship",
    tagline: "Maximum depth",
    description: "Highest reasoning depth for complex multi-game pattern audits.",
  },
};

export interface OwnerLearningPublicModelTier {
  tier: OwnerLearningModelTier;
  label: string;
  tagline: string;
  description: string;
}

export const OWNER_LEARNING_PUBLIC_MODEL_TIERS: readonly OwnerLearningPublicModelTier[] =
  OWNER_LEARNING_MODEL_TIER_ORDER.map((tier) => {
    const spec = OWNER_LEARNING_MODEL_TIERS[tier];
    return {
      tier: spec.tier,
      label: spec.label,
      tagline: spec.tagline,
      description: spec.description,
    };
  });

export function isOwnerLearningModelTier(value: unknown): value is OwnerLearningModelTier {
  return value === "balanced" || value === "high_craft" || value === "flagship";
}

export function parseOwnerLearningModelTier(
  value: unknown,
  fallback: OwnerLearningModelTier = OWNER_LEARNING_DEFAULT_MODEL_TIER,
): OwnerLearningModelTier {
  if (value === undefined || value === null) return fallback;
  if (isOwnerLearningModelTier(value)) return value;
  throw new Error("modelTier must be one of balanced, high_craft, flagship");
}

export function getOwnerLearningModelTierSpec(
  tier: OwnerLearningModelTier = OWNER_LEARNING_DEFAULT_MODEL_TIER,
): OwnerLearningModelTierSpec {
  return OWNER_LEARNING_MODEL_TIERS[tier];
}

export function resolveOwnerLearningModelSpec(input: {
  modelTier?: OwnerLearningModelTier | null;
  selectedModel?: string | null;
}): OwnerLearningModelTierSpec {
  if (input.selectedModel) {
    for (const tier of OWNER_LEARNING_MODEL_TIER_ORDER) {
      const spec = OWNER_LEARNING_MODEL_TIERS[tier];
      if (input.selectedModel === spec.catalogId || input.selectedModel === spec.modelId) {
        return spec;
      }
    }
    // Preserve compatibility for historical/legacy reviews pinned to gpt-6-luna.
    if (input.selectedModel === "openai:gpt-6-luna" || input.selectedModel === "gpt-6-luna") {
      return {
        tier: "balanced",
        catalogId: "openai:gpt-6-luna",
        modelId: "gpt-6-luna",
        reasoningEffort: "low",
        serviceTier: "flex",
        label: "Legacy",
        tagline: "Legacy review",
        description: "Legacy Luna review configuration.",
      };
    }
  }
  return OWNER_LEARNING_MODEL_TIERS[input.modelTier ?? OWNER_LEARNING_DEFAULT_MODEL_TIER];
}

export function isCurrentOwnerLearningSelectedModel(selectedModel: string): boolean {
  return OWNER_LEARNING_MODEL_TIER_ORDER.some(
    (tier) => OWNER_LEARNING_MODEL_TIERS[tier].catalogId === selectedModel,
  );
}

export const OWNER_LEARNING_REVIEW_RESERVATION_REASON = "owner_learning_review" as const;

/** Rolling review cooldown in hours: 24h for Free, 0h (unlimited) for Game Master Pass. */
export const OWNER_LEARNING_FREE_ROLLING_HOURS = 24 as const;
export const OWNER_LEARNING_GAME_MASTER_ROLLING_HOURS = 0 as const;

/** House Credits required for credit-funded reviews / tier upgrades. */
export const OWNER_LEARNING_EXTRA_BALANCED_CREDITS = 20 as const;
export const OWNER_LEARNING_HIGH_CRAFT_CREDITS = 35 as const;
export const OWNER_LEARNING_FLAGSHIP_CREDITS = 75 as const;

export function ownerLearningReviewReservationId(reviewId: string): string {
  return `learning-review:${reviewId}`;
}

export interface OwnerLearningReviewCreditQuote {
  credits: number;
  requiresExplicitCreditOptIn: boolean;
  consumesEarnedCredit: boolean;
}

export function quoteOwnerLearningReviewCredits(input: {
  modelTier: OwnerLearningModelTier;
  hasEarnedReview: boolean;
  privileged: boolean;
  hasGameMasterPass: boolean;
}): OwnerLearningReviewCreditQuote {
  if (input.privileged) {
    return {
      credits: 0,
      requiresExplicitCreditOptIn: false,
      consumesEarnedCredit: input.hasEarnedReview,
    };
  }

  if (input.modelTier === "flagship") {
    return {
      credits: OWNER_LEARNING_FLAGSHIP_CREDITS,
      requiresExplicitCreditOptIn: true,
      consumesEarnedCredit: false,
    };
  }

  // Game Master Pass includes unlimited Balanced & High-Craft reviews at 0 credits.
  if (input.hasGameMasterPass) {
    return {
      credits: 0,
      requiresExplicitCreditOptIn: false,
      consumesEarnedCredit: false,
    };
  }

  if (input.modelTier === "high_craft") {
    return {
      credits: OWNER_LEARNING_HIGH_CRAFT_CREDITS,
      requiresExplicitCreditOptIn: true,
      consumesEarnedCredit: false,
    };
  }

  // modelTier === "balanced" (Free tier)
  if (input.hasEarnedReview) {
    return {
      credits: 0,
      requiresExplicitCreditOptIn: false,
      consumesEarnedCredit: true,
    };
  }
  return {
    credits: OWNER_LEARNING_EXTRA_BALANCED_CREDITS,
    requiresExplicitCreditOptIn: true,
    consumesEarnedCredit: false,
  };
}
