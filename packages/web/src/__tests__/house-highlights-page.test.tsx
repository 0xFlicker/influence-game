import { afterEach, expect, test } from "bun:test";
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { Window } from "happy-dom";
import { renderToString } from "react-dom/server";
import { Phase } from "@influence/engine";
import { HouseCutsView } from "../app/games/[slug]/highlights/house-cuts-client";
import { generateMetadata } from "../app/(site)/games/[slug]/highlights/page";
import { DramaticReplayViewer } from "../app/games/[slug]/components/dramatic-replay-viewer";
import { watchPreferenceKey } from "../components/watch/use-watch-preferences";
import { gameReplayMomentHref, parseReplaySequenceParam } from "../lib/game-links";
import type { GameDetail, GameWatchReplayFrame, TranscriptEntry } from "../lib/api";
import { houseCutsFixture } from "./house-cuts-fixture";
const originalFetch = globalThis.fetch;
let restoreDOM: (() => Promise<void>) | undefined;
afterEach(async () => {
  globalThis.fetch = originalFetch;
  await restoreDOM?.();
  restoreDOM = undefined;
});
test("shared gallery renders selected cards and audience-specific links for both games", () => {
  for (const audience of ["public", "mystery", "omniscient"] as const) {
    const data = houseCutsFixture(audience);
    const html = renderToString(<HouseCutsView slug={data.game.slug} data={data} />);
    expect(html).toContain("A Seer claim changes the argument");
    expect(html).toContain("Watch this moment");
    expect(html).toContain(`scene=v1-1&amp;audience=${audience}`);
    expect(html).not.toContain("rationale");
    expect(html).toContain(audience === "public" ? "/house-highlights/generated/" : "/visual/werewolf/");
  }
});
test("empty, failed, unprepared and crossed-audience cards never invent content", () => {
  const data = houseCutsFixture("mystery");
  expect(renderToString(<HouseCutsView slug="x" data={data} selectedId="other-audience-1" />)).not.toContain("A Seer claim changes");
  for (const status of ["not_prepared", "pending", "failed", "ready"] as const) {
    const html = renderToString(<HouseCutsView slug="x" data={{ ...data, status, publication: null }} />);
    expect(html).not.toContain("A Seer claim changes");
    expect(html).toContain(status === "ready" ? "No House Cuts" : status === "failed" ? "couldn’t" : status === "pending" ? "aren’t ready" : "not been prepared");
  }
});
test("share metadata uses published text and preserves explicit spoiler audience", async () => {
  globalThis.fetch = (async () => Response.json(houseCutsFixture("omniscient"))) as unknown as typeof fetch;
  const metadata = await generateMetadata({ params: Promise.resolve({ slug: "edge-smoke-dusk" }), searchParams: Promise.resolve({ scene: "v1-1", audience: "omniscient" }) });
  expect(JSON.stringify(metadata.title)).toContain("A Seer claim changes the argument");
  expect(JSON.stringify(metadata.title)).toContain("Full spoilers");
  expect(JSON.stringify(metadata.openGraph?.images)).toContain("?audience=omniscient");
});

test("a stale restricted cut cannot supply a gallery or share card", async () => {
  const data = houseCutsFixture("public");
  Object.assign(data.game, { kind: "puzzler" });
  globalThis.fetch = Object.assign(async () => Response.json(data), { preconnect: originalFetch.preconnect }) as typeof fetch;
  const metadata = await generateMetadata({ params: Promise.resolve({ slug: data.game.slug }), searchParams: Promise.resolve({ scene: "v1-1" }) });
  expect(JSON.stringify(metadata)).not.toContain(data.publication!.cuts[0]!.title);
  const html = renderToString(<HouseCutsView slug={data.game.slug} data={data} />);
  expect(html).toContain("Game not found");
  expect(html).not.toContain("Influence");
});

test("shared Cut is a landing page with a single headline, background and working next steps", () => {
  const data = houseCutsFixture("mystery");
  const cut = data.publication!.cuts[0]!;
  cut.replayHref = null;
  const html = renderToString(<HouseCutsView slug={data.game.slug} data={data} selectedId={cut.id} />);
  expect(html.match(/<h1/g)).toHaveLength(1);
  expect(html).toContain("/visual/werewolf/");
  expect(html).not.toContain("/house-highlights/generated/");
  expect(html).toContain('href="/agents/create"');
  expect(html).toContain('href="/games/edge-smoke-dusk/replay?audience=mystery"');
  expect(html).toContain("Watch the replay");
  expect(html).toContain("Explore this game");
  expect(html).not.toContain("Open Cut");
  expect(html).not.toContain("audience=omniscient");
});

test("shared public Influence Cut opens directly at the quoted exchange in the replay player and preserves device preferences", async () => {
  const slug = "championship-rumor-game";
  const momentHref = gameReplayMomentHref(slug, 147, "classic:367:done");
  const data = houseCutsFixture("public");
  data.game.slug = slug;
  data.publication!.cuts[0]!.replayHref = momentHref;
  const cut = data.publication!.cuts[0]!;

  // 1. Verified moment link renders "Watch this moment" with exact cue href.
  const html = renderToString(<HouseCutsView slug={slug} data={data} selectedId={cut.id} />);
  expect(html).toContain("Watch this moment");
  expect(html).toContain(`href="${momentHref}"`);
  expect(html).toContain(`href="/games/${slug}/replay"`);

  // 2. Historical cut without a verified position cleanly falls back to "Watch the replay".
  const historical = houseCutsFixture("public");
  historical.game.slug = slug;
  historical.publication!.cuts[0]!.replayHref = null;
  const fallbackHtml = renderToString(<HouseCutsView slug={slug} data={historical} selectedId={historical.publication!.cuts[0]!.id} />);
  expect(fallbackHtml).toContain("Watch the replay");
  expect(fallbackHtml).not.toContain("Watch this moment");

  // 3. Opening the generated href as a signed-out viewer lands directly on entry 367 (not opening or entry 366).
  const url = new URL(momentHref, "http://localhost");
  const startSequence = parseReplaySequenceParam(url.pathname.split("/").at(-1));
  expect(startSequence).toBe(147);

  const dom = new Window({ url: url.href });
  dom.localStorage.setItem(watchPreferenceKey("viewer"), JSON.stringify({ thinking: false, musicMuted: true, musicVolume: 0.42 }));
  Object.defineProperty(dom.document, "fonts", { value: { ready: Promise.resolve() } });
  const keys = ["window", "document", "navigator", "localStorage", "HTMLElement", "Element", "Node", "Event", "ResizeObserver", "requestAnimationFrame", "cancelAnimationFrame", "getComputedStyle"] as const;
  const descriptors = new Map(keys.map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  for (const key of keys) {
    Object.defineProperty(globalThis, key, {
      configurable: true,
      value: key === "window" ? dom
        : key === "getComputedStyle" ? dom.getComputedStyle.bind(dom)
        : key === "requestAnimationFrame" ? dom.requestAnimationFrame.bind(dom)
        : key === "cancelAnimationFrame" ? dom.cancelAnimationFrame.bind(dom)
        : dom[key],
    });
  }
  restoreDOM = async () => {
    await act(async () => { cleanup(); });
    await dom.close();
    for (const key of keys) {
      const descriptor = descriptors.get(key);
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  };
  globalThis.fetch = (async (input: string | URL | Request) => {
    const reqUrl = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (reqUrl.includes("/audio?")) return Response.json(null);
    return Response.json({ enabled: false, status: null, portraits: {}, scenes: [] });
  }) as unknown as typeof fetch;

  const players: GameDetail["players"] = [
    { id: "p-colouring", name: "COLOURING", persona: "strategic", status: "alive", shielded: false },
    { id: "p-kestrel", name: "Kestrel Vale", persona: "strategic", status: "alive", shielded: false },
    { id: "p-maya", name: "Maya Colton", persona: "honest", status: "alive", shielded: false },
  ];
  const game: GameDetail = {
    id: "game-rumor",
    slug,
    status: "completed",
    gameKernel: "format",
    playerCount: 3,
    currentRound: 5,
    maxRounds: 8,
    currentPhase: "END",
    modelLabel: "test",
    visibility: "public",
    createdAt: "2026-11-21T00:00:00.000Z",
    players,
  };
  const replayFrames: GameWatchReplayFrame[] = [
    {
      schemaVersion: 3,
      gameId: game.id,
      slug,
      sequence: 147,
      timestamp: 1000,
      round: 5,
      phase: "LOBBY",
      eventType: "game.phase_entered",
      players: players.map(p => ({ id: p.id, name: p.name, persona: p.persona, status: "alive", shielded: false })),
      counts: { totalPlayers: 3, alivePlayers: 3, eliminatedPlayers: 0, unknownPlayers: 0 },
    },
  ];
  const messages: TranscriptEntry[] = [
    {
      id: 366, entrySequence: 366, firstDurableEventSequence: 147, gameId: game.id, round: 5, phase: "LOBBY",
      scope: "public", fromPlayerId: "p-kestrel", speakerPlayerId: "p-kestrel", fromPlayerName: "Kestrel Vale",
      toPlayerIds: null, text: "EARLIER_LOBBY_REMARK_BEFORE_CUT", timestamp: 1001, dialogueKind: "public_speech",
    },
    {
      id: 367, entrySequence: 367, firstDurableEventSequence: 147, gameId: game.id, round: 5, phase: "LOBBY",
      scope: "public", fromPlayerId: "p-colouring", speakerPlayerId: "p-colouring", fromPlayerName: "COLOURING",
      toPlayerIds: null, text: "I heard Maya planned to vote me; Kestrel, would you join me?", timestamp: 1002, dialogueKind: "public_speech",
    },
    {
      id: 368, entrySequence: 368, firstDurableEventSequence: 147, gameId: game.id, round: 5, phase: "LOBBY",
      scope: "public", fromPlayerId: "p-kestrel", speakerPlayerId: "p-kestrel", fromPlayerName: "Kestrel Vale",
      toPlayerIds: null, text: "Maya, did you tell COLOURING you planned to vote him?", timestamp: 1003, dialogueKind: "public_speech",
    },
  ];

  let latestState: import("../app/games/[slug]/components/match-watch-model").MatchWatchPlaybackState | null = null;
  const view = render(
    <DramaticReplayViewer
      game={game}
      messages={messages}
      players={players}
      replayFrames={replayFrames}
      startSequence={startSequence}
      onPlaybackStateChange={state => { latestState = state; }}
    />,
  );
  await act(async () => { await Promise.resolve(); });
  const activeImg = view.container.querySelector('[data-room-player="p-colouring"] img');
  if (activeImg) fireEvent.load(activeImg);
  // Advance past the 650ms room camera settle hold so the quoted speech bubble renders.
  await act(async () => { await Bun.sleep(800); });

  expect(latestState).not.toBeNull();
  expect(latestState!.round).toBe(5);
  expect(latestState!.phase).toBe("LOBBY");
  expect(latestState!.canonicalSequence).toBe(147);
  expect(latestState!.visibleMessages.at(-1)?.entrySequence).toBe(367);
  expect(view.container.querySelector('[data-room-player="p-colouring"]')?.getAttribute("data-active-speaker")).toBe("true");
  const rendered = view.container.textContent ?? "";
  expect(rendered).toContain("I heard Maya planned to vote me; Kestrel, would you join me?");
  expect(rendered).not.toContain("EARLIER_LOBBY_REMARK_BEFORE_CUT");
  expect(rendered).not.toContain("This replay moment is no longer available");
  // Cue-only House Cut links preserve saved device preferences rather than overwriting them.
  expect(dom.localStorage.getItem(watchPreferenceKey("viewer"))).toContain('"musicVolume":0.42');
});

test("format-tiebreak decisionSpeech House Cut opens directly at the tiebreaker speech rather than roll-call ballots", async () => {
  const slug = "neat-black-orb";
  const gameId = "game-tiebreak";
  const tiebreakHref = gameReplayMomentHref(slug, 288, `${gameId}:288:tiebreak`);
  const url = new URL(tiebreakHref, "http://localhost");
  const startSequence = parseReplaySequenceParam(url.pathname.split("/").at(-1));
  expect(startSequence).toBe(288);

  const dom = new Window({ url: url.href });
  Object.defineProperty(dom.document, "fonts", { value: { ready: Promise.resolve() } });
  const keys = ["window", "document", "navigator", "localStorage", "HTMLElement", "Element", "Node", "Event", "ResizeObserver", "requestAnimationFrame", "cancelAnimationFrame", "getComputedStyle"] as const;
  const descriptors = new Map(keys.map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  for (const key of keys) {
    Object.defineProperty(globalThis, key, {
      configurable: true,
      value: key === "window" ? dom
        : key === "getComputedStyle" ? dom.getComputedStyle.bind(dom)
        : key === "requestAnimationFrame" ? dom.requestAnimationFrame.bind(dom)
        : key === "cancelAnimationFrame" ? dom.cancelAnimationFrame.bind(dom)
        : dom[key],
    });
  }
  restoreDOM = async () => {
    await act(async () => { cleanup(); });
    await dom.close();
    for (const key of keys) {
      const descriptor = descriptors.get(key);
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  };
  globalThis.fetch = (async (input: string | URL | Request) => {
    const reqUrl = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (reqUrl.includes("/audio?")) return Response.json(null);
    return Response.json({ enabled: false, status: null, portraits: {}, scenes: [] });
  }) as unknown as typeof fetch;

  const players: GameDetail["players"] = [
    { id: "p-spark", name: "Meta Spark", persona: "strategic", status: "alive", shielded: false },
    { id: "p-kimi", name: "Kimi K3", persona: "honest", status: "alive", shielded: false },
    { id: "p-echo", name: "Echo", persona: "deceptive", status: "alive", shielded: false },
    { id: "p-sol", name: "GPT Sol", persona: "observer", status: "alive", shielded: false },
  ];
  const game: GameDetail = {
    id: gameId,
    slug,
    status: "completed",
    gameKernel: "format",
    playerCount: 4,
    currentRound: 1,
    maxRounds: 8,
    currentPhase: "END",
    modelLabel: "test",
    visibility: "public",
    createdAt: "2026-11-01T15:50:00.000Z",
    players,
  };
  const rosterFramePlayers = players.map(p => ({ id: p.id, name: p.name, persona: p.persona, status: "alive" as const, shielded: false }));
  const counts = { totalPlayers: 4, alivePlayers: 4, eliminatedPlayers: 0, unknownPlayers: 0 };
  const frameBase = { schemaVersion: 3 as const, gameId, slug, players: rosterFramePlayers, counts };
  const replayFrames: GameWatchReplayFrame[] = [
    {
      ...frameBase, sequence: 200, timestamp: 1000, round: 1, phase: "FORMAT_MENU", eventType: "format.menu_offered",
      viewerDecisionEvent: {
        sequence: 200, round: 1, phase: Phase.FORMAT_MENU, timestamp: "2026-11-01T15:50:00.000Z",
        type: "format.menu_offered", payload: { empoweredId: "p-spark", offeredFormatIds: ["save_or_eliminate", "vote_bomb"] },
      },
    },
    {
      ...frameBase, sequence: 201, timestamp: 1001, round: 1, phase: "FORMAT_PICK", eventType: "format.selected",
      viewerDecisionEvent: {
        sequence: 201, round: 1, phase: Phase.FORMAT_PICK, timestamp: "2026-11-01T15:50:01.000Z",
        type: "format.selected", payload: { empoweredId: "p-spark", formatId: "save_or_eliminate" },
      },
    },
    {
      ...frameBase, sequence: 280, timestamp: 1002, round: 1, phase: "FORMAT_RESOLVE", eventType: "format.ballot_cast",
      viewerDecisionEvent: {
        sequence: 280, round: 1, phase: Phase.FORMAT_RESOLVE, timestamp: "2026-11-01T15:51:00.000Z",
        type: "format.ballot_cast", payload: { formatId: "save_or_eliminate", voterId: "p-spark", targetId: "p-sol", polarity: "save" },
      },
    },
    {
      ...frameBase, sequence: 281, timestamp: 1003, round: 1, phase: "FORMAT_RESOLVE", eventType: "format.ballot_cast",
      viewerDecisionEvent: {
        sequence: 281, round: 1, phase: Phase.FORMAT_RESOLVE, timestamp: "2026-11-01T15:51:01.000Z",
        type: "format.ballot_cast", payload: { formatId: "save_or_eliminate", voterId: "p-kimi", targetId: "p-sol", polarity: "save" },
      },
    },
    {
      ...frameBase, sequence: 282, timestamp: 1004, round: 1, phase: "FORMAT_RESOLVE", eventType: "format.ballot_cast",
      viewerDecisionEvent: {
        sequence: 282, round: 1, phase: Phase.FORMAT_RESOLVE, timestamp: "2026-11-01T15:51:02.000Z",
        type: "format.ballot_cast", payload: { formatId: "save_or_eliminate", voterId: "p-echo", targetId: "p-spark", polarity: "save" },
      },
    },
    {
      ...frameBase, sequence: 283, timestamp: 1005, round: 1, phase: "FORMAT_RESOLVE", eventType: "format.ballot_cast",
      viewerDecisionEvent: {
        sequence: 283, round: 1, phase: Phase.FORMAT_RESOLVE, timestamp: "2026-11-01T15:51:03.000Z",
        type: "format.ballot_cast", payload: { formatId: "save_or_eliminate", voterId: "p-sol", targetId: "p-spark", polarity: "save" },
      },
    },
    {
      ...frameBase, sequence: 288, timestamp: 1006, round: 1, phase: "FORMAT_RESOLVE", eventType: "format.resolved",
      viewerDecisionEvent: {
        sequence: 288, round: 1, phase: Phase.FORMAT_RESOLVE, timestamp: "2026-11-01T15:51:10.000Z",
        type: "format.resolved", payload: {
          formatId: "save_or_eliminate", empoweredId: "p-spark", eliminatedId: "p-kimi",
          tiebreakerId: "p-spark", tiedPlayerIds: ["p-kimi", "p-echo"], resolutionKind: "clear",
          aggregate: {
            capability: "sealed_polarity",
            savesReceived: { "p-spark": 2, "p-kimi": 0, "p-echo": 0, "p-sol": 2 },
            eliminateReceived: { "p-spark": 0, "p-kimi": 0, "p-echo": 0, "p-sol": 0 },
            nets: { "p-spark": 2, "p-kimi": 0, "p-echo": 0, "p-sol": 2 },
          },
        },
      },
    },
  ];
  const messages: TranscriptEntry[] = [
    {
      id: 145, entrySequence: 145, firstDurableEventSequence: 288, gameId, round: 1, phase: "FORMAT_RESOLVE",
      scope: "public", fromPlayerId: "p-spark", speakerPlayerId: "p-spark", fromPlayerName: "Meta Spark",
      toPlayerIds: null, text: "This hurts, but to protect the people who trusted me first, I have to let Kimi go tonight.",
      timestamp: 1006, dialogueKind: "public_speech",
      decisionSpeech: { action: "format-tiebreak", actorId: "p-spark" },
    },
    {
      id: 150, entrySequence: 150, firstDurableEventSequence: 288, gameId, round: 1, phase: "FORMAT_RESOLVE",
      scope: "public", fromPlayerId: "p-kimi", speakerPlayerId: "p-kimi", fromPlayerName: "Kimi K3",
      toPlayerIds: null, text: "Zero votes and still the door.", timestamp: 1007, dialogueKind: "public_speech",
      presentationPurpose: "farewell",
    },
  ];

  const view = render(
    <DramaticReplayViewer
      game={game}
      messages={messages}
      players={players}
      replayFrames={replayFrames}
      startSequence={startSequence}
    />,
  );
  await act(async () => { await Promise.resolve(); });
  // Advance past the 1000ms solo entrance settle so the attached tiebreak speech renders.
  await act(async () => { await Bun.sleep(1200); });

  const rendered = view.container.textContent ?? "";
  expect(rendered).toContain("Meta Spark chooses who leaves");
  expect(rendered).toContain("This hurts, but to protect the people who trusted me first, I have to let Kimi go tonight.");
  expect(rendered).not.toContain("This replay moment is no longer available");
});
