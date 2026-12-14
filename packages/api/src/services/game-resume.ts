import { randomUUID } from "node:crypto";
import { and, desc, eq, sql } from "drizzle-orm";
import { replayWerewolf } from "@influence/engine/werewolf";
import { schema, type DrizzleDB } from "../db/index.js";
import { ChampionshipError } from "./championships.js";
import { checkRecoveryAdmissionInTransaction } from "./deployment-admission.js";
import { getPersistedGameEvents } from "./game-event-read-model.js";
import { getPersistedGameProjection } from "./game-projection-read-model.js";
import { readWerewolfEvents } from "./werewolf-games.js";
import { ordinaryGameFilter } from "./game-visibility.js";

export interface ProviderRetryConfigState {
  logicalCallId?: string;
  attempt?: number;
  readyAt?: string;
  code?: string;
}

export interface ProviderResumeConfigState {
  resumedAt: string;
  actorId: string;
  logicalCallId: string | null;
  previousCode: string | null;
  resumeCount: number;
  fallbackBudgetResetAt?: string;
}

export interface ProviderSuspensionCheckInput {
  status: string;
  config: Record<string, unknown>;
  latestOwnerFailureReason?: string | null;
  executionStatus?: string | null;
  hasSettlementOrResult?: boolean;
}

/**
 * True when a suspended game stopped due to provider exhaustion/suspension
 * (not visual repair, retrospective failure, settlement repair, or corrupt history)
 * and can be safely resumed in place from its committed durable state.
 */
export function isProviderSuspendedGame(input: ProviderSuspensionCheckInput): boolean {
  if (input.status !== "suspended") return false;
  if (input.hasSettlementOrResult) return false;
  if (input.config.visualPause) return false;
  if (input.config.retrospectiveFailure) return false;
  if (input.executionStatus === "repair_required") return false;
  const reason = input.latestOwnerFailureReason ?? null;
  if (
    reason === "competition_settlement_repair_required"
    || reason === "retrospective_paused"
    || reason?.startsWith("retrospective_failed:")
  ) {
    return false;
  }
  return reason === "provider_execution_suspended" || Boolean(input.config.providerRetry);
}

/**
 * Resume a provider-suspended game in place from its committed durable frontier,
 * preserving all rounds, canonical events, dialogue, and visual scenes.
 * Retrying this operation after a transient launch failure is idempotent.
 */
export async function resumeSuspendedGame(
  db: DrizzleDB,
  gameId: string,
  actorId: string,
): Promise<{ gameId: string; status: "in_progress"; alreadyResumed: boolean; resumeCount: number }> {
  return db.transaction(async (tx) => {
    // Preserve lock order: championship event before game.
    const [match] = await tx
      .select()
      .from(schema.championshipMatches)
      .where(eq(schema.championshipMatches.gameId, gameId));
    if (match) {
      await tx
        .select()
        .from(schema.championshipEvents)
        .where(eq(schema.championshipEvents.id, match.eventId))
        .for("update");
    }
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext('influence.game-turn'), hashtext(${gameId}))`);

    const [game] = await tx
      .select()
      .from(schema.games)
      .where(and(ordinaryGameFilter(), eq(schema.games.id, gameId)))
      .for("update");
    if (!game) throw new ChampionshipError("Game not found", 404);

    const config = JSON.parse(game.config) as Record<string, unknown> & {
      providerRetry?: ProviderRetryConfigState;
      providerResume?: ProviderResumeConfigState;
      visualPause?: unknown;
      retrospectiveFailure?: unknown;
    };

    if (game.status === "in_progress" && config.providerResume) {
      return {
        gameId: game.id,
        status: "in_progress" as const,
        alreadyResumed: true,
        resumeCount: config.providerResume.resumeCount ?? 1,
      };
    }

    if (game.status !== "suspended") {
      throw new ChampionshipError("Only suspended games can be resumed in place", 409);
    }

    const [sealed] = await tx
      .select({ gameId: schema.gameCompletionSettlements.gameId })
      .from(schema.gameCompletionSettlements)
      .where(eq(schema.gameCompletionSettlements.gameId, game.id));
    const [result] = await tx
      .select({ id: schema.gameResults.id })
      .from(schema.gameResults)
      .where(eq(schema.gameResults.gameId, game.id));
    if (sealed || result) {
      throw new ChampionshipError("Gameplay already has a result. Retry settlement instead of resuming gameplay.", 409);
    }

    if (config.visualPause) {
      throw new ChampionshipError("This game is paused for visual repair. Resume it from Production Studio.", 409);
    }

    const [latestOwner] = await tx
      .select({ failureReason: schema.gameRunOwners.failureReason })
      .from(schema.gameRunOwners)
      .where(eq(schema.gameRunOwners.gameId, game.id))
      .orderBy(desc(schema.gameRunOwners.createdAt))
      .limit(1);

    const latestReason = latestOwner?.failureReason ?? null;
    if (
      config.retrospectiveFailure
      || latestReason === "retrospective_paused"
      || latestReason?.startsWith("retrospective_failed:")
    ) {
      throw new ChampionshipError("Use retrospective recovery to resume a paused retrospective.", 409);
    }
    if (latestReason === "competition_settlement_repair_required") {
      throw new ChampionshipError("Completion settlement repair is required before resuming.", 409);
    }
    if (latestReason !== "provider_execution_suspended" && !config.providerRetry) {
      throw new ChampionshipError("This suspended game cannot be resumed automatically; inspect its run state or start a replacement.", 409);
    }

    if (game.gameKind === "werewolf") {
      const events = await readWerewolfEvents(tx, game.id);
      if (events.length === 0) {
        throw new ChampionshipError("Missing frozen Werewolf history; cannot resume in place.", 409);
      }
      if (replayWerewolf(events).outcome) {
        throw new ChampionshipError("Gameplay already has an outcome. Recover completion instead of resuming gameplay.", 409);
      }
    } else {
      const [execution] = await tx
        .select({ status: schema.gameExecutionStates.status })
        .from(schema.gameExecutionStates)
        .where(eq(schema.gameExecutionStates.gameId, game.id))
        .limit(1);
      if (execution?.status === "repair_required") {
        throw new ChampionshipError("Durable execution state requires repair before resuming.", 409);
      }
      const history = await getPersistedGameEvents(tx, game.id);
      const projection = getPersistedGameProjection(history);
      if (history.status === "invalid" || projection.status === "failed") {
        throw new ChampionshipError("Canonical history needs repair before resuming.", 409);
      }
      if (!execution && history.events.length > 0) {
        throw new ChampionshipError("Durable execution state requires repair before resuming.", 409);
      }
      if (projection.summary?.retrospective.outcome) {
        throw new ChampionshipError("Gameplay already has an outcome. Recover completion instead of resuming gameplay.", 409);
      }
    }

    if (match) {
      const [currentMatch] = await tx
        .select()
        .from(schema.championshipMatches)
        .where(eq(schema.championshipMatches.id, match.id))
        .for("update");
      if (currentMatch?.gameId !== game.id) {
        throw new ChampionshipError("This championship attempt has already been replaced; use the current match.", 409);
      }
      if (currentMatch.status === "completed") {
        throw new ChampionshipError("Scored matches require result correction.", 409);
      }
    }

    if (game.seasonId) {
      const [season] = await tx
        .select()
        .from(schema.seasons)
        .where(eq(schema.seasons.id, game.seasonId))
        .for("update");
      if (season?.status === "final") {
        throw new ChampionshipError("This season is finalized; a rated game cannot resume after finalization.", 409);
      }
    }

    const admission = await checkRecoveryAdmissionInTransaction(tx);
    if (!admission.ok) {
      throw new ChampionshipError(admission.error, 409);
    }

    const now = new Date().toISOString();
    await tx
      .update(schema.gameRunOwners)
      .set({
        status: "revoked",
        revokedAt: now,
        closedAt: now,
        failureReason: sql`COALESCE(${schema.gameRunOwners.failureReason}, 'admin_resume')`,
      })
      .where(and(eq(schema.gameRunOwners.gameId, game.id), eq(schema.gameRunOwners.status, "active")));

    const { providerRetry, ...restConfig } = config;
    const resumeCount = (config.providerResume?.resumeCount ?? 0) + 1;
    const fallbackBudgetResetAt = providerRetry?.code === "budget_exhausted"
      ? now
      : config.providerResume?.fallbackBudgetResetAt;
    const providerResume: ProviderResumeConfigState = {
      resumedAt: now,
      actorId,
      logicalCallId: typeof providerRetry?.logicalCallId === "string" ? providerRetry.logicalCallId : null,
      previousCode: typeof providerRetry?.code === "string" ? providerRetry.code : null,
      resumeCount,
      ...(fallbackBudgetResetAt !== undefined && { fallbackBudgetResetAt }),
    };

    await tx
      .update(schema.games)
      .set({
        status: "in_progress",
        endedAt: null,
        config: JSON.stringify({ ...restConfig, providerResume }),
      })
      .where(eq(schema.games.id, game.id));

    if (match) {
      await tx.insert(schema.competitionAudit).values({
        id: randomUUID(),
        eventId: match.eventId,
        actorId,
        requestId: `resume:${game.id}:${resumeCount}`,
        action: "match_resumed",
        reason: `Resumed suspended match ${game.id} in place (resume #${resumeCount})`,
      });
    }

    return {
      gameId: game.id,
      status: "in_progress" as const,
      alreadyResumed: false,
      resumeCount,
    };
  });
}
