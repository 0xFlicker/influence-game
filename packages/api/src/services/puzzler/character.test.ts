import { describe, expect, test } from "bun:test";
import { acceptContribution, communicationOpportunityContract, createDirector, nextOpportunity, observeCommunication,
  openWindow, profiledWindow, registerAllocation } from "@influence/engine/competitions/communication";
import { competitionRoster } from "@influence/engine/competitions/manifest";
import { nativeCompetitionSchema } from "@influence/engine/competitions/provider-schema";
import { validateValue } from "@influence/engine/competitions/schemas";
import { audioDeliveryGuidance } from "@influence/engine/audio-delivery";
import { puzzlerCharacterContext, puzzlerCompactionCharacter, PUZZLER_THINKING_CONTENT_GUIDANCE, withPuzzlerPromptGuidance } from "./character";

describe("Puzzler frozen common identity", () => {
  const context = { system: "House game rules", user: '{"dialogue":["visible claim"]}', compactableHistory: ['["visible claim"]'] };
  const seats = [
    { id: "p1", name: "Aster", character: { name: "Aster", personality: "skeptical", backstory: "archive keeper", performanceInstructions: "speak calmly", gender: "female" } },
    { id: "p2", name: "Briar", character: { name: "Briar", personality: "private-other-personality", backstory: "private-other-backstory", performanceInstructions: "private-other-performance", gender: "male" } },
  ];
  test("supplies only the actor's common character plus public name mapping", () => {
    const frozen = structuredClone(seats), result = puzzlerCharacterContext(context, "p1", frozen);
    expect(result.character).toEqual(seats[0]!.character);
    expect(result.context.system).toContain("archive keeper");
    expect(result.context.system).toContain("speak calmly");
    expect(result.context.user).toContain('{"id":"p2","name":"Briar"}');
    expect(JSON.stringify(result)).not.toContain("private-other");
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
    expect(prompt).toContain('{"id":"p3","name":"Aster"}');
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
  test("injects thinking and audio delivery guidance without duplicating on reapplication", () => {
    const result = puzzlerCharacterContext(context, "p1", seats);
    expect(result.context.system).toContain(PUZZLER_THINKING_CONTENT_GUIDANCE);
    expect(result.context.system).toContain(audioDeliveryGuidance());
    expect(withPuzzlerPromptGuidance(result.context.system)).toBe(result.context.system);
  });
});
