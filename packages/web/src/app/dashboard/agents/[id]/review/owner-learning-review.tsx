"use client";

import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import Link from "next/link";
import { WerewolfLearningFacts, werewolfActionLabel, werewolfLearningFacts } from "./werewolf-learning-facts";
import { werewolfMomentHref } from "@/lib/game-links";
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
  const submittedForModeration = review.resolution == null && review.applyDisposition === "submitted";
  const submittedReviewing = submittedForModeration && review.applySubmissionState === "reviewing";
  const submittedHeld = submittedForModeration && !submittedReviewing;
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
  const hasResolvedApplication = review.application != null
    && (review.resolution === "applied" || review.resolution === "manual_update");
  const hasSubmittedApplication = review.application != null && submittedForModeration;
  const hasRecordedApplication = hasResolvedApplication || hasSubmittedApplication;
  const appliedFieldSet = hasRecordedApplication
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
  const [pendingAnchor, setPendingAnchor] = useState<{ gameId: string; targetId: string; nonce: number } | null>(null);
  const activeHighlightRef = useRef<{ element: HTMLElement; timer: number } | null>(null);

  useEffect(() => () => {
    if (activeHighlightRef.current) {
      window.clearTimeout(activeHighlightRef.current.timer);
      delete activeHighlightRef.current.element.dataset.highlighted;
      activeHighlightRef.current = null;
    }
  }, []);

  const gameMetaList = useMemo(
    () => buildReviewGameMetas(review),
    [review],
  );
  const gameMetaById = useMemo(
    () => new Map(gameMetaList.map((entry) => [entry.gameId, entry])),
    [gameMetaList],
  );
  const gameMetaByAlias = useMemo(
    () => new Map(gameMetaList.map((entry) => [entry.alias, entry])),
    [gameMetaList],
  );
  const activeMeta = activeEvidence ? gameMetaById.get(activeEvidence.gameId) ?? null : null;

  function jumpToEvidence(gameId: string, targetId: string) {
    onSelectGame(gameId);
    if (typeof window !== "undefined") {
      window.history.replaceState(null, "", `#${targetId}`);
    }
    setPendingAnchor({ gameId, targetId, nonce: Date.now() });
  }

  // Resolve anchor jumps after React commits any game-tab switch, opening
  // collapsed <details> panels and scrolling the exact decision/round into view.
  useEffect(() => {
    if (!pendingAnchor) return;
    if (activeEvidence && activeEvidence.gameId !== pendingAnchor.gameId) return;
    const frame = window.requestAnimationFrame(() => {
      const target = document.getElementById(pendingAnchor.targetId);
      if (!target) {
        setPendingAnchor(null);
        return;
      }
      let cursor: HTMLElement | null = target;
      while (cursor) {
        if (cursor instanceof HTMLDetailsElement) cursor.open = true;
        cursor = cursor.parentElement;
      }
      target.scrollIntoView({ behavior: "smooth", block: "center" });
      if (activeHighlightRef.current) {
        window.clearTimeout(activeHighlightRef.current.timer);
        delete activeHighlightRef.current.element.dataset.highlighted;
      }
      target.dataset.highlighted = "true";
      const timer = window.setTimeout(() => {
        delete target.dataset.highlighted;
        if (activeHighlightRef.current?.element === target) {
          activeHighlightRef.current = null;
        }
      }, 2_200);
      activeHighlightRef.current = { element: target, timer };
      setPendingAnchor(null);
    });
    return () => {
      window.cancelAnimationFrame(frame);
    };
  }, [activeEvidence, pendingAnchor]);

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
              avatarUrl={agent?.transparentAvatarUrl ?? agent?.avatarUrl}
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
              const meta = gameMetaById.get(game.gameId);
              const subLabel = meta
                ? [
                    `Game ${index + 1}`,
                    meta.outcomeLabel !== "Result recorded" ? meta.outcomeLabel : null,
                    meta.roleLabel,
                  ].filter(Boolean).join(" · ")
                : `Game ${index + 1}`;
              return (
                <button
                  type="button"
                  role="tab"
                  aria-selected={game.gameId === activeEvidence?.gameId}
                  key={game.gameId}
                  onClick={() => onSelectGame(game.gameId)}
                >
                  <span>{subLabel}</span>
                  <strong>{meta?.title ?? shortGame(game.gameId)}</strong>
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
          ) : wolfFacts ? <WerewolfLearningFacts facts={wolfFacts} title={activeMeta?.title} /> : activeEvidence ? (
            <section id={`facts-${activeEvidence.gameId}`} className="olm-fact-callout">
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
              <p className="olm-verdict-copy">
                <GameReferenceText text={review.result.diagnosis} gameMetaByAlias={gameMetaByAlias} onInspectGame={jumpToEvidence} />
              </p>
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
                      <p>
                        <GameReferenceText text={entry.summary} gameMetaByAlias={gameMetaByAlias} onInspectGame={jumpToEvidence} />
                      </p>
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
                    <h3>
                      <GameReferenceText text={item.title} gameMetaByAlias={gameMetaByAlias} onInspectGame={jumpToEvidence} />
                    </h3>
                    <p>
                      <GameReferenceText text={item.summary} gameMetaByAlias={gameMetaByAlias} onInspectGame={jumpToEvidence} />
                    </p>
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
                    <span>
                      <GameReferenceText text={conflict.summary} gameMetaByAlias={gameMetaByAlias} onInspectGame={jumpToEvidence} />
                    </span>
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
                    <h3>
                      <GameReferenceText text={recommendation.title} gameMetaByAlias={gameMetaByAlias} onInspectGame={jumpToEvidence} />
                    </h3>
                    <p>
                      <GameReferenceText text={recommendation.rationale} gameMetaByAlias={gameMetaByAlias} onInspectGame={jumpToEvidence} />
                    </p>
                    {recommendation.keepGuidance && (
                      <p className="olm-keep-guidance">
                        <strong>Keep:</strong>{" "}
                        <GameReferenceText text={recommendation.keepGuidance} gameMetaByAlias={gameMetaByAlias} onInspectGame={jumpToEvidence} />
                      </p>
                    )}
                    {recommendation.proof && (
                      <div className="olm-proof">
                        <div>
                          <span>Observed evidence</span>
                          <p>
                            <GameReferenceText text={recommendation.proof.observedEvidence} gameMetaByAlias={gameMetaByAlias} onInspectGame={jumpToEvidence} />
                          </p>
                        </div>
                        <div>
                          <span>Strategic interpretation</span>
                          <p>
                            <GameReferenceText text={recommendation.proof.strategicInterpretation} gameMetaByAlias={gameMetaByAlias} onInspectGame={jumpToEvidence} />
                          </p>
                        </div>
                        <div>
                          <span>Proposed guidance</span>
                          <p>
                            <GameReferenceText text={recommendation.proof.proposedGuidance} gameMetaByAlias={gameMetaByAlias} onInspectGame={jumpToEvidence} />
                          </p>
                        </div>
                      </div>
                    )}
                  </div>
                  <aside className="olm-rec-evidence">
                    <span>{recommendationSupportLabel(recommendation)}</span>
                    <div className="olm-evidence-list">
                      {renderEvidenceLinks(review, recommendation, gameMetaById, jumpToEvidence)}
                    </div>
                  </aside>
                </article>
              ))}
            </section>
          )}

          {noChange && (
            <section className="olm-state-message olm-no-change-card" data-tone="success">
              <div>
                <strong>No strategy update recommended.</strong>
                <p>
                  <GameReferenceText
                    text={review.result.noChange?.rationale ?? "The selected evidence supports keeping the current guidance as-is."}
                    gameMetaByAlias={gameMetaByAlias}
                    onInspectGame={jumpToEvidence}
                  />
                </p>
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
              data-state={review.resolution ?? (submittedForModeration ? "submitted" : "open")}
              aria-labelledby="olm-update-title"
            >
              <header>
                <div>
                  <h2 id="olm-update-title">{proposalDock.title}</h2>
                  <p>{proposalDock.description}</p>
                </div>
                <div className="olm-dock-header-actions">
                  {!review.resolution && !submittedForModeration && (
                    <button
                      type="button"
                      className="olm-button olm-button-quiet olm-inline-edit-toggle"
                      onClick={() => setEditingInline((current) => !current)}
                    >
                      {editingInline ? "Preview diff" : "Customize text"}
                    </button>
                  )}
                  <span className={submittedReviewing ? "olm-dock-badge olm-dock-badge-live" : "olm-dock-badge"}>
                    {submittedReviewing && (
                      <span
                        className="olm-button-icon olm-button-spinner animate-spin motion-reduce:animate-none"
                        aria-hidden="true"
                      />
                    )}
                    {proposalDock.badge}
                  </span>
                </div>
              </header>

              <div className="olm-diff-stack" aria-label="Proposed profile changes">
                {proposedFields.map((entry) => {
                  const wasApplied = appliedFieldSet ? appliedFieldSet.has(entry.field) : null;
                  const appliedChange = appliedFieldSet && wasApplied
                    ? appliedFieldChanges?.[entry.field]
                      ?? (review.application && entry.field === review.result?.proposal?.field
                        ? {
                            before: review.application.priorStrategyStyle,
                            after: review.application.resultingStrategyStyle,
                          }
                        : null)
                    : null;
                  const checked = wasApplied ?? selectedFields.includes(entry.field);
                  const effectiveBefore = appliedChange?.before ?? entry.before;
                  const effectiveAfter = appliedChange?.after
                    ?? (review.resolution ? entry.after : (draftOverrides[entry.field] ?? entry.after));
                  const diffSegments = computeWordDiff(effectiveBefore, effectiveAfter);
                  const isCustomized = appliedChange != null && appliedChange.after !== entry.after;
                  const appliedStatusLabel = wasApplied === null
                    ? null
                    : hasResolvedApplication
                      ? (wasApplied
                        ? (isCustomized ? "Applied (customized)" : "Applied")
                        : "Not applied")
                      : (wasApplied
                        ? (isCustomized ? "Submitted (customized)" : "Submitted")
                        : "Not selected");
                  return (
                    <div
                      className="olm-diff-field"
                      key={entry.field}
                      data-selected={checked}
                      {...(wasApplied !== null ? { "data-applied": wasApplied } : {})}
                    >
                      <div className="olm-diff-field-head">
                        <div className="olm-diff-field-title">
                          {proposedFields.length > 1 && !review.resolution && !submittedForModeration ? (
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

                      {editingInline && !review.resolution && !submittedForModeration ? (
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
                ) : submittedForModeration ? (
                  <>
                    {submittedHeld && (
                      <Link
                        href={`/dashboard/agents/${encodeURIComponent(review.agentProfileId)}/edit`}
                        className="olm-button olm-button-quiet"
                      >
                        Check moderation status
                      </Link>
                    )}
                    <Link
                      href={`/dashboard/agents/${encodeURIComponent(review.agentProfileId)}?reviewSubmitted=1&reviewId=${encodeURIComponent(review.id)}&game=${review.gameKind}${submittedHeld ? "&submission=held" : ""}`}
                      className="olm-button olm-button-secondary"
                    >
                      Go to {agent?.name ?? "agent"} →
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

interface ReviewGameMeta {
  alias: string;
  gameId: string;
  slug: string | null;
  title: string;
  gameKind: "influence" | "werewolf";
  outcomeLabel: string;
  outcomeTone: "win" | "loss" | "signal" | "neutral";
  roleLabel: string | null;
  survivalLabel: string | null;
  statsLine: string | null;
  dateLabel: string | null;
  resultsHref: string | null;
}

const GAME_HANDLE_PATTERN = /\b(g[1-3])(?::(?:s|m\d+))?\b/gi;

function buildReviewGameMetas(review: OwnerLearningReview): ReviewGameMeta[] {
  return review.evidence.games.map((game, index) => {
    const alias = `g${index + 1}`;
    const wolf = werewolfLearningFacts(game.canonicalFacts);
    if (wolf) {
      const slug = game.slug ?? wolf.game.slug ?? null;
      const title = game.title?.trim() || (slug ? humanizeGameSlug(slug) : `Game ${index + 1}`);
      const outcome = wolf.werewolf.laterOutcome.faction === null
        ? "draw"
        : wolf.reviewedPlayer.won
          ? "won"
          : "lost";
      const outcomeLabel = outcome === "won" ? "Won" : outcome === "lost" ? "Lost" : "Draw";
      const outcomeTone = outcome === "won" ? "win" : outcome === "lost" ? "loss" : "neutral";
      const roleLabel = capitalizeWord(wolf.reviewedPlayer.role);
      const survivalLabel = wolf.reviewedPlayer.survived ? "Survived" : "Eliminated";
      const statsParts: string[] = [];
      if (wolf.game.playerCount != null) statsParts.push(`${wolf.game.playerCount} players`);
      if (wolf.game.roundCount != null) statsParts.push(`${wolf.game.roundCount} day${wolf.game.roundCount === 1 ? "" : "s"}`);
      statsParts.push(`${wolf.werewolf.decisions.length} decision${wolf.werewolf.decisions.length === 1 ? "" : "s"}`);
      const canonicalDate = readOptionalCompletionAt(game.canonicalFacts);
      return {
        alias,
        gameId: game.gameId,
        slug,
        title,
        gameKind: "werewolf",
        outcomeLabel,
        outcomeTone,
        roleLabel,
        survivalLabel,
        statsLine: statsParts.join(" · "),
        dateLabel: canonicalDate ? formatShortDate(canonicalDate) : null,
        resultsHref: slug ? `/games/${encodeURIComponent(slug)}/results` : null,
      };
    }

    const facts = canonicalFacts(game.canonicalFacts);
    const slug = game.slug ?? facts.game.slug ?? null;
    const title = game.title?.trim() || (slug ? humanizeGameSlug(slug) : `Game ${index + 1}`);
    const place = facts.reviewedPlayer.placement ?? null;
    const playerCount = facts.game.playerCount ?? null;
    const rounds = facts.game.roundCount ?? null;
    const won = facts.reviewedPlayer.won === true || facts.reviewedPlayer.status === "winner" || place === 1;
    const finalist = !won && (facts.reviewedPlayer.status === "finalist" || place === 2);
    const outcomeLabel = won
      ? "Won · #1"
      : finalist
        ? "Finalist · #2"
        : place != null
          ? `#${place}${playerCount != null ? ` of ${playerCount}` : ""}`
          : "Result recorded";
    const outcomeTone = won ? "win" : finalist ? "signal" : "neutral";
    const survivalLabel = facts.reviewedPlayer.eliminatedRound != null
      ? `Eliminated Rd ${facts.reviewedPlayer.eliminatedRound}`
      : (won || finalist)
        ? "Reached Finale"
        : null;
    const statsParts: string[] = [];
    if (playerCount != null) statsParts.push(`${playerCount} players`);
    if (rounds != null) statsParts.push(`${rounds} round${rounds === 1 ? "" : "s"}`);
    const actionCount = activityRows(facts).length;
    if (actionCount > 0) statsParts.push(`${actionCount} action${actionCount === 1 ? "" : "s"}`);
    return {
      alias,
      gameId: game.gameId,
      slug,
      title,
      gameKind: "influence",
      outcomeLabel,
      outcomeTone,
      roleLabel: null,
      survivalLabel,
      statsLine: statsParts.length > 0 ? statsParts.join(" · ") : null,
      dateLabel: facts.game.completionAt ? formatShortDate(facts.game.completionAt) : null,
      resultsHref: slug ? `/games/${encodeURIComponent(slug)}/results` : null,
    };
  });
}

function GameReferenceText({
  text,
  gameMetaByAlias,
  onInspectGame,
}: {
  text: string;
  gameMetaByAlias: Map<string, ReviewGameMeta>;
  onInspectGame: (gameId: string, targetId: string) => void;
}) {
  if (!text || gameMetaByAlias.size === 0 || !/\bg[1-3]\b/i.test(text)) {
    return <>{text}</>;
  }
  const nodes: ReactNode[] = [];
  let lastIndex = 0;
  let matchIndex = 0;
  for (const match of text.matchAll(GAME_HANDLE_PATTERN)) {
    const start = match.index ?? 0;
    const alias = match[1]!.toLowerCase();
    const meta = gameMetaByAlias.get(alias);
    if (!meta) continue;
    if (start > lastIndex) {
      nodes.push(text.slice(lastIndex, start));
    }
    nodes.push(
      <GameRefChip
        key={`${alias}-${matchIndex++}`}
        meta={meta}
        onInspectGame={onInspectGame}
      />,
    );
    lastIndex = start + match[0].length;
  }
  if (lastIndex === 0) return <>{text}</>;
  if (lastIndex < text.length) {
    nodes.push(text.slice(lastIndex));
  }
  return <>{nodes}</>;
}

function GameRefChip({
  meta,
  onInspectGame,
}: {
  meta: ReviewGameMeta;
  onInspectGame: (gameId: string, targetId: string) => void;
}) {
  const [touchOpen, setTouchOpen] = useState(false);
  const rootRef = useRef<HTMLSpanElement | null>(null);
  const lastPointerType = useRef<string>("mouse");

  useEffect(() => {
    if (!touchOpen) return;
    function handleOutside(event: PointerEvent) {
      if (rootRef.current && !rootRef.current.contains(event.target as Node)) {
        setTouchOpen(false);
      }
    }
    function handleKey(event: KeyboardEvent) {
      if (event.key === "Escape") setTouchOpen(false);
    }
    document.addEventListener("pointerdown", handleOutside);
    document.addEventListener("keydown", handleKey);
    return () => {
      document.removeEventListener("pointerdown", handleOutside);
      document.removeEventListener("keydown", handleKey);
    };
  }, [touchOpen]);

  return (
    <span
      ref={rootRef}
      className="olm-game-ref"
      data-open={touchOpen ? "true" : "false"}
    >
      {meta.resultsHref ? (
        <Link
          href={meta.resultsHref}
          className="olm-game-ref-link"
          target="_blank"
          rel="noreferrer"
          onPointerDown={(event) => {
            lastPointerType.current = event.pointerType;
          }}
          onClick={(event) => {
            if (lastPointerType.current === "touch" && !touchOpen) {
              event.preventDefault();
              setTouchOpen(true);
            }
          }}
        >
          {meta.title}
        </Link>
      ) : (
        <button
          type="button"
          className="olm-game-ref-link"
          onClick={() => {
            if (lastPointerType.current === "touch") {
              setTouchOpen((current) => !current);
            } else {
              onInspectGame(meta.gameId, `facts-${meta.gameId}`);
            }
          }}
          onPointerDown={(event) => {
            lastPointerType.current = event.pointerType;
          }}
        >
          {meta.title}
        </button>
      )}
      <span className="olm-game-popover" role="tooltip">
        <span className="olm-game-popover-head">
          <span className="olm-game-popover-kind">{meta.gameKind === "werewolf" ? "Werewolf" : "Influence"}</span>
          {meta.dateLabel && <span className="olm-game-popover-date">{meta.dateLabel}</span>}
        </span>
        <strong className="olm-game-popover-title">{meta.title}</strong>
        <span className="olm-game-popover-pills">
          <span className="olm-game-pill" data-tone={meta.outcomeTone}>{meta.outcomeLabel}</span>
          {meta.roleLabel && <span className="olm-game-pill" data-tone="muted">{meta.roleLabel}</span>}
          {meta.survivalLabel && <span className="olm-game-pill" data-tone="muted">{meta.survivalLabel}</span>}
        </span>
        {meta.statsLine && <span className="olm-game-popover-stats">{meta.statsLine}</span>}
        <span className="olm-game-popover-actions">
          <button
            type="button"
            className="olm-game-popover-btn"
            onClick={() => {
              setTouchOpen(false);
              onInspectGame(meta.gameId, `facts-${meta.gameId}`);
            }}
          >
            Inspect in review
          </button>
          {meta.resultsHref && (
            <Link
              href={meta.resultsHref}
              className="olm-game-popover-link"
              target="_blank"
              rel="noreferrer"
              onClick={() => setTouchOpen(false)}
            >
              Results ↗
            </Link>
          )}
        </span>
      </span>
    </span>
  );
}

function renderEvidenceLinks(
  review: OwnerLearningReview,
  recommendation: NonNullable<OwnerLearningReview["result"]>["recommendations"][number],
  gameMetaById: Map<string, ReviewGameMeta>,
  onJumpToEvidence: (gameId: string, targetId: string) => void,
) {
  const seenTargets = new Set<string>();
  const items: ReactNode[] = [];
  for (const ref of recommendation.evidenceRefs) {
    if (items.length >= 3) break;
    const game = review.evidence.games.find((entry) => entry.gameId === ref.gameId);
    if (!game) continue;
    const meta = gameMetaById.get(game.gameId);
    const title = meta?.title ?? shortGame(game.gameId);

    if (review.gameKind === "werewolf") {
      const facts = werewolfLearningFacts(game.canonicalFacts);
      if (!facts) continue;
      const coordinate = game.candidateMoments.find((moment) => moment.id === ref.coordinate)?.sourceCoordinate;
      const decision = facts.werewolf.decisions.find((entry) => coordinate === `werewolf:${entry.sequence}`);
      const targetId = decision ? `decision-${facts.game.id}-${decision.sequence}` : `facts-${facts.game.id}`;
      if (seenTargets.has(targetId)) continue;
      seenTargets.add(targetId);
      const label = decision
        ? `${title} · Day ${decision.day} ${werewolfActionLabel(decision.action.action)}`
        : `${title} · Match ledger`;
      items.push(
        <div className="olm-evidence-link-group" key={targetId}>
          <a
            href={`#${targetId}`}
            className="olm-evidence-link"
            onClick={(event) => {
              event.preventDefault();
              onJumpToEvidence(ref.gameId, targetId);
            }}
          >
            {label}
          </a>
          {decision && meta?.slug && (
            <Link
              href={werewolfMomentHref(meta.slug, "omniscient", decision.cursor)}
              className="olm-evidence-sublink"
              target="_blank"
              rel="noreferrer"
            >
              Watch moment ↗
            </Link>
          )}
        </div>,
      );
      continue;
    }

    const facts = canonicalFacts(game.canonicalFacts);
    const moment = game.candidateMoments.find((entry) => entry.id === ref.coordinate);
    const round = typeof moment?.round === "number" ? moment.round : null;
    const slug = meta?.slug ?? facts.game.slug;
    if (!slug) continue;
    const targetId = round != null ? `influence-round-${game.gameId}-${round}` : `facts-${game.gameId}`;
    const dedupeKey = `${game.gameId}:${round ?? "summary"}`;
    if (seenTargets.has(dedupeKey)) continue;
    seenTargets.add(dedupeKey);
    const replayHref = round != null
      ? `/games/${encodeURIComponent(slug)}?view=replay&round=${round}`
      : `/games/${encodeURIComponent(slug)}?view=replay`;
    items.push(
      <div className="olm-evidence-link-group" key={dedupeKey}>
        {round != null && (
          <a
            href={`#${targetId}`}
            className="olm-evidence-link"
            onClick={(event) => {
              event.preventDefault();
              onJumpToEvidence(ref.gameId, targetId);
            }}
          >
            {review.evidence.games.length > 1 ? `${title} · Round ${round}` : `Jump to Round ${round}`}
          </a>
        )}
        <Link href={replayHref} className="olm-evidence-link">
          Watch in replay →
        </Link>
      </div>,
    );
  }
  return items;
}

function readOptionalCompletionAt(canonical: unknown): string | null {
  if (!canonical || typeof canonical !== "object" || !("game" in canonical)) return null;
  const game = (canonical as { game?: unknown }).game;
  if (!game || typeof game !== "object" || !("completionAt" in game)) return null;
  return typeof (game as { completionAt?: unknown }).completionAt === "string"
    ? (game as { completionAt: string }).completionAt
    : null;
}

function capitalizeWord(value: string): string {
  return value ? value.charAt(0).toUpperCase() + value.slice(1) : value;
}

function humanizeGameSlug(slug: string): string {
  const formatted = slug
    .split(/[-_]+/)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1).toLowerCase())
    .join(" ");
  return formatted || slug;
}

function formatShortDate(value: string): string | null {
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) return null;
  return new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric", year: "numeric" }).format(parsed);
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
  if (review.applyDisposition === "submitted") {
    if (review.applySubmissionState === "reviewing") {
      return <div className="olm-live-status"><i /> Checking &amp; applying update</div>;
    }
    return <div className="olm-ready-marker">Update awaiting moderation review</div>;
  }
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
    if (review.applySubmissionState === "reviewing") {
      return {
        title: "Update submitted",
        description: "Running automated safety check before activating your update. Your previous profile stays live until this finishes.",
        badge: "Checking update…",
        footer: "Usually takes a few seconds — you’ll be taken to your agent as soon as it’s live.",
      };
    }
    return {
      title: "Update awaiting moderation",
      description: "Automated checks could not publish this update automatically. It is queued for moderation review while your previous profile stays live.",
      badge: "Needs moderation review",
      footer: "No further automatic check is running. You can leave this page or inspect your agent’s moderation status anytime.",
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
