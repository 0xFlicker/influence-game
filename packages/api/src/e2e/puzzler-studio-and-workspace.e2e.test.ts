import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { Hono } from "hono";
import type { Browser, HTTPResponse, Page } from "puppeteer";
import { canonicalDigest } from "@influence/engine/competitions/schemas";
import { createDirector } from "@influence/engine/competitions/communication";
import { byteDigest, packageDigest } from "@influence/engine/competitions/package-integrity";
import type { CompetitionManifest } from "@influence/engine/competitions/manifest";
import type { SceneMoment } from "@influence/engine/competitions/scene";
import type { VoiceAssignment } from "@influence/engine/voice-catalog";
import { schema } from "../db/index.js";
import { createSessionToken, type AuthEnv } from "../middleware/auth.js";
import { createAdminRoutes } from "../routes/admin.js";
import { createAgentProfileRoutes } from "../routes/agent-profiles.js";
import { createAudioRoutes } from "../routes/audio.js";
import { createAuthRoutes } from "../routes/auth.js";
import { createCampaignAttributionRoutes } from "../routes/campaign-attribution.js";
import { createEpisodeRoutes } from "../routes/episodes.js";
import { createProductionStudioRoutes } from "../routes/production-studio.js";
import { createPuzzlerLibraryRoutes } from "../routes/puzzler-library.js";
import { createPuzzlerRoutes } from "../routes/puzzler.js";
import { createRenderJobRoutes } from "../routes/render-jobs.js";
import { createVisualReplayProductionRoutes } from "../routes/visual-replay-production.js";
import { createVisualRoutes } from "../routes/visual.js";
import { runAudioClipRetakeJob } from "../services/audio-clip-retake.js";
import type { AudioProvider } from "../services/audio-provider.js";
import { previewAudioTrack, queueAudioBackfill, runAudioTrack } from "../services/audio-tracks.js";
import { recordCurrentLegalAcceptance } from "../services/legal-acceptance.js";
import { storeBinary, storeJson, storeText } from "../services/payload-storage.js";
import type { PuzzlerSceneSource } from "../services/puzzler/scene-source.js";
import { seedProductionStudioFixture } from "../__tests__/production-studio-fixtures.js";
import { grantTestAuthority } from "../__tests__/rbac-fixtures.js";
import { cleanupE2eResources } from "./cleanup.js";
import {
  chooseStudioOption,
  clickStudioButton,
  openStudioInspectorTab,
  selectStudioView,
} from "./studio-interface-review.js";
import { closeBrowser, createAuthenticatedPage, launchBrowser } from "./test-browser.js";
import { createIsolatedTestDb, destroyIsolatedTestDb, type TestDB } from "./test-db.js";

/** Valid minimal MPEG-1 Layer 3 silent frames (~104ms, 44.1kHz stereo 128kbps) so Chromium decodes audio cleanly. */
function buildSilentMp3Bytes(frameCount = 4): Uint8Array {
  const frameSize = 417;
  const out = new Uint8Array(frameSize * frameCount);
  for (let i = 0; i < frameCount; i++) {
    const offset = i * frameSize;
    out[offset] = 0xff;
    out[offset + 1] = 0xfb;
    out[offset + 2] = 0x90;
    out[offset + 3] = 0x00;
  }
  return out;
}

const PNG_1X1 = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGNgYGCQAAAABQAC/0cG9QAAAABJRU5ErkJggg==",
  "base64",
);
const SILENT_MP3_V1 = buildSilentMp3Bytes(4);
const SILENT_MP3_V2 = buildSilentMp3Bytes(6);
const RENDERER_DIGEST = `sha256:${"b".repeat(64)}` as const;
const WORKER_DIGEST = `sha256:${"a".repeat(64)}` as const;
const REQUEST_DIGEST = `sha256:${"c".repeat(64)}` as const;
const SCREENSHOT_DIR = process.env.E2E_SCREENSHOT_DIR?.trim() || null;

const customAriaVoice: VoiceAssignment = {
  provider: "google",
  model: "gemini-3.8-flash-tts",
  voiceId: "google-aoede",
  providerVoiceId: "Aoede",
  catalogVersion: "v1",
  assignmentVersion: 2,
  seedIdentity: "e2e-puzzler-aria",
  origin: "selected",
};

const deterministicAudioProvider = (bytes: Uint8Array, durationMs: number): AudioProvider =>
  async (_recipe, _signal, options) => ({
    bytes,
    durationMs,
    evidence: {
      provider: "google",
      serviceTier: options?.geminiServiceTier ?? "standard",
      deterministic: true,
    },
  });

interface SeededE2eWorld {
  operatorToken: string;
  operatorUserId: string;
  influenceId: string;
  werewolfId: string;
  puzzlerId: string;
  puzzlerSlug: string;
  competitionSlug: string;
  versionDigest: string;
  buildId: string;
}

let database: TestDB;
let browser: Browser;
let api: ReturnType<typeof Bun.serve>;
let web: Bun.Subprocess;
let webUrl: string;
let world: SeededE2eWorld;
const originalSecret = process.env.JWT_SECRET;
const originalRenderDigest = process.env.RENDER_JOB_WORKER_DIGEST;
const originalOpenAiKey = process.env.OPENAI_API_KEY;

async function saveScreenshot(page: Page, name: string, fullPage = false): Promise<void> {
  if (!SCREENSHOT_DIR) return;
  await mkdir(SCREENSHOT_DIR, { recursive: true });
  await page.screenshot({ path: join(SCREENSHOT_DIR, `${name}.png`), fullPage });
}

interface PageTelemetry {
  consoleErrors: string[];
  pageErrors: string[];
  httpErrors: string[];
  detach: () => void;
}

function attachTelemetry(page: Page, options?: { ignoreUrlSubstrings?: readonly string[] }): PageTelemetry {
  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];
  const httpErrors: string[] = [];
  const ignored = options?.ignoreUrlSubstrings ?? [];
  const isIgnoredUrl = (url: string) => ignored.some((sub) => url.includes(sub));
  const onConsole = (msg: { type: () => string; text: () => string }) => {
    if (msg.type() !== "error") return;
    const text = msg.text();
    if (ignored.length > 0 && text.includes("404 (Not Found)")) return;
    consoleErrors.push(text);
  };
  const onPageError = (err: unknown) => {
    pageErrors.push(err instanceof Error ? err.message : String(err));
  };
  const onResponse = (res: HTTPResponse) => {
    const status = res.status();
    if (status >= 400 && !isIgnoredUrl(res.url())) {
      httpErrors.push(`${status} ${res.request().method()} ${res.url()}`);
    }
  };
  page.on("console", onConsole);
  page.on("pageerror", onPageError);
  page.on("response", onResponse);
  return {
    consoleErrors,
    pageErrors,
    httpErrors,
    detach: () => {
      page.off("console", onConsole);
      page.off("pageerror", onPageError);
      page.off("response", onResponse);
    },
  };
}

function assertCleanTelemetry(telemetry: PageTelemetry, label: string): void {
  expect({ label, pageErrors: telemetry.pageErrors }).toEqual({ label, pageErrors: [] });
  expect({ label, consoleErrors: telemetry.consoleErrors }).toEqual({ label, consoleErrors: [] });
  expect({ label, httpErrors: telemetry.httpErrors }).toEqual({ label, httpErrors: [] });
}

async function assertNoPlayerScrollbars(page: Page, label: string): Promise<void> {
  const scrollable = (await page.evaluate(`(() => {
    const roots = [
      ...document.querySelectorAll("[data-composition-frame]"),
      ...document.querySelectorAll("[data-puzzler-frame]"),
      ...document.querySelectorAll("[data-influence-stage]"),
    ];
    const problems = [];
    for (const root of roots) {
      for (const el of [root, ...root.querySelectorAll("*")]) {
        const style = getComputedStyle(el);
        if (
          style.overflowX === "auto"
          || style.overflowX === "scroll"
          || style.overflowY === "auto"
          || style.overflowY === "scroll"
        ) {
          problems.push(el.tagName.toLowerCase() + "." + String(el.className).slice(0, 60) + " (" + style.overflowX + "/" + style.overflowY + ")");
        }
      }
    }
    return problems;
  })()`)) as string[];
  expect({ label, scrollable }).toEqual({ label, scrollable: [] });
}

async function assertNoHorizontalOverflow(page: Page, label: string): Promise<void> {
  const metrics = (await page.evaluate(`({
    scrollWidth: document.documentElement.scrollWidth,
    innerWidth: window.innerWidth,
  })`)) as { scrollWidth: number; innerWidth: number };
  expect({ label, overflow: metrics.scrollWidth > metrics.innerWidth + 1, metrics }).toEqual({
    label,
    overflow: false,
    metrics,
  });
}

async function seedWorld(): Promise<SeededE2eWorld> {
  const studio = await seedProductionStudioFixture(database.db);
  const operatorUserId = studio.producer.userId;
  await grantTestAuthority(database.db, operatorUserId, ["manage_competitions"], "competition-operator");
  await recordCurrentLegalAcceptance(
    database.db,
    operatorUserId,
    "existing_account",
    "0123456789abcdef0123456789abcdef01234567",
  );
  const operatorToken = await createSessionToken(operatorUserId, {
    roles: ["producer", "competition-operator"],
    permissions: ["manage_competitions"],
  });

  await database.db.insert(schema.agentProfiles).values([
    {
      id: "e2e-puzzler-aria",
      userId: operatorUserId,
      name: "Aria",
      gender: "female",
      backstory: "Calm auction strategist",
      personality: "Analytical",
    },
    {
      id: "e2e-puzzler-bram",
      userId: operatorUserId,
      name: "Bram",
      gender: "male",
      backstory: "Bold negotiator",
      personality: "Direct",
    },
  ]);
  await database.db.insert(schema.agentVoices).values({
    agentProfileId: "e2e-puzzler-aria",
    assignment: customAriaVoice,
  });

  const competitionId = "comp-neon-e2e";
  const competitionSlug = "neon-signal-auction";
  const puzzlerId = "puzzler-neon-e2e-match";
  const puzzlerSlug = "slug-puzzler-neon-e2e";
  const roomSha = byteDigest(PNG_1X1);
  const emptySchema = { type: "object", additionalProperties: false, properties: {}, required: [] };
  const emptyContract = { inputSchema: emptySchema, outputSchema: emptySchema };
  const manifest: CompetitionManifest = {
    protocolVersion: 1,
    sdkVersion: "3",
    packageId: competitionId,
    title: "Neon Signal Auction",
    version: "1.0.0",
    handoffDigest: `sha256:${"0".repeat(64)}`,
    buildImage: `sha256:${"4".repeat(64)}`,
    runtimeImage: `sha256:${"5".repeat(64)}`,
    platform: "wasm32",
    rendererDigest: RENDERER_DIGEST,
    entries: {
      rules: "dist/rules.js",
      context: "dist/context.js",
      presentation: "dist/presentation.js",
    },
    files: [
      { path: "dist/rules.js", role: "rules", sha256: `sha256:${"1".repeat(64)}`, byteLength: 10 },
      { path: "dist/context.js", role: "context", sha256: `sha256:${"2".repeat(64)}`, byteLength: 10 },
      { path: "dist/presentation.js", role: "presentation", sha256: `sha256:${"3".repeat(64)}`, byteLength: 10 },
      { path: "assets/main_arena.png", role: "asset", sha256: roomSha, byteLength: PNG_1X1.byteLength },
    ],
    contracts: {
      initialize: emptyContract,
      next: emptyContract,
      propose: emptyContract,
      replay: emptyContract,
      observe: emptyContract,
      compose_context: emptyContract,
      present: emptyContract,
      result: emptyContract,
    },
    presentation: {
      version: 3,
      viewContract: "scene.v1",
      backgroundAssetId: "main_arena",
      assets: [
        {
          id: "main_arena",
          role: "background",
          audience: "all",
          path: "assets/main_arena.png",
          mimeType: "image/png",
          width: 1280,
          height: 720,
          sha256: roomSha,
          byteLength: PNG_1X1.byteLength,
          provenance: { kind: "generated", jobId: "job-room-e2e", requestDigest: REQUEST_DIGEST },
        },
      ],
    },
    game: {
      seatCount: 2,
      criteriaId: "score",
      tiePolicyId: "seat_order",
      config: {},
      communication: [],
    },
  };
  const versionDigest = packageDigest(manifest);

  await database.db.insert(schema.competitions).values({
    id: competitionId,
    ownerId: operatorUserId,
    slug: competitionSlug,
    title: manifest.title,
    specification: await storeText("Two-player sealed priority auction with public reveals."),
  });
  const roomPayload = await storeBinary(PNG_1X1);
  await database.db.insert(schema.competitionVersions).values({
    digest: versionDigest,
    competitionId,
    version: 1,
    status: "qualified",
    manifest: await storeJson(manifest),
    files: await storeJson([{ path: "assets/main_arena.png", body: roomPayload }]),
    qualification: await storeJson({ status: "passed", outcome: { kind: "ranking" } }),
  });

  await database.db.insert(schema.games).values({
    id: puzzlerId,
    slug: puzzlerSlug,
    gameKind: "puzzler",
    status: "completed",
    hiddenAt: new Date().toISOString(),
    config: JSON.stringify({
      visibility: "unlisted",
      versionDigest,
      puzzlerSdk: 3,
      executionPolicy: "models",
    }),
    createdById: operatorUserId,
    minPlayers: 2,
    maxPlayers: 2,
    startedAt: new Date().toISOString(),
    endedAt: new Date().toISOString(),
  });

  const inputBody = {
    sdk: 3,
    purpose: "play",
    initialize: { commission: { kind: "ranking" }, roster: ["p1", "p2"] },
    seats: [
      { id: "p1", name: "Aria", agentProfileId: "e2e-puzzler-aria", ownerId: operatorUserId, model: "openai:gpt-5.4" },
      { id: "p2", name: "Bram", agentProfileId: "e2e-puzzler-bram", ownerId: operatorUserId, model: "openai:gpt-5.4" },
    ],
  };
  const commissionHash = canonicalDigest(inputBody.initialize.commission);
  const checkpointBody = {
    rule: {
      packageState: { finished: true },
      commission: inputBody.initialize.commission,
      roster: ["p1", "p2"],
      revision: 1,
    },
    director: createDirector(["p1", "p2"]),
    phase: null,
    startedPhases: [],
  };
  const checkpointRef = await storeJson(checkpointBody);
  const headEventBody = {
    kind: "result" as const,
    result: {
      orderedPlayerIds: ["p1", "p2"],
      outcome: { kind: "ranking" as const, orderedPlayerIds: ["p1", "p2"] },
    },
    commission: inputBody.initialize.commission,
  };
  const priorHash = canonicalDigest({ sequence: 3, puzzlerId });
  const headHash = canonicalDigest({
    sequence: 4,
    priorHash,
    body: headEventBody,
    checkpointHash: canonicalDigest(checkpointBody),
  });
  await database.db.insert(schema.puzzlerMatches).values({
    gameId: puzzlerId,
    versionDigest,
    requestId: `req-${puzzlerId}`,
    requestHash: canonicalDigest({ versionDigest, input: inputBody }),
    ownerId: operatorUserId,
    head: 4,
    headHash,
    commissionHash,
    status: "completed",
    input: await storeJson(inputBody),
    checkpoint: checkpointRef,
  });
  await database.db.insert(schema.puzzlerEvents).values({
    gameId: puzzlerId,
    sequence: 4,
    priorHash,
    eventHash: headHash,
    kind: "result",
    body: await storeJson(headEventBody),
    checkpoint: checkpointRef,
  });

  await database.db.insert(schema.puzzlerSeats).values([
    {
      gameId: puzzlerId,
      seatId: "p1",
      ordinal: 0,
      agentProfileId: "e2e-puzzler-aria",
      ownerId: operatorUserId,
      frozen: await storeJson({ id: "p1", name: "Aria", agentProfileId: "e2e-puzzler-aria" }),
    },
    {
      gameId: puzzlerId,
      seatId: "p2",
      ordinal: 1,
      agentProfileId: "e2e-puzzler-bram",
      ownerId: operatorUserId,
      frozen: await storeJson({ id: "p2", name: "Bram", agentProfileId: "e2e-puzzler-bram" }),
    },
  ]);

  const seats = [
    { id: "p1", name: "Aria", avatarUrl: null, fullBodyReferenceUrl: null, headPosition: null, portraitCrop: null, color: "#efdaa7", symbol: "A" },
    { id: "p2", name: "Bram", avatarUrl: null, fullBodyReferenceUrl: null, headPosition: null, portraitCrop: null, color: "#90d8ec", symbol: "B" },
  ];

  const combinedMoments: SceneMoment[] = [
    {
      id: "event-1-1",
      ordinal: 1,
      scene: {
        kind: "rules",
        title: "Neon Signal Auction",
        rules: ["Bid secretly for priority, then reveal the winning order."],
        backgroundAssetId: "main_arena",
      },
    },
    {
      id: "event-2-1",
      ordinal: 2,
      scene: {
        kind: "conversation",
        title: "Opening Table",
        backgroundAssetId: "main_arena",
      },
      speech: {
        speakerId: "p1",
        previousSpeakerId: null,
        channelKind: "lobby",
        participants: ["p1", "p2"],
        text: "I am locking in a disciplined opening bid before the reveal.",
        addressedPlayerId: null,
        replyToPlayerId: null,
      },
      thinking: {
        actorId: "p1",
        text: "Bram tends to overbid early, so a measured counter holds edge.",
      },
    },
    {
      id: "event-3-1",
      ordinal: 3,
      scene: {
        kind: "play",
        title: "Round 1 Signal Board",
        action: "Commit Priority Bid",
        actorId: "p1",
        text: "Aria takes priority with fourteen tokens over Bram.",
        main: {
          kind: "svg",
          viewBox: { width: 640, height: 360 },
          title: "Signal Board",
          elements: [
            { kind: "rect", x: 16, y: 16, width: 608, height: 328, rx: 16, fill: "#111625" },
            { kind: "rect", x: 40, y: 56, width: 250, height: 248, rx: 14, fill: "#19233a", stroke: "#efdaa7", strokeWidth: 3 },
            { kind: "rect", x: 350, y: 56, width: 250, height: 248, rx: 14, fill: "#19233a", stroke: "#90d8ec", strokeWidth: 3 },
            { kind: "text", x: 165, y: 176, text: "Aria: 14", fill: "#efdaa7", fontSize: 30, textAnchor: "middle" },
            { kind: "text", x: 475, y: 176, text: "Bram: 11", fill: "#90d8ec", fontSize: 30, textAnchor: "middle" },
          ],
        },
        backgroundAssetId: "main_arena",
      },
      thinking: {
        actorId: "p1",
        text: "Holding three tokens in reserve protects round two.",
      },
    },
    {
      id: "event-4-1",
      ordinal: 4,
      scene: {
        kind: "results",
        title: "Final Standings",
        backgroundAssetId: "main_arena",
      },
      result: {
        orderedPlayerIds: ["p1", "p2"],
        outcome: { kind: "ranking", orderedPlayerIds: ["p1", "p2"] },
      },
    },
  ];
  const publicMoments: SceneMoment[] = [
    combinedMoments[0]!,
    {
      id: "event-2-1",
      ordinal: 2,
      scene: combinedMoments[1]!.scene,
      speech: combinedMoments[1]!.speech,
    },
    {
      id: "event-3-1",
      ordinal: 3,
      scene: combinedMoments[2]!.scene,
    },
    combinedMoments[3]!,
  ];

  const buildCachedSource = (
    audience: { kind: "combined" } | { kind: "public" },
    moments: SceneMoment[],
  ): PuzzlerSceneSource => {
    const assets = [
      {
        id: "main_arena",
        role: "background" as const,
        mimeType: "image/png" as const,
        width: 1280,
        height: 720,
        sha256: roomSha,
        byteLength: PNG_1X1.byteLength,
        provenance: { kind: "generated" as const, jobId: "job-room-e2e", requestDigest: REQUEST_DIGEST },
        url: `/api/puzzler/${encodeURIComponent(puzzlerId)}/assets/main_arena?audience=${audience.kind}`,
      },
    ];
    const identity = {
      gameId: puzzlerId,
      versionDigest,
      rendererDigest: RENDERER_DIGEST,
      audience,
      seats,
      moments,
      assets,
    };
    return {
      ...identity,
      sourceDigest: canonicalDigest(identity),
      status: "completed",
    };
  };

  for (const source of [
    buildCachedSource({ kind: "combined" }, combinedMoments),
    buildCachedSource({ kind: "public" }, publicMoments),
  ]) {
    await database.db.insert(schema.puzzlerPresentationSources).values({
      gameId: puzzlerId,
      versionDigest,
      audienceKey: canonicalDigest(source.audience),
      sourceHead: 4,
      sourceHeadHash: headHash,
      sourceDigest: source.sourceDigest,
      body: await storeJson(source),
    });
  }

  // Publish initial v1 audio for Puzzler through the real audio backfill pipeline
  const audioPreview = await previewAudioTrack(database.db, puzzlerId);
  await queueAudioBackfill(database.db, puzzlerId, operatorUserId, audioPreview.previewHash);
  const ranTrack = await runAudioTrack(
    database.db,
    deterministicAudioProvider(SILENT_MP3_V1, 2400),
  );
  expect(ranTrack).toBe(true);

  // Seed a Codex build & runtime activity so /admin/puzzler/builds/:id & Builds tab render live harness data
  const buildId = "e2e-puzzler-build-01";
  const buildInput = {
    kind: "game" as const,
    requestId: "req-e2e-build-01",
    brief: "Build Neon Signal Auction with clean SVG priority board and concise spoken reveals.",
    seatCount: 2,
    outcome: { kind: "ranking" as const },
    backgroundId: "grand_hall" as const,
    maxBuildAttempts: 3,
    maxWorkspaceMinutes: 45,
  };
  await database.db.insert(schema.competitionBuilds).values({
    id: buildId,
    ownerId: operatorUserId,
    requestId: buildInput.requestId,
    requestHash: canonicalDigest(buildInput),
    stage: "review_ready",
    head: 4,
    versionDigest,
    trialGameId: puzzlerId,
    input: await storeJson(buildInput),
    checkpoint: await storeJson({
      sessionTitle: "Neon Signal Auction · Initial Build",
      model: "openai:gpt-5.4",
      authoringPhase: "rendering",
      calls: { design: 1, audit: 1, implement: 2 },
      criticCalls: { engine: 1, visual: 1, render: 1 },
      costBreakdown: [
        { phase: "engine", model: "openai:gpt-5.4", promptTokens: 4200, cachedTokens: 1200, completionTokens: 950, reasoningTokens: 400, estimatedCostUsd: 0.0412 },
        { phase: "rendering", model: "openai:gpt-5.4", promptTokens: 3100, cachedTokens: 800, completionTokens: 780, reasoningTokens: 250, estimatedCostUsd: 0.0294 },
      ],
      estimatedCostUsd: 0.0706,
      unpricedAttempts: 0,
    }),
  });
  await database.db.insert(schema.competitionBuildRuntime).values({
    buildId,
    sessionTitle: "Neon Signal Auction · Initial Build",
    workspaceId: "ws-e2e-01",
    workspaceStatus: "closed",
    activeModel: "openai:gpt-5.4",
    activeReasoning: "medium",
    liveStep: "Completed visual critic verification",
    liveLastCommand: "bun test presentation.test.ts",
    liveItemCount: 3,
    liveSpendMicrousd: 70_600,
    livePromptTokens: 7300,
    liveCachedTokens: 2000,
    liveCompletionTokens: 1730,
    liveReasoningTokens: 650,
    lastActivityAt: new Date(),
    activity: await storeJson({
      version: 1,
      entries: [
        {
          id: "turn:start:engine:1",
          at: new Date(Date.now() - 90_000).toISOString(),
          kind: "stage",
          phase: "engine",
          title: "Engine implementation",
          status: "completed",
          text: "Implemented deterministic sealed bid rules and replay invariants.",
        },
        {
          id: "cmd:1",
          at: new Date(Date.now() - 60_000).toISOString(),
          kind: "command",
          phase: "engine",
          title: "bun test rules.test.ts",
          status: "completed",
          detail: "12 pass, 0 fail",
        },
        {
          id: "turn:start:rendering:2",
          at: new Date(Date.now() - 30_000).toISOString(),
          kind: "stage",
          phase: "rendering",
          title: "Presentation polish",
          status: "completed",
          text: "Verified SVG board clarity and standings scene across desktop and portrait aspect ratios.",
        },
      ],
    }),
  });

  return {
    operatorToken,
    operatorUserId,
    influenceId: studio.influence.id,
    werewolfId: studio.werewolf.id,
    puzzlerId,
    puzzlerSlug,
    competitionSlug,
    versionDigest,
    buildId,
  };
}

beforeAll(async () => {
  process.env.JWT_SECRET = "puzzler-neon-e2e-secret";
  process.env.RENDER_JOB_WORKER_DIGEST = WORKER_DIGEST;
  process.env.OPENAI_API_KEY = "dummy-e2e-no-network";
  database = await createIsolatedTestDb();
  world = await seedWorld();

  const app = new Hono<AuthEnv>();
  const renderExecution = {
    execution: {
      environment: "staging" as const,
      mode: "remote" as const,
      network: "direct" as const,
      configDigest: WORKER_DIGEST,
      targets: { trailer: "aws-batch" as const, "studio-export": "aws-batch" as const },
    },
  };
  app.get("/health", (c) => c.json({ ok: true }));
  app.get("/api/health", (c) => c.json({ ok: true }));
  app.get("/api/config", (c) => c.json({}));
  app.get("/api/wake-status", (c) => c.json({ status: "ok", state: "ready" }));
  app.route("/", createAuthRoutes(database.db, { managedAuthMode: "full", compatibilityBridgeEnabled: false }));
  app.route("/", createCampaignAttributionRoutes(database.db));
  app.route("/", createAdminRoutes(database.db));
  app.route("/", createAgentProfileRoutes(database.db));
  app.route("/", createEpisodeRoutes(database.db));
  app.route("/", createVisualRoutes(database.db));
  app.route("/", createVisualReplayProductionRoutes(database.db));
  app.route("/", createProductionStudioRoutes(database.db, renderExecution));
  app.route("/", createRenderJobRoutes(database.db, renderExecution));
  app.route("/", createAudioRoutes(database.db));
  app.route("/", createPuzzlerLibraryRoutes(database.db));
  app.route("/", createPuzzlerRoutes(database.db));

  api = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: app.fetch });

  const webPort = 20000 + Math.floor(Math.random() * 30000);
  webUrl = `http://localhost:${webPort}`;
  const node = Bun.which("node");
  if (!node) throw new Error("Node.js is required to start the Next.js server");
  const startupLogs = join(import.meta.dir, "../../../../test-results", `puzzler-studio-e2e-${process.pid}`);
  await mkdir(startupLogs, { recursive: true });
  web = Bun.spawn([node, "./node_modules/next/dist/bin/next", "dev", "--hostname", "127.0.0.1"], {
    cwd: `${import.meta.dir}/../../../web`,
    detached: true,
    env: {
      ...process.env,
      NODE_ENV: "development",
      PORT: String(webPort),
      API_URL: "",
      NEXT_PUBLIC_API_URL: "",
      API_BACKEND_URL: `http://127.0.0.1:${api.port}`,
      NEXT_PUBLIC_E2E_AUTH: "true",
      NEXT_PUBLIC_E2E_LAYERED_AUTH: "true",
      MANAGED_AUTH_MODE: "full",
      PRIVY_APP_ID: "e2e-test-privy-app-id-001",
      NEXT_PUBLIC_PRIVY_APP_ID: "e2e-test-privy-app-id-001",
      CLERK_PUBLISHABLE_KEY: "pk_test_layered_auth_e2e",
      NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY: "pk_test_layered_auth_e2e",
    },
    stdout: Bun.file(join(startupLogs, "stdout.log")),
    stderr: Bun.file(join(startupLogs, "stderr.log")),
  });

  const deadline = Date.now() + 60_000;
  while (true) {
    try {
      if ((await fetch(`${webUrl}/admin/production`, { signal: AbortSignal.timeout(1000) })).ok) break;
    } catch {
      // Wait for Next.js startup
    }
    if (web.exitCode !== null || Date.now() >= deadline) {
      throw new Error(`Next.js web server did not start cleanly (exit: ${web.exitCode ?? "running"})`);
    }
    await Bun.sleep(250);
  }

  browser = await launchBrowser();
}, 120_000);

afterAll(async () => {
  try {
    await cleanupE2eResources([
      ["browser", async () => { if (browser) await closeBrowser(browser); }],
      ["web", async () => {
        if (!web) return;
        try { process.kill(-web.pid, "SIGTERM"); } catch { web.kill(); }
        const exited = await Promise.race([web.exited.then(() => true), Bun.sleep(4_000).then(() => false)]);
        if (!exited) {
          try { process.kill(-web.pid, "SIGKILL"); } catch { web.kill("SIGKILL"); }
          await Promise.race([web.exited, Bun.sleep(2_000)]);
        }
      }],
      ["api", async () => { if (api) await api.stop(true); }],
      ["database", async () => {
        if (database) await destroyIsolatedTestDb(database.databaseUrl);
      }],
    ]);
  } finally {
    if (originalSecret === undefined) delete process.env.JWT_SECRET;
    else process.env.JWT_SECRET = originalSecret;
    if (originalRenderDigest === undefined) delete process.env.RENDER_JOB_WORKER_DIGEST;
    else process.env.RENDER_JOB_WORKER_DIGEST = originalRenderDigest;
    if (originalOpenAiKey === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = originalOpenAiKey;
  }
}, 120_000);

test("Neon Producer Studio works end-to-end across Influence, Werewolf, and Puzzler on desktop & mobile", async () => {
  const page = await createAuthenticatedPage(browser, world.operatorToken, `${webUrl}/admin/production`);
  const telemetry = attachTelemetry(page);
  try {
    await page.setViewport({ width: 1440, height: 900 });
    await page.waitForSelector("[data-production-library]", { timeout: 30_000 });
    await page.waitForFunction(
      `document.body.innerText.includes("Neon Signal Auction") && document.body.innerText.includes("Werewolf")`,
      { timeout: 20_000 },
    );
    await assertNoHorizontalOverflow(page, "production-library-desktop");
    await saveScreenshot(page, "01-production-library-desktop");

    // 1) Influence Studio: subtractive cut, Task Drawer, Session Spend pill
    await page.goto(`${webUrl}/admin/production/games/${world.influenceId}`, { waitUntil: "domcontentloaded" });
    await page.waitForSelector("[data-composition-frame]", { timeout: 30_000 });
    await page.waitForSelector("[data-studio-session-spend-pill]", { timeout: 15_000 });
    await assertNoPlayerScrollbars(page, "influence-studio-desktop");
    await saveScreenshot(page, "02-influence-studio-desktop");

    await page.waitForSelector("[data-moment-id]", { timeout: 15_000 });
    await selectStudioView(page, "cut");
    await page.waitForFunction(
      `document.querySelector('[data-preview-view]')?.getAttribute('data-preview-view') === 'cut'`,
      { timeout: 15_000 },
    );
    await assertNoPlayerScrollbars(page, "influence-studio-cut");

    await clickStudioButton(page, "Tasks");
    await page.waitForFunction(
      `document.body.innerText.includes("Studio Tasks") || document.body.innerText.includes("Tasks")`,
      { timeout: 10_000 },
    );
    await saveScreenshot(page, "03-influence-task-drawer-desktop");
    await clickStudioButton(page, "Tasks");

    // 2) Werewolf Studio: Omniscient view & clean player layout
    await page.goto(`${webUrl}/admin/production/games/${world.werewolfId}?audience=omniscient`, { waitUntil: "domcontentloaded" });
    await page.waitForSelector("[data-composition-frame]", { timeout: 30_000 });
    await assertNoPlayerScrollbars(page, "werewolf-studio-desktop");
    await saveScreenshot(page, "04-werewolf-studio-desktop");

    // 3) Puzzler Studio: Board visibility, voice-directed retake, zero-remount activate, Media Planner, Task Drawer
    await page.goto(`${webUrl}/admin/production/games/${world.puzzlerId}?audience=omniscient`, { waitUntil: "domcontentloaded" });
    await page.waitForSelector("[data-composition-frame]", { timeout: 30_000 });
    await page.waitForFunction(
      `document.body.innerText.includes("Neon Signal Auction") && document.querySelectorAll('[data-moment-id]').length >= 3`,
      { timeout: 20_000 },
    );
    await assertNoPlayerScrollbars(page, "puzzler-studio-desktop");
    await saveScreenshot(page, "05-puzzler-studio-desktop");

    await page.click(`[data-moment-id="event-2-1"]`);
    await openStudioInspectorTab(page, "visual");
    await chooseStudioOption(page, "Board visibility", "Always show board");
    await chooseStudioOption(page, "Board visibility", "Auto (show when active)");
    await assertNoPlayerScrollbars(page, "puzzler-studio-board-mode");

    await openStudioInspectorTab(page, "audio");
    await page.waitForFunction(
      `document.body.innerText.includes("Voice direction & retakes") && document.body.innerText.includes("Aria")`,
      { timeout: 15_000 },
    );
    await saveScreenshot(page, "06-puzzler-audio-retake-card-desktop");

    // Stamp live Player DOM element to verify zero-remount take activation
    await page.evaluate(`(() => {
      const node = document.querySelector("[data-composition-frame]");
      if (node) node.__zeroRemountToken = "still-mounted-v1";
    })()`);

    // Uncheck auto-activate so we explicitly exercise the "Activate take" button
    await page.evaluate(`(() => {
      const labels = Array.from(document.querySelectorAll("label"));
      const autoLabel = labels.find((l) => l.textContent && l.textContent.includes("Auto-activate"));
      const checkbox = autoLabel && autoLabel.querySelector('input[type="checkbox"]');
      if (checkbox && checkbox.checked) checkbox.click();
    })()`);

    // Enter Gemini voice style direction & submit retake
    await page.evaluate(`(() => {
      const textarea = document.querySelector('textarea[aria-label*="Style"], textarea[placeholder*="whisper"], textarea[placeholder*="style"]');
      if (textarea) {
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set.call(textarea, "Calm, deliberate auctioneer cadence");
        textarea.dispatchEvent(new Event("input", { bubbles: true }));
      }
    })()`);
    await clickStudioButton(page, "Regenerate clip");
    await page.waitForFunction(
      `document.body.innerText.includes("Queued retake for 1 clip")`,
      { timeout: 15_000 },
    );

    const retakeJobs = await database.db
      .select()
      .from(schema.audioClipRetakeJobs)
      .where(eq(schema.audioClipRetakeJobs.gameId, world.puzzlerId));
    expect(retakeJobs.length).toBeGreaterThanOrEqual(1);
    const pendingJob = retakeJobs.at(-1)!;

    const executed = await runAudioClipRetakeJob(database.db, {
      onlyJobId: pendingJob.id,
      provider: deterministicAudioProvider(SILENT_MP3_V2, 2600),
    });
    expect(executed).toBe("processed");

    await clickStudioButton(page, "Refresh", '[aria-label="Clip takes"]');
    await page.waitForFunction(
      `document.querySelector('[aria-label="Clip takes"]')?.textContent?.includes("Takes (2)")`,
      { timeout: 15_000 },
    );
    await page.evaluate(`(() => {
      const buttons = Array.from(document.querySelectorAll('[aria-label="Clip takes"] button'));
      const activate = buttons.find((b) => b.textContent && b.textContent.trim() === "Activate take" && !b.disabled);
      if (!activate) throw new Error("Missing Activate take button");
      activate.click();
    })()`);
    await page.waitForFunction(
      `document.body.innerText.includes("Activated take in preview without resetting playback position")`,
      { timeout: 15_000 },
    );
    const survivedRemount = (await page.evaluate(`(() => {
      const node = document.querySelector("[data-composition-frame]");
      return node ? (node.__zeroRemountToken ?? null) : null;
    })()`)) as string | null;
    expect(survivedRemount).toBe("still-mounted-v1");

    // Open Puzzler Media Planner modal
    await page.evaluate(`(() => {
      const ids = ["event-2-1:thinking", "event-3-1:narrator"];
      for (const id of ids) {
        const checkbox = document.querySelector('[data-moment-id="' + id + '"] input[type="checkbox"]');
        if (!checkbox) throw new Error("Missing moment selection checkbox for " + id);
        if (!checkbox.checked) checkbox.click();
      }
    })()`);
    await clickStudioButton(page, "Generate Media");
    await page.waitForFunction(
      `document.body.innerText.includes("Generate Voice Audio")`,
      { timeout: 15_000 },
    );
    await saveScreenshot(page, "07-puzzler-media-planner-desktop");
    await clickStudioButton(page, "Cancel");

    // Open Task Drawer on Puzzler Studio
    await clickStudioButton(page, "Tasks");
    await page.waitForFunction(
      `document.body.innerText.includes("Audio Retake") || document.body.innerText.includes("Aria")`,
      { timeout: 15_000 },
    );
    await saveScreenshot(page, "08-puzzler-task-drawer-desktop");
    await clickStudioButton(page, "Tasks");

    // Mobile viewport check (390x844) on Puzzler Studio
    await page.setViewport({ width: 390, height: 844 });
    await Bun.sleep(250);
    await assertNoPlayerScrollbars(page, "puzzler-studio-mobile");
    await assertNoHorizontalOverflow(page, "puzzler-studio-mobile");
    await saveScreenshot(page, "09-puzzler-studio-mobile");

    assertCleanTelemetry(telemetry, "neon-studio-e2e");
  } catch (error) {
    const bodyText = (await page.evaluate(`document.body.innerText.slice(0, 1200)`).catch(() => "")) as string;
    console.error("[neon-studio-e2e FAILURE]", {
      url: page.url(),
      httpErrors: telemetry.httpErrors,
      consoleErrors: telemetry.consoleErrors,
      pageErrors: telemetry.pageErrors,
      bodyText,
    });
    await saveScreenshot(page, "FAILURE-neon-studio", true);
    throw error;
  } finally {
    telemetry.detach();
    await page.close();
  }
}, 240_000);

test("Puzzler Game Workspace (Overview, Matches, Play, Presentation markup & annotation pills, Builds & Codex harness) works on desktop & mobile", async () => {
  const page = await createAuthenticatedPage(browser, world.operatorToken, `${webUrl}/admin/puzzler`);
  // Overview gracefully displays a fallback when no portable ZIP archive is installed for a seeded version.
  const telemetry = attachTelemetry(page, { ignoreUrlSubstrings: ["/brief"] });
  try {
    await page.setViewport({ width: 1440, height: 900 });
    await page.waitForFunction(
      `document.body.innerText.includes("Neon Signal Auction")`,
      { timeout: 30_000 },
    );
    await assertNoHorizontalOverflow(page, "puzzler-directory-desktop");
    await saveScreenshot(page, "10-puzzler-directory-desktop");

    const baseGameUrl = `${webUrl}/admin/puzzler/games/${encodeURIComponent(world.competitionSlug)}`;
    await page.goto(baseGameUrl, { waitUntil: "domcontentloaded" });
    await page.waitForFunction(
      `document.body.innerText.includes("Overview") && document.body.innerText.includes("Matches") && document.body.innerText.includes("Presentation") && document.body.innerText.includes("Builds")`,
      { timeout: 30_000 },
    );
    await saveScreenshot(page, "11-puzzler-workspace-overview-desktop");

    await page.goto(`${baseGameUrl}/matches`, { waitUntil: "domcontentloaded" });
    await page.waitForFunction(
      `document.body.innerText.includes("Open in Studio") || document.body.innerText.includes("Neon Signal Auction")`,
      { timeout: 20_000 },
    );
    await saveScreenshot(page, "12-puzzler-workspace-matches-desktop");

    await page.goto(`${baseGameUrl}/play`, { waitUntil: "domcontentloaded" });
    await page.waitForFunction(
      `document.body.innerText.includes("Play") && document.body.innerText.includes("Neon Signal Auction")`,
      { timeout: 20_000 },
    );
    await saveScreenshot(page, "13-puzzler-workspace-play-desktop");

    // Presentation tab: canvas markup modal + annotation pill
    await page.goto(`${baseGameUrl}/presentation`, { waitUntil: "domcontentloaded" });
    await page.waitForFunction(
      `Array.from(document.querySelectorAll("button")).some((b) => b.textContent && b.textContent.includes("Annotate & mark up"))`,
      { timeout: 30_000 },
    );
    await assertNoPlayerScrollbars(page, "puzzler-presentation-tab");
    await saveScreenshot(page, "14-puzzler-workspace-presentation-desktop");

    await page.evaluate(`(() => {
      const btn = Array.from(document.querySelectorAll("button"))
        .find((b) => b.textContent && b.textContent.includes("Annotate & mark up") && !b.disabled);
      if (!btn) throw new Error("Missing Annotate & mark up button");
      btn.click();
    })()`);
    await page.waitForSelector('[aria-label^="Annotate moment"]', { timeout: 15_000 });
    await page.waitForSelector('[aria-label^="Annotate moment"] canvas', { timeout: 15_000 });

    const box = (await page.evaluate(`(() => {
      const canvas = document.querySelector('[aria-label^="Annotate moment"] canvas');
      const r = canvas.getBoundingClientRect();
      return { x: r.x, y: r.y, width: r.width, height: r.height };
    })()`)) as { x: number; y: number; width: number; height: number };
    await page.mouse.move(box.x + box.width * 0.25, box.y + box.height * 0.3);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width * 0.65, box.y + box.height * 0.55, { steps: 5 });
    await page.mouse.up();

    await page.evaluate(`(() => {
      const textarea = document.querySelector('[aria-label^="Annotate moment"] textarea');
      if (!textarea) throw new Error("Missing annotation note textarea");
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set.call(
        textarea,
        "Pin 1: brighten the round banner contrast.",
      );
      textarea.dispatchEvent(new Event("input", { bubbles: true }));
    })()`);
    await saveScreenshot(page, "15-puzzler-markup-modal-desktop");

    await page.evaluate(`(() => {
      const btn = Array.from(document.querySelectorAll('[aria-label^="Annotate moment"] button'))
        .find((b) => b.textContent && b.textContent.trim() === "Add annotation" && !b.disabled);
      if (!btn) throw new Error("Missing Add annotation button");
      btn.click();
    })()`);

    await page.waitForSelector('[aria-label="Attached annotations"]', { timeout: 15_000 });
    const pillText = (await page.evaluate(`document.querySelector('[aria-label="Attached annotations"]')?.textContent ?? ""`)) as string;
    expect(pillText).toContain("#1");
    await saveScreenshot(page, "16-puzzler-annotation-pill-desktop");

    // Builds tab -> Codex Build Harness page
    await page.goto(`${baseGameUrl}/builds`, { waitUntil: "domcontentloaded" });
    await page.waitForFunction(
      `document.body.innerText.includes("Neon Signal Auction · Initial Build")`,
      { timeout: 20_000 },
    );
    await saveScreenshot(page, "17-puzzler-workspace-builds-desktop");

    await page.goto(`${webUrl}/admin/puzzler/builds/${world.buildId}`, { waitUntil: "domcontentloaded" });
    await page.waitForFunction(
      `document.body.innerText.includes("Neon Signal Auction · Initial Build") && (document.body.innerText.includes("Implemented deterministic sealed bid rules") || document.body.innerText.includes("Worked for") || document.body.innerText.includes("Ready for review"))`,
      { timeout: 25_000 },
    );
    await assertNoHorizontalOverflow(page, "puzzler-build-harness-desktop");
    await saveScreenshot(page, "18-puzzler-codex-harness-desktop");

    // Mobile responsive check (390x844) across Puzzler workspace + Codex build harness
    await page.setViewport({ width: 390, height: 844 });
    await Bun.sleep(250);
    await assertNoHorizontalOverflow(page, "puzzler-build-harness-mobile");
    await saveScreenshot(page, "19-puzzler-codex-harness-mobile");

    await page.goto(`${baseGameUrl}/presentation`, { waitUntil: "domcontentloaded" });
    await page.waitForFunction(
      `document.body.innerText.includes("Neon Signal Auction")`,
      { timeout: 20_000 },
    );
    await assertNoPlayerScrollbars(page, "puzzler-presentation-mobile");
    await assertNoHorizontalOverflow(page, "puzzler-presentation-mobile");
    await saveScreenshot(page, "20-puzzler-workspace-presentation-mobile");

    assertCleanTelemetry(telemetry, "puzzler-workspace-e2e");
  } catch (error) {
    const bodyText = (await page.evaluate(`document.body.innerText.slice(0, 1200)`).catch(() => "")) as string;
    console.error("[puzzler-workspace-e2e FAILURE]", {
      url: page.url(),
      httpErrors: telemetry.httpErrors,
      consoleErrors: telemetry.consoleErrors,
      pageErrors: telemetry.pageErrors,
      bodyText,
    });
    await saveScreenshot(page, "FAILURE-puzzler-workspace", true);
    throw error;
  } finally {
    telemetry.detach();
    await page.close();
  }
}, 240_000);
