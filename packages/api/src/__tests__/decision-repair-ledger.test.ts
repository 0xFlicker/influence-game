import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { Hono } from "hono";
import { Phase, type DecisionRepairRecord } from "@influence/engine";
import type { DrizzleDB } from "../db/index.js";
import { schema } from "../db/index.js";
import { seedRBAC } from "../db/rbac-seed.js";
import { createSessionToken } from "../middleware/auth.js";
import { createAdminRoutes } from "../routes/admin.js";
import {
  readProducerDecisionRepairLedger,
  recordGameDecisionRepair,
} from "../services/decision-repair-ledger.js";
import { hashCanonicalEvent } from "../services/game-events.js";
import { insertGame, insertOwner } from "./durable-run-test-utils.js";
import { setupTestDB } from "./test-utils.js";

describe("producer-visible decision fallback and repair ledger (R5)", () => {
  let db: DrizzleDB;
  let gameId: string;
  let ownerEpoch: string;
  let previousJwtSecret: string | undefined;

  beforeEach(async () => {
    previousJwtSecret = process.env.JWT_SECRET;
    process.env.JWT_SECRET = "decision-repair-ledger-test-secret";
    db = await setupTestDB();
    await seedRBAC(db);
    gameId = await insertGame(db);
    ownerEpoch = await insertOwner(db, gameId);
  });

  afterEach(() => {
    if (previousJwtSecret === undefined) delete process.env.JWT_SECRET;
    else process.env.JWT_SECRET = previousJwtSecret;
  });

  test("persists bounded deduplicated repair entries, links event sequences, and merges historical canonical fallbacks", async () => {
    const seed1 = `${gameId}:1:vote:p1:vote`;
    const repair: DecisionRepairRecord = {
      actorId: "p1",
      actorName: "Atlas",
      action: "vote",
      round: 1,
      phase: Phase.VOTE,
      reason: "invalid_model_output",
      repairedFields: ["empowerTarget"],
      originalInvalidValue: "invalid-ghost-player",
      chosenRepair: "p2",
      model: "katana:q-naifu-a3b",
      seed: seed1,
      recordedAt: "2026-12-11T12:00:00.000Z",
    };

    // Duplicate record with same (gameId, seed) is idempotent
    expect(await recordGameDecisionRepair(db, { gameId, ownerEpoch, repair })).toEqual({ recorded: true });
    expect(await recordGameDecisionRepair(db, { gameId, ownerEpoch, repair })).toEqual({ recorded: true });

    // Insert canonical events: one matching seed1 (linked to ledger row) and one historical fallback without a ledger row
    const event1 = {
      sequence: 1,
      gameId,
      round: 1,
      phase: Phase.VOTE,
      type: "vote.cast" as const,
      timestamp: "2026-12-11T12:00:01.000Z",
      source: "engine" as const,
      visibility: "public" as const,
      payloadVersion: 1 as const,
      sourcePointers: [{
        kind: "agent_turn" as const,
        actorId: "p1",
        action: "vote",
        round: 1,
        phase: Phase.VOTE,
        engineFallback: { source: "engine" as const, reason: "invalid_model_output", seed: seed1 },
      }],
      payload: { voterId: "p1", empowerTarget: "p2", exposeTarget: null },
    };
    const event2 = {
      sequence: 2,
      gameId,
      round: 2,
      phase: Phase.COUNCIL,
      type: "council.vote_cast" as const,
      timestamp: "2026-12-11T12:05:00.000Z",
      source: "engine" as const,
      visibility: "public" as const,
      payloadVersion: 1 as const,
      sourcePointers: [{
        kind: "agent_turn" as const,
        actorId: "p2",
        action: "council-vote",
        round: 2,
        phase: Phase.COUNCIL,
        engineFallback: { source: "engine" as const, reason: "provider_exhausted", seed: `${gameId}:2:council:p2:council-vote` },
      }],
      payload: { voterId: "p2", target: "p3" },
    };

    await db.insert(schema.gameEvents).values([
      {
        gameId,
        sequence: 1,
        eventType: event1.type,
        ownerEpoch,
        visibility: event1.visibility,
        payloadVersion: 1,
        envelope: event1 as unknown as Record<string, unknown>,
        sourcePointers: event1.sourcePointers,
        eventHash: hashCanonicalEvent(event1),
        createdAt: event1.timestamp,
      },
      {
        gameId,
        sequence: 2,
        eventType: event2.type,
        ownerEpoch,
        visibility: event2.visibility,
        payloadVersion: 1,
        envelope: event2 as unknown as Record<string, unknown>,
        sourcePointers: event2.sourcePointers,
        eventHash: hashCanonicalEvent(event2),
        createdAt: event2.timestamp,
      },
    ]);

    const ledger = await readProducerDecisionRepairLedger(db, gameId);
    expect(ledger.fallbackCount).toBe(2);
    expect(ledger.ledgerEntryCount).toBe(1);
    expect(ledger.canonicalOnlyCount).toBe(1);
    expect(ledger.byReason).toEqual({
      invalid_model_output: 1,
      provider_exhausted: 1,
    });
    expect(ledger.byAction).toEqual({
      vote: 1,
      "council-vote": 1,
    });
    expect(ledger.entries[0]).toMatchObject({
      provenance: "ledger",
      round: 1,
      phase: Phase.VOTE,
      actorId: "p1",
      actorName: "Atlas",
      action: "vote",
      reason: "invalid_model_output",
      repairedFields: ["empowerTarget"],
      originalInvalidValue: "invalid-ghost-player",
      chosenRepair: "p2",
      model: "katana:q-naifu-a3b",
      eventSequence: 1,
    });
    expect(ledger.entries[1]).toMatchObject({
      provenance: "canonical_fallback_only",
      round: 2,
      phase: Phase.COUNCIL,
      actorId: "p2",
      action: "council-vote",
      reason: "provider_exhausted",
      eventSequence: 2,
    });
  });

  test("admin endpoint exposes decision repairs only to authorized admins and denies ordinary gamers", async () => {
    const adminUserId = "user-admin-r5";
    const gamerUserId = "user-gamer-r5";
    await db.insert(schema.users).values([
      { id: adminUserId, walletAddress: "0xadminr5" },
      { id: gamerUserId, walletAddress: "0xgamerr5" },
    ]);
    const [sysopRole] = await db.select({ id: schema.roles.id }).from(schema.roles).where(eq(schema.roles.name, "sysop"));
    const [gamerRole] = await db.select({ id: schema.roles.id }).from(schema.roles).where(eq(schema.roles.name, "gamer"));
    await db.insert(schema.userRoles).values([
      { userId: adminUserId, roleId: sysopRole!.id, grantedBy: adminUserId },
      { userId: gamerUserId, roleId: gamerRole!.id, grantedBy: adminUserId },
    ]);

    await recordGameDecisionRepair(db, {
      gameId,
      ownerEpoch,
      repair: {
        actorId: "p1",
        actorName: "Atlas",
        action: "vote",
        round: 1,
        phase: Phase.VOTE,
        reason: "invalid_model_output",
        repairedFields: ["empowerTarget"],
        originalInvalidValue: "",
        chosenRepair: "p2",
        model: "katana:test-model",
        seed: `${gameId}:1:vote:p1:vote`,
        recordedAt: "2026-12-11T12:00:00.000Z",
      },
    });

    const app = new Hono();
    app.route("/", createAdminRoutes(db));

    const adminToken = await createSessionToken(adminUserId);
    const gamerToken = await createSessionToken(gamerUserId);

    const denied = await app.request(`/api/admin/games/${gameId}/decision-repairs`, {
      headers: { Authorization: `Bearer ${gamerToken}` },
    });
    expect(denied.status).toBe(403);

    const allowed = await app.request(`/api/admin/games/${gameId}/decision-repairs`, {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    expect(allowed.status).toBe(200);
    const body = await allowed.json() as { fallbackCount: number; entries: Array<{ originalInvalidValue: unknown; chosenRepair: unknown; model: string }> };
    expect(body.fallbackCount).toBe(1);
    expect(body.entries[0]).toMatchObject({
      originalInvalidValue: "",
      chosenRepair: "p2",
      model: "katana:test-model",
    });
  });
});
