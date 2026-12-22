import { afterEach, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { WerewolfWatchWindow } from "../../../engine/src/werewolf/watch-contract";
import { resolveApiUrl, setApiBase } from "../lib/api";
import { resolveWerewolfWatchWindowUrls } from "../lib/werewolf-api";
import { WerewolfNightOutcome } from "../components/games/werewolf/werewolf-night-outcome";
import { werewolfMomentCues } from "../components/games/werewolf/werewolf-watch-model";

const originalApiBase = resolveApiUrl("/").replace(/\/$/, "");

afterEach(() => {
  setApiBase(originalApiBase);
});

test("resolveWerewolfWatchWindowUrls resolves night.before players and wolfForms alongside snapshot players", () => {
  setApiBase("http://api.example:3000");

  const basePlayer = {
    id: "p1",
    name: "Lyra",
    alive: true,
    role: "werewolf" as const,
    personaKey: "paranoid",
    avatarUrl: "/api/werewolf/g1/characters/p1?audience=omniscient&cursor=1",
    fullBodyReferenceUrl: "/api/werewolf/g1/characters/p1?audience=omniscient&cursor=1&image=body",
    elimination: null,
  };
  const bundledPlayer = {
    id: "p2",
    name: "Echo",
    alive: false,
    role: "seer" as const,
    personaKey: "observer",
    avatarUrl: "/avatars/personas/observer.png",
    fullBodyReferenceUrl: "/avatars/personas/full-body-v1/observer.webp",
    elimination: { day: 1, kind: "night" as const },
  };
  const snapshot: WerewolfWatchWindow["moments"][number]["snapshot"] = {
    gameId: "g1",
    audience: "omniscient",
    preset: "two_wolves",
    rulesVersion: 14,
    maxDays: 10,
    cursor: 18,
    day: 1,
    phase: "night",
    discussion: null,
    players: [basePlayer, bundledPlayer],
    outcome: null,
  };

  const window: WerewolfWatchWindow = {
    gameId: "g1",
    slug: "young-white-crown",
    status: "completed",
    audience: "omniscient",
    rulesVersion: 14,
    publicationCutoff: "2026-12-22T17:45:00.000Z",
    latestCursor: 18,
    fromCursor: 1,
    throughCursor: 18,
    players: [
      { id: "p1", name: "Lyra", avatarUrl: basePlayer.avatarUrl, fullBodyReferenceUrl: basePlayer.fullBodyReferenceUrl, personaKey: "paranoid", personality: "", backstory: "" },
      { id: "p2", name: "Echo", avatarUrl: bundledPlayer.avatarUrl, fullBodyReferenceUrl: bundledPlayer.fullBodyReferenceUrl, personaKey: "observer", personality: "", backstory: "" },
    ],
    moments: [
      {
        cursor: 18,
        entry: { kind: "night", day: 1, killedId: "p2", attackTargetId: "p2", protectedId: "p1" },
        snapshot,
        chapterId: "night-1",
        sceneId: "night-1",
        mediaKey: "scene-1",
        wolfForms: { p1: "/api/werewolf/g1/media/wolf-form-1?audience=omniscient&cursor=18" },
        night: {
          before: {
            ...snapshot,
            players: [
              { ...basePlayer },
              { ...bundledPlayer, alive: true, elimination: null },
            ],
          },
          actions: [{ kind: "hunt", wolfIds: ["p1"], targetId: "p2" }],
        },
      },
    ],
    navigation: [],
    playback: [],
    media: {
      "scene-1": {
        id: "scene-1",
        roomId: "lobby",
        version: 1,
        imageUrl: "/api/werewolf/g1/media/scene-1",
        annotatedImageUrl: "",
        participantIds: ["p1", "p2"],
        anchors: [],
      },
    },
  };

  const resolved = resolveWerewolfWatchWindowUrls(window);
  const moment = resolved.moments[0]!;

  expect(resolved.players[0]!.avatarUrl).toBe("http://api.example:3000/api/werewolf/g1/characters/p1?audience=omniscient&cursor=1");
  expect(resolved.players[0]!.fullBodyReferenceUrl).toBe("http://api.example:3000/api/werewolf/g1/characters/p1?audience=omniscient&cursor=1&image=body");
  expect(moment.snapshot.players[0]!.fullBodyReferenceUrl).toBe("http://api.example:3000/api/werewolf/g1/characters/p1?audience=omniscient&cursor=1&image=body");
  expect(moment.night?.before.players[0]!.avatarUrl).toBe("http://api.example:3000/api/werewolf/g1/characters/p1?audience=omniscient&cursor=1");
  expect(moment.night?.before.players[0]!.fullBodyReferenceUrl).toBe("http://api.example:3000/api/werewolf/g1/characters/p1?audience=omniscient&cursor=1&image=body");
  // Bundled web-origin persona URLs remain web-relative.
  expect(moment.night?.before.players[1]!.avatarUrl).toBe("/avatars/personas/observer.png");
  expect(moment.night?.before.players[1]!.fullBodyReferenceUrl).toBe("/avatars/personas/full-body-v1/observer.webp");
  expect(moment.wolfForms?.p1).toBe("http://api.example:3000/api/werewolf/g1/media/wolf-form-1?audience=omniscient&cursor=18");
  expect(resolved.media["scene-1"]!.imageUrl).toBe("http://api.example:3000/api/werewolf/g1/media/scene-1");
});

test("WerewolfNightOutcome omits zero-progress claw strokes at t=0 so round endcaps do not render phantom dots", () => {
  const moment: WerewolfWatchWindow["moments"][number] = {
    cursor: 18,
    entry: { kind: "night", day: 1, killedId: "p2" },
    snapshot: {
      gameId: "g1",
      audience: "omniscient",
      preset: "two_wolves",
      rulesVersion: 14,
      maxDays: 10,
      cursor: 18,
      day: 1,
      phase: "night",
      discussion: null,
      players: [
        {
          id: "p2",
          name: "Echo",
          alive: false,
          role: "seer",
          personaKey: "observer",
          avatarUrl: "/avatars/personas/observer.png",
          fullBodyReferenceUrl: "/avatars/personas/full-body-v1/observer.webp",
          elimination: { day: 1, kind: "night" },
        },
      ],
      outcome: null,
    },
    chapterId: "night-1",
    sceneId: "night-1",
    mediaKey: null,
  };
  const [dawnCue] = werewolfMomentCues(moment);
  expect(dawnCue).toBeDefined();

  // At t=0 (normal motion), all three strokes have progress 0 -> zero <path> elements.
  const atStart = renderToStaticMarkup(
    <WerewolfNightOutcome cue={dawnCue!} elapsed={0} reduced={false} compact />,
  );
  expect(atStart).toContain("data-night-claw");
  expect(atStart.match(/<path /g) ?? []).toHaveLength(0);

  // At t=150ms, strokes 0 and 1 have started (> 0) while stroke 2 is still 0 -> 4 <path> elements (2 strokes × 2 layers).
  const midSlash = renderToStaticMarkup(
    <WerewolfNightOutcome cue={dawnCue!} elapsed={150} reduced={false} compact />,
  );
  expect(midSlash.match(/<path /g) ?? []).toHaveLength(4);

  // In reduced motion, all three strokes are visible at progress=1 -> 6 <path> elements.
  const reducedMotion = renderToStaticMarkup(
    <WerewolfNightOutcome cue={dawnCue!} elapsed={0} reduced compact />,
  );
  expect(reducedMotion.match(/<path /g) ?? []).toHaveLength(6);
});
