import { expect, test } from "bun:test";
import { renderToString } from "react-dom/server";
import { EpisodeCard, castSlideshowFrames, episodeFallbackFrames } from "../app/games/episode-preview";
import type { GameSummary } from "../lib/api";
import type { WerewolfGameSummary } from "../lib/werewolf-api";

const game: WerewolfGameSummary = {id:"game-id",slug:"original-slug",gameKind:"werewolf",status:"completed",playerCount:6,joinedPlayers:6,modelLabel:"OpenAI gpt-6-luna",createdAt:"2026-10-05"};
test("Werewolf cards provide direct watch links for both audiences", () => {
  const html = renderToString(<EpisodeCard game={game} />);
  expect(html).toContain('href="/games/original-slug/replay?audience=mystery"');
  expect(html).toContain('href="/games/original-slug/replay?audience=omniscient"');
  expect(html).toContain('aria-label="Watch Mystery"');
  expect(html).toContain('aria-label="Watch Omniscient"');
});
test("old and waiting games use the same spoiler-safe village artwork", () => {
  for (const status of ["waiting","in_progress","completed"] as const) {
    const html=renderToString(<EpisodeCard game={{...game,status}} />);
    expect(html).toContain('/visual/werewolf/lantern-village.webp');
    expect(html).toContain('href="/games/original-slug"');
    expect(html).toContain('alt="Werewolf"');
    expect(html).not.toContain('The House / Werewolf');
    expect(html).not.toContain(game.modelLabel);
    expect(html).toContain(status === "waiting" ? "Cast complete" : status === "in_progress" ? "Live" : "Completed");
  }
});

test("full waiting games show Cast complete without a Join game button", () => {
  const fullWolf = renderToString(<EpisodeCard game={{ ...game, status: "waiting", playerCount: 6, joinedPlayers: 6 }} />);
  expect(fullWolf).toContain("Cast complete");
  expect(fullWolf).toContain("6/6 joined");
  expect(fullWolf).not.toContain("Casting open");
  expect(fullWolf).not.toContain("Join game");
  expect(fullWolf).not.toContain("episode-desktop-actions");

  const influence: GameSummary = {
    id: "influence-id", slug: "used-brown-nest", status: "waiting", playerCount: 12,
    currentRound: 0, maxRounds: 12, currentPhase: "lobby", phaseTimeRemaining: null,
    alivePlayers: 12, eliminatedPlayers: 0, modelLabel: "OpenAI gpt-6-luna",
    visibility: "public", createdAt: "2026-10-05",
  };
  for (const onJoin of [undefined, () => {}]) {
    const fullInfluence = renderToString(<EpisodeCard game={influence} onJoin={onJoin} />);
    expect(fullInfluence).toContain("Cast complete");
    expect(fullInfluence).toContain("12/12 joined");
    expect(fullInfluence).not.toContain("Casting open");
    expect(fullInfluence).not.toContain("Join game");
    expect(fullInfluence).not.toContain("episode-desktop-actions");
  }

  for (const onJoin of [undefined, () => {}]) {
    const openInfluence = renderToString(<EpisodeCard game={{ ...influence, alivePlayers: 2 }} onJoin={onJoin} />);
    expect(openInfluence).toContain("Casting open");
    expect(openInfluence).toContain("2/12 joined");
    expect(openInfluence).toContain("Join game");
    expect(openInfluence).not.toContain("Cast complete");
  }
});
test("operator episode copy and cover never change the route slug", () => {
  const html=renderToString(<EpisodeCard game={{...game,episode:{title:"Lanterns and Lies",description:"Six voices gather.",coverUrl:"https://example.test/approved-cover.png",cast:[],episodeNumber:null,status:"ready",locked:true,revision:2,frameOrder:[]}}} />);
  expect(html).toContain('Lanterns and Lies');expect(html).toContain('Six voices gather.');expect(html).toContain('https://example.test/approved-cover.png');
  expect(html).toContain('href="/games/original-slug"');expect(html).not.toContain('href="/games/Lanterns');
});

test("cast groups remain separate ordinary frames with no pagination controls or House badge", () => {
  const cast = Array.from({ length: 9 }, (_, i) => ({ id: `p${i}`, name: `Agent ${i}`, avatarUrl: null, personaKey: null }));
  const frames = episodeFallbackFrames({ episode: { cast, coverUrl: null } });
  expect(frames.map(frame => frame.players?.length)).toEqual([4, 4, 1]);
  expect(frames.map(frame => frame.label)).toEqual(["Meet the cast", "Meet the cast", "Meet the cast"]);
  expect(castSlideshowFrames([{ id: "alliance", kind: "cast", label: "Garden Map Pair", players: cast }]).map(frame => ({ label: frame.label, players: frame.players?.map(player => player.id) }))).toEqual([
    { label: "Garden Map Pair", players: ["p0", "p1", "p2", "p3"] },
    { label: "Garden Map Pair", players: ["p4", "p5", "p6", "p7"] },
    { label: "Garden Map Pair", players: ["p8"] },
  ]);
  const html = renderToString(<EpisodeCard game={{ ...game, status: "waiting", joinedPlayers: 1, episode: { title: "A village", description: "Casting", cast: cast.slice(0, 1), coverUrl: null, episodeNumber: null, status: "unrequested", locked: false, revision: 0, frameOrder: [] } }} />);
  expect(html).toContain("Agent 0");
  expect(html).toContain("1/6 joined");
  expect(html).toContain("Join game");
  expect(html).not.toContain("pagination");
  expect(html).not.toContain("/logo.png");
});
