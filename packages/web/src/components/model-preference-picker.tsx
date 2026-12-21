"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import {
  FREE_MODEL_CATALOG_IDS,
  FRONTIER_MODEL_CATALOG_IDS,
  PRO_INCLUDED_MODEL_CATALOG_IDS,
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
  onChange: (value: ModelPreference) => void;
  allowDefault?: boolean;
  disabled?: boolean;
  inventory?: ProviderModelInventoryEntry[];
  cutoffs?: HouseModelCutoffs;
}) {
  const { account } = useAuth();
  const privileged =
    account?.roles?.some((role) => role === "admin" || role === "sysop") ??
    false;
  const [models, setModels] = useState<ProviderModelInventoryEntry[]>([]);
  const [inventoryLoaded, setInventoryLoaded] = useState(Boolean(inventory));
  const [loadedCutoffs, setLoadedCutoffs] = useState<HouseModelCutoffs>({});
  const [hasGameMasterPass, setHasGameMasterPass] = useState(privileged);
  const [opened, setOpened] = useState(false);
  const accountId = account?.id;
  const shouldLoad = privileged || opened || value !== "default";
  useEffect(() => {
    if (!accountId || inventory || !shouldLoad) return;
    let active = true;
    void getProviderModels()
      .then((result) => {
        if (!Array.isArray(result.models))
          throw new Error("Invalid model inventory");
        if (active) {
          setModels(result.models);
          setInventoryLoaded(true);
          setLoadedCutoffs(result.cutoffs ?? {});
          if (result.entitlements) {
            setHasGameMasterPass(
              result.entitlements.privileged || result.entitlements.hasGameMasterPass,
            );
          }
        }
      })
      .catch(() => {
        if (active)
          console.warn(
            "Model catalog request failed; retaining current choices.",
          );
      });
    return () => {
      active = false;
    };
  }, [accountId, inventory, shouldLoad]);
  const effectiveCutoffs = cutoffs ?? loadedCutoffs;
  const effectiveProAccess = privileged || hasGameMasterPass;
  const hasServerInventory = inventory !== undefined || inventoryLoaded;
  const selected = value === "default" ? "default" : value.catalogId;
  const discovered = new Map((inventory ?? models).map(model => [model.catalogId, model]));
  const choices = new Map<string, string>();
  if (hasServerInventory) {
    // Live server inventory is authoritative — never reconstruct models removed by admin policy.
    for (const model of discovered.values()) {
      choices.set(model.catalogId, model.displayName);
    }
  } else {
    for (const id of [
      ...FREE_MODEL_CATALOG_IDS,
      ...PRO_INCLUDED_MODEL_CATALOG_IDS,
      ...FRONTIER_MODEL_CATALOG_IDS,
    ]) {
      const entry = modelCatalogEntryById(id);
      if (entry) choices.set(id, entry.displayName);
    }
  }
  const selectedUnavailableByPolicy =
    hasServerInventory && selected !== "default" && !discovered.has(selected);
  if (selected !== "default" && !choices.has(selected))
    choices.set(selected, modelCatalogEntryById(selected)?.displayName ?? selected);
  const details = discovered.get(selected);
  const metadata =
    details?.metadata ?? modelCatalogEntryById(selected)?.metadata;
  const selectedTier = selected === "default"
    ? null
    : selectedUnavailableByPolicy
      ? null
      : (details?.pricingTier ?? modelPricingTier(selected));
  const selectedFrontierSchedule =
    selected === "default" || selectedUnavailableByPolicy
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
      const unavailableByPolicy = hasServerInventory && !discoveredEntry;
      const retirement = modelRetirement(key, discoveredEntry?.metadata, effectiveCutoffs[key]);
      const tier = discoveredEntry?.pricingTier ?? modelPricingTier(key);
      const entitled = unavailableByPolicy
        ? false
        : (discoveredEntry?.entitled ??
            (privileged || tier === "free" || tier === "frontier" || (tier === "pro_included" && effectiveProAccess)));
      const schedule = discoveredEntry?.frontierSeatCredits ?? frontierSeatCreditSchedule(key);
      let tierDetail: string | undefined;
      if (unavailableByPolicy) {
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
        disabled: Boolean(unavailableByPolicy || retirement?.retired || !entitled),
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
          onOpen={() => setOpened(true)}
          onChange={(next) =>
            onChange(next === "default" ? "default" : { catalogId: next })
          }
        />
      </div>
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
          <Link href="/billing" className="text-accent-primary underline hover:opacity-80">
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
