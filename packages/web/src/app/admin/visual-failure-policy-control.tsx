"use client";
import {
  DEFAULT_VISUAL_FALLBACK_TRIGGER,
  DEFAULT_VISUAL_IMAGE_MODEL,
  resolveVisualFallbackImageModelId,
  visualFallbackImageModelOptions,
  type VisualFallbackImageModelId,
  type VisualFallbackTrigger,
  type VisualImageModelId,
} from "@influence/engine/visual-mode";

export function VisualFailurePolicyControl({ value, disabled, onChange }: {
  value: "best_effort" | "require_visuals"; disabled: boolean;
  onChange: (value: "best_effort" | "require_visuals") => void;
}) {
  return <div className="space-y-2">
    <label className="block">Visual failure policy <select aria-label="Visual failure policy" value={value} disabled={disabled} className="mt-2 block w-full min-w-0 max-w-full rounded bg-neutral-900 p-2 sm:ml-3 sm:mt-0 sm:inline-block sm:w-auto" onChange={event => onChange(event.target.value as typeof value)}>
      <option value="best_effort">Best effort — continue with portraits</option>
      <option value="require_visuals">Require visuals — pause for repair</option>
    </select></label>
    <p className="text-sm text-white/60">Changing policy does not resume a paused game. Provider errors and costs remain available below.</p>
  </div>;
}

export function VisualFallbackConfigControl({
  primaryModel = DEFAULT_VISUAL_IMAGE_MODEL,
  fallbackModel,
  fallbackTrigger = DEFAULT_VISUAL_FALLBACK_TRIGGER,
  disabled,
  onChange,
}: {
  primaryModel?: VisualImageModelId;
  fallbackModel?: VisualFallbackImageModelId;
  fallbackTrigger?: VisualFallbackTrigger;
  disabled: boolean;
  onChange: (next: { model?: VisualFallbackImageModelId; trigger?: VisualFallbackTrigger }) => void;
}) {
  const options = visualFallbackImageModelOptions(primaryModel);
  const resolvedModel = resolveVisualFallbackImageModelId(fallbackModel, primaryModel);
  return <div className="space-y-2">
    <label className="block">Fallback image model <select
      aria-label="Fallback image model"
      value={resolvedModel}
      disabled={disabled}
      className="mt-2 block w-full min-w-0 max-w-full rounded bg-neutral-900 p-2 sm:ml-3 sm:mt-0 sm:inline-block sm:w-auto"
      onChange={(event) => onChange({ model: event.target.value as VisualFallbackImageModelId })}
    >
      {options.map((option) => <option key={option.id} value={option.id}>{option.label}</option>)}
    </select></label>
    {resolvedModel !== "none" && (
      <label className="block">Fallback trigger <select
        aria-label="Fallback trigger"
        value={fallbackTrigger}
        disabled={disabled}
        className="mt-2 block w-full min-w-0 max-w-full rounded bg-neutral-900 p-2 sm:ml-3 sm:mt-0 sm:inline-block sm:w-auto"
        onChange={(event) => onChange({ trigger: event.target.value as VisualFallbackTrigger })}
      >
        <option value="availability_and_moderation">Outages &amp; moderation blocks</option>
        <option value="availability_only">Outages only (429/5xx)</option>
      </select></label>
    )}
  </div>;
}
