import { and, desc, eq } from "drizzle-orm";
import { sanitizeProviderEvidence } from "@influence/engine";
import { schema, type DrizzleDB } from "../../db";
import { readJson } from "../payload-storage";
import { PuzzlerError, seatProviderRoutes } from "./journal";
import { resolvePuzzlerGame } from "./operations";
import type { PackageMatchInput, PuzzlerReasoningEffort } from "./package-runtime";

export interface PuzzlerDiagnosticError {
  name?: string;
  message?: string;
  stack?: string;
  code?: string;
  status?: number;
  privateDiagnostics?: unknown;
  providerAttempt?: unknown;
  cause?: PuzzlerDiagnosticError;
}

export interface PuzzlerFailureDiagnostic {
  id: string;
  createdAt: string;
  ownerEpoch: string;
  sourceHead: number;
  reason: string | null;
  context: { stage?: string; slot?: string; actorId?: string } | null;
  error: PuzzlerDiagnosticError | null;
  evidenceUnavailable: boolean;
  evidenceError?: string;
}

export interface PuzzlerRunOwnerDiagnostic {
  ownerEpoch: string;
  status: string;
  processId: string | null;
  acquiredAt: string;
  heartbeatAt: string;
  expiresAt: string | null;
  closedAt: string | null;
  lastPersistedEventSequence: number;
  failureReason: string | null;
}

export interface PuzzlerProviderAttemptDiagnostic {
  id: string;
  logicalCallId: string;
  actorId: string | null;
  actorName: string;
  action: string;
  slot: string | null;
  subcallOrdinal: number | null;
  attemptOrdinal: number;
  status: string;
  catalogId: string | null;
  providerProfileId: string;
  modelName: string;
  transport: string;
  outcomeKind: string | null;
  outcomeMessage: string | null;
  disposition: string | null;
  retryable: boolean | null;
  latencyMs: number | null;
  providerRequestId: string | null;
  startedAt: string;
  completedAt: string | null;
  indeterminateAt: string | null;
  indeterminateReason: string | null;
}

export interface PuzzlerTurnDiagnostic {
  slot: string;
  baseHead: number;
  status: string;
}

export interface PuzzlerProviderRetryDiagnostic {
  logicalCallId: string;
  attempt: number;
  readyAt: string;
  code: string;
  pending: boolean;
}

export interface PuzzlerMatchDiagnostics {
  gameId: string;
  slug: string;
  versionDigest: string;
  status: "ready" | "running" | "interrupted" | "completed";
  gameStatus: string;
  head: number;
  failure: string | null;
  purpose: "play" | "qualification" | null;
  createdAt: string;
  startedAt: string | null;
  endedAt: string | null;
  executionDeadlineMs: number | null;
  maxProviderCostUsd: number | null;
  reasoningEffort: PuzzlerReasoningEffort | null;
  fallbackModel: string | null;
  providerRetry: PuzzlerProviderRetryDiagnostic | null;
  admissionError: string | null;
  seats: Array<{ id: string; name: string; model: string; fallbackModels: string[]; providerProfileId: string | null }>;
  cost: {
    actualCostUsd: number;
    estimatedCostUsd: number;
    callCount: number;
    failedCallCount: number;
    unpricedCallCount: number;
  };
  failures: PuzzlerFailureDiagnostic[];
  runOwners: PuzzlerRunOwnerDiagnostic[];
  providerAttempts: PuzzlerProviderAttemptDiagnostic[];
  turns: PuzzlerTurnDiagnostic[];
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function asNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function normalizeError(value: unknown, depth = 0): PuzzlerDiagnosticError | null {
  const record = asRecord(value);
  if (!record) return null;
  const result: PuzzlerDiagnosticError = {};
  const name = asString(record.name);
  const message = asString(record.message);
  const stack = asString(record.stack);
  const code = asString(record.code);
  const status = asNumber(record.status);
  if (name !== undefined) result.name = name;
  if (message !== undefined) result.message = message;
  if (stack !== undefined) result.stack = stack;
  if (code !== undefined) result.code = code;
  if (status !== undefined) result.status = status;
  if (record.privateDiagnostics !== undefined) result.privateDiagnostics = record.privateDiagnostics;
  if (record.providerAttempt !== undefined) result.providerAttempt = record.providerAttempt;
  if (record.cause !== undefined && depth < 3) {
    const cause = normalizeError(record.cause, depth + 1);
    if (cause) result.cause = cause;
  }
  return Object.keys(result).length > 0 ? result : null;
}

function normalizeContext(value: unknown): { stage?: string; slot?: string; actorId?: string } | null {
  const record = asRecord(value);
  if (!record) return null;
  const stage = asString(record.stage);
  const slot = asString(record.slot);
  const actorId = asString(record.actorId);
  const context = {
    ...(stage ? { stage } : {}),
    ...(slot ? { slot } : {}),
    ...(actorId ? { actorId } : {}),
  };
  return Object.keys(context).length > 0 ? context : null;
}

function envCredentials(): string[] {
  return [
    "OPENAI_API_KEY", "ANTHROPIC_API_KEY", "API_KAT_IMGNAI_KEY", "API_KAT_IMGNAI_SECRET",
    "XAI_API_KEY", "META_MUSE_API_KEY", "GEMINI_API_KEY", "JWT_SECRET", "DATABASE_URL",
  ].flatMap(key => process.env[key] ? [process.env[key]!] : []);
}

/** Operator-only private diagnostics for a Puzzler match, tolerant of broken admission or storage payloads. */
export async function readPuzzlerMatchDiagnostics(db: DrizzleDB, key: string): Promise<PuzzlerMatchDiagnostics> {
  const game = await resolvePuzzlerGame(db, key);
  const [match] = await db.select().from(schema.puzzlerMatches).where(eq(schema.puzzlerMatches.gameId, game.id));
  if (!match) throw new PuzzlerError("Puzzler match not found", 404);

  let config: Record<string, unknown> = {};
  try { config = asRecord(JSON.parse(game.config)) ?? {}; } catch { /* retain empty config */ }
  const executionDeadlineMs = asNumber(config.executionDeadlineMs) ?? null;
  const rawRetry = asRecord(config.providerRetry);
  const retryLogicalCallId = asString(rawRetry?.logicalCallId);
  const retryAttempt = asNumber(rawRetry?.attempt);
  const retryReadyAt = asString(rawRetry?.readyAt);
  const retryCode = asString(rawRetry?.code);
  const providerRetry: PuzzlerProviderRetryDiagnostic | null =
    game.status !== "completed" && retryLogicalCallId && retryAttempt !== undefined && retryReadyAt && retryCode
      ? {
          logicalCallId: retryLogicalCallId,
          attempt: retryAttempt,
          readyAt: retryReadyAt,
          code: retryCode,
          pending: Date.parse(retryReadyAt) > Date.now(),
        }
      : null;

  let purpose: "play" | "qualification" | null = null;
  let maxProviderCostUsd: number | null = null;
  let reasoningEffort: PuzzlerReasoningEffort | null = null;
  let fallbackModel: string | null = null;
  let seats: PuzzlerMatchDiagnostics["seats"] = [];
  let admissionError: string | null = null;
  try {
    const input = await readJson(match.input) as Partial<PackageMatchInput> | null;
    if (input?.purpose === "play" || input?.purpose === "qualification") purpose = input.purpose;
    if (typeof input?.maxProviderCostUsd === "number" && Number.isFinite(input.maxProviderCostUsd)) {
      maxProviderCostUsd = input.maxProviderCostUsd;
    }
    if (input?.reasoningEffort === "low" || input?.reasoningEffort === "medium" || input?.reasoningEffort === "high") {
      reasoningEffort = input.reasoningEffort;
    }
    if (typeof input?.fallbackModel === "string" && input.fallbackModel.length > 0) {
      fallbackModel = input.fallbackModel;
    }
    if (Array.isArray(input?.seats)) {
      seats = input.seats.map(seat => {
        const routes = seatProviderRoutes(seat);
        return {
          id: seat.id,
          name: seat.name,
          model: seat.model,
          fallbackModels: routes.slice(1).map(route => route.catalogId),
          providerProfileId: routes[0]?.providerProfile?.id ?? seat.providerRoute?.providerProfile?.id ?? null,
        };
      });
    }
  } catch (error) {
    admissionError = error instanceof Error ? error.message : String(error);
  }

  const [failureRows, ownerRows, attemptRows, turnRows, [costRow]] = await Promise.all([
    db.select().from(schema.puzzlerFailures)
      .where(eq(schema.puzzlerFailures.gameId, game.id))
      .orderBy(desc(schema.puzzlerFailures.createdAt), desc(schema.puzzlerFailures.id))
      .limit(20),
    db.select().from(schema.gameRunOwners)
      .where(eq(schema.gameRunOwners.gameId, game.id))
      .orderBy(desc(schema.gameRunOwners.createdAt), desc(schema.gameRunOwners.id))
      .limit(20),
    db.select({
      id: schema.providerCallAttempts.id,
      logicalCallId: schema.providerCallAttempts.logicalCallId,
      actorId: schema.providerLogicalCalls.actorId,
      actorName: schema.providerLogicalCalls.actorName,
      action: schema.providerLogicalCalls.action,
      semanticCoordinate: schema.providerLogicalCalls.semanticCoordinate,
      attemptOrdinal: schema.providerCallAttempts.attemptOrdinal,
      status: schema.providerCallAttempts.status,
      catalogId: schema.providerCallAttempts.catalogId,
      providerProfileId: schema.providerCallAttempts.providerProfileId,
      modelName: schema.providerCallAttempts.modelName,
      transport: schema.providerCallAttempts.transport,
      outcomeKind: schema.providerCallAttempts.outcomeKind,
      outcomeMessage: schema.providerCallAttempts.outcomeMessage,
      disposition: schema.providerCallAttempts.disposition,
      retryable: schema.providerCallAttempts.retryable,
      latencyMs: schema.providerCallAttempts.latencyMs,
      providerRequestId: schema.providerCallAttempts.providerRequestId,
      startedAt: schema.providerCallAttempts.startedAt,
      completedAt: schema.providerCallAttempts.completedAt,
      indeterminateAt: schema.providerCallAttempts.indeterminateAt,
      indeterminateReason: schema.providerCallAttempts.indeterminateReason,
    })
      .from(schema.providerCallAttempts)
      .innerJoin(schema.providerLogicalCalls, eq(schema.providerLogicalCalls.id, schema.providerCallAttempts.logicalCallId))
      .where(eq(schema.providerCallAttempts.gameId, game.id))
      .orderBy(desc(schema.providerCallAttempts.createdAt), desc(schema.providerCallAttempts.attemptOrdinal))
      .limit(30),
    db.select({
      slot: schema.puzzlerTurns.slot,
      baseHead: schema.puzzlerTurns.baseHead,
      status: schema.puzzlerTurns.status,
    })
      .from(schema.puzzlerTurns)
      .where(eq(schema.puzzlerTurns.gameId, game.id))
      .orderBy(desc(schema.puzzlerTurns.baseHead), desc(schema.puzzlerTurns.slot))
      .limit(20),
    db.select().from(schema.gameCostRollups)
      .where(and(eq(schema.gameCostRollups.gameId, game.id), eq(schema.gameCostRollups.rollupScope, "game")))
      .limit(1),
  ]);

  const credentials = envCredentials();
  const failures: PuzzlerFailureDiagnostic[] = await Promise.all(failureRows.map(async row => {
    const createdAt = row.createdAt instanceof Date ? row.createdAt.toISOString() : String(row.createdAt);
    try {
      const raw = sanitizeProviderEvidence(await readJson(row.evidence), credentials);
      const evidence = asRecord(raw);
      return {
        id: row.id,
        createdAt,
        ownerEpoch: row.ownerEpoch,
        sourceHead: row.sourceHead,
        reason: asString(evidence?.reason) ?? null,
        context: normalizeContext(evidence?.context),
        error: normalizeError(evidence?.error),
        evidenceUnavailable: false,
      };
    } catch (error) {
      return {
        id: row.id,
        createdAt,
        ownerEpoch: row.ownerEpoch,
        sourceHead: row.sourceHead,
        reason: null,
        context: null,
        error: null,
        evidenceUnavailable: true,
        evidenceError: error instanceof Error ? error.message : String(error),
      };
    }
  }));

  const runOwners: PuzzlerRunOwnerDiagnostic[] = ownerRows.map(owner => ({
    ownerEpoch: owner.ownerEpoch,
    status: owner.status,
    processId: owner.processId ?? null,
    acquiredAt: owner.acquiredAt,
    heartbeatAt: owner.heartbeatAt,
    expiresAt: owner.expiresAt ?? null,
    closedAt: owner.closedAt ?? null,
    lastPersistedEventSequence: owner.lastPersistedEventSequence,
    failureReason: owner.failureReason ?? null,
  }));

  const providerAttempts: PuzzlerProviderAttemptDiagnostic[] = attemptRows.map(attempt => {
    const coordinate = asRecord(attempt.semanticCoordinate);
    return {
      id: attempt.id,
      logicalCallId: attempt.logicalCallId,
      actorId: attempt.actorId ?? null,
      actorName: attempt.actorName,
      action: attempt.action,
      slot: asString(coordinate?.slot) ?? null,
      subcallOrdinal: asNumber(coordinate?.subcallOrdinal) ?? null,
      attemptOrdinal: attempt.attemptOrdinal,
      status: attempt.status,
      catalogId: attempt.catalogId ?? null,
      providerProfileId: attempt.providerProfileId,
      modelName: attempt.modelName,
      transport: attempt.transport,
      outcomeKind: attempt.outcomeKind ?? null,
      outcomeMessage: attempt.outcomeMessage
        ? String(sanitizeProviderEvidence(attempt.outcomeMessage, credentials))
        : null,
      disposition: attempt.disposition ?? null,
      retryable: attempt.retryable ?? null,
      latencyMs: attempt.latencyMs ?? null,
      providerRequestId: attempt.providerRequestId ?? null,
      startedAt: attempt.startedAt,
      completedAt: attempt.completedAt ?? null,
      indeterminateAt: attempt.indeterminateAt ?? null,
      indeterminateReason: attempt.indeterminateReason ?? null,
    };
  });

  return {
    gameId: game.id,
    slug: game.slug,
    versionDigest: match.versionDigest,
    status: match.status,
    gameStatus: game.status,
    head: match.head,
    failure: match.failure ?? null,
    purpose,
    createdAt: game.createdAt,
    startedAt: game.startedAt ?? null,
    endedAt: game.endedAt ?? null,
    executionDeadlineMs,
    maxProviderCostUsd,
    reasoningEffort,
    fallbackModel,
    providerRetry,
    admissionError,
    seats,
    cost: {
      actualCostUsd: (costRow?.actualCostMicrousd ?? 0) / 1_000_000,
      estimatedCostUsd: (costRow?.estimatedCostMicrousd ?? 0) / 1_000_000,
      callCount: costRow?.callCount ?? 0,
      failedCallCount: costRow?.failedCallCount ?? 0,
      unpricedCallCount: costRow?.unpricedCallCount ?? 0,
    },
    failures,
    runOwners,
    providerAttempts,
    turns: turnRows,
  };
}
