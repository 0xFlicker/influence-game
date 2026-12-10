import { useState } from "react";
import type { ExplorerNav } from "../types.js";
import {
  asArray,
  asRecord,
  asString,
  resolveSafeImageUrl,
  statusPillClass,
} from "../../shared/data-helpers.js";
import { buildLearningReviewContext } from "../../shared/model-context.js";

export function AgentsRosterView({
  data,
  nav,
}: {
  data: Record<string, unknown>;
  nav: ExplorerNav;
}) {
  const agents = asArray(data.agents)
    .map(asRecord)
    .filter((item): item is Record<string, unknown> => item !== null);

  return (
    <div className="stack">
      <div className="row-between">
        <div className="row">
          <h2 className="section-title">Owned Agents</h2>
          <span className="pill">{agents.length}</span>
        </div>
      </div>

      {agents.length === 0 ? (
        <div className="card empty-state">
          <p className="muted">No owned agents found for your account.</p>
        </div>
      ) : (
        <div className="grid-2">
          {agents.map((agent, idx) => {
            const id = asString(agent.id) ?? asString(agent.agentId) ?? "";
            const name = asString(agent.displayName) ?? asString(agent.name) ?? "Agent";
            const img = resolveSafeImageUrl(agent.avatarUrl, nav.webOrigin);
            const archetype = asString(agent.archetypeLabel) ?? asString(agent.archetype) ?? asString(agent.personality);
            const model = asString(agent.modelId) ?? asString(agent.model) ?? asString(agent.modelPreference);
            const stats = asRecord(agent.stats);
            const queueRec = asRecord(agent.queueState);
            const enrolled =
              agent.enrolled === true
              || asString(agent.queueStatus) === "queued"
              || (asString(queueRec?.dailyFree) !== undefined && asString(queueRec?.dailyFree) !== "not-queued");

            return (
              <article key={id || idx} className="card stack">
                <div className="row">
                  {img ? <img src={img} alt={name} className="avatar" /> : null}
                  <div style={{ minWidth: 0 }}>
                    <strong>{name}</strong>
                    {archetype ? <div className="subtle">{archetype}</div> : null}
                  </div>
                </div>
                <div className="row">
                  {model ? <span className="pill">{model}</span> : null}
                  {stats ? (
                    <span className="pill">
                      {typeof stats.wins === "number" ? stats.wins : 0}W / {typeof stats.gamesPlayed === "number" ? stats.gamesPlayed : 0}G
                    </span>
                  ) : null}
                  {enrolled ? <span className="pill pill-info">Queued</span> : null}
                </div>
                {asString(agent.publicBiography) ? (
                  <p className="prose-block subtle">{asString(agent.publicBiography)}</p>
                ) : null}
                {nav.features.canCallTools && id ? (
                  <button
                    type="button"
                    className="btn"
                    onClick={() => void nav.openAgentDetail(id)}
                  >
                    Inspect Agent
                  </button>
                ) : null}
              </article>
            );
          })}
        </div>
      )}
    </div>
  );
}

export function AgentDetailView({
  data,
  nav,
}: {
  data: Record<string, unknown>;
  nav: ExplorerNav;
}) {
  const agent = asRecord(data.agent) ?? data;
  const ownerContent = asRecord(data.ownerContent);
  const published = asRecord(ownerContent?.published);
  const name = asString(agent.displayName) ?? asString(agent.name) ?? "Agent";
  const avatarUrl = resolveSafeImageUrl(agent.avatarUrl ?? published?.avatarUrl, nav.webOrigin);
  const fullBodyUrl = resolveSafeImageUrl(agent.fullBodyReferenceUrl ?? published?.fullBodyReferenceUrl, nav.webOrigin);
  const personality =
    asString(agent.publicBiography)
    ?? asString(published?.publicBiography)
    ?? asString(agent.personalityPrompt)
    ?? asString(agent.personality)
    ?? asString(agent.backstory);
  const strategy = asString(agent.strategyStyle) ?? asString(published?.strategyStyle);
  const werewolfStrategy = asString(agent.werewolfStrategyStyle) ?? asString(published?.werewolfStrategyStyle);
  const archetype = asString(agent.archetypeLabel) ?? asString(agent.archetype);
  const model = asString(agent.modelId) ?? asString(agent.model) ?? asString(agent.modelPreference);

  return (
    <div className="stack">
      <div className="card stack">
        <div className="row-between">
          <div className="row">
            {avatarUrl ? <img src={avatarUrl} alt={name} className="avatar avatar-lg" /> : null}
            <div>
              <h2 className="section-title">{name}</h2>
              <div className="row" style={{ marginTop: "4px" }}>
                {archetype ? <span className="pill">{archetype}</span> : null}
                {model ? <span className="pill pill-info">{model}</span> : null}
              </div>
            </div>
          </div>
          {nav.features.canCallTools ? (
            <button type="button" className="btn" onClick={() => void nav.openAgents()}>
              All Agents
            </button>
          ) : null}
        </div>

        {personality ? (
          <div className="stack" style={{ gap: "4px" }}>
            <h3 className="subsection-title">Identity</h3>
            <p className="prose-block muted">{personality}</p>
          </div>
        ) : null}

        {strategy ? (
          <div className="stack" style={{ gap: "4px" }}>
            <h3 className="subsection-title">Influence Strategy</h3>
            <p className="prose-block">{strategy}</p>
          </div>
        ) : null}

        {werewolfStrategy ? (
          <div className="stack" style={{ gap: "4px" }}>
            <h3 className="subsection-title">Werewolf Strategy</h3>
            <p className="prose-block">{werewolfStrategy}</p>
          </div>
        ) : null}

        {fullBodyUrl ? (
          <img src={fullBodyUrl} alt={`${name} reference`} className="scene-thumb" />
        ) : null}
      </div>
    </div>
  );
}

export function AgentArtworkView({
  data,
  nav,
}: {
  data: Record<string, unknown>;
  nav: ExplorerNav;
}) {
  const resultRec = asRecord(data.result);
  const status = asString(data.status) ?? asString(data.artworkStatus) ?? "unknown";
  const stage = asString(data.stage);
  const requestId = asString(resultRec?.requestId) ?? asString(data.requestId) ?? asString(data.id) ?? "";
  const errorMessage = asString(data.error);
  const cropWarning = asString(resultRec?.cropWarning) ?? asString(data.cropWarning);
  const fullBody = resolveSafeImageUrl(resultRec?.fullBodyReferenceUrl ?? data.fullBodyReferenceUrl, nav.webOrigin);
  const avatar = resolveSafeImageUrl(resultRec?.avatarUrl ?? data.avatarUrl, nav.webOrigin);
  const candidates = asArray(resultRec?.candidates ?? data.candidates)
    .map(asRecord)
    .filter((item): item is Record<string, unknown> => item !== null);

  return (
    <div className="card stack">
      <div className="row-between">
        <div className="row">
          <h2 className="section-title">Agent Artwork Operation</h2>
          {stage ? <span className="pill">{stage}</span> : null}
        </div>
        <span className={statusPillClass(status)}>{status}</span>
      </div>
      {requestId ? <span className="subtle">Request: {requestId}</span> : null}
      {errorMessage ? <div className="banner banner-error">{errorMessage}</div> : null}
      {cropWarning ? <div className="banner banner-info">{cropWarning}</div> : null}
      {avatar || fullBody || candidates.length > 0 ? (
        <div className="grid-2">
          {avatar ? <img src={avatar} alt="Avatar portrait" className="scene-thumb" /> : null}
          {fullBody ? <img src={fullBody} alt="Full-body reference" className="scene-thumb" /> : null}
          {candidates.map((cand, idx) => {
            const url = resolveSafeImageUrl(cand.imageUrl ?? cand.url ?? cand.previewUrl, nav.webOrigin);
            return url ? (
              <img key={idx} src={url} alt={`Candidate ${idx + 1}`} className="scene-thumb" />
            ) : null;
          })}
        </div>
      ) : !errorMessage ? (
        <p className="muted">Artwork assets will appear here once generation finishes.</p>
      ) : null}
    </div>
  );
}

function generatedText(value: unknown): string | undefined {
  if (typeof value === "string" && value.length > 0) return value;
  return asString(asRecord(value)?.text);
}

export function LearningReviewView({
  data,
  nav,
}: {
  data: Record<string, unknown>;
  nav?: ExplorerNav;
}) {
  const [attachedId, setAttachedId] = useState<string | null>(null);
  const review = asRecord(data.review) ?? data;
  const reviewId = asString(review.id) ?? asString(data.reviewId);
  const agentId = asString(review.agentId) ?? asString(review.agentProfileId) ?? asString(data.agentId);
  const resultRec = asRecord(review.result);
  const proposalRec = asRecord(resultRec?.proposal);
  const noChangeRec = asRecord(resultRec?.noChange);
  const status = asString(review.analysisStatus) ?? asString(review.status) ?? "open";
  const stage = asString(review.stage);
  const resolution = asString(review.resolution);
  const summary =
    asString(review.summary)
    ?? asString(review.diagnosis)
    ?? generatedText(resultRec?.summary)
    ?? generatedText(noChangeRec?.rationale)
    ?? asString(data.summary);

  const proposalField = asString(proposalRec?.field);
  const proposalBefore = asString(proposalRec?.before);
  const proposalAfter = generatedText(proposalRec?.after);
  const beforeRec = asRecord(review.before ?? data.before);
  const afterRec = asRecord(review.after ?? review.proposedChanges ?? data.proposedChanges);
  const recommendations = asArray(resultRec?.recommendations)
    .map(asRecord)
    .filter((item): item is Record<string, unknown> => item !== null);

  return (
    <div className="stack">
      <div className="card stack">
        <div className="row-between">
          <div className="row">
            <h2 className="section-title">Owner Learning Review</h2>
            {stage ? <span className="pill">{stage.replace(/_/g, " ")}</span> : null}
            {resolution ? <span className="pill pill-info">{resolution.replace(/_/g, " ")}</span> : null}
          </div>
          <div className="row">
            {nav?.features.canUpdateModelContext ? (
              <button
                type="button"
                className="btn"
                onClick={() => {
                  const key = reviewId ?? status;
                  const built = buildLearningReviewContext({
                    reviewId,
                    agentId,
                    status,
                    stage,
                    proposalField,
                    recommendationTitles: recommendations.map(
                      (rec, idx) => generatedText(rec.title) ?? asString(rec.id) ?? `Recommendation ${idx + 1}`,
                    ),
                    summary,
                  });
                  void nav.attachContext(built.label, built.text, built.structuredContent)
                    .then(ok => {
                      if (ok) setAttachedId(key);
                    });
                }}
              >
                {attachedId === (reviewId ?? status) ? "Attached ✓" : "Ask about this"}
              </button>
            ) : null}
            <span className={statusPillClass(status)}>{status}</span>
          </div>
        </div>
        <div className="banner banner-info">
          Read-only preview. Review prose is model-generated data; confirm explicitly in chat before applying any agent update.
        </div>
        {summary ? <p className="prose-block">{summary}</p> : null}
      </div>

      {recommendations.length > 0 ? (
        <div className="card stack">
          <h3 className="subsection-title">Recommendations ({recommendations.length})</h3>
          <div className="stack">
            {recommendations.map((rec, idx) => {
              const title = generatedText(rec.title) ?? asString(rec.id) ?? `Recommendation ${idx + 1}`;
              const rationale = generatedText(rec.rationale) ?? generatedText(rec.summary) ?? generatedText(rec.body);
              return (
                <div key={idx} className="card-subtle stack" style={{ gap: "4px" }}>
                  <strong>{title}</strong>
                  {rationale ? <p className="prose-block muted">{rationale}</p> : null}
                </div>
              );
            })}
          </div>
        </div>
      ) : null}

      {proposalField && (proposalBefore !== undefined || proposalAfter !== undefined) ? (
        <div className="card stack">
          <h3 className="subsection-title">Persisted Before / Proposed Diff ({proposalField})</h3>
          <div className="diff-grid">
            <div className="stack" style={{ gap: "4px" }}>
              <span className="subtle">Before</span>
              <pre className="diff-box">{proposalBefore ?? ""}</pre>
            </div>
            <div className="stack" style={{ gap: "4px" }}>
              <span className="subtle">Proposed After</span>
              <pre className="diff-box">{proposalAfter ?? ""}</pre>
            </div>
          </div>
        </div>
      ) : (beforeRec || afterRec) ? (
        <div className="card stack">
          <h3 className="subsection-title">Persisted Before / Proposed Diff</h3>
          <div className="diff-grid">
            <div className="stack" style={{ gap: "4px" }}>
              <span className="subtle">Before</span>
              <pre className="diff-box">{JSON.stringify(beforeRec ?? {}, null, 2)}</pre>
            </div>
            <div className="stack" style={{ gap: "4px" }}>
              <span className="subtle">Proposed After</span>
              <pre className="diff-box">{JSON.stringify(afterRec ?? {}, null, 2)}</pre>
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );
}
