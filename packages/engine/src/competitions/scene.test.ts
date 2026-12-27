import { expect, test } from "bun:test";
import { mingleMovementScene, validateSceneMoment, validateSceneRecipe, type SceneMoment, type SceneRecipe } from "./scene";

const roster = ["a", "b"];
const assets = ["lobby"];

test("binds a group change to the post-move cast and leaves historical play scenes alone", () => {
  const seats = [{ id: "a", name: "Ada" }, { id: "b", name: "Ben" }];
  const groups = [{ id: "g2", members: roster }];
  const moment = { id: "shared-2", ordinal: 2, ...mingleMovementScene(groups, { groupId: "g2", players: ["b"] }, seats, "lobby") };
  expect(validateSceneMoment(moment, roster, assets)).toEqual(moment);
  expect(moment.scene).toMatchObject({ text: "Ben joins Group 2." });
  expect(() => mingleMovementScene(groups, { groupId: "g3", players: ["b"] }, seats, "lobby")).toThrow("directory");
  for (const members of [["a"], ["b", "outsider"], ["b", "b"], []]) {
    expect(() => validateSceneMoment({ ...moment, movement: { players: ["b"], members } }, roster, assets)).toThrow();
  }
  expect(() => validateSceneMoment({ ...moment, thinking: { actorId: "b", text: "A secret ballot" } }, roster, assets)).toThrow("movement");
  const historical = { id: "event-2-1", ordinal: 2, scene: { kind: "play", title: "Puzzle", action: "Play" } } satisfies SceneMoment;
  expect(validateSceneMoment(historical, roster, assets)).toEqual(historical);
});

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

test("accepts bounded declarative svg blocks with all safe primitives and roster seat bindings", () => {
  const svg: SceneRecipe = {
    kind: "play",
    title: "Auction Track",
    action: "Bid",
    actorId: "a",
    main: {
      kind: "svg",
      viewBox: { width: 800, height: 480 },
      title: "Track and seat tokens",
      elements: [
        { kind: "rect", x: 10, y: 10, width: 780, height: 460, rx: 12, fill: "#181826", stroke: "rgba(255, 255, 255, 0.25)", strokeWidth: 2 },
        { kind: "line", x1: 40, y1: 240, x2: 760, y2: 240, stroke: "#d4af37", strokeWidth: 3, strokeDasharray: "6 4", strokeLinecap: "round" },
        { kind: "polyline", points: [{ x: 40, y: 100 }, { x: 200, y: 120 }, { x: 360, y: 90 }], fill: "none", stroke: "#88c0d0", strokeLinejoin: "round" },
        { kind: "polygon", points: [{ x: 500, y: 80 }, { x: 560, y: 120 }, { x: 500, y: 160 }], fill: "hsl(210, 50%, 40%)", opacity: 0.8 },
        { kind: "ellipse", cx: 400, cy: 240, rx: 45, ry: 25, fill: "transparent", stroke: "currentColor" },
        { kind: "path", d: "M 100 300 Q 250 220 400 300 T 700 300 Z", fill: "none", stroke: "#ffffff", strokeOpacity: 0.7 },
        {
          kind: "g",
          transform: "translate(120, 240) rotate(15)",
          seatColorOf: "a",
          children: [
            { kind: "circle", cx: 0, cy: 0, r: 22, seatColorOf: "a", fillOpacity: 0.9 },
            { kind: "text", x: 0, y: 4, seatSymbolOf: "a", fontSize: 16, fontWeight: "bold", textAnchor: "middle", dominantBaseline: "middle" },
            { kind: "text", x: 0, y: 38, seatNameOf: "b", text: "Challenger", fontSize: 12, textAnchor: "middle" },
          ],
        },
      ],
    },
  };
  expect(validateSceneRecipe(svg, roster, [])).toEqual(svg);
});

test("rejects unsafe svg primitives, attributes, colors, scripts, overflow counts, depth, and unknown seats", () => {
  const wrap = (svg: unknown) => ({ kind: "play", title: "Board", action: "Move", main: svg });
  const baseSvg = { kind: "svg", viewBox: { width: 400, height: 300 }, title: "Board", elements: [{ kind: "circle", cx: 50, cy: 50, r: 10 }] };

  // Unsafe element kinds & raw HTML/event attributes/external hrefs
  expect(() => validateSceneRecipe(wrap({ ...baseSvg, elements: [{ kind: "script", text: "alert(1)" }] }), roster, [])).toThrow("Invalid scene recipe");
  expect(() => validateSceneRecipe(wrap({ ...baseSvg, elements: [{ kind: "image", href: "https://evil.test/x.png" }] }), roster, [])).toThrow("Invalid scene recipe");
  expect(() => validateSceneRecipe(wrap({ ...baseSvg, elements: [{ kind: "circle", cx: 10, cy: 10, r: 5, onclick: "alert(1)" }] }), roster, [])).toThrow("Invalid scene recipe");
  expect(() => validateSceneRecipe(wrap({ ...baseSvg, elements: [{ kind: "circle", cx: 10, cy: 10, r: 5, href: "https://evil.test" }] }), roster, [])).toThrow("Invalid scene recipe");

  // Unsafe colors, transforms, path data, and HTML text
  expect(() => validateSceneRecipe(wrap({ ...baseSvg, elements: [{ kind: "circle", cx: 10, cy: 10, r: 5, fill: "url(#evil)" }] }), roster, [])).toThrow("safe color");
  expect(() => validateSceneRecipe(wrap({ ...baseSvg, elements: [{ kind: "circle", cx: 10, cy: 10, r: 5, stroke: "javascript:alert(1)" }] }), roster, [])).toThrow("safe color");
  expect(() => validateSceneRecipe(wrap({ ...baseSvg, elements: [{ kind: "circle", cx: 10, cy: 10, r: 5, transform: "expression(alert(1))" }] }), roster, [])).toThrow("transform is invalid");
  expect(() => validateSceneRecipe(wrap({ ...baseSvg, elements: [{ kind: "path", d: "M 0 0 javascript:alert(1)" }] }), roster, [])).toThrow("unsupported commands");
  expect(() => validateSceneRecipe(wrap({ ...baseSvg, title: "<script>alert(1)</script>" }), roster, [])).toThrow("safe non-empty text");
  expect(() => validateSceneRecipe(wrap({ ...baseSvg, elements: [{ kind: "text", x: 10, y: 10, text: "<img src=x>" }] }), roster, [])).toThrow("unsafe content");
  expect(() => validateSceneRecipe(wrap({ ...baseSvg, elements: [{ kind: "text", x: 10, y: 10 }] }), roster, [])).toThrow("visible content or a seat binding");

  // Bounds on viewBox, coordinates, total nested elements (>512), and group nesting depth (>4)
  expect(() => validateSceneRecipe(wrap({ ...baseSvg, viewBox: { width: 5000, height: 300 } }), roster, [])).toThrow("Invalid scene recipe");
  expect(() => validateSceneRecipe(wrap({ ...baseSvg, elements: [{ kind: "circle", cx: 99999, cy: 10, r: 5 }] }), roster, [])).toThrow("Invalid scene recipe");
  const manyCircles = Array.from({ length: 260 }, (_, i) => ({ kind: "circle", cx: i, cy: 10, r: 2 }));
  expect(() => validateSceneRecipe(wrap({
    ...baseSvg,
    elements: [{ kind: "g", children: manyCircles }, { kind: "g", children: manyCircles }],
  }), roster, [])).toThrow("maximum element count");
  let deep: unknown = { kind: "circle", cx: 1, cy: 1, r: 1 };
  for (let i = 0; i < 6; i++) deep = { kind: "g", children: [deep] };
  expect(() => validateSceneRecipe(wrap({ ...baseSvg, elements: [deep] }), roster, [])).toThrow("Invalid scene recipe");

  // Roster-checked seat bindings
  expect(() => validateSceneRecipe(wrap({ ...baseSvg, elements: [{ kind: "circle", cx: 10, cy: 10, r: 5, seatColorOf: "outsider" }] }), roster, [])).toThrow("outside the frozen roster");
  expect(() => validateSceneRecipe(wrap({ ...baseSvg, elements: [{ kind: "text", x: 10, y: 10, seatSymbolOf: "outsider" }] }), roster, [])).toThrow("outside the frozen roster");
  expect(() => validateSceneRecipe(wrap({ ...baseSvg, elements: [{ kind: "text", x: 10, y: 10, seatNameOf: "outsider" }] }), roster, [])).toThrow("outside the frozen roster");
});

test("validates optional scene moment thinking on spoken conversations and actor-owned play moments only", () => {
  const conv: SceneMoment = {
    id: "m-1",
    ordinal: 1,
    scene: { kind: "conversation", title: "Salon" },
    speech: { speakerId: "a", previousSpeakerId: null, channelKind: "lobby", participants: ["a", "b"], text: "Let us cooperate.", addressedPlayerId: "b", replyToPlayerId: null },
    thinking: { actorId: "a", text: "Testing whether they accept an early alliance." },
  };
  expect(validateSceneMoment(conv, roster, [])).toEqual(conv);
  expect(() => validateSceneMoment({ ...conv, thinking: { actorId: "b", text: "Wrong actor" } }, roster, [])).toThrow("must match the accepted speaker");

  const play: SceneMoment = {
    id: "m-2",
    ordinal: 2,
    scene: { kind: "play", title: "Board", action: "Claim", actorId: "b" },
    thinking: { actorId: "b", text: "Securing the corner before they notice." },
  };
  expect(validateSceneMoment(play, roster, [])).toEqual(play);
  expect(() => validateSceneMoment({ ...play, thinking: { actorId: "a", text: "Mismatch" } }, roster, [])).toThrow("matching scene actor");
  expect(() => validateSceneMoment({ ...play, scene: { kind: "play", title: "Board", action: "Resolve" }, thinking: { actorId: "b", text: "No actor" } }, roster, [])).toThrow("matching scene actor");

  const rules: SceneMoment = { id: "m-3", ordinal: 3, scene: { kind: "rules", title: "Intro", rules: ["Win."] }, thinking: { actorId: "a", text: "Invalid" } };
  expect(() => validateSceneMoment(rules, roster, [])).toThrow("only valid on conversation and actor-owned play moments");
});
