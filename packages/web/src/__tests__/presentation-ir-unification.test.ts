import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { createFormatKernelViewerScenario } from "@influence/engine/fixtures/format-kernel-viewer";
import { completedCurrentWerewolfFixture } from "@influence/engine/fixtures/werewolf-results";
import { projectWerewolfProductionWatch } from "@influence/engine/werewolf/watch";
import { assembleProductionCatalog } from "@influence/engine/production-moments";
import {
  PRESENTATION_IR_VERSION,
  resolveCanonicalCueBodyText,
  resolveCanonicalCueSpeaker,
  validateCanonicalPresentationCueIR,
} from "@influence/engine/presentation-ir";
import type { GameWatchReplayFrame } from "../lib/api";
import type { PuzzlerSource } from "../lib/puzzler-api";
import { bindPuzzlerProductionPresentation } from "../lib/production-studio";
import { buildPuzzlerReplayManifest } from "../components/games/puzzler/puzzler-cues";
import { buildExportCues } from "../lib/replay-export/cues";
import { recordingIdentity } from "../lib/replay-export/generated-audio";
import { validateManifest } from "../lib/replay-export/manifest";
import { resolveExportCueIR } from "../lib/replay-export/presentation-ir";

function createPuzzlerSource(audience: "public" | "combined"): PuzzlerSource {
  return {
    gameId: `puzzler-ir-${audience}`,
    versionDigest: `sha256:${"1".repeat(64)}`,
    rendererDigest: `sha256:${"2".repeat(64)}`,
    sourceDigest: `sha256:${"3".repeat(64)}`,
    status: "completed",
    audience: { kind: audience },
    seats: [
      { id: "p1", name: "Aria", avatarUrl: null, fullBodyReferenceUrl: null, headPosition: null, portraitCrop: null },
      { id: "p2", name: "Bram", avatarUrl: null, fullBodyReferenceUrl: null, headPosition: null, portraitCrop: null },
    ],
    assets: [],
    moments: [
      {
        id: "event-1-1",
        ordinal: 1,
        scene: {
          kind: "rules",
          title: "Signal Auction",
          rules: ["Bid secretly for priority."],
        },
      },
      {
        id: "event-2-1",
        ordinal: 2,
        scene: { kind: "conversation", title: "Opening Table" },
        speech: {
          speakerId: "p1",
          previousSpeakerId: null,
          channelKind: "lobby",
          participants: ["p1", "p2"],
          text: "I am committing a measured opening bid.",
          addressedPlayerId: null,
          replyToPlayerId: null,
        },
        ...(audience === "combined"
          ? {
              thinking: {
                actorId: "p1",
                text: "Keep reserve tokens hidden for round two.",
              },
            }
          : {}),
      },
      {
        id: "event-3-1",
        ordinal: 3,
        scene: { kind: "results", title: "Final Standings" },
        result: {
          orderedPlayerIds: ["p1", "p2"],
          outcome: { kind: "ranking", orderedPlayerIds: ["p1", "p2"] },
        },
      },
    ],
  };
}

describe("Canonical Presentation & Cue IR unification", () => {
  test("compiles Influence (format), Werewolf (Mystery & Omniscient), and Puzzler (public & combined) to one valid IR contract", async () => {
    // 1) Influence format-kernel cues
    const formatFixture = createFormatKernelViewerScenario("safety_bounce_tie");
    const players = formatFixture.roster.map((player) => ({
      ...player,
      persona: "",
      status: "alive" as const,
      shielded: false,
      avatarUrl: "/avatars/personas/strategic.png",
    }));
    const frames: GameWatchReplayFrame[] = formatFixture.decisions.map((event) => ({
      schemaVersion: 3,
      gameId: "inf-ir-1",
      slug: "inf-ir-1",
      sequence: event.sequence,
      eventType: event.type,
      timestamp: Date.parse(event.timestamp),
      round: event.round,
      phase: event.phase ?? "INIT",
      players,
      viewerDecisionEvent: event,
      counts: {
        totalPlayers: players.length,
        alivePlayers: players.length,
        eliminatedPlayers: 0,
        unknownPlayers: 0,
      },
    }));
    const influenceCues = buildExportCues({
      kind: "influence",
      game: { id: "inf-ir-1", slug: "inf-ir-1", status: "completed", gameKernel: "format", players },
      messages: [],
      frames,
      thoughts: {},
      visual: { enabled: false, status: null, portraits: {}, scenes: [] },
    });
    expect(influenceCues.length).toBeGreaterThan(0);
    for (const cue of influenceCues) {
      expect(cue.ir?.version).toBe(PRESENTATION_IR_VERSION);
      const ir = resolveExportCueIR(cue);
      validateCanonicalPresentationCueIR(ir, { gameKind: "influence", disallowPrivate: false });
      expect(ir.anchor.canonicalKey.startsWith("influence:")).toBe(true);
      if (ir.stageKind === "opening") {
        expect(ir.chrome.showHeaderBar).toBe(false);
      } else {
        expect(ir.chrome.showHeaderBar).toBe(true);
      }
    }

    // 1b) Influence classic-kernel cues
    const classicCues = buildExportCues({
      kind: "influence",
      game: { id: "inf-classic-1", slug: "inf-classic-1", status: "completed", gameKernel: "classic", players },
      messages: [
        {
          id: 1,
          gameId: "inf-classic-1",
          entrySequence: 1,
          round: 1,
          phase: "INTRODUCTION",
          scope: "public",
          fromPlayerId: players[0]!.id,
          fromPlayerName: players[0]!.name,
          toPlayerIds: null,
          text: "Glad to be in the House.",
          timestamp: 1_700_000_000_000,
        },
      ],
      frames: [],
      thoughts: {},
      visual: { enabled: false, status: null, portraits: {}, scenes: [] },
    });
    expect(classicCues.length).toBeGreaterThan(0);
    for (const cue of classicCues) {
      expect(cue.ir?.version).toBe(PRESENTATION_IR_VERSION);
      validateCanonicalPresentationCueIR(resolveExportCueIR(cue), {
        gameKind: "influence",
        disallowPrivate: false,
      });
    }

    // 2) Werewolf Mystery & Omniscient cues
    const wwEvents = await completedCurrentWerewolfFixture("ww-ir-1", 11);
    for (const audience of ["mystery", "omniscient"] as const) {
      const projected = projectWerewolfProductionWatch(wwEvents, audience);
      const wwCues = buildExportCues({
        kind: "werewolf",
        title: `Werewolf ${audience}`,
        windows: [
          {
            ...projected,
            slug: `ww-ir-${audience}`,
            status: "completed",
            audience,
            publicationCutoff: "fixture",
            media: {},
          },
        ],
        thoughts: [],
      });
      expect(wwCues.length).toBeGreaterThan(0);
      for (const cue of wwCues) {
        expect(cue.ir?.version).toBe(PRESENTATION_IR_VERSION);
        const ir = resolveExportCueIR(cue);
        validateCanonicalPresentationCueIR(ir, {
          gameKind: "werewolf",
          disallowPrivate: audience === "mystery",
        });
        expect(ir.anchor.canonicalKey.startsWith("werewolf:")).toBe(true);
      }
    }

    // 3) Puzzler public & combined cues + Studio binding + ReplayManifest validation
    const frozenRoomAssets = {
      "assets/room.png": {
        path: "assets/room.png",
        sha256: "a".repeat(64),
        mediaType: "image" as const,
        width: 1280,
        height: 720,
      },
    };
    for (const audience of ["public", "combined"] as const) {
      const source = createPuzzlerSource(audience);
      const built = buildPuzzlerReplayManifest(source, {
        width: 1280,
        height: 720,
        fps: 30,
        thinking: audience === "combined",
        music: false,
        fallbackBackgroundUrl: "assets/room.png",
        assets: frozenRoomAssets,
      });
      expect(() => validateManifest(built.manifest)).not.toThrow();
      for (const cue of built.manifest.cues) {
        expect(cue.ir?.version).toBe(PRESENTATION_IR_VERSION);
        const ir = resolveExportCueIR(cue);
        validateCanonicalPresentationCueIR(ir, {
          gameKind: "puzzler",
          disallowPrivate: audience === "public",
        });
        expect(ir.anchor.canonicalKey.startsWith("puzzler:")).toBe(true);
      }
    }

    // Studio Puzzler binding unifies speaker, body, and recordingIdentity across narrator/thinking/speech
    const combinedSource = createPuzzlerSource("combined");
    const catalog = assembleProductionCatalog({
      gameId: combinedSource.gameId,
      gameKind: "puzzler",
      audience: "omniscient",
      sources: [
        { kind: "puzzler-moment", momentId: "event-1-1", eventSequence: 1, momentKind: "rules", order: { anchor: 1, offset: 1 } },
        {
          kind: "puzzler-moment",
          momentId: "event-2-1",
          eventSequence: 2,
          momentKind: "conversation",
          order: { anchor: 2, offset: 2 },
          actorId: "p1",
          thinking: "Keep reserve tokens hidden for round two.",
          defaultThinking: true,
        },
        { kind: "puzzler-moment", momentId: "event-3-1", eventSequence: 3, momentKind: "results", order: { anchor: 3, offset: 3 } },
      ],
    });
    const bound = bindPuzzlerProductionPresentation(combinedSource, catalog, "auto");
    const speakers = bound.map((m) => resolveCanonicalCueSpeaker(resolveExportCueIR(m.segments[0]!)));
    expect(speakers).toEqual(["The House", "Aria", "Aria", "The House"]);
    const bodies = bound.map((m) => resolveCanonicalCueBodyText(resolveExportCueIR(m.segments[0]!)));
    expect(bodies[1]).toBe("Keep reserve tokens hidden for round two.");
    expect(bodies[2]).toBe("I am committing a measured opening bid.");
    expect(recordingIdentity(bound[0]!.segments[0]!)?.speakerId).toBeNull();
    expect(recordingIdentity(bound[1]!.segments[0]!)?.speakerId).toBe("p1");
    expect(recordingIdentity(bound[2]!.segments[0]!)?.speakerId).toBe("p1");
  });

  test("historical pre-IR ReplayManifest bundles without cue.ir remain 100% valid and resolve identically", () => {
    const frozenRoomAssets = {
      "assets/room.png": {
        path: "assets/room.png",
        sha256: "a".repeat(64),
        mediaType: "image" as const,
        width: 1280,
        height: 720,
      },
    };
    const source = createPuzzlerSource("public");
    const built = buildPuzzlerReplayManifest(source, {
      width: 640,
      height: 360,
      fps: 30,
      thinking: false,
      music: false,
      fallbackBackgroundUrl: "assets/room.png",
      assets: frozenRoomAssets,
    });
    const legacyManifest = {
      ...built.manifest,
      cues: built.manifest.cues.map((cue) => {
        const clone = { ...cue };
        delete clone.ir;
        return clone;
      }),
    };
    expect(() => validateManifest(legacyManifest)).not.toThrow();

    for (let i = 0; i < built.manifest.cues.length; i += 1) {
      const freshIr = resolveExportCueIR(built.manifest.cues[i]!);
      const derivedIr = resolveExportCueIR(legacyManifest.cues[i]!);
      expect(derivedIr).toEqual(freshIr);
    }

    // Tampering a public manifest by injecting a thinking cue fails closed via IR validation
    const combined = buildPuzzlerReplayManifest(createPuzzlerSource("combined"), {
      width: 640,
      height: 360,
      fps: 30,
      thinking: true,
      music: false,
      fallbackBackgroundUrl: "assets/room.png",
      assets: frozenRoomAssets,
    });
    const leakedPublic = {
      ...combined.manifest,
      game: { ...combined.manifest.game, audience: "public" as const },
      thinking: false,
    };
    expect(() => validateManifest(leakedPublic)).toThrow();
  });

  test("legacy classic message-parsing.ts is isolated from game-viewer, format, Werewolf, and Puzzler pipelines", () => {
    const webSrc = resolve(import.meta.dir, "..");
    const cleanFiles = [
      "app/games/[slug]/game-viewer.tsx",
      "lib/replay-export/cues.ts",
      "lib/replay-export/presentation-ir.ts",
      "components/games/werewolf/werewolf-watch-model.ts",
      "components/games/puzzler/puzzler-cues.ts",
    ];
    for (const relPath of cleanFiles) {
      const sourceText = readFileSync(resolve(webSrc, relPath), "utf8");
      expect(sourceText).not.toContain("message-parsing");
    }
  });
});
