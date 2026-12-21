"use client";

import { useEffect, useMemo, useState } from "react";
import {
  MODEL_CATALOG,
  MODEL_REASONING_POLICIES,
  modelCatalogEntryById,
  type GameProviderManifest,
} from "@influence/engine/model-catalog";
import {
  frontierSeatCreditSchedule,
  quoteFrontierSeatCredits,
  type ModelPricingTier,
  type ModelTierOverride,
} from "@influence/engine/game-model-routing";
import type { HouseModelCutoffs } from "@influence/engine/model-route-metadata";
import {
  getProviderModels,
  type GameProviderManifestEntry,
  type ProviderModelInventoryEntry,
} from "@/lib/api";
import {
  getAdminModelPolicy,
  resetAdminModelPolicy,
  updateAdminModelPolicy,
  type AdminModelCatalogPolicyEntry,
  type AdminModelPolicyView,
} from "@/lib/model-policy-api";
import {
  ProviderRouteEditor,
  type ProviderRouteEntry,
} from "./games/new/create-game-form";

type RouteSurfaceKey =
  | "influenceManifest"
  | "influenceHouseManifest"
  | "werewolfManifest"
  | "werewolfHouseManifest";

interface SurfaceConfig {
  key: RouteSurfaceKey;
  effectiveKey: keyof AdminModelPolicyView["effective"];
  title: string;
  inheritLabel: string;
  description: string;
  labelPrefix: string;
}

const OVERRIDE_SURFACES: readonly SurfaceConfig[] = [
  {
    key: "influenceManifest",
    effectiveKey: "influenceDefault",
    title: "Influence · Contestants & Bots",
    inheritLabel: "Inherits Global Default",
    description: "Default model chain for bots and players using the room default in new Influence games.",
    labelPrefix: "Influence ",
  },
  {
    key: "influenceHouseManifest",
    effectiveKey: "influenceHouse",
    title: "Influence · House Narrator",
    inheritLabel: "Inherits Influence Contestants",
    description: "Model chain for Influence summaries, episode framing, and House moderation turns.",
    labelPrefix: "Influence House ",
  },
  {
    key: "werewolfManifest",
    effectiveKey: "werewolfDefault",
    title: "Werewolf · Contestants & Bots",
    inheritLabel: "Inherits Global Default",
    description: "Default model chain for village seats in new Werewolf games (great for themed model weeks).",
    labelPrefix: "Werewolf ",
  },
  {
    key: "werewolfHouseManifest",
    effectiveKey: "werewolfHouse",
    title: "Werewolf · House Narrator",
    inheritLabel: "Inherits Werewolf Contestants",
    description: "Model chain for Werewolf dawn/night recaps, episode titles, and House narration.",
    labelPrefix: "Werewolf House ",
  },
];

type TierFilter = "all" | ModelPricingTier | "modified";

const TIER_LABELS: Record<ModelPricingTier, string> = {
  free: "Free",
  pro_included: "Pro Included",
  frontier: "Frontier",
  operator: "Operator-Only",
};

const TIER_BADGE_STYLES: Record<ModelPricingTier, string> = {
  free: "border-emerald-400/30 bg-emerald-500/10 text-emerald-200",
  pro_included: "border-indigo-400/30 bg-indigo-500/10 text-indigo-200",
  frontier: "border-amber-400/35 bg-amber-500/10 text-amber-200",
  operator: "border-white/15 bg-white/[0.05] text-white/60",
};

let nextPolicyRouteId = 1;

function manifestToUiEntries(manifest: GameProviderManifest): ProviderRouteEntry[] {
  return manifest.map((entry) => ({
    catalogId: entry.catalogId,
    reasoningPolicy:
      entry.reasoningPolicy ??
      modelCatalogEntryById(entry.catalogId)?.defaultReasoningPolicy ??
      "medium",
    ...(entry.maxCallsPerGame !== undefined
      ? { maxCallsPerGame: entry.maxCallsPerGame }
      : {}),
    uiId: `policy-route-${nextPolicyRouteId++}`,
  }));
}

function uiEntriesToManifest(
  entries: ProviderRouteEntry[],
): GameProviderManifestEntry[] {
  return entries.map(({ catalogId, reasoningPolicy, maxCallsPerGame }) => ({
    catalogId,
    reasoningPolicy,
    ...(maxCallsPerGame !== undefined ? { maxCallsPerGame } : {}),
  }));
}

function describeManifestSummary(manifest: GameProviderManifest): string {
  if (manifest.length === 0) return "No models configured";
  const primary = manifest[0]!;
  const primaryName =
    modelCatalogEntryById(primary.catalogId)?.displayName ?? primary.catalogId;
  const fallbackCount = manifest.length - 1;
  return fallbackCount > 0
    ? `${primaryName} · +${fallbackCount} ${fallbackCount === 1 ? "fallback" : "fallbacks"}`
    : `${primaryName} · no fallbacks`;
}

type EditorModelOption = Pick<
  ProviderModelInventoryEntry,
  | "catalogId"
  | "displayName"
  | "configured"
  | "available"
  | "defaultReasoningPolicy"
  | "allowedReasoningPolicies"
  | "metadata"
> & { supportsImageInput?: boolean };

const FALLBACK_MODEL_OPTIONS: EditorModelOption[] = MODEL_CATALOG.map((model) => ({
  catalogId: model.id,
  displayName: model.displayName,
  configured: true,
  available: null,
  defaultReasoningPolicy: model.defaultReasoningPolicy,
  allowedReasoningPolicies: MODEL_REASONING_POLICIES.filter(
    (policy) =>
      policy === "action-policy" || model.allowedReasoningEfforts.includes(policy),
  ),
  supportsImageInput: model.capabilities.supportsImageInput,
  metadata: model.metadata,
}));

export function AdminModelsPanel() {
  const [policy, setPolicy] = useState<AdminModelPolicyView | null>(null);
  const [models, setModels] = useState<EditorModelOption[]>(FALLBACK_MODEL_OPTIONS);
  const [cutoffs, setCutoffs] = useState<HouseModelCutoffs>({});
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);

  // Draft default & override chains
  const [globalRoute, setGlobalRoute] = useState<ProviderRouteEntry[]>([]);
  const [surfaceOverrides, setSurfaceOverrides] = useState<
    Record<RouteSurfaceKey, ProviderRouteEntry[] | null>
  >({
    influenceManifest: null,
    influenceHouseManifest: null,
    werewolfManifest: null,
    werewolfHouseManifest: null,
  });
  const [expandedSurface, setExpandedSurface] = useState<RouteSurfaceKey | null>(null);
  const [chainsDirty, setChainsDirty] = useState(false);

  // Draft tier overrides
  const [tierDrafts, setTierDrafts] = useState<Record<string, ModelTierOverride>>({});
  const [tiersDirty, setTiersDirty] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const [tierFilter, setTierFilter] = useState<TierFilter>("all");

  // Save/reset status
  const [busy, setBusy] = useState<"chains" | "tiers" | "reset-chains" | "reset-tiers" | "reset-all" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  function hydrateChainsFromPolicy(view: AdminModelPolicyView) {
    setPolicy((prev) =>
      prev
        ? {
            ...prev,
            effective: view.effective,
            overrides: view.overrides,
            updatedAt: view.updatedAt,
            updatedBy: view.updatedBy,
          }
        : view,
    );
    setGlobalRoute(manifestToUiEntries(view.effective.globalDefault));
    setSurfaceOverrides({
      influenceManifest: view.overrides.influenceManifest
        ? manifestToUiEntries(view.overrides.influenceManifest)
        : null,
      influenceHouseManifest: view.overrides.influenceHouseManifest
        ? manifestToUiEntries(view.overrides.influenceHouseManifest)
        : null,
      werewolfManifest: view.overrides.werewolfManifest
        ? manifestToUiEntries(view.overrides.werewolfManifest)
        : null,
      werewolfHouseManifest: view.overrides.werewolfHouseManifest
        ? manifestToUiEntries(view.overrides.werewolfHouseManifest)
        : null,
    });
    setChainsDirty(false);
  }

  function hydrateTiersFromPolicy(view: AdminModelPolicyView) {
    setPolicy((prev) =>
      prev
        ? {
            ...prev,
            tierOverrides: view.tierOverrides,
            models: view.models,
            updatedAt: view.updatedAt,
            updatedBy: view.updatedBy,
          }
        : view,
    );
    setTierDrafts({ ...view.tierOverrides });
    setTiersDirty(false);
  }

  function hydrateFromPolicy(view: AdminModelPolicyView) {
    setPolicy(view);
    setGlobalRoute(manifestToUiEntries(view.effective.globalDefault));
    setSurfaceOverrides({
      influenceManifest: view.overrides.influenceManifest
        ? manifestToUiEntries(view.overrides.influenceManifest)
        : null,
      influenceHouseManifest: view.overrides.influenceHouseManifest
        ? manifestToUiEntries(view.overrides.influenceHouseManifest)
        : null,
      werewolfManifest: view.overrides.werewolfManifest
        ? manifestToUiEntries(view.overrides.werewolfManifest)
        : null,
      werewolfHouseManifest: view.overrides.werewolfHouseManifest
        ? manifestToUiEntries(view.overrides.werewolfHouseManifest)
        : null,
    });
    setTierDrafts({ ...view.tierOverrides });
    setChainsDirty(false);
    setTiersDirty(false);
  }

  useEffect(() => {
    let active = true;
    const controller = new AbortController();
    Promise.all([
      getAdminModelPolicy(controller.signal),
      getProviderModels().catch(() => null),
    ])
      .then(([policyView, inventory]) => {
        if (!active) return;
        hydrateFromPolicy(policyView);
        if (inventory) {
          setCutoffs(inventory.cutoffs ?? {});
          setModels(
            inventory.models.map((model) => ({
              catalogId: model.catalogId,
              displayName: model.displayName,
              configured: model.configured,
              available: model.available,
              defaultReasoningPolicy: model.defaultReasoningPolicy,
              allowedReasoningPolicies: model.allowedReasoningPolicies,
              supportsImageInput: model.capabilities.supportsImageInput,
              metadata: model.metadata,
            })),
          );
        }
        setLoading(false);
      })
      .catch((cause) => {
        if (!active || controller.signal.aborted) return;
        setLoadError(
          cause instanceof Error ? cause.message : "Could not load model policy.",
        );
        setLoading(false);
      });
    return () => {
      active = false;
      controller.abort();
    };
  }, []);

  function effectiveManifestForSurface(key: RouteSurfaceKey): GameProviderManifest {
    const draftOverride = surfaceOverrides[key];
    if (draftOverride) return uiEntriesToManifest(draftOverride);
    const globalManifest = uiEntriesToManifest(globalRoute);
    if (key === "influenceHouseManifest") {
      return surfaceOverrides.influenceManifest
        ? uiEntriesToManifest(surfaceOverrides.influenceManifest)
        : globalManifest;
    }
    if (key === "werewolfHouseManifest") {
      return surfaceOverrides.werewolfManifest
        ? uiEntriesToManifest(surfaceOverrides.werewolfManifest)
        : globalManifest;
    }
    return globalManifest;
  }

  function enableSurfaceOverride(key: RouteSurfaceKey) {
    const inherited = effectiveManifestForSurface(key);
    setSurfaceOverrides((prev) => ({
      ...prev,
      [key]: manifestToUiEntries(inherited),
    }));
    setExpandedSurface(key);
    setChainsDirty(true);
    setNotice(null);
    setError(null);
  }

  function clearSurfaceOverride(key: RouteSurfaceKey) {
    setSurfaceOverrides((prev) => ({
      ...prev,
      [key]: null,
    }));
    if (expandedSurface === key) setExpandedSurface(null);
    setChainsDirty(true);
    setNotice(null);
    setError(null);
  }

  function updateSurfaceEntries(key: RouteSurfaceKey, next: ProviderRouteEntry[]) {
    setSurfaceOverrides((prev) => ({ ...prev, [key]: next }));
    setChainsDirty(true);
    setNotice(null);
    setError(null);
  }

  function effectiveTierForModel(entry: AdminModelCatalogPolicyEntry): ModelPricingTier {
    return tierDrafts[entry.catalogId]?.tier ?? entry.defaultTier;
  }

  function effectiveAnchorForModel(entry: AdminModelCatalogPolicyEntry): number | null {
    const tier = effectiveTierForModel(entry);
    if (tier !== "frontier") return null;
    const override = tierDrafts[entry.catalogId];
    if (override?.tier === "frontier" && typeof override.frontierAnchorCredits === "number") {
      return override.frontierAnchorCredits;
    }
    return entry.defaultFrontierAnchorCredits ?? 150;
  }

  function isModelDraftModified(entry: AdminModelCatalogPolicyEntry): boolean {
    const tier = effectiveTierForModel(entry);
    if (tier !== entry.defaultTier) return true;
    if (tier === "frontier") {
      return effectiveAnchorForModel(entry) !== entry.defaultFrontierAnchorCredits;
    }
    return false;
  }

  function setModelTier(entry: AdminModelCatalogPolicyEntry, nextTier: ModelPricingTier) {
    setTierDrafts((prev) => {
      const next = { ...prev };
      const anchor =
        nextTier === "frontier"
          ? prev[entry.catalogId]?.frontierAnchorCredits ??
            entry.defaultFrontierAnchorCredits ??
            150
          : undefined;
      if (
        nextTier === entry.defaultTier &&
        (nextTier !== "frontier" || anchor === entry.defaultFrontierAnchorCredits)
      ) {
        delete next[entry.catalogId];
      } else {
        next[entry.catalogId] =
          nextTier === "frontier"
            ? { tier: "frontier", frontierAnchorCredits: anchor }
            : { tier: nextTier };
      }
      return next;
    });
    setTiersDirty(true);
    setNotice(null);
    setError(null);
  }

  function setModelAnchor(entry: AdminModelCatalogPolicyEntry, rawAnchor: number) {
    const sanitized = Number.isFinite(rawAnchor) ? Math.round(rawAnchor) : 150;
    setTierDrafts((prev) => {
      const next = { ...prev };
      if (
        entry.defaultTier === "frontier" &&
        sanitized === entry.defaultFrontierAnchorCredits
      ) {
        delete next[entry.catalogId];
      } else {
        next[entry.catalogId] = {
          tier: "frontier",
          frontierAnchorCredits: sanitized,
        };
      }
      return next;
    });
    setTiersDirty(true);
    setNotice(null);
    setError(null);
  }

  function resetSingleModel(entry: AdminModelCatalogPolicyEntry) {
    setTierDrafts((prev) => {
      const next = { ...prev };
      delete next[entry.catalogId];
      return next;
    });
    setTiersDirty(true);
    setNotice(null);
    setError(null);
  }

  async function saveChains() {
    setBusy("chains");
    setError(null);
    setNotice(null);
    try {
      const updated = await updateAdminModelPolicy({
        defaultManifest: uiEntriesToManifest(globalRoute),
        influenceManifest: surfaceOverrides.influenceManifest
          ? uiEntriesToManifest(surfaceOverrides.influenceManifest)
          : null,
        influenceHouseManifest: surfaceOverrides.influenceHouseManifest
          ? uiEntriesToManifest(surfaceOverrides.influenceHouseManifest)
          : null,
        werewolfManifest: surfaceOverrides.werewolfManifest
          ? uiEntriesToManifest(surfaceOverrides.werewolfManifest)
          : null,
        werewolfHouseManifest: surfaceOverrides.werewolfHouseManifest
          ? uiEntriesToManifest(surfaceOverrides.werewolfHouseManifest)
          : null,
      });
      hydrateChainsFromPolicy(updated);
      setNotice("Default model chains saved. Newly created games will use these routes immediately.");
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not save default chains.");
    } finally {
      setBusy(null);
    }
  }

  async function saveTiers() {
    setBusy("tiers");
    setError(null);
    setNotice(null);
    try {
      const updated = await updateAdminModelPolicy({
        tierOverrides: tierDrafts,
      });
      hydrateTiersFromPolicy(updated);
      setNotice("Model categories and Frontier credit anchors saved. Pickers and upcoming games updated.");
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not save model categories.");
    } finally {
      setBusy(null);
    }
  }

  async function handleReset(scope: "chains" | "tiers" | "all") {
    const busyKey =
      scope === "chains"
        ? "reset-chains"
        : scope === "tiers"
          ? "reset-tiers"
          : "reset-all";
    setBusy(busyKey);
    setError(null);
    setNotice(null);
    try {
      const updated = await resetAdminModelPolicy(scope);
      if (scope === "chains") {
        hydrateChainsFromPolicy(updated);
      } else if (scope === "tiers") {
        hydrateTiersFromPolicy(updated);
      } else {
        hydrateFromPolicy(updated);
      }
      setNotice(
        scope === "chains"
          ? "Default model chains reset to code defaults."
          : scope === "tiers"
            ? "Model categories and Frontier prices reset to code defaults."
            : "All model policy overrides reset to code defaults.",
      );
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Reset failed.");
    } finally {
      setBusy(null);
    }
  }

  const catalogModels = useMemo(() => policy?.models ?? [], [policy]);

  const tierCounts = useMemo(() => {
    const counts: Record<TierFilter, number> = {
      all: catalogModels.length,
      free: 0,
      pro_included: 0,
      frontier: 0,
      operator: 0,
      modified: 0,
    };
    for (const model of catalogModels) {
      const tier = tierDrafts[model.catalogId]?.tier ?? model.defaultTier;
      counts[tier] += 1;
      const modified =
        tier !== model.defaultTier ||
        (tier === "frontier" &&
          (tierDrafts[model.catalogId]?.frontierAnchorCredits ??
            model.defaultFrontierAnchorCredits ??
            150) !== model.defaultFrontierAnchorCredits);
      if (modified) counts.modified += 1;
    }
    return counts;
  }, [catalogModels, tierDrafts]);

  const filteredModels = useMemo(() => {
    const needle = searchQuery.trim().toLowerCase();
    return catalogModels.filter((model) => {
      const tier = tierDrafts[model.catalogId]?.tier ?? model.defaultTier;
      const modified =
        tier !== model.defaultTier ||
        (tier === "frontier" &&
          (tierDrafts[model.catalogId]?.frontierAnchorCredits ??
            model.defaultFrontierAnchorCredits ??
            150) !== model.defaultFrontierAnchorCredits);
      if (tierFilter === "modified" && !modified) return false;
      if (tierFilter !== "all" && tierFilter !== "modified" && tier !== tierFilter) {
        return false;
      }
      if (!needle) return true;
      return (
        model.displayName.toLowerCase().includes(needle) ||
        model.catalogId.toLowerCase().includes(needle) ||
        model.providerProfileId.toLowerCase().includes(needle)
      );
    });
  }, [catalogModels, searchQuery, tierFilter, tierDrafts]);

  if (loading) {
    return (
      <section className="mb-8 rounded-xl border border-white/10 bg-white/[0.02] p-6">
        <p className="text-sm text-white/60">Loading model policy controls…</p>
      </section>
    );
  }

  if (loadError || !policy) {
    return (
      <section className="mb-8 rounded-xl border border-red-400/25 bg-red-500/10 p-6">
        <p role="alert" className="text-sm text-red-200">
          {loadError ?? "Model policy is unavailable."}
        </p>
      </section>
    );
  }

  const activeOverrideCount = Object.values(surfaceOverrides).filter(Boolean).length;

  return (
    <div className="space-y-8 mb-8">
      {/* Status banners */}
      {error && (
        <div
          role="alert"
          className="rounded-xl border border-red-400/30 bg-red-500/10 px-4 py-3 text-sm text-red-200"
        >
          {error}
        </div>
      )}
      {notice && (
        <div
          role="status"
          className="rounded-xl border border-emerald-400/30 bg-emerald-500/10 px-4 py-3 text-sm text-emerald-200"
        >
          {notice}
        </div>
      )}

      {/* Section 1: Default Model & Fallback Chains */}
      <section
        className="rounded-xl border border-white/10 bg-white/[0.02] p-6 space-y-6"
        aria-labelledby="admin-model-defaults-title"
      >
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div>
            <h2
              id="admin-model-defaults-title"
              className="text-lg font-semibold text-white"
            >
              Default model &amp; fallback chains
            </h2>
            <p className="mt-1 max-w-2xl text-sm text-white/65">
              Set the global default route used by new games and optionally override
              Influence, Werewolf, or House Narrator chains independently. Changes apply
              only to newly created games — waiting, live, and completed games keep their
              sealed routes.
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              disabled={busy !== null}
              onClick={() => void handleReset("chains")}
              className="rounded-lg border border-white/15 px-3 py-2 text-xs font-medium text-white/70 transition-colors hover:border-white/30 hover:text-white disabled:opacity-40"
            >
              {busy === "reset-chains" ? "Resetting…" : "Reset chains"}
            </button>
            <button
              type="button"
              disabled={busy !== null || !chainsDirty}
              onClick={() => void saveChains()}
              className="rounded-lg bg-indigo-600 px-4 py-2 text-xs font-semibold text-white transition-colors hover:bg-indigo-500 disabled:cursor-not-allowed disabled:opacity-40"
            >
              {busy === "chains" ? "Saving…" : chainsDirty ? "Save chains" : "Chains saved"}
            </button>
          </div>
        </div>

        {/* Global default chain */}
        <div className="rounded-xl border border-indigo-400/25 bg-indigo-500/[0.04] p-5 space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <div className="flex items-center gap-2">
                <h3 className="text-sm font-semibold text-white">Global Default Chain</h3>
                <span className="rounded-full border border-indigo-400/30 bg-indigo-500/15 px-2.5 py-0.5 text-[11px] font-medium text-indigo-200">
                  {policy.overrides.defaultManifest ? "Admin override" : "Code default"}
                </span>
              </div>
              <p className="mt-0.5 text-xs text-white/55">
                Used everywhere an individual surface inherits the global default. Synced
                with Model Lifecycle defaults.
              </p>
            </div>
            <span className="font-mono text-xs text-white/65">
              {describeManifestSummary(uiEntriesToManifest(globalRoute))}
            </span>
          </div>

          <ProviderRouteEditor
            labelPrefix="Global "
            entries={globalRoute}
            models={models}
            visualMode={false}
            activeRoute={uiEntriesToManifest(globalRoute)}
            cutoffs={cutoffs}
            onChange={(next) => {
              setGlobalRoute(next);
              setChainsDirty(true);
              setNotice(null);
              setError(null);
            }}
          />
        </div>

        {/* Per-game & House optional overrides */}
        <div className="space-y-3">
          <div className="flex flex-wrap items-baseline justify-between gap-2">
            <h3 className="text-sm font-semibold text-white">
              Per-game &amp; House overrides
            </h3>
            <span className="text-xs text-white/50 tabular-nums">
              {activeOverrideCount === 0
                ? "All surfaces inherit Global Default"
                : `${activeOverrideCount} custom ${activeOverrideCount === 1 ? "override" : "overrides"} active`}
            </span>
          </div>

          <div className="grid gap-4 lg:grid-cols-2">
            {OVERRIDE_SURFACES.map((surface) => {
              const overrideEntries = surfaceOverrides[surface.key];
              const isCustom = overrideEntries !== null;
              const isExpanded = isCustom && expandedSurface === surface.key;
              const effectiveSummary = describeManifestSummary(
                effectiveManifestForSurface(surface.key),
              );

              return (
                <div
                  key={surface.key}
                  className={`rounded-xl border p-4 transition-colors ${
                    isExpanded ? "lg:col-span-2" : ""
                  } ${
                    isCustom
                      ? "border-amber-400/35 bg-amber-500/[0.05]"
                      : "border-white/10 bg-white/[0.015]"
                  }`}
                >
                  <div className="flex flex-wrap items-start justify-between gap-3">
                    <div className="min-w-0">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="text-sm font-semibold text-white">
                          {surface.title}
                        </span>
                        <span
                          className={`rounded-full border px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wider ${
                            isCustom
                              ? "border-amber-400/40 bg-amber-500/15 text-amber-200"
                              : "border-white/15 bg-white/[0.05] text-white/55"
                          }`}
                        >
                          {isCustom ? "Custom override" : surface.inheritLabel}
                        </span>
                      </div>
                      <p className="mt-1 text-xs text-white/55">{surface.description}</p>
                      <p className="mt-2 font-mono text-xs text-white/80">
                        Effective: {effectiveSummary}
                      </p>
                    </div>

                    <div className="flex items-center gap-2 shrink-0">
                      {isCustom ? (
                        <>
                          <button
                            type="button"
                            onClick={() =>
                              setExpandedSurface(isExpanded ? null : surface.key)
                            }
                            className="rounded-md border border-white/15 px-2.5 py-1.5 text-xs text-white/80 hover:border-white/30 hover:text-white"
                          >
                            {isExpanded ? "Collapse" : "Edit route"}
                          </button>
                          <button
                            type="button"
                            onClick={() => clearSurfaceOverride(surface.key)}
                            className="rounded-md border border-white/10 px-2.5 py-1.5 text-xs text-white/60 hover:border-amber-400/40 hover:text-amber-200"
                          >
                            Use inherited
                          </button>
                        </>
                      ) : (
                        <button
                          type="button"
                          onClick={() => enableSurfaceOverride(surface.key)}
                          className="rounded-md border border-indigo-400/35 bg-indigo-500/10 px-3 py-1.5 text-xs font-medium text-indigo-200 hover:bg-indigo-500/20"
                        >
                          Customize override
                        </button>
                      )}
                    </div>
                  </div>

                  {isExpanded && overrideEntries && (
                    <div className="mt-4 border-t border-white/10 pt-4">
                      <ProviderRouteEditor
                        labelPrefix={surface.labelPrefix}
                        entries={overrideEntries}
                        models={models}
                        visualMode={false}
                        activeRoute={uiEntriesToManifest(overrideEntries)}
                        cutoffs={cutoffs}
                        onChange={(next) => updateSurfaceEntries(surface.key, next)}
                      />
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </div>
      </section>

      {/* Section 2: Model Categories & Frontier Pricing */}
      <section
        className="rounded-xl border border-white/10 bg-white/[0.02] p-6 space-y-5"
        aria-labelledby="admin-model-categories-title"
      >
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div>
            <h2
              id="admin-model-categories-title"
              className="text-lg font-semibold text-white"
            >
              Model categories &amp; Frontier pricing
            </h2>
            <p className="mt-1 max-w-2xl text-sm text-white/65">
              Promote or restrict playable models between Free, Pro Included (Game Master
              Pass), Frontier (per-seat credits scaled by player count), and Operator-Only.
              Changes take effect immediately for pickers and upcoming game starts.
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              disabled={busy !== null}
              onClick={() => void handleReset("tiers")}
              className="rounded-lg border border-white/15 px-3 py-2 text-xs font-medium text-white/70 transition-colors hover:border-white/30 hover:text-white disabled:opacity-40"
            >
              {busy === "reset-tiers" ? "Resetting…" : "Reset categories"}
            </button>
            <button
              type="button"
              disabled={busy !== null || !tiersDirty}
              onClick={() => void saveTiers()}
              className="rounded-lg bg-indigo-600 px-4 py-2 text-xs font-semibold text-white transition-colors hover:bg-indigo-500 disabled:cursor-not-allowed disabled:opacity-40"
            >
              {busy === "tiers"
                ? "Saving…"
                : tiersDirty
                  ? "Save categories"
                  : "Categories saved"}
            </button>
          </div>
        </div>

        {/* Search + Tier filter pills */}
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap gap-1.5" role="tablist" aria-label="Filter models by tier">
            {(
              [
                { id: "all", label: "All" },
                { id: "free", label: "Free" },
                { id: "pro_included", label: "Pro Included" },
                { id: "frontier", label: "Frontier" },
                { id: "operator", label: "Operator-Only" },
                { id: "modified", label: "Modified" },
              ] as const
            ).map((tab) => (
              <button
                key={tab.id}
                type="button"
                role="tab"
                aria-selected={tierFilter === tab.id}
                onClick={() => setTierFilter(tab.id)}
                className={`rounded-lg border px-3 py-1.5 text-xs font-medium transition-colors tabular-nums ${
                  tierFilter === tab.id
                    ? "border-indigo-400/50 bg-indigo-500/20 text-white"
                    : "border-white/10 bg-white/[0.02] text-white/60 hover:border-white/25 hover:text-white"
                }`}
              >
                {tab.label} ({tierCounts[tab.id]})
              </button>
            ))}
          </div>

          <input
            type="search"
            aria-label="Filter models"
            value={searchQuery}
            onChange={(event) => setSearchQuery(event.target.value)}
            placeholder="Search by model name or ID…"
            className="w-full sm:w-64 rounded-lg border border-white/15 bg-black/30 px-3 py-1.5 text-xs text-white placeholder:text-white/35 focus:border-indigo-400 focus:outline-none"
          />
        </div>

        {/* Model tier table */}
        <div className="overflow-x-auto rounded-xl border border-white/10">
          <table className="w-full text-left text-xs">
            <thead className="border-b border-white/10 bg-white/[0.03] text-[11px] uppercase tracking-wider text-white/50">
              <tr>
                <th className="px-4 py-3 font-semibold">Model</th>
                <th className="px-4 py-3 font-semibold">Category</th>
                <th className="px-4 py-3 font-semibold">10p Anchor (cr)</th>
                <th className="px-4 py-3 font-semibold">Effective Seat Cost</th>
                <th className="px-4 py-3 font-semibold text-right">Override</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-white/10">
              {filteredModels.map((model) => {
                const effectiveTier = effectiveTierForModel(model);
                const anchor = effectiveAnchorForModel(model);
                const modified = isModelDraftModified(model);
                const schedule =
                  effectiveTier === "frontier"
                    ? frontierSeatCreditSchedule(model.catalogId, tierDrafts)
                    : null;
                const werewolf6p =
                  effectiveTier === "frontier"
                    ? quoteFrontierSeatCredits({
                        catalogId: model.catalogId,
                        gameKind: "werewolf",
                        playerCount: 6,
                        overrides: tierDrafts,
                      })
                    : null;

                return (
                  <tr
                    key={model.catalogId}
                    className={modified ? "bg-amber-500/[0.04]" : "hover:bg-white/[0.015]"}
                  >
                    <td className="px-4 py-3 align-middle">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="font-medium text-white">{model.displayName}</span>
                        {modified && (
                          <span className="rounded-full border border-amber-400/35 bg-amber-500/15 px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wider text-amber-200">
                            Modified
                          </span>
                        )}
                      </div>
                      <div className="mt-0.5 font-mono text-[11px] text-white/45">
                        {model.catalogId}
                      </div>
                    </td>

                    <td className="px-4 py-3 align-middle">
                      <select
                        aria-label={`Category for ${model.displayName}`}
                        value={effectiveTier}
                        onChange={(event) =>
                          setModelTier(model, event.target.value as ModelPricingTier)
                        }
                        className={`rounded-lg border px-2.5 py-1.5 text-xs font-medium bg-[#0b0c10] focus:border-indigo-400 focus:outline-none ${TIER_BADGE_STYLES[effectiveTier]}`}
                      >
                        <option value="free">{TIER_LABELS.free}</option>
                        <option value="pro_included">{TIER_LABELS.pro_included}</option>
                        <option value="frontier">{TIER_LABELS.frontier}</option>
                        <option value="operator">{TIER_LABELS.operator}</option>
                      </select>
                      {effectiveTier !== model.defaultTier && (
                        <div className="mt-1 text-[10px] text-white/40">
                          Default: {TIER_LABELS[model.defaultTier]}
                        </div>
                      )}
                    </td>

                    <td className="px-4 py-3 align-middle">
                      {effectiveTier === "frontier" ? (
                        <div className="flex items-center gap-1.5">
                          <input
                            type="number"
                            aria-label={`Frontier 10-player anchor credits for ${model.displayName}`}
                            min={5}
                            max={2000}
                            step={5}
                            value={anchor ?? 150}
                            onChange={(event) =>
                              setModelAnchor(model, Number(event.target.value))
                            }
                            className="w-20 rounded-md border border-white/15 bg-black/40 px-2.5 py-1.5 font-mono text-xs text-white tabular-nums focus:border-indigo-400 focus:outline-none"
                          />
                          <span className="text-white/45">cr</span>
                        </div>
                      ) : (
                        <span className="text-white/30">—</span>
                      )}
                    </td>

                    <td className="px-4 py-3 align-middle tabular-nums text-white/75">
                      {schedule ? (
                        <div className="space-y-0.5 font-mono text-[11px]">
                          <div>
                            <span className="text-white/45">Inf:</span>{" "}
                            6p {schedule.influence6p} · 8p {schedule.influence8p} · 10p{" "}
                            {schedule.influence10p} · 12p {schedule.influence12p} cr
                          </div>
                          <div>
                            <span className="text-white/45">WW:</span>{" "}
                            6p {werewolf6p} · 8p {schedule.werewolf8p} cr
                          </div>
                        </div>
                      ) : effectiveTier === "free" ? (
                        <span className="text-emerald-200/80">0 cr · Included for everyone</span>
                      ) : effectiveTier === "pro_included" ? (
                        <span className="text-indigo-200/80">0 cr · Game Master Pass</span>
                      ) : (
                        <span className="text-white/45">Admin / Sysop only</span>
                      )}
                    </td>

                    <td className="px-4 py-3 align-middle text-right">
                      {modified ? (
                        <button
                          type="button"
                          onClick={() => resetSingleModel(model)}
                          className="rounded-md border border-white/15 px-2.5 py-1 text-[11px] text-white/70 hover:border-white/30 hover:text-white"
                        >
                          Reset
                        </button>
                      ) : (
                        <span className="text-white/30">Default</span>
                      )}
                    </td>
                  </tr>
                );
              })}

              {filteredModels.length === 0 && (
                <tr>
                  <td colSpan={5} className="px-4 py-8 text-center text-white/45">
                    No playable models match the current filter.
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-3 pt-1 text-xs text-white/45">
          <span>
            {policy.updatedAt
              ? `Last updated ${new Date(policy.updatedAt).toLocaleString()}`
              : "Using code defaults (no live overrides saved yet)."}
          </span>
          <button
            type="button"
            disabled={busy !== null}
            onClick={() => void handleReset("all")}
            className="text-red-300/75 underline hover:text-red-200 disabled:opacity-40"
          >
            {busy === "reset-all" ? "Resetting all…" : "Reset all chains & categories to code defaults"}
          </button>
        </div>
      </section>
    </div>
  );
}
