"use client";
import { VisualFailurePolicyControl, VisualFallbackConfigControl } from "../../../visual-failure-policy-control";
import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { resolveApiUrl } from "@/lib/api";
import { useAdminRead, useAdminSession, useAdminValue,type Operation } from "../../../admin-session";
import {ReconcileAttempt} from "../../../production-recovery-tools";
import { usePermissions } from "@/hooks/use-permissions";

import { VISUAL_IMAGE_MODEL_OPTIONS, type VisualFallbackImageModelId, type VisualFallbackTrigger, type VisualImageModelId } from "@influence/engine/visual-mode";
import { isActiveMediaJob, SceneRepairPanel, type MediaRecords } from "./scene-repair-panel";

type Policy = "best_effort" | "require_visuals";
interface Failure { kind: string; name: string; message: string; stack?: string; responseBody?: string; truncated?: boolean }
interface VisualExport {
  media: MediaRecords;
  gameId: string; gameStatus: string; policy: Policy; visualImageModel?: VisualImageModelId; visualFallbackImageModel?: VisualFallbackImageModelId; visualFallbackTrigger?: VisualFallbackTrigger; pause: { reason: string; boundarySequence: number } | null;
  assets: { status: string; failure: string | null } | null;
  rebuildPreview: { sceneId: string; roomId: string; boundarySequence: number; expectedRevision: number; previewHash: string;
    expectedParticipants: Array<{ id: string; name: string }>; sceneParticipants: Array<{ id: string; name: string }>; missingIds: string[]; extraIds: string[] } | null;
  rebuildError: string | null;
  contextFailures: Array<{ id: string; event: { boundarySequence: number | null; message: string }; evidence: { context?: { reason: string; sceneId: string | null; agentId: string; expectedParticipants: Array<{ id: string; name: string }>; sceneParticipants: Array<{ id: string; name: string }> } } | null }>;
  scenes: Array<{ id: string; roomId: string; boundarySequence: number; status: string; failure: string | null; imageArtifactId: string | null; candidateArtifactId: string | null; renderRevision: number; anchors: unknown[] | null }>;
  metrics: Array<{ provider: string; attempts: number; failed: number; uncertain: number; knownCostMicrousd: number; p50Ms: number | null; p95Ms: number | null }>;
  events: Array<{ id: string; event: { occurredAt: string; kind: string; outcome: string; message: string; operationId: string | null; sceneId: string | null; boundarySequence: number | null }; evidence: Failure | null }>;
  accounting: { knownCostMicrousd: number; unpricedAttempts: number; uncertainAttempts: number; attempts: Array<{ id: string; operationId: string; operationKey: string; sceneId:string|null; status: "pending" | "finished" | "needs_reconciliation" | "reconciled"; generation: number; provider: string; model: string; imageHash: string | null; request: unknown; localization: unknown; costMicrousd: number | null; receipt: { status: number | null; requestId: string | null; elapsedMs: number; usage: unknown; chargeUncertain: boolean; failure?: Failure } | null; reconciliation: unknown }> };
}
const button = "rounded border border-white/25 px-3 py-2 text-sm hover:bg-white/10 disabled:opacity-40";
const money = (value: number | null) => value === null ? "Unpriced" : `$${(value / 1_000_000).toFixed(4)}`;
const seconds = (value: number | null) => value === null ? "—" : `${(value / 1000).toFixed(1)}s`;
function Evidence({ value }: { value: unknown }) {
  return <pre className="mt-3 max-h-96 overflow-auto whitespace-pre-wrap break-words rounded bg-black/30 p-3 text-xs text-white/75">{JSON.stringify(value, null, 2)}</pre>;
}
function SceneImageDialog({ image, onClose }: { image: { url: string; label: string }; onClose: () => void }) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const dialog = dialogRef.current;
    dialog?.showModal();
    const overflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => { dialog?.close(); document.body.style.overflow = overflow; };
  }, []);
  return <dialog ref={dialogRef} aria-label={image.label} onCancel={(event) => { event.preventDefault(); onClose(); }}
    className="fixed inset-0 m-0 h-dvh max-h-none w-screen max-w-none border-0 bg-[#08090d] p-0 text-white backdrop:bg-black/90">
    <div className="flex h-full min-h-0 flex-col">
      <header className="flex shrink-0 items-center justify-between gap-4 border-b border-white/15 px-5 py-3">
        <p className="text-sm font-semibold">{image.label}</p>
        <div className="flex shrink-0 items-center gap-4">
          <a href={image.url} target="_blank" rel="noreferrer" className="text-sm text-white/70 underline">Open original</a>
          <button type="button" className={button} onClick={onClose} aria-label="Close full-screen image">Close ×</button>
        </div>
      </header>
      <div className="min-h-0 flex-1 p-3 sm:p-6">
        {/* eslint-disable-next-line @next/next/no-img-element -- original scene or authenticated diagnostic evidence */}
        <img src={image.url} alt={image.label} className="h-full w-full object-contain" />
      </div>
    </div>
  </dialog>;
}
export function EvidenceImage({ gameId, id, kind, onOpen, apiPrefix = "/api/admin/games" }: { gameId: string; id: string; kind: "attempt" | "artifact"; onOpen: (url: string) => void; apiPrefix?: string }) {
  const session = useAdminSession();
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  return <div className="mt-3">
    <button className={button} disabled={busy} onClick={async () => {
      setBusy(true); setError(null);
      try { const result = await session.read<{ imageUrl: string }>(`${apiPrefix}/${gameId}/visual/evidence/${kind}/${id}`); onOpen(result.imageUrl); }
      catch (failure) { setError(failure instanceof Error ? failure.message : "Evidence unavailable"); }
      finally { setBusy(false); }
    }}>{busy ? "Loading evidence…" : kind === "artifact" ? "View candidate image" : "View attempt image"}</button>
    {error && <p role="alert" className="text-red-300">{error}</p>}
  </div>;
}
export function VisualOperations({ gameId, hideIndependentMedia = false, embedded = false }: { gameId: string; hideIndependentMedia?: boolean; embedded?: boolean }) {
  const session=useAdminSession(),resource=`/api/admin/games/${gameId}/visual`,key=`operation:${resource}/control`;
  const [operation]=useAdminValue<Operation|undefined>(key,undefined);
  const [openImage, setOpenImage] = useState<{ url: string; label: string } | null>(null);
  const { data, error: readError, denied, refresh: refetch } = useAdminRead<VisualExport>(
    `/api/admin/games/${gameId}/visual`,
    (state) =>
      state && (
        state.gameStatus === "in_progress"
        || state.assets?.status === "preparing"
        || state.scenes.some((scene) => scene.status === "preparing" || scene.status === "queued" || scene.status === "rendering")
        || state.accounting.attempts.some((attempt) => attempt.status === "pending")
        || state.media.jobs.some(isActiveMediaJob)
      )
        ? 3000
        : false,
  );
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [checking,setChecking]=useState(false);
  const busy=checking || operation?.phase==="submitting" || operation?.phase==="unknown";
  const [failuresOnly, setFailuresOnly] = useState(false);
  const { hasPermission, roles } = usePermissions();
  const canOperate = hasPermission("start_game");
  const canProduce = canOperate && roles.some(role => role === "producer" || role === "sysop");
  const preparedRepair = data?.scenes.some((scene) => scene.boundarySequence === data.pause?.boundarySequence && scene.status === "preparing" && scene.renderRevision > 0);
  const refresh = useCallback(async () => { await refetch(); }, [refetch]);
  const control = async (body: Record<string, unknown>, message: string) => {
    setError(null); setNotice(null);
    try { await session.execute(key,`${resource}/control`,body,false); await refresh(); setNotice(message); }
    catch (failure) { setError(failure instanceof Error ? failure.message : "Operation failed"); }
  };
  async function checkSavedControl() {
    if(operation?.phase!=="unknown" || checking) return;
    setChecking(true);setError(null);
    try {
      const saved=await session.read<VisualExport>(resource);
      if(session.get(key)!==operation) return;
      const body=operation.body;
      const accepted=body.action==="policy" ? saved.policy===body.policy
        : body.action==="fallback" ? (body.model === undefined || saved.visualFallbackImageModel === body.model) && (body.trigger === undefined || saved.visualFallbackTrigger === body.trigger)
        : body.action==="resume" ? ["in_progress","completed"].includes(saved.gameStatus) && !saved.pause
        : body.action==="repair_assets" ? saved.assets?.status==="preparing"
        : saved.scenes.some(scene=>scene.id===body.sceneId && scene.status==="preparing" && scene.renderRevision===Number(body.expectedRevision)+1);
      session.set<Operation>(key,{...operation,phase:accepted ? "accepted" : "rejected",error:accepted ? undefined : "No saved change is recorded. Review the current recovery state before trying again."});
      await refresh();
    } catch(failure) {setError(failure instanceof Error ? failure.message : "Saved recovery state unavailable");}
    finally {setChecking(false);}
  }
  if (denied) return <p role="alert">Visual production access is no longer available. <button className={button} onClick={() => void refresh()}>Check access again</button></p>;
  return <div id="game-production-recovery" className="space-y-6">
    {openImage && <SceneImageDialog image={openImage} onClose={() => setOpenImage(null)} />}
    {!embedded && <Link href="/admin/games" className="text-sm text-white/50">← Games</Link>}
    <div className="flex flex-wrap items-center justify-between gap-3">{embedded ? <h2 className="text-base font-semibold">Visual production</h2> : <h1 className="text-2xl font-semibold">Visual production</h1>}<button className={button} onClick={() => void refresh()}>Refresh</button></div>
    {(readError || error) && <p role="alert" className="rounded border border-red-400/30 p-3 text-red-300">{readError ?? error}</p>}
    {notice && <p role="status" className="text-green-200">{notice}</p>}
    {operation?.error && <p role="alert">{operation.error}</p>}
    {operation?.phase==="unknown" && <button className={button} disabled={checking} onClick={()=>void checkSavedControl()}>Check saved recovery request</button>}
    {!data ? !readError && !error && <p role="status">Loading visual records…</p> : <>
      <section aria-label="Visual policy" className="space-y-3 rounded-xl border border-white/15 p-5">
        <p>Game: {data.gameStatus} · Assets: {data.assets?.status ?? "Not prepared"}</p>
        {data.visualImageModel && <p className="text-sm text-white/60">Image model: {VISUAL_IMAGE_MODEL_OPTIONS.find(option => option.id === data.visualImageModel)?.label ?? data.visualImageModel}</p>}
        <VisualFailurePolicyControl value={data.policy} disabled={!canOperate || busy} onChange={policy => void control({action:"policy",policy},"Policy saved. It applies at visual preparation boundaries.")} />
        <VisualFallbackConfigControl
          primaryModel={data.visualImageModel}
          fallbackModel={data.visualFallbackImageModel}
          fallbackTrigger={data.visualFallbackTrigger}
          disabled={!canOperate || busy || !["waiting", "in_progress", "suspended"].includes(data.gameStatus)}
          onChange={(next) => void control({ action: "fallback", ...next }, "Fallback settings saved. They apply to future visual renders.")}
        />
        {data.pause && <div className="space-y-3 border-t border-white/15 pt-3"><p className="text-amber-200">Paused at boundary {data.pause.boundarySequence}: {data.pause.reason}</p>
          {canOperate && <div className="flex flex-wrap gap-3">{data.assets?.status !== "ready" && <button className={button} disabled={busy} onClick={() => void control({ action: "repair_assets" }, "Asset repair prepared. Resume when ready to run it.")}>Prepare game recovery</button>}<button className={button} disabled={busy} onClick={() => void control({ action: "resume" }, "Resume queued for the game worker at the committed boundary.")}>Resume game</button></div>}
          <p className="text-sm text-white/60">Prepare game recovery below, then resume. Independent media repairs do not repair agent execution. Repairs may incur provider charges. Reconcile uncertain attempts first. To continue with portraits, select Best effort and resume.</p>
        </div>}
        {data.assets?.failure && <p className="text-amber-200">{data.assets.failure}</p>}
      </section>
      {data.pause && <section aria-label="Current visual problem" className="space-y-3 rounded-xl border border-amber-300/30 p-5">
        <h2 className="text-lg font-semibold">Current visual problem</h2>
        {data.rebuildPreview && (data.rebuildPreview.missingIds.length > 0 || data.rebuildPreview.extraIds.length > 0) ? <>
          <p className="text-amber-200">Finals participant mismatch: expected {data.rebuildPreview.expectedParticipants.length} people; scene contains {data.rebuildPreview.sceneParticipants.length}.</p>
          <p>Expected: {data.rebuildPreview.expectedParticipants.map((member) => member.name).join(", ")}</p>
          <p>In the image plan: {data.rebuildPreview.sceneParticipants.map((member) => member.name).join(", ")}</p>
          {data.rebuildPreview.extraIds.length > 0 && <p>Extra: {data.rebuildPreview.sceneParticipants.filter((member) => data.rebuildPreview!.extraIds.includes(member.id)).map((member) => member.name).join(", ")}</p>}
          <p className="text-sm text-white/60">The image was verified against the wrong cast. Rechecking or regenerating that plan will not correct it. Rebuild uses the eligible jury from committed game state, then Resume runs the new render. Provider charges apply when it runs.</p>
          {canOperate && <button className={button} disabled={busy} onClick={() => void control({ action: "repair_scene", mode: "rebuild", sceneId: data.rebuildPreview!.sceneId,
            expectedRevision: data.rebuildPreview!.expectedRevision, previewHash: data.rebuildPreview!.previewHash }, "Corrected Finals plan prepared. Resume game to render it and continue.")}>Rebuild scene from current game state</button>}
          <a className="block text-sm underline" href={`#scene-${data.rebuildPreview.sceneId}`}>View affected Finals scene</a>
        </> : <p>{preparedRepair ? "Scene repair is prepared. Resume game to render it and continue." : data.pause.reason}</p>}
        {data.rebuildError && <p className="text-sm text-amber-200">{data.rebuildError}</p>}
        {(data.contextFailures ?? []).filter((row) => row.event.boundarySequence === data.pause!.boundarySequence).map((row) => <details key={row.id}><summary>Agent context: {row.evidence?.context?.reason ?? row.event.message}</summary><Evidence value={row.evidence?.context} /></details>)}
      </section>}
      <section aria-label="Provider performance" className="overflow-x-auto rounded-xl border border-white/15 p-5">
        <p className="mb-4">Known spend: {money(data.accounting.knownCostMicrousd)} · {data.accounting.unpricedAttempts} unpriced · {data.accounting.uncertainAttempts} uncertain</p>
        <table className="w-full text-left text-sm"><thead><tr>{["Provider", "Attempts", "Provider failures", "Uncertain", "P50", "P95", "Known cost"].map((label) => <th key={label} className="pb-3 pr-4">{label}</th>)}</tr></thead><tbody>{data.metrics.map((metric) => <tr key={metric.provider}><td>{metric.provider}</td><td>{metric.attempts}</td><td>{metric.failed}</td><td>{metric.uncertain}</td><td>{seconds(metric.p50Ms)}</td><td>{seconds(metric.p95Ms)}</td><td>{money(metric.knownCostMicrousd)}</td></tr>)}</tbody></table>
        <button className={`${button} mt-4`} onClick={() => { const url = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: "application/json" })); const link = document.createElement("a"); link.href = url; link.download = `${gameId}-visual-production.json`; link.click(); setTimeout(() => URL.revokeObjectURL(url), 1000); }}>Export production records</button>
      </section>
      <h2 className="text-lg font-semibold">Scenes and verification</h2>
      <div className="grid gap-4 md:grid-cols-2">{data.scenes.map((scene) => <article id={`scene-${scene.id}`} key={scene.id} className="overflow-hidden rounded-xl border border-white/15">
        {scene.status === "ready" && scene.imageArtifactId && <button type="button" className="group relative block w-full cursor-zoom-in focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-white" aria-haspopup="dialog" aria-label={`View ${scene.roomId} scene ${scene.boundarySequence} full-screen`}
          onClick={() => setOpenImage({ url: resolveApiUrl(`/api/games/${data.gameId}/visual/artifacts/${scene.imageArtifactId}`), label: `${scene.roomId} · boundary ${scene.boundarySequence} · revision ${scene.renderRevision}` })}>
          {/* eslint-disable-next-line @next/next/no-img-element -- immutable accepted artifact */}
          <img src={resolveApiUrl(`/api/games/${data.gameId}/visual/artifacts/${scene.imageArtifactId}`)} alt={`${scene.roomId}, scene ${scene.boundarySequence}`} className="aspect-video w-full object-contain" />
          <span className="absolute bottom-3 right-3 rounded border border-white/25 bg-black/80 px-3 py-1 text-xs text-white">View full-screen ↗</span>
        </button>}
        <div className="space-y-2 p-4"><p>{scene.roomId} · boundary {scene.boundarySequence} · revision {scene.renderRevision}</p><p>{scene.status === "ready" ? "Image verified" : scene.status} · {scene.anchors?.length ?? 0} verified anchors</p>{scene.failure && <p className="text-sm text-amber-200">{scene.failure}</p>}
          {scene.candidateArtifactId && (scene.status !== "ready" || scene.candidateArtifactId !== scene.imageArtifactId) && <EvidenceImage key={scene.candidateArtifactId} gameId={gameId} id={scene.candidateArtifactId} kind="artifact" onOpen={(url) => setOpenImage({ url, label: `${scene.roomId} · boundary ${scene.boundarySequence} · candidate image` })} />}
          {data.pause && canOperate && scene.status !== "preparing" && <button className={button} disabled={busy} onClick={() => void control({ action: "repair_scene", sceneId: scene.id, expectedRevision: scene.renderRevision, mode: "regenerate" }, "Game recovery prepared. Resume is still required.")}>Prepare game recovery</button>}
          {!hideIndependentMedia && <SceneRepairPanel gameId={gameId} sceneId={scene.id} originalFailed={scene.status === "failed"} media={data.media} canOperate={canProduce} defaultImageModel={data.visualImageModel} refresh={refresh} refreshError={readError} attempts={data.accounting.attempts} onOpen={(url, label) => setOpenImage({ url, label })} />}
        </div>
      </article>)}</div>
      <h2 className="text-lg font-semibold">Operational timeline</h2>
      <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={failuresOnly} onChange={(event) => setFailuresOnly(event.target.checked)} />Failures and degraded presentation only</label>
      <div className="space-y-2">{data.events.filter((row) => !failuresOnly || ["failed", "uncertain", "portraits", "unanchored", "paused"].includes(row.event.outcome)).map((row) => <details key={row.id} className="rounded border border-white/15 p-3"><summary className="cursor-pointer text-sm">{row.event.occurredAt} · {row.event.kind} · {row.event.outcome} — {row.event.message}</summary><Evidence value={{ event: row.event, evidence: row.evidence }} /></details>)}</div>
      <h2 id="provider-attempts" className="text-lg font-semibold">Provider attempts</h2>
      {data.accounting.attempts.map((attempt) => <article key={attempt.id} className="rounded-xl border border-white/15 p-4">
        <p>{attempt.provider} · {attempt.model} · {money(attempt.costMicrousd)} · {seconds(attempt.receipt?.elapsedMs ?? null)} · HTTP {attempt.receipt?.status ?? "unknown"}</p>
        {attempt.status === "pending" && <p className="mt-2 text-sm text-white/60">Request in progress; waiting for the provider receipt.</p>}
        <p className="mt-1 break-all text-xs text-white/50">{attempt.operationKey} · generation {attempt.generation}</p>
        {attempt.receipt?.failure && <p className="mt-2 text-amber-200">{attempt.receipt.failure.kind}: {attempt.receipt.failure.message}</p>}
        <details className="mt-3"><summary className="cursor-pointer text-sm">Request, receipt and verification evidence</summary><Evidence value={attempt} /></details>
        {attempt.imageHash && <EvidenceImage gameId={gameId} id={attempt.id} kind="attempt" onOpen={(url) => setOpenImage({ url, label: `${attempt.provider} · ${attempt.model} · attempt image` })} />}
        {attempt.status === "needs_reconciliation" && canOperate && (!hideIndependentMedia || !attempt.sceneId) && <ReconcileAttempt gameId={gameId} attemptId={attempt.id} apiPrefix="/api/admin/games" refresh={refresh} readAttempt={async()=> (await session.read<VisualExport>(resource)).accounting.attempts.find(row=>row.id===attempt.id)} />}
      </article>)}
    </>}
  </div>;
}
