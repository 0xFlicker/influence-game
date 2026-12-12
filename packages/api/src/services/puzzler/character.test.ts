import { describe, expect, test } from "bun:test";
import { puzzlerCharacterContext, puzzlerCompactionCharacter } from "./character";

describe("Puzzler frozen common identity", () => {
  const context = { system: "House game rules", user: '{"dialogue":["visible claim"]}', compactableHistory: ['["visible claim"]'] };
  const seats = [
    { id: "A", name: "Aster", character: { name: "Aster", personality: "skeptical", backstory: "archive keeper", performanceInstructions: "speak calmly", gender: "female" } },
    { id: "B", name: "Briar", character: { name: "Briar", personality: "private-other-personality", backstory: "private-other-backstory", performanceInstructions: "private-other-performance", gender: "male" } },
  ];
  test("supplies only the actor's common character plus public name mapping", () => {
    const frozen = structuredClone(seats), result = puzzlerCharacterContext(context, "A", frozen);
    expect(result.character).toEqual(seats[0]!.character);
    expect(result.context.system).toContain("archive keeper");
    expect(result.context.system).toContain("speak calmly");
    expect(result.context.user).toContain('{"id":"B","name":"Briar"}');
    expect(JSON.stringify(result)).not.toContain("private-other");
    expect(result.context.compactableHistory).toEqual(context.compactableHistory);
    expect(result.context.user).toContain(result.context.compactableHistory[0]!);
    frozen[0]!.character.personality = "later edit";
    expect(result.character?.personality).toBe("skeptical");
  });
  test("keeps package identities and scopes short message addresses to this audience", () => {
    const cast = [{ ...seats[0]!, id: "s2" }, { ...seats[1]!, id: "West" }];
    const action = puzzlerCharacterContext(context, "West", cast);
    expect(action.character?.name).toBe("Briar");
    expect(action.context.user).toContain('{"id":"West","name":"Briar"}');
    expect(action.context.user).not.toContain("addressAs");
    const speech = puzzlerCharacterContext(context, "West", cast, [{ id: "West", ref: "s2" }]);
    expect(speech.character?.name).toBe("Briar");
    expect(speech.context.user).toContain('{"id":"West","name":"Briar","addressAs":"s2"}');
    expect(speech.context.user).toContain('{"id":"s2","name":"Aster"}');
  });
  test("compaction carries the same personality and no Influence/Werewolf strategy", () => {
    const identity = puzzlerCompactionCharacter(seats[0]!.character);
    expect(identity.personality).toContain("Aster"); expect(identity.personality).toContain("speak calmly");
    expect(identity.backstory).toBe("archive keeper"); expect(identity.strategy).toBe("");
  });
  test("previously frozen inputs without a common-character snapshot retain their exact context", () => {
    expect(puzzlerCharacterContext(context, "A", [{ id: "A", name: "old name" }])).toEqual({ context });
    expect(() => puzzlerCharacterContext(context, "absent", seats)).toThrow("no frozen actor");
  });
});
