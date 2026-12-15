"use client";

import { competitionBackgrounds, defaultCompetitionBackgroundId, type CompetitionBackgroundId } from "@influence/engine/competitions/backgrounds";
import { ModelCombobox } from "@/components/model-combobox";
import { modelRateLabel } from "@/components/model-pricing";
import type {
  PuzzlerBuild, PuzzlerBuilderModel, PuzzlerBuildRequest, PuzzlerBuildRoleModels, PuzzlerVersion, PuzzlerVersionBrief,
} from "@/lib/puzzler-api";
import { OptionalBudget, optionalBudgetUsd } from "./optional-budget";

export interface BuildDraft {
  brief: string;
  base?: { digest: string; name: string; source: PuzzlerVersionBrief };
  referenceVersionDigest?: string;
  backgroundId: CompetitionBackgroundId;
  seatCount: number;
  direction: "ranking" | "top" | "bottom";
  count: number;
  attempts: number;
  budget: string;
  models?: PuzzlerBuildRoleModels;
}

export function buildDraft(base?: BuildDraft["base"], retry?: PuzzlerBuild, defaultModels?: PuzzlerBuildRoleModels): BuildDraft {
  const settings = retry ?? base?.source;
  const selection = settings?.outcome.kind === "selection" ? settings.outcome : undefined;
  return {
    base, brief: retry?.brief ?? "", backgroundId: settings?.backgroundId ?? defaultCompetitionBackgroundId,
    seatCount: settings?.seatCount ?? 4, direction: selection?.direction ?? "ranking", count: selection?.count ?? 1,
    attempts: retry?.maxBuildAttempts ?? 2, budget: retry?.maxBuildCostUsd?.toString() ?? "",
    referenceVersionDigest: retry?.referenceVersionDigest,
    models: retry?.models ?? (defaultModels ? { ...defaultModels } : undefined),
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
    maxBuildAttempts: draft.attempts, maxBuildCostUsd, baseVersionDigest: draft.base?.digest,
    referenceVersionDigest: draft.base ? undefined : draft.referenceVersionDigest,
    ...(draft.models && { models: draft.models }),
  };
}

const roleFields: ReadonlyArray<{ key: keyof PuzzlerBuildRoleModels; label: string; hint: string }> = [
  { key: "planning", label: "Planning model", hint: "Rules design & independent audit" },
  { key: "engine", label: "Engine implementation model", hint: "rules.ts, context.ts & scenarios" },
  { key: "rendering", label: "Rendering implementation model", hint: "presentation.ts, SVG boards & previews" },
  { key: "validator", label: "Validation & critic model", hint: "Engine code critic & multimodal visual critic" },
];

const field = "mt-2 w-full rounded-md border border-white/20 bg-surface-raised px-3 py-2 text-sm text-white focus:outline-cyan-300";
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
  const syncAllRoles = (catalogId: string) => {
    update({ models: { planning: catalogId, engine: catalogId, rendering: catalogId, validator: catalogId } });
  };
  return <form aria-label="Game builder" className="influence-panel space-y-5 rounded-xl p-4 sm:p-6"
    onSubmit={event => { event.preventDefault(); onSubmit(); }}>
    <header>
      <h2 className="break-words text-xl font-medium">{draft.base ? `Revise ${draft.base.name}` : "Create a game"}</h2>
      <p className="mt-1 max-w-3xl text-sm leading-relaxed text-white/75">
        The builder designs the rules and writes independent checks first. Codex then has up to 30 minutes in an isolated
        sandbox to edit the source, compile the game, run scenarios and inspect previews.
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
    <fieldset className="min-w-0 space-y-4 text-sm text-white/75" disabled={submitting || unknown}>
      <div className="grid items-stretch gap-4 md:grid-cols-[minmax(0,2fr)_minmax(240px,1fr)]">
        <label className="flex flex-col">{draft.base ? "What should change?" : "Game prompt"}
          <textarea className={`${field} min-h-32 flex-1 resize-y leading-relaxed`} rows={5} maxLength={8000} value={draft.brief}
            placeholder={draft.base ? "Describe what to change and what to keep." : "Describe the objective, what players can see and how they can help or block each other."}
            onInput={event => update({ brief: event.currentTarget.value })} />
        </label>
        <label className="flex min-w-0 flex-col">House room
          <select className={field} value={draft.backgroundId}
            onChange={event => update({ backgroundId: event.target.value as CompetitionBackgroundId })}>
            {competitionBackgrounds.map(item => <option key={item.id} value={item.id}>{item.label}</option>)}
          </select>
          {room && <span aria-hidden className="mt-2 min-h-24 flex-1 rounded-md bg-cover bg-center"
            style={{ backgroundImage: `url("/visual/${room.id}.${room.extension}")` }} />}
        </label>
      </div>
      {!draft.base && (examples.length > 0 || draft.referenceVersionDigest) && <div>
        <label className="block max-w-xl">Reference game (optional)
          <select className={field} value={draft.referenceVersionDigest ?? ""} onChange={e => update({referenceVersionDigest: e.target.value || undefined})}>
            <option value="">No reference</option>
            {draft.referenceVersionDigest && !examples.some(v => v.digest === draft.referenceVersionDigest) &&
              <option value={draft.referenceVersionDigest} disabled>Previous reference unavailable</option>}
            {examples.map(v => <option key={v.digest} value={v.digest}>{v.title} v{v.version} · {v.playerCount} players</option>)}
          </select>
        </label>
        <p className="mt-2">Give Codex the source of a released game as an example. The new game gets its own rules and checks.</p>
      </div>}
      {modelChoices.length > 0 && roleModels && <section aria-label="Builder models" className="space-y-3 rounded-lg border border-white/10 bg-white/[0.02] p-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h3 className="text-sm font-medium text-white">Builder models (OpenAI 6+ tier)</h3>
            <p className="text-xs text-white/65">Each role runs on the same warm workspace container with per-phase cost tracking.</p>
          </div>
          <button type="button" className="influence-button-quiet rounded-md px-2.5 py-1.5 text-xs"
            onClick={() => syncAllRoles(roleModels.planning)}>
            Sync all roles to planning
          </button>
        </div>
        <div className="grid gap-4 sm:grid-cols-2">
          {roleFields.map(role => <div key={role.key} className="min-w-0">
            <ModelCombobox
              label={role.label}
              options={modelChoices}
              value={roleModels[role.key]}
              disabled={submitting || unknown}
              onChange={value => updateRole(role.key, value)}
            />
            <p className="mt-1 text-xs text-white/60">{role.hint}</p>
          </div>)}
        </div>
      </section>}
      <div className="grid items-end gap-4 sm:grid-cols-2 lg:grid-cols-[0.65fr_1.45fr_1fr_1.25fr]">
        <label>Players
          <select className={field} aria-label="Players" value={draft.seatCount} onChange={event => {
            const seatCount = Number(event.target.value);
            update({ seatCount, count: Math.min(draft.count, seatCount) });
          }}>
            {Array.from({ length: 11 }, (_, i) => <option key={i}>{i + 2}</option>)}
          </select>
        </label>
        <div className="flex gap-2">
          <label className="min-w-0 flex-1">Outcome
            <select className={field} aria-label="Build outcome" value={draft.direction}
              onChange={event => update({ direction: event.target.value as BuildDraft["direction"] })}>
              <option value="ranking">Full ranking</option><option value="top">Top players</option><option value="bottom">Bottom players</option>
            </select>
          </label>
          {draft.direction !== "ranking" && <label className="w-20">Count
            <select className={field} aria-label="Build selection count" value={draft.count} onChange={event => update({ count: Number(event.target.value) })}>
              {Array.from({ length: draft.seatCount }, (_, i) => <option key={i}>{i + 1}</option>)}
            </select>
          </label>}
        </div>
        <label>Max submissions
          <select className={field} aria-label="Max submissions" aria-describedby="submission-limit" value={draft.attempts} onChange={event => update({ attempts: Number(event.target.value) })}>
            <option value="1">1</option><option value="2">2</option><option value="3">3</option>
          </select>
        </label>
        <OptionalBudget label="Build budget · USD" value={draft.budget} onChange={budget => update({ budget })} />
      </div>
      <p id="submission-limit" className="leading-relaxed">
        Only code submissions count toward this limit. Design corrections and reviews use the build budget. {draft.attempts === 1
          ? "If a check fails, the build stops for your review."
          : "If a check fails, Codex can fix the game in the same workspace and resubmit."}
      </p>
    </fieldset>
    <div className="flex flex-wrap items-center gap-4 border-t border-white/10 pt-4">
      <p className="min-w-0 basis-full break-words text-sm text-white/75 md:flex-1">
        This build uses paid calls to <strong>{roleModels ? roleModels.engine : model}</strong>. {draft.budget.trim()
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
