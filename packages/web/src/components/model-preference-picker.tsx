"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import {
  frontierSeatCreditSchedule,
  modelPricingTier,
  type ModelPreference,
} from "@influence/engine/game-model-routing";
import { modelCatalogEntryById } from "@influence/engine/model-catalog";
import { getProviderModels, type ProviderModelInventoryEntry } from "@/lib/api";
import { useAuth } from "@/hooks/use-auth";
import { ModelCombobox } from "./model-combobox";
import { ModelPricing } from "./model-pricing";
import { ModelRetirement, modelRetirement } from "./model-retirement";
import type { HouseModelCutoffs } from "@influence/engine/model-route-metadata";
import styles from "./model-preference-picker.module.css";

const TIER_SORT_ORDER = {
  free: 0,
  pro_included: 1,
  frontier: 2,
  operator: 3,
} as const;

export interface ModelPreferenceSelectionMeta {
  acceptedMaxFrontierAnchor: number;
}

export function ModelPreferencePicker({
  value,
  onChange,
  allowDefault = true,
  disabled = false,
  inventory,
  cutoffs,
  compact = false,
  showPricing = !compact,
  showIdentifier = !compact,
}: {
  compact?: boolean;
  showPricing?: boolean;
  showIdentifier?: boolean;
  value: ModelPreference;
  onChange: (value: ModelPreference, meta?: ModelPreferenceSelectionMeta) => void;
  allowDefault?: boolean;
  disabled?: boolean;
  inventory?: ProviderModelInventoryEntry[];
  cutoffs?: HouseModelCutoffs;
}) {
  const { account } = useAuth();
  const privileged =
    account?.roles?.some((role) => role === "admin" || role === "sysop") ??
    false;
  const [fetchedInventory, setFetchedInventory] = useState<{
    key: string;
    status: "ready" | "error";
    models: ProviderModelInventoryEntry[];
    cutoffs: HouseModelCutoffs;
    hasGameMasterPass: boolean;
  } | null>(null);
  const [retryAttempt, setRetryAttempt] = useState(0);
  const accountId = account?.id;
  const fetchKey = `${accountId ?? ""}:${retryAttempt}`;

  useEffect(() => {
    if (inventory !== undefined || !accountId) return;
    let active = true;
    void getProviderModels()
      .then((result) => {
        if (!Array.isArray(result.models))
          throw new Error("Invalid model inventory");
        if (active) {
          setFetchedInventory({
            key: fetchKey,
            status: "ready",
            models: result.models,
            cutoffs: result.cutoffs ?? {},
            hasGameMasterPass: result.entitlements
              ? result.entitlements.privileged || result.entitlements.hasGameMasterPass
              : privileged,
          });
        }
      })
      .catch(() => {
        if (active) {
          setFetchedInventory({
            key: fetchKey,
            status: "error",
            models: [],
            cutoffs: {},
            hasGameMasterPass: privileged,
          });
          console.warn(
            "Model catalog request failed; keeping policy-controlled choices unavailable until retry.",
          );
        }
      });
    return () => {
      active = false;
    };
  }, [accountId, fetchKey, inventory, privileged]);

  const currentFetch = fetchedInventory?.key === fetchKey ? fetchedInventory : null;
  const inventoryStatus: "ready" | "loading" | "error" =
    inventory !== undefined
      ? "ready"
      : currentFetch
        ? currentFetch.status
        : "loading";
  const models = currentFetch?.models ?? [];
  const effectiveCutoffs = cutoffs ?? currentFetch?.cutoffs ?? {};
  const effectiveProAccess = privileged || (currentFetch?.hasGameMasterPass ?? false);
  const hasServerInventory = inventory !== undefined || inventoryStatus === "ready";
  const selected = value === "default" ? "default" : value.catalogId;
  const discovered = new Map((inventory ?? models).map(model => [model.catalogId, model]));
  const choices = new Map<string, string>();
  if (hasServerInventory) {
    // Live server inventory is authoritative — never reconstruct models removed by admin policy.
    for (const model of discovered.values()) {
      choices.set(model.catalogId, model.displayName);
    }
  }
  const selectedUnavailableByPolicy =
    hasServerInventory && selected !== "default" && !discovered.has(selected);
  if (selected !== "default" && !choices.has(selected))
    choices.set(selected, modelCatalogEntryById(selected)?.displayName ?? selected);
  const details = discovered.get(selected);
  const metadata =
    details?.metadata ?? modelCatalogEntryById(selected)?.metadata;
  const selectedTier = selected === "default" || !hasServerInventory || selectedUnavailableByPolicy
    ? null
    : (details?.pricingTier ?? modelPricingTier(selected));
  const selectedFrontierSchedule =
    selected === "default" || !hasServerInventory || selectedUnavailableByPolicy
      ? null
      : (details?.frontierSeatCredits ?? frontierSeatCreditSchedule(selected));

  const sortedChoices = [...choices.entries()].sort(([idA, labelA], [idB, labelB]) => {
    const tierA = discovered.get(idA)?.pricingTier ?? modelPricingTier(idA);
    const tierB = discovered.get(idB)?.pricingTier ?? modelPricingTier(idB);
    if (TIER_SORT_ORDER[tierA] !== TIER_SORT_ORDER[tierB]) {
      return TIER_SORT_ORDER[tierA] - TIER_SORT_ORDER[tierB];
    }
    return labelA.localeCompare(labelB);
  });

  const options = [
    ...(allowDefault
      ? [
          {
            value: "default",
            label: compact ? "House choice" : "Default — Let the House decide",
          },
        ]
      : []),
    ...sortedChoices.map(([key, label]) => {
      const discoveredEntry = discovered.get(key);
      const awaitingInventory = !hasServerInventory;
      const unavailableByPolicy = hasServerInventory && !discoveredEntry;
      const retirement = modelRetirement(key, discoveredEntry?.metadata, effectiveCutoffs[key]);
      const tier = discoveredEntry?.pricingTier ?? modelPricingTier(key);
      const entitled = awaitingInventory || unavailableByPolicy
        ? false
        : (discoveredEntry?.entitled ??
            (privileged || tier === "free" || tier === "frontier" || (tier === "pro_included" && effectiveProAccess)));
      const schedule = discoveredEntry?.frontierSeatCredits ?? frontierSeatCreditSchedule(key);
      let tierDetail: string | undefined;
      if (awaitingInventory) {
        tierDetail =
          inventoryStatus === "error"
            ? "Unavailable — could not verify model policy"
            : "Checking model availability…";
      } else if (unavailableByPolicy) {
        tierDetail = "Unavailable under current policy";
      } else if (tier === "free") {
        tierDetail = "Free";
      } else if (tier === "pro_included") {
        tierDetail = entitled
          ? "Game Master Pass · 0 cr"
          : "Game Master Pass required";
      } else if (tier === "frontier" && schedule) {
        tierDetail = `Frontier · ${schedule.influence6p}–${schedule.influence12p} cr/game`;
      } else if (tier === "operator") {
        tierDetail = "House Operator";
      }
      const combinedDetail = retirement?.text
        ? tierDetail
          ? `${tierDetail} · ${retirement.text}`
          : retirement.text
        : tierDetail;
      return {
        value: key,
        label,
        detail: combinedDetail,
        disabled: Boolean(awaitingInventory || unavailableByPolicy || retirement?.retired || !entitled),
      };
    }),
  ];
  return (
    <div className="space-y-2">
      <div className={`${styles.layout} ${compact ? styles.compact : ""}`}>
        <ModelCombobox
          label="Preferred model"
          disabled={disabled}
          value={selected}
          options={options}
          showIdentifier={showIdentifier}
          onChange={(next) => {
            if (next === "default") {
              onChange("default", { acceptedMaxFrontierAnchor: 0 });
              return;
            }
            const picked = discovered.get(next);
            const acceptedAnchor =
              picked?.pricingTier === "frontier" &&
              typeof picked.frontierAnchorCredits === "number"
                ? picked.frontierAnchorCredits
                : 0;
            onChange({ catalogId: next }, { acceptedMaxFrontierAnchor: acceptedAnchor });
          }}
        />
      </div>
      {inventory === undefined && inventoryStatus === "loading" && accountId && (
        <p className="text-xs text-text-secondary leading-relaxed" role="status">
          Loading live model availability…
        </p>
      )}
      {inventory === undefined && inventoryStatus === "error" && (
        <p className="text-xs text-amber-300 leading-relaxed flex items-center gap-2" role="alert">
          <span>Could not load live model policy. Custom model choices are disabled until verified.</span>
          <button
            type="button"
            onClick={() => setRetryAttempt((n) => n + 1)}
            className="underline hover:opacity-80 shrink-0"
          >
            Retry
          </button>
        </p>
      )}
      <ModelRetirement catalogId={selected} metadata={metadata} cutoff={effectiveCutoffs[selected]} />
      {selectedUnavailableByPolicy && !modelRetirement(selected, metadata, effectiveCutoffs[selected])?.retired && (
        <p className="text-xs text-amber-300 leading-relaxed">
          This saved model is unavailable for new selections under current House policy. Choose another model or switch to House choice.
        </p>
      )}
      {!compact && selectedTier === "frontier" && selectedFrontierSchedule && (
        <p className="text-xs text-text-secondary leading-relaxed">
          Frontier seat:{" "}
          <span className="font-mono text-text-primary">
            {selectedFrontierSchedule.influence10p} cr
          </span>{" "}
          for 10p Influence ({selectedFrontierSchedule.influence6p}–{selectedFrontierSchedule.influence12p} cr by player count;{" "}
          {selectedFrontierSchedule.werewolf8p}–{selectedFrontierSchedule.werewolf12p} cr in Werewolf).
          Includes 50% Round-1/Night-1 Early-Exit Rebate and 100% refund on incomplete games.{" "}
          <Link href="/billing" className="text-accent underline hover:text-indigo-200 transition-colors">
            Manage credits
          </Link>
        </p>
      )}
      {!compact && selectedTier === "pro_included" && !effectiveProAccess && (
        <p className="text-xs text-amber-300 leading-relaxed">
          Included at 0 credits with Game Master Pass.{" "}
          <Link href="/pricing" className="underline hover:opacity-80">
            View plans
          </Link>
        </p>
      )}
      {showPricing && privileged && selected !== "default" && (
        <ModelPricing rateCard={metadata?.rateCard} />
      )}
    </div>
  );
}
