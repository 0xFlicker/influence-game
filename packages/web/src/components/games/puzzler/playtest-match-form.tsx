"use client";

import type { OutcomeRequirement } from "@influence/engine/competitions/result";
import { useRef, useState } from "react";
import Link from "next/link";
import { useQueryClient } from "@tanstack/react-query";
import { useAdminSession } from "@/app/admin/admin-session";
import { HouseSelect, type HouseSelectOption } from "@/components/house-select";
import { ModelCombobox } from "@/components/model-combobox";
import { modelRateLabel } from "@/components/model-pricing";
import { ApiError, type ProviderModelInventoryEntry, type SavedAgent } from "@/lib/api";
import {
  createPuzzler,
  runPuzzler,
  type PuzzlerBuildReasoningEffort,
  type PuzzlerCreateInput,
  type PuzzlerVersion,
} from "@/lib/puzzler-api";
import { reasoningOptions } from "./build-form";
import { OptionalBudget, optionalBudgetUsd } from "./optional-budget";
import { ModelSpendNotice, resolveTrialCast, TrialCast, type CastSelection } from "./trial-cast";

const field = "w-full rounded-md border border-white/20 bg-[#111720] px-3 py-2 text-sm text-white focus:outline-cyan-300";

const outcomeOptions: HouseSelectOption[] = [
  { value: "ranking", label: "Full ranking", detail: "Order every player from 1st to last" },
  { value: "top", label: "Top K selection", detail: "Select the highest-ranked K seats" },
  { value: "bottom", label: "Bottom K selection", detail: "Select the lowest-ranked K seats" },
];

export function MatchForm({ version, agents, models, houseDefault, loadingChoices, canProduce, highlighted }: {
  version: PuzzlerVersion;
  agents: SavedAgent[];
  models: ProviderModelInventoryEntry[];
  houseDefault?: string;
  loadingChoices: boolean;
  canProduce: boolean;
  highlighted?: boolean;
}) {
  const session = useAdminSession(), client = useQueryClient();
  const [selection, setSelection] = useState<CastSelection>(() => ({
    seats: Array.from({ length: version.playerCount }, () => ({ agentId: "" })), usePreferences: true,
  }));
  const cast = { agents, models, houseDefault, selection };
  const [direction, setDirection] = useState<"ranking" | "top" | "bottom">("ranking");
  const [count, setCount] = useState(2);
  const [budget, setBudget] = useState("");
  const [reasoningEffort, setReasoningEffort] = useState<PuzzlerBuildReasoningEffort>("medium");
  const [fallbackModel, setFallbackModel] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [gameId, setGameId] = useState<string | null>(null);
  const [started, setStarted] = useState(false);
  const pending = useRef(false);
  const [submission, setSubmission] = useState<{ input: PuzzlerCreateInput; cast: typeof cast } | null>(null);
  const candidate = version.status === "candidate";
  const outcome: OutcomeRequirement | null = candidate ? version.checkedOutcome
    : direction === "ranking" ? { kind: "ranking" } : { kind: "selection", direction, count };

  async function launch() {
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    setError(null);
    let id = gameId;
    try {
      if (!id) {
        if (!outcome || (candidate && !version.checked)) throw new Error("Check the rules before starting a playtest.");
        if (outcome.kind === "selection" && (!Number.isInteger(outcome.count) || outcome.count < 1 || outcome.count > version.playerCount)) {
          throw new Error(`Choose a selection of one to ${version.playerCount} agents.`);
        }
        let input = submission?.input;
        if (!input) {
          const maxProviderCostUsd = optionalBudgetUsd(budget, "model");
          const seats = resolveTrialCast(cast);
          const requestId = crypto.randomUUID();
          input = {
            requestId, versionDigest: version.digest, seed: `puzzler:${requestId}`,
            commission: { outcome, criteriaId: version.criteriaId, tiePolicyId: version.tiePolicyId, consequence: { kind: "record_result" } },
            seats, maxProviderCostUsd, qualification: candidate,
            reasoningEffort,
            ...(fallbackModel ? { fallbackModel } : {}),
          };
          setSubmission({ input, cast });
        }
        const created = await createPuzzler(input);
        if (!session.active) return;
        id = created.gameId;
        setGameId(id);
      }
      await runPuzzler(id);
      setStarted(true);
    } catch (cause) {
      if (!id && cause instanceof ApiError && cause.status === 400 && session.active) {
        setSubmission(null);
        void client.invalidateQueries({ queryKey: ["admin", session.scope, "puzzler-cast-options"] });
        void client.invalidateQueries({ queryKey: ["admin", session.scope, "puzzler-models"] });
      }
      setError(cause instanceof Error ? cause.message : "Puzzler operation failed");
    } finally {
      pending.current = false;
      setBusy(false);
      if (session.active) void client.invalidateQueries({ queryKey: ["admin", session.scope, "puzzler-packages", version.digest, "recordings"] });
    }
  }

  return <section className={`space-y-4 border-t border-white/15 pt-6 transition-all duration-500 ${highlighted ? "rounded-xl bg-cyan-500/[0.06] px-4 pb-5 ring-1 ring-cyan-400/45" : ""}`} aria-label="Cast and models">
    <h2 id={`cast-${version.digest}`} tabIndex={-1} className="scroll-mt-24 text-xl font-medium focus:outline-none">{candidate ? "Playtest" : "Play"} {version.title} v{version.version}</h2>
    {busy && <p role="status">Starting the match…</p>}
    {loadingChoices ? <p role="status">Loading agents and models…</p>
      : !submission && !models.length ? <p role="status">No supported models are configured for this environment.</p>
      : <fieldset className="min-w-0 space-y-4" disabled={busy || !!gameId}>
      <TrialCast {...(submission?.cast ?? cast)} disabled={busy || !!gameId} onChange={next => {
        setSubmission(null);
        setError(null);
        setSelection(next);
      }} />
      <div className="grid items-start gap-4 md:grid-cols-2">
        <div className="min-w-0">
          <ModelCombobox
            label="Fallback model (optional)"
            options={[
              { value: "", label: "None — retry primary model only", detail: "Auto-retries on transient 503/429" },
              ...models.map(item => ({
                value: item.catalogId,
                label: item.displayName,
                detail: item.metadata?.rateCard ? modelRateLabel(item.metadata.rateCard) : undefined,
              })),
            ]}
            value={fallbackModel}
            disabled={busy || !!gameId}
            onChange={next => { setSubmission(null); setError(null); setFallbackModel(next); }}
          />
          <p className="mt-1.5 text-xs text-white/65">
            Automatically used as a secondary route if a seat&apos;s primary model hits a provider outage or rate limit.
          </p>
        </div>
        <div className="min-w-0">
          <HouseSelect
            label="Reasoning effort"
            value={reasoningEffort}
            options={reasoningOptions}
            disabled={busy || !!gameId}
            onChange={next => { setSubmission(null); setError(null); setReasoningEffort(next as PuzzlerBuildReasoningEffort); }}
          />
          <p className="mt-1.5 text-xs text-white/65">
            Applied to every contestant model that supports reasoning effort (falls back cleanly when unsupported).
          </p>
        </div>
      </div>
      <div className="grid items-end gap-4 sm:grid-cols-3">
        {candidate && outcome ? <p className="py-2 text-sm text-white/80">
          Checked outcome · {outcome.kind === "ranking" ? "Full ranking" : `${outcome.direction === "top" ? "Top" : "Bottom"} ${outcome.count}`}
        </p> : <>
          <div className="min-w-0">
            <HouseSelect
              label="Outcome"
              value={direction}
              options={outcomeOptions}
              disabled={busy || !!gameId}
              onChange={next => { setSubmission(null); setDirection(next as typeof direction); }}
            />
          </div>
          {direction !== "ranking" && <label className="text-sm text-white/70">K
            <input aria-label="Match selection count" className={`${field} mt-2`} type="number" min={1} max={version.playerCount} value={count || ""} onInput={event => { setSubmission(null); setCount(event.currentTarget.valueAsNumber); }} />
          </label>}
        </>}
        <OptionalBudget label="Model budget · USD" value={budget} onChange={value => { setSubmission(null); setBudget(value); }} />
      </div>
      <div className="flex flex-wrap items-center gap-5">
        {!gameId && <button className="influence-button-primary rounded-md px-5 py-3 text-sm font-medium" disabled={selection.seats.some(seat => !seat.agentId)} onClick={() => void launch()}>
          {busy ? "Starting…" : candidate ? "Start playtest" : "Start match"}
        </button>}
        <ModelSpendNotice hasBudget={Boolean(budget.trim())} />
      </div>
    </fieldset>}
    {error && <p role="alert" className="text-red-200">{error}</p>}
    {gameId && !busy && <div className="flex flex-wrap gap-5 border-t border-white/10 pt-6">
      {started && <p role="status">Match submitted. Follow its progress in Matches.</p>}
      {started && <Link className="text-cyan-100 underline" href={`/games/${gameId}`}>Watch accepted play ↗</Link>}
      {started && canProduce && <Link className="text-cyan-100 underline" href={`/admin/production/games/${encodeURIComponent(gameId)}`}>Open in Production Studio ↗</Link>}
      {started ? <button className="underline" onClick={() => { setSubmission(null); setGameId(null); setStarted(false); }}>Set up another match</button>
        : <button className="underline" onClick={() => void launch()}>Retry this match</button>}
    </div>}
  </section>;
}
