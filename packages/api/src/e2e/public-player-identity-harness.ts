import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import {
  createPlayerUser,
  createTestUser,
  generateTestWallet,
} from "./test-auth.js";
import {
  createIsolatedTestDb,
  destroyIsolatedTestDb,
} from "./test-db.js";
import {
  startTestServers,
  stopTestServers,
  type TestServerHandles,
} from "./test-server.js";
import { schema, type DrizzleDB } from "../db/index.js";
import { createOwnedAgentProfile } from "../services/agent-profile-management.js";
import { publishScreenedAgent } from "../services/agent-screening-publication.js";
import { contentImageFixture, headPositionFixture } from "../__tests__/content-image-fixture.js";
import { recordCurrentLegalAcceptance } from "../services/legal-acceptance.js";
import { createSessionToken } from "../middleware/auth.js";
import { createSeason } from "../services/seasons.js";
import { observeHarnessSignals } from "./harness-signals.js";
import { cleanupE2eResources } from "./cleanup.js";

const JWT_SECRET = "e2e-test-jwt-secret";
const LAUNCH_CUTOFF = "2026-07-01T00:00:00.000Z";
const PRIVATE_SENTINEL = "PRIVATE_E2E_PROFILE_SENTINEL";

process.env.JWT_SECRET = JWT_SECRET;

interface IdentityFixture {
  handle: string;
  publicId: string;
  walletAddress: string;
  completeJwt: string;
  gamerNoPermsJwt: string;
  gamerManagementJwt: string;
  requiredJwt: string;
  noQueueJwt: string;
  deferrableJwt: string;
  collisionJwt: string;
}

let servers: TestServerHandles | null = null;
let isolatedDatabaseUrl: string | null = null;
let stopping = false;

async function main(): Promise<void> {
  const signals = observeHarnessSignals();
  let requestedShutdown: Promise<void> | null = null;
  try {
    const { db, databaseUrl } = await createIsolatedTestDb({ signal: signals.signal });
    isolatedDatabaseUrl = databaseUrl;
    signals.onRequest(() => { requestedShutdown ??= shutdown(); });
    if (signals.requested()) return;
    const fixture = await seedIdentityFixture(db);
    if (signals.requested()) return;
    servers = await startTestServers({
      databaseUrl,
      jwtSecret: JWT_SECRET,
      publicIdentityLaunchCutoff: LAUNCH_CUTOFF,
      allowDeterministicPublicIdentityModeration: true,
      signal: signals.signal,
    });
    if (signals.requested()) return;
    if (!servers.webUrl) throw new Error("Identity harness requires the web server");

    console.log(`E2E_IDENTITY_READY ${JSON.stringify({
      apiUrl: servers.apiUrl,
      webUrl: servers.webUrl,
      fixture,
    })}`);

    await signals.received;
  } finally {
    signals.dispose();
    await (requestedShutdown ?? shutdown());
  }
}

async function shutdown(): Promise<void> {
  if (stopping) return;
  stopping = true;
  await cleanupE2eResources([
    ["servers", async () => { if (servers) await stopTestServers(servers); }],
    ["database", async () => {
      if (!isolatedDatabaseUrl) return;
      await destroyIsolatedTestDb(isolatedDatabaseUrl);
      isolatedDatabaseUrl = null;
    }],
  ]);
}

async function seedIdentityFixture(db: DrizzleDB): Promise<IdentityFixture> {
  const completePublicId = randomUUID();
  const complete = await createPlayerUser(db, 0, {
    id: "e2e-complete-player",
    publicId: completePublicId,
    displayName: "E2E Flick",
    handle: "e2e-flick",
    createdAt: "2026-06-01T00:00:00.000Z",
  });

  const fullBodyReferenceUrl = await contentImageFixture("pfp/identity-vesper.png");
  const played = await createOwnedAgentProfile(db, { userId: complete.userId }, {
    name: "Vesper E2E",
    personality: PRIVATE_SENTINEL,
    backstory: PRIVATE_SENTINEL,
    strategyStyle: PRIVATE_SENTINEL,
    personaKey: "strategic",
    fullBodyReferenceUrl,
    headPosition: await headPositionFixture(fullBodyReferenceUrl),
  });
  const unplayed = await createOwnedAgentProfile(db, { userId: complete.userId }, {
    name: "Quartz E2E",
    personality: PRIVATE_SENTINEL,
    backstory: PRIVATE_SENTINEL,
    strategyStyle: PRIVATE_SENTINEL,
    personaKey: "observer",
  });
  for (const agent of [played, unplayed]) {
    await db.update(schema.agentScreenings).set({ status: "completed", recommendation: "no_concern" }).where(eq(schema.agentScreenings.contentRevisionId, agent.receipt.contentRevisionId!));
    await publishScreenedAgent(db, agent.receipt.contentRevisionId!);
  }

  const season = await createSeason(db, {
    slug: "e2e-season-zero",
    name: "E2E Season Zero",
    createdById: complete.userId,
  });
  const gameId = randomUUID();
  await db.insert(schema.games).values({
    id: gameId,
    slug: "e2e-public-result",
    config: "{}",
    status: "completed",
    trackType: "free",
    seasonId: season.id,
    minPlayers: 4,
    maxPlayers: 4,
    endedAt: "2026-06-20T00:00:00.000Z",
  });
  await db.insert(schema.competitionReceipts).values({
    id: randomUUID(),
    seasonId: season.id,
    gameId,
    ownerId: complete.userId,
    agentProfileId: played.profile.id,
    agentRevisionId: played.profileRevision.revisionId,
    ownerDisplayNameSnapshot: "E2E Flick",
    agentNameSnapshot: "Vesper E2E",
    eligibilityStatus: "eligible",
    eligibilityReason: null,
    lobbySize: 4,
    placement: 1,
    basePoints: 10,
    fieldBonus: 0,
    totalPoints: 10,
    scoringPolicyVersion: "season-scoring-v1",
    earnedAt: "2026-06-20T00:00:00.000Z",
  });

  const carouselOwner = await createPlayerUser(db, 5, {
    id: "e2e-carousel-player",
    publicId: randomUUID(),
    displayName: "Carousel Architect",
    handle: "e2e-carousel",
    createdAt: "2026-06-01T00:00:00.000Z",
  });
  const carouselRoster = [
    ["Atlas", "strategic"], ["Birch", "diplomat"], ["Cedar", "observer"],
    ["Dune", "loyalist"], ["Elm", "social"], ["Fern", "wildcard"],
  ] as const;
  await db.insert(schema.agentProfiles).values(carouselRoster.map(([name, personaKey], index) => ({
    id: `carousel-${name.toLowerCase()}`,
    userId: carouselOwner.userId,
    name: `${name} E2E`,
    personality: "Synthetic browser fixture.",
    personaKey,
    avatarUrl: `/avatars/personas/${personaKey}.png`,
    fullBodyReferenceUrl: index < 2 ? `/avatars/personas/full-body-v1/${personaKey}.webp` : null,
  })));

  const required = await createPlayerUser(db, 1, {
    id: "e2e-required-player",
    publicId: randomUUID(),
    displayName: null,
    handle: null,
    createdAt: LAUNCH_CUTOFF,
  });
  const deferrable = await createPlayerUser(db, 2, {
    id: "e2e-deferrable-player",
    publicId: randomUUID(),
    displayName: "Legacy Player",
    handle: null,
    createdAt: "2026-06-30T23:59:59.999Z",
  });
  const noQueue = await createPlayerUser(db, 4, {
    id: "e2e-no-queue-player",
    publicId: randomUUID(),
    displayName: null,
    handle: null,
    createdAt: LAUNCH_CUTOFF,
  });
  const collision = await createPlayerUser(db, 3, {
    id: "e2e-collision-player",
    publicId: randomUUID(),
    displayName: null,
    handle: null,
    createdAt: LAUNCH_CUTOFF,
  });
  for (const userId of [
    complete.userId,
    deferrable.userId,
    collision.userId,
  ]) {
    await recordCurrentLegalAcceptance(
      db,
      userId,
      "existing_account",
      "0123456789abcdef0123456789abcdef01234567",
    );
  }
  const collisionOwnerWallet = generateTestWallet();
  await createTestUser(db, {
    id: "e2e-collision-owner",
    publicId: randomUUID(),
    walletAddress: collisionOwnerWallet.address,
    displayName: "Handle Owner",
    handle: "collision-player",
    createdAt: "2026-06-01T00:00:00.000Z",
  });

  return {
    handle: "e2e-flick",
    publicId: completePublicId,
    walletAddress: complete.wallet.address,
    completeJwt: complete.jwt,
    gamerNoPermsJwt: await createSessionToken(complete.userId, {
      roles: ["gamer"],
      permissions: [],
    }),
    gamerManagementJwt: await createSessionToken(complete.userId, {
      roles: ["gamer"],
      permissions: ["start_game", "fill_game", "stop_game", "hide_game"],
    }),
    requiredJwt: await createSessionToken(required.userId, { legalAcceptance: null }),
    noQueueJwt: await createSessionToken(noQueue.userId, { legalAcceptance: null }),
    deferrableJwt: deferrable.jwt,
    collisionJwt: collision.jwt,
  };
}

void main().catch(async (error) => {
  console.error("Identity E2E harness failed:", error);
  await shutdown();
  process.exitCode = 1;
});
