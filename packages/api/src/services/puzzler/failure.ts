import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { ProviderAttemptError, ProviderJournalEntryExhaustedError, sanitizeProviderEvidence } from "@influence/engine";
import { schema, type DrizzleDB } from "../../db";
import { storeJson } from "../payload-storage";
import { PuzzlerTimeoutError } from "./execution-window";

function diagnostic(error: unknown): unknown {
  if (!(error instanceof Error)) return { message: String(error) };
  return { name: error.name, message: error.message, stack: error.stack,
    ...("privateDiagnostics" in error && { privateDiagnostics: error.privateDiagnostics }),
    ...(error.cause instanceof Error && { cause: { name: error.cause.name, message: error.cause.message, stack: error.cause.stack } }),
  };
}

export class PuzzlerBudgetError extends Error {
  constructor() { super("Puzzler provider budget is exhausted"); }
}

function interruptionMessage(error: unknown): string {
  if (error instanceof PuzzlerTimeoutError) {
    return "Paused after 60 minutes. Accepted play and spending are saved. Resume to allow another hour.";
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

export function sanitizedPuzzlerDiagnostic(error: unknown) {
  const credentials = ["OPENAI_API_KEY", "ANTHROPIC_API_KEY", "API_KAT_IMGNAI_KEY", "API_KAT_IMGNAI_SECRET", "XAI_API_KEY", "META_MUSE_API_KEY", "GEMINI_API_KEY", "JWT_SECRET", "DATABASE_URL"]
    .flatMap(key => process.env[key] ? [process.env[key]!] : []);
  return sanitizeProviderEvidence(diagnostic(error), credentials);
}

/** Retain private operational evidence before closing this owner; never manufacture a gameplay pass. */
export async function interruptPuzzlerMatch(db: DrizzleDB, gameId: string, ownerEpoch: string, error: unknown, reason: "failure" | "shutdown" = "failure"): Promise<void> {
  const evidence = await storeJson({ version: 1, gameId, ownerEpoch, reason, error: sanitizedPuzzlerDiagnostic(error) });
  await db.transaction(async tx => {
    const [game] = await tx.select().from(schema.games).where(eq(schema.games.id, gameId)).for("update");
    if (!game || game.gameKind !== "puzzler") throw new Error("Puzzler interruption has no game");
    const [owner] = await tx.select().from(schema.gameRunOwners).where(and(eq(schema.gameRunOwners.gameId, gameId), eq(schema.gameRunOwners.ownerEpoch, ownerEpoch))).for("update");
    if (owner?.status !== "active") return;
    const [match] = await tx.select().from(schema.puzzlerMatches).where(eq(schema.puzzlerMatches.gameId, gameId)).for("update");
    if (!match || match.status !== "running") return;
    await tx.insert(schema.puzzlerFailures).values({ id: randomUUID(), gameId, ownerEpoch, sourceHead: match.head, evidence });
    await tx.update(schema.gameRunOwners).set({ status: "closed", closedAt: new Date().toISOString(), failureReason: reason === "shutdown" ? "Puzzler host shutdown; accepted state retained" : "Puzzler execution interrupted; accepted state retained" }).where(eq(schema.gameRunOwners.ownerEpoch, ownerEpoch));
    if (reason === "failure") {
      await tx.update(schema.puzzlerMatches).set({ status: "interrupted", failure: interruptionMessage(error) }).where(eq(schema.puzzlerMatches.gameId, gameId));
      await tx.update(schema.games).set({ status: "suspended" }).where(eq(schema.games.id, gameId));
    }
  });
}
