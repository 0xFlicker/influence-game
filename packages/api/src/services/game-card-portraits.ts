import { and, eq, inArray } from "drizzle-orm";
import sharp from "sharp";
import { isOrdinaryGameKind } from "@influence/engine/game-availability";
import { schema, type DrizzleDB } from "../db/index.js";
import {
  configuredAsyncJobsQueueUrl,
  fireAndForgetAsyncJob,
} from "./cloud-job-dispatcher.js";
import { readEpisodeCast, type EpisodeCast } from "./episode-presentation.js";
import { readGameCardCutout, readGameCardCutoutSourceSignatures } from "./game-card-cutout.js";
import { storeImage, type StoredPayload } from "./payload-storage.js";
import {
  activePublicProjectionStore,
  isCacheableIdlePublicNonCompletedGame,
  mergeCompletedGameViewMapProjection,
  mergePublicNonCompletedCardPortraitsProjection,
  readCompletedGameViewProjection,
  readPublicNonCompletedCardPortraitsProjection,
  type PublicProjectionStore,
} from "./public-read-projections.js";
import { storedGameVisibility } from "./game-visibility.js";
import { withPublicArtworkCapacity } from "./public-artwork-admission.js";
import { readVisualProfileImage } from "./visual-game-assets.js";
import { readWerewolfCharacter } from "./werewolf-presentation.js";

const DEFAULT_BACKGROUND_CARD_PORTRAIT_WARM_BUDGET_MS = 10_000;
const DEFAULT_BACKGROUND_CARD_PORTRAIT_SLOT_TIMEOUT_MS = 4_000;
const MAX_CARD_PORTRAIT_MERGE_BUDGET_RESERVE_MS = 5_000;
const CARD_PORTRAIT_WARM_DISPATCH_COOLDOWN_MS = 30_000;
const MAX_DISPATCH_COOLDOWN_ENTRIES = 512;

const pendingCardPortraitWarms = new Set<Promise<void>>();
const inflightCardPortraitWarmByGameId = new Map<string, Promise<void>>();
const recentlyDispatchedCardPortraitWarmAt = new Map<string, number>();

function claimCardPortraitWarmDispatchCooldown(dispatchKey: string, nowMs = Date.now()): boolean {
  const lastDispatchedAt = recentlyDispatchedCardPortraitWarmAt.get(dispatchKey);
  if (
    lastDispatchedAt !== undefined
    && nowMs - lastDispatchedAt < CARD_PORTRAIT_WARM_DISPATCH_COOLDOWN_MS
  ) {
    return false;
  }
  if (recentlyDispatchedCardPortraitWarmAt.size >= MAX_DISPATCH_COOLDOWN_ENTRIES) {
    for (const [key, dispatchedAt] of recentlyDispatchedCardPortraitWarmAt) {
      if (nowMs - dispatchedAt >= CARD_PORTRAIT_WARM_DISPATCH_COOLDOWN_MS) {
        recentlyDispatchedCardPortraitWarmAt.delete(key);
      }
    }
    while (recentlyDispatchedCardPortraitWarmAt.size >= MAX_DISPATCH_COOLDOWN_ENTRIES) {
      const oldestKey = recentlyDispatchedCardPortraitWarmAt.keys().next().value;
      if (oldestKey === undefined) break;
      recentlyDispatchedCardPortraitWarmAt.delete(oldestKey);
    }
  }
  recentlyDispatchedCardPortraitWarmAt.delete(dispatchKey);
  recentlyDispatchedCardPortraitWarmAt.set(dispatchKey, nowMs);
  return true;
}

export function resetCardPortraitWarmDispatchCooldownForTests(): void {
  recentlyDispatchedCardPortraitWarmAt.clear();
}

export function hasMissingOpeningCastCardPortraitSlot(
  existing: Record<string, StoredPayload<Buffer> | null>,
  openingCast: readonly EpisodeCast[],
  writtenKey: string,
): boolean {
  const boundedCast = openingCast.slice(0, 4);
  for (const kind of ["cutout", "portrait"] as const) {
    for (const member of boundedCast) {
      const slotKey = `${kind}:${member.id}`;
      if (slotKey !== writtenKey && !Object.hasOwn(existing, slotKey)) {
        return true;
      }
    }
  }
  return false;
}

function createTimeoutSignal(timeoutMs: number): { signal: AbortSignal; dispose: () => void } {
  const controller = new AbortController();
  const timer = setTimeout(() => {
    controller.abort(new DOMException("The operation timed out.", "TimeoutError"));
  }, Math.max(1, timeoutMs));
  timer.unref?.();
  return {
    signal: controller.signal,
    dispose: () => clearTimeout(timer),
  };
}

export type CardPortraitGameIdentity = Pick<
  typeof schema.games.$inferSelect,
  "id" | "slug" | "seasonId" | "gameKind" | "status" | "hiddenAt" | "config"
>;

export async function renderGameCardPortraitPng(
  db: DrizzleDB,
  game: { id: string; gameKind: typeof schema.games.$inferSelect.gameKind; status: string },
  player: { id: string; name: string; avatarUrl: string | null; personaKey: string | null },
  kind: "portrait" | "cutout",
  options?: { signal?: AbortSignal },
): Promise<Buffer | null> {
  if (!isOrdinaryGameKind(game.gameKind)) return null;
  if (kind === "portrait" && !player.avatarUrl && (game.gameKind !== "werewolf" || game.status === "waiting")) {
    return null;
  }
  if (kind === "cutout") {
    return readGameCardCutout(db, { ...game, gameKind: game.gameKind }, player.id, options);
  }
  const bytes = game.gameKind === "werewolf" && game.status !== "waiting"
    ? await readWerewolfCharacter(db, game.id, player.id, "portrait", undefined, options)
    : await readVisualProfileImage(
        player.avatarUrl,
        { name: player.name, personaKey: player.personaKey ?? "" },
        { signal: options?.signal },
      );
  if (!bytes) return null;
  return sharp(bytes, { limitInputPixels: 40_000_000 }).rotate().resize(360, 360, { fit: "cover" }).png().toBuffer();
}

/**
 * Warms all missing opening-cast (`<= 4` players × `portrait` + `cutout`)
 * entries into the game's `card-portraits` S3 projection (`games/completed-views`
 * for completed public games, or `games/public-entries/portraits` for idle
 * `waiting`/`cancelled` public games) with full under-lock cast and cutout
 * source-signature revalidation.
 *
 * Used by both bulk warmers (`completed-game-projection-warmer.ts`) and live
 * `GET /api/game-entries/:idOrSlug/card/portrait/:player` misses so one DB wake
 * populates the entire 8-slot opening cast map instead of waking/hitting DB 8
 * times sequentially.
 */
export async function warmOpeningCastCardPortraits(
  db: DrizzleDB,
  game: CardPortraitGameIdentity,
  openingCast: readonly EpisodeCast[],
  options: {
    store?: PublicProjectionStore;
    skipKeys?: ReadonlySet<string>;
    budgetMs?: number;
    perSlotTimeoutMs?: number;
    /** When true (durable SQS worker), preserve successfully merged slots and throw on retryable incomplete work so SQS redelivers remaining slots. */
    throwOnIncomplete?: boolean;
  } = {},
): Promise<boolean> {
  const store = options.store ?? activePublicProjectionStore();
  if (store.backend === "disabled") return false;

  const isCompletedPublic =
    game.status === "completed"
    && !game.hiddenAt
    && storedGameVisibility(game.config) === "public"
    && isOrdinaryGameKind(game.gameKind);
  const isIdlePublic = isCacheableIdlePublicNonCompletedGame(game);
  if (!isCompletedPublic && !isIdlePublic) return false;

  const boundedCast = openingCast.slice(0, 4);
  if (boundedCast.length === 0) return false;

  const totalBudgetMs = options.budgetMs !== undefined ? Math.max(0, options.budgetMs) : null;
  const startMs = Date.now();
  const totalDeadlineMs = totalBudgetMs !== null ? startMs + totalBudgetMs : null;
  // Reserve a bounded portion of the overall budget for under-lock revalidation
  // and S3 merge so slow later slots exhausting the rendering deadline never
  // discard earlier successfully rendered and uploaded portrait slots.
  const mergeReserveMs =
    totalBudgetMs !== null && totalBudgetMs > 0
      ? Math.min(
          MAX_CARD_PORTRAIT_MERGE_BUDGET_RESERVE_MS,
          Math.max(1, Math.floor(totalBudgetMs * 0.25)),
        )
      : 0;
  const renderDeadlineMs =
    totalBudgetMs !== null ? startMs + (totalBudgetMs - mergeReserveMs) : null;
  const createPhaseBudget = (
    phaseDeadlineMs: number | null,
  ): { expired: boolean; signal?: AbortSignal; dispose: () => void } => {
    if (phaseDeadlineMs !== null) {
      const remainingMs = phaseDeadlineMs - Date.now();
      if (remainingMs <= 0) return { expired: true, dispose: () => {} };
      const slotTimeoutMs =
        options.perSlotTimeoutMs !== undefined
          ? Math.min(options.perSlotTimeoutMs, remainingMs)
          : remainingMs;
      const timeout = createTimeoutSignal(slotTimeoutMs);
      return { expired: false, signal: timeout.signal, dispose: timeout.dispose };
    }
    if (options.perSlotTimeoutMs !== undefined) {
      const timeout = createTimeoutSignal(options.perSlotTimeoutMs);
      return { expired: false, signal: timeout.signal, dispose: timeout.dispose };
    }
    return { expired: false, dispose: () => {} };
  };

  const storeOptions = options.store ? { store: options.store } : {};
  const existingEnvelope = isCompletedPublic
    ? await readCompletedGameViewProjection<Record<string, StoredPayload<Buffer> | null>>(
        game.slug,
        "card-portraits",
        storeOptions,
      )
    : await readPublicNonCompletedCardPortraitsProjection<Record<string, StoredPayload<Buffer> | null>>(
        game.slug,
        storeOptions,
      );
  const existingPayload = existingEnvelope?.payload ?? {};

  const pendingSlots: Array<{ member: EpisodeCast; kind: "portrait" | "cutout"; portraitKey: string }> = [];
  // Warm cutouts before fallback portraits so SSR card requests hit cutouts first.
  for (const kind of ["cutout", "portrait"] as const) {
    for (const member of boundedCast) {
      const portraitKey = `${kind}:${member.id}`;
      if (options.skipKeys?.has(portraitKey) || Object.hasOwn(existingPayload, portraitKey)) {
        continue;
      }
      pendingSlots.push({ member, kind, portraitKey });
    }
  }
  if (pendingSlots.length === 0) return false;

  const openingCastById = new Map(boundedCast.map((member) => [member.id, member]));
  const pendingIds = [...new Set(pendingSlots.map((slot) => slot.member.id))];
  const hasPendingCutout = pendingSlots.some((slot) => slot.kind === "cutout");

  let incompleteReason: string | null = null;
  let firstRetryableError: unknown = null;
  const markIncomplete = (reason: string, error?: unknown) => {
    if (!incompleteReason) incompleteReason = reason;
    if (firstRetryableError === null && error !== undefined) {
      firstRetryableError = error;
    }
  };
  const throwIfIncomplete = () => {
    if (options.throwOnIncomplete && incompleteReason) {
      throw new Error(
        `Card portrait warm incomplete for ${game.slug}: ${incompleteReason}`,
        firstRetryableError !== null ? { cause: firstRetryableError } : undefined,
      );
    }
  };

  let originalSeatRows: Array<{ id: string; persona: string }> = [];
  let originalCutoutSigById = new Map<string, string>();
  if (hasPendingCutout) {
    const preSigBudget = createPhaseBudget(renderDeadlineMs);
    if (preSigBudget.expired) {
      markIncomplete("cutout signature budget expired");
      throwIfIncomplete();
      return false;
    }
    try {
      [originalSeatRows, originalCutoutSigById] = await Promise.all([
        game.gameKind === "influence"
          ? db
              .select({ id: schema.gamePlayers.id, persona: schema.gamePlayers.persona })
              .from(schema.gamePlayers)
              .where(
                and(
                  eq(schema.gamePlayers.gameId, game.id),
                  inArray(schema.gamePlayers.id, pendingIds),
                ),
              )
          : Promise.resolve([]),
        readGameCardCutoutSourceSignatures(
          db,
          game,
          pendingIds,
          preSigBudget.signal ? { signal: preSigBudget.signal } : undefined,
        ),
      ]);
    } catch (error) {
      if (
        preSigBudget.signal?.aborted
        || (renderDeadlineMs !== null && Date.now() >= renderDeadlineMs)
      ) {
        // Timed out collecting cutout signatures; skip cutout warming rather than
        // holding permits or persisting unverifiable entries.
        markIncomplete("cutout signature read timed out", error);
        throwIfIncomplete();
        return false;
      }
      throw error;
    } finally {
      preSigBudget.dispose();
    }
  }
  const originalSeatPersonaById = new Map(originalSeatRows.map((row) => [row.id, row.persona]));

  const nextEntries: Record<string, StoredPayload<Buffer> | null> = {};
  // Render sequentially inside a single artwork admission permit so sibling
  // warming never multiplies concurrent image decoding/resizing beyond the
  // configured artwork capacity bound.
  for (const { member, kind, portraitKey } of pendingSlots) {
    const slotBudget = createPhaseBudget(renderDeadlineMs);
    if (slotBudget.expired) {
      markIncomplete("card portrait warm budget expired");
      break;
    }
    try {
      const png = await renderGameCardPortraitPng(
        db,
        game,
        member,
        kind,
        slotBudget.signal ? { signal: slotBudget.signal } : undefined,
      );
      if (png) {
        nextEntries[portraitKey] = await storeImage(png);
      } else if (
        !slotBudget.signal?.aborted
        && (renderDeadlineMs === null || Date.now() < renderDeadlineMs)
      ) {
        nextEntries[portraitKey] = null;
      } else {
        markIncomplete(`timed out rendering ${portraitKey}`);
      }
    } catch (error) {
      // Transient asset read, storage write, or budget timeout: leave uncached
      // instead of pinning a false 404 (and propagate to SQS when durable).
      markIncomplete(`failed rendering ${portraitKey}`, error);
    } finally {
      slotBudget.dispose();
    }
  }

  if (Object.keys(nextEntries).length === 0) {
    throwIfIncomplete();
    return false;
  }

  // Always grant at least `mergeReserveMs` for under-lock revalidation + S3 merge
  // so completed slots in `nextEntries` survive even if a slow slot slightly
  // overshot `renderDeadlineMs` before aborting.
  const mergeDeadlineMs =
    totalDeadlineMs !== null
      ? Math.max(totalDeadlineMs, Date.now() + mergeReserveMs)
      : null;

  const mergeUnderLock = async (
    existing: Record<string, StoredPayload<Buffer> | null>,
    tx: DrizzleDB,
  ): Promise<Record<string, StoredPayload<Buffer> | null> | null> => {
    const [freshGame] = await tx
      .select({
        id: schema.games.id,
        slug: schema.games.slug,
        seasonId: schema.games.seasonId,
        gameKind: schema.games.gameKind,
        status: schema.games.status,
      })
      .from(schema.games)
      .where(eq(schema.games.id, game.id))
      .limit(1);
    if (!freshGame || freshGame.status !== game.status) {
      return null;
    }

    let changed = false;
    const merged: Record<string, StoredPayload<Buffer> | null> = { ...existing };
    const castBudget = createPhaseBudget(mergeDeadlineMs);
    if (castBudget.expired) {
      markIncomplete("under-lock cast revalidation budget expired");
      return null;
    }
    let freshCast: EpisodeCast[];
    try {
      freshCast = (
        (
          await readEpisodeCast(
            tx,
            [freshGame],
            castBudget.signal ? { signal: castBudget.signal } : undefined,
          )
        ).get(game.id) ?? []
      ).slice(0, 4);
    } catch (error) {
      if (
        castBudget.signal?.aborted
        || (mergeDeadlineMs !== null && Date.now() >= mergeDeadlineMs)
      ) {
        markIncomplete("under-lock cast revalidation timed out", error);
        return null;
      }
      throw error;
    } finally {
      castBudget.dispose();
    }
    if (
      castBudget.signal?.aborted
      || (mergeDeadlineMs !== null && Date.now() >= mergeDeadlineMs)
    ) {
      markIncomplete("under-lock cast revalidation timed out");
      return null;
    }
    const freshCastById = new Map(freshCast.map((member) => [member.id, member]));
    const hasCutoutEntry = Object.keys(nextEntries).some((key) => key.startsWith("cutout:"));
    let freshSeatRows: Array<{ id: string; persona: string }> = [];
    let freshCutoutSigById = new Map<string, string>();
    let canValidateCutouts = false;
    if (hasCutoutEntry) {
      const lockSigBudget = createPhaseBudget(mergeDeadlineMs);
      if (!lockSigBudget.expired) {
        try {
          [freshSeatRows, freshCutoutSigById] = await Promise.all([
            game.gameKind === "influence"
              ? tx
                  .select({ id: schema.gamePlayers.id, persona: schema.gamePlayers.persona })
                  .from(schema.gamePlayers)
                  .where(
                    and(
                      eq(schema.gamePlayers.gameId, game.id),
                      inArray(schema.gamePlayers.id, pendingIds),
                    ),
                  )
              : Promise.resolve([]),
            readGameCardCutoutSourceSignatures(
              tx,
              freshGame,
              pendingIds,
              lockSigBudget.signal ? { signal: lockSigBudget.signal } : undefined,
            ),
          ]);
          canValidateCutouts =
            !lockSigBudget.signal?.aborted
            && (mergeDeadlineMs === null || Date.now() < mergeDeadlineMs);
          if (!canValidateCutouts) {
            markIncomplete("under-lock cutout signature revalidation timed out");
          }
        } catch (error) {
          if (
            lockSigBudget.signal?.aborted
            || (mergeDeadlineMs !== null && Date.now() >= mergeDeadlineMs)
          ) {
            canValidateCutouts = false;
            markIncomplete("under-lock cutout signature revalidation timed out", error);
          } else {
            throw error;
          }
        } finally {
          lockSigBudget.dispose();
        }
      } else {
        markIncomplete("under-lock cutout signature revalidation budget expired");
      }
    }
    const freshSeatPersonaById = new Map(freshSeatRows.map((row) => [row.id, row.persona]));

    for (const [key, value] of Object.entries(nextEntries)) {
      if (Object.hasOwn(merged, key)) {
        if (merged[key] !== null || value === null) continue;
      }
      const sep = key.indexOf(":");
      const kind = key.slice(0, sep) as "portrait" | "cutout";
      const memberId = key.slice(sep + 1);
      const originalMember = openingCastById.get(memberId);
      const freshMember = freshCastById.get(memberId);
      if (
        !originalMember
        || !freshMember
        || freshMember.name !== originalMember.name
        || freshMember.avatarUrl !== originalMember.avatarUrl
        || freshMember.personaKey !== originalMember.personaKey
      ) {
        continue;
      }
      if (kind === "cutout") {
        if (!canValidateCutouts) continue;
        const originalSig = originalCutoutSigById.get(memberId);
        const freshSig = freshCutoutSigById.get(memberId);
        if (originalSig === undefined || freshSig !== originalSig) {
          continue;
        }
        if (game.gameKind === "influence") {
          const originalPersona = originalSeatPersonaById.get(memberId);
          const freshPersona = freshSeatPersonaById.get(memberId);
          if (originalPersona === undefined || freshPersona !== originalPersona) {
            continue;
          }
        }
      }
      if (value === null) {
        const recheckBudget = createPhaseBudget(mergeDeadlineMs);
        if (recheckBudget.expired) {
          markIncomplete(`under-lock negative recheck budget expired for ${key}`);
          continue;
        }
        try {
          const recheckPng = await renderGameCardPortraitPng(
            tx,
            freshGame,
            freshMember,
            kind,
            recheckBudget.signal ? { signal: recheckBudget.signal } : undefined,
          );
          if (recheckPng) {
            markIncomplete(`artwork became available during negative recheck for ${key}`);
            continue;
          }
          if (
            recheckBudget.signal?.aborted
            || (mergeDeadlineMs !== null && Date.now() >= mergeDeadlineMs)
          ) {
            markIncomplete(`under-lock negative recheck timed out for ${key}`);
            continue;
          }
        } catch (error) {
          markIncomplete(`under-lock negative recheck failed for ${key}`, error);
          continue;
        } finally {
          recheckBudget.dispose();
        }
      }
      merged[key] = value;
      changed = true;
    }

    return changed ? merged : null;
  };

  const mergeOptions = options.throwOnIncomplete
    ? { ...storeOptions, strictWrite: true }
    : storeOptions;
  const wrote = isCompletedPublic
    ? await mergeCompletedGameViewMapProjection<StoredPayload<Buffer> | null>(
        db,
        game,
        "card-portraits",
        mergeUnderLock,
        mergeOptions,
      )
    : await mergePublicNonCompletedCardPortraitsProjection<StoredPayload<Buffer> | null>(
        db,
        game,
        mergeUnderLock,
        mergeOptions,
      );

  throwIfIncomplete();
  return wrote;
}

/**
 * Schedules a deduplicated sibling opening-cast portrait/cutout warm.
 *
 * When `HOUSE_ASYNC_JOBS_QUEUE_URL` is configured (AWS staging/prod Lambda),
 * dispatches a durable `public_projection_refresh` (`game_card_portraits_warm`)
 * job via SQS so `flushPendingCloudDispatches()` drains only the enqueue before
 * Lambda freezes and `HouseJobWorker` finishes rendering sibling slots without
 * extending HTTP portrait latency or risking Lambda freeze mid-render.
 *
 * Otherwise (local dev / non-SQS runtimes), runs an in-process deduplicated,
 * artwork-capacity-bounded, abort-budgeted task tracked in `pendingCardPortraitWarms`.
 * Callers MUST invoke this outside `withPublicArtworkCapacity` (after releasing
 * their own permit).
 */
export function scheduleOpeningCastCardPortraitWarm(
  db: DrizzleDB,
  game: CardPortraitGameIdentity,
  openingCast: readonly EpisodeCast[],
  options: {
    store?: PublicProjectionStore;
    skipKeys?: ReadonlySet<string>;
    budgetMs?: number;
    perSlotTimeoutMs?: number;
  } = {},
): void {
  const store = options.store ?? activePublicProjectionStore();
  if (store.backend === "disabled") return;
  const isCompletedPublic =
    game.status === "completed"
    && !game.hiddenAt
    && storedGameVisibility(game.config) === "public"
    && isOrdinaryGameKind(game.gameKind);
  const isIdlePublic = isCacheableIdlePublicNonCompletedGame(game);
  if (!isCompletedPublic && !isIdlePublic) return;
  if (openingCast.length === 0) return;

  if (configuredAsyncJobsQueueUrl()) {
    const dispatchKey = `${game.id}:${game.status}`;
    if (!claimCardPortraitWarmDispatchCooldown(dispatchKey)) return;
    fireAndForgetAsyncJob("public_projection_refresh", game.id, {
      payload: {
        transitionKind: "game_card_portraits_warm",
        gameId: game.id,
        gameSlug: game.slug,
      },
    });
    return;
  }

  if (inflightCardPortraitWarmByGameId.has(game.id)) return;

  const task = (async () => {
    try {
      await withPublicArtworkCapacity(() =>
        warmOpeningCastCardPortraits(db, game, openingCast, {
          ...options,
          budgetMs: options.budgetMs ?? DEFAULT_BACKGROUND_CARD_PORTRAIT_WARM_BUDGET_MS,
          perSlotTimeoutMs:
            options.perSlotTimeoutMs ?? DEFAULT_BACKGROUND_CARD_PORTRAIT_SLOT_TIMEOUT_MS,
        }),
      );
    } catch {
      // Best-effort background warm (including PublicArtworkOverloadedError).
    }
  })().finally(() => {
    pendingCardPortraitWarms.delete(task);
    if (inflightCardPortraitWarmByGameId.get(game.id) === task) {
      inflightCardPortraitWarmByGameId.delete(game.id);
    }
  });

  pendingCardPortraitWarms.add(task);
  inflightCardPortraitWarmByGameId.set(game.id, task);
}

/**
 * Awaits all tracked in-process background card-portrait warming tasks (used for
 * deterministic test assertions and as a Lambda lifecycle fallback when SQS is
 * unconfigured).
 */
export async function flushPendingCardPortraitWarms(): Promise<void> {
  while (pendingCardPortraitWarms.size > 0) {
    await Promise.allSettled([...pendingCardPortraitWarms]);
  }
}
