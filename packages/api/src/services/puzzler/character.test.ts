import { describe, expect, test } from "bun:test";
import { acceptContribution, communicationOpportunityContract, createDirector, nextOpportunity, observeCommunication,
  openWindow, profiledWindow, registerAllocation } from "@influence/engine/competitions/communication";
import { competitionRoster } from "@influence/engine/competitions/manifest";
import { nativeCompetitionSchema } from "@influence/engine/competitions/provider-schema";
import { validateValue } from "@influence/engine/competitions/schemas";
import type { HouseCommission } from "@influence/engine/competitions/result";
import { audioDeliveryGuidance } from "@influence/engine/audio-delivery";
import {
  PUZZLER_CAST_GENDER_GUIDANCE,
  PUZZLER_THINKING_CONTENT_GUIDANCE,
  puzzlerCharacterContext,
  puzzlerCommissionGuidance,
  puzzlerCompactionCharacter,
  withPuzzlerPromptGuidance,
} from "./character";

describe("Puzzler frozen common identity", () => {
  const context = { system: "House game rules", user: '{"dialogue":["visible claim"]}', compactableHistory: ['["visible claim"]'] };
  const seats = [
    { id: "p1", name: "Aster", character: { name: "Aster", personality: "skeptical", backstory: "archive keeper", performanceInstructions: "speak calmly", gender: "female" } },
    { id: "p2", name: "Briar", character: { name: "Briar", personality: "private-other-personality", backstory: "private-other-backstory", performanceInstructions: "private-other-performance", gender: "male" } },
    { id: "p3", name: "Cinder", character: { name: "Cinder", personality: "private-third-personality", backstory: "private-third-backstory", performanceInstructions: "private-third-performance", gender: null } },
  ];
  test("supplies only the actor's common character plus public name and gender mapping", () => {
    const frozen = structuredClone(seats), result = puzzlerCharacterContext(context, "p1", frozen);
    expect(result.character).toEqual(seats[0]!.character);
    expect(result.context.system).toContain("archive keeper");
    expect(result.context.system).toContain("speak calmly");
    expect(result.context.user).toContain('{"id":"p1","name":"Aster","gender":"female"}');
    expect(result.context.user).toContain('{"id":"p2","name":"Briar","gender":"male"}');
    expect(result.context.user).toContain('{"id":"p3","name":"Cinder","gender":null}');
    expect(JSON.stringify(result)).not.toContain("private-other");
    expect(JSON.stringify(result)).not.toContain("private-third");
    expect(result.context.compactableHistory).toEqual(context.compactableHistory);
    expect(result.context.user).toContain(result.context.compactableHistory[0]!);
    frozen[0]!.character.personality = "later edit";
    expect(result.character?.personality).toBe("skeptical");
  });
  test("a whisper keeps match player IDs even when only two of twelve players can hear it", () => {
    const roster = competitionRoster(12);
    const cast = roster.map((id, index) => ({ ...seats[index % 2]!, id }));
    const { window, allocation } = profiledWindow("pair", "whisper", "single", ["p12", "p3"]);
    const director = openWindow(registerAllocation(createDirector(roster), allocation), window);
    const opportunity = nextOpportunity(director, window.id)!;
    const { schema } = communicationOpportunityContract(director, opportunity);
    const native = nativeCompetitionSchema(schema);
    const prompt = puzzlerCharacterContext(context, opportunity.actorId, cast).context.user;
    expect(prompt).toContain("You are p12.");
    expect(prompt).toContain('{"id":"p3","name":"Aster","gender":"female"}');
    expect(prompt).not.toContain("addressAs");
    const decision = { kind: "speech", addressedPlayerId: "p3", replyTo: null, text: "Deal" } as const;
    for (const exact of [schema, native]) {
      expect(validateValue<typeof decision>(exact, decision)).toEqual(decision);
      for (const addressedPlayerId of ["p1", "s2", "seat-3"]) {
        expect(() => validateValue(exact, { ...decision, addressedPlayerId })).toThrow("Invalid value");
      }
    }
    const accepted = acceptContribution(director, { actorId: opportunity.actorId, opportunityId: opportunity.id, submissionId: "first", decision });
    expect(observeCommunication(accepted, { kind: "seat", playerId: "p3" })).toMatchObject([
      { speakerId: "p12", addressedPlayerId: "p3", audience: ["p12", "p3"] },
    ]);
    expect(observeCommunication(accepted, { kind: "seat", playerId: "p1" })).toEqual([]);
  });
  test("compaction carries the same personality and no Influence/Werewolf strategy", () => {
    const identity = puzzlerCompactionCharacter(seats[0]!.character);
    expect(identity.personality).toContain("Aster"); expect(identity.personality).toContain("speak calmly");
    expect(identity.backstory).toBe("archive keeper"); expect(identity.strategy).toBe("");
  });
  test("previously frozen inputs without a common-character snapshot retain their exact context", () => {
    expect(puzzlerCharacterContext(context, "p1", [{ id: "p1", name: "old name" }])).toEqual({ context });
    expect(() => puzzlerCharacterContext(context, "absent", seats)).toThrow("no frozen actor");
  });
  test("injects thinking, cast gender, and audio delivery guidance without duplicating on reapplication", () => {
    const result = puzzlerCharacterContext(context, "p1", seats);
    expect(result.context.system).toContain(PUZZLER_THINKING_CONTENT_GUIDANCE);
    expect(result.context.system).toContain(PUZZLER_CAST_GENDER_GUIDANCE);
    expect(result.context.system).toContain(audioDeliveryGuidance());
    expect(withPuzzlerPromptGuidance(result.context.system)).toBe(result.context.system);
  });
  test("injects commissioned match stakes for ranking, top selection, and bottom selection", () => {
    const baseCommission = { consequence: { kind: "record_result" }, criteriaId: "score", tiePolicyId: "order" } as const;
    const cases: Array<{ commission: HouseCommission; expected: string[] }> = [
      {
        commission: { ...baseCommission, outcome: { kind: "ranking" } },
        expected: ["Match stakes: The House records the full ranking.", "Every placement from 1st to last matters"],
      },
      {
        commission: { ...baseCommission, outcome: { kind: "selection", direction: "top", count: 1 } },
        expected: ["Match stakes: The House selects the top 1 player in the final ranking.", "Only 1st place wins this match"],
      },
      {
        commission: { ...baseCommission, outcome: { kind: "selection", direction: "top", count: 2 } },
        expected: ["Match stakes: The House selects the top 2 players in the final ranking.", "Prioritize securing a top-2 finish"],
      },
      {
        commission: { ...baseCommission, outcome: { kind: "selection", direction: "bottom", count: 1 } },
        expected: [
          "Match stakes: The House selects the bottom 1 player in the final ranking.",
          "Finishing last (bottom 1) loses and is singled out by the House",
          "Prioritize staying out of last place",
        ],
      },
      {
        commission: { ...baseCommission, outcome: { kind: "selection", direction: "bottom", count: 2 } },
        expected: [
          "Match stakes: The House selects the bottom 2 players in the final ranking.",
          "Finishing in the bottom 2 loses and is singled out by the House",
          "Prioritize staying out of the bottom 2",
        ],
      },
    ];
    for (const { commission, expected } of cases) {
      const guidance = puzzlerCommissionGuidance(commission);
      const result = puzzlerCharacterContext(context, "p1", seats, commission);
      for (const phrase of expected) {
        expect(guidance).toContain(phrase);
        expect(result.context.system).toContain(phrase);
      }
      expect(withPuzzlerPromptGuidance(result.context.system)).toBe(result.context.system);
    }
  });
});
