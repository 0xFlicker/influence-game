import { randomUUID } from "node:crypto";
import { and, desc, eq, inArray, isNull, sql } from "drizzle-orm";
import {
  DEFAULT_CONVERSATION_POLICY,
  DEFAULT_FORMAT_MANIFEST,
  MAX_NEW_GAME_PLAYERS,
} from "@influence/engine";
import { CURRENT_EMPOWER_REVOTE_VERSION } from "@influence/engine/empower-revote-rules";
import { CURRENT_INFLUENCE_DECISION_CONTRACT_VERSION } from "@influence/engine/influence-decision-speech";
import { CURRENT_INFLUENCE_GAME_SCHEMA_VERSION } from "@influence/engine/influence-game-schema";
import { schema, type DrizzleDB } from "../db/index.js";
import { gameOwnerClaimErrorBody } from "../lib/game-owner-claim-response.js";
import { generateUniqueSlug } from "../lib/slug.js";
import { enqueueSeasonalDrawNotificationsInTransaction } from "./browser-notifications.js";
import { dailyFreeModelRouting } from "./daily-provider-manifest.js";
import {
  checkGameCanonicalOutcomeForDestructiveCleanup,
  prelockGameCreditWalletsInTransaction,
  refundFrontierSeatsOnGameCancelled,
} from "./frontier-seat-billing.js";
import { validateGameStartReadiness } from "./game-lifecycle.js";
import { requestGameStart } from "./game-ownership.js";
import { tryRefreshGameWatchStateSummary } from "./game-watch-state-summary.js";
import { admitOwnedSeatInTransaction } from "./owned-seat-projection.js";
import { refreshPublicProjectionsBestEffort } from "./public-read-projections.js";
import {
  acquireDailyFreeLocks,
  dailyFreeDrawEligibility,
} from "./queue-enrollment.js";
import { bindFreeGameToActiveSeason, getActiveSeason } from "./seasons.js";
import {
  currentCaptureVersionFields,
  initialGameTranscriptStateValues,
} from "./transcript-capture.js";

export type FreeGameDrawResult =
  | {
      drawn: true;
      gameId: string;
      gameSlug: string;
      playersDrawn: number;
      totalPlayers: number;
      supersededGameCount: number;
      rated: boolean;
      seasonId: string | null;
    }
  | {
      drawn: false;
      reason: string;
      code?: string;
      gameId?: string;
      gameSlug?: string;
    };

export type FreeGameStartFailureCode =
  | "no_waiting_game"
  | "season_admission_required"
  | "not_enough_players"
  | "start_readiness_failed"
  | "owner_claim_failed";

export type FreeGameStartResult =
  | {
      started: true;
      gameId: string;
      gameSlug: string;
      players: number;
    }
  | {
      started: false;
      statusCode: 400 | 404 | 409 | 500 | 503;
      failureCode: FreeGameStartFailureCode;
      retryable: boolean;
      body: Record<string, unknown>;
    };

const UNSUBSTITUTED_SCHEDULER_PLACEHOLDER = "<aws.scheduler.scheduled-time>";
export const MAX_FREE_DRAW_IDEMPOTENCY_KEY_LENGTH = 200;

/**
 * Derives a stable, bounded idempotency key for scheduled `house.free-game-draw`
 * EventBridge invocations. Reuses EventBridge Scheduler's `<aws.scheduler.scheduled-time>`
 * or EventBridge's `time` field so retries of the same firing deduplicate cleanly.
 */
export function resolveScheduledFreeGameDrawKey(
  payload: {
    idempotencyKey?: unknown;
    scheduledTime?: unknown;
    time?: unknown;
  },
  now = new Date(),
): string {
  const explicit = typeof payload.idempotencyKey === "string" ? payload.idempotencyKey.trim() : "";
  if (explicit.length > 0 && explicit.length <= MAX_FREE_DRAW_IDEMPOTENCY_KEY_LENGTH) {
    return explicit;
  }

  const rawScheduled =
    typeof payload.scheduledTime === "string"
      ? payload.scheduledTime.trim()
      : typeof payload.time === "string"
        ? payload.time.trim()
        : "";

  if (
    rawScheduled.length > 0
    && !rawScheduled.includes(UNSUBSTITUTED_SCHEDULER_PLACEHOLDER)
  ) {
    return `daily-free:schedule:${rawScheduled}`.slice(0, MAX_FREE_DRAW_IDEMPOTENCY_KEY_LENGTH);
  }

  // Fallback when invoked without a scheduler timestamp: pin to the current UTC hour
  // so duplicate ad-hoc triggers within the same window still deduplicate.
  const utcHour = now.toISOString().slice(0, 13);
  return `daily-free:schedule:${utcHour}`;
}

export async function executeFreeGameDraw(
  db: DrizzleDB,
  options: {
    idempotencyKey: string;
    createdById?: string | null;
  },
): Promise<FreeGameDrawResult> {
  const idempotencyKey = options.idempotencyKey.trim();
  const maxPlayers = MAX_NEW_GAME_PLAYERS;
  const minPlayers = maxPlayers;

  const gameId = randomUUID();
  const slug = await generateUniqueSlug(async (s) => {
    const existing = await db
      .select({ id: schema.games.id })
      .from(schema.games)
      .where(eq(schema.games.slug, s));
    return existing.length > 0;
  });

  const computedMaxRounds = Math.max(10, (maxPlayers - 4) + 3 + 2);
  const config = {
    conversationPolicy: { ...DEFAULT_CONVERSATION_POLICY },
    maxRounds: computedMaxRounds,
    minPlayers,
    maxPlayers,
    serviceTier: "flex",
    visualMode: false,
    personaPool: [],
    fillStrategy: "balanced",
    visibility: "public",
    slotType: "mixed",
    formatManifest: [...DEFAULT_FORMAT_MANIFEST],
    empowerRevoteVersion: CURRENT_EMPOWER_REVOTE_VERSION,
    decisionContractVersion: CURRENT_INFLUENCE_DECISION_CONTRACT_VERSION,
    gameSchemaVersion: CURRENT_INFLUENCE_GAME_SCHEMA_VERSION,
  };

  let supersededGameCount = 0;
  const admission = await db.transaction(async (tx) => {
    await acquireDailyFreeLocks(tx);
    const existingDraw = (await tx
      .select({ id: schema.games.id, slug: schema.games.slug })
      .from(schema.games)
      .where(and(
        eq(schema.games.gameKind, "influence"),
        eq(schema.games.trackType, "free"),
        eq(schema.games.freeDrawRequestKey, idempotencyKey),
      ))
      .limit(1))[0];
    if (existingDraw) {
      return {
        drawn: false as const,
        reason: "This draw request has already created a game.",
        gameId: existingDraw.id,
        gameSlug: existingDraw.slug,
      };
    }
    const waitingGame = (await tx
      .select({ id: schema.games.id, slug: schema.games.slug })
      .from(schema.games)
      .where(and(
        eq(schema.games.gameKind, "influence"),
        eq(schema.games.trackType, "free"),
        eq(schema.games.status, "waiting"),
      ))
      .orderBy(desc(schema.games.createdAt), desc(schema.games.id))
      .limit(1))[0];
    if (waitingGame) {
      return {
        drawn: false as const,
        reason: "A waiting Daily Free game already exists.",
        gameId: waitingGame.id,
        gameSlug: waitingGame.slug,
      };
    }
    // Enrollment and closeout share this transaction lock. Pin one admission
    // instant so a deadline crossing during roster preparation cannot unrate it.
    const admittedAt = new Date().toISOString();
    const activeSeason = await getActiveSeason(tx, admittedAt);
    if (!activeSeason) {
      return {
        drawn: false as const,
        code: "season_intake_closed",
        reason: "Daily Free intake is closed. No season is accepting entries.",
      };
    }
    const eligibleEntries = (await tx
      .select({ entry: schema.freeGameQueue })
      .from(schema.freeGameQueue)
      .innerJoin(schema.agentProfiles, eq(schema.freeGameQueue.agentProfileId, schema.agentProfiles.id))
      .where(dailyFreeDrawEligibility(tx)))
      .map((row) => row.entry);
    if (eligibleEntries.length < minPlayers) {
      return {
        drawn: false as const,
        reason: `Not enough eligible players in queue (${eligibleEntries.length}). Need ${minPlayers} eligible agents.`,
      };
    }
    const shuffled = [...eligibleEntries].sort(() => Math.random() - 0.5);
    const picked = shuffled.slice(0, maxPlayers);
    const pickedOwnerIds = picked.map((entry) => entry.userId);
    const candidateSuspendedGames = pickedOwnerIds.length === 0 ? [] : await tx
      .selectDistinct({ id: schema.games.id })
      .from(schema.games)
      .innerJoin(schema.gamePlayers, eq(schema.gamePlayers.gameId, schema.games.id))
      .leftJoin(
        schema.gameCompletionSettlements,
        eq(schema.gameCompletionSettlements.gameId, schema.games.id),
      )
      .where(and(
        eq(schema.games.gameKind, "influence"),
        eq(schema.games.trackType, "free"),
        eq(schema.games.status, "suspended"),
        inArray(schema.gamePlayers.userId, pickedOwnerIds),
        isNull(schema.gameCompletionSettlements.id),
      ));
    const candidateIds = [...new Set(candidateSuspendedGames.map((game) => game.id))].sort();
    const supersededGameIds: string[] = [];
    for (const candidateId of candidateIds) {
      // Lock each candidate game row and verify canonical history has neither a recorded
      // outcome nor unreadable history before revoking ownership, cancelling, or refunding (F-007).
      const [lockedGame] = await tx
        .select({ id: schema.games.id, status: schema.games.status, gameKind: schema.games.gameKind })
        .from(schema.games)
        .where(eq(schema.games.id, candidateId))
        .for("update");
      if (!lockedGame || lockedGame.status !== "suspended") continue;
      const outcomeCheck = await checkGameCanonicalOutcomeForDestructiveCleanup(
        tx,
        lockedGame.id,
        lockedGame.gameKind,
      );
      if (outcomeCheck === "no_outcome") {
        supersededGameIds.push(lockedGame.id);
      } else {
        console.warn("[free-queue-scheduler] Skipping supersession for protected suspended game", {
          gameId: lockedGame.id,
          reason: outcomeCheck,
        });
      }
    }
    if (supersededGameIds.length > 0) {
      const supersededAt = new Date().toISOString();
      await tx.update(schema.gameRunOwners)
        .set({
          status: "revoked",
          revokedAt: supersededAt,
          kernelHealth: "suspended",
          failureReason: "superseded_by_new_draw",
        })
        .where(and(
          inArray(schema.gameRunOwners.gameId, supersededGameIds),
          eq(schema.gameRunOwners.status, "active"),
        ));
      const cancelledGames = await tx.update(schema.games)
        .set({ status: "cancelled", endedAt: supersededAt })
        .where(and(
          inArray(schema.games.id, supersededGameIds),
          eq(schema.games.status, "suspended"),
        ))
        .returning({ id: schema.games.id });
      const cancelledIds = cancelledGames.map((g) => g.id).sort();
      if (cancelledIds.length > 0) {
        const openReservationOwners = await tx
          .select({ userId: schema.creditReservations.userId })
          .from(schema.creditReservations)
          .where(
            and(
              eq(schema.creditReservations.state, "reserved"),
              inArray(
                sql<string>`coalesce(${schema.creditReservations.metadata}->>'activeGameId', ${schema.creditReservations.metadata}->>'gameId')`,
                cancelledIds,
              ),
            ),
          );
        if (openReservationOwners.length > 0) {
          await prelockGameCreditWalletsInTransaction(tx, {
            userIds: openReservationOwners.map((row) => row.userId),
          });
        }
        for (const cancelledId of cancelledIds) {
          await refundFrontierSeatsOnGameCancelled(tx, {
            gameId: cancelledId,
            reason: "superseded_by_new_draw",
          });
        }
      }
      supersededGameCount = cancelledIds.length;
    }
    await tx.insert(schema.games).values({
      id: gameId,
      slug,
      config: JSON.stringify({ ...config, modelRouting: await dailyFreeModelRouting(tx, activeSeason.modelManifest) }),
      status: "waiting",
      trackType: "free",
      freeDrawRequestKey: idempotencyKey,
      ...currentCaptureVersionFields(),
      minPlayers,
      maxPlayers,
      createdById: options.createdById ?? null,
    });
    await tx.insert(schema.gameTranscriptStates).values(
      initialGameTranscriptStateValues(gameId),
    );

    for (const entry of picked) {
      await admitOwnedSeatInTransaction(tx, {
        playerId: randomUUID(),
        gameId,
        userId: entry.userId,
        agentProfileId: entry.agentProfileId,
        reserveFrontierOnJoin: false,
      });
    }

    const pickedIds = new Set(picked.map((entry) => entry.id));
    const selectedIds = [...pickedIds];
    const missedIds = eligibleEntries
      .filter((entry) => !pickedIds.has(entry.id))
      .map((entry) => entry.id);
    if (selectedIds.length > 0) {
      await tx.update(schema.freeGameQueue)
        .set({ consecutiveMisses: 0 })
        .where(inArray(schema.freeGameQueue.id, selectedIds));
    }
    if (missedIds.length > 0) {
      await tx.update(schema.freeGameQueue)
        .set({ consecutiveMisses: sql`${schema.freeGameQueue.consecutiveMisses} + 1` })
        .where(inArray(schema.freeGameQueue.id, missedIds));
    }
    await enqueueSeasonalDrawNotificationsInTransaction(tx, {
      gameId,
      gameSlug: slug,
      picked: picked.map((entry) => ({
        userId: entry.userId,
        agentProfileId: entry.agentProfileId,
      })),
    });
    return {
      drawn: true as const,
      ...(await bindFreeGameToActiveSeason(tx, gameId, admittedAt)),
    };
  });

  if (!admission.drawn) {
    return admission;
  }

  await tryRefreshGameWatchStateSummary(db, gameId, "free_queue_draw");
  await refreshPublicProjectionsBestEffort(db, {
    kind: "game_changed",
    gameId,
    gameSlug: slug,
    seasonId: admission.seasonId,
  });

  return {
    drawn: true,
    gameId,
    gameSlug: slug,
    playersDrawn: maxPlayers,
    totalPlayers: maxPlayers,
    supersededGameCount,
    rated: admission.rated,
    seasonId: admission.seasonId,
  };
}

export async function executeFreeGameStart(
  db: DrizzleDB,
  options: {
    gameId?: string;
    validateReadiness?: typeof validateGameStartReadiness;
  } = {},
): Promise<FreeGameStartResult> {
  const requestedGameId = options.gameId?.trim();
  const gameConditions = [
    eq(schema.games.gameKind, "influence"),
    eq(schema.games.trackType, "free"),
    eq(schema.games.status, "waiting"),
    ...(requestedGameId ? [eq(schema.games.id, requestedGameId)] : []),
  ];
  // The scheduler starts the newest waiting game. Interactive operators target
  // the exact game returned by their draw so another waiting game cannot win a race.
  const freeGames = await db
    .select()
    .from(schema.games)
    .where(and(...gameConditions))
    .orderBy(desc(schema.games.createdAt))
    .limit(1);

  if (freeGames.length === 0) {
    return {
      started: false,
      statusCode: 404,
      failureCode: "no_waiting_game",
      retryable: false,
      body: { error: "No waiting free game found. Run draw first." },
    };
  }

  const game = freeGames[0]!;
  // Previously admitted rated games may finish during closing. Do not let an
  // old unassigned free lobby bypass the between-seasons intake guard.
  if (!game.seasonId) {
    return {
      started: false,
      statusCode: 409,
      failureCode: "season_admission_required",
      retryable: false,
      body: {
        error: "This Daily Free game has no admitted season.",
        code: "season_admission_required",
      },
    };
  }

  const currentPlayers = await db
    .select()
    .from(schema.gamePlayers)
    .where(eq(schema.gamePlayers.gameId, game.id));

  if (currentPlayers.length < MAX_NEW_GAME_PLAYERS) {
    return {
      started: false,
      statusCode: 400,
      failureCode: "not_enough_players",
      retryable: false,
      body: {
        error: `Not enough players. Need at least ${MAX_NEW_GAME_PLAYERS}, have ${currentPlayers.length}`,
      },
    };
  }

  const validateReadiness = options.validateReadiness ?? validateGameStartReadiness;
  const readiness = await validateReadiness(db, game.id);
  if (readiness.error) {
    const statusCode: 409 | 500 | 503 =
      readiness.code === "deployment_admission_closed"
      || readiness.code === "provider_admission_closed"
        ? 409
        : readiness.code === "deployment_admission_unavailable"
          || readiness.code === "provider_admission_unavailable"
          ? 503
          : 500;
    return {
      started: false,
      statusCode,
      failureCode: "start_readiness_failed",
      retryable: readiness.retryable ?? statusCode >= 500,
      body: {
        error: readiness.error,
        ...(readiness.code && { code: readiness.code }),
        ...(readiness.retryable !== undefined && { retryable: readiness.retryable }),
      },
    };
  }

  const requested = await requestGameStart(db, game.id);
  if (!requested.ok) {
    const statusCode = requested.statusCode as 400 | 404 | 409 | 500 | 503;
    return {
      started: false,
      statusCode,
      failureCode: "owner_claim_failed",
      retryable: requested.retryable ?? statusCode >= 500,
      body: gameOwnerClaimErrorBody(requested),
    };
  }

  await tryRefreshGameWatchStateSummary(db, game.id, "free_queue_start_requested");
  await refreshPublicProjectionsBestEffort(db, {
    kind: "game_changed",
    gameId: game.id,
    gameSlug: game.slug,
    seasonId: game.seasonId,
  });

  return {
    started: true,
    gameId: game.id,
    gameSlug: game.slug,
    players: currentPlayers.length,
  };
}
