import { hashAccountEmail } from "../lib/verified-email.js";
import { loadPayloads } from "../services/payload-storage.js";
import { describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { schema, type DrizzleDB } from "../db/index.js";
import { createAcceptedTestProfile as createOwnedAgentProfile } from "./test-utils.js";
import {
  PUBLIC_SEASON_GAME_PAGE_SIZE,
  PUBLIC_SEASON_GAMES_MAX_LIMIT,
  encodePublicSeasonGamesCursor,
  getPublicSeasonGames,
  exportOwnedSeasonReceipts,
  getOwnedAgentSeasonAnalysis,
  getProducerSeasonDiagnostics,
  getCurrentPublicSeasonDashboard,
  getPublicSeasonDashboard,
  getPublicGameCompetitionReceipts,
} from "../services/season-read-model.js";
import {
  createMemoryPublicProjectionStore,
  PROJECTION_KEYS,
  readPublicSeasonBundleSnapshot,
} from "../services/public-read-projections.js";
import { PROJECTION_HEADER } from "../lib/public-projection-http.js";
import { DATABASE_STATE_HEADER } from "../middleware/database-wake.js";
import {
  closeSeason,
  createSeason,
  finalizeSeason,
} from "../services/seasons.js";
import { ProductionGameMcpReadModel } from "../game-mcp/read-model.js";
import { createSeasonRoutes } from "../routes/seasons.js";
import { setupTestDB } from "./test-utils.js";

describe("season read model", () => {
  test("season game discovery is public, season-specific and metadata-only", async () => {
    const db = await setupTestDB();
    const owner = await insertUser(db, "Discovery owner");
    await db.insert(schema.seasons).values([{id:"discovery",slug:"discovery-season",name:"Discovery",status:"active",createdById:owner},{id:"elsewhere",slug:"elsewhere",name:"Other",status:"final",createdById:owner}]);
    await db.insert(schema.games).values([
      {id:"live",slug:"live",seasonId:"discovery",status:"in_progress",gameKind:"influence",config:"{}"},
      {id:"replay",slug:"replay",seasonId:"discovery",status:"completed",gameKind:"werewolf",config:"{}"},
      {id:"waiting",slug:"waiting",seasonId:"discovery",status:"waiting",config:"{}"},
      {id:"hidden",slug:"hidden",seasonId:"discovery",status:"completed",config:"{}",hiddenAt:new Date().toISOString()},
      {id:"invalid-visibility",slug:"invalid-visibility",seasonId:"discovery",config:JSON.stringify({visibility:null})},
      {id:"other",slug:"other",seasonId:"elsewhere",config:"{}"},
      {id:"event",slug:"event",seasonId:null,config:"{}"},
    ]);
    const result=await getPublicSeasonGames(db,"discovery-season");
    expect(result?.games.map(game=>game.id)).toEqual(["live","replay","waiting"]);
    expect(Object.keys(result!.games[0]!).sort()).toEqual(["id","slug","gameKind","status","createdAt","startedAt","endedAt"].sort());
    expect(await getPublicSeasonGames(db,"missing")).toBeNull();
    const app=createSeasonRoutes(db);
    const response=await app.request("/api/seasons/discovery-season/games");
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
  });

  test("selects the current season with active, closing, then final precedence", async () => {
    const db = await setupTestDB();
    const ownerId = await insertUser(db, "Season owner");
    await db.insert(schema.seasons).values([
      {
        id: "final-season",
        slug: "final-season",
        name: "Final Season",
        status: "final",
        createdById: ownerId,
        createdAt: "2026-07-01T00:00:00.000Z",
      },
      {
        id: "closing-season",
        slug: "closing-season",
        name: "Closing Season",
        status: "closing",
        createdById: ownerId,
        createdAt: "2026-07-02T00:00:00.000Z",
      },
      {
        id: "active-season",
        slug: "active-season",
        name: "Active Season",
        status: "active",
        createdById: ownerId,
        createdAt: "2026-07-03T00:00:00.000Z",
      },
    ]);

    expect((await getCurrentPublicSeasonDashboard(db))?.season.slug).toBe("active-season");
    await db.delete(schema.seasons).where(eq(schema.seasons.id, "active-season"));
    expect((await getCurrentPublicSeasonDashboard(db))?.season.slug).toBe("closing-season");
    await db.delete(schema.seasons).where(eq(schema.seasons.id, "closing-season"));
    expect((await getCurrentPublicSeasonDashboard(db))?.season.slug).toBe("final-season");
  });

  test("derives both crowns and exact Architect weights from eligible receipts", async () => {
    const fixture = await seedStandingsFixture();
    const dashboard = await getPublicSeasonDashboard(fixture.db, fixture.seasonSlug);

    expect(dashboard?.agentStandings.map((standing) => [standing.agentName, standing.totalPoints])).toEqual([
      ["Alpha", 120],
      ["Solo", 112],
      ["Beta", 44],
      ["Gamma", 40],
      ["Delta", 6],
    ]);
    expect(dashboard?.architectStandings[0]).toMatchObject({
      owner: { displayName: "Architect A" },
      totalPointsHundredths: 15200,
      contributions: [
        { agentName: "Alpha", sourcePoints: 120, weightPercent: 100, weightedPointsHundredths: 12000 },
        { agentName: "Beta", sourcePoints: 44, weightPercent: 50, weightedPointsHundredths: 2200 },
        { agentName: "Gamma", sourcePoints: 40, weightPercent: 25, weightedPointsHundredths: 1000 },
      ],
    });
    assertNoHiddenCompetitionEvidence(dashboard);
  });

  test("returns owner-only revision analysis without classifier or hidden rating fields", async () => {
    const fixture = await seedStandingsFixture();
    const allowed = await getOwnedAgentSeasonAnalysis(fixture.db, {
      seasonIdOrSlug: fixture.seasonSlug,
      agentId: fixture.alphaId,
      ownerId: fixture.ownerA,
    });
    const denied = await getOwnedAgentSeasonAnalysis(fixture.db, {
      seasonIdOrSlug: fixture.seasonSlug,
      agentId: fixture.alphaId,
      ownerId: fixture.ownerB,
    });

    expect(allowed).toMatchObject({
      agent: { id: fixture.alphaId, name: "Alpha" },
      summary: { totalPoints: 120, gamesPlayed: 1, wins: 1 },
    });
    expect(allowed?.revisions).toHaveLength(1);
    assertNoHiddenCompetitionEvidence(allowed);
    expect(denied).toBeNull();
  });

  test("adds the agent's current season total to game receipts", async () => {
    const fixture = await seedStandingsFixture();
    const alpha = (await fixture.db.select().from(schema.agentProfiles))
      .find((profile) => profile.id === fixture.alphaId)!;
    const laterGameId = randomUUID();
    await fixture.db.insert(schema.games).values({
      id: laterGameId,
      slug: `later-${laterGameId}`,
      config: "{}",
      status: "completed",
      trackType: "free",
      seasonId: fixture.seasonId,
      minPlayers: 4,
      maxPlayers: 4,
      endedAt: "2026-07-20T00:00:00.000Z",
    });
    await fixture.db.insert(schema.competitionReceipts).values({
      id: randomUUID(),
      seasonId: fixture.seasonId,
      gameId: laterGameId,
      ownerId: fixture.ownerA,
      agentProfileId: fixture.alphaId,
      agentRevisionId: alpha.currentRevisionId!,
      ownerDisplayNameSnapshot: "Architect A",
      agentNameSnapshot: "Alpha",
      eligibilityStatus: "eligible",
      lobbySize: 4,
      placement: 3,
      basePoints: 5,
      fieldBonus: 0,
      totalPoints: 5,
      scoringPolicyVersion: "season-scoring-v1",
      earnedAt: "2026-07-20T00:00:00.000Z",
    });

    const game = await getPublicGameCompetitionReceipts(
      fixture.db,
      fixture.seasonSlug,
      fixture.firstGameId,
    );

    expect(game?.receipts[0]).toMatchObject({
      agentName: "Alpha",
      totalPoints: 120,
      seasonTotalPoints: 125,
    });
  });

  test("exports bounded owner data with JSON parity and spreadsheet-safe CSV", async () => {
    const fixture = await seedStandingsFixture({ injectedName: true });
    const json = await exportOwnedSeasonReceipts(fixture.db, {
      seasonIdOrSlug: fixture.seasonSlug,
      ownerId: fixture.ownerA,
      format: "json",
    });
    const csv = await exportOwnedSeasonReceipts(fixture.db, {
      seasonIdOrSlug: fixture.seasonSlug,
      ownerId: fixture.ownerA,
      format: "csv",
      limit: 2,
    });

    expect(json?.rowCount).toBe(4);
    expect(JSON.parse(json!.body).receipts).toHaveLength(4);
    expect(csv).toMatchObject({ rowCount: 2, truncated: true, contentType: "text/csv" });
    expect(csv?.body).toContain("'=SUM(A1:A2)");
    expect(csv?.body.split("\n")).toHaveLength(3);

    const oneAgent = await exportOwnedSeasonReceipts(fixture.db, {
      seasonIdOrSlug: fixture.seasonSlug,
      ownerId: fixture.ownerA,
      agentId: fixture.alphaId,
      format: "json",
    });
    expect(oneAgent?.rowCount).toBe(1);
  });

  test("keeps private evidence available only through the producer read", async () => {
    const fixture = await seedStandingsFixture();
    const producer = await getProducerSeasonDiagnostics(fixture.db, fixture.seasonSlug);
    expect(producer?.ratings[0]).toMatchObject({ mu: 25, sigma: 25 / 3 });
    expect(producer?.receiptEvidence[0]?.opponentRatings).toEqual([{ mu: 25, sigma: 25 / 3 }]);
    expect(producer?.ratingEvents.some((event) =>
      event.eventType === "revision_recalibration"
      && event.evidence.classification === "producer-only"
    )).toBe(true);
    expect(producer?.ratingSnapshots).toEqual([]);
  });

  test("readiness ignores cancelled seats and requires at least one eligible receipt", async () => {
    const cancelledFixture = await seedStandingsFixture();
    const cancelledGameId = randomUUID();
    await cancelledFixture.db.insert(schema.games).values({
      id: cancelledGameId,
      slug: `cancelled-${cancelledGameId}`,
      config: "{}",
      status: "cancelled",
      trackType: "free",
      seasonId: cancelledFixture.seasonId,
      minPlayers: 4,
      maxPlayers: 4,
    });
    await cancelledFixture.db.insert(schema.gamePlayers).values({
      id: randomUUID(),
      gameId: cancelledGameId,
      userId: cancelledFixture.ownerA,
      agentProfileId: cancelledFixture.alphaId,
      persona: "{}",
      agentConfig: "{}",
    });
    await cancelledFixture.db.update(schema.seasons).set({ status: "closing" });
    expect((await getProducerSeasonDiagnostics(
      cancelledFixture.db, cancelledFixture.seasonSlug,
    ))?.readiness).toMatchObject({ unsettledOwnedSeats: 0, canFinalize: true });

    const ineligibleFixture = await seedStandingsFixture();
    await ineligibleFixture.db.update(schema.seasons).set({ status: "closing" });
    await ineligibleFixture.db.update(schema.competitionReceipts)
      .set({
        eligibilityStatus: "ineligible",
        eligibilityReason: "test",
        placement: null,
        basePoints: 0,
        fieldBonus: 0,
        totalPoints: 0,
      });
    expect((await getProducerSeasonDiagnostics(
      ineligibleFixture.db, ineligibleFixture.seasonSlug,
    ))?.readiness.canFinalize).toBe(false);
  });

  test("reconciles four field combinations across REST, MCP, JSON, and CSV", async () => {
    const fixture = await seedStandingsFixture();
    await closeSeason(fixture.db, fixture.seasonId, "2026-07-20T00:00:00.000Z");
    await finalizeSeason(fixture.db, fixture.seasonId, "2026-07-21T00:00:00.000Z");
    const restResponse = await createSeasonRoutes(fixture.db).request(
      `/api/seasons/${fixture.seasonSlug}`,
    );
    expect(restResponse.status).toBe(200);
    const rest = await restResponse.json() as Awaited<ReturnType<typeof getPublicSeasonDashboard>>;
    const mcp = await new ProductionGameMcpReadModel(fixture.db).readSeason(fixture.seasonSlug);
    const jsonExport = await exportOwnedSeasonReceipts(fixture.db, {
      seasonIdOrSlug: fixture.seasonSlug,
      ownerId: fixture.ownerA,
      format: "json",
    });
    const csvExport = await exportOwnedSeasonReceipts(fixture.db, {
      seasonIdOrSlug: fixture.seasonSlug,
      ownerId: fixture.ownerA,
      format: "csv",
    });

    expect(rest).not.toBeNull();
    expect(rest!.schemaVersion).toBe(2);
    expect(mcp.agentStandings).toEqual(rest!.agentStandings);
    expect(mcp.architectStandings).toEqual(rest!.architectStandings);
    expect(rest!.honors?.agentChampion.agentId).toBe(rest!.agentStandings[0]!.agentId);
    expect(rest!.honors?.architectChampion.owner?.publicId).toBe(
      rest!.architectStandings[0]!.owner?.publicId,
    );
    const jsonReceipts = (JSON.parse(jsonExport!.body) as {
      receipts: Array<{ agentId: string; totalPoints: number; lobbySize: number; fieldBonus: number }>;
    }).receipts;
    expect(new Set(jsonReceipts.map((receipt) =>
      `${receipt.lobbySize}:${receipt.fieldBonus > 0 ? "bonus" : "baseline"}`
    )).size).toBeGreaterThanOrEqual(4);
    const ownerAPublicId = (await fixture.db.select({
      publicId: schema.users.publicId,
    }).from(schema.users).where(eq(schema.users.id, fixture.ownerA)).limit(1))[0]!.publicId;
    const alphaStanding = rest!.agentStandings.find((standing) =>
      standing.owner?.publicId === ownerAPublicId
      && standing.agentId === fixture.alphaId)!;
    expect(alphaStanding.totalPoints).toBe(
      jsonReceipts.filter((receipt) => receipt.agentId === fixture.alphaId)
        .reduce((sum, receipt) => sum + receipt.totalPoints, 0),
    );
    const totalPointsColumn = csvExport!.body.split("\n")[0]!.split(",").indexOf("totalPoints");
    const csvTotal = csvExport!.body.split("\n").slice(1).reduce((sum, line) => {
      const cell = line.split(",")[totalPointsColumn] ?? "0";
      return sum + Number(cell.replaceAll('"', ""));
    }, 0);
    expect(csvTotal).toBe(jsonReceipts.reduce((sum, receipt) => sum + receipt.totalPoints, 0));
    const publicGame = await getPublicGameCompetitionReceipts(
      fixture.db, fixture.seasonSlug, fixture.firstGameId,
    );
    expect(publicGame?.receipts[0]?.owner?.publicId).toBe(ownerAPublicId);
    expect(JSON.stringify(publicGame)).not.toContain("revisionId");
    expect(JSON.stringify(rest)).not.toContain('"ownerId"');
    expect(JSON.stringify(publicGame)).not.toContain('"ownerId"');
    expect(JSON.parse(jsonExport!.body).receipts[0]).toHaveProperty("revisionId");
    assertNoHiddenCompetitionEvidence(rest);
    assertNoHiddenCompetitionEvidence(mcp);
    assertNoHiddenCompetitionEvidence(JSON.parse(jsonExport!.body));
  });

  test("paginates /api/seasons/:slug/games past 24 games without truncation and supports limit up to 100", async () => {
    const db = await setupTestDB();
    const owner = await insertUser(db, "Pagination owner");
    await db.insert(schema.seasons).values([
      { id: "season-big", slug: "season-big", name: "Big Season", status: "final", createdById: owner },
      { id: "season-other", slug: "season-other", name: "Other Season", status: "active", createdById: owner },
    ]);
    const totalGames = 85;
    const seeded = Array.from({ length: totalGames }, (_, i) => ({
      id: `s-game-${String(i).padStart(3, "0")}`,
      slug: `s-room-${String(i).padStart(3, "0")}`,
      seasonId: "season-big",
      gameKind: "influence" as const,
      status:
        i < 2
          ? ("in_progress" as const)
          : i < 80
            ? ("completed" as const)
            : i < 83
              ? ("waiting" as const)
              : ("cancelled" as const),
      config: "{}",
      // Include timestamp ties to prove deterministic (rank, createdAt, id) cursor seeking.
      createdAt: new Date(Date.UTC(2026, 6, 1, 0, 0, Math.floor(i / 2))).toISOString(),
      startedAt: i < 80 ? new Date(Date.UTC(2026, 6, 1, 0, 5, Math.floor(i / 2))).toISOString() : null,
      endedAt: i >= 2 && i < 80 ? new Date(Date.UTC(2026, 6, 1, 0, 30, Math.floor(i / 2))).toISOString() : null,
    }));
    await db.insert(schema.games).values([
      ...seeded,
      {
        id: "s-game-hidden",
        slug: "s-game-hidden",
        seasonId: "season-big",
        gameKind: "influence",
        status: "completed",
        config: "{}",
        hiddenAt: "2026-07-02T00:00:00.000Z",
      },
      {
        id: "s-game-other-season",
        slug: "s-game-other-season",
        seasonId: "season-other",
        gameKind: "influence",
        status: "completed",
        config: "{}",
      },
    ]);

    const store = createMemoryPublicProjectionStore();
    const app = createSeasonRoutes(db, { store });

    // 1. Default page returns 24 games + non-null nextCursor; walking cursors retrieves all 85 with 0 duplicates.
    const defaultWalkIds: string[] = [];
    let cursor: string | null = null;
    let pages = 0;
    do {
      const url = cursor
        ? `/api/seasons/season-big/games?cursor=${encodeURIComponent(cursor)}`
        : "/api/seasons/season-big/games";
      const res = await app.request(url);
      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        seasonId: string;
        games: Array<{ id: string }>;
        nextCursor: string | null;
      };
      expect(body.seasonId).toBe("season-big");
      expect(body.games.length).toBeGreaterThan(0);
      expect(body.games.length).toBeLessThanOrEqual(PUBLIC_SEASON_GAME_PAGE_SIZE);
      expect(body.nextCursor).not.toBe(cursor);
      defaultWalkIds.push(...body.games.map((game) => game.id));
      cursor = body.nextCursor;
      pages++;
    } while (cursor && pages < 10);

    expect(cursor).toBeNull();
    expect(pages).toBe(Math.ceil(totalGames / PUBLIC_SEASON_GAME_PAGE_SIZE));
    expect(defaultWalkIds).toHaveLength(totalGames);
    expect(new Set(defaultWalkIds).size).toBe(totalGames);
    expect(defaultWalkIds).not.toContain("s-game-hidden");
    expect(defaultWalkIds).not.toContain("s-game-other-season");

    // 2. Single request with ?limit=100 retrieves all 85 games without silent 24-game cap.
    const allRes = await app.request(`/api/seasons/season-big/games?limit=${PUBLIC_SEASON_GAMES_MAX_LIMIT}`);
    expect(allRes.status).toBe(200);
    const allBody = (await allRes.json()) as {
      seasonId: string;
      games: Array<{ id: string }>;
      nextCursor: string | null;
    };
    expect(allBody.games.map((game) => game.id)).toEqual(defaultWalkIds);
    expect(allBody.nextCursor).toBeNull();

    // 3. Multi-page walk with custom limit=30 produces exact same order across 3 pages.
    const customWalkIds: string[] = [];
    cursor = null;
    pages = 0;
    do {
      const params = new URLSearchParams({ limit: "30" });
      if (cursor) params.set("cursor", cursor);
      const res = await app.request(`/api/seasons/season-big/games?${params}`);
      expect(res.status).toBe(200);
      const body = (await res.json()) as { games: Array<{ id: string }>; nextCursor: string | null };
      customWalkIds.push(...body.games.map((game) => game.id));
      cursor = body.nextCursor;
      pages++;
    } while (cursor && pages < 10);
    expect(pages).toBe(3);
    expect(customWalkIds).toEqual(defaultWalkIds);

    // 4. Cached default first page serves from S3 bundle with 0 DB queries and preserves nextCursor.
    const zeroDb = new Proxy(
      {},
      {
        get(_target, prop) {
          throw new Error(`Unexpected DB access: ${String(prop)}`);
        },
      },
    ) as DrizzleDB;
    const cachedApp = createSeasonRoutes(zeroDb, { store });
    const hitRes = await cachedApp.request("/api/seasons/season-big/games");
    expect(hitRes.status).toBe(200);
    expect(hitRes.headers.get(PROJECTION_HEADER)).toBe("hit");
    expect(hitRes.headers.get(DATABASE_STATE_HEADER)).toBe("bypassed");
    const hitBody = (await hitRes.json()) as { games: Array<{ id: string }>; nextCursor: string | null };
    expect(hitBody.games).toHaveLength(PUBLIC_SEASON_GAME_PAGE_SIZE);
    expect(hitBody.nextCursor).toBeTruthy();

    // 5. Legacy S3 bundle missing gamesNextCursor with 24 rows falls back to DB instead of silently truncating.
    const bundleKey = PROJECTION_KEYS.seasonBundleBySlug("season-big");
    const existingBundle = await readPublicSeasonBundleSnapshot(db, "season-big", { store });
    const legacySnapshot = { ...existingBundle.data };
    delete legacySnapshot.gamesNextCursor;
    await store.put(bundleKey, JSON.stringify(legacySnapshot));
    const legacyRes = await app.request("/api/seasons/season-big/games");
    expect(legacyRes.status).toBe(200);
    expect(legacyRes.headers.get(PROJECTION_HEADER)).toBe("miss");
    const legacyBody = (await legacyRes.json()) as { games: Array<{ id: string }>; nextCursor: string | null };
    expect(legacyBody.games).toHaveLength(PUBLIC_SEASON_GAME_PAGE_SIZE);
    expect(legacyBody.nextCursor).toBeTruthy();

    // 6. Invalid queries and cross-season cursors fail closed with HTTP 400.
    const otherSeasonCursor = encodePublicSeasonGamesCursor("season-other", {
      rank: 1,
      createdAt: "2026-07-01T00:00:00.000Z",
      id: "s-game-other-season",
    });
    for (const badPath of [
      "/api/seasons/season-big/games?limit=0",
      "/api/seasons/season-big/games?limit=101",
      "/api/seasons/season-big/games?limit=200",
      "/api/seasons/season-big/games?limit=abc",
      "/api/seasons/season-big/games?cursor=not-valid-base64",
      `/api/seasons/season-big/games?cursor=${encodeURIComponent(otherSeasonCursor)}`,
      "/api/seasons/season-big/games?offset=24",
    ]) {
      const badRes = await app.request(badPath);
      expect(badRes.status).toBe(400);
    }
    expect((await app.request("/api/seasons/nonexistent-season/games?limit=50")).status).toBe(404);
  });
});

async function seedStandingsFixture(options: { injectedName?: boolean } = {}) {
  const db = await setupTestDB();
  const ownerA = await insertUser(db, "Architect A");
  const ownerB = await insertUser(db, "Architect B");
  const agents = await Promise.all([
    createAgent(db, ownerA, options.injectedName ? "=SUM(A1:A2)" : "Alpha"),
    createAgent(db, ownerA, "Beta"),
    createAgent(db, ownerA, "Gamma"),
    createAgent(db, ownerA, "Delta"),
    createAgent(db, ownerB, "Solo"),
  ]);
  const [alpha, beta, gamma, delta, solo] = agents;
  const season = await createSeason(db, {
    slug: `read-model-${randomUUID()}`,
    name: "Read Model Season",
    createdById: ownerA,
  });
  const lobbySizes = [4, 8, 12, 4, 8];
  const placements = [1, 2, 3, 3, 1];
  const basePoints = [100, 37, 33, 6, 100];
  const fieldBonuses = [20, 7, 7, 0, 12];
  const awards = basePoints.map((base, index) => base + fieldBonuses[index]!);
  let firstGameId: string | null = null;
  for (let index = 0; index < agents.length; index += 1) {
    const agent = agents[index]!;
    const gameId = randomUUID();
    firstGameId ??= gameId;
    await db.insert(schema.games).values({
      id: gameId,
      slug: `source-${index}-${gameId}`,
      config: "{}",
      status: "completed",
      trackType: "free",
      seasonId: season.id,
      minPlayers: lobbySizes[index]!,
      maxPlayers: lobbySizes[index]!,
      endedAt: `2026-07-${String(10 + index).padStart(2, "0")}T00:00:00.000Z`,
    });
    const receiptId = randomUUID();
    const totalPoints = awards[index]!;
    await db.insert(schema.competitionReceipts).values({
      id: receiptId,
      seasonId: season.id,
      gameId,
      ownerId: agent.ownerId,
      agentProfileId: agent.profile.id,
      agentRevisionId: agent.revisionId,
      ownerDisplayNameSnapshot: agent.ownerId === ownerA ? "Architect A" : "Architect B",
      agentNameSnapshot: agent.profile.name,
      eligibilityStatus: "eligible",
      lobbySize: lobbySizes[index]!,
      placement: placements[index]!,
      basePoints: basePoints[index]!,
      fieldBonus: fieldBonuses[index]!,
      totalPoints,
      accountRatingDelta: index - 2,
      scoringPolicyVersion: "season-scoring-v1",
      earnedAt: `2026-07-${String(10 + index).padStart(2, "0")}T00:00:00.000Z`,
    });
    await db.insert(schema.competitionReceiptEvidence).values({
      receiptId,
      ratingPolicyVersion: "competition-rating-v1",
      pregameRating: { mu: 25, sigma: 25 / 3 },
      postgameRating: { mu: 26, sigma: 8 },
      opponentRatings: [{ mu: 25, sigma: 25 / 3 }],
      fieldStrengthEvidence: {
        bonusRate: fieldBonuses[index]! / basePoints[index]!,
      },
    });
    await db.insert(schema.competitionRatingEvents).values({
      id: randomUUID(),
      idempotencyKey: `read-model:${agent.profile.id}`,
      agentProfileId: agent.profile.id,
      agentRevisionId: agent.revisionId,
      seasonId: season.id,
      gameId,
      eventType: "game_result",
      beforeMu: 25,
      beforeSigma: 25 / 3,
      afterMu: 26,
      afterSigma: 8,
      ratingPolicyVersion: "competition-rating-v1",
      revisionPolicyVersion: "agent-revision-v1",
      evidence: {},
    });
    await db.insert(schema.agentCompetitionRatings).values({
      agentProfileId: agent.profile.id,
      effectiveRevisionId: agent.revisionId,
      mu: 25,
      sigma: 25 / 3,
      gamesPlayed: 1,
      ratingPolicyVersion: "competition-rating-v1",
    });
  }
  await db.insert(schema.competitionRatingEvents).values({
    id: randomUUID(),
    idempotencyKey: `read-model:revision:${alpha!.profile.id}`,
    agentProfileId: alpha!.profile.id,
    agentRevisionId: alpha!.revisionId,
    seasonId: null,
    gameId: null,
    eventType: "revision_recalibration",
    beforeMu: 25,
    beforeSigma: 7,
    afterMu: 25,
    afterSigma: 8,
    ratingPolicyVersion: "competition-rating-v1",
    revisionPolicyVersion: "agent-revision-v1",
    evidence: { classification: "producer-only" },
  });
  return {
    db,
    ownerA,
    ownerB,
    seasonSlug: season.slug,
    seasonId: season.id,
    firstGameId: firstGameId!,
    alphaId: alpha!.profile.id,
    betaId: beta!.profile.id,
    gammaId: gamma!.profile.id,
    deltaId: delta!.profile.id,
    soloId: solo!.profile.id,
  };
}

function assertNoHiddenCompetitionEvidence(value: unknown): void {
  const serialized = JSON.stringify(value);
  for (const forbidden of [
    '"mu"',
    '"sigma"',
    '"expected"',
    '"opponentRatings"',
    '"ratingBefore"',
    '"ratingAfter"',
    '"magnitude"',
  ]) {
    expect(serialized).not.toContain(forbidden);
  }
}

async function createAgent(db: DrizzleDB, ownerId: string, name: string) {
  const profile = (await createOwnedAgentProfile(db, { userId: ownerId }, {
    name,
    personality: `${name} personality`,
  })).profile;
  const revision = (await loadPayloads(db.select().from(schema.agentRevisions)))
    .find((candidate) => candidate.agentProfileId === profile.id)!;
  return { ownerId, profile, revisionId: revision.id };
}

async function insertUser(db: DrizzleDB, displayName: string): Promise<string> {
  const id = randomUUID();
  await db.insert(schema.users).values({ id, displayName, legacyEmailHash: hashAccountEmail(`${id}@example.test`) });
  return id;
}
