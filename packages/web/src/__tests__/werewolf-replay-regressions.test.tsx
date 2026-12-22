import { afterEach, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { WerewolfWatchWindow } from "../../../engine/src/werewolf/watch-contract";
import { resolveApiUrl, setApiBase } from "../lib/api";
import { resolveWerewolfWatchWindowUrls } from "../lib/werewolf-api";
import { WerewolfNightOutcome } from "../components/games/werewolf/werewolf-night-outcome";
import { WerewolfContentFrame, WerewolfHouseLayout } from "../components/games/werewolf/werewolf-watch-stage";
import { NIGHT_CLAW_MS } from "../components/games/werewolf/werewolf-night-motion";
import { werewolfMomentCues } from "../components/games/werewolf/werewolf-watch-model";
import { buildExportCues } from "../lib/replay-export/cues";
import { compilePresentation } from "../lib/replay-export/presentation";
import { parseTimingProfile } from "../lib/replay-export/timing";

const originalApiBase = resolveApiUrl("/").replace(/\/$/, "");

afterEach(() => {
  setApiBase(originalApiBase);
});

function buildNightSequenceWindow(options: { portraitOnly?: boolean } = {}): WerewolfWatchWindow {
  const mkPlayer = (
    id: string,
    name: string,
    role: "werewolf" | "seer" | "doctor" | "villager",
    personaKey: string,
    alive = true,
  ) => ({
    id,
    name,
    alive,
    role,
    personaKey,
    avatarUrl: options.portraitOnly
      ? `/avatars/personas/${personaKey}.png`
      : `/api/werewolf/g1/characters/${id}?audience=omniscient&cursor=1`,
    fullBodyReferenceUrl: options.portraitOnly
      ? null
      : `/api/werewolf/g1/characters/${id}?audience=omniscient&cursor=1&image=body`,
    elimination: alive ? null : ({ day: 1, kind: "night" as const }),
  });

  const beforePlayers = [
    mkPlayer("p1", "Lyra", "werewolf", "paranoid", true),
    mkPlayer("p2", "Echo", "seer", "observer", true),
    mkPlayer("p3", "Vera", "doctor", "deceptive", true),
    mkPlayer("p4", "Rex", "villager", "aggressive", true),
  ];
  const afterPlayers = beforePlayers.map((player) =>
    player.id === "p2" ? mkPlayer("p2", "Echo", "seer", "observer", false) : player,
  );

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
    players: afterPlayers,
    outcome: null,
  };

  return {
    gameId: "g1",
    slug: "young-white-crown",
    status: "completed",
    audience: "omniscient",
    rulesVersion: 14,
    publicationCutoff: "2026-12-22T17:45:00.000Z",
    latestCursor: 18,
    fromCursor: 1,
    throughCursor: 18,
    players: beforePlayers.map((p) => ({
      id: p.id,
      name: p.name,
      avatarUrl: p.avatarUrl,
      fullBodyReferenceUrl: p.fullBodyReferenceUrl,
      personaKey: p.personaKey,
      personality: "",
      backstory: "",
    })),
    moments: [
      {
        cursor: 18,
        entry: {
          kind: "night",
          day: 1,
          killedId: "p2",
          attackTargetId: "p2",
          protectedId: "p1",
          investigation: { seerId: "p2", targetId: "p4", isWolf: false },
        },
        snapshot,
        chapterId: "night-1",
        sceneId: "night-1",
        mediaKey: "scene-1",
        wolfForms: { p1: "/api/werewolf/g1/media/wolf-form-1?audience=omniscient&cursor=18" },
        night: {
          before: { ...snapshot, players: beforePlayers },
          actions: [
            { kind: "protect", actorId: "p3", targetId: "p1", speech: { text: "I will guard Lyra tonight.", cue: null } },
            { kind: "investigate", actorId: "p2", targetId: "p4", isWolf: false, speech: { text: "Checking Rex tonight.", cue: null } },
            { kind: "hunt", wolfIds: ["p1"], targetId: "p2" },
          ],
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
}

function extractClawDashOffsets(html: string): number[] {
  const matches = [...html.matchAll(/stroke-dashoffset="([^"]+)"/g)];
  return matches.map((match) => Number(match[1]));
}

test("resolveWerewolfWatchWindowUrls resolves night.before players and wolfForms alongside snapshot players", () => {
  setApiBase("http://api.example:3000");
  const window = buildNightSequenceWindow();
  // Keep one bundled web-origin URL to confirm /avatars/* stays web-relative.
  window.moments[0]!.night!.before.players[1]!.avatarUrl = "/avatars/personas/observer.png";
  window.moments[0]!.night!.before.players[1]!.fullBodyReferenceUrl = "/avatars/personas/full-body-v1/observer.webp";

  const resolved = resolveWerewolfWatchWindowUrls(window);
  const moment = resolved.moments[0]!;

  expect(resolved.players[0]!.avatarUrl).toBe("http://api.example:3000/api/werewolf/g1/characters/p1?audience=omniscient&cursor=1");
  expect(resolved.players[0]!.fullBodyReferenceUrl).toBe("http://api.example:3000/api/werewolf/g1/characters/p1?audience=omniscient&cursor=1&image=body");
  expect(moment.snapshot.players[0]!.fullBodyReferenceUrl).toBe("http://api.example:3000/api/werewolf/g1/characters/p1?audience=omniscient&cursor=1&image=body");
  expect(moment.night?.before.players[0]!.avatarUrl).toBe("http://api.example:3000/api/werewolf/g1/characters/p1?audience=omniscient&cursor=1");
  expect(moment.night?.before.players[0]!.fullBodyReferenceUrl).toBe("http://api.example:3000/api/werewolf/g1/characters/p1?audience=omniscient&cursor=1&image=body");
  expect(moment.night?.before.players[1]!.avatarUrl).toBe("/avatars/personas/observer.png");
  expect(moment.night?.before.players[1]!.fullBodyReferenceUrl).toBe("/avatars/personas/full-body-v1/observer.webp");
  expect(moment.wolfForms?.p1).toBe("http://api.example:3000/api/werewolf/g1/media/wolf-form-1?audience=omniscient&cursor=18");
  expect(resolved.media["scene-1"]!.imageUrl).toBe("http://api.example:3000/api/werewolf/g1/media/scene-1");
});

test("WerewolfNightOutcome renders exact claw progress, settled state, reverse-seek determinism, and viewer/Studio/export parity", () => {
  for (const portraitOnly of [false, true]) {
    const window = buildNightSequenceWindow({ portraitOnly });
    const moment = window.moments[0]!;

    // Full night sequence cues (protect:decision -> protect -> investigate:decision -> investigate -> hunt -> dawn)
    const viewerCues = werewolfMomentCues(moment);
    expect(viewerCues.map((cue) => cue.key)).toEqual([
      "g1:omniscient:18:protect:decision",
      "g1:omniscient:18:protect",
      "g1:omniscient:18:investigate:decision",
      "g1:omniscient:18:investigate",
      "g1:omniscient:18:hunt",
      "g1:omniscient:18",
    ]);
    const viewerDawn = viewerCues.at(-1)!;
    const viewerHunt = viewerCues.at(-2)!;

    // Export / Studio Source and isolated Selected cut pipeline
    const exportCues = buildExportCues({ kind: "werewolf", windows: [window], thoughts: [] });
    const exportDawnIndex = exportCues.findIndex((item) => item.picture.kind === "werewolf" && item.picture.cue.key === "g1:omniscient:18");
    expect(exportDawnIndex).toBeGreaterThanOrEqual(0);
    const sourceMoments = exportCues.map((segment) => ({ id: segment.timing.key, segments: [segment] }));
    const isolatedExport = compilePresentation({
      source: sourceMoments,
      selectedIds: [sourceMoments[exportDawnIndex]!.id],
      profile: parseTimingProfile(),
      fps: 30,
      assets: {},
      music: false,
    });
    expect(isolatedExport.cues).toHaveLength(1);
    const isolatedPicture = isolatedExport.cues[0]!.picture;
    expect(isolatedPicture.kind).toBe("werewolf");
    if (isolatedPicture.kind !== "werewolf") throw new Error("Expected werewolf picture");

    const renderViewerStage = (elapsed: number, reduced: boolean, previousCue?: typeof viewerHunt) =>
      renderToStaticMarkup(
        <WerewolfHouseLayout cue={viewerDawn} previousCue={previousCue} elapsed={elapsed} reduced={reduced} logoUrl="/frozen-logo.png">
          <WerewolfContentFrame compactResults hideHouseCaption cue={viewerDawn} previousCue={previousCue} scene={null} elapsed={elapsed} reduced={reduced} />
        </WerewolfHouseLayout>,
      );

    const renderExportStage = (elapsed: number, reduced: boolean) =>
      renderToStaticMarkup(
        <WerewolfHouseLayout cue={isolatedPicture.cue} elapsed={elapsed} reduced={reduced} logoUrl="/frozen-logo.png">
          <WerewolfContentFrame compactResults hideHouseCaption cue={isolatedPicture.cue} scene={isolatedPicture.scene} elapsed={elapsed} reduced={reduced} />
        </WerewolfHouseLayout>,
      );

    // 1. t=0 (normal motion): zero claw paths so round endcaps do not paint floating red-and-white dots; victim stays full color.
    const at0 = renderViewerStage(0, false);
    const exportAt0 = renderExportStage(0, false);
    expect(at0).toBe(exportAt0);
    expect(at0).toContain("data-night-claw");
    expect(at0).toContain("data-night-elimination");
    expect(extractClawDashOffsets(at0)).toEqual([]);
    expect(at0).toContain("filter:none");
    expect(at0).toContain(portraitOnly ? "/avatars/personas/observer.png" : "image=body");

    // 2. t=150ms: strokes 0 and 1 are partially drawn with exact intermediate dashoffsets (not 0 / fully drawn), stroke 2 omitted.
    const at150 = renderViewerStage(150, false);
    const exportAt150 = renderExportStage(150, false);
    expect(at150).toBe(exportAt150);
    const offsets150 = extractClawDashOffsets(at150);
    expect(offsets150).toHaveLength(4);
    expect(offsets150[0]).toBeCloseTo(1 - 150 / 280, 6);
    expect(offsets150[1]).toBeCloseTo(1 - 150 / 280, 6);
    expect(offsets150[2]).toBeCloseTo(1 - 50 / 280, 6);
    expect(offsets150[3]).toBeCloseTo(1 - 50 / 280, 6);
    expect(at150).toContain("filter:none");

    // 3. t=900ms (NIGHT_CLAW_MS settled): claw SVG opacity is 0, all 3 strokes fully drawn (offset 0), victim grayscale.
    const at900 = renderViewerStage(NIGHT_CLAW_MS, false);
    const exportAt900 = renderExportStage(NIGHT_CLAW_MS, false);
    expect(at900).toBe(exportAt900);
    expect(at900).toContain("opacity:0");
    expect(at900).toContain("filter:grayscale(1) brightness(.55)");
    expect(extractClawDashOffsets(at900)).toEqual([0, 0, 0, 0, 0, 0]);

    // 4. Reverse-seek order (900 -> 150 -> 0) matches forward order byte-for-byte.
    expect(renderViewerStage(NIGHT_CLAW_MS, false)).toBe(at900);
    expect(renderViewerStage(150, false)).toBe(at150);
    expect(renderViewerStage(0, false)).toBe(at0);

    // 5. Reduced motion at t=0: settled victim grayscale, claw opacity 0.7, all 3 strokes fully drawn.
    const reducedAt0 = renderViewerStage(0, true);
    const exportReducedAt0 = renderExportStage(0, true);
    expect(reducedAt0).toBe(exportReducedAt0);
    expect(reducedAt0).toContain("opacity:0.7");
    expect(reducedAt0).toContain("filter:grayscale(1) brightness(.55)");
    expect(extractClawDashOffsets(reducedAt0)).toEqual([0, 0, 0, 0, 0, 0]);

    // 6. Full-sequence handoff (hunt -> dawn) retains dawn elimination and omits phantom dots at t=0.
    const sequenceAt0 = renderViewerStage(0, false, viewerHunt);
    expect(sequenceAt0).toContain("data-night-elimination");
    expect(extractClawDashOffsets(sequenceAt0)).toEqual([]);

    // Direct standalone WerewolfNightOutcome sanity check matches shared stage behavior.
    const standalone = renderToStaticMarkup(<WerewolfNightOutcome cue={viewerDawn} elapsed={0} reduced={false} compact />);
    expect(extractClawDashOffsets(standalone)).toEqual([]);
  }
});
