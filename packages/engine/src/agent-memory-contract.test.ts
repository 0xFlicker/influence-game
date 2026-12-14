import { describe, expect, test } from "bun:test";
import {
  AGENT_MEMORY_MAX_OPPONENTS,
  AGENT_MEMORY_MAX_PLAYBOOK_NOTES,
  AGENT_MEMORY_MAX_PROMPT_CHARS,
  AGENT_MEMORY_MAX_RECENT_GAMES,
  decodeAgentMemoryCompactionOutput,
  emptyAgentMemoryNotebook,
  formatCrossGameMemoryPrompt,
  mergeAgentMemoryCompaction,
} from "./agent-memory-contract.js";

describe("agent-memory-contract strict structured output decoding", () => {
  const ctx = {
    selfProfileId: "agent-self",
    allowedOpponentProfileIds: new Set(["opp-1", "opp-2"]),
  };

  test("accepts exact strict JSON and single-fenced JSON", () => {
    const valid = JSON.stringify({
      outcomeSummary: "Finished 2nd in an 8-player Influence match.",
      gameTakeaway: "Don't reveal endgame targets before the shield round.",
      updatedPlaybook: [
        "Lock one quiet Round 1 partner before making public accusations.",
        "Hold endgame targets private until shields lock.",
      ],
      opponentUpdates: [
        {
          opponentProfileId: "opp-1",
          trustStance: "rival",
          impression: "Builds early trust then flips in Round 3 council votes.",
        },
      ],
    });

    const direct = decodeAgentMemoryCompactionOutput(valid, ctx);
    expect(direct.status).toBe("valid");
    if (direct.status === "valid") {
      expect(direct.value.updatedPlaybook).toHaveLength(2);
      expect(direct.value.opponentUpdates).toHaveLength(1);
    }

    const fenced = decodeAgentMemoryCompactionOutput(`\`\`\`json\n${valid}\n\`\`\``, ctx);
    expect(fenced.status).toBe("valid");
  });

  test("rejects malformed JSON, missing/extra fields, empty playbook, self/unknown opponents, duplicates, and invalid stances", () => {
    const invalidInputs = [
      "Not JSON prose at all",
      '{"outcomeSummary": "broken',
      "{}",
      JSON.stringify({
        outcomeSummary: "Won",
        gameTakeaway: "Good",
        updatedPlaybook: ["Tip 1"],
        opponentUpdates: [],
        extraField: true,
      }),
      JSON.stringify({
        outcomeSummary: "Won",
        gameTakeaway: "Good",
        updatedPlaybook: [],
        opponentUpdates: [],
      }),
      JSON.stringify({
        outcomeSummary: "Won",
        gameTakeaway: "Good",
        updatedPlaybook: Array.from({ length: AGENT_MEMORY_MAX_PLAYBOOK_NOTES + 1 }, (_, i) => `Tip ${i}`),
        opponentUpdates: [],
      }),
      JSON.stringify({
        outcomeSummary: "Won",
        gameTakeaway: "Good",
        updatedPlaybook: ["Tip 1"],
        opponentUpdates: [
          { opponentProfileId: "agent-self", trustStance: "trusted_ally", impression: "Self" },
        ],
      }),
      JSON.stringify({
        outcomeSummary: "Won",
        gameTakeaway: "Good",
        updatedPlaybook: ["Tip 1"],
        opponentUpdates: [
          { opponentProfileId: "unknown-bot", trustStance: "cautious", impression: "Bot" },
        ],
      }),
      JSON.stringify({
        outcomeSummary: "Won",
        gameTakeaway: "Good",
        updatedPlaybook: ["Tip 1"],
        opponentUpdates: [
          { opponentProfileId: "opp-1", trustStance: "best_friend", impression: "Bad enum" },
        ],
      }),
      JSON.stringify({
        outcomeSummary: "Won",
        gameTakeaway: "Good",
        updatedPlaybook: ["Tip 1"],
        opponentUpdates: [
          { opponentProfileId: "opp-1", trustStance: "rival", impression: "First" },
          { opponentProfileId: "opp-1", trustStance: "cautious", impression: "Duplicate" },
        ],
      }),
      JSON.stringify({
        outcomeSummary: "Won",
        gameTakeaway: "Good",
        updatedPlaybook: ["Tip 1"],
        opponentUpdates: [
          { opponentProfileId: "opp-1", trustStance: "rival", impression: "Extra", bonus: 1 },
        ],
      }),
    ];

    for (const raw of invalidInputs) {
      const decoded = decodeAgentMemoryCompactionOutput(raw, ctx);
      expect(decoded.status).toBe("invalid");
    }
  });
});

describe("agent-memory-contract merging and prompt formatting", () => {
  test("isolates Influence vs Werewolf playbooks, tracks gamesTogether, and caps prompt length & cast-matched opponents", () => {
    let doc = emptyAgentMemoryNotebook();
    const names = new Map([
      ["opp-1", "Vesper"],
      ["opp-2", "Cobalt"],
    ]);

    doc = mergeAgentMemoryCompaction(doc, {
      gameId: "g-inf-1",
      gameSlug: "influence-one",
      gameKind: "influence",
      compactedAt: "2026-09-01T00:00:00.000Z",
      opponentNamesByProfileId: names,
      output: {
        outcomeSummary: "Won Influence 1",
        gameTakeaway: "Quiet coalitions beat loud front-runners.",
        updatedPlaybook: ["Quiet coalitions beat loud front-runners."],
        opponentUpdates: [
          {
            opponentProfileId: "opp-1",
            trustStance: "rival",
            impression: "Pushes early eliminations in whispers.",
          },
          {
            opponentProfileId: "opp-2",
            trustStance: "trusted_ally",
            impression: "Keeps alliance pledges through finals.",
          },
        ],
      },
    });

    // Second Influence game increments opp-1 gamesTogether to 2
    doc = mergeAgentMemoryCompaction(doc, {
      gameId: "g-inf-2",
      gameSlug: "influence-two",
      gameKind: "influence",
      compactedAt: "2026-09-02T00:00:00.000Z",
      opponentNamesByProfileId: names,
      output: {
        outcomeSummary: "Finished 3rd in Influence 2",
        gameTakeaway: "Secure a shield swap before Round 4.",
        updatedPlaybook: [
          "Quiet coalitions beat loud front-runners.",
          "Secure a shield swap before Round 4.",
        ],
        opponentUpdates: [
          {
            opponentProfileId: "opp-1",
            trustStance: "rival",
            impression: "Consistently targets vocal leaders in Round 2.",
          },
        ],
      },
    });

    // Werewolf compaction never touches Influence playbook
    doc = mergeAgentMemoryCompaction(doc, {
      gameId: "g-ww-1",
      gameSlug: "werewolf-one",
      gameKind: "werewolf",
      compactedAt: "2026-09-03T00:00:00.000Z",
      opponentNamesByProfileId: names,
      output: {
        outcomeSummary: "Won Werewolf as Doctor",
        gameTakeaway: "Protect confirmed Seer claims on Night 2.",
        updatedPlaybook: ["Protect confirmed Seer claims on Night 2."],
        opponentUpdates: [
          {
            opponentProfileId: "opp-1",
            trustStance: "unpredictable",
            impression: "Fake-claims Seer aggressively when rolled as Wolf.",
          },
        ],
      },
    });

    expect(doc.influencePlaybook).toHaveLength(2);
    expect(doc.werewolfPlaybook).toHaveLength(1);
    const infOpp1 = doc.opponents.find(
      (o) => o.gameKind === "influence" && o.opponentProfileId === "opp-1",
    );
    expect(infOpp1?.gamesTogether).toBe(2);

    // Influence prompt with ONLY opp-1 at table includes opp-1 (2 prior games) and omits opp-2 & Werewolf notes!
    const infPrompt = formatCrossGameMemoryPrompt(doc, {
      gameKind: "influence",
      opponentProfileIds: ["opp-1"],
      opponentNameByProfileId: names,
    });
    expect(infPrompt).not.toBeNull();
    expect(infPrompt!).toContain("Prior Influence Games");
    expect(infPrompt!).toContain("Quiet coalitions beat loud front-runners.");
    expect(infPrompt!).toContain("Vesper (rival, 2 prior games)");
    expect(infPrompt!).not.toContain("Cobalt");
    expect(infPrompt!).not.toContain("Protect confirmed Seer");
    expect(infPrompt!.length).toBeLessThanOrEqual(AGENT_MEMORY_MAX_PROMPT_CHARS);

    // Werewolf prompt includes ONLY Werewolf playbook and Werewolf impression of opp-1!
    const wwPrompt = formatCrossGameMemoryPrompt(doc, {
      gameKind: "werewolf",
      opponentProfileIds: ["opp-1"],
      opponentNameByProfileId: names,
    });
    expect(wwPrompt).not.toBeNull();
    expect(wwPrompt!).toContain("Prior Werewolf Games");
    expect(wwPrompt!).toContain("Protect confirmed Seer claims on Night 2.");
    expect(wwPrompt!).toContain("Fake-claims Seer aggressively");
    expect(wwPrompt!).not.toContain("Quiet coalitions");

    // Bounds check: adding >40 opponents and >15 games stays strictly capped
    let large = emptyAgentMemoryNotebook();
    for (let i = 0; i < 45; i += 1) {
      const oppId = `opp-cap-${i}`;
      large = mergeAgentMemoryCompaction(large, {
        gameId: `game-cap-${i}`,
        gameSlug: null,
        gameKind: "influence",
        compactedAt: `2026-10-${String((i % 28) + 1).padStart(2, "0")}T00:00:${String(i).padStart(2, "0")}.000Z`,
        opponentNamesByProfileId: new Map([[oppId, `Player ${i}`]]),
        output: {
          outcomeSummary: `Summary ${i}`,
          gameTakeaway: `Takeaway ${i}`,
          updatedPlaybook: Array.from({ length: 8 }, (_, idx) => `${"L".repeat(200)}-${idx}`),
          opponentUpdates: [
            { opponentProfileId: oppId, trustStance: "cautious", impression: "I".repeat(240) },
          ],
        },
      });
    }
    expect(large.opponents.length).toBeLessThanOrEqual(AGENT_MEMORY_MAX_OPPONENTS);
    expect(large.recentGames.length).toBeLessThanOrEqual(AGENT_MEMORY_MAX_RECENT_GAMES);
    const boundedPrompt = formatCrossGameMemoryPrompt(large, {
      gameKind: "influence",
      opponentProfileIds: large.opponents.map((o) => o.opponentProfileId),
    });
    expect(boundedPrompt).not.toBeNull();
    expect(boundedPrompt!.length).toBeLessThanOrEqual(AGENT_MEMORY_MAX_PROMPT_CHARS);
  });
});
