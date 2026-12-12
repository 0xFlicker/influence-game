import { competitionRoster } from "@influence/engine/competitions/manifest";
import type { SceneBlock, SceneMoment } from "@influence/engine/competitions/scene";
import { HOUSE_BODY_ART } from "@influence/engine/house-character-art";
import { squarePortraitCrop } from "@influence/engine/character-portrait";
import type { PuzzlerAsset, PuzzlerSource } from "../lib/puzzler-api";

export function puzzlerSceneFixture(rendererDigest = `sha256:${"0".repeat(64)}`, background?: PuzzlerAsset): PuzzlerSource {
  const personas = ["strategic", "honest", "deceptive", "paranoid", "social", "aggressive"] as const;
  const ids = competitionRoster(personas.length);
  const seats = personas.map((persona, index) => {
    const art = HOUSE_BODY_ART[persona];
    return { id: ids[index]!, name: ["Aster and the long river crossing", "Briar", "Cinder", "Dara", "Ember", "Fern"][index]!,
      avatarUrl: index === 0 ? null : `/avatars/personas/${persona}.png`, fullBodyReferenceUrl: art.url,
      portraitCrop: squarePortraitCrop(art.url, art, .2 * art.width, .02 * art.height, .6 * art.width),
      headPosition: { sourceUrl: art.url, sourceHash: art.sha256, sourceWidth: art.width, sourceHeight: art.height, rect: { x: .35, y: .03, width: .3, height: .15 } } };
  });
  const title = "House competition";
  const grid: SceneBlock = { kind: "grid", width: 8, height: 8, cells: [{ column: 1, row: 2, ownerId: "p1", highlight: true }] };
  const inventory: Extract<SceneBlock, { kind: "inventory" }> = { kind: "inventory", owners: [{ playerId: "p1", items: [
    { label: "Square", count: 1, appearance: { kind: "shape", cells: [{ column: 0, row: 0 }, { column: 1, row: 0 }, { column: 0, row: 1 }, { column: 1, row: 1 }] } },
    { label: "Coins", count: 4 },
  ] }, { playerId: "p2", items: [{ label: "Three", appearance: { kind: "card", suit: "red" } }] }] };
  const lobbyInventory: typeof inventory = { kind: "inventory", owners: ids.map((playerId, index) => ({
    playerId, items: [inventory.owners[0]!.items[0]!, { label: "Red", count: 2, appearance: { kind: "card", suit: "red" } }, { label: "Coins", count: index + 1 }],
  })) };
  const wallPieces = [
    { label: "Bar", cells: [{ column: 0, row: 0 }, { column: 1, row: 0 }] },
    { label: "Elbow", cells: [{ column: 0, row: 0 }, { column: 1, row: 0 }, { column: 0, row: 1 }] },
    { label: "Stair", cells: [{ column: 1, row: 0 }, { column: 2, row: 0 }, { column: 0, row: 1 }, { column: 1, row: 1 }] },
  ];
  const wallMove = {
    kind: "play", title: "Switchback", action: "Move", actorId: "p4", text: "West stepped to F5.",
    main: { kind: "grid", width: 7, height: 7, cells: [
      { column: 5, row: 4, label: "W", ownerId: "p4", highlight: true }, { column: 4, row: 2, label: "#" },
      { column: 3, row: 3, label: "*/N/E" }, { column: 2, row: 1, label: "S" },
    ] },
    context: { kind: "text", text: "N North · E East · S South · W West · * bell · # wall · . empty" },
    inventory: { kind: "inventory", owners: ids.slice(1, 5).map((playerId, index) => ({ playerId,
      items: wallPieces.map(({ label, cells }, piece) => ({ label, count: index === 0 && piece === 0 ? 0 : 1, appearance: { kind: "shape" as const, cells } })),
    })) },
  } satisfies Extract<SceneMoment["scene"], { kind: "play" }>;
  const moments: SceneMoment[] = [
    { id: "moment-1", ordinal: 1, scene: { kind: "rules", title, rules: ["Trade cards and coins in the negotiation window.", "Finish the round to reveal the new scoring rule."] } },
    { id: "moment-2", ordinal: 2, scene: { kind: "play", title, action: "Place Shape", actorId: "p1", text: "Aster placed a square.", main: grid, inventory } },
    { id: "moment-3", ordinal: 3, scene: { kind: "conversation", title, context: grid, inventory }, speech: {
      speakerId: "p1", previousSpeakerId: "p2", channelKind: "whisper", participants: ["p1", "p2"],
      text: "I can trade a blue card before the reveal. Have a look at my offer and let me know which color you want in return.",
      addressedPlayerId: "p2", replyToPlayerId: "p1",
    } },
    { id: "moment-4", ordinal: 4, scene: { kind: "play", title, action: "Accept Trade", actorId: "p2", main: { kind: "table", columns: ["Received", "Coins paid"], rows: [["Blue Three", 2]] }, inventory } },
    { id: "moment-5", ordinal: 5, scene: { kind: "conversation", title, context: grid, inventory: lobbyInventory }, speech: {
      speakerId: "p3", previousSpeakerId: null, participants: ids, channelKind: "lobby", text: "We should wait for the reveal. The cards in the center look more valuable once the next rule is announced.",
      addressedPlayerId: null, replyToPlayerId: null,
    } },
    { id: "wall-move", ordinal: 6, scene: wallMove },
    { id: "wall-report", ordinal: 7, scene: { ...wallMove, text: [
      "West stepped to F5. From the west gate, the shortest route toward the bell now passes the wall at the center.",
      "The elbow still fits beside the eastern opening, where it would send north and south around opposite sides.",
      "West kept the last stair in hand and left the square beside the bell open for the next player.",
    ].join(" ") } },
    { id: "moment-6", ordinal: 8, scene: { kind: "results", title }, result: { orderedPlayerIds: ids, outcome: { kind: "selection", playerIds: ["p1", "p2"] } } },
  ];
  return { gameId: "fixture", versionDigest: `sha256:${"1".repeat(64)}`, rendererDigest, sourceDigest: `sha256:${"2".repeat(64)}`,
    audience: { kind: "combined" }, status: "completed", seats,
    moments: background ? moments.map(moment => ({ ...moment, scene: { ...moment.scene, backgroundAssetId: background.id } })) : moments,
    ...(background && { assets: [background] }),
  };
}
