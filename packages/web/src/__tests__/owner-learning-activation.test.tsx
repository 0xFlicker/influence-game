import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import type { OwnerLearningEligibleInputs, OwnerLearningPreflight } from "../lib/api";
import { OwnerLearningActivationView } from "../app/dashboard/agents/[id]/review/owner-learning-activation";
import { OwnerLearningEntryView } from "../app/dashboard/agents/[id]/review/owner-learning-entry";

describe("owner learning activation", () => {
  test("the dashboard can show the eligible agent's existing portrait", () => {
    const html = renderToStaticMarkup(<OwnerLearningActivationView eligible={eligibleFixture()} agents={[{
      id: "agent-1", name: "Atlas", avatarUrl: "/atlas.png", personaKey: "strategic", backstory: null,
      personality: "Patient", strategyStyle: null, gamesPlayed: 1, gamesWon: 0,
      createdAt: "2026-01-01", updatedAt: "2026-01-01",
    }]} />);
    expect(html).toContain('alt="Atlas"');
    expect(html).toContain('/atlas.png');
  });
  test("grades the Daily Free prompt from subtle to prominent", () => {
    const subtle = renderToStaticMarkup(
      <OwnerLearningActivationView eligible={eligibleFixture()} onDismiss={() => undefined} />,
    );
    const prominent = renderToStaticMarkup(
      <OwnerLearningActivationView
        eligible={eligibleFixture({ prompt: { threshold: 3, prominent: true, suppressedByDismissal: false } })}
        onDismiss={() => undefined}
      />,
    );

    expect(subtle).toContain('data-variant="subtle"');
    expect(subtle).toContain("1 review ready");
    expect(subtle).toContain("Inspect the recorded match facts first");
    expect(prominent).toContain('data-variant="prominent"');
    expect(prominent).toContain("Three-game pattern ready");
    expect(prominent).toContain("Review the pattern");
    expect(prominent).not.toContain("2 review credits");
  });

  test("hides the banner completely once dismissed or after a completed review without 3 fresh games", () => {
    const dismissed = renderToStaticMarkup(
      <OwnerLearningActivationView
        eligible={eligibleFixture({
          prompt: { threshold: 3, prominent: true, suppressedByDismissal: true },
        })}
        onDismiss={undefined}
      />,
    );
    const postReviewQuiet = renderToStaticMarkup(
      <OwnerLearningActivationView
        eligible={eligibleFixture({
          profiles: eligibleFixture().profiles.map((profile) => ({
            ...profile,
            freshGameCount: 0,
            recommendedGameIds: [],
            prompt: {
              threshold: null,
              prominent: false,
              suppressedByDismissal: false,
              shouldSurfaceBanner: false,
              hasCompletedReviewOnRevision: true,
              freshGamesUntilNextNudge: 3,
            },
          })),
        })}
      />,
    );

    expect(dismissed).toBe("");
    expect(postReviewQuiet).toBe("");
  });

  test("matches contextGameId by either game UUID or slug for Influence game results", () => {
    const html = renderToStaticMarkup(
      <OwnerLearningActivationView
        eligible={eligibleFixture()}
        contextGameId="game-01"
        onDismiss={() => undefined}
      />,
    );
    expect(html).toContain("Review Atlas");
    expect(html).toContain("Not now");
  });

  test("resumes the owner-wide singleton even from another agent context", () => {
    const html = renderToStaticMarkup(
      <OwnerLearningActivationView
        contextAgentId="agent-2"
        eligible={eligibleFixture({
          openReview: {
            id: "review-1",
            agentProfileId: "agent-1",
            analysisStatus: "running",
            stage: "investigating_moments",
            analysisTrack: "evidence_rich",
          },
        })}
      />,
    );

    expect(html).toContain('data-variant="resume"');
    expect(html).toContain("Return to Atlas");
    expect(html).toContain("One review stays open at a time");
    expect(html).toContain("/dashboard/agents/agent-1/review/review-1");
    expect(html).not.toContain("Start");
  });

  test("shows review scope selector and keeps model tier selector admin-only", () => {
    const standardHtml = renderToStaticMarkup(
      <OwnerLearningEntryView
        eligible={eligibleFixture({ canSelectModelTier: false })}
        agent={null}
        selectedProfileId="agent-1"
        selectedGameIds={["game-1", "game-3"]}
        reviewScope="strategy_only"
        modelTier="balanced"
        preflight={preflightFixture("evidence_rich")}
        preflightPending={false}
        preflightFailed={false}
        startPending={false}
        notice={null}
        onChangeProfile={() => undefined}
        onToggleGame={() => undefined}
        onChangeReviewScope={() => undefined}
        onChangeModelTier={() => undefined}
        onStart={() => undefined}
      />,
    );
    const adminHtml = renderToStaticMarkup(
      <OwnerLearningEntryView
        eligible={eligibleFixture({
          canSelectModelTier: true,
          modelTiers: [
            { tier: "balanced", label: "Balanced", tagline: "Standard coaching", description: "Fast" },
            { tier: "high_craft", label: "High-Craft", tagline: "Sharper synthesis", description: "Deeper" },
            { tier: "flagship", label: "Flagship", tagline: "Maximum depth", description: "Deepest" },
          ],
        })}
        agent={null}
        selectedProfileId="agent-1"
        selectedGameIds={["game-1", "game-3"]}
        reviewScope="full_profile"
        modelTier="high_craft"
        preflight={preflightFixture("evidence_rich")}
        preflightPending={false}
        preflightFailed={false}
        startPending={false}
        notice={null}
        onChangeProfile={() => undefined}
        onToggleGame={() => undefined}
        onChangeReviewScope={() => undefined}
        onChangeModelTier={() => undefined}
        onStart={() => undefined}
      />,
    );

    expect(standardHtml).toContain("Change agent");
    expect(standardHtml).toContain("New games to review (choose 1–3)");
    expect(standardHtml).toContain("Start 2-game review");
    expect(standardHtml).toContain("Previously reviewed");
    expect(standardHtml).toContain("Full profile");
    expect(standardHtml).toContain("Nothing changes on your agent until you approve an update");
    expect(standardHtml).not.toContain("Coach depth");
    expect(standardHtml).not.toContain("custom-game");
    expect(adminHtml).toContain("Coach depth");
    expect(adminHtml).toContain("Balanced");
    expect(adminHtml).toContain("High-Craft");
    expect(adminHtml).toContain("Flagship");

    const passHtml = renderToStaticMarkup(
      <OwnerLearningEntryView
        eligible={eligibleFixture({
          canSelectModelTier: true,
          modelTiers: [
            { tier: "balanced", label: "Balanced", tagline: "Standard coaching", description: "Fast" },
            { tier: "high_craft", label: "High-Craft", tagline: "Sharper synthesis", description: "Deeper" },
            { tier: "flagship", label: "Flagship", tagline: "Maximum depth", description: "Deepest" },
          ],
          reviewPricing: {
            hasGameMasterPass: true,
            privileged: false,
            houseCreditBalance: 1900,
            rollingCooldownHours: 6,
            tiers: {
              balanced: { includedWithEarned: true, extraReviewCredits: 20 },
              high_craft: { includedWithEarned: true, creditCost: 35 },
              flagship: { includedWithEarned: false, creditCost: 75 },
            },
          },
        })}
        agent={null}
        selectedProfileId="agent-1"
        selectedGameIds={["game-1", "game-3"]}
        reviewScope="strategy_only"
        modelTier="flagship"
        preflight={preflightFixture("evidence_rich")}
        preflightPending={false}
        preflightFailed={false}
        startPending={false}
        notice={null}
        onChangeProfile={() => undefined}
        onToggleGame={() => undefined}
        onChangeReviewScope={() => undefined}
        onChangeModelTier={() => undefined}
        onStart={() => undefined}
      />,
    );
    expect(passHtml).toContain("Game Master");
    expect(passHtml).toContain("Pass included");
    expect(passHtml).toContain("75 cr");
    expect(passHtml).toContain("Start 2-game review (75 cr)");
  });

  test("shows evidence-loading activity with stable geometry reservations", () => {
    const loading = renderToStaticMarkup(
      <OwnerLearningEntryView
        eligible={eligibleFixture()}
        agent={null}
        selectedProfileId="agent-1"
        selectedGameIds={["game-1", "game-3"]}
        preflight={null}
        preflightPending
        preflightFailed={false}
        startPending={false}
        notice={null}
        onChangeProfile={() => undefined}
        onToggleGame={() => undefined}
        onStart={() => undefined}
      />,
    );
    const refreshing = renderToStaticMarkup(
      <OwnerLearningEntryView
        eligible={eligibleFixture()}
        agent={null}
        selectedProfileId="agent-1"
        selectedGameIds={["game-1", "game-3"]}
        preflight={preflightFixture("evidence_rich")}
        preflightPending
        preflightFailed={false}
        startPending={false}
        notice={null}
        onChangeProfile={() => undefined}
        onToggleGame={() => undefined}
        onStart={() => undefined}
      />,
    );
    const failed = renderToStaticMarkup(
      <OwnerLearningEntryView
        eligible={eligibleFixture()}
        agent={null}
        selectedProfileId="agent-1"
        selectedGameIds={["game-1", "game-3"]}
        preflight={null}
        preflightPending={false}
        preflightFailed
        startPending={false}
        notice="The selected facts could not be loaded."
        onChangeProfile={() => undefined}
        onToggleGame={() => undefined}
        onStart={() => undefined}
      />,
    );
    const ready = renderToStaticMarkup(
      <OwnerLearningEntryView
        eligible={eligibleFixture()}
        agent={null}
        selectedProfileId="agent-1"
        selectedGameIds={["game-1", "game-3"]}
        preflight={preflightFixture("evidence_rich")}
        preflightPending={false}
        preflightFailed={false}
        startPending={false}
        notice={null}
        onChangeProfile={() => undefined}
        onToggleGame={() => undefined}
        onStart={() => undefined}
      />,
    );
    const css = readFileSync(
      join(import.meta.dir, "../app/dashboard/agents/[id]/review/owner-learning-review.css"),
      "utf8",
    );

    expect(loading).toContain('class="olm-decision-status"');
    expect(ready).toContain('class="olm-decision-status"');
    expect(loading).toContain('aria-busy="true"');
    expect(loading).toContain("olm-button-icon olm-button-spinner animate-spin motion-reduce:animate-none");
    expect(loading).toContain("Loading accepted actions and counterplay first");
    expect(refreshing).toContain('aria-busy="true"');
    expect(refreshing).toContain("olm-button-spinner");
    expect(refreshing).toContain('class="olm-button olm-button-primary" disabled=""');
    expect(refreshing).not.toContain("Placed 1 after four rounds.");
    expect(failed).toContain('aria-busy="false"');
    expect(failed).toContain("Evidence loading stopped. Change the selected games to try again.");
    expect(failed).toContain("could not load recorded facts");
    expect(failed).not.toContain("recorded facts ready");
    expect(failed).not.toContain("olm-button-spinner");
    expect(ready).toContain('aria-busy="false"');
    expect(ready).not.toContain("olm-button-spinner");
    expect(ready).toContain('class="olm-button-icon"');
    expect(css).toContain(".olm-decision-status");
    expect(css).toContain("min-height: 3.16em");
    expect(css).toContain("width: 13px");
    expect(css).toContain("height: 13px");
    expect(css).toContain("flex: 0 0 13px");
    expect(css).toMatch(/@media \(max-width: 620px\)[\s\S]*?\.olm-decision-status \{\s*min-height: 4\.74em;/);
  });

  test("keeps thin evidence free and gives three early exits a health-check frame", () => {
    const awaiting = renderToStaticMarkup(
      <OwnerLearningEntryView
        eligible={eligibleFixture()}
        agent={null}
        selectedProfileId="agent-1"
        selectedGameIds={["game-1"]}
        preflight={preflightFixture("awaiting_evidence")}
        preflightPending={false}
        preflightFailed={false}
        startPending={false}
        notice={null}
        onChangeProfile={() => undefined}
        onToggleGame={() => undefined}
        onStart={() => undefined}
      />,
    );
    const health = renderToStaticMarkup(
      <OwnerLearningEntryView
        eligible={eligibleFixture()}
        agent={null}
        selectedProfileId="agent-1"
        selectedGameIds={["game-1", "game-2", "game-3"]}
        preflight={preflightFixture("strategy_health_check")}
        preflightPending={false}
        preflightFailed={false}
        startPending={false}
        notice={null}
        onChangeProfile={() => undefined}
        onToggleGame={() => undefined}
        onStart={() => undefined}
      />,
    );

    expect(awaiting).toContain("More evidence is needed before coaching analysis");
    expect(awaiting).toContain("cannot support a reliable strategy diagnosis");
    expect(awaiting).toContain("disabled");
    expect(health).toContain("Strategy Health Check");
    expect(health).toContain("observation, interpretation, and guidance distinct");
  });

  test("preserves selected facts when generation or rolling admission is unavailable", () => {
    const generationUnavailable = renderEntry(
      eligibleFixture(),
      preflightFixture("evidence_rich", "generation_unavailable"),
    );
    const rollingLimited = renderEntry(
      eligibleFixture({
        credit: {
          mode: "metered",
          balance: 0,
          nextAvailableAt: "2026-08-05T14:30:00.000Z",
          latestEligibleCompletion: { gameId: "game-3", completionAt: "2026-08-04T12:00:00.000Z" },
          refillCompletion: { gameId: "game-3", completionAt: "2026-08-04T12:00:00.000Z" },
          qualifyingCompletionCount: 3,
        },
      }),
      preflightFixture("evidence_rich"),
    );

    expect(generationUnavailable).toContain("Coaching review is temporarily unavailable");
    expect(generationUnavailable).toContain("Your review slot was not used");
    expect(generationUnavailable).toContain("game-01");
    expect(rollingLimited).toContain("Your next review can start");
    expect(rollingLimited).toContain("Next review");
    expect(rollingLimited).not.toContain("review credit ready");
    expect(rollingLimited).toContain("Your recorded facts stay visible here");
    expect(rollingLimited).toContain("game-01");
  });

  test("presents unlimited access cleanly without exposing internal sysop jargon", () => {
    const eligible = eligibleFixture({
      credit: {
        mode: "unlimited",
        balance: null,
        nextAvailableAt: null,
        latestEligibleCompletion: { gameId: "game-3", completionAt: "2026-08-04T12:00:00.000Z" },
        refillCompletion: null,
        qualifyingCompletionCount: 3,
      },
    });
    const activation = renderToStaticMarkup(
      <OwnerLearningActivationView eligible={eligible} />,
    );
    const entry = renderEntry(eligible, preflightFixture("evidence_rich"));

    expect(activation).toContain("Coaching review ready");
    expect(activation.toLowerCase()).not.toContain("sysop");
    expect(entry).toContain("Unlimited reviews");
    expect(entry.toLowerCase()).not.toContain("sysop");
    expect(entry).not.toContain("disabled");
  });

  test("shows Influence/Werewolf switcher, friendly titles, match stats, and empty-mode explanation", () => {
    const wolfOnlyEligible = eligibleFixture({
      profiles: [{
        gameKind: "werewolf",
        agentProfileId: "agent-wolf",
        name: "Milo Hartwell",
        currentRevisionId: "wolf-rev-1",
        strategyStyle: null,
        qualifyingGameCount: 2,
        freshGameCount: 2,
        games: [
          {
            gameId: "wolf-1",
            slug: "free-olive-flare",
            title: "The Midnight Lantern",
            playerId: "p-1",
            completionAt: "2026-12-05T12:00:00.000Z",
            analyticalRevisionId: "wolf-rev-1",
            transcriptCaptureVersion: 1,
            cognitiveArtifactCaptureVersion: 1,
            previouslyAnalyzed: false,
            summary: {
              gameKind: "werewolf",
              outcome: "won",
              role: "seer",
              faction: "village",
              survived: true,
              playerCount: 8,
              daysPlayed: 3,
              eliminationDay: null,
            },
          },
          {
            gameId: "wolf-2",
            slug: "fast-sage-reef",
            playerId: "p-2",
            completionAt: "2026-10-14T12:00:00.000Z",
            analyticalRevisionId: "wolf-rev-1",
            transcriptCaptureVersion: 1,
            cognitiveArtifactCaptureVersion: 1,
            previouslyAnalyzed: false,
            summary: {
              gameKind: "werewolf",
              outcome: "lost",
              role: "werewolf",
              faction: "wolves",
              survived: false,
              playerCount: 8,
              daysPlayed: 2,
              eliminationDay: 2,
            },
          },
        ],
        recommendedGameIds: ["wolf-1", "wolf-2"],
      }],
      recommendedAgentProfileId: "agent-wolf",
    });

    const wolfHtml = renderToStaticMarkup(
      <OwnerLearningEntryView
        eligible={wolfOnlyEligible}
        gameKind="werewolf"
        agent={null}
        selectedProfileId="agent-wolf"
        selectedGameIds={["wolf-1"]}
        preflight={null}
        preflightPending={false}
        preflightFailed
        startPending={false}
        notice="Request failed (HTTP 500)."
        onChangeGameKind={() => undefined}
        onChangeProfile={() => undefined}
        onToggleGame={() => undefined}
        onRetryPreflight={() => undefined}
        onStart={() => undefined}
      />,
    );

    expect(wolfHtml).toContain("Influence");
    expect(wolfHtml).toContain("Werewolf");
    expect(wolfHtml).toContain("Milo Hartwell has no completed Daily Free Influence games on the current strategy revision yet.");
    expect(wolfHtml).toContain("The Midnight Lantern");
    expect(wolfHtml).toContain("Fast Sage Reef");
    expect(wolfHtml).toContain("Seer");
    expect(wolfHtml).toContain("Survived");
    expect(wolfHtml).toContain("Out Day 2");
    expect(wolfHtml).toContain("8 players · 3 days");
    expect(wolfHtml).toContain("/games/free-olive-flare/results");
    expect(wolfHtml).toContain("could not load recorded facts");
    expect(wolfHtml).toContain("Retry");

    const emptyInfluenceHtml = renderToStaticMarkup(
      <OwnerLearningEntryView
        eligible={wolfOnlyEligible}
        gameKind="influence"
        agent={null}
        selectedProfileId="agent-wolf"
        selectedGameIds={[]}
        preflight={null}
        preflightPending={false}
        preflightFailed={false}
        startPending={false}
        notice={null}
        onChangeGameKind={() => undefined}
        onChangeProfile={() => undefined}
        onToggleGame={() => undefined}
        onStart={() => undefined}
      />,
    );

    expect(emptyInfluenceHtml).toContain('data-testid="owner-learning-mode-empty"');
    expect(emptyInfluenceHtml).toContain("No eligible Influence games for Milo Hartwell yet.");
    expect(emptyInfluenceHtml).toContain("Review Werewolf (2 games)");
  });

  test("keeps requested agent memory panel accessible with zero eligible games and during an open review (F-007)", () => {
    const eligibleWithOpen = eligibleFixture({
      openReview: {
        id: "open-rev-9",
        agentProfileId: "agent-1",
        analysisStatus: "running",
        stage: "scanning_narratives",
        analysisTrack: "evidence_rich",
      },
    });
    const html = renderToStaticMarkup(
      <OwnerLearningEntryView
        eligible={eligibleWithOpen}
        gameKind="influence"
        agent={{
          id: "agent-no-games",
          name: "Newcomer",
          personaKey: "strategic",
          personality: "Calm",
          backstory: "",
          strategyStyle: "",
          gamesPlayed: 0,
          gamesWon: 0,
          avatarUrl: null,
          contentRevisionId: "rev-new",
          createdAt: "2026-08-01T00:00:00.000Z",
          updatedAt: "2026-08-01T00:00:00.000Z",
        }}
        selectedProfileId="agent-no-games"
        selectedGameIds={[]}
        preflight={null}
        preflightPending={false}
        preflightFailed={false}
        startPending={false}
        notice={null}
        totalPendingMemoryCount={2}
        memoryPanel={<div data-testid="newcomer-memory-panel">Newcomer Memory Controls</div>}
        onChangeProfile={() => undefined}
        onToggleGame={() => undefined}
        onStart={() => undefined}
      />,
    );
    expect(html).toContain("Newcomer");
    expect(html).toContain("Newcomer Memory Controls");
    expect(html).toContain('data-testid="owner-learning-open-review-banner"');
    expect(html).toContain("Resume open review");
    expect(html).toContain('href="/dashboard/agents/agent-no-games/review"');
    // F-016: The agent selector includes and selects the zero-game agent alongside eligible agents
    expect(html).toContain('<option value="agent-no-games" selected="">Newcomer</option>');
    expect(html).toContain('<option value="agent-1">Atlas</option>');
    expect(html).toContain('<option value="agent-2">Mira</option>');
  });
});

function renderEntry(eligible: OwnerLearningEligibleInputs, preflight: OwnerLearningPreflight): string {
  return renderToStaticMarkup(
    <OwnerLearningEntryView
      eligible={eligible}
      agent={null}
      selectedProfileId="agent-1"
      selectedGameIds={["game-1"]}
      preflight={preflight}
      preflightPending={false}
      preflightFailed={false}
      startPending={false}
      notice={null}
      onChangeProfile={() => undefined}
      onToggleGame={() => undefined}
      onStart={() => undefined}
    />,
  );
}

function eligibleFixture(overrides: Partial<OwnerLearningEligibleInputs> = {}): OwnerLearningEligibleInputs {
  return {
    eligibilityPolicyVersion: "daily-free-v1",
    credit: {
      mode: "metered",
      balance: 1,
      nextAvailableAt: null,
      latestEligibleCompletion: { gameId: "game-3", completionAt: "2026-08-04T12:00:00.000Z" },
      refillCompletion: { gameId: "game-3", completionAt: "2026-08-04T12:00:00.000Z" },
      qualifyingCompletionCount: 3,
    },
    profiles: [
      {
        gameKind: "influence",
        agentProfileId: "agent-1",
        name: "Atlas",
        currentRevisionId: "revision-atlas-01",
        strategyStyle: "Read the room before committing.",
        qualifyingGameCount: 3,
        games: [1, 2, 3].map((number) => ({
          gameId: `game-${number}`,
          slug: `game-0${number}`,
          playerId: `player-${number}`,
          completionAt: `2026-08-0${number}T12:00:00.000Z`,
          analyticalRevisionId: "revision-atlas-01",
          transcriptCaptureVersion: 2,
          cognitiveArtifactCaptureVersion: 1,
          previouslyAnalyzed: number === 2,
        })),
        recommendedGameIds: ["game-3", "game-2", "game-1"],
      },
      {
        gameKind: "influence",
        agentProfileId: "agent-2",
        name: "Mira",
        currentRevisionId: "revision-mira-01",
        strategyStyle: null,
        qualifyingGameCount: 1,
        games: [{
          gameId: "game-4",
          slug: "game-04",
          playerId: "player-4",
          completionAt: "2026-08-04T12:00:00.000Z",
          analyticalRevisionId: "revision-mira-01",
          transcriptCaptureVersion: 2,
          cognitiveArtifactCaptureVersion: 1,
          previouslyAnalyzed: false,
        }],
        recommendedGameIds: ["game-4"],
      },
    ],
    recommendedAgentProfileId: "agent-1",
    prompt: { threshold: 1, prominent: false, suppressedByDismissal: false },
    openReview: null,
    mcp: { connectionState: "not_connected", requiredScopesVersion: "owner-learning-v1" },
    ...overrides,
  };
}

function preflightFixture(
  track: "awaiting_evidence" | "evidence_rich" | "strategy_health_check",
  status: OwnerLearningPreflight["status"] = track === "awaiting_evidence" ? "awaiting_evidence" : "ready",
): OwnerLearningPreflight {
  return {
    status,
    selection: {
      gameKind: "influence",
      agentProfileId: "agent-1",
      agentProfileName: "Atlas",
      reviewedRevisionId: "revision-atlas-01",
      gameIds: ["game-1", "game-2", "game-3"],
    },
    evidence: {
      analysisTrack: track,
      games: [1, 2, 3].map((number) => ({
        gameId: `game-${number}`,
        canonicalFacts: canonicalFacts(`game-0${number}`, number),
        candidateMoments: [],
        narrativeCoverage: track === "awaiting_evidence" ? "thin" : "rich",
        sourceHash: `source-${number}`,
        sourceCaptureVersion: "capture-v1",
      })),
    },
  };
}

function canonicalFacts(slug: string, placement: number) {
  return {
    game: { id: slug, slug, playerCount: 6, roundCount: 4 },
    reviewedPlayer: { placement, status: placement === 1 ? "winner" : "eliminated", readableSummary: `Placed ${placement} after four rounds.` },
    actionsByAgent: { votesCastByRound: [{ round: 1, empowerTarget: { name: "Mira" }, exposeTarget: { name: "Rune" } }], councilVotesCast: [], powersUsed: [] },
    actionsAgainstAgent: { empowerVotesReceivedByRound: [{ round: 1, votes: 2 }], exposeVotesReceivedByRound: [], councilVotesReceived: [], timesNominated: [], shieldsReceived: [] },
  };
}
