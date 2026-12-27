import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { ProviderAttemptError, ProviderDeferredError, ProviderJournalEntryExhaustedError, sanitizeProviderEvidence } from "@influence/engine";
import { CompetitionRuntimeError } from "@influence/engine/competitions/protocol";
import { schema, type DrizzleDB } from "../../db";
import { storeJson } from "../payload-storage";
import { PuzzlerTimeoutError } from "./execution-window";
import { PuzzlerError } from "./journal";

export interface PuzzlerFailureContext {
  stage?: string;
  slot?: string;
  actorId?: string;
}

function diagnostic(error: unknown, depth = 0): unknown {
  if (!(error instanceof Error)) return { message: String(error) };
  const record: Record<string, unknown> = {
    name: error.name,
    message: error.message,
    stack: error.stack,
  };
  if ("privateDiagnostics" in error && error.privateDiagnostics !== undefined) {
    record.privateDiagnostics = error.privateDiagnostics;
  }
  if (error instanceof CompetitionRuntimeError) {
    record.code = error.code;
  }
  if (error instanceof PuzzlerError) {
    record.status = error.status;
  }
  if (error instanceof ProviderAttemptError) {
    record.providerAttempt = {
      catalogId: error.record.preparedRequest.catalogId ?? null,
      providerProfileId: error.record.preparedRequest.providerProfileId,
      modelName: error.record.preparedRequest.model,
      transport: error.record.preparedRequest.transport,
      attemptOrdinal: error.record.attemptOrdinal,
      disposition: error.record.disposition,
      requestId: error.record.requestId ?? null,
      outcome: error.outcome,
    };
  }
  if (error instanceof ProviderDeferredError && depth < 3) {
    record.cause = diagnostic(error.failure, depth + 1);
  } else if (error.cause !== undefined && depth < 3) {
    record.cause = diagnostic(error.cause, depth + 1);
  }
  return record;
}

export class PuzzlerBudgetError extends Error {
  constructor() { super("Puzzler provider budget is exhausted"); }
}

function interruptionMessage(error: unknown): string {
  if (error instanceof PuzzlerTimeoutError) {
    return "Paused after 360 minutes. Accepted play and spending are saved. Resume to allow another 360 minutes.";
  }
  if (error instanceof PuzzlerBudgetError) {
    return "This match reached its spending limit. Start a new match with a larger allowance to continue testing.";
  }
  if (error instanceof ProviderJournalEntryExhaustedError) {
    return "The decision's output allowance is exhausted. Accepted play is retained; operator review is required.";
  }
  if (error instanceof ProviderAttemptError && error.record.disposition === "exhausted"
    && ["refusal", "empty_output", "malformed_output", "wrong_tool", "undecodable_structured_output"].includes(error.outcome.kind)) {
    return "The agent did not return a valid decision. Accepted play is retained; operator review is required.";
  }
  return "Execution interrupted. Accepted play and the unfinished opportunity are retained; review the saved diagnostics before resuming.";
}

export function puzzlerDiagnosticCredentials(): string[] {
  return [
    "OPENAI_API_KEY", "OPENAI_PUZZLER_API_KEY", "ANTHROPIC_API_KEY", "API_KAT_IMGNAI_KEY", "API_KAT_IMGNAI_SECRET",
    "XAI_API_KEY", "META_MUSE_API_KEY", "GEMINI_API_KEY", "JWT_SECRET", "DATABASE_URL",
  ].map(key => process.env[key]?.trim()).filter((value): value is string => Boolean(value));
}

export function sanitizedPuzzlerDiagnostic(error: unknown) {
  return sanitizeProviderEvidence(diagnostic(error), puzzlerDiagnosticCredentials());
}

/** Retain private operational evidence before closing this owner; never manufacture a gameplay pass. */
export async function interruptPuzzlerMatch(
  db: DrizzleDB,
  gameId: string,
  ownerEpoch: string,
  error: unknown,
  reason: "failure" | "shutdown" = "failure",
  context?: PuzzlerFailureContext,
  options?: { allowSuspendedOwner?: boolean },
): Promise<void> {
  const evidence = await storeJson({
    version: 1,
    gameId,
    ownerEpoch,
    reason,
    ...(context && Object.keys(context).length > 0 ? { context } : {}),
    error: sanitizedPuzzlerDiagnostic(error),
  });
  await db.transaction(async tx => {
    const [game] = await tx.select().from(schema.games).where(eq(schema.games.id, gameId)).for("update");
    if (!game || game.gameKind !== "puzzler") throw new Error("Puzzler interruption has no game");
    const [owner] = await tx.select().from(schema.gameRunOwners).where(and(eq(schema.gameRunOwners.gameId, gameId), eq(schema.gameRunOwners.ownerEpoch, ownerEpoch))).for("update");
    const suspendedByDefer = Boolean(
      options?.allowSuspendedOwner
      && owner?.status === "expired"
      && owner.failureReason === "provider_execution_suspended",
    );
    if (owner?.status !== "active" && !suspendedByDefer) return;
    const [match] = await tx.select().from(schema.puzzlerMatches).where(eq(schema.puzzlerMatches.gameId, gameId)).for("update");
    if (!match || match.status !== "running") return;
    await tx.insert(schema.puzzlerFailures).values({ id: randomUUID(), gameId, ownerEpoch, sourceHead: match.head, evidence });
    if (!suspendedByDefer) {
      await tx.update(schema.gameRunOwners).set({ status: "closed", closedAt: new Date().toISOString(), failureReason: reason === "shutdown" ? "Puzzler host shutdown; accepted state retained" : "Puzzler execution interrupted; accepted state retained" }).where(eq(schema.gameRunOwners.ownerEpoch, ownerEpoch));
    }
    if (reason === "failure") {
      await tx.update(schema.puzzlerMatches).set({ status: "interrupted", failure: interruptionMessage(error) }).where(eq(schema.puzzlerMatches.gameId, gameId));
      await tx.update(schema.games).set({ status: "suspended" }).where(eq(schema.games.id, gameId));
    }
  });
}
