import { createHash } from "crypto";
import { and, asc, eq, inArray, isNotNull, isNull, notInArray, or, sql, type SQL } from "drizzle-orm";
import type { DrizzleDB } from "../db/index.js";
import { schema } from "../db/index.js";
import {
  hasPrivateEvidenceAccess,
  recordEvidenceManifestAudit,
  type EvidenceAccessor,
} from "./evidence-access.js";
import {
  createPrivateTraceStorageAdapter,
  type PrivateTraceDeleteStorageAdapter,
} from "./private-trace-storage.js";
import {
  PRIVATE_TRACE_EVIDENCE_TYPE,
  PROVIDER_ATTEMPT_EVIDENCE_TYPE,
  resolvePrivateTraceRetentionDays,
} from "./private-trace-writer.js";

export const PURGEABLE_PRIVATE_TRACE_EVIDENCE_TYPES = [
  PRIVATE_TRACE_EVIDENCE_TYPE,
  PROVIDER_ATTEMPT_EVIDENCE_TYPE,
] as const;

export const DEFAULT_PURGE_BATCH_LIMIT = 100;
export const MAX_PURGE_BATCH_LIMIT = 500;
const MS_PER_DAY = 24 * 60 * 60 * 1000;

export interface PurgeEligiblePrivateTracesInput {
  accessor: EvidenceAccessor;
  purpose?: string;
  gameId?: string;
  manifestIds?: readonly string[];
  excludeManifestIds?: readonly string[];
  retentionDays?: number;
  limit?: number;
  dryRun?: boolean;
  now?: Date;
  storage?: PrivateTraceDeleteStorageAdapter;
  abortSignal?: AbortSignal;
}

export interface PurgedPrivateTraceItem {
  manifestId: string;
  gameId: string;
  evidenceType: string;
  targetStatus: "expired" | "redacted";
  storageDeleted: boolean;
  byteLength: number;
}

export interface PurgePrivateTraceFailure {
  manifestId: string;
  gameId: string;
  error: string;
}

export type PurgeEligiblePrivateTracesResult =
  | {
      ok: false;
      status: "denied";
      error: string;
    }
  | {
      ok: true;
      dryRun: boolean;
      retentionDays: number;
      evaluatedAt: string;
      eligibleCount: number;
      eligibleByteLength: number;
      totalEligibleCount?: number;
      totalEligibleByteLength?: number;
      purgedCount: number;
      purgedByteLength: number;
      alreadyPurgedCount: number;
      skippedCount: number;
      failedCount: number;
      eligibleManifestIds: string[];
      purged: PurgedPrivateTraceItem[];
      failed: PurgePrivateTraceFailure[];
    };

export interface RedactPrivateTraceManifestInput {
  manifestId: string;
  gameId?: string;
  accessor: EvidenceAccessor;
  purpose?: string;
  now?: Date;
  storage?: PrivateTraceDeleteStorageAdapter;
  abortSignal?: AbortSignal;
}

export type RedactPrivateTraceManifestResult =
  | {
      ok: true;
      manifestId: string;
      gameId: string;
      status: "redacted";
      alreadyPurged: boolean;
      storageDeleted: boolean;
    }
  | {
      ok: false;
      status: "denied" | "not_found" | "legal_hold" | "storage_error";
      error: string;
    };

function sha256Text(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function manifestByteLength(metadata: Record<string, unknown> | null | undefined): number {
  const raw = metadata?.byteLength;
  if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) {
    return Math.floor(raw);
  }
  return 0;
}

function normalizeLimit(limit: number | undefined): number {
  if (limit === undefined || !Number.isFinite(limit)) return DEFAULT_PURGE_BATCH_LIMIT;
  return Math.max(1, Math.min(MAX_PURGE_BATCH_LIMIT, Math.floor(limit)));
}

function normalizeRetentionDays(retentionDays: number | undefined): number {
  if (retentionDays === undefined || !Number.isFinite(retentionDays) || retentionDays < 1) {
    return resolvePrivateTraceRetentionDays();
  }
  return Math.floor(retentionDays);
}

function isMissingObjectError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const record = error as {
    name?: string;
    Code?: string;
    code?: string;
    message?: string;
    $metadata?: { httpStatusCode?: number };
  };
  if (record.$metadata?.httpStatusCode === 404) return true;
  const code = record.Code ?? record.code ?? record.name ?? "";
  if (code === "NoSuchKey" || code === "NotFound" || code === "404") return true;
  const message = typeof record.message === "string" ? record.message : "";
  return /\b(NoSuchKey|NotFound|not found)\b/i.test(message);
}

function isAlreadyPurged(row: {
  redactionStatus: string;
  storageProvider: string | null;
  storageBucket: string | null;
  storageKey: string | null;
}): boolean {
  return (
    row.redactionStatus !== "active" &&
    row.storageProvider === null &&
    row.storageBucket === null &&
    row.storageKey === null
  );
}

function parseTimestampMs(value: string | null | undefined): number | null {
  if (!value) return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function isEligibleForExpiryPurge(
  row: {
    retentionClass: string;
    redactionStatus: string;
    expiresAt: string | null;
    createdAt: string;
    storageProvider: string | null;
    storageBucket: string | null;
    storageKey: string | null;
  },
  nowMs: number,
  cutoffMs: number,
): boolean {
  if (isAlreadyPurged(row)) return false;
  if (row.redactionStatus === "redacted" || row.redactionStatus === "expired") {
    return row.storageProvider !== null || row.storageBucket !== null || row.storageKey !== null;
  }
  if (row.retentionClass === "legal_hold") return false;
  const expiresMs = parseTimestampMs(row.expiresAt);
  if (expiresMs !== null) {
    return expiresMs <= nowMs;
  }
  if (row.retentionClass === "debug") {
    const createdMs = parseTimestampMs(row.createdAt);
    return createdMs !== null && createdMs <= cutoffMs;
  }
  return false;
}

function isPurgeableEvidenceType(evidenceType: string): boolean {
  return (
    evidenceType === PRIVATE_TRACE_EVIDENCE_TYPE ||
    evidenceType === PROVIDER_ATTEMPT_EVIDENCE_TYPE
  );
}

async function executeSingleManifestPurge(
  db: DrizzleDB,
  row: typeof schema.gameEvidenceManifests.$inferSelect,
  params: {
    targetStatus: "expired" | "redacted";
    accessor: EvidenceAccessor;
    purpose: string;
    nowIso: string;
    storage: PrivateTraceDeleteStorageAdapter;
    abortSignal?: AbortSignal;
  },
): Promise<{ ok: true; storageDeleted: boolean } | { ok: false; error: string }> {
  // 1. Fail closed in Postgres first so concurrent readers cannot access the
  //    manifest while object deletion is in flight or if deletion fails.
  const redactedAt = row.redactedAt ?? params.nowIso;
  await db
    .update(schema.gameEvidenceManifests)
    .set({
      redactionStatus: params.targetStatus,
      redactedAt,
    })
    .where(eq(schema.gameEvidenceManifests.id, row.id));

  // 2. Delete the private object if a storage pointer is present. If deletion
  //    fails transiently, keep the storage pointer on the fail-closed row so a
  //    subsequent purge attempt can safely finish removing the object.
  let storageDeleted = false;
  const hadStoragePointer = Boolean(row.storageBucket && row.storageKey);
  if (row.storageBucket && row.storageKey) {
    try {
      await params.storage.deleteObject({
        bucket: row.storageBucket,
        key: row.storageKey,
        abortSignal: params.abortSignal,
      });
      storageDeleted = true;
    } catch (error) {
      if (isMissingObjectError(error)) {
        storageDeleted = true;
      } else {
        const message = error instanceof Error ? error.message : String(error);
        return { ok: false, error: message };
      }
    }
  }

  // 3. Clear storage pointers so the object is no longer dereferenceable from
  //    Postgres, record sanitized purge provenance, and write an audit row.
  const purgeMetadata = {
    purgedAt: params.nowIso,
    status: params.targetStatus,
    purpose: params.purpose,
    storageDeleted: hadStoragePointer && storageDeleted,
    ...(row.storageProvider ? { previousStorageProvider: row.storageProvider } : {}),
    ...(row.storageKey ? { previousStorageKeySha256: sha256Text(row.storageKey) } : {}),
  };

  await db.transaction(async (tx) => {
    const nextMetadata: Record<string, unknown> = {
      ...(row.metadata ?? {}),
      purge: purgeMetadata,
    };
    await tx
      .update(schema.gameEvidenceManifests)
      .set({
        redactionStatus: params.targetStatus,
        redactedAt,
        storageProvider: null,
        storageBucket: null,
        storageKey: null,
        metadata: nextMetadata,
      })
      .where(eq(schema.gameEvidenceManifests.id, row.id));

    await recordEvidenceManifestAudit(tx, {
      manifestId: row.id,
      gameId: row.gameId,
      accessor: params.accessor,
      purpose: params.purpose,
      outcome: params.targetStatus,
    });
  });

  return { ok: true, storageDeleted };
}

export async function purgeEligiblePrivateTraces(
  db: DrizzleDB,
  input: PurgeEligiblePrivateTracesInput,
): Promise<PurgeEligiblePrivateTracesResult> {
  if (!hasPrivateEvidenceAccess(input.accessor)) {
    return {
      ok: false,
      status: "denied",
      error: "Insufficient evidence permissions for private trace purge",
    };
  }

  const now = input.now ?? new Date();
  const nowMs = now.getTime();
  const nowIso = now.toISOString();
  const retentionDays = normalizeRetentionDays(input.retentionDays);
  const cutoffMs = nowMs - retentionDays * MS_PER_DAY;
  const cutoffIso = new Date(cutoffMs).toISOString();
  const limit = normalizeLimit(input.limit);
  const dryRun = input.dryRun === true;
  const purpose = input.purpose?.trim() || "private_trace_retention_purge";

  let rows: Array<typeof schema.gameEvidenceManifests.$inferSelect>;
  let alreadyPurgedCount = 0;
  let skippedCount = 0;
  let totalEligibleCount: number | undefined;
  let totalEligibleByteLength: number | undefined;

  if (input.manifestIds && input.manifestIds.length > 0) {
    const uniqueIds = Array.from(new Set(input.manifestIds)).slice(0, MAX_PURGE_BATCH_LIMIT);
    const conditions: SQL[] = [
      inArray(schema.gameEvidenceManifests.id, uniqueIds),
      inArray(schema.gameEvidenceManifests.evidenceType, [...PURGEABLE_PRIVATE_TRACE_EVIDENCE_TYPES]),
    ];
    if (input.gameId) {
      conditions.push(eq(schema.gameEvidenceManifests.gameId, input.gameId));
    }
    const fetched = await db
      .select()
      .from(schema.gameEvidenceManifests)
      .where(and(...conditions))
      .orderBy(asc(schema.gameEvidenceManifests.createdAt), asc(schema.gameEvidenceManifests.id));

    const eligibleRows: Array<typeof schema.gameEvidenceManifests.$inferSelect> = [];
    for (const row of fetched) {
      if (isAlreadyPurged(row)) {
        alreadyPurgedCount += 1;
      } else if (isEligibleForExpiryPurge(row, nowMs, cutoffMs)) {
        eligibleRows.push(row);
      } else {
        skippedCount += 1;
      }
    }
    if (dryRun) {
      totalEligibleCount = eligibleRows.length;
      totalEligibleByteLength = eligibleRows.reduce(
        (sum, row) => sum + manifestByteLength(row.metadata),
        0,
      );
    }
    rows = eligibleRows.slice(0, limit);
  } else {
    const hasStoragePointer = or(
      isNotNull(schema.gameEvidenceManifests.storageProvider),
      isNotNull(schema.gameEvidenceManifests.storageBucket),
      isNotNull(schema.gameEvidenceManifests.storageKey),
    )!;
    const unpurgedNonActive = and(
      inArray(schema.gameEvidenceManifests.redactionStatus, ["expired", "redacted"]),
      hasStoragePointer,
    )!;
    const explicitExpired = and(
      eq(schema.gameEvidenceManifests.redactionStatus, "active"),
      sql`${schema.gameEvidenceManifests.retentionClass} <> 'legal_hold'`,
      isNotNull(schema.gameEvidenceManifests.expiresAt),
      sql`(${schema.gameEvidenceManifests.expiresAt})::timestamptz <= ${nowIso}::timestamptz`,
    )!;
    const legacyDebugExpired = and(
      eq(schema.gameEvidenceManifests.redactionStatus, "active"),
      eq(schema.gameEvidenceManifests.retentionClass, "debug"),
      isNull(schema.gameEvidenceManifests.expiresAt),
      sql`(${schema.gameEvidenceManifests.createdAt})::timestamptz <= ${cutoffIso}::timestamptz`,
    )!;

    const conditions: SQL[] = [
      inArray(schema.gameEvidenceManifests.evidenceType, [...PURGEABLE_PRIVATE_TRACE_EVIDENCE_TYPES]),
      or(unpurgedNonActive, explicitExpired, legacyDebugExpired)!,
    ];
    if (input.gameId) {
      conditions.push(eq(schema.gameEvidenceManifests.gameId, input.gameId));
    }
    if (input.excludeManifestIds && input.excludeManifestIds.length > 0) {
      conditions.push(notInArray(schema.gameEvidenceManifests.id, [...input.excludeManifestIds]));
    }

    if (dryRun) {
      const [totals] = await db
        .select({
          count: sql<number>`count(*)::int`,
          bytes: sql<string>`coalesce(sum(case when (${schema.gameEvidenceManifests.metadata}->>'byteLength') ~ '^[0-9]+$' then (${schema.gameEvidenceManifests.metadata}->>'byteLength')::bigint else 0 end), 0)::text`,
        })
        .from(schema.gameEvidenceManifests)
        .where(and(...conditions));
      totalEligibleCount = totals?.count ?? 0;
      totalEligibleByteLength = Number(totals?.bytes ?? "0");
    }

    rows = await db
      .select()
      .from(schema.gameEvidenceManifests)
      .where(and(...conditions))
      .orderBy(asc(schema.gameEvidenceManifests.createdAt), asc(schema.gameEvidenceManifests.id))
      .limit(limit);
  }

  const eligibleManifestIds = rows.map((row) => row.id);
  const eligibleByteLength = rows.reduce(
    (sum, row) => sum + manifestByteLength(row.metadata),
    0,
  );
  if (dryRun) {
    return {
      ok: true,
      dryRun: true,
      retentionDays,
      evaluatedAt: nowIso,
      eligibleCount: rows.length,
      eligibleByteLength,
      ...(totalEligibleCount !== undefined ? { totalEligibleCount } : {}),
      ...(totalEligibleByteLength !== undefined ? { totalEligibleByteLength } : {}),
      purgedCount: 0,
      purgedByteLength: 0,
      alreadyPurgedCount,
      skippedCount,
      failedCount: 0,
      eligibleManifestIds,
      purged: [],
      failed: [],
    };
  }

  const storage = input.storage ?? createPrivateTraceStorageAdapter();
  const purged: PurgedPrivateTraceItem[] = [];
  const failed: PurgePrivateTraceFailure[] = [];
  let purgedByteLength = 0;

  for (const row of rows) {
    const targetStatus: "expired" | "redacted" =
      row.redactionStatus === "redacted" ? "redacted" : "expired";
    const result = await executeSingleManifestPurge(db, row, {
      targetStatus,
      accessor: input.accessor,
      purpose,
      nowIso,
      storage,
      abortSignal: input.abortSignal,
    });
    if (result.ok) {
      const byteLength = manifestByteLength(row.metadata);
      purgedByteLength += byteLength;
      purged.push({
        manifestId: row.id,
        gameId: row.gameId,
        evidenceType: row.evidenceType,
        targetStatus,
        storageDeleted: result.storageDeleted,
        byteLength,
      });
    } else {
      failed.push({
        manifestId: row.id,
        gameId: row.gameId,
        error: result.error,
      });
    }
  }

  return {
    ok: true,
    dryRun: false,
    retentionDays,
    evaluatedAt: nowIso,
    eligibleCount: rows.length,
    eligibleByteLength,
    purgedCount: purged.length,
    purgedByteLength,
    alreadyPurgedCount,
    skippedCount,
    failedCount: failed.length,
    eligibleManifestIds,
    purged,
    failed,
  };
}

export async function redactPrivateTraceManifest(
  db: DrizzleDB,
  input: RedactPrivateTraceManifestInput,
): Promise<RedactPrivateTraceManifestResult> {
  if (!hasPrivateEvidenceAccess(input.accessor)) {
    return {
      ok: false,
      status: "denied",
      error: "Insufficient evidence permissions for private trace redaction",
    };
  }

  const conditions: SQL[] = [eq(schema.gameEvidenceManifests.id, input.manifestId)];
  if (input.gameId) {
    conditions.push(eq(schema.gameEvidenceManifests.gameId, input.gameId));
  }
  const row = (await db
    .select()
    .from(schema.gameEvidenceManifests)
    .where(and(...conditions)))[0];

  if (!row || !isPurgeableEvidenceType(row.evidenceType)) {
    return {
      ok: false,
      status: "not_found",
      error: "Private trace manifest not found",
    };
  }
  if (row.retentionClass === "legal_hold") {
    return {
      ok: false,
      status: "legal_hold",
      error: "Manifest is under legal_hold and cannot be purged by standard redaction",
    };
  }
  if (row.redactionStatus === "redacted" && isAlreadyPurged(row)) {
    return {
      ok: true,
      manifestId: row.id,
      gameId: row.gameId,
      status: "redacted",
      alreadyPurged: true,
      storageDeleted: false,
    };
  }

  const nowIso = (input.now ?? new Date()).toISOString();
  const storage = input.storage ?? createPrivateTraceStorageAdapter();
  const purpose = input.purpose?.trim() || "private_trace_explicit_redaction";
  const result = await executeSingleManifestPurge(db, row, {
    targetStatus: "redacted",
    accessor: input.accessor,
    purpose,
    nowIso,
    storage,
    abortSignal: input.abortSignal,
  });

  if (!result.ok) {
    return {
      ok: false,
      status: "storage_error",
      error: result.error,
    };
  }

  return {
    ok: true,
    manifestId: row.id,
    gameId: row.gameId,
    status: "redacted",
    alreadyPurged: false,
    storageDeleted: result.storageDeleted,
  };
}
