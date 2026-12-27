import { afterEach, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { championshipFixture, policies } from "./championship-fixtures.js";
import { configureChampionshipDraft, lockChampionshipRoster } from "../services/championships.js";
import { activateChampionship, pauseChampionship } from "../services/championship-dispatch.js";
import { championshipScheduleManifest, dispatchScheduledChampionshipMatch, requestChampionshipScheduleSync, stopLocalChampionshipTimers } from "../services/championship-scheduling.js";
import { type DrizzleDB, schema } from "../db/index.js";
import { createChampionshipRoutes } from "../routes/championships.js";
const originalFetch = globalThis.fetch;
const keys = ["CHAMPIONSHIP_SCHEDULER_URL", "CHAMPIONSHIP_SCHEDULER_TOKEN", "JWT_SECRET", "NODE_ENV", "INFLUENCE_API_ROLE", "CHAMPIONSHIP_EVENT_ID", "INFLUENCE_DEPLOYMENT_ENVIRONMENT", "CHAMPIONSHIP_GAME_LAUNCH_URL", "CHAMPIONSHIP_GAME_LAUNCH_TOKEN"] as const;
const env = Object.fromEntries(keys.map(key => [key, process.env[key]]));
afterEach(() => { stopLocalChampionshipTimers(); globalThis.fetch = originalFetch; for (const key of keys) { if (env[key] === undefined) delete process.env[key]; else process.env[key] = env[key]; } });
async function fixture() {
  const f = await championshipFixture();
  await configureChampionshipDraft(f.db, f.event.id, { policies, startDate: "2030-01-01" });
  await lockChampionshipRoster(f.db, f.event.id, f.actorId, randomUUID());
  await activateChampionship(f.db, f.event.id, f.actorId, randomUUID());
  return f;
}
test("delayed and duplicate triggers create one exact game and retry the same launch after outage", async () => {
  const { db, event } = await fixture();
  const manifest = await championshipScheduleManifest(db, event.id);
  expect(manifest.matches).toHaveLength(17);
  const match = manifest.matches[0]!;
  const launched: string[] = [];
  let fail = true;
  const options = { now: "2030-02-01T00:00:00.000Z", launch: async (_db: DrizzleDB, id: string) => { launched.push(id); if (fail) throw new Error("launcher offline"); } };
  await expect(dispatchScheduledChampionshipMatch(db, match, options)).rejects.toThrow("launcher offline");
  fail = false;
  const [a, b] = await Promise.all([dispatchScheduledChampionshipMatch(db, match, options), dispatchScheduledChampionshipMatch(db, match, options)]);
  expect(a).toEqual(b); expect(new Set(launched).size).toBe(1);
  expect(await db.select().from(schema.championshipMatchAttempts)).toHaveLength(1);
  expect((await championshipScheduleManifest(db, event.id)).matches).toHaveLength(17);
  const game = (await db.select().from(schema.games).where(eq(schema.games.id, launched[0]!)))[0]!;
  expect(game.seasonId).toBeNull(); expect(game.gameKind).toBe("werewolf");
});
test("early, paused, wrong match and stale correction deliveries cannot launch", async () => {
  const { db, event, actorId } = await fixture();
  const match = (await championshipScheduleManifest(db, event.id)).matches[0]!;
  let launches = 0; const launch = async () => { launches++; };
  await expect(dispatchScheduledChampionshipMatch(db, match, { now: "2029-01-01T00:00:00.000Z", launch })).rejects.toThrow("not due");
  expect(await dispatchScheduledChampionshipMatch(db, { ...match, matchId: randomUUID() }, { launch })).toMatchObject({ ignored: "obsolete" });
  await pauseChampionship(db, event.id, actorId, randomUUID());
  expect(await dispatchScheduledChampionshipMatch(db, match, { launch })).toMatchObject({ ignored: "obsolete" });
  expect((await championshipScheduleManifest(db, event.id)).matches).toHaveLength(0);
  await activateChampionship(db, event.id, actorId, randomUUID());
  await db.update(schema.championshipMatches).set({ resultRevision: 2 }).where(eq(schema.championshipMatches.id, match.matchId));
  expect(await dispatchScheduledChampionshipMatch(db, match, { launch })).toMatchObject({ ignored: "obsolete" });
  expect(launches).toBe(0); expect(await db.select().from(schema.championshipMatchAttempts)).toHaveLength(0);
});
test("scheduler acknowledgement must be durable and exact; internal routes reject anonymous access", async () => {
  const { db, event } = await fixture();
  const app = createChampionshipRoutes(db);
  for (const path of [`/api/internal/championships/${event.id}/schedules`, `/api/internal/championships/${event.id}/matches/1/dispatch`, '/api/internal/championships/games/launch', '/api/internal/championships/games/test/complete']) {
    expect((await app.request(path, { method: path.endsWith('schedules') ? 'GET' : 'POST' })).status).toBe(401);
  }
  process.env.CHAMPIONSHIP_EVENT_ID = event.id;
  process.env.CHAMPIONSHIP_SCHEDULER_URL = "https://scheduler.example.test"; process.env.CHAMPIONSHIP_SCHEDULER_TOKEN = "fixture";
  globalThis.fetch = (async () => Response.json({ accepted: true, eventId: "wrong" })) as unknown as typeof fetch;
  await expect(requestChampionshipScheduleSync(event.id)).rejects.toThrow("acknowledge");
  globalThis.fetch = (async () => Response.json({ accepted: true, eventId: event.id })) as unknown as typeof fetch;
  expect(await requestChampionshipScheduleSync(event.id)).toEqual({ accepted: true });
});

test("local one-shot registration is durable, deduplicated and restores only explicit events", async () => {
  const { db, event, actorId } = await fixture();
  delete process.env.CHAMPIONSHIP_SCHEDULER_URL; delete process.env.CHAMPIONSHIP_SCHEDULER_TOKEN;
  const { restoreLocalChampionshipSchedules, synchronizeLocalChampionshipSchedules } = await import("../services/championship-scheduling.js");
  await restoreLocalChampionshipSchedules(db);
  expect((await db.select().from(schema.competitionAudit)).filter(row => row.action === "local_scheduler_enabled")).toHaveLength(0);
  expect(await synchronizeLocalChampionshipSchedules(db, event.id)).toMatchObject({ accepted: true, registered: 17 });
  stopLocalChampionshipTimers(); await restoreLocalChampionshipSchedules(db);
  expect((await db.select().from(schema.competitionAudit)).filter(row => row.action === "local_scheduler_enabled")).toHaveLength(1);
  await pauseChampionship(db, event.id, actorId, randomUUID());
  expect(await synchronizeLocalChampionshipSchedules(db, event.id)).toMatchObject({ registered: 0 });
});

test("pause prevents new admissions but permits redelivery of an already accepted launch", async () => {
  const { db, event, actorId } = await fixture();
  const manifest = await championshipScheduleManifest(db, event.id), first = manifest.matches[0]!;
  await expect(dispatchScheduledChampionshipMatch(db, first, { now: "2030-01-02T00:00:00.000Z", launch: async () => { throw new Error("delivery offline"); } })).rejects.toThrow("delivery offline");
  const attempts = await db.select().from(schema.championshipMatchAttempts);
  await pauseChampionship(db, event.id, actorId, randomUUID());
  const launches: string[] = [];
  expect(await dispatchScheduledChampionshipMatch(db, first, { now: "2030-01-02T00:00:00.000Z", launch: async (_db, id) => { launches.push(id); } })).toMatchObject({ accepted: true, gameId: attempts[0]!.gameId });
  expect(launches).toEqual([attempts[0]!.gameId]);
  expect(await dispatchScheduledChampionshipMatch(db, manifest.matches[1]!, { now: "2030-01-02T00:00:00.000Z", launch: async () => { throw new Error("must not launch"); } })).toMatchObject({ ignored: "obsolete" });
  expect(await db.select().from(schema.championshipMatchAttempts)).toHaveLength(1);
});

test("dedicated service credentials outlast the event without user-session expiry or free-queue scope", async () => {
  const { db, actorId, event } = await fixture();
  const { createChampionshipServiceToken } = await import("../services/championship-service-token.js");
  const { decodeJwt } = await import("jose");
  process.env.JWT_SECRET ??= "championship-service-fixture";
  await db.insert(schema.servicePrincipals).values({ userId: actorId, purpose: "championship" });
  const expiry = new Date(Date.now() + 90 * 86400_000);
  const token = await createChampionshipServiceToken(db, actorId, expiry, { eventId: event.id, role: "controller" });
  const claims = decodeJwt(token);
  expect(claims.operations).toEqual(["manifest", "dispatch", "complete"]);
  expect(claims.eventId).toBe(event.id);
  expect(claims.exp! - claims.iat!).toBeGreaterThan(17 * 86400);
  const app = createChampionshipRoutes(db);
  expect((await app.request(`/api/internal/championships/${event.id}/schedules`, { headers: { Authorization: `Bearer ${token}` } })).status).toBe(200);
  await db.update(schema.servicePrincipals).set({ enabled: false }).where(eq(schema.servicePrincipals.userId, actorId));
  expect((await app.request(`/api/internal/championships/${event.id}/schedules`, { headers: { Authorization: `Bearer ${token}` } })).status).toBe(403);
  await expect(createChampionshipServiceToken(db, actorId, expiry, { eventId: event.id, role: "controller" })).rejects.toThrow("Enabled championship");
});

test("staging refuses local timers and startup restoration without external authority", async () => {
  const { db } = await championshipFixture();
  process.env.NODE_ENV = "staging";
  delete process.env.CHAMPIONSHIP_SCHEDULER_URL; delete process.env.CHAMPIONSHIP_SCHEDULER_TOKEN;
  const { assertChampionshipSchedulerConfigured, synchronizeLocalChampionshipSchedules, restoreLocalChampionshipSchedules } = await import("../services/championship-scheduling.js");
  expect(assertChampionshipSchedulerConfigured).toThrow("scheduler URL and token");
  await expect(synchronizeLocalChampionshipSchedules(db, "never-read")).rejects.toThrow("development-only");
  await restoreLocalChampionshipSchedules(db);
  expect(await db.select().from(schema.competitionAudit)).toHaveLength(0);
});

test("staging gateway rejects exact execution even with an authorized service", async () => {
  const { db, actorId, event } = await championshipFixture();
  process.env.NODE_ENV = "staging"; process.env.INFLUENCE_API_ROLE = "gateway";
  process.env.JWT_SECRET ??= "championship-service-fixture";
  await db.insert(schema.servicePrincipals).values({ userId: actorId, purpose: "championship" });
  const { createChampionshipServiceToken } = await import("../services/championship-service-token.js");
  const token = await createChampionshipServiceToken(db, actorId, new Date(Date.now() + 60_000), { eventId: event.id, role: "launcher" });
  const response = await createChampionshipRoutes(db).request("/api/internal/championships/games/launch", { method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }, body: JSON.stringify({ gameId: randomUUID() }) });
  expect(response.status).toBe(503);
  expect(await response.json()).toEqual({ error: "Use the game-worker launch endpoint" });
});

test("scoped credentials reject foreign events, operations, sessions, expired tokens and superseded games", async () => {
  const { db, actorId, event } = await fixture();
  process.env.JWT_SECRET = "scoped-service-test";
  await db.insert(schema.servicePrincipals).values({ userId: actorId, purpose: "championship" });
  const { createChampionshipServiceToken, assertChampionshipGameScope } = await import("../services/championship-service-token.js");
  const { createSessionToken, verifySessionToken } = await import("../middleware/auth.js");
  const { SignJWT } = await import("jose");
  const expiry = new Date(Date.now() + 60_000);
  const controller = await createChampionshipServiceToken(db, actorId, expiry, { eventId: event.id, role: "controller" });
  const launcher = await createChampionshipServiceToken(db, actorId, expiry, { eventId: event.id, role: "launcher" });
  const app = createChampionshipRoutes(db);
  const call = (token: string, path: string, body?: unknown) => app.request(path, { method: body ? "POST" : "GET", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }, ...(body ? { body: JSON.stringify(body) } : {}) });
  expect(await verifySessionToken(controller)).toBeNull();
  expect((await call(controller, `/api/internal/championships/${randomUUID()}/schedules`)).status).toBe(403);
  expect((await call(launcher, `/api/internal/championships/${event.id}/schedules`)).status).toBe(403);
  expect((await call(controller, "/api/internal/championships/games/launch", { gameId: randomUUID() })).status).toBe(403);
  const unscoped = await createSessionToken(actorId, { permissions: ["dispatch_championship"] });
  expect((await call(unscoped, `/api/internal/championships/${event.id}/schedules`)).status).toBe(401);
  const expired = await new SignJWT({ token_type: "championship_service", eventId: event.id, operations: ["manifest"] }).setProtectedHeader({ alg: "HS256" }).setIssuer("influence-api").setAudience("influence-championship").setSubject(actorId).setExpirationTime(Math.floor(Date.now()/1000)-1).sign(new TextEncoder().encode(process.env.JWT_SECRET));
  expect((await call(expired, `/api/internal/championships/${event.id}/schedules`)).status).toBe(401);
  const manifest = await championshipScheduleManifest(db, event.id);
  const result = await dispatchScheduledChampionshipMatch(db, manifest.matches[0]!, { now: "2030-01-02T00:00:00Z", launch: async () => {} });
  if (!("gameId" in result) || !result.gameId) throw Error("Missing accepted game");
  await assertChampionshipGameScope(db, event.id, result.gameId);
  const path = `/api/internal/championships/games/${result.gameId}/complete`;
  expect((await call(launcher, path, {})).status).toBe(403);
  expect((await call(controller, path, {})).status).toBe(200);
  expect((await call(controller, path, {})).status).toBe(200);
  expect((await call(controller, `/api/internal/championships/games/${randomUUID()}/complete`, {})).status).toBe(403);
  await db.update(schema.championshipMatches).set({ gameId: null }).where(eq(schema.championshipMatches.id, manifest.matches[0]!.matchId));
  expect((await call(controller, path, {})).status).toBe(403);
  expect((await call(launcher, "/api/internal/championships/games/launch", { gameId: result.gameId })).status).toBe(403);
});

test("credential pairs enforce distinct identities and independently revoke controller access", async () => {
  process.env.JWT_SECRET = "scoped-pair-fixture";
  const { db, actorId, event } = await fixture();
  const launcherId = randomUUID();
  await db.insert(schema.users).values({ id: launcherId });
  await db.insert(schema.servicePrincipals).values([{ userId: actorId, purpose: "championship" }, { userId: launcherId, purpose: "championship" }]);
  const { createChampionshipServiceTokenPair, authorizeChampionshipService } = await import("../services/championship-service-token.js");
  const input = { controllerUserId: actorId, launcherUserId: launcherId, eventId: event.id, expiresAt: new Date(Date.now() + 60_000) };
  await expect(createChampionshipServiceTokenPair(db, { ...input, launcherUserId: actorId })).rejects.toThrow("Separate controller");
  const pair = await createChampionshipServiceTokenPair(db, input);
  expect((await authorizeChampionshipService(db, `Bearer ${pair.controller}`, "manifest")).eventId).toBe(event.id);
  expect((await authorizeChampionshipService(db, `Bearer ${pair.launcher}`, "launch")).userId).toBe(launcherId);
  await db.update(schema.servicePrincipals).set({ enabled: false }).where(eq(schema.servicePrincipals.userId, actorId));
  await expect(authorizeChampionshipService(db, `Bearer ${pair.controller}`, "manifest")).rejects.toThrow("disabled");
  expect((await authorizeChampionshipService(db, `Bearer ${pair.launcher}`, "launch")).eventId).toBe(event.id);
});

 test("staging gateway permits only its exact authenticated private Docker proxy launch", async () => {
  const { assertChampionshipLaunchConfigured } = await import("../services/championship-launch.js");
  process.env.NODE_ENV = "staging";
  process.env.INFLUENCE_DEPLOYMENT_ENVIRONMENT = "staging";
  process.env.INFLUENCE_API_ROLE = "gateway";
  process.env.CHAMPIONSHIP_GAME_LAUNCH_TOKEN = "fixture-scoped-launch-token";
  const path = "/api/internal/championships/games/launch";
  process.env.CHAMPIONSHIP_GAME_LAUNCH_URL = `http://caddy${path}`;
  expect(() => assertChampionshipLaunchConfigured()).not.toThrow();
  for (const origin of ["http://caddy:81", "http://caddy.example", "http://127.0.0.1", "http://game-worker:3002", "http://user@caddy"]) {
    process.env.CHAMPIONSHIP_GAME_LAUNCH_URL = `${origin}${path}`;
    expect(() => assertChampionshipLaunchConfigured()).toThrow();
  }
  for (const suffix of ["?extra=1", "#extra", "/extra"]) {
    process.env.CHAMPIONSHIP_GAME_LAUNCH_URL = `http://caddy${path}${suffix}`;
    expect(() => assertChampionshipLaunchConfigured()).toThrow();
  }
  process.env.CHAMPIONSHIP_GAME_LAUNCH_URL = `http://caddy${path}`;
  process.env.INFLUENCE_API_ROLE = "game-worker";
  expect(() => assertChampionshipLaunchConfigured()).toThrow();
  process.env.INFLUENCE_API_ROLE = "gateway";
  process.env.NODE_ENV = "production";
  expect(() => assertChampionshipLaunchConfigured()).toThrow();
  process.env.NODE_ENV = "staging";
  process.env.INFLUENCE_DEPLOYMENT_ENVIRONMENT = "production";
  expect(() => assertChampionshipLaunchConfigured()).toThrow();
  process.env.INFLUENCE_DEPLOYMENT_ENVIRONMENT = "staging";
  delete process.env.CHAMPIONSHIP_GAME_LAUNCH_TOKEN;
  expect(() => assertChampionshipLaunchConfigured()).toThrow();
});

test("F-011: Influence championship start skips Cross-Game Memory injection even for memory-enabled Game Master Pass entrants", async () => {
  const { db, event } = await fixture();
  const entries = await db
    .select()
    .from(schema.championshipEntries)
    .where(eq(schema.championshipEntries.eventId, event.id));
  const entrant = entries[0]!;
  const now = new Date();

  // Grant the entrant owner an active Game Master Pass, enable memory, and populate a real Influence notebook
  await db.insert(schema.billingSubscriptions).values({
    stripeSubscriptionId: `sub_f011_${randomUUID()}`,
    userId: entrant.ownerId,
    stripeCustomerId: `cus_f011_${randomUUID()}`,
    stripeMode: "test",
    stripeProductId: "prod_gm",
    stripePriceId: "price_gm",
    planId: "game_master_monthly",
    status: "active",
    currentPeriodStart: now.toISOString(),
    currentPeriodEnd: new Date(now.getTime() + 30 * 86_400_000).toISOString(),
  });
  await db
    .update(schema.agentProfiles)
    .set({ memoryEnabled: true })
    .where(eq(schema.agentProfiles.id, entrant.agentId));
  const { updateAgentMemoryPlaybook } = await import("../services/agent-memory.js");
  await updateAgentMemoryPlaybook(db, {
    agentProfileId: entrant.agentId,
    actorUserId: entrant.ownerId,
    gameKind: "influence",
    notes: ["SECRET_CHAMPIONSHIP_MEMORY_MUST_NEVER_INJECT"],
  });

  const manifest = await championshipScheduleManifest(db, event.id);
  const allMatches = await db
    .select()
    .from(schema.championshipMatches)
    .where(eq(schema.championshipMatches.eventId, event.id));
  const influenceMatchRow = allMatches.find((m) => m.gameKind === "influence")!;
  const influenceMatch = manifest.matches.find((m) => m.matchId === influenceMatchRow.id)!;
  const dispatched = await dispatchScheduledChampionshipMatch(db, influenceMatch, {
    now: "2030-06-01T00:00:00Z",
    launch: async () => {},
  });
  if (!("gameId" in dispatched) || !dispatched.gameId) {
    throw new Error("Missing accepted championship Influence game");
  }

  const seats = await db
    .select()
    .from(schema.gamePlayers)
    .where(eq(schema.gamePlayers.gameId, dispatched.gameId));
  expect(seats.length).toBe(8);
  for (const seat of seats) {
    const cfg = JSON.parse(seat.agentConfig) as Record<string, unknown>;
    expect(cfg.crossGameMemory).toBeUndefined();
    expect(seat.agentConfig).not.toContain("SECRET_CHAMPIONSHIP_MEMORY_MUST_NEVER_INJECT");
  }
});
