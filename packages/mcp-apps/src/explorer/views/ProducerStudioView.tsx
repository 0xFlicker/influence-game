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
  const versions = asArray(data.versions ?? singleScene?.versions)
    .map(asRecord)
    .filter((item): item is Record<string, unknown> => item !== null);
  const publications = asArray(data.publications)
    .map(asRecord)
    .filter((item): item is Record<string, unknown> => item !== null);
  const publishedVersionIds = new Set(
    publications.map(p => asString(p.versionId)).filter((id): id is string => Boolean(id)),
  );
  const jobs = asArray(data.jobs)
    .map(asRecord)
    .filter((item): item is Record<string, unknown> => item !== null);
  const backdrop = resolveHouseAssetUrl(
    nav.visuals?.backdropUrl ?? HOUSE_STATIC_ASSETS.houseHallBackdrop,
    nav.webOrigin,
  );

  return (
    <div className="stack">
      <HouseHeroBanner compact backdropUrl={backdrop} gameKind={nav.visuals?.gameKind ?? "influence"}>
        <div className="row-between">
          <div className="row">
            <h2 className="section-title">Production Scenes</h2>
            {asNumber(data.total) !== undefined ? <span className="pill">{asNumber(data.total)}</span> : null}
          </div>
        </div>
      </HouseHeroBanner>

      {singleScene ? (
        <div className="card stack">
          <div className="row-between">
            <div className="row">
              <strong>
                {asString(singleScene.roomName) ?? asString(singleScene.sceneKey) ?? asString(singleScene.key) ?? asString(singleScene.id) ?? "Scene"}
              </strong>
              {asNumber(singleScene.round) !== undefined ? <span className="pill">R{asNumber(singleScene.round)}</span> : null}
            </div>
            <span className={statusPillClass(asString(singleScene.status) ?? (singleScene.available ? "ready" : "waiting"))}>
              {asString(singleScene.status) ?? (singleScene.available ? "available" : "missing")}
            </span>
          </div>
          {asString(singleScene.key) ? <span className="subtle">Key: {asString(singleScene.key)}</span> : null}

          {versions.length > 0 ? (
            <div className="grid-2">
              {versions.map((v, idx) => {
                const versionId = asString(v.id);
                const versionNum = asNumber(v.version);
                const url = resolveSafeImageUrl(v.imageUrl ?? v.url, nav.webOrigin);
                const isPublished = v.published === true || (versionId ? publishedVersionIds.has(versionId) : false);
                return (
                  <div key={versionId ?? idx} className="card-subtle stack">
                    <div className="row-between">
                      <span className="subtle">
                        {versionNum !== undefined ? `v${versionNum}` : (versionId ?? `v${idx + 1}`)}
                        {asNumber(v.groupCount) !== undefined ? ` · ${asNumber(v.groupCount)} shots` : ""}
                      </span>
                      {isPublished ? <span className="pill pill-success">Published</span> : null}
                    </div>
                    {url ? <img src={url} alt={`Scene version ${idx + 1}`} className="scene-thumb" /> : null}
                  </div>
                );
              })}
            </div>
          ) : null}

          {jobs.length > 0 ? (
            <div className="row">
              <span className="subtle">Jobs:</span>
              {jobs.map((job, idx) => (
                <span key={asString(job.id) ?? idx} className={statusPillClass(job.status)}>
                  {asString(job.step) ?? asString(job.status) ?? "job"}
                </span>
              ))}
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
            const activeJob = asRecord(scene.activeJob);
            const statusText =
              asString(scene.status)
              ?? (activeJob ? asString(activeJob.status) : undefined)
              ?? (scene.available === true ? "available" : scene.available === false ? "missing" : "scene");
            const img = resolveSafeImageUrl(scene.publishedImageUrl ?? scene.imageUrl, nav.webOrigin);
            return (
              <article key={key ?? `${label}-${idx}`} className="episode-card">
                {img ? (
                  <div className="episode-card-media">
                    <img src={img} alt={label} className="episode-card-bg" />
                    <div className="episode-card-vignette" aria-hidden="true" />
                    <div className="episode-card-top">
                      <div className="row">
                        {round !== undefined ? <span className="pill">R{round}</span> : null}
                        {latestVersion !== undefined ? <span className="pill">v{latestVersion}</span> : null}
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
                  {key && key !== label ? <span className="subtle">{key}</span> : null}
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
  const backdrop = nav
    ? resolveHouseAssetUrl(nav.visuals?.backdropUrl ?? HOUSE_STATIC_ASSETS.houseHallBackdrop, nav.webOrigin)
    : undefined;

  return (
    <div className="stack">
      <HouseHeroBanner compact backdropUrl={backdrop} gameKind={nav?.visuals?.gameKind ?? "influence"}>
        <div className="row-between">
          <div className="row">
            <h2 className="section-title">Production Moments</h2>
            <span className="pill">{moments.length}</span>
          </div>
          {snapshot ? <span className="subtle">Snapshot: {snapshot}</span> : null}
        </div>
      </HouseHeroBanner>
      <div className="card">
        <div className="data-table-wrap">
          <table className="data-table">
            <thead>
              <tr>
                <th>ID</th>
                <th>Speaker / Kind</th>
                <th>Summary</th>
                <th>Tags</th>
              </tr>
            </thead>
            <tbody>
              {moments.slice(0, 50).map((m, idx) => {
                const id = asString(m.momentId) ?? asString(m.id) ?? String(idx);
                const kind = asString(m.kind) ?? "moment";
                const actor = asString(m.actorName) ?? asString(m.speakerName);
                const actorVisual = actor && nav
                  ? resolvePlayerVisual(nav.visuals, { name: actor }, nav.webOrigin)
                  : undefined;
                const text = asString(m.text) ?? asString(m.summary) ?? "";
                const tags = asRecord(m.tags);
                return (
                  <tr key={id}>
                    <td className="subtle">{id}</td>
                    <td>
                      <div className="row" style={{ gap: "6px", flexWrap: "nowrap" }}>
                        {actorVisual ? (
                          <ContestantAvatar
                            name={actorVisual.name}
                            avatarUrl={actorVisual.avatarUrl}
                            personaKey={actorVisual.personaKey}
                            webOrigin={nav?.webOrigin}
                            size="xs"
                            decorative
                          />
                        ) : null}
                        <div>
                          <strong>{actor ?? kind}</strong>
                          {actor && kind ? <div className="subtle">{kind}</div> : null}
                        </div>
                      </div>
                    </td>
                    <td className="muted">{text}</td>
                    <td>
                      {tags
                        ? Object.entries(tags).map(([k, v]) => (
                            <span key={k} className="pill">{k}={String(v)}</span>
                          ))
                        : null}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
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
