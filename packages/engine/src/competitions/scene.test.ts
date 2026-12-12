import { expect, test } from "bun:test";
import { validateSceneMoment, validateSceneRecipe, type SceneMoment, type SceneRecipe } from "./scene";

const roster = ["a", "b"];
const assets = ["lobby"];

test("accepts reusable scene composition and rejects out-of-bounds or undeclared data", () => {
  const play = { kind: "play", action: "Place Shape", title: "Mosaic", backgroundAssetId: "lobby", actorId: "a",
    main: { kind: "grid", width: 32, height: 32, cells: [{ row: 31, column: 31, ownerId: "a" }] } } satisfies SceneRecipe;
  expect(validateSceneRecipe(play, roster, assets)).toEqual(play);
  expect(() => validateSceneRecipe({ ...play, backgroundAssetId: "other" }, roster, assets)).toThrow("not declared");
  expect(() => validateSceneRecipe({ ...play, main: { ...play.main, width: 8 } }, roster, assets)).toThrow("within the board");
  expect(() => validateSceneRecipe({ ...play, durationMs: 10 }, roster, assets)).toThrow("Invalid scene recipe");
});

test("requires an accepted delivery for conversations and a complete ranking for results", () => {
  const speech = { id: "moment-1", ordinal: 1, scene: { kind: "conversation", title: "Talk" } };
  expect(() => validateSceneMoment(speech, roster, assets)).toThrow("matching accepted source");
  const result = { id: "moment-2", ordinal: 2, scene: { kind: "results", title: "Finished" }, result: {
    orderedPlayerIds: ["b", "a"], outcome: { kind: "selection", playerIds: ["b"] },
  } } satisfies SceneMoment;
  expect(validateSceneMoment(result, roster, assets)).toEqual(result);
  expect(() => validateSceneMoment({ ...result, result: { ...result.result, orderedPlayerIds: ["b"] } }, roster, assets)).toThrow("frozen roster");
});

test("binds visible player labels to distinct cast members and the accepted conversation", () => {
  const playerLabels = [{ playerId: "b", label: "East" }, { playerId: "a", label: "East" }];
  const rules = { kind: "rules", title: "Courtyard", rules: ["Reach the gate."], playerLabels } satisfies SceneRecipe;
  expect(validateSceneRecipe(rules, roster, [])).toEqual(rules);
  for (const playerId of ["a", "outsider"]) {
    expect(() => validateSceneRecipe({ ...rules, playerLabels: [playerLabels[1], { playerId, label: "West" }] }, roster, [])).toThrow("distinct players");
  }
  const moment = { id: "moment-2", ordinal: 2, scene: { kind: "conversation", title: "Quiet room", playerLabels },
    speech: { speakerId: "a", participants: ["a"], channelKind: "group", previousSpeakerId: null, addressedPlayerId: null, replyToPlayerId: null, text: "Hello." } };
  expect(() => validateSceneMoment(moment, roster, [])).toThrow("accepted participant");
});

test("qualifies typed board marks and metered zones against the frozen cast", () => {
  const grid = { kind: "grid", coordinates: true, width: 2, height: 2, cells: [{
    column: 1, row: 0, terrain: "goal", tokens: roster.map(playerId => ({ playerId, label: playerId.toUpperCase() })),
  }] };
  const play = { kind: "play", title: "Passage", action: "Arrive", main: grid };
  expect(validateSceneRecipe(play, roster, []).kind).toBe("play");
  for (const playerId of ["b", "unknown"])
    expect(() => validateSceneRecipe({ ...play, main: { ...grid, cells: [{ ...grid.cells[0], tokens: [
      { playerId: "b", label: "B" }, { playerId, label: "B" },
    ] }] } }, roster, [])).toThrow("Grid tokens");
  const zone = { label: "North dock", meter: { value: 4, target: 3 }, entries: [{ playerId: "a", label: "Cargo", value: "3" }] };
  const board = (z: unknown) => ({ ...play, main: { kind: "zones", zones: [z] } });
  expect(validateSceneRecipe(board(zone), roster, []).kind).toBe("play");
  expect(() => validateSceneRecipe(board({ ...zone, meter: { value: 4, target: 0 } }), roster, [])).toThrow();
  expect(() => validateSceneRecipe(board({ ...zone, entries: [{ label: "", playerId: "unknown" }] }), roster, [])).toThrow("outside the frozen roster");
});
