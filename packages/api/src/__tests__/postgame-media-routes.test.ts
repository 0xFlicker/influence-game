import { hashAccountEmail } from "../lib/verified-email.js";
import { loadPayloads, storeFields } from "../services/payload-storage.js";
import { renderExecutionConfig } from "@influence/engine/render-execution-config";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Hono } from "hono";
import { eq } from "drizzle-orm";
import {
  createEdgeSmokeDuskEvents,
  EDGE_SMOKE_DUSK_EXPECTED,
  EDGE_SMOKE_DUSK_GAME_ID,
  EDGE_SMOKE_DUSK_PLAYERS,
  hashHouseHighlightsTrailerManifest,
  type InfluenceTrailerManifest,
} from "@influence/engine";
import type { DrizzleDB } from "../db/index.js";
import { schema } from "../db/index.js";
import { createPostgameMediaWorkerRoutes, postgameMediaPublicBaseUrl } from "../routes/postgame-media-worker.js";
import { createGameResultsRoutes } from "../routes/game-results.js";
import { createPublicSnapshotRoutes } from "../routes/public-snapshots.js";
import { createUploadRoutes } from "../routes/upload.js";
import {
  createMemoryPublicProjectionStore,
  PROJECTION_KEYS,
  refreshPublicProjectionsForTransition,
} from "../services/public-read-projections.js";
import { appendGameEvents } from "../services/game-events.js";
import { getAdminPostgameMedia, getPublicPostgameMedia } from "../services/postgame-media.js";
import { reconcilePostgameMediaForGame, requestPostgameMedia } from "../services/postgame-media-coordinator.js";
import { claimPostgameMedia, finalizePostgameMedia, heartbeatPostgameMedia } from "../services/postgame-media-worker.js";
import { insertGame, insertOwner, withRetrospective } from "./durable-run-test-utils.js";
import { setupTestDB } from "./test-utils.js";
import {createRenderJobRoutes} from "../routes/render-jobs.js";
import {cancelRenderJob,claimRenderJob,createRenderJob,outputTarget,queueRenderJob,renderExecutionToken,renderJob} from "../services/render-jobs.js";
import {dispatchRenderJobs} from "../services/render-job-dispatch.js";

describe("postgame media worker routes and leases", () => {
  let db: DrizzleDB;
  let uploadDir: string;
  let savedStorageBackend: string | undefined;
  let savedUploadDir: string | undefined;
  let savedJwtSecret: string | undefined;
  let savedPublicBaseUrl: string | undefined;

  beforeEach(async () => {
    db = await setupTestDB();
    uploadDir = await mkdtemp(path.join(tmpdir(), "postgame-media-routes-"));
    savedStorageBackend = process.env.INFLUENCE_STORAGE_BACKEND;
    savedUploadDir = process.env.INFLUENCE_LOCAL_UPLOAD_DIR;
    savedJwtSecret = process.env.JWT_SECRET;
    savedPublicBaseUrl = process.env.POSTGAME_MEDIA_PUBLIC_BASE_URL;
    process.env.INFLUENCE_STORAGE_BACKEND = "local";
    process.env.INFLUENCE_LOCAL_UPLOAD_DIR = uploadDir;
    process.env.JWT_SECRET = "postgame-media-route-test-secret";
    process.env.POSTGAME_MEDIA_WORKER_TOKEN = "current-worker-token";
    process.env.POSTGAME_MEDIA_WORKER_TOKEN_PREVIOUS = "previous-worker-token";
  });

  afterEach(async () => {
    restoreEnv("INFLUENCE_STORAGE_BACKEND", savedStorageBackend);
    restoreEnv("INFLUENCE_LOCAL_UPLOAD_DIR", savedUploadDir);
    restoreEnv("JWT_SECRET", savedJwtSecret);
    restoreEnv("POSTGAME_MEDIA_PUBLIC_BASE_URL", savedPublicBaseUrl);
    await rm(uploadDir, { recursive: true, force: true });
  });

  test("supports worker token rotation and never exposes persisted token hashes", async () => {
    const gameId = await insertQueuedMedia(db, "rotation");
    const app = new Hono();
    app.route("/", createPostgameMediaWorkerRoutes(db));

    const previous = await app.request("/api/internal/postgame-media/claim", {
      method: "POST",
      headers: { Authorization: "Bearer previous-worker-token" },
    });
    expect(previous.status).toBe(200);
    const claim = (await previous.json() as { claim: { leaseToken: string } }).claim;
    expect(claim.leaseToken).toBeTruthy();
    const denied = await app.request("/api/internal/postgame-media/claim", {
      method: "POST",
      headers: { Authorization: "Bearer wrong-worker-token" },
    });
    expect(denied.status).toBe(401);

    const [row] = await loadPayloads(db.select().from(schema.gamePostgameMedia)
      .where(eq(schema.gamePostgameMedia.gameId, gameId)));
    expect(row?.workerIdHash).toMatch(/^sha256:/);
    expect(row?.leaseTokenHash).toMatch(/^sha256:/);
    const combined = JSON.stringify([
      await getPublicPostgameMedia(db, gameId),
      await getAdminPostgameMedia(db, gameId),
    ]);
    expect(combined).not.toContain(row?.workerIdHash ?? "");
    expect(combined).not.toContain(row?.leaseTokenHash ?? "");
    expect(combined).not.toContain("previous-worker-token");
  });

  test("public trailer snapshot serves zero-DB S3 index, filters non-public/unsafe rows, and refreshes on hide", async () => {
    const publicGameId = await insertGame(db, { id: "public-trailer-index", slug: "public-trailer-index", status: "completed", config: { visibility: "public" } });
    const werewolfGameId = await insertGame(db, { id: "werewolf-trailer-index", slug: "werewolf-trailer-index", status: "completed", config: { visibility: "public" } });
    await db.update(schema.games).set({ gameKind: "werewolf" }).where(eq(schema.games.id, werewolfGameId));
    const unlistedGameId = await insertGame(db, { id: "unlisted-trailer-index", slug: "unlisted-trailer-index", status: "completed", config: { visibility: "unlisted" } });
    const activeGameId = await insertGame(db, { id: "active-trailer-index", slug: "active-trailer-index", status: "in_progress", config: { visibility: "public" } });
    const hiddenGameId = await insertGame(db, { id: "hidden-trailer-index", slug: "hidden-trailer-index", status: "completed", config: { visibility: "public" } });
    const pendingGameId = await insertGame(db, { id: "pending-trailer-index", slug: "pending-trailer-index", status: "completed", config: { visibility: "public" } });
    const protectedGameId = await insertGame(db, { id: "protected-trailer-index", slug: "protected-trailer-index", status: "completed", config: { visibility: "public" } });
    await db.update(schema.games).set({ hiddenAt: new Date().toISOString() }).where(eq(schema.games.id, hiddenGameId));
    await db.insert(schema.gameEpisodePresentations).values({
      gameId: publicGameId,
      title: "Bright Fox River",
      description: "Quiet alliances crack before nightfall.",
      status: "ready",
    });
    const publishedAt = "2026-11-29T12:34:56.000Z";
    const missingSnapshotPointer = {
      storage: "private-payload-v1" as const,
      key: `payloads/v1/json-gzip/${"f".repeat(64)}`,
      codec: "json-gzip" as const,
      sha256: "f".repeat(64),
      byteLength: 64,
      storedSha256: "e".repeat(64),
      storedByteLength: 48,
    };
    const published = (gameId: string) => ({
      gameId,
      mediaType: "house_highlights_trailer" as const,
      status: "ready" as const,
      renderInputSnapshot: missingSnapshotPointer,
      renderInputSnapshotHash: `sha256:${"f".repeat(64)}`,
      renderInputSnapshotVersion: 2,
      artifactVersion: "rv_published_fixture",
      rendererVersion: "remotion-v1",
      timingContractVersion: "house-highlights-trailer-timing-v1",
      musicAssetId: "golden-verdict-max",
      currentReadyRenderVersion: 1,
      currentReadyDurationMs: 19_800,
      currentReadyArtifactMetadata: artifactFixture(gameId, "rv_published_fixture"),
      currentReadyPublishedAt: publishedAt,
    });
    const protectedArtifacts = artifactFixture(protectedGameId, "rv_protected_fixture");
    protectedArtifacts.video.publicUrl += "?X-Amz-Signature=private";
    await db.insert(schema.gamePostgameMedia).values([
      published(publicGameId),
      published(werewolfGameId),
      published(unlistedGameId),
      published(activeGameId),
      published(hiddenGameId),
      { gameId: pendingGameId, mediaType: "house_highlights_trailer", status: "queued" },
      { ...published(protectedGameId), currentReadyArtifactMetadata: protectedArtifacts },
    ]);

    const store = createMemoryPublicProjectionStore();
    let wakeCalls = 0;
    const snapshotsApp = createPublicSnapshotRoutes(db, {
      store,
      ensureDatabaseReady: async () => {
        wakeCalls += 1;
        return "warm";
      },
    });

    // First read misses S3, wakes once, queries PostgreSQL without hydrating render snapshots, and caches.
    const first = await snapshotsApp.request("/api/public/snapshots/postgame-trailers");
    expect(first.status).toBe(200);
    expect(first.headers.get("x-house-projection")).toBe("miss");
    expect(first.headers.get("x-house-db-state")).toBe("warm");
    expect(wakeCalls).toBe(1);
    const etag = first.headers.get("etag");
    expect(etag).toBeTruthy();

    const body = await first.json() as {
      schemaVersion: number;
      trailers: Array<{ slug: string; gameKind: string; gameTitle: string; media: Record<string, unknown> }>;
    };
    expect(body.schemaVersion).toBe(1);
    expect(body.trailers.map((t) => ({ slug: t.slug, gameKind: t.gameKind, gameTitle: t.gameTitle }))).toEqual([
      { slug: "public-trailer-index", gameKind: "influence", gameTitle: "Bright Fox River" },
      { slug: "werewolf-trailer-index", gameKind: "werewolf", gameTitle: "werewolf-trailer-index" },
    ]);
    expect(body.trailers[0]?.media).toMatchObject({
      status: "ready",
      durationSeconds: 19.8,
      publishedAt,
      video: { contentType: "video/mp4" },
      poster: { contentType: "image/png" },
    });
    expect(body.trailers[0]?.media).not.toHaveProperty("captions");
    expect(body.trailers[0]?.media).not.toHaveProperty("manifest");

    // Second read hits S3 with zero DB wake and honors ETag 304.
    const second = await snapshotsApp.request("/api/public/snapshots/postgame-trailers");
    expect(second.status).toBe(200);
    expect(second.headers.get("x-house-projection")).toBe("hit");
    expect(second.headers.get("x-house-db-state")).toBe("bypassed");
    expect(wakeCalls).toBe(1);

    const notModified = await snapshotsApp.request("/api/public/snapshots/postgame-trailers", {
      headers: { "If-None-Match": etag! },
    });
    expect(notModified.status).toBe(304);
    expect(wakeCalls).toBe(1);

    // Hiding a game immediately refreshes the S3 trailer index snapshot.
    await db.update(schema.games).set({ hiddenAt: new Date().toISOString() }).where(eq(schema.games.id, publicGameId));
    await refreshPublicProjectionsForTransition(db, { kind: "game_hidden", gameId: publicGameId, gameSlug: "public-trailer-index" }, { store });
    const afterHide = await snapshotsApp.request("/api/public/snapshots/postgame-trailers");
    expect(afterHide.status).toBe(200);
    expect(afterHide.headers.get("x-house-projection")).toBe("hit");
    const afterHideBody = await afterHide.json() as { trailers: Array<{ slug: string }> };
    expect(afterHideBody.trailers.map((t) => t.slug)).toEqual(["werewolf-trailer-index"]);
  });

  test("postgame media route transparently rebuilds pre-upgrade cached media projections missing publishedAt", async () => {
    const gameId = await insertGame(db, { id: "legacy-media-cache", slug: "legacy-media-cache", status: "completed", config: { visibility: "public" } });
    const publishedAt = "2026-11-29T12:34:56.000Z";
    const artifacts = artifactFixture(gameId, "rv_legacy_cache");
    await db.insert(schema.gamePostgameMedia).values({
      gameId,
      mediaType: "house_highlights_trailer",
      status: "ready",
      currentReadyRenderVersion: 1,
      currentReadyDurationMs: 19_800,
      currentReadyArtifactMetadata: artifacts,
      currentReadyPublishedAt: publishedAt,
    });
    const store = createMemoryPublicProjectionStore();
    // Seed a legacy pre-upgrade S3 media projection without publishedAt.
    await store.put(PROJECTION_KEYS.completedGameView("legacy-media-cache", "media"), JSON.stringify({
      schemaVersion: 1,
      generatedAt: "2026-11-28T00:00:00.000Z",
      gameId,
      slug: "legacy-media-cache",
      gameKind: "influence",
      view: "media",
      payload: {
        schemaVersion: 1,
        mediaType: "house_highlights_trailer",
        status: "ready",
        renderVersion: 1,
        durationSeconds: 19.8,
        preview: artifacts.preview,
        video: { url: artifacts.video.publicUrl, contentType: "video/mp4", width: 1920, height: 1080 },
        poster: { url: artifacts.poster.publicUrl, contentType: "image/png", altText: artifacts.poster.altText },
        captions: { url: artifacts.captions.publicUrl, contentType: "text/vtt", language: "en", label: "English" },
        manifest: { url: artifacts.manifest.publicUrl, contentType: "application/json" },
      },
    }));

    const resultsApp = createGameResultsRoutes(db, { store });
    const rebuilt = await resultsApp.request("/api/games/legacy-media-cache/postgame/media");
    expect(rebuilt.status).toBe(200);
    expect(rebuilt.headers.get("x-house-projection")).toBe("miss");
    const rebuiltBody = await rebuilt.json() as { status: string; publishedAt?: string };
    expect(rebuiltBody.status).toBe("ready");
    expect(rebuiltBody.publishedAt).toBe(publishedAt);

    // Subsequent read hits the backfilled S3 cache with publishedAt intact.
    const cached = await resultsApp.request("/api/games/legacy-media-cache/postgame/media");
    expect(cached.status).toBe(200);
    expect(cached.headers.get("x-house-projection")).toBe("hit");
    expect((await cached.json() as { publishedAt?: string }).publishedAt).toBe(publishedAt);
  });

  test("assigned Batch trailer uses scoped authority and cancellation fences its bridge",async()=> {
    const saved=process.env.RENDER_JOB_SECRET;
    process.env.RENDER_JOB_SECRET="batch-trailer-test-secret-32-characters";
    try {
      const gameId=await insertQueuedMedia(db,"batch-assigned");
      const digest=`sha256:${"a".repeat(64)}`;
      const job=await createRenderJob(db,{gameId,userId:null,requestKey:"batch-assigned",rendererDigest:digest,
        input:{version:1,workload:"trailer",gameId,renderVersion:1}});
      await queueRenderJob(db,job.id);
      expect(await claimPostgameMedia(db,"old-polling-worker")).toBeNull();
      const app=createRenderJobRoutes(db),token=renderExecutionToken(job.id,job.executionId);
      const post=(operation:string,body:unknown,bearer=token)=>app.request(`/api/internal/renders/${job.id}/${operation}`,{
        method:"POST",headers:{Authorization:`Bearer ${bearer}`,"Content-Type":"application/json"},body:JSON.stringify(body)});
      expect((await post("claim",{workerId:"batch-one",rendererDigest:digest,executionId:job.executionId},"current-worker-token")).status).toBe(401);
      const response=await post("claim",{workerId:"batch-one",rendererDigest:digest,executionId:job.executionId});
      expect(response.status).toBe(200);
      const claim=await response.json() as {leaseToken:string;trailer:{gameId:string;attemptNumber:number;leaseToken:string}};
      expect(claim.trailer.gameId).toBe(gameId);
      const lease={attemptNumber:claim.trailer.attemptNumber,leaseToken:claim.trailer.leaseToken};
      expect((await post("trailer/heartbeat",lease)).status).toBe(200);
      await expect(outputTarget(db,job.id,claim.leaseToken,"e".repeat(64),100)).rejects.toThrow();
      await cancelRenderJob(db,job.id);
      expect((await post("trailer/heartbeat",lease)).status).toBe(409);
      const [media]=await db.select().from(schema.gamePostgameMedia).where(eq(schema.gamePostgameMedia.gameId,gameId));
      expect(media?.failureCategory).toBe("cancelled");
    } finally {restoreEnv("RENDER_JOB_SECRET",saved);}
  });

  test("publication repairs lost Batch completion even after lease expiry and matches the exact version",async()=> {
    const gameId=await insertQueuedMedia(db,"batch-published"),digest=`sha256:${"a".repeat(64)}`;
    const create=(version:number)=>createRenderJob(db,{gameId,userId:null,requestKey:`batch-published-${version}`,rendererDigest:digest,
      input:{version:1,workload:"trailer",gameId,renderVersion:version}});
    const job=await create(1);await queueRenderJob(db,job.id);
    const claim=await claimRenderJob(db,job.id,"batch-worker",digest,job.executionId);
    expect(claim.trailer).not.toBeNull();
    expect(await finalizePostgameMedia(db,finalizeFixture(gameId,claim.trailer!))).toEqual({ok:true});
    await db.update(schema.renderJobs).set({leaseExpiresAt:new Date(0).toISOString()}).where(eq(schema.renderJobs.id,job.id));
    const other=await create(2);
    await db.update(schema.renderJobs).set({state:"failed",failure:"worker_start_failed"}).where(eq(schema.renderJobs.id,other.id));
    await dispatchRenderJobs(db);
    expect(await renderJob(db,job.id)).toMatchObject({state:"succeeded",progress:100,failure:null});
    expect((await renderJob(db,other.id)).state).toBe("failed");
  });

  test("keeps worker upload routing separate from the public media origin", () => {
    expect(postgameMediaPublicBaseUrl("http://api:4000/internal", {})).toBe("http://api:4000");
    expect(postgameMediaPublicBaseUrl("http://api:4000/internal", {
      POSTGAME_MEDIA_PUBLIC_BASE_URL: "https://api.example.test",
    })).toBe("https://api.example.test");
    expect(() => postgameMediaPublicBaseUrl("http://api:4000/internal", {
      POSTGAME_MEDIA_PUBLIC_BASE_URL: "https://api.example.test/path",
    })).toThrow("HTTP(S) origin");
  });

  test("reconciles missing and retryable failed-enqueue rows idempotently into waiting inputs", async () => {
    const gameId = "postgame-media-reconcile";
    await insertGame(db, { id: gameId, slug: "reconcile", status: "completed", config: { maxRounds: 8 } });
    expect((await reconcilePostgameMediaForGame(db, gameId)).outcome).toBe("waiting_inputs");
    expect((await reconcilePostgameMediaForGame(db, gameId)).outcome).toBe("waiting_inputs");
    const rows = await loadPayloads(db.select().from(schema.gamePostgameMedia)
      .where(eq(schema.gamePostgameMedia.gameId, gameId)));
    expect(rows).toHaveLength(1);
    expect(rows[0]?.status).toBe("waiting_inputs");

    const manifest = manifestFixture(gameId);
    await db.update(schema.gamePostgameMedia).set(await storeFields({
      status: "failed",
      artifactVersion: "rv_retryable-enqueue",
      renderInputSnapshot: manifest,
      renderInputSnapshotHash: hashHouseHighlightsTrailerManifest(manifest),
      renderInputSnapshotVersion: manifest.schemaVersion,
      rendererVersion: "remotion-v1",
      timingContractVersion: manifest.timingContractVersion,
      musicAssetId: "golden-verdict-max",
      failureCategory: "enqueue",
      failureMessage: "temporary enqueue failure",
    }, {"renderInputSnapshot":"json-gzip"})).where(eq(schema.gamePostgameMedia.gameId, gameId));
    expect((await reconcilePostgameMediaForGame(db, gameId)).outcome).toBe("waiting_inputs");
    const [repaired] = await loadPayloads(db.select().from(schema.gamePostgameMedia)
      .where(eq(schema.gamePostgameMedia.gameId, gameId)));
    expect(repaired).toMatchObject({
      status: "waiting_inputs",
      renderInputSnapshot: null,
      artifactVersion: null,
      failureCategory: null,
    });
  });

  test("creates a trailer snapshot regardless of owner legal acceptance", async () => {
    const { gameId } = await insertOwnedCompletedMediaGame(db);

    expect((await reconcilePostgameMediaForGame(db, gameId)).outcome).toBe("queued");
    const [row] = await loadPayloads(db.select().from(schema.gamePostgameMedia)
      .where(eq(schema.gamePostgameMedia.gameId, gameId)));
    expect(row).toMatchObject({
      status: "queued",
    });
    expect(row?.renderInputSnapshot).not.toBeNull();
  });

  test("claims a queued trailer regardless of owner legal acceptance", async () => {
    const ownerUserId = "postgame-media-queued-owner";
    const gameId = await insertQueuedMedia(db, "queued-consent");
    await db.insert(schema.users).values({
      id: ownerUserId,
      legacyEmailHash: hashAccountEmail("queued-owner@test.example"),
    });
    await db.insert(schema.gamePlayers).values({
      id: "postgame-media-queued-player",
      gameId,
      userId: ownerUserId,
      persona: JSON.stringify({ name: "Queued Owner", personality: "Careful" }),
      agentConfig: JSON.stringify({ model: "test-model", temperature: 0 }),
    });

    expect(await claimPostgameMedia(db, "current-worker-token")).not.toBeNull();
  });

  test("records safe durable audit history for an admin backfill request", async () => {
    const actorUserId = "postgame-media-actor";
    const gameId = "postgame-media-audit";
    await db.insert(schema.users).values({ id: actorUserId, walletAddress: "0xpostgamemediaactor" });
    await insertGame(db, { id: gameId, slug: "media-audit", status: "completed", config: { maxRounds: 8 } });

    const result = await requestPostgameMedia(db, {
      gameId,
      actorUserId,
      action: "backfill",
      reason: "Retry after token=do-not-store",
      source: "admin_route",
    });
    expect(result.outcome).toBe("waiting_inputs");
    const [audit] = await db.select().from(schema.gamePostgameMediaAuditEvents)
      .where(eq(schema.gamePostgameMediaAuditEvents.gameId, gameId));
    expect(audit).toMatchObject({
      actorUserId,
      action: "backfill",
      outcome: "waiting_inputs",
      source: "admin_route",
      reason: "Retry after [redacted]",
    });
    expect(JSON.stringify(audit)).not.toContain("do-not-store");
  });

  test("requeues a stored waiting-music manifest after the score is restored", async () => {
    const actorUserId = "postgame-media-music-actor";
    const gameId = await insertQueuedMedia(db, "waiting-music-retry");
    await db.insert(schema.users).values({ id: actorUserId, walletAddress: "0xpostgamemediamusicactor" });
    await db.update(schema.gamePostgameMedia)
      .set({
        status: "waiting_music",
        attemptFinishedAt: new Date().toISOString(),
        diagnostics: { category: "waiting_music", requestedHouseCuts: "0", requestedPlayers: "2" },
      })
      .where(eq(schema.gamePostgameMedia.gameId, gameId));

    const result = await requestPostgameMedia(db, {
      gameId,
      actorUserId,
      action: "backfill",
      reason: "Prepared score restored",
      source: "admin_route",
    });

    expect(result).toMatchObject({
      outcome: "queued",
      previousRenderVersion: 1,
      currentRenderVersion: 2,
    });
    const [row] = await loadPayloads(db.select().from(schema.gamePostgameMedia)
      .where(eq(schema.gamePostgameMedia.gameId, gameId)));
    expect(row).toMatchObject({
      status: "queued",
      renderVersion: 2,
      attemptNumber: 2,
      diagnostics: null,
    });
    expect(row?.artifactVersion).not.toBe("rv_fixture-version");
  });

  test("requeues a stored waiting-music snapshot regardless of owner legal acceptance", async () => {
    const actorUserId = "postgame-media-consent-actor";
    const ownerUserId = "postgame-media-consent-owner";
    const gameId = await insertQueuedMedia(db, "waiting-music-consent");
    await db.insert(schema.users).values([
      { id: actorUserId, walletAddress: "0xpostgamemediaconsentactor" },
      { id: ownerUserId, walletAddress: "0xpostgamemediaconsentowner" },
    ]);
    await db.insert(schema.gamePlayers).values({
      id: "postgame-media-consent-player",
      gameId,
      userId: ownerUserId,
      persona: JSON.stringify({ name: "Consent Player", personality: "Careful" }),
      agentConfig: JSON.stringify({ model: "test-model", temperature: 0 }),
    });
    await db.update(schema.gamePostgameMedia)
      .set({ status: "waiting_music", attemptFinishedAt: new Date().toISOString() })
      .where(eq(schema.gamePostgameMedia.gameId, gameId));

    const result = await requestPostgameMedia(db, {
      gameId,
      actorUserId,
      action: "backfill",
      reason: "Prepared score restored",
      source: "admin_route",
    });

    expect(result.outcome).toBe("queued");
    const [row] = await loadPayloads(db.select().from(schema.gamePostgameMedia)
      .where(eq(schema.gamePostgameMedia.gameId, gameId)));
    expect(row).toMatchObject({
      status: "queued",
      renderVersion: 2,
      attemptNumber: 2,
    });
    expect(row?.artifactVersion).not.toBe("rv_fixture-version");
  });

  test("allows an unexpired lease to heartbeat and rejects it after expiry", async () => {
    const gameId = await insertQueuedMedia(db, "lease-validity");
    const now = new Date("2026-07-10T00:00:00.000Z");
    const claim = await claimPostgameMedia(db, "current-worker-token", now);
    expect(claim).not.toBeNull();
    const request = { gameId, attemptNumber: claim!.attemptNumber, leaseToken: claim!.leaseToken };
    expect(await heartbeatPostgameMedia(db, request, new Date(now.getTime() + 1_000))).toBe(true);

    await db.update(schema.gamePostgameMedia)
      .set({ leaseExpiresAt: new Date(now.getTime() - 1_000).toISOString() })
      .where(eq(schema.gamePostgameMedia.gameId, gameId));
    expect(await heartbeatPostgameMedia(db, request, new Date(now.getTime() + 2_000))).toBe(false);
  });

  test("atomically grants one claim, reclaims stale work, and rejects stale mutations", async () => {
    const gameId = await insertQueuedMedia(db, "claim-race");
    const now = new Date("2026-07-10T00:00:00.000Z");
    const claims = await Promise.all([
      claimPostgameMedia(db, "current-worker-token", now),
      claimPostgameMedia(db, "previous-worker-token", now),
    ]);
    const claim = claims.find((entry) => entry !== null);
    expect(claims.filter((entry) => entry !== null)).toHaveLength(1);

    const differentGameId = await insertQueuedMedia(db, "claim-during-worker-drain");
    const differentClaim = await claimPostgameMedia(db, "replacement-worker-token", new Date(now.getTime() + 1_000));
    expect(differentClaim?.gameId).toBe(differentGameId);

    await db.update(schema.gamePostgameMedia)
      .set({ leaseExpiresAt: new Date(now.getTime() - 1_000).toISOString() })
      .where(eq(schema.gamePostgameMedia.gameId, gameId));
    const reclaimed = await claimPostgameMedia(db, "previous-worker-token", new Date(now.getTime() + 2_000));
    expect(reclaimed?.attemptNumber).toBe((claim?.attemptNumber ?? 0) + 1);
    expect(reclaimed?.artifactVersion).not.toBe(claim?.artifactVersion);
    expect(await heartbeatPostgameMedia(db, {
      gameId,
      attemptNumber: claim!.attemptNumber,
      leaseToken: claim!.leaseToken,
    }, new Date(now.getTime() + 3_000))).toBe(false);
    expect(await finalizePostgameMedia(db, finalizeFixture(gameId, claim!), { now: new Date(now.getTime() + 3_000) }))
      .toEqual({ ok: false, error: "stale_or_invalid_lease" });
  });

  test("finalize enforces provenance and opaque storage prefix without replacing a ready version twice", async () => {
    const gameId = await insertQueuedMedia(db, "finalize");
    const claim = await claimPostgameMedia(db, "current-worker-token");
    expect(claim).not.toBeNull();
    const request = finalizeFixture(gameId, claim!);
    const wrongPrefix = await finalizePostgameMedia(db, {
      ...request,
      artifacts: artifactFixture(gameId, "wrong-version"),
    });
    expect(wrongPrefix).toEqual({ ok: false, error: "invalid_artifact_metadata" });
    const wrongProvenance = await finalizePostgameMedia(db, {
      ...request,
      renderInputSnapshotHash: "sha256:wrong",
    });
    expect(wrongProvenance).toEqual({ ok: false, error: "manifest_provenance_mismatch" });

    expect(await finalizePostgameMedia(db, request)).toEqual({ ok: true });
    expect(await finalizePostgameMedia(db, request)).toEqual({ ok: false, error: "stale_or_invalid_lease" });
    expect((await getPublicPostgameMedia(db, gameId)).status).toBe("ready");
  });

  test("issues lease-bound targets and publishes only after every uploaded object and safe metadata verify", async () => {
    process.env.POSTGAME_MEDIA_PUBLIC_BASE_URL = "https://public-api.example.test";
    const gameId = await insertQueuedMedia(db, "uploaded-bundle");
    const app = new Hono();
    app.route("/", createPostgameMediaWorkerRoutes(db));
    app.route("/", createUploadRoutes());

    const claimResponse = await app.request("/api/internal/postgame-media/claim", {
      method: "POST",
      headers: { Authorization: "Bearer current-worker-token" },
    });
    expect(claimResponse.status).toBe(200);
    const claim = (await claimResponse.json() as {
      claim: NonNullable<Awaited<ReturnType<typeof claimPostgameMedia>>> & {
        publicArtifacts: Array<{
          artifact: "video" | "poster" | "captions" | "metadata";
          objectKey: string;
          publicUrl: string;
        }>;
        storage: { provider: "local"; bucket: string };
      };
    }).claim;
    expect(claim.publicArtifacts.every(({ publicUrl }) => publicUrl.startsWith("https://public-api.example.test/"))).toBeTrue();

    const video = new Uint8Array([0, 0, 0, 1, 9]);
    const poster = new Uint8Array([137, 80, 78, 71]);
    const captions = new TextEncoder().encode("WEBVTT\n\n00:00.000 --> 00:01.000\nThe cast enters.\n");
    const publicUrl = (artifact: "video" | "poster" | "captions") =>
      claim.publicArtifacts.find((entry) => entry.artifact === artifact)!.publicUrl;
    const metadata = new TextEncoder().encode(JSON.stringify({
      schema: "influence.house-highlights.playback",
      version: 1,
      durationMs: 19_800,
      dimensions: { width: 1920, height: 1080 },
      title: "House Highlights",
      description: "The game, cut by The House.",
      videoUrl: publicUrl("video"),
      posterUrl: publicUrl("poster"),
      captionsUrl: publicUrl("captions"),
      renderVersion: claim.artifactVersion,
      contentHashes: {
        video: sha256(video),
        poster: sha256(poster),
        captions: sha256(captions),
      },
    }));
    const bodies = { video, poster, captions, metadata };
    const contentTypes = {
      video: "video/mp4",
      poster: "image/png",
      captions: "text/vtt",
      metadata: "application/json",
    } as const;
    const declarations = Object.entries(bodies).map(([artifact, body]) => ({
      artifact,
      contentType: contentTypes[artifact as keyof typeof contentTypes],
      byteLength: body.byteLength,
      sha256: sha256(body),
    }));
    const targetResponse = await app.request(`/api/internal/postgame-media/${gameId}/upload-targets`, {
      method: "POST",
      headers: {
        Authorization: "Bearer current-worker-token",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        attemptNumber: claim.attemptNumber,
        leaseToken: claim.leaseToken,
        artifacts: declarations,
      }),
    });
    expect(targetResponse.status).toBe(200);
    const targets = (await targetResponse.json() as {
      targets: Array<{
        artifact: keyof typeof bodies;
        objectKey: string;
        publicUrl: string;
        contentType: string;
        byteLength: number;
        sha256: string;
        uploadUrl: string;
        uploadHeaders: Record<string, string>;
      }>;
    }).targets;
    expect(targets.every(({ publicUrl }) => publicUrl.startsWith("https://public-api.example.test/"))).toBeTrue();
    expect(targets.every(({ uploadUrl }) => uploadUrl.startsWith("http://localhost/"))).toBeTrue();
    const target = (artifact: keyof typeof bodies) =>
      targets.find((entry) => entry.artifact === artifact)!;
    const finalizePayload = {
      attemptNumber: claim.attemptNumber,
      leaseToken: claim.leaseToken,
      renderDurationMs: 19_800,
      ...claim.provenance,
      artifacts: {
        preview: { title: "House Highlights", description: "The game, cut by The House." },
        video: { ...artifactFields(target("video")), width: 1920, height: 1080 },
        poster: { ...artifactFields(target("poster")), altText: "House Highlights trailer preview" },
        captions: { ...artifactFields(target("captions")), language: "en", label: "English" },
        manifest: artifactFields(target("metadata")),
        storage: claim.storage,
      },
    };
    const prematureFinalize = await app.request(`/api/internal/postgame-media/${gameId}/finalize`, {
      method: "POST",
      headers: {
        Authorization: "Bearer current-worker-token",
        "Content-Type": "application/json",
      },
      body: JSON.stringify(finalizePayload),
    });
    expect(prematureFinalize.status).toBe(409);
    expect(await prematureFinalize.json()).toEqual({
      ok: false,
      error: "artifact_verification_failed",
    });

    for (const target of targets) {
      const upload = await app.request(target.uploadUrl, {
        method: "PUT",
        headers: target.uploadHeaders,
        body: bodies[target.artifact],
      });
      expect(upload.status).toBe(204);
    }

    const finalize = await app.request(`/api/internal/postgame-media/${gameId}/finalize`, {
      method: "POST",
      headers: {
        Authorization: "Bearer current-worker-token",
        "Content-Type": "application/json",
      },
      body: JSON.stringify(finalizePayload),
    });
    expect(finalize.status).toBe(200);
    expect(await finalize.json()).toEqual({ ok: true });
    expect((await getPublicPostgameMedia(db, gameId)).status).toBe("ready");
  });
});

async function insertOwnedCompletedMediaGame(
  db: DrizzleDB,
): Promise<{ gameId: string; ownerIds: [string, string] }> {
  const directOwnerId = "postgame-media-direct-owner";
  const profileOwnerId = "postgame-media-profile-owner";
  const profileId = "postgame-media-owned-profile";
  await db.insert(schema.users).values([
    { id: directOwnerId, legacyEmailHash: hashAccountEmail("direct-owner@test.example") },
    { id: profileOwnerId, legacyEmailHash: hashAccountEmail("profile-owner@test.example") },
  ]);
  await db.insert(schema.agentProfiles).values({
    id: profileId,
    userId: profileOwnerId,
    name: "Consent Fixture Agent",
    personality: "Precise and patient.",
  });
  const gameId = await insertGame(db, {
    id: EDGE_SMOKE_DUSK_GAME_ID,
    slug: EDGE_SMOKE_DUSK_EXPECTED.slug,
    status: "completed",
    config: {
      maxRounds: EDGE_SMOKE_DUSK_EXPECTED.roundsPlayed,
      visibility: "public",
    },
  });
  await db.insert(schema.gamePlayers).values(Object.values(EDGE_SMOKE_DUSK_PLAYERS).map((player) => ({
    id: player.id,
    gameId,
    userId: player.id === EDGE_SMOKE_DUSK_PLAYERS.lilith.id ? directOwnerId : null,
    agentProfileId: player.id === EDGE_SMOKE_DUSK_PLAYERS.shadowtech.id ? profileId : null,
    persona: JSON.stringify({
      name: player.name,
      personality: `${player.name} fixture persona`,
      personaKey: "strategic",
    }),
    agentConfig: JSON.stringify({ model: "test-model", temperature: 0 }),
  })));
  await db.insert(schema.gameResults).values({
    id: crypto.randomUUID(),
    gameId,
    winnerId: EDGE_SMOKE_DUSK_EXPECTED.winnerId,
    roundsPlayed: EDGE_SMOKE_DUSK_EXPECTED.roundsPlayed,
    tokenUsage: JSON.stringify({ promptTokens: 0, completionTokens: 0, totalTokens: 0, estimatedCost: 0 }),
    finishedAt: "2026-07-01T00:00:00.000Z",
  });
  const ownerEpoch = await insertOwner(db, gameId);
  await appendGameEvents(db, {
    gameId,
    ownerEpoch,
    events: withRetrospective(createEdgeSmokeDuskEvents(gameId)),
  });
  return { gameId, ownerIds: [directOwnerId, profileOwnerId] };
}

async function insertQueuedMedia(db: DrizzleDB, suffix: string): Promise<string> {
  const gameId = `postgame-media-${suffix}`;
  await insertGame(db, { id: gameId, slug: suffix, status: "completed", config: { maxRounds: 8 } });
  const manifest = manifestFixture(gameId);
  await db.insert(schema.gamePostgameMedia).values(await storeFields({
    gameId,
    mediaType: "house_highlights_trailer",
    status: "queued",
    renderVersion: 1,
    artifactVersion: "rv_fixture-version",
    attemptNumber: 1,
    renderInputSnapshot: manifest,
    renderInputSnapshotHash: hashHouseHighlightsTrailerManifest(manifest),
    renderInputSnapshotVersion: 2,
    rendererVersion: "remotion-v1",
    timingContractVersion: manifest.timingContractVersion,
    musicAssetId: "golden-verdict-max",
  }, {"renderInputSnapshot":"json-gzip"}));
  return gameId;
}

function finalizeFixture(gameId: string, claim: NonNullable<Awaited<ReturnType<typeof claimPostgameMedia>>>) {
  return {
    gameId,
    attemptNumber: claim.attemptNumber,
    leaseToken: claim.leaseToken,
    renderDurationMs: 19_800,
    ...claim.provenance,
    artifacts: artifactFixture(gameId, claim.artifactVersion),
  };
}

function artifactFixture(gameId: string, artifactVersion: string) {
  const root = `postgame-media/house-highlights-trailers/${gameId}/${artifactVersion}`;
  const url = `https://media.example.test/${root}`;
  const digest = "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
  return {
    preview: { title: "House Highlights", description: "The game, cut by The House." },
    video: { publicUrl: `${url}/trailer.mp4`, objectKey: `${root}/trailer.mp4`, contentType: "video/mp4", byteLength: 10, sha256: digest, width: 1920, height: 1080 },
    poster: { publicUrl: `${url}/poster.png`, objectKey: `${root}/poster.png`, contentType: "image/png", byteLength: 10, sha256: digest, altText: "Trailer poster" },
    captions: { publicUrl: `${url}/captions.vtt`, objectKey: `${root}/captions.vtt`, contentType: "text/vtt", byteLength: 10, sha256: digest, language: "en", label: "English" },
    manifest: { publicUrl: `${url}/metadata.json`, objectKey: `${root}/metadata.json`, contentType: "application/json", byteLength: 10, sha256: digest },
    storage: { provider: "s3", bucket: "public-media" },
  };
}

function manifestFixture(gameId: string): InfluenceTrailerManifest {
  const winner = { id: "winner", name: "Mira Solari", initials: "MS", avatarUrl: "/avatars/personas/strategic.png", placement: 1, status: "winner" as const };
  const runnerUp = { id: "runner-up", name: "Orion Vale", initials: "OV", avatarUrl: "/avatars/personas/honest.png", placement: 2, status: "finalist" as const };
  return {
    schemaVersion: 2, kind: "influence",
    mediaType: "house_highlights_trailer",
    timingContractVersion: "house-highlights-trailer-timing-v1",
    game: { id: gameId, slug: "fixture", status: "completed" },
    frameRate: 30,
    width: 1920,
    height: 1080,
    cast: [winner, runnerUp],
    scenelets: [],
    finalVote: { finalists: [winner, runnerUp], groups: [{ finalist: winner, votes: 4, jurors: [runnerUp] }, { finalist: runnerUp, votes: 3, jurors: [winner] }], voteLabel: "4-3", winner },
    playerResults: [{ agent: winner, placementLabel: "1st", tags: ["Winner"] }],
    cueSheet: { schemaVersion: 1, timingContractVersion: "house-highlights-trailer-timing-v1", frameRate: 30, totalFrames: 474, totalDurationSeconds: 15.8, segments: [], markers: { finalVoteRevealSeconds: 5, winnerRevealSeconds: 10 } },
  };
}

function sha256(bytes: Uint8Array): string {
  return `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
}

function artifactFields(target: {
  objectKey: string;
  publicUrl: string;
  contentType: string;
  byteLength: number;
  sha256: string;
}) {
  return {
    objectKey: target.objectKey,
    publicUrl: target.publicUrl,
    contentType: target.contentType,
    byteLength: target.byteLength,
    sha256: target.sha256,
  };
}

function restoreEnv(key: string, value: string | undefined): void {
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
}

describe("on-demand renderer admission and durable wakes", () => {
  let db: DrizzleDB;
  const digest = `sha256:${"a".repeat(64)}`;
  const identity = { generation: "release-one", workerDigest: digest, workerInstanceId: "task-one" };
  const execution = { ...renderExecutionConfig({}), mode: "remote" as const, environment: "staging" as const };
  const env = { POSTGAME_MEDIA_WAKE_URL: "https://wake.example.test/", POSTGAME_MEDIA_WAKE_SECRET: "test-wake-key", POSTGAME_MEDIA_WAKE_ENVIRONMENT: "prod" };
  beforeEach(async () => { db = await setupTestDB(); });

  test("wake creation is atomic, covers requeue and avoids lease-heartbeat notifications", async () => {
    const gameId = await insertQueuedMedia(db, "atomic-wake");
    const wakes = () => db.select().from(schema.postgameMediaWakeOutbox);
    expect(await wakes()).toHaveLength(1);
    await expect(db.transaction(async tx => {
      await tx.update(schema.gamePostgameMedia).set({ attemptNumber: 2 }).where(eq(schema.gamePostgameMedia.gameId, gameId));
      throw new Error("abort enqueue");
    })).rejects.toThrow("abort enqueue");
    expect(await wakes()).toHaveLength(1);
    await db.update(schema.gamePostgameMedia).set({ status: "waiting_music" }).where(eq(schema.gamePostgameMedia.gameId, gameId));
    await db.update(schema.gamePostgameMedia).set({ status: "queued" }).where(eq(schema.gamePostgameMedia.gameId, gameId));
    expect(await wakes()).toHaveLength(2);
    const claim = await claimPostgameMedia(db, "worker");
    expect(claim).not.toBeNull();
    await heartbeatPostgameMedia(db, { gameId, attemptNumber: claim!.attemptNumber, leaseToken: claim!.leaseToken });
    expect(await wakes()).toHaveLength(2);
  });

  test("drain fences new claims while admitted leases can renew; rollback needs a fresh epoch", async () => {
    const { mutateRenderRelease, claimRemotePostgameMedia, rendererControl } = await import("../services/postgame-media-execution.js");
    await insertQueuedMedia(db, "drain-lease");
    expect(await mutateRenderRelease(db, { operation: "accept", generation: identity.generation, workerDigest: digest, previousGeneration: null })).toBe(true);
    expect((await claimRemotePostgameMedia(db, "worker", { ...identity, workerDigest: `sha256:${"b".repeat(64)}` })).admitted).toBe(false);
    const result = await claimRemotePostgameMedia(db, "worker", identity);
    expect(result.claim).not.toBeNull();
    expect(await mutateRenderRelease(db, { operation: "drain", generation: identity.generation, workerDigest: digest, previousGeneration: identity.generation })).toBe(true);
    expect((await rendererControl(db, identity)).admitted).toBe(false);
    expect((await claimRemotePostgameMedia(db, "worker", identity)).admitted).toBe(false);
    const claim = result.claim!;
    expect(await heartbeatPostgameMedia(db, { gameId: claim.gameId, attemptNumber: claim.attemptNumber, leaseToken: claim.leaseToken })).toBe(true);
    expect(await finalizePostgameMedia(db, finalizeFixture(claim.gameId, claim))).toEqual({ ok: true });
    expect(await mutateRenderRelease(db, { operation: "accept", generation: identity.generation, workerDigest: digest, previousGeneration: identity.generation })).toBe(false);
    expect(await mutateRenderRelease(db, { operation: "accept", generation: "rollback-new-epoch", workerDigest: digest, previousGeneration: identity.generation })).toBe(true);
    expect((await rendererControl(db, identity)).admitted).toBe(false);
    expect(await mutateRenderRelease(db, { operation: "accept", generation: identity.generation, workerDigest: digest, previousGeneration: "rollback-new-epoch" })).toBe(false);
  });

  test("remote to local requires drain, no leases, fresh epoch and fences stale API mode", async () => {
    const { mutateRenderRelease, claimRemotePostgameMedia, claimLocalPostgameMedia, getRenderRelease } = await import("../services/postgame-media-execution.js");
    await insertQueuedMedia(db, "mode-handoff");
    const accept = { operation: "accept" as const, generation: identity.generation, workerDigest: digest, previousGeneration: null };
    expect(await mutateRenderRelease(db, accept)).toBe(true);
    expect((await claimLocalPostgameMedia(db, "old-local")).admitted).toBe(false);
    const lease = (await claimRemotePostgameMedia(db, "worker", identity)).claim!;
    const local = { operation: "accept-local" as const, generation: "fresh-local", workerDigest: digest, previousGeneration: identity.generation };
    expect(await mutateRenderRelease(db, local)).toBe(false);
    await mutateRenderRelease(db, { ...accept, operation: "drain", previousGeneration: identity.generation });
    expect(await mutateRenderRelease(db, local)).toBe(false);
    await finalizePostgameMedia(db, finalizeFixture(lease.gameId, lease));
    expect(await mutateRenderRelease(db, local)).toBe(true);
    expect((await getRenderRelease(db)).mode).toBe("local");
    expect((await claimRemotePostgameMedia(db, "worker", identity)).admitted).toBe(false);
    expect((await claimLocalPostgameMedia(db, "new-local")).admitted).toBe(true);
    expect(await mutateRenderRelease(db, { ...accept, previousGeneration: "fresh-local" })).toBe(false);
  });

  test("candidate configuration mismatch cannot mutate or drain accepted renderer ownership", async () => {
    const { mutateRenderRelease, getRenderRelease } = await import("../services/postgame-media-execution.js");
    await mutateRenderRelease(db, { operation: "accept", generation: identity.generation, workerDigest: digest, previousGeneration: null });
    const saved = process.env.POSTGAME_MEDIA_CONTROL_TOKEN;
    process.env.POSTGAME_MEDIA_CONTROL_TOKEN = "release-test";
    try {
      const app = createPostgameMediaWorkerRoutes(db, { execution });
      const post = (body: unknown) => app.request("/api/internal/postgame-media/release", { method: "POST", headers: { Authorization: "Bearer release-test", "Content-Type": "application/json" }, body: JSON.stringify(body) });
      expect((await post({ operation: "drain", generation: identity.generation, workerDigest: digest, previousGeneration: identity.generation, configDigest: `sha256:${"f".repeat(64)}` })).status).toBe(409);
      expect((await getRenderRelease(db)).draining).toBe(false);
      expect((await post({ operation: "accept-local", generation: "bad-local", workerDigest: digest, previousGeneration: identity.generation, configDigest: execution.configDigest })).status).toBe(409);
      const read = await app.request("/api/internal/postgame-media/release", { headers: { Authorization: "Bearer release-test" } });
      expect((await read.json() as { execution: unknown }).execution).toEqual(execution);
    } finally { restoreEnv("POSTGAME_MEDIA_CONTROL_TOKEN", saved); }
  });

  test("same-mode replacement is fenced by drain and zero active leases", async () => {
    const { mutateRenderRelease, claimRemotePostgameMedia } = await import("../services/postgame-media-execution.js");
    await insertQueuedMedia(db, "same-mode-replace");
    const first = { operation: "accept" as const, generation: identity.generation, workerDigest: digest, previousGeneration: null };
    await mutateRenderRelease(db, first);
    const next = { ...first, generation: "release-two", previousGeneration: identity.generation };
    expect(await mutateRenderRelease(db, next)).toBe(false);
    const lease = (await claimRemotePostgameMedia(db, "worker", identity)).claim!;
    await mutateRenderRelease(db, { ...first, operation: "drain", previousGeneration: identity.generation });
    expect(await mutateRenderRelease(db, next)).toBe(false);
    await finalizePostgameMedia(db, finalizeFixture(lease.gameId, lease));
    expect(await mutateRenderRelease(db, next)).toBe(true);
  });

  test("a drain holding the release row lock wins against an in-flight claim", async () => {
    const { mutateRenderRelease, claimRemotePostgameMedia } = await import("../services/postgame-media-execution.js");
    await insertQueuedMedia(db, "drain-race");
    await mutateRenderRelease(db, { operation: "accept", generation: identity.generation, workerDigest: digest, previousGeneration: null });
    let claim: ReturnType<typeof claimRemotePostgameMedia> | undefined;
    await db.transaction(async tx => {
      await tx.select().from(schema.postgameMediaRenderRelease).where(eq(schema.postgameMediaRenderRelease.id, 1)).for("update");
      claim = claimRemotePostgameMedia(db, "worker", identity);
      await tx.update(schema.postgameMediaRenderRelease).set({ draining: true }).where(eq(schema.postgameMediaRenderRelease.id, 1));
    });
    expect((await claim!).admitted).toBe(false);
  });

  test("wake delivery retries the durable ID and repairs enqueue-at-exit or expired-lease loss", async () => {
    const { dispatchRenderWakes, signedRenderWake } = await import("../services/postgame-media-execution.js");
    const gameId = await insertQueuedMedia(db, "wake-retry");
    const payloads: string[] = [];
    const send = (ok: boolean) => (async (_input, init) => {
      const body = String(init?.body);
      payloads.push(body);
      const headers = new Headers(init?.headers);
      expect(headers.get("X-Render-Signature")).toBe(signedRenderWake(body, env.POSTGAME_MEDIA_WAKE_SECRET, headers.get("X-Render-Timestamp")!)["X-Render-Signature"]);
      return new Response(null, { status: ok ? 202 : 503 });
    }) as typeof fetch;
    await expect(dispatchRenderWakes(db, { env, execution, fetch: send(false) })).rejects.toThrow("503");
    await dispatchRenderWakes(db, { env, execution, fetch: send(true) });
    expect(payloads[0]).toBe(payloads[1]);
    // Task may have claimed null and decided to exit before this requeue.
    await db.update(schema.gamePostgameMedia).set({ status: "claimed", leaseExpiresAt: new Date(0).toISOString() }).where(eq(schema.gamePostgameMedia.gameId, gameId));
    expect(await dispatchRenderWakes(db, { env, execution, fetch: send(true) })).toBe(1);
    await db.update(schema.gamePostgameMedia).set({ status: "failed" }).where(eq(schema.gamePostgameMedia.gameId, gameId));
    expect(await dispatchRenderWakes(db, { env, execution, fetch: send(true) })).toBe(0);
    expect(await dispatchRenderWakes(db, { env: {} })).toBe(0);
  });

  test("release-control credentials cannot be substituted with renderer credentials", async () => {
    const saved = { mode: process.env.POSTGAME_MEDIA_EXECUTION_MODE, control: process.env.POSTGAME_MEDIA_CONTROL_TOKEN, worker: process.env.POSTGAME_MEDIA_WORKER_TOKEN };
    process.env.POSTGAME_MEDIA_EXECUTION_MODE = "remote";
    process.env.POSTGAME_MEDIA_CONTROL_TOKEN = "separate-release-token";
    process.env.POSTGAME_MEDIA_WORKER_TOKEN = "render-only-token";
    try {
      const app = createPostgameMediaWorkerRoutes(db, { execution });
      const request = (token: string) => app.request("/api/internal/postgame-media/release", { method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }, body: JSON.stringify({ operation: "accept", generation: identity.generation, workerDigest: digest, previousGeneration: null, configDigest: execution.configDigest }) });
      expect((await request("render-only-token")).status).toBe(401);
      expect((await request("separate-release-token")).status).toBe(200);
      const control = await app.request("/api/internal/postgame-media/control", { method: "POST", headers: { Authorization: "Bearer render-only-token" } });
      expect(await control.json()).toEqual({ admitted: false, generation: identity.generation, draining: false });
    } finally {
      restoreEnv("POSTGAME_MEDIA_EXECUTION_MODE", saved.mode);
      restoreEnv("POSTGAME_MEDIA_CONTROL_TOKEN", saved.control);
      restoreEnv("POSTGAME_MEDIA_WORKER_TOKEN", saved.worker);
    }
  });
});
