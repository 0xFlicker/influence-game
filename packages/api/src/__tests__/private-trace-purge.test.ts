import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  DeleteObjectCommand,
  ListObjectVersionsCommand,
  type S3Client,
} from "@aws-sdk/client-s3";
import { eq } from "drizzle-orm";
import { Phase, type PrivateDecisionTrace } from "@influence/engine";
import type { DrizzleDB } from "../db/index.js";
import { schema } from "../db/index.js";
import { readEvidenceManifest } from "../services/evidence-access.js";
import { createEvidenceManifest } from "../services/game-evidence.js";
import {
  purgeEligiblePrivateTraces,
  redactPrivateTraceManifest,
} from "../services/private-trace-purge.js";
import { PrivateTraceReadModel } from "../services/private-trace-read-model.js";
import {
  PRIVATE_TRACE_CONTENT_TYPE,
  S3PrivateTraceStorageAdapter,
  type PrivateTraceDeleteStorageAdapter,
  type PrivateTracePutObjectInput,
  type PrivateTraceStorageAdapter,
} from "../services/private-trace-storage.js";
import {
  DEFAULT_PRIVATE_TRACE_RETENTION_DAYS,
  PRIVATE_TRACE_EVIDENCE_TYPE,
  writePrivateDecisionTrace,
} from "../services/private-trace-writer.js";
import { insertGame, insertOwner } from "./durable-run-test-utils.js";
import { setupTestDB } from "./test-utils.js";

const ENV_KEYS = [
  "LINODE_OBJ_BUCKET",
  "LINODE_PRIVATE_CONTENT_BUCKET",
  "PRIVATE_TRACE_RETENTION_DAYS",
] as const;

class DisposableTraceStorage implements PrivateTraceStorageAdapter, PrivateTraceDeleteStorageAdapter {
  readonly objects = new Map<string, { body: string; contentType: string }>();
  readonly deletedKeys: string[] = [];
  failDeleteKeys = new Set<string>();

  private objectKey(bucket: string, key: string): string {
    return `${bucket}::${key}`;
  }

  async putObject(input: PrivateTracePutObjectInput): Promise<{ etag?: string }> {
    this.objects.set(this.objectKey(input.bucket, input.key), {
      body: input.body,
      contentType: input.contentType,
    });
    return { etag: "disposable-etag" };
  }

  async getObject(input: {
    bucket: string;
    key: string;
    offsetBytes?: number;
    maxBytes?: number;
  }): Promise<{ bodyBytes: Uint8Array; contentLength?: number; contentType?: string }> {
    const found = this.objects.get(this.objectKey(input.bucket, input.key));
    if (!found) throw new Error("NoSuchKey");
    const bytes = Buffer.from(found.body, "utf8");
    const offsetBytes = Math.max(0, Math.floor(input.offsetBytes ?? 0));
    const bodyBytes = bytes.subarray(
      offsetBytes,
      input.maxBytes === undefined ? undefined : offsetBytes + Math.max(1, Math.floor(input.maxBytes)),
    );
    return {
      bodyBytes,
      contentLength: bodyBytes.byteLength,
      contentType: found.contentType,
    };
  }

  async headObject(input: { bucket: string; key: string }): Promise<{ contentLength?: number; contentType?: string }> {
    const found = this.objects.get(this.objectKey(input.bucket, input.key));
    if (!found) throw new Error("NotFound");
    return {
      contentLength: Buffer.byteLength(found.body, "utf8"),
      contentType: found.contentType,
    };
  }

  async deleteObject(input: { bucket: string; key: string }): Promise<void> {
    if (this.failDeleteKeys.has(input.key)) {
      throw new Error("transient storage delete failure");
    }
    this.deletedKeys.push(input.key);
    this.objects.delete(this.objectKey(input.bucket, input.key));
  }
}

function makeTrace(gameId: string, ownerEpoch: string, decisionId: string, createdAt: string): PrivateDecisionTrace {
  return {
    version: 2,
    gameId,
    ownerEpoch,
    decisionId,
    action: "vote",
    actor: { id: "atlas", name: "Atlas", role: "player" },
    phase: Phase.VOTE,
    round: 1,
    createdAt,
    model: {
      provider: "katana",
      providerProfileId: "katana",
      catalogId: "katana:grok-4-3",
      name: "grok-4-3",
    },
    requestedReasoningEffort: "high",
    reasoningPolicy: "high",
    prompt: { messages: [{ role: "user", content: "secret prompt payload" }] },
    request: {
      providerProfileId: "katana",
      catalogId: "katana:grok-4-3",
      model: "grok-4-3",
      messages: [{ role: "user", content: "secret prompt payload" }],
      reasoning_effort: "high",
    },
    response: {
      raw: { choices: [] },
      finishReason: "stop",
      content: "secret response payload",
      toolCalls: [],
    },
  };
}

describe("private trace retention and audited purge execution (R4)", () => {
  let db: DrizzleDB;
  let storage: DisposableTraceStorage;
  let gameId: string;
  let ownerEpoch: string;
  const savedEnv = new Map<string, string | undefined>();

  beforeEach(async () => {
    db = await setupTestDB();
    storage = new DisposableTraceStorage();
    for (const key of ENV_KEYS) {
      savedEnv.set(key, process.env[key]);
    }
    process.env.LINODE_OBJ_BUCKET = "public-pfp-bucket";
    process.env.LINODE_PRIVATE_CONTENT_BUCKET = "private-evidence-bucket";
    delete process.env.PRIVATE_TRACE_RETENTION_DAYS;

    gameId = await insertGame(db);
    ownerEpoch = await insertOwner(db, gameId);
  });

  afterEach(() => {
    for (const key of ENV_KEYS) {
      const prev = savedEnv.get(key);
      if (prev === undefined) delete process.env[key];
      else process.env[key] = prev;
    }
  });

  test("defaults newly written debug traces to 30-day expiry", async () => {
    const beforeMs = Date.now();
    const written = await writePrivateDecisionTrace(
      db,
      {
        gameId,
        ownerEpoch,
        trace: makeTrace(gameId, ownerEpoch, "dec-default-ttl", new Date(beforeMs).toISOString()),
      },
      { storage },
    );
    const afterMs = Date.now();
    expect(written.ok).toBe(true);
    if (!written.ok) return;

    const [row] = await db
      .select()
      .from(schema.gameEvidenceManifests)
      .where(eq(schema.gameEvidenceManifests.id, written.manifestId));
    expect(row?.retentionClass).toBe("debug");
    expect(row?.expiresAt).toBeTruthy();
    const expiresMs = Date.parse(row!.expiresAt!);
    const expectedWindowMs = DEFAULT_PRIVATE_TRACE_RETENTION_DAYS * 86_400_000;
    expect(expiresMs).toBeGreaterThanOrEqual(beforeMs + expectedWindowMs - 1000);
    expect(expiresMs).toBeLessThanOrEqual(afterMs + expectedWindowMs + 1000);
  });

  test("denies unauthorized callers without mutating manifests or deleting objects", async () => {
    const written = await writePrivateDecisionTrace(
      db,
      {
        gameId,
        ownerEpoch,
        trace: makeTrace(gameId, ownerEpoch, "dec-unauth", "2026-10-01T00:00:00.000Z"),
        expiresAt: "2026-10-31T00:00:00.000Z",
      },
      { storage, now: () => new Date("2026-10-01T00:00:00.000Z") },
    );
    expect(written.ok).toBe(true);
    if (!written.ok) return;

    const deniedPurge = await purgeEligiblePrivateTraces(db, {
      accessor: { roles: ["gamer"] },
      now: new Date("2026-12-11T00:00:00.000Z"),
      storage,
    });
    expect(deniedPurge).toEqual({
      ok: false,
      status: "denied",
      error: "Insufficient evidence permissions for private trace purge",
    });

    const deniedRedact = await redactPrivateTraceManifest(db, {
      manifestId: written.manifestId,
      accessor: { roles: ["gamer"] },
      storage,
    });
    expect(deniedRedact.ok).toBe(false);
    expect(storage.deletedKeys).toHaveLength(0);
    expect(storage.objects.size).toBe(1);
  });

  test("purges expired and legacy >30d debug traces, preserves active/audit/legal_hold, audits, and blocks later reads", async () => {
    const oct1 = new Date("2026-10-01T00:00:00.000Z");
    const evalNow = new Date(Date.now() + 2 * 86_400_000); // 2 days from now (still well before active 30-day expiry)

    // 1. Explicitly expired debug trace
    const expiredWrite = await writePrivateDecisionTrace(
      db,
      {
        gameId,
        ownerEpoch,
        trace: makeTrace(gameId, ownerEpoch, "dec-expired", oct1.toISOString()),
        expiresAt: "2026-10-31T00:00:00.000Z",
      },
      { storage, now: () => oct1 },
    );
    expect(expiredWrite.ok).toBe(true);
    if (!expiredWrite.ok) return;

    // 2. Active non-expired debug trace (default 30-day expiry from now)
    const activeWrite = await writePrivateDecisionTrace(
      db,
      {
        gameId,
        ownerEpoch,
        trace: makeTrace(gameId, ownerEpoch, "dec-active", new Date().toISOString()),
      },
      { storage },
    );
    expect(activeWrite.ok).toBe(true);
    if (!activeWrite.ok) return;

    // 3. Legacy debug manifest without expiresAt older than 30 days
    const legacyKey = `content/${gameId}/traces/legacy-old.json`;
    await storage.putObject({
      bucket: "private-evidence-bucket",
      key: legacyKey,
      body: JSON.stringify({ secret: "legacy old trace" }),
      contentType: PRIVATE_TRACE_CONTENT_TYPE,
    });
    const legacyManifest = await createEvidenceManifest(db, {
      gameId,
      ownerEpoch,
      decisionId: "dec-legacy-old",
      evidenceType: PRIVATE_TRACE_EVIDENCE_TYPE,
      retentionClass: "debug",
      accessScope: "producer_admin",
      storage: { provider: "linode_object_storage", bucket: "private-evidence-bucket", key: legacyKey },
      metadata: { byteLength: 29 },
    });
    expect(legacyManifest.ok).toBe(true);
    if (!legacyManifest.ok) return;
    await db
      .update(schema.gameEvidenceManifests)
      .set({ createdAt: oct1.toISOString() })
      .where(eq(schema.gameEvidenceManifests.id, legacyManifest.manifestId));

    // 4. legal_hold manifest past expiresAt — must NOT be purged
    const legalHoldKey = `content/${gameId}/traces/legal-hold.json`;
    await storage.putObject({
      bucket: "private-evidence-bucket",
      key: legalHoldKey,
      body: JSON.stringify({ secret: "protected" }),
      contentType: PRIVATE_TRACE_CONTENT_TYPE,
    });
    const legalHoldManifest = await createEvidenceManifest(db, {
      gameId,
      ownerEpoch,
      decisionId: "dec-legal-hold",
      evidenceType: PRIVATE_TRACE_EVIDENCE_TYPE,
      retentionClass: "legal_hold",
      accessScope: "producer_admin",
      expiresAt: "2026-10-15T00:00:00.000Z",
      storage: { provider: "linode_object_storage", bucket: "private-evidence-bucket", key: legalHoldKey },
      metadata: { byteLength: 22 },
    });
    expect(legalHoldManifest.ok).toBe(true);
    if (!legalHoldManifest.ok) return;

    // 5. audit manifest without expiresAt older than 30 days — must NOT be swept by debug default
    const auditKey = `content/${gameId}/traces/audit-keep.json`;
    await storage.putObject({
      bucket: "private-evidence-bucket",
      key: auditKey,
      body: JSON.stringify({ secret: "audit" }),
      contentType: PRIVATE_TRACE_CONTENT_TYPE,
    });
    const auditManifest = await createEvidenceManifest(db, {
      gameId,
      ownerEpoch,
      decisionId: "dec-audit-keep",
      evidenceType: PRIVATE_TRACE_EVIDENCE_TYPE,
      retentionClass: "audit",
      accessScope: "producer_admin",
      storage: { provider: "linode_object_storage", bucket: "private-evidence-bucket", key: auditKey },
      metadata: { byteLength: 18 },
    });
    expect(auditManifest.ok).toBe(true);
    if (!auditManifest.ok) return;
    await db
      .update(schema.gameEvidenceManifests)
      .set({ createdAt: oct1.toISOString() })
      .where(eq(schema.gameEvidenceManifests.id, auditManifest.manifestId));

    // Dry run identifies exact 2 eligible manifests without mutating storage or DB
    const dryRun = await purgeEligiblePrivateTraces(db, {
      accessor: { roles: ["producer"] },
      dryRun: true,
      now: evalNow,
      storage,
    });
    expect(dryRun.ok).toBe(true);
    if (!dryRun.ok) return;
    expect(dryRun.eligibleCount).toBe(2);
    expect(dryRun.purgedCount).toBe(0);
    expect(new Set(dryRun.eligibleManifestIds)).toEqual(
      new Set([expiredWrite.manifestId, legacyManifest.manifestId]),
    );
    expect(storage.deletedKeys).toHaveLength(0);

    // Execute purge
    const result = await purgeEligiblePrivateTraces(db, {
      accessor: { roles: ["producer"] },
      now: evalNow,
      storage,
      purpose: "test_retention_sweep",
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.purgedCount).toBe(2);
    expect(result.failedCount).toBe(0);
    expect(new Set(storage.deletedKeys)).toEqual(
      new Set([expiredWrite.storage.key, legacyKey]),
    );

    // Storage objects deleted and DB pointers cleared on purged manifests
    expect(storage.objects.has(`private-evidence-bucket::${expiredWrite.storage.key}`)).toBe(false);
    expect(storage.objects.has(`private-evidence-bucket::${legacyKey}`)).toBe(false);
    expect(storage.objects.has(`private-evidence-bucket::${activeWrite.storage.key}`)).toBe(true);
    expect(storage.objects.has(`private-evidence-bucket::${legalHoldKey}`)).toBe(true);
    expect(storage.objects.has(`private-evidence-bucket::${auditKey}`)).toBe(true);

    const [purgedRow] = await db
      .select()
      .from(schema.gameEvidenceManifests)
      .where(eq(schema.gameEvidenceManifests.id, expiredWrite.manifestId));
    expect(purgedRow?.redactionStatus).toBe("expired");
    expect(purgedRow?.redactedAt).toBe(evalNow.toISOString());
    expect(purgedRow?.storageProvider).toBeNull();
    expect(purgedRow?.storageBucket).toBeNull();
    expect(purgedRow?.storageKey).toBeNull();
    expect(purgedRow?.metadata.purge).toMatchObject({
      purgedAt: evalNow.toISOString(),
      status: "expired",
      purpose: "test_retention_sweep",
      storageDeleted: true,
    });

    // Audit rows recorded for the purge
    const audits = await db
      .select()
      .from(schema.gameEvidenceManifestReads)
      .where(eq(schema.gameEvidenceManifestReads.manifestId, expiredWrite.manifestId));
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({
      purpose: "test_retention_sweep",
      outcome: "expired",
      accessorRole: "producer",
    });

    // Bounded reads after purge fail closed as expired (not storage_error/allowed)
    const readModel = new PrivateTraceReadModel(db, () => storage);
    const contentRead = await readModel.readContent(expiredWrite.manifestId, {
      gameId,
    });
    expect(contentRead).toEqual({
      ok: false,
      status: "expired",
      error: "Evidence manifest is expired",
    });

    const manifestRead = await readEvidenceManifest(db, {
      manifestId: legacyManifest.manifestId,
      gameId,
      accessor: { roles: ["producer"] },
      purpose: "post_purge_check",
    });
    expect(manifestRead.ok).toBe(false);
    if (!manifestRead.ok) {
      expect(manifestRead.status).toBe("expired");
    }

    // Active manifest remains readable
    const activeRead = await readModel.readContent(activeWrite.manifestId, {
      gameId,
    });
    expect(activeRead.ok).toBe(true);

    // Repeat purge attempt is idempotent and does not re-delete storage
    const deletedBeforeRepeat = storage.deletedKeys.length;
    const repeatBatch = await purgeEligiblePrivateTraces(db, {
      accessor: { roles: ["producer"] },
      now: evalNow,
      storage,
    });
    expect(repeatBatch.ok).toBe(true);
    if (!repeatBatch.ok) return;
    expect(repeatBatch.eligibleCount).toBe(0);
    expect(repeatBatch.purgedCount).toBe(0);
    expect(storage.deletedKeys.length).toBe(deletedBeforeRepeat);

    // Repeat targeting explicit IDs reports alreadyPurgedCount cleanly
    const repeatById = await purgeEligiblePrivateTraces(db, {
      accessor: { roles: ["producer"] },
      manifestIds: [expiredWrite.manifestId, activeWrite.manifestId, legalHoldManifest.manifestId],
      now: evalNow,
      storage,
    });
    expect(repeatById.ok).toBe(true);
    if (!repeatById.ok) return;
    expect(repeatById.alreadyPurgedCount).toBe(1);
    expect(repeatById.skippedCount).toBe(2);
    expect(repeatById.purgedCount).toBe(0);
  });

  test("explicit redaction purges an active trace immediately and retries recover from transient delete errors", async () => {
    const evalNow = new Date();

    const activeWrite = await writePrivateDecisionTrace(
      db,
      {
        gameId,
        ownerEpoch,
        trace: makeTrace(gameId, ownerEpoch, "dec-redact-retry", evalNow.toISOString()),
      },
      { storage },
    );
    expect(activeWrite.ok).toBe(true);
    if (!activeWrite.ok) return;

    // Simulate transient storage deletion failure on first redaction attempt
    storage.failDeleteKeys.add(activeWrite.storage.key);
    const failedRedact = await redactPrivateTraceManifest(db, {
      manifestId: activeWrite.manifestId,
      accessor: { roles: ["producer"] },
      now: evalNow,
      storage,
    });
    expect(failedRedact).toEqual({
      ok: false,
      status: "storage_error",
      error: "transient storage delete failure",
    });

    // Manifest is ALREADY fail-closed for reads even while storage pointer is retained for retry
    const readModel = new PrivateTraceReadModel(db, () => storage);
    expect(await readModel.readContent(activeWrite.manifestId, { gameId })).toEqual({
      ok: false,
      status: "redacted",
      error: "Evidence manifest is redacted",
    });
    const [midRow] = await db
      .select()
      .from(schema.gameEvidenceManifests)
      .where(eq(schema.gameEvidenceManifests.id, activeWrite.manifestId));
    expect(midRow?.redactionStatus).toBe("redacted");
    expect(midRow?.storageKey).toBe(activeWrite.storage.key);

    // Clear transient fault: batch purge or redaction retry completes object deletion and nulls pointer
    storage.failDeleteKeys.delete(activeWrite.storage.key);
    const recovered = await purgeEligiblePrivateTraces(db, {
      accessor: { roles: ["producer"] },
      now: evalNow,
      storage,
    });
    expect(recovered.ok).toBe(true);
    if (!recovered.ok) return;
    expect(recovered.purgedCount).toBe(1);
    expect(recovered.purged[0]).toMatchObject({
      manifestId: activeWrite.manifestId,
      targetStatus: "redacted",
      storageDeleted: true,
    });

    const [finalRow] = await db
      .select()
      .from(schema.gameEvidenceManifests)
      .where(eq(schema.gameEvidenceManifests.id, activeWrite.manifestId));
    expect(finalRow?.redactionStatus).toBe("redacted");
    expect(finalRow?.storageKey).toBeNull();
    expect(storage.objects.has(`private-evidence-bucket::${activeWrite.storage.key}`)).toBe(false);

    // Repeating explicit redaction is an idempotent no-op
    const repeatRedact = await redactPrivateTraceManifest(db, {
      manifestId: activeWrite.manifestId,
      accessor: { roles: ["producer"] },
      now: evalNow,
      storage,
    });
    expect(repeatRedact).toEqual({
      ok: true,
      manifestId: activeWrite.manifestId,
      gameId,
      status: "redacted",
      alreadyPurged: true,
      storageDeleted: false,
    });
  });

  test("S3PrivateTraceStorageAdapter deletes every retained version and delete marker for the exact key and fails closed on permission errors", async () => {
    const targetKey = "content/game-1/private-traces/round-1/trace.json";
    const siblingKey = `${targetKey}.extra`;
    const listCalls: Array<{ Bucket?: string; Prefix?: string; KeyMarker?: string; VersionIdMarker?: string }> = [];
    const deleteCalls: Array<{ Bucket?: string; Key?: string; VersionId?: string }> = [];

    const versionedClient = {
      send: async (command: unknown) => {
        if (command instanceof ListObjectVersionsCommand) {
          listCalls.push({
            Bucket: command.input.Bucket,
            Prefix: command.input.Prefix,
            KeyMarker: command.input.KeyMarker,
            VersionIdMarker: command.input.VersionIdMarker,
          });
          if (!command.input.VersionIdMarker) {
            return {
              Versions: [
                { Key: targetKey, VersionId: "v1" },
                { Key: siblingKey, VersionId: "sibling-v1" },
              ],
              DeleteMarkers: [
                { Key: targetKey, VersionId: "dm1" },
              ],
              IsTruncated: true,
              NextKeyMarker: targetKey,
              NextVersionIdMarker: "v1",
            };
          }
          return {
            Versions: [
              { Key: targetKey, VersionId: "v2" },
            ],
            DeleteMarkers: [
              { Key: siblingKey, VersionId: "sibling-dm1" },
            ],
            IsTruncated: false,
          };
        }
        if (command instanceof DeleteObjectCommand) {
          deleteCalls.push({
            Bucket: command.input.Bucket,
            Key: command.input.Key,
            VersionId: command.input.VersionId,
          });
          return {};
        }
        throw new Error(`Unexpected command: ${String(command)}`);
      },
    } as unknown as S3Client;

    const adapter = new S3PrivateTraceStorageAdapter(versionedClient);
    await adapter.deleteObject({ bucket: "private-evidence-bucket", key: targetKey });

    expect(listCalls).toHaveLength(2);
    expect(deleteCalls).toEqual([
      { Bucket: "private-evidence-bucket", Key: targetKey, VersionId: "v1" },
      { Bucket: "private-evidence-bucket", Key: targetKey, VersionId: "v2" },
      { Bucket: "private-evidence-bucket", Key: targetKey, VersionId: "dm1" },
    ]);

    // Already-absent key sends zero DeleteObject calls (no stray delete marker)
    const emptyDeleteCalls: unknown[] = [];
    const absentClient = {
      send: async (command: unknown) => {
        if (command instanceof ListObjectVersionsCommand) {
          return { Versions: [], DeleteMarkers: [], IsTruncated: false };
        }
        emptyDeleteCalls.push(command);
        return {};
      },
    } as unknown as S3Client;
    await new S3PrivateTraceStorageAdapter(absentClient).deleteObject({
      bucket: "private-evidence-bucket",
      key: targetKey,
    });
    expect(emptyDeleteCalls).toHaveLength(0);

    // Missing ListBucketVersions / DeleteObjectVersion permissions fail closed so pointers stay retryable
    const deniedClient = {
      send: async () => {
        const err = new Error("Access Denied") as Error & { name: string; $metadata: { httpStatusCode: number } };
        err.name = "AccessDenied";
        err.$metadata = { httpStatusCode: 403 };
        throw err;
      },
    } as unknown as S3Client;
    const deniedAdapter = new S3PrivateTraceStorageAdapter(deniedClient);
    const evalNow = new Date();
    const activeWrite = await writePrivateDecisionTrace(
      db,
      {
        gameId,
        ownerEpoch,
        trace: makeTrace(gameId, ownerEpoch, "dec-version-denied", evalNow.toISOString()),
      },
      { storage },
    );
    expect(activeWrite.ok).toBe(true);
    if (!activeWrite.ok) return;

    const deniedRedact = await redactPrivateTraceManifest(db, {
      manifestId: activeWrite.manifestId,
      accessor: { roles: ["producer"] },
      now: evalNow,
      storage: deniedAdapter,
    });
    expect(deniedRedact).toEqual({
      ok: false,
      status: "storage_error",
      error: "Access Denied",
    });

    const [stillRetryable] = await db
      .select()
      .from(schema.gameEvidenceManifests)
      .where(eq(schema.gameEvidenceManifests.id, activeWrite.manifestId));
    expect(stillRetryable?.redactionStatus).toBe("redacted");
    expect(stillRetryable?.storageKey).toBe(activeWrite.storage.key);
  });
});
