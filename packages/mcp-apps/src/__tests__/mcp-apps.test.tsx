import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { Window } from "happy-dom";
import { EXPLORER_APP_HTML, PLAYBACK_APP_HTML } from "../index.js";
import { detectExplorerView, extractErrorMessage, resolveSafeImageUrl } from "../shared/data-helpers.js";
import { buildPlaybackMatchContext, parseLiveEmbedStateMessage } from "../shared/model-context.js";
import { withThemeParam } from "../shared/playback-helpers.js";
import { parseHouseVisualsMeta, resolveTurningPointPlateUrl } from "../shared/visual-helpers.js";
import { CharacterStandee, ContestantAvatar } from "../shared/visual-components.js";
import {
  DEFAULT_HOUSE_WAKE_THRESHOLDS,
  HouseWakeActivity,
} from "../shared/HouseWakeActivity.js";
import type { HouseMcpAppHandle, McpToolCallResult, UseHouseMcpAppOptions } from "../shared/mcp-client.js";
import { ExplorerApp } from "../explorer/ExplorerApp.js";
import { PlaybackApp } from "../playback/PlaybackApp.js";
import type { ExplorerNav } from "../explorer/types.js";
import { RoundFactsView } from "../explorer/views/RoundFactsView.js";
import { GamesCatalogView } from "../explorer/views/GamesCatalogView.js";
import { ReplayView } from "../explorer/views/ReplayView.js";
import { GameOverviewView } from "../explorer/views/GameOverviewView.js";
import { JuryBreakdownView } from "../explorer/views/JuryBreakdownView.js";
import { TurningPointsView } from "../explorer/views/TurningPointsView.js";
import { PlayerProfileView, AlliancesView, TimelineView } from "../explorer/views/PlayerProfileView.js";
import { SeasonStandingsView } from "../explorer/views/SeasonStandingsView.js";
import { AgentsRosterView, AgentArtworkView, LearningReviewView } from "../explorer/views/AgentsAndLearningView.js";
import { ProducerMomentsView, ProducerRenderView, ProducerScenesView } from "../explorer/views/ProducerStudioView.js";

const domKeys = [
  "window",
  "document",
  "navigator",
  "HTMLElement",
  "Element",
  "Node",
  "Event",
  "MessageEvent",
] as const;

const savedGlobals = new Map(
  domKeys.map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]),
);

let dom: Window;

function fakeNav(overrides: Partial<ExplorerNav> = {}): ExplorerNav {
  return {
    webOrigin: "https://thehouse.game",
    features: {
      canCallTools: true,
      canSendMessage: true,
      canUpdateModelContext: true,
      canOpenLinks: true,
      canToggleFullscreen: false,
      isFixedHeight: false,
      isInline: false,
    },
    openCatalog: async () => {},
    openGame: async () => {},
    openRoundFacts: async () => {},
    openJuryBreakdown: async () => {},
    openTurningPoints: async () => {},
    openPlayerProfile: async () => {},
    openAlliances: async () => {},
    openTimeline: async () => {},
    openSeasons: async () => {},
    openAgents: async () => {},
    openAgentDetail: async () => {},
    openReplay: async () => {},
    attachContext: async () => true,
    openExternal: async () => true,
    ...overrides,
  };
}

beforeEach(() => {
  dom = new Window({ url: "https://sandbox.local/" });
  for (const key of domKeys) {
    Object.defineProperty(globalThis, key, {
      configurable: true,
      writable: true,
      value: (dom as unknown as Record<string, unknown>)[key],
    });
  }
});

afterEach(() => {
  cleanup();
  void dom.happyDOM.close();
  for (const key of domKeys) {
    const descriptor = savedGlobals.get(key);
    if (descriptor) {
      Object.defineProperty(globalThis, key, descriptor);
    } else {
      delete (globalThis as Record<string, unknown>)[key];
    }
  }
});

describe("compiled SEP-1865 MCP App bundles", () => {
  test("exports non-empty single-file HTML bundles under 1 MiB without legacy OpenAI bridge", () => {
    for (const html of [PLAYBACK_APP_HTML, EXPLORER_APP_HTML]) {
      expect(html.startsWith("<!doctype html>")).toBe(true);
      expect(html).toContain("<style>");
      expect(html).toContain('<script type="module">');
      expect(Buffer.byteLength(html, "utf8")).toBeLessThan(1024 * 1024);
      expect(html).not.toContain("window.openai");
      expect(html).not.toContain("access_token");
    }
    expect(PLAYBACK_APP_HTML).toContain("thehouse:embed:config");
    expect(PLAYBACK_APP_HTML).toContain("--playback-max-height");
    expect(PLAYBACK_APP_HTML).toContain("requestDisplayMode");
    expect(PLAYBACK_APP_HTML).toContain("cutsOpen");
    expect(PLAYBACK_APP_HTML).toContain("house-wake-panel");
    expect(PLAYBACK_APP_HTML).toContain("houseWakeOrbit");
    expect(EXPLORER_APP_HTML).toContain("thehouse:embed:config");
    expect(EXPLORER_APP_HTML).toContain("house-wake-panel");
    expect(EXPLORER_APP_HTML).toContain("house-wake-inline");
    expect(EXPLORER_APP_HTML).toContain("Waking The House");
  });
});

describe("Explorer view detection & helpers", () => {
  test("maps canonical tool payloads to the right view", () => {
    expect(detectExplorerView({ collection: "public", games: [] })).toBe("catalog");
    expect(detectExplorerView({ mode: "game", embedUrl: "https://thehouse.game/embed/mcp/games/g/replay", canonicalUrl: "https://thehouse.game/games/g/replay" })).toBe("replay");
    expect(detectExplorerView({ canonicalGameFacts: { roundFacts: { round: 2 } } })).toBe("round_facts");
    expect(detectExplorerView({ finalists: [], jurorVotes: [] })).toBe("jury_breakdown");
    expect(detectExplorerView({ jury: { perJurorVotes: [] } })).toBe("jury_breakdown");
    expect(detectExplorerView({ turningPoints: [] })).toBe("turning_points");
    expect(detectExplorerView({ bootOrder: [], executiveSummary: "Summary" })).toBe("game_overview");
    expect(detectExplorerView({ postgame: { summary: { winner: { name: "Finn" } } } })).toBe("game_overview");
    expect(detectExplorerView({ profile: { handle: "nova" } })).toBe("player_profile");
    expect(detectExplorerView({ agentStandings: [], architectStandings: [] })).toBe("season_standings");
    expect(detectExplorerView({ agents: [] })).toBe("agents_roster");
    expect(detectExplorerView({ review: { status: "open" }, before: {}, proposedChanges: {} })).toBe("learning_review");
    expect(detectExplorerView({ scenes: [] })).toBe("producer_scenes");
    expect(detectExplorerView({ moments: [], sourceSnapshot: "abc" })).toBe("producer_moments");
    expect(detectExplorerView({ render: { status: "ready" } })).toBe("producer_render");
  });

  test("extracts typed error messages and sanitizes image URLs", () => {
    expect(extractErrorMessage({ ok: false, error: "Forbidden" })).toBe("Forbidden");
    expect(extractErrorMessage({ status: "not_accessible", message: "Hidden game" })).toBe("Hidden game");
    expect(extractErrorMessage({ status: "completed" })).toBeNull();
    expect(resolveSafeImageUrl("https://assets.thehouse.game/a.png")).toBe("https://assets.thehouse.game/a.png");
    expect(resolveSafeImageUrl("/api/public/agents/x/art?kind=full-body")).toBe("https://thehouse.game/api/public/agents/x/art?kind=full-body");
    expect(resolveSafeImageUrl("javascript:alert(1)")).toBeUndefined();
    expect(resolveSafeImageUrl("data:image/svg+xml,<svg/>")).toBeUndefined();
  });
});

describe("Explorer views rendering & cross-navigation", () => {
  test("RoundFactsView renders vote tallies, roll call, and round navigation", () => {
    const openedRounds: Array<{ slug: string; round?: number }> = [];
    const view = render(
      <RoundFactsView
        data={{
          game: { slug: "neat-black-orb", gameKernel: "format" },
          canonicalGameFacts: {
            roundFacts: {
              round: 2,
              phase: "resolution",
              players: {
                alive: [{ id: "p1", name: "Nova" }, { id: "p2", name: "Atlas" }, { id: "p3", name: "Vega" }],
                eliminated: [],
                shielded: [{ id: "p1", name: "Nova" }],
              },
              format: {
                formatName: "Vote Bomb",
                acceptedBallots: [
                  { voter: { id: "p1", name: "Nova" }, target: { id: "p3", name: "Vega" }, polarity: "exit" },
                  { voter: { id: "p2", name: "Atlas" }, target: { id: "p3", name: "Vega" }, polarity: "exit" },
                  { voter: { id: "p3", name: "Vega" }, target: { id: "p2", name: "Atlas" }, polarity: "save" },
                ],
                ballotPresentation: { status: "revealed", rollCall: [] },
              },
            },
          },
        }}
        nav={fakeNav({
          openRoundFacts: async (slug, round) => { openedRounds.push({ slug, round }); },
        })}
      />,
    );

    expect(view.getByText("Round 2 Stat Sheet")).toBeTruthy();
    expect(view.getByText("Vote Bomb")).toBeTruthy();
    expect(view.getByText("2 votes (Nova, Atlas)")).toBeTruthy();
    fireEvent.click(view.getByRole("button", { name: "R3 →" }));
    expect(openedRounds).toEqual([{ slug: "neat-black-orb", round: 3 }]);
  });

  test("JuryBreakdownView displays finalist counts and juror rows", () => {
    const view = render(
      <JuryBreakdownView
        data={{
          game: { slug: "neat-black-orb" },
          finalists: [
            { name: "Nova", votes: 5, winner: true },
            { name: "Atlas", votes: 2, winner: false },
          ],
          jurorVotes: [
            { juror: { name: "Vega" }, votedFor: { name: "Nova" }, relationshipFlags: ["former_ally"] },
          ],
        }}
        nav={fakeNav()}
      />,
    );

    expect(view.getByText("Jury Vote Breakdown")).toBeTruthy();
    expect(view.getByText("5 votes")).toBeTruthy();
    expect(view.getByText("former ally")).toBeTruthy();
  });

  test("TurningPointsView triggers replay handoff and attaches rich context with replay coordinates and tool hints", async () => {
    const replays: unknown[] = [];
    const contexts: Array<{ label: string; text: string; structured?: Record<string, unknown> }> = [];
    const view = render(
      <TurningPointsView
        data={{
          game: { id: "g-orb", slug: "neat-black-orb", title: "Glass House Reckoning" },
          turningPoints: [
            {
              type: "alliance_member_cut",
              round: 10,
              confidence: "high",
              derivationMethod: "named_alliance_member_voted_to_eliminate",
              description: "Violetta Ashcombe helped eliminate Velvet Marlowe after sharing The Standing Pair.",
              players: [
                { id: "p-violetta", name: "Violetta Ashcombe" },
                { id: "p-velvet", name: "Velvet Marlowe" },
              ],
              criteria: {
                eliminatedPlayerId: "p-velvet",
                alliedVoterIds: ["p-violetta"],
                allianceIds: ["a-standing-pair"],
              },
              evidence: {
                factRefs: ["round:10:eliminated:p-velvet", "alliance:a-standing-pair"],
                eventRefs: [
                  {
                    sequence: 288,
                    eventType: "endgame.elimination_vote_cast",
                    round: 10,
                    players: [{ id: "p-violetta", name: "Violetta Ashcombe" }],
                  },
                  {
                    sequence: 291,
                    eventType: "player.eliminated",
                    round: 10,
                    players: [{ id: "p-velvet", name: "Velvet Marlowe" }],
                  },
                ],
              },
            },
          ],
        }}
        nav={fakeNav({
          openReplay: async opts => { replays.push(opts); },
          attachContext: async (label, text, structured) => {
            contexts.push({ label, text, structured });
            return true;
          },
        })}
      />,
    );

    fireEvent.click(view.getByRole("button", { name: "Jump in Replay" }));
    expect(replays).toEqual([{
      slug: "neat-black-orb",
      title: "Glass House Reckoning",
      gameKind: "influence",
      sequence: 288,
    }]);

    await act(async () => {
      fireEvent.click(view.getByRole("button", { name: "Ask about this" }));
    });
    expect(view.getByRole("button", { name: "Attached ✓" })).toBeTruthy();
    expect(contexts).toHaveLength(1);
    const ctx = contexts[0]!;
    expect(ctx.label).toContain("R10");
    expect(ctx.label).toContain("seq 288");
    expect(ctx.text).toContain("Glass House Reckoning (slug: neat-black-orb, id: g-orb)");
    expect(ctx.text).toContain("Replay Position: event sequence 288 (evidence span: sequences 288–291)");
    expect(ctx.text).toContain("#288 endgame.elimination_vote_cast R10, #291 player.eliminated R10");
    expect(ctx.text).toContain("Replay URL: https://thehouse.game/games/neat-black-orb/replay/288");
    expect(ctx.text).toContain("filter_events");
    expect(ctx.text).toContain("read_round_facts");
    expect(ctx.text).toContain("watch_game_replay");
    expect(ctx.text).toContain("player_timeline");
    expect(ctx.structured).toMatchObject({
      kind: "turning_point",
      round: 10,
      sequence: 288,
      sequenceRange: { from: 288, to: 291 },
      replayUrl: "https://thehouse.game/games/neat-black-orb/replay/288",
      game: { id: "g-orb", slug: "neat-black-orb", title: "Glass House Reckoning" },
    });
  });

  test("Playback, RoundFacts, and JuryBreakdown attach actionable structured context", async () => {
    const playbackCtx = buildPlaybackMatchContext({
      game: {
        id: "g-wolf",
        slug: "championship-803aeb44",
        title: "Calm Eyes, Hidden Patterns",
        gameKind: "werewolf",
        status: "completed",
        visibility: "public",
      },
      audience: "mystery",
      embedUrl: "https://thehouse.game/embed/mcp/games/championship-803aeb44/replay?audience=mystery&cursor=44&cut=cut-1",
      canonicalUrl: "https://thehouse.game/games/championship-803aeb44/replay?audience=mystery&cursor=44",
      activeCut: { id: "cut-1", title: "Night 2 Standstill", angle: "tension" },
      cuts: [{ id: "cut-1", title: "Night 2 Standstill", angle: "tension" }],
    });
    expect(playbackCtx.text).toContain("Calm Eyes, Hidden Patterns (slug: championship-803aeb44, id: g-wolf)");
    expect(playbackCtx.text).toContain("Replay Position: cursor 44");
    expect(playbackCtx.text).toContain("Selected House Cut: Night 2 Standstill");
    expect(playbackCtx.text).toContain("read_game_results");
    expect(playbackCtx.structuredContent).toMatchObject({
      kind: "playback_match",
      replayPosition: { cursor: 44, cutId: "cut-1" },
    });

    // When liveState supersedes initial cut/cue/step coordinates (e.g. Jump to start or audience switch),
    // stale cut selection, cue, step, and prior-audience cuts are cleared cleanly.
    const clearedCutCtx = buildPlaybackMatchContext({
      game: {
        id: "g-wolf",
        slug: "championship-803aeb44",
        title: "Calm Eyes, Hidden Patterns",
        gameKind: "werewolf",
        status: "completed",
        visibility: "public",
      },
      audience: "omniscient",
      embedUrl: "https://thehouse.game/embed/mcp/games/championship-803aeb44/replay?audience=omniscient&cursor=44&step=9&cue=wolf%3A44&cut=cut-1",
      canonicalUrl: "https://thehouse.game/games/championship-803aeb44/replay?audience=omniscient&cursor=44&cue=wolf%3A44",
      activeCut: { id: "cut-1", title: "Secret Wolf Pack Plan", angle: "spoilers" },
      cuts: [{ id: "cut-1", title: "Secret Wolf Pack Plan", angle: "spoilers" }],
      liveState: {
        audience: "mystery",
        cursor: 0,
        day: 1,
        phase: "day_discussion",
        canonicalUrl: "https://thehouse.game/games/championship-803aeb44/replay?audience=mystery&cursor=0",
      },
    });
    expect(clearedCutCtx.text).not.toContain("Secret Wolf Pack Plan");
    expect(clearedCutCtx.text).not.toContain("cut-1");
    expect(clearedCutCtx.text).not.toContain("wolf:44");
    expect(clearedCutCtx.text).not.toContain("step 9");
    expect(clearedCutCtx.text).toContain("Audience: mystery");
    expect(clearedCutCtx.text).toContain("Replay Position: Day 1, day_discussion, cursor 0");
    expect(clearedCutCtx.structuredContent).toMatchObject({
      kind: "playback_match",
      audience: "mystery",
      replayPosition: { cursor: 0, day: 1, phase: "day_discussion" },
      cuts: [],
      canonicalUrl: "https://thehouse.game/games/championship-803aeb44/replay?audience=mystery&cursor=0",
    });
    expect("activeCut" in clearedCutCtx.structuredContent).toBe(false);
    expect((clearedCutCtx.structuredContent.replayPosition as Record<string, unknown>).cutId).toBeUndefined();
    expect((clearedCutCtx.structuredContent.replayPosition as Record<string, unknown>).cue).toBeUndefined();
    expect((clearedCutCtx.structuredContent.replayPosition as Record<string, unknown>).step).toBeUndefined();

    const attached: Array<{ label: string; text: string; structured?: Record<string, unknown> }> = [];
    const nav = fakeNav({
      attachContext: async (label, text, structured) => {
        attached.push({ label, text, structured });
        return true;
      },
    });

    const juryView = render(
      <JuryBreakdownView
        data={{
          game: { id: "g-1", slug: "lazy-blue-spark", title: "Lanterns and Lies" },
          jury: {
            winner: { id: "p-v", name: "Violetta Ashcombe" },
            finalVote: {
              voteCounts: [
                { player: { id: "p-v", name: "Violetta Ashcombe" }, votes: 4 },
                { player: { id: "p-m", name: "Mireille" }, votes: 3 },
              ],
            },
            perJurorVotes: [
              { juror: { name: "Velvet Marlowe" }, finalist: { name: "Violetta Ashcombe" } },
            ],
          },
        }}
        nav={nav}
      />,
    );
    await act(async () => {
      fireEvent.click(juryView.getByRole("button", { name: "Ask about this" }));
    });
    expect(juryView.getByRole("button", { name: "Attached ✓" })).toBeTruthy();
    expect(attached[0]?.text).toContain("Winner: Violetta Ashcombe");
    expect(attached[0]?.text).toContain("Violetta Ashcombe: 4 (Winner) – Mireille: 3");
    expect(attached[0]?.text).toContain("read_jury_breakdown");
    expect(attached[0]?.structured).toMatchObject({ kind: "jury_breakdown", winner: "Violetta Ashcombe" });
    juryView.unmount();

    const roundView = render(
      <RoundFactsView
        data={{
          game: { id: "g-1", slug: "lazy-blue-spark", title: "Lanterns and Lies", gameKernel: "format" },
          canonicalGameFacts: {
            roundFacts: {
              round: 9,
              phase: "resolution",
              players: { alive: [], eliminated: [], shielded: [] },
              format: {
                formatName: "Vote Bomb",
                empowered: { name: "Violetta Ashcombe" },
                eliminated: { name: "Velvet Marlowe" },
                acceptedBallots: [],
                ballotPresentation: { status: "revealed", rollCall: [] },
              },
            },
          },
        }}
        nav={nav}
      />,
    );
    await act(async () => {
      fireEvent.click(roundView.getByRole("button", { name: "Ask about this" }));
    });
    expect(roundView.getByRole("button", { name: "Attached ✓" })).toBeTruthy();
    expect(attached[1]?.text).toContain("Round: 9 | Kernel: format | Format: Vote Bomb | Phase: resolution");
    expect(attached[1]?.text).toContain("Empowered: Violetta Ashcombe");
    expect(attached[1]?.text).toContain("Eliminated: Velvet Marlowe");
    expect(attached[1]?.structured).toMatchObject({ kind: "round_facts", round: 9 });
    roundView.unmount();
  });

  test("PlayerProfileView and LearningReviewView escape untrusted prose safely", () => {
    const xss = '<img src=x onerror="alert(1)">';
    const profileView = render(
      <PlayerProfileView
        data={{
          profile: {
            displayName: xss,
            handle: "tester",
            agents: [{ name: "SafeBot", role: { label: "Diplomat" }, competition: { wins: 2, gamesPlayed: 5 } }],
          },
        }}
        nav={fakeNav()}
      />,
    );
    expect(profileView.container.querySelector("img")).toBeNull();
    expect(profileView.getByText(xss)).toBeTruthy();
    profileView.unmount();

    const reviewView = render(
      <LearningReviewView
        data={{
          review: { status: "open", summary: xss },
          before: { strategyStyle: "old" },
          proposedChanges: { strategyStyle: "new" },
        }}
      />,
    );
    expect(reviewView.getByText(/Read-only preview/)).toBeTruthy();
    expect(reviewView.getByText(xss)).toBeTruthy();
  });

  test("handles live nested read_game_brief, read_jury_breakdown, and list_agents shapes", () => {
    const briefView = render(
      <GameOverviewView
        data={{
          game: { slug: "just-beige-spark", status: "completed", gameKernel: "format", playerCount: 8, roundCount: 6 },
          postgame: {
            executiveSummary: [{ text: "Finn defeated Nyx 3-2." }],
            summary: {
              winner: { id: "w1", name: "Finn" },
              finalVote: {
                voteCounts: [
                  { player: { id: "w1", name: "Finn" }, votes: 3 },
                  { player: { id: "r1", name: "Nyx" }, votes: 2 },
                ],
              },
              bootOrder: [{ player: { id: "b1", name: "Insaf Aloui" }, round: 1, juryMember: true }],
            },
            roundSummaries: [
              { round: 1, empowered: { name: "Sage" }, eliminated: { name: "Insaf Aloui" }, headline: { text: "Insaf Aloui is eliminated." } },
            ],
          },
        }}
        nav={fakeNav()}
      />,
    );
    expect(briefView.getByText("Finn (3) – Nyx (2)")).toBeTruthy();
    expect(briefView.getByText("• Finn defeated Nyx 3-2.")).toBeTruthy();
    briefView.unmount();

    const juryView = render(
      <JuryBreakdownView
        data={{
          game: { slug: "just-beige-spark" },
          jury: {
            winner: { id: "w1", name: "Finn" },
            finalVote: {
              voteCounts: [
                { player: { id: "w1", name: "Finn" }, votes: 3 },
                { player: { id: "r1", name: "Nyx" }, votes: 2 },
              ],
            },
            perJurorVotes: [
              { juror: { name: "Rex" }, finalist: { name: "Finn" }, jurorEliminatedRound: 5, relationshipFlags: [] },
            ],
            narrativeHints: ["Final margin: one vote."],
          },
        }}
        nav={fakeNav()}
      />,
    );
    expect(juryView.getByText("3 votes")).toBeTruthy();
    expect(juryView.getByText("Final margin: one vote.")).toBeTruthy();
    juryView.unmount();

    const agentsView = render(
      <AgentsRosterView
        data={{
          agents: [
            {
              id: "a1",
              displayName: "Insaf Aloui",
              archetypeLabel: "Wildcard",
              modelPreference: "default",
              publicBiography: "Grew up backstage.",
              avatarUrl: "/api/agent-profiles/images/abc",
              stats: { gamesPlayed: 1, wins: 0 },
            },
          ],
        }}
        nav={fakeNav({ webOrigin: "http://localhost:3001" })}
      />,
    );
    expect(agentsView.getByText("Insaf Aloui")).toBeTruthy();
    expect(agentsView.getByText("Wildcard")).toBeTruthy();
    expect((agentsView.container.querySelector("img") as HTMLImageElement)?.src).toBe(
      "http://localhost:3001/api/agent-profiles/images/abc",
    );
  });

  test("RoundFactsView renders Safety Bounce, Two Names, Save-or-Exit, Short List, Even Votes, Restricted History, and Endgame", () => {
    // Safety Bounce
    const sbView = render(
      <RoundFactsView
        data={{
          game: { slug: "just-beige-spark", gameKernel: "format" },
          canonicalGameFacts: {
            roundFacts: {
              round: 2,
              phase: "FORMAT_RESOLVE",
              players: {
                alive: [{ id: "1", name: "Nyx" }, { id: "2", name: "Sage" }, { id: "3", name: "Vera" }],
                eliminated: [],
              },
              format: {
                empowered: { id: "4", name: "Lyra" },
                offeredFormatIds: ["safety_bounce", "short_list"],
                selectedFormatId: "safety_bounce",
                resolutionKind: "clear",
                eliminated: { id: "2", name: "Sage" },
                tied: [],
                tiebreaker: null,
                safetyBounce: {
                  starter: { id: "1", name: "Nyx" },
                  pointers: [
                    { actor: { id: "1", name: "Nyx" }, target: { id: "2", name: "Sage" }, classification: "vulnerable" },
                    { actor: { id: "2", name: "Sage" }, target: { id: "3", name: "Vera" }, classification: "safe" },
                  ],
                  safe: [{ id: "1", name: "Nyx" }, { id: "3", name: "Vera" }],
                  vulnerable: [{ id: "2", name: "Sage" }],
                  voteTotals: [{ player: { id: "2", name: "Sage" }, votes: 5 }],
                },
                acceptedBallots: [],
                ballotPresentation: { status: "revealed", rollCall: [] },
              },
            },
          },
        }}
        nav={fakeNav()}
      />,
    );
    expect(sbView.getByText("Safety Bounce Chain")).toBeTruthy();
    expect(sbView.getByText("Starter (Safe): Nyx")).toBeTruthy();
    expect(sbView.getByText("Safe Pool (2)")).toBeTruthy();
    expect(sbView.getByText("Vulnerable Pool (1)")).toBeTruthy();
    sbView.unmount();

    // Two Names with Override used + Pleas + Tiebreaker
    const tnView = render(
      <RoundFactsView
        data={{
          game: { slug: "two-names-test", gameKernel: "format" },
          canonicalGameFacts: {
            roundFacts: {
              round: 3,
              phase: "FORMAT_RESOLVE",
              players: { alive: [{ id: "1", name: "Rex" }, { id: "2", name: "Finn" }], eliminated: [] },
              format: {
                empowered: { id: "3", name: "Lyra" },
                offeredFormatIds: ["two_names", "save_or_exit"],
                selectedFormatId: "two_names",
                resolutionKind: "clear",
                eliminated: { id: "4", name: "Vera" },
                tied: [{ id: "2", name: "Finn" }, { id: "4", name: "Vera" }],
                tiebreaker: { id: "3", name: "Lyra" },
                twoNames: {
                  initialNominees: [{ id: "1", name: "Rex" }, { id: "2", name: "Finn" }],
                  overrideHolder: { id: "5", name: "Nyx" },
                  overrideAction: "used",
                  removedNominee: { id: "1", name: "Rex" },
                  replacementNominee: { id: "4", name: "Vera" },
                  finalists: [{ id: "2", name: "Finn" }, { id: "4", name: "Vera" }],
                  completedMingleWindows: ["initial_names", "final_names"],
                  pleas: [
                    { speaker: { id: "2", name: "Finn" }, ordinal: 0, status: "accepted", text: "Keep me for endgame." },
                    { speaker: { id: "4", name: "Vera" }, ordinal: 1, status: "accepted", text: "<b>Vote Finn</b>" },
                  ],
                  eligibleVoters: [{ id: "1", name: "Rex" }, { id: "5", name: "Nyx" }],
                  totals: [{ player: { id: "2", name: "Finn" }, votes: 1 }, { player: { id: "4", name: "Vera" }, votes: 1 }],
                },
                acceptedBallots: [],
                ballotPresentation: { status: "revealed", rollCall: [] },
              },
            },
          },
        }}
        nav={fakeNav()}
      />,
    );
    expect(tnView.getByText("Two Names Breakdown")).toBeTruthy();
    expect(tnView.getByText("Override Used")).toBeTruthy();
    expect(tnView.getByText("Keep me for endgame.")).toBeTruthy();
    expect(tnView.getByText("<b>Vote Finn</b>")).toBeTruthy();
    expect(tnView.getByText("Tied (Finn, Vera)")).toBeTruthy();
    tnView.unmount();

    // Save-or-Exit + Short List + Even Votes + Restricted History + Endgame
    const soeView = render(
      <RoundFactsView
        data={{
          game: { slug: "formats-test", gameKernel: "format" },
          canonicalGameFacts: {
            roundFacts: {
              round: 4,
              phase: "FORMAT_RESOLVE",
              players: { alive: [{ id: "1", name: "Vera" }, { id: "2", name: "Rex" }], eliminated: [] },
              format: {
                selectedFormatId: "save_or_exit",
                saveOrExit: {
                  nets: [{ player: { id: "1", name: "Vera" }, votes: -5 }, { player: { id: "2", name: "Rex" }, votes: 1 }],
                  savesReceived: [{ player: { id: "2", name: "Rex" }, votes: 1 }],
                  eliminateReceived: [{ player: { id: "1", name: "Vera" }, votes: 5 }],
                },
                shortList: {
                  totals: [{ player: { id: "1", name: "Vera" }, votes: 1 }, { player: { id: "2", name: "Rex" }, votes: 0 }],
                  zeroSafe: [{ id: "2", name: "Rex" }],
                },
                evenVotes: {
                  totals: [{ player: { id: "1", name: "Vera" }, votes: 2 }, { player: { id: "2", name: "Rex" }, votes: 1 }],
                  eligible: [{ id: "1", name: "Vera" }],
                },
                restrictedHistory: {
                  totals: [{ player: { id: "1", name: "Vera" }, votes: 2 }],
                  forfeited: [{ id: "2", name: "Rex" }],
                },
                acceptedBallots: [],
                ballotPresentation: {
                  status: "revealed",
                  rollCall: [{ voter: { id: "2", name: "Rex" }, target: null, polarity: null, forfeited: true }],
                },
              },
              endgame: {
                stage: "judgment",
                lastEmpoweredFromRegularRounds: { id: "2", name: "Rex" },
                eliminationVotes: [],
                eliminated: null,
                eliminationMethod: null,
                juryVotes: [{ voter: { id: "1", name: "Vera" }, target: { id: "2", name: "Rex" } }],
                juryWinner: { id: "2", name: "Rex" },
                juryMethod: "majority",
                progression: { kind: "winner", winner: { id: "2", name: "Rex" } },
              },
            },
          },
        }}
        nav={fakeNav()}
      />,
    );
    expect(soeView.getByText("Save-or-Exit Net Scores")).toBeTruthy();
    expect(soeView.getByText("-5")).toBeTruthy();
    expect(soeView.getByText("+1")).toBeTruthy();
    expect(soeView.getByText("The Short List Qualification")).toBeTruthy();
    expect(soeView.getByText("Zero-Vote Safe (1):")).toBeTruthy();
    expect(soeView.getByText("Even Votes Qualification")).toBeTruthy();
    expect(soeView.getByText("even · eligible")).toBeTruthy();
    expect(soeView.getByText("odd · safe")).toBeTruthy();
    expect(soeView.getByText("Forfeited Ballots (1):")).toBeTruthy();
    expect(soeView.getByText("forfeited")).toBeTruthy();
    expect(soeView.getByText("Endgame · Judgment")).toBeTruthy();
    expect(soeView.getByText("Winner: Rex")).toBeTruthy();
    soeView.unmount();
  });

  test("normalizes production read_game_results, player_timeline, read_agent_alliances, and PublicArchitectStanding envelopes", () => {
    // 1. read_game_results (Werewolf)
    const werewolfResultsPayload = {
      schemaVersion: 1,
      gameKind: "werewolf",
      result: {
        ok: true,
        gameKind: "werewolf",
        schemaVersion: 2,
        game: {
          id: "ww-1",
          slug: "idle-slate-edge",
          status: "completed",
          episode: { title: "Truth, Misdirection, and Chaos" },
        },
        results: {
          day: 5,
          outcome: { winner: "werewolves", reason: "Wolves reached parity on Day 5." },
          players: [
            { id: "p1", name: "Vera", role: "werewolf", survived: true },
            { id: "p2", name: "Finn", role: "villager", survived: false },
          ],
          recap: { summary: "Vera carried the pack to parity." },
        },
      },
      href: "/games/idle-slate-edge/results",
    };
    expect(detectExplorerView(werewolfResultsPayload)).toBe("game_overview");
    const wwView = render(<GameOverviewView data={werewolfResultsPayload} nav={fakeNav()} />);
    expect(wwView.getByText("Truth, Misdirection, and Chaos")).toBeTruthy();
    expect(wwView.getByText("werewolves")).toBeTruthy();
    expect(wwView.getByText("Days")).toBeTruthy();
    expect(wwView.getByText("Vera")).toBeTruthy();
    expect(wwView.getByText(/werewolf · Alive/)).toBeTruthy();
    wwView.unmount();

    // 2. player_timeline (canonicalGameFacts)
    const timelinePayload = {
      schemaVersion: 2,
      game: { id: "g1", slug: "just-beige-spark" },
      canonicalGameFacts: {
        player: "Lyra",
        eventLogStatus: "complete",
        validPrefixLength: 10,
        events: [
          {
            sequence: 42,
            eventType: "format.ballot_submitted",
            round: 2,
            phase: "FORMAT_VOTE",
            event: { type: "format.ballot_submitted", summary: "Lyra voted for Sage." },
            matchSources: ["actor"],
          },
        ],
      },
    };
    expect(detectExplorerView(timelinePayload)).toBe("timeline");
    const replays: unknown[] = [];
    const tlView = render(
      <TimelineView
        data={timelinePayload}
        nav={fakeNav({ openReplay: async opts => { replays.push(opts); } })}
      />,
    );
    expect(tlView.getByText("Lyra — Event Timeline")).toBeTruthy();
    expect(tlView.getByText("Lyra voted for Sage.")).toBeTruthy();
    fireEvent.click(tlView.getByText("Lyra voted for Sage."));
    expect(replays).toEqual([{ slug: "just-beige-spark", sequence: 42, gameKind: "influence" }]);
    tlView.unmount();

    // 3. read_agent_alliances (allianceFacts + availability)
    const alliancesPayload = {
      schemaVersion: 1,
      game: { id: "g1", slug: "just-beige-spark" },
      player: { id: "p1", name: "Lyra" },
      allianceFacts: {
        alliances: [
          {
            id: "a1",
            name: "Night Watch",
            status: "active",
            memberNames: ["Lyra", "Rex"],
            purpose: "Control Round 2 safety bounce.",
            createdRound: 1,
          },
        ],
        proposals: [
          {
            lineageId: "prop-1",
            name: "Final Four Pact",
            status: "accepted",
            proposedRound: 3,
            memberNames: ["Lyra", "Rex", "Finn"],
            finalResult: "formed",
          },
        ],
        huddles: [],
      },
      availability: { status: "available", diagnostics: [] },
    };
    expect(detectExplorerView(alliancesPayload)).toBe("alliances");
    const alView = render(<AlliancesView data={alliancesPayload} nav={fakeNav()} />);
    expect(alView.getByText("Lyra — Alliances & Huddles")).toBeTruthy();
    expect(alView.getByText("Night Watch")).toBeTruthy();
    expect(alView.getByText("Final Four Pact")).toBeTruthy();
    alView.unmount();

    // Unavailable alliances envelope with selectablePlayers
    const ambiguousAlliances = {
      schemaVersion: 1,
      game: { id: "g1", slug: "just-beige-spark" },
      selectablePlayers: [{ id: "p1", name: "Lyra" }, { id: "p2", name: "Rex" }],
      availability: {
        status: "agent_ambiguous",
        diagnostics: [{ code: "agent_ambiguous", severity: "info", message: "Choose a player to inspect." }],
      },
    };
    expect(detectExplorerView(ambiguousAlliances)).toBe("alliances");
    const selected: Array<{ slug: string; player?: string }> = [];
    const ambView = render(
      <AlliancesView
        data={ambiguousAlliances}
        nav={fakeNav({ openAlliances: async (slug, player) => { selected.push({ slug, player }); } })}
      />,
    );
    expect(ambView.getByText("Choose a player to inspect.")).toBeTruthy();
    fireEvent.click(ambView.getByRole("button", { name: "Lyra" }));
    expect(selected).toEqual([{ slug: "just-beige-spark", player: "Lyra" }]);
    ambView.unmount();

    // 4. SeasonStandingsView Architects tab (PublicArchitectStanding)
    const openedProfiles: string[] = [];
    const standingsView = render(
      <SeasonStandingsView
        data={{
          season: { name: "Season 1", status: "active" },
          agentStandings: [
            {
              rank: 1,
              agentId: "ag1",
              agentName: "Elio Cipriani",
              owner: { publicId: "pub-1", handle: "flick", displayName: "Flick" },
              ownerName: "Flick",
              totalPoints: 42,
              gamesPlayed: 5,
              wins: 2,
            },
          ],
          architectStandings: [
            {
              rank: 1,
              owner: { publicId: "pub-1", handle: "flick", displayName: "Flick" },
              ownerName: "Flick",
              totalPointsHundredths: 6750,
              wins: 3,
              contributions: [{ agentId: "ag1", agentName: "Elio Cipriani", sourcePoints: 42, weightPercent: 100, weightedPointsHundredths: 4200 }],
            },
          ],
        }}
        nav={fakeNav({ openPlayerProfile: async id => { openedProfiles.push(id); } })}
      />,
    );
    fireEvent.click(standingsView.getByRole("button", { name: "Architects (1)" }));
    expect(standingsView.getByText("Flick")).toBeTruthy();
    expect(standingsView.getByText("67.5")).toBeTruthy();
    fireEvent.click(standingsView.getByText("Flick"));
    expect(openedProfiles).toEqual(["flick"]);
    standingsView.unmount();

    // 5. PublicPlayerProfile (identity, career, recentResults)
    const publicProfileView = render(
      <PlayerProfileView
        data={{
          schemaVersion: 1,
          status: "found",
          profile: {
            identity: { publicId: "pub-1", handle: "flick", displayName: "Flick" },
            career: { rating: 1320, gamesPlayed: 12, wins: 4, winRate: 0.33 },
            recentResults: [
              {
                gameSlug: "just-beige-spark",
                gameTitle: "Just Beige Spark",
                gameKind: "influence",
                agentName: "Elio Cipriani",
                result: { outcome: "win", placement: 1 },
                completedAt: "2026-12-09T19:30:15.658Z",
              },
            ],
            agents: [],
          },
        }}
        nav={fakeNav()}
      />,
    );
    expect(publicProfileView.getByText("Flick")).toBeTruthy();
    expect(publicProfileView.getByText("@flick")).toBeTruthy();
    expect(publicProfileView.getByText("12")).toBeTruthy();
    expect(publicProfileView.getByText("4")).toBeTruthy();
    expect(publicProfileView.getByText("Just Beige Spark")).toBeTruthy();
    publicProfileView.unmount();

    // 6. TurningPointsView resolves sequence from evidence.eventRefs and hides Jump when absent
    const tpReplays: unknown[] = [];
    const tpView = render(
      <TurningPointsView
        data={{
          game: { slug: "just-beige-spark" },
          turningPoints: [
            {
              round: 2,
              type: "safety_bounce_betrayal",
              confidence: "high",
              description: "Nyx exposed an ally.",
              players: [{ id: "p1", name: "Nyx" }],
              evidence: {
                factRefs: ["round:2:format"],
                eventRefs: [{ eventType: "format.safety_bounce_pointer", round: 2, sequence: 177, players: [] }],
              },
            },
            {
              round: 4,
              type: "alliance_member_cut",
              confidence: "medium",
              description: "No event ref attached.",
              players: [{ id: "p2", name: "Rex" }],
              evidence: { factRefs: ["round:4:format"] },
            },
          ],
        }}
        nav={fakeNav({ openReplay: async opts => { tpReplays.push(opts); } })}
      />,
    );
    const jumpButtons = tpView.getAllByRole("button", { name: "Jump in Replay" });
    expect(jumpButtons).toHaveLength(1);
    fireEvent.click(jumpButtons[0]!);
    expect(tpReplays).toEqual([{ slug: "just-beige-spark", gameKind: "influence", sequence: 177 }]);
    tpView.unmount();

    // 7. Production moments (snapshot + momentId + actorName)
    const momentsPayload = {
      version: 1,
      status: "ok",
      snapshot: { throughEventSequence: 312 },
      studioPath: "/admin/production/games/g1",
      moments: [
        {
          momentId: "m-1",
          kind: "thinking",
          actorName: "Lyra",
          text: "I need to bounce Sage.",
          tags: { "label.smart": "true" },
        },
      ],
    };
    expect(detectExplorerView(momentsPayload)).toBe("producer_moments");
    const momentsView = render(<ProducerMomentsView data={momentsPayload} />);
    expect(momentsView.getByText("Snapshot: seq 312")).toBeTruthy();
    expect(momentsView.getByText("Lyra")).toBeTruthy();
    expect(momentsView.getByText("I need to bounce Sage.")).toBeTruthy();
    momentsView.unmount();

    // 8. read_agent_artwork (id + stage + retryable + nested result)
    const artworkPayload = {
      id: "art-1",
      status: "ready",
      stage: "portrait",
      retryable: false,
      error: null,
      result: {
        requestId: "req-1",
        fullBodyReferenceUrl: "/api/agent-profiles/images/full",
        avatarUrl: "/api/agent-profiles/images/head",
        cropWarning: null,
      },
    };
    expect(detectExplorerView(artworkPayload)).toBe("agent_artwork");
    expect(detectExplorerView({ id: "art-2", status: "queued", stage: "image", retryable: false, result: null })).toBe("agent_artwork");
    const artView = render(<AgentArtworkView data={artworkPayload} nav={fakeNav({ webOrigin: "http://localhost:3001" })} />);
    expect(artView.getByText("Request: req-1")).toBeTruthy();
    expect(artView.container.querySelectorAll("img")).toHaveLength(2);
    artView.unmount();

    // 9. list_production_scenes (items + gameId + total) & get_production_render (job.state)
    const scenesListPayload = {
      status: "ok",
      gameId: "g1",
      total: 1,
      items: [{ key: "r1-mingle", roomName: "Grand Hall", round: 1, available: true, latestVersion: 2, activeJob: null }],
    };
    expect(detectExplorerView(scenesListPayload)).toBe("producer_scenes");
    const scenesView = render(<ProducerScenesView data={scenesListPayload} nav={fakeNav()} />);
    expect(scenesView.getByText("Grand Hall")).toBeTruthy();
    expect(scenesView.getByText("v2")).toBeTruthy();
    scenesView.unmount();

    const renderPayload = {
      status: "ok",
      job: { id: "job-9", workload: "studio-export", state: "rendering", progress: 45, failure: null },
    };
    expect(detectExplorerView(renderPayload)).toBe("producer_render");
    const renderView = render(<ProducerRenderView data={renderPayload} nav={fakeNav()} />);
    expect(renderView.getByText("rendering")).toBeTruthy();
    expect(renderView.getByText("45%")).toBeTruthy();
    renderView.unmount();

    // 10. read_learning_review (analysisStatus + result.proposal)
    const learningPayload = {
      schemaVersion: 1,
      review: {
        id: "rev-1",
        analysisStatus: "ready",
        stage: "complete",
        resolution: null,
        result: {
          recommendations: [{ id: "rec-1", title: { text: "Pivot earlier" }, rationale: { text: "Wait too long costs votes." } }],
          proposal: { field: "strategyStyle", before: "Play passive.", after: { text: "Build an early trio." } },
          noChange: null,
        },
      },
    };
    expect(detectExplorerView(learningPayload)).toBe("learning_review");
    const lrView = render(<LearningReviewView data={learningPayload} />);
    expect(lrView.getByText("Pivot earlier")).toBeTruthy();
    expect(lrView.getByText("Persisted Before / Proposed Diff (strategyStyle)")).toBeTruthy();
    expect(lrView.getByText("Build an early trio.")).toBeTruthy();
    lrView.unmount();

    // 11. Unfinished read_game fallback envelopes (Werewolf snapshot/casting + Influence facts/dialogue)
    const liveWerewolfRead = {
      schemaVersion: 1,
      gameKind: "werewolf",
      game: { id: "ww-live", slug: "live-wolf-match", gameKind: "werewolf", status: "in_progress" },
      snapshot: {
        day: 2,
        outcome: null,
        players: [{ id: "p1", name: "Kael", status: "alive" }],
      },
      casting: null,
      entries: [{ speakerName: "Kael", text: "Day 2 discussion begins." }],
    };
    expect(detectExplorerView(liveWerewolfRead)).toBe("game_overview");
    const liveWwView = render(<GameOverviewView data={liveWerewolfRead} nav={fakeNav()} />);
    expect(liveWwView.getByText("live-wolf-match")).toBeTruthy();
    expect(liveWwView.getAllByText("Kael").length).toBeGreaterThanOrEqual(1);
    expect(liveWwView.getByText(/Alive/)).toBeTruthy();
    expect(liveWwView.getByText("Day 2 discussion begins.")).toBeTruthy();
    liveWwView.unmount();

    const liveInfluenceRead = {
      schemaVersion: 1,
      gameKind: "influence",
      game: { id: "inf-live", slug: "live-inf-match", gameKind: "influence", status: "in_progress" },
      snapshot: { round: 2, players: [{ id: "p1", name: "Nova", status: "alive" }] },
      facts: [],
      dialogue: [{ speakerName: "Nova", text: "Let's compare notes." }],
    };
    expect(detectExplorerView(liveInfluenceRead)).toBe("game_overview");
    const liveInfView = render(<GameOverviewView data={liveInfluenceRead} nav={fakeNav()} />);
    expect(liveInfView.getByText("live-inf-match")).toBeTruthy();
    expect(liveInfView.getByText("Let's compare notes.")).toBeTruthy();
    liveInfView.unmount();
  });

  test("renders human-friendly episode titles when available and falls back to slug cleanly", () => {
    const replays: unknown[] = [];
    const nav = fakeNav({
      openReplay: async opts => { replays.push(opts); },
    });

    const catalogView = render(
      <GamesCatalogView
        data={{
          collection: "public",
          games: [
            {
              id: "f75efe94-5a91-4143-bdbf-5785022c3f0c",
              slug: "championship-803aeb44-a1cf-4018-b5b9-9c7d8d5eb022-f75efe94-5a91-4143-bdbf-5785022c3f0c",
              title: "Calm Eyes, Hidden Patterns",
              gameKind: "werewolf",
              status: "completed",
              createdAt: "2026-11-19T12:00:00.000Z",
              href: "/games/championship-803aeb44-a1cf-4018-b5b9-9c7d8d5eb022-f75efe94-5a91-4143-bdbf-5785022c3f0c",
            },
            {
              id: "g-waiting",
              slug: "grim-navy-gem",
              gameKind: "influence",
              status: "waiting",
              createdAt: "2026-11-28T12:00:00.000Z",
              href: "/games/grim-navy-gem",
            },
          ],
        }}
        nav={nav}
      />,
    );

    expect(catalogView.getByText("Calm Eyes, Hidden Patterns")).toBeTruthy();
    expect(catalogView.queryByText(/championship-803aeb44/)).toBeNull();
    expect(catalogView.getByText("grim-navy-gem")).toBeTruthy();
    // Waiting game renders "Open Lobby ↗" and hides "Rounds"
    expect(catalogView.getByRole("button", { name: "Open Lobby ↗" })).toBeTruthy();
    expect(catalogView.queryByRole("button", { name: "Rounds" })).toBeNull();
    const watchButtons = catalogView.getAllByRole("button", { name: "Watch Replay" });
    expect(watchButtons).toHaveLength(1);
    fireEvent.click(watchButtons[0]!);
    expect(replays[0]).toMatchObject({
      slug: "championship-803aeb44-a1cf-4018-b5b9-9c7d8d5eb022-f75efe94-5a91-4143-bdbf-5785022c3f0c",
      title: "Calm Eyes, Hidden Patterns",
      gameKind: "werewolf",
    });
    catalogView.unmount();

    const juryView = render(
      <JuryBreakdownView
        data={{
          game: { slug: "championship-1234", title: "Lanterns and Lies" },
          finalists: [{ name: "Nova", votes: 5, winner: true }],
          jurorVotes: [],
        }}
        nav={nav}
      />,
    );
    expect(juryView.getByText("Lanterns and Lies")).toBeTruthy();
    expect(juryView.queryByText("championship-1234")).toBeNull();
    fireEvent.click(juryView.getByRole("button", { name: "Watch Replay" }));
    expect(replays[1]).toMatchObject({ slug: "championship-1234", title: "Lanterns and Lies" });
    juryView.unmount();

    const roundView = render(
      <RoundFactsView
        data={{
          game: { slug: "championship-1234", title: "Lanterns and Lies", gameKernel: "format" },
          canonicalGameFacts: {
            roundFacts: {
              round: 1,
              phase: "resolution",
              players: { alive: [], eliminated: [], shielded: [] },
              format: { acceptedBallots: [], ballotPresentation: { status: "revealed", rollCall: [] } },
            },
          },
        }}
        nav={nav}
      />,
    );
    expect(roundView.getByText("Lanterns and Lies")).toBeTruthy();
    fireEvent.click(roundView.getByRole("button", { name: "Watch Replay" }));
    expect(replays[2]).toMatchObject({ slug: "championship-1234", title: "Lanterns and Lies" });
    roundView.unmount();

    const turningView = render(
      <TurningPointsView
        data={{
          game: { slug: "championship-1234", title: "Lanterns and Lies" },
          turningPoints: [],
        }}
        nav={nav}
      />,
    );
    expect(turningView.getByText("Lanterns and Lies")).toBeTruthy();
    turningView.unmount();
  });

  test("ReplayView renders in-place replay iframe, respects host CSP denial, and TimelineView formats readable summaries", async () => {
    const externalLinks: string[] = [];
    const attached: Array<{ label: string; text: string; structured?: Record<string, unknown> }> = [];
    const replays: unknown[] = [];
    const nav = fakeNav({
      openExternal: async url => { externalLinks.push(url); return true; },
      openReplay: async opts => { replays.push(opts); },
      attachContext: async (label, text, structured) => {
        attached.push({ label, text, structured });
        return true;
      },
    });

    const replayPayload = {
      mode: "game",
      webOrigin: "https://thehouse.game",
      embedUrl: "https://thehouse.game/embed/mcp/games/lazy-blue-spark/replay?sequence=113",
      canonicalUrl: "https://thehouse.game/games/lazy-blue-spark/replay/113",
      game: {
        id: "g-spark",
        slug: "lazy-blue-spark",
        title: "Lanterns in the Hall",
        gameKind: "influence",
        status: "completed",
        visibility: "public",
      },
      cuts: [],
      recentGames: [],
    };

    const replayView = render(
      <ReplayView
        data={replayPayload}
        nav={nav}
        theme="dark"
        allowedFrameDomains={["https://thehouse.game"]}
      />,
    );
    expect(replayView.getByText("Lanterns in the Hall")).toBeTruthy();
    const iframe = replayView.container.querySelector("iframe");
    expect(iframe?.getAttribute("src")).toBe(
      "https://thehouse.game/embed/mcp/games/lazy-blue-spark/replay?sequence=113&theme=dark&chrome=minimal",
    );
    await act(async () => {
      fireEvent.click(replayView.getByRole("button", { name: "Ask about this match" }));
    });
    expect(attached[0]?.text).toContain("Replay Position: event sequence 113");

    // Live postMessage from the embedded replay updates canonical URL and Ask-about context
    await act(async () => {
      window.dispatchEvent(
        new MessageEvent("message", {
          origin: "https://thehouse.game",
          source: iframe?.contentWindow ?? null,
          data: {
            type: "thehouse:embed:state",
            slug: "lazy-blue-spark",
            gameKind: "influence",
            audience: "public",
            sequence: 241,
            round: 7,
            phase: "VOTE",
            canonicalUrl: "https://thehouse.game/games/lazy-blue-spark/replay/241",
          },
        }),
      );
    });
    await act(async () => {
      fireEvent.click(replayView.getByRole("button", { name: "Ask about this match" }));
    });
    expect(attached[1]?.text).toContain("Replay Position: Round 7, VOTE, event sequence 241");
    expect(attached[1]?.text).toContain("Replay URL: https://thehouse.game/games/lazy-blue-spark/replay/241");
    expect(attached[1]?.text).toContain('read_round_facts({"gameIdOrSlug":"lazy-blue-spark","round":7})');
    fireEvent.click(replayView.getByRole("button", { name: "Open on The House ↗" }));
    expect(externalLinks).toEqual(["https://thehouse.game/games/lazy-blue-spark/replay/241"]);
    replayView.unmount();

    // ReplayView opened on a House Cut drops stale cut/cue when iframe navigates away (e.g. Jump to start)
    const cutReplayView = render(
      <ReplayView
        data={{
          ...replayPayload,
          embedUrl: "https://thehouse.game/embed/mcp/games/lazy-blue-spark/replay?sequence=288&cue=game%3A288%3Atiebreak&cut=cut-1",
          canonicalUrl: "https://thehouse.game/games/lazy-blue-spark/replay/288?cue=game%3A288%3Atiebreak",
          activeCutId: "cut-1",
          cuts: [{ id: "cut-1", title: "Zero Votes, One Door", angle: "tiebreak" }],
        }}
        nav={nav}
        theme="dark"
        allowedFrameDomains={["https://thehouse.game"]}
      />,
    );
    const cutIframe = cutReplayView.container.querySelector("iframe");
    await act(async () => {
      window.dispatchEvent(
        new MessageEvent("message", {
          origin: "https://thehouse.game",
          source: cutIframe?.contentWindow ?? null,
          data: {
            type: "thehouse:embed:state",
            slug: "lazy-blue-spark",
            gameKind: "influence",
            audience: "public",
            canonicalUrl: "https://thehouse.game/games/lazy-blue-spark/replay",
          },
        }),
      );
    });
    await act(async () => {
      fireEvent.click(cutReplayView.getByRole("button", { name: "Ask about this match" }));
    });
    expect(attached[2]?.text).not.toContain("Selected House Cut");
    expect(attached[2]?.text).not.toContain("tiebreak");
    expect(attached[2]?.text).toContain("Replay URL: https://thehouse.game/games/lazy-blue-spark/replay");
    expect(attached[2]?.structured?.activeCut).toBeUndefined();
    cutReplayView.unmount();

    const deniedView = render(
      <ReplayView
        data={replayPayload}
        nav={nav}
        theme="dark"
        allowedFrameDomains={[]}
      />,
    );
    expect(deniedView.container.querySelector("iframe")).toBeNull();
    expect(deniedView.getByText(/did not grant embedded frame access/i)).toBeTruthy();
    fireEvent.click(deniedView.getAllByRole("button", { name: "Open on The House ↗" })[0]!);
    expect(externalLinks).toEqual([
      "https://thehouse.game/games/lazy-blue-spark/replay/241",
      "https://thehouse.game/games/lazy-blue-spark/replay/113",
    ]);
    deniedView.unmount();

    const timelineView = render(
      <TimelineView
        data={{
          game: { slug: "lazy-blue-spark", title: "Lanterns in the Hall" },
          canonicalGameFacts: {
            player: { id: "p-1", name: "Violetta Ashcombe" },
            events: [
              {
                sequence: 113,
                round: 3,
                phase: "VOTE",
                eventType: "game.phase_entered",
                matchSources: ["canonicalPayload"],
                event: { type: "game.phase_entered", payload: { phase: "VOTE" } },
              },
            ],
          },
        }}
        nav={nav}
      />,
    );
    expect(timelineView.getByText("Entered VOTE (Round 3)")).toBeTruthy();
    expect(timelineView.queryByText("canonicalPayload")).toBeNull();
    fireEvent.click(timelineView.getByText("Entered VOTE (Round 3)"));
    expect(replays).toEqual([{
      slug: "lazy-blue-spark",
      title: "Lanterns in the Hall",
      sequence: 113,
      gameKind: "influence",
    }]);
    timelineView.unmount();
  });

  test("handles waiting/live controls, TurningPoints evidence loader, and Ask-about across remaining Explorer views", async () => {
    const externalLinks: string[] = [];
    const reloadedTurningPoints: string[] = [];
    const attached: Array<{ label: string; text: string; structured?: Record<string, unknown> }> = [];
    const nav = fakeNav({
      openExternal: async url => { externalLinks.push(url); return true; },
      openTurningPoints: async slug => { reloadedTurningPoints.push(slug); },
      attachContext: async (label, text, structured) => {
        attached.push({ label, text, structured });
        return true;
      },
    });

    // 1. Waiting & in-progress controls in GamesCatalogView + GameOverviewView
    const catalogView = render(
      <GamesCatalogView
        data={{
          collection: "public",
          games: [
            { id: "g-wait", slug: "waiting-lobby", gameKind: "influence", status: "waiting", href: "/games/waiting-lobby" },
            { id: "g-live", slug: "live-wolf", gameKind: "werewolf", status: "in_progress", href: "/games/live-wolf" },
          ],
        }}
        nav={nav}
      />,
    );
    fireEvent.click(catalogView.getByRole("button", { name: "Open Lobby ↗" }));
    expect(externalLinks).toEqual(["https://thehouse.game/games/waiting-lobby"]);
    expect(catalogView.getByRole("button", { name: "Watch Live" })).toBeTruthy();
    catalogView.unmount();

    const waitingOverview = render(
      <GameOverviewView
        data={{
          game: { id: "g-wait", slug: "waiting-lobby", title: "Lobby Match", gameKind: "influence", status: "waiting" },
        }}
        nav={nav}
      />,
    );
    expect(waitingOverview.getByRole("button", { name: "Open Lobby ↗" })).toBeTruthy();
    expect(waitingOverview.queryByRole("button", { name: "Round Stats" })).toBeNull();
    expect(waitingOverview.queryByRole("button", { name: "Jury Votes" })).toBeNull();
    expect(waitingOverview.queryByRole("button", { name: "Turning Points" })).toBeNull();
    await act(async () => {
      fireEvent.click(waitingOverview.getByRole("button", { name: "Ask about this" }));
    });
    expect(attached.at(-1)?.structured).toMatchObject({ kind: "game_overview" });
    expect(attached.at(-1)?.text).toContain("Lobby Match (slug: waiting-lobby, id: g-wait)");
    waitingOverview.unmount();

    // 2. Werewolf GameOverviewView passes ?audience=mystery fallback canonicalUrl to openReplay
    const werewolfReplays: unknown[] = [];
    const werewolfOverview = render(
      <GameOverviewView
        data={{
          game: { id: "g-ww", slug: "wolf-night", gameKind: "werewolf", status: "completed" },
        }}
        nav={fakeNav({
          openReplay: async opts => { werewolfReplays.push(opts); },
        })}
      />,
    );
    fireEvent.click(werewolfOverview.getByRole("button", { name: "Watch Replay" }));
    expect(werewolfReplays.at(-1)).toMatchObject({
      slug: "wolf-night",
      gameKind: "werewolf",
      canonicalUrl: "https://thehouse.game/games/wolf-night/replay?audience=mystery",
    });
    werewolfOverview.unmount();

    // 3. TurningPointsView shows "Load replay links" when evidence/sequences are absent
    const tpNoEvidence = render(
      <TurningPointsView
        data={{
          game: { slug: "lazy-blue-spark", title: "Lanterns in the Hall" },
          turningPoints: [
            {
              round: 10,
              type: "alliance_member_cut",
              confidence: "high",
              description: "Violetta cut Velvet.",
              players: [{ id: "p1", name: "Violetta" }],
            },
          ],
        }}
        nav={nav}
      />,
    );
    fireEvent.click(tpNoEvidence.getByRole("button", { name: "Load replay links" }));
    expect(reloadedTurningPoints).toEqual(["lazy-blue-spark"]);
    tpNoEvidence.unmount();

    // 4. Ask about this on PlayerProfileView, AlliancesView, TimelineView, and LearningReviewView
    const profileView = render(
      <PlayerProfileView
        data={{
          profile: {
            identity: { publicId: "pub-1", handle: "flick", displayName: "Flick" },
            career: { rating: 1320, gamesPlayed: 12, wins: 4 },
            agents: [],
          },
        }}
        nav={nav}
      />,
    );
    await act(async () => {
      fireEvent.click(profileView.getByRole("button", { name: "Ask about this" }));
    });
    expect(attached.at(-1)?.structured).toMatchObject({
      kind: "player_profile",
      handle: "flick",
      profileUrl: "https://thehouse.game/profile/flick",
    });
    expect(attached.at(-1)?.text).toContain("Profile URL: https://thehouse.game/profile/flick");
    profileView.unmount();

    const publicIdOnlyProfileView = render(
      <PlayerProfileView
        data={{
          profile: {
            identity: { publicId: "pub-2", displayName: "No Handle Player" },
            career: { rating: 1100, gamesPlayed: 3, wins: 1 },
            agents: [],
          },
        }}
        nav={nav}
      />,
    );
    await act(async () => {
      fireEvent.click(publicIdOnlyProfileView.getByRole("button", { name: "Ask about this" }));
    });
    expect(attached.at(-1)?.structured).toMatchObject({
      kind: "player_profile",
      publicId: "pub-2",
      profileUrl: "https://thehouse.game/profile/pub-2",
    });
    publicIdOnlyProfileView.unmount();

    const alliancesView = render(
      <AlliancesView
        data={{
          game: { id: "g1", slug: "lazy-blue-spark", title: "Lanterns in the Hall" },
          player: { id: "p1", name: "Violetta" },
          allianceFacts: {
            alliances: [{ id: "a1", name: "The Standing Pair", status: "broken", memberNames: ["Violetta", "Velvet"], createdRound: 3 }],
            proposals: [],
            huddles: [],
          },
        }}
        nav={nav}
      />,
    );
    await act(async () => {
      fireEvent.click(alliancesView.getByRole("button", { name: "Ask about this" }));
    });
    expect(attached.at(-1)?.structured).toMatchObject({ kind: "alliances", player: "Violetta" });
    expect(attached.at(-1)?.text).toContain("The Standing Pair");
    alliancesView.unmount();

    const timelineView = render(
      <TimelineView
        data={{
          game: { id: "g1", slug: "lazy-blue-spark", title: "Lanterns in the Hall" },
          canonicalGameFacts: {
            player: { id: "p1", name: "Violetta" },
            events: [
              { sequence: 113, round: 3, phase: "VOTE", eventType: "game.phase_entered", event: { payload: { phase: "VOTE" } } },
            ],
          },
        }}
        nav={nav}
      />,
    );
    await act(async () => {
      fireEvent.click(timelineView.getByRole("button", { name: "Ask about this" }));
    });
    expect(attached.at(-1)?.structured).toMatchObject({ kind: "player_timeline", player: "Violetta", eventCount: 1 });
    timelineView.unmount();

    const learningView = render(
      <LearningReviewView
        data={{
          review: {
            id: "rev-1",
            analysisStatus: "ready",
            stage: "complete",
            result: {
              recommendations: [{ id: "rec-1", title: { text: "Pivot earlier" }, rationale: { text: "Do not wait." } }],
              proposal: { field: "strategyStyle", before: "Passive.", after: { text: "Active." } },
            },
          },
        }}
        nav={nav}
      />,
    );
    await act(async () => {
      fireEvent.click(learningView.getByRole("button", { name: "Ask about this" }));
    });
    expect(attached.at(-1)?.structured).toMatchObject({ kind: "learning_review", reviewId: "rev-1" });
    expect(attached.at(-1)?.text).toContain("read_learning_review");
    learningView.unmount();
  });

  test("withThemeParam appends chrome=minimal for MCP game embeds and ReplayView syncs Cuts toggle over postMessage", async () => {
    expect(
      withThemeParam("https://thehouse.game/embed/mcp/games/g1/replay", "dark", { minimalChrome: true }),
    ).toBe("https://thehouse.game/embed/mcp/games/g1/replay?theme=dark&chrome=minimal");
    expect(
      withThemeParam("https://thehouse.game/embed/mcp/games/g1/replay?chrome=default", "light", { minimalChrome: true }),
    ).toBe("https://thehouse.game/embed/mcp/games/g1/replay?chrome=default&theme=light");
    expect(
      parseLiveEmbedStateMessage({
        type: "thehouse:embed:state",
        audience: "mystery",
        cutsCount: 3,
        cutsOpen: true,
        canonicalUrl: "https://thehouse.game/games/g1/replay",
      }),
    ).toEqual({
      audience: "mystery",
      cutsCount: 3,
      cutsOpen: true,
      canonicalUrl: "https://thehouse.game/games/g1/replay",
    });

    const posted: Array<{ data: unknown; origin: string }> = [];
    const view = render(
      <ReplayView
        data={{
          mode: "game",
          webOrigin: "https://thehouse.game",
          embedUrl: "https://thehouse.game/embed/mcp/games/g1/replay",
          canonicalUrl: "https://thehouse.game/games/g1/replay",
          game: {
            id: "g1",
            slug: "g1",
            title: "Favors, Questions, and Fine Print",
            gameKind: "influence",
            status: "completed",
            visibility: "public",
          },
          cuts: [
            { id: "c1", title: "Cut One" },
            { id: "c2", title: "Cut Two" },
          ],
          recentGames: [],
        }}
        nav={fakeNav()}
        theme="dark"
      />,
    );

    const iframe = view.container.querySelector("iframe") as HTMLIFrameElement;
    expect(iframe.src).toBe("https://thehouse.game/embed/mcp/games/g1/replay?theme=dark&chrome=minimal");

    const fakeContentWindow = {
      postMessage: (data: unknown, origin: string) => {
        posted.push({ data, origin });
      },
    };
    Object.defineProperty(iframe, "contentWindow", { configurable: true, value: fakeContentWindow });

    const cutsButton = view.getByRole("button", { name: "House Cuts (2 moments)" });
    expect(cutsButton.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(cutsButton);
    expect(posted.at(-1)).toEqual({
      data: { type: "thehouse:embed:config", cutsOpen: "toggle" },
      origin: "https://thehouse.game",
    });

    // Live state updates from the iframe keep Cuts count and open state synced
    act(() => {
      window.dispatchEvent(
        new MessageEvent("message", {
          origin: "https://thehouse.game",
          source: fakeContentWindow as unknown as MessageEventSource,
          data: {
            type: "thehouse:embed:state",
            audience: "public",
            cutsCount: 4,
            cutsOpen: true,
            canonicalUrl: "https://thehouse.game/games/g1/replay",
          },
        }),
      );
    });
    const updatedCutsButton = view.getByRole("button", { name: "House Cuts (4 moments)" });
    expect(updatedCutsButton.getAttribute("aria-expanded")).toBe("true");
  });
});

describe("House Visuals enrichment & standee primitives", () => {
  beforeEach(() => {
    dom = new Window({ url: "https://thehouse.game/" });
    Object.defineProperty(globalThis, "window", { configurable: true, value: dom });
    Object.defineProperty(globalThis, "document", { configurable: true, value: dom.document });
    Object.defineProperty(globalThis, "navigator", { configurable: true, value: dom.navigator });
    Object.defineProperty(globalThis, "HTMLElement", { configurable: true, value: dom.HTMLElement });
    Object.defineProperty(globalThis, "Element", { configurable: true, value: dom.Element });
    Object.defineProperty(globalThis, "Node", { configurable: true, value: dom.Node });
    Object.defineProperty(globalThis, "Event", { configurable: true, value: dom.Event });
    Object.defineProperty(globalThis, "MessageEvent", { configurable: true, value: dom.MessageEvent });
  });

  afterEach(() => {
    cleanup();
    dom.close();
    for (const [key, descriptor] of savedGlobals) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  });

  test("parseHouseVisualsMeta parses v1 payload and ignores invalid versions", () => {
    expect(parseHouseVisualsMeta(undefined)).toBeUndefined();
    expect(parseHouseVisualsMeta({ houseVisuals: { schemaVersion: 2 } })).toBeUndefined();

    const parsed = parseHouseVisualsMeta({
      houseVisuals: {
        schemaVersion: 1,
        gameKind: "influence",
        backdropUrl: "/api/games/g1/visual/artifacts/main.webp",
        players: {
          "finn": {
            id: "p1",
            name: "Finn",
            avatarUrl: "/api/public/agents/a1/art?kind=portrait",
            fullBodyUrl: "/api/public/agents/a1/art?kind=full-body",
            personaKey: "finn",
          },
        },
        games: {
          "spark-match": {
            gameId: "g1",
            slug: "spark-match",
            gameKind: "werewolf",
            backdropUrl: "/visual/werewolf/lantern-village.webp",
            cast: [{ name: "Vera", avatarUrl: "/avatars/personas/vera.png" }],
          },
        },
      },
    });

    expect(parsed?.schemaVersion).toBe(1);
    expect(parsed?.gameKind).toBe("influence");
    expect(parsed?.players?.finn?.fullBodyUrl).toBe("/api/public/agents/a1/art?kind=full-body");
    expect(parsed?.games?.["spark-match"]?.cast[0]?.name).toBe("Vera");
    expect(resolveTurningPointPlateUrl("betrayal_vote", "https://thehouse.game")).toBe(
      "https://thehouse.game/house-highlights/generated/betrayal-vote.jpg",
    );
  });

  test("ContestantAvatar cascades from broken portrait to persona avatar to monogram", () => {
    const view = render(
      <ContestantAvatar
        name="Lyra Vance"
        avatarUrl="https://thehouse.game/broken.png"
        personaKey="lyra"
        webOrigin="https://thehouse.game"
      />,
    );
    const img1 = view.container.querySelector("img") as HTMLImageElement;
    expect(img1.src).toBe("https://thehouse.game/broken.png");

    fireEvent.error(img1);
    const img2 = view.container.querySelector("img") as HTMLImageElement;
    expect(img2.src).toBe("https://thehouse.game/avatars/personas/lyra.png");

    fireEvent.error(img2);
    expect(view.container.querySelector("img")).toBeNull();
    expect(view.getByText("LV")).toBeTruthy();
  });

  test("CharacterStandee supports hero cutoff and full 4:5 studio framing with fallback", () => {
    const heroView = render(
      <CharacterStandee
        name="Finn"
        fullBodyUrl="https://thehouse.game/api/public/agents/a1/art?kind=full-body"
        avatarUrl="https://thehouse.game/api/public/agents/a1/art?kind=portrait"
        variant="hero"
        ring="winner"
      />,
    );
    const wrapper = heroView.container.querySelector(".house-standee-hero") as HTMLElement;
    expect(wrapper.getAttribute("data-standee-variant")).toBe("hero");
    expect(wrapper.getAttribute("data-standee-kind")).toBe("full-body");
    const bodyImg = heroView.container.querySelector("img.house-standee-body") as HTMLImageElement;
    expect(bodyImg.src).toContain("kind=full-body");

    // Fall back from full-body to portrait on error
    fireEvent.error(bodyImg);
    expect(wrapper.getAttribute("data-standee-kind")).toBe("portrait");
    const portraitImg = heroView.container.querySelector("img.house-standee-portrait") as HTMLImageElement;
    expect(portraitImg.src).toContain("kind=portrait");
    heroView.unmount();

    const fullView = render(
      <CharacterStandee
        name="Nova"
        variant="full"
      />,
    );
    expect(fullView.container.querySelector(".house-standee-full")).toBeTruthy();
    expect(fullView.getByText("NO")).toBeTruthy();
  });

  test("GamesCatalogView, GameOverviewView, JuryBreakdownView, SeasonStandingsView, and PlayerProfileView render House visuals", () => {
    const visuals = parseHouseVisualsMeta({
      houseVisuals: {
        schemaVersion: 1,
        gameKind: "influence",
        backdropUrl: "/api/games/g1/visual/artifacts/main.webp",
        players: {
          finn: {
            id: "p1",
            name: "Finn",
            avatarUrl: "/api/public/agents/a1/art?kind=portrait",
            fullBodyUrl: "/api/public/agents/a1/art?kind=full-body",
          },
          nyx: {
            id: "p2",
            name: "Nyx",
            avatarUrl: "/api/public/agents/a2/art?kind=portrait",
            fullBodyUrl: "/api/public/agents/a2/art?kind=full-body",
          },
          lyra: {
            id: "p3",
            name: "Lyra",
            avatarUrl: "/api/public/agents/a3/art?kind=portrait",
            fullBodyUrl: "/api/public/agents/a3/art?kind=full-body",
          },
        },
        games: {
          "spark-1": {
            gameId: "g1",
            slug: "spark-1",
            gameKind: "influence",
            backdropUrl: "/api/games/g1/visual/artifacts/main.webp",
            cast: [
              { id: "p1", name: "Finn", avatarUrl: "/api/public/agents/a1/art?kind=portrait" },
              { id: "p2", name: "Nyx", avatarUrl: "/api/public/agents/a2/art?kind=portrait" },
            ],
          },
        },
      },
    });

    const catalog = render(
      <GamesCatalogView
        data={{
          collection: "public",
          games: [{ id: "g1", slug: "spark-1", title: "Favors & Fine Print", gameKind: "influence", status: "completed" }],
        }}
        nav={fakeNav({ visuals })}
      />,
    );
    expect(catalog.container.querySelector(".episode-card-bg")?.getAttribute("src")).toBe(
      "https://thehouse.game/api/games/g1/visual/artifacts/main.webp",
    );
    expect(catalog.container.querySelectorAll(".episode-card-cast img").length).toBe(2);
    catalog.unmount();

    const overview = render(
      <GameOverviewView
        data={{
          game: { id: "g1", slug: "spark-1", title: "Favors & Fine Print", gameKind: "influence", status: "completed" },
          postgame: { summary: { winner: { id: "p1", name: "Finn" } } },
        }}
        nav={fakeNav({ visuals })}
      />,
    );
    expect(overview.container.querySelector(".house-standee-hero img.house-standee-body")?.getAttribute("src")).toBe(
      "https://thehouse.game/api/public/agents/a1/art?kind=full-body",
    );
    overview.unmount();

    const jury = render(
      <JuryBreakdownView
        data={{
          game: { id: "g1", slug: "spark-1", title: "Favors & Fine Print" },
          jury: {
            winner: { id: "p1", name: "Finn" },
            finalVote: {
              voteCounts: [
                { player: { id: "p1", name: "Finn" }, votes: 3 },
                { player: { id: "p2", name: "Nyx" }, votes: 2 },
              ],
            },
            perJurorVotes: [{ juror: { id: "p3", name: "Lyra" }, finalist: { id: "p1", name: "Finn" } }],
          },
        }}
        nav={fakeNav({ visuals })}
      />,
    );
    expect(jury.container.querySelectorAll(".finalist-card").length).toBe(2);
    expect(jury.container.querySelector(".finalist-card-winner")).toBeTruthy();
    jury.unmount();

    const standings = render(
      <SeasonStandingsView
        data={{
          season: { name: "Season 1", status: "active" },
          agentStandings: [
            { rank: 1, agentName: "Finn", totalPoints: 40, wins: 3, gamesPlayed: 5 },
            { rank: 2, agentName: "Nyx", totalPoints: 32, wins: 2, gamesPlayed: 5 },
            { rank: 3, agentName: "Lyra", totalPoints: 28, wins: 1, gamesPlayed: 5 },
          ],
          architectStandings: [],
        }}
        nav={fakeNav({ visuals })}
      />,
    );
    expect(standings.container.querySelectorAll(".podium-card").length).toBe(3);
    standings.unmount();

    const profile = render(
      <PlayerProfileView
        data={{
          profile: {
            identity: { displayName: "Flick", handle: "flick" },
            agents: [
              {
                name: "Finn",
                avatarUrl: "/api/public/agents/a1/art?kind=portrait",
                fullBodyImageUrl: "/api/public/agents/a1/art?kind=full-body",
                competition: { wins: 3, gamesPlayed: 5 },
              },
            ],
          },
        }}
        nav={fakeNav()}
      />,
    );
    expect(profile.container.querySelector(".character-card img.house-standee-body")?.getAttribute("src")).toBe(
      "https://thehouse.game/api/public/agents/a1/art?kind=full-body",
    );
    profile.unmount();
  });
});

describe("MCP App wake & loading activity indicator", () => {
  interface ScheduledTimer {
    id: number;
    at: number;
    delay: number;
    fn: () => void;
    cleared: boolean;
  }

  function installDeterministicTimers() {
    const origSetTimeout = globalThis.setTimeout;
    const origClearTimeout = globalThis.clearTimeout;
    let now = 0;
    let nextId = 1;
    const timers = new Map<number, ScheduledTimer>();

    globalThis.setTimeout = ((fn: (...args: unknown[]) => void, delay = 0) => {
      const id = nextId++;
      const normalizedDelay = Math.max(0, Number(delay) || 0);
      timers.set(id, {
        id,
        at: now + normalizedDelay,
        delay: normalizedDelay,
        fn: () => fn(),
        cleared: false,
      });
      return id as unknown as ReturnType<typeof setTimeout>;
    }) as unknown as typeof setTimeout;

    globalThis.clearTimeout = ((id: ReturnType<typeof setTimeout> | undefined) => {
      if (id === undefined) return;
      const entry = timers.get(Number(id));
      if (entry) {
        entry.cleared = true;
        timers.delete(Number(id));
      }
    }) as typeof clearTimeout;

    return {
      advanceBy(ms: number) {
        now += ms;
        while (true) {
          const due = [...timers.values()]
            .filter(t => !t.cleared && t.at <= now)
            .sort((a, b) => a.at - b.at || a.id - b.id);
          const next = due[0];
          if (!next) break;
          timers.delete(next.id);
          next.fn();
        }
      },
      pendingCount() {
        return timers.size;
      },
      pendingWakeCount() {
        return [...timers.values()].filter(
          t => t.delay === DEFAULT_HOUSE_WAKE_THRESHOLDS.wakingMs
            || t.delay === DEFAULT_HOUSE_WAKE_THRESHOLDS.extendedMs,
        ).length;
      },
      restore() {
        globalThis.setTimeout = origSetTimeout;
        globalThis.clearTimeout = origClearTimeout;
      },
    };
  }

  function createFakeMcpHook(options: {
    theme?: "dark" | "light";
    isInline?: boolean;
    connectionError?: string | null;
    callTool?: (name: string, args?: Record<string, unknown>) => Promise<McpToolCallResult>;
  } = {}) {
    let callbacks: UseHouseMcpAppOptions | null = null;
    const toolCalls: Array<{ name: string; args: Record<string, unknown> }> = [];
    const handle: HouseMcpAppHandle = {
      app: null,
      isConnected: !options.connectionError,
      connectionError: options.connectionError ?? null,
      theme: options.theme ?? "dark",
      hostContext: undefined,
      features: {
        canCallTools: true,
        canSendMessage: true,
        canUpdateModelContext: true,
        canOpenLinks: true,
        canToggleFullscreen: false,
        isFixedHeight: false,
        isInline: options.isInline ?? true,
      },
      callTool: async (name, args = {}) => {
        toolCalls.push({ name, args });
        if (options.callTool) return options.callTool(name, args);
        return { structuredContent: { collection: "public", games: [] } };
      },
      sendMessage: async () => true,
      updateContext: async () => true,
      openLink: async () => true,
      requestDisplayMode: async () => null,
    };
    const useMcpApp = (opts: UseHouseMcpAppOptions): HouseMcpAppHandle => {
      callbacks = opts;
      return handle;
    };
    return {
      useMcpApp,
      toolCalls,
      emitToolInput: (args: Record<string, unknown> = {}) => callbacks?.onToolInput?.(args),
      emitToolResult: (result: McpToolCallResult) => callbacks?.onToolResult?.(result),
      emitToolCancelled: (reason?: string) => callbacks?.onToolCancelled?.(reason),
    };
  }

  test("HouseWakeActivity escalates from initial to waking to extended and cleans up timers on unmount", () => {
    const timers = installDeterministicTimers();
    try {
      const view = render(
        <HouseWakeActivity
          variant="panel"
          label="Connecting to The House…"
        />,
      );

      const status = view.getByRole("status");
      expect(status.getAttribute("aria-live")).toBe("polite");
      expect(status.getAttribute("aria-busy")).toBeNull();
      expect(status.getAttribute("data-wake-stage")).toBe("initial");
      expect(view.getByText("Connecting to The House…")).toBeTruthy();
      expect(view.container.querySelector(".house-wake-emblem svg")).toBeTruthy();
      expect(view.queryByText("Cold start")).toBeNull();
      expect(timers.pendingCount()).toBe(2);

      // Escalate to waking stage after ~3s
      act(() => {
        timers.advanceBy(DEFAULT_HOUSE_WAKE_THRESHOLDS.wakingMs);
      });
      expect(status.getAttribute("data-wake-stage")).toBe("waking");
      expect(view.getByText("Waking The House…")).toBeTruthy();
      expect(view.getByText(/10–15s/)).toBeTruthy();
      expect(view.getByText("Cold start")).toBeTruthy();
      expect(timers.pendingCount()).toBe(1);

      // Escalate to extended stage after ~11s
      act(() => {
        timers.advanceBy(DEFAULT_HOUSE_WAKE_THRESHOLDS.extendedMs - DEFAULT_HOUSE_WAKE_THRESHOLDS.wakingMs);
      });
      expect(status.getAttribute("data-wake-stage")).toBe("extended");
      expect(view.getByText("Almost ready…")).toBeTruthy();
      expect(timers.pendingCount()).toBe(0);

      // Re-mount active and unmount early to verify timer cleanup
      view.unmount();
      const earlyUnmount = render(
        <HouseWakeActivity variant="inline" label="Loading games…" />,
      );
      expect(timers.pendingCount()).toBe(2);
      earlyUnmount.unmount();
      expect(timers.pendingCount()).toBe(0);
    } finally {
      timers.restore();
    }
  });

  test("ExplorerApp shows staged initial wake UX, clears timers on data arrival, and shows in-view loading transitions", async () => {
    const timers = installDeterministicTimers();
    try {
      let resolveOpenGame!: (result: McpToolCallResult) => void;
      const fake = createFakeMcpHook({
        theme: "light",
        isInline: true,
        callTool: () => new Promise<McpToolCallResult>(resolve => {
          resolveOpenGame = resolve;
        }),
      });

      const view = render(<ExplorerApp useMcpApp={fake.useMcpApp} />);

      // Initial state: Connecting to The House… with animated emblem & accessible status
      const initialStatus = view.getByRole("status");
      expect(initialStatus.getAttribute("data-wake-variant")).toBe("panel");
      expect(initialStatus.getAttribute("data-wake-stage")).toBe("initial");
      expect(view.getByText("Connecting to The House…")).toBeTruthy();
      expect(view.container.querySelector(".explorer-shell")?.getAttribute("data-theme")).toBe("light");

      // Incoming tool input updates label without resetting the accumulated wake timer
      act(() => {
        timers.advanceBy(2_000);
        fake.emitToolInput({});
      });
      expect(view.getByText("Loading House data…")).toBeTruthy();
      expect(initialStatus.getAttribute("data-wake-stage")).toBe("initial");

      // 1s later (3s total), escalates to Waking The House…
      act(() => {
        timers.advanceBy(1_000);
      });
      expect(view.getByRole("status").getAttribute("data-wake-stage")).toBe("waking");
      expect(view.getByText("Waking The House…")).toBeTruthy();
      expect(view.getByText(/10–15s/)).toBeTruthy();

      // Tool result arrives: loading panel unmounts, timers clear, catalog renders
      act(() => {
        fake.emitToolResult({
          structuredContent: {
            collection: "public",
            games: [
              {
                id: "g-1",
                slug: "silver-oath",
                title: "The Silver Oath",
                gameKind: "influence",
                status: "completed",
              },
            ],
          },
        });
      });
      expect(view.queryByTestId("house-mcp-loading")).toBeNull();
      expect(timers.pendingCount()).toBe(0);
      expect(view.getByText("The Silver Oath")).toBeTruthy();

      // Clicking Inspect on a loaded game shows compact inline loading indicator and escalates if slow
      fireEvent.click(view.getByRole("button", { name: "Inspect" }));
      const inlineStatus = view.getByRole("status");
      expect(inlineStatus.getAttribute("data-wake-variant")).toBe("inline");
      expect(inlineStatus.getAttribute("data-wake-stage")).toBe("initial");
      expect(view.getByText("Loading match brief…")).toBeTruthy();
      expect(timers.pendingCount()).toBe(2);

      act(() => {
        timers.advanceBy(DEFAULT_HOUSE_WAKE_THRESHOLDS.wakingMs);
      });
      expect(view.getByRole("status").getAttribute("data-wake-stage")).toBe("waking");
      expect(view.getByText("Waking The House…")).toBeTruthy();

      // Tool completes: inline loader unmounts, timers clear, GameOverviewView renders
      await act(async () => {
        resolveOpenGame({
          structuredContent: {
            game: { id: "g-1", slug: "silver-oath", title: "The Silver Oath", status: "completed", gameKernel: "format" },
            postgame: {
              executiveSummary: [{ text: "Nyx clinched the jury." }],
              summary: { winner: { id: "p1", name: "Nyx" } },
            },
          },
        });
      });
      expect(view.queryByTestId("house-mcp-loading")).toBeNull();
      expect(timers.pendingCount()).toBe(0);
      expect(view.getByText("• Nyx clinched the jury.")).toBeTruthy();

      view.unmount();
    } finally {
      timers.restore();
    }
  });

  test("ExplorerApp hides spinner on MCP host connectionError and cancellation", () => {
    const timers = installDeterministicTimers();
    try {
      const disconnected = createFakeMcpHook({ connectionError: "Host timeout" });
      const errView = render(<ExplorerApp useMcpApp={disconnected.useMcpApp} />);
      expect(errView.queryByTestId("house-mcp-loading")).toBeNull();
      expect(errView.getByText(/Host timeout/)).toBeTruthy();
      expect(timers.pendingCount()).toBe(0);
      errView.unmount();

      const cancellable = createFakeMcpHook();
      const cancelView = render(<ExplorerApp useMcpApp={cancellable.useMcpApp} />);
      expect(cancelView.getByTestId("house-mcp-loading")).toBeTruthy();
      act(() => {
        cancellable.emitToolCancelled("User stopped");
      });
      expect(cancelView.queryByTestId("house-mcp-loading")).toBeNull();
      expect(cancelView.getByText("Cancelled: User stopped")).toBeTruthy();
      expect(timers.pendingCount()).toBe(0);
      cancelView.unmount();
    } finally {
      timers.restore();
    }
  });

  test("PlaybackApp renders staged wake panel on initial load and inline strip when switching matches", async () => {
    const timers = installDeterministicTimers();
    try {
      let resolveSwitch!: (result: McpToolCallResult) => void;
      const fake = createFakeMcpHook({
        theme: "dark",
        callTool: () => new Promise<McpToolCallResult>(resolve => {
          resolveSwitch = resolve;
        }),
      });

      const view = render(<PlaybackApp useMcpApp={fake.useMcpApp} />);
      const status = view.getByRole("status");
      expect(status.getAttribute("data-wake-variant")).toBe("panel");
      expect(view.getByText("Loading replay viewer…")).toBeTruthy();

      act(() => {
        timers.advanceBy(DEFAULT_HOUSE_WAKE_THRESHOLDS.wakingMs);
      });
      expect(view.getByText("Waking The House…")).toBeTruthy();

      act(() => {
        fake.emitToolResult({
          structuredContent: {
            mode: "game",
            webOrigin: "https://thehouse.game",
            embedUrl: "https://thehouse.game/embed/mcp/games/g1/replay",
            canonicalUrl: "https://thehouse.game/games/g1/replay",
            game: {
              id: "g1",
              slug: "g1",
              title: "Lanterns & Lies",
              gameKind: "influence",
              status: "completed",
              visibility: "public",
            },
            cuts: [],
            recentGames: [
              { slug: "g2", title: "Moonlit Pact", gameKind: "werewolf", status: "completed" },
            ],
          },
        });
      });
      expect(view.queryByTestId("house-mcp-loading")).toBeNull();
      expect(timers.pendingWakeCount()).toBe(0);
      expect(view.getByRole("heading", { name: "Lanterns & Lies" })).toBeTruthy();

      // Switch match triggers inline loading strip inside playback shell
      fireEvent.change(view.getByLabelText("Switch match"), { target: { value: "g2" } });
      expect(view.getByRole("status").getAttribute("data-wake-variant")).toBe("inline");
      expect(view.getByText("Loading replay…")).toBeTruthy();
      expect(timers.pendingWakeCount()).toBe(2);

      await act(async () => {
        resolveSwitch({
          structuredContent: {
            mode: "game",
            webOrigin: "https://thehouse.game",
            embedUrl: "https://thehouse.game/embed/mcp/games/g2/replay?audience=mystery",
            canonicalUrl: "https://thehouse.game/games/g2/replay?audience=mystery",
            game: {
              id: "g2",
              slug: "g2",
              title: "Moonlit Pact",
              gameKind: "werewolf",
              status: "completed",
              visibility: "public",
            },
            audience: "mystery",
            cuts: [],
            recentGames: [],
          },
        });
      });
      expect(view.queryByTestId("house-mcp-loading")).toBeNull();
      expect(timers.pendingWakeCount()).toBe(0);
      expect(view.getByRole("heading", { name: "Moonlit Pact" })).toBeTruthy();
      view.unmount();
    } finally {
      timers.restore();
    }
  });

  test("PlaybackApp ignores stale out-of-order match switches and keeps loading strip until the latest resolves", async () => {
    const timers = installDeterministicTimers();
    try {
      const pending = new Map<string, (result: McpToolCallResult) => void>();
      const fake = createFakeMcpHook({
        theme: "dark",
        callTool: (_name, args) => new Promise<McpToolCallResult>(resolve => {
          pending.set(String(args?.gameIdOrSlug), resolve);
        }),
      });

      const view = render(<PlaybackApp useMcpApp={fake.useMcpApp} />);
      act(() => {
        fake.emitToolResult({
          structuredContent: {
            mode: "game",
            webOrigin: "https://thehouse.game",
            embedUrl: "https://thehouse.game/embed/mcp/games/g1/replay",
            canonicalUrl: "https://thehouse.game/games/g1/replay",
            game: {
              id: "g1",
              slug: "g1",
              title: "Lanterns & Lies",
              gameKind: "influence",
              status: "completed",
              visibility: "public",
            },
            cuts: [],
            recentGames: [
              { slug: "g2", title: "Moonlit Pact", gameKind: "werewolf", status: "completed" },
              { slug: "g3", title: "Crimson Court", gameKind: "influence", status: "completed" },
            ],
          },
        });
      });

      // Fire two overlapping match switches before either resolves
      const select = view.getByLabelText("Switch match");
      fireEvent.change(select, { target: { value: "g2" } });
      fireEvent.change(select, { target: { value: "g3" } });
      expect(pending.has("g2")).toBe(true);
      expect(pending.has("g3")).toBe(true);
      expect(view.getByRole("status").getAttribute("data-wake-variant")).toBe("inline");

      // Older request (g2) resolves first: must be ignored and loading strip must persist
      await act(async () => {
        pending.get("g2")!({
          structuredContent: {
            mode: "game",
            webOrigin: "https://thehouse.game",
            embedUrl: "https://thehouse.game/embed/mcp/games/g2/replay",
            canonicalUrl: "https://thehouse.game/games/g2/replay",
            game: {
              id: "g2",
              slug: "g2",
              title: "Moonlit Pact",
              gameKind: "werewolf",
              status: "completed",
              visibility: "public",
            },
            cuts: [],
            recentGames: [],
          },
        });
      });
      expect(view.getByRole("status").getAttribute("data-wake-variant")).toBe("inline");
      expect(view.getByRole("heading", { name: "Lanterns & Lies" })).toBeTruthy();

      // Latest request (g3) resolves: commits Crimson Court and dismisses loading strip
      await act(async () => {
        pending.get("g3")!({
          structuredContent: {
            mode: "game",
            webOrigin: "https://thehouse.game",
            embedUrl: "https://thehouse.game/embed/mcp/games/g3/replay",
            canonicalUrl: "https://thehouse.game/games/g3/replay",
            game: {
              id: "g3",
              slug: "g3",
              title: "Crimson Court",
              gameKind: "influence",
              status: "completed",
              visibility: "public",
            },
            cuts: [],
            recentGames: [],
          },
        });
      });
      expect(view.queryByTestId("house-mcp-loading")).toBeNull();
      expect(timers.pendingWakeCount()).toBe(0);
      expect(view.getByRole("heading", { name: "Crimson Court" })).toBeTruthy();
      view.unmount();
    } finally {
      timers.restore();
    }
  });
});

describe("Producer Studio hydrated visuals, live job progress, and moments", () => {
  test("resolveSafeImageUrl allows raster data URIs and rejects SVG data URIs", () => {
    expect(resolveSafeImageUrl("data:image/jpeg;base64,/9j/4AAQSkZJRg==")).toBe(
      "data:image/jpeg;base64,/9j/4AAQSkZJRg==",
    );
    expect(resolveSafeImageUrl("data:image/png;base64,iVBORw0KGgo=")).toBe(
      "data:image/png;base64,iVBORw0KGgo=",
    );
    expect(resolveSafeImageUrl("data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=")).toBeUndefined();
    expect(resolveSafeImageUrl("javascript:alert(1)")).toBeUndefined();
  });

  test("ProducerScenesView renders hydrated scene images, unpublished badge, participant chips, and short keys", () => {
    const openProductionScene = mock(async () => {});
    const nav: ExplorerNav = {
      ...fakeNav(),
      openProductionScene,
      toolArgs: { gameIdOrSlug: "g-1", audience: "public" },
      visuals: parseHouseVisualsMeta({
        houseVisuals: {
          schemaVersion: 1,
          gameKind: "influence",
          players: {
            sage: { id: "p-sage", name: "Sage", avatarUrl: "/api/public/agents/a1/art?kind=portrait" },
            lyra: { id: "p-lyra", name: "Lyra", personaKey: "lyra" },
          },
          sceneImages: {
            "sha256:8f75c3dce510b99de7cf9bebb9225d3600000000000000000000000000000001":
              "data:image/jpeg;base64,/9j/4AAQSkZJRg==",
          },
        },
      }),
    };

    const view = render(
      <ProducerScenesView
        data={{
          status: "ok",
          gameId: "g-1",
          total: 2,
          items: [
            {
              key: "sha256:8f75c3dce510b99de7cf9bebb9225d3600000000000000000000000000000001",
              roomName: "Diary Room · Sage",
              round: 1,
              available: false,
              latestVersion: 1,
              participants: [{ id: "p-sage", name: "Sage" }],
              activeJob: null,
            },
            {
              key: "sha256:dfc32ce67358ae26c0257001358d882000000000000000000000000000000002",
              roomName: "Diary Room · Lyra",
              round: 1,
              available: false,
              latestVersion: null,
              participants: [{ id: "p-lyra", name: "Lyra" }],
              activeJob: null,
            },
          ],
        }}
        nav={nav}
      />,
    );

    const imgs = view.container.querySelectorAll("img.episode-card-bg");
    expect(imgs.length).toBe(1);
    expect((imgs[0] as HTMLImageElement).src).toContain("data:image/jpeg;base64,");
    expect(view.getByText("unpublished")).toBeTruthy();
    expect(view.getByText("missing")).toBeTruthy();
    expect(view.getByText("8f75c3dc…")).toBeTruthy();
    expect(view.container.textContent).not.toContain("sha256:8f75c3dce510b99de7cf9bebb9225d36");
    expect(view.getByText("Lyra")).toBeTruthy();

    fireEvent.click(view.getByText("Diary Room · Sage"));
    expect(openProductionScene).toHaveBeenCalledWith({
      gameIdOrSlug: "g-1",
      audience: "public",
      sceneKey: "sha256:8f75c3dce510b99de7cf9bebb9225d3600000000000000000000000000000001",
    });
    view.unmount();

    // When published v1 is shown while unpublished v2 exists, card stamps v1 (not v2) and flags v2 draft
    const draftMismatchView = render(
      <ProducerScenesView
        data={{
          status: "ok",
          gameId: "g-1",
          total: 1,
          items: [
            {
              key: "sha256:pub-v1-draft-v2",
              roomName: "Diary Room · Sage",
              round: 1,
              available: true,
              latestVersion: 2,
              participants: [],
              activeJob: null,
            },
          ],
        }}
        nav={{
          ...fakeNav(),
          toolArgs: { gameIdOrSlug: "g-1", audience: "public" },
          visuals: parseHouseVisualsMeta({
            houseVisuals: {
              schemaVersion: 1,
              sceneImages: { "sha256:pub-v1-draft-v2": "/api/games/g-1/visual/artifacts/v1-art" },
              sceneImageVersions: { "sha256:pub-v1-draft-v2": 1 },
            },
          }),
        }}
      />,
    );
    expect(draftMismatchView.getByText("v1")).toBeTruthy();
    expect(draftMismatchView.getByText("v2 draft")).toBeTruthy();
    expect(draftMismatchView.getByText("published")).toBeTruthy();
    expect(draftMismatchView.queryByText("v2")).toBeNull();
    draftMismatchView.unmount();
  });

  test("ProducerScenesView shows live progress stepper, candidate image, and ready versions", async () => {
    const refreshCurrentTool = mock(async () => ({ status: "ok" as const }));
    const nav: ExplorerNav = {
      ...fakeNav(),
      refreshCurrentTool,
      toolArgs: {
        gameIdOrSlug: "g-1",
        audience: "public",
        sceneKey: "sha256:46cf1798830f463fc4b399c96fbaf3b215eda4800f559258c6d5542a666a8efc",
      },
      visuals: parseHouseVisualsMeta({
        houseVisuals: {
          schemaVersion: 1,
          gameKind: "influence",
          candidateImages: {
            "sha256:46cf1798830f463fc4b399c96fbaf3b215eda4800f559258c6d5542a666a8efc":
              "data:image/jpeg;base64,/9j/4AAQSkZJRg==",
          },
        },
      }),
    };

    const view = render(
      <ProducerScenesView
        data={{
          status: "ok",
          gameId: "g-1",
          scene: {
            key: "sha256:46cf1798830f463fc4b399c96fbaf3b215eda4800f559258c6d5542a666a8efc",
            roomName: "Tribunal",
            round: 6,
            available: false,
            latestVersion: null,
            participants: [{ id: "p-1", name: "Sage" }],
            activeJob: { id: "j-1", status: "verifying", step: "verifying:identities", version: 1 },
          },
          jobs: [{ id: "j-1", status: "verifying", step: "verifying:identities", version: 1 }],
          versions: [],
          publications: [],
        }}
        nav={nav}
      />,
    );

    expect(view.getByText("Tribunal")).toBeTruthy();
    expect(view.getByText("verifying")).toBeTruthy();
    expect(view.getByText("Verifying cast identities")).toBeTruthy();
    expect(view.getByText(/Candidate · Verifying cast identities/)).toBeTruthy();
    expect(view.getByRole("progressbar").getAttribute("aria-valuenow")).toBe("76");
    expect(view.container.querySelector("img.scene-hero-img")).toBeTruthy();

    fireEvent.click(view.getByRole("button", { name: "Refresh" }));
    expect(refreshCurrentTool).toHaveBeenCalledWith("read_production_scene", {
      gameIdOrSlug: "g-1",
      audience: "public",
      sceneKey: "sha256:46cf1798830f463fc4b399c96fbaf3b215eda4800f559258c6d5542a666a8efc",
    });
    view.unmount();

    // Verify existing verified version is NOT mislabeled as Candidate during a queued regeneration,
    // and that refresh preserves versionId, groupIndex, offset, and limit (F-002 & F-004).
    const refreshPreserved = mock(async () => ({ status: "ok" as const }));
    const inspectedView = render(
      <ProducerScenesView
        data={{
          status: "ok",
          gameId: "g-1",
          scene: {
            key: "sha256:abc",
            roomName: "Lobby",
            round: 1,
            available: true,
            latestVersion: 1,
            participants: [],
            activeJob: { id: "j-2", status: "queued", step: "queued", version: 2 },
          },
          selectedVersion: { id: "v-1", version: 1, groupCount: 2 },
          jobs: [{ id: "j-2", status: "queued", step: "queued", version: 2 }],
          versions: [{ id: "v-1", version: 1, groupCount: 2 }],
          publications: [{ id: "pub-1", versionId: "v-1", revision: 1, audience: "public" }],
        }}
        nav={{
          ...fakeNav(),
          refreshCurrentTool: refreshPreserved,
          toolArgs: {
            gameIdOrSlug: "g-1",
            audience: "public",
            sceneKey: "sha256:abc",
            versionId: "v-1",
            groupIndex: 1,
            offset: 5,
            limit: 10,
          },
          visuals: parseHouseVisualsMeta({
            houseVisuals: {
              schemaVersion: 1,
              versionImages: { "v-1": "/api/games/g-1/visual/artifacts/art-1" },
            },
          }),
        }}
      />,
    );
    expect(inspectedView.container.textContent).not.toContain("Candidate ·");
    expect(inspectedView.getByText("Published v1")).toBeTruthy();
    fireEvent.click(inspectedView.getByRole("button", { name: "Refresh" }));
    expect(refreshPreserved).toHaveBeenCalledWith("read_production_scene", {
      gameIdOrSlug: "g-1",
      audience: "public",
      sceneKey: "sha256:abc",
      versionId: "v-1",
      groupIndex: 1,
      offset: 5,
      limit: 10,
    });
    inspectedView.unmount();

    // Verify rejected generation receipts render feedback and do not poll (F-003).
    const rejectedPoll = mock(async () => ({ status: "ok" as const }));
    const rejectedView = render(
      <ProducerScenesView
        data={{
          status: "ok",
          gameId: "g-1",
          receipt: {
            accepted: false,
            code: "stale_version",
            message: "Expected version 1 does not match latest version 2.",
          },
        }}
        nav={{
          ...fakeNav(),
          refreshCurrentTool: rejectedPoll,
          toolArgs: { gameIdOrSlug: "g-1", audience: "public", sceneKey: "sha256:abc" },
        }}
      />,
    );
    expect(rejectedView.getByText("Scene Request Not Queued")).toBeTruthy();
    expect(rejectedView.getByText("stale_version")).toBeTruthy();
    expect(rejectedView.getByText("Expected version 1 does not match latest version 2.")).toBeTruthy();
    expect(rejectedPoll).not.toHaveBeenCalled();
    rejectedView.unmount();

    // Also verify superseded publications are NOT labeled Published and private publications are labeled distinctly (F-011),
    // and persistent refresh rejection stops polling and displays error + Retry (F-013).
    const rejectedRefresh = mock(async () => ({
      status: "rejected" as const,
      message: "Producer access revoked.",
    }));
    const pubView = render(
      <ProducerScenesView
        data={{
          status: "ok",
          gameId: "g-1",
          scene: {
            key: "sha256:pub-test",
            roomName: "Village",
            round: 2,
            available: true,
            latestVersion: 3,
            participants: [],
            activeJob: { id: "j-9", status: "verifying", step: "verifying:identities", version: 4 },
          },
          selectedVersion: { id: "v-1", version: 1, groupCount: 0 },
          jobs: [{ id: "j-9", status: "verifying", step: "verifying:identities", version: 4 }],
          versions: [
            { id: "v-3", version: 3, groupCount: 0 },
            { id: "v-2", version: 2, groupCount: 0 },
            { id: "v-1", version: 1, groupCount: 0 },
          ],
          publications: [
            { id: "p-3", versionId: "v-3", revision: 3, audience: "private" },
            { id: "p-2", versionId: "v-2", revision: 2, audience: "public" },
            { id: "p-1", versionId: "v-1", revision: 1, audience: "public" },
          ],
        }}
        nav={{
          ...fakeNav(),
          refreshCurrentTool: rejectedRefresh,
          toolArgs: { gameIdOrSlug: "g-1", audience: "omniscient", sceneKey: "sha256:pub-test", versionId: "v-1" },
          visuals: parseHouseVisualsMeta({
            houseVisuals: {
              schemaVersion: 1,
              versionImages: { "v-1": "data:image/jpeg;base64,/9j/4AAQSkZJRg==" },
            },
          }),
        }}
      />,
    );
    expect(pubView.getByText("v1 preview")).toBeTruthy();
    expect(pubView.getAllByText("Published").length).toBe(1);
    expect(pubView.getByText("Published (private)")).toBeTruthy();
    await act(async () => {
      fireEvent.click(pubView.getByRole("button", { name: "Refresh" }));
    });
    expect(pubView.getByText("Producer access revoked.")).toBeTruthy();
    expect(pubView.getByRole("button", { name: "Retry" })).toBeTruthy();
    expect(pubView.getByText("Auto-update paused")).toBeTruthy();
    pubView.unmount();

    // F-015: Hero showing published v2 while default selectedVersion is unpublished v3 must label as Published v2
    const heroMismatchView = render(
      <ProducerScenesView
        data={{
          status: "ok",
          gameId: "g-1",
          scene: {
            key: "sha256:hero-ver",
            roomName: "Diary Room",
            round: 1,
            available: true,
            latestVersion: 3,
            participants: [],
            activeJob: null,
          },
          selectedVersion: { id: "v-3", version: 3, groupCount: 0 },
          jobs: [],
          versions: [
            { id: "v-3", version: 3, groupCount: 0 },
            { id: "v-2", version: 2, groupCount: 0 },
          ],
          publications: [{ id: "p-2", versionId: "v-2", revision: 2, audience: "public" }],
        }}
        nav={{
          ...fakeNav(),
          toolArgs: { gameIdOrSlug: "g-1", audience: "public", sceneKey: "sha256:hero-ver" },
          visuals: parseHouseVisualsMeta({
            houseVisuals: {
              schemaVersion: 1,
              sceneImages: { "sha256:hero-ver": "/api/games/g-1/visual/artifacts/v2-art" },
              versionImages: {
                "v-2": "/api/games/g-1/visual/artifacts/v2-art",
                "v-3": "data:image/jpeg;base64,/9j/4AAQSkZJRg==",
              },
            },
          }),
        }}
      />,
    );
    expect(heroMismatchView.getByText("Published v2")).toBeTruthy();
    expect(heroMismatchView.container.textContent).not.toContain("v3 preview");
    heroMismatchView.unmount();

    // F-015 (partial hydration): when published v2 thumbnail is missing and fallback v3 is shown,
    // label must reflect v3 preview rather than Published v2.
    const partialHeroView = render(
      <ProducerScenesView
        data={{
          status: "ok",
          gameId: "g-1",
          scene: {
            key: "sha256:hero-partial",
            roomName: "Diary Room",
            round: 1,
            available: true,
            latestVersion: 3,
            participants: [],
            activeJob: null,
          },
          selectedVersion: { id: "v-3", version: 3, groupCount: 0 },
          jobs: [],
          versions: [
            { id: "v-3", version: 3, groupCount: 0 },
            { id: "v-2", version: 2, groupCount: 0 },
          ],
          publications: [{ id: "p-2", versionId: "v-2", revision: 2, audience: "public" }],
        }}
        nav={{
          ...fakeNav(),
          toolArgs: { gameIdOrSlug: "g-1", audience: "public", sceneKey: "sha256:hero-partial" },
          visuals: parseHouseVisualsMeta({
            houseVisuals: {
              schemaVersion: 1,
              sceneImages: { "sha256:hero-partial": "data:image/jpeg;base64,/9j/4AAQSkZJRg==" },
              versionImages: {
                "v-3": "data:image/jpeg;base64,/9j/4AAQSkZJRg==",
              },
            },
          }),
        }}
      />,
    );
    expect(partialHeroView.getByText("v3 preview")).toBeTruthy();
    expect(partialHeroView.container.textContent).not.toContain("Published v2");
    partialHeroView.unmount();

    // F-013: Queued receipt displays refresh error banner and pauses auto-checks on permanent rejection
    const queuedRejectRefresh = mock(async () => ({
      status: "rejected" as const,
      message: "Scene no longer available.",
    }));
    const queuedReceiptView = render(
      <ProducerScenesView
        data={{
          status: "ok",
          gameId: "g-1",
          receipt: { accepted: true, code: "queued", message: "Queued", jobId: "j-q1", version: 1 },
        }}
        nav={{
          ...fakeNav(),
          refreshCurrentTool: queuedRejectRefresh,
          toolArgs: { gameIdOrSlug: "g-1", audience: "public", sceneKey: "sha256:q-1" },
        }}
      />,
    );
    await act(async () => {
      fireEvent.click(queuedReceiptView.getByRole("button", { name: "Check now" }));
    });
    expect(queuedReceiptView.getByText("Scene no longer available.")).toBeTruthy();
    expect(queuedReceiptView.getByText("Automatic checks paused.")).toBeTruthy();
    queuedReceiptView.unmount();

    // Also verify generate_production_image receipt routes to producer_scenes
    expect(
      detectExplorerView({
        status: "ok",
        gameId: "g-1",
        receipt: { accepted: true, code: "queued", message: "Queued", jobId: "j-2", version: 1 },
      }),
    ).toBe("producer_scenes");
  });

  test("ExplorerApp discards late refreshCurrentTool responses after navigating Back (F-001)", async () => {
    let onToolResultCb: ((result: McpToolCallResult) => void) | undefined;
    let resolveDeferredRefresh: ((result: McpToolCallResult) => void) | undefined;
    let sceneCalls = 0;
    const callTool = mock(async (name: string) => {
      if (name === "read_production_scene") {
        sceneCalls += 1;
        if (sceneCalls === 1) {
          return {
            structuredContent: {
              status: "ok",
              gameId: "g-1",
              scene: {
                key: "sha256:scene-1",
                roomName: "Tribunal",
                round: 6,
                available: false,
                latestVersion: null,
                participants: [],
                activeJob: { id: "j-1", status: "verifying", step: "verifying:identities", version: 1 },
              },
              jobs: [{ id: "j-1", status: "verifying", step: "verifying:identities", version: 1 }],
              versions: [],
              publications: [],
            },
          };
        }
      }
      return await new Promise<McpToolCallResult>(resolve => {
        resolveDeferredRefresh = resolve;
      });
    });

    const useStubMcpApp = (opts: UseHouseMcpAppOptions): HouseMcpAppHandle => {
      onToolResultCb = opts.onToolResult;
      return {
        app: null,
        isConnected: true,
        connectionError: null,
        theme: "dark",
        hostContext: undefined,
        features: {
          canCallTools: true,
          canSendMessage: true,
          canUpdateModelContext: true,
          canOpenLinks: true,
          canToggleFullscreen: false,
          isFixedHeight: false,
          isInline: false,
        },
        callTool,
        sendMessage: async () => true,
        updateContext: async () => true,
        openLink: async () => true,
        requestDisplayMode: async () => null,
      };
    };

    const view = render(<ExplorerApp useMcpApp={useStubMcpApp} />);
    await act(async () => {
      onToolResultCb?.({
        structuredContent: {
          status: "ok",
          gameId: "g-1",
          total: 1,
          items: [
            {
              key: "sha256:scene-1",
              roomName: "Tribunal",
              round: 6,
              available: false,
              latestVersion: null,
              participants: [],
              activeJob: null,
            },
          ],
        },
      });
    });

    // Click scene card to push read_production_scene onto history
    await act(async () => {
      fireEvent.click(view.getByText("Tribunal"));
    });
    expect(view.getByRole("button", { name: "Refresh" })).toBeTruthy();

    // Start manual refresh (stays pending)
    await act(async () => {
      fireEvent.click(view.getByRole("button", { name: "Refresh" }));
    });
    expect(resolveDeferredRefresh).toBeDefined();

    // Navigate Back before refresh resolves
    await act(async () => {
      fireEvent.click(view.getByRole("button", { name: "← Back" }));
    });
    expect(view.queryByRole("button", { name: "Refresh" })).toBeNull();

    // Resolve stale refresh — must NOT overwrite the list view!
    await act(async () => {
      resolveDeferredRefresh?.({
        structuredContent: {
          status: "ok",
          gameId: "g-1",
          scene: {
            key: "sha256:scene-1",
            roomName: "Stale Tribunal Overwrite",
            round: 6,
            available: true,
            latestVersion: 1,
            participants: [],
            activeJob: null,
          },
          jobs: [],
          versions: [],
          publications: [],
        },
      });
    });
    expect(view.container.textContent).not.toContain("Stale Tribunal Overwrite");
    view.unmount();
  });

  test("ExplorerApp discards superseded out-of-order scene inspection responses (F-017)", async () => {
    let onToolResultCb: ((result: McpToolCallResult) => void) | undefined;
    const pending = new Map<string, (result: McpToolCallResult) => void>();
    const callTool = mock(async (_name: string, args?: Record<string, unknown>) => {
      const key = String(args?.sceneKey ?? "");
      return await new Promise<McpToolCallResult>(resolve => {
        pending.set(key, resolve);
      });
    });

    const useStubMcpApp = (opts: UseHouseMcpAppOptions): HouseMcpAppHandle => {
      onToolResultCb = opts.onToolResult;
      return {
        app: null,
        isConnected: true,
        connectionError: null,
        theme: "dark",
        hostContext: undefined,
        features: {
          canCallTools: true,
          canSendMessage: true,
          canUpdateModelContext: true,
          canOpenLinks: true,
          canToggleFullscreen: false,
          isFixedHeight: false,
          isInline: false,
        },
        callTool,
        sendMessage: async () => true,
        updateContext: async () => true,
        openLink: async () => true,
        requestDisplayMode: async () => null,
      };
    };

    const view = render(<ExplorerApp useMcpApp={useStubMcpApp} />);
    await act(async () => {
      onToolResultCb?.({
        structuredContent: {
          status: "ok",
          gameId: "g-1",
          total: 2,
          items: [
            { key: "sha256:a", roomName: "Scene Alpha", round: 1, available: false, latestVersion: null, participants: [], activeJob: null },
            { key: "sha256:b", roomName: "Scene Beta", round: 2, available: false, latestVersion: null, participants: [], activeJob: null },
          ],
        },
      });
    });

    // Click Alpha then Beta before either resolves
    await act(async () => {
      fireEvent.click(view.getByText("Scene Alpha"));
    });
    await act(async () => {
      fireEvent.click(view.getByText("Scene Beta"));
    });
    expect(pending.has("sha256:a")).toBe(true);
    expect(pending.has("sha256:b")).toBe(true);

    // Beta resolves first
    await act(async () => {
      pending.get("sha256:b")?.({
        structuredContent: {
          status: "ok",
          gameId: "g-1",
          scene: { key: "sha256:b", roomName: "Scene Beta Detail", round: 2, available: true, latestVersion: 1, participants: [], activeJob: null },
          jobs: [],
          versions: [{ id: "v-1", version: 1, groupCount: 0 }],
          publications: [],
        },
      });
    });
    expect(view.getByText("Scene Beta Detail")).toBeTruthy();

    // Superseded Alpha resolves late — must NOT overwrite Beta
    await act(async () => {
      pending.get("sha256:a")?.({
        structuredContent: {
          status: "ok",
          gameId: "g-1",
          scene: { key: "sha256:a", roomName: "Scene Alpha Detail", round: 1, available: true, latestVersion: 1, participants: [], activeJob: null },
          jobs: [],
          versions: [],
          publications: [],
        },
      });
    });
    expect(view.getByText("Scene Beta Detail")).toBeTruthy();
    expect(view.container.textContent).not.toContain("Scene Alpha Detail");

    // F-018: Start a pending version Inspect, press Back before it resolves -> loadingLabel clears immediately
    await act(async () => {
      fireEvent.click(view.getByRole("button", { name: "Inspect" }));
    });
    expect(view.getByText("Loading scene details…")).toBeTruthy();
    await act(async () => {
      fireEvent.click(view.getByRole("button", { name: "← Back" }));
    });
    expect(view.queryByText("Loading scene details…")).toBeNull();
    view.unmount();
  });

  test("ProducerMomentsView hydrates chapters, canonical tally summaries, portraits, and hides raw pm1 IDs", () => {
    const tallyId =
      "pm1:%5B%228b46f3b2-db1f-4d14-8be1-28f0e54e21f6%22%2C%5B%22influence-event%22%2C14%5D%2C%5B%22influence-presentation%22%2C%22ballot_tally%22%2C%22empower%22%2Cfalse%2Cfalse%5D%5D";
    const ballotId =
      "pm1:%5B%228b46f3b2-db1f-4d14-8be1-28f0e54e21f6%22%2C%5B%22influence-event%22%2C14%5D%2C%5B%22influence-presentation%22%2C%22empower_ballot%22%2C%22p-rex%22%2Cfalse%2Cfalse%5D%5D";
    const fallbackId =
      "pm1:%5B%228b46f3b2-db1f-4d14-8be1-28f0e54e21f6%22%2C%5B%22influence-event%22%2C39%5D%2C%5B%22influence-presentation%22%2C%22format_aggregate%22%5D%5D";

    const nav: ExplorerNav = {
      ...fakeNav(),
      visuals: parseHouseVisualsMeta({
        houseVisuals: {
          schemaVersion: 1,
          gameKind: "influence",
          players: {
            "p-rex": { id: "p-rex", name: "Rex", avatarUrl: "/api/public/agents/rex/art?kind=portrait" },
          },
          moments: {
            [tallyId]: {
              chapterLabel: "Round 1 · Empower",
              roundLabel: "R1",
              phase: "VOTE",
              subtypeLabel: "Empower Tally",
              summary: "Sage empowered (Sage 4, Lyra 2)",
            },
            [ballotId]: {
              chapterLabel: "Round 1 · Empower",
              roundLabel: "R1",
              phase: "VOTE",
              subtypeLabel: "Empower Ballot",
            },
          },
        },
      }),
    };

    const view = render(
      <ProducerMomentsView
        data={{
          version: 1,
          status: "ok",
          snapshot: { throughEventSequence: 241, sourceHash: "sha256:7cd0000000" },
          studioPath: "/admin/production/games/g-1?audience=public&thinking=on",
          labels: [{ name: "Highlight", key: "label.highlight", value: "true" }],
          moments: [
            {
              momentId: tallyId,
              kind: "tally",
              actorId: null,
              actorName: null,
              eventSequence: 14,
              text: null,
              tags: {},
              studioPath: "/admin/production/games/g-1?moment=1",
            },
            {
              momentId: ballotId,
              kind: "ballot",
              actorId: "p-rex",
              actorName: "Rex",
              eventSequence: 14,
              text: "I empower Sage — she asked widely first.",
              tags: { "label.highlight": "true" },
              studioPath: "/admin/production/games/g-1?moment=2",
            },
            {
              momentId: fallbackId,
              kind: "tally",
              actorId: null,
              actorName: null,
              eventSequence: 39,
              text: null,
              tags: {},
              studioPath: "/admin/production/games/g-1?moment=3",
            },
          ],
        }}
        nav={nav}
      />,
    );

    expect(view.container.textContent).not.toContain("pm1:%5B");
    expect(view.getByText("Empower Tally")).toBeTruthy();
    expect(view.getByText("Sage empowered (Sage 4, Lyra 2)")).toBeTruthy();
    expect(view.getAllByText("Round 1 · Empower").length).toBe(2);
    expect(view.getByText("Rex")).toBeTruthy();
    expect(view.getByText("I empower Sage — she asked widely first.")).toBeTruthy();
    expect(view.getByText("Highlight")).toBeTruthy();
    expect(view.getAllByText("Format Aggregate").length).toBeGreaterThanOrEqual(1);
    const rexAvatar = view.container.querySelector('img[src*="agents/rex/art"]');
    expect(rexAvatar).toBeTruthy();
    view.unmount();
  });
});
