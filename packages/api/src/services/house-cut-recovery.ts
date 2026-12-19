import Ajv from "ajv";
import { and, eq, or } from "drizzle-orm";
import { cutTrialSpend, newCutTrialJournal } from "@influence/engine/house-cuts/trial";
import { schema, type DrizzleDB } from "../db/index.js";
import { getPermissionsForUser } from "../db/rbac.js";
import { HouseInspectionError } from "./house-game-access.js";
import { isViewerGame } from "./game-visibility.js";
import { fireAndForgetAsyncJob } from "./cloud-job-dispatcher.js";
import { refreshPublicProjectionsBestEffort } from "./public-read-projections.js";
import { loadPayloads, storeFields } from "./payload-storage.js";
import { loadHouseCutSourceInTx } from "./house-cut-source.js";
import {
  estimateHouseCutQuote,
  houseCutHoldKey,
  reserveCreditHold,
} from "./credit-metering.js";

export interface CutRecoveryInput { audience: "public" | "mystery" | "omniscient"; expectedUpdatedAt: string; idempotencyKey: string }
const validate = new Ajv().compile<CutRecoveryInput>({ type: "object", additionalProperties: false,
  required: ["audience", "expectedUpdatedAt", "idempotencyKey"], properties: {
    audience: { enum: ["public", "mystery", "omniscient"] }, expectedUpdatedAt: { type: "string", minLength: 1, maxLength: 40 },
    idempotencyKey: { type: "string", minLength: 1, maxLength: 100 },
  } });
export function assertCutRecoveryInput(value: unknown): asserts value is CutRecoveryInput {
  if (!validate(value)) throw new HouseInspectionError("invalid_input", "Invalid Cuts recovery request");
}
async function authorize(db: DrizzleDB, userId: string) {
  const { roles } = await getPermissionsForUser(db, userId);
  if (!roles.includes("producer")) throw new HouseInspectionError("not_accessible", "Cuts diagnostics and recovery require the producer role");
}
export async function readCutDiagnostics(db: DrizzleDB, gameIdOrSlug: string, userId: string) {
  await authorize(db, userId);
  const [game] = await db.select().from(schema.games).where(or(eq(schema.games.id, gameIdOrSlug), eq(schema.games.slug, gameIdOrSlug)));
  if (!game || !isViewerGame(game)) throw new HouseInspectionError("not_accessible", "Game unavailable");
  if (game.gameKind !== "influence" && game.gameKind !== "werewolf") throw new HouseInspectionError("unsupported_game_kind", "House Cuts are not supported for this game");
  const jobs = await loadPayloads(db.select().from(schema.houseCutJobs).where(eq(schema.houseCutJobs.gameId, game.id)));
  const audiences = game.gameKind === "werewolf" ? ["mystery", "omniscient"] as const : ["public"] as const;
  return audiences.map(audience => {
    const job = jobs.find(job => job.audience === audience);
    if (!job) return { audience, status: "missing" as const, budgetUsd: 1, spentUsd: 0, action: game.status === "completed" ? "backfill" as const : null };
    const blockedReason = (Boolean(job.source) !== Boolean(job.journal))
      ? "Saved source or journal is missing. Operator inspection is required."
      : job.journal && job.journal.attempts.some(a => !a.terminal)
        ? "A provider request has an unknown outcome. Operator inspection is required."
        : job.journal && (job.journal.budgetUsd > 1 || cutTrialSpend(job.journal) >= job.journal.budgetUsd)
          ? "The audience budget is exhausted or invalid."
          : null;
    return { id: job.id, audience: job.audience, status: job.status, failure: job.failure,
    action: game.status === "completed" && job.status === "failed" && !job.publication && !blockedReason ? "recover" as const : null,
    blockedReason: job.status === "failed" ? blockedReason : null, cardCount: job.publication?.cuts.length,
    expectedUpdatedAt: job.updatedAt.toISOString(), budgetUsd: job.journal?.budgetUsd ?? 1,
    spentUsd: job.journal ? cutTrialSpend(job.journal) : 0,
    attempts: job.journal?.attempts.map(a => ({ windowId: a.windowId, ordinal: a.intent.attemptOrdinal,
      status: a.terminal?.disposition ?? "unknown", outcome: a.terminal?.outcome })) ?? [],
  }; });
}

/** Insert only a missing audience. The unique game/audience key makes retries idempotent. */
export async function backfillHouseCuts(
  db: DrizzleDB,
  gameIdOrSlug: string,
  input: unknown,
  userId: string,
  options: { studioSessionId?: string } = {},
) {
  await authorize(db, userId);
  if (!input || typeof input !== "object" || Array.isArray(input) || Object.keys(input).length !== 1 || !("audience" in input)
    || typeof input.audience !== "string" || !["public", "mystery", "omniscient"].includes(input.audience)) throw new HouseInspectionError("invalid_input", "A valid audience is required");
  const audience = input.audience as CutRecoveryInput["audience"];
  return db.transaction(async tx => {
    const [game] = await tx.select().from(schema.games).where(or(eq(schema.games.id, gameIdOrSlug), eq(schema.games.slug, gameIdOrSlug))).for("update");
    if (!game || !isViewerGame(game) || game.status !== "completed") throw new HouseInspectionError("not_accessible", "Completed game unavailable");
    if (game.gameKind !== "influence" && game.gameKind !== "werewolf") throw new HouseInspectionError("unsupported_game_kind", "House Cuts are not supported for this game");
    if (game.gameKind === "werewolf" ? audience === "public" : audience !== "public") throw new HouseInspectionError("invalid_input", "Audience does not match this game");
    const [inserted] = await tx.insert(schema.houseCutJobs).values({ gameId: game.id, audience, requestedBy: userId })
      .onConflictDoNothing()
      .returning({ id: schema.houseCutJobs.id, status: schema.houseCutJobs.status });
    if (inserted) {
      const quote = estimateHouseCutQuote({ audienceCount: 1, budgetUsd: 1 });
      await reserveCreditHold(tx, {
        idempotencyKey: houseCutHoldKey(inserted.id),
        userId,
        studioSessionId: options.studioSessionId ?? null,
        gameId: game.id,
        operationKind: "house_cut",
        targetId: inserted.id,
        holdMillicredits: quote.maxHoldMillicredits,
        isProducer: true,
        preserveExistingBillingMode: true,
      });
      return { ...inserted, gameId: game.id };
    }
    const [job] = await tx.select({ id: schema.houseCutJobs.id, status: schema.houseCutJobs.status }).from(schema.houseCutJobs)
      .where(and(eq(schema.houseCutJobs.gameId, game.id), eq(schema.houseCutJobs.audience, audience)));
    return { ...job!, gameId: game.id };
  }).then(async ({ gameId, ...job }) => {
    if (job.status === "queued") {
      fireAndForgetAsyncJob("house_cut", job.id);
      await refreshPublicProjectionsBestEffort(db, {
        kind: "game_changed",
        gameId,
        views: ["cuts-default", "cuts-public", "cuts-mystery", "cuts-omniscient"],
      });
    }
    return job;
  });
}
export async function recoverHouseCuts(
  db: DrizzleDB,
  gameIdOrSlug: string,
  input: CutRecoveryInput,
  userId: string,
  options: { studioSessionId?: string } = {},
) {
  assertCutRecoveryInput(input);
  await authorize(db, userId);
  return db.transaction(async tx => {
    const [game] = await tx.select().from(schema.games).where(or(eq(schema.games.id, gameIdOrSlug), eq(schema.games.slug, gameIdOrSlug))).for("update");
    if (!game || !isViewerGame(game) || game.status !== "completed") throw new HouseInspectionError("not_accessible", "Completed game unavailable");
    if (game.gameKind !== "influence" && game.gameKind !== "werewolf") throw new HouseInspectionError("unsupported_game_kind", "House Cuts are not supported for this game");
    const [job] = await loadPayloads(tx.select().from(schema.houseCutJobs).where(and(eq(schema.houseCutJobs.gameId, game.id), eq(schema.houseCutJobs.audience, input.audience))).for("update"));
    if (!job) throw new HouseInspectionError("invalid_input", "Cuts job not found");
    if (job.journal?.recovery?.key === input.idempotencyKey) return { id: job.id, status: job.status };
    if (job.status !== "failed" || job.publication || job.updatedAt.toISOString() !== input.expectedUpdatedAt) throw new HouseInspectionError("conflict", "Cuts job changed; inspect it again");
    if (Boolean(job.source) !== Boolean(job.journal)) throw new HouseInspectionError("conflict", "Cuts source or journal missing; inspect before recovery");
    if (job.journal?.attempts.some(a => !a.terminal)) throw new HouseInspectionError("conflict", "Unknown paid dispatch; inspect before recovery");
    if (job.journal && (job.journal.budgetUsd > 1 || cutTrialSpend(job.journal) >= job.journal.budgetUsd)) throw new HouseInspectionError("conflict", "Audience budget exhausted or invalid");
    const hasPersistedEvents = game.gameKind === "werewolf"
      ? (await tx.select({ sequence: schema.werewolfEvents.sequence }).from(schema.werewolfEvents).where(eq(schema.werewolfEvents.gameId, game.id)).limit(1)).length > 0
      : (await tx.select({ sequence: schema.gameEvents.sequence }).from(schema.gameEvents).where(eq(schema.gameEvents.gameId, game.id)).limit(1)).length > 0;
    let source = job.source;
    if (!source || hasPersistedEvents) {
      try {
        source = await loadHouseCutSourceInTx(tx, game.id, input.audience);
      } catch (error) {
        throw new HouseInspectionError("conflict", error instanceof Error ? error.message : "Could not prepare Cuts source for recovery");
      }
    }
    let journal;
    try {
      journal = newCutTrialJournal(source, job.journal?.budgetUsd ?? 1);
    } catch (error) {
      throw new HouseInspectionError("conflict", error instanceof Error ? error.message : "Could not plan Cuts discovery for recovery");
    }
    journal.recovery = { key: input.idempotencyKey, previous: job.journal ?? null, failure: job.failure,
      requestedBy: userId, requestedAt: new Date().toISOString() };
    await tx.update(schema.houseCutJobs).set(await storeFields({ source, journal, requestedBy: userId, status: "queued" as const, failure: null,
      leaseToken: null, leaseUntil: null, updatedAt: new Date() }, { source: "json-gzip", journal: "json-gzip" })).where(eq(schema.houseCutJobs.id, job.id));
    const remainingBudgetUsd = Math.max(0, (job.journal?.budgetUsd ?? 1) - (job.journal ? cutTrialSpend(job.journal) : 0));
    const quote = estimateHouseCutQuote({ audienceCount: 1, budgetUsd: remainingBudgetUsd });
    await reserveCreditHold(tx, {
      idempotencyKey: houseCutHoldKey(job.id, input.idempotencyKey),
      userId,
      studioSessionId: options.studioSessionId ?? null,
      gameId: game.id,
      operationKind: "house_cut",
      targetId: job.id,
      holdMillicredits: quote.maxHoldMillicredits,
      isProducer: true,
      preserveExistingBillingMode: true,
    });
    return { id: job.id, status: "queued" as const, gameId: game.id };
  }).then(async ({ gameId, ...result }) => {
    if (result.status === "queued") {
      fireAndForgetAsyncJob("house_cut", result.id);
      await refreshPublicProjectionsBestEffort(db, {
        kind: "game_changed",
        gameId,
        views: ["cuts-default", "cuts-public", "cuts-mystery", "cuts-omniscient"],
      });
    }
    return result;
  });
}
