import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import sharp from "sharp";
import { DEFAULT_MODEL_CATALOG_ID } from "@influence/engine";
import { completedWerewolfResultsFixture } from "@influence/engine/fixtures/werewolf-results";
import { schema, type DrizzleDB } from "../db/index.js";
import { seedRBAC } from "../db/rbac-seed.js";
import { hashAccountEmail } from "../lib/verified-email.js";
import { createSessionToken } from "../middleware/auth.js";
import { DATABASE_STATE_HEADER, DATABASE_WAKING_ERROR_CODE } from "../middleware/database-wake.js";
import { createAdminAccountRoutes } from "../routes/admin-accounts.js";
import { createChampionshipRoutes } from "../routes/championships.js";
import { createProfileRoutes } from "../routes/profile.js";
import { createPublicPlayerRoutes } from "../routes/public-players.js";
import { PROJECTION_HEADER } from "../lib/public-projection-http.js";
import { requireAuth } from "../middleware/auth.js";
import { Hono } from "hono";
import { deleteAccount } from "../services/account-deletion.js";
import { draftImageHash, publishContentImages, storeAgentDraftImage } from "../services/agent-draft-images.js";
import { archiveOwnedAgentProfile, restoreArchivedAgentProfile } from "../services/agent-profile-lifecycle.js";
import { createOwnedAgentProfile, updateOwnedAgentProfile } from "../services/agent-profile-management.js";
import { SCREENING_POLICY_VERSION } from "../services/agent-screening-policy.js";
import { publishScreenedAgent } from "../services/agent-screening-publication.js";
import { executeAsyncJob, parseAsyncJobEnvelope } from "../services/async-job-runner.js";
import { createAwardDefinition, grantAward } from "../services/awards.js";
import { correctChampionshipResult } from "../services/championship-corrections.js";
import { storeJson } from "../services/payload-storage.js";
import {
  flushPendingCloudDispatches,
  setCloudJobTransportForTests,
} from "../services/cloud-job-dispatcher.js";
import {
  claimModerationReview,
  decideModerationReview,
  previewModerationDecision,
  reopenModerationReview,
} from "../services/moderation-intake.js";
import {
  assertPublicAgentArtworkSourceSnapshot,
  assertPublicAgentProfileSnapshot,
  assertPublicPlayerHandlePointer,
  assertPublicPlayerProfileSnapshot,
  backfillPublicAgentArtworkSourceInStore,
  PROJECTION_KEYS,
  createMemoryPublicProjectionStore,
  flushPendingPublicProjectionRefreshes,
  readPublicAgentProfileSnapshot,
  readPublicPlayerProfileSnapshot,
  refreshPublicProjectionsBestEffort,
  refreshPublicProjectionsForTransition,
  setPublicProjectionStoreForTests,
  type MemoryPublicProjectionStore,
  type PublicProjectionStore,
} from "../services/public-read-projections.js";
import { setupTestDB } from "./test-utils.js";

const PUBLIC_GAME_CONFIG = JSON.stringify({
  visibility: "public",
  providerManifest: [{ catalogId: DEFAULT_MODEL_CATALOG_ID }],
});

const UNLISTED_GAME_CONFIG = JSON.stringify({
  visibility: "unlisted",
  providerManifest: [{ catalogId: DEFAULT_MODEL_CATALOG_ID }],
});

let db: DrizzleDB;
let store: MemoryPublicProjectionStore;

beforeEach(async () => {
  db = await setupTestDB();
  store = createMemoryPublicProjectionStore();
  setPublicProjectionStoreForTests(store);
});

afterEach(async () => {
  await flushPendingPublicProjectionRefreshes();
  setPublicProjectionStoreForTests(null);
});

function throwingDbProxy(): DrizzleDB {
  return new Proxy({} as DrizzleDB, {
    get(_target, prop) {
      throw new Error(`Database must not be touched on projection hit (accessed ${String(prop)})`);
    },
  });
}

async function seedPublicUserAndAgent(options: {
  handle?: string;
  displayName?: string;
  agentName?: string;
  avatarUrl?: string | null;
  fullBodyReferenceUrl?: string | null;
} = {}) {
  const userId = randomUUID();
  const publicId = randomUUID();
  const agentId = randomUUID();
  const handle = options.handle ?? "architect-zero";
  const displayName = options.displayName ?? "Architect Zero";
  const agentName = options.agentName ?? "Cipher Vance";
  const avatarUrl =
    options.avatarUrl === undefined ? "/avatars/personas/strategic.png" : options.avatarUrl;
  const fullBodyReferenceUrl =
    options.fullBodyReferenceUrl === undefined
      ? "/avatars/personas/full-body-v1/strategic.webp"
      : options.fullBodyReferenceUrl;

  const walletAddress = `0x${userId.replace(/-/g, "").padEnd(40, "a").slice(0, 40)}`;
  await db.insert(schema.users).values({
    id: userId,
    publicId,
    handle,
    displayName,
    legacyEmailHash: hashAccountEmail(`PRIVATE_OWNER_EMAIL_${userId}@example.test`),
    walletAddress,
  });

  await db.insert(schema.agentProfiles).values({
    id: agentId,
    userId,
    name: agentName,
    personaKey: "strategic",
    personality: "PRIVATE_PERSONALITY_PROMPT",
    backstory: "PRIVATE_BACKSTORY_TEXT",
    strategyStyle: "PRIVATE_INFLUENCE_STRATEGY",
    werewolfStrategyStyle: "PRIVATE_WEREWOLF_STRATEGY",
    performanceInstructions: "PRIVATE_PERFORMANCE_NOTES",
    visualDesign: "PRIVATE_VISUAL_DESIGN",
    avatarUrl,
    fullBodyReferenceUrl,
  });

  return { userId, publicId, handle, displayName, agentId, agentName };
}

async function insertInfluenceGame(
  ownerId: string,
  agentId: string,
  slug: string,
  options: { visibility?: "public" | "unlisted"; hiddenAt?: string | null; endedAt?: string } = {},
) {
  const gameId = randomUUID();
  await db.insert(schema.games).values({
    id: gameId,
    slug,
    status: "completed",
    endedAt: options.endedAt ?? "2026-12-01T10:00:00.000Z",
    hiddenAt: options.hiddenAt ?? null,
    config: options.visibility === "unlisted" ? UNLISTED_GAME_CONFIG : PUBLIC_GAME_CONFIG,
  });
  await db.insert(schema.gamePlayers).values({
    id: randomUUID(),
    gameId,
    userId: ownerId,
    agentProfileId: agentId,
    persona: JSON.stringify({ name: "Frozen Seat", personality: "PRIVATE_SEAT_PROMPT" }),
    agentConfig: "{}",
  });
  return gameId;
}

async function insertWerewolfGame(
  agentId: string,
  otherAgentId: string,
  slug: string,
  options: { visibility?: "public" | "unlisted"; hiddenAt?: string | null } = {},
) {
  const gameId = randomUUID();
  const events = await completedWerewolfResultsFixture("village", gameId);
  const start = events[0];
  const finish = events.find((e) => e.type === "werewolf.completed");
  if (start?.type !== "werewolf.started" || !finish) {
    throw new Error("Invalid werewolf fixture");
  }
  const winner = start.payload.players.find((p) => finish.payload.winnerIds.includes(p.id));
  if (!winner) throw new Error("No werewolf winner in fixture");
  for (const player of start.payload.players) {
    player.agentProfileId = player === winner ? agentId : otherAgentId;
  }
  await db.insert(schema.games).values({
    id: gameId,
    slug,
    gameKind: "werewolf",
    status: "completed",
    endedAt: "2026-12-02T10:00:00.000Z",
    hiddenAt: options.hiddenAt ?? null,
    config: options.visibility === "unlisted" ? UNLISTED_GAME_CONFIG : PUBLIC_GAME_CONFIG,
  });
  await db.insert(schema.werewolfEvents).values(
    events.map((event) => ({ gameId, sequence: event.sequence, event })),
  );
  return gameId;
}

describe("public agent & player profile read projections", () => {
  test("serves agent profile, card, artwork, and player profile (by UUID and handle) with 0 DB queries on hit, without leaking private fields", async () => {
    const seeded = await seedPublicUserAndAgent();
    const draftBytes = await sharp({
      create: { width: 2, height: 2, channels: 3, background: "#112233" },
    }).png().toBuffer();
    const draftUrl = await storeAgentDraftImage(db, seeded.userId, draftBytes);

    // Seed public, unlisted, and hidden Influence games + an award with private evidence.
    await insertInfluenceGame(seeded.userId, seeded.agentId, "public-profile-game");
    await insertInfluenceGame(seeded.userId, seeded.agentId, "unlisted-secret-game", {
      visibility: "unlisted",
    });
    await insertInfluenceGame(seeded.userId, seeded.agentId, "hidden-secret-game", {
      hiddenAt: "2026-12-02T00:00:00.000Z",
    });
    await grantAward(db, {
      definitionCode: "season-0-agent-participant",
      recipient: { type: "agent", id: seeded.agentId },
      actorId: seeded.userId,
      sourceKey: "profile-proj-award",
      evidence: { secret: "PRIVATE_AWARD_EVIDENCE" },
      reason: "PRIVATE_AWARD_REASON",
      requestId: randomUUID(),
    });

    let wakeCalls = 0;
    const ensureDatabaseReady = async () => {
      wakeCalls += 1;
      return "woken" as const;
    };

    const playerRoutes = createPublicPlayerRoutes(db, { store, ensureDatabaseReady });

    // 1. Cold misses wake DB and backfill S3 keyed by stable public ID (plus handle pointer).
    const missAgent = await playerRoutes.request(`http://localhost/api/public/agents/${seeded.agentId}`);
    expect(missAgent.status).toBe(200);
    expect(missAgent.headers.get("Cache-Control")).toBe("no-store");
    expect(missAgent.headers.get(PROJECTION_HEADER)).toBe("miss");
    expect(missAgent.headers.get(DATABASE_STATE_HEADER)).toBe("woken");
    expect(wakeCalls).toBe(1);

    const missPlayer = await playerRoutes.request(`http://localhost/api/players/${seeded.handle}`);
    expect(missPlayer.status).toBe(200);
    expect(missPlayer.headers.get("Cache-Control")).toBe("no-store");
    expect(missPlayer.headers.get(PROJECTION_HEADER)).toBe("miss");
    expect(missPlayer.headers.get(DATABASE_STATE_HEADER)).toBe("woken");
    expect(wakeCalls).toBe(2);

    // Confirm canonical stable-ID S3 keys exist.
    const agentKey = PROJECTION_KEYS.agentProfileById(seeded.agentId);
    const artKey = PROJECTION_KEYS.agentArtworkById(seeded.agentId);
    const playerKey = PROJECTION_KEYS.playerProfileByPublicId(seeded.publicId);
    const handleKey = PROJECTION_KEYS.playerHandlePointer(seeded.handle);
    expect(store.keys()).toContain(agentKey);
    expect(store.keys()).toContain(artKey);
    expect(store.keys()).toContain(playerKey);
    expect(store.keys()).toContain(handleKey);

    // 2. Inspect raw stored JSON in S3: zero private strategy, owner-only fields, or hidden/unlisted games.
    const rawAgentSnap = (await store.get(agentKey))!.body;
    const rawPlayerSnap = (await store.get(playerKey))!.body;
    const rawHandleSnap = (await store.get(handleKey))!.body;
    const rawArtSnap = (await store.get(artKey))!.body;

    const forbiddenPattern =
      /PRIVATE_|unlisted-secret-game|hidden-secret-game|strategyStyle|werewolfStrategyStyle|personality|backstory|performanceInstructions|visualDesign|portraitCrop|headPosition|modelPreference|voiceId|legacyEmailHash|walletAddress/;
    expect(rawAgentSnap).not.toMatch(forbiddenPattern);
    expect(rawAgentSnap).not.toContain(seeded.userId);
    expect(rawAgentSnap).not.toContain(`0x${seeded.userId.replace(/-/g, "").slice(0, 12)}`);
    expect(rawAgentSnap).not.toContain("/avatars/personas/full-body-v1/strategic.webp");
    expect(rawPlayerSnap).not.toMatch(forbiddenPattern);
    expect(rawPlayerSnap).not.toContain(seeded.userId);
    expect(rawPlayerSnap).not.toContain(`0x${seeded.userId.replace(/-/g, "").slice(0, 12)}`);
    expect(rawHandleSnap).not.toContain(seeded.userId);
    expect(rawArtSnap).not.toContain(draftUrl);
    expect(rawArtSnap).not.toContain(seeded.userId);

    // 3. Swap DB to throwing proxy and verify EVERY ordinary profile view executes 0 DB queries and 0 wakes.
    const wakeBeforeHits = wakeCalls;
    const zeroDbPlayerRoutes = createPublicPlayerRoutes(throwingDbProxy(), {
      store,
      ensureDatabaseReady,
    });

    const hitAgent = await zeroDbPlayerRoutes.request(
      `http://localhost/api/public/agents/${seeded.agentId}?game=influence`,
    );
    expect(hitAgent.status).toBe(200);
    expect(hitAgent.headers.get("Cache-Control")).toBe("no-store");
    expect(hitAgent.headers.get(PROJECTION_HEADER)).toBe("hit");
    expect(hitAgent.headers.get(DATABASE_STATE_HEADER)).toBe("bypassed");
    const hitAgentBody = (await hitAgent.json()) as {
      status: string;
      profile: { name: string; recentResults: Array<{ gameSlug: string }> };
    };
    expect(hitAgentBody.profile.name).toBe(seeded.agentName);
    expect(hitAgentBody.profile.recentResults.map((r) => r.gameSlug)).toEqual(["public-profile-game"]);

    const hitCard = await zeroDbPlayerRoutes.request(
      `http://localhost/api/public/agents/${seeded.agentId}/card`,
    );
    expect(hitCard.status).toBe(200);
    expect(hitCard.headers.get(PROJECTION_HEADER)).toBe("hit");
    expect(hitCard.headers.get(DATABASE_STATE_HEADER)).toBe("bypassed");
    expect(await hitCard.json()).toMatchObject({
      schemaVersion: 1,
      status: "found",
      profile: {
        name: seeded.agentName,
        profileHref: `/agents/${seeded.agentId}`,
      },
    });

    const hitPortrait = await zeroDbPlayerRoutes.request(
      `http://localhost/api/public/agents/${seeded.agentId}/art?kind=portrait`,
    );
    expect(hitPortrait.status).toBe(200);
    expect(hitPortrait.headers.get("Content-Type")).toBe("image/png");
    expect(hitPortrait.headers.get("Cache-Control")).toBe("private, no-store");
    expect(hitPortrait.headers.get(PROJECTION_HEADER)).toBe("hit");
    expect(hitPortrait.headers.get(DATABASE_STATE_HEADER)).toBe("bypassed");
    expect((await hitPortrait.arrayBuffer()).byteLength).toBeGreaterThan(0);

    const hitFullBody = await zeroDbPlayerRoutes.request(
      `http://localhost/api/public/agents/${seeded.agentId}/art?kind=full-body`,
    );
    expect(hitFullBody.status).toBe(200);
    expect(hitFullBody.headers.get("Content-Type")).toBe("image/webp");
    expect(hitFullBody.headers.get(PROJECTION_HEADER)).toBe("hit");
    expect(hitFullBody.headers.get(DATABASE_STATE_HEADER)).toBe("bypassed");

    // Missing transparent derivative returns 404 from S3 artwork source without waking DB.
    const hitMissingBody = await zeroDbPlayerRoutes.request(
      `http://localhost/api/public/agents/${seeded.agentId}/art?kind=body`,
    );
    expect(hitMissingBody.status).toBe(404);
    expect(hitMissingBody.headers.get(PROJECTION_HEADER)).toBe("hit");
    expect(hitMissingBody.headers.get(DATABASE_STATE_HEADER)).toBe("bypassed");

    const hitPlayerByUuid = await zeroDbPlayerRoutes.request(
      `http://localhost/api/players/${seeded.publicId}?game=all`,
    );
    expect(hitPlayerByUuid.status).toBe(200);
    expect(hitPlayerByUuid.headers.get(PROJECTION_HEADER)).toBe("hit");
    expect(hitPlayerByUuid.headers.get(DATABASE_STATE_HEADER)).toBe("bypassed");

    const hitPlayerByHandle = await zeroDbPlayerRoutes.request(
      `http://localhost/api/players/${seeded.handle.toUpperCase()}?game=influence`,
    );
    expect(hitPlayerByHandle.status).toBe(200);
    expect(hitPlayerByHandle.headers.get(PROJECTION_HEADER)).toBe("hit");
    expect(hitPlayerByHandle.headers.get(DATABASE_STATE_HEADER)).toBe("bypassed");

    const hitAgentWerewolf = await zeroDbPlayerRoutes.request(
      `http://localhost/api/public/agents/${seeded.agentId}?game=werewolf`,
    );
    expect(hitAgentWerewolf.status).toBe(200);
    expect(hitAgentWerewolf.headers.get("Cache-Control")).toBe("no-store");
    expect(hitAgentWerewolf.headers.get(PROJECTION_HEADER)).toBe("hit");
    expect(hitAgentWerewolf.headers.get(DATABASE_STATE_HEADER)).toBe("bypassed");
    expect(((await hitAgentWerewolf.json()) as { profile: { recentResults: unknown[] } }).profile.recentResults).toEqual([]);

    const hitPlayerAll = await zeroDbPlayerRoutes.request(
      `http://localhost/api/players/${seeded.handle}?game=all`,
    );
    expect(hitPlayerAll.status).toBe(200);
    expect(hitPlayerAll.headers.get("Cache-Control")).toBe("no-store");
    expect(hitPlayerAll.headers.get(PROJECTION_HEADER)).toBe("hit");
    expect(hitPlayerAll.headers.get(DATABASE_STATE_HEADER)).toBe("bypassed");

    // 4. Invalid identifiers reject before touching S3 or DB, and absent valid IDs never pollute S3.
    const invalidAgent = await zeroDbPlayerRoutes.request("http://localhost/api/public/agents/bad.id!");
    expect(invalidAgent.status).toBe(404);
    expect(invalidAgent.headers.get(DATABASE_STATE_HEADER)).toBe("bypassed");

    const invalidPlayer = await zeroDbPlayerRoutes.request("http://localhost/api/players/not..a..handle");
    expect(invalidPlayer.status).toBe(404);
    expect(invalidPlayer.headers.get(DATABASE_STATE_HEADER)).toBe("bypassed");

    expect(wakeCalls).toBe(wakeBeforeHits);

    const absentId = randomUUID();
    const absentRes = await playerRoutes.request(`http://localhost/api/public/agents/${absentId}`);
    expect(absentRes.status).toBe(404);
    expect(absentRes.headers.get("Cache-Control")).toBe("no-store");
    expect(store.keys()).not.toContain(PROJECTION_KEYS.agentProfileById(absentId));

    // 5. Runtime closed-object allowlist validators reject injected private fields and draft URLs.
    const parsedAgent = JSON.parse(rawAgentSnap) as Record<string, unknown>;
    expect(() =>
      assertPublicAgentProfileSnapshot({
        ...parsedAgent,
        profile: { ...(parsedAgent.profile as Record<string, unknown>), strategyStyle: "LEAK" },
      }),
    ).toThrow(/must contain exactly/i);

    const parsedPlayer = JSON.parse(rawPlayerSnap) as Record<string, unknown>;
    expect(() =>
      assertPublicPlayerProfileSnapshot({
        ...parsedPlayer,
        userId: seeded.userId,
      }),
    ).toThrow(/must contain exactly/i);

    const parsedHandle = JSON.parse(rawHandleSnap) as Record<string, unknown>;
    expect(() =>
      assertPublicPlayerHandlePointer({ ...parsedHandle, email: "leak@example.test" }),
    ).toThrow(/must contain exactly/i);

    const parsedArt = JSON.parse(rawArtSnap) as Record<string, unknown>;
    expect(() =>
      assertPublicAgentArtworkSourceSnapshot({ ...parsedArt, fullBodyUrl: draftUrl }),
    ).toThrow(/draft/i);

    // Tampered S3 object with an extra private field is rejected on read and rebuilt cleanly from DB.
    await store.put(
      agentKey,
      JSON.stringify({
        ...parsedAgent,
        profile: { ...(parsedAgent.profile as Record<string, unknown>), personality: "INJECTED_LEAK" },
      }),
    );
    const healed = await playerRoutes.request(`http://localhost/api/public/agents/${seeded.agentId}`);
    expect(healed.status).toBe(200);
    expect(healed.headers.get(PROJECTION_HEADER)).toBe("miss");
    expect(await healed.text()).not.toContain("INJECTED_LEAK");
  });

  test("returns structured 503 database_waking on transient DB wake failure during profile cache miss", async () => {
    let invalidated = 0;
    const routes = createPublicPlayerRoutes(db, {
      store,
      ensureDatabaseReady: async () => {
        throw Object.assign(new Error("the database system is starting up"), { code: "57P03" });
      },
      onDatabaseWakeFailure: () => {
        invalidated += 1;
      },
    });

    const agentRes = await routes.request(`http://localhost/api/public/agents/${randomUUID()}`);
    expect(agentRes.status).toBe(503);
    expect(agentRes.headers.get(DATABASE_STATE_HEADER)).toBe("waking");
    expect(await agentRes.json()).toMatchObject({ code: DATABASE_WAKING_ERROR_CODE, retryable: true });

    const playerRes = await routes.request(`http://localhost/api/players/${randomUUID()}`);
    expect(playerRes.status).toBe(503);
    expect(await playerRes.json()).toMatchObject({ code: DATABASE_WAKING_ERROR_CODE, retryable: true });

    const artRes = await routes.request(`http://localhost/api/public/agents/${randomUUID()}/art?kind=portrait`);
    expect(artRes.status).toBe(503);
    expect(await artRes.json()).toMatchObject({ code: DATABASE_WAKING_ERROR_CODE, retryable: true });
    expect(invalidated).toBe(3);
  });

  test("refreshes agent and player projections after Influence and Werewolf game completions and purges on game_hidden", async () => {
    const seeded = await seedPublicUserAndAgent();
    const other = await seedPublicUserAndAgent({
      handle: "rival-architect",
      displayName: "Rival Architect",
      agentName: "Rival Agent",
    });

    // Prime initial empty-history projections.
    const routes = createPublicPlayerRoutes(db, { store });
    const zeroDbRoutes = createPublicPlayerRoutes(throwingDbProxy(), { store });
    expect((await routes.request(`http://localhost/api/public/agents/${seeded.agentId}`)).status).toBe(200);
    expect((await routes.request(`http://localhost/api/players/${seeded.publicId}`)).status).toBe(200);

    // Complete an Influence game -> refresh via game_completed.
    const infGameId = await insertInfluenceGame(seeded.userId, seeded.agentId, "completed-inf-game");
    await refreshPublicProjectionsForTransition(
      db,
      { kind: "game_completed", gameId: infGameId, gameSlug: "completed-inf-game" },
      { store },
    );

    const agentAfterInf = (await (
      await zeroDbRoutes.request(`http://localhost/api/public/agents/${seeded.agentId}?game=influence`)
    ).json()) as { profile: { recentResults: Array<{ gameSlug: string }> } };
    expect(agentAfterInf.profile.recentResults.map((r) => r.gameSlug)).toEqual(["completed-inf-game"]);

    const playerAfterInf = (await (
      await zeroDbRoutes.request(`http://localhost/api/players/${seeded.publicId}?game=influence`)
    ).json()) as { profile: { recentResults: Array<{ gameSlug: string }> } };
    expect(playerAfterInf.profile.recentResults.map((r) => r.gameSlug)).toEqual(["completed-inf-game"]);

    // Complete a Werewolf game -> refresh via game_completed updates Werewolf record for both agent and owner.
    const wolfGameId = await insertWerewolfGame(seeded.agentId, other.agentId, "completed-wolf-game");
    await refreshPublicProjectionsForTransition(
      db,
      { kind: "game_completed", gameId: wolfGameId, gameSlug: "completed-wolf-game" },
      { store },
    );

    const agentAfterWolf = (await (
      await zeroDbRoutes.request(`http://localhost/api/public/agents/${seeded.agentId}?game=werewolf`)
    ).json()) as {
      profile: {
        werewolfRecord: { wins: number; losses: number; draws: number };
        recentResults: Array<{ gameSlug: string }>;
      };
    };
    expect(agentAfterWolf.profile.werewolfRecord).toEqual({ wins: 1, losses: 0, draws: 0 });
    expect(agentAfterWolf.profile.recentResults.map((r) => r.gameSlug)).toEqual(["completed-wolf-game"]);

    const playerAfterWolf = (await (
      await zeroDbRoutes.request(`http://localhost/api/players/${seeded.publicId}?game=werewolf`)
    ).json()) as {
      profile: {
        werewolfRecord: { wins: number; losses: number; draws: number };
        recentResults: Array<{ gameSlug: string }>;
      };
    };
    expect(playerAfterWolf.profile.werewolfRecord).toEqual({ wins: 1, losses: 0, draws: 0 });
    expect(playerAfterWolf.profile.recentResults.map((r) => r.gameSlug)).toEqual(["completed-wolf-game"]);

    // Hide the Werewolf game -> projections immediately drop it.
    await db
      .update(schema.games)
      .set({ hiddenAt: "2026-12-03T00:00:00.000Z" })
      .where(eq(schema.games.id, wolfGameId));
    await refreshPublicProjectionsForTransition(
      db,
      { kind: "game_hidden", gameId: wolfGameId, gameSlug: "completed-wolf-game" },
      { store },
    );

    const agentAfterHide = (await (
      await zeroDbRoutes.request(`http://localhost/api/public/agents/${seeded.agentId}?game=werewolf`)
    ).json()) as {
      profile: { werewolfRecord: { wins: number }; recentResults: unknown[] };
    };
    expect(agentAfterHide.profile.werewolfRecord.wins).toBe(0);
    expect(agentAfterHide.profile.recentResults).toEqual([]);
  });

  test("refreshes player, handle pointer, and owned agent snapshots on PATCH /api/profile and self-heals stale pointers", async () => {
    const prevJwt = process.env.JWT_SECRET;
    process.env.JWT_SECRET = prevJwt ?? "profile-projection-test-secret";
    try {
      const seeded = await seedPublicUserAndAgent({
        handle: "old-handle",
        displayName: "Old Name",
        agentName: "Handle Agent",
      });
      const publicRoutes = createPublicPlayerRoutes(db, { store });
      const zeroDbRoutes = createPublicPlayerRoutes(throwingDbProxy(), { store });
      const profileRoutes = createProfileRoutes(db, { moderatePublicIdentity: async () => ({ status: "allowed" }) });

      // Prime player + handle + owned agent snapshots.
      expect((await publicRoutes.request(`http://localhost/api/players/old-handle`)).status).toBe(200);
      expect((await publicRoutes.request(`http://localhost/api/public/agents/${seeded.agentId}`)).status).toBe(200);
      expect(store.keys()).toContain(PROJECTION_KEYS.playerHandlePointer("old-handle"));

      // Update displayName and rename handle via PATCH /api/profile.
      const token = await createSessionToken(seeded.userId, { roles: ["player"], permissions: [] });
      const patchRes = await profileRoutes.request("http://localhost/api/profile", {
        method: "PATCH",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ displayName: "New Architect", handle: "new-handle" }),
      });
      expect(patchRes.status).toBe(200);

      // Old handle pointer is removed immediately; new handle, UUID, and owned agent all update with 0 DB queries.
      expect(store.keys()).not.toContain(PROJECTION_KEYS.playerHandlePointer("old-handle"));
      expect(store.keys()).toContain(PROJECTION_KEYS.playerHandlePointer("new-handle"));

      const newHandleHit = await zeroDbRoutes.request("http://localhost/api/players/new-handle");
      expect(newHandleHit.status).toBe(200);
      expect(newHandleHit.headers.get(PROJECTION_HEADER)).toBe("hit");
      expect(await newHandleHit.json()).toMatchObject({
        status: "found",
        profile: {
          identity: {
            publicId: seeded.publicId,
            handle: "new-handle",
            displayName: "New Architect",
          },
        },
      });

      const ownedAgentHit = await zeroDbRoutes.request(
        `http://localhost/api/public/agents/${seeded.agentId}`,
      );
      expect(ownedAgentHit.status).toBe(200);
      expect(ownedAgentHit.headers.get(PROJECTION_HEADER)).toBe("hit");
      expect(await ownedAgentHit.json()).toMatchObject({
        profile: {
          owner: {
            publicId: seeded.publicId,
            handle: "new-handle",
            displayName: "New Architect",
          },
        },
      });

      // Plant a stale handle pointer manually and confirm reading it self-heals (deletes pointer + returns 404).
      await store.put(
        PROJECTION_KEYS.playerHandlePointer("ghost-handle"),
        JSON.stringify({
          schemaVersion: 1,
          generatedAt: new Date().toISOString(),
          handle: "ghost-handle",
          publicId: seeded.publicId,
        }),
      );
      const staleRes = await publicRoutes.request("http://localhost/api/players/ghost-handle");
      expect(staleRes.status).toBe(404);
      expect(store.keys()).not.toContain(PROJECTION_KEYS.playerHandlePointer("ghost-handle"));
    } finally {
      if (prevJwt === undefined) delete process.env.JWT_SECRET;
      else process.env.JWT_SECRET = prevJwt;
    }
  });

  test("refreshes projections on published agent create/update, AI screening publish, moderation reject/accept, archive/restore, and awards", async () => {
    const prevJwt = process.env.JWT_SECRET;
    process.env.JWT_SECRET = prevJwt ?? "profile-projection-mod-secret";
    try {
      await seedRBAC(db);
      const owner = await seedPublicUserAndAgent({ handle: "creator-one", displayName: "Creator One", agentName: "Seed Agent" });
      const moderatorId = randomUUID();
      await db.insert(schema.users).values({
        id: moderatorId,
        displayName: "Admin Mod",
        walletAddress: "0xmoderator00000000000000000000000000000001",
      });
      const [adminRole] = await db.select().from(schema.roles).where(eq(schema.roles.name, "admin"));
      await db.insert(schema.userRoles).values({
        userId: moderatorId,
        roleId: adminRole!.id,
        grantedBy: "test",
      });

      const publicRoutes = createPublicPlayerRoutes(db, { store });
      const zeroDbRoutes = createPublicPlayerRoutes(throwingDbProxy(), { store });

      // 1. Create a brand-new agent (starts in screening review, so stays unpublished & absent from S3),
      // then publish via AI screening -> immediately populates S3 snapshot + updates owner roster.
      const created = await createOwnedAgentProfile(
        db,
        { userId: owner.userId },
        {
          name: "Fresh Contender",
          personality: "PRIVATE_FRESH_PERSONALITY",
          personaKey: "strategic",
          avatarUrl: "/avatars/personas/strategic.png",
        },
      );
      const freshId = created.profile.id;
      const initialContentRevisionId = created.receipt.contentRevisionId!;
      if (created.receipt.publication !== "published") {
        expect(store.keys()).not.toContain(PROJECTION_KEYS.agentProfileById(freshId));
        await db
          .update(schema.agentScreenings)
          .set({ status: "completed", recommendation: "no_concern", finishedAt: new Date().toISOString() })
          .where(
            and(
              eq(schema.agentScreenings.contentRevisionId, initialContentRevisionId),
              eq(schema.agentScreenings.policyVersion, SCREENING_POLICY_VERSION),
            ),
          );
        const publishedInitial = await publishScreenedAgent(db, initialContentRevisionId);
        expect(publishedInitial?.profile.name).toBe("Fresh Contender");
      }
      expect(store.keys()).toContain(PROJECTION_KEYS.agentProfileById(freshId));

      const freshHit = await zeroDbRoutes.request(`http://localhost/api/public/agents/${freshId}`);
      expect(freshHit.status).toBe(200);
      expect(freshHit.headers.get(PROJECTION_HEADER)).toBe("hit");
      expect(((await freshHit.json()) as { profile: { name: string } }).profile.name).toBe("Fresh Contender");

      // 2. Update the agent (held/reviewing for screening) -> cached snapshot keeps published name, NOT unapproved draft.
      const heldUpdate = await updateOwnedAgentProfile(db, { userId: owner.userId }, freshId, {
        name: "Screened Contender",
      });
      expect(heldUpdate.receipt.publication).not.toBe("published");
      const heldRevisionId = heldUpdate.receipt.contentRevisionId!;
      const stillOldName = (await (
        await zeroDbRoutes.request(`http://localhost/api/public/agents/${freshId}`)
      ).json()) as { profile: { name: string } };
      expect(stillOldName.profile.name).toBe("Fresh Contender");

      // 3. Complete AI screening as no_concern and publish -> snapshot immediately updates to "Screened Contender".
      await db
        .update(schema.agentScreenings)
        .set({ status: "completed", recommendation: "no_concern", finishedAt: new Date().toISOString() })
        .where(
          and(
            eq(schema.agentScreenings.contentRevisionId, heldRevisionId),
            eq(schema.agentScreenings.policyVersion, SCREENING_POLICY_VERSION),
          ),
        );
      const published = await publishScreenedAgent(db, heldRevisionId);
      expect(published?.profile.name).toBe("Screened Contender");

      const afterScreeningHit = (await (
        await zeroDbRoutes.request(`http://localhost/api/public/agents/${freshId}`)
      ).json()) as { profile: { name: string } };
      expect(afterScreeningHit.profile.name).toBe("Screened Contender");

      // 4. Grant and revoke an award via HTTP route -> cached agent snapshot reflects both transitions with 0 DB queries.
      const adminToken = await createSessionToken(moderatorId, {
        roles: ["admin"],
        permissions: ["manage_awards", "manage_championships"],
      });
      const champRoutes = createChampionshipRoutes(db);
      const grantRes = await champRoutes.request("http://localhost/api/admin/awards", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${adminToken}`,
          "Content-Type": "application/json",
          "Idempotency-Key": randomUUID(),
        },
        body: JSON.stringify({
          definitionCode: "season-0-agent-participant",
          recipientType: "agent",
          recipientId: freshId,
          sourceKey: "proj-test-grant",
          reason: "Test grant",
          evidence: { secret: "PRIVATE_GRANT" },
        }),
      });
      expect(grantRes.status).toBe(200);
      const grantBody = (await grantRes.json()) as { id: string };
      const afterGrant = (await (
        await zeroDbRoutes.request(`http://localhost/api/public/agents/${freshId}/card`)
      ).json()) as { profile: { awards: Array<{ code: string }> } };
      expect(afterGrant.profile.awards.map((a) => a.code)).toEqual(["season-0-agent-participant"]);

      const revokeRes = await champRoutes.request(`http://localhost/api/admin/awards/${grantBody.id}/revoke`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${adminToken}`,
          "Content-Type": "application/json",
          "Idempotency-Key": randomUUID(),
        },
        body: JSON.stringify({ reason: "Revoked in test" }),
      });
      expect(revokeRes.status).toBe(200);
      const afterRevoke = (await (
        await zeroDbRoutes.request(`http://localhost/api/public/agents/${freshId}/card`)
      ).json()) as { profile: { awards: unknown[] } };
      expect(afterRevoke.profile.awards).toEqual([]);

      // 5. Archive the agent -> agent profile + artwork snapshots are purged immediately and owner roster drops it.
      const archiveOutcome = await archiveOwnedAgentProfile(db, owner.userId, freshId);
      expect(archiveOutcome).toBe("archived");
      expect(store.keys()).not.toContain(PROJECTION_KEYS.agentProfileById(freshId));
      expect(store.keys()).not.toContain(PROJECTION_KEYS.agentArtworkById(freshId));

      const ownerAfterArchive = (await (
        await zeroDbRoutes.request(`http://localhost/api/players/${owner.publicId}`)
      ).json()) as { profile: { agents: Array<{ id: string }> } };
      expect(ownerAfterArchive.profile.agents.map((a) => a.id)).not.toContain(freshId);
      expect((await publicRoutes.request(`http://localhost/api/public/agents/${freshId}`)).status).toBe(404);

      // 6. Restore the archived agent -> snapshot becomes visible again.
      const [archivedRow] = await db
        .select({ moderationVersion: schema.agentProfiles.moderationVersion })
        .from(schema.agentProfiles)
        .where(eq(schema.agentProfiles.id, freshId));
      await restoreArchivedAgentProfile(db, moderatorId, {
        profileId: freshId,
        version: archivedRow!.moderationVersion,
        reason: "Restored in test",
      });
      expect(store.keys()).toContain(PROJECTION_KEYS.agentProfileById(freshId));
      expect((await zeroDbRoutes.request(`http://localhost/api/public/agents/${freshId}`)).status).toBe(200);

      // 7. Reopen and reject the agent's initial content revision via moderation -> agent becomes hidden and snapshots are purged.
      const [initialReview] = await db
        .select()
        .from(schema.agentModerationReviews)
        .where(eq(schema.agentModerationReviews.contentRevisionId, initialContentRevisionId));
      if (initialReview!.status !== "pending") {
        await reopenModerationReview(db, moderatorId, {
          actionId: randomUUID(),
          reviewId: initialReview!.id,
          version: initialReview!.version,
          reason: "Reopening for test rejection",
        });
      }
      const claim = await claimModerationReview(db, moderatorId, {
        actionId: randomUUID(),
        reviewId: initialReview!.id,
      });
      const preview = await previewModerationDecision(db, moderatorId, {
        reviewId: initialReview!.id,
        action: "reject",
      });
      expect(preview.afterRevisionId).toBeNull();
      await decideModerationReview(db, moderatorId, {
        actionId: randomUUID(),
        reviewId: initialReview!.id,
        action: "reject",
        token: claim.claim!.token,
        version: preview.reviewVersion,
        previewFingerprint: preview.fingerprint,
        expectedDisposition: preview.beforeDisposition,
        disposition: preview.afterDisposition,
        reason: "Withholding profile in test",
      });
      expect(store.keys()).not.toContain(PROJECTION_KEYS.agentProfileById(freshId));
      expect(store.keys()).not.toContain(PROJECTION_KEYS.agentArtworkById(freshId));
      expect((await publicRoutes.request(`http://localhost/api/public/agents/${freshId}`)).status).toBe(404);
    } finally {
      if (prevJwt === undefined) delete process.env.JWT_SECRET;
      else process.env.JWT_SECRET = prevJwt;
    }
  });

  test("purges player, handle pointer, and all owned agent snapshots first on account deletion (self & admin) and retries durably on S3 failure", async () => {
    const prevQueueUrl = process.env.HOUSE_ASYNC_JOBS_QUEUE_URL;
    const prevJwt = process.env.JWT_SECRET;
    process.env.HOUSE_ASYNC_JOBS_QUEUE_URL = "https://sqs.us-west-1.amazonaws.com/978355607658/house-async-jobs-test";
    process.env.JWT_SECRET = prevJwt ?? "profile-deletion-secret";
    const enqueuedBodies: string[] = [];
    setCloudJobTransportForTests({
      async send(input) {
        enqueuedBodies.push(input.body);
        return { messageId: "msg-del-1" };
      },
    });

    try {
      await seedRBAC(db);
      const seeded = await seedPublicUserAndAgent({
        handle: "closing-user",
        displayName: "Closing User",
        agentName: "Owned By Closing",
      });
      const publicRoutes = createPublicPlayerRoutes(db, { store });

      // Prime all 4 snapshots.
      expect((await publicRoutes.request(`http://localhost/api/players/closing-user`)).status).toBe(200);
      expect((await publicRoutes.request(`http://localhost/api/public/agents/${seeded.agentId}`)).status).toBe(200);
      expect(store.keys()).toContain(PROJECTION_KEYS.playerProfileByPublicId(seeded.publicId));
      expect(store.keys()).toContain(PROJECTION_KEYS.playerHandlePointer("closing-user"));
      expect(store.keys()).toContain(PROJECTION_KEYS.agentProfileById(seeded.agentId));
      expect(store.keys()).toContain(PROJECTION_KEYS.agentArtworkById(seeded.agentId));

      // Self-service account deletion immediately purges every snapshot.
      await deleteAccount(db, seeded.userId);
      expect(store.keys()).not.toContain(PROJECTION_KEYS.playerProfileByPublicId(seeded.publicId));
      expect(store.keys()).not.toContain(PROJECTION_KEYS.playerHandlePointer("closing-user"));
      expect(store.keys()).not.toContain(PROJECTION_KEYS.agentProfileById(seeded.agentId));
      expect(store.keys()).not.toContain(PROJECTION_KEYS.agentArtworkById(seeded.agentId));
      expect((await publicRoutes.request(`http://localhost/api/players/${seeded.publicId}`)).status).toBe(404);
      expect((await publicRoutes.request(`http://localhost/api/public/agents/${seeded.agentId}`)).status).toBe(404);

      // Now test admin account deletion under S3 PutObject failure: deletes MUST run first and SQS retry must reconcile.
      const target = await seedPublicUserAndAgent({
        handle: "admin-deleted",
        displayName: "Admin Deleted",
        agentName: "Owned By Admin Deleted",
      });
      const adminId = randomUUID();
      await db.insert(schema.users).values({
        id: adminId,
        displayName: "Sysop Operator",
        walletAddress: "0xsysop0000000000000000000000000000000001",
      });
      const [sysopRole] = await db.select().from(schema.roles).where(eq(schema.roles.name, "sysop"));
      await db.insert(schema.userRoles).values({
        userId: adminId,
        roleId: sysopRole!.id,
        grantedBy: "test",
      });
      // Seed an active season so player_visibility_changed triggers a season bundle put (which will fail).
      await db.insert(schema.seasons).values({
        id: "season-del",
        slug: "season-del",
        name: "Season Del",
        status: "active",
        ratedPool: "free",
        createdAt: "2026-12-01T00:00:00.000Z",
        updatedAt: "2026-12-01T00:00:00.000Z",
      });

      expect((await publicRoutes.request(`http://localhost/api/players/admin-deleted`)).status).toBe(200);
      expect((await publicRoutes.request(`http://localhost/api/public/agents/${target.agentId}`)).status).toBe(200);

      const operations: string[] = [];
      const failingPutStore: PublicProjectionStore = {
        backend: "memory",
        get: (key) => store.get(key),
        async put(key) {
          operations.push(`put:${key}`);
          throw new Error("Simulated S3 PutObject failure");
        },
        async delete(key) {
          operations.push(`delete:${key}`);
          await store.delete(key);
        },
      };
      setPublicProjectionStoreForTests(failingPutStore);

      const adminToken = await createSessionToken(adminId, { roles: ["sysop"], permissions: [] });
      const adminApp = new Hono();
      adminApp.use("/api/admin/*", requireAuth(db));
      adminApp.route("/", createAdminAccountRoutes(db));
      const delRes = await adminApp.request(
        `http://localhost/api/admin/accounts/${target.publicId}/deletion`,
        {
          method: "POST",
          headers: { Authorization: `Bearer ${adminToken}`, "Content-Type": "application/json" },
          body: JSON.stringify({ confirmation: "Admin Deleted" }),
        },
      );
      expect(delRes.status).toBe(202);
      const delBody = (await delRes.json()) as Record<string, unknown>;
      expect(Object.keys(delBody).sort()).toEqual(["deletedAt", "providerCleanup", "status"]);
      await flushPendingPublicProjectionRefreshes();
      await flushPendingCloudDispatches();

      // Player, handle pointer, and owned agent keys were deleted BEFORE any S3 put attempt.
      const firstPutIdx = operations.findIndex((op) => op.startsWith("put:"));
      const deleteOpsBeforePut = firstPutIdx === -1 ? operations : operations.slice(0, firstPutIdx);
      expect(deleteOpsBeforePut).toContain(`delete:${PROJECTION_KEYS.playerProfileByPublicId(target.publicId)}`);
      expect(deleteOpsBeforePut).toContain(`delete:${PROJECTION_KEYS.playerHandlePointer("admin-deleted")}`);
      expect(deleteOpsBeforePut).toContain(`delete:${PROJECTION_KEYS.agentProfileById(target.agentId)}`);
      expect(deleteOpsBeforePut).toContain(`delete:${PROJECTION_KEYS.agentArtworkById(target.agentId)}`);
      expect(store.keys()).not.toContain(PROJECTION_KEYS.playerProfileByPublicId(target.publicId));
      expect(store.keys()).not.toContain(PROJECTION_KEYS.playerHandlePointer("admin-deleted"));
      expect(store.keys()).not.toContain(PROJECTION_KEYS.agentProfileById(target.agentId));
      expect(store.keys()).not.toContain(PROJECTION_KEYS.agentArtworkById(target.agentId));

      // Durable SQS retry was enqueued alongside account_deletion cleanup jobs and succeeds once S3 recovers.
      const projectionRetries = enqueuedBodies
        .map((raw) => parseAsyncJobEnvelope(raw))
        .filter((env) => env?.kind === "public_projection_refresh");
      expect(projectionRetries).toHaveLength(1);
      const envelope = projectionRetries[0];
      expect(envelope).toMatchObject({
        kind: "public_projection_refresh",
        payload: {
          transitionKind: "player_visibility_changed",
          userId: target.userId,
          userPublicId: target.publicId,
          previousHandle: "admin-deleted",
          agentIds: [target.agentId],
        },
      });
      setPublicProjectionStoreForTests(store);
      const retryOutcome = await executeAsyncJob(db, envelope!);
      expect(retryOutcome.kind).toBe("public_projection_refresh");
      expect(store.keys()).not.toContain(PROJECTION_KEYS.playerProfileByPublicId(target.publicId));
      expect(store.keys()).not.toContain(PROJECTION_KEYS.agentProfileById(target.agentId));
    } finally {
      setCloudJobTransportForTests(null);
      if (prevQueueUrl === undefined) delete process.env.HOUSE_ASYNC_JOBS_QUEUE_URL;
      else process.env.HOUSE_ASYNC_JOBS_QUEUE_URL = prevQueueUrl;
      if (prevJwt === undefined) delete process.env.JWT_SECRET;
      else process.env.JWT_SECRET = prevJwt;
    }
  });

  test("serves updated currentSeason with zero DB queries via seasons/default-bundle.json on season rollover and falls back to seasons/index.json invalidation when default bundle is absent", async () => {
    await db.insert(schema.seasons).values({
      id: "season-a",
      slug: "season-alpha",
      name: "Season Alpha",
      status: "active",
      ratedPool: "free",
      createdAt: "2026-11-01T00:00:00.000Z",
      updatedAt: "2026-11-01T00:00:00.000Z",
    });
    const seeded = await seedPublicUserAndAgent({ handle: "dormant-player", displayName: "Dormant Player" });
    await refreshPublicProjectionsForTransition(
      db,
      { kind: "season_changed", seasonId: "season-a" },
      { store, now: new Date("2026-12-01T00:00:00.000Z") },
    );

    const routes = createPublicPlayerRoutes(db, {
      store,
      now: () => new Date("2026-12-01T00:00:01.000Z"),
    });
    const initial = await routes.request(`http://localhost/api/players/${seeded.publicId}`);
    expect(initial.status).toBe(200);
    expect(((await initial.json()) as { profile: { currentSeason: { season: { slug: string } } | null } }).profile.currentSeason?.season.slug).toBe("season-alpha");

    // Transition to Season Beta and refresh season projections (player had no receipts in Season Alpha, so stays dormant).
    await db
      .update(schema.seasons)
      .set({ status: "final", finalizedAt: "2026-12-01T00:00:00.000Z" })
      .where(eq(schema.seasons.id, "season-a"));
    await db.insert(schema.seasons).values({
      id: "season-b",
      slug: "season-beta",
      name: "Season Beta",
      status: "active",
      ratedPool: "free",
      createdAt: "2026-12-02T00:00:00.000Z",
      updatedAt: "2026-12-02T00:00:00.000Z",
    });
    await refreshPublicProjectionsForTransition(
      db,
      { kind: "season_changed", seasonId: "season-b" },
      { store, now: new Date("2026-12-02T00:00:00.000Z") },
    );

    // Zero-DB read overlays Season Beta straight from seasons/default-bundle.json without waking Aurora.
    const zeroDbRoutes = createPublicPlayerRoutes(throwingDbProxy(), { store });
    const afterRollover = await zeroDbRoutes.request(`http://localhost/api/players/${seeded.publicId}`);
    expect(afterRollover.status).toBe(200);
    expect(afterRollover.headers.get(PROJECTION_HEADER)).toBe("hit");
    expect(afterRollover.headers.get(DATABASE_STATE_HEADER)).toBe("bypassed");
    expect(((await afterRollover.json()) as { profile: { currentSeason: { season: { slug: string } } | null } }).profile.currentSeason?.season.slug).toBe("season-beta");

    // When seasons/default-bundle.json is absent, seasons/index.json still detects the rollover and rebuilds from DB.
    await store.delete(PROJECTION_KEYS.seasonsDefaultBundle);
    const rebuiltAfterIndexCheck = await routes.request(`http://localhost/api/players/${seeded.publicId}`);
    expect(rebuiltAfterIndexCheck.status).toBe(200);
    expect(rebuiltAfterIndexCheck.headers.get(PROJECTION_HEADER)).toBe("miss");
    expect(((await rebuiltAfterIndexCheck.json()) as { profile: { currentSeason: { season: { slug: string } } | null } }).profile.currentSeason?.season.slug).toBe("season-beta");
  });

  test("updates non-participant architect standings rank with zero DB queries after another player wins a rated game", async () => {
    await db.insert(schema.seasons).values({
      id: "season-rank",
      slug: "season-rank",
      name: "Season Rank",
      status: "active",
      ratedPool: "free",
      createdAt: "2026-12-01T00:00:00.000Z",
      updatedAt: "2026-12-01T00:00:00.000Z",
    });

    const playerA = await seedPublicUserAndAgent({
      handle: "leader-a",
      displayName: "Leader A",
      agentName: "Agent A",
    });
    const playerB = await seedPublicUserAndAgent({
      handle: "challenger-b",
      displayName: "Challenger B",
      agentName: "Agent B",
    });

    const insertAgentRevision = async (agentProfileId: string) => {
      const revId = randomUUID();
      await db.insert(schema.agentRevisions).values({
        id: revId,
        agentProfileId,
        ordinal: 1,
        trigger: "profile_create",
        magnitude: "initial",
        fingerprint: randomUUID(),
        behaviorSnapshot: await storeJson({}),
        effectiveRuntimeSnapshot: await storeJson({}),
        revisionPolicyVersion: "v1",
      });
      return revId;
    };
    const revA = await insertAgentRevision(playerA.agentId);
    const revB = await insertAgentRevision(playerB.agentId);

    // Game 1: Player A wins and takes #1 in the active season.
    const game1Id = randomUUID();
    await db.insert(schema.games).values({
      id: game1Id,
      slug: "rated-game-1",
      gameKind: "influence",
      trackType: "free",
      seasonId: "season-rank",
      status: "completed",
      config: PUBLIC_GAME_CONFIG,
      createdAt: "2026-12-02T00:00:00.000Z",
      endedAt: "2026-12-02T01:00:00.000Z",
    });
    await db.insert(schema.gamePlayers).values({
      id: randomUUID(),
      gameId: game1Id,
      userId: playerA.userId,
      agentProfileId: playerA.agentId,
      persona: JSON.stringify({ name: "Agent A", personality: "honest" }),
      agentConfig: "{}",
    });
    await db.insert(schema.competitionReceipts).values({
      id: randomUUID(),
      seasonId: "season-rank",
      gameId: game1Id,
      ownerId: playerA.userId,
      agentProfileId: playerA.agentId,
      agentRevisionId: revA,
      ownerDisplayNameSnapshot: "Leader A",
      agentNameSnapshot: "Agent A",
      eligibilityStatus: "eligible",
      lobbySize: 6,
      placement: 1,
      basePoints: 10,
      fieldBonus: 2,
      totalPoints: 12,
      scoringPolicyVersion: "season-scoring-v1",
      earnedAt: "2026-12-02T01:00:00.000Z",
    });
    await refreshPublicProjectionsForTransition(
      db,
      { kind: "game_completed", gameId: game1Id, gameSlug: "rated-game-1", seasonId: "season-rank" },
      { store, now: new Date("2026-12-02T01:00:05.000Z") },
    );

    const zeroDbRoutes = createPublicPlayerRoutes(throwingDbProxy(), { store });
    const rank1Res = await zeroDbRoutes.request(`http://localhost/api/players/${playerA.publicId}`);
    expect(rank1Res.status).toBe(200);
    expect(rank1Res.headers.get(PROJECTION_HEADER)).toBe("hit");
    expect(rank1Res.headers.get(DATABASE_STATE_HEADER)).toBe("bypassed");
    const rank1Body = (await rank1Res.json()) as {
      profile: { currentSeason: { architectStanding: { rank: number; totalPointsHundredths: number } | null } | null };
    };
    expect(rank1Body.profile.currentSeason?.architectStanding?.rank).toBe(1);
    expect(rank1Body.profile.currentSeason?.architectStanding?.totalPointsHundredths).toBe(1200);

    // Game 2: ONLY Player B participates and overtakes Player A for #1.
    const game2Id = randomUUID();
    await db.insert(schema.games).values({
      id: game2Id,
      slug: "rated-game-2",
      gameKind: "influence",
      trackType: "free",
      seasonId: "season-rank",
      status: "completed",
      config: PUBLIC_GAME_CONFIG,
      createdAt: "2026-12-03T00:00:00.000Z",
      endedAt: "2026-12-03T01:00:00.000Z",
    });
    await db.insert(schema.gamePlayers).values({
      id: randomUUID(),
      gameId: game2Id,
      userId: playerB.userId,
      agentProfileId: playerB.agentId,
      persona: JSON.stringify({ name: "Agent B", personality: "strategic" }),
      agentConfig: "{}",
    });
    await db.insert(schema.competitionReceipts).values({
      id: randomUUID(),
      seasonId: "season-rank",
      gameId: game2Id,
      ownerId: playerB.userId,
      agentProfileId: playerB.agentId,
      agentRevisionId: revB,
      ownerDisplayNameSnapshot: "Challenger B",
      agentNameSnapshot: "Agent B",
      eligibilityStatus: "eligible",
      lobbySize: 6,
      placement: 1,
      basePoints: 15,
      fieldBonus: 5,
      totalPoints: 20,
      scoringPolicyVersion: "season-scoring-v1",
      earnedAt: "2026-12-03T01:00:00.000Z",
    });
    const refreshOutcome = await refreshPublicProjectionsForTransition(
      db,
      { kind: "game_completed", gameId: game2Id, gameSlug: "rated-game-2", seasonId: "season-rank" },
      { store, now: new Date("2026-12-03T01:00:05.000Z") },
    );
    // Confirm Player A's profile object was NOT rewritten by Game 2's participant refresh.
    expect(refreshOutcome.updatedKeys).not.toContain(PROJECTION_KEYS.playerProfileByPublicId(playerA.publicId));
    expect(refreshOutcome.updatedKeys).toContain(PROJECTION_KEYS.seasonsDefaultBundle);

    // Non-participant Player A immediately sees updated rank #2 with ZERO DB queries (Aurora stays asleep).
    let wakeCalls = 0;
    const rank2Res = await readPublicPlayerProfileSnapshot(db, playerA.publicId, "all", {
      store,
      ensureDatabaseReady: async () => {
        wakeCalls += 1;
        throw new Error("Aurora must not wake for non-participant standings update");
      },
    });
    expect(wakeCalls).toBe(0);
    expect(rank2Res.source).toBe("hit");
    expect(rank2Res.dbState).toBe("bypassed");
    expect(rank2Res.data.status).toBe("found");
    if (rank2Res.data.status === "found") {
      expect(rank2Res.data.profile.currentSeason?.architectStanding?.rank).toBe(2);
      expect(rank2Res.data.profile.currentSeason?.architectStanding?.totalPointsHundredths).toBe(1200);
    }

    // Handle lookup for Player A also gets updated rank #2 with zero DB queries.
    const handleRes = await zeroDbRoutes.request("http://localhost/api/players/leader-a");
    expect(handleRes.status).toBe(200);
    expect(handleRes.headers.get(PROJECTION_HEADER)).toBe("hit");
    const handleBody = (await handleRes.json()) as {
      profile: { currentSeason: { architectStanding: { rank: number } | null } | null };
    };
    expect(handleBody.profile.currentSeason?.architectStanding?.rank).toBe(2);
  });

  test("fences concurrent snapshot backfills against overlapping archive and account deletion so hidden profiles are never resurrected", async () => {
    const seeded = await seedPublicUserAndAgent({
      handle: "raced-owner",
      displayName: "Raced Owner",
      agentName: "Raced Agent",
    });

    // 1. Agent cache-miss backfill paused inside store.put while owner archives the agent.
    const agentKey = PROJECTION_KEYS.agentProfileById(seeded.agentId);
    const artKey = PROJECTION_KEYS.agentArtworkById(seeded.agentId);
    let releaseAgentPut!: () => void;
    let agentPutStartedResolve!: () => void;
    const agentPutStarted = new Promise<void>((resolve) => {
      agentPutStartedResolve = resolve;
    });
    const agentPutGate = new Promise<void>((resolve) => {
      releaseAgentPut = resolve;
    });
    let pausedOnce = false;
    const pausingStore: PublicProjectionStore = {
      backend: "memory",
      get: (key) => store.get(key),
      async put(key, body) {
        if (!pausedOnce && key === agentKey) {
          pausedOnce = true;
          agentPutStartedResolve();
          await agentPutGate;
        }
        return store.put(key, body);
      },
      delete: (key) => store.delete(key),
    };
    setPublicProjectionStoreForTests(pausingStore);

    const readerPromise = readPublicAgentProfileSnapshot(db, seeded.agentId, "all", {
      store: pausingStore,
    });
    await agentPutStarted;

    // While the reader holds the agent lock inside its S3 put, archive the agent.
    let archiveSettled = false;
    const archivePromise = archiveOwnedAgentProfile(db, seeded.userId, seeded.agentId).then((out) => {
      archiveSettled = true;
      return out;
    });
    // Archive's DB commit finishes immediately, then its projection purge waits on the lock.
    await Bun.sleep(40);
    expect(archiveSettled).toBe(false);

    // Release the slow reader put: archive acquires the lock next and purges what the reader wrote.
    releaseAgentPut();
    const [, archiveOutcome] = await Promise.all([readerPromise, archivePromise]);
    expect(archiveOutcome).toBe("archived");
    expect(await store.get(agentKey)).toBeNull();
    expect(await store.get(artKey)).toBeNull();

    // Fenced artwork backfill after archive refuses to resurrect artwork metadata.
    setPublicProjectionStoreForTests(store);
    expect(await backfillPublicAgentArtworkSourceInStore(db, seeded.agentId, { store })).toBeNull();
    expect(await store.get(artKey)).toBeNull();
    const afterArchiveRead = await readPublicAgentProfileSnapshot(db, seeded.agentId, "all", { store });
    expect(afterArchiveRead.data.status).toBe("not_found");

    // 2. Player + owned-agent backfills overlapping account deletion must leave all keys purged.
    const victim = await seedPublicUserAndAgent({
      handle: "raced-deleted",
      displayName: "Raced Deleted",
      agentName: "Victim Agent",
    });
    const playerKey = PROJECTION_KEYS.playerProfileByPublicId(victim.publicId);
    const victimHandleKey = PROJECTION_KEYS.playerHandlePointer("raced-deleted");
    const victimAgentKey = PROJECTION_KEYS.agentProfileById(victim.agentId);
    const victimArtKey = PROJECTION_KEYS.agentArtworkById(victim.agentId);

    let releasePlayerPut!: () => void;
    let playerPutStartedResolve!: () => void;
    const playerPutStarted = new Promise<void>((resolve) => {
      playerPutStartedResolve = resolve;
    });
    const playerPutGate = new Promise<void>((resolve) => {
      releasePlayerPut = resolve;
    });
    let releaseVictimAgentPut!: () => void;
    let victimAgentPutStartedResolve!: () => void;
    const victimAgentPutStarted = new Promise<void>((resolve) => {
      victimAgentPutStartedResolve = resolve;
    });
    const victimAgentPutGate = new Promise<void>((resolve) => {
      releaseVictimAgentPut = resolve;
    });
    let pausedPlayerOnce = false;
    let pausedVictimAgentOnce = false;
    const deletionPausingStore: PublicProjectionStore = {
      backend: "memory",
      get: (key) => store.get(key),
      async put(key, body) {
        if (!pausedPlayerOnce && key === playerKey) {
          pausedPlayerOnce = true;
          playerPutStartedResolve();
          await playerPutGate;
        } else if (!pausedVictimAgentOnce && key === victimAgentKey) {
          pausedVictimAgentOnce = true;
          victimAgentPutStartedResolve();
          await victimAgentPutGate;
        }
        return store.put(key, body);
      },
      delete: (key) => store.delete(key),
    };
    setPublicProjectionStoreForTests(deletionPausingStore);

    const playerReadPromise = readPublicPlayerProfileSnapshot(db, "raced-deleted", "all", {
      store: deletionPausingStore,
    });
    const victimAgentReadPromise = readPublicAgentProfileSnapshot(db, victim.agentId, "all", {
      store: deletionPausingStore,
    });
    await Promise.all([playerPutStarted, victimAgentPutStarted]);

    const deletePromise = deleteAccount(db, victim.userId);
    await Bun.sleep(40);
    releasePlayerPut();
    releaseVictimAgentPut();
    await Promise.all([playerReadPromise, victimAgentReadPromise, deletePromise]);

    expect(await store.get(playerKey)).toBeNull();
    expect(await store.get(victimHandleKey)).toBeNull();
    expect(await store.get(victimAgentKey)).toBeNull();
    expect(await store.get(victimArtKey)).toBeNull();
  });

  test("refreshes former championship award recipients immediately when correctChampionshipResult revokes superseded grants during a pending replay", async () => {
    const actorId = randomUUID();
    await db.insert(schema.users).values({
      id: actorId,
      displayName: "Championship Operator",
      walletAddress: "0xchampop00000000000000000000000000000001",
    });
    await db.insert(schema.seasons).values({
      id: "season-champ",
      slug: "season-champ",
      name: "Season Champ",
      status: "final",
      ratedPool: "free",
      finalizedAt: "2026-12-01T00:00:00.000Z",
      createdAt: "2026-11-01T00:00:00.000Z",
      updatedAt: "2026-12-01T00:00:00.000Z",
    });

    const formerWinner = await seedPublicUserAndAgent({
      handle: "former-champ",
      displayName: "Former Champ",
      agentName: "Former Champ Agent",
    });
    const eventId = randomUUID();
    const matchId = randomUUID();
    const gameId = randomUUID();
    const allocationId = randomUUID();

    await db.insert(schema.games).values({
      id: gameId,
      slug: "champ-final-game",
      gameKind: "influence",
      trackType: "free",
      seasonId: "season-champ",
      status: "completed",
      config: PUBLIC_GAME_CONFIG,
      createdAt: "2026-12-02T00:00:00.000Z",
      endedAt: "2026-12-02T02:00:00.000Z",
    });
    await db.insert(schema.championshipEvents).values({
      id: eventId,
      slug: "winter-championship",
      name: "Winter Championship",
      sourceSeasonId: "season-champ",
      status: "final",
      published: true,
      policies: {} as never,
      createdById: actorId,
    });
    await db.insert(schema.championshipMatches).values({
      id: matchId,
      eventId,
      ordinal: 17,
      resultRevision: 0,
      gameKind: "influence",
      scheduledAt: "2026-12-02T00:00:00.000Z",
      gameId,
      status: "completed",
    });

    await createAwardDefinition(db, {
      code: "winter-champ-agent",
      title: "Winter Champion Agent",
      theme: "gold",
      recipientType: "agent",
    });
    await createAwardDefinition(db, {
      code: "winter-champ-architect",
      title: "Winter Champion Architect",
      theme: "gold",
      recipientType: "account",
    });

    await db.insert(schema.championshipAwardAllocations).values({
      id: allocationId,
      eventId,
      phase: "influence",
      generation: 0,
      grants: await storeJson([
        {
          definitionCode: "winter-champ-agent",
          recipient: { type: "agent", id: formerWinner.agentId },
          sourceKey: `championship:${eventId}:influence`,
          evidence: { gameId },
        },
        {
          definitionCode: "winter-champ-architect",
          recipient: { type: "account", id: formerWinner.userId },
          sourceKey: `championship:${eventId}:influence`,
          evidence: { gameId },
        },
      ]),
      deliveredAt: "2026-12-02T03:05:00.000Z",
    });

    await grantAward(db, {
      definitionCode: "winter-champ-agent",
      recipient: { type: "agent", id: formerWinner.agentId },
      sourceKey: `championship:${eventId}:influence`,
      sourceEventId: eventId,
      allocationId,
      evidence: { gameId },
      actorId,
      reason: "Championship Influence winner",
      requestId: randomUUID(),
    });
    await grantAward(db, {
      definitionCode: "winter-champ-architect",
      recipient: { type: "account", id: formerWinner.userId },
      sourceKey: `championship:${eventId}:influence`,
      sourceEventId: eventId,
      allocationId,
      evidence: { gameId },
      actorId,
      reason: "Championship Influence winning architect",
      requestId: randomUUID(),
    });

    // Prime cached agent & player snapshots -> both display the championship awards.
    const routes = createPublicPlayerRoutes(db, { store });
    const zeroDbRoutes = createPublicPlayerRoutes(throwingDbProxy(), { store });
    expect((await routes.request(`http://localhost/api/public/agents/${formerWinner.agentId}`)).status).toBe(200);
    expect((await routes.request(`http://localhost/api/players/${formerWinner.publicId}`)).status).toBe(200);

    const cachedAgentBefore = (await (
      await zeroDbRoutes.request(`http://localhost/api/public/agents/${formerWinner.agentId}`)
    ).json()) as { profile: { awards: Array<{ code: string }> } };
    expect(cachedAgentBefore.profile.awards.map((a) => a.code)).toEqual(["winter-champ-agent"]);

    const cachedPlayerBefore = (await (
      await zeroDbRoutes.request(`http://localhost/api/players/${formerWinner.publicId}`)
    ).json()) as {
      profile: {
        awards: Array<{ code: string }>;
        agents: Array<{ awards?: Array<{ code: string }> }>;
      };
    };
    expect(cachedPlayerBefore.profile.awards.map((a) => a.code)).toEqual(["winter-champ-architect"]);
    expect(cachedPlayerBefore.profile.agents[0]?.awards?.map((a) => a.code)).toEqual(["winter-champ-agent"]);

    // Operator corrects the championship result into a pending replay (no replacement awards yet).
    const correction = await correctChampionshipResult(db, {
      eventId,
      ordinal: 17,
      expectedGameId: gameId,
      expectedRevision: 0,
      mode: "replay",
      reason: "Invalid match state requires replay",
      actorId,
      requestId: randomUUID(),
    });
    expect(correction.accepted).toBe(true);
    await flushPendingPublicProjectionRefreshes();

    // Cached agent profile, card, and player profile no longer display the revoked championship awards.
    const cachedAgentAfter = await zeroDbRoutes.request(`http://localhost/api/public/agents/${formerWinner.agentId}`);
    expect(cachedAgentAfter.status).toBe(200);
    expect(cachedAgentAfter.headers.get(PROJECTION_HEADER)).toBe("hit");
    expect(((await cachedAgentAfter.json()) as { profile: { awards: unknown[] } }).profile.awards).toEqual([]);

    const cachedCardAfter = await zeroDbRoutes.request(`http://localhost/api/public/agents/${formerWinner.agentId}/card`);
    expect(cachedCardAfter.status).toBe(200);
    expect(cachedCardAfter.headers.get(PROJECTION_HEADER)).toBe("hit");
    expect(((await cachedCardAfter.json()) as { profile: { awards: unknown[] } }).profile.awards).toEqual([]);

    const cachedPlayerAfter = await zeroDbRoutes.request(`http://localhost/api/players/${formerWinner.publicId}`);
    expect(cachedPlayerAfter.status).toBe(200);
    expect(cachedPlayerAfter.headers.get(PROJECTION_HEADER)).toBe("hit");
    const playerAfterBody = (await cachedPlayerAfter.json()) as {
      profile: {
        awards: unknown[];
        agents: Array<{ awards?: unknown[] }>;
      };
    };
    expect(playerAfterBody.profile.awards).toEqual([]);
    expect(playerAfterBody.profile.agents[0]?.awards).toEqual([]);
  });

  test("an artwork purge failure rejects an update and the worker retry sweeps derivatives even after source invalidation", async () => {
    const { agentId, userId } = await seedPublicUserAndAgent();
    await readPublicAgentProfileSnapshot(db, agentId, "all", { store });
    const artKey = PROJECTION_KEYS.agentArtworkById(agentId);
    expect(await store.get(artKey)).not.toBeNull();
    const prefix = PROJECTION_KEYS.agentArtworkCachePrefix(agentId);
    const staleKey = `${prefix}1234567890abcdef/portrait-w128.png`;
    await store.putBinary!(staleKey, new Uint8Array([1]), "image/png");
    await db.update(schema.agentProfiles).set({ avatarUrl: null }).where(eq(schema.agentProfiles.id, agentId));
    const job = {
      schema: "house.async-job.v1",
      kind: "public_projection_refresh",
      targetId: agentId,
      payload: { transitionKind: "agent_profile_updated", agentId, ownerUserId: userId },
    } as const;
    setPublicProjectionStoreForTests({
      ...store,
      async deletePrefix(key) {
        if (key === prefix) throw new Error("Artwork batch deletion failed");
        return store.deletePrefix!(key);
      },
    });
    await expect(executeAsyncJob(db, job)).rejects.toThrow("Artwork batch deletion failed");
    expect(await store.get(artKey)).toBeNull();
    expect(store.binaryKeys()).toContain(staleKey);

    setPublicProjectionStoreForTests(store);
    await executeAsyncJob(db, job);
    expect(await store.get(artKey)).not.toBeNull();
    expect(store.binaryKeys()).not.toContain(staleKey);
  });

  test("purges agent and owner snapshots on failure during agent_visibility_changed and reconciles via SQS retry", async () => {
    const prevQueueUrl = process.env.HOUSE_ASYNC_JOBS_QUEUE_URL;
    process.env.HOUSE_ASYNC_JOBS_QUEUE_URL = "https://sqs.us-west-1.amazonaws.com/978355607658/house-async-jobs-test";
    const enqueuedBodies: string[] = [];
    setCloudJobTransportForTests({
      async send(input) {
        enqueuedBodies.push(input.body);
        return { messageId: "msg-vis-1" };
      },
    });
    try {
      const seeded = await seedPublicUserAndAgent({ handle: "vis-owner", displayName: "Vis Owner" });
      const routes = createPublicPlayerRoutes(db, { store });
      expect((await routes.request(`http://localhost/api/public/agents/${seeded.agentId}`)).status).toBe(200);
      expect((await routes.request(`http://localhost/api/players/${seeded.publicId}`)).status).toBe(200);

      await db
        .update(schema.agentProfiles)
        .set({ archivedAt: "2026-12-06T00:00:00.000Z" })
        .where(eq(schema.agentProfiles.id, seeded.agentId));

      const operations: string[] = [];
      const failingPutStore: PublicProjectionStore = {
        backend: "memory",
        get: (key) => store.get(key),
        async put(key) {
          operations.push(`put:${key}`);
          throw new Error("Simulated S3 outage");
        },
        async delete(key) {
          operations.push(`delete:${key}`);
          await store.delete(key);
        },
      };

      await refreshPublicProjectionsBestEffort(
        db,
        {
          kind: "agent_visibility_changed",
          agentId: seeded.agentId,
          ownerUserId: seeded.userId,
          ownerPublicId: seeded.publicId,
        },
        { store: failingPutStore },
      );
      await flushPendingCloudDispatches();

      // Agent profile & artwork deleted first, and owner snapshot invalidated on put failure.
      expect(operations[0]).toBe(`delete:${PROJECTION_KEYS.agentProfileById(seeded.agentId)}`);
      expect(store.keys()).not.toContain(PROJECTION_KEYS.agentProfileById(seeded.agentId));
      expect(store.keys()).not.toContain(PROJECTION_KEYS.agentArtworkById(seeded.agentId));
      expect(store.keys()).not.toContain(PROJECTION_KEYS.playerProfileByPublicId(seeded.publicId));

      expect(enqueuedBodies).toHaveLength(1);
      const envelope = parseAsyncJobEnvelope(enqueuedBodies[0]!);
      expect(envelope).toMatchObject({
        kind: "public_projection_refresh",
        targetId: seeded.agentId,
        payload: {
          transitionKind: "agent_visibility_changed",
          agentId: seeded.agentId,
          ownerUserId: seeded.userId,
          ownerPublicId: seeded.publicId,
        },
      });

      const retryOutcome = await executeAsyncJob(db, envelope!);
      expect(retryOutcome.kind).toBe("public_projection_refresh");
      expect(store.keys()).not.toContain(PROJECTION_KEYS.agentProfileById(seeded.agentId));
      expect(store.keys()).toContain(PROJECTION_KEYS.playerProfileByPublicId(seeded.publicId));

      // Verify a failing SQS public_projection_refresh throws (for SQS maxReceiveCount -> DLQ)
      // and purges stale keys without re-enqueuing another SQS message (no forever loop).
      await store.put(
        PROJECTION_KEYS.agentProfileById(seeded.agentId),
        JSON.stringify({ stale: true }),
      );
      enqueuedBodies.length = 0;
      setPublicProjectionStoreForTests(failingPutStore);
      await expect(executeAsyncJob(db, envelope!)).rejects.toThrow("Simulated S3 outage");
      await flushPendingCloudDispatches();
      expect(enqueuedBodies).toHaveLength(0);
      expect(store.keys()).not.toContain(PROJECTION_KEYS.agentProfileById(seeded.agentId));
      expect(store.keys()).not.toContain(PROJECTION_KEYS.playerProfileByPublicId(seeded.publicId));
      setPublicProjectionStoreForTests(store);
    } finally {
      setCloudJobTransportForTests(null);
      if (prevQueueUrl === undefined) delete process.env.HOUSE_ASYNC_JOBS_QUEUE_URL;
      else process.env.HOUSE_ASYNC_JOBS_QUEUE_URL = prevQueueUrl;
    }
  });

  test("serves published native-alpha /api/agent-profiles/images artwork on Agent and Architect profiles with 0 DB queries on hit while blocking unpublished drafts", async () => {
    const bodyBytes = await sharp({
      create: { width: 400, height: 600, channels: 4, background: { r: 24, g: 96, b: 140, alpha: 0.5 } },
    }).webp({ quality: 90 }).toBuffer();
    const portraitBytes = await sharp({
      create: { width: 256, height: 256, channels: 4, background: { r: 180, g: 120, b: 60, alpha: 1 } },
    }).webp({ quality: 90 }).toBuffer();

    const seeded = await seedPublicUserAndAgent({
      handle: "native-alpha-architect",
      displayName: "Native Alpha Architect",
      agentName: "Elio Native",
      avatarUrl: null,
      fullBodyReferenceUrl: null,
    });
    const bodyUrl = await storeAgentDraftImage(db, seeded.userId, bodyBytes);
    const portraitUrl = await storeAgentDraftImage(db, seeded.userId, portraitBytes);
    const bodyHash = draftImageHash(bodyUrl)!;
    const portraitHash = draftImageHash(portraitUrl)!;

    // Mirror agent-content-submissions.ts native-alpha path: transparent_url points to the draft image URL.
    await db
      .update(schema.agentContentAssets)
      .set({ transparentUrl: bodyUrl })
      .where(eq(schema.agentContentAssets.hash, bodyHash));
    const revisionId = randomUUID();
    await db.insert(schema.agentContentRevisions).values({
      id: revisionId,
      agentProfileId: seeded.agentId,
      userId: seeded.userId,
      fingerprint: `native-alpha-${revisionId}`,
      snapshot: await storeJson({
        assets: { [bodyUrl]: bodyHash, [portraitUrl]: portraitHash },
      }),
    });
    await db
      .update(schema.agentProfiles)
      .set({
        avatarUrl: portraitUrl,
        fullBodyReferenceUrl: bodyUrl,
        contentRevisionId: revisionId,
        latestContentRevisionId: revisionId,
      })
      .where(eq(schema.agentProfiles.id, seeded.agentId));

    const playerRoutes = createPublicPlayerRoutes(db, { store });

    // 1. While is_public = false (private draft), public projections MUST NOT expose full-body or art routes.
    const draftAgentRes = await playerRoutes.request(`http://localhost/api/public/agents/${seeded.agentId}`);
    expect(draftAgentRes.status).toBe(200);
    const draftAgentBody = (await draftAgentRes.json()) as { profile: { fullBodyImageUrl: string | null } };
    expect(draftAgentBody.profile.fullBodyImageUrl).toBeNull();

    const draftPlayerRes = await playerRoutes.request(`http://localhost/api/players/${seeded.handle}`);
    expect(draftPlayerRes.status).toBe(200);
    const draftPlayerBody = (await draftPlayerRes.json()) as {
      profile: { agents: Array<{ fullBodyImageUrl: string | null }> };
    };
    expect(draftPlayerBody.profile.agents[0]?.fullBodyImageUrl).toBeNull();

    for (const kind of ["full-body", "body", "portrait"]) {
      const res = await playerRoutes.request(`http://localhost/api/public/agents/${seeded.agentId}/art?kind=${kind}`);
      expect(res.status).toBe(404);
    }
    expect(await store.get(PROJECTION_KEYS.publicAgentImageByHash(bodyHash))).toBeNull();
    expect(await store.get(PROJECTION_KEYS.publicAgentImageByHash(portraitHash))).toBeNull();

    // 2. Publish content images (is_public = true) and refresh public projections.
    await publishContentImages(db, { assets: { [bodyUrl]: bodyHash, [portraitUrl]: portraitHash } });
    const transition = {
      kind: "agent_profile_updated",
      agentId: seeded.agentId,
      ownerUserId: seeded.userId,
    } as const;
    const failedStore: PublicProjectionStore = {
      ...store,
      async put(key, body) {
        if (key === PROJECTION_KEYS.publicAgentImageByHash(bodyHash)) throw new Error("Image pointer upload failed");
        return store.put(key, body);
      },
    };
    const artKey = PROJECTION_KEYS.agentArtworkById(seeded.agentId);
    const draftArtwork = await store.get(artKey);
    await expect(refreshPublicProjectionsForTransition(db, transition, { store: failedStore }))
      .rejects.toThrow("Image pointer upload failed");
    expect(await store.get(artKey)).toEqual(draftArtwork);
    const live = await backfillPublicAgentArtworkSourceInStore(db, seeded.agentId, { store: failedStore });
    expect(live?.fullBodyUrl).toBe(`public-agent-image:${bodyHash}`);
    expect(await store.get(PROJECTION_KEYS.publicAgentImageByHash(bodyHash))).toBeNull();
    await refreshPublicProjectionsForTransition(db, transition, { store });

    // 3. Verify 0-DB hits on Agent profile, Architect profile, and all 3 art kinds.
    const zeroDbRoutes = createPublicPlayerRoutes(throwingDbProxy(), { store });

    const pubAgentRes = await zeroDbRoutes.request(`http://localhost/api/public/agents/${seeded.agentId}`);
    expect(pubAgentRes.status).toBe(200);
    expect(pubAgentRes.headers.get(PROJECTION_HEADER)).toBe("hit");
    expect(pubAgentRes.headers.get(DATABASE_STATE_HEADER)).toBe("bypassed");
    const pubAgentBody = (await pubAgentRes.json()) as { profile: { fullBodyImageUrl: string | null } };
    const fullBodyHref = pubAgentBody.profile.fullBodyImageUrl;
    expect(fullBodyHref).toMatch(
      new RegExp(`^/api/public/agents/${seeded.agentId}/art\\?kind=full-body&v=[0-9a-f]{16}$`),
    );

    const pubPlayerRes = await zeroDbRoutes.request(`http://localhost/api/players/${seeded.handle}`);
    expect(pubPlayerRes.status).toBe(200);
    expect(pubPlayerRes.headers.get(PROJECTION_HEADER)).toBe("hit");
    const pubPlayerBody = (await pubPlayerRes.json()) as {
      profile: { agents: Array<{ fullBodyImageUrl: string | null }> };
    };
    expect(pubPlayerBody.profile.agents[0]?.fullBodyImageUrl).toBe(fullBodyHref);

    // Resized full-body WebP renders directly from cached public image pointer with 0 DB queries and preserves alpha.
    const fullBodyArtRes = await zeroDbRoutes.request(`http://localhost${fullBodyHref}&w=256`);
    expect(fullBodyArtRes.status).toBe(200);
    expect(fullBodyArtRes.headers.get("Content-Type")).toBe("image/webp");
    expect(fullBodyArtRes.headers.get(PROJECTION_HEADER)).toBe("hit");
    expect(fullBodyArtRes.headers.get(DATABASE_STATE_HEADER)).toBe("bypassed");
    const fullBodyMeta = await sharp(Buffer.from(await fullBodyArtRes.arrayBuffer())).metadata();
    expect(fullBodyMeta).toMatchObject({ format: "webp", width: 256, hasAlpha: true });

    const bodyArtRes = await zeroDbRoutes.request(
      `http://localhost/api/public/agents/${seeded.agentId}/art?kind=body`,
    );
    expect(bodyArtRes.status).toBe(200);
    expect(bodyArtRes.headers.get("Content-Type")).toBe("image/png");
    expect(bodyArtRes.headers.get(DATABASE_STATE_HEADER)).toBe("bypassed");

    const portraitArtRes = await zeroDbRoutes.request(
      `http://localhost/api/public/agents/${seeded.agentId}/art?kind=portrait`,
    );
    expect(portraitArtRes.status).toBe(200);
    expect(portraitArtRes.headers.get("Content-Type")).toBe("image/png");
    expect(portraitArtRes.headers.get(DATABASE_STATE_HEADER)).toBe("bypassed");

    // Raw artwork snapshot never stores raw `/api/agent-profiles/images/...` draft URLs and validator rejects invalid published refs.
    const rawArtSnap = (await store.get(PROJECTION_KEYS.agentArtworkById(seeded.agentId)))!.body;
    expect(rawArtSnap).not.toContain("/api/agent-profiles/images/");
    const parsedArt = JSON.parse(rawArtSnap) as Record<string, unknown>;
    expect(() =>
      assertPublicAgentArtworkSourceSnapshot({ ...parsedArt, fullBodyUrl: bodyUrl }),
    ).toThrow(/draft/i);
    expect(() =>
      assertPublicAgentArtworkSourceSnapshot({ ...parsedArt, fullBodyUrl: "public-agent-image:not-a-hash" }),
    ).toThrow(/invalid published image/i);
  });

  test("serves full multi-page cursor pagination on GET /api/players/:identifier/history with 0 DB queries across all game filters", async () => {
    const seeded = await seedPublicUserAndAgent({
      handle: "prolific-architect",
      displayName: "Prolific Architect",
      agentName: "Prolific Agent",
    });
    const opponent = await seedPublicUserAndAgent({
      handle: "opponent-architect",
      displayName: "Opponent Architect",
      agentName: "Opponent Agent",
    });

    // Seed 21 completed public Influence games and 4 completed public Werewolf games (25 total: page 1 = 20, page 2 = 5).
    const gameRows: Array<typeof schema.games.$inferInsert> = [];
    const playerRows: Array<typeof schema.gamePlayers.$inferInsert> = [];
    for (let i = 0; i < 21; i += 1) {
      const id = randomUUID();
      const createdAt = new Date(Date.UTC(2026, 11, 1, 0, i, 0)).toISOString();
      const endedAt = new Date(Date.UTC(2026, 11, 1, 1, i, 0)).toISOString();
      gameRows.push({
        id,
        slug: `history-inf-${String(i).padStart(2, "0")}`,
        gameKind: "influence",
        trackType: "custom",
        status: "completed",
        config: PUBLIC_GAME_CONFIG,
        createdAt,
        endedAt,
      });
      playerRows.push({
        id: randomUUID(),
        gameId: id,
        userId: seeded.userId,
        agentProfileId: seeded.agentId,
        persona: JSON.stringify({ name: "Prolific Agent", personality: "honest" }),
        agentConfig: "{}",
      });
    }
    await db.insert(schema.games).values(gameRows);
    await db.insert(schema.gamePlayers).values(playerRows);
    for (let i = 0; i < 4; i += 1) {
      await insertWerewolfGame(seeded.agentId, opponent.agentId, `history-ww-${String(i).padStart(2, "0")}`);
    }

    const liveRoutes = createPublicPlayerRoutes(db, { store });
    const zeroRoutes = createPublicPlayerRoutes(throwingDbProxy(), { store });

    // Prime player history projection via first-page miss.
    const primeRes = await liveRoutes.request(`http://localhost/api/players/${seeded.handle}/history`);
    expect(primeRes.status).toBe(200);
    expect(primeRes.headers.get(PROJECTION_HEADER)).toBe("miss");
    const primeBody = (await primeRes.json()) as {
      items: Array<{ gameSlug: string }>;
      nextCursor: string | null;
    };
    expect(primeBody.items).toHaveLength(20);
    expect(primeBody.nextCursor).toBeTruthy();

    // Page 1 and Page 2 both serve directly from S3 with 0 DB queries.
    const page1Hit = await zeroRoutes.request(`http://localhost/api/players/${seeded.handle}/history`);
    expect(page1Hit.status).toBe(200);
    expect(page1Hit.headers.get(PROJECTION_HEADER)).toBe("hit");
    expect(page1Hit.headers.get(DATABASE_STATE_HEADER)).toBe("bypassed");
    const page1 = (await page1Hit.json()) as {
      items: Array<{ gameSlug: string }>;
      nextCursor: string | null;
    };
    expect(page1.items).toEqual(primeBody.items);
    expect(page1.nextCursor).toBe(primeBody.nextCursor);

    const page2Hit = await zeroRoutes.request(
      `http://localhost/api/players/${seeded.handle}/history?cursor=${encodeURIComponent(page1.nextCursor!)}`,
    );
    expect(page2Hit.status).toBe(200);
    expect(page2Hit.headers.get(PROJECTION_HEADER)).toBe("hit");
    expect(page2Hit.headers.get(DATABASE_STATE_HEADER)).toBe("bypassed");
    const page2 = (await page2Hit.json()) as {
      items: Array<{ gameSlug: string }>;
      nextCursor: string | null;
    };
    expect(page2.items).toHaveLength(5);
    expect(page2.nextCursor).toBeNull();
    const combinedSlugs = [...page1.items, ...page2.items].map((item) => item.gameSlug);
    expect(new Set(combinedSlugs).size).toBe(25);

    // Filtered game=influence (2 pages: 20 + 1) and game=werewolf (4 items) also serve from S3 with 0 DB queries.
    const influencePage1Res = await zeroRoutes.request(
      `http://localhost/api/players/${seeded.publicId}/history?game=influence`,
    );
    expect(influencePage1Res.status).toBe(200);
    expect(influencePage1Res.headers.get(PROJECTION_HEADER)).toBe("hit");
    expect(influencePage1Res.headers.get(DATABASE_STATE_HEADER)).toBe("bypassed");
    const influencePage1 = (await influencePage1Res.json()) as { items: unknown[]; nextCursor: string | null };
    expect(influencePage1.items).toHaveLength(20);
    expect(influencePage1.nextCursor).toBeTruthy();

    const influencePage2Res = await zeroRoutes.request(
      `http://localhost/api/players/${seeded.publicId}/history?game=influence&cursor=${encodeURIComponent(influencePage1.nextCursor!)}`,
    );
    expect(influencePage2Res.status).toBe(200);
    expect(influencePage2Res.headers.get(PROJECTION_HEADER)).toBe("hit");
    expect(influencePage2Res.headers.get(DATABASE_STATE_HEADER)).toBe("bypassed");
    const influencePage2 = (await influencePage2Res.json()) as { items: unknown[]; nextCursor: string | null };
    expect(influencePage2.items).toHaveLength(1);
    expect(influencePage2.nextCursor).toBeNull();

    const werewolfHit = await zeroRoutes.request(
      `http://localhost/api/players/${seeded.publicId}/history?game=werewolf`,
    );
    expect(werewolfHit.status).toBe(200);
    expect(werewolfHit.headers.get(PROJECTION_HEADER)).toBe("hit");
    expect(werewolfHit.headers.get(DATABASE_STATE_HEADER)).toBe("bypassed");
    const werewolfBody = (await werewolfHit.json()) as { items: unknown[]; nextCursor: string | null };
    expect(werewolfBody.items).toHaveLength(4);
    expect(werewolfBody.nextCursor).toBeNull();
  });
});
