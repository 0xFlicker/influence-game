import { useCallback, useEffect, useRef, useState } from "react";
import type { ExplorerNav } from "../types.js";
import {
  asArray,
  asNumber,
  asRecord,
  asString,
  resolveSafeImageUrl,
  statusPillClass,
} from "../../shared/data-helpers.js";
import {
  HOUSE_STATIC_ASSETS,
  resolveHouseAssetUrl,
  resolvePlayerVisual,
} from "../../shared/visual-helpers.js";
import { ContestantAvatar, HouseHeroBanner } from "../../shared/visual-components.js";

const ACTIVE_JOB_STATUSES = new Set(["queued", "rendering", "verifying"]);
const JOB_POLL_INTERVAL_MS = 4000;

const PIPELINE_STAGES = [
  { id: "queued", label: "Queued" },
  { id: "rendering", label: "Rendering" },
  { id: "verifying", label: "Verifying" },
  { id: "ready", label: "Ready" },
] as const;

function formatSnapshotLabel(raw: unknown): string | undefined {
  if (typeof raw === "string" && raw.length > 0) return raw.slice(0, 16);
  const rec = asRecord(raw);
  if (!rec) return undefined;
  const seq = asNumber(rec.throughEventSequence);
  const hash = asString(rec.sourceHash) ?? asString(rec.catalogHash) ?? asString(rec.hash);
  if (seq !== undefined && hash) return `seq ${seq} · ${hash.slice(0, 10)}`;
  if (seq !== undefined) return `seq ${seq}`;
  if (hash) return hash.slice(0, 14);
  return undefined;
}

function formatShortHash(key: string): string {
  const cleaned = key.startsWith("sha256:") ? key.slice(7) : key;
  return cleaned.length > 10 ? `${cleaned.slice(0, 8)}…` : cleaned;
}

function humanizeJobStep(step: string | undefined, status: string | undefined): string {
  const raw = step ?? status ?? "working";
  const lower = raw.toLowerCase();
  if (lower === "queued") return "Queued for rendering";
  if (lower === "room-panorama") return "Rendering room panorama";
  if (lower === "harmonizing") return "Harmonizing scene panels";
  if (lower === "verifying harmonization") return "Verifying harmonized scene";
  if (lower === "verifying:identities" || lower === "verifying") return "Verifying cast identities";
  if (lower.startsWith("verifying:section:")) {
    return `Verifying section ${raw.slice("verifying:section:".length)}`;
  }
  if (lower.startsWith("section:")) {
    return `Rendering section ${raw.slice("section:".length)}`;
  }
  if (lower.startsWith("wolf form:")) {
    return `Generating ${raw}`;
  }
  if (lower.startsWith("ready")) return raw.charAt(0).toUpperCase() + raw.slice(1);
  return raw.replaceAll(":", " · ").replaceAll("_", " ");
}

function resolvePipelineProgress(
  status: string | undefined,
  step: string | undefined,
): { stageIndex: number; percent: number; isFailed: boolean } {
  const s = (status ?? "").toLowerCase();
  const st = (step ?? "").toLowerCase();
  if (s === "failed" || s === "needs_reconciliation") {
    return { stageIndex: 2, percent: 100, isFailed: true };
  }
  if (s === "ready" || s === "completed" || s === "succeeded") {
    return { stageIndex: 3, percent: 100, isFailed: false };
  }
  if (s === "verifying" || st.startsWith("verifying")) {
    const pct = st.includes("harmoniz") ? 88 : 76;
    return { stageIndex: 2, percent: pct, isFailed: false };
  }
  if (s === "rendering" || st.startsWith("section:") || st === "room-panorama" || st === "harmonizing") {
    const pct = st === "harmonizing" ? 62 : st.startsWith("section:") ? 48 : 38;
    return { stageIndex: 1, percent: pct, isFailed: false };
  }
  return { stageIndex: 0, percent: 16, isFailed: false };
}

function humanizeToken(raw: string): string {
  return raw
    .replaceAll("_", " ")
    .replaceAll("-", " ")
    .replace(/\b\w/g, ch => ch.toUpperCase());
}

/**
 * Fallback decoder for canonical `pm1:...` moment IDs when `_meta.houseVisuals.moments`
 * is absent (for example in static snapshots or legacy payloads).
 */
function decodeMomentIdFallback(id: string): { subtypeLabel?: string } {
  if (!id.startsWith("pm1:")) return {};
  try {
    const decoded = JSON.parse(decodeURIComponent(id.slice(4))) as unknown;
    if (!Array.isArray(decoded) || decoded.length < 3) return {};
    const part = decoded[2];
    if (!Array.isArray(part) || part.length === 0) return {};
    if (part[0] === "influence-presentation" && typeof part[1] === "string") {
      const pres = part[1];
      if (pres === "ballot_tally" && typeof part[2] === "string") {
        return { subtypeLabel: `${humanizeToken(part[2])} Tally` };
      }
      return { subtypeLabel: humanizeToken(pres) };
    }
    if (typeof part[0] === "string") {
      return { subtypeLabel: humanizeToken(part[0]) };
    }
  } catch {
    // Ignore malformed IDs.
  }
  return {};
}

function formatDurationMs(ms: number): string {
  const totalSec = Math.max(0, Math.round(ms / 1000));
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return `${mins}:${String(secs).padStart(2, "0")}`;
}

function momentKindPillClass(kind: string): string {
  switch (kind) {
    case "thinking":
      return "pill pill-info";
    case "ballot":
    case "tally":
      return "pill pill-warning";
    case "outcome":
    case "result":
      return "pill pill-success";
    case "scene":
    case "opening":
    case "bridge":
      return "pill";
    default:
      return "pill";
  }
}

export function ProducerScenesView({
  data,
  nav,
}: {
  data: Record<string, unknown>;
  nav: ExplorerNav;
}) {
  const scenes = asArray(data.scenes ?? data.items)
    .map(asRecord)
    .filter((item): item is Record<string, unknown> => item !== null);
  const singleScene = asRecord(data.scene);
  const receipt = asRecord(data.receipt);
  const versions = asArray(data.versions ?? singleScene?.versions)
    .map(asRecord)
    .filter((item): item is Record<string, unknown> => item !== null);
  const publications = asArray(data.publications)
    .map(asRecord)
    .filter((item): item is Record<string, unknown> => item !== null);
  // Derive ONLY the latest revision per audience so superseded versions are never labeled Published (F-011).
  const currentPubByAudience = new Map<string, { versionId: string; revision: number }>();
  for (const pub of publications) {
    const vid = asString(pub.versionId);
    if (!vid) continue;
    const pubAud = asString(pub.audience) ?? "public";
    const rev = asNumber(pub.revision) ?? 0;
    const existing = currentPubByAudience.get(pubAud);
    if (!existing || rev > existing.revision) {
      currentPubByAudience.set(pubAud, { versionId: vid, revision: rev });
    }
  }
  const currentPublicationLabel = (versionId: string | undefined): string | undefined => {
    if (!versionId) return undefined;
    const isPublic = currentPubByAudience.get("public")?.versionId === versionId;
    const isPrivate = currentPubByAudience.get("private")?.versionId === versionId;
    if (isPublic) return "Published";
    if (isPrivate) return "Published (private)";
    return undefined;
  };
  const jobs = asArray(data.jobs)
    .map(asRecord)
    .filter((item): item is Record<string, unknown> => item !== null);

  const gameId = asString(data.gameId) ?? asString(nav.toolArgs?.gameIdOrSlug);
  const audience =
    asString(nav.toolArgs?.audience)
    ?? (nav.visuals?.gameKind === "werewolf" ? "mystery" : "public");
  const singleSceneKey =
    asString(singleScene?.key)
    ?? asString(singleScene?.sceneKey)
    ?? asString(nav.toolArgs?.sceneKey);

  const activeJobFromScene = asRecord(singleScene?.activeJob);
  const activeJobFromList = jobs.find(job => {
    const st = asString(job.status);
    return Boolean(st && ACTIVE_JOB_STATUSES.has(st));
  });
  const activeJob = activeJobFromScene ?? activeJobFromList ?? null;
  const latestJob = activeJob ?? jobs[0] ?? null;

  const isQueuedReceipt = Boolean(
    receipt
    && !singleScene
    && receipt.accepted === true
    && asString(receipt.jobId)
    && !asString(receipt.publicationId),
  );
  const isNonQueuedReceipt = Boolean(receipt && !singleScene && !isQueuedReceipt);
  const isJobActive = Boolean(activeJob) || isQueuedReceipt;
  const canPoll = Boolean(
    isJobActive
    && nav.features.canCallTools
    && nav.refreshCurrentTool
    && gameId
    && singleSceneKey,
  );

  const [isRefreshing, setIsRefreshing] = useState(false);
  const [pollError, setPollError] = useState<string | null>(null);
  const [pollStopped, setPollStopped] = useState(false);
  const [transientFailures, setTransientFailures] = useState(0);
  const pollingRef = useRef(false);

  const pollScene = useCallback(
    async (manual = false) => {
      if (!nav.refreshCurrentTool || !gameId || !singleSceneKey || pollingRef.current) return;
      if (manual) {
        setPollError(null);
        setPollStopped(false);
        setTransientFailures(0);
      }
      pollingRef.current = true;
      setIsRefreshing(true);
      try {
        const preservedArgs: Record<string, unknown> = {
          gameIdOrSlug: gameId,
          audience,
          sceneKey: singleSceneKey,
        };
        if (singleScene && nav.toolArgs) {
          const preservedVersionId = asString(nav.toolArgs.versionId);
          const preservedGroupIndex = asNumber(nav.toolArgs.groupIndex);
          const preservedOffset = asNumber(nav.toolArgs.offset);
          const preservedLimit = asNumber(nav.toolArgs.limit);
          if (preservedVersionId) {
            preservedArgs.versionId = preservedVersionId;
            if (preservedGroupIndex !== undefined) preservedArgs.groupIndex = preservedGroupIndex;
          }
          if (preservedOffset !== undefined) preservedArgs.offset = preservedOffset;
          if (preservedLimit !== undefined) preservedArgs.limit = preservedLimit;
        }
        const outcome = await nav.refreshCurrentTool("read_production_scene", preservedArgs);
        if (outcome.status === "ok") {
          setPollError(null);
          setPollStopped(false);
          setTransientFailures(0);
        } else if (outcome.status === "rejected") {
          setPollStopped(true);
          setPollError(outcome.message ?? "Scene refresh was rejected.");
        } else if (outcome.status === "transient_error") {
          setPollError(outcome.message ?? "Unable to refresh scene status.");
          setTransientFailures(prev => {
            const next = prev + 1;
            if (next >= 3) setPollStopped(true);
            return next;
          });
        }
      } finally {
        pollingRef.current = false;
        setIsRefreshing(false);
      }
    },
    [nav, gameId, audience, singleSceneKey, singleScene],
  );

  useEffect(() => {
    if (!canPoll || pollStopped) return;
    const delayMs = JOB_POLL_INTERVAL_MS * Math.pow(2, Math.min(transientFailures, 2));
    const timer = setTimeout(() => {
      void pollScene(false);
    }, delayMs);
    return () => clearTimeout(timer);
  }, [canPoll, pollStopped, transientFailures, pollScene]);

  const backdrop = resolveHouseAssetUrl(
    nav.visuals?.backdropUrl ?? HOUSE_STATIC_ASSETS.houseHallBackdrop,
    nav.webOrigin,
  );

  const selectedVersion = asRecord(data.selectedVersion);
  const selectedVersionId = asString(selectedVersion?.id);
  const explicitVersionRequested = Boolean(asString(nav.toolArgs?.versionId));
  const contentPreviewUrl = nav.contentImages?.[0];
  const candidateImageUrl = singleSceneKey
    ? resolveSafeImageUrl(nav.visuals?.candidateImages?.[singleSceneKey], nav.webOrigin)
    : undefined;
  const selectedVersionImageUrl = selectedVersionId
    ? nav.visuals?.versionImages?.[selectedVersionId]
    : undefined;
  const scenePrimaryImageUrl = singleSceneKey
    ? nav.visuals?.sceneImages?.[singleSceneKey]
    : undefined;
  const primaryPubVersionId =
    currentPubByAudience.get("public")?.versionId
    ?? currentPubByAudience.get("private")?.versionId;
  const versionById = new Map<string, Record<string, unknown>>();
  for (const v of versions) {
    const vid = asString(v.id);
    if (vid) versionById.set(vid, v);
  }
  // Derive hero image and its matching version metadata together so badges never misidentify artwork (F-015).
  let verifiedHeroUrl: string | undefined;
  let heroVersionId: string | undefined;
  let heroVersionNum: number | undefined;
  if (contentPreviewUrl) {
    verifiedHeroUrl = resolveSafeImageUrl(contentPreviewUrl, nav.webOrigin);
    heroVersionId = selectedVersionId;
    heroVersionNum = asNumber(selectedVersion?.version);
  } else if (explicitVersionRequested && selectedVersionImageUrl) {
    verifiedHeroUrl = resolveSafeImageUrl(selectedVersionImageUrl, nav.webOrigin);
    heroVersionId = selectedVersionId;
    heroVersionNum = asNumber(selectedVersion?.version);
  } else if (scenePrimaryImageUrl) {
    verifiedHeroUrl = resolveSafeImageUrl(scenePrimaryImageUrl, nav.webOrigin);
    const primaryRec =
      (primaryPubVersionId && nav.visuals?.versionImages?.[primaryPubVersionId] === scenePrimaryImageUrl
        ? versionById.get(primaryPubVersionId)
        : undefined)
      ?? (selectedVersionId && nav.visuals?.versionImages?.[selectedVersionId] === scenePrimaryImageUrl
        ? selectedVersion ?? undefined
        : undefined)
      ?? versions.find(v => {
        const vid = asString(v.id);
        return Boolean(vid && nav.visuals?.versionImages?.[vid] === scenePrimaryImageUrl);
      });
    heroVersionId = asString(primaryRec?.id);
    heroVersionNum = asNumber(primaryRec?.version);
  } else if (selectedVersionImageUrl) {
    verifiedHeroUrl = resolveSafeImageUrl(selectedVersionImageUrl, nav.webOrigin);
    heroVersionId = selectedVersionId;
    heroVersionNum = asNumber(selectedVersion?.version);
  }
  // Only show candidate preview as hero when no verified preview is available and the server provided a candidate image.
  const showingCandidateHero = Boolean(!verifiedHeroUrl && candidateImageUrl);
  const singleSceneImage = verifiedHeroUrl ?? candidateImageUrl;

  const singleSceneParticipants = asArray(singleScene?.participants)
    .map(asRecord)
    .filter((p): p is Record<string, unknown> => p !== null);

  const singleSceneStatus = (() => {
    if (activeJob) return asString(activeJob.status) ?? "rendering";
    if (singleScene?.available === true) return "published";
    if (versions.length > 0) return "unpublished";
    return asString(singleScene?.status) ?? "missing";
  })();

  const progressInfo = latestJob
    ? resolvePipelineProgress(asString(latestJob.status), asString(latestJob.step))
    : isQueuedReceipt
      ? resolvePipelineProgress("queued", "queued")
      : null;

  return (
    <div className="stack">
      <HouseHeroBanner compact backdropUrl={backdrop} gameKind={nav.visuals?.gameKind ?? "influence"}>
        <div className="row-between">
          <div className="row">
            <h2 className="section-title">Production Scenes</h2>
            {asNumber(data.total) !== undefined ? <span className="pill">{asNumber(data.total)}</span> : null}
          </div>
          {singleScene && nav.features.canCallTools && nav.refreshCurrentTool && gameId && singleSceneKey ? (
            <button
              type="button"
              className="btn btn-sm"
              disabled={isRefreshing}
              onClick={() => void pollScene(true)}
            >
              {isRefreshing ? "Checking…" : "Refresh"}
            </button>
          ) : null}
        </div>
      </HouseHeroBanner>

      {isQueuedReceipt && receipt ? (
        <div className="card stack job-progress-card">
          <div className="row-between">
            <div className="row">
              <strong>Scene Generation Queued</strong>
              {asNumber(receipt.version) !== undefined ? <span className="pill">v{asNumber(receipt.version)}</span> : null}
            </div>
            <span className={statusPillClass("queued")}>queued</span>
          </div>
          <p className="muted" style={{ margin: 0 }}>{asString(receipt.message) ?? "Artwork generation job accepted."}</p>
          {progressInfo ? (
            <div className="stack" style={{ gap: "8px" }}>
              <div className="job-progress-bar" role="progressbar" aria-valuenow={progressInfo.percent} aria-valuemin={0} aria-valuemax={100}>
                <div className="job-progress-fill is-active" style={{ width: `${progressInfo.percent}%` }} />
              </div>
              <div className="job-stepper">
                {PIPELINE_STAGES.map((stage, idx) => (
                  <span
                    key={stage.id}
                    className={`job-step ${idx < progressInfo.stageIndex ? "is-done" : idx === progressInfo.stageIndex ? "is-current" : ""}`}
                  >
                    {stage.label}
                  </span>
                ))}
              </div>
            </div>
          ) : null}
          {pollError ? (
            <div className="banner banner-error row-between">
              <span>{pollError}</span>
              <button type="button" className="btn btn-sm" disabled={isRefreshing} onClick={() => void pollScene(true)}>
                Retry
              </button>
            </div>
          ) : null}
          {canPoll ? (
            <div className="row-between">
              <span className="subtle">
                {pollStopped
                  ? "Automatic checks paused."
                  : isRefreshing
                    ? "Checking scene status…"
                    : "Checking automatically for rendered result…"}
              </span>
              <button type="button" className="btn btn-sm" disabled={isRefreshing} onClick={() => void pollScene(true)}>
                {isRefreshing ? "Checking…" : pollStopped ? "Retry" : "Check now"}
              </button>
            </div>
          ) : null}
        </div>
      ) : null}

      {isNonQueuedReceipt && receipt ? (
        <div className="card stack">
          <div className="row-between">
            <div className="row">
              <strong>
                {receipt.accepted === true
                  ? (asString(receipt.publicationId) ? "Scene Image Published" : "Scene Request Accepted")
                  : "Scene Request Not Queued"}
              </strong>
              {asString(receipt.code) ? (
                <span className={statusPillClass(receipt.accepted === true ? "ready" : "waiting")}>
                  {asString(receipt.code)}
                </span>
              ) : null}
            </div>
            <span className={statusPillClass(receipt.accepted === true ? "ready" : "failed")}>
              {receipt.accepted === true ? "accepted" : "rejected"}
            </span>
          </div>
          <p className="muted" style={{ margin: 0 }}>
            {asString(receipt.message) ?? "No additional details returned."}
          </p>
          {singleSceneKey && gameId && nav.features.canCallTools && nav.openProductionScene ? (
            <div>
              <button
                type="button"
                className="btn btn-sm"
                onClick={() =>
                  void nav.openProductionScene!({
                    gameIdOrSlug: gameId,
                    audience,
                    sceneKey: singleSceneKey,
                  })
                }
              >
                Inspect Scene
              </button>
            </div>
          ) : null}
        </div>
      ) : null}

      {singleScene ? (
        <div className="card stack">
          <div className="row-between">
            <div className="row">
              <strong>
                {asString(singleScene.roomName) ?? asString(singleScene.sceneKey) ?? asString(singleScene.key) ?? asString(singleScene.id) ?? "Scene"}
              </strong>
              {asNumber(singleScene.round) !== undefined ? <span className="pill">R{asNumber(singleScene.round)}</span> : null}
              {asNumber(singleScene.latestVersion) !== undefined ? <span className="pill">v{asNumber(singleScene.latestVersion)}</span> : null}
            </div>
            <span className={statusPillClass(singleSceneStatus)}>
              {singleSceneStatus}
            </span>
          </div>

          {singleSceneParticipants.length > 0 ? (
            <div className="scene-participants">
              {singleSceneParticipants.map((p, idx) => {
                const name = asString(p.name) ?? `Player ${idx + 1}`;
                const pid = asString(p.id);
                const visual = resolvePlayerVisual(nav.visuals, { id: pid, name }, nav.webOrigin);
                return (
                  <span key={pid ?? `${name}-${idx}`} className="scene-participant-chip">
                    <ContestantAvatar
                      name={visual.name}
                      avatarUrl={visual.avatarUrl}
                      personaKey={visual.personaKey}
                      webOrigin={nav.webOrigin}
                      size="xs"
                      decorative
                    />
                    <span>{name}</span>
                  </span>
                );
              })}
            </div>
          ) : null}

          {pollError ? (
            <div className="banner banner-error row-between">
              <span>{pollError}</span>
              <button type="button" className="btn btn-sm" disabled={isRefreshing} onClick={() => void pollScene(true)}>
                Retry
              </button>
            </div>
          ) : null}

          {singleSceneImage ? (
            <div className="scene-hero-preview">
              <img
                src={singleSceneImage}
                alt={asString(singleScene.roomName) ?? "Scene preview"}
                className="scene-hero-img"
              />
              {showingCandidateHero && activeJob ? (
                <span className="pill pill-info scene-hero-badge">
                  Candidate · {humanizeJobStep(asString(activeJob.step), asString(activeJob.status))}
                </span>
              ) : heroVersionNum !== undefined ? (
                <span className="pill scene-hero-badge">
                  {(() => {
                    const pubLabel = currentPublicationLabel(heroVersionId);
                    return pubLabel
                      ? `${pubLabel} v${heroVersionNum}`
                      : `v${heroVersionNum} preview`;
                  })()}
                </span>
              ) : null}
            </div>
          ) : null}

          {activeJob && progressInfo ? (
            <div className="card-subtle stack job-progress-card">
              <div className="row-between">
                <span className="job-step-label">
                  {humanizeJobStep(asString(activeJob.step), asString(activeJob.status))}
                </span>
                <span className="subtle">
                  {canPoll
                    ? pollStopped
                      ? "Auto-update paused"
                      : isRefreshing
                        ? "Updating…"
                        : "Auto-updating"
                    : `${progressInfo.percent}%`}
                </span>
              </div>
              <div className="job-progress-bar" role="progressbar" aria-valuenow={progressInfo.percent} aria-valuemin={0} aria-valuemax={100}>
                <div
                  className={`job-progress-fill ${progressInfo.isFailed ? "is-failed" : "is-active"}`}
                  style={{ width: `${progressInfo.percent}%` }}
                />
              </div>
              <div className="job-stepper">
                {PIPELINE_STAGES.map((stage, idx) => (
                  <span
                    key={stage.id}
                    className={`job-step ${idx < progressInfo.stageIndex ? "is-done" : idx === progressInfo.stageIndex ? "is-current" : ""}`}
                  >
                    {stage.label}
                  </span>
                ))}
              </div>
            </div>
          ) : null}

          {versions.length > 0 ? (
            <div className="grid-2">
              {versions.map((v, idx) => {
                const versionId = asString(v.id);
                const versionNum = asNumber(v.version);
                const url = resolveSafeImageUrl(
                  v.imageUrl
                  ?? v.url
                  ?? (versionId ? nav.visuals?.versionImages?.[versionId] : undefined)
                  ?? (versionId && versionId === selectedVersionId ? contentPreviewUrl : undefined),
                  nav.webOrigin,
                );
                const pubLabel = v.published === true
                  ? "Published"
                  : currentPublicationLabel(versionId);
                const canInspectVersion = Boolean(
                  nav.features.canCallTools && nav.openProductionScene && gameId && singleSceneKey && versionId,
                );
                return (
                  <div key={versionId ?? idx} className="card-subtle stack">
                    <div className="row-between">
                      <span className="subtle">
                        {versionNum !== undefined ? `v${versionNum}` : (versionId ?? `v${idx + 1}`)}
                        {asNumber(v.groupCount) !== undefined && asNumber(v.groupCount)! > 0
                          ? ` · ${asNumber(v.groupCount)} shots`
                          : ""}
                      </span>
                      <div className="row" style={{ gap: "4px" }}>
                        {pubLabel ? (
                          <span className={pubLabel.includes("private") ? "pill pill-info" : "pill pill-success"}>
                            {pubLabel}
                          </span>
                        ) : null}
                        {canInspectVersion ? (
                          <button
                            type="button"
                            className="btn btn-sm"
                            onClick={() =>
                              void nav.openProductionScene!({
                                gameIdOrSlug: gameId!,
                                audience,
                                sceneKey: singleSceneKey!,
                                versionId: versionId!,
                              })
                            }
                          >
                            Inspect
                          </button>
                        ) : null}
                      </div>
                    </div>
                    {url ? (
                      <img src={url} alt={`Scene version ${versionNum ?? idx + 1}`} className="scene-thumb" />
                    ) : (
                      <div className="scene-thumb-empty subtle">No preview loaded</div>
                    )}
                  </div>
                );
              })}
            </div>
          ) : null}

          {jobs.length > 0 && !activeJob ? (
            <div className="row" style={{ flexWrap: "wrap" }}>
              <span className="subtle">Recent jobs:</span>
              {jobs.slice(0, 4).map((job, idx) => (
                <span key={asString(job.id) ?? idx} className={statusPillClass(job.status)}>
                  {humanizeJobStep(asString(job.step), asString(job.status))}
                </span>
              ))}
            </div>
          ) : null}

          {singleSceneKey ? (
            <div className="row-between">
              <span className="scene-key-chip" title={singleSceneKey}>
                Scene {formatShortHash(singleSceneKey)}
              </span>
            </div>
          ) : null}
        </div>
      ) : null}

      {scenes.length > 0 ? (
        <div className="grid-2">
          {scenes.map((scene, idx) => {
            const label =
              asString(scene.roomName)
              ?? asString(scene.sceneKey)
              ?? asString(scene.key)
              ?? asString(scene.id)
              ?? `Scene ${idx + 1}`;
            const key = asString(scene.key) ?? asString(scene.sceneKey);
            const round = asNumber(scene.round);
            const latestVersion = asNumber(scene.latestVersion);
            const sceneJob = asRecord(scene.activeJob);
            const statusText = (() => {
              if (sceneJob) return asString(sceneJob.status) ?? "rendering";
              if (asString(scene.status)) return asString(scene.status)!;
              if (scene.available === true) return "published";
              if (latestVersion !== undefined) return "unpublished";
              return scene.available === false ? "missing" : "scene";
            })();
            const img = resolveSafeImageUrl(
              scene.publishedImageUrl
              ?? scene.imageUrl
              ?? (key ? nav.visuals?.sceneImages?.[key] : undefined),
              nav.webOrigin,
            );
            const previewVersion =
              key && !scene.publishedImageUrl && !scene.imageUrl
                ? nav.visuals?.sceneImageVersions?.[key]
                : undefined;
            const displayedImageVersion = previewVersion ?? latestVersion;
            const hasNewerDraft =
              previewVersion !== undefined
              && latestVersion !== undefined
              && latestVersion > previewVersion;
            const participants = asArray(scene.participants)
              .map(asRecord)
              .filter((p): p is Record<string, unknown> => p !== null);
            const canOpenScene = Boolean(
              nav.features.canCallTools && nav.openProductionScene && gameId && key,
            );

            return (
              <article
                key={key ?? `${label}-${idx}`}
                className={`episode-card${canOpenScene ? " is-clickable" : ""}`}
                onClick={
                  canOpenScene
                    ? () =>
                        void nav.openProductionScene!({
                          gameIdOrSlug: gameId!,
                          audience,
                          sceneKey: key!,
                        })
                    : undefined
                }
                role={canOpenScene ? "button" : undefined}
                tabIndex={canOpenScene ? 0 : undefined}
                onKeyDown={
                  canOpenScene
                    ? e => {
                        if (e.key === "Enter" || e.key === " ") {
                          e.preventDefault();
                          void nav.openProductionScene!({
                            gameIdOrSlug: gameId!,
                            audience,
                            sceneKey: key!,
                          });
                        }
                      }
                    : undefined
                }
              >
                {img ? (
                  <div className="episode-card-media">
                    <img src={img} alt={label} className="episode-card-bg" />
                    <div className="episode-card-vignette" aria-hidden="true" />
                    <div className="episode-card-top">
                      <div className="row">
                        {round !== undefined ? <span className="pill">R{round}</span> : null}
                        {displayedImageVersion !== undefined ? (
                          <span className="pill">v{displayedImageVersion}</span>
                        ) : null}
                        {hasNewerDraft ? (
                          <span className="pill pill-warning">v{latestVersion} draft</span>
                        ) : null}
                      </div>
                      <span className={statusPillClass(statusText)}>{statusText}</span>
                    </div>
                  </div>
                ) : null}
                <div className="episode-card-body">
                  <div className="row-between">
                    <div className="row">
                      <strong>{label}</strong>
                      {!img && round !== undefined ? <span className="pill">R{round}</span> : null}
                      {!img && latestVersion !== undefined ? <span className="pill">v{latestVersion}</span> : null}
                    </div>
                    {!img ? <span className={statusPillClass(statusText)}>{statusText}</span> : null}
                  </div>
                  {sceneJob ? (
                    <div className="subtle">
                      {humanizeJobStep(asString(sceneJob.step), asString(sceneJob.status))}
                    </div>
                  ) : null}
                  {participants.length > 0 ? (
                    <div className="scene-participants">
                      {participants.slice(0, 5).map((p, pIdx) => {
                        const pName = asString(p.name) ?? `Player ${pIdx + 1}`;
                        const pId = asString(p.id);
                        const visual = resolvePlayerVisual(nav.visuals, { id: pId, name: pName }, nav.webOrigin);
                        return (
                          <span key={pId ?? `${pName}-${pIdx}`} className="scene-participant-chip">
                            <ContestantAvatar
                              name={visual.name}
                              avatarUrl={visual.avatarUrl}
                              personaKey={visual.personaKey}
                              webOrigin={nav.webOrigin}
                              size="xs"
                              decorative
                            />
                            <span>{pName}</span>
                          </span>
                        );
                      })}
                      {participants.length > 5 ? (
                        <span className="subtle">+{participants.length - 5}</span>
                      ) : null}
                    </div>
                  ) : null}
                  {key && key !== label ? (
                    <span className="scene-key-chip" title={key}>
                      {formatShortHash(key)}
                    </span>
                  ) : null}
                </div>
              </article>
            );
          })}
        </div>
      ) : null}
    </div>
  );
}

export function ProducerMomentsView({
  data,
  nav,
}: {
  data: Record<string, unknown>;
  nav?: ExplorerNav;
}) {
  const moments = asArray(data.moments)
    .map(asRecord)
    .filter((item): item is Record<string, unknown> => item !== null);
  const snapshot = formatSnapshotLabel(data.sourceSnapshot ?? data.snapshot);
  const studioPath = asString(data.studioPath);
  const totalCount = asNumber(data.total);
  const audio = asRecord(data.audio);
  const counts = asRecord(data.counts);
  const labelsMap = new Map<string, string>();
  for (const rawLabel of asArray(data.labels)) {
    const rec = asRecord(rawLabel);
    const key = asString(rec?.key);
    const name = asString(rec?.name);
    if (key && name) labelsMap.set(key, name);
  }
  const backdrop = nav
    ? resolveHouseAssetUrl(nav.visuals?.backdropUrl ?? HOUSE_STATIC_ASSETS.houseHallBackdrop, nav.webOrigin)
    : undefined;
  const openStudioUrl = (relPath: string) => {
    if (!nav) return;
    const full = relPath.startsWith("http")
      ? relPath
      : `${nav.webOrigin.replace(/\/+$/, "")}${relPath.startsWith("/") ? "" : "/"}${relPath}`;
    void nav.openExternal(full);
  };

  return (
    <div className="stack">
      <HouseHeroBanner compact backdropUrl={backdrop} gameKind={nav?.visuals?.gameKind ?? "influence"}>
        <div className="row-between">
          <div className="row">
            <h2 className="section-title">Production Moments</h2>
            <span className="pill">{totalCount ?? moments.length}</span>
            {audio && asNumber(audio.eligible) !== undefined ? (
              <span className={statusPillClass(asNumber(audio.missing) === 0 ? "ready" : "waiting")}>
                Audio {asNumber(audio.covered) ?? 0}/{asNumber(audio.eligible)}
                {asNumber(audio.durationMs) !== undefined ? ` · ${formatDurationMs(asNumber(audio.durationMs)!)}` : ""}
              </span>
            ) : null}
          </div>
          <div className="row">
            {snapshot ? <span className="subtle">Snapshot: {snapshot}</span> : null}
            {studioPath && nav?.features.canOpenLinks ? (
              <button
                type="button"
                className="btn btn-sm"
                onClick={() => openStudioUrl(studioPath)}
              >
                Studio ↗
              </button>
            ) : null}
          </div>
        </div>
        {counts ? (
          <div className="row" style={{ flexWrap: "wrap", marginTop: "6px" }}>
            {Object.entries(counts)
              .filter(([, value]) => typeof value === "number" && value > 0)
              .map(([kind, value]) => (
                <span key={kind} className={momentKindPillClass(kind)}>
                  {humanizeToken(kind)} {String(value)}
                </span>
              ))}
          </div>
        ) : null}
      </HouseHeroBanner>

      <div className="moment-list">
        {moments.slice(0, 50).map((m, idx) => {
          const id = asString(m.momentId) ?? asString(m.id) ?? String(idx);
          const kind = asString(m.kind) ?? "moment";
          const actorId = asString(m.actorId);
          const actor = asString(m.actorName) ?? asString(m.speakerName);
          const actorVisual = actor && nav
            ? resolvePlayerVisual(nav.visuals, { id: actorId, name: actor }, nav.webOrigin)
            : undefined;
          const momentMeta = nav?.visuals?.moments?.[id];
          const fallback = !momentMeta?.subtypeLabel ? decodeMomentIdFallback(id) : {};
          const subtypeLabel = momentMeta?.subtypeLabel ?? fallback.subtypeLabel ?? humanizeToken(kind);
          const chapterLabel = momentMeta?.chapterLabel ?? momentMeta?.roundLabel;
          const text = asString(m.text) ?? asString(m.summary);
          const canonicalSummary = momentMeta?.summary;
          const eventSeq = asNumber(m.eventSequence);
          const tags = asRecord(m.tags);
          const tagEntries = tags ? Object.entries(tags) : [];
          const momentStudioPath = asString(m.studioPath);

          return (
            <article key={id} className="moment-row">
              <div className="moment-row-header">
                <div className="row" style={{ gap: "8px", minWidth: 0 }}>
                  {actorVisual ? (
                    <ContestantAvatar
                      name={actorVisual.name}
                      avatarUrl={actorVisual.avatarUrl}
                      personaKey={actorVisual.personaKey}
                      webOrigin={nav?.webOrigin}
                      size="sm"
                      decorative
                    />
                  ) : (
                    <span className="moment-house-badge" aria-hidden="true">H</span>
                  )}
                  <div className="moment-actor-block">
                    <div className="row" style={{ gap: "6px", flexWrap: "wrap" }}>
                      <strong>{actor ?? subtypeLabel}</strong>
                      {actor ? <span className="subtle">{subtypeLabel}</span> : null}
                    </div>
                    {chapterLabel ? (
                      <div className="moment-chapter-line">{chapterLabel}</div>
                    ) : null}
                  </div>
                </div>
                <div className="row" style={{ gap: "6px", flexShrink: 0 }}>
                  <span className={momentKindPillClass(kind)}>{kind}</span>
                  {eventSeq !== undefined ? <span className="subtle">#{eventSeq}</span> : null}
                </div>
              </div>

              {text ? (
                <p className="moment-body">{text}</p>
              ) : canonicalSummary ? (
                <p className="moment-summary">{canonicalSummary}</p>
              ) : (
                <p className="moment-summary subtle">{subtypeLabel}</p>
              )}

              {tagEntries.length > 0 || (momentStudioPath && nav?.features.canOpenLinks) ? (
                <div className="moment-footer">
                  <div className="row" style={{ gap: "4px", flexWrap: "wrap" }}>
                    {tagEntries.map(([k, v]) => {
                      const pretty = labelsMap.get(k);
                      return (
                        <span key={k} className="pill pill-info">
                          {pretty ?? (v === "true" ? humanizeToken(k.replace(/^label\./, "")) : `${k}=${String(v)}`)}
                        </span>
                      );
                    })}
                  </div>
                  {momentStudioPath && nav?.features.canOpenLinks ? (
                    <button
                      type="button"
                      className="btn-link subtle"
                      title={id}
                      onClick={() => openStudioUrl(momentStudioPath)}
                    >
                      Studio ↗
                    </button>
                  ) : null}
                </div>
              ) : null}
            </article>
          );
        })}
      </div>
    </div>
  );
}

export function ProducerRenderView({
  data,
  nav,
}: {
  data: Record<string, unknown>;
  nav: ExplorerNav;
}) {
  const renderRec = asRecord(data.render) ?? asRecord(data.job) ?? data;
  const jobId = asString(renderRec.jobId) ?? asString(renderRec.id) ?? "Render job";
  const status = asString(renderRec.state) ?? asString(renderRec.status) ?? "unknown";
  const progress = asNumber(renderRec.progress);
  const workload = asString(renderRec.workload);
  const failure = asString(renderRec.failure);
  const downloadUrl = asString(renderRec.downloadUrl) ?? asString(data.url);
  const backdrop = resolveHouseAssetUrl(
    nav.visuals?.backdropUrl ?? HOUSE_STATIC_ASSETS.houseHallBackdrop,
    nav.webOrigin,
  );

  return (
    <div className="stack">
      <HouseHeroBanner compact backdropUrl={backdrop} gameKind={nav.visuals?.gameKind ?? "influence"}>
        <div className="row-between">
          <div className="row">
            <h2 className="section-title">Production Render</h2>
            {workload ? <span className="pill">{workload}</span> : null}
            {progress !== undefined ? <span className="pill pill-info">{progress}%</span> : null}
          </div>
          <span className={statusPillClass(status)}>{status}</span>
        </div>
        <span className="subtle">Job ID: {jobId}</span>
      </HouseHeroBanner>

      <div className="card stack">
        {failure ? <div className="banner banner-error">{failure}</div> : null}
        {downloadUrl ? (
          <div>
            <button
              type="button"
              className="btn btn-primary"
              onClick={() => void nav.openExternal(downloadUrl)}
            >
              Download Render ↗
            </button>
          </div>
        ) : !failure ? (
          <p className="muted">Render job status will update as encoding progresses.</p>
        ) : null}
      </div>
    </div>
  );
}
