import { describe, expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { visualSpeechReadingMs } from "@influence/engine/visual-speech";
import { puzzlerSceneFixture } from "../../../scripts/puzzler-scene-fixture";
import { SceneStage } from "./scene-stage";
import { prepareSceneTimeline, sampleScene, sceneConversationCaption, type TimedPuzzlerSource, type TimedSceneMoment } from "./scene-timing";

const source = puzzlerSceneFixture();

describe("shared Puzzler scenes", () => {
  test("a title edit changes the visible play while retaining actor, assignment, action and board", () => {
    const actor = source.seats[1]!;
    const scene = {
      kind: "play" as const, actorId: actor.id, playerLabels: [{playerId: actor.id, label: "Seeker"}],
      action: "Choose", text: "The key was behind Moon.",
      main: {kind: "zones" as const, zones: ["Sun", "Moon", "Star"].map(label => ({label, entries: []}))},
    };
    const id = "event-8-1";
    for (const [width, height] of [[240,200],[316,674],[420,360],[1280,720]] as const) {
      for (const title of ["The doors open", "The Seeker chooses"]) {
        const moment = {id, ordinal: 2, scene: {...scene, title}};
        const match = {...source, moments: [source.moments[0]!, moment]};
        const timeline = prepareSceneTimeline(match, width, height, [id]);
        const full = prepareSceneTimeline(match, width, height);
        if (width >= 316) expect(timeline.pages).toHaveLength(1);
        for (const page of timeline.pages.toReversed()) {
          expect(page).toMatchObject({playTitle: title, focusId: actor.id, title: "Briar · Seeker", kicker: "Choose"});
          const elapsedMs = page.startMs + 1;
          const picture = renderToStaticMarkup(createElement(SceneStage, {timeline, elapsedMs}));
          for (const text of [title, "Briar · Seeker", "Choose"]) expect(picture).toContain(">" + text + "<");
          expect(page.board?.kind).toBe("zones");
          const start = full.pages.find(item => item.momentId === id)!.startMs;
          expect(sampleScene(full, start + elapsedMs).page?.playTitle).toBe(title);
        }
      }
    }
    for (const title of [actor.name, "Seeker", "Briar · Seeker", "choose", scene.text]) {
      const match = {...source, moments: [{id, ordinal: 1, scene: {...scene, title}}]};
      expect(prepareSceneTimeline(match, 640, 360).pages[0]!.playTitle).toBeUndefined();
    }
  });

  test("long play titles paginate on the sampled clock without displacing board or actor", () => {
    const move = source.moments.find(m => m.id === "wall-move")!;
    const title = "The final route through the long corridor to the far side of the board";
    const timeline = prepareSceneTimeline({...source, moments: [{...move, scene: {...move.scene, title}}]}, 316, 674);
    expect(timeline.pages.length).toBeGreaterThan(1);
    expect(timeline.pages.map(page => page.playTitle).join("")).toBe(title);
    for (const page of timeline.pages.toReversed()) {
      expect(page.title).toBe("Dara");
      expect(page.board?.kind).toBe("grid");
      expect(sampleScene(timeline, page.startMs + 1).page?.playTitle).toBe(page.playTitle);
    }
  });

  test("joins assignments by seat on the first rules page and keeps them scoped to each selected moment", () => {
    const rules = source.moments[0]!;
    const play = source.moments.find(moment => moment.id === "wall-move")!;
    if (rules.scene.kind !== "rules" || play.scene.kind !== "play" || !play.scene.actorId) throw new Error("Expected rules and a named move");
    const actorId = play.scene.actorId;
    const seat = source.seats.find(s => s.id === actorId)!;
    const labeledRules = { ...rules, scene: { ...rules.scene, playerLabels: [{ playerId: seat.id, label: "West" }] } };
    const labeledPlay = { ...play, scene: { ...play.scene, playerLabels: [{ playerId: seat.id, label: "East" }] } };
    const match = { ...source, moments: [labeledRules, labeledPlay] };
    const wide = prepareSceneTimeline(match, 1024, 576);
    expect(wide.pages[0]!.text).toBe(`${seat.name} · West`);
    const cut = prepareSceneTimeline(match, 316, 674, [play.id]);
    expect(cut.pages[0]!.title).toBe(`${seat.name} · East`);
    expect(cut.pages[0]!.playInventories?.owners.find(owner => owner.playerId === seat.id)?.ownerLabel).toBe(`${seat.name} · East`);
    const unlabeled = prepareSceneTimeline({ ...match, moments: [labeledRules, play] }, 1024, 576, [play.id]);
    expect(unlabeled.pages[0]!.title).toBe(seat.name);
  });
  test("isolated speech has the same measured scene as a full replay", () => {
    for (const [width, height] of [[240, 200], [316, 674], [1280, 720]]) {
      const full = prepareSceneTimeline(source, width!, height!);
      const cut = prepareSceneTimeline(source, width!, height!, ["moment-3"]);
      const selected = full.pages.filter(page => page.momentId === "moment-3");
      const relative = selected.map(({ startMs, endMs, momentStartMs, ...page }) => ({
        ...page, startMs: Math.round((startMs - momentStartMs) * .03), endMs: Math.round((endMs - momentStartMs) * .03),
      }));
      expect(cut.pages.map(({ startMs, endMs, momentStartMs, ...page }) => ({
        ...page, startMs: Math.round((startMs - momentStartMs) * .03), endMs: Math.round((endMs - momentStartMs) * .03),
      }))).toEqual(relative);
      expect(cut.source.moments.map(moment => moment.id)).toEqual(["moment-3"]);
      expect(cut.pages.every(page => page.context?.kind === "grid" && page.participantInventories?.length === 2)).toBe(true);
      for (const page of cut.pages.toReversed()) expect(sampleScene(cut, page.startMs).page).toEqual(page);
      expect(sampleScene(cut, cut.durationMs).page).toEqual(cut.pages.at(-1)!);
    }
  });

  test("owns canonical dialogue labels and accepted selection", () => {
    expect(sceneConversationCaption(source.moments[2]!, source)).toBe("To Briar");
    const results = prepareSceneTimeline(source, 240, 200, ["moment-6"]);
    const winners = results.pages.flatMap(page => page.primary?.kind === "ranking" ? page.primary.rows.filter(row => row.selected).map(row => row.playerId) : []);
    expect([...new Set(winners)]).toEqual(["p1", "p2"]);
    expect(() => prepareSceneTimeline(source, 640, 360, ["moment-6", "moment-6"])).toThrow("unknown or duplicate");
  });

  test("keeps a placement and its grid together when the picture fits", () => {
    const { pages } = prepareSceneTimeline(source, 640, 360, ["moment-2"]);
    expect(pages[0]!.text).toBe("Aster placed a square.");
    expect(pages[0]!.board?.kind).toBe("grid");
  });

  test("one advance shows the move, its board and every compact wall supply", () => {
    const move = source.moments.find(moment => moment.id === "wall-move")!;
    if (move.scene.kind !== "play" || !move.scene.inventory || move.scene.main?.kind !== "grid" || move.scene.context?.kind !== "text") throw new Error("Expected a wall move");
    const { inventory, ...withoutInventory } = move.scene;
    for (const [width, height] of [[316, 674], [640, 360], [1152, 648], [1280, 720]] as const) {
      const { pages, durationMs } = prepareSceneTimeline({ ...source, moments: [move] }, width, height);
      expect(pages).toHaveLength(1);
      expect(pages[0]!.board).toEqual(move.scene.main);
      expect(pages[0]!.text).toBe(move.scene.text!);
      expect(pages[0]!.context).toEqual(move.scene.context);
      expect(pages[0]!.playInventories?.owners.map(owner => owner.playerId)).toEqual(inventory.owners.map(owner => owner.playerId));
      expect(durationMs).toBe(prepareSceneTimeline({ ...source, moments: [{ ...move, scene: withoutInventory }] }, width, height).durationMs);
    }
  });

  test("keeps the board and every owner visible while long move copy paginates in an isolated cut", () => {
    const move = source.moments.find(moment => moment.id === "wall-report")!;
    if (move.scene.kind !== "play" || !move.scene.inventory || move.scene.main?.kind !== "grid") throw new Error("Expected a wall move");
    const owners = move.scene.inventory.owners.map(owner => owner.playerId);
    for (const [width, height] of [[240, 200], [316, 674], [640, 360]] as const) {
      const full = prepareSceneTimeline(source, width, height);
      const cut = prepareSceneTimeline(source, width, height, [move.id]);
      expect(cut.source.moments).toEqual([move]);
      if (width === 240) expect(cut.pages.length).toBeGreaterThan(1);
      const fragments = cut.pages.filter((page, index, pages) => !index || page.text !== pages[index - 1]!.text);
      expect(fragments.map(page => page.text).join("")).toBe(move.scene.text!);
      const match = full.pages.find(candidate => candidate.momentId === move.id)!;
      for (const page of cut.pages.toReversed()) {
        const sampled = sampleScene(full, match.momentStartMs + page.startMs).page!;
        expect(sampleScene(cut, page.startMs).page).toBe(page);
        expect(sampled.text).toBe(page.text);
        expect(sampled.board).toEqual(move.scene.main);
        expect(page.board).toEqual(sampled.board);
        expect(page.playInventories?.owners.map(owner => owner.playerId)).toEqual(owners);
      }
    }
  });

  test("a long inventory owner name fits alongside the other players at desktop width", () => {
    const name = "Briar at the northern crossing";
    const seats = source.seats.map(seat => seat.id === "p2" ? { ...seat, name } : seat);
    const { pages } = prepareSceneTimeline({ ...source, seats }, 1280, 720, ["wall-move"]);
    expect(pages).toHaveLength(1);
    expect(pages[0]!.playInventories?.owners[0]?.ownerLabel).toBe(name);
  });

  test("a table play keeps its accepted values and owner supplies without inventing a board", () => {
    const trade = source.moments.find(moment => moment.id === "moment-4")!;
    const cut = prepareSceneTimeline(source, 1280, 720, [trade.id]);
    expect(cut.pages.every(page => !page.board)).toBe(true);
    expect(cut.pages[0]?.primary).toMatchObject({ kind: "table", columns: ["Received", "Coins paid"], rows: [["Blue Three", "2"]] });
    expect(cut.pages[0]?.playInventories?.owners.map(owner => owner.playerId)).toEqual(["p1", "p2"]);
    expect(cut.pages).toHaveLength(1);
  });

  test("score tables keep the rows, caption and hands together and do not hold a speaker", () => {
    const play = source.moments.find(m => m.id === "moment-4")!;
    const lobby = source.moments.find(m => m.id === "moment-3")!;
    if (play.scene.kind !== "play" || lobby.scene.kind !== "conversation" || !lobby.speech) throw new Error("Expected social play");
    const scores = { kind: "table" as const, columns: ["Seat", "Points", "Seals"], rows: [["Fox", 3, 1], ["Owl", 6, 0]] };
    const expected = { kind: "table", columns: scores.columns, rows: [["Fox", "3", "1"], ["Owl", "6", "0"]] };
    const action = { ...play, scene: { ...play.scene, main: scores, text: "Owl inspected the lot." } };
    const speech = { ...lobby, scene: { ...lobby.scene, context: scores }, speech: { ...lobby.speech, text: "Call my bluff." } };
    for (const [w, h] of [[316, 674], [640, 360], [1280, 720]] as const) {
      const match = { ...source, seats: source.seats.map((seat, i) => i === 0 ? { ...seat, name: "Aster" } : seat), moments: [speech, action] };
      const timeline = prepareSceneTimeline(match, w, h);
      expect(timeline.pages).toHaveLength(2);
      const [conversation, sale] = timeline.pages;
      expect(conversation?.context).toMatchObject(expected);
      expect(conversation?.participantInventories).toHaveLength(2);
      expect(conversation?.text).toBe("Call my bluff.");
      const plain = prepareSceneTimeline({ ...match, moments: [{ ...speech, scene: { ...speech.scene, context: undefined } }] }, w, h);
      expect(conversation?.endMs).toBe(plain.durationMs);
      expect(sale?.primary).toMatchObject(expected);
      expect(sale?.text).toBe(action.scene.text);
      expect(sale?.playInventories?.owners).toHaveLength(2);
      const cut = prepareSceneTimeline(match, w, h, [action.id]);
      expect(cut.pages).toHaveLength(1);
      expect(sampleScene(cut, 0).page?.primary).toEqual(sampleScene(timeline, sale!.startMs).page?.primary);
      expect(sampleScene(timeline, 0).page).toBe(conversation!);
    }
  });

  test("a seven-seat score table keeps whole headings on a phone and switches to fields in a smaller picture", () => {
    const result = source.moments.at(-1)!;
    if (result.scene.kind !== "results") throw new Error("Expected results");
    const columns = ["Delegate", "Ballots", "Oath", "Seals", "Total"];
    const rows = [["B",15,6,1,22], ["C",15,6,0,21], ["D",9,0,2,11], ["F",10,0,1,11], ["G",8,0,2,10], ["A",10,0,0,10], ["E",5,0,1,6]];
    const resultWithScores = { ...result, scene: { ...result.scene, details: { kind: "table" as const, columns, rows } } };
    const cut = { ...source, moments: [resultWithScores] };
    const phone = prepareSceneTimeline(cut, 316, 674);
    const tables = phone.pages.filter(page => page.primary?.kind === "table").map(page => page.primary!);
    expect(tables).toHaveLength(1);
    expect(tables[0]).toMatchObject({ columns, rows: rows.map(row => row.map(String)) });
    if (tables[0]?.kind !== "table") throw new Error("Expected a comparable scoreboard");
    expect(tables[0].fontSize).toBeGreaterThanOrEqual(14);
    expect(prepareSceneTimeline(cut, 240, 200).pages.some(page => page.primary?.kind === "rows")).toBe(true);
  });

  test("a tall table repeats its headings and preserves every record in order in a short picture", () => {
    const play = source.moments.find(m => m.id === "moment-4")!;
    if (play.scene.kind !== "play") throw new Error("Expected play");
    const rows = Array.from({ length: 24 }, (_, i) => [String(i + 1), i % 2 ? "Fox" : "Owl"]);
    const match = { ...source, moments: [{ ...play, scene: { ...play.scene, main: { kind: "table" as const, columns: ["Sale", "Seat"], rows } } }] };
    const cut = prepareSceneTimeline(match, 640, 360);
    expect(cut.pages.length).toBeGreaterThan(1);
    const records = cut.pages.flatMap(p => {
      if (p.primary?.kind !== "table") throw new Error("Expected aligned records");
      expect(p.primary.columns).toEqual(["Sale", "Seat"]);
      expect(p.primary.rows.length).toBeGreaterThan(1);
      return p.primary.rows;
    });
    expect(records).toEqual(rows);
    for (const page of cut.pages.toReversed()) expect(sampleScene(cut, page.startMs).page).toBe(page);
  });

  test("shows each lobby inventory together without delaying the next speaker", () => {
    const seats = source.seats.slice(0, 4).map((seat, index) => ({ ...seat, name: index === 0 ? "Aster" : seat.name }));
    const participants = seats.map(seat => seat.id);
    const conversation = source.moments[2]!;
    if (conversation.scene.kind !== "conversation" || !conversation.scene.inventory || !conversation.speech) throw new Error("Expected a conversation fixture");
    const { inventory, ...scene } = conversation.scene;
    const piece = inventory.owners[0]!.items[0]!;
    const items = [...Array.from({ length: 6 }, (_, index) => ({ ...piece, label: `Piece ${index + 1}`, count: undefined })), { label: "Coins", count: 6 }];
    const speech = { ...conversation.speech, channelKind: "lobby" as const, participants, speakerId: "p4", previousSpeakerId: null,
      addressedPlayerId: null, replyToPlayerId: null, text: "Let's share what we can and plan our next move." };
    const first = { ...conversation, scene: { ...scene, inventory: { ...inventory, owners: participants.map(playerId => ({ playerId, items })) } }, speech };
    const next = { ...conversation, id: "next", scene, speech: { ...speech, speakerId: "p2", text: "I can go first." } };
    for (const [width, height] of [[640, 360], [1152, 648], [1280, 720]] as const) {
      const timeline = prepareSceneTimeline({ ...source, seats, moments: [first, next] }, width, height);
      const withoutInventory = prepareSceneTimeline({ ...source, seats, moments: [{ ...first, scene }, next] }, width, height);
      expect(timeline.pages[0]?.participantInventories?.map(owner => ({ ...owner, rows: owner.rows.flat() }))).toEqual(participants.map(playerId => ({ playerId, rows: items })));
      expect(timeline.pages[0]?.focusId).toBe("p4");
      const end = withoutInventory.pages[0]!.endMs;
      expect(timeline.pages[0]?.endMs).toBe(end);
      expect(sampleScene(timeline, end).page?.focusId).toBe("p2");
    }
    const compact = prepareSceneTimeline({ ...source, seats, moments: [first] }, 240, 200);
    expect(compact.pages.every(page => page.participantInventories?.map(owner => owner.playerId).join() === participants.join())).toBe(true);
    for (const playerId of participants) {
      const pieces = compact.pages.flatMap(page => page.participantInventories!.find(owner => owner.playerId === playerId)!.rows.flat());
      expect(pieces).toEqual(items);
    }
  });
});

test("keeps the dock comparison on screen through the action and an isolated reverse seek", () => {
  const actor = source.seats[0]!;
  const moment = { id: "landing", ordinal: 2, scene: { kind: "play" as const, title: "Crossing", action: "Land",
    text: "The lead dock wins.", actorId: actor.id,
    main: { kind: "zones" as const, zones: [
      { label: "Reef", value: "Landed", meter: { value: 3, target: 4 }, entries: [{ playerId: actor.id, label: "Cargo", value: "3" }] },
      { label: "Glass", value: "Missed", entries: [] },
    ] }, context: { kind: "zones" as const, zones: [{ label: "This landing", entries: [{ label: "Charter", value: "+2" }] }] },
  } };
  for (const [w, h] of [[1024,576],[316,674],[400,240]]) {
    const game = { ...source, moments: [source.moments[0]!, moment] };
    const timeline = prepareSceneTimeline(game, w!, h!);
    const cut = prepareSceneTimeline(game, w!, h!, [moment.id]);
    for (const page of [...cut.pages].reverse()) {
      const same = sampleScene(timeline, timeline.pages.find(p => p.momentId === moment.id)!.startMs + page.startMs + 1).page!;
      expect(page.board).toEqual(same.board);
      expect(page.board?.kind).toBe("zones");
      expect(page.context?.kind).toBe("zones");
    }
    if (h! >= 576) expect(cut.pages).toHaveLength(1);
  }
});

test("keeps a five-player market, a two-word action and all hands on one play", () => {
  const seats = ["Aster", "Briar", "Cinder", "Dara", "Ember"].map((name, i) => ({ ...source.seats[i]!, name }));
  const playerLabels = seats.map((s, i) => ({ playerId: s.id, label: "Gallery " + String.fromCharCode(65 + i) }));
  const scene = {
    kind: "play" as const, title: "Last round", action: "Buy painting", actorId: seats[2]!.id, playerLabels,
    main: { kind: "zones" as const, zones: playerLabels.map(owner => ({ label: owner.label, entries: [{ label: "", playerId: owner.playerId }, { label: "Silk", value: "3" }] })) },
    inventory: { kind: "inventory" as const, owners: seats.map(({ id }, i) => ({ playerId: id, items: [
      ...[["Gold"], ["Glass"], ["Clay", "Silk", "Gold"], ["Ink"], ["Clay", "Silk"]][i]!.map(suit => ({ label: suit, count: 1, appearance: { kind: "card" as const, suit } })),
      { label: "Coins", count: 4 }, { label: ["Gold", "Glass", "Clay", "Ink", "Silk"][i] + " patron" },
    ] })) },
  };
  for (const [width, height] of [[640,360],[316,674],[1024,576]]) {
    const { pages } = prepareSceneTimeline({ ...source, seats, moments: [{ id: "purchase", ordinal: 1, scene }] }, width!, height!);
    expect(pages.length, width + " by " + height + " " + pages.map(p => p.kicker).join(" / ")).toBe(1);
    expect(pages[0]!.kicker).toBe("Buy painting");
    const hands = pages[0]!.playInventories!.owners;
    expect(hands.map(o => o.playerId)).toEqual(seats.map(s => s.id));
    for (const hand of hands) {
      const labels = hand.rows.flat().map(item => item.label).join(" ");
      expect(labels).toContain("Coins");
      expect(labels).toContain("patron");
    }
  }
});

describe("strict spoken message beat timing (Milestone 1.1)", () => {
  function buildEightSeats() {
    const base = source.seats;
    const extraNames = [
      "Aster of the Long Northern River Crossing",
      "Briar of the Eastern Watchtower Bell",
      "Cinder of the Western Market Square",
      "Dara of the Southern Harbor Pier",
      "Ember of the High Stone Gallery",
      "Fern of the Old Lantern Courtyard",
      "Gale of the Upper Canal Bridge",
      "Harbor of the Outer Quarry Gate",
    ];
    return extraNames.map((name, index) => ({
      ...base[index % base.length]!,
      id: `p${index + 1}`,
      name,
    }));
  }

  function buildHeavyContextTable(rowCount = 96) {
    return {
      kind: "table" as const,
      columns: ["Round", "Claim", "Score", "Ledger"],
      rows: Array.from({ length: rowCount }, (_, i) => [
        `R${i + 1}`,
        `Route ${(i % 8) + 1}`,
        i * 3,
        `Entry ${i + 1} recorded`,
      ]),
    };
  }

  function buildHeavyInventory(playerIds: readonly string[], itemsPerPlayer = 30) {
    return {
      kind: "inventory" as const,
      owners: playerIds.map(playerId => ({
        playerId,
        items: Array.from({ length: itemsPerPlayer }, (_, i) => ({
          label: `Relic-${i + 1}`,
          count: (i % 5) + 1,
        })),
      })),
    };
  }

  test("short 1-sentence message in an 8-player lobby with 6+ page context and 4+ page inventories produces 1 beat matching visualSpeechReadingMs alone", () => {
    const speechText = "Hold your coins until the next reveal.";
    const expectedMs = visualSpeechReadingMs(speechText);
    const eightSeats = buildEightSeats();
    const eightIds = eightSeats.map(seat => seat.id);
    const twoSeats = eightSeats.slice(0, 2).map((seat, i) => ({ ...seat, name: i === 0 ? "Al" : "Bo" }));
    const twoIds = twoSeats.map(seat => seat.id);
    const heavyTable = buildHeavyContextTable(120);
    const heavyInventory = buildHeavyInventory(eightIds, 32);

    const heavyLobbyMoment: TimedSceneMoment = {
      id: "heavy-lobby",
      ordinal: 1,
      scene: {
        kind: "conversation",
        title: "An unusually verbose competition chapter heading that wraps across several narrow lines",
        playerLabels: eightIds.map((playerId, i) => ({
          playerId,
          label: `Delegate Guild Chapter ${i + 1}`,
        })),
        context: heavyTable,
        inventory: heavyInventory,
      },
      speech: {
        speakerId: "p1",
        previousSpeakerId: "p2",
        channelKind: "lobby",
        participants: eightIds,
        text: speechText,
        addressedPlayerId: "p8",
        replyToPlayerId: "p2",
      },
    };

    const bareTwoPlayerMoment: TimedSceneMoment = {
      id: "bare-two-player",
      ordinal: 1,
      scene: {
        kind: "conversation",
        title: "Chat",
      },
      speech: {
        speakerId: "p1",
        previousSpeakerId: null,
        channelKind: "whisper",
        participants: twoIds,
        text: speechText,
        addressedPlayerId: null,
        replyToPlayerId: null,
      },
    };

    const bareEightPlayerMoment: TimedSceneMoment = {
      id: "bare-eight-player",
      ordinal: 1,
      scene: {
        kind: "conversation",
        title: "Chat",
      },
      speech: {
        speakerId: "p1",
        previousSpeakerId: null,
        channelKind: "lobby",
        participants: eightIds,
        text: speechText,
        addressedPlayerId: null,
        replyToPlayerId: null,
      },
    };

    for (const [width, height] of [[316, 674], [640, 360], [1280, 720]] as const) {
      // Sanity check: the context table genuinely spans >= 6 pages in a comparable non-conversation slot.
      const tableOnlyPlay = prepareSceneTimeline(
        {
          ...source,
          seats: eightSeats,
          moments: [{
            id: "table-check",
            ordinal: 1,
            scene: { kind: "play", title: "Scores", action: "Inspect", main: heavyTable },
          }],
        },
        width,
        height,
      );
      expect(tableOnlyPlay.pages.length).toBeGreaterThanOrEqual(6);

      const heavy = prepareSceneTimeline({ ...source, seats: eightSeats, moments: [heavyLobbyMoment] }, width, height);
      const bareTwo = prepareSceneTimeline({ ...source, seats: twoSeats, moments: [bareTwoPlayerMoment] }, width, height);
      const bareEight = prepareSceneTimeline({ ...source, seats: eightSeats, moments: [bareEightPlayerMoment] }, width, height);

      expect(heavy.pages).toHaveLength(1);
      expect(bareTwo.pages).toHaveLength(1);
      expect(bareEight.pages).toHaveLength(1);

      expect(heavy.pages[0]!.text).toBe(speechText);
      expect(heavy.durationMs).toBe(expectedMs);
      expect(bareTwo.durationMs).toBe(expectedMs);
      expect(bareEight.durationMs).toBe(expectedMs);
      expect(heavy.pages[0]!.endMs - heavy.pages[0]!.startMs).toBe(expectedMs);

      // Context and participant inventories still render page 0 without multiplying beats,
      // and the inventory genuinely overflows into >= 4 pages at every tested viewport.
      expect(heavy.pages[0]!.context).toBeDefined();
      expect(heavy.pages[0]!.participantInventories).toHaveLength(8);
      expect(heavy.pages[0]!.participantInventories![0]!.rows.flat().length).toBeLessThanOrEqual(8);
    }

    // Also verify a very short 3-word message hits the exact 3000ms visualSpeechReadingMs floor (no 3500ms or +650ms padding).
    const shortSpeech = "Call my bluff.";
    expect(visualSpeechReadingMs(shortSpeech)).toBe(3000);
    const shortTimeline = prepareSceneTimeline(
      {
        ...source,
        seats: eightSeats,
        moments: [{
          ...heavyLobbyMoment,
          id: "short-lobby",
          speech: { ...heavyLobbyMoment.speech!, text: shortSpeech },
        }],
      },
      1280,
      720,
    );
    expect(shortTimeline.pages).toHaveLength(1);
    expect(shortTimeline.durationMs).toBe(3000);
  });

  test("multi-page long speech paginates cleanly on speech pages only without repeating speech bubbles", () => {
    const eightSeats = buildEightSeats();
    const eightIds = eightSeats.map(seat => seat.id);
    const longSpeech = [
      "First, let us compare every open route before anyone spends their remaining coins on the central gallery.",
      "Second, if Briar and Cinder trade blue cards now, the scoring threshold shifts before the eastern crossing opens.",
      "Third, Dara still holds two seals and can block the harbor unless we coordinate our next three placements carefully.",
      "Fourth, whoever leads after the reveal will face a combined block unless we settle the side bargain right now.",
      "Fifth, please confirm whether you are holding gold or silk so nobody wastes an action on a dead square.",
    ].join(" ");

    const baseMoment: TimedSceneMoment = {
      id: "long-speech",
      ordinal: 1,
      scene: { kind: "conversation", title: "Lobby" },
      speech: {
        speakerId: "p3",
        previousSpeakerId: "p1",
        channelKind: "lobby",
        participants: eightIds,
        text: longSpeech,
        addressedPlayerId: null,
        replyToPlayerId: null,
      },
    };
    const heavyMoment: TimedSceneMoment = {
      ...baseMoment,
      scene: {
        kind: "conversation",
        title: "Long multi-line lobby chapter header that overflows narrow frames",
        context: buildHeavyContextTable(120),
        inventory: buildHeavyInventory(eightIds, 32),
      },
    };

    for (const [width, height] of [[316, 674], [640, 360]] as const) {
      const heavy = prepareSceneTimeline({ ...source, seats: eightSeats, moments: [heavyMoment] }, width, height);
      expect(heavy.pages.length).toBeGreaterThan(1);
      // Every speech page is unique — never repeated across extra beats for context/inventory/names.
      for (let i = 1; i < heavy.pages.length; i++) {
        expect(heavy.pages[i]!.text).not.toBe(heavy.pages[i - 1]!.text);
      }
      expect(heavy.pages.map(page => page.text).join("")).toBe(longSpeech);
      // Each beat's duration matches visualSpeechReadingMs(page.text) strictly.
      for (const page of heavy.pages) {
        expect(page.endMs - page.startMs).toBe(visualSpeechReadingMs(page.text));
      }
      for (const page of heavy.pages.toReversed()) {
        expect(sampleScene(heavy, page.startMs + 1).page).toBe(page);
      }
    }
  });

  test("audio recordingDurationMs override drives beat length directly on single-page, multi-page, and play moments", () => {
    const eightSeats = buildEightSeats();
    const eightIds = eightSeats.map(seat => seat.id);
    const shortSpeech = "Deal.";
    const baseMoment: TimedSceneMoment = {
      id: "voiced-short",
      ordinal: 1,
      scene: {
        kind: "conversation",
        title: "Lobby",
        context: buildHeavyContextTable(120),
        inventory: buildHeavyInventory(eightIds, 32),
      },
      speech: {
        speakerId: "p1",
        previousSpeakerId: null,
        channelKind: "lobby",
        participants: eightIds,
        text: shortSpeech,
        addressedPlayerId: null,
        replyToPlayerId: null,
      },
    };

    // 1. Shorter-than-3000ms audio via options map (no 3000ms/3500ms floor clamping).
    const shortVoiced = prepareSceneTimeline(
      { ...source, seats: eightSeats, moments: [baseMoment] },
      1280,
      720,
      undefined,
      { recordingDurationMs: { "voiced-short": 1800 } },
    );
    expect(shortVoiced.pages).toHaveLength(1);
    expect(shortVoiced.durationMs).toBe(1800);
    expect(shortVoiced.pages[0]!.recordingDurationMs).toBe(1800);

    // 2. Longer audio via moment.recording.durationMs and moment.recordingDurationMs and options resolver.
    const fromRecordingObj = prepareSceneTimeline(
      { ...source, seats: eightSeats, moments: [{ ...baseMoment, recording: { durationMs: 7400 } }] },
      1280,
      720,
    );
    expect(fromRecordingObj.durationMs).toBe(7400);
    expect(fromRecordingObj.pages[0]!.recordingDurationMs).toBe(7400);

    const fromMomentField = prepareSceneTimeline(
      { ...source, seats: eightSeats, moments: [{ ...baseMoment, recordingDurationMs: 5200 }] },
      1280,
      720,
    );
    expect(fromMomentField.durationMs).toBe(5200);

    const fromResolver = prepareSceneTimeline(
      { ...source, seats: eightSeats, moments: [{ ...baseMoment, recordingDurationMs: 5200 }] },
      1280,
      720,
      undefined,
      { recordingDurationMs: moment => (moment.id === "voiced-short" ? 4100 : undefined) },
    );
    expect(fromResolver.durationMs).toBe(4100);

    // 3. Multi-page speech splits a single moment recording cleanly across speech pages with exact total duration.
    const longSpeech = Array.from({ length: 8 }, (_, i) => `Sentence ${i + 1} explains our exact alliance plan for the upcoming vote.`).join(" ");
    const multiMoment: TimedSceneMoment = {
      ...baseMoment,
      id: "voiced-long",
      speech: { ...baseMoment.speech!, text: longSpeech },
      recording: { durationMs: 9000 },
    };
    const multiTimeline = prepareSceneTimeline({ ...source, seats: eightSeats, moments: [multiMoment] }, 316, 674);
    expect(multiTimeline.pages.length).toBeGreaterThan(1);
    expect(multiTimeline.durationMs).toBe(9000);
    expect(multiTimeline.pages.map(p => p.text).join("")).toBe(longSpeech);
    expect(multiTimeline.pages.reduce((sum, p) => sum + (p.recordingDurationMs ?? 0), 0)).toBe(9000);
    for (const page of multiTimeline.pages.toReversed()) {
      expect(page.endMs).toBeGreaterThan(page.startMs);
      expect(sampleScene(multiTimeline, page.startMs).page).toBe(page);
    }

    // 4. Play moment with narrator audio override uses recordingDurationMs directly.
    const move = source.moments.find(m => m.id === "wall-move")!;
    const voicedPlaySource: TimedPuzzlerSource = {
      ...source,
      moments: [{ ...move, recording: { durationMs: 2400 } }],
    };
    const voicedPlay = prepareSceneTimeline(voicedPlaySource, 1280, 720);
    expect(voicedPlay.pages).toHaveLength(1);
    expect(voicedPlay.durationMs).toBe(2400);

    // 5. Non-positive or non-finite recording durations fail closed.
    for (const bad of [0, -100, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() =>
        prepareSceneTimeline(
          { ...source, seats: eightSeats, moments: [{ ...baseMoment, recordingDurationMs: bad }] },
          1280,
          720,
        ),
      ).toThrow("Recording duration must be a positive finite number");
    }
  });

  test("play moments do not bill participant names or multiply beats for overflowing auxiliary inventory shelves", () => {
    const eightSeats = buildEightSeats();
    const eightIds = eightSeats.map(seat => seat.id);
    const shortSeats = eightSeats.map((seat, i) => ({ ...seat, name: `P${i + 1}` }));
    const move = source.moments.find(m => m.id === "wall-move")!;
    if (move.scene.kind !== "play") throw new Error("Expected play");

    const sceneWithoutInventory = { ...move.scene };
    delete sceneWithoutInventory.inventory;
    const overflowingInventory = buildHeavyInventory(eightIds, 24);
    const playWithOverflow: TimedSceneMoment = {
      ...move,
      id: "play-overflow",
      scene: { ...sceneWithoutInventory, actorId: "p4", inventory: overflowingInventory },
    };
    const playWithoutInventory: TimedSceneMoment = {
      ...move,
      id: "play-plain",
      scene: { ...sceneWithoutInventory, actorId: "p4" },
    };

    for (const [width, height] of [[316, 674], [640, 360], [1280, 720]] as const) {
      const overflowLongNames = prepareSceneTimeline({ ...source, seats: eightSeats, moments: [playWithOverflow] }, width, height);
      const plainLongNames = prepareSceneTimeline({ ...source, seats: eightSeats, moments: [playWithoutInventory] }, width, height);
      const plainShortNames = prepareSceneTimeline({ ...source, seats: shortSeats, moments: [playWithoutInventory] }, width, height);

      expect(overflowLongNames.pages).toHaveLength(1);
      expect(plainLongNames.pages).toHaveLength(1);
      expect(plainShortNames.pages).toHaveLength(1);
      // Confirm the auxiliary shelf genuinely overflowed (didn't fit all 8 owners x 24 items on page 0).
      const page0Shelf = overflowLongNames.pages[0]!.playInventories!;
      expect(page0Shelf.owners.length < eightIds.length || page0Shelf.owners[0]!.rows.flat().length < 24).toBe(true);
      // Overflowing auxiliary shelf never adds beats or inflates duration.
      expect(overflowLongNames.durationMs).toBe(plainLongNames.durationMs);
      // Long actor name never inflates play beat duration.
      expect(plainLongNames.durationMs).toBe(plainShortNames.durationMs);
    }
  });
});
