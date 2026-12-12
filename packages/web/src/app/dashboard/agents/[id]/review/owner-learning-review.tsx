"use client";

import { useEffect, useState, type ReactNode } from "react";
import Link from "next/link";
import { WerewolfLearningFacts, werewolfLearningFacts } from "./werewolf-learning-facts";
import { AgentAvatar } from "@/components/agent-avatar";
import type {
  OwnerLearningEditableField,
  OwnerLearningFieldProposal,
  OwnerLearningReview,
  SavedAgent,
} from "@/lib/api";
import { recordOwnerLearningManualEditorOpened } from "@/lib/api";
import {
  OWNER_LEARNING_STAGES,
  activityRows,
  canonicalFacts,
  computeWordDiff,
  editableFieldLabel,
  executionPhaseLabel,
  recommendationSupportLabel,
  scorecardRatingMeta,
  stageIndex,
} from "./owner-learning-model";

export interface OwnerLearningApplySelection {
  selectedFields?: OwnerLearningEditableField[];
  overrides?: Partial<Record<OwnerLearningEditableField, string>>;
}

interface OwnerLearningReviewViewProps {
  review: OwnerLearningReview;
  statusCheck?: ReactNode;
  agent: SavedAgent | null;
  activeGameId: string;
  pendingAction: "retry" | "apply" | "resolve" | null;
  notice: string | null;
  mcpConnectionState: "connected" | "not_connected";
  onSelectGame: (gameId: string) => void;
  onRetry: () => void;
  onApply: (selection?: OwnerLearningApplySelection) => void;
  onResolve: (resolution: "declined" | "failed") => void;
}

export function OwnerLearningReviewView({
  review,
  statusCheck,
  agent,
  activeGameId,
  pendingAction,
  notice,
  mcpConnectionState,
  onSelectGame,
  onRetry,
  onApply,
  onResolve,
}: OwnerLearningReviewViewProps) {
  const activeEvidence = review.evidence.games.find((game) => game.gameId === activeGameId)
    ?? review.evidence.games[0]
    ?? null;
  const activeFacts = canonicalFacts(activeEvidence?.canonicalFacts);
  const wolfFacts = werewolfLearningFacts(activeEvidence?.canonicalFacts);
  const rows = activityRows(activeFacts);
  const running = review.resolution == null
    && (
      review.analysisStatus === "queued"
      || review.analysisStatus === "retry_queued"
      || review.analysisStatus === "running"
    );
  const ready = review.analysisStatus === "ready" && review.result != null;
  const noChange = review.analysisStatus === "no_change" && review.result != null;
  const failed = review.analysisStatus === "failed" && review.resolution == null;
  const isHealthCheck = review.analysisTrack === "strategy_health_check";
  const isWerewolf = review.gameKind === "werewolf";
  const proposalDock = proposalDockPresentation(review);

  const proposedFields: OwnerLearningFieldProposal[] = review.result?.proposal
    ? (review.result.proposal.fieldChanges?.length
      ? review.result.proposal.fieldChanges
      : [{
          field: review.result.proposal.field,
          before: review.result.proposal.before,
          after: review.result.proposal.after,
        }])
    : [];

  const hasStrategyProposal = proposedFields.some(
    (entry) => entry.field === "strategyStyle" || entry.field === "werewolfStrategyStyle",
  );
  const appliedFieldChanges = review.application?.appliedFieldChanges ?? null;
  const appliedFieldEntries = appliedFieldChanges
    ? (Object.entries(appliedFieldChanges) as Array<[OwnerLearningEditableField, { before: string; after: string }]>)
        .filter(([, change]) => Boolean(change))
    : [];
  const hasPersistedApplication = review.application != null
    && (review.resolution === "applied" || review.resolution === "manual_update");
  const appliedFieldSet = hasPersistedApplication
    ? new Set<OwnerLearningEditableField>(
        appliedFieldEntries.length > 0
          ? appliedFieldEntries.map(([field]) => field)
          : review.result?.proposal
            ? [review.result.proposal.field]
            : [],
      )
    : null;
  const [selectedFields, setSelectedFields] = useState<OwnerLearningEditableField[]>(() =>
    proposedFields.map((entry) => entry.field)
  );
  const [editingInline, setEditingInline] = useState(false);
  const [draftOverrides, setDraftOverrides] = useState<Partial<Record<OwnerLearningEditableField, string>>>({});

  const proposalFieldSignature = proposedFields.map((entry) => entry.field).join(",");
  useEffect(() => {
    setSelectedFields(proposedFields.map((entry) => entry.field));
    setDraftOverrides({});
    setEditingInline(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [review.id, review.proposalFingerprint, proposalFieldSignature]);

  function toggleProposedField(field: OwnerLearningEditableField) {
    setSelectedFields((current) =>
      current.includes(field)
        ? current.filter((entry) => entry !== field)
        : [...current, field]
    );
  }

  function handleApplyClick() {
    if (proposedFields.length === 0) {
      onApply();
      return;
    }
    const isMultiField = proposedFields.length > 1;
    const overridesToSend: Partial<Record<OwnerLearningEditableField, string>> = {};
    for (const field of selectedFields) {
      const custom = draftOverrides[field];
      const proposed = proposedFields.find((entry) => entry.field === field);
      if (custom !== undefined && proposed && custom.trim() !== proposed.after) {
        overridesToSend[field] = custom;
      }
    }
    const hasOverrides = Object.keys(overridesToSend).length > 0;
    const hasNonStrategyProposal = proposedFields.some(
      (entry) => entry.field !== "strategyStyle" && entry.field !== "werewolfStrategyStyle",
    );
    if (!isMultiField && !hasOverrides && !hasNonStrategyProposal) {
      onApply();
      return;
    }
    onApply({
      selectedFields,
      ...(hasOverrides ? { overrides: overridesToSend } : {}),
    });
  }

  const tierLabel = review.modelTier === "flagship"
    ? "Flagship"
    : review.modelTier === "high_craft"
      ? "High-Craft"
      : "Balanced";

  return (
    <div className="olm-enter" data-testid="owner-learning-review" data-review-status={review.analysisStatus}>
      <nav className="olm-crumbs" aria-label="Breadcrumb">
        <Link href="/dashboard">Dashboard</Link><span>/</span>
        <Link href="/dashboard/agents">Agents</Link><span>/</span>
        <Link href={`/dashboard/agents/${encodeURIComponent(review.agentProfileId)}`}>{agent?.name ?? "Agent"}</Link><span>/</span>
        <span>Review</span>
      </nav>

      <header className="olm-review-head">
        <div className="olm-agent-identity">
          <div className="olm-avatar-frame olm-avatar-compact">
            <AgentAvatar
              avatarUrl={agent?.avatarUrl}
              personaKey={agent?.personaKey}
              persona={agent?.personaKey ?? "strategic"}
              name={agent?.name ?? "Agent"}
              size="12"
            />
          </div>
          <div>
            <p className="olm-kicker">
              Coaching review · {isWerewolf ? "Werewolf" : shortRevision(review.reviewedRevisionId)}
              {review.modelTier && review.modelTier !== "balanced" ? ` · ${tierLabel}` : ""}
              {review.reviewScope === "full_profile" ? " · Full profile" : ""}
            </p>
            <h1>{reviewHeading(review, agent?.name ?? "Agent")}</h1>
            <p>{review.selectedGameIds.length} selected game{review.selectedGameIds.length === 1 ? "" : "s"} · {trackLabel(review.analysisTrack)}</p>
          </div>
        </div>
        <div className="olm-review-status-group">
          <ReviewStatus review={review} />
          {statusCheck}
        </div>
      </header>

      {review.resolution && <ResolutionBanner review={review} />}
      {notice && <p className="olm-notice olm-review-notice" role="status">{notice}</p>}

      <div className={running ? "olm-review-grid" : "olm-review-grid olm-review-grid-wide"}>
        <div className="olm-evidence-workspace">
          <div className="olm-game-tabs" role="tablist" aria-label="Selected games">
            {review.evidence.games.map((game, index) => {
              const facts = canonicalFacts(game.canonicalFacts);
              return (
                <button
                  type="button"
                  role="tab"
                  aria-selected={game.gameId === activeEvidence?.gameId}
                  key={game.gameId}
                  onClick={() => onSelectGame(game.gameId)}
                >
                  <span>Game {index + 1}</span>
                  <strong>{facts.game.slug ?? shortGame(game.gameId)}</strong>
                </button>
              );
            })}
          </div>

          {review.stage === "preparing_evidence" && running ? (
            <section className="olm-fact-callout olm-fact-preparing" role="status">
              <div className="olm-fact-number">
                <span className="olm-button-spinner animate-spin motion-reduce:animate-none" aria-hidden="true" />
                <span>Preparing</span>
              </div>
              <p>
                Loading accepted votes, alliances, and private thoughts for your selected games.
                <small>Game ledgers will appear here in a moment while coaching runs in parallel.</small>
              </p>
            </section>
          ) : wolfFacts ? <WerewolfLearningFacts facts={wolfFacts} /> : activeEvidence ? (
            <section className="olm-fact-callout">
              <div className="olm-fact-number">
                {placement(activeFacts.reviewedPlayer.placement)}
                <span>{activeFacts.reviewedPlayer.status ?? "recorded result"}</span>
              </div>
              <p>
                {activeFacts.reviewedPlayer.readableSummary ?? "The accepted result and action ledger are available for this game."}
                <small>
                  Accepted actions, votes, powers, and results—not generated analysis.
                  {activeFacts.game.slug && (
                    <>
                      {" · "}
                      <Link href={`/games/${encodeURIComponent(activeFacts.game.slug)}?view=replay`} className="olm-inline-link">
                        Watch replay →
                      </Link>
                    </>
                  )}
                </small>
              </p>
            </section>
          ) : null}

          {!wolfFacts && review.stage !== "preparing_evidence" && (
            <div className="olm-activity" aria-label="Accepted action timeline">
              {rows.length === 0 ? (
                <p className="olm-timeline-empty">No action rows were recorded for this game. The accepted result remains available above.</p>
              ) : rows.map((row) => (
                <div
                  className="olm-activity-row"
                  key={row.id}
                  id={activeEvidence && row.round != null ? `influence-round-${activeEvidence.gameId}-${row.round}` : undefined}
                >
                  <div className="olm-round">{row.round == null ? "Game" : `Round ${row.round}`}</div>
                  <div><strong>{row.action}</strong>{row.actionDetail && <span>{row.actionDetail}</span>}</div>
                  <div className="olm-arrow" aria-hidden="true">→</div>
                  <div className="olm-response"><strong>{row.counterplay}</strong><span>{row.counterplayDetail}</span></div>
                  <span className="olm-result-tag">{row.result}</span>
                </div>
              ))}
            </div>
          )}
        </div>

        {running && <AnalysisRail review={review} />}
      </div>

      {(ready || noChange) && review.result && (
        <>
          <section className="olm-verdict" aria-labelledby="olm-verdict-title">
            <h2 id="olm-verdict-title">
              {isHealthCheck
                ? "Strategy health check"
                : isWerewolf
                  ? "What stood out at the table"
                  : "What changed in the room"}
            </h2>
            <div className="olm-verdict-body">
              <p className="olm-verdict-copy">{review.result.diagnosis}</p>
              <p className="olm-verdict-support">{diagnosisSupport(review)}</p>
              <div className="olm-confidence">
                <span>
                  <i aria-hidden="true" />
                  {isHealthCheck ? "Three-game remedial review" : `${review.selectedGameIds.length}-game evidence set`}
                </span>
              </div>
            </div>
          </section>

          {review.result.scorecard && review.result.scorecard.length > 0 && (
            <section className="olm-scorecard-section" aria-labelledby="olm-scorecard-title">
              <div className="olm-section-head">
                <h2 id="olm-scorecard-title">Playstyle scorecard</h2>
                <span>Graded from recorded play across the selected games</span>
              </div>
              <div className="olm-scorecard-grid">
                {review.result.scorecard.map((entry) => {
                  const meta = scorecardRatingMeta(entry.rating);
                  return (
                    <article className="olm-scorecard-card" key={entry.dimension} data-rating={meta.tone}>
                      <div className="olm-scorecard-head">
                        <h3>{entry.dimension}</h3>
                        <span className="olm-rating-pill" data-rating={meta.tone}>{meta.label}</span>
                      </div>
                      <p>{entry.summary}</p>
                    </article>
                  );
                })}
              </div>
            </section>
          )}

          {review.result.strengths && review.result.strengths.length > 0 && (
            <section className="olm-strengths-section" aria-labelledby="olm-strengths-title">
              <div className="olm-section-head">
                <h2 id="olm-strengths-title">What worked — keep doing</h2>
                <span>Strengths worth protecting in future revisions</span>
              </div>
              <div className="olm-strengths-grid">
                {review.result.strengths.map((item) => (
                  <article className="olm-strength-card" key={item.title}>
                    <h3>{item.title}</h3>
                    <p>{item.summary}</p>
                  </article>
                ))}
              </div>
            </section>
          )}

          {review.result.profileConflicts && review.result.profileConflicts.length > 0 && (
            <section className="olm-conflicts-section" aria-labelledby="olm-conflicts-title">
              <div className="olm-section-head">
                <h2 id="olm-conflicts-title">Profile alignment notes</h2>
                <span>Areas where persona or delivery instructions may pull against strategy</span>
              </div>
              <ul className="olm-conflicts-list">
                {review.result.profileConflicts.map((conflict, index) => (
                  <li key={`${conflict.field}-${index}`}>
                    <strong>{conflictFieldLabel(conflict.field)}</strong>
                    <span>{conflict.summary}</span>
                  </li>
                ))}
              </ul>
            </section>
          )}

          {review.result.recommendations.length > 0 && (
            <section className="olm-recommendations" aria-labelledby="olm-recommendations-title">
              <h2 id="olm-recommendations-title">Recommended adjustments</h2>
              {review.result.recommendations.map((recommendation, index) => (
                <article
                  className="olm-recommendation"
                  data-disposition={recommendation.disposition}
                  key={recommendation.id ?? recommendation.title}
                  tabIndex={-1}
                >
                  <div className="olm-rec-index">{String(index + 1).padStart(2, "0")}</div>
                  <div>
                    <h3>{recommendation.title}</h3>
                    <p>{recommendation.rationale}</p>
                    {recommendation.keepGuidance && (
                      <p className="olm-keep-guidance"><strong>Keep:</strong> {recommendation.keepGuidance}</p>
                    )}
                    {recommendation.proof && (
                      <div className="olm-proof">
                        <div><span>Observed evidence</span><p>{recommendation.proof.observedEvidence}</p></div>
                        <div><span>Strategic interpretation</span><p>{recommendation.proof.strategicInterpretation}</p></div>
                        <div><span>Proposed guidance</span><p>{recommendation.proof.proposedGuidance}</p></div>
                      </div>
                    )}
                  </div>
                  <aside className="olm-rec-evidence">
                    <span>{recommendationSupportLabel(recommendation)}</span>
                    {renderEvidenceLinks(review, recommendation, onSelectGame)}
                  </aside>
                </article>
              ))}
            </section>
          )}

          {noChange && (
            <section className="olm-state-message olm-no-change-card" data-tone="success">
              <div>
                <strong>No strategy update recommended.</strong>
                <p>{review.result.noChange?.rationale ?? "The selected evidence supports keeping the current guidance as-is."}</p>
              </div>
              <div className="olm-button-row">
                <Link
                  href={`/dashboard/agents/${encodeURIComponent(review.agentProfileId)}`}
                  className="olm-button olm-button-secondary"
                >
                  Back to {agent?.name ?? "agent"}
                </Link>
                <Link
                  href={isWerewolf ? "/games" : "/seasons"}
                  className="olm-button olm-button-primary"
                >
                  {isWerewolf ? "Browse Werewolf games" : "Go to Seasons"} →
                </Link>
              </div>
            </section>
          )}

          {ready && review.result.proposal && (
            <section
              className="olm-update-dock"
              data-state={review.resolution ?? "open"}
              aria-labelledby="olm-update-title"
            >
              <header>
                <div>
                  <h2 id="olm-update-title">{proposalDock.title}</h2>
                  <p>{proposalDock.description}</p>
                </div>
                <div className="olm-dock-header-actions">
                  {!review.resolution && (
                    <button
                      type="button"
                      className="olm-button olm-button-quiet olm-inline-edit-toggle"
                      onClick={() => setEditingInline((current) => !current)}
                    >
                      {editingInline ? "Preview diff" : "Customize text"}
                    </button>
                  )}
                  <span className="olm-dock-badge">{proposalDock.badge}</span>
                </div>
              </header>

              <div className="olm-diff-stack" aria-label="Proposed profile changes">
                {proposedFields.map((entry) => {
                  const wasApplied = appliedFieldSet ? appliedFieldSet.has(entry.field) : null;
                  const appliedChange = appliedFieldSet && wasApplied
                    ? appliedFieldChanges?.[entry.field] ?? null
                    : null;
                  const checked = wasApplied ?? selectedFields.includes(entry.field);
                  const effectiveBefore = appliedChange?.before ?? entry.before;
                  const effectiveAfter = appliedChange?.after ?? (review.resolution ? entry.after : (draftOverrides[entry.field] ?? entry.after));
                  const diffSegments = computeWordDiff(effectiveBefore, effectiveAfter);
                  const appliedStatusLabel = wasApplied === null
                    ? null
                    : wasApplied
                      ? (appliedChange && appliedChange.after !== entry.after ? "Applied (customized)" : "Applied")
                      : "Not applied";
                  return (
                    <div
                      className="olm-diff-field"
                      key={entry.field}
                      data-selected={checked}
                      {...(wasApplied !== null ? { "data-applied": wasApplied } : {})}
                    >
                      <div className="olm-diff-field-head">
                        <div className="olm-diff-field-title">
                          {proposedFields.length > 1 && !review.resolution ? (
                            <label className="olm-field-check">
                              <input
                                type="checkbox"
                                checked={checked}
                                onChange={() => toggleProposedField(entry.field)}
                              />
                              <strong>{editableFieldLabel(entry.field)}</strong>
                            </label>
                          ) : (
                            <strong>{editableFieldLabel(entry.field)}</strong>
                          )}
                          {appliedStatusLabel && (
                            <span
                              className="olm-field-status"
                              data-applied={wasApplied}
                            >
                              {appliedStatusLabel}
                            </span>
                          )}
                        </div>
                        {entry.rationale && <span className="olm-field-rationale">{entry.rationale}</span>}
                      </div>

                      {editingInline && !review.resolution ? (
                        <textarea
                          className="olm-inline-editor"
                          aria-label={`Edit ${editableFieldLabel(entry.field)}`}
                          rows={5}
                          value={effectiveAfter}
                          onChange={(event) => {
                            const nextValue = event.target.value;
                            setDraftOverrides((current) => ({
                              ...current,
                              [entry.field]: nextValue,
                            }));
                          }}
                        />
                      ) : (
                        <div className="olm-word-diff">
                          {effectiveBefore.trim().length === 0 && (
                            <p className="olm-diff-empty-note">Previously using archetype default.</p>
                          )}
                          <p className="olm-word-diff-body">
                            {diffSegments.map((segment, idx) => (
                              segment.kind === "added"
                                ? <ins key={idx} className="olm-diff-ins">{segment.text}</ins>
                                : segment.kind === "removed"
                                  ? <del key={idx} className="olm-diff-del">{segment.text}</del>
                                  : <span key={idx}>{segment.text}</span>
                            ))}
                          </p>
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>

              <footer>
                <p>{proposalDock.footer}</p>
                {review.resolution ? (
                  <>
                    <Link
                      href={`/dashboard/agents/${encodeURIComponent(review.agentProfileId)}`}
                      className="olm-button olm-button-secondary"
                    >
                      View {agent?.name ?? "agent"}
                    </Link>
                    <Link href={isWerewolf ? "/games" : "/seasons"} className="olm-button olm-button-primary">
                      {isWerewolf ? "Find a game" : "Go to Seasons"}
                    </Link>
                  </>
                ) : (
                  <>
                    {hasStrategyProposal && (
                      <Link
                        href={`/dashboard/agents/${encodeURIComponent(review.agentProfileId)}/edit?sourceReviewId=${encodeURIComponent(review.id)}`}
                        className="olm-button olm-button-secondary"
                        onClick={() => { void recordOwnerLearningManualEditorOpened(review.id); }}
                      >
                        Edit suggested strategy
                      </Link>
                    )}
                    <button
                      type="button"
                      className="olm-button olm-button-quiet"
                      disabled={pendingAction != null}
                      onClick={() => onResolve("declined")}
                    >
                      {pendingAction === "resolve"
                        ? "Keeping…"
                        : hasStrategyProposal
                          ? "Keep current strategy"
                          : "Keep current profile"}
                    </button>
                    <button
                      type="button"
                      className="olm-button olm-button-primary"
                      disabled={
                        pendingAction != null
                        || !review.proposalFingerprint
                        || review.applyDisposition !== "available"
                        || selectedFields.length === 0
                      }
                      onClick={handleApplyClick}
                    >
                      {pendingAction === "apply"
                        ? "Applying…"
                        : proposedFields.length > 1
                          ? `Apply ${selectedFields.length} update${selectedFields.length === 1 ? "" : "s"}`
                          : "Apply strategy update"}
                    </button>
                  </>
                )}
              </footer>
            </section>
          )}
        </>
      )}

      {failed && (
        <section className="olm-failure" role="status">
          <p className="olm-kicker">Review interrupted</p>
          <h2>The game facts are safe. Strategic analysis did not finish.</h2>
          <p>{failureMessage(review.safeFailureCode)} Your completed analysis steps and evidence are saved.</p>
          <div className="olm-button-row">
            {review.retryable && review.ownerRetriesRemaining > 0 && (
              <button type="button" className="olm-button olm-button-primary" onClick={onRetry} disabled={pendingAction != null}>
                {pendingAction === "retry" ? "Retrying…" : "Retry analysis"}
              </button>
            )}
            <button type="button" className="olm-button olm-button-secondary" onClick={() => onResolve("failed")} disabled={pendingAction != null}>
              {pendingAction === "resolve" ? "Closing…" : "Close review"}
            </button>
          </div>
          {review.retryable && review.ownerRetriesRemaining > 0 && (
            <p className="olm-failure-note">Retrying reuses saved progress and does not use another review slot.</p>
          )}
        </section>
      )}

      {(running || ready) && <McpReviewCallout review={review} connectionState={mcpConnectionState} />}
    </div>
  );
}

function renderEvidenceLinks(
  review: OwnerLearningReview,
  recommendation: NonNullable<OwnerLearningReview["result"]>["recommendations"][number],
  onSelectGame: (gameId: string) => void,
) {
  const uniqueKeys = [...new Set(recommendation.evidenceRefs.map((ref) => `${ref.gameId}:${ref.coordinate}`))].slice(0, 3);
  return uniqueKeys.map((key) => {
    const ref = recommendation.evidenceRefs.find((entry) => `${entry.gameId}:${entry.coordinate}` === key)!;
    const game = review.evidence.games.find((entry) => entry.gameId === ref.gameId);
    if (!game) return null;

    if (review.gameKind === "werewolf") {
      const facts = werewolfLearningFacts(game.canonicalFacts);
      const coordinate = game.candidateMoments.find((moment) => moment.id === ref.coordinate)?.sourceCoordinate;
      const decision = facts?.werewolf.decisions.find((entry) => coordinate === `werewolf:${entry.sequence}`);
      if (!facts) return null;
      return (
        <Link
          key={key}
          className="olm-evidence-link"
          href={decision ? `#decision-${facts.game.id}-${decision.sequence}` : `#facts-${facts.game.id}`}
          onClick={() => onSelectGame(ref.gameId)}
        >
          Open supporting evidence
        </Link>
      );
    }

    const facts = canonicalFacts(game.canonicalFacts);
    const moment = game.candidateMoments.find((entry) => entry.id === ref.coordinate);
    const round = typeof moment?.round === "number" ? moment.round : null;
    const slug = facts.game.slug;
    if (!slug) return null;
    const replayHref = round != null
      ? `/games/${encodeURIComponent(slug)}?view=replay&round=${round}`
      : `/games/${encodeURIComponent(slug)}?view=replay`;
    return (
      <div className="olm-evidence-link-group" key={key}>
        {round != null && (
          <a
            href={`#influence-round-${game.gameId}-${round}`}
            className="olm-evidence-link"
            onClick={() => onSelectGame(ref.gameId)}
          >
            Jump to Round {round}
          </a>
        )}
        <Link href={replayHref} className="olm-evidence-link">
          Watch in replay →
        </Link>
      </div>
    );
  });
}

function AnalysisRail({ review }: { review: OwnerLearningReview }) {
  const active = stageIndex(review.stage);
  const phaseDetail = executionPhaseLabel(review.executionPhase);
  const [elapsedSeconds, setElapsedSeconds] = useState(() => {
    const createdMs = Date.parse(review.createdAt);
    return Number.isFinite(createdMs) ? Math.max(0, Math.floor((Date.now() - createdMs) / 1000)) : 0;
  });

  useEffect(() => {
    const timer = window.setInterval(() => {
      const createdMs = Date.parse(review.createdAt);
      if (Number.isFinite(createdMs)) {
        setElapsedSeconds(Math.max(0, Math.floor((Date.now() - createdMs) / 1000)));
      }
    }, 1_000);
    return () => window.clearInterval(timer);
  }, [review.createdAt]);

  return (
    <aside className="olm-analysis-rail" aria-label="Analysis progress">
      <p className="olm-rail-kicker">Coaching review in progress</p>
      <h2>Finding the adjustments worth making</h2>
      <p>
        {phaseDetail
          ? `${phaseDetail}.`
          : review.gameKind === "werewolf"
            ? "Comparing role decisions, table reads, and faction outcomes."
            : "Comparing repeated votes, alliances, private thoughts, and counterplay."}
      </p>
      <div className="olm-progress-track" data-progress={active} aria-hidden="true"><div /></div>
      <div className="olm-progress-meta">
        <span>{stageTitle(review.stage)}</span>
        <span className="tabular-nums">{elapsedSeconds < 60 ? `${elapsedSeconds}s elapsed` : `${Math.floor(elapsedSeconds / 60)}m ${elapsedSeconds % 60}s`}</span>
      </div>
      <ol className="olm-steps">
        {OWNER_LEARNING_STAGES.map((entry, index) => (
          <li key={entry.stage} data-state={index < active ? "done" : index === active ? "active" : "pending"}>
            <strong>{entry.label}</strong>
            <span>{entry.detail}</span>
          </li>
        ))}
      </ol>
      {review.liveThemes && review.liveThemes.length > 0 && (
        <div className="olm-live-themes">
          <strong>Early patterns spotted</strong>
          <ul>
            {review.liveThemes.map((theme) => <li key={theme}>{theme}</li>)}
          </ul>
        </div>
      )}
    </aside>
  );
}

function McpReviewCallout({ review, connectionState }: {
  review: OwnerLearningReview;
  connectionState: "connected" | "not_connected";
}) {
  const returnTo = `/dashboard/agents/${encodeURIComponent(review.agentProfileId)}/review/${encodeURIComponent(review.id)}`;
  return (
    <aside className="olm-mcp-inline" aria-label="MCP deeper analysis">
      <div className="olm-mcp-copy"><span>MCP</span><div>
        <strong>{connectionState === "connected" ? "Interrogate this review with your own AI" : "Take this review deeper with your own AI"}</strong>
        <p>{connectionState === "connected"
          ? "Ask your assistant to list open learning reviews, then inspect this review by ID."
          : "Connect The House MCP, return here, and ask your assistant to list open learning reviews."}</p>
      </div></div>
      {connectionState === "connected"
        ? <span className="olm-connected">MCP connected</span>
        : <Link href={`/get-mcp?returnTo=${encodeURIComponent(returnTo)}`} className="olm-text-link">Connect The House MCP →</Link>}
    </aside>
  );
}

function ReviewStatus({ review }: { review: OwnerLearningReview }) {
  if (review.resolution) return <div className="olm-ready-marker">✓ {resolutionTitle(review.resolution)}</div>;
  if (review.analysisStatus === "ready" || review.analysisStatus === "no_change") {
    return <div className="olm-ready-marker">✓ Analysis complete</div>;
  }
  if (review.analysisStatus === "failed") return <div className="olm-live-status olm-status-failed"><i /> Review interrupted</div>;
  return <div className="olm-live-status"><i /> {stageTitle(review.stage)}</div>;
}

function ResolutionBanner({ review }: { review: OwnerLearningReview }) {
  const copy: Record<NonNullable<OwnerLearningReview["resolution"]>, string> = {
    applied: "The proposed update was applied to your agent.",
    manual_update: "Your customized update was applied. The generated proposal remains here as review history.",
    declined: "You chose to keep the current strategy. The proposal remains here as review history.",
    no_change: "The review found no focused update worth making right now.",
    failed: "You resolved an unfinished failed review.",
    superseded: "A newer update to this agent won. This proposal is preserved but can no longer be applied.",
  };
  return (
    <section className="olm-resolution-banner" data-resolution={review.resolution}>
      <strong>{resolutionTitle(review.resolution!)}</strong>
      <p>{copy[review.resolution!]}</p>
    </section>
  );
}

function proposalDockPresentation(review: OwnerLearningReview): {
  title: string;
  description: string;
  badge: string;
  footer: string;
} {
  const isFullProfile = review.reviewScope === "full_profile" && (review.result?.proposal?.fieldChanges?.length ?? 0) > 1;
  if (review.applyDisposition === "submitted") {
    return {
      title: "Update submitted",
      description: "The exact proposal is saved for moderation. Your accepted profile remains active.",
      badge: "Reviewing",
      footer: "Acceptance will activate the update and resolve this review.",
    };
  }
  if (review.resolution === "applied") {
    const revision = review.application?.resultingRevisionId;
    const proposedCount = review.result?.proposal?.fieldChanges?.length ?? (review.result?.proposal ? 1 : 0);
    const appliedKeys = review.application?.appliedFieldChanges
      ? Object.entries(review.application.appliedFieldChanges)
          .filter(([, change]) => Boolean(change))
          .map(([field]) => field)
      : [];
    const appliedCount = appliedKeys.length > 0 ? appliedKeys.length : proposedCount;
    const isPartialApply = proposedCount > 1 && appliedCount > 0 && appliedCount < proposedCount;
    return {
      title: isFullProfile ? "Profile updates applied" : "Strategy update applied",
      description: isPartialApply
        ? `${appliedCount} of ${proposedCount} proposed updates were applied. Unselected proposals remain below for reference.`
        : "The exact change is preserved here as review history.",
      badge: isPartialApply ? `${appliedCount} of ${proposedCount} applied` : "Applied",
      footer: review.gameKind === "werewolf"
        ? "This Werewolf update is active. Future games use it."
        : revision
          ? `${shortRevision(revision)} is active. Future games use it.`
          : "The new revision is active. Future games use it.",
    };
  }
  if (review.resolution === "manual_update") {
    return {
      title: "Customized update applied",
      description: "The generated proposal remains here for comparison with your edit.",
      badge: "Customized",
      footer: "Your updated profile revision is active. Future games use it.",
    };
  }
  if (review.resolution === "declined") {
    return {
      title: isFullProfile ? "Proposed profile updates" : "Proposed strategy update",
      description: "The proposal remains here as review history.",
      badge: "Not applied",
      footer: "No changes were made to this agent.",
    };
  }
  if (review.resolution === "superseded") {
    return {
      title: isFullProfile ? "Proposed profile updates" : "Proposed strategy update",
      description: "A newer agent revision won, so this proposal is preserved for reference only.",
      badge: "Superseded",
      footer: "The newer agent revision is active. This proposal was not applied.",
    };
  }
  return {
    title: isFullProfile ? "Proposed profile updates" : "Proposed strategy update",
    description: isFullProfile
      ? "Choose which proposed fields to apply, or customize the wording inline before saving."
      : "A focused change to strategy guidance. Persona, model, and backstory stay untouched.",
    badge: "Ready to apply",
    footer: "Applying creates a new revision. Future games use it immediately.",
  };
}

function conflictFieldLabel(field: "personality" | "backstory" | "performanceInstructions"): string {
  if (field === "personality") return "Personality";
  if (field === "backstory") return "Backstory";
  return "Performance instructions";
}

function reviewHeading(review: OwnerLearningReview, name: string): string {
  if (review.resolution) return `${name}'s review is resolved`;
  if (review.analysisStatus === "ready") return `${name}'s review is ready`;
  if (review.analysisStatus === "no_change") return `${name}'s strategy holds up`;
  if (review.analysisStatus === "failed") return `${name}'s review was interrupted`;
  return `Reviewing ${review.selectedGameIds.length} game${review.selectedGameIds.length === 1 ? "" : "s"} with ${name}`;
}

function diagnosisSupport(review: OwnerLearningReview): string {
  if (review.analysisTrack === "strategy_health_check") {
    const classification = review.result?.strategyHealthClassification;
    if (classification === "guidance_gap") return "The observed pattern is supported by a specific gap in the current strategy guidance.";
    if (classification === "execution_gap") return "The current guidance is usable, but the selected games show the agent did not execute it consistently.";
    return "The selected games show a serious pattern without enough proof to blame one strategy instruction.";
  }
  return "Grounded in the canonical actions, counterplay, and private reasoning from the selected games.";
}

function stageTitle(stage: OwnerLearningReview["stage"]): string {
  const item = OWNER_LEARNING_STAGES.find((entry) => entry.stage === stage);
  return item?.label ?? "Analysis complete";
}

function trackLabel(track: OwnerLearningReview["analysisTrack"]): string {
  return track === "strategy_health_check" ? "Strategy Health Check" : "Full coaching review";
}

function resolutionTitle(resolution: NonNullable<OwnerLearningReview["resolution"]>): string {
  const labels = {
    applied: "Update applied",
    manual_update: "Customized update applied",
    declined: "Current strategy kept",
    no_change: "No change recommended",
    failed: "Failed review resolved",
    superseded: "Review superseded",
  } satisfies Record<NonNullable<OwnerLearningReview["resolution"]>, string>;
  return labels[resolution];
}

function failureMessage(code: string | null): string {
  const messages: Record<string, string> = {
    provider_capacity_exhausted: "Review capacity was temporarily unavailable.",
    provider_timeout: "The coach did not finish within the allowed time.",
    provider_error: "The review provider returned an unexpected error.",
    invalid_structured_output: "The coach did not return a valid evidence-backed result.",
    tier_mismatch: "The requested processing tier could not be verified.",
    output_budget_exhausted: "The review reached its output budget before finishing.",
    logical_call_budget_exhausted: "The review reached its analysis turn limit without concluding.",
    evidence_unavailable: "The selected evidence could not be reauthorized.",
    worker_interrupted: "The review worker stopped before completion.",
    internal_error: "The review stopped because of an internal processing error.",
  };
  return code ? messages[code] ?? "The review stopped safely." : "The review stopped safely.";
}

function placement(value: number | null | undefined): string {
  return value == null ? "—" : `#${value}`;
}

function shortGame(value: string): string {
  return value.length > 12 ? value.slice(0, 8) : value;
}

function shortRevision(value: string): string {
  return value.length > 12 ? `Revision ${value.slice(0, 8)}` : `Revision ${value}`;
}
