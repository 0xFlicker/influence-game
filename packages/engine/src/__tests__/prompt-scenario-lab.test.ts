import { describe, expect, it } from "bun:test";
import {
  comparePromptScenarioReports,
  runPromptScenario,
  runPromptScenarioChain,
  type PromptScenario,
  type PromptScenarioChain,
} from "../prompt-scenario-lab";
import { Phase } from "../types";
import { getRecallBaselineCase } from "./fixtures/recall-baseline/late-game-corpus";
import { ACCEPTED_SAGE_ROUND_2_SCENARIO } from "./fixtures/prompt-scenarios/sage-round-2";

function makeScenario(overrides: Partial<PromptScenario> = {}): PromptScenario {
  const baseline = getRecallBaselineCase("huddle_heavy_strategic_decision");
  return {
    reportKey: "a4eaf2046f4f4a23a3a2b10b",
    comparisonKey: "e4f8f540f23a4d0e9cdd83ab",
    actor: { id: "atlas-id", name: "Atlas", personality: "strategic" },
    model: "gpt-5-nano",
    fullRoster: baseline.phaseContext.alivePlayers,
    promptClass: "strategic_decision",
    phaseContext: { ...baseline.phaseContext, phase: Phase.VOTE },
    continuity: baseline.continuity,
    transcript: [
      {
        round: 4,
        phase: Phase.LOBBY,
        timestamp: 1,
        from: "Mira",
        scope: "public",
        text: "Atlas and Mira still need a commitment before the vote.",
        entrySequence: 20,
        speakerPlayerId: "mira-id",
      },
      {
        round: 4,
        phase: Phase.MINGLE,
        timestamp: 2,
        from: "Vera",
        scope: "mingle",
        text: "SECRET foreign deal: Vera and Nyx cut Atlas.",
        entrySequence: 21,
        speakerPlayerId: "vera-id",
        audiencePlayerIds: ["vera-id", "nyx-id"],
      },
    ],
    action: {
      kind: "vote",
      response: { empower: "Mira", thinking: "Keep the known pair in the chooser seat." },
    },
    ...overrides,
  };
}

function makeChainScenario(overrides: Partial<PromptScenarioChain> = {}): PromptScenarioChain {
  return {
    ...ACCEPTED_SAGE_ROUND_2_SCENARIO,
    ...overrides,
  };
}

describe("prompt scenario lab", () => {
  it("replays a real public action path and emits only structural diagnostics", async () => {
    const report = await runPromptScenario(makeScenario());
    const serialized = JSON.stringify(report);

    expect(report.action).toBe("vote");
    expect(report.renderedPrompt.characters).toBeGreaterThan(0);
    expect(report.renderedPrompt.rendererOverheadCharacters).toBeGreaterThan(0);
    expect(report.recallPlanReceipt.eventBoundary.authorizedCandidateCount).toBe(1);
    expect(report.requestFingerprint?.requestShape).toBe("openai.responses");
    expect(report.scenarioKey).toMatch(/^[a-f0-9]{24}$/);
    expect(serialized).not.toContain("atlas-id");
    expect(serialized).not.toContain("Atlas");
    expect(serialized).not.toContain("SECRET foreign");
  });

  it("compares two replay reports without returning prompt content", async () => {
    const baseline = await runPromptScenario(makeScenario());
    const candidate = await runPromptScenario(makeScenario({ reportKey: "b4eaf2046f4f4a23a3a2b10b" }));
    const comparison = comparePromptScenarioReports(baseline, candidate);

    expect(comparison.renderedPrompt.tokenEstimateDelta).toBe(0);
    expect(comparison.renderedPrompt.rendererOverheadCharactersDelta).toBe(0);
    expect(comparison.recall.historySelectionDelta).toBe(0);
    expect(comparison.recall.protectedOverflowChanged).toBe(false);
    expect(JSON.stringify(comparison)).not.toContain("SECRET foreign");
  });

  it("keeps a foreign private transcript row out of the captured request fingerprint", async () => {
    const withForeign = await runPromptScenario(makeScenario());
    const withoutForeign = await runPromptScenario(makeScenario({
      reportKey: "d4eaf2046f4f4a23a3a2b10b",
      transcript: makeScenario().transcript.slice(0, 1),
    }));

    expect(withForeign.requestFingerprint).toEqual(withoutForeign.requestFingerprint);
    expect(withForeign.renderedPrompt).toEqual(withoutForeign.renderedPrompt);
  });

  it("can exercise an ordinary public plea without historical archive", async () => {
    const baseline = getRecallBaselineCase("ordinary_endgame_speech");
    const report = await runPromptScenario(makeScenario({
      reportKey: "c4eaf2046f4f4a23a3a2b10b",
      promptClass: "ordinary_speech",
      phaseContext: { ...baseline.phaseContext, phase: Phase.PLEA },
      continuity: baseline.continuity,
      transcript: [],
      action: {
        kind: "plea",
        response: { message: "I kept my commitments and earned another day." },
      },
    }));

    expect(report.action).toBe("plea");
    expect(report.recallPlanReceipt.promptClass).toBe("ordinary_speech");
    expect(report.recallPlanReceipt.selectedLaneCounts.history).toBe(0);
  });

  it("replays the human-accepted Sage Round 2 chain through lobby and the next legal vote", async () => {
    const run = await runPromptScenarioChain(makeChainScenario());
    const { report, privatePack } = run;

    expect(report.canonicalElimination).toMatchObject({ committed: true });
    expect(report.canonicalElimination.survivorCount).toBe(10);
    expect(report.diary).toEqual({
      firstMessageAccepted: true,
      firstCognitionStatus: "updated",
      followUpPresent: true,
      followUpCognitionStatus: "updated",
    });
    expect(report.nextEligibleDecision).toMatchObject({
      action: "lobby",
      modelActionAccepted: true,
      cognitionStatus: "no_change",
    });
    expect(report.choiceDecision).toMatchObject({
      action: "vote",
      modelActionAccepted: true,
      selectedTargetWasLiving: true,
      cognitionStatus: "updated",
    });
    expect(report.choiceDecision.legalChoiceCount).toBe(9);
    expect(report.finalCognition).toEqual({
      revision: privatePack.finalBeliefLedger.revision,
      hasPosture: true,
      beliefEntryCount: privatePack.finalBeliefLedger.entries.length,
      tacticalNoteCount: 1,
    });
    expect(privatePack.finalBeliefLedger).toMatchObject({
      version: 1,
      posture: expect.stringContaining("Treat Luna as a consequential"),
    });
    expect(privatePack.finalBeliefLedger.entries).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          targetPlayerName: "Riven",
          stance: "suspect",
          trust: -1,
        }),
        expect.objectContaining({
          targetPlayerName: "Zara",
          stance: "working_ally",
          trust: 1,
        }),
      ]),
    );
    expect(privatePack.canonicalEvents.some((event) => event.type === "player.eliminated")).toBe(true);
    expect(privatePack.canonicalEvents.filter((event) => event.type === "player.eliminated")).toHaveLength(2);
    expect(privatePack.providerRequests).toHaveLength(4);
    const firstSystemPrompt = privatePack.providerRequests[0]?.instructions;
    expect(firstSystemPrompt).toBeString();
    // Thinking-schema calls (diary, follow-up diary, lobby) share the exact same Block A system prompt:
    for (const request of privatePack.providerRequests.slice(0, 3)) {
      expect(request.instructions).toBe(firstSystemPrompt);
    }
    for (const request of privatePack.providerRequests) {
      expect(request.instructions).toContain(
        "## Private Belief Ledger, Tactical Continuity & Seat Tools",
      );
    }

    for (const request of privatePack.providerRequests.slice(1, 2)) {
      const text = request.text as {
        format?: {
          schema?: {
            properties?: Record<string, { description?: unknown }>;
          };
        };
      };
      expect(text.format?.schema?.properties?.posture?.description).toContain("win-path");
      expect(text.format?.schema?.properties?.tacticalNote?.description).toContain("tactical handoff");
      expect(text.format?.schema?.properties?.beliefUpdates?.description).toContain("Contestants whose");
    }
    const voteText = privatePack.providerRequests[3]?.text as {
      format: { schema: { properties: Record<string, { description?: unknown }> } };
    };
    expect(voteText.format.schema.properties.posture?.description).toContain("win-path");
    expect(voteText.format.schema.properties.tacticalNote?.description).toContain("tactical handoff");
    expect(privatePack.decisionTraces.map((trace) => trace.action)).toEqual(["diary", "diary", "lobby", "vote"]);
    expect(privatePack.nextLobbyResponse.message).toContain("judge what we do now");
    expect(privatePack.nextVoteResponse.empowerTarget).toBe("1e846a8f-4df7-4cc4-a94e-c74452769080");
    expect(JSON.stringify(privatePack.providerRequests[2])).toContain("Plausible consensus-cover voter");
    expect(JSON.stringify(privatePack.providerRequests[3])).toContain("Treat Luna as a consequential");
    expect(JSON.stringify(privatePack.providerRequests[3])).toContain("Plausible consensus-cover voter");
    expect(JSON.stringify(privatePack.providerRequests[3])).toContain("Zara has my support for empower");
    expect(JSON.stringify(privatePack.providerRequests[3])).toContain("my provisional target is **Sage**");
    expect(JSON.stringify(privatePack.providerRequests[0])).toContain("Preserve Thane as a trusted barometer");
    expect(JSON.stringify(privatePack.providerRequests[1])).toContain("Treat Luna as a consequential");
    expect(privatePack.scenario.source).toMatchObject({
      acceptedAt: "2026-08-15",
      label: "Sage Round 2",
      game: {
        slug: "calm-cyan-frost",
        playerCount: 12,
        modelCatalogId: "openai:gpt-5.6-luna",
      },
      canonical: {
        eliminationSequence: 221,
        roundResultSequence: 223,
      },
    });

    const serializedReport = JSON.stringify(report);
    for (const privateText of [
      "Treat Luna as a consequential",
      "Audit Riven",
      "Treat Zara as the pivotal swing",
      makeChainScenario().actor.name,
      makeChainScenario().actor.id,
      makeChainScenario().source.game.id,
      makeChainScenario().source.decisions.firstDiary.decisionId,
    ]) {
      expect(serializedReport).not.toContain(privateText);
    }
  });

});
