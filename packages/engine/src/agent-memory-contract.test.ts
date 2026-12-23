import { describe, expect, test } from "bun:test";
import {
  AGENT_MEMORY_MAX_LESSONS_PER_GAME,
  AGENT_MEMORY_MAX_PENDING_NOTES,
  AGENT_MEMORY_MAX_PLAYBOOK_NOTES,
  AGENT_MEMORY_MAX_PROMPT_CHARS,
  AGENT_MEMORY_MAX_PUBLIC_QUOTES,
  AGENT_MEMORY_MAX_RECENT_GAMES,
  decodeAgentMemoryPass1Output,
  decodeAgentMemoryPass2QuotesOutput,
  emptyAgentMemoryNotebook,
  formatCrossGameMemoryPrompt,
  mergeAgentMemoryPass1,
  mergeAgentMemoryPublicQuotes,
  normalizeAgentMemoryNotebook,
  normalizePlaybookNoteStatus,
  selectStandoutOpponentsForQuotes,
  type AgentMemoryNotebookDocument,
  type AgentMemoryPublicQuote,
} from "./agent-memory-contract.js";

describe("agent-memory-contract Pass 1 strict structured output decoding", () => {
  const ctx = {
    selfOpponentKey: "profile:agent-self",
    allowedOpponentKeys: new Set(["profile:opp-1", "house:lyra"]),
  };

  test("accepts exact strict JSON and single-fenced JSON with complete opponent coverage", () => {
    const valid = JSON.stringify({
      outcomeSummary: "Finished 2nd in an 8-player Influence match.",
      gameTakeaway: "Don't reveal endgame targets before the shield round.",
      suggestedLessons: [
        "Lock one quiet Round 1 partner before making public accusations.",
        "Hold endgame targets private until shields lock.",
      ],
      opponentImpactScores: [
        {
          opponentKey: "profile:opp-1",
          impactScore: 9,
          stance: "hindered",
          reason: "Flipped the Round 3 council vote against me.",
        },
        {
          opponentKey: "house:lyra",
          impactScore: 7,
          stance: "helped",
          reason: "Backed my nomination in Round 2 and kept our whisper pact.",
        },
      ],
    });

    const direct = decodeAgentMemoryPass1Output(valid, ctx);
    expect(direct.status).toBe("valid");
    if (direct.status === "valid") {
      expect(direct.value.suggestedLessons).toHaveLength(2);
      expect(direct.value.opponentImpactScores).toHaveLength(2);
    }

    const fenced = decodeAgentMemoryPass1Output(`\`\`\`json\n${valid}\n\`\`\``, ctx);
    expect(fenced.status).toBe("valid");

    // Empty allowed roster accepts empty opponentImpactScores
    const emptyRoster = decodeAgentMemoryPass1Output(
      JSON.stringify({
        outcomeSummary: "Solo test",
        gameTakeaway: "Takeaway",
        suggestedLessons: [],
        opponentImpactScores: [],
      }),
      { selfOpponentKey: "profile:agent-self", allowedOpponentKeys: new Set() },
    );
    expect(emptyRoster.status).toBe("valid");
  });

  test("rejects malformed JSON, missing/partial opponent coverage, extra fields, too many lessons, self/unknown keys, duplicates, and out-of-range scores", () => {
    const invalidInputs = [
      "Not JSON prose at all",
      '{"outcomeSummary": "broken',
      "{}",
      // Empty opponentImpactScores when roster has opponents (F-012)
      JSON.stringify({
        outcomeSummary: "Won",
        gameTakeaway: "Good",
        suggestedLessons: ["Tip 1"],
        opponentImpactScores: [],
      }),
      // Partial opponentImpactScores missing house:lyra (F-012)
      JSON.stringify({
        outcomeSummary: "Won",
        gameTakeaway: "Good",
        suggestedLessons: ["Tip 1"],
        opponentImpactScores: [
          { opponentKey: "profile:opp-1", impactScore: 8, stance: "hindered", reason: "Only one" },
        ],
      }),
      JSON.stringify({
        outcomeSummary: "Won",
        gameTakeaway: "Good",
        suggestedLessons: ["Tip 1"],
        opponentImpactScores: [
          { opponentKey: "profile:opp-1", impactScore: 8, stance: "hindered", reason: "A" },
          { opponentKey: "house:lyra", impactScore: 5, stance: "helped", reason: "B" },
        ],
        extraField: true,
      }),
      JSON.stringify({
        outcomeSummary: "Won",
        gameTakeaway: "Good",
        suggestedLessons: Array.from(
          { length: AGENT_MEMORY_MAX_LESSONS_PER_GAME + 1 },
          (_, i) => `Tip ${i}`,
        ),
        opponentImpactScores: [
          { opponentKey: "profile:opp-1", impactScore: 8, stance: "hindered", reason: "A" },
          { opponentKey: "house:lyra", impactScore: 5, stance: "helped", reason: "B" },
        ],
      }),
      JSON.stringify({
        outcomeSummary: "Won",
        gameTakeaway: "Good",
        suggestedLessons: ["Tip 1"],
        opponentImpactScores: [
          { opponentKey: "profile:agent-self", impactScore: 8, stance: "helped", reason: "Self" },
        ],
      }),
      JSON.stringify({
        outcomeSummary: "Won",
        gameTakeaway: "Good",
        suggestedLessons: ["Tip 1"],
        opponentImpactScores: [
          { opponentKey: "house:unknown", impactScore: 8, stance: "hindered", reason: "Not in game" },
        ],
      }),
      JSON.stringify({
        outcomeSummary: "Won",
        gameTakeaway: "Good",
        suggestedLessons: ["Tip 1"],
        opponentImpactScores: [
          { opponentKey: "profile:opp-1", impactScore: 11, stance: "hindered", reason: "Too high" },
          { opponentKey: "house:lyra", impactScore: 5, stance: "helped", reason: "B" },
        ],
      }),
      JSON.stringify({
        outcomeSummary: "Won",
        gameTakeaway: "Good",
        suggestedLessons: ["Tip 1"],
        opponentImpactScores: [
          { opponentKey: "profile:opp-1", impactScore: 7.5, stance: "hindered", reason: "Non-int" },
          { opponentKey: "house:lyra", impactScore: 5, stance: "helped", reason: "B" },
        ],
      }),
      JSON.stringify({
        outcomeSummary: "Won",
        gameTakeaway: "Good",
        suggestedLessons: ["Tip 1"],
        opponentImpactScores: [
          { opponentKey: "profile:opp-1", impactScore: 8, stance: "neutral", reason: "Bad stance" },
          { opponentKey: "house:lyra", impactScore: 5, stance: "helped", reason: "B" },
        ],
      }),
      JSON.stringify({
        outcomeSummary: "Won",
        gameTakeaway: "Good",
        suggestedLessons: ["Tip 1"],
        opponentImpactScores: [
          { opponentKey: "profile:opp-1", impactScore: 8, stance: "hindered", reason: "First" },
          { opponentKey: "profile:opp-1", impactScore: 7, stance: "helped", reason: "Dup" },
        ],
      }),
    ];

    for (const raw of invalidInputs) {
      expect(decodeAgentMemoryPass1Output(raw, ctx).status).toBe("invalid");
    }
  });
});

describe("agent-memory-contract Pass 2 standout selection & quote decoding", () => {
  test("selects only opponents scoring >= 7 and prefers contrasting stance on ties", () => {
    const selected = selectStandoutOpponentsForQuotes([
      { opponentKey: "house:mira", impactScore: 6, stance: "hindered", reason: "Below threshold" },
      { opponentKey: "profile:opp-1", impactScore: 9, stance: "hindered", reason: "Main rival" },
      { opponentKey: "house:rex", impactScore: 8, stance: "hindered", reason: "Secondary rival" },
      { opponentKey: "house:lyra", impactScore: 8, stance: "helped", reason: "Clutch ally" },
    ]);
    expect(selected.map((s) => s.opponentKey)).toEqual(["profile:opp-1", "house:lyra"]);

    const none = selectStandoutOpponentsForQuotes([
      { opponentKey: "house:mira", impactScore: 6, stance: "hindered", reason: "Low" },
      { opponentKey: "house:echo", impactScore: 3, stance: "helped", reason: "Quiet" },
    ]);
    expect(none).toHaveLength(0);
  });

  test("decodes strict Pass 2 quotes requiring complete coverage of requested standouts", () => {
    const allowed = new Set(["profile:opp-1", "house:lyra"]);
    const valid = decodeAgentMemoryPass2QuotesOutput(
      JSON.stringify({
        quotes: [
          { opponentKey: "profile:opp-1", quote: '"Smiled through every whisper then pulled the trapdoor."' },
          { opponentKey: "house:lyra", quote: "Held the line with me when the whole room panicked." },
        ],
      }),
      { allowedOpponentKeys: allowed },
    );
    expect(valid.status).toBe("valid");
    if (valid.status === "valid") {
      expect(valid.value.quotes[0]!.quote).toBe("Smiled through every whisper then pulled the trapdoor.");
    }

    const invalids = [
      "just prose",
      "{}",
      JSON.stringify({ quotes: [] }),
      // Partial coverage missing profile:opp-1 (F-012)
      JSON.stringify({ quotes: [{ opponentKey: "house:lyra", quote: "Only one." }] }),
      JSON.stringify({ quotes: [{ opponentKey: "house:unknown", quote: "Who?" }] }),
      JSON.stringify({
        quotes: [
          { opponentKey: "house:lyra", quote: "One" },
          { opponentKey: "house:lyra", quote: "Two" },
        ],
      }),
      JSON.stringify({
        quotes: [
          { opponentKey: "profile:opp-1", quote: "A" },
          { opponentKey: "house:lyra", quote: "Hi", extra: 1 },
        ],
      }),
    ];
    for (const raw of invalids) {
      expect(decodeAgentMemoryPass2QuotesOutput(raw, { allowedOpponentKeys: allowed }).status).toBe("invalid");
    }
  });
});

describe("agent-memory-contract merging, separated pending arrays (F-008), and prompt formatting", () => {
  test("stores pending notes outside influencePlaybook/werewolfPlaybook so legacy readers never inject pending notes", () => {
    let doc = emptyAgentMemoryNotebook();

    // Auto-apply OFF -> pending suggestions go into pendingInfluencePlaybook; influencePlaybook stays empty!
    doc = mergeAgentMemoryPass1(doc, {
      gameId: "g-inf-1",
      gameSlug: "influence-one",
      gameKind: "influence",
      compactedAt: "2026-09-01T00:00:00.000Z",
      autoApply: false,
      output: {
        outcomeSummary: "Finished 3rd",
        gameTakeaway: "Avoid leading Round 1 nominations.",
        suggestedLessons: ["Avoid leading Round 1 nominations."],
        opponentImpactScores: [],
      },
    });
    expect(doc.influencePlaybook).toHaveLength(0);
    expect(doc.pendingInfluencePlaybook).toHaveLength(1);
    expect(normalizePlaybookNoteStatus(doc.pendingInfluencePlaybook![0]!)).toBe("pending");
    expect(formatCrossGameMemoryPrompt(doc, { gameKind: "influence" })).toBeNull();

    // Auto-apply ON -> approved note goes into influencePlaybook and injects into Influence prompt only
    doc = mergeAgentMemoryPass1(doc, {
      gameId: "g-inf-2",
      gameSlug: "influence-two",
      gameKind: "influence",
      compactedAt: "2026-09-02T00:00:00.000Z",
      autoApply: true,
      output: {
        outcomeSummary: "Won Influence",
        gameTakeaway: "Quiet coalitions beat loud front-runners.",
        suggestedLessons: ["Quiet coalitions beat loud front-runners."],
        opponentImpactScores: [],
      },
    });
    expect(doc.influencePlaybook).toHaveLength(1);
    expect(doc.pendingInfluencePlaybook).toHaveLength(1);

    // Public quotes and legacy opponent dossiers are NEVER injected into gameplay prompts
    doc = {
      ...doc,
      opponents: [
        {
          opponentProfileId: "opp-1",
          opponentName: "Vesper",
          gameKind: "influence",
          gamesTogether: 2,
          trustStance: "rival",
          impression: "Legacy dossier must not inject.",
          lastGameId: "g-inf-1",
          lastGameSlug: "influence-one",
          updatedAt: "2026-09-01T00:00:00.000Z",
        },
      ],
    };
    doc = mergeAgentMemoryPublicQuotes(doc, [
      {
        id: "opaque-quote-uuid-1",
        opponentKey: "house:lyra",
        opponentProfileId: null,
        opponentName: "Lyra",
        opponentAvatarUrl: "/images/lyra.png",
        gameId: "g-inf-2",
        gameSlug: "influence-two",
        gameTitle: "Influence Two",
        gameKind: "influence",
        isPublicGame: true,
        impactScore: 9,
        stance: "helped",
        quote: "Lyra never flinched when the council turned ugly.",
        createdAt: "2026-09-02T00:00:00.000Z",
      },
    ]);

    const infPrompt = formatCrossGameMemoryPrompt(doc, {
      gameKind: "influence",
      opponentProfileIds: ["opp-1"],
    });
    expect(infPrompt).not.toBeNull();
    expect(infPrompt!).toContain("Quiet coalitions beat loud front-runners.");
    expect(infPrompt!).not.toContain("Avoid leading Round 1 nominations.");
    expect(infPrompt!).not.toContain("Vesper");
    expect(infPrompt!).not.toContain("Lyra");
    expect(infPrompt!.length).toBeLessThanOrEqual(AGENT_MEMORY_MAX_PROMPT_CHARS);

    // Werewolf remains isolated
    expect(formatCrossGameMemoryPrompt(doc, { gameKind: "werewolf" })).toBeNull();
  });

  test("normalizes legacy v1 notebooks and migrates any transitional inline pending notes out of approved arrays", () => {
    const legacy: AgentMemoryNotebookDocument = {
      schemaVersion: 1,
      influencePlaybook: [
        {
          id: "legacy-1",
          note: "Legacy approved lesson.",
          sourceGameId: "g-old",
          updatedAt: "2026-08-01T00:00:00.000Z",
        },
        {
          id: "transitional-pending-1",
          note: "Transitional pending lesson.",
          status: "pending",
          sourceGameId: "g-new",
          updatedAt: "2026-08-02T00:00:00.000Z",
        },
      ],
      werewolfPlaybook: [],
      opponents: [],
      recentGames: [],
    };
    const normalized = normalizeAgentMemoryNotebook(legacy);
    expect(normalized.influencePlaybook.map((n) => n.id)).toEqual(["legacy-1"]);
    expect(normalized.pendingInfluencePlaybook?.map((n) => n.id)).toEqual(["transitional-pending-1"]);
    const prompt = formatCrossGameMemoryPrompt(legacy, { gameKind: "influence" });
    expect(prompt).toContain("Legacy approved lesson.");
    expect(prompt).not.toContain("Transitional pending lesson.");
  });

  test("enforces caps on approved notes (8), pending notes (8), public quotes (40), and recent games (15)", () => {
    let doc = emptyAgentMemoryNotebook();
    for (let i = 0; i < 12; i += 1) {
      doc = mergeAgentMemoryPass1(doc, {
        gameId: `g-a-${i}`,
        gameSlug: null,
        gameKind: "influence",
        compactedAt: `2026-10-01T00:00:${String(i).padStart(2, "0")}.000Z`,
        autoApply: true,
        output: {
          outcomeSummary: `Summary ${i}`,
          gameTakeaway: `Takeaway ${i}`,
          suggestedLessons: [`Approved lesson ${i}`],
          opponentImpactScores: [],
        },
      });
      doc = mergeAgentMemoryPass1(doc, {
        gameId: `g-p-${i}`,
        gameSlug: null,
        gameKind: "influence",
        compactedAt: `2026-10-02T00:00:${String(i).padStart(2, "0")}.000Z`,
        autoApply: false,
        output: {
          outcomeSummary: `Pending summary ${i}`,
          gameTakeaway: `Pending takeaway ${i}`,
          suggestedLessons: [`Pending lesson ${i}`],
          opponentImpactScores: [],
        },
      });
    }

    expect(doc.influencePlaybook).toHaveLength(AGENT_MEMORY_MAX_PLAYBOOK_NOTES);
    expect(doc.pendingInfluencePlaybook).toHaveLength(AGENT_MEMORY_MAX_PENDING_NOTES);
    expect(doc.recentGames).toHaveLength(AGENT_MEMORY_MAX_RECENT_GAMES);

    const quotes: AgentMemoryPublicQuote[] = Array.from({ length: 45 }, (_, i) => ({
      id: `opaque-q-${i}`,
      opponentKey: `house:bot-${i}`,
      opponentProfileId: null,
      opponentName: `Bot ${i}`,
      opponentAvatarUrl: null,
      gameId: `g-${i}`,
      gameSlug: `game-${i}`,
      gameTitle: `Game ${i}`,
      gameKind: "werewolf",
      isPublicGame: true,
      impactScore: 8,
      stance: "hindered",
      quote: `Quote ${i}`,
      createdAt: `2026-10-03T00:${String(i).padStart(2, "0")}:00.000Z`,
    }));
    doc = mergeAgentMemoryPublicQuotes(doc, quotes);
    expect(doc.publicQuotes?.length).toBe(AGENT_MEMORY_MAX_PUBLIC_QUOTES);
  });
});
