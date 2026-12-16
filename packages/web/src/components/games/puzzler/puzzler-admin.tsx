"use client";
import type { OutcomeRequirement } from "@influence/engine/competitions/result";
import { DEFAULT_GAME_FALLBACKS, DEFAULT_MODEL_CATALOG_ID } from "@influence/engine/model-defaults";
import { isHouseModelCutoffActive, isModelRetired } from "@influence/engine/model-route-metadata";
import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useAuth } from "../../../hooks/use-auth";
import { permitsAdminEntry } from "@/app/admin/admin-sections";
import { accessDenied, useAdminSession } from "../../../app/admin/admin-session";
import { ApiError, listAgents, type ProviderModelInventoryEntry, type SavedAgent } from "../../../lib/api";
import { HouseSelect } from "@/components/house-select";
import { ModelCombobox } from "@/components/model-combobox";
import { modelRateLabel } from "@/components/model-pricing";
import { canPlayPuzzlerVersion, createPuzzler, getPuzzlerModels, getPuzzlerLibrary, getPuzzlerSource, runPuzzler, type PuzzlerBuildReasoningEffort, type PuzzlerCreateInput, type PuzzlerVersion } from "../../../lib/puzzler-api";
import { PuzzlerPlayer, type ViewedMoment } from "./puzzler-player";
import type { PuzzlerBoardMode } from "./puzzler-cues";
import { reasoningOptions } from "./build-form";
import { presentationEditorPath } from "../../../lib/puzzler-replay-paths";
import { sceneMomentLabel } from "./scene-timing";
import { PackageLibrary } from "./package-library";
import { ModelSpendNotice, resolveTrialCast, TrialCast, type CastSelection } from "./trial-cast";
import { OptionalBudget, optionalBudgetUsd } from "./optional-budget";
import { GameBuilder } from "./game-builder";
import { PuzzlerMatchDiagnosticsPanel } from "./match-diagnostics";

const field = "w-full rounded-md border border-white/20 bg-[#111720] px-3 py-2 text-sm text-white focus:outline-cyan-300";
export function PuzzlerAdmin() {
  const session = useAdminSession();
  const { account } = useAuth();
  const canProduce = !!account && permitsAdminEntry({ access: "producer" }, account);
  const library = useQuery({ queryKey: ["admin", session.scope, "puzzler-library"], queryFn: ({ signal }) => getPuzzlerLibrary(signal), retry: false });
  const [versionDigest, setVersionDigest] = useState("");
  const [highlightedDigest, setHighlightedDigest] = useState<string | null>(null);
  const highlightTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => { if (highlightTimer.current) clearTimeout(highlightTimer.current); }, []);
  const versions = library.data?.versions ?? [];
  const selectedVersion = versions.find(version => version.digest === versionDigest && version.status !== "rejected")
    ?? versions.find(version => version.status === "qualified") ?? versions.find(version => version.status === "candidate");
  const playable = canPlayPuzzlerVersion(selectedVersion);
  const agents = useQuery({ queryKey: ["admin", session.scope, "puzzler-cast-options"], enabled: playable, queryFn: ({ signal }) => listAgents(signal), retry: false });
  const models = useQuery({ queryKey: ["admin", session.scope, "puzzler-models"], enabled: playable, queryFn: ({ signal }) => getPuzzlerModels(signal), retry: false });
  // Keep the mounted match and its retry identity across transient background
  // refresh failures. A permission denial must hide even cached choices.
  const failed = [library, agents, models].filter(query => query.isError);
  if (failed.some(query => accessDenied(query.error))) {
    return <p role="alert">Puzzler access changed. Refresh to check your permissions.</p>;
  }
  // The agent collection includes submitted revisions which may still be awaiting review.
  const cast = agents.data?.filter(agent => agent.contentRevisionId ||
    (!agent.latestContentRevisionId && !agent.moderationRequired)) ?? [];
  const routes = models.data?.models.filter(model => model.configured && model.available !== false && model.metadata?.rateCard &&
    !isModelRetired(model.metadata.documented) && !isHouseModelCutoffActive(models.data.cutoffs?.[model.catalogId]) &&
    model.providerProfileId !== "lm-studio" && model.providerProfileId !== "custom-openai-compatible") ?? [];
  const defaults = models.data?.defaultManifest ?? [{ catalogId: DEFAULT_MODEL_CATALOG_ID }, ...DEFAULT_GAME_FALLBACKS];
  const houseDefault = defaults.find(entry => routes.some(model => model.catalogId === entry.catalogId))?.catalogId;
  async function setup(digest: string) {
    const refreshed = await library.refetch({ throwOnError: true });
    if (!session.active) return;
    const target = refreshed.data?.versions.find(item => item.digest === digest);
    if (!target || target.status === "rejected") throw new Error("This version is unavailable in Saved versions.");
    if (canPlayPuzzlerVersion(target)) {
      if (agents.isLoadingError) await agents.refetch({ throwOnError: true });
      if (models.isLoadingError) await models.refetch({ throwOnError: true });
    }
    setVersionDigest(digest);
    setHighlightedDigest(digest);
    if (highlightTimer.current) clearTimeout(highlightTimer.current);
    highlightTimer.current = setTimeout(() => setHighlightedDigest(null), 2200);
    const targetId = `${canPlayPuzzlerVersion(target) ? "cast" : "rules"}-${digest}`;
    const reveal = () => {
      if (!session.active) return;
      const element = document.getElementById(targetId);
      if (!element) return;
      element.scrollIntoView?.({ behavior: "smooth", block: "start" });
      element.focus({ preventScroll: true });
    };
    window.requestAnimationFrame(() => window.requestAnimationFrame(reveal));
  }
  return <div className="mx-auto max-w-6xl space-y-6 py-3 text-white">
    <header><p className="text-xs uppercase tracking-[.2em] text-cyan-100/60">The House · Competition library</p>
      <h1 className="mt-3 text-3xl font-semibold">Puzzler</h1>
      <p className="mt-2 max-w-xl text-white/65">Build or import a game, review its rules and choose who plays.</p>
    </header>
    {failed.length > 0 && <p role="alert" className="rounded-md border border-red-400/30 bg-red-500/10 p-4 text-red-100">
      {failed[0]?.error?.message} <button className="underline" onClick={() => failed.forEach(query => void query.refetch())}>Try again</button>
    </p>}
    <GameBuilder version={selectedVersion} versions={versions} onSetup={setup} />
    <section aria-label="Saved games" className="space-y-1">
      <h2 className="text-xl font-medium">Saved versions</h2>
      {library.isPending && <p role="status">Loading saved games…</p>}
      {library.isSuccess && !versions.length && <p className="text-white/60">No games yet. Completed builds and imported plugins will appear here.</p>}
      {versions.map(version => <label key={version.digest} className="flex cursor-pointer items-center gap-4 border-b border-white/10 py-3">
        <input type="radio" name="version" checked={selectedVersion?.digest === version.digest} onChange={() => setVersionDigest(version.digest)} disabled={version.status === "rejected"} />
        <span className="min-w-0 flex-1 break-words"><strong>{version.title}</strong><span className="ml-3 text-sm text-white/60" title={version.digest}>{version.playerCount} players · v{version.version} · build {version.digest.slice(7, 15)}</span></span>
        <span className="text-sm text-cyan-100/75">{version.status === "qualified" ? "Released" : version.status === "rejected" ? "Rejected" : "Candidate"}</span>
      </label>)}
    </section>
    <PackageLibrary version={selectedVersion} onInstalled={setVersionDigest} canProduce={canProduce} />
    {selectedVersion && playable &&
      !(agents.isLoadingError || models.isLoadingError) && <MatchForm key={selectedVersion.digest + selectedVersion.status}
        version={selectedVersion} agents={cast} models={routes} houseDefault={houseDefault}
        loadingChoices={agents.isPending || models.isPending} canProduce={canProduce}
        highlighted={highlightedDigest === selectedVersion.digest} />}
  </div>;
}

export function MatchForm({ version, agents, models, houseDefault, loadingChoices, canProduce, highlighted }: {
  version: PuzzlerVersion; agents: SavedAgent[]; models: ProviderModelInventoryEntry[]; houseDefault?: string; loadingChoices: boolean; canProduce: boolean; highlighted?: boolean;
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
        // A lost response can follow a successful create. Retry with exactly
        // the same paid routes even if profile preferences have refreshed.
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
      // A validation rejection never created a match. Refresh stale options
      // without dropping the operator's draft or retrying any paid work.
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
          <label className="text-sm text-white/70">Outcome
            <select aria-label="Match outcome" className={`${field} mt-2`} value={direction} onChange={event => { setSubmission(null); setDirection(event.target.value as typeof direction); }}>
              <option value="ranking">Full ranking</option><option value="top">Top K selection</option><option value="bottom">Bottom K selection</option>
            </select>
          </label>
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
      {started && <p role="status">Match submitted. Follow its progress in Recorded matches.</p>}
      {started && <Link className="text-cyan-100 underline" href={`/games/${gameId}`}>Watch accepted play ↗</Link>}
      {started && canProduce && <Link className="text-cyan-100 underline" href={`/admin/puzzler/${gameId}`}>Open Source and Selected cut ↗</Link>}
      {started ? <button className="underline" onClick={() => { setSubmission(null); setGameId(null); setStarted(false); }}>Set up another match</button>
        : <button className="underline" onClick={() => void launch()}>Retry this match</button>}
    </div>}
  </section>;
}

export function PuzzlerStudio({ gameId }: { gameId: string }) {
  const session = useAdminSession();
  const source = useQuery({
    queryKey: ["admin", session.scope, "puzzler-studio-source", gameId],
    queryFn: ({ signal }) => getPuzzlerSource(gameId, "combined", signal),
    retry: false, gcTime: 0, refetchOnWindowFocus: false,
  });
  const viewed = source.isSuccess ? source.data : undefined;
  const [geometry, setGeometry] = useState({ width: 1280, height: 720 });
  const [selected, setSelected] = useState<string[]>([]);
  const [mode, setMode] = useState<"source" | "selected">("source");
  const [boardMode, setBoardMode] = useState<PuzzlerBoardMode>("auto");
  const [showThinking, setShowThinking] = useState(false);
  const [playing, setPlaying] = useState<ViewedMoment | null>(null);
  const button = "influence-button-secondary rounded-md px-4 py-2 text-sm";
  function saveSelection() {
    if (!viewed || viewed.status !== "completed") return;
    const body = JSON.stringify({ sourceDigest: viewed.sourceDigest, gameId, audience: "combined", selectedIds: selected, boardMode, thinking: showThinking, ...geometry }, null, 2);
    const url = URL.createObjectURL(new Blob([body], { type: "application/json" }));
    const link = document.createElement("a"); link.href = url; link.download = `puzzler-${gameId}-selection.json`; link.click(); URL.revokeObjectURL(url);
  }
  return <div className="mx-auto max-w-7xl space-y-6 px-5 py-8 text-white">
    <nav className="flex gap-5 text-sm text-white/60"><Link href="/admin/puzzler">← Puzzler library</Link><Link href={`/games/${gameId}`}>Watch game</Link></nav>
    <header><p className="text-xs uppercase tracking-[.2em] text-cyan-100/60">Puzzler · Production</p><h1 className="mt-3 text-3xl">{viewed?.moments[0]?.scene.title ?? "House competition"}</h1></header>
    {source.error && <div className="space-y-4">
      <p role="alert" className="text-red-200">{source.error.message} <button className="underline" onClick={() => void source.refetch()}>Try again</button></p>
      <PuzzlerMatchDiagnosticsPanel gameId={gameId} />
    </div>}
    {!source.data && !source.error && <p role="status">Preparing the authorized source…</p>}
    {viewed && <>
      <div className="flex flex-wrap items-center gap-3"><button aria-pressed={mode === "source"} className={button} onClick={() => setMode("source")}>Source</button>
        <button aria-pressed={mode === "selected"} className={button} onClick={() => setMode("selected")}>Selected cut · {selected.length}</button>
        <label className="flex items-center gap-2 text-sm text-white/80">
          <span>Board</span>
          <select aria-label="Board visibility mode" className="rounded-md border border-white/20 bg-[#111720] px-2.5 py-1.5 text-sm text-white" value={boardMode} onChange={event => setBoardMode(event.target.value as PuzzlerBoardMode)}>
            <option value="auto">Auto</option>
            <option value="show">Show board</option>
            <option value="hide">Hide board</option>
          </select>
        </label>
        <label className="flex items-center gap-2 text-sm text-white/80">
          <input type="checkbox" checked={showThinking} onChange={event => setShowThinking(event.target.checked)} />
          <span>Show thinking</span>
        </label>
        {viewed.status === "completed" && playing && playing.sourceDigest === viewed.sourceDigest &&
          <Link className="text-sm font-medium text-cyan-100 underline" href={presentationEditorPath(gameId,
            {moment: playing.momentId, revision: playing.sourceDigest, audience: "combined"})}>Edit this moment</Link>}
      </div>
      <div className="rounded-xl border border-white/10 bg-black"><PuzzlerPlayer source={viewed} selectedIds={mode === "selected" ? selected : undefined} boardMode={boardMode} thinking={showThinking} onThinkingChange={setShowThinking} onGeometry={setGeometry} onMoment={setPlaying} /></div>
      <section aria-label="Editorial moments" className="space-y-2"><h2 className="text-xl">Accepted moments</h2>{viewed.moments.map(moment => <label key={moment.id} className="flex items-center gap-4 border-b border-white/10 py-3"><input type="checkbox" checked={selected.includes(moment.id)} onChange={event => setSelected(previous => event.target.checked ? [...previous, moment.id] : previous.filter(id => id !== moment.id))} /><span className="text-sm text-white/35">{moment.ordinal}</span><span>{sceneMomentLabel(moment, viewed)}</span></label>)}</section>
      {viewed.status === "completed" ? <button className={button} disabled={!selected.length} onClick={saveSelection}>Save selection</button>
        : <p className="text-sm text-white/60">You can save a selection after this match finishes.
          {" "}<button className="underline" disabled={source.isFetching} onClick={() => void source.refetch()}>Refresh accepted play</button></p>}
    </>}
  </div>;
}
