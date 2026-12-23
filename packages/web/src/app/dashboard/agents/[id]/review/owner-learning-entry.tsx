"use client";

import { useState, type ReactNode } from "react";
import Link from "next/link";
import { WerewolfLearningFacts, werewolfLearningFacts, type WerewolfFacts } from "./werewolf-learning-facts";
import { AgentAvatar } from "@/components/agent-avatar";
import { AgentOwnerNav } from "../agent-owner-nav";
import type {
  OwnerLearningEligibleGameSummary,
  OwnerLearningEligibleInputs,
  OwnerLearningModelTier,
  OwnerLearningPreflight,
  OwnerLearningReviewScope,
  SavedAgent,
} from "@/lib/api";
import {
  activityRows,
  canonicalFacts,
  formatAvailabilityTimestamp,
  reviewPath,
  selectedPreflightGame,
} from "./owner-learning-model";

interface OwnerLearningEntryViewProps {
  eligible: OwnerLearningEligibleInputs;
  gameKind?: "influence" | "werewolf";
  agent: SavedAgent | null;
  selectedProfileId: string;
  selectedGameIds: string[];
  reviewScope?: OwnerLearningReviewScope;
  modelTier?: OwnerLearningModelTier;
  preflight: OwnerLearningPreflight | null;
  preflightPending: boolean;
  preflightFailed: boolean;
  startPending: boolean;
  startPhase?: "idle" | "starting" | "opening";
  notice: string | null;
  totalPendingMemoryCount?: number;
  modePendingMemoryCount?: number;
  modeApprovedMemoryCount?: number;
  includePendingMemory?: boolean;
  onToggleIncludePendingMemory?: (include: boolean) => void;
  memoryPanel?: ReactNode;
  onChangeGameKind?: (gameKind: "influence" | "werewolf") => void;
  onChangeProfile: (profileId: string) => void;
  onToggleGame: (gameId: string) => void;
  onRetryPreflight?: () => void;
  onChangeReviewScope?: (scope: OwnerLearningReviewScope) => void;
  onChangeModelTier?: (tier: OwnerLearningModelTier) => void;
  onStart: () => void;
  onDismiss?: () => void;
}

export function OwnerLearningEntryView({
  eligible,
  gameKind,
  agent,
  selectedProfileId,
  selectedGameIds,
  reviewScope = "strategy_only",
  modelTier = "balanced",
  preflight,
  preflightPending,
  preflightFailed,
  startPending,
  startPhase,
  notice,
  totalPendingMemoryCount = 0,
  modePendingMemoryCount = 0,
  modeApprovedMemoryCount = 0,
  includePendingMemory = true,
  onToggleIncludePendingMemory,
  memoryPanel,
  onChangeGameKind,
  onChangeProfile,
  onToggleGame,
  onRetryPreflight,
  onChangeReviewScope,
  onChangeModelTier,
  onStart,
  onDismiss,
}: OwnerLearningEntryViewProps) {
  const [showOlderGames, setShowOlderGames] = useState(false);
  const resolvedStartPhase: "idle" | "starting" | "opening" =
    startPhase ?? (startPending ? "starting" : "idle");
  const isStarting = startPending || resolvedStartPhase !== "idle";
  const isOpening = resolvedStartPhase === "opening";

  // Keep the explicitly selected agent anchored even if it has zero eligible coaching games (F-007).
  const resolvedAgentId = selectedProfileId || eligible.profiles[0]?.agentProfileId || "";
  const influenceProfile = eligible.profiles.find(
    (entry) => entry.agentProfileId === resolvedAgentId && entry.gameKind === "influence",
  ) ?? null;
  const werewolfProfile = eligible.profiles.find(
    (entry) => entry.agentProfileId === resolvedAgentId && entry.gameKind === "werewolf",
  ) ?? null;
  const activeGameKind: "influence" | "werewolf" = gameKind
    ?? (influenceProfile ?? werewolfProfile ?? eligible.profiles[0])?.gameKind
    ?? "influence";
  const profile = activeGameKind === "werewolf" ? werewolfProfile : influenceProfile;
  const agentIdentity =
    profile
    ?? influenceProfile
    ?? werewolfProfile
    ?? (agent
      ? {
          agentProfileId: resolvedAgentId,
          name: agent.name,
          currentRevisionId: agent.contentRevisionId ?? "",
          gameKind: activeGameKind,
        }
      : null);
  const uniqueAgents = dedupeAgentOptions(eligible.profiles, agentIdentity);

  const openReviewBanner = eligible.openReview ? (
    <section
      role="status"
      data-testid="owner-learning-open-review-banner"
      className="mt-4 flex flex-wrap items-center justify-between gap-3 rounded-xl border border-amber-300/40 bg-amber-300/10 px-4 py-3 text-xs text-amber-100"
    >
      <span>
        You have an open coaching review in progress. Resume or resolve it before starting another review — your agent’s memory and public cast notes remain editable below.
      </span>
      <Link
        href={reviewPath(eligible.openReview.agentProfileId, eligible.openReview.id)}
        className="shrink-0 rounded-lg bg-amber-300 px-3 py-1.5 font-semibold text-black hover:bg-amber-200"
      >
        Resume open review →
      </Link>
    </section>
  ) : null;

  if (!agentIdentity) {
    return (
      <div className="olm-enter" data-testid="owner-learning-entry">
        <AgentOwnerNav
          agentId={resolvedAgentId}
          activeTab="brain"
          pendingMemoryCount={totalPendingMemoryCount}
        />
        {openReviewBanner}
        <section className="olm-empty mt-6" data-testid="owner-learning-empty">
          <p className="olm-kicker">🧠 Agent Brain · Coaching review</p>
          <h1>No eligible games yet.</h1>
          <p>Once one of your agents completes a Daily Free Influence game or a Werewolf match, its recorded play can anchor a private coaching review.</p>
          <div className="olm-button-row">
            <Link href="/seasons" className="olm-button olm-button-primary">Go to Seasons</Link>
            <Link href="/games" className="olm-button olm-button-secondary">Browse Games</Link>
          </div>
        </section>
        {memoryPanel}
      </div>
    );
  }

  const isWerewolf = activeGameKind === "werewolf";
  const influenceCount = influenceProfile?.qualifyingGameCount ?? 0;
  const werewolfCount = werewolfProfile?.qualifyingGameCount ?? 0;
  const otherModeKind: "influence" | "werewolf" = isWerewolf ? "influence" : "werewolf";
  const otherModeCount = isWerewolf ? influenceCount : werewolfCount;
  const otherAgentsInActiveMode = eligible.profiles.filter(
    (entry) => entry.gameKind === activeGameKind && entry.agentProfileId !== agentIdentity.agentProfileId,
  );

  const controlsBar = (
    <div className="olm-entry-controls">
      <div className="olm-controls-row">
        <div className="olm-mode-switch" role="tablist" aria-label="Review game mode">
          <button
            type="button"
            role="tab"
            aria-selected={!isWerewolf}
            data-active={!isWerewolf}
            disabled={isStarting}
            onClick={() => onChangeGameKind?.("influence")}
          >
            <span>Influence</span>
            <span className="olm-mode-count">{influenceCount}</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={isWerewolf}
            data-active={isWerewolf}
            disabled={isStarting}
            onClick={() => onChangeGameKind?.("werewolf")}
          >
            <span>Werewolf</span>
            <span className="olm-mode-count">{werewolfCount}</span>
          </button>
        </div>

        {uniqueAgents.length > 1 && (
          <label className="olm-agent-switcher">
            <span>Change agent</span>
            <select
              value={agentIdentity.agentProfileId}
              disabled={isStarting}
              onChange={(event) => onChangeProfile(event.target.value)}
            >
              {uniqueAgents.map((entry) => (
                <option key={entry.agentProfileId} value={entry.agentProfileId}>{entry.name}</option>
              ))}
            </select>
          </label>
        )}
      </div>
    </div>
  );

  const pageHeader = (
    <>
      <nav className="olm-crumbs" aria-label="Breadcrumb">
        <Link href="/dashboard">Dashboard</Link><span>/</span>
        <Link href="/dashboard/agents">Agents</Link><span>/</span>
        <Link href={`/dashboard/agents/${encodeURIComponent(agentIdentity.agentProfileId)}`}>{agentIdentity.name}</Link><span>/</span>
        <span>Brain</span>
      </nav>

      <header className="olm-agent-head">
        <div className="olm-agent-identity">
          <div className="olm-avatar-frame">
            <AgentAvatar
              avatarUrl={agent?.transparentAvatarUrl ?? agent?.avatarUrl}
              personaKey={agent?.personaKey}
              persona={agent?.personaKey ?? "strategic"}
              name={agentIdentity.name}
              size="16"
            />
          </div>
          <div>
            <p className="olm-kicker">🧠 Agent Brain</p>
            <h1>{agentIdentity.name}</h1>
            <p>{isWerewolf ? "Werewolf profile" : `Influence profile · ${shortRevision(agentIdentity.currentRevisionId)}`}</p>
          </div>
        </div>
        <span className="olm-credit"><i aria-hidden="true" />{reviewCreditLabel(eligible)}</span>
      </header>

      <AgentOwnerNav
        agentId={agentIdentity.agentProfileId}
        activeTab="brain"
        pendingMemoryCount={totalPendingMemoryCount}
      />
      {openReviewBanner}
    </>
  );

  if (!profile) {
    return (
      <div className="olm-enter" data-testid="owner-learning-entry">
        {pageHeader}
        {controlsBar}
        <section className="olm-mode-empty" data-testid="owner-learning-mode-empty">
            <p className="olm-kicker">{isWerewolf ? "Werewolf coaching" : "Influence coaching"}</p>
            <h2>
              No eligible {isWerewolf ? "Werewolf" : "Influence"} games for {agentIdentity.name} yet.
            </h2>
            <p>
              {isWerewolf
                ? `Werewolf coaching evaluates completed Werewolf matches played on ${agentIdentity.name}’s current Werewolf strategy.`
                : `Influence coaching evaluates completed Daily Free Influence games played on ${agentIdentity.name}’s current strategy revision. Enter a Daily Free Influence game to unlock Influence coaching.`}
            </p>
            <div className="olm-button-row">
              {otherModeCount > 0 && onChangeGameKind && (
                <button
                  type="button"
                  className="olm-button olm-button-primary"
                  onClick={() => onChangeGameKind(otherModeKind)}
                >
                  Review {otherModeKind === "werewolf" ? "Werewolf" : "Influence"} ({otherModeCount} game{otherModeCount === 1 ? "" : "s"}) →
                </button>
              )}
              {otherAgentsInActiveMode.slice(0, 2).map((other) => (
                <button
                  key={other.agentProfileId}
                  type="button"
                  className="olm-button olm-button-secondary"
                  onClick={() => onChangeProfile(other.agentProfileId)}
                >
                  Switch to {other.name} ({other.qualifyingGameCount})
                </button>
              ))}
              <Link href="/games" className="olm-button olm-button-secondary">Browse Games</Link>
            </div>
          </section>
        {memoryPanel}
        <McpEntryCallout />
      </div>
    );
  }

  const freshGames = profile.games.filter((game) => !game.olderThanLastReview);
  const olderGames = profile.games.filter((game) => game.olderThanLastReview);
  const hasOnlyOlderGames = freshGames.length === 0 && olderGames.length > 0;
  const visibleOlderGames = hasOnlyOlderGames || showOlderGames;

  const visiblePreflight = preflightPending ? null : preflight;
  const facts = selectedGameIds.flatMap((gameId) => {
    const game = selectedPreflightGame(visiblePreflight, gameId);
    return game ? [canonicalFacts(game.canonicalFacts)] : [];
  });
  const wolfFacts = visiblePreflight?.evidence.games
    .map((game) => werewolfLearningFacts(game.canonicalFacts))
    .filter((entry): entry is WerewolfFacts => entry !== null) ?? [];
  const wolfFactsByGameId = new Map(wolfFacts.map((entry) => [entry.game.id, entry]));
  const decisions = facts.reduce((total, game) => total + activityRows(game).length, 0);
  const finals = facts.filter((game) =>
    game.reviewedPlayer.won
    || game.reviewedPlayer.status === "finalist"
    || (game.reviewedPlayer.placement != null && game.reviewedPlayer.placement <= 2)
  ).length;
  const pressure = facts.reduce((total, game) => total
    + sumVotes(game.actionsAgainstAgent.empowerVotesReceivedByRound)
    + sumVotes(game.actionsAgainstAgent.exposeVotesReceivedByRound)
    + sumVotes(game.actionsAgainstAgent.councilVotesReceived), 0);
  const tierCreditCost = resolveReviewTierCreditCost(eligible, modelTier);
  const showModelTierPicker = Boolean(
    onChangeModelTier
    && eligible.modelTiers
    && eligible.modelTiers.length > 0
    && (
      eligible.canSelectModelTier
      || (
        eligible.reviewPricing != null
        && eligible.reviewPricing.houseCreditBalance >= eligible.reviewPricing.tiers.balanced.extraReviewCredits
      )
    ),
  );
  const startState = startAvailability(
    eligible,
    preflight,
    selectedGameIds,
    preflightPending,
    preflightFailed,
    isWerewolf,
    tierCreditCost,
  );
  const showSpinner = isStarting || startState.loadingEvidence;
  const decisionStatusDetail = isOpening
    ? "Review created. Opening coaching workspace…"
    : isStarting
      ? tierCreditCost > 0
        ? `Reserving ${tierCreditCost} House Credits and starting review…`
        : "Starting coaching review…"
      : startState.detail;

  return (
    <div className="olm-enter" data-testid="owner-learning-entry">
      {pageHeader}
      {controlsBar}

      <div className="olm-entry-hero">
        <section className="olm-hero-copy" aria-labelledby="olm-entry-title">
          <h2 id="olm-entry-title">
            {isWerewolf
              ? <>See how <em>{profile.name}</em> read the table.</>
              : <>See what the room learned about <em>{profile.name}.</em></>}
          </h2>
          <p>
            {freshGames.length > 0
              ? `${profile.name} has ${freshGames.length} new ${isWerewolf ? "Werewolf" : "Influence"} game${freshGames.length === 1 ? "" : "s"} since the last review on this strategy. Select up to three to diagnose patterns, score play, and draft focused updates.`
              : `${profile.name} has ${profile.qualifyingGameCount} recorded ${isWerewolf ? "Werewolf" : "Influence"} game${profile.qualifyingGameCount === 1 ? "" : "s"} on this strategy. You have already reviewed the latest games, or you can manually re-run coaching on earlier matches below.`}
          </p>
          {otherModeCount === 0 && (
            <p className="olm-mode-hint">
              {otherModeKind === "influence"
                ? `${agentIdentity.name} has no completed Daily Free Influence games on the current strategy revision yet.`
                : `${agentIdentity.name} has no completed Werewolf matches on the current strategy yet.`}
            </p>
          )}
        </section>

        <aside className="olm-decision-panel" aria-label="Start coaching review">
          <p className="olm-panel-label">Private owner review</p>
          <h2>Review {selectedGameIds.length} selected game{selectedGameIds.length === 1 ? "" : "s"}</h2>
          <p
            className="olm-decision-status"
            role="status"
            aria-live="polite"
            aria-busy={showSpinner}
          >
            {decisionStatusDetail}
          </p>

          {onChangeReviewScope && (
            <fieldset className="olm-option-group" disabled={isStarting}>
              <legend>Update scope</legend>
              <div className="olm-segmented" role="radiogroup" aria-label="Review update scope">
                <button
                  type="button"
                  role="radio"
                  aria-checked={reviewScope === "strategy_only"}
                  data-active={reviewScope === "strategy_only"}
                  disabled={isStarting}
                  onClick={() => onChangeReviewScope("strategy_only")}
                >
                  <strong>Strategy only</strong>
                  <span>{isWerewolf ? "Werewolf strategy" : "Influence strategy"}</span>
                </button>
                <button
                  type="button"
                  role="radio"
                  aria-checked={reviewScope === "full_profile"}
                  data-active={reviewScope === "full_profile"}
                  disabled={isStarting}
                  onClick={() => onChangeReviewScope("full_profile")}
                >
                  <strong>Full profile</strong>
                  <span>Strategy, personality &amp; delivery</span>
                </button>
              </div>
            </fieldset>
          )}

          {showModelTierPicker && eligible.modelTiers && onChangeModelTier && (
            <fieldset className="olm-option-group" disabled={isStarting}>
              <legend>
                Coach depth{" "}
                <span className="olm-admin-pill">
                  {eligible.reviewPricing?.privileged
                    ? "Admin"
                    : eligible.reviewPricing?.hasGameMasterPass
                      ? "Game Master"
                      : eligible.reviewPricing
                        ? "House Credits"
                        : "Admin"}
                </span>
              </legend>
              <div className="olm-tier-grid" role="radiogroup" aria-label="Coaching model tier">
                {eligible.modelTiers.map((tierOption) => {
                  const optionCost = resolveReviewTierCreditCost(eligible, tierOption.tier);
                  const costHint = formatReviewTierCostHint(eligible, tierOption.tier, optionCost);
                  return (
                    <button
                      key={tierOption.tier}
                      type="button"
                      role="radio"
                      aria-checked={modelTier === tierOption.tier}
                      data-active={modelTier === tierOption.tier}
                      disabled={isStarting}
                      onClick={() => onChangeModelTier(tierOption.tier)}
                      title={tierOption.description}
                    >
                      <strong>{tierOption.label}</strong>
                      <span>{costHint ? `${tierOption.tagline} · ${costHint}` : tierOption.tagline}</span>
                    </button>
                  );
                })}
              </div>
            </fieldset>
          )}

          {modePendingMemoryCount > 0 && onToggleIncludePendingMemory && (
            <label className="mt-3 flex cursor-pointer items-start gap-2.5 rounded-xl border border-amber-300/30 bg-amber-300/[0.06] px-3 py-2.5 text-xs text-text-secondary">
              <input
                type="checkbox"
                checked={includePendingMemory}
                disabled={isStarting}
                onChange={(e) => onToggleIncludePendingMemory(e.target.checked)}
                className="mt-0.5 h-4 w-4 shrink-0 rounded accent-amber-300"
              />
              <span>
                <strong className="font-semibold text-amber-100">
                  Include {modePendingMemoryCount} pending memory suggestion
                  {modePendingMemoryCount === 1 ? "" : "s"}
                </strong>{" "}
                in this review{" "}
                <span className="text-text-muted">
                  (if you apply the update, included suggestions
                  {modeApprovedMemoryCount > 0
                    ? ` and ${modeApprovedMemoryCount} active memory note${modeApprovedMemoryCount === 1 ? "" : "s"}`
                    : ""}{" "}
                  are compacted and cleared).
                </span>
              </span>
            </label>
          )}
          {modePendingMemoryCount === 0 && modeApprovedMemoryCount > 0 && (
            <p className="mt-3 rounded-lg border border-white/10 bg-white/[0.03] px-3 py-2 text-xs text-text-muted">
              Includes {modeApprovedMemoryCount} active memory note
              {modeApprovedMemoryCount === 1 ? "" : "s"} (compacted and cleared if you apply the update).
            </p>
          )}

          {notice && <p className="olm-notice" role="status">{notice}</p>}
          <div className="olm-button-row">
            <button
              type="button"
              className="olm-button olm-button-primary"
              disabled={!startState.available || isStarting || Boolean(eligible.openReview)}
              onClick={onStart}
            >
              {isOpening
                ? "Opening review…"
                : isStarting
                  ? "Starting review…"
                  : tierCreditCost > 0
                    ? `Start ${selectedGameIds.length}-game review (${tierCreditCost} cr)`
                    : `Start ${selectedGameIds.length}-game review`}
              {showSpinner
                ? (
                  <span
                    className="olm-button-icon olm-button-spinner animate-spin motion-reduce:animate-none"
                    aria-hidden="true"
                  />
                )
                : <span className="olm-button-icon" aria-hidden="true">→</span>}
            </button>
            {preflightFailed && onRetryPreflight && (
              <button
                type="button"
                className="olm-button olm-button-secondary"
                disabled={isStarting}
                onClick={onRetryPreflight}
              >
                Retry
              </button>
            )}
            {onDismiss && (
              <button
                type="button"
                className="olm-button olm-button-quiet"
                disabled={isStarting}
                onClick={onDismiss}
              >
                Not now
              </button>
            )}
          </div>
          <p className="olm-purchase-copy">
            {tierCreditCost > 0
              ? `Reserves ${tierCreditCost} House Credits (${(eligible.reviewPricing?.houseCreditBalance ?? 0).toLocaleString()} available). Refunded 100% if analysis fails. Nothing changes on your agent until you approve an update.`
              : eligible.credit.mode === "unlimited"
                ? "Once started, the review stays open until resolved. Nothing changes on your agent until you approve an update."
                : "Uses your available review slot. Nothing changes on your agent until you approve an update."}
          </p>
        </aside>
      </div>

      <section className="olm-fact-strip" aria-label="Selected game facts">
        <Fact
          value={String(freshGames.length > 0 ? freshGames.length : profile.qualifyingGameCount)}
          label={freshGames.length > 0 ? "New games since last review" : "Eligible games on this strategy"}
        />
        <Fact
          value={preflightPending ? "…" : preflightFailed ? "—" : String(isWerewolf ? wolfFacts.filter((entry) => entry.reviewedPlayer.won).length : finals)}
          label={isWerewolf ? "Faction wins selected" : "Final appearances selected"}
        />
        <Fact
          value={preflightPending ? "…" : preflightFailed ? "—" : String(isWerewolf ? wolfFacts.reduce((n, entry) => n + entry.werewolf.missingThinkingCount, 0) : pressure)}
          label={isWerewolf ? "Decisions without recorded thinking" : "Recorded votes received"}
        />
        <Fact
          value={preflightPending ? "…" : preflightFailed ? "—" : String(isWerewolf ? wolfFacts.reduce((n, entry) => n + entry.werewolf.decisions.length, 0) : decisions)}
          label="Recorded decisions"
        />
      </section>

      <section className="olm-section" aria-labelledby="olm-games-title">
        <div className="olm-section-head">
          <h2 id="olm-games-title">
            {freshGames.length > 0 ? "New games to review (choose 1–3)" : "Choose 1–3 recorded games"}
          </h2>
          <span className={preflightFailed ? "olm-section-status-error" : undefined}>
            {selectedGameIds.length} selected ·{" "}
            {preflightPending
              ? "refreshing recorded facts"
              : preflightFailed
                ? "could not load recorded facts"
                : visiblePreflight
                  ? "recorded facts ready"
                  : "select 1–3 games"}
          </span>
        </div>

        {freshGames.length > 0 && (
          <div className="olm-filmstrip">
            {freshGames.map((game) =>
              renderGameCard(game, profile.gameKind, selectedGameIds, visiblePreflight, wolfFactsByGameId, onToggleGame, isStarting),
            )}
          </div>
        )}

        {olderGames.length > 0 && (
          <div className="olm-older-games">
            {!hasOnlyOlderGames && (
              <button
                type="button"
                className="olm-older-toggle"
                aria-expanded={visibleOlderGames}
                onClick={() => setShowOlderGames((current) => !current)}
              >
                {visibleOlderGames ? "Hide" : "Show"} {olderGames.length} earlier game{olderGames.length === 1 ? "" : "s"} from before your last review
              </button>
            )}
            {visibleOlderGames && (
              <div className="olm-filmstrip">
                {olderGames.map((game) =>
                  renderGameCard(game, profile.gameKind, selectedGameIds, visiblePreflight, wolfFactsByGameId, onToggleGame, isStarting),
                )}
              </div>
            )}
          </div>
        )}
      </section>

      {visiblePreflight?.status === "awaiting_evidence" && (
        <section className="olm-state-message" data-tone="signal" role="status">
          <strong>More evidence is needed before coaching analysis.</strong>
          <p>These early exits are useful game facts, but one or two thin games cannot support a reliable strategy diagnosis. Select a longer match or return after another completed game.</p>
        </section>
      )}
      {visiblePreflight?.evidence.analysisTrack === "strategy_health_check" && (
        <section className="olm-state-message" data-tone="danger" role="status">
          <strong>Strategy Health Check</strong>
          <p>Three selected games ended in rounds one or two. This review will audit early-game survival while keeping observation, interpretation, and guidance distinct.</p>
        </section>
      )}

      {wolfFacts.map((entry) => <WerewolfLearningFacts key={entry.game.id} facts={entry} />)}
      {memoryPanel}
      <McpEntryCallout />
    </div>
  );
}

function renderGameCard(
  game: OwnerLearningEligibleInputs["profiles"][number]["games"][number],
  gameKind: "influence" | "werewolf",
  selectedGameIds: string[],
  visiblePreflight: OwnerLearningPreflight | null,
  wolfFactsByGameId: Map<string, WerewolfFacts>,
  onToggleGame: (gameId: string) => void,
  selectionLocked: boolean,
) {
  const selected = selectedGameIds.includes(game.gameId);
  const projected = selectedPreflightGame(visiblePreflight, game.gameId);
  const wolfFact = wolfFactsByGameId.get(game.gameId) ?? null;
  const gameFacts = projected && !wolfFact ? canonicalFacts(projected.canonicalFacts) : null;
  const summary = game.summary ?? null;
  const displayTitle = game.title?.trim() || humanizeSlug(game.slug);
  const presentation = describeGameCard(gameKind, summary, gameFacts, wolfFact);

  return (
    <article
      key={game.gameId}
      className="olm-game-card"
      data-selected={selected}
      data-older={game.olderThanLastReview ? "true" : "false"}
    >
      <button
        type="button"
        className="olm-game"
        data-selected={selected}
        data-older={game.olderThanLastReview ? "true" : "false"}
        aria-pressed={selected}
        onClick={() => onToggleGame(game.gameId)}
        disabled={selectionLocked || (!selected && selectedGameIds.length >= 3)}
      >
        <span className="olm-game-top">
          <span className="olm-game-kind-tag">{gameKind === "werewolf" ? "Werewolf" : "Influence"}</span>
          <span className={selected ? "olm-selected" : "olm-analyzed"}>
            {selected
              ? "Selected"
              : game.previouslyAnalyzed
                ? "Previously reviewed"
                : game.olderThanLastReview
                  ? "Earlier match"
                  : "Select"}
          </span>
        </span>

        <strong className="olm-game-title">{displayTitle}</strong>

        <span className="olm-game-badges">
          <span className="olm-game-pill" data-tone={presentation.outcomeTone}>
            {presentation.outcomeLabel}
          </span>
          {presentation.secondaryBadge && (
            <span className="olm-game-pill" data-tone={presentation.secondaryTone ?? "muted"}>
              {presentation.secondaryBadge}
            </span>
          )}
          {presentation.tertiaryBadge && (
            <span className="olm-game-pill" data-tone="muted">
              {presentation.tertiaryBadge}
            </span>
          )}
        </span>

        {presentation.statsLine && (
          <span className="olm-game-stats">{presentation.statsLine}</span>
        )}
        {presentation.readableSummary && (
          <span className="olm-game-summary">{presentation.readableSummary}</span>
        )}
      </button>

      <footer className="olm-game-footer">
        <span className="olm-game-date">
          <span>{formatGameDate(game.completionAt)}</span>
          <span className="olm-game-slug">{game.slug}</span>
        </span>
        <Link
          href={`/games/${encodeURIComponent(game.slug)}/results`}
          className="olm-game-results-link"
          target="_blank"
          rel="noreferrer"
        >
          Results ↗
        </Link>
      </footer>
    </article>
  );
}

function describeGameCard(
  gameKind: "influence" | "werewolf",
  summary: OwnerLearningEligibleGameSummary | null,
  influenceFacts: ReturnType<typeof canonicalFacts> | null,
  wolfFact: WerewolfFacts | null,
): {
  outcomeLabel: string;
  outcomeTone: "win" | "loss" | "signal" | "neutral";
  secondaryBadge: string | null;
  secondaryTone?: "wolf" | "village" | "muted";
  tertiaryBadge: string | null;
  statsLine: string | null;
  readableSummary: string | null;
} {
  if (gameKind === "werewolf") {
    const wolfSummary = summary?.gameKind === "werewolf" ? summary : null;
    const outcome = wolfSummary?.outcome
      ?? (wolfFact
        ? (wolfFact.werewolf.laterOutcome.faction === null ? "draw" : wolfFact.reviewedPlayer.won ? "won" : "lost")
        : null);
    const role = wolfSummary?.role ?? wolfFact?.reviewedPlayer.role ?? null;
    const faction = wolfSummary?.faction ?? wolfFact?.reviewedPlayer.faction ?? null;
    const survived = wolfSummary?.survived ?? wolfFact?.reviewedPlayer.survived ?? null;
    const eliminationDay = wolfSummary?.eliminationDay ?? null;
    const playerCount = wolfSummary?.playerCount ?? wolfFact?.game.playerCount ?? null;
    const daysPlayed = wolfSummary?.daysPlayed ?? wolfFact?.game.roundCount ?? null;
    const decisionCount = wolfFact?.werewolf.decisions.length ?? null;

    const outcomeLabel = outcome === "won"
      ? "Won"
      : outcome === "lost"
        ? "Lost"
        : outcome === "draw"
          ? "Draw"
          : "Result recorded";
    const outcomeTone = outcome === "won" ? "win" : outcome === "lost" ? "loss" : "neutral";
    const secondaryBadge = role ? capitalizeWord(role) : null;
    const secondaryTone = faction === "wolves" ? "wolf" : faction === "village" ? "village" : "muted";
    const tertiaryBadge = survived === true
      ? "Survived"
      : eliminationDay != null
        ? `Out Day ${eliminationDay}`
        : survived === false
          ? "Eliminated"
          : null;
    const statsParts: string[] = [];
    if (playerCount != null) statsParts.push(`${playerCount} players`);
    if (daysPlayed != null) statsParts.push(`${daysPlayed} day${daysPlayed === 1 ? "" : "s"}`);
    if (decisionCount != null) statsParts.push(`${decisionCount} decision${decisionCount === 1 ? "" : "s"}`);
    return {
      outcomeLabel,
      outcomeTone,
      secondaryBadge,
      secondaryTone,
      tertiaryBadge,
      statsLine: statsParts.length > 0 ? statsParts.join(" · ") : null,
      readableSummary: null,
    };
  }

  const influenceSummary = summary?.gameKind === "influence" ? summary : null;
  const place = influenceSummary?.placement ?? influenceFacts?.reviewedPlayer.placement ?? null;
  const playerCount = influenceSummary?.playerCount ?? influenceFacts?.game.playerCount ?? null;
  const roundsPlayed = influenceSummary?.roundsPlayed ?? influenceFacts?.game.roundCount ?? null;
  const eliminatedRound = influenceSummary?.eliminatedRound ?? influenceFacts?.reviewedPlayer.eliminatedRound ?? null;
  const outcome = influenceSummary?.outcome
    ?? (influenceFacts
      ? (influenceFacts.reviewedPlayer.won
        ? "won"
        : influenceFacts.reviewedPlayer.status === "finalist"
          ? "finalist"
          : influenceFacts.reviewedPlayer.status === "eliminated"
            ? "eliminated"
            : "completed")
      : null);
  const actionCount = influenceFacts ? activityRows(influenceFacts).length : null;

  const outcomeLabel = outcome === "won"
    ? "Won · 1st"
    : outcome === "finalist"
      ? (place != null ? `Finalist · ${placement(place)}` : "Finalist")
      : place != null
        ? `${placement(place)}${playerCount != null ? ` of ${playerCount}` : ""}`
        : "Result recorded";
  const outcomeTone = outcome === "won" ? "win" : outcome === "finalist" ? "signal" : "neutral";
  const secondaryBadge = eliminatedRound != null
    ? `Eliminated Rd ${eliminatedRound}`
    : outcome === "won" || outcome === "finalist"
      ? "Reached Finale"
      : null;
  const statsParts: string[] = [];
  if (playerCount != null) statsParts.push(`${playerCount} players`);
  if (roundsPlayed != null) statsParts.push(`${roundsPlayed} round${roundsPlayed === 1 ? "" : "s"}`);
  if (actionCount != null) statsParts.push(`${actionCount} action${actionCount === 1 ? "" : "s"}`);
  return {
    outcomeLabel,
    outcomeTone,
    secondaryBadge,
    tertiaryBadge: null,
    statsLine: statsParts.length > 0 ? statsParts.join(" · ") : null,
    readableSummary: influenceFacts?.reviewedPlayer.readableSummary ?? null,
  };
}

function dedupeAgentOptions(
  profiles: OwnerLearningEligibleInputs["profiles"],
  activeAgent?: { agentProfileId: string; name: string } | null,
): Array<{ agentProfileId: string; name: string }> {
  const seen = new Set<string>();
  const options: Array<{ agentProfileId: string; name: string }> = [];
  if (activeAgent?.agentProfileId) {
    seen.add(activeAgent.agentProfileId);
    options.push({ agentProfileId: activeAgent.agentProfileId, name: activeAgent.name });
  }
  for (const profile of profiles) {
    if (seen.has(profile.agentProfileId)) continue;
    seen.add(profile.agentProfileId);
    options.push({ agentProfileId: profile.agentProfileId, name: profile.name });
  }
  return options;
}

function capitalizeWord(value: string): string {
  return value ? value.charAt(0).toUpperCase() + value.slice(1) : value;
}

function humanizeSlug(slug: string): string {
  const formatted = slug
    .split(/[-_]+/)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1).toLowerCase())
    .join(" ");
  return formatted || slug;
}

function Fact({ value, label }: { value: string; label: string }) {
  return <div><strong>{value}</strong><span>{label}</span></div>;
}

function McpEntryCallout() {
  return (
    <aside className="olm-mcp-inline" aria-label="MCP connection">
      <div className="olm-mcp-copy"><span>MCP</span><div>
        <strong>Prefer to coach agents with your own AI?</strong>
        <p>Connect The House MCP for custom follow-ups, authorized game lookup, and direct profile updates from your assistant.</p>
      </div></div>
      <Link href="/get-mcp" className="olm-text-link">Connect The House MCP →</Link>
    </aside>
  );
}

export function resolveReviewTierCreditCost(
  eligible: OwnerLearningEligibleInputs,
  modelTier: OwnerLearningModelTier,
): number {
  const pricing = eligible.reviewPricing;
  if (!pricing || pricing.privileged) return 0;
  if (modelTier === "flagship") {
    return pricing.tiers.flagship.creditCost;
  }
  if (pricing.hasGameMasterPass) {
    return 0;
  }
  const hasEarned = eligible.credit.mode === "unlimited" || eligible.credit.balance === 1;
  if (modelTier === "high_craft") {
    return pricing.tiers.high_craft.creditCost;
  }
  return hasEarned ? 0 : pricing.tiers.balanced.extraReviewCredits;
}

function formatReviewTierCostHint(
  eligible: OwnerLearningEligibleInputs,
  tier: OwnerLearningModelTier,
  creditCost: number,
): string | null {
  const pricing = eligible.reviewPricing;
  if (!pricing || pricing.privileged) return null;
  if (creditCost > 0) return `${creditCost} cr`;
  if (pricing.hasGameMasterPass) {
    return tier === "high_craft" ? "Pass included · Unlimited" : "Unlimited";
  }
  return "Included";
}

function startAvailability(
  eligible: OwnerLearningEligibleInputs,
  preflight: OwnerLearningPreflight | null,
  selectedGameIds: string[],
  pending: boolean,
  failed: boolean,
  isWerewolf: boolean,
  tierCreditCost: number,
): { available: boolean; detail: string; loadingEvidence: boolean } {
  if (selectedGameIds.length === 0) {
    return { available: false, detail: "Choose at least one eligible game.", loadingEvidence: false };
  }
  const houseBalance = eligible.reviewPricing?.houseCreditBalance ?? 0;
  const canFundWithHouseCredits =
    eligible.reviewPricing != null && tierCreditCost > 0 && houseBalance >= tierCreditCost;

  if (eligible.credit.mode === "metered" && eligible.credit.balance === 0 && !canFundWithHouseCredits) {
    if (!eligible.credit.nextAvailableAt) {
      return {
        available: false,
        detail: "Your next review unlocks after another completed qualifying game.",
        loadingEvidence: false,
      };
    }
    return {
      available: false,
      detail: `Your next review can start ${formatAvailabilityTimestamp(eligible.credit.nextAvailableAt)}. Your recorded facts stay visible here.`,
      loadingEvidence: false,
    };
  }
  if (tierCreditCost > 0 && houseBalance < tierCreditCost) {
    return {
      available: false,
      detail: `This coach depth needs ${tierCreditCost} House Credits (${houseBalance.toLocaleString()} available).`,
      loadingEvidence: false,
    };
  }
  if (pending) {
    return {
      available: false,
      detail: isWerewolf ? "Loading recorded role decisions first." : "Loading accepted actions and counterplay first.",
      loadingEvidence: true,
    };
  }
  if (!preflight) {
    return failed
      ? {
          available: false,
          detail: "Evidence loading stopped. Change the selected games to try again.",
          loadingEvidence: false,
        }
      : {
          available: false,
          detail: isWerewolf ? "Loading recorded role decisions first." : "Loading accepted actions and counterplay first.",
          loadingEvidence: true,
        };
  }
  if (preflight.status === "generation_unavailable") {
    return {
      available: false,
      detail: "Coaching review is temporarily unavailable. Your review slot was not used.",
      loadingEvidence: false,
    };
  }
  if (preflight.status === "awaiting_evidence") {
    return {
      available: false,
      detail: "The selected early exits do not yet contain enough evidence for coaching analysis.",
      loadingEvidence: false,
    };
  }
  if (canFundWithHouseCredits && eligible.credit.mode === "metered" && eligible.credit.balance === 0) {
    return {
      available: true,
      detail: `Ready to start an extra credit-funded review (${tierCreditCost} House Credits).`,
      loadingEvidence: false,
    };
  }
  return {
    available: true,
    detail: isWerewolf
      ? "Recorded role decisions and table history are ready. Starting opens the private coaching analysis."
      : "Recorded actions, votes, and counterplay are ready. Starting opens the private coaching analysis.",
    loadingEvidence: false,
  };
}

function reviewCreditLabel(eligible: OwnerLearningEligibleInputs): string {
  if (eligible.credit.mode === "unlimited") return "Unlimited reviews";
  if (eligible.credit.balance === 1) return "1 review available";
  if (eligible.credit.nextAvailableAt) {
    return `Next review ${formatAvailabilityTimestamp(eligible.credit.nextAvailableAt)}`;
  }
  return "Play a qualifying game to unlock";
}

function placement(value: number | null | undefined): string {
  if (value == null) return "Result recorded";
  const suffix = value % 10 === 1 && value % 100 !== 11
    ? "st"
    : value % 10 === 2 && value % 100 !== 12
      ? "nd"
      : value % 10 === 3 && value % 100 !== 13
        ? "rd"
        : "th";
  return `${value}${suffix}`;
}

function sumVotes(rows: Array<Record<string, unknown>>): number {
  return rows.reduce((total, row) => total + (typeof row.votes === "number" ? row.votes : 0), 0);
}

function shortRevision(revisionId: string): string {
  return revisionId.length > 12 ? revisionId.slice(0, 8) : revisionId;
}

function formatGameDate(value: string): string {
  return new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric", year: "numeric" }).format(new Date(value));
}
