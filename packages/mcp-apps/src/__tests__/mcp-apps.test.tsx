import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { cleanup, fireEvent, render } from "@testing-library/react";
import { Window } from "happy-dom";
import { EXPLORER_APP_HTML, PLAYBACK_APP_HTML } from "../index.js";
import { detectExplorerView, extractErrorMessage, resolveSafeImageUrl } from "../shared/data-helpers.js";
import type { ExplorerNav } from "../explorer/types.js";
import { RoundFactsView } from "../explorer/views/RoundFactsView.js";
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
    expect(EXPLORER_APP_HTML).not.toContain("<iframe");
  });
});

describe("Explorer view detection & helpers", () => {
  test("maps canonical tool payloads to the right view", () => {
    expect(detectExplorerView({ collection: "public", games: [] })).toBe("catalog");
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

  test("TurningPointsView triggers replay handoff and context attachment", () => {
    const replays: unknown[] = [];
    const contexts: Array<{ label: string; text: string }> = [];
    const view = render(
      <TurningPointsView
        data={{
          game: { slug: "neat-black-orb" },
          turningPoints: [
            {
              type: "alliance_member_cut",
              round: 4,
              sequence: 288,
              confidence: "high",
              description: "Nova blindsided Vega at the Round 4 vote.",
              players: [{ name: "Nova" }, { name: "Vega" }],
            },
          ],
        }}
        nav={fakeNav({
          openReplay: async opts => { replays.push(opts); },
          attachContext: async (label, text) => { contexts.push({ label, text }); return true; },
        })}
      />,
    );

    fireEvent.click(view.getByRole("button", { name: "Jump in Replay" }));
    expect(replays).toEqual([{ slug: "neat-black-orb", gameKind: "influence", sequence: 288 }]);

    fireEvent.click(view.getByRole("button", { name: "Ask about this" }));
    expect(contexts).toHaveLength(1);
    expect(contexts[0]?.label).toContain("R4");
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
    expect(wwView.getByText("Vera · werewolf · Alive")).toBeTruthy();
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
    expect(liveWwView.getByText("Kael · Alive")).toBeTruthy();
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
});
