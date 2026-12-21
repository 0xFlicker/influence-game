import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  assembleProductionCatalog,
  type ProductionCatalog,
  type ProductionSelection,
} from "@influence/engine/production-moments";
import {
  decodeProductionExport,
  stableProductionJson,
  type ProductionExportDescriptor,
} from "@influence/engine/production-moments/export";
import type { ProductionRecording } from "@influence/engine/production-moments/recordings";
import { parseTimingProfile } from "@influence/engine/production-moments/settings";
import { sha256 } from "./assets";
import {
  assertNoFetchOnlyFlagsWithoutFetch,
  bindPublishedRecordingsForSelection,
  buildFetchPresentationSettings,
  buildProductionSelectionFromCli,
  fetchAndFreezeProductionSelection,
  parseFetchSelectionCliOptions,
  parseReplayExportArgs,
  resolveFetchAudience,
  saveProductionSelectionFile,
  verifyFrozenDescriptor,
} from "./fetch-selection";
import type { LoadedProductionReplay } from "./production-source";

function signDescriptor(
  frozen: Omit<ProductionExportDescriptor, "hash">,
): ProductionExportDescriptor {
  return {
    ...frozen,
    hash: `sha256:${sha256(stableProductionJson(frozen))}`,
  };
}

function makeInfluenceCatalog(gameId = "game-inf-1"): ProductionCatalog {
  return assembleProductionCatalog({
    gameId,
    gameKind: "influence",
    audience: "public",
    sources: [
      { kind: "opening", gameKind: "influence", order: { anchor: 0, offset: 0 } },
      {
        kind: "influence-transcript",
        transcriptId: "msg-1",
        presentation: "speech",
        actorId: "p1",
        thinking: "I should form an alliance with Ada.",
        defaultThinking: true,
        order: { anchor: 1, offset: 0 },
      },
      {
        kind: "influence-transcript",
        transcriptId: "msg-2",
        presentation: "speech",
        actorId: "p2",
        thinking: "Just filler thoughts.",
        defaultThinking: true,
        order: { anchor: 2, offset: 0 },
      },
      {
        kind: "influence-event",
        eventSequence: 10,
        presentation: { kind: "endgame_winner", actorId: "p1" },
        order: { anchor: 3, offset: 0 },
      },
    ],
  });
}

let tempDir = "";

beforeEach(async () => {
  tempDir = await mkdtemp(join(tmpdir(), "fetch-selection-test-"));
});

afterEach(async () => {
  if (tempDir) {
    await rm(tempDir, { recursive: true, force: true });
    tempDir = "";
  }
});

describe("parseReplayExportArgs & fetch-selection CLI validation", () => {
  test("parses standalone --fetch-selection with recipe and presentation flags", () => {
    const { values, positionals } = parseReplayExportArgs([
      "my-game-slug",
      "--fetch-selection",
      ".renders/my-game-slug-selection.json",
      "--thinking",
      "smart",
      "--speech-labels",
      "smart,aggressive",
      "--exclude-label",
      "mistake",
      "--include-id",
      "pm1:a",
      "--include-id",
      "pm1:b,pm1:a",
      "--exclude-id",
      "pm1:c",
      "--opening",
      "on",
      "--result",
      "off",
      "--width",
      "1280",
      "--height",
      "720",
      "--fps",
      "24",
      "--music",
      "off",
      "--volume",
      "0.5",
      "--reduced-motion",
      "--from-frame",
      "10",
      "--until-frame",
      "120",
      "--title",
      "Finale Cut",
    ]);
    assertNoFetchOnlyFlagsWithoutFetch(values);
    const parsed = parseFetchSelectionCliOptions(values, positionals);
    expect(parsed.gameIdOrSlug).toBe("my-game-slug");
    expect(parsed.fetchSelectionPath).toBe(".renders/my-game-slug-selection.json");
    expect(parsed.recipe.thinking).toBe("smart");
    expect(parsed.recipe.speechLabels).toEqual(["smart", "aggressive"]);
    expect(parsed.recipe.excludeLabels).toEqual(["mistake"]);
    expect(parsed.recipe.includeIds).toEqual(["pm1:a", "pm1:b", "pm1:a"]);
    expect(parsed.recipe.excludeIds).toEqual(["pm1:c"]);
    expect(parsed.recipe.opening).toBe("on");
    expect(parsed.recipe.result).toBe("off");
    expect(parsed.width).toBe(1280);
    expect(parsed.height).toBe(720);
    expect(parsed.fps).toBe(24);
    expect(parsed.music).toBe(false);
    expect(parsed.volume).toBe(0.5);
    expect(parsed.reducedMotion).toBe(true);
    expect(parsed.range).toEqual({ fromFrame: 10, untilFrame: 120 });
    expect(parsed.title).toBe("Finale Cut");
  });

  test("allows chained --fetch-selection with --output, --cloud --request-key, and --from-frame/--until-frame", () => {
    const { values, positionals } = parseReplayExportArgs([
      "wolf-game",
      "--fetch-selection",
      "out/wolf-selection.json",
      "--output",
      "out/wolf.mp4",
      "--audience",
      "omniscient",
      "--thinking",
      "on",
      "--from-frame",
      "10",
      "--until-frame",
      "120",
      "--cloud",
      "--request-key",
      "req-123",
    ]);
    const parsed = parseFetchSelectionCliOptions(values, positionals);
    expect(parsed.gameIdOrSlug).toBe("wolf-game");
    expect(parsed.audience).toBe("omniscient");
    expect(parsed.recipe.thinking).toBe("on");
    expect(parsed.range).toEqual({ fromFrame: 10, untilFrame: 120 });
  });

  test("rejects fetch-only flags and --thinking smart without --fetch-selection", () => {
    const cases: string[][] = [
      ["slug", "--output", "out.mp4", "--thinking", "smart"],
      ["slug", "--output", "out.mp4", "--thinking-labels", "smart"],
      ["slug", "--output", "out.mp4", "--speech", "none"],
      ["slug", "--output", "out.mp4", "--speech-labels", "smart"],
      ["slug", "--output", "out.mp4", "--base", "empty"],
      ["slug", "--output", "out.mp4", "--tag", "scene=finale"],
      ["slug", "--output", "out.mp4", "--include-id", "m1"],
      ["slug", "--output", "out.mp4", "--exclude-id", "m1"],
      ["slug", "--output", "out.mp4", "--exclude-label", "mistake"],
      ["slug", "--output", "out.mp4", "--opening", "off"],
      ["slug", "--output", "out.mp4", "--result", "off"],
      ["slug", "--output", "out.mp4", "--board-mode", "show"],
      ["slug", "--output", "out.mp4", "--title", "Custom"],
    ];
    for (const argv of cases) {
      const { values } = parseReplayExportArgs(argv);
      expect(() => assertNoFetchOnlyFlagsWithoutFetch(values)).toThrow(/requires --fetch-selection/);
    }
  });

  test("rejects invalid --fetch-selection combinations and malformed values", () => {
    const invalidCases: Array<[string[], RegExp]> = [
      [["slug", "--fetch-selection", "out.txt"], /\.json path/],
      [["--fetch-selection", "out.json"], /single game slug/],
      [["a", "b", "--fetch-selection", "out.json"], /single game slug/],
      [["slug", "--fetch-selection", "out.json", "--selection", "other.json"], /cannot be combined/],
      [["slug", "--fetch-selection", "out.json", "--bundle", "dir"], /cannot be combined/],
      [["slug", "--fetch-selection", "out.json", "--speech-manifest", "s.json"], /speech-manifest/],
      [["slug", "--fetch-selection", "out.json", "--inspect"], /require --output/],
      [["slug", "--fetch-selection", "out.json", "--cloud", "--request-key", "k"], /require --output/],
      [["slug", "--fetch-selection", "out.json", "--from-cue", "c1"], /require --output/],
      [["slug", "--fetch-selection", "out.json", "--output", "out.mov"], /\.mp4 path/],
      [["slug", "--fetch-selection", "out.json", "--output", "out.mp4", "--cloud"], /request-key/],
      [["slug", "--fetch-selection", "out.json", "--audience", "secret"], /Invalid audience/],
      [["slug", "--fetch-selection", "out.json", "--thinking", "maybe"], /--thinking must be/],
      [["slug", "--fetch-selection", "out.json", "--thinking-labels", "aggressive"], /Invalid --thinking-labels/],
      [["slug", "--fetch-selection", "out.json", "--speech-labels", "fourth_wall"], /Invalid --speech-labels/],
      [["slug", "--fetch-selection", "out.json", "--base", "partial"], /--base must be/],
      [["slug", "--fetch-selection", "out.json", "--board-mode", "full"], /--board-mode must be/],
      [["slug", "--fetch-selection", "out.json", "--music", "yes"], /--music must be/],
      [["slug", "--fetch-selection", "out.json", "--volume", ""], /Invalid presentation/],
      [["slug", "--fetch-selection", "out.json", "--volume", "1.5"], /Invalid presentation/],
      [["slug", "--fetch-selection", "out.json", "--width", "1281"], /Invalid presentation/],
      [["slug", "--fetch-selection", "out.json", "--fps", "0"], /Invalid presentation/],
      [["slug", "--fetch-selection", "out.json", "--from-frame", "10"], /Specify both --from-frame and --until-frame/],
      [["slug", "--fetch-selection", "out.json", "--from-frame", "", "--until-frame", "10"], /non-negative integer/],
      [["slug", "--fetch-selection", "out.json", "--from-frame", "20", "--until-frame", "10"], /Invalid presentation frame range/],
      [["slug", "--fetch-selection", "out.json", "--title", "x".repeat(301)], /bounded title/],
    ];
    for (const [argv, pattern] of invalidCases) {
      const { values, positionals } = parseReplayExportArgs(argv);
      expect(() => parseFetchSelectionCliOptions(values, positionals)).toThrow(pattern);
    }
  });
});

describe("buildProductionSelectionFromCli", () => {
  test("builds default full recipe with thinking off and speech all", () => {
    expect(buildProductionSelectionFromCli({})).toEqual({
      mode: "recipe",
      thinking: false,
      base: "full",
      policies: {
        thinking: { mode: "none" },
        speech: { mode: "all" },
      },
    });
  });

  test("builds smart thinking recipe and custom thinking-labels recipe", () => {
    expect(buildProductionSelectionFromCli({ thinking: "smart" })).toEqual({
      mode: "recipe",
      thinking: true,
      base: "full",
      policies: {
        thinking: { mode: "any", labels: ["smart"] },
        speech: { mode: "all" },
      },
    });
    expect(
      buildProductionSelectionFromCli({
        thinkingLabels: ["smart", "fourth_wall"],
        includeIds: ["id-1", "id-2", "id-1"],
        excludeIds: ["id-3"],
        excludeLabels: ["mistake", "mistake"],
      }),
    ).toEqual({
      mode: "recipe",
      thinking: true,
      base: "full",
      policies: {
        thinking: { mode: "any", labels: ["smart", "fourth_wall"] },
        speech: { mode: "all" },
      },
      includeIds: ["id-1", "id-2"],
      excludeIds: ["id-3"],
      excludeLabels: ["mistake"],
    });
  });

  test("builds tagged selection from --tag pairs and rejects mixing with recipe flags or off exclusions", () => {
    expect(
      buildProductionSelectionFromCli({
        tags: ["arc=betrayal", "label.smart=true"],
        thinking: "on",
        opening: "on",
        result: "on",
      }),
    ).toEqual({
      mode: "tagged",
      thinking: true,
      predicate: { arc: "betrayal", "label.smart": "true" },
      includeOpening: true,
      includeResult: true,
    });

    expect(() =>
      buildProductionSelectionFromCli({ tags: ["arc=betrayal"], opening: "off" }),
    ).toThrow(/--opening off and --result off are not supported with --tag/);
    expect(() =>
      buildProductionSelectionFromCli({ tags: ["arc=betrayal"], result: "off" }),
    ).toThrow(/--opening off and --result off are not supported with --tag/);

    expect(() =>
      buildProductionSelectionFromCli({ tags: ["arc=betrayal"], base: "empty" }),
    ).toThrow(/--tag cannot be combined/);
    expect(() =>
      buildProductionSelectionFromCli({ tags: ["arc=betrayal"], thinking: "smart" }),
    ).toThrow(/--tag cannot be combined/);
    expect(() => buildProductionSelectionFromCli({ tags: ["invalid-no-equals"] })).toThrow(
      /expected key=value/,
    );
    expect(() =>
      buildProductionSelectionFromCli({ tags: ["a=1", "a=2"] }),
    ).toThrow(/Duplicate --tag key/);
    expect(() =>
      buildProductionSelectionFromCli({ thinking: "on", thinkingLabels: ["smart"] }),
    ).toThrow(/either --thinking or --thinking-labels/);
    expect(() =>
      buildProductionSelectionFromCli({ speech: "all", speechLabels: ["smart"] }),
    ).toThrow(/either --speech or --speech-labels/);
  });
});

describe("resolveFetchAudience & buildFetchPresentationSettings", () => {
  test("enforces per-game audience and thinking privacy boundaries", () => {
    expect(resolveFetchAudience("influence", undefined, true)).toBe("public");
    expect(() => resolveFetchAudience("influence", "omniscient", false)).toThrow(
      /--audience applies only to Werewolf and Puzzler/,
    );

    expect(resolveFetchAudience("werewolf", undefined, false)).toBe("mystery");
    expect(resolveFetchAudience("werewolf", "omniscient", true)).toBe("omniscient");
    expect(() => resolveFetchAudience("werewolf", "public", false)).toThrow(/mystery or omniscient/);
    expect(() => resolveFetchAudience("werewolf", "mystery", true)).toThrow(
      /Mystery cannot include private thinking/,
    );

    expect(resolveFetchAudience("puzzler", undefined, false)).toBe("public");
    expect(resolveFetchAudience("puzzler", "omniscient", true)).toBe("omniscient");
    expect(() => resolveFetchAudience("puzzler", "mystery", false)).toThrow(/public or omniscient/);
    expect(() => resolveFetchAudience("puzzler", "public", true)).toThrow(
      /Puzzler public audience excludes private thinking/,
    );
  });

  test("applies boardMode only to Puzzler", () => {
    const base = {
      width: 1920,
      height: 1080,
      fps: 30,
      music: true,
      volume: 0.3,
      reducedMotion: false,
      profile: parseTimingProfile({}),
    };
    expect(buildFetchPresentationSettings("influence", base).boardMode).toBeUndefined();
    expect(() =>
      buildFetchPresentationSettings("influence", { ...base, boardMode: "show" }),
    ).toThrow(/--board-mode applies only to Puzzler/);
    expect(buildFetchPresentationSettings("puzzler", base).boardMode).toBe("auto");
    expect(buildFetchPresentationSettings("puzzler", { ...base, boardMode: "hide" }).boardMode).toBe(
      "hide",
    );
  });
});

describe("fetchAndFreezeProductionSelection & saveProductionSelectionFile", () => {
  test("constructs exact POST /selection request, validates returned descriptor, and writes valid JSON", async () => {
    const catalog = makeInfluenceCatalog("game-inf-1");
    const smartThought = catalog.moments.find(
      (m) => m.kind === "thinking" && m.source.kind === "influence-transcript" && m.source.transcriptId === "msg-1",
    )!;
    const fillerThought = catalog.moments.find(
      (m) => m.kind === "thinking" && m.source.kind === "influence-transcript" && m.source.transcriptId === "msg-2",
    )!;
    const speech1 = catalog.moments.find(
      (m) => m.kind === "speech" && m.source.kind === "influence-transcript" && m.source.transcriptId === "msg-1",
    )!;

    const snapshot = {
      gameId: "game-inf-1",
      gameKind: "influence" as const,
      audience: "public" as const,
      thinking: true,
      throughEventSequence: 10,
      publicationCutoff: "2026-12-20T00:00:00.000Z",
      sourceHash: `sha256:${"a".repeat(64)}`,
    };
    const loaded = {
      snapshot,
      status: "completed" as const,
      title: "The House Episode 1",
      source: { kind: "influence" } as unknown as LoadedProductionReplay["source"],
      catalog,
      provenance: [],
      thoughts: [],
      acceptedThoughts: [],
      annotations: [
        { momentId: smartThought.id, tags: { "label.smart": "true" }, revision: 2 },
      ],
    };

    const recordedRecording: ProductionRecording = {
      momentId: speech1.id,
      messageId: "msg-1",
      speakerId: "p1",
      textHash: "b".repeat(64),
      sha256: "c".repeat(64),
      durationMs: 2400,
      versionId: "11111111-1111-1111-1111-111111111111",
    };

    const readCalls: string[] = [];
    let postedGameId = "";
    let postedBody: Record<string, unknown> | null = null;

    const result = await fetchAndFreezeProductionSelection({
      gameIdOrSlug: "episode-one",
      recipe: { thinking: "smart" },
      settings: {
        width: 1280,
        height: 720,
        fps: 30,
        music: true,
        volume: 0.25,
        reducedMotion: true,
        profile: parseTimingProfile({}),
        range: { fromFrame: 0, untilFrame: 300 },
      },
      title: "Director Cut",
      read: async <T>(path: string): Promise<T> => {
        readCalls.push(path);
        if (path === "/api/game-entries/episode-one") {
          return { id: "game-inf-1", slug: "episode-one", gameKind: "influence" } as T;
        }
        if (path === "/api/admin/production/games/game-inf-1/audio/manifest?audience=public&thinking=on") {
          return { id: "track-1", clips: [] } as T;
        }
        throw new Error(`Unexpected read path: ${path}`);
      },
      loadSource: async (_read, input) => {
        expect(input).toEqual({
          gameId: "game-inf-1",
          gameKind: "influence",
          audience: "public",
          thinking: true,
        });
        return loaded;
      },
      bindRecordings: async ({ selectedIds }) => {
        expect(selectedIds).toContain(smartThought.id);
        expect(selectedIds).not.toContain(fillerThought.id);
        expect(selectedIds).toContain(speech1.id);
        return [recordedRecording];
      },
      postSelection: async (gameId, body) => {
        postedGameId = gameId;
        postedBody = body;
        const momentIds = body.expectedMomentIds as string[];
        const annotations: ProductionExportDescriptor["annotations"] = momentIds.map(
          (id): ProductionExportDescriptor["annotations"][number] =>
            id === smartThought.id
              ? { momentId: id, tags: { "label.smart": "true" }, revision: 2 }
              : { momentId: id, tags: {}, revision: 0 },
        );
        return signDescriptor({
          schema: "house.production-selection",
          version: 1,
          gameId: "game-inf-1",
          gameKind: "influence",
          audience: "public",
          sourceSnapshot: snapshot,
          momentIds,
          selection: body.selection as ProductionSelection,
          settings: body.settings as ProductionExportDescriptor["settings"],
          copy: body.copy as { title?: string },
          recordings: body.recordings as ProductionRecording[],
          annotations,
        });
      },
    });

    expect(postedGameId).toBe("game-inf-1");
    expect(readCalls).toEqual([
      "/api/game-entries/episode-one",
      "/api/admin/production/games/game-inf-1/audio/manifest?audience=public&thinking=on",
    ]);
    expect(Object.keys(postedBody!).sort()).toEqual([
      "audience",
      "copy",
      "expectedMomentIds",
      "recordings",
      "selection",
      "settings",
      "snapshot",
      "thinking",
    ]);
    expect(postedBody!.audience).toBe("public");
    expect(postedBody!.thinking).toBe(true);
    expect(postedBody!.copy).toEqual({ title: "Director Cut" });
    expect(postedBody!.recordings).toEqual([recordedRecording]);
    expect(postedBody!.selection).toEqual({
      mode: "recipe",
      thinking: true,
      base: "full",
      policies: {
        thinking: { mode: "any", labels: ["smart"] },
        speech: { mode: "all" },
      },
    });

    const outFile = join(tempDir, "nested", "episode-one-selection.json");
    await saveProductionSelectionFile(outFile, result.descriptor, false);
    const savedRaw = JSON.parse(await readFile(outFile, "utf8"));
    const verified = verifyFrozenDescriptor(savedRaw, "game-inf-1");
    expect(decodeProductionExport(savedRaw)).toEqual(result.descriptor);
    expect(verified.momentIds).toContain(smartThought.id);
    expect(verified.momentIds).not.toContain(fillerThought.id);

    // Refuses overwrite when overwrite=false, succeeds when overwrite=true
    await expect(saveProductionSelectionFile(outFile, result.descriptor, false)).rejects.toThrow(
      /Selection output exists/,
    );
    await saveProductionSelectionFile(outFile, result.descriptor, true);
  });

  test("fails cleanly on suspended game, empty cut, bad checksum, or cross-game descriptor", async () => {
    const catalog = makeInfluenceCatalog("game-inf-1");
    const snapshot = {
      gameId: "game-inf-1",
      gameKind: "influence" as const,
      audience: "public" as const,
      thinking: false,
      throughEventSequence: 10,
      publicationCutoff: "2026-12-20T00:00:00.000Z",
      sourceHash: `sha256:${"a".repeat(64)}`,
    };
    const baseLoaded: LoadedProductionReplay = {
      snapshot,
      status: "completed",
      title: "Ep 1",
      source: { kind: "influence" } as unknown as LoadedProductionReplay["source"],
      catalog,
      provenance: [],
      thoughts: [],
      acceptedThoughts: [],
      annotations: [],
    };
    const baseSettings = {
      width: 1920,
      height: 1080,
      fps: 30,
      music: true,
      volume: 0.3,
      reducedMotion: false,
      profile: parseTimingProfile({}),
    };
    const read = async <T>(path: string): Promise<T> => {
      if (path.startsWith("/api/game-entries/")) {
        return { id: "game-inf-1", slug: "ep-1", gameKind: "influence" } as T;
      }
      return null as T;
    };

    // Suspended game
    await expect(
      fetchAndFreezeProductionSelection({
        gameIdOrSlug: "ep-1",
        recipe: {},
        settings: baseSettings,
        read,
        loadSource: async () => ({ ...baseLoaded, status: "suspended" }),
        postSelection: async () => {
          throw new Error("should not call postSelection");
        },
      }),
    ).rejects.toThrow(/Export requires a completed game/);

    // Empty cut (base empty + speech none) fails before calling POST /selection
    let postCalled = false;
    await expect(
      fetchAndFreezeProductionSelection({
        gameIdOrSlug: "ep-1",
        recipe: { base: "empty", speech: "none" },
        settings: baseSettings,
        read,
        loadSource: async () => baseLoaded,
        postSelection: async () => {
          postCalled = true;
          return {};
        },
      }),
    ).rejects.toThrow(/Selected cut is empty/);
    expect(postCalled).toBe(false);

    // Tampered checksum rejected
    await expect(
      fetchAndFreezeProductionSelection({
        gameIdOrSlug: "ep-1",
        recipe: {},
        settings: baseSettings,
        read,
        loadSource: async () => baseLoaded,
        bindRecordings: async () => [],
        postSelection: async (_id, body) => {
          const momentIds = body.expectedMomentIds as string[];
          const signed = signDescriptor({
            schema: "house.production-selection",
            version: 1,
            gameId: "game-inf-1",
            gameKind: "influence",
            audience: "public",
            sourceSnapshot: snapshot,
            momentIds,
            selection: body.selection as ProductionSelection,
            settings: body.settings as ProductionExportDescriptor["settings"],
            copy: body.copy as { title?: string },
            recordings: [],
            annotations: momentIds.map((id) => ({ momentId: id, tags: {}, revision: 0 })),
          });
          return { ...signed, hash: `sha256:${"0".repeat(64)}` };
        },
      }),
    ).rejects.toThrow(/checksum mismatch/);

    // Cross-game descriptor rejected
    await expect(
      fetchAndFreezeProductionSelection({
        gameIdOrSlug: "ep-1",
        recipe: {},
        settings: baseSettings,
        read,
        loadSource: async () => baseLoaded,
        bindRecordings: async () => [],
        postSelection: async (_id, body) => {
          const momentIds = body.expectedMomentIds as string[];
          return signDescriptor({
            schema: "house.production-selection",
            version: 1,
            gameId: "game-other-999",
            gameKind: "influence",
            audience: "public",
            sourceSnapshot: snapshot,
            momentIds,
            selection: body.selection as ProductionSelection,
            settings: body.settings as ProductionExportDescriptor["settings"],
            copy: body.copy as { title?: string },
            recordings: [],
            annotations: momentIds.map((id) => ({ momentId: id, tags: {}, revision: 0 })),
          });
        },
      }),
    ).rejects.toThrow(/belongs to another game/);
  });

  test("CLI entrypoint --help documents --fetch-selection and rejects invalid args", async () => {
    const scriptPath = resolve(import.meta.dir, "../../scripts/export-house-replay.ts");
    const helpProc = Bun.spawn(["bun", "run", scriptPath, "--help"], {
      stdout: "pipe",
      stderr: "pipe",
    });
    const helpOut = await new Response(helpProc.stdout).text();
    expect(await helpProc.exited).toBe(0);
    expect(helpOut).toContain("--fetch-selection");
    expect(helpOut).toContain("--thinking off|on|smart");
    expect(helpOut).toContain("--thinking-labels");

    const badProc = Bun.spawn(
      ["bun", "run", scriptPath, "my-slug", "--output", join(tempDir, "out.mp4"), "--thinking", "smart"],
      { stdout: "pipe", stderr: "pipe" },
    );
    const badErr = await new Response(badProc.stderr).text();
    expect(await badProc.exited).toBe(1);
    expect(badErr).toContain("--thinking smart requires --fetch-selection");

    const existingSelection = join(tempDir, "already-exists.json");
    await writeFile(existingSelection, "{}", "utf8");
    const existsProc = Bun.spawn(
      ["bun", "run", scriptPath, "my-slug", "--fetch-selection", existingSelection],
      { stdout: "pipe", stderr: "pipe" },
    );
    const existsErr = await new Response(existsProc.stderr).text();
    expect(await existsProc.exited).toBe(1);
    expect(existsErr).toContain("Selection output exists");

    // F-006: reject selection path inside the sibling .bundle directory even with --overwrite,
    // including two-dot filenames (..cut.json, ..archive/selection.json) and symlinked parents
    const outMp4 = join(tempDir, "nested-export.mp4");
    const existingBundleDir = join(tempDir, "nested-export.bundle");
    await mkdir(existingBundleDir, { recursive: true });
    const symlinkParent = join(tempDir, "bundle-link");
    await symlink(existingBundleDir, symlinkParent, "dir");
    const externalTarget = join(tempDir, "external-selection.json");
    await writeFile(externalTarget, "{}", "utf8");
    const outwardLinkInBundle = join(existingBundleDir, "outward-link.json");
    await symlink(externalTarget, outwardLinkInBundle, "file");
    for (const nestedSelection of [
      join(existingBundleDir, "selection.json"),
      join(existingBundleDir, "..cut.json"),
      join(existingBundleDir, "..archive", "selection.json"),
      join(symlinkParent, "selection.json"),
      outwardLinkInBundle,
      join(symlinkParent, "outward-link.json"),
    ]) {
      const nestedProc = Bun.spawn(
        [
          "bun",
          "run",
          scriptPath,
          "my-slug",
          "--fetch-selection",
          nestedSelection,
          "--output",
          outMp4,
          "--overwrite",
        ],
        { stdout: "pipe", stderr: "pipe" },
      );
      const nestedErr = await new Response(nestedProc.stderr).text();
      expect(await nestedProc.exited).toBe(1);
      expect(nestedErr).toContain("cannot be inside the replay .bundle directory");
    }

    const danglingInwardLink = join(tempDir, "dangling-inward.json");
    await symlink(join(existingBundleDir, "new.json"), danglingInwardLink, "file");
    const danglingProc = Bun.spawn(
      [
        "bun",
        "run",
        scriptPath,
        "my-slug",
        "--fetch-selection",
        danglingInwardLink,
        "--output",
        outMp4,
        "--overwrite",
      ],
      { stdout: "pipe", stderr: "pipe" },
    );
    const danglingErr = await new Response(danglingProc.stderr).text();
    expect(await danglingProc.exited).toBe(1);
    expect(danglingErr).toContain("cannot be a dangling symlink");
  });

  test("F-002: bindPublishedRecordingsForSelection rejects ambiguous cues, speaker mismatch, text hash mismatch, and invalid duration", async () => {
    const gameId = "game-audio-bind-1";
    const speechText = "We should vote together tonight.";
    const catalog = assembleProductionCatalog({
      gameId,
      gameKind: "influence",
      audience: "public",
      sources: [
        { kind: "opening", gameKind: "influence", order: { anchor: 0, offset: 0 } },
        {
          kind: "influence-transcript",
          transcriptId: "msg-1",
          presentation: "speech",
          actorId: "p1",
          order: { anchor: 1, offset: 0 },
        },
      ],
    });
    const openingId = catalog.moments[0]!.id;
    const speechId = catalog.moments[1]!.id;
    const loaded: LoadedProductionReplay = {
      source: {
        kind: "influence",
        game: {
          id: gameId,
          slug: "audio-bind-ep",
          status: "completed",
          gameKernel: "classic",
          currentRound: 1,
          currentPhase: "LOBBY",
          players: [
            {
              id: "p1",
              name: "Atlas",
              status: "alive",
              avatarUrl: null,
              portraitUrl: null,
              fullBodyUrl: null,
              headshotUrl: null,
            },
          ],
          winner: null,
        } as unknown as Extract<LoadedProductionReplay["source"], { kind: "influence" }>["game"],
        messages: [
          {
            id: "msg-1",
            round: 1,
            phase: "LOBBY",
            from: "Atlas",
            fromPlayerId: "p1",
            scope: "public",
            text: speechText,
            thinking: null,
            timestamp: 1000,
          },
        ] as unknown as Extract<LoadedProductionReplay["source"], { kind: "influence" }>["messages"],
        frames: [],
        visual: {
          portraits: {},
          fullBodies: {},
          headshots: {},
          scenes: [],
          sceneVersions: {},
        },
        projectionVersion: 12,
      } as unknown as LoadedProductionReplay["source"],
      catalog,
      annotations: [],
      status: "completed",
      title: "Audio Bind Episode",
      snapshot: {
        gameId,
        gameKind: "influence",
        audience: "public",
        thinking: false,
        throughEventSequence: 1,
        publicationCutoff: "2026-12-20T00:00:00.000Z",
        sourceHash: `sha256:${"a".repeat(64)}`,
      },
      acceptedThoughts: [],
      thoughts: [],
      provenance: [],
    };

    const validClip = {
      momentId: speechId,
      speakerId: "p1",
      textHash: sha256(speechText),
      sha256: "a".repeat(64),
      durationMs: 2400,
      versionId: "ver-1",
      url: "/api/audio/ver-1",
    };

    // Valid published clip binds cleanly
    const bound = await bindPublishedRecordingsForSelection({
      loaded,
      selectedIds: [openingId, speechId],
      publication: { revision: 1, clips: [validClip] } as unknown as Parameters<typeof bindPublishedRecordingsForSelection>[0]["publication"],
    });
    expect(bound).toHaveLength(1);
    expect(bound[0]).toMatchObject({
      momentId: speechId,
      speakerId: "p1",
      versionId: "ver-1",
      durationMs: 2400,
    });

    // Speaker mismatch throws
    await expect(
      bindPublishedRecordingsForSelection({
        loaded,
        selectedIds: [speechId],
        publication: {
          revision: 1,
          clips: [{ ...validClip, speakerId: "p2" }],
        } as unknown as Parameters<typeof bindPublishedRecordingsForSelection>[0]["publication"],
      }),
    ).rejects.toThrow("Generated audio text or speaker changed");

    // Text hash mismatch throws
    await expect(
      bindPublishedRecordingsForSelection({
        loaded,
        selectedIds: [speechId],
        publication: {
          revision: 1,
          clips: [{ ...validClip, textHash: sha256("Different spoken text.") }],
        } as unknown as Parameters<typeof bindPublishedRecordingsForSelection>[0]["publication"],
      }),
    ).rejects.toThrow("Generated audio text or speaker changed");

    // Ambiguous / non-speech moment throws
    await expect(
      bindPublishedRecordingsForSelection({
        loaded,
        selectedIds: [openingId],
        publication: {
          revision: 1,
          clips: [{ ...validClip, momentId: openingId }],
        } as unknown as Parameters<typeof bindPublishedRecordingsForSelection>[0]["publication"],
      }),
    ).rejects.toThrow(/lacks one unambiguous accepted line/);

    // Non-positive duration throws
    await expect(
      bindPublishedRecordingsForSelection({
        loaded,
        selectedIds: [speechId],
        publication: {
          revision: 1,
          clips: [{ ...validClip, durationMs: 0 }],
        } as unknown as Parameters<typeof bindPublishedRecordingsForSelection>[0]["publication"],
      }),
    ).rejects.toThrow(/invalid duration/);
  });

  test("F-005: saveProductionSelectionFile uses exclusive creation so concurrent writes without --overwrite cannot clobber", async () => {
    const targetPath = join(tempDir, "concurrent-selection.json");
    const descriptor = signDescriptor({
      schema: "house.production-selection",
      version: 1,
      gameId: "game-race-1",
      gameKind: "influence",
      audience: "public",
      sourceSnapshot: {
        gameId: "game-race-1",
        gameKind: "influence",
        audience: "public",
        thinking: false,
        throughEventSequence: 1,
        publicationCutoff: "2026-12-20T00:00:00.000Z",
        sourceHash: `sha256:${"b".repeat(64)}`,
      },
      momentIds: ["m1"],
      selection: { mode: "recipe", thinking: false, base: "full", policies: { speech: { mode: "all" }, thinking: { mode: "none" } } },
      settings: {
        width: 1920,
        height: 1080,
        fps: 30,
        reducedMotion: false,
        music: true,
        volume: 1,
        profile: parseTimingProfile({}),
      },
      copy: { title: "Race" },
      recordings: [],
      annotations: [{ momentId: "m1", tags: {}, revision: 0 }],
    });

    const results = await Promise.allSettled([
      saveProductionSelectionFile(targetPath, descriptor, false),
      saveProductionSelectionFile(targetPath, descriptor, false),
    ]);
    const fulfilled = results.filter((r) => r.status === "fulfilled");
    const rejected = results.filter((r) => r.status === "rejected");
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect(String((rejected[0] as PromiseRejectedResult).reason)).toContain("Selection output exists");
  });

  test("F-008: fetchAndFreezeProductionSelection rejects unknown --include-id or --exclude-id even when remaining selection is non-empty", async () => {
    const catalog = makeInfluenceCatalog("game-unknown-id-1");
    const snapshot = {
      gameId: "game-unknown-id-1",
      gameKind: "influence" as const,
      audience: "public" as const,
      thinking: false,
      throughEventSequence: 10,
      publicationCutoff: "2026-12-20T00:00:00.000Z",
      sourceHash: `sha256:${"c".repeat(64)}`,
    };
    const loaded: LoadedProductionReplay = {
      source: { kind: "influence" } as unknown as LoadedProductionReplay["source"],
      catalog,
      annotations: [],
      status: "completed",
      title: "Unknown ID Test",
      snapshot,
      acceptedThoughts: [],
      thoughts: [],
      provenance: [],
    };
    const read = async <T>(path: string): Promise<T> => {
      if (path.startsWith("/api/game-entries/")) {
        return { id: "game-unknown-id-1", slug: "unknown-id-ep", gameKind: "influence" } as T;
      }
      return null as T;
    };
    const baseSettings = {
      width: 1920,
      height: 1080,
      fps: 30,
      reducedMotion: false,
      music: true,
      volume: 1,
      profile: parseTimingProfile({}),
    };
    let postCalled = false;

    await expect(
      fetchAndFreezeProductionSelection({
        gameIdOrSlug: "unknown-id-ep",
        recipe: { excludeIds: ["pm1:does-not-exist"] },
        settings: baseSettings,
        read,
        loadSource: async () => loaded,
        bindRecordings: async () => [],
        postSelection: async () => {
          postCalled = true;
          return {};
        },
      }),
    ).rejects.toThrow(/Unknown moment ID\(s\) not in game catalog: pm1:does-not-exist/);

    await expect(
      fetchAndFreezeProductionSelection({
        gameIdOrSlug: "unknown-id-ep",
        recipe: { includeIds: ["pm1:also-missing"] },
        settings: baseSettings,
        read,
        loadSource: async () => loaded,
        bindRecordings: async () => [],
        postSelection: async () => {
          postCalled = true;
          return {};
        },
      }),
    ).rejects.toThrow(/Unknown moment ID\(s\) not in game catalog: pm1:also-missing/);
    expect(postCalled).toBe(false);
  });
});
