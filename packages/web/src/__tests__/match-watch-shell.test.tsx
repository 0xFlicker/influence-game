import { afterEach, describe, expect, it } from "bun:test";
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { Window } from "happy-dom";
import type { ReactElement } from "react";
import { Phase } from "@influence/engine";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { renderToString } from "react-dom/server";
import type {
  GameDetail,
  GameWatchReplayFrame,
  GameWatchState,
  TranscriptEntry,
} from "../lib/api";
import {
  AgentOwnerLink,
  buildDiaryArchiveEntries,
  buildReplayTranscriptSlice,
  isReplayAtFinalResults,
  MatchWatchShell,
} from "../app/games/[slug]/components/match-watch-shell";
import type { MatchWatchPlayerCard } from "../app/games/[slug]/components/match-watch-model";
import type { ClassicPresentationCue } from "../app/games/[slug]/components/types";
import {
  buildReplayPlayersForCue,
  comparePresentationCues,
  isFormatSocialTranscriptMessage,
} from "../app/games/[slug]/components/dramatic-replay-viewer";
import { buildStoryScenes } from "../app/games/[slug]/components/house-story";


// These checks need the mounted theater: it waits for device preferences before
// starting its director. Keep the server-shell assertions below separate.
let restoreDOM: (() => Promise<void>) | undefined;
async function renderPlayer(element: ReactElement, skipOpening = false) {
  await restoreDOM?.();
  restoreDOM = undefined;
  const dom = new Window({url: "http://localhost"});
  // The mounted speech bubbles wait for fonts; each isolated document owns readiness.
  Object.defineProperty(dom.document, "fonts", {value: {ready: Promise.resolve()}});
  const keys = ["window", "document", "navigator", "localStorage", "HTMLElement", "Element", "Node", "Event", "ResizeObserver", "requestAnimationFrame", "cancelAnimationFrame", "getComputedStyle"] as const;
  const descriptors = new Map(keys.map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  for (const key of keys) Object.defineProperty(globalThis, key, {configurable:true, value:key === "window" ? dom : key === "getComputedStyle" ? dom.getComputedStyle.bind(dom) : key === "requestAnimationFrame" ? dom.requestAnimationFrame.bind(dom) : key === "cancelAnimationFrame" ? dom.cancelAnimationFrame.bind(dom) : dom[key]});
  restoreDOM = async () => {await act(async () => {cleanup();});await dom.close();for(const key of keys){const descriptor=descriptors.get(key);if(descriptor)Object.defineProperty(globalThis,key,descriptor);else Reflect.deleteProperty(globalThis,key);}};
  const view = render(element);
  if (skipOpening) {
    const skip = view.queryByRole("button", {name: "Skip intro"});
    if (skip) fireEvent.click(skip);
  }
  return view.container.innerHTML;
}
afterEach(async () => {await restoreDOM?.();restoreDOM=undefined;});

const sharedShellSource = readFileSync(join(import.meta.dir, "../components/watch/watch-shell.tsx"), "utf8");
const inspectorSource = readFileSync(join(import.meta.dir, "../components/watch/watch-inspector.tsx"), "utf8");


function game(): GameDetail {
  return {
    playerCount: 2,
    id: "game-1",
    slug: "vast-violet-code",
    status: "completed",
    currentRound: 1,
    maxRounds: 8,
    currentPhase: "MINGLE",
    players: [
      {
        id: "p1",
        name: "Atlas",
        persona: "observer",
        status: "alive",
        shielded: false,
      },
      {
        id: "p2",
        name: "Lyra",
        persona: "strategic",
        status: "eliminated",
        shielded: false,
      },
    ],
    modelLabel: "OpenAI gpt-5-mini · Adaptive",
    visibility: "public",
    createdAt: "2026-06-20T00:00:00.000Z",
  };
}

function entry(overrides: Partial<TranscriptEntry> = {}): TranscriptEntry {
  return {
    id: 1,
    gameId: "game-1",
    round: 1,
    phase: "MINGLE",
    fromPlayerId: "p1",
    fromPlayerName: "Atlas",
    scope: "mingle",
    toPlayerIds: ["p2"],
    roomId: 1,
    text: "Lyra, can I count on you before votes?",
    timestamp: 1,
    ...overrides,
  };
}

describe("MatchWatchShell", () => {
  it("links a replay agent to the safe public profile of its owner", () => {
    const card: MatchWatchPlayerCard = {
      player: {
        id: "p1",
        name: "Atlas",
        persona: "observer",
        status: "alive",
        shielded: false,
        currentAgent: {
          name: "Atlas",
          avatarUrl: null,
          role: null,
          competition: { gamesPlayed: 0, wins: 0, winRate: 0 },
          owner: {
            publicId: "b0c9262b-ef9a-4556-a4f3-6e8320385532",
            handle: "arden-voss",
            displayName: "Arden Voss",
          },
        },
      },
      statusLabel: "In",
      statusTags: [],
      isSelected: false,
      isAlive: true,
      detail: "Atlas is alive.",
    };

    const html = renderToString(<AgentOwnerLink card={card} />);

    expect(html).toContain('href="/profile/arden-voss"');
    expect(html).toContain("Owner: <!-- -->Arden Voss");
    expect(html).toContain('aria-label="View Arden Voss&#x27;s public profile"');
    expect(sharedShellSource).toContain('href="/get-mcp"');
    expect(sharedShellSource).toContain("Cross-examine this game with your AI.");
    expect(sharedShellSource).toContain("Analyze this game");
    expect(sharedShellSource.indexOf("<McpBanner />")).toBeLessThan(
      sharedShellSource.indexOf("{cast}"),
    );
  });

  it("keeps portrait previews separate from cast inspection and historical identity", () => {
    const currentGame = game();
    currentGame.players[0] = {
      ...currentGame.players[0]!,
      personaKey: "observer",
      currentAgent: {
        name: "Atlas After Rename",
        avatarUrl: "/avatars/atlas-current.png",
        role: { key: "aggressive", label: "Aggressor" },
        competition: {
          gamesPlayed: 9,
          wins: 3,
          winRate: 1 / 3,
        },
      },
    };
    const html = renderToString(
      <MatchWatchShell
        game={currentGame}
        messages={[entry()]}
        live={false}
        connStatus="replay"
      />,
    );

    expect(html).toContain('aria-label="View Atlas portrait and stats"');
    expect(html).toContain('aria-label="Inspect Atlas"');
    expect(html).toContain("/avatars/atlas-current.png");
    expect(html).not.toContain("Atlas After Rename");
    expect(html).not.toMatch(/<button(?:(?!<\/button>)[\s\S])*<button/);
  });

  it("renders persistent replay watch chrome around the embedded theater", async () => {
    const currentGame = game();
    const html = await renderPlayer(
      <MatchWatchShell
        game={currentGame}
        messages={[entry()]}
        live={false}
        connStatus="replay"
      />,
    );
    const textHtml = withoutReactTextMarkers(html);

    expect(html).toContain('data-testid="match-watch-shell"');
    expect(html).toContain('alt="Influence"');
    expect(html).toContain('src="/home/influence-logo.png"');
    expect(html).toContain("Watch Room");
    expect(html).toContain("vast-violet-code");
    expect(textHtml).toContain("Round 0 Replay");
    expect(html).toContain('data-influence-opening="house"');
    expect(html).toContain("Skip intro");
    expect(html).toContain("Cast &amp; Status");
    expect(html).toContain('aria-label="Cast selection"');
    expect(html).toContain('data-testid="match-watch-count-alive"');
    expect(html).toContain('data-testid="match-watch-count-out"');
    expect(html).not.toContain("Strategy Lens");
    expect(html).toContain("Audience Lens");
    expect(html).toContain("Thinking");
    expect(html).toContain("Strategy");
    expect(html).toContain("Alliance");
    expect(html).toContain("Diary");
    expect(html).not.toContain("Receipts");
    expect(textHtml).toContain("Atlas is still competing in round 0.");
    expect(html).toContain("data-replay-controls");
    expect(html).toContain('aria-label="Player settings"');
    expect(html).toContain('aria-label="Replay position"');
    expect(html).toContain("Atlas");
    expect(html).toContain("Lyra");
    expect(html).toContain("relative h-full min-h-0 overflow-hidden");
    // Mobile app-shell: column flex with bounded theater so content can scroll under sticky chrome.
    expect(html).toContain("relative flex min-h-0 flex-1 flex-col gap-1.5 overflow-hidden");
    expect(html).toContain("flex min-h-0 flex-1 flex-col overflow-hidden");
    expect(html).not.toContain("Relationship Field");
    expect(html).not.toContain("Public Thinking");
    expect(html).not.toContain("Public Strategy");
    expect(html).not.toContain("Public Receipts");
    expect(html).toContain('href="/games"');
    expect(html).toContain('aria-label="Exit watch room"');
    expect(html).toContain('title="Exit"');
  });

  it("uses the Mingle portrait circle for nonvisual lobbies in live games and replays", async () => {
    for (const live of [false, true]) {
      const html = await renderPlayer(<MatchWatchShell
        game={{ ...game(), visualMode: false, status: live ? "in_progress" : "completed" }}
        messages={[entry({ text: "Can I count on you?", phase: "LOBBY", scope: "public" })]}
        live={live} connStatus={live ? "live" : "replay"}
      />, true);
      expect(html).toContain('aria-label="Lobby"');
      expect(html).toContain("data-portrait-room");
      expect(html).not.toContain('aria-label="Conversation: Atlas"');
      expect(html).not.toContain("MINGLE MAP");
      expect(html).toContain("data-replay-controls");
    }
  });

  it("excludes historical exits from a later lobby without using final roster status for earlier lobbies", async () => {
    const elimination = entry({id: 2, phase: "REVEAL", scope: "system", fromPlayerId: null, text: "ELIMINATED: Lyra", timestamp: 2});
    const lobby = entry({id: 3, round: 2, phase: "LOBBY", scope: "public", timestamp: 3});
    const later = await renderPlayer(<MatchWatchShell game={game()} messages={[elimination, lobby]} live={false} connStatus="replay" />, true);
    expect(later).toContain('data-room-player="p1"');
    expect(later).not.toContain('data-room-player="p2"');
    const earlier = await renderPlayer(<MatchWatchShell game={game()} messages={[
      entry({phase: "LOBBY", scope: "public"}), elimination, lobby,
    ]} live={false} connStatus="replay" />, true);
    expect(earlier).toContain('data-room-player="p1"');
    expect(earlier).toContain('data-room-player="p2"');
  });

  it("does not parse Format Mingle transcript prose into authoritative rooms", () => {
    const messages = [
      entry({
        id: 1,
        phase: "FORMAT_MINGLE",
        fromPlayerId: null,
        fromPlayerName: null,
        scope: "system",
        toPlayerIds: null,
        roomId: undefined,
        text: "Turn 1: Room 1: Atlas, Lyra",
      }),
      entry({
        id: 2,
        phase: "FORMAT_MINGLE",
        roomId: 1,
        text: "Lyra, can I count on you once Vote Bomb ballots matter?",
      }),
    ];
    const scenes = buildStoryScenes(messages);

    expect(scenes).toHaveLength(1);
    expect(scenes[0]).toMatchObject({
      phase: "FORMAT_MINGLE",
      roomType: "private_rooms",
      messages: [
        { text: "Lyra, can I count on you once Vote Bomb ballots matter?" },
      ],
    });

    const html = renderToString(
      <MatchWatchShell
        game={{
          ...game(),
          gameKernel: "format",
          gameKernelSource: "stored",
          currentPhase: "FORMAT_MINGLE",
        }}
        messages={messages}
        live={false}
        connStatus="replay"
      />,
    );
    expect(html).not.toContain("Turn 1: Room 1: Atlas, Lyra");
    expect(html).not.toContain("MINGLE MAP");
  });

  it("renders live shell state from durable watch state without replay copy", () => {
    const durableWatchState: GameWatchState = {
      ...watchState(),
      currentPhase: "MINGLE",
    };
    const currentGame = {
      ...game(),
      status: "in_progress" as const,
      currentRound: 2,
      currentPhase: "MINGLE" as const,
      players: durableWatchState.players,
      watchState: durableWatchState,
    };
    const html = renderToString(
      <MatchWatchShell
        game={currentGame}
        messages={[entry({ round: 2, phase: "MINGLE", text: "Mingle is live." })]}
        live
        connStatus="live"
      />,
    );
    const textHtml = withoutReactTextMarkers(html);

    expect(html).toContain('data-watch-mode="live"');
    expect(textHtml).toContain("Round 2 Live");
    expect(html).toContain("Mingle");
    expect(html).toContain("<strong class=\"text-xs text-white/95\">3</strong>In");
    expect(html).toContain("<strong class=\"text-xs text-white/95\">1</strong>Out");
    expect(textHtml).toContain("Empowered");
    expect(textHtml).toContain("Selected");
    expect(textHtml).toContain("Exposed x2");
    expect(html).not.toContain('title="Alive"');
    expect(textHtml).not.toContain("Atlas carries a quiet, gravitational strategy.");
    expect(textHtml).not.toContain("Lyra gathers pressure with social warmth.");
    expect(html).not.toContain("Durable Projection");
    expect(html).toContain("Mingle is live.");
    expect(textHtml).toContain("Cross-examine this game with your AI.");
    expect(html).toContain('href="/get-mcp"');
    expect(html).toContain("Thinking");
    expect(html).toContain("Strategy");
    expect(html).toContain("Alliance");
    expect(html).toContain("Diary");
    expect(html).not.toContain("Receipts");
    expect(html).not.toContain("Relationship Field");
    expect(html).not.toContain("Public Thinking");
    expect(html).not.toContain("Public Strategy");
    expect(html).not.toContain("Public Receipts");
  });

  it("keeps only the current phase label and progress dock", () => {
    const html = renderToString(
      <MatchWatchShell
        game={{
          ...game(),
          gameKernel: "format",
          gameKernelSource: "stored",
          currentPhase: "FORMAT_MINGLE",
        }}
        messages={[]}
        live={false}
        connStatus="replay"
      />,
    );
    const textHtml = withoutReactTextMarkers(html);

    expect(textHtml).toContain("Mingle");
    expect(textHtml).not.toContain("Format Mingle");
    expect(textHtml).not.toContain("Mingle Feed");
    expect(textHtml).not.toContain("Format Menu");
    expect(textHtml).not.toContain("Format Selection");
    expect(textHtml).not.toContain("Strategy Lens");
    expect(textHtml).not.toContain("Power Play");
    expect(textHtml).not.toContain("Council");
  });

  it("renders typed format cues inside the deep animation boundary", async () => {
    const currentGame = {
      ...game(),
      gameKernel: "format" as const,
      gameKernelSource: "stored" as const,
      currentPhase: "FORMAT_MENU" as const,
      players: game().players.map((player, index) => ({
        ...player,
        shielded: true,
        pressureStatus: index === 0
          ? "empowered" as const
          : "locked_at_risk" as const,
        exposeScore: index === 0 ? 0 : 2,
      })),
    };
    const menuFrame: GameWatchReplayFrame = {
      schemaVersion: 3,
      gameId: currentGame.id,
      slug: currentGame.slug,
      sequence: 12,
      eventType: "format.menu_offered",
      timestamp: 12,
      round: 1,
      phase: "FORMAT_MENU",
      players: currentGame.players,
      counts: {
        totalPlayers: 2,
        alivePlayers: 1,
        eliminatedPlayers: 1,
        unknownPlayers: 0,
      },
      viewerDecisionEvent: {
        sequence: 12,
        timestamp: "2026-07-26T00:00:00.000Z",
        round: 1,
        phase: Phase.FORMAT_MENU,
        type: "format.menu_offered",
        payload: {
          empoweredId: "p1",
          offeredFormatIds: ["save_or_eliminate", "vote_bomb"],
        },
      },
    };
    const html = await renderPlayer(
      <MatchWatchShell
        game={currentGame}
        messages={[]}
        replayFrames={[menuFrame]}
        live={false}
        connStatus="replay"
      />,
      true,
    );

    expect(html).toContain('data-presentation-animation-boundary="true"');
    expect(html).toContain('data-format-cue="format_menu"');
    expect(html).toContain("The House offers two formats");
    const serverHtml = renderToString(<MatchWatchShell game={currentGame} messages={[]} replayFrames={[menuFrame]} live={false} connStatus="replay" />);
    expect(serverHtml).toContain("Preparing the player");
    // Server rendering has no director cursor yet; transport pressure must not
    // disclose cast roles before the client reports its staged snapshot.
    expect(serverHtml).not.toContain("Empowered");
    expect(serverHtml).not.toContain("Exposed");
    expect(serverHtml).not.toContain("Shielded");
    expect(serverHtml).not.toContain("Power Play");
    expect(serverHtml).not.toContain("Council");
  });

  it("surfaces a live compiler diagnostic without inventing a replacement state", async () => {
    const currentGame = {
      ...game(),
      status: "in_progress" as const,
      gameKernel: "format" as const,
      gameKernelSource: "stored" as const,
      currentPhase: "FORMAT_PICK" as const,
    };
    const invalidSelection: GameWatchReplayFrame = {
      schemaVersion: 3,
      gameId: currentGame.id,
      slug: currentGame.slug,
      sequence: 12,
      eventType: "format.selected",
      timestamp: 12,
      round: 1,
      phase: "FORMAT_PICK",
      players: currentGame.players,
      counts: {
        totalPlayers: 2,
        alivePlayers: 1,
        eliminatedPlayers: 1,
        unknownPlayers: 0,
      },
      viewerDecisionEvent: {
        sequence: 12,
        timestamp: "2026-07-26T00:00:00.000Z",
        round: 1,
        phase: Phase.FORMAT_PICK,
        type: "format.selected",
        payload: {
          empoweredId: "p1",
          formatId: "vote_bomb",
        },
      },
    };

    const html = await renderPlayer(
      <MatchWatchShell
        game={currentGame}
        messages={[]}
        replayFrames={[invalidSelection]}
        live
        connStatus="live"
      />,
    );

    expect(html).toContain('data-format-presentation="incomplete"');
    expect(html).toContain("Presentation incomplete");
    expect(html).toContain("trusted offered pair");
  });

  it("keeps social dialogue while quarantining format authority transcript phases", () => {
    expect(isFormatSocialTranscriptMessage(entry({ phase: "FORMAT_MINGLE" }))).toBe(true);
    expect(isFormatSocialTranscriptMessage(entry({ phase: "LOBBY" }))).toBe(true);
    expect(isFormatSocialTranscriptMessage(entry({ phase: "VOTE" }))).toBe(false);
    expect(isFormatSocialTranscriptMessage(entry({ phase: "FORMAT_MENU" }))).toBe(false);
    expect(isFormatSocialTranscriptMessage(entry({ phase: "FORMAT_PICK" }))).toBe(false);
    expect(isFormatSocialTranscriptMessage(entry({ phase: "FORMAT_RESOLVE" }))).toBe(false);
  });

  it("retains explicitly marked farewells during resolution without treating result prose as dialogue", () => {
    const farewell = entry({ phase: "FORMAT_RESOLVE", scope: "public", presentationPurpose: "farewell", text: "37" });
    expect(isFormatSocialTranscriptMessage(farewell)).toBe(true);
    expect(isFormatSocialTranscriptMessage(entry({ phase: "FORMAT_RESOLVE", text: "Goodbye, everyone." }))).toBe(false);
  });

  it("orders same-round diary scenes by canonical chronology after format beats", () => {
    const formatBeat: ClassicPresentationCue = {
      source: "classic",
      key: "format:10",
      canonicalSequence: 10,
      round: 1,
      phase: "FORMAT_MENU",
      kind: "classic_transcript",
      stage: "done",
      baseDurationMs: 1,
      sceneIndex: 0,
      messageIndex: 0,
    };
    const diaryBeat: ClassicPresentationCue = {
      ...formatBeat,
      key: "diary:20",
      canonicalSequence: 20,
      phase: "DIARY_ROOM",
      sceneIndex: 1,
    };

    expect([diaryBeat, formatBeat].sort(comparePresentationCues)).toEqual([
      formatBeat,
      diaryBeat,
    ]);
  });

  it("derives format replay life state from the canonical frame, never transcript prose", () => {
    const currentGame = game();
    const canonicalPlayers = currentGame.players.map((player) => ({
      ...player,
      status: player.id === "p1" ? "eliminated" as const : "alive" as const,
    }));
    const frame: GameWatchReplayFrame = {
      schemaVersion: 3,
      gameId: currentGame.id,
      slug: currentGame.slug,
      sequence: 20,
      eventType: "format.resolved",
      timestamp: 20,
      round: 1,
      phase: "FORMAT_RESOLVE",
      players: canonicalPlayers,
      counts: {
        totalPlayers: 2,
        alivePlayers: 1,
        eliminatedPlayers: 1,
        unknownPlayers: 0,
      },
    };

    const replayPlayers = buildReplayPlayersForCue({
      players: currentGame.players,
      isFormatGame: true,
      canonicalFrame: frame,
      classicEliminatedIds: new Set(),
      live: false,
    });

    expect(replayPlayers.find((player) => player.id === "p1")?.status).toBe(
      "eliminated",
    );
  });

  it("keeps playback timing in the director and adds no audio behavior", () => {
    const dramaticReplaySource = readFileSync(
      join(import.meta.dir, "../app/games/[slug]/components/dramatic-replay-viewer.tsx"),
      "utf8",
    );
    const presentationDirectorSource = readFileSync(
      join(import.meta.dir, "../app/games/[slug]/components/influence-presentation-director.ts"),
      "utf8",
    );

    expect(dramaticReplaySource).not.toContain("setInterval(");
    expect(dramaticReplaySource).not.toContain("setSceneIndex");
    expect(dramaticReplaySource).not.toContain("setMessageIndex");
    expect(dramaticReplaySource).not.toContain("new Audio(");
    expect(dramaticReplaySource).not.toContain("<audio");
    expect(presentationDirectorSource).not.toContain("new Audio(");
  });

  it("makes long thinking cards expandable from the inspector", () => {
    expect(inspectorSource).toContain("COMPACT_THINKING_TEXT_LIMIT");
    expect(inspectorSource).toContain("expandableCards");
    expect(inspectorSource).toContain("shouldClamp = expandable");
    expect(inspectorSource).toContain("aria-expanded={expanded}");
    expect(inspectorSource).toContain("Show full");
    expect(inspectorSource).toContain("Show less");
  });

  it("builds newest-first diary archive entries with paired House questions", () => {
    const entries = buildDiaryArchiveEntries([
      entry({ id: 10, phase: "LOBBY", scope: "public", text: "Lobby opens.", timestamp: 100 }),
      entry({
        id: 11,
        phase: "DIARY_ROOM",
        fromPlayerId: "House -> Atlas",
        fromPlayerName: null,
        scope: "diary",
        text: "Atlas, who do you trust?",
        timestamp: 200,
      }),
      entry({
        id: 12,
        phase: "DIARY_ROOM",
        fromPlayerId: "Atlas",
        fromPlayerName: "Atlas",
        scope: "diary",
        text: "I trust Lyra for now.",
        timestamp: 210,
      }),
      entry({ id: 13, phase: "VOTE", scope: "public", text: "Votes open.", timestamp: 300 }),
      entry({
        id: 14,
        phase: "DIARY_ROOM",
        round: 2,
        fromPlayerId: "House -> Lyra",
        fromPlayerName: null,
        scope: "diary",
        text: "Lyra, what changed?",
        timestamp: 400,
      }),
      entry({
        id: 15,
        phase: "DIARY_ROOM",
        round: 2,
        fromPlayerId: "Lyra",
        fromPlayerName: "Lyra",
        scope: "diary",
        text: "Atlas gave me a real receipt.",
        timestamp: 410,
      }),
    ]);

    expect(entries.map((diary) => diary.playerName)).toEqual(["Lyra", "Atlas"]);
    expect(entries.map((diary) => diary.round)).toEqual([2, 1]);
    expect(entries[0]?.questionText).toBe("Lyra, what changed?");
    expect(entries[0]?.answerText).toBe("Atlas gave me a real receipt.");
    expect(entries[1]?.questionText).toBe("Atlas, who do you trust?");
    expect(entries[1]?.answerText).toBe("I trust Lyra for now.");
  });

  it("filters inspector diary entries to the selected player and threads UUID-backed Q&A exchanges cleanly", () => {
    const players = game().players;
    const messages: TranscriptEntry[] = [
      entry({
        id: 100,
        round: 1,
        phase: "DIARY_ROOM",
        scope: "system",
        fromPlayerId: null,
        fromPlayerName: null,
        toPlayerIds: null,
        text: "--- Diary Room (after FORMAT_RESOLVE) ---",
        timestamp: 100,
      }),
      entry({
        id: 101,
        round: 1,
        phase: "DIARY_ROOM",
        scope: "diary",
        fromPlayerId: "House -> Atlas",
        fromPlayerName: null,
        speakerPlayerId: null,
        toPlayerIds: ["p1"],
        text: "Atlas, who ran that vote?",
        timestamp: 110,
      }),
      entry({
        id: 102,
        round: 1,
        phase: "DIARY_ROOM",
        scope: "diary",
        fromPlayerId: "House -> Lyra",
        fromPlayerName: null,
        speakerPlayerId: null,
        toPlayerIds: ["p2"],
        text: "Lyra, did you see that coming?",
        timestamp: 115,
      }),
      // Presentation/WS shape: answer uses UUID as fromPlayerId and speakerPlayerId, null fromPlayerName
      entry({
        id: 103,
        round: 1,
        phase: "DIARY_ROOM",
        scope: "diary",
        fromPlayerId: "p1",
        fromPlayerName: null,
        speakerPlayerId: "p1",
        toPlayerIds: null,
        text: "I let Lyra think she did.",
        timestamp: 120,
      }),
      entry({
        id: 104,
        round: 1,
        phase: "DIARY_ROOM",
        scope: "diary",
        fromPlayerId: "House -> Atlas",
        fromPlayerName: null,
        speakerPlayerId: null,
        toPlayerIds: ["p1"],
        text: "Follow-up: what happens if she compares notes?",
        timestamp: 125,
      }),
      entry({
        id: 105,
        round: 1,
        phase: "DIARY_ROOM",
        scope: "diary",
        fromPlayerId: "p2",
        fromPlayerName: null,
        speakerPlayerId: "p2",
        toPlayerIds: null,
        text: "Not at all, Atlas blindsided me.",
        timestamp: 130,
      }),
      entry({
        id: 106,
        round: 1,
        phase: "DIARY_ROOM",
        scope: "diary",
        fromPlayerId: "p1",
        fromPlayerName: null,
        speakerPlayerId: "p1",
        toPlayerIds: null,
        text: "Then I cut her before council.",
        timestamp: 135,
      }),
      entry({
        id: 107,
        round: 2,
        phase: "DIARY_ROOM",
        scope: "diary",
        fromPlayerId: "House -> Atlas",
        fromPlayerName: null,
        speakerPlayerId: null,
        toPlayerIds: ["p1"],
        text: "Atlas, still confident in Round 2?",
        timestamp: 300,
      }),
      entry({
        id: 108,
        round: 2,
        phase: "DIARY_ROOM",
        scope: "diary",
        fromPlayerId: "p1",
        fromPlayerName: null,
        speakerPlayerId: "p1",
        toPlayerIds: null,
        text: "More than ever.",
        timestamp: 310,
      }),
    ];

    const atlasOnly = buildDiaryArchiveEntries(messages, {
      players,
      selectedPlayerId: "p1",
    });
    expect(atlasOnly).toHaveLength(2);
    expect(atlasOnly.every((session) => session.playerId === "p1" && session.playerName === "Atlas")).toBe(true);
    // Newest session first (Round 2 above Round 1)
    expect(atlasOnly.map((session) => session.round)).toEqual([2, 1]);
    expect(atlasOnly[0]?.exchanges).toEqual([
      {
        id: "diary-pair-107-108",
        questionText: "Atlas, still confident in Round 2?",
        answerText: "More than ever.",
        timestamp: 310,
      },
    ]);
    // Inside Round 1 session, Q1->A1 comes before follow-up Q2->A2
    expect(atlasOnly[1]?.exchanges).toEqual([
      {
        id: "diary-pair-101-103",
        questionText: "Atlas, who ran that vote?",
        answerText: "I let Lyra think she did.",
        timestamp: 120,
      },
      {
        id: "diary-pair-104-106",
        questionText: "Follow-up: what happens if she compares notes?",
        answerText: "Then I cut her before council.",
        timestamp: 135,
      },
    ]);

    const lyraOnly = buildDiaryArchiveEntries(messages, {
      players,
      selectedPlayerId: "p2",
    });
    expect(lyraOnly).toHaveLength(1);
    expect(lyraOnly[0]?.playerName).toBe("Lyra");
    expect(lyraOnly[0]?.exchanges).toEqual([
      {
        id: "diary-pair-102-105",
        questionText: "Lyra, did you see that coming?",
        answerText: "Not at all, Atlas blindsided me.",
        timestamp: 130,
      },
    ]);
  });

  it("keeps diary-room transcript entries out of replay theater scenes", () => {
    const scenes = buildStoryScenes([
      entry({ id: 1, phase: "LOBBY", scope: "public", text: "Lobby opens.", timestamp: 100 }),
      entry({
        id: 2,
        phase: "DIARY_ROOM",
        fromPlayerId: "House -> Atlas",
        fromPlayerName: null,
        scope: "diary",
        text: "Atlas, what are you hiding?",
        timestamp: 200,
      }),
      entry({
        id: 3,
        phase: "DIARY_ROOM",
        fromPlayerId: "Atlas",
        fromPlayerName: "Atlas",
        scope: "diary",
        text: "A lot.",
        timestamp: 210,
      }),
      entry({ id: 4, phase: "VOTE", scope: "public", text: "Votes open.", timestamp: 300 }),
    ]);

    expect(scenes.map((scene) => scene.phase)).toEqual(["LOBBY", "VOTE"]);
    expect(scenes.flatMap((scene) => scene.messages).map((message) => message.scope)).not.toContain("diary");
  });

  it("limits diary archive source rows to the current replay cursor", () => {
    const transcript = [
      entry({ id: 1, phase: "LOBBY", scope: "public", text: "Lobby opens.", timestamp: 100 }),
      entry({
        id: 2,
        phase: "DIARY_ROOM",
        fromPlayerId: "House -> Atlas",
        fromPlayerName: null,
        scope: "diary",
        text: "Atlas, what did you notice?",
        timestamp: 200,
      }),
      entry({
        id: 3,
        phase: "DIARY_ROOM",
        fromPlayerId: "Atlas",
        fromPlayerName: "Atlas",
        scope: "diary",
        text: "Lyra is gathering votes.",
        timestamp: 210,
      }),
      entry({ id: 4, phase: "VOTE", scope: "public", text: "Votes open.", timestamp: 300 }),
      entry({
        id: 5,
        phase: "DIARY_ROOM",
        round: 2,
        fromPlayerId: "House -> Lyra",
        fromPlayerName: null,
        scope: "diary",
        text: "Lyra, what changed?",
        timestamp: 400,
      }),
      entry({
        id: 6,
        phase: "DIARY_ROOM",
        round: 2,
        fromPlayerId: "Lyra",
        fromPlayerName: "Lyra",
        scope: "diary",
        text: "Atlas lost the room.",
        timestamp: 410,
      }),
      entry({ id: 7, phase: "POWER", scope: "public", text: "Power opens.", timestamp: 500 }),
    ];

    const throughLobby = buildReplayTranscriptSlice(transcript, [transcript[0]!]);
    const throughVote = buildReplayTranscriptSlice(transcript, [transcript[0]!, transcript[3]!]);
    const throughPower = buildReplayTranscriptSlice(transcript, [transcript[0]!, transcript[3]!, transcript[6]!]);

    expect(buildDiaryArchiveEntries(throughLobby)).toEqual([]);
    expect(buildDiaryArchiveEntries(throughVote).map((diary) => diary.playerName)).toEqual(["Atlas"]);
    expect(buildDiaryArchiveEntries(throughPower).map((diary) => diary.playerName)).toEqual(["Lyra", "Atlas"]);
  });

  it("opens results only after the selected canonical outcome", () => {
    const frames = [{ sequence: 2, eventType: "vote.recorded" }, { sequence: 3, eventType: "jury.winner_determined" }];
    expect(isReplayAtFinalResults(frames, 2)).toBe(false);
    expect(isReplayAtFinalResults(frames, 3)).toBe(true);
    expect(isReplayAtFinalResults(frames, 4)).toBe(true);
    expect(isReplayAtFinalResults(frames, 0)).toBe(false);
    expect(isReplayAtFinalResults([], 10)).toBe(false);
  });
});

function watchState(): GameWatchState {
  return {
    schemaVersion: 6,
    retrospective: { outcome: null, status: "unavailable", statementCount: 0, requiredStatements: 2, nextActorId: null },
    gameId: "game-1",
    slug: "vast-violet-code",
    status: "in_progress",
    source: "durable_projection",
    currentRound: 2,
    currentPhase: "VOTE",
    maxRounds: 8,
    eventCursor: {
      sequence: 3,
      source: "trusted_prefix",
      eventType: "vote.opened",
      createdAt: "2026-06-20T00:01:00.000Z",
    },
    projection: {
      availability: "available",
      eventLogStatus: "complete",
      projectionStatus: "complete",
      eventCount: 3,
      trustedEventCount: 3,
      validPrefixLength: 3,
      lastTrustedSequence: 3,
      diagnostics: [],
    },
    players: [
      {
        id: "p1",
        name: "Atlas",
        persona: "Atlas carries a quiet, gravitational strategy.",
        personaKey: "observer",
        pressureStatus: "empowered",
        status: "alive",
        shielded: false,
      },
      {
        id: "p2",
        name: "Lyra",
        persona: "Lyra gathers pressure with social warmth.",
        personaKey: "strategic",
        pressureStatus: "empowered_selected",
        exposeScore: 2,
        status: "alive",
        shielded: false,
      },
      {
        id: "p3",
        name: "Echo",
        persona: "Echo keeps grudges indexed.",
        personaKey: "contrarian",
        pressureStatus: "locked_at_risk",
        exposeScore: 2,
        status: "alive",
        shielded: false,
      },
      {
        id: "p4",
        name: "Rex",
        persona: "Rex has already left the board.",
        personaKey: "aggressive",
        status: "eliminated",
        shielded: false,
      },
    ],
    counts: {
      totalPlayers: 4,
      alivePlayers: 3,
      eliminatedPlayers: 1,
      unknownPlayers: 0,
    },
    final: {
      status: "not_final",
    },
  };
}

function withoutReactTextMarkers(html: string): string {
  return html.replaceAll("<!-- -->", "");
}

it("does not infer a missing Diary cursor from equal timestamps", () => {
  const earlier = entry({id: 1, entrySequence: 1, timestamp: 100});
  const later = entry({id: 2, entrySequence: 3, timestamp: 100});
  expect(buildReplayTranscriptSlice([earlier, later], [entry({id: 99, entrySequence: 2, timestamp: 100})])).toEqual([earlier]);
  expect(buildReplayTranscriptSlice([earlier, later], [entry({id: 99, timestamp: 100})])).toEqual([]);
});
