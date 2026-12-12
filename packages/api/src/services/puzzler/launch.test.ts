import { expect, test } from "bun:test";
import { and, eq } from "drizzle-orm";
import { setupTestDB } from "../../__tests__/test-utils";
import { grantTestAuthority } from "../../__tests__/rbac-fixtures";
import { randomUUID } from "node:crypto";
import { DEFAULT_MODEL_CATALOG_ID, resolveProviderManifest } from "@influence/engine";
import { canonicalDigest } from "@influence/engine/competitions/schemas";
import { createDirector } from "@influence/engine/competitions/communication";
import { storeJson, storeText } from "../payload-storage";
import { schema } from "../../db";
import { setCloudJobTransportForTests } from "../cloud-job-dispatcher";
import { launchExactGameWithOutcome } from "../game-launch";
import { adoptInProgressDurableGamesOnStartup } from "../startup-durable-games";
import { isPuzzlerRunning } from "./controller";
import { claimPuzzler, persistNewPuzzlerMatch } from "./journal";
import { startOperatorPuzzlerMatch } from "./operations";

/** Exercise launch authority only. No game implementation or provider is invoked. */
async function createPlaytestFixture(db: Awaited<ReturnType<typeof setupTestDB>>) {
  const owner = randomUUID(), version = canonicalDigest({ owner });
  await db.insert(schema.users).values({ id: owner });
  await grantTestAuthority(db, owner, ["manage_competitions"]);
  await db.insert(schema.competitions).values({ id: version, slug: owner, title: "Launch", ownerId: owner, specification: await storeText("Launch") });
  const body = await storeJson({});
  await db.insert(schema.competitionVersions).values({ digest: version, competitionId: version, version: 1,
    status: "qualified", manifest: body, files: body, qualification: body });
  const roster = ["s1", "s2", "s3"], model = DEFAULT_MODEL_CATALOG_ID;
  const commission = { outcome: { kind: "ranking" }, consequence: { kind: "record_result" }, criteriaId: "score", tiePolicyId: "order" } as const;
  const providerRoute = resolveProviderManifest([{ catalogId: model }])[0]!;
  const seats = roster.map(id => ({ id, name: id, ownerId: null, model, providerRoute, agentProfileId: null,
    avatarUrl: null, fullBodyReferenceUrl: null, portraitCrop: null, headPosition: null }));
  const gameId = await persistNewPuzzlerMatch(db, owner, randomUUID(), version, {
    sdk: 3, purpose: "play", initialize: { commission, roster }, seats, maxProviderCostUsd: 1,
  }, { rule: { commission, roster }, director: createDirector(roster) }, { kind: "initialized" });
  return { owner, gameId };
}

test("Puzzler admits the same durable match for the local scanner and the exact cloud launcher", async () => {
  const db = await setupTestDB();
  const { gameId, owner: operator } = await createPlaytestFixture(db);
  const scan = (processId: string) => adoptInProgressDurableGamesOnStartup(db, { gameId, processId, start: async () => {} });
  expect((await scan("worker-a")).adopted).toEqual([]);
  await expect(claimPuzzler(db, gameId, {})).rejects.toThrow("no accepted execution request");
  const oldUrl = process.env.HOUSE_GAME_LAUNCH_QUEUE_URL;
  const phases: string[] = [];
  try {
    process.env.HOUSE_GAME_LAUNCH_QUEUE_URL = "https://sqs.example.test/game-launch";
    setCloudJobTransportForTests({ async send({ body }) {
      const message = JSON.parse(body) as { gameId: string; trigger: string; phase: string };
      expect(message.gameId).toBe(gameId);
      expect(message.trigger).toBe("exact_launch");
      const [game] = await db.select({ status: schema.games.status }).from(schema.games).where(eq(schema.games.id, gameId));
      phases.push(message.phase + "/" + game!.status);
      return { messageId: String(phases.length) };
    } });
    await db.delete(schema.userRoles).where(eq(schema.userRoles.userId, operator));
    await expect(startOperatorPuzzlerMatch(db, gameId, "models", operator)).rejects.toMatchObject({ status: 403 });
    await grantTestAuthority(db, operator, ["manage_competitions"]);
    await expect(startOperatorPuzzlerMatch(db, gameId, "models", "ungranted")).rejects.toMatchObject({ status: 403 });
    expect(phases).toEqual([]);
    await expect(startOperatorPuzzlerMatch(db, gameId, "models", operator)).resolves.toEqual({ gameId, status: "running" });
    expect(phases).toEqual(["pre_commit/waiting", "committed/in_progress"]);
    // Revoking the operator prevents new requests, but the admitted match still recovers.
    await db.delete(schema.userRoles).where(eq(schema.userRoles.userId, operator));
    expect(isPuzzlerRunning(gameId)).toBe(false);
    expect(await db.select().from(schema.gameRunOwners).where(eq(schema.gameRunOwners.gameId, gameId))).toHaveLength(0);
    expect((await scan("worker-a")).adopted).toEqual([gameId]);
    const [claimed] = await db.select().from(schema.gameRunOwners).where(eq(schema.gameRunOwners.gameId, gameId));
    expect(claimed?.processId).toBe("worker-a");
    expect((await scan("worker-b")).adopted).toEqual([]);
    await db.update(schema.gameRunOwners).set({ expiresAt: new Date(0).toISOString() }).where(eq(schema.gameRunOwners.ownerEpoch, claimed!.ownerEpoch));
    let adoptedEpoch: string | undefined;
    const resumed = await launchExactGameWithOutcome(db, gameId, { start: async (_db, id, epoch) => {
      expect(id).toBe(gameId); adoptedEpoch = epoch;
      return {};
    } });
    expect(resumed).toMatchObject({ outcome: "adopted", adoptedExistingProgress: true, ownerEpoch: adoptedEpoch });
    expect(adoptedEpoch).not.toBe(claimed!.ownerEpoch);
    expect(await db.select().from(schema.gameRunOwners).where(and(eq(schema.gameRunOwners.gameId, gameId), eq(schema.gameRunOwners.status, "active")))).toHaveLength(1);
  } finally {
    setCloudJobTransportForTests(null);
    if (oldUrl === undefined) delete process.env.HOUSE_GAME_LAUNCH_QUEUE_URL;
    else process.env.HOUSE_GAME_LAUNCH_QUEUE_URL = oldUrl;
  }
});

test("old scripted runs cannot resume through an operator request or worker adoption", async () => {
  const db = await setupTestDB();
  const { gameId, owner: operator } = await createPlaytestFixture(db);
  const [game] = await db.select().from(schema.games).where(eq(schema.games.id, gameId));
  const config = JSON.stringify({ ...JSON.parse(game!.config), executionPolicy: "scripted" });
  await db.update(schema.games).set({ status: "in_progress", config }).where(eq(schema.games.id, gameId));
  await db.update(schema.puzzlerMatches).set({ status: "running" }).where(eq(schema.puzzlerMatches.gameId, gameId));

  await expect(startOperatorPuzzlerMatch(db, gameId, "models", operator)).rejects.toThrow("original execution policy");
  await expect(claimPuzzler(db, gameId, { processId: "legacy-adoption" })).rejects.toThrow("model execution policy");
  expect(await db.select().from(schema.gameRunOwners)).toHaveLength(0);
  expect(await db.select().from(schema.providerCallAttempts)).toHaveLength(0);
  expect(await db.select().from(schema.puzzlerEvents)).toHaveLength(1);
  expect((await db.select().from(schema.games).where(eq(schema.games.id, gameId)))[0]?.config).toBe(config);
});
