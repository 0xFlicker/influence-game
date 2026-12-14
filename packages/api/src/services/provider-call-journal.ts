import { actorProviderManifest, modelRateCard, withLocalTaskBudget, isFlexCapacityFailure, isProviderAvailabilityFailure } from "@influence/engine";
import { storeJson, readJson, Hydrated, loadPayloads, storeFields } from "./payload-storage.js";
import { providerImageStorage } from "./provider-images.js";
import { assertWerewolfProviderTurn } from "./werewolf-games.js";
import { consumesPuzzlerCorrection, PUZZLER_OUTPUT_ATTEMPTS } from "./puzzler/provider-policy.js";
import { ProviderJournalEntryExhaustedError, retrospectiveAttemptsPerModel } from "@influence/engine";
import { and, eq, getTableColumns, inArray, isNull, lte, ne, or, sql } from "drizzle-orm";
import { createHash, randomUUID } from "crypto";
import {
  assertGameTurnIntentV1,
  assertProviderSemanticCoordinate,
  canonicalProviderSemanticCoordinate,
  durableProviderLogicalCallId,
  durableProviderSemanticCoordinateForSubcall,
  providerSemanticCoordinateHash,
  providerLogicalCallId,
  providerActionCoordinate,
  ProviderCallBudgetExhaustedError,
  ProviderCircuitOpenError,
} from "@influence/engine";
import type {
  ProviderAttemptCheckpoint,
  ProviderAttemptIntent,
  ProviderAttemptRecord,
  ProviderExecutionHooks,
  ProviderLogicalCallCoordinate,
  ProviderCapturedResponse,
  ProviderPendingValidation,
  ProviderCandidateValidation,
} from "@influence/engine";
import type { DrizzleDB } from "../db/index.js";
import { schema } from "../db/index.js";
import { recordProviderSpendForAttempt } from "./provider-cost-accounting.js";
import {
  computePrivateTraceExpiresAt,
  prepareProviderAttemptEvidence,
  PROVIDER_ATTEMPT_EVIDENCE_TYPE,
  writePreparedProviderAttemptObject,
  type PreparedProviderAttemptEvidence,
  type ProviderAttemptManifestMetadata,
  type WriteProviderAttemptEvidenceResult,
} from "./private-trace-writer.js";
import { createPrivateTraceStorageAdapter, type PrivateTraceStorageAdapter } from "./private-trace-storage.js";
import { sha256StableJson, stableJson } from "./stable-hash.js";
import { fireAndForgetAsyncJob } from "./cloud-job-dispatcher.js";
import {
  assertProviderDispatchHealthInTransaction,
  resolveOpenAIServiceTier,
  getProviderCircuitForOutcomeInTransaction,
  recordProviderHealthOutcomeInTransaction,
} from "./provider-health.js";

type AttemptRow = Hydrated<typeof schema.providerCallAttempts.$inferSelect>;
// Gameplay recovery must not fetch private production documents.
const { audioDelivery: _audioDelivery, ...logicalCallColumns } = getTableColumns(schema.providerLogicalCalls);
type LogicalCallRow = Hydrated<Omit<typeof schema.providerLogicalCalls.$inferSelect, "audioDelivery">>;
type EvidenceOutboxRow = Hydrated<typeof schema.providerAttemptEvidenceOutbox.$inferSelect>;

export interface ProviderEvidenceReconciliationDependencies {
  load?: (
    db: DrizzleDB,
    input: { attemptId?: string; limit: number },
  ) => Promise<EvidenceOutboxRow[]>;
  write?: (
    db: DrizzleDB,
    prepared: PreparedProviderAttemptEvidence,
    options: { storage?: PrivateTraceStorageAdapter; abortSignal?: AbortSignal },
  ) => Promise<WriteProviderAttemptEvidenceResult>;
  createManifest?: (
    db: DrizzleDB,
    row: EvidenceOutboxRow,
    written: Extract<WriteProviderAttemptEvidenceResult, { ok: true }>,
  ) => Promise<string>;
  finalize?: (
    db: DrizzleDB,
    row: EvidenceOutboxRow,
    manifestId: string,
  ) => Promise<void>;
  markDegraded?: (
    db: DrizzleDB,
    row: EvidenceOutboxRow,
    error: string,
  ) => Promise<void>;
}

export interface CreateApiProviderExecutionHooksOptions {
  gameId: string;
  ownerEpoch: string;
  episodeLease?: { revision: number };
  /** Retain paid output across the separate package validation step. */
  captureBeforeValidation?: boolean;
  evidenceStorage?: PrivateTraceStorageAdapter;
  projectSpend?: (
    db: DrizzleDB,
    attempt: AttemptRow,
    logicalCall: LogicalCallRow,
  ) => Promise<unknown>;
  evidenceDependencies?: ProviderEvidenceReconciliationDependencies;
}

export interface ProviderSpendReconciliationResult {
  attempted: number;
  projected: number;
  failed: number;
}

const PROVIDER_EVIDENCE_WRITE_TIMEOUT_MS = 10_000;

export interface ProviderSpendReconciliationDependencies {
  beforeProject?: (attempt: AttemptRow) => Promise<void> | void;
}

export interface ProviderEvidenceReconciliationResult {
  attempted: number;
  stored: number;
  failed: number;
}

function logicalCallId(
  coordinate: ProviderLogicalCallCoordinate,
  options: Pick<CreateApiProviderExecutionHooksOptions, "gameId">,
): string {
  return providerLogicalCallId(options.gameId, coordinate);
}

function attemptJournalId(callId: string, attemptOrdinal: number): string {
  return sha256StableJson({
    domain: "influence.provider.attempt.v1",
    logicalCallId: callId,
    attemptOrdinal,
  });
}

function reservationHash(intent: ProviderAttemptIntent): string {
  return sha256StableJson({
    coordinate: intent.coordinate,
    attemptOrdinal: intent.attemptOrdinal,
    preparedRequest: intent.preparedRequest,
    startedAt: intent.startedAt,
  });
}

function terminalHash(record: ProviderAttemptRecord): string {
  return sha256StableJson(record);
}

function assertCoordinate(
  intent: Pick<ProviderAttemptIntent, "coordinate"> | { coordinate: ProviderLogicalCallCoordinate },
  options: CreateApiProviderExecutionHooksOptions,
): void {
  if (intent.coordinate.gameId !== undefined && intent.coordinate.gameId !== options.gameId) {
    throw new Error("Provider attempt game id does not match journal authority");
  }
  if (intent.coordinate.ownerEpoch !== undefined && intent.coordinate.ownerEpoch !== options.ownerEpoch) {
    throw new Error("Provider attempt owner epoch does not match journal authority");
  }
  assertProviderSemanticCoordinate(intent.coordinate.semantic);
  if (options.episodeLease && (intent.coordinate.semantic.kind !== "episode_copy" || intent.coordinate.semantic.revision !== options.episodeLease.revision || intent.coordinate.actor.role !== "house")) throw new Error("Episode journal authority cannot execute another responsibility");
  const actionCoordinate = providerActionCoordinate(intent.coordinate);
  const durableTurn = actionCoordinate.durableTurn;
  if (!durableTurn) {
    if (intent.coordinate.semantic.kind === "durable_turn") {
      throw new Error("Durable provider semantic coordinate requires a turn binding");
    }
    return;
  }
  if (
    durableTurn.turnId.trim().length === 0
    || !Number.isSafeInteger(durableTurn.subcallSlot)
    || durableTurn.subcallSlot < 1
  ) {
    throw new Error("Provider durable turn coordinate is invalid");
  }
  if (
    actionCoordinate.semantic.kind !== "durable_turn"
    || actionCoordinate.semantic.turnId !== durableTurn.turnId
    || actionCoordinate.semantic.subcallSlot !== durableTurn.subcallSlot
  ) {
    throw new Error("Provider durable turn binding must match its semantic coordinate");
  }
}

function logicalCallIdentity(
  coordinate: ProviderLogicalCallCoordinate,
  gameId: string,
): Record<string, unknown> {
  return {
    gameId,
    actorId: coordinate.actor.id,
    actorName: coordinate.actor.name,
    actorRole: coordinate.actor.role,
    action: coordinate.action,
    phase: coordinate.phase,
    round: coordinate.round,
    semanticCoordinate: coordinate.semantic,
    semanticCoordinateHash: providerSemanticCoordinateHash(coordinate.semantic),
    gameTurnId: coordinate.durableTurn?.turnId,
    gameTurnSubcallSlot: coordinate.durableTurn?.subcallSlot,
  };
}

function logicalCallIdentityFromRow(row: LogicalCallRow): Record<string, unknown> {
  const semanticCoordinate = row.semanticCoordinate ?? (
    row.gameTurnId && row.gameTurnSubcallSlot
      ? durableProviderSemanticCoordinateForSubcall(row.gameTurnId, {
        slot: row.gameTurnSubcallSlot,
      })
      : null
  );
  const semanticCoordinateHash = row.semanticCoordinateHash ?? (
    semanticCoordinate === null
      ? null
      : providerSemanticCoordinateHash(semanticCoordinate as Parameters<typeof providerSemanticCoordinateHash>[0])
  );
  return {
    gameId: row.gameId,
    actorId: row.actorId ?? undefined,
    actorName: row.actorName,
    actorRole: row.actorRole,
    action: row.action,
    phase: row.phase ?? undefined,
    round: row.round ?? undefined,
    semanticCoordinate,
    semanticCoordinateHash,
    gameTurnId: row.gameTurnId ?? undefined,
    gameTurnSubcallSlot: row.gameTurnSubcallSlot ?? undefined,
  };
}

async function assertDurableTurnSubcall(
  tx: Parameters<Parameters<DrizzleDB["transaction"]>[0]>[0],
  options: CreateApiProviderExecutionHooksOptions,
  coordinate: ProviderLogicalCallCoordinate,
  access: "dispatch" | "replay",
): Promise<void> {
  coordinate = providerActionCoordinate(coordinate);
  await assertWerewolfProviderTurn(tx, options.gameId, coordinate);
  if (coordinate.semantic.kind === "puzzler_action") {
    const semantic = coordinate.semantic;
    const [match] = await tx.select().from(schema.puzzlerMatches).where(eq(schema.puzzlerMatches.gameId, options.gameId));
    const [turn] = await tx.select().from(schema.puzzlerTurns).where(and(eq(schema.puzzlerTurns.gameId, options.gameId), eq(schema.puzzlerTurns.slot, semantic.slot)));
    if (!match || match.status !== "running" || match.versionDigest !== semantic.packageDigest || !turn || turn.baseHead !== match.head || turn.status === "accepted") throw new Error("Puzzler provider turn is not pending");
    const plan = await readJson(turn.plan) as import("./puzzler/package-runtime").PackageDecisionPlan;
    if (sha256StableJson(plan) !== turn.inputHash || turn.inputHash !== semantic.inputHash || plan.queryCount !== semantic.subcallOrdinal
      || coordinate.actor.role !== "player" || coordinate.actor.id !== plan.actorId || coordinate.action !== "puzzler." + plan.kind) throw new Error("Puzzler provider coordinate differs from frozen decision");
    if (coordinate.durableTurn) throw new Error("Puzzler packages use their own durable turn authority");
    return;
  }
  const binding = coordinate.durableTurn;
  if (!binding) return;
  const turn = (await loadPayloads(tx.select({
    gameId: schema.gameTurns.gameId,
    turnSequence: schema.gameTurns.turnSequence,
    status: schema.gameTurns.status,
    plannedOwnerEpoch: schema.gameTurns.plannedOwnerEpoch,
    intent: schema.gameTurns.intent,
    intentHash: schema.gameTurns.intentHash,
  }).from(schema.gameTurns).where(and(
    eq(schema.gameTurns.id, binding.turnId),
    eq(schema.gameTurns.gameId, options.gameId),
  )).for("update")))[0];
  if (!turn) throw new Error("Provider durable turn was not planned");
  assertGameTurnIntentV1(turn.intent);
  if (
    turn.intent.gameId !== options.gameId
    || turn.intent.turnId !== binding.turnId
    || turn.intent.turnSequence !== turn.turnSequence
    || sha256StableJson(turn.intent) !== turn.intentHash
  ) {
    throw new Error("Provider durable turn intent failed its integrity check");
  }
  const subcall = turn.intent.providerSubcalls.find((entry) => entry.slot === binding.subcallSlot);
  const subcallSemanticCoordinate = durableProviderSemanticCoordinateForSubcall(
    turn.intent.turnId,
    subcall ?? { slot: binding.subcallSlot },
  );
  const expectedLogicalCallId = durableProviderLogicalCallId({
    gameId: options.gameId,
    turnId: binding.turnId,
    subcallSlot: binding.subcallSlot,
  });
  if (
    !subcall
    || subcall.logicalCallId !== expectedLogicalCallId
    || canonicalProviderSemanticCoordinate(subcallSemanticCoordinate) !== canonicalProviderSemanticCoordinate(coordinate.semantic)
    || subcall.actorId !== (coordinate.actor.id ?? null)
    || subcall.action !== coordinate.action
  ) {
    throw new Error("Provider durable turn subcall does not match its planned intent");
  }
  if (turn.status === "planned") {
    if (turn.plannedOwnerEpoch !== options.ownerEpoch) {
      throw new Error("Provider durable turn was not adopted by the active owner");
    }
    return;
  }
  if (turn.status === "committed" && access === "replay") return;
  if (turn.status === "committed") {
    throw new Error("Provider durable turn is already committed and cannot dispatch");
  }
  throw new Error("Provider durable turn is not executable");
}

async function assertActiveOwner(
  tx: Parameters<Parameters<DrizzleDB["transaction"]>[0]>[0],
  options: CreateApiProviderExecutionHooksOptions,
): Promise<void> {
  // Ownership/adoption locks game then owner. Use FOR NO KEY UPDATE so
  // owner/status transitions remain strictly serialized while concurrent
  // foreign-key FOR KEY SHARE checks (such as outbox inserts into
  // game_evidence_manifests) never block or deadlock against active turns.
  const [game] = await tx.select({ id: schema.games.id }).from(schema.games).where(eq(schema.games.id, options.gameId)).for("no key update");
  if (!game) throw new Error("Provider journal game not found");
  if (options.episodeLease) {
    const [job] = await tx.select().from(schema.gameEpisodePresentations).where(eq(schema.gameEpisodePresentations.gameId, options.gameId)).for("update");
    if (!job || job.leaseToken !== options.ownerEpoch || job.revision !== options.episodeLease.revision || job.status !== "generating" || job.locked || !job.leaseUntil || Date.parse(job.leaseUntil) <= Date.now()) throw new Error("Episode naming lease expired or replaced");
    return;
  }
  const owners = await tx.execute<{ status: string; expires_at: string | null }>(sql`
    SELECT status, expires_at
    FROM game_run_owners
    WHERE game_id = ${options.gameId}
      AND owner_epoch = ${options.ownerEpoch}
    FOR NO KEY UPDATE
  `);
  const owner = owners[0];
  if (!owner) throw new Error("Provider journal owner not found");
  if (owner.status !== "active") throw new Error(`Provider journal owner is ${owner.status}`);
  if (owner.expires_at && new Date(owner.expires_at).getTime() <= Date.now()) {
    throw new Error("Provider journal owner expired");
  }
}

async function assertProviderDispatchPolicy(
  tx: Parameters<Parameters<DrizzleDB["transaction"]>[0]>[0],
  options: CreateApiProviderExecutionHooksOptions,
  intent: ProviderAttemptIntent,
): Promise<string | null> {
  const catalogId = intent.preparedRequest.catalogId;
  if (!catalogId) {
    await assertProviderDispatchHealthInTransaction(tx, {
      providerProfileId: intent.preparedRequest.providerProfileId,
      serviceTier: (intent.preparedRequest.body as Record<string, unknown>).service_tier,
      catalogId: `${intent.preparedRequest.providerProfileId}:${intent.preparedRequest.model}`,
    });
    return null;
  }

  const game = (await tx.select({ config: schema.games.config })
    .from(schema.games)
    .where(eq(schema.games.id, options.gameId)))[0];
  if (!game) throw new Error("Provider journal game not found");
  const config = JSON.parse(game.config) as Record<string, unknown>;
  // Pre-manifest games remain primary-only during the bounded restoration
  // window. They have no fallback cap to reserve against.
  if (config.providerManifest === undefined && config.modelRouting === undefined) {
    await assertProviderDispatchHealthInTransaction(tx, {
      providerProfileId: intent.preparedRequest.providerProfileId,
      serviceTier: (intent.preparedRequest.body as Record<string, unknown>).service_tier,
      catalogId,
    });
    return null;
  }

  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext('game_model_budget'), hashtext(${options.gameId}))`);
  const entry = actorProviderManifest(config, intent.coordinate.actor)
    .find((candidate) => candidate.catalogId === catalogId);
  if (!entry) {
    throw new Error(`Provider entry ${catalogId} is not sealed for this game`);
  }
  if (
    entry.providerProfile.id !== intent.preparedRequest.providerProfileId
    || entry.modelId !== intent.preparedRequest.model
  ) {
    throw new Error(`Provider entry ${catalogId} does not match its sealed runtime`);
  }
  await assertProviderDispatchHealthInTransaction(tx, {
    providerProfileId: intent.preparedRequest.providerProfileId,
    serviceTier: (intent.preparedRequest.body as Record<string, unknown>).service_tier,
    catalogId,
  });
  if (entry.maxCallsPerGame === undefined) return null;

  // assertActiveOwner holds the game-owner row FOR NO KEY UPDATE, serializing every
  // reservation for this game. Counting active and model-output rows atomically
  // enforces maxCallsPerGame without burning fallback slots on pure provider outages
  // (rate limits, timeouts, 5xx) or prior pre-resume budget windows.
  const budgetKey = config.modelRouting ? `${["house", "system", "producer"].includes(intent.coordinate.actor.role) ? "house" : "contestants"}:${catalogId}` : null;
  const fallbackBudgetResetAt = typeof (config.providerResume as { fallbackBudgetResetAt?: unknown } | undefined)?.fallbackBudgetResetAt === "string"
    ? (config.providerResume as { fallbackBudgetResetAt: string }).fallbackBudgetResetAt
    : null;
  const budgetRows = await tx.select({
    outcomeKind: schema.providerCallAttempts.outcomeKind,
    startedAt: schema.providerCallAttempts.startedAt,
  }).from(schema.providerCallAttempts).where(and(
    eq(schema.providerCallAttempts.gameId, options.gameId),
    budgetKey ? eq(schema.providerCallAttempts.fallbackBudgetKey, budgetKey) : eq(schema.providerCallAttempts.catalogId, catalogId),
  ));
  const used = budgetRows.filter((row) =>
    (!fallbackBudgetResetAt || row.startedAt >= fallbackBudgetResetAt)
    && (row.outcomeKind === null || !isProviderAvailabilityFailure(row.outcomeKind)),
  ).length;
  if (used >= entry.maxCallsPerGame) {
    throw new ProviderCallBudgetExhaustedError(
      catalogId,
      used,
      entry.maxCallsPerGame,
    );
  }
  return budgetKey;
}

async function allocateAttemptOrdinal(
  db: DrizzleDB,
  options: CreateApiProviderExecutionHooksOptions,
  coordinate: ProviderLogicalCallCoordinate,
): Promise<number> {
  assertCoordinate({ coordinate }, options);
  const callId = logicalCallId(coordinate, options);
  const now = new Date().toISOString();
  return db.transaction(async (tx) => {
    await assertActiveOwner(tx, options);
    await assertDurableTurnSubcall(tx, options, coordinate, "dispatch");
    const [game] = await tx.select({ config: schema.games.config }).from(schema.games).where(eq(schema.games.id, options.gameId));
    const config = game ? JSON.parse(game.config) as Record<string, unknown> : {};
    const preferredCatalogId = config.modelRouting ? actorProviderManifest(config, coordinate.actor)[0]!.catalogId : null;
    await tx.insert(schema.providerLogicalCalls).values({
      preferredCatalogId,
      id: callId,
      gameId: options.gameId,
      actorId: coordinate.actor.id,
      actorName: coordinate.actor.name,
      actorRole: coordinate.actor.role,
      action: coordinate.action,
      phase: coordinate.phase,
      round: coordinate.round,
      semanticCoordinate: coordinate.semantic,
      semanticCoordinateHash: providerSemanticCoordinateHash(coordinate.semantic),
      gameTurnId: coordinate.durableTurn?.turnId,
      gameTurnSubcallSlot: coordinate.durableTurn?.subcallSlot,
      updatedAt: now,
    }).onConflictDoNothing({ target: schema.providerLogicalCalls.id });

    const existing = (await loadPayloads(tx.select(logicalCallColumns).from(schema.providerLogicalCalls)
      .where(eq(schema.providerLogicalCalls.id, callId))))[0];
    if (!existing || stableJson(logicalCallIdentityFromRow(existing))
      !== stableJson(logicalCallIdentity(coordinate, options.gameId))) {
      throw new Error("Provider logical call id has conflicting immutable identity");
    }
    if (options.captureBeforeValidation) {
      const [pending] = await tx.select({ id: schema.providerCallAttempts.id }).from(schema.providerCallAttempts).where(and(
        eq(schema.providerCallAttempts.logicalCallId, callId), inArray(schema.providerCallAttempts.status, ["response_captured", "pending_validation"]),
      )).limit(1);
      if (pending) throw new Error("Captured provider response must be validated before another dispatch");
    }

    const indeterminateAttempts = await tx.update(schema.providerCallAttempts).set({
      status: "indeterminate",
      indeterminateAt: now,
      indeterminateReason: "owner_lost_before_terminal",
      evidenceState: sql`CASE
        WHEN EXISTS (
          SELECT 1
          FROM provider_attempt_evidence_outbox outbox
          WHERE outbox.attempt_id = ${schema.providerCallAttempts.id}
        ) THEN 'pending'
        ELSE 'not_required'
      END`,
      spendProjectionState: "pending",
      spendProjectionError: null,
      updatedAt: now,
    }).where(and(
      eq(schema.providerCallAttempts.logicalCallId, callId),
      eq(schema.providerCallAttempts.status, "reserved"),
      ne(schema.providerCallAttempts.ownerEpoch, options.ownerEpoch),
    )).returning({ id: schema.providerCallAttempts.id });
    if (indeterminateAttempts.length > 0) {
      fireAndForgetAsyncJob("provider_evidence_outbox", indeterminateAttempts[0]!.id, {
        delaySeconds: 2,
      });
    }

    const allocated = (await tx.update(schema.providerLogicalCalls).set({
      nextAttemptOrdinal: sql`${schema.providerLogicalCalls.nextAttemptOrdinal} + 1`,
      updatedAt: now,
    }).where(eq(schema.providerLogicalCalls.id, callId)).returning({
      nextAttemptOrdinal: schema.providerLogicalCalls.nextAttemptOrdinal,
    }))[0];
    if (!allocated) throw new Error("Provider logical call ordinal allocation failed");
    return allocated.nextAttemptOrdinal - 1;
  });
}

/** Reuse an explicit recovery generation (retrospective or provider resume) for child retries. */
async function contextRecoveryAt(tx: Parameters<Parameters<DrizzleDB["transaction"]>[0]>[0],
  options: CreateApiProviderExecutionHooksOptions, coordinate: ProviderLogicalCallCoordinate): Promise<string | undefined> {
  const [game] = await tx.select({ config: schema.games.config }).from(schema.games).where(eq(schema.games.id, options.gameId));
  if (!game) return undefined;
  const parsed = JSON.parse(game.config) as {
    retrospectiveResume?: { logicalCallId?: string | null; resumedAt?: string };
    providerResume?: { logicalCallId?: string | null; resumedAt?: string };
  };
  const actionCallId = logicalCallId(providerActionCoordinate(coordinate), options);
  const directCallId = logicalCallId(coordinate, options);
  const candidates: string[] = [];
  if (coordinate.action === "retrospective-statement"
    && parsed.retrospectiveResume?.logicalCallId === actionCallId
    && typeof parsed.retrospectiveResume.resumedAt === "string") {
    candidates.push(parsed.retrospectiveResume.resumedAt);
  }
  if (parsed.providerResume
    && typeof parsed.providerResume.resumedAt === "string"
    && (!parsed.providerResume.logicalCallId
      || parsed.providerResume.logicalCallId === actionCallId
      || parsed.providerResume.logicalCallId === directCallId)) {
    candidates.push(parsed.providerResume.resumedAt);
  }
  if (candidates.length === 0) return undefined;
  return candidates.sort().at(-1);
}

/** Dispatch hasn't been invoked. Keep the allocated ordinal, release only our untouched reservation. */
async function releaseUndispatched(db: DrizzleDB, options: CreateApiProviderExecutionHooksOptions, intent: ProviderAttemptIntent) {
  assertCoordinate(intent, options);
  const attempts = schema.providerCallAttempts;
  const id = attemptJournalId(logicalCallId(intent.coordinate, options), intent.attemptOrdinal);
  const [released] = await db.delete(attempts).where(and(
    eq(attempts.id, id), eq(attempts.ownerEpoch, options.ownerEpoch), eq(attempts.status, "reserved"),
    eq(attempts.transportAttemptId, intent.attemptId), eq(attempts.reservationHash, reservationHash(intent)),
  )).returning({ id: attempts.id });
  if (!released) throw new Error("Undispatched provider reservation changed during cancellation");
}

function consumesAttempt(row: { status: string; outcome: string | null }, puzzler: boolean): boolean {
  return (puzzler && row.status === "indeterminate") || (row.outcome !== null && !isProviderAvailabilityFailure(row.outcome));
}

async function reserveAttempt(
  db: DrizzleDB,
  options: CreateApiProviderExecutionHooksOptions,
  intent: ProviderAttemptIntent,
): Promise<void> {
  assertCoordinate(intent, options);
  const callId = logicalCallId(intent.coordinate, options);
  const attemptId = attemptJournalId(callId, intent.attemptOrdinal);
  const now = new Date().toISOString();

  await db.transaction(async (tx) => {
    await assertActiveOwner(tx, options);
    await assertDurableTurnSubcall(tx, options, intent.coordinate, "dispatch");
    const semantic = providerActionCoordinate(intent.coordinate).semantic;
    if (semantic.kind === "puzzler_action" && intent.coordinate.semantic.kind === "puzzler_action") {
      const calls = schema.providerLogicalCalls;
      const attempts = schema.providerCallAttempts;
      const previous = await tx.select({ status: attempts.status, outcome: attempts.outcomeKind }).from(attempts).innerJoin(calls, eq(calls.id, attempts.logicalCallId))
        .where(and(eq(attempts.gameId, options.gameId), inArray(attempts.status, ["terminal", "indeterminate"]),
          sql`${calls.semanticCoordinate}->>'kind' = 'puzzler_action'`, sql`${calls.semanticCoordinate}->>'slot' = ${semantic.slot}`));
      // Lost or cancelled dispatches spend an attempt even when no provider usage was returned.
      const spent = previous.filter(row => row.status === "indeterminate" || row.outcome === "cancellation" || consumesPuzzlerCorrection(row.outcome));
      if (spent.length >= PUZZLER_OUTPUT_ATTEMPTS) {
        throw new ProviderJournalEntryExhaustedError(intent.preparedRequest.catalogId!);
      }
    }
    if (intent.context || intent.coordinate.semantic.kind === "context_compaction") {
      const identity = intent.context;
      const limit = identity?.maxAttempts ?? 2;
      const maxLengthRepair = identity?.maxLengthRepairAttempts ?? 0;
      if (!Number.isSafeInteger(limit) || limit < 1
        || !Number.isSafeInteger(maxLengthRepair) || maxLengthRepair < 0 || maxLengthRepair > 3
        || (identity && (
        !/^sha256:[a-f0-9]{64}$/.test(identity.sourceHash) || !Number.isSafeInteger(identity.revision) || identity.revision < 0 || identity.revision > 3
      ))) throw new Error("Invalid context attempt policy");
      const recoveredAt = await contextRecoveryAt(tx, options, intent.coordinate);
      const previous = await tx.select({ attemptOrdinal: schema.providerCallAttempts.attemptOrdinal,
        startedAt: schema.providerCallAttempts.startedAt, sourceHash: schema.providerCallAttempts.contextSourceHash,
        revision: schema.providerCallAttempts.contextRevision, outcome: schema.providerCallAttempts.outcomeKind, status: schema.providerCallAttempts.status,
        disposition: schema.providerCallAttempts.disposition, catalogId: schema.providerCallAttempts.catalogId }).from(schema.providerCallAttempts)
        .where(eq(schema.providerCallAttempts.logicalCallId, callId));
      if (identity && previous.some(row => row.sourceHash && row.sourceHash !== identity.sourceHash)) throw new Error("Context source identity conflict");
      const matching = previous
        .filter(row => consumesAttempt(row, semantic.kind === "puzzler_action")
          && (!recoveredAt || row.startedAt >= recoveredAt) && row.catalogId === intent.preparedRequest.catalogId && (row.revision ?? 0) === (identity?.revision ?? 0))
        .sort((a, b) => a.attemptOrdinal - b.attemptOrdinal);
      const latest = matching.at(-1);
      const lengthRepairPending = latest?.outcome === "malformed_output" && latest.disposition === "retry_scheduled";
      const lengthRepairBonus = lengthRepairPending && maxLengthRepair > 0
        ? Math.min(maxLengthRepair, matching.filter(row => row.outcome === "malformed_output" && row.disposition === "retry_scheduled").length)
        : 0;
      if (matching.length >= limit + lengthRepairBonus || matching.some(row => row.outcome === "context_overflow")) {
        throw new ProviderJournalEntryExhaustedError(intent.preparedRequest.catalogId!);
      }
    } else if (semantic.kind === "puzzler_action") {
      // Even an opening context with no history has a durable output retry ceiling.
      const limit = PUZZLER_OUTPUT_ATTEMPTS;
      const previous = await tx.select({ status: schema.providerCallAttempts.status, outcome: schema.providerCallAttempts.outcomeKind }).from(schema.providerCallAttempts)
        .where(and(eq(schema.providerCallAttempts.logicalCallId, callId), eq(schema.providerCallAttempts.catalogId, intent.preparedRequest.catalogId!)));
      if (previous.filter(row => consumesAttempt(row, true)).length >= limit) {
        throw new ProviderJournalEntryExhaustedError(intent.preparedRequest.catalogId!);
      }
    } else if (intent.coordinate.action === "retrospective-statement") {
      const [game] = await tx.select({ config: schema.games.config, gameKind: schema.games.gameKind }).from(schema.games).where(eq(schema.games.id, options.gameId));
      if (!game || game.gameKind === "puzzler" || !intent.preparedRequest.catalogId) throw new Error("Retrospective dispatch requires its supported game and sealed model identity");
      const resume = (JSON.parse(game.config) as { retrospectiveResume?: { logicalCallId?: string | null; retryAfterAttemptOrdinal?: number } }).retrospectiveResume;
      const floor = resume?.logicalCallId === callId ? resume.retryAfterAttemptOrdinal ?? 0 : 0;
      const previous = await tx.select({ ordinal: schema.providerCallAttempts.attemptOrdinal, outcome: schema.providerCallAttempts.outcomeKind, disposition: schema.providerCallAttempts.disposition })
        .from(schema.providerCallAttempts).where(and(eq(schema.providerCallAttempts.logicalCallId, callId), eq(schema.providerCallAttempts.catalogId, intent.preparedRequest.catalogId)));
      const policyAttempts = previous.filter(attempt => attempt.ordinal > floor && attempt.outcome !== null && !isProviderAvailabilityFailure(attempt.outcome));
      if (policyAttempts.length >= retrospectiveAttemptsPerModel(game.gameKind) || policyAttempts.some(attempt => attempt.disposition === "exhausted")) {
        throw new ProviderJournalEntryExhaustedError(intent.preparedRequest.catalogId);
      }
    }
    const fallbackBudgetKey = await assertProviderDispatchPolicy(tx, options, intent);
    const existingCall = (await loadPayloads(tx.select(logicalCallColumns).from(schema.providerLogicalCalls)
      .where(eq(schema.providerLogicalCalls.id, callId))))[0];
    if (!existingCall) {
      throw new Error("Provider attempt ordinal was not allocated");
    }
    if (intent.attemptOrdinal >= existingCall.nextAttemptOrdinal) {
      throw new Error("Provider attempt ordinal was not durably allocated");
    }
    if (stableJson(logicalCallIdentityFromRow(existingCall))
      !== stableJson(logicalCallIdentity(intent.coordinate, options.gameId))) {
      throw new Error("Provider attempt coordinate conflicts with its logical call identity");
    }

    const inserted = await tx.insert(schema.providerCallAttempts).values({
      id: attemptId,
      logicalCallId: callId,
      gameId: options.gameId,
      ownerEpoch: options.ownerEpoch,
      authorityKind: options.episodeLease ? "episode_copy" : "game",
      attemptOrdinal: intent.attemptOrdinal,
      transportAttemptId: intent.attemptId,
      reservationHash: reservationHash(intent),
      fallbackBudgetKey,
      rateCard: modelRateCard(intent.preparedRequest.catalogId ?? `${intent.preparedRequest.providerProfileId}:${intent.preparedRequest.model}`, typeof intent.preparedRequest.body === "object" && intent.preparedRequest.body && "service_tier" in intent.preparedRequest.body ? String(intent.preparedRequest.body.service_tier) : "default"),
      contextSourceHash: intent.context?.sourceHash,
      contextRevision: intent.context?.revision,
      transport: intent.preparedRequest.transport,
      providerProfileId: intent.preparedRequest.providerProfileId,
      catalogId: intent.preparedRequest.catalogId,
      modelName: intent.preparedRequest.model,
      startedAt: intent.startedAt,
      updatedAt: now,
    }).onConflictDoNothing({ target: schema.providerCallAttempts.id })
      .returning({ id: schema.providerCallAttempts.id });
    if (inserted.length === 0) {
      throw new Error(`Provider attempt ${attemptId} is already reserved`);
    }
  });
}

async function readAcceptedResult(
  db: DrizzleDB,
  options: CreateApiProviderExecutionHooksOptions,
  coordinate: ProviderLogicalCallCoordinate,
): Promise<{
  attemptId: string;
  attemptOrdinal: number;
  catalogId: string;
  value: unknown;
} | undefined> {
  assertCoordinate({ coordinate }, options);
  const callId = logicalCallId(coordinate, options);
  return db.transaction(async (tx) => {
    await assertActiveOwner(tx, options);
    await assertDurableTurnSubcall(tx, options, coordinate, "replay");
    const call = (await loadPayloads(tx.select(logicalCallColumns).from(schema.providerLogicalCalls)
      .where(eq(schema.providerLogicalCalls.id, callId))))[0];
    if (!call?.acceptedAttemptId) return undefined;
    if (
      call.acceptedCatalogId == null
      || call.acceptedValue === undefined
      || call.acceptedValueSha256 == null
      || call.acceptedAt == null
    ) {
      throw new Error("Accepted provider result is incomplete");
    }
    if (call.acceptedValueSha256 !== sha256StableJson(call.acceptedValue)) {
      throw new Error("Accepted provider result failed its integrity check");
    }
    const attempt = (await tx.select({
      id: schema.providerCallAttempts.id,
      attemptOrdinal: schema.providerCallAttempts.attemptOrdinal,
      status: schema.providerCallAttempts.status,
      disposition: schema.providerCallAttempts.disposition,
      outcomeKind: schema.providerCallAttempts.outcomeKind,
    }).from(schema.providerCallAttempts).where(and(
      eq(schema.providerCallAttempts.id, call.acceptedAttemptId),
      eq(schema.providerCallAttempts.logicalCallId, callId),
    )))[0];
    if (
      !attempt
      || attempt.status !== "terminal"
      || attempt.disposition !== "accepted"
      || attempt.outcomeKind !== "usable"
    ) {
      throw new Error("Accepted provider result has no matching terminal attempt");
    }
    return {
      attemptId: attempt.id,
      attemptOrdinal: attempt.attemptOrdinal,
      catalogId: call.acceptedCatalogId,
      value: call.acceptedValue,
    };
  });
}

function lengthFeedbackFromEvidence(body: string): import("@influence/engine").LengthFeedback | undefined {
  let parsed: unknown;
  try { parsed = JSON.parse(body); } catch { throw new Error("Provider attempt evidence is not valid JSON"); }
  if (!parsed || typeof parsed !== "object" || !("attempt" in parsed)) throw new Error("Provider attempt evidence is incomplete");
  const attempt = (parsed as { attempt: Record<string, unknown> }).attempt;
  const feedback = attempt.lengthFeedback;
  if (!feedback || typeof feedback !== "object") return undefined;
  const value = feedback as Record<string, unknown>;
  if (typeof value.draft !== "string" || typeof value.field !== "string" || typeof value.measured !== "number"
    || typeof value.allowed !== "number" || typeof value.overage !== "number"
    || !["utf8_bytes", "utf16_code_units", "unicode_code_points"].includes(String(value.unit))) {
    throw new Error("Provider attempt length feedback is invalid");
  }
  return value as unknown as import("@influence/engine").LengthFeedback;
}

async function readLengthFeedback(
  db: DrizzleDB,
  options: CreateApiProviderExecutionHooksOptions,
  coordinate: ProviderLogicalCallCoordinate,
): Promise<import("@influence/engine").LengthFeedback | undefined> {
  assertCoordinate({ coordinate }, options);
  const callId = logicalCallId(coordinate, options);
  const rows = await db.transaction(async tx => {
    await assertActiveOwner(tx, options);
    await assertDurableTurnSubcall(tx, options, coordinate, "dispatch");
    const attempts = await tx.select({ id: schema.providerCallAttempts.id, evidenceManifestId: schema.providerCallAttempts.evidenceManifestId,
      startedAt: schema.providerCallAttempts.startedAt, attemptOrdinal: schema.providerCallAttempts.attemptOrdinal })
      .from(schema.providerCallAttempts).where(and(eq(schema.providerCallAttempts.logicalCallId, callId), eq(schema.providerCallAttempts.outcomeKind, "malformed_output")))
      .orderBy(sql`${schema.providerCallAttempts.startedAt} DESC`, sql`${schema.providerCallAttempts.attemptOrdinal} DESC`);
    return attempts;
  });
  for (const attempt of rows) {
    const [pending] = await loadPayloads(db.select().from(schema.providerAttemptEvidenceOutbox)
      .where(eq(schema.providerAttemptEvidenceOutbox.attemptId, attempt.id)).limit(1));
    if (pending?.body) {
      const feedback = lengthFeedbackFromEvidence(pending.body);
      if (feedback) return feedback;
      continue;
    }
    if (!attempt.evidenceManifestId) continue;
    const [manifest] = await db.select({ bucket: schema.gameEvidenceManifests.storageBucket, key: schema.gameEvidenceManifests.storageKey,
      redactionStatus: schema.gameEvidenceManifests.redactionStatus, metadata: schema.gameEvidenceManifests.metadata }).from(schema.gameEvidenceManifests)
      .where(eq(schema.gameEvidenceManifests.id, attempt.evidenceManifestId));
    if (!manifest || manifest.redactionStatus !== "active" || !manifest.bucket || !manifest.key) continue;
    const object = await (options.evidenceStorage ?? createPrivateTraceStorageAdapter()).getObject({ bucket: manifest.bucket, key: manifest.key });
    const body = object.body ?? (object.bodyBytes ? new TextDecoder("utf-8", { fatal: true }).decode(object.bodyBytes) : undefined);
    if (body) {
      const expectedHash = manifest.metadata.sha256;
      const actualHash = `sha256:${createHash("sha256").update(body).digest("hex")}`;
      if (typeof expectedHash !== "string" || expectedHash !== actualHash
        || typeof manifest.metadata.byteLength !== "number" || Buffer.byteLength(body, "utf8") !== manifest.metadata.byteLength) {
        throw new Error("Provider attempt evidence failed its integrity check");
      }
      const feedback = lengthFeedbackFromEvidence(body);
      if (feedback) return feedback;
    }
  }
  return undefined;
}

async function captureResponse(
  db: DrizzleDB, options: CreateApiProviderExecutionHooksOptions, capture: ProviderCapturedResponse,
): Promise<void> {
  assertCoordinate(capture.record, options);
  const callId = logicalCallId(capture.record.coordinate, options);
  const id = attemptJournalId(callId, capture.record.attemptOrdinal);
  const captureHash = sha256StableJson(capture);
  const reference = await storeJson(capture);
  const saved = await db.transaction(async tx => {
    const [existing] = await loadPayloads(tx.select().from(schema.providerCallAttempts).where(eq(schema.providerCallAttempts.id, id)).for("update"));
    if (!existing || existing.ownerEpoch !== options.ownerEpoch || existing.reservationHash !== reservationHash(capture.record)) throw new Error("Provider response does not match its reserved dispatch");
    if (existing.responseCaptureHash !== null) {
      if (existing.responseCaptureHash !== captureHash) throw new Error("Provider response capture is immutable");
      return existing;
    }
    if (existing.status !== "reserved" && existing.status !== "indeterminate") throw new Error("Provider attempt cannot capture another response");
    const [updated] = await loadPayloads(tx.update(schema.providerCallAttempts).set({
      status: "response_captured", responseCapture: reference, responseCaptureHash: captureHash,
      responseCapturedAt: new Date().toISOString(), completedAt: capture.record.completedAt,
      latencyMs: capture.record.latencyMs, accounting: capture.record.accounting, providerRequestId: capture.record.requestId,
      spendProjectionState: "pending", updatedAt: new Date().toISOString(),
    }).where(eq(schema.providerCallAttempts.id, id)).returning());
    return updated!;
  });
  const [call] = await loadPayloads(db.select(logicalCallColumns).from(schema.providerLogicalCalls).where(eq(schema.providerLogicalCalls.id, callId)));
  if (!call || !await projectAttemptSpend(db, saved, call, options.projectSpend ?? defaultProjectSpend)) throw new Error("Captured provider response spend could not be persisted");
}

async function readPendingValidation(
  db: DrizzleDB, options: CreateApiProviderExecutionHooksOptions, coordinate: ProviderLogicalCallCoordinate,
): Promise<ProviderPendingValidation | undefined> {
  assertCoordinate({ coordinate }, options);
  return db.transaction(async tx => {
    await assertActiveOwner(tx, options);
    await assertDurableTurnSubcall(tx, options, coordinate, "replay");
    const rows = await loadPayloads(tx.select().from(schema.providerCallAttempts).where(and(
      eq(schema.providerCallAttempts.logicalCallId, logicalCallId(coordinate, options)),
      inArray(schema.providerCallAttempts.status, ["response_captured", "pending_validation"]),
    )).for("update"));
    if (!rows.length) return undefined;
    if (rows.length !== 1) throw new Error("Multiple captured responses require operator inspection before validation");
    const row = rows[0]!;
    const capture = row.responseCapture;
    if (!capture || row.responseCaptureHash !== sha256StableJson(capture) || row.reservationHash !== reservationHash(capture.record)
      || stableJson(logicalCallIdentity(capture.record.coordinate, options.gameId)) !== stableJson(logicalCallIdentity(coordinate, options.gameId))) throw new Error("Captured provider response failed integrity validation");
    if (row.decodedCandidate !== null && row.candidateHash !== sha256StableJson(row.decodedCandidate)) throw new Error("Captured provider candidate failed integrity validation");
    const claimId = randomUUID();
    await tx.update(schema.providerCallAttempts).set({ validationClaimId: claimId, validationOwnerEpoch: options.ownerEpoch, updatedAt: new Date().toISOString() }).where(eq(schema.providerCallAttempts.id, row.id));
    return { capture, ...(row.decodedCandidate !== null && { candidate: row.decodedCandidate }), claimId, ownerEpoch: options.ownerEpoch };
  });
}

async function captureCandidate(
  db: DrizzleDB, options: CreateApiProviderExecutionHooksOptions, pending: ProviderPendingValidation, candidate: ProviderCandidateValidation<unknown>,
): Promise<void> {
  const record = pending.capture.record;
  const reference = await storeJson(candidate);
  const hash = sha256StableJson(candidate);
  await db.transaction(async tx => {
    await assertActiveOwner(tx, options);
    await assertDurableTurnSubcall(tx, options, { ...record.coordinate, ownerEpoch: options.ownerEpoch }, "replay");
    const id = attemptJournalId(logicalCallId(record.coordinate, options), record.attemptOrdinal);
    const [row] = await tx.select().from(schema.providerCallAttempts).where(eq(schema.providerCallAttempts.id, id)).for("update");
    if (!row || !["response_captured", "pending_validation"].includes(row.status)
      || row.validationClaimId !== pending.claimId || row.validationOwnerEpoch !== options.ownerEpoch
      || row.responseCaptureHash !== sha256StableJson(pending.capture)) throw new Error("Provider validation claim lost");
    if (row.candidateHash !== null && row.candidateHash !== hash) throw new Error("Captured provider candidate is immutable");
    await tx.update(schema.providerCallAttempts).set({ status: "pending_validation", decodedCandidate: reference, candidateHash: hash, updatedAt: new Date().toISOString() }).where(eq(schema.providerCallAttempts.id, id));
  });
}

async function terminalizeAttempt(
  db: DrizzleDB,
  options: CreateApiProviderExecutionHooksOptions,
  record: ProviderAttemptRecord,
): Promise<{
  attempt: AttemptRow;
  logicalCall: LogicalCallRow;
  circuit?: { scopeKey: string; revision: number; haltManifest: boolean };
}> {
  assertCoordinate({ coordinate: record.validationClaim ? { ...record.coordinate, ownerEpoch: record.validationClaim.ownerEpoch } : record.coordinate }, options);
  const callId = logicalCallId(record.coordinate, options);
  const attemptId = attemptJournalId(callId, record.attemptOrdinal);
  const hash = terminalHash(record);
  if (record.outcome.kind === "usable" && record.acceptedValue === undefined) {
    throw new Error("Usable provider attempt lacks its accepted value");
  }
  if (record.outcome.kind !== "usable" && (record.acceptedValue !== undefined || record.audioDelivery !== undefined)) {
    throw new Error("Failed provider attempt cannot carry an accepted value");
  }

  // Accepted thinking is also stored separately for replay. Retain the complete
  // sanitized response here so successful native reasoning and 429 evidence are
  // not discarded. The private bucket/outbox path owns these immutable bodies.
  const evidenceState = "pending";
  const preparedEvidence = prepareProviderAttemptEvidence({
          gameId: options.gameId,
          ownerEpoch: record.coordinate.ownerEpoch ?? options.ownerEpoch,
          logicalCallId: callId,
          attemptJournalId: attemptId,
          record,
        });
  return db.transaction(async (tx) => {
    await assertActiveOwner(tx, options);
    if (record.validationClaim) await assertDurableTurnSubcall(tx, options, { ...record.coordinate, ownerEpoch: options.ownerEpoch }, "replay");
    await tx.execute(sql`
      SELECT id
      FROM provider_call_attempts
      WHERE id = ${attemptId}
      FOR UPDATE
    `);
    const existing = (await loadPayloads(tx.select({
      attempt: schema.providerCallAttempts,
      logicalCall: logicalCallColumns,
    }).from(schema.providerCallAttempts).innerJoin(
      schema.providerLogicalCalls,
      eq(schema.providerCallAttempts.logicalCallId, schema.providerLogicalCalls.id),
    ).where(eq(schema.providerCallAttempts.id, attemptId))))[0];
    if (!existing) throw new Error("Provider attempt was not reserved");
    const claimed = record.validationClaim;
    if (claimed ? existing.attempt.validationClaimId !== claimed.id || existing.attempt.validationOwnerEpoch !== options.ownerEpoch
      || existing.attempt.candidateHash !== claimed.candidateHash : existing.attempt.ownerEpoch !== options.ownerEpoch) {
      throw new Error("Provider attempt belongs to a stale owner epoch");
    }
    if (existing.attempt.status === "terminal") {
      if (existing.attempt.terminalHash !== hash) {
        throw new Error("Provider attempt terminal facts conflict with the journal");
      }
      const circuit = await getProviderCircuitForOutcomeInTransaction(tx, {
        providerProfileId: record.preparedRequest.providerProfileId,
        catalogId: record.preparedRequest.catalogId ?? null,
        outcome: record.outcome,
        flexCapacity: isFlexCapacityFailure(record),
      });
      return { ...existing, ...(circuit && { circuit }) };
    }
    if (existing.attempt.status !== (claimed ? "pending_validation" : "reserved")) {
      throw new Error("Provider attempt lost ownership before terminalization");
    }
    if (existing.attempt.reservationHash !== reservationHash(record)) {
      throw new Error("Provider attempt terminal facts do not match its reservation");
    }
    if (
      record.outcome.kind === "usable"
      && existing.logicalCall.acceptedAttemptId
      && existing.logicalCall.acceptedAttemptId !== attemptId
    ) {
      throw new Error("Provider logical call already accepted another attempt");
    }

    const rows = await loadPayloads(tx.update(schema.providerCallAttempts).set({
      terminalHash: hash,
      status: "terminal",
      completedAt: record.completedAt,
      latencyMs: record.latencyMs,
      outcomeKind: record.outcome.kind,
      outcomeMessage: record.outcome.kind === "usable" ? null : record.outcome.message,
      retryable: record.outcome.kind === "usable" ? false : record.outcome.retryable,
      disposition: record.disposition,
      providerRequestId: record.requestId,
      accounting: record.accounting,
      evidenceState,
      spendProjectionState: "pending",
      spendProjectionError: null,
      updatedAt: record.completedAt,
    }).where(and(
      eq(schema.providerCallAttempts.id, attemptId),
      eq(schema.providerCallAttempts.status, claimed ? "pending_validation" : "reserved"),
      claimed ? eq(schema.providerCallAttempts.validationClaimId, claimed.id) : eq(schema.providerCallAttempts.ownerEpoch, options.ownerEpoch),
    )).returning());
    if (rows.length === 0) {
      throw new Error("Provider attempt terminal update lost its active reservation");
    }

    if (preparedEvidence) {
      const outboxValues = await storeFields({
        attemptId,
        logicalCallId: callId,
        gameId: options.gameId,
        ownerEpoch: options.ownerEpoch,
        authorityKind: options.episodeLease ? "episode_copy" : "game",
        body: preparedEvidence.body,
        bodySha256: preparedEvidence.bodySha256,
        byteLength: preparedEvidence.byteLength,
        storageKey: preparedEvidence.storageKey,
        manifestId: preparedEvidence.manifestId,
        manifestMetadata: preparedEvidence.metadata as unknown as Record<string, unknown>,
        updatedAt: record.completedAt,
      }, {"body":"text-gzip"});
      await tx.insert(schema.providerAttemptEvidenceOutbox)
        .values(outboxValues)
        .onConflictDoUpdate({
          target: schema.providerAttemptEvidenceOutbox.attemptId,
          set: {
            body: outboxValues.body,
            bodySha256: outboxValues.bodySha256,
            byteLength: outboxValues.byteLength,
            storageKey: outboxValues.storageKey,
            manifestId: outboxValues.manifestId,
            manifestMetadata: outboxValues.manifestMetadata,
            updatedAt: outboxValues.updatedAt,
          },
        });
      fireAndForgetAsyncJob("provider_evidence_outbox", attemptId, { delaySeconds: 2 });
    }

    if (record.outcome.kind === "usable") {
      const acceptedCatalogId = record.preparedRequest.catalogId
        ?? `${record.preparedRequest.providerProfileId}:${record.preparedRequest.model}`;
      const accepted = await loadPayloads(tx.update(schema.providerLogicalCalls).set({
        acceptedAttemptId: attemptId,
        acceptedCatalogId,
        acceptedValue: await storeJson(record.acceptedValue),
        acceptedValueSha256: sha256StableJson(record.acceptedValue),
        audioDelivery: record.audioDelivery ? await storeJson(record.audioDelivery) : null,
        acceptedAt: record.completedAt,
        rateLimitOutcome: sql`CASE
          WHEN ${schema.providerLogicalCalls.rateLimitCount} > 0
            AND ${schema.providerLogicalCalls.rateLimitOutcome} = 'pending'
          THEN 'recovered'
          ELSE ${schema.providerLogicalCalls.rateLimitOutcome}
        END`,
        updatedAt: record.completedAt,
      }).where(and(
        eq(schema.providerLogicalCalls.id, callId),
        sql`(${schema.providerLogicalCalls.acceptedAttemptId} IS NULL OR ${schema.providerLogicalCalls.acceptedAttemptId} = ${attemptId})`,
      )).returning(logicalCallColumns));
      if (accepted.length === 0) {
        throw new Error("Provider logical call acceptance fence rejected the attempt");
      }
    } else if (record.outcome.kind === "rate_limit") {
      await tx.update(schema.providerLogicalCalls).set({
        rateLimitCount: sql`${schema.providerLogicalCalls.rateLimitCount} + 1`,
        rateLimitOutcome: record.disposition === "exhausted" ? "exhausted" : "pending",
        rateLimitTerminalReason: record.disposition === "exhausted" ? record.outcome.message : null,
        updatedAt: record.completedAt,
      }).where(eq(schema.providerLogicalCalls.id, callId));
    } else {
      await tx.update(schema.providerLogicalCalls).set({
        rateLimitOutcome: sql`CASE
          WHEN ${schema.providerLogicalCalls.rateLimitCount} > 0
            AND ${schema.providerLogicalCalls.rateLimitOutcome} = 'pending'
            AND ${record.disposition} = 'exhausted'
          THEN 'exhausted'
          ELSE ${schema.providerLogicalCalls.rateLimitOutcome}
        END`,
        rateLimitTerminalReason: sql`CASE
          WHEN ${schema.providerLogicalCalls.rateLimitCount} > 0
            AND ${schema.providerLogicalCalls.rateLimitOutcome} = 'pending'
            AND ${record.disposition} = 'exhausted'
          THEN ${record.outcome.message}
          ELSE ${schema.providerLogicalCalls.rateLimitTerminalReason}
        END`,
        updatedAt: record.completedAt,
      }).where(eq(schema.providerLogicalCalls.id, callId));
    }
    const logicalCall = (await loadPayloads(tx.select(logicalCallColumns).from(schema.providerLogicalCalls)
      .where(eq(schema.providerLogicalCalls.id, callId))))[0];
    if (!logicalCall) throw new Error("Provider logical call disappeared during terminalization");
    const health = await recordProviderHealthOutcomeInTransaction(tx, {
      attemptId,
      providerProfileId: record.preparedRequest.providerProfileId,
      catalogId: record.preparedRequest.catalogId ?? null,
      outcome: record.outcome,
      flexCapacity: isFlexCapacityFailure(record),
    });
    return { attempt: rows[0]!, logicalCall, ...health };
  });
}

async function checkpointAttempt(
  db: DrizzleDB,
  options: CreateApiProviderExecutionHooksOptions,
  checkpoint: ProviderAttemptCheckpoint,
): Promise<void> {
  assertCoordinate(checkpoint, options);
  const callId = logicalCallId(checkpoint.coordinate, options);
  const attemptId = attemptJournalId(callId, checkpoint.attemptOrdinal);
  const latestExchange = checkpoint.rawExchanges.at(-1);
  const startedAtMs = Date.parse(checkpoint.startedAt);
  const updatedAtMs = Date.parse(checkpoint.updatedAt);
  const checkpointRecord: ProviderAttemptRecord = {
    coordinate: checkpoint.coordinate,
    ...(checkpoint.context && { context: checkpoint.context }),
    attemptOrdinal: checkpoint.attemptOrdinal,
    attemptId: checkpoint.attemptId,
    preparedRequest: checkpoint.preparedRequest,
    startedAt: checkpoint.startedAt,
    completedAt: checkpoint.updatedAt,
    latencyMs:
      Number.isFinite(startedAtMs) && Number.isFinite(updatedAtMs)
        ? Math.max(0, Math.round(updatedAtMs - startedAtMs))
        : 0,
    outcome: {
      kind: "transport_timeout",
      message: `Checkpointed after tool round ${checkpoint.round}; continuation pending`,
      retryable: true,
    },
    disposition: "retry_scheduled",
    ...(checkpoint.accounting && { accounting: checkpoint.accounting }),
    ...(checkpoint.requestId && { requestId: checkpoint.requestId }),
    rawRequest: latestExchange?.request ?? checkpoint.preparedRequest,
    ...(latestExchange?.response && { rawResponse: latestExchange.response }),
    ...(checkpoint.rawExchanges.length > 0 && { rawExchanges: checkpoint.rawExchanges }),
  };
  const preparedEvidence = prepareProviderAttemptEvidence({
    gameId: options.gameId,
    ownerEpoch: options.ownerEpoch,
    logicalCallId: callId,
    attemptJournalId: attemptId,
    record: checkpointRecord,
  });
  const outboxValues = await storeFields({
    attemptId,
    logicalCallId: callId,
    gameId: options.gameId,
    ownerEpoch: options.ownerEpoch,
    authorityKind: options.episodeLease ? "episode_copy" : "game",
    body: preparedEvidence.body,
    bodySha256: preparedEvidence.bodySha256,
    byteLength: preparedEvidence.byteLength,
    storageKey: preparedEvidence.storageKey,
    manifestId: preparedEvidence.manifestId,
    manifestMetadata: preparedEvidence.metadata as unknown as Record<string, unknown>,
    updatedAt: checkpoint.updatedAt,
  }, {"body":"text-gzip"});

  await db.transaction(async (tx) => {
    await assertActiveOwner(tx, options);
    const updated = await tx.update(schema.providerCallAttempts).set({
      accounting: checkpoint.accounting ?? null,
      providerRequestId: checkpoint.requestId ?? null,
      updatedAt: checkpoint.updatedAt,
    }).where(and(
      eq(schema.providerCallAttempts.id, attemptId),
      eq(schema.providerCallAttempts.status, "reserved"),
      eq(schema.providerCallAttempts.ownerEpoch, options.ownerEpoch),
    )).returning({ id: schema.providerCallAttempts.id });
    if (updated.length === 0) {
      throw new Error("Provider attempt checkpoint lost its active reservation");
    }
    await tx.insert(schema.providerAttemptEvidenceOutbox)
      .values(outboxValues)
      .onConflictDoUpdate({
        target: schema.providerAttemptEvidenceOutbox.attemptId,
        set: {
          body: outboxValues.body,
          bodySha256: outboxValues.bodySha256,
          byteLength: outboxValues.byteLength,
          storageKey: outboxValues.storageKey,
          manifestId: outboxValues.manifestId,
          manifestMetadata: outboxValues.manifestMetadata,
          updatedAt: outboxValues.updatedAt,
        },
      });
  });
}

async function defaultProjectSpend(
  db: DrizzleDB,
  attempt: AttemptRow,
  logicalCall: LogicalCallRow,
): Promise<unknown> {
  if (attempt.status === "indeterminate") {
    if (!attempt.indeterminateAt || !attempt.indeterminateReason) {
      throw new Error("Indeterminate provider attempt lacks recovery facts");
    }
    return recordProviderSpendForAttempt(db, {
      id: attempt.id,
      logicalCallId: attempt.logicalCallId,
      gameId: attempt.gameId,
      ownerEpoch: attempt.gameOwnerEpoch,
      attemptOrdinal: attempt.attemptOrdinal,
      actorId: logicalCall.actorId,
      actorName: logicalCall.actorName,
      actorRole: logicalCall.actorRole,
      action: logicalCall.action,
      phase: logicalCall.phase,
      round: logicalCall.round,
      transport: attempt.transport,
      providerProfileId: attempt.providerProfileId,
      catalogId: attempt.catalogId,
      modelName: attempt.modelName,
    rateCard: attempt.rateCard,
      completedAt: attempt.indeterminateAt,
      outcomeKind: "indeterminate",
      attemptStatus: "indeterminate",
      indeterminateReason: attempt.indeterminateReason,
      ...(attempt.providerRequestId !== null && {
        providerRequestId: attempt.providerRequestId,
      }),
      ...(attempt.accounting !== null && {
        accounting: attempt.accounting,
      }),
    });
  }
  const captured = attempt.status === "response_captured" || attempt.status === "pending_validation";
  if ((!captured && attempt.status !== "terminal") || !attempt.completedAt || attempt.latencyMs == null || (!captured && !attempt.outcomeKind)) {
    throw new Error("Provider attempt is not terminal");
  }
  return recordProviderSpendForAttempt(db, {
    id: attempt.id,
    logicalCallId: attempt.logicalCallId,
    gameId: attempt.gameId,
    ownerEpoch: attempt.gameOwnerEpoch,
    attemptOrdinal: attempt.attemptOrdinal,
    actorId: logicalCall.actorId,
    actorName: logicalCall.actorName,
    actorRole: logicalCall.actorRole,
    action: logicalCall.action,
    phase: logicalCall.phase,
    round: logicalCall.round,
    transport: attempt.transport,
    providerProfileId: attempt.providerProfileId,
    catalogId: attempt.catalogId,
    modelName: attempt.modelName,
    rateCard: attempt.rateCard,
    completedAt: attempt.completedAt,
    latencyMs: attempt.latencyMs,
    outcomeKind: captured ? "response_captured" : attempt.outcomeKind!,
    attemptStatus: captured ? "response_captured" : "terminal",
    providerRequestId: attempt.providerRequestId,
    accounting: attempt.accounting,
  });
}

async function projectAttemptSpend(
  db: DrizzleDB,
  attempt: AttemptRow,
  logicalCall: LogicalCallRow,
  projector = defaultProjectSpend,
): Promise<boolean> {
  try {
    await projector(db, attempt, logicalCall);
    await db.update(schema.providerCallAttempts).set({
      spendProjectionState: "projected",
      spendProjectionError: null,
      updatedAt: new Date().toISOString(),
    }).where(eq(schema.providerCallAttempts.id, attempt.id));
    return true;
  } catch (error) {
    try {
      await db.update(schema.providerCallAttempts).set({
        spendProjectionState: "failed",
        spendProjectionError: error instanceof Error ? error.message : String(error),
        updatedAt: new Date().toISOString(),
      }).where(eq(schema.providerCallAttempts.id, attempt.id));
    } catch {
      // The terminal journal remains authoritative and pending reconciliation.
    }
    return false;
  }
}

async function loadEvidenceOutboxRows(
  db: DrizzleDB,
  input: { attemptId?: string; limit: number },
): Promise<EvidenceOutboxRow[]> {
  return loadPayloads(db.transaction(async (tx) => {
    const now = new Date();
    const claimToken = randomUUID();
    const claimExpiresAt = new Date(now.getTime() + 30_000).toISOString();
    const eligible = await tx.select({
      attemptId: schema.providerAttemptEvidenceOutbox.attemptId,
    }).from(schema.providerAttemptEvidenceOutbox).where(and(
      input.attemptId
        ? eq(schema.providerAttemptEvidenceOutbox.attemptId, input.attemptId)
        : undefined,
      sql`EXISTS (
        SELECT 1
        FROM provider_call_attempts pca
        WHERE pca.id = ${schema.providerAttemptEvidenceOutbox.attemptId}
          AND pca.status <> 'reserved'
      )`,
      lte(schema.providerAttemptEvidenceOutbox.nextReconciliationAt, now.toISOString()),
      or(
        isNull(schema.providerAttemptEvidenceOutbox.claimExpiresAt),
        lte(schema.providerAttemptEvidenceOutbox.claimExpiresAt, now.toISOString()),
      ),
    )).orderBy(
      schema.providerAttemptEvidenceOutbox.nextReconciliationAt,
      schema.providerAttemptEvidenceOutbox.createdAt,
    ).limit(input.limit).for("update", { skipLocked: true });
    if (eligible.length === 0) return [];
    return tx.update(schema.providerAttemptEvidenceOutbox).set({
      claimToken,
      claimExpiresAt,
      updatedAt: now.toISOString(),
    }).where(and(
      inArray(
        schema.providerAttemptEvidenceOutbox.attemptId,
        eligible.map((row) => row.attemptId),
      ),
      or(
        isNull(schema.providerAttemptEvidenceOutbox.claimExpiresAt),
        lte(schema.providerAttemptEvidenceOutbox.claimExpiresAt, now.toISOString()),
      ),
    )).returning();
  }));
}

function claimedOutboxCondition(row: EvidenceOutboxRow) {
  return and(
    eq(schema.providerAttemptEvidenceOutbox.attemptId, row.attemptId),
    row.claimToken
      ? eq(schema.providerAttemptEvidenceOutbox.claimToken, row.claimToken)
      : undefined,
  );
}

function preparedEvidenceFromOutbox(
  row: EvidenceOutboxRow,
): PreparedProviderAttemptEvidence {
  const metadata = parseProviderAttemptManifestMetadata(row);
  return {
    gameId: row.gameId,
    ownerEpoch: row.ownerEpoch,
    logicalCallId: row.logicalCallId,
    attemptJournalId: row.attemptId,
    attemptOrdinal: metadata.attemptOrdinal,
    body: row.body,
    bodySha256: row.bodySha256,
    byteLength: row.byteLength,
    storageKey: row.storageKey,
    manifestId: row.manifestId,
    metadata,
  };
}

async function finalizeEvidenceOutbox(
  db: DrizzleDB,
  row: EvidenceOutboxRow,
  manifestId: string,
): Promise<void> {
  await db.transaction(async (tx) => {
    const authority = (await tx.select({
      attemptId: schema.providerAttemptEvidenceOutbox.attemptId,
    }).from(schema.providerAttemptEvidenceOutbox)
      .where(claimedOutboxCondition(row))
      .for("update"))[0];
    if (!authority) {
      const current = (await tx.select({
        evidenceState: schema.providerCallAttempts.evidenceState,
        evidenceManifestId: schema.providerCallAttempts.evidenceManifestId,
      }).from(schema.providerCallAttempts).where(and(
        eq(schema.providerCallAttempts.id, row.attemptId),
        eq(schema.providerCallAttempts.gameId, row.gameId),
      )))[0];
      if (current?.evidenceState === "stored" && current.evidenceManifestId === manifestId) {
        return;
      }
      throw new Error("Provider evidence claim expired before finalization");
    }
    const updated = await tx.update(schema.providerCallAttempts).set({
      evidenceState: "stored",
      evidenceManifestId: manifestId,
      evidenceError: null,
      updatedAt: new Date().toISOString(),
    }).where(and(
      eq(schema.providerCallAttempts.id, row.attemptId),
      eq(schema.providerCallAttempts.gameId, row.gameId),
      inArray(schema.providerCallAttempts.evidenceState, ["pending", "degraded"]),
    )).returning({ id: schema.providerCallAttempts.id });
    if (updated.length === 0) {
      const existing = (await tx.select({
        evidenceState: schema.providerCallAttempts.evidenceState,
        evidenceManifestId: schema.providerCallAttempts.evidenceManifestId,
      }).from(schema.providerCallAttempts).where(and(
        eq(schema.providerCallAttempts.id, row.attemptId),
        eq(schema.providerCallAttempts.gameId, row.gameId),
      )))[0];
      if (existing?.evidenceState !== "stored" || existing.evidenceManifestId !== manifestId) {
        throw new Error("Provider evidence attempt state could not be finalized");
      }
    }
    await tx.delete(schema.providerAttemptEvidenceOutbox)
      .where(claimedOutboxCondition(row));
  });
}

function providerAttemptManifestValues(
  row: EvidenceOutboxRow,
  written: Extract<WriteProviderAttemptEvidenceResult, { ok: true }>,
) {
  const metadata = parseProviderAttemptManifestMetadata(row);
  return {
    id: row.manifestId,
    gameId: row.gameId,
    ownerEpoch: row.ownerEpoch,
    authorityKind: row.authorityKind,
    evidenceType: PROVIDER_ATTEMPT_EVIDENCE_TYPE,
    retentionClass: "debug",
    accessScope: "producer_admin" as const,
    expiresAt: computePrivateTraceExpiresAt(new Date()),
    storageProvider: written.storage.provider,
    storageBucket: written.storage.bucket,
    storageKey: written.storage.key,
    sourcePointers: [{
      kind: "provider_attempt_failure",
      logicalCallId: row.logicalCallId,
      attemptJournalId: row.attemptId,
      attemptOrdinal: metadata.attemptOrdinal,
    }],
    metadata: { ...metadata } as Record<string, unknown>,
  } as const;
}

function parseProviderAttemptManifestMetadata(
  row: EvidenceOutboxRow,
): ProviderAttemptManifestMetadata {
  const metadata = asPlainRecord(row.manifestMetadata, "manifest metadata");
  const actor = asPlainRecord(metadata.actor, "manifest actor");
  const model = asPlainRecord(metadata.model, "manifest model");
  const requireString = (value: unknown, label: string): string => {
    if (typeof value !== "string" || value.length === 0) {
      throw new Error(`Provider evidence ${label} must be a non-empty string`);
    }
    return value;
  };
  const optionalString = (value: unknown, label: string): string | undefined => {
    if (value === undefined) return undefined;
    return requireString(value, label);
  };
  const requirePositiveInteger = (value: unknown, label: string): number => {
    if (!Number.isSafeInteger(value) || (value as number) < 1) {
      throw new Error(`Provider evidence ${label} must be a positive safe integer`);
    }
    return value as number;
  };
  const outcomeKinds = new Set([
    "usable",
    "refusal",
    "rate_limit",
    "service_error",
    "transport_timeout",
    "transport_error",
    "authentication",
    "configuration",
    "request_error",
    "context_overflow",
    "cancellation",
    "empty_output",
    "malformed_output",
    "wrong_tool",
    "undecodable_structured_output",
  ]);
  const dispositions = new Set(["accepted", "retry_scheduled", "exhausted"]);
  const logicalCallId = requireString(metadata.logicalCallId, "logical call id");
  const attemptOrdinal = requirePositiveInteger(metadata.attemptOrdinal, "attempt ordinal");
  const body = asPlainRecord(JSON.parse(row.body) as unknown, "outbox body");
  if (
    logicalCallId !== row.logicalCallId
    || body.logicalCallId !== row.logicalCallId
    || body.attemptJournalId !== row.attemptId
    || body.gameId !== row.gameId
    || body.ownerEpoch !== row.ownerEpoch
  ) {
    throw new Error("Provider evidence outbox identity does not match its manifest metadata");
  }
  const byteLength = requirePositiveInteger(metadata.byteLength, "byte length");
  if (byteLength !== row.byteLength || Buffer.byteLength(row.body, "utf8") !== row.byteLength) {
    throw new Error("Provider evidence outbox byte length does not match its body");
  }
  const sha256 = requireString(metadata.sha256, "SHA-256");
  const actualBodySha256 = `sha256:${createHash("sha256").update(row.body).digest("hex")}`;
  if (sha256 !== row.bodySha256 || sha256 !== actualBodySha256) {
    throw new Error("Provider evidence outbox SHA-256 does not match its manifest metadata");
  }
  const outcomeKind = requireString(metadata.outcomeKind, "outcome kind");
  if (!outcomeKinds.has(outcomeKind)) {
    throw new Error(`Provider evidence outcome kind is invalid: ${outcomeKind}`);
  }
  const disposition = requireString(metadata.disposition, "disposition");
  if (!dispositions.has(disposition)) {
    throw new Error(`Provider evidence disposition is invalid: ${disposition}`);
  }
  const modelName = requireString(metadata.modelName, "model name");
  const nestedModelName = requireString(model.name, "nested model name");
  if (modelName !== nestedModelName) {
    throw new Error("Provider evidence model names do not match");
  }
  const round = metadata.round;
  if (round !== undefined && (typeof round !== "number" || !Number.isSafeInteger(round) || round < 0)) {
    throw new Error("Provider evidence round must be a nonnegative safe integer");
  }
  const createdAt = requireString(metadata.createdAt, "creation time");
  if (!Number.isFinite(Date.parse(createdAt))) {
    throw new Error("Provider evidence creation time is invalid");
  }
  if (
    metadata.formatVersion !== 1
    || metadata.contentType !== "application/json"
    || metadata.recordCount !== 1
  ) {
    throw new Error("Provider evidence manifest version or content shape is invalid");
  }
  const actorId = optionalString(actor.id, "actor id");
  const phase = optionalString(metadata.phase, "phase");
  const catalogId = optionalString(model.catalogId, "catalog id");
  const normalized = {
    formatVersion: 1,
    contentType: "application/json",
    byteLength,
    recordCount: 1,
    sha256,
    actor: {
      ...(actorId && { id: actorId }),
      name: requireString(actor.name, "actor name"),
      role: requireString(actor.role, "actor role"),
    },
    action: requireString(metadata.action, "action"),
    ...(phase && { phase }),
    ...(round !== undefined && { round }),
    model: {
      name: nestedModelName,
      providerProfileId: requireString(model.providerProfileId, "provider profile id"),
      ...(catalogId && { catalogId }),
    },
    modelName,
    outcomeKind: outcomeKind as ProviderAttemptManifestMetadata["outcomeKind"],
    disposition: disposition as ProviderAttemptManifestMetadata["disposition"],
    attemptOrdinal,
    logicalCallId,
    createdAt,
  };
  return normalized as ProviderAttemptManifestMetadata;
}

function asPlainRecord(value: unknown, label: string): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`Provider evidence ${label} must be an object`);
  }
  return value as Record<string, unknown>;
}

async function createEvidenceManifestFromOutbox(
  db: DrizzleDB,
  row: EvidenceOutboxRow,
  written: Extract<WriteProviderAttemptEvidenceResult, { ok: true }>,
): Promise<string> {
  const values = providerAttemptManifestValues(row, written);
  await db.transaction(async (tx) => {
    const outbox = (await tx.select({ attemptId: schema.providerAttemptEvidenceOutbox.attemptId })
      .from(schema.providerAttemptEvidenceOutbox)
      .where(claimedOutboxCondition(row)))[0];
    if (!outbox) {
      const attempt = (await tx.select({
        evidenceState: schema.providerCallAttempts.evidenceState,
        evidenceManifestId: schema.providerCallAttempts.evidenceManifestId,
      }).from(schema.providerCallAttempts).where(and(
        eq(schema.providerCallAttempts.id, row.attemptId),
        eq(schema.providerCallAttempts.gameId, row.gameId),
      )))[0];
      if (attempt?.evidenceState !== "stored" || attempt.evidenceManifestId !== row.manifestId) {
        throw new Error("Provider evidence outbox authority disappeared");
      }
      await assertMatchingEvidenceManifest(tx, row.manifestId, values);
      return;
    }

    // Lock the parent game row in KEY SHARE mode before INSERT so FK checks
    // always follow the global games -> game_run_owners lock order.
    await tx.select({ id: schema.games.id })
      .from(schema.games)
      .where(eq(schema.games.id, row.gameId))
      .for("key share");

    const inserted = await tx.insert(schema.gameEvidenceManifests).values(values)
      .onConflictDoNothing({ target: schema.gameEvidenceManifests.id })
      .returning({ id: schema.gameEvidenceManifests.id });
    if (inserted.length > 0) return;

    await assertMatchingEvidenceManifest(tx, row.manifestId, values);
  });
  return row.manifestId;
}

async function assertMatchingEvidenceManifest(
  tx: Parameters<Parameters<DrizzleDB["transaction"]>[0]>[0],
  manifestId: string,
  values: ReturnType<typeof providerAttemptManifestValues>,
): Promise<void> {
    const existing = (await tx.select().from(schema.gameEvidenceManifests)
      .where(eq(schema.gameEvidenceManifests.id, manifestId)))[0];
    if (!existing) throw new Error("Provider evidence manifest conflict could not be resolved");
    const existingIdentity = {
      gameId: existing.gameId,
      ownerEpoch: existing.ownerEpoch,
      evidenceType: existing.evidenceType,
      retentionClass: existing.retentionClass,
      accessScope: existing.accessScope,
      storageProvider: existing.storageProvider ?? undefined,
      storageBucket: existing.storageBucket ?? undefined,
      storageKey: existing.storageKey ?? undefined,
      sourcePointers: existing.sourcePointers ?? undefined,
      metadata: existing.metadata,
    };
    const expectedIdentity = {
      gameId: values.gameId,
      ownerEpoch: values.ownerEpoch,
      evidenceType: values.evidenceType,
      retentionClass: values.retentionClass,
      accessScope: values.accessScope,
      storageProvider: values.storageProvider,
      storageBucket: values.storageBucket,
      storageKey: values.storageKey,
      sourcePointers: values.sourcePointers,
      metadata: values.metadata,
    };
    if (stableJson(existingIdentity) !== stableJson(expectedIdentity)) {
      throw new Error("Provider evidence manifest has conflicting immutable identity");
    }
}

async function markEvidenceOutboxDegraded(
  db: DrizzleDB,
  row: EvidenceOutboxRow,
  error: string,
): Promise<void> {
  await db.transaction(async (tx) => {
    const nextAttemptAt = sql<string>`(
      now() + make_interval(secs => LEAST(
        900,
        (5 * power(2, LEAST(${schema.providerAttemptEvidenceOutbox.reconciliationAttemptCount}, 7)))::int
          + (abs(hashtext(${schema.providerAttemptEvidenceOutbox.attemptId})) % 5)
      ))
    )::text`;
    const released = await tx.update(schema.providerAttemptEvidenceOutbox).set({
      reconciliationAttemptCount: sql`${schema.providerAttemptEvidenceOutbox.reconciliationAttemptCount} + 1`,
      nextReconciliationAt: nextAttemptAt,
      claimToken: null,
      claimExpiresAt: null,
      updatedAt: new Date().toISOString(),
    }).where(claimedOutboxCondition(row)).returning({
      attemptId: schema.providerAttemptEvidenceOutbox.attemptId,
    });
    if (released.length === 0) return;
    const updated = await tx.update(schema.providerCallAttempts).set({
      evidenceState: "degraded",
      evidenceError: error,
      updatedAt: new Date().toISOString(),
    }).where(and(
      eq(schema.providerCallAttempts.id, row.attemptId),
      inArray(schema.providerCallAttempts.evidenceState, ["pending", "degraded"]),
      sql`EXISTS (
        SELECT 1 FROM ${schema.providerAttemptEvidenceOutbox}
        WHERE ${schema.providerAttemptEvidenceOutbox.attemptId} = ${row.attemptId}
      )`,
    )).returning({ id: schema.providerCallAttempts.id });
    if (updated.length === 0) return;
    await tx.update(schema.providerLogicalCalls).set({
      diagnosticsDegraded: true,
      evidenceFailureCount: sql`${schema.providerLogicalCalls.evidenceFailureCount} + 1`,
      updatedAt: new Date().toISOString(),
    }).where(eq(schema.providerLogicalCalls.id, row.logicalCallId));
  });
}

export async function reconcileProviderAttemptEvidence(
  db: DrizzleDB,
  options: {
    attemptId?: string;
    limit?: number;
    writeTimeoutMs?: number;
    evidenceStorage?: PrivateTraceStorageAdapter;
    dependencies?: ProviderEvidenceReconciliationDependencies;
  } = {},
): Promise<ProviderEvidenceReconciliationResult> {
  const limit = Math.max(1, Math.min(1_000, Math.floor(options.limit ?? 100)));
  const writeTimeoutMs = Math.max(
    1,
    Math.floor(options.writeTimeoutMs ?? PROVIDER_EVIDENCE_WRITE_TIMEOUT_MS),
  );
  const load = options.dependencies?.load ?? loadEvidenceOutboxRows;
  const write = options.dependencies?.write ?? writePreparedProviderAttemptObject;
  const createManifest = options.dependencies?.createManifest ??
    createEvidenceManifestFromOutbox;
  const finalize = options.dependencies?.finalize ?? finalizeEvidenceOutbox;
  const markDegraded = options.dependencies?.markDegraded ?? markEvidenceOutboxDegraded;
  let rows: EvidenceOutboxRow[];
  try {
    rows = await load(db, { attemptId: options.attemptId, limit });
  } catch {
    return { attempted: 0, stored: 0, failed: 1 };
  }

  let stored = 0;
  let failed = 0;
  for (const row of rows) {
    try {
      const controller = new AbortController();
      const timeout = setTimeout(() => {
        controller.abort(new Error("Provider evidence storage deadline exceeded"));
      }, writeTimeoutMs);
      timeout.unref();
      let result: WriteProviderAttemptEvidenceResult;
      try {
        result = await Promise.race([
          write(db, preparedEvidenceFromOutbox(row), {
            storage: options.evidenceStorage,
            abortSignal: controller.signal,
          }),
          new Promise<never>((_resolve, reject) => {
            controller.signal.addEventListener("abort", () => {
              reject(controller.signal.reason ?? new Error("Provider evidence storage deadline exceeded"));
            }, { once: true });
          }),
        ]);
      } finally {
        clearTimeout(timeout);
      }
      if (!result.ok) {
        failed += 1;
        try {
          await markDegraded(db, row, result.error);
        } catch {
          // The durable outbox remains pending for a later reconciliation.
        }
        continue;
      }
      const manifestId = await createManifest(db, row, result);
      await finalize(db, row, manifestId);
      stored += 1;
    } catch (error) {
      failed += 1;
      try {
        await markDegraded(
          db,
          row,
          error instanceof Error ? error.message : String(error),
        );
      } catch {
        // The durable outbox remains pending for a later reconciliation.
      }
    }
  }
  return { attempted: rows.length, stored, failed };
}

export function createApiProviderExecutionHooks(
  db: DrizzleDB,
  options: CreateApiProviderExecutionHooksOptions,
): ProviderExecutionHooks {
  return withLocalTaskBudget({
    ...(options.captureBeforeValidation && {
      onReleaseUndispatched: intent => releaseUndispatched(db, options, intent),
      onCaptureResponse: capture => captureResponse(db, options, capture),
      onReadPending: coordinate => readPendingValidation(db, options, coordinate),
      onCaptureCandidate: (pending, candidate) => captureCandidate(db, options, pending, candidate),
    }),
    images: providerImageStorage,
    onResolveOpenAIServiceTier: catalogId => resolveOpenAIServiceTier(db, catalogId),
    onReadLengthFeedback: (coordinate) => readLengthFeedback(db, options, coordinate),
    onReadAccepted: (coordinate) => readAcceptedResult(db, options, coordinate),
    onReadContextAttempts: async (coordinate) => {
      assertCoordinate({ coordinate }, options);
      return db.transaction(async tx => {
        await assertActiveOwner(tx, options);
        await assertDurableTurnSubcall(tx, options, coordinate, "dispatch");
        const recoveredAt = await contextRecoveryAt(tx, options, coordinate);
        const rows = await tx.select({ startedAt: schema.providerCallAttempts.startedAt, catalogId: schema.providerCallAttempts.catalogId,
          sourceHash: schema.providerCallAttempts.contextSourceHash, revision: schema.providerCallAttempts.contextRevision,
          outcome: schema.providerCallAttempts.outcomeKind }).from(schema.providerCallAttempts)
          .where(eq(schema.providerCallAttempts.logicalCallId, logicalCallId(coordinate, options)));
        return rows.flatMap(row => {
          const sourceHash = row.sourceHash ?? (coordinate.semantic.kind === "context_compaction" ? coordinate.semantic.sourceHash : undefined);
          const revision = row.revision ?? (coordinate.semantic.kind === "context_compaction" ? coordinate.semantic.revision : undefined);
          return sourceHash && row.catalogId && revision !== undefined
            ? [{ catalogId: row.catalogId, sourceHash, revision, outcome: recoveredAt && row.startedAt < recoveredAt ? null : row.outcome }] : [];
        });
      });
    },
    onAllocateAttemptOrdinal: (coordinate) =>
      allocateAttemptOrdinal(db, options, coordinate),
    onReserve: (intent) => reserveAttempt(db, options, intent),
    onCheckpoint: (checkpoint) => checkpointAttempt(db, options, checkpoint),
    onTerminal: async (record) => {
      const journaled = await terminalizeAttempt(db, options, record);
      if (journaled.attempt.spendProjectionState !== "projected") {
        const projected = await projectAttemptSpend(
          db,
          journaled.attempt,
          journaled.logicalCall,
          options.projectSpend ?? defaultProjectSpend,
        );
        if (!projected) {
          fireAndForgetAsyncJob("provider_evidence_outbox", journaled.attempt.id, {
            delaySeconds: 15,
          });
        }
      }
      if (journaled.circuit && !isFlexCapacityFailure(record)) {
        throw new ProviderCircuitOpenError(
          record.preparedRequest.catalogId ?? `${record.preparedRequest.providerProfileId}:${record.preparedRequest.model}`,
          journaled.circuit.scopeKey,
          journaled.circuit.revision,
          journaled.circuit.haltManifest,
        );
      }
      return record.outcome.kind === "usable"
        ? { acceptedAttemptId: journaled.attempt.id }
        : undefined;
    },
  });
}

export async function reconcileProviderAttemptSpend(
  db: DrizzleDB,
  limit = 100,
  dependencies: ProviderSpendReconciliationDependencies = {},
): Promise<ProviderSpendReconciliationResult> {
  const rows = await loadPayloads(db.select({
    attempt: schema.providerCallAttempts,
    logicalCall: logicalCallColumns,
  }).from(schema.providerCallAttempts)
    .innerJoin(
      schema.providerLogicalCalls,
      eq(schema.providerCallAttempts.logicalCallId, schema.providerLogicalCalls.id),
    )
    .where(and(
      inArray(schema.providerCallAttempts.status, ["indeterminate", "response_captured", "pending_validation", "terminal"]),
      inArray(schema.providerCallAttempts.spendProjectionState, ["pending", "failed"]),
    ))
    .limit(Math.max(1, Math.min(1_000, Math.floor(limit)))));

  let projected = 0;
  for (const row of rows) {
    await dependencies.beforeProject?.(row.attempt);
    if (await projectAttemptSpend(db, row.attempt, row.logicalCall)) projected += 1;
  }
  return {
    attempted: rows.length,
    projected,
    failed: rows.length - projected,
  };
}

export interface ProviderAttemptReconciliationRuntime {
  runOnce(): Promise<{
    evidence: ProviderEvidenceReconciliationResult;
    spend: ProviderSpendReconciliationResult;
  }>;
  stop(): Promise<void>;
}

/**
 * Extends reconciliation ownership across the rest of background startup. If
 * any later startup step fails before a composite stop handle can be returned,
 * the already-started reconciliation timer is still torn down.
 */
export async function finishRuntimeStartupWithProviderAttemptReconciliation<T>(
  reconciliation: ProviderAttemptReconciliationRuntime,
  finishStartup: () => Promise<T>,
): Promise<T> {
  try {
    return await finishStartup();
  } catch (error) {
    await reconciliation.stop();
    throw error;
  }
}

/**
 * Active-runtime reconciliation for durable attempt work left by an earlier
 * process. Runtime activation owns the lifecycle; validation-only candidates
 * never call this until durable acceptance starts their background runtime.
 */
export async function startProviderAttemptReconciliationRuntime(
  db: DrizzleDB,
  options: {
    intervalMs?: number;
    limit?: number;
    signal?: AbortSignal;
    evidenceStorage?: PrivateTraceStorageAdapter;
    evidenceWriteTimeoutMs?: number;
    logger?: Pick<Console, "warn">;
  } = {},
): Promise<ProviderAttemptReconciliationRuntime> {
  const intervalMs = Math.max(1_000, Math.floor(options.intervalMs ?? 15_000));
  const limit = Math.max(1, Math.min(1_000, Math.floor(options.limit ?? 100)));
  const logger = options.logger ?? console;
  let stopped = false;
  let stopPromise: Promise<void> | null = null;
  let inFlight: Promise<{
    evidence: ProviderEvidenceReconciliationResult;
    spend: ProviderSpendReconciliationResult;
  }> | null = null;

  const runOnce = () => {
    if (stopped || options.signal?.aborted) {
      return Promise.resolve({
        evidence: { attempted: 0, stored: 0, failed: 0 },
        spend: { attempted: 0, projected: 0, failed: 0 },
      });
    }
    if (inFlight) return inFlight;
    inFlight = Promise.all([
      reconcileProviderAttemptEvidence(db, {
        limit,
        writeTimeoutMs: options.evidenceWriteTimeoutMs,
        evidenceStorage: options.evidenceStorage,
      }).catch((error) => {
        logger.warn("[provider-journal] Evidence reconciliation deferred", error);
        return { attempted: 0, stored: 0, failed: 1 };
      }),
      reconcileProviderAttemptSpend(db, limit).catch((error) => {
        logger.warn("[provider-journal] Spend reconciliation deferred", error);
        return { attempted: 0, projected: 0, failed: 1 };
      }),
    ]).then(([evidence, spend]) => ({ evidence, spend })).finally(() => {
      inFlight = null;
    });
    return inFlight;
  };

  let timer: ReturnType<typeof setInterval> | null = null;
  if (!options.signal?.aborted) {
    void runOnce();
    timer = setInterval(() => {
      void runOnce();
    }, intervalMs);
    timer.unref();
  } else {
    stopped = true;
  }

  const stop = () => {
    if (stopPromise) return stopPromise;
    stopPromise = (async () => {
      stopped = true;
      if (timer) clearInterval(timer);
      options.signal?.removeEventListener("abort", onAbort);
      await inFlight;
    })();
    return stopPromise;
  };
  const onAbort = () => {
    void stop();
  };
  options.signal?.addEventListener("abort", onAbort, { once: true });

  return { runOnce, stop };
}
