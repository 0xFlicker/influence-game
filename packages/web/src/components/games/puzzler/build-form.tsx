"use client";

import { competitionBackgrounds, defaultCompetitionBackgroundId, type CompetitionBackgroundId } from "@influence/engine/competitions/backgrounds";
import { HouseSelect, type HouseSelectOption } from "@/components/house-select";
import { ModelCombobox } from "@/components/model-combobox";
import { modelRateLabel } from "@/components/model-pricing";
import type {
  PuzzlerBuild, PuzzlerBuilderModel, PuzzlerBuildReasoningEffort, PuzzlerBuildRequest,
  PuzzlerBuildRoleModels, PuzzlerBuildRoleReasoning, PuzzlerVersion, PuzzlerVersionBrief,
} from "@/lib/puzzler-api";
import { OptionalBudget, optionalBudgetUsd } from "./optional-budget";

export const DEFAULT_WORKSPACE_MINUTES = 45;

export const defaultRoleReasoning: PuzzlerBuildRoleReasoning = {
  planning: "medium",
  engine: "medium",
  rendering: "medium",
  validator: "medium",
};

export const reasoningOptions: readonly HouseSelectOption[] = [
  { value: "low", label: "Low", detail: "Faster, lighter thinking" },
  { value: "medium", label: "Medium", detail: "Balanced default" },
  { value: "high", label: "High", detail: "Deeper reasoning, slower & higher token use" },
];

export const workspaceTimeoutOptions: readonly HouseSelectOption[] = [
  { value: "30", label: "30 min", detail: "Short iteration" },
  { value: "45", label: "45 min", badge: "Default", badgeTone: "cyan", detail: "Standard Codex session · extendable live" },
  { value: "60", label: "60 min", detail: "Complex rules or multi-pass polish" },
  { value: "90", label: "90 min", detail: "Extended sandbox session" },
  { value: "120", label: "120 min", detail: "Heavy multi-file implementation" },
  { value: "180", label: "180 min", detail: "Maximum initial window" },
];

export interface BuildDraft {
  brief: string;
  base?: { digest: string; name: string; source: PuzzlerVersionBrief };
  referenceVersionDigest?: string;
  backgroundId: CompetitionBackgroundId;
  seatCount: number;
  direction: "ranking" | "top" | "bottom";
  count: number;
  attempts: number;
  maxWorkspaceMinutes: number;
  budget: string;
  models?: PuzzlerBuildRoleModels;
  reasoning: PuzzlerBuildRoleReasoning;
}

export function buildDraft(
  base?: BuildDraft["base"],
  retry?: PuzzlerBuild,
  defaultModels?: PuzzlerBuildRoleModels,
  defaultReasoning?: PuzzlerBuildRoleReasoning,
): BuildDraft {
  const settings = retry ?? base?.source;
  const selection = settings?.outcome.kind === "selection" ? settings.outcome : undefined;
  return {
    base, brief: retry?.brief ?? "", backgroundId: settings?.backgroundId ?? defaultCompetitionBackgroundId,
    seatCount: settings?.seatCount ?? 4, direction: selection?.direction ?? "ranking", count: selection?.count ?? 1,
    attempts: retry?.maxBuildAttempts ? Math.min(3, retry.maxBuildAttempts) : 2,
    maxWorkspaceMinutes: retry?.maxWorkspaceMinutes ?? DEFAULT_WORKSPACE_MINUTES,
    budget: retry?.maxBuildCostUsd?.toString() ?? "",
    referenceVersionDigest: retry?.referenceVersionDigest,
    models: retry?.models ?? (defaultModels ? { ...defaultModels } : undefined),
    reasoning: { ...(defaultReasoning ?? defaultRoleReasoning), ...(retry?.reasoning ?? {}) },
  };
}

export function buildRequest(draft: BuildDraft): PuzzlerBuildRequest {
  const brief = draft.brief.trim();
  if (!brief) throw new Error(draft.base ? "Describe the rule changes you want." : "Describe the game you want to build.");
  if (brief.length > 8000) throw new Error("Use at most 8,000 characters for the prompt.");
  const maxBuildCostUsd = optionalBudgetUsd(draft.budget, "build");
  return {
    requestId: crypto.randomUUID(), brief, backgroundId: draft.backgroundId, seatCount: draft.seatCount,
    outcome: draft.direction === "ranking" ? { kind: "ranking" } : { kind: "selection", direction: draft.direction, count: draft.count },
    maxBuildAttempts: draft.attempts,
    maxWorkspaceMinutes: draft.maxWorkspaceMinutes,
    maxBuildCostUsd,
    baseVersionDigest: draft.base?.digest,
    referenceVersionDigest: draft.base ? undefined : draft.referenceVersionDigest,
    ...(draft.models && { models: draft.models }),
    reasoning: draft.reasoning,
  };
}

const roleFields: ReadonlyArray<{ key: keyof PuzzlerBuildRoleModels; label: string; hint: string }> = [
  { key: "planning", label: "Planning", hint: "Rules design & independent audit" },
  { key: "engine", label: "Engine implementation", hint: "rules.ts, context.ts & scenarios" },
  { key: "rendering", label: "Rendering implementation", hint: "presentation.ts, SVG boards & previews" },
  { key: "validator", label: "Validation & critic", hint: "Engine code critic & multimodal visual critic" },
];

const textareaClass = "mt-2 w-full rounded-md border border-white/20 bg-surface-raised px-3 py-2 text-sm text-white focus:outline-cyan-300";

export function BuildForm({ draft, examples, onChange, model, eligibleModels, defaultModels, submitting, unknown, onSubmit, onDiscard }: {
  draft: BuildDraft; onChange: (draft: BuildDraft) => void; model: string; submitting: boolean; unknown: boolean;
  examples: PuzzlerVersion[];
  eligibleModels?: PuzzlerBuilderModel[];
  defaultModels?: PuzzlerBuildRoleModels;
  onSubmit: () => void; onDiscard: () => void;
}) {
  const room = competitionBackgrounds.find(item => item.id === draft.backgroundId);
  const update = (patch: Partial<BuildDraft>) => onChange({ ...draft, ...patch });
  const roleModels = draft.models ?? defaultModels;
  const disabled = submitting || unknown;
  const modelChoices = (eligibleModels ?? []).map(item => ({
    value: item.catalogId,
    label: item.displayName,
    detail: item.rateCard ? modelRateLabel(item.rateCard) : undefined,
  }));
  const updateRole = (role: keyof PuzzlerBuildRoleModels, value: string) => {
    const baseModels: PuzzlerBuildRoleModels = roleModels ?? {
      planning: value, engine: value, rendering: value, validator: value,
    };
    update({ models: { ...baseModels, [role]: value } });
  };
  const updateReasoning = (role: keyof PuzzlerBuildRoleReasoning, value: PuzzlerBuildReasoningEffort) => {
    update({ reasoning: { ...draft.reasoning, [role]: value } });
  };
  const syncAllRoles = (catalogId: string, effort: PuzzlerBuildReasoningEffort) => {
    update({
      models: { planning: catalogId, engine: catalogId, rendering: catalogId, validator: catalogId },
      reasoning: { planning: effort, engine: effort, rendering: effort, validator: effort },
    });
  };

  const roomOptions: HouseSelectOption[] = competitionBackgrounds.map(item => ({
    value: item.id,
    label: item.label,
  }));

  const referenceOptions: HouseSelectOption[] = [
    { value: "", label: "No reference", detail: "Design from scratch using your prompt" },
    ...(draft.referenceVersionDigest && !examples.some(v => v.digest === draft.referenceVersionDigest)
      ? [{ value: draft.referenceVersionDigest, label: "Previous reference unavailable", disabled: true }]
      : []),
    ...examples.map(v => ({
      value: v.digest,
      label: `${v.title} v${v.version}`,
      detail: `${v.playerCount} players`,
    })),
  ];

  const playerOptions: HouseSelectOption[] = Array.from({ length: 11 }, (_, i) => ({
    value: String(i + 2),
    label: `${i + 2} players`,
  }));

  const outcomeOptions: HouseSelectOption[] = [
    { value: "ranking", label: "Full ranking" },
    { value: "top", label: "Top players" },
    { value: "bottom", label: "Bottom players" },
  ];

  const countOptions: HouseSelectOption[] = Array.from({ length: draft.seatCount }, (_, i) => ({
    value: String(i + 1),
    label: String(i + 1),
  }));

  const attemptOptions: HouseSelectOption[] = [
    { value: "1", label: "1 submission", detail: "Stop after first check for review" },
    { value: "2", label: "2 submissions", detail: "Allow one automatic repair pass" },
    { value: "3", label: "3 submissions", detail: "Allow up to two automatic repair passes" },
  ];

  return <form aria-label="Game builder" className="influence-panel space-y-5 rounded-xl p-4 sm:p-6"
    onSubmit={event => { event.preventDefault(); onSubmit(); }}>
    <header>
      <h2 className="break-words text-xl font-medium">{draft.base ? `Revise ${draft.base.name}` : "Create a game"}</h2>
      <p className="mt-1 max-w-3xl text-sm leading-relaxed text-white/75">
        The builder names the session, designs rules, and writes independent checks first. Codex then runs in an isolated
        sandbox with live telemetry, automatic WIP snapshots, and a live-extendable workspace window.
      </p>
      {draft.base && <>
        <p className="mt-1 text-sm text-white/70">A rules change creates a new version with its own playtest. Existing matches stay as played.</p>
        <details className="mt-3 text-sm text-white/80">
          <summary className="cursor-pointer text-cyan-100">Original brief and rules</summary>
          <p className="mt-2 whitespace-pre-wrap break-words">{draft.base.source.brief}</p>
          <Rules rules={draft.base.source.rules} />
        </details>
      </>}
    </header>
    <fieldset className="min-w-0 space-y-4 text-sm text-white/75" disabled={disabled}>
      <div className="grid items-stretch gap-4 md:grid-cols-[minmax(0,2fr)_minmax(240px,1fr)]">
        <label className="flex flex-col">{draft.base ? "What should change?" : "Game prompt"}
          <textarea className={`${textareaClass} min-h-32 flex-1 resize-y leading-relaxed`} rows={5} maxLength={8000} value={draft.brief}
            placeholder={draft.base ? "Describe what to change and what to keep." : "Describe the objective, what players can see and how they can help or block each other."}
            onInput={event => update({ brief: event.currentTarget.value })} />
        </label>
        <div className="flex min-w-0 flex-col gap-2">
          <HouseSelect
            label="House room"
            value={draft.backgroundId}
            options={roomOptions}
            disabled={disabled}
            onChange={value => update({ backgroundId: value as CompetitionBackgroundId })}
          />
          {room && <span aria-hidden className="min-h-24 flex-1 rounded-md border border-white/10 bg-cover bg-center"
            style={{ backgroundImage: `url("/visual/${room.id}.${room.extension}")` }} />}
        </div>
      </div>
      {!draft.base && (examples.length > 0 || draft.referenceVersionDigest) && <div className="max-w-xl space-y-2">
        <HouseSelect
          label="Reference game (optional)"
          value={draft.referenceVersionDigest ?? ""}
          options={referenceOptions}
          disabled={disabled}
          onChange={value => update({ referenceVersionDigest: value || undefined })}
        />
        <p className="text-xs text-white/65">Give Codex the source of a released game as an example. The new game gets its own rules and checks.</p>
      </div>}
      {modelChoices.length > 0 && roleModels && <section aria-label="Builder models and reasoning" className="space-y-3 rounded-lg border border-white/10 bg-white/[0.02] p-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h3 className="text-sm font-medium text-white">Stage models & reasoning (OpenAI 6+ tier)</h3>
            <p className="text-xs text-white/65">Each stage uses the selected model and reasoning effort (defaults to Medium) on the same warm container.</p>
          </div>
          <button type="button" className="influence-button-quiet rounded-md px-2.5 py-1.5 text-xs"
            onClick={() => syncAllRoles(roleModels.planning, draft.reasoning.planning)}>
            Sync all stages to planning
          </button>
        </div>
        <div className="grid gap-4 sm:grid-cols-2">
          {roleFields.map(role => <div key={role.key} className="min-w-0 space-y-1.5 rounded-lg border border-white/10 bg-black/20 p-3">
            <div className="grid gap-2.5 sm:grid-cols-[minmax(0,1fr)_124px]">
              <ModelCombobox
                label={`${role.label} model`}
                options={modelChoices}
                value={roleModels[role.key]}
                disabled={disabled}
                onChange={value => updateRole(role.key, value)}
              />
              <HouseSelect
                label="Reasoning"
                ariaLabel={`${role.label} reasoning effort`}
                value={draft.reasoning[role.key]}
                options={reasoningOptions}
                disabled={disabled}
                minMenuWidth={200}
                onChange={value => updateReasoning(role.key, value as PuzzlerBuildReasoningEffort)}
              />
            </div>
            <p className="text-xs text-white/60">{role.hint}</p>
          </div>)}
        </div>
      </section>}
      <div className="grid items-end gap-4 sm:grid-cols-2 lg:grid-cols-5">
        <HouseSelect
          label="Players"
          value={String(draft.seatCount)}
          options={playerOptions}
          disabled={disabled}
          onChange={value => {
            const seatCount = Number(value);
            update({ seatCount, count: Math.min(draft.count, seatCount) });
          }}
        />
        <div className="flex items-end gap-2">
          <div className="min-w-0 flex-1">
            <HouseSelect
              label="Outcome"
              ariaLabel="Build outcome"
              value={draft.direction}
              options={outcomeOptions}
              disabled={disabled}
              onChange={value => update({ direction: value as BuildDraft["direction"] })}
            />
          </div>
          {draft.direction !== "ranking" && <div className="w-20">
            <HouseSelect
              label="Count"
              ariaLabel="Build selection count"
              value={String(draft.count)}
              options={countOptions}
              disabled={disabled}
              onChange={value => update({ count: Number(value) })}
            />
          </div>}
        </div>
        <HouseSelect
          label="Workspace window"
          ariaLabel="Workspace timeout"
          value={String(draft.maxWorkspaceMinutes)}
          options={workspaceTimeoutOptions}
          disabled={disabled}
          minMenuWidth={220}
          onChange={value => update({ maxWorkspaceMinutes: Number(value) })}
        />
        <HouseSelect
          label="Max submissions"
          ariaLabel="Max submissions"
          value={String(draft.attempts)}
          options={attemptOptions}
          disabled={disabled}
          minMenuWidth={220}
          onChange={value => update({ attempts: Number(value) })}
        />
        <OptionalBudget label="Build budget · USD" value={draft.budget} onChange={budget => update({ budget })} />
      </div>
      <p id="submission-limit" className="text-xs leading-relaxed text-white/65">
        Only code submissions count toward the submission limit. Workspace time can be extended live without interrupting Codex,
        and paused or timed-out workspaces are kept warm with automatic WIP snapshots.
      </p>
    </fieldset>
    <div className="flex flex-wrap items-center gap-4 border-t border-white/10 pt-4">
      <p className="min-w-0 basis-full break-words text-sm text-white/75 md:flex-1">
        This build uses paid calls to <strong>{roleModels ? roleModels.engine : model}</strong> ({draft.reasoning.engine} reasoning). {draft.budget.trim()
          ? "The token budget is a soft limit. Work in progress can exceed it."
          : "No token budget is set."} The sandbox fee is separate. You choose when to start a paid playtest.
      </p>
      {!unknown && <button type="button" disabled={submitting} className="influence-button-quiet rounded-md px-3 py-2 text-sm" onClick={onDiscard}>Discard draft</button>}
      <button type="submit" disabled={submitting} className="influence-button-primary rounded-md px-5 py-3 text-sm font-medium">
        {submitting ? "Submitting…" : unknown ? "Retry same request" : draft.base ? "Build new version" : "Build game"}
      </button>
    </div>
  </form>;
}

export function Rules({ rules }: { rules: string[] }) {
  return <ol className="mt-2 list-decimal space-y-1 break-words pl-5 text-sm leading-relaxed text-white/80">
    {rules.map((rule, index) => <li key={index}>{rule}</li>)}
  </ol>;
}
