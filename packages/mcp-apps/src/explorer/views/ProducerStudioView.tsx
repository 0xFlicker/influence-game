import type { ExplorerNav } from "../types.js";
import {
  asArray,
  asRecord,
  asString,
  resolveSafeImageUrl,
  statusPillClass,
} from "../../shared/data-helpers.js";

export function ProducerScenesView({
  data,
  nav,
}: {
  data: Record<string, unknown>;
  nav: ExplorerNav;
}) {
  const scenes = asArray(data.scenes)
    .map(asRecord)
    .filter((item): item is Record<string, unknown> => item !== null);
  const singleScene = asRecord(data.scene);
  const versions = asArray(data.versions ?? singleScene?.versions)
    .map(asRecord)
    .filter((item): item is Record<string, unknown> => item !== null);

  return (
    <div className="stack">
      <h2 className="section-title">Production Scenes</h2>
      {singleScene ? (
        <div className="card stack">
          <div className="row-between">
            <strong>{asString(singleScene.sceneKey) ?? asString(singleScene.id) ?? "Scene"}</strong>
            <span className={statusPillClass(singleScene.status)}>{asString(singleScene.status) ?? "ready"}</span>
          </div>
          <div className="grid-2">
            {versions.map((v, idx) => {
              const url = resolveSafeImageUrl(v.imageUrl ?? v.url, nav.webOrigin);
              return (
                <div key={asString(v.id) ?? idx} className="card-subtle stack">
                  <div className="row-between">
                    <span className="subtle">{asString(v.id) ?? `v${idx + 1}`}</span>
                    {v.published === true ? <span className="pill pill-success">Published</span> : null}
                  </div>
                  {url ? <img src={url} alt={`Scene version ${idx + 1}`} className="scene-thumb" /> : null}
                </div>
              );
            })}
          </div>
        </div>
      ) : null}

      {scenes.length > 0 ? (
        <div className="grid-2">
          {scenes.map((scene, idx) => {
            const key = asString(scene.sceneKey) ?? asString(scene.id) ?? `Scene ${idx + 1}`;
            const img = resolveSafeImageUrl(scene.publishedImageUrl ?? scene.imageUrl, nav.webOrigin);
            return (
              <article key={key} className="card stack">
                <div className="row-between">
                  <strong>{key}</strong>
                  <span className={statusPillClass(scene.status)}>{asString(scene.status) ?? "scene"}</span>
                </div>
                {img ? <img src={img} alt={key} className="scene-thumb" /> : null}
              </article>
            );
          })}
        </div>
      ) : null}
    </div>
  );
}

export function ProducerMomentsView({ data }: { data: Record<string, unknown> }) {
  const moments = asArray(data.moments)
    .map(asRecord)
    .filter((item): item is Record<string, unknown> => item !== null);
  const snapshot = asString(data.sourceSnapshot);

  return (
    <div className="stack">
      <div className="row-between">
        <div className="row">
          <h2 className="section-title">Production Moments</h2>
          <span className="pill">{moments.length}</span>
        </div>
        {snapshot ? <span className="subtle">Snapshot: {snapshot.slice(0, 12)}</span> : null}
      </div>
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
                const id = asString(m.id) ?? String(idx);
                const kind = asString(m.kind) ?? asString(m.speakerName) ?? "moment";
                const text = asString(m.summary) ?? asString(m.text) ?? "";
                const tags = asRecord(m.tags);
                return (
                  <tr key={id}>
                    <td className="subtle">{id}</td>
                    <td><strong>{kind}</strong></td>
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
  const renderRec = asRecord(data.render) ?? data;
  const jobId = asString(renderRec.jobId) ?? asString(renderRec.id) ?? "Render job";
  const status = asString(renderRec.status) ?? "unknown";
  const downloadUrl = asString(renderRec.downloadUrl);

  return (
    <div className="card stack">
      <div className="row-between">
        <h2 className="section-title">Production Render</h2>
        <span className={statusPillClass(status)}>{status}</span>
      </div>
      <span className="subtle">Job ID: {jobId}</span>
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
      ) : null}
    </div>
  );
}
