"use client";

import { useEffect, useRef, useState } from "react";
import { AllowedModelsPicker } from "@/components/allowed-models-picker";
import { enabledGameKinds, type HouseGameKind } from "@influence/engine/game-availability";
import { defaultWerewolfStrategy } from "@influence/engine/werewolf/strategy";
import { createWerewolfLobby } from "@/lib/werewolf-api";
import type { WerewolfSetup } from "@influence/engine/werewolf/types";
import { useRouter } from "next/navigation";
import { MODEL_CATALOG, MODEL_REASONING_POLICIES, modelCatalogEntryById } from "@influence/engine/model-catalog";
import { ModelCombobox } from "@/components/model-combobox";
import { ModelPricing } from "@/components/model-pricing";
import { ModelRetirement, modelRetirement } from "@/components/model-retirement";
import { isHouseModelCutoffActive, isModelRetired, type HouseModelCutoff, type HouseModelCutoffs } from "@influence/engine/model-route-metadata";
import { DEFAULT_GAME_FALLBACKS, DEFAULT_MODEL_CATALOG_ID } from "@influence/engine/model-defaults";
import { DEFAULT_CONTESTANT_RECOVERY_CALLS } from "@influence/engine/game-model-routing";
import {
  FORMAT_PRESENTATION_METADATA,
  LAUNCH_FORMAT_IDS,
  type LaunchFormatId,
} from "@influence/engine/format-presentation-metadata";
import {
  canFormatAppearInStandardRounds,
  isFormatEligibleForSelection,
} from "@influence/engine/format-selection-policy";
import {
  DEFAULT_VISUAL_FALLBACK_TRIGGER,
  DEFAULT_VISUAL_IMAGE_MODEL,
  VISUAL_IMAGE_MODEL_OPTIONS,
  defaultVisualFallbackImageModel,
  resolveVisualFallbackImageModelId,
  visualFallbackImageModelOptions,
  type VisualFallbackImageModelId,
  type VisualFallbackTrigger,
  type VisualImageModelId,
} from "@influence/engine/visual-mode";
import {
  createGame,
  getProviderModels,
  type CreateGameParams,
  type GameProviderManifestEntry,
  type ModelReasoningPolicy,
  type PersonaKey,
  type ProviderModelInventoryEntry,
} from "@/lib/api";
import { CREATE_GAME_PLAYER_COUNTS } from "@/lib/game-creation";
import { ACTIVE_GAME, HOUSE_VENUE } from "@/lib/product-identity";

// ---------------------------------------------------------------------------
// Persona definitions (matches engine PERSONALITY_PROMPTS)
// ---------------------------------------------------------------------------

const PERSONAS: {
  key: PersonaKey;
  name: string;
  icon: string;
  desc: string;
}[] = [
  { key: "strategic", name: "Atlas", icon: "🎯", desc: "Calculated, targets threats" },
  { key: "deceptive", name: "Vera", icon: "🎭", desc: "Manipulates, spreads misinformation" },
  { key: "honest", name: "Finn", icon: "🤝", desc: "Transparent, builds real alliances" },
  { key: "paranoid", name: "Lyra", icon: "😱", desc: "Trusts no one, pre-empts elimination" },
  { key: "social", name: "Mira", icon: "💬", desc: "Charm and likability" },
  { key: "aggressive", name: "Rex", icon: "💥", desc: "Fast action, targets strong players" },
  { key: "loyalist", name: "Kael", icon: "🔥", desc: "Fierce loyalty, deadly if betrayed" },
  { key: "observer", name: "Echo", icon: "🕵️", desc: "Patient, watches, strikes late" },
  { key: "diplomat", name: "Sage", icon: "🌐", desc: "Coalition architect, indispensable" },
  { key: "wildcard", name: "Jace", icon: "🎲", desc: "Unpredictable by design" },
  { key: "contrarian", name: "Nyx", icon: "⚡", desc: "Challenges consensus, asks hard questions" },
  { key: "provocateur", name: "Rune", icon: "🔮", desc: "Weaponizes information, stirs conflict" },
  { key: "martyr", name: "Wren", icon: "🕊️", desc: "Sacrifices self to protect allies" },
];

const ALL_PERSONA_KEYS = PERSONAS.map((p) => p.key);

const FORMAT_OPTIONS = LAUNCH_FORMAT_IDS.map((id) => FORMAT_PRESENTATION_METADATA[id]);

function minimumStartingPlayers(formatId: LaunchFormatId) {
  return CREATE_GAME_PLAYER_COUNTS.find((playerCount) => (
    canFormatAppearInStandardRounds(formatId, playerCount)
  ));
}

function hasOpeningFormat(
  formatIds: readonly LaunchFormatId[],
  playerCount: CreateGameParams["playerCount"],
) {
  return formatIds.some((formatId) => (
    isFormatEligibleForSelection(formatId, {
      round: 1,
      livingPlayerCount: playerCount,
    })
  ));
}

type GameModelOption = Pick<
  ProviderModelInventoryEntry,
  | "catalogId"
  | "displayName"
  | "configured"
  | "available"
  | "defaultReasoningPolicy"
  | "allowedReasoningPolicies"
  | "metadata"
> & { supportsImageInput?: boolean };

const GAME_MODELS: GameModelOption[] = MODEL_CATALOG.map(model => ({
  catalogId: model.id,
  displayName: model.displayName,
  configured: true,
  available: null,
  defaultReasoningPolicy: model.defaultReasoningPolicy,
  allowedReasoningPolicies: MODEL_REASONING_POLICIES.filter(policy => policy === "action-policy" || model.allowedReasoningEfforts.includes(policy)),
  supportsImageInput: model.capabilities.supportsImageInput,
  metadata: model.metadata,
}));

const THINKING_DEPTHS: Array<{
  value: ModelReasoningPolicy;
  label: string;
  sublabel: string;
}> = [
  { value: "action-policy", label: "Adaptive", sublabel: "Matches effort to each action" },
  { value: "low", label: "Low", sublabel: "Lighter deliberation" },
  { value: "medium", label: "Medium", sublabel: "Default strategy depth" },
  { value: "high", label: "High", sublabel: "Heavier deliberation" },
];

export interface ProviderRouteEntry extends GameProviderManifestEntry {
  uiId: string;
}

let nextProviderRouteId = 1;
function providerRouteEntry(
  entry: GameProviderManifestEntry,
): ProviderRouteEntry {
  return { ...entry, uiId: `provider-route-${nextProviderRouteId++}` };
}

export const DEFAULT_PROVIDER_MANIFEST: GameProviderManifestEntry[] = [
  { catalogId: DEFAULT_MODEL_CATALOG_ID, reasoningPolicy: "medium" },
];

const RECOMMENDED_PROVIDER_FALLBACKS = DEFAULT_GAME_FALLBACKS;

export function moveProviderRouteEntry(
  entries: ProviderRouteEntry[],
  from: number,
  to: number,
): ProviderRouteEntry[] {
  if (from === to || from < 0 || to < 0 || from >= entries.length || to >= entries.length) {
    return entries;
  }
  const next = [...entries];
  const [moved] = next.splice(from, 1);
  next.splice(to, 0, moved!);
  return next.map((entry, index) => index === 0
    ? { ...entry, maxCallsPerGame: undefined }
    : { ...entry, maxCallsPerGame: entry.maxCallsPerGame ?? 12 });
}

// ---------------------------------------------------------------------------
// Form state
// ---------------------------------------------------------------------------

interface FormState {
  audioMode: boolean;
  visualMode: boolean;
  visualFailurePolicy: "best_effort" | "require_visuals";
  visualImageModel: VisualImageModelId;
  visualFallbackImageModel: VisualFallbackImageModelId;
  visualFallbackTrigger: VisualFallbackTrigger;
  playerCount: CreateGameParams["playerCount"];
  formatManifest: LaunchFormatId[];
  providerRoute: ProviderRouteEntry[];
  personaPool: PersonaKey[];
  fillStrategy: "random" | "balanced";
  maxRounds: number | "auto";
  visibility: "public" | "unlisted";
}

const DEFAULT_STATE: FormState = {
  audioMode: false,
  visualMode: false,
  visualFailurePolicy: "best_effort",
  visualImageModel: DEFAULT_VISUAL_IMAGE_MODEL,
  visualFallbackImageModel: defaultVisualFallbackImageModel(DEFAULT_VISUAL_IMAGE_MODEL),
  visualFallbackTrigger: DEFAULT_VISUAL_FALLBACK_TRIGGER,
  playerCount: 6,
  formatManifest: [...LAUNCH_FORMAT_IDS],
  providerRoute: DEFAULT_PROVIDER_MANIFEST.map(providerRouteEntry),
  personaPool: [...ALL_PERSONA_KEYS],
  fillStrategy: "balanced",
  maxRounds: "auto",
  visibility: "public",
};

// ---------------------------------------------------------------------------
// Sub-components
// ---------------------------------------------------------------------------

function RadioGroup<T extends string>({
  label,
  options,
  value,
  onChange,
  disabled,
}: {
  label: string;
  options: { value: T; label: string; sublabel?: string; disabled?: boolean }[];
  value: T;
  onChange: (v: T) => void;
  disabled?: boolean;
}) {
  return (
    <div>
      <p className="text-sm text-white/60 mb-2">{label}</p>
      <div className="flex flex-wrap gap-2">
        {options.map((opt) => {
          const isDisabled = disabled || opt.disabled;
          return (
            <button
              key={opt.value}
              type="button"
              disabled={isDisabled}
              onClick={() => !isDisabled && onChange(opt.value)}
              className={`px-4 py-2 rounded-lg border text-sm transition-colors ${
                value === opt.value
                  ? "bg-indigo-600 border-indigo-500 text-white"
                  : isDisabled
                    ? "border-white/5 text-white/20 cursor-not-allowed"
                    : "border-white/10 text-white/60 hover:border-white/30 hover:text-white"
              }`}
            >
              {opt.label}
              {opt.sublabel && (
                <span className="block text-xs opacity-60 mt-0.5">{opt.sublabel}</span>
              )}
            </button>
          );
        })}
      </div>
    </div>
  );
}

function SectionCard({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <div className="border border-white/10 rounded-xl p-6">
      <h3 className="text-xs font-semibold text-white/40 uppercase tracking-wider mb-4">
        {title}
      </h3>
      <div className="space-y-4">{children}</div>
    </div>
  );
}

function FormatManifestEditor({
  selectedIds,
  playerCount,
  onChange,
}: {
  selectedIds: LaunchFormatId[];
  playerCount: CreateGameParams["playerCount"];
  onChange: (formatIds: LaunchFormatId[]) => void;
}) {
  const selected = new Set(selectedIds);
  const openingFormatSelected = hasOpeningFormat(selectedIds, playerCount);

  function toggle(formatId: LaunchFormatId) {
    const next = new Set(selectedIds);
    if (next.has(formatId)) {
      if (next.size === 1) return;
      next.delete(formatId);
    } else {
      next.add(formatId);
    }
    onChange(LAUNCH_FORMAT_IDS.filter((id) => next.has(id)));
  }

  return (
    <div className="space-y-4">
      <div className="flex flex-col gap-2 sm:flex-row sm:items-end sm:justify-between">
        <div>
          <p className="text-sm font-medium text-white">Format rotation</p>
          <p className="mt-1 max-w-2xl text-xs leading-5 text-white/45">
            This rotation is sealed with the game. When only one selected format is eligible,
            it runs automatically; when two or more are eligible, Empowered is offered two choices.
          </p>
        </div>
        <div className="flex items-center gap-3 text-xs">
          <span className="tabular-nums text-white/35">
            {selectedIds.length}/{FORMAT_OPTIONS.length} selected
          </span>
          <button
            type="button"
            onClick={() => onChange([...LAUNCH_FORMAT_IDS])}
            disabled={selectedIds.length === FORMAT_OPTIONS.length}
            className="text-indigo-300 transition-colors hover:text-indigo-200 disabled:cursor-default disabled:text-white/25"
          >
            Select all
          </button>
        </div>
      </div>

      <div
        className="grid gap-3 md:grid-cols-2"
        role="group"
        aria-label="Round formats"
      >
        {FORMAT_OPTIONS.map((format) => {
          const isSelected = selected.has(format.id);
          const minimumPlayers = minimumStartingPlayers(format.id);
          const hasPlayerConstraint = minimumPlayers !== undefined
            && minimumPlayers > CREATE_GAME_PLAYER_COUNTS[0];
          const canAppear = canFormatAppearInStandardRounds(format.id, playerCount);
          const canRunAlone = isFormatEligibleForSelection(format.id, {
            round: 1,
            livingPlayerCount: playerCount,
          });
          const descriptionId = `format-${format.id}-description`;

          return (
            <div
              key={format.id}
              className={`rounded-xl border p-4 transition-colors ${
                isSelected
                  ? "border-indigo-500/55 bg-indigo-500/[0.08]"
                  : "border-white/10 bg-white/[0.02] hover:border-white/20"
              }`}
            >
              <div className="flex items-start justify-between gap-3">
                <button
                  type="button"
                  role="checkbox"
                  aria-checked={isSelected}
                  aria-label={format.displayName}
                  aria-describedby={descriptionId}
                  onClick={() => toggle(format.id)}
                  className="flex min-w-0 flex-1 items-start gap-3 text-left"
                >
                  <span
                    aria-hidden="true"
                    className={`mt-0.5 flex h-5 w-5 shrink-0 items-center justify-center rounded border text-xs ${
                      isSelected
                        ? "border-indigo-400 bg-indigo-500 text-white"
                        : "border-white/20 bg-black/20 text-transparent"
                    }`}
                  >
                    ✓
                  </span>
                  <span className="min-w-0">
                    <span className={isSelected ? "font-medium text-white" : "font-medium text-white/60"}>
                      {format.displayName}
                    </span>
                    {hasPlayerConstraint && (
                      <span className={`ml-2 inline-flex rounded-full border px-2 py-0.5 text-[10px] font-semibold uppercase tracking-[0.12em] ${
                        canAppear
                          ? "border-indigo-400/25 bg-indigo-400/10 text-indigo-200"
                          : "border-amber-400/30 bg-amber-400/10 text-amber-200"
                      }`}>
                        {canAppear ? `${minimumPlayers}+ players` : `Unavailable with ${playerCount} players`}
                      </span>
                    )}
                  </span>
                </button>
                <button
                  type="button"
                  aria-label={`Only ${format.displayName}`}
                  onClick={() => canRunAlone && onChange([format.id])}
                  disabled={!canRunAlone || (selectedIds.length === 1 && isSelected)}
                  title={canRunAlone ? `Use only ${format.displayName}` : "Requires another format for the opening rounds"}
                  className="shrink-0 rounded-md border border-white/10 px-2 py-1 text-[11px] text-white/45 transition-colors hover:border-indigo-400/40 hover:text-indigo-200 disabled:cursor-not-allowed disabled:opacity-30"
                >
                  Only
                </button>
              </div>
              <p id={descriptionId} className="mt-3 text-xs leading-5 text-white/40">
                {format.conciseRules}
              </p>
            </div>
          );
        })}
      </div>

      {!openingFormatSelected && (
        <p className="rounded-lg border border-amber-500/25 bg-amber-500/10 px-3 py-2 text-xs leading-5 text-amber-100" role="alert">
          Select at least one format available in the opening round. Restricted History can join the rotation later, but cannot run alone.
        </p>
      )}
    </div>
  );
}

function routeEntryError(
  entry: GameProviderManifestEntry,
  index: number,
  model?: GameModelOption,
  cutoff?: HouseModelCutoff,
): string | null {
  if (!entry.catalogId) return "Select a model.";
  const retirement = modelRetirement(entry.catalogId, model?.metadata, cutoff);
  if (retirement?.retired) return `${retirement.text}. Choose another model.`;
  if (model?.configured === false) return "This provider is not configured.";
  if (
    index > 0
    && (!Number.isSafeInteger(entry.maxCallsPerGame) || (entry.maxCallsPerGame ?? 0) < 1)
  ) {
    return "Set a positive whole-number call limit for this fallback.";
  }
  return null;
}

function supportsVisualMode(catalogId: string, models: readonly GameModelOption[]): boolean {
  return models.find(model => model.catalogId === catalogId)?.supportsImageInput
    ?? modelCatalogEntryById(catalogId)?.capabilities.supportsImageInput
    ?? false;
}

export function DefaultModelFallbackLimit({ value, onChange }: { value: number; onChange: (value: number) => void }) {
  return <label className="mt-4 block text-sm text-white/80">
    Default model fallback calls
    <input type="number" min={1} max={10000} required value={value}
      onChange={event => onChange(Number(event.target.value))}
      className="mt-2 block w-28 rounded-lg border border-white/20 bg-black/30 px-3 py-2 text-white" />
    <span className="mt-2 block text-sm text-white/55">Shared limit when contestants fall back from their preferred model.</span>
  </label>;
}

export function ProviderRouteEditor({
  labelPrefix = "",
  entries,
  models,
  visualMode,
  activeRoute,
  cutoffs = {},
  onChange,
}: {
  labelPrefix?: string;
  entries: ProviderRouteEntry[];
  models: GameModelOption[];
  visualMode: boolean;
  activeRoute: GameProviderManifestEntry[];
  cutoffs?: HouseModelCutoffs;
  onChange: (entries: ProviderRouteEntry[]) => void;
}) {
  const modelInputRefs = useRef<Record<string, HTMLInputElement | null>>({});
  const pendingFocusId = useRef<string | null>(null);

  useEffect(() => {
    const pending = pendingFocusId.current;
    if (!pending) return;
    pendingFocusId.current = null;
    window.requestAnimationFrame(() => modelInputRefs.current[pending]?.focus());
  }, [entries]);

  function updateEntry(index: number, update: Partial<ProviderRouteEntry>) {
    onChange(entries.map((entry, entryIndex) => entryIndex === index
      ? { ...entry, ...update }
      : entry));
  }

  function selectModel(index: number, catalogId: string) {
    const model = models.find((option) => option.catalogId === catalogId);
    const currentPolicy = entries[index]!.reasoningPolicy;
    updateEntry(index, {
      catalogId,
      reasoningPolicy: model?.allowedReasoningPolicies.includes(currentPolicy)
        ? currentPolicy
        : model?.defaultReasoningPolicy
          ?? (model?.allowedReasoningPolicies.includes("medium")
            ? "medium"
            : model?.allowedReasoningPolicies.find((p) => p !== "action-policy") ?? "action-policy"),
    });
  }

  function move(index: number, nextIndex: number) {
    pendingFocusId.current = entries[index]!.uiId;
    onChange(moveProviderRouteEntry(entries, index, nextIndex));
  }

  function remove(index: number) {
    if (entries.length === 1) return;
    const nextEntries = entries
      .filter((_, entryIndex) => entryIndex !== index)
      .map((entry, entryIndex) => entryIndex === 0
        ? { ...entry, maxCallsPerGame: undefined }
        : entry);
    pendingFocusId.current = nextEntries[Math.min(index, nextEntries.length - 1)]!.uiId;
    onChange(nextEntries);
  }

  const nextFallback = models.find(model => !isModelRetired(model.metadata?.documented) && !isHouseModelCutoffActive(cutoffs[model.catalogId])
    && !entries.some(entry => entry.catalogId === model.catalogId));

  function addFallback() {
    if (!nextFallback) return;
    const next = providerRouteEntry({
      catalogId: nextFallback.catalogId,
      reasoningPolicy: nextFallback.defaultReasoningPolicy,
      maxCallsPerGame: 12,
    });
    pendingFocusId.current = next.uiId;
    onChange([...entries, next]);
  }

  const canAdd = Boolean(nextFallback);

  return (
    <div className="space-y-3">
      <div className="flex flex-col gap-1 sm:flex-row sm:items-end sm:justify-between">
        <div>
          <p className="text-sm font-medium text-white">{labelPrefix}Provider route</p>
          <p className="mt-1 max-w-2xl text-xs leading-5 text-white/45">
            {labelPrefix ? "House calls start with Primary." : "Contestants try their preferred model first, then this route. Default starts with Primary. Duplicate models are skipped."}
            {" "}These fallbacks apply in order when the preferred route cannot return a usable result. Assignments are sealed when the game starts.
          </p>
        </div>
        <span className="text-xs tabular-nums text-white/35">
          {entries.length} {entries.length === 1 ? "model" : "models"}
        </span>
      </div>

      <div className="space-y-3">
        {entries.map((entry, index) => {
          const slotLabel = `${labelPrefix}${index === 0 ? "Primary" : `Fallback ${index}`}`;
          const selectedModel = models.find((model) => model.catalogId === entry.catalogId);
          const allowedPolicies = selectedModel?.allowedReasoningPolicies ?? ["action-policy"];
          const textOnly = visualMode && !supportsVisualMode(entry.catalogId, models);
          const activeIndex = activeRoute.findIndex(active => active.catalogId === entry.catalogId);
          const error = routeEntryError(entry, activeIndex, selectedModel, cutoffs[entry.catalogId]);
          const options = models.map(model => {
            const selectedElsewhere = entries.some((other, otherIndex) => otherIndex !== index && other.catalogId === model.catalogId);
            const unavailable = !model.configured;
            const retirement = modelRetirement(model.catalogId, model.metadata, cutoffs[model.catalogId]);
            const status = selectedElsewhere ? "Already used" : unavailable ? "Unavailable" : undefined;
            return {
              value: model.catalogId,
              label: model.displayName,
              detail: [status, retirement?.text].filter(Boolean).join(" · "),
              disabled: selectedElsewhere || unavailable || retirement?.retired,
            };
          });
          return (
            <fieldset
              key={entry.uiId}
              className={`rounded-xl border p-4 transition-colors ${
                activeIndex === 0
                  ? "border-indigo-500/45 bg-indigo-500/[0.08]"
                  : "border-white/10 bg-white/[0.025]"
              }`}
            >
              <legend className="sr-only">
                {index === 0 ? "Primary model" : `Fallback ${index}`}
              </legend>
              <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
                <div className="flex items-center gap-2">
                  <span className={`rounded-sm px-2 py-1 text-[10px] font-semibold uppercase tracking-[0.18em] ${
                    activeIndex === 0
                      ? "bg-indigo-500/25 text-indigo-100"
                      : "bg-white/[0.07] text-white/55"
                  }`}>
                    {activeIndex === 0 ? "Primary" : `Fallback ${activeIndex}`}
                  </span>
                  {textOnly && <span className="text-xs text-white/45">Receives text scene context</span>}
                  {selectedModel && !selectedModel.configured && (
                    <span className="text-xs text-amber-200/70">Credentials not detected</span>
                  )}
                </div>
                <div className="flex items-center gap-1">
                  <button
                    type="button"
                    onClick={() => move(index, index - 1)}
                    disabled={index === 0}
                    aria-label={`${labelPrefix}Move ${index === 0 ? "primary" : `fallback ${index}`} up`}
                    className="rounded-md border border-white/10 px-2.5 py-1.5 text-xs text-white/55 transition-colors hover:border-white/25 hover:text-white disabled:cursor-not-allowed disabled:opacity-25"
                  >
                    Up
                  </button>
                  <button
                    type="button"
                    onClick={() => move(index, index + 1)}
                    disabled={index === entries.length - 1}
                    aria-label={`${labelPrefix}Move ${index === 0 ? "primary" : `fallback ${index}`} down`}
                    className="rounded-md border border-white/10 px-2.5 py-1.5 text-xs text-white/55 transition-colors hover:border-white/25 hover:text-white disabled:cursor-not-allowed disabled:opacity-25"
                  >
                    Down
                  </button>
                  <button
                    type="button"
                    onClick={() => remove(index)}
                    disabled={entries.length === 1}
                    aria-label={`${labelPrefix}Remove ${index === 0 ? "primary" : `fallback ${index}`}`}
                    className="ml-1 rounded-md px-2.5 py-1.5 text-xs text-red-300/70 transition-colors hover:bg-red-500/10 hover:text-red-200 disabled:cursor-not-allowed disabled:opacity-25"
                  >
                    Remove
                  </button>
                </div>
              </div>

              <div className={`grid gap-4 ${index === 0 ? "md:grid-cols-1" : "md:grid-cols-[minmax(0,1fr)_11rem]"}`}>
                <div className="min-w-0">
                  <ModelCombobox
                    inputRef={node => { modelInputRefs.current[entry.uiId] = node; }}
                    label={`${slotLabel} model`}
                    value={entry.catalogId}
                    options={options}
                    onChange={catalogId => selectModel(index, catalogId)}
                  />
                  <input aria-label={`${slotLabel} exact model ID`} value={entry.catalogId} onInput={event => selectModel(index, event.currentTarget.value)} className="mt-2 w-full rounded border border-white/10 bg-[#09090c] px-3 py-2 text-xs" />
                  <ModelRetirement catalogId={entry.catalogId} metadata={selectedModel?.metadata} cutoff={cutoffs[entry.catalogId]} />
                  <ModelPricing rateCard={(selectedModel?.metadata ?? modelCatalogEntryById(entry.catalogId)?.metadata)?.rateCard} />
                </div>

                {index > 0 && (
                  <label className="block">
                    <span className="mb-2 block text-xs font-medium uppercase tracking-[0.14em] text-white/40">
                      Max calls / game
                    </span>
                    <input
                      type="number"
                      disabled={activeIndex === 0}
                      aria-label={`${labelPrefix}Fallback ${index} max calls per game`}
                      min={1}
                      max={10000}
                      step={1}
                      value={entry.maxCallsPerGame ?? ""}
                      onChange={(event) => updateEntry(index, {
                        maxCallsPerGame: event.target.value === "" ? undefined : Number(event.target.value),
                      })}
                      className="w-full rounded-lg border border-white/10 bg-[#09090c] px-3 py-2.5 text-sm text-white outline-none transition-colors focus:border-indigo-500"
                    />
                    <span className="mt-1.5 block text-xs text-white/35">Hard fallback dispatch cap</span>
                  </label>
                )}
              </div>

              <div className="mt-4">
                <p className="mb-2 text-xs font-medium uppercase tracking-[0.14em] text-white/40">
                  Reasoning
                </p>
                <div className="flex flex-wrap gap-2" role="radiogroup" aria-label={`${labelPrefix}${index === 0 ? "Primary" : `Fallback ${index}`} reasoning`}>
                  {THINKING_DEPTHS.filter((option) => allowedPolicies.includes(option.value)).map((option) => (
                    <button
                      key={option.value}
                      type="button"
                      role="radio"
                      aria-checked={entry.reasoningPolicy === option.value}
                      onClick={() => updateEntry(index, { reasoningPolicy: option.value })}
                      className={`rounded-lg border px-3 py-2 text-left text-xs transition-colors ${
                        entry.reasoningPolicy === option.value
                          ? "border-indigo-500 bg-indigo-600 text-white"
                          : "border-white/10 text-white/55 hover:border-white/25 hover:text-white"
                      }`}
                    >
                      <span className="font-medium">{option.label}</span>
                      <span className="ml-2 opacity-55">{option.sublabel}</span>
                    </button>
                  ))}
                </div>
              </div>

              {error && <p className="mt-3 text-xs text-red-300" role="alert">{error}</p>}
            </fieldset>
          );
        })}
      </div>

      <button
        type="button"
        onClick={addFallback}
        disabled={!canAdd}
        className="w-full rounded-lg border border-dashed border-white/15 px-4 py-3 text-sm text-white/50 transition-colors hover:border-indigo-400/50 hover:bg-indigo-500/[0.05] hover:text-indigo-200 disabled:cursor-not-allowed disabled:opacity-30"
      >
        + {labelPrefix}Add fallback
      </button>
      <p className="sr-only" aria-live="polite">
        Provider route contains {entries.length} entries.
      </p>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Create game form
// ---------------------------------------------------------------------------

export function CreateGameForm({ initialKind }: { initialKind?: HouseGameKind } = {}) {
  const enabled = enabledGameKinds();
  const [kind, setKind] = useState<HouseGameKind>(initialKind && enabled.includes(initialKind) ? initialKind : enabled[0] ?? "influence");
  const [village, setVillage] = useState<WerewolfSetup>({ playerCount: 6, wolves: 1, seer: true, doctor: true });
  const [maxDays, setMaxDays] = useState(10);
  const isWerewolf = kind === "werewolf";
  const gameName = isWerewolf ? "Werewolf" : ACTIVE_GAME.name;
  const router = useRouter();
  const [form, setForm] = useState<FormState>(DEFAULT_STATE);
  const houseRouteEdited = useRef(false);
  const [houseRoute, setHouseRoute] = useState<ProviderRouteEntry[]>(() => DEFAULT_PROVIDER_MANIFEST.map(entry => ({ ...entry, uiId: `house-${nextProviderRouteId++}` })));
  const [exclusions, setExclusions] = useState<string[]>([]);
  const [defaultModelMaxFallbackCalls, setDefaultModelMaxFallbackCalls] = useState(DEFAULT_CONTESTANT_RECOVERY_CALLS);
  const [models, setModels] = useState<GameModelOption[]>(GAME_MODELS);
  const [cutoffs, setCutoffs] = useState<HouseModelCutoffs>({});
  const [gameDefaults, setGameDefaults] = useState<{
    influence: GameProviderManifestEntry[];
    influenceHouse: GameProviderManifestEntry[];
    werewolf: GameProviderManifestEntry[];
    werewolfHouse: GameProviderManifestEntry[];
  } | null>(null);
  const providerRouteEdited = useRef(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    void getProviderModels().then((inventory) => {
      if (!active) return;
      setCutoffs(inventory.cutoffs ?? {});
      setModels(inventory.models.map((model) => ({
        catalogId: model.catalogId,
        supportsImageInput: model.capabilities.supportsImageInput,
        displayName: model.displayName,
        configured: model.configured,
        available: model.available,
        defaultReasoningPolicy: model.defaultReasoningPolicy,
        allowedReasoningPolicies: model.allowedReasoningPolicies,
        metadata: model.metadata,
      })));
      const configuredModelIds = new Set(
        inventory.models
          .filter((model) => model.configured && model.available === true && !isModelRetired(model.metadata?.documented)
            && !isHouseModelCutoffActive(inventory.cutoffs?.[model.catalogId]))
          .map((model) => model.catalogId),
      );
      const normalizeEntries = (
        entries: Array<{ catalogId: string; reasoningPolicy?: ModelReasoningPolicy; maxCallsPerGame?: number }> | undefined,
      ): GameProviderManifestEntry[] =>
        entries?.map(entry => ({
          ...entry,
          reasoningPolicy: entry.reasoningPolicy ?? modelCatalogEntryById(entry.catalogId)?.defaultReasoningPolicy ?? "medium",
        })) ?? [
          ...DEFAULT_PROVIDER_MANIFEST,
          ...RECOMMENDED_PROVIDER_FALLBACKS.filter(entry => configuredModelIds.has(entry.catalogId)),
        ];
      const fallbackRoute = normalizeEntries(inventory.defaultManifest);
      const nextDefaults = {
        influence: inventory.gameDefaults?.influence
          ? normalizeEntries(inventory.gameDefaults.influence)
          : fallbackRoute,
        influenceHouse: inventory.gameDefaults?.influenceHouse
          ? normalizeEntries(inventory.gameDefaults.influenceHouse)
          : fallbackRoute,
        werewolf: inventory.gameDefaults?.werewolf
          ? normalizeEntries(inventory.gameDefaults.werewolf)
          : fallbackRoute,
        werewolfHouse: inventory.gameDefaults?.werewolfHouse
          ? normalizeEntries(inventory.gameDefaults.werewolfHouse)
          : fallbackRoute,
      };
      setGameDefaults(nextDefaults);
    }).catch(() => {
      if (active) console.warn("Model catalog request failed; retaining current choices.");
    });
    return () => { active = false; };
  }, []);

  useEffect(() => {
    if (!gameDefaults) return;
    const targetRoute = isWerewolf ? gameDefaults.werewolf : gameDefaults.influence;
    const targetHouseRoute = isWerewolf ? gameDefaults.werewolfHouse : gameDefaults.influenceHouse;
    if (!providerRouteEdited.current) {
      setForm(current => ({ ...current, providerRoute: targetRoute.map(providerRouteEntry) }));
    }
    if (!houseRouteEdited.current) {
      setHouseRoute(targetHouseRoute.map(providerRouteEntry));
    }
  }, [gameDefaults, isWerewolf]);

  function set<K extends keyof FormState>(key: K, value: FormState[K]) {
    setForm((prev) => ({ ...prev, [key]: value }));
  }

  function togglePersona(key: PersonaKey) {
    setForm((prev) => {
      const pool = prev.personaPool.includes(key)
        ? prev.personaPool.filter((k) => k !== key)
        : [...prev.personaPool, key];
      // Must keep at least 2
      if (pool.length < 2) return prev;
      return { ...prev, personaPool: pool };
    });
  }

  const { providerRoute, visualImageModel, visualFallbackImageModel, visualFallbackTrigger, ...gameParams } = form;
  const visualFallbackOptions = visualFallbackImageModelOptions(form.visualImageModel);
  const hasContestantVisuals = form.visualMode && !isWerewolf;
  const cleanRoute = (entries: GameProviderManifestEntry[]) => entries.map(({ catalogId, reasoningPolicy, maxCallsPerGame }) => ({ catalogId, reasoningPolicy, ...(maxCallsPerGame !== undefined && { maxCallsPerGame }) }));

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!isWerewolf && !hasOpeningFormat(form.formatManifest, form.playerCount)) {
      setError("Select at least one format available in the opening round.");
      return;
    }
    if (form.personaPool.length < 2) {
      setError("Select at least 2 personas.");
      return;
    }
    const routeError = [...providerRoute, ...houseRoute]
      .map((entry, index) => routeEntryError(
        entry,
        index < providerRoute.length ? index : index - providerRoute.length,
        models.find((model) => model.catalogId === entry.catalogId),
        cutoffs[entry.catalogId],
      ))
      .find((message): message is string => Boolean(message));
    if (routeError) {
      setError(routeError);
      return;
    }
    if (providerRoute.length === 0) {
      setError("Choose at least one contestant model.");
      return;
    }
    setError(null);
    setSubmitting(true);
    try {
      const visualModelFields = form.visualMode
        ? {
            visualImageModel,
            visualFallbackImageModel,
            ...(visualFallbackImageModel !== "none" ? { visualFallbackTrigger } : {}),
          }
        : {};
      const params: CreateGameParams = {
        ...gameParams,
        ...visualModelFields,
        modelRouting: { version: 1, defaultManifest: cleanRoute(providerRoute), defaultModelMaxFallbackCalls, houseManifest: cleanRoute(houseRoute), excludedCatalogIds: exclusions, overrides: {} },
      };
      if (isWerewolf) {
        const { slug } = await createWerewolfLobby({ preset: village.wolves === 1 ? "one_wolf" : "two_wolves", setup: village, maxDays,
          visibility: form.visibility, modelRouting: params.modelRouting!, personaPool: form.personaPool, fillStrategy: form.fillStrategy, audioMode: form.audioMode, visualMode: form.visualMode, visualFailurePolicy: form.visualFailurePolicy,
          ...visualModelFields });
        router.push(`/games/${slug}`);
      } else {
        const { slug } = await createGame(params);
        router.push(`/games/${slug}`);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to create game.");
      setSubmitting(false);
    }
  }

  if (!enabled.length) return <p role="status" className="text-white/65">New games are currently unavailable.</p>;

  return (
    <form onSubmit={handleSubmit} className="space-y-5">
      {/* Game */}
      <SectionCard title="Game">
        <p className="mb-4 text-sm text-white/50">Choose a game at {HOUSE_VENUE.name}.</p>
        <div className="grid gap-3 sm:grid-cols-2">
          {enabled.map(game => <button key={game} type="button" aria-pressed={kind === game} onClick={() => { setKind(game); setError(null); }} className={`rounded-xl border p-4 text-left transition-colors ${kind === game ? "border-amber-200/50 bg-amber-200/5" : "border-white/15 hover:border-white/40"}`}>
            <span className="flex items-center justify-between gap-3"><span className="text-lg font-semibold text-white">{game === "werewolf" ? "Werewolf" : "Influence"}</span>{kind === game && <span className="text-xs uppercase tracking-widest text-amber-200">Selected</span>}</span>
            <span className="mt-3 block text-sm leading-6 text-white/60">{game === "werewolf" ? "Secret roles, a hidden pack, and a village trying to find them." : "Build alliances, survive changing round rules, and win the jury’s vote."}</span>
          </button>)}
        </div>
      </SectionCard>

      {/* Players */}
      <SectionCard title="Players">
        {isWerewolf ? <RadioGroup label="Player count" value={String(village.playerCount)} options={[6,7,8].map(n => ({value:String(n),label:String(n)}))} onChange={value => setVillage(v => ({
          ...v,
          playerCount: Number(value) as WerewolfSetup["playerCount"],
          wolves: Number(value) === 8 ? 2 : 1,
        }))} /> : <RadioGroup
          label="Player count"
          value={String(form.playerCount) as never}
          options={CREATE_GAME_PLAYER_COUNTS.map((n) => ({
            value: String(n) as never,
            label: String(n),
          }))}
          onChange={(v) => set("playerCount", parseInt(v) as FormState["playerCount"])}
        />}
      </SectionCard>

      {/* Round formats */}
      {isWerewolf ? <SectionCard title="Village roles">
        <RadioGroup label="Werewolves" value={String(village.wolves)} options={[{value:"1",label:"1 wolf"},{value:"2",label:"2 wolves"}]} onChange={value => setVillage(v => ({...v,wolves:Number(value) as 1 | 2}))} />
        <div className="mt-5 grid gap-3 sm:grid-cols-2">{(["seer", "doctor", "hunter"] as const).map(role => <label key={role} className="flex cursor-pointer gap-3 rounded-xl border border-white/15 p-4"><input type="checkbox" checked={village[role] ?? false} onChange={event => setVillage(v => ({...v,[role]:event.target.checked}))} /><span><strong className="capitalize">{role}</strong><span className="mt-1 block text-sm text-white/60">{role === "seer" ? "Investigates one player each night." : role === "doctor" ? "Protects one player each night; no consecutive repeats." : "Holds one single-use Snipe; each night they may hold it or remove one player."}</span></span></label>)}</div>
        <p className="mt-4 text-sm text-white/60">{village.playerCount - village.wolves - Number(village.seer) - Number(village.doctor) - Number(village.hunter ?? false)} villagers fill the remaining roles. Roles are assigned secretly at the start.</p>
      </SectionCard> : <SectionCard title="Round formats">
        <FormatManifestEditor
          selectedIds={form.formatManifest}
          playerCount={form.playerCount}
          onChange={(formatManifest) => set("formatManifest", formatManifest)}
        />
      </SectionCard>}

      {/* Provider route */}
      <SectionCard title="Models">
        <ProviderRouteEditor
          entries={form.providerRoute}
          models={models}
          visualMode={hasContestantVisuals}
          activeRoute={providerRoute}
          cutoffs={cutoffs}
          onChange={(providerRoute) => {
            providerRouteEdited.current = true;
            set("providerRoute", providerRoute);
          }}
        />
        <DefaultModelFallbackLimit value={defaultModelMaxFallbackCalls} onChange={setDefaultModelMaxFallbackCalls} />
      </SectionCard>

      <SectionCard title="House model and fallbacks">
        <p className="mb-3 text-sm text-white/60">Summaries, production decisions, and episode titles use this route. House fallback allowances are separate from contestants.</p>
        <ProviderRouteEditor labelPrefix="House " entries={houseRoute} models={models} visualMode={false} activeRoute={houseRoute} cutoffs={cutoffs} onChange={route => { houseRouteEdited.current = true; setHouseRoute(route); }} />
      </SectionCard>
      <AllowedModelsPicker models={models} excludedIds={exclusions} onChange={setExclusions}
        inUseIds={[...form.providerRoute, ...houseRoute].map(entry => entry.catalogId)} />

      {/* Persona pool */}
      <SectionCard title="Persona Pool">
        <div>
          <div className="flex items-center justify-between mb-3">
            <p className="text-sm text-white/60">
              Select personas ({form.personaPool.length}/{PERSONAS.length} selected)
            </p>
            <div className="flex gap-2">
              <button
                type="button"
                onClick={() => set("personaPool", [...ALL_PERSONA_KEYS])}
                className="text-xs text-indigo-400 hover:text-indigo-300 transition-colors"
              >
                All
              </button>
              <span className="text-white/20">·</span>
              <button
                type="button"
                onClick={() =>
                  setForm((p) => ({
                    ...p,
                    personaPool: ALL_PERSONA_KEYS.slice(0, 2),
                  }))
                }
                className="text-xs text-white/40 hover:text-white/60 transition-colors"
              >
                Min
              </button>
            </div>
          </div>
          <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 gap-2">
            {PERSONAS.map((p) => {
              const selected = form.personaPool.includes(p.key);
              return (
                <button
                  key={p.key}
                  type="button"
                  onClick={() => togglePersona(p.key)}
                  className={`border rounded-xl p-3 text-left transition-colors ${
                    selected
                      ? "border-indigo-500/60 bg-indigo-500/10"
                      : "border-white/10 hover:border-white/20"
                  }`}
                >
                  <span className="text-xl block mb-1">{p.icon}</span>
                  <span
                    className={`text-sm font-medium block ${selected ? "text-white" : "text-white/50"}`}
                  >
                    {p.name}
                  </span>
                  <span className="text-xs text-white/30 leading-tight block mt-0.5">
                    {isWerewolf ? defaultWerewolfStrategy(p.key).split(". ")[0] + "." : p.desc}
                  </span>
                </button>
              );
            })}
          </div>
        </div>

        <RadioGroup
          label="Fill strategy"
          value={form.fillStrategy}
          options={[
            { value: "balanced", label: "Balanced", sublabel: "No duplicates until needed" },
            { value: "random", label: "Random", sublabel: "Pure random from pool" },
          ]}
          onChange={(v) => set("fillStrategy", v)}
        />
      </SectionCard>

      {/* Game Mode */}
      <SectionCard title="Game Mode">
        <label className="flex items-start gap-3">
          <input type="checkbox" checked={form.audioMode} onChange={event => set("audioMode", event.target.checked)} />
          <span>Audio Mode<span className="block text-sm text-gray-400">Speak character dialogue, thinking and House announcements. The game waits for required audio.</span></span>
        </label>
        <label className="mb-5 flex items-start gap-3">
          <input type="checkbox" checked={form.visualMode} onChange={(event) => set("visualMode", event.target.checked)} className="mt-1" />
          <span>Visual Mode<span className="block text-sm text-white/50">{isWerewolf ? "Automatically generate village and private pack scenes during play. Uses the House image pipeline and adds image-generation cost and preparation time. Choose whether failed visuals use character art or pause for repair in Production." : "Generated rooms, agent image context and performance cues. Models without image support receive text scene context. Adds image-generation cost and scene preparation time. Portraits and speech bubbles are available in every game. Fixed when the game is created."}</span></span>
        </label>
        {form.visualMode && <RadioGroup label="Visual failure policy" value={form.visualFailurePolicy}
          options={[{ value: "best_effort" as const, label: "Best effort", sublabel: "Continue with portraits when rendering fails" }, { value: "require_visuals" as const, label: "Require visuals", sublabel: "Pause for admin repair if required visuals are unavailable" }]}
          onChange={(value) => set("visualFailurePolicy", value as FormState["visualFailurePolicy"])} />}
        {form.visualMode && <div className="space-y-4">
          <label className="block text-sm text-white/60">
            Visual image model
            <select
              aria-label="Visual image model"
              value={form.visualImageModel}
              onChange={(event) => {
                const nextPrimary = event.target.value as VisualImageModelId;
                setForm((prev) => ({
                  ...prev,
                  visualImageModel: nextPrimary,
                  visualFallbackImageModel: resolveVisualFallbackImageModelId(prev.visualFallbackImageModel, nextPrimary),
                }));
              }}
              className="mt-2 block w-full max-w-md rounded-lg border border-white/15 bg-[#09090c] px-3 py-2 text-sm text-white outline-none transition-colors focus:border-indigo-500"
            >
              {VISUAL_IMAGE_MODEL_OPTIONS.map((option) => (
                <option key={option.id} value={option.id}>
                  {option.label}
                </option>
              ))}
            </select>
            <span className="mt-1.5 block text-xs text-white/45">
              {VISUAL_IMAGE_MODEL_OPTIONS.find((option) => option.id === form.visualImageModel)?.description}
            </span>
          </label>
          <label className="block text-sm text-white/60">
            Fallback image model
            <select
              aria-label="Fallback image model"
              value={form.visualFallbackImageModel}
              onChange={(event) => set("visualFallbackImageModel", event.target.value as VisualFallbackImageModelId)}
              className="mt-2 block w-full max-w-md rounded-lg border border-white/15 bg-[#09090c] px-3 py-2 text-sm text-white outline-none transition-colors focus:border-indigo-500"
            >
              {visualFallbackOptions.map((option) => (
                <option key={option.id} value={option.id}>
                  {option.label}
                </option>
              ))}
            </select>
            <span className="mt-1.5 block text-xs text-white/45">
              {visualFallbackOptions.find((option) => option.id === form.visualFallbackImageModel)?.description}
            </span>
          </label>
          {form.visualFallbackImageModel !== "none" && (
            <RadioGroup
              label="Fallback trigger"
              value={form.visualFallbackTrigger}
              options={[
                {
                  value: "availability_and_moderation" as const,
                  label: "Outages & moderation",
                  sublabel: "Fall back on 429/5xx outages and content blocks (e.g. Gemini prohibited_content)",
                },
                {
                  value: "availability_only" as const,
                  label: "Outages only",
                  sublabel: "Fall back only on 429/5xx or transient provider availability errors",
                },
              ]}
              onChange={(value) => set("visualFallbackTrigger", value as FormState["visualFallbackTrigger"])}
            />
          )}
        </div>}
      </SectionCard>

      {/* Game length */}
      {isWerewolf ? <SectionCard title="Game length"><label className="flex items-center gap-4">Maximum days<input aria-label="Maximum days" type="number" min={1} max={20} required value={maxDays} onChange={event => setMaxDays(Number(event.target.value))} className="w-24 rounded-lg border border-white/15 bg-white/5 px-3 py-2" /></label><p className="mt-3 text-sm text-white/60">A draw if neither faction wins by this limit. Conversations and votes set the pace.</p></SectionCard> : <SectionCard title="Game length">
        <div>
          <label className="block text-sm text-white/60 mb-2">Max rounds</label>
          <div className="flex items-center gap-3">
            <button
              type="button"
              onClick={() => set("maxRounds", "auto")}
              className={`px-4 py-2 rounded-lg border text-sm transition-colors ${
                form.maxRounds === "auto"
                  ? "bg-indigo-600 border-indigo-500 text-white"
                  : "border-white/10 text-white/60 hover:border-white/30 hover:text-white"
              }`}
            >
              Auto
            </button>
            <input
              type="number"
              min={5}
              max={16}
              value={form.maxRounds === "auto" ? "" : form.maxRounds}
              placeholder="e.g. 9"
              onChange={(e) => {
                const v = parseInt(e.target.value);
                if (!isNaN(v)) set("maxRounds", v);
              }}
              onFocus={() => {
                if (form.maxRounds === "auto") set("maxRounds", 9);
              }}
              className="w-24 bg-white/5 border border-white/10 rounded-lg px-3 py-2 text-white placeholder-white/30 focus:outline-none focus:border-indigo-500 text-sm"
            />
          </div>
        </div>
      </SectionCard>}

      {/* Visibility */}
      <SectionCard title="Visibility">
        <RadioGroup
          label="Who can see this game"
          value={form.visibility}
          options={[
            { value: "public", label: "Public", sublabel: "Listed; anyone can watch" },
            { value: "unlisted", label: "Unlisted", sublabel: "Link-only; anyone with the link can watch" },
          ]}
          onChange={(v) => set("visibility", v)}
        />
      </SectionCard>
      <p className="text-sm text-white/60">Creates {form.visibility === "public" ? "a public" : "an unlisted"} casting lobby. Add agents and invite friends before starting.</p>

      {/* Submit */}
      <div className="flex items-center justify-end pt-2">
        <div className="flex items-center gap-3">
          {error && <p className="text-red-400 text-sm">{error}</p>}
          <button
            type="submit"
            disabled={submitting || !enabled.includes(kind)}
            className="bg-indigo-600 hover:bg-indigo-500 disabled:opacity-50 disabled:cursor-not-allowed text-white px-6 py-2.5 rounded-lg text-sm font-medium transition-colors"
          >
            {submitting ? "Creating…" : `Create ${gameName} Game`}
          </button>
        </div>
      </div>
    </form>
  );
}
