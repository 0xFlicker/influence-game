import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { gameModelPolicy } from "@influence/engine/game-model-routing";
import { schema, type DrizzleDB } from "../db/index.js";
import { seedRBAC } from "../db/rbac-seed.js";
import { createSessionToken } from "../middleware/auth.js";
import { createCustomGameRoutes } from "../routes/custom-games.js";
import { createModelPolicyRoutes } from "../routes/model-policy.js";
import { createProviderModelRoutes } from "../routes/provider-models.js";
import { createOwnedAgentProfile } from "../services/agent-profile-management.js";
import { saveModelPreference, sealRosterModelRouting } from "../services/game-model-routing.js";
import { grantPurchasedCredits, readHouseCreditWallet } from "../services/house-credits.js";
import { recordCurrentLegalAcceptance } from "../services/legal-acceptance.js";
import { setupTestDB } from "./test-utils.js";

const TEST_JWT_SECRET = "model-policy-test-jwt-secret-at-least-32-chars";

describe("Admin Model Policy Control Plane & Custom Wizard Rules", () => {
  let db: DrizzleDB;
  let originalJwtSecret: string | undefined;

  async function createUser(opts?: { admin?: boolean; credits?: number }) {
    const id = randomUUID();
    await db.insert(schema.users).values({
      id,
      publicId: randomUUID(),
      displayName: opts?.admin ? "Admin Operator" : "Standard Player",
    });
    await recordCurrentLegalAcceptance(
      db,
      id,
      "account_creation",
      "a".repeat(40),
    );
    if (opts?.admin) {
      const [adminRole] = await db
        .select({ id: schema.roles.id })
        .from(schema.roles)
        .where(eq(schema.roles.name, "admin"))
        .limit(1);
      if (!adminRole) throw new Error("admin role missing");
      await db.insert(schema.userRoles).values({
        userId: id,
        roleId: adminRole.id,
      });
    }
    if (opts?.credits && opts.credits > 0) {
      await db.transaction(async (tx) => {
        await grantPurchasedCredits(tx, {
          ledgerId: `seed-${id}-${opts.credits}`,
          userId: id,
          credits: opts.credits!,
          description: "Test credit grant",
        });
      });
    }
    const token = await createSessionToken(id);
    return { id, token };
  }

  beforeEach(async () => {
    originalJwtSecret = process.env.JWT_SECRET;
    process.env.JWT_SECRET = TEST_JWT_SECRET;
    db = await setupTestDB();
    await seedRBAC(db);
  });

  afterEach(() => {
    if (originalJwtSecret === undefined) {
      delete process.env.JWT_SECRET;
    } else {
      process.env.JWT_SECRET = originalJwtSecret;
    }
  });

  test("restricts /api/admin/model-policy to admins and sysops", async () => {
    const player = await createUser();
    const policyApp = createModelPolicyRoutes(db);

    const getRes = await policyApp.request("/api/admin/model-policy", {
      headers: { Authorization: `Bearer ${player.token}` },
    });
    expect(getRes.status).toBe(403);

    const putRes = await policyApp.request("/api/admin/model-policy", {
      method: "PUT",
      headers: {
        Authorization: `Bearer ${player.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ tierOverrides: {} }),
    });
    expect(putRes.status).toBe(403);

    const resetRes = await policyApp.request("/api/admin/model-policy/reset", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${player.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ scope: "all" }),
    });
    expect(resetRes.status).toBe(403);
  });

  test("applies per-game default overrides, live tier/price overrides, standard_only lobbying, and resets cleanly", async () => {
    const admin = await createUser({ admin: true });
    const host = await createUser({ credits: 1000 });
    const challenger = await createUser({ credits: 500 });
    const challengerAgent = await createOwnedAgentProfile(
      db,
      { userId: challenger.id },
      {
        name: "Policy Challenger",
        personality: "Observant strategist",
        gender: "non-binary",
        personaKey: "observer",
        creationRequestId: randomUUID(),
      },
    );

    const policyApp = createModelPolicyRoutes(db);
    const customApp = createCustomGameRoutes(db);
    const modelsApp = createProviderModelRoutes(db);

    // 1. Admin configures Werewolf promo-week default + promotes a Pro model to Free + prices a model as Frontier 100 cr
    const updateRes = await policyApp.request("/api/admin/model-policy", {
      method: "PUT",
      headers: {
        Authorization: `Bearer ${admin.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        werewolfManifest: [
          { catalogId: "openai:gpt-6.2-sol", reasoningPolicy: "medium" },
          { catalogId: "openai:gpt-6-luna", reasoningPolicy: "medium", maxCallsPerGame: 12 },
        ],
        tierOverrides: {
          "openai:gpt-6.1-terra": { tier: "free" },
          "katana:deepseek-v4-flash": { tier: "frontier", frontierAnchorCredits: 100 },
        },
      }),
    });
    expect(updateRes.status).toBe(200);
    const policyView = (await updateRes.json()) as {
      effective: {
        influenceDefault: Array<{ catalogId: string }>;
        werewolfDefault: Array<{ catalogId: string }>;
        werewolfHouse: Array<{ catalogId: string }>;
      };
      overrides: {
        werewolfManifest: Array<{ catalogId: string }> | null;
      };
      tierOverrides: Record<string, { tier: string; frontierAnchorCredits?: number }>;
    };
    expect(policyView.effective.werewolfDefault[0]?.catalogId).toBe("openai:gpt-6.2-sol");
    expect(policyView.effective.werewolfHouse[0]?.catalogId).toBe("openai:gpt-6.2-sol");
    expect(policyView.effective.influenceDefault[0]?.catalogId).toBe("openai:gpt-6-luna");
    expect(policyView.tierOverrides["openai:gpt-6.1-terra"]?.tier).toBe("free");
    expect(policyView.tierOverrides["katana:deepseek-v4-flash"]).toEqual({
      tier: "frontier",
      frontierAnchorCredits: 100,
    });

    // 2. Provider models inventory reflects live tiers & gameDefaults
    const invRes = await modelsApp.request("/api/provider-models", {
      headers: { Authorization: `Bearer ${host.token}` },
    });
    expect(invRes.status).toBe(200);
    const inventory = (await invRes.json()) as {
      gameDefaults: {
        influence: Array<{ catalogId: string }>;
        werewolf: Array<{ catalogId: string }>;
      };
      models: Array<{
        catalogId: string;
        pricingTier: string;
        entitled: boolean;
        frontierSeatCredits: { influence10p: number } | null;
      }>;
    };
    expect(inventory.gameDefaults.werewolf[0]?.catalogId).toBe("openai:gpt-6.2-sol");
    expect(inventory.gameDefaults.influence[0]?.catalogId).toBe("openai:gpt-6-luna");
    const terra = inventory.models.find((m) => m.catalogId === "openai:gpt-6.1-terra");
    expect(terra?.pricingTier).toBe("free");
    expect(terra?.entitled).toBe(true);
    const ds = inventory.models.find((m) => m.catalogId === "katana:deepseek-v4-flash");
    expect(ds?.pricingTier).toBe("frontier");
    expect(ds?.frontierSeatCredits?.influence10p).toBe(100);

    // 3. Quote endpoint surfaces featured roomDefaultModel & standardPlayerCredits
    const wwQuoteRes = await customApp.request(
      "/api/custom-games/quote?gameKind=werewolf&playerCount=8",
      { headers: { Authorization: `Bearer ${admin.token}` } },
    );
    expect(wwQuoteRes.status).toBe(200);
    const wwQuote = (await wwQuoteRes.json()) as {
      quotedCredits: number;
      standardPlayerCredits: number;
      operatorExempt: boolean;
      roomDefaultModel: { catalogId: string; isCustomOverride: boolean };
    };
    expect(wwQuote.operatorExempt).toBe(true);
    expect(wwQuote.quotedCredits).toBe(0);
    expect(wwQuote.standardPlayerCredits).toBe(130);
    expect(wwQuote.roomDefaultModel.catalogId).toBe("openai:gpt-6.2-sol");
    expect(wwQuote.roomDefaultModel.isCustomOverride).toBe(true);

    // 4. Creating a Werewolf custom game with modelRule: "standard_only" keeps promo default protected while excluding other paid models
    const createWwRes = await customApp.request("/api/custom-games", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${host.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        gameKind: "werewolf",
        visibility: "unlisted",
        modelRule: "standard_only",
        preset: "two_wolves",
        setup: { playerCount: 8, wolves: 2, seer: true, doctor: true, hunter: false },
      }),
    });
    expect(createWwRes.status).toBe(201);
    const createdWw = (await createWwRes.json()) as { id: string };
    const [wwRow] = await db
      .select()
      .from(schema.games)
      .where(eq(schema.games.id, createdWw.id))
      .limit(1);
    const wwPolicy = gameModelPolicy(JSON.parse(wwRow!.config) as Record<string, unknown>);
    expect(wwPolicy.defaultManifest[0]?.catalogId).toBe("openai:gpt-6.2-sol");
    expect(wwPolicy.excludedCatalogIds).not.toContain("openai:gpt-6.2-sol");
    expect(wwPolicy.excludedCatalogIds).not.toContain("openai:gpt-6.1-terra");
    expect(wwPolicy.excludedCatalogIds).toContain("katana:deepseek-v4-flash");
    expect(wwPolicy.excludedCatalogIds).toContain("anthropic:claude-opus-5-5");

    // 5. Creating an Influence custom game with modelRule: "standard_only" gracefully downgrades a Frontier seat at 0 cr on seal
    const createInfStdRes = await customApp.request("/api/custom-games", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${host.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        gameKind: "influence",
        visibility: "unlisted",
        modelRule: "standard_only",
        playerCount: 6,
        formatManifest: ["majority_elimination"],
      }),
    });
    expect(createInfStdRes.status).toBe(201);
    const createdInfStd = (await createInfStdRes.json()) as { id: string };
    const [infStdRow] = await db
      .select()
      .from(schema.games)
      .where(eq(schema.games.id, createdInfStd.id))
      .limit(1);
    const infStdConfig = JSON.parse(infStdRow!.config) as Record<string, unknown>;
    expect(infStdConfig.formatManifest).toEqual(["majority_elimination"]);

    const seatId = randomUUID();
    const downgraded: string[] = [];
    const sealedStd = await db.transaction(async (tx) =>
      sealRosterModelRouting(
        tx,
        infStdConfig,
        [
          {
            id: seatId,
            agentProfileId: challengerAgent.profile.id,
            modelPreference: { catalogId: "katana:deepseek-v4-flash", reasoningPolicy: "medium" },
          },
        ],
        false,
        {
          gameId: createdInfStd.id,
          gameKind: "influence",
          playerCount: 6,
          fallbackUnfundedSeats: true,
          onSeatDowngraded: async (items) => {
            downgraded.push(...items.map((item) => item.seatId));
          },
        },
      ),
    );
    expect(downgraded).toEqual([seatId]);
    expect(sealedStd.modelRouting.contestants?.[seatId]?.[0]?.catalogId).toBe(
      "openai:gpt-6-luna",
    );
    const walletAfterStd = await readHouseCreditWallet(db, challenger.id, { ledgerLimit: 0 });
    expect(walletAfterStd.totalCredits).toBe(500);

    // 6. Creating an Influence custom game with modelRule: "all" bills the live overridden Frontier anchor (6p = 60% of 100 = 60 cr)
    // Owner must explicitly accept the Frontier anchor price first (F-008).
    await saveModelPreference(
      db,
      challenger.id,
      challengerAgent.profile.id,
      { catalogId: "katana:deepseek-v4-flash" },
      { acceptedMaxFrontierAnchor: 100 },
    );
    const createInfAllRes = await customApp.request("/api/custom-games", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${host.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        gameKind: "influence",
        visibility: "public",
        modelRule: "all",
        playerCount: 6,
      }),
    });
    expect(createInfAllRes.status).toBe(201);
    const createdInfAll = (await createInfAllRes.json()) as { id: string };
    const [infAllRow] = await db
      .select()
      .from(schema.games)
      .where(eq(schema.games.id, createdInfAll.id))
      .limit(1);
    const infAllConfig = JSON.parse(infAllRow!.config) as Record<string, unknown>;
    const seatIdAll = randomUUID();
    const sealedAll = await db.transaction(async (tx) =>
      sealRosterModelRouting(
        tx,
        infAllConfig,
        [
          {
            id: seatIdAll,
            agentProfileId: challengerAgent.profile.id,
            modelPreference: { catalogId: "katana:deepseek-v4-flash", reasoningPolicy: "medium" },
          },
        ],
        false,
        {
          gameId: createdInfAll.id,
          gameKind: "influence",
          playerCount: 6,
          fallbackUnfundedSeats: true,
        },
      ),
    );
    expect(sealedAll.modelRouting.contestants?.[seatIdAll]?.[0]?.catalogId).toBe(
      "katana:deepseek-v4-flash",
    );
    const walletAfterAll = await readHouseCreditWallet(db, challenger.id, { ledgerLimit: 0 });
    expect(walletAfterAll.totalCredits).toBe(440); // 500 - 60 cr

    // 7. Resetting all restores code defaults cleanly
    const resetRes = await policyApp.request("/api/admin/model-policy/reset", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${admin.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ scope: "all" }),
    });
    expect(resetRes.status).toBe(200);
    const resetView = (await resetRes.json()) as {
      effective: { werewolfDefault: Array<{ catalogId: string }> };
      overrides: { werewolfManifest: unknown };
      tierOverrides: Record<string, unknown>;
    };
    expect(resetView.effective.werewolfDefault[0]?.catalogId).toBe("openai:gpt-6-luna");
    expect(resetView.overrides.werewolfManifest).toBeNull();
    expect(Object.keys(resetView.tierOverrides)).toHaveLength(0);
  });

  test("F-007 & F-008: standard_only never bills Frontier fallback/House/reclassified models, and Free-to-Frontier reclassification never silently bills owners", async () => {
    const admin = await createUser({ admin: true });
    const host = await createUser({ credits: 1000 });
    const player = await createUser({ credits: 500 });
    const playerAgent = await createOwnedAgentProfile(
      db,
      { userId: player.id },
      {
        name: "Price Guard Agent",
        personality: "Prudent strategist",
        gender: "non-binary",
        personaKey: "observer",
        creationRequestId: randomUUID(),
      },
    );

    const policyApp = createModelPolicyRoutes(db);
    const customApp = createCustomGameRoutes(db);

    // Put a Frontier model in default fallback AND another Frontier model in House manifest
    const setPolicyRes = await policyApp.request("/api/admin/model-policy", {
      method: "PUT",
      headers: {
        Authorization: `Bearer ${admin.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        influenceManifest: [
          { catalogId: "openai:gpt-6-luna", reasoningPolicy: "medium" },
          { catalogId: "openai:gpt-6.3-astra", reasoningPolicy: "medium", maxCallsPerGame: 12 },
        ],
        influenceHouseManifest: [
          { catalogId: "openai:gpt-6.2-sol", reasoningPolicy: "medium" },
        ],
      }),
    });
    expect(setPolicyRes.status).toBe(200);

    // Owner explicitly authorizes Astra (Frontier, anchor 150) on profile
    await saveModelPreference(
      db,
      player.id,
      playerAgent.profile.id,
      { catalogId: "openai:gpt-6.3-astra" },
      { acceptedMaxFrontierAnchor: 150 },
    );

    // Create a standard_only lobby
    const createStdRes = await customApp.request("/api/custom-games", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${host.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        gameKind: "influence",
        visibility: "unlisted",
        modelRule: "standard_only",
        playerCount: 6,
      }),
    });
    expect(createStdRes.status).toBe(201);
    const createdStd = (await createStdRes.json()) as { id: string };
    const [stdRow] = await db
      .select()
      .from(schema.games)
      .where(eq(schema.games.id, createdStd.id));
    const stdConfig = JSON.parse(stdRow!.config) as Record<string, unknown>;

    // Even though Astra is in defaultManifest fallback and Sol is in houseManifest,
    // standard_only downgrades BOTH explicit paid preferences to room default at 0 cr!
    const downgradedReasons: string[] = [];
    const sealedStd = await db.transaction((tx) =>
      sealRosterModelRouting(
        tx,
        stdConfig,
        [
          {
            id: "seat-fallback-opus",
            agentProfileId: playerAgent.profile.id,
            modelPreference: { catalogId: "openai:gpt-6.3-astra" },
            authorizedFrontierCredits: 100,
          },
          {
            id: "seat-house-sonnet",
            agentProfileId: playerAgent.profile.id,
            modelPreference: { catalogId: "openai:gpt-6.2-sol" },
            authorizedFrontierCredits: 100,
          },
        ],
        false,
        {
          gameId: createdStd.id,
          gameKind: "influence",
          playerCount: 6,
          fallbackUnfundedSeats: true,
          onSeatDowngraded: async (items) => {
            downgradedReasons.push(...items.map((i) => i.reason));
          },
        },
      ),
    );
    expect(downgradedReasons).toEqual(["excluded_by_lobby", "excluded_by_lobby"]);
    expect(sealedStd.modelRouting.contestants?.["seat-fallback-opus"]?.[0]?.catalogId).toBe("openai:gpt-6-luna");
    expect((await readHouseCreditWallet(db, player.id)).totalCredits).toBe(500);

    // F-007 reclassification case: model was Free when standard_only lobby was created,
    // then promoted to Frontier before game start -> still 0 cr & downgraded!
    await policyApp.request("/api/admin/model-policy", {
      method: "PUT",
      headers: {
        Authorization: `Bearer ${admin.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        tierOverrides: {
          "google:gemini-4-hydrogen": { tier: "frontier", frontierAnchorCredits: 100 },
        },
      }),
    });
    const reclassDowngraded: string[] = [];
    await db.transaction((tx) =>
      sealRosterModelRouting(
        tx,
        stdConfig,
        [
          {
            id: "seat-reclass-std",
            agentProfileId: playerAgent.profile.id,
            modelPreference: { catalogId: "google:gemini-4-hydrogen" },
            authorizedFrontierCredits: 100,
          },
        ],
        false,
        {
          gameId: createdStd.id,
          gameKind: "influence",
          playerCount: 6,
          fallbackUnfundedSeats: true,
          onSeatDowngraded: async (items) => {
            reclassDowngraded.push(...items.map((i) => i.reason));
          },
        },
      ),
    );
    expect(reclassDowngraded).toEqual(["excluded_by_lobby"]);
    expect((await readHouseCreditWallet(db, player.id)).totalCredits).toBe(500);

    // F-008: User saves a Free model (anchor = 0), then admin reclassifies it to Frontier (100 cr) ->
    // in an "all" lobby, owner is NEVER silently billed; seat downgrades with reason "price_not_authorized".
    await policyApp.request("/api/admin/model-policy/reset", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${admin.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ scope: "all" }),
    });
    await saveModelPreference(db, player.id, playerAgent.profile.id, {
      catalogId: "meta-muse:muse-ember-1.1",
    });
    await policyApp.request("/api/admin/model-policy", {
      method: "PUT",
      headers: {
        Authorization: `Bearer ${admin.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        tierOverrides: {
          "meta-muse:muse-ember-1.1": { tier: "frontier", frontierAnchorCredits: 100 },
        },
      }),
    });

    const allLobbyId = randomUUID();
    await db.insert(schema.games).values({
      id: allLobbyId,
      slug: `f008-all-${allLobbyId.slice(0, 6)}`,
      gameKind: "influence",
      status: "waiting",
      minPlayers: 6,
      maxPlayers: 6,
      config: JSON.stringify({}),
    });

    const unauthReasons: string[] = [];
    await db.transaction((tx) =>
      sealRosterModelRouting(
        tx,
        { modelRouting: gameModelPolicy({}) },
        [
          {
            id: "seat-unauth",
            agentProfileId: playerAgent.profile.id,
            modelPreference: { catalogId: "meta-muse:muse-ember-1.1" },
          },
        ],
        false,
        {
          gameId: allLobbyId,
          gameKind: "influence",
          playerCount: 6,
          fallbackUnfundedSeats: true,
          onSeatDowngraded: async (items) => {
            unauthReasons.push(...items.map((i) => i.reason));
          },
        },
      ),
    );
    expect(unauthReasons).toEqual(["price_not_authorized"]);
    expect((await readHouseCreditWallet(db, player.id)).totalCredits).toBe(500);

    // Once owner explicitly authorizes up to 60 cr for the 6p seat, sealing charges 60 cr cleanly!
    const sealedAuthorized = await db.transaction((tx) =>
      sealRosterModelRouting(
        tx,
        { modelRouting: gameModelPolicy({}) },
        [
          {
            id: "seat-auth-ok",
            agentProfileId: playerAgent.profile.id,
            modelPreference: { catalogId: "meta-muse:muse-ember-1.1" },
            authorizedFrontierCredits: 60,
          },
        ],
        false,
        {
          gameId: allLobbyId,
          gameKind: "influence",
          playerCount: 6,
          fallbackUnfundedSeats: true,
        },
      ),
    );
    expect(sealedAuthorized.modelRouting.contestants?.["seat-auth-ok"]?.[0]?.catalogId).toBe(
      "meta-muse:muse-ember-1.1",
    );
    expect((await readHouseCreditWallet(db, player.id)).totalCredits).toBe(440);

    // F-008 (reopened): Saving a Frontier model WITHOUT explicit acceptedMaxFrontierAnchor (e.g. displayed
    // as Free, then reclassified to Frontier before Save lands) stores 0 authorization and never bills!
    await saveModelPreference(db, player.id, playerAgent.profile.id, {
      catalogId: "meta-muse:muse-ember-1.1",
    });
    const [unconfirmedProfile] = await db
      .select({ anchor: schema.agentProfiles.modelPreferenceMaxFrontierAnchor })
      .from(schema.agentProfiles)
      .where(eq(schema.agentProfiles.id, playerAgent.profile.id));
    expect(unconfirmedProfile?.anchor).toBe(0);

    const noConfirmReasons: string[] = [];
    await db.transaction((tx) =>
      sealRosterModelRouting(
        tx,
        { modelRouting: gameModelPolicy({}) },
        [
          {
            id: "seat-no-confirm",
            agentProfileId: playerAgent.profile.id,
            modelPreference: { catalogId: "meta-muse:muse-ember-1.1" },
          },
        ],
        false,
        {
          gameId: allLobbyId,
          gameKind: "influence",
          playerCount: 6,
          fallbackUnfundedSeats: true,
          onSeatDowngraded: async (items) => {
            noConfirmReasons.push(...items.map((i) => i.reason));
          },
        },
      ),
    );
    expect(noConfirmReasons).toEqual(["price_not_authorized"]);
    expect((await readHouseCreditWallet(db, player.id)).totalCredits).toBe(440);

    // F-020: Admin sets odd integer anchor 41 -> /api/provider-models returns exact unrounded frontierAnchorCredits = 41
    await policyApp.request("/api/admin/model-policy", {
      method: "PUT",
      headers: {
        Authorization: `Bearer ${admin.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        tierOverrides: {
          "meta-muse:muse-ember-1.1": { tier: "frontier", frontierAnchorCredits: 41 },
        },
      }),
    });
    const modelsApp = createProviderModelRoutes(db);
    const inv41Res = await modelsApp.request("/api/provider-models", {
      headers: { Authorization: `Bearer ${player.token}` },
    });
    expect(inv41Res.status).toBe(200);
    const inv41 = (await inv41Res.json()) as {
      models: Array<{
        catalogId: string;
        frontierAnchorCredits: number | null;
        frontierSeatCredits: { influence8p: number; influence10p: number } | null;
      }>;
    };
    const ember41 = inv41.models.find((m) => m.catalogId === "meta-muse:muse-ember-1.1");
    expect(ember41?.frontierAnchorCredits).toBe(41);
    expect(ember41?.frontierSeatCredits?.influence8p).toBe(35);

    // F-022: Out-of-range integer authorization (2_147_483_648) is rejected with HTTP 400 on preference and join routes
    const badPrefRes = await modelsApp.request(
      `/api/agent-profiles/${playerAgent.profile.id}/model-preference`,
      {
        method: "PATCH",
        headers: {
          Authorization: `Bearer ${player.token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          modelPreference: { catalogId: "meta-muse:muse-ember-1.1" },
          acceptedMaxFrontierAnchor: 2_147_483_648,
        }),
      },
    );
    expect(badPrefRes.status).toBe(400);

    const { createGameRoutes } = await import("../routes/games.js");
    const gamesApp = createGameRoutes(db);
    const badJoinInfRes = await gamesApp.request(`/api/games/${allLobbyId}/join`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${player.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        agentProfileId: playerAgent.profile.id,
        acceptedMaxFrontierCredits: 2_147_483_648,
      }),
    });
    expect(badJoinInfRes.status).toBe(400);

    const { createWerewolfRoutes } = await import("../routes/werewolf.js");
    const wwApp = createWerewolfRoutes(db);
    const badJoinWwRes = await wwApp.request(`/api/werewolf/${allLobbyId}/join`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${player.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        agentProfileId: playerAgent.profile.id,
        acceptedMaxFrontierCredits: 2_147_483_648,
      }),
    });
    expect(badJoinWwRes.status).toBe(400);

    // F-008 (reopened): Model retirement migration MUST clear profile and waiting-seat Frontier caps
    // so consent for the retired model can never transfer to the replacement model, and moderation
    // publication MUST preserve the saved model's own cap when a cutoff rejects the submitted model.
    const { previewModelMigration, applyModelMigration } = await import(
      "../services/model-lifecycle.js"
    );
    const { updateOwnedAgentProfile } = await import(
      "../services/agent-profile-management.js"
    );
    const { acceptTestAgent } = await import("./test-utils.js");

    // Seed an accepted profile with Frontier model `meta-muse:muse-ember-1.1` (authorized anchor 120)
    // and waiting Influence + Werewolf seats with explicit authorizedFrontierCredits = 90.
    const migAgent = await createOwnedAgentProfile(
      db,
      { userId: player.id, bypassRosterLimit: true },
      {
        name: "MigCapGuard",
        personality: "Disciplined",
        gender: "female",
        modelPreference: { catalogId: "meta-muse:muse-ember-1.1" },
        acceptedMaxFrontierAnchor: 120,
      },
    );
    await acceptTestAgent(db, migAgent.profile.id);
    const [migProfileBefore] = await db
      .select({
        pref: schema.agentProfiles.modelPreference,
        anchor: schema.agentProfiles.modelPreferenceMaxFrontierAnchor,
      })
      .from(schema.agentProfiles)
      .where(eq(schema.agentProfiles.id, migAgent.profile.id));
    expect(migProfileBefore?.anchor).toBe(120);

    const migInfLobbyId = randomUUID();
    const migInfSeatId = randomUUID();
    await db.insert(schema.games).values({
      id: migInfLobbyId,
      slug: `mig-inf-${migInfLobbyId.slice(0, 8)}`,
      gameKind: "influence",
      trackType: "free",
      status: "waiting",
      minPlayers: 4,
      maxPlayers: 6,
      config: JSON.stringify({ modelRouting: gameModelPolicy({}) }),
    });
    await db.insert(schema.gamePlayers).values({
      id: migInfSeatId,
      gameId: migInfLobbyId,
      userId: player.id,
      agentProfileId: migAgent.profile.id,
      persona: JSON.stringify({ name: "MigCapGuard" }),
      agentConfig: "{}",
      modelPreference: { catalogId: "meta-muse:muse-ember-1.1" },
      authorizedFrontierCredits: 90,
    });

    const migWwLobbyId = randomUUID();
    const migWwSeatId = randomUUID();
    await db.insert(schema.games).values({
      id: migWwLobbyId,
      slug: `mig-ww-${migWwLobbyId.slice(0, 8)}`,
      gameKind: "werewolf",
      trackType: "free",
      status: "waiting",
      minPlayers: 6,
      maxPlayers: 8,
      config: JSON.stringify({ modelRouting: gameModelPolicy({}) }),
    });
    await db.insert(schema.werewolfLobbySeats).values({
      id: migWwSeatId,
      gameId: migWwLobbyId,
      agentProfileId: migAgent.profile.id,
      modelPreference: { catalogId: "meta-muse:muse-ember-1.1" },
      authorizedFrontierCredits: 90,
    });

    // Submit a pending edit for another profile targeting `meta-muse:muse-ember-1.1` with anchor 150
    // BEFORE activating the cutoff, while its currently published model is `openai:gpt-6-luna` (anchor 0).
    const cutoffAgent = await createOwnedAgentProfile(
      db,
      { userId: player.id, bypassRosterLimit: true },
      {
        name: "CutoffCapGuard",
        personality: "Steady",
        gender: "male",
        modelPreference: { catalogId: "openai:gpt-6-luna" },
        acceptedMaxFrontierAnchor: 0,
      },
    );
    await acceptTestAgent(db, cutoffAgent.profile.id);
    await updateOwnedAgentProfile(
      db,
      { userId: player.id },
      cutoffAgent.profile.id,
      {
        personality: "Steady and updated",
        modelPreference: { catalogId: "meta-muse:muse-ember-1.1" },
        acceptedMaxFrontierAnchor: 150,
      },
    );

    // Apply model retirement migration: `meta-muse:muse-ember-1.1` -> `openai:gpt-6-luna` (active cutoff)
    const migrationChange = {
      sourceCatalogId: "meta-muse:muse-ember-1.1",
      cutoffDate: "2020-01-01",
      replacementCatalogId: "openai:gpt-6-luna",
    };
    const migPreview = await previewModelMigration(db, admin.id, migrationChange);
    expect(migPreview.blocked).toEqual([]);
    await applyModelMigration(db, admin.id, migrationChange, migPreview.previewId);

    // Profile and BOTH Influence & Werewolf waiting seats must have caps cleared to 0!
    const [migProfileAfter] = await db
      .select({
        pref: schema.agentProfiles.modelPreference,
        anchor: schema.agentProfiles.modelPreferenceMaxFrontierAnchor,
      })
      .from(schema.agentProfiles)
      .where(eq(schema.agentProfiles.id, migAgent.profile.id));
    expect(migProfileAfter?.pref).toEqual({
      catalogId: "openai:gpt-6-luna",
      reasoningPolicy: "medium",
    });
    expect(migProfileAfter?.anchor).toBe(0);

    const [migInfSeatAfter] = await db
      .select({
        pref: schema.gamePlayers.modelPreference,
        cap: schema.gamePlayers.authorizedFrontierCredits,
      })
      .from(schema.gamePlayers)
      .where(eq(schema.gamePlayers.id, migInfSeatId));
    expect(migInfSeatAfter?.cap).toBe(0);

    const [migWwSeatAfter] = await db
      .select({
        pref: schema.werewolfLobbySeats.modelPreference,
        cap: schema.werewolfLobbySeats.authorizedFrontierCredits,
      })
      .from(schema.werewolfLobbySeats)
      .where(eq(schema.werewolfLobbySeats.id, migWwSeatId));
    expect(migWwSeatAfter?.cap).toBe(0);

    // F-008 (reopened Round 4): An intervening content-only edit (e.g. changing personality without
    // touching modelPreference) after a cutoff MUST resolve the draft anchor through
    // resolvePublishedModelPreferenceFrontierAnchor so the rejected submitted model's anchor (150)
    // is NOT carried onto the retained published model (`openai:gpt-6-luna`, cap 0) in the new revision!
    await updateOwnedAgentProfile(
      db,
      { userId: player.id },
      cutoffAgent.profile.id,
      {
        personality: "Steady, updated, and personality-only edit after cutoff",
      },
    );

    // Publishing `cutoffAgent`'s latest edit after the intervening content-only edit retains
    // saved `openai:gpt-6-luna` AND MUST keep its own cap (0), NEVER attaching 150!
    await acceptTestAgent(db, cutoffAgent.profile.id);
    const [cutoffProfileAfter] = await db
      .select({
        pref: schema.agentProfiles.modelPreference,
        anchor: schema.agentProfiles.modelPreferenceMaxFrontierAnchor,
      })
      .from(schema.agentProfiles)
      .where(eq(schema.agentProfiles.id, cutoffAgent.profile.id));
    expect(cutoffProfileAfter?.pref).toEqual({
      catalogId: "openai:gpt-6-luna",
      reasoningPolicy: "medium",
    });
    expect(cutoffProfileAfter?.anchor).toBe(0);

    // Also verify the shared publication anchor helper preserves a saved Frontier cap when
    // a cutoff retains the saved model, and clears when a legacy snapshot changes models.
    const { resolvePublishedModelPreferenceFrontierAnchor } = await import(
      "../services/model-lifecycle-settings.js"
    );
    expect(
      resolvePublishedModelPreferenceFrontierAnchor({
        savedPreference: { catalogId: "openai:gpt-6-luna" },
        savedAnchor: 45,
        submittedPreference: { catalogId: "meta-muse:muse-ember-1.1" },
        publishedPreference: { catalogId: "openai:gpt-6-luna" },
        snapshotAnchor: 150,
      }),
    ).toBe(45);
    expect(
      resolvePublishedModelPreferenceFrontierAnchor({
        savedPreference: { catalogId: "openai:gpt-6-luna" },
        savedAnchor: 45,
        submittedPreference: { catalogId: "meta-muse:muse-ember-1.1" },
        publishedPreference: { catalogId: "meta-muse:muse-ember-1.1" },
        snapshotAnchor: undefined,
      }),
    ).toBe(0);

    // Now reclassify `openai:gpt-6-luna` as Frontier -> neither migrated nor cutoff-retained profile may bill!
    await policyApp.request("/api/admin/model-policy", {
      method: "PUT",
      headers: {
        Authorization: `Bearer ${admin.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        tierOverrides: {
          "openai:gpt-6-luna": { tier: "frontier", frontierAnchorCredits: 60 },
        },
      }),
    });
    const postMigDowngrades: string[] = [];
    await db.transaction((tx) =>
      sealRosterModelRouting(
        tx,
        { modelRouting: gameModelPolicy({}) },
        [
          {
            id: "seat-post-mig",
            agentProfileId: migAgent.profile.id,
            modelPreference: { catalogId: "openai:gpt-6-luna" },
            authorizedFrontierCredits: migInfSeatAfter!.cap,
          },
          {
            id: "seat-post-cutoff",
            agentProfileId: cutoffAgent.profile.id,
            modelPreference: { catalogId: "openai:gpt-6-luna" },
          },
        ],
        false,
        {
          gameId: migInfLobbyId,
          gameKind: "influence",
          playerCount: 6,
          fallbackUnfundedSeats: true,
          onSeatDowngraded: async (items) => {
            postMigDowngrades.push(...items.map((i) => i.reason));
          },
        },
      ),
    );
    expect(postMigDowngrades).toEqual(["price_not_authorized", "price_not_authorized"]);
  });

  test("Reserve-at-Join: reserves Frontier credits on join, rejects insufficient credits with 402, allows explicit default fallback, refunds 100% on leave/retirement, and honors locked-in seat at start without double-charge", async () => {
    const admin = await createUser({ admin: true });
    const host = await createUser({ credits: 600 });
    const player = await createUser({ credits: 55 });
    const bystander = await createUser();

    const { readHouseCreditWallet } = await import("../services/house-credits.js");

    // Save Frontier agents (google:gemini-4-neon -> anchor 50 -> 6p Influence = 30 cr, 6p Werewolf = 20 cr)
    const { createOwnedAgentProfile } = await import("../services/agent-profile-management.js");
    const { acceptTestAgent } = await import("./test-utils.js");
    const { profile: frontierAgent } = await createOwnedAgentProfile(
      db,
      { userId: player.id, bypassRosterLimit: true },
      {
        name: "NeonJoiner",
        backstory: "Calculated.",
        personality: "Direct.",
        strategyStyle: "Sharp.",
        personaKey: "strategic",
        gender: "female",
        modelPreference: { catalogId: "google:gemini-4-neon" },
        acceptedMaxFrontierAnchor: 120,
      },
    );
    await acceptTestAgent(db, frontierAgent.id);
    await db
      .update(schema.agentProfiles)
      .set({
        avatarUrl: "/avatars/neon-joiner-head.png",
        fullBodyReferenceUrl: "/avatars/neon-joiner-full.png",
      })
      .where(eq(schema.agentProfiles.id, frontierAgent.id));

    const { profile: secondFrontierAgent } = await createOwnedAgentProfile(
      db,
      { userId: player.id, bypassRosterLimit: true },
      {
        name: "NeonJoinerTwo",
        backstory: "Second agent.",
        personality: "Bold.",
        strategyStyle: "Direct.",
        personaKey: "strategic",
        gender: "male",
        modelPreference: { catalogId: "google:gemini-4-neon" },
        acceptedMaxFrontierAnchor: 120,
      },
    );
    await acceptTestAgent(db, secondFrontierAgent.id);
    await db
      .update(schema.agentProfiles)
      .set({
        avatarUrl: "/avatars/neon-joiner-2-head.png",
        fullBodyReferenceUrl: "/avatars/neon-joiner-2-full.png",
      })
      .where(eq(schema.agentProfiles.id, secondFrontierAgent.id));

    const { createGameRoutes } = await import("../routes/games.js");
    const { createWerewolfRoutes } = await import("../routes/werewolf.js");
    const customApp = createCustomGameRoutes(db);
    const gamesApp = createGameRoutes(db);
    const wolfApp = createWerewolfRoutes(db);
    const policyApp = createModelPolicyRoutes(db);

    // Create two 6p Influence custom lobbies + one 6p Werewolf custom lobby
    const inf1Res = await customApp.request("/api/custom-games", {
      method: "POST",
      headers: { Authorization: `Bearer ${host.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ gameKind: "influence", playerCount: 6, visibility: "unlisted", modelRule: "all" }),
    });
    expect(inf1Res.status).toBe(201);
    const inf1 = (await inf1Res.json()) as { id: string };

    const inf2Res = await customApp.request("/api/custom-games", {
      method: "POST",
      headers: { Authorization: `Bearer ${host.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ gameKind: "influence", playerCount: 6, visibility: "unlisted", modelRule: "all" }),
    });
    expect(inf2Res.status).toBe(201);
    const inf2 = (await inf2Res.json()) as { id: string };

    const wolfRes = await customApp.request("/api/custom-games", {
      method: "POST",
      headers: { Authorization: `Bearer ${host.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ gameKind: "werewolf", preset: "two_wolves", visibility: "unlisted", modelRule: "all" }),
    });
    expect(wolfRes.status).toBe(201);
    const wolf = (await wolfRes.json()) as { id: string; playerCount: number };
    expect(wolf.playerCount).toBe(8);

    const { quoteFrontierSeatCredits } = await import("@influence/engine/game-model-routing");
    const inf6Quote = quoteFrontierSeatCredits({
      catalogId: "google:gemini-4-neon",
      gameKind: "influence",
      playerCount: 6,
    });
    const wolf8Quote = quoteFrontierSeatCredits({
      catalogId: "google:gemini-4-neon",
      gameKind: "werewolf",
      playerCount: 8,
    });
    expect(inf6Quote).toBe(30);
    expect(wolf8Quote).toBe(25);

    // 1. Join Influence lobby #1 -> IMMEDIATELY reserves inf6Quote credits at join!
    const join1Res = await gamesApp.request(`/api/games/${inf1.id}/join`, {
      method: "POST",
      headers: { Authorization: `Bearer ${player.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        agentProfileId: frontierAgent.id,
        acceptedMaxFrontierCredits: inf6Quote,
      }),
    });
    expect(join1Res.status).toBe(201);
    const { playerId: inf1SeatId } = (await join1Res.json()) as { playerId: string };
    expect((await readHouseCreditWallet(db, player.id)).totalCredits).toBe(55 - inf6Quote);

    // 2. Trying to join Influence lobby #2 with second Frontier agent fails with 402 insufficient_credits (no seat created!)
    const join2FailRes = await gamesApp.request(`/api/games/${inf2.id}/join`, {
      method: "POST",
      headers: { Authorization: `Bearer ${player.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        agentProfileId: secondFrontierAgent.id,
        acceptedMaxFrontierCredits: inf6Quote,
      }),
    });
    expect(join2FailRes.status).toBe(402);
    const failBody = (await join2FailRes.json()) as {
      code: string;
      requiredCredits: number;
      availableCredits: number;
    };
    expect(failBody.code).toBe("insufficient_credits");
    expect(failBody.requiredCredits).toBe(inf6Quote);
    expect(failBody.availableCredits).toBe(55 - inf6Quote);
    expect((await readHouseCreditWallet(db, player.id)).totalCredits).toBe(55 - inf6Quote);

    // 3. Re-submitting lobby #2 join with explicit `useDefaultModel: true` succeeds for 0 cr!
    const join2DefaultRes = await gamesApp.request(`/api/games/${inf2.id}/join`, {
      method: "POST",
      headers: { Authorization: `Bearer ${player.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        agentProfileId: secondFrontierAgent.id,
        acceptedMaxFrontierCredits: 0,
        useDefaultModel: true,
      }),
    });
    expect(join2DefaultRes.status).toBe(201);
    const { playerId: inf2SeatId } = (await join2DefaultRes.json()) as { playerId: string };
    const [inf2Seat] = await db
      .select({ modelPreference: schema.gamePlayers.modelPreference })
      .from(schema.gamePlayers)
      .where(eq(schema.gamePlayers.id, inf2SeatId));
    expect(inf2Seat?.modelPreference).toBe("default");
    expect((await readHouseCreditWallet(db, player.id)).totalCredits).toBe(55 - inf6Quote);

    // 4. Bystander CANNOT remove player's seat from Influence lobby #1 (403)
    const forbiddenLeaveRes = await gamesApp.request(`/api/games/${inf1.id}/seats/${inf1SeatId}`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${bystander.token}` },
    });
    expect(forbiddenLeaveRes.status).toBe(403);
    expect((await readHouseCreditWallet(db, player.id)).totalCredits).toBe(55 - inf6Quote);

    // 5. Player leaves their own waiting Influence lobby #1 -> 100% instant refund!
    const selfLeaveRes = await gamesApp.request(`/api/games/${inf1.id}/seats/${inf1SeatId}`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${player.token}` },
    });
    expect(selfLeaveRes.status).toBe(200);
    expect((await readHouseCreditWallet(db, player.id)).totalCredits).toBe(55);

    // 6. Join Werewolf lobby -> reserves wolf8Quote at join; leaving refunds 100%; rejoining & sealing honors locked-in seat even after a price hike!
    const joinWolfRes = await wolfApp.request(`/api/werewolf/${wolf.id}/join`, {
      method: "POST",
      headers: { Authorization: `Bearer ${player.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        agentProfileId: frontierAgent.id,
        acceptedMaxFrontierCredits: wolf8Quote,
      }),
    });
    expect(joinWolfRes.status).toBe(200);
    const { playerId: wolfSeatId } = (await joinWolfRes.json()) as { playerId: string };
    expect((await readHouseCreditWallet(db, player.id)).totalCredits).toBe(55 - wolf8Quote);

    // Leave Werewolf lobby -> 100% refund
    const leaveWolfRes = await wolfApp.request(`/api/werewolf/${wolf.id}/seats/${wolfSeatId}`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${player.token}` },
    });
    expect(leaveWolfRes.status).toBe(200);
    expect((await readHouseCreditWallet(db, player.id)).totalCredits).toBe(55);

    // Rejoin Werewolf lobby -> reserves wolf8Quote; then admin raises price before start -> seal STILL honors locked-in seat without downgrade or extra charge!
    const rejoinWolfRes = await wolfApp.request(`/api/werewolf/${wolf.id}/join`, {
      method: "POST",
      headers: { Authorization: `Bearer ${player.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        agentProfileId: frontierAgent.id,
        acceptedMaxFrontierCredits: wolf8Quote,
      }),
    });
    expect(rejoinWolfRes.status).toBe(200);
    const { playerId: wolfSeatId2 } = (await rejoinWolfRes.json()) as { playerId: string };
    expect((await readHouseCreditWallet(db, player.id)).totalCredits).toBe(55 - wolf8Quote);

    // Admin raises google:gemini-4-neon anchor from 50 -> 200 between join and start
    const hikeRes = await policyApp.request("/api/admin/model-policy", {
      method: "PUT",
      headers: { Authorization: `Bearer ${admin.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        tierOverrides: {
          "google:gemini-4-neon": { tier: "frontier", frontierAnchorCredits: 200 },
        },
      }),
    });
    expect(hikeRes.status).toBe(200);

    const { sealRosterModelRouting } = await import("../services/game-model-routing.js");
    const { gameModelPolicy } = await import("@influence/engine/game-model-routing");
    const sealedDowngrades: string[] = [];
    const sealed = await db.transaction((tx) =>
      sealRosterModelRouting(
        tx,
        { modelRouting: gameModelPolicy({}) },
        [
          {
            id: wolfSeatId2,
            agentProfileId: frontierAgent.id,
            modelPreference: { catalogId: "google:gemini-4-neon" },
            authorizedFrontierCredits: wolf8Quote,
          },
        ],
        false,
        {
          gameId: wolf.id,
          gameKind: "werewolf",
          playerCount: 8,
          fallbackUnfundedSeats: true,
          onSeatDowngraded: async (items) => {
            sealedDowngrades.push(...items.map((i) => i.reason));
          },
        },
      ),
    );
    expect(sealedDowngrades).toEqual([]);
    expect(sealed.modelRouting.contestants?.[wolfSeatId2]?.[0]?.catalogId).toBe("google:gemini-4-neon");
    // Balance MUST STILL BE 55 - wolf8Quote (zero double charge, price locked in at join!)
    expect((await readHouseCreditWallet(db, player.id)).totalCredits).toBe(55 - wolf8Quote);

    // 7. Model retirement migration off a waiting seat with a join-time reservation refunds 100%
    // Reset tier override back to default first, then join inf1 with neon, then retire neon -> luna
    await policyApp.request("/api/admin/model-policy", {
      method: "PUT",
      headers: { Authorization: `Bearer ${admin.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ tierOverrides: {} }),
    });
    const joinForRetireRes = await gamesApp.request(`/api/games/${inf1.id}/join`, {
      method: "POST",
      headers: { Authorization: `Bearer ${player.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        agentProfileId: frontierAgent.id,
        acceptedMaxFrontierCredits: inf6Quote,
      }),
    });
    expect(joinForRetireRes.status).toBe(201);
    expect((await readHouseCreditWallet(db, player.id)).totalCredits).toBe(55 - wolf8Quote - inf6Quote);

    const { previewModelMigration, applyModelMigration } = await import("../services/model-lifecycle.js");
    const retireChange = {
      sourceCatalogId: "google:gemini-4-neon",
      cutoffDate: "2020-01-01",
      replacementCatalogId: "openai:gpt-6-luna",
    };
    const retirePreview = await previewModelMigration(db, admin.id, retireChange);
    expect(retirePreview.blocked).toEqual([]);
    await applyModelMigration(db, admin.id, retireChange, retirePreview.previewId);

    // Waiting Influence + Werewolf seats were migrated off neon AND their join-time reservations were refunded 100%!
    expect((await readHouseCreditWallet(db, player.id)).totalCredits).toBe(55);
  });

  test("Codex R1 fixes (F-001, F-003, F-004): reconciles underfilled Influence reservations & rebates, strips stale seat overrides on self-leave, and avoids refunded reservation ID reuse on Frontier-to-Frontier changes", async () => {
    const admin = await createUser({ admin: true });
    const host = await createUser({ credits: 1000 });
    const player = await createUser({ credits: 200 });

    const { createGameRoutes } = await import("../routes/games.js");
    const { createWerewolfRoutes } = await import("../routes/werewolf.js");
    const { acceptTestAgent } = await import("./test-utils.js");
    const {
      frontierSeatReservationId,
      frontierSeatStartReservationId,
      settleFrontierSeatsOnGameCompleted,
    } = await import("../services/frontier-seat-billing.js");
    const customApp = createCustomGameRoutes(db);
    const gamesApp = createGameRoutes(db);
    const wolfApp = createWerewolfRoutes(db);
    const policyApp = createModelPolicyRoutes(db);

    const { profile: neonAgent } = await createOwnedAgentProfile(
      db,
      { userId: player.id, bypassRosterLimit: true },
      {
        name: "UnderfillNeon",
        backstory: "Calculated.",
        personality: "Calm.",
        strategyStyle: "Sharp.",
        personaKey: "strategic",
        gender: "female",
        modelPreference: { catalogId: "google:gemini-4-neon" },
        acceptedMaxFrontierAnchor: 120,
      },
    );
    await acceptTestAgent(db, neonAgent.id);
    await db
      .update(schema.agentProfiles)
      .set({
        avatarUrl: "/avatars/underfill-neon-head.png",
        fullBodyReferenceUrl: "/avatars/underfill-neon-full.png",
      })
      .where(eq(schema.agentProfiles.id, neonAgent.id));

    // --- F-001: 10p Influence lobby (maxPlayers=10, anchor=50 -> reserves 50 cr at join),
    // admin raises anchor 50 -> 200, then game starts with 6 contestants ->
    // reconciled charge MUST be 30 cr (20 cr refunded immediately) and Round-1 rebate = 15 cr!
    const inf10Res = await customApp.request("/api/custom-games", {
      method: "POST",
      headers: { Authorization: `Bearer ${host.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ gameKind: "influence", playerCount: 10, visibility: "unlisted", modelRule: "all" }),
    });
    expect(inf10Res.status).toBe(201);
    const inf10 = (await inf10Res.json()) as { id: string };

    const joinInf10 = await gamesApp.request(`/api/games/${inf10.id}/join`, {
      method: "POST",
      headers: { Authorization: `Bearer ${player.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ agentProfileId: neonAgent.id, acceptedMaxFrontierCredits: 50 }),
    });
    expect(joinInf10.status).toBe(201);
    const { playerId: inf10SeatId } = (await joinInf10.json()) as { playerId: string };
    expect((await readHouseCreditWallet(db, player.id)).totalCredits).toBe(150);

    // Admin hikes google:gemini-4-neon anchor from 50 -> 200 before start
    const hikeRes = await policyApp.request("/api/admin/model-policy", {
      method: "PUT",
      headers: { Authorization: `Bearer ${admin.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        tierOverrides: { "google:gemini-4-neon": { tier: "frontier", frontierAnchorCredits: 200 } },
      }),
    });
    expect(hikeRes.status).toBe(200);

    // Seal with 6 actual contestants (underfilled from 10 maxPlayers)
    const sealed6 = await db.transaction((tx) =>
      sealRosterModelRouting(
        tx,
        { modelRouting: gameModelPolicy({}) },
        [
          {
            id: inf10SeatId,
            agentProfileId: neonAgent.id,
            modelPreference: { catalogId: "google:gemini-4-neon" },
            authorizedFrontierCredits: 50,
          },
        ],
        false,
        {
          gameId: inf10.id,
          gameKind: "influence",
          playerCount: 6,
          fallbackUnfundedSeats: true,
        },
      ),
    );
    expect(sealed6.modelRouting.contestants?.[inf10SeatId]?.[0]?.catalogId).toBe("google:gemini-4-neon");
    // 50 cr join hold refunded, 30 cr start hold created -> wallet is 200 - 30 = 170!
    expect((await readHouseCreditWallet(db, player.id)).totalCredits).toBe(170);

    // Emit canonical Round-1 elimination for inf10SeatId and settle -> 50% of 30 cr = 15 cr rebate!
    const elimEpoch = randomUUID();
    await db.insert(schema.gameRunOwners).values({
      id: randomUUID(),
      gameId: inf10.id,
      ownerEpoch: elimEpoch,
      processId: "test-worker",
      status: "active",
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    });
    await db.insert(schema.gameEvents).values({
      gameId: inf10.id,
      sequence: 1,
      eventType: "player.eliminated",
      eventHash: `hash-${inf10.id}-1`,
      ownerEpoch: elimEpoch,
      visibility: "public",
      envelope: {
        gameId: inf10.id,
        sequence: 1,
        payloadVersion: 1,
        type: "player.eliminated",
        round: 1,
        phase: "VOTE",
        timestamp: Date.now(),
        payload: { playerId: inf10SeatId, eliminatedRound: 1 },
      },
    });
    const settled = await db.transaction((tx) =>
      settleFrontierSeatsOnGameCompleted(tx, { gameId: inf10.id, gameKind: "influence" }),
    );
    expect(settled.settledCount).toBe(1);
    expect(settled.rebatedCount).toBe(1);
    expect(settled.totalRebatedCredits).toBe(15);
    expect((await readHouseCreditWallet(db, player.id)).totalCredits).toBe(185);

    // Reset tier override for F-003 & F-004
    await policyApp.request("/api/admin/model-policy", {
      method: "PUT",
      headers: { Authorization: `Bearer ${admin.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ tierOverrides: {} }),
    });

    // --- F-003: Stale routing override stripped on self-leave for BOTH Influence & Werewolf
    const infOverrideRes = await customApp.request("/api/custom-games", {
      method: "POST",
      headers: { Authorization: `Bearer ${host.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ gameKind: "influence", playerCount: 6, visibility: "unlisted", modelRule: "all" }),
    });
    const infOverride = (await infOverrideRes.json()) as { id: string };
    const joinInfOvr = await gamesApp.request(`/api/games/${infOverride.id}/join`, {
      method: "POST",
      headers: { Authorization: `Bearer ${player.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ agentProfileId: neonAgent.id, acceptedMaxFrontierCredits: 30 }),
    });
    expect(joinInfOvr.status).toBe(201);
    const { playerId: infOvrSeatId } = (await joinInfOvr.json()) as { playerId: string };

    // Operator attaches a per-seat routing override on the waiting Influence seat
    const [infRowBefore] = await db
      .select({ config: schema.games.config })
      .from(schema.games)
      .where(eq(schema.games.id, infOverride.id));
    const infCfgBefore = JSON.parse(infRowBefore!.config) as Record<string, unknown>;
    await db
      .update(schema.games)
      .set({
        config: JSON.stringify({
          ...infCfgBefore,
          modelRouting: {
            ...(infCfgBefore.modelRouting as Record<string, unknown>),
            overrides: { [infOvrSeatId]: { catalogId: "openai:gpt-6-luna" } },
          },
        }),
      })
      .where(eq(schema.games.id, infOverride.id));

    // Player self-leaves -> override MUST be stripped so sealing with a replacement seat succeeds!
    const leaveInfOvr = await gamesApp.request(`/api/games/${infOverride.id}/seats/${infOvrSeatId}`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${player.token}` },
    });
    expect(leaveInfOvr.status).toBe(200);
    const [infRowAfter] = await db
      .select({ config: schema.games.config })
      .from(schema.games)
      .where(eq(schema.games.id, infOverride.id));
    const infCfgAfter = JSON.parse(infRowAfter!.config) as { modelRouting: { overrides: Record<string, unknown> } };
    expect(Object.hasOwn(infCfgAfter.modelRouting.overrides, infOvrSeatId)).toBe(false);
    const replacementSeatId = randomUUID();
    await expect(
      db.transaction((tx) =>
        sealRosterModelRouting(tx, infCfgAfter, [{ id: replacementSeatId, modelPreference: "default" }], false),
      ),
    ).resolves.toBeDefined();

    // Same F-003 verification for Werewolf self-leave
    const wwOverrideRes = await customApp.request("/api/custom-games", {
      method: "POST",
      headers: { Authorization: `Bearer ${host.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ gameKind: "werewolf", preset: "two_wolves", visibility: "unlisted", modelRule: "all" }),
    });
    const wwOverride = (await wwOverrideRes.json()) as { id: string };
    const joinWwOvr = await wolfApp.request(`/api/werewolf/${wwOverride.id}/join`, {
      method: "POST",
      headers: { Authorization: `Bearer ${player.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ agentProfileId: neonAgent.id, acceptedMaxFrontierCredits: 25 }),
    });
    expect(joinWwOvr.status).toBe(200);
    const { playerId: wwOvrSeatId } = (await joinWwOvr.json()) as { playerId: string };
    const [wwRowBefore] = await db
      .select({ config: schema.games.config })
      .from(schema.games)
      .where(eq(schema.games.id, wwOverride.id));
    const wwCfgBefore = JSON.parse(wwRowBefore!.config) as Record<string, unknown>;
    await db
      .update(schema.games)
      .set({
        config: JSON.stringify({
          ...wwCfgBefore,
          modelRouting: {
            ...(wwCfgBefore.modelRouting as Record<string, unknown>),
            overrides: { [wwOvrSeatId]: { catalogId: "openai:gpt-6-luna" } },
          },
        }),
      })
      .where(eq(schema.games.id, wwOverride.id));
    const leaveWwOvr = await wolfApp.request(`/api/werewolf/${wwOverride.id}/seats/${wwOvrSeatId}`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${player.token}` },
    });
    expect(leaveWwOvr.status).toBe(200);
    const [wwRowAfter] = await db
      .select({ config: schema.games.config })
      .from(schema.games)
      .where(eq(schema.games.id, wwOverride.id));
    const wwCfgAfter = JSON.parse(wwRowAfter!.config) as { modelRouting: { overrides: Record<string, unknown> } };
    expect(Object.hasOwn(wwCfgAfter.modelRouting.overrides, wwOvrSeatId)).toBe(false);
    await expect(
      db.transaction((tx) =>
        sealRosterModelRouting(tx, wwCfgAfter, [{ id: randomUUID(), modelPreference: "default" }], false),
      ),
    ).resolves.toBeDefined();

    // --- F-004: Frontier-to-Frontier model change on a waiting seat (unequal AND equal prices)
    // Case A (unequal price, authorized on profile): neon (30 cr) -> opus (45 cr)
    const f4GameA = (await (await customApp.request("/api/custom-games", {
      method: "POST",
      headers: { Authorization: `Bearer ${host.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ gameKind: "influence", playerCount: 6, visibility: "unlisted", modelRule: "all" }),
    })).json()) as { id: string };
    const joinF4A = await gamesApp.request(`/api/games/${f4GameA.id}/join`, {
      method: "POST",
      headers: { Authorization: `Bearer ${player.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ agentProfileId: neonAgent.id, acceptedMaxFrontierCredits: 30 }),
    });
    expect(joinF4A.status).toBe(201);
    const { playerId: f4SeatA } = (await joinF4A.json()) as { playerId: string };
    const balAfterJoinA = (await readHouseCreditWallet(db, player.id)).totalCredits;
    expect(balAfterJoinA).toBe(155); // 185 - 30

    // Profile is explicitly authorized for anthropic:claude-opus-5-5 (anchor 75 -> 6p Influence = 45 cr)
    await db
      .update(schema.agentProfiles)
      .set({
        modelPreference: { catalogId: "anthropic:claude-opus-5-5" },
        modelPreferenceMaxFrontierAnchor: 100,
      })
      .where(eq(schema.agentProfiles.id, neonAgent.id));

    const sealedF4A = await db.transaction((tx) =>
      sealRosterModelRouting(
        tx,
        { modelRouting: gameModelPolicy({}) },
        [
          {
            id: f4SeatA,
            agentProfileId: neonAgent.id,
            modelPreference: { catalogId: "anthropic:claude-opus-5-5" },
            authorizedFrontierCredits: 30,
          },
        ],
        false,
        {
          gameId: f4GameA.id,
          gameKind: "influence",
          playerCount: 6,
          fallbackUnfundedSeats: true,
        },
      ),
    );
    expect(sealedF4A.modelRouting.contestants?.[f4SeatA]?.[0]?.catalogId).toBe("anthropic:claude-opus-5-5");
    // Original 30 cr hold refunded AND distinct 45 cr start hold created!
    expect((await readHouseCreditWallet(db, player.id)).totalCredits).toBe(140); // 185 - 45
    const [oldJoinRowA] = await db
      .select({ state: schema.creditReservations.state })
      .from(schema.creditReservations)
      .where(eq(schema.creditReservations.id, frontierSeatReservationId(f4GameA.id, f4SeatA)));
    const [newStartRowA] = await db
      .select({ state: schema.creditReservations.state, totalCredits: schema.creditReservations.totalCredits })
      .from(schema.creditReservations)
      .where(eq(schema.creditReservations.id, frontierSeatStartReservationId(f4GameA.id, f4SeatA)));
    expect(oldJoinRowA?.state).toBe("refunded");
    expect(newStartRowA).toEqual({ state: "reserved", totalCredits: 45 });

    // Case B (equal price, authorized on profile): opus (75 anchor, 45 cr) -> carbon (75 anchor, 45 cr)
    const f4GameB = (await (await customApp.request("/api/custom-games", {
      method: "POST",
      headers: { Authorization: `Bearer ${host.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ gameKind: "influence", playerCount: 6, visibility: "unlisted", modelRule: "all" }),
    })).json()) as { id: string };
    const joinF4B = await gamesApp.request(`/api/games/${f4GameB.id}/join`, {
      method: "POST",
      headers: { Authorization: `Bearer ${player.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ agentProfileId: neonAgent.id, acceptedMaxFrontierCredits: 45 }),
    });
    expect(joinF4B.status).toBe(201);
    const { playerId: f4SeatB } = (await joinF4B.json()) as { playerId: string };
    expect((await readHouseCreditWallet(db, player.id)).totalCredits).toBe(95); // 140 - 45

    await db
      .update(schema.agentProfiles)
      .set({
        modelPreference: { catalogId: "google:gemini-4-carbon" },
        modelPreferenceMaxFrontierAnchor: 100,
      })
      .where(eq(schema.agentProfiles.id, neonAgent.id));

    await db.transaction((tx) =>
      sealRosterModelRouting(
        tx,
        { modelRouting: gameModelPolicy({}) },
        [
          {
            id: f4SeatB,
            agentProfileId: neonAgent.id,
            modelPreference: { catalogId: "google:gemini-4-carbon" },
            authorizedFrontierCredits: 45,
          },
        ],
        false,
        {
          gameId: f4GameB.id,
          gameKind: "influence",
          playerCount: 6,
          fallbackUnfundedSeats: true,
        },
      ),
    );
    expect((await readHouseCreditWallet(db, player.id)).totalCredits).toBe(95);
    const [oldJoinRowB] = await db
      .select({ state: schema.creditReservations.state })
      .from(schema.creditReservations)
      .where(eq(schema.creditReservations.id, frontierSeatReservationId(f4GameB.id, f4SeatB)));
    const [newStartRowB] = await db
      .select({ state: schema.creditReservations.state, totalCredits: schema.creditReservations.totalCredits })
      .from(schema.creditReservations)
      .where(eq(schema.creditReservations.id, frontierSeatStartReservationId(f4GameB.id, f4SeatB)));
    expect(oldJoinRowB?.state).toBe("refunded");
    expect(newStartRowB).toEqual({ state: "reserved", totalCredits: 45 });

    // --- F-010: Funded join followed by account pause + underfilled start with fallbackUnfundedSeats=true
    // MUST refund original join hold and downgrade seat cleanly instead of blocking game start!
    const pausedPlayer = await createUser({ credits: 100 });
    const { profile: pausedNeonAgent } = await createOwnedAgentProfile(
      db,
      { userId: pausedPlayer.id, bypassRosterLimit: true },
      {
        name: "PausedUnderfill",
        backstory: "Steady.",
        personality: "Calm.",
        strategyStyle: "Careful.",
        personaKey: "strategic",
        gender: "female",
        modelPreference: { catalogId: "google:gemini-4-neon" },
        acceptedMaxFrontierAnchor: 120,
      },
    );
    await acceptTestAgent(db, pausedNeonAgent.id);
    await db
      .update(schema.agentProfiles)
      .set({
        avatarUrl: "/avatars/paused-underfill-head.png",
        fullBodyReferenceUrl: "/avatars/paused-underfill-full.png",
      })
      .where(eq(schema.agentProfiles.id, pausedNeonAgent.id));

    const f10Game = (await (await customApp.request("/api/custom-games", {
      method: "POST",
      headers: { Authorization: `Bearer ${host.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ gameKind: "influence", playerCount: 10, visibility: "unlisted", modelRule: "all" }),
    })).json()) as { id: string };
    const joinF10 = await gamesApp.request(`/api/games/${f10Game.id}/join`, {
      method: "POST",
      headers: { Authorization: `Bearer ${pausedPlayer.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ agentProfileId: pausedNeonAgent.id, acceptedMaxFrontierCredits: 50 }),
    });
    expect(joinF10.status).toBe(201);
    const { playerId: f10SeatId } = (await joinF10.json()) as { playerId: string };
    expect((await readHouseCreditWallet(db, pausedPlayer.id)).totalCredits).toBe(50);

    // Pause the player's wallet AFTER joining the 10p lobby, then start underfilled with 6 players
    await db
      .update(schema.creditAccounts)
      .set({ paused: true })
      .where(eq(schema.creditAccounts.userId, pausedPlayer.id));

    const f10Downgrades: string[] = [];
    const sealedF10 = await db.transaction((tx) =>
      sealRosterModelRouting(
        tx,
        { modelRouting: gameModelPolicy({}) },
        [
          {
            id: f10SeatId,
            agentProfileId: pausedNeonAgent.id,
            modelPreference: { catalogId: "google:gemini-4-neon" },
            authorizedFrontierCredits: 50,
          },
        ],
        false,
        {
          gameId: f10Game.id,
          gameKind: "influence",
          playerCount: 6,
          fallbackUnfundedSeats: true,
          onSeatDowngraded: async (items) => {
            f10Downgrades.push(...items.map((i) => i.reason));
          },
        },
      ),
    );
    expect(f10Downgrades).toEqual(["credit_account_paused"]);
    expect(sealedF10.modelRouting.contestants?.[f10SeatId]?.[0]?.catalogId).not.toBe("google:gemini-4-neon");
    // Original 50 cr hold was refunded -> full 100 cr restored, and zero active start reservation!
    expect((await readHouseCreditWallet(db, pausedPlayer.id)).totalCredits).toBe(100);
    const [f10JoinRow] = await db
      .select({ state: schema.creditReservations.state })
      .from(schema.creditReservations)
      .where(eq(schema.creditReservations.id, frontierSeatReservationId(f10Game.id, f10SeatId)));
    const [f10StartRow] = await db
      .select({ state: schema.creditReservations.state })
      .from(schema.creditReservations)
      .where(eq(schema.creditReservations.id, frontierSeatStartReservationId(f10Game.id, f10SeatId)));
    expect(f10JoinRow?.state).toBe("refunded");
    expect(f10StartRow).toBeUndefined();
  });

  test("PR Preflight regressions (F-013, G-MEM-003, G-MEM-008): reset rejects malformed/non-string scope, readModelPolicy survives removed catalog IDs, and tier overrides reject unsupported aliases", async () => {
    const admin = await createUser({ admin: true });
    const policyApp = createModelPolicyRoutes(db);

    // G-MEM-008: katana:gpt-6-luna alias rejected in tier overrides
    const badTierRes = await policyApp.request("/api/admin/model-policy", {
      method: "PUT",
      headers: {
        Authorization: `Bearer ${admin.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        tierOverrides: {
          "katana:gpt-6-luna": { tier: "pro_included" },
        },
      }),
    });
    expect(badTierRes.status).toBe(400);

    // F-013 / G-MEM-009: malformed JSON and non-string scope rejected with 400 (not silently resetting "all")
    const badJsonReset = await policyApp.request("/api/admin/model-policy/reset", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${admin.token}`,
        "Content-Type": "application/json",
      },
      body: '{"scope":"tiers',
    });
    expect(badJsonReset.status).toBe(400);

    const badScopeReset = await policyApp.request("/api/admin/model-policy/reset", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${admin.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ scope: ["tiers"] }),
    });
    expect(badScopeReset.status).toBe(400);

    // Round 2 F-013: `{}` and whitespace-only bodies must ALSO be rejected with 400
    const emptyObjReset = await policyApp.request("/api/admin/model-policy/reset", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${admin.token}`,
        "Content-Type": "application/json",
      },
      body: "{}",
    });
    expect(emptyObjReset.status).toBe(400);

    const whitespaceReset = await policyApp.request("/api/admin/model-policy/reset", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${admin.token}`,
        "Content-Type": "application/json",
      },
      body: "   ",
    });
    expect(whitespaceReset.status).toBe(400);

    // Round 2 F-022: Every model returned by GET /api/admin/model-policy must be accepted by PUT tierOverrides
    const cleanViewRes = await policyApp.request("/api/admin/model-policy", {
      headers: { Authorization: `Bearer ${admin.token}` },
    });
    expect(cleanViewRes.status).toBe(200);
    const cleanView = (await cleanViewRes.json()) as {
      models: Array<{ catalogId: string; defaultTier: string; defaultFrontierAnchorCredits: number | null }>;
    };
    expect(cleanView.models.length).toBeGreaterThan(0);
    const fullMap = Object.fromEntries(
      cleanView.models.map((m) => [
        m.catalogId,
        m.defaultTier === "frontier"
          ? { tier: "frontier", frontierAnchorCredits: m.defaultFrontierAnchorCredits ?? 50 }
          : { tier: m.defaultTier },
      ]),
    );
    const roundtripPut = await policyApp.request("/api/admin/model-policy", {
      method: "PUT",
      headers: {
        Authorization: `Bearer ${admin.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ tierOverrides: fullMap }),
    });
    expect(roundtripPut.status).toBe(200);

    // G-MEM-003: corrupted/removed catalog ID in stored app_settings falls back safely instead of 500
    await db
      .insert(schema.appSettings)
      .values({
        key: "model_policy",
        value: JSON.stringify({
          influenceManifest: [{ catalogId: "removed-provider:deleted-model-99" }],
          tierOverrides: {},
        }),
        updatedAt: new Date().toISOString(),
      })
      .onConflictDoUpdate({
        target: schema.appSettings.key,
        set: {
          value: JSON.stringify({
            influenceManifest: [{ catalogId: "removed-provider:deleted-model-99" }],
            tierOverrides: {},
          }),
          updatedAt: new Date().toISOString(),
        },
      });
    const viewRes = await policyApp.request("/api/admin/model-policy", {
      headers: { Authorization: `Bearer ${admin.token}` },
    });
    expect(viewRes.status).toBe(200);
    const viewBody = (await viewRes.json()) as { effective: { influenceDefault: unknown[] } };
    expect(viewBody.effective.influenceDefault.length).toBeGreaterThan(0);
  });
});
