import { storeJson } from "../services/payload-storage.js";
import { beforeEach, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import {
  Phase,
  type CanonicalGameEvent,
  type GamePublicationPayloadV1,
} from "@influence/engine";
import type { DrizzleDB } from "../db/index.js";
import { schema } from "../db/index.js";
import {
  GamePublicationIntegrityError,
  readDueGamePublicationSuffix,
  startDueGamePublicationRuntime,
} from "../services/game-publications.js";
import { appendGameEvents } from "../services/game-events.js";
import { setupTestDB } from "./test-utils.js";
import { insertGame, insertOwner } from "./durable-run-test-utils.js";

const NOW = "2026-08-27T12:00:00.000Z";
const DUE = "2026-08-27T11:59:59.000Z";
const SHA = `sha256:${"1".repeat(64)}`;

describe("durable game publications", () => {
  let db: DrizzleDB;

  beforeEach(async () => {
    db = await setupTestDB();
  });

  test("materializes a contiguous viewer-safe suffix from committed references", async () => {
    const fixture = await createPublicationFixture(db);
    const phaseEvent = canonicalPhaseEvent(fixture.gameId, 1);
    const voteEvent = canonicalVoteEvent(fixture.gameId, 2);
    await appendGameEvents(db, {
      gameId: fixture.gameId,
      ownerEpoch: fixture.ownerEpoch,
      events: [phaseEvent, voteEvent],
    });
    await insertTranscript(db, fixture.gameId, fixture.turnId, 1, "A durable hello");

    await insertPublication(db, fixture, 1, {
      version: 1,
      kind: "canonical_event",
      eventSequence: 1,
    });
    await insertPublication(db, fixture, 2, {
      version: 1,
      kind: "transcript_entry",
      turnId: fixture.turnId,
      transcriptOrdinal: 1,
    });
    await insertPublication(db, fixture, 3, {
      version: 1,
      kind: "canonical_event",
      eventSequence: 2,
    });

    const publications = await readDueGamePublicationSuffix(db, fixture.gameId, {
      now: new Date(NOW),
    });

    expect(publications.map((publication) => publication.publicationSequence)).toEqual([1, 2, 3]);
    expect(publications[0]?.payload).toEqual({
      type: "phase_change",
      phase: "LOBBY",
      round: 1,
      alivePlayers: ["player-a", "player-b"],
    });
    expect(publications[1]?.payload).toMatchObject({
      type: "message",
      entry: {
        entrySequence: 1,
        from: "player-a",
        text: "A durable hello",
      },
    });
    expect(publications[2]?.payload).toMatchObject({
      type: "viewer_decision_event",
      gameId: fixture.gameId,
      event: { sequence: 2, type: "vote.cast" },
    });
  });

  test("does not release held rows or jump a publication gap", async () => {
    const fixture = await createPublicationFixture(db);
    await insertViewerEvent(db, fixture, 1, "one");
    await insertViewerEvent(db, fixture, 2, "held", null);

    const publications = await readDueGamePublicationSuffix(db, fixture.gameId, {
      now: new Date(NOW),
    });
    expect(publications).toHaveLength(1);
    expect(publications[0]?.publicationSequence).toBe(1);
  });

  test.each([
    { phase: "LOBBY", scope: "public" as const, context: { visualScene: { id: "lobby-scene", roomId: "lobby" as const } } },
    { phase: "FORMAT_MINGLE", scope: "mingle" as const, context: { visualScene: { id: "room-scene", roomId: "mingle-1" as const } } },
    { phase: "VOTE", scope: "public" as const, context: { acceptedBallot: { voterId: "player-a", targetId: "player-b", purpose: "empower" as const } } },
    { phase: "FORMAT_RESOLVE", scope: "public" as const, context: { presentationPurpose: "farewell" as const } },
    { phase: "FORMAT_MINGLE", scope: "public" as const, context: { anonymous: true } },
  ])("preserves accepted presentation metadata in the %s publication feed", async ({ phase, scope, context }) => {
    const fixture = await createPublicationFixture(db);
    await insertTranscript(db, fixture.gameId, fixture.turnId, 1, "Accepted speech");
    await db.update(schema.transcripts).set({ phase, scope, dialogueKind: "public_speech", firstDurableEventSequence: 42, safeContext: { version: 1, ...context, decisionId: "private-decision" } })
      .where(eq(schema.transcripts.gameId, fixture.gameId));
    await insertPublication(db, fixture, 1, { version: 1, kind: "transcript_entry", turnId: fixture.turnId, transcriptOrdinal: 1 });
    const [publication] = await readDueGamePublicationSuffix(db, fixture.gameId, { now: new Date(NOW) });
    expect(publication?.payload).toMatchObject({ type: "message", entry: { entrySequence: 1, dialogueKind: "public_speech", firstDurableEventSequence: 42, text: "Accepted speech", ...context } });
    if (publication?.payload.type !== "message") throw new Error("Missing dialogue publication");
    expect(publication.payload.entry).not.toHaveProperty("decisionId");
    if ("anonymous" in context) {
      expect(publication.payload.entry.from).toBe("Anonymous");
      expect(publication.payload.entry).not.toHaveProperty("speakerPlayerId");
    }
  });

  test("fails closed when a canonical publication has no viewer-safe projection", async () => {
    const fixture = await createPublicationFixture(db);
    const roundStarted: CanonicalGameEvent = {
      sequence: 1,
      gameId: fixture.gameId,
      round: 1,
      phase: null,
      type: "round.started",
      timestamp: NOW,
      source: "engine",
      visibility: "system",
      payloadVersion: 1,
      sourcePointers: [],
      payload: { round: 1 },
    };
    await appendGameEvents(db, {
      gameId: fixture.gameId,
      ownerEpoch: fixture.ownerEpoch,
      events: [roundStarted],
    });
    await insertPublication(db, fixture, 1, {
      version: 1,
      kind: "canonical_event",
      eventSequence: 1,
    });

    await expect(readDueGamePublicationSuffix(db, fixture.gameId, {
      now: new Date(NOW),
    })).rejects.toBeInstanceOf(GamePublicationIntegrityError);
  });

  test("fails closed when a stored publication payload is not exact", async () => {
    const fixture = await createPublicationFixture(db);
    await insertViewerEvent(db, fixture, 1, "one");
    await db.execute(sql`
      UPDATE game_publications
      SET payload = payload || '{"unexpected":true}'::jsonb
      WHERE game_id = ${fixture.gameId}
    `);

    await expect(readDueGamePublicationSuffix(db, fixture.gameId, {
      now: new Date(NOW),
    })).rejects.toBeInstanceOf(GamePublicationIntegrityError);
  });

  test("polling release is at-least-once without mutating durable rows", async () => {
    const fixture = await createPublicationFixture(db);
    await insertViewerEvent(db, fixture, 1, "one");
    const released: number[] = [];
    const runtime = await startDueGamePublicationRuntime(db, {
      broadcast(publication) {
        released.push(publication.publicationSequence);
      },
      now: () => new Date(NOW),
      pollIntervalMs: 60_000,
      skipExistingAtStartup: false,
    });

    expect(await runtime.flushDue()).toBe(1);
    expect(await runtime.flushDue()).toBe(0);
    expect(released).toEqual([1]);
    expect((await db.select({ availableAt: schema.gamePublications.availableAt })
      .from(schema.gamePublications)
      .where(eq(schema.gamePublications.gameId, fixture.gameId)))[0]?.availableAt).toBe(DUE);
    await runtime.stop();
  });

  test("retries a publication whose live broadcast failed", async () => {
    const fixture = await createPublicationFixture(db);
    await insertViewerEvent(db, fixture, 1, "one");
    const released: number[] = [];
    let fail = true;
    const runtime = await startDueGamePublicationRuntime(db, {
      broadcast(publication) {
        released.push(publication.publicationSequence);
        if (fail) {
          fail = false;
          throw new Error("live lane unavailable");
        }
      },
      now: () => new Date(NOW),
      pollIntervalMs: 60_000,
      skipExistingAtStartup: false,
    });

    await expect(runtime.flushDue()).rejects.toThrow("live lane unavailable");
    expect(await runtime.flushDue()).toBe(1);
    expect(released).toEqual([1, 1]);
    await runtime.stop();
  });

  test("starts after rows that were already due and releases later commits", async () => {
    const fixture = await createPublicationFixture(db);
    await insertViewerEvent(db, fixture, 1, "existing");
    const released: number[] = [];
    const runtime = await startDueGamePublicationRuntime(db, {
      broadcast(publication) {
        released.push(publication.publicationSequence);
      },
      now: () => new Date(NOW),
      pollIntervalMs: 60_000,
    });

    expect(await runtime.flushDue()).toBe(0);
    await insertViewerEvent(db, fixture, 2, "new");
    expect(await runtime.flushDue()).toBe(1);
    expect(released).toEqual([2]);
    await runtime.stop();
  });

  test("publishes a committed diary entry but fails closed for huddle and thinking scopes", async () => {
    const diary = await createPublicationFixture(db);
    await insertTurnTranscript(db, diary, 1, "diary", "A private answer shown to viewers.");
    await insertPublication(db, diary, 1, {
      version: 1,
      kind: "transcript_entry",
      turnId: diary.turnId,
      transcriptOrdinal: 1,
    });
    expect((await readDueGamePublicationSuffix(db, diary.gameId, {
      now: new Date(NOW),
    }))[0]?.payload).toMatchObject({
      type: "message",
      entry: {
        scope: "diary",
        text: "A private answer shown to viewers.",
      },
    });

    for (const scope of ["huddle", "thinking"] as const) {
      const fixture = await createPublicationFixture(db);
      await insertTurnTranscript(db, fixture, 1, scope, `${scope} stays private`);
      await insertPublication(db, fixture, 1, {
        version: 1,
        kind: "transcript_entry",
        turnId: fixture.turnId,
        transcriptOrdinal: 1,
      });
      await expect(readDueGamePublicationSuffix(db, fixture.gameId, {
        now: new Date(NOW),
      })).rejects.toBeInstanceOf(GamePublicationIntegrityError);
    }
  });

  test("committed huddle speech retains thinking during reconnect delivery", async () => {
    const fixture = await createPublicationFixture(db);
    await insertTurnTranscript(db, fixture, 1, "huddle", "Let's compare our options.");
    await db.update(schema.transcripts).set({
      thinking: "I want to test this commitment.",
      safeContext: { version: 1, sessionId: "private-session", sessionAudiencePlayerIds: ["player-a", "player-b"] },
    }).where(eq(schema.transcripts.gameId, fixture.gameId));
    await insertPublication(db, fixture, 1, {
      version: 1, kind: "transcript_entry", turnId: fixture.turnId, transcriptOrdinal: 1,
    });
    const publication = (await readDueGamePublicationSuffix(db, fixture.gameId, { now: new Date(NOW) }))[0];
    expect(publication?.payload).toMatchObject({ type: "message", entry: {
      scope: "huddle", text: "Let's compare our options.", thinking: "I want to test this commitment.",
    } });
    expect(JSON.stringify(publication?.payload)).not.toContain("private-session");
  });

  test("bounds reconnect catch-up instead of accumulating an unlimited publication history", async () => {
    const fixture = await createPublicationFixture(db);
    await insertViewerEvent(db, fixture, 1, "one");
    await insertViewerEvent(db, fixture, 2, "two");
    await expect(readDueGamePublicationSuffix(db, fixture.gameId, {
      now: new Date(NOW),
      maxTotal: 1,
    })).rejects.toThrow("exceeds the 1-frame catch-up limit");
  });

  test("delivers immediate, future-scheduled, and held-to-settled completion rows to two concurrent runtimes", async () => {
    const fixture = await createPublicationFixture(db);
    let clockMs = Date.parse(NOW);
    const now = () => new Date(clockMs);

    const releasedA: Array<{ seq: number; type: string }> = [];
    const releasedB: Array<{ seq: number; type: string }> = [];
    const runtimeA = await startDueGamePublicationRuntime(db, {
      broadcast(publication) {
        releasedA.push({ seq: publication.publicationSequence, type: publication.payload.type });
      },
      now,
      pollIntervalMs: 60_000,
    });
    const runtimeB = await startDueGamePublicationRuntime(db, {
      broadcast(publication) {
        releasedB.push({ seq: publication.publicationSequence, type: publication.payload.type });
      },
      now,
      pollIntervalMs: 60_000,
    });

    try {
      // 1. Immediate publication (available_at <= now)
      await insertViewerEvent(db, fixture, 1, "immediate", DUE);
      // 2. Future-scheduled publication (available_at > now)
      const futureAt = new Date(clockMs + 5_000).toISOString();
      await insertViewerEvent(db, fixture, 2, "paced", futureAt);
      // 3. Held terminal completion row (available_at IS NULL)
      await insertPublication(db, fixture, 3, {
        version: 1,
        kind: "completion",
        eventSequence: 2,
      }, null);

      expect(await runtimeA.flushDue()).toBe(1);
      expect(await runtimeB.flushDue()).toBe(1);
      expect(releasedA).toEqual([{ seq: 1, type: "player_eliminated" }]);
      expect(releasedB).toEqual([{ seq: 1, type: "player_eliminated" }]);

      // Still before futureAt -> neither runtime releases seq 2 or 3
      clockMs += 2_000;
      expect(await runtimeA.flushDue()).toBe(0);
      expect(await runtimeB.flushDue()).toBe(0);

      // Clock crosses futureAt -> both runtimes release seq 2
      clockMs += 4_000;
      expect(await runtimeA.flushDue()).toBe(1);
      expect(await runtimeB.flushDue()).toBe(1);
      expect(releasedA.map((r) => r.seq)).toEqual([1, 2]);
      expect(releasedB.map((r) => r.seq)).toEqual([1, 2]);

      // Completion settlement marks game completed and stamps available_at on held seq 3
      // (even slightly before current clockMs to test UPDATE-driven mutation_xid discovery)
      await db.update(schema.games)
        .set({ status: "completed" })
        .where(eq(schema.games.id, fixture.gameId));
      const settledAt = new Date(clockMs - 500).toISOString();
      await db.update(schema.gamePublications)
        .set({ availableAt: settledAt })
        .where(and(
          eq(schema.gamePublications.gameId, fixture.gameId),
          eq(schema.gamePublications.publicationSequence, 3),
        ));

      expect(await runtimeA.flushDue()).toBe(1);
      expect(await runtimeB.flushDue()).toBe(1);
      expect(releasedA).toEqual([
        { seq: 1, type: "player_eliminated" },
        { seq: 2, type: "player_eliminated" },
        { seq: 3, type: "game_over" },
      ]);
      expect(releasedB).toEqual(releasedA);

      // Subsequent idle tick releases nothing
      clockMs += 1_000;
      expect(await runtimeA.flushDue()).toBe(0);
      expect(await runtimeB.flushDue()).toBe(0);
    } finally {
      await runtimeA.stop();
      await runtimeB.stop();
    }
  });

  test("handles out-of-order MVCC commits without dropping an earlier uncommitted xid", async () => {
    const fixtureA = await createPublicationFixture(db);
    const fixtureB = await createPublicationFixture(db);
    await appendGameEvents(db, {
      gameId: fixtureA.gameId,
      ownerEpoch: fixtureA.ownerEpoch,
      events: [canonicalEliminationEvent(fixtureA.gameId, 1, "slow-tx")],
    });
    await appendGameEvents(db, {
      gameId: fixtureB.gameId,
      ownerEpoch: fixtureB.ownerEpoch,
      events: [canonicalEliminationEvent(fixtureB.gameId, 1, "fast-tx")],
    });

    const released: string[] = [];
    const runtime = await startDueGamePublicationRuntime(db, {
      broadcast(publication) {
        released.push(`${publication.gameId}:${publication.publicationSequence}`);
      },
      now: () => new Date(NOW),
      pollIntervalMs: 60_000,
    });

    let signalTx1Inserted!: () => void;
    const tx1Inserted = new Promise<void>((resolve) => {
      signalTx1Inserted = resolve;
    });
    let allowTx1Commit!: () => void;
    const tx1CanCommit = new Promise<void>((resolve) => {
      allowTx1Commit = resolve;
    });

    const tx1Promise = db.transaction(async (tx) => {
      await tx.insert(schema.gamePublications).values({
        gameId: fixtureA.gameId,
        publicationSequence: 1,
        turnId: fixtureA.turnId,
        turnSequence: 1,
        turnPublicationOrdinal: 1,
        kind: "canonical_event",
        payload: { version: 1, kind: "canonical_event", eventSequence: 1 },
        availableAt: DUE,
      });
      signalTx1Inserted();
      await tx1CanCommit;
    });

    try {
      // Wait until tx1 holds an active XID and has inserted its uncommitted row
      await tx1Inserted;

      // Commit tx2 with a higher XID while tx1 is still open
      await insertPublication(db, fixtureB, 1, {
        version: 1,
        kind: "canonical_event",
        eventSequence: 1,
      }, DUE);

      // Flush sees tx2, must NOT advance safeXmin past tx1's uncommitted XID
      expect(await runtime.flushDue()).toBe(1);
      expect(released).toEqual([`${fixtureB.gameId}:1`]);

      // Now commit tx1 and flush again -> must discover and release tx1's row
      allowTx1Commit();
      await tx1Promise;

      expect(await runtime.flushDue()).toBe(1);
      expect(released).toEqual([`${fixtureB.gameId}:1`, `${fixtureA.gameId}:1`]);
      expect(await runtime.flushDue()).toBe(0);
    } finally {
      allowTx1Commit();
      await tx1Promise.catch(() => {});
      await runtime.stop();
    }
  });

  test("idle flushDue over seeded historical games avoids sequential scans and historical index walks", async () => {
    const historicalGameCount = 20;
    const rowsPerGame = 25;
    let sampleGameId = "";

    // Seed genuinely historical mutation_xid values (< any active cluster transaction)
    // so concurrent test shards holding open XIDs on the same PostgreSQL cluster cannot
    // pin pg_snapshot_xmin() before these historical rows and make them look brand-new.
    await db.execute(sql`ALTER TABLE game_publications DISABLE TRIGGER game_publications_stamp_mutation_xid_trg`);
    try {
      for (let g = 0; g < historicalGameCount; g += 1) {
        const fixture = await createPublicationFixture(db);
        await db.update(schema.games)
          .set({ status: "completed" })
          .where(eq(schema.games.id, fixture.gameId));
        if (g === 0) sampleGameId = fixture.gameId;
        const baseMs = Date.parse("2026-08-01T00:00:00.000Z") + g * 60_000;
        const historicalXid = String(10 + g);
        await db.insert(schema.gamePublications).values(
          Array.from({ length: rowsPerGame }, (_, index) => ({
            gameId: fixture.gameId,
            publicationSequence: index + 1,
            turnId: fixture.turnId,
            turnSequence: 1,
            turnPublicationOrdinal: index + 1,
            kind: "canonical_event" as const,
            payload: {
              version: 1 as const,
              kind: "canonical_event" as const,
              eventSequence: index + 1,
            },
            availableAt: new Date(baseMs + index * 100).toISOString(),
            mutationXid: historicalXid,
          })),
        );
      }
    } finally {
      await db.execute(sql`ALTER TABLE game_publications ENABLE TRIGGER game_publications_stamp_mutation_xid_trg`);
    }

    await db.execute(sql`ANALYZE game_publications`);

    // 1. Verify readDueGamePublications seeks via (game_id, publication_sequence, available_at)
    //    and does not scan historical entries prior to afterPublicationSequence.
    const explainRows = await db.execute<{ "QUERY PLAN": Array<{ Plan: Record<string, unknown> }> }>(sql`
      EXPLAIN (ANALYZE, FORMAT JSON)
      SELECT *
      FROM game_publications
      WHERE game_id = ${sampleGameId}
        AND publication_sequence > ${rowsPerGame}
        AND available_at IS NOT NULL
        AND available_at <= ${NOW}
      ORDER BY publication_sequence ASC
      LIMIT 200
    `);
    const planText = JSON.stringify(explainRows[0]?.["QUERY PLAN"] ?? []);
    expect(planText).not.toContain("Seq Scan");
    expect(planText).toMatch(/game_publications_(available_idx|game_sequence_unique)/);
    const indexDef = await db.execute<{ indexdef: string }>(sql`
      SELECT indexdef
      FROM pg_indexes
      WHERE schemaname = 'public'
        AND tablename = 'game_publications'
        AND indexname = 'game_publications_available_idx'
    `);
    expect(indexDef[0]?.indexdef).toContain("(game_id, publication_sequence, available_at)");
    const rootPlan = explainRows[0]?.["QUERY PLAN"]?.[0]?.Plan as { "Actual Rows"?: number } | undefined;
    expect(rootPlan?.["Actual Rows"]).toBe(0);

    // 2. Verify idle flushDue() inside a transaction reads 0 sequential tuples and 0 heap tuples
    //    from game_publications even as wall-clock advances past 500 historical rows.
    await db.transaction(async (tx) => {
      let clockMs = Date.parse(NOW);
      const txDb = tx as unknown as DrizzleDB;
      const runtime = await startDueGamePublicationRuntime(txDb, {
        broadcast() {
          throw new Error("Historical rows must not be re-broadcast");
        },
        now: () => new Date(clockMs),
        pollIntervalMs: 60_000,
      });

      const readStats = async () => {
        const rows = await tx.execute<{
          seq_scan: string;
          seq_tup_read: string;
          idx_tup_fetch: string;
        }>(sql`
          SELECT
            seq_scan::text AS seq_scan,
            seq_tup_read::text AS seq_tup_read,
            idx_tup_fetch::text AS idx_tup_fetch
          FROM pg_stat_xact_user_tables
          WHERE relname = 'game_publications'
        `);
        return {
          seqScan: Number(rows[0]?.seq_scan ?? 0),
          seqTupRead: Number(rows[0]?.seq_tup_read ?? 0),
          idxTupFetch: Number(rows[0]?.idx_tup_fetch ?? 0),
        };
      };

      try {
        const before = await readStats();
        // Run 8 idle ticks (crossing PostgreSQL's 5-execution generic-plan threshold)
        // to prove steady-state 10 Hz polling never falls back to a sequential scan.
        for (let tick = 0; tick < 8; tick += 1) {
          clockMs += 100;
          expect(await runtime.flushDue()).toBe(0);
        }
        const after = await readStats();

        expect(after.seqScan - before.seqScan).toBe(0);
        expect(after.seqTupRead - before.seqTupRead).toBe(0);
        // Any tiny idx_tup_fetch count (<= 3 per tick) is solely PostgreSQL's planner
        // B-tree endpoint probe (get_actual_variable_range), never walking the 500 historical rows.
        expect(after.idxTupFetch - before.idxTupFetch).toBeLessThan(32);
      } finally {
        await runtime.stop();
      }
    });
  });
});

async function createPublicationFixture(db: DrizzleDB): Promise<{
  gameId: string;
  ownerEpoch: string;
  turnId: string;
}> {
  const gameId = await insertGame(db, { status: "in_progress" });
  const ownerEpoch = await insertOwner(db, gameId);
  const turnId = randomUUID();
  await db.execute(sql`
    INSERT INTO game_turns (
      id, game_id, turn_sequence, status, planned_owner_epoch,
      committed_owner_epoch, base_event_sequence, base_dialogue_sequence,
      base_publication_sequence, intent_object, intent_hash, effect_hash,
      commit_result_object, committed_at
    ) VALUES (
      ${turnId}, ${gameId}, 1, 'committed', ${ownerEpoch},
      ${ownerEpoch}, 0, 0, 0, ${JSON.stringify(await storeJson({}))}::jsonb, ${SHA}, ${SHA},
      ${JSON.stringify(await storeJson({}))}::jsonb, ${NOW}
    )
  `);
  return { gameId, ownerEpoch, turnId };
}

async function insertPublication(
  db: DrizzleDB,
  fixture: { gameId: string; turnId: string },
  sequence: number,
  payload: GamePublicationPayloadV1,
  availableAt: string | null = DUE,
): Promise<void> {
  await db.insert(schema.gamePublications).values({
    gameId: fixture.gameId,
    publicationSequence: sequence,
    turnId: fixture.turnId,
    turnSequence: 1,
    turnPublicationOrdinal: sequence,
    kind: payload.kind,
    payload,
    availableAt,
  });
}

async function insertViewerEvent(
  db: DrizzleDB,
  fixture: { gameId: string; ownerEpoch: string; turnId: string },
  publicationSequence: number,
  label: string,
  availableAt: string | null = DUE,
): Promise<void> {
  const eventSequence = publicationSequence;
  await appendGameEvents(db, {
    gameId: fixture.gameId,
    ownerEpoch: fixture.ownerEpoch,
    events: [canonicalEliminationEvent(fixture.gameId, eventSequence, label)],
  });
  await insertPublication(db, fixture, publicationSequence, {
    version: 1,
    kind: "canonical_event",
    eventSequence,
  }, availableAt);
}

async function insertTranscript(
  db: DrizzleDB,
  gameId: string,
  turnId: string,
  entrySequence: number,
  text: string,
): Promise<void> {
  await db.insert(schema.transcripts).values({
    gameId,
    round: 1,
    phase: "LOBBY",
    fromPlayerId: "Atlas",
    scope: "public",
    text,
    timestamp: Date.parse(NOW),
    entrySequence,
    speakerPlayerId: "player-a",
    audiencePlayerIds: [],
    captureVersion: 1,
    dialogueKind: "public_speech",
    safeContext: { version: 1 },
    gameTurnId: turnId,
    gameTurnTranscriptOrdinal: 1,
  });
}

async function insertTurnTranscript(
  db: DrizzleDB,
  fixture: { gameId: string; turnId: string },
  ordinal: number,
  scope: "diary" | "huddle" | "thinking",
  text: string,
): Promise<void> {
  await db.insert(schema.transcripts).values({
    gameId: fixture.gameId,
    round: 1,
    phase: Phase.LOBBY,
    fromPlayerId: scope === "diary" ? "House" : "Atlas",
    scope,
    ...(scope === "diary" && { toPlayerIds: JSON.stringify(["player-a"]) }),
    text,
    timestamp: Date.parse(NOW) + ordinal,
    captureVersion: 1,
    gameTurnId: fixture.turnId,
    gameTurnTranscriptOrdinal: ordinal,
    ...(scope === "huddle" && {
      entrySequence: ordinal,
      speakerPlayerId: "player-a",
      audiencePlayerIds: ["player-a", "player-b"],
      dialogueKind: "huddle_speech" as const,
      safeContext: { version: 1 as const },
    }),
  });
}

function canonicalPhaseEvent(gameId: string, sequence: number): CanonicalGameEvent {
  return {
    sequence,
    gameId,
    round: 1,
    phase: Phase.LOBBY,
    type: "game.phase_entered",
    timestamp: NOW,
    source: "engine",
    visibility: "public",
    payloadVersion: 1,
    sourcePointers: [],
    payload: {
      phase: Phase.LOBBY,
      remainingPlayers: [
        { id: "player-a", name: "Atlas" },
        { id: "player-b", name: "Mira" },
      ],
    },
  };
}

function canonicalEliminationEvent(
  gameId: string,
  sequence: number,
  label: string,
): CanonicalGameEvent {
  return {
    sequence,
    gameId,
    round: 1,
    phase: Phase.END,
    type: "player.eliminated",
    timestamp: NOW,
    source: "engine",
    visibility: "public",
    payloadVersion: 1,
    sourcePointers: [],
    payload: {
      playerId: `player-${label}`,
      playerName: label,
      eliminatedRound: 1,
      juryMember: {
        playerId: `player-${label}`,
        playerName: label,
        eliminatedRound: 1,
      },
    },
  };
}

function canonicalVoteEvent(gameId: string, sequence: number): CanonicalGameEvent {
  return {
    sequence,
    gameId,
    round: 1,
    phase: Phase.VOTE,
    type: "vote.cast",
    timestamp: NOW,
    source: "engine",
    visibility: "producer",
    payloadVersion: 1,
    sourcePointers: [],
    payload: {
      voterId: "player-a",
      empowerTarget: "player-b",
      exposeTarget: "player-c",
    },
  };
}
