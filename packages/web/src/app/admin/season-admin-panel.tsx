"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { PermissionGate } from "@/components/admin-gate";
import { SeasonEnrollmentPanel } from "@/app/seasons/season-enrollment";
import { ProviderRouteEditor, type ProviderRouteEntry } from "@/app/admin/games/new/create-game-form";
import { DEFAULT_GAME_FALLBACKS } from "@influence/engine/model-defaults";
import { DEFAULT_MODEL_CATALOG_ID, modelCatalogEntryById, normalizeProviderManifest, type GameProviderManifest } from "@influence/engine/model-catalog";
import {
  closeAdminSeason,
  createAdminSeason,
  finalizeAdminSeason,
  getAdminSeasonModelManifest,
  getProviderModels,
  reconcileAdminSeasonAwards,
  getProducerSeasonDiagnostics,
  listSeasons,
  updateAdminSeasonModelManifest,
  type ProviderModelInventory,
  type ProducerSeasonDiagnostics,
  type SeasonIdentity,
} from "@/lib/api";

export function suggestSeasonName(seasons: Pick<SeasonIdentity, "name">[]): string {
  const highestNumber = seasons.reduce((highest, season) => {
    const match = /^Season\s+(\d+)$/i.exec(season.name.trim());
    return match ? Math.max(highest, Number(match[1])) : highest;
  }, -1);
  return `Season ${highestNumber + 1}`;
}

function sharedDailyFreeManifest(inventory: ProviderModelInventory): GameProviderManifest {
  return inventory.defaultManifest ?? normalizeProviderManifest([
    { catalogId: DEFAULT_MODEL_CATALOG_ID },
    ...DEFAULT_GAME_FALLBACKS,
  ]);
}

function seasonSlug(name: string): string {
  const readable = name
    .normalize("NFKD")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 64) || "season";
  return `${readable}-${crypto.randomUUID().slice(0, 8)}`;
}

/** Repair historical finalizations automatically; the API preserves existing grants and corrections. */
export async function recoverFinalizedSeasonAwards(seasons: Pick<SeasonIdentity, "id" | "name" | "status">[]) {
  for (const season of seasons) {
    if (season.status === "final" && season.name.trim().toLowerCase() === "season 0") await reconcileAdminSeasonAwards(season.id);
  }
}

export function SeasonAdminPanel() {
  const [seasons, setSeasons] = useState<SeasonIdentity[]>([]);
  const [selectedId, setSelectedId] = useState("");
  const [diagnostics, setDiagnostics] = useState<ProducerSeasonDiagnostics | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [newSeasonName, setNewSeasonName] = useState("Season 0");
  const loadedNameSuggestion = useRef(false);
  const refreshRequest = useRef(0);

  const refresh = useCallback(async (preferredId?: string) => {
    const request = ++refreshRequest.current;
    try {
      const next = await listSeasons();
      if (request !== refreshRequest.current) return;
      setSeasons(next);
      await recoverFinalizedSeasonAwards(next).catch(() => {
        if (request === refreshRequest.current) setNotice("Season badge recovery will retry when this page refreshes. Season operations remain available.");
      });
      if (request !== refreshRequest.current) return;
      if (!loadedNameSuggestion.current) {
        setNewSeasonName(suggestSeasonName(next));
        loadedNameSuggestion.current = true;
      }
      const selected = next.find((season) => season.id === preferredId)
        ?? next[0];
      setSelectedId(selected?.id ?? "");
      const nextDiagnostics = selected ? await getProducerSeasonDiagnostics(selected.id) : null;
      if (request !== refreshRequest.current) return;
      setDiagnostics(nextDiagnostics);
      setError(null);
    } catch (err) {
      if (request === refreshRequest.current) setError(err instanceof Error ? err.message : "Failed to load seasons.");
    } finally {
      if (request === refreshRequest.current) setLoading(false);
    }
  }, []);

  useEffect(() => { void refresh(); }, [refresh]);

  const selected = seasons.find((season) => season.id === selectedId) ?? null;
  const enrollment = diagnostics?.seasonId === selectedId ? diagnostics.enrollment : null;

  async function run(action: () => Promise<SeasonIdentity | void>) {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const result = await action();
      await refresh(result?.id ?? selectedId);
      return result;
    } catch (err) {
      setError(err instanceof Error ? err.message : "Season operation failed.");
    } finally {
      setBusy(false);
    }
  }

  async function createSeason() {
    const name = newSeasonName.trim();
    if (!name) {
      setError("Enter a season name.");
      return;
    }
    const created = await run(() => createAdminSeason({ slug: seasonSlug(name), name }));
    if (created) setNewSeasonName(suggestSeasonName([...seasons, created]));
  }

  if (loading) return <div className="influence-empty-state rounded-xl p-8 text-center text-sm">Loading seasons...</div>;

  return (
    <section aria-labelledby="season-operations-title">
      <div className="mb-6 flex flex-col gap-4 sm:flex-row sm:items-end sm:justify-between">
        <div>
          <h2 id="season-operations-title" className="text-xl font-semibold text-text-primary">Season operations</h2>
          <p className="influence-copy mt-1 text-sm">Create and close seasons, crown champions, and inspect producer-only competition evidence.</p>
        </div>
        <PermissionGate permission="manage_seasons">
          <form
            className="flex w-full flex-col gap-2 sm:w-auto sm:flex-row sm:items-end"
            onSubmit={(event) => { event.preventDefault(); void createSeason(); }}
          >
            <label className="text-xs influence-copy-muted">
              New season name
              <input
                type="text"
                value={newSeasonName}
                maxLength={120}
                disabled={busy}
                onChange={(event) => setNewSeasonName(event.target.value)}
                className="mt-1 block w-full rounded-lg border border-border-active bg-surface-raised px-3 py-2 text-sm text-text-primary sm:w-56"
              />
            </label>
            <button type="submit" disabled={busy || !newSeasonName.trim()} className="influence-button-primary whitespace-nowrap rounded-lg px-4 py-2 text-sm disabled:opacity-50">Create season</button>
          </form>
        </PermissionGate>
      </div>

      {error && <p className="mb-4 rounded-lg border border-red-400/30 bg-red-400/10 px-4 py-3 text-sm text-red-300">{error}</p>}
      {seasons.length === 0 ? (
        <div className="influence-empty-state rounded-xl p-10 text-center text-sm">No seasons configured.</div>
      ) : (
        <>
          <div className="influence-panel rounded-xl p-5">
            <div className="flex flex-col gap-4 sm:flex-row sm:items-end sm:justify-between">
              <label className="text-xs influence-copy-muted">
                Season
                <select
                  className="mt-1 block min-w-64 rounded-lg border border-border-active bg-surface-raised px-3 py-2 text-sm text-text-primary"
                  value={selectedId}
                  onChange={(event) => { setSelectedId(event.target.value); void refresh(event.target.value); }}
                >
                  {seasons.map((season) => <option key={season.id} value={season.id}>{season.name} · {season.status}</option>)}
                </select>
              </label>
              {selected && (
                <PermissionGate permission="manage_seasons">
                  <div className="flex flex-wrap gap-2">
                    {selected.status === "active" && <button type="button" disabled={busy} onClick={() => run(() => closeAdminSeason(selected.id))} className="influence-button-secondary rounded-lg px-3 py-2 text-xs">Close admission</button>}
                    {selected.status === "closing" && <button type="button" disabled={busy} onClick={() => run(() => finalizeAdminSeason(selected.id))} className="influence-button-primary rounded-lg px-3 py-2 text-xs">Finalize crowns</button>}

                  </div>
                </PermissionGate>
              )}
            </div>
            {notice && <p role="status" className="mt-3 text-sm influence-copy-muted">{notice}</p>}
            {selected && (
              <dl className="mt-5 grid gap-3 border-t border-border-active/60 pt-5 text-xs sm:grid-cols-2">
                <Fact label="Status" value={selected.status} />
                <Fact label="Rated pool" value={selected.ratedPool} />
              </dl>
            )}
          </div>

          {selected?.status === "active" && (
            <PermissionGate permission="manage_seasons">
              <SeasonModelManifestPanel key={selected.id} season={selected} />
            </PermissionGate>
          )}

          {enrollment && (
            <SeasonEnrollmentPanel
              enrollment={enrollment}
              eligibleAgents={enrollment.eligibleAgents}
              className="influence-panel mt-4 rounded-xl p-5 text-text-primary"
            />
          )}

          <div className="mt-6 grid gap-4 sm:grid-cols-4">
            <EvidenceCount label="Hidden ratings" value={diagnostics?.ratings.length ?? 0} />
            <EvidenceCount label="Rating events" value={diagnostics?.ratingEvents.length ?? 0} />
            <EvidenceCount label="Receipt evidence" value={diagnostics?.receiptEvidence.length ?? 0} />
            <EvidenceCount label="Agent revisions" value={diagnostics?.revisions.length ?? 0} />
          </div>

          {diagnostics && (
            <SeasonEvidence diagnostics={diagnostics} />
          )}

          {diagnostics && diagnostics.ratings.length > 0 && (
            <details className="influence-panel mt-4 rounded-xl p-5">
              <summary className="cursor-pointer text-sm font-medium text-text-primary">Inspect hidden rating state</summary>
              <div className="mt-4 overflow-x-auto">
                <table className="w-full min-w-[620px] text-xs">
                  <thead><tr className="border-b border-border-active/60">{['Agent', 'μ', 'σ', 'Games', 'Policy'].map((label) => <th key={label} className="influence-table-header px-3 py-2 text-left">{label}</th>)}</tr></thead>
                  <tbody>{diagnostics.ratings.map((rating) => (
                    <tr key={rating.agentProfileId} className="influence-table-row">
                      <td className="px-3 py-2 font-mono text-text-primary">{rating.agentProfileId}</td>
                      <td className="px-3 py-2 font-mono influence-copy">{rating.mu.toFixed(3)}</td>
                      <td className="px-3 py-2 font-mono influence-copy">{rating.sigma.toFixed(3)}</td>
                      <td className="px-3 py-2 influence-copy-muted">{rating.gamesPlayed}</td>
                      <td className="px-3 py-2 influence-copy-muted">{rating.ratingPolicyVersion}</td>
                    </tr>
                  ))}</tbody>
                </table>
              </div>
            </details>
          )}
        </>
      )}
    </section>
  );
}

export function SeasonEvidence({ diagnostics }: { diagnostics: ProducerSeasonDiagnostics }) {
  return (
    <div className="mt-4 space-y-4">
      <div className="influence-panel rounded-xl p-5">
        <h3 className="text-sm font-medium text-text-primary">Readiness</h3>
        <dl className="mt-3 grid gap-3 text-xs sm:grid-cols-4">
          <Fact label="Assigned games" value={String(diagnostics.readiness.assignedGames)} />
          <Fact label="Non-terminal" value={String(diagnostics.readiness.nonTerminalGames)} />
          <Fact label="Unsettled seats" value={String(diagnostics.readiness.unsettledOwnedSeats)} />
          <Fact label="Can finalize" value={diagnostics.readiness.canFinalize ? "yes" : "no"} />
        </dl>
      </div>

      <EvidenceJson
        label="Rating transitions"
        value={diagnostics.ratingEvents.map((event) => ({
          id: event.id,
          eventType: event.eventType,
          agentProfileId: event.agentProfileId,
          agentRevisionId: event.agentRevisionId,
          before: event.beforeMu === null ? null : { mu: event.beforeMu, sigma: event.beforeSigma },
          after: { mu: event.afterMu, sigma: event.afterSigma },
          ratingPolicyVersion: event.ratingPolicyVersion,
          revisionPolicyVersion: event.revisionPolicyVersion,
          evidence: event.evidence,
          createdAt: event.createdAt,
        }))}
      />
      <EvidenceJson label="Pregame rating snapshots" value={diagnostics.ratingSnapshots} />
      <EvidenceJson label="Receipt reproduction" value={diagnostics.receiptEvidence} />
      <EvidenceJson
        label="Revision classifier evidence"
        value={diagnostics.revisions.map((revision) => ({
          id: revision.id,
          agentProfileId: revision.agentProfileId,
          ordinal: revision.ordinal,
          magnitude: revision.magnitude,
          fingerprint: revision.fingerprint,
          behaviorSnapshot: revision.behaviorSnapshot,
          effectiveRuntimeSnapshot: revision.effectiveRuntimeSnapshot,
          createdAt: revision.createdAt,
        }))}
      />
    </div>
  );
}

function SeasonModelManifestPanel({ season }: { season: SeasonIdentity }) {
  const [inventory, setInventory] = useState<ProviderModelInventory | null>(null);
  const [savedManifest, setSavedManifest] = useState<GameProviderManifest | null>(null);
  const [entries, setEntries] = useState<ProviderRouteEntry[]>([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");

  useEffect(() => {
    let current = true;
    setLoading(true);
    setError("");
    setNotice("");
    void Promise.all([
      getProviderModels(),
      getAdminSeasonModelManifest(season.id),
    ]).then(([nextInventory, nextManifest]) => {
      const activeManifest = nextManifest ?? sharedDailyFreeManifest(nextInventory);
      if (!current) return;
      setInventory(nextInventory);
      setSavedManifest(nextManifest);
      setEntries(activeManifest.map((entry, index) => ({
        ...entry,
        reasoningPolicy: entry.reasoningPolicy ?? modelCatalogEntryById(entry.catalogId)?.defaultReasoningPolicy ?? "medium",
        uiId: "season-route-" + season.id + "-" + index,
      })));
    }).catch(cause => {
      if (current) setError(cause instanceof Error ? cause.message : "Could not load the season model route.");
    }).finally(() => {
      if (current) setLoading(false);
    });
    return () => { current = false; };
  }, [season.id]);

  async function save() {
    setBusy(true);
    setError("");
    setNotice("");
    try {
      const manifest = entries.map((entry) => ({
        catalogId: entry.catalogId,
        reasoningPolicy: entry.reasoningPolicy,
        ...(entry.maxCallsPerGame === undefined ? {} : { maxCallsPerGame: entry.maxCallsPerGame }),
      }));
      const saved = await updateAdminSeasonModelManifest(season.id, manifest);
      setSavedManifest(saved);
      setNotice("Season route saved. Future draws will use it.");
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not save the season model route.");
    } finally {
      setBusy(false);
    }
  }

  async function resetSharedDefault() {
    if (!inventory) return;
    const sharedManifest = sharedDailyFreeManifest(inventory);
    setBusy(true);
    setError("");
    setNotice("");
    try {
      const saved = await updateAdminSeasonModelManifest(season.id, null);
      setSavedManifest(saved);
      setEntries(sharedManifest.map((entry, index) => ({
        ...entry,
        reasoningPolicy: entry.reasoningPolicy ?? modelCatalogEntryById(entry.catalogId)?.defaultReasoningPolicy ?? "medium",
        uiId: "season-route-" + season.id + "-default-" + index,
      })));
      setNotice("This season now follows the shared model route.");
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not restore the shared model route.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="influence-panel mt-4 rounded-xl p-5" aria-labelledby="season-model-route-title">
      <div>
        <h3 id="season-model-route-title" className="text-sm font-semibold text-text-primary">Daily Free model route</h3>
        <p className="influence-copy mt-1 text-sm">
          Set the contestant primary and fallback models for future draws in this season. Each draw saves its route on the game.
        </p>
      </div>
      {error && <p role="alert" className="mt-3 rounded-lg border border-red-400/30 bg-red-400/10 px-3 py-2 text-sm text-red-300">{error}</p>}
      {notice && <p role="status" className="mt-3 text-sm text-emerald-300">{notice}</p>}
      {loading ? (
        <p className="mt-4 text-sm influence-copy-muted">Loading model catalog…</p>
      ) : inventory ? (
        <>
          <p className="mt-3 text-xs influence-copy-muted">
            {savedManifest ? "Using a season-specific route." : "Following the shared default route."}
            {" "}Changing this setting does not rewrite games already drawn.
          </p>
          <div className="mt-4">
            <ProviderRouteEditor
              entries={entries}
              models={inventory.models}
              visualMode={false}
              activeRoute={entries}
              cutoffs={inventory.cutoffs}
              onChange={setEntries}
            />
          </div>
          <div className="mt-4 flex flex-wrap gap-2">
            <button type="button" disabled={busy || loading || entries.length === 0} onClick={() => void save()}
              className="influence-button-primary rounded-lg px-4 py-2 text-sm disabled:opacity-50">
              Save season route
            </button>
            {savedManifest && <button type="button" disabled={busy} onClick={() => void resetSharedDefault()}
              className="influence-button-secondary rounded-lg px-4 py-2 text-sm disabled:opacity-50">
              Use shared default
            </button>}
          </div>
        </>
      ) : null}
    </section>
  );
}

function EvidenceJson({ label, value }: { label: string; value: unknown }) {
  const count = Array.isArray(value) ? value.length : null;
  return (
    <details className="influence-panel mt-4 rounded-xl p-5">
      <summary className="cursor-pointer text-sm font-medium text-text-primary">
        {label}{count === null ? "" : ` · ${count}`}
      </summary>
      <pre className="mt-4 max-h-96 overflow-auto whitespace-pre-wrap break-words rounded-lg bg-black/20 p-4 font-mono text-[11px] leading-5 text-text-secondary">
        {JSON.stringify(value, null, 2)}
      </pre>
    </details>
  );
}

function Fact({ label, value }: { label: string; value: string }) {
  return <div><dt className="influence-copy-muted uppercase tracking-wider">{label}</dt><dd className="mt-1 text-text-primary">{value}</dd></div>;
}

function EvidenceCount({ label, value }: { label: string; value: number }) {
  return <div className="influence-panel rounded-xl p-4"><div className="font-mono text-2xl font-semibold text-text-primary">{value}</div><div className="influence-copy-muted mt-1 text-xs">{label}</div></div>;
}
