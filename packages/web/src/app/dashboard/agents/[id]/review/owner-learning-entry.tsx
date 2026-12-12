"use client";

import { useState } from "react";
import Link from "next/link";
import { WerewolfLearningFacts, werewolfLearningFacts } from "./werewolf-learning-facts";
import { AgentAvatar } from "@/components/agent-avatar";
import type {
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
  selectedPreflightGame,
} from "./owner-learning-model";

interface OwnerLearningEntryViewProps {
  eligible: OwnerLearningEligibleInputs;
  agent: SavedAgent | null;
  selectedProfileId: string;
  selectedGameIds: string[];
  reviewScope?: OwnerLearningReviewScope;
  modelTier?: OwnerLearningModelTier;
  preflight: OwnerLearningPreflight | null;
  preflightPending: boolean;
  preflightFailed: boolean;
  startPending: boolean;
  notice: string | null;
  onChangeProfile: (profileId: string) => void;
  onToggleGame: (gameId: string) => void;
  onChangeReviewScope?: (scope: OwnerLearningReviewScope) => void;
  onChangeModelTier?: (tier: OwnerLearningModelTier) => void;
  onStart: () => void;
  onDismiss?: () => void;
}

export function OwnerLearningEntryView({
  eligible,
  agent,
  selectedProfileId,
  selectedGameIds,
  reviewScope = "strategy_only",
  modelTier = "balanced",
  preflight,
  preflightPending,
  preflightFailed,
  startPending,
  notice,
  onChangeProfile,
  onToggleGame,
  onChangeReviewScope,
  onChangeModelTier,
  onStart,
  onDismiss,
}: OwnerLearningEntryViewProps) {
  const [showOlderGames, setShowOlderGames] = useState(false);

  const profile = eligible.profiles.find((entry) => entry.agentProfileId === selectedProfileId)
    ?? eligible.profiles[0]
    ?? null;
  if (!profile) {
    return (
      <section className="olm-empty" data-testid="owner-learning-empty">
        <p className="olm-kicker">Coaching review</p>
        <h1>No eligible games yet.</h1>
        <p>Once one of your agents completes a Daily Free Influence game or a Werewolf match, its recorded play can anchor a private coaching review.</p>
        <div className="olm-button-row">
          <Link href="/seasons" className="olm-button olm-button-primary">Go to Seasons</Link>
          <Link href="/games" className="olm-button olm-button-secondary">Browse Games</Link>
        </div>
      </section>
    );
  }

  const isWerewolf = profile.gameKind === "werewolf";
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
    .filter((entry) => entry !== null) ?? [];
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
  const startState = startAvailability(
    eligible,
    preflight,
    selectedGameIds,
    preflightPending,
    preflightFailed,
    isWerewolf,
  );
  const showSpinner = startPending || startState.loadingEvidence;

  return (
    <div className="olm-enter" data-testid="owner-learning-entry">
      <nav className="olm-crumbs" aria-label="Breadcrumb">
        <Link href="/dashboard">Dashboard</Link><span>/</span>
        <Link href="/dashboard/agents">Agents</Link><span>/</span>
        <Link href={`/dashboard/agents/${encodeURIComponent(profile.agentProfileId)}`}>{profile.name}</Link><span>/</span>
        <span>Review</span>
      </nav>

      <header className="olm-agent-head">
        <div className="olm-agent-identity">
          <div className="olm-avatar-frame">
            <AgentAvatar
              avatarUrl={agent?.avatarUrl}
              personaKey={agent?.personaKey}
              persona={agent?.personaKey ?? "strategic"}
              name={profile.name}
              size="16"
            />
          </div>
          <div>
            <p className="olm-kicker">Coaching review</p>
            <h1>{profile.name}</h1>
            <p>{isWerewolf ? "Werewolf profile" : `Influence profile · ${shortRevision(profile.currentRevisionId)}`}</p>
          </div>
        </div>
        <span className="olm-credit"><i aria-hidden="true" />{reviewCreditLabel(eligible)}</span>
      </header>

      <div className="olm-entry-hero">
        <section className="olm-hero-copy" aria-labelledby="olm-entry-title">
          <h2 id="olm-entry-title">
            {isWerewolf
              ? <>See how <em>{profile.name}</em> read the table.</>
              : <>See what the room learned about <em>{profile.name}.</em></>}
          </h2>
          <p>
            {freshGames.length > 0
              ? `${profile.name} has ${freshGames.length} new game${freshGames.length === 1 ? "" : "s"} since the last review on this strategy. Select up to three to diagnose patterns, score play, and draft focused updates.`
              : `${profile.name} has ${profile.qualifyingGameCount} recorded game${profile.qualifyingGameCount === 1 ? "" : "s"} on this strategy. You have already reviewed the latest games, or you can manually re-run coaching on earlier matches below.`}
          </p>
          {eligible.profiles.length > 1 && (
            <label className="olm-agent-switcher">
              <span>Change agent</span>
              <select value={profile.agentProfileId} onChange={(event) => onChangeProfile(event.target.value)}>
                {eligible.profiles.map((entry) => (
                  <option key={entry.agentProfileId} value={entry.agentProfileId}>{entry.name}</option>
                ))}
              </select>
            </label>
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
            {startState.detail}
          </p>

          {onChangeReviewScope && (
            <fieldset className="olm-option-group">
              <legend>Update scope</legend>
              <div className="olm-segmented" role="radiogroup" aria-label="Review update scope">
                <button
                  type="button"
                  role="radio"
                  aria-checked={reviewScope === "strategy_only"}
                  data-active={reviewScope === "strategy_only"}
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
                  onClick={() => onChangeReviewScope("full_profile")}
                >
                  <strong>Full profile</strong>
                  <span>Strategy, personality &amp; delivery</span>
                </button>
              </div>
            </fieldset>
          )}

          {eligible.canSelectModelTier && eligible.modelTiers && eligible.modelTiers.length > 0 && onChangeModelTier && (
            <fieldset className="olm-option-group">
              <legend>
                Coach depth <span className="olm-admin-pill">Admin</span>
              </legend>
              <div className="olm-tier-grid" role="radiogroup" aria-label="Coaching model tier">
                {eligible.modelTiers.map((tierOption) => (
                  <button
                    key={tierOption.tier}
                    type="button"
                    role="radio"
                    aria-checked={modelTier === tierOption.tier}
                    data-active={modelTier === tierOption.tier}
                    onClick={() => onChangeModelTier(tierOption.tier)}
                    title={tierOption.description}
                  >
                    <strong>{tierOption.label}</strong>
                    <span>{tierOption.tagline}</span>
                  </button>
                ))}
              </div>
            </fieldset>
          )}

          {notice && <p className="olm-notice" role="status">{notice}</p>}
          <div className="olm-button-row">
            <button
              type="button"
              className="olm-button olm-button-primary"
              disabled={!startState.available || startPending}
              onClick={onStart}
            >
              {startPending
                ? "Starting review…"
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
            {onDismiss && (
              <button type="button" className="olm-button olm-button-quiet" onClick={onDismiss}>Not now</button>
            )}
          </div>
          <p className="olm-purchase-copy">
            {eligible.credit.mode === "unlimited"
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
          value={preflightPending ? "…" : String(isWerewolf ? wolfFacts.filter((entry) => entry.reviewedPlayer.won).length : finals)}
          label={isWerewolf ? "Faction wins selected" : "Final appearances selected"}
        />
        <Fact
          value={preflightPending ? "…" : String(isWerewolf ? wolfFacts.reduce((n, entry) => n + entry.werewolf.missingThinkingCount, 0) : pressure)}
          label={isWerewolf ? "Decisions without recorded thinking" : "Recorded votes received"}
        />
        <Fact
          value={preflightPending ? "…" : String(isWerewolf ? wolfFacts.reduce((n, entry) => n + entry.werewolf.decisions.length, 0) : decisions)}
          label="Recorded decisions"
        />
      </section>

      <section className="olm-section" aria-labelledby="olm-games-title">
        <div className="olm-section-head">
          <h2 id="olm-games-title">
            {freshGames.length > 0 ? "New games to review (choose 1–3)" : "Choose 1–3 recorded games"}
          </h2>
          <span>{selectedGameIds.length} selected · {preflightPending ? "refreshing recorded facts" : "recorded facts ready"}</span>
        </div>

        {freshGames.length > 0 && (
          <div className="olm-filmstrip">
            {freshGames.map((game) => renderGameCard(game, selectedGameIds, visiblePreflight, onToggleGame))}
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
                {olderGames.map((game) => renderGameCard(game, selectedGameIds, visiblePreflight, onToggleGame))}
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
      <McpEntryCallout />
    </div>
  );
}

function renderGameCard(
  game: OwnerLearningEligibleInputs["profiles"][number]["games"][number],
  selectedGameIds: string[],
  visiblePreflight: OwnerLearningPreflight | null,
  onToggleGame: (gameId: string) => void,
) {
  const selected = selectedGameIds.includes(game.gameId);
  const projected = selectedPreflightGame(visiblePreflight, game.gameId);
  const gameFacts = projected ? canonicalFacts(projected.canonicalFacts) : null;
  return (
    <button
      type="button"
      key={game.gameId}
      className="olm-game"
      data-selected={selected}
      data-older={game.olderThanLastReview ? "true" : "false"}
      aria-pressed={selected}
      onClick={() => onToggleGame(game.gameId)}
      disabled={!selected && selectedGameIds.length >= 3}
    >
      <span className="olm-game-top">
        <span>{gameFacts?.game.slug ?? game.slug}</span>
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
      <strong>{placement(gameFacts?.reviewedPlayer.placement)}</strong>
      <span className="olm-game-summary">
        {gameFacts?.reviewedPlayer.readableSummary ?? formatGameDate(game.completionAt)}
      </span>
    </button>
  );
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

function startAvailability(
  eligible: OwnerLearningEligibleInputs,
  preflight: OwnerLearningPreflight | null,
  selectedGameIds: string[],
  pending: boolean,
  failed: boolean,
  isWerewolf: boolean,
): { available: boolean; detail: string; loadingEvidence: boolean } {
  if (selectedGameIds.length === 0) {
    return { available: false, detail: "Choose at least one eligible game.", loadingEvidence: false };
  }
  if (eligible.credit.mode === "metered" && eligible.credit.balance === 0 && !eligible.credit.nextAvailableAt) {
    return {
      available: false,
      detail: "Your next review unlocks after another completed qualifying game.",
      loadingEvidence: false,
    };
  }
  if (eligible.credit.mode === "metered" && eligible.credit.balance === 0 && eligible.credit.nextAvailableAt) {
    return {
      available: false,
      detail: `Your next review can start ${formatAvailabilityTimestamp(eligible.credit.nextAvailableAt)}. Your recorded facts stay visible here.`,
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
